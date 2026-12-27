import type { PlatformModelPort, PlatformModelRequest, PlatformModelResult } from "../../../api/src/platform/platform-model-port";

/**
 * DETERMINISTIC LOGIN-PLAN MODEL STUB (W3E). Deterministic model stub; not real-model or real-site performance evidence.
 *
 * An opt-in PLATFORM_MODEL_PORT double for the loopback journey (the default stays refusingModelPort, which throws on
 * every call). It answers only the API planner's own typed decision request (operation AI_PLAN, schema
 * planning_decision_v1, platform-placement-fulfillment-planning.ts planWithModel) and derives its answer only from that
 * request: the bounded planner input (current actions with their tool, roles, navigation path class and intent) and
 * the schema's own actionId enum. It never sees or returns mail, links, tokens, codes or secrets; the journey scans
 * every request it received for the run's secret values.
 *
 * Decisions (the compact `{ kind: "ACTIONS", actionIds }` the planner materializes and validates into its typed plan):
 * - a current LOGIN form (a LOGIN_SUBMIT action): the login fills in identifier-then-password order, then the submit;
 * - otherwise, a GOAL plan in the ACCOUNT_ACQUISITION phase with exactly one navigation whose path class is LOGIN
 *   (the fixture root offers register and login links, which the deterministic planner leaves ambiguous): that link.
 * Anything else is refused with a thrown error, which the planner treats as a provider failure; every call is counted.
 */
export type LoginPlanStubCall = Readonly<{
  planType: string;
  goalPhase: string | null;
  pageKind: string | null;
  decision: "LOGIN_NAVIGATION" | "LOGIN_FORM" | "REFUSED";
  actionCount: number;
}>;

type PlannerAction = { actionId: string; tool: string; controlRole?: string; surfaceRole?: string; navigation?: { pathClass?: string }; valueRef?: string; derivedIntent?: string };

const LOGIN_FILL_ORDER = ["LOGIN_IDENTIFIER", "EMAIL", "USERNAME", "PASSWORD"];

export function deterministicLoginPlanModelPort() {
  const calls: LoginPlanStubCall[] = [];
  const requests: string[] = [];
  const port: PlatformModelPort = {
    async generate(request: PlatformModelRequest): Promise<PlatformModelResult> {
      requests.push(`${request.system}\n${request.input}\n${JSON.stringify(request.schema)}`);
      const input = safeJson(request.input) as { planType?: string; currentState?: { goalPhase?: string; pageKind?: string; actions?: PlannerAction[] } } | null;
      const planType = String(input?.planType ?? "unknown");
      const goalPhase = input?.currentState?.goalPhase ?? null;
      const pageKind = input?.currentState?.pageKind ?? null;
      const allowed = new Set(schemaActionIds(request.schema));
      const decided = request.context.operation === "AI_PLAN" && request.schemaName === "planning_decision_v1" && input
        ? decide(planType, goalPhase, input.currentState?.actions ?? [])
        : null;
      if (!decided || !decided.actionIds.length || decided.actionIds.some((id) => !allowed.has(id))) {
        calls.push(Object.freeze({ planType, goalPhase, pageKind, decision: "REFUSED", actionCount: 0 }));
        throw new Error("TEST_LOGIN_PLAN_STUB_NO_DETERMINISTIC_DECISION");
      }
      calls.push(Object.freeze({ planType, goalPhase, pageKind, decision: decided.decision, actionCount: decided.actionIds.length }));
      return { value: { kind: "ACTIONS", actionIds: decided.actionIds }, model: "deterministic-login-plan-stub", inputTokens: 0, outputTokens: 0, costUsd: 0, durationMs: 0 };
    },
  };
  return {
    port,
    calls: () => calls.length,
    /** Planner type, phase, page kind and the decision kind per call (no action ids, no page text). */
    decisions: () => [...calls],
    /** Every request this stub received, for the journey's leak scan. In memory only. */
    serialized: () => requests.join("\n"),
  };
}

function decide(planType: string, goalPhase: string | null, actions: ReadonlyArray<PlannerAction>) {
  const submits = actions.filter((action) => action.derivedIntent === "LOGIN_SUBMIT");
  if (submits.length === 1) {
    const fills = LOGIN_FILL_ORDER.map((role) => actions.filter((action) => action.tool === "FILL" && action.derivedIntent === "NON_MUTATING_CONTROL" && action.surfaceRole === "LOGIN" && (action.controlRole === role)));
    if (fills.some((choices) => choices.length > 1)) return null;
    const ordered = fills.flat();
    if (!ordered.some((action) => action.controlRole === "PASSWORD")) return null;
    return { decision: "LOGIN_FORM" as const, actionIds: [...ordered.map((action) => action.actionId), submits[0]!.actionId] };
  }
  if (planType !== "GOAL" || goalPhase !== "ACCOUNT_ACQUISITION") return null;
  const logins = actions.filter((action) => action.derivedIntent === "NAVIGATION" && action.navigation?.pathClass === "LOGIN");
  return logins.length === 1 ? { decision: "LOGIN_NAVIGATION" as const, actionIds: [logins[0]!.actionId] } : null;
}

function schemaActionIds(schema: Record<string, unknown>): string[] {
  const actionIds = (schema.properties as { actionIds?: { items?: { enum?: unknown } } } | undefined)?.actionIds;
  return Array.isArray(actionIds?.items?.enum) ? actionIds!.items!.enum.map(String) : [];
}

function safeJson(value: string): unknown {
  try { return JSON.parse(value); } catch { return null; }
}
