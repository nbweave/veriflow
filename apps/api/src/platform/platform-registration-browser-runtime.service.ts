import { createHash } from "node:crypto";
import { Injectable } from "@nestjs/common";
import { chromium, type APIResponse, type Browser, type BrowserContext, type Page, type Response, type Route } from "playwright";
import { stableSerialize } from "./platform-domain";
import { PlatformFlagsService } from "./platform-flags";
import type { RegistrationBoundaryPlan } from "./platform-registration-boundary-planner.service";

export const REGISTRATION_BROWSER_RUNTIME_SCHEMA_VERSION = "registration-browser-runtime-v1" as const;
export const REGISTRATION_BROWSER_RUNTIME_POLICY_REVISION = "registration-browser-runtime-v1" as const;
export const REGISTRATION_BROWSER_RUNTIME_OPERATIONS = ["NAVIGATE_EXACT", "CONTROL_BINDING", "ACQUIRE_CAPTCHA_IMAGE"] as const;
const MAX_IMAGE_BYTES = 9_000_000;
const MAX_CAPTCHA_RESOURCE_REDIRECTS = 2;
const MAX_PRENAVIGATION_CANDIDATES = 4;
const MAX_PRENAVIGATION_CANDIDATE_BYTES = 9_000_000;
const MAX_PRENAVIGATION_AGGREGATE_BYTES = 12_000_000;
const IMAGE_MIME = ["image/png", "image/jpeg", "image/gif", "image/webp"] as const;

type SemanticRole = "EMAIL" | "LOGIN_IDENTIFIER" | "PASSWORD" | "PASSWORD_CONFIRMATION" | "CAPTCHA" | "SUBMIT";
type RuntimeControl = { tag: string; type: string; name: string | null; id: string | null; required: boolean; controlIndex: number; targetType: "field" | "button" };
export type CaptchaImageAcquisitionMethod = "RESPONSE_BODY" | "SAME_SESSION_RESOURCE_FETCH" | "ELEMENT_SCREENSHOT";
type CaptchaAcquisitionOutcome = "NOT_ATTEMPTED" | "UNAVAILABLE" | "SUCCEEDED" | "FAILED";
type RuntimeImage = { imageIdentity: string; bytes: Buffer; mime: typeof IMAGE_MIME[number]; acquisitionMethod: CaptchaImageAcquisitionMethod; resourceUrlHash: string; challengeIdentity: string; acquisitionTrail: { responseBody: CaptchaAcquisitionOutcome; sameSessionResourceFetch: CaptchaAcquisitionOutcome; elementScreenshot: CaptchaAcquisitionOutcome } };
type DriverObservation = { finalUrl: string; formAction: string; controls: RuntimeControl[]; image: RuntimeImage; browserContextIdentity: string; counters: { contexts: number; navigations: number; imageArtifacts: number; capturedCandidateResponses: number }; };

export type RegistrationRuntimeControlBinding = { semanticRole: SemanticRole; evidenceControlIdentity: string; runtimeLocatorIdentity: string; formIdentity: string; bindingStatus: "BOUND" };
export type RegistrationBrowserRuntimeResult = {
  schemaVersion: typeof REGISTRATION_BROWSER_RUNTIME_SCHEMA_VERSION;
  executionRuntimeId: string;
  domain: string;
  authorityHash: string;
  registrationPlanHash: string;
  session: { browserContextIdentity: string; createdAt: string; expiresAt: string; sessionPolicyRevision: typeof REGISTRATION_BROWSER_RUNTIME_POLICY_REVISION; executionAttemptId: string | null; approvalConsumptionId: string | null };
  navigation: { target: string; finalUrl: string };
  formBinding: { formIdentity: string; requiredControlsReady: true; controls: RegistrationRuntimeControlBinding[] };
  captcha: { type: "IMAGE_CAPTCHA"; controlIdentity: string; imageArtifactHash: string; imageMime: typeof IMAGE_MIME[number]; imageBytes: number; acquisitionMethod: CaptchaImageAcquisitionMethod; acquisitionTrail: RuntimeImage["acquisitionTrail"]; capturedCandidateResponses: number; resourceUrlHash: string; challengeFingerprint: string; sameSessionBound: true; lifecycle: "EPHEMERAL_SAME_SESSION"; acquiredAt: string };
  counters: { browserContexts: number; browserNavigations: number; imageArtifacts: number; solverCalls: 0; formFills: 0; registrationSubmissions: 0; httpOperations: 0; aiCalls: 0; credentialReads: 0 };
  mutationPerformed: false;
  submissionPerformed: false;
  resultHash: string;
};

export type RegistrationBrowserRuntimeInput = { domain: string; authorityHash: string; registrationPlan: RegistrationBoundaryPlan; expectedRegistrationPlanHash: string; expectedPolicyRevision: string; asOf: string; executionAttemptId?: string; approvalConsumptionId?: string };
export type RegistrationBrowserRuntimeSession = { result: RegistrationBrowserRuntimeResult; challengeFresh(): Promise<boolean>; close(): Promise<void> };

/** Future answer composition compares this opaque fingerprint before any answer fill. */
export function isRegistrationCaptchaChallengeCurrent(input: { prior: Pick<RegistrationBrowserRuntimeResult, "executionRuntimeId" | "registrationPlanHash" | "session" | "captcha">; current: Pick<RegistrationBrowserRuntimeResult, "executionRuntimeId" | "registrationPlanHash" | "session" | "captcha"> }) {
  return input.prior.executionRuntimeId === input.current.executionRuntimeId && input.prior.registrationPlanHash === input.current.registrationPlanHash && input.prior.session.browserContextIdentity === input.current.session.browserContextIdentity && input.prior.captcha.challengeFingerprint === input.current.captcha.challengeFingerprint;
}

/** Dedicated execution-session boundary. It never reads secrets, fills controls, solves a challenge, or submits a form. */
@Injectable()
export class PlatformRegistrationBrowserRuntimeService {
  private readonly driver: RegistrationBrowserRuntimeDriver = new PlaywrightRegistrationBrowserRuntimeDriver();

  constructor(private readonly flags: PlatformFlagsService) {}

  async inspect(input: RegistrationBrowserRuntimeInput): Promise<RegistrationBrowserRuntimeResult> {
    const session = await this.open(input);
    try { return session.result; } finally { await session.close(); }
  }

  /** Future orchestration keeps this opaque session alive until the single bounded outcome observation completes. */
  async open(input: RegistrationBrowserRuntimeInput): Promise<RegistrationBrowserRuntimeSession> {
    if (!this.flags.enabled("REGISTRATION_BROWSER_EXECUTION_ENABLED")) throw new Error("registration_browser_execution_disabled");
    const value = assertInput(input);
    const executionRuntimeId = digest({ domain: value.domain, authorityHash: value.authorityHash, registrationPlanHash: value.expectedRegistrationPlanHash, asOf: value.asOf, executionAttemptId: value.executionAttemptId ?? null, approvalConsumptionId: value.approvalConsumptionId ?? null, policy: REGISTRATION_BROWSER_RUNTIME_POLICY_REVISION });
    const runtime = await this.driver.open({ domain: value.domain, plan: value.registrationPlan, executionRuntimeId }); const observed = runtime.observation;
    try {
    if (!exactUrl(observed.finalUrl, value.registrationPlan.registrationSurface.url) || !exactUrl(observed.formAction, value.registrationPlan.registrationSurface.action)) throw new Error("REGISTRATION_RUNTIME_PLAN_MISMATCH");
    const formIdentity = digest({ registrationPlanHash: value.expectedRegistrationPlanHash, formIndex: value.registrationPlan.registrationSurface.formIndex, action: observed.formAction });
    const controls = bindControls(value.registrationPlan, observed.controls, formIdentity);
    const captcha = controls.find((control) => control.semanticRole === "CAPTCHA");
    if (!captcha) throw new Error("REGISTRATION_RUNTIME_PLAN_MISMATCH");
    if (!IMAGE_MIME.includes(observed.image.mime) || !observed.image.bytes.length || observed.image.bytes.length > MAX_IMAGE_BYTES) throw new Error("registration_runtime_captcha_artifact_invalid");
    const imageArtifactHash = createHash("sha256").update(observed.image.bytes).digest("hex");
    const acquiredAt = value.asOf;
    const challengeFingerprint = digest({ executionRuntimeId, formIdentity, captchaControlIdentity: captcha.runtimeLocatorIdentity, imageIdentity: observed.image.imageIdentity, imageArtifactHash, browserContextIdentity: observed.browserContextIdentity });
    const createdAt = value.asOf, expiresAt = new Date(new Date(value.asOf).getTime() + 10 * 60_000).toISOString();
    const canonical = {
      schemaVersion: REGISTRATION_BROWSER_RUNTIME_SCHEMA_VERSION, executionRuntimeId, domain: value.domain, authorityHash: value.authorityHash, registrationPlanHash: value.expectedRegistrationPlanHash,
      session: { browserContextIdentity: observed.browserContextIdentity, createdAt, expiresAt, sessionPolicyRevision: REGISTRATION_BROWSER_RUNTIME_POLICY_REVISION, executionAttemptId: value.executionAttemptId ?? null, approvalConsumptionId: value.approvalConsumptionId ?? null },
      navigation: { target: value.registrationPlan.registrationSurface.url, finalUrl: observed.finalUrl },
      formBinding: { formIdentity, requiredControlsReady: true as const, controls },
      captcha: { type: "IMAGE_CAPTCHA" as const, controlIdentity: captcha.runtimeLocatorIdentity, imageArtifactHash, imageMime: observed.image.mime, imageBytes: observed.image.bytes.length, acquisitionMethod: observed.image.acquisitionMethod, acquisitionTrail: observed.image.acquisitionTrail, capturedCandidateResponses: observed.counters.capturedCandidateResponses, resourceUrlHash: observed.image.resourceUrlHash, challengeFingerprint, sameSessionBound: true as const, lifecycle: "EPHEMERAL_SAME_SESSION" as const, acquiredAt },
      counters: { browserContexts: observed.counters.contexts, browserNavigations: observed.counters.navigations, imageArtifacts: observed.counters.imageArtifacts, solverCalls: 0 as const, formFills: 0 as const, registrationSubmissions: 0 as const, httpOperations: 0 as const, aiCalls: 0 as const, credentialReads: 0 as const },
      mutationPerformed: false as const, submissionPerformed: false as const
    };
      const result = freeze({ ...canonical, resultHash: digest(canonical) });
      let closed = false;
      return { result, challengeFresh: async () => !closed && await runtime.challengeFresh(imageArtifactHash), close: async () => { if (!closed) { closed = true; await runtime.close(); } } };
    } catch (error) { await runtime.close(); throw error; }
  }
}

/** Internal driver seam: the service owns policy, while this implementation owns only the fresh Playwright context. */
export interface RegistrationBrowserRuntimeDriver { open(input: { domain: string; plan: RegistrationBoundaryPlan; executionRuntimeId: string }): Promise<{ observation: DriverObservation; challengeFresh(imageArtifactHash: string): Promise<boolean>; close(): Promise<void> }>; }

export class PlaywrightRegistrationBrowserRuntimeDriver implements RegistrationBrowserRuntimeDriver {
  async open(input: { domain: string; plan: RegistrationBoundaryPlan; executionRuntimeId: string }): Promise<{ observation: DriverObservation; challengeFresh(imageArtifactHash: string): Promise<boolean>; close(): Promise<void> }> {
    let browser: Browser | undefined; let context: BrowserContext | undefined;
    try {
      browser = await chromium.launch();
      context = await browser.newContext({ serviceWorkers: "block", acceptDownloads: false, permissions: [] });
      if ((await context.cookies()).length) throw new Error("registration_runtime_context_not_fresh");
      const page = await context.newPage();
      await context.route("**/*", (route) => allowExactRegistrationSurface(route, input.domain));
      const responses = new PreNavigationCaptchaResponseCapture(input.domain);
      page.on("response", (response) => responses.observe(response));
      await page.goto(input.plan.registrationSurface.url, { waitUntil: "domcontentloaded", timeout: 12_000 });
      const form = page.locator("form").nth(input.plan.registrationSurface.formIndex);
      if (!await form.count()) throw new Error("REGISTRATION_RUNTIME_PLAN_MISMATCH");
      const formAction = new URL((await form.getAttribute("action")) || page.url(), page.url()).toString();
      const controls = await collectControls(form);
      const candidate = await captchaImageCandidate(form, page.url(), input.executionRuntimeId, captchaControlForPlan(input.plan, controls));
      const captured = await responses.exact(candidate);
      const sameSessionResourceFetch = () => fetchCaptchaResourceInBrowserSession(context!, candidate, input.domain);
      const image = await acquireCaptchaImage({ candidate, ...(captured ? { response: captured } : {}), sameSessionResourceFetch });
      const observation = { finalUrl: page.url(), formAction, controls, image, browserContextIdentity: digest({ executionRuntimeId: input.executionRuntimeId, domain: input.domain }), counters: { contexts: 1, navigations: 1, imageArtifacts: 1, capturedCandidateResponses: responses.capturedCount() } };
      let closed = false;
      return { observation, challengeFresh: async (imageArtifactHash) => {
        try { const current = await captchaImageCandidate(form, page.url(), input.executionRuntimeId, captchaControlForPlan(input.plan, controls)), captured = await responses.exact(current); return createHash("sha256").update((await acquireCaptchaImage({ candidate: current, ...(captured ? { response: captured } : {}), sameSessionResourceFetch: () => fetchCaptchaResourceInBrowserSession(context!, current, input.domain) })).bytes).digest("hex") === imageArtifactHash; }
        catch (error) { if (String(error instanceof Error ? error.message : error).includes("TIMEOUT")) throw error; return false; }
      }, close: async () => { if (!closed) { closed = true; await context?.close().catch(() => undefined); await browser?.close().catch(() => undefined); } } };
    } catch (error) { await context?.close().catch(() => undefined); await browser?.close().catch(() => undefined); throw error; }
  }
}

async function allowExactRegistrationSurface(route: Route, domain: string) {
  try { const request = route.request(), url = new URL(request.url()); if (["http:", "https:"].includes(url.protocol) && url.hostname.toLowerCase() === domain && request.method() === "GET") return await route.continue(); }
  catch { /* blocked below */ }
  await route.abort("blockedbyclient");
}

async function collectControls(form: import("playwright").Locator): Promise<RuntimeControl[]> {
  const nodes = form.locator("input, textarea, select, button"), count = Math.min(await nodes.count(), 64), result: RuntimeControl[] = [];
  for (let controlIndex = 0; controlIndex < count; controlIndex += 1) {
    const node = nodes.nth(controlIndex), tag = await runtimeTag(node);
    const rawType = (await node.getAttribute("type"))?.toLowerCase(); const type = tag === "input" ? rawType ?? "text" : tag;
    if (await node.isDisabled() || await node.getAttribute("readonly") !== null || (tag === "input" && type === "hidden")) continue;
    result.push({ tag, type, name: safeId(await node.getAttribute("name")), id: safeId(await node.getAttribute("id")), required: await node.getAttribute("required") !== null, controlIndex, targetType: tag === "button" || ["submit", "button", "image"].includes(type) ? "button" : "field" });
  }
  return result;
}

async function runtimeTag(node: import("playwright").Locator) {
  for (const tag of ["input", "textarea", "select", "button"] as const) if (await node.locator(`xpath=self::${tag}`).count()) return tag;
  throw new Error("REGISTRATION_RUNTIME_PLAN_MISMATCH");
}

export type CaptchaImageCandidate = { imageIdentity: string; challengeIdentity: string; resourceUrl: string; resourceUrlHash: string; screenshot(): Promise<Buffer> };
export type CaptchaImageResponse = { contentType: string | undefined; contentLength: string | undefined; body(): Promise<Buffer> };
export type CaptchaImageAcquisitionInput = { candidate: CaptchaImageCandidate; response?: CaptchaImageResponse; sameSessionResourceFetch?: () => Promise<{ bytes: Buffer; mime: string }>; responseTimeoutMs?: number; resourceFetchTimeoutMs?: number; screenshotTimeoutMs?: number };

/** Captures only a tiny, same-host image set while the one page navigation is live. */
export class PreNavigationCaptchaResponseCapture {
  private readonly candidates: Array<{ url: string; mime: string; bytes?: Buffer; pending?: Promise<void> }> = [];
  constructor(private readonly domain: string) {}

  observe(response: Pick<Response, "url" | "headers" | "body" | "request">) {
    const request = response.request(); const headers = response.headers(); const mime = normalizedImageMime(headers["content-type"]);
    const length = Number(headers["content-length"]);
    if (this.candidates.length >= MAX_PRENAVIGATION_CANDIDATES || request.method() !== "GET" || request.resourceType() !== "image" || !sameDomainUrl(response.url(), this.domain) || !mime || (headers["content-length"] && (!Number.isSafeInteger(length) || length < 1 || length > MAX_PRENAVIGATION_CANDIDATE_BYTES))) return;
    const candidate: { url: string; mime: string; bytes?: Buffer; pending?: Promise<void> } = { url: response.url(), mime };
    candidate.pending = bounded(2_000, response.body()).then((bytes) => { if (bytes.length && bytes.length <= MAX_PRENAVIGATION_CANDIDATE_BYTES) candidate.bytes = bytes; }).catch(() => undefined);
    this.candidates.push(candidate);
  }

  async exact(image: Pick<CaptchaImageCandidate, "resourceUrl">): Promise<CaptchaImageResponse | undefined> {
    await Promise.allSettled(this.candidates.map((candidate) => candidate.pending));
    let total = 0;
    for (const candidate of this.candidates) {
      if (!candidate.bytes || candidate.bytes.length > MAX_PRENAVIGATION_AGGREGATE_BYTES - total) continue;
      total += candidate.bytes.length;
      if (candidate.url === image.resourceUrl) return { contentType: candidate.mime, contentLength: String(candidate.bytes.length), body: async () => candidate.bytes! };
    }
    return undefined;
  }

  capturedCount() { return this.candidates.filter((candidate) => Boolean(candidate.bytes)).length; }
}

/** Bounded, operator-free strategy: exact loaded response, then a browser-context-owned fetch, then element screenshot. */
export async function acquireCaptchaImage(input: CaptchaImageAcquisitionInput): Promise<RuntimeImage> {
  const value = { responseTimeoutMs: input.responseTimeoutMs ?? 2_000, resourceFetchTimeoutMs: input.resourceFetchTimeoutMs ?? 2_000, screenshotTimeoutMs: input.screenshotTimeoutMs ?? 5_000 };
  let responseBody: CaptchaAcquisitionOutcome = input.response ? "FAILED" : "UNAVAILABLE";
  let sameSessionResourceFetch: CaptchaAcquisitionOutcome = input.sameSessionResourceFetch ? "FAILED" : "NOT_ATTEMPTED";
  let sameSessionFailure: Error | undefined;
  if (input.response) {
    const length = Number(input.response.contentLength);
    if (input.response.contentLength && (!Number.isSafeInteger(length) || length < 1 || length > MAX_IMAGE_BYTES)) throw new Error(length > MAX_IMAGE_BYTES ? "REGISTRATION_RUNTIME_CAPTCHA_IMAGE_TOO_LARGE" : "REGISTRATION_RUNTIME_CAPTCHA_IMAGE_MIME_UNSUPPORTED");
    const mime = normalizedImageMime(input.response.contentType); if (!mime) throw new Error("REGISTRATION_RUNTIME_CAPTCHA_IMAGE_MIME_UNSUPPORTED");
    try { return artifact(input.candidate, await bounded(value.responseTimeoutMs, input.response.body()), mime, "RESPONSE_BODY", { responseBody: "SUCCEEDED", sameSessionResourceFetch: "NOT_ATTEMPTED", elementScreenshot: "NOT_ATTEMPTED" }); }
    catch (error) { const normalized = normalizedAcquisitionError(error, "response"); if (!recoverableResponseFailure(normalized)) throw normalized; responseBody = "UNAVAILABLE"; }
  }
  if (input.sameSessionResourceFetch) {
    try { const response = await bounded(value.resourceFetchTimeoutMs, input.sameSessionResourceFetch()); const mime = normalizedImageMime(response.mime); if (!mime) throw new Error("REGISTRATION_RUNTIME_CAPTCHA_IMAGE_MIME_UNSUPPORTED"); return artifact(input.candidate, response.bytes, mime, "SAME_SESSION_RESOURCE_FETCH", { responseBody, sameSessionResourceFetch: "SUCCEEDED", elementScreenshot: "NOT_ATTEMPTED" }); }
    catch (error) { const normalized = normalizedAcquisitionError(error, "resource"); if (!recoverableResourceFailure(normalized)) throw normalized; sameSessionResourceFetch = "FAILED"; sameSessionFailure = normalized; }
  }
  try { return artifact(input.candidate, await bounded(value.screenshotTimeoutMs, input.candidate.screenshot()), "image/png", "ELEMENT_SCREENSHOT", { responseBody, sameSessionResourceFetch, elementScreenshot: "SUCCEEDED" }); }
  catch (error) { const normalized = normalizedAcquisitionError(error, "screenshot"); if (sameSessionResourceFetch === "FAILED") throw sameSessionFailure ?? normalized; throw normalized; }
}

async function captchaImageCandidate(form: import("playwright").Locator, pageUrl: string, runtimeId: string, captchaControl: RuntimeControl): Promise<CaptchaImageCandidate> {
  const images = form.locator("img"), count = Math.min(await images.count(), 16), matches: Array<{ locator: import("playwright").Locator; details: Record<string, unknown>; resourceUrl: string }> = [];
  for (let index = 0; index < count; index += 1) {
    const image = images.nth(index), src = await image.getAttribute("src"), currentSrc = await currentImageSrc(image); const details = { index, src, currentSrc, srcset: await image.getAttribute("srcset"), id: await image.getAttribute("id"), name: await image.getAttribute("name"), className: await image.getAttribute("class"), alt: await image.getAttribute("alt"), challengeContainer: await captchaChallengeContainerIdentity(image), captchaControlIdentity: digest(captchaControl) };
    let resourceUrl: string; try { resourceUrl = new URL(currentSrc || src || "", pageUrl).toString(); } catch { continue; }
    if (/captcha|challenge|verify|code/iu.test(Object.values(details).filter(Boolean).join(" "))) matches.push({ locator: image, details, resourceUrl });
  }
  if (matches.length !== 1) throw new Error("REGISTRATION_RUNTIME_CAPTCHA_IMAGE_NOT_FOUND");
  const match = matches[0]!, identity = digest(match.details);
  return { imageIdentity: digest({ runtimeId, image: identity }), challengeIdentity: digest({ runtimeId, image: identity, resourceUrl: match.resourceUrl }), resourceUrl: match.resourceUrl, resourceUrlHash: digest({ resourceUrl: match.resourceUrl }), screenshot: () => match.locator.screenshot({ type: "png", timeout: 5_000 }) };
}

/** Playwright owns the cookie jar and redirect-free GET. No cookie, header, or session state crosses this boundary. */
export async function fetchCaptchaResourceInBrowserSession(context: BrowserContext, candidate: CaptchaImageCandidate, domain: string): Promise<{ bytes: Buffer; mime: string }> {
  let resourceUrl = candidate.resourceUrl;
  for (let redirectCount = 0; redirectCount <= MAX_CAPTCHA_RESOURCE_REDIRECTS; redirectCount += 1) {
    if (!sameDomainUrl(resourceUrl, domain)) throw new Error("REGISTRATION_RUNTIME_CAPTCHA_RESOURCE_HOST_BLOCKED");
    let response: APIResponse;
    try { response = await bounded(2_000, context.request.fetch(resourceUrl, { method: "GET", maxRedirects: 0, maxRetries: 0, timeout: 2_000 })); }
    catch (error) { throw fetchPhaseError(error, "HEADERS"); }
    if (response.url() !== resourceUrl) {
      if (!sameDomainUrl(response.url(), domain)) throw new Error("REGISTRATION_RUNTIME_CAPTCHA_RESOURCE_HOST_BLOCKED");
      throw new Error("REGISTRATION_RUNTIME_CAPTCHA_RESOURCE_REDIRECT_BLOCKED");
    }
    if (isRedirect(response.status())) {
      const location = response.headers()["location"];
      if (!location || redirectCount === MAX_CAPTCHA_RESOURCE_REDIRECTS) throw new Error("REGISTRATION_RUNTIME_CAPTCHA_RESOURCE_REDIRECT_BLOCKED");
      try { resourceUrl = new URL(location, resourceUrl).toString(); } catch { throw new Error("REGISTRATION_RUNTIME_CAPTCHA_RESOURCE_REDIRECT_BLOCKED"); }
      continue;
    }
    if (response.status() < 200 || response.status() >= 300) throw new Error("REGISTRATION_RUNTIME_CAPTCHA_RESOURCE_NOT_FOUND");
    const headers = response.headers(), contentLength = headers["content-length"], length = Number(contentLength);
    if (contentLength && (!Number.isSafeInteger(length) || length < 1 || length > MAX_IMAGE_BYTES)) throw new Error(length > MAX_IMAGE_BYTES ? "REGISTRATION_RUNTIME_CAPTCHA_IMAGE_TOO_LARGE" : "REGISTRATION_RUNTIME_CAPTCHA_IMAGE_MIME_UNSUPPORTED");
    const mime = normalizedImageMime(headers["content-type"]); if (!mime) throw new Error("REGISTRATION_RUNTIME_CAPTCHA_IMAGE_MIME_UNSUPPORTED");
    try { return { bytes: await bounded(2_000, response.body()), mime }; }
    catch (error) { throw fetchPhaseError(error, "BODY"); }
  }
  throw new Error("REGISTRATION_RUNTIME_CAPTCHA_RESOURCE_REDIRECT_BLOCKED");
}

/** This is a fixed DOM property projection on the selected element, never arbitrary page code. */
async function currentImageSrc(image: import("playwright").Locator) { return image.evaluate((node) => node instanceof HTMLImageElement ? node.currentSrc : ""); }
async function captchaChallengeContainerIdentity(image: import("playwright").Locator) { const container = image.locator("xpath=ancestor::*[contains(translate(@id, 'CAPTCHA', 'captcha'), 'captcha') or contains(translate(@class, 'CAPTCHA', 'captcha'), 'captcha') or contains(translate(@data-testid, 'CAPTCHA', 'captcha'), 'captcha')][1]"); if (!await container.count()) return null; return digest({ id: await container.getAttribute("id"), className: await container.getAttribute("class"), testId: await container.getAttribute("data-testid") }); }

function artifact(candidate: CaptchaImageCandidate, bytes: Buffer, mime: typeof IMAGE_MIME[number], acquisitionMethod: CaptchaImageAcquisitionMethod, acquisitionTrail: RuntimeImage["acquisitionTrail"]): RuntimeImage {
  if (!bytes.length) throw new Error("REGISTRATION_RUNTIME_CAPTCHA_IMAGE_NOT_FOUND"); if (bytes.length > MAX_IMAGE_BYTES) throw new Error("REGISTRATION_RUNTIME_CAPTCHA_IMAGE_TOO_LARGE");
  return { imageIdentity: candidate.imageIdentity, challengeIdentity: candidate.challengeIdentity, bytes, mime, acquisitionMethod, acquisitionTrail, resourceUrlHash: candidate.resourceUrlHash };
}
function capturedImageResponse(response: Response): CaptchaImageResponse { const headers = response.headers(); return { contentType: headers["content-type"], contentLength: headers["content-length"], body: () => response.body() }; }
function normalizedImageMime(value: string | undefined): typeof IMAGE_MIME[number] | null { const mime = value?.split(";", 1)[0]?.trim().toLowerCase(); return IMAGE_MIME.includes(mime as typeof IMAGE_MIME[number]) ? mime as typeof IMAGE_MIME[number] : null; }
function bounded<T>(timeoutMs: number, task: Promise<T>): Promise<T> { return new Promise<T>((resolve, reject) => { const timer = setTimeout(() => reject(new Error("registration_runtime_captcha_image_timeout")), timeoutMs); task.then((value) => { clearTimeout(timer); resolve(value); }, (error) => { clearTimeout(timer); reject(error); }); }); }
function normalizedAcquisitionError(error: unknown, source: "response" | "resource" | "screenshot"): Error { const message = String(error instanceof Error ? error.message : error); if (message.startsWith("REGISTRATION_RUNTIME_CAPTCHA_")) return new Error(message); if (/timeout|timed out|waiting for fonts/iu.test(message)) return new Error(source === "resource" ? "REGISTRATION_RUNTIME_CAPTCHA_RESOURCE_FETCH_TIMEOUT" : "REGISTRATION_RUNTIME_CAPTCHA_IMAGE_ACQUISITION_TIMEOUT"); return new Error(source === "resource" ? "REGISTRATION_RUNTIME_CAPTCHA_RESOURCE_NOT_FOUND" : "REGISTRATION_RUNTIME_CAPTCHA_IMAGE_NOT_FOUND"); }
function fetchPhaseError(error: unknown, phase: "HEADERS" | "BODY") { const message = String(error instanceof Error ? error.message : error); if (message.startsWith("REGISTRATION_RUNTIME_CAPTCHA_")) return new Error(message); return new Error(/timeout|timed out/iu.test(message) ? `REGISTRATION_RUNTIME_CAPTCHA_RESOURCE_FETCH_${phase}_TIMEOUT` : "REGISTRATION_RUNTIME_CAPTCHA_RESOURCE_NOT_FOUND"); }
function recoverableResponseFailure(error: Error) { return ["REGISTRATION_RUNTIME_CAPTCHA_IMAGE_ACQUISITION_TIMEOUT", "REGISTRATION_RUNTIME_CAPTCHA_IMAGE_NOT_FOUND"].includes(error.message); }
function recoverableResourceFailure(error: Error) { return ["REGISTRATION_RUNTIME_CAPTCHA_RESOURCE_FETCH_TIMEOUT", "REGISTRATION_RUNTIME_CAPTCHA_RESOURCE_FETCH_HEADERS_TIMEOUT", "REGISTRATION_RUNTIME_CAPTCHA_RESOURCE_FETCH_BODY_TIMEOUT", "REGISTRATION_RUNTIME_CAPTCHA_RESOURCE_NOT_FOUND"].includes(error.message); }

function captchaControlForPlan(plan: RegistrationBoundaryPlan, controls: RuntimeControl[]) {
  const field = [...plan.requiredFields, ...plan.optionalFields].find((value) => value.role === "CAPTCHA");
  const control = field && controls.find((value) => value.targetType === "field" && value.name === field.name && value.id === field.id && value.type === field.type && value.required === field.required && value.controlIndex === field.controlIndex);
  if (!control) throw new Error("REGISTRATION_RUNTIME_PLAN_MISMATCH");
  return control;
}
function isRedirect(status: number) { return [301, 302, 303, 307, 308].includes(status); }

function bindControls(plan: RegistrationBoundaryPlan, controls: RuntimeControl[], formIdentity: string): RegistrationRuntimeControlBinding[] {
  const expected = [...plan.requiredFields, ...plan.optionalFields].filter((field) => ["EMAIL", "LOGIN_IDENTIFIER", "PASSWORD", "PASSWORD_CONFIRMATION", "CAPTCHA"].includes(field.role)) as Array<RegistrationBoundaryPlan["requiredFields"][number]>;
  const bindings: RegistrationRuntimeControlBinding[] = expected.map((field) => {
    const runtime = controls.find((control) => control.targetType === "field" && control.name === field.name && control.id === field.id && control.type === field.type && control.controlIndex === field.controlIndex && control.required === field.required);
    if (!runtime) throw new Error("REGISTRATION_RUNTIME_PLAN_MISMATCH");
    const semanticRole = field.role as Exclude<SemanticRole, "SUBMIT">;
    const evidenceControlIdentity = digest({ name: field.name, id: field.id, type: field.type, required: field.required, controlIndex: field.controlIndex, references: field.evidenceReferenceIds });
    return { semanticRole, evidenceControlIdentity, runtimeLocatorIdentity: digest({ formIdentity, ...runtime }), formIdentity, bindingStatus: "BOUND" as const };
  });
  const submit = controls.filter((control) => control.targetType === "button" && control.type === "submit" && control.name === plan.registrationSurface.submit.name);
  if (submit.length !== 1) throw new Error("REGISTRATION_RUNTIME_PLAN_MISMATCH");
  bindings.push({ semanticRole: "SUBMIT", evidenceControlIdentity: digest(plan.registrationSurface.submit), runtimeLocatorIdentity: digest({ formIdentity, ...submit[0]! }), formIdentity, bindingStatus: "BOUND" });
  if (!["EMAIL", "LOGIN_IDENTIFIER", "PASSWORD", "PASSWORD_CONFIRMATION", "CAPTCHA", "SUBMIT"].every((role) => bindings.some((binding) => binding.semanticRole === role))) throw new Error("REGISTRATION_RUNTIME_PLAN_MISMATCH");
  return bindings.sort((left, right) => left.semanticRole.localeCompare(right.semanticRole));
}

function assertInput(input: RegistrationBrowserRuntimeInput) {
  const allowed = new Set(["domain", "authorityHash", "registrationPlan", "expectedRegistrationPlanHash", "expectedPolicyRevision", "asOf", "executionAttemptId", "approvalConsumptionId"]);
  if (!input || Object.keys(input).some((key) => !allowed.has(key)) || !domain(input.domain) || !hash(input.authorityHash) || !hash(input.expectedRegistrationPlanHash) || input.expectedPolicyRevision !== REGISTRATION_BROWSER_RUNTIME_POLICY_REVISION || !date(input.asOf) || input.registrationPlan?.status !== "DECLARATIVE_ONLY" || input.registrationPlan.domain !== input.domain || input.registrationPlan.planHash !== input.expectedRegistrationPlanHash || !sameDomainUrl(input.registrationPlan.registrationSurface.url, input.domain) || !sameDomainUrl(input.registrationPlan.registrationSurface.action, input.domain) || input.registrationPlan.registrationSurface.method !== "POST" || ![input.executionAttemptId, input.approvalConsumptionId].every((value) => value === undefined || /^[A-Za-z0-9_-]{1,160}$/u.test(value))) throw new Error("registration_browser_runtime_input_invalid");
  return { ...input, domain: input.domain.toLowerCase() };
}
function exactUrl(left: string, right: string) { try { const a = new URL(left), b = new URL(right); a.hash = ""; b.hash = ""; return a.toString() === b.toString(); } catch { return false; } }
function sameDomainUrl(value: string, domain: string) { try { const url = new URL(value); return ["http:", "https:"].includes(url.protocol) && !url.username && !url.password && url.hostname.toLowerCase() === domain.toLowerCase(); } catch { return false; } }
function safeId(value: string | null) { return value && /^[A-Za-z0-9_.:[\]-]{1,120}$/u.test(value) ? value : null; }
function date(value: string) { const result = new Date(value); return Number.isNaN(result.getTime()) ? null : result; }
function domain(value: unknown): value is string { return typeof value === "string" && /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/iu.test(value); }
function hash(value: unknown): value is string { return typeof value === "string" && /^[a-f0-9]{64}$/u.test(value); }
function digest(value: unknown) { return createHash("sha256").update(stableSerialize(value)).digest("hex"); }
function freeze<T>(value: T): T { if (value && typeof value === "object" && !Object.isFrozen(value)) { Object.freeze(value); for (const child of Object.values(value as Record<string, unknown>)) freeze(child); } return value; }
