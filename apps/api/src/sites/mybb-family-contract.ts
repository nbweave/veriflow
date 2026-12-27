const MYBB_KIND = "mybb_standard_image_captcha_v1";

const MYBB_FIELDS: Record<string, string> = {
  registrationFormSelector: "form[action='member.php']:has(input[name='action'][value='do_register'])",
  agreementFormSelector: "form[action='member.php']:has(input[name='action'][value='register'])",
  agreementSubmitSelector: "input[name='agree'][type='submit']",
  usernameSelector: "input[name='username']",
  emailSelector: "input[name='email']",
  emailConfirmationSelector: "input[name='email2']",
  passwordSelector: "input[name='password']",
  passwordConfirmationSelector: "input[name='password2']",
  captchaImageSelector: "img[src*='captcha.php?action=regimage']",
  captchaResponseSelector: "input[name='imagestring']",
  submitSelector: "input[name='regsubmit'][type='submit']"
};

export interface ExactMybbExtendedRegistrationContract {
  registrationUrl: string;
  agreementActionUrl: string;
  registrationFormSelector: string;
  agreementRequired: boolean;
  agreementFormSelector: string;
  agreementSubmitSelector: string;
  usernameSelector: string;
  emailSelector: string;
  emailConfirmationSelector: string;
  passwordSelector: string;
  passwordConfirmationSelector: string;
  captchaImageSelector: string;
  captchaResponseSelector: string;
  submitSelector: string;
  loginUrl: string;
  profileUrl: string;
  signatureUrl: string;
  publicProfileUrl(uid: number): string | null;
}

/**
 * Validates the fully observed, stock MyBB agreement contract. The exact
 * final registration controls are checked by the worker immediately after
 * accepting the agreement and before it fills credentials. In particular the
 * registration URL is supplied by intake and is never guessed from a bare
 * `member.php` URL.
 */
export function exactMybbExtendedRegistrationContract(
  registrationMapInput: unknown
): ExactMybbExtendedRegistrationContract | null {
  const registrationMap = record(registrationMapInput);
  const contract = record(registrationMap?.extendedRegistration);
  const registrationUrlRaw = stringValue(contract?.registrationUrl);
  const agreementActionUrlRaw = stringValue(contract?.agreementActionUrl);
  if (!contract || !registrationUrlRaw || !agreementActionUrlRaw || contract.kind !== MYBB_KIND) return null;
  if (Object.entries(MYBB_FIELDS).some(([key, value]) => contract[key] !== value)) return null;
  if (contract.agreementRequired !== true) return null;

  const submit = record(registrationMap?.submit);
  if (submit?.selector !== MYBB_FIELDS.agreementSubmitSelector) return null;

  const evidence = arrayValue(submit?.evidence).map(stringValue).filter((value): value is string => Boolean(value));
  if (!evidence.includes("form action=member.php") || !evidence.includes("input action=register") || !evidence.includes("mybb agreement form observed")) return null;

  try {
    const registrationUrl = new URL(registrationUrlRaw);
    const agreementActionUrl = new URL(agreementActionUrlRaw);
    if (
      registrationUrl.protocol !== "https:" ||
      registrationUrl.username ||
      registrationUrl.password ||
      registrationUrl.hash ||
      !registrationUrl.pathname.toLowerCase().endsWith("/member.php") ||
      queryValue(registrationUrl, "action")?.toLowerCase() !== "register" ||
      agreementActionUrl.origin !== registrationUrl.origin ||
      agreementActionUrl.username ||
      agreementActionUrl.password ||
      agreementActionUrl.hash ||
      agreementActionUrl.pathname !== registrationUrl.pathname ||
      agreementActionUrl.search
    ) return null;

    const memberUrl = new URL("member.php", registrationUrl);
    const userCpUrl = new URL("usercp.php", registrationUrl);
    return {
      registrationUrl: registrationUrl.toString(),
      agreementActionUrl: agreementActionUrl.toString(),
      agreementRequired: contract.agreementRequired,
      registrationFormSelector: MYBB_FIELDS.registrationFormSelector!,
      agreementFormSelector: MYBB_FIELDS.agreementFormSelector!,
      agreementSubmitSelector: MYBB_FIELDS.agreementSubmitSelector!,
      usernameSelector: MYBB_FIELDS.usernameSelector!,
      emailSelector: MYBB_FIELDS.emailSelector!,
      emailConfirmationSelector: MYBB_FIELDS.emailConfirmationSelector!,
      passwordSelector: MYBB_FIELDS.passwordSelector!,
      passwordConfirmationSelector: MYBB_FIELDS.passwordConfirmationSelector!,
      captchaImageSelector: MYBB_FIELDS.captchaImageSelector!,
      captchaResponseSelector: MYBB_FIELDS.captchaResponseSelector!,
      submitSelector: MYBB_FIELDS.submitSelector!,
      loginUrl: withQuery(memberUrl, { action: "login" }),
      profileUrl: withQuery(userCpUrl, { action: "profile" }),
      signatureUrl: withQuery(userCpUrl, { action: "editsig" }),
      publicProfileUrl(uid: number) {
        if (!Number.isSafeInteger(uid) || uid < 1) return null;
        return withQuery(memberUrl, { action: "profile", uid: String(uid) });
      }
    };
  } catch {
    return null;
  }
}

function withQuery(url: URL, entries: Record<string, string>) {
  const next = new URL(url.toString());
  next.search = "";
  for (const [key, value] of Object.entries(entries)) next.searchParams.set(key, value);
  return next.toString();
}

function queryValue(url: URL, name: string) {
  const expected = name.toLowerCase();
  return [...url.searchParams.entries()].find(([key]) => key.toLowerCase() === expected)?.[1] ?? null;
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
