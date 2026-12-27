import { type TokenCaptchaKind, type LegacyTokenCaptchaSolveInput, type ImageToTextCaptchaSolveInput, type ImageGridClickSolveInput, type RecaptchaClickSolveInput, type VisualClickCoordinatesSolveInput, type CaptchaConfig, type LegacyCaptchaSolveResult, type ImageGridClickSolveResult, type RecaptchaClickSolveResult, type VisualClickCoordinatesSolveResult, reportCaptchaProviderOutcome, type CaptchaVisualRejectionEvidence } from "../captcha-client";
import type { Page, CDPSession, ElementHandle, Request, WebSocket as PlaywrightWebSocket, Response, Frame } from "playwright";
import type { CaptchaApplicationDiagnostic, CaptchaProvider, CaptchaChallengeArtifact } from "@veriflow/shared";
import { discoverCaptchaChallenge, injectCaptchaToken } from "../scenarios/playwright-steps";
import { persistCaptchaAttemptEvidence } from "../captcha-attempt-evidence";
import { createHash, randomBytes } from "node:crypto";

export type FulfillmentCaptchaContractStatus = "SUPPORTED" | "CONTRACT_INVALID" | "CONTRACT_AMBIGUOUS" | "CONTRACT_INCOMPLETE";

export type FulfillmentCaptchaContractReason = import("@veriflow/shared").CaptchaContractReason;

export type FulfillmentCaptchaKind = TokenCaptchaKind | "image_to_text" | "image_grid_click" | "recaptcha_click" | "visual_click_coordinates";

export const IMAGE_CAPTCHA_TOPOLOGY_REASONS = [
  "IMAGE_WITHOUT_ANSWER",
  "ANSWER_WITHOUT_IMAGE",
  "IMAGE_ANSWER_RELATION_UNPROVEN",
  "VISIBLE_GENERIC_MARKER",
] as const;

export type CaptchaHydrationSessionCookiePolicy = Readonly<{
  kind: "fresh-registration";
  emptyContextProven: true;
}>;


export const CAPTCHA_HYDRATION_WAIT_MS = 2_000;

export const REVEALED_CAPTCHA_HYDRATION_WAIT_MS = 8_000;

export const CAPTCHA_ARTIFACT_RECHECK_WAIT_MS = 2_000;

export const CAPTCHA_DEFERRED_RENDER_CALLBACK_LIMIT = 16;

export const CAPTCHA_DEFERRED_RENDER_DELAY_MAX_MS = 2_000;

// A detached or slow provider iframe must never hold the fulfillment callback
// until the outer scenario deadline.  The DOM snapshot remains authoritative;
// tracked request evidence is best-effort and can be used when it arrives.
// A topology scan can legitimately traverse dozens of locators on a remote
// browser. Keep it finite, but leave enough room for a slow valid challenge.
export const CAPTCHA_OBSERVATION_TIMEOUT_MS = 10_000;

// Every pre-provider CAPTCHA path must retain enough lease time to durably
// record its terminal reveal outcome. Without this margin, an otherwise safe
// no-artifact result can expire its claim before the API settlement arrives.
export const CAPTCHA_PRE_DISPATCH_SETTLEMENT_RESERVE_MS = 16_000;

// A third-party page can leave a nested Playwright read unresolved. Before a
// provider is authorized, cap the whole capture phase so such a read cannot
// consume the lease reserved above and turn a no-dispatch result ambiguous.
export const CAPTCHA_PRE_DISPATCH_CAPTURE_TIMEOUT_MS = 45_000;


export class CaptchaObservationTimeoutError extends Error {
  override readonly name = "CaptchaObservationTimeoutError";
}


export class CaptchaLeaseDeadlineError extends Error {
  override readonly name = "CaptchaLeaseDeadlineError";
}


export const timedOutCaptchaPages = new WeakSet<Page>();

export const captchaHydrationWaits = new WeakMap<Page, Set<boolean>>();

export const captchaHydrationResetInstalled = new WeakSet<Page>();

export const GENERIC_CAPTCHA_MARKER_SELECTOR = "[class*='captcha' i], [id*='captcha' i], [data-captcha], [aria-label*='captcha' i]";

export type TrackedRecaptchaChallenge = Readonly<{
  kind: "recaptcha_v2" | "recaptcha_v2_enterprise";
  siteKey: string;
  isEnterprise?: boolean;
  isInvisible?: boolean;
  recaptchaDataSValue?: string;
  apiDomain?: "google.com" | "recaptcha.net";
}>;

export const trackedRecaptchaPending = new WeakMap<Page, Promise<void>[]>();

export const trackedRecaptchaPages = new WeakSet<Page>();

export const recaptchaTaskDefinitions = new WeakMap<Page, Readonly<{ value: `/m/${string}` | null; ambiguous: boolean }>>();

export const recaptchaCdpSessions = new WeakMap<Page, CDPSession>();


export function extractUniqueRecaptchaTaskDefinition(body: string): `/m/${string}` | null {
  if (body.length > 1_000_000) return null;
  const normalized = body.replace(/\\\//gu, "/");
  const values = [...new Set(normalized.match(/\/m\/[a-z0-9_]{2,96}/giu)?.map((value) => value.toLowerCase()) ?? [])];
  return values.length === 1 ? values[0] as `/m/${string}` : null;
}


export function recaptchaTaskDefinitionResponse(rawUrl: string) {
  try {
    const url = new URL(rawUrl);
    return url.protocol === "https:"
      && ["www.google.com", "www.recaptcha.net", "recaptcha.net"].includes(url.hostname.toLowerCase())
      && /^\/recaptcha\/(?:api2|enterprise)\/(?:reload|userverify)$/u.test(url.pathname.toLowerCase());
  } catch {
    return false;
  }
}

export type TrackedCaptchaListenerAccess = Readonly<{ apiRef: string; token: string }>;

export const boundedVisualListenerProofs = new WeakMap<Page, Map<string, Readonly<{ documentEpoch: string; signature: string }>>>();

export type BoundedVisualSurfaceProof = Readonly<{ surface: ElementHandle<Element>; mutationScope: ElementHandle<Element> }>;

export const boundedVisualRealmTainted = new WeakSet<Page>();

export const boundedVisualRealmTaintVersion = new WeakMap<Page, number>();

export const trackedCaptchaMainDocumentEpoch = new WeakMap<Page, string>();

export const trackedCaptchaPendingReadRequests = new WeakMap<Page, Set<Request>>();

export const trackedPageWebSockets = new WeakMap<Page, Set<PlaywrightWebSocket>>();

export type CaptchaPostSolveMutationGuard = Readonly<{
  attempted: () => boolean;
  diagnostic?: () => CaptchaApplicationDiagnostic["guard"];
  release: () => Promise<boolean>;
}>;

export type CaptchaCanonicalActionWindow = {
  kind: "READ_NAVIGATION" | "MUTATION";
  expectedUrl: string | null;
  expectedMethod: string | null;
  expectedBodyDigest: string | null;
  expectedBodyFormDigest: string | null;
  navigationRequired: boolean;
  allowFollowupReadNavigation: boolean;
  allowedRequests: WeakSet<Request>;
  primaryRequest: Request | null;
  primaryRequestState: "PENDING" | "FINISHED" | "FAILED" | null;
  primaryResponse: Response | null;
  primaryResponseStatus: number | null;
  primaryResponseStatusClass: "NONE" | "2XX" | "3XX" | "4XX" | "5XX" | "OTHER";
  followupNavigation: Request | null;
  followupReadRequests: number;
  pendingRequests: Set<Request>;
  lastActivityAt: number;
};

export const CAPTCHA_CANONICAL_MAX_FOLLOWUP_READ_REQUESTS = 256;

export type CaptchaCanonicalActionDispatchState = "NOT_DISPATCHED" | "AMBIGUOUS" | "CONFIRMED";

export type CaptchaCanonicalActionFailureCode = "DEADLINE_EXCEEDED" | "SETTLEMENT_TIMEOUT" | "REQUEST_MISSING" | "GUARD_REJECTED" | "ACTION_FAILED" | "ALREADY_ACTIVE";

export type CaptchaRevealEffect = "HTTP_MUTATION" | "NAVIGATION" | "POPUP" | "BEACON" | "WEBSOCKET" | "DEFERRED_JAVASCRIPT" | "FORM_SUBMIT" | "HYDRATION_FORM_INVALID" | "HYDRATION_SCOPE_INVALID" | "GUARD_INVALID";

export type CaptchaRequestMethodClass = "post" | "put" | "patch" | "delete" | "other";

export type CaptchaRequestResourceClass = "document" | "stylesheet" | "image" | "media" | "font" | "script" | "texttrack" | "xhr" | "fetch" | "eventsource" | "websocket" | "manifest" | "other";

export type CaptchaHydrationRequestRejectionReason =
  | "METHOD_NOT_POST"
  | "RESOURCE_NOT_XHR"
  | "NAVIGATION_REQUEST"
  | "BINDING_INVALID"
  | "BODY_MISSING"
  | "BODY_TOO_LARGE"
  | "URL_INVALID"
  | "CROSS_ORIGIN"
  | "MAIN_FRAME_MISMATCH"
  | "FORM_ACTION_COLLISION"
  | "FORBIDDEN_HEADER"
  | "X_REQUESTED_WITH_INVALID"
  | "CONTENT_TYPE_UNSUPPORTED"
  | "BODY_SHAPE_INVALID"
  | "SENSITIVE_FIELD"
  | "AUTHORITY_MISSING"
  | "FORM_NOT_EMPTY"
  | "ALREADY_DISPATCHED"
  | "SCOPE_MISSING";

export type CaptchaHydrationForbiddenHeaderKind = "standard" | "csrf" | "auth" | "cookie" | "custom";


export const CAPTCHA_HYDRATION_SAFE_HEADER_KEYS = new Set([
  "accept",
  "accept-language",
  "content-type",
  "origin",
  "referer",
  "user-agent",
  "x-requested-with",
]);

export const CAPTCHA_HYDRATION_FORBIDDEN_HEADER_KIND_ORDER = ["standard", "csrf", "auth", "cookie", "custom"] as const;

export const CAPTCHA_HYDRATION_STANDARD_FORBIDDEN_HEADER_KEYS = new Set([
  "accept-charset",
  "accept-encoding",
  "access-control-request-headers",
  "access-control-request-method",
  "connection",
  "content-length",
  "date",
  "dnt",
  "expect",
  "host",
  "keep-alive",
  "priority",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "via",
]);

export type TrackedFrameBinding = Readonly<{ formIndex: number; formCount: number; actionTarget: string }>;

export const opaqueCustomGridBindings = new WeakMap<Page, Readonly<{
  bindingHash: `sha256:${string}`;
  control: ElementHandle<Element>;
  pointerClick: boolean;
  markerIndex: number;
  formIndex: number;
  formCount: number;
}>>();


export function pageHasUntrackedCaptchaRealm(page: Page) {
  try {
    const frames = typeof page.frames === "function" ? page.frames() : [];
    const workers = typeof page.workers === "function" ? page.workers() : [];
    const context = typeof page.context === "function" ? page.context() : null;
    const serviceWorkers = context && typeof context.serviceWorkers === "function" ? context.serviceWorkers() : [];
    return frames.length > 1 || workers.length > 0 || serviceWorkers.length > 0;
  } catch {
    return true;
  }
}


export type TokenApplyContract = Readonly<{
  pageUrl: string;
  formCount: number;
  formIndex: number;
  actionTarget: string;
  responseFieldCount: 0 | 1;
}>;


export type ImageCaptchaBinding = Readonly<{ formIndex: number; imageIndex: number; answerIndex: number; answered: boolean }>;

export type RecaptchaClickProof = Readonly<{ pageUrl: string; responseHash: string }>;

export const recaptchaClickNavigationHandlers = new WeakMap<Page, (frame: Frame) => void>();

export type TokenChallenge = NonNullable<Awaited<ReturnType<typeof discoverCaptchaChallenge>>>;

export type TokenCaptchaProof = Readonly<{ pageUrl: string; kind: TokenCaptchaKind; challengeHash: string; responseHash: string }>;

export const tokenCaptchaProofResetInstalled = new WeakSet<Page>();


export async function persistExternalCaptchaMarkers(
  page: Page, artifactsDir: string | undefined, receipt: { provider: CaptchaProvider; taskId?: string },
  stage: "markers_before_verify" | "markers_after_solve", deadlineAt: number,
) {
  if (!artifactsDir || !receipt.taskId || deadlineAt <= Date.now()) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const markers = await Promise.race([page.evaluate(() => {
      const widget = document.querySelector("#captcha_window"), form = widget?.closest("form");
      if (!widget) return [];
      return Array.from(document.querySelectorAll("[class*='captcha' i], [id*='captcha' i]"))
        .filter((node) => !widget.contains(node)).slice(0, 16).map((node) => {
          const style = getComputedStyle(node), rect = node.getBoundingClientRect();
          return { tag: node.tagName, id: node.id, classes: Array.from(node.classList),
            relation: node.contains(widget) ? "ancestor" : "elsewhere", sameForm: !!form && node.closest("form") === form,
            visible: !(node as HTMLElement).hidden && node.getAttribute("aria-hidden") !== "true" && style.display !== "none"
              && style.visibility !== "hidden" && style.opacity !== "0" && node.getClientRects().length > 0,
            hasArea: rect.width > 0 && rect.height > 0, textPresent: !!node.textContent?.trim(), children: node.children.length,
            interactive: node.matches("input,textarea,select,button,a[href],[role],[tabindex],[onclick]")
              || !!node.querySelector("input,textarea,select,button,a[href],[role],[tabindex],[onclick],iframe,img,canvas") };
        });
    }), new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), Math.max(1, Math.min(500, deadlineAt - Date.now()))); })]);
    if (markers) await persistCaptchaAttemptEvidence(artifactsDir, { provider: receipt.provider, taskId: receipt.taskId }, { stage, markers }, deadlineAt);
  } catch { /* Private marker diagnostics cannot grant or revoke execution authority. */ }
  finally { if (timer) clearTimeout(timer); }
}


export function imageHash(value: Buffer) {
  return createHash("sha256").update(value).digest("hex");
}


export function answerHash(value: string) {
  return createHash("sha256").update(value, "utf8").digest("hex");
}


export function advancedCaptchaExecutionDeadline(
  claimAuthorityEnabled: boolean,
  authorityExpiresAt: unknown,
  claimDeadlineAt: number,
  now = Date.now(),
) {
  if (!claimAuthorityEnabled || !Number.isFinite(authorityExpiresAt)
    || Number(authorityExpiresAt) <= now || !Number.isFinite(claimDeadlineAt) || claimDeadlineAt <= now) return null;
  return Math.min(claimDeadlineAt, Number(authorityExpiresAt));
}


/** Local progress only: one terminal diagnostic is persisted with the settlement.
 * Never retain page text, coordinates, credentials, or raw exception messages. */
export function captchaApplicationProgress() {
  return {
    stage: "PREPARE" as CaptchaApplicationDiagnostic["stage"],
    selectedCount: 0,
    completedTileClicks: 0,
    verifyAttempted: false,
    verifyCompleted: false,
  };
}


export type Dependencies = Readonly<{
  discover: typeof discoverCaptchaChallenge;
  solve: (
    input: LegacyTokenCaptchaSolveInput | ImageToTextCaptchaSolveInput | ImageGridClickSolveInput | RecaptchaClickSolveInput | VisualClickCoordinatesSolveInput,
    config: CaptchaConfig,
  ) => Promise<LegacyCaptchaSolveResult | ImageGridClickSolveResult | RecaptchaClickSolveResult | VisualClickCoordinatesSolveResult>;
  apply: typeof injectCaptchaToken;
  report: typeof reportCaptchaProviderOutcome;
}>;


export function captchaArtifactHash(...parts: ReadonlyArray<string | Buffer>): `sha256:${string}` {
  const hash = createHash("sha256");
  for (const part of parts) hash.update(part).update("\0");
  return `sha256:${hash.digest("hex")}`;
}


export function validCaptchaRef(input: unknown): input is string {
  return typeof input === "string" && /^[A-Za-z0-9_-]{1,160}$/u.test(input);
}


export function validHydrationBindingNonce(input: unknown): input is string {
  return typeof input === "string" && /^nonce:[a-f0-9]{64}$/u.test(input);
}

export type CaptureVisualRejection = (capture: () => Promise<CaptchaVisualRejectionEvidence | undefined>) => Promise<void>;


export function sameCaptchaArtifact(left: CaptchaChallengeArtifact, right: CaptchaChallengeArtifact) {
  return left.artifactKind === right.artifactKind
    && left.bindingHash === right.bindingHash
    && left.snapshot.challengeHash === right.snapshot.challengeHash
    && left.snapshot.taskTextHash === right.snapshot.taskTextHash;
}


export type CaptchaLocator = ReturnType<Page["locator"]>;


export function isRevealHydrationNotSettledConflict(error: unknown) {
  const message = error instanceof Error ? `${error.name}:${error.message}` : String(error);
  return /CAPTCHA_REVEAL_HYDRATION_NOT_SETTLED/u.test(message);
}

export type RevealedCaptchaArtifact = Readonly<{
  artifact: CaptchaChallengeArtifact;
  bindingHash: `sha256:${string}`;
}>;


export function customGridTriggerBindingHash(pageUrl: string, binding: Readonly<Record<string, string | number>>) {
  return `sha256:${createHash("sha256").update(JSON.stringify({ pageUrl, ...binding })).digest("hex")}` as const;
}


export async function quarantineTaintedBoundedVisualPage(page: Page) {
  await page.close({ runBeforeUnload: false }).catch(() => undefined);
}


export const registrationStepGuards = new WeakSet<Page>();


export function captchaCanonicalBodyDigest(body: string | Buffer) {
  return `sha256:${createHash("sha256").update(body).digest("hex")}`;
}


export type CaptchaHydrationFormScope = Readonly<{ actionTarget: string; formIndex: number; formCount: number }>;


export type CaptchaHydrationFormState = "BOUND_EMPTY" | "SCOPE_INVALID" | "FORM_FILLED";


export type BoundedCaptchaFormInvariant = Readonly<{
  form: ElementHandle<Element>;
  controls: ReadonlyArray<ElementHandle<Element>>;
  signature: string;
}>;


export const BOUNDED_VISUAL_CAPTCHA_SELECTOR = [
  "[data-captcha-surface]",
  "canvas[class*='captcha' i]",
  "canvas[id*='captcha' i]",
  "img[class*='captcha' i]",
  "img[id*='captcha' i]",
  "[class*='captcha' i][role='img']",
  "[id*='captcha' i][role='img']",
].join(",");


export const BOUNDED_VISUAL_CAPTCHA_WIDGET_SELECTOR = "[data-captcha-widget],[data-captcha],[class*='captcha' i],[id*='captcha' i]";

export const BOUNDED_VISUAL_CAPTCHA_INSTRUCTION_SELECTOR = "[data-captcha-instruction],p,legend,h1,h2,h3,h4,h5,h6,[role='heading']";

export const VISUAL_REFERENCE_CAPTCHA_INSTRUCTION = /^(?:please\s+)?(?:click|select|choose|tap|pick|mark)\s+(?:all\s+)?(?:the\s+)?(?:matching|corresponding|same)\s+(?:object|objects|image|images|picture|pictures|option|options|item|items)[.!:\s]*$/iu;

export const TARGETLESS_VISUAL_REFERENCE_CAPTCHA_INSTRUCTION = /^(?:please\s+)?(?:click|select|choose|tap|pick|mark)\s+all\s+(?:the\s+)?(?:object|objects|image|images|picture|pictures|option|options|item|items)\s+(?:with|containing|showing|depicting)[.!:\s]*$/iu;

export const CANONICAL_VISUAL_REFERENCE_CAPTCHA_INSTRUCTION = "Click the option or options that match the visual reference shown in the CAPTCHA.";


export type BoundedVisualApplyHandles = Readonly<{
  surface: ElementHandle<Element>;
  mutationScope: ElementHandle<Element>;
  instruction: ElementHandle<Element>;
  verify: ElementHandle<Element> | null;
  targets: ElementHandle<Element>[];
  targetOwners: Array<ElementHandle<Element> | null>;
}>;


export function pngDimensions(image: Buffer) {
  const signature = "89504e470d0a1a0a";
  if (image.length < 24 || image.subarray(0, 8).toString("hex") !== signature) return null;
  const width = image.readUInt32BE(16);
  const height = image.readUInt32BE(20);
  return width >= 1 && height >= 1 && width <= 8_192 && height <= 8_192 ? { width, height } : null;
}


export function captchaHydrationRequestDigest(request: Request, bindingHash: string) {
  const body = request.postDataBuffer() ?? Buffer.alloc(0);
  return `sha256:${createHash("sha256").update(randomBytes(32)).update(request.method()).update("\0").update(request.url()).update("\0").update(request.resourceType()).update("\0").update(bindingHash).update("\0").update(body).digest("hex")}`;
}


export function clusteredAxis(values: number[], tolerance: number) {
  const centers: number[] = [];
  for (const value of [...values].sort((left, right) => left - right)) {
    const cluster = centers.findIndex((center) => Math.abs(center - value) <= tolerance);
    if (cluster < 0) centers.push(value);
    else centers[cluster] = (centers[cluster]! + value) / 2;
  }
  return { centers, assignments: values.map((value) => centers.findIndex((center) => Math.abs(center - value) <= tolerance)) };
}


export type CaptchaFormSubmitGuardState = {
  form: HTMLFormElement;
  state: { attempted: boolean; submit: typeof HTMLFormElement.prototype.submit; requestSubmit: typeof HTMLFormElement.prototype.requestSubmit };
  prevent: (event: Event) => void;
};


export function isOfficialRecaptchaHost(url: URL) {
  return url.protocol === "https:"
    && ["www.google.com", "www.recaptcha.net", "recaptcha.net"].includes(url.hostname.toLowerCase());
}


export function safeTaskId(input: unknown) {
  const value = typeof input === "number" && Number.isSafeInteger(input) ? String(input) : typeof input === "string" ? input : "";
  return value.replace(/[^A-Za-z0-9_.-]/gu, "").slice(0, 128) || undefined;
}


export function safeCost(input: unknown) {
  const value = Number(input);
  return Number.isFinite(value) && value >= 0 && value <= 100 ? Number(value.toFixed(6)) : undefined;
}
