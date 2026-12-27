import { describe, expect, it, vi } from "vitest";
import { computeStructuredPageStateHashes, toSafeAccessibleName, type StructuredPageState } from "./structured-page-state.js";
import { compileAdapterReplayRoute, FreshAdapterReplayExecutor } from "./adapter-replay.js";
import type { TypedExecutionPlan } from "./typed-execution-plan.js";

describe("fresh adapter replay", () => {
  it("rebinds a semantic route in a new context, uses no AI, and requires the public oracle", async () => {
    const source = pageState("source-obs", "/", "Create account", "/signup");
    const fresh = pageState("fresh-obs", "/", "Create account", "/signup");
    const reached = pageState("reached-obs", "/signup", "Profile settings", "/settings");
    const plan = oneActionPlan(source);
    const route = compileAdapterReplayRoute({ domain: "site.test", records: [{ plan, sourceState: source }] });
    expect(route.steps[0]).toMatchObject({ kind: "ACTION", planType: "GOAL" });
    let reboundActionId: string | null = null;
    const executeReadonly = vi.fn(async (input: { action: StructuredPageState["actions"][number] }) => { reboundActionId = input.action.actionId; return { outcome: "APPLIED_PROGRESS" as const, pageState: reached }; });
    const close = vi.fn(async () => undefined);
    const replay = await new FreshAdapterReplayExecutor(async () => ({
      freshContext: true,
      observe: async () => fresh,
      executeReadonly,
      dispatchMutation: async () => { throw new Error("unexpected mutation"); },
      verifyPublicAnonymously: async () => ({ status: "VERIFIED_PUBLIC", evidenceRef: "evidence:fresh-anonymous" }),
      close,
    })).execute(route);

    expect(replay).toEqual({ status: "PASS", aiCalls: 0, stepsExecuted: 1, publicEvidenceRef: "evidence:fresh-anonymous", reason: null });
    expect(executeReadonly).toHaveBeenCalledOnce();
    expect(reboundActionId).toBe(fresh.actions[0]!.actionId);
    expect(close).toHaveBeenCalledOnce();
  });

  it("fails closed when a fresh page has no unique semantic binding", async () => {
    const source = pageState("source-obs", "/", "Create account", "/signup");
    const route = compileAdapterReplayRoute({ domain: "site.test", records: [{ plan: oneActionPlan(source), sourceState: source }] });
    const missing = pageState("fresh-obs", "/", "Log in", "/login");
    await expect(new FreshAdapterReplayExecutor(async () => ({
      freshContext: true, observe: async () => missing,
      executeReadonly: async () => { throw new Error("must not execute"); },
      dispatchMutation: async () => { throw new Error("must not mutate"); },
      verifyPublicAnonymously: async () => ({ status: "NOT_VERIFIED", evidenceRef: null }),
      close: async () => undefined,
    })).execute(route)).rejects.toThrow("ADAPTER_REPLAY_ACTION_MISSING");
  });
});

function oneActionPlan(state: StructuredPageState): TypedExecutionPlan {
  const action = state.actions[0]!;
  return {
    schemaVersion: "typed-execution-plan/v1", planId: "plan-source", generation: 1, goal: "VERIFIED_PUBLIC",
    basedOn: { observationId: state.observationId, executionStateHash: state.hashes.executionStateHash, semanticStateHash: state.hashes.semanticStateHash },
    planType: "GOAL",
    nodes: [{ nodeId: "node-1", kind: "BROWSER_ACTION", actionId: action.actionId, preconditions: [{ kind: "SOURCE_STATE_MATCH", executionStateHash: state.hashes.executionStateHash, semanticStateHash: state.hashes.semanticStateHash }], postcondition: { kind: "MATERIAL_SEMANTIC_CHANGE", previousSemanticStateHash: state.hashes.semanticStateHash } }],
    edges: [], exits: [{ from: "node-1", outcome: "REPLAN", when: ["APPLIED_PROGRESS"] }],
    limits: { maxNodes: 16, maxAiRepairs: 1, maxProviderRetries: 1 },
  };
}

function pageState(observationId: string, path: string, label: string, targetPath: string): StructuredPageState {
  const evidenceRef = `ev:${"e".repeat(64)}` as const;
  const actionId = `action-${observationId}`;
  const body: Omit<StructuredPageState, "hashes"> = {
    schemaVersion: "structured-page-state/v1", observationId, capturedAt: "2026-08-18T04:00:00.000Z",
    site: { siteId: "site-1", canonicalHost: "site.test", location: { scheme: "https", origin: "https://site.test", path, pathClass: path === "/" ? "ROOT" : "REGISTER", queryKeys: [] } },
    stage: "OBSERVING", page: { kind: "UNKNOWN", frameworkHints: [], dialogs: [] },
    session: { contextGeneration: 1, mode: "ANONYMOUS", credentialPath: "NONE", auth: "UNPROVEN", emailVerification: "NOT_REQUIRED" },
    surfaces: [], controls: [],
    actions: [{ actionId, tool: "NAVIGATE", controlId: null, navigationRef: evidenceRef, navigation: { semanticLabel: toSafeAccessibleName(label)!, path: targetPath, pathClass: targetPath.includes("signup") ? "REGISTER" : "SETTINGS", sameOrigin: true }, valueRef: null, semanticFamily: `NAVIGATION:${targetPath.includes("signup") ? "REGISTER" : "SETTINGS"}`, derivedIntent: "NAVIGATION", evidenceRefs: [evidenceRef] }],
    blockers: [], progress: { businessCheckpoint: "OBSERVING", completedSemanticActions: [], failedTransitionIds: [], materialTransition: false, registrationSubmitOutcome: "NOT_ATTEMPTED", placementPersistence: "NOT_STARTED" },
    evidence: [{ ref: evidenceRef, class: "DOM", digest: `sha256:${"d".repeat(64)}` }],
  };
  return { ...body, hashes: computeStructuredPageStateHashes(body, null) };
}
