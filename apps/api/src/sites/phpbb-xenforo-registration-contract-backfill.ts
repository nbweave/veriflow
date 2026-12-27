import { normalizeDomain } from "@veriflow/shared";
import { sprint500PersistedOnlyPublicProfileRelaxation } from "./sprint500-persisted-registration-policy";

const CONTRACT_MAX_AGE_MS = 5 * 60_000;

export type PhpbbXenforoFamily = "phpbb2" | "phpbb3" | "xenforo";
export type PhpbbXenforoContractKind = "phpbb2_image_captcha_v1" | "phpbb3_standard_v1" | "phpbb3_image_captcha_v1" | "xenforo_standard_v1";
export type PhpbbXenforoContractBackfillSkipReason =
  | "no_exact_form"
  | "captcha_or_bot"
  | "unsupported_required_control"
  | "redirect_not_registration"
  | "public_profile_missing"
  | "invalid";

export interface PhpbbXenforoContractBackfillCandidate {
  id: string;
  domain: string;
  url: string;
  status: string;
  analysis: unknown;
  updatedAt: Date;
}

export interface PhpbbXenforoContractBackfillPreparation {
  candidateId: string;
  domain: string;
  candidateUrl: string;
  registrationUrl: string;
  family: PhpbbXenforoFamily;
  analysis: Record<string, unknown>;
  updatedAt: Date;
}

/**
 * Immutable, GET-only browser facts.  It deliberately contains no cookie,
 * credential, CAPTCHA token, or candidate URL in persisted state.
 */
export interface PhpbbXenforoRegistrationObservation {
  family: PhpbbXenforoFamily;
  observedUrl: string;
  observedAt: string;
  formCount: number;
  formId: string | null;
  formName: string | null;
  formAction: string | null;
  usernameCount: number;
  emailCount: number;
  passwordCount: number;
  passwordConfirmationCount: number;
  websiteCount: number;
  submitCount: number;
  acceptCheckboxCount: number;
  unsupportedRequiredClipAount: number;
  captchaKind: "none" | "image" | "token_or_bot";
  publicProfileExampleUrl: string | null;
}

export interface PhpbbXenforoRegistrationContract {
  version: 1;
  kind: PhpbbXenforoContractKind;
  registrationUrl: string;
  observedUrl: string;
  observedAt: string;
  formSelector: string;
  usernameSelector: string;
  emailSelector: string;
  passwordSelector: string;
  passwordConfirmationSelector: string | null;
  linkSelector: string | null;
  submitSelector: string;
  acceptSelector: string | null;
  publicProfileExampleUrl: string | null;
  publicProfileRequired?: false;
}

export interface PhpbbXenforoContractBackfillState {
  version: 1;
  cursor: string;
  processedCandidates: number;
  observedCandidates: number;
  persistedContracts: number;
  skipped: Record<PhpbbXenforoContractBackfillSkipReason, number>;
  errors: number;
  completed: boolean;
  updatedAt: string;
}

export interface PhpbbXenforoContractBackfillPlan {
  eligible: number;
  remainingEligible: number;
  planned: PhpbbXenforoContractBackfillPreparation[];
  nextCursor: string | null;
  completeAfterPlan: boolean;
}

export function planPhpbbXenforoContractBackfill(
  candidates: PhpbbXenforoContractBackfillCandidate[],
  options: { cursor?: string; maxCandidates: number; allowTestingStatus?: boolean }
): PhpbbXenforoContractBackfillPlan {
  const eligible = candidates
    .map((candidate) => preparePhpbbXenforoContractBackfillCandidate(candidate, {
      allowTestingStatus: options.allowTestingStatus
    }))
    .filter((entry): entry is PhpbbXenforoContractBackfillPreparation => Boolean(entry))
    .sort((left, right) => left.candidateId.localeCompare(right.candidateId));
  const remaining = eligible.filter((entry) => !options.cursor || entry.candidateId > options.cursor);
  const planned = remaining.slice(0, options.maxCandidates);
  return {
    eligible: eligible.length,
    remainingEligible: remaining.length,
    planned,
    nextCursor: planned.at(-1)?.candidateId ?? options.cursor ?? null,
    completeAfterPlan: planned.length === remaining.length
  };
}

/**
 * Eligibility is a conservative static-family filter only.  A candidate does
 * not acquire an executable adapter until the browser observation below has
 * proved the exact form, controls, route, and a same-origin member surface.
 */
export function preparePhpbbXenforoContractBackfillCandidate(
  candidate: PhpbbXenforoContractBackfillCandidate,
  options: { allowTestingStatus?: boolean } = {}
): PhpbbXenforoContractBackfillPreparation | null {
  if (candidate.status !== "added" && !(options.allowTestingStatus === true && candidate.status === "testing")) return null;
  const analysis = record(candidate.analysis);
  const registrationMap = record(analysis?.registrationMap);
  if (!analysis || !registrationMap || record(analysis.registrationProbe) || record(registrationMap.observedForumRegistration)) return null;
  const registrationUrl = publicSameCandidateHostUrl(stringValue(registrationMap.registrationUrl), candidate.url);
  if (!registrationUrl) return null;
  const family = candidateFamily(analysis, registrationMap, registrationUrl);
  if (!family) return null;
  return {
    candidateId: candidate.id,
    domain: normalizeDomain(candidate.domain),
    candidateUrl: candidate.url,
    registrationUrl,
    family,
    analysis,
    updatedAt: candidate.updatedAt
  };
}

export function classifyPhpbbXenforoRegistrationObservation(
  preparation: Pick<PhpbbXenforoContractBackfillPreparation, "family" | "registrationUrl">,
  observation: PhpbbXenforoRegistrationObservation,
  now = new Date(),
  options: { requirePublicProfile?: boolean } = {}
): { contract: PhpbbXenforoRegistrationContract | null; reason: PhpbbXenforoContractBackfillSkipReason | null } {
  const requirePublicProfile = options.requirePublicProfile !== false;
  if (observation.family !== preparation.family || !recentIso(observation.observedAt, now)) return { contract: null, reason: "invalid" };
  if (!sameRegistrationRoute(preparation.registrationUrl, observation.observedUrl, preparation.family)) return { contract: null, reason: "redirect_not_registration" };
  if (observation.captchaKind === "token_or_bot") return { contract: null, reason: "captcha_or_bot" };
  if (observation.formCount !== 1 || observation.unsupportedRequiredClipAount !== 0) {
    return { contract: null, reason: observation.unsupportedRequiredClipAount ? "unsupported_required_control" : "no_exact_form" };
  }
  const publicProfile = sameOriginProfile(preparation.registrationUrl, observation.publicProfileExampleUrl, preparation.family)
    ? observation.publicProfileExampleUrl
    : null;
  if (requirePublicProfile && !publicProfile) return { contract: null, reason: "public_profile_missing" };
  if (preparation.family === "phpbb2") return classifyPhpbb2(preparation.registrationUrl, observation, requirePublicProfile, publicProfile);
  return preparation.family === "phpbb3"
    ? classifyPhpbb(preparation.registrationUrl, observation, requirePublicProfile, publicProfile)
    : classifyXenforo(preparation.registrationUrl, observation, requirePublicProfile, publicProfile);
}

export function buildPhpbbXenforoRegistrationContract(
  preparation: Pick<PhpbbXenforoContractBackfillPreparation, "family" | "registrationUrl">,
  observation: PhpbbXenforoRegistrationObservation,
  now = new Date(),
  options: { requirePublicProfile?: boolean } = {}
) {
  return classifyPhpbbXenforoRegistrationObservation(preparation, observation, now, options).contract;
}

/**
 * Adds a typed GET-only observation and only those static-map facts consumed
 * by the already existing exact phpBB/XenForo adapters.  It never queues an
 * account, promotes a site, marks a profile public, or stores a CAPTCHA key.
 */
export function mergePhpbbXenforoRegistrationContract(
  analysis: Record<string, unknown>,
  contract: PhpbbXenforoRegistrationContract
) {
  const map = record(analysis.registrationMap);
  if (!map || record(map.observedForumRegistration) || record(analysis.registrationProbe)) return null;
  const capabilities = record(analysis.capabilities) ?? {};
  const fields = record(map.fields) ?? {};
  const evidence = contract.kind.startsWith("phpbb3_")
    ? [
        "form id=register",
        `form action=${contract.registrationUrl}`,
        ...(contract.kind === "phpbb3_image_captcha_v1" ? ["phpBB confirm_code visual confirmation captcha observed"] : [])
      ]
    : contract.kind === "phpbb2_image_captcha_v1"
      ? [
          "form action=profile.php",
          "phpBB2 confirm_code visual confirmation captcha observed"
        ]
    : [`form action=${xenforoActionUrl(contract.registrationUrl)}`];
  const nextFields: Record<string, unknown> = {
    ...fields,
    username: detectedField(contract.usernameSelector, "username"),
    email: detectedField(contract.emailSelector, "email"),
    password: detectedField(contract.passwordSelector, "password"),
    ...(contract.passwordConfirmationSelector ? { passwordConfirmation: detectedField(contract.passwordConfirmationSelector, "password_confirmation") } : {}),
    ...(contract.linkSelector ? { link: detectedField(contract.linkSelector, "link") } : {})
  };
  const nextCapabilities = {
    ...capabilities,
    registrationFormDetected: true,
    captchaDetected: contract.kind === "phpbb2_image_captcha_v1" || contract.kind === "phpbb3_image_captcha_v1",
    botChallengeDetected: false,
    unsupportedRequiredFieldDetected: false
  };
  return {
    ...analysis,
    ...(contract.publicProfileRequired === false
      ? { sprint500PersistedOnlyRegistration: sprint500PersistedOnlyPublicProfileRelaxation(contract.observedAt) }
      : {}),
    capabilities: nextCapabilities,
    registrationMap: {
      ...map,
      mode: "registration",
      registrationUrl: contract.registrationUrl,
      fields: nextFields,
      requiredCheckboxes: contract.acceptSelector ? [{ selector: contract.acceptSelector, evidence: ["GET-only exact registration observation"] }] : [],
      submit: {
        selector: contract.kind.startsWith("phpbb") ? "input[name='submit']" : "#js-signUpButton",
        evidence
      },
      discoveredEntryLinks: dedupeEntries([
        ...array(map.discoveredEntryLinks),
        ...(contract.publicProfileExampleUrl
          ? [{ url: contract.publicProfileExampleUrl, evidence: `GET-only ${contract.kind} public member profile candidate observed` }]
          : [])
      ]),
      observedForumRegistration: contract,
      ...(contract.publicProfileRequired === false
        ? { publicProfileRequired: false, publicProfileEvidence: "not_required_for_persisted_placement" }
        : {})
    }
  };
}

export function advancePhpbbXenforoContractBackfillState(input: {
  previous: PhpbbXenforoContractBackfillState | null;
  cursor: string;
  processed: number;
  observed: number;
  persisted: number;
  skipped: Partial<Record<PhpbbXenforoContractBackfillSkipReason, number>>;
  errors: number;
  completed: boolean;
  updatedAt?: string;
}): PhpbbXenforoContractBackfillState {
  const skipped = emptySkips();
  for (const source of [input.previous?.skipped, input.skipped]) {
    for (const reason of Object.keys(skipped) as PhpbbXenforoContractBackfillSkipReason[]) skipped[reason] += nonNegative(source?.[reason]);
  }
  return {
    version: 1,
    cursor: input.cursor,
    processedCandidates: (input.previous?.processedCandidates ?? 0) + input.processed,
    observedCandidates: (input.previous?.observedCandidates ?? 0) + input.observed,
    persistedContracts: (input.previous?.persistedContracts ?? 0) + input.persisted,
    skipped,
    errors: (input.previous?.errors ?? 0) + input.errors,
    completed: input.completed,
    updatedAt: input.updatedAt ?? new Date().toISOString()
  };
}

function classifyPhpbb(registrationUrl: string, observation: PhpbbXenforoRegistrationObservation, requirePublicProfile: boolean, publicProfile: string | null) {
  const noForm = observation.formId !== "register" ||
    observation.usernameCount !== 1 || observation.emailCount !== 1 || observation.passwordCount !== 1 ||
    observation.passwordConfirmationCount !== 1 || observation.submitCount !== 1 || observation.acceptCheckboxCount !== 0 ||
    !samePhpbbAction(registrationUrl, observation.formAction);
  if (noForm) return { contract: null, reason: "no_exact_form" as const };
  const observed = canonicalPhpbbRegistrationUrl(registrationUrl);
  if (!observed) return { contract: null, reason: "redirect_not_registration" as const };
  const image = observation.captchaKind === "image";
  return {
    reason: null,
    contract: {
      version: 1 as const,
      kind: image ? "phpbb3_image_captcha_v1" as const : "phpbb3_standard_v1" as const,
      registrationUrl: observed,
      observedUrl: canonicalUrl(observation.observedUrl),
      observedAt: observation.observedAt,
      formSelector: "form#register",
      usernameSelector: "input[name='username']",
      emailSelector: "input[name='email']",
      passwordSelector: "input[name='new_password']",
      passwordConfirmationSelector: "input[name='password_confirm']",
      linkSelector: null,
      submitSelector: "input[name='submit'][type='submit']",
      acceptSelector: null,
      publicProfileExampleUrl: publicProfile,
      ...(requirePublicProfile ? {} : { publicProfileRequired: false as const })
    }
  };
}

/**
 * phpBB2 uses `profile.php?mode=register` rather than phpBB3's UCP route.
 * Its legacy image challenge is only recorded here; this GET-only observer
 * neither solves it nor submits the form.  The existing image-CAPTCHA runner
 * is selected only after this exact contract has been compiled.
 */
function classifyPhpbb2(registrationUrl: string, observation: PhpbbXenforoRegistrationObservation, requirePublicProfile: boolean, publicProfile: string | null) {
  const noForm =
    observation.usernameCount !== 1 || observation.emailCount !== 1 ||
    observation.passwordCount !== 1 || observation.passwordConfirmationCount !== 1 ||
    observation.websiteCount !== 1 || observation.submitCount !== 1 ||
    observation.acceptCheckboxCount !== 0 || !samePhpbb2Action(registrationUrl, observation.formAction);
  if (noForm) return { contract: null, reason: "no_exact_form" as const };
  if (observation.captchaKind !== "image") return { contract: null, reason: "captcha_or_bot" as const };
  const observed = canonicalPhpbb2RegistrationUrl(registrationUrl);
  if (!observed) return { contract: null, reason: "redirect_not_registration" as const };
  return {
    reason: null,
    contract: {
      version: 1 as const,
      kind: "phpbb2_image_captcha_v1" as const,
      registrationUrl: observed,
      observedUrl: canonicalUrl(observation.observedUrl),
      observedAt: observation.observedAt,
      formSelector: "form[action*='profile.php']",
      usernameSelector: "input[name='username']",
      emailSelector: "input[name='email']",
      passwordSelector: "input[name='new_password']",
      passwordConfirmationSelector: "input[name='password_confirm']",
      linkSelector: "input[name='website']",
      submitSelector: "input[name='submit'][type='submit']",
      acceptSelector: null,
      publicProfileExampleUrl: publicProfile,
      ...(requirePublicProfile ? {} : { publicProfileRequired: false as const })
    }
  };
}

function classifyXenforo(registrationUrl: string, observation: PhpbbXenforoRegistrationObservation, requirePublicProfile: boolean, publicProfile: string | null) {
  const noForm = observation.usernameCount !== 1 ||
    observation.emailCount !== 1 || observation.passwordCount !== 1 || observation.passwordConfirmationCount > 1 ||
    observation.submitCount !== 1 || observation.acceptCheckboxCount > 1 || !sameXenforoAction(registrationUrl, observation.formAction);
  if (noForm || observation.captchaKind !== "none") return { contract: null, reason: noForm ? "no_exact_form" as const : "captcha_or_bot" as const };
  return {
    reason: null,
    contract: {
      version: 1 as const,
      kind: "xenforo_standard_v1" as const,
      registrationUrl: canonicalUrl(registrationUrl),
      observedUrl: canonicalUrl(observation.observedUrl),
      observedAt: observation.observedAt,
      formSelector: "form:has(#js-signUpButton)",
      usernameSelector: "input[name='username']",
      emailSelector: "input[name='email']",
      passwordSelector: "input[name='password']",
      passwordConfirmationSelector: observation.passwordConfirmationCount === 1 ? "input[name='password_confirm']" : null,
      linkSelector: null,
      submitSelector: "#js-signUpButton",
      acceptSelector: observation.acceptCheckboxCount === 1 ? "input[name='accept']" : null,
      publicProfileExampleUrl: publicProfile,
      ...(requirePublicProfile ? {} : { publicProfileRequired: false as const })
    }
  };
}

function candidateFamily(analysis: Record<string, unknown>, map: Record<string, unknown>, registrationUrl: string): PhpbbXenforoFamily | null {
  const url = safeUrl(registrationUrl);
  if (!url) return null;
  if (isPhpbb2RegistrationUrl(url) && hasFamilyMarker(analysis, map, "phpbb")) return "phpbb2";
  if (isPhpbbRegistrationUrl(url) && hasFamilyMarker(analysis, map, "phpbb")) return "phpbb3";
  if (isXenforoRegistrationUrl(url) && hasFamilyMarker(analysis, map, "xenforo")) return "xenforo";
  return null;
}

function hasFamilyMarker(analysis: Record<string, unknown>, map: Record<string, unknown>, marker: string) {
  const admission = record(analysis.admission);
  return [analysis.pageTitle, analysis.engine, analysis.family, analysis.platform, analysis.discoveryEngine,
    admission?.engine, admission?.family, map.engine, map.family, map.entryUrl, map.registrationUrl]
    .filter((value): value is string => typeof value === "string")
    .join("\n").toLowerCase().includes(marker);
}

function sameRegistrationRoute(expectedInput: string, actualInput: string, family: PhpbbXenforoFamily) {
  const expected = safeUrl(expectedInput);
  const actual = safeUrl(actualInput);
  if (!expected || !actual || expected.origin !== actual.origin) return false;
  if (family === "phpbb2") return isPhpbb2RegistrationUrl(expected) && isPhpbb2RegistrationUrl(actual) && expected.pathname === actual.pathname;
  if (family === "phpbb3") return samePhpbbRoute(expected, actual);
  return isXenforoRegistrationUrl(expected) && isXenforoRegistrationUrl(actual) && expected.pathname === actual.pathname && expected.search === actual.search;
}

function samePhpbbAction(registrationInput: string, actionInput: string | null) {
  const registration = safeUrl(registrationInput);
  const action = actionInput ? safeUrl(actionInput) : null;
  return Boolean(registration && action && samePhpbbRoute(registration, action));
}

function samePhpbb2Action(registrationInput: string, actionInput: string | null) {
  const registration = safeUrl(registrationInput);
  const action = actionInput ? safeUrl(actionInput) : null;
  if (!registration || !action || registration.origin !== action.origin || registration.pathname !== action.pathname) return false;
  const mode = action.searchParams.get("mode")?.toLowerCase();
  return !mode || mode === "register";
}

function samePhpbbRoute(left: URL, right: URL) {
  return left.origin === right.origin && left.pathname === right.pathname &&
    canonicalQuery(left, ["sid"]) === canonicalQuery(right, ["sid"]);
}

function sameXenforoAction(registrationInput: string, actionInput: string | null) {
  const registration = safeUrl(registrationInput);
  const action = actionInput ? safeUrl(actionInput) : null;
  if (!registration || !action || action.origin !== registration.origin) return false;
  if (registration.pathname.endsWith("/index.php")) {
    return action.pathname === registration.pathname && action.searchParams.get("register") === "register";
  }
  return /\/register\/register\/?$/i.test(action.pathname);
}

function sameOriginProfile(registrationInput: string, profileInput: string | null, family: PhpbbXenforoFamily) {
  const registration = safeUrl(registrationInput);
  const profile = profileInput ? safeUrl(profileInput) : null;
  if (!registration || !profile || profile.origin !== registration.origin || profile.hash) return false;
  if (family === "phpbb2") return isPhpbb2ProfileUrl(profile);
  if (family === "phpbb3") return isPhpbbProfileUrl(profile);
  return !profile.search && /^\/members\/[a-z0-9][a-z0-9._-]{0,119}\.\d+\/?$/i.test(profile.pathname);
}

function isPhpbbProfileUrl(url: URL) {
  if (!/\/memberlist\.php$/i.test(url.pathname)) return false;
  return url.searchParams.get("mode")?.toLowerCase() === "viewprofile" && /^\d+$/.test(url.searchParams.get("u") ?? "");
}

function isPhpbb2ProfileUrl(url: URL) {
  if (!/\/profile\.php$/i.test(url.pathname)) return false;
  return url.searchParams.get("mode")?.toLowerCase() === "viewprofile" && /^\d+$/.test(url.searchParams.get("u") ?? "");
}

function isPhpbb2RegistrationUrl(url: URL) {
  return /\/profile\.php$/i.test(url.pathname) && url.searchParams.get("mode")?.toLowerCase() === "register";
}

function isPhpbbRegistrationUrl(url: URL) {
  return /\/ucp\.php$/i.test(url.pathname) && url.searchParams.get("mode")?.toLowerCase() === "register";
}

function isXenforoRegistrationUrl(url: URL) {
  return /\/register\/?$/i.test(url.pathname) || (/\/index\.php$/i.test(url.pathname) && url.searchParams.has("register"));
}

function canonicalPhpbbRegistrationUrl(input: string) {
  const url = safeUrl(input);
  if (!url || !isPhpbbRegistrationUrl(url)) return null;
  url.searchParams.delete("sid");
  return canonicalUrl(url.toString());
}

function canonicalPhpbb2RegistrationUrl(input: string) {
  const url = safeUrl(input);
  if (!url || !isPhpbb2RegistrationUrl(url)) return null;
  url.searchParams.delete("sid");
  return canonicalUrl(url.toString());
}

function xenforoActionUrl(registrationInput: string) {
  const registration = safeUrl(registrationInput)!;
  if (/\/index\.php$/i.test(registration.pathname)) {
    registration.search = "register/register";
    return registration.toString();
  }
  return new URL(`${registration.pathname.replace(/\/?$/, "/")}register/`, registration.origin).toString();
}

function detectedField(selector: string, kind: string) {
  return { selector, kind, required: true, source: "detected" };
}

function publicSameCandidateHostUrl(input: string | null, candidateUrlInput: string) {
  const registration = input ? safeUrl(input) : null;
  const candidate = safeUrl(candidateUrlInput);
  if (!registration || !candidate || !isPublicHttp(registration) || !isPublicHttp(candidate) || normalizeDomain(registration.hostname) !== normalizeDomain(candidate.hostname)) return null;
  registration.hash = "";
  return registration.toString();
}

function canonicalUrl(input: string) {
  const url = safeUrl(input)!;
  url.hash = "";
  return url.toString();
}

function canonicalQuery(url: URL, excluded: string[]) {
  const ignored = new Set(excluded.map((value) => value.toLowerCase()));
  return [...url.searchParams.entries()]
    .filter(([name]) => !ignored.has(name.toLowerCase()))
    .map(([name, value]) => `${name.toLowerCase()}=${value}`)
    .sort()
    .join("&");
}

function recentIso(input: string, now: Date) {
  const value = new Date(input);
  const age = now.getTime() - value.getTime();
  return Number.isFinite(value.getTime()) && age >= 0 && age <= CONTRACT_MAX_AGE_MS;
}

function emptySkips(): Record<PhpbbXenforoContractBackfillSkipReason, number> {
  return { no_exact_form: 0, captcha_or_bot: 0, unsupported_required_control: 0, redirect_not_registration: 0, public_profile_missing: 0, invalid: 0 };
}

function dedupeEntries(entries: unknown[]) {
  const seen = new Set<string>();
  return entries.filter((entry) => {
    const url = stringValue(record(entry)?.url);
    if (!url || seen.has(url)) return false;
    seen.add(url);
    return true;
  });
}

function isPublicHttp(url: URL) { return ["http:", "https:"].includes(url.protocol) && Boolean(url.hostname) && !url.username && !url.password; }
function safeUrl(input: string) { try { const url = new URL(input); return isPublicHttp(url) ? url : null; } catch { return null; } }
function record(input: unknown): Record<string, unknown> | null { return input && typeof input === "object" && !Array.isArray(input) ? input as Record<string, unknown> : null; }
function array(input: unknown) { return Array.isArray(input) ? input : []; }
function stringValue(input: unknown) { return typeof input === "string" && input.trim() ? input.trim() : null; }
function nonNegative(input: unknown) { return Number.isInteger(input) && Number(input) >= 0 ? Number(input) : 0; }
