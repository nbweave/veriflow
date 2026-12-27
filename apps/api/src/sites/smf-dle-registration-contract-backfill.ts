import { normalizeDomain } from "@veriflow/shared";
import { sprint500PersistedOnlyPublicProfileRelaxation } from "./sprint500-persisted-registration-policy";
import { isExactForumPublicProfileUrl } from "./forum-public-profile-preflight";

const CONTRACT_KIND = "smf_dle_browser_registration_v1";
const MAX_OBSERVATION_AGE_MS = 5 * 60_000;

export type SmfDleRegistrationFamily = "smf" | "dle";

export interface SmfDleContractBackfillCandidate {
  id: string;
  domain: string;
  url: string;
  status: string;
  analysis: unknown;
  updatedAt: Date;
}

export interface SmfDleContractBackfillPreparation {
  candidateId: string;
  family: SmfDleRegistrationFamily;
  domain: string;
  candidateUrl: string;
  registrationUrl: string;
  /** A historical same-site profile route. It is only read with GET. */
  publicProfileExampleUrl: string | null;
  analysis: Record<string, unknown>;
  updatedAt: Date;
}

/** Aggregate-only reasons: state files deliberately never retain URLs or ids. */
export type SmfDleContractBackfillSkipReason =
  | "invalid"
  | "stale_observation"
  | "redirect_non_registration"
  | "no_exact_form"
  | "captcha_or_bot"
  | "unsupported_required_controls"
  | "public_profile_missing"
  | "public_profile_not_public";

export interface SmfDleRegistrationObservation {
  family: SmfDleRegistrationFamily;
  observedUrl: string;
  observedAt: string;
  formCount: number;
  formActionUrl: string | null;
  usernameCount: number;
  emailCount: number;
  passwordCount: number;
  passwordConfirmationCount: number;
  submitCount: number;
  submitSelector: "input[name='regSubmit']" | "button[name='submit']" | "input[name='submit']" | null;
  requiredCheckboxCount: number;
  unsupportedRequiredClipAount: number;
  captcha: "none" | "hcaptcha" | "dle_image" | "other";
  botChallengeDetected: boolean;
  publicProfileExampleUrl: string | null;
  publicProfileFinalUrl: string | null;
  publicProfileHttpStatus: number | null;
  publicProfileMarkerDetected: boolean;
}

export interface SmfDleBrowserRegistrationContract {
  version: 1;
  kind: typeof CONTRACT_KIND;
  family: SmfDleRegistrationFamily;
  registrationUrl: string;
  formSelector: "form#registration[name='registration']";
  formActionUrl: string;
  submitSelector: "input[name='regSubmit']" | "button[name='submit']" | "input[name='submit']";
  captcha: "none" | "dle_image";
  publicProfileExampleUrl: string | null;
  publicProfileRequired?: false;
  observedAt: string;
}

export interface SmfDleContractBackfillState {
  version: 1;
  cursor: string;
  processedCandidates: number;
  observedCandidates: number;
  persistedContracts: number;
  skipped: Record<SmfDleContractBackfillSkipReason, number>;
  errors: number;
  completed: boolean;
  updatedAt: string;
}

export interface SmfDleContractBackfillPlan {
  eligible: number;
  remainingEligible: number;
  planned: SmfDleContractBackfillPreparation[];
  nextCursor: string | null;
  completeAfterPlan: boolean;
}

export interface SmfDleContractBackfillOptions {
  execute: boolean;
  maxCandidates: number;
  concurrency: number;
  timeoutMs: number;
  settleMs: number;
  cursor?: string;
  resetCursor: boolean;
  statePath: string;
}

/**
 * Selects only rows that already contain an unambiguous observed platform
 * marker and an exact family registration route. This does not infer a family
 * from a title, URL fragment, or a CAPTCHA image.
 */
export function prepareSmfDleContractBackfillCandidate(
  candidate: SmfDleContractBackfillCandidate,
  options: { allowTestingStatus?: boolean } = {}
): SmfDleContractBackfillPreparation | null {
  if (candidate.status !== "added" && !(options.allowTestingStatus === true && candidate.status === "testing")) return null;
  const analysis = record(candidate.analysis);
  const map = record(analysis?.registrationMap);
  if (!analysis || !map || record(analysis.registrationProbe) || hasStoredContract(map)) return null;
  if (map.mode !== "registration") return null;
  const family = observedFamily(analysis, map);
  if (!family) return null;
  const registration = publicSameCandidateHostUrl(stringValue(map.registrationUrl), candidate.url);
  if (!registration || !isFamilyRegistrationRoute(registration, family)) return null;
  return {
    candidateId: candidate.id,
    family,
    domain: normalizedDomain(candidate.domain),
    candidateUrl: candidate.url,
    registrationUrl: canonicalRegistrationUrl(registration, family).toString(),
    publicProfileExampleUrl: publicProfileExample(analysis, map, candidate.domain, family),
    analysis,
    updatedAt: candidate.updatedAt
  };
}

/** Cursor is applied after exact family selection, never to raw imports. */
export function planSmfDleContractBackfill(
  candidates: SmfDleContractBackfillCandidate[],
  options: { cursor?: string; maxCandidates: number; allowTestingStatus?: boolean }
): SmfDleContractBackfillPlan {
  const eligible = candidates
    .map((candidate) => prepareSmfDleContractBackfillCandidate(candidate, {
      allowTestingStatus: options.allowTestingStatus
    }))
    .filter((entry): entry is SmfDleContractBackfillPreparation => Boolean(entry))
    .sort((left, right) => left.candidateId.localeCompare(right.candidateId));
  const remaining = eligible.filter((entry) => !options.cursor || entry.candidateId > options.cursor!);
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
 * Turns one fresh, GET-only browser observation into the exact existing
 * registration-map shape. It never permits an unsupported CAPTCHA or an
 * unproven public member route.
 */
export function classifySmfDleRegistrationObservation(
  preparation: Pick<SmfDleContractBackfillPreparation, "family" | "registrationUrl" | "publicProfileExampleUrl">,
  observation: SmfDleRegistrationObservation,
  now = new Date(),
  options: { requirePublicProfile?: boolean } = {}
): { contract: SmfDleBrowserRegistrationContract | null; reason: SmfDleContractBackfillSkipReason | null } {
  const requirePublicProfile = options.requirePublicProfile !== false;
  const observedAt = recentIso(observation.observedAt, now);
  if (!observedAt || observation.family !== preparation.family) return { contract: null, reason: "stale_observation" };
  if (!sameFamilyRegistrationPage(preparation.registrationUrl, observation.observedUrl, preparation.family)) {
    return { contract: null, reason: "redirect_non_registration" };
  }
  if (
    observation.formCount !== 1 ||
    observation.usernameCount !== 1 ||
    observation.emailCount !== 1 ||
    observation.passwordCount !== 1 ||
    observation.passwordConfirmationCount !== 1 ||
    observation.submitCount !== 1 ||
    !isExpectedSubmitSelector(observation.submitSelector, preparation.family) ||
    !isExpectedFormAction(observation.formActionUrl, preparation.registrationUrl, preparation.family)
  ) return { contract: null, reason: "no_exact_form" };
  if (observation.botChallengeDetected || observation.captcha === "hcaptcha" || observation.captcha === "other" ||
    (preparation.family === "smf" && observation.captcha !== "none")) {
    return { contract: null, reason: "captcha_or_bot" };
  }
  if (observation.requiredCheckboxCount !== 0 || observation.unsupportedRequiredClipAount !== 0) {
    return { contract: null, reason: "unsupported_required_controls" };
  }
  const profile = exactPublicProfile(observation.publicProfileExampleUrl, observation.publicProfileFinalUrl, preparation.family);
  if (requirePublicProfile && (!preparation.publicProfileExampleUrl || !profile)) return { contract: null, reason: "public_profile_missing" };
  if (requirePublicProfile && ((observation.publicProfileHttpStatus ?? 599) < 200 || (observation.publicProfileHttpStatus ?? 599) >= 300 || !observation.publicProfileMarkerDetected)) {
    return { contract: null, reason: "public_profile_not_public" };
  }
  const submitSelector = observation.submitSelector;
  if (!submitSelector) return { contract: null, reason: "no_exact_form" };
  return {
    reason: null,
    contract: {
      version: 1,
      kind: CONTRACT_KIND,
      family: preparation.family,
      registrationUrl: canonicalRegistrationUrl(new URL(observation.observedUrl), preparation.family).toString(),
      formSelector: "form#registration[name='registration']",
      formActionUrl: canonicalActionUrl(new URL(observation.formActionUrl!), preparation.family),
      submitSelector,
      captcha: observation.captcha === "dle_image" ? "dle_image" : "none",
      publicProfileExampleUrl: profile?.toString() ?? null,
      ...(requirePublicProfile ? {} : { publicProfileRequired: false as const }),
      observedAt: observedAt.toISOString()
    }
  };
}

export function buildSmfDleBrowserRegistrationContract(
  preparation: Pick<SmfDleContractBackfillPreparation, "family" | "registrationUrl" | "publicProfileExampleUrl">,
  observation: SmfDleRegistrationObservation,
  now = new Date(),
  options: { requirePublicProfile?: boolean } = {}
) {
  return classifySmfDleRegistrationObservation(preparation, observation, now, options).contract;
}

/**
 * The only permitted analysis write. It records browser facts, exact fields
 * and form evidence; it never queues a job, promotes a site, or writes a
 * CAPTCHA token. Existing registration adapters remain the sole consumers.
 */
export function mergeSmfDleBrowserRegistrationContract(
  analysis: Record<string, unknown>,
  contract: SmfDleBrowserRegistrationContract
) {
  const map = record(analysis.registrationMap);
  if (!map || hasStoredContract(map)) return null;
  const fieldNames = contract.family === "smf"
    ? { username: "user", password: "passwrd1", passwordConfirmation: "passwrd2", email: "email" }
    : { username: "name", password: "password1", passwordConfirmation: "password2", email: "email" };
  const evidence = contract.family === "smf"
    ? ["form id=registration", "form name=registration", `form action=${contract.formActionUrl}`]
    : ["form id=registration", "form name=registration", `dle browser registration observed=${contract.registrationUrl}`];
  const capabilities = record(analysis.capabilities) ?? {};
  const merged: Record<string, unknown> = {
    ...analysis,
    ...(contract.publicProfileRequired === false
      ? { sprint500PersistedOnlyRegistration: sprint500PersistedOnlyPublicProfileRelaxation(contract.observedAt) }
      : {}),
    capabilities: {
      ...capabilities,
      registrationFormDetected: true,
      captchaDetected: contract.captcha === "dle_image",
      botChallengeDetected: false,
      unsupportedRequiredFieldDetected: false,
      profileUrlDetected: contract.publicProfileRequired === false ? Boolean(capabilities.profileUrlDetected) : true
    },
    registrationMap: {
      ...map,
      mode: "registration",
      registrationUrl: contract.registrationUrl,
      fields: {
        ...record(map.fields),
        username: detectedField(`input[name='${fieldNames.username}']`, "username"),
        email: detectedField(`input[name='${fieldNames.email}']`, "email"),
        password: detectedField(`input[name='${fieldNames.password}']`, "password"),
        passwordConfirmation: detectedField(`input[name='${fieldNames.passwordConfirmation}']`, "password_confirmation")
      },
      submit: {
        selector: contract.submitSelector,
        // The SMF adapter intentionally accepts one and only one same-origin
        // form action. A stale static-import action must not survive beside
        // the browser-observed action and make the contract ambiguous.
        evidence: uniqueStrings([
          ...aggregator(map.submit).filter((entry) => contract.family !== "smf" || !/^form\s+action=/i.test(entry)),
          ...evidence
        ])
      },
      familyBrowserContract: contract,
      ...(contract.publicProfileRequired === false
        ? { publicProfileRequired: false, publicProfileEvidence: "not_required_for_persisted_placement" }
        : {})
    }
  };
  if (contract.family === "smf") {
    merged.anonymousForumPublicProfilePreflight = {
      version: 1,
      family: "smf",
      status: contract.publicProfileRequired === false ? "persisted_only_not_public" : "public",
      checkedAt: contract.observedAt,
      reason: contract.publicProfileRequired === false
        ? "Exact SMF registration form is observed; public profile proof is not required for Sprint 500 persisted placement"
        : "Exact member profile is readable in an anonymous GET-only session",
      requestedUrl: contract.publicProfileExampleUrl,
      finalUrl: contract.publicProfileExampleUrl,
      httpStatus: contract.publicProfileRequired === false ? null : 200
    };
  }
  return merged;
}

export function advanceSmfDleContractBackfillState(input: {
  previous: SmfDleContractBackfillState | null;
  cursor: string;
  processed: number;
  observed: number;
  persisted: number;
  skipped: Partial<Record<SmfDleContractBackfillSkipReason, number>>;
  errors: number;
  completed: boolean;
  updatedAt?: string;
}): SmfDleContractBackfillState {
  const skipped = emptySkips();
  for (const source of [input.previous?.skipped, input.skipped]) {
    for (const reason of Object.keys(skipped) as SmfDleContractBackfillSkipReason[]) skipped[reason] += nonNegative(source?.[reason]);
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

export function readSmfDleContractBackfillOptions(
  env: NodeJS.ProcessEnv,
  defaultStatePath: string
): SmfDleContractBackfillOptions {
  return {
    execute: exactTrue(env.SMF_DLE_CONTRACT_BACKFILL_EXECUTE),
    maxCandidates: readInteger(env.SMF_DLE_CONTRACT_BACKFILL_MAX_CANDIDATES, 25, 1, 100, "SMF_DLE_CONTRACT_BACKFILL_MAX_CANDIDATES"),
    concurrency: readInteger(env.SMF_DLE_CONTRACT_BACKFILL_CONCURRENCY, 1, 1, 4, "SMF_DLE_CONTRACT_BACKFILL_CONCURRENCY"),
    timeoutMs: readInteger(env.SMF_DLE_CONTRACT_BACKFILL_TIMEOUT_MS, 12_000, 5_000, 30_000, "SMF_DLE_CONTRACT_BACKFILL_TIMEOUT_MS"),
    settleMs: readInteger(env.SMF_DLE_CONTRACT_BACKFILL_SETTLE_MS, 750, 0, 3_000, "SMF_DLE_CONTRACT_BACKFILL_SETTLE_MS"),
    cursor: nonEmpty(env.SMF_DLE_CONTRACT_BACKFILL_CURSOR),
    resetCursor: exactTrue(env.SMF_DLE_CONTRACT_BACKFILL_RESET_CURSOR),
    statePath: nonEmpty(env.SMF_DLE_CONTRACT_BACKFILL_STATE_PATH) ?? defaultStatePath
  };
}

function observedFamily(analysis: Record<string, unknown>, map: Record<string, unknown>): SmfDleRegistrationFamily | null {
  const admission = record(analysis.admission);
  const values = [analysis.discoveryEngine, analysis.engine, analysis.platform, admission?.engine, admission?.family, map.engine, map.family]
    .map(stringValue)
    .filter((value): value is string => Boolean(value))
    .map((value) => value.toLowerCase().replace(/[\s-]+/g, "_"));
  const families = new Set<SmfDleRegistrationFamily>();
  for (const value of values) {
    if (["smf", "simple_machines_forum", "simplemachinesforum"].includes(value)) families.add("smf");
    if (["dle", "datalife_engine", "data_life_engine", "datalifeengine"].includes(value)) families.add("dle");
  }
  return families.size === 1 ? [...families][0] : null;
}

function isFamilyRegistrationRoute(url: URL, family: SmfDleRegistrationFamily) {
  const file = url.pathname.split("/").filter(Boolean).at(-1)?.toLowerCase();
  if (file !== "index.php") return false;
  return family === "smf"
    ? ["register", "signup"].includes(query(url, "action")?.toLowerCase() ?? "")
    : query(url, "do")?.toLowerCase() === "register";
}

function isExpectedFormAction(input: string | null, registrationUrl: string, family: SmfDleRegistrationFamily) {
  const action = publicUrl(input);
  const registration = publicUrl(registrationUrl);
  if (!action || !registration || action.origin !== registration.origin) return false;
  if (family === "dle") return canonicalRegistrationUrl(action, family).toString() === canonicalRegistrationUrl(registration, family).toString();
  if (action.pathname.toLowerCase() !== registration.pathname.toLowerCase()) return false;
  const entry = query(registration, "action")?.toLowerCase();
  const submitted = query(action, "action")?.toLowerCase();
  return Boolean(entry && submitted === `${entry}2`) &&
    comparableQuery(action, ["action", "phpsessid"]) === comparableQuery(registration, ["action", "phpsessid"]);
}

function sameFamilyRegistrationPage(expected: string, observed: string, family: SmfDleRegistrationFamily) {
  const left = publicUrl(expected);
  const right = publicUrl(observed);
  return Boolean(left && right && left.origin === right.origin &&
    canonicalRegistrationUrl(left, family).toString() === canonicalRegistrationUrl(right, family).toString());
}

function canonicalRegistrationUrl(input: URL, family: SmfDleRegistrationFamily) {
  const url = new URL(input.toString());
  url.hash = "";
  if (family === "smf") url.searchParams.delete("phpsessid");
  return url;
}

function canonicalActionUrl(input: URL, family: SmfDleRegistrationFamily) {
  const url = new URL(input.toString());
  url.hash = "";
  if (family === "smf") url.searchParams.delete("phpsessid");
  return url.toString();
}

function isExpectedSubmitSelector(
  selector: SmfDleRegistrationObservation["submitSelector"],
  family: SmfDleRegistrationFamily
) {
  return family === "smf"
    ? selector === "input[name='regSubmit']"
    : selector === "button[name='submit']" || selector === "input[name='submit']";
}

function publicProfileExample(analysis: Record<string, unknown>, map: Record<string, unknown>, domain: string, family: SmfDleRegistrationFamily) {
  const workbook = record(analysis.workbookInstructionEvidence);
  const links = [
    ...array(map.discoveredEntryLinks).map(record).map((entry) => stringValue(entry?.url)),
    ...array(workbook?.publicUrlExamples).map(stringValue)
  ].filter((value): value is string => Boolean(value));
  const parsed = links.map(publicUrl).filter((url): url is URL => Boolean(url));
  return parsed.find((url) => normalizeDomain(url.hostname) === normalizedDomain(domain) && isFamilyPublicProfile(url, family))?.toString() ?? null;
}

function exactPublicProfile(requested: string | null, final: string | null, family: SmfDleRegistrationFamily) {
  const requestedUrl = publicUrl(requested);
  const finalUrl = publicUrl(final);
  if (!requestedUrl || !finalUrl || requestedUrl.origin !== finalUrl.origin || !isFamilyPublicProfile(requestedUrl, family) || !isFamilyPublicProfile(finalUrl, family)) return null;
  return finalUrl;
}

function isFamilyPublicProfile(url: URL, family: SmfDleRegistrationFamily) {
  if (family === "smf") return isExactForumPublicProfileUrl(url.toString(), "smf");
  return /\/user\/[^/?#]+\/?$/i.test(url.pathname) ||
    (url.pathname.toLowerCase().endsWith("/index.php") && query(url, "subaction")?.toLowerCase() === "userinfo" && Boolean(query(url, "user")));
}

function hasStoredContract(map: Record<string, unknown>) {
  const contract = record(map.familyBrowserContract);
  return contract?.kind === CONTRACT_KIND && (contract.family === "smf" || contract.family === "dle");
}

function publicSameCandidateHostUrl(input: string | null, candidateUrl: string) {
  const registration = publicUrl(input);
  const candidate = publicUrl(candidateUrl);
  if (!registration || !candidate || normalizedDomain(registration.hostname) !== normalizedDomain(candidate.hostname)) return null;
  return registration;
}

function comparableQuery(url: URL, omit: string[]) {
  return [...url.searchParams.entries()]
    .filter(([key]) => !omit.includes(key.toLowerCase()))
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, value]) => `${key.toLowerCase()}=${value}`)
    .join("&");
}

function query(url: URL, name: string) {
  const wanted = name.toLowerCase();
  return [...url.searchParams.entries()].find(([key]) => key.toLowerCase() === wanted)?.[1] ?? null;
}

function detectedField(selector: string, kind: string) {
  return { selector, kind, required: true, source: "detected" };
}
function aggregator(input: unknown) { return array(record(input)?.evidence).map(stringValue).filter((value): value is string => Boolean(value)); }
function uniqueStrings(values: string[]) { return [...new Set(values)]; }
function emptySkips(): Record<SmfDleContractBackfillSkipReason, number> { return { invalid: 0, stale_observation: 0, redirect_non_registration: 0, no_exact_form: 0, captcha_or_bot: 0, unsupported_required_controls: 0, public_profile_missing: 0, public_profile_not_public: 0 }; }
function recentIso(input: string, now: Date) { const value = new Date(input); const age = now.getTime() - value.getTime(); return Number.isFinite(value.getTime()) && age >= 0 && age <= MAX_OBSERVATION_AGE_MS ? value : null; }
function normalizedDomain(input: string) { return normalizeDomain(input) || input.trim().toLowerCase().replace(/^www\./, ""); }
function publicUrl(input: string | null | undefined) { try { const url = input ? new URL(input) : null; return url && ["http:", "https:"].includes(url.protocol) && url.hostname && !url.username && !url.password && !url.hash ? url : null; } catch { return null; } }
function exactTrue(input: string | undefined) { return input?.trim().toLowerCase() === "true"; }
function readInteger(value: string | undefined, fallback: number, min: number, max: number, name: string) { const number = value?.trim() ? Number(value) : fallback; if (!Number.isInteger(number) || number < min || number > max) throw new Error(`${name} must be an integer from ${min} to ${max}`); return number; }
function nonEmpty(input: string | undefined) { return input?.trim() || undefined; }
function nonNegative(input: unknown) { return Number.isInteger(input) && Number(input) >= 0 ? Number(input) : 0; }
function record(input: unknown): Record<string, unknown> | null { return input && typeof input === "object" && !Array.isArray(input) ? input as Record<string, unknown> : null; }
function array(input: unknown) { return Array.isArray(input) ? input : []; }
function stringValue(input: unknown) { return typeof input === "string" && input.trim() ? input.trim() : null; }
