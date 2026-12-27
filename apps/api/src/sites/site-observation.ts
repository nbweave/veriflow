/**
 * A small, persistence-agnostic boundary for the append-only SiteObservation
 * table. It validates that an analyzer records a self-contained snapshot
 * before handing the data to `prisma.siteObservation.create({ data })`.
 */

export type SiteObservationJsonValue =
  | string
  | number
  | boolean
  | null
  | SiteObservationJsonValue[]
  | { [key: string]: SiteObservationJsonValue };

export type SiteObservationFacts = Record<string, SiteObservationJsonValue>;

export interface AppendSiteObservationInput {
  siteId?: string | null;
  candidateId?: string | null;
  stage: string;
  outcome: string;
  reason?: string | null;
  observedAt?: Date | string;
  analyzerVersion: string;
  sourceUrl: string;
  finalUrl?: string | null;
  domHash?: string | null;
  screenshotRef?: string | null;
  evidenceVersion?: string | null;
  formCount?: number | null;
  fieldCount?: number | null;
  fieldCounts?: Record<string, number> | null;
  /** SHA-256 of a redacted structural observation, never raw page content. */
  observationHash?: string | null;
  facts?: unknown;
}

export interface SiteObservationAppendData {
  siteId: string | null;
  candidateId: string | null;
  stage: string;
  outcome: string;
  reason: string | null;
  observedAt: Date;
  analyzerVersion: string;
  sourceUrl: string;
  finalUrl: string | null;
  domHash: string | null;
  screenshotRef: string | null;
  evidenceVersion: string | null;
  formCount: number | null;
  fieldCount: number | null;
  /** Omitted rather than JSON-null so it is directly accepted by Prisma. */
  fieldCounts?: Record<string, number>;
  observationHash: string | null;
  facts: SiteObservationFacts;
}

export interface SafeRegistrationObservationEvidence {
  /** Bumped only when the normalization contract below changes. */
  evidenceVersion: "registration-form-shape-v1";
  formCount: number | null;
  /** Count of observable user-facing registration fields, never field values. */
  fieldCount: number | null;
  /** Per-kind field counts; values/selectors/token names are deliberately excluded. */
  fieldCounts: Record<string, number>;
  /** SHA-256 over the normalized no-secret form shape, not raw DOM/HTML. */
  observationHash: string | null;
  captchaDetected: boolean | null;
  botChallengeDetected: boolean | null;
}

/**
 * Creates data for an insert only. Callers should persist this with Prisma's
 * `siteObservation.create`; no update/upsert helper is intentionally exposed.
 */
export function buildSiteObservationAppendData(input: AppendSiteObservationInput): SiteObservationAppendData {
  return {
    siteId: optionalText(input.siteId),
    candidateId: optionalText(input.candidateId),
    stage: requiredText(input.stage, "stage"),
    outcome: requiredText(input.outcome, "outcome"),
    reason: optionalText(input.reason),
    observedAt: observationTime(input.observedAt),
    analyzerVersion: requiredText(input.analyzerVersion, "analyzerVersion"),
    sourceUrl: httpUrl(input.sourceUrl, "sourceUrl"),
    finalUrl: optionalHttpUrl(input.finalUrl, "finalUrl"),
    domHash: optionalText(input.domHash),
    screenshotRef: optionalText(input.screenshotRef),
    evidenceVersion: optionalText(input.evidenceVersion),
    formCount: optionalCount(input.formCount, "formCount"),
    fieldCount: optionalCount(input.fieldCount, "fieldCount"),
    fieldCounts: optionalFieldCounts(input.fieldCounts) ?? undefined,
    observationHash: optionalHash(input.observationHash),
    facts: observationFacts(input.facts)
  };
}

/**
 * Redacts a browser observation to numerical form shape only. It accepts the
 * union of family observers without importing those types, so no raw HTML,
 * labels, selectors, URLs beyond the separately stored final URL, tokens, or
 * CAPTCHA site keys can enter an immutable observation record.
 */
export function safeRegistrationObservationEvidence(observation: unknown): SafeRegistrationObservationEvidence | null {
  if (!isRecord(observation)) return null;
  const formCount = countFrom(observation, "formCount");
  if (formCount === null) return null;
  const fieldCounts: Record<string, number> = {};
  for (const source of REGISTRATION_FIELD_COUNT_SOURCES) {
    const count = countFrom(observation, source.countKey);
    const selector = source.selectorKey ? observation[source.selectorKey] : null;
    const selectorPresent = typeof selector === "string" && selector.trim().length > 0;
    if (count !== null) fieldCounts[source.name] = count;
    else if (selectorPresent) fieldCounts[source.name] = 1;
  }
  const fieldCount = Object.values(fieldCounts).reduce((total, count) => total + count, 0);
  const captchaDetected = booleanSignal(observation, ["captchaDetected", "captchaOrBotDetected"]) ||
    enumSignal(observation, ["captcha", "captchaKind"]);
  const botChallengeDetected = booleanSignal(observation, ["botChallengeDetected"]);
  const normalized = {
    evidenceVersion: "registration-form-shape-v1" as const,
    formCount,
    fieldCount,
    fieldCounts: sortNumberRecord(fieldCounts),
    captchaDetected,
    botChallengeDetected
  };
  return {
    ...normalized,
    observationHash: hashNormalizedObservation(normalized)
  };
}

const REGISTRATION_FIELD_COUNT_SOURCES: ReadonlyArray<{ name: string; countKey: string; selectorKey?: string }> = [
  { name: "name", countKey: "nameCount" },
  { name: "firstName", countKey: "firstNameCount" },
  { name: "lastName", countKey: "lastNameCount" },
  { name: "username", countKey: "usernameCount", selectorKey: "usernameSelector" },
  { name: "email", countKey: "emailCount", selectorKey: "emailSelector" },
  { name: "emailConfirmation", countKey: "emailConfirmationCount" },
  { name: "password", countKey: "passwordCount", selectorKey: "passwordSelector" },
  { name: "passwordConfirmation", countKey: "passwordConfirmationCount", selectorKey: "passwordConfirmationSelector" },
  { name: "birthdate", countKey: "birthdateReadonlyCount" },
  { name: "genderMale", countKey: "genderMaleCount" },
  { name: "genderFemale", countKey: "genderFemaleCount" },
  { name: "gdprTerms", countKey: "gdprTermsCount" },
  { name: "timezone", countKey: "timezoneCount" },
  { name: "terms", countKey: "termsCount" },
  { name: "requiredCheckbox", countKey: "requiredCheckboxCount" },
  { name: "acceptCheckbox", countKey: "acceptCheckboxCount" },
  { name: "securityQuestion", countKey: "securityQuestionCount" }
];

function requiredText(value: unknown, field: string): string {
  const result = optionalText(value);
  if (!result) throw new TypeError(`Site observation ${field} must be a non-empty string.`);
  return result;
}

function optionalText(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function optionalCount(value: unknown, field: string): number | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || value > 10_000) {
    throw new TypeError(`Site observation ${field} must be an integer from 0 to 10000.`);
  }
  return value;
}

function optionalFieldCounts(value: unknown): Record<string, number> | null {
  if (value === undefined || value === null) return null;
  if (!isRecord(value)) throw new TypeError("Site observation fieldCounts must be a plain object.");
  const entries = Object.entries(value);
  if (entries.length > 32) throw new TypeError("Site observation fieldCounts may contain at most 32 values.");
  const output: Record<string, number> = {};
  for (const [key, count] of entries) {
    if (!/^[a-z][A-Za-z0-9]{0,63}$/.test(key)) {
      throw new TypeError("Site observation fieldCounts keys must be safe identifiers.");
    }
    output[key] = optionalCount(count, `fieldCounts.${key}`)!;
  }
  return output;
}

function optionalHash(value: unknown): string | null {
  const hash = optionalText(value);
  if (!hash) return null;
  if (!/^sha256:[a-f0-9]{64}$/i.test(hash)) {
    throw new TypeError("Site observation observationHash must be a sha256 digest.");
  }
  return hash.toLowerCase();
}

function observationTime(value: Date | string | undefined): Date {
  const parsed = value instanceof Date
    ? new Date(value.getTime())
    : typeof value === "string"
      ? new Date(value)
      : new Date();
  if (!Number.isFinite(parsed.getTime())) {
    throw new TypeError("Site observation observedAt must be a valid date.");
  }
  return parsed;
}

function optionalHttpUrl(value: unknown, field: string): string | null {
  const text = optionalText(value);
  return text ? httpUrl(text, field) : null;
}

function httpUrl(value: unknown, field: string): string {
  const text = requiredText(value, field);
  let parsed: URL;
  try {
    parsed = new URL(text);
  } catch {
    throw new TypeError(`Site observation ${field} must be an absolute HTTP(S) URL.`);
  }
  if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || !parsed.hostname) {
    throw new TypeError(`Site observation ${field} must be an absolute HTTP(S) URL.`);
  }
  return parsed.toString();
}

function observationFacts(value: unknown): SiteObservationFacts {
  if (value === undefined || value === null) return {};
  if (!isRecord(value)) {
    throw new TypeError("Site observation facts must be a plain object.");
  }
  return cloneJsonObject(value, new Set<object>());
}

function cloneJsonObject(
  value: Record<string, unknown>,
  seen: Set<object>
): SiteObservationFacts {
  if (seen.has(value)) {
    throw new TypeError("Site observation facts must not contain circular references.");
  }
  seen.add(value);
  const output: SiteObservationFacts = {};
  for (const [key, item] of Object.entries(value)) {
    output[key] = cloneJsonValue(item, seen);
  }
  seen.delete(value);
  return output;
}

function cloneJsonValue(value: unknown, seen: Set<object>): SiteObservationJsonValue {
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new TypeError("Site observation facts must contain finite numbers.");
    return value;
  }
  if (Array.isArray(value)) {
    if (seen.has(value)) throw new TypeError("Site observation facts must not contain circular references.");
    seen.add(value);
    const output = value.map((item) => cloneJsonValue(item, seen));
    seen.delete(value);
    return output;
  }
  if (isRecord(value)) return cloneJsonObject(value, seen);
  throw new TypeError("Site observation facts must contain JSON-compatible values.");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function countFrom(value: Record<string, unknown>, key: string): number | null {
  const count = value[key];
  return typeof count === "number" && Number.isSafeInteger(count) && count >= 0 && count <= 10_000 ? count : null;
}

function booleanSignal(value: Record<string, unknown>, keys: string[]) {
  return keys.some((key) => value[key] === true);
}

function enumSignal(value: Record<string, unknown>, keys: string[]) {
  return keys.some((key) => {
    const signal = value[key];
    return typeof signal === "string" && signal !== "none";
  });
}

function sortNumberRecord(value: Record<string, number>) {
  return Object.fromEntries(Object.entries(value).sort(([left], [right]) => left.localeCompare(right)));
}

function hashNormalizedObservation(value: Omit<SafeRegistrationObservationEvidence, "observationHash">) {
  // Static import avoids an async dependency in this persistence boundary.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { createHash } = require("node:crypto") as typeof import("node:crypto");
  return `sha256:${createHash("sha256").update(JSON.stringify(value)).digest("hex")}`;
}
