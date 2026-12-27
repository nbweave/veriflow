import { parseCanonicalStructuredPageState } from "@veriflow/shared";
import { stableSerialize } from "./platform-domain";
import { isRecoverableSubmittedBrowserCredential } from "./platform-credential-access";
import { assertIntakeProofLineage } from "./platform-account-proof-authority";
import { createHash } from "node:crypto";
import { isEmptyLegacyCredentialAllocation } from "./platform-account-credential-state";
import { ConflictException } from "@nestjs/common";

/**
 * Root1425 EXISTING_ACCOUNT_LOGIN_PROOF: the persisted conveyor policy of ONE login-only proof of one bound existing
 * account. It is the only policy under which an unconfirmed, actually submitted credential may be logged in, and only
 * to prove it: registration 0, CAPTCHA 0, placement 0 (scope ACCOUNT_PROOF), a KNOWN approved route whose account route is
 * EXISTING_CREDENTIAL, and exactly one bound account. Returns null for every other policy, including an unfenced
 * ACCOUNT_PROOF. A fenced ACCOUNT_PROOF that lacks any of these refuses (fail closed): it is never a placement run.
 */
export function accountProofScope(policy: Readonly<Record<string, unknown>>, domain: string): Readonly<{ credentialRef: string }> | null {
  // The marker of a login-only proof is ACCOUNT_PROOF with a route fence (the conveyor admits only a KNOWN
  // EXISTING_CREDENTIAL fence there). An unfenced ACCOUNT_PROOF keeps its prior, separate contract.
  if (policy.executionScope !== "ACCOUNT_PROOF" || policy.routeFence === undefined || policy.routeFence === null) return null;
  const fence = record(policy.routeFence);
  const accounts = record(policy.existingAccountsByDomain);
  const account = record(accounts[domain]);
  if (policy.allowedEffects !== "LIVE" || fence.requiredRoute !== "KNOWN" || fence.accountRouteKind !== "EXISTING_CREDENTIAL"
    || policy.maxRegistrationSubmissions !== 0 || policy.captchaSolves !== 0 || policy.maxPlacementMutations !== 0
    || Object.keys(accounts).length !== 1 || typeof account.credentialId !== "string"
    || !account.credentialId || account.credentialAccessKind !== undefined && account.credentialAccessKind !== "SEMANTIC_BROWSER_LOGIN") {
    throw new ConflictException("ACCOUNT_PROOF_POLICY_INVALID");
  }
  return Object.freeze({ credentialRef: account.credentialId });
}

/** Work an ACCOUNT_PROOF fulfillment may claim: observe the site, log in once, reconcile an uncertain login. */
export const ACCOUNT_PROOF_WORK_KINDS: ReadonlySet<string> = new Set(["OBSERVE_CURRENT_STATE", "CLEAN_LOGIN", "RECONCILE"]);

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

/** Same exclusions as the original reviewed recovery admission: an unused substantive
 * allocation is still a competing identity. Only an invalid row or an empty legacy/
 * clean typed pre-submit placeholder can be ignored. */
export function substantiveProofCredential(c: any): boolean {
  const typedPlaceholder = c.status === "allocated" && c.confirmedAt === null && c.firstSubmittedAt === null && c.mutationIntentId === null
    && c.emailAccountId === null && c.emailAccount == null && c.writerId === "platform-fulfillment-registration-resource"
    && c.sourceLane === "VNEXT" && /^fulfillment_auth_[a-f0-9]{40}$/.test(c.secretRef ?? "");
  return c.status !== "invalid" && !typedPlaceholder && !isEmptyLegacyCredentialAllocation(c);
}

/** Read-only use-time fences, shared by preflight, claims, admission and settlement.
 * No project-equality check: the new proof deliberately belongs to a new project.
 * Never edits the original episode, and never invents an authority-plan hash. */
export async function assertAccountProofSubject(db: any, input: { credentialId: string; siteId: string; runId?: string; attemptId?: string; currentWork?: { ref: string; fulfillmentRef: string; mutationIntentRef?: string | null } }) {
  if (db.$executeRaw) await db.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`account-proof:${input.siteId}`}))`;
  const c = await db.siteAccountCredential.findUnique({ where: { id: input.credentialId }, include: { emailAccount: true } });
  if (!c || c.siteId !== input.siteId || c.status !== "submitted" || c.confirmedAt !== null || !(c.firstSubmittedAt instanceof Date) || c.firstSubmittedAt > new Date() || c.sourceLane !== "VNEXT"
    || !isRecoverableSubmittedBrowserCredential(c, true))
    throw new ConflictException("ACCOUNT_PROOF_SUBJECT_INVALID");
  const siblings = await db.siteAccountCredential.findMany({ where: { siteId: input.siteId, id: { not: c.id } }, include: { emailAccount: true } });
  // A run is not a mutation boundary: the schema permits several fulfillments
  // and mutation generations in it. Never exempt a whole current run.
  const unresolved = await db.placementMutationIntent.findMany({ where: { siteId: input.siteId,
    operation: { in: ["REGISTRATION_SUBMIT", "LOGIN_SUBMIT"] }, status: { in: ["PREPARED", "DISPATCHED", "RECONCILIATION_REQUIRED"] } }, take: 2 });
  if (siblings.some(substantiveProofCredential) || unresolved.length > 1
    || unresolved.length === 1 && !await ownCanonicalPendingLogin(db, input, unresolved[0]))
    throw new ConflictException("ACCOUNT_PROOF_SUBJECT_AMBIGUOUS");
  const open = await db.placementConveyorAttempt.findFirst({ where: { siteId: input.siteId, status: "RUNNING",
    ...(input.attemptId ? { id: { not: input.attemptId } } : {}) }, select: { id: true } });
  const unfinished = await db.platformAccount.findFirst({ where: { siteId: input.siteId, run: { finishedAt: null },
    ...(input.runId ? { runId: { not: input.runId } } : {}) }, select: { id: true } });
  if (open || unfinished) throw new ConflictException("ACCOUNT_PROOF_ATTEMPT_CONFLICT");
  if (c.writerId === "platform-account-proof-intake") {
    const site = await db.site.findUnique({ where: { id: c.siteId } });
    await assertIntakeProofLineage(db, c, site?.domain);
    return c;
  }
  const original = c.mutationIntentId && await db.placementMutationIntent.findUnique({ where: { id: c.mutationIntentId } });
  const receipt = c.mutationIntentId && `reconcile:${createHash("sha256").update(`${c.mutationIntentId}:INDETERMINATE`).digest("hex")}`;
  const attempt = c.runId && await db.placementConveyorAttempt.findUnique({ where: { platformRunId: c.runId }, select: { siteId: true, status: true } });
  if (!original || original.siteId !== input.siteId || original.operation !== "REGISTRATION_SUBMIT"
    || original.status !== "SETTLED" || original.reconciliationCode !== "INDETERMINATE" || original.settlementReceiptRef !== receipt
    || !c.runId || original.runId !== c.runId || !c.intentId || original.fulfillmentRef !== c.intentId
    || !attempt || attempt.siteId !== input.siteId || attempt.status !== "TERMINAL")
    throw new ConflictException("ACCOUNT_PROOF_LINEAGE_INVALID");
  return c;
}

/** The only unresolved row that may coexist with this proof operation. Its
 * canonical admission and persisted source work/page must belong to this
 * fulfillment, not merely the same run. Reconciliation can refer to its prior
 * CLEAN_LOGIN work; it still cannot promote a heuristic-only success. */
async function ownCanonicalPendingLogin(db: any, input: { siteId: string; runId?: string; attemptId?: string; currentWork?: { ref: string; fulfillmentRef: string; mutationIntentRef?: string | null } }, row: any) {
  const current = input.currentWork;
  if (!current || !input.runId || !input.attemptId || row.operation !== "LOGIN_SUBMIT" || row.siteId !== input.siteId
    || row.runId !== input.runId || row.conveyorAttemptId !== input.attemptId || row.fulfillmentRef !== current.fulfillmentRef
    || row.sourceLane !== "VNEXT" || row.writerId !== "platform-mutation-admission" || row.logicalMutationOrdinal !== 1
    || current.mutationIntentRef && row.id !== current.mutationIntentRef
    || row.idempotencyKey !== `mutation:${createHash("sha256").update(`${current.fulfillmentRef}:LOGIN_SUBMIT:1`).digest("hex")}`
    || !row.observationId || !row.currentEvidenceHash
    || row.status !== "PREPARED" && (!row.dispatchedAt || row.dispatchReceiptRef !== `dispatch:${createHash("sha256").update(row.id).digest("hex")}`)) return false;
  const request = await db.platformRunEvent.findUnique({ where: { id: current.ref } });
  const requested = request?.payload?.work;
  if (!request || request.runId !== input.runId || request.eventType !== "FULFILLMENT_WORK_REQUESTED" || request.payload?.schemaVersion !== "fulfillment-work/v1"
    || requested?.ref !== current.ref || requested.fulfillmentRef !== current.fulfillmentRef
    || !["CLEAN_LOGIN", "RECONCILE"].includes(requested.kind)) return false;
  const candidates = requested.kind === "CLEAN_LOGIN" ? [request]
    : await db.platformRunEvent.findMany({ where: { runId: input.runId, eventType: "FULFILLMENT_WORK_REQUESTED",
        payload: { path: ["work", "fulfillmentRef"], equals: current.fulfillmentRef } } });
  let matches = 0;
  for (const event of candidates) {
    const work = event.payload?.work;
    if (event.runId !== input.runId || event.eventType !== "FULFILLMENT_WORK_REQUESTED" || event.payload?.schemaVersion !== "fulfillment-work/v1" || work?.kind !== "CLEAN_LOGIN"
      || work.ref !== event.id || work.fulfillmentRef !== current.fulfillmentRef) continue;
    const id = `fulfillment_sps_${createHash("sha256").update(stableSerialize({ workRef: work.ref,
      observationId: row.observationId, executionStateHash: row.currentEvidenceHash })).digest("hex").slice(0, 48)}`;
    const saved = await db.platformRunEvent.findUnique({ where: { id } });
    if (!saved || saved.runId !== input.runId || saved.eventType !== "STRUCTURED_PAGE_STATE") continue;
    try {
      const state = parseCanonicalStructuredPageState(saved.payload);
      if (state.site.siteId === input.siteId && state.observationId === row.observationId
        && state.hashes.executionStateHash === row.currentEvidenceHash && state.session.contextGeneration === row.contextGeneration) matches++;
    } catch { return false; }
  }
  return matches === 1;
}
