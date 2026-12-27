import { createHash, randomBytes, randomInt, randomUUID } from "node:crypto";
import { Prisma, PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  ACTIVATION_APPROVED, ACTIVATION_CONSUMED, activationAuthorityTx, activationMailLineageTx, activationRecipientHash, claimActivationMailWaitTx,
  claimActivationSubmitTx, consumeActivationTx, createActivationTx, revokeActivationTx,
} from "./account-activation-authorization";
import { createReauthorizationTx } from "./account-recovery-reauthorization";
import { assertAccountActivationAvailableTx, assertAccountRecoveryAvailableTx } from "./platform-conveyor.service";
import { stableSerialize } from "./platform-domain";
import { acceptedEventId, bindEmailVerificationArtifactTx, isRolledBackTransactionConflict, PrismaPlacementFulfillmentRepository, verificationArtifactClaimEventId, verificationArtifactConsumedEventId, verificationArtifactEventId } from "./platform-placement-fulfillment-durable";
import { mailboxVerificationArtifactId } from "./production-mail-broker";

/**
 * Real-PostgreSQL verification of the one-time e-mail activation (FIXTURE-ACTIVATION-WORKFLOW-20261003): the advisory
 * locks, the unique one-use columns, the guarded consume and the races cannot be shown by fakes. The fixture is the
 * socialb shape: a submitted VNEXT credential with a registration-provisioning secret ref, plan/binding/owner hashes
 * and NO authority plan hash; its SETTLED/INDETERMINATE REGISTRATION_SUBMIT; its expired lease and allocation receipt; ONE
 * mail reservation lifecycle EXPIRED by the sweep; and one finished recovery whose LOGIN_SUBMIT ended unknown. Runs only
 * when ACTIVATION_TEST_DATABASE_URL points at the disposable local database "activationtest".
 */
const databaseUrl = process.env.ACTIVATION_TEST_DATABASE_URL;
const suite = databaseUrl ? describe : describe.skip;
const RELEASE = "f".repeat(40);
const OTHER_RELEASE = "e".repeat(40);
const sha = (value: string) => createHash("sha256").update(value).digest("hex");

suite("FALSIFIER: activation marker and binder under ReadCommitted (500c8f2) on PostgreSQL", () => {
  vi.setConfig({ testTimeout: 30_000 });
  const prisma = new PrismaClient({ datasourceUrl: databaseUrl });
  beforeAll(async () => {
    await prisma.$connect();
    const [{ current_database: db }] = await prisma.$queryRawUnsafe<{ current_database: string }[]>("select current_database()");
    if (db !== "activationtest") throw new Error(`refusing to run against database ${db}; expected the disposable "activationtest"`);
    const host = new URL(databaseUrl!).hostname;
    if (host !== "127.0.0.1" && host !== "localhost") throw new Error(`refusing to run against non-loopback host ${host}`);
  });
  afterAll(async () => prisma.$disconnect());

  type Lineage = Awaited<ReturnType<typeof lineage>>;
  // Lifecycles and receipts are guarded by database triggers (a terminal lifecycle and every receipt are immutable), so
  // each variant is created in its final state.
  async function lineage(options: { lifecycleStatus?: string; priorOutcome?: string; lifecycleExtra?: Record<string, unknown>; tamperReceipt?: boolean } = {}) {
    const s = randomUUID().slice(0, 12);
    const domain = `${s}.fixture.example.test`;
    const user = await prisma.user.create({ data: { email: `activation-${s}@example.test`, passwordHash: `fixture:${s}`, role: "operator" } });
    const project = await prisma.project.create({ data: { number: `activation-${s}`, targetUrl: "https://target.example.test", requiredLinks: 1 } });
    const target = await prisma.targetLink.create({ data: { projectId: project.id, url: "https://target.example.test", anchor: "a" } });
    const site = await prisma.site.create({ data: { url: `https://${domain}`, domain, status: "active", automationAllowed: true } });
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
    // The original registration and its canonical receipts.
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
    const hashed = options.tamperReceipt ? { ...receiptFields, allowedHosts: [domain, "evil.example.test"] } : receiptFields;
    const receipt = await prisma.registrationMailReservationReceipt.create({ data: { ...receiptFields, reservationHash: sha(stableSerialize(hashed)), createdAt: new Date(submittedAt.getTime() - 2400) } });
    const lifecycle = await prisma.registrationMailReservationLifecycle.create({ data: {
      receiptId: receipt.id, executionOperationHash, status: options.lifecycleStatus ?? "EXPIRED", brokerReservationId: randomUUID(), createdAt: new Date(submittedAt.getTime() - 2400),
      expiresAt: receiptFields.expiresAt, ...(options.lifecycleStatus === "ACTIVE" ? {} : { expiredAt: receiptFields.expiresAt }), ...options.lifecycleExtra,
    } });
    const credential = await prisma.siteAccountCredential.create({ data: {
      siteId: site.id, secretRef: `registration_provisioning_${randomBytes(12).toString("hex")}`, status: "submitted", sourceLane: "VNEXT",
      firstSubmittedAt: submittedAt, mutationIntentId: registration.id, runId: originalRun.id, intentId: registration.fulfillmentRef, emailAccountId: mailbox.id,
      registrationPlanHash: planHash, registrationBindingHash: bindingHash, registrationOwnerIdentity: owner, registrationLeaseId: lease.id, registrationReceiptId: allocation.id,
    } });
    // The finished recovery: one dispatched LOGIN_SUBMIT, outcome unknown.
    const priorRun = await runAt(`prior-${s}`);
    const priorProjectRun = await prisma.projectRun.create({ data: { projectId: project.id, sequence: 2, status: "completed", executionOwner: "vnext" } });
    const priorConveyor = await conveyorAt(`prior-${s}`, { accountRecovery: { credentialId: credential.id, mode: "ACCOUNT_ONLY" }, accountRecoveryRequestKey: `old-key-${s}` }, priorProjectRun.id, "COMPLETED");
    const priorAttempt = await attemptAt(priorConveyor.id, priorRun.id, "TERMINAL", options.priorOutcome ?? "account-recovery:unknown:reconciliation:login_submit:indeterminate");
    const priorLogin = await intentAt(priorRun.id, priorAttempt.id, "LOGIN_SUBMIT", "SETTLED", new Date(Date.now() - 3_600_000), { reconciliationCode: "INDETERMINATE" });
    return { s, domain, user, project, target, site, mailbox, credential, registration, originalRun, lease, allocation, receipt, lifecycle, priorConveyor, priorAttempt, priorLogin, conveyorAt, attemptAt, runAt, intentAt };
  }
  const now = () => new Date();
  const input = (l: Lineage, overrides: Record<string, unknown> = {}) => ({
    credentialId: l.credential.id, siteId: l.site.id, priorLoginIntentId: l.priorLogin.id, reservationLifecycleId: l.lifecycle.id, requestKey: `activation-key-${l.s}`,
    releaseSha: RELEASE, ownerDecisionRef: "evidence-session:fixture-20261003:seq-1#fixture", reason: "postgres fixture", expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    projectId: l.project.id, domain: l.domain, approvedByUserId: l.user.id, runningReleaseSha: RELEASE, now: now(), ...overrides,
  });
  const create = (l: Lineage, overrides: Record<string, unknown> = {}) =>
    prisma.$transaction((tx) => createActivationTx(tx, input(l, overrides) as never), { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted });
  const marker = (l: Lineage) => ({ credentialId: l.credential.id, mode: "ACTIVATION_ONLY" as const, reservationLifecycleId: l.lifecycle.id });
  /** What createOrGet does for an activation: the guarded check, a conveyor with a PENDING attempt and its fence, then the consume. */
  const admit = (l: Lineage, requestKey: string | null, overrides: { releaseSha?: string; now?: Date } = {}) => prisma.$transaction(async (tx) => {
    const at = overrides.now ?? now();
    const row = await assertAccountActivationAvailableTx(tx, marker(l), l.site.id, l.domain, { requestKey, projectId: l.project.id, releaseSha: overrides.releaseSha ?? RELEASE, now: at });
    const projectRun = await tx.projectRun.create({ data: { projectId: l.project.id, sequence: randomInt(100, 2_000_000_000), status: "running", executionOwner: "vnext" } });
    const conveyor = await tx.placementConveyor.create({ data: {
      idempotencyKey: `admit-${randomUUID()}`, intakeBatchId: (await tx.siteIntakeBatch.create({ data: { targetUrl: l.target.url, requestedTests: 1 } })).id, targetLinkId: l.target.id,
      inputDomains: [l.site.domain], status: "ADMISSION_PENDING", projectRunId: projectRun.id, projectRunSlot: 0,
      policy: { schemaVersion: "placement-conveyor-policy-v1", accountRecovery: marker(l), ...(requestKey ? { accountRecoveryRequestKey: requestKey } : {}), accountActivationAuthorization: { id: row.id, releaseSha: row.releaseSha } },
    } });
    const run = await tx.platformRun.create({ data: { idempotencyKey: `activation-run-${randomUUID()}`, siteId: l.site.id, entityId: l.target.id } });
    const attempt = await tx.placementConveyorAttempt.create({ data: { conveyorId: conveyor.id, siteId: l.site.id, domain: l.site.domain, inputIndex: 0, attemptNumber: 1, route: "UNKNOWN", stage: "QUEUED", status: "PENDING", platformRunId: run.id } });
    await consumeActivationTx(tx, row, conveyor.id, l.user.id, at);
    return { conveyorId: conveyor.id, attemptId: attempt.id, runId: run.id, row };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted });
  const authority = (l: Lineage, conveyorId: string) => prisma.$transaction(async (tx) => {
    const conveyor = await tx.placementConveyor.findUniqueOrThrow({ where: { id: conveyorId } });
    return activationAuthorityTx(tx, { conveyorId, policy: conveyor.policy, credentialId: l.credential.id, siteId: l.site.id, domain: l.domain, reservationLifecycleId: l.lifecycle.id, now: now() });
  });
  const digest = async (l: Lineage) => JSON.stringify(await Promise.all([
    prisma.siteAccountCredential.findMany({ where: { siteId: l.site.id }, orderBy: { id: "asc" } }),
    prisma.placementMutationIntent.findMany({ where: { siteId: l.site.id }, orderBy: { id: "asc" } }),
    prisma.registrationMailReservationLifecycle.findMany({ where: { receiptId: l.receipt.id } }),
    prisma.registrationMailboxLease.findMany({ where: { emailAccountId: l.mailbox.id }, orderBy: { id: "asc" } }),
    prisma.emailAccount.findUnique({ where: { id: l.mailbox.id } }),
  ]));

  async function receiptCopy(l: Lineage) {
    const { id: _id, createdAt: _c, reservationHash: _h, ...rest } = await prisma.registrationMailReservationReceipt.findUniqueOrThrow({ where: { id: l.receipt.id } });
    return { ...rest, allowedHosts: rest.allowedHosts as Prisma.InputJsonValue };
  }

  // ---- falsifier fixture: the author's dispatchFixture, plus a controllable clock, the submit admitted on the record
  // (as claimActivationSubmitTx does before the artifact claim), and the policy reachable for edits.
  let clockOffsetMs = 0;
  const clock = () => new Date(Date.now() + clockOffsetMs);
  async function dispatchFixture(options: { ordinary?: boolean; submitAdmitted?: boolean; binder?: boolean } = {}) {
    clockOffsetMs = 0;
    const l = await lineage();
    const row = await create(l);
    const admitted = await admit(l, row.requestKey);
    const workerId = `worker-${l.s}`;
    const workRef = `work_${randomBytes(12).toString("hex")}`;
    const fulfillmentRef = `fulfillment:${randomBytes(12).toString("hex")}`;
    const artifactValue = `https://${l.domain}/verify/${randomBytes(12).toString("hex")}`;
    const artifactId = options.binder ? mailboxVerificationArtifactId(l.receipt.executionOperationHash, artifactValue) : randomBytes(12).toString("hex");
    const t0 = new Date();
    if (options.ordinary) {
      // An ordinary run: its own conveyor (no accountRecovery marker, no activation fence), run and attempt. Conveyor
      // policy is immutable (DB trigger), so it is created that way.
      const projectRun = await prisma.projectRun.create({ data: { projectId: l.project.id, sequence: randomInt(100, 2_000_000_000), status: "running", executionOwner: "vnext" } });
      const conveyor = await l.conveyorAt(`ordinary-${l.s}`, {}, projectRun.id, "RUNNING");
      const run = await l.runAt(`ordinary-${l.s}`);
      const attempt = await l.attemptAt(conveyor.id, run.id, "PENDING", null);
      Object.assign(admitted, { conveyorId: conveyor.id, runId: run.id, attemptId: attempt.id });
    }
    await prisma.placementConveyor.update({ where: { id: admitted.conveyorId }, data: { status: "RUNNING" } });
    await prisma.placementConveyorAttempt.update({ where: { id: admitted.attemptId }, data: {
      status: "RUNNING", stage: "FULFILLMENT", leaseOwner: "lease-owner", leaseGeneration: 1, leaseExpiresAt: new Date(t0.getTime() + 4 * 3_600_000),
    } });
    await prisma.accountActivationAuthorization.update({ where: { id: row.id }, data: { mailWaitWorkRef: workRef, mailWaitStartedAt: t0 } });
    const intent = await l.intentAt(admitted.runId, admitted.attemptId, "EMAIL_VERIFICATION_SUBMIT", "PREPARED", null, { fulfillmentRef });
    if (options.submitAdmitted !== false) {
      await prisma.accountActivationAuthorization.update({ where: { id: row.id }, data: { submitMutationIntentId: intent.id, submitAdmittedAt: t0 } });
    }
    const recovery = { credentialId: l.credential.id, mode: "ACTIVATION_ONLY", reservationLifecycleId: l.lifecycle.id };
    const page = { site: { siteId: l.site.id, canonicalHost: l.domain, location: { path: "/welcome" } }, session: { contextGeneration: 1 } };
    const events = [
      [acceptedEventId(fulfillmentRef as never), "FULFILLMENT_ACCEPTED", { schemaVersion: "placement-fulfillment-durable/v1", intent: { domain: l.domain, siteId: l.site.id, canonicalOrigin: `https://${l.domain}` }, state: {} }],
      [workRef, "FULFILLMENT_WORK_REQUESTED", { schemaVersion: "fulfillment-work/v1", work: { ref: workRef, kind: "VERIFY_EMAIL", state: "QUEUED", inputHash: `sha256:${"0".repeat(64)}`, generation: 1, policyVersion: "placement-conveyor-policy-v1", fulfillmentRef, deliveryAttempts: 0 } }],
      [`state_${l.s}`, "FULFILLMENT_STATE", { schemaVersion: "placement-fulfillment-state/v1", fulfillmentRef, state: { accountRecovery: recovery, accountState: "VERIFICATION_REQUIRED", mailboxLeaseRef: l.lifecycle.id, credentialRef: l.credential.id, latestPageState: page } }],
      [`claim_${l.s}`, "FULFILLMENT_WORK_CLAIMED", { schemaVersion: "fulfillment-work-claim/v1", workRef, workerId, generation: 1, claimAttempt: 1, claimedAt: t0.toISOString(), claimExpiresAt: new Date(t0.getTime() + 4 * 3_600_000).toISOString(), leaseOwner: "lease-owner", leaseGeneration: 1 }],
      ...(options.binder ? [[verificationArtifactEventId(workRef, artifactId), "FULFILLMENT_VERIFICATION_ARTIFACT_ISSUED", { schemaVersion: "fulfillment-verification-artifact/v2", fulfillmentRef, workRef, artifactId, kind: "URL", reservationLifecycleId: l.lifecycle.id, siteId: l.site.id }]] : [[verificationArtifactClaimEventId(artifactId), "FULFILLMENT_VERIFICATION_ARTIFACT_CLAIMED", { schemaVersion: "fulfillment-verification-artifact-claim/v1", artifactId, runId: admitted.runId, fulfillmentRef, workRef, mutationIntentRef: intent.id, reservationLifecycleId: l.lifecycle.id, kind: "URL", shape: "MAGIC_LINK" }]]),
    ] as ReadonlyArray<readonly [string, string, unknown]>;
    for (const [index, [id, eventType, payload]] of events.entries()) {
      await prisma.platformRunEvent.create({ data: { id, runId: admitted.runId, sequence: index + 1, toStatus: "DISCOVERED", stage: "fixture", eventType, payload: payload as Prisma.InputJsonValue, writerId: "fixture", sourceLane: "VNEXT" } });
    }
    await prisma.platformRun.update({ where: { id: admitted.runId }, data: { version: events.length } });
    const repository = new PrismaPlacementFulfillmentRepository(prisma as never, {} as never, {} as never, clock, { get: () => undefined } as never);
    const withBarrier = (between: () => Promise<unknown>) => {
      const precheck = repository.verificationResourceContext.bind(repository);
      repository.verificationResourceContext = (async (...args: Parameters<typeof precheck>) => { const context = await precheck(...args); await between(); return context; }) as typeof precheck;
    };
    // For the ordinary run: the precheck (unchanged at d723781) needs a full ordinary reservation; only the in-transaction
    // part of claimVerificationArtifact (what b6667a1 changed) is under test, so the precheck is stubbed out.
    const skipPrecheck = () => { repository.verificationResourceContext = (async () => ({})) as never; };
    const markerCount = () => prisma.platformRunEvent.count({ where: { id: verificationArtifactConsumedEventId(workRef, artifactId) } });
    const policy = async () => (await prisma.placementConveyor.findUniqueOrThrow({ where: { id: admitted.conveyorId } })).policy as Record<string, unknown>;
    return { artifactValue, fulfillmentRef, l, row, admitted, intent, workRef, workerId, artifactId, repository, withBarrier, skipPrecheck, markerCount, policy,
      consume: (asWorker = workerId) => repository.claimVerificationArtifact(workRef, asWorker, artifactId) };
  }
  type Fixture = Awaited<ReturnType<typeof dispatchFixture>>;

  /** Holds `fulfillment-work:<workRef>` in another session (as heartbeats, artifact recording, a retried consume do). */
  async function holdWorkLock(workRef: string) {
    let release!: () => void; const gate = new Promise<void>((resolve) => { release = resolve; });
    let acquired!: () => void; const ready = new Promise<void>((resolve) => { acquired = resolve; });
    const done = prisma.$transaction(async (tx) => {
      await tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${`fulfillment-work:${workRef}`}))`);
      acquired();
      await gate;
    }, { timeout: 30_000, maxWait: 10_000 });
    await ready;
    return async () => { release(); await done; };
  }
  /** Resolves once a session of THIS database is queued (not granted) on this work's own advisory lock (the key carries
   * the fixture's random workRef) and that session is running the advisory-lock statement. */
  async function lockWaiter(workRef: string) {
    for (let i = 0; i < 200; i += 1) {
      const [{ n }] = await prisma.$queryRaw<{ n: bigint }[]>(Prisma.sql`SELECT count(*)::bigint AS n FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid
        WHERE l.locktype = 'advisory' AND NOT l.granted AND l.database = (SELECT oid FROM pg_database WHERE datname = current_database())
          AND l.objid::bigint = (hashtext(${`fulfillment-work:${workRef}`})::bigint & 4294967295) AND a.query LIKE '%pg_advisory_xact_lock%'`);
      if (n > 0n) return;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error("the consume never queued on the work lock");
  }
  /** Runs consume while another session holds the work lock; `change` commits while the consume is queued on it. */
  async function consumeAcrossLockWait(f: Fixture, change: () => Promise<unknown>) {
    const release = await holdWorkLock(f.workRef);
    const pending = f.consume().then((value) => ({ ok: true as const, value }), (error: unknown) => ({ ok: false as const, error }));
    try { await lockWaiter(f.workRef); await change(); } finally { await release(); }
    return pending;
  }


  /** Resolves once a session is blocked BY THE GIVEN HOLDER (pg_blocking_pids) while running a statement on `table`. */
  async function rowLockWaiter(holderPid: number, table = "PlatformRun") {
    for (let i = 0; i < 300; i += 1) {
      const [{ n }] = await prisma.$queryRaw<{ n: bigint }[]>(Prisma.sql`SELECT count(*)::bigint AS n FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock' AND ${holderPid}::int = ANY(pg_blocking_pids(pid)) AND query LIKE ${`%"${table}"%`}`);
      if (n > 0n) return;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error("nothing queued on a row lock");
  }
  /** Runs `body` in another session and keeps its transaction open (row locks held) until the returned release. */
  async function holdInTx(body: (tx: Prisma.TransactionClient) => Promise<unknown>) {
    let release!: () => void; const gate = new Promise<void>((resolve) => { release = resolve; });
    let ready!: () => void; const started = new Promise<void>((resolve) => { ready = resolve; });
    let pid = 0;
    const done = prisma.$transaction(async (tx) => {
      pid = (await tx.$queryRaw<{ pid: number }[]>(Prisma.sql`SELECT pg_backend_pid() AS pid`))[0]!.pid;
      await body(tx); ready(); await gate;
    }, { timeout: 30_000, maxWait: 10_000, isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted });
    await started;
    return Object.assign(async () => { release(); await done; }, { pid });
  }
  const settle = <T,>(p: Promise<T>) => p.then((value) => ({ ok: true as const, value }), (error: unknown) => ({ ok: false as const, error: String(error) }));
  const activeLease = (f: Fixture) => prisma.registrationMailboxLease.create({ data: {
    ownerIdentity: `rc-${f.l.s}-${randomBytes(4).toString("hex")}`, domain: "other.example.test", siteId: f.l.site.id, registrationPlanHash: "p", emailAccountId: f.l.mailbox.id, status: "active", expiresAt: new Date(Date.now() + 600_000),
  } });

  describe("the marker transaction (ReadCommitted for activations): a wait AFTER the re-check", () => {
    it("positive control: a PlatformRun row-lock wait before the append, nothing changed: one marker", async () => {
      const f = await dispatchFixture();
      const release = await holdInTx((tx) => tx.platformRun.update({ where: { id: f.admitted.runId }, data: { adapterId: null } }));
      const pending = settle(f.consume());
      try { await rowLockWaiter(release.pid); } finally { await release(); }
      expect(await pending).toMatchObject({ ok: true, value: { claimed: true } });
      expect(await f.markerCount()).toBe(1);
    });

    it("FIXED (5e1e843): a change committed while the marker waits on the PlatformRun row (a writer that does not bump version, e.g. bindGeneratedAdapterProjection) is re-checked; no marker", async () => {
      const f = await dispatchFixture();
      // Holder: an un-versioned PlatformRun write (shape of durable.ts bindGeneratedAdapterProjection), held open.
      const release = await holdInTx((tx) => tx.platformRun.update({ where: { id: f.admitted.runId }, data: { adapterId: null } }));
      const pending = settle(f.consume());
      try { await rowLockWaiter(release.pid); await activeLease(f); } finally { await release(); }
      // At 500c8f2 the re-check ran before the wait and the version-guarded update re-evaluated and passed under
      // ReadCommitted (the marker was written). Since 5e1e843 the run row is locked before the re-check, so the wait comes
      // first and the re-check sees the lease.
      const result = await pending;
      expect(await f.markerCount()).toBe(0);
      expect(result.ok).toBe(false);
    });

    it("HOLDS: a versioned run append held across the marker's run-row wait, with a mailbox lease committed meanwhile: refused, no marker", async () => {
      const f = await dispatchFixture();
      const release = await holdInTx((tx) => tx.platformRun.updateMany({ where: { id: f.admitted.runId }, data: { version: { increment: 1 } } }));
      const pending = settle(f.consume());
      try { await rowLockWaiter(release.pid); await activeLease(f); } finally { await release(); }
      expect(await pending).toMatchObject({ ok: false });
      expect(await f.markerCount()).toBe(0);
    });

    it("HOLDS: three concurrent consumes under ReadCommitted write one marker; exactly one claimed:true", async () => {
      const f = await dispatchFixture();
      const results = await Promise.all([settle(f.consume()), settle(f.consume()), settle(f.consume())]);
      expect(await f.markerCount()).toBe(1);
      expect(results.filter((r) => r.ok && (r.value as { claimed: boolean }).claimed).length).toBe(1);
      expect(results.filter((r) => r.ok && !(r.value as { claimed: boolean }).claimed).length).toBe(2);
    });

    it("HOLDS: a marker committed by another session during the work-lock wait is seen by the existing-marker check (claimed:false, one marker)", async () => {
      const f = await dispatchFixture();
      let releaseLock!: () => void; const gate = new Promise<void>((resolve) => { releaseLock = resolve; });
      let locked!: () => void; const ready = new Promise<void>((resolve) => { locked = resolve; });
      // The other session: takes the work lock, then (while the consume waits) writes the marker via the real path.
      const other = prisma.$transaction(async (tx) => {
        await tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${`fulfillment-work:${f.workRef}`}))`);
        const run = await tx.platformRun.findUniqueOrThrow({ where: { id: f.admitted.runId } });
        locked(); await gate;
        await tx.platformRun.updateMany({ where: { id: run.id, version: run.version }, data: { version: { increment: 1 } } });
        await tx.platformRunEvent.create({ data: { id: verificationArtifactConsumedEventId(f.workRef, f.artifactId), runId: run.id, sequence: run.version + 1, toStatus: "DISCOVERED", stage: "fixture",
          eventType: "FULFILLMENT_VERIFICATION_ARTIFACT_CONSUMED", payload: { schemaVersion: "fulfillment-verification-artifact-consumption/v1", fulfillmentRef: f.fulfillmentRef, workRef: f.workRef, artifactId: f.artifactId }, writerId: "fixture", sourceLane: "VNEXT" } });
      }, { timeout: 30_000, isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted });
      await ready;
      const pending = settle(f.consume());
      try { await lockWaiter(f.workRef); } finally { releaseLock(); await other; }
      expect(await pending).toMatchObject({ ok: true, value: { claimed: false } });
      expect(await f.markerCount()).toBe(1);
    });
  });

  describe("the binder (bindEmailVerificationArtifactTx, admission transaction shape: ReadCommitted, mutation-admission lock first)", () => {
    const bind = (f: Fixture) => prisma.$transaction(async (tx) => {
      await tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${`mutation-admission:${f.fulfillmentRef}:EMAIL_VERIFICATION_SUBMIT`}))`);
      return bindEmailVerificationArtifactTx(tx, {
        runId: f.admitted.runId, workRef: f.workRef, fulfillmentRef: f.fulfillmentRef, siteId: f.l.site.id, artifactRef: f.artifactId, value: f.artifactValue,
        mutationIntentRef: f.intent.id, attemptRoute: "UNKNOWN", shape: "MAGIC_LINK", now: new Date(),
      });
    }, { timeout: 30_000, isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted });
    const claimCount = (f: Fixture) => prisma.platformRunEvent.count({ where: { id: verificationArtifactClaimEventId(f.artifactId) } });
    async function bindAcrossAdmissionLockWait(f: Fixture, change: () => Promise<unknown>) {
      const key = `mutation-admission:${f.fulfillmentRef}:EMAIL_VERIFICATION_SUBMIT`;
      let releaseLock!: () => void; const gate = new Promise<void>((resolve) => { releaseLock = resolve; });
      let locked!: () => void; const ready = new Promise<void>((resolve) => { locked = resolve; });
      const holder = prisma.$transaction(async (tx) => { await tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${key}))`); locked(); await gate; }, { timeout: 30_000 });
      await ready;
      const pending = settle(bind(f));
      try {
        for (let i = 0; ; i += 1) {
          const [{ n }] = await prisma.$queryRaw<{ n: bigint }[]>(Prisma.sql`SELECT count(*)::bigint AS n FROM pg_locks WHERE locktype = 'advisory' AND NOT granted AND objid::bigint = (hashtext(${key})::bigint & 4294967295)`);
          if (n > 0n) break;
          if (i > 300) throw new Error("the binder never queued on the admission lock");
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        await change();
      } finally { releaseLock(); await holder; }
      return pending;
    }

    it("positive control: the binder claims the artifact and the record's submit once", async () => {
      const f = await dispatchFixture({ binder: true, submitAdmitted: false });
      expect(await bindAcrossAdmissionLockWait(f, async () => undefined)).toMatchObject({ ok: true });
      expect(await claimCount(f)).toBe(1);
      expect((await prisma.accountActivationAuthorization.findUniqueOrThrow({ where: { id: f.row.id } })).submitMutationIntentId).toBe(f.intent.id);
    });

    it.each([
      ["an active lease takes the mailbox", (f: Fixture) => activeLease(f)],
      ["the credential is confirmed", (f: Fixture) => prisma.siteAccountCredential.update({ where: { id: f.l.credential.id }, data: { status: "confirmed", confirmedAt: new Date() } })],
      ["the record is revoked through revokeActivationTx", (f: Fixture) => prisma.$transaction((tx) => revokeActivationTx(tx, { id: f.row.id, projectId: f.l.project.id, revokedByUserId: f.l.user.id, reason: "falsifier", now: new Date() }))],
    ])("HOLDS: a change committed during the binder's admission-lock wait refuses the claim (%s)", async (_label, change) => {
      const f = await dispatchFixture({ binder: true, submitAdmitted: false });
      const result = await bindAcrossAdmissionLockWait(f, () => change(f));
      expect(result.ok).toBe(false);
      expect(await claimCount(f)).toBe(0);
      expect((await prisma.accountActivationAuthorization.findUniqueOrThrow({ where: { id: f.row.id } })).submitMutationIntentId).toBeNull();
    });

    it("HOLDS: a revocation held open while the binder runs either wins (binder refused) or loses (NOT_REVOCABLE); never both a claim and a REVOKED record", async () => {
      const f = await dispatchFixture({ binder: true, submitAdmitted: false });
      const release = await holdInTx((tx) => revokeActivationTx(tx, { id: f.row.id, projectId: f.l.project.id, revokedByUserId: f.l.user.id, reason: "falsifier", now: new Date() }));
      const pending = settle(bind(f));
      try { await rowLockWaiter(release.pid, "AccountActivationAuthorization"); } finally { await release(); }
      const result = await pending;
      const row = await prisma.accountActivationAuthorization.findUniqueOrThrow({ where: { id: f.row.id } });
      expect(row.status).toBe("REVOKED");
      expect(result.ok).toBe(false);
      expect(await claimCount(f)).toBe(0);
      expect(row.submitMutationIntentId).toBeNull();
    });
  });

  describe("the mail-wait claim (Serializable, no advisory lock first)", () => {
    it("HOLDS: a revocation committed while the mail-wait claim waits on the record row refuses the claim", async () => {
      const f = await dispatchFixture({ submitAdmitted: false });
      await prisma.accountActivationAuthorization.update({ where: { id: f.row.id }, data: { mailWaitWorkRef: null, mailWaitStartedAt: null } });
      const release = await holdInTx((tx) => revokeActivationTx(tx, { id: f.row.id, projectId: f.l.project.id, revokedByUserId: f.l.user.id, reason: "falsifier", now: new Date() }));
      const pending = settle(f.repository.claimActivationMailWait(f.workRef, f.workerId));
      try { await rowLockWaiter(release.pid, "AccountActivationAuthorization"); } finally { await release(); }
      expect(await pending).toMatchObject({ ok: false });
      expect((await prisma.accountActivationAuthorization.findUniqueOrThrow({ where: { id: f.row.id } })).mailWaitWorkRef).toBeNull();
    });
  });

  describe("ordinary runs keep Serializable", () => {
    // Ruled R4 split a/b (owner-delegated, Q9) of the served test "HOLDS: an ordinary run's marker transaction still fails on
    // a concurrent PlatformRun row update (as at d723781), writing no marker". The served build had no retry, so its consume
    // returned ok:false. main wraps the marker transaction in PG-R0-01 retryEmailVerificationTransaction, which re-runs the
    // whole idempotent body after a rolled-back conflict; holding ok:false would mean removing that retry (an R2 violation).
    // What the served test protects stays asserted on the FIRST attempt: Serializable, rolled back as a serialization
    // failure, no marker written (a). After main's retry the result is ok:true with exactly one ordinary marker (b).
    const SERVED_TITLE = "HOLDS: an ordinary run's marker transaction still fails on a concurrent PlatformRun row update (as at d723781), writing no marker";
    type MarkerTransactionCall = { isolationLevel: unknown; outcome: "fulfilled" | "rejected"; error?: unknown; markersAtRejection?: number };
    /** The served race (same fixture, holder and row-lock waiter). The recorder wraps the client's $transaction only after
     * the holder's transaction has started, so it records the consume's marker-transaction attempts and nothing else. */
    async function ordinaryMarkerRace() {
      const f = await dispatchFixture({ ordinary: true });
      f.skipPrecheck();
      const release = await holdInTx((tx) => tx.platformRun.update({ where: { id: f.admitted.runId }, data: { adapterId: null } }));
      const calls: MarkerTransactionCall[] = [];
      const original = prisma.$transaction.bind(prisma) as (...args: unknown[]) => Promise<unknown>;
      const spy = vi.spyOn(prisma, "$transaction").mockImplementation(((...args: unknown[]) => {
        const call: MarkerTransactionCall = { isolationLevel: (args[1] as { isolationLevel?: unknown } | undefined)?.isolationLevel, outcome: "fulfilled" };
        calls.push(call);
        return original(...args).then((value) => value, async (error: unknown) => {
          Object.assign(call, { outcome: "rejected", error, markersAtRejection: await f.markerCount() });
          throw error;
        });
      }) as never);
      try {
        const pending = settle(f.consume());
        try { await rowLockWaiter(release.pid); } finally { await release(); }
        return { f, result: await pending, calls };
      } finally { spy.mockRestore(); }
    }

    it(`${SERVED_TITLE} (ruled R4 split a/b, a: the first attempt is Serializable and rolls back with a serialization failure)`, async () => {
      const { calls } = await ordinaryMarkerRace();
      expect(calls.length).toBeGreaterThanOrEqual(1);
      const [first] = calls;
      expect(first!.isolationLevel).toBe(Prisma.TransactionIsolationLevel.Serializable);
      expect(first!.outcome).toBe("rejected");
      expect(isRolledBackTransactionConflict(first!.error)).toBe(true);
      expect(first!.markersAtRejection).toBe(0);
    });

    it(`${SERVED_TITLE} (ruled R4 split a/b, b: main's PG-R0-01 retry then commits exactly one ordinary marker)`, async () => {
      const { f, result, calls } = await ordinaryMarkerRace();
      expect(result).toMatchObject({ ok: true, value: { artifactRef: f.artifactId, claimed: true } });
      expect(await f.markerCount()).toBe(1);
      expect(calls.length).toBeGreaterThanOrEqual(2);
      expect(calls[0]!.outcome).toBe("rejected");
      expect(calls.at(-1)!.outcome).toBe("fulfilled");
      expect(calls.every((call) => call.isolationLevel === Prisma.TransactionIsolationLevel.Serializable)).toBe(true);
      // The marker is the ordinary one (no activation fields), appended once on the re-read run row.
      const markerEvent = await prisma.platformRunEvent.findUniqueOrThrow({ where: { id: verificationArtifactConsumedEventId(f.workRef, f.artifactId) } });
      expect(markerEvent.payload).toEqual({ schemaVersion: "fulfillment-verification-artifact-consumption/v1", fulfillmentRef: f.fulfillmentRef, workRef: f.workRef, artifactId: f.artifactId });
      const run = await prisma.platformRun.findUniqueOrThrow({ where: { id: f.admitted.runId } });
      expect(markerEvent.sequence).toBe(run.version);
      expect(await prisma.platformRunEvent.count({ where: { runId: f.admitted.runId, eventType: "FULFILLMENT_VERIFICATION_ARTIFACT_CONSUMED" } })).toBe(1);
    });
  });
});
