import type { Hash, StructuredPageState } from "./structured-page-state.js";

export type GoalCapabilityId =
  | "BROWSER_OBSERVE_CURRENT"
  | "BROWSER_NAVIGATE_CURRENT"
  | "BROWSER_ACTIVATE_CURRENT"
  | "BROWSER_BACKTRACK"
  | "BROWSER_REOBSERVE"
  | "USE_EXISTING_ACCOUNT"
  | "REQUEST_FRESH_REGISTRATION"
  | "BIND_CREDENTIAL"
  | "CLEAN_LOGIN"
  | "WAIT_FOR_EMAIL_ARTIFACT"
  | "APPLY_EMAIL_OTP"
  | "OPEN_EMAIL_MAGIC_LINK"
  | "SOLVE_CURRENT_CAPTCHA"
  | "DISCOVER_PLACEMENT_SURFACE"
  | "FILL_TARGET_LINK"
  | "COMMIT_PLACEMENT"
  | "VERIFY_PLACEMENT_PERSISTENCE"
  | "VERIFY_PUBLIC_ANONYMOUSLY";

export const GOAL_CAPABILITY_IDS: readonly GoalCapabilityId[] = Object.freeze([
  "BROWSER_OBSERVE_CURRENT", "BROWSER_NAVIGATE_CURRENT", "BROWSER_ACTIVATE_CURRENT", "BROWSER_BACKTRACK", "BROWSER_REOBSERVE",
  "USE_EXISTING_ACCOUNT", "REQUEST_FRESH_REGISTRATION", "BIND_CREDENTIAL", "CLEAN_LOGIN",
  "WAIT_FOR_EMAIL_ARTIFACT", "APPLY_EMAIL_OTP", "OPEN_EMAIL_MAGIC_LINK", "SOLVE_CURRENT_CAPTCHA",
  "DISCOVER_PLACEMENT_SURFACE", "FILL_TARGET_LINK", "COMMIT_PLACEMENT", "VERIFY_PLACEMENT_PERSISTENCE", "VERIFY_PUBLIC_ANONYMOUSLY",
]);

export type GoalCapabilityDescriptor = Readonly<{
  id: GoalCapabilityId;
  availability: "AVAILABLE" | "NOT_CURRENT" | "POLICY_BLOCKED" | "UNSUPPORTED";
  effect: "READONLY" | "BROKER" | "MUTATION" | "VERIFICATION";
  invocation: "ACTION_CATALOG" | "CAPABILITY_NODE" | "RUNTIME_TRANSITION";
  executionOwner: "RUNTIME" | "PUBLIC_VERIFIER";
  grantsAuthority: false;
  currentActionIds: string[];
}>;

export type GoalCapabilityCatalog = Readonly<{
  schemaVersion: "goal-capability-catalog/v1";
  goal: "VERIFIED_PUBLIC";
  capabilities: GoalCapabilityDescriptor[];
}>;

export type GoalCapabilityContext = Readonly<{
  allowedEffects: "READONLY" | "LIVE";
  workKind: "OBSERVE_CURRENT_STATE" | "CLEAN_LOGIN" | "REGISTER" | "VERIFY_EMAIL" | "PLACE" | "VERIFY_PUBLIC" | "RECONCILE";
  blockers: StructuredPageState["blockers"][number]["code"][];
  currentActionIds: string[];
  existingAccount: "AVAILABLE" | "REJECTED" | "NONE";
  freshRegistration: boolean;
  emailVerification: "NONE" | "OTP" | "MAGIC_LINK" | "PENDING";
  captcha: "NONE" | "SUPPORTED_AND_ALLOWED" | "SUPPORTED_POLICY_BLOCKED" | "UNSUPPORTED";
  accountProven: boolean;
  placementSurface: boolean;
  placementPersisted: boolean;
}>;

export type SemanticTransition = Readonly<{
  fromSemanticStateHash: Hash;
  actionId: string;
  semanticFamily: string;
  toSemanticStateHash: Hash;
  outcome: "PROGRESS" | "NO_PROGRESS" | "REENTRY" | "BLOCKED";
}>;

export type SemanticExplorationMemory = Readonly<{
  schemaVersion: "semantic-exploration-memory/v1";
  visitedStateHashes: Hash[];
  transitions: SemanticTransition[];
  limits: Readonly<{ maxStates: number; maxTransitions: number; maxReplans: number; maxBrokerRequests: number }>;
  excludedActionIds?: string[];
  exhausted?: boolean;
}>;

export function buildGoalCapabilityCatalog(input: GoalCapabilityContext): GoalCapabilityCatalog {
  const live = input.allowedEffects === "LIVE";
  const actionAvailability = input.currentActionIds.length ? "AVAILABLE" : "NOT_CURRENT";
  const capabilities: GoalCapabilityDescriptor[] = [
    capability("BROWSER_OBSERVE_CURRENT", "AVAILABLE", "READONLY"),
    capability("BROWSER_NAVIGATE_CURRENT", actionAvailability, "READONLY", input.currentActionIds),
    capability("BROWSER_ACTIVATE_CURRENT", actionAvailability, "READONLY", input.currentActionIds),
    capability("BROWSER_BACKTRACK", "AVAILABLE", "READONLY"),
    capability("BROWSER_REOBSERVE", "AVAILABLE", "READONLY"),
    capability("USE_EXISTING_ACCOUNT", input.existingAccount === "AVAILABLE" ? "AVAILABLE" : "NOT_CURRENT", "BROKER"),
    capability("REQUEST_FRESH_REGISTRATION", input.freshRegistration && live ? "AVAILABLE" : input.freshRegistration ? "POLICY_BLOCKED" : "NOT_CURRENT", "BROKER"),
    capability("BIND_CREDENTIAL", live && (input.existingAccount === "AVAILABLE" || input.freshRegistration) ? "AVAILABLE" : live ? "NOT_CURRENT" : "POLICY_BLOCKED", "BROKER"),
    capability("CLEAN_LOGIN", live && input.existingAccount !== "NONE" ? "AVAILABLE" : live ? "NOT_CURRENT" : "POLICY_BLOCKED", "MUTATION"),
    capability("WAIT_FOR_EMAIL_ARTIFACT", input.emailVerification === "PENDING" && live ? "AVAILABLE" : live ? "NOT_CURRENT" : "POLICY_BLOCKED", "BROKER"),
    capability("APPLY_EMAIL_OTP", input.emailVerification === "OTP" && live ? "AVAILABLE" : live ? "NOT_CURRENT" : "POLICY_BLOCKED", "MUTATION"),
    capability("OPEN_EMAIL_MAGIC_LINK", input.emailVerification === "MAGIC_LINK" && live ? "AVAILABLE" : live ? "NOT_CURRENT" : "POLICY_BLOCKED", "MUTATION"),
    capability("SOLVE_CURRENT_CAPTCHA", captchaAvailability(input, live), "BROKER"),
    capability("DISCOVER_PLACEMENT_SURFACE", input.accountProven ? "AVAILABLE" : "NOT_CURRENT", "READONLY"),
    capability("FILL_TARGET_LINK", input.accountProven && input.placementSurface ? "AVAILABLE" : "NOT_CURRENT", "READONLY"),
    capability("COMMIT_PLACEMENT", input.accountProven && input.placementSurface && live ? "AVAILABLE" : live ? "NOT_CURRENT" : "POLICY_BLOCKED", "MUTATION"),
    capability("VERIFY_PLACEMENT_PERSISTENCE", input.placementSurface ? "AVAILABLE" : "NOT_CURRENT", "VERIFICATION"),
    capability("VERIFY_PUBLIC_ANONYMOUSLY", input.placementPersisted ? "AVAILABLE" : "NOT_CURRENT", "VERIFICATION", [], "PUBLIC_VERIFIER"),
  ];
  return freeze({ schemaVersion: "goal-capability-catalog/v1", goal: "VERIFIED_PUBLIC", capabilities });
}

export function rememberSemanticTransition(memory: SemanticExplorationMemory, transition: SemanticTransition): SemanticExplorationMemory {
  const transitions = [...memory.transitions.filter((item) => transitionKey(item) !== transitionKey(transition)), transition].slice(-memory.limits.maxTransitions);
  const visitedStateHashes = [...new Set([...memory.visitedStateHashes, transition.fromSemanticStateHash, transition.toSemanticStateHash])].slice(-memory.limits.maxStates);
  const excludedActionIds = [...new Set(transitions.filter((item) => item.outcome !== "PROGRESS").map((item) => item.actionId))].sort();
  return freeze({
    schemaVersion: "semantic-exploration-memory/v1",
    visitedStateHashes,
    transitions,
    limits: memory.limits,
    excludedActionIds,
    exhausted: visitedStateHashes.length >= memory.limits.maxStates || transitions.length >= memory.limits.maxTransitions,
  });
}

function captchaAvailability(input: GoalCapabilityContext, live: boolean): GoalCapabilityDescriptor["availability"] {
  if (!input.blockers.includes("CAPTCHA") || input.captcha === "NONE") return "NOT_CURRENT";
  if (!live || input.captcha === "SUPPORTED_POLICY_BLOCKED") return "POLICY_BLOCKED";
  return input.captcha === "SUPPORTED_AND_ALLOWED" ? "AVAILABLE" : "UNSUPPORTED";
}

function capability(
  id: GoalCapabilityId,
  availability: GoalCapabilityDescriptor["availability"],
  effect: GoalCapabilityDescriptor["effect"],
  currentActionIds: string[] = [],
  executionOwner: GoalCapabilityDescriptor["executionOwner"] = "RUNTIME",
): GoalCapabilityDescriptor {
  return { id, availability, effect, invocation: capabilityInvocation(id), executionOwner, grantsAuthority: false, currentActionIds: [...currentActionIds] };
}

function capabilityInvocation(id: GoalCapabilityId): GoalCapabilityDescriptor["invocation"] {
  if (["USE_EXISTING_ACCOUNT", "REQUEST_FRESH_REGISTRATION", "SOLVE_CURRENT_CAPTCHA"].includes(id)) return "CAPABILITY_NODE";
  if (["BROWSER_NAVIGATE_CURRENT", "BROWSER_ACTIVATE_CURRENT", "DISCOVER_PLACEMENT_SURFACE", "FILL_TARGET_LINK", "COMMIT_PLACEMENT"].includes(id)) return "ACTION_CATALOG";
  return "RUNTIME_TRANSITION";
}

function transitionKey(transition: SemanticTransition) {
  return `${transition.fromSemanticStateHash}\u0000${transition.actionId}\u0000${transition.toSemanticStateHash}`;
}

function freeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value as Record<string, unknown>)) freeze(child);
  }
  return value;
}
