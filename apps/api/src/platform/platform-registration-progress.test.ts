import { describe, expect, it } from "vitest";
import type { AgentAdmissibleAction, AgentObservation, AgentToolCall, AgentToolResult } from "./platform-agent-workflow";
import {
  adjudicatePostAction,
  assessRegistrationPrefill,
  assessRegistrationSurface,
  classifyBusinessProgressVisit,
  classifySemanticTransition,
  deriveAgentMutationIntent,
  deriveBusinessProgressSnapshot,
  deriveSemanticState,
  filterCompletedSemanticActions,
  filterFailedSemanticActions,
  semanticActionIdentity,
  semanticFormFingerprint,
  selectActiveBusinessForm,
  type FailedSemanticAction
} from "./platform-registration-progress";

const fill = { fill: true, check: false, click: false, select: false } as const;
const click = { fill: false, check: false, click: true, select: false } as const;
const check = { fill: false, check: true, click: false, select: false } as const;
const select = { fill: false, check: false, click: false, select: true } as const;

function fixture(overrides: Partial<AgentObservation> = {}): AgentObservation {
  const form = {
    id: "generated-form-1",
    method: "POST",
    actionPath: "/register",
    controls: [
      { id: "generated-email-1", kind: "input" as const, type: "email", label: "Email address", semanticRole: "EMAIL" as const, required: true, capabilities: fill, completion: "EMPTY" as const },
      { id: "generated-password-1", kind: "input" as const, type: "password", label: "Password", semanticRole: "PASSWORD" as const, required: true, capabilities: fill, completion: "EMPTY" as const },
      { id: "generated-terms-1", kind: "input" as const, type: "checkbox", label: "Accept terms", required: true, capabilities: check, completion: "UNCHECKED" as const },
      { id: "generated-submit-1", kind: "button" as const, type: "submit", label: "Create account", capabilities: click, completion: "UNKNOWN" as const }
    ],
    progress: { requiredControls: 3, satisfiedRequiredControls: 0, blockingRequiredControls: 0, serverBlockingControls: 0, submitCandidateAvailable: true, formReadyForSubmit: false }
  };
  return {
    domain: "fixture.test",
    currentUrl: "https://fixture.test/register",
    businessStage: "REGISTERING",
    pageType: "REGISTRATION",
    forms: [form], actions: [form.controls[3]!], completedSemanticActions: [], validationFacts: [], links: [], validationErrors: [], authEvidence: [],
    captcha: { state: "ABSENT", evidence: [] }, relevantText: [], previousAction: null, previousResult: null,
    ...overrides
  };
}

function readyObservation(overrides: Partial<AgentObservation> = {}) {
  const value = fixture(overrides);
  const form = value.forms[0]!;
  form.controls = form.controls.map((control) => ({ ...control, completion: control.type === "checkbox" ? "CHECKED" as const : control.type === "submit" ? "UNKNOWN" as const : "SATISFIED" as const }));
  form.progress = { requiredControls: 3, satisfiedRequiredControls: 3, blockingRequiredControls: 0, serverBlockingControls: 0, submitCandidateAvailable: true, formReadyForSubmit: true };
  value.actions = [form.controls[3]!];
  return value;
}

describe("registration progress kernel", () => {
  it("opens PREFILL for a current credential form before a SPA commit is materialized", () => {
    const current = fixture();
    current.forms[0] = { ...current.forms[0]!, method: "GET", registrationCommit: undefined };

    expect(assessRegistrationPrefill(current)).toMatchObject({ status: "REGISTRATION_PREFILL_READY", commit: null, resourceRefs: ["EMAIL", "PASSWORD"] });
    expect(assessRegistrationSurface(current)).toMatchObject({ status: "UNSUPPORTED", blockers: ["REGISTRATION_WORKFLOW_NOT_OWNED"] });
  });

  it("opens JIT prefill for one current JS-bound owned registration action without authorizing submit early", () => {
    const current = fixture();
    current.forms[0] = {
      ...current.forms[0]!,
      method: "GET",
      actionPath: "/signup",
      controls: [
        { ...current.forms[0]!.controls[0]!, required: false },
        { id: "generated-username-1", kind: "input", type: "text", label: "Username", semanticRole: "USERNAME", required: false, capabilities: fill, completion: "EMPTY" },
        { ...current.forms[0]!.controls[1]!, required: false },
        { id: "generated-signup-1", kind: "button", type: "button", label: "Sign Up", formId: "generated-form-1", formAssociation: "OWNING_FORM", capabilities: click, completion: "UNKNOWN" }
      ],
      progress: { requiredControls: 3, satisfiedRequiredControls: 0, blockingRequiredControls: 0, serverBlockingControls: 0, submitCandidateAvailable: true, formReadyForSubmit: false },
      registrationCommit: {
        surfaceId: "generated-form-1",
        ownerId: "generated-form-1",
        controlId: "generated-signup-1",
        commitKind: "JS_BOUND_OWNED_ACCOUNT_ACTION",
        sameOrigin: true,
        current: true,
        supported: true,
        structuralEvidence: ["OWNING_FORM", "REGISTRATION_CREDENTIAL_CONTROLS", "UNIQUE_ACCOUNT_ACTION"],
        declarativeEvidence: [],
        postFillEvidence: "AWAITING_REQUIRED_FIELDS",
        confidence: 0.95,
        reasonCode: "CURRENT_OWNED_JS_ACCOUNT_ACTION"
      }
    };
    current.actions = [current.forms[0]!.controls[3]!];

    expect(assessRegistrationPrefill(current)).toMatchObject({
      status: "REGISTRATION_PREFILL_READY",
      resourceRefs: ["EMAIL", "USERNAME", "PASSWORD"],
      commit: { commitKind: "JS_BOUND_OWNED_ACCOUNT_ACTION", controlId: "generated-signup-1" }
    });
    expect(assessRegistrationSurface(current)).toMatchObject({ status: "UNSUPPORTED", blockers: ["POST_FILL_REASSESSMENT_REQUIRED"] });
  });

  it("collapses tracking, fragment, and cosmetic query URL noise into one semantic state", () => {
    const base = fixture({ currentUrl: "https://fixture.test/register" });
    const noisy = fixture({ currentUrl: "https://fixture.test/register?utm_source=cohort&nonce=42#signup" });

    expect(deriveSemanticState(noisy).identity).toBe(deriveSemanticState(base).identity);
    expect(classifySemanticTransition(base, noisy, { tool: "NAVIGATE", url: noisy.currentUrl }, { ok: true, code: "COMPLETED" }, new Set())).toMatchObject({ outcome: "EQUIVALENT_STATE" });
  });

  it("keeps meaningful same-URL dialog and registration-form acquisition distinct", () => {
    const before = fixture({ currentUrl: "https://fixture.test/", pageType: "UNKNOWN", forms: [], actions: [], dialogs: [] });
    const after = fixture({ currentUrl: "https://fixture.test/", dialogs: [{ role: "DIALOG", label: "Create account" }] });

    expect(deriveSemanticState(after).identity).not.toBe(deriveSemanticState(before).identity);
    expect(classifySemanticTransition(before, after, { tool: "CLICK", controlId: "signup" }, { ok: true, code: "COMPLETED" }, new Set())).toMatchObject({ outcome: "NEW_REGISTRATION_SURFACE" });
    expect(assessRegistrationSurface(after).status).toBe("REGISTRATION_SURFACE_READY");
  });

  it("carries Milestone-B email/account progress in the existing snapshot", () => {
    const snapshot = deriveBusinessProgressSnapshot(fixture({ accountProofProgress: { emailVerification: "CODE_AVAILABLE", account: "REGISTRATION_ACCEPTED", evidenceRefs: ["registration_submit", "mailbox_code"] } }));

    expect(snapshot.accountProof).toEqual({ emailVerification: "CODE_AVAILABLE", account: "REGISTRATION_ACCEPTED", evidenceRefs: ["registration_submit", "mailbox_code"] });
  });
  it("recognizes re-entry to a previously seen semantic checkpoint after rollback", () => {
    const empty = deriveBusinessProgressSnapshot(fixture());
    const ready = deriveBusinessProgressSnapshot(readyObservation());
    const regenerated = fixture();
    regenerated.forms[0] = {
      ...regenerated.forms[0]!,
      id: "regenerated-form",
      controls: regenerated.forms[0]!.controls.map((control, index) => ({ ...control, id: `regenerated-${index}` }))
    };
    regenerated.actions = [regenerated.forms[0]!.controls[3]!];

    expect(classifyBusinessProgressVisit([empty, ready], deriveBusinessProgressSnapshot(regenerated))).toBe("REENTRY_TO_SEEN_CHECKPOINT");
  });

  it("classifies same, forward, rollback, form replacement, and causal correction distinctly", () => {
    const empty = deriveBusinessProgressSnapshot(fixture());
    const oneFilled = fixture();
    oneFilled.forms[0]!.controls[0]!.completion = "SATISFIED";
    oneFilled.forms[0]!.progress.satisfiedRequiredControls = 1;
    const one = deriveBusinessProgressSnapshot(oneFilled);
    const ready = deriveBusinessProgressSnapshot(readyObservation());
    const replaced = fixture();
    replaced.forms[0]!.controls[0]!.semanticRole = "USERNAME";
    const differentForm = deriveBusinessProgressSnapshot(replaced);

    expect(classifyBusinessProgressVisit([empty], empty)).toBe("SAME_CHECKPOINT");
    expect(classifyBusinessProgressVisit([empty], one)).toBe("FORWARD_PROGRESS");
    expect(classifyBusinessProgressVisit([empty, ready], one)).toBe("ROLLBACK");
    expect(classifyBusinessProgressVisit([empty], differentForm)).toBe("NEW_PROGRESS");
    expect(classifyBusinessProgressVisit([empty, ready], empty, { correctionEvidence: true })).toBe("LEGITIMATE_CORRECTION_REENTRY");
  });

  it("classifies a new exact validation blocker on the same semantic form as rollback", () => {
    const ready = deriveBusinessProgressSnapshot(readyObservation());
    const invalid = readyObservation();
    invalid.forms[0]!.controls[0]!.completion = "EMPTY";
    invalid.forms[0]!.controls[0]!.validation = { codes: ["INVALID_FORMAT"], blocking: true };
    invalid.forms[0]!.progress = { ...invalid.forms[0]!.progress, satisfiedRequiredControls: 2, blockingRequiredControls: 1, formReadyForSubmit: false };
    invalid.validationFacts = [{ domain: invalid.domain, formIdentity: semanticFormFingerprint(invalid, invalid.forms[0]!), evidenceRunId: "run", observedAt: "2026-08-12T00:00:00.000Z", role: "EMAIL", code: "INVALID_FORMAT", active: true, controlId: invalid.forms[0]!.controls[0]!.id }];

    expect(classifyBusinessProgressVisit([ready], deriveBusinessProgressSnapshot(invalid))).toBe("ROLLBACK");
  });

  it("keeps completed semantic fills suppressed after DOM reset and re-enables only the exact causally invalidated role", () => {
    const before = fixture();
    const completed = [
      { actionIdentity: semanticActionIdentity({ tool: "FILL", controlId: "generated-email-1", valueRef: "EMAIL" }, before), semanticRole: "EMAIL" as const },
      { actionIdentity: semanticActionIdentity({ tool: "FILL", controlId: "generated-password-1", valueRef: "PASSWORD" }, before), semanticRole: "PASSWORD" as const }
    ];
    const reset = fixture();
    reset.forms[0]!.controls = reset.forms[0]!.controls.map((control, index) => ({ ...control, id: `fresh-${index}` }));
    const actions: AgentAdmissibleAction[] = [
      { tool: "FILL", controlId: "fresh-0", valueRef: "EMAIL", formId: reset.forms[0]!.id },
      { tool: "FILL", controlId: "fresh-1", valueRef: "PASSWORD", formId: reset.forms[0]!.id }
    ];

    expect(filterCompletedSemanticActions(actions, reset, completed)).toEqual([]);
    reset.validationFacts = [{ domain: reset.domain, formIdentity: semanticFormFingerprint(reset, reset.forms[0]!), evidenceRunId: "run", observedAt: "2026-08-12T00:00:00.000Z", role: "EMAIL", code: "INVALID_FORMAT", active: true, controlId: "fresh-0" }];
    expect(filterCompletedSemanticActions(actions, reset, completed)).toEqual([actions[0]]);
  });

  it("keeps form identity across regenerated DOM ids and reacquisition", () => {
    const first = fixture();
    const regenerated = fixture({ currentUrl: "https://fixture.test/register?step=1" });
    regenerated.forms[0] = {
      ...regenerated.forms[0]!, id: "generated-form-99", actionPath: "/register?nonce=two",
      controls: regenerated.forms[0]!.controls.map((control, index) => ({ ...control, id: `replacement-${index}` }))
    };

    expect(semanticFormFingerprint(first, first.forms[0]!)).toBe(semanticFormFingerprint(regenerated, regenerated.forms[0]!));
    expect(selectActiveBusinessForm(regenerated)?.fingerprint).toBe(semanticFormFingerprint(first, first.forms[0]!));
  });

  it("keeps semantically different forms collision-resistant despite matching volatile labels and ids", () => {
    const email = fixture();
    const username = fixture();
    username.forms[0]!.controls[0] = { ...username.forms[0]!.controls[0]!, semanticRole: "USERNAME", type: "text" };

    expect(semanticFormFingerprint(email, email.forms[0]!)).not.toBe(semanticFormFingerprint(username, username.forms[0]!));
    expect(deriveBusinessProgressSnapshot(email).checkpoint).not.toBe(deriveBusinessProgressSnapshot(username).checkpoint);
  });

  it("selects the active registration form deterministically and fails closed on a true tie", () => {
    const current = fixture();
    current.forms.unshift({ id: "search", method: "GET", actionPath: "/search", controls: [{ id: "q", kind: "input", type: "search", label: "Search", capabilities: fill, completion: "EMPTY" }], progress: { requiredControls: 0, satisfiedRequiredControls: 0, blockingRequiredControls: 0, submitCandidateAvailable: false, formReadyForSubmit: false } });
    expect(selectActiveBusinessForm(current)?.form.id).toBe("generated-form-1");

    const tied = fixture();
    tied.forms.push({ ...tied.forms[0]!, id: "other", controls: tied.forms[0]!.controls.map((control, index) => ({ ...control, id: `other-${index}` })) });
    expect(selectActiveBusinessForm(tied)).toBeNull();
  });

  it("selects the stage-matching form on a mixed page and keeps cross-form identities isolated", () => {
    const login = {
      id: "login", method: "POST", actionPath: "/session", semanticRole: "LOGIN" as const,
      controls: [
        { id: "login-email", kind: "input" as const, type: "email", label: "Email", semanticRole: "EMAIL" as const, capabilities: fill, completion: "EMPTY" as const },
        { id: "login-password", kind: "input" as const, type: "password", label: "Password", semanticRole: "PASSWORD" as const, capabilities: fill, completion: "EMPTY" as const },
        { id: "login-submit", kind: "button" as const, type: "submit", label: "Sign in", capabilities: click, completion: "UNKNOWN" as const }
      ], progress: { requiredControls: 0, satisfiedRequiredControls: 0, blockingRequiredControls: 0, submitCandidateAvailable: true, formReadyForSubmit: true }
    };
    const signup = {
      id: "signup", method: "POST", actionPath: "/account", semanticRole: "REGISTRATION" as const,
      controls: [
        { ...login.controls[0]!, id: "signup-email" },
        { ...login.controls[1]!, id: "signup-password" },
        { id: "signup-confirm", kind: "input" as const, type: "password", label: "Confirm password", semanticRole: "PASSWORD_CONFIRMATION" as const, capabilities: fill, completion: "EMPTY" as const },
        { ...login.controls[2]!, id: "signup-submit", label: "Create account" }
      ], progress: login.progress
    };
    const loggingIn = fixture({ currentUrl: "https://fixture.test/account", businessStage: "LOGGING_IN", pageType: "REGISTRATION", forms: [login, signup], actions: [] });
    const registering = { ...loggingIn, businessStage: "REGISTERING" as const };

    expect(selectActiveBusinessForm(loggingIn)?.form.id).toBe("login");
    expect(selectActiveBusinessForm(registering)?.form.id).toBe("signup");
    expect(deriveAgentMutationIntent(loggingIn, { tool: "CLICK", controlId: "login-submit" })).toBe("LOGIN_SUBMIT");
    expect(deriveAgentMutationIntent(loggingIn, { tool: "CLICK", controlId: "signup-submit" })).toBe("REGISTRATION_SUBMIT");
    expect(semanticActionIdentity({ tool: "FILL", controlId: "login-email", valueRef: "EMAIL" }, loggingIn)).not.toBe(semanticActionIdentity({ tool: "FILL", controlId: "signup-email", valueRef: "EMAIL" }, loggingIn));

    const tied = { ...loggingIn, forms: [login, { ...login, id: "login-two", controls: login.controls.map((control, index) => ({ ...control, id: `login-two-${index}` })) }] };
    expect(selectActiveBusinessForm(tied)).toBeNull();
    expect(deriveAgentMutationIntent(tied, { tool: "CLICK", controlId: "login-submit" })).toBe("UNKNOWN_MUTATION");
  });

  it("does not select dormant login markup as the current actionable business surface", () => {
    const dormant = fixture({
      currentUrl: "https://fixture.test/signup",
      businessStage: "LOGGING_IN",
      pageType: "REGISTRATION",
      forms: [{
        id: "dormant-login", method: "POST", actionPath: "/login", semanticRole: "LOGIN",
        controls: [
          { id: "login-email", kind: "input", type: "email", label: "Email", semanticRole: "EMAIL", capabilities: { ...fill, fill: false }, completion: "EMPTY" },
          { id: "login-password", kind: "input", type: "password", label: "Password", semanticRole: "PASSWORD", capabilities: { ...fill, fill: false }, completion: "EMPTY" },
          { id: "login-submit", kind: "button", type: "submit", label: "Log in", capabilities: { ...click, click: false }, completion: "UNKNOWN" }
        ],
        progress: { requiredControls: 0, satisfiedRequiredControls: 0, blockingRequiredControls: 0, serverBlockingControls: 0, submitCandidateAvailable: false, formReadyForSubmit: false }
      }],
      actions: []
    });

    expect(selectActiveBusinessForm(dormant)).toBeNull();
    expect(deriveAgentMutationIntent(dormant, { tool: "CLICK", controlId: "login-submit" })).toBe("UNKNOWN_MUTATION");
  });

  it("uses the current signup context to adjudicate an actionable generic account form over dormant login markup", () => {
    const current = fixture({
      currentUrl: "https://fixture.test/signup",
      businessStage: "REGISTERING",
      pageType: "REGISTRATION",
      forms: [
        {
          id: "dormant-login", method: "POST", actionPath: "/session", semanticRole: "LOGIN",
          controls: [
            { id: "login-email", kind: "input", type: "email", label: "Email", semanticRole: "EMAIL", capabilities: { ...fill, fill: false }, completion: "EMPTY" },
            { id: "login-password", kind: "input", type: "password", label: "Password", semanticRole: "PASSWORD", capabilities: { ...fill, fill: false }, completion: "EMPTY" },
            { id: "login-submit", kind: "button", type: "submit", label: "Log in", capabilities: { ...click, click: false }, completion: "UNKNOWN" }
          ],
          progress: { requiredControls: 0, satisfiedRequiredControls: 0, blockingRequiredControls: 0, serverBlockingControls: 0, submitCandidateAvailable: false, formReadyForSubmit: false }
        },
        {
          id: "current-account-form", method: "POST", actionPath: "/u",
          controls: [
            { id: "current-email", kind: "input", type: "email", label: "Email", semanticRole: "EMAIL", required: true, capabilities: fill, completion: "EMPTY" },
            { id: "current-username", kind: "input", type: "text", label: "Username", semanticRole: "USERNAME", required: true, capabilities: fill, completion: "EMPTY" },
            { id: "current-password", kind: "input", type: "password", label: "Password", semanticRole: "PASSWORD", required: true, capabilities: fill, completion: "EMPTY" },
            { id: "current-submit", kind: "button", type: "submit", label: "Continue", capabilities: click, completion: "UNKNOWN" }
          ],
          progress: { requiredControls: 3, satisfiedRequiredControls: 0, blockingRequiredControls: 0, serverBlockingControls: 0, submitCandidateAvailable: true, formReadyForSubmit: false }
        }
      ],
      actions: []
    });

    expect(selectActiveBusinessForm(current)).toMatchObject({ form: { id: "current-account-form" }, semanticRole: "REGISTRATION" });
    expect(assessRegistrationSurface(current).status).toBe("REGISTRATION_SURFACE_READY");
    expect(deriveAgentMutationIntent(current, { tool: "CLICK", controlId: "current-submit" })).toBe("REGISTRATION_SUBMIT");
  });

  it.each([
    ["registration", fixture(), "generated-submit-1", "REGISTRATION_SUBMIT"],
    ["verification", fixture({ businessStage: "VERIFYING_EMAIL", forms: [{ ...fixture().forms[0]!, semanticRole: "UNKNOWN", controls: [{ ...fixture().forms[0]!.controls[0]!, semanticRole: "EMAIL_VERIFICATION_CODE" }, fixture().forms[0]!.controls[3]!] }] }), "generated-submit-1", "EMAIL_VERIFICATION_SUBMIT"],
    ["placement fill", fixture({ businessStage: "PLACING", pageType: "PROFILE", forms: [{ ...fixture().forms[0]!, semanticRole: "PROFILE", controls: [{ ...fixture().forms[0]!.controls[0]!, semanticRole: "WEBSITE" }, fixture().forms[0]!.controls[3]!] }] }), "generated-email-1", "PLACEMENT_WRITE"],
    ["placement save", fixture({ businessStage: "PLACING", pageType: "PROFILE", forms: [{ ...fixture().forms[0]!, semanticRole: "PROFILE", controls: [{ ...fixture().forms[0]!.controls[0]!, semanticRole: "WEBSITE" }, fixture().forms[0]!.controls[3]!] }] }), "generated-submit-1", "PLACEMENT_WRITE"]
  ] as const)("derives canonical %s mutation intent", (_label, current, controlId, expected) => {
    expect(deriveAgentMutationIntent(current, { tool: controlId === "generated-email-1" ? "FILL" : "CLICK", controlId, ...(controlId === "generated-email-1" ? { valueRef: "WEBSITE" as const } : {}) } as AgentToolCall)).toBe(expected);
  });

  it("uses semantic action identity and filters a proven failure despite regenerated control ids", () => {
    const before = fixture();
    const call: AgentToolCall = { tool: "FILL", controlId: "generated-email-1", valueRef: "EMAIL" };
    const identity = semanticActionIdentity(call, before);
    const after = fixture();
    after.forms[0]!.controls[0]!.id = "replacement-email";
    const catalog: AgentAdmissibleAction[] = [{ tool: "FILL", controlId: "replacement-email", valueRef: "EMAIL", formId: after.forms[0]!.id }];
    const failed: FailedSemanticAction[] = [{ progressCheckpoint: deriveBusinessProgressSnapshot(before).checkpoint, actionIdentity: identity, resultCode: "CONTROL_NOT_ACTIONABLE" }];

    expect(semanticActionIdentity(catalog[0]!, after)).toBe(identity);
    expect(filterFailedSemanticActions(catalog, after, failed)).toEqual([]);
  });

  it("allows the same semantic action after real progress changes", () => {
    const before = fixture();
    const action: AgentAdmissibleAction = { tool: "FILL", controlId: "generated-email-1", valueRef: "EMAIL", formId: before.forms[0]!.id };
    const failed: FailedSemanticAction[] = [{ progressCheckpoint: deriveBusinessProgressSnapshot(before).checkpoint, actionIdentity: semanticActionIdentity(action, before), resultCode: "TOOL_FAILURE" }];
    const after = fixture();
    after.forms[0]!.controls[1]!.completion = "SATISFIED";
    after.forms[0]!.progress.satisfiedRequiredControls = 1;

    expect(filterFailedSemanticActions([action], after, failed)).toHaveLength(1);
  });

  it("keeps a no-effect placement action excluded across regenerated ids until its semantic fingerprint changes", () => {
    const placement = (id: string, fingerprint: string, satisfiedRequiredControls = 0, unrelatedControl = false) => fixture({
      businessStage: "PLACING",
      pageType: "PROFILE",
      forms: [{
        id: `profile-${id}`,
        method: "POST",
        actionPath: "/profile",
        semanticRole: "PROFILE",
        controls: [
          { id: `url-${id}`, kind: "input", type: "text", name: "websites[]", label: "Website", semanticRole: "WEBSITE", capabilities: fill, completion: "SATISFIED" },
          { id: `add-${id}`, kind: "button", type: "button", label: "Add website", semanticRole: "WEBSITE_ADD", structuralContainerFingerprint: fingerprint, capabilities: click, completion: "UNKNOWN" },
          ...(unrelatedControl ? [{ id: `bio-${id}`, kind: "input" as const, type: "text", name: "bio", label: "Biography", semanticRole: "UNKNOWN" as const, capabilities: fill, completion: "EMPTY" as const }] : []),
        ],
        progress: { requiredControls: 1, satisfiedRequiredControls, blockingRequiredControls: 0, serverBlockingControls: 0, submitCandidateAvailable: true, formReadyForSubmit: true },
      }],
      actions: [],
    });
    const before = placement("before", "prepared-group", 0);
    const failedAction: AgentAdmissibleAction = { tool: "CLICK", controlId: "add-before", formId: "profile-before" };
    const failed: FailedSemanticAction[] = [{ progressCheckpoint: deriveBusinessProgressSnapshot(before).checkpoint, actionIdentity: semanticActionIdentity(failedAction, before), resultCode: "PLACEMENT_GROUP_ACTION_NO_EFFECT" }];
    const equivalent = placement("after", "prepared-group", 1, true);
    const equivalentAction: AgentAdmissibleAction = { tool: "CLICK", controlId: "add-after", formId: "profile-after" };
    const changed = placement("changed", "materially-different-group", 0);
    const changedAction: AgentAdmissibleAction = { tool: "CLICK", controlId: "add-changed", formId: "profile-changed" };

    expect(semanticActionIdentity(equivalentAction, equivalent)).toBe(failed[0]!.actionIdentity);
    expect(filterFailedSemanticActions([equivalentAction], equivalent, failed)).toEqual([]);
    expect(semanticActionIdentity(changedAction, changed)).not.toBe(failed[0]!.actionIdentity);
    expect(filterFailedSemanticActions([changedAction], changed, failed)).toEqual([changedAction]);
  });

  it.each([
    ["client validation", { ok: false, code: "CLIENT_SUBMIT_BLOCKED", detail: "native validity", retrySameAction: false, browserMutation: false }, fixture({ validationErrors: ["REQUIRED"] }), "CLIENT_VALIDATION_REJECTED"],
    ["4xx", submitResult("4XX"), readyObservation(), "REMOTE_4XX_REJECTED"],
    ["5xx", submitResult("5XX"), readyObservation(), "REMOTE_5XX_FAILURE"],
    ["2xx validation", submitResult("2XX"), readyObservation({ validationErrors: ["ALREADY_TAKEN"] }), "CLIENT_VALIDATION_REJECTED"],
    ["2xx account", submitResult("2XX"), readyObservation({ authEvidence: ["dashboard"] }), "ACCOUNT_EVIDENCE"],
    ["redirect account", { ...submitResult("3XX"), registrationSubmitTransition: { ...submitTransition("3XX"), redirectOccurred: true, finalPath: "/welcome" } }, readyObservation({ authEvidence: ["dashboard"] }), "ACCOUNT_EVIDENCE"],
    ["verification", submitResult("2XX"), readyObservation({ relevantText: ["Check your email to verify your account"] }), "VERIFICATION_REQUIRED"],
    ["no change", { ok: false, code: "NO_OBSERVABLE_CHANGE", detail: "unchanged", retrySameAction: false, browserMutation: false }, readyObservation(), "SUBMIT_NOT_DISPATCHED"]
  ] as const)("adjudicates %s deterministically", (_name, result, after, expected) => {
    const before = readyObservation();
    const action: AgentToolCall = { tool: "CLICK", controlId: before.forms[0]!.controls[3]!.id };
    expect(adjudicatePostAction({ before, after, action, result: result as AgentToolResult }).outcome).toBe(expected);
  });

  it("keeps an authoritative 4xx rejection ahead of broad verification copy", () => {
    const before = readyObservation();
    const after = readyObservation({ relevantText: ["Check your email to verify your account"] });
    const action: AgentToolCall = { tool: "CLICK", controlId: before.forms[0]!.controls[3]!.id };

    expect(adjudicatePostAction({ before, after, action, result: submitResult("4XX") }).outcome).toBe("REMOTE_4XX_REJECTED");
  });

  it("uses canonical login dispatch telemetry without treating it as registration", () => {
    const current = fixture({ businessStage: "LOGGING_IN", pageType: "REGISTRATION" });
    current.forms[0] = { ...current.forms[0]!, semanticRole: "LOGIN", actionPath: "/session", controls: current.forms[0]!.controls.map((control) => control.id === "generated-submit-1" ? { ...control, label: "Sign in" } : control) };
    const result: AgentToolResult = { ok: true, code: "COMPLETED", mutation: { mutationIntent: "LOGIN_SUBMIT", dispatched: true, registrationCounterDelta: 0, loginCounterDelta: 1, placementCounterDelta: 0 } };

    expect(adjudicatePostAction({ before: current, after: current, action: { tool: "CLICK", controlId: "generated-submit-1" }, result })).toMatchObject({ mutationIntent: "LOGIN_SUBMIT", submit: { lookedLikeSubmit: true, dispatched: true } });
  });

  it("derives deterministic readiness for select and radio fixtures", () => {
    const current = fixture();
    current.forms[0]!.controls.splice(2, 0,
      { id: "country", kind: "input", type: "select", label: "Country", semanticRole: "COUNTRY", required: true, capabilities: select, completion: "SATISFIED", options: [{ value: "US", label: "United States" }] },
      { id: "category", kind: "input", type: "radio", label: "Business", semanticRole: "CATEGORY", required: true, capabilities: check, completion: "CHECKED" }
    );
    current.forms[0]!.progress = { requiredControls: 5, satisfiedRequiredControls: 5, blockingRequiredControls: 0, serverBlockingControls: 0, submitCandidateAvailable: true, formReadyForSubmit: true };
    expect(deriveBusinessProgressSnapshot(current).formReadiness).toMatchObject({ ready: true, required: 5, satisfied: 5 });
  });
});

function submitTransition(status: "2XX" | "3XX" | "4XX" | "5XX") {
  return { submitCompleted: true as const, submitIntentObserved: true as const, dispatch: "REQUEST_DISPATCHED" as const, responseStatusClass: status, redirectOccurred: false, finalPath: "/register" };
}
function submitResult(status: "2XX" | "3XX" | "4XX" | "5XX"): AgentToolResult {
  return { ok: true, code: "COMPLETED", registrationSubmitTransition: submitTransition(status) };
}
