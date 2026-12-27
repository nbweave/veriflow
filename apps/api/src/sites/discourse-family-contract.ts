const DISCOURSE_KIND = "discourse_standard_signup_v1";

const DISCOURSE_FIELDS = {
  formSelector: "form#new-account",
  emailSelector: "input#new-account-email",
  usernameSelector: "input#new-account-username",
  passwordSelector: "input#new-account-password",
  submitSelector: "button#create-account"
} as const;

export interface ExactDiscourseRegistrationFamilyContract {
  registrationUrl: string;
  signupApiUrl: string;
  profilePreferencesUrl: string;
  publicProfileExampleUrl: string | null;
  publicProfileRequired?: false;
  formSelector: typeof DISCOURSE_FIELDS.formSelector;
  emailSelector: typeof DISCOURSE_FIELDS.emailSelector;
  usernameSelector: typeof DISCOURSE_FIELDS.usernameSelector;
  passwordSelector: typeof DISCOURSE_FIELDS.passwordSelector;
  submitSelector: typeof DISCOURSE_FIELDS.submitSelector;
  publicProfileUrl(username: string): string | null;
}

/**
 * Validates an opt-in, browser-observed Discourse signup contract.
 *
 * Discourse is an SPA and its account endpoint is not a conventional HTML
 * form action.  We therefore require both the exact rendered controls and
 * the same-origin `/u` endpoint observed by the browser.  The concrete,
 * anonymous `/u/<member>/summary` example is also mandatory: a route-shaped
 * signup page alone is not proof that a created account has a public profile
 * surface.  Any variant, redirect, or partial observation returns null so the
 * caller can keep the candidate in manual review rather than guessing.
 */
export function exactDiscourseRegistrationFamilyContract(
  registrationMapInput: unknown,
  registrationUrlOverride?: unknown
): ExactDiscourseRegistrationFamilyContract | null {
  const registrationMap = record(registrationMapInput);
  const fields = record(registrationMap?.fields);
  const submit = record(registrationMap?.submit);
  const contract = record(registrationMap?.extendedRegistration);
  const registrationUrlRaw = stringValue(registrationUrlOverride) ?? stringValue(registrationMap?.registrationUrl);
  const signupApiUrlRaw = stringValue(contract?.signupApiUrl);
  const profilePreferencesUrlRaw = stringValue(contract?.profilePreferencesUrl);
  const publicProfileExampleUrlRaw = stringValue(contract?.publicProfileExampleUrl);
  const publicProfileRequired = contract?.publicProfileRequired !== false;
  if (!registrationMap || !contract || !registrationUrlRaw || !signupApiUrlRaw || !profilePreferencesUrlRaw || (publicProfileRequired && !publicProfileExampleUrlRaw)) return null;

  if (
    registrationMap.mode !== "registration" ||
    contract.kind !== DISCOURSE_KIND ||
    Object.entries(DISCOURSE_FIELDS).some(([key, value]) => contract[key] !== value) ||
    exactDetectedSelector(fields?.email) !== DISCOURSE_FIELDS.emailSelector ||
    exactDetectedSelector(fields?.username) !== DISCOURSE_FIELDS.usernameSelector ||
    exactDetectedSelector(fields?.password) !== DISCOURSE_FIELDS.passwordSelector ||
    submit?.selector !== DISCOURSE_FIELDS.submitSelector
  ) return null;

  const evidence = arrayValue(submit?.evidence).map(stringValue).filter((value): value is string => Boolean(value));
  if (!evidence.includes("form id=new-account") || !evidence.includes("discourse standard signup form observed")) return null;

  try {
    const registrationUrl = exactHttpUrl(registrationUrlRaw);
    const signupApiUrl = exactHttpUrl(signupApiUrlRaw);
    const profilePreferencesUrl = exactHttpUrl(profilePreferencesUrlRaw);
    const publicProfileExampleUrl = publicProfileExampleUrlRaw ? exactHttpUrl(publicProfileExampleUrlRaw) : null;
    if (!registrationUrl || !signupApiUrl || !profilePreferencesUrl || (publicProfileRequired && !publicProfileExampleUrl)) return null;
    if (
      signupApiUrl.origin !== registrationUrl.origin ||
      profilePreferencesUrl.origin !== registrationUrl.origin ||
      (publicProfileRequired && publicProfileExampleUrl?.origin !== registrationUrl.origin)
    ) return null;

    const applicationPrefix = discourseApplicationPrefix(registrationUrl);
    if (applicationPrefix === null) return null;
    if (
      canonicalPath(signupApiUrl.pathname) !== applicationRoute(applicationPrefix, "/u") ||
      canonicalPath(profilePreferencesUrl.pathname) !== applicationRoute(applicationPrefix, "/my/preferences/profile") ||
      (publicProfileRequired && !isExactDiscoursePublicProfilePath(publicProfileExampleUrl!.pathname, applicationPrefix))
    ) return null;
    if (signupApiUrl.search || profilePreferencesUrl.search || (publicProfileRequired && publicProfileExampleUrl?.search)) return null;

    const exactEvidenceApi = `discourse signup api=${signupApiUrl.toString()}`;
    const exactEvidenceProfile = publicProfileExampleUrl ? `discourse public profile=${publicProfileExampleUrl.toString()}` : null;
    if (!evidence.includes(exactEvidenceApi) || (publicProfileRequired && (!exactEvidenceProfile || !evidence.includes(exactEvidenceProfile)))) return null;

    if (publicProfileRequired) {
      const publicExampleObserved = arrayValue(registrationMap.discoveredEntryLinks)
        .map(record)
        .some((entry) =>
          stringValue(entry?.url) === publicProfileExampleUrl!.toString() &&
          stringValue(entry?.evidence) === "discourse public profile surface observed"
        );
      if (!publicExampleObserved) return null;
    }

    return {
      registrationUrl: registrationUrl.toString(),
      signupApiUrl: signupApiUrl.toString(),
      profilePreferencesUrl: profilePreferencesUrl.toString(),
      publicProfileExampleUrl: publicProfileExampleUrl?.toString() ?? null,
      ...(publicProfileRequired ? {} : { publicProfileRequired: false as const }),
      ...DISCOURSE_FIELDS,
      publicProfileUrl(usernameInput: string) {
        const username = usernameInput.trim();
        if (!/^[a-z0-9][a-z0-9._-]{0,59}$/i.test(username)) return null;
        return new URL(`${applicationPrefix}/u/${encodeURIComponent(username)}/summary`, registrationUrl.origin).toString();
      }
    };
  } catch {
    return null;
  }
}

export function isTypedDiscourseRegistrationContract(registrationMapInput: unknown) {
  return record(record(registrationMapInput)?.extendedRegistration)?.kind === DISCOURSE_KIND;
}

function discourseApplicationPrefix(registrationUrl: URL) {
  const path = canonicalPath(registrationUrl.pathname);
  if (!/\/signup$/i.test(path)) return null;
  const prefix = path.slice(0, -"/signup".length);
  return prefix || "/";
}

function isExactDiscoursePublicProfilePath(pathname: string, prefix: string) {
  const path = canonicalPath(pathname);
  const escapedPrefix = prefix === "/" ? "" : escapeRegExp(prefix);
  return new RegExp(`^${escapedPrefix}/u/[a-z0-9][a-z0-9._-]{0,59}/summary$`, "i").test(path);
}

function applicationRoute(prefix: string, path: string) {
  return canonicalPath(`${prefix}/${path.replace(/^\/+/, "")}`);
}

function exactDetectedSelector(input: unknown) {
  const field = record(input);
  return field?.source === "detected" ? stringValue(field.selector) : null;
}

function exactHttpUrl(input: string) {
  const url = new URL(input);
  if (!(["http:", "https:"].includes(url.protocol)) || !url.hostname || url.username || url.password || url.hash) return null;
  return url;
}

function canonicalPath(input: string) {
  const path = `/${input.split("/").filter(Boolean).join("/")}`;
  return path === "/" ? "/" : path.replace(/\/+$/, "");
}

function escapeRegExp(input: string) {
  return input.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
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
