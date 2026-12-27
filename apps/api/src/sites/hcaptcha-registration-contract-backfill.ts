import { normalizeDomain } from "@veriflow/shared";
import type { ExactHcaptchaRegistrationContract } from "./site-intake-analysis";
import { exactWordpressRegistrationFamilyContract } from "./wordpress-buddypress-family-contract";

const HCAPTCHA_PREFLIGHT_REASON = "CAPTCHA deferred by deterministic non-CAPTCHA policy";
const HCAPTCHA_CONTRACT_MAX_AGE_MS = 5 * 60_000;
const PREFLIGHT_MAX_AGE_MS = 24 * 60 * 60_000;

export interface HcaptchaContractBackfillCandidate {
  id: string;
  domain: string;
  url: string;
  status: string;
  analysis: unknown;
  updatedAt: Date;
}

export interface HcaptchaContractBackfillPreparation {
  candidateId: string;
  domain: string;
  candidateUrl: string;
  registrationUrl: string;
  formSelector: string;
  analysis: Record<string, unknown>;
  updatedAt: Date;
}

/** DOM facts returned by the proxyless, GET-only browser observer. */
export interface HcaptchaRegistrationFormObservation {
  observedUrl: string;
  observedAt: string;
  formSelector: string;
  formCount: number;
  hcaptchaWidgetCount: number;
  responseFieldCount: number;
  submitClipAount: number;
  siteKey: string | null;
}

/** Aggregate-only diagnostics; values never contain a candidate identifier, URL, or CAPTCHA sitekey. */
export type HcaptchaBackfillSkipReason =
  | "navigation_or_browser_error"
  | "http_error"
  | "exact_form_not_found"
  | "captcha_shape_not_exact"
  | "invalid_exact_observation";

export interface HcaptchaContractBackfillOptions {
  execute: boolean;
  waveSize: number;
  maxWaves: number;
  waveConcurrency: number;
  maxPoolSize: number;
  timeoutMs: number;
  settleMs: number;
  cursor?: string;
  resetCursor: boolean;
  statePath: string;
}

export interface HcaptchaContractBackfillWave {
  index: number;
  candidateIds: string[];
  first: HcaptchaContractBackfillCursor;
  last: HcaptchaContractBackfillCursor;
}

export interface HcaptchaContractBackfillPlan {
  selectedCandidates: number;
  remainingFromCursor: number;
  plannedCandidates: number;
  remainingAfterPlan: number;
  waves: HcaptchaContractBackfillWave[];
  currentCursor: string | null;
  nextCursor: string | null;
  completeAfterPlan: boolean;
}

export interface HcaptchaContractBackfillCursor {
  version: 1;
  afterDomain: string;
  afterId: string;
}

export interface HcaptchaContractBackfillState {
  version: 1;
  cursor: string;
  processedCandidates: number;
  observedExactForms: number;
  persistedContracts: number;
  skippedNoContract: number;
  writeConflicts: number;
  skipReasons: Partial<Record<HcaptchaBackfillSkipReason, number>>;
  completedWaves: number;
  completed: boolean;
  updatedAt: string;
}

/**
 * Makes a candidate eligible for the browser observer, not for registration.
 * A later dispatcher still has to validate the fresh contract independently.
 */
export function prepareExactHcaptchaContractBackfillCandidate(
  candidate: HcaptchaContractBackfillCandidate,
  now = new Date(),
  options: { allowTestingStatus?: boolean } = {}
): HcaptchaContractBackfillPreparation | null {
  if (candidate.status !== "added" && !(options.allowTestingStatus === true && candidate.status === "testing")) return null;
  const analysis = record(candidate.analysis);
  const registrationMap = record(analysis?.registrationMap);
  const capabilities = record(analysis?.capabilities);
  const preflight = record(analysis?.learningPreflight);
  if (!analysis || !registrationMap || !capabilities || !isFreshCaptchaDeferredPreflight(preflight, now)) return null;
  if (
    registrationMap.mode !== "registration" ||
    capabilities.captchaDetected !== true ||
    capabilities.botChallengeDetected === true ||
    record(registrationMap.hcaptcha) ||
    record(analysis.registrationProbe)
  ) return null;

  const fields = record(registrationMap.fields);
  if (!hasExactRegistrationCredentials(registrationMap, fields)) return null;
  if (!hasOnlyCaptchaManualReviewBlocker(registrationMap.blockers)) return null;

  const registrationUrl = publicSameCandidateHostUrl(stringValue(registrationMap.registrationUrl), candidate.url);
  if (!registrationUrl) return null;
  const wordpress = exactWordpressRegistrationFamilyContract(registrationMap);
  const formSelector = wordpress?.formSelector ?? exactRegistrationFormSelector(registrationMap.submit, registrationUrl);
  if (!formSelector) return null;

  return {
    candidateId: candidate.id,
    domain: normalizedDomain(candidate.domain),
    candidateUrl: candidate.url,
    registrationUrl,
    formSelector,
    analysis,
    updatedAt: candidate.updatedAt
  };
}

/**
 * Stock WordPress creates the account with username + email and sets the
 * password only through its e-mail reset link.  BuddyPress and generic forms
 * still require the detected password inputs.  Keeping this distinction here
 * lets the observer remain GET-only without weakening either family contract.
 */
function hasExactRegistrationCredentials(
  registrationMap: Record<string, unknown>,
  fields: Record<string, unknown> | null
) {
  const wordpress = exactWordpressRegistrationFamilyContract(registrationMap);
  if (wordpress?.kind === "wordpress_standard_password_reset_v1") {
    return record(fields?.email)?.source === "detected" && record(fields?.username)?.source === "detected";
  }
  if (wordpress?.kind === "wordpress_buddypress_standard_v1") {
    return record(fields?.email)?.source === "detected" &&
      record(fields?.username)?.source === "detected" &&
      record(fields?.password)?.source === "detected" &&
      record(fields?.passwordConfirmation)?.source === "detected";
  }
  return record(fields?.email)?.source === "detected" && record(fields?.password)?.source === "detected";
}

/**
 * Converts one immutable browser observation into the only contract shape the
 * registration adapter understands. Any ambiguity returns null and therefore
 * cannot make the candidate CAPTCHA-eligible.
 */
export function buildExactHcaptchaRegistrationContract(
  preparation: Pick<HcaptchaContractBackfillPreparation, "registrationUrl" | "formSelector">,
  observation: HcaptchaRegistrationFormObservation,
  now = new Date()
): ExactHcaptchaRegistrationContract | null {
  const observedAt = parseRecentIso(observation.observedAt, now, HCAPTCHA_CONTRACT_MAX_AGE_MS);
  const siteKey = observation.siteKey?.trim() ?? "";
  if (
    !observedAt ||
    observation.formSelector !== preparation.formSelector ||
    !sameExactRegistrationPage(observation.observedUrl, preparation.registrationUrl) ||
    observation.formCount !== 1 ||
    observation.hcaptchaWidgetCount !== 1 ||
    observation.responseFieldCount !== 1 ||
    observation.submitClipAount !== 1 ||
    !/^[A-Za-z0-9_-]{6,256}$/.test(siteKey)
  ) return null;

  return {
    contractVersion: "exact_registration_v1",
    kind: "hcaptcha",
    formSelector: preparation.formSelector,
    siteKey,
    siteKeySelector: `${preparation.formSelector} .h-captcha[data-sitekey]`,
    responseSelector: `${preparation.formSelector} textarea[name='h-captcha-response']`,
    observedUrl: canonicalUrl(observation.observedUrl),
    observedAt: observedAt.toISOString(),
    browserProxyMode: "proxyless_required"
  };
}

/** Only adds registrationMap.hcaptcha; it never promotes, queues, or mutates other evidence. */
export function mergeExactHcaptchaRegistrationContract(
  analysis: Record<string, unknown>,
  contract: ExactHcaptchaRegistrationContract
) {
  const registrationMap = record(analysis.registrationMap);
  if (!registrationMap || record(registrationMap.hcaptcha)) return null;
  return {
    ...analysis,
    registrationMap: {
      ...registrationMap,
      hcaptcha: contract
    }
  };
}

export function readHcaptchaContractBackfillOptions(
  env: NodeJS.ProcessEnv,
  defaultStatePath: string
): HcaptchaContractBackfillOptions {
  return {
    execute: exactTrue(env.HCAPTCHA_CONTRACT_BACKFILL_EXECUTE),
    waveSize: readInteger(env.HCAPTCHA_CONTRACT_BACKFILL_WAVE_SIZE, 10, 1, 50, "HCAPTCHA_CONTRACT_BACKFILL_WAVE_SIZE"),
    maxWaves: readInteger(env.HCAPTCHA_CONTRACT_BACKFILL_MAX_WAVES, 1, 1, 100, "HCAPTCHA_CONTRACT_BACKFILL_MAX_WAVES"),
    waveConcurrency: readInteger(env.HCAPTCHA_CONTRACT_BACKFILL_WAVE_CONCURRENCY, 1, 1, 4, "HCAPTCHA_CONTRACT_BACKFILL_WAVE_CONCURRENCY"),
    maxPoolSize: readInteger(env.HCAPTCHA_CONTRACT_BACKFILL_MAX_POOL_SIZE, 5_000, 100, 5_000, "HCAPTCHA_CONTRACT_BACKFILL_MAX_POOL_SIZE"),
    timeoutMs: readInteger(env.HCAPTCHA_CONTRACT_BACKFILL_TIMEOUT_MS, 12_000, 5_000, 30_000, "HCAPTCHA_CONTRACT_BACKFILL_TIMEOUT_MS"),
    settleMs: readInteger(env.HCAPTCHA_CONTRACT_BACKFILL_SETTLE_MS, 750, 0, 2_000, "HCAPTCHA_CONTRACT_BACKFILL_SETTLE_MS"),
    cursor: nonEmpty(env.HCAPTCHA_CONTRACT_BACKFILL_CURSOR),
    resetCursor: exactTrue(env.HCAPTCHA_CONTRACT_BACKFILL_RESET_CURSOR),
    statePath: nonEmpty(env.HCAPTCHA_CONTRACT_BACKFILL_STATE_PATH) ?? defaultStatePath
  };
}

export function planExactHcaptchaContractBackfill(
  preparations: HcaptchaContractBackfillPreparation[],
  options: Pick<HcaptchaContractBackfillOptions, "waveSize" | "maxWaves" | "cursor">
): HcaptchaContractBackfillPlan {
  const cursor = options.cursor ? decodeHcaptchaContractBackfillCursor(options.cursor) : null;
  const selected = [...preparations]
    .sort((left, right) => compareCursor(cursorFor(left), cursorFor(right)))
    .filter((entry, index, all) => index === 0 || compareCursor(cursorFor(entry), cursorFor(all[index - 1])) !== 0);
  const remaining = selected.filter((entry) => !cursor || compareCursor(cursorFor(entry), cursor) > 0);
  const planned = remaining.slice(0, options.waveSize * options.maxWaves);
  const waves: HcaptchaContractBackfillWave[] = [];
  for (let offset = 0; offset < planned.length; offset += options.waveSize) {
    const page = planned.slice(offset, offset + options.waveSize);
    if (!page.length) continue;
    waves.push({
      index: waves.length + 1,
      candidateIds: page.map((entry) => entry.candidateId),
      first: cursorFor(page[0]),
      last: cursorFor(page[page.length - 1])
    });
  }
  const last = waves.at(-1)?.last;
  return {
    selectedCandidates: selected.length,
    remainingFromCursor: remaining.length,
    plannedCandidates: planned.length,
    remainingAfterPlan: Math.max(0, remaining.length - planned.length),
    waves,
    currentCursor: options.cursor ?? null,
    nextCursor: last ? encodeHcaptchaContractBackfillCursor(last) : options.cursor ?? null,
    completeAfterPlan: planned.length === remaining.length
  };
}

export function encodeHcaptchaContractBackfillCursor(cursor: Omit<HcaptchaContractBackfillCursor, "version">) {
  const afterDomain = normalizedDomain(cursor.afterDomain);
  const afterId = cursor.afterId.trim();
  if (!afterDomain || !afterId) throw new Error("hCaptcha contract backfill cursor requires domain and id");
  return Buffer.from(JSON.stringify({ version: 1, afterDomain, afterId } satisfies HcaptchaContractBackfillCursor), "utf8").toString("base64url");
}

export function decodeHcaptchaContractBackfillCursor(input: string): HcaptchaContractBackfillCursor {
  if (!input.trim() || input.length > 1_024) throw new Error("HCAPTCHA_CONTRACT_BACKFILL_CURSOR is invalid");
  try {
    const parsed = JSON.parse(Buffer.from(input, "base64url").toString("utf8")) as Partial<HcaptchaContractBackfillCursor>;
    const afterDomain = normalizedDomain(typeof parsed.afterDomain === "string" ? parsed.afterDomain : "");
    const afterId = typeof parsed.afterId === "string" ? parsed.afterId.trim() : "";
    if (parsed.version !== 1 || !afterDomain || !afterId) throw new Error("invalid");
    return { version: 1, afterDomain, afterId };
  } catch {
    throw new Error("HCAPTCHA_CONTRACT_BACKFILL_CURSOR is invalid");
  }
}

export function advanceHcaptchaContractBackfillState(input: {
  previous: HcaptchaContractBackfillState | null;
  cursor: string;
  processedCandidates: number;
  observedExactForms: number;
  persistedContracts: number;
  skippedNoContract: number;
  writeConflicts: number;
  skipReasons?: Partial<Record<HcaptchaBackfillSkipReason, number>>;
  completedWaves: number;
  completed: boolean;
  updatedAt?: string;
}): HcaptchaContractBackfillState {
  const previous = input.previous;
  return {
    version: 1,
    cursor: input.cursor,
    processedCandidates: (previous?.processedCandidates ?? 0) + input.processedCandidates,
    observedExactForms: (previous?.observedExactForms ?? 0) + input.observedExactForms,
    persistedContracts: (previous?.persistedContracts ?? 0) + input.persistedContracts,
    skippedNoContract: (previous?.skippedNoContract ?? 0) + input.skippedNoContract,
    writeConflicts: (previous?.writeConflicts ?? 0) + input.writeConflicts,
    skipReasons: addSkipReasonCounts(previous?.skipReasons, input.skipReasons),
    completedWaves: (previous?.completedWaves ?? 0) + input.completedWaves,
    completed: input.completed,
    updatedAt: input.updatedAt ?? new Date().toISOString()
  };
}

export function hcaptchaSkipReasonFromObservation(observation: HcaptchaRegistrationFormObservation): HcaptchaBackfillSkipReason {
  if (observation.formCount !== 1) return "exact_form_not_found";
  if (
    observation.hcaptchaWidgetCount !== 1 ||
    observation.responseFieldCount !== 1 ||
    observation.submitClipAount !== 1
  ) return "captcha_shape_not_exact";
  return "invalid_exact_observation";
}

function addSkipReasonCounts(
  previous: Partial<Record<HcaptchaBackfillSkipReason, number>> | undefined,
  next: Partial<Record<HcaptchaBackfillSkipReason, number>> | undefined
) {
  const result: Partial<Record<HcaptchaBackfillSkipReason, number>> = {};
  for (const reason of Object.keys({ ...previous, ...next }) as HcaptchaBackfillSkipReason[]) {
    const count = (previous?.[reason] ?? 0) + (next?.[reason] ?? 0);
    if (count > 0) result[reason] = count;
  }
  return result;
}

function isFreshCaptchaDeferredPreflight(preflight: Record<string, unknown> | null, now: Date) {
  return preflight?.version === 1 &&
    preflight.strategyVersion === 2 &&
    preflight.status === "terminal_blocked" &&
    preflight.reason === HCAPTCHA_PREFLIGHT_REASON &&
    array(preflight.signals).includes("captcha") &&
    Boolean(parseRecentIso(stringValue(preflight.checkedAt), now, PREFLIGHT_MAX_AGE_MS));
}

function hasOnlyCaptchaManualReviewBlocker(input: unknown) {
  const blockers = array(input).map(record).filter((entry): entry is Record<string, unknown> => Boolean(entry));
  return blockers.some((entry) => entry.type === "captcha") &&
    !blockers.some((entry) => entry.severity === "manual_review" && entry.type !== "captcha");
}

function exactRegistrationFormSelector(submitInput: unknown, registrationUrl: string) {
  return exactFormIdSelector(submitInput) ?? exactXenForoFormSelector(submitInput, registrationUrl);
}

function exactFormIdSelector(submitInput: unknown) {
  const submit = record(submitInput);
  const formIds = [...new Set(array(submit?.evidence)
    .map(stringValue)
    .flatMap((value) => [...(value?.matchAll(/\bform\s+id=([A-Za-z][A-Za-z0-9_-]{0,80})\b/gi) ?? [])].map((match) => match[1]))
  )];
  return formIds.length === 1 ? `form#${formIds[0]}` : null;
}

function exactXenForoFormSelector(submitInput: unknown, registrationUrl: string) {
  const submit = record(submitInput);
  if (stringValue(submit?.selector) !== "#js-signUpButton") return null;
  const registration = safePublicUrl(registrationUrl);
  if (!registration || !isXenForoRegistrationRoute(registration)) return null;
  const actionCount = array(submit?.evidence)
    .map(stringValue)
    .filter((value): value is string => Boolean(value))
    .flatMap((value) => [...value.matchAll(/^form\s+action=(\S+)$/gi)].map((match) => match[1]))
    .filter((value) => {
      const action = safePublicUrl(value.replaceAll("&amp;", "&"), registration);
      return Boolean(action && action.origin === registration.origin && isXenForoRegistrationSubmitRoute(action));
    }).length;
  return actionCount === 1 ? "form:has(#js-signUpButton)" : null;
}

function publicSameCandidateHostUrl(input: string | null, candidateUrlInput: string) {
  if (!input) return null;
  try {
    const registration = new URL(input);
    const candidate = new URL(candidateUrlInput);
    if (
      !isPublicHttpUrl(registration) ||
      !isPublicHttpUrl(candidate) ||
      withoutWww(registration.hostname) !== withoutWww(candidate.hostname)
    ) return null;
    registration.hash = "";
    return registration.toString();
  } catch {
    return null;
  }
}

function safePublicUrl(input: string, base?: URL) {
  try {
    const url = new URL(input, base);
    return isPublicHttpUrl(url) ? url : null;
  } catch {
    return null;
  }
}

function isXenForoRegistrationRoute(url: URL) {
  const path = canonicalPath(url.pathname);
  const search = url.search.replace(/^\?/, "").replace(/\/+$/, "").toLowerCase();
  return /\/register\/?$/i.test(path) || (path.endsWith("/index.php/") && search === "register");
}

function isXenForoRegistrationSubmitRoute(url: URL) {
  const path = canonicalPath(url.pathname);
  const search = url.search.replace(/^\?/, "").replace(/\/+$/, "").toLowerCase();
  return /\/register\/register\/?$/i.test(path) || (path.endsWith("/index.php/") && search === "register/register");
}

function canonicalPath(input: string) {
  const path = `/${input.split("/").filter(Boolean).join("/")}`;
  return path === "/" ? "/" : `${path.replace(/\/+$/, "")}/`;
}

function sameExactRegistrationPage(leftInput: string, rightInput: string) {
  try {
    const left = new URL(leftInput);
    const right = new URL(rightInput);
    return left.protocol === right.protocol && left.host === right.host && left.pathname === right.pathname && left.search === right.search && !left.hash && !right.hash;
  } catch {
    return false;
  }
}

function canonicalUrl(input: string) {
  const url = new URL(input);
  url.hash = "";
  return url.toString();
}

function cursorFor(entry: Pick<HcaptchaContractBackfillPreparation, "domain" | "candidateId">): HcaptchaContractBackfillCursor {
  return { version: 1, afterDomain: normalizedDomain(entry.domain), afterId: entry.candidateId };
}

function compareCursor(left: HcaptchaContractBackfillCursor, right: HcaptchaContractBackfillCursor) {
  return left.afterDomain.localeCompare(right.afterDomain) || left.afterId.localeCompare(right.afterId);
}

function parseRecentIso(value: string | null, now: Date, maxAgeMs: number) {
  if (!value) return null;
  const date = new Date(value);
  const age = now.getTime() - date.getTime();
  return Number.isFinite(date.getTime()) && age >= 0 && age <= maxAgeMs ? date : null;
}

function isPublicHttpUrl(url: URL) {
  return ["http:", "https:"].includes(url.protocol) && !url.username && !url.password && Boolean(url.hostname);
}

function withoutWww(hostname: string) {
  return hostname.toLowerCase().replace(/^www\./, "");
}

function normalizedDomain(input: string) {
  return normalizeDomain(input) || input.trim().toLowerCase().replace(/^www\./, "");
}

function exactTrue(input: string | undefined) {
  return input?.trim().toLowerCase() === "true";
}

function readInteger(raw: string | undefined, fallback: number, min: number, max: number, name: string) {
  const value = raw === undefined || raw.trim() === "" ? fallback : Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) throw new Error(`${name} must be an integer from ${min} to ${max}`);
  return value;
}

function nonEmpty(value: string | undefined) {
  return value?.trim() || undefined;
}

function record(input: unknown): Record<string, unknown> | null {
  return input && typeof input === "object" && !Array.isArray(input) ? input as Record<string, unknown> : null;
}

function array(input: unknown) {
  return Array.isArray(input) ? input : [];
}

function stringValue(input: unknown) {
  return typeof input === "string" && input.trim() ? input.trim() : null;
}
