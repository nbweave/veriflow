export type Sprint500RegistrationFailureClass =
  | "transport"
  | "resource"
  | "form_contract"
  | "provider"
  | "site"
  | "uncertain";

export type Sprint500RegistrationRepairAction =
  | "technical_retry"
  | "map_refresh"
  | "recovery_only"
  | "provider_canary"
  | "manual_review";

export type Sprint500RegistrationSubmitSafety =
  | "no_submit_observed"
  | "submitted_unverified"
  | "confirmed";

export interface Sprint500RegistrationFailureDecision {
  failureClass: Sprint500RegistrationFailureClass;
  retryable: boolean;
  nextAction: Sprint500RegistrationRepairAction;
  submitSafety: Sprint500RegistrationSubmitSafety;
  reason: string;
}

export interface Sprint500RegistrationRepairPlan
  extends Sprint500RegistrationFailureDecision {
  source: "stored_decision" | "legacy_inference" | "resource_failure";
}

export interface Sprint500RegistrationRepairPlanInput {
  registration?: unknown;
  resourceFailure?: unknown;
}

export interface Sprint500RegistrationFailureDecisionInput {
  result?: unknown;
  captchaAttempts?: unknown;
}

const FAILURE_CLASSES = new Set<Sprint500RegistrationFailureClass>([
  "transport",
  "resource",
  "form_contract",
  "provider",
  "site",
  "uncertain"
]);
const REPAIR_ACTIONS = new Set<Sprint500RegistrationRepairAction>([
  "technical_retry",
  "map_refresh",
  "recovery_only",
  "provider_canary",
  "manual_review"
]);
const SUBMIT_SAFETY_VALUES = new Set<Sprint500RegistrationSubmitSafety>([
  "no_submit_observed",
  "submitted_unverified",
  "confirmed"
]);

/**
 * Classifies a new executor result using the same decision model consumed by
 * historical repair admission. This keeps newly persisted failures from
 * drifting into a different retry lane than an equivalent legacy failure.
 */
export function decideSprint500RegistrationFailure(
  input: Sprint500RegistrationFailureDecisionInput
): Sprint500RegistrationFailureDecision | null {
  const result = record(input.result);
  if (!result || result.success === true) return null;
  const error = (stringValue(result.error) ?? "").toLowerCase();
  const activationReason = (
    stringValue(record(result.emailActivation)?.reason) ?? ""
  ).toLowerCase();
  const accountRecoveryReason = (
    stringValue(record(result.accountRecovery)?.reason) ?? ""
  ).toLowerCase();
  const submitted = result.submitAttempted === true;
  const submitSafety: Sprint500RegistrationSubmitSafety = submitted
    ? "submitted_unverified"
    : "no_submit_observed";

  if (
    /existing_account_recovery|password_reset_|post_registration_login/.test(
      `${error} ${accountRecoveryReason}`
    )
  ) {
    return decision(
      "uncertain",
      "recovery_only",
      true,
      "submitted_unverified",
      decisionReason(
        `${accountRecoveryReason} ${error}`,
        "existing_account_recovery_inconclusive"
      )
    );
  }

  if (
    /imap_(?:network_timeout|network_failed)|activation_poll_(?:timeout|failed)/.test(
      `${error} ${activationReason}`
    )
  ) {
    return decision(
      "transport",
      submitted ? "recovery_only" : "technical_retry",
      true,
      submitSafety,
      decisionReason(
        `${activationReason} ${error}`,
        "email_activation_transport_failure"
      )
    );
  }

  if (submitted) {
    return decision(
      "uncertain",
      "recovery_only",
      true,
      submitSafety,
      "submit_observed_without_confirmed_registration"
    );
  }

  if (
    /session_unavailable|registration resource unavailable|fresh_pool_exhausted|site_leased|prior_credential_blocked|password_provision_failed/.test(
      error
    )
  ) {
    return decision(
      "resource",
      "technical_retry",
      true,
      submitSafety,
      decisionReason(error, "session_unavailable")
    );
  }

  if (
    /hcaptcha token task|unsupported_captcha|captcha.*unsupported|provider dispatch is blocked/.test(
      error
    )
  ) {
    return decision(
      "site",
      "manual_review",
      false,
      submitSafety,
      "unsupported_captcha_provider_route"
    );
  }

  if (
    /error_googlekey|sitekey.*(?:missing|invalid)|captcha.*contract.*(?:missing|invalid|unavailable)|runtime_captcha_detected|exact sitekey\/response contract is unavailable/.test(
      error
    )
  ) {
    return decision(
      "form_contract",
      "map_refresh",
      true,
      submitSafety,
      decisionReason(error, "captcha_contract_invalid")
    );
  }

  const failedCaptchaAttempts = array(input.captchaAttempts)
    .map(record)
    .filter((attempt): attempt is Record<string, unknown> =>
      attempt?.status === "failed"
    );
  const providerFailure = failedCaptchaAttempts.find((attempt) =>
    [
      "timeout",
      "network",
      "rate_limited",
      "provider_rejected",
      "budget_exhausted"
    ].includes(stringValue(attempt.classification) ?? "")
  );
  if (
    providerFailure ||
    /capmonster|capguru|captcha provider|compatible captcha providers failed|captcha solve timed out|error_captcha_unsolvable/.test(
      error
    )
  ) {
    const classification = stringValue(providerFailure?.classification);
    const retryable =
      providerFailure?.retryable === true ||
      ["timeout", "network", "rate_limited"].includes(classification ?? "") ||
      (!providerFailure && /timed out|timeout|network|rate.?limit/.test(error));
    return decision(
      "provider",
      "provider_canary",
      retryable,
      submitSafety,
      classification
        ? `captcha_provider_${classification}`
        : "captcha_provider_failure"
    );
  }

  if (
    /registration_form_not_found|registration_(?:email|password|submit)_not_found|registration_form_invalid|registration_destination_social_oauth_mismatch|registrationmap has blockers|locator\.|selector|field is disabled|submit control is disabled|registration_field_(?:type_mismatch|value_not_retained)|waitfor|waiting for locator/.test(
      error
    )
  ) {
    return decision(
      "form_contract",
      "map_refresh",
      true,
      submitSafety,
      decisionReason(error, "registration_contract_invalid")
    );
  }

  if (
    /paywall|phone_required|registration_closed|blocked_by_spam_filter|bot_wall|oauth_only/.test(
      error
    )
  ) {
    return decision(
      "site",
      "manual_review",
      false,
      submitSafety,
      decisionReason(error, "site_registration_blocked")
    );
  }

  if (
    /registration_access_blocked|http[_ ]?(?:403|429|451)|geo.?block|region.?block|access denied|forbidden|net::|econn|enotfound|socket|proxy|tunnel|dns|ssl|certificate|connection|navigation failed|chrome-error|interrupted by another navigation|transport_(?:timeout|failure)|timeout|timed out|deadline/.test(
      error
    )
  ) {
    return decision(
      "transport",
      "technical_retry",
      true,
      submitSafety,
      decisionReason(error, "transport_failure")
    );
  }

  return decision(
    "uncertain",
    "manual_review",
    false,
    submitSafety,
    decisionReason(error, "unclassified_registration_failure")
  );
}

/**
 * Converts both current structured failures and historical Sprint500
 * registration snapshots into one deterministic repair route.
 *
 * The planner never turns an uncertain submit into a fresh registration
 * retry. Form/CAPTCHA contract repair is also kept separate from provider
 * health failures so a bad sitekey cannot be retried against a paid solver.
 */
export function planSprint500RegistrationRepair(
  input: Sprint500RegistrationRepairPlanInput
): Sprint500RegistrationRepairPlan | null {
  const registration = record(input.registration);
  const resourceFailure = record(input.resourceFailure);
  const status = stringValue(registration?.status);
  if (status === "registered") return null;

  if (isCurrentResourceFailure(registration, resourceFailure)) {
    const resourceDecision = storedRepairPlan(
      resourceFailure,
      "resource_failure"
    );
    if (resourceDecision) return resourceDecision;
    return {
      failureClass: "resource",
      retryable: true,
      nextAction: "technical_retry",
      submitSafety: "no_submit_observed",
      reason: normalizedReason(
        stringValue(resourceFailure?.reason) ?? "session_unavailable"
      ),
      source: "resource_failure"
    };
  }

  const stored = storedRepairPlan(registration);
  if (
    stored &&
    !(
      stored.nextAction === "manual_review" &&
      stored.reason === "unclassified_registration_failure"
    )
  ) {
    return stored;
  }

  if (!registration || !status?.startsWith("failed_")) return null;

  const error = [
    stringValue(registration.error),
    stringValue(record(registration.emailActivation)?.reason),
    stringValue(record(registration.accountRecovery)?.reason),
    status
  ].filter(Boolean).join(" ").toLowerCase();
  const submitted =
    registration.submitAttempted === true ||
    Boolean(stringValue(registration.firstSubmitAttemptedAt)) ||
    Boolean(stringValue(registration.lastSubmitAttemptedAt));
  const submitSafety: Sprint500RegistrationSubmitSafety = submitted
    ? "submitted_unverified"
    : "no_submit_observed";

  if (
    /session_unavailable|no session available|fresh_pool_exhausted|site_leased|prior_credential_blocked|password_provision_failed/.test(
      error
    )
  ) {
    return legacyPlan("resource", "technical_retry", true, submitSafety, error, "session_unavailable");
  }

  if (
    submitted ||
    /existing_account|already (?:exists|registered|taken)|email.*(?:exists|registered)|username.*(?:exists|taken)|password_reset|post_registration_login|registration_success_unverified|no hard success marker|registration submit (?:completed|changed)|form remained visible after submit|submit_observed_without_confirmed_registration/.test(
      error
    )
  ) {
    return legacyPlan(
      "uncertain",
      "recovery_only",
      true,
      "submitted_unverified",
      error,
      "existing_or_unconfirmed_account"
    );
  }

  if (
    /activation_|email_activation|imap_|check your (?:email|inbox)|verification email/.test(error)
  ) {
    return legacyPlan(
      "transport",
      submitted ? "recovery_only" : "technical_retry",
      true,
      submitSafety,
      error,
      "email_activation_transport_failure"
    );
  }

  if (
    /hcaptcha token task|unsupported_captcha|captcha.*unsupported|provider dispatch is blocked/.test(error)
  ) {
    return legacyPlan(
      "site",
      "manual_review",
      false,
      submitSafety,
      error,
      "unsupported_captcha_provider_route"
    );
  }

  if (
    /error_googlekey|sitekey.*(?:missing|invalid)|captcha.*contract.*(?:missing|invalid|unavailable)|runtime_captcha_detected|exact sitekey\/response contract is unavailable/.test(
      error
    )
  ) {
    return legacyPlan(
      "form_contract",
      "map_refresh",
      true,
      submitSafety,
      error,
      "captcha_contract_invalid"
    );
  }

  if (
    /capmonster|capguru|captcha provider|compatible captcha providers failed|captcha solve timed out|error_captcha_unsolvable/.test(
      error
    )
  ) {
    return legacyPlan(
      "provider",
      "provider_canary",
      true,
      submitSafety,
      error,
      "captcha_provider_failure"
    );
  }

  if (
    /registration_form_not_found|registration_(?:email|password|submit)_not_found|registration_form_invalid|registration_destination_social_oauth_mismatch|registrationmap has blockers|locator\.|selector|field is disabled|submit control is disabled|registration_field_(?:type_mismatch|value_not_retained)|waitfor|waiting for locator/.test(
      error
    )
  ) {
    return legacyPlan(
      "form_contract",
      "map_refresh",
      true,
      submitSafety,
      error,
      "registration_contract_invalid"
    );
  }

  if (
    /registration_access_blocked|http[_ ]?(?:403|429|451)|geo.?block|region.?block|access denied|forbidden|net::|econn|enotfound|socket|proxy|tunnel|dns|ssl|certificate|connection|navigation failed|chrome-error|interrupted by another navigation|transport_(?:timeout|failure)|timeout|timed out|deadline/.test(
      error
    )
  ) {
    return legacyPlan(
      "transport",
      "technical_retry",
      true,
      submitSafety,
      error,
      "transport_failure"
    );
  }

  if (
    /paywall|phone_required|registration_closed|blocked_by_spam_filter|bot_wall|oauth_only/.test(
      error
    )
  ) {
    return legacyPlan(
      "site",
      "manual_review",
      false,
      submitSafety,
      error,
      "site_registration_blocked"
    );
  }

  return legacyPlan(
    "uncertain",
    "manual_review",
    false,
    submitSafety,
    error,
    "unclassified_registration_failure"
  );
}

function storedRepairPlan(
  source: Record<string, unknown> | null,
  planSource: Sprint500RegistrationRepairPlan["source"] = "stored_decision"
): Sprint500RegistrationRepairPlan | null {
  const decision = record(source?.failureDecision);
  const failureClass = stringValue(decision?.failureClass) as Sprint500RegistrationFailureClass | null;
  const nextAction = stringValue(decision?.nextAction) as Sprint500RegistrationRepairAction | null;
  const submitSafety = stringValue(decision?.submitSafety) as Sprint500RegistrationSubmitSafety | null;
  if (
    !failureClass ||
    !nextAction ||
    !submitSafety ||
    !FAILURE_CLASSES.has(failureClass) ||
    !REPAIR_ACTIONS.has(nextAction) ||
    !SUBMIT_SAFETY_VALUES.has(submitSafety)
  ) {
    return null;
  }
  return {
    failureClass,
    retryable: decision?.retryable === true,
    nextAction,
    submitSafety,
    reason: normalizedReason(stringValue(decision?.reason) ?? nextAction),
    source: planSource
  };
}

function isCurrentResourceFailure(
  registration: Record<string, unknown> | null,
  resourceFailure: Record<string, unknown> | null
) {
  if (!resourceFailure) return false;
  if (!registration) return true;
  const resourceObservedAt = timestamp(resourceFailure.observedAt);
  const registrationCompletedAt =
    timestamp(registration.completedAt) ??
    timestamp(registration.observedAt);
  if (resourceObservedAt === null) return false;
  if (registrationCompletedAt === null) return true;
  return resourceObservedAt >= registrationCompletedAt;
}

function legacyPlan(
  failureClass: Sprint500RegistrationFailureClass,
  nextAction: Sprint500RegistrationRepairAction,
  retryable: boolean,
  submitSafety: Sprint500RegistrationSubmitSafety,
  error: string,
  fallbackReason: string
): Sprint500RegistrationRepairPlan {
  return {
    failureClass,
    retryable,
    nextAction,
    submitSafety,
    reason: normalizedReason(error || fallbackReason, fallbackReason),
    source: "legacy_inference"
  };
}

function decision(
  failureClass: Sprint500RegistrationFailureClass,
  nextAction: Sprint500RegistrationRepairAction,
  retryable: boolean,
  submitSafety: Sprint500RegistrationSubmitSafety,
  reason: string
): Sprint500RegistrationFailureDecision {
  return {
    failureClass,
    retryable,
    nextAction,
    submitSafety,
    reason: normalizedReason(reason)
  };
}

function decisionReason(input: string, fallback: string) {
  const match = input.match(
    /(?:activation_poll_(?:timeout|failed):)?imap_(?:network_timeout|network_failed)|registration_(?:form|email|password|submit)_not_found|password_reset_(?:surface|form)_not_found|runtime_captcha_detected|session_unavailable|fresh_pool_exhausted|site_leased|prior_credential_blocked|password_provision_failed/
  );
  return match?.[0] ?? fallback;
}

function normalizedReason(input: string, fallback = "registration_failure") {
  const value = input
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
  if (!value) return fallback;
  if (value.length <= 240) return value;
  return `${value.slice(0, 237)}...`;
}

function record(input: unknown): Record<string, unknown> | null {
  return input && typeof input === "object" && !Array.isArray(input)
    ? input as Record<string, unknown>
    : null;
}

function stringValue(input: unknown) {
  return typeof input === "string" && input.trim() ? input.trim() : null;
}

function timestamp(input: unknown) {
  const value = stringValue(input);
  if (!value) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function array(input: unknown): unknown[] {
  return Array.isArray(input) ? input : [];
}
