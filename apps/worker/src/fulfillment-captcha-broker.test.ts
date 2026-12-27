import { describe, expect, it, vi } from "vitest";
import { CaptchaSolveError } from "./captcha-client";
import {
  classifyCaptchaHydrationRequestShape,
  inspectFulfillmentCaptchaContract,
  ProductionCaptchaChallengeExecutor,
} from "./captcha-challenge-executor";
import { PlaywrightStepError } from "./scenarios/playwright-steps";

function legacyCaptchaHarness(config: any, dependencies: any = {}) {
  const executor = new ProductionCaptchaChallengeExecutor(config, dependencies) as any;
  const solveCurrent = executor.solveCurrent.bind(executor);
  executor.armApplyGuard = vi.fn(async () => ({
    sealReads: vi.fn(async () => true),
    beginProviderWait: vi.fn(async () => true),
    finishProviderWait: vi.fn(async () => true),
    beginApply: vi.fn(async () => true),
    allowProviderVerification: vi.fn(),
    closeProviderVerification: vi.fn(),
    effect: vi.fn(async () => false),
    release: vi.fn(async () => false),
  }));
  executor.preProviderGuardClean = vi.fn(async () => true);
  executor.pendingTrackedReadCount = vi.fn(() => 0);
  executor.inspectCurrent = (page: any) => inspectFulfillmentCaptchaContract(
    page,
    dependencies.discover,
    config.recaptchaClickEnabled === true,
  );
  executor.solveCurrent = (...args: unknown[]) => {
    args[10] = config.recaptchaClickEnabled === true;
    return solveCurrent(...args);
  };
  return executor;
}

describe("canonical fulfillment CAPTCHA broker", () => {
  it("accepts a CAPTCHA-shaped hydration payload without treating site/page fields as credentials", () => {
    const input = {
      method: "POST", resourceType: "xhr", navigation: false, frame: "main" as const,
      pageOrigin: "https://blog-fixture-a.example", requestUrl: "https://blog-fixture-a.example/captcha/hydrate",
      requestOrigin: "https://blog-fixture-a.example", requestPath: "/captcha/hydrate", queryKeys: [],
      body: Buffer.from("site=blog-fixture-a.example&pageurl=%2Fsignup&challenge=one"),
      headers: { "content-type": "application/x-www-form-urlencoded;charset=UTF-8", "x-requested-with": "XMLHttpRequest" },
      bindingHash: `sha256:${"a".repeat(64)}`,
      formActionTarget: "https://blog-fixture-a.example/signup",
    };
    const result = classifyCaptchaHydrationRequestShape(input);
    expect(result.rejection).toBeNull();
    expect(result.structure).toContain("form:challenge,pageurl,site");
    expect(result.projection).toMatchObject({ fieldClass: "captcha", contentType: "form", bodyKeyCount: 3, origin: "same" });
    expect(JSON.stringify(result.projection)).not.toContain("blog-fixture-a.example");
    expect(JSON.stringify(result.projection)).not.toContain("challenge=one");
  });

  it("accepts the standard Chromium XHR headers on an otherwise proven hydration request", () => {
    const result = classifyCaptchaHydrationRequestShape({
      method: "POST", resourceType: "xhr", navigation: false, frame: "main",
      pageOrigin: "https://blog-fixture-a.example", requestUrl: "https://blog-fixture-a.example/captcha/hydrate",
      requestOrigin: "https://blog-fixture-a.example", requestPath: "/captcha/hydrate", queryKeys: [],
      body: Buffer.from("challenge=one"),
      headers: {
        accept: "*/*",
        "accept-language": "en-US,en;q=0.9",
        "content-type": "application/x-www-form-urlencoded",
        origin: "https://blog-fixture-a.example",
        referer: "https://blog-fixture-a.example/signup",
        "sec-ch-ua": "browser",
        "sec-ch-ua-mobile": "?0",
        "sec-ch-ua-platform": "Linux",
        "user-agent": "browser",
        "x-requested-with": "XMLHttpRequest",
      },
      bindingHash: `sha256:${"c".repeat(64)}`,
      formActionTarget: "https://blog-fixture-a.example/signup",
    });
    expect(result.rejection).toBeNull();
    expect(result.projection).toMatchObject({ headerClass: "safe", headerCount: 10 });
    expect(result.structure).toContain("headers:accept,accept-language,content-type,origin,referer,sec-ch-ua,sec-ch-ua-mobile,sec-ch-ua-platform,user-agent,x-requested-with");
  });

  it.each(["authorization", "cookie", "x-csrf-token", "x-secret"])("keeps %s outside the automatic hydration boundary", (header) => {
    const result = classifyCaptchaHydrationRequestShape({
      method: "POST", resourceType: "xhr", navigation: false, frame: "main",
      pageOrigin: "https://blog-fixture-a.example", requestUrl: "https://blog-fixture-a.example/captcha/hydrate",
      requestOrigin: "https://blog-fixture-a.example", requestPath: "/captcha/hydrate", queryKeys: [],
      body: Buffer.from("challenge=one"),
      headers: { "content-type": "application/x-www-form-urlencoded", [header]: "redacted" },
      bindingHash: `sha256:${"d".repeat(64)}`,
      formActionTarget: "https://blog-fixture-a.example/signup",
    });
    expect(result.rejection).toBe("FORBIDDEN_HEADER");
    expect(result.projection).toMatchObject({ headerClass: "forbidden" });
    expect(JSON.stringify(result.projection)).not.toContain("redacted");
  });

  it("admits only the browser-managed Cookie under a proven fresh-registration context", () => {
    const base = {
      method: "POST", resourceType: "xhr", navigation: false, frame: "main" as const,
      pageOrigin: "https://blog-fixture-a.example", requestUrl: "https://blog-fixture-a.example/captcha/hydrate",
      requestOrigin: "https://blog-fixture-a.example", requestPath: "/captcha/hydrate", queryKeys: [] as string[],
      body: Buffer.from("challenge=one"), bindingHash: `sha256:${"d".repeat(64)}`,
      formActionTarget: "https://blog-fixture-a.example/signup",
      sessionCookiePolicy: { kind: "fresh-registration" as const, emptyContextProven: true as const },
    };
    const admitted = classifyCaptchaHydrationRequestShape({
      ...base,
      headers: { "content-type": "application/x-www-form-urlencoded", cookie: "session-secret" },
    });
    expect(admitted.rejection).toBeNull();
    expect(admitted.projection).toMatchObject({ headerClass: "safe", sessionCookie: "fresh-registration" });
    expect(admitted.structure).toContain("session-cookie:fresh-registration");
    expect(JSON.stringify(admitted.projection)).not.toContain("session-secret");

    for (const header of ["cookie2", "set-cookie", "authorization", "x-csrf-token", "x-secret"]) {
      const rejected = classifyCaptchaHydrationRequestShape({
        ...base,
        headers: { "content-type": "application/x-www-form-urlencoded", cookie: "session-secret", [header]: "secret" },
      });
      expect(rejected.rejection).toBe("FORBIDDEN_HEADER");
      expect(rejected.projection).toMatchObject({ headerClass: "forbidden" });
      expect(rejected.projection.sessionCookie).toBeUndefined();
      expect(JSON.stringify(rejected.projection)).not.toContain("session-secret");
    }
  });

  it.each([
    ["accept-encoding", "standard"],
    ["x-xsrf-token", "csrf"],
    ["x-csrftoken", "csrf"],
    ["proxy-authorization", "auth"],
    ["set-cookie", "cookie"],
    ["x-internal-route", "custom"],
  ] as const)("classifies forbidden %s headers without retaining their values", (header, kind) => {
    const result = classifyCaptchaHydrationRequestShape({
      method: "POST", resourceType: "xhr", navigation: false, frame: "main",
      pageOrigin: "https://blog-fixture-a.example", requestUrl: "https://blog-fixture-a.example/captcha/hydrate",
      requestOrigin: "https://blog-fixture-a.example", requestPath: "/captcha/hydrate", queryKeys: [],
      body: Buffer.from("challenge=one"), headers: { "content-type": "application/x-www-form-urlencoded", [header]: "very-secret-header-value" },
      bindingHash: `sha256:${"f".repeat(64)}`, formActionTarget: "https://blog-fixture-a.example/signup",
    });
    expect(result.projection).toMatchObject({ headerClass: "forbidden", forbiddenHeaderKinds: [kind] });
    expect(JSON.stringify(result.projection)).not.toContain(header);
    expect(JSON.stringify(result.projection)).not.toContain("very-secret-header-value");
  });

  it("emits each forbidden header class once in canonical order", () => {
    const result = classifyCaptchaHydrationRequestShape({
      method: "POST", resourceType: "xhr", navigation: false, frame: "main",
      pageOrigin: "https://blog-fixture-a.example", requestUrl: "https://blog-fixture-a.example/captcha/hydrate",
      requestOrigin: "https://blog-fixture-a.example", requestPath: "/captcha/hydrate", queryKeys: [],
      body: Buffer.from("challenge=one"), headers: {
        "x-internal-route": "custom-secret", cookie: "cookie-secret", authorization: "auth-secret",
        "x-csrf-token": "csrf-secret", "accept-encoding": "gzip",
      }, bindingHash: `sha256:${"1".repeat(64)}`, formActionTarget: "https://blog-fixture-a.example/signup",
    });
    expect(result.projection.forbiddenHeaderKinds).toEqual(["standard", "csrf", "auth", "cookie", "custom"]);
    expect(JSON.stringify(result.projection)).not.toMatch(/custom-secret|cookie-secret|auth-secret|csrf-secret|x-internal-route|x-csrf-token/iu);
  });

  it("returns a precise, secret-free reason for a blocked hydration request", () => {
    const result = classifyCaptchaHydrationRequestShape({
      method: "POST", resourceType: "fetch", navigation: false, frame: "main",
      pageOrigin: "https://blog-fixture-a.example", requestUrl: "https://blog-fixture-a.example/captcha/hydrate",
      requestOrigin: "https://blog-fixture-a.example", requestPath: "/captcha/hydrate", queryKeys: ["query-secret"],
      body: Buffer.from("challenge=one"),
      headers: { "content-type": "application/x-www-form-urlencoded", "x-secret": "do-not-store" },
      bindingHash: `sha256:${"b".repeat(64)}`,
      formActionTarget: "https://blog-fixture-a.example/signup",
    });
    expect(result.rejection).toBe("FORBIDDEN_HEADER");
    expect(result.projection).toMatchObject({ resource: "fetch", headerClass: "forbidden", fieldClass: "unknown" });
    expect(JSON.stringify(result.projection)).not.toContain("do-not-store");
    expect(JSON.stringify(result.projection)).not.toContain("query-secret");
  });

  it("materializes a supported challenge before exposing the solve capability", async () => {
    const broker = legacyCaptchaHarness({}, {
      discover: vi.fn(async () => ({ kind: "turnstile" as const, siteKey: "public-site-key" })),
      solve: vi.fn(),
      apply: vi.fn(),
    });
    await expect(broker.inspectCurrent(fixturePage() as never)).resolves.toMatchObject({ status: "SUPPORTED", reason: "EXACT_CHALLENGE", blocking: true });
  });

  it("does not expose a solve capability for a generic CAPTCHA marker", async () => {
    const broker = legacyCaptchaHarness({}, {
      discover: vi.fn(async () => null),
      solve: vi.fn(),
      apply: vi.fn(),
    });
    await expect(broker.inspectCurrent(fixturePage() as never)).resolves.toEqual({ status: "CONTRACT_INVALID", reason: "NO_CHALLENGE", blocking: false });
  });

  it("does not wait forever for a provider DOM observation", async () => {
    vi.useFakeTimers();
    try {
      const broker = legacyCaptchaHarness({}, {
        discover: vi.fn(() => new Promise<null>(() => {})),
        solve: vi.fn(),
        apply: vi.fn(),
      });
      const page = fixturePage();
      const inspection = broker.inspectCurrent(page as never);
      await vi.advanceTimersByTimeAsync(10_000);
      await expect(inspection).resolves.toEqual({
        status: "CONTRACT_INCOMPLETE",
        reason: "CAPTCHA_OBSERVATION_TIMEOUT",
        blocking: true,
      });
      expect(page.close).toHaveBeenCalledWith({ runBeforeUnload: false });
    } finally {
      vi.useRealTimers();
    }
  });

  it("fails closed when the browser DOM snapshot itself stalls", async () => {
    vi.useFakeTimers();
    try {
      const broker = legacyCaptchaHarness({}, {
        discover: vi.fn(async () => null),
        solve: vi.fn(),
        apply: vi.fn(),
      });
      const page = fixturePage();
      page.evaluate.mockImplementation(() => new Promise<never>(() => {}));
      const inspection = broker.inspectCurrent(page as never);
      await vi.advanceTimersByTimeAsync(10_000);
      await expect(inspection).resolves.toEqual({
        status: "CONTRACT_INCOMPLETE",
        reason: "CAPTCHA_OBSERVATION_TIMEOUT",
        blocking: true,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps an unproven generic marker blocked as an unknown challenge", async () => {
    const broker = legacyCaptchaHarness({}, {
      discover: vi.fn(async () => null),
      solve: vi.fn(),
      apply: vi.fn(),
    });
    const page = fixturePage({ visibleGeneric: true });
    await expect(broker.inspectCurrent(page as never)).resolves.toEqual({
      status: "CONTRACT_INCOMPLETE",
      reason: "UNKNOWN_CUSTOM_CHALLENGE",
      blocking: true,
    });
  });

  it("exposes an official reCAPTCHA frame only behind the authority-scoped gate", async () => {
    const dependencies = {
      discover: vi.fn(async () => null),
      solve: vi.fn(),
      apply: vi.fn(),
    };
    const page = fixturePage({
      visibleGeneric: true,
      imageContract: "UNKNOWN",
    });
    page.frames = vi.fn(() => [{ url: () => "https://www.google.com/recaptcha/api2/anchor" }]);

    await expect(legacyCaptchaHarness({}, dependencies).inspectCurrent(page as never)).resolves.toMatchObject({
      status: "CONTRACT_INCOMPLETE",
      blocking: true,
    });
    await expect(legacyCaptchaHarness({ recaptchaClickEnabled: true }, dependencies).inspectCurrent(page as never)).resolves.toEqual({
      status: "SUPPORTED",
      reason: "EXACT_CHALLENGE",
      blocking: true,
      kind: "recaptcha_click",
    });
  });

  it("recognizes one already-open official reCAPTCHA challenge without requiring the checkbox frame", async () => {
    const dependencies = {
      discover: vi.fn(async () => null),
      solve: vi.fn(),
      apply: vi.fn(),
    };
    const page = fixturePage({ visibleGeneric: true, imageContract: "UNKNOWN" });
    page.frames = vi.fn(() => [{ url: () => "https://www.google.com/recaptcha/api2/bframe" }]);

    await expect(legacyCaptchaHarness({ recaptchaClickEnabled: true }, dependencies).inspectCurrent(page as never)).resolves.toEqual({
      status: "SUPPORTED",
      reason: "EXACT_CHALLENGE",
      blocking: true,
      kind: "recaptcha_click",
    });
  });

  it("preserves the official fallback topology without exposing its URL", async () => {
    const broker = legacyCaptchaHarness({ recaptchaClickEnabled: true }, {
      discover: vi.fn(async () => null),
      solve: vi.fn(),
      apply: vi.fn(),
    });
    const page = fixturePage({ visibleGeneric: true, imageContract: "UNKNOWN", genericFrame: true, genericFrameLoading: true });
    page.frames = vi.fn(() => [{ url: () => "https://www.google.com/recaptcha/api/fallback?k=private-site-key" }]);

    const inspection = await broker.inspectCurrent(page as never);
    expect(inspection).toEqual({ status: "CONTRACT_INCOMPLETE", reason: "RECAPTCHA_FALLBACK_CONTRACT", blocking: true });
    expect(JSON.stringify(inspection)).not.toContain("private-site-key");
  });

  it("fails closed when fallback and interactive reCAPTCHA frames coexist", async () => {
    const broker = legacyCaptchaHarness({ recaptchaClickEnabled: true }, {
      discover: vi.fn(async () => null),
      solve: vi.fn(),
      apply: vi.fn(),
    });
    const page = fixturePage({ visibleGeneric: true, imageContract: "UNKNOWN", genericFrame: true, genericFrameLoading: true });
    page.frames = vi.fn(() => [
      { url: () => "https://www.google.com/recaptcha/api2/anchor" },
      { url: () => "https://www.google.com/recaptcha/api/fallback?k=private-site-key" },
    ]);

    await expect(broker.inspectCurrent(page as never)).resolves.toEqual({
      status: "CONTRACT_AMBIGUOUS", reason: "MULTIPLE_CHALLENGES", blocking: true,
    });
  });

  it("classifies a still-blank challenge frame as loading", async () => {
    const broker = legacyCaptchaHarness({}, {
      discover: vi.fn(async () => null),
      solve: vi.fn(),
      apply: vi.fn(),
    });
    const page = fixturePage({ visibleGeneric: true, imageContract: "UNKNOWN", genericFrame: true, genericFrameLoading: true });
    page.frames = vi.fn(() => [{ url: () => "about:blank" }]);

    await expect(broker.inspectCurrent(page as never)).resolves.toEqual({
      status: "CONTRACT_INCOMPLETE", reason: "CHALLENGE_FRAME_LOADING", blocking: true,
    });
  });

  it("classifies a non-provider challenge frame without persisting its URL", async () => {
    const broker = legacyCaptchaHarness({}, {
      discover: vi.fn(async () => null),
      solve: vi.fn(),
      apply: vi.fn(),
    });
    const page = fixturePage({ visibleGeneric: true, imageContract: "UNKNOWN", genericFrame: true });
    page.frames = vi.fn(() => [{ url: () => "https://captcha-vendor.test/private/challenge?id=secret" }]);

    const inspection = await broker.inspectCurrent(page as never);
    expect(inspection).toEqual({ status: "CONTRACT_INCOMPLETE", reason: "CHALLENGE_FRAME_UNCLASSIFIED", blocking: true });
    expect(JSON.stringify(inspection)).not.toContain("captcha-vendor.test");
  });

  it("ignores an unrelated blank frame when the challenge frame is classified", async () => {
    const broker = legacyCaptchaHarness({}, {
      discover: vi.fn(async () => null),
      solve: vi.fn(),
      apply: vi.fn(),
    });
    const page = fixturePage({ visibleGeneric: true, imageContract: "UNKNOWN", genericFrame: true, genericFrameLoading: false });
    page.frames = vi.fn(() => [
      { url: () => "https://captcha-vendor.test/challenge" },
      { url: () => "about:blank" },
    ]);

    await expect(broker.inspectCurrent(page as never)).resolves.toEqual({
      status: "CONTRACT_INCOMPLETE", reason: "CHALLENGE_FRAME_UNCLASSIFIED", blocking: true,
    });
  });

  it("distinguishes a visible loader from a stable marker", async () => {
    const broker = legacyCaptchaHarness({}, {
      discover: vi.fn(async () => null),
      solve: vi.fn(),
      apply: vi.fn(),
    });
    const page = fixturePage({ visibleGeneric: true, imageContract: "UNKNOWN", loader: true });

    await expect(broker.inspectCurrent(page as never)).resolves.toEqual({
      status: "CONTRACT_INCOMPLETE", reason: "CHALLENGE_LOADER", blocking: true,
    });
  });

  it("distinguishes an exact custom image grid from a generic marker", async () => {
    const broker = legacyCaptchaHarness({}, {
      discover: vi.fn(async () => null),
      solve: vi.fn(),
      apply: vi.fn(),
    });
    const page = fixturePage({ visibleGeneric: true, imageContract: "CUSTOM_GRID", customGrid: true });

    await expect(broker.inspectCurrent(page as never)).resolves.toEqual({
      status: "CONTRACT_INCOMPLETE", reason: "CUSTOM_IMAGE_GRID_UNPROVEN", blocking: true,
    });
  });

  it("stops a solve when the exact custom-grid observation stalls before provider dispatch", async () => {
    vi.useFakeTimers();
    try {
      const solve = vi.fn();
      const broker = legacyCaptchaHarness({ recaptchaClickEnabled: true }, {
        discover: vi.fn(async () => null),
        solve,
        apply: vi.fn(),
      });
      const { page, marker } = stalledCustomGridPage();

      await expect(broker.inspectCurrent(page as never)).resolves.toEqual({
        status: "SUPPORTED", reason: "EXACT_CHALLENGE", blocking: true, kind: "image_grid_click",
      });
      const solveAttempt = broker.solveCurrent(page as never, Date.now() + 30_000, "capguru");
      const rejection = expect(solveAttempt).rejects.toMatchObject({
        code: "CONTRACT_INVALID",
        dispatchState: "NOT_DISPATCHED",
        reason: "CAPTCHA_OBSERVATION_TIMEOUT",
      });
      await vi.advanceTimersByTimeAsync(10_000);

      await rejection;
      expect(marker.evaluateAll).toHaveBeenCalledTimes(2);
      expect(page.locator).toHaveBeenCalledTimes(2);
      expect(page.close).toHaveBeenCalledWith({ runBeforeUnload: false });
      expect(solve).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("fails closed when more than one official reCAPTCHA frame can own the challenge", async () => {
    const solve = vi.fn();
    const broker = legacyCaptchaHarness({ recaptchaClickEnabled: true }, {
      discover: vi.fn(async () => null),
      solve,
      apply: vi.fn(),
    });
    const page = fixturePage({ providerIframe: true, providerIframeVisible: true });
    page.frames = vi.fn(() => [
      { url: () => "https://www.google.com/recaptcha/api2/anchor" },
      { url: () => "https://www.recaptcha.net/recaptcha/api2/anchor" },
    ]);

    await expect(broker.inspectCurrent(page as never)).resolves.toEqual({
      status: "CONTRACT_AMBIGUOUS",
      reason: "MULTIPLE_CHALLENGES",
      blocking: true,
    });
    expect(solve).not.toHaveBeenCalled();
  });

  it("does not grant click authority to an insecure reCAPTCHA-looking frame", async () => {
    const broker = legacyCaptchaHarness({ recaptchaClickEnabled: true }, {
      discover: vi.fn(async () => null),
      solve: vi.fn(),
      apply: vi.fn(),
    });
    const page = fixturePage({ providerIframe: true, providerIframeVisible: true });
    page.frames = vi.fn(() => [{ url: () => "http://www.google.com/recaptcha/api2/anchor" }]);

    await expect(broker.inspectCurrent(page as never)).resolves.toEqual({
      status: "CONTRACT_INCOMPLETE",
      reason: "PROVIDER_IFRAME_MISSING_CONTRACT",
      blocking: true,
    });
  });

  it("treats only a proven decorative generic marker as non-blocking", async () => {
    const broker = legacyCaptchaHarness({}, {
      discover: vi.fn(async () => null),
      solve: vi.fn(),
      apply: vi.fn(),
    });
    const page = fixturePage({ visibleGeneric: true, provenFalseGeneric: true });
    await expect(broker.inspectCurrent(page as never)).resolves.toEqual({
      status: "CONTRACT_INVALID", reason: "FALSE_GENERIC_MARKER", blocking: false,
    });
  });

  it("exposes one exact image challenge as the existing image_to_text capability", async () => {
    const broker = legacyCaptchaHarness({}, {
      discover: vi.fn(async () => null),
      solve: vi.fn(),
      apply: vi.fn(),
    });
    const page = fixturePage({ visibleGeneric: true, imageContract: "EXACT_EMPTY" });
    await expect(broker.inspectCurrent(page as never)).resolves.toEqual({
      status: "SUPPORTED",
      reason: "EXACT_CHALLENGE",
      blocking: true,
      kind: "image_to_text",
    });
  });

  it("keeps an unknown custom challenge blocked with an exact reason", async () => {
    const broker = legacyCaptchaHarness({}, {
      discover: vi.fn(async () => null),
      solve: vi.fn(),
      apply: vi.fn(),
    });
    const page = fixturePage({ visibleGeneric: true, imageContract: "UNKNOWN" });
    await expect(broker.inspectCurrent(page as never)).resolves.toEqual({
      status: "CONTRACT_INCOMPLETE",
      reason: "UNKNOWN_CUSTOM_CHALLENGE",
      blocking: true,
    });
  });

  it.each([
    ["IMAGE_WITHOUT_ANSWER", "IMAGE_WITHOUT_ANSWER"],
    ["ANSWER_WITHOUT_IMAGE", "ANSWER_WITHOUT_IMAGE"],
    ["IMAGE_ANSWER_RELATION_UNPROVEN", "IMAGE_ANSWER_RELATION_UNPROVEN"],
    ["VISIBLE_GENERIC_MARKER", "VISIBLE_GENERIC_MARKER"],
  ] as const)("preserves the redacted %s topology reason", async (unknownReason, reason) => {
    const broker = legacyCaptchaHarness({}, {
      discover: vi.fn(async () => null),
      solve: vi.fn(),
      apply: vi.fn(),
    });
    const page = fixturePage({ visibleGeneric: true, imageContract: "UNKNOWN", unknownReason });

    await expect(broker.inspectCurrent(page as never)).resolves.toEqual({
      status: "CONTRACT_INCOMPLETE",
      reason,
      blocking: true,
    });
  });

  it("waits only once for an incomplete challenge to hydrate in the current page", async () => {
    const broker = legacyCaptchaHarness({}, {
      discover: vi.fn(async () => null),
      solve: vi.fn(),
      apply: vi.fn(),
    });
    const page = fixturePage({ visibleGeneric: true, imageContract: "UNKNOWN" }, true);

    await expect(broker.inspectCurrent(page as never)).resolves.toMatchObject({ reason: "UNKNOWN_CUSTOM_CHALLENGE" });
    await expect(broker.inspectCurrent(page as never)).resolves.toMatchObject({ reason: "UNKNOWN_CUSTOM_CHALLENGE" });

    expect(page.waitForTimeout).toHaveBeenCalledTimes(1);
    expect(page.waitForTimeout).toHaveBeenCalledWith(2_000);
  });

  it("allows a fresh hydration wait after main-frame navigation", async () => {
    const broker = legacyCaptchaHarness({}, {
      discover: vi.fn(async () => null),
      solve: vi.fn(),
      apply: vi.fn(),
    });
    const page = fixturePage({ visibleGeneric: true, imageContract: "UNKNOWN" }, true);
    const mainFrame = {};
    let navigated: ((frame: unknown) => void) | undefined;
    page.mainFrame.mockReturnValue(mainFrame);
    page.on.mockImplementation((event: string, listener: (frame: unknown) => void) => {
      if (event === "framenavigated") navigated = listener;
      return page;
    });

    await broker.inspectCurrent(page as never);
    await broker.inspectCurrent(page as never);
    expect(page.waitForTimeout).toHaveBeenCalledTimes(1);

    navigated?.(mainFrame);
    await broker.inspectCurrent(page as never);
    expect(page.waitForTimeout).toHaveBeenCalledTimes(2);
  });

  it("keeps the original blocker when a loader disappears before the challenge is proven", async () => {
    const broker = legacyCaptchaHarness({}, {
      discover: vi.fn(async () => null),
      solve: vi.fn(),
      apply: vi.fn(),
    });
    const page = fixturePage(undefined, true);
    page.evaluate
      .mockResolvedValueOnce({ visibleGeneric: true, imageContract: "UNKNOWN" })
      .mockResolvedValueOnce({ visibleGeneric: false, imageContract: "NONE" });

    await expect(broker.inspectCurrent(page as never)).resolves.toEqual({
      status: "CONTRACT_INCOMPLETE",
      reason: "UNKNOWN_CUSTOM_CHALLENGE",
      blocking: true,
    });
    expect(page.waitForTimeout).toHaveBeenCalledTimes(1);
  });

  it("keeps the original blocker when a provider widget becomes hidden but remains incomplete", async () => {
    const broker = legacyCaptchaHarness({}, {
      discover: vi.fn(async () => null),
      solve: vi.fn(),
      apply: vi.fn(),
    });
    const page = fixturePage(undefined, true);
    page.evaluate
      .mockResolvedValueOnce({ tokenWidget: true, tokenWidgetVisible: true, imageContract: "NONE" })
      .mockResolvedValueOnce({ tokenWidget: true, tokenWidgetVisible: false, imageContract: "NONE" });

    await expect(broker.inspectCurrent(page as never)).resolves.toEqual({
      status: "CONTRACT_INCOMPLETE",
      reason: "TOKEN_WIDGET_MISSING_CONTRACT",
      blocking: true,
    });
  });

  it("spends only one hydration wait even when a later incomplete reason changes", async () => {
    const broker = legacyCaptchaHarness({}, {
      discover: vi.fn(async () => null),
      solve: vi.fn(),
      apply: vi.fn(),
    });
    const page = fixturePage(undefined, true);
    page.evaluate
      .mockResolvedValueOnce({ visibleGeneric: true, imageContract: "UNKNOWN" })
      .mockResolvedValueOnce({ visibleGeneric: true, imageContract: "UNKNOWN" })
      .mockResolvedValueOnce({ tokenWidget: true, tokenWidgetVisible: true, imageContract: "NONE" });

    await broker.inspectCurrent(page as never);
    await expect(broker.inspectCurrent(page as never)).resolves.toMatchObject({ reason: "TOKEN_WIDGET_MISSING_CONTRACT" });
    expect(page.waitForTimeout).toHaveBeenCalledTimes(1);
  });

  it("fails closed when token and image challenge families coexist", async () => {
    const broker = legacyCaptchaHarness({}, {
      discover: vi.fn(async () => ({ kind: "turnstile" as const, siteKey: "public-site-key" })),
      solve: vi.fn(),
      apply: vi.fn(),
    });
    const page = fixturePage({ tokenWidget: true, tokenWidgetVisible: true, imageContract: "EXACT_EMPTY" });
    await expect(broker.inspectCurrent(page as never)).resolves.toEqual({
      status: "CONTRACT_AMBIGUOUS", reason: "MIXED_CHALLENGE_FAMILIES", blocking: true,
    });
  });

  it("returns a redacted typed reason for an ambiguous provider contract", async () => {
    const broker = legacyCaptchaHarness({}, {
      discover: vi.fn(async () => { throw new PlaywrightStepError("mixed", "captcha", false, { manualReviewCode: "legacy_captcha_ambiguous" }); }),
      solve: vi.fn(),
      apply: vi.fn(),
    });
    await expect(broker.inspectCurrent(fixturePage() as never)).resolves.toMatchObject({ status: "CONTRACT_AMBIGUOUS", reason: "MULTIPLE_CHALLENGES" });
  });

  it("keeps the provider token inside the worker boundary and returns a secret-free receipt", async () => {
    const page = solvableFixturePage();
    const apply = vi.fn(async (_page, _kind, _selector, token) => { page.setCaptchaResponse(token); });
    const solve = vi.fn(async () => ({ provider: "capmonster" as const, token: "provider-secret-token", taskId: 12345, cost: .002 }));
    const broker = legacyCaptchaHarness({ captchaProvider: "capmonster" }, {
      discover: vi.fn(async () => ({ kind: "turnstile" as const, siteKey: "public-site-key" })),
      solve,
      apply,
    });
    const proxy = { protocol: "http", host: "proxy.test", port: 8080, username: "user", password: "pass" };
    const receipt = await broker.solveCurrent(page as never, Date.now() + 30_000, "capmonster", proxy);

    expect(receipt).toEqual({ kind: "turnstile", provider: "capmonster", applied: true, taskId: "12345", actualUsd: .002 });
    expect(JSON.stringify(receipt)).not.toContain("provider-secret-token");
    expect(apply).toHaveBeenCalledWith(page, "turnstile", undefined, "provider-secret-token");
    expect(solve).toHaveBeenCalledWith(expect.objectContaining({ proxy, provider: "capmonster", allowFallback: false }), expect.anything());
  });

  it("uses the existing provider bridge for hCaptcha", async () => {
    const page = solvableFixturePage();
    const apply = vi.fn(async (_page, _kind, _selector, token) => { page.setCaptchaResponse(token); });
    const broker = legacyCaptchaHarness({}, {
      discover: vi.fn(async () => ({ kind: "hcaptcha" as const, siteKey: "public-site-key" })),
      solve: vi.fn(async () => ({ provider: "capmonster" as const, token: "provider-secret-token" })),
      apply,
    });
    await expect(broker.inspectCurrent(fixturePage() as never)).resolves.toMatchObject({ status: "SUPPORTED", kind: "hcaptcha" });
    await expect(broker.solveCurrent(page as never, Date.now() + 30_000, "capmonster")).resolves.toMatchObject({ kind: "hcaptcha", applied: true });
    expect(apply).toHaveBeenCalledWith(expect.anything(), "hcaptcha", undefined, "provider-secret-token");
  });

  it.each(["action", "apiDomain", "isEnterprise"] as const)("does not apply or retry a token after its %s changes during solving", async (field) => {
    const page = solvableFixturePage();
    let challenge = { kind: "recaptcha_v3" as const, siteKey: "public-site-key", action: "register", apiDomain: "google.com", isEnterprise: false };
    const apply = vi.fn();
    const solve = vi.fn(async (input) => {
      expect(input).toMatchObject({ action: "register", apiDomain: "google.com", allowFallback: false });
      challenge = { ...challenge, [field]: field === "action" ? "login" : field === "apiDomain" ? "recaptcha.net" : true };
      return { provider: "rucaptcha" as const, token: "provider-secret-token", taskId: 12345 };
    });
    const broker = legacyCaptchaHarness({}, { discover: vi.fn(async () => challenge), solve, apply });
    await expect(broker.solveCurrent(page as never, Date.now() + 30_000, "rucaptcha")).rejects.toMatchObject({
      code: "CONTRACT_INVALID", dispatchState: "CONFIRMED", receipt: { applied: false, taskId: "12345" },
    });
    expect(solve).toHaveBeenCalledOnce(); expect(apply).not.toHaveBeenCalled();
  });

  it("does not dispatch a paid solve over a stale prefilled response", async () => {
    const page = solvableFixturePage();
    page.setCaptchaResponse("stale-token");
    const solve = vi.fn();
    const broker = legacyCaptchaHarness({}, {
      discover: vi.fn(async () => ({ kind: "hcaptcha" as const, siteKey: "public-site-key" })),
      solve,
      apply: vi.fn(),
    });
    await expect(broker.solveCurrent(page as never, Date.now() + 30_000, "capmonster")).rejects.toMatchObject({
      code: "CONTRACT_INVALID", dispatchState: "NOT_DISPATCHED", reason: "PROVIDER_RESPONSE_FIELD_MISSING_CONTRACT",
    });
    expect(solve).not.toHaveBeenCalled();
  });

  it("keeps a provider failure that never dispatched out of the ambiguous path", async () => {
    const page = solvableFixturePage();
    const broker = legacyCaptchaHarness({}, {
      discover: vi.fn(async () => ({ kind: "hcaptcha" as const, siteKey: "public-site-key" })),
      solve: vi.fn(async () => {
        throw new CaptchaSolveError("provider preflight failed", "network", true, "network", "NOT_DISPATCHED");
      }),
      apply: vi.fn(),
    });

    await expect(broker.solveCurrent(page as never, Date.now() + 30_000, "capmonster")).rejects.toMatchObject({
      code: "PROVIDER_FAILED", dispatchState: "NOT_DISPATCHED", reason: "PROVIDER_PREFLIGHT_FAILED",
    });
  });

  it("keeps an unexpected browser preflight failure out of the ambiguous dispatch path", async () => {
    const page = solvableFixturePage();
    page.context = () => ({ cookies: vi.fn(async () => { throw new Error("browser preflight failed"); }) }) as never;
    const solve = vi.fn();
    const broker = legacyCaptchaHarness({}, {
      discover: vi.fn(async () => ({ kind: "hcaptcha" as const, siteKey: "public-site-key" })),
      solve,
      apply: vi.fn(),
    });

    await expect(broker.solveCurrent(page as never, Date.now() + 30_000, "capmonster")).rejects.toMatchObject({
      code: "PROVIDER_FAILED",
      dispatchState: "NOT_DISPATCHED",
      reason: "NO_CHALLENGE",
    });
    expect(solve).not.toHaveBeenCalled();
  });

  it("keeps a token apply-contract capture failure out of the ambiguous dispatch path", async () => {
    const page = solvableFixturePage();
    page.evaluate.mockImplementation(async (callback?: unknown) => {
      if (String(callback).includes("responseFieldCount")) throw new Error("token apply contract unavailable");
      return "Mozilla/5.0 fixture";
    });
    const solve = vi.fn();
    const broker = legacyCaptchaHarness({}, {
      discover: vi.fn(async () => ({ kind: "hcaptcha" as const, siteKey: "public-site-key" })),
      solve,
      apply: vi.fn(),
    });

    await expect(broker.solveCurrent(page as never, Date.now() + 30_000, "capmonster")).rejects.toMatchObject({
      code: "PROVIDER_FAILED",
      dispatchState: "NOT_DISPATCHED",
      reason: "NO_CHALLENGE",
    });
    expect(solve).not.toHaveBeenCalled();
  });

  it("preserves a created provider task for durable ambiguous settlement", async () => {
    const page = solvableFixturePage();
    const broker = legacyCaptchaHarness({}, {
      discover: vi.fn(async () => ({ kind: "hcaptcha" as const, siteKey: "public-site-key" })),
      solve: vi.fn(async () => {
        throw new CaptchaSolveError(
          "provider polling timed out", "timeout", true, "timeout", "AMBIGUOUS",
          "capmonster", 9381, "CAPTCHA_PROVIDER_TIMEOUT",
        );
      }),
      apply: vi.fn(),
    });

    await expect(broker.solveCurrent(page as never, Date.now() + 30_000, "capmonster")).rejects.toMatchObject({
      code: "PROVIDER_FAILED",
      dispatchState: "AMBIGUOUS",
      reason: "PROVIDER_DISPATCH_AMBIGUOUS",
      providerTaskId: "9381",
      providerClassification: "timeout",
      providerRetryable: true,
      providerErrorCode: "CAPTCHA_PROVIDER_TIMEOUT",
    });
  });

  it("does not report applied when the page fails to retain the provider token", async () => {
    const page = solvableFixturePage();
    const broker = legacyCaptchaHarness({}, {
      discover: vi.fn(async () => ({ kind: "hcaptcha" as const, siteKey: "public-site-key" })),
      solve: vi.fn(async () => ({ provider: "capmonster" as const, token: "provider-secret-token", taskId: 82 })),
      apply: vi.fn(async () => undefined),
    });
    await expect(broker.solveCurrent(page as never, Date.now() + 30_000, "capmonster")).rejects.toMatchObject({
      code: "CONTRACT_INVALID", dispatchState: "CONFIRMED", reason: "MALFORMED_PROVIDER_CONTRACT",
      receipt: expect.objectContaining({ applied: false, taskId: "82" }),
    });
  });

  it("bounds token application after a provider task has been created", async () => {
    vi.useFakeTimers();
    try {
      const page = solvableFixturePage();
      const apply = vi.fn(() => new Promise<void>(() => undefined));
      const broker = legacyCaptchaHarness({}, {
        discover: vi.fn(async () => ({ kind: "hcaptcha" as const, siteKey: "public-site-key" })),
        solve: vi.fn(async () => ({ provider: "capmonster" as const, token: "provider-secret-token", taskId: 83 })),
        apply,
      });
      const solveAttempt = broker.solveCurrent(page as never, Date.now() + 30_000, "capmonster");
      const rejection = expect(solveAttempt).rejects.toMatchObject({
        code: "CONTRACT_INVALID",
        dispatchState: "CONFIRMED",
        reason: "CAPTCHA_OBSERVATION_TIMEOUT",
        receipt: expect.objectContaining({ applied: false, taskId: "83" }),
      });
      await vi.waitFor(() => expect(apply).toHaveBeenCalledOnce());
      await vi.advanceTimersByTimeAsync(10_000);

      await rejection;
      expect(page.close).toHaveBeenCalledWith({ runBeforeUnload: false });
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not start token application after the absolute CAPTCHA deadline", async () => {
    let now = 1_000;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => now);
    try {
      const page = solvableFixturePage();
      const apply = vi.fn();
      const broker = legacyCaptchaHarness({}, {
        discover: vi.fn(async () => ({ kind: "hcaptcha" as const, siteKey: "public-site-key" })),
        solve: vi.fn(async () => {
          now = 2_001;
          return { provider: "capmonster" as const, token: "provider-secret-token", taskId: 84 };
        }),
        apply,
      });

      await expect(broker.solveCurrent(page as never, 2_000, "capmonster")).rejects.toMatchObject({
        code: "PROVIDER_FAILED",
        dispatchState: "CONFIRMED",
        reason: "CAPTCHA_LEASE_DEADLINE_ELAPSED",
        receipt: expect.objectContaining({ applied: false, taskId: "84" }),
      });
      expect(apply).not.toHaveBeenCalled();
      expect(page.close).toHaveBeenCalledWith({ runBeforeUnload: false });
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("does not start CAPTCHA preflight after the absolute lease deadline", async () => {
    const page = solvableFixturePage();
    const solve = vi.fn();
    const broker = legacyCaptchaHarness({}, {
      discover: vi.fn(async () => ({ kind: "hcaptcha" as const, siteKey: "public-site-key" })),
      solve,
      apply: vi.fn(),
    });

    await expect(broker.solveCurrent(page as never, Date.now() - 1, "capmonster")).rejects.toMatchObject({
      code: "PROVIDER_FAILED",
      dispatchState: "NOT_DISPATCHED",
      reason: "CAPTCHA_LEASE_DEADLINE_ELAPSED",
    });
    expect(solve).not.toHaveBeenCalled();
    expect(page.close).toHaveBeenCalledWith({ runBeforeUnload: false });
  });

  it("normalizes a lease expiry inside the reCAPTCHA fallback before provider dispatch", async () => {
    let now = 1_000;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => now);
    try {
      const page = fixturePage({ visibleGeneric: true, imageContract: "UNKNOWN" });
      page.frames = vi.fn(() => [{ url: () => "https://www.google.com/recaptcha/api2/anchor" }]);
      const solve = vi.fn();
      const broker = legacyCaptchaHarness({ recaptchaClickEnabled: true }, {
        discover: vi.fn(async () => {
          now = 2_001;
          throw new PlaywrightStepError("fallback", "captcha", false, { manualReviewCode: "legacy_captcha_incomplete" });
        }),
        solve,
        apply: vi.fn(),
      });

      await expect(broker.solveCurrent(page as never, 2_000, "capmonster")).rejects.toMatchObject({
        code: "PROVIDER_FAILED",
        dispatchState: "NOT_DISPATCHED",
        reason: "CAPTCHA_LEASE_DEADLINE_ELAPSED",
      });
      expect(solve).not.toHaveBeenCalled();
      expect(page.close).toHaveBeenCalledWith({ runBeforeUnload: false });
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("does not reuse a retained token after the exact challenge identity changes", async () => {
    const page = solvableFixturePage();
    let siteKey = "public-site-key-a";
    const discover = vi.fn(async () => ({ kind: "hcaptcha" as const, siteKey }));
    const broker = legacyCaptchaHarness({}, {
      discover,
      solve: vi.fn(async () => ({ provider: "capmonster" as const, token: "provider-secret-token" })),
      apply: vi.fn(async (_page, _kind, _selector, token) => { page.setCaptchaResponse(token); }),
    });
    await broker.solveCurrent(page as never, Date.now() + 30_000, "capmonster");
    siteKey = "public-site-key-b";
    await expect(broker.inspectCurrent(page as never)).resolves.toMatchObject({ status: "SUPPORTED", blocking: true });
  });

  it("clears a retained token proof on same-URL main-frame navigation", async () => {
    const page = solvableFixturePage();
    const broker = legacyCaptchaHarness({}, {
      discover: vi.fn(async () => ({ kind: "hcaptcha" as const, siteKey: "public-site-key" })),
      solve: vi.fn(async () => ({ provider: "capmonster" as const, token: "provider-secret-token" })),
      apply: vi.fn(async (_page, _kind, _selector, token) => { page.setCaptchaResponse(token); }),
    });
    await broker.solveCurrent(page as never, Date.now() + 30_000, "capmonster");
    const navigationHandler = page.on.mock.calls.find(([event]) => event === "framenavigated")?.[1] as ((frame: unknown) => void) | undefined;
    expect(navigationHandler).toBeTypeOf("function");
    navigationHandler!(page.mainFrame());
    await expect(broker.inspectCurrent(page as never)).resolves.toMatchObject({ status: "SUPPORTED", blocking: true });
  });

  it.each([
    ["legacy_captcha_incomplete", "MALFORMED_PROVIDER_CONTRACT"],
    ["legacy_captcha_ambiguous", "MULTIPLE_CHALLENGES"],
  ] as const)("settles a changed %s contract as not dispatched before calling a provider", async (manualReviewCode, reason) => {
    const discover = vi.fn()
      .mockResolvedValueOnce({ kind: "turnstile" as const, siteKey: "public-site-key" })
      .mockRejectedValueOnce(new PlaywrightStepError("changed", "captcha", false, {
        manualReviewCode,
      }));
    const solve = vi.fn();
    const broker = legacyCaptchaHarness({}, {
      discover,
      solve,
      apply: vi.fn(),
    });

    await expect(broker.inspectCurrent(fixturePage() as never)).resolves.toMatchObject({ status: "SUPPORTED" });
    await expect(broker.solveCurrent(fixturePage() as never, Date.now() + 30_000, "capmonster")).rejects.toMatchObject({
      code: "CONTRACT_INVALID",
      dispatchState: "NOT_DISPATCHED",
      reason,
    });
    expect(solve).not.toHaveBeenCalled();
  });

  it("normalizes a failed missing-contract inspection before provider dispatch", async () => {
    const solve = vi.fn();
    const broker = legacyCaptchaHarness({}, {
      discover: vi.fn(async () => null),
      solve,
      apply: vi.fn(),
    });
    const page = fixturePage();
    page.evaluate.mockRejectedValueOnce(new Error("page closed during redacted inspection"));

    await expect(broker.solveCurrent(page as never, Date.now() + 30_000, "capmonster")).rejects.toMatchObject({
      code: "PROVIDER_FAILED",
      dispatchState: "NOT_DISPATCHED",
      reason: "NO_CHALLENGE",
    });
    expect(solve).not.toHaveBeenCalled();
  });
});

function fixturePage(captchaSignals?: Record<string, unknown>, withHydrationWait = false) {
  const mainFrame = {};
  return {
    url: () => "https://site.test/register",
    evaluate: vi.fn(async (_callback?: unknown): Promise<unknown> => captchaSignals ?? "Mozilla/5.0 fixture"),
    context: () => ({ cookies: vi.fn(async () => [{ name: "session", value: "worker-only" }]) }),
    frames: vi.fn((): Array<{ url: () => string }> => []),
    mainFrame: vi.fn((): object => mainFrame),
    on: vi.fn(),
    close: vi.fn(async () => undefined),
    ...(withHydrationWait ? { waitForTimeout: vi.fn(async () => undefined) } : {}),
  };
}

function stalledCustomGridPage() {
  const page = fixturePage({ visibleGeneric: true, imageContract: "CUSTOM_GRID", customGrid: true });
  const empty = { count: vi.fn(async () => 0), nth: vi.fn() };
  const boxes = [
    { x: 0, y: 0, width: 40, height: 40 },
    { x: 40, y: 0, width: 40, height: 40 },
    { x: 0, y: 40, width: 40, height: 40 },
    { x: 40, y: 40, width: 40, height: 40 },
  ];
  const images = boxes.map((box) => ({
    isVisible: vi.fn(async () => true),
    boundingBox: vi.fn(async () => box),
    evaluate: vi.fn(async () => false),
  }));
  const imageSet = { count: vi.fn(async () => images.length), nth: vi.fn((index: number) => images[index]) };
  const marker = {
    isVisible: vi.fn(async () => true),
    evaluateAll: vi.fn()
      .mockResolvedValueOnce(true)
      .mockImplementation(() => new Promise<never>(() => undefined)),
    locator: vi.fn((selector: string) => selector === "img, canvas" ? imageSet : empty),
    innerText: vi.fn(async () => "Select all images with waterfalls."),
  };
  const markers = { count: vi.fn(async () => 1), nth: vi.fn(() => marker) };
  return { page: Object.assign(page, { locator: vi.fn(() => markers) }), marker };
}

function solvableFixturePage() {
  const page = fixturePage();
  let response = "";
  page.evaluate.mockImplementation(async (callback?: unknown) => {
    const source = String(callback);
    if (source.includes("responseFieldCount")) return { formCount: 1, responseFieldCount: 1, formIndex: 0, responseFilled: Boolean(response) };
    if (source.includes("const values")) return response || null;
    return "Mozilla/5.0 fixture";
  });
  return Object.assign(page, {
    locator: vi.fn(() => ({ nth: vi.fn(() => ({})) })),
    setCaptchaResponse: (value: string) => { response = value; },
  });
}
