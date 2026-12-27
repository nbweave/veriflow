import { PlatformFailureCode, PlatformRunStatus } from "./platform-domain";
export interface PlatformBudget { maxUsd: number; maxBrowserSeconds: number; maxStageRetries: number; maxTotalRetries: number; maxMailWaitMinutes: number }
export const DEFAULT_PLATFORM_BUDGET: PlatformBudget = { maxUsd: 1, maxBrowserSeconds: 600, maxStageRetries: 2, maxTotalRetries: 5, maxMailWaitMinutes: 10 };
export function budgetFailure(input: { spentUsd: number; browserSeconds: number; retryCount: number; stageRetries: number }, budget: PlatformBudget = DEFAULT_PLATFORM_BUDGET) {
  if (input.spentUsd > budget.maxUsd || input.browserSeconds > budget.maxBrowserSeconds || input.retryCount > budget.maxTotalRetries || input.stageRetries > budget.maxStageRetries) return { status: PlatformRunStatus.HUMAN_REQUIRED, failureCode: PlatformFailureCode.BUDGET_EXCEEDED } as const;
  return null;
}
