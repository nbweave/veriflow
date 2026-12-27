import { normalizeDomain } from "@veriflow/shared";
import { sprint500PersistedOnlyPublicProfileRelaxation } from "./sprint500-persisted-registration-policy";

const CONTRACT_MAX_AGE_MS = 5 * 60_000;
const MYBB_KIND = "mybb_standard_image_captcha_v1";

export type MybbDiscuzRegistrationFamily = "mybb" | "discuz";
export type MybbDiscuzContractBackfillSkipReason =
  | "invalid"
  | "stale_observation"
  | "redirect_non_registration"
  | "no_exact_form"
  | "captcha_or_bot"
  | "unsupported_required_controls"
  | "public_profile_missing"
  | "public_profile_not_public";

export interface MybbDiscuzContractBackfillCandidate {
  id: string;
  domain: string;
  url: string;
  status: string;
  analysis: unknown;
  updatedAt: Date;
}

export interface MybbDiscuzContractBackfillPreparation {
  candidateId: string;
  family: MybbDiscuzRegistrationFamily;
  domain: string;
  candidateUrl: string;
  registrationUrl: string;
  publicProfileExampleUrl: string | null;
  staticDiscuzFields: { email: string; password: string; passwordConfirmation: string; username: string | null } | null;
  analysis: Record<string, unknown>;
  updatedAt: Date;
}

/** Immutable DOM + anonymous profile facts from two GET navigations. */
export interface MybbDiscuzRegistrationObservation {
  family: MybbDiscuzRegistrationFamily;
  observedUrl: string;
  observedAt: string;
  formCount: number;
  formId: string | null;
  formName: string | null;
  formActionUrl: string | null;
  formMethod: string | null;
  mybbActionRegisterCount: number;
  mybbAgreeSubmitCount: number;
  usernameCount: number;
  emailCount: number;
  passwordCount: number;
  passwordConfirmationCount: number;
  submitCount: number;
  securityQuestionCount: number;
  unsupportedRequiredClipAount: number;
  captcha: "none" | "discuz_image" | "other";
  emailSelector: string | null;
  passwordSelector: string | null;
  passwordConfirmationSelector: string | null;
  usernameSelector: string | null;
  publicProfileExampleUrl: string | null;
  publicProfileFinalUrl: string | null;
  publicProfileHttpStatus: number | null;
  publicProfileMarkerDetected: boolean;
}

export interface MybbDiscuzBrowserRegistrationContract {
  version: 1;
  kind: typeof MYBB_KIND | "discuz_image_captcha_v1";
  family: MybbDiscuzRegistrationFamily;
  registrationUrl: string;
  agreementActionUrl: string | null;
  captcha: "none" | "discuz_image";
  emailSelector: string | null;
  passwordSelector: string | null;
  passwordConfirmationSelector: string | null;
  usernameSelector: string | null;
  publicProfileExampleUrl: string | null;
  publicProfileRequired?: false;
  observedAt: string;
}

export interface MybbDiscuzContractBackfillState {
  version: 1;
  cursor: string;
  processedCandidates: number;
  observedCandidates: number;
  persistedContracts: number;
  skipped: Record<MybbDiscuzContractBackfillSkipReason, number>;
  errors: number;
  completed: boolean;
  updatedAt: string;
}

export interface MybbDiscuzContractBackfillPlan {
  eligible: number;
  remainingEligible: number;
  planned: MybbDiscuzContractBackfillPreparation[];
  nextCursor: string | null;
  completeAfterPlan: boolean;
}

/**
 * Family selection is static and intentionally narrow. Browser observation is
 * still required before a map becomes executable; this function never infers
 * a MyBB/Discuz contract from a bare route alone.
 */
export function prepareMybbDiscuzContractBackfillCandidate(
  candidate: MybbDiscuzContractBackfillCandidate,
  options: { allowTestingStatus?: boolean } = {}
): MybbDiscuzContractBackfillPreparation | null {
  if (candidate.status !== "added" && !(options.allowTestingStatus === true && candidate.status === "testing")) return null;
  const analysis = record(candidate.analysis);
  const map = record(analysis?.registrationMap);
  if (!analysis || !map || map.mode !== "registration" || record(analysis.registrationProbe) || hasStoredContract(map)) return null;
  const family = observedFamily(analysis, map);
  const registration = publicSameCandidateHostUrl(stringValue(map.registrationUrl), candidate.url);
  if (!family || !registration || !isRegistrationRoute(registration, family)) return null;
  const staticDiscuzFields = family === "discuz" ? exactDiscuzFields(map.fields) : null;
  if (family === "discuz" && !staticDiscuzFields) return null;
  return {
    candidateId: candidate.id,
    family,
    domain: normalizeDomain(candidate.domain),
    candidateUrl: candidate.url,
    registrationUrl: canonicalRegistrationUrl(registration, family).toString(),
    publicProfileExampleUrl: publicProfileExample(map, candidate.domain, family),
    staticDiscuzFields,
    analysis,
    updatedAt: candidate.updatedAt
  };
}

export function planMybbDiscuzContractBackfill(
  candidates: MybbDiscuzContractBackfillCandidate[],
  options: { cursor?: string; maxCandidates: number; allowTestingStatus?: boolean }
): MybbDiscuzContractBackfillPlan {
  const eligible = candidates
    .map((candidate) => prepareMybbDiscuzContractBackfillCandidate(candidate, {
      allowTestingStatus: options.allowTestingStatus
    }))
    .filter((entry): entry is MybbDiscuzContractBackfillPreparation => Boolean(entry))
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

export function classifyMybbDiscuzRegistrationObservation(
  preparation: Pick<MybbDiscuzContractBackfillPreparation, "family" | "registrationUrl" | "publicProfileExampleUrl" | "staticDiscuzFields">,
  observation: MybbDiscuzRegistrationObservation,
  now = new Date(),
  options: { requirePublicProfile?: boolean } = {}
): { contract: MybbDiscuzBrowserRegistrationContract | null; reason: MybbDiscuzContractBackfillSkipReason | null } {
  const requirePublicProfile = options.requirePublicProfile !== false;
  const observedAt = recentIso(observation.observedAt, now);
  if (!observedAt || observation.family !== preparation.family) return { contract: null, reason: "stale_observation" };
  if (!sameRegistrationRoute(preparation.registrationUrl, observation.observedUrl, preparation.family)) return { contract: null, reason: "redirect_non_registration" };
  if (observation.captcha === "other") return { contract: null, reason: "captcha_or_bot" };
  if (observation.unsupportedRequiredClipAount !== 0 || observation.securityQuestionCount !== 0) {
    return { contract: null, reason: "unsupported_required_controls" };
  }
  const profile = exactPublicProfile(observation.publicProfileExampleUrl, observation.publicProfileFinalUrl, preparation.family);
  if (requirePublicProfile && (!preparation.publicProfileExampleUrl || !profile)) return { contract: null, reason: "public_profile_missing" };
  if (requirePublicProfile && ((observation.publicProfileHttpStatus ?? 599) < 200 || (observation.publicProfileHttpStatus ?? 599) >= 300 || !observation.publicProfileMarkerDetected)) {
    return { contract: null, reason: "public_profile_not_public" };
  }
  if (preparation.family === "mybb") return classifyMybb(preparation, observation, observedAt, profile, requirePublicProfile);
  return classifyDiscuz(preparation, observation, observedAt, profile, requirePublicProfile);
}

export function buildMybbDiscuzBrowserRegistrationContract(
  preparation: Pick<MybbDiscuzContractBackfillPreparation, "family" | "registrationUrl" | "publicProfileExampleUrl" | "staticDiscuzFields">,
  observation: MybbDiscuzRegistrationObservation,
  now = new Date(),
  options: { requirePublicProfile?: boolean } = {}
) {
  return classifyMybbDiscuzRegistrationObservation(preparation, observation, now, options).contract;
}

/** Only map facts and an already-verified anonymous profile preflight are written. */
export function mergeMybbDiscuzBrowserRegistrationContract(
  analysis: Record<string, unknown>,
  contract: MybbDiscuzBrowserRegistrationContract
) {
  const map = record(analysis.registrationMap);
  if (!map || hasStoredContract(map) || record(analysis.registrationProbe)) return null;
  const profileEvidence = publicProfilePreflight(contract);
  if (contract.family === "mybb") {
    return {
      ...analysis,
      capabilities: mergedCapabilities(analysis, false, contract.publicProfileRequired !== false),
      ...(contract.publicProfileRequired === false
        ? { sprint500PersistedOnlyRegistration: sprint500PersistedOnlyPublicProfileRelaxation(contract.observedAt) }
        : {}),
      anonymousForumPublicProfilePreflight: profileEvidence,
      registrationMap: {
        ...map,
        mode: "registration",
        registrationUrl: contract.registrationUrl,
        submit: { selector: "input[name='agree'][type='submit']", evidence: ["form action=member.php", "input action=register", "mybb agreement form observed"] },
        discoveredEntryLinks: mergeEntryLinks(map, contract.publicProfileExampleUrl),
        extendedRegistration: mybbExtendedContract(contract),
        ...(contract.publicProfileRequired === false
          ? { publicProfileRequired: false, publicProfileEvidence: "not_required_for_persisted_placement" }
          : {})
      }
    };
  }
  const fields = record(map.fields) ?? {};
  const registration = new URL(contract.registrationUrl);
  const mod = registration.searchParams.get("mod")?.toLowerCase();
  if (!mod || !contract.emailSelector || !contract.passwordSelector || !contract.passwordConfirmationSelector) return null;
  return {
    ...analysis,
    capabilities: mergedCapabilities(analysis, contract.captcha === "discuz_image", contract.publicProfileRequired !== false),
    ...(contract.publicProfileRequired === false
      ? { sprint500PersistedOnlyRegistration: sprint500PersistedOnlyPublicProfileRelaxation(contract.observedAt) }
      : {}),
    anonymousForumPublicProfilePreflight: profileEvidence,
    registrationMap: {
      ...map,
      mode: "registration",
      registrationUrl: contract.registrationUrl,
      fields: {
        ...fields,
        email: detectedField(contract.emailSelector, "email"),
        password: detectedField(contract.passwordSelector, "password"),
        passwordConfirmation: detectedField(contract.passwordConfirmationSelector, "password_confirmation"),
        ...(contract.usernameSelector ? { username: detectedField(contract.usernameSelector, "username") } : {})
      },
      requiredCheckboxes: [],
      submit: {
        selector: "button[name='regsubmit']",
        evidence: ["form id=registerform", "form name=register", `form action=member.php?mod=${mod}`]
      },
      discoveredEntryLinks: mergeEntryLinks(map, contract.publicProfileExampleUrl),
      observedMybbDiscuzRegistration: contract,
      ...(contract.publicProfileRequired === false
        ? { publicProfileRequired: false, publicProfileEvidence: "not_required_for_persisted_placement" }
        : {})
    }
  };
}

export function advanceMybbDiscuzContractBackfillState(input: {
  previous: MybbDiscuzContractBackfillState | null;
  cursor: string;
  processed: number;
  observed: number;
  persisted: number;
  skipped: Partial<Record<MybbDiscuzContractBackfillSkipReason, number>>;
  errors: number;
  completed: boolean;
  updatedAt?: string;
}): MybbDiscuzContractBackfillState {
  const skipped = emptySkips();
  for (const source of [input.previous?.skipped, input.skipped]) {
    for (const reason of Object.keys(skipped) as MybbDiscuzContractBackfillSkipReason[]) skipped[reason] += nonNegative(source?.[reason]);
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

function classifyMybb(
  preparation: Pick<MybbDiscuzContractBackfillPreparation, "registrationUrl">,
  observation: MybbDiscuzRegistrationObservation,
  observedAt: Date,
  profile: URL | null,
  requirePublicProfile: boolean
): { contract: MybbDiscuzBrowserRegistrationContract | null; reason: MybbDiscuzContractBackfillSkipReason | null } {
  const action = exactMybbAgreementAction(observation.formActionUrl, preparation.registrationUrl);
  if (
    observation.formCount !== 1 || observation.formMethod !== "post" || !action ||
    observation.mybbActionRegisterCount !== 1 || observation.mybbAgreeSubmitCount !== 1 || observation.captcha !== "none"
  ) return { contract: null, reason: observation.captcha === "none" ? "no_exact_form" as const : "captcha_or_bot" as const };
  return {
    reason: null,
    contract: {
      version: 1 as const,
      kind: MYBB_KIND,
      family: "mybb" as const,
      registrationUrl: canonicalRegistrationUrl(new URL(observation.observedUrl), "mybb").toString(),
      agreementActionUrl: action.toString(),
      captcha: "none" as const,
      emailSelector: null,
      passwordSelector: null,
      passwordConfirmationSelector: null,
      usernameSelector: null,
      publicProfileExampleUrl: profile?.toString() ?? null,
      ...(requirePublicProfile ? {} : { publicProfileRequired: false as const }),
      observedAt: observedAt.toISOString()
    }
  };
}

function classifyDiscuz(
  preparation: Pick<MybbDiscuzContractBackfillPreparation, "registrationUrl" | "staticDiscuzFields">,
  observation: MybbDiscuzRegistrationObservation,
  observedAt: Date,
  profile: URL | null,
  requirePublicProfile: boolean
): { contract: MybbDiscuzBrowserRegistrationContract | null; reason: MybbDiscuzContractBackfillSkipReason | null } {
  const expected = preparation.staticDiscuzFields;
  const action = exactDiscuzAction(observation.formActionUrl, preparation.registrationUrl);
  if (
    !expected || observation.formCount !== 1 || observation.formId !== "registerform" || observation.formName !== "register" || !action ||
    observation.emailCount !== 1 || observation.passwordCount !== 1 || observation.passwordConfirmationCount !== 1 || observation.submitCount !== 1 ||
    observation.emailSelector !== expected.email || observation.passwordSelector !== expected.password || observation.passwordConfirmationSelector !== expected.passwordConfirmation ||
    observation.usernameSelector !== expected.username
  ) return { contract: null, reason: "no_exact_form" };
  return {
    reason: null,
    contract: {
      version: 1 as const,
      kind: "discuz_image_captcha_v1" as const,
      family: "discuz" as const,
      registrationUrl: canonicalRegistrationUrl(new URL(observation.observedUrl), "discuz").toString(),
      agreementActionUrl: null,
      captcha: observation.captcha === "discuz_image" ? "discuz_image" as const : "none" as const,
      emailSelector: expected.email,
      passwordSelector: expected.password,
      passwordConfirmationSelector: expected.passwordConfirmation,
      usernameSelector: expected.username,
      publicProfileExampleUrl: profile?.toString() ?? null,
      ...(requirePublicProfile ? {} : { publicProfileRequired: false as const }),
      observedAt: observedAt.toISOString()
    }
  };
}

function observedFamily(analysis: Record<string, unknown>, map: Record<string, unknown>): MybbDiscuzRegistrationFamily | null {
  const admission = record(analysis.admission);
  const evidence = [analysis.pageTitle, analysis.engine, analysis.platform, analysis.discoveryEngine, admission?.engine, admission?.family, map.engine, map.family]
    .filter((value): value is string => typeof value === "string").join("\n").toLowerCase();
  if (/\bmybb\b/.test(evidence)) return "mybb";
  if (/\bdiscuz!?\b/.test(evidence)) return "discuz";
  return null;
}

function isRegistrationRoute(url: URL, family: MybbDiscuzRegistrationFamily) {
  if (!url.pathname.toLowerCase().endsWith("/member.php")) return false;
  const key = family === "mybb" ? "action" : "mod";
  const value = url.searchParams.get(key)?.toLowerCase();
  return family === "mybb" ? value === "register" : value === "register" || value === "registerinow";
}

function sameRegistrationRoute(expectedInput: string, observedInput: string, family: MybbDiscuzRegistrationFamily) {
  try {
    const rawObserved = new URL(observedInput);
    if (!isRegistrationRoute(rawObserved, family)) return false;
    const expected = canonicalRegistrationUrl(new URL(expectedInput), family);
    const observed = canonicalRegistrationUrl(rawObserved, family);
    return expected.protocol === observed.protocol && expected.host === observed.host && expected.pathname === observed.pathname &&
      (family === "mybb" ? expected.searchParams.get("action") === observed.searchParams.get("action") : expected.searchParams.get("mod") === observed.searchParams.get("mod"));
  } catch {
    return false;
  }
}

function canonicalRegistrationUrl(input: URL, family: MybbDiscuzRegistrationFamily) {
  const url = new URL(input.toString());
  url.hash = "";
  if (family === "mybb") {
    url.search = "";
    url.searchParams.set("action", "register");
  } else {
    const mod = url.searchParams.get("mod")?.toLowerCase();
    url.search = "";
    url.searchParams.set("mod", mod === "registerinow" ? "registerinow" : "register");
  }
  return url;
}

function exactMybbAgreementAction(input: string | null, registrationUrl: string) {
  const action = exactUrl(input);
  const registration = exactUrl(registrationUrl);
  if (!action || !registration || action.origin !== registration.origin || action.pathname !== registration.pathname || action.search || action.hash) return null;
  return action;
}

function exactDiscuzAction(input: string | null, registrationUrl: string) {
  const action = exactUrl(input);
  const registration = exactUrl(registrationUrl);
  if (!action || !registration || action.origin !== registration.origin || action.pathname !== registration.pathname || action.hash) return null;
  const expected = registration.searchParams.get("mod")?.toLowerCase();
  const received = action.searchParams.get("mod")?.toLowerCase();
  return expected && received === expected ? action : null;
}

function publicProfileExample(map: Record<string, unknown>, domain: string, family: MybbDiscuzRegistrationFamily) {
  const candidates = array(map.discoveredEntryLinks).map(record).map((entry) => stringValue(entry?.url)).filter((entry): entry is string => Boolean(entry));
  return candidates.find((entry) => isExactPublicProfile(entry, domain, family)) ?? null;
}

function exactPublicProfile(input: string | null, finalInput: string | null, family: MybbDiscuzRegistrationFamily) {
  if (!input || !finalInput) return null;
  const inputUrl = exactUrl(input);
  const finalUrl = exactUrl(finalInput);
  if (!inputUrl || !finalUrl || inputUrl.protocol !== finalUrl.protocol || inputUrl.host !== finalUrl.host) return null;
  return isPublicProfileRoute(finalUrl, family) ? finalUrl : null;
}

function isExactPublicProfile(input: string, domain: string, family: MybbDiscuzRegistrationFamily) {
  const url = exactUrl(input);
  return Boolean(url && normalizeDomain(url.hostname) === normalizeDomain(domain) && isPublicProfileRoute(url, family));
}

function isPublicProfileRoute(url: URL, family: MybbDiscuzRegistrationFamily) {
  if (family === "mybb") return /\/member\.php$/i.test(url.pathname) && url.searchParams.get("action") === "profile" && /^\d+$/.test(url.searchParams.get("uid") ?? "");
  return (url.pathname.toLowerCase().endsWith("/home.php") && url.searchParams.get("mod") === "space" && /^\d+$/.test(url.searchParams.get("uid") ?? "")) || /\/space-uid-\d+\.html$/i.test(url.pathname);
}

function exactDiscuzFields(input: unknown) {
  const fields = record(input);
  const detected = (value: unknown) => {
    const field = record(value);
    return field?.source === "detected" ? exactNamedSelector(field.selector) : null;
  };
  const email = detected(fields?.email);
  const password = detected(fields?.password);
  const passwordConfirmation = detected(fields?.passwordConfirmation);
  const username = record(fields?.username)?.source === "detected" ? exactNamedSelector(record(fields?.username)?.selector) : null;
  return email && password && passwordConfirmation && new Set([email, password, passwordConfirmation]).size === 3
    ? { email, password, passwordConfirmation, username }
    : null;
}

function exactNamedSelector(input: unknown) {
  return typeof input === "string" && /^input\[name='[A-Za-z0-9][A-Za-z0-9_-]{0,63}'\]$/.test(input) ? input : null;
}

function hasStoredContract(map: Record<string, unknown>) {
  return record(map.extendedRegistration)?.kind === MYBB_KIND || record(map.observedMybbDiscuzRegistration);
}

function mergedCapabilities(analysis: Record<string, unknown>, captchaDetected: boolean, profileUrlDetected: boolean) {
  const existing = record(analysis.capabilities) ?? {};
  return {
    ...existing,
    registrationFormDetected: true,
    captchaDetected,
    botChallengeDetected: false,
    unsupportedRequiredFieldDetected: false,
    profileUrlDetected: profileUrlDetected ? true : Boolean(existing.profileUrlDetected)
  };
}

function publicProfilePreflight(contract: MybbDiscuzBrowserRegistrationContract) {
  if (!contract.publicProfileExampleUrl) {
    return {
      version: 1,
      family: contract.family === "mybb" ? "mybb" : "discuz",
      status: "persisted_only_not_public",
      checkedAt: contract.observedAt,
      reason: `Exact anonymous ${contract.family} registration form is observed; public profile proof is not required for Sprint 500 persisted placement`,
      requestedUrl: null,
      finalUrl: null,
      httpStatus: null
    };
  }
  return {
    version: 1,
    family: contract.family === "mybb" ? "mybb" : "discuz",
    status: "public",
    checkedAt: contract.observedAt,
    reason: `Exact anonymous ${contract.family} member profile is readable in a GET-only session`,
    requestedUrl: contract.publicProfileExampleUrl,
    finalUrl: contract.publicProfileExampleUrl,
    httpStatus: 200
  };
}

function mybbExtendedContract(contract: MybbDiscuzBrowserRegistrationContract) {
  return {
    kind: MYBB_KIND,
    registrationUrl: contract.registrationUrl,
    agreementActionUrl: contract.agreementActionUrl,
    agreementRequired: true,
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
}

function mergeEntryLinks(map: Record<string, unknown>, url: string | null) {
  const entries = [
    ...array(map.discoveredEntryLinks),
    ...(url ? [{ url, evidence: "linkbuilding_workbook_public_example" }] : [])
  ];
  const seen = new Set<string>();
  return entries.filter((entry) => {
    const value = record(entry);
    const candidate = stringValue(value?.url);
    if (!candidate || seen.has(candidate)) return false;
    seen.add(candidate);
    return true;
  });
}

function detectedField(selector: string, kind: string) { return { selector, source: "detected", evidence: [`GET-only exact Discuz ${kind} control observed`] }; }
function recentIso(input: string, now: Date) { const value = new Date(input); const age = now.getTime() - value.getTime(); return Number.isFinite(value.getTime()) && age >= 0 && age <= CONTRACT_MAX_AGE_MS ? value : null; }
function exactUrl(input: string | null) { if (!input) return null; try { const url = new URL(input); return ["http:", "https:"].includes(url.protocol) && url.hostname && !url.username && !url.password ? url : null; } catch { return null; } }
function publicSameCandidateHostUrl(input: string | null, candidateUrl: string) { const url = exactUrl(input); const candidate = exactUrl(candidateUrl); return url && candidate && normalizeDomain(url.hostname) === normalizeDomain(candidate.hostname) ? url : null; }
function emptySkips(): Record<MybbDiscuzContractBackfillSkipReason, number> { return { invalid: 0, stale_observation: 0, redirect_non_registration: 0, no_exact_form: 0, captcha_or_bot: 0, unsupported_required_controls: 0, public_profile_missing: 0, public_profile_not_public: 0 }; }
function nonNegative(input: unknown) { return Number.isInteger(input) && Number(input) >= 0 ? Number(input) : 0; }
function array(input: unknown) { return Array.isArray(input) ? input : []; }
function record(input: unknown): Record<string, unknown> | null { return input && typeof input === "object" && !Array.isArray(input) ? input as Record<string, unknown> : null; }
function stringValue(input: unknown) { return typeof input === "string" && input.trim() ? input.trim() : null; }
