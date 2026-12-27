import { createHash, randomBytes, randomInt, randomUUID } from "node:crypto";
import { Prisma, PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  ACTIVATION_APPROVED, ACTIVATION_CONSUMED, activationAuthorityTx, activationMailLineageTx, activationRecipientHash, claimActivationMailWaitTx,
  claimActivationSubmitTx, consumeActivationTx, createActivationTx, revokeActivationTx,
} from "./account-activation-authorization";
import { createReauthorizationTx } from "./account-recovery-reauthorization";
import { assertAccountActivationAvailableTx, assertAccountRecoveryAvailableTx } from "./platform-conveyor.service";
import { stableSerialize } from "./platform-domain";
import { acceptedEventId, PrismaPlacementFulfillmentRepository, verificationArtifactClaimEventId, verificationArtifactConsumedEventId } from "./platform-placement-fulfillment-durable";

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

suite("account activation authorization on PostgreSQL", () => {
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

  it("creates one record bound to the exact lineage and the EXPIRED-by-sweep lifecycle, writes one AuditEvent, changes nothing else", async () => {
    const l = await lineage();
    const before = await digest(l);
    const row = await create(l);
    expect(row).toMatchObject({
      credentialId: l.credential.id, siteId: l.site.id, projectId: l.project.id, originalRegistrationIntentId: l.registration.id, originalRunId: l.originalRun.id,
      reservationLifecycleId: l.lifecycle.id, reservationReceiptId: l.receipt.id, priorConveyorId: l.priorConveyor.id, priorAttemptId: l.priorAttempt.id,
      priorLoginIntentId: l.priorLogin.id, priorOutcomeCode: "account-recovery:unknown:reconciliation:login_submit:indeterminate",
      status: ACTIVATION_APPROVED, consumedAt: null, releaseSha: RELEASE, mailWaitStartedAt: null, submitAdmittedAt: null,
    });
    expect(JSON.stringify(row)).not.toContain(l.mailbox.email);
    expect(await digest(l)).toBe(before);
    expect(await prisma.auditEvent.count({ where: { entityId: row.id, action: "account_activation_authorization.created" } })).toBe(1);
  });

  it("accepts an ACTIVE lifecycle as well, and an activation-needed prior outcome", async () => {
    await expect(create(await lineage({ lifecycleStatus: "ACTIVE" }))).resolves.toMatchObject({ status: ACTIVATION_APPROVED });
    await expect(create(await lineage({ priorOutcome: "account-recovery:activation-needed" }))).resolves.toMatchObject({ status: ACTIVATION_APPROVED });
  });

  it.each([
    ["a release other than the running one", { releaseSha: OTHER_RELEASE }, "RELEASE_MISMATCH"],
    ["an expiry beyond 2 h", { expiresAt: new Date(Date.now() + 2 * 3_600_000 + 60_000).toISOString() }, "EXPIRY_OUT_OF_RANGE"],
    ["an expiry in the past", { expiresAt: new Date(Date.now() - 1000).toISOString() }, "EXPIRY_OUT_OF_RANGE"],
    ["a stale prior login id", { priorLoginIntentId: "intent-not-latest" }, "PRIOR_LOGIN_NOT_LATEST"],
    ["another lifecycle id", { reservationLifecycleId: "lifecycle-elsewhere" }, "RESERVATION_NOT_BOUND"],
  ])("refuses %s", async (_label, overrides, code) => {
    await expect(create(await lineage(), overrides)).rejects.toThrow(`ACCOUNT_ACTIVATION_AUTHORIZATION_REFUSED:${code}`);
  });

  it.each([
    ["a confirmed prior outcome", { priorOutcome: "account-recovery:confirmed" }, "PRIOR_OUTCOME_NOT_ELIGIBLE"],
    ["a rejected prior outcome", { priorOutcome: "account-recovery:rejected" }, "PRIOR_OUTCOME_NOT_ELIGIBLE"],
    ["a CANCELLED lifecycle", { lifecycleStatus: "CANCELLED" }, "RESERVATION_USED"],
    ["a RESERVING lifecycle", { lifecycleStatus: "RESERVING" }, "RESERVATION_USED"],
  ])("refuses %s", async (_label, options, code) => {
    await expect(create(await lineage(options))).rejects.toThrow(`ACCOUNT_ACTIVATION_AUTHORIZATION_REFUSED:${code}`);
  });

  it.each([
    ["a changed mailbox address", async (l: Lineage) => prisma.emailAccount.update({ where: { id: l.mailbox.id }, data: { email: `changed-${l.s}@example.test` } }), "RECIPIENT_CHANGED"],
    ["a disabled mailbox", async (l: Lineage) => prisma.emailAccount.update({ where: { id: l.mailbox.id }, data: { status: "disabled" } }), "MAILBOX_UNAVAILABLE"],
    ["a confirmed credential", async (l: Lineage) => prisma.siteAccountCredential.update({ where: { id: l.credential.id }, data: { status: "confirmed", confirmedAt: now() } }), "CREDENTIAL_CHANGED"],
    ["a non-canonical registration settlement", async (l: Lineage) => prisma.placementMutationIntent.update({ where: { id: l.registration.id }, data: { settlementReceiptRef: "reconcile:other" } }), "REGISTRATION_NOT_CANONICAL"],
    ["a lease bound to another owner", async (l: Lineage) => prisma.registrationMailboxLease.update({ where: { id: l.lease.id }, data: { ownerIdentity: `other-${l.s}` } }), "LEASE_BINDING_INVALID"],
    ["an ACTIVE reservation of another site on the same mailbox", async (l: Lineage) => {
      const other = await prisma.registrationMailReservationReceipt.create({ data: { ...await receiptCopy(l), domain: "other.example.test", siteId: l.site.id, executionOperationHash: sha(`other-${l.s}`), reservationHash: sha(`r-${l.s}`) } });
      await prisma.registrationMailReservationLifecycle.create({ data: { receiptId: other.id, executionOperationHash: other.executionOperationHash, status: "ACTIVE", expiresAt: new Date(Date.now() + 600_000) } });
    }, "MAILBOX_IN_USE"],
    ["an active registration lease on the same mailbox", async (l: Lineage) => prisma.registrationMailboxLease.create({ data: {
      ownerIdentity: `other-owner-${l.s}`, domain: "other.example.test", siteId: l.site.id, registrationPlanHash: "p", emailAccountId: l.mailbox.id, status: "active", expiresAt: new Date(Date.now() + 600_000),
    } }), "MAILBOX_IN_USE"],
    ["a released lease on the same mailbox created after the submit", async (l: Lineage) => prisma.registrationMailboxLease.create({ data: {
      ownerIdentity: `later-owner-${l.s}`, domain: "other.example.test", siteId: l.site.id, registrationPlanHash: "p", emailAccountId: l.mailbox.id, status: "released",
      expiresAt: new Date(Date.now() - 600_000), releasedAt: new Date(Date.now() - 600_000), releaseReason: "pre_submit_failure",
    } }), "MAILBOX_REASSIGNED"],
    ["a cancelled reservation of another site on the same mailbox created after the submit", async (l: Lineage) => {
      const other = await prisma.registrationMailReservationReceipt.create({ data: { ...await receiptCopy(l), domain: "other.example.test", executionOperationHash: sha(`later-${l.s}`), reservationHash: sha(`lr-${l.s}`) } });
      await prisma.registrationMailReservationLifecycle.create({ data: { receiptId: other.id, executionOperationHash: other.executionOperationHash, status: "CANCELLED", cancelledAt: now(), expiresAt: now() } });
    }, "MAILBOX_REASSIGNED"],
    ["a credential without its owner identity (the authority plan hash is also absent)", async (l: Lineage) => prisma.siteAccountCredential.update({ where: { id: l.credential.id }, data: { registrationOwnerIdentity: null } }), "LINEAGE_INCOMPLETE"],
    ["a credential without its binding hash", async (l: Lineage) => prisma.siteAccountCredential.update({ where: { id: l.credential.id }, data: { registrationBindingHash: null } }), "LINEAGE_INCOMPLETE"],
    ["a second lifecycle on the same lineage", async (l: Lineage) => {
      const twin = await prisma.registrationMailReservationReceipt.create({ data: { ...await receiptCopy(l), executionOperationHash: sha(`twin-${l.s}`), reservationHash: sha(`t-${l.s}`) } });
      await prisma.registrationMailReservationLifecycle.create({ data: { receiptId: twin.id, executionOperationHash: twin.executionOperationHash, status: "CANCELLED", cancelledAt: now(), expiresAt: now() } });
    }, "RESERVATION_NOT_UNIQUE"],
  ])("refuses %s", async (_label, mutate, code) => {
    const l = await lineage();
    await mutate(l);
    await expect(create(l)).rejects.toThrow(`ACCOUNT_ACTIVATION_AUTHORIZATION_REFUSED:${code}`);
  });
  async function receiptCopy(l: Lineage) {
    const { id: _id, createdAt: _c, reservationHash: _h, ...rest } = await prisma.registrationMailReservationReceipt.findUniqueOrThrow({ where: { id: l.receipt.id } });
    return { ...rest, allowedHosts: rest.allowedHosts as Prisma.InputJsonValue };
  }

  it.each([
    ["a consumed lifecycle", { lifecycleStatus: "CONSUMED", lifecycleExtra: { consumedAt: new Date(), expiredAt: null } }, "RESERVATION_USED"],
    ["an EXPIRED lifecycle that also carries consumedAt", { lifecycleExtra: { consumedAt: new Date() } }, "RESERVATION_USED"],
    ["an EXPIRED lifecycle that also carries cancelledAt", { lifecycleExtra: { cancelledAt: new Date() } }, "RESERVATION_USED"],
    ["an EXPIRED status without expiredAt", { lifecycleExtra: { expiredAt: null } }, "RESERVATION_USED"],
    ["an EXPIRED status whose expiry has not elapsed", { lifecycleExtra: { expiresAt: new Date(Date.now() + 600_000), expiredAt: new Date(Date.now() + 600_000) } }, "RESERVATION_EXPIRY_INVALID"],
    ["an EXPIRED status swept before its expiry", { lifecycleExtra: { expiredAt: new Date(Date.now() - 5 * 86_400_000) } }, "RESERVATION_EXPIRY_INVALID"],
    ["a receipt whose hash does not cover its fields", { tamperReceipt: true }, "RESERVATION_RECEIPT_INVALID"],
  ])("refuses %s", async (_label, options, code) => {
    await expect(create(await lineage(options))).rejects.toThrow(`ACCOUNT_ACTIVATION_AUTHORIZATION_REFUSED:${code}`);
  });

  it("refuses a second pending record and a request key already used by a reauthorization", async () => {
    const l = await lineage();
    await create(l);
    await expect(create(l, { requestKey: `second-${l.s}` })).rejects.toThrow("ACCOUNT_ACTIVATION_AUTHORIZATION_REFUSED:APPROVAL_ALREADY_PENDING");
    const m = await lineage();
    await prisma.$transaction((tx) => createReauthorizationTx(tx, {
      credentialId: m.credential.id, siteId: m.site.id, priorLoginIntentId: m.priorLogin.id, requestKey: `shared-${m.s}`, releaseSha: RELEASE,
      ownerDecisionRef: "fixture", reason: "fixture", expiresAt: new Date(Date.now() + 3_600_000).toISOString(), projectId: m.project.id,
      approvedByUserId: m.user.id, originalRegistrationIntentId: m.registration.id, originalRunId: m.originalRun.id, runningReleaseSha: RELEASE, now: now(),
    }));
    await expect(create(m, { requestKey: `shared-${m.s}` })).rejects.toThrow("ACCOUNT_ACTIVATION_AUTHORIZATION_REFUSED:REQUEST_KEY_ALREADY_USED");
  });

  it("admits exactly one conveyor; a second admission with the same key is refused; the record is CONSUMED with an audit row", async () => {
    const l = await lineage();
    const row = await create(l);
    const first = await admit(l, row.requestKey);
    await expect(admit(l, row.requestKey)).rejects.toThrow(/ACCOUNT_ACTIVATION_AUTHORIZATION_REQUIRED|ACCOUNT_RECOVERY_IN_PROGRESS|ACCOUNT_RECOVERY_SITE_ATTEMPT_CONFLICT/u);
    const stored = await prisma.accountActivationAuthorization.findUniqueOrThrow({ where: { id: row.id } });
    expect(stored).toMatchObject({ status: ACTIVATION_CONSUMED, consumedByConveyorId: first.conveyorId });
    expect(await prisma.auditEvent.count({ where: { entityId: row.id, action: "account_activation_authorization.consumed" } })).toBe(1);
  });

  it("two concurrent admissions with one record consume it once", async () => {
    const l = await lineage();
    const row = await create(l);
    const results = await Promise.allSettled([admit(l, row.requestKey), admit(l, row.requestKey)]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(await prisma.placementConveyor.count({ where: { policy: { path: ["accountRecoveryRequestKey"], equals: row.requestKey } } })).toBe(1);
  });

  it.each([
    ["another release", { releaseSha: OTHER_RELEASE }],
    ["after expiry", { now: new Date(Date.now() + 3 * 3_600_000) }],
  ])("does not admit with %s", async (_label, overrides) => {
    const l = await lineage();
    const row = await create(l);
    await expect(admit(l, row.requestKey, overrides)).rejects.toThrow("ACCOUNT_ACTIVATION_AUTHORIZATION_REQUIRED");
  });

  it("keeps the two record kinds apart: an RA path never admits ACTIVATION_ONLY, and an activation never admits ACCOUNT_ONLY", async () => {
    const l = await lineage();
    await create(l);
    await expect(prisma.$transaction((tx) => assertAccountRecoveryAvailableTx(tx, marker(l), l.site.id, { requestKey: `activation-key-${l.s}`, projectId: l.project.id, releaseSha: RELEASE, now: now() })))
      .rejects.toThrow("ACCOUNT_RECOVERY_MODE_INVALID");
    await expect(prisma.$transaction((tx) => assertAccountActivationAvailableTx(tx, { credentialId: l.credential.id, mode: "ACCOUNT_ONLY" }, l.site.id, l.domain, { requestKey: `activation-key-${l.s}`, projectId: l.project.id, releaseSha: RELEASE, now: now() })))
      .rejects.toThrow("ACCOUNT_ACTIVATION_MODE_INVALID");
  });

  it("authority holds for the consuming conveyor only and fails on revocation, expiry, a competing reservation or a changed credential", async () => {
    const l = await lineage();
    const row = await create(l);
    const admitted = await admit(l, row.requestKey);
    await expect(authority(l, admitted.conveyorId)).resolves.toMatchObject({ row: { id: row.id }, lineage: { lifecycle: { id: l.lifecycle.id } } });
    const stranger = await l.conveyorAt(`stranger-${l.s}`, { accountRecovery: marker(l), accountActivationAuthorization: { id: row.id, releaseSha: RELEASE } }, null, "RUNNING");
    await expect(authority(l, stranger.id)).rejects.toThrow("EMAIL_VERIFICATION_ACTIVATION_AUTHORITY_INVALID");
    await prisma.registrationMailboxLease.create({ data: { ownerIdentity: `race-${l.s}`, domain: "other.example.test", siteId: l.site.id, registrationPlanHash: "p", emailAccountId: l.mailbox.id, status: "active", expiresAt: new Date(Date.now() + 600_000) } });
    await expect(authority(l, admitted.conveyorId)).rejects.toThrow("EMAIL_VERIFICATION_ACTIVATION_MAILBOX_CONFLICT");
    await prisma.registrationMailboxLease.updateMany({ where: { ownerIdentity: `race-${l.s}` }, data: { status: "released" } });
    await prisma.siteAccountCredential.update({ where: { id: l.credential.id }, data: { status: "confirmed", confirmedAt: now() } });
    await expect(authority(l, admitted.conveyorId)).rejects.toThrow("EMAIL_VERIFICATION_ACTIVATION_RESERVATION_INVALID");
    await prisma.siteAccountCredential.update({ where: { id: l.credential.id }, data: { status: "submitted", confirmedAt: null } });
    await prisma.accountActivationAuthorization.update({ where: { id: row.id }, data: { expiresAt: new Date(Date.now() - 1000) } });
    await expect(authority(l, admitted.conveyorId)).rejects.toThrow(/EMAIL_VERIFICATION_ACTIVATION_(WINDOW_ENDED|AUTHORITY_INVALID)/u);
  });

  it("claims the mail wait once, even concurrently, and the submit once and only after the wait", async () => {
    const l = await lineage();
    const row = await create(l);
    await admit(l, row.requestKey);
    await expect(prisma.$transaction((tx) => claimActivationSubmitTx(tx, row.id, `intent-${l.s}-before-wait`, now()))).rejects.toThrow("EMAIL_VERIFICATION_ACTIVATION_SUBMIT_ALREADY_USED");
    const waits = await Promise.allSettled([1, 2, 3].map((i) => prisma.$transaction((tx) => claimActivationMailWaitTx(tx, row.id, `work-${l.s}-${i}`, now()))));
    expect(waits.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    await expect(prisma.$transaction((tx) => claimActivationMailWaitTx(tx, row.id, `work-${l.s}-again`, now()))).rejects.toThrow("EMAIL_VERIFICATION_ACTIVATION_WAIT_ALREADY_USED");
    const submits = await Promise.allSettled([1, 2].map((i) => prisma.$transaction((tx) => claimActivationSubmitTx(tx, row.id, `intent-${l.s}-${i}`, now()))));
    expect(submits.filter((result) => result.status === "fulfilled")).toHaveLength(1);
  });

  it("revokes a record until its submit is admitted: before admission, and after it (authority then refuses every step)", async () => {
    const l = await lineage();
    const row = await create(l);
    await expect(prisma.$transaction((tx) => revokeActivationTx(tx, { id: row.id, projectId: l.project.id, revokedByUserId: l.user.id, reason: "fixture", now: now() })))
      .resolves.toMatchObject({ status: "REVOKED" });
    await expect(admit(l, row.requestKey)).rejects.toThrow("ACCOUNT_ACTIVATION_AUTHORIZATION_REQUIRED");
    const m = await lineage();
    const admittedRow = await create(m);
    const admitted = await admit(m, admittedRow.requestKey);
    await prisma.$transaction((tx) => claimActivationMailWaitTx(tx, admittedRow.id, `work-${m.s}`, now()));
    await expect(prisma.$transaction((tx) => revokeActivationTx(tx, { id: admittedRow.id, projectId: m.project.id, revokedByUserId: m.user.id, reason: "owner withdrew", now: now() })))
      .resolves.toMatchObject({ status: "REVOKED", consumedByConveyorId: admitted.conveyorId });
    await expect(authority(m, admitted.conveyorId)).rejects.toThrow("EMAIL_VERIFICATION_ACTIVATION_AUTHORITY_INVALID");
    await expect(prisma.$transaction((tx) => claimActivationSubmitTx(tx, admittedRow.id, `intent-${m.s}`, now()))).rejects.toThrow("EMAIL_VERIFICATION_ACTIVATION_SUBMIT_ALREADY_USED");
    expect(await prisma.auditEvent.count({ where: { entityId: admittedRow.id, action: "account_activation_authorization.revoked" } })).toBe(1);
    const n = await lineage();
    const used = await create(n);
    await admit(n, used.requestKey);
    await prisma.$transaction((tx) => claimActivationMailWaitTx(tx, used.id, `work-${n.s}`, now()));
    await prisma.$transaction((tx) => claimActivationSubmitTx(tx, used.id, `intent-${n.s}`, now()));
    await expect(prisma.$transaction((tx) => revokeActivationTx(tx, { id: used.id, projectId: n.project.id, revokedByUserId: n.user.id, reason: "too late", now: now() })))
      .rejects.toThrow("ACCOUNT_ACTIVATION_AUTHORIZATION_NOT_REVOCABLE");
  });

  it("one key, one record of one kind: an RA record never takes an activation key, and an activation key an RA record holds admits nothing", async () => {
    const l = await lineage();
    const row = await create(l);
    await expect(prisma.$transaction((tx) => createReauthorizationTx(tx, {
      credentialId: l.credential.id, siteId: l.site.id, priorLoginIntentId: l.priorLogin.id, requestKey: row.requestKey, releaseSha: RELEASE,
      ownerDecisionRef: "fixture", reason: "fixture", expiresAt: new Date(Date.now() + 3_600_000).toISOString(), projectId: l.project.id,
      approvedByUserId: l.user.id, originalRegistrationIntentId: l.registration.id, originalRunId: l.originalRun.id, runningReleaseSha: RELEASE, now: now(),
    }))).rejects.toThrow("ACCOUNT_RECOVERY_REAUTHORIZATION_REFUSED:REQUEST_KEY_ALREADY_USED");
  });

  it("after a dispatched activation (no LOGIN_SUBMIT) a reauthorization is still admissible, and a second activation is refused", async () => {
    const l = await lineage();
    const row = await create(l);
    const admitted = await admit(l, row.requestKey);
    await prisma.placementConveyorAttempt.update({ where: { id: admitted.attemptId }, data: { status: "TERMINAL", stage: "TERMINAL", outcome: "POLICY_BLOCKED", blockerCode: "account-activation:dispatched:unproven" } });
    await prisma.placementConveyor.update({ where: { id: admitted.conveyorId }, data: { status: "COMPLETED" } });
    await l.intentAt(admitted.runId, admitted.attemptId, "EMAIL_VERIFICATION_SUBMIT", "SETTLED", now(), { reconciliationCode: "INDETERMINATE" });
    await prisma.accountActivationAuthorization.update({ where: { id: row.id }, data: { mailWaitWorkRef: `work-${l.s}`, mailWaitStartedAt: now(), submitMutationIntentId: `intent-${l.s}`, submitAdmittedAt: now() } });
    const reauthorization = await prisma.$transaction((tx) => createReauthorizationTx(tx, {
      credentialId: l.credential.id, siteId: l.site.id, priorLoginIntentId: l.priorLogin.id, requestKey: `reauth-after-${l.s}`, releaseSha: RELEASE,
      ownerDecisionRef: "fixture", reason: "fixture", expiresAt: new Date(Date.now() + 3_600_000).toISOString(), projectId: l.project.id,
      approvedByUserId: l.user.id, originalRegistrationIntentId: l.registration.id, originalRunId: l.originalRun.id, runningReleaseSha: RELEASE, now: now(),
    }));
    expect(reauthorization).toMatchObject({ priorLoginIntentId: l.priorLogin.id, status: "APPROVED_NOT_STARTED" });
    await expect(prisma.$transaction((tx) => assertAccountRecoveryAvailableTx(tx, { credentialId: l.credential.id, mode: "ACCOUNT_ONLY" }, l.site.id, { requestKey: `reauth-after-${l.s}`, projectId: l.project.id, releaseSha: RELEASE, now: now() })))
      .resolves.toMatchObject({ id: reauthorization.id });
    await expect(create(l, { requestKey: `activation-again-${l.s}` })).rejects.toThrow("ACCOUNT_ACTIVATION_AUTHORIZATION_REFUSED:ACTIVATION_ALREADY_DISPATCHED");
  });

  it("a login recovery and an activation of the same credential admitted at the same moment: exactly one conveyor (final review)", async () => {
    const l = await lineage();
    const activation = await create(l);
    // An RA record for the same credential (another kind, its own key), admitted by the RA path concurrently.
    const ra = await prisma.$transaction((tx) => createReauthorizationTx(tx, {
      credentialId: l.credential.id, siteId: l.site.id, priorLoginIntentId: l.priorLogin.id, requestKey: `race-ra-${l.s}`, releaseSha: RELEASE,
      ownerDecisionRef: "fixture", reason: "fixture", expiresAt: new Date(Date.now() + 3_600_000).toISOString(), projectId: l.project.id,
      approvedByUserId: l.user.id, originalRegistrationIntentId: l.registration.id, originalRunId: l.originalRun.id, runningReleaseSha: RELEASE, now: now(),
    }));
    const raAdmit = () => prisma.$transaction(async (tx) => {
      const row = await assertAccountRecoveryAvailableTx(tx, { credentialId: l.credential.id, mode: "ACCOUNT_ONLY" }, l.site.id, { requestKey: ra.requestKey, projectId: l.project.id, releaseSha: RELEASE, now: now() });
      const projectRun = await tx.projectRun.create({ data: { projectId: l.project.id, sequence: randomInt(100, 2_000_000_000), status: "running", executionOwner: "vnext" } });
      // Hold the transaction open across the other admission's lock wait.
      await new Promise((resolve) => setTimeout(resolve, 300));
      const conveyor = await tx.placementConveyor.create({ data: {
        idempotencyKey: `race-ra-${randomUUID()}`, intakeBatchId: (await tx.siteIntakeBatch.create({ data: { targetUrl: l.target.url, requestedTests: 1 } })).id, targetLinkId: l.target.id,
        inputDomains: [l.site.domain], status: "ADMISSION_PENDING", projectRunId: projectRun.id, projectRunSlot: 0,
        policy: { schemaVersion: "placement-conveyor-policy-v1", accountRecovery: { credentialId: l.credential.id, mode: "ACCOUNT_ONLY" }, accountRecoveryRequestKey: ra.requestKey },
      } });
      await tx.placementConveyorAttempt.create({ data: { conveyorId: conveyor.id, siteId: l.site.id, domain: l.site.domain, inputIndex: 0, attemptNumber: 1, route: "UNKNOWN", stage: "QUEUED", status: "PENDING" } });
      return { kind: "ra", row };
    }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted, timeout: 30_000 });
    const results = await Promise.allSettled([raAdmit(), new Promise((resolve) => setTimeout(resolve, 50)).then(() => admit(l, activation.requestKey))]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(await prisma.placementConveyor.count({ where: { policy: { path: ["accountRecovery", "credentialId"], equals: l.credential.id }, status: "ADMISSION_PENDING" } })).toBe(1);
  });

  it("refuses a registration lease that is still active (its registration holds the mailbox)", async () => {
    const l = await lineage();
    await prisma.registrationMailboxLease.update({ where: { id: l.lease.id }, data: { status: "active", releasedAt: null, releaseReason: null } });
    await expect(create(l)).rejects.toThrow("ACCOUNT_ACTIVATION_AUTHORIZATION_REFUSED:LEASE_STILL_ACTIVE");
  });

  it("one key across credentials: a reauthorization of another credential never takes a key an activation record holds, and an RA record carrying it admits nothing", async () => {
    const l = await lineage();
    const m = await lineage();
    const row = await create(l);
    await expect(prisma.$transaction((tx) => createReauthorizationTx(tx, {
      credentialId: m.credential.id, siteId: m.site.id, priorLoginIntentId: m.priorLogin.id, requestKey: row.requestKey, releaseSha: RELEASE,
      ownerDecisionRef: "fixture", reason: "fixture", expiresAt: new Date(Date.now() + 3_600_000).toISOString(), projectId: m.project.id,
      approvedByUserId: m.user.id, originalRegistrationIntentId: m.registration.id, originalRunId: m.originalRun.id, runningReleaseSha: RELEASE, now: now(),
    }))).rejects.toThrow("ACCOUNT_RECOVERY_REAUTHORIZATION_REFUSED:REQUEST_KEY_ALREADY_USED");
  });

  // codex seq 441: the dispatch marker (claimVerificationArtifact) must re-check the activation's authority inside the
  // transaction that writes it. A deterministic barrier runs AFTER the earlier precheck (verificationResourceContext)
  // and BEFORE the marker transaction; whatever it changes must refuse the marker.
  describe("the dispatch marker re-checks the activation authority in its own transaction", () => {
    async function dispatchFixture() {
      const l = await lineage();
      const row = await create(l);
      const admitted = await admit(l, row.requestKey);
      const workerId = `worker-${l.s}`;
      const workRef = `work_${randomBytes(12).toString("hex")}`;
      const fulfillmentRef = `fulfillment:${randomBytes(12).toString("hex")}`;
      const artifactId = randomBytes(12).toString("hex");
      const now = new Date();
      await prisma.placementConveyor.update({ where: { id: admitted.conveyorId }, data: { status: "RUNNING" } });
      await prisma.placementConveyorAttempt.update({ where: { id: admitted.attemptId }, data: {
        status: "RUNNING", stage: "FULFILLMENT", leaseOwner: "lease-owner", leaseGeneration: 1, leaseExpiresAt: new Date(now.getTime() + 3 * 3_600_000),
      } });
      await prisma.accountActivationAuthorization.update({ where: { id: row.id }, data: { mailWaitWorkRef: workRef, mailWaitStartedAt: now } });
      const intent = await l.intentAt(admitted.runId, admitted.attemptId, "EMAIL_VERIFICATION_SUBMIT", "PREPARED", null, { fulfillmentRef });
      const marker = { credentialId: l.credential.id, mode: "ACTIVATION_ONLY", reservationLifecycleId: l.lifecycle.id };
      const page = { site: { siteId: l.site.id, canonicalHost: l.domain, location: { path: "/welcome" } }, session: { contextGeneration: 1 } };
      const events = [
        [acceptedEventId(fulfillmentRef as never), "FULFILLMENT_ACCEPTED", { schemaVersion: "placement-fulfillment-durable/v1", intent: { domain: l.domain, siteId: l.site.id, canonicalOrigin: `https://${l.domain}` }, state: {} }],
        [workRef, "FULFILLMENT_WORK_REQUESTED", { schemaVersion: "fulfillment-work/v1", work: { ref: workRef, kind: "VERIFY_EMAIL", state: "QUEUED", inputHash: `sha256:${"0".repeat(64)}`, generation: 1, policyVersion: "placement-conveyor-policy-v1", fulfillmentRef, deliveryAttempts: 0 } }],
        [`state_${l.s}`, "FULFILLMENT_STATE", { schemaVersion: "placement-fulfillment-state/v1", fulfillmentRef, state: { accountRecovery: marker, accountState: "VERIFICATION_REQUIRED", mailboxLeaseRef: l.lifecycle.id, credentialRef: l.credential.id, latestPageState: page } }],
        [`claim_${l.s}`, "FULFILLMENT_WORK_CLAIMED", { schemaVersion: "fulfillment-work-claim/v1", workRef, workerId, generation: 1, claimAttempt: 1, claimedAt: now.toISOString(), claimExpiresAt: new Date(now.getTime() + 3 * 3_600_000).toISOString(), leaseOwner: "lease-owner", leaseGeneration: 1 }],
        [verificationArtifactClaimEventId(artifactId), "FULFILLMENT_VERIFICATION_ARTIFACT_CLAIMED", { schemaVersion: "fulfillment-verification-artifact-claim/v1", artifactId, runId: admitted.runId, fulfillmentRef, workRef, mutationIntentRef: intent.id, reservationLifecycleId: l.lifecycle.id, kind: "URL", shape: "MAGIC_LINK" }],
      ] as const;
      for (const [index, [id, eventType, payload]] of events.entries()) {
        await prisma.platformRunEvent.create({ data: { id, runId: admitted.runId, sequence: index + 1, toStatus: "DISCOVERED", stage: "fixture", eventType, payload: payload as Prisma.InputJsonValue, writerId: "fixture", sourceLane: "VNEXT" } });
      }
      await prisma.platformRun.update({ where: { id: admitted.runId }, data: { version: events.length } });
      // The repository's clock is controllable: a barrier can move it, and the marker's re-check must read it afresh.
      const clock = { now: new Date() };
      const repository = new PrismaPlacementFulfillmentRepository(prisma as never, {} as never, {} as never, () => clock.now, { get: () => undefined } as never);
      // The barrier: the original precheck runs, then `between` changes the world, then the marker transaction runs.
      const withBarrier = (between: () => Promise<unknown>) => {
        const precheck = repository.verificationResourceContext.bind(repository);
        repository.verificationResourceContext = (async (...args: Parameters<typeof precheck>) => { const context = await precheck(...args); await between(); return context; }) as typeof precheck;
      };
      const markerCount = () => prisma.platformRunEvent.count({ where: { id: verificationArtifactConsumedEventId(workRef, artifactId) } });
      return { l, row, admitted, repository, clock, withBarrier, markerCount, consume: () => repository.claimVerificationArtifact(workRef, workerId, artifactId) };
    }

    it("positive control: with nothing changed the marker is written once", async () => {
      const f = await dispatchFixture();
      f.withBarrier(async () => undefined);
      await expect(f.consume()).resolves.toMatchObject({ claimed: true });
      expect(await f.markerCount()).toBe(1);
    });

    it.each([
      // The record is untouched (its hash still holds): only the clock passes its expiry, after the precheck ran.
      ["the fresh authority expires (the clock passes the record's expiry)", async (f: Awaited<ReturnType<typeof dispatchFixture>>) => { f.clock.now = new Date(new Date(f.row.expiresAt).getTime() + 1000); }, /EMAIL_VERIFICATION_ACTIVATION_WINDOW_ENDED/u],
      ["the record is revoked", async (f: Awaited<ReturnType<typeof dispatchFixture>>) => prisma.accountActivationAuthorization.update({ where: { id: f.row.id }, data: { status: "REVOKED", revokedAt: new Date() } }), /^EMAIL_VERIFICATION_ACTIVATION_AUTHORITY_INVALID$/u],
      ["the mailbox recipient changes", async (f: Awaited<ReturnType<typeof dispatchFixture>>) => prisma.emailAccount.update({ where: { id: f.l.mailbox.id }, data: { email: `changed-${f.l.s}@example.test` } }), /^EMAIL_VERIFICATION_ACTIVATION_RESERVATION_INVALID$/u],
      ["a later reservation appears on the mailbox", async (f: Awaited<ReturnType<typeof dispatchFixture>>) => {
        const other = await prisma.registrationMailReservationReceipt.create({ data: { ...await receiptCopy(f.l), domain: "other.example.test", executionOperationHash: sha(`barrier-${f.l.s}`), reservationHash: sha(`b-${f.l.s}`) } });
        await prisma.registrationMailReservationLifecycle.create({ data: { receiptId: other.id, executionOperationHash: other.executionOperationHash, status: "CANCELLED", cancelledAt: new Date(), expiresAt: new Date() } });
      }, /^EMAIL_VERIFICATION_ACTIVATION_RESERVATION_INVALID$/u],
      ["an active lease appears on the mailbox", async (f: Awaited<ReturnType<typeof dispatchFixture>>) => prisma.registrationMailboxLease.create({ data: {
        ownerIdentity: `barrier-${f.l.s}`, domain: "other.example.test", siteId: f.l.site.id, registrationPlanHash: "p", emailAccountId: f.l.mailbox.id, status: "active", expiresAt: new Date(Date.now() + 600_000),
      } }), /^EMAIL_VERIFICATION_ACTIVATION_MAILBOX_CONFLICT$/u],
      ["the latest used login changes", async (f: Awaited<ReturnType<typeof dispatchFixture>>) => {
        const run = await f.l.runAt(`newer-login-${f.l.s}`);
        const projectRun = await prisma.projectRun.create({ data: { projectId: f.l.project.id, sequence: randomInt(100, 2_000_000_000), status: "completed", executionOwner: "vnext" } });
        const conveyor = await f.l.conveyorAt(`newer-login-${f.l.s}`, { accountRecovery: { credentialId: f.l.credential.id, mode: "ACCOUNT_ONLY" } }, projectRun.id, "COMPLETED");
        const attempt = await f.l.attemptAt(conveyor.id, run.id, "TERMINAL", "account-recovery:unknown:x");
        await f.l.intentAt(run.id, attempt.id, "LOGIN_SUBMIT", "SETTLED", new Date(), { reconciliationCode: "INDETERMINATE" });
      }, /^EMAIL_VERIFICATION_ACTIVATION_AUTHORITY_INVALID$/u],
    ])("refuses the marker when %s between the precheck and the marker", async (_label, change, code) => {
      const f = await dispatchFixture();
      f.withBarrier(() => change(f));
      await expect(f.consume()).rejects.toThrow(code);
      expect(await f.markerCount()).toBe(0);
    });

    it("refuses the marker when the precheck's mode disagrees with the run's marker (the isolation level follows the precheck)", async () => {
      const f = await dispatchFixture();
      f.repository.verificationResourceContext = (async () => ({})) as never;
      await expect(f.consume()).rejects.toThrow(/^EMAIL_VERIFICATION_ACTIVATION_AUTHORITY_INVALID$/u);
      expect(await f.markerCount()).toBe(0);
    });
  });

  it("the lineage helper never selects a value: only ids, statuses and times leave it", async () => {
    const l = await lineage();
    const result = await prisma.$transaction((tx) => activationMailLineageTx(tx, { credentialId: l.credential.id, siteId: l.site.id, domain: l.domain, reservationLifecycleId: l.lifecycle.id, now: now() }));
    expect(result.ok).toBe(true);
    const text = JSON.stringify(result);
    expect(text).not.toContain(l.mailbox.secretRef!);
    expect(text).not.toContain(l.credential.secretRef);
  });
});
