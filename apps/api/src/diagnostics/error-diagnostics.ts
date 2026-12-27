import type { ConfigService } from "@nestjs/config";
import type { RepairRecommendation } from "@prisma/client";

export interface ErrorDiagnosticInput {
  stage: string;
  message: string;
  type?: string | null;
  context?: Record<string, unknown> | null;
  htmlFragment?: string | null;
}

export interface ErrorDiagnosticResult {
  diagnosticClass: string;
  repairRecommendation: RepairRecommendation;
  repairRecommendationReason: string;
  diagnosticsSource: string;
  htmlFragment?: string;
}

export async function classifyError(input: ErrorDiagnosticInput, _config?: Pick<ConfigService, "get">): Promise<ErrorDiagnosticResult> {
  const explicitManualReview = diagnoseManualReviewCode(input);
  if (explicitManualReview) return explicitManualReview;
  return diagnoseError(input);
}

export function diagnoseError(input: ErrorDiagnosticInput): ErrorDiagnosticResult {
  const text = normalizeDiagnosticText(input);
  const htmlFragment = extractHtmlFragment(input);
  const manualReview = diagnoseManualReviewCode(input);
  if (manualReview) return manualReview;

  if (matchesAny(text, ["captcha", "recaptcha", "hcaptcha", "turnstile"])) {
    return result("captcha_or_bot_check", "manual_review", "Detected CAPTCHA or bot-check wording; operator should confirm whether automation is allowed here.", htmlFragment);
  }

  if (matchesAny(text, ["selector", "strict mode violation", "locator", "not found", "waiting for selector", "element is not visible"])) {
    return result("selector_changed", "fix_selector", "Selector or element visibility failed; inspect screenshot/DOM and update the affected scenario step.", htmlFragment);
  }

  if (matchesAny(text, ["timeout", "timed out", "navigation timeout", "waitforurl"])) {
    return result("timeout_or_slow_page", "retry_later", "The site or expected transition did not finish in time; retry once and increase or narrow waits if repeated.", htmlFragment);
  }

  if (matchesAny(text, ["email", "imap", "mailbox", "magic link", "confirmation", "verify"])) {
    return result("email_confirmation_failed", "change_step", "Email confirmation flow failed; check mailbox availability, confirmation selectors and magic-link parsing.", htmlFragment);
  }

  if (matchesAny(text, ["403", "429", "blocked", "rate limit", "too many requests", "access denied"])) {
    return result("access_or_rate_limit", "retry_later", "The site returned access/rate-limit signals; retry later and keep the site in review if the signal repeats.", htmlFragment);
  }

  if (matchesAny(text, ["validation", "invalid", "required", "form", "submit", "profile"])) {
    return result("form_validation_failed", "change_step", "A form or profile step rejected submitted data; inspect fields and update the scenario step or generated values.", htmlFragment);
  }

  if (matchesAny(text, ["network", "econn", "dns", "socket", "proxy", "connection"])) {
    return result("network_or_proxy", "retry_later", "The failure looks transport-related; validate proxy/network health before changing scenario logic.", htmlFragment);
  }

  return result("runtime_unknown", "manual_review", "No specific failure pattern matched; inspect artifacts before changing site status or scenario steps.", htmlFragment);
}

function diagnoseManualReviewCode(input: ErrorDiagnosticInput): ErrorDiagnosticResult | null {
  const htmlFragment = extractHtmlFragment(input);
  const manualReviewCode = readManualReviewCode(input.context);

  if (!manualReviewCode) return null;

  if (manualReviewCode === "bad_registration_selector") {
    return result("bad_registration_selector", "fix_selector", "A generated registration selector did not resolve to a visible field/control; re-analyze or fix the scenario selector.", htmlFragment);
  }

  if (manualReviewCode === "auth_redirect") {
    return result("auth_redirect", "manual_review", "Runtime placement discovery reached an external authentication/OAuth redirect instead of an editable profile page.", htmlFragment);
  }

  if (manualReviewCode === "profile_auth_captcha") {
    return result("profile_auth_captcha", "manual_review", "Runtime placement discovery reached a login page with CAPTCHA before an editable profile page.", htmlFragment);
  }

  if (manualReviewCode === "profile_auth_required") {
    return result("profile_auth_required", "manual_review", "Runtime placement discovery reached a login page before an editable profile page.", htmlFragment);
  }

  if (manualReviewCode === "registration_closed") {
    return result("registration_closed", "manual_review", "Runtime placement discovery reached a page where new registration or public posting is disabled.", htmlFragment);
  }

  if (manualReviewCode === "registration_captcha_deferred") {
    if (input.context?.captchaSolved === true) {
      return result("registration_captcha_solution_rejected", "change_step", "The CAPTCHA provider returned a token, but the registration page did not accept the response; retry immediately before submit and invoke the observed widget callback.", htmlFragment);
    }
    return result("registration_captcha_deferred", "manual_review", "Registration reached a CAPTCHA before a provider-backed solution was applied.", htmlFragment);
  }

  if (manualReviewCode === "registration_email_confirmation_required") {
    return result("registration_email_confirmation_required", "change_step", "Registration requires an email confirmation link that was not completed within the checkpoint.", htmlFragment);
  }

  if (manualReviewCode === "registration_not_completed") {
    return result("registration_not_completed", "change_step", "The registration form remained visible after submission; adjust generated values or the submit step using the captured form evidence.", htmlFragment);
  }

  if (manualReviewCode === "registration_login_failed") {
    return result("registration_login_failed", "change_step", "The assigned account credentials did not establish an authenticated session after registration.", htmlFragment);
  }

  if (manualReviewCode === "registration_login_required") {
    return result("registration_login_required", "change_step", "The site requires a login step between registration and placement.", htmlFragment);
  }

  if (manualReviewCode === "registration_unconfirmed") {
    return result("registration_unconfirmed", "change_step", "The page did not expose enough deterministic evidence to confirm account creation.", htmlFragment);
  }

  if (manualReviewCode === "no_profile_fields") {
    const profileBlocker = diagnoseProfileDiscoveryHtmlBlocker(htmlFragment);
    if (profileBlocker) return profileBlocker;
    return result("no_profile_fields", "change_step", "Runtime placement discovery could not find editable profile bio/website fields on the candidate pages it tried.", htmlFragment);
  }

  if (manualReviewCode === "public_target_link_nofollow") {
    return result("public_nofollow", "manual_review", "The target link is public but the site marks it nofollow, ugc, or sponsored, so it is not strict dofollow.", htmlFragment);
  }

  if (manualReviewCode === "public_target_anchor_mismatch") {
    return result("wrong_anchor", "change_step", "The target URL is public and dofollow, but the rendered anchor text does not match the required anchor.", htmlFragment);
  }

  if (manualReviewCode === "public_target_link_missing") {
    return result("public_target_link_missing", "change_step", "The public placement page does not render a backlink to the target URL.", htmlFragment);
  }

  return null;
}

function diagnoseProfileDiscoveryHtmlBlocker(htmlFragment: string | undefined): ErrorDiagnosticResult | null {
  if (!htmlFragment) return null;
  const text = stripHtmlForDiagnostics(htmlFragment);

  if (/(?:just a moment|checking your browser|challenges\.cloudflare\.com|cf-browser-verification|attention required)/i.test(htmlFragment)) {
    return result("profile_bot_challenge", "manual_review", "Runtime placement discovery reached a bot-check challenge instead of an editable profile page.", htmlFragment);
  }

  if (/\b(?:404|not found)\b/i.test(text) || /the requested url was not found/i.test(text)) {
    return result("profile_page_not_found", "manual_review", "Runtime placement discovery reached a missing profile/edit page; keep this domain out of auto-waves until a valid placement path is known.", htmlFragment);
  }

  if (/page archived|this page has been archived|archived page/i.test(text)) {
    return result("profile_page_archived", "disable_site", "Runtime placement discovery reached an archived/decommissioned page, so this domain should not stay in automatic waves.", htmlFragment);
  }

  return null;
}

function stripHtmlForDiagnostics(input: string) {
  return input
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function normalizeDiagnosticText(input: ErrorDiagnosticInput) {
  return [
    input.stage,
    input.type,
    input.message,
    input.context ? JSON.stringify(input.context) : "",
    input.htmlFragment ?? ""
  ]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();
}

function extractHtmlFragment(input: ErrorDiagnosticInput) {
  if (input.htmlFragment) return truncateFragment(input.htmlFragment);
  const contextFragment = input.context?.htmlFragment ?? input.context?.domFragment ?? input.context?.html;
  return typeof contextFragment === "string" ? truncateFragment(contextFragment) : undefined;
}

function readManualReviewCode(context: Record<string, unknown> | null | undefined) {
  const value = context?.manualReviewCode;
  return typeof value === "string" ? value : undefined;
}

function truncateFragment(input: string) {
  const trimmed = input.trim();
  return trimmed.length > 8000 ? trimmed.slice(0, 8000) : trimmed;
}

function matchesAny(text: string, needles: string[]) {
  return needles.some((needle) => text.includes(needle));
}

function result(
  diagnosticClass: string,
  repairRecommendation: RepairRecommendation,
  repairRecommendationReason: string,
  htmlFragment?: string
): ErrorDiagnosticResult {
  return {
    diagnosticClass,
    repairRecommendation,
    repairRecommendationReason,
    diagnosticsSource: "rule_based",
    htmlFragment
  };
}
