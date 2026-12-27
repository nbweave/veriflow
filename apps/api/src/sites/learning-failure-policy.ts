export interface LearningFailurePolicy {
  status: "failed" | "cooldown" | "terminal_blocked";
  errorClass: string;
  cooldownMs: number | null;
  countPatternFailure: boolean;
}

const RESOURCE_CONTENTION_COOLDOWN_MS = 5 * 60 * 1000;
const NETWORK_COOLDOWN_MS = 60 * 60 * 1000;
const DEFAULT_COOLDOWN_MS = 24 * 60 * 60 * 1000;
const RATE_LIMIT_COOLDOWN_MS = 6 * 60 * 60 * 1000;

export function resolveLearningFailurePolicy(diagnosticClass: string | null, reason: string): LearningFailurePolicy {
  const value = `${diagnosticClass ?? ""} ${reason}`.toLowerCase();

  if (isLearningResourceContention(value)) {
    return {
      status: "cooldown",
      errorClass: "resource_contention",
      cooldownMs: RESOURCE_CONTENTION_COOLDOWN_MS,
      countPatternFailure: false
    };
  }

  if (/auth.?wall|closed.registration|registration.closed|payment|phone|kyc|public.*unavailable/.test(value)) {
    return {
      status: "terminal_blocked",
      errorClass: learningErrorClass(diagnosticClass, value),
      cooldownMs: null,
      countPatternFailure: true
    };
  }

  if (/network|econn|dns|socket|proxy|err_name_not_resolved|err_connection|err_http2|err_ssl|err_cert/.test(value)) {
    return {
      status: "cooldown",
      errorClass: "network_or_proxy",
      cooldownMs: NETWORK_COOLDOWN_MS,
      countPatternFailure: false
    };
  }

  if (/bot|rate.?limit|cloudflare|captcha.*sitekey|temporar|timeout/.test(value)) {
    return {
      status: "cooldown",
      errorClass: learningErrorClass(diagnosticClass, value),
      cooldownMs: /rate.?limit|429/.test(value) ? RATE_LIMIT_COOLDOWN_MS : DEFAULT_COOLDOWN_MS,
      countPatternFailure: true
    };
  }

  return {
    status: "failed",
    errorClass: learningErrorClass(diagnosticClass, value),
    cooldownMs: null,
    countPatternFailure: true
  };
}

export function isControlledLearningScenarioRepair(diagnosticClass: string | null | undefined, reason: string | null | undefined) {
  const value = `${diagnosticClass ?? ""} ${reason ?? ""}`.toLowerCase();
  return /no_profile_fields|profile_page_not_found|placement_instructions_unresolved|public_target_link_missing|public_link_missing|target_link_not_found|target_link_not_publicly_rendered|placed url does not publicly render the target link|selector_changed|bad_registration_selector|auth_redirect|form_validation/.test(
    value
  );
}

function isLearningResourceContention(value: string) {
  return /resource was leased|resource lease|no active proxy|no available email|currently leased|email.*leased|proxy.*leased/.test(value);
}

function learningErrorClass(diagnosticClass: string | null, value: string) {
  if (/captcha/.test(value)) return "captcha";
  if (/bot|cloudflare/.test(value)) return "bot_challenge";
  if (/rate.?limit|429/.test(value)) return "rate_limit";
  if (/auth|login|sign.?in/.test(value)) return "auth_wall";
  if (/public|target link|absent/.test(value)) return "public_link_missing";
  return diagnosticClass || "runtime";
}
