const WORDPRESS_KIND = "wordpress_standard_password_reset_v1";
const BUDDYPRESS_KIND = "wordpress_buddypress_standard_v1";

export type ExactWordpressRegistrationFamilyContract =
  | {
      kind: typeof WORDPRESS_KIND;
      registrationUrl: string;
      loginUrl: string;
      passwordResetUrlContains: string;
      formSelector: "form#registerform[name='registerform']";
      usernameSelector: "input#user_login[name='user_login']";
      emailSelector: "input#user_email[name='user_email']";
      submitSelector: "input#wp-submit[name='wp-submit'][type='submit']";
      resetFormSelector: "form#resetpassform";
      resetPasswordSelector: "input#pass1[name='pass1']";
      resetPasswordConfirmationSelector: "input#pass2[name='pass2']";
      resetSubmitSelector: "button#wp-submit[type='submit'], input#wp-submit[type='submit']";
      publicSurfaceContract: "cohort:author_profile";
    }
  | {
      kind: typeof BUDDYPRESS_KIND;
      registrationUrl: string;
      loginUrl: string;
      formSelector: "form#signup_form[name='signup_form']";
      usernameSelector: "input#signup_username[name='signup_username']";
      emailSelector: "input#signup_email[name='signup_email']";
      passwordSelector: "input#signup_password[name='signup_password']";
      passwordConfirmationSelector: "input#signup_password_confirm[name='signup_password_confirm']";
      submitSelector: "input#signup_submit[name='signup_submit'][type='submit']";
      publicSurfaceContract: "surface_seed:community_member";
    };

/**
 * Converts only an explicit intake contract into executable registration
 * selectors. A URL containing wp-login.php is never sufficient: the contract
 * must have been captured from the current anonymous GET response first.
 */
export function exactWordpressRegistrationFamilyContract(input: unknown): ExactWordpressRegistrationFamilyContract | null {
  const map = record(input);
  const contract = record(map?.extendedRegistration);
  const fields = record(map?.fields);
  const submit = record(map?.submit);
  const registrationUrlRaw = stringValue(map?.registrationUrl);
  if (!contract || !registrationUrlRaw) return null;

  if (contract.kind === WORDPRESS_KIND) {
    const expected = {
      formSelector: "form#registerform[name='registerform']",
      usernameSelector: "input#user_login[name='user_login']",
      emailSelector: "input#user_email[name='user_email']",
      submitSelector: "input#wp-submit[name='wp-submit'][type='submit']",
      resetFormSelector: "form#resetpassform",
      resetPasswordSelector: "input#pass1[name='pass1']",
      resetPasswordConfirmationSelector: "input#pass2[name='pass2']",
      resetSubmitSelector: "button#wp-submit[type='submit'], input#wp-submit[type='submit']",
      publicSurfaceContract: "cohort:author_profile"
    } as const;
    if (Object.entries(expected).some(([key, value]) => contract[key] !== value)) return null;
    if (
      exactDetectedSelector(fields?.username) !== expected.usernameSelector ||
      exactDetectedSelector(fields?.email) !== expected.emailSelector ||
      submit?.selector !== expected.submitSelector
    ) return null;
    const registrationUrl = exactWordpressRegisterUrl(registrationUrlRaw);
    if (!registrationUrl || contract.registrationUrl !== registrationUrl.toString()) return null;
    const loginUrl = new URL(registrationUrl.toString());
    loginUrl.search = "";
    const passwordResetUrlContains = `${loginUrl.toString()}?action=rp`;
    if (contract.loginUrl !== loginUrl.toString() || contract.passwordResetUrlContains !== passwordResetUrlContains) return null;
    return { kind: WORDPRESS_KIND, registrationUrl: registrationUrl.toString(), loginUrl: loginUrl.toString(), passwordResetUrlContains, ...expected };
  }

  if (contract.kind === BUDDYPRESS_KIND) {
    const expected = {
      formSelector: "form#signup_form[name='signup_form']",
      usernameSelector: "input#signup_username[name='signup_username']",
      emailSelector: "input#signup_email[name='signup_email']",
      passwordSelector: "input#signup_password[name='signup_password']",
      passwordConfirmationSelector: "input#signup_password_confirm[name='signup_password_confirm']",
      submitSelector: "input#signup_submit[name='signup_submit'][type='submit']",
      publicSurfaceContract: "surface_seed:community_member"
    } as const;
    if (Object.entries(expected).some(([key, value]) => contract[key] !== value)) return null;
    if (
      exactDetectedSelector(fields?.username) !== expected.usernameSelector ||
      exactDetectedSelector(fields?.email) !== expected.emailSelector ||
      exactDetectedSelector(fields?.password) !== expected.passwordSelector ||
      exactDetectedSelector(fields?.passwordConfirmation) !== expected.passwordConfirmationSelector ||
      submit?.selector !== expected.submitSelector
    ) return null;
    const registrationUrl = exactSameOriginHttpsUrl(registrationUrlRaw);
    const loginUrl = exactSameOriginHttpsUrl(stringValue(contract.loginUrl));
    if (!registrationUrl || !loginUrl || contract.registrationUrl !== registrationUrl.toString() || loginUrl.origin !== registrationUrl.origin) return null;
    return { kind: BUDDYPRESS_KIND, registrationUrl: registrationUrl.toString(), loginUrl: loginUrl.toString(), ...expected };
  }

  return null;
}

/** A typed but malformed contract must block generic form guessing. */
export function hasTypedWordpressRegistrationContract(input: unknown) {
  const kind = stringValue(record(record(input)?.extendedRegistration)?.kind);
  return kind === WORDPRESS_KIND || kind === BUDDYPRESS_KIND;
}

/** Covers stock wp-login registration even when intake failed to form a contract. */
export function isWordpressLoginRegistrationRoute(input: unknown) {
  const url = exactSameOriginHttpsUrl(stringValue(input));
  return Boolean(
    url &&
    /\/wp-login\.php$/i.test(url.pathname) &&
    [...url.searchParams.entries()].length === 1 &&
    url.searchParams.get("action")?.toLowerCase() === "register"
  );
}

function exactWordpressRegisterUrl(input: string) {
  const url = exactSameOriginHttpsUrl(input);
  if (!url || !/\/wp-login\.php$/i.test(url.pathname) || [...url.searchParams.entries()].length !== 1 || url.searchParams.get("action")?.toLowerCase() !== "register") return null;
  return url;
}

function exactSameOriginHttpsUrl(input: string | null) {
  if (!input) return null;
  try {
    const url = new URL(input);
    if (url.protocol !== "https:" || url.username || url.password || url.hash) return null;
    return url;
  } catch {
    return null;
  }
}

function exactDetectedSelector(input: unknown) {
  const field = record(input);
  return field?.source === "detected" ? stringValue(field.selector) : null;
}

function record(input: unknown): Record<string, unknown> | null {
  return input && typeof input === "object" && !Array.isArray(input) ? input as Record<string, unknown> : null;
}

function stringValue(input: unknown): string | null {
  return typeof input === "string" && input.trim() ? input.trim() : null;
}
