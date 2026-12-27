import { createHash, randomBytes, randomInt, randomUUID } from "node:crypto";
import { Prisma, PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  ACTIVATION_APPROVED, activationAuthorityTx, activationRecipientHash, consumeActivationTx, createActivationTx, revokeActivationTx,
} from "./account-activation-authorization";
import { createReauthorizationTx } from "./account-recovery-reauthorization";
import { assertAccountActivationAvailableTx, assertAccountRecoveryAvailableTx } from "./platform-conveyor.service";
import { stableSerialize } from "./platform-domain";

/**
 * FALSIFIER (independent, adversarial) for the ACTIVATION_ONLY change at e7bcef4, on the disposable local PostgreSQL
 * "activationtest". Titles: "FIXED (was VIOLATION):" = a test that fails against the current code and demonstrates a contract breach;
 * "HOLDS:" = a guard that was attacked and held. The fixture is copied from account-activation-authorization.postgres.test.ts
 * (socialb shape). Only new rows with random ids are written; nothing is dropped or truncated.
 */
const databaseUrl = process.env.ACTIVATION_TEST_DATABASE_URL;
const suite = databaseUrl ? describe : describe.skip;
const RELEASE = "f".repeat(40);
const sha = (value: string) => createHash("sha256").update(value).digest("hex");

suite("FALSIFIER: account activation on PostgreSQL", () => {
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
  const reauthorize = (l: Lineage, requestKey: string) => prisma.$transaction((tx) => createReauthorizationTx(tx, {
    credentialId: l.credential.id, siteId: l.site.id, priorLoginIntentId: l.priorLogin.id, requestKey, releaseSha: RELEASE,
    ownerDecisionRef: "falsifier", reason: "falsifier", expiresAt: new Date(Date.now() + 3_600_000).toISOString(), projectId: l.project.id,
    approvedByUserId: l.user.id, originalRegistrationIntentId: l.registration.id, originalRunId: l.originalRun.id, runningReleaseSha: RELEASE, now: now(),
  }));

  // ---------------------------------------------------------------- VIOLATIONS

  it("FIXED (was VIOLATION) (contract 1 lifecycle, 3 'revocation refuses before mail or dispatch', 5.8 'revoked fresh authority between admission and wait'): an admitted, not-yet-waited record cannot be revoked", async () => {
    const l = await lineage();
    const row = await create(l);
    const admitted = await admit(l, row.requestKey);
    // Nothing has read mail or dispatched yet: the owner must still be able to withdraw the authority.
    await expect(prisma.$transaction((tx) => revokeActivationTx(tx, { id: row.id, projectId: l.project.id, revokedByUserId: l.user.id, reason: "owner withdraws", now: now() })))
      .resolves.toMatchObject({ status: "REVOKED" });
    await expect(authority(l, admitted.conveyorId)).rejects.toThrow("EMAIL_VERIFICATION_ACTIVATION_AUTHORITY_INVALID");
  });

  it("FIXED (was VIOLATION) (contract 1 'a unique requestKey', 5.10 kind isolation): a reauthorization is created with the key of a pending activation record", async () => {
    const l = await lineage();
    const row = await create(l);
    await expect(reauthorize(l, row.requestKey)).rejects.toThrow(/REQUEST_KEY_ALREADY_USED/u);
  });

  // Adapted after the fix (a00757c): createReauthorizationTx now refuses the shared key, so the RA row is inserted
  // directly (a row written by any other path) to prove admission still refuses.
  it("HOLDS (contract 1 'a unique requestKey'): an activation is not admitted by a key that an RA record also holds", async () => {
    const l = await lineage();
    const row = await create(l);
    await expect(reauthorize(l, row.requestKey)).rejects.toThrow(/REQUEST_KEY_ALREADY_USED/u);
    await prisma.accountRecoveryReauthorization.create({ data: {
      credentialId: l.credential.id, siteId: l.site.id, projectId: l.project.id, originalRegistrationIntentId: l.registration.id, originalRunId: l.originalRun.id,
      priorConveyorId: "x", priorAttemptId: "x", priorLoginIntentId: "x", priorOutcomeCode: "x", requestKey: row.requestKey, releaseSha: "f".repeat(40),
      approvedByUserId: l.user.id, ownerDecisionRef: "x", reason: "x", expiresAt: new Date(Date.now() + 600_000), authorizationHash: `sha256:${randomUUID()}`,
    } });
    await expect(admit(l, row.requestKey)).rejects.toThrow(/ACCOUNT_ACTIVATION_AUTHORIZATION_REQUIRED|REQUEST_KEY/u);
  });

  // ---------------------------------------------------------------- HOLDS

  it("HOLDS: a login recovery of ANOTHER credential on the same site is refused while the activation attempt is open (site exclusivity, in-transaction)", async () => {
    const l = await lineage();
    const row = await create(l);
    await admit(l, row.requestKey);
    const other = await prisma.siteAccountCredential.create({ data: { siteId: l.site.id, secretRef: `registration_provisioning_${randomBytes(12).toString("hex")}`, status: "submitted", sourceLane: "VNEXT" } });
    await expect(prisma.$transaction((tx) => assertAccountRecoveryAvailableTx(tx, { credentialId: other.id, mode: "ACCOUNT_ONLY" }, l.site.id, { requestKey: null, projectId: l.project.id, releaseSha: RELEASE, now: now() })))
      .rejects.toThrow(/ACCOUNT_RECOVERY_(IN_PROGRESS|SITE_ATTEMPT_CONFLICT)/u);
  });

  it("HOLDS: a newer used login after admission refuses the authority (stale latest login)", async () => {
    const l = await lineage();
    const row = await create(l);
    const admitted = await admit(l, row.requestKey);
    await prisma.placementConveyorAttempt.update({ where: { id: admitted.attemptId }, data: { status: "TERMINAL", stage: "TERMINAL", outcome: "POLICY_BLOCKED" } });
    const run = await l.runAt(`newer-${l.s}`);
    const projectRun = await prisma.projectRun.create({ data: { projectId: l.project.id, sequence: randomInt(100, 2_000_000_000), status: "completed", executionOwner: "vnext" } });
    const conveyor = await l.conveyorAt(`newer-${l.s}`, { accountRecovery: { credentialId: l.credential.id, mode: "ACCOUNT_ONLY" } }, projectRun.id, "COMPLETED");
    const attempt = await l.attemptAt(conveyor.id, run.id, "TERMINAL", "account-recovery:unknown:newer");
    await l.intentAt(run.id, attempt.id, "LOGIN_SUBMIT", "SETTLED", now(), { reconciliationCode: "INDETERMINATE" });
    await expect(authority(l, admitted.conveyorId)).rejects.toThrow("EMAIL_VERIFICATION_ACTIVATION_AUTHORITY_INVALID");
  });

  it("HOLDS: a marker naming another lifecycle than the record's is refused at admission and at the authority", async () => {
    const l = await lineage();
    const row = await create(l);
    const wrong = { credentialId: l.credential.id, mode: "ACTIVATION_ONLY" as const, reservationLifecycleId: `other-${l.lifecycle.id}` };
    await expect(prisma.$transaction((tx) => assertAccountActivationAvailableTx(tx, wrong, l.site.id, l.domain, { requestKey: row.requestKey, projectId: l.project.id, releaseSha: RELEASE, now: now() })))
      .rejects.toThrow("ACCOUNT_ACTIVATION_AUTHORIZATION_REQUIRED");
    const admitted = await admit(l, row.requestKey);
    await expect(prisma.$transaction(async (tx) => {
      const conveyor = await tx.placementConveyor.findUniqueOrThrow({ where: { id: admitted.conveyorId } });
      return activationAuthorityTx(tx, { conveyorId: admitted.conveyorId, policy: conveyor.policy, credentialId: l.credential.id, siteId: l.site.id, domain: l.domain, reservationLifecycleId: wrong.reservationLifecycleId, now: now() });
    })).rejects.toThrow("EMAIL_VERIFICATION_ACTIVATION_AUTHORITY_INVALID");
  });

  it("HOLDS: a record of another project is not admitted for this project; a wrong domain is not admitted", async () => {
    const l = await lineage();
    const row = await create(l);
    const otherProject = await prisma.project.create({ data: { number: `falsifier-${l.s}`, targetUrl: "https://target.example.test", requiredLinks: 1 } });
    await expect(prisma.$transaction((tx) => assertAccountActivationAvailableTx(tx, marker(l), l.site.id, l.domain, { requestKey: row.requestKey, projectId: otherProject.id, releaseSha: RELEASE, now: now() })))
      .rejects.toThrow("ACCOUNT_ACTIVATION_AUTHORIZATION_REQUIRED");
    await expect(prisma.$transaction((tx) => assertAccountActivationAvailableTx(tx, marker(l), l.site.id, `evil.${l.domain}`, { requestKey: row.requestKey, projectId: l.project.id, releaseSha: RELEASE, now: now() })))
      .rejects.toThrow("ACCOUNT_ACTIVATION_AUTHORIZATION_REQUIRED");
  });

  it("HOLDS: a record edited in place after creation (hash broken) is not admitted", async () => {
    const l = await lineage();
    const row = await create(l);
    await prisma.accountActivationAuthorization.update({ where: { id: row.id }, data: { expiresAt: new Date(Date.now() + 90 * 60_000) } });
    await expect(admit(l, row.requestKey)).rejects.toThrow("ACCOUNT_ACTIVATION_AUTHORIZATION_REQUIRED");
  });

  it("HOLDS: two concurrent creations for one credential yield one record", async () => {
    const l = await lineage();
    const results = await Promise.allSettled([create(l, { requestKey: `race-a-${l.s}` }), create(l, { requestKey: `race-b-${l.s}` })]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(await prisma.accountActivationAuthorization.count({ where: { credentialId: l.credential.id, status: ACTIVATION_APPROVED } })).toBe(1);
  });

  it("HOLDS: a new ACTIVE reservation on the mailbox for ANOTHER site after admission refuses the authority (mailbox conflict)", async () => {
    const l = await lineage();
    const row = await create(l);
    const admitted = await admit(l, row.requestKey);
    const { id: _id, createdAt: _c, reservationHash: _h, ...rest } = await prisma.registrationMailReservationReceipt.findUniqueOrThrow({ where: { id: l.receipt.id } });
    const other = await prisma.registrationMailReservationReceipt.create({ data: { ...rest, allowedHosts: rest.allowedHosts as Prisma.InputJsonValue, domain: "other.example.test", executionOperationHash: sha(`late-${l.s}`), reservationHash: sha(`late-r-${l.s}`) } });
    await prisma.registrationMailReservationLifecycle.create({ data: { receiptId: other.id, executionOperationHash: other.executionOperationHash, status: "ACTIVE", expiresAt: new Date(Date.now() + 600_000) } });
    await expect(authority(l, admitted.conveyorId)).rejects.toThrow(/EMAIL_VERIFICATION_ACTIVATION_(MAILBOX_CONFLICT|RESERVATION_INVALID)/u);
  });

  it("HOLDS: consumption is refused for an expired record even if the match ran earlier (guarded consume)", async () => {
    const l = await lineage();
    const row = await create(l);
    const later = new Date(Date.now() + 3 * 3_600_000);
    await expect(prisma.$transaction((tx) => consumeActivationTx(tx, { id: row.id, credentialId: row.credentialId, requestKey: row.requestKey, reservationLifecycleId: row.reservationLifecycleId }, `conveyor-${randomUUID()}`, l.user.id, later)))
      .rejects.toThrow("ACCOUNT_ACTIVATION_AUTHORIZATION_ALREADY_USED");
  });

  it("HOLDS: the recipient hash helper is the receipt's (fixture sanity)", () => {
    expect(activationRecipientHash(" A@B.test ")).toBe(sha(stableSerialize({ schemaVersion: "registration-mail-recipient-v1", recipient: "a@b.test" })));
  });
});
