import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { computeStructuredPageStateHashes, toSafeAccessibleName, type StructuredPageState } from "@veriflow/shared";
import {
  compileVNextSemanticAdapter,
  parseVNextSemanticAdapter,
  planVNextCandidateSemanticReplay,
  planVNextSemanticReplay,
  type VNextCandidateSemanticRouteContract,
  type VNextSemanticAction,
} from "./platform-vnext-semantic-adapter";

const DOMAIN = "fixture.example";
const EVIDENCE = { ref: `ev:${"e".repeat(64)}` as const, class: "DOM" as const, digest: `sha256:${"b".repeat(64)}` as const };
const hashOf = (text: string): `sha256:${string}` => `sha256:${createHash("sha256").update(text).digest("hex")}`;

function makeControl(
  controlId: string,
  surfaceId: string,
  semanticRole: StructuredPageState["controls"][number]["semanticRole"],
  kind: StructuredPageState["controls"][number]["kind"],
  capabilities: StructuredPageState["controls"][number]["capabilities"],
  extra: Partial<StructuredPageState["controls"][number]> = {},
): StructuredPageState["controls"][number] {
  return {
    controlId,
    surfaceId,
    kind,
    ariaRole: kind === "BUTTON" ? "button" : kind === "CHECKBOX" ? "checkbox" : "textbox",
    accessibleName: toSafeAccessibleName(controlId),
    ariaState: { checked: kind === "CHECKBOX" ? false : null, expanded: null, pressed: null, selected: null, invalid: null, readonly: false },
    semanticRole,
    labelHash: hashOf(controlId),
    required: kind !== "BUTTON",
    disabled: false,
    completion: kind === "BUTTON" ? "UNKNOWN" : kind === "CHECKBOX" ? "UNCHECKED" : "EMPTY",
    capabilities,
    validation: [],
    ...extra,
  } as StructuredPageState["controls"][number];
}

function registrationState(): StructuredPageState {
  const base: Omit<StructuredPageState, "hashes"> = {
    schemaVersion: "structured-page-state/v1",
    observationId: "semantic-07-registration",
    capturedAt: "2026-09-28T12:00:00.000Z",
    stage: "REGISTERING",
    site: { siteId: "site-1", canonicalHost: DOMAIN, location: { scheme: "https", origin: `https://${DOMAIN}`, path: "/register", pathClass: "REGISTER", queryKeys: [] } },
    page: { kind: "REGISTRATION", frameworkHints: [], dialogs: [] },
    session: { contextGeneration: 1, mode: "ANONYMOUS", credentialPath: "NONE", auth: "UNPROVEN", emailVerification: "NOT_REQUIRED" },
    surfaces: [{
      surfaceId: "register-form",
      role: "REGISTRATION",
      formFingerprint: `sha256:${"c".repeat(64)}`,
      method: "POST",
      actionPath: "/register",
      active: true,
      blockers: [],
      readiness: { required: 2, satisfied: 0, blocking: 0, commitAvailable: true },
      commit: { kind: "NATIVE_FORM", method: "POST", sameOrigin: true, current: true, evidenceRefs: [EVIDENCE.ref] },
    }],
    controls: [
      makeControl("email", "register-form", "EMAIL", "INPUT", ["FILL"]),
      makeControl("password", "register-form", "PASSWORD", "INPUT", ["FILL"]),
      makeControl("submit", "register-form", "UNKNOWN", "BUTTON", ["CLICK"], { accessibleName: toSafeAccessibleName("Create account") }),
    ],
    actions: [
      { actionId: "fill-email", tool: "FILL", controlId: "email", navigationRef: null, navigation: null, valueRef: "EMAIL", semanticFamily: "FIELD:EMAIL", derivedIntent: "NON_MUTATING_CONTROL", evidenceRefs: [EVIDENCE.ref] },
      { actionId: "fill-password", tool: "FILL", controlId: "password", navigationRef: null, navigation: null, valueRef: "PASSWORD", semanticFamily: "FIELD:PASSWORD", derivedIntent: "NON_MUTATING_CONTROL", evidenceRefs: [EVIDENCE.ref] },
      { actionId: "submit-register", tool: "CLICK", controlId: "submit", navigationRef: null, navigation: null, valueRef: null, semanticFamily: `CLICK:BUTTON:${hashOf("submit")}`, derivedIntent: "REGISTRATION_SUBMIT", evidenceRefs: [EVIDENCE.ref] },
    ],
    blockers: [],
    progress: { businessCheckpoint: "REGISTRATION_READY", completedSemanticActions: [], failedTransitionIds: [], materialTransition: false, registrationSubmitOutcome: "NOT_ATTEMPTED", placementPersistence: "NOT_STARTED" },
    evidence: [EVIDENCE],
  };
  return { ...base, hashes: computeStructuredPageStateHashes(base, null) };
}

function pendingSubmitRegistrationState(): StructuredPageState {
  const full = registrationState();
  const { hashes: _hashes, ...body } = full;
  const pendingBody: Omit<StructuredPageState, "hashes"> = {
    ...body,
    observationId: "semantic-07-registration-pending",
    surfaces: body.surfaces.map((surface) => ({ ...surface, readiness: { ...surface.readiness, commitAvailable: false } })),
    controls: body.controls.map((control) => control.controlId === "submit" ? { ...control, disabled: true, capabilities: [] } : control),
    actions: body.actions.filter((action) => action.derivedIntent !== "REGISTRATION_SUBMIT"),
  };
  return { ...pendingBody, hashes: computeStructuredPageStateHashes(pendingBody, null) };
}

function loginState(): StructuredPageState {
  const base: Omit<StructuredPageState, "hashes"> = {
    schemaVersion: "structured-page-state/v1",
    observationId: "semantic-07-login",
    capturedAt: "2026-09-28T12:00:00.000Z",
    stage: "LOGGING_IN",
    site: { siteId: "site-1", canonicalHost: DOMAIN, location: { scheme: "https", origin: `https://${DOMAIN}`, path: "/login", pathClass: "LOGIN", queryKeys: [] } },
    page: { kind: "LOGIN", frameworkHints: [], dialogs: [] },
    session: { contextGeneration: 2, mode: "CREDENTIAL_BOUND", credentialPath: "FRESH", auth: "UNPROVEN", emailVerification: "NOT_REQUIRED" },
    surfaces: [{
      surfaceId: "login-form",
      role: "LOGIN",
      formFingerprint: `sha256:${"d".repeat(64)}`,
      method: "POST",
      actionPath: "/login",
      active: true,
      blockers: [],
      readiness: { required: 2, satisfied: 2, blocking: 0, commitAvailable: true },
      commit: { kind: "NATIVE_FORM", method: "POST", sameOrigin: true, current: true, evidenceRefs: [EVIDENCE.ref] },
    }],
    controls: [
      makeControl("login-email", "login-form", "EMAIL", "INPUT", ["FILL"], { completion: "SATISFIED" }),
      makeControl("login-password", "login-form", "PASSWORD", "INPUT", ["FILL"], { completion: "SATISFIED" }),
      makeControl("login-submit", "login-form", "UNKNOWN", "BUTTON", ["CLICK"]),
    ],
    actions: [
      { actionId: "fill-login-email", tool: "FILL", controlId: "login-email", navigationRef: null, navigation: null, valueRef: "EMAIL", semanticFamily: "FIELD:EMAIL", derivedIntent: "NON_MUTATING_CONTROL", evidenceRefs: [EVIDENCE.ref] },
      { actionId: "fill-login-password", tool: "FILL", controlId: "login-password", navigationRef: null, navigation: null, valueRef: "PASSWORD", semanticFamily: "FIELD:PASSWORD", derivedIntent: "NON_MUTATING_CONTROL", evidenceRefs: [EVIDENCE.ref] },
      { actionId: "submit-login", tool: "CLICK", controlId: "login-submit", navigationRef: null, navigation: null, valueRef: null, semanticFamily: "COMMIT:LOGIN", derivedIntent: "LOGIN_SUBMIT", evidenceRefs: [EVIDENCE.ref] },
    ],
    blockers: [],
    progress: { businessCheckpoint: "LOGIN_READY", completedSemanticActions: [], failedTransitionIds: [], materialTransition: false, registrationSubmitOutcome: "NOT_ATTEMPTED", placementPersistence: "NOT_STARTED" },
    evidence: [EVIDENCE],
  };
  return { ...base, hashes: computeStructuredPageStateHashes(base, null) };
}

function placementState(): StructuredPageState {
  const base: Omit<StructuredPageState, "hashes"> = {
    schemaVersion: "structured-page-state/v1",
    observationId: "semantic-07-placement",
    capturedAt: "2026-09-28T12:00:00.000Z",
    stage: "PLACING",
    site: { siteId: "site-1", canonicalHost: DOMAIN, location: { scheme: "https", origin: `https://${DOMAIN}`, path: "/profile", pathClass: "PROFILE", queryKeys: [] } },
    page: { kind: "PROFILE", frameworkHints: [], dialogs: [] },
    session: { contextGeneration: 3, mode: "CREDENTIAL_BOUND", credentialPath: "FRESH", auth: "CLEAN_LOGIN_VERIFIED", emailVerification: "NOT_REQUIRED" },
    surfaces: [{
      surfaceId: "placement-form",
      role: "PLACEMENT",
      formFingerprint: `sha256:${"a".repeat(64)}`,
      method: "POST",
      actionPath: "/profile",
      active: true,
      blockers: [],
      readiness: { required: 1, satisfied: 1, blocking: 0, commitAvailable: true },
      commit: { kind: "NATIVE_FORM", method: "POST", sameOrigin: true, current: true, evidenceRefs: [EVIDENCE.ref] },
    }],
    controls: [
      makeControl("bio", "placement-form", "PLACEMENT_CONTENT", "INPUT", ["FILL"], { completion: "SATISFIED" }),
      makeControl("save", "placement-form", "UNKNOWN", "BUTTON", ["CLICK"]),
    ],
    actions: [
      { actionId: "fill-bio", tool: "FILL", controlId: "bio", navigationRef: null, navigation: null, valueRef: "PLACEMENT_CONTENT", semanticFamily: "FIELD:PLACEMENT_CONTENT", derivedIntent: "NON_MUTATING_CONTROL", evidenceRefs: [EVIDENCE.ref] },
      { actionId: "save-bio", tool: "CLICK", controlId: "save", navigationRef: null, navigation: null, valueRef: null, semanticFamily: "COMMIT:PLACEMENT", derivedIntent: "PLACEMENT_WRITE", evidenceRefs: [EVIDENCE.ref] },
    ],
    blockers: [],
    progress: { businessCheckpoint: "PLACEMENT_READY", completedSemanticActions: [], failedTransitionIds: [], materialTransition: false, registrationSubmitOutcome: "NOT_ATTEMPTED", placementPersistence: "NOT_STARTED" },
    evidence: [EVIDENCE],
  };
  return { ...base, hashes: computeStructuredPageStateHashes(base, null) };
}

describe("Family 07 semantic adapter: pending fill stage compilation, named CHECK resolution, and D-a drift abstention", () => {
  it("accepts a pending fill stage in compileVNextSemanticAdapter only beside a strict full registration plan", () => {
    const full = registrationState();
    const pending = pendingSubmitRegistrationState();
    const login = loginState();
    const placement = placementState();
    const route = full.actions.map(({ tool, derivedIntent, valueRef, semanticFamily }) => ({ tool, derivedIntent, valueRef, semanticFamily }));
    const loginRoute = login.actions.map(({ tool, derivedIntent, valueRef, semanticFamily }) => ({ tool, derivedIntent, valueRef, semanticFamily }));
    const placementRoute = placement.actions.map(({ tool, derivedIntent, valueRef, semanticFamily }) => ({ tool, derivedIntent, valueRef, semanticFamily }));
    const staged: VNextCandidateSemanticRouteContract = {
      exactDomain: DOMAIN,
      candidateRef: "vnext-candidate-draft:compile",
      candidateHash: `sha256:${"e".repeat(64)}`,
      planningMode: "STAGED",
      accountRoute: "ACCOUNT_REQUIRED",
      entrypoints: { register: `https://${DOMAIN}/register`, login: `https://${DOMAIN}/login`, placement: `https://${DOMAIN}/profile` },
      routes: { REGISTRATION: route, LOGIN: loginRoute, PLACEMENT: placementRoute },
    };

    const fillStage = planVNextCandidateSemanticReplay(staged, pending, "REGISTRATION");
    expect(fillStage.plan.exits).toEqual([{ from: "node-2", outcome: "REPLAN", when: ["APPLIED_PROGRESS", "APPLIED_NO_PROGRESS", "BLOCKED"] }]);
    const fullPlanned = planVNextCandidateSemanticReplay(staged, full, "REGISTRATION");
    const others = [
      { sourceState: login, planned: planVNextCandidateSemanticReplay(staged, login, "LOGIN") },
      { sourceState: placement, planned: planVNextCandidateSemanticReplay(staged, placement, "PLACEMENT") },
    ];
    const compile = (plans: Parameters<typeof compileVNextSemanticAdapter>[0]["plans"]) => compileVNextSemanticAdapter({
      domain: DOMAIN,
      candidateRef: "adapter-candidate:compile",
      publicEvidenceId: "public-evidence:compile",
      plans,
    });

    // Unpaired fill stage alone is refused (with or without seed).
    expect(() => compile([{ sourceState: pending, planned: fillStage }, ...others])).toThrow("VNEXT_ADAPTER_REGISTRATION_FILL_STAGE_UNPAIRED");
    expect(() => compileVNextSemanticAdapter({
      domain: DOMAIN,
      candidateRef: "adapter-candidate:compile",
      publicEvidenceId: "public-evidence:compile",
      plans: [{ sourceState: pending, planned: fillStage }, ...others],
      seed: { entrypoints: staged.entrypoints, routes: staged.routes },
    })).toThrow("VNEXT_ADAPTER_REGISTRATION_FILL_STAGE_UNPAIRED");

    const fullPlan = { sourceState: full, planned: fullPlanned };
    const strictRefusal = "VNEXT_ADAPTER_REGISTRATION_CAPABILITY_INVALID:REGISTRATION_SUBMIT_NOT_UNIQUE";
    const rebase = <T,>(planned: T, to: StructuredPageState): T => JSON.parse(JSON.stringify(planned)
      .replaceAll(pending.hashes.executionStateHash, to.hashes.executionStateHash)
      .replaceAll(pending.hashes.semanticStateHash, to.hashes.semanticStateHash));

    // A non-REPLAN exit is not a fill stage.
    const boundary = { ...fillStage, plan: { ...fillStage.plan, exits: [{ ...fillStage.plan.exits[0]!, outcome: "BOUNDARY_REACHED" as const }] } } as typeof fillStage;
    expect(() => compile([{ sourceState: pending, planned: boundary }, fullPlan, ...others])).toThrow(strictRefusal);

    // Forged click on the disabled submit control is refused.
    const submitAction = full.actions.find((action) => action.derivedIntent === "REGISTRATION_SUBMIT")!;
    const forgedBody: Omit<StructuredPageState, "hashes"> = { ...pending, actions: [...pending.actions, submitAction] };
    const forged = { ...forgedBody, hashes: computeStructuredPageStateHashes(forgedBody, null) };
    const withClick = { ...fillStage, plan: { ...fillStage.plan, nodes: [...fillStage.plan.nodes, { ...fillStage.plan.nodes[0]!, nodeId: "forged-click", actionId: submitAction.actionId }] } } as typeof fillStage;
    expect(() => compile([{ sourceState: forged, planned: rebase(withClick, forged) }, fullPlan, ...others])).toThrow(strictRefusal);

    // Malformed pending sources (a second enabled button, or no disabled submit button at all) are refused.
    const twoButtonsBody: Omit<StructuredPageState, "hashes"> = { ...pending, controls: [...pending.controls, { ...pending.controls.find((item) => item.controlId === "submit")!, controlId: "help", disabled: false, capabilities: ["CLICK"] }] };
    const twoButtons = { ...twoButtonsBody, hashes: computeStructuredPageStateHashes(twoButtonsBody, null) };
    expect(() => compile([{ sourceState: twoButtons, planned: rebase(fillStage, twoButtons) }, fullPlan, ...others])).toThrow(strictRefusal);

    const noPendingBody: Omit<StructuredPageState, "hashes"> = { ...pending, controls: pending.controls.filter((item) => item.controlId !== "submit") };
    const noPending = { ...noPendingBody, hashes: computeStructuredPageStateHashes(noPendingBody, null) };
    expect(() => compile([{ sourceState: noPending, planned: rebase(fillStage, noPending) }, fullPlan, ...others])).toThrow(strictRefusal);

    // Wrong operation: relabelled LOGIN or PLACEMENT is refused by plan validation.
    for (const planType of ["LOGIN", "PLACEMENT"] as const) {
      expect(() => compile([{ sourceState: pending, planned: { ...fillStage, plan: { ...fillStage.plan, planType } } as typeof fillStage }, fullPlan, ...others])).toThrow("PLAN_ACTION_NOT_RELEVANT");
    }

    // Paired with the strict post-fills plan, compiles in either order and parses idempotently.
    const filledBody: Omit<StructuredPageState, "hashes"> = {
      ...full,
      observationId: "observation-after-fills",
      surfaces: full.surfaces.map((surface) => ({ ...surface, readiness: { ...surface.readiness, satisfied: surface.readiness.required } })),
      controls: full.controls.map((item) => item.kind === "BUTTON" ? item : { ...item, completion: "SATISFIED" as const }),
    };
    const filled = { ...filledBody, hashes: computeStructuredPageStateHashes(filledBody, null) };
    const afterFills = { sourceState: filled, planned: planVNextCandidateSemanticReplay(staged, filled, "REGISTRATION") };
    const recorded = compile([{ sourceState: pending, planned: fillStage }, afterFills, ...others]);
    expect(parseVNextSemanticAdapter(recorded)).toEqual(recorded);
    expect(recorded.routes.REGISTRATION?.filter((step) => step.derivedIntent === "REGISTRATION_SUBMIT")).toHaveLength(1);
    expect(compile([afterFills, { sourceState: pending, planned: fillStage }, ...others]).routes.REGISTRATION).toEqual(recorded.routes.REGISTRATION);

    // KNOWN adapter replay also plans the pending fill stage with REPLAN exit, then the submit stage.
    const knownFill = planVNextSemanticReplay(recorded, pending, "REGISTRATION");
    expect(knownFill.plan.exits).toEqual([{ from: "node-2", outcome: "REPLAN", when: ["APPLIED_PROGRESS", "APPLIED_NO_PROGRESS", "BLOCKED"] }]);
    expect(knownFill.plan.nodes.map((node) => node.kind === "BROWSER_ACTION" ? node.actionId : null)).toEqual(["fill-email", "fill-password"]);
    const knownSubmit = planVNextSemanticReplay(recorded, filled, "REGISTRATION");
    expect(knownSubmit.plan.nodes.map((node) => node.kind === "BROWSER_ACTION" ? node.actionId : null)).toContain("submit-register");
  });

  it("D-a: hash-named CHECK steps abstain on drift on both candidate and KNOWN adapter replay (no remaining checkbox ever stands in)", () => {
    const base = registrationState();
    const surfaceId = base.surfaces[0]!.surfaceId;
    const withChecks = (count: number, checked = false): StructuredPageState => {
      const { hashes: _hashes, ...body } = base;
      const controls = [...body.controls];
      const actions = [...body.actions];
      for (let index = 1; index <= count; index += 1) {
        const controlId = `consent-${index}`;
        const labelHash = hashOf(`current-label-${index}`);
        controls.push(makeControl(controlId, surfaceId, "UNKNOWN", "CHECKBOX", checked ? [] : ["CHECK"], {
          labelHash,
          completion: checked ? "CHECKED" : "UNCHECKED",
          ariaState: { checked, expanded: null, pressed: null, selected: null, invalid: null, readonly: false },
        }));
        if (!checked) {
          actions.push({
            actionId: `check-consent-${index}`,
            tool: "CHECK",
            controlId,
            navigationRef: null,
            navigation: null,
            valueRef: null,
            semanticFamily: `CHECK:REQUIRED:${labelHash}`,
            derivedIntent: "NON_MUTATING_CONTROL",
            evidenceRefs: [EVIDENCE.ref],
          });
        }
      }
      const next: Omit<StructuredPageState, "hashes"> = { ...body, controls, actions };
      return { ...next, hashes: computeStructuredPageStateHashes(next, null) };
    };

    const driftedHash = hashOf("old-label-that-changed");
    const route: VNextSemanticAction[] = [
      ...base.actions.slice(0, 2).map(({ tool, derivedIntent, valueRef, semanticFamily }) => ({ tool, derivedIntent, valueRef, semanticFamily })),
      { tool: "CHECK", derivedIntent: "NON_MUTATING_CONTROL", valueRef: null, semanticFamily: `CHECK:REQUIRED:${driftedHash}` },
      ...base.actions.slice(2).map(({ tool, derivedIntent, valueRef, semanticFamily }) => ({ tool, derivedIntent, valueRef, semanticFamily })),
    ];
    const candidate: VNextCandidateSemanticRouteContract = {
      exactDomain: DOMAIN,
      candidateRef: "vnext-candidate-draft:drift-da",
      candidateHash: `sha256:${"f".repeat(64)}`,
      accountRoute: "ACCOUNT_REQUIRED",
      entrypoints: { register: `https://${DOMAIN}/register` },
      routes: { REGISTRATION: route },
    };

    for (const state of [withChecks(0), withChecks(1, false), withChecks(1, true), withChecks(2, false), withChecks(2, true)]) {
      expect(() => planVNextCandidateSemanticReplay(candidate, state, "REGISTRATION")).toThrow("CANDIDATE_REPLAY_NAMED_CHECK_UNMATCHED");
    }

    // Build a compiled KNOWN adapter for the same drifted route and verify ADAPTER_REPLAY_NAMED_CHECK_UNMATCHED.
    const matchingState: StructuredPageState = (() => {
      const { hashes: _hashes, ...body } = base;
      const next: Omit<StructuredPageState, "hashes"> = {
        ...body,
        controls: [...body.controls, makeControl("consent-old", surfaceId, "UNKNOWN", "CHECKBOX", ["CHECK"], { labelHash: driftedHash })],
        actions: [
          ...body.actions.slice(0, 2),
          { actionId: "check-old", tool: "CHECK", controlId: "consent-old", navigationRef: null, navigation: null, valueRef: null, semanticFamily: `CHECK:REQUIRED:${driftedHash}`, derivedIntent: "NON_MUTATING_CONTROL", evidenceRefs: [EVIDENCE.ref] },
          ...body.actions.slice(2),
        ],
      };
      return { ...next, hashes: computeStructuredPageStateHashes(next, null) };
    })();
    const login = loginState();
    const placement = placementState();
    const adapter = compileVNextSemanticAdapter({
      domain: DOMAIN,
      candidateRef: "adapter-candidate:drift-da",
      publicEvidenceId: "public-evidence:drift-da",
      plans: [
        { sourceState: matchingState, planned: planVNextCandidateSemanticReplay(candidate, matchingState, "REGISTRATION") },
        { sourceState: login, planned: planVNextCandidateSemanticReplay({ ...candidate, routes: { LOGIN: login.actions.map(({ tool, derivedIntent, valueRef, semanticFamily }) => ({ tool, derivedIntent, valueRef, semanticFamily })) } }, login, "LOGIN") },
        { sourceState: placement, planned: planVNextCandidateSemanticReplay({ ...candidate, routes: { PLACEMENT: placement.actions.map(({ tool, derivedIntent, valueRef, semanticFamily }) => ({ tool, derivedIntent, valueRef, semanticFamily })) } }, placement, "PLACEMENT") },
      ],
    });
    for (const state of [withChecks(0), withChecks(1, false), withChecks(1, true), withChecks(2, false)]) {
      expect(() => planVNextSemanticReplay(adapter, state, "REGISTRATION")).toThrow("ADAPTER_REPLAY_NAMED_CHECK_UNMATCHED");
    }

    // When the matching checkbox IS present and already CHECKED on its second pass, the step is satisfied and submit plans cleanly.
    const checkedMatching: StructuredPageState = (() => {
      const { hashes: _hashes, ...body } = base;
      const next: Omit<StructuredPageState, "hashes"> = {
        ...body,
        controls: [...body.controls, makeControl("consent-old", surfaceId, "UNKNOWN", "CHECKBOX", [], { labelHash: driftedHash, completion: "CHECKED" })],
      };
      return { ...next, hashes: computeStructuredPageStateHashes(next, null) };
    })();
    const secondPass = planVNextSemanticReplay(adapter, checkedMatching, "REGISTRATION");
    expect(secondPass.plan.nodes.map((node) => node.kind === "BROWSER_ACTION" ? node.actionId : null)).toEqual(["fill-email", "fill-password", "submit-register"]);
  });

  it("I1: worker-visible CHECK:<REQUIRED|OPTIONAL>:<h> resolves only checkbox controls on the active surface (link-only label and empty-name button collisions do not make it ambiguous; styled/bridge and two-checkbox collisions still refuse)", () => {
    const base = registrationState();
    const surfaceId = base.surfaces[0]!.surfaceId;
    const tosHash = hashOf("Terms of Service");
    const emptyHash = hashOf("");

    const makeCollisionState = (opts: {
      collisionKind: "LINK" | "EMPTY_BUTTON" | "SECOND_CHECKBOX";
      checked?: boolean;
      styled?: boolean;
    }): StructuredPageState => {
      const { hashes: _hashes, ...body } = base;
      const targetHash = opts.collisionKind === "EMPTY_BUTTON" ? emptyHash : tosHash;
      const boxName = opts.collisionKind === "EMPTY_BUTTON" ? null : toSafeAccessibleName("Terms of Service");
      const checked = Boolean(opts.checked);
      const styled = Boolean(opts.styled);
      const capabilities = checked ? [] : [styled ? "CHECK_VIA_LABEL" as const : "CHECK" as const];
      const familyPrefix = styled ? "CHECK_VIA_LABEL:REQUIRED" : opts.collisionKind === "EMPTY_BUTTON" ? "CHECK:OPTIONAL" : "CHECK:REQUIRED";
      const controls: StructuredPageState["controls"] = [
        ...body.controls,
        makeControl("terms-box", surfaceId, "UNKNOWN", "CHECKBOX", capabilities, {
          accessibleName: boxName,
          labelHash: targetHash,
          required: opts.collisionKind !== "EMPTY_BUTTON",
          completion: checked ? "CHECKED" : "UNCHECKED",
          ariaState: { checked, expanded: null, pressed: null, selected: null, invalid: null, readonly: false },
        }),
        opts.collisionKind === "LINK"
          ? makeControl("tos-link", surfaceId, "UNKNOWN", "LINK", ["CLICK"], {
            ariaRole: "link",
            accessibleName: toSafeAccessibleName("Terms of Service"),
            labelHash: tosHash,
            required: false,
            completion: "UNKNOWN",
          })
          : opts.collisionKind === "EMPTY_BUTTON"
            ? makeControl("icon-toggle", surfaceId, "UNKNOWN", "BUTTON", ["CLICK"], {
              accessibleName: null,
              labelHash: emptyHash,
              required: false,
            })
            : makeControl("terms-box-dup", surfaceId, "UNKNOWN", "CHECKBOX", ["CHECK"], {
              accessibleName: toSafeAccessibleName("Terms of Service"),
              labelHash: tosHash,
            }),
      ];
      const actions: StructuredPageState["actions"] = [
        ...body.actions.slice(0, 2),
        ...(!checked ? [{
          actionId: "check-terms-box",
          tool: "CHECK" as const,
          controlId: "terms-box",
          navigationRef: null,
          navigation: null,
          valueRef: null,
          semanticFamily: `${familyPrefix}:${targetHash}`,
          derivedIntent: "NON_MUTATING_CONTROL" as const,
          evidenceRefs: [EVIDENCE.ref],
        }] : []),
        ...(opts.collisionKind === "SECOND_CHECKBOX" ? [{
          actionId: "check-terms-box-dup",
          tool: "CHECK" as const,
          controlId: "terms-box-dup",
          navigationRef: null,
          navigation: null,
          valueRef: null,
          semanticFamily: `CHECK:REQUIRED:${tosHash}`,
          derivedIntent: "NON_MUTATING_CONTROL" as const,
          evidenceRefs: [EVIDENCE.ref],
        }] : []),
        ...body.actions.slice(2),
      ];
      const next: Omit<StructuredPageState, "hashes"> = { ...body, controls, actions };
      return { ...next, hashes: computeStructuredPageStateHashes(next, null) };
    };

    const makeCandidate = (checkStep: VNextSemanticAction): VNextCandidateSemanticRouteContract => ({
      exactDomain: DOMAIN,
      candidateRef: "vnext-candidate-draft:i1-collision",
      candidateHash: `sha256:${"a".repeat(64)}`,
      accountRoute: "ACCOUNT_REQUIRED",
      entrypoints: { register: `https://${DOMAIN}/register` },
      routes: {
        REGISTRATION: [
          ...base.actions.slice(0, 2).map(({ tool, derivedIntent, valueRef, semanticFamily }) => ({ tool, derivedIntent, valueRef, semanticFamily })),
          checkStep,
          ...base.actions.slice(2).map(({ tool, derivedIntent, valueRef, semanticFamily }) => ({ tool, derivedIntent, valueRef, semanticFamily })),
        ],
      },
    });

    // 1. Link-only label collision on worker-visible CHECK:REQUIRED:<h>: unchecked selects the checkbox; checked is SATISFIED; KNOWN adapter replay matches too.
    const visibleTosStep: VNextSemanticAction = { tool: "CHECK", derivedIntent: "NON_MUTATING_CONTROL", valueRef: null, semanticFamily: `CHECK:REQUIRED:${tosHash}` };
    const linkUnchecked = makeCollisionState({ collisionKind: "LINK", checked: false });
    const linkChecked = makeCollisionState({ collisionKind: "LINK", checked: true });
    const linkPlanned = planVNextCandidateSemanticReplay(makeCandidate(visibleTosStep), linkUnchecked, "REGISTRATION");
    expect(linkPlanned.plan.nodes.map((node) => node.kind === "BROWSER_ACTION" ? node.actionId : null))
      .toEqual(["fill-email", "fill-password", "check-terms-box", "submit-register"]);
    const linkSatisfied = planVNextCandidateSemanticReplay(makeCandidate(visibleTosStep), linkChecked, "REGISTRATION");
    expect(linkSatisfied.plan.nodes.map((node) => node.kind === "BROWSER_ACTION" ? node.actionId : null))
      .toEqual(["fill-email", "fill-password", "submit-register"]);

    const login = loginState();
    const placement = placementState();
    const compiledLinkAdapter = compileVNextSemanticAdapter({
      domain: DOMAIN,
      candidateRef: "adapter-candidate:i1-link",
      publicEvidenceId: "public-evidence:i1-link",
      plans: [
        { sourceState: linkUnchecked, planned: linkPlanned },
        { sourceState: login, planned: planVNextCandidateSemanticReplay({ ...makeCandidate(visibleTosStep), routes: { LOGIN: login.actions.map(({ tool, derivedIntent, valueRef, semanticFamily }) => ({ tool, derivedIntent, valueRef, semanticFamily })) } }, login, "LOGIN") },
        { sourceState: placement, planned: planVNextCandidateSemanticReplay({ ...makeCandidate(visibleTosStep), routes: { PLACEMENT: placement.actions.map(({ tool, derivedIntent, valueRef, semanticFamily }) => ({ tool, derivedIntent, valueRef, semanticFamily })) } }, placement, "PLACEMENT") },
      ],
    });
    expect(planVNextSemanticReplay(compiledLinkAdapter, linkUnchecked, "REGISTRATION").plan.nodes.map((node) => node.kind === "BROWSER_ACTION" ? node.actionId : null))
      .toEqual(["fill-email", "fill-password", "check-terms-box", "submit-register"]);
    expect(planVNextSemanticReplay(compiledLinkAdapter, linkChecked, "REGISTRATION").plan.nodes.map((node) => node.kind === "BROWSER_ACTION" ? node.actionId : null))
      .toEqual(["fill-email", "fill-password", "submit-register"]);

    // 2. Empty-name button collision on worker-visible CHECK:OPTIONAL:<emptyHash>: resolves uniquely to the checkbox (unchecked and checked).
    const visibleEmptyStep: VNextSemanticAction = { tool: "CHECK", derivedIntent: "NON_MUTATING_CONTROL", valueRef: null, semanticFamily: `CHECK:OPTIONAL:${emptyHash}` };
    const buttonUnchecked = makeCollisionState({ collisionKind: "EMPTY_BUTTON", checked: false });
    const buttonChecked = makeCollisionState({ collisionKind: "EMPTY_BUTTON", checked: true });
    expect(planVNextCandidateSemanticReplay(makeCandidate(visibleEmptyStep), buttonUnchecked, "REGISTRATION").plan.nodes.map((node) => node.kind === "BROWSER_ACTION" ? node.actionId : null))
      .toEqual(["fill-email", "fill-password", "check-terms-box", "submit-register"]);
    expect(planVNextCandidateSemanticReplay(makeCandidate(visibleEmptyStep), buttonChecked, "REGISTRATION").plan.nodes.map((node) => node.kind === "BROWSER_ACTION" ? node.actionId : null))
      .toEqual(["fill-email", "fill-password", "submit-register"]);

    // 3. Two matching checkboxes on the active surface still refuse AMBIGUOUS on both candidate and KNOWN adapter replay.
    const twoBoxes = makeCollisionState({ collisionKind: "SECOND_CHECKBOX" });
    expect(() => planVNextCandidateSemanticReplay(makeCandidate(visibleTosStep), twoBoxes, "REGISTRATION")).toThrow("CANDIDATE_REPLAY_ACTION_AMBIGUOUS");
    expect(() => planVNextSemanticReplay(compiledLinkAdapter, twoBoxes, "REGISTRATION")).toThrow("ADAPTER_REPLAY_ACTION_AMBIGUOUS");

    // 4. Styled (CHECK_VIA_LABEL) and bridge (CHECK:CHECKBOX) families retain whole-page uniqueness against same-hash links/buttons.
    const styledWithLink = makeCollisionState({ collisionKind: "LINK", styled: true });
    const styledStep: VNextSemanticAction = { tool: "CHECK", derivedIntent: "NON_MUTATING_CONTROL", valueRef: null, semanticFamily: `CHECK_VIA_LABEL:REQUIRED:${tosHash}` };
    const bridgeStep: VNextSemanticAction = { tool: "CHECK", derivedIntent: "NON_MUTATING_CONTROL", valueRef: null, semanticFamily: `CHECK:CHECKBOX:${tosHash}` };
    expect(() => planVNextCandidateSemanticReplay(makeCandidate(styledStep), styledWithLink, "REGISTRATION")).toThrow("CANDIDATE_REPLAY_ACTION_AMBIGUOUS");
    expect(() => planVNextCandidateSemanticReplay(makeCandidate(bridgeStep), styledWithLink, "REGISTRATION")).toThrow("CANDIDATE_REPLAY_ACTION_AMBIGUOUS");
  });
});
