import { validateScenarioSchema } from "./site-scenario-schema";
import { locatorCredentialKind, validatePlaywrightLocatorInput } from "./playwright-semantic-locator";

export const PLAYWRIGHT_AGENT_ADAPTER_FORMAT = "veriflow.playwright-agent-adapter/v1" as const;

const ADAPTER_SOURCES = new Set(["playwright_codegen", "playwright_mcp", "playwright_test_agent"]);
const PUBLIC_VERIFICATION_MODES = new Set(["anonymous_clean_context"]);
const PUBLIC_LINK_CLASSES = new Set(["strict_dofollow", "public_nofollow", "non_indexable"]);
const TARGET_TEMPLATES = new Set(["{{targetUrl}}", '{{plainUrl}}']);
const PUBLIC_URL_TEMPLATE_KEYS = new Set([
  "siteUrl",
  "profileSlug",
  "uniqueProfileSlug",
  "uniqueUsername",
  "jobId",
  "jobIdSuffix"
]);
const MAX_ADAPTER_STEPS = 80;
const MAX_COLLECTION_ITEMS = 200;
const MAX_STRING_LENGTH = 10_000;
const MAX_TOTAL_STRING_LENGTH = 100_000;
const TEMPLATE_KEYS = new Set([
  "jobId",
  "jobIdSuffix",
  "projectNumber",
  "projectTargetUrl",
  "targetUrl",
  "plainUrl",
  "anchor",
  "linkHtml",
  "markdownLink",
  "bbcodeLink",
  "description",
  "email",
  "sitePassword",
  "siteUrl",
  "siteDomain",
  "profileUrl",
  "placedUrl",
  "emailLink",
  "profileName",
  "profileSlug",
  "uniqueProfileName",
  "uniqueProfileSlug",
  "uniqueUsername",
  "placementTitle"
]);

const PLACEMENT_TEMPLATES = /\{\{(?:targetUrl|plainUrl|linkHtml|markdownLink|bbcodeLink)\}\}/;
const WRITE_ACTIONS = new Set(["fill", "fillIfVisible", "fillIfEmpty", "fillRequiredTextFields", "setContent", "setHtml", "fillTinyMceEditor"]);
const CREDENTIAL_FILL_ACTIONS = new Set(["fill", "fillIfVisible", "fillIfEmpty"]);
const CREDENTIAL_TEMPLATES = new Set(["email", "sitePassword", "emailLink"]);
const EXECUTABLE_CONTENT =
  /(?:\b(?:await|async)\s+|=>|\b(?:eval|Function)\s*\(|\b(?:page|browser|context|document|window)\.|\bprocess\.env\b|\bgetBy(?:Role|Text|Label|Placeholder|TestId|Title|AltText)\s*\(|\blocator\s*\(|javascript\s*:|<\s*script\b|<\s*iframe\b|\bon[a-z]+\s*=|data\s*:\s*text\/html)/i;
const SECRET_LITERAL =
  /(?:\bbearer\s+[a-z0-9._~-]{8,}|\b(?:api[_-]?key|access[_-]?token|refresh[_-]?token|authorization|cookie|password|secret)\s*[:=]\s*["']?[^\s"']{4,}|\beyJ[a-z0-9_-]{8,}\.[a-z0-9_-]{8,}\.[a-z0-9_-]{8,})/i;
const FORBIDDEN_SECRET_KEYS = new Set([
  "authorization",
  "cookie",
  "cookies",
  "headers",
  "httpcredentials",
  "localstorage",
  "password",
  "sessionstorage",
  "storage",
  "storagestate",
  "token",
  "secret",
  "apikey",
  "api_key"
]);

const SAFE_ACTION_FIELDS: Readonly<Record<string, readonly string[]>> = {
  goto: ["action", "url"],
  gotoIfSelectorMissing: ["action", "url", "selector", "timeoutMs"],
  fill: ["action", "selector", "value"],
  fillIfVisible: ["action", "selector", "value", "timeoutMs"],
  fillIfEmpty: ["action", "selector", "value", "timeoutMs"],
  fillRequiredTextFields: ["action", "selector", "value", "maxFields", "timeoutMs"],
  setContent: ["action", "selector", "value"],
  setHtml: ["action", "selector", "value"],
  click: ["action", "selector"],
  submitForm: ["action", "selector", "timeoutMs"],
  clickIfVisible: ["action", "selector", "timeoutMs"],
  press: ["action", "selector", "key"],
  check: ["action", "selector", "checked"],
  checkIfVisible: ["action", "selector", "checked", "timeoutMs"],
  selectOption: ["action", "selector", "value", "label"],
  selectOptionIfVisible: ["action", "selector", "preferredValues", "timeoutMs"],
  waitForSelector: ["action", "selector", "timeoutMs"],
  waitForURL: ["action", "value", "timeoutMs"],
  waitForTimeout: ["action", "timeoutMs"],
  screenshot: ["action", "name"],
  assertUrlContains: ["action", "value"],
  assertPageContains: ["action", "value"],
  assertTextContains: ["action", "selector", "value"],
  assertAttributeContains: ["action", "selector", "attribute", "value"],
  assertAttachedAttributeContains: ["action", "selector", "attribute", "value"],
  authenticateWithAssignedCredentials: ["action", "timeoutMs", "loginUrl", "allowLoginCaptcha", "captchaProvider"],
  verifyAuthenticatedMappingSession: ["action", "timeoutMs", "allowContentCaptcha"],
  openAuthenticatedNavigation: ["action", "text", "timeoutMs"],
  discoverAuthenticatedProfileEditor: ["action", "maxPages", "timeoutMs"],
  openCareerPortalAOwnedCompany: ["action", "timeoutMs"],
  openDleProfileEdit: ["action", "timeoutMs"],
  acceptDleRegistrationRulesIfPresent: ["action", "timeoutMs"],
  submitDleRegistration: ["action", "timeoutMs"],
  submitDleProfile: ["action", "timeoutMs"],
  openPhpBb2PublicProfileByUsername: ["action", "settingsUrl", "timeoutMs"],
  solveTurnstile: ["action", "siteKey", "siteKeySelector", "responseSelector", "provider", "fallbackEnabled", "timeoutMs", "pollIntervalMs", "optional"],
  solveCaptcha: ["action", "kind", "siteKey", "siteKeySelector", "responseSelector", "provider", "fallbackEnabled", "timeoutMs", "pollIntervalMs", "optional"],
  solveExtendedCaptcha: ["action", "kind", "provider", "fallbackEnabled", "timeoutMs", "pollIntervalMs", "optional"],
  solveImageCaptcha: ["action", "imageSelector", "responseSelector", "provider", "timeoutMs", "pollIntervalMs", "optional"],
  waitForEmailLink: ["action", "urlContains", "fromContains", "subjectContains", "timeoutMs", "pollIntervalMs", "lookbackMs", "saveAs", "open"],
  openEmailLinkIfAvailable: ["action", "urlContains", "fromContains", "subjectContains", "timeoutMs", "pollIntervalMs", "lookbackMs", "saveAs", "open"],
  fillEmailVerificationCode: ["action", "selector", "fromContains", "subjectContains", "timeoutMs", "pollIntervalMs", "lookbackMs"],
  completeWoWonderEmailActivation: ["action", "activationPath", "fromContains", "subjectContains", "timeoutMs", "pollIntervalMs"],
  completeWoWonderPasswordRecovery: ["action", "fromContains", "subjectContains", "captchaProvider", "timeoutMs", "pollIntervalMs"],
  submitWoWonderFeedPost: ["action", "submitLabel", "timeoutMs"],
  fillTinyMceEditor: ["action", "frameSelector", "value", "timeoutMs"],
  uploadNeutralReadBlogThumbnail: ["action", "selector", "timeoutMs"],
  fillMappedReadBlogTags: ["action", "timeoutMs"],
  saveCurrentUrl: ["action", "saveAs"],
  extractAttribute: ["action", "selector", "attribute", "saveAs"]
};

const URL_FIELDS: Readonly<Record<string, readonly string[]>> = {
  goto: ["url"],
  gotoIfSelectorMissing: ["url"],
  openPhpBb2PublicProfileByUsername: ["settingsUrl"]
};

export interface NormalizedPlaywrightAgentAdapter {
  format: typeof PLAYWRIGHT_AGENT_ADAPTER_FORMAT;
  source: "playwright_codegen" | "playwright_mcp" | "playwright_test_agent";
  siteUrl: string;
  schema: {
    kind: "playwright_steps";
    steps: Array<Record<string, unknown>>;
    success: { placedUrl: string };
  };
  publicVerification: {
    mode: "anonymous_clean_context";
    publicUrlTemplate: string;
    expectedTargetTemplate: "{{targetUrl}}" | "{{plainUrl}}";
    expectedLinkClass: "strict_dofollow" | "public_nofollow" | "non_indexable";
  };
}

export type PlaywrightAgentAdapterImportResult =
  | { ok: true; adapter: NormalizedPlaywrightAgentAdapter }
  | { ok: false; issues: string[] };

/**
 * Converts a reviewed JSON artifact from Codegen/MCP/Test Agents into the
 * deterministic worker DSL. This function intentionally does not write to the
 * database: callers must review and persist the returned schema separately.
 */
export function importPlaywrightAgentAdapter(input: unknown): PlaywrightAgentAdapterImportResult {
  const inspected = inspectAdapter(input);
  if (inspected.issues.length > 0 || !inspected.adapter) return { ok: false, issues: inspected.issues };
  return { ok: true, adapter: inspected.adapter };
}

export function validatePlaywrightAgentAdapter(input: unknown): string[] {
  return inspectAdapter(input).issues;
}

function inspectAdapter(input: unknown): { issues: string[]; adapter?: NormalizedPlaywrightAgentAdapter } {
  if (typeof input === "string") {
    return { issues: ["adapter must be a JSON object; raw Playwright/JavaScript source is not accepted"] };
  }
  if (!isRecord(input)) return { issues: ["adapter must be a JSON object"] };

  const issues: string[] = [];
  validateJsonSafety(input, "adapter", issues, {
    seen: new WeakSet<object>(),
    totalStringLength: 0,
    totalLengthReported: false
  });
  rejectUnknownKeys(input, ["format", "source", "siteUrl", "steps", "publicVerification"], "adapter", issues);

  if (input.format !== PLAYWRIGHT_AGENT_ADAPTER_FORMAT) {
    issues.push(`adapter.format must be ${PLAYWRIGHT_AGENT_ADAPTER_FORMAT}`);
  }
  if (!ADAPTER_SOURCES.has(String(input.source))) {
    issues.push("adapter.source must be playwright_codegen, playwright_mcp or playwright_test_agent");
  }

  const parsedSite = parseSiteUrl(input.siteUrl, issues);
  const steps = normalizeSteps(input.steps, parsedSite, issues);
  const publicVerification = normalizePublicVerification(input.publicVerification, parsedSite, issues);

  if (steps && !hasApprovedPlacementWrite(steps)) {
    issues.push("adapter steps must write a runtime placement template through an approved placement action");
  }

  let schema: NormalizedPlaywrightAgentAdapter["schema"] | undefined;
  if (steps && publicVerification) {
    schema = {
      kind: "playwright_steps",
      steps,
      success: { placedUrl: publicVerification.publicUrlTemplate }
    };
    for (const issue of validateScenarioSchema(schema)) issues.push(`schema: ${issue}`);
  }

  const uniqueIssues = Array.from(new Set(issues));
  if (uniqueIssues.length > 0 || !parsedSite || !schema || !publicVerification || !ADAPTER_SOURCES.has(String(input.source))) {
    return { issues: uniqueIssues };
  }

  return {
    issues: [],
    adapter: {
      format: PLAYWRIGHT_AGENT_ADAPTER_FORMAT,
      source: input.source as NormalizedPlaywrightAgentAdapter["source"],
      siteUrl: parsedSite.siteUrl,
      schema,
      publicVerification
    }
  };
}

function parseSiteUrl(input: unknown, issues: string[]) {
  if (typeof input !== "string" || input.trim() === "") {
    issues.push("adapter.siteUrl must be a non-empty http(s) origin");
    return undefined;
  }
  try {
    const url = new URL(input);
    if (url.protocol !== "https:" || url.username || url.password || url.port) {
      issues.push("adapter.siteUrl must be a credential-free https origin");
      return undefined;
    }
    if (url.pathname !== "/" || url.search || url.hash) {
      issues.push("adapter.siteUrl must be an origin without path, query or fragment");
      return undefined;
    }
    const hostname = normalizeHostname(url.hostname);
    if (!isSyntacticallyPublicHostname(hostname)) {
      issues.push("adapter.siteUrl must not use localhost, loopback, private or link-local addressing");
      return undefined;
    }
    return {
      hostname,
      siteUrl: url.origin
    };
  } catch {
    issues.push("adapter.siteUrl must be a valid http(s) origin");
    return undefined;
  }
}

function normalizeSteps(
  input: unknown,
  site: { hostname: string; siteUrl: string } | undefined,
  issues: string[]
): Array<Record<string, unknown>> | undefined {
  if (!Array.isArray(input)) {
    issues.push("adapter.steps must be an array");
    return undefined;
  }
  if (input.length > MAX_ADAPTER_STEPS) {
    issues.push(`adapter.steps must contain at most ${MAX_ADAPTER_STEPS} steps`);
  }

  const normalized: Array<Record<string, unknown>> = [];
  input.slice(0, MAX_ADAPTER_STEPS).forEach((step, index) => {
    const prefix = `adapter.steps[${index}]`;
    if (!isRecord(step)) {
      issues.push(`${prefix} must be a JSON object`);
      return;
    }
    const action = typeof step.action === "string" ? step.action : "";
    const fields = SAFE_ACTION_FIELDS[action];
    if (!fields) {
      issues.push(`${prefix}.action is unsupported: ${String(step.action)}`);
      return;
    }
    rejectUnknownKeys(step, fields, prefix, issues);
    if (fields.includes("selector")) {
      issues.push(...validatePlaywrightLocatorInput(step.selector, `${prefix}.selector`));
    }
    validateCredentialFill(step, prefix, issues);
    validateStepTemplateUsage(step, prefix, issues);
    validateRuntimeWriteValue(step, prefix, issues);

    const safeStep: Record<string, unknown> = {};
    for (const field of fields) {
      if (step[field] === undefined) continue;
      const value = cloneJsonValue(step[field]);
      if (value === undefined && step[field] !== undefined) {
        issues.push(`${prefix}.${field} must contain JSON data only`);
        continue;
      }
      safeStep[field] = value;
    }

    for (const field of URL_FIELDS[action] ?? []) {
      if (typeof safeStep[field] !== "string" || !site) continue;
      const normalizedUrl = normalizeSiteNavigation(String(safeStep[field]), site, `${prefix}.${field}`, issues);
      if (normalizedUrl) safeStep[field] = normalizedUrl;
    }
    rejectHardcodedExternalUrls(safeStep, site, prefix, issues, new Set(URL_FIELDS[action] ?? []));
    normalized.push(safeStep);
  });
  return normalized;
}

function normalizePublicVerification(
  input: unknown,
  site: { hostname: string; siteUrl: string } | undefined,
  issues: string[]
): NormalizedPlaywrightAgentAdapter["publicVerification"] | undefined {
  if (!isRecord(input)) {
    issues.push("adapter.publicVerification is required and must be a JSON object");
    return undefined;
  }
  rejectUnknownKeys(
    input,
    ["mode", "publicUrlTemplate", "expectedTargetTemplate", "expectedLinkClass"],
    "adapter.publicVerification",
    issues
  );
  if (!PUBLIC_VERIFICATION_MODES.has(String(input.mode))) {
    issues.push("adapter.publicVerification.mode must be anonymous_clean_context");
  }
  if (!TARGET_TEMPLATES.has(String(input.expectedTargetTemplate))) {
    issues.push("adapter.publicVerification.expectedTargetTemplate must be {{targetUrl}} or {{plainUrl}}");
  }
  if (!PUBLIC_LINK_CLASSES.has(String(input.expectedLinkClass))) {
    issues.push("adapter.publicVerification.expectedLinkClass must be strict_dofollow, public_nofollow or non_indexable");
  }

  const publicUrlTemplate = site
    ? normalizePublicUrlTemplate(input.publicUrlTemplate, site, issues)
    : undefined;

  if (
    !publicUrlTemplate ||
    !PUBLIC_VERIFICATION_MODES.has(String(input.mode)) ||
    !TARGET_TEMPLATES.has(String(input.expectedTargetTemplate)) ||
    !PUBLIC_LINK_CLASSES.has(String(input.expectedLinkClass))
  ) {
    return undefined;
  }
  return {
    mode: "anonymous_clean_context",
    publicUrlTemplate,
    expectedTargetTemplate: input.expectedTargetTemplate as "{{targetUrl}}" | "{{plainUrl}}",
    expectedLinkClass: input.expectedLinkClass as "strict_dofollow" | "public_nofollow" | "non_indexable"
  };
}

function normalizePublicUrlTemplate(
  input: unknown,
  site: { hostname: string; siteUrl: string },
  issues: string[]
) {
  const prefix = "adapter.publicVerification.publicUrlTemplate";
  if (typeof input !== "string" || input.trim() === "") {
    issues.push(`${prefix} must be a non-empty site-local URL template`);
    return undefined;
  }
  if (input === "{{placedUrl}}" || input === "{{profileUrl}}") {
    issues.push(`${prefix} must be an explicit site-local URL template; captured URLs can leave the adapter domain`);
    return undefined;
  }
  const unsafeTemplateKey = extractTemplateKeys(input).find((key) => !PUBLIC_URL_TEMPLATE_KEYS.has(key));
  if (unsafeTemplateKey) {
    issues.push(`${prefix} cannot use runtime target, credential or content template: {{${unsafeTemplateKey}}}`);
    return undefined;
  }
  return normalizeSiteNavigation(input, site, prefix, issues);
}

function normalizeSiteNavigation(
  input: string,
  site: { hostname: string; siteUrl: string },
  prefix: string,
  issues: string[]
) {
  if (input.startsWith("{{siteUrl}}")) {
    const suffix = input.slice("{{siteUrl}}".length);
    if (suffix && !/^(?:\/|\?|#)/.test(suffix)) {
      issues.push(`${prefix} must use {{siteUrl}} as a complete URL base`);
      return undefined;
    }
    if (/^\/\//.test(suffix) || suffix.includes("\\")) {
      issues.push(`${prefix} must not contain a protocol-relative or backslash navigation`);
      return undefined;
    }
    if (!validateEmbeddedNavigationTargets(suffix || "/", site, prefix, issues)) return undefined;
    return input;
  }
  if (input.startsWith("//") || input.includes("\\")) {
    issues.push(`${prefix} must not contain a protocol-relative or backslash navigation`);
    return undefined;
  }

  try {
    const url = input.startsWith("/") ? new URL(input, site.siteUrl) : new URL(input);
    if (url.protocol !== "https:" || url.username || url.password || url.port) {
      issues.push(`${prefix} must be a credential-free standard-port https URL on the adapter site`);
      return undefined;
    }
    if (normalizeHostname(url.hostname) !== site.hostname) {
      issues.push(`${prefix} crosses the adapter domain: ${url.hostname}`);
      return undefined;
    }
    if (!validateEmbeddedNavigationTargets(`${url.pathname}${url.search}${url.hash}`, site, prefix, issues)) return undefined;
    return `{{siteUrl}}${url.pathname === "/" ? "" : url.pathname}${url.search}${url.hash}`;
  } catch {
    issues.push(`${prefix} must be {{siteUrl}}, a site-relative path or an absolute URL on the adapter site`);
    return undefined;
  }
}

function rejectHardcodedExternalUrls(
  value: unknown,
  site: { hostname: string; siteUrl: string } | undefined,
  prefix: string,
  issues: string[],
  ignoredFields: Set<string>
) {
  if (!site || !isRecord(value)) return;
  for (const [key, child] of Object.entries(value)) {
    if (ignoredFields.has(key)) continue;
    visitStrings(child, (text) => {
      for (const rawUrl of extractAbsoluteUrls(text)) {
        try {
          const url = new URL(rawUrl);
          if (normalizeHostname(url.hostname) !== site.hostname) {
            issues.push(`${prefix}.${key} contains a hardcoded external/target URL; use a runtime target template`);
          }
        } catch {
          // URL extraction is conservative; malformed values are handled by
          // the executable/template checks rather than promoted to output.
        }
      }
    });
  }
}

function validateCredentialFill(step: Record<string, unknown>, prefix: string, issues: string[]) {
  if (!["fill", "fillIfVisible", "fillIfEmpty", "fillRequiredTextFields"].includes(String(step.action))) return;
  const credentialKind = locatorCredentialKind(step.selector);
  const value = typeof step.value === "string" ? step.value.trim() : "";
  if (credentialKind === "password" && value !== "{{sitePassword}}") {
    issues.push(`${prefix}.value must use {{sitePassword}} for credential fields; password/token literals are forbidden`);
  }
  if (credentialKind === "email" && value !== "{{email}}") {
    issues.push(`${prefix}.value must use {{email}} for e-mail fields; account literals are forbidden`);
  }
}

function validateStepTemplateUsage(step: Record<string, unknown>, prefix: string, issues: string[]) {
  const action = String(step.action);
  for (const [field, value] of Object.entries(step)) {
    visitStrings(value, (text) => {
      for (const template of extractTemplateKeys(text)) {
        if (!CREDENTIAL_TEMPLATES.has(template)) continue;
        const allowed =
          typeof value === "string" &&
          value.trim() === `{{${template}}}` &&
          field === "value" &&
          CREDENTIAL_FILL_ACTIONS.has(action) &&
          (template === "sitePassword"
            ? locatorCredentialKind(step.selector) === "password"
            : template === "email" && locatorCredentialKind(step.selector) === "email");
        if (!allowed) {
          issues.push(`${prefix}.${field} cannot use credential template {{${template}}} for ${action || "this action"}`);
        }
      }
    });
  }
}

function hasApprovedPlacementWrite(steps: Array<Record<string, unknown>>) {
  return steps.some(
    (step) => WRITE_ACTIONS.has(String(step.action)) && typeof step.value === "string" && PLACEMENT_TEMPLATES.test(step.value)
  );
}

function validateRuntimeWriteValue(step: Record<string, unknown>, prefix: string, issues: string[]) {
  if (!WRITE_ACTIONS.has(String(step.action)) || typeof step.value !== "string") return;
  const withoutTemplates = step.value.replace(/\{\{[a-zA-Z0-9_]+\}\}/g, "");
  if (!/\{\{[a-zA-Z0-9_]+\}\}/.test(step.value) || /[a-z0-9@]/i.test(withoutTemplates)) {
    issues.push(`${prefix}.value must be composed from runtime templates; literal form content is not importable`);
  }
}

interface JsonSafetyState {
  seen: WeakSet<object>;
  totalStringLength: number;
  totalLengthReported: boolean;
}

function validateJsonSafety(value: unknown, prefix: string, issues: string[], state: JsonSafetyState) {
  if (typeof value === "function" || typeof value === "symbol" || typeof value === "bigint" || value === undefined) {
    issues.push(`${prefix} must contain JSON data only`);
    return;
  }
  if (typeof value === "string") {
    if (value.length > MAX_STRING_LENGTH) issues.push(`${prefix} exceeds the ${MAX_STRING_LENGTH}-character string limit`);
    state.totalStringLength += value.length;
    if (state.totalStringLength > MAX_TOTAL_STRING_LENGTH && !state.totalLengthReported) {
      issues.push(`adapter exceeds the ${MAX_TOTAL_STRING_LENGTH}-character total string limit`);
      state.totalLengthReported = true;
    }
    if (EXECUTABLE_CONTENT.test(value)) issues.push(`${prefix} contains raw executable Playwright/JavaScript content`);
    if (SECRET_LITERAL.test(value)) issues.push(`${prefix} contains a secret, cookie or password literal`);
    for (const key of extractTemplateKeys(value)) {
      if (!TEMPLATE_KEYS.has(key)) issues.push(`${prefix} uses unsupported runtime template: {{${key}}}`);
    }
    return;
  }
  if (typeof value === "number" && !Number.isFinite(value)) {
    issues.push(`${prefix} must contain a finite JSON number`);
    return;
  }
  if (value === null || typeof value !== "object") return;
  if (state.seen.has(value)) {
    issues.push(`${prefix} contains a circular reference and is not JSON`);
    return;
  }
  state.seen.add(value);
  if (Array.isArray(value)) {
    if (value.length > MAX_COLLECTION_ITEMS) issues.push(`${prefix} exceeds the ${MAX_COLLECTION_ITEMS}-item collection limit`);
    value.slice(0, MAX_COLLECTION_ITEMS).forEach((item, index) => validateJsonSafety(item, `${prefix}[${index}]`, issues, state));
    state.seen.delete(value);
    return;
  }
  if (!isRecord(value)) {
    issues.push(`${prefix} must contain plain JSON objects only`);
    state.seen.delete(value);
    return;
  }
  const entries = Object.entries(value);
  if (entries.length > MAX_COLLECTION_ITEMS) issues.push(`${prefix} exceeds the ${MAX_COLLECTION_ITEMS}-property object limit`);
  for (const [key, child] of entries.slice(0, MAX_COLLECTION_ITEMS)) {
    if (FORBIDDEN_SECRET_KEYS.has(key.toLowerCase())) {
      issues.push(`${prefix}.${key} is forbidden because credentials, cookies and storage state cannot be imported`);
    }
    validateJsonSafety(child, `${prefix}.${key}`, issues, state);
  }
  state.seen.delete(value);
}

function validateEmbeddedNavigationTargets(
  suffix: string,
  site: { hostname: string; siteUrl: string },
  prefix: string,
  issues: string[]
) {
  const candidates = new Set<string>([suffix]);
  try {
    const parsed = new URL(suffix, site.siteUrl);
    for (const value of parsed.searchParams.values()) {
      candidates.add(value);
      try {
        candidates.add(decodeURIComponent(value));
      } catch {
        // URLSearchParams already decoded the common case.
      }
    }
  } catch {
    return true;
  }

  for (const candidate of candidates) {
    const embedded = [
      ...extractAbsoluteUrls(candidate),
      ...(candidate.trim().startsWith("//") ? [`https:${candidate.trim()}`] : [])
    ];
    for (const rawUrl of embedded) {
      try {
        const url = new URL(rawUrl);
        if (normalizeHostname(url.hostname) !== site.hostname) {
          issues.push(`${prefix} embeds a cross-domain navigation target: ${url.hostname}`);
          return false;
        }
      } catch {
        // Malformed embedded URLs cannot be followed as absolute navigation.
      }
    }
  }
  return true;
}

function rejectUnknownKeys(input: Record<string, unknown>, allowed: readonly string[], prefix: string, issues: string[]) {
  const allowedSet = new Set(allowed);
  for (const key of Object.keys(input)) {
    if (!allowedSet.has(key)) issues.push(`${prefix}.${key} is unsupported`);
  }
}

function extractTemplateKeys(input: string) {
  return Array.from(input.matchAll(/\{\{([a-zA-Z0-9_]+)\}\}/g), (match) => match[1]);
}

function extractAbsoluteUrls(input: string) {
  return Array.from(input.matchAll(/https?:\/\/[^\s"'<>\])}]+/gi), (match) => match[0]);
}

function visitStrings(value: unknown, visitor: (value: string) => void) {
  if (typeof value === "string") {
    visitor(value);
  } else if (Array.isArray(value)) {
    value.forEach((item) => visitStrings(item, visitor));
  } else if (isRecord(value)) {
    Object.values(value).forEach((item) => visitStrings(item, visitor));
  }
}

function cloneJsonValue(value: unknown, ancestors = new WeakSet<object>()): unknown {
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
  if (typeof value === "object" && value && ancestors.has(value)) return undefined;
  if (typeof value === "object" && value) ancestors.add(value);
  if (Array.isArray(value)) {
    const cloned = value.map((item) => cloneJsonValue(item, ancestors));
    ancestors.delete(value);
    return cloned.some((item) => item === undefined) ? undefined : cloned;
  }
  if (isRecord(value)) {
    const result: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(value)) {
      const cloned = cloneJsonValue(child, ancestors);
      if (cloned === undefined) {
        ancestors.delete(value);
        return undefined;
      }
      result[key] = cloned;
    }
    ancestors.delete(value);
    return result;
  }
  if (typeof value === "object" && value) ancestors.delete(value);
  return undefined;
}

function normalizeHostname(input: string) {
  return input.toLowerCase().replace(/\.$/, "").replace(/^www\./, "");
}

function isSyntacticallyPublicHostname(hostname: string) {
  const unwrapped = hostname.replace(/^\[|\]$/g, "");
  if (unwrapped === "localhost" || unwrapped.endsWith(".localhost")) return false;
  if (unwrapped === "::" || unwrapped === "::1") return false;
  if (unwrapped.includes(":")) {
    if (unwrapped.startsWith("::ffff:")) {
      const tail = unwrapped.slice("::ffff:".length);
      const mapped = tail.includes(".") ? tail : ipv4FromMappedHex(tail);
      return mapped ? isPublicIpv4(mapped) : false;
    }
    const first = Number.parseInt(unwrapped.split(":")[0] || "0", 16);
    if (
      (first & 0xfe00) === 0xfc00 ||
      (first & 0xffc0) === 0xfe80 ||
      (first & 0xff00) === 0xff00
    ) return false;
    return true;
  }
  return isPublicIpv4(unwrapped);
}

function ipv4FromMappedHex(input: string) {
  const parts = input.split(":");
  if (parts.length !== 2) return undefined;
  const high = Number.parseInt(parts[0], 16);
  const low = Number.parseInt(parts[1], 16);
  if (!Number.isInteger(high) || !Number.isInteger(low) || high < 0 || high > 0xffff || low < 0 || low > 0xffff) return undefined;
  return `${high >> 8}.${high & 0xff}.${low >> 8}.${low & 0xff}`;
}

function isPublicIpv4(input: string) {
  const octets = input.split(".").map(Number);
  if (octets.length !== 4 || octets.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return true;
  const [first, second] = octets;
  return !(
    first === 0 ||
    first === 10 ||
    first === 127 ||
    (first === 100 && second >= 64 && second <= 127) ||
    (first === 169 && second === 254) ||
    (first === 172 && second >= 16 && second <= 31) ||
    (first === 192 && second === 168) ||
    first >= 224
  );
}

function isRecord(input: unknown): input is Record<string, unknown> {
  if (!input || typeof input !== "object" || Array.isArray(input)) return false;
  const prototype = Object.getPrototypeOf(input);
  return prototype === Object.prototype || prototype === null;
}
