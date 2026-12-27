import { record, stringValue, type Step } from "./primitives";

type ExactObservedAuthenticatedLoginContract = {
  version: 1;
  kind: "authenticated_login_observed_v1";
  loginEntryUrl: string;
  observedUrl: string;
  observedAt: string;
  formSelector: string;
  formAction: string;
  identifierSelector: string;
  identifierKind: "email" | "username" | "username_or_email";
  passwordSelector: string;
  submitSelector: string;
};

/**
 * Compiles only the immutable, typed observation emitted by the GET-only
 * login-contract lane.  This is intentionally stricter than the generic
 * registration map because the resulting worker step will type credentials.
 */
function exactObservedAuthenticatedLoginContract(input: unknown): ExactObservedAuthenticatedLoginContract | null {
  const contract = record(input);
  if (contract?.version !== 1 || contract.kind !== "authenticated_login_observed_v1") return null;
  if (
    contract.identifierKind !== "email" &&
    contract.identifierKind !== "username" &&
    contract.identifierKind !== "username_or_email"
  ) return null;
  const loginEntryUrl = exactObservedLoginUrl(contract.loginEntryUrl);
  const observedUrl = exactObservedLoginUrl(contract.observedUrl);
  const formAction = exactObservedLoginUrl(contract.formAction);
  const observedAt = stringValue(contract.observedAt);
  const formSelector = exactObservedFormSelector(contract.formSelector);
  const identifierSelector = exactObservedInputSelector(contract.identifierSelector);
  const passwordSelector = exactObservedInputSelector(contract.passwordSelector);
  const submitSelector = exactObservedSubmitSelector(contract.submitSelector, formSelector?.id ?? null);
  if (
    !loginEntryUrl || !observedUrl || !formAction || !observedAt || !formSelector || !identifierSelector || !passwordSelector || !submitSelector ||
    loginEntryUrl.origin !== observedUrl.origin || observedUrl.origin !== formAction.origin ||
    !Number.isFinite(new Date(observedAt).getTime())
  ) return null;
  return {
    version: 1,
    kind: "authenticated_login_observed_v1",
    loginEntryUrl: loginEntryUrl.toString(),
    observedUrl: observedUrl.toString(),
    observedAt,
    formSelector: formSelector.selector,
    formAction: formAction.toString(),
    identifierSelector,
    identifierKind: contract.identifierKind,
    passwordSelector,
    submitSelector
  };
}

function exactObservedLoginUrl(input: unknown) {
  const raw = stringValue(input);
  if (!raw) return null;
  try {
    const url = new URL(raw);
    return url.protocol === "https:" && !url.username && !url.password && !url.port && !url.hash ? url : null;
  } catch {
    return null;
  }
}

function exactObservedFormSelector(input: unknown) {
  const value = stringValue(input);
  const match = value ? /^form#([A-Za-z][A-Za-z0-9_-]{0,80})$/.exec(value) : null;
  return match ? { selector: value!, id: match[1] } : null;
}

function exactObservedInputSelector(input: unknown) {
  const value = stringValue(input);
  return value && /^input#[A-Za-z][A-Za-z0-9_-]{0,80}$/.test(value) ? value : null;
}

function exactObservedSubmitSelector(input: unknown, formId: string | null) {
  const value = stringValue(input);
  if (!value || !formId) return null;
  return /^#[A-Za-z][A-Za-z0-9_-]{0,80}$/.test(value) ||
    value === `form#${formId} button[type='submit']` ||
    value === `form#${formId} input[type='submit']`
    ? value
    : null;
}

export function buildGenericFreshLoginResumeSchema(
  registrationMap: Record<string, unknown> | null,
  registrationUrl: string,
  emailSelector: string | null,
  passwordSelector: string | null,
  registrationProbe: Record<string, unknown> | null
): Record<string, unknown> | null {
  const exactAuthenticatedLogin = exactObservedAuthenticatedLoginContract(registrationMap?.authenticatedLogin);
  const freshLoginAuthReasons = [
    "Authenticated mapping credentials were rejected",
    "Authenticated mapping login was not confirmed"
  ];
  const continuingGenericResume =
    registrationProbe?.status === "failed" &&
    registrationProbe?.registrationAdapter === "generic_fresh_login_resume_v1" &&
    (
      registrationProbe?.errorType === "captcha" ||
      (
        registrationProbe?.errorType === "auth" &&
        String(registrationProbe?.stage ?? "").endsWith(":verifyFreshAuthenticatedSession") &&
        freshLoginAuthReasons.includes(String(registrationProbe?.reason ?? ""))
      )
    );
  const initialFreshLoginAuthFailure =
    registrationProbe?.status === "failed" &&
    [null, "wowonder_standard_registration_v1"].includes(stringValue(registrationProbe?.registrationAdapter)) &&
    registrationProbe?.errorType === "auth" &&
    String(registrationProbe?.stage ?? "").endsWith(":verifyFreshAuthenticatedSession") &&
    freshLoginAuthReasons.includes(String(registrationProbe?.reason ?? ""));
  const freshLoginMayNeedEmailConfirmation =
    (continuingGenericResume || initialFreshLoginAuthFailure) &&
    registrationProbe?.errorType === "auth" &&
    String(registrationProbe?.stage ?? "").endsWith(":verifyFreshAuthenticatedSession") &&
    freshLoginAuthReasons.includes(String(registrationProbe?.reason ?? ""));
  const emailConfirmationAlreadyTried =
    freshLoginMayNeedEmailConfirmation &&
    /playwright_steps:3:/i.test(String(registrationProbe?.stage ?? ""));
  const initialUnconfirmedRegistration =
    registrationProbe?.status === "failed" &&
    [
      "Registration completion could not be confirmed",
      "Registration form is still present after submission",
      "Registration outcome is ambiguous"
    ].includes(String(registrationProbe?.reason ?? "")) &&
    registrationProbe?.errorType === "validation" &&
    String(registrationProbe?.stage ?? "").endsWith(":registrationCheckpoint");
  // A recorded exact contract is the only exception to the normal generic
  // resume stop on "No usable login form". It contains the actual login URL
  // and stable controls, so the worker can use its dedicated fail-closed
  // contract path instead of scanning links or deriving /register -> /login.
  const exactNoFormRecovery =
    Boolean(exactAuthenticatedLogin) &&
    registrationProbe?.status === "failed" &&
    registrationProbe?.registrationAdapter === "generic_fresh_login_resume_v1" &&
    registrationProbe?.errorType === "auth" &&
    String(registrationProbe?.stage ?? "").endsWith(":verifyFreshAuthenticatedSession") &&
    String(registrationProbe?.reason ?? "") === "No usable login form for authenticated mapping";
  if (
    (!initialUnconfirmedRegistration && !continuingGenericResume && !initialFreshLoginAuthFailure && !exactNoFormRecovery) ||
    emailConfirmationAlreadyTried ||
    !stringValue(registrationProbe?.screenshotPath) ||
    (!exactAuthenticatedLogin && (!emailSelector || !passwordSelector))
  ) return null;

  try {
    const url = new URL(registrationUrl);
    if (!["http:", "https:"].includes(url.protocol)) return null;
    const loginStartUrl = exactAuthenticatedLogin?.loginEntryUrl ?? url.toString();
    const confirmationSteps: Step[] = freshLoginMayNeedEmailConfirmation
      ? [{
          action: "openEmailLinkIfAvailable",
          urlContains: url.hostname,
          fromContains: url.hostname,
          saveAs: "emailLink",
          open: true,
          timeoutMs: 60_000,
          pollIntervalMs: 5_000,
          lookbackMs: 24 * 60 * 60_000
        }]
      : [];
    return {
      kind: "playwright_steps",
      probeOnly: true,
      registrationAdapter: "generic_fresh_login_resume_v1",
      registrationMapVersion: registrationMap?.version,
      steps: [
        { action: "goto", url: loginStartUrl },
        ...confirmationSteps,
        {
          action: "verifyFreshAuthenticatedSession",
          startUrl: loginStartUrl,
          timeoutMs: 120_000,
          ...(exactAuthenticatedLogin ? { authenticatedLoginContract: exactAuthenticatedLogin } : {})
        },
        { action: "saveCurrentUrl", saveAs: "profileUrl" },
        { action: "capturePostRegistrationEvidence", maxFields: 40 },
        { action: "screenshot", name: "registration-probe-generic-fresh-login-resume" }
      ],
      retryPolicy: {
        retryableErrorTypes: ["timeout", "network", "rate_limited"],
        nonRetryableErrorTypes: ["captcha", "auth", "validation", "manual_review"]
      },
      success: { profileUrl: "{{profileUrl}}" }
    };
  } catch {
    return null;
  }
}
