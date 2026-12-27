const EXACT_OSSN_REGISTRATION_FIELDS: Record<string, string> = {
  formSelector: "form#ossn-home-signup",
  firstNameSelector: "input[name='firstname']",
  lastNameSelector: "input[name='lastname']",
  emailSelector: "input[name='email']",
  emailConfirmationSelector: "input[name='email_re']",
  usernameSelector: "input[name='username']",
  passwordSelector: "input[name='password']",
  birthdateSelector: "input[name='birthdate']",
  genderSelector: "input[name='gender']",
  submitSelector: "#ossn-submit-button"
};

export interface ExactOssnRegistrationFamilyContract {
  registrationUrl: string;
  registrationActionUrl: string;
  homeUrl: string;
  loginUrl: string;
  publicProfileUrl(username: string): string | null;
}

/**
 * Accepts only the OSSN signup contract captured by intake. The action URL is
 * observed per installation because OSSN may live below a path such as /chat/;
 * all selectors and the /action/user/register suffix are invariant.
 */
export function exactOssnRegistrationFamilyContract(
  registrationMapInput: unknown,
  registrationUrlOverride?: unknown
): ExactOssnRegistrationFamilyContract | null {
  const registrationMap = record(registrationMapInput);
  const fields = record(registrationMap?.fields);
  const submit = record(registrationMap?.submit);
  const contract = record(registrationMap?.extendedRegistration);
  const registrationUrlRaw = stringValue(registrationUrlOverride) ?? stringValue(registrationMap?.registrationUrl);
  const actionUrlRaw = stringValue(contract?.registrationActionUrl);
  if (!registrationUrlRaw || !actionUrlRaw || !contract) return null;

  if (
    contract.kind !== "ossn_standard_v1" ||
    Object.entries(EXACT_OSSN_REGISTRATION_FIELDS).some(([key, value]) => contract[key] !== value) ||
    (contract.gdprTermsSelector !== undefined && contract.gdprTermsSelector !== "input[name='gdpr_agree']")
  ) return null;
  if (
    exactDetectedSelector(fields?.email) !== EXACT_OSSN_REGISTRATION_FIELDS.emailSelector ||
    exactDetectedSelector(fields?.password) !== EXACT_OSSN_REGISTRATION_FIELDS.passwordSelector ||
    // Historical intake calls the first-name control "username". Keep that
    // explicit quirk in the contract instead of guessing a replacement field.
    exactDetectedSelector(fields?.username) !== EXACT_OSSN_REGISTRATION_FIELDS.firstNameSelector ||
    submit?.selector !== EXACT_OSSN_REGISTRATION_FIELDS.submitSelector
  ) return null;

  const evidence = arrayValue(submit?.evidence).map(stringValue).filter((value): value is string => Boolean(value));
  if (!evidence.includes("form id=ossn-home-signup")) return null;

  try {
    const registrationUrl = new URL(registrationUrlRaw);
    const actionUrl = new URL(actionUrlRaw);
    if (
      !["http:", "https:"].includes(registrationUrl.protocol) ||
      registrationUrl.username ||
      registrationUrl.password ||
      registrationUrl.search ||
      registrationUrl.hash ||
      actionUrl.protocol !== registrationUrl.protocol ||
      actionUrl.host !== registrationUrl.host ||
      actionUrl.username ||
      actionUrl.password ||
      actionUrl.search ||
      actionUrl.hash ||
      !normalizePath(actionUrl.pathname).endsWith("/action/user/register") ||
      !evidence.some((entry) => {
        if (!entry.startsWith("form action=")) return false;
        try {
          return new URL(entry.slice("form action=".length), registrationUrl).toString() === actionUrl.toString();
        } catch {
          return false;
        }
      })
    ) return null;

    const suffix = "/action/user/register";
    const normalizedActionPath = normalizePath(actionUrl.pathname);
    const applicationPath = normalizedActionPath.slice(0, -suffix.length);
    const homeUrl = new URL(`${applicationPath}/home`, actionUrl.origin).toString();
    const loginUrl = new URL(`${applicationPath}/login`, actionUrl.origin).toString();
    return {
      registrationUrl: registrationUrl.toString(),
      registrationActionUrl: actionUrl.toString(),
      homeUrl,
      loginUrl,
      publicProfileUrl(usernameInput: string) {
        const username = usernameInput.trim();
        if (!/^[a-z0-9][a-z0-9._-]{1,63}$/i.test(username)) return null;
        return new URL(`${applicationPath}/u/${encodeURIComponent(username)}`, actionUrl.origin).toString();
      }
    };
  } catch {
    return null;
  }
}

export function sameExactOssnPage(leftInput: unknown, rightInput: unknown) {
  const left = stringValue(leftInput);
  const right = stringValue(rightInput);
  if (!left || !right) return false;
  try {
    const leftUrl = new URL(left);
    const rightUrl = new URL(right);
    if (leftUrl.search || leftUrl.hash || rightUrl.search || rightUrl.hash) return false;
    return leftUrl.origin === rightUrl.origin && normalizePath(leftUrl.pathname) === normalizePath(rightUrl.pathname);
  } catch {
    return false;
  }
}

function exactDetectedSelector(input: unknown) {
  const field = record(input);
  return field?.source === "detected" ? stringValue(field.selector) : null;
}

function normalizePath(input: string) {
  const normalized = `/${input.split("/").filter(Boolean).join("/")}`;
  return normalized === "/" ? "/" : normalized.replace(/\/$/, "");
}

function record(input: unknown): Record<string, unknown> | null {
  return input && typeof input === "object" && !Array.isArray(input) ? input as Record<string, unknown> : null;
}

function stringValue(input: unknown): string | null {
  return typeof input === "string" && input.trim() ? input.trim() : null;
}

function arrayValue(input: unknown): unknown[] {
  return Array.isArray(input) ? input : [];
}
