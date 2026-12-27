import { randomUUID } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ConfigService } from "@nestjs/config";
import { vi } from "vitest";
import { PlatformConveyorRepository } from "./platform-conveyor.service";
import { PlatformFlagsService } from "./platform-flags";
import { forecastProjectRouteCost } from "./platform-provider-cost";
import { PlatformRunService } from "./platform-run.service";
import { PrismaPlacementFulfillmentRepository } from "./platform-placement-fulfillment-durable";
import { effectiveMaxTotalAttempts, MAX_TOTAL_ATTEMPTS_PER_DOMAIN, recordedMaxTotalAttempts } from "./platform-placement-fulfillment-durable";

/**
 * Real-PostgreSQL verification of the total-attempt cap.
 *
 * Everything else about this cap is tested against fakes. A fake cannot show what the DATABASE enforces, cannot show
 * what a JSON round trip does to a persisted integer, and cannot show what happens when two writers race. That is what
 * this file is for. It runs only when ATTEMPT_CAP_TEST_DATABASE_URL points at a disposable database.
 */
const databaseUrl = process.env.ATTEMPT_CAP_TEST_DATABASE_URL;
const suite = databaseUrl ? describe : describe.skip;

suite("total-attempt cap on PostgreSQL", () => {
  const prisma = new PrismaClient({ datasourceUrl: databaseUrl });
  beforeAll(async () => {
    await prisma.$connect();
    // Refuse to run against anything that is not the disposable local database, whatever the caller set.
    const [{ current_database: db }] = await prisma.$queryRawUnsafe<{ current_database: string }[]>("select current_database()");
    if (db !== "captest" && db !== "attemptcaptest") {
      throw new Error(`refusing to run against database ${db}; expected the disposable "captest" or "attemptcaptest"`);
    }
    const host = new URL(databaseUrl!).hostname;
    if (host !== "127.0.0.1" && host !== "localhost") throw new Error(`refusing to run against non-loopback host ${host}`);
  });
  afterAll(async () => prisma.$disconnect());

  async function fixture(policyExtra: Record<string, unknown> = {}, domains = 1) {
    const suffix = randomUUID();
    const user = await prisma.user.create({ data: { email: `cap-${suffix}@example.test`, passwordHash: `fixture:${suffix}`, role: "operator" } });
    const project = await prisma.project.create({ data: { number: `cap-${suffix}`, targetUrl: "https://target.example.test", requiredLinks: 1 } });
    const target = await prisma.targetLink.create({ data: { projectId: project.id, url: "https://target.example.test", anchor: "crypto blog" } });
    const intake = await prisma.siteIntakeBatch.create({ data: { targetUrl: target.url, requestedTests: domains } });
    const sites = [];
    for (let i = 0; i < domains; i += 1) {
      sites.push(await prisma.site.create({ data: {
        url: `https://${i}-${suffix}.fixture.example.test`, domain: `${i}-${suffix}.fixture.example.test`,
        status: "active", automationAllowed: true, permissionSource: "synthetic: attempt-cap PostgreSQL fixture",
      } }));
    }
    const policy = {
      schemaVersion: "placement-conveyor-policy-v1", executionScope: "FULL_FLOW", allowedEffects: "READONLY",
      targetLinkId: target.id, maxPlacementMutations: 0, maxRegistrationSubmissions: 1, concurrency: 1, captchaSolves: 0,
      existingAccountsByDomain: {}, admission: { readOnlyAutomationAuthorized: true },
      ...policyExtra,
    };
    const conveyor = await prisma.placementConveyor.create({ data: {
      idempotencyKey: `cap-${suffix}`, intakeBatchId: intake.id, targetLinkId: target.id, createdByUserId: user.id,
      inputDomains: sites.map((s) => s.domain), policy, status: "STOPPED",
    } });
    return { conveyor, sites, suffix, user };
  }

  async function terminalAttempt(conveyorId: string, siteId: string, domain: string, inputIndex: number, attemptNumber: number) {
    return prisma.placementConveyorAttempt.create({ data: {
      conveyorId, siteId, domain, inputIndex, attemptNumber, route: "UNKNOWN",
      stage: "TERMINAL", status: "TERMINAL", outcome: "INTERNAL_ERROR",
    } });
  }

  // ---------------------------------------------------------------- what the DATABASE enforces, independent of our code
  it("refuses a duplicate attempt number for the same conveyor and input index", async () => {
    const f = await fixture();
    await terminalAttempt(f.conveyor.id, f.sites[0]!.id, f.sites[0]!.domain, 0, 1);

    await expect(terminalAttempt(f.conveyor.id, f.sites[0]!.id, f.sites[0]!.domain, 0, 1))
      .rejects.toThrow(/PlacementConveyorAttempt_conveyorId_inputIndex_attemptNumber_key|Unique constraint/);

    expect(await prisma.placementConveyorAttempt.count({ where: { conveyorId: f.conveyor.id } })).toBe(1);
  });

  it("refuses a second OPEN attempt for the same input index, which is a partial index absent from schema.prisma", async () => {
    const f = await fixture();
    await prisma.placementConveyorAttempt.create({ data: {
      conveyorId: f.conveyor.id, siteId: f.sites[0]!.id, domain: f.sites[0]!.domain, inputIndex: 0, attemptNumber: 1,
      route: "UNKNOWN", stage: "QUEUED", status: "PENDING",
    } });

    await expect(prisma.placementConveyorAttempt.create({ data: {
      conveyorId: f.conveyor.id, siteId: f.sites[0]!.id, domain: f.sites[0]!.domain, inputIndex: 0, attemptNumber: 2,
      route: "UNKNOWN", stage: "QUEUED", status: "PENDING",
    } })).rejects.toThrow(/one_open_per_member|Unique constraint/);

    expect(await prisma.placementConveyorAttempt.count({ where: { conveyorId: f.conveyor.id } })).toBe(1);
  });

  it("allows a new attempt once the previous one is TERMINAL, which is why a total cap is still needed", async () => {
    const f = await fixture();
    await terminalAttempt(f.conveyor.id, f.sites[0]!.id, f.sites[0]!.domain, 0, 1);
    await prisma.placementConveyorAttempt.create({ data: {
      conveyorId: f.conveyor.id, siteId: f.sites[0]!.id, domain: f.sites[0]!.domain, inputIndex: 0, attemptNumber: 2,
      route: "UNKNOWN", stage: "QUEUED", status: "PENDING",
    } });

    expect(await prisma.placementConveyorAttempt.count({ where: { conveyorId: f.conveyor.id } })).toBe(2);
  });

  // ---------------------------------------------------------------- the cap survives a real JSON round trip
  it("reads the cap back from a persisted policy as an integer, not a string or float", async () => {
    const f = await fixture({ maxTotalAttemptsPerDomain: 1 });
    const stored = await prisma.placementConveyor.findUniqueOrThrow({ where: { id: f.conveyor.id }, select: { policy: true } });

    expect(recordedMaxTotalAttempts(stored.policy)).toBe(1);
    expect(effectiveMaxTotalAttempts(stored.policy)).toBe(1);
  });

  it("reads null back for a conveyor written without the cap, so old records keep the old bound", async () => {
    const f = await fixture();
    const stored = await prisma.placementConveyor.findUniqueOrThrow({ where: { id: f.conveyor.id }, select: { policy: true } });

    expect(recordedMaxTotalAttempts(stored.policy)).toBeNull();
    expect(effectiveMaxTotalAttempts(stored.policy)).toBe(MAX_TOTAL_ATTEMPTS_PER_DOMAIN);
  });

  it("fails closed on a malformed persisted cap that survived a JSON round trip", async () => {
    for (const bad of ["1", 0, -1, 7, 1.5, true, { n: 1 }, [1]]) {
      const f = await fixture({ maxTotalAttemptsPerDomain: bad });
      const stored = await prisma.placementConveyor.findUniqueOrThrow({ where: { id: f.conveyor.id }, select: { policy: true } });
      expect(recordedMaxTotalAttempts(stored.policy)).toBe(1);
    }
  });

  // ---------------------------------------------------------------- operator retry against a real transaction
  it("refuses RETRY_FAILED at a recorded cap of one and writes no row", async () => {
    const f = await fixture({ maxTotalAttemptsPerDomain: 1 });
    await terminalAttempt(f.conveyor.id, f.sites[0]!.id, f.sites[0]!.domain, 0, 1);
    const repository = new PlatformConveyorRepository(prisma as never);

    await expect(repository.retryFailed(f.conveyor.id, undefined, { actorId: f.user.id, selectedDomains: [] }))
      .rejects.toThrow("CONVEYOR_ATTEMPT_CAP_REACHED");

    expect(await prisma.placementConveyorAttempt.count({ where: { conveyorId: f.conveyor.id } })).toBe(1);
    expect(await prisma.placementConveyor.findUniqueOrThrow({ where: { id: f.conveyor.id }, select: { status: true } }))
      .toMatchObject({ status: "STOPPED" });
  });

  it("applies RETRY_FAILED with no cap recorded, past the automatic default, and the row lands", async () => {
    const f = await fixture();
    for (let n = 1; n <= MAX_TOTAL_ATTEMPTS_PER_DOMAIN; n += 1) await terminalAttempt(f.conveyor.id, f.sites[0]!.id, f.sites[0]!.domain, 0, n);
    const repository = new PlatformConveyorRepository(prisma as never);

    await expect(repository.retryFailed(f.conveyor.id, undefined, { actorId: f.user.id, selectedDomains: [] }))
      .resolves.toMatchObject({ result: "APPLIED" });

    expect(await prisma.placementConveyorAttempt.count({ where: { conveyorId: f.conveyor.id } })).toBe(MAX_TOTAL_ATTEMPTS_PER_DOMAIN + 1);
    const created = await prisma.placementConveyorAttempt.findFirstOrThrow({ where: { conveyorId: f.conveyor.id, status: "PENDING" } });
    expect(created.attemptNumber).toBe(MAX_TOTAL_ATTEMPTS_PER_DOMAIN + 1);
  });

  it("caps each input domain separately on a multi-domain conveyor", async () => {
    const f = await fixture({ maxTotalAttemptsPerDomain: 2 }, 2);
    await terminalAttempt(f.conveyor.id, f.sites[0]!.id, f.sites[0]!.domain, 0, 1);
    await terminalAttempt(f.conveyor.id, f.sites[0]!.id, f.sites[0]!.domain, 0, 2);
    await terminalAttempt(f.conveyor.id, f.sites[1]!.id, f.sites[1]!.domain, 1, 1);
    const repository = new PlatformConveyorRepository(prisma as never);

    // Domain 0 is at its cap, domain 1 is not. The call is all-or-nothing by design, so it refuses.
    await expect(repository.retryFailed(f.conveyor.id, undefined, { actorId: f.user.id, selectedDomains: [] }))
      .rejects.toThrow("CONVEYOR_ATTEMPT_CAP_REACHED");
    expect(await prisma.placementConveyorAttempt.count({ where: { conveyorId: f.conveyor.id } })).toBe(3);

    // Selecting only the under-cap domain is accepted, and only that domain gains a row.
    await expect(repository.retryFailed(f.conveyor.id, [f.sites[1]!.domain], { actorId: f.user.id, selectedDomains: [f.sites[1]!.domain] }))
      .resolves.toMatchObject({ result: "APPLIED" });
    expect(await prisma.placementConveyorAttempt.count({ where: { conveyorId: f.conveyor.id, inputIndex: 0 } })).toBe(2);
    expect(await prisma.placementConveyorAttempt.count({ where: { conveyorId: f.conveyor.id, inputIndex: 1 } })).toBe(2);
  });

  // ---------------------------------------------------------------- the AUTOMATIC settlement path, on a real database
  /** Drives one attempt to a terminal settlement with the given diagnostic and returns the durable row count.
   *  On eca0552, D-U7 forbids automatic retries after a submitted registration (registrationSubmits >= 1), leaving
   *  pre-submit captcha:dispatch_uncertain (registrationSubmits = 0) as the live automatic retry trigger.
   *  priorTerminal seeds extra TERMINAL rows on inputIndex 0 so a test can make the ROW COUNT, not the attempt number,
   *  the deciding check. attemptNumber lets a test put the settling attempt above 1. */
  async function settleOnce(
    capPolicy: Record<string, unknown>,
    diagnosticRef: string,
    registrationSubmits = 0,
    priorTerminal: number[] = [],
    attemptNumber = 1,
    ownerless = false,
    disposition: "INDETERMINATE" | "UNSUPPORTED" = "INDETERMINATE",
    next: "OPERATOR" | "NEW_INTENT" = "OPERATOR",
  ) {
    const suffix = randomUUID();
    const user = await prisma.user.create({ data: { email: `settle-${suffix}@example.test`, passwordHash: `f:${suffix}`, role: "operator" } });
    const project = await prisma.project.create({ data: { number: `settle-${suffix}`, targetUrl: "https://target.example.test", requiredLinks: 1, status: "running" } });
    const target = await prisma.targetLink.create({ data: { projectId: project.id, url: "https://target.example.test", anchor: "crypto blog" } });
    const site = await prisma.site.create({ data: { url: `https://${suffix}.fixture.example.test`, domain: `${suffix}.fixture.example.test`, status: "active", automationAllowed: true, permissionSource: "synthetic: attempt-cap PostgreSQL fixture" } });
    const intake = await prisma.siteIntakeBatch.create({ data: { targetUrl: target.url, requestedTests: 1 } });
    const projectRun = ownerless ? null : await prisma.projectRun.create({ data: { projectId: project.id, sequence: 1, status: "running", executionOwner: "vnext", executionAdmittedAt: new Date() } });
    const conveyor = await prisma.placementConveyor.create({ data: {
      idempotencyKey: `settle-${suffix}`, intakeBatchId: intake.id, targetLinkId: target.id, createdByUserId: user.id,
      projectRunId: projectRun?.id ?? null, projectRunSlot: projectRun ? 0 : null, inputDomains: [site.domain], status: "RUNNING",
      policy: {
        schemaVersion: "placement-conveyor-policy-v1", executionScope: "FULL_FLOW",
        // An ownerless LIVE conveyor is retired at claim (POLICY_BLOCKED), so the ownerless variant must be READONLY to
        // reach the settlement path at all.
        allowedEffects: ownerless ? "READONLY" : "LIVE",
        targetLinkId: target.id, maxPlacementMutations: ownerless ? 0 : 1, maxRegistrationSubmissions: ownerless ? 0 : 1, concurrency: 1, captchaSolves: 0,
        existingAccountsByDomain: {}, admission: { readOnlyAutomationAuthorized: true },
        providerCostForecast: forecastProjectRouteCost(
          { executorKind: "SEMANTIC_BROWSER", accountRouteKind: "FRESH_REGISTRATION", mailboxRequired: false, requiresProxy: false, maxCaptchaSolves: 0, captchaProvider: null },
          { get: (key: string) => key === "VNEXT_BROWSER_EXECUTION_PREPAID" ? "true" : undefined } as never,
        ),
        ...capPolicy,
      },
    } });
    for (const n of priorTerminal) {
      await prisma.placementConveyorAttempt.create({ data: {
        conveyorId: conveyor.id, siteId: site.id, domain: site.domain, inputIndex: 0, attemptNumber: n,
        route: "UNKNOWN", stage: "TERMINAL", status: "TERMINAL", outcome: "INTERNAL_ERROR",
      } });
    }
    const attempt = await prisma.placementConveyorAttempt.create({ data: {
      conveyorId: conveyor.id, siteId: site.id, domain: site.domain, inputIndex: 0, attemptNumber,
      route: "UNKNOWN", stage: "QUEUED", status: "PENDING", registrationSubmits,
    } });

    const flags = new PlatformFlagsService(new ConfigService({ BROWSER_EXECUTION_ENABLED: "true" }));
    const conveyors = new PlatformConveyorRepository(prisma as never);
    const claimed = await conveyors.claim(conveyor.id, attempt.id, randomUUID(), new Date(Date.now() + 600_000));
    const claimedRow = await prisma.placementConveyorAttempt.findUniqueOrThrow({ where: { id: attempt.id } });
    if (claimedRow.status !== "RUNNING" || !claimedRow.leaseOwner) throw new Error(`fixture not claimed: ${JSON.stringify(claimed)} row=${claimedRow.status}`);
    const runs = new PlatformRunService(prisma as never, flags);
    const run = await runs.createConveyorRun({ attemptId: attempt.id, conveyorId: conveyor.id, siteId: site.id, entityId: target.id, budgetMaxUsd: .26 });
    await conveyors.bindRun(attempt.id, run.id, { leaseOwner: claimedRow.leaseOwner, leaseGeneration: claimedRow.leaseGeneration });

    const queue = { addFulfillmentWorkJob: vi.fn(async () => undefined), addPlacementConveyorJob: vi.fn(async () => undefined) };
    const fulfillment = new PrismaPlacementFulfillmentRepository(prisma as never, queue as never, flags, () => new Date());
    await fulfillment.ensure(run.intentId as never);
    const request = await prisma.platformRunEvent.findFirstOrThrow({ where: { runId: run.id, eventType: "FULFILLMENT_WORK_REQUESTED" } });
    const workClaim = await fulfillment.claim(request.id as never, "worker_one");
    if (!workClaim || !("claim" in workClaim)) throw new Error("work not claimed");
    const receipt = {
      schemaVersion: "fulfillment-worker-receipt/v1" as const, workRef: request.id, generation: (workClaim as any).claim.generation,
      startedAt: new Date().toISOString(), finishedAt: new Date().toISOString(),
      fact: { kind: "WORK_STOPPED" as const, disposition, next, diagnosticRef },
    };
    return { conveyor, attempt, fulfillment, queue, settle: () => fulfillment.settle(request.id as never, "worker_one", receipt as never) };
  }

  const CAPTCHA_UNCERTAIN = "captcha:dispatch_uncertain";
  const EMAIL_TIMEOUT = "email-verification-mail-timeout:imap_auth_failed";

  it("creates no successor row on a capped conveyor when the automatic retry path fires", async () => {
    const f = await settleOnce({ maxTotalAttemptsPerDomain: 1 }, CAPTCHA_UNCERTAIN);

    await f.settle();

    expect(await prisma.placementConveyorAttempt.count({ where: { conveyorId: f.conveyor.id } })).toBe(1);
    expect(await prisma.placementConveyorAttempt.findUniqueOrThrow({ where: { id: f.attempt.id } })).toMatchObject({ status: "TERMINAL" });
  });

  it("creates the successor row on an uncapped conveyor, proving the fixture really reaches the retry path", async () => {
    const f = await settleOnce({}, CAPTCHA_UNCERTAIN);

    await f.settle();

    expect(await prisma.placementConveyorAttempt.count({ where: { conveyorId: f.conveyor.id } })).toBe(2);
    const successor = await prisma.placementConveyorAttempt.findFirstOrThrow({ where: { conveyorId: f.conveyor.id, status: "PENDING" } });
    expect(successor.attemptNumber).toBe(2);
  });

  it("preserves eca0552 D-U7 stricter guard: creates no successor after submitted registration email timeout even when uncapped", async () => {
    for (const policy of [{}, { maxTotalAttemptsPerDomain: 1 }, { maxTotalAttemptsPerDomain: 2 }] as Record<string, unknown>[]) {
      const f = await settleOnce(policy, EMAIL_TIMEOUT, 1, [], 1, false, "UNSUPPORTED", "NEW_INTENT");
      await f.settle();
      expect(await prisma.placementConveyorAttempt.count({ where: { conveyorId: f.conveyor.id } })).toBe(1);
      expect(await prisma.placementConveyorAttempt.count({ where: { conveyorId: f.conveyor.id, status: "PENDING" } })).toBe(0);
    }
  });

  it("stays at one row when a capped settlement is delivered twice", async () => {
    const f = await settleOnce({ maxTotalAttemptsPerDomain: 1 }, CAPTCHA_UNCERTAIN);

    await f.settle();
    await f.settle();
    await f.fulfillment.recover();

    expect(await prisma.placementConveyorAttempt.count({ where: { conveyorId: f.conveyor.id } })).toBe(1);
    // Recovery may still enqueue a conveyor job. That is not a leak as long as every attempt it could point at is
    // TERMINAL, because a worker claiming a terminal attempt gets "terminal" back and creates nothing. Assert the
    // durable fact rather than the absence of a call.
    expect(await prisma.placementConveyorAttempt.count({ where: { conveyorId: f.conveyor.id, status: { in: ["PENDING", "RUNNING"] } } })).toBe(0);
    // recover() scans the WHOLE database and will dispatch other tests' conveyors, so a bare "not called" assertion
    // would be wrong. Assert the absence that matters: nothing is dispatched for OUR conveyor at all.
    expect((f.queue.addPlacementConveyorJob.mock.calls as unknown as [string, string][]).filter((c) => c[0] === f.conveyor.id)).toHaveLength(0);
  });

  it("dispatches nothing through recovery after a capped settlement", async () => {
    const f = await settleOnce({ maxTotalAttemptsPerDomain: 1 }, CAPTCHA_UNCERTAIN);

    await f.settle();
    await f.fulfillment.recover();
    await f.fulfillment.recover();

    expect(await prisma.placementConveyorAttempt.count({ where: { conveyorId: f.conveyor.id } })).toBe(1);
    expect(await prisma.placementConveyorAttempt.count({ where: { conveyorId: f.conveyor.id, status: { in: ["PENDING", "RUNNING"] } } })).toBe(0);
    // recover() scans the WHOLE database, so in a shared test database it also picks up fixtures from other tests in
    // this file. Scope the check to this conveyor: nothing it dispatches for OUR conveyor may be claimable.
    expect((f.queue.addPlacementConveyorJob.mock.calls as unknown as [string, string][]).filter((c) => c[0] === f.conveyor.id)).toHaveLength(0);
  });

  it("refuses an operator retry on a project-owned conveyor by ownership, before the cap is ever consulted", async () => {
    const f = await settleOnce({ maxTotalAttemptsPerDomain: 1 }, CAPTCHA_UNCERTAIN);
    await f.settle();
    const conveyors = new PlatformConveyorRepository(prisma as never);
    await prisma.placementConveyor.update({ where: { id: f.conveyor.id }, data: { status: "STOPPED" } });

    // Name the guard that actually fires. The cap gate is NOT what refuses here, and the earlier title claimed it was.
    await expect(conveyors.retryFailed(f.conveyor.id, undefined, { actorId: "irrelevant", selectedDomains: [] }))
      .rejects.toThrow("PROJECT_OWNED_CONVEYOR_REQUIRES_PROJECT_CONTROL");

    expect(await prisma.placementConveyorAttempt.count({ where: { conveyorId: f.conveyor.id } })).toBe(1);
  });

  it("caps the automatic path above attempt number one, decided by the attempt number alone", async () => {
    // cap 2, NO prior rows, the settling attempt is number 2. The row count is 1, below the cap, so the transactional
    // count cannot refuse; only attemptNumber >= cap can. That isolates the cheap check from the count guard.
    const f = await settleOnce({ maxTotalAttemptsPerDomain: 2 }, CAPTCHA_UNCERTAIN, 0, [], 2);

    await f.settle();

    expect(await prisma.placementConveyorAttempt.count({ where: { conveyorId: f.conveyor.id } })).toBe(1);
    expect(await prisma.placementConveyorAttempt.count({ where: { conveyorId: f.conveyor.id, status: "PENDING" } })).toBe(0);
  });

  it("caps the automatic path on the ROW COUNT when it exceeds the attempt number", async () => {
    // cap 3; rows numbered 5 and 6 already exist; the settling attempt is number 1. attemptNumber 1 < 3 passes the cheap
    // check, so only the transactional count (3 >= 3) can refuse. This is the divergence the count guard exists for.
    const f = await settleOnce({ maxTotalAttemptsPerDomain: 3 }, CAPTCHA_UNCERTAIN, 0, [5, 6], 1);

    await f.settle();

    expect(await prisma.placementConveyorAttempt.count({ where: { conveyorId: f.conveyor.id } })).toBe(3);
    expect(await prisma.placementConveyorAttempt.count({ where: { conveyorId: f.conveyor.id, status: "PENDING" } })).toBe(0);
  });

  // ---------------------------------------------------------------- settlement racing operator retry
  // The gap named in the report was "a settlement racing an operator retry". Closing it turned out to mean SHOWING WHY
  // the race is unreachable rather than manufacturing it: the two paths have mutually exclusive ownership preconditions.
  // shouldRetrySubmittedEmailDelivery requires conveyor.projectRunId to be set
  // (placement-fulfillment-durable-internal.ts); retryFailed refuses exactly that case
  // (platform-conveyor.service.ts). One conveyor can satisfy at most one of them, and projectRunId is immutable after insert.

  it("refuses the operator retry while the automatic settlement runs on the same project-owned conveyor", async () => {
    const f = await settleOnce({ maxTotalAttemptsPerDomain: 1 }, CAPTCHA_UNCERTAIN);
    const conveyors = new PlatformConveyorRepository(prisma as never);
    const actor = await prisma.user.findFirstOrThrow({ where: { role: "operator" } });

    // Fired together, against one conveyor, with no ordering imposed.
    const [settled, retried] = await Promise.allSettled([
      f.settle(),
      conveyors.retryFailed(f.conveyor.id, undefined, { actorId: actor.id, selectedDomains: [] }),
    ]);

    expect(settled.status).toBe("fulfilled");
    expect(retried.status).toBe("rejected");
    expect(String((retried as PromiseRejectedResult).reason)).toContain("PROJECT_OWNED_CONVEYOR_REQUIRES_PROJECT_CONTROL");
    // The committed outcome is what matters: the cap held and no successor exists.
    expect(await prisma.placementConveyorAttempt.count({ where: { conveyorId: f.conveyor.id } })).toBe(1);
    expect(await prisma.placementConveyorAttempt.count({ where: { conveyorId: f.conveyor.id, status: { in: ["PENDING", "RUNNING"] } } })).toBe(0);
  });

  it("creates no successor when an OWNERLESS conveyor settles with a retry diagnostic, which pins the ownership clause", async () => {
    // Without this the exclusion argument rests on an unpinned line. Delete `!attempt.conveyor.projectRunId` from
    // shouldRetrySubmittedEmailDelivery and every other test here stays green, because they all set
    // projectRunId; this one goes red, because an ownerless conveyor would then gain a successor.
    const f = await settleOnce({}, CAPTCHA_UNCERTAIN, 0, [], 1, true);

    const stored = await prisma.placementConveyor.findUniqueOrThrow({ where: { id: f.conveyor.id }, select: { projectRunId: true } });
    expect(stored.projectRunId).toBeNull();

    await f.settle();

    expect(await prisma.placementConveyorAttempt.count({ where: { conveyorId: f.conveyor.id } })).toBe(1);
    expect(await prisma.placementConveyorAttempt.count({ where: { conveyorId: f.conveyor.id, status: "PENDING" } })).toBe(0);
  });

  it("cannot reach the automatic successor path on the ownerless conveyor where operator retry is allowed", async () => {
    // The mirror. An ownerless READONLY conveyor is the only kind retryFailed accepts, and it is exactly the kind the
    // automatic successor predicate rejects, so the two can never contend for one conveyor.
    const f = await fixture({ maxTotalAttemptsPerDomain: 2 });
    await terminalAttempt(f.conveyor.id, f.sites[0]!.id, f.sites[0]!.domain, 0, 1);
    const conveyors = new PlatformConveyorRepository(prisma as never);

    const stored = await prisma.placementConveyor.findUniqueOrThrow({ where: { id: f.conveyor.id }, select: { projectRunId: true } });
    expect(stored.projectRunId).toBeNull();

    await expect(conveyors.retryFailed(f.conveyor.id, undefined, { actorId: f.user.id, selectedDomains: [] }))
      .resolves.toMatchObject({ result: "APPLIED" });
    expect(await prisma.placementConveyorAttempt.count({ where: { conveyorId: f.conveyor.id } })).toBe(2);
  });

  it("holds the cap when a settlement and an operator retry race on the ONE conveyor kind that allows both", async () => {
    // The reachable half of the reported race. An ownerless READONLY conveyor is the only kind where the settlement path
    // runs AND retryFailed is accepted, so this is where the two can genuinely contend. Whoever wins, the committed row
    // count must not exceed the cap. Note the automatic successor cannot fire here anyway, by the ownership clause the
    // test above pins; what is being raced is the OPERATOR path against a settlement in flight.
    const f = await settleOnce({ maxTotalAttemptsPerDomain: 1 }, CAPTCHA_UNCERTAIN, 0, [], 1, true);
    const conveyors = new PlatformConveyorRepository(prisma as never);
    const actor = await prisma.user.findFirstOrThrow({ where: { role: "operator" } });

    const [settled, retried] = await Promise.allSettled([
      f.settle(),
      conveyors.retryFailed(f.conveyor.id, undefined, { actorId: actor.id, selectedDomains: [] }),
    ]);

    // The settlement must complete. The retry may be refused because an attempt is still RUNNING, or because the cap is
    // reached once it terminalizes; either is a correct outcome and both are recorded rather than asserted as one.
    expect(settled.status).toBe("fulfilled");
    const retryOutcome = retried.status === "fulfilled" ? "applied" : String((retried as PromiseRejectedResult).reason);
    expect(retryOutcome === "applied" || /terminal|CONVEYOR_ATTEMPT_CAP_REACHED|retryable/.test(retryOutcome)).toBe(true);
    // The invariant that matters, whichever way the race went.
    expect(await prisma.placementConveyorAttempt.count({ where: { conveyorId: f.conveyor.id } })).toBeLessThanOrEqual(1);
  });

  // ---------------------------------------------------------------- one_running_per_conveyor
  it("refuses a second RUNNING attempt on the same conveyor, even on a different input domain", async () => {
    // A partial unique index defined only in raw migration SQL and invisible in schema.prisma. A different inputIndex is
    // used deliberately so one_open_per_member cannot be what refuses.
    const f = await fixture({}, 2);
    await prisma.placementConveyorAttempt.create({ data: {
      conveyorId: f.conveyor.id, siteId: f.sites[0]!.id, domain: f.sites[0]!.domain, inputIndex: 0, attemptNumber: 1,
      route: "UNKNOWN", stage: "EXECUTING", status: "RUNNING",
    } });

    await expect(prisma.placementConveyorAttempt.create({ data: {
      conveyorId: f.conveyor.id, siteId: f.sites[1]!.id, domain: f.sites[1]!.domain, inputIndex: 1, attemptNumber: 1,
      route: "UNKNOWN", stage: "EXECUTING", status: "RUNNING",
    } })).rejects.toThrow(/one_running_per_conveyor|Unique constraint/);

    expect(await prisma.placementConveyorAttempt.count({ where: { conveyorId: f.conveyor.id, status: "RUNNING" } })).toBe(1);
    // A PENDING row on that other domain is fine, which is what makes the index about concurrency and not about totals.
    await prisma.placementConveyorAttempt.create({ data: {
      conveyorId: f.conveyor.id, siteId: f.sites[1]!.id, domain: f.sites[1]!.domain, inputIndex: 1, attemptNumber: 1,
      route: "UNKNOWN", stage: "QUEUED", status: "PENDING",
    } });
    expect(await prisma.placementConveyorAttempt.count({ where: { conveyorId: f.conveyor.id } })).toBe(2);
  });

  // ---------------------------------------------------------------- non-object persisted policy
  // Closing this gap changed what it is. The fake-based tests fed non-object policies in memory; against the real
  // database the first attempt to UPDATE a policy into a non-object was refused outright by the trigger
  // PlacementConveyor_policy_immutable, CREATED in migrations/20260811120000_canonical_placement_conveyor:116-118; the
  // later migration 20260820090000 only replaces that trigger's function body. It fires BEFORE UPDATE, so no update can
  // corrupt a policy. It does NOT cover delete-then-insert. The creation-time case below is reachable through raw Prisma
  // only: the application's sole conveyor creator builds an object literal, so no application path can produce a
  // non-object policy.

  it("refuses to mutate a persisted conveyor policy at all, so a readable policy cannot be corrupted in place", async () => {
    const f = await fixture({ maxTotalAttemptsPerDomain: 1 });

    await expect(prisma.$executeRawUnsafe(`UPDATE "PlacementConveyor" SET policy = '"corrupt"'::jsonb WHERE id = $1`, f.conveyor.id))
      .rejects.toThrow("immutable");

    const stored = await prisma.placementConveyor.findUniqueOrThrow({ where: { id: f.conveyor.id }, select: { policy: true } });
    expect(recordedMaxTotalAttempts(stored.policy)).toBe(1);
  });

  it("fails closed for a non-object policy written at creation, through a real database round trip", async () => {
    for (const literal of ["corrupt", 42, true, [1, 2]] as unknown[]) {
      const suffix = randomUUID();
      const user = await prisma.user.create({ data: { email: `np-${suffix}@example.test`, passwordHash: `f:${suffix}`, role: "operator" } });
      const project = await prisma.project.create({ data: { number: `np-${suffix}`, targetUrl: "https://target.example.test", requiredLinks: 1 } });
      const target = await prisma.targetLink.create({ data: { projectId: project.id, url: "https://target.example.test", anchor: "crypto blog" } });
      const intake = await prisma.siteIntakeBatch.create({ data: { targetUrl: target.url, requestedTests: 1 } });
      const conveyor = await prisma.placementConveyor.create({ data: {
        idempotencyKey: `np-${suffix}`, intakeBatchId: intake.id, targetLinkId: target.id, createdByUserId: user.id,
        inputDomains: [`${suffix}.example.test`], status: "STOPPED", policy: literal as never,
      } });

      const stored = await prisma.placementConveyor.findUniqueOrThrow({ where: { id: conveyor.id }, select: { policy: true } });
      expect(recordedMaxTotalAttempts(stored.policy)).toBe(1);
      expect(effectiveMaxTotalAttempts(stored.policy)).toBe(1);
    }
  });

  // ---------------------------------------------------------------- racing writers
  it("lets at most one of two concurrent RETRY_FAILED calls create a row — decided by the unique index, not the cap", async () => {
    const f = await fixture({ maxTotalAttemptsPerDomain: 2 });
    await terminalAttempt(f.conveyor.id, f.sites[0]!.id, f.sites[0]!.domain, 0, 1);
    const repository = new PlatformConveyorRepository(prisma as never);

    const results = await Promise.allSettled([
      repository.retryFailed(f.conveyor.id, undefined, { actorId: f.user.id, selectedDomains: [] }),
      repository.retryFailed(f.conveyor.id, undefined, { actorId: f.user.id, selectedDomains: [] }),
    ]);

    // Both transactions see count 1 < cap 2, so the cap gate admits BOTH. The single winner comes from
    // PlacementConveyorAttempt_conveyorId_inputIndex_attemptNumber_key. This test would pass with the cap deleted; it is
    // evidence about the database, not about the cap. The next test is the one that races the cap itself.
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(await prisma.placementConveyorAttempt.count({ where: { conveyorId: f.conveyor.id } })).toBe(2);
  });

  it("refuses BOTH of two concurrent RETRY_FAILED calls when the cap is already reached", async () => {
    const f = await fixture({ maxTotalAttemptsPerDomain: 1 });
    await terminalAttempt(f.conveyor.id, f.sites[0]!.id, f.sites[0]!.domain, 0, 1);
    const repository = new PlatformConveyorRepository(prisma as never);

    const results = await Promise.allSettled([
      repository.retryFailed(f.conveyor.id, undefined, { actorId: f.user.id, selectedDomains: [] }),
      repository.retryFailed(f.conveyor.id, undefined, { actorId: f.user.id, selectedDomains: [] }),
    ]);

    // Without the gate the database alone would still not allow two open successors. Both calls would insert the same
    // (conveyorId, inputIndex, attemptNumber), so PlacementConveyorAttempt_conveyorId_inputIndex_attemptNumber_key
    // refuses one of them; one_open_per_member would also forbid two open rows on that member. Either way one lands and
    // one is refused. The gate is what turns "one and one" into "zero and zero". Delete it and this test goes red.
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(0);
    for (const r of results) expect(String((r as PromiseRejectedResult).reason)).toContain("CONVEYOR_ATTEMPT_CAP_REACHED");
    expect(await prisma.placementConveyorAttempt.count({ where: { conveyorId: f.conveyor.id } })).toBe(1);
  });

  it("rolls back the whole refused retry, leaving no audit row and no attempt row", async () => {
    const f = await fixture({ maxTotalAttemptsPerDomain: 1 });
    await terminalAttempt(f.conveyor.id, f.sites[0]!.id, f.sites[0]!.domain, 0, 1);
    const before = await prisma.auditEvent.count({ where: { entityId: f.conveyor.id } });
    const repository = new PlatformConveyorRepository(prisma as never);

    await expect(repository.retryFailed(f.conveyor.id, undefined, { actorId: f.user.id, selectedDomains: [] }))
      .rejects.toThrow("CONVEYOR_ATTEMPT_CAP_REACHED");

    expect(await prisma.placementConveyorAttempt.count({ where: { conveyorId: f.conveyor.id } })).toBe(1);
    expect(await prisma.auditEvent.count({ where: { entityId: f.conveyor.id } })).toBe(before);
  });
});
