import { describe, expect, it, vi } from "vitest";
import { createServer } from "node:http";
import { acquireCaptchaImage, fetchCaptchaResourceInBrowserSession, PlatformRegistrationBrowserRuntimeService, PlaywrightRegistrationBrowserRuntimeDriver, PreNavigationCaptchaResponseCapture, REGISTRATION_BROWSER_RUNTIME_POLICY_REVISION, isRegistrationCaptchaChallengeCurrent } from "./platform-registration-browser-runtime.service";

const domain = "example.test", authorityHash = "a".repeat(64), planHash = "b".repeat(64), snapshotHash = "c".repeat(64);
const asOf = "2026-08-10T10:00:00.000Z";
const plan = () => ({ schemaVersion: "registration-boundary-plan-v1", status: "DECLARATIVE_ONLY", domain, authorityStateHash: "d".repeat(64), snapshotHash, registrationFormIdentity: { url: `https://${domain}/register`, formIndex: 0, formEvidenceReferenceIds: ["form"], controlEvidenceReferenceIds: ["control"] }, registrationSurface: { url: `https://${domain}/register`, method: "POST", action: `https://${domain}/register`, formIndex: 0, submit: { name: "submit", type: "submit", evidenceReferenceIds: ["submit"] } }, requiredFields: [field("email", "email", "EMAIL", 0), field("login", "text", "LOGIN_IDENTIFIER", 1), field("password", "password", "PASSWORD", 2), field("password_confirmation", "password", "PASSWORD_CONFIRMATION", 3), field("captcha", "text", "CAPTCHA", 4)], optionalFields: [], mailboxRequirement: {}, secretRequirements: [], captchaRequirement: {}, consentRequirements: [], mutationBoundary: {}, postSubmitEvidenceRequirements: [], verificationRequirement: "VERIFICATION_POSSIBLE", identifierBindingRequirement: {}, confirmationReceiptRequirement: {}, accountLifecycle: {}, executionAllowed: false, planHash }) as any;
function field(name: string, type: string, role: string, controlIndex: number) { return { name, id: null, type, role, required: true, controlIndex, evidenceReferenceIds: [`${name}-evidence`] }; }
function observation(overrides: Record<string, unknown> = {}) { return { finalUrl: `https://${domain}/register`, formAction: `https://${domain}/register`, controls: [...plan().requiredFields.map((value: any) => ({ tag: "input", type: value.type, name: value.name, id: value.id, required: true, controlIndex: value.controlIndex, targetType: "field" })), { tag: "input", type: "submit", name: "submit", id: null, required: false, controlIndex: 5, targetType: "button" }], image: { imageIdentity: "image", challengeIdentity: "challenge", resourceUrlHash: "resource", acquisitionMethod: "RESPONSE_BODY", bytes: Buffer.from("png"), mime: "image/png" }, browserContextIdentity: "fresh-context", counters: { contexts: 1, navigations: 1, imageArtifacts: 1 }, ...overrides }; }
function harness(enabled = true, value = observation()) { const service = new PlatformRegistrationBrowserRuntimeService({ enabled: vi.fn(() => enabled) } as any); const inspect = vi.fn(async () => ({ observation: value, challengeFresh: vi.fn(async () => true), close: vi.fn(async () => undefined) })); (service as any).driver = { open: inspect }; return { service, inspect }; }
function input(overrides: Record<string, unknown> = {}) { return { domain, authorityHash, registrationPlan: plan(), expectedRegistrationPlanHash: planHash, expectedPolicyRevision: REGISTRATION_BROWSER_RUNTIME_POLICY_REVISION, asOf, ...overrides } as any; }
function apiResponse(input: { status?: number; url?: string; headers?: Record<string, string>; contentType?: string; contentLength?: string; body?: Buffer }) { const headers = { ...(input.contentType ? { "content-type": input.contentType } : {}), ...(input.contentLength ? { "content-length": input.contentLength } : {}), ...input.headers }; return { status: () => input.status ?? 200, url: () => input.url ?? "https://example.test/captcha.png", headers: () => headers, body: async () => input.body ?? Buffer.alloc(0) }; }
function browserImageResponse(input: { url?: string; mime?: string; method?: string; type?: string; bytes?: Buffer; body?: () => Promise<Buffer> }) { return { url: () => input.url ?? "https://example.test/captcha.png", headers: () => ({ "content-type": input.mime ?? "image/png", "content-length": String((input.bytes ?? Buffer.from("image")).length) }), request: () => ({ method: () => input.method ?? "GET", resourceType: () => input.type ?? "image" }), body: input.body ?? (async () => input.bytes ?? Buffer.from("image")) }; }

describe("registration browser runtime", () => {
  const candidate = (screenshot: () => Promise<Buffer> = async () => Buffer.from("screenshot")) => ({ imageIdentity: "image", challengeIdentity: "challenge", resourceUrl: "https://example.test/captcha.png", resourceUrlHash: "resource", screenshot });

  it("prioritizes exact loaded response bytes over every fallback", async () => { const screenshot = vi.fn(async () => Buffer.from("screenshot")); const fetch = vi.fn(async () => ({ bytes: Buffer.from("fetch"), mime: "image/png" })); const result = await acquireCaptchaImage({ candidate: candidate(screenshot), response: { contentType: "image/png", contentLength: "4", body: async () => Buffer.from("body") }, sameSessionResourceFetch: fetch }); expect(result.acquisitionMethod).toBe("RESPONSE_BODY"); expect(result.bytes.toString()).toBe("body"); expect(fetch).not.toHaveBeenCalled(); expect(screenshot).not.toHaveBeenCalled(); });
  it("uses the supplied browser-session resource seam before screenshot", async () => { const screenshot = vi.fn(async () => Buffer.from("screenshot")); const result = await acquireCaptchaImage({ candidate: candidate(screenshot), sameSessionResourceFetch: async () => ({ bytes: Buffer.from("fetch"), mime: "image/jpeg" }) }); expect(result.acquisitionMethod).toBe("SAME_SESSION_RESOURCE_FETCH"); expect(result.mime).toBe("image/jpeg"); expect(screenshot).not.toHaveBeenCalled(); });
  it("uses element screenshot only when no exact browser response or session fetch is available", async () => { const screenshot = vi.fn(async () => Buffer.from("screenshot")); const result = await acquireCaptchaImage({ candidate: candidate(screenshot) }); expect(result.acquisitionMethod).toBe("ELEMENT_SCREENSHOT"); expect(screenshot).toHaveBeenCalledOnce(); });
  it.each(["image/png", "image/jpeg", "image/gif", "image/webp"])("validates response MIME %s", async (contentType) => await expect(acquireCaptchaImage({ candidate: candidate(), response: { contentType, contentLength: "1", body: async () => Buffer.from("x") } })).resolves.toMatchObject({ mime: contentType }));
  it.each([
    ["unsupported MIME", { contentType: "image/svg+xml", contentLength: "1", body: async () => Buffer.from("x") }, "REGISTRATION_RUNTIME_CAPTCHA_IMAGE_MIME_UNSUPPORTED"],
    ["too large header", { contentType: "image/png", contentLength: "9000001", body: async () => Buffer.from("x") }, "REGISTRATION_RUNTIME_CAPTCHA_IMAGE_TOO_LARGE"],
    ["too large body", { contentType: "image/png", contentLength: undefined, body: async () => Buffer.alloc(9_000_001) }, "REGISTRATION_RUNTIME_CAPTCHA_IMAGE_TOO_LARGE"],
  ])("normalizes %s", async (_name, response, error) => await expect(acquireCaptchaImage({ candidate: candidate(), response, responseTimeoutMs: 1 })).rejects.toThrow(error));
  it("continues from an unavailable response body to the same-session strategy", async () => {
    const fetch = vi.fn(async () => ({ bytes: Buffer.from("session"), mime: "image/png" }));
    const result = await acquireCaptchaImage({ candidate: candidate(), response: { contentType: "image/png", contentLength: "1", body: () => new Promise<Buffer>(() => undefined) }, sameSessionResourceFetch: fetch, responseTimeoutMs: 1 });
    expect(result).toMatchObject({ acquisitionMethod: "SAME_SESSION_RESOURCE_FETCH", acquisitionTrail: { responseBody: "UNAVAILABLE", sameSessionResourceFetch: "SUCCEEDED", elementScreenshot: "NOT_ATTEMPTED" } }); expect(fetch).toHaveBeenCalledOnce();
  });
  it("normalizes screenshot Playwright timeout without exposing raw text", async () => await expect(acquireCaptchaImage({ candidate: candidate(async () => { throw new Error("locator.screenshot: Timeout waiting for fonts"); }) })).rejects.toThrow("REGISTRATION_RUNTIME_CAPTCHA_IMAGE_ACQUISITION_TIMEOUT"));
  it("binds artifact identity to the exact challenge resource rather than unrelated page image", async () => { const left = await acquireCaptchaImage({ candidate: candidate(), response: { contentType: "image/png", contentLength: "1", body: async () => Buffer.from("x") } }); const right = await acquireCaptchaImage({ candidate: { ...candidate(), imageIdentity: "other", challengeIdentity: "other-challenge", resourceUrl: "https://example.test/logo.png", resourceUrlHash: "other-resource" }, response: { contentType: "image/png", contentLength: "1", body: async () => Buffer.from("x") } }); expect(left.challengeIdentity).not.toEqual(right.challengeIdentity); expect(left.resourceUrlHash).not.toEqual(right.resourceUrlHash); });
  it("uses only the browser-context request API for an exact same-origin GET", async () => {
    const fetch = vi.fn(async () => apiResponse({ body: Buffer.from("image"), contentType: "image/png" })); const context = { request: { fetch } };
    await expect(fetchCaptchaResourceInBrowserSession(context as any, candidate(), domain)).resolves.toEqual({ bytes: Buffer.from("image"), mime: "image/png" });
    expect(fetch).toHaveBeenCalledWith("https://example.test/captcha.png", { method: "GET", maxRedirects: 0, maxRetries: 0, timeout: 2_000 });
  });
  it("captures an image response before DOM resource matching and later returns only the exact response", async () => {
    const capture = new PreNavigationCaptchaResponseCapture(domain); capture.observe(browserImageResponse({ url: "https://example.test/logo.png", bytes: Buffer.from("logo") }) as any); capture.observe(browserImageResponse({ bytes: Buffer.from("captcha") }) as any);
    const exact = await capture.exact(candidate()); expect(exact).toBeDefined(); expect(await exact!.body()).toEqual(Buffer.from("captcha")); expect(capture.capturedCount()).toBe(2);
  });
  it("does not manufacture a response when the listener was installed too late", async () => {
    const capture = new PreNavigationCaptchaResponseCapture(domain); await expect(capture.exact(candidate())).resolves.toBeUndefined();
  });
  it("rejects unrelated, non-image, and non-GET pre-navigation responses", async () => {
    const capture = new PreNavigationCaptchaResponseCapture(domain); capture.observe(browserImageResponse({ url: "https://other.test/captcha.png" }) as any); capture.observe(browserImageResponse({ type: "document" }) as any); capture.observe(browserImageResponse({ method: "POST" }) as any); capture.observe(browserImageResponse({ mime: "image/svg+xml" }) as any);
    await expect(capture.exact(candidate())).resolves.toBeUndefined(); expect(capture.capturedCount()).toBe(0);
  });
  it("bounds pre-navigation candidate capture and never calls the secondary fetch after a matching response succeeds", async () => {
    const capture = new PreNavigationCaptchaResponseCapture(domain); for (let index = 0; index < 6; index += 1) capture.observe(browserImageResponse({ url: `https://example.test/image-${index}.png` }) as any); expect(capture.capturedCount()).toBeLessThanOrEqual(4);
    const fetch = vi.fn(async () => ({ bytes: Buffer.from("fetch"), mime: "image/png" })); const exact = new PreNavigationCaptchaResponseCapture(domain); exact.observe(browserImageResponse({ bytes: Buffer.from("captured") }) as any); const response = await exact.exact(candidate()); const result = await acquireCaptchaImage({ candidate: candidate(), response, sameSessionResourceFetch: fetch }); expect(result.acquisitionMethod).toBe("RESPONSE_BODY"); expect(fetch).not.toHaveBeenCalled();
  });
  it("drops a pre-navigation response whose body is unavailable and permits the typed fallback", async () => {
    const capture = new PreNavigationCaptchaResponseCapture(domain); capture.observe(browserImageResponse({ body: () => Promise.reject(new Error("closed")) }) as any); await expect(capture.exact(candidate())).resolves.toBeUndefined();
  });
  it("rejects a resource outside the exact browser host before a request", async () => {
    const fetch = vi.fn(); const context = { request: { fetch } };
    await expect(fetchCaptchaResourceInBrowserSession(context as any, { ...candidate(), resourceUrl: "https://other.test/captcha.png" }, domain)).rejects.toThrow("REGISTRATION_RUNTIME_CAPTCHA_RESOURCE_HOST_BLOCKED"); expect(fetch).not.toHaveBeenCalled();
  });
  it("follows only a bounded same-origin redirect without exporting headers or cookies", async () => {
    const fetch = vi.fn().mockResolvedValueOnce(apiResponse({ status: 302, headers: { location: "/captcha-next.png" } })).mockResolvedValueOnce(apiResponse({ url: "https://example.test/captcha-next.png", body: Buffer.from("next"), contentType: "image/gif" })); const context = { request: { fetch } };
    await expect(fetchCaptchaResourceInBrowserSession(context as any, candidate(), domain)).resolves.toEqual({ bytes: Buffer.from("next"), mime: "image/gif" });
    expect(fetch).toHaveBeenCalledTimes(2); expect(fetch.mock.calls.flatMap((call) => Object.keys(call[1] ?? {}))).not.toContain("headers");
  });
  it("rejects a redirect that leaves the browser host", async () => {
    const fetch = vi.fn(async () => apiResponse({ status: 302, headers: { location: "https://other.test/captcha.png" } })); const context = { request: { fetch } };
    await expect(fetchCaptchaResourceInBrowserSession(context as any, candidate(), domain)).rejects.toThrow("REGISTRATION_RUNTIME_CAPTCHA_RESOURCE_HOST_BLOCKED"); expect(fetch).toHaveBeenCalledOnce();
  });
  it.each(["image/png", "image/jpeg", "image/gif", "image/webp"])("accepts same-session resource MIME %s", async (contentType) => {
    const context = { request: { fetch: vi.fn(async () => apiResponse({ body: Buffer.from("image"), contentType })) } };
    await expect(fetchCaptchaResourceInBrowserSession(context as any, candidate(), domain)).resolves.toMatchObject({ mime: contentType });
  });
  it.each([
    ["unsupported MIME", apiResponse({ body: Buffer.from("image"), contentType: "image/svg+xml" }), "REGISTRATION_RUNTIME_CAPTCHA_IMAGE_MIME_UNSUPPORTED"],
    ["too large", apiResponse({ body: Buffer.alloc(1), contentType: "image/png", contentLength: "9000001" }), "REGISTRATION_RUNTIME_CAPTCHA_IMAGE_TOO_LARGE"],
    ["headers timeout", null, "REGISTRATION_RUNTIME_CAPTCHA_RESOURCE_FETCH_HEADERS_TIMEOUT"]
  ])("normalizes same-session %s failures", async (_name, response, error) => {
    const context = { request: { fetch: vi.fn(() => response ? Promise.resolve(response) : new Promise(() => undefined)) } };
    await expect(fetchCaptchaResourceInBrowserSession(context as any, candidate(), domain)).rejects.toThrow(error);
  });
  it("distinguishes a body-read timeout after headers from a headers timeout", async () => {
    const context = { request: { fetch: vi.fn(async () => ({ ...apiResponse({ contentType: "image/png", contentLength: "1" }), body: () => new Promise<Buffer>(() => undefined) })) } };
    await expect(fetchCaptchaResourceInBrowserSession(context as any, candidate(), domain)).rejects.toThrow("REGISTRATION_RUNTIME_CAPTCHA_RESOURCE_FETCH_BODY_TIMEOUT");
  });
  it("fails closed under its distinct feature flag before a browser context exists", async () => { const { service, inspect } = harness(false); await expect(service.inspect(input())).rejects.toThrow("registration_browser_execution_disabled"); expect(inspect).not.toHaveBeenCalled(); });

  it("creates only a provenance-bound no-mutation same-session image runtime result", async () => {
    const { service, inspect } = harness(); const result = await service.inspect(input({ executionAttemptId: "attempt-1", approvalConsumptionId: "consumption-1" }));
    expect(inspect).toHaveBeenCalledOnce(); expect(result).toMatchObject({ domain, authorityHash, registrationPlanHash: planHash, mutationPerformed: false, submissionPerformed: false, counters: { browserContexts: 1, browserNavigations: 1, imageArtifacts: 1, solverCalls: 0, formFills: 0, registrationSubmissions: 0, httpOperations: 0, aiCalls: 0, credentialReads: 0 }, captcha: { type: "IMAGE_CAPTCHA", imageMime: "image/png", imageBytes: 3, sameSessionBound: true, lifecycle: "EPHEMERAL_SAME_SESSION" }, session: { executionAttemptId: "attempt-1", approvalConsumptionId: "consumption-1" } });
    expect(result.formBinding.controls.map((value) => value.semanticRole)).toEqual(["CAPTCHA", "EMAIL", "LOGIN_IDENTIFIER", "PASSWORD", "PASSWORD_CONFIRMATION", "SUBMIT"]); expect(Object.isFrozen(result)).toBe(true); expect(Object.isFrozen(result.captcha)).toBe(true);
  });

  it.each([
    ["plan action drift", observation({ formAction: `https://${domain}/other` }), "REGISTRATION_RUNTIME_PLAN_MISMATCH"],
    ["missing semantic control", observation({ controls: observation().controls.slice(1) }), "REGISTRATION_RUNTIME_PLAN_MISMATCH"],
    ["unknown image MIME", observation({ image: { imageIdentity: "image", bytes: Buffer.from("x"), mime: "image/svg+xml" } }), "registration_runtime_captcha_artifact_invalid"],
    ["oversized image", observation({ image: { imageIdentity: "image", bytes: Buffer.alloc(9_000_001), mime: "image/png" } }), "registration_runtime_captcha_artifact_invalid"]
  ])("fails closed on %s", async (_name, value, error) => { const { service } = harness(true, value); await expect(service.inspect(input())).rejects.toThrow(error); });

  it("changes the challenge fingerprint when the same session observes a refreshed image", async () => {
    const first = harness(true, observation()); const second = harness(true, observation({ image: { imageIdentity: "image", bytes: Buffer.from("new-png"), mime: "image/png" } }));
    const [left, right] = await Promise.all([first.service.inspect(input()), second.service.inspect(input())]);
    expect(left.captcha.imageArtifactHash).not.toEqual(right.captcha.imageArtifactHash); expect(left.captcha.challengeFingerprint).not.toEqual(right.captcha.challengeFingerprint);
  });

  it.each(["url", "selector", "provider", "image", "email", "password", "approval", "captchaAnswer"])("rejects an operator-supplied %s", async (key) => { const { service } = harness(); await expect(service.inspect(input({ [key]: "operator-value" }))).rejects.toThrow("registration_browser_runtime_input_invalid"); });

  it.each(["image/png", "image/jpeg", "image/gif", "image/webp"] as const)("accepts supported CAPTCHA MIME %s", async (mime) => { const { service } = harness(true, observation({ image: { imageIdentity: "image", bytes: Buffer.from("bytes"), mime } })); await expect(service.inspect(input())).resolves.toMatchObject({ captcha: { imageMime: mime } }); });

  it.each(["EMAIL", "LOGIN_IDENTIFIER", "PASSWORD", "PASSWORD_CONFIRMATION", "CAPTCHA", "SUBMIT"] as const)("binds required semantic role %s", async (role) => { const { service } = harness(); const result = await service.inspect(input()); expect(result.formBinding.controls.find((binding) => binding.semanticRole === role)?.bindingStatus).toBe("BOUND"); });

  it.each([
    ["invalid domain", { domain: "invalid" }], ["invalid authority hash", { authorityHash: "bad" }], ["invalid plan hash", { expectedRegistrationPlanHash: "bad" }], ["wrong policy", { expectedPolicyRevision: "wrong" }], ["invalid time", { asOf: "not-a-date" }], ["plan status", { registrationPlan: { ...plan(), status: "OTHER" } }], ["plan domain", { registrationPlan: { ...plan(), domain: "other.test" } }], ["plan identity", { registrationPlan: { ...plan(), planHash: "e".repeat(64) } }], ["non-post plan", { registrationPlan: { ...plan(), registrationSurface: { ...plan().registrationSurface, method: "GET" } } }], ["external navigation", { registrationPlan: { ...plan(), registrationSurface: { ...plan().registrationSurface, url: "https://other.test/register" } } }], ["external action", { registrationPlan: { ...plan(), registrationSurface: { ...plan().registrationSurface, action: "https://other.test/register" } } }], ["bad execution attempt seam", { executionAttemptId: "space invalid" }], ["bad approval consumption seam", { approvalConsumptionId: "space invalid" }]
  ])("fails closed for %s", async (_name, change) => { const { service, inspect } = harness(); await expect(service.inspect(input(change))).rejects.toThrow("registration_browser_runtime_input_invalid"); expect(inspect).not.toHaveBeenCalled(); });

  it("detects a stale challenge from the same runtime", async () => { const first = await harness().service.inspect(input()); const fresh = await harness(true, observation({ image: { imageIdentity: "image", bytes: Buffer.from("changed"), mime: "image/png" } })).service.inspect(input()); expect(isRegistrationCaptchaChallengeCurrent({ prior: first, current: first })).toBe(true); expect(isRegistrationCaptchaChallengeCurrent({ prior: first, current: fresh })).toBe(false); });

  it("is deterministic for identical durable lineage and runtime observation", async () => { const left = await harness().service.inspect(input()); const right = await harness().service.inspect(input()); expect(left.resultHash).toBe(right.resultHash); expect(left.executionRuntimeId).toBe(right.executionRuntimeId); });

  it("keeps the opaque browser session for future same-session composition until explicit cleanup", async () => { const { service } = harness(); const session = await service.open(input()); expect(await session.challengeFresh()).toBe(true); await session.close(); expect(await session.challengeFresh()).toBe(false); });

  it.each(["solverCalls", "formFills", "registrationSubmissions", "httpOperations", "aiCalls", "credentialReads"] as const)("reports zero %s in the browser-only validation", async (counter) => { const result = await harness().service.inspect(input()); expect(result.counters[counter]).toBe(0); });

  it.skip("runs the local same-session fixture without a fill or submit (the desktop sandbox cannot run its Playwright child process)", async () => {
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M/wHwAF/gL+eKj2WQAAAABJRU5ErkJggg==", "base64");
    const server = createServer((request, response) => {
      if (request.url === "/captcha.png") { response.writeHead(200, { "content-type": "image/png" }); response.end(png); return; }
      response.writeHead(200, { "content-type": "text/html" }); response.end('<form method="post" action="/register"><input name="email" type="email" required><input name="login" required><input name="password" type="password" required><input name="password_confirmation" type="password" required><input name="captcha" required><img id="captcha-image" src="/captcha.png" alt="captcha code"><input name="submit" type="submit"></form>');
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address(); if (!address || typeof address === "string") throw new Error("fixture_server_missing"); const base = `http://127.0.0.1:${address.port}`;
    const fixturePlan = plan(); fixturePlan.domain = "127.0.0.1"; fixturePlan.registrationSurface.url = `${base}/register`; fixturePlan.registrationSurface.action = `${base}/register`; fixturePlan.registrationFormIdentity.url = `${base}/register`;
    try {
      const runtime = await new PlaywrightRegistrationBrowserRuntimeDriver().open({ domain: "127.0.0.1", plan: fixturePlan, executionRuntimeId: "fixture-runtime" }); const observed = runtime.observation;
      try { expect(observed.counters).toEqual({ contexts: 1, navigations: 1, imageArtifacts: 1 }); expect(observed.image.mime).toBe("image/png"); expect(observed.image.bytes.length).toBeGreaterThan(0); expect(observed.controls).toHaveLength(6); } finally { await runtime.close(); }
    } finally { await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())); }
  }, 30_000);
});
