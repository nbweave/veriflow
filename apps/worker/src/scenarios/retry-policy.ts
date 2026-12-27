export interface ScenarioRetryPolicy {
  retryableErrorTypes?: string[];
  nonRetryableErrorTypes?: string[];
  retryableStages?: string[];
  nonRetryableStages?: string[];
}

export interface ScenarioFailureClassification {
  errorType: string;
  retryable: boolean;
}

const DEFAULT_RETRYABLE_ERROR_TYPES = new Set(["timeout", "network", "rate_limited"]);

export function classifyScenarioFailure(error: unknown, stage: string, policy: ScenarioRetryPolicy = {}): ScenarioFailureClassification {
  const errorType = classifyErrorType(error);

  if (matches(policy.nonRetryableStages, stage) || matches(policy.nonRetryableErrorTypes, errorType)) {
    return { errorType, retryable: false };
  }

  if (matches(policy.retryableStages, stage) || matches(policy.retryableErrorTypes, errorType)) {
    return { errorType, retryable: true };
  }

  if (hasRetryableHint(error)) return { errorType, retryable: error.retryable };

  return { errorType, retryable: DEFAULT_RETRYABLE_ERROR_TYPES.has(errorType) };
}

export function classifyErrorType(error: unknown): string {
  if (hasErrorTypeHint(error)) return error.errorType;
  const message = error instanceof Error ? error.message : String(error);
  if (/captcha/i.test(message)) return "captcha";
  if (/rate limit|too many requests|http 429/i.test(message)) return "rate_limited";
  if (/timeout|timed out|TimeoutError/i.test(message)) return "timeout";
  if (/net::|ECONN|ENOTFOUND|EAI_AGAIN|ERR_NETWORK|socket|connection/i.test(message)) return "network";
  if (/auth|login|password|forbidden|unauthorized|http 401|http 403/i.test(message)) return "auth";
  if (/\bassert\b|\bexpected\b|not found|selector|strict mode/i.test(message)) return "validation";
  return "scenario_runtime";
}

function hasErrorTypeHint(error: unknown): error is { errorType: string } {
  return Boolean(error && typeof error === "object" && "errorType" in error && typeof (error as { errorType?: unknown }).errorType === "string");
}

function hasRetryableHint(error: unknown): error is { retryable: boolean } {
  return Boolean(error && typeof error === "object" && "retryable" in error && typeof (error as { retryable?: unknown }).retryable === "boolean");
}

function matches(values: string[] | undefined, value: string): boolean {
  return values?.some((entry) => entry === value || (entry.endsWith("*") && value.startsWith(entry.slice(0, -1)))) ?? false;
}
