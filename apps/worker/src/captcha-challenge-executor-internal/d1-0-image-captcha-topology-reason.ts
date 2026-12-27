import type { Page, ElementHandle, Frame, Request } from "playwright";
import { type CaptchaApplicationDiagnostic, type CaptchaProvider, type CaptchaChallengeArtifact, type CaptchaBoundedVisualRejectionDetails, hasCompleteCaptchaInstructionTarget } from "@veriflow/shared";
import { createHash } from "node:crypto";
import { inflateSync } from "node:zlib";
import { IMAGE_CAPTCHA_TOPOLOGY_REASONS, timedOutCaptchaPages, CaptchaObservationTimeoutError, CaptchaLeaseDeadlineError, CAPTCHA_OBSERVATION_TIMEOUT_MS, recaptchaCdpSessions, recaptchaTaskDefinitionResponse, extractUniqueRecaptchaTaskDefinition, recaptchaTaskDefinitions, CAPTCHA_HYDRATION_SAFE_HEADER_KEYS, CAPTCHA_HYDRATION_STANDARD_FORBIDDEN_HEADER_KEYS, CAPTCHA_HYDRATION_FORBIDDEN_HEADER_KIND_ORDER, boundedVisualRealmTainted, boundedVisualRealmTaintVersion, captchaHydrationWaits, captchaHydrationResetInstalled, CAPTCHA_PRE_DISPATCH_SETTLEMENT_RESERVE_MS, CAPTCHA_PRE_DISPATCH_CAPTURE_TIMEOUT_MS, captchaArtifactHash, pageHasUntrackedCaptchaRealm, captchaCanonicalBodyDigest, trackedRecaptchaPages, trackedCaptchaPendingReadRequests, BOUNDED_VISUAL_CAPTCHA_INSTRUCTION_SELECTOR, BOUNDED_VISUAL_CAPTCHA_WIDGET_SELECTOR, VISUAL_REFERENCE_CAPTCHA_INSTRUCTION, TARGETLESS_VISUAL_REFERENCE_CAPTCHA_INSTRUCTION, CANONICAL_VISUAL_REFERENCE_CAPTCHA_INSTRUCTION, pngDimensions, clusteredAxis, isOfficialRecaptchaHost } from "./d0-0-fulfillment-captcha-contract-status";
import type { FulfillmentCaptchaContractStatus, FulfillmentCaptchaContractReason, FulfillmentCaptchaKind, TrackedRecaptchaChallenge, TrackedCaptchaListenerAccess, BoundedVisualSurfaceProof, BoundedCaptchaFormInvariant, CaptchaPostSolveMutationGuard, CaptchaCanonicalActionWindow, CaptchaCanonicalActionDispatchState, CaptchaCanonicalActionFailureCode, CaptchaRequestMethodClass, CaptchaRequestResourceClass, CaptchaHydrationForbiddenHeaderKind, CaptchaHydrationRequestRejectionReason, CaptchaHydrationSessionCookiePolicy, CaptchaRevealEffect, TrackedFrameBinding, TokenApplyContract, ImageCaptchaBinding, RecaptchaClickProof, TokenCaptchaProof, TokenChallenge, CaptchaLocator, CaptchaHydrationFormScope } from "./d0-0-fulfillment-captcha-contract-status";

export type ImageCaptchaTopologyReason = typeof IMAGE_CAPTCHA_TOPOLOGY_REASONS[number];

export type FulfillmentCaptchaContractInspection = Readonly<{
  status: FulfillmentCaptchaContractStatus;
  reason: FulfillmentCaptchaContractReason;
  blocking: boolean;
  kind?: FulfillmentCaptchaKind;
  bindingHash?: `sha256:${string}`;
}>;


export async function boundedCaptchaObservation<T>(page: Page, operation: () => Promise<T>, timeoutMs = CAPTCHA_OBSERVATION_TIMEOUT_MS): Promise<T> {
  if (timedOutCaptchaPages.has(page)) throw new CaptchaObservationTimeoutError();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      operation(),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          timedOutCaptchaPages.add(page);
          // Playwright evaluate/locator operations are not cancellable. Close
          // the tainted page asynchronously so the timed-out operation cannot
          // outlive this fail-closed result or overlap later page mutations.
          void page.close({ runBeforeUnload: false }).catch(() => undefined);
          reject(new CaptchaObservationTimeoutError());
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}


export function remainingCaptchaObservationMs(page: Page, deadlineAt: number) {
  const remaining = Math.floor(deadlineAt - Date.now());
  if (remaining <= 0) {
    timedOutCaptchaPages.add(page);
    void page.close({ runBeforeUnload: false }).catch(() => undefined);
    throw new CaptchaLeaseDeadlineError();
  }
  return Math.min(CAPTCHA_OBSERVATION_TIMEOUT_MS, remaining);
}

export type TrackedRecaptchaContract = Readonly<{
  challenge: TrackedRecaptchaChallenge;
  pageUrl: string;
  formIndex: number;
  formCount: number;
  actionTarget: string;
}>;


export async function trackRecaptchaTaskDefinitionsWithCdp(page: Page) {
  if (recaptchaCdpSessions.has(page) || typeof page.context !== "function") return;
  const context = page.context();
  if (typeof context.newCDPSession !== "function") return;
  const session = await context.newCDPSession(page).catch(() => null);
  if (!session) return;
  recaptchaCdpSessions.set(page, session);
  await session.send("Network.enable", { maxResourceBufferSize: 1_000_000, maxTotalBufferSize: 2_000_000 }).catch(() => undefined);
  session.on("Network.responseReceived", (event) => {
    if ((event.type !== "XHR" && event.type !== "Fetch") || event.response.status < 200 || event.response.status >= 300
      || !recaptchaTaskDefinitionResponse(event.response.url)) return;
    void session.send("Network.getResponseBody", { requestId: event.requestId }).then((response) => {
      const definition = extractUniqueRecaptchaTaskDefinition(response.body);
      if (!definition && !/\/m\/[a-z0-9_]{2,96}/iu.test(response.body.replace(/\\\//gu, "/"))) return;
      const previous = recaptchaTaskDefinitions.get(page);
      if (!definition || previous?.ambiguous || previous?.value && previous.value !== definition) {
        recaptchaTaskDefinitions.set(page, Object.freeze({ value: null, ambiguous: true }));
        return;
      }
      recaptchaTaskDefinitions.set(page, Object.freeze({ value: definition, ambiguous: false }));
    }).catch(() => undefined);
  });
}


export function currentRecaptchaTaskDefinition(page: Page) {
  const observed = recaptchaTaskDefinitions.get(page);
  return observed && !observed.ambiguous ? observed.value ?? undefined : undefined;
}

export const trackedCaptchaClickListenerKeys = new WeakMap<Page, TrackedCaptchaListenerAccess>();

export const boundedVisualSurfaceProofs = new WeakMap<Page, Map<string, BoundedVisualSurfaceProof>>();

export const captchaHydrationFormProofs = new WeakMap<Page, Readonly<{
  invariant: BoundedCaptchaFormInvariant;
  surface: ElementHandle<Element>;
}>>();

export const captchaPostSolveMutationGuards = new WeakMap<Page, Set<CaptchaPostSolveMutationGuard>>();

export const captchaCanonicalActionWindows = new WeakMap<Page, CaptchaCanonicalActionWindow>();

export type CaptchaCanonicalActionReceipt = Readonly<{
  dispatchState: CaptchaCanonicalActionDispatchState;
  responseStatus: number | null;
  responseStatusClass: CaptchaCanonicalActionWindow["primaryResponseStatusClass"];
  responseSignal: string | null;
}>;

export class CaptchaCanonicalActionError extends Error {
  readonly name = "CaptchaCanonicalActionError";
  constructor(
    readonly code: CaptchaCanonicalActionFailureCode,
    readonly dispatchState: CaptchaCanonicalActionDispatchState,
    readonly responseStatusClass: CaptchaCanonicalActionWindow["primaryResponseStatusClass"],
    readonly guard: CaptchaApplicationDiagnostic["guard"],
    cause?: unknown,
  ) {
    super(code === "GUARD_REJECTED" ? "CAPTCHA_POST_SOLVE_MUTATION_GUARD_REJECTED" : `CAPTCHA_CANONICAL_ACTION_${code}`);
    if (cause !== undefined) (this as Error & { cause?: unknown }).cause = cause;
  }
}

export type CaptchaHydrationRequestDiagnosticSuffix = `hr_${CaptchaRequestMethodClass}_${"same" | "cross"}_${CaptchaRequestResourceClass}_${"none" | "small" | "medium" | "large"}_${string}`;

export type CaptchaHydrationRequestProjection = Readonly<{
  schemaVersion: "captcha-hydration-request/v1";
  method: CaptchaRequestMethodClass;
  resource: CaptchaRequestResourceClass;
  navigation: boolean;
  origin: "same" | "cross" | "invalid";
  frame: "main" | "other" | "unknown";
  bodySize: "none" | "small" | "medium" | "large";
  contentType: "form" | "json" | "plain" | "unsupported";
  headerClass: "safe" | "forbidden";
  headerCount: number;
  /** Present only for blocked header shapes. It deliberately records neither
   * header names nor values. */
  forbiddenHeaderKinds?: readonly CaptchaHydrationForbiddenHeaderKind[];
  /** Secret-free marker for an exact browser-managed session Cookie admitted
   * under the fresh-registration context proof. */
  sessionCookie?: "fresh-registration";
  queryKeyCount: number;
  bodyKeyCount: number;
  fieldClass: "captcha" | "credential-like" | "unknown";
  targetHash: string;
  binding: "valid" | "invalid";
  formAction: "same" | "different" | "unknown";
  rejection: CaptchaHydrationRequestRejectionReason | null;
}>;

export type CaptchaHydrationRequestShapeInput = Readonly<{
  method: string;
  resourceType: string;
  navigation: boolean;
  frame: "main" | "other" | "unknown";
  pageOrigin: string | null;
  requestUrl: string | null;
  requestOrigin: string | null;
  requestPath: string | null;
  queryKeys: ReadonlyArray<string>;
  body: Buffer | null;
  headers: Readonly<Record<string, string>>;
  bindingHash?: string;
  formActionTarget?: string | null;
  sessionCookiePolicy?: CaptchaHydrationSessionCookiePolicy;
}>;


export function forbiddenCaptchaHydrationHeaderKinds(
  headerKeys: readonly string[],
  sessionCookiePolicy?: CaptchaHydrationSessionCookiePolicy,
): readonly CaptchaHydrationForbiddenHeaderKind[] {
  const kinds = new Set<CaptchaHydrationForbiddenHeaderKind>();
  for (const key of headerKeys) {
    if (CAPTCHA_HYDRATION_SAFE_HEADER_KEYS.has(key) || key.startsWith("sec-")) continue;
    if (key === "authorization" || key === "proxy-authorization") kinds.add("auth");
    else if (key === "cookie" && sessionCookiePolicy?.kind === "fresh-registration" && sessionCookiePolicy.emptyContextProven) continue;
    else if (key === "cookie" || key === "cookie2" || key === "set-cookie") kinds.add("cookie");
    else if (/^(?:x[-_])?(?:csrf|xsrf)(?:[-_]?token)?$/u.test(key)) kinds.add("csrf");
    else if (CAPTCHA_HYDRATION_STANDARD_FORBIDDEN_HEADER_KEYS.has(key)) kinds.add("standard");
    else kinds.add("custom");
  }
  return CAPTCHA_HYDRATION_FORBIDDEN_HEADER_KIND_ORDER.filter((kind) => kinds.has(kind));
}

export const captchaWebSocketGuardStates = new WeakMap<Page, { refs: number; effect: CaptchaRevealEffect | null }>();

export const trackedRecaptchaFrameBindings = new WeakMap<Frame, Promise<TrackedFrameBinding | null>>();


export function taintBoundedVisualRealm(page: Page) {
  boundedVisualRealmTainted.add(page);
  boundedVisualRealmTaintVersion.set(page, (boundedVisualRealmTaintVersion.get(page) ?? 0) + 1);
}


export function trackedRecaptchaChallenge(rawUrl: string): TrackedRecaptchaChallenge | null {
  let url: URL;
  try { url = new URL(rawUrl); } catch { return null; }
  if (url.protocol !== "https:" || !["www.google.com", "www.recaptcha.net", "recaptcha.net"].includes(url.hostname.toLowerCase())) return null;
  const match = url.pathname.toLowerCase().match(/^\/recaptcha\/(api2|enterprise)\/(?:anchor|bframe)$/u);
  if (!match) return null;
  const siteKey = url.searchParams.get("k")?.trim() ?? "";
  if (!/^[A-Za-z0-9_.:-]{6,8192}$/u.test(siteKey)) return null;
  const recaptchaDataSValue = url.searchParams.get("s")?.trim() ?? "";
  const enterprise = match[1] === "enterprise";
  return Object.freeze({
    kind: enterprise ? "recaptcha_v2_enterprise" : "recaptcha_v2",
    siteKey,
    apiDomain: url.hostname.toLowerCase().endsWith("recaptcha.net") ? "recaptcha.net" : "google.com",
    ...(enterprise ? { isEnterprise: true } : {}),
    ...(url.searchParams.get("size")?.trim().toLowerCase() === "invisible" ? { isInvisible: true } : {}),
    ...(recaptchaDataSValue ? { recaptchaDataSValue } : {}),
  });
}


export function sameTokenApplyContract(left: TokenApplyContract, right: TokenApplyContract) {
  return left.pageUrl === right.pageUrl && left.formCount === right.formCount
    && left.formIndex === right.formIndex && left.actionTarget === right.actionTarget
    && left.responseFieldCount === right.responseFieldCount;
}


export function hydrationWaitModes(page: Page) {
  const existing = captchaHydrationWaits.get(page);
  if (existing) return existing;
  const modes = new Set<boolean>();
  captchaHydrationWaits.set(page, modes);
  if (!captchaHydrationResetInstalled.has(page) && typeof page.on === "function") {
    captchaHydrationResetInstalled.add(page);
    page.on("framenavigated", (frame) => {
      if (typeof page.mainFrame !== "function" || frame === page.mainFrame()) captchaHydrationWaits.delete(page);
    });
  }
  return modes;
}

export type ImageCaptchaProof = Readonly<Omit<ImageCaptchaBinding, "answered"> & { imageHash: string; answerHash: string }>;

export const recaptchaClickProofs = new WeakMap<Page, RecaptchaClickProof>();

export const tokenCaptchaProofs = new WeakMap<Page, TokenCaptchaProof>();


export function tokenChallengeHash(challenge: TokenChallenge) {
  return createHash("sha256").update(JSON.stringify({
    kind: challenge.kind,
    siteKey: challenge.siteKey,
    action: challenge.action ?? null,
    apiDomain: challenge.apiDomain ?? null,
    isEnterprise: challenge.isEnterprise === true,
    isInvisible: challenge.isInvisible === true,
    recaptchaDataSValue: challenge.recaptchaDataSValue ?? null,
  })).digest("hex");
}


export function validImageBinding(value: unknown): value is ImageCaptchaBinding {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const binding = value as Record<string, unknown>;
  return [binding.formIndex, binding.imageIndex, binding.answerIndex].every((index) => Number.isSafeInteger(index) && Number(index) >= 0)
    && typeof binding.answered === "boolean";
}


export type FulfillmentCaptchaReceipt = Readonly<{
  kind: FulfillmentCaptchaKind;
  provider: CaptchaProvider;
  applied: true;
  taskId?: string;
  actualUsd?: number;
}>;


export function captchaPreDispatchExecutionDeadline(deadlineAt: number, now = Date.now()) {
  if (!Number.isFinite(deadlineAt) || deadlineAt <= now) return deadlineAt;
  return deadlineAt - now > CAPTCHA_PRE_DISPATCH_SETTLEMENT_RESERVE_MS
    ? deadlineAt - CAPTCHA_PRE_DISPATCH_SETTLEMENT_RESERVE_MS
    : deadlineAt;
}


export function captchaPreDispatchCaptureTimeoutMs(deadlineAt: number, now = Date.now()) {
  const remaining = Math.floor(deadlineAt - now);
  return Math.max(1, Math.min(CAPTCHA_PRE_DISPATCH_CAPTURE_TIMEOUT_MS, remaining));
}


export function captchaGridBindingHash(size: `${number}x${number}`, imageCount: number, task: string) {
  return captchaArtifactHash(size, String(imageCount), captchaArtifactHash(task));
}

export type ExactCaptchaApplyNode = Readonly<{
  locator: CaptchaLocator;
  handle: ElementHandle<Element>;
  box: Readonly<{ x: number; y: number; width: number; height: number }>;
  contentBinding: string;
}>;


export type CustomImageGrid = Readonly<{
  marker: CaptchaLocator;
  images: CaptchaLocator[];
  verify: CaptchaLocator | null;
  size: `${number}x${number}`;
  cells?: ReadonlyArray<Readonly<{ x: number; y: number; width: number; height: number }>>;
  task: string;
  clip: Readonly<{ x: number; y: number; width: number; height: number }>;
}>;

export const CUSTOM_IMAGE_GRID_REJECTION_PRIORITY = [
  "CUSTOM_IMAGE_GRID_UNPROVEN",
  "CUSTOM_GRID_OPEN_SHADOW_PRESENT",
  "CUSTOM_GRID_NO_VISIBLE_MARKER",
  "CUSTOM_GRID_MARKER_NOT_EXCLUSIVE",
  "CUSTOM_GRID_MARKER_OUTSIDE_FORM",
  "CUSTOM_GRID_MARKER_BUSY",
  "CUSTOM_GRID_MARKER_HAS_IFRAME",
  "CUSTOM_GRID_VISIBLE_ANCHOR",
  "CUSTOM_GRID_IMAGE_COUNT",
  "CUSTOM_GRID_IMAGE_BOUNDS",
  "CUSTOM_GRID_GEOMETRY",
  "CUSTOM_GRID_TILE_OWNER",
  "CUSTOM_GRID_TASK_TEXT",
  "CUSTOM_GRID_VERIFY_AMBIGUOUS",
  "CUSTOM_GRID_MULTIPLE_CANDIDATES",
] as const satisfies readonly FulfillmentCaptchaContractReason[];


export type CustomGridTrigger = Readonly<{
  marker: CaptchaLocator;
  control: CaptchaLocator | ElementHandle<Element>;
  bindingHash: `sha256:${string}`;
  bindingRequired: boolean;
  pointerClick: boolean;
}>;

export type CustomGridTriggerFailureReason = Extract<FulfillmentCaptchaContractReason,
  | "CUSTOM_GRID_TRIGGER_TRACKING_UNAVAILABLE"
  | "CUSTOM_GRID_MARKER_AMBIGUOUS"
  | "CUSTOM_GRID_MARKER_OUTSIDE_FORM"
  | "CUSTOM_GRID_MARKER_HAS_IFRAME"
  | "CUSTOM_GRID_MULTIPLE_SEMANTIC_CONTROLS"
  | "CUSTOM_GRID_OPAQUE_CONTROL_MISSING"
  | "CUSTOM_GRID_TRIGGER_INTERACTION_UNPROVEN"
  | "CUSTOM_GRID_MULTIPLE_OPAQUE_CONTROLS"
  | "CUSTOM_GRID_MARKER_CONTROLS_AMBIGUOUS"
  | "CUSTOM_GRID_FORM_SUBMIT_AMBIGUOUS"
  | "CUSTOM_GRID_TRIGGER_BINDING_UNAVAILABLE"
  | "CUSTOM_GRID_TRIGGER_BINDING_MISMATCH"
>;

export type PostHydrationCaptchaClassification = Readonly<
  | { kind: "ARTIFACT"; artifact: CaptchaChallengeArtifact }
  | { kind: "CLEARED" }
  | { kind: "RENDER_PENDING" }
  | { kind: "UNSUPPORTED"; reason: FulfillmentCaptchaContractReason; diagnosticDetails?: CaptchaBoundedVisualRejectionDetails }
>;


export const POST_HYDRATION_RENDER_PENDING_REASONS = new Set<FulfillmentCaptchaContractReason>([
  "CHALLENGE_LOADER",
  "CHALLENGE_FRAME_LOADING",
  "CUSTOM_GRID_MARKER_BUSY",
]);


export const CAPTCHA_REVEAL_REASON: Readonly<Record<CaptchaRevealEffect, FulfillmentCaptchaContractReason>> = Object.freeze({
  HTTP_MUTATION: "CUSTOM_GRID_FORBIDDEN_HTTP_MUTATION",
  NAVIGATION: "CUSTOM_GRID_FORBIDDEN_NAVIGATION",
  POPUP: "CUSTOM_GRID_FORBIDDEN_POPUP",
  BEACON: "CUSTOM_GRID_FORBIDDEN_BEACON",
  WEBSOCKET: "CUSTOM_GRID_FORBIDDEN_WEBSOCKET",
  DEFERRED_JAVASCRIPT: "CUSTOM_GRID_FORBIDDEN_DEFERRED_JAVASCRIPT",
  FORM_SUBMIT: "CUSTOM_GRID_FORBIDDEN_FORM_SUBMIT",
  HYDRATION_FORM_INVALID: "CUSTOM_GRID_HYDRATION_FORM_FILLED",
  HYDRATION_SCOPE_INVALID: "CUSTOM_GRID_HYDRATION_SCOPE",
  GUARD_INVALID: "CUSTOM_GRID_GUARD_INVALID",
});


export const CAPTCHA_HYDRATION_REASON: Readonly<Record<CaptchaHydrationRequestRejectionReason, FulfillmentCaptchaContractReason>> = Object.freeze({
  METHOD_NOT_POST: "CUSTOM_GRID_HYDRATION_METHOD",
  RESOURCE_NOT_XHR: "CUSTOM_GRID_HYDRATION_RESOURCE",
  NAVIGATION_REQUEST: "CUSTOM_GRID_HYDRATION_NAVIGATION",
  BINDING_INVALID: "CUSTOM_GRID_HYDRATION_BINDING",
  BODY_MISSING: "CUSTOM_GRID_HYDRATION_BODY_MISSING",
  BODY_TOO_LARGE: "CUSTOM_GRID_HYDRATION_BODY_LARGE",
  URL_INVALID: "CUSTOM_GRID_HYDRATION_URL",
  CROSS_ORIGIN: "CUSTOM_GRID_HYDRATION_CROSS_ORIGIN",
  MAIN_FRAME_MISMATCH: "CUSTOM_GRID_HYDRATION_FRAME",
  FORM_ACTION_COLLISION: "CUSTOM_GRID_HYDRATION_ACTION_COLLISION",
  FORBIDDEN_HEADER: "CUSTOM_GRID_HYDRATION_HEADER",
  X_REQUESTED_WITH_INVALID: "CUSTOM_GRID_HYDRATION_REQUESTED_WITH",
  CONTENT_TYPE_UNSUPPORTED: "CUSTOM_GRID_HYDRATION_CONTENT_TYPE",
  BODY_SHAPE_INVALID: "CUSTOM_GRID_HYDRATION_BODY_SHAPE",
  SENSITIVE_FIELD: "CUSTOM_GRID_HYDRATION_SENSITIVE_FIELD",
  AUTHORITY_MISSING: "CUSTOM_GRID_HYDRATION_AUTHORITY",
  FORM_NOT_EMPTY: "CUSTOM_GRID_HYDRATION_FORM_FILLED",
  ALREADY_DISPATCHED: "CUSTOM_GRID_HYDRATION_ALREADY_DISPATCHED",
  SCOPE_MISSING: "CUSTOM_GRID_HYDRATION_SCOPE",
});


export function boundedVisualRealmSafe(page: Page) {
  return !boundedVisualRealmTainted.has(page) && !pageHasUntrackedCaptchaRealm(page);
}


export function captchaCanonicalFormEntriesDigest(entries: ReadonlyArray<readonly [string, string]>) {
  return captchaCanonicalBodyDigest(JSON.stringify(entries));
}


export async function captchaRequestPageDisposition(page: Page, request: Request) {
  try {
    const requestPage = request.frame().page();
    if (requestPage === page) return "SAME" as const;
    const opener = await requestPage.opener();
    return opener === page || !trackedRecaptchaPages.has(requestPage) ? "POPUP" as const : "OTHER" as const;
  } catch {
    return "UNKNOWN" as const;
  }
}


export async function waitForTrackedCaptchaReadQuiescence(page: Page, deadlineAt: number) {
  const pending = trackedCaptchaPendingReadRequests.get(page);
  if (!pending) return false;
  while (pending.size > 0) {
    const remaining = deadlineAt - Date.now();
    if (remaining <= 0) return false;
    await new Promise<void>((resolve) => setTimeout(resolve, Math.min(10, remaining)));
  }
  await Promise.resolve();
  return pending.size === 0;
}


export function sameCaptchaFormScope(left: CaptchaHydrationFormScope, right: CaptchaHydrationFormScope) {
  return left.actionTarget === right.actionTarget
    && left.formIndex === right.formIndex
    && left.formCount === right.formCount;
}


export function tokenApplyContractScope(contract: TokenApplyContract): CaptchaHydrationFormScope {
  return Object.freeze({
    actionTarget: contract.actionTarget,
    formIndex: contract.formIndex,
    formCount: contract.formCount,
  });
}


export function captchaFormScopeBinding(scope: CaptchaHydrationFormScope) {
  return JSON.stringify({
    actionTarget: scope.actionTarget,
    formIndex: scope.formIndex,
    formCount: scope.formCount,
  });
}


export async function disposeBoundedCaptchaFormInvariant(invariant: BoundedCaptchaFormInvariant | null) {
  if (!invariant) return;
  await Promise.all([invariant.form.dispose(), ...invariant.controls.map((control) => control.dispose())]).catch(() => undefined);
}

export const BOUNDED_VISUAL_CAPTCHA_INSTRUCTION_CANDIDATE_SELECTOR = `${BOUNDED_VISUAL_CAPTCHA_INSTRUCTION_SELECTOR},${BOUNDED_VISUAL_CAPTCHA_WIDGET_SELECTOR}`;


export function boundedVisualCaptchaTask(task: string, visualReferenceProven: boolean) {
  if (hasCompleteCaptchaInstructionTarget(task)) return task;
  const normalized = task.normalize("NFKC").replace(/\s+/gu, " ").trim();
  return visualReferenceProven && (
    VISUAL_REFERENCE_CAPTCHA_INSTRUCTION.test(normalized)
    || TARGETLESS_VISUAL_REFERENCE_CAPTCHA_INSTRUCTION.test(normalized)
  )
    ? CANONICAL_VISUAL_REFERENCE_CAPTCHA_INSTRUCTION
    : null;
}


export type CapturedBoundedVisualCaptcha = Readonly<{
  mode: "strict" | "surface";
  artifact: CaptchaChallengeArtifact;
  surface: CaptchaLocator;
  mutationScope?: CaptchaLocator;
  instruction: CaptchaLocator;
  verify: CaptchaLocator | null;
  grid?: Readonly<{ size: "3x3" | "4x4"; image: Buffer }>;
  verifyBox?: Readonly<{ x: number; y: number; width: number; height: number }>;
  verifySignature?: string;
  image: Buffer;
  box: Readonly<{ x: number; y: number; width: number; height: number }>;
  formScope: CaptchaHydrationFormScope;
  task: string;
  sourceTask: string;
  targets: CaptchaLocator[];
  targetOwners: Array<CaptchaLocator | null>;
  targetOwnerListenerIds: ReadonlyArray<ReadonlyArray<number>>;
  surfaceListenerChain: ReadonlyArray<Readonly<{ scope: number; ids: ReadonlyArray<number> }>>;
  verifyListenerChain: ReadonlyArray<Readonly<{ scope: number; ids: ReadonlyArray<number> }>>;
  targetListenerChains: ReadonlyArray<ReadonlyArray<Readonly<{ scope: number; ids: ReadonlyArray<number> }>>>;
  targetBoxes: ReadonlyArray<Readonly<{ x: number; y: number; width: number; height: number }>>;
}>;


export function decodePngPixels(image: Buffer) {
  const dimensions = pngDimensions(image);
  if (!dimensions || image.readUInt8(24) !== 8 || ![2, 6].includes(image.readUInt8(25))
    || image.readUInt8(26) !== 0 || image.readUInt8(27) !== 0 || image.readUInt8(28) !== 0) return false;
  const channels = image.readUInt8(25) === 6 ? 4 : 3;
  const chunks: Buffer[] = [];
  for (let offset = 8; offset + 12 <= image.length;) {
    const length = image.readUInt32BE(offset);
    const end = offset + 12 + length;
    if (end > image.length) return false;
    const type = image.subarray(offset + 4, offset + 8).toString("ascii");
    if (type === "IDAT") chunks.push(image.subarray(offset + 8, offset + 8 + length));
    offset = end;
    if (type === "IEND") break;
  }
  if (chunks.length === 0) return false;
  let inflated: Buffer;
  try {
    inflated = inflateSync(Buffer.concat(chunks));
  } catch {
    return false;
  }
  const rowBytes = dimensions.width * channels;
  if (inflated.length !== (rowBytes + 1) * dimensions.height) return false;
  const pixels = Buffer.allocUnsafe(rowBytes * dimensions.height);
  const paeth = (left: number, up: number, upperLeft: number) => {
    const estimate = left + up - upperLeft;
    const leftDistance = Math.abs(estimate - left);
    const upDistance = Math.abs(estimate - up);
    const upperLeftDistance = Math.abs(estimate - upperLeft);
    return leftDistance <= upDistance && leftDistance <= upperLeftDistance ? left
      : upDistance <= upperLeftDistance ? up : upperLeft;
  };
  for (let y = 0; y < dimensions.height; y += 1) {
    const sourceRow = y * (rowBytes + 1);
    const targetRow = y * rowBytes;
    const filter = inflated[sourceRow]!;
    if (filter > 4) return false;
    for (let x = 0; x < rowBytes; x += 1) {
      const raw = inflated[sourceRow + 1 + x]!;
      const left = x >= channels ? pixels[targetRow + x - channels]! : 0;
      const up = y > 0 ? pixels[targetRow - rowBytes + x]! : 0;
      const upperLeft = y > 0 && x >= channels ? pixels[targetRow - rowBytes + x - channels]! : 0;
      pixels[targetRow + x] = filter === 0 ? raw
        : filter === 1 ? (raw + left) & 0xff
          : filter === 2 ? (raw + up) & 0xff
            : filter === 3 ? (raw + Math.floor((left + up) / 2)) & 0xff
              : (raw + paeth(left, up, upperLeft)) & 0xff;
    }
  }
  return { ...dimensions, channels, pixels };
}


export function captchaRequestMethodClass(method: string): CaptchaRequestMethodClass {
  switch (method.toUpperCase()) {
    case "POST": return "post";
    case "PUT": return "put";
    case "PATCH": return "patch";
    case "DELETE": return "delete";
    default: return "other";
  }
}


export function captchaRequestResourceClass(resource: string): CaptchaRequestResourceClass {
  switch (resource) {
    case "document": case "stylesheet": case "image": case "media": case "font": case "script": case "texttrack":
    case "xhr": case "fetch": case "eventsource": case "websocket": case "manifest": return resource;
    default: return "other";
  }
}


export function exactVisualGrid(boxes: Array<{ x: number; y: number; width: number; height: number }>) {
  const tolerance = Math.max(4, Math.min(...boxes.map((box) => Math.min(box.width, box.height))) * .35);
  const columns = clusteredAxis(boxes.map((box) => box.x + box.width / 2), tolerance);
  const rows = clusteredAxis(boxes.map((box) => box.y + box.height / 2), tolerance);
  if (columns.centers.length < 2 || columns.centers.length > 6 || rows.centers.length < 2 || rows.centers.length > 6
    || columns.centers.length * rows.centers.length !== boxes.length) return null;
  const cells = boxes.map((_, index) => `${rows.assignments[index]}:${columns.assignments[index]}`);
  if (new Set(cells).size !== boxes.length) return null;
  return {
    columns: columns.centers.length,
    rows: rows.centers.length,
    order: boxes.map((_, index) => index).sort((left, right) =>
      rows.assignments[left]! - rows.assignments[right]! || columns.assignments[left]! - columns.assignments[right]!),
  };
}


export type RecaptchaGrid = Readonly<{
  image: CaptchaLocator;
  tiles: CaptchaLocator[];
  verify: CaptchaLocator;
  instruction: CaptchaLocator;
  size: "3x3" | "4x4";
  task: string;
}>;


export function isOfficialRecaptchaFallbackFrame(frame: Frame) {
  try {
    const url = new URL(frame.url());
    return isOfficialRecaptchaHost(url) && url.pathname === "/recaptcha/api/fallback";
  } catch { return false; }
}


export function isOfficialRecaptchaProviderFrame(frame: Frame) {
  try {
    const url = new URL(frame.url());
    return isOfficialRecaptchaHost(url) && url.pathname.startsWith("/recaptcha/");
  } catch { return false; }
}


export function isOfficialRecaptchaFrame(frame: Frame, suffix: "/anchor" | "/bframe") {
  try {
    const url = new URL(frame.url());
    return isOfficialRecaptchaHost(url)
      && /^\/recaptcha\/(?:api2|enterprise)\/(?:anchor|bframe)$/u.test(url.pathname)
      && url.pathname.endsWith(suffix);
  } catch { return false; }
}
