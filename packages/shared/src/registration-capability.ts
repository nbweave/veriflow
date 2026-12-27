import { parseCanonicalStructuredPageState, type StructuredPageState } from "./structured-page-state.js";

export type RegistrationCapabilityContract = Readonly<{
  surfaceId: string;
  submitActionId: string;
  credentialMode: "FORM_CREDENTIALS" | "OPAQUE_PROVIDER_TOKEN";
  identifierRef: "EMAIL" | "USERNAME" | null;
  mailboxRequired: boolean;
  passwordConfirmationRequired: boolean;
  fillActionIds: readonly string[];
  checkActionIds: readonly string[];
  selectActionIds?: readonly string[];
  commitMode?: "SUBMIT" | "CLIENT_STEP";
}>;

export type RegistrationCapabilityDecision = Readonly<
  | { ready: true; contract: RegistrationCapabilityContract }
  | { ready: false; code: string }
>;

/** Prefill only: the surface's one native submit is present but disabled (typically until the required fields are
 * filled). Resources may be bound and fields filled; there is no submit action yet, so nothing can be submitted. The
 * strict capability is still required, after re-observation shows the submit enabled, before any admission. */
export type RegistrationPendingSubmitContract = Readonly<Omit<RegistrationCapabilityContract, "submitActionId" | "commitMode"> & {
  submitActionId: null;
  commitMode: "PENDING_SUBMIT";
  pendingControlId: string;
}>;

export type RegistrationPrefillCapabilityDecision = Readonly<
  | { ready: true; contract: RegistrationCapabilityContract | RegistrationPendingSubmitContract }
  | { ready: false; code: string }
>;

/** One shared definition of a registration surface that the current worker can
 * actually fill and submit. Resource allocation consumes this same decision. */
export function inspectCurrentRegistrationCapability(input: unknown): RegistrationCapabilityDecision {
  const decision = inspectRegistrationCapability(input, false);
  // Unreachable: a pending submit is only ever accepted in prefill mode. Kept as a type-narrowing refusal.
  if (decision.ready && decision.contract.commitMode === "PENDING_SUBMIT") return stopped("REGISTRATION_SUBMIT_NOT_UNIQUE");
  return decision as RegistrationCapabilityDecision;
}

/** Allows JIT credential/mailbox preparation while CAPTCHA is the only
 * surface blocker. Submission still uses the strict capability above after
 * the worker has solved and re-observed the challenge. */
export function inspectCurrentRegistrationPrefillCapability(input: unknown): RegistrationPrefillCapabilityDecision {
  return inspectRegistrationCapability(input, true);
}

/** True only for the prefill decision of a surface whose one native submit is present but disabled. */
export function registrationSubmitPending(input: unknown): boolean {
  const decision = inspectCurrentRegistrationPrefillCapability(input);
  return decision.ready && decision.contract.commitMode === "PENDING_SUBMIT";
}

function inspectRegistrationCapability(input: unknown, allowCaptchaPrefill: boolean): RegistrationPrefillCapabilityDecision {
  const state = parseCanonicalStructuredPageState(input);
  const surfaces = state.surfaces.filter((surface) => surface.active && surface.role === "REGISTRATION"
    && (!surface.blockers.length || allowCaptchaPrefill && surface.blockers.every((blocker) => blocker === "CAPTCHA")));
  if (surfaces.length !== 1) return stopped("REGISTRATION_SURFACE_NOT_UNIQUE");
  const surface = surfaces[0]!;
  const clientSteps = state.actions.filter((action) => action.semanticFamily === "REGISTRATION_CLIENT_STEP" && action.tool === "CLICK" && action.derivedIntent === "NON_MUTATING_CONTROL"
    && state.controls.some((control) => control.controlId === action.controlId && control.surfaceId === surface.surfaceId));
  const clientStep = clientSteps.length === 1 && surface.commit.kind === "NONE";
  if (!clientStep && (surface.method !== "POST" || surface.commit.kind === "NONE" || surface.commit.kind === "UNKNOWN")) return stopped("REGISTRATION_COMMIT_NOT_OWNED");
  const controls = state.controls.filter((control) => control.surfaceId === surface.surfaceId && control.kind !== "BUTTON" && !control.disabled);
  // A submit action on a disabled control is never a submit, whatever the state claims: the extractor emits none, and
  // a pending-submit commit (a known native commit whose one submit is disabled) must not make a forged one admissible.
  const submit = state.actions.filter((action) => action.derivedIntent === "REGISTRATION_SUBMIT" && action.controlId && state.controls.some((control) => control.controlId === action.controlId && control.surfaceId === surface.surfaceId && !control.disabled));
  if (clientStep) submit.push(clientSteps[0]!);
  // Prefill only: the surface's ONLY button is disabled and named, and stands for the native submit the extractor
  // recorded as the commit. Every button is counted before the name is required, so neither an unnamed submit next to
  // a named disabled button, nor an enabled submit that lost its action to an invalid field, is taken for a pending one.
  let pendingControlId: string | null = null;
  if (allowCaptchaPrefill && !clientStep && submit.length === 0 && surface.commit.kind === "NATIVE_FORM") {
    const buttons = state.controls.filter((control) => control.surfaceId === surface.surfaceId && control.kind === "BUTTON");
    if (buttons.length === 1 && buttons[0]!.disabled && buttons[0]!.accessibleName) pendingControlId = buttons[0]!.controlId;
  }
  if (submit.length !== 1 && !pendingControlId) return stopped("REGISTRATION_SUBMIT_NOT_UNIQUE");
  const typedApi = submit.length === 1 && submit[0]!.semanticFamily === "TYPED_API:REGISTRATION"
    && surface.commit.kind === "OWNED_JS_ACTION"
    && state.controls.filter((control) => control.surfaceId === surface.surfaceId && control.kind !== "BUTTON").length === 0;
  if (typedApi) return Object.freeze({
    ready: true,
    contract: Object.freeze({
      surfaceId: surface.surfaceId,
      submitActionId: submit[0]!.actionId,
      credentialMode: "OPAQUE_PROVIDER_TOKEN" as const,
      identifierRef: null,
      mailboxRequired: false,
      passwordConfirmationRequired: false,
      fillActionIds: Object.freeze([]),
      checkActionIds: Object.freeze([]),
    }),
  });
  const passwords = controls.filter((control) => control.semanticRole === "PASSWORD");
  const confirmations = controls.filter((control) => control.semanticRole === "PASSWORD_CONFIRMATION");
  const usernames = controls.filter((control) => ["USERNAME", "LOGIN_IDENTIFIER"].includes(control.semanticRole));
  const emails = controls.filter((control) => control.semanticRole === "EMAIL");
  const boundContinuation = state.session.mode === "CREDENTIAL_BOUND" && state.session.credentialPath === "FRESH";
  if (passwords.length > 1 || confirmations.length > 1 || (!clientStep && passwords.length !== 1)
    || (!usernames.length && !emails.length && !boundContinuation)) return stopped("REGISTRATION_CREDENTIAL_FIELDS_UNSUPPORTED");

  const fillActionIds: string[] = [];
  const checkActionIds: string[] = [];
  const selectActionIds: string[] = [];
  for (const control of controls) {
    if (!control.required || satisfied(control)) continue;
    const actions = state.actions.filter((action) => action.controlId === control.controlId);
    const fill = actions.filter((action) => action.tool === "FILL" && action.valueRef !== null);
    const check = actions.filter((action) => action.tool === "CHECK");
    const choices = actions.filter((action) => action.tool === "SELECT_OPTION" && action.selection);
    if (control.kind === "CHECKBOX" && check.length === 1) checkActionIds.push(check[0]!.actionId);
    else if (fill.length === 1) fillActionIds.push(fill[0]!.actionId);
    else if (control.kind === "SELECT" && choices.length) selectActionIds.push(...choices.map((action) => action.actionId));
    else return stopped("REGISTRATION_REQUIRED_CONTROL_UNSUPPORTED");
  }
  if (pendingControlId) return Object.freeze({
    ready: true,
    contract: Object.freeze({
      surfaceId: surface.surfaceId,
      submitActionId: null,
      pendingControlId,
      credentialMode: "FORM_CREDENTIALS" as const,
      identifierRef: usernames.length ? "USERNAME" as const : "EMAIL" as const,
      mailboxRequired: emails.some((control) => control.required) || !usernames.length && emails.length > 0,
      passwordConfirmationRequired: confirmations.length > 0,
      fillActionIds: Object.freeze(fillActionIds),
      checkActionIds: Object.freeze(checkActionIds),
      selectActionIds: Object.freeze(selectActionIds),
      commitMode: "PENDING_SUBMIT" as const,
    }),
  });
  return Object.freeze({
    ready: true,
    contract: Object.freeze({
      surfaceId: surface.surfaceId,
      submitActionId: submit[0]!.actionId,
      credentialMode: "FORM_CREDENTIALS" as const,
      identifierRef: usernames.length ? "USERNAME" : "EMAIL",
      mailboxRequired: emails.some((control) => control.required) || !usernames.length && emails.length > 0,
      passwordConfirmationRequired: confirmations.length > 0,
      fillActionIds: Object.freeze(fillActionIds),
      checkActionIds: Object.freeze(checkActionIds),
      selectActionIds: Object.freeze(selectActionIds),
      commitMode: clientStep ? "CLIENT_STEP" : "SUBMIT",
    }),
  });
}

function satisfied(control: StructuredPageState["controls"][number]) {
  return ["PRESENT", "SATISFIED", "CHECKED"].includes(control.completion);
}
function stopped(code: string): Readonly<{ ready: false; code: string }> { return Object.freeze({ ready: false, code }); }

/**
 * A CHECK on a checkbox that is operated through its label (CHECK_VIA_LABEL). Only a route step that names it exactly
 * (its CHECK_VIA_LABEL family, including the label hash) may plan it; generic planners must not.
 */
export function labelOperatedCheck(state: StructuredPageState, action: StructuredPageState["actions"][number]) {
  return action.tool === "CHECK" && Boolean(action.controlId)
    && state.controls.some((control) => control.controlId === action.controlId && control.capabilities.includes("CHECK_VIA_LABEL"));
}
