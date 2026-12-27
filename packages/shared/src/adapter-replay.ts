import { createHash } from "node:crypto";
import {
  DeterministicExecutor,
  type PageExecutionAdapter,
  type PlanPostcondition,
  type TaskNode,
  type TypedExecutionPlan,
  validateTypedExecutionPlan,
} from "./typed-execution-plan.js";
import { parseCanonicalStructuredPageState, type StructuredPageState } from "./structured-page-state.js";
import type { GoalCapabilityId } from "./goal-directed-capabilities.js";

export type AdapterReplayStep = Readonly<
  | { kind: "ACTION"; planType: TypedExecutionPlan["planType"]; semanticFamily: string; tool: StructuredPageState["actions"][number]["tool"]; derivedIntent: StructuredPageState["actions"][number]["derivedIntent"]; valueRef: StructuredPageState["actions"][number]["valueRef"]; navigationLabel: string | null; navigationPathClass: StructuredPageState["site"]["location"]["pathClass"] | null }
  | { kind: "CAPABILITY"; planType: TypedExecutionPlan["planType"]; capabilityId: GoalCapabilityId }
>;

export type AdapterReplayRoute = Readonly<{
  schemaVersion: "adapter-replay-route/v1";
  domain: string;
  steps: AdapterReplayStep[];
}>;

export interface FreshAdapterReplaySession extends PageExecutionAdapter {
  readonly freshContext: true;
  observe(): Promise<StructuredPageState>;
  verifyPublicAnonymously(): Promise<Readonly<{ status: "VERIFIED_PUBLIC" | "NOT_VERIFIED"; evidenceRef: string | null }>>;
  close(): Promise<void>;
}

export type FreshAdapterReplayResult = Readonly<{
  status: "PASS" | "FAIL";
  aiCalls: 0;
  stepsExecuted: number;
  publicEvidenceRef: string | null;
  reason: string | null;
}>;

export function compileAdapterReplayRoute(input: Readonly<{
  domain: string;
  records: ReadonlyArray<Readonly<{ plan: TypedExecutionPlan; sourceState: StructuredPageState }>>;
}>): AdapterReplayRoute {
  const domain = canonicalDomain(input.domain);
  const steps: AdapterReplayStep[] = [];
  for (const record of input.records) {
    const state = parseCanonicalStructuredPageState(record.sourceState);
    if (state.site.canonicalHost !== domain) throw new Error("ADAPTER_REPLAY_DOMAIN_MISMATCH");
    const plan = validateTypedExecutionPlan(record.plan, state);
    for (const node of plan.nodes) {
      if (node.kind === "STOP") throw new Error("ADAPTER_REPLAY_STOP_NODE_INVALID");
      if (node.kind === "BOUNDARY") continue;
      if (node.kind === "CAPABILITY_REQUEST") {
        steps.push({ kind: "CAPABILITY", planType: plan.planType, capabilityId: node.capabilityId });
        continue;
      }
      const action = state.actions.find((candidate) => candidate.actionId === node.actionId);
      if (!action) throw new Error("ADAPTER_REPLAY_ACTION_NOT_CURRENT");
      steps.push({
        kind: "ACTION",
        planType: plan.planType,
        semanticFamily: action.semanticFamily,
        tool: action.tool,
        derivedIntent: action.derivedIntent,
        valueRef: action.valueRef,
        navigationLabel: action.navigation?.semanticLabel ?? null,
        navigationPathClass: action.navigation?.pathClass ?? null,
      });
    }
  }
  if (!steps.length) throw new Error("ADAPTER_REPLAY_ROUTE_EMPTY");
  return freeze({ schemaVersion: "adapter-replay-route/v1", domain, steps });
}

export class FreshAdapterReplayExecutor {
  constructor(private readonly openFreshSession: () => Promise<FreshAdapterReplaySession>) {}

  async execute(route: AdapterReplayRoute): Promise<FreshAdapterReplayResult> {
    const session = await this.openFreshSession();
    if (session.freshContext !== true) throw new Error("ADAPTER_REPLAY_FRESH_CONTEXT_REQUIRED");
    let stepsExecuted = 0;
    try {
      for (const [index, template] of route.steps.entries()) {
        const state = parseCanonicalStructuredPageState(await session.observe());
        if (state.site.canonicalHost !== canonicalDomain(route.domain)) return result("FAIL", stepsExecuted, null, "DOMAIN_MISMATCH");
        const node = bindNode(template, state, index);
        const plan = singleNodePlan(node, state, index, template.planType);
        const execution = await new DeterministicExecutor().execute(plan, state, session);
        if (execution.replanRequired) return result("FAIL", stepsExecuted, null, execution.replanReason ?? "REPLAY_STEP_FAILED");
        stepsExecuted += 1;
      }
      const terminal = await session.verifyPublicAnonymously();
      return terminal.status === "VERIFIED_PUBLIC" && terminal.evidenceRef
        ? result("PASS", stepsExecuted, terminal.evidenceRef, null)
        : result("FAIL", stepsExecuted, null, "PUBLIC_ORACLE_FAILED");
    } finally {
      await session.close();
    }
  }
}

function bindNode(template: AdapterReplayStep, state: StructuredPageState, index: number): TaskNode {
  const postcondition: PlanPostcondition = { kind: "MATERIAL_SEMANTIC_CHANGE", previousSemanticStateHash: state.hashes.semanticStateHash };
  if (template.kind === "CAPABILITY") return { nodeId: `replay-${index + 1}`, kind: "CAPABILITY_REQUEST", capabilityId: template.capabilityId, preconditions: sourcePrecondition(state), postcondition };
  const matches = state.actions.filter((action) => action.semanticFamily === template.semanticFamily
    && action.tool === template.tool
    && action.derivedIntent === template.derivedIntent
    && action.valueRef === template.valueRef
    && (action.navigation?.semanticLabel ?? null) === template.navigationLabel
    && (action.navigation?.pathClass ?? null) === template.navigationPathClass);
  if (matches.length !== 1) throw new Error(matches.length ? "ADAPTER_REPLAY_ACTION_AMBIGUOUS" : "ADAPTER_REPLAY_ACTION_MISSING");
  return { nodeId: `replay-${index + 1}`, kind: "BROWSER_ACTION", actionId: matches[0]!.actionId, preconditions: sourcePrecondition(state), postcondition };
}

function sourcePrecondition(state: StructuredPageState) {
  return [{ kind: "SOURCE_STATE_MATCH" as const, executionStateHash: state.hashes.executionStateHash, semanticStateHash: state.hashes.semanticStateHash }];
}

function singleNodePlan(node: TaskNode, state: StructuredPageState, index: number, planType: TypedExecutionPlan["planType"]): TypedExecutionPlan {
  return {
    schemaVersion: "typed-execution-plan/v1",
    planId: `fresh-replay:${digest({ index, observationId: state.observationId, node })}`,
    generation: index + 1,
    goal: "VERIFIED_PUBLIC",
    basedOn: { observationId: state.observationId, executionStateHash: state.hashes.executionStateHash, semanticStateHash: state.hashes.semanticStateHash },
    planType,
    nodes: [node], edges: [], exits: [{ from: node.nodeId, outcome: "REPLAN", when: ["APPLIED_PROGRESS", "DISPATCH_CONFIRMED"] }],
    limits: { maxNodes: 16, maxAiRepairs: 1, maxProviderRetries: 1 },
  };
}

function result(status: FreshAdapterReplayResult["status"], stepsExecuted: number, publicEvidenceRef: string | null, reason: string | null): FreshAdapterReplayResult {
  return freeze({ status, aiCalls: 0 as const, stepsExecuted, publicEvidenceRef, reason });
}

function canonicalDomain(value: string) {
  const result = value.trim().toLowerCase().replace(/^www\./u, "");
  if (!/^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/u.test(result)) throw new Error("ADAPTER_REPLAY_DOMAIN_INVALID");
  return result;
}
function digest(value: unknown) { return createHash("sha256").update(JSON.stringify(value)).digest("hex"); }
function freeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value as Record<string, unknown>)) freeze(child);
  }
  return value;
}
