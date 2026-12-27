import { parseCanonicalStructuredPageState, type StructuredPageState } from "./structured-page-state.js";
import { GOAL_CAPABILITY_IDS, type GoalCapabilityId } from "./goal-directed-capabilities.js";

export type TaskOutcomeKind =
  | "ALREADY_SATISFIED"
  | "APPLIED_PROGRESS"
  | "APPLIED_NO_PROGRESS"
  | "VALIDATION_REJECTED"
  | "STATE_STALE"
  | "BLOCKED"
  | "DISPATCH_CONFIRMED"
  | "DISPATCH_UNCERTAIN"
  | "TRANSIENT_READ_FAILURE"
  | "TERMINAL_EVIDENCE";

const TASK_OUTCOMES: readonly TaskOutcomeKind[] = [
  "ALREADY_SATISFIED", "APPLIED_PROGRESS", "APPLIED_NO_PROGRESS", "VALIDATION_REJECTED", "STATE_STALE",
  "BLOCKED", "DISPATCH_CONFIRMED", "DISPATCH_UNCERTAIN", "TRANSIENT_READ_FAILURE", "TERMINAL_EVIDENCE",
];

export type PlanPrecondition =
  | Readonly<{ kind: "SOURCE_STATE_MATCH"; executionStateHash: string; semanticStateHash: string }>
  | Readonly<{ kind: "EVIDENCE_PRESENT"; evidenceRef: string }>
  | Readonly<{ kind: "CONTROL_ACTIONABLE"; controlId: string; capability: "FILL" | "CLICK" | "CHECK" | "SELECT" }>
  | Readonly<{ kind: "SURFACE_CURRENT"; surfaceId: string; formFingerprint: string }>
  | Readonly<{ kind: "SESSION_AUTH"; oneOf: Array<"UNPROVEN" | "PENDING" | "CLEAN_LOGIN_VERIFIED"> }>
  | Readonly<{ kind: "BLOCKER_ABSENT"; blocker: "CAPTCHA" | "MFA" | "PHONE" | "PAYMENT" | "UNSAFE_HOST" }>;

export type PlanPostcondition =
  | Readonly<{ kind: "CONTROL_COMPLETION"; controlId: string; oneOf: Array<"PRESENT" | "SATISFIED" | "CHECKED" | "UNCHECKED"> }>
  | Readonly<{ kind: "LOCATION_PATH_CLASS"; oneOf: StructuredPageState["site"]["location"]["pathClass"][] }>
  | Readonly<{ kind: "PAGE_KIND"; oneOf: Array<"REGISTRATION" | "LOGIN" | "PROFILE" | "PUBLIC_PROFILE"> }>
  | Readonly<{ kind: "SURFACE_READY"; role: "REGISTRATION" | "LOGIN" | "PLACEMENT"; commitAvailable: true }>
  | Readonly<{ kind: "EMAIL_VERIFICATION_STATE"; oneOf: Array<"PENDING" | "CODE_AVAILABLE" | "LINK_AVAILABLE" | "VERIFIED"> }>
  | Readonly<{ kind: "SESSION_AUTH"; expected: "CLEAN_LOGIN_VERIFIED" }>
  | Readonly<{ kind: "PLACEMENT_PERSISTENCE"; expected: "PROVEN" }>
  | Readonly<{ kind: "MATERIAL_SEMANTIC_CHANGE"; previousSemanticStateHash: string }>;

export type TaskNode =
  | Readonly<{ nodeId: string; kind: "BROWSER_ACTION"; actionId: string; preconditions: PlanPrecondition[]; postcondition: PlanPostcondition }>
  | Readonly<{ nodeId: string; kind: "CAPABILITY_REQUEST"; capabilityId: GoalCapabilityId; preconditions: PlanPrecondition[]; postcondition: PlanPostcondition }>
  | Readonly<{ nodeId: string; kind: "BOUNDARY"; boundary: "REGISTRATION_FORM" | "EMAIL_VERIFICATION" | "ACCOUNT_PROVEN" | "PROFILE_SURFACE" | "PUBLIC_PROFILE"; evidenceRefs: string[] }>
  | Readonly<{ nodeId: string; kind: "STOP"; disposition: "POLICY" | "HUMAN_REQUIRED" | "UNSUPPORTED" | "BUDGET" | "INDETERMINATE"; evidenceRefs: string[] }>;

export type TypedExecutionPlan = Readonly<{
  schemaVersion: "typed-execution-plan/v1";
  planId: string;
  generation: number;
  goal: "VERIFIED_PUBLIC";
  basedOn: Readonly<{ observationId: string; executionStateHash: string; semanticStateHash: string }>;
  planType: "GOAL" | "REGISTRATION" | "LOGIN" | "PLACEMENT" | "REPAIR";
  nodes: TaskNode[];
  edges: Array<Readonly<{ from: string; to: string; when: "SUCCESS" | "ALREADY_SATISFIED" | "VALIDATION_REJECTED" }>>;
  exits: Array<Readonly<{ from: string; outcome: "REPLAN" | "BOUNDARY_REACHED" | "STOP_POLICY" | "STOP_OPERATOR" | "STOP_FAILURE"; when: TaskOutcomeKind[] }>>;
  limits: Readonly<{ maxNodes: 16; maxAiRepairs: 1; maxProviderRetries: 1 }>;
}>;

/** Restricts navigation to the current plan's generic semantic ontology.
 * It never accepts a URL or selector that is not already in the current state. */
export function isPlanNavigationAction(
  action: StructuredPageState["actions"][number],
  planType: TypedExecutionPlan["planType"],
) {
  const navigation = action.navigation;
  if (action.derivedIntent !== "NAVIGATION" || !navigation) return false;
  if (planType === "GOAL" || planType === "REPAIR") return navigation.sameOrigin === true;
  if (planType === "REGISTRATION") {
    return navigation.pathClass === "REGISTER"
      || /(?:sign\s?up|register|create\s+(?:an?\s+)?account|join)/iu.test(navigation.semanticLabel);
  }
  if (planType === "LOGIN") {
    return navigation.pathClass === "LOGIN" || /(?:log\s?in|sign\s?in)/iu.test(navigation.semanticLabel);
  }
  return ["PROFILE", "SETTINGS", "PUBLIC_PROFILE"].includes(navigation.pathClass);
}

/** One semantic authority for which current actions a plan stage may use.
 * Mutation authorization remains separate and JIT. */
export function isPlanActionRelevant(
  action: StructuredPageState["actions"][number],
  state: StructuredPageState,
  planType: TypedExecutionPlan["planType"],
) {
  if (action.derivedIntent === "NAVIGATION") return isPlanNavigationAction(action, planType);
  if (planType === "GOAL" || planType === "REPAIR") {
    return action.derivedIntent === "NON_MUTATING_CONTROL" && action.tool === "CLICK";
  }
  const expectedMutation = planType === "REGISTRATION" ? "REGISTRATION_SUBMIT"
    : planType === "LOGIN" ? "LOGIN_SUBMIT" : "PLACEMENT_WRITE";
  if (!action.controlId) return false;
  const control = state.controls.find((candidate) => candidate.controlId === action.controlId);
  const surface = control?.surfaceId ? state.surfaces.find((candidate) => candidate.surfaceId === control.surfaceId && candidate.active) : null;
  const expectedSurface = planType === "REGISTRATION" ? "REGISTRATION" : planType === "LOGIN" ? "LOGIN" : "PLACEMENT";
  return surface?.role === expectedSurface && (action.derivedIntent === expectedMutation || action.derivedIntent === "NON_MUTATING_CONTROL");
}

export type PageActionReceipt = Readonly<{
  outcome: TaskOutcomeKind;
  pageState: StructuredPageState;
  mutationIntentRef?: string;
}>;

export interface PageExecutionAdapter {
  executeReadonly(input: Readonly<{ action: StructuredPageState["actions"][number]; state: StructuredPageState }>): Promise<PageActionReceipt>;
  dispatchMutation(input: Readonly<{ action: StructuredPageState["actions"][number]; state: StructuredPageState }>): Promise<PageActionReceipt & { mutationIntentRef: string }>;
  requestCapability?(input: Readonly<{ capabilityId: GoalCapabilityId; state: StructuredPageState }>): Promise<PageActionReceipt>;
}

export type PlanExecutionResult = Readonly<{
  finalState: StructuredPageState;
  observations: number;
  steps: Array<Readonly<{ nodeId: string; actionId: string | null; outcome: TaskOutcomeKind; mutationIntentRef: string | null; sourceExecutionStateHash: string; resultExecutionStateHash: string; sourceSemanticStateHash: string; resultSemanticStateHash: string }>>;
  replanRequired: boolean;
  replanReason: "PLAN_ACTION_DISAPPEARED" | "PLAN_ACTION_AMBIGUOUS" | "PLAN_POSTCONDITION_FAILED" | "PLAN_BLOCKED" | "DISPATCH_UNCERTAIN" | null;
}>;

export class DeterministicExecutor {
  async execute(rawPlan: TypedExecutionPlan, initialInput: StructuredPageState, adapter: PageExecutionAdapter): Promise<PlanExecutionResult> {
    const initial = parseCanonicalStructuredPageState(initialInput);
    const plan = validateTypedExecutionPlan(rawPlan, initial);
    let current = initial;
    let observations = 0;
    const steps: PlanExecutionResult["steps"] = [];
    const completed = new Set<string>();
    let node: TaskNode | null = initialPlanNode(plan);
    while (node) {
      if (completed.has(node.nodeId)) throw new Error("PLAN_GRAPH_CYCLE");
      completed.add(node.nodeId);
      if (node.kind === "STOP") return executionResult(current, observations, steps, true, "PLAN_BLOCKED");
      if (node.kind === "BOUNDARY") {
        steps.push(deepFreeze({ nodeId: node.nodeId, actionId: null, outcome: "TERMINAL_EVIDENCE", mutationIntentRef: null, sourceExecutionStateHash: current.hashes.executionStateHash, resultExecutionStateHash: current.hashes.executionStateHash, sourceSemanticStateHash: current.hashes.semanticStateHash, resultSemanticStateHash: current.hashes.semanticStateHash }));
        return executionResult(current, observations, steps, false, null);
      }
      if (node.kind === "CAPABILITY_REQUEST") {
        const sourceHash = current.hashes.executionStateHash;
        const sourceSemanticHash = current.hashes.semanticStateHash;
        if (!adapter.requestCapability) return executionResult(current, observations, steps, true, "PLAN_BLOCKED");
        const receipt = await adapter.requestCapability({ capabilityId: node.capabilityId, state: current });
        current = parseCanonicalStructuredPageState(receipt.pageState);
        observations += 1;
        steps.push(deepFreeze({ nodeId: node.nodeId, actionId: null, outcome: receipt.outcome, mutationIntentRef: null, sourceExecutionStateHash: sourceHash, resultExecutionStateHash: current.hashes.executionStateHash, sourceSemanticStateHash: sourceSemanticHash, resultSemanticStateHash: current.hashes.semanticStateHash }));
        if (["BLOCKED", "TRANSIENT_READ_FAILURE"].includes(receipt.outcome)) return executionResult(current, observations, steps, true, "PLAN_BLOCKED");
        if (!["VALIDATION_REJECTED", "APPLIED_NO_PROGRESS"].includes(receipt.outcome) && !postconditionSatisfied(node.postcondition, current, sourceSemanticHash)) return executionResult(current, observations, steps, true, "PLAN_POSTCONDITION_FAILED");
        node = nextPlanNode(plan, node.nodeId, receipt.outcome);
        continue;
      }
      const actionNode = node;
      const matches = current.actions.filter((action) => action.actionId === actionNode.actionId);
      if (!matches.length) return executionResult(current, observations, steps, true, "PLAN_ACTION_DISAPPEARED");
      if (matches.length !== 1) return executionResult(current, observations, steps, true, "PLAN_ACTION_AMBIGUOUS");
      const action = matches[0]!;
      try { validateRuntimePreconditions(actionNode.preconditions, current, completed.size === 1); }
      catch { return executionResult(current, observations, steps, true, "PLAN_ACTION_DISAPPEARED"); }
      if (postconditionSatisfied(actionNode.postcondition, current)) {
        steps.push(deepFreeze({ nodeId: actionNode.nodeId, actionId: action.actionId, outcome: "ALREADY_SATISFIED", mutationIntentRef: null, sourceExecutionStateHash: current.hashes.executionStateHash, resultExecutionStateHash: current.hashes.executionStateHash, sourceSemanticStateHash: current.hashes.semanticStateHash, resultSemanticStateHash: current.hashes.semanticStateHash }));
        node = nextPlanNode(plan, actionNode.nodeId, "ALREADY_SATISFIED");
        continue;
      }
      const sourceHash = current.hashes.executionStateHash;
      const sourceSemanticHash = current.hashes.semanticStateHash;
      const mutation = isMutationAction(action);
      const receipt = mutation
        ? await adapter.dispatchMutation({ action, state: current })
        : await adapter.executeReadonly({ action, state: current });
      if (mutation && !receipt.mutationIntentRef) throw new Error("MUTATION_INTENT_REQUIRED");
      if (!mutation && ["DISPATCH_CONFIRMED", "DISPATCH_UNCERTAIN"].includes(receipt.outcome)) throw new Error("READONLY_ACTION_DISPATCH_OUTCOME_INVALID");
      current = parseCanonicalStructuredPageState(receipt.pageState);
      observations += 1;
      steps.push(deepFreeze({ nodeId: actionNode.nodeId, actionId: action.actionId, outcome: receipt.outcome, mutationIntentRef: receipt.mutationIntentRef ?? null, sourceExecutionStateHash: sourceHash, resultExecutionStateHash: current.hashes.executionStateHash, sourceSemanticStateHash: sourceSemanticHash, resultSemanticStateHash: current.hashes.semanticStateHash }));
      if (receipt.outcome === "DISPATCH_UNCERTAIN") return executionResult(current, observations, steps, true, "DISPATCH_UNCERTAIN");
      if (["BLOCKED", "TRANSIENT_READ_FAILURE"].includes(receipt.outcome)) return executionResult(current, observations, steps, true, "PLAN_BLOCKED");
      if (!["VALIDATION_REJECTED", "APPLIED_NO_PROGRESS"].includes(receipt.outcome) && !postconditionSatisfied(actionNode.postcondition, current, sourceSemanticHash)) {
        return executionResult(current, observations, steps, true, "PLAN_POSTCONDITION_FAILED");
      }
      const next = nextPlanNode(plan, actionNode.nodeId, receipt.outcome);
      if (next?.kind === "BROWSER_ACTION") {
        const nextMatches = current.actions.filter((candidate) => candidate.actionId === next.actionId);
        if (!nextMatches.length) return executionResult(current, observations, steps, true, "PLAN_ACTION_DISAPPEARED");
        if (nextMatches.length !== 1) return executionResult(current, observations, steps, true, "PLAN_ACTION_AMBIGUOUS");
      }
      node = next;
    }
    return executionResult(current, observations, steps, false, null);
  }
}

export function validateTypedExecutionPlan(raw: unknown, stateInput: StructuredPageState): TypedExecutionPlan {
  const state = parseCanonicalStructuredPageState(stateInput);
  const plan = object(raw, "plan") as unknown as TypedExecutionPlan;
  exactKeys(plan as unknown as Record<string, unknown>, ["schemaVersion", "planId", "generation", "goal", "basedOn", "planType", "nodes", "edges", "exits", "limits"]);
  if (plan.schemaVersion !== "typed-execution-plan/v1" || plan.goal !== "VERIFIED_PUBLIC" || !["GOAL", "REGISTRATION", "LOGIN", "PLACEMENT", "REPAIR"].includes(plan.planType)) throw new Error("PLAN_SCHEMA_INVALID");
  boundedOpaque(plan.planId, "planId");
  if (!Number.isSafeInteger(plan.generation) || plan.generation < 1) throw new Error("PLAN_GENERATION_INVALID");
  if (canonicalJson(plan.basedOn) !== canonicalJson({ observationId: state.observationId, executionStateHash: state.hashes.executionStateHash, semanticStateHash: state.hashes.semanticStateHash })) throw new Error("PLAN_SOURCE_STATE_MISMATCH");
  if (!Array.isArray(plan.nodes) || !plan.nodes.length || plan.nodes.length > 16) throw new Error("PLAN_NODE_LIMIT_INVALID");
  if (canonicalJson(plan.limits) !== canonicalJson({ maxNodes: 16, maxAiRepairs: 1, maxProviderRetries: 1 })) throw new Error("PLAN_LIMITS_INVALID");
  const nodeIds = new Set<string>();
  const plannedActionIds = new Set<string>();
  const currentActions = new Set(state.actions.map((action) => action.actionId));
  const evidenceRefs = new Set(state.evidence.map((evidence) => evidence.ref));
  const controlIds = new Set(state.controls.map((control) => control.controlId));
  const surfaceIds = new Set(state.surfaces.map((surface) => surface.surfaceId));
  for (const node of plan.nodes) {
    boundedOpaque(node.nodeId, "nodeId");
    if (nodeIds.has(node.nodeId)) throw new Error("PLAN_NODE_ID_DUPLICATE");
    nodeIds.add(node.nodeId);
    if (node.kind === "BROWSER_ACTION") {
      exactKeys(node as unknown as Record<string, unknown>, ["nodeId", "kind", "actionId", "preconditions", "postcondition"]);
      if (!currentActions.has(node.actionId)) throw new Error("PLAN_ACTION_NOT_CURRENT");
      const currentAction = state.actions.find((action) => action.actionId === node.actionId)!;
      if (!isPlanActionRelevant(currentAction, state, plan.planType)) throw new Error("PLAN_ACTION_NOT_RELEVANT");
      if (plannedActionIds.has(node.actionId)) throw new Error("PLAN_ACTION_DUPLICATE");
      plannedActionIds.add(node.actionId);
      for (const precondition of node.preconditions) validatePrecondition(precondition, state, evidenceRefs, controlIds, surfaceIds);
      validatePostcondition(node.postcondition, state, controlIds);
    } else if (node.kind === "CAPABILITY_REQUEST") {
      exactKeys(node as unknown as Record<string, unknown>, ["nodeId", "kind", "capabilityId", "preconditions", "postcondition"]);
      if (!GOAL_CAPABILITY_IDS.includes(node.capabilityId)) throw new Error("PLAN_CAPABILITY_INVALID");
      for (const precondition of node.preconditions) validatePrecondition(precondition, state, evidenceRefs, controlIds, surfaceIds);
      validatePostcondition(node.postcondition, state, controlIds);
    } else if (node.kind === "BOUNDARY") {
      exactKeys(node as unknown as Record<string, unknown>, ["nodeId", "kind", "boundary", "evidenceRefs"]);
      for (const ref of node.evidenceRefs) if (!evidenceRefs.has(ref as never)) throw new Error("PLAN_EVIDENCE_NOT_CURRENT");
    } else if (node.kind === "STOP") {
      exactKeys(node as unknown as Record<string, unknown>, ["nodeId", "kind", "disposition", "evidenceRefs"]);
      for (const ref of node.evidenceRefs) if (!evidenceRefs.has(ref as never)) throw new Error("PLAN_EVIDENCE_NOT_CURRENT");
    } else throw new Error("PLAN_NODE_KIND_INVALID");
  }
  if (!Array.isArray(plan.edges) || plan.edges.length > 48 || !Array.isArray(plan.exits) || plan.exits.length > 32) throw new Error("PLAN_GRAPH_INVALID");
  for (const edge of plan.edges) {
    exactKeys(edge as unknown as Record<string, unknown>, ["from", "to", "when"]);
    if (!nodeIds.has(edge.from) || !nodeIds.has(edge.to) || edge.from === edge.to || !["SUCCESS", "ALREADY_SATISFIED", "VALIDATION_REJECTED"].includes(edge.when)) throw new Error("PLAN_EDGE_INVALID");
  }
  assertAcyclic([...nodeIds], plan.edges);
  for (const exit of plan.exits) {
    exactKeys(exit as unknown as Record<string, unknown>, ["from", "outcome", "when"]);
    if (!nodeIds.has(exit.from) || !["REPLAN", "BOUNDARY_REACHED", "STOP_POLICY", "STOP_OPERATOR", "STOP_FAILURE"].includes(exit.outcome)
      || !Array.isArray(exit.when) || !exit.when.length || exit.when.some((outcome) => !TASK_OUTCOMES.includes(outcome))) throw new Error("PLAN_EXIT_INVALID");
  }
  return deepFreeze(plan);
}

function initialPlanNode(plan: TypedExecutionPlan): TaskNode {
  const incoming = new Set(plan.edges.map((edge) => edge.to));
  const roots = plan.nodes.filter((node) => !incoming.has(node.nodeId));
  if (roots.length !== 1) throw new Error("PLAN_FRONTIER_INVALID");
  return roots[0]!;
}

function nextPlanNode(plan: TypedExecutionPlan, nodeId: string, outcome: TaskOutcomeKind): TaskNode | null {
  const when = outcome === "ALREADY_SATISFIED" ? "ALREADY_SATISFIED" : outcome === "VALIDATION_REJECTED" ? "VALIDATION_REJECTED" : "SUCCESS";
  const edges = plan.edges.filter((edge) => edge.from === nodeId && edge.when === when);
  if (edges.length > 1) throw new Error("PLAN_FRONTIER_INVALID");
  if (!edges.length) return null;
  return plan.nodes.find((node) => node.nodeId === edges[0]!.to) ?? null;
}

function validateRuntimePreconditions(preconditions: PlanPrecondition[], state: StructuredPageState, firstNode: boolean) {
  for (const precondition of preconditions) {
    if (precondition.kind === "SOURCE_STATE_MATCH") {
      if (!firstNode || precondition.executionStateHash !== state.hashes.executionStateHash || precondition.semanticStateHash !== state.hashes.semanticStateHash) throw new Error("STATE_STALE");
    } else if (precondition.kind === "EVIDENCE_PRESENT") {
      if (!state.evidence.some((evidence) => evidence.ref === precondition.evidenceRef)) throw new Error("EVIDENCE_STALE");
    } else if (precondition.kind === "CONTROL_ACTIONABLE") {
      // A CHECK is satisfied by a directly checkable checkbox or by one checked through its visible label.
      const matches = state.controls.filter((control) => control.controlId === precondition.controlId && !control.disabled
        && (control.capabilities.includes(precondition.capability) || precondition.capability === "CHECK" && control.capabilities.includes("CHECK_VIA_LABEL")));
      if (matches.length !== 1) throw new Error("CONTROL_STALE");
    } else if (precondition.kind === "SURFACE_CURRENT") {
      const matches = state.surfaces.filter((surface) => surface.surfaceId === precondition.surfaceId && surface.active && surface.formFingerprint === precondition.formFingerprint);
      if (matches.length !== 1) throw new Error("SURFACE_STALE");
    } else if (precondition.kind === "SESSION_AUTH") {
      if (!precondition.oneOf.some((candidate) => candidate === state.session.auth)) throw new Error("SESSION_STALE");
    } else if (precondition.kind === "BLOCKER_ABSENT") {
      if (state.blockers.some((blocker) => blocker.code === precondition.blocker)) throw new Error("BLOCKED");
    }
  }
}

function postconditionSatisfied(postcondition: PlanPostcondition, state: StructuredPageState, previousSemanticStateHash?: string) {
  if (postcondition.kind === "CONTROL_COMPLETION") return state.controls.some((control) => control.controlId === postcondition.controlId && postcondition.oneOf.some((candidate) => candidate === control.completion));
  if (postcondition.kind === "LOCATION_PATH_CLASS") return postcondition.oneOf.some((candidate) => candidate === state.site.location.pathClass);
  if (postcondition.kind === "PAGE_KIND") return postcondition.oneOf.some((candidate) => candidate === state.page.kind);
  if (postcondition.kind === "SURFACE_READY") return state.surfaces.some((surface) => surface.active && surface.role === postcondition.role && surface.readiness.commitAvailable);
  if (postcondition.kind === "EMAIL_VERIFICATION_STATE") return postcondition.oneOf.some((candidate) => candidate === state.session.emailVerification);
  if (postcondition.kind === "SESSION_AUTH") return state.session.auth === postcondition.expected;
  if (postcondition.kind === "PLACEMENT_PERSISTENCE") return state.progress.placementPersistence === postcondition.expected;
  return previousSemanticStateHash ? state.hashes.semanticStateHash !== previousSemanticStateHash : false;
}

function isMutationAction(action: StructuredPageState["actions"][number]) {
  return ["REGISTRATION_SUBMIT", "LOGIN_SUBMIT", "EMAIL_VERIFICATION_SUBMIT", "PLACEMENT_WRITE", "UNKNOWN_MUTATION"].includes(action.derivedIntent);
}

function executionResult(finalState: StructuredPageState, observations: number, steps: PlanExecutionResult["steps"], replanRequired: boolean, replanReason: PlanExecutionResult["replanReason"]): PlanExecutionResult {
  return deepFreeze({ finalState, observations, steps: [...steps], replanRequired, replanReason });
}

function validatePrecondition(precondition: PlanPrecondition, state: StructuredPageState, evidenceRefs: Set<StructuredPageState["evidence"][number]["ref"]>, controlIds: Set<string>, surfaceIds: Set<string>) {
  const value = object(precondition, "precondition");
  if (precondition.kind === "SOURCE_STATE_MATCH") {
    exactKeys(value, ["kind", "executionStateHash", "semanticStateHash"]);
    if (precondition.executionStateHash !== state.hashes.executionStateHash || precondition.semanticStateHash !== state.hashes.semanticStateHash) throw new Error("PLAN_SOURCE_STATE_MISMATCH");
  } else if (precondition.kind === "EVIDENCE_PRESENT") {
    exactKeys(value, ["kind", "evidenceRef"]);
    if (!evidenceRefs.has(precondition.evidenceRef as never)) throw new Error("PLAN_EVIDENCE_NOT_CURRENT");
  } else if (precondition.kind === "CONTROL_ACTIONABLE") {
    exactKeys(value, ["kind", "controlId", "capability"]);
    if (!controlIds.has(precondition.controlId)) throw new Error("PLAN_CONTROL_NOT_CURRENT");
  } else if (precondition.kind === "SURFACE_CURRENT") {
    exactKeys(value, ["kind", "surfaceId", "formFingerprint"]);
    const surface = state.surfaces.find((candidate) => candidate.surfaceId === precondition.surfaceId);
    if (!surfaceIds.has(precondition.surfaceId) || surface?.formFingerprint !== precondition.formFingerprint || !surface.active) throw new Error("PLAN_SURFACE_NOT_CURRENT");
  } else if (precondition.kind === "SESSION_AUTH") {
    exactKeys(value, ["kind", "oneOf"]);
    if (!precondition.oneOf.some((candidate) => candidate === state.session.auth)) throw new Error("PLAN_SESSION_AUTH_MISMATCH");
  } else if (precondition.kind === "BLOCKER_ABSENT") {
    exactKeys(value, ["kind", "blocker"]);
    if (state.blockers.some((blocker) => blocker.code === precondition.blocker)) throw new Error("PLAN_BLOCKER_PRESENT");
  } else throw new Error("PLAN_PRECONDITION_INVALID");
}

function validatePostcondition(postcondition: PlanPostcondition, state: StructuredPageState, controlIds: Set<string>) {
  const value = object(postcondition, "postcondition");
  if (postcondition.kind === "CONTROL_COMPLETION") {
    exactKeys(value, ["kind", "controlId", "oneOf"]);
    if (!controlIds.has(postcondition.controlId) || !postcondition.oneOf.length) throw new Error("PLAN_POSTCONDITION_INVALID");
  } else if (postcondition.kind === "LOCATION_PATH_CLASS" || postcondition.kind === "PAGE_KIND" || postcondition.kind === "EMAIL_VERIFICATION_STATE") {
    exactKeys(value, ["kind", "oneOf"]);
    if (!postcondition.oneOf.length) throw new Error("PLAN_POSTCONDITION_INVALID");
  } else if (postcondition.kind === "SURFACE_READY") {
    exactKeys(value, ["kind", "role", "commitAvailable"]);
    if (postcondition.commitAvailable !== true) throw new Error("PLAN_POSTCONDITION_INVALID");
  } else if (postcondition.kind === "SESSION_AUTH") {
    exactKeys(value, ["kind", "expected"]);
    if (postcondition.expected !== "CLEAN_LOGIN_VERIFIED") throw new Error("PLAN_POSTCONDITION_INVALID");
  } else if (postcondition.kind === "PLACEMENT_PERSISTENCE") {
    exactKeys(value, ["kind", "expected"]);
    if (postcondition.expected !== "PROVEN") throw new Error("PLAN_POSTCONDITION_INVALID");
  } else if (postcondition.kind === "MATERIAL_SEMANTIC_CHANGE") {
    exactKeys(value, ["kind", "previousSemanticStateHash"]);
    if (postcondition.previousSemanticStateHash !== state.hashes.semanticStateHash) throw new Error("PLAN_POSTCONDITION_INVALID");
  } else throw new Error("PLAN_POSTCONDITION_INVALID");
}

function assertAcyclic(nodeIds: string[], edges: TypedExecutionPlan["edges"]) {
  const outgoing = new Map<string, string[]>();
  for (const edge of edges) outgoing.set(edge.from, [...(outgoing.get(edge.from) ?? []), edge.to]);
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const visit = (nodeId: string) => {
    if (visiting.has(nodeId)) throw new Error("PLAN_GRAPH_CYCLE");
    if (visited.has(nodeId)) return;
    visiting.add(nodeId);
    for (const next of outgoing.get(nodeId) ?? []) visit(next);
    visiting.delete(nodeId);
    visited.add(nodeId);
  };
  for (const nodeId of nodeIds) visit(nodeId);
}

function object(value: unknown, name: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`PLAN_${name.toUpperCase()}_INVALID`);
  return value as Record<string, unknown>;
}

function exactKeys(value: Record<string, unknown>, keys: string[]) {
  if (canonicalJson(Object.keys(value).sort()) !== canonicalJson([...keys].sort())) throw new Error("PLAN_SCHEMA_INVALID");
}

function boundedOpaque(value: unknown, name: string) {
  if (typeof value !== "string" || !/^[A-Za-z0-9][A-Za-z0-9:._/-]{0,255}$/u.test(value)) throw new Error(`PLAN_${name.toUpperCase()}_INVALID`);
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.entries(value as Record<string, unknown>).sort(([left], [right]) => left.localeCompare(right)).map(([key, child]) => `${JSON.stringify(key)}:${canonicalJson(child)}`).join(",")}}`;
  return JSON.stringify(value);
}

function deepFreeze<Value>(value: Value): Value {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child);
  }
  return value;
}
