import {
  isPlanActionRelevant,
  labelOperatedCheck,
  isPlanNavigationAction,
  parseCanonicalStructuredPageState,
  validateTypedExecutionPlan,
  type GoalCapabilityCatalog,
  type GoalCapabilityId,
  type PlanPostcondition,
  type PlanPrecondition,
  type StructuredPageState,
  type TaskNode,
  type TypedExecutionPlan,
} from "@veriflow/shared";
import {
  assertVNextCandidateSemanticReplayContract,
  planVNextCandidateSemanticReplay,
  planVNextSemanticReplay,
  type VNextCandidateSemanticRouteContract,
  type VNextSemanticAdapterContract,
} from "./platform-vnext-semantic-adapter";
import { canonicalJson, deepFreeze, digest } from "./platform-placement-fulfillment-envelope";
import type { PlatformModelPort, PlatformModelRequest, PlatformModelRequestContext } from "./platform-model-port";
import type { SiteRouteKnowledge } from "./platform-site-route-knowledge";

export type PlannedExecution = Readonly<{
  source: "DETERMINISTIC" | "AI";
  plan: TypedExecutionPlan;
  metrics: Readonly<{ plannerCalls: number; schemaRepairs: number; inputTokens: number; outputTokens: number; costUsd: number }>;
}>;

export class PlanningProviderFailure extends Error {
  constructor(readonly failure: NonNullable<Awaited<ReturnType<PlatformModelPort["generate"]>>["failure"]>) {
    super(failure.reasonCode);
    this.name = "PlanningProviderFailure";
  }
}

export class ExecutionPlanner {
  constructor(private readonly model?: PlatformModelPort) {}

  async plan(input: Readonly<{
    state: StructuredPageState;
    planType: TypedExecutionPlan["planType"];
    capabilityCatalog?: GoalCapabilityCatalog;
    routeKnowledge?: SiteRouteKnowledge;
    replayContract?: VNextSemanticAdapterContract | null;
    candidateReplayContract?: VNextCandidateSemanticRouteContract | null;
    modelContext: PlatformModelRequestContext | null;
  }>): Promise<PlannedExecution> {
    const state = parseCanonicalStructuredPageState(input.state);
    const currentCapability = input.planType === "GOAL" ? currentGoalCapability(state, input.capabilityCatalog) : null;
    if (currentCapability) {
      const node: TaskNode = {
        nodeId: `capability-${currentCapability.id.toLowerCase().replace(/_/gu, "-")}-1`,
        kind: "CAPABILITY_REQUEST",
        capabilityId: currentCapability.id,
        preconditions: [{ kind: "SOURCE_STATE_MATCH", executionStateHash: state.hashes.executionStateHash, semanticStateHash: state.hashes.semanticStateHash }],
        postcondition: { kind: "MATERIAL_SEMANTIC_CHANGE", previousSemanticStateHash: state.hashes.semanticStateHash },
      };
      const plan: TypedExecutionPlan = deepFreeze({
        schemaVersion: "typed-execution-plan/v1", planId: `plan:${digest({ observationId: state.observationId, capability: currentCapability.id })}`,
        generation: 1, goal: "VERIFIED_PUBLIC", basedOn: { observationId: state.observationId, executionStateHash: state.hashes.executionStateHash, semanticStateHash: state.hashes.semanticStateHash },
        planType: "GOAL", nodes: [node], edges: [], exits: [{ from: node.nodeId, outcome: "REPLAN", when: ["APPLIED_PROGRESS", "APPLIED_NO_PROGRESS", "BLOCKED"] }],
        limits: { maxNodes: 16, maxAiRepairs: 1, maxProviderRetries: 1 },
      });
      validateTypedExecutionPlan(plan, state);
      return deepFreeze({ source: "DETERMINISTIC", plan, metrics: { plannerCalls: 0, schemaRepairs: 0, inputTokens: 0, outputTokens: 0, costUsd: 0 } });
    }
    if (input.replayContract) return planVNextSemanticReplay(input.replayContract, state, input.planType);
    if (input.candidateReplayContract) {
      assertVNextCandidateSemanticReplayContract(input.candidateReplayContract, state);
      if (input.planType !== "GOAL" && (input.candidateReplayContract.planningMode !== "STAGED" || input.candidateReplayContract.routes[input.planType]?.length)) {
        return planVNextCandidateSemanticReplay(input.candidateReplayContract, state, input.planType);
      }
    }
    let actions: StructuredPageState["actions"];
    try {
      actions = deterministicActions(state, input.planType);
    } catch (error) {
      if (input.candidateReplayContract && input.candidateReplayContract.planningMode !== "STAGED" && input.planType === "GOAL" && error instanceof Error) {
        if (error.message === "AI_REQUIRED_TYPED_AMBIGUITY") throw new Error("CANDIDATE_REPLAY_SAFE_NAVIGATION_AMBIGUOUS");
        if (error.message === "NO_SAFE_PROGRESS_ACTION") throw new Error("CANDIDATE_REPLAY_SAFE_NAVIGATION_MISSING");
      }
      if (!(error instanceof Error) || error.message !== "AI_REQUIRED_TYPED_AMBIGUITY") throw error;
      return withoutLabelOperatedCheck(await this.planWithModel(state, input.planType, input.modelContext, input.capabilityCatalog, input.routeKnowledge), state);
    }
    if (!actions.length) throw new Error("NO_SAFE_PROGRESS_ACTION");
    const nodes = actions.map((action, index): TaskNode => {
      const control = state.controls.find((candidate) => candidate.controlId === action.controlId);
      const surface = state.surfaces.find((candidate) => candidate.surfaceId === control?.surfaceId);
      const preconditions: PlanPrecondition[] = [
        ...(index === 0 ? [{ kind: "SOURCE_STATE_MATCH" as const, executionStateHash: state.hashes.executionStateHash, semanticStateHash: state.hashes.semanticStateHash }] : []),
        ...(control ? [{ kind: "CONTROL_ACTIONABLE" as const, controlId: control.controlId, capability: action.tool === "FILL" ? "FILL" as const : action.tool === "CHECK" ? "CHECK" as const : action.tool === "SELECT_OPTION" ? "SELECT" as const : "CLICK" as const }] : []),
        ...(surface ? [{ kind: "SURFACE_CURRENT" as const, surfaceId: surface.surfaceId, formFingerprint: surface.formFingerprint }] : []),
      ];
      const postcondition: PlanPostcondition = action.tool === "FILL" || action.tool === "CHECK" || action.tool === "SELECT_OPTION"
        ? { kind: "CONTROL_COMPLETION", controlId: action.controlId!, oneOf: action.tool === "CHECK" ? ["CHECKED"] : ["PRESENT", "SATISFIED"] }
        : { kind: "MATERIAL_SEMANTIC_CHANGE", previousSemanticStateHash: state.hashes.semanticStateHash };
      return { nodeId: `node-${index + 1}`, kind: "BROWSER_ACTION", actionId: action.actionId, preconditions, postcondition };
    });
    const plan: TypedExecutionPlan = deepFreeze({
      schemaVersion: "typed-execution-plan/v1",
      planId: `plan:${digest({ observationId: state.observationId, planType: input.planType, actionIds: actions.map((action) => action.actionId) })}`,
      generation: 1,
      goal: "VERIFIED_PUBLIC",
      basedOn: { observationId: state.observationId, executionStateHash: state.hashes.executionStateHash, semanticStateHash: state.hashes.semanticStateHash },
      planType: input.planType,
      nodes,
      edges: nodes.slice(0, -1).flatMap((node, index) => [
        { from: node.nodeId, to: nodes[index + 1]!.nodeId, when: "SUCCESS" as const },
        { from: node.nodeId, to: nodes[index + 1]!.nodeId, when: "ALREADY_SATISFIED" as const },
      ]),
      exits: [{ from: nodes.at(-1)!.nodeId, outcome: "BOUNDARY_REACHED", when: ["DISPATCH_CONFIRMED", "TERMINAL_EVIDENCE"] }],
      limits: { maxNodes: 16, maxAiRepairs: 1, maxProviderRetries: 1 },
    });
    validateTypedExecutionPlan(plan, state);
    return deepFreeze({ source: "DETERMINISTIC", plan, metrics: { plannerCalls: 0, schemaRepairs: 0, inputTokens: 0, outputTokens: 0, costUsd: 0 } });
  }

  private async planWithModel(state: StructuredPageState, planType: TypedExecutionPlan["planType"], context: PlatformModelRequestContext | null, capabilityCatalog?: GoalCapabilityCatalog, routeKnowledge?: SiteRouteKnowledge): Promise<PlannedExecution> {
    if (!this.model || !context) throw new Error("AI_REQUIRED_MODEL_UNAVAILABLE");
    const metrics = { plannerCalls: 0, schemaRepairs: 0, inputTokens: 0, outputTokens: 0, costUsd: 0 };
    const baseInput = boundedPlannerInput(state, planType, capabilityCatalog, routeKnowledge);
    let validationError: string | null = null;
    for (const repairAttempt of [0, 1] as const) {
      const request: PlatformModelRequest = {
        context: {
          ...context,
          operation: "AI_PLAN",
          schemaRepairAttempt: repairAttempt,
          idempotencyKey: repairAttempt === 0 ? context.idempotencyKey : `${context.idempotencyKey}:repair-1`,
        },
        system: planType === "GOAL"
          ? "Advance VERIFIED_PUBLIC in the stated goalPhase using only current actionIds or one available capabilityId. Acquire and prove an account before placement discovery. Return the compact typed decision. Replan after observation. Never invent selectors, URLs, code, secrets, resources, stages, or authority."
          : "Choose current actionIds and return the compact typed decision. Never invent selectors, URLs, code, secrets, resources, stages, or authority.",
        input: canonicalJson({ ...baseInput, ...(validationError ? { correction: { repairAttempt: 1, validationError } } : {}) }),
        schema: planningDecisionSchema(state, planType, capabilityCatalog),
        schemaName: "planning_decision_v1",
        maxOutputTokens: 160,
      };
      const result = await this.model.generate(request);
      metrics.plannerCalls += 1;
      metrics.inputTokens += result.inputTokens;
      metrics.outputTokens += result.outputTokens;
      metrics.costUsd = money(metrics.costUsd + result.costUsd);
      metrics.schemaRepairs += result.schemaRepairs ?? 0;
      if (result.failure) throw new PlanningProviderFailure(result.failure);
      try {
        const plan = materializeModelPlan(result.value, state, planType, capabilityCatalog);
        return deepFreeze({ source: "AI", plan, metrics: deepFreeze(metrics) });
      } catch (error) {
        validationError = safeValidationError(error);
        if (repairAttempt === 1 || (result.schemaRepairs ?? 0) > 0) throw new Error(`INVALID_AI_DECISION_BOUNDARY:${validationError}`);
        metrics.schemaRepairs += 1;
      }
    }
    throw new Error("INVALID_AI_DECISION_BOUNDARY");
  }
}

function currentGoalCapability(state: StructuredPageState, catalog?: GoalCapabilityCatalog) {
  const available = (id: string) => catalog?.capabilities.find((capability) => capability.id === id && capability.availability === "AVAILABLE") ?? null;
  if (state.blockers.some((blocker) => blocker.code === "CAPTCHA")) return available("SOLVE_CURRENT_CAPTCHA");
  if (state.surfaces.some((surface) => surface.active && surface.role === "LOGIN")) return available("USE_EXISTING_ACCOUNT");
  if (state.surfaces.some((surface) => surface.active && surface.role === "REGISTRATION" && surface.commit.kind !== "NONE" && surface.commit.kind !== "UNKNOWN" && !surface.blockers.length)) return available("REQUEST_FRESH_REGISTRATION");
  return null;
}

/** A model-made plan may never check a checkbox operated through its label: that needs a route step naming it. */
export function withoutLabelOperatedCheck(planned: PlannedExecution, state: StructuredPageState): PlannedExecution {
  const nodes = (planned.plan as TypedExecutionPlan).nodes ?? [];
  if (nodes.some((node) => node.kind === "BROWSER_ACTION" && state.actions.some((action) => action.actionId === node.actionId && labelOperatedCheck(state, action)))) {
    throw new Error("LABEL_OPERATED_CHECK_REQUIRES_ROUTE");
  }
  return planned;
}

function deterministicActions(state: StructuredPageState, planType: TypedExecutionPlan["planType"]) {
  if (state.blockers.length) throw new Error("CURRENT_PAGE_BLOCKED");
  const relevantMutation = planType === "REGISTRATION" ? "REGISTRATION_SUBMIT"
    : planType === "LOGIN" ? "LOGIN_SUBMIT"
      : planType === "PLACEMENT" ? "PLACEMENT_WRITE"
        : null;
  const fillRoleOrder = planType === "REGISTRATION"
    ? ["EMAIL", "USERNAME", "PASSWORD", "PASSWORD_CONFIRMATION", "PROFILE_ADDRESS", "DISPLAY_NAME"]
    : planType === "LOGIN" ? ["LOGIN_IDENTIFIER", "EMAIL", "USERNAME", "PASSWORD"]
      : planType === "PLACEMENT" ? ["WEBSITE", "PLACEMENT_CONTENT", "WEBSITE_TITLE", "DISPLAY_NAME"]
        : [];
  const fills = state.actions.filter((action) => ["FILL", "CHECK", "SELECT_OPTION"].includes(action.tool)
    && isPlanActionRelevant(action, state, planType)
    // A checkbox operated through its label is checked only by a route step that names it (candidate or adapter replay).
    && !labelOperatedCheck(state, action)
    && action.derivedIntent === "NON_MUTATING_CONTROL"
    && action.controlId
    && state.controls.some((control) => control.controlId === action.controlId && !control.disabled && control.completion !== "SATISFIED" && control.completion !== "PRESENT" && control.completion !== "CHECKED"));
  const byRole = new Map<string, typeof fills>();
  for (const action of fills) {
    const role = state.controls.find((control) => control.controlId === action.controlId)?.semanticRole ?? "UNKNOWN";
    byRole.set(role, [...(byRole.get(role) ?? []), action]);
  }
  for (const choices of byRole.values()) if (choices.length > 1) throw new Error("AI_REQUIRED_TYPED_AMBIGUITY");
  const orderedFills = [...fills].sort((left, right) => {
    const leftRole = state.controls.find((control) => control.controlId === left.controlId)?.semanticRole ?? "UNKNOWN";
    const rightRole = state.controls.find((control) => control.controlId === right.controlId)?.semanticRole ?? "UNKNOWN";
    return roleIndex(fillRoleOrder, leftRole) - roleIndex(fillRoleOrder, rightRole) || left.actionId.localeCompare(right.actionId);
  });
  const commits = relevantMutation ? state.actions.filter((action) => action.derivedIntent === relevantMutation
    || planType === "REGISTRATION" && action.semanticFamily === "REGISTRATION_CLIENT_STEP" && action.derivedIntent === "NON_MUTATING_CONTROL") : [];
  if (commits.length > 1) throw new Error("AI_REQUIRED_TYPED_AMBIGUITY");
  const excluded = new Set(state.progress.failedTransitionIds);
  const navigations = state.actions.filter((action) => !excluded.has(action.actionId) && !isExactSelfNavigation(state, action) && isPlanNavigationAction(action, planType));
  const activations = planType === "GOAL" ? state.actions.filter((action) => !excluded.has(action.actionId) && !isExactSelfNavigation(state, action) && isPlanActionRelevant(action, state, planType)) : [];
  if (!orderedFills.length && !commits.length) {
    const candidates = uniqueSemanticActionTargets([...navigations, ...activations]);
    const accountActions = planType === "GOAL" && plannerGoalPhase(state) === "ACCOUNT_ACQUISITION"
      ? candidates.filter(isAccountAcquisitionAction)
      : [];
    const exploration = accountActions.length ? accountActions : candidates;
    if (exploration.length !== 1) throw new Error(exploration.length ? "AI_REQUIRED_TYPED_AMBIGUITY" : "NO_SAFE_PROGRESS_ACTION");
    return exploration;
  }
  return [...orderedFills, ...commits];
}

function boundedPlannerInput(state: StructuredPageState, planType: TypedExecutionPlan["planType"], capabilityCatalog?: GoalCapabilityCatalog, routeKnowledge?: SiteRouteKnowledge) {
  const controls = new Map(state.controls.map((control) => [control.controlId, control]));
  const surfaces = new Map(state.surfaces.map((surface) => [surface.surfaceId, surface]));
  const actions = plannerCurrentActions(state, planType);
  return deepFreeze({
    goal: "VERIFIED_PUBLIC",
    planType,
    currentState: {
      stage: state.stage,
      pageKind: state.page.kind,
      pathClass: state.site.location.pathClass,
      ...(planType === "GOAL" ? { goalPhase: plannerGoalPhase(state) } : {}),
      actions: actions.map((action) => ({
        actionId: action.actionId,
        tool: action.tool,
        ...(action.controlId ? { controlRole: controls.get(action.controlId)?.semanticRole ?? "UNKNOWN" } : {}),
        ...(action.controlId && controls.get(action.controlId)?.surfaceId ? { surfaceRole: surfaces.get(controls.get(action.controlId)!.surfaceId!)?.role ?? "UNKNOWN" } : {}),
        ...(action.navigation ? { navigation: { semanticLabel: action.navigation.semanticLabel.slice(0, 96), pathClass: action.navigation.pathClass } } : {}),
        ...(action.valueRef ? { valueRef: action.valueRef } : {}),
        ...(action.selection ? { optionLabel: action.selection.label } : {}),
        semanticFamily: action.semanticFamily,
        derivedIntent: action.derivedIntent,
      })),
      businessMilestone: state.progress.businessCheckpoint,
      failedTransitionIds: state.progress.failedTransitionIds.slice(-8),
    },
    ...(routeKnowledge ? { routeKnowledge } : {}),
    ...(capabilityCatalog ? { capabilities: plannerCapabilities(state, planType, capabilityCatalog).map(({ id, availability }) => ({ id, availability })) } : {}),
    mutationAuthorized: false,
  });
}

function planningDecisionSchema(state: StructuredPageState, planType: TypedExecutionPlan["planType"], _capabilityCatalog?: GoalCapabilityCatalog): Record<string, unknown> {
  const actionIds = plannerCurrentActions(state, planType).map((action) => action.actionId);
  return closed({
    kind: { type: "string", enum: ["ACTIONS"] },
    actionIds: { type: "array", items: { type: "string", enum: actionIds }, minItems: 1, maxItems: Math.min(8, Math.max(1, actionIds.length)) },
  });
}

function materializeModelPlan(raw: unknown, state: StructuredPageState, planType: TypedExecutionPlan["planType"], capabilityCatalog?: GoalCapabilityCatalog): TypedExecutionPlan {
  if (raw && typeof raw === "object" && (raw as Record<string, unknown>).schemaVersion === "typed-execution-plan/v1") return validateTypedExecutionPlan(raw, state);
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("PLANNING_DECISION_INVALID");
  const decision = raw as Record<string, unknown>;
  const base = {
    schemaVersion: "typed-execution-plan/v1" as const,
    generation: 1,
    goal: "VERIFIED_PUBLIC" as const,
    basedOn: { observationId: state.observationId, executionStateHash: state.hashes.executionStateHash, semanticStateHash: state.hashes.semanticStateHash },
    planType,
    limits: { maxNodes: 16, maxAiRepairs: 1, maxProviderRetries: 1 },
  };
  if (decision.kind === "CAPABILITY") {
    if (Object.keys(decision).sort().join(",") !== "capabilityId,kind" || typeof decision.capabilityId !== "string") throw new Error("PLANNING_DECISION_INVALID");
    const allowed = capabilityCatalog ? plannerCapabilities(state, planType, capabilityCatalog).some((capability) => capability.id === decision.capabilityId && capability.availability === "AVAILABLE" && capability.invocation === "CAPABILITY_NODE") : false;
    if (!allowed) throw new Error("PLAN_CAPABILITY_NOT_CURRENT");
    const node: TaskNode = { nodeId: "capability-1", kind: "CAPABILITY_REQUEST", capabilityId: decision.capabilityId as GoalCapabilityId, preconditions: [], postcondition: { kind: "MATERIAL_SEMANTIC_CHANGE", previousSemanticStateHash: state.hashes.semanticStateHash } };
    return validateTypedExecutionPlan({ ...base, planId: `plan:${digest({ observationId: state.observationId, decision })}`, nodes: [node], edges: [], exits: [{ from: node.nodeId, outcome: "REPLAN", when: ["APPLIED_PROGRESS", "APPLIED_NO_PROGRESS", "BLOCKED"] }] }, state);
  }
  if (Object.keys(decision).sort().join(",") !== "actionIds,kind" || decision.kind !== "ACTIONS" || !Array.isArray(decision.actionIds)
    || !decision.actionIds.length || decision.actionIds.length > 8) throw new Error("PLANNING_DECISION_INVALID");
  const allowed = new Map(plannerCurrentActions(state, planType).map((action) => [action.actionId, action]));
  const actionIds = decision.actionIds.map(String);
  if (new Set(actionIds).size !== actionIds.length || actionIds.some((id) => !allowed.has(id))) throw new Error("PLAN_ACTION_NOT_CURRENT");
  const nodes = actionIds.map((id, index) => modelActionNode(allowed.get(id)!, state, index));
  const outcome = nodes.some((_node, index) => isPlanMutationAction(allowed.get(actionIds[index]!)!)) ? "BOUNDARY_REACHED" as const : "REPLAN" as const;
  const when = outcome === "REPLAN" ? ["APPLIED_PROGRESS", "APPLIED_NO_PROGRESS", "BLOCKED"] : ["DISPATCH_CONFIRMED", "TERMINAL_EVIDENCE"];
  return validateTypedExecutionPlan({
    ...base, planId: `plan:${digest({ observationId: state.observationId, decision })}`, nodes,
    edges: nodes.slice(0, -1).flatMap((node, index) => [{ from: node.nodeId, to: nodes[index + 1]!.nodeId, when: "SUCCESS" as const }, { from: node.nodeId, to: nodes[index + 1]!.nodeId, when: "ALREADY_SATISFIED" as const }]),
    exits: [{ from: nodes.at(-1)!.nodeId, outcome, when }],
  }, state);
}

function modelActionNode(action: StructuredPageState["actions"][number], state: StructuredPageState, index: number): TaskNode {
  const control = state.controls.find((candidate) => candidate.controlId === action.controlId);
  const surface = state.surfaces.find((candidate) => candidate.surfaceId === control?.surfaceId);
  return {
    nodeId: `node-${index + 1}`, kind: "BROWSER_ACTION", actionId: action.actionId,
    preconditions: [
      ...(index === 0 ? [{ kind: "SOURCE_STATE_MATCH" as const, executionStateHash: state.hashes.executionStateHash, semanticStateHash: state.hashes.semanticStateHash }] : []),
      ...(control ? [{ kind: "CONTROL_ACTIONABLE" as const, controlId: control.controlId, capability: action.tool === "FILL" ? "FILL" as const : action.tool === "CHECK" ? "CHECK" as const : action.tool === "SELECT_OPTION" ? "SELECT" as const : "CLICK" as const }] : []),
      ...(surface ? [{ kind: "SURFACE_CURRENT" as const, surfaceId: surface.surfaceId, formFingerprint: surface.formFingerprint }] : []),
    ],
    postcondition: action.tool === "FILL" || action.tool === "CHECK" || action.tool === "SELECT_OPTION"
      ? { kind: "CONTROL_COMPLETION", controlId: action.controlId!, oneOf: action.tool === "CHECK" ? ["CHECKED"] : ["PRESENT", "SATISFIED"] }
      : { kind: "MATERIAL_SEMANTIC_CHANGE", previousSemanticStateHash: state.hashes.semanticStateHash },
  };
}

function plannerCurrentActions(state: StructuredPageState, planType: TypedExecutionPlan["planType"]) {
  const excluded = new Set(state.progress.failedTransitionIds);
  const candidates = uniqueSemanticActionTargets(state.actions
    .map((action, index) => ({ action, index }))
    // A checkbox operated through its label is checked only by a route step that names it, never offered to or chosen by the model.
    .filter(({ action }) => !excluded.has(action.actionId) && !isExactSelfNavigation(state, action) && isPlanActionRelevant(action, state, planType) && !labelOperatedCheck(state, action))
    .sort((left, right) => plannerActionPriority(left.action, planType) - plannerActionPriority(right.action, planType) || left.index - right.index)
    .map(({ action }) => action));
  const accountActions = planType === "GOAL" && plannerGoalPhase(state) === "ACCOUNT_ACQUISITION"
    ? candidates.filter(isAccountAcquisitionAction)
    : [];
  return (accountActions.length ? accountActions : candidates).slice(0, 8);
}

function isExactSelfNavigation(state: StructuredPageState, action: StructuredPageState["actions"][number]) {
  return action.navigation?.sameOrigin === true
    && action.navigation.path === state.site.location.path
    && action.navigation.pathClass === state.site.location.pathClass
    && action.semanticFamily === `NAVIGATION:${state.site.location.pathClass}`;
}

function uniqueSemanticActionTargets(actions: StructuredPageState["actions"]) {
  const unique = new Map<string, StructuredPageState["actions"][number]>();
  for (const action of actions) {
    const key = semanticPlanningActionKey(action);
    if (!unique.has(key)) unique.set(key, action);
  }
  return [...unique.values()];
}

export function semanticPlanningActionKey(action: StructuredPageState["actions"][number]) {
  return canonicalJson(action.navigation?.sameOrigin === true
    ? { kind: "SAME_ORIGIN_TARGET", path: action.navigation.path, pathClass: action.navigation.pathClass, semanticFamily: action.semanticFamily, derivedIntent: action.derivedIntent }
    : { kind: "SEMANTIC_ACTION", tool: action.tool, semanticFamily: action.semanticFamily, derivedIntent: action.derivedIntent, valueRef: action.valueRef, ...(action.selection ? { selection: action.selection } : {}) });
}

export function planningDecisionProjection(state: StructuredPageState, planType: TypedExecutionPlan["planType"], catalog?: GoalCapabilityCatalog, routeKnowledge?: SiteRouteKnowledge) {
  return deepFreeze({
    planType,
    goalPhase: planType === "GOAL" ? plannerGoalPhase(state) : null,
    actionKeys: plannerCurrentActions(state, planType).map(semanticPlanningActionKey).sort(),
    capabilities: catalog ? plannerCapabilities(state, planType, catalog).map(({ id, availability, invocation }) => ({ id, availability, invocation })) : [],
    routeKnowledge: routeKnowledge ?? null,
  });
}

function plannerGoalPhase(state: StructuredPageState) {
  if (state.session.auth !== "CLEAN_LOGIN_VERIFIED") return "ACCOUNT_ACQUISITION" as const;
  if (state.progress.placementPersistence !== "PROVEN") return "PLACEMENT_DISCOVERY" as const;
  return "PUBLIC_VERIFICATION" as const;
}

function isAccountAcquisitionAction(action: StructuredPageState["actions"][number]) {
  return ["REGISTER", "LOGIN"].includes(action.navigation?.pathClass ?? "")
    || ["REGISTRATION_SUBMIT", "LOGIN_SUBMIT", "EMAIL_VERIFICATION_SUBMIT"].includes(action.derivedIntent)
    || ["EMAIL", "USERNAME", "PASSWORD", "PASSWORD_CONFIRMATION", "EMAIL_VERIFICATION_CODE"].includes(action.valueRef ?? "");
}

function plannerCapabilities(state: StructuredPageState, planType: TypedExecutionPlan["planType"], catalog: GoalCapabilityCatalog) {
  const currentCapabilityId = planType === "GOAL" ? currentGoalCapability(state, catalog)?.id : null;
  return catalog.capabilities.filter((capability) => (capability.invocation === "ACTION_CATALOG" && capability.availability === "AVAILABLE") || capability.id === currentCapabilityId);
}

function plannerActionPriority(action: StructuredPageState["actions"][number], planType: TypedExecutionPlan["planType"]) {
  if (action.derivedIntent !== "NAVIGATION") return 0;
  const order = planType === "PLACEMENT"
    ? ["SETTINGS", "PROFILE", "PUBLIC_PROFILE", "OTHER_SAME_ORIGIN", "ROOT", "REGISTER", "LOGIN"]
    : planType === "LOGIN" ? ["LOGIN", "OTHER_SAME_ORIGIN", "ROOT", "REGISTER", "SETTINGS", "PROFILE", "PUBLIC_PROFILE"]
      : ["REGISTER", "LOGIN", "SETTINGS", "PROFILE", "PUBLIC_PROFILE", "OTHER_SAME_ORIGIN", "ROOT"];
  const index = order.indexOf(action.navigation?.pathClass ?? "OTHER_SAME_ORIGIN");
  return index === -1 ? order.length : index;
}

function isPlanMutationAction(action: StructuredPageState["actions"][number]) {
  return ["REGISTRATION_SUBMIT", "LOGIN_SUBMIT", "EMAIL_VERIFICATION_SUBMIT", "PLACEMENT_WRITE", "UNKNOWN_MUTATION"].includes(action.derivedIntent);
}

function closed(properties: Record<string, unknown>) {
  return { type: "object", properties, required: Object.keys(properties), additionalProperties: false };
}

function safeValidationError(error: unknown) {
  const value = error instanceof Error ? error.message : "PLAN_VALIDATION_FAILED";
  return value.replace(/[^A-Za-z0-9_:.-]/gu, "_").slice(0, 160) || "PLAN_VALIDATION_FAILED";
}

function roleIndex(order: string[], role: string) {
  const index = order.indexOf(role);
  return index === -1 ? order.length : index;
}

function money(value: number) { return Number(value.toFixed(6)); }
