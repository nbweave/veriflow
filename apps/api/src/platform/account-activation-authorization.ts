import { createHash } from "node:crypto";
import { BadRequestException, ConflictException, NotFoundException } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { latestUsedRecoveryLogin } from "./account-recovery-reauthorization";
import { isRecoverableSubmittedBrowserCredential } from "./platform-credential-access";
import { stableSerialize } from "./platform-domain";

/**
 * Owner-approved, one-time activation of a submitted browser account's e-mail (TARGET-ACTIVATION-WORKFLOW-20261003).
 *
 * A credential whose registration crossed the submit boundary may still need its e-mail activated. One
 * AccountActivationAuthorization record admits exactly ONE recovery conveyor with marker
 * `{credentialId, mode: "ACTIVATION_ONLY", reservationLifecycleId}`. That conveyor observes, waits once for the activation
 * message on the EXACT mail reservation lifecycle the registration used, opens one MAGIC_LINK, and stops. It never logs
 * in; the credential is never written. The record binds:
 *   - the credential, its site and the project; the credential's original registration intent and run;
 *   - the exact mail reservation lifecycle, its receipt and the mailbox (the lifecycle may be ACTIVE, or EXPIRED by the
 *     sweep; never consumed or cancelled; its receipt unchanged; the mailbox not in use by any other reservation or lease);
 *   - the credential's latest used recovery login, with its conveyor, attempt and an eligible outcome;
 *   - the request key, the running release, the approver, the owner decision, the reason and an expiry of at most 2 h.
 * The record is the explicit capability for one MAGIC_LINK EMAIL_VERIFICATION_SUBMIT: it is not candidate consent and
 * admits nothing else. The mail wait and the submit admission are each claimed once on the row (unique columns).
 * Every binding is re-checked at creation, admission, mail issue, artifact claim and admission, under one transaction.
 * The activation lineage deliberately does not require registrationAuthorityPlanHash (absent on registration-provisioned
 * credentials); it requires the plan, binding and owner hashes, the lease, both receipts and the canonical original intent.
 */
export const ACTIVATION_SCHEMA_VERSION = "account-activation-authorization/v1" as const;
export const ACTIVATION_APPROVED = "APPROVED_NOT_STARTED" as const;
export const ACTIVATION_CONSUMED = "CONSUMED" as const;
export const ACTIVATION_REVOKED = "REVOKED" as const;
export const ACTIVATION_MAX_TTL_MS = 2 * 60 * 60 * 1000;
export const ACTIVATION_MODE = "ACTIVATION_ONLY" as const;
const ELIGIBLE_UNKNOWN_PREFIX = "account-recovery:unknown:";
const ELIGIBLE_ACTIVATION_NEEDED = "account-recovery:activation-needed";
const RESERVATION_SCHEMA = "registration-mail-reservation-v1";

export function activationPriorOutcomeEligible(code: string | null | undefined) {
  return typeof code === "string" && (code.startsWith(ELIGIBLE_UNKNOWN_PREFIX) || code === ELIGIBLE_ACTIVATION_NEEDED);
}

type ActivationRow = {
  id: string; credentialId: string; siteId: string; projectId: string; originalRegistrationIntentId: string; originalRunId: string;
  reservationLifecycleId: string; reservationReceiptId: string; emailAccountId: string; recipientHash: string;
  priorConveyorId: string; priorAttemptId: string; priorLoginIntentId: string; priorOutcomeCode: string; requestKey: string;
  releaseSha: string; approvedByUserId: string; ownerDecisionRef: string; reason: string; expiresAt: Date; authorizationHash: string;
  status: string; consumedAt: Date | null; consumedByConveyorId: string | null; revokedAt: Date | null;
  mailWaitWorkRef: string | null; mailWaitStartedAt: Date | null; submitMutationIntentId: string | null; submitAdmittedAt: Date | null;
};
type HashFields = "credentialId" | "siteId" | "projectId" | "originalRegistrationIntentId" | "originalRunId" | "reservationLifecycleId"
  | "reservationReceiptId" | "emailAccountId" | "recipientHash" | "priorConveyorId" | "priorAttemptId" | "priorLoginIntentId" | "priorOutcomeCode"
  | "requestKey" | "releaseSha" | "approvedByUserId" | "ownerDecisionRef" | "reason" | "expiresAt";

/** sha256 over the canonical binding, in a fixed order. Unkeyed on purpose, as the reauthorization hash: it detects a
 * record edited in place, and every binding is re-checked against current history besides. */
export function activationHash(row: Pick<ActivationRow, HashFields>) {
  const binding = [
    ACTIVATION_SCHEMA_VERSION, row.credentialId, row.siteId, row.projectId, row.originalRegistrationIntentId, row.originalRunId,
    row.reservationLifecycleId, row.reservationReceiptId, row.emailAccountId, row.recipientHash, row.priorConveyorId, row.priorAttemptId,
    row.priorLoginIntentId, row.priorOutcomeCode, row.requestKey, row.releaseSha, row.approvedByUserId, row.ownerDecisionRef,
    row.reason, row.expiresAt.toISOString(),
  ];
  return `sha256:${createHash("sha256").update(JSON.stringify(binding)).digest("hex")}`;
}

// The product's canonical forms, restated here so this module imports neither the durable repository nor the admission
// module (both import it). account-activation-authorization.test.ts pins each one to the original.
function sha256Hex(value: string) { return createHash("sha256").update(value).digest("hex"); }
export function activationDispatchReceiptRef(mutationIntentRef: string) { return `dispatch:${sha256Hex(mutationIntentRef)}`; }
export function activationReconciliationReceiptRef(mutationIntentRef: string, outcome: string) { return `reconcile:${sha256Hex(`${mutationIntentRef}:${outcome}`)}`; }
export function activationSettlementReceiptRef(mutationIntentRef: string, factKind: string) { return `settlement:${sha256Hex(`${mutationIntentRef}:${factKind}`)}`; }
export function activationRecipientHash(email: string) {
  return sha256Hex(stableSerialize({ schemaVersion: "registration-mail-recipient-v1", recipient: email.trim().toLowerCase() }));
}
export function activationReceiptHashValid(receipt: Record<string, any>) {
  const canonical = {
    schemaVersion: receipt.schemaVersion, domain: receipt.domain, manifestHash: receipt.manifestHash, authorityHash: receipt.authorityHash,
    snapshotHash: receipt.snapshotHash, registrationPlanHash: receipt.registrationPlanHash, siteId: receipt.siteId,
    mailboxBindingHash: receipt.mailboxBindingHash, emailAccountId: receipt.emailAccountId, recipientHash: receipt.recipientHash,
    executionOperationHash: receipt.executionOperationHash, purposeRevision: receipt.purposeRevision, policyRevision: receipt.policyRevision,
    freshnessAfter: receipt.freshnessAfter, allowedHosts: receipt.allowedHosts, allowedHostsHash: receipt.allowedHostsHash, expiresAt: receipt.expiresAt,
  };
  return typeof receipt.reservationHash === "string" && /^[a-f0-9]{64}$/u.test(receipt.reservationHash)
    && receipt.reservationHash === sha256Hex(stableSerialize(canonical));
}

export type ActivationMailLineage = Readonly<{
  credentialId: string; siteId: string; domain: string; emailAccountId: string; recipient: string; recipientHash: string;
  originalRegistrationIntentId: string; originalRunId: string; firstSubmittedAt: Date;
  lifecycle: Readonly<{ id: string; status: string; brokerReservationId: string; executionOperationHash: string }>;
  receipt: Readonly<{ id: string; freshnessAfter: Date; allowedHosts: string[]; executionOperationHash: string }>;
}>;
export type ActivationLineageResult = Readonly<{ ok: true; lineage: ActivationMailLineage }> | Readonly<{ ok: false; code: string }>;

/**
 * The mail lineage an activation may use, re-read in the caller's transaction, or the refusal code. It is the lineage
 * recoverSubmittedLoginMailVerificationTx checks, bound to ONE named lifecycle, with deliberate differences: the lifecycle
 * may be EXPIRED by the sweep (never consumed or cancelled; its expiry elapsed and recorded at or after it);
 * registrationAuthorityPlanHash is not required; and the mailbox is neither in use (no other ACTIVE/RESERVING lifecycle,
 * no active registration lease) nor reassigned since the submit (no lease or other reservation created after it). The
 * binding is never the mailbox's "latest" reservation; a competing one refuses. A lifecycle ACTIVE at creation and swept
 * during the run stays eligible (the same recorded history); any other change refuses.
 */
export async function activationMailLineageTx(tx: Prisma.TransactionClient, input: Readonly<{
  credentialId: string; siteId: string; domain: string; reservationLifecycleId: string; now: Date;
}>): Promise<ActivationLineageResult> {
  const refuse = (code: string) => Object.freeze({ ok: false as const, code });
  const credential = await tx.siteAccountCredential.findUnique({
    where: { id: input.credentialId },
    include: { emailAccount: { select: { id: true, email: true, status: true, secretRef: true } } },
  });
  if (!credential || credential.siteId !== input.siteId || credential.status !== "submitted" || credential.confirmedAt) return refuse("CREDENTIAL_CHANGED");
  if (credential.sourceLane !== "VNEXT" || !credential.emailAccountId || credential.emailAccount?.id !== credential.emailAccountId
    || !credential.runId || !credential.intentId || !credential.mutationIntentId || !credential.registrationPlanHash || !credential.registrationBindingHash
    || !credential.registrationOwnerIdentity || !credential.registrationLeaseId || !credential.registrationReceiptId
    || !(credential.firstSubmittedAt instanceof Date) || credential.firstSubmittedAt > input.now) return refuse("LINEAGE_INCOMPLETE");
  if (!isRecoverableSubmittedBrowserCredential(credential, true) || !credential.emailAccount?.email?.trim()) return refuse("MAILBOX_UNAVAILABLE");

  const registration = await tx.placementMutationIntent.findUnique({ where: { id: credential.mutationIntentId } });
  const canonicalIndeterminate = Boolean(registration && registration.reconciliationCode === "INDETERMINATE"
    && registration.settlementReceiptRef === activationReconciliationReceiptRef(registration.id, "INDETERMINATE"));
  const canonicalCompleted = Boolean(registration && registration.reconciliationCode === "REGISTRATION_COMPLETED"
    && registration.settlementReceiptRef === activationSettlementReceiptRef(registration.id, "REGISTRATION_COMPLETED"));
  if (!registration || registration.status !== "SETTLED" || !(canonicalIndeterminate || canonicalCompleted)
    || registration.runId !== credential.runId || registration.siteId !== input.siteId || registration.fulfillmentRef !== credential.intentId
    || registration.operation !== "REGISTRATION_SUBMIT" || registration.targetLinkId !== null || registration.sourceLane !== "VNEXT"
    || !registration.dispatchedAt || registration.dispatchReceiptRef !== activationDispatchReceiptRef(registration.id) || !registration.reconciledAt) {
    return refuse("REGISTRATION_NOT_CANONICAL");
  }

  const lease = await tx.registrationMailboxLease.findUnique({ where: { id: credential.registrationLeaseId }, include: { receipt: true } });
  // The registration's own lease must have ended by expiry: an active one means its registration still holds the mailbox.
  if (lease?.status === "active") return refuse("LEASE_STILL_ACTIVE");
  if (!lease?.receipt || lease.status !== "expired" || lease.siteId !== input.siteId || lease.domain !== input.domain
    || lease.ownerIdentity !== credential.registrationOwnerIdentity || lease.emailAccountId !== credential.emailAccountId
    || lease.registrationPlanHash !== credential.registrationPlanHash || lease.receipt.id !== credential.registrationReceiptId
    || lease.receipt.leaseId !== lease.id || lease.receipt.ownerIdentity !== lease.ownerIdentity || lease.receipt.domain !== input.domain
    || lease.receipt.siteId !== input.siteId || lease.receipt.emailAccountId !== credential.emailAccountId
    || lease.receipt.registrationPlanHash !== credential.registrationPlanHash) return refuse("LEASE_BINDING_INVALID");

  const matches = await tx.registrationMailReservationLifecycle.findMany({
    where: { receipt: {
      siteId: input.siteId, domain: input.domain, emailAccountId: credential.emailAccountId,
      registrationPlanHash: credential.registrationPlanHash, mailboxBindingHash: credential.registrationBindingHash,
    } },
    include: { receipt: true },
    orderBy: { createdAt: "desc" },
    take: 3,
  });
  if (matches.length !== 1) return refuse("RESERVATION_NOT_UNIQUE");
  const lifecycle = matches[0]!;
  const receipt = lifecycle.receipt;
  if (lifecycle.id !== input.reservationLifecycleId) return refuse("RESERVATION_NOT_BOUND");
  if (lifecycle.consumedAt || lifecycle.cancelledAt || !(lifecycle.status === "ACTIVE" || lifecycle.status === "EXPIRED" && lifecycle.expiredAt)) {
    return refuse("RESERVATION_USED");
  }
  // A swept reservation is eligible only as recorded history: its expiry elapsed and the sweep came at or after it.
  if (lifecycle.status === "EXPIRED" && (lifecycle.expiresAt > input.now || lifecycle.expiredAt! < lifecycle.expiresAt)) return refuse("RESERVATION_EXPIRY_INVALID");
  const recipient = credential.emailAccount!.email.trim().toLowerCase();
  const allowedHosts = Array.isArray(receipt?.allowedHosts) ? receipt.allowedHosts.filter((value: unknown): value is string => typeof value === "string") : [];
  if (!receipt || !lifecycle.brokerReservationId || lifecycle.receiptId !== receipt.id
    || !/^[a-f0-9]{64}$/u.test(receipt.executionOperationHash) || lifecycle.executionOperationHash !== receipt.executionOperationHash
    || receipt.schemaVersion !== RESERVATION_SCHEMA || receipt.policyRevision !== RESERVATION_SCHEMA
    || receipt.siteId !== input.siteId || receipt.domain !== input.domain || receipt.emailAccountId !== credential.emailAccountId
    || receipt.registrationPlanHash !== credential.registrationPlanHash || receipt.mailboxBindingHash !== credential.registrationBindingHash
    || allowedHosts.length !== 1 || allowedHosts[0] !== input.domain || !activationReceiptHashValid(receipt)
    || !(receipt.freshnessAfter instanceof Date) || receipt.freshnessAfter > credential.firstSubmittedAt
    || receipt.expiresAt < credential.firstSubmittedAt) return refuse("RESERVATION_RECEIPT_INVALID");
  if (receipt.recipientHash !== activationRecipientHash(recipient)) return refuse("RECIPIENT_CHANGED");

  // The mailbox must not be in use by anything else: another reservation's poll would bind to it.
  const competing = await tx.registrationMailReservationLifecycle.count({
    where: { id: { not: lifecycle.id }, status: { in: ["ACTIVE", "RESERVING"] }, receipt: { emailAccountId: credential.emailAccountId } },
  });
  const activeLeases = await tx.registrationMailboxLease.count({ where: { emailAccountId: credential.emailAccountId, status: "active" } });
  if (competing || activeLeases) return refuse("MAILBOX_IN_USE");
  // Nor reassigned since the submit: no lease and no other reservation on the mailbox was created after it, whatever
  // their state now. A reassigned mailbox may hold another registration's mail for the same site.
  const laterLeases = await tx.registrationMailboxLease.count({ where: { id: { not: lease.id }, emailAccountId: credential.emailAccountId, createdAt: { gt: credential.firstSubmittedAt } } });
  const laterReservations = await tx.registrationMailReservationLifecycle.count({
    where: { id: { not: lifecycle.id }, createdAt: { gt: credential.firstSubmittedAt }, receipt: { emailAccountId: credential.emailAccountId } },
  });
  if (laterLeases || laterReservations) return refuse("MAILBOX_REASSIGNED");

  return Object.freeze({ ok: true as const, lineage: Object.freeze({
    credentialId: credential.id, siteId: input.siteId, domain: input.domain, emailAccountId: credential.emailAccountId, recipient, recipientHash: receipt.recipientHash,
    originalRegistrationIntentId: credential.mutationIntentId, originalRunId: credential.runId, firstSubmittedAt: credential.firstSubmittedAt,
    lifecycle: Object.freeze({ id: lifecycle.id, status: lifecycle.status, brokerReservationId: lifecycle.brokerReservationId, executionOperationHash: lifecycle.executionOperationHash }),
    receipt: Object.freeze({ id: receipt.id, freshnessAfter: receipt.freshnessAfter, allowedHosts: [...allowedHosts], executionOperationHash: receipt.executionOperationHash }),
  }) });
}

export type ActivationAdmission = Readonly<{ requestKey: string | null; projectId: string; releaseSha: string; now: Date }>;

/** The latest used recovery login still matches the record, on its site and project, with the same eligible outcome. */
async function priorLoginStillLatest(db: Pick<Prisma.TransactionClient, "placementConveyor">, row: ActivationRow) {
  const latest = await latestUsedRecoveryLogin(db, row.credentialId);
  return Boolean(latest && latest.intent.id === row.priorLoginIntentId && latest.attempt.id === row.priorAttemptId
    && latest.conveyor.id === row.priorConveyorId && latest.attempt.siteId === row.siteId
    && latest.conveyor.projectRun?.projectId === row.projectId && latest.attempt.blockerCode === row.priorOutcomeCode
    && activationPriorOutcomeEligible(row.priorOutcomeCode));
}

/** The one record that may admit this ACTIVATION_ONLY request now, or null. Every binding is re-checked. */
export async function matchingActivation(
  tx: Prisma.TransactionClient,
  input: Readonly<{ credentialId: string; siteId: string; domain: string; reservationLifecycleId: string }>,
  admission: ActivationAdmission,
): Promise<ActivationRow | null> {
  if (!admission.requestKey || !/^[a-f0-9]{40}$/u.test(admission.releaseSha)) return null;
  const row = await tx.accountActivationAuthorization.findUnique({ where: { requestKey: admission.requestKey } }) as ActivationRow | null;
  if (!row || row.credentialId !== input.credentialId || row.siteId !== input.siteId || row.projectId !== admission.projectId
    || row.reservationLifecycleId !== input.reservationLifecycleId) return null;
  if (row.status !== ACTIVATION_APPROVED || row.consumedAt || row.consumedByConveyorId || row.revokedAt || row.mailWaitWorkRef || row.submitMutationIntentId) return null;
  if (row.expiresAt.getTime() <= admission.now.getTime() || row.releaseSha !== admission.releaseSha) return null;
  if (row.authorizationHash !== activationHash(row)) return null;
  const lineage = await activationMailLineageTx(tx, { credentialId: row.credentialId, siteId: row.siteId, domain: input.domain, reservationLifecycleId: row.reservationLifecycleId, now: admission.now });
  if (!lineage.ok || lineage.lineage.originalRegistrationIntentId !== row.originalRegistrationIntentId || lineage.lineage.originalRunId !== row.originalRunId
    || lineage.lineage.receipt.id !== row.reservationReceiptId || lineage.lineage.emailAccountId !== row.emailAccountId
    || lineage.lineage.recipientHash !== row.recipientHash) return null;
  // One key, one record of one kind: a key an RA record also holds admits nothing.
  if (await tx.accountRecoveryReauthorization.findUnique({ where: { requestKey: row.requestKey }, select: { id: true } })) return null;
  if (!await priorLoginStillLatest(tx, row)) return null;
  return row;
}

/** Inside the conveyor-creating transaction: the record admits exactly this conveyor, or the transaction fails. */
export async function consumeActivationTx(tx: Prisma.TransactionClient, row: Pick<ActivationRow, "id" | "credentialId" | "requestKey" | "reservationLifecycleId">, conveyorId: string, actorId: string | undefined, now: Date) {
  const consumed = await tx.accountActivationAuthorization.updateMany({
    where: { id: row.id, status: ACTIVATION_APPROVED, consumedAt: null, consumedByConveyorId: null, revokedAt: null, expiresAt: { gt: now } },
    data: { status: ACTIVATION_CONSUMED, consumedAt: now, consumedByConveyorId: conveyorId },
  });
  if (consumed.count !== 1) throw new ConflictException("ACCOUNT_ACTIVATION_AUTHORIZATION_ALREADY_USED");
  await tx.auditEvent.create({ data: {
    userId: actorId ?? null, action: "account_activation_authorization.consumed", entity: "AccountActivationAuthorization", entityId: row.id,
    metadata: { conveyorId, credentialId: row.credentialId, requestKey: row.requestKey, reservationLifecycleId: row.reservationLifecycleId },
  } });
}

/** The fence an activation conveyor carries in its policy: every claim of its work must run on the approved release. */
export type ActivationFence = Readonly<{ id: string; releaseSha: string }>;
export function activationFence(policy: unknown): ActivationFence | null {
  if (!policy || typeof policy !== "object" || Array.isArray(policy)) return null;
  const value = (policy as Record<string, unknown>).accountActivationAuthorization;
  if (value === undefined) return null;
  const fence = value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
  if (!fence || Object.keys(fence).some((key) => key !== "id" && key !== "releaseSha") || typeof fence.id !== "string" || !fence.id
    || typeof fence.releaseSha !== "string" || !/^[a-f0-9]{40}$/u.test(fence.releaseSha)) {
    throw new ConflictException("ACCOUNT_ACTIVATION_FENCE_INVALID");
  }
  return Object.freeze({ id: fence.id, releaseSha: fence.releaseSha });
}

/** An ACTIVATION_ONLY conveyor must carry its fence, and only its fence; every claim runs on the approved release. */
export function assertActivationReleaseFence(policy: unknown, rawWorkerReleaseSha: unknown, rawApiReleaseSha: unknown) {
  const record = policy && typeof policy === "object" && !Array.isArray(policy) ? policy as Record<string, unknown> : {};
  const marker = record.accountRecovery && typeof record.accountRecovery === "object" ? record.accountRecovery as Record<string, unknown> : null;
  const fence = activationFence(policy);
  const activation = marker?.mode === ACTIVATION_MODE;
  if (!activation && !fence) return;
  if (!activation || !fence || record.accountRecoveryReauthorization !== undefined) throw new ConflictException("ACCOUNT_ACTIVATION_FENCE_INVALID");
  const worker = typeof rawWorkerReleaseSha === "string" ? rawWorkerReleaseSha.trim() : "";
  const api = typeof rawApiReleaseSha === "string" ? rawApiReleaseSha.trim() : "";
  if (worker !== fence.releaseSha || api !== fence.releaseSha) throw new ConflictException("ACCOUNT_ACTIVATION_RELEASE_MISMATCH");
}

/**
 * The live authority of an ACTIVATION_ONLY conveyor, re-checked in the caller's transaction at every mail and submit step:
 * its fence's record, CONSUMED by exactly this conveyor, unrevoked and unexpired, its hash intact, its lineage and mailbox
 * unchanged and its prior login still the latest. Refusals are EMAIL_VERIFICATION_ACTIVATION_* conflicts.
 */
export async function activationAuthorityTx(tx: Prisma.TransactionClient, input: Readonly<{
  conveyorId: string; policy: unknown; credentialId: string; siteId: string; domain: string; reservationLifecycleId: string; now: Date;
}>) {
  const fence = activationFence(input.policy);
  if (!fence) throw new ConflictException("EMAIL_VERIFICATION_ACTIVATION_AUTHORITY_INVALID");
  const row = await tx.accountActivationAuthorization.findUnique({ where: { id: fence.id } }) as ActivationRow | null;
  if (!row || row.status !== ACTIVATION_CONSUMED || row.consumedByConveyorId !== input.conveyorId || row.revokedAt
    || row.credentialId !== input.credentialId || row.siteId !== input.siteId || row.reservationLifecycleId !== input.reservationLifecycleId
    || row.releaseSha !== fence.releaseSha || row.authorizationHash !== activationHash(row)) {
    throw new ConflictException("EMAIL_VERIFICATION_ACTIVATION_AUTHORITY_INVALID");
  }
  if (row.expiresAt.getTime() <= input.now.getTime()) throw new ConflictException("EMAIL_VERIFICATION_ACTIVATION_WINDOW_ENDED");
  const lineage = await activationMailLineageTx(tx, { credentialId: row.credentialId, siteId: row.siteId, domain: input.domain, reservationLifecycleId: row.reservationLifecycleId, now: input.now });
  if (!lineage.ok) {
    throw new ConflictException(lineage.code === "MAILBOX_IN_USE" ? "EMAIL_VERIFICATION_ACTIVATION_MAILBOX_CONFLICT" : "EMAIL_VERIFICATION_ACTIVATION_RESERVATION_INVALID");
  }
  if (lineage.lineage.originalRegistrationIntentId !== row.originalRegistrationIntentId || lineage.lineage.originalRunId !== row.originalRunId
    || lineage.lineage.receipt.id !== row.reservationReceiptId || lineage.lineage.emailAccountId !== row.emailAccountId
    || lineage.lineage.recipientHash !== row.recipientHash) {
    throw new ConflictException("EMAIL_VERIFICATION_ACTIVATION_RESERVATION_INVALID");
  }
  if (!await priorLoginStillLatest(tx, row)) throw new ConflictException("EMAIL_VERIFICATION_ACTIVATION_AUTHORITY_INVALID");
  return Object.freeze({ row, lineage: lineage.lineage });
}

/** One mail wait per record, claimed atomically on the row. A repeat, even by the same work, is refused. */
export async function claimActivationMailWaitTx(tx: Prisma.TransactionClient, rowId: string, workRef: string, now: Date) {
  const claimed = await tx.accountActivationAuthorization.updateMany({
    where: { id: rowId, status: ACTIVATION_CONSUMED, mailWaitWorkRef: null, mailWaitStartedAt: null },
    data: { mailWaitWorkRef: workRef, mailWaitStartedAt: now },
  });
  if (claimed.count !== 1) throw new ConflictException("EMAIL_VERIFICATION_ACTIVATION_WAIT_ALREADY_USED");
}

/** One EMAIL_VERIFICATION_SUBMIT admission per record, after its one wait, claimed atomically on the row. */
export async function claimActivationSubmitTx(tx: Prisma.TransactionClient, rowId: string, mutationIntentRef: string, now: Date) {
  const claimed = await tx.accountActivationAuthorization.updateMany({
    where: { id: rowId, status: ACTIVATION_CONSUMED, submitMutationIntentId: null, submitAdmittedAt: null, mailWaitWorkRef: { not: null } },
    data: { submitMutationIntentId: mutationIntentRef, submitAdmittedAt: now },
  });
  if (claimed.count !== 1) throw new ConflictException("EMAIL_VERIFICATION_ACTIVATION_SUBMIT_ALREADY_USED");
}

export type CreateActivationInput = Readonly<{
  credentialId: string; siteId: string; priorLoginIntentId: string; reservationLifecycleId: string; requestKey: string; releaseSha: string;
  ownerDecisionRef: string; reason: string; expiresAt: string;
}>;

const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9:._-]{0,199}$/u;
/** Shape only; every binding is checked against the database under the locks. */
export function normalizeCreateActivation(input: unknown): CreateActivationInput {
  const value = input && typeof input === "object" && !Array.isArray(input) ? input as Record<string, unknown> : {};
  const fail = (key: string): never => { throw new BadRequestException(`ACCOUNT_ACTIVATION_AUTHORIZATION_INPUT_INVALID:${key}`); };
  const id = (key: string) => {
    const raw = typeof value[key] === "string" ? (value[key] as string).trim() : "";
    return SAFE_ID.test(raw) ? raw : fail(key);
  };
  const text = (key: string, min: number, max: number) => {
    const raw = typeof value[key] === "string" ? (value[key] as string).trim() : "";
    return raw.length < min || raw.length > max || /[\0\r\n]/u.test(raw) ? fail(key) : raw;
  };
  const allowed = new Set(["credentialId", "siteId", "priorLoginIntentId", "reservationLifecycleId", "requestKey", "releaseSha", "ownerDecisionRef", "reason", "expiresAt"]);
  const unknown = Object.keys(value).filter((key) => !allowed.has(key));
  if (unknown.length) fail(unknown.sort()[0]!);
  const requestKey = text("requestKey", 8, 200);
  if (!/^[A-Za-z0-9:._-]+$/u.test(requestKey)) fail("requestKey");
  const releaseSha = text("releaseSha", 40, 40);
  if (!/^[a-f0-9]{40}$/u.test(releaseSha)) fail("releaseSha");
  const expiresAt = text("expiresAt", 20, 40);
  if (!Number.isFinite(Date.parse(expiresAt)) || new Date(Date.parse(expiresAt)).toISOString() !== expiresAt) fail("expiresAt");
  return Object.freeze({
    credentialId: id("credentialId"), siteId: id("siteId"), priorLoginIntentId: id("priorLoginIntentId"), reservationLifecycleId: id("reservationLifecycleId"),
    requestKey, releaseSha, ownerDecisionRef: text("ownerDecisionRef", 3, 200), reason: text("reason", 1, 1000), expiresAt,
  });
}

/**
 * Creates one record under the same advisory locks as admission, after re-checking the credential, its mail lineage,
 * the latest used recovery login and the site. Writes the record and one AuditEvent, nothing else, and starts nothing.
 */
export async function createActivationTx(
  tx: Prisma.TransactionClient,
  input: CreateActivationInput & Readonly<{ projectId: string; domain: string; approvedByUserId: string; runningReleaseSha: string; now: Date }>,
) {
  await tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${`account-recovery:credential:${input.credentialId}`}))`);
  await tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${`account-recovery:site:${input.siteId}`}))`);
  // One key, one record of one kind, whatever credential: creations of both kinds with one key serialize on it.
  await tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${`account-recovery:request-key:${input.requestKey}`}))`);
  const refuse = (code: string): never => { throw new ConflictException(`ACCOUNT_ACTIVATION_AUTHORIZATION_REFUSED:${code}`); };
  if (input.releaseSha !== input.runningReleaseSha || !/^[a-f0-9]{40}$/u.test(input.runningReleaseSha)) refuse("RELEASE_MISMATCH");
  const expiresAt = new Date(input.expiresAt);
  if (expiresAt.getTime() <= input.now.getTime() || expiresAt.getTime() > input.now.getTime() + ACTIVATION_MAX_TTL_MS) refuse("EXPIRY_OUT_OF_RANGE");
  const lineage = await activationMailLineageTx(tx, { credentialId: input.credentialId, siteId: input.siteId, domain: input.domain, reservationLifecycleId: input.reservationLifecycleId, now: input.now });
  if (!lineage.ok) return refuse(lineage.code);
  const latest = await latestUsedRecoveryLogin(tx, input.credentialId);
  if (!latest) refuse("NO_USED_RECOVERY_LOGIN");
  if (latest!.intent.id !== input.priorLoginIntentId) refuse("PRIOR_LOGIN_NOT_LATEST");
  if (latest!.intent.status !== "SETTLED") refuse("PRIOR_LOGIN_NOT_SETTLED");
  if (latest!.attempt.siteId !== input.siteId || latest!.conveyor.projectRun?.projectId !== input.projectId) refuse("PRIOR_RECOVERY_BINDING_MISMATCH");
  if (latest!.attempt.status !== "TERMINAL" || latest!.conveyor.status !== "COMPLETED") refuse("PRIOR_RECOVERY_NOT_FINISHED");
  const priorOutcomeCode = latest!.attempt.blockerCode ?? "";
  if (!activationPriorOutcomeEligible(priorOutcomeCode)) refuse("PRIOR_OUTCOME_NOT_ELIGIBLE");
  const open = await tx.placementConveyorAttempt.findFirst({ where: { siteId: input.siteId, status: { in: ["PENDING", "RUNNING"] } }, select: { id: true } });
  if (open) refuse("SITE_ATTEMPT_OPEN");
  const recoveries = await tx.placementConveyor.findMany({
    where: { policy: { path: ["accountRecovery", "credentialId"], equals: input.credentialId } },
    select: { attempts: { select: { status: true, placementMutationIntents: { select: { operation: true, status: true, dispatchedAt: true } } } } },
  });
  if (recoveries.some((conveyor) => conveyor.attempts.some((attempt) => ["PENDING", "RUNNING"].includes(attempt.status)))) refuse("RECOVERY_IN_PROGRESS");
  // One activation per credential once a submit was admitted: an indeterminate activation is never redispatched.
  if (recoveries.some((conveyor) => conveyor.attempts.some((attempt) => (attempt.placementMutationIntents ?? []).some((intent) =>
    intent.operation === "EMAIL_VERIFICATION_SUBMIT" && !(intent.status === "CANCELLED" && !intent.dispatchedAt))))) refuse("ACTIVATION_ALREADY_DISPATCHED");
  const previous = await tx.accountActivationAuthorization.findMany({ where: { credentialId: input.credentialId }, select: { status: true, revokedAt: true, consumedAt: true, expiresAt: true, submitMutationIntentId: true } });
  if (previous.some((row) => row.submitMutationIntentId)) refuse("ACTIVATION_ALREADY_DISPATCHED");
  if (previous.some((row) => row.status === ACTIVATION_APPROVED && !row.revokedAt && !row.consumedAt && row.expiresAt > input.now)) refuse("APPROVAL_ALREADY_PENDING");
  const keyUsed = await tx.placementConveyor.findFirst({ where: { policy: { path: ["accountRecoveryRequestKey"], equals: input.requestKey } }, select: { id: true } })
    ?? await tx.accountRecoveryReauthorization.findUnique({ where: { requestKey: input.requestKey }, select: { id: true } });
  if (keyUsed) refuse("REQUEST_KEY_ALREADY_USED");
  const found = lineage.lineage;
  const binding = {
    credentialId: input.credentialId, siteId: input.siteId, projectId: input.projectId,
    originalRegistrationIntentId: found.originalRegistrationIntentId, originalRunId: found.originalRunId,
    reservationLifecycleId: found.lifecycle.id, reservationReceiptId: found.receipt.id, emailAccountId: found.emailAccountId, recipientHash: found.recipientHash,
    priorConveyorId: latest!.conveyor.id, priorAttemptId: latest!.attempt.id, priorLoginIntentId: latest!.intent.id, priorOutcomeCode,
    requestKey: input.requestKey, releaseSha: input.releaseSha, approvedByUserId: input.approvedByUserId,
    ownerDecisionRef: input.ownerDecisionRef, reason: input.reason, expiresAt,
  };
  let row;
  try {
    row = await tx.accountActivationAuthorization.create({ data: { ...binding, approvedAt: input.now, authorizationHash: activationHash(binding) } });
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") refuse("REQUEST_KEY_ALREADY_USED");
    throw error;
  }
  await tx.auditEvent.create({ data: {
    userId: input.approvedByUserId, action: "account_activation_authorization.created", entity: "AccountActivationAuthorization", entityId: row!.id,
    metadata: {
      credentialId: input.credentialId, projectId: input.projectId, reservationLifecycleId: binding.reservationLifecycleId,
      priorLoginIntentId: binding.priorLoginIntentId, priorOutcomeCode, requestKey: input.requestKey, releaseSha: input.releaseSha,
      ownerDecisionRef: input.ownerDecisionRef, expiresAt: expiresAt.toISOString(), authorizationHash: row!.authorizationHash,
    },
  } });
  return publicActivation(row!);
}

/** Revokes a record whose submit has not been admitted (see the guard below). */
export async function revokeActivationTx(tx: Prisma.TransactionClient, input: Readonly<{ id: string; projectId: string; revokedByUserId: string; reason: string; now: Date }>) {
  const row = await tx.accountActivationAuthorization.findUnique({ where: { id: input.id } });
  if (!row || row.projectId !== input.projectId) throw new NotFoundException("ACCOUNT_ACTIVATION_AUTHORIZATION_NOT_FOUND");
  // Revocable until a submit is admitted: before admission, and after it while no activation link has been admitted for
  // dispatch (the owner can withdraw authority after the mail was read). A revoked consumed record stops every later step.
  const revoked = await tx.accountActivationAuthorization.updateMany({
    where: { id: input.id, revokedAt: null, submitMutationIntentId: null, OR: [
      { status: ACTIVATION_APPROVED, consumedAt: null },
      { status: ACTIVATION_CONSUMED },
    ] },
    data: { status: ACTIVATION_REVOKED, revokedAt: input.now, revokedByUserId: input.revokedByUserId },
  });
  if (revoked.count !== 1) throw new ConflictException("ACCOUNT_ACTIVATION_AUTHORIZATION_NOT_REVOCABLE");
  await tx.auditEvent.create({ data: {
    userId: input.revokedByUserId, action: "account_activation_authorization.revoked", entity: "AccountActivationAuthorization", entityId: input.id,
    metadata: { reason: input.reason, credentialId: row.credentialId, requestKey: row.requestKey },
  } });
  return publicActivation((await tx.accountActivationAuthorization.findUnique({ where: { id: input.id } }))!);
}

/** The record as the API returns it: bindings and state only (it holds no secret and no mail value). */
export function publicActivation(row: ActivationRow & { approvedAt?: Date; revokedByUserId?: string | null }) {
  return {
    id: row.id, credentialId: row.credentialId, siteId: row.siteId, projectId: row.projectId,
    originalRegistrationIntentId: row.originalRegistrationIntentId, originalRunId: row.originalRunId,
    reservationLifecycleId: row.reservationLifecycleId, reservationReceiptId: row.reservationReceiptId,
    priorConveyorId: row.priorConveyorId, priorAttemptId: row.priorAttemptId, priorLoginIntentId: row.priorLoginIntentId, priorOutcomeCode: row.priorOutcomeCode,
    requestKey: row.requestKey, releaseSha: row.releaseSha, approvedByUserId: row.approvedByUserId, ownerDecisionRef: row.ownerDecisionRef,
    reason: row.reason, approvedAt: row.approvedAt ?? null, expiresAt: row.expiresAt, authorizationHash: row.authorizationHash,
    status: row.status, consumedAt: row.consumedAt, consumedByConveyorId: row.consumedByConveyorId, revokedAt: row.revokedAt,
    mailWaitStartedAt: row.mailWaitStartedAt, submitAdmittedAt: row.submitAdmittedAt,
  };
}
