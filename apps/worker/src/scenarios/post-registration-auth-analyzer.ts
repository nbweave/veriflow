import { sanitizeRegistrationDiagnostic } from "./registration-outcome-analyzer";

export type PostRegistrationAuthOutcome =
  | "authenticated_session_confirmed"
  | "account_created_login_required"
  | "email_verification_required"
  | "pending_moderation"
  | "exact_login_available"
  | "login_form_available"
  | "login_form_missing"
  | "session_ambiguous"
  | "authentication_failed";

export type PostRegistrationAuthConfidence = "high" | "medium" | "low";

export interface PostRegistrationAuthSnapshot {
  captchaSelector?: string;
  registrationForm?: string;
  loginForm?: string;
  authenticatedSignal?: string;
  accountCreatedSignal?: string;
  authenticationFailureSignal?: string;
  emailConfirmationRequired?: boolean;
  validationMessages?: unknown[];
  successMessages?: unknown[];
  accountNavigation?: unknown[];
  loginSelectors?: unknown[];
}

export interface PostRegistrationAuthInput {
  registrationUrl?: string;
  currentUrl: string;
  siteDomain?: string;
  snapshot: PostRegistrationAuthSnapshot;
  cookieNames?: unknown[];
  assignedUsernameVisible?: boolean;
  redirected?: boolean;
  apiStatusEvidence?: string;
}

export interface PostRegistrationAuthEvidence {
  outcome: PostRegistrationAuthOutcome;
  confidence: PostRegistrationAuthConfidence;
  reason: string;
  currentUrl: string;
  registrationUrl?: string;
  redirected: boolean;
  signals: string[];
  cookieNames: string[];
  sessionCookieNames: string[];
  authenticatedMarkers: string[];
  loginSelectors: string[];
  visibleStatusText: string[];
  accountNavigation: string[];
  registrationFormPresent: boolean;
  loginFormPresent: boolean;
  emailVerificationText: boolean;
  assignedUsernameVisible: boolean;
  apiStatusEvidence?: string;
}

const SESSION_COOKIE_PATTERN =
  /(?:^|[_-])(?:sid|session(?:id)?|sess(?:ion)?(?:id)?|phpsessid|auth(?:entication)?|login|logged|user|member|account|jwt|token)(?:$|[_-])/i;

const PENDING_MODERATION_PATTERN =
  /\b(?:pending (?:approval|moderation|review)|await(?:ing)? (?:admin|administrator|moderator|manual) (?:approval|review)|must be approved|will be reviewed|under review|administrator approval)\b/i;

const SUCCESS_PATTERN =
  /\b(?:account (?:created|has been created|is ready|validated)|registration (?:successful|complete|completed)|successfully registered|thanks? for registering|thank you for registering|welcome)\b/i;

export function analyzePostRegistrationAuth(input: PostRegistrationAuthInput): PostRegistrationAuthEvidence {
  const snapshot = input.snapshot ?? {};
  const currentUrl = sanitizeAuthUrl(input.currentUrl);
  const registrationUrl = input.registrationUrl ? sanitizeAuthUrl(input.registrationUrl) : undefined;
  const redirected = input.redirected ?? hasMeaningfulRedirect(input.registrationUrl, input.currentUrl);
  const validationMessages = sanitizeList(snapshot.validationMessages);
  const successMessages = sanitizeList(snapshot.successMessages);
  const accountNavigation = sanitizeList(snapshot.accountNavigation);
  const loginSelectors = sanitizeList(snapshot.loginSelectors);
  const cookieNames = sanitizeCookieNames(input.cookieNames);
  const sessionCookieNames = cookieNames.filter((name) => SESSION_COOKIE_PATTERN.test(name));
  const authenticatedSignal = sanitizeRegistrationDiagnostic(snapshot.authenticatedSignal);
  const accountCreatedSignal = sanitizeRegistrationDiagnostic(snapshot.accountCreatedSignal);
  const authenticationFailureSignal = sanitizeRegistrationDiagnostic(snapshot.authenticationFailureSignal);
  const apiStatusEvidence = sanitizeRegistrationDiagnostic(input.apiStatusEvidence);
  const registrationFormPresent = Boolean(snapshot.registrationForm);
  const loginFormPresent = Boolean(snapshot.loginForm);
  const emailVerificationText = Boolean(snapshot.emailConfirmationRequired);
  const assignedUsernameVisible = Boolean(input.assignedUsernameVisible);
  const authenticatedMarkers = [
    authenticatedSignal,
    ...accountNavigation.filter((value) => /log.?out|sign.?out|\/logout|\/signout|my account|account settings|dashboard|notifications|messages/i.test(value)),
    assignedUsernameVisible ? "assigned_username_visible" : "",
    apiStatusEvidence
  ].filter(Boolean).slice(0, 12);
  const visibleStatusText = [...successMessages, ...validationMessages].slice(0, 12);
  const allStatus = [...successMessages, ...validationMessages, accountCreatedSignal].filter(Boolean).join(" ");
  const pendingModeration = PENDING_MODERATION_PATTERN.test(allStatus);
  const successSignal = Boolean(accountCreatedSignal) || successMessages.some((message) => SUCCESS_PATTERN.test(message));
  const hasValidation = validationMessages.length > 0 || Boolean(authenticationFailureSignal);
  const authenticatedOnlyUrl = isLikelyAuthenticatedOnlyPage(input.currentUrl);
  const sameSite = !input.siteDomain || isSameSiteUrl(input.currentUrl, input.siteDomain);
  const exactLoginAvailable = hasExactLoginSelectors(loginSelectors);
  const strongAuthenticatedEvidence =
    sameSite &&
    !authenticationFailureSignal &&
    !snapshot.captchaSelector &&
    !hasValidation &&
    (
      Boolean(authenticatedSignal) ||
      assignedUsernameVisible ||
      Boolean(apiStatusEvidence) ||
      accountNavigation.some((value) => /my account|account settings|dashboard|notifications|messages|\/(?:account|dashboard|settings|profile|user|users|member|members|home)(?:\/|$)/i.test(value)) ||
      ((redirected || authenticatedOnlyUrl) && sessionCookieNames.length > 0)
    );

  const base = {
    currentUrl,
    ...(registrationUrl ? { registrationUrl } : {}),
    redirected,
    cookieNames,
    sessionCookieNames,
    authenticatedMarkers,
    loginSelectors,
    visibleStatusText,
    accountNavigation,
    registrationFormPresent,
    loginFormPresent,
    emailVerificationText,
    assignedUsernameVisible,
    ...(apiStatusEvidence ? { apiStatusEvidence } : {})
  };

  const build = (
    outcome: PostRegistrationAuthOutcome,
    confidence: PostRegistrationAuthConfidence,
    reason: string,
    signals: string[]
  ): PostRegistrationAuthEvidence => ({
    outcome,
    confidence,
    reason,
    signals: signals.filter(Boolean),
    ...base
  });

  if (emailVerificationText) {
    return build("email_verification_required", "high", "The post-registration page requires email verification", [
      "email_verification_text"
    ]);
  }
  if (pendingModeration) {
    return build("pending_moderation", "high", "The account is pending site moderation or approval", [
      "pending_moderation_text"
    ]);
  }
  if (authenticationFailureSignal) {
    return build("authentication_failed", "high", "The page reports that authentication failed", [
      "authentication_failure_text"
    ]);
  }
  if (strongAuthenticatedEvidence) {
    return build("authenticated_session_confirmed", authenticatedSignal || assignedUsernameVisible ? "high" : "medium", "The current post-registration browser session is authenticated", [
      authenticatedSignal ? "logout_or_signout_marker" : "",
      assignedUsernameVisible ? "assigned_username_visible" : "",
      accountNavigation.length ? "account_navigation" : "",
      authenticatedOnlyUrl ? "authenticated_only_url" : "",
      sessionCookieNames.length ? "session_cookie_names" : "",
      apiStatusEvidence ? "authenticated_api_status" : "",
      registrationFormPresent ? "stale_registration_form_present" : ""
    ]);
  }
  if (successSignal && loginFormPresent) {
    return build(exactLoginAvailable ? "exact_login_available" : "login_form_available", "high", exactLoginAvailable
      ? "The account was created and an exact login form is available"
      : "The account was created and a login form is available", [
      "account_created_text",
      exactLoginAvailable ? "exact_login_available" : "login_form_available"
    ]);
  }
  if (loginFormPresent) {
    return build(exactLoginAvailable ? "exact_login_available" : "login_form_available", "medium", exactLoginAvailable
      ? "An exact same-page login form is available for assigned credentials"
      : "A same-page login form is available for assigned credentials", [
      exactLoginAvailable ? "exact_login_available" : "login_form_available"
    ]);
  }
  if (successSignal) {
    return build("account_created_login_required", "medium", "The account appears created, but no authenticated session is confirmed", [
      "account_created_text",
      redirected ? "redirected" : ""
    ]);
  }
  if (hasValidation) {
    return build("authentication_failed", "medium", "Validation or authentication text prevents confirming the session", [
      validationMessages.length ? "validation_text" : ""
    ]);
  }
  if ((authenticatedOnlyUrl || sessionCookieNames.length > 0 || accountNavigation.length > 0) && sameSite) {
    return build("session_ambiguous", "low", "The page has weak session hints, but no strong authenticated marker", [
      authenticatedOnlyUrl ? "authenticated_only_url" : "",
      sessionCookieNames.length ? "session_cookie_names" : "",
      accountNavigation.length ? "account_navigation" : ""
    ]);
  }
  return build("login_form_missing", "low", "No authenticated session or usable login form was detected after registration", [
    redirected ? "redirected" : "no_redirect",
    registrationFormPresent ? "registration_form_present" : ""
  ]);
}

function hasExactLoginSelectors(selectors: string[]) {
  const joined = selectors.join(" ");
  return /form(?:#[A-Za-z][A-Za-z0-9_-]{0,80}|\[name=['"][A-Za-z][A-Za-z0-9_-]{0,80}['"]\])/.test(joined) &&
    /input(?:#[A-Za-z][A-Za-z0-9_-]{0,80}|\[name=['"][A-Za-z][A-Za-z0-9_-]{0,80}['"]\]|\[type=['"]?email['"]?\])/.test(joined) &&
    /input(?:#[A-Za-z][A-Za-z0-9_-]{0,80}|\[name=['"][A-Za-z][A-Za-z0-9_-]{0,80}['"]\]|\[type=['"]?password['"]?\])/.test(joined) &&
    /(?:button|input)(?:#[A-Za-z][A-Za-z0-9_-]{0,80}|\[type=['"]?submit['"]?\])/.test(joined);
}

function sanitizeList(values: unknown[] | undefined) {
  return (values ?? [])
    .map(sanitizeRegistrationDiagnostic)
    .filter(Boolean)
    .slice(0, 12);
}

function sanitizeCookieNames(values: unknown[] | undefined) {
  return [...new Set((values ?? [])
    .map((value) => {
      const rawName = typeof value === "string" ? value.split(/[=;]/)[0] : value;
      return sanitizeRegistrationDiagnostic(rawName).replace(/[^A-Za-z0-9_.-]/g, "").slice(0, 120);
    })
    .filter(Boolean))]
    .slice(0, 24);
}

function sanitizeAuthUrl(rawUrl: string) {
  try {
    const url = new URL(rawUrl);
    url.username = "";
    url.password = "";
    url.hash = "";
    for (const key of [...url.searchParams.keys()]) {
      if (/(?:token|code|secret|key|password|email|auth|jwt|session|sid|phpsessid)/i.test(key)) url.searchParams.delete(key);
    }
    return url.toString();
  } catch {
    return sanitizeRegistrationDiagnostic(rawUrl);
  }
}

function hasMeaningfulRedirect(registrationUrl: string | undefined, currentUrl: string) {
  if (!registrationUrl) return false;
  try {
    const registration = new URL(registrationUrl);
    const current = new URL(currentUrl);
    return registration.origin !== current.origin || normalizePath(registration.pathname) !== normalizePath(current.pathname);
  } catch {
    return registrationUrl !== currentUrl;
  }
}

function isLikelyAuthenticatedOnlyPage(rawUrl: string) {
  try {
    const url = new URL(rawUrl);
    return /\/(?:account|dashboard|settings|profile|user|users|member|members|home|notifications|messages)(?:\/|$)/i.test(url.pathname);
  } catch {
    return false;
  }
}

function isSameSiteUrl(rawUrl: string, siteDomain: string) {
  try {
    const url = new URL(rawUrl);
    return normalizeHost(url.hostname) === normalizeHost(siteDomain) || normalizeHost(url.hostname).endsWith(`.${normalizeHost(siteDomain)}`);
  } catch {
    return false;
  }
}

function normalizeHost(value: string) {
  return value.trim().toLowerCase().replace(/^www\./, "");
}

function normalizePath(value: string) {
  return value.replace(/\/+$/, "") || "/";
}
