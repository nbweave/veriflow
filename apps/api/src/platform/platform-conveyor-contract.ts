export const PLATFORM_EXECUTION_SCOPES = [
  "FULL_FLOW",
  "REGISTRATION_ONLY",
  "ACCOUNT_PROOF",
  "ANONYMOUS_READONLY_RESEARCH",
  "EXISTING_ACCOUNT_READONLY_DISCOVERY"
] as const;

export type PlatformExecutionScope = typeof PLATFORM_EXECUTION_SCOPES[number];

export const PLACEMENT_CONVEYOR_OUTCOMES = [
  "VERIFIED_PUBLIC",
  "HUMAN_ASSISTED",
  "REGISTRATION_COMPLETE",
  "ACCOUNT_PROVEN",
  "READONLY_DISCOVERY_COMPLETE",
  "HUMAN_REQUIRED",
  "POLICY_BLOCKED",
  "REGISTRATION_FAILED",
  "LOGIN_FAILED",
  "PLACEMENT_FAILED",
  "VERIFICATION_FAILED",
  "BUDGET_EXHAUSTED",
  "UNSUPPORTED",
  "INTERNAL_ERROR"
] as const;

export type PlacementConveyorOutcome = typeof PLACEMENT_CONVEYOR_OUTCOMES[number];
export type PlacementConveyorRoute = "KNOWN" | "UNKNOWN" | "REJECTED";
export type PlacementExecutionFence = Readonly<{ leaseOwner: string; leaseGeneration: number }>;

export const PLACEMENT_CONVEYOR_SUCCESS_OUTCOMES = [
  "VERIFIED_PUBLIC",
  "REGISTRATION_COMPLETE",
  "ACCOUNT_PROVEN",
  "READONLY_DISCOVERY_COMPLETE"
] as const satisfies readonly PlacementConveyorOutcome[];

export type PlatformExecutionScopeContract = Readonly<{
  minimumDomains: number;
  maximumDomains: number;
  existingAccountMinimumDomains: number;
  maxPlacementMutations: 0 | 1;
  requiresExistingAccount: boolean;
  allowsExistingAccount: boolean;
  allowsFreshRegistration: boolean;
  researchRoutes: readonly Exclude<PlacementConveyorRoute, "REJECTED">[];
  successOutcome: typeof PLACEMENT_CONVEYOR_SUCCESS_OUTCOMES[number];
}>;

export const PLATFORM_EXECUTION_SCOPE_MATRIX: Readonly<Record<PlatformExecutionScope, PlatformExecutionScopeContract>> = Object.freeze({
  FULL_FLOW: Object.freeze({ minimumDomains: 1, maximumDomains: 20, existingAccountMinimumDomains: 1, maxPlacementMutations: 1, requiresExistingAccount: false, allowsExistingAccount: true, allowsFreshRegistration: true, researchRoutes: ["UNKNOWN"] as const, successOutcome: "VERIFIED_PUBLIC" }),
  REGISTRATION_ONLY: Object.freeze({ minimumDomains: 1, maximumDomains: 3, existingAccountMinimumDomains: 1, maxPlacementMutations: 0, requiresExistingAccount: false, allowsExistingAccount: false, allowsFreshRegistration: true, researchRoutes: ["UNKNOWN"] as const, successOutcome: "REGISTRATION_COMPLETE" }),
  ACCOUNT_PROOF: Object.freeze({ minimumDomains: 1, maximumDomains: 3, existingAccountMinimumDomains: 1, maxPlacementMutations: 0, requiresExistingAccount: false, allowsExistingAccount: true, allowsFreshRegistration: true, researchRoutes: ["UNKNOWN"] as const, successOutcome: "ACCOUNT_PROVEN" }),
  ANONYMOUS_READONLY_RESEARCH: Object.freeze({ minimumDomains: 1, maximumDomains: 20, existingAccountMinimumDomains: 1, maxPlacementMutations: 0, requiresExistingAccount: false, allowsExistingAccount: false, allowsFreshRegistration: false, researchRoutes: ["UNKNOWN"] as const, successOutcome: "READONLY_DISCOVERY_COMPLETE" }),
  EXISTING_ACCOUNT_READONLY_DISCOVERY: Object.freeze({ minimumDomains: 1, maximumDomains: 20, existingAccountMinimumDomains: 1, maxPlacementMutations: 0, requiresExistingAccount: true, allowsExistingAccount: true, allowsFreshRegistration: false, researchRoutes: ["UNKNOWN", "KNOWN"] as const, successOutcome: "READONLY_DISCOVERY_COMPLETE" })
});

const SUCCESS = new Set<PlacementConveyorOutcome>(PLACEMENT_CONVEYOR_SUCCESS_OUTCOMES);
const RETRYABLE = new Set<PlacementConveyorOutcome>(["REGISTRATION_FAILED", "LOGIN_FAILED", "PLACEMENT_FAILED", "VERIFICATION_FAILED", "BUDGET_EXHAUSTED", "INTERNAL_ERROR"]);

export function executionScopeContract(scope: PlatformExecutionScope) { return PLATFORM_EXECUTION_SCOPE_MATRIX[scope]; }
export function normalizeExecutionScope(value: unknown): PlatformExecutionScope {
  if (value === undefined) return "FULL_FLOW";
  if (typeof value === "string" && PLATFORM_EXECUTION_SCOPES.includes(value as PlatformExecutionScope)) return value as PlatformExecutionScope;
  throw new Error("EXECUTION_SCOPE_INVALID");
}
export function isConveyorSuccessOutcome(outcome: string | null | undefined): outcome is typeof PLACEMENT_CONVEYOR_SUCCESS_OUTCOMES[number] { return SUCCESS.has(outcome as PlacementConveyorOutcome); }
export function isConveyorRetryableOutcome(outcome: string | null | undefined) { return RETRYABLE.has(outcome as PlacementConveyorOutcome); }
export function researchRouteAllowed(scope: PlatformExecutionScope, route: string) { return executionScopeContract(scope).researchRoutes.includes(route as "KNOWN" | "UNKNOWN"); }

export function successOutcomeForAgent(input: { executionScope: PlatformExecutionScope; outcome: string; reasonCode: string; registrationStatus?: string; cleanLoginStatus?: string }) {
  if (input.executionScope === "FULL_FLOW" && input.outcome === "VERIFIED_PUBLIC") return "VERIFIED_PUBLIC";
  if (input.executionScope === "REGISTRATION_ONLY" && input.outcome === "BOUNDARY_REACHED" && ["VERIFICATION_REQUIRED", "ACCOUNT_EVIDENCE"].includes(input.reasonCode)) return "REGISTRATION_COMPLETE";
  const cleanAccountProof = input.outcome === "ACCOUNT_PROVEN" && input.registrationStatus === "ACCOUNT_CONFIRMED" && input.cleanLoginStatus === "CLEAN_LOGIN_VERIFIED";
  if (input.executionScope === "ACCOUNT_PROOF" && cleanAccountProof) return "ACCOUNT_PROVEN";
  if (input.executionScope === "EXISTING_ACCOUNT_READONLY_DISCOVERY" && cleanAccountProof) return "READONLY_DISCOVERY_COMPLETE";
  return null;
}
