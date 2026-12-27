import { createHash, randomBytes, randomUUID } from "node:crypto";
import { ConfigService } from "@nestjs/config";
import { Prisma, PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { AuditService } from "../common/audit.service";
import { PlacementReadService } from "../placements/placement-read.service";
import { activationRecipientHash, createActivationTx } from "../platform/account-activation-authorization";
import { PlatformConveyorRepository, PlatformConveyorService } from "../platform/platform-conveyor.service";
import { DomainJourneyService } from "../platform/platform-domain-journey.service";
import { stableSerialize } from "../platform/platform-domain";
import { PlatformFlagsService } from "../platform/platform-flags";
import { AdapterResolverService } from "../platform/platform-resolver";
import { AI_ADAPTER_CANDIDATE_PROMPT_VERSION, AI_ADAPTER_CANDIDATE_SCHEMA_VERSION } from "../platform/platform-vnext-adapter-candidate-contract";
import { ProjectsService } from "./projects.service";

/**
 * Item 11 (F1) on the disposable local PostgreSQL "activationtest": an owner-authorized ACTIVATION_ONLY start through
 * the REAL ProjectsService.startCandidateCanary -> real PlatformConveyorService.submitProject/createOrGet (advisory
 * locks, assertAccountActivationAvailableTx with the real lineage match, consumeActivationTx) -> real
 * AdapterResolverService reading a seeded CANARY_ELIGIBLE candidate draft. The only doubles are the queue delivery
 * (deliver), the worker runtime readiness probe and the empty research/lease collaborators; no provider, mailbox or
 * site is contacted. The lineage (registration, receipts, swept EXPIRED lifecycle, dispatched prior login) is
 * copied from account-activation-postgres.falsifier.test.ts; every value is synthetic and every row has a random id.
 */
const databaseUrl = process.env.ACTIVATION_TEST_DATABASE_URL;
const suite = databaseUrl ? describe : describe.skip;
const RELEASE = "f".repeat(40);
const sha = (value: string) => createHash("sha256").update(value).digest("hex");
const digest = (value: unknown) => createHash("sha256").update(stableSerialize(value)).digest("hex");

suite("ACTIVATION_ONLY start through ProjectsService and the conveyor on PostgreSQL", () => {
  const prisma = new PrismaClient({ datasourceUrl: databaseUrl });
  beforeAll(async () => {
    const host = new URL(databaseUrl!).hostname;
    if (host !== "127.0.0.1" && host !== "localhost") throw new Error(`refusing to run against non-loopback host ${host}`);
    await prisma.$connect();
    const [{ current_database: db }] = await prisma.$queryRawUnsafe<{ current_database: string }[]>("select current_database()");
    if (db !== "activationtest") throw new Error(`refusing to run against database ${db}; expected the disposable "activationtest"`);
  });
  afterAll(async () => prisma.$disconnect());

  it("creates exactly one conveyor with the ACTIVATION_ONLY marker and the activation fence, consumes the record, grants 0 registrations / 0 CAPTCHA solves, and replays idempotently", async () => {
    const f = await fixture();
    const record = await f.authorize();

    const result = await f.projects.startCandidateCanary(f.project.id, f.user.id, f.request(record.requestKey));

    expect(result).toMatchObject({ conveyorsCreated: 1 });
    const conveyors = await prisma.placementConveyor.findMany({ where: { projectRunId: result.run.id }, include: { attempts: true } });
    expect(conveyors).toHaveLength(1);
    const [conveyor] = conveyors;
    const policy = conveyor!.policy as Record<string, unknown>;
    expect(policy.accountRecovery).toEqual({ credentialId: f.credential.id, mode: "ACTIVATION_ONLY", reservationLifecycleId: f.lifecycle.id });
    expect(policy.accountActivationAuthorization).toEqual({ id: record.id, releaseSha: RELEASE });
    expect(policy.accountRecoveryRequestKey).toBe(record.requestKey);
    expect(policy.accountRecoveryReauthorization).toBeUndefined();
    expect(policy).toMatchObject({ maxRegistrationSubmissions: 0, captchaSolves: 0, maxPlacementMutations: 0, maxTotalAttemptsPerDomain: 1, executionScope: "FULL_FLOW" });
    expect(Object.values(policy.existingAccountsByDomain as Record<string, { credentialId: string }>).map((account) => account.credentialId)).toEqual([f.credential.id]);
    expect(conveyor!.attempts).toEqual([expect.objectContaining({ siteId: f.site.id, status: "PENDING", registrationSubmits: 0 })]);
    // The record is consumed by exactly this conveyor, with its audit event.
    expect(await prisma.accountActivationAuthorization.findUniqueOrThrow({ where: { id: record.id } }))
      .toMatchObject({ status: "CONSUMED", consumedByConveyorId: conveyor!.id, consumedAt: expect.any(Date) });
    expect(await prisma.auditEvent.count({ where: { entity: "AccountActivationAuthorization", entityId: record.id, action: "account_activation_authorization.consumed" } })).toBe(1);
    // Nothing registered or solved: no new mutation intent on the site, the credential still submitted and unconfirmed.
    expect(await prisma.placementMutationIntent.count({ where: { siteId: f.site.id } })).toBe(f.intentsBefore);
    expect(await prisma.siteAccountCredential.findUniqueOrThrow({ where: { id: f.credential.id } })).toMatchObject({ status: "submitted", confirmedAt: null });

    // A same-key identical replay returns the original run and conveyor; nothing new is created or consumed.
    const runsBefore = await prisma.projectRun.count({ where: { projectId: f.project.id } });
    const replay = await f.projects.startCandidateCanary(f.project.id, f.user.id, f.request(record.requestKey));
    expect(replay).toMatchObject({ run: { id: result.run.id }, conveyorsCreated: 0, jobsCreated: 0, replayed: true, conveyorId: conveyor!.id, canary: null });
    expect(await prisma.projectRun.count({ where: { projectId: f.project.id } })).toBe(runsBefore);
    expect(await prisma.placementConveyor.count({ where: { projectRun: { projectId: f.project.id }, policy: { path: ["accountRecoveryRequestKey"], equals: record.requestKey } } })).toBe(1);
  });

  it("refuses ACCOUNT_ACTIVATION_AUTHORIZATION_REQUIRED for a key without a record, before any run or conveyor exists", async () => {
    const f = await fixture();
    await f.authorize();
    const runsBefore = await prisma.projectRun.count({ where: { projectId: f.project.id } });
    await expect(f.projects.startCandidateCanary(f.project.id, f.user.id, f.request(`activation-unknown-${f.s}`))).rejects.toThrow("ACCOUNT_ACTIVATION_AUTHORIZATION_REQUIRED");
    expect(await prisma.projectRun.count({ where: { projectId: f.project.id } })).toBe(runsBefore);
    expect(await prisma.placementConveyor.count({ where: { policy: { path: ["accountRecovery", "mode"], equals: "ACTIVATION_ONLY" }, attempts: { some: { siteId: f.site.id } } } })).toBe(0);
  });

  it("an ACCOUNT_ONLY request with the activation's key is a login recovery, not an activation: refused (prior login dispatched) and the record is untouched", async () => {
    const f = await fixture();
    const record = await f.authorize();
    await expect(f.projects.startCandidateCanary(f.project.id, f.user.id, { ...f.request(record.requestKey), accountRecovery: { credentialId: f.credential.id, requestKey: record.requestKey } }))
      .rejects.toThrow(/ACCOUNT_RECOVERY_REAUTHORIZATION_REQUIRED/u);
    expect(await prisma.accountActivationAuthorization.findUniqueOrThrow({ where: { id: record.id } })).toMatchObject({ status: "APPROVED_NOT_STARTED", consumedByConveyorId: null });
    expect(await prisma.placementConveyor.count({ where: { policy: { path: ["accountRecoveryRequestKey"], equals: record.requestKey } } })).toBe(0);
  });

  it("C1: an ACTIVATION_ONLY request mixed with a login e-mail confirmation is refused before anything is read or created", async () => {
    const f = await fixture();
    const record = await f.authorize();
    await expect(f.projects.startCandidateCanary(f.project.id, f.user.id, { ...f.request(record.requestKey), loginEmailConfirmation: { mailboxId: f.mailbox.id } } as never))
      .rejects.toThrow("ACCOUNT_RECOVERY_AUTHORITY_EXCLUSIVE");
    expect(await prisma.accountActivationAuthorization.findUniqueOrThrow({ where: { id: record.id } })).toMatchObject({ status: "APPROVED_NOT_STARTED", consumedByConveyorId: null });
  });

  // ---- fixture --------------------------------------------------------------------------------------------------

  async function fixture() {
    const s = randomUUID().slice(0, 12);
    const domain = `${s}.fixture.example.test`;
    const user = await prisma.user.create({ data: { email: `activation-${s}@example.test`, passwordHash: `fixture:${s}`, role: "operator" } });
    const project = await prisma.project.create({ data: { number: `activation-start-${s}`, targetUrl: "https://target.example.test", requiredLinks: 1, maxBudgetUsd: 20 } });
    const target = await prisma.targetLink.create({ data: { projectId: project.id, url: "https://target.example.test", anchor: "a" } });
    const site = await prisma.site.create({ data: { url: `https://${domain}`, domain, status: "candidate", automationAllowed: true,
      permissionEvidence: { create: { evidenceType: "synthetic", evidenceReference: `fixture:${s}`, registrySource: "isolated-postgres-test", registryDigest: randomUUID(), registryRow: 1, scope: ["automation:execute", "content:publish"] } } } });
    const mailbox = await prisma.emailAccount.create({ data: { email: `mailbox-${s}@example.test`, provider: "fixture", status: "available", secretRef: `mail-secret-${s}` } });
    const conveyorAt = async (key: string, policy: Record<string, unknown>, projectRunId: string | null, status: string) => prisma.placementConveyor.create({ data: {
      idempotencyKey: key, intakeBatchId: (await prisma.siteIntakeBatch.create({ data: { targetUrl: target.url, requestedTests: 1 } })).id, targetLinkId: target.id,
      createdByUserId: user.id, projectRunId, projectRunSlot: projectRunId ? 0 : null, inputDomains: [domain], status,
      policy: { schemaVersion: "placement-conveyor-policy-v1", executionScope: "FULL_FLOW", allowedEffects: "LIVE", targetLinkId: target.id, ...policy } as Prisma.InputJsonValue,
    } });
    const attemptAt = async (conveyorId: string, runId: string, status: string, blockerCode: string | null) => prisma.placementConveyorAttempt.create({ data: {
      conveyorId, siteId: site.id, domain, inputIndex: 0, attemptNumber: 1, route: "UNKNOWN", stage: status === "TERMINAL" ? "TERMINAL" : "QUEUED",
      status, outcome: status === "TERMINAL" ? "POLICY_BLOCKED" : null, blockerCode, platformRunId: runId,
    } });
    const runAt = (key: string) => prisma.platformRun.create({ data: { idempotencyKey: key, siteId: site.id, entityId: target.id } });
    const intentAt = (runId: string, attemptId: string, operation: string, status: string, dispatchedAt: Date | null, extra: Record<string, unknown> = {}) => prisma.placementMutationIntent.create({ data: {
      idempotencyKey: `intent-${randomUUID()}`, runId, conveyorAttemptId: attemptId, siteId: site.id, mutationGeneration: 1, leaseGeneration: 1,
      leaseOwner: "fixture", mutationClass: operation, operation, fulfillmentRef: `fulfillment:${randomUUID()}`, status, dispatchedAt, sourceLane: "VNEXT", ...extra,
    } });
    const submittedAt = new Date(Date.now() - 3 * 86_400_000);
    const originalRun = await runAt(`orig-${s}`);
    const originalProjectRun = await prisma.projectRun.create({ data: { projectId: project.id, sequence: 1, status: "completed", executionOwner: "vnext" } });
    const originalConveyor = await conveyorAt(`orig-${s}`, {}, originalProjectRun.id, "COMPLETED");
    const originalAttempt = await attemptAt(originalConveyor.id, originalRun.id, "TERMINAL", "reconciliation:registration_submit:indeterminate");
    const registrationId = `cmreg${randomBytes(10).toString("hex")}`;
    const registration = await intentAt(originalRun.id, originalAttempt.id, "REGISTRATION_SUBMIT", "SETTLED", new Date(submittedAt.getTime() + 300), {
      id: registrationId, reconciliationCode: "INDETERMINATE", reconciledAt: new Date(submittedAt.getTime() + 4000),
      dispatchReceiptRef: `dispatch:${sha(registrationId)}`, settlementReceiptRef: `reconcile:${sha(`${registrationId}:INDETERMINATE`)}`,
    });
    const planHash = sha(`plan-${s}`); const bindingHash = sha(`binding-${s}`); const owner = `owner-${s}`;
    const lease = await prisma.registrationMailboxLease.create({ data: {
      ownerIdentity: owner, domain, siteId: site.id, registrationPlanHash: planHash, emailAccountId: mailbox.id, status: "expired",
      acquiredAt: new Date(submittedAt.getTime() - 2500), createdAt: new Date(submittedAt.getTime() - 2500),
      expiresAt: new Date(submittedAt.getTime() + 2_100_000), releasedAt: new Date(submittedAt.getTime() + 2_100_000), releaseReason: "lease_expired",
    } });
    const allocation = await prisma.registrationMailboxAllocationReceipt.create({ data: {
      schemaVersion: "v1", ownerIdentity: owner, domain, siteId: site.id, registrationPlanHash: planHash, emailAccountId: mailbox.id, leaseId: lease.id,
      selectionPolicyRevision: "p1", selectionRank: 0, allocationHash: sha(`alloc-${s}`), writerId: "fixture", sourceLane: "VNEXT",
    } });
    const executionOperationHash = sha(`exec-${s}`);
    const receiptFields = {
      schemaVersion: "registration-mail-reservation-v1", domain, manifestHash: "m", authorityHash: "a", snapshotHash: "n", registrationPlanHash: planHash,
      siteId: site.id, mailboxBindingHash: bindingHash, emailAccountId: mailbox.id, recipientHash: activationRecipientHash(mailbox.email),
      executionOperationHash, purposeRevision: `vnext-registration:${originalRun.id}`, policyRevision: "registration-mail-reservation-v1",
      freshnessAfter: new Date(submittedAt.getTime() - 3400), allowedHosts: [domain], allowedHostsHash: "h", expiresAt: new Date(submittedAt.getTime() + 2_100_000),
    };
    const receipt = await prisma.registrationMailReservationReceipt.create({ data: { ...receiptFields, reservationHash: sha(stableSerialize(receiptFields)), createdAt: new Date(submittedAt.getTime() - 2400) } });
    const lifecycle = await prisma.registrationMailReservationLifecycle.create({ data: {
      receiptId: receipt.id, executionOperationHash, status: "EXPIRED", brokerReservationId: randomUUID(), createdAt: new Date(submittedAt.getTime() - 2400),
      expiresAt: receiptFields.expiresAt, expiredAt: receiptFields.expiresAt,
    } });
    const credential = await prisma.siteAccountCredential.create({ data: {
      siteId: site.id, secretRef: `registration_provisioning_${randomBytes(12).toString("hex")}`, status: "submitted", sourceLane: "VNEXT",
      writerId: "platform-fulfillment-registration-resource",
      firstSubmittedAt: submittedAt, mutationIntentId: registration.id, runId: originalRun.id, intentId: registration.fulfillmentRef, emailAccountId: mailbox.id,
      registrationPlanHash: planHash, registrationBindingHash: bindingHash, registrationOwnerIdentity: owner, registrationLeaseId: lease.id, registrationReceiptId: allocation.id,
    } });
    // The finished login recovery: one dispatched LOGIN_SUBMIT, outcome unknown (the activation's prior login).
    const priorRun = await runAt(`prior-${s}`);
    const priorProjectRun = await prisma.projectRun.create({ data: { projectId: project.id, sequence: 2, status: "completed", executionOwner: "vnext" } });
    const priorConveyor = await conveyorAt(`prior-${s}`, { accountRecovery: { credentialId: credential.id, mode: "ACCOUNT_ONLY" }, accountRecoveryRequestKey: `old-key-${s}`, routeFence: { candidateId: "candidate-old" } }, priorProjectRun.id, "COMPLETED");
    const priorAttempt = await attemptAt(priorConveyor.id, priorRun.id, "TERMINAL", "account-recovery:unknown:reconciliation:login_submit:indeterminate");
    const priorLogin = await intentAt(priorRun.id, priorAttempt.id, "LOGIN_SUBMIT", "SETTLED", new Date(Date.now() - 3_600_000), { reconciliationCode: "INDETERMINATE" });
    const candidate = await seedCandidate(site);
    const intentsBefore = await prisma.placementMutationIntent.count({ where: { siteId: site.id } });

    const config = new ConfigService({ BROWSER_EXECUTION_ENABLED: "true", VNEXT_EXACT_AUTHORITY_EXECUTION_ENABLED: "true",
      VNEXT_BROWSER_EXECUTION_PREPAID: "true", VNEXT_MAILBOX_INVENTORY_PREPAID: "true", VERIFLOW_BUILD_SHA: RELEASE });
    const flags = new PlatformFlagsService(config);
    const resolver = new AdapterResolverService(prisma as never, flags, config);
    const runtime = { inspect: vi.fn(async () => ({ ready: true, blockers: [] })), inspectExactAuthority: vi.fn(async () => ({ ready: true, blockers: [] })) };
    const deliver = vi.fn(async () => undefined);
    // The repository reads the running release (VERIFLOW_BUILD_SHA) for the in-transaction activation match, as in production DI.
    const conveyors = new PlatformConveyorService(new PlatformConveyorRepository(prisma as never, undefined, config), {} as never, { addPlacementConveyorJob: deliver } as never, flags, resolver as never, {} as never, runtime as never, config);
    const journeys = new DomainJourneyService(prisma as never, resolver as never, {} as never, conveyors, config);
    const projects = new ProjectsService(prisma as never, new AuditService(prisma as never, { markWritten() {} } as never), {} as never,
      { releaseManyJobLeasesTx: async () => ({ count: 0 }) } as never, undefined, conveyors, new PlacementReadService(prisma as never), resolver as never, config, journeys, runtime as never);

    const authorize = () => prisma.$transaction((tx) => createActivationTx(tx, {
      credentialId: credential.id, siteId: site.id, priorLoginIntentId: priorLogin.id, reservationLifecycleId: lifecycle.id, requestKey: `activation-key-${s}`,
      releaseSha: RELEASE, ownerDecisionRef: "evidence-session:fixture-20261111:seq-1#fixture", reason: "postgres fixture", expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      projectId: project.id, domain, approvedByUserId: user.id, runningReleaseSha: RELEASE, now: new Date(),
    } as never), { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted }) as Promise<{ id: string; requestKey: string }>;
    const request = (requestKey: string) => ({ siteId: site.id, candidateId: candidate.id, maxCaptchaSolves: 0,
      accountRecovery: { credentialId: credential.id, requestKey, mode: "ACTIVATION_ONLY" as const } });
    return { s, user, project, target, site, mailbox, credential, lifecycle, candidate, intentsBefore, projects, deliver, authorize, request };
  }

  async function seedCandidate(site: { id: string; domain: string }) {
    const suffix = randomUUID();
    const contract = candidateContract(site.domain);
    return prisma.vNextAdapterCandidateDraft.create({ data: {
      siteId: site.id, status: "CANARY_ELIGIBLE", candidateRef: contract.candidateRef, contract: contract as never, idempotencyKey: `activation-cand-${suffix}`,
      acceptedEvidenceManifestId: `activation-manifest-${suffix}`, manifestHash: digest({ suffix, kind: "manifest" }), snapshotHash: digest({ suffix, kind: "snapshot" }), attemptOrdinal: 1,
      promptVersion: AI_ADAPTER_CANDIDATE_PROMPT_VERSION, model: "synthetic", missingInformation: [], validation: {},
    } });
  }
});

/** A static-validated ACCOUNT_REQUIRED staged browser candidate draft (copied from project-registration-ceiling.postgres.test.ts). */
function candidateContract(exactDomain: string) {
  const body: Record<string, unknown> = {
    schemaVersion: AI_ADAPTER_CANDIDATE_SCHEMA_VERSION, exactDomain, state: "STATIC_VALIDATED", routability: "UNKNOWN", certification: "NOT_ELIGIBLE",
    planningMode: "STAGED", accountRoute: "ACCOUNT_REQUIRED", executor: { kind: "SEMANTIC_BROWSER" },
    source: {
      acceptedEvidenceManifestId: "manifest-activation", manifestHash: digest({ exactDomain, kind: "manifest" }), snapshotHash: digest({ exactDomain, kind: "snapshot" }),
      aggregatePackageHash: digest({ exactDomain, kind: "aggregate" }), packages: [{ id: "package-activation", packageHash: digest({ exactDomain, kind: "package" }) }],
      promptVersion: AI_ADAPTER_CANDIDATE_PROMPT_VERSION, attemptOrdinal: 1,
    },
    entrypoints: { register: `https://${exactDomain}/register` },
    routes: {
      REGISTRATION: [
        { tool: "FILL", derivedIntent: "NON_MUTATING_CONTROL", valueRef: "EMAIL", semanticFamily: "FIELD:EMAIL", evidenceReferenceId: "ref-email" },
        { tool: "FILL", derivedIntent: "NON_MUTATING_CONTROL", valueRef: "PASSWORD", semanticFamily: "FIELD:PASSWORD", evidenceReferenceId: "ref-password" },
        { tool: "CLICK", derivedIntent: "REGISTRATION_SUBMIT", valueRef: null, semanticFamily: "COMMIT:REGISTRATION", evidenceReferenceId: "ref-submit" },
      ],
    },
    unresolvedStages: ["LOGIN", "PLACEMENT", "PUBLIC_VERIFICATION"],
    proof: { accountProven: false, placementPersisted: false, publicEvidenceId: null },
    repair: { used: 0, max: 1 },
  };
  const candidateHash = `sha256:${digest(body)}`;
  return { ...body, candidateHash, candidateRef: `adapter-candidate-draft:${digest({ ...body, candidateHash })}` } as Record<string, unknown> & { candidateHash: string; candidateRef: string };
}
