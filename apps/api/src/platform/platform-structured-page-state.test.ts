import { describe, expect, it } from "vitest";
import type { AgentControl, AgentObservation } from "./platform-agent-workflow";
import { extractStructuredPageState, type StructuredPageStateContext } from "./platform-structured-page-state";

const context: StructuredPageStateContext = {
  observationId: "observation-1",
  capturedAt: "2026-08-17T10:00:00.000Z",
  siteId: "site-1",
  contextGeneration: 3,
};

const capabilities = (enabled: Partial<AgentControl["capabilities"]>): AgentControl["capabilities"] => ({
  fill: false,
  check: false,
  click: false,
  select: false,
  ...enabled,
});

function registrationObservation(idSuffix = "a", currentUrl = "https://www.example.test/register?utm_source=one#top"): AgentObservation {
  const formId = "registration-form";
  const emailId = `email-${idSuffix}`;
  const passwordId = `password-${idSuffix}`;
  const submitId = `submit-${idSuffix}`;
  return {
    domain: "example.test",
    currentUrl,
    businessStage: "REGISTERING",
    pageType: "REGISTRATION",
    forms: [{
      id: formId,
      method: "POST",
      actionPath: "/register",
      actionSafe: true,
      semanticRole: "REGISTRATION",
      controls: [
        { id: emailId, kind: "input", type: "email", label: "Email", required: true, semanticRole: "EMAIL", capabilities: capabilities({ fill: true }), completion: "EMPTY" },
        { id: passwordId, kind: "input", type: "password", label: "Password", required: true, semanticRole: "PASSWORD", capabilities: capabilities({ fill: true }), completion: "EMPTY" },
        { id: submitId, kind: "button", type: "submit", label: "Create account", semanticRole: "UNKNOWN", formId, formAssociation: "OWNING_FORM", capabilities: capabilities({ click: true }), completion: "PRESENT" },
      ],
      progress: { requiredControls: 2, satisfiedRequiredControls: 0, blockingRequiredControls: 0, submitCandidateAvailable: true, formReadyForSubmit: false },
      registrationCommit: { surfaceId: formId, ownerId: formId, controlId: submitId, commitKind: "NATIVE_FORM_SUBMIT", sameOrigin: true, current: true, supported: true, structuralEvidence: ["OWNING_FORM"], declarativeEvidence: ["NATIVE_POST_FORM"], postFillEvidence: "AWAITING_REQUIRED_FIELDS", confidence: 1, reasonCode: "CURRENT_NATIVE_FORM_SUBMIT" },
    }],
    activeBusinessForm: { formId, semanticRole: "REGISTRATION", fingerprint: "runtime-fingerprint", blockers: [], ignoredFormIds: [] },
    actions: [],
    completedSemanticActions: [],
    links: [],
    validationErrors: [],
    authEvidence: [],
    captcha: { state: "ABSENT", evidence: [] },
    relevantText: [],
    previousAction: null,
    previousResult: null,
  };
}

function placementObservation(idSuffix = "a", domain = "example.test"): AgentObservation {
  const formId = `profile-${idSuffix}`;
  return {
    domain,
    currentUrl: `https://${domain}/settings/profile?nonce=${idSuffix}`,
    businessStage: "PLACING",
    pageType: "PROFILE",
    forms: [{
      id: formId,
      method: "PATCH",
      actionPath: "/settings/profile",
      actionSafe: true,
      semanticRole: "PROFILE",
      controls: [
        { id: `website-${idSuffix}`, kind: "input", type: "url", name: "website", label: "Website", required: true, semanticRole: "WEBSITE", formId, formAssociation: "OWNING_FORM", capabilities: capabilities({ fill: true }), completion: "SATISFIED" },
        { id: `title-${idSuffix}`, kind: "input", type: "text", name: "website_title", label: "Website title", semanticRole: "WEBSITE_TITLE", formId, formAssociation: "OWNING_FORM", capabilities: capabilities({ fill: true }), completion: "SATISFIED" },
        { id: `save-${idSuffix}`, kind: "button", type: "submit", label: "Save profile", semanticRole: "PROFILE_SAVE", formId, formAssociation: "OWNING_FORM", declarativeCommit: { method: "PATCH", actionPath: "/settings/profile", serializesOwningForm: true, evidence: "CURRENT_DYNAMIC_FORM_SERIALIZER" }, capabilities: capabilities({ click: true }), completion: "PRESENT" },
      ],
      progress: { requiredControls: 1, satisfiedRequiredControls: 1, blockingRequiredControls: 0, submitCandidateAvailable: true, formReadyForSubmit: true },
    }],
    activeBusinessForm: { formId, semanticRole: "PROFILE", fingerprint: `runtime-${idSuffix}`, blockers: [], ignoredFormIds: [] },
    actions: [],
    completedSemanticActions: [],
    credentialPath: "existing-account-proof",
    links: [],
    validationErrors: [],
    authEvidence: ["account-menu"],
    captcha: { state: "ABSENT", evidence: [] },
    relevantText: [],
    previousAction: null,
    previousResult: null,
  };
}

describe("extractStructuredPageState", () => {
  it("collapses query, fragment, and current control-id noise in the semantic hash", () => {
    const beforeObservation = registrationObservation("a");
    const afterObservation = registrationObservation("rerendered", "https://www.example.test/register?request_id=two#different");
    beforeObservation.forms[0]!.controls[0]!.validation = { codes: ["INVALID_FORMAT"], blocking: true };
    afterObservation.forms[0]!.controls[0]!.validation = { codes: ["INVALID_FORMAT"], blocking: true };
    const before = extractStructuredPageState(beforeObservation, context);
    const after = extractStructuredPageState(
      afterObservation,
      { ...context, observationId: "observation-2", capturedAt: "2026-08-17T10:00:01.000Z" },
    );

    expect(after.hashes.semanticStateHash).toBe(before.hashes.semanticStateHash);
    expect(after.hashes.executionStateHash).not.toBe(before.hashes.executionStateHash);
  });

  it("preserves exact observed origin as mutation authority even when canonical hosts match", () => {
    const www = extractStructuredPageState(registrationObservation("a"), context);
    const apex = extractStructuredPageState(
      registrationObservation("a", "https://example.test/register"),
      { ...context, observationId: "observation-2" },
    );

    expect(www.site.canonicalHost).toBe("example.test");
    expect(apex.site.canonicalHost).toBe("example.test");
    expect(www.site.location.origin).toBe("https://www.example.test");
    expect(apex.site.location.origin).toBe("https://example.test");
    expect(www.hashes.semanticStateHash).not.toBe(apex.hashes.semanticStateHash);
  });

  it("changes the execution hash for current ids, ARIA state, and readiness", () => {
    const baseObservation = registrationObservation("a");
    const base = extractStructuredPageState(baseObservation, context);
    const idChanged = extractStructuredPageState(registrationObservation("b"), context);
    const ariaChanged = extractStructuredPageState({
      ...baseObservation,
      forms: [{
        ...baseObservation.forms[0]!,
        controls: baseObservation.forms[0]!.controls.map((control, index) => index === 0 ? { ...control, validation: { codes: ["INVALID_FORMAT"], blocking: true } } : control),
      }],
    }, context);
    const readinessChanged = extractStructuredPageState({
      ...baseObservation,
      forms: [{
        ...baseObservation.forms[0]!,
        progress: { ...baseObservation.forms[0]!.progress, satisfiedRequiredControls: 2, formReadyForSubmit: true },
      }],
    }, context);

    expect(new Set([
      base.hashes.executionStateHash,
      idChanged.hashes.executionStateHash,
      ariaChanged.hashes.executionStateHash,
      readinessChanged.hashes.executionStateHash,
    ])).toHaveLength(4);
  });

  it("redacts secret-like accessible names, bounds them by code point, and never copies relevant text", () => {
    const rawRelevantText = "Private page copy for alice@example.test with bearer eyJhbGciOiJIUzI1NiJ9.payload.signature";
    const rawLabel = `Contact alice@example.test at https://private.example/path token=sk_test_1234567890 code 839201 ${"🧪".repeat(120)}`;
    const observation = registrationObservation();
    observation.forms[0]!.controls[0] = { ...observation.forms[0]!.controls[0]!, label: rawLabel };
    observation.relevantText = [rawRelevantText];

    const state = extractStructuredPageState(observation, context);
    const name = state.controls.find((control) => control.semanticRole === "EMAIL")!.accessibleName!;
    const serialized = JSON.stringify(state);

    expect([...name]).toHaveLength(96);
    expect(name).not.toContain("alice@example.test");
    expect(name).not.toContain("https://private.example/path");
    expect(name).not.toContain("sk_test_1234567890");
    expect(name).not.toContain("839201");
    expect(serialized).not.toContain(rawRelevantText);
    expect(serialized).not.toContain("eyJhbGciOiJIUzI1NiJ9");
  });

  it("uses family fingerprints only for stable discriminating placement or registration commit evidence", () => {
    const missing = registrationObservation();
    missing.forms = [];
    missing.activeBusinessForm = null;
    const generic = registrationObservation();
    generic.forms[0] = { ...generic.forms[0]!, registrationCommit: undefined };

    const registrationA = extractStructuredPageState(registrationObservation("a"), context).hashes.familyFingerprint;
    const registrationBObservation = registrationObservation("rerendered", "https://another.test/register?nonce=other#fragment");
    registrationBObservation.domain = "another.test";
    const registrationB = extractStructuredPageState(registrationBObservation, { ...context, observationId: "observation-other", siteId: "site-other" }).hashes.familyFingerprint;
    const placementStateA = extractStructuredPageState(placementObservation("a"), context);
    const placementA = placementStateA.hashes.familyFingerprint;
    const placementB = extractStructuredPageState(placementObservation("rerendered", "another.test"), { ...context, observationId: "observation-placement", siteId: "site-placement" }).hashes.familyFingerprint;

    expect(extractStructuredPageState(missing, context).hashes.familyFingerprint).toBeNull();
    expect(extractStructuredPageState(generic, context).hashes.familyFingerprint).toBeNull();
    expect(registrationA).not.toBeNull();
    expect(registrationB).toBe(registrationA);
    expect(placementStateA.surfaces[0]!.commit.kind).toBe("DECLARATIVE_BUTTON");
    expect(placementA).not.toBeNull();
    expect(placementB).toBe(placementA);
  });

  it("emits only bounded current actions with catalogued current evidence refs", () => {
    const observation = registrationObservation();
    observation.businessStage = "OBSERVING";
    observation.pageType = "UNKNOWN";
    observation.forms = [];
    observation.activeBusinessForm = null;
    observation.actions = Array.from({ length: 40 }, (_, index): AgentControl => ({
      id: `current-action-${index}`,
      kind: "button",
      type: "button",
      label: `Current action ${index}`,
      semanticRole: "UNKNOWN",
      capabilities: capabilities({ click: true }),
      completion: "PRESENT",
    }));
    observation.links = [
      { id: "external", label: "External", url: "https://evil.test/escape?token=raw-secret" },
      ...Array.from({ length: 80 }, (_, index) => ({ id: `link-${index}`, label: `Profile ${index}`, url: `https://www.example.test/profile/${index}?token=raw-secret#fragment` })),
    ];
    observation.relevantText = Array.from({ length: 400 }, (_, index) => `raw relevant page text ${index}`);

    const state = extractStructuredPageState(observation, context);
    const evidenceRefs = new Set(state.evidence.map((item) => item.ref));
    const currentControlIds = new Set(observation.actions.map((control) => control.id));

    expect(state.actions).toHaveLength(64);
    expect(state.evidence.length).toBeLessThanOrEqual(256);
    expect(new Set(state.actions.map((action) => action.actionId)).size).toBe(state.actions.length);
    expect(state.actions.every((action) => action.evidenceRefs.length > 0 && action.evidenceRefs.every((ref) => evidenceRefs.has(ref)))).toBe(true);
    expect(state.actions.filter((action) => action.tool !== "NAVIGATE").every((action) => action.controlId !== null && currentControlIds.has(action.controlId))).toBe(true);
    expect(state.actions.filter((action) => action.tool === "NAVIGATE").every((action) => action.controlId === null && action.navigationRef !== null && evidenceRefs.has(action.navigationRef) && action.navigation?.sameOrigin)).toBe(true);
    expect(JSON.stringify(state)).not.toContain("evil.test");
    expect(JSON.stringify(state)).not.toContain("raw relevant page text");
  });

  it("never treats another port or www/apex alias as the current origin", () => {
    expect(() => extractStructuredPageState(registrationObservation("a", "https://example.test:8443/register"), context))
      .toThrow("STRUCTURED_PAGE_STATE_UNSAFE_CURRENT_URL");
    const observation = registrationObservation();
    observation.businessStage = "OBSERVING";
    observation.pageType = "UNKNOWN";
    observation.forms = [];
    observation.activeBusinessForm = null;
    observation.links = [
      { id: "same", label: "Same origin", url: "https://www.example.test/account" },
      { id: "port", label: "Other port", url: "https://www.example.test:8443/account" },
      { id: "apex", label: "Apex alias", url: "https://example.test/account" },
    ];

    const state = extractStructuredPageState(observation, context);
    expect(state.actions.filter((action) => action.tool === "NAVIGATE")).toHaveLength(1);
    expect(state.actions.find((action) => action.tool === "NAVIGATE")?.navigation?.path).toBe("/account");

    const placement = placementObservation();
    const save = placement.forms[0]!.controls[2]!;
    placement.forms[0]!.controls[2] = {
      ...save,
      type: "button",
      declarativeCommit: { ...save.declarativeCommit!, actionPath: "https://example.test:8443/settings/profile" },
    };
    expect(extractStructuredPageState(placement, context).surfaces[0]!.commit.kind).not.toBe("DECLARATIVE_BUTTON");
  });

  it("classifies a same-origin /u/:identity navigation as a public profile", () => {
    const observation = registrationObservation();
    observation.businessStage = "OBSERVING";
    observation.pageType = "UNKNOWN";
    observation.forms = [];
    observation.activeBusinessForm = null;
    observation.links = [{ id: "public-profile", label: "View profile", url: "https://www.example.test/u/member" }];

    const state = extractStructuredPageState(observation, context);
    expect(state.actions.find((action) => action.tool === "NAVIGATE")?.navigation).toMatchObject({
      path: "/u/member",
      pathClass: "PUBLIC_PROFILE",
    });
  });

  it("keeps only current typed validation and blocker evidence", () => {
    const observation = registrationObservation();
    const email = observation.forms[0]!.controls[0]!;
    observation.forms[0]!.controls[0] = { ...email, validation: { codes: ["INVALID_FORMAT", "INVALID_FORMAT"], blocking: true } };
    observation.forms[0]!.blockers = ["CAPTCHA"];
    observation.pageBlockers = ["MFA"];
    observation.captcha = { state: "PRESENT", evidence: ["captcha-widget-current"], formIds: [observation.forms[0]!.id], pageGlobal: true };
    observation.validationFacts = [{ domain: "other.test", formIdentity: "stale-form", evidenceRunId: "stale-run", observedAt: context.capturedAt, role: "EMAIL", code: "ALREADY_TAKEN", active: true, controlId: email.id }];

    const state = extractStructuredPageState(observation, context);
    const emailState = state.controls.find((control) => control.controlId === email.id)!;
    const evidenceRefs = new Set(state.evidence.map((item) => item.ref));

    expect(emailState.validation.map((validation) => validation.code)).toEqual(["INVALID_FORMAT"]);
    expect(emailState.validation.every((validation) => evidenceRefs.has(validation.evidenceRef))).toBe(true);
    expect(state.blockers.map((blocker) => `${blocker.scope}:${blocker.code}`)).toEqual(expect.arrayContaining(["PAGE:CAPTCHA", "PAGE:MFA", "SURFACE:CAPTCHA"]));
    expect(state.blockers.every((blocker) => blocker.evidenceRefs.length > 0 && blocker.evidenceRefs.every((ref) => evidenceRefs.has(ref)))).toBe(true);
    expect(JSON.stringify(state)).not.toContain("stale-run");
  });
});
