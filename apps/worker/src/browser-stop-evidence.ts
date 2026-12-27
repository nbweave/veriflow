import { createHash } from "node:crypto";
import { chmodSync, closeSync, constants, lstatSync, mkdtempSync, openSync, realpathSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { Page } from "playwright";
import { validateIdentityDiscoveryDiagnostics, type IdentityDiscoveryDiagnostics } from "@veriflow/shared";
import { loginPostSubmitErrorCategory, type LoginReplyCounts, type LoginReplyObservation } from "./login-post-submit-evidence";
import { attachBrowserResourceObserver, pageReadinessFrom, readPageReadiness, validateBrowserResourceObservation, type BrowserResourceObserver, type PageReadiness } from "./browser-resource-observation";

/**
 * Root2616: bounded private evidence of what the browser showed when a login/discovery work stopped.
 *
 * Diagnostic only. It runs after the business result exists (or after the work threw), before the lease closes the
 * page, and it returns or rethrows exactly that result. It never navigates, clicks, fills, submits, saves a session,
 * opens a page or issues a request; it only reads the current document (one evaluate, plus Root3498 M2 one bounded
 * readiness evaluate) and takes one viewport screenshot. Root3498 M2: the wrapper also attaches the passive, value-free
 * subresource observer (browser-resource-observation.ts) for the callback's duration; its block is kept only when its
 * closed validator accepts it, and is dropped (never the bundle) if the manifest would exceed its size bound. The screenshot masks every form control, every embedded frame/object as a whole, and every element whose
 * text holds a known credential or matches the same redaction patterns the manifest text uses; a known credential
 * shorter than 4 characters cannot be masked reliably, so then no image and no visible text are kept. Animations run as
 * the page runs them (no fast-forward, so no page animation/transition handler is fired by the capture). Playwright's
 * mask itself adds temporary overlay elements during the screenshot. Each step is bounded by the remaining operation
 * time; anything unavailable is recorded as a finite reason instead.
 *
 * Storage reuses the worker's artifacts root and the captcha-resource-diagnostic layout (captcha-resource-diagnostic.ts
 * persistCapture): a 0700 directory renamed into place with 0600 files created O_EXCL|O_NOFOLLOW. One bundle per
 * conveyor attempt (the first stop wins). Nothing here changes a fact, a diagnosticRef or any stored schema.
 */
export const BROWSER_STOP_EVIDENCE_SCHEMA = "browser-stop-evidence/v1";
export const BROWSER_STOP_EVIDENCE_MAX_MS = 2_500;
/** Capture never runs inside the last RESERVE of the operation: the stop itself must still be reported in time. */
export const BROWSER_STOP_EVIDENCE_RESERVE_MS = 5_000;
export const BROWSER_STOP_EVIDENCE_MAX_SCREENSHOT_BYTES = 2 * 1024 * 1024;
export const BROWSER_STOP_EVIDENCE_MASK_COLOR = "#FF00FF";
const MAX_MANIFEST_BYTES = 64 * 1024;
const MAX_MESSAGES = 8;
const MAX_MESSAGE_CHARS = 200;
const MAX_TITLE_CHARS = 160;

/**
 * The exact terms of verificationEvidencePresent (fulfillment-live-browser-runtime.ts): its selector list is this list
 * joined with ", ", and its path test is this pattern. Kept equal by a source-text check in the focused tests.
 */
export const VERIFICATION_EVIDENCE_SELECTORS = [
  'input[autocomplete="one-time-code"]',
  'input[name*="verification" i]',
  'input[name*="otp" i]',
  '[data-verification-required="true"]',
] as const;
export const VERIFICATION_EVIDENCE_PATH_PATTERN = { source: "verify|activate|confirm", flags: "i" } as const;
const VERIFICATION_TERM_NAMES = ["oneTimeCodeAutocomplete", "nameContainsVerification", "nameContainsOtp", "dataVerificationRequired"] as const;

const BLOCKER_CODES = ["CAPTCHA", "MFA", "PHONE", "PAYMENT", "POLICY", "UNSAFE_HOST", "UNSUPPORTED_CONTROL"];
const BLOCKER_SCOPES = ["PAGE", "SURFACE", "CONTROL"];
const FINITE_REF = /^[A-Za-z0-9][A-Za-z0-9:._-]{0,159}$/u;
const SAFE_ID = /^[A-Za-z0-9:._-]{1,160}$/u;
const MESSAGE_SELECTOR = [
  "[role=alert]", "[role=status]", "[aria-live=assertive]", "[aria-live=polite]", ".error", ".errors", ".alert", ".notice",
  ".message", ".invalid-feedback", ".help-block", ".form-error", "[class*=error i]", "[class*=alert i]", "[class*=warning i]", "h1", "h2",
].join(", ");
const MASK_SELECTOR = "input:not([type=hidden]), textarea, select, [contenteditable]:not([contenteditable=false])";
/** Embedded browsing contexts are masked whole: their content is never inspected. */
const FRAME_SELECTOR = "iframe, frame, object, embed";
/** A known credential shorter than this is neither masked nor redacted by substring (too many false matches): the
 * capture then keeps no image and no visible text. */
const MIN_MASKABLE_SECRET = 4;
const TOKEN_CHARS = "[A-Za-z0-9_+/=~-]";
const SECRET_LABEL = "(?:[Tt]oken|TOKEN|[Cc]ode|CODE|OTP|[Oo]tp|PIN|[Pp]in|[Pp]asscode|[Pp]assword|PASSWORD|[Ss]ecret|[Kk]ey|KEY|[Ss]ession|SID|[Ss]id)";
/**
 * One list for both outputs: redactVisibleText replaces these in manifest text, and the screenshot masks every element
 * whose text matches one of them. Order matters for text (earlier replacements are not re-matched).
 */
export const SENSITIVE_TEXT_PATTERNS = [
  { name: "email", source: "[A-Z0-9._%+-]+@[A-Z0-9-]+(?:\\.[A-Z0-9-]+)+", flags: "iu", replacement: "[email]" },
  { name: "url", source: "\\b[a-z][a-z0-9+.-]*:\\/\\/\\S+", flags: "iu", replacement: "[url]" },
  // A labelled value: label, then ":", "=", "#" or "is", then a value with a digit, mixed case, all capitals, or 12+ chars.
  { name: "labelled", source: `(\\b${SECRET_LABEL}\\b\\s*(?:[:=#]|is\\b)\\s*)(?:(?=${TOKEN_CHARS}*\\d)${TOKEN_CHARS}{4,}|(?=${TOKEN_CHARS}*[a-z])(?=${TOKEN_CHARS}*[A-Z])${TOKEN_CHARS}{6,}|[A-Z0-9-]{6,}|${TOKEN_CHARS}{12,})`, flags: "u", replacement: "$1[redacted]" },
  { name: "opaque", source: `${TOKEN_CHARS}{24,}`, flags: "u", replacement: "[token]" },
  { name: "mixed", source: "(?=[A-Za-z0-9_-]*[A-Za-z])(?=[A-Za-z0-9_-]*\\d)[A-Za-z0-9_-]{16,}", flags: "u", replacement: "[token]" },
  { name: "digits", source: "\\d(?:[\\s.-]?\\d){3,}", flags: "u", replacement: "[digits]" },
] as const;

export type BrowserStopEvidenceScope = Readonly<{
  artifactsDir: string;
  release: string | null;
  runId: string;
  conveyorAttemptId: string;
  workRef: string;
  workKind: string;
  claimGeneration: number | null;
  contextGeneration: number;
  canonicalOrigin: string;
  /** The operation's own deadline (claim, and proof authority when present). */
  deadlineAt: () => number;
  /** In-memory only: masked in the screenshot and redacted from text. Never written. */
  secrets: readonly string[];
}>;

/** Null (capture off) unless the worker has an artifacts root and the work has the ids a bundle is linked to. */
export function browserStopEvidenceScope(config: { artifactsDir?: unknown; buildCommit?: unknown } | undefined, loaded: any, contextGeneration: number,
  secrets: ReadonlyArray<string | null | undefined>): BrowserStopEvidenceScope | null {
  try {
    const artifactsDir = config?.artifactsDir;
    const claim = loaded?.claim; const execution = loaded?.execution;
    if (typeof artifactsDir !== "string" || !artifactsDir || ![claim?.runId, execution?.conveyorAttemptId, claim?.workRef].every((id) => typeof id === "string" && SAFE_ID.test(id))
      || typeof loaded?.intent?.canonicalOrigin !== "string" || !Number.isFinite(Date.parse(claim?.claimExpiresAt))) return null;
    const proofExpiresAt = typeof execution?.accountProof?.expiresAt === "string" ? Date.parse(execution.accountProof.expiresAt) : Number.NaN;
    return Object.freeze({
      artifactsDir,
      release: typeof config?.buildCommit === "string" && /^[a-f0-9]{7,64}$/u.test(config.buildCommit) ? config.buildCommit : null,
      runId: claim.runId, conveyorAttemptId: execution.conveyorAttemptId, workRef: claim.workRef,
      workKind: typeof claim.kind === "string" && /^[A-Z_]{1,40}$/u.test(claim.kind) ? claim.kind : "UNKNOWN",
      claimGeneration: Number.isSafeInteger(claim.generation) ? claim.generation : null,
      contextGeneration,
      canonicalOrigin: loaded.intent.canonicalOrigin,
      deadlineAt: () => Math.min(Date.parse(claim.claimExpiresAt), Number.isFinite(proofExpiresAt) ? proofExpiresAt : Infinity),
      secrets: Object.freeze(secrets.filter((value): value is string => typeof value === "string" && value.length > 0)),
    });
  } catch { return null; }
}

/** What actually decided the stop, exactly as the call site computed it (no re-read). */
export type StopDecisionInputs = Readonly<{
  point: "POST_SUBMIT" | "DISCOVERY_GET";
  blockerCount: number;
  blockerCodes: readonly string[];
  blockerScopes: readonly string[];
  /** The aggregate verificationEvidencePresent value; NOT_EVALUATED when blockers already decided (short-circuit). */
  verificationEvidencePresent: boolean | "NOT_EVALUATED";
  /** Only where the call site itself evaluated the term-reporting predicate (discovery GET stops). */
  verificationTerm?: "VERIFICATION_SELECTOR" | "VERIFICATION_PATH" | "NONE";
  /** Only on the authenticating login path: the evidence decision the stop used. */
  authenticated?: boolean;
}>;

export type BrowserStopRecorder = {
  stage: () => string;
  reply: () => LoginReplyObservation | null;
  decision: StopDecisionInputs | null;
  /** Root3470: the discovery's own value-free admission diagnostics (kept only after the closed shared validator accepts them). */
  discovery: IdentityDiscoveryDiagnostics | null;
};

export function browserStopRecorder(): BrowserStopRecorder {
  return { stage: () => "pre_submit", reply: () => null, decision: null, discovery: null };
}

export function stopDecisionInputs(point: StopDecisionInputs["point"], blockers: ReadonlyArray<{ code?: unknown; scope?: unknown }>, verification: boolean | null,
  extra: { verificationTerm?: "VERIFICATION_SELECTOR" | "VERIFICATION_PATH" | null; authenticated?: boolean } = {}): StopDecisionInputs {
  const finite = (value: unknown, allowed: readonly string[]) => typeof value === "string" && allowed.includes(value) ? value : "OTHER";
  return Object.freeze({
    point,
    blockerCount: blockers.length,
    blockerCodes: [...new Set(blockers.map((blocker) => finite(blocker?.code, BLOCKER_CODES)))].sort(),
    blockerScopes: [...new Set(blockers.map((blocker) => finite(blocker?.scope, BLOCKER_SCOPES)))].sort(),
    verificationEvidencePresent: verification === null ? "NOT_EVALUATED" : verification,
    ...(extra.verificationTerm !== undefined ? { verificationTerm: extra.verificationTerm ?? "NONE" } : {}),
    ...(extra.authenticated !== undefined ? { authenticated: extra.authenticated } : {}),
  });
}

export type BrowserStopTrigger = Readonly<{
  trigger: "WORK_STOPPED" | "MUTATION_DISPATCH_UNCERTAIN" | "MUTATION_DISPATCH_NOT_STARTED" | "IDENTITY_DISCOVERY_STOP" | "EXCEPTION";
  resultKind: string | null;
  outcome: string | null;
  diagnosticRef: string | null;
  exceptionCategory: string | null;
  mutationIntentRef: string | null;
  result: unknown;
}>;

const finiteRef = (value: unknown) => typeof value === "string" ? (FINITE_REF.test(value) ? value : "unrecognized") : null;

/** Which returned results are worth evidence. Completed logins and discovery CANDIDATES are not. Root3470: a typed discovery NONE
 * is captured too (trigger IDENTITY_DISCOVERY_STOP, outcome NONE) so it explains itself; the result itself is unchanged. */
export function browserStopTrigger(result: unknown): BrowserStopTrigger | null {
  if (!result || typeof result !== "object") return null;
  const value = result as Record<string, unknown>;
  const base = { resultKind: String(value.kind), outcome: null, diagnosticRef: finiteRef(value.diagnosticRef), exceptionCategory: null, mutationIntentRef: finiteRef(value.mutationIntentRef), result };
  if (value.kind === "WORK_STOPPED" || value.kind === "MUTATION_DISPATCH_UNCERTAIN" || value.kind === "MUTATION_DISPATCH_NOT_STARTED") return Object.freeze({ ...base, trigger: value.kind });
  if (value.kind === "IDENTITY_DISCOVERY_OBSERVED" && (value.outcome === "CHALLENGE_STOP" || value.outcome === "LANDING_UNSUPPORTED" || value.outcome === "NONE")) {
    return Object.freeze({ ...base, trigger: "IDENTITY_DISCOVERY_STOP", outcome: value.outcome });
  }
  return null;
}

export function browserStopTriggerForError(error: unknown): BrowserStopTrigger {
  let category: string;
  try { category = loginPostSubmitErrorCategory(error); } catch { category = "unknown"; }
  return Object.freeze({ trigger: "EXCEPTION", resultKind: null, outcome: null, diagnosticRef: null, exceptionCategory: category, mutationIntentRef: null, result: null });
}

const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");

/**
 * Bounded redaction of visible text: known credential values (4+ characters; shorter ones make the caller withhold
 * text), then SENSITIVE_TEXT_PATTERNS: e-mails, URLs, labelled values, long opaque tokens, mixed tokens, digit runs.
 */
export function redactVisibleText(value: string, secrets: readonly string[], maxChars: number) {
  let text = String(value).replace(/\s+/gu, " ").trim();
  for (const secret of secrets) if (secret.length >= MIN_MASKABLE_SECRET) text = text.replace(new RegExp(escapeRegExp(secret), "giu"), "[redacted]");
  for (const pattern of SENSITIVE_TEXT_PATTERNS) text = text.replace(new RegExp(pattern.source, `g${pattern.flags}`), pattern.replacement);
  return [...text].slice(0, maxChars).join("");
}

function redactSegment(segment: string, secrets: readonly string[]) {
  let decoded = segment;
  try { decoded = decodeURIComponent(segment); } catch { /* keep raw */ }
  const lower = decoded.toLowerCase();
  // Every non-empty known credential, of any length (conservative: a short one may over-redact ordinary segments).
  if (secrets.some((secret) => secret.length > 0 && lower.includes(secret.toLowerCase()))) return ":redacted";
  if (decoded.includes("@")) return ":email";
  if (/^\d+$/u.test(decoded) || /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(decoded) || /^[0-9a-f]{16,}$/iu.test(decoded)) return ":id";
  // The same opaque/mixed token rules as SENSITIVE_TEXT_PATTERNS.
  if (/^[A-Za-z0-9_+=~-]{24,}$/u.test(decoded) || /^[A-Za-z0-9_-]{16,}$/u.test(decoded) && /[A-Za-z]/u.test(decoded) && /\d/u.test(decoded)) return ":token";
  if (decoded.length > 64 || !/^[A-Za-z0-9._~-]*$/u.test(decoded)) return ":segment";
  return decoded;
}

/** Same-origin path with identifier/token segments replaced; query keys only; never query values, fragment or userinfo. */
export function sanitizeBrowserAddress(href: string, canonicalOrigin: string, secrets: readonly string[]) {
  let url: URL;
  try { url = new URL(href); } catch { return { originClass: "UNPARSEABLE" as const, origin: null, path: null, queryKeys: [], fragmentPresent: false, credentialsPresent: false }; }
  const originClass = url.origin === canonicalOrigin ? "CANONICAL" as const : url.origin === "null" ? "OPAQUE" as const : "OTHER" as const;
  const path = originClass === "CANONICAL" ? `/${url.pathname.split("/").filter(Boolean).map((segment) => redactSegment(segment, secrets)).join("/")}`.slice(0, 256) : null;
  return {
    originClass,
    origin: originClass === "CANONICAL" ? url.origin : null,
    path,
    queryKeys: [...new Set([...url.searchParams.keys()].map((key) => redactSegment(key, secrets)))].sort().slice(0, 16),
    fragmentPresent: url.hash !== "",
    credentialsPresent: url.username !== "" || url.password !== "",
  };
}

function replyProjection(observation: LoginReplyObservation | null) {
  const count = (value: unknown) => Number.isSafeInteger(value) && (value as number) >= 0 ? Math.min(value as number, 1_000_000) : null;
  const counts = (value: LoginReplyCounts | undefined) => value && typeof value === "object" ? {
    requests: count(value.requests), finished: count(value.finished), failed: count(value.failed), pending: count(value.pending),
    statusClass: ["NONE", "1XX", "2XX", "3XX", "4XX", "5XX"].includes(value.statusClass) ? value.statusClass : "OTHER",
  } : null;
  try {
    if (!observation || typeof observation !== "object") return null;
    return { login: counts(observation.login), other: counts(observation.other), navigations: count(observation.navigations) };
  } catch { return null; }
}

function resultPageStateProjection(result: unknown) {
  try {
    const state = (result as { pageState?: any } | null)?.pageState;
    if (!state || typeof state !== "object") return null;
    const enumOf = (value: unknown) => typeof value === "string" && /^[A-Z_]{1,40}$/u.test(value) ? value : "OTHER";
    const blockers = Array.isArray(state.blockers) ? state.blockers : [];
    return {
      pageKind: enumOf(state.page?.kind),
      blockerCodes: [...new Set(blockers.map((blocker: any) => BLOCKER_CODES.includes(blocker?.code) ? blocker.code : "OTHER"))].sort(),
      surfaceRoles: Array.isArray(state.surfaces) ? [...new Set(state.surfaces.map((surface: any) => enumOf(surface?.role)))].sort() : [],
      verificationLikeControl: Array.isArray(state.controls) && state.controls.some((control: any) => control?.semanticRole === "EMAIL_VERIFICATION_CODE"),
    };
  } catch { return null; }
}

/** Root3470: the recorder's discovery diagnostics only when the closed shared validator accepts them; never raw values. */
function discoveryProjection(recorder: BrowserStopRecorder) {
  try {
    const value = recorder.discovery;
    if (value === null || value === undefined) return { discoveryAdmission: null, discoveryAdmissionStatus: "NOT_RECORDED" };
    // Validate and keep the exact plain JSON that would be written (no getter or toJSON can differ from what was checked).
    const plain: unknown = JSON.parse(JSON.stringify(value));
    return validateIdentityDiscoveryDiagnostics(plain) ? { discoveryAdmission: plain, discoveryAdmissionStatus: "RECORDED" } : { discoveryAdmission: null, discoveryAdmissionStatus: "INVALID_DROPPED" };
  } catch { return { discoveryAdmission: null, discoveryAdmissionStatus: "INVALID_DROPPED" }; }
}

/** Root3498 M2: the observer's value-free block only when its closed validator accepts the exact JSON that would be written. */
function resourceProjection(resources: BrowserResourceObserver | null, readiness: PageReadiness) {
  if (!resources) return { resourceObservation: null, resourceObservationStatus: "NOT_ATTACHED" };
  try {
    const plain: unknown = JSON.parse(JSON.stringify(resources.observation(readiness)));
    return validateBrowserResourceObservation(plain) ? { resourceObservation: plain, resourceObservationStatus: "RECORDED" } : { resourceObservation: null, resourceObservationStatus: "INVALID_DROPPED" };
  } catch { return { resourceObservation: null, resourceObservationStatus: "INVALID_DROPPED" }; }
}

type RawPageRead ={ href: string; title: string; messages: string[]; terms: Array<{ matched: boolean; visible: boolean }>; pathTerm: boolean };

/** One read of the current document. Self-contained (serialized into the page). Returns raw strings to Node only. */
function readStoppedPage(input: { selectors: readonly string[]; pattern: { source: string; flags: string }; messageSelector: string }): RawPageRead {
  const visible = (node: Element) => {
    const element = node as HTMLElement;
    const style = getComputedStyle(element);
    return !element.hidden && element.getAttribute("aria-hidden") !== "true" && style.display !== "none" && style.visibility !== "hidden" && style.opacity !== "0" && element.getClientRects().length > 0;
  };
  const terms = input.selectors.map((selector) => ({
    matched: document.querySelector(selector) !== null,
    visible: Array.from(document.querySelectorAll(selector)).slice(0, 32).some(visible),
  }));
  const messages: string[] = [];
  for (const node of Array.from(document.querySelectorAll(input.messageSelector)).slice(0, 200)) {
    if (messages.length >= 24) break;
    if (!visible(node) || node.querySelector("input, textarea, select, [contenteditable]")) continue;
    const text = ((node as HTMLElement).innerText || "").replace(/\s+/gu, " ").trim();
    if (text) messages.push(text.slice(0, 600));
  }
  return { href: location.href, title: String(document.title || "").slice(0, 600), messages, terms, pathTerm: new RegExp(input.pattern.source, input.pattern.flags).test(location.pathname) };
}

async function bounded<T>(promise: Promise<T>, deadlineAt: number): Promise<T> {
  promise.catch(() => undefined);   // a step that loses the race may still settle later; never unhandled
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([promise, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("EVIDENCE_DEADLINE")), Math.max(0, deadlineAt - Date.now())); })]);
  } finally { if (timer) clearTimeout(timer); }
}

const isDeadline = (error: unknown) => error instanceof Error && error.message === "EVIDENCE_DEADLINE";
const pageClosed = (page: Page | null) => { try { return !page || typeof page.isClosed !== "function" ? null : page.isClosed(); } catch { return null; } };

export function browserStopBundleName(conveyorAttemptId: string) {
  return `browser-stop-${/^[A-Za-z0-9_-]{1,80}$/u.test(conveyorAttemptId) ? conveyorAttemptId : createHash("sha256").update(conveyorAttemptId).digest("hex").slice(0, 32)}`;
}

/** The captcha-resource-diagnostic layout: temp 0700 dir, O_EXCL|O_NOFOLLOW 0600 files, one rename. First bundle wins. */
export function writeBrowserStopBundle(artifactsDir: string, name: string, files: ReadonlyArray<readonly [string, Buffer | string]>): "WRITTEN" | "ALREADY_PRESENT" {
  const configuredRoot = resolve(artifactsDir);
  const rootStat = lstatSync(configuredRoot);
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) throw new Error("ARTIFACT_ROOT_INVALID");
  const root = realpathSync(configuredRoot);
  const target = join(root, name);
  const present = () => { try { lstatSync(target); return true; } catch { return false; } };
  if (present()) return "ALREADY_PRESENT";
  const temporary = mkdtempSync(join(root, ".browser-stop-"));
  try {
    chmodSync(temporary, 0o700);
    for (const [file, body] of files) {
      const descriptor = openSync(join(temporary, file), constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
      try { writeFileSync(descriptor, body); } finally { closeSync(descriptor); }
    }
    if (present()) return "ALREADY_PRESENT";
    try { renameSync(temporary, target); }
    catch (error) { if (present()) return "ALREADY_PRESENT"; throw error; }
    return "WRITTEN";
  } finally {
    for (const [file] of files) { try { unlinkSync(join(temporary, file)); } catch { /* moved or never written */ } }
    try { rmdirSync(temporary); } catch { /* moved */ }
  }
}

export type BrowserStopEvidenceOutcome = Readonly<{ status: "WRITTEN" | "ALREADY_PRESENT" | "FAILED"; ref: string | null; screenshot: string; page: string }>;

/** Never throws, never changes the result; bounded by min(MAX_MS, operation deadline - RESERVE_MS). */
export async function captureBrowserStopEvidence(page: Page | null, scope: BrowserStopEvidenceScope, recorder: BrowserStopRecorder, stop: BrowserStopTrigger,
  log: (line: string) => void = (line) => console.info(line), resources: BrowserResourceObserver | null = null): Promise<BrowserStopEvidenceOutcome> {
  const startedAt = Date.now();
  let pageStatus = "UNAVAILABLE"; let screenshotStatus = "NOT_ATTEMPTED";
  let readiness: PageReadiness = pageReadinessFrom("NOT_ATTEMPTED", null);
  let resourceBlock: ReturnType<typeof resourceProjection> | null = null;
  try {
    let operationDeadline = Number.NaN;
    try { operationDeadline = scope.deadlineAt(); } catch { /* treated as no time */ }
    const budgetEnd = Math.min(startedAt + BROWSER_STOP_EVIDENCE_MAX_MS, Number.isFinite(operationDeadline) ? operationDeadline - BROWSER_STOP_EVIDENCE_RESERVE_MS : startedAt);
    const closed = pageClosed(page);
    const maskable = scope.secrets.filter((secret) => secret.length >= MIN_MASKABLE_SECRET);
    const shortSecret = scope.secrets.some((secret) => secret.length < MIN_MASKABLE_SECRET);
    let read: RawPageRead | null = null;
    let image: Buffer | null = null;
    if (closed === null) { pageStatus = "UNAVAILABLE"; screenshotStatus = "PAGE_UNAVAILABLE"; }
    else if (closed) { pageStatus = "PAGE_CLOSED"; screenshotStatus = "PAGE_CLOSED"; }
    else if (budgetEnd - Date.now() < 250) { pageStatus = "DEADLINE"; screenshotStatus = "DEADLINE"; }
    else {
      try {
        read = await bounded(page!.evaluate(readStoppedPage, { selectors: [...VERIFICATION_EVIDENCE_SELECTORS], pattern: VERIFICATION_EVIDENCE_PATH_PATTERN, messageSelector: MESSAGE_SELECTOR }), budgetEnd);
        pageStatus = read && typeof read.href === "string" && Array.isArray(read.terms) && read.terms.length === VERIFICATION_EVIDENCE_SELECTORS.length ? "READ" : "READ_INVALID";
        if (pageStatus !== "READ") read = null;
      } catch (error) { pageStatus = isDeadline(error) ? "DEADLINE" : pageClosed(page) ? "PAGE_CLOSED" : "READ_FAILED"; }
      // Root3498 M2: one short readiness read, only with an attached observer and only after a successful page read; it keeps
      // at least 200 ms of the budget for the screenshot.
      if (resources && pageStatus === "READ") {
        const readinessEnd = Math.min(budgetEnd - 200, Date.now() + 400);
        if (readinessEnd - Date.now() < 50) readiness = pageReadinessFrom("DEADLINE", null);
        else {
          try { readiness = pageReadinessFrom("READ", await bounded(page!.evaluate(readPageReadiness), readinessEnd)); }
          catch (error) { readiness = pageReadinessFrom(isDeadline(error) ? "DEADLINE" : pageClosed(page) ? "PAGE_CLOSED" : "READ_FAILED", null); }
        }
      }
      if (resources) resourceBlock = resourceProjection(resources, readiness);   // counts as of capture, before the screenshot
      const left = budgetEnd - Date.now();
      if (shortSecret) screenshotStatus = "PRIVACY_UNASSURED";
      else if (pageClosed(page)) screenshotStatus = "PAGE_CLOSED";
      else if (left < 150) screenshotStatus = "DEADLINE";
      else {
        try {
          // Any mask that cannot be resolved fails the screenshot as a whole (no unmasked image is ever kept).
          const masks = [page!.locator(MASK_SELECTOR), page!.locator(FRAME_SELECTOR), ...maskable.map((secret) => page!.getByText(secret)),
            ...SENSITIVE_TEXT_PATTERNS.map((pattern) => page!.getByText(new RegExp(pattern.source, pattern.flags)))];
          // Default animations ("allow"): no fast-forward, so the page's own animation/transition handlers are not fired.
          const shot = await bounded(page!.screenshot({ type: "png", fullPage: false, caret: "initial", scale: "css", mask: masks,
            maskColor: BROWSER_STOP_EVIDENCE_MASK_COLOR, timeout: Math.max(1, left - 50) }), budgetEnd);
          if (!Buffer.isBuffer(shot) || shot.length < 8) screenshotStatus = "FAILED";
          else if (shot.length > BROWSER_STOP_EVIDENCE_MAX_SCREENSHOT_BYTES) screenshotStatus = "TOO_LARGE";
          else { image = shot; screenshotStatus = "CAPTURED"; }
        } catch (error) { screenshotStatus = isDeadline(error) ? "DEADLINE" : pageClosed(page) ? "PAGE_CLOSED" : "FAILED"; }
      }
    }
    const textKept = read !== null && !shortSecret;
    const messages = textKept ? [...new Set(read!.messages.map((message) => redactVisibleText(message, maskable, MAX_MESSAGE_CHARS)).filter(Boolean))].slice(0, MAX_MESSAGES) : [];
    const manifest = {
      schemaVersion: BROWSER_STOP_EVIDENCE_SCHEMA,
      capturedAt: new Date().toISOString(),
      release: scope.release,
      subject: { runId: scope.runId, conveyorAttemptId: scope.conveyorAttemptId, workRef: scope.workRef, workKind: scope.workKind,
        claimGeneration: scope.claimGeneration, contextGeneration: scope.contextGeneration, mutationIntentRef: stop.mutationIntentRef },
      stop: { trigger: stop.trigger, resultKind: stop.resultKind, outcome: stop.outcome, diagnosticRef: stop.diagnosticRef,
        exceptionCategory: stop.exceptionCategory, stage: (() => { try { const stage = recorder.stage(); return typeof stage === "string" && /^[a-z_]{1,40}$/u.test(stage) ? stage : "unknown"; } catch { return "unknown"; } })() },
      decision: recorder.decision,
      decisionNote: "The aggregate stop and its recorded inputs are product observations. They do not prove CAPTCHA, OTP, MFA or any other external requirement, nor authentication.",
      resultPageState: resultPageStateProjection(stop.result),
      ...discoveryProjection(recorder),
      atCapture: {
        note: "A separate read after the stop decision; the page may have changed since the decision read.",
        page: pageStatus,
        address: read ? sanitizeBrowserAddress(read.href, scope.canonicalOrigin, scope.secrets) : null,
        title: textKept ? redactVisibleText(read!.title, maskable, MAX_TITLE_CHARS) : null,
        visibleMessages: messages,
        textWithheld: read !== null && shortSecret ? "SHORT_KNOWN_CREDENTIAL" : null,
        verificationTerms: read ? {
          ...Object.fromEntries(VERIFICATION_TERM_NAMES.map((name, index) => [name, { matched: read!.terms[index]!.matched === true, visibleMatch: read!.terms[index]!.visible === true }])),
          pathMatches: read.pathTerm === true,
        } : null,
      },
      requests: { loginReply: (() => { try { return replyProjection(recorder.reply()); } catch { return null; } })(),
        note: "Existing passive login-reply watch counts only; no request was made for this evidence." },
      screenshot: image
        ? { status: screenshotStatus, file: "screenshot.png", bytes: image.length, sha256: createHash("sha256").update(image).digest("hex"), viewportOnly: true,
          masked: ["form controls (input, textarea, select, contenteditable)", "embedded frames and objects (whole)", "elements containing a known credential value",
            "elements whose text matches the redaction patterns (e-mail, URL, labelled value, opaque/mixed token, digit run)"], maskColor: BROWSER_STOP_EVIDENCE_MASK_COLOR }
        : { status: screenshotStatus, file: null },
      bounds: { maxMs: BROWSER_STOP_EVIDENCE_MAX_MS, reserveMs: BROWSER_STOP_EVIDENCE_RESERVE_MS, elapsedMs: Date.now() - startedAt },
      // Root3498 M2: passive subresource outcomes and readiness at capture (closed, value-free; see browser-resource-observation.ts).
      ...(resourceBlock ?? resourceProjection(resources, readiness)),
    };
    let serialized = `${JSON.stringify(manifest, null, 2)}\n`;
    if (Buffer.byteLength(serialized) > MAX_MANIFEST_BYTES && manifest.resourceObservation !== null) {
      // The optional block never costs the bundle: drop it and say so.
      serialized = `${JSON.stringify({ ...manifest, resourceObservation: null, resourceObservationStatus: "DROPPED_SIZE" }, null, 2)}\n`;
    }
    if (Buffer.byteLength(serialized) > MAX_MANIFEST_BYTES) throw new Error("MANIFEST_TOO_LARGE");
    const name = browserStopBundleName(scope.conveyorAttemptId);
    const status = writeBrowserStopBundle(scope.artifactsDir, name, image ? [["screenshot.png", image], ["manifest.json", serialized]] : [["manifest.json", serialized]]);
    try {
      log(JSON.stringify({ event: "browser_stop_evidence", status, ref: `${name}/manifest.json`, runId: scope.runId, conveyorAttemptId: scope.conveyorAttemptId,
        trigger: stop.trigger, page: pageStatus, screenshot: screenshotStatus }));
    } catch { /* logging is best effort */ }
    return Object.freeze({ status, ref: `${name}/manifest.json`, screenshot: screenshotStatus, page: pageStatus });
  } catch {
    return Object.freeze({ status: "FAILED", ref: null, screenshot: screenshotStatus, page: pageStatus });
  }
}

/**
 * Wraps a withPage callback. The callback's own result is returned unchanged, and its own error is rethrown unchanged,
 * after a bounded best-effort capture on a stop. Without a scope (no artifacts root) the callback is returned as is.
 */
export function withBrowserStopEvidence<C, X, R>(scope: BrowserStopEvidenceScope | null, recorder: BrowserStopRecorder,
  run: (page: Page, context: C, controls: X) => Promise<R>): (page: Page, context: C, controls: X) => Promise<R> {
  if (!scope) return run;
  return async (page, context, controls) => {
    // Root3498 M2: passive listeners for the callback's duration (attach never throws; listeners swallow their own errors).
    let resources: BrowserResourceObserver | null = null;
    try { resources = attachBrowserResourceObserver(page, scope.canonicalOrigin); } catch { resources = null; }
    try {
      let result: R;
      try { result = await run(page, context, controls); }
      catch (error) {
        await captureBrowserStopEvidence(page, scope, recorder, browserStopTriggerForError(error), undefined, resources).catch(() => undefined);
        throw error;
      }
      let stop: BrowserStopTrigger | null = null;
      try { stop = browserStopTrigger(result); } catch { stop = null; }
      if (stop) await captureBrowserStopEvidence(page, scope, recorder, stop, undefined, resources).catch(() => undefined);
      return result;
    } finally {
      try { resources?.detach(); } catch { /* best effort */ }
    }
  };
}
