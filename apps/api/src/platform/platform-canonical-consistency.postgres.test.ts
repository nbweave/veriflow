import { randomUUID } from "node:crypto";
import { Prisma, PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PlatformConveyorRepository } from "./platform-conveyor.service";
import { PLATFORM_EXECUTION_SCOPES, PLACEMENT_CONVEYOR_OUTCOMES } from "./platform-conveyor-contract";
import type { AgentWorkflowOutcome } from "./platform-agent-workflow";
import { finalizePlacementMutationIntent, preparePlacementMutationIntent } from "./platform-placement-mutation-intent";
import { PlatformRunService } from "./platform-run.service";
import { PlacementReadService } from "../placements/placement-read.service";

const databaseUrl = process.env.CANONICAL_CONSISTENCY_TEST_DATABASE_URL;
const describePostgres = databaseUrl ? describe : describe.skip;

describePostgres("canonical consistency contract matrix on PostgreSQL", () => {
  const prisma = new PrismaClient({ datasourceUrl: databaseUrl });
  const repository = new PlatformConveyorRepository(prisma as never);
  const runs = new PlatformRunService(prisma as never, { assertPipelineEnabled() {} } as never);
  const placements = new PlacementReadService(prisma as never);

  beforeAll(async () => { await prisma.$connect(); });
  afterAll(async () => { await prisma.$disconnect(); });

  it("persists every execution scope and every canonical success/failure outcome", async () => {
    for (const scope of PLATFORM_EXECUTION_SCOPES) {
      const fixture = await createFixture(prisma, scope);
      const stored = await prisma.placementConveyor.findUniqueOrThrow({ where: { id: fixture.conveyor.id } });
      expect((stored.policy as { executionScope: string }).executionScope).toBe(scope);
    }
    const fixture = await createFixture(prisma, "FULL_FLOW");
    for (const outcome of PLACEMENT_CONVEYOR_OUTCOMES) {
      await prisma.placementConveyorAttempt.update({ where: { id: fixture.attempt.id }, data: { outcome } });
      await expect(prisma.placementConveyorAttempt.findUniqueOrThrow({ where: { id: fixture.attempt.id } })).resolves.toMatchObject({ outcome });
    }
    await expect(prisma.$executeRaw(Prisma.sql`UPDATE "PlacementConveyorAttempt" SET "outcome" = 'NOT_A_CANONICAL_OUTCOME' WHERE "id" = ${fixture.attempt.id}`)).rejects.toThrow();
  });

  it("requires public-link quality only for canonical anonymous VNext verification", async () => {
    const constraints = await prisma.$queryRaw<Array<{ validated: boolean }>>(Prisma.sql`
      SELECT convalidated AS validated
      FROM pg_constraint
      WHERE conname = 'PlacementEvidence_vnext_verified_public_class_check'
    `);
    expect(constraints).toEqual([{ validated: false }]);

    const canonical = await createFixture(prisma, "FULL_FLOW");
    await expect(prisma.placementEvidence.create({
      data: {
        runId: canonical.run.id,
        publicUrl: "https://fixture.example.test/profile/canonical",
        verificationSource: "vnext_anonymous_browser",
        verificationStatus: "verified",
        sourceLane: "VNEXT",
        checkedAt: new Date(),
      },
    })).rejects.toThrow();

    const agent = await createFixture(prisma, "FULL_FLOW");
    await expect(prisma.placementEvidence.create({
      data: {
        runId: agent.run.id,
        publicUrl: "https://fixture.example.test/profile/agent",
        verificationSource: "agent_anonymous_public_verifier",
        verificationStatus: "verified",
        sourceLane: "VNEXT",
        checkedAt: new Date(),
      },
    })).rejects.toThrow();
    await expect(prisma.placementEvidence.create({
      data: {
        runId: agent.run.id,
        publicUrl: "https://fixture.example.test/profile/agent",
        verificationSource: "agent_anonymous_public_verifier",
        verificationStatus: "verified",
        publicLinkClass: "public_nofollow",
        sourceLane: "VNEXT",
        checkedAt: new Date(),
      },
    })).resolves.toMatchObject({ publicLinkClass: "public_nofollow" });
  });

  it("keeps historical VNext Job and Placement projections permanently read-only", async () => {
    const fixture = await createFixture(prisma, "FULL_FLOW");
    await prisma.placementConveyorAttempt.update({
      where: { id: fixture.attempt.id },
      data: { status: "TERMINAL", outcome: "UNSUPPORTED", finishedAt: new Date(), leaseOwner: null, leaseExpiresAt: null },
    });

    await expect(prisma.job.create({
      data: {
        projectId: fixture.project.id,
        siteId: fixture.site.id,
        targetLinkId: fixture.target.id,
        status: "succeeded",
        sourceLane: "VNEXT",
      },
    })).rejects.toThrow("VNEXT_LEGACY_PROJECTION_RETIRED");

    const legacyJob = await prisma.job.create({
      data: {
        projectId: fixture.project.id,
        siteId: fixture.site.id,
        targetLinkId: fixture.target.id,
        status: "succeeded",
        sourceLane: "LEGACY",
      },
    });
    await expect(prisma.job.update({ where: { id: legacyJob.id }, data: { sourceLane: "VNEXT" } }))
      .rejects.toThrow("VNEXT_LEGACY_PROJECTION_RETIRED");
    await expect(prisma.placement.create({
      data: {
        projectId: fixture.project.id,
        siteId: fixture.site.id,
        jobId: legacyJob.id,
        placedUrl: "https://fixture.example.test/profile/retired-projection",
        sourceLane: "VNEXT",
      },
    })).rejects.toThrow("VNEXT_LEGACY_PROJECTION_RETIRED");

    const legacyPlacement = await prisma.placement.create({
      data: {
        projectId: fixture.project.id,
        siteId: fixture.site.id,
        jobId: legacyJob.id,
        placedUrl: "https://fixture.example.test/profile/legacy-history",
        sourceLane: "LEGACY",
      },
    });
    await expect(prisma.placement.update({ where: { id: legacyPlacement.id }, data: { sourceLane: "VNEXT" } }))
      .rejects.toThrow("VNEXT_LEGACY_PROJECTION_RETIRED");
    await prisma.placement.delete({ where: { id: legacyPlacement.id } });
    await prisma.job.delete({ where: { id: legacyJob.id } });

    await expect(prisma.$transaction(async (tx) => {
      await tx.$executeRawUnsafe('ALTER TABLE "Job" DISABLE TRIGGER "Job_guard_vnext_projection_retired"');
      const historical = await tx.job.create({
        data: {
          projectId: fixture.project.id,
          siteId: fixture.site.id,
          targetLinkId: fixture.target.id,
          status: "succeeded",
          sourceLane: "VNEXT",
        },
      });
      await tx.$executeRawUnsafe('ALTER TABLE "Job" ENABLE TRIGGER "Job_guard_vnext_projection_retired"');
      await tx.job.update({ where: { id: historical.id }, data: { sourceLane: "LEGACY" } });
    })).rejects.toThrow("VNEXT_LEGACY_PROJECTION_RETIRED");

    const secondLegacyJob = await prisma.job.create({
      data: {
        projectId: fixture.project.id,
        siteId: fixture.site.id,
        targetLinkId: fixture.target.id,
        status: "succeeded",
        sourceLane: "LEGACY",
      },
    });
    await expect(prisma.$transaction(async (tx) => {
      await tx.$executeRawUnsafe('ALTER TABLE "Placement" DISABLE TRIGGER "Placement_guard_vnext_projection_retired"');
      const historical = await tx.placement.create({
        data: {
          projectId: fixture.project.id,
          siteId: fixture.site.id,
          jobId: secondLegacyJob.id,
          placedUrl: "https://fixture.example.test/profile/historical-vnext",
          sourceLane: "VNEXT",
        },
      });
      await tx.$executeRawUnsafe('ALTER TABLE "Placement" ENABLE TRIGGER "Placement_guard_vnext_projection_retired"');
      await tx.placement.update({ where: { id: historical.id }, data: { sourceLane: "LEGACY" } });
    })).rejects.toThrow("VNEXT_LEGACY_PROJECTION_RETIRED");
  });

  it("admits the project scheduling status through the PostgreSQL constraint", async () => {
    const fixture = await createFixture(prisma, "FULL_FLOW", true, {
      runStatus: "queued",
      conveyorStatus: "ADMISSION_PENDING",
      admitted: false,
    });

    await expect(prisma.placementConveyor.findUniqueOrThrow({
      where: { id: fixture.conveyor.id },
    })).resolves.toMatchObject({
      projectRunId: fixture.projectRun?.id,
      projectRunSlot: 0,
      status: "ADMISSION_PENDING",
    });
  });

  it("rejects rebinding immutable conveyor ownership after creation", async () => {
    const fixture = await createFixture(prisma, "FULL_FLOW");
    const projectRun = await prisma.projectRun.create({
      data: {
        projectId: fixture.project.id,
        sequence: 1,
        status: "queued",
        executionOwner: "vnext",
      },
    });

    await expect(prisma.placementConveyor.update({
      where: { id: fixture.conveyor.id },
      data: { projectRunId: projectRun.id, projectRunSlot: 0 },
    })).rejects.toThrow("project ownership are immutable");
  });

  it("serializes project pause before conveyor completion with the shared advisory lock", async () => {
    const fixture = await createFixture(prisma, "FULL_FLOW", true, {
      runStatus: "running",
      conveyorStatus: "RUNNING",
      admitted: true,
    });
    const projectRun = fixture.projectRun!;
    await prisma.project.update({ where: { id: fixture.project.id }, data: { status: "running" } });
    await prisma.placementConveyorAttempt.update({
      where: { id: fixture.attempt.id },
      data: { status: "PENDING", leaseOwner: null, leaseExpiresAt: null, startedAt: null },
    });

    let releaseControl!: () => void;
    let controlLocked!: () => void;
    const release = new Promise<void>((resolve) => { releaseControl = resolve; });
    const locked = new Promise<void>((resolve) => { controlLocked = resolve; });
    const control = prisma.$transaction(async (tx) => {
      await tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${`project-status:${fixture.project.id}`}))`);
      await tx.project.update({ where: { id: fixture.project.id }, data: { status: "paused" } });
      await tx.projectRun.update({ where: { id: projectRun.id }, data: { status: "paused", pausedAt: new Date() } });
      await tx.placementConveyor.update({ where: { id: fixture.conveyor.id }, data: { status: "STOPPED", stopRequestedAt: new Date() } });
      controlLocked();
      await release;
    });
    await locked;
    const completion = repository.nextRunnable(fixture.conveyor.id);
    await expect(Promise.race([
      completion.then(() => "completed"),
      new Promise<string>((resolve) => setTimeout(() => resolve("blocked"), 50)),
    ])).resolves.toBe("blocked");
    releaseControl();
    await control;

    await expect(completion).resolves.toBeNull();
    await expect(prisma.placementConveyor.findUniqueOrThrow({ where: { id: fixture.conveyor.id } }))
      .resolves.toMatchObject({ status: "STOPPED" });
  });

  it("keeps readonly/account success out of retries and computes evidence-qualified systemSuccess", async () => {
    const fixture = await createFixture(prisma, "EXISTING_ACCOUNT_READONLY_DISCOVERY");
    await prisma.placementConveyor.update({ where: { id: fixture.conveyor.id }, data: { status: "COMPLETED", finishedAt: new Date() } });
    await prisma.placementConveyorAttempt.update({ where: { id: fixture.attempt.id }, data: { status: "TERMINAL", outcome: "HUMAN_REQUIRED", finishedAt: new Date(), leaseOwner: null, leaseExpiresAt: null } });
    await expect(repository.inspect(fixture.conveyor.id)).resolves.toMatchObject({ summary: { systemSuccess: false } });

    await prisma.placementConveyorAttempt.update({ where: { id: fixture.attempt.id }, data: { outcome: "READONLY_DISCOVERY_COMPLETE" } });
    await expect(repository.inspect(fixture.conveyor.id)).resolves.toMatchObject({ summary: { systemSuccess: true } });
    await expect(repository.retryFailed(fixture.conveyor.id, undefined, controlAudit(fixture.user.id))).rejects.toThrow("No selected failed attempts are retryable");

    await prisma.placementConveyorAttempt.update({ where: { id: fixture.attempt.id }, data: { outcome: "INTERNAL_ERROR" } });
    await expect(repository.inspect(fixture.conveyor.id)).resolves.toMatchObject({ summary: { systemSuccess: false } });

    const retry = await createFixture(prisma, "ANONYMOUS_READONLY_RESEARCH");
    await prisma.placementConveyorAttempt.update({ where: { id: retry.attempt.id }, data: { status: "TERMINAL", outcome: "INTERNAL_ERROR", finishedAt: new Date(), leaseOwner: null, leaseExpiresAt: null } });
    await repository.retryFailed(retry.conveyor.id, undefined, controlAudit(retry.user.id));
    await expect(prisma.placementConveyorAttempt.count({ where: { conveyorId: retry.conveyor.id } })).resolves.toBe(2);
  });

  it("settles a retired pre-VNext intent after its executor lease expires", async () => {
    const fixture = await createFixture(prisma, "FULL_FLOW");
    const intent = await preparePlacementMutationIntent(prisma as never, fixture.intentInput);
    expect(intent).toMatchObject({ status: "PREPARED", mutationGeneration: 1, leaseGeneration: fixture.fence.leaseGeneration, leaseOwner: fixture.fence.leaseOwner });

    await prisma.placementConveyorAttempt.update({ where: { id: fixture.attempt.id }, data: { leaseExpiresAt: new Date(Date.now() - 1_000) } });
    await expect(repository.claim(fixture.conveyor.id, fixture.attempt.id, randomUUID(), new Date(Date.now() + 60_000))).resolves.toMatchObject({ state: "terminal", outcome: "INTERNAL_ERROR" });
    await expect(prisma.placementMutationIntent.findUniqueOrThrow({ where: { id: intent.id } })).resolves.toMatchObject({ status: "SETTLED", reconciliationCode: "EXECUTOR_LEASE_EXPIRED_AFTER_PLACEMENT_INTENT" });
    await expect(prisma.placementConveyorAttempt.findUniqueOrThrow({ where: { id: fixture.attempt.id } })).resolves.toMatchObject({ status: "TERMINAL", blockerCode: "PLACEMENT_RECONCILIATION_REQUIRED" });
  });

  it("reclaims an expired attempt after quarantine without overwriting its evidence", async () => {
    const fixture = await createFixture(prisma, "FULL_FLOW", true, {
      runStatus: "running",
      conveyorStatus: "RUNNING",
      admitted: true,
    });
    const intent = await preparePlacementMutationIntent(prisma as never, fixture.intentInput);
    const reconciledAt = new Date(Date.now() - 5_000);
    await prisma.placementMutationIntent.update({
      where: { id: intent.id },
      data: { sourceLane: "VNEXT", status: "QUARANTINED", reconciledAt, reconciliationCode: "FIRST_QUARANTINE_EVIDENCE" },
    });
    await prisma.project.update({ where: { id: fixture.project.id }, data: { status: "running" } });
    await prisma.placementConveyorAttempt.update({ where: { id: fixture.attempt.id }, data: { leaseExpiresAt: new Date(Date.now() - 1_000) } });

    await expect(repository.claim(fixture.conveyor.id, fixture.attempt.id, randomUUID(), new Date(Date.now() + 60_000)))
      .resolves.toMatchObject({ state: "claimed", leaseGeneration: fixture.fence.leaseGeneration + 1 });
    await expect(prisma.placementMutationIntent.findUniqueOrThrow({ where: { id: intent.id } })).resolves.toMatchObject({
      status: "QUARANTINED",
      reconciledAt,
      reconciliationCode: "FIRST_QUARANTINE_EVIDENCE",
    });
  });

  it("rejects a stale executor and exposes idempotent VERIFIED_PUBLIC through canonical product Results only", async () => {
    const stale = await createFixture(prisma, "FULL_FLOW");
    await expect(runs.recordBusinessOutcome({ id: stale.run.id, expectedVersion: 0, payload: failurePayload({ leaseOwner: "stale-owner", leaseGeneration: stale.fence.leaseGeneration }) })).rejects.toThrow("CONVEYOR_EXECUTION_FENCED");
    await expect(prisma.platformRun.findUniqueOrThrow({ where: { id: stale.run.id } })).resolves.toMatchObject({ status: "DISCOVERED", version: 0 });

    const fixture = await createFixture(prisma, "FULL_FLOW");
    const intent = await preparePlacementMutationIntent(prisma as never, fixture.intentInput);
    await finalizePlacementMutationIntent(prisma as never, intent.id, "DISPATCHED", "POSTGRES_FIXTURE_DISPATCHED");
    const payload = verifiedPayload(fixture.fence);
    await expect(runs.recordBusinessOutcome({ id: fixture.run.id, expectedVersion: 0, payload })).resolves.toMatchObject({ status: "LIVE" });
    await expect(runs.recordBusinessOutcome({ id: fixture.run.id, expectedVersion: 0, payload })).resolves.toMatchObject({ status: "LIVE" });

    await expect(prisma.job.count({ where: { runId: fixture.run.id, sourceLane: "VNEXT" } })).resolves.toBe(0);
    await expect(prisma.placement.count({ where: { runId: fixture.run.id, sourceLane: "VNEXT" } })).resolves.toBe(0);
    await expect(prisma.placementEvidence.count({ where: { runId: fixture.run.id } })).resolves.toBe(1);
    await expect(placements.list(fixture.project.id)).resolves.toEqual([
      expect.objectContaining({
        id: expect.stringMatching(/^canonical:/u),
        canonicalEvidenceId: expect.any(String),
        placedUrl: "https://fixture.example.test/profile/current",
        sourceLane: "VNEXT",
      }),
    ]);
    await expect(prisma.placementMutationIntent.findUniqueOrThrow({ where: { id: intent.id } })).resolves.toMatchObject({ status: "VERIFIED" });
  });

});

async function createFixture(
  prisma: PrismaClient,
  executionScope: typeof PLATFORM_EXECUTION_SCOPES[number],
  withExistingAccount = true,
  projectOwnership?: {
    runStatus: "queued" | "running";
    conveyorStatus: "ADMISSION_PENDING" | "RUNNING";
    admitted: boolean;
  },
) {
  const suffix = randomUUID();
  const user = await prisma.user.create({ data: { email: `canonical-operator-${suffix}@example.test`, passwordHash: `fixture:${suffix}`, role: "operator" } });
  const project = await prisma.project.create({ data: { number: `canonical-${suffix}`, targetUrl: "https://target.example.test", requiredLinks: 10 } });
  const target = await prisma.targetLink.create({ data: { projectId: project.id, url: "https://target.example.test", anchor: "Canonical target" } });
  const site = await prisma.site.create({ data: { url: `https://${suffix}.fixture.example.test`, domain: `${suffix}.fixture.example.test`, status: "active", automationAllowed: true, permissionSource: "synthetic: canonical PostgreSQL fixture" } });
  const email = await prisma.emailAccount.create({ data: { email: `canonical-${suffix}@example.test`, secretRef: `secret://email/${suffix}` } });
  const credential = await prisma.siteAccountCredential.create({ data: { siteId: site.id, emailAccountId: email.id, secretRef: `secret://credential/${suffix}`, status: "confirmed", confirmedAt: new Date() } });
  const intake = await prisma.siteIntakeBatch.create({ data: { targetUrl: target.url, requestedTests: 1 } });
  const projectRun = projectOwnership
    ? await prisma.projectRun.create({
      data: {
        projectId: project.id,
        sequence: 1,
        status: projectOwnership.runStatus,
        executionOwner: "vnext",
        executionAdmittedAt: projectOwnership.admitted ? new Date() : null,
      },
    })
    : null;
  const permissionEvidenceId = `permission-${suffix}`;
  await prisma.sitePermissionEvidence.create({ data: { id: permissionEvidenceId, siteId: site.id, evidenceType: "canonical_fixture", evidenceReference: "local://canonical-fixture", registrySource: "canonical_consistency_test", registryDigest: `permission-digest-${suffix}`, registryRow: 1, scope: ["content:publish", "automation:execute"] } });
  const allowedEffects = executionScope === "ANONYMOUS_READONLY_RESEARCH" || executionScope === "EXISTING_ACCOUNT_READONLY_DISCOVERY" ? "READONLY" : "LIVE";
  const policy = { schemaVersion: "placement-conveyor-policy-v1", executionScope, allowedEffects, targetLinkId: target.id, maxPlacementMutations: executionScope === "FULL_FLOW" ? 1 : 0, maxRegistrationSubmissions: withExistingAccount ? 0 : 1, concurrency: 1, captchaSolves: 0, existingAccountsByDomain: {}, admission: { readOnlyAutomationAuthorized: true, mutationAuthorizationJustInTime: true, captchaAbsent: true }, mutationPermission: { evidenceIdsByDomain: { [site.domain]: permissionEvidenceId } } };
  const conveyor = await prisma.placementConveyor.create({ data: {
    idempotencyKey: `canonical-${suffix}`,
    intakeBatchId: intake.id,
    targetLinkId: target.id,
    projectRunId: projectRun?.id,
    projectRunSlot: projectRun ? 0 : undefined,
    createdByUserId: user.id,
    inputDomains: [site.domain],
    policy,
    status: projectOwnership?.conveyorStatus ?? "RUNNING",
  } });
  const run = await prisma.platformRun.create({
    data: {
      idempotencyKey: `placement-conveyor:canonical-${suffix}`,
      siteId: site.id,
      entityId: target.id,
      intentId: `canonical-${suffix}`,
      cohortId: conveyor.id,
      policyVersion: "placement-conveyor-policy-v1",
      writerId: "platform-run-service",
      sourceLane: "VNEXT",
    },
  });
  const fence = { leaseOwner: randomUUID(), leaseGeneration: 1 };
  const runnable = conveyor.status === "RUNNING";
  const attempt = await prisma.placementConveyorAttempt.create({ data: {
    conveyorId: conveyor.id,
    siteId: site.id,
    platformRunId: run.id,
    domain: site.domain,
    inputIndex: 0,
    attemptNumber: 1,
    route: "UNKNOWN",
    stage: runnable ? "EXECUTING" : "ADMISSION",
    status: runnable ? "RUNNING" : "PENDING",
    permissionEvidenceId,
    leaseOwner: runnable ? fence.leaseOwner : null,
    leaseGeneration: runnable ? fence.leaseGeneration : 0,
    leaseExpiresAt: runnable ? new Date(Date.now() + 60_000) : null,
    startedAt: runnable ? new Date() : null,
  } });
  if (withExistingAccount) await prisma.platformAccount.create({ data: { runId: run.id, siteId: site.id, siteAccountCredentialId: credential.id, secretRef: `secret://auth-state/${suffix}`, cleanLoginPassed: true, cleanLoginCheckedAt: new Date() } });
  return { user, project, projectRun, target, site, credential, intake, conveyor, run, attempt, fence, intentInput: { runId: run.id, siteId: site.id, credentialId: credential.id, conveyorAttemptId: attempt.id, targetLinkId: target.id, fence } };
}

function controlAudit(actorId: string) { return { actorId, selectedDomains: [] as string[] }; }

function failurePayload(executionFence: { leaseOwner: string; leaseGeneration: number }): AgentWorkflowOutcome {
  return { outcome: "TERMINAL_FAILURE", boundary: "NONE", reasonCode: "RUNTIME_FAILURE", executionScope: "FULL_FLOW", executionFence, model: null, aiCalls: 0, toolCalls: 0, inputTokens: 0, outputTokens: 0, costUsd: 0, providerRetries: 0, browser: { browserContexts: 1, navigations: 0, registrationSubmissions: 0, captchaSolves: 0, mailboxWaits: 0, loginAttempts: 0, placementWrites: 0, publicVerifications: 0 }, registrationStatus: "NOT_STARTED", emailVerificationStatus: "NOT_REQUIRED", cleanLoginStatus: "NOT_STARTED", placementStatus: "NOT_STARTED", replans: 0 };
}

function verifiedPayload(executionFence: { leaseOwner: string; leaseGeneration: number }): AgentWorkflowOutcome {
  return { outcome: "VERIFIED_PUBLIC", boundary: "NONE", reasonCode: "VERIFIED_PUBLIC", executionScope: "FULL_FLOW", executionFence, model: null, aiCalls: 0, toolCalls: 1, inputTokens: 0, outputTokens: 0, costUsd: 0, providerRetries: 0, browser: { browserContexts: 2, navigations: 2, registrationSubmissions: 0, captchaSolves: 0, mailboxWaits: 0, loginAttempts: 1, placementWrites: 1, publicVerifications: 1 }, registrationStatus: "ACCOUNT_CONFIRMED", emailVerificationStatus: "NOT_REQUIRED", cleanLoginStatus: "CLEAN_LOGIN_VERIFIED", placementStatus: "VERIFIED_PUBLIC", replans: 0, businessEvidence: { source: "agent_anonymous_public_verifier", status: "VERIFIED", publicUrl: "https://fixture.example.test/profile/current", finalUrl: "https://fixture.example.test/profile/current", httpStatus: 200, classification: "public_nofollow", canonicalUrl: "https://fixture.example.test/profile/current", robotsDirectives: ["index,follow"], matchedAssertions: ["fresh_anonymous_context", "expected_public_identity", "exact_target_href", "get_head_only"], checkedAt: "2026-08-14T00:00:00.000Z" } };
}
