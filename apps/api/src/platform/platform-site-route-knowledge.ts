import type { StructuredPageState } from "@veriflow/shared";

export type SiteRouteKnowledge = Readonly<{
  schemaVersion: "site-route-knowledge/v1";
  mode: "ROUTE_LEARNING" | "ROUTE_REPLAY";
  nextGoal: "ACCOUNT_ACQUISITION" | "AUTHENTICATED_RESEARCH" | "PLACEMENT_DISCOVERY" | "PUBLIC_VERIFICATION" | "COMPLETE";
  durableProgress: Readonly<{
    milestone: string;
    accountRoute: string | null;
    accountState: string;
    placementState: string;
  }>;
  routeCoverage: Readonly<{
    register: boolean;
    login: boolean;
    placement: boolean;
  }>;
  exploredSemanticStates: number;
  provedSemanticFamilies: readonly string[];
  rejectedCurrentTransitions: readonly Readonly<{
    semanticFamily: string;
    outcome: "NO_PROGRESS" | "REENTRY" | "BLOCKED";
  }>[];
}>;

type RouteContractProjection = Readonly<{
  planningMode?: "STAGED";
  entrypoints?: Readonly<Partial<Record<"register" | "login" | "placement", string>>>;
  routes?: Readonly<Partial<Record<"GOAL" | "REGISTRATION" | "LOGIN" | "PLACEMENT" | "REPAIR", readonly unknown[]>>>;
}>;

type SemanticTransitionProjection = Readonly<{
  fromSemanticStateHash: string;
  toSemanticStateHash: string;
  semanticFamily: string;
  outcome: "PROGRESS" | "NO_PROGRESS" | "REENTRY" | "BLOCKED";
}>;

export function projectSiteRouteKnowledge(input: Readonly<{
  currentState: StructuredPageState;
  durableState: Readonly<{
    milestone: string;
    accountRoute: string | null;
    accountState: string;
    placementState: string;
  }>;
  routeContract?: RouteContractProjection | null;
  transitions: readonly SemanticTransitionProjection[];
}>): SiteRouteKnowledge {
  const coverage = {
    register: Boolean(input.routeContract?.entrypoints?.register && input.routeContract.routes?.REGISTRATION?.length),
    login: Boolean(input.routeContract?.entrypoints?.login && input.routeContract.routes?.LOGIN?.length),
    placement: Boolean(input.routeContract?.entrypoints?.placement && input.routeContract.routes?.PLACEMENT?.length),
  };
  const explored = new Set<string>([input.currentState.hashes.semanticStateHash]);
  const proved = new Set<string>();
  const rejected: SiteRouteKnowledge["rejectedCurrentTransitions"][number][] = [];
  for (const transition of input.transitions) {
    explored.add(transition.fromSemanticStateHash);
    explored.add(transition.toSemanticStateHash);
    if (transition.outcome === "PROGRESS") proved.add(transition.semanticFamily);
    else if (transition.fromSemanticStateHash === input.currentState.hashes.semanticStateHash) {
      rejected.push({ semanticFamily: transition.semanticFamily, outcome: transition.outcome });
    }
  }
  const nextGoal = routeNextGoal(input.currentState, input.durableState);
  const routeComplete = coverage.placement
    && (input.durableState.accountRoute === "ACCOUNTLESS" || coverage.login)
    && input.routeContract?.planningMode !== "STAGED";
  return Object.freeze({
    schemaVersion: "site-route-knowledge/v1",
    mode: routeComplete ? "ROUTE_REPLAY" : "ROUTE_LEARNING",
    nextGoal,
    durableProgress: Object.freeze({
      milestone: input.durableState.milestone,
      accountRoute: input.durableState.accountRoute,
      accountState: input.durableState.accountState,
      placementState: input.durableState.placementState,
    }),
    routeCoverage: Object.freeze(coverage),
    exploredSemanticStates: Math.min(explored.size, 256),
    provedSemanticFamilies: Object.freeze([...proved].slice(-16)),
    rejectedCurrentTransitions: Object.freeze(rejected.slice(-12)),
  });
}

function routeNextGoal(
  state: StructuredPageState,
  durable: Readonly<{ accountState: string; placementState: string }>,
): SiteRouteKnowledge["nextGoal"] {
  if (durable.placementState === "VERIFIED_PUBLIC") return "COMPLETE";
  if (durable.placementState === "PERSISTED" || state.progress.placementPersistence === "PROVEN") return "PUBLIC_VERIFICATION";
  if (state.session.auth === "CLEAN_LOGIN_VERIFIED" || durable.accountState === "ACCOUNT_PROVEN") return "PLACEMENT_DISCOVERY";
  if (["REGISTERED", "VERIFICATION_REQUIRED", "VERIFIED", "CLEAN_LOGIN_VERIFIED"].includes(durable.accountState)) return "AUTHENTICATED_RESEARCH";
  return "ACCOUNT_ACQUISITION";
}
