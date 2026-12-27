import { createHash, randomUUID } from "node:crypto";
import { ConfigService } from "@nestjs/config";
import { PrismaClient } from "@prisma/client";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { FulfillmentWorkerReceipt } from "@veriflow/shared";
import { AuditService } from "../common/audit.service";
import { PlacementReadService } from "../placements/placement-read.service";
import { ProjectsService } from "../projects/projects.service";
import { PlatformConveyorRepository, PlatformConveyorService } from "./platform-conveyor.service";
import { DomainJourneyService } from "./platform-domain-journey.service";
import { stableSerialize } from "./platform-domain";
import { PlatformFlagsService } from "./platform-flags";
import { PrismaMutationAdmission } from "./platform-mutation-admission";
import { PlatformFulfillmentMutationAuthority, PrismaPlacementFulfillmentRepository } from "./platform-placement-fulfillment-durable";
import { AdapterResolverService } from "./platform-resolver";
import { PlatformRunService } from "./platform-run.service";
import { parseVNextSemanticAdapter } from "./platform-vnext-semantic-adapter";
import { registrationState } from "./testing/email-verification-consumer/candidate-route-chain";

/**
 * P3/C5 (final review): the persisted registration ceiling at REGISTRATION_SUBMIT admission, on a disposable PostgreSQL
 * (the offline pg lane).
 *
 * The real path: an approved canary with an explicit zero-registration intent for a confirmed existing account
 * (ProjectsService.start, the real AdapterResolverService) persists a conveyor whose policy carries
 * maxRegistrationSubmissions 0; the conveyor job (PlatformConveyorService.processNext) claims it, records the route,
 * creates and binds the run and ensures the durable fulfillment. The worker's facts then go through the real durable
 * claim/settle (canonicalFact accepts EXISTING_ACCOUNT_REJECTED on CLEAN_LOGIN work, and the reducer turns it into
 * FRESH_REGISTRATION with next REGISTER), and the REGISTRATION_SUBMIT goes through the real
 * PlatformFulfillmentMutationAuthority and PrismaMutationAdmission. No worker code emits EXISTING_ACCOUNT_REJECTED today;
 * the fact is supplied as the worker would report it. Doubles: the queue delivery (records only), the worker runtime
 * readiness probe and the research queue. Every site is a synthetic *.test origin and every secret reference is a
 * synthetic opaque label; no provider, mailbox, browser or site is contacted.
 */
const databaseUrl = process.env.CANONICAL_CONSISTENCY_TEST_DATABASE_URL?.trim() || undefined;
const suite = databaseUrl ? describe : describe.skip;

suite("REGISTRATION_SUBMIT admission against the persisted registration ceiling on PostgreSQL", { timeout: 60_000 }, () => {
  const prisma = new PrismaClient({ datasourceUrl: databaseUrl });
  const ownedProjects: string[] = [];
  beforeAll(async () => prisma.$connect());
  afterEach(async () => {
    await prisma.projectRun.updateMany({ where: { projectId: { in: ownedProjects } }, data: { status: "stopped" } });
    await prisma.project.updateMany({ where: { id: { in: ownedProjects } }, data: { status: "stopped" } });
  });
  afterAll(async () => prisma.$disconnect());

  it("an existing-account run persisted with registration ceiling 0 is refused a REGISTRATION_SUBMIT after its existing account is rejected; nothing is admitted", async () => {
    const chain = await canaryChain({ existingAccount: true, maxRegistrationSubmissions: 0 });
    expect(chain.policy).toMatchObject({ maxRegistrationSubmissions: 0, existingAccountsByDomain: { [chain.domain]: { credentialId: chain.credential!.id } } });
    const observe = await chain.claimNext("OBSERVE_CURRENT_STATE");
    await chain.settle(observe, { kind: "OBSERVATION_COMPLETED", pageState: registrationState(chain.view, "observe", false), accountRoute: "EXISTING_ACCOUNT", registrationPrefillReady: true, existingCredentialRef: chain.credential!.id });
    const login = await chain.claimNext("CLEAN_LOGIN");
    // A worker-reported fact the durable API accepts on CLEAN_LOGIN work (canonicalFact allowlist).
    await chain.settle(login, { kind: "EXISTING_ACCOUNT_REJECTED", pageState: registrationState(chain.view, "rejected", false), registrationPrefillReady: true, diagnosticRef: "existing-account-login-rejected" });
    const register = await chain.claimNext("REGISTER");
    const outcome = await chain.authority.admit({ workRef: register.workRef, workerId: chain.workerId, selectedActionId: "submit-registration", pageState: registrationState(chain.view, "submit", true) })
      .then((admitted) => ({ admitted: admitted.operation }), (error: Error) => ({ refused: error.message }));
    expect(outcome, JSON.stringify(outcome)).toEqual({ refused: "REGISTRATION_AUTHORITY_EXHAUSTED" });
    expect(await prisma.placementMutationIntent.count({ where: { runId: chain.run.id, operation: "REGISTRATION_SUBMIT" } })).toBe(0);
    expect(await prisma.placementConveyorAttempt.findUniqueOrThrow({ where: { id: chain.attempt.id } })).toMatchObject({ registrationSubmits: 0 });
    for (const value of [chain.credential!.id, chain.credential!.secretRef!]) expect(JSON.stringify(outcome)).not.toContain(value);
  });

  it("positive: a fresh-registration run persisted with registration ceiling 1 is admitted its one REGISTRATION_SUBMIT, exactly once", async () => {
    const chain = await canaryChain({ existingAccount: false, maxRegistrationSubmissions: 1 });
    expect(chain.policy).toMatchObject({ maxRegistrationSubmissions: 1 });
    const observe = await chain.claimNext("OBSERVE_CURRENT_STATE");
    await chain.settle(observe, { kind: "OBSERVATION_COMPLETED", pageState: registrationState(chain.view, "observe", false), accountRoute: "FRESH_REGISTRATION", registrationPrefillReady: true, existingCredentialRef: null });
    const register = await chain.claimNext("REGISTER");
    const admitted = await chain.authority.admit({ workRef: register.workRef, workerId: chain.workerId, selectedActionId: "submit-registration", pageState: registrationState(chain.view, "submit", true) });
    expect(admitted).toMatchObject({ operation: "REGISTRATION_SUBMIT", mutationIntentRef: expect.any(String) });
    expect(await prisma.placementMutationIntent.count({ where: { runId: chain.run.id, operation: "REGISTRATION_SUBMIT" } })).toBe(1);
    // A second REGISTRATION_SUBMIT in the same fulfillment stays refused (pre-existing one-use admission).
    await expect(chain.authority.admit({ workRef: register.workRef, workerId: chain.workerId, selectedActionId: "submit-registration", pageState: registrationState(chain.view, "again", true) }))
      .rejects.toThrow("UNRESOLVED_MUTATION_PRESENT");
    expect(await prisma.placementMutationIntent.count({ where: { runId: chain.run.id, operation: "REGISTRATION_SUBMIT" } })).toBe(1);
  });

  it("a fresh-registration run whose attempt already used its one registration is refused another REGISTRATION_SUBMIT", async () => {
    const chain = await canaryChain({ existingAccount: false, maxRegistrationSubmissions: 1 });
    const observe = await chain.claimNext("OBSERVE_CURRENT_STATE");
    await chain.settle(observe, { kind: "OBSERVATION_COMPLETED", pageState: registrationState(chain.view, "observe", false), accountRoute: "FRESH_REGISTRATION", registrationPrefillReady: true, existingCredentialRef: null });
    const register = await chain.claimNext("REGISTER");
    // Seam (labelled): the attempt's durable registration counter already at the ceiling, as a settled
    // REGISTRATION_COMPLETED or uncertain dispatch of this attempt leaves it (registrationSubmits 0 -> 1).
    await prisma.placementConveyorAttempt.update({ where: { id: chain.attempt.id }, data: { registrationSubmits: 1 } });
    const outcome = await chain.authority.admit({ workRef: register.workRef, workerId: chain.workerId, selectedActionId: "submit-registration", pageState: registrationState(chain.view, "submit", true) })
      .then((admitted) => ({ admitted: admitted.operation }), (error: Error) => ({ refused: error.message }));
    expect(outcome, JSON.stringify(outcome)).toEqual({ refused: "REGISTRATION_AUTHORITY_EXHAUSTED" });
    expect(await prisma.placementMutationIntent.count({ where: { runId: chain.run.id, operation: "REGISTRATION_SUBMIT" } })).toBe(0);
  });

  // ---- fixture -------------------------------------------------------------------------------------------------

  async function canaryChain(options: { existingAccount: boolean; maxRegistrationSubmissions: 0 | 1 }) {
    const suffix = randomUUID();
    const domain = `${suffix}.p3-ceiling.test`;
    const project = await prisma.project.create({ data: { number: `p3-${suffix}`, targetUrl: "https://target.p3-ceiling.test", requiredLinks: 1, maxBudgetUsd: 20,
      targetLinks: { create: [{ position: 0, url: "https://target.p3-ceiling.test/0", linkFormat: "plain_url" as const }] } }, include: { targetLinks: true } });
    ownedProjects.push(project.id);
    const site = await prisma.site.create({ data: { domain, url: `https://${domain}`, automationAllowed: true, requiresProxy: false, status: "active", publicLinkClass: "strict_dofollow",
      permissionEvidence: { create: { evidenceType: "synthetic", evidenceReference: `fixture:${suffix}`, registrySource: "isolated-postgres-test", registryDigest: randomUUID(), registryRow: 1, scope: ["automation:execute", "content:publish"] } } } });
    const adapterVersionId = await seedApprovedAdapter(domain);
    const credential = options.existingAccount ? await confirmedBrowserAccount(site) : null;
    const config = new ConfigService({ BROWSER_EXECUTION_ENABLED: "true", VNEXT_EXACT_AUTHORITY_EXECUTION_ENABLED: "true",
      VNEXT_BROWSER_EXECUTION_PREPAID: "true", VNEXT_MAILBOX_INVENTORY_PREPAID: "true" });
    const flags = new PlatformFlagsService(config);
    const resolver = new AdapterResolverService(prisma as never, flags, config);
    const runtime = { inspect: async () => ({ ready: true, blockers: [] as string[] }), inspectExactAuthority: async () => ({ ready: true, blockers: [] as string[] }) };
    const queue = { addFulfillmentWorkJob: async () => undefined, addPlacementConveyorJob: async () => undefined };
    const conveyorRepository = new PlatformConveyorRepository(prisma as never);
    const runs = new PlatformRunService(prisma as never, flags);
    const fulfillment = new PrismaPlacementFulfillmentRepository(prisma as never, queue as never, flags, () => new Date(), config);
    const conveyors = new PlatformConveyorService(conveyorRepository, runs, queue as never, flags, resolver, fulfillment, runtime as never, config);
    const journeys = new DomainJourneyService(prisma as never, resolver, {} as never, conveyors, config);
    const projects = new ProjectsService(prisma as never, new AuditService(prisma as never, { markWritten() {} } as never), {} as never,
      { releaseManyJobLeasesTx: async () => ({ count: 0 }) } as never, undefined, conveyors, new PlacementReadService(prisma as never), resolver, config, journeys, runtime as never);
    const targetLinkId = project.targetLinks[0]!.id;
    // The approved canary with an explicit registration intent: 0 for the confirmed existing account, 1 for a fresh one.
    await projects.start(project.id, undefined, { canary: { domain, adapterVersionId, targetLinkId, maxRegistrationSubmissions: options.maxRegistrationSubmissions } });
    const conveyor = await prisma.placementConveyor.findFirstOrThrow({ where: { targetLinkId }, include: { attempts: true } });
    if (conveyor.attempts.length !== 1) throw new Error(`fixture expected one conveyor attempt, found ${conveyor.attempts.length}`);
    const processed = await conveyors.processNext(conveyor.id, conveyor.attempts[0]!.id);
    const attempt = await prisma.placementConveyorAttempt.findUniqueOrThrow({ where: { id: conveyor.attempts[0]!.id } });
    if (!attempt.platformRunId) throw new Error(`fixture conveyor attempt has no run: ${JSON.stringify(processed)}`);
    const run = await prisma.platformRun.findUniqueOrThrow({ where: { id: attempt.platformRunId } });
    const admissions = new PrismaMutationAdmission(prisma as never, config, flags);
    const authority = new PlatformFulfillmentMutationAuthority(prisma as never, config, admissions);
    const workerId = "p3-ceiling-worker";
    async function claimNext(kind: string) {
      const request = await prisma.platformRunEvent.findFirst({ where: { runId: run.id, eventType: "FULFILLMENT_WORK_REQUESTED" }, orderBy: { sequence: "desc" } });
      const work = (request?.payload as { work?: { kind?: string; ref?: string; generation?: number } } | undefined)?.work;
      if (!request || work?.kind !== kind || !work.ref) throw new Error(`fixture expected next work ${kind}, found ${work?.kind ?? "none"}`);
      const claimed = await fulfillment.claim(work.ref, workerId);
      return { workRef: work.ref, generation: work.generation!, claimed };
    }
    async function settle(work: { workRef: string; generation: number }, fact: Record<string, unknown>) {
      const now = new Date().toISOString();
      const receipt = { schemaVersion: "fulfillment-worker-receipt/v1", workRef: work.workRef, generation: work.generation, startedAt: now, finishedAt: now, fact } as unknown as FulfillmentWorkerReceipt;
      return fulfillment.settle(work.workRef, workerId, receipt);
    }
    return { domain, site, credential, conveyor, policy: conveyor.policy as Record<string, unknown>, attempt, run, authority, workerId, claimNext, settle,
      /** What the shared page-state builders read: the site and its domain. */
      view: { site, domain } as never };
  }

  async function seedApprovedAdapter(domain: string) {
    const suffix = randomUUID();
    const contract = adapterContract(domain);
    expect(parseVNextSemanticAdapter(contract)).not.toBeNull();
    const adapter = await prisma.adapter.create({ data: { id: `p3-adapter-${suffix}`, type: "exact", status: "production" } as never });
    const version = await prisma.adapterVersion.create({ data: { id: `p3-adapter-version-${suffix}`, adapterId: adapter.id, version: 1, contract: contract as never, fingerprint: { contractHash: contract.contractHash } } });
    await prisma.adapterPlatformBinding.create({ data: { domain, adapterId: adapter.id, adapterVersionId: version.id, confidence: 1 } });
    await prisma.vNextAdapterApproval.create({ data: { adapterVersionId: version.id, domain, contractHash: contract.contractHash,
      candidateRef: contract.candidateRef as string, publicEvidenceId: contract.publicEvidenceId as string, reason: "Synthetic approved adapter for the isolated registration-ceiling admission test" } });
    return version.id;
  }

  async function confirmedBrowserAccount(site: { id: string; domain: string; url: string }) {
    const suffix = randomUUID();
    const account = await prisma.emailAccount.create({ data: { email: `p3-${suffix}@mailbox.p3-ceiling.test`, provider: "synthetic", status: "used", secretRef: `synthetic-mailbox-ref:${suffix}` } });
    const now = new Date();
    const credential = await prisma.siteAccountCredential.create({ data: { siteId: site.id, emailAccountId: account.id, status: "confirmed",
      firstSubmittedAt: now, confirmedAt: now, secretRef: `synthetic-account-ref:${randomUUID()}` } });
    await prisma.loginEntrypointEvidence.create({ data: { siteId: site.id, kind: "LOGIN_ENTRYPOINT_LINK", sourceUrl: site.url, targetUrl: `https://${site.domain}/login`,
      normalizedHost: site.domain, normalizedPath: "/login", evidenceHash: digest({ site: site.id, kind: "login" }), extractionVersion: "synthetic" } });
    return credential;
  }
});

function digest(value: unknown) { return createHash("sha256").update(stableSerialize(value)).digest("hex"); }

/** A compiled ACCOUNT_REQUIRED semantic-browser adapter with register and login entrypoints; its action families are
 * the ones the shared registration page-state builder reports. */
function adapterContract(domain: string) {
  const action = (tool: string, derivedIntent: string, valueRef: string | null, semanticFamily: string) => ({ tool, derivedIntent, valueRef, semanticFamily });
  const body: Record<string, unknown> = {
    schemaVersion: "vnext-semantic-adapter/v1", exactDomain: domain, accountRoute: "ACCOUNT_REQUIRED", executor: { kind: "SEMANTIC_BROWSER" },
    candidateRef: "adapter-candidate:p3-fixture", publicEvidenceId: "public-evidence:p3-fixture",
    entrypoints: { register: `https://${domain}/register`, login: `https://${domain}/login`, placement: `https://${domain}/settings/profile` },
    routes: {
      REGISTRATION: [action("FILL", "NON_MUTATING_CONTROL", "EMAIL", "FIELD:EMAIL"), action("FILL", "NON_MUTATING_CONTROL", "PASSWORD", "FIELD:PASSWORD"), action("CLICK", "REGISTRATION_SUBMIT", null, "COMMIT:REGISTRATION")],
      LOGIN: [action("FILL", "NON_MUTATING_CONTROL", "EMAIL", "FIELD:EMAIL"), action("FILL", "NON_MUTATING_CONTROL", "PASSWORD", "FIELD:PASSWORD"), action("CLICK", "LOGIN_SUBMIT", null, "COMMIT:LOGIN")],
      PLACEMENT: [action("FILL", "NON_MUTATING_CONTROL", "WEBSITE", "FIELD:WEBSITE"), action("CLICK", "PLACEMENT_WRITE", null, "COMMIT:PLACEMENT")],
    },
  };
  return { ...body, contractHash: `sha256:${createHash("sha256").update(stableSerialize(body)).digest("hex")}` } as Record<string, unknown> & { contractHash: string };
}
