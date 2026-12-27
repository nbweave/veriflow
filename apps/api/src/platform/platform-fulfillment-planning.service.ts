import { Inject, Injectable } from "@nestjs/common";
import type { GoalCapabilityCatalog, StructuredPageState } from "@veriflow/shared";
import { ExecutionPlanner, PlanningProviderFailure, type TypedExecutionPlan } from "./platform-placement-fulfillment";
import { MODEL_REQUEST_AUTHORIZATION_CEILING_USD, PLATFORM_MODEL_PORT, type PlatformModelPort } from "./platform-model-port";
import type { VNextCandidateSemanticRouteContract, VNextSemanticAdapterContract } from "./platform-vnext-semantic-adapter";
import type { SiteRouteKnowledge } from "./platform-site-route-knowledge";

@Injectable()
export class PlatformFulfillmentPlanningService {
  private readonly planner: ExecutionPlanner;
  constructor(@Inject(PLATFORM_MODEL_PORT) model: PlatformModelPort) { this.planner = new ExecutionPlanner(model); }

  async plan(input: Readonly<{
    state: StructuredPageState;
    planType: TypedExecutionPlan["planType"];
    capabilityCatalog?: GoalCapabilityCatalog;
    routeKnowledge?: SiteRouteKnowledge;
    replayContract?: VNextSemanticAdapterContract | null;
    candidateReplayContract?: VNextCandidateSemanticRouteContract | null;
    runId: string;
    workRef: string;
    planningAttemptRef?: string;
    fulfillmentRef: string;
    cohortId: string;
    policyVersion: string;
    intentBudgetUsd: number;
    cohortBudgetUsd: number;
    ordinal: number;
    /** false for an ACCOUNT_PROOF / LOGIN_PROOF_ONLY work (Root1780): provider-free planning only, never a model call. */
    modelPlanningAllowed?: boolean;
  }>) {
    const captcha = input.state.blockers.some((blocker) => blocker.code === "CAPTCHA")
      ? input.capabilityCatalog?.capabilities.find((capability) => capability.id === "SOLVE_CURRENT_CAPTCHA")
      : null;
    if (captcha?.availability === "POLICY_BLOCKED" || captcha?.availability === "UNSUPPORTED") {
      return Object.freeze({
        state: "STOPPED" as const,
        disposition: captcha.availability === "POLICY_BLOCKED" ? "POLICY" as const : "UNSUPPORTED" as const,
        next: "NEW_INTENT" as const,
        diagnosticRef: captcha.availability === "POLICY_BLOCKED" ? "captcha-policy-blocked" : "captcha-unsupported",
      });
    }
    try {
      return await this.planner.plan({
        state: input.state,
        planType: input.planType,
        capabilityCatalog: input.capabilityCatalog,
        routeKnowledge: input.routeKnowledge,
        replayContract: input.replayContract,
        candidateReplayContract: input.candidateReplayContract,
        modelContext: input.modelPlanningAllowed === false ? null : {
          runId: input.runId,
          intentRef: input.fulfillmentRef,
          operation: "AI_PLAN",
          ordinal: input.ordinal,
          policyVersion: input.policyVersion,
          idempotencyKey: input.planningAttemptRef ?? `fulfillment-plan:${input.workRef}:${input.state.hashes.semanticStateHash}:${input.planType}:${input.ordinal}`,
          budgetLimitUsd: input.intentBudgetUsd,
          budgetScopeRef: input.cohortId,
          budgetScopeLimitUsd: input.cohortBudgetUsd,
          requestAuthorizationCeilingUsd: MODEL_REQUEST_AUTHORIZATION_CEILING_USD,
          schemaRepairAttempt: 0,
        },
      });
    } catch (error) {
      const reason = error instanceof PlanningProviderFailure ? error.failure.reasonCode : error instanceof Error ? error.message : "";
      // A provider-free proof that meets a typed ambiguity stops for an operator; no model or provider is ever called.
      if (input.modelPlanningAllowed === false && reason === "AI_REQUIRED_MODEL_UNAVAILABLE") {
        return Object.freeze({
          state: "STOPPED" as const,
          disposition: "UNSUPPORTED" as const,
          next: "OPERATOR" as const,
          diagnosticRef: "account-proof-provider-free-planning-ambiguous",
        });
      }
      if (reason === "REQUEST_COST_EXCEEDS_REMAINING_BUDGET") {
        return Object.freeze({
          state: "STOPPED" as const,
          disposition: "BUDGET" as const,
          next: "NEW_INTENT" as const,
          diagnosticRef: "model-request-cost-exceeds-remaining-budget",
        });
      }
      if (error instanceof PlanningProviderFailure) {
        if (reason === "MODEL_REQUEST_REPLAY_REQUIRES_RECONCILIATION") return Object.freeze({
          state: "STOPPED" as const, disposition: "INDETERMINATE" as const, next: "OPERATOR" as const,
          diagnosticRef: "model-request-already-dispatched-reconciliation-required",
        });
        return Object.freeze({
          state: "STOPPED" as const,
          disposition: error.failure.retryable ? "TRANSIENT" as const : "UNSUPPORTED" as const,
          next: error.failure.retryable ? "RETRY_LATER" as const : "NEW_INTENT" as const,
          diagnosticRef: reason.toLowerCase().replaceAll("_", "-"),
        });
      }
      if (reason.startsWith("INVALID_AI_DECISION_BOUNDARY")) return Object.freeze({
        state: "STOPPED" as const,
        disposition: "UNSUPPORTED" as const,
        next: "NEW_INTENT" as const,
        diagnosticRef: "invalid-ai-decision-boundary",
      });
      if (reason === "NO_SAFE_PROGRESS_ACTION") return Object.freeze({
        state: "STOPPED" as const,
        disposition: "UNSUPPORTED" as const,
        next: "NEW_INTENT" as const,
        diagnosticRef: "no-safe-progress-action",
      });
      // The provider's preflight throws a plain Error when AI_PROVIDER_ENABLED is false. Rethrowing it turned the
      // /plan call into a 5xx: no planning stop was recorded, the work claim expired and was reclaimed until the
      // attempt ended as fulfillment-work-recovery-exhausted. A disabled provider is a policy boundary, not a
      // transient fault, so it is a clean, attributable planning stop.
      if (reason === "AI_PROVIDER_DISABLED") return Object.freeze({
        state: "STOPPED" as const,
        disposition: "POLICY" as const,
        next: "NEW_INTENT" as const,
        diagnosticRef: "ai-provider-disabled",
      });
      // A model plan that would check a label-operated checkbox is refused by the planner (only a route step may name
      // it). Rethrown, the /plan call would be a 5xx: no planning stop recorded, the work claim expiring and reclaimed,
      // with a paid model call on every reclaim. It is a clean, attributable planning stop instead.
      if (reason === "LABEL_OPERATED_CHECK_REQUIRES_ROUTE") return Object.freeze({
        state: "STOPPED" as const,
        disposition: "UNSUPPORTED" as const,
        next: "NEW_INTENT" as const,
        diagnosticRef: "label-operated-check-requires-route",
      });
      if (reason.startsWith("ADAPTER_REPLAY_") || reason.startsWith("CANDIDATE_REPLAY_")) return Object.freeze({
        state: "STOPPED" as const,
        disposition: "UNSUPPORTED" as const,
        next: "NEW_INTENT" as const,
        diagnosticRef: reason.toLowerCase().replaceAll("_", "-"),
      });
      throw error;
    }
  }
}
