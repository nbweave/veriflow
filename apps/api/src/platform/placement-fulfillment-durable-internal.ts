import { createHash, createHmac } from "node:crypto";
import { lstat, readFile, realpath } from "node:fs/promises";
import { dirname, join } from "node:path";
import { ConflictException } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { parseCaptchaApplicationDiagnostic, parseCaptchaBoundedVisualRejectionDetails, parseCaptchaVerificationAuthorizationInput, parseCaptchaVerificationAuthorizationResponse, parseCaptchaVerificationSettlementInput } from "@veriflow/shared";
import { Prisma, type PlatformRunStatus } from "@prisma/client";
import { validateIdentityDiscoveryObservation } from "@veriflow/shared";
import { parseLoginEmailConfirmationReport, type LoginEmailConfirmationCapability } from "@veriflow/shared";
import { CAPTCHA_CHALLENGE_KINDS, computeStructuredPageStateHashes, labelOperatedCheck, FULFILLMENT_EMAIL_VERIFICATION_CLAIM_MS, MAILBOX_MAGIC_LINK_NAVIGATION_PATH, MAILBOX_MAGIC_LINK_RESULT_PATH, FULFILLMENT_WORK_CLAIM_MS, FULFILLMENT_WORK_MAX_CLAIMS, parseCanonicalStructuredPageState, parseCaptchaChallengeArtifact, validateTypedExecutionPlan, type CaptchaChallengeArtifact, type CaptchaChallengeKind, type CaptchaProvider, type FulfillmentAdvancedCaptchaAuthority, type FulfillmentWorkerClaim, type GoalCapabilityCatalog, type StructuredPageState, type TypedExecutionPlan } from "@veriflow/shared";
import { defaultArtifactRoot, resolveSafeArtifactPath } from "../artifacts/artifact-paths";
import {
  type CanonicalTraceStep,
  type FulfillmentRef,
  type FulfillmentView,
  type FulfillmentWorkContext,
  type FulfillmentWorkFact,
  type InternalFulfillment,
  type MaterializedPlacementIntent,
  type OrdinaryWork,
  type PlacementIntentRef,
  type PlannedExecution,
  type VerifiedPublicEvidence,
  type WorkKind,
  type WorkRef,
  ACCOUNT_RECOVERY_CONFIRMED,
  ACCOUNT_RECOVERY_REJECTED,
  parseAccountRecoveryMarker,
  planningDecisionProjection,
  semanticPlanningActionKey,
} from "./platform-placement-fulfillment";
import { normalizeApprovedPlacementMaterialization } from "./platform-approved-placement";
import { PrismaBudgetLedger } from "./platform-budget-ledger";
import {
  type ExecutionOperation,
  mutationReconciliationReceiptRef,
  mutationSettlementReceiptRef,
} from "./platform-mutation-admission";
import { compileAdapterResearchCandidate } from "./platform-adapter-factory-batch";
import { stableSerialize } from "./platform-domain";
import { isRecoverableSubmittedBrowserCredential } from "./platform-credential-access";
import { parseVNextAdapterCandidateDraft } from "./platform-vnext-adapter-candidate-contract";
import { parseVNextSemanticAdapter, vNextAdapterApprovalState, type VNextAdapterApprovalProjection, type VNextCandidateSemanticRouteContract } from "./platform-vnext-semantic-adapter";
import { VNEXT_LOGIN_PROOF_ROUTE_REASON, parseVNextLoginProofAdapter } from "./platform-vnext-login-proof-adapter";
import { proxyPoolCostQuoteMatches, type ProjectProviderCostQuote } from "./platform-provider-cost";
import { type SiteRouteKnowledge } from "./platform-site-route-knowledge";
import { toMailWaitDiagnostic, type MailWaitDiagnostic } from "../worker/mail-wait-diagnostic";

export const STAGE = "placement_fulfillment";
export const ACCEPTED = "FULFILLMENT_ACCEPTED";
export const STATE = "FULFILLMENT_STATE";
export const WORK_REQUESTED = "FULFILLMENT_WORK_REQUESTED";
export const WORK_CLAIMED = "FULFILLMENT_WORK_CLAIMED";
export const WORK_CLAIM_RENEWED = "FULFILLMENT_WORK_CLAIM_RENEWED";
export const WORK_SETTLED = "FULFILLMENT_WORK_SETTLED";
export const RECONCILIATION_REAUTHORIZED = "FULFILLMENT_RECONCILIATION_REAUTHORIZED";
export const ADAPTER_RESEARCH_PLAN = "ADAPTER_RESEARCH_PLAN";
export const PLANNING_PREPARED = "FULFILLMENT_PLANNING_PREPARED";
export const PLANNING_OUTCOME = "FULFILLMENT_PLANNING_OUTCOME";
export const SEMANTIC_TRANSITION = "FULFILLMENT_SEMANTIC_TRANSITION";
export const ADAPTER_RESEARCH_CANDIDATE = "ADAPTER_RESEARCH_CANDIDATE";
export const CAPTCHA_AUTHORIZED = "FULFILLMENT_CAPTCHA_AUTHORIZED";
export const CAPTCHA_REVEAL_AUTHORIZED = "FULFILLMENT_CAPTCHA_REVEAL_AUTHORIZED";
export const CAPTCHA_REVEAL_SETTLED = "FULFILLMENT_CAPTCHA_REVEAL_SETTLED";
export const CAPTCHA_PROVIDER_CHECKPOINT = "FULFILLMENT_CAPTCHA_PROVIDER_CHECKPOINT";
export const CAPTCHA_SETTLED = "FULFILLMENT_CAPTCHA_SETTLED";
export const CAPTCHA_HYDRATION_BOUND = "FULFILLMENT_CAPTCHA_HYDRATION_BOUND";
export const CAPTCHA_HYDRATION_DISPATCHED = "FULFILLMENT_CAPTCHA_HYDRATION_DISPATCHED";
export const CAPTCHA_HYDRATION_SETTLED = "FULFILLMENT_CAPTCHA_HYDRATION_SETTLED";
export const CAPTCHA_VERIFICATION_DISPATCHED = "FULFILLMENT_CAPTCHA_VERIFICATION_DISPATCHED";
export const CAPTCHA_VERIFICATION_SETTLED = "FULFILLMENT_CAPTCHA_VERIFICATION_SETTLED";
export const VERIFICATION_ARTIFACT_ISSUED = "FULFILLMENT_VERIFICATION_ARTIFACT_ISSUED";
export const VERIFICATION_ARTIFACT_CONSUMED = "FULFILLMENT_VERIFICATION_ARTIFACT_CONSUMED";
/** Admission's single-use claim of one issued artifact: written by the binder inside the admission transaction. */
export const VERIFICATION_ARTIFACT_CLAIMED = "FULFILLMENT_VERIFICATION_ARTIFACT_CLAIMED";
/** Root2692 login-email-confirmation/v1: the code read from the credential's own bound mailbox was issued (never the
 * code itself, only its artifact id), claimed by admission and consumed before the one click. */
export const LOGIN_EMAIL_CONFIRMATION_ARTIFACT_ISSUED = "FULFILLMENT_LOGIN_EMAIL_CONFIRMATION_ARTIFACT_ISSUED";
export const LOGIN_EMAIL_CONFIRMATION_ARTIFACT_CLAIMED = "FULFILLMENT_LOGIN_EMAIL_CONFIRMATION_ARTIFACT_CLAIMED";
export const LOGIN_EMAIL_CONFIRMATION_ARTIFACT_CONSUMED = "FULFILLMENT_LOGIN_EMAIL_CONFIRMATION_ARTIFACT_CONSUMED";
/** Root2722: the operator's terminal INDETERMINATE disposition of a RECONCILIATION_REQUIRED login confirmation. */
export const LOGIN_EMAIL_CONFIRMATION_DISPOSED = "FULFILLMENT_LOGIN_EMAIL_CONFIRMATION_DISPOSED";
export const MUTATION_CRASH_RECOVERY = "FULFILLMENT_MUTATION_CRASH_RECOVERY";
export const SUBMITTED_LOGIN_MAIL_RECOVERY = "FULFILLMENT_SUBMITTED_LOGIN_MAIL_RECOVERY";
export const SUPERVISED_HANDOFF_STARTED = "SUPERVISED_HANDOFF_STARTED";
export const SUPERVISED_HANDOFF_COMPLETED = "SUPERVISED_HANDOFF_COMPLETED";
export const SUPERVISED_HANDOFF_CANCELLED = "SUPERVISED_HANDOFF_CANCELLED";
export const SUPERVISED_HANDOFF_REASON = "vnext_supervised_browser_handoff";
export const SUPERVISED_HANDOFF_LEASE_MS = 15 * 60_000;
const CAPTCHA_DIAGNOSTIC_SUFFIX = /^hr_(?:post|put|patch|delete|other)_(?:same|cross)_(?:document|stylesheet|image|media|font|script|texttrack|xhr|fetch|eventsource|websocket|manifest|other)_(?:none|small|medium|large)_[a-f0-9]{64}(?:_proof_[a-f0-9]{64})?$/u;
const CAPTCHA_HYDRATION_PROOF = /^hr_post_same_(?:xhr|fetch)_small_[a-f0-9]{64}_proof_[a-f0-9]{64}$/u;
export const FULFILLMENT_ATTEMPT_LEASE_MS = 30 * 60_000;
export const MAX_FULFILLMENT_ATTEMPT_AGE_MS = 60 * 60_000;
const MAX_PUBLIC_VERIFICATION_WAIT_MS = 24 * 60 * 60_000;
export const MAX_WORK_AGE_MS = MAX_FULFILLMENT_ATTEMPT_AGE_MS;
export const MUTATION_RECONCILIATION_GRACE_MS = 15 * 60_000;
export const SUBMITTED_LOGIN_MAIL_RECOVERY_TTL_MS = FULFILLMENT_EMAIL_VERIFICATION_CLAIM_MS;
// Provider requests are bounded to 45s. The durable claim keeps 15s for
// response parsing, ledger commit, plan persistence, and the HTTP return.
export const PLANNING_PROVIDER_WINDOW_MS = 60_000;
export const CURRENT_STATE_MAX_AGE_MS = 60_000;

const CAPTCHA_PROVIDER_CHECKPOINT_PHASES = ["BROKER_STARTED", "ATTEMPT_STARTED", "TASK_DISPATCH_STARTED", "TASK_CREATED", "TASK_NOT_CREATED", "ATTEMPT_FINISHED"] as const;
type CaptchaProviderCheckpointPhase = typeof CAPTCHA_PROVIDER_CHECKPOINT_PHASES[number];
type CaptchaProviderDispatchState = "NOT_DISPATCHED" | "AMBIGUOUS" | "CONFIRMED";
const CAPTCHA_ATTEMPT_CLASSIFICATIONS = ["solved", "unsupported", "timeout", "network", "rate_limited", "provider_rejected", "configuration", "budget_exhausted"] as const;
type CaptchaAttemptClassification = typeof CAPTCHA_ATTEMPT_CLASSIFICATIONS[number];
const CAPTCHA_FAILURE_EVIDENCE_REF = /^captcha-failure-[a-f0-9]{64}\/manifest\.json$/u;
const CAPTCHA_FAILURE_EVIDENCE_HASH = /^sha256:[a-f0-9]{64}$/u;
const CAPTCHA_FAILURE_EVIDENCE_VERIFY_TIMEOUT_MS = 1_000;
const CAPTCHA_FAILURE_MANIFEST_MAX_BYTES = 128 * 1024;
const CAPTCHA_FAILURE_IMAGE_MAX_BYTES = 10 * 1024 * 1024;

export type AcceptedPayload = Readonly<{ schemaVersion: "placement-fulfillment-durable/v1"; intent: MaterializedPlacementIntent; state: InternalFulfillment }>;
export type WorkPayload = Readonly<{ schemaVersion: "fulfillment-work/v1"; work: OrdinaryWork }>;
export type ClaimPayload = Readonly<{ schemaVersion: "fulfillment-work-claim/v1"; workRef: string; workerId: string; generation: number; claimAttempt: number; claimedAt: string; claimExpiresAt: string; leaseOwner?: string; leaseGeneration?: number }>;

export type PublicVerificationCorrectiveRecoveryFence = Readonly<{
  expectedPriorRecoveries: number;
  expectedLastWorkRef: string;
  releaseSha: string;
}>;

export type DurableFulfillmentClaim = Readonly<{
  claim: FulfillmentWorkerClaim;
  intent: MaterializedPlacementIntent;
  current: FulfillmentWorkContext;
  execution: Readonly<{
    conveyorAttemptId: string;
    advancedCaptchaAuthority: FulfillmentAdvancedCaptchaAuthority | null;
    leaseOwner: string;
    leaseGeneration: number;
    entryPath: string;
    executorKind: "SEMANTIC_BROWSER" | "TYPED_API";
    typedApiContract: import("@veriflow/shared").VNextTypedApiContract | null;
    accountRouteKind: "ACCOUNTLESS" | "EXISTING_CREDENTIAL" | "FRESH_REGISTRATION" | null;
    /** See directedLoginEligible (false on KNOWN routes, non-STAGED candidates, proof routes, loginEmailConfirmation, or reconciliation). */
    directedLoginEligible: boolean;
    existingCredentialRef: string | null;
    authStateRef: string | null;
    // Root2258: the HTML identity-field oracle adds schema+field; JSON proofs carry neither (unchanged shape).
    accountProof?: Readonly<{ origin: string; path: string; subject: string; binding: string; expiresAt: string;
      schema?: "authenticated-subject-html-field/v1"; field?: string }>
      // Root2365: identity-discovery scope (no path/field; both identity values for in-process matching only).
      | Readonly<{ origin: string; subject: string; loginIdentifier: string; binding: string; expiresAt: string;
        schema: "authenticated-identity-discovery/v1"; purpose: "IDENTITY_DISCOVERY"; entrypointPath: string }> | null;
    registrationRecoveryAuthState: Readonly<{ authStateRef: string; fulfillmentRef: string }> | null;
    /** Present only on an owner-authorized activation's VERIFY_EMAIL claim. */
    accountActivation?: "SESSIONLESS_MAGIC_LINK";
    /** Root2692: the separately scoped capability, only when it applies to this execution's existing credential, the
     * intent's canonical host and now; otherwise null. */
    loginEmailConfirmation?: LoginEmailConfirmationCapability | null;
    credential: Readonly<{ kind?: "EXISTING_ACCOUNT" | "REGISTRATION_PROVISIONING" | "REGISTRATION_PROVISIONED_ACCOUNT"; siteId: string; credentialId: string; emailAccountId: string | null; email: string | null; credentialSecretRef: string; emailSecretRef: string | null; domain?: string; registrationPlanHash?: string; bindingHash?: string; ownerIdentity?: string; leaseId?: string | null; receiptId?: string | null; loginIdentifier?: string; loginIdentifierRef?: "EMAIL" | "USERNAME" }> | null;
    placementHint: Readonly<{ preferredEditUrl?: string; expectedPublicProfileUrl?: string; allowCurrentDiscovery?: boolean }> | null;
    proxy: Readonly<{ proxyEndpointId: string; leaseId: string; secretRef: string | null; protocol: string; host: string; port: number }> | null;
    targetLink: Readonly<{
      id: string;
      url: string;
      anchor: string | null;
      description?: string | null;
      title?: string | null;
      renderedContent?: string | null;
      linkFormat: "plain_url" | "anchor_html" | "anchor_markdown" | "anchor_bbcode";
    }>;
  }>;
  planningOutcome?: PlanningStop & Readonly<{ pageState?: StructuredPageState }>;
}> | Readonly<{ state: "COMPLETED" }>;

export type PlanningStop = Readonly<{
  state: "STOPPED";
  disposition: "POLICY" | "HUMAN_REQUIRED" | "UNSUPPORTED" | "BUDGET" | "TRANSIENT" | "INDETERMINATE";
  next: "NONE" | "NEW_INTENT" | "RETRY_LATER" | "OPERATOR";
  diagnosticRef: string;
}>;

type AdvancedCaptchaAuthorityAttempt = Readonly<{
  id: string;
  route: string;
  domain: string;
  siteId: string | null;
  blockerDetail?: unknown;
  adapterVersionId: string | null;
  leaseGeneration: number;
  leaseExpiresAt: Date | null;
  adapterVersion: {
    id: string;
    adapterId: string;
    contract: unknown;
    adapter: { id: string; type: string; status: string };
    bindings: Array<{ domain: string; adapterId: string; adapterVersionId: string | null }>;
    vnextApproval: VNextAdapterApprovalProjection | null;
  } | null;
}>;

export function projectAdvancedCaptchaAuthority(
  runId: string,
  attempt: AdvancedCaptchaAuthorityAttempt,
  work: OrdinaryWork,
  claim: ClaimPayload,
  allowedEffects: "READONLY" | "LIVE",
  workKind: WorkKind,
  captchaSolves: unknown,
): FulfillmentAdvancedCaptchaAuthority | null {
  if (allowedEffects !== "LIVE" || ["VERIFY_PUBLIC", "RECONCILE"].includes(workKind)
    || Number(captchaSolves) < 1
    || !Number.isSafeInteger(attempt.leaseGeneration)
    || !(attempt.leaseExpiresAt instanceof Date)) return null;
  const routeDetail = asOptionalRecord(attempt.blockerDetail);
  const candidateId = attempt.route === "UNKNOWN" && routeDetail.routeReason === "VNEXT_CANDIDATE_READY"
    && typeof routeDetail.candidateId === "string" ? routeDetail.candidateId : null;
  const candidateHash = candidateId && typeof routeDetail.candidateHash === "string" ? routeDetail.candidateHash : null;
  const approvedAdapterVersionId = attempt.route === "KNOWN" && attempt.adapterVersion?.id
    && parseVNextSemanticAdapter(attempt.adapterVersion.contract) ? attempt.adapterVersion.id as string : null;
  if (!candidateId || !candidateHash) {
    if (!approvedAdapterVersionId) return null;
  }
  const expiresAt = new Date(Math.min(
    attempt.leaseExpiresAt.getTime(),
    Date.parse(claim.claimExpiresAt),
  ));
  if (!Number.isFinite(expiresAt.getTime())) return null;
  return Object.freeze({
    schemaVersion: "fulfillment-advanced-captcha-authority/v1",
    authorityRef: candidateId && candidateHash
      ? `candidate-draft:${candidateId}:${candidateHash}`
      : `adapter-version:${approvedAdapterVersionId}`,
    runId,
    workRef: work.ref,
    fulfillmentRef: work.fulfillmentRef,
    conveyorAttemptId: attempt.id,
    workerId: claim.workerId,
    claimAttempt: claim.claimAttempt,
    leaseGeneration: attempt.leaseGeneration,
    expiresAt: expiresAt.toISOString(),
    maxSolves: Math.min(5, Number(captchaSolves)),
  });
}

export async function assertCurrentAdvancedCaptchaAuthorityTx(
  tx: Prisma.TransactionClient,
  attempt: AdvancedCaptchaAuthorityAttempt,
  now: Date,
  currentReleaseSha?: string,
) {
  if (attempt.route === "UNKNOWN") {
    const replay = await candidateCanaryReplayContract(tx, attempt, now, currentReleaseSha);
    if (!replay) {
      throw new ConflictException("CAPTCHA_ADVANCED_AUTHORITY_REQUIRED");
    }
    return;
  }
  if (attempt.route === "KNOWN") {
    assertKnownReplayCurrentBinding(attempt);
    return;
  }
  throw new ConflictException("CAPTCHA_ADVANCED_AUTHORITY_REQUIRED");
}

/** A semantic mismatch is evidence that the old exact route is no longer
 * safe. Keep history, but remove every future route to that stale scenario so
 * the site returns to Site Laboratory for new research. */
export function confirmedSemanticAdapterDrift(fact: FulfillmentWorkFact): fact is Extract<FulfillmentWorkFact, { kind: "WORK_STOPPED" }> {
  return fact.kind === "WORK_STOPPED"
    && fact.disposition === "UNSUPPORTED"
    && Boolean(fact.pageState)
    && fact.diagnosticRef.startsWith("adapter-replay-");
}

/** A candidate route that cannot be matched to the current observed page is
 * direct negative canary evidence. Retire only that immutable candidate so a
 * batch can continue instead of assigning it again. */
export function confirmedCandidateReplayMismatch(fact: FulfillmentWorkFact): fact is Extract<FulfillmentWorkFact, { kind: "WORK_STOPPED" }> {
  return fact.kind === "WORK_STOPPED"
    && fact.disposition === "UNSUPPORTED"
    && Boolean(fact.pageState)
    && [
      "candidate-replay-route-mismatch",
      "candidate-replay-action-ambiguous",
      "candidate-replay-named-check-unmatched",
      "candidate-replay-safe-navigation-ambiguous",
      "candidate-replay-safe-navigation-missing",
    ].includes(fact.diagnosticRef);
}

export async function invalidateFailedCandidateReplayTx(tx: Prisma.TransactionClient, input: {
  candidateId: string;
  siteId: string;
  diagnosticRef: string;
  now: Date;
}) {
  await tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${`vnext-candidate-canary:candidate:${input.candidateId}`}))`);
  const candidate = await tx.vNextAdapterCandidateDraft.findUnique({ where: { id: input.candidateId }, select: { status: true, validation: true } });
  if (!candidate || candidate.status !== "CANARY_ELIGIBLE") return false;
  const priorValidation = candidate.validation && typeof candidate.validation === "object" && !Array.isArray(candidate.validation) ? candidate.validation as Record<string, unknown> : {};
  const changed = await tx.vNextAdapterCandidateDraft.updateMany({ where: { id: input.candidateId, status: "CANARY_ELIGIBLE" }, data: {
    status: "REJECTED",
    validation: { ...priorValidation, invalidation: { kind: "CANDIDATE_REPLAY_MISMATCH", diagnosticRef: input.diagnosticRef, invalidatedAt: input.now.toISOString() } } as Prisma.InputJsonValue,
  } });
  if (!changed.count) return false;
  await tx.adapterFactoryCandidate.upsert({ where: { siteId: input.siteId }, create: { siteId: input.siteId, status: "DEGRADED" }, update: { status: "DEGRADED" } });
  return true;
}

export function selectFulfillmentEntryCandidate(input: Readonly<{
  workKind: WorkKind;
  existingAccount: boolean;
  accountRouteKind?: "ACCOUNTLESS" | "EXISTING_CREDENTIAL" | "FRESH_REGISTRATION" | null;
  canonicalOrigin: string;
  accountLoginEntrypoint: string | null;
  contractLoginEntrypoint: string | null;
  contractRegistrationEntrypoint: string | null;
  contractPlacementEntrypoint?: string | null;
  latestPagePath: string | null;
}>) {
  const accountLogin = input.workKind === "CLEAN_LOGIN" || input.workKind === "OBSERVE_CURRENT_STATE" && input.existingAccount
    ? input.accountLoginEntrypoint
    : null;
  const contractEntry = input.workKind === "PLACE" || input.workKind === "OBSERVE_CURRENT_STATE" && input.accountRouteKind === "ACCOUNTLESS"
    ? input.contractPlacementEntrypoint
    : input.workKind === "REGISTER"
    ? input.contractRegistrationEntrypoint
    : input.workKind === "CLEAN_LOGIN"
      ? input.contractLoginEntrypoint
      : input.workKind === "OBSERVE_CURRENT_STATE"
        ? input.existingAccount ? input.contractLoginEntrypoint : input.contractRegistrationEntrypoint
        : null;
  // The synthetic magic-link paths stand in for a redacted, token-bearing location; neither is ever a navigation
  // target, so an entry without a declared one falls back to the site root (lane 44e36b3).
  const latestPagePath = input.latestPagePath === MAILBOX_MAGIC_LINK_RESULT_PATH || input.latestPagePath === MAILBOX_MAGIC_LINK_NAVIGATION_PATH
    ? null : input.latestPagePath;
  return accountLogin ?? contractEntry
    ?? (latestPagePath ? new URL(latestPagePath, input.canonicalOrigin).href : input.canonicalOrigin);
}

/** A submitted-account recovery (ACCOUNT_ONLY) may submit a login only; an owner-authorized activation
 * (ACTIVATION_ONLY) may submit its one e-mail verification only. Neither admits a registration or a placement write,
 * and neither admits LOGIN_EMAIL_CONFIRMATION_SUBMIT (ESG-05). */
export function assertAccountRecoveryMutationScope(rawMarker: unknown, operation: ExecutionOperation) {
  const marker = parseAccountRecoveryMarker(rawMarker);
  if (marker === "INVALID" || marker?.mode === "ACCOUNT_ONLY" && operation !== "LOGIN_SUBMIT"
    || marker?.mode === "ACTIVATION_ONLY" && operation !== "EMAIL_VERIFICATION_SUBMIT") throw new ConflictException("ACCOUNT_RECOVERY_MUTATION_FORBIDDEN");
}

export function assertFulfillmentMutationWorkScope(input: { workKind: WorkKind; allowedEffects: "READONLY" | "LIVE"; operation: ExecutionOperation; conveyorStatus: string }) {
  if (input.conveyorStatus !== "RUNNING") throw new Error("FULFILLMENT_MUTATION_FENCE_INVALID");
  if (input.allowedEffects !== "LIVE") throw new Error("FULFILLMENT_MUTATION_EFFECT_SCOPE_INVALID");
  const owner: Partial<Record<ExecutionOperation, WorkKind>> = {
    REGISTRATION_SUBMIT: "REGISTER",
    EMAIL_VERIFICATION_SUBMIT: "VERIFY_EMAIL",
    LOGIN_SUBMIT: "CLEAN_LOGIN",
    // Root2692: the one login e-mail confirmation belongs to the CLEAN_LOGIN work whose LOGIN_SUBMIT it follows.
    LOGIN_EMAIL_CONFIRMATION_SUBMIT: "CLEAN_LOGIN",
    PLACEMENT_WRITE: "PLACE",
  };
  if (owner[input.operation] !== input.workKind) throw new Error("FULFILLMENT_MUTATION_WORK_KIND_INVALID");
}

export function fulfillmentMutationGrantOrigins(state: Pick<StructuredPageState, "site">) {
  return [state.site.location.origin];
}

export function assertVNextAdapterApproval(input: { route: string; contract?: unknown; approval?: VNextAdapterApprovalProjection | null; blockerDetail?: unknown }) {
  // A LOGIN_PROOF_ONLY contract is accepted only under its own route reason (Root1780); its approval is re-checked by the proof scope.
  if (input.route === "KNOWN" && parseVNextLoginProofAdapter(input.contract)
    && asOptionalRecord(input.blockerDetail).routeReason === VNEXT_LOGIN_PROOF_ROUTE_REASON) return;
  if (input.route === "KNOWN" && !parseVNextSemanticAdapter(input.contract)) {
    throw new ConflictException("VNEXT_ADAPTER_CURRENT_BINDING_INVALID");
  }
}

export function assertKnownReplayCurrentBinding(attempt: {
  route: string;
  domain: string;
  adapterVersionId: string | null;
  blockerDetail?: unknown;
  adapterVersion?: {
    id: string;
    adapterId: string;
    contract: unknown;
    adapter: { id: string; type: string; status: string };
    bindings: Array<{ domain: string; adapterId: string; adapterVersionId: string | null }>;
    vnextApproval: VNextAdapterApprovalProjection | null;
  } | null;
}) {
  if (attempt.route !== "KNOWN") return;
  const version = attempt.adapterVersion;
  const replay = parseVNextSemanticAdapter(version?.contract);
  const routeDetail = asOptionalRecord(attempt.blockerDetail);
  // Root1780 LOGIN_PROOF_ONLY: its contract only with its own route reason, and that reason only with that contract.
  // The consumed approval itself is re-checked asynchronously by the ACCOUNT_PROOF claim/admission/settlement.
  const loginProof = parseVNextLoginProofAdapter(version?.contract);
  if (loginProof || routeDetail.routeReason === VNEXT_LOGIN_PROOF_ROUTE_REASON) {
    if (!loginProof || routeDetail.routeReason !== VNEXT_LOGIN_PROOF_ROUTE_REASON || !version || attempt.adapterVersionId !== version.id
      || version.adapterId !== version.adapter.id || version.adapter.type !== "exact" || version.adapter.status !== "candidate"
      || loginProof.exactDomain !== attempt.domain) {
      throw new ConflictException("VNEXT_LOGIN_PROOF_BINDING_INVALID");
    }
    return;
  }
  if (!replay) {
    if (routeDetail.routeReason === "VNEXT_SEMANTIC_ADAPTER_READY") throw new ConflictException("VNEXT_ADAPTER_CURRENT_BINDING_INVALID");
    return;
  }
  const bound = Boolean(version && attempt.adapterVersionId === version.id && version.adapterId === version.adapter.id
    && version.adapter.type === "exact" && ["canary", "production"].includes(version.adapter.status)
    && version.bindings.some((binding) => binding.domain === attempt.domain && binding.adapterId === version.adapterId && binding.adapterVersionId === version.id));
  if (!bound || replay.exactDomain !== attempt.domain
    || vNextAdapterApprovalState(version?.contract, version?.vnextApproval) !== "approved") {
    throw new ConflictException("VNEXT_ADAPTER_CURRENT_BINDING_INVALID");
  }
}

/** Loads the immutable candidate draft recorded in the attempt route. */
export async function candidateCanaryReplayContract(
  tx: Prisma.TransactionClient,
  attempt: {
    id: string;
    route: string;
    domain: string;
    siteId: string | null;
    blockerDetail?: unknown;
  },
  now: Date,
  currentReleaseSha?: string,
  mode: "EXECUTION" | "READ_ONLY_CLOSURE" = "EXECUTION",
): Promise<VNextCandidateSemanticRouteContract | null> {
  const contract = await validatedCandidateCanaryDraftTx(tx, attempt);
  if (!contract) return null;
  return Object.freeze({
    exactDomain: contract.exactDomain,
    candidateRef: contract.candidateRef,
    candidateHash: contract.candidateHash,
    planningMode: contract.planningMode,
    accountRoute: contract.accountRoute,
    executor: contract.executor,
    entrypoints: contract.entrypoints,
    routes: contract.routes,
  });
}

/** The e-mail verification shapes the attempt's approved candidate declared (its explicit consent), read from the
 * same immutable, validated draft as candidateCanaryReplayContract. Undefined when the draft declares none or the
 * attempt is not a candidate route. Kept out of the replay contract on purpose: that object feeds planning, and the
 * declaration is authority for e-mail verification only. */
export async function candidateEmailVerificationDeclarationTx(
  tx: Prisma.TransactionClient,
  attempt: { id: string; route: string; domain: string; siteId: string | null; blockerDetail?: unknown },
) {
  return (await validatedCandidateCanaryDraftTx(tx, attempt))?.emailVerification?.shapes;
}

async function validatedCandidateCanaryDraftTx(
  tx: Prisma.TransactionClient,
  attempt: { id: string; route: string; domain: string; siteId: string | null; blockerDetail?: unknown },
) {
  const routeDetail = asOptionalRecord(attempt.blockerDetail);
  // Candidate routes are now directly bound to the attempt's recorded route.
  // The candidate itself is immutable and remains the only source of the
  // staged semantic plan; no expiring or one-shot authority is involved.
  if (attempt.route !== "UNKNOWN" || routeDetail.routeReason !== "VNEXT_CANDIDATE_READY") return null;
  const candidateId = typeof routeDetail.candidateId === "string" ? routeDetail.candidateId : null;
  const candidateRef = typeof routeDetail.candidateRef === "string" ? routeDetail.candidateRef : null;
  const candidateHash = typeof routeDetail.candidateHash === "string" ? routeDetail.candidateHash : null;
  const candidate = candidateId ? await tx.vNextAdapterCandidateDraft.findUnique({ where: { id: candidateId }, select: { id: true, siteId: true, status: true, candidateRef: true, contract: true } }) : null;
  const contract = candidate?.status === "CANARY_ELIGIBLE" ? parseVNextAdapterCandidateDraft(candidate.contract) : null;
  if (!candidate || !contract || candidate.siteId !== attempt.siteId || candidate.candidateRef !== candidateRef
    || contract.candidateRef !== candidateRef || contract.candidateHash !== candidateHash || contract.exactDomain !== attempt.domain) {
    throw new ConflictException("VNEXT_CANDIDATE_ROUTE_INVALID");
  }
  return contract;
}

export function fulfillmentMutationRequestCeiling(runBudgetUsd: number) {
  return Math.min(.26, runBudgetUsd);
}

export function fulfillmentWorkClaimCeiling(workKind: WorkKind) {
  return FULFILLMENT_WORK_MAX_CLAIMS + (["VERIFY_PUBLIC", "RECONCILE"].includes(workKind) ? 1 : 0);
}

export function fulfillmentWorkClaimMs(workKind: WorkKind) {
  return workKind === "VERIFY_EMAIL" ? FULFILLMENT_EMAIL_VERIFICATION_CLAIM_MS : FULFILLMENT_WORK_CLAIM_MS;
}

export async function durableCanonicalTrace(tx: Prisma.TransactionClient, runId: string, evidence: VerifiedPublicEvidence): Promise<CanonicalTraceStep[]> {
  const mutations = await tx.placementMutationIntent.findMany({
    where: { runId, status: { in: ["SETTLED", "DISPATCHED", "RECONCILIATION_REQUIRED"] } },
    orderBy: { mutationGeneration: "asc" },
    select: { id: true, operation: true, observationId: true },
  });
  const steps: CanonicalTraceStep[] = [];
  const settlements = await tx.platformRunEvent.findMany({
    where: { runId, eventType: WORK_SETTLED },
    orderBy: { sequence: "asc" },
    select: { payload: true },
  });
  const typedAccountProofs = settlements.flatMap((event) => {
    const fact = record(record(event.payload).fact);
    if (fact.kind !== "CLEAN_LOGIN_COMPLETED") return [];
    const state = parseCanonicalStructuredPageState(fact.pageState);
    if (!state.page.frameworkHints.includes("TYPED_API") || state.session.auth !== "CLEAN_LOGIN_VERIFIED") return [];
    return [state];
  });
  if (typedAccountProofs.length > 1) throw new Error("TYPED_API_ACCOUNT_PROOF_AMBIGUOUS");
  const hasRegistrationMutation = mutations.some((mutation) => mutation.operation === "REGISTRATION_SUBMIT");
  if (typedAccountProofs[0] && !hasRegistrationMutation) {
    const hash = typedAccountProofs[0].hashes.semanticStateHash;
    steps.push({
      sequence: steps.length,
      actionId: `typed-account-proof:${digest({ runId, observationId: typedAccountProofs[0].observationId })}`,
      semanticFamily: "TYPED_API:ACCOUNT_PROOF",
      derivedIntent: "NON_MUTATING_CONTROL",
      valueRef: null,
      outcome: "TERMINAL_EVIDENCE",
      sourceSemanticStateHash: hash,
      resultSemanticStateHash: hash,
      mutationIntentRef: null,
    });
  }
  for (const mutation of mutations) {
    // Root2692: the login's one e-mail confirmation answers a site challenge with a mailbox code; it is not a
    // replayable adapter step and its page carries no action of its own operation name, so it stays out of the trace.
    if (mutation.operation === "LOGIN_EMAIL_CONFIRMATION_SUBMIT") continue;
    if (typeof mutation.observationId !== "string") throw new Error("SPS_BINDING_MISSING");
    const stateEvent = await tx.platformRunEvent.findFirst({ where: { runId, eventType: "STRUCTURED_PAGE_STATE", payload: { path: ["observationId"], equals: mutation.observationId } }, orderBy: { sequence: "desc" } });
    if (!stateEvent) throw new Error("SPS_MISSING");
    const state = parseCanonicalStructuredPageState(stateEvent.payload);
    const operation = mutation.operation as CanonicalTraceStep["derivedIntent"];
    const selected = state.actions.filter((action) => action.derivedIntent === operation);
    if (selected.length !== 1) throw new Error("MUTATION_ACTION_AMBIGUOUS");
    for (const action of state.actions.filter((candidate) => candidate.tool === "FILL" && traceFillRelevant(operation, candidate.valueRef))) {
      steps.push(traceStep(steps.length, action, "APPLIED_PROGRESS", state, null));
    }
    steps.push(traceStep(steps.length, selected[0]!, "DISPATCH_CONFIRMED", state, mutation.id));
  }
  const lastHash = steps.at(-1)?.resultSemanticStateHash ?? `sha256:${"0".repeat(64)}`;
  steps.push({ sequence: steps.length, actionId: `public-proof:${evidence.evidenceId}`, semanticFamily: "PUBLIC_VERIFICATION", derivedIntent: "NON_MUTATING_CONTROL", valueRef: null, outcome: "TERMINAL_EVIDENCE", sourceSemanticStateHash: lastHash, resultSemanticStateHash: lastHash, mutationIntentRef: null });
  return steps;
}

function traceFillRelevant(operation: CanonicalTraceStep["derivedIntent"], valueRef: CanonicalTraceStep["valueRef"]) {
  if (operation === "PLACEMENT_WRITE") return valueRef === "WEBSITE";
  if (operation === "LOGIN_SUBMIT") return ["EMAIL", "LOGIN_IDENTIFIER", "USERNAME", "PASSWORD"].includes(String(valueRef));
  if (operation === "REGISTRATION_SUBMIT") return ["EMAIL", "LOGIN_IDENTIFIER", "USERNAME", "PASSWORD", "PASSWORD_CONFIRMATION"].includes(String(valueRef));
  return operation === "EMAIL_VERIFICATION_SUBMIT" && valueRef === "EMAIL_VERIFICATION_CODE";
}

function traceStep(sequence: number, action: ReturnType<typeof parseCanonicalStructuredPageState>["actions"][number], outcome: "APPLIED_PROGRESS" | "DISPATCH_CONFIRMED", state: ReturnType<typeof parseCanonicalStructuredPageState>, mutationIntentRef: string | null): CanonicalTraceStep {
  return { sequence, actionId: action.actionId, semanticFamily: `${action.tool}:${action.derivedIntent}:${action.valueRef ?? "NONE"}`.slice(0, 200), derivedIntent: action.derivedIntent, valueRef: action.valueRef, outcome, sourceSemanticStateHash: state.hashes.semanticStateHash, resultSemanticStateHash: state.hashes.semanticStateHash, mutationIntentRef };
}

export async function buildAdapterResearchCandidate(
  tx: Prisma.TransactionClient,
  runId: string,
  intent: MaterializedPlacementIntent,
  fact: FulfillmentWorkFact,
  state: InternalFulfillment,
  now: Date,
) {
  const records = await recordedAdapterPlans(tx, runId);
  if (!records.length) return null;
  const finalState = "pageState" in fact ? parseCanonicalStructuredPageState(fact.pageState) : state.latestPageState;
  const plans = records.map((record, index) => ({
    planned: record.planned,
    sourceState: record.sourceState,
    ...((records[index + 1]?.sourceState ?? (index === records.length - 1 ? finalState : null))
      ? { resultState: records[index + 1]?.sourceState ?? finalState! }
      : {}),
  }));
  return compileAdapterResearchCandidate({
    fulfillmentRef: state.ref,
    domain: intent.domain,
    generatedAt: now.toISOString(),
    plans,
    accountProven: ["ACCOUNT_PROVEN", "ACCOUNT_NOT_REQUIRED"].includes(state.accountState),
    placementPersisted: state.placementState === "PERSISTED" || state.placementState === "VERIFIED_PUBLIC",
    verifiedPublic: fact.kind === "PUBLIC_VERIFICATION_COMPLETED" ? fact.verificationEvidence : null,
    replayValidated: fact.kind === "PUBLIC_VERIFICATION_COMPLETED" && fact.adapter.state === "CERTIFIED_EXACT",
    repairCount: records.some((record) => record.planned.metrics.schemaRepairs > 0) ? 1 : 0,
  });
}

/** Whether any REGISTRATION plan recorded for this fulfillment selected a label-operated check. A plan event of this run
 * that cannot be read counts as one (fail closed). */
export async function registrationLabelCheckPlannedTx(tx: Prisma.TransactionClient, runId: string, fulfillmentRef: string) {
  const events = await tx.platformRunEvent.findMany({ where: { runId, eventType: ADAPTER_RESEARCH_PLAN }, orderBy: { sequence: "asc" } });
  for (const event of events) {
    try {
      const owner = record(event.payload).fulfillmentRef;
      if (owner !== undefined && owner !== fulfillmentRef) continue;   // an event without an owner counts (fail closed)
      const { sourceState, planned } = parseRecordedPlanPayload(event.payload);
      if (planned.plan.planType !== "REGISTRATION") continue;
      if (planned.plan.nodes.some((node) => node.kind === "BROWSER_ACTION"
        && sourceState.actions.some((action) => action.actionId === node.actionId && labelOperatedCheck(sourceState, action)))) return true;
    } catch {
      return true;
    }
  }
  return false;
}

export async function recordedAdapterPlans(tx: Prisma.TransactionClient, runId: string) {
  const events = await tx.platformRunEvent.findMany({ where: { runId, eventType: ADAPTER_RESEARCH_PLAN }, orderBy: { sequence: "asc" } });
  return events.map((event) => parseRecordedPlanPayload(event.payload));
}

export function validateRecordedPlan(raw: PlannedExecution, state: StructuredPageState): PlannedExecution {
  if (!raw || typeof raw !== "object" || !["DETERMINISTIC", "AI"].includes(raw.source)) throw new Error("ADAPTER_RESEARCH_PLAN_INVALID");
  const plan = validateTypedExecutionPlan(raw.plan, state);
  const metrics = raw.metrics;
  if (!metrics || [metrics.plannerCalls, metrics.schemaRepairs, metrics.inputTokens, metrics.outputTokens, metrics.costUsd].some((value) => !Number.isFinite(value) || value < 0)) throw new Error("ADAPTER_RESEARCH_PLAN_METRICS_INVALID");
  if (!Number.isSafeInteger(metrics.plannerCalls) || !Number.isSafeInteger(metrics.schemaRepairs) || !Number.isSafeInteger(metrics.inputTokens) || !Number.isSafeInteger(metrics.outputTokens) || metrics.schemaRepairs > 1) throw new Error("ADAPTER_RESEARCH_PLAN_METRICS_INVALID");
  return Object.freeze({ source: raw.source, plan, metrics: Object.freeze({ ...metrics }) });
}

function parseRecordedPlanPayload(raw: unknown): Readonly<{ sourceState: StructuredPageState; planned: PlannedExecution }> {
  const payload = record(raw);
  if (payload.schemaVersion !== "adapter-research-plan/v1") throw new Error("ADAPTER_RESEARCH_PLAN_EVENT_INVALID");
  const sourceState = parseCanonicalStructuredPageState(payload.sourceState);
  return Object.freeze({ sourceState, planned: validateRecordedPlan(payload.planned, sourceState) });
}

export function materializeIntent(run: any, attempt: any, now: Date): MaterializedPlacementIntent {
  const policy = record(attempt.conveyor.policy);
  const target = attempt.conveyor.targetLink;
  const domain = String(attempt.domain).trim().toLowerCase();
  const approvedPlacement = normalizeApprovedPlacementMaterialization(policy.approvedPlacement, { domain, targetUrl: target.url });
  const base = {
    idempotencyKey: `vnext:${run.intentId}`,
    siteId: run.siteId,
    candidateId: run.candidateId ?? `site:${run.siteId}`,
    domain,
    canonicalOrigin: `https://${domain}`,
    targetLink: {
      id: target.id,
      url: target.url,
      anchor: target.anchor?.trim() || null,
      description: approvedPlacement ? null : target.description?.trim() || null,
      title: approvedPlacement?.title ?? null,
      renderedContent: approvedPlacement?.renderedContent ?? null,
      linkFormat: target.linkFormat,
    },
    ...(approvedPlacement ? { placementApproval: {
      approvalRef: approvedPlacement.approvalRef,
      snapshotHash: approvedPlacement.snapshotHash,
      contentHash: approvedPlacement.contentHash,
      contextUrl: approvedPlacement.contextUrl,
    } } : {}),
    executionGrantId: `jit:${run.id}`,
    policyVersion: run.policyVersion ?? "placement-conveyor-policy-v1",
    releaseSha: trustedReleaseSha(),
    cohortId: run.cohortId,
    createdByRef: attempt.conveyor.createdByUserId ?? "system:placement-conveyor",
    budget: {
      intentUsd: Number(run.budgetMaxUsd),
      cohortUsd: boundedMoney(policy.globalAiBudgetUsd, 1),
      modelRequestUsd: Math.min(.26, boundedMoney(policy.modelRequestUsd, .26)),
    },
  } as const;
  const immutableHash = digest(base);
  return Object.freeze({ ...base, ref: run.intentId as PlacementIntentRef, createdAt: now.toISOString(), immutableHash });
}

export function initialState(ref: FulfillmentRef, intentRef: PlacementIntentRef): InternalFulfillment {
  return Object.freeze({ ref, intentRef, version: 0, milestone: "ACCEPTED", receiptId: `receipt:${digest({ ref, version: 0 })}`, spentUsd: 0, result: null, accountRoute: null, latestPageState: null, accountState: "NONE", placementState: "NONE", credentialRef: null, authStateRef: null, mailboxLeaseRef: null, verificationMailMissing: false, pendingReconciliation: null, candidatePublicUrl: null, traceCandidateRef: null });
}
export function initialWork(state: InternalFulfillment, intent: MaterializedPlacementIntent) { return requestedWork(state, intent, "OBSERVE_CURRENT_STATE"); }
export function requestedWork(
  state: InternalFulfillment,
  intent: MaterializedPlacementIntent,
  kind: WorkKind,
  executionFence?: OrdinaryWork["executionFence"],
  notBefore?: string,
): OrdinaryWork {
  const generation = state.version + 1;
  return Object.freeze({
    ref: workIdentity(state.ref, kind, generation),
    fulfillmentRef: state.ref,
    kind,
    generation,
    policyVersion: intent.policyVersion,
    inputHash: contentHash({
      fulfillmentRef: state.ref,
      eventVersion: state.version,
      kind,
      policyVersion: intent.policyVersion,
      stateReceiptId: state.receiptId,
      ...(notBefore ? { notBefore } : {}),
      ...(executionFence ? { executionFence } : {}),
    }),
    state: "QUEUED",
    deliveryAttempts: 0,
    ...(notBefore ? { notBefore } : {}),
    ...(executionFence ? { executionFence: Object.freeze({ ...executionFence }) } : {}),
  });
}
export function canonicalFact(raw: unknown, workKind: WorkKind): FulfillmentWorkFact {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("FULFILLMENT_WORK_FACT_INVALID");
  let fact = raw as FulfillmentWorkFact;
  let captchaHydration: ReturnType<typeof parseCaptchaDiagnosticProjection> | undefined;
  if (fact.kind === "WORK_STOPPED" && "captchaHydration" in fact) {
    captchaHydration = parseCaptchaDiagnosticProjection(fact.captchaHydration);
    if (!captchaHydration) throw new Error("FULFILLMENT_CAPTCHA_HYDRATION_FACT_INVALID");
  }
  const pageState = "pageState" in fact ? parseCanonicalStructuredPageState(fact.pageState) : undefined;
  if (captchaHydration || pageState) fact = Object.freeze({ ...fact, ...(captchaHydration ? { captchaHydration } : {}), ...(pageState ? { pageState } : {}) });
  // W3 (additive): a VERIFY_EMAIL stop may carry the mail wait's finite diagnostic. It is rebuilt from the allowlist
  // (anything else becomes UNKNOWN, extra keys are dropped) and never refuses the fact; on any other fact it is dropped.
  // Nothing decides on it: the reducer, the diagnosticRef and the blockerCode are exactly what they are without it.
  if ("mailDiagnostic" in fact) {
    const { mailDiagnostic, ...rest } = fact as FulfillmentWorkFact & { mailDiagnostic?: unknown };
    fact = Object.freeze(fact.kind === "WORK_STOPPED" && workKind === "VERIFY_EMAIL" && mailDiagnostic !== undefined
      ? { ...rest, mailDiagnostic: toMailWaitDiagnostic(mailDiagnostic) } as FulfillmentWorkFact
      : rest as FulfillmentWorkFact);
  }
  if (["REGISTRATION_COMPLETED", "CLEAN_LOGIN_COMPLETED"].includes(fact.kind) && !/^fulfillment_auth_[A-Za-z0-9_-]{8,160}$/u.test((fact as Extract<FulfillmentWorkFact, { authStateRef: string }>).authStateRef)) throw new Error("FULFILLMENT_AUTH_STATE_REF_INVALID");
  if (fact.kind === "MUTATION_DISPATCH_UNCERTAIN" && fact.authStateRef !== undefined && fact.authStateRef !== null && !/^fulfillment_auth_[A-Za-z0-9_-]{8,160}$/u.test(fact.authStateRef)) throw new Error("FULFILLMENT_AUTH_STATE_REF_INVALID");
  if (fact.kind === "MUTATION_DISPATCH_UNCERTAIN" && fact.diagnosticRef !== undefined
    && (typeof fact.diagnosticRef !== "string" || !/^[a-z0-9][a-z0-9:_-]{0,159}$/u.test(fact.diagnosticRef))) throw new Error("FULFILLMENT_MUTATION_DIAGNOSTIC_REF_INVALID");
  if (fact.kind === "MUTATION_DISPATCH_NOT_STARTED" && (
    !["REGISTRATION_SUBMIT", "EMAIL_VERIFICATION_SUBMIT", "LOGIN_SUBMIT", "PLACEMENT_WRITE"].includes(fact.operation)
    || !/^[A-Za-z0-9][A-Za-z0-9:._-]{0,159}$/u.test(fact.mutationIntentRef)
    || !["POLICY", "UNSUPPORTED", "TRANSIENT"].includes(fact.disposition)
    || !["NONE", "NEW_INTENT", "RETRY_LATER"].includes(fact.next)
    || typeof fact.diagnosticRef !== "string" || !/^[a-z0-9][a-z0-9:_-]{0,159}$/u.test(fact.diagnosticRef)
  )) throw new Error("FULFILLMENT_MUTATION_NOT_STARTED_FACT_INVALID");
  // Root2692: an optional, finite login-email-confirmation report, only on IDENTITY_DISCOVERY_OBSERVED,
  // CLEAN_LOGIN_COMPLETED or a LOGIN_SUBMIT MUTATION_DISPATCH_UNCERTAIN of a CLEAN_LOGIN work. It is rebuilt by the
  // strict shared parser; anything else (another fact, another work, an unparseable report) is an invalid fact.
  if (Object.prototype.hasOwnProperty.call(fact, "loginEmailConfirmation")) {
    const report = parseLoginEmailConfirmationReport((fact as { loginEmailConfirmation?: unknown }).loginEmailConfirmation);
    if (!report || workKind !== "CLEAN_LOGIN" || !(fact.kind === "IDENTITY_DISCOVERY_OBSERVED" || fact.kind === "CLEAN_LOGIN_COMPLETED"
      || fact.kind === "MUTATION_DISPATCH_UNCERTAIN" && fact.operation === "LOGIN_SUBMIT")) throw new Error("FULFILLMENT_LOGIN_EMAIL_CONFIRMATION_REPORT_INVALID");
    fact = Object.freeze({ ...fact, loginEmailConfirmation: report }) as FulfillmentWorkFact;
  }
  const discoveryKeys = Object.keys(fact).filter((key) => key !== "loginEmailConfirmation").sort().join(",");
  if (fact.kind === "IDENTITY_DISCOVERY_OBSERVED" && (
    !["credentialRef,discoveryRef,freshContextGeneration,kind,mutationIntentRef,outcome,pageState,pages",
      "challengeDiagnostic,credentialRef,discoveryRef,freshContextGeneration,kind,mutationIntentRef,outcome,pageState,pages"].includes(discoveryKeys)
    || typeof fact.discoveryRef !== "string" || !/^account-identity-discovery:[a-f0-9]{64}$/u.test(fact.discoveryRef)
    || typeof fact.credentialRef !== "string" || !/^[A-Za-z0-9][A-Za-z0-9:._-]{0,159}$/u.test(fact.credentialRef)
    || typeof fact.mutationIntentRef !== "string" || !/^[A-Za-z0-9][A-Za-z0-9:._-]{0,159}$/u.test(fact.mutationIntentRef)
    || !Number.isSafeInteger(fact.freshContextGeneration) || !(Object.prototype.hasOwnProperty.call(fact, "challengeDiagnostic")
      ? validateIdentityDiscoveryObservation(fact.outcome, fact.pages, fact.challengeDiagnostic)
      : validateIdentityDiscoveryObservation(fact.outcome, fact.pages))
  )) throw new Error("FULFILLMENT_IDENTITY_DISCOVERY_FACT_INVALID");
  const allowed: Record<WorkKind, string[]> = { OBSERVE_CURRENT_STATE: ["OBSERVATION_COMPLETED", "READONLY_RESEARCH_COMPLETED", "WORK_STOPPED"], CLEAN_LOGIN: ["CLEAN_LOGIN_COMPLETED", "IDENTITY_DISCOVERY_OBSERVED", "EXISTING_ACCOUNT_REJECTED", "MUTATION_DISPATCH_UNCERTAIN", "MUTATION_DISPATCH_NOT_STARTED", "WORK_STOPPED"], REGISTER: ["REGISTRATION_COMPLETED", "MUTATION_DISPATCH_UNCERTAIN", "MUTATION_DISPATCH_NOT_STARTED", "WORK_STOPPED"], VERIFY_EMAIL: ["EMAIL_VERIFICATION_COMPLETED", "MUTATION_DISPATCH_UNCERTAIN", "MUTATION_DISPATCH_NOT_STARTED", "WORK_STOPPED"], PLACE: ["PLACEMENT_COMPLETED", "MUTATION_DISPATCH_UNCERTAIN", "MUTATION_DISPATCH_NOT_STARTED", "WORK_STOPPED"], VERIFY_PUBLIC: ["PUBLIC_VERIFICATION_COMPLETED", "PUBLIC_VERIFICATION_TRANSIENT", "WORK_STOPPED"], RECONCILE: ["RECONCILIATION_COMPLETED", "PUBLIC_VERIFICATION_COMPLETED", "WORK_STOPPED"] };
  if (!allowed[workKind].includes(fact.kind)) throw new Error("FULFILLMENT_WORK_FACT_KIND_INVALID");
  return Object.freeze(fact);
}
export function parseAccepted(input: unknown): AcceptedPayload { const value = record(input); if (value.schemaVersion !== "placement-fulfillment-durable/v1") throw new Error("FULFILLMENT_ACCEPTED_INVALID"); return input as AcceptedPayload; }
export function parseWork(input: unknown): OrdinaryWork {
  const value = record(input);
  if (value.schemaVersion !== "fulfillment-work/v1") throw new Error("FULFILLMENT_WORK_INVALID");
  const work = record(value.work) as OrdinaryWork;
  boundedOpaque(work.ref, "workRef");
  if (work.notBefore !== undefined && (typeof work.notBefore !== "string" || !Number.isFinite(Date.parse(work.notBefore)))) throw new Error("FULFILLMENT_WORK_DUE_TIME_INVALID");
  if (work.executionFence !== undefined) {
    const fence = record(work.executionFence);
    if (Object.keys(fence).sort().join(",") !== "noFollowup,requiredReleaseSha"
      || fence.noFollowup !== true
      || typeof fence.requiredReleaseSha !== "string"
      || !/^[a-f0-9]{40}$/u.test(fence.requiredReleaseSha)) {
      throw new Error("FULFILLMENT_WORK_EXECUTION_FENCE_INVALID");
    }
  }
  return work;
}
export function assertCorrectiveWorkReleaseFence(work: OrdinaryWork, rawWorkerReleaseSha: unknown, rawApiReleaseSha: unknown) {
  if (!work.executionFence) return;
  const workerReleaseSha = typeof rawWorkerReleaseSha === "string" ? rawWorkerReleaseSha.trim() : "";
  const apiReleaseSha = typeof rawApiReleaseSha === "string" ? rawApiReleaseSha.trim() : "";
  if (workerReleaseSha !== work.executionFence.requiredReleaseSha || apiReleaseSha !== work.executionFence.requiredReleaseSha) {
    throw new ConflictException("FULFILLMENT_CORRECTIVE_WORK_RELEASE_MISMATCH");
  }
}
export function parseClaim(input: unknown): ClaimPayload { const value = record(input); if (value.schemaVersion !== "fulfillment-work-claim/v1") throw new Error("FULFILLMENT_CLAIM_INVALID"); return input as ClaimPayload; }
export async function workClaims(tx: Prisma.TransactionClient, runId: string, workRef: string) {
  return tx.platformRunEvent.findMany({ where: { runId, eventType: WORK_CLAIMED, payload: { path: ["workRef"], equals: workRef } }, orderBy: { sequence: "asc" } });
}
export async function workClaimWindow(tx: Prisma.TransactionClient, runId: string, workRef: string) {
  const [claims, renewals, reauthorizations] = await Promise.all([
    workClaims(tx, runId, workRef),
    tx.platformRunEvent.findMany({ where: { runId, eventType: WORK_CLAIM_RENEWED, payload: { path: ["workRef"], equals: workRef } }, orderBy: { sequence: "asc" } }),
    tx.platformRunEvent.findMany({ where: { runId, eventType: RECONCILIATION_REAUTHORIZED, payload: { path: ["workRef"], equals: workRef } }, orderBy: { sequence: "asc" } }),
  ]);
  const reauthorization = reauthorizations.at(-1) ?? null;
  const recovery = reauthorization ? record(reauthorization.payload) : null;
  const reauthorizedAt = recovery?.schemaVersion === "fulfillment-reconciliation-reauthorized/v1"
    && recovery.workRef === workRef && typeof recovery.reauthorizedAt === "string"
    ? Date.parse(recovery.reauthorizedAt)
    : null;
  const recoverySequence = reauthorizedAt !== null && Number.isFinite(reauthorizedAt) ? reauthorization!.sequence : 0;
  const activeClaims = claims.filter((event) => event.sequence > recoverySequence);
  const latestEvent = [...activeClaims, ...renewals.filter((event) => event.sequence > recoverySequence)]
    .sort((left, right) => left.sequence - right.sequence).at(-1);
  return Object.freeze({
    claims,
    latest: latestEvent ? parseClaim(latestEvent.payload) : null,
    startedAt: reauthorizedAt ?? (activeClaims.length ? Date.parse(parseClaim(activeClaims[0]!.payload).claimedAt) : null),
    claimAttemptFloor: recovery && Number.isSafeInteger(recovery.priorClaimAttempt) ? Number(recovery.priorClaimAttempt) : 0,
    maxRecoveryClaims: recovery && Number.isSafeInteger(recovery.maxRecoveryClaims) && Number(recovery.maxRecoveryClaims) === 1 ? 1 : null,
  });
}
export async function latestWorkClaim(tx: Prisma.TransactionClient, runId: string, workRef: string): Promise<ClaimPayload | null> {
  return (await workClaimWindow(tx, runId, workRef)).latest;
}
export function claimMatchesFence(claim: ClaimPayload, work: OrdinaryWork, workerId: string, attempt: any, now: Date, allowedConveyorStatuses: string[]) {
  return claim.workerId === workerId
    && claim.generation === work.generation
    && Date.parse(claim.claimExpiresAt) > now.getTime()
    && attempt?.status === "RUNNING"
    && typeof attempt.leaseOwner === "string"
    && claim.leaseOwner === attempt.leaseOwner
    && claim.leaseGeneration === attempt.leaseGeneration
    && attempt.leaseExpiresAt instanceof Date
    && attempt.leaseExpiresAt > now
    && allowedConveyorStatuses.includes(String(attempt.conveyor?.status));
}
/** Extends only an existing, current read-only closure of a submitted post.
 * It never authorizes another register/login/publish operation. */
export async function pendingPublicVerificationDeadlineTx(tx: Prisma.TransactionClient, attempt: { platformRunId?: string | null; startedAt?: Date | null }, now: Date): Promise<Date | null> {
  if (!attempt.platformRunId || !attempt.startedAt) return null;
  const deadline = new Date(attempt.startedAt.getTime() + MAX_PUBLIC_VERIFICATION_WAIT_MS);
  if (deadline <= now) return null;
  const request = await tx.platformRunEvent.findFirst({ where: { runId: attempt.platformRunId, eventType: WORK_REQUESTED, sourceLane: "VNEXT" }, orderBy: { sequence: "desc" } });
  if (!request) return null;
  const work = parseWork(request.payload);
  if (!["VERIFY_PUBLIC", "RECONCILE"].includes(work.kind) || work.executionFence?.noFollowup) return null;
  if (await tx.platformRunEvent.findUnique({ where: { id: settledEventId(work.ref) } })) return null;
  const event = await tx.platformRunEvent.findFirst({ where: { runId: attempt.platformRunId, eventType: STATE, sourceLane: "VNEXT", payload: { path: ["fulfillmentRef"], equals: work.fulfillmentRef } }, orderBy: { sequence: "desc" } });
  if (!event) return null;
  const state = parseStatePayload(event.payload, work.fulfillmentRef);
  const verification = work.kind === "VERIFY_PUBLIC" && state.placementState === "PERSISTED" && !state.pendingReconciliation;
  const reconciliation = work.kind === "RECONCILE" && state.pendingReconciliation === "PLACEMENT_WRITE"
    && ["INTENT_PREPARED", "DISPATCHED", "PERSISTED"].includes(state.placementState);
  if (state.result || !verification && !reconciliation || !state.candidatePublicUrl || work.generation !== state.version + 1) return null;
  return deadline;
}

export async function renewFulfillmentAttemptLease(
  tx: Prisma.TransactionClient,
  attempt: any,
  now: Date,
  staleCode: string,
  reconciliationDeadline?: Date,
) {
  if (!attempt?.id || attempt.status !== "RUNNING" || !attempt.startedAt || !attempt.leaseOwner || !Number.isSafeInteger(attempt.leaseGeneration)
    || !attempt.leaseExpiresAt || attempt.leaseExpiresAt <= now) throw new ConflictException(staleCode);
  const deadline = Math.max(
    attempt.startedAt.getTime() + MAX_FULFILLMENT_ATTEMPT_AGE_MS,
    reconciliationDeadline?.getTime() ?? 0,
  );
  const leaseExpiresAt = new Date(Math.min(Math.max(attempt.leaseExpiresAt.getTime(), now.getTime() + FULFILLMENT_ATTEMPT_LEASE_MS), deadline));
  if (leaseExpiresAt <= now) throw new ConflictException(staleCode);
  if (leaseExpiresAt.getTime() === attempt.leaseExpiresAt.getTime()) return leaseExpiresAt;
  const updated = await tx.placementConveyorAttempt.updateMany({
    where: { id: attempt.id, status: "RUNNING", leaseOwner: attempt.leaseOwner, leaseGeneration: attempt.leaseGeneration, leaseExpiresAt: attempt.leaseExpiresAt },
    data: { leaseExpiresAt },
  });
  if (!updated.count) throw new ConflictException(staleCode);
  return leaseExpiresAt;
}
export function parseStatePayload(input: unknown, ref: FulfillmentRef): InternalFulfillment { const value = record(input); if (value.schemaVersion !== "placement-fulfillment-state/v1" || value.fulfillmentRef !== ref) throw new Error("FULFILLMENT_STATE_INVALID"); return value.state as InternalFulfillment; }
export function parseSettled(input: unknown): FulfillmentView { const value = record(input); if (value.schemaVersion !== "fulfillment-work-settlement/v1" || !value.view) throw new Error("FULFILLMENT_SETTLEMENT_INVALID"); return value.view as FulfillmentView; }
export type ActiveCrashRecoveryMutation = Readonly<{
  id: string;
  runId: string;
  siteId: string;
  fulfillmentRef: string;
  /** Crash recovery reconciles a work's own stage operation; the login e-mail confirmation (Root2692) is never one. */
  operation: Exclude<ExecutionOperation, "LOGIN_EMAIL_CONFIRMATION_SUBMIT">;
  observationId: string | null;
  currentEvidenceHash: string | null;
  status: string;
  createdAt: Date;
}>;
type CrashRecoveryContext = Readonly<{
  mutation: ActiveCrashRecoveryMutation;
  state: InternalFulfillment;
  uncertainFact: Extract<FulfillmentWorkFact, { kind: "MUTATION_DISPATCH_UNCERTAIN" }>;
}>;
export async function activeCrashRecoveryMutation(tx: Prisma.TransactionClient, work: OrdinaryWork): Promise<ActiveCrashRecoveryMutation | null> {
  const operation = mutationOperationForWork(work.kind);
  if (!operation) return null;
  return tx.placementMutationIntent.findFirst({
    where: { fulfillmentRef: work.fulfillmentRef, operation, sourceLane: "VNEXT", status: { in: ["PREPARED", "DISPATCHED", "RECONCILIATION_REQUIRED"] } },
    orderBy: { mutationGeneration: "desc" },
    select: { id: true, runId: true, siteId: true, fulfillmentRef: true, operation: true, observationId: true, currentEvidenceHash: true, status: true, createdAt: true },
  }) as Promise<ActiveCrashRecoveryMutation | null>;
}
export async function isExactAllocatedRegistrationReconciliation(
  tx: Prisma.TransactionClient,
  runId: string,
  work: OrdinaryWork,
  state: InternalFulfillment,
  credentialRef: string,
  siteId: string,
) {
  if (work.kind !== "RECONCILE" || state.pendingReconciliation !== "REGISTRATION_SUBMIT"
    || state.credentialRef !== credentialRef) return false;
  const settlements = await tx.platformRunEvent.findMany({
    where: { runId, eventType: WORK_SETTLED },
    orderBy: { sequence: "desc" },
    take: 20,
  });
  const fact = settlements.map((event) => record(record(event.payload).fact)).find((candidate) =>
    candidate.kind === "MUTATION_DISPATCH_UNCERTAIN"
    && candidate.operation === "REGISTRATION_SUBMIT"
    && candidate.credentialRef === credentialRef
    && (candidate.mailboxLeaseRef ?? null) === (state.mailboxLeaseRef ?? null)
    && record(candidate.pageState).observationId === state.latestPageState?.observationId
    && typeof candidate.mutationIntentRef === "string");
  if (!fact) return false;
  const mutation = await tx.placementMutationIntent.findUnique({ where: { id: String(fact.mutationIntentRef) } });
  return Boolean(mutation
    && mutation.runId === runId
    && mutation.fulfillmentRef === work.fulfillmentRef
    && mutation.siteId === siteId
    && mutation.operation === "REGISTRATION_SUBMIT"
    && mutation.sourceLane === "VNEXT"
    && mutation.status === "RECONCILIATION_REQUIRED");
}
export async function buildCrashRecoveryContext(
  tx: Prisma.TransactionClient,
  run: { id: string },
  work: OrdinaryWork,
  state: InternalFulfillment,
  mutation: ActiveCrashRecoveryMutation,
): Promise<CrashRecoveryContext> {
  if (mutation.runId !== run.id || mutation.fulfillmentRef !== work.fulfillmentRef || state.result || state.pendingReconciliation) {
    throw new ConflictException("MUTATION_CRASH_RECOVERY_SCOPE_INVALID");
  }
  const evidence = await tx.platformRunEvent.findFirst({
    where: { runId: run.id, eventType: "STRUCTURED_PAGE_STATE", payload: { path: ["observationId"], equals: mutation.observationId ?? "" } },
    orderBy: { sequence: "desc" },
  });
  const pageState = evidence ? parseCanonicalStructuredPageState(evidence.payload) : null;
  if (!pageState || pageState.hashes.executionStateHash !== mutation.currentEvidenceHash || pageState.site.siteId !== mutation.siteId) {
    throw new ConflictException("MUTATION_CRASH_RECOVERY_EVIDENCE_INVALID");
  }
  let credentialRef = state.credentialRef;
  let mailboxLeaseRef = state.mailboxLeaseRef;
  if (!credentialRef && mutation.operation === "REGISTRATION_SUBMIT") {
    const credentials = await tx.siteAccountCredential.findMany({
      where: { runId: run.id, intentId: work.fulfillmentRef, siteId: mutation.siteId, status: { in: ["allocated", "submitted", "confirmed"] } },
      orderBy: { createdAt: "desc" },
      take: 2,
      select: { id: true, emailAccountId: true, registrationPlanHash: true },
    });
    if (credentials.length !== 1) throw new ConflictException("MUTATION_CRASH_RECOVERY_CREDENTIAL_NOT_UNIQUE");
    credentialRef = credentials[0]!.id;
    if (!mailboxLeaseRef && credentials[0]!.emailAccountId && credentials[0]!.registrationPlanHash) {
      const mail = await tx.registrationMailReservationLifecycle.findMany({
        where: { receipt: { siteId: mutation.siteId, emailAccountId: credentials[0]!.emailAccountId, registrationPlanHash: credentials[0]!.registrationPlanHash } },
        orderBy: { createdAt: "desc" },
        take: 2,
        select: { id: true },
      });
      if (mail.length === 1) mailboxLeaseRef = mail[0]!.id;
    }
  }
  const authStateRef = state.authStateRef ?? (credentialRef ? deterministicFulfillmentAuthStateRef(work.fulfillmentRef, mutation.siteId, credentialRef) : null);
  const patchedState = Object.freeze({
    ...state,
    latestPageState: pageState,
    credentialRef,
    authStateRef,
    mailboxLeaseRef,
    pendingReconciliation: mutation.operation,
  });
  const uncertainFact = Object.freeze({
    kind: "MUTATION_DISPATCH_UNCERTAIN" as const,
    operation: mutation.operation,
    pageState,
    mutationIntentRef: mutation.id,
    credentialRef,
    mailboxLeaseRef,
    publicUrl: state.candidatePublicUrl,
    authStateRef,
  });
  return Object.freeze({ mutation, state: patchedState, uncertainFact });
}
function mutationOperationForWork(kind: WorkKind): Exclude<ExecutionOperation, "LOGIN_EMAIL_CONFIRMATION_SUBMIT"> | null {
  return ({ REGISTER: "REGISTRATION_SUBMIT", VERIFY_EMAIL: "EMAIL_VERIFICATION_SUBMIT", CLEAN_LOGIN: "LOGIN_SUBMIT", PLACE: "PLACEMENT_WRITE" } as Partial<Record<WorkKind, Exclude<ExecutionOperation, "LOGIN_EMAIL_CONFIRMATION_SUBMIT">>>)[kind] ?? null;
}
function deterministicFulfillmentAuthStateRef(fulfillmentRef: string, siteId: string, credentialRef: string) {
  return `fulfillment_auth_${createHash("sha256").update(`${fulfillmentRef}|${siteId}|${credentialRef}`).digest("hex").slice(0, 40)}`;
}
export function submittedRegistrationAuthRecoverySource(credential: Readonly<{
  id: string;
  siteId: string;
  status: string;
  mutationIntentId: string | null;
  firstSubmittedAt: Date | null;
}>, mutation: Readonly<{
  id: string;
  siteId: string;
  fulfillmentRef: string;
  operation: string;
  status: string;
  dispatchedAt: Date | null;
  dispatchReceiptRef: string | null;
}> | null) {
  if (credential.status !== "submitted" || !credential.firstSubmittedAt || !credential.mutationIntentId
    || !mutation || mutation.id !== credential.mutationIntentId || mutation.siteId !== credential.siteId
    || mutation.operation !== "REGISTRATION_SUBMIT" || !["RECONCILIATION_REQUIRED"].includes(mutation.status)
    || !mutation.dispatchedAt || mutation.dispatchReceiptRef !== canonicalMutationDispatchReceiptRef(mutation.id)) return null;
  return Object.freeze({
    authStateRef: deterministicFulfillmentAuthStateRef(mutation.fulfillmentRef, credential.siteId, credential.id),
    fulfillmentRef: mutation.fulfillmentRef,
  });
}
export function workContext(state: InternalFulfillment): FulfillmentWorkContext { return { milestone: state.milestone, version: state.version, accountRoute: state.accountRoute, accountState: state.accountState, placementState: state.placementState, latestPageState: state.latestPageState, credentialRef: state.credentialRef, authStateRef: state.authStateRef, mailboxLeaseRef: state.mailboxLeaseRef, verificationMailMissing: state.verificationMailMissing ?? false, automaticRecovery: state.automaticRecovery, recoveryAttempts: state.recoveryAttempts, pendingReconciliation: state.pendingReconciliation, candidatePublicUrl: state.candidatePublicUrl }; }
export function toView(state: InternalFulfillment): FulfillmentView { return state.result ? Object.freeze({ state: "SETTLED", ref: state.ref, receiptId: state.receiptId, spentUsd: state.spentUsd, result: state.result }) : Object.freeze({ state: "PROCESSING", ref: state.ref, milestone: state.milestone, receiptId: state.receiptId, spentUsd: state.spentUsd }); }
export function platformStatus(state: InternalFulfillment): PlatformRunStatus { if (state.result?.kind === "VERIFIED_PUBLIC") return "LIVE"; if (isAccountRecoveryConfirmed(state)) return "ACCOUNT_PROVEN"; if (state.result?.kind === "READONLY_RESEARCH_COMPLETE") return "READONLY_DISCOVERY_COMPLETE"; if (state.result?.kind === "ACCOUNT_PROVEN") return "ACCOUNT_PROVEN"; if (state.result) return state.result.disposition === "HUMAN_REQUIRED" ? "HUMAN_REQUIRED" : "FAILED"; if (["ACCOUNT_PROVEN", "ACCOUNT_NOT_REQUIRED"].includes(state.milestone)) return "ACCOUNT_PROVEN"; if (state.milestone === "PLACEMENT_DISPATCHED") return "PLACEMENT_SUBMITTED"; if (state.milestone === "OBSERVED") return "ANALYZING"; return "DISCOVERED"; }
const PROJECT_CONVEYOR_TRANSIENT_RETRY_MAX_ATTEMPTS = 6 as const;
/** Upper bound accepted for the optional per-conveyor cap. A cap may only ever tighten the default. */
export const MAX_TOTAL_ATTEMPTS_PER_DOMAIN = PROJECT_CONVEYOR_TRANSIENT_RETRY_MAX_ATTEMPTS;

/**
 * The cap a conveyor RECORDED, or null when it recorded none.
 *
 * null is meaningfully different from the default: a caller that must not change behaviour for conveyors written
 * before this field existed has to be able to tell "no cap" from "the usual bound", and only this function can.
 *
 * Readable policy object, key absent => null. Old records land here, so nothing about them changes.
 * Key present and a valid integer in [1, MAX_TOTAL_ATTEMPTS_PER_DOMAIN] => that value.
 * Key present but malformed (string, float, zero, negative, out of range, object, NaN) => FAIL CLOSED at 1.
 * Policy that is not a readable object at all (null, array, string, number, missing from the query) => FAIL CLOSED
 * at 1. We cannot tell whether such a record carried a cap, and a policy we cannot read must never be assumed
 * permissive. The cost is that an operator retry on a conveyor with a corrupt policy is refused; that record is
 * already broken and refusing is the safe direction. Note this branch sits BEHIND the settlement's own policy parser,
 * which throws "object expected" on the same input, so it is not what stops a successor on the automatic path; it is
 * what keeps the answer safe for any caller that reaches here first.
 */
export function recordedMaxTotalAttempts(policy: unknown): number | null {
  if (!policy || typeof policy !== "object" || Array.isArray(policy)) return 1;
  const raw = (policy as Record<string, unknown>).maxTotalAttemptsPerDomain;
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 1 || raw > MAX_TOTAL_ATTEMPTS_PER_DOMAIN) return 1;
  return raw;
}

/** The cap to enforce on the automatic transient-retry path, where "no cap recorded" means the pre-existing bound. */
export function effectiveMaxTotalAttempts(policy: unknown): number {
  return recordedMaxTotalAttempts(policy) ?? PROJECT_CONVEYOR_TRANSIENT_RETRY_MAX_ATTEMPTS;
}

export function shouldRetrySubmittedEmailDelivery(
  attempt: { conveyor: { projectRunId: string | null; policy?: unknown }; attemptNumber: number; registrationSubmits: number; placementWrites: number; verifiedPublic: boolean },
  state: InternalFulfillment,
) {
  const registrationSubmits = Number(attempt.registrationSubmits ?? 0);
  const maxAttempts = "policy" in attempt.conveyor
    ? effectiveMaxTotalAttempts(attempt.conveyor.policy)
    : PROJECT_CONVEYOR_TRANSIENT_RETRY_MAX_ATTEMPTS;
  if (!attempt.conveyor.projectRunId || attempt.attemptNumber >= maxAttempts || attempt.placementWrites > 0 || attempt.verifiedPublic) return false;
  if (state.result?.kind !== "STOPPED") return false;
  if (registrationSubmits >= 1) {
    // D-U7 (lead decision, D20): an e-mail verification failure after a submitted registration never queues a second
    // registration on the site, whose account may exist: not for mail that never arrived
    // (no_related_verification_message), not after the missing-mail probe proved no activation
    // (fresh-login-effect-absent-after-missing-verification-mail), and not for our own broken mailbox
    // (imap_auth_failed), with or without the verification_mailbox_timeout: prefix. Those were the only diagnostics
    // that queued one after a submit, so none does now; the stop is final on the same attempt.
    return false;
  }
  return registrationSubmits === 0 && state.result.diagnosticRef === "captcha:dispatch_uncertain";
}

export function proxyBinding(leaseId: string, endpoint: { id: string; secretRef: string | null; protocol: string; host: string; port: number }) {
  return Object.freeze({ proxyEndpointId: endpoint.id, leaseId, secretRef: endpoint.secretRef, protocol: endpoint.protocol, host: endpoint.host, port: endpoint.port });
}

export async function assertFulfillmentProxyCostLineageTx(tx: Prisma.TransactionClient, proxy: ReturnType<typeof proxyBinding>, quote: ProjectProviderCostQuote) {
  const endpoint = await tx.proxyEndpoint.findUnique({ where: { id: proxy.proxyEndpointId }, include: { pool: { select: { id: true, costModel: true, perUseCostUsd: true, perUseSafeMaximumUsd: true, updatedAt: true } } } });
  if (!endpoint?.pool || !proxyPoolCostQuoteMatches(quote, endpoint.pool)) {
    throw new ConflictException("FULFILLMENT_PROXY_COST_LINEAGE_INVALID");
  }
}

export function projectProxyPoolId(quote: ProjectProviderCostQuote | null) {
  const prefix = "proxy-pool:";
  const supported = quote?.state === "FREE" && quote.basis === "explicit_free_pool"
    || quote?.state === "KNOWN" && quote.basis === "explicit_pool_per_use_tariff";
  if (!quote || quote.category !== "proxy" || !supported
    || !quote.provider.startsWith(prefix) || quote.provider.length <= prefix.length) {
    throw new ConflictException("PROJECT_PROXY_COST_QUOTE_INVALID");
  }
  return quote.provider.slice(prefix.length);
}

export async function accountFulfillmentProviderCostTx(
  tx: Prisma.TransactionClient,
  budgets: PrismaBudgetLedger | undefined,
  run: { id: string; budgetMaxUsd: unknown; cohortId?: string | null; policyVersion?: string | null },
  attempt: { conveyor: { policy: unknown } },
  work: Pick<OrdinaryWork, "fulfillmentRef">,
  quote: ProjectProviderCostQuote | null,
  operation: "EXECUTION_ROUTE" | "PROXY_USE" | "CAPTCHA_SOLVE",
  reservationKey: string,
  providerRequestId: string | null,
  options: Readonly<{ ordinal?: number; amountUsd?: number; units?: Record<string, number> }> = {},
) {
  const reservation = await reserveFulfillmentProviderCostTx(tx, budgets, run, attempt, work, quote, operation, reservationKey, options);
  if (!reservation || !quote) return;
  const amountUsd = options.amountUsd ?? (operation === "PROXY_USE" ? quote.expectedUsd : quote.safeMaximumUsd!);
  await budgets!.commitTx(tx, {
    reservationKey,
    actualUsd: amountUsd,
    inputTokens: 0,
    outputTokens: 0,
    ...(providerRequestId ? { providerRequestId } : {}),
    usageReceipt: {
      costCategory: quote.category,
      provider: quote.provider,
      sku: quote.sku,
      tariffVersion: quote.tariffVersion,
      basis: quote.basis,
      state: quote.state,
      units: options.units ?? { routes: 1 },
      billable: options.amountUsd !== undefined
        ? "provider_receipt"
        : operation === "PROXY_USE" ? "configured_per_use_tariff" : "operator_safe_maximum",
    },
  });
}

export async function reserveFulfillmentProviderCostTx(
  tx: Prisma.TransactionClient,
  budgets: PrismaBudgetLedger | undefined,
  run: { id: string; budgetMaxUsd: unknown; cohortId?: string | null; policyVersion?: string | null },
  attempt: { conveyor: { policy: unknown } },
  work: Pick<OrdinaryWork, "fulfillmentRef">,
  quote: ProjectProviderCostQuote | null,
  operation: "EXECUTION_ROUTE" | "PROXY_USE" | "CAPTCHA_SOLVE",
  reservationKey: string,
  options: Readonly<{ ordinal?: number; amountUsd?: number }> = {},
) {
  if (!quote || quote.state === "FREE") return null;
  if (!budgets) throw new ConflictException("PROVIDER_COST_LEDGER_UNAVAILABLE");
  if (quote.state === "UNKNOWN" || quote.safeMaximumUsd === null) throw new ConflictException(`PROVIDER_COST_UNKNOWN_${quote.category.toUpperCase()}`);
  const amountUsd = options.amountUsd ?? quote.safeMaximumUsd;
  if (!Number.isFinite(amountUsd) || amountUsd < 0 || amountUsd > quote.safeMaximumUsd) throw new ConflictException("PROVIDER_COST_QUOTE_AMOUNT_INVALID");
  const policy = record(attempt.conveyor.policy);
  const budgetLimitUsd = boundedMoney(policy.perDomainAiBudgetUsd, boundedMoney(run.budgetMaxUsd, 1));
  const budgetScopeLimitUsd = boundedMoney(policy.globalAiBudgetUsd, budgetLimitUsd);
  return budgets.reserveTx(tx, {
    intentRef: work.fulfillmentRef,
    runId: run.id,
    ...(run.cohortId ? { cohortId: run.cohortId } : {}),
    budgetScopeRef: run.cohortId ?? work.fulfillmentRef,
    operation,
    provider: quote.provider,
    ordinal: options.ordinal ?? 1,
    policyVersion: run.policyVersion ?? "placement-conveyor-policy-v1",
    reservationKey,
    projectedUsd: amountUsd,
    costState: quote.state,
    budgetLimitUsd,
    budgetScopeLimitUsd,
    requestCeilingUsd: Math.max(.000001, amountUsd),
  });
}

export function captchaRevealAuthorizationPayload(input: unknown, revealRef: string) {
  const value = record(input);
  if (value.schemaVersion !== "fulfillment-captcha-reveal-authorization/v1"
    || typeof value.fulfillmentRef !== "string" || typeof value.workRef !== "string" || typeof value.workerId !== "string"
    || typeof value.observationId !== "string" || typeof value.semanticStateHash !== "string" || !/^sha256:[a-f0-9]{64}$/u.test(value.semanticStateHash)
    || typeof value.hydrationBindingNonceHash !== "string" || !/^sha256:[a-f0-9]{64}$/u.test(value.hydrationBindingNonceHash)) {
    throw new ConflictException("CAPTCHA_REVEAL_REPLAY_REQUIRES_RECONCILIATION");
  }
  return Object.freeze({
    schemaVersion: "fulfillment-captcha-reveal-authorization/v1" as const,
    authorized: true as const,
    revealRef,
    fulfillmentRef: boundedRef(value.fulfillmentRef, "fulfillmentRef"),
    workRef: boundedOpaque(value.workRef, "workRef"),
    workerId: boundedOpaque(value.workerId, "workerId"),
    observationId: boundedOpaque(value.observationId, "observationId"),
    semanticStateHash: value.semanticStateHash,
    hydrationBindingNonceHash: value.hydrationBindingNonceHash,
  });
}

export function captchaRevealSettlementInput(rawWorkerId: unknown, rawInput: unknown) {
  const value = record(rawInput);
  const outcomes = ["ARTIFACT_READY", "NO_ARTIFACT", "UNSUPPORTED", "DISPATCH_AMBIGUOUS"] as const;
  if (Object.keys(value).some((key) => !["workerId", "revealRef", "hydrationRef", "outcome", "diagnosticCode", "diagnosticDetails", "artifact"].includes(key))
    || typeof rawWorkerId !== "string" || !/^[A-Za-z0-9_-]{1,160}$/u.test(rawWorkerId)
    || value.workerId !== undefined && value.workerId !== rawWorkerId
    || typeof value.revealRef !== "string" || !/^[A-Za-z0-9_-]{1,160}$/u.test(value.revealRef)
    || value.hydrationRef !== undefined && (typeof value.hydrationRef !== "string" || !/^[A-Za-z0-9_-]{1,160}$/u.test(value.hydrationRef))
    || value.diagnosticCode !== undefined && (typeof value.diagnosticCode !== "string" || !/^[A-Z][A-Z0-9_]{2,120}$/u.test(value.diagnosticCode))
    || !outcomes.includes(value.outcome as typeof outcomes[number])) {
    throw new ConflictException("CAPTCHA_REVEAL_SETTLEMENT_INPUT_INVALID");
  }
  let artifact: CaptchaChallengeArtifact | undefined;
  if (value.artifact !== undefined) {
    try { artifact = parseCaptchaChallengeArtifact(value.artifact); }
    catch { throw new ConflictException("CAPTCHA_REVEAL_ARTIFACT_INVALID"); }
  }
  const diagnosticDetails = value.diagnosticDetails === undefined
    ? undefined
    : captchaBoundedVisualRejectionDetails(value.diagnosticDetails);
  const diagnosticOutcomeValid = !diagnosticDetails
    || value.diagnosticCode === "CAPTCHA_POST_HYDRATION_VISUAL_REJECTED" && value.outcome === "NO_ARTIFACT"
    || value.diagnosticCode === "CAPTCHA_INSTRUCTION_INCOMPLETE" && value.outcome === "UNSUPPORTED";
  if ((value.outcome === "ARTIFACT_READY") !== Boolean(artifact)
    || value.outcome === "ARTIFACT_READY" && (value.diagnosticCode !== undefined || diagnosticDetails !== undefined)
    || value.diagnosticCode === "CAPTCHA_INSTRUCTION_INCOMPLETE" && value.outcome !== "UNSUPPORTED"
    || value.diagnosticCode === "CAPTCHA_POST_HYDRATION_VISUAL_REJECTED" && value.outcome !== "NO_ARTIFACT"
    || diagnosticDetails && !["CAPTCHA_POST_HYDRATION_VISUAL_REJECTED", "CAPTCHA_INSTRUCTION_INCOMPLETE"].includes(String(value.diagnosticCode))
    || value.diagnosticCode === "CAPTCHA_POST_HYDRATION_VISUAL_REJECTED" && !diagnosticDetails
    || diagnosticDetails && (!diagnosticOutcomeValid || typeof value.hydrationRef !== "string")) {
    throw new ConflictException("CAPTCHA_REVEAL_SETTLEMENT_INPUT_INVALID");
  }
  return Object.freeze({
    workerId: rawWorkerId,
    revealRef: value.revealRef,
    ...(typeof value.hydrationRef === "string" ? { hydrationRef: value.hydrationRef } : {}),
    outcome: value.outcome as typeof outcomes[number],
    ...(typeof value.diagnosticCode === "string" ? { diagnosticCode: value.diagnosticCode } : {}),
    ...(diagnosticDetails ? { diagnosticDetails } : {}),
    ...(artifact ? { artifact } : {}),
  });
}

export function captchaRevealSettlementPayload(input: unknown, artifactRef: string) {
  const value = record(input);
  let parsed: ReturnType<typeof captchaRevealSettlementInput>;
  try {
    parsed = captchaRevealSettlementInput(value.workerId, {
      revealRef: value.revealRef,
      ...(value.hydrationRef === undefined ? {} : { hydrationRef: value.hydrationRef }),
      outcome: value.outcome,
      ...(value.diagnosticCode === undefined ? {} : { diagnosticCode: value.diagnosticCode }),
      ...(value.diagnosticDetails === undefined ? {} : { diagnosticDetails: value.diagnosticDetails }),
      ...(value.artifact === undefined ? {} : { artifact: value.artifact }),
    });
  } catch {
    throw new ConflictException("CAPTCHA_REVEAL_SETTLEMENT_REPLAY_REQUIRES_RECONCILIATION");
  }
  if (value.schemaVersion !== "fulfillment-captcha-reveal-settlement/v1"
    || typeof value.workRef !== "string" || typeof value.fulfillmentRef !== "string") {
    throw new ConflictException("CAPTCHA_REVEAL_SETTLEMENT_REPLAY_REQUIRES_RECONCILIATION");
  }
  return Object.freeze({
    artifactRef,
    ...parsed,
    workRef: boundedOpaque(value.workRef, "workRef"),
    fulfillmentRef: boundedRef(value.fulfillmentRef, "fulfillmentRef"),
  });
}

function captchaBoundedVisualRejectionDetails(input: unknown) {
  try {
    return parseCaptchaBoundedVisualRejectionDetails(input);
  } catch {
    throw new ConflictException("CAPTCHA_REVEAL_DIAGNOSTIC_INVALID");
  }
}

export function captchaSolverAuthorizationInput(rawInput: unknown) {
  const value = record(rawInput);
  if (Object.keys(value).some((key) => !["workerId", "pageState", "artifactRef"].includes(key))
    || typeof value.workerId !== "string" || !/^[A-Za-z0-9_-]{1,160}$/u.test(value.workerId)
    || typeof value.artifactRef !== "string" || !/^[A-Za-z0-9_-]{1,160}$/u.test(value.artifactRef)) {
    throw new ConflictException("CAPTCHA_AUTHORIZATION_INPUT_INVALID");
  }
  let pageState: StructuredPageState;
  try { pageState = parseCanonicalStructuredPageState(value.pageState); }
  catch { throw new ConflictException("CAPTCHA_AUTHORIZATION_INPUT_INVALID"); }
  return Object.freeze({ workerId: value.workerId, pageState, artifactRef: value.artifactRef });
}

export function captchaAuthorizationPayload(input: unknown, authorizationRef: string, expectedKind?: CaptchaChallengeKind, expectedBindingHash?: string | null, expectedArtifactRef?: string) {
  const value = record(input);
  const legacy = value.schemaVersion === "fulfillment-captcha-authorization/v2";
  const hydrated = value.schemaVersion === "fulfillment-captcha-authorization/v5";
  const artifactBacked = value.schemaVersion === "fulfillment-captcha-authorization/v6";
  const bound = value.schemaVersion === "fulfillment-captcha-authorization/v4" || hydrated || artifactBacked && value.captchaBindingHash !== undefined;
  const captchaKind = legacy ? null : parsedCaptchaKind(value.captchaKind);
  const captchaBindingHash = bound ? parsedCaptchaBindingHash(value.captchaBindingHash) : null;
  const captchaHydrationRequestFingerprint = hydrated ? parsedCaptchaHydrationRequestFingerprint(value.captchaHydrationRequestFingerprint) : null;
  const artifactRef = artifactBacked && typeof value.artifactRef === "string" ? boundedOpaque(value.artifactRef, "artifactRef") : null;
  if (!legacy && value.schemaVersion !== "fulfillment-captcha-authorization/v3" && !bound && !artifactBacked
    || typeof value.fulfillmentRef !== "string" || typeof value.workRef !== "string" || typeof value.workerId !== "string"
    || artifactBacked && !artifactRef
    || !Number.isSafeInteger(value.ordinal) || value.ordinal < 1 || !Number.isSafeInteger(value.maxSolves) || value.maxSolves < value.ordinal
    || !["capmonster", "capguru", "rucaptcha"].includes(String(value.provider))
    || typeof value.reservationKey !== "string" || !Number.isFinite(value.safeMaximumUsd) || value.safeMaximumUsd <= 0) {
    throw new ConflictException("CAPTCHA_AUTHORIZATION_REPLAY_REQUIRES_RECONCILIATION");
  }
  if (expectedKind && captchaKind !== expectedKind) throw new ConflictException("CAPTCHA_AUTHORIZATION_KIND_MISMATCH");
  if (expectedBindingHash !== undefined && captchaBindingHash !== expectedBindingHash) throw new ConflictException("CAPTCHA_AUTHORIZATION_BINDING_MISMATCH");
  if (expectedArtifactRef !== undefined && artifactRef !== expectedArtifactRef) throw new ConflictException("CAPTCHA_AUTHORIZATION_ARTIFACT_MISMATCH");
  return Object.freeze({
    schemaVersion: value.schemaVersion as "fulfillment-captcha-authorization/v2" | "fulfillment-captcha-authorization/v3" | "fulfillment-captcha-authorization/v4" | "fulfillment-captcha-authorization/v5" | "fulfillment-captcha-authorization/v6",
    authorized: true as const,
    authorizationRef,
    fulfillmentRef: boundedRef(value.fulfillmentRef, "fulfillmentRef"),
    workRef: boundedOpaque(value.workRef, "workRef"),
    workerId: boundedOpaque(value.workerId, "workerId"),
    ordinal: Number(value.ordinal),
    maxSolves: Number(value.maxSolves),
    provider: value.provider as "capmonster" | "capguru" | "rucaptcha",
    ...(captchaKind ? { captchaKind } : {}),
    ...(captchaBindingHash ? { captchaBindingHash } : {}),
    ...(captchaHydrationRequestFingerprint ? { captchaHydrationRequestFingerprint } : {}),
    ...(artifactRef ? { artifactRef } : {}),
    reservationKey: boundedRef(value.reservationKey, "reservationKey"),
    safeMaximumUsd: boundedCaptchaCost(value.safeMaximumUsd),
  });
}

export function captchaAuthorizationHistoryPayload(input: unknown, authorizationRef: string) {
  const value = record(input);
  if (value.schemaVersion !== "fulfillment-captcha-authorization/v1") return captchaAuthorizationPayload(input, authorizationRef);
  if (typeof value.fulfillmentRef !== "string" || typeof value.workRef !== "string" || typeof value.observationId !== "string"
    || typeof value.semanticStateHash !== "string" || !/^sha256:[a-f0-9]{64}$/u.test(value.semanticStateHash)
    || !Number.isSafeInteger(value.ordinal) || Number(value.ordinal) < 1) {
    throw new ConflictException("CAPTCHA_AUTHORIZATION_REPLAY_REQUIRES_RECONCILIATION");
  }
  return Object.freeze({
    schemaVersion: "fulfillment-captcha-authorization/v1" as const,
    authorizationRef,
    fulfillmentRef: boundedRef(value.fulfillmentRef, "fulfillmentRef"),
    workRef: boundedOpaque(value.workRef, "workRef"),
    observationId: boundedOpaque(value.observationId, "observationId"),
    semanticStateHash: value.semanticStateHash,
    ordinal: Number(value.ordinal),
  });
}

export function parseCaptchaVerificationCallback<T>(parse: (input: unknown) => T, input: unknown): T {
  try { return parse(input); } catch { throw new ConflictException("CAPTCHA_VERIFICATION_INPUT_INVALID"); }
}
export function captchaVerificationDispatchRef(authorizationRef: string) { return `captcha_verification_dispatched_${digest({ authorizationRef })}`; }
export function captchaVerificationSettlementRef(verificationRef: string) { return `captcha_verification_settled_${digest({ verificationRef })}`; }
export function captchaVerificationDispatchPayload(input: unknown) {
  const value = record(input);
  if (Object.keys(value).sort().join(",") !== "expiresAt,fulfillmentRef,input,schemaVersion,workRef"
    || value.schemaVersion !== "fulfillment-captcha-verification-dispatch/v1") throw new ConflictException("CAPTCHA_VERIFICATION_RECONCILIATION_REQUIRED");
  const parsed = parseCaptchaVerificationCallback(parseCaptchaVerificationAuthorizationInput, value.input);
  parseCaptchaVerificationCallback(parseCaptchaVerificationAuthorizationResponse, {
    authorized: true, dispatch: "CREATED", verificationRef: captchaVerificationDispatchRef(parsed.authorizationRef), expiresAt: value.expiresAt,
  });
  return { workRef: boundedOpaque(value.workRef, "workRef"), fulfillmentRef: boundedRef(value.fulfillmentRef, "fulfillmentRef"), input: parsed, expiresAt: value.expiresAt as string };
}
export function captchaVerificationSettlementPayload(input: unknown) {
  const value = record(input);
  if (Object.keys(value).sort().join(",") !== "authorizationRef,fulfillmentRef,outcome,schemaVersion,verificationRef,workRef,workerId"
    || value.schemaVersion !== "fulfillment-captcha-verification-settlement/v1") throw new ConflictException("CAPTCHA_VERIFICATION_RECONCILIATION_REQUIRED");
  const parsed = parseCaptchaVerificationCallback(parseCaptchaVerificationSettlementInput, {
    schemaVersion: "captcha-verification-settle/v1", workerId: value.workerId, verificationRef: value.verificationRef, outcome: value.outcome,
  });
  return { ...parsed, authorizationRef: boundedOpaque(value.authorizationRef, "authorizationRef"),
    workRef: boundedOpaque(value.workRef, "workRef"), fulfillmentRef: boundedRef(value.fulfillmentRef, "fulfillmentRef") };
}
export function assertCaptchaVerificationSettlementScope(event: { runId: string; eventType: string }, runId: string,
  dispatched: ReturnType<typeof captchaVerificationDispatchPayload>, settled: ReturnType<typeof captchaVerificationSettlementPayload>, verificationRef: string) {
  if (event.runId !== runId || event.eventType !== CAPTCHA_VERIFICATION_SETTLED || settled.verificationRef !== verificationRef
    || settled.authorizationRef !== dispatched.input.authorizationRef || settled.workerId !== dispatched.input.workerId
    || settled.workRef !== dispatched.workRef || settled.fulfillmentRef !== dispatched.fulfillmentRef) throw new ConflictException("CAPTCHA_VERIFICATION_RECONCILIATION_REQUIRED");
}

export function captchaSettlementPayload(input: unknown) {
  const value = record(input);
  const outcome = value.outcome;
  const applicationDiagnostic = captchaApplicationDiagnostic(value.applicationDiagnostic);
  const artifactRef = value.artifactRef === undefined
    ? null
    : typeof value.artifactRef === "string"
      ? boundedOpaque(value.artifactRef, "artifactRef")
      : null;
  if (value.schemaVersion !== "fulfillment-captcha-settlement/v1"
    || typeof value.authorizationRef !== "string"
    || typeof value.workRef !== "string"
    || typeof value.fulfillmentRef !== "string"
    || !["capmonster", "capguru", "rucaptcha"].includes(String(value.provider))
    || !Number.isSafeInteger(value.ordinal) || Number(value.ordinal) < 1
    || !["SOLVED", "DISPATCH_AMBIGUOUS", "REJECTED", "NOT_DISPATCHED"].includes(String(outcome))
    || typeof value.applied !== "boolean"
    || (outcome === "SOLVED") !== value.applied
    || outcome === "SOLVED" && applicationDiagnostic !== null
    || !Number.isFinite(value.billedUsd) || Number(value.billedUsd) < 0 || Number(value.billedUsd) > 100
    || value.artifactRef !== undefined && artifactRef === null) {
    throw new ConflictException("CAPTCHA_SETTLEMENT_REPLAY_INVALID");
  }
  return Object.freeze({
    schemaVersion: "fulfillment-captcha-settlement/v1" as const,
    authorizationRef: boundedOpaque(value.authorizationRef, "authorizationRef"),
    workRef: boundedOpaque(value.workRef, "workRef"),
    fulfillmentRef: boundedRef(value.fulfillmentRef, "fulfillmentRef"),
    provider: value.provider as CaptchaProvider,
    ordinal: Number(value.ordinal),
    outcome: outcome as "SOLVED" | "DISPATCH_AMBIGUOUS" | "REJECTED" | "NOT_DISPATCHED",
    applied: value.applied,
    billedUsd: Number(value.billedUsd),
    artifactRef,
    ...(value.verificationRef === undefined ? {} : { verificationRef: boundedOpaque(value.verificationRef, "verificationRef") }),
    ...(applicationDiagnostic ? { applicationDiagnostic } : {}),
  });
}

export async function exactCurrentCaptchaSettlementEvidence(
  tx: Prisma.TransactionClient,
  runId: string,
  authorizationEvent: { id: string; runId: string; eventType: string; sequence: number; payload: unknown },
  authorization: ReturnType<typeof captchaAuthorizationHistoryPayload>,
  settlementEvent: { id: string; runId: string; eventType: string; sequence: number; payload: unknown },
  settlement: ReturnType<typeof captchaSettlementPayload>,
) {
  if (authorization.schemaVersion !== "fulfillment-captcha-authorization/v6") return true;
  const rawSettlement = record(settlementEvent.payload);
  if (authorizationEvent.runId !== runId || authorizationEvent.eventType !== CAPTCHA_AUTHORIZED
    || settlementEvent.runId !== runId || settlementEvent.eventType !== CAPTCHA_SETTLED
    || settlementEvent.id !== `captcha_settled_${digest({ authorizationRef: authorizationEvent.id })}`
    || settlement.authorizationRef !== authorizationEvent.id
    || settlement.workRef !== authorization.workRef
    || settlement.fulfillmentRef !== authorization.fulfillmentRef
    || settlement.provider !== authorization.provider
    || settlement.ordinal !== authorization.ordinal
    || settlement.artifactRef !== authorization.artifactRef
    || rawSettlement.captchaKind !== authorization.captchaKind
    || rawSettlement.captchaBindingHash !== authorization.captchaBindingHash
    || !Number.isSafeInteger(authorizationEvent.sequence) || !Number.isSafeInteger(settlementEvent.sequence)
    || settlementEvent.sequence <= authorizationEvent.sequence) return false;

  const [dispatchStartedEvent, taskCreatedEvent, taskNotCreatedEvent] = await Promise.all([
    tx.platformRunEvent.findUnique({ where: { id: `captcha_provider_checkpoint_${digest({ authorizationRef: authorizationEvent.id, phase: "TASK_DISPATCH_STARTED" })}` } }),
    tx.platformRunEvent.findUnique({ where: { id: `captcha_provider_checkpoint_${digest({ authorizationRef: authorizationEvent.id, phase: "TASK_CREATED" })}` } }),
    tx.platformRunEvent.findUnique({ where: { id: `captcha_provider_checkpoint_${digest({ authorizationRef: authorizationEvent.id, phase: "TASK_NOT_CREATED" })}` } }),
  ]);
  const exactCheckpoint = (event: typeof dispatchStartedEvent, phase: "TASK_DISPATCH_STARTED" | "TASK_CREATED" | "TASK_NOT_CREATED") => {
    if (!event) return null;
    if (event.runId !== runId || event.eventType !== CAPTCHA_PROVIDER_CHECKPOINT
      || !Number.isSafeInteger(event.sequence)
      || event.sequence <= authorizationEvent.sequence || event.sequence >= settlementEvent.sequence) return false;
    let checkpoint: ReturnType<typeof captchaProviderCheckpointPayload>;
    try { checkpoint = captchaProviderCheckpointPayload(event.payload, event.id); }
    catch { return false; }
    return checkpoint.authorizationRef === authorizationEvent.id
      && checkpoint.workRef === authorization.workRef
      && checkpoint.fulfillmentRef === authorization.fulfillmentRef
      && checkpoint.workerId === authorization.workerId
      && checkpoint.provider === authorization.provider
      && checkpoint.captchaKind === authorization.captchaKind
      && checkpoint.ordinal === authorization.ordinal
      && checkpoint.phase === phase
      ? { event, checkpoint }
      : false;
  };
  const dispatchStarted = exactCheckpoint(dispatchStartedEvent, "TASK_DISPATCH_STARTED");
  const taskCreated = exactCheckpoint(taskCreatedEvent, "TASK_CREATED");
  const taskNotCreated = exactCheckpoint(taskNotCreatedEvent, "TASK_NOT_CREATED");
  if (dispatchStarted === false || taskCreated === false || taskNotCreated === false
    || taskCreated && taskNotCreated
    || dispatchStarted && taskCreated && taskCreated.event.sequence <= dispatchStarted.event.sequence
    || dispatchStarted && taskNotCreated && taskNotCreated.event.sequence <= dispatchStarted.event.sequence) return false;

  if (settlement.outcome === "SOLVED" || settlement.outcome === "REJECTED") {
    const verificationRef = captchaVerificationDispatchRef(authorizationEvent.id);
    const verification = await tx.platformRunEvent.findUnique({ where: { id: verificationRef } });
    if (verification || settlement.verificationRef !== undefined || settlement.outcome === "REJECTED") {
      if (!verification || settlement.verificationRef !== verificationRef || verification.runId !== runId
        || verification.eventType !== CAPTCHA_VERIFICATION_DISPATCHED || !Number.isSafeInteger(verification.sequence)
        || verification.sequence <= authorizationEvent.sequence || verification.sequence >= settlementEvent.sequence) return false;
      try {
        const dispatched = captchaVerificationDispatchPayload(verification.payload);
        const finishedEvent = await tx.platformRunEvent.findUnique({ where: { id: `captcha_provider_checkpoint_${digest({ authorizationRef: authorizationEvent.id, phase: "ATTEMPT_FINISHED" })}` } });
        if (!finishedEvent || finishedEvent.runId !== runId || finishedEvent.eventType !== CAPTCHA_PROVIDER_CHECKPOINT
          || !Number.isSafeInteger(finishedEvent.sequence) || !taskCreated || finishedEvent.sequence <= taskCreated.event.sequence
          || finishedEvent.sequence >= verification.sequence) return false;
        const finished = captchaProviderCheckpointPayload(finishedEvent.payload, finishedEvent.id);
        if (finished.authorizationRef !== authorizationEvent.id || finished.workRef !== authorization.workRef || finished.fulfillmentRef !== authorization.fulfillmentRef
          || finished.workerId !== authorization.workerId || finished.provider !== authorization.provider || finished.providerRequestId !== rawSettlement.providerRequestId
          || finished.ordinal !== authorization.ordinal || finished.captchaKind !== authorization.captchaKind || finished.phase !== "ATTEMPT_FINISHED"
          || finished.dispatchState !== "CONFIRMED" || finished.classification !== "solved" || finished.retryable !== false) return false;
        const accepted = await tx.platformRunEvent.findUnique({ where: { id: captchaVerificationSettlementRef(verificationRef) } });
        if (!accepted || !Number.isSafeInteger(accepted.sequence) || accepted.sequence <= verification.sequence || accepted.sequence >= settlementEvent.sequence) return false;
        const result = captchaVerificationSettlementPayload(accepted.payload);
        assertCaptchaVerificationSettlementScope(accepted, runId, dispatched, result, verificationRef);
        const expectedVerificationOutcome = settlement.outcome === "SOLVED" ? "ACCEPTED" : "REJECTED";
        if (result.outcome !== expectedVerificationOutcome || dispatched.workRef !== authorization.workRef || dispatched.fulfillmentRef !== authorization.fulfillmentRef
          || dispatched.input.authorizationRef !== authorizationEvent.id || dispatched.input.workerId !== authorization.workerId
          || dispatched.input.provider !== authorization.provider || dispatched.input.taskId !== rawSettlement.providerRequestId
          || dispatched.input.artifactRef !== authorization.artifactRef || dispatched.input.captchaBindingHash !== authorization.captchaBindingHash) return false;
      } catch { return false; }
    }
    if (settlement.outcome === "REJECTED"
      && settlement.applicationDiagnostic?.reason !== "CAPTCHA_VERIFY_RESPONSE_REJECTED") return false;
    return Boolean(dispatchStarted && taskCreated && !taskNotCreated)
      && typeof rawSettlement.providerRequestId === "string"
      && safeProviderRequestId(rawSettlement.providerRequestId) === rawSettlement.providerRequestId
      && rawSettlement.providerRequestId === taskCreated!.checkpoint.providerRequestId
      && ["provider_reported", "unknown_conservative_projection"].includes(String(rawSettlement.billingBasis));
  }
  if (settlement.outcome === "NOT_DISPATCHED") {
    return !taskCreated && Boolean(dispatchStarted) === Boolean(taskNotCreated)
      && rawSettlement.providerRequestId === undefined
      && rawSettlement.billingBasis === "released_no_dispatch"
      && settlement.billedUsd === 0 && settlement.applied === false;
  }
  return false;
}

export function captchaProviderCheckpointInput(rawWorkerId: unknown, rawInput: unknown) {
  if (!rawInput || typeof rawInput !== "object" || Array.isArray(rawInput)) throw new ConflictException("CAPTCHA_PROVIDER_CHECKPOINT_INPUT_INVALID");
  const value = rawInput as Record<string, unknown>;
  const phase = value.phase as CaptchaProviderCheckpointPhase;
  const dispatchState = value.dispatchState as CaptchaProviderDispatchState;
  const classification = value.classification as CaptchaAttemptClassification | undefined;
  const providerRequestId = safeProviderRequestId(value.taskId);
  const errorCode = value.errorCode as string | undefined;
  const failureEvidenceRef = value.failureEvidenceRef as string | undefined;
  const failureEvidenceHash = value.failureEvidenceHash as string | undefined;
  const failureEvidencePresent = failureEvidenceRef !== undefined || failureEvidenceHash !== undefined;
  if (typeof rawWorkerId !== "string" || !/^[A-Za-z0-9_-]{1,160}$/u.test(rawWorkerId)
    || typeof value.authorizationRef !== "string" || !/^[A-Za-z0-9_-]{1,160}$/u.test(value.authorizationRef)
    || !["capmonster", "capguru", "rucaptcha"].includes(String(value.provider))
    || !CAPTCHA_PROVIDER_CHECKPOINT_PHASES.includes(phase)
    || !["NOT_DISPATCHED", "AMBIGUOUS", "CONFIRMED"].includes(dispatchState)
    || classification !== undefined && !CAPTCHA_ATTEMPT_CLASSIFICATIONS.includes(classification)
    || value.retryable !== undefined && typeof value.retryable !== "boolean"
    || errorCode !== undefined && (typeof errorCode !== "string" || !/^[A-Z][A-Z0-9_]{0,95}$/u.test(errorCode))
    || value.taskId !== undefined && !providerRequestId
    || failureEvidencePresent && (phase !== "ATTEMPT_FINISHED" || !providerRequestId || !classification || classification === "solved"
      || !errorCode || !CAPTCHA_FAILURE_EVIDENCE_REF.test(failureEvidenceRef ?? "")
      || !CAPTCHA_FAILURE_EVIDENCE_HASH.test(failureEvidenceHash ?? ""))
    || phase === "TASK_DISPATCH_STARTED" && (dispatchState !== "AMBIGUOUS" || value.taskId !== undefined)
    || phase === "TASK_CREATED" && (dispatchState !== "CONFIRMED" || !providerRequestId)
    || phase === "TASK_NOT_CREATED" && (dispatchState !== "NOT_DISPATCHED" || !classification || classification === "solved" || !errorCode || value.taskId !== undefined)) {
    throw new ConflictException("CAPTCHA_PROVIDER_CHECKPOINT_INPUT_INVALID");
  }
  return Object.freeze({
    workerId: rawWorkerId,
    authorizationRef: value.authorizationRef,
    provider: value.provider as CaptchaProvider,
    phase,
    dispatchState,
    ...(classification ? { classification } : {}),
    ...(value.retryable === undefined ? {} : { retryable: value.retryable as boolean }),
    ...(errorCode ? { errorCode } : {}),
    ...(providerRequestId ? { providerRequestId } : {}),
    ...(failureEvidencePresent ? { failureEvidenceRef: failureEvidenceRef!, failureEvidenceHash: failureEvidenceHash! } : {}),
  });
}

export async function boundedCaptchaFailureEvidenceVerification(
  input: Readonly<{
    provider: string;
    providerRequestId?: string;
    classification?: string;
    retryable?: boolean;
    errorCode?: string;
    dispatchState: string;
    failureEvidenceRef?: string;
    failureEvidenceHash?: string;
  }>,
  expectedArtifact: CaptchaChallengeArtifact,
  config?: ConfigService,
) {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      verifyCaptchaFailureEvidence(input, expectedArtifact, config),
      new Promise<false>((resolveTimeout) => {
        timer = setTimeout(resolveTimeout, CAPTCHA_FAILURE_EVIDENCE_VERIFY_TIMEOUT_MS, false);
        timer.unref();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function verifyCaptchaFailureEvidence(
  input: Readonly<{
    provider: string;
    providerRequestId?: string;
    classification?: string;
    retryable?: boolean;
    errorCode?: string;
    dispatchState: string;
    failureEvidenceRef?: string;
    failureEvidenceHash?: string;
  }>,
  expectedArtifact: CaptchaChallengeArtifact,
  config?: ConfigService,
) {
  try {
    const artifactRoot = config?.get<string>("PLATFORM_ARTIFACTS_DIR")?.trim()
      || config?.get<string>("WORKER_ARTIFACTS_DIR")?.trim()
      || defaultArtifactRoot();
    const manifestPath = resolveSafeArtifactPath(input.failureEvidenceRef!, artifactRoot);
    if (!manifestPath.safe) return false;
    const evidenceDirectory = dirname(manifestPath.filePath);
    const evidenceDirectoryStat = await lstat(evidenceDirectory);
    if (!evidenceDirectoryStat.isDirectory() || evidenceDirectoryStat.isSymbolicLink()) return false;
    const [physicalRoot, physicalEvidenceDirectory] = await Promise.all([realpath(artifactRoot), realpath(evidenceDirectory)]);
    if (!resolveSafeArtifactPath(physicalEvidenceDirectory, physicalRoot).safe) return false;
    const manifestStat = await lstat(manifestPath.filePath);
    if (!manifestStat.isFile() || manifestStat.isSymbolicLink() || manifestStat.size < 2
      || manifestStat.size > CAPTCHA_FAILURE_MANIFEST_MAX_BYTES) return false;
    const serialized = await readFile(manifestPath.filePath);
    const manifestHash = `sha256:${createHash("sha256").update(serialized).digest("hex")}`;
    if (manifestHash !== input.failureEvidenceHash) return false;
    const manifest = JSON.parse(serialized.toString("utf8")) as Record<string, unknown>;
    const grid = expectedArtifact.artifactKind === "image_grid_click"
      ? `${expectedArtifact.snapshot.rows}x${expectedArtifact.snapshot.columns}` : null;
    const geometryMatches = grid !== null
      ? /^[2-6]x[2-6]$/u.test(grid) && manifest.grid === grid
        && manifest.width === undefined && manifest.height === undefined
      : expectedArtifact.artifactKind === "visual_click_coordinates"
        && manifest.width === expectedArtifact.snapshot.width && manifest.height === expectedArtifact.snapshot.height;
    if (manifest.schemaVersion !== "captcha-provider-failure-evidence/v1"
      || manifest.artifactKind !== expectedArtifact.artifactKind || !geometryMatches
      || manifest.provider !== input.provider
      || manifest.providerRequestId !== input.providerRequestId
      || manifest.classification !== input.classification
      || manifest.retryable !== input.retryable
      || manifest.errorCode !== input.errorCode
      || manifest.dispatchState !== input.dispatchState
      || manifest.artifactBindingHash !== expectedArtifact.bindingHash
      || manifest.artifactChallengeHash !== expectedArtifact.snapshot.challengeHash
      || manifest.imageFile !== "challenge.png"
      || typeof manifest.imageHash !== "string" || !CAPTCHA_FAILURE_EVIDENCE_HASH.test(manifest.imageHash)
      || typeof manifest.task !== "string" || manifest.taskTextHash !== expectedArtifact.snapshot.taskTextHash
      || `sha256:${createHash("sha256").update(manifest.task).update("\0").digest("hex")}` !== manifest.taskTextHash) return false;
    const imagePath = resolveSafeArtifactPath(join(dirname(input.failureEvidenceRef!), manifest.imageFile), artifactRoot);
    if (!imagePath.safe || dirname(imagePath.filePath) !== dirname(manifestPath.filePath)) return false;
    const imageStat = await lstat(imagePath.filePath);
    if (!imageStat.isFile() || imageStat.isSymbolicLink() || imageStat.size < 8
      || imageStat.size > CAPTCHA_FAILURE_IMAGE_MAX_BYTES) return false;
    const image = await readFile(imagePath.filePath);
    return image.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
      && `sha256:${createHash("sha256").update(image).digest("hex")}` === manifest.imageHash;
  } catch {
    return false;
  }
}

export function captchaProviderCheckpointPayload(input: unknown, eventId: string) {
  try {
    const value = record(input);
    const parsed = captchaProviderCheckpointInput(value.workerId, {
      authorizationRef: value.authorizationRef,
      provider: value.provider,
      phase: value.phase,
      dispatchState: value.dispatchState,
      ...(value.classification === undefined ? {} : { classification: value.classification }),
      ...(value.retryable === undefined ? {} : { retryable: value.retryable }),
      ...(value.errorCode === undefined ? {} : { errorCode: value.errorCode }),
      ...(value.providerRequestId === undefined ? {} : { taskId: value.providerRequestId }),
      ...(value.failureEvidenceRef === undefined ? {} : { failureEvidenceRef: value.failureEvidenceRef }),
      ...(value.failureEvidenceHash === undefined ? {} : { failureEvidenceHash: value.failureEvidenceHash }),
    });
    const captchaKind = value.captchaKind === undefined ? null : parsedCaptchaKind(value.captchaKind);
    if (value.schemaVersion !== "fulfillment-captcha-provider-checkpoint/v1"
      || typeof value.workRef !== "string" || typeof value.fulfillmentRef !== "string"
      || !Number.isSafeInteger(value.ordinal) || value.ordinal < 1) {
      throw new Error("checkpoint payload invalid");
    }
    return Object.freeze({
      checkpointRef: eventId,
      ...parsed,
      workRef: boundedOpaque(value.workRef, "workRef"),
      fulfillmentRef: boundedRef(value.fulfillmentRef, "fulfillmentRef"),
      ...(captchaKind ? { captchaKind } : {}),
      ordinal: Number(value.ordinal),
    });
  } catch {
    throw new ConflictException("CAPTCHA_PROVIDER_CHECKPOINT_RECONCILIATION_REQUIRED");
  }
}

export function captchaHydrationInput(rawWorkerId: unknown, rawInput: unknown) {
  const value = record(rawInput);
  const triggerBindingHash = typeof value.triggerBindingHash === "string" ? value.triggerBindingHash
    : typeof value.captchaBindingHash === "string" ? value.captchaBindingHash
      : null;
  const schemaVersion = typeof value.triggerBindingHash === "string"
    ? "captcha-hydration-authorization/v3" as const
    : "captcha-hydration-authorization/v2" as const;
  if (Object.keys(value).some((key) => !["workerId", "revealRef", "bindingRef", "triggerBindingHash", "captchaBindingHash", "requestFingerprint", "requestDigest", "sessionCookie"].includes(key))
    || value.triggerBindingHash !== undefined && value.captchaBindingHash !== undefined
    || typeof rawWorkerId !== "string" || !/^[A-Za-z0-9_-]{1,160}$/u.test(rawWorkerId)
    || value.workerId !== undefined && value.workerId !== rawWorkerId
    || typeof value.revealRef !== "string" || !/^[A-Za-z0-9_-]{1,160}$/u.test(value.revealRef)
    || typeof value.bindingRef !== "string" || !/^[A-Za-z0-9_-]{1,160}$/u.test(value.bindingRef)
    || !triggerBindingHash || !/^sha256:[a-f0-9]{64}$/u.test(triggerBindingHash)
    || typeof value.requestFingerprint !== "string" || !CAPTCHA_HYDRATION_PROOF.test(value.requestFingerprint)
    || typeof value.requestDigest !== "string" || !/^sha256:[a-f0-9]{64}$/u.test(value.requestDigest)
    || value.sessionCookie !== undefined && value.sessionCookie !== "fresh-registration") {
    throw new ConflictException("CAPTCHA_HYDRATION_INPUT_INVALID");
  }
  return Object.freeze({
    schemaVersion,
    workerId: rawWorkerId,
    revealRef: value.revealRef,
    bindingRef: value.bindingRef,
    triggerBindingHash,
    captchaBindingHash: triggerBindingHash,
    requestFingerprint: value.requestFingerprint,
    requestDigest: value.requestDigest,
    ...(value.sessionCookie === "fresh-registration" ? { sessionCookie: value.sessionCookie } : {}),
  });
}
export async function captchaFreshRegistrationCookieContext(
  tx: Prisma.TransactionClient,
  work: OrdinaryWork,
  state: InternalFulfillment,
  attempt: any,
  policy: Record<string, unknown>,
  now: Date,
  currentReleaseSha?: string,
) {
  if (work.kind !== "REGISTER"
    || state.milestone !== "OBSERVED"
    || state.accountRoute !== "FRESH_REGISTRATION"
    || state.accountState !== "NONE"
    || state.placementState !== "NONE"
    || state.credentialRef !== null
    || state.authStateRef !== null
    || state.pendingReconciliation !== null
    || attempt.status !== "RUNNING"
    || attempt.conveyor.status !== "RUNNING"
    || policy.allowedEffects === "READONLY"
    || policy.executionScope === "READONLY") return false;
  const routeFence = record(policy.routeFence);
  const routeDetail = asOptionalRecord(attempt.blockerDetail);
  if (attempt.route === "UNKNOWN") {
    if (!currentReleaseSha) return false;
    const replay = await candidateCanaryReplayContract(tx, attempt, now, currentReleaseSha);
    if (!replay) return false;
    return replay.accountRoute === "ACCOUNT_REQUIRED"
      && replay.executor?.kind === "SEMANTIC_BROWSER"
      && Boolean(replay.routes.REGISTRATION?.length)
      && routeDetail.routeReason === "VNEXT_CANDIDATE_READY"
      && routeFence.requiredRoute === "UNKNOWN"
      && routeFence.requiredReasonCode === "VNEXT_CANDIDATE_READY"
      && routeFence.candidateId === routeDetail.candidateId
      && routeFence.candidateRef === routeDetail.candidateRef
      && routeFence.candidateHash === routeDetail.candidateHash
      && routeFence.executorKind === "BOUNDED_ADAPTIVE_AGENT"
      && Boolean(attempt.conveyor.projectRunId);
  }
  if (attempt.route !== "KNOWN" || !attempt.conveyor.projectRunId) return false;
  assertKnownReplayCurrentBinding(attempt);
  const replay = parseVNextSemanticAdapter(attempt.adapterVersion?.contract);
  if (!replay) return false;
  return replay.accountRoute === "ACCOUNT_REQUIRED"
    && replay.executor.kind === "SEMANTIC_BROWSER"
    && Boolean(replay.routes.REGISTRATION?.length)
    && routeDetail.routeReason === "VNEXT_SEMANTIC_ADAPTER_READY"
    && routeFence.requiredRoute === "KNOWN"
    && routeFence.requiredReasonCode === "VNEXT_SEMANTIC_ADAPTER_READY"
    && routeFence.adapterVersionId === attempt.adapterVersionId
    && routeFence.accountRouteKind === "FRESH_REGISTRATION"
    && routeFence.executorKind === "BOUNDED_ADAPTIVE_AGENT";
}

export function captchaHydrationBindingInput(rawWorkerId: unknown, rawInput: unknown) {
  const value = record(rawInput);
  const diagnosticSuffix = parseCaptchaDiagnosticSuffix(value.diagnosticSuffix);
  const diagnosticProjection = parseCaptchaDiagnosticProjection(value.diagnosticProjection);
  const triggerBindingHash = typeof value.triggerBindingHash === "string" ? value.triggerBindingHash
    : typeof value.captchaBindingHash === "string" ? value.captchaBindingHash
      : null;
  const schemaVersion = typeof value.triggerBindingHash === "string"
    ? "captcha-hydration-bind/v3" as const
    : "captcha-hydration-bind/v2" as const;
  if (Object.keys(value).some((key) => !["workerId", "revealRef", "hydrationBindingNonce", "triggerBindingHash", "captchaBindingHash", "requestFingerprint", "diagnosticSuffix", "diagnosticProjection", "sessionCookie", "attestation"].includes(key))
    || value.triggerBindingHash !== undefined && value.captchaBindingHash !== undefined
    || typeof rawWorkerId !== "string" || !/^[A-Za-z0-9_-]{1,160}$/u.test(rawWorkerId)
    || value.workerId !== undefined && value.workerId !== rawWorkerId
    || typeof value.revealRef !== "string" || !/^[A-Za-z0-9_-]{1,160}$/u.test(value.revealRef)
    || typeof value.hydrationBindingNonce !== "string" || !/^nonce:[a-f0-9]{64}$/u.test(value.hydrationBindingNonce)
    || !triggerBindingHash || !/^sha256:[a-f0-9]{64}$/u.test(triggerBindingHash)
    || typeof value.requestFingerprint !== "string" || !CAPTCHA_HYDRATION_PROOF.test(value.requestFingerprint)
    || diagnosticSuffix !== value.requestFingerprint || !diagnosticProjection
    || diagnosticProjection.method !== "post" || !["xhr", "fetch"].includes(diagnosticProjection.resource) || diagnosticProjection.navigation
    || diagnosticProjection.origin !== "same" || diagnosticProjection.frame !== "main" || diagnosticProjection.bodySize !== "small"
    || diagnosticProjection.contentType === "unsupported" || diagnosticProjection.headerClass !== "safe"
    || diagnosticProjection.fieldClass === "credential-like" || diagnosticProjection.binding !== "valid"
    || diagnosticProjection.rejection !== "AUTHORITY_MISSING"
    || (value.sessionCookie ?? null) !== (diagnosticProjection.sessionCookie ?? null)
    || typeof value.attestation !== "string" || !/^sha256:[a-f0-9]{64}$/u.test(value.attestation)) {
    throw new ConflictException("CAPTCHA_HYDRATION_BIND_INPUT_INVALID");
  }
  return Object.freeze({
    schemaVersion,
    workerId: rawWorkerId,
    revealRef: value.revealRef,
    hydrationBindingNonce: value.hydrationBindingNonce,
    triggerBindingHash,
    captchaBindingHash: triggerBindingHash,
    requestFingerprint: value.requestFingerprint,
    diagnosticSuffix,
    diagnosticProjection,
    attestation: value.attestation,
  });
}

export function captchaHydrationBindingPayload(input: unknown, eventId: string) {
  const value = record(input);
  const projection = parseCaptchaDiagnosticProjection(value.diagnosticProjection);
  if (value.schemaVersion === "fulfillment-captcha-hydration-bind/v3") {
    if (typeof value.revealRef !== "string" || typeof value.workRef !== "string" || typeof value.fulfillmentRef !== "string" || typeof value.workerId !== "string"
      || typeof value.triggerBindingHash !== "string" || !/^sha256:[a-f0-9]{64}$/u.test(value.triggerBindingHash)
      || typeof value.requestFingerprint !== "string" || !CAPTCHA_HYDRATION_PROOF.test(value.requestFingerprint)
      || typeof value.diagnosticSuffix !== "string" || value.diagnosticSuffix !== value.requestFingerprint
      || !projection || projection.rejection !== "AUTHORITY_MISSING"
      || typeof value.attestation !== "string" || !/^sha256:[a-f0-9]{64}$/u.test(value.attestation)) {
      throw new ConflictException("CAPTCHA_HYDRATION_BIND_IDEMPOTENCY_CONFLICT");
    }
    return Object.freeze({
      schemaVersion: "fulfillment-captcha-hydration-bind/v3" as const,
      bindingRef: eventId,
      revealRef: boundedOpaque(value.revealRef, "revealRef"),
      workRef: boundedOpaque(value.workRef, "workRef"),
      fulfillmentRef: boundedRef(value.fulfillmentRef, "fulfillmentRef"),
      workerId: boundedOpaque(value.workerId, "workerId"),
      triggerBindingHash: value.triggerBindingHash,
      requestFingerprint: value.requestFingerprint,
      diagnosticSuffix: value.diagnosticSuffix,
      diagnosticProjection: projection,
      attestation: value.attestation,
    });
  }
  if (value.schemaVersion === "fulfillment-captcha-hydration-bind/v2") {
    if (typeof value.revealRef !== "string" || typeof value.workRef !== "string" || typeof value.fulfillmentRef !== "string" || typeof value.workerId !== "string"
      || typeof value.captchaBindingHash !== "string" || !/^sha256:[a-f0-9]{64}$/u.test(value.captchaBindingHash)
      || typeof value.requestFingerprint !== "string" || !CAPTCHA_HYDRATION_PROOF.test(value.requestFingerprint)
      || typeof value.diagnosticSuffix !== "string" || value.diagnosticSuffix !== value.requestFingerprint
      || !projection || projection.rejection !== "AUTHORITY_MISSING"
      || typeof value.attestation !== "string" || !/^sha256:[a-f0-9]{64}$/u.test(value.attestation)) {
      throw new ConflictException("CAPTCHA_HYDRATION_BIND_IDEMPOTENCY_CONFLICT");
    }
    return Object.freeze({
      schemaVersion: "fulfillment-captcha-hydration-bind/v2" as const,
      bindingRef: eventId,
      revealRef: boundedOpaque(value.revealRef, "revealRef"),
      workRef: boundedOpaque(value.workRef, "workRef"),
      fulfillmentRef: boundedRef(value.fulfillmentRef, "fulfillmentRef"),
      workerId: boundedOpaque(value.workerId, "workerId"),
      captchaBindingHash: value.captchaBindingHash,
      requestFingerprint: value.requestFingerprint,
      diagnosticSuffix: value.diagnosticSuffix,
      diagnosticProjection: projection,
      attestation: value.attestation,
    });
  }
  if (value.schemaVersion !== "fulfillment-captcha-hydration-bind/v1" || typeof value.authorizationRef !== "string"
    || typeof value.workRef !== "string" || typeof value.fulfillmentRef !== "string" || typeof value.workerId !== "string"
    || value.captchaKind !== "image_grid_click" || typeof value.captchaBindingHash !== "string" || !/^sha256:[a-f0-9]{64}$/u.test(value.captchaBindingHash)
    || typeof value.requestFingerprint !== "string" || !CAPTCHA_HYDRATION_PROOF.test(value.requestFingerprint)
    || typeof value.diagnosticSuffix !== "string" || value.diagnosticSuffix !== value.requestFingerprint
    || !projection || projection.rejection !== "AUTHORITY_MISSING"
    || typeof value.attestation !== "string" || !/^sha256:[a-f0-9]{64}$/u.test(value.attestation)) {
    throw new ConflictException("CAPTCHA_HYDRATION_BIND_IDEMPOTENCY_CONFLICT");
  }
  return Object.freeze({
    schemaVersion: "fulfillment-captcha-hydration-bind/v1" as const,
    bindingRef: eventId,
    authorizationRef: boundedOpaque(value.authorizationRef, "authorizationRef"),
    workRef: boundedOpaque(value.workRef, "workRef"),
    fulfillmentRef: boundedRef(value.fulfillmentRef, "fulfillmentRef"),
    workerId: boundedOpaque(value.workerId, "workerId"),
    captchaBindingHash: value.captchaBindingHash,
    requestFingerprint: value.requestFingerprint,
    diagnosticSuffix: value.diagnosticSuffix,
    diagnosticProjection: projection,
    attestation: value.attestation,
  });
}

export function captchaHydrationSettlementInput(rawWorkerId: unknown, rawInput: unknown) {
  const value = record(rawInput);
  if (typeof rawWorkerId !== "string" || !/^[A-Za-z0-9_-]{1,160}$/u.test(rawWorkerId)
    || typeof value.hydrationRef !== "string" || !/^[A-Za-z0-9_-]{1,160}$/u.test(value.hydrationRef)
    || !["ARTIFACT_PROVEN", "GRID_PROVEN", "NO_GRID", "RESPONSE_REJECTED", "DISPATCH_AMBIGUOUS"].includes(String(value.outcome))) {
    throw new ConflictException("CAPTCHA_HYDRATION_SETTLEMENT_INPUT_INVALID");
  }
  return Object.freeze({ workerId: rawWorkerId, hydrationRef: value.hydrationRef, outcome: value.outcome as "ARTIFACT_PROVEN" | "GRID_PROVEN" | "NO_GRID" | "RESPONSE_REJECTED" | "DISPATCH_AMBIGUOUS" });
}

export function captchaApplicationDiagnostic(input: unknown) {
  if (input === undefined) return null;
  try { return parseCaptchaApplicationDiagnostic(input); }
  catch { throw new ConflictException("CAPTCHA_APPLICATION_DIAGNOSTIC_INVALID"); }
}

export function parseCaptchaDiagnosticSuffix(input: unknown) {
  if (input === undefined) return null;
  if (typeof input !== "string" || !CAPTCHA_DIAGNOSTIC_SUFFIX.test(input)) throw new ConflictException("CAPTCHA_DIAGNOSTIC_SUFFIX_INVALID");
  return input;
}
export function parseCaptchaDiagnosticProjection(input: unknown) {
  if (input === undefined) return null;
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new ConflictException("CAPTCHA_DIAGNOSTIC_PROJECTION_INVALID");
  const value = input as Record<string, unknown>;
  const enums = <T extends string>(field: string, allowed: readonly T[]) => {
    const candidate = value[field];
    if (!allowed.includes(candidate as T)) throw new ConflictException("CAPTCHA_DIAGNOSTIC_PROJECTION_INVALID");
    return candidate as T;
  };
  const integer = (field: string) => {
    const candidate = value[field];
    if (typeof candidate !== "number" || !Number.isSafeInteger(candidate) || candidate < 0 || candidate > 100_000) throw new ConflictException("CAPTCHA_DIAGNOSTIC_PROJECTION_INVALID");
    return candidate;
  };
  if (value.schemaVersion !== "captcha-hydration-request/v1" || typeof value.navigation !== "boolean" || typeof value.targetHash !== "string" || !/^[a-f0-9]{64}$/u.test(value.targetHash)) {
    throw new ConflictException("CAPTCHA_DIAGNOSTIC_PROJECTION_INVALID");
  }
  const headerClass = enums("headerClass", ["safe", "forbidden"] as const);
  const sessionCookie = value.sessionCookie === undefined ? undefined : enums("sessionCookie", ["fresh-registration"] as const);
  const forbiddenHeaderKinds = value.forbiddenHeaderKinds;
  const forbiddenHeaderKindOrder = ["standard", "csrf", "auth", "cookie", "custom"] as const;
  if (forbiddenHeaderKinds !== undefined) {
    const kindPositions = Array.isArray(forbiddenHeaderKinds)
      ? forbiddenHeaderKinds.map((kind) => forbiddenHeaderKindOrder.indexOf(kind as typeof forbiddenHeaderKindOrder[number])) : [];
    if (headerClass !== "forbidden" || !Array.isArray(forbiddenHeaderKinds)
      || forbiddenHeaderKinds.length < 1 || forbiddenHeaderKinds.length > forbiddenHeaderKindOrder.length
      || kindPositions.some((position) => position < 0)
      || kindPositions.some((position, index) => index > 0 && position <= kindPositions[index - 1]!)) {
      throw new ConflictException("CAPTCHA_DIAGNOSTIC_PROJECTION_INVALID");
    }
  }
  if (sessionCookie && headerClass !== "safe") throw new ConflictException("CAPTCHA_DIAGNOSTIC_PROJECTION_INVALID");
  return Object.freeze({
    schemaVersion: "captcha-hydration-request/v1" as const,
    method: enums("method", ["post", "put", "patch", "delete", "other"] as const),
    resource: enums("resource", ["document", "stylesheet", "image", "media", "font", "script", "texttrack", "xhr", "fetch", "eventsource", "websocket", "manifest", "other"] as const),
    navigation: value.navigation,
    origin: enums("origin", ["same", "cross", "invalid"] as const),
    frame: enums("frame", ["main", "other", "unknown"] as const),
    bodySize: enums("bodySize", ["none", "small", "medium", "large"] as const),
    contentType: enums("contentType", ["form", "json", "plain", "unsupported"] as const),
    headerClass,
    headerCount: integer("headerCount"),
    ...(forbiddenHeaderKinds !== undefined ? { forbiddenHeaderKinds: Object.freeze([...forbiddenHeaderKinds] as Array<typeof forbiddenHeaderKindOrder[number]>) } : {}),
    ...(sessionCookie ? { sessionCookie } : {}),
    queryKeyCount: integer("queryKeyCount"),
    bodyKeyCount: integer("bodyKeyCount"),
    fieldClass: enums("fieldClass", ["captcha", "credential-like", "unknown"] as const),
    targetHash: value.targetHash,
    binding: enums("binding", ["valid", "invalid"] as const),
    formAction: enums("formAction", ["same", "different", "unknown"] as const),
    rejection: value.rejection === null ? null : enums("rejection", ["METHOD_NOT_POST", "RESOURCE_NOT_XHR", "NAVIGATION_REQUEST", "BINDING_INVALID", "BODY_MISSING", "BODY_TOO_LARGE", "URL_INVALID", "CROSS_ORIGIN", "MAIN_FRAME_MISMATCH", "FORM_ACTION_COLLISION", "FORBIDDEN_HEADER", "X_REQUESTED_WITH_INVALID", "CONTENT_TYPE_UNSUPPORTED", "BODY_SHAPE_INVALID", "SENSITIVE_FIELD", "AUTHORITY_MISSING", "FORM_NOT_EMPTY", "ALREADY_DISPATCHED", "SCOPE_MISSING"] as const),
  });
}

export function captchaHydrationDispatchPayload(input: unknown, hydrationRef: string) {
  const value = record(input);
  if (value.schemaVersion === "fulfillment-captcha-hydration-dispatch/v3") {
    if (value.outcome !== "DISPATCHED" || typeof value.revealRef !== "string" || typeof value.bindingRef !== "string"
      || typeof value.workRef !== "string" || typeof value.fulfillmentRef !== "string" || typeof value.workerId !== "string"
      || typeof value.triggerBindingHash !== "string" || !/^sha256:[a-f0-9]{64}$/u.test(value.triggerBindingHash)
      || typeof value.requestFingerprint !== "string" || !CAPTCHA_HYDRATION_PROOF.test(value.requestFingerprint)
      || typeof value.requestDigest !== "string" || !/^sha256:[a-f0-9]{64}$/u.test(value.requestDigest)
      || value.sessionCookie !== undefined && value.sessionCookie !== "fresh-registration") {
      throw new ConflictException("CAPTCHA_HYDRATION_REPLAY_REQUIRES_RECONCILIATION");
    }
    return Object.freeze({
      schemaVersion: "fulfillment-captcha-hydration-dispatch/v3" as const,
      authorized: true as const,
      hydrationRef,
      revealRef: boundedOpaque(value.revealRef, "revealRef"),
      bindingRef: boundedOpaque(value.bindingRef, "bindingRef"),
      workRef: boundedOpaque(value.workRef, "workRef"),
      fulfillmentRef: boundedRef(value.fulfillmentRef, "fulfillmentRef"),
      workerId: boundedOpaque(value.workerId, "workerId"),
      triggerBindingHash: value.triggerBindingHash,
      requestFingerprint: value.requestFingerprint,
      requestDigest: value.requestDigest,
      ...(value.sessionCookie === "fresh-registration" ? { sessionCookie: value.sessionCookie } : {}),
      outcome: "DISPATCHED" as const,
    });
  }
  if (value.schemaVersion === "fulfillment-captcha-hydration-dispatch/v2") {
    if (value.outcome !== "DISPATCHED" || typeof value.revealRef !== "string" || typeof value.bindingRef !== "string"
      || typeof value.workRef !== "string" || typeof value.fulfillmentRef !== "string" || typeof value.workerId !== "string"
      || typeof value.captchaBindingHash !== "string" || !/^sha256:[a-f0-9]{64}$/u.test(value.captchaBindingHash)
      || typeof value.requestFingerprint !== "string" || !CAPTCHA_HYDRATION_PROOF.test(value.requestFingerprint)
      || typeof value.requestDigest !== "string" || !/^sha256:[a-f0-9]{64}$/u.test(value.requestDigest)
      || value.sessionCookie !== undefined && value.sessionCookie !== "fresh-registration") {
      throw new ConflictException("CAPTCHA_HYDRATION_REPLAY_REQUIRES_RECONCILIATION");
    }
    return Object.freeze({
      schemaVersion: "fulfillment-captcha-hydration-dispatch/v2" as const,
      authorized: true as const,
      hydrationRef,
      revealRef: boundedOpaque(value.revealRef, "revealRef"),
      bindingRef: boundedOpaque(value.bindingRef, "bindingRef"),
      workRef: boundedOpaque(value.workRef, "workRef"),
      fulfillmentRef: boundedRef(value.fulfillmentRef, "fulfillmentRef"),
      workerId: boundedOpaque(value.workerId, "workerId"),
      captchaBindingHash: value.captchaBindingHash,
      requestFingerprint: value.requestFingerprint,
      requestDigest: value.requestDigest,
      ...(value.sessionCookie === "fresh-registration" ? { sessionCookie: value.sessionCookie } : {}),
      outcome: "DISPATCHED" as const,
    });
  }
  if (value.schemaVersion !== "fulfillment-captcha-hydration-dispatch/v1" || value.outcome !== "DISPATCHED"
    || value.captchaKind !== "image_grid_click" || typeof value.authorizationRef !== "string"
    || typeof value.workRef !== "string" || typeof value.fulfillmentRef !== "string" || typeof value.workerId !== "string"
    || typeof value.captchaBindingHash !== "string" || !/^sha256:[a-f0-9]{64}$/u.test(value.captchaBindingHash)
    || typeof value.requestFingerprint !== "string" || !/^hr_post_same_xhr_small_[a-f0-9]{64}_proof_[a-f0-9]{64}$/u.test(value.requestFingerprint)
    || typeof value.requestDigest !== "string" || !/^sha256:[a-f0-9]{64}$/u.test(value.requestDigest)
    || value.sessionCookie !== undefined && value.sessionCookie !== "fresh-registration") {
    throw new ConflictException("CAPTCHA_HYDRATION_REPLAY_REQUIRES_RECONCILIATION");
  }
  return Object.freeze({
    schemaVersion: "fulfillment-captcha-hydration-dispatch/v1" as const,
    authorized: true as const,
    hydrationRef,
    authorizationRef: boundedOpaque(value.authorizationRef, "authorizationRef"),
    workRef: boundedOpaque(value.workRef, "workRef"),
    fulfillmentRef: boundedRef(value.fulfillmentRef, "fulfillmentRef"),
    workerId: boundedOpaque(value.workerId, "workerId"),
    captchaKind: "image_grid_click" as const,
    captchaBindingHash: value.captchaBindingHash,
    requestFingerprint: value.requestFingerprint,
    requestDigest: value.requestDigest,
    ...(value.sessionCookie === "fresh-registration" ? { sessionCookie: value.sessionCookie } : {}),
    outcome: "DISPATCHED" as const,
  });
}

function parsedCaptchaKind(input: unknown): CaptchaChallengeKind {
  if (typeof input !== "string" || !CAPTCHA_CHALLENGE_KINDS.includes(input as CaptchaChallengeKind)) {
    throw new ConflictException("CAPTCHA_KIND_INVALID");
  }
  return input as CaptchaChallengeKind;
}

function parsedCaptchaHydrationRequestFingerprint(input: unknown) {
  if (typeof input !== "string" || !CAPTCHA_HYDRATION_PROOF.test(input)) {
    throw new ConflictException("CAPTCHA_HYDRATION_FINGERPRINT_INVALID");
  }
  return input;
}

function parsedCaptchaBindingHash(input: unknown) {
  if (typeof input !== "string" || !/^sha256:[a-f0-9]{64}$/u.test(input)) {
    throw new ConflictException("CAPTCHA_BINDING_HASH_INVALID");
  }
  return input;
}

export function configuredCaptchaProviders(config?: ConfigService): CaptchaProvider[] {
  return ([
    ["capmonster", "CAPMONSTER_API_KEY"],
    ["capguru", "CAPGURU_API_KEY"],
    ["rucaptcha", "RUCAPTCHA_API_KEY"],
  ] as const).flatMap(([provider, key]) => config?.get<string>(key)?.trim() ? [provider] : []);
}

export function safeProviderRequestId(input: unknown) {
  const value = typeof input === "number" && Number.isSafeInteger(input) ? String(input) : typeof input === "string" ? input : "";
  return value.replace(/[^A-Za-z0-9_.-]/gu, "").slice(0, 128) || null;
}

export function boundedCaptchaCost(input: unknown) {
  const value = Number(input);
  if (!Number.isFinite(value) || value < 0 || value > 100) throw new ConflictException("CAPTCHA_SETTLEMENT_COST_INVALID");
  return Number(value.toFixed(6));
}

export function quotedCaptchaSolveUsd(totalUsd: number, limit: number, ordinal: number) {
  const totalMicros = Math.round(totalUsd * 1_000_000);
  const baseMicros = Math.floor(totalMicros / limit);
  return (ordinal === limit ? totalMicros - baseMicros * (limit - 1) : baseMicros) / 1_000_000;
}
export function isAccountRecoveryConfirmed(state: InternalFulfillment) {
  return Boolean(state.accountRecovery) && state.result?.kind === "STOPPED" && state.result.diagnosticRef === ACCOUNT_RECOVERY_CONFIRMED
    && state.milestone === "ACCOUNT_PROVEN" && state.accountState === "ACCOUNT_PROVEN";
}
export function terminalOutcome(state: InternalFulfillment) {
  if (state.result?.kind === "VERIFIED_PUBLIC") return "VERIFIED_PUBLIC";
  if (isAccountRecoveryConfirmed(state)) return "ACCOUNT_PROVEN";
  if (state.accountRecovery && state.result?.kind === "STOPPED" && state.result.diagnosticRef === ACCOUNT_RECOVERY_REJECTED) return "LOGIN_FAILED";
  if (state.result?.kind === "READONLY_RESEARCH_COMPLETE") return "READONLY_DISCOVERY_COMPLETE";
  if (state.result?.kind === "ACCOUNT_PROVEN") return "ACCOUNT_PROVEN";
  if (state.result?.kind !== "STOPPED") return "INTERNAL_ERROR";
  return ({ POLICY: "POLICY_BLOCKED", HUMAN_REQUIRED: "HUMAN_REQUIRED", UNSUPPORTED: "UNSUPPORTED", BUDGET: "BUDGET_EXHAUSTED", TRANSIENT: "INTERNAL_ERROR", INDETERMINATE: "INTERNAL_ERROR" } as const)[state.result.disposition];
}

/** A supervised handoff may end in a human placement; an account recovery never
 * places, so neither handoff entry point may open on one. */
export function assertNoAccountRecoveryHandoff(policy: unknown) {
  if (parseAccountRecoveryMarker(record(policy).accountRecovery) !== null) throw new ConflictException("ACCOUNT_RECOVERY_HANDOFF_FORBIDDEN");
}

export function handoffReason(raw: string) {
  if (typeof raw !== "string") throw new ConflictException("SUPERVISED_HANDOFF_REASON_INVALID");
  const reason = raw.trim();
  if (!reason || reason.length > 240 || /[\r\n\0]/u.test(reason)) throw new ConflictException("SUPERVISED_HANDOFF_REASON_INVALID");
  return reason;
}

export async function terminalHandoffState(tx: Prisma.TransactionClient, run: any, attempt: any) {
  const acceptedEvent = await tx.platformRunEvent.findFirst({ where: { runId: run.id, eventType: ACCEPTED }, orderBy: { sequence: "asc" } });
  const latestStateEvent = await tx.platformRunEvent.findFirst({ where: { runId: run.id, eventType: STATE }, orderBy: { sequence: "desc" } });
  if (!acceptedEvent || !latestStateEvent) throw new ConflictException("SUPERVISED_HANDOFF_STATE_MISSING");
  const accepted = parseAccepted(acceptedEvent.payload);
  const state = parseStatePayload(latestStateEvent.payload, accepted.state.ref);
  if (accepted.state.accountRecovery || state.accountRecovery) throw new ConflictException("ACCOUNT_RECOVERY_HANDOFF_FORBIDDEN");
  if (accepted.intent.siteId !== attempt.siteId || accepted.intent.targetLink.id !== attempt.conveyor.targetLinkId
    || state.result?.kind !== "STOPPED" || state.result.disposition !== "HUMAN_REQUIRED"
    || state.placementState === "PERSISTED" || state.pendingReconciliation || state.candidatePublicUrl) {
    throw new ConflictException("SUPERVISED_HANDOFF_STATE_INVALID");
  }
  return { accepted, state };
}

export async function hasUnsettledWork(tx: Prisma.TransactionClient, runId: string) {
  const requests = await tx.platformRunEvent.findMany({ where: { runId, eventType: WORK_REQUESTED }, select: { id: true } });
  const settlements = await Promise.all(requests.map((request) => tx.platformRunEvent.findUnique({ where: { id: settledEventId(request.id) }, select: { id: true } })));
  return settlements.some((settlement) => !settlement);
}

export function structuredStateUrl(state: StructuredPageState | null) {
  return state ? new URL(state.site.location.path, state.site.location.origin).href : undefined;
}

export function supervisedHandoffUrl(rawUrl: string | undefined, canonicalOrigin: string) {
  try {
    const origin = new URL(canonicalOrigin);
    const url = new URL(rawUrl ?? canonicalOrigin, canonicalOrigin);
    if (origin.protocol !== "https:" || origin.pathname !== "/" || origin.search || origin.hash || origin.username || origin.password
      || url.protocol !== "https:" || url.origin !== origin.origin || url.username || url.password || url.hash) throw new Error();
    return url.href;
  } catch {
    throw new ConflictException("SUPERVISED_HANDOFF_URL_INVALID");
  }
}

/** One bounded recovery for a registration that crossed the submit boundary
 * but whose first clean login proves that account activation is still absent.
 * It does not register, log in, read mail, visit the verification URL, or
 * mutate the immutable mail reservation. It emits one exact-lineage
 * authorization for VERIFY_EMAIL. */
export async function recoverSubmittedLoginMailVerificationTx(tx: Prisma.TransactionClient, input: {
  run: Readonly<{ id: string; siteId: string | null }>;
  intent: MaterializedPlacementIntent;
  state: InternalFulfillment;
  fact: FulfillmentWorkFact;
  now: Date;
}) {
  const { run, intent, state, fact, now } = input;
  // An operator-selected account recovery never reads mail.
  if (state.accountRecovery) return null;
  if (!run.siteId || fact.kind !== "RECONCILIATION_COMPLETED" || fact.operation !== "LOGIN_SUBMIT" || fact.outcome !== "EFFECT_ABSENT"
    || state.pendingReconciliation !== "LOGIN_SUBMIT" || state.accountRoute !== "EXISTING_ACCOUNT"
    || state.accountState !== "EXISTING_SELECTED" || !state.credentialRef || !state.authStateRef || state.mailboxLeaseRef
    || fact.pageState.site.siteId !== run.siteId || intent.siteId !== run.siteId || intent.domain !== fact.pageState.site.canonicalHost) return null;

  await tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${`site-account-credential:${state.credentialRef}`}))`);
  const credential = await tx.siteAccountCredential.findUnique({
    where: { id: state.credentialRef },
    include: { emailAccount: { select: { id: true, email: true, status: true, secretRef: true } } },
  });
  if (!credential || credential.siteId !== run.siteId || credential.runId === run.id || credential.sourceLane !== "VNEXT"
    || !credential.emailAccountId || credential.emailAccount?.id !== credential.emailAccountId
    || !credential.mutationIntentId || !credential.registrationPlanHash || !credential.registrationAuthorityPlanHash
    || !credential.registrationBindingHash || !credential.registrationOwnerIdentity || !credential.registrationLeaseId
    || !credential.registrationReceiptId || !isRecoverableSubmittedBrowserCredential(credential, true)) return null;

  const registrationMutation = await tx.placementMutationIntent.findUnique({ where: { id: credential.mutationIntentId } });
  const canonicalIndeterminateRegistration = Boolean(registrationMutation
    && registrationMutation.status === "SETTLED" && registrationMutation.reconciliationCode === "INDETERMINATE"
    && registrationMutation.reconciledAt
    && registrationMutation.settlementReceiptRef === mutationReconciliationReceiptRef(registrationMutation.id, "INDETERMINATE"));
  const canonicalCompletedRegistration = Boolean(registrationMutation
    && registrationMutation.status === "SETTLED" && registrationMutation.reconciliationCode === "REGISTRATION_COMPLETED"
    && registrationMutation.reconciledAt
    && registrationMutation.settlementReceiptRef === mutationSettlementReceiptRef(registrationMutation.id, "REGISTRATION_COMPLETED"));
  if (!registrationMutation || registrationMutation.runId !== credential.runId || registrationMutation.runId === run.id
    || registrationMutation.siteId !== run.siteId || registrationMutation.fulfillmentRef !== credential.intentId
    || registrationMutation.operation !== "REGISTRATION_SUBMIT" || registrationMutation.targetLinkId !== null
    || registrationMutation.sourceLane !== "VNEXT" || (!canonicalIndeterminateRegistration && !canonicalCompletedRegistration)
    || !registrationMutation.dispatchedAt
    || registrationMutation.dispatchReceiptRef !== canonicalMutationDispatchReceiptRef(registrationMutation.id)
    || !registrationMutation.reconciledAt) return null;

  const allocationLease = await tx.registrationMailboxLease.findUnique({
    where: { id: credential.registrationLeaseId },
    include: { receipt: true },
  });
  if (!allocationLease?.receipt || !["active", "expired"].includes(allocationLease.status)
    || allocationLease.siteId !== run.siteId || allocationLease.domain !== intent.domain
    || allocationLease.ownerIdentity !== credential.registrationOwnerIdentity
    || allocationLease.emailAccountId !== credential.emailAccountId
    || allocationLease.registrationPlanHash !== credential.registrationPlanHash
    || allocationLease.receipt.id !== credential.registrationReceiptId
    || allocationLease.receipt.leaseId !== allocationLease.id
    || allocationLease.receipt.ownerIdentity !== allocationLease.ownerIdentity
    || allocationLease.receipt.domain !== intent.domain || allocationLease.receipt.siteId !== run.siteId
    || allocationLease.receipt.emailAccountId !== credential.emailAccountId
    || allocationLease.receipt.registrationPlanHash !== credential.registrationPlanHash) return null;

  const reservations = await tx.registrationMailReservationLifecycle.findMany({
    where: {
      receipt: {
        siteId: run.siteId,
        domain: intent.domain,
        emailAccountId: credential.emailAccountId,
        registrationPlanHash: credential.registrationPlanHash,
        mailboxBindingHash: credential.registrationBindingHash,
      },
    },
    include: { receipt: true },
    orderBy: { createdAt: "desc" },
    take: 2,
  });
  if (reservations.length !== 1) return null;
  const lifecycle = reservations[0]!;
  const receipt = lifecycle.receipt;
  const normalizedEmail = credential.emailAccount!.email.trim().toLowerCase();
  const allowedHosts = Array.isArray(receipt?.allowedHosts) ? receipt.allowedHosts.filter((value: unknown): value is string => typeof value === "string") : [];
  if (!receipt || lifecycle.status !== "ACTIVE" || lifecycle.consumedAt || lifecycle.cancelledAt
    || !lifecycle.brokerReservationId || lifecycle.receiptId !== receipt.id
    || lifecycle.executionOperationHash !== receipt.executionOperationHash
    || receipt.schemaVersion !== "registration-mail-reservation-v1" || receipt.policyRevision !== "registration-mail-reservation-v1"
    || receipt.siteId !== run.siteId || receipt.domain !== intent.domain || receipt.emailAccountId !== credential.emailAccountId
    || receipt.registrationPlanHash !== credential.registrationPlanHash || receipt.mailboxBindingHash !== credential.registrationBindingHash
    || receipt.recipientHash !== digestFull({ schemaVersion: "registration-mail-recipient-v1", recipient: normalizedEmail })
    || allowedHosts.length !== 1 || allowedHosts[0] !== intent.domain
    || !validRegistrationMailReservationReceipt(receipt)
    || !(receipt.freshnessAfter instanceof Date) || receipt.freshnessAfter > credential.firstSubmittedAt!
    || receipt.expiresAt < credential.firstSubmittedAt! || credential.firstSubmittedAt! > now) return null;

  const eventId = submittedLoginMailRecoveryEventId(credential.id, lifecycle.id);
  if (await tx.platformRunEvent.findUnique({ where: { id: eventId } })) return null;
  const authorizationExpiresAt = new Date(now.getTime() + SUBMITTED_LOGIN_MAIL_RECOVERY_TTL_MS);
  return Object.freeze({
    eventId,
    credentialRef: credential.id,
    reservationLifecycleId: lifecycle.id,
    authorizedAt: now.toISOString(),
    authorizationExpiresAt: authorizationExpiresAt.toISOString(),
  });
}

export function validRegistrationMailReservationReceipt(receipt: Record<string, any>) {
  const canonical = {
    schemaVersion: receipt.schemaVersion,
    domain: receipt.domain,
    manifestHash: receipt.manifestHash,
    authorityHash: receipt.authorityHash,
    snapshotHash: receipt.snapshotHash,
    registrationPlanHash: receipt.registrationPlanHash,
    siteId: receipt.siteId,
    mailboxBindingHash: receipt.mailboxBindingHash,
    emailAccountId: receipt.emailAccountId,
    recipientHash: receipt.recipientHash,
    executionOperationHash: receipt.executionOperationHash,
    purposeRevision: receipt.purposeRevision,
    policyRevision: receipt.policyRevision,
    freshnessAfter: receipt.freshnessAfter,
    allowedHosts: receipt.allowedHosts,
    allowedHostsHash: receipt.allowedHostsHash,
    expiresAt: receipt.expiresAt,
  };
  return typeof receipt.reservationHash === "string" && /^[a-f0-9]{64}$/u.test(receipt.reservationHash)
    && receipt.reservationHash === createHash("sha256").update(stableSerialize(canonical)).digest("hex");
}

export function canonicalMutationDispatchReceiptRef(mutationIntentRef: string) {
  return `dispatch:${createHash("sha256").update(mutationIntentRef).digest("hex")}`;
}
export function freshCredentialConfirmationLineage(run: Readonly<{ id: string; intentId: string }>, state: Readonly<{ ref: string }>) {
  return Object.freeze({ runId: run.id, intentId: state.ref });
}
export function withFailedTransitions(state: StructuredPageState, actionIds: string[]): StructuredPageState {
  const body: Omit<StructuredPageState, "hashes"> = { ...state, progress: { ...state.progress, failedTransitionIds: [...new Set([...state.progress.failedTransitionIds, ...actionIds])].slice(-64) } };
  return Object.freeze({ ...body, hashes: computeStructuredPageStateHashes(body, state.hashes.familyFingerprint) });
}
export function fulfillmentIdentity(intentRef: string) { return `fulfillment:${digest({ intentRef })}` as FulfillmentRef; }
function workIdentity(ref: FulfillmentRef, kind: WorkKind, generation: number) { return `work_${digest({ ref, kind, generation })}` as WorkRef; }
export function acceptedEventId(ref: FulfillmentRef) { return `fulfillment_accepted_${digest(ref)}`; }
export function stateEventId(ref: FulfillmentRef, version: number) { return `fulfillment_state_${digest({ ref, version })}`; }
export function settledEventId(workRef: string) { return `fulfillment_settled_${digest(workRef)}`; }
export function mutationCrashRecoveryEventId(workRef: string, mutationIntentRef: string) { return `fulfillment_mutation_crash_recovery_${digest({ workRef, mutationIntentRef })}`; }
export function submittedLoginMailRecoveryEventId(credentialRef: string, reservationLifecycleId: string) { return `fulfillment_submitted_login_mail_recovery_${digest({ credentialRef, reservationLifecycleId })}`; }
export function claimEventId(workRef: string, attempt: number) { return `fulfillment_claim_${digest({ workRef, attempt })}`; }
export function claimRenewalEventId(workRef: string, planningAttemptRef: string, checkpoint: string, claimAttempt: number, leaseGeneration: number) {
  return `fulfillment_claim_renewal_${digest({ workRef, planningAttemptRef, checkpoint, claimAttempt, leaseGeneration })}`;
}
export function reconciliationReauthorizedEventId(workRef: string, ordinal = 1) {
  return ordinal === 1
    ? `fulfillment_reconciliation_reauthorized_${digest(workRef)}`
    : `fulfillment_reconciliation_reauthorized_${digest({ workRef, ordinal })}`;
}
function legacyPlanningAttemptRef(workRef: string, state: StructuredPageState, planType: TypedExecutionPlan["planType"]) {
  return `planning_attempt_${digest({ workRef, semanticStateHash: state.hashes.semanticStateHash, planType })}`;
}
function contextualPlanningAttemptRef(workRef: string, state: StructuredPageState, planType: TypedExecutionPlan["planType"], decisionContextHash: string) {
  return `planning_attempt_${digest({ workRef, semanticStateHash: state.hashes.semanticStateHash, planType, decisionContextHash })}`;
}
export function planningDecisionContextHash(state: StructuredPageState, planType: TypedExecutionPlan["planType"], capabilityCatalog?: GoalCapabilityCatalog, routeKnowledge?: SiteRouteKnowledge) {
  return `sha256:${digestFull(planningDecisionProjection(state, planType, capabilityCatalog, routeKnowledge))}`;
}
export async function resolvePlanningAttemptRef(tx: Prisma.TransactionClient, workRef: string, state: StructuredPageState, planType: TypedExecutionPlan["planType"], decisionContextHash: string) {
  const legacyRef = legacyPlanningAttemptRef(workRef, state, planType);
  let selectedRef = legacyRef;
  if (state.progress.failedTransitionIds.length) selectedRef = contextualPlanningAttemptRef(workRef, state, planType, decisionContextHash);
  else {
    const legacy = await tx.platformRunEvent.findUnique({ where: { id: legacyRef } });
    if (legacy) {
      const prepared = parsePlanningPrepared(legacy.payload);
      if (prepared.decisionContextHash && prepared.decisionContextHash !== decisionContextHash) selectedRef = contextualPlanningAttemptRef(workRef, state, planType, decisionContextHash);
    }
  }
  const plan = await tx.platformRunEvent.findUnique({ where: { id: planningPlanEventId(selectedRef) } });
  const stop = await tx.platformRunEvent.findUnique({ where: { id: planningOutcomeEventId(selectedRef) } });
  const replay = plan ?? stop;
  const projected = replay ? replayPlanningAttemptEvent(replay.eventType, replay.payload, state) : null;
  if (projected && "diagnosticRef" in projected && projected.diagnosticRef === "planning-replay-state-incompatible") {
    return `planning_attempt_${digest({ workRef, semanticStateHash: state.hashes.semanticStateHash, planType, decisionContextHash, executionStateHash: state.hashes.executionStateHash, observationId: state.observationId })}`;
  }
  return selectedRef;
}
export async function latestPreparedAttemptRef(tx: Prisma.TransactionClient, runId: string, workRef: string, state: StructuredPageState, planType: TypedExecutionPlan["planType"]) {
  const rows = await tx.platformRunEvent.findMany({ where: { runId, eventType: PLANNING_PREPARED, payload: { path: ["workRef"], equals: workRef } }, orderBy: { sequence: "desc" }, take: 64 });
  for (const row of [...rows].sort((left, right) => right.sequence - left.sequence)) {
    const payload = record(row.payload);
    if (payload.planType !== planType) continue;
    const prepared = parsePlanningPrepared(row.payload);
    if (prepared.sourceState.hashes.semanticStateHash === state.hashes.semanticStateHash) return row.id;
  }
  return null;
}
export function planningPlanEventId(attemptRef: string) { return `planning_plan_${digest(attemptRef)}`; }
export function planningOutcomeEventId(attemptRef: string) { return `planning_outcome_${digest(attemptRef)}`; }
export function structuredPageStateEventId(workRef: string, state: StructuredPageState) { return `fulfillment_sps_${digest({ workRef, observationId: state.observationId, executionStateHash: state.hashes.executionStateHash })}`; }
export function adapterCandidateEventId(ref: FulfillmentRef, version: number) { return `adapter_research_${digest({ ref, version })}`; }
export function verificationArtifactEventId(workRef: string, artifactId: string) { return `verification_artifact_${digest({ workRef, artifactId })}`; }
export function verificationArtifactConsumedEventId(workRef: string, artifactId: string) { return `verification_artifact_consumed_${digest({ workRef, artifactId })}`; }
/** Keyed on the artifact id alone, never on work, run or fulfillment, so the primary key makes a second claim of one
 * artifact impossible whatever the locking or isolation. The artifact id is sha256(executionOperationHash|value), so
 * the claim is single-use per (reservation, value), not per raw link: the same link under another reservation is
 * another artifact. That is safe because a mailbox serves at most one reservation per site (the allocator excludes
 * a mailbox that already has an account on the site) and verification tokens are site-issued (D9). */
export function verificationArtifactClaimEventId(artifactId: string) { return `verification_artifact_claim_${digestFull({ artifactId })}`; }
/** Root2692: one ISSUED record per (work, artifact); the claim is keyed on the artifact alone (single use per run and
 * code, whatever work or fulfillment); one CONSUMED marker per (work, artifact). */
export function loginEmailConfirmationArtifactEventId(workRef: string, artifactId: string) { return `login_email_confirmation_artifact_${digest({ workRef, artifactId })}`; }
export function loginEmailConfirmationClaimEventId(artifactId: string) { return `login_email_confirmation_claim_${digestFull({ artifactId })}`; }
export function loginEmailConfirmationConsumedEventId(workRef: string, artifactId: string) { return `login_email_confirmation_consumed_${digest({ workRef, artifactId })}`; }
export function boundedRef(value: unknown, name: string) { if (typeof value !== "string" || !/^[A-Za-z0-9][A-Za-z0-9:._/-]{0,255}$/u.test(value)) throw new Error(`${name} is invalid`); return value; }
export function boundedOpaque(value: unknown, name: string) { if (typeof value !== "string" || !/^[A-Za-z0-9_-]{1,160}$/u.test(value)) throw new Error(`${name} is invalid`); return value; }
export function normalizePublicVerificationCorrectiveRecoveryFence(
  value: PublicVerificationCorrectiveRecoveryFence | undefined,
  currentReleaseSha: string,
): PublicVerificationCorrectiveRecoveryFence | null {
  if (value === undefined) return null;
  const candidate = value as Partial<PublicVerificationCorrectiveRecoveryFence> & Record<string, unknown>;
  const exactKeys = value && typeof value === "object" && !Array.isArray(value)
    && Object.keys(value).sort().join(",") === "expectedLastWorkRef,expectedPriorRecoveries,releaseSha";
  if (!exactKeys
    || !Number.isSafeInteger(candidate.expectedPriorRecoveries)
    || Number(candidate.expectedPriorRecoveries) < 3
    || typeof candidate.expectedLastWorkRef !== "string"
    || !/^[A-Za-z0-9_-]{1,160}$/u.test(candidate.expectedLastWorkRef)
    || typeof candidate.releaseSha !== "string"
    || !/^[a-f0-9]{40}$/u.test(candidate.releaseSha)
    || candidate.releaseSha !== currentReleaseSha) {
    throw new ConflictException("FULFILLMENT_PUBLIC_VERIFICATION_CORRECTIVE_FENCE_INVALID");
  }
  return Object.freeze({
    expectedPriorRecoveries: Number(candidate.expectedPriorRecoveries),
    expectedLastWorkRef: candidate.expectedLastWorkRef,
    releaseSha: candidate.releaseSha,
  });
}
export function validPublicVerificationCorrectiveLineage(
  recoveries: ReadonlyArray<{ payload: unknown }>,
  expired: ReadonlyArray<{ work: OrdinaryWork; diagnosticRef: string }>,
) {
  if (recoveries.length < 3 || expired.length !== recoveries.length + 1) return false;
  const baseDiagnostics = [
    "fulfillment-work-max-age-exceeded",
    "fulfillment-work-recovery-exhausted",
    "fulfillment-work-max-age-exceeded",
    "fulfillment-work-recovery-exhausted",
  ];
  if (baseDiagnostics.some((diagnostic, index) => expired[index]?.diagnosticRef !== diagnostic)) return false;
  if (expired.slice(baseDiagnostics.length).some((item) =>
    !["fulfillment-work-recovery-exhausted", "corrective-public-verification-transient", "vnext-candidate-canary-public-link-class-mismatch"].includes(item.diagnosticRef))) return false;
  return recoveries.every((event, index) => {
    const payload = asOptionalRecord(event.payload);
    const previous = expired[index]?.work;
    const current = expired[index + 1]?.work;
    const ordinal = index + 1;
    if (!previous || !current
      || payload.schemaVersion !== "fulfillment-reconciliation-reauthorized/v1"
      || payload.closureKind !== "VERIFY_PUBLIC"
      || payload.workRef !== current.ref
      || payload.sourceWorkRef !== previous.ref
      || payload.maxRecoveryClaims !== 1
      || index === 0 && payload.recoveryOrdinal !== undefined && payload.recoveryOrdinal !== null && payload.recoveryOrdinal !== 1
      || index > 0 && payload.recoveryOrdinal !== ordinal) return false;
    if (ordinal < 4) return true;
    const releaseSha = payload.correctiveReleaseSha;
    return typeof releaseSha === "string" && /^[a-f0-9]{40}$/u.test(releaseSha)
      && payload.expectedPreviousWorkRef === previous.ref
      && current.executionFence?.requiredReleaseSha === releaseSha
      && current.executionFence.noFollowup === true;
  });
}
export function record(input: unknown): Record<string, any> { if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("object expected"); return input as Record<string, any>; }
export function asOptionalRecord(input: unknown): Record<string, any> { return input && typeof input === "object" && !Array.isArray(input) ? input as Record<string, any> : {}; }
export function deterministicExecutionFenceDiagnostic(error: unknown): string | null {
  const code = error instanceof Error ? error.message : "";
  if (code === "VNEXT_ADAPTER_CURRENT_BINDING_INVALID") return "vnext-adapter-current-binding-invalid";
  if (code === "VNEXT_CANDIDATE_CANARY_EXECUTION_FENCE_INVALID") return "vnext-candidate-canary-execution-fence-invalid";
  if (code === "VNEXT_CANDIDATE_CANARY_PERMISSION_INVALID") return "vnext-candidate-canary-permission-invalid";
  if (code === "VNEXT_CANDIDATE_CANARY_CONTRACT_INVALID") return "vnext-candidate-canary-contract-invalid";
  if (code === "VNEXT_CANDIDATE_CANARY_PUBLIC_LINK_CLASS_MISMATCH") return "vnext-candidate-canary-public-link-class-mismatch";
  return /^vnext_candidate_canary_[a-z0-9_]{1,160}$/u.test(code) ? code.replaceAll("_", "-") : null;
}
export function contentHash(value: unknown) { return `sha256:${createHash("sha256").update(stable(value)).digest("hex")}`; }
/** W3 (additive): the terminal attempt's blockerDetail with the settled stop's mail diagnostic added under
 * `mailDiagnostic`, every other key kept; undefined when the fact carries none (the attempt is then not touched). */
export function attemptBlockerDetailWithMailDiagnostic(blockerDetail: unknown, fact: FulfillmentWorkFact): Record<string, unknown> | undefined {
  const mailDiagnostic: MailWaitDiagnostic | undefined = fact.kind === "WORK_STOPPED" ? fact.mailDiagnostic : undefined;
  return mailDiagnostic === undefined ? undefined : { ...asOptionalRecord(blockerDetail), mailDiagnostic: toMailWaitDiagnostic(mailDiagnostic) };
}
export function digest(value: unknown) { return createHash("sha256").update(stable(value)).digest("hex").slice(0, 48); }
function digestFull(value: unknown) { return createHash("sha256").update(stable(value)).digest("hex"); }
export function captchaRevealBindingNonce(secret: string, revealRef: string): `nonce:${string}` {
  return `nonce:${createHmac("sha256", secret).update(stable({ schemaVersion: "captcha-reveal-binding-nonce/v1", revealRef })).digest("hex")}`;
}
export function stable(value: unknown): string { if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`; if (value && typeof value === "object") return `{${Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)).map(([key, child]) => `${JSON.stringify(key)}:${stable(child)}`).join(",")}}`; return JSON.stringify(value); }
export function submittedEmailVerificationTerminalMailboxFailure(diagnosticRef: string) {
  return /(?:^|:)imap_(?:auth|tls)_failed(?:$|:)/u.test(diagnosticRef) || /(?:^|:)imap_command_(?:failed|timeout):login(?:$|:)/u.test(diagnosticRef);
}
/** The run's own fresh registration stopped because its mailbox reservation ended before any usable mail arrived
 * (the worker's settlement of EMAIL_VERIFICATION_RESERVATION_ENDED). It gets the submitted-account cleanup (lease
 * released, reservation cancelled, credential kept) through this predicate, kept apart from the broken-mailbox one on
 * purpose: our mailbox is fine, so EmailAccount.status stays unchanged (D14). */
export function submittedEmailVerificationReservationEnded(state: Pick<InternalFulfillment, "result" | "accountRoute" | "accountState" | "credentialRef">) {
  return state.result?.kind === "STOPPED"
    && state.result.diagnosticRef === "email-verification-mail-timeout:verification_reservation_ended"
    && state.result.disposition === "UNSUPPORTED"
    && state.result.next === "NEW_INTENT"
    && state.accountRoute === "FRESH_REGISTRATION"
    && state.accountState === "VERIFICATION_REQUIRED"
    && Boolean(state.credentialRef);
}

export function rejectedReceiptFact(diagnosticRef: "fulfillment-receipt-secret-detected" | "fulfillment-receipt-contract-invalid"): FulfillmentWorkFact {
  return Object.freeze({ kind: "WORK_STOPPED", disposition: "POLICY", next: "NONE", diagnosticRef });
}
export function boundedMoney(value: unknown, fallback: number) { const number = Number(value); return Number.isFinite(number) && number > 0 ? number : fallback; }
export function safeEntryPath(value: string, origin: string) { try { const url = new URL(value, origin); if (url.origin !== origin || url.search || url.hash || url.username || url.password) throw new Error(); return url.pathname || "/"; } catch { return "/"; } }

export function parsePlanningStop(raw: unknown): PlanningStop {
  const value = record(raw);
  if (value.state !== "STOPPED" || !["POLICY", "HUMAN_REQUIRED", "UNSUPPORTED", "BUDGET", "TRANSIENT", "INDETERMINATE"].includes(value.disposition)
    || !["NONE", "NEW_INTENT", "RETRY_LATER", "OPERATOR"].includes(value.next)
    || typeof value.diagnosticRef !== "string" || !/^[a-z0-9][a-z0-9:._-]{0,199}$/u.test(value.diagnosticRef)) throw new Error("FULFILLMENT_PLANNING_STOP_INVALID");
  return Object.freeze({ state: "STOPPED", disposition: value.disposition, next: value.next, diagnosticRef: value.diagnosticRef }) as PlanningStop;
}

export function parsePlanningStopPayload(raw: unknown): PlanningStop & Readonly<{ pageState: StructuredPageState }> {
  const payload = record(raw);
  if (payload.schemaVersion !== "fulfillment-planning-outcome/v1") throw new Error("FULFILLMENT_PLANNING_OUTCOME_INVALID");
  return Object.freeze({ ...parsePlanningStop(payload.result), pageState: parseCanonicalStructuredPageState(payload.sourceState) });
}

export function parsePlanningPrepared(raw: unknown): Readonly<{ ordinal: number; sourceState: StructuredPageState; decisionContextHash: string | null }> {
  const payload = record(raw);
  if (payload.schemaVersion !== "fulfillment-planning-prepared/v1" || typeof payload.planningAttemptRef !== "string"
    || !Number.isSafeInteger(payload.ordinal) || payload.ordinal < 1) throw new Error("FULFILLMENT_PLANNING_PREPARED_INVALID");
  const sourceState = parseCanonicalStructuredPageState(payload.sourceState);
  if (payload.semanticStateHash !== sourceState.hashes.semanticStateHash) throw new Error("FULFILLMENT_PLANNING_PREPARED_INVALID");
  const decisionContextHash = typeof payload.decisionContextHash === "string" && /^sha256:[a-f0-9]{64}$/u.test(payload.decisionContextHash)
    ? payload.decisionContextHash
    : null;
  return Object.freeze({ ordinal: payload.ordinal, sourceState, decisionContextHash });
}

export function parsePlanningAttemptEvent(eventType: string, raw: unknown) {
  if (eventType === ADAPTER_RESEARCH_PLAN) {
    const parsed = parseRecordedPlanPayload(raw);
    return Object.freeze({ ...parsed.planned, planningState: parsed.sourceState });
  }
  if (eventType === PLANNING_OUTCOME) {
    const parsed = parsePlanningStopPayload(raw);
    return Object.freeze({ state: parsed.state, disposition: parsed.disposition, next: parsed.next, diagnosticRef: parsed.diagnosticRef, planningState: parsed.pageState });
  }
  throw new Error("FULFILLMENT_PLANNING_ATTEMPT_EVENT_INVALID");
}

export function replayPlanningAttemptEvent(eventType: string, raw: unknown, current: StructuredPageState) {
  const replay = parsePlanningAttemptEvent(eventType, raw);
  const source = replay.planningState;
  if (source.hashes.semanticStateHash !== current.hashes.semanticStateHash) return planningReplayIncompatible(current);
  if (!("plan" in replay) || source.observationId === current.observationId && source.hashes.executionStateHash === current.hashes.executionStateHash) return Object.freeze({ ...replay, planningState: current });
  try {
    const actionIds = equivalentIdMap(source.actions, current.actions, (action) => semanticPlanningActionKey(action), "actionId");
    const surfaceKey = (surface: StructuredPageState["surfaces"][number]) => stable({ ...surface, surfaceId: undefined, commit: { ...surface.commit, evidenceRefs: undefined } });
    const surfaceIds = equivalentIdMap(source.surfaces, current.surfaces, surfaceKey, "surfaceId");
    const controlKey = (state: StructuredPageState, control: StructuredPageState["controls"][number]) => stable({
      ...control,
      controlId: undefined,
      surfaceId: undefined,
      surfaceRole: state.surfaces.find((surface) => surface.surfaceId === control.surfaceId)?.role ?? null,
      validation: control.validation.map(({ evidenceRef: _evidenceRef, ...validation }) => validation),
    });
    const controlIds = equivalentIdMap(source.controls, current.controls, (control) => controlKey(source, control), "controlId", (control) => controlKey(current, control));
    const evidenceRefs = equivalentIdMap(source.evidence, current.evidence, (evidence) => stable({ class: evidence.class, digest: evidence.digest }), "ref");
    const plan = {
      ...replay.plan,
      basedOn: { observationId: current.observationId, executionStateHash: current.hashes.executionStateHash, semanticStateHash: current.hashes.semanticStateHash },
      nodes: replay.plan.nodes.map((node) => {
        const preconditions = "preconditions" in node ? node.preconditions.map((precondition) => {
          if (precondition.kind === "SOURCE_STATE_MATCH") return { ...precondition, executionStateHash: current.hashes.executionStateHash, semanticStateHash: current.hashes.semanticStateHash };
          if (precondition.kind === "EVIDENCE_PRESENT") return { ...precondition, evidenceRef: mapped(evidenceRefs, precondition.evidenceRef) };
          if (precondition.kind === "CONTROL_ACTIONABLE") return { ...precondition, controlId: mapped(controlIds, precondition.controlId) };
          if (precondition.kind === "SURFACE_CURRENT") {
            const surfaceId = mapped(surfaceIds, precondition.surfaceId);
            return { ...precondition, surfaceId, formFingerprint: current.surfaces.find((surface) => surface.surfaceId === surfaceId)!.formFingerprint };
          }
          return precondition;
        }) : undefined;
        const postcondition = "postcondition" in node && node.postcondition.kind === "CONTROL_COMPLETION"
          ? { ...node.postcondition, controlId: mapped(controlIds, node.postcondition.controlId) }
          : "postcondition" in node ? node.postcondition : undefined;
        if (node.kind === "BROWSER_ACTION") return { ...node, actionId: mapped(actionIds, node.actionId), preconditions: preconditions!, postcondition: postcondition! };
        if (node.kind === "CAPABILITY_REQUEST") return { ...node, preconditions: preconditions!, postcondition: postcondition! };
        if (node.kind === "BOUNDARY" || node.kind === "STOP") return { ...node, evidenceRefs: node.evidenceRefs.map((ref) => mapped(evidenceRefs, ref)) };
        return node;
      }),
    };
    const rebound = validateRecordedPlan({ source: replay.source, plan: plan as TypedExecutionPlan, metrics: replay.metrics }, current);
    return Object.freeze({ ...rebound, planningState: current });
  } catch {
    return planningReplayIncompatible(current);
  }
}

function equivalentIdMap<T extends Record<K, string>, K extends keyof T>(source: T[], current: T[], sourceKey: (value: T) => string, id: K, currentKey: (value: T) => string = sourceKey) {
  const result = new Map<string, string>();
  for (const item of source) {
    const matches = current.filter((candidate) => currentKey(candidate) === sourceKey(item));
    if (matches.length !== 1) throw new Error("PLANNING_REPLAY_STATE_INCOMPATIBLE");
    result.set(item[id], matches[0]![id]);
  }
  return result;
}
function mapped(values: Map<string, string>, value: string) { const result = values.get(value); if (!result) throw new Error("PLANNING_REPLAY_STATE_INCOMPATIBLE"); return result; }
function planningReplayIncompatible(state: StructuredPageState) {
  return Object.freeze({ state: "STOPPED" as const, disposition: "INDETERMINATE" as const, next: "OPERATOR" as const, diagnosticRef: "planning-replay-state-incompatible", planningState: state });
}
export function safeDiagnostic(error: unknown) { return (error instanceof Error ? error.message : "unknown").replace(/[^A-Za-z0-9:_-]/gu, "_").slice(0, 120).toLowerCase(); }
function trustedReleaseSha() { const value = process.env.VERIFLOW_BUILD_SHA?.trim(); return value && /^[a-f0-9]{40}$/u.test(value) ? value : "0".repeat(40); }
