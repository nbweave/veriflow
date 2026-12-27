import { createHash, randomBytes, randomInt, randomUUID } from "node:crypto";
import { Prisma, PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { computeStructuredPageStateHashes, parseCanonicalStructuredPageState, type StructuredPageState } from "@veriflow/shared";
import { ACTIVATION_CONSUMED, activationRecipientHash, consumeActivationTx, createActivationTx } from "./account-activation-authorization";
import { assertAccountActivationAvailableTx } from "./platform-conveyor.service";
import { stableSerialize } from "./platform-domain";
import { acceptedEventId, emailVerificationFactWithProofTx, PrismaPlacementFulfillmentRepository, verificationArtifactClaimEventId, verificationArtifactConsumedEventId } from "./platform-placement-fulfillment-durable";

/**
 * Item 11 (F2): ESG-09 on the disposable local PostgreSQL "activationtest", against the REAL
 * RegistrationMailReservationLifecycle_guard trigger (a terminal lifecycle row refuses every UPDATE).
 *
 * What is real: the activation lineage rows (copied from activation-dispatch-marker.falsifier.test.ts: submitted VNEXT
 * credential, SETTLED/INDETERMINATE registration, expired lease, allocation and reservation receipts, ONE lifecycle swept
 * EXPIRED, a finished login recovery); the owner record (createActivationTx); the admission (assertAccountActivationAvailableTx)
 * and the consume of the record by the conveyor (consumeActivationTx) inside one transaction, as createOrGet runs them; the
 * dispatch marker, written by PrismaPlacementFulfillmentRepository.claimVerificationArtifact; the proof itself
 * (the exported emailVerificationFactWithProofTx, inside a real transaction) and the trigger.
 * What is constructed (as the falsifier does): the conveyor/run/attempt rows of the admission (not through submitProject),
 * the fulfillment events (accepted, work requested, state, claim), the artifact CLAIMED event (the admission binder's write),
 * the EMAIL_VERIFICATION_SUBMIT intent row, the record's mail-wait and submit admission columns, the admitted
 * STRUCTURED_PAGE_STATE event and the worker's result page. The full repository settle (reducer, projection) is not
 * driven: the proof is called directly with the fulfillment's ACTIVATION_ONLY marker, as settle passes it.
 */
const databaseUrl = process.env.ACTIVATION_TEST_DATABASE_URL;
const suite = databaseUrl ? describe : describe.skip;
const RELEASE = "f".repeat(40);
const sha = (value: string) => createHash("sha256").update(value).digest("hex");

suite("ESG-09: an activation's e-mail verification on a swept EXPIRED lifecycle (PostgreSQL, real lifecycle trigger)", () => {
  const prisma = new PrismaClient({ datasourceUrl: databaseUrl });
  beforeAll(async () => {
    const host = new URL(databaseUrl!).hostname;
    if (host !== "127.0.0.1" && host !== "localhost") throw new Error(`refusing to run against non-loopback host ${host}`);
    await prisma.$connect();
    const [{ current_database: db }] = await prisma.$queryRawUnsafe<{ current_database: string }[]>("select current_database()");
    if (db !== "activationtest") throw new Error(`refusing to run against database ${db}; expected the disposable "activationtest"`);
  });
  afterAll(async () => prisma.$disconnect());

  type Lineage = Awaited<ReturnType<typeof lineage>>;
  // ---- lineage, copied from activation-dispatch-marker.falsifier.test.ts (each lifecycle variant created in its final state)
  async function lineage(options: { lifecycleStatus?: string; lifecycleExtra?: Record<string, unknown> } = {}) {
    const s = randomUUID().slice(0, 12);
    const domain = `${s}.fixture.example.test`;
    const user = await prisma.user.create({ data: { email: `activation-${s}@example.test`, passwordHash: `fixture:${s}`, role: "operator" } });
    const project = await prisma.project.create({ data: { number: `activation-esg09-${s}`, targetUrl: "https://target.example.test", requiredLinks: 1 } });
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
      receiptId: receipt.id, executionOperationHash, status: options.lifecycleStatus ?? "EXPIRED", brokerReservationId: randomUUID(), createdAt: new Date(submittedAt.getTime() - 2400),
      expiresAt: receiptFields.expiresAt, ...(options.lifecycleStatus === "ACTIVE" ? {} : { expiredAt: receiptFields.expiresAt }), ...options.lifecycleExtra,
    } });
    const credential = await prisma.siteAccountCredential.create({ data: {
      siteId: site.id, secretRef: `registration_provisioning_${randomBytes(12).toString("hex")}`, status: "submitted", sourceLane: "VNEXT",
      firstSubmittedAt: submittedAt, mutationIntentId: registration.id, runId: originalRun.id, intentId: registration.fulfillmentRef, emailAccountId: mailbox.id,
      registrationPlanHash: planHash, registrationBindingHash: bindingHash, registrationOwnerIdentity: owner, registrationLeaseId: lease.id, registrationReceiptId: allocation.id,
    } });
    const priorRun = await runAt(`prior-${s}`);
    const priorProjectRun = await prisma.projectRun.create({ data: { projectId: project.id, sequence: 2, status: "completed", executionOwner: "vnext" } });
    const priorConveyor = await conveyorAt(`prior-${s}`, { accountRecovery: { credentialId: credential.id, mode: "ACCOUNT_ONLY" }, accountRecoveryRequestKey: `old-key-${s}` }, priorProjectRun.id, "COMPLETED");
    const priorAttempt = await attemptAt(priorConveyor.id, priorRun.id, "TERMINAL", "account-recovery:unknown:reconciliation:login_submit:indeterminate");
    const priorLogin = await intentAt(priorRun.id, priorAttempt.id, "LOGIN_SUBMIT", "SETTLED", new Date(Date.now() - 3_600_000), { reconciliationCode: "INDETERMINATE" });
    return { s, domain, user, project, target, site, mailbox, credential, receipt, lifecycle, priorLogin, conveyorAt, attemptAt, runAt, intentAt };
  }
  const create = (l: Lineage) => prisma.$transaction((tx) => createActivationTx(tx, {
    credentialId: l.credential.id, siteId: l.site.id, priorLoginIntentId: l.priorLogin.id, reservationLifecycleId: l.lifecycle.id, requestKey: `activation-key-${l.s}`,
    releaseSha: RELEASE, ownerDecisionRef: "evidence-session:fixture-20261111:seq-1#fixture", reason: "postgres fixture", expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    projectId: l.project.id, domain: l.domain, approvedByUserId: l.user.id, runningReleaseSha: RELEASE, now: new Date(),
  } as never), { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted });
  const marker = (l: Lineage) => ({ credentialId: l.credential.id, mode: "ACTIVATION_ONLY" as const, reservationLifecycleId: l.lifecycle.id });
  /** What createOrGet does for an activation: the guarded check, a conveyor with a PENDING attempt and its fence, then the consume. */
  const admit = (l: Lineage, requestKey: string) => prisma.$transaction(async (tx) => {
    const at = new Date();
    const row = await assertAccountActivationAvailableTx(tx, marker(l), l.site.id, l.domain, { requestKey, projectId: l.project.id, releaseSha: RELEASE, now: at });
    const projectRun = await tx.projectRun.create({ data: { projectId: l.project.id, sequence: randomInt(100, 2_000_000_000), status: "running", executionOwner: "vnext" } });
    const conveyor = await tx.placementConveyor.create({ data: {
      idempotencyKey: `admit-${randomUUID()}`, intakeBatchId: (await tx.siteIntakeBatch.create({ data: { targetUrl: l.target.url, requestedTests: 1 } })).id, targetLinkId: l.target.id,
      inputDomains: [l.site.domain], status: "ADMISSION_PENDING", projectRunId: projectRun.id, projectRunSlot: 0,
      policy: { schemaVersion: "placement-conveyor-policy-v1", accountRecovery: marker(l), accountRecoveryRequestKey: requestKey, accountActivationAuthorization: { id: row.id, releaseSha: row.releaseSha } },
    } });
    const run = await tx.platformRun.create({ data: { idempotencyKey: `activation-run-${randomUUID()}`, siteId: l.site.id, entityId: l.target.id } });
    const attempt = await tx.placementConveyorAttempt.create({ data: { conveyorId: conveyor.id, siteId: l.site.id, domain: l.site.domain, inputIndex: 0, attemptNumber: 1, route: "UNKNOWN", stage: "QUEUED", status: "PENDING", platformRunId: run.id } });
    await consumeActivationTx(tx, row, conveyor.id, l.user.id, at);
    return { conveyorId: conveyor.id, attemptId: attempt.id, runId: run.id, row };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted });

  /**
   * One VERIFY_EMAIL work of the activation (or, `ordinary`, of an ordinary run on the same EXPIRED lifecycle), its
   * admitted page state, the EMAIL_VERIFICATION_SUBMIT intent the record admitted, the artifact claim, and the dispatch
   * marker written by the real repository consume (the activation run; for the ordinary run the marker row is
   * constructed, as its precheck needs a full ordinary reservation).
   */
  async function verificationFixture(options: { lifecycleStatus?: "ACTIVE"; ordinary?: boolean } = {}) {
    const l = await lineage(options.lifecycleStatus ? { lifecycleStatus: options.lifecycleStatus } : {});
    const row = await create(l);
    const admitted = await admit(l, row.requestKey);
    const workerId = `worker-${l.s}`;
    const workRef = `work_${randomBytes(12).toString("hex")}`;
    const fulfillmentRef = `fulfillment:${randomBytes(12).toString("hex")}`;
    const artifactId = randomBytes(12).toString("hex");
    const t0 = new Date();
    if (options.ordinary) {
      // An ordinary run (no accountRecovery marker, no activation fence) whose claim names the same EXPIRED lifecycle.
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
    const admittedPage = pageState(l.site.id, l.domain, { observationId: `obs-admitted-${l.s}`, capturedAt: new Date(t0.getTime() - 5_000).toISOString() });
    const intent = await l.intentAt(admitted.runId, admitted.attemptId, "EMAIL_VERIFICATION_SUBMIT", "PREPARED", null, { fulfillmentRef, observationId: admittedPage.observationId });
    if (!options.ordinary) {
      await prisma.accountActivationAuthorization.update({ where: { id: row.id }, data: { mailWaitWorkRef: workRef, mailWaitStartedAt: t0, submitMutationIntentId: intent.id, submitAdmittedAt: t0 } });
    }
    const recovery = options.ordinary ? undefined : marker(l);
    const events: Array<readonly [string, string, unknown]> = [
      [acceptedEventId(fulfillmentRef as never), "FULFILLMENT_ACCEPTED", { schemaVersion: "placement-fulfillment-durable/v1", intent: { domain: l.domain, siteId: l.site.id, canonicalOrigin: `https://${l.domain}` }, state: {} }],
      [workRef, "FULFILLMENT_WORK_REQUESTED", { schemaVersion: "fulfillment-work/v1", work: { ref: workRef, kind: "VERIFY_EMAIL", state: "QUEUED", inputHash: `sha256:${"0".repeat(64)}`, generation: 1, policyVersion: "placement-conveyor-policy-v1", fulfillmentRef, deliveryAttempts: 0 } }],
      [`state_${l.s}`, "FULFILLMENT_STATE", { schemaVersion: "placement-fulfillment-state/v1", fulfillmentRef, state: { ...(recovery ? { accountRecovery: recovery } : {}), accountState: "VERIFICATION_REQUIRED", mailboxLeaseRef: l.lifecycle.id, credentialRef: l.credential.id, latestPageState: admittedPage } }],
      [`claim_${l.s}`, "FULFILLMENT_WORK_CLAIMED", { schemaVersion: "fulfillment-work-claim/v1", workRef, workerId, generation: 1, claimAttempt: 1, claimedAt: t0.toISOString(), claimExpiresAt: new Date(t0.getTime() + 4 * 3_600_000).toISOString(), leaseOwner: "lease-owner", leaseGeneration: 1 }],
      [`sps_${l.s}`, "STRUCTURED_PAGE_STATE", admittedPage],
      [verificationArtifactClaimEventId(artifactId), "FULFILLMENT_VERIFICATION_ARTIFACT_CLAIMED", { schemaVersion: "fulfillment-verification-artifact-claim/v1", artifactId, runId: admitted.runId, fulfillmentRef, workRef, mutationIntentRef: intent.id, reservationLifecycleId: l.lifecycle.id, kind: "URL", shape: "MAGIC_LINK" }],
    ];
    for (const [index, [id, eventType, payload]] of events.entries()) {
      await prisma.platformRunEvent.create({ data: { id, runId: admitted.runId, sequence: index + 1, toStatus: "DISCOVERED", stage: "fixture", eventType, payload: payload as Prisma.InputJsonValue, writerId: "fixture", sourceLane: "VNEXT" } });
    }
    await prisma.platformRun.update({ where: { id: admitted.runId }, data: { version: events.length } });
    if (options.ordinary) {
      await prisma.platformRunEvent.create({ data: { id: verificationArtifactConsumedEventId(workRef, artifactId), runId: admitted.runId, sequence: events.length + 1, toStatus: "DISCOVERED", stage: "fixture",
        eventType: "FULFILLMENT_VERIFICATION_ARTIFACT_CONSUMED", payload: { schemaVersion: "fulfillment-verification-artifact-consumed/v1", workRef, artifactId } as Prisma.InputJsonValue, writerId: "fixture", sourceLane: "VNEXT" } });
      await prisma.platformRun.update({ where: { id: admitted.runId }, data: { version: events.length + 1 } });
    } else {
      const repository = new PrismaPlacementFulfillmentRepository(prisma as never, {} as never, {} as never, () => new Date(), { get: () => undefined } as never);
      await expect(repository.claimVerificationArtifact(workRef, workerId, artifactId)).resolves.toMatchObject({ claimed: true });
    }
    expect(await prisma.platformRunEvent.count({ where: { id: verificationArtifactConsumedEventId(workRef, artifactId) } })).toBe(1);
    const resultPage = pageState(l.site.id, l.domain, {
      observationId: `obs-result-${l.s}`, capturedAt: new Date(t0.getTime() + 2_000).toISOString(),
      session: { ...admittedPage.session, auth: "UNPROVEN", emailVerification: "VERIFIED" },
      progress: { ...admittedPage.progress, businessCheckpoint: "EMAIL_VERIFIED", materialTransition: true },
    });
    const fact = { kind: "EMAIL_VERIFICATION_COMPLETED" as const, pageState: resultPage, mutationIntentRef: intent.id, artifactRef: artifactId };
    /** `null` = no marker (every ordinary caller). The proof in its own transaction, then a sentinel written in the SAME transaction: it persists only if the transaction committed. */
    const settle = (accountRecovery: ReturnType<typeof marker> | null = recovery ?? null) => prisma.$transaction(async (tx) => {
      const settled = await emailVerificationFactWithProofTx(tx, { runId: admitted.runId, workRef, fulfillmentRef, fact, now: new Date(), ...(accountRecovery ? { accountRecovery } : {}) });
      const sentinel = await tx.auditEvent.create({ data: { action: "fixture.esg09.sentinel", entity: "PlatformRun", entityId: admitted.runId, metadata: { workRef } } });
      return { settled, sentinelId: sentinel.id };
    });
    return { l, row, admitted, intent, workRef, artifactId, fact, settle };
  }
  type Fixture = Awaited<ReturnType<typeof verificationFixture>>;
  const lifecycleRow = (f: Fixture) => prisma.registrationMailReservationLifecycle.findUniqueOrThrow({ where: { id: f.l.lifecycle.id } });
  const physicalRow = async (f: Fixture) => (await prisma.$queryRaw<{ xmin: string; image: string }[]>(Prisma.sql`SELECT xmin::text AS xmin, row_to_json(l)::text AS image FROM "RegistrationMailReservationLifecycle" l WHERE l.id = ${f.l.lifecycle.id}`))[0];
  const unproven = (f: Fixture) => ({ kind: "MUTATION_DISPATCH_UNCERTAIN", operation: "EMAIL_VERIFICATION_SUBMIT", mutationIntentRef: f.intent.id, diagnosticRef: "email-verification-effect-unproven" });

  it("trigger positive control: the swept EXPIRED lifecycle refuses any UPDATE (terminal)", async () => {
    const f = await verificationFixture();
    await expect(prisma.registrationMailReservationLifecycle.update({ where: { id: f.l.lifecycle.id }, data: { status: "CONSUMED", consumedAt: new Date() } }))
      .rejects.toThrow(/lifecycle is terminal/u);
  });

  it("a full activation on a swept EXPIRED lifecycle settles proven, commits, leaves the lifecycle byte-unchanged and the credential submitted/unconfirmed", async () => {
    const f = await verificationFixture();
    const before = await lifecycleRow(f);
    const physicalBefore = await physicalRow(f);
    expect(before).toMatchObject({ status: "EXPIRED", consumedAt: null, cancelledAt: null });
    expect(await prisma.accountActivationAuthorization.findUniqueOrThrow({ where: { id: f.row.id } }))
      .toMatchObject({ status: ACTIVATION_CONSUMED, consumedByConveyorId: f.admitted.conveyorId, revokedAt: null, submitMutationIntentId: f.intent.id, mailWaitWorkRef: f.workRef });

    // Control: the same completion without the fulfillment's ACTIVATION_ONLY marker (every ordinary caller) keeps main's rule.
    await expect(f.settle(null)).resolves.toMatchObject({ settled: unproven(f) });

    const { settled, sentinelId } = await f.settle();

    expect(settled).toEqual(f.fact);
    expect(settled.kind).toBe("EMAIL_VERIFICATION_COMPLETED");
    // Committed: the sentinel written after the proof in the same transaction is visible.
    expect(await prisma.auditEvent.count({ where: { id: sentinelId } })).toBe(1);
    // Byte-unchanged: every column, updatedAt included.
    const after = await lifecycleRow(f);
    expect(after).toEqual(before);
    expect(after).toMatchObject({ status: "EXPIRED", consumedAt: null, cancelledAt: null });
    // The model has no updatedAt column; the stronger check is the physical row: its JSON image and its xmin (any
    // committed UPDATE, even a no-op one, would give the row a new xmin).
    expect(await physicalRow(f)).toEqual(physicalBefore);
    expect(await prisma.siteAccountCredential.findUniqueOrThrow({ where: { id: f.l.credential.id } })).toMatchObject({ status: "submitted", confirmedAt: null });
  });

  it.each([
    ["a revoked record (revokedAt set, status still CONSUMED)", async (f: Fixture) => prisma.accountActivationAuthorization.update({ where: { id: f.row.id }, data: { revokedAt: new Date() } })],
    ["a record whose admitted submit is another intent", async (f: Fixture) => {
      const other = await f.l.intentAt(f.admitted.runId, f.admitted.attemptId, "EMAIL_VERIFICATION_SUBMIT", "CANCELLED", null, { mutationGeneration: 2 });
      await prisma.accountActivationAuthorization.update({ where: { id: f.row.id }, data: { submitMutationIntentId: other.id } });
    }],
    ["a record whose mail wait was taken by another work", async (f: Fixture) => prisma.accountActivationAuthorization.update({ where: { id: f.row.id }, data: { mailWaitWorkRef: `work_${randomBytes(12).toString("hex")}` } })],
  ])("yields unproven for %s; the transaction commits and the EXPIRED lifecycle is unchanged", async (_label, change) => {
    const f = await verificationFixture();
    await change(f);
    const before = await physicalRow(f);
    const { settled, sentinelId } = await f.settle();
    expect(settled).toMatchObject(unproven(f));
    expect(await prisma.auditEvent.count({ where: { id: sentinelId } })).toBe(1);
    expect(await physicalRow(f)).toEqual(before);
    expect(await prisma.siteAccountCredential.findUniqueOrThrow({ where: { id: f.l.credential.id } })).toMatchObject({ status: "submitted", confirmedAt: null });
  });

  it("yields unproven when the activation's lifecycle was CANCELLED (admitted while ACTIVE, then cancelled by a cleanup)", async () => {
    const f = await verificationFixture({ lifecycleStatus: "ACTIVE" });
    await prisma.registrationMailReservationLifecycle.update({ where: { id: f.l.lifecycle.id }, data: { status: "CANCELLED", cancelledAt: new Date() } });
    const before = await lifecycleRow(f);
    const { settled, sentinelId } = await f.settle();
    expect(settled).toMatchObject(unproven(f));
    expect(await prisma.auditEvent.count({ where: { id: sentinelId } })).toBe(1);
    expect(await lifecycleRow(f)).toEqual(before);
  });

  it("yields unproven for an ordinary run on the EXPIRED lifecycle, with no marker (main's rule) and even when an ACTIVATION_ONLY marker is passed (the conveyor carries none)", async () => {
    const f = await verificationFixture({ ordinary: true });
    const before = await lifecycleRow(f);
    const plain = await f.settle(null);
    expect(plain.settled).toMatchObject(unproven(f));
    const forged = await f.settle({ credentialId: f.l.credential.id, mode: "ACTIVATION_ONLY", reservationLifecycleId: f.l.lifecycle.id });
    expect(forged.settled).toMatchObject(unproven(f));
    expect(await prisma.auditEvent.count({ where: { id: { in: [plain.sentinelId, forged.sentinelId] } } })).toBe(2);
    expect(await lifecycleRow(f)).toEqual(before);
  });

  it("an activation on an ACTIVE lifecycle is consumed exactly as on main (ACTIVE -> CONSUMED once; a second completion is unproven)", async () => {
    const f = await verificationFixture({ lifecycleStatus: "ACTIVE" });
    expect(await lifecycleRow(f)).toMatchObject({ status: "ACTIVE", consumedAt: null });
    const first = await f.settle();
    expect(first.settled).toEqual(f.fact);
    const after = await lifecycleRow(f);
    expect(after).toMatchObject({ status: "CONSUMED", cancelledAt: null, consumedAt: expect.any(Date) });
    // A second proven-looking completion: the row is now terminal (CONSUMED), the swept-EXPIRED path does not apply.
    const second = await f.settle();
    expect(second.settled).toMatchObject(unproven(f));
    expect(await lifecycleRow(f)).toEqual(after);
  });
});

/** A canonical structured page state (shape copied from platform-email-verification-admission.postgres.test.ts). */
function pageState(siteId: string, domain: string, overrides: Partial<Omit<StructuredPageState, "hashes">>): StructuredPageState {
  const body: Omit<StructuredPageState, "hashes"> = {
    schemaVersion: "structured-page-state/v1", observationId: `obs-${randomUUID()}`, capturedAt: new Date(Date.now() - 5_000).toISOString(),
    site: { siteId, canonicalHost: domain, location: { scheme: "https", origin: `https://${domain}`, path: "/register/check-your-email", pathClass: "OTHER_SAME_ORIGIN", queryKeys: [] } },
    stage: "VERIFYING_EMAIL", page: { kind: "UNKNOWN", frameworkHints: [], dialogs: [] },
    session: { contextGeneration: 3, mode: "CREDENTIAL_BOUND", credentialPath: "EXISTING_ACCOUNT", auth: "PENDING", emailVerification: "LINK_AVAILABLE" },
    surfaces: [], controls: [], actions: [], blockers: [],
    progress: { businessCheckpoint: "EMAIL_VERIFICATION_REQUIRED", completedSemanticActions: [], failedTransitionIds: [], materialTransition: false, registrationSubmitOutcome: "VERIFICATION", placementPersistence: "NOT_STARTED" },
    evidence: [],
    ...overrides,
  };
  return parseCanonicalStructuredPageState({ ...body, hashes: computeStructuredPageStateHashes(body, null) });
}
