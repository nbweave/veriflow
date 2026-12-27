export type GenericRegistrationOutcome =
  | "account_created"
  | "email_verification_required"
  | "validation_error"
  | "duplicate_account"
  | "captcha_failed"
  | "pending_moderation"
  | "redirect_success"
  | "still_on_registration_with_errors"
  | "ambiguous";

export type RegistrationOutcomeConfidence = "high" | "medium" | "low";

export interface RegistrationOutcomeInvalidField {
  name?: string;
  id?: string;
  type?: string;
  pattern?: string;
  minLength?: number;
  maxLength?: number;
  required?: boolean;
  message?: string;
}

export interface RegistrationOutcomeSnapshot {
  captchaSelector?: string;
  registrationForm?: string;
  loginForm?: string;
  authenticatedSignal?: string;
  accountCreatedSignal?: string;
  authenticationFailureSignal?: string;
  serverErrorSignal?: string;
  emailConfirmationRequired?: boolean;
  registrationClosed?: boolean;
  validationMessages?: unknown[];
  invalidFields?: RegistrationOutcomeInvalidField[];
  successMessages?: unknown[];
  accountNavigation?: unknown[];
  disabledOrReadonlyRegistrationForm?: boolean;
}

export interface RegistrationOutcomeCookieSignals {
  totalCookieCount: number;
  sessionLikeCookieCount: number;
}

export interface RegistrationOutcomeInput {
  registrationUrl?: string;
  currentUrl: string;
  snapshot: RegistrationOutcomeSnapshot;
  redirected?: boolean;
  captchaSolvedRecently?: boolean;
  freshLoginVerificationPending?: boolean;
  assignedUsernameVisible?: boolean;
  cookieSignals?: Partial<RegistrationOutcomeCookieSignals>;
}

export interface RegistrationOutcomeEvidence {
  outcome: GenericRegistrationOutcome;
  confidence: RegistrationOutcomeConfidence;
  reason: string;
  signals: string[];
  registrationUrl?: string;
  currentUrl: string;
  redirected: boolean;
  registrationFormPresent: boolean;
  loginFormPresent: boolean;
  validationMessages: string[];
  invalidFields: RegistrationOutcomeInvalidField[];
  successMessages: string[];
  accountNavigation: string[];
  captchaSelector?: string;
  captchaSolvedRecently: boolean;
  authenticatedSignal?: string;
  accountCreatedSignal?: string;
  authenticationFailureSignal?: string;
  serverErrorSignal?: string;
  emailConfirmationRequired: boolean;
  disabledOrReadonlyRegistrationForm: boolean;
  sessionCookieCount: number;
  sessionLikeCookieCount: number;
  assignedUsernameVisible: boolean;
}

const DUPLICATE_ACCOUNT_PATTERN =
  /\b(?:already (?:exists|registered|taken|in use)|(?:e-?mail|email|username|user name|login|account).{0,80}(?:already|exists|taken|registered|in use)|duplicate (?:account|user|email|username))\b/i;

const PENDING_MODERATION_PATTERN =
  /\b(?:pending (?:approval|moderation|review)|pending (?:admin|administrator|moderator|manual) (?:approval|review)|await(?:ing)? (?:admin|administrator|moderator|manual) (?:approval|review)|must be approved|will be reviewed|under review|administrator approval|required approval)\b/i;

const SUCCESS_PATTERN =
  /\b(?:account (?:created|has been created|is ready|validated)|registration (?:successful|complete|completed)|successfully registered|thanks? for registering|thank you for registering|welcome(?:,|\s)+[^.!?]{0,80})\b/i;

const ACCOUNT_NAVIGATION_PATTERN =
  /\b(?:log.?out|sign.?out|my account|account settings|profile|my profile|dashboard|settings|notifications|messages)\b|\/(?:logout|signout|profile|account|dashboard|settings|user|users|member|members|home)(?:\/|$)/i;

const AUTHENTICATED_ONLY_PATH_PATTERN =
  /\/(?:account|dashboard|settings|user|users|member|members|home)(?:\/|$)/i;

export function analyzeGenericRegistrationOutcome(input: RegistrationOutcomeInput): RegistrationOutcomeEvidence {
  const snapshot = input.snapshot ?? {};
  const validationMessages = sanitizeList(snapshot.validationMessages);
  const successMessages = sanitizeList(snapshot.successMessages);
  const accountNavigation = sanitizeList(snapshot.accountNavigation);
  const invalidFields = sanitizeInvalidFields(snapshot.invalidFields);
  const captchaSelector = sanitizeRegistrationDiagnostic(snapshot.captchaSelector);
  const authenticatedSignal = sanitizeRegistrationDiagnostic(snapshot.authenticatedSignal);
  const accountCreatedSignal = sanitizeRegistrationDiagnostic(snapshot.accountCreatedSignal);
  const authenticationFailureSignal = sanitizeRegistrationDiagnostic(snapshot.authenticationFailureSignal);
  const serverErrorSignal = sanitizeRegistrationDiagnostic(snapshot.serverErrorSignal);
  const currentUrl = sanitizeRegistrationUrl(input.currentUrl);
  const registrationUrl = input.registrationUrl ? sanitizeRegistrationUrl(input.registrationUrl) : undefined;
  const redirected = input.redirected ?? hasMeaningfulRegistrationRedirect(input.registrationUrl, input.currentUrl);
  const sessionCookieCount = Math.max(0, Math.trunc(Number(input.cookieSignals?.totalCookieCount ?? 0)));
  const sessionLikeCookieCount = Math.max(0, Math.trunc(Number(input.cookieSignals?.sessionLikeCookieCount ?? 0)));
  const captchaSolvedRecently = Boolean(input.captchaSolvedRecently);
  const emailConfirmationRequired = Boolean(snapshot.emailConfirmationRequired);
  const assignedUsernameVisible = Boolean(input.assignedUsernameVisible);
  const registrationFormPresent = Boolean(snapshot.registrationForm);
  const loginFormPresent = Boolean(snapshot.loginForm);
  const disabledOrReadonlyRegistrationForm = Boolean(snapshot.disabledOrReadonlyRegistrationForm);
  const allMessages = [
    ...validationMessages,
    ...successMessages,
    ...accountNavigation,
    accountCreatedSignal,
    authenticationFailureSignal
  ].filter(Boolean).join(" ");
  const duplicateAccount = DUPLICATE_ACCOUNT_PATTERN.test(allMessages);
  const pendingModeration = PENDING_MODERATION_PATTERN.test(allMessages);
  const successSignal = Boolean(accountCreatedSignal) || successMessages.some((message) => SUCCESS_PATTERN.test(message));
  const accountNavigationSignal = Boolean(authenticatedSignal) || accountNavigation.some((message) => ACCOUNT_NAVIGATION_PATTERN.test(message));
  const authenticatedOnlyPage = isLikelyAuthenticatedOnlyPage(input.currentUrl);
  const hasValidationEvidence = validationMessages.length > 0 || invalidFields.length > 0 || Boolean(authenticationFailureSignal);

  const base = {
    registrationUrl,
    currentUrl,
    redirected,
    registrationFormPresent,
    loginFormPresent,
    validationMessages,
    invalidFields,
    successMessages,
    accountNavigation,
    ...(captchaSelector ? { captchaSelector } : {}),
    captchaSolvedRecently,
    ...(authenticatedSignal ? { authenticatedSignal } : {}),
    ...(accountCreatedSignal ? { accountCreatedSignal } : {}),
    ...(authenticationFailureSignal ? { authenticationFailureSignal } : {}),
    ...(serverErrorSignal ? { serverErrorSignal } : {}),
    emailConfirmationRequired,
    disabledOrReadonlyRegistrationForm,
    sessionCookieCount,
    sessionLikeCookieCount,
    assignedUsernameVisible
  };

  const build = (
    outcome: GenericRegistrationOutcome,
    confidence: RegistrationOutcomeConfidence,
    reason: string,
    signals: string[]
  ): RegistrationOutcomeEvidence => ({
    outcome,
    confidence,
    reason,
    signals: signals.filter(Boolean),
    ...base
  });

  if (emailConfirmationRequired) {
    return build("email_verification_required", "high", "The page requires email verification before registration can continue", [
      "email_verification_text"
    ]);
  }
  if (duplicateAccount) {
    return build("duplicate_account", "high", "The registration response reports that the account identity already exists", [
      "duplicate_account_message",
      registrationFormPresent ? "registration_form_present" : ""
    ]);
  }
  if (pendingModeration) {
    return build("pending_moderation", "high", "The registration response reports that account approval or moderation is pending", [
      "pending_moderation_message"
    ]);
  }
  if (serverErrorSignal) {
    return build("validation_error", "high", "The registration response exposes a server-side application error", [
      "server_response_error"
    ]);
  }
  if (captchaSelector && !successSignal && !accountNavigationSignal) {
    return build("captcha_failed", captchaSolvedRecently ? "high" : "medium", captchaSolvedRecently
      ? "A CAPTCHA token was applied, but the page still blocks registration completion"
      : "The registration flow is blocked by a CAPTCHA challenge", [
      "captcha_present",
      captchaSolvedRecently ? "captcha_token_attempted" : ""
    ]);
  }
  if (successSignal) {
    return build("account_created", "high", "The page exposes an account-created or registration-success signal", [
      "success_banner",
      registrationFormPresent ? "registration_form_still_present" : ""
    ]);
  }
  if (
    redirected &&
    !registrationFormPresent &&
    !loginFormPresent &&
    !captchaSelector &&
    !hasValidationEvidence &&
    (accountNavigationSignal || authenticatedOnlyPage || sessionCookieCount > 0 || sessionLikeCookieCount > 0)
  ) {
    return build("redirect_success", accountNavigationSignal || sessionLikeCookieCount > 0 ? "high" : "medium", "The flow redirected away from registration and exposed authenticated-page evidence", [
      "redirected",
      accountNavigationSignal ? "account_navigation" : "",
      authenticatedOnlyPage ? "authenticated_only_page" : "",
      sessionCookieCount > 0 ? "session_cookies_present" : "",
      sessionLikeCookieCount > 0 ? "session_like_cookies_present" : ""
    ]);
  }
  if (accountNavigationSignal && !hasValidationEvidence && !captchaSelector) {
    return build("account_created", "high", "The page exposes authenticated account navigation after registration", [
      "account_navigation",
      registrationFormPresent ? "registration_form_still_present" : ""
    ]);
  }
  if (assignedUsernameVisible && !hasValidationEvidence && !captchaSelector) {
    return build("account_created", "medium", "The assigned username is visible after registration", [
      "assigned_username_visible"
    ]);
  }
  if (registrationFormPresent && hasValidationEvidence) {
    return build("still_on_registration_with_errors", "high", "The registration form remains visible with validation errors", [
      "registration_form_present",
      validationMessages.length > 0 ? "validation_summary" : "",
      invalidFields.length > 0 ? "visible_field_errors" : "",
      authenticationFailureSignal ? "authentication_failure_text" : ""
    ]);
  }
  if (hasValidationEvidence) {
    return build("validation_error", "high", "The registration response exposes validation or authentication failure evidence", [
      validationMessages.length > 0 ? "validation_summary" : "",
      invalidFields.length > 0 ? "visible_field_errors" : "",
      authenticationFailureSignal ? "authentication_failure_text" : ""
    ]);
  }
  if (
    !registrationFormPresent &&
    !loginFormPresent &&
    !captchaSelector &&
    !hasValidationEvidence &&
    (accountNavigationSignal || authenticatedOnlyPage || sessionCookieCount > 0 || sessionLikeCookieCount > 0)
  ) {
    return build("redirect_success", accountNavigationSignal || sessionLikeCookieCount > 0 ? "high" : "medium", "The registration form is gone and authenticated-page evidence is present", [
      accountNavigationSignal ? "account_navigation" : "",
      authenticatedOnlyPage ? "authenticated_only_page" : "",
      sessionCookieCount > 0 ? "session_cookies_present" : "",
      sessionLikeCookieCount > 0 ? "session_like_cookies_present" : ""
    ]);
  }
  if (registrationFormPresent) {
    return build("ambiguous", "low", "The registration form remains visible without success, validation, CAPTCHA, email, or authenticated evidence", [
      "registration_form_present",
      disabledOrReadonlyRegistrationForm ? "registration_form_disabled_or_readonly" : ""
    ]);
  }
  return build("ambiguous", "low", "Registration completion could not be confirmed from generic post-submit evidence", [
    redirected ? "redirected" : "no_redirect",
    input.freshLoginVerificationPending ? "fresh_login_verification_pending" : ""
  ]);
}

export function isSuccessfulRegistrationOutcome(outcome: GenericRegistrationOutcome) {
  return outcome === "account_created" || outcome === "redirect_success";
}

export function registrationOutcomeErrorType(outcome: GenericRegistrationOutcome) {
  switch (outcome) {
    case "captcha_failed":
      return "captcha";
    case "email_verification_required":
      return "auth";
    case "pending_moderation":
      return "manual_review";
    default:
      return "validation";
  }
}

export function registrationOutcomeManualReviewCode(outcome: GenericRegistrationOutcome) {
  switch (outcome) {
    case "email_verification_required":
      return "registration_email_confirmation_required";
    case "validation_error":
      return "registration_validation_error";
    case "duplicate_account":
      return "registration_duplicate_account";
    case "captcha_failed":
      return "registration_captcha_deferred";
    case "pending_moderation":
      return "registration_pending_moderation";
    case "still_on_registration_with_errors":
      return "registration_form_rejected";
    case "ambiguous":
      return "registration_ambiguous";
    case "account_created":
      return "registration_account_created";
    case "redirect_success":
      return "registration_redirect_success";
  }
}

export function registrationOutcomeFailureMessage(outcome: GenericRegistrationOutcome) {
  switch (outcome) {
    case "email_verification_required":
      return "Email confirmation is required before registration can continue";
    case "validation_error":
      return "Registration returned validation errors";
    case "duplicate_account":
      return "Registration returned duplicate account errors";
    case "captcha_failed":
      return "CAPTCHA blocks registration completion";
    case "pending_moderation":
      return "Registration is pending site moderation";
    case "still_on_registration_with_errors":
      return "Registration form returned validation errors";
    case "ambiguous":
      return "Registration outcome is ambiguous";
    case "account_created":
      return "Registration account creation was confirmed";
    case "redirect_success":
      return "Registration redirect success was confirmed";
  }
}

export function sanitizeRegistrationDiagnostic(message: unknown) {
  if (typeof message !== "string") return "";
  return message
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, "[email]")
    .replace(/\b([A-Za-z0-9_-]*(?:api[_-]?key|token|code|key|password|secret|clientKey|g-recaptcha-response|email))\s*[:=]\s*\S+/gi, "$1=[redacted]")
    .replace(/\b[A-Za-z0-9_-]{40,}\b/g, "[redacted]")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 300);
}

function sanitizeList(values: unknown[] | undefined) {
  return (values ?? [])
    .map(sanitizeRegistrationDiagnostic)
    .filter(Boolean)
    .slice(0, 12);
}

function sanitizeInvalidFields(fields: RegistrationOutcomeInvalidField[] | undefined) {
  return (fields ?? []).slice(0, 12).map((field) => ({
    name: sanitizeRegistrationDiagnostic(field.name).slice(0, 120),
    id: sanitizeRegistrationDiagnostic(field.id).slice(0, 120),
    type: sanitizeRegistrationDiagnostic(field.type).slice(0, 40),
    pattern: sanitizeRegistrationDiagnostic(field.pattern),
    minLength: Number.isFinite(field.minLength) && field.minLength ? field.minLength : 0,
    maxLength: Number.isFinite(field.maxLength) && field.maxLength ? field.maxLength : 0,
    required: Boolean(field.required),
    message: sanitizeRegistrationDiagnostic(field.message)
  }));
}

function sanitizeRegistrationUrl(rawUrl: string) {
  try {
    const url = new URL(rawUrl);
    url.username = "";
    url.password = "";
    url.search = "";
    url.hash = "";
    return url.toString();
  } catch {
    return sanitizeRegistrationDiagnostic(rawUrl);
  }
}

function hasMeaningfulRegistrationRedirect(registrationUrl: string | undefined, currentUrl: string) {
  if (!registrationUrl) return false;
  try {
    const start = new URL(registrationUrl);
    const current = new URL(currentUrl, start);
    return start.origin !== current.origin || normalizePath(start.pathname) !== normalizePath(current.pathname);
  } catch {
    return false;
  }
}

function normalizePath(pathname: string) {
  return pathname.replace(/\/+$/, "") || "/";
}

function isLikelyAuthenticatedOnlyPage(rawUrl: string) {
  try {
    const url = new URL(rawUrl);
    return AUTHENTICATED_ONLY_PATH_PATTERN.test(url.pathname);
  } catch {
    return false;
  }
}
