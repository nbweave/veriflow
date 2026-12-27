import type { FulfillmentRecovery } from "./platform-fulfillment-recovery-policy";
import type { IdentityDiscoveryOutcome, IdentityDiscoveryPage, LoginEmailConfirmationReport, StructuredPageState } from "@veriflow/shared";
import type { MailWaitDiagnostic } from "../worker/mail-wait-diagnostic";

type Brand<Value, Name extends string> = Value & { readonly __brand: Name };

export type PlacementIntentRef = Brand<string, "PlacementIntentRef">;
export type FulfillmentRef = Brand<string, "FulfillmentRef">;
export type WorkRef = Brand<string, "WorkRef">;

export type BusinessMilestone =
  | "ACCEPTED"
  | "OBSERVED"
  | "ACCOUNT_NOT_REQUIRED"
  | "ACCOUNT_PROVEN"
  | "PLACEMENT_DISPATCHED"
  | "VERIFIED_PUBLIC";

export type AdapterProjection =
  | Readonly<{ state: "NOT_EMITTED"; diagnosticRef: string }>
  | Readonly<{ state: "CANDIDATE"; adapterVersionId: string; routability: "UNKNOWN" }>
  | Readonly<{ state: "CERTIFIED_EXACT"; adapterVersionId: string; routability: "KNOWN" | "UNKNOWN" }>
  | Readonly<{ state: "CERTIFIED_FAMILY"; familyId: string; routability: "UNKNOWN" }>;

export type FulfillmentView =
  | Readonly<{
      state: "PROCESSING";
      ref: FulfillmentRef;
      milestone: BusinessMilestone;
      receiptId: string;
      spentUsd: number;
    }>
  | Readonly<{
      state: "SETTLED";
      ref: FulfillmentRef;
      receiptId: string;
      spentUsd: number;
      result:
        | Readonly<{ kind: "VERIFIED_PUBLIC"; publicUrl: string; evidenceId: string; adapter: AdapterProjection }>
        | Readonly<{ kind: "READONLY_RESEARCH_COMPLETE"; observationId: string; executionStateHash: string }>
        // Root1425 ACCOUNT_PROOF only: one bound existing account proven by a fresh clean login; nothing placed.
        | Readonly<{ kind: "ACCOUNT_PROVEN"; credentialRef: string; accountProofRef: string | null; executionStateHash: string }>
        | Readonly<{
            kind: "STOPPED";
            disposition: "POLICY" | "HUMAN_REQUIRED" | "UNSUPPORTED" | "BUDGET" | "TRANSIENT" | "INDETERMINATE";
            next: "NONE" | "NEW_INTENT" | "RETRY_LATER" | "OPERATOR";
            diagnosticRef: string;
          }>;
    }>;

export interface PlacementFulfillment {
  ensure(intent: PlacementIntentRef): Promise<FulfillmentRef>;
  inspect(ref: FulfillmentRef): Promise<FulfillmentView>;
}

export type MaterializePlacementIntentInput = Readonly<{
  idempotencyKey: string;
  siteId: string;
  candidateId: string;
  domain: string;
  canonicalOrigin: string;
  targetLink: Readonly<{
    id: string;
    url: string;
    anchor: string | null;
    description?: string | null;
    title?: string | null;
    renderedContent?: string | null;
    linkFormat: "plain_url" | "anchor_html" | "anchor_markdown" | "anchor_bbcode";
  }>;
  executionGrantId: string;
  placementApproval?: Readonly<{
    approvalRef: string;
    snapshotHash: string;
    contentHash: string;
    contextUrl: string;
  }>;
  policyVersion: string;
  releaseSha: string;
  cohortId: string | null;
  createdByRef: string;
  budget: Readonly<{ intentUsd: number; cohortUsd: number; modelRequestUsd: number }>;
}>;

export type MaterializedPlacementIntent = Readonly<MaterializePlacementIntentInput & {
  ref: PlacementIntentRef;
  createdAt: string;
  immutableHash: string;
}>;

export type WorkKind =
  | "OBSERVE_CURRENT_STATE"
  | "CLEAN_LOGIN"
  | "REGISTER"
  | "VERIFY_EMAIL"
  | "PLACE"
  | "VERIFY_PUBLIC"
  | "RECONCILE";

export type PublicVerificationInput = Readonly<{
  siteId: string;
  canonicalOrigin: string;
  publicUrl: string;
  targetUrl: string;
  observedHref: string;
  observedRel: readonly string[];
  expectedAnchor: string | null;
  observedAnchor: string;
  httpStatus: number;
  robotsIndexable: boolean;
  context: Readonly<{ mode: "ANONYMOUS"; generation: number; initialCookieCount: number; initialStorageEntryCount: number; authStateLoaded: false }>;
  checkedAt: string;
}>;

export type VerifiedPublicEvidence = Readonly<{
  status: "VERIFIED_PUBLIC";
  source: "ANONYMOUS_BROWSER";
  evidenceId: string;
  publicUrl: string;
  targetUrl: string;
  checkedAt: string;
  evidenceHash: string;
  input: PublicVerificationInput;
}>;

export type CanonicalTraceStep = Readonly<{
  sequence: number;
  actionId: string;
  semanticFamily: string;
  derivedIntent: StructuredPageState["actions"][number]["derivedIntent"];
  valueRef: StructuredPageState["actions"][number]["valueRef"];
  outcome: "ALREADY_SATISFIED" | "APPLIED_PROGRESS" | "DISPATCH_CONFIRMED" | "TERMINAL_EVIDENCE";
  sourceSemanticStateHash: string;
  resultSemanticStateHash: string;
  mutationIntentRef: string | null;
}>;

export type CanonicalTraceCandidate = Readonly<{
  schemaVersion: "canonical-trace-ir/v1";
  candidateRef: string;
  adapterVersionId: string;
  domain: string;
  status: "CANDIDATE_NOT_ROUTABLE";
  routability: "UNKNOWN";
  staticReplay: "PASS";
  familyFingerprint: string;
  publicEvidenceId: string;
  contract: Readonly<{
    schemaVersion: "site-contract/vnext-candidate-v1";
    exactDomain: string;
    accountRoute: "ACCOUNTLESS" | "ACCOUNT_REQUIRED";
    executor: Readonly<{ kind: "SEMANTIC_BROWSER" } | { kind: "TYPED_API"; contractHash: string }>;
    steps: Array<Readonly<{ semanticFamily: string; derivedIntent: CanonicalTraceStep["derivedIntent"]; valueRef: CanonicalTraceStep["valueRef"] }>>;
  }>;
}>;

export type OrdinaryWork = Readonly<{
  ref: WorkRef;
  fulfillmentRef: FulfillmentRef;
  kind: WorkKind;
  generation: number;
  policyVersion: string;
  inputHash: string;
  state: "QUEUED" | "CLAIMED" | "SETTLED";
  deliveryAttempts: number;
  notBefore?: string;
  executionFence?: Readonly<{
    requiredReleaseSha: string;
    noFollowup: true;
  }>;
}>;

export type CaptchaHydrationDiagnosticProjection = Readonly<{
  schemaVersion: "captcha-hydration-request/v1";
  method: "post" | "put" | "patch" | "delete" | "other";
  resource: "document" | "stylesheet" | "image" | "media" | "font" | "script" | "texttrack" | "xhr" | "fetch" | "eventsource" | "websocket" | "manifest" | "other";
  navigation: boolean;
  origin: "same" | "cross" | "invalid";
  frame: "main" | "other" | "unknown";
  bodySize: "none" | "small" | "medium" | "large";
  contentType: "form" | "json" | "plain" | "unsupported";
  headerClass: "safe" | "forbidden";
  headerCount: number;
  forbiddenHeaderKinds?: readonly ("standard" | "csrf" | "auth" | "cookie" | "custom")[];
  sessionCookie?: "fresh-registration";
  queryKeyCount: number;
  bodyKeyCount: number;
  fieldClass: "captcha" | "credential-like" | "unknown";
  targetHash: string;
  binding: "valid" | "invalid";
  formAction: "same" | "different" | "unknown";
  rejection: string | null;
}>;

export type FulfillmentWorkFact =
  | Readonly<{
      kind: "READONLY_RESEARCH_COMPLETED";
      pageState: StructuredPageState;
      httpStatus: number | null;
    }>
  | Readonly<{
      kind: "OBSERVATION_COMPLETED";
      pageState: StructuredPageState;
      accountRoute: "ACCOUNTLESS" | "EXISTING_ACCOUNT" | "FRESH_REGISTRATION";
      registrationPrefillReady: boolean;
      existingCredentialRef: string | null;
    }>
  | Readonly<{
      kind: "EXISTING_ACCOUNT_REJECTED";
      pageState: StructuredPageState;
      registrationPrefillReady: true;
      diagnosticRef: string;
    }>
  | Readonly<{
      kind: "REGISTRATION_COMPLETED";
      pageState: StructuredPageState;
      credentialRef: string;
      mailboxLeaseRef: string | null;
      authStateRef: string;
      mutationIntentRef: string;
      verificationRequired: boolean;
    }>
  | Readonly<{
      kind: "EMAIL_VERIFICATION_COMPLETED";
      pageState: StructuredPageState;
      mutationIntentRef: string;
      artifactRef: string;
    }>
  | Readonly<{
      /** Root2365: ONE admitted discovery login; always settled unproven, never a proof. */
      kind: "IDENTITY_DISCOVERY_OBSERVED";
      pageState: StructuredPageState;
      discoveryRef: string;
      credentialRef: string;
      mutationIntentRef: string;
      freshContextGeneration: number;
      outcome: IdentityDiscoveryOutcome;
      pages: ReadonlyArray<IdentityDiscoveryPage>;
      /** Optional, value-free post-GET stop observation; never used to advance the workflow. */
      challengeDiagnostic?: Readonly<{
        stopPredicate: "BLOCKERS" | "VERIFICATION_SELECTOR" | "VERIFICATION_PATH";
        blockerCodes: ReadonlyArray<StructuredPageState["blockers"][number]["code"]>;
        inspection: null | Readonly<{
          sameSiteUnusualRoute: boolean;
          expectedCodeWording: boolean;
          uniqueVisibleFillableCodeInput: boolean;
          visibleEnabledConfirmControl: boolean;
        }>;
      }>;
      /** Root2692: the finite login-email-confirmation report (CLEAN_LOGIN work only); never a code value. */
      loginEmailConfirmation?: LoginEmailConfirmationReport;
    }>
  | Readonly<{
      kind: "CLEAN_LOGIN_COMPLETED";
      pageState: StructuredPageState;
      accountProofRef: string;
      credentialRef: string;
      authStateRef: string;
      mutationIntentRef: string | null;
      freshContextGeneration: number;
      /** Root2692: see IDENTITY_DISCOVERY_OBSERVED. A SUBMITTED report is dispatch knowledge, never identity proof. */
      loginEmailConfirmation?: LoginEmailConfirmationReport;
    }>
  | Readonly<{
      kind: "PLACEMENT_COMPLETED";
      pageState: StructuredPageState;
      mutationIntentRef: string;
      publicUrl: string;
      persistence: "PROVEN" | "UNCERTAIN";
      dispatch: "CONFIRMED" | "UNCERTAIN";
    }>
  | Readonly<{
      kind: "MUTATION_DISPATCH_UNCERTAIN";
      operation: "REGISTRATION_SUBMIT" | "EMAIL_VERIFICATION_SUBMIT" | "LOGIN_SUBMIT" | "PLACEMENT_WRITE";
      pageState: StructuredPageState;
      mutationIntentRef: string;
      credentialRef: string | null;
      mailboxLeaseRef: string | null;
      authStateRef?: string | null;
      publicUrl: string | null;
      diagnosticRef?: string;
      /** Root2692: operation LOGIN_SUBMIT of a CLEAN_LOGIN work only. */
      loginEmailConfirmation?: LoginEmailConfirmationReport;
    }>
  | Readonly<{
      kind: "MUTATION_DISPATCH_NOT_STARTED";
      operation: "REGISTRATION_SUBMIT" | "EMAIL_VERIFICATION_SUBMIT" | "LOGIN_SUBMIT" | "PLACEMENT_WRITE";
      pageState: StructuredPageState;
      mutationIntentRef: string;
      disposition: "POLICY" | "UNSUPPORTED" | "TRANSIENT";
      next: "NONE" | "NEW_INTENT" | "RETRY_LATER";
      diagnosticRef: string;
    }>
  | Readonly<{
      kind: "PUBLIC_VERIFICATION_COMPLETED";
      publicUrl: string;
      evidenceId: string;
      verificationEvidence: VerifiedPublicEvidence;
      adapter: AdapterProjection;
      traceCandidateRef: string | null;
      canonicalTrace: CanonicalTraceStep[];
    }>
  | Readonly<{
      kind: "PUBLIC_VERIFICATION_TRANSIENT";
      diagnosticRef: string;
    }>
  | Readonly<{
      kind: "RECONCILIATION_COMPLETED";
      operation: "REGISTRATION_SUBMIT" | "EMAIL_VERIFICATION_SUBMIT" | "LOGIN_SUBMIT" | "PLACEMENT_WRITE";
      outcome: "EFFECT_EXISTS" | "EFFECT_ABSENT" | "INDETERMINATE";
      pageState: StructuredPageState;
      publicUrl: string | null;
    }>
  | Readonly<{
      kind: "WORK_STOPPED";
      disposition: "POLICY" | "HUMAN_REQUIRED" | "UNSUPPORTED" | "BUDGET" | "TRANSIENT" | "INDETERMINATE";
      next: "NONE" | "NEW_INTENT" | "RETRY_LATER" | "OPERATOR";
      diagnosticRef: string;
      pageState?: StructuredPageState;
      captchaHydration?: CaptchaHydrationDiagnosticProjection;
      /** W3 (additive, VERIFY_EMAIL only): the mail wait's finite diagnostic, allowlist-validated by canonicalFact. */
      mailDiagnostic?: MailWaitDiagnostic;
    }>;

export type FulfillmentAccountState = "NONE" | "ACCOUNT_NOT_REQUIRED" | "EXISTING_SELECTED" | "FRESH_LEASED" | "REGISTERED" | "VERIFICATION_REQUIRED" | "VERIFIED" | "CLEAN_LOGIN_VERIFIED" | "ACCOUNT_PROVEN";
export type FulfillmentPlacementState = "NONE" | "DISCOVERED" | "INTENT_PREPARED" | "DISPATCHED" | "PERSISTED" | "VERIFIED_PUBLIC";

export type FulfillmentWorkContext = Readonly<{
  milestone: BusinessMilestone;
  version: number;
  accountRoute: "ACCOUNTLESS" | "EXISTING_ACCOUNT" | "FRESH_REGISTRATION" | null;
  accountState: FulfillmentAccountState;
  placementState: FulfillmentPlacementState;
  latestPageState: StructuredPageState | null;
  credentialRef: string | null;
  authStateRef: string | null;
  mailboxLeaseRef: string | null;
  verificationMailMissing?: boolean;
  automaticRecovery?: FulfillmentRecovery;
  recoveryAttempts?: Partial<Record<WorkKind, number>>;
  pendingReconciliation: "REGISTRATION_SUBMIT" | "EMAIL_VERIFICATION_SUBMIT" | "LOGIN_SUBMIT" | "PLACEMENT_WRITE" | "PUBLIC_VERIFICATION" | null;
  candidatePublicUrl: string | null;
}>;

export interface FulfillmentWorkAdapter {
  execute(input: Readonly<{
    work: OrdinaryWork;
    intent: MaterializedPlacementIntent;
    current: FulfillmentWorkContext;
  }>): Promise<FulfillmentWorkFact>;
}

export type InternalFulfillment = Readonly<{
  ref: FulfillmentRef;
  intentRef: PlacementIntentRef;
  version: number;
  milestone: BusinessMilestone;
  receiptId: string;
  spentUsd: number;
  result: Extract<FulfillmentView, { state: "SETTLED" }>["result"] | null;
  accountRoute: "ACCOUNTLESS" | "EXISTING_ACCOUNT" | "FRESH_REGISTRATION" | null;
  latestPageState: StructuredPageState | null;
  accountState: FulfillmentAccountState;
  placementState: FulfillmentPlacementState;
  credentialRef: string | null;
  authStateRef: string | null;
  mailboxLeaseRef: string | null;
  verificationMailMissing?: boolean;
  automaticRecovery?: FulfillmentRecovery;
  recoveryAttempts?: Partial<Record<WorkKind, number>>;
  pendingReconciliation: "REGISTRATION_SUBMIT" | "EMAIL_VERIFICATION_SUBMIT" | "LOGIN_SUBMIT" | "PLACEMENT_WRITE" | "PUBLIC_VERIFICATION" | null;
  candidatePublicUrl: string | null;
  traceCandidateRef: string | null;
  /** Present only on an operator-selected submitted-account recovery. */
  accountRecovery?: AccountRecoveryMarker;
  /** ACTIVATION_ONLY only: the value-free class of the one EMAIL_VERIFICATION_SUBMIT while it awaits reconciliation. */
  activationDispatch?: AccountActivationDispatchClass;
}>;

export type AccountActivationDispatchClass =
  | "unproven"
  | "rejected"
  | "preexisting-session"
  | "account-status-unproven"
  | "echo-unverifiable"
  | "session-unchanged"
  | "unbound"
  | "navigation-refused"
  | "navigation-guard-failed"
  | "navigation-failed"
  | "navigation-interrupted"
  | "non-2xx"
  | "result-observation-failed"
  | "unknown";

/** Visible policy marker of an explicitly selected recovery or one-time e-mail activation of one submitted,
 * unconfirmed browser account. Neither mode ever registers, places or verifies a public page. */
export type AccountRecoveryMarker =
  | Readonly<{ credentialId: string; mode: "ACCOUNT_ONLY" }>
  | Readonly<{ credentialId: string; mode: "ACTIVATION_ONLY"; reservationLifecycleId: string }>;

export const ACCOUNT_RECOVERY_AUTHORITY_EXCLUSIVE = "ACCOUNT_RECOVERY_AUTHORITY_EXCLUSIVE" as const;
export const ACCOUNT_RECOVERY_CONFIRMED = "account-recovery:confirmed";
export const ACCOUNT_RECOVERY_ACTIVATION_NEEDED = "account-recovery:activation-needed";
export const ACCOUNT_RECOVERY_REJECTED = "account-recovery:rejected";
export const ACCOUNT_RECOVERY_UNKNOWN = "account-recovery:unknown";
export const ACCOUNT_ACTIVATION_PREFIX = "account-activation";
export const ACCOUNT_ACTIVATION_VERIFIED = "account-activation:verified";

function validMarkerId(value: unknown): value is string {
  return typeof value === "string" && Boolean(value.trim()) && value === value.trim() && value.length <= 200 && !/[\r\n\0]/u.test(value);
}

/** Absent means an ordinary run. Anything malformed is INVALID and must fail
 * closed; it is never read as absent. */
export function parseAccountRecoveryMarker(value: unknown): AccountRecoveryMarker | null | "INVALID" {
  if (value === undefined) return null;
  if (!value || typeof value !== "object" || Array.isArray(value)) return "INVALID";
  const record = value as Record<string, unknown>;
  if (!validMarkerId(record.credentialId)) return "INVALID";
  if (record.mode === "ACCOUNT_ONLY") {
    if (Object.keys(record).some((key) => key !== "credentialId" && key !== "mode")) return "INVALID";
    return Object.freeze({ credentialId: record.credentialId, mode: "ACCOUNT_ONLY" as const });
  }
  if (record.mode === "ACTIVATION_ONLY") {
    if (Object.keys(record).some((key) => key !== "credentialId" && key !== "mode" && key !== "reservationLifecycleId")) return "INVALID";
    if (!validMarkerId(record.reservationLifecycleId)) return "INVALID";
    return Object.freeze({ credentialId: record.credentialId, mode: "ACTIVATION_ONLY" as const, reservationLifecycleId: record.reservationLifecycleId });
  }
  return "INVALID";
}

export type FulfillmentEvent = Readonly<{
  ref: string;
  fulfillmentRef: FulfillmentRef;
  sequence: number;
  kind: "FULFILLMENT_ACCEPTED" | FulfillmentWorkFact["kind"];
  inputHash: string;
  outputHash: string;
  payload: Readonly<Record<string, unknown>> | FulfillmentWorkFact;
}>;
