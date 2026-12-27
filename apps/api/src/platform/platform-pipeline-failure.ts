export type PipelineFailureProjection = Readonly<{
  schemaVersion: "pipeline-failure/v1";
  category: "CAPTCHA" | "ACCOUNT_ROUTE" | "PLACEMENT_ROUTE" | "PUBLIC_VERIFICATION" | "MUTATION_RECONCILIATION" | "BUDGET" | "POLICY" | "RUNTIME" | "ROUTE_RESEARCH";
  reasonCode: string;
  continuation: "RETRY_AUTOMATICALLY" | "LEARN_NEW_ROUTE" | "OPERATOR_REQUIRED" | "TERMINAL";
}>;

export function projectPipelineFailure(blockerCode: string | null, outcome: string | null): PipelineFailureProjection | null {
  if (!blockerCode) return null;
  const reasonCode = blockerCode.slice(0, 120);
  const code = reasonCode.toLowerCase();
  if (/reconciliation|dispatch.?(?:uncertain|unknown)|effect_absent/u.test(code)) return failure("MUTATION_RECONCILIATION", reasonCode, "OPERATOR_REQUIRED");
  if (/captcha|turnstile|recaptcha|hcaptcha/u.test(code)) return failure("CAPTCHA", reasonCode, outcome === "POLICY_BLOCKED" ? "OPERATOR_REQUIRED" : "LEARN_NEW_ROUTE");
  if (/budget|cost-exceeds/u.test(code)) return failure("BUDGET", reasonCode, "OPERATOR_REQUIRED");
  if (/policy|permission|operator-stop|execution-fence/u.test(code)) return failure("POLICY", reasonCode, "OPERATOR_REQUIRED");
  if (/public|verification|link-class/u.test(code)) return failure("PUBLIC_VERIFICATION", reasonCode, /transient|timeout|max-age/u.test(code) ? "RETRY_AUTOMATICALLY" : "LEARN_NEW_ROUTE");
  if (/registration|login|credential|mail|account|activation/u.test(code)) return failure("ACCOUNT_ROUTE", reasonCode, "LEARN_NEW_ROUTE");
  if (/placement|profile|publish|write/u.test(code)) return failure("PLACEMENT_ROUTE", reasonCode, "LEARN_NEW_ROUTE");
  if (/transient|timeout|max-age|network|browser.*(?:closed|crash)/u.test(code)) return failure("RUNTIME", reasonCode, "RETRY_AUTOMATICALLY");
  if (["UNSUPPORTED", "SITE_BROKEN"].includes(outcome ?? "")) return failure("ROUTE_RESEARCH", reasonCode, "TERMINAL");
  return failure("ROUTE_RESEARCH", reasonCode, "LEARN_NEW_ROUTE");
}

function failure(
  category: PipelineFailureProjection["category"],
  reasonCode: string,
  continuation: PipelineFailureProjection["continuation"],
): PipelineFailureProjection {
  return Object.freeze({ schemaVersion: "pipeline-failure/v1", category, reasonCode, continuation });
}
