import { createHash } from "node:crypto";
import { BadRequestException, ConflictException, NotFoundException } from "@nestjs/common";
import { Prisma } from "@prisma/client";

/**
 * Owner-approved, one-time reauthorization of a submitted credential's recovery login (codex seq 384).
 *
 * A recovery whose LOGIN_SUBMIT was dispatched, or whose dispatch is uncertain, consumes the credential's recovery
 * eligibility (platform-conveyor.service.ts, accountRecoveryPriorUseRefusal). One AccountRecoveryReauthorization record
 * admits exactly ONE further recovery conveyor, and only when every binding still holds:
 *   - the credential, its site and the project;
 *   - the credential's original registration intent and run;
 *   - the credential's LATEST used recovery login, together with that recovery's conveyor, attempt and an eligible
 *     outcome (account-recovery:unknown:*);
 *   - the request's own key;
 *   - the running release, which must be the approved one (the API's own identity at admission; the worker's and the
 *     API's at every claim of that conveyor's work);
 *   - not expired, not revoked, not yet consumed.
 * Consumption is a guarded status transition inside the conveyor-creating transaction, under the existing credential
 * and site advisory locks. A further login needs a new record bound to the then-latest history. A record whose admitted
 * recovery never dispatched a login leaves the latest used login unchanged, so the same history may be reauthorized
 * again by a new record.
 * Nothing here reopens, edits or deletes any conveyor, attempt, intent, lease, credential, receipt or event.
 */
export const REAUTHORIZATION_SCHEMA_VERSION = "account-recovery-reauthorization/v1" as const;
export const REAUTHORIZATION_APPROVED = "APPROVED_NOT_STARTED" as const;
export const REAUTHORIZATION_CONSUMED = "CONSUMED" as const;
export const REAUTHORIZATION_REVOKED = "REVOKED" as const;
export const REAUTHORIZATION_MAX_TTL_MS = 24 * 60 * 60 * 1000;
/** Only an unknown outcome is eligible for now; activation-needed is deferred (codex seq 384). */
export const REAUTHORIZATION_ELIGIBLE_OUTCOME_PREFIX = "account-recovery:unknown:";

type IntentRow = { id: string; operation: string; status: string; dispatchedAt: Date | null; createdAt: Date };
type AttemptRow = { id: string; siteId: string; status: string; blockerCode: string | null; placementMutationIntents: IntentRow[] };
type ConveyorRow = { id: string; status: string; projectRun: { projectId: string } | null; attempts: AttemptRow[] };
export type UsedRecoveryLogin = Readonly<{ conveyor: ConveyorRow; attempt: AttemptRow; intent: IntentRow }>;

type ReauthorizationRow = {
  id: string; credentialId: string; siteId: string; projectId: string; originalRegistrationIntentId: string; originalRunId: string;
  priorConveyorId: string; priorAttemptId: string; priorLoginIntentId: string; priorOutcomeCode: string; requestKey: string;
  releaseSha: string; approvedByUserId: string; ownerDecisionRef: string; reason: string; expiresAt: Date; authorizationHash: string;
  status: string; consumedAt: Date | null; consumedByConveyorId: string | null; revokedAt: Date | null;
};

/** The same rule accountRecoveryPriorUseRefusal applies: a LOGIN_SUBMIT is used unless it was cancelled before any dispatch. */
export function recoveryLoginUsed(intent: Pick<IntentRow, "operation" | "status" | "dispatchedAt">) {
  return intent.operation === "LOGIN_SUBMIT" && !(intent.status === "CANCELLED" && !intent.dispatchedAt);
}

/** The credential's latest used recovery login, with its recovery conveyor and attempt; null when none was used. */
export async function latestUsedRecoveryLogin(db: Pick<Prisma.TransactionClient, "placementConveyor">, credentialId: string): Promise<UsedRecoveryLogin | null> {
  const conveyors = await db.placementConveyor.findMany({
    where: { policy: { path: ["accountRecovery", "credentialId"], equals: credentialId } },
    select: {
      id: true, status: true, projectRun: { select: { projectId: true } },
      attempts: { select: { id: true, siteId: true, status: true, blockerCode: true, placementMutationIntents: { select: { id: true, operation: true, status: true, dispatchedAt: true, createdAt: true } } } },
    },
  }) as unknown as ConveyorRow[];
  const used = conveyors.flatMap((conveyor) => conveyor.attempts.flatMap((attempt) => (attempt.placementMutationIntents ?? [])
    .filter(recoveryLoginUsed).map((intent) => ({ conveyor, attempt, intent }))));
  used.sort((a, b) => a.intent.createdAt.getTime() - b.intent.createdAt.getTime() || a.intent.id.localeCompare(b.intent.id));
  return used.at(-1) ?? null;
}

/** sha256 over the canonical binding: every field a record is approved for, in a fixed order. Unkeyed on purpose: it
 * detects a record edited in place without recomputing the hash, not a database writer who recomputes it (such a
 * writer could insert a whole row too). Admission therefore re-checks every binding against current history as well. */
export function reauthorizationHash(row: Pick<ReauthorizationRow, "credentialId" | "siteId" | "projectId" | "originalRegistrationIntentId" | "originalRunId" | "priorConveyorId" | "priorAttemptId" | "priorLoginIntentId" | "priorOutcomeCode" | "requestKey" | "releaseSha" | "approvedByUserId" | "ownerDecisionRef" | "reason" | "expiresAt">) {
  const binding = [
    REAUTHORIZATION_SCHEMA_VERSION, row.credentialId, row.siteId, row.projectId, row.originalRegistrationIntentId, row.originalRunId,
    row.priorConveyorId, row.priorAttemptId, row.priorLoginIntentId, row.priorOutcomeCode, row.requestKey, row.releaseSha,
    row.approvedByUserId, row.ownerDecisionRef, row.reason, row.expiresAt.toISOString(),
  ];
  return `sha256:${createHash("sha256").update(JSON.stringify(binding)).digest("hex")}`;
}

export type ReauthorizationAdmission = Readonly<{ requestKey: string | null; projectId: string; releaseSha: string; now: Date }>;

/**
 * The one record that may admit this request now, or null. Every binding is re-checked against current history; a
 * stale, foreign, expired, revoked, consumed or tampered record never matches.
 */
export async function matchingReauthorization(
  db: Pick<Prisma.TransactionClient, "placementConveyor" | "accountRecoveryReauthorization" | "siteAccountCredential"> & Partial<Pick<Prisma.TransactionClient, "accountActivationAuthorization">>,
  credentialId: string,
  siteId: string,
  admission: ReauthorizationAdmission,
): Promise<ReauthorizationRow | null> {
  if (!admission.requestKey || !/^[a-f0-9]{40}$/u.test(admission.releaseSha)) return null;
  const row = await db.accountRecoveryReauthorization.findUnique({ where: { requestKey: admission.requestKey } }) as ReauthorizationRow | null;
  if (!row || row.credentialId !== credentialId || row.siteId !== siteId || row.projectId !== admission.projectId) return null;
  if (row.status !== REAUTHORIZATION_APPROVED || row.consumedAt || row.consumedByConveyorId || row.revokedAt) return null;
  if (row.expiresAt.getTime() <= admission.now.getTime() || row.releaseSha !== admission.releaseSha) return null;
  if (row.authorizationHash !== reauthorizationHash(row)) return null;
  // One key, one record of one kind: a key an owner-authorized activation record also holds admits nothing.
  if (db.accountActivationAuthorization && await db.accountActivationAuthorization.findUnique({ where: { requestKey: row.requestKey }, select: { id: true } })) return null;
  // The original lineage the record was approved for is still the credential's.
  const credential = await db.siteAccountCredential.findUnique({ where: { id: credentialId }, select: { siteId: true, status: true, confirmedAt: true, mutationIntentId: true, runId: true } });
  if (!credential || credential.siteId !== siteId || credential.status !== "submitted" || credential.confirmedAt
    || credential.mutationIntentId !== row.originalRegistrationIntentId || credential.runId !== row.originalRunId) return null;
  // The prior recovery it supersedes is still the latest used login, on this site and project, with the same outcome.
  const latest = await latestUsedRecoveryLogin(db, credentialId);
  if (!latest || latest.intent.id !== row.priorLoginIntentId || latest.attempt.id !== row.priorAttemptId || latest.conveyor.id !== row.priorConveyorId) return null;
  if (latest.attempt.siteId !== siteId || latest.conveyor.projectRun?.projectId !== row.projectId) return null;
  if (latest.attempt.blockerCode !== row.priorOutcomeCode || !row.priorOutcomeCode.startsWith(REAUTHORIZATION_ELIGIBLE_OUTCOME_PREFIX)) return null;
  return row;
}

/** Inside the conveyor-creating transaction: the record admits exactly this conveyor, or the transaction fails. */
export async function consumeReauthorizationTx(tx: Prisma.TransactionClient, row: Pick<ReauthorizationRow, "id" | "credentialId" | "requestKey" | "priorLoginIntentId">, conveyorId: string, actorId: string | undefined, now: Date) {
  const consumed = await tx.accountRecoveryReauthorization.updateMany({
    where: { id: row.id, status: REAUTHORIZATION_APPROVED, consumedAt: null, consumedByConveyorId: null, revokedAt: null, expiresAt: { gt: now } },
    data: { status: REAUTHORIZATION_CONSUMED, consumedAt: now, consumedByConveyorId: conveyorId },
  });
  if (consumed.count !== 1) throw new ConflictException("ACCOUNT_RECOVERY_REAUTHORIZATION_ALREADY_USED");
  await tx.auditEvent.create({ data: {
    userId: actorId ?? null, action: "account_recovery_reauthorization.consumed", entity: "AccountRecoveryReauthorization", entityId: row.id,
    metadata: { conveyorId, credentialId: row.credentialId, requestKey: row.requestKey, priorLoginIntentId: row.priorLoginIntentId },
  } });
}

/** The fence a reauthorized conveyor carries in its policy: every claim of its work must run on the approved release. */
export type ReauthorizationFence = Readonly<{ id: string; releaseSha: string }>;
export function reauthorizationFence(policy: unknown): ReauthorizationFence | null {
  if (!policy || typeof policy !== "object" || Array.isArray(policy)) return null;
  const value = (policy as Record<string, unknown>).accountRecoveryReauthorization;
  if (value === undefined) return null;
  const fence = value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
  if (!fence || typeof fence.id !== "string" || !fence.id || typeof fence.releaseSha !== "string" || !/^[a-f0-9]{40}$/u.test(fence.releaseSha)) {
    throw new ConflictException("ACCOUNT_RECOVERY_REAUTHORIZATION_FENCE_INVALID");
  }
  return Object.freeze({ id: fence.id, releaseSha: fence.releaseSha });
}
export function assertReauthorizationReleaseFence(policy: unknown, rawWorkerReleaseSha: unknown, rawApiReleaseSha: unknown) {
  const fence = reauthorizationFence(policy);
  if (!fence) return;
  const worker = typeof rawWorkerReleaseSha === "string" ? rawWorkerReleaseSha.trim() : "";
  const api = typeof rawApiReleaseSha === "string" ? rawApiReleaseSha.trim() : "";
  if (worker !== fence.releaseSha || api !== fence.releaseSha) throw new ConflictException("ACCOUNT_RECOVERY_REAUTHORIZATION_RELEASE_MISMATCH");
}

export type CreateReauthorizationInput = Readonly<{
  credentialId: string; siteId: string; priorLoginIntentId: string; requestKey: string; releaseSha: string;
  ownerDecisionRef: string; reason: string; expiresAt: string;
}>;

const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9:._-]{0,199}$/u;
/** Shape only; every binding is checked against the database under the locks. */
export function normalizeCreateReauthorization(input: unknown): CreateReauthorizationInput {
  const value = input && typeof input === "object" && !Array.isArray(input) ? input as Record<string, unknown> : {};
  const id = (key: string) => {
    const raw = typeof value[key] === "string" ? (value[key] as string).trim() : "";
    if (!SAFE_ID.test(raw)) throw new BadRequestException(`ACCOUNT_RECOVERY_REAUTHORIZATION_INPUT_INVALID:${key}`);
    return raw;
  };
  const text = (key: string, min: number, max: number) => {
    const raw = typeof value[key] === "string" ? (value[key] as string).trim() : "";
    if (raw.length < min || raw.length > max || /[\0\r\n]/u.test(raw)) throw new BadRequestException(`ACCOUNT_RECOVERY_REAUTHORIZATION_INPUT_INVALID:${key}`);
    return raw;
  };
  const allowed = new Set(["credentialId", "siteId", "priorLoginIntentId", "requestKey", "releaseSha", "ownerDecisionRef", "reason", "expiresAt"]);
  const unknown = Object.keys(value).filter((key) => !allowed.has(key));
  if (unknown.length) throw new BadRequestException(`ACCOUNT_RECOVERY_REAUTHORIZATION_INPUT_INVALID:${unknown.sort()[0]}`);
  const requestKey = text("requestKey", 8, 200);
  if (!/^[A-Za-z0-9:._-]+$/u.test(requestKey)) throw new BadRequestException("ACCOUNT_RECOVERY_REAUTHORIZATION_INPUT_INVALID:requestKey");
  const releaseSha = text("releaseSha", 40, 40);
  if (!/^[a-f0-9]{40}$/u.test(releaseSha)) throw new BadRequestException("ACCOUNT_RECOVERY_REAUTHORIZATION_INPUT_INVALID:releaseSha");
  const expiresAt = text("expiresAt", 20, 40);
  if (!Number.isFinite(Date.parse(expiresAt)) || new Date(Date.parse(expiresAt)).toISOString() !== expiresAt) throw new BadRequestException("ACCOUNT_RECOVERY_REAUTHORIZATION_INPUT_INVALID:expiresAt");
  return Object.freeze({
    credentialId: id("credentialId"), siteId: id("siteId"), priorLoginIntentId: id("priorLoginIntentId"), requestKey, releaseSha,
    ownerDecisionRef: text("ownerDecisionRef", 3, 200), reason: text("reason", 1, 1000), expiresAt,
  });
}

export type ReauthorizationLineage = Readonly<{ originalRegistrationIntentId: string; originalRunId: string }>;

/**
 * Creates one record. The caller has already passed the credential's original-lineage eligibility (the same check a
 * recovery admission runs); this re-checks the credential and every history binding under the same advisory locks as
 * admission, so creation and admission serialize. Writes the record and one AuditEvent, nothing else.
 */
export async function createReauthorizationTx(
  tx: Prisma.TransactionClient,
  input: CreateReauthorizationInput & ReauthorizationLineage & Readonly<{ projectId: string; approvedByUserId: string; runningReleaseSha: string; now: Date }>,
) {
  await tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${`account-recovery:credential:${input.credentialId}`}))`);
  await tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${`account-recovery:site:${input.siteId}`}))`);
  // One key, one record of one kind, whatever credential: creations of both kinds with one key serialize on it.
  await tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${`account-recovery:request-key:${input.requestKey}`}))`);
  const refuse = (code: string) => { throw new ConflictException(`ACCOUNT_RECOVERY_REAUTHORIZATION_REFUSED:${code}`); };
  if (input.releaseSha !== input.runningReleaseSha || !/^[a-f0-9]{40}$/u.test(input.runningReleaseSha)) refuse("RELEASE_MISMATCH");
  const expiresAt = new Date(input.expiresAt);
  if (expiresAt.getTime() <= input.now.getTime() || expiresAt.getTime() > input.now.getTime() + REAUTHORIZATION_MAX_TTL_MS) refuse("EXPIRY_OUT_OF_RANGE");
  const credential = await tx.siteAccountCredential.findUnique({ where: { id: input.credentialId }, select: { siteId: true, status: true, confirmedAt: true, mutationIntentId: true, runId: true } });
  if (!credential || credential.siteId !== input.siteId || credential.status !== "submitted" || credential.confirmedAt) refuse("CREDENTIAL_CHANGED");
  if (credential!.mutationIntentId !== input.originalRegistrationIntentId || credential!.runId !== input.originalRunId) refuse("LINEAGE_CHANGED");
  const latest = await latestUsedRecoveryLogin(tx, input.credentialId);
  if (!latest) refuse("NO_USED_RECOVERY_LOGIN");
  if (latest!.intent.id !== input.priorLoginIntentId) refuse("PRIOR_LOGIN_NOT_LATEST");
  if (latest!.intent.status !== "SETTLED") refuse("PRIOR_LOGIN_NOT_SETTLED");
  if (latest!.attempt.siteId !== input.siteId || latest!.conveyor.projectRun?.projectId !== input.projectId) refuse("PRIOR_RECOVERY_BINDING_MISMATCH");
  if (latest!.attempt.status !== "TERMINAL" || latest!.conveyor.status !== "COMPLETED") refuse("PRIOR_RECOVERY_NOT_FINISHED");
  const priorOutcomeCode = latest!.attempt.blockerCode ?? "";
  if (!priorOutcomeCode.startsWith(REAUTHORIZATION_ELIGIBLE_OUTCOME_PREFIX)) refuse("PRIOR_OUTCOME_NOT_ELIGIBLE");
  const open = await tx.placementConveyorAttempt.findFirst({ where: { siteId: input.siteId, status: { in: ["PENDING", "RUNNING"] } }, select: { id: true } });
  if (open) refuse("SITE_ATTEMPT_OPEN");
  const recoveries = await tx.placementConveyor.findMany({
    where: { policy: { path: ["accountRecovery", "credentialId"], equals: input.credentialId } },
    select: { attempts: { select: { status: true } } },
  });
  if (recoveries.some((conveyor) => conveyor.attempts.some((attempt) => ["PENDING", "RUNNING"].includes(attempt.status)))) refuse("RECOVERY_IN_PROGRESS");
  const pending = await tx.accountRecoveryReauthorization.findFirst({
    where: { credentialId: input.credentialId, status: REAUTHORIZATION_APPROVED, revokedAt: null, consumedAt: null, expiresAt: { gt: input.now } },
    select: { id: true },
  });
  if (pending) refuse("APPROVAL_ALREADY_PENDING");
  const keyUsed = await tx.placementConveyor.findFirst({ where: { policy: { path: ["accountRecoveryRequestKey"], equals: input.requestKey } }, select: { id: true } })
    // One key, one record of one kind: a key an owner-authorized activation record holds is used.
    ?? await tx.accountActivationAuthorization.findUnique({ where: { requestKey: input.requestKey }, select: { id: true } });
  if (keyUsed) refuse("REQUEST_KEY_ALREADY_USED");
  const binding = {
    credentialId: input.credentialId, siteId: input.siteId, projectId: input.projectId,
    originalRegistrationIntentId: input.originalRegistrationIntentId, originalRunId: input.originalRunId,
    priorConveyorId: latest!.conveyor.id, priorAttemptId: latest!.attempt.id, priorLoginIntentId: latest!.intent.id, priorOutcomeCode,
    requestKey: input.requestKey, releaseSha: input.releaseSha, approvedByUserId: input.approvedByUserId,
    ownerDecisionRef: input.ownerDecisionRef, reason: input.reason, expiresAt,
  };
  let row;
  try {
    row = await tx.accountRecoveryReauthorization.create({ data: { ...binding, approvedAt: input.now, authorizationHash: reauthorizationHash(binding) } });
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") refuse("REQUEST_KEY_ALREADY_USED");
    throw error;
  }
  await tx.auditEvent.create({ data: {
    userId: input.approvedByUserId, action: "account_recovery_reauthorization.created", entity: "AccountRecoveryReauthorization", entityId: row!.id,
    metadata: { credentialId: input.credentialId, projectId: input.projectId, priorLoginIntentId: binding.priorLoginIntentId, priorOutcomeCode, requestKey: input.requestKey, releaseSha: input.releaseSha, ownerDecisionRef: input.ownerDecisionRef, expiresAt: expiresAt.toISOString(), authorizationHash: row!.authorizationHash },
  } });
  return publicReauthorization(row!);
}

/** Revokes a record that has not admitted anything yet. */
export async function revokeReauthorizationTx(tx: Prisma.TransactionClient, input: Readonly<{ id: string; projectId: string; revokedByUserId: string; reason: string; now: Date }>) {
  const row = await tx.accountRecoveryReauthorization.findUnique({ where: { id: input.id } });
  if (!row || row.projectId !== input.projectId) throw new NotFoundException("ACCOUNT_RECOVERY_REAUTHORIZATION_NOT_FOUND");
  const revoked = await tx.accountRecoveryReauthorization.updateMany({
    where: { id: input.id, status: REAUTHORIZATION_APPROVED, consumedAt: null, revokedAt: null },
    data: { status: REAUTHORIZATION_REVOKED, revokedAt: input.now, revokedByUserId: input.revokedByUserId },
  });
  if (revoked.count !== 1) throw new ConflictException("ACCOUNT_RECOVERY_REAUTHORIZATION_NOT_REVOCABLE");
  await tx.auditEvent.create({ data: {
    userId: input.revokedByUserId, action: "account_recovery_reauthorization.revoked", entity: "AccountRecoveryReauthorization", entityId: input.id,
    metadata: { reason: input.reason, credentialId: row.credentialId, requestKey: row.requestKey },
  } });
  return publicReauthorization((await tx.accountRecoveryReauthorization.findUnique({ where: { id: input.id } }))!);
}

/** The record as the API returns it: bindings and state only (it holds no secret). */
export function publicReauthorization(row: ReauthorizationRow & { approvedAt?: Date; revokedByUserId?: string | null }) {
  return {
    id: row.id, credentialId: row.credentialId, siteId: row.siteId, projectId: row.projectId,
    originalRegistrationIntentId: row.originalRegistrationIntentId, originalRunId: row.originalRunId,
    priorConveyorId: row.priorConveyorId, priorAttemptId: row.priorAttemptId, priorLoginIntentId: row.priorLoginIntentId, priorOutcomeCode: row.priorOutcomeCode,
    requestKey: row.requestKey, releaseSha: row.releaseSha, approvedByUserId: row.approvedByUserId, ownerDecisionRef: row.ownerDecisionRef,
    reason: row.reason, approvedAt: row.approvedAt ?? null, expiresAt: row.expiresAt, authorizationHash: row.authorizationHash,
    status: row.status, consumedAt: row.consumedAt, consumedByConveyorId: row.consumedByConveyorId, revokedAt: row.revokedAt,
  };
}
