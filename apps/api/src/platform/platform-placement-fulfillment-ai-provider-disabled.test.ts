import { describe, expect, it, vi } from "vitest";
import { computeStructuredPageStateHashes, toSafeAccessibleName, type StructuredPageState } from "@veriflow/shared";
import type { PlatformModelRequestContext } from "./platform-model-port";
import { PlatformFulfillmentPlanningService } from "./platform-fulfillment-planning.service";
import { ExecutionPlanner } from "./platform-placement-fulfillment";
import { compileVNextSemanticAdapter } from "./platform-vnext-semantic-adapter";

// Served oracle (served platform-placement-fulfillment.test.ts, "stops cleanly when a STAGED candidate's GOAL planning
// needs the model and the provider is disabled"), ported verbatim; its fixture helpers below are byte-identical copies
// of the helpers in platform-placement-fulfillment.test.ts (that file is not edited here). The two cases after it pin
// the scope of the mapping: only that exact plain Error becomes the POLICY stop, and the provider-free path is unchanged.
describe("PlatformFulfillmentPlanningService: disabled AI provider", () => {
  // Canary 2026-09-27 (541ea63, socialb.example): a STAGED candidate skips replay for GOAL planning, so an ambiguous
  // start page falls through to the model. With AI_PROVIDER_ENABLED=false the provider's preflight throws a plain
  // Error("AI_PROVIDER_DISABLED"). The planning service did not map it and rethrew, so the worker's /plan call failed
  // with a 5xx, nothing recorded a planning stop, the work claim expired twice and the attempt ended as
  // fulfillment-work-recovery-exhausted (TERMINAL/INTERNAL_ERROR) instead of a clean, attributable stop.
  it("stops cleanly when a STAGED candidate's GOAL planning needs the model and the provider is disabled", async () => {
    const login = loginState();
    const placement = placementState();
    const planner = new ExecutionPlanner();
    const compiled = compileVNextSemanticAdapter({
      domain: "example.test",
      candidateRef: "adapter-candidate:staged",
      publicEvidenceId: "public-evidence:not-yet-routable",
      plans: await Promise.all([
        planner.plan({ state: login, planType: "LOGIN", modelContext: null }).then((planned) => ({ sourceState: login, planned })),
        planner.plan({ state: placement, planType: "PLACEMENT", modelContext: null }).then((planned) => ({ sourceState: placement, planned })),
      ]),
    });
    const staged = {
      exactDomain: compiled.exactDomain,
      candidateRef: "vnext-candidate-draft:staged",
      candidateHash: `sha256:${"b".repeat(64)}`,
      planningMode: "STAGED",
      accountRoute: "ACCOUNT_REQUIRED",
      entrypoints: compiled.entrypoints,
      routes: compiled.routes,
    } as const;
    const ambiguousStart = landingState([
      ["editor-one", "/editor/one", "Create one"],
      ["editor-two", "/editor/two", "Create two"],
    ]);
    // Exactly what PlatformAgentStructuredOutputProvider.preflight() throws when AI_PROVIDER_ENABLED is false.
    const disabled = { generate: vi.fn(async () => { throw new Error("AI_PROVIDER_DISABLED"); }) };

    await expect(new ExecutionPlanner(disabled).plan({
      state: ambiguousStart, planType: "GOAL", candidateReplayContract: staged, modelContext: modelContext(),
    })).rejects.toThrow("AI_PROVIDER_DISABLED");
    expect(disabled.generate).toHaveBeenCalledTimes(1);

    await expect(new PlatformFulfillmentPlanningService(disabled).plan({
      state: ambiguousStart, planType: "GOAL", candidateReplayContract: staged,
      runId: "run-staged-goal", workRef: "work-staged-goal", fulfillmentRef: "fulfillment-staged-goal", cohortId: "cohort-staged",
      policyVersion: "placement-fulfillment-policy/v1", intentBudgetUsd: .26, cohortBudgetUsd: .26, ordinal: 1,
    })).resolves.toEqual({
      state: "STOPPED", disposition: "POLICY", next: "NEW_INTENT", diagnosticRef: "ai-provider-disabled",
    });
  });

  it("still rethrows any other plain provider Error, and a message that only contains the code", async () => {
    const ambiguousStart = landingState([
      ["editor-one", "/editor/one", "Create one"],
      ["editor-two", "/editor/two", "Create two"],
    ]);
    for (const message of ["OTHER", "AI_PROVIDER_DISABLED_LATER", "upstream: AI_PROVIDER_DISABLED"]) {
      const failing = { generate: vi.fn(async () => { throw new Error(message); }) };
      await expect(new PlatformFulfillmentPlanningService(failing).plan({
        state: ambiguousStart, planType: "GOAL",
        runId: "run-other", workRef: "work-other", fulfillmentRef: "fulfillment-other", cohortId: "cohort-other",
        policyVersion: "placement-fulfillment-policy/v1", intentBudgetUsd: .26, cohortBudgetUsd: .26, ordinal: 1,
      })).rejects.toThrow(message);
      expect(failing.generate).toHaveBeenCalledTimes(1);
    }
  });

  it("leaves the provider-free path unchanged: a disabled provider is never called and the account-proof stop is kept", async () => {
    const ambiguousStart = landingState([
      ["editor-one", "/editor/one", "Create one"],
      ["editor-two", "/editor/two", "Create two"],
    ]);
    const disabled = { generate: vi.fn(async () => { throw new Error("AI_PROVIDER_DISABLED"); }) };
    await expect(new PlatformFulfillmentPlanningService(disabled).plan({
      state: ambiguousStart, planType: "GOAL", modelPlanningAllowed: false,
      runId: "run-proof", workRef: "work-proof", fulfillmentRef: "fulfillment-proof", cohortId: "cohort-proof",
      policyVersion: "placement-fulfillment-policy/v1", intentBudgetUsd: .26, cohortBudgetUsd: .26, ordinal: 1,
    })).resolves.toEqual({
      state: "STOPPED", disposition: "UNSUPPORTED", next: "OPERATOR", diagnosticRef: "account-proof-provider-free-planning-ambiguous",
    });
    expect(disabled.generate).not.toHaveBeenCalled();
  });
});

function pageState(stage: StructuredPageState["stage"], kind: StructuredPageState["page"]["kind"]): StructuredPageState {
  const evidenceRef = `ev:${"e".repeat(64)}` as const;
  const body: Omit<StructuredPageState, "hashes"> = {
    schemaVersion: "structured-page-state/v1",
    observationId: `observation-${stage.toLowerCase()}`,
    capturedAt: "2026-08-17T12:00:00.000Z",
    site: { siteId: "site-1", canonicalHost: "example.test", location: { scheme: "https", origin: "https://example.test", path: "/register", pathClass: "REGISTER", queryKeys: [] } },
    stage,
    page: { kind, frameworkHints: ["owned-fixture"], dialogs: [] },
    session: { contextGeneration: 1, mode: "ANONYMOUS", credentialPath: "NONE", auth: "UNPROVEN", emailVerification: "NOT_REQUIRED" },
    surfaces: [], controls: [], actions: [], blockers: [],
    progress: { businessCheckpoint: "REGISTRATION_PREFILL_READY", completedSemanticActions: [], failedTransitionIds: [], materialTransition: true, registrationSubmitOutcome: "NOT_ATTEMPTED", placementPersistence: "NOT_STARTED" },
    evidence: [{ ref: evidenceRef, class: "DOM", digest: `sha256:${"d".repeat(64)}` }],
  };
  return { ...body, hashes: computeStructuredPageStateHashes(body, null) };
}

function loginState(): StructuredPageState {
  const base = pageState("LOGGING_IN", "LOGIN");
  const evidenceRef = base.evidence[0]!.ref;
  const surfaceId = "login-form";
  const controls: StructuredPageState["controls"] = [control("login-email", "EMAIL"), control("login-password", "PASSWORD"), control("login-submit", "UNKNOWN", "BUTTON", ["CLICK"])];
  const actions: StructuredPageState["actions"] = [
    action("fill-login-email", "FILL", "login-email", "EMAIL", "NON_MUTATING_CONTROL"),
    action("fill-login-password", "FILL", "login-password", "PASSWORD", "NON_MUTATING_CONTROL"),
    action("submit-login", "CLICK", "login-submit", null, "LOGIN_SUBMIT"),
  ];
  const body: Omit<StructuredPageState, "hashes"> = {
    ...base,
    site: { ...base.site, location: { ...base.site.location, path: "/login", pathClass: "LOGIN" } },
    surfaces: [{ surfaceId, role: "LOGIN", formFingerprint: `sha256:${"b".repeat(64)}`, method: "POST", actionPath: "/login", active: true, blockers: [], readiness: { required: 2, satisfied: 0, blocking: 0, commitAvailable: true }, commit: { kind: "NATIVE_FORM", method: "POST", sameOrigin: true, current: true, evidenceRefs: [evidenceRef] } }],
    controls: controls.map((value) => ({ ...value, surfaceId })), actions: actions.map((value) => ({ ...value, evidenceRefs: [evidenceRef] })),
  };
  return { ...body, hashes: computeStructuredPageStateHashes(body, null) };
}

function placementState(): StructuredPageState {
  const base = pageState("PLACING", "PROFILE");
  const evidenceRef = base.evidence[0]!.ref;
  const surfaceId = "placement-form";
  const controls: StructuredPageState["controls"] = [control("website", "WEBSITE"), control("placement-submit", "UNKNOWN", "BUTTON", ["CLICK"])];
  const actions: StructuredPageState["actions"] = [action("fill-website", "FILL", "website", "WEBSITE", "NON_MUTATING_CONTROL"), action("save-placement", "CLICK", "placement-submit", null, "PLACEMENT_WRITE")];
  const body: Omit<StructuredPageState, "hashes"> = {
    ...base,
    site: { ...base.site, location: { ...base.site.location, path: "/profile", pathClass: "PROFILE" } },
    surfaces: [{ surfaceId, role: "PLACEMENT", formFingerprint: `sha256:${"f".repeat(64)}`, method: "POST", actionPath: "/profile", active: true, blockers: [], readiness: { required: 1, satisfied: 0, blocking: 0, commitAvailable: true }, commit: { kind: "NATIVE_FORM", method: "POST", sameOrigin: true, current: true, evidenceRefs: [evidenceRef] } }],
    controls: controls.map((value) => ({ ...value, surfaceId })), actions: actions.map((value) => ({ ...value, evidenceRefs: [evidenceRef] })),
  };
  return { ...body, hashes: computeStructuredPageStateHashes(body, null) };
}

function landingState(routes: Array<readonly [string, string, string]>): StructuredPageState {
  const base = pageState("OBSERVING", "UNKNOWN");
  const evidenceRef = base.evidence[0]!.ref;
  const body: Omit<StructuredPageState, "hashes"> = {
    ...base,
    site: { ...base.site, location: { ...base.site.location, path: "/", pathClass: "ROOT" } },
    progress: { ...base.progress, businessCheckpoint: "OBSERVING", materialTransition: false },
    actions: routes.map(([actionId, path, label]) => ({
      actionId,
      tool: "NAVIGATE",
      controlId: null,
      navigationRef: evidenceRef,
      navigation: {
        semanticLabel: toSafeAccessibleName(label)!,
        path,
        pathClass: path.startsWith("/signup") ? "REGISTER" : path.startsWith("/login") ? "LOGIN" : "OTHER_SAME_ORIGIN",
        sameOrigin: true,
      },
      valueRef: null,
      semanticFamily: "NAVIGATION:REGISTER",
      derivedIntent: "NAVIGATION",
      evidenceRefs: [evidenceRef],
    })),
  };
  return { ...body, hashes: computeStructuredPageStateHashes(body, null) };
}

function modelContext(): PlatformModelRequestContext {
  return {
    runId: "run-1", intentRef: "fulfillment-1", operation: "AI_PLAN", ordinal: 1,
    policyVersion: "placement-fulfillment-policy/v1", idempotencyKey: "plan-1",
    budgetLimitUsd: 1.15, budgetScopeRef: "cohort-1", budgetScopeLimitUsd: 1,
    requestAuthorizationCeilingUsd: 0.26, schemaRepairAttempt: 0,
  };
}

function control(
  controlId: string,
  semanticRole: StructuredPageState["controls"][number]["semanticRole"],
  kind: StructuredPageState["controls"][number]["kind"] = "INPUT",
  capabilities: StructuredPageState["controls"][number]["capabilities"] = ["FILL"],
): StructuredPageState["controls"][number] {
  return {
    controlId, surfaceId: null, kind, ariaRole: kind === "BUTTON" ? "button" : "textbox", accessibleName: null,
    ariaState: { checked: null, expanded: null, pressed: null, selected: null, invalid: null, readonly: false },
    semanticRole, labelHash: `sha256:${"c".repeat(64)}`, required: kind !== "BUTTON", disabled: false,
    completion: kind === "BUTTON" ? "UNKNOWN" : "EMPTY", capabilities, validation: [],
  };
}

function action(
  actionId: string,
  tool: StructuredPageState["actions"][number]["tool"],
  controlId: string,
  valueRef: StructuredPageState["actions"][number]["valueRef"],
  derivedIntent: StructuredPageState["actions"][number]["derivedIntent"],
): StructuredPageState["actions"][number] {
  return { actionId, tool, controlId, navigationRef: null, navigation: null, valueRef, semanticFamily: actionId, derivedIntent, evidenceRefs: [] };
}
