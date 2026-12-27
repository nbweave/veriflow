import { createHash } from "node:crypto";
import type { AgentAdmissibleAction, AgentBusinessFormRole, AgentControl, AgentMutationIntent, AgentObservation, AgentToolCall, AgentToolResult, RegistrationCommitContract } from "./platform-agent-workflow";
import { assessStructuredPlacement } from "./platform-structured-placement";

export const BUSINESS_PROGRESS_SCHEMA_VERSION = "business-progress-v2" as const;

export type RegistrationSurfaceAssessment = {
  status: "NOT_CURRENT" | "REGISTRATION_SURFACE_READY" | "UNSUPPORTED";
  formFingerprint: string | null;
  requiredRoles: AgentControl["semanticRole"][];
  resourceRefs: Array<"EMAIL" | "PASSWORD" | "PASSWORD_CONFIRMATION" | "USERNAME" | "PROFILE_ADDRESS" | "DISPLAY_NAME">;
  blockers: string[];
};

export type RegistrationPrefillAssessment = {
  status: "NOT_CURRENT" | "REGISTRATION_PREFILL_READY" | "UNSUPPORTED";
  formFingerprint: string | null;
  requiredRoles: AgentControl["semanticRole"][];
  resourceRefs: RegistrationSurfaceAssessment["resourceRefs"];
  blockers: string[];
  commit: RegistrationCommitContract | null;
};

export type SemanticState = {
  schemaVersion: "semantic-state-v1";
  identity: string;
  canonicalOrigin: string;
  normalizedPath: string;
  queryClass: string | null;
  pageType: AgentObservation["pageType"];
  authState: "ANONYMOUS" | "POSSIBLE" | "AUTHENTICATED";
  formSignatures: string[];
  actionFamilies: string[];
  registrationSurface: RegistrationSurfaceAssessment["status"];
  challengeState: string[];
  dialogState: string[];
};

export type SemanticProgressOutcome = "PROGRESS" | "NO_PROGRESS" | "REENTRY" | "EQUIVALENT_STATE" | "NEW_REGISTRATION_SURFACE" | "NEW_FORM_DISCOVERED" | "AUTH_STATE_CHANGE" | "CHALLENGE_DISCOVERED" | "EXTERNAL_OR_UNSAFE" | "TERMINAL_ROUTE";
export type SemanticTransition = { sourceState: string; actionIdentity: string; actionFamily: string; targetState: string; outcome: SemanticProgressOutcome };

export type BusinessProgressSnapshot = {
  schemaVersion: typeof BUSINESS_PROGRESS_SCHEMA_VERSION;
  checkpoint: string;
  businessStage: AgentObservation["businessStage"];
  activeFormFingerprint: string | null;
  formReadiness: { ready: boolean; required: number; satisfied: number; blocking: number; submitAvailable: boolean };
  validationCodes: string[];
  evidence: { account: boolean; verification: boolean };
  registrationSubmit: { outcome: string; secondSubmitEligible: boolean };
  accountProof: NonNullable<AgentObservation["accountProofProgress"]>;
  semanticState: SemanticState;
};

export type FailedSemanticAction = { progressCheckpoint: string; actionIdentity: string; resultCode: string; semanticState?: string; actionFamily?: string; targetSemanticState?: string; transitionOutcome?: SemanticProgressOutcome };
export type CompletedSemanticAction = { actionIdentity: string; semanticRole: AgentControl["semanticRole"] };

export type BusinessProgressVisitClassification =
  | "NEW_PROGRESS"
  | "SAME_CHECKPOINT"
  | "FORWARD_PROGRESS"
  | "ROLLBACK"
  | "REENTRY_TO_SEEN_CHECKPOINT"
  | "LEGITIMATE_CORRECTION_REENTRY";

export type PostActionOutcome =
  | "ACTION_PROGRESS"
  | "ACTION_FAILED_NO_PROGRESS"
  | "SUBMIT_NOT_DISPATCHED"
  | "CLIENT_VALIDATION_REJECTED"
  | "REMOTE_4XX_REJECTED"
  | "REMOTE_5XX_FAILURE"
  | "ACCOUNT_EVIDENCE"
  | "VERIFICATION_REQUIRED"
  | "SUBMIT_ACCEPTED"
  | "SUBMIT_OUTCOME_UNKNOWN";

export type PostActionAdjudication = {
  schemaVersion: "post-action-adjudication-v1";
  outcome: PostActionOutcome;
  progressChanged: boolean;
  actionIdentity: string;
  mutationIntent: AgentMutationIntent;
  beforeCheckpoint: string;
  afterCheckpoint: string;
  submit: { lookedLikeSubmit: boolean; dispatched: boolean; responseStatusClass: "NONE" | "2XX" | "3XX" | "4XX" | "5XX"; redirectOccurred: boolean };
};

export function deriveAgentMutationIntent(observation: AgentObservation, call: AgentToolCall): AgentMutationIntent {
  if (call.tool === "NAVIGATE") return "NAVIGATION";
  const located = locateControl(observation, call.controlId);
  if (!located) return call.tool === "CLICK" ? "UNKNOWN_MUTATION" : "NON_MUTATING_CONTROL";
  if (call.tool === "FILL" && observation.businessStage === "PLACING" && ["WEBSITE", "WEBSITE_TITLE"].includes(located.control.semanticRole ?? "")) return "PLACEMENT_WRITE";
  if (call.tool === "CLICK" && observation.businessStage === "PLACING" && assessStructuredPlacement(observation).group?.commitControl?.id === located.control.id) return "PLACEMENT_WRITE";
  if (call.tool === "CLICK" && located.form?.registrationCommit?.controlId === located.control.id && located.form.registrationCommit.supported && located.form.registrationCommit.current && located.form.registrationCommit.sameOrigin) return "REGISTRATION_SUBMIT";
  if (call.tool !== "CLICK" || located.control.type !== "submit") return "NON_MUTATING_CONTROL";
  if (!located.form || located.form.method.toUpperCase() !== "POST") return located.form ? "NAVIGATION" : "UNKNOWN_MUTATION";
  if (observation.businessStage === "VERIFYING_EMAIL" && located.form.controls.some((control) => control.semanticRole === "EMAIL_VERIFICATION_CODE")) return "EMAIL_VERIFICATION_SUBMIT";
  const role = businessFormRoleInContext(observation, located.form);
  if (role === "REGISTRATION" || observation.businessStage === "REGISTERING" && observation.forms.length === 1) return "REGISTRATION_SUBMIT";
  const active = selectActiveBusinessForm(observation);
  if (!active || active.form.id !== located.form.id) return "UNKNOWN_MUTATION";
  if (observation.businessStage === "LOGGING_IN" && role === "LOGIN") return "LOGIN_SUBMIT";
  if (role === "PROFILE") return "PLACEMENT_WRITE";
  return "UNKNOWN_MUTATION";
}

export function semanticFormFingerprint(observation: Pick<AgentObservation, "domain">, form: AgentObservation["forms"][number]) {
  const signature = {
    domain: canonical(observation.domain),
    method: form.method.toUpperCase(),
    semanticRole: form.semanticRole ?? deriveBusinessFormRole(form),
    controls: form.controls.map(controlSignature)
  };
  return digest(signature);
}

export function deriveBusinessFormRole(form: AgentObservation["forms"][number]): AgentBusinessFormRole {
  if (form.semanticRole) return form.semanticRole;
  const labels = form.controls.map((control) => control.label).join(" ");
  const path = form.actionPath;
  const roles = new Set(form.controls.map((control) => control.semanticRole));
  const submit = form.controls.filter((control) => control.type === "submit").map((control) => control.label).join(" ");
  if (roles.has("WEBSITE") || /profile|settings/iu.test(path)) return "PROFILE";
  if (/register|sign[ -]?up|create(?:[ -]+(?:a|an|new|your))?[ -]+account/iu.test(`${path} ${submit}`) || roles.has("PASSWORD_CONFIRMATION")) return "REGISTRATION";
  if (/log[ -]?in|sign[ -]?in/iu.test(`${path} ${submit}`)) return "LOGIN";
  return "UNKNOWN";
}

export function selectActiveBusinessForm(observation: AgentObservation): { form: AgentObservation["forms"][number]; fingerprint: string; semanticRole: AgentBusinessFormRole } | null {
  const desired = stageBusinessFormRole(observation.businessStage) ?? pageBusinessFormRole(observation.pageType);
  const ranked = observation.forms.map((form, index) => {
    const semanticRole = businessFormRoleInContext(observation, form);
    return { form, index, semanticRole, score: semanticRole === desired ? formScore(form) : 0, fingerprint: semanticFormFingerprint(observation, form) };
  })
    .sort((left, right) => right.score - left.score || left.fingerprint.localeCompare(right.fingerprint) || left.index - right.index);
  const first = ranked[0];
  if (!first || first.score <= 0 || ranked[1]?.score === first.score) return null;
  return { form: first.form, fingerprint: first.fingerprint, semanticRole: first.semanticRole };
}

function businessFormRoleInContext(observation: AgentObservation, form: AgentObservation["forms"][number]): AgentBusinessFormRole {
  const inferred = deriveBusinessFormRole(form);
  if (inferred !== "UNKNOWN") return inferred;
  const desired = stageBusinessFormRole(observation.businessStage) ?? pageBusinessFormRole(observation.pageType);
  if (desired !== "REGISTRATION" || form.method.toUpperCase() !== "POST") return "UNKNOWN";
  const roles = new Set(form.controls.map((control) => control.semanticRole));
  const ownedSubmit = form.controls.some((control) => control.type === "submit" && control.capabilities.click && (!control.formId || control.formId === form.id));
  return roles.has("EMAIL") && roles.has("PASSWORD") && ownedSubmit ? "REGISTRATION" : "UNKNOWN";
}

export function deriveBusinessProgressSnapshot(observation: AgentObservation): BusinessProgressSnapshot {
  const active = selectActiveBusinessForm(observation);
  const progressForm = active?.form ?? (observation.forms.length === 1 ? observation.forms[0] : undefined);
  const progressFingerprint = active?.fingerprint ?? (progressForm ? semanticFormFingerprint(observation, progressForm) : null);
  const progress = progressForm?.progress;
  const validationCodes = [...new Set([
    ...observation.validationErrors,
    ...(observation.validationFacts ?? []).filter((fact) => fact.active).map((fact) => fact.code)
  ])].sort();
  const account = hasAccountEvidence(observation);
  const verification = hasVerificationEvidence(observation);
  const accountProof = observation.accountProofProgress ?? { emailVerification: "NOT_REQUIRED" as const, account: "UNCONFIRMED" as const, evidenceRefs: [] };
  const semanticState = deriveSemanticState(observation);
  const canonicalState = {
    stage: observation.businessStage,
    semanticState: semanticState.identity,
    form: progressFingerprint,
    readiness: progress ? [progress.requiredControls, progress.satisfiedRequiredControls, progress.blockingRequiredControls, progress.serverBlockingControls ?? 0, progress.submitCandidateAvailable, progress.formReadyForSubmit] : null,
    controls: progressForm?.controls.map((control) => [controlSignature(control), control.completion, Boolean(control.validation?.blocking)]) ?? [],
    validationCodes,
    account,
    verification,
    submit: [observation.registrationRetry?.firstSubmitOutcome ?? "NOT_ATTEMPTED", observation.registrationRetry?.secondSubmitEligible ?? false],
    accountProof
  };
  return {
    schemaVersion: BUSINESS_PROGRESS_SCHEMA_VERSION,
    checkpoint: digest(canonicalState),
    businessStage: observation.businessStage,
    activeFormFingerprint: progressFingerprint,
    formReadiness: {
      ready: progress?.formReadyForSubmit ?? false,
      required: progress?.requiredControls ?? 0,
      satisfied: progress?.satisfiedRequiredControls ?? 0,
      blocking: (progress?.blockingRequiredControls ?? 0) + (progress?.serverBlockingControls ?? 0),
      submitAvailable: progress?.submitCandidateAvailable ?? false
    },
    validationCodes,
    evidence: { account, verification },
    registrationSubmit: { outcome: observation.registrationRetry?.firstSubmitOutcome ?? "NOT_ATTEMPTED", secondSubmitEligible: observation.registrationRetry?.secondSubmitEligible ?? false },
    accountProof,
    semanticState
  };
}

export function assessRegistrationPrefill(observation: AgentObservation): RegistrationPrefillAssessment {
  const selected = selectActiveBusinessForm(observation);
  const form = selected?.semanticRole === "REGISTRATION" ? selected.form : null;
  if (!form) return { status: "NOT_CURRENT", formFingerprint: null, requiredRoles: [], resourceRefs: [], blockers: [], commit: null };
  const resourceRefs = [...new Set(form.controls.flatMap((control) => ["EMAIL", "PASSWORD", "PASSWORD_CONFIRMATION", "USERNAME", "PROFILE_ADDRESS", "DISPLAY_NAME"].includes(control.semanticRole ?? "") ? [control.semanticRole as RegistrationSurfaceAssessment["resourceRefs"][number]] : []))];
  const blockers = [...new Set([...(form.blockers ?? []), ...(observation.captcha.pageGlobal ? ["CAPTCHA"] : [])])];
  if (!resourceRefs.length && !blockers.length) return { status: "NOT_CURRENT", formFingerprint: null, requiredRoles: [], resourceRefs: [], blockers: [], commit: null };
  const required = form.controls.filter((control) => control.required);
  const unsupported = required.filter((control) => control.semanticRole === "UNKNOWN" && !control.capabilities.check && !control.capabilities.select);
  if (unsupported.length) blockers.push("REQUIRED_CONTROL_UNAVAILABLE");
  const commit = registrationCommit(form);
  // PREFILL is the resource boundary, not the mutation boundary. A current
  // SPA form may only expose its owned commit after credential fields are
  // populated, so requiring commit proof here creates a PREFILL/JIT deadlock.
  if (form.actionSafe === false) blockers.push("REGISTRATION_WORKFLOW_NOT_OWNED");
  const requiredRoles = [...new Set([...required.map((control) => control.semanticRole), ...form.controls.flatMap((control) => ["EMAIL", "PASSWORD", "PASSWORD_CONFIRMATION", "USERNAME"].includes(control.semanticRole ?? "") ? [control.semanticRole] : [])])];
  return { status: blockers.length ? "UNSUPPORTED" : "REGISTRATION_PREFILL_READY", formFingerprint: selected!.fingerprint, requiredRoles, resourceRefs, blockers, commit };
}

export function assessRegistrationSurface(observation: AgentObservation): RegistrationSurfaceAssessment {
  const prefill = assessRegistrationPrefill(observation);
  if (prefill.status === "NOT_CURRENT") return { status: "NOT_CURRENT", formFingerprint: null, requiredRoles: [], resourceRefs: [], blockers: [] };
  const blockers = [...prefill.blockers];
  if (!prefill.commit?.sameOrigin || !prefill.commit.current || !prefill.commit.supported) blockers.push("REGISTRATION_WORKFLOW_NOT_OWNED");
  if (prefill.commit?.postFillEvidence === "AWAITING_REQUIRED_FIELDS") blockers.push("POST_FILL_REASSESSMENT_REQUIRED");
  return { status: blockers.length ? "UNSUPPORTED" : "REGISTRATION_SURFACE_READY", formFingerprint: prefill.formFingerprint, requiredRoles: prefill.requiredRoles, resourceRefs: prefill.resourceRefs, blockers };
}

function registrationCommit(form: AgentObservation["forms"][number]): RegistrationCommitContract | null {
  if (form.registrationCommit) return form.registrationCommit;
  const control = form.controls.find((candidate) => candidate.type === "submit" && candidate.capabilities.click && (!candidate.formId || candidate.formId === form.id));
  if (!control || form.method.toUpperCase() !== "POST") return null;
  return { surfaceId: form.id, ownerId: form.id, controlId: control.id, commitKind: "NATIVE_FORM_SUBMIT", sameOrigin: true, current: true, supported: true, structuralEvidence: ["OWNING_FORM"], declarativeEvidence: ["NATIVE_POST_FORM"], postFillEvidence: "NOT_REQUIRED", confidence: 1, reasonCode: "CURRENT_NATIVE_FORM_SUBMIT" };
}

export function deriveSemanticState(observation: AgentObservation): SemanticState {
  const url = new URL(observation.currentUrl);
  const registrationSurface = assessRegistrationSurface(observation);
  const strongAuth = observation.authEvidence.some((item) => /^(?:logout|sign out|account-menu|account-control)$/iu.test(item.trim()));
  const possibleAuth = strongAuth || observation.authEvidence.length > 0;
  const formSignatures = observation.forms.map((form) => semanticFormFingerprint(observation, form)).sort();
  const actionFamilies = [...new Set([
    ...observation.links.map((link) => semanticActionFamily({ tool: "NAVIGATE", url: link.url }, observation)),
    // Form controls are already represented by the form signature. Keeping them
    // here would make regenerated DOM ids (or a stale flattened action list)
    // look like a new page state. Only page-level controls belong in the
    // navigation surface identity.
    ...observation.actions.filter((control) => control.capabilities.click && !control.formId).map((control) => semanticActionFamily({ tool: "CLICK", controlId: control.id }, observation))
  ])].sort();
  const challengeState = [...new Set([...(observation.pageBlockers ?? []), ...observation.forms.flatMap((form) => form.blockers ?? []), ...(observation.captcha.state === "PRESENT" ? ["CAPTCHA"] : [])])].sort();
  const dialogState = (observation.dialogs ?? []).map((dialog) => `${dialog.role}:${normalize(dialog.label)}`).sort();
  const authState: SemanticState["authState"] = strongAuth ? "AUTHENTICATED" : possibleAuth ? "POSSIBLE" : "ANONYMOUS";
  const canonicalState = {
    canonicalOrigin: `${url.protocol}//${canonical(url.hostname)}`,
    normalizedPath: normalizedSemanticPath(url.pathname),
    queryClass: semanticQueryClass(url),
    pageType: observation.pageType,
    authState,
    formSignatures,
    formProgress: observation.forms.map((form) => [semanticFormFingerprint(observation, form), form.progress.requiredControls, form.progress.satisfiedRequiredControls, form.progress.blockingRequiredControls, form.progress.serverBlockingControls ?? 0, form.progress.submitCandidateAvailable, form.progress.formReadyForSubmit]).sort((left, right) => String(left[0]).localeCompare(String(right[0]))),
    actionFamilies,
    registrationSurface: registrationSurface.status,
    challengeState,
    dialogState
  };
  return { schemaVersion: "semantic-state-v1", identity: digest(canonicalState), ...canonicalState };
}

export function classifySemanticTransition(before: AgentObservation, after: AgentObservation, action: AgentToolCall, result: AgentToolResult, visited: ReadonlySet<string>): SemanticTransition {
  const source = deriveSemanticState(before);
  const target = deriveSemanticState(after);
  const beforeSurface = assessRegistrationSurface(before).status;
  const afterSurface = assessRegistrationSurface(after).status;
  const outcome: SemanticProgressOutcome = !result.ok && ["HOST_POLICY_BLOCKED", "ROBOTS_POLICY_BLOCKED"].includes(result.code) ? "EXTERNAL_OR_UNSAFE"
    : beforeSurface !== "REGISTRATION_SURFACE_READY" && afterSurface === "REGISTRATION_SURFACE_READY" ? "NEW_REGISTRATION_SURFACE"
    : target.authState !== source.authState ? "AUTH_STATE_CHANGE"
    : target.challengeState.join("|") !== source.challengeState.join("|") && target.challengeState.length > 0 ? "CHALLENGE_DISCOVERED"
    : source.identity === target.identity ? result.ok ? "EQUIVALENT_STATE" : "NO_PROGRESS"
    : visited.has(target.identity) ? "REENTRY"
    : target.formSignatures.some((signature) => !source.formSignatures.includes(signature)) ? "NEW_FORM_DISCOVERED"
    : "PROGRESS";
  return { sourceState: source.identity, actionIdentity: semanticActionIdentity(action, before), actionFamily: semanticActionFamily(action, before), targetState: target.identity, outcome };
}

export function classifyBusinessProgressVisit(
  history: readonly BusinessProgressSnapshot[],
  current: BusinessProgressSnapshot,
  options: { correctionEvidence?: boolean } = {}
): BusinessProgressVisitClassification {
  const previous = history.at(-1);
  if (!previous) return "NEW_PROGRESS";

  const repeatedCheckpoint = history.some((visit) => visit.checkpoint === current.checkpoint);
  if (repeatedCheckpoint) {
    if (previous.checkpoint === current.checkpoint) return "SAME_CHECKPOINT";
    return options.correctionEvidence ? "LEGITIMATE_CORRECTION_REENTRY" : "REENTRY_TO_SEEN_CHECKPOINT";
  }

  if (current.activeFormFingerprint !== previous.activeFormFingerprint) return "NEW_PROGRESS";
  if (
    current.formReadiness.satisfied > previous.formReadiness.satisfied
    || current.formReadiness.blocking < previous.formReadiness.blocking
    || Number(current.formReadiness.ready) > Number(previous.formReadiness.ready)
    || Number(current.formReadiness.submitAvailable) > Number(previous.formReadiness.submitAvailable)
    || Number(current.evidence.account) > Number(previous.evidence.account)
    || Number(current.evidence.verification) > Number(previous.evidence.verification)
    || emailProgressRank(current.accountProof.emailVerification) > emailProgressRank(previous.accountProof.emailVerification)
    || accountProgressRank(current.accountProof.account) > accountProgressRank(previous.accountProof.account)
  ) return "FORWARD_PROGRESS";
  if (
    current.formReadiness.satisfied < previous.formReadiness.satisfied
    || current.formReadiness.blocking > previous.formReadiness.blocking
    || Number(current.formReadiness.ready) < Number(previous.formReadiness.ready)
    || Number(current.formReadiness.submitAvailable) < Number(previous.formReadiness.submitAvailable)
    || emailProgressRank(current.accountProof.emailVerification) < emailProgressRank(previous.accountProof.emailVerification)
    || accountProgressRank(current.accountProof.account) < accountProgressRank(previous.accountProof.account)
  ) return "ROLLBACK";
  return "NEW_PROGRESS";
}

export function semanticActionIdentity(call: AgentToolCall, observation: AgentObservation) {
  if (call.tool === "NAVIGATE") return `NAVIGATE:${safePath(call.url)}`;
  const located = locateControl(observation, call.controlId);
  if (!located) return `${call.tool}:UNOBSERVED`;
  if (call.tool === "CLICK" && observation.businessStage === "PLACING") {
    const group = assessStructuredPlacement(observation).group;
    const action = group?.actionOwnership.find((item) => item.control.id === located.control.id);
    if (group && action) return `CLICK:PLACEMENT:${digest({
      domain: canonical(observation.domain),
      form: located.form ? { method: located.form.method.toUpperCase(), actionPath: safePath(located.form.actionPath), semanticRole: located.form.semanticRole ?? deriveBusinessFormRole(located.form) } : null,
      semanticRole: located.control.semanticRole ?? "UNKNOWN",
      type: located.control.type ?? located.control.kind,
      structuralFingerprint: located.control.structuralContainerFingerprint ?? group.urlControl.structuralContainerFingerprint ?? "",
      ownership: action.ownership,
      currentCommit: group.commitControl?.id === located.control.id,
      commitContract: group.commitContract,
      declarativeCommit: located.control.declarativeCommit ?? null,
    })}`;
  }
  const form = located.form ? semanticFormFingerprint(observation, located.form) : "PAGE";
  const role = located.control.semanticRole && located.control.semanticRole !== "UNKNOWN" ? located.control.semanticRole : `${located.control.type ?? located.control.kind}:${normalize(located.control.label)}`;
  if (call.tool === "FILL") return `FILL:${form}:${role}:${call.valueRef}`;
  if (call.tool === "SELECT_OPTION") return `SELECT:${form}:${role}`;
  return `${call.tool}:${form}:${role}`;
}

export function semanticActionFamily(call: AgentToolCall, observation: AgentObservation) {
  const located = call.tool === "NAVIGATE" ? null : locateControl(observation, call.controlId);
  if (call.tool !== "NAVIGATE" && located?.form) return semanticActionIdentity(call, observation);
  const label = call.tool === "NAVIGATE" ? observation.links.find((link) => sameSemanticUrl(link.url, call.url))?.label ?? "" : located?.control.label ?? "";
  const path = call.tool === "NAVIGATE" ? safePath(call.url) : located?.form?.actionPath ?? "";
  const value = normalize(`${label} ${path}`);
  if (/register|sign[ -]?up|create(?:[ -]+(?:a|an|new|your))?[ -]+account|join|new[ -]?account/iu.test(value)) return "REGISTRATION_ENTRY";
  if (/log[ -]?in|sign[ -]?in/iu.test(value)) return "LOGIN_ENTRY";
  if (/account|member|user menu|profile/iu.test(value)) return "ACCOUNT_ENTRY";
  if (/^(?:home|\/|\/index(?:\.php|\.html?)?)$/iu.test(value)) return "HOME";
  return semanticActionIdentity(call, observation);
}

export function filterFailedSemanticActions(actions: AgentAdmissibleAction[], observation: AgentObservation, failures: FailedSemanticAction[]) {
  const checkpoint = deriveBusinessProgressSnapshot(observation).checkpoint;
  const state = deriveSemanticState(observation).identity;
  const relevant = failures.filter((failure) => failure.progressCheckpoint === checkpoint || failure.semanticState === state || ["CLIENT_SUBMIT_BLOCKED", "PLACEMENT_GROUP_ACTION_NO_EFFECT", "PLACEMENT_MUTATION_NOT_DISPATCHED"].includes(failure.resultCode));
  const blocked = new Set(relevant.map((failure) => failure.actionIdentity));
  const blockedFamilies = new Set(relevant.flatMap((failure) => failure.actionFamily ? [failure.actionFamily] : []));
  return actions.filter((action) => !blocked.has(semanticActionIdentity(action, observation)) && !blockedFamilies.has(semanticActionFamily(action, observation)));
}

export function filterCompletedSemanticActions(actions: AgentAdmissibleAction[], observation: AgentObservation, completed: readonly CompletedSemanticAction[]) {
  const activeInvalidatedRoles = new Set([
    ...(observation.validationFacts ?? []).filter((fact) => fact.active).map((fact) => fact.role),
    ...(observation.registrationRetry?.activeValidationBlockers ?? []).map((blocker) => blocker.role)
  ]);
  const obsoleteRoles = new Set((observation.validationFacts ?? []).filter((fact) => fact.resolution === "CREDENTIAL_REPLACED").map((fact) => fact.role));
  const completedByIdentity = new Map(completed.map((item) => [item.actionIdentity, item]));
  return actions.filter((action) => {
    if (!["FILL", "CHECK", "SELECT_OPTION"].includes(action.tool)) return true;
    const remembered = completedByIdentity.get(semanticActionIdentity(action, observation));
    if (!remembered) return true;
    return Boolean(remembered.semanticRole && (activeInvalidatedRoles.has(remembered.semanticRole) || obsoleteRoles.has(remembered.semanticRole)));
  });
}

export function adjudicatePostAction(input: { before: AgentObservation; after: AgentObservation; action: AgentToolCall; result: AgentToolResult }): PostActionAdjudication {
  const before = deriveBusinessProgressSnapshot(input.before);
  const after = deriveBusinessProgressSnapshot(input.after);
  const transition = input.result.ok ? input.result.registrationSubmitTransition : undefined;
  const mutationIntent = deriveAgentMutationIntent(input.before, input.action);
  const lookedLikeSubmit = input.action.tool === "CLICK" && ["REGISTRATION_SUBMIT", "LOGIN_SUBMIT", "EMAIL_VERIFICATION_SUBMIT", "PLACEMENT_WRITE"].includes(mutationIntent);
  const dispatched = input.result.mutation?.dispatched ?? (transition?.dispatch === "REQUEST_DISPATCHED" || transition?.submitCompleted === true);
  const status = transition?.responseStatusClass ?? "NONE";
  let outcome: PostActionOutcome;
  if (lookedLikeSubmit && status === "4XX") outcome = "REMOTE_4XX_REJECTED";
  else if (lookedLikeSubmit && status === "5XX") outcome = "REMOTE_5XX_FAILURE";
  else if (lookedLikeSubmit && hasValidationEvidence(input.after)) outcome = "CLIENT_VALIDATION_REJECTED";
  else if (lookedLikeSubmit && hasVerificationEvidence(input.after)) outcome = "VERIFICATION_REQUIRED";
  else if (lookedLikeSubmit && (hasAccountEvidence(input.after) || input.after.authEvidence.length > 0)) outcome = "ACCOUNT_EVIDENCE";
  else if (input.result.placementCommit?.groupActionOutcome === "GROUP_LOCAL_TRANSITION_PROVEN") outcome = "ACTION_PROGRESS";
  else if (lookedLikeSubmit && (!dispatched || !input.result.ok && ["CLIENT_SUBMIT_BLOCKED", "NO_OBSERVABLE_CHANGE"].includes(input.result.code))) outcome = "SUBMIT_NOT_DISPATCHED";
  else if (lookedLikeSubmit && status === "2XX" || lookedLikeSubmit && status === "3XX") outcome = "SUBMIT_ACCEPTED";
  else if (lookedLikeSubmit) outcome = "SUBMIT_OUTCOME_UNKNOWN";
  else if (!input.result.ok) outcome = "ACTION_FAILED_NO_PROGRESS";
  else outcome = before.checkpoint === after.checkpoint ? "ACTION_FAILED_NO_PROGRESS" : "ACTION_PROGRESS";
  return {
    schemaVersion: "post-action-adjudication-v1",
    outcome,
    progressChanged: before.checkpoint !== after.checkpoint,
    actionIdentity: semanticActionIdentity(input.action, input.before),
    mutationIntent,
    beforeCheckpoint: before.checkpoint,
    afterCheckpoint: after.checkpoint,
    submit: { lookedLikeSubmit, dispatched, responseStatusClass: status, redirectOccurred: transition?.redirectOccurred ?? false }
  };
}

function controlSignature(control: AgentControl) {
  return [control.kind, control.type ?? "", control.semanticRole ?? "UNKNOWN", normalize(control.label), control.structuralContainerFingerprint ?? "", control.declarativeCommit?.evidence ?? "", control.declarativeCommit?.method ?? "", Boolean(control.required), Boolean(control.capabilities.fill), Boolean(control.capabilities.check), Boolean(control.capabilities.select), Boolean(control.capabilities.click)];
}
function formScore(form: AgentObservation["forms"][number]) {
  if (!form.controls.some((control) => control.capabilities.fill || control.capabilities.check || control.capabilities.select || control.capabilities.click)) return 0;
  const roles = new Set(form.controls.map((control) => control.semanticRole));
  const submit = form.controls.some((control) => control.type === "submit" && control.capabilities.click);
  let score = form.method.toUpperCase() === "POST" ? 4 : 0;
  if (submit) score += 4;
  if (roles.has("EMAIL")) score += 3;
  if (roles.has("PASSWORD")) score += 3;
  return score;
}
function stageBusinessFormRole(stage: AgentObservation["businessStage"]): AgentBusinessFormRole | null { return stage === "REGISTERING" ? "REGISTRATION" : stage === "LOGGING_IN" ? "LOGIN" : stage === "PLACING" ? "PROFILE" : null; }
function pageBusinessFormRole(pageType: AgentObservation["pageType"]): AgentBusinessFormRole { return ["REGISTRATION", "LOGIN", "PROFILE"].includes(pageType) ? pageType as AgentBusinessFormRole : "UNKNOWN"; }
function locateControl(observation: AgentObservation, id: string) {
  const matches = observation.forms.flatMap((form) => form.controls.filter((candidate) => candidate.id === id).map((control) => ({ control, form })));
  if (matches.length !== 0) return matches.length === 1 ? matches[0]! : null;
  const control = observation.actions.find((candidate) => candidate.id === id);
  return control ? { control, form: observation.forms.find((form) => form.id === control.formId) } : null;
}
function hasValidationEvidence(observation: AgentObservation) { return observation.validationErrors.length > 0 || (observation.validationFacts?.some((fact) => fact.active) ?? false); }
function hasAccountEvidence(observation: AgentObservation) { return observation.registrationPostSubmitEvidence?.authEvidencePresent === true || observation.registrationPostSubmitEvidence?.accountSuccessEvidencePresent === true || observation.authEvidence.some((item) => /^(?:logout|sign out|account-menu|account-control)$/iu.test(item.trim())); }
function hasVerificationEvidence(observation: AgentObservation) { return [...observation.relevantText, ...observation.authEvidence].some((item) => /verify|verification|check (?:your )?email|activation/iu.test(item)); }
function normalize(value: string) { return value.toLowerCase().replace(/\s+/gu, " ").trim().replace(/\d{4,}/gu, "#").slice(0, 120); }
function canonical(value: string) { return value.toLowerCase().replace(/^www\./u, ""); }
function safePath(value: string) { try { const url = new URL(value, "https://agent.invalid"); const query = semanticQueryClass(url); return `${normalizedSemanticPath(url.pathname)}${query ? `?${query}` : ""}`; } catch { return "/"; } }
function normalizedSemanticPath(value: string) { const normalized = value.replace(/\/{2,}/gu, "/").replace(/\/(?:index\.(?:php|html?))$/iu, "/").replace(/\/$/u, ""); return normalized || "/"; }
function semanticQueryClass(url: URL) { for (const key of ["action", "mode", "view", "route", "tab"]) { const value = url.searchParams.get(key)?.toLowerCase(); if (value && /^(?:register|registration|signup|sign-up|create-account|login|log-in|signin|sign-in|account|profile)$/u.test(value)) return `${key}=${value}`; } return null; }
function sameSemanticUrl(left: string, right: string) { try { const a = new URL(left); const b = new URL(right); return canonical(a.hostname) === canonical(b.hostname) && safePath(a.toString()) === safePath(b.toString()); } catch { return false; } }
function digest(value: unknown) { return createHash("sha256").update(JSON.stringify(value)).digest("hex"); }
function emailProgressRank(value: BusinessProgressSnapshot["accountProof"]["emailVerification"]) { return ({ NOT_REQUIRED: 0, PENDING: 1, LINK_AVAILABLE: 2, CODE_AVAILABLE: 2, VERIFIED: 3, FAILED: 3 } as const)[value]; }
function accountProgressRank(value: BusinessProgressSnapshot["accountProof"]["account"]) { return ({ UNCONFIRMED: 0, REGISTRATION_ACCEPTED: 1, VERIFIED: 2, CLEAN_LOGIN_PENDING: 3, CLEAN_LOGIN_VERIFIED: 4 } as const)[value]; }
