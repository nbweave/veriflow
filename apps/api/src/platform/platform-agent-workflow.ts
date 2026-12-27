import type { SiteIntelligenceResult } from "./platform-site-intelligence";
import type { PlatformExecutionScope } from "./platform-conveyor-contract";
import type { PlacementExecutionFence } from "./platform-conveyor-contract";
import { assessRegistrationSurface, deriveAgentMutationIntent, selectActiveBusinessForm, semanticActionFamily } from "./platform-registration-progress";
import { assessStructuredPlacement, type StructuredPlacementGroup } from "./platform-structured-placement";
import type { AgentProviderAttemptDiagnostic, AgentProviderFailure, AgentProviderOutputClassification, PlatformModelPort } from "./platform-model-port";

export type { AgentProviderAttemptDiagnostic, AgentProviderFailure, AgentProviderOutputClassification } from "./platform-model-port";

export type AgentBusinessStage = "OBSERVING" | "REGISTERING" | "VERIFYING_EMAIL" | "LOGGING_IN" | "PLACING" | "VERIFYING_PUBLIC";
export type AgentBusinessFormRole = "REGISTRATION" | "LOGIN" | "PROFILE" | "UNKNOWN";
export type AgentBusinessFormBlocker = "CAPTCHA" | "MFA" | "PHONE" | "PAYMENT";
export type AgentExecutionScope = PlatformExecutionScope;
export type AgentCredentialPath = "fresh-registration" | "existing-account-proof";
export type AccountLineage = "SAME_ACCOUNT_PROVEN" | "ACCOUNT_LINEAGE_COMPATIBLE" | "ACCOUNT_LINEAGE_UNKNOWN" | "ACCOUNT_LINEAGE_MISMATCH";
export type AgentPlacementHint = {
  preferredEditUrl?: string;
  websiteFieldHint?: string;
  saveControlHint?: string;
  expectedPublicProfileUrl?: string;
  expectedPublicProfilePattern?: string;
  historicalEvidenceRef: string;
  accountLineage: AccountLineage;
  allowCurrentDiscovery?: boolean;
  groupActionHistory?: "GROUP_ACTION_NO_EFFECT";
};
export type AgentBoundary = "NONE" | "REGISTRATION_FORM" | "EMAIL_VERIFICATION" | "ACCOUNT_CONFIRMED" | "LOGIN_FORM" | "AUTHENTICATED_ACCOUNT" | "PROFILE_SURFACE" | "PUBLIC_PROFILE";
/** Refs supported by the existing exact-adapter compiler. */
export type AgentValueRef = "EMAIL" | "PASSWORD" | "PASSWORD_CONFIRMATION" | "USERNAME" | "PROFILE_ADDRESS" | "WEBSITE" | "DISPLAY_NAME";
/** Runtime-only account-proof refs stay outside adapter compilation until a
 * later milestone explicitly certifies their replay semantics. */
export type AgentRuntimeValueRef = AgentValueRef | "EMAIL_VERIFICATION_CODE" | "LOGIN_IDENTIFIER";
export type AgentToolName = "NONE" | "NAVIGATE" | "CLICK" | "FILL" | "CHECK" | "SELECT_OPTION";
export type AgentDecisionKind = "TOOL_CALL" | "BOUNDARY_REACHED" | "NEEDS_OPERATOR" | "TERMINAL_FAILURE";
export type AgentCausalBlockerCode = "ACTIVE_VALIDATION_BLOCKER" | "CAPTCHA_PRESENT" | "REQUIRED_CONTROL_UNAVAILABLE" | "REMOTE_SUBMIT_OUTCOME_UNKNOWN" | "TOOL_FAILURE";
export type AgentCausalEvidence = { ref: string; blockerCode: AgentCausalBlockerCode };

export type AgentClipAapabilities = { fill: boolean; check: boolean; click: boolean; select: boolean };
export type AgentClipAompletion = "EMPTY" | "PRESENT" | "SATISFIED" | "CHECKED" | "UNCHECKED" | "UNKNOWN";
export type AgentSemanticRole = "EMAIL" | "PASSWORD" | "PASSWORD_CONFIRMATION" | "USERNAME" | "LOGIN_IDENTIFIER" | "EMAIL_VERIFICATION_CODE" | "PROFILE_ADDRESS" | "DISPLAY_NAME" | "WEBSITE" | "WEBSITE_TITLE" | "WEBSITE_ADD" | "WEBSITE_SAVE" | "PROFILE_SAVE" | "COUNTRY" | "CATEGORY" | "UNKNOWN";
export type AgentValidationCode = "EMAIL_ALREADY_REGISTERED" | "REQUIRED" | "INVALID_FORMAT" | "ALREADY_TAKEN" | "TOO_SHORT" | "TOO_LONG" | "SERVER_REJECTED_SATISFIED_CONTROL" | "FORM_VALIDATION_UNASSIGNED";
export type AgentValidationFact = { domain: string; formIdentity: string; evidenceRunId: string; observedAt: string; role: AgentSemanticRole; code: AgentValidationCode; active: boolean; controlId?: string; resolution?: "EXPLICITLY_RESOLVED" | "CREDENTIAL_REPLACED" | "INVALID_PROVENANCE" };
/** Materializes immutable validation history without allowing a newer passive
 * snapshot to erase an older causal blocker. Explicit resolutions close their
 * exact group; invalid-provenance dispositions close only the targeted source. */
export function materializeAgentValidationFacts(facts: AgentValidationFact[]) {
  const groups = new Map<string, AgentValidationFact[]>();
  for (const fact of facts) {
    const key = `${fact.domain.toLowerCase().replace(/^www\./u, "")}:${fact.formIdentity}:${fact.role}:${fact.code}`;
    const group = groups.get(key) ?? [];
    group.push(fact);
    groups.set(key, group);
  }
  const materialized: AgentValidationFact[] = [];
  for (const group of groups.values()) {
    const newest = (values: AgentValidationFact[]) => values.reduce((selected, fact) => Date.parse(fact.observedAt) > Date.parse(selected.observedAt) ? fact : selected);
    const invalid = group.filter((fact) => !fact.active && fact.resolution === "INVALID_PROVENANCE");
    const active = group.filter((fact) => fact.active && !invalid.some((disposition) => disposition.evidenceRunId === fact.evidenceRunId && disposition.controlId === fact.controlId));
    const resolved = group.filter((fact) => !fact.active && fact.resolution === "EXPLICITLY_RESOLVED");
    if (!active.length && invalid.length) { materialized.push(newest(invalid)); continue; }
    if (!active.length) { materialized.push(newest(group)); continue; }
    const activeFact = newest(active);
    const resolvedFact = resolved.length ? newest(resolved) : null;
    materialized.push(resolvedFact && Date.parse(resolvedFact.observedAt) > Date.parse(activeFact.observedAt) ? resolvedFact : activeFact);
  }
  return materialized.slice(0, 16);
}
export type AgentControl = { id: string; kind: "input" | "button" | "link"; type?: string; name?: string; label: string; disabled?: boolean; required?: boolean; requiredSource?: "DOM" | "SERVER_VALIDATION" | "BOTH" | "UNKNOWN"; semanticRole?: AgentSemanticRole; validation?: { codes: AgentValidationCode[]; blocking: boolean }; formId?: string; formAssociation?: "OWNING_FORM" | "FORM_ATTRIBUTE"; declarativeCommit?: { method: "POST" | "PUT" | "PATCH"; actionPath?: string; serializesOwningForm: true; evidence: "INLINE_FORMDATA_MUTATION" | "NATIVE_FORM_SUBMIT" | "CURRENT_DYNAMIC_FORM_SERIALIZER" }; structuralContainerId?: string; structuralContainerFingerprint?: string; valueFingerprint?: string; options?: Array<{ value: string; label: string }>; capabilities: AgentClipAapabilities; completion: AgentClipAompletion };
export type RegistrationCommitContract = {
  surfaceId: string;
  ownerId: string;
  controlId: string;
  commitKind: "NATIVE_FORM_SUBMIT" | "DECLARATIVE_BUTTON_SUBMIT" | "JS_BOUND_OWNED_ACCOUNT_ACTION" | "UNKNOWN";
  sameOrigin: boolean;
  current: boolean;
  supported: boolean;
  structuralEvidence: string[];
  declarativeEvidence: string[];
  postFillEvidence: "NOT_REQUIRED" | "AWAITING_REQUIRED_FIELDS" | "REQUIRED_FIELDS_SATISFIED";
  confidence: number;
  reasonCode: string;
};
export type AgentPreparedRowDescriptor = { formFingerprint: string; structuralFingerprint: string; ordinal: number; siblingCount: number; urlName: string; titleName?: string; containerFingerprint?: string; valueFingerprint?: string; previousFingerprint?: string; nextFingerprint?: string; urlCompletion: AgentClipAompletion; titleCompletion?: AgentClipAompletion };
export type AgentPreparedRowLineage = { selected: AgentPreparedRowDescriptor; rows: AgentPreparedRowDescriptor[]; selection: "SELECTED_EMPTY_PREPARATION_ROW"; lastAction?: { valueRef: "WEBSITE" | "DISPLAY_NAME"; expectedTransition: "EMPTY_TO_SATISFIED"; completed: true } };
export type AgentFormProgress = { requiredControls: number; satisfiedRequiredControls: number; blockingRequiredControls: number; serverBlockingControls?: number; submitCandidateAvailable: boolean; formReadyForSubmit: boolean };
export type AgentCompletedSemanticAction = { tool: "FILL"; controlId: string; valueRef: AgentRuntimeValueRef } | { tool: "CHECK" | "SELECT_OPTION"; controlId: string };
export type AgentRegistrationSubmitTransition = { submitCompleted: true; submitIntentObserved?: true; dispatch?: "CLIENT_BLOCKED" | "REQUEST_DISPATCHED"; responseStatusClass: "NONE" | "2XX" | "3XX" | "4XX" | "5XX"; redirectOccurred: boolean; finalPath: string };
export type RegistrationPostSubmitSettlement = {
  started: true;
  immediateOutcome: "AMBIGUOUS_2XX_3XX";
  observationCount: 1;
  evidenceDelta: Array<"VALIDATION" | "VERIFICATION" | "ACCOUNT" | "AUTHENTICATION" | "FORM" | "PATH">;
  finalAdjudication: "VALIDATION_REJECTED" | "VERIFICATION_REQUIRED" | "ACCOUNT_EVIDENCE" | "AUTHENTICATED" | "NEW_SEMANTIC_SURFACE" | "CONTINUATION_UNPROVEN";
  continuationType: "VALIDATION_CORRECTION" | "MAILBOX_VERIFICATION" | "ACCOUNT_CONFIRMATION" | "SEMANTIC_CONTINUATION" | "TERMINAL";
};
export type RegistrationPostSubmitEvidence = AgentRegistrationSubmitTransition & { authEvidencePresent: boolean; verificationEvidencePresent: boolean; accountSuccessEvidencePresent: boolean; currentRegistrationValidationPresent: boolean; sessionTransitionObserved: boolean; settlement?: RegistrationPostSubmitSettlement };
export type AgentAccountProofProgress = {
  emailVerification: "NOT_REQUIRED" | "PENDING" | "LINK_AVAILABLE" | "CODE_AVAILABLE" | "VERIFIED" | "FAILED";
  account: "UNCONFIRMED" | "REGISTRATION_ACCEPTED" | "VERIFIED" | "CLEAN_LOGIN_PENDING" | "CLEAN_LOGIN_VERIFIED";
  evidenceRefs: string[];
};
export type AgentObservation = {
  domain: string;
  currentUrl: string;
  businessStage: AgentBusinessStage;
  pageType: "UNKNOWN" | "REGISTRATION" | "LOGIN" | "PROFILE" | "PUBLIC_PROFILE";
  forms: Array<{ id: string; method: string; actionPath: string; actionSafe?: boolean; semanticRole?: AgentBusinessFormRole; blockers?: AgentBusinessFormBlocker[]; controls: AgentControl[]; progress: AgentFormProgress; registrationCommit?: RegistrationCommitContract; commitState?: { dirty: boolean; saveRequired: boolean }; autosave?: { controlId: string; trigger: "BLUR"; method: "POST" | "PUT" | "PATCH"; actionPath: string; currentEvidence: "DECLARED_SAME_ORIGIN_MUTATION" } }>;
  activeBusinessForm?: { formId: string; semanticRole: AgentBusinessFormRole; fingerprint: string; blockers: AgentBusinessFormBlocker[]; ignoredFormIds: string[] } | null;
  pageBlockers?: AgentBusinessFormBlocker[];
  actions: AgentControl[];
  completedSemanticActions: AgentCompletedSemanticAction[];
  validationFacts?: AgentValidationFact[];
  credentialPath?: "existing-credential" | "existing-account-proof" | "fresh-credential";
  links: Array<{ id: string; label: string; url: string }>;
  validationErrors: string[];
  authEvidence: string[];
  captcha: { state: "ABSENT" | "PRESENT" | "UNKNOWN"; evidence: string[]; formIds?: string[]; pageGlobal?: boolean };
  relevantText: string[];
  previousAction: { tool: Exclude<AgentToolName, "NONE">; controlId?: string; url?: string; valueRef?: AgentRuntimeValueRef } | null;
  previousResult: AgentToolResult | null;
  registrationPostSubmitEvidence?: RegistrationPostSubmitEvidence;
  accountProofProgress?: AgentAccountProofProgress;
  historicalRemoteMutationRisk?: { present: boolean; blocksCurrentCredential: boolean };
  registrationRetry?: { firstSubmitOutcome: "NOT_ATTEMPTED" | "PENDING" | "REGISTRATION_VALIDATION_REJECTED" | "SUCCESS_OR_VERIFICATION" | "UNKNOWN"; activeValidationBlockers: Array<{ role: AgentSemanticRole; code: AgentValidationCode }>; correctiveActionsSinceSubmit: number; secondSubmitEligible: boolean };
  authSettlement?: { observationCount: 1 };
  placementPreparation?: { websiteFilled: boolean; titleFilled: boolean; lineage?: AgentPreparedRowLineage };
  placementCommitHistory?: "GROUP_ACTION_NO_EFFECT";
  dialogs?: Array<{ role: "DIALOG" | "MODAL"; label: string }>;
  registrationMaterialization?: { status: "READY" | "EXHAUSTED"; observations: number; changes: number; durationMs: number };
};

export type AgentDecision = {
  kind: AgentDecisionKind;
  tool: AgentToolName;
  controlId: string | null;
  url: string | null;
  valueRef: AgentRuntimeValueRef | null;
  boundary: AgentBoundary;
  reasonCode: "CONTINUE" | "BOUNDARY_CONFIRMED" | "HUMAN_GATE" | "POLICY_BLOCKED" | "INSUFFICIENT_EVIDENCE" | "NO_SAFE_ACTION";
  confidence: number;
  causalBlockerCode?: AgentCausalBlockerCode | null;
  evidenceRefs?: string[];
};

export type AgentPlanType = "REGISTRATION_PLAN" | "LOGIN_PLAN" | "PLACEMENT_PLAN" | "REPAIR_PLAN";
export type AgentPlanContract = { allowedPlanTypes: AgentPlanType[]; placementNavigationOnly: boolean };
export type AgentPlanStep = { tool: Exclude<AgentToolName, "NONE">; controlId: string | null; url: string | null; valueRef: AgentRuntimeValueRef | null };
export type AgentPlan = { kind: "PLAN"; planType: AgentPlanType; steps: AgentPlanStep[]; boundary: "NONE"; reasonCode: "CONTINUE"; confidence: number; causalBlockerCode?: null; evidenceRefs?: [] };

export type AgentToolCall = { tool: "NAVIGATE"; url: string } | { tool: "CLICK" | "CHECK" | "SELECT_OPTION"; controlId: string } | { tool: "FILL"; controlId: string; valueRef: AgentRuntimeValueRef };
export type AgentCompilerToolCall = Exclude<AgentToolCall, { tool: "FILL" }> | { tool: "FILL"; controlId: string; valueRef: AgentValueRef };
export type AgentAdmissibleAction = AgentToolCall & { formId?: string };
export type AgentMutationIntent = "REGISTRATION_SUBMIT" | "LOGIN_SUBMIT" | "EMAIL_VERIFICATION_SUBMIT" | "PLACEMENT_WRITE" | "NAVIGATION" | "NON_MUTATING_CONTROL" | "UNKNOWN_MUTATION";
export type AgentMutationTelemetry = { mutationIntent: AgentMutationIntent; dispatched: boolean; registrationCounterDelta: number; loginCounterDelta: number; placementCounterDelta: number; guardCode?: string };
export type AgentLoginSessionDelta = { freshContext: boolean; beforeCookieCount: number; afterCookieCount: number; sameHostCookieStateChanged: boolean; cookieNameSetChanged: boolean; previousPath: string; resultingPath: string };
export type AgentAuthAdjudication = {
  loginSubmitDispatched: boolean;
  freshContext: boolean;
  resultingUrl: string;
  pageType: AgentObservation["pageType"];
  strongSignals: string[];
  supportingSignals: string[];
  sessionDelta: boolean;
  settlementObservations: number;
  verdict: "CLEAN_LOGIN_VERIFIED" | "LOGIN_INVALID_CREDENTIALS" | "LOGIN_CHALLENGE_REQUIRED" | "LOGIN_AUTH_EVIDENCE_INSUFFICIENT" | "LOGIN_SESSION_NOT_ESTABLISHED" | "LOGIN_SURFACE_UNAVAILABLE" | "CLEAN_LOGIN_CONTEXT_NOT_FRESH";
};
export type AgentPlacementPersistence = { status: "PROVEN"; evidence: "EXACT_TARGET_AFTER_RELOAD"; exactTargetCount: 1; finalPath: string; globalTargetMatches?: number; preparedRowOrdinal?: number };
export type AgentPlacementCommitEvidence = { actionId: string; ownership: "PLACEMENT_GROUP_ACTION" | "PLACEMENT_FORM_ACTION" | "PLACEMENT_AUTOSAVE_ACTION"; commitPhase: "COMMIT"; method: "POST" | "PUT" | "PATCH"; endpoint: string; dispatched: boolean; responseClass: "NONE" | "2XX" | "3XX" | "4XX" | "5XX"; businessMutationDelta: 0 | 1 };
export type AgentPlacementGroupActionOutcome = "GROUP_REMOTE_COMMIT_DISPATCHED" | "GROUP_LOCAL_TRANSITION_PROVEN" | "GROUP_ACTION_NO_EFFECT" | "GROUP_ACTION_AMBIGUOUS";
export type AgentPlacementCommitTransition = { verdict: "FORM_COMMIT_REQUIRED" | "GROUP_REMOTE_COMMIT_DISPATCHED" | "GROUP_ACTION_NO_EFFECT" | "GROUP_ACTION_AMBIGUOUS"; groupActionOutcome: AgentPlacementGroupActionOutcome; groupMutationDispatched: boolean; beforeRowCount?: number; afterRowCount?: number; evidence?: string[] };
export type AgentToolResult = ({ ok: true; code: "COMPLETED" | "NO_OP"; detail?: string; registrationSubmitTransition?: AgentRegistrationSubmitTransition } | { ok: false; code: string; detail: string; retrySameAction?: false; browserMutation?: false }) & { mutation?: AgentMutationTelemetry; placementPersistence?: AgentPlacementPersistence; placementCommit?: AgentPlacementCommitTransition; placementCommitEvidence?: AgentPlacementCommitEvidence; loginSessionDelta?: AgentLoginSessionDelta; authAdjudication?: AgentAuthAdjudication };
export type AgentBrowserMetrics = { browserContexts: number; navigations: number; registrationSubmissions: number; captchaSolves: number; mailboxWaits: number; loginAttempts: number; placementWrites: number; publicVerifications: number };
export type AgentExecutionTraceStep = { stage: AgentBusinessStage; observation: AgentObservation; call: AgentCompilerToolCall; result: AgentToolResult };
export type AgentBusinessPlacementEvidence = {
  source: "agent_anonymous_public_verifier";
  status: "VERIFIED";
  publicUrl: string;
  finalUrl: string;
  httpStatus: number;
  classification: "blocked" | "non_indexable" | "public_nofollow" | "strict_dofollow";
  canonicalUrl?: string | null;
  robotsDirectives?: string[];
  matchedLinkRels?: string[];
  matchedAssertions: string[];
  checkedAt: string;
};
export type AgentPlacementCompletion = { result: AgentToolResult; businessEvidence?: AgentBusinessPlacementEvidence; adapterVersionId?: string; deterministicReplay: boolean; browserContexts?: number; publicVerifications?: number };
export type AgentWorkflowOutcome = {
  outcome: "ACCOUNT_PROVEN" | "VERIFIED_PUBLIC" | "BOUNDARY_REACHED" | "NEEDS_OPERATOR" | "TERMINAL_FAILURE";
  boundary: AgentBoundary;
  reasonCode: string;
  executionScope: AgentExecutionScope;
  model: string | null;
  aiCalls: number;
  toolCalls: number;
  replans: number;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  providerRetries: number;
  executionFence?: PlacementExecutionFence;
  browser: AgentBrowserMetrics;
  registrationStatus: "NOT_STARTED" | "REGISTERING" | "SUBMITTED" | "ACCOUNT_CONFIRMED";
  emailVerificationStatus: "NOT_REQUIRED" | "PENDING" | "VERIFIED" | "FAILED";
  cleanLoginStatus: "NOT_STARTED" | "LOGGING_IN" | "CLEAN_LOGIN_VERIFIED" | "FAILED";
  placementStatus?: "NOT_STARTED" | "PLACING" | "SUBMITTED" | "VERIFIED_PUBLIC" | "FAILED";
  credentialPath?: AgentCredentialPath;
  businessEvidence?: AgentBusinessPlacementEvidence;
  adapterVersionId?: string;
  deterministicReplay?: boolean;
  plans?: number;
  plannedActions?: number;
  repairCalls?: number;
  decisionCorrectionCalls?: number;
  averageActionsPerPlan?: number;
  credentialAllocated?: boolean;
  resourcesAllocated?: number;
  schemaRepairCalls?: number;
  terminalReconsiderationCalls?: number;
  intelligenceDisposition?: SiteIntelligenceResult["suitability"];
  preAdmissionBlocker?: string | null;
  authenticatedPlacementDiscoveryInvoked?: boolean;
  placementSurfaceFound?: boolean;
  structuredPlacementGroupFound?: boolean;
  placementPattern?: string | null;
  placementGroupId?: string | null;
  placementGroupControls?: string[];
  placementSemanticCandidates?: string[];
  placementDiscoveryBlocker?: string | null;
  authenticatedSurfacePaths?: string[];
  writableWebsiteTarget?: boolean;
  commitMechanism?: string | null;
  currentRuntimeSupport?: "SUPPORTED" | "UNSUPPORTED" | null;
  publicIdentityReadiness?: "CURRENT_ACCOUNT_BOUND" | "SAME_ACCOUNT_HISTORICAL_CONFIRMED" | "PATTERN_ONLY" | "UNBOUND" | null;
  readyWithCurrentRuntime?: boolean;
  repeatedCheckpointVisits?: number;
  rollbackCount?: number;
  noProgressProviderCalls?: number;
  navigationCycles?: number;
  aiRequiredDecisions?: number;
  deterministicSteps?: number;
};

/** Compatibility name for the single canonical model boundary. */
export type StructuredOutputProvider = PlatformModelPort;
export interface AgentBrowserSession {
  observe(input: { stage: AgentBusinessStage; previousAction: AgentObservation["previousAction"]; previousResult: AgentToolResult | null }): Promise<AgentObservation>;
  execute(call: AgentToolCall): Promise<AgentToolResult>;
  /** Binds opaque valueRefs after a current registration surface is proven,
   * without discarding the live SPA/dialog context. */
  bindCredential?(credentialId: string, loginIdentifierRef?: "EMAIL" | "USERNAME"): Promise<void> | void;
  metrics(): AgentBrowserMetrics;
  close(): Promise<void>;
  /** Deterministic business hooks; they are not exposed in the AI schema. */
  openTrustedVerification?(url: string): Promise<AgentToolResult>;
  /** Stores a short-lived secret in the browser runtime. The value is never
   * represented in observations, plans, tool calls, events or auth state. */
  setOpaqueValue?(ref: "EMAIL_VERIFICATION_CODE", value: string): void;
  exportAuthState?(): Promise<{ initialCookieCount: number; storageState: unknown; currentUrl?: string; cookieNames?: string[]; loginSessionDelta?: AgentLoginSessionDelta }>;
  /** Irreversibly narrows the current authenticated context to GET/HEAD and
   * explicit same-host navigation for the remainder of this attempt. */
  enterAuthenticatedReadOnlyMode?(): Promise<void> | void;
  regenerateValue?(ref: AgentRuntimeValueRef): void;
}
export interface AgentBrowserFactory {
  preflightAccountProof?(): Promise<void>;
  open(input: { runId: string; domain: string; startUrl: string; credentialPath?: AgentCredentialPath; credentialId?: string; validationFacts?: AgentValidationFact[]; loginIdentifierRef?: "EMAIL" | "USERNAME"; placementHint?: AgentPlacementHint; deferCredentialBinding?: boolean }): Promise<AgentBrowserSession>;
}
/** Deep account business seam. Its implementation owns credentials, mailbox,
 * verification consumption, account persistence and the fresh login context. */
export interface AgentRegistrationSession extends AgentBrowserSession {
  settleRegistrationSubmit?(input: { timeoutMs: number }): Promise<AgentObservation>;
  settleCleanLogin?(input: { timeoutMs: number }): Promise<AgentObservation>;
  verifyEmail(input?: { timeoutMs: number }): Promise<AgentToolResult>;
  confirmAccount(observation: AgentObservation): Promise<AgentToolResult>;
  startCleanLogin(): Promise<AgentToolResult>;
  confirmCleanLogin(observation: AgentObservation): Promise<AgentToolResult>;
  /** Optional M3 deep seam. The implementation owns fresh-anonymous
   * verification, evidence persistence, exact-adapter compilation and AI-off replay. */
  completePlacement?(input: { observation: AgentObservation; trace: AgentExecutionTraceStep[] }): Promise<AgentPlacementCompletion>;
  /** Follow-up only. It runs after VERIFIED_PUBLIC has committed and cannot
   * revoke business evidence if candidate compilation fails. */
  emitAdapterCandidate?(input: { observation: AgentObservation; trace: AgentExecutionTraceStep[] }): Promise<void>;
}
export interface AgentWorkflowStore {
  load(runId: string): Promise<{ runId: string; siteId: string; intentRef: string; cohortRef?: string; policyVersion: string; domain: string; startUrl: string; terminalOutcome: AgentWorkflowOutcome | null; budgetMaxUsd: number; spentUsd: number; globalBudgetMaxUsd?: number; globalSpentUsd?: number; maxRegistrationSubmissions?: number; executionScope?: AgentExecutionScope; executionFence?: PlacementExecutionFence; credentialPath?: AgentCredentialPath; credentialId?: string; loginEntrypoint?: string; loginIdentifierRef?: "EMAIL" | "USERNAME"; placementHint?: AgentPlacementHint }>;
  append(runId: string, type: "OBSERVATION" | "STRUCTURED_PAGE_STATE" | "BUSINESS_PROGRESS" | "REGISTRATION_RESOURCE_BOUND" | "AI_NECESSITY" | "AI_DECISION" | "AI_REPLAN" | "TOOL_CALL" | "TOOL_RESULT" | "REGISTRATION_SUBMIT" | "VERIFICATION_REQUIRED" | "MAIL_RESULT" | "VERIFICATION_RESULT" | "CLEAN_LOGIN" | "AUTHENTICATED_READONLY_MODE" | "AUTHENTICATED_READONLY_DISCOVERY" | "BUSINESS_OUTCOME", payload: Record<string, unknown>): Promise<void>;
}

export const AGENT_PLAN_SCHEMA: Record<string, unknown> = {
  type: "object", additionalProperties: false,
  required: ["kind", "planType", "steps", "boundary", "reasonCode", "confidence", "causalBlockerCode", "evidenceRefs"],
  properties: {
    kind: { type: "string", enum: ["PLAN", "BOUNDARY_REACHED", "NEEDS_OPERATOR", "TERMINAL_FAILURE"] },
    planType: { type: ["string", "null"], enum: ["REGISTRATION_PLAN", "LOGIN_PLAN", "PLACEMENT_PLAN", "REPAIR_PLAN", null] },
    steps: { type: "array", maxItems: 16, items: { type: "object", additionalProperties: false, required: ["tool", "controlId", "url", "valueRef"], properties: {
      tool: { type: "string", enum: ["NAVIGATE", "CLICK", "FILL", "CHECK", "SELECT_OPTION"] },
      controlId: { type: ["string", "null"] },
      url: { type: ["string", "null"] },
      valueRef: { type: ["string", "null"], enum: ["EMAIL", "PASSWORD", "PASSWORD_CONFIRMATION", "USERNAME", "LOGIN_IDENTIFIER", "EMAIL_VERIFICATION_CODE", "PROFILE_ADDRESS", "WEBSITE", "DISPLAY_NAME", null] }
    } } },
    boundary: { type: "string", enum: ["NONE", "REGISTRATION_FORM", "EMAIL_VERIFICATION", "ACCOUNT_CONFIRMED", "LOGIN_FORM", "AUTHENTICATED_ACCOUNT", "PROFILE_SURFACE", "PUBLIC_PROFILE"] },
    reasonCode: { type: "string", enum: ["CONTINUE", "BOUNDARY_CONFIRMED", "HUMAN_GATE", "POLICY_BLOCKED", "INSUFFICIENT_EVIDENCE", "NO_SAFE_ACTION"] },
    confidence: { type: "number", minimum: 0, maximum: 1 },
    causalBlockerCode: { type: ["string", "null"], enum: ["ACTIVE_VALIDATION_BLOCKER", "CAPTCHA_PRESENT", "REQUIRED_CONTROL_UNAVAILABLE", "REMOTE_SUBMIT_OUTCOME_UNKNOWN", "TOOL_FAILURE", null] },
    evidenceRefs: { type: "array", maxItems: 8, items: { type: "string", minLength: 1, maxLength: 256 } }
  }
};

export function deriveAgentAdmissibleActions(observation: AgentObservation): AgentAdmissibleAction[] {
  const actions: AgentAdmissibleAction[] = [];
  const controls = new Map<string, AgentControl>();
  if (observation.businessStage === "PLACING") {
    const assessment = assessStructuredPlacement(observation);
    const group = assessment.valid ? assessment.group : null;
    if (!group) return observation.links.map((link) => ({ tool: "NAVIGATE", url: link.url }));
    appendControlActions(actions, group.urlControl, observation.businessStage, group.formId);
    if (group.titleControl) appendControlActions(actions, group.titleControl, observation.businessStage, group.formId);
    if (group.commitControl) appendControlActions(actions, group.commitControl, observation.businessStage, group.formId);
    return actions;
  }
  const stageScoped = ["REGISTERING", "LOGGING_IN", "PLACING"].includes(observation.businessStage);
  const active = stageScoped || observation.pageType === "REGISTRATION" ? selectActiveBusinessForm(observation) : null;
  const forms = active ? [active.form] : stageScoped || observation.pageType === "REGISTRATION" ? [] : observation.forms;
  for (const form of forms) {
    for (const control of form.controls) {
      if (!controls.has(control.id)) controls.set(control.id, control);
      const commitControl = form.registrationCommit?.controlId === control.id;
      appendControlActions(actions, control, observation.businessStage, form.id, !commitControl && control.type !== "submit" || form.progress.formReadyForSubmit);
    }
  }
  for (const control of observation.actions) if (!controls.has(control.id) && (!stageScoped && observation.pageType !== "REGISTRATION" || control.formId === active?.form.id || !control.formId)) appendControlActions(actions, control, observation.businessStage, control.formId);
  if (assessRegistrationSurface(observation).status !== "REGISTRATION_SURFACE_READY") for (const link of observation.links) actions.push({ tool: "NAVIGATE", url: link.url });
  return actions;
}

export type AgentAiNecessity =
  | { decision: "DETERMINISTIC_CONTINUE"; reason: "UNIQUE_REGISTRATION_ENTRY" | "EXACT_REGISTRATION_FILL" | "EXACT_REGISTRATION_COMMIT" | "EXACT_LOGIN_ACTION" | "EXACT_PLACEMENT_ACTION"; action: AgentAdmissibleAction }
  | { decision: "AI_REQUIRED"; reason: "AMBIGUOUS_REGISTRATION_ENTRY" | "AMBIGUOUS_TYPED_ACTION" | "ADAPTIVE_EXPLORATION" | "NO_DETERMINISTIC_ACTION" };

export function deriveAgentAiNecessity(observation: AgentObservation, actions: AgentAdmissibleAction[], deterministicRuntime: boolean): AgentAiNecessity {
  if (!deterministicRuntime && !observation.registrationMaterialization) return { decision: "AI_REQUIRED", reason: "ADAPTIVE_EXPLORATION" };
  const registrationEntries = actions.filter((action) => semanticActionFamily(action, observation) === "REGISTRATION_ENTRY");
  if (registrationEntries.length === 1 && !selectActiveBusinessForm(observation)) return { decision: "DETERMINISTIC_CONTINUE", reason: "UNIQUE_REGISTRATION_ENTRY", action: registrationEntries[0]! };
  if (registrationEntries.length > 1 && !selectActiveBusinessForm(observation)) return { decision: "AI_REQUIRED", reason: "AMBIGUOUS_REGISTRATION_ENTRY" };

  const exact = (candidates: AgentAdmissibleAction[], reason: Extract<AgentAiNecessity, { decision: "DETERMINISTIC_CONTINUE" }>["reason"]): AgentAiNecessity | null => {
    if (candidates.length === 1) return { decision: "DETERMINISTIC_CONTINUE", reason, action: candidates[0]! };
    return candidates.length > 1 ? { decision: "AI_REQUIRED", reason: "AMBIGUOUS_TYPED_ACTION" } : null;
  };
  const fills = actions.filter((action): action is Extract<AgentAdmissibleAction, { tool: "FILL" }> => action.tool === "FILL");
  if (observation.businessStage === "REGISTERING") {
    for (const role of ["EMAIL", "USERNAME", "PASSWORD", "PASSWORD_CONFIRMATION", "PROFILE_ADDRESS", "DISPLAY_NAME"] as const) {
      const decision = exact(fills.filter((action) => action.valueRef === role), "EXACT_REGISTRATION_FILL");
      if (decision) return decision;
    }
    const submit = actions.filter((action) => action.tool !== "NAVIGATE" && deriveAgentMutationIntent(observation, action) === "REGISTRATION_SUBMIT");
    const decision = assessRegistrationSurface(observation).status === "REGISTRATION_SURFACE_READY" ? exact(submit, "EXACT_REGISTRATION_COMMIT") : null;
    if (decision) return decision;
  }
  if (observation.businessStage === "LOGGING_IN") {
    for (const role of ["LOGIN_IDENTIFIER", "EMAIL", "USERNAME", "PASSWORD"] as const) {
      const decision = exact(fills.filter((action) => action.valueRef === role), "EXACT_LOGIN_ACTION");
      if (decision) return decision;
    }
    const decision = exact(actions.filter((action) => action.tool !== "NAVIGATE" && deriveAgentMutationIntent(observation, action) === "LOGIN_SUBMIT"), "EXACT_LOGIN_ACTION");
    if (decision) return decision;
  }
  if (observation.businessStage === "PLACING") {
    for (const role of ["WEBSITE", "DISPLAY_NAME"] as const) {
      const decision = exact(fills.filter((action) => action.valueRef === role), "EXACT_PLACEMENT_ACTION");
      if (decision) return decision;
    }
    const decision = exact(actions.filter((action) => action.tool !== "NAVIGATE" && deriveAgentMutationIntent(observation, action) === "PLACEMENT_WRITE"), "EXACT_PLACEMENT_ACTION");
    if (decision) return decision;
  }
  return { decision: "AI_REQUIRED", reason: "NO_DETERMINISTIC_ACTION" };
}

export function buildAgentPromptIr(input: { observation: AgentObservation; actions: AgentAdmissibleAction[]; necessity: AgentAiNecessity; visitedStateIds?: string[]; failedTransitionIds?: string[]; hardConstraints?: string[] }) {
  const selected = selectActiveBusinessForm(input.observation);
  return {
    goal: input.observation.businessStage === "REGISTERING" ? "REGISTRATION_SURFACE_READY" : input.observation.businessStage === "LOGGING_IN" ? "AUTHENTICATED_ACCOUNT" : input.observation.businessStage === "PLACING" ? "VERIFIED_PUBLIC" : "DISCOVER_REGISTRATION",
    currentPageType: input.observation.pageType,
    currentUrlPath: publicPath(input.observation.currentUrl),
    authState: input.observation.authEvidence.length ? "AUTH_EVIDENCE_PRESENT" : "ANONYMOUS_OR_UNPROVEN",
    currentSurface: selected ? { formId: selected.form.id, role: selected.semanticRole, progress: selected.form.progress, blockers: selected.form.blockers ?? [], commit: selected.form.registrationCommit ? { kind: selected.form.registrationCommit.commitKind, postFillEvidence: selected.form.registrationCommit.postFillEvidence, confidence: selected.form.registrationCommit.confidence } : null } : null,
    formsSummary: input.observation.forms.slice(0, 6).map((form) => ({ id: form.id, role: form.semanticRole ?? "UNKNOWN", progress: form.progress, blockers: form.blockers ?? [], controls: form.controls.slice(0, 24).map((control) => ({ id: control.id, role: control.semanticRole ?? "UNKNOWN", type: control.type ?? control.kind, completion: control.completion, required: Boolean(control.required), capabilities: control.capabilities })) })),
    candidateActions: input.actions.slice(0, 24),
    placementSurface: input.observation.businessStage === "PLACING" ? publicPlacementGroup(assessStructuredPlacement(input.observation).group) : null,
    lastResult: input.observation.previousResult ? { ok: input.observation.previousResult.ok, code: input.observation.previousResult.code, ...(input.observation.previousResult.ok ? {} : { retrySameAction: input.observation.previousResult.retrySameAction ?? false, browserMutation: input.observation.previousResult.browserMutation ?? false }) } : null,
    visitedStateIds: (input.visitedStateIds ?? []).slice(-8),
    failedTransitionIds: (input.failedTransitionIds ?? []).slice(-8),
    hardConstraints: input.hardConstraints ?? ["SAME_HOST", "NO_SECRET_VALUES", "NO_BLIND_MUTATION_RETRY", "ONE_REGISTRATION_SUBMIT"],
    exactDecisionRequired: input.necessity.reason
  };
}

export function deriveAgentPlanContract(observation: Pick<AgentObservation, "businessStage" | "pageType"> & Partial<Pick<AgentObservation, "domain" | "currentUrl" | "forms">>): AgentPlanContract {
  const allowedPlanTypes: AgentPlanType[] = [];
  const activeRole = ["PROFILE", "PUBLIC_PROFILE"].includes(observation.pageType) ? observation.pageType : observation.forms && observation.domain && observation.currentUrl ? selectActiveBusinessForm(observation as AgentObservation)?.semanticRole : observation.pageType;
  // Business stage owns intent; page type gates the matching primary plan.
  // REPAIR_PLAN deliberately remains the safe cross-page recovery contract.
  if (observation.businessStage === "OBSERVING") {
    if (observation.pageType === "REGISTRATION") allowedPlanTypes.push("REGISTRATION_PLAN");
    else if (observation.pageType === "LOGIN") allowedPlanTypes.push("LOGIN_PLAN");
    else if (observation.pageType === "PROFILE") allowedPlanTypes.push("PLACEMENT_PLAN");
  } else if (observation.businessStage === "REGISTERING" && activeRole === "REGISTRATION") allowedPlanTypes.push("REGISTRATION_PLAN");
  else if (observation.businessStage === "LOGGING_IN" && activeRole === "LOGIN") allowedPlanTypes.push("LOGIN_PLAN");
  else if (observation.businessStage === "PLACING") allowedPlanTypes.push("PLACEMENT_PLAN");
  allowedPlanTypes.push("REPAIR_PLAN");
  return { allowedPlanTypes, placementNavigationOnly: observation.businessStage === "PLACING" && observation.pageType !== "PROFILE" };
}

export function agentPlanSchema(actions: AgentAdmissibleAction[], allowedPlanTypes: AgentPlanType[]): Record<string, unknown> {
  const schema = JSON.parse(JSON.stringify(AGENT_PLAN_SCHEMA)) as { properties: { planType: Record<string, unknown>; steps: Record<string, unknown> } };
  schema.properties.planType = { type: ["string", "null"], enum: [...allowedPlanTypes, null] };
  schema.properties.steps = actions.length
    ? { type: "array", maxItems: 16, items: { anyOf: actions.map(actionTupleSchema) } }
    : { type: "array", maxItems: 0, items: { type: "object", additionalProperties: false, required: [], properties: {} } };
  return schema as unknown as Record<string, unknown>;
}

function appendControlActions(actions: AgentAdmissibleAction[], control: AgentControl, stage: AgentBusinessStage, formId?: string, clickEligible = true) {
  if (control.capabilities.fill && control.completion !== "SATISFIED") {
    for (const valueRef of allowedValueRefs(control.semanticRole).filter((ref) => stage !== "PLACING" || ref === "WEBSITE" || ref === "DISPLAY_NAME")) actions.push({ tool: "FILL", controlId: control.id, valueRef, ...(formId ? { formId } : {}) });
  }
  if (stage !== "PLACING" && control.capabilities.check && control.completion !== "CHECKED") actions.push({ tool: "CHECK", controlId: control.id, ...(formId ? { formId } : {}) });
  if (stage !== "PLACING" && control.capabilities.select && control.completion !== "SATISFIED") {
    if (control.semanticRole === "COUNTRY" || control.semanticRole === "CATEGORY") actions.push({ tool: "SELECT_OPTION", controlId: control.id, ...(formId ? { formId } : {}) });
  }
  if (control.capabilities.click && clickEligible) actions.push({ tool: "CLICK", controlId: control.id, ...(formId ? { formId } : {}) });
}

function allowedValueRefs(role: AgentSemanticRole | undefined): AgentRuntimeValueRef[] {
  if (role === "WEBSITE_TITLE") return ["DISPLAY_NAME"];
  return role && ["EMAIL", "PASSWORD", "PASSWORD_CONFIRMATION", "USERNAME", "LOGIN_IDENTIFIER", "EMAIL_VERIFICATION_CODE", "PROFILE_ADDRESS", "WEBSITE", "DISPLAY_NAME"].includes(role) ? [role as AgentRuntimeValueRef] : [];
}

const AGENT_COMPILER_VALUE_REFS = new Set<AgentRuntimeValueRef>(["EMAIL", "PASSWORD", "PASSWORD_CONFIRMATION", "USERNAME", "PROFILE_ADDRESS", "WEBSITE", "DISPLAY_NAME"]);
export function agentCompilerTraceCall(call: AgentToolCall): AgentCompilerToolCall | null {
  return call.tool === "FILL" && !AGENT_COMPILER_VALUE_REFS.has(call.valueRef) ? null : call as AgentCompilerToolCall;
}

function actionTupleSchema(action: AgentAdmissibleAction) {
  const properties = {
    tool: { type: "string", enum: [action.tool] },
    controlId: { type: ["string", "null"], enum: [action.tool === "NAVIGATE" ? null : action.controlId] },
    url: { type: ["string", "null"], enum: [action.tool === "NAVIGATE" ? action.url : null] },
    valueRef: { type: ["string", "null"], enum: [action.tool === "FILL" ? action.valueRef : null] }
  };
  return { type: "object", additionalProperties: false, required: ["tool", "controlId", "url", "valueRef"], properties };
}
function publicPath(raw: string) {
  try {
    const url = new URL(raw, "https://agent.invalid");
    return `${url.pathname}${semanticPublicSearch(url)}`;
  } catch {
    return "/";
  }
}

function semanticPublicSearch(url: URL) {
  for (const key of ["action", "mode", "view", "route", "tab"]) {
    const value = url.searchParams.get(key)?.toLowerCase();
    if (value && /^(?:register|registration|signup|sign-up|create-account|login|log-in|signin|sign-in|account|profile)$/u.test(value)) {
      return `?${key}=${encodeURIComponent(value)}`;
    }
  }
  return "";
}

function publicPlacementGroup(group: StructuredPlacementGroup | null) {
  return group ? {
    id: group.id,
    pattern: group.pattern,
    formId: group.formId,
    controlIds: group.controlIds,
    authorizedValueRefs: group.authorizedValueRefs,
    lifecycle: group.lifecycle,
    autosave: group.autosave,
    saveMechanism: group.saveMechanism,
    associationEvidence: group.associationEvidence,
    commitContract: group.commitContract,
    actionOwnership: group.actionOwnership.map((item) => ({
      controlId: item.control.id,
      ownership: item.ownership,
      evidence: item.evidence,
    })),
    ...(group.continuity ? { continuity: group.continuity } : {}),
    ...(group.commitDiscovery ? { commitDiscovery: group.commitDiscovery } : {}),
  } : null;
}

export function observedAgentVerificationEvidence(observation: AgentObservation) {
  return observation.relevantText.some((text) =>
    /check your email|verification (?:required|sent)|verify your email|activation (?:link|email)/i.test(text)
  );
}

export function observedAgentAccountSuccessEvidence(observation: AgentObservation) {
  return observation.relevantText.some((text) =>
    /email (?:verified|confirmed)|account (?:activated|created|confirmed)|activation successful|registration complete/i.test(text)
  );
}
