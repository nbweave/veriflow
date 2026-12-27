import { existsSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright";
import { applyExtendedCaptchaSolution, ExtendedCaptchaApplicationError } from "./captcha-application";
import { detectExtendedCaptchaChallenge } from "./captcha-detection";
import { buildExtendedCaptchaSolveInput, ExtendedCaptchaBridgeError } from "./captcha-runtime-bridge";
import { installExtendedCaptchaInitInstrumentation } from "./captcha-instrumentation";

const chromiumExecutableExists = existsSync(chromium.executablePath());
if (process.env.CI && !chromiumExecutableExists) throw new Error("Chromium is required for browser-realm tests in CI");
const describeWithChromium = chromiumExecutableExists ? describe : describe.skip;
const origin = "https://site.example";
const pageUrl = `${origin}/signup`;
const windowsUserAgent = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0.0.0 Safari/537.36";

describeWithChromium("extended CAPTCHA application in a real Chromium page", () => {
  let browser: Browser | null = null;

  beforeAll(async () => {
    browser = await chromium.launch({ headless: true });
  });

  afterAll(async () => {
    await browser?.close();
  });

  it("applies FunCaptcha only to its exact field without invoking page callbacks or events", async () => {
    if (!browser) throw new Error("Chromium did not start");
    const { context, page } = await openPage(`
      <form id="signup">
        <div id="arkose-widget"></div>
        <input name="fc-token" oninput="window.inputEventCalled = true" onchange="window.changeEventCalled = true">
      </form>
      <form id="unrelated"><input name="fc-token"><div data-callback="unrelatedCallback"></div></form>
      <script>
        window.ArkoseEnforcement = function () {};
        new window.ArkoseEnforcement({ publicKey: "arkose-public-key", selector: "#arkose-widget", onCompleted: (value) => { window.appliedCaptcha = value; } });
        window.unrelatedCallback = () => { window.unrelatedCalled = true; };
      </script>
    `);
    try {
      const contract = await requiredContract(page, "funcaptcha");
      const receipt = await applyExtendedCaptchaSolution(page, contract, {
        provider: "capmonster",
        kind: "funcaptcha",
        token: "arkose-token",
        solution: { token: "arkose-token", userAgent: windowsUserAgent }
      });

      expect(receipt).toMatchObject({ kind: "funcaptcha", method: "token_field" });
      expect(receipt).not.toHaveProperty("callbackInvoked");
      expect(await page.locator("form#signup input[name='fc-token']").inputValue()).toBe("arkose-token");
      expect(await page.locator("form#unrelated input[name='fc-token']").inputValue()).toBe("");
      expect(await page.evaluate(() => (window as typeof window & { appliedCaptcha?: string }).appliedCaptcha)).toBeUndefined();
      expect(await page.evaluate(() => (window as typeof window & { unrelatedCalled?: boolean }).unrelatedCalled)).not.toBe(true);
      expect(await page.evaluate(() => ({
        input: (window as typeof window & { inputEventCalled?: boolean }).inputEventCalled,
        change: (window as typeof window & { changeEventCalled?: boolean }).changeEventCalled
      }))).toEqual({ input: undefined, change: undefined });
    } finally {
      await context.close();
    }
  });

  it("never invokes a page callback that would navigate, submit or send a request", async () => {
    if (!browser) throw new Error("Chromium did not start");
    const { context, page, documentRequests, mutationRequests, mutationBodies } = await openPage(`
      <form id="signup" method="post" action="/signup">
        <div data-funcaptcha data-pkey="arkose-public-key" data-callback="captchaDone"></div>
        <input name="fc-token">
      </form>
      <script>
        window.captchaDone = () => {
          fetch("/unexpected-write", { method: "POST", body: "mutated=yes" });
          document.querySelector("#signup").requestSubmit();
          window.location.href = "/unexpected";
        };
      </script>
    `);
    try {
      const contract = await requiredContract(page, "funcaptcha");
      const receipt = await applyExtendedCaptchaSolution(page, contract, {
        provider: "capmonster",
        kind: "funcaptcha",
        token: "arkose-token",
        solution: { token: "arkose-token", userAgent: windowsUserAgent }
      });
      expect(receipt).toMatchObject({ method: "token_field", currentUrl: pageUrl });
      expect(await page.locator("input[name='fc-token']").inputValue()).toBe("arkose-token");
      expect(documentRequests()).toBe(1);
      expect(mutationRequests()).toBe(0);

      // The exact response field remains ordinary form data. Only this later,
      // explicit submit is allowed to produce the write.
      await Promise.all([
        page.waitForNavigation({ waitUntil: "domcontentloaded" }),
        page.locator("form#signup").evaluate((form) => (form as HTMLFormElement).requestSubmit())
      ]);
      expect(mutationRequests()).toBe(1);
      expect(mutationBodies()).toContain("fc-token=arkose-token");
    } finally {
      await context.close();
    }
  });

  it("uses pre-navigation Arkose initialization only to bind the exact field, not to invoke its callback", async () => {
    if (!browser) throw new Error("Chromium did not start");
    const { context, page } = await openPage(`
      <form id="signup"><div id="arkose-widget"></div><input name="fc-token"></form>
      <script>
        window.ArkoseEnforcement = function () {};
        new window.ArkoseEnforcement({
          publicKey: "arkose-real-key",
          selector: "#arkose-widget",
          onCompleted: (token) => { window.instrumentedArkoseToken = token; }
        });
      </script>
    `);
    try {
      const contract = await requiredContract(page, "funcaptcha");
      expect(contract).toHaveProperty("instrumentationId");
      const receipt = await applyExtendedCaptchaSolution(page, contract, {
        provider: "capmonster",
        kind: "funcaptcha",
        token: "instrumented-arkose-token",
        solution: { token: "instrumented-arkose-token", userAgent: windowsUserAgent }
      });
      expect(receipt).toMatchObject({ method: "token_field" });
      expect(receipt).not.toHaveProperty("callbackInvoked");
      expect(await page.evaluate(() => (window as typeof window & { instrumentedArkoseToken?: string }).instrumentedArkoseToken))
        .toBeUndefined();
    } finally {
      await context.close();
    }
  });

  it("creates and verifies the exact GeeTest v3 structured fields", async () => {
    if (!browser) throw new Error("Chromium did not start");
    const { context, page } = await openPage(`
      <form id="signup">
        <div data-geetest-v3 data-gt="geetest-public-key" data-challenge="geetest-challenge-value" data-callback="geetestDone"></div>
      </form>
      <script>window.geetestDone = (value) => { window.geetestPayload = value; };</script>
    `);
    try {
      const contract = await requiredContract(page, "geetest_v3");
      const receipt = await applyExtendedCaptchaSolution(page, contract, {
        provider: "capmonster",
        kind: "geetest_v3",
        solution: { challenge: "solved-challenge", validate: "solved-validate", seccode: "solved-seccode" }
      });

      expect(receipt).toMatchObject({ method: "structured_fields" });
      expect(receipt).not.toHaveProperty("callbackInvoked");
      expect(await readNamedFields(page, ["geetest_challenge", "geetest_validate", "geetest_seccode"])).toEqual({
        geetest_challenge: "solved-challenge",
        geetest_validate: "solved-validate",
        geetest_seccode: "solved-seccode"
      });
    } finally {
      await context.close();
    }
  });

  it("rejects a GeeTest v4 solution for a different captcha id without changing the form", async () => {
    if (!browser) throw new Error("Chromium did not start");
    const { context, page } = await openPage(`<form id="signup"><div data-geetest-v4 data-captcha-id="geetest-v4-id"></div></form>`);
    try {
      const contract = await requiredContract(page, "geetest_v4");
      await expect(applyExtendedCaptchaSolution(page, contract, {
        provider: "capmonster",
        kind: "geetest_v4",
        solution: {
          captcha_id: "different-id",
          lot_number: "lot",
          pass_token: "pass",
          gen_time: "time",
          captcha_output: "output"
        }
      })).rejects.toMatchObject({ code: "unsafe_solution" } satisfies Partial<ExtendedCaptchaApplicationError>);
      expect(await page.locator("form#signup input").count()).toBe(0);
    } finally {
      await context.close();
    }
  });

  it.each([
    {
      name: "Cloudflare clearance",
      html: `<main data-cloudflare-challenge="cf_clearance" data-sitekey="cf-clearance-key"></main><script src="https://challenges.cloudflare.com/cdn-cgi/challenge-platform/h/g/orchestrate/chl_page/v1"></script>`,
      kind: "cloudflare_challenge" as const,
      result: { provider: "capmonster" as const, kind: "cloudflare_challenge" as const, solution: { cloudflareTaskType: "cf_clearance" as const, cf_clearance: "cf-cookie-value" } },
      cookieName: "cf_clearance",
      cookieValue: "cf-cookie-value"
    },
    {
      name: "DataDome",
      html: `<script src="https://ct.captcha-delivery.com/i.js"></script><iframe data-datadome-captcha src="https://geo.captcha-delivery.com/captcha/?referer=${encodeURIComponent(pageUrl)}&cid=public"></iframe>`,
      kind: "datadome" as const,
      result: { provider: "capmonster" as const, kind: "datadome" as const, solution: { domains: { "site.example": { cookies: { datadome: "dd-cookie-value" }, localStorage: null } } } },
      cookieName: "datadome",
      cookieValue: "dd-cookie-value"
    },
    {
      name: "AWS WAF",
      html: `<script src="/aws/challenge.js"></script>`,
      kind: "aws_waf" as const,
      result: { provider: "capmonster" as const, kind: "aws_waf" as const, solution: { cookies: { "aws-waf-token": "aws-cookie-value" }, userAgent: windowsUserAgent } },
      cookieName: "aws-waf-token",
      cookieValue: "aws-cookie-value"
    }
  ])("sets $name cookie only on the current origin and reloads", async ({ html, kind, result, cookieName, cookieValue }) => {
    if (!browser) throw new Error("Chromium did not start");
    const { context, page, documentRequests } = await openPage(html);
    try {
      const contract = await requiredContract(page, kind);
      const receipt = await applyExtendedCaptchaSolution(page, contract, result);
      expect(receipt).toMatchObject({ method: "origin_cookie", cookieName, reloaded: true });
      expect(documentRequests()).toBe(2);
      const cookies = await context.cookies(pageUrl);
      expect(cookies).toContainEqual(expect.objectContaining({ name: cookieName, value: cookieValue, domain: "site.example" }));
    } finally {
      await context.close();
    }
  });

  it("ignores arbitrary DataDome result domains and fails without setting a cookie", async () => {
    if (!browser) throw new Error("Chromium did not start");
    const { context, page } = await openPage(`<script src="https://ct.captcha-delivery.com/i.js"></script><iframe data-datadome-captcha src="https://geo.captcha-delivery.com/captcha/?referer=${encodeURIComponent(pageUrl)}"></iframe>`);
    try {
      const contract = await requiredContract(page, "datadome");
      await expect(applyExtendedCaptchaSolution(page, contract, {
        provider: "capmonster",
        kind: "datadome",
        solution: { domains: { "attacker.example": { cookies: { datadome: "stolen" }, localStorage: null } } }
      })).rejects.toMatchObject({ code: "unsafe_solution" } satisfies Partial<ExtendedCaptchaApplicationError>);
      expect((await context.cookies(pageUrl)).some((cookie) => cookie.name === "datadome")).toBe(false);
    } finally {
      await context.close();
    }
  });

  it("builds DataDome provider input from the current browser cookie and exact job proxy", async () => {
    if (!browser) throw new Error("Chromium did not start");
    const { context, page } = await openPage(`<script src="https://ct.captcha-delivery.com/i.js"></script><iframe data-datadome-captcha src="https://geo.captcha-delivery.com/captcha/?referer=${encodeURIComponent(pageUrl)}"></iframe>`);
    try {
      await context.addCookies([{ name: "datadome", value: "browser-dd-cookie", url: `${origin}/` }]);
      const contract = await requiredContract(page, "datadome");
      const input = await buildExtendedCaptchaSolveInput(page, contract, {
        proxy: { protocol: "http", host: "192.0.2.10", port: 8080, username: "proxy-user", password: "proxy-pass" }
      });
      expect(input).toMatchObject({
        kind: "datadome",
        websiteURL: pageUrl,
        metadata: { datadomeCookie: "datadome=browser-dd-cookie" },
        proxy: { host: "192.0.2.10", port: 8080 }
      });
      expect(input.kind === "datadome" ? input.metadata : null).not.toHaveProperty("datadomeVersion");
    } finally {
      await context.close();
    }
  });

  it("sends datadomeVersion=new only for a proven modern c.js flow", async () => {
    if (!browser) throw new Error("Chromium did not start");
    const { context, page } = await openPage(`<script src="https://ct.captcha-delivery.com/c.js"></script><iframe data-datadome-captcha src="https://geo.captcha-delivery.com/captcha/?referer=${encodeURIComponent(pageUrl)}"></iframe>`);
    try {
      await context.addCookies([{ name: "datadome", value: "browser-dd-cookie", url: `${origin}/` }]);
      const contract = await requiredContract(page, "datadome");
      expect(contract).toMatchObject({ scriptVersion: "modern_c" });
      const input = await buildExtendedCaptchaSolveInput(page, contract, {
        proxy: { protocol: "http", host: "192.0.2.10", port: 8080, username: "proxy-user", password: "proxy-pass" }
      });
      expect(input).toMatchObject({
        kind: "datadome",
        metadata: { datadomeCookie: "datadome=browser-dd-cookie", datadomeVersion: "new" }
      });
    } finally {
      await context.close();
    }
  });

  it("refreshes a proven GeeTest v3 challenge immediately before provider dispatch", async () => {
    if (!browser) throw new Error("Chromium did not start");
    const fixture = await openGeeTestV3RefreshPage((requestNumber) => `challenge-${requestNumber}`);
    try {
      const contract = await requiredContract(fixture.page, "geetest_v3");
      expect(contract).toMatchObject({
        challenge: "challenge-1",
        refresh: { url: `${origin}/captcha/geetest-v3`, gtPath: ["payload", "gt"], challengePath: ["payload", "challenge"] }
      });
      const input = await buildExtendedCaptchaSolveInput(fixture.page, contract);
      expect(input).toMatchObject({ kind: "geetest_v3", gt: "gt-fresh-key", challenge: "challenge-2" });
      expect(fixture.requestCount()).toBe(2);
    } finally {
      await fixture.context.close();
    }
  });

  it("fails closed when GeeTest v3 has no replayable freshness proof", async () => {
    if (!browser) throw new Error("Chromium did not start");
    const { context, page } = await openPage(`<form id="signup"><div data-geetest-v3 data-gt="geetest-public-key" data-challenge="already-loaded-challenge"></div></form>`);
    try {
      const contract = await requiredContract(page, "geetest_v3");
      await expect(buildExtendedCaptchaSolveInput(page, contract)).rejects.toMatchObject({
        code: "stale_contract"
      } satisfies Partial<ExtendedCaptchaBridgeError>);
    } finally {
      await context.close();
    }
  });

  it("fails closed when a GeeTest v3 refresh repeats the already loaded challenge", async () => {
    if (!browser) throw new Error("Chromium did not start");
    const fixture = await openGeeTestV3RefreshPage(() => "unchanged-challenge");
    try {
      const contract = await requiredContract(fixture.page, "geetest_v3");
      await expect(buildExtendedCaptchaSolveInput(fixture.page, contract)).rejects.toMatchObject({
        code: "stale_contract"
      } satisfies Partial<ExtendedCaptchaBridgeError>);
      expect(fixture.requestCount()).toBe(2);
    } finally {
      await fixture.context.close();
    }
  });

  it("fails closed when a Cloudflare provider task would not use a Windows browser UA", async () => {
    if (!browser) throw new Error("Chromium did not start");
    const context = await browser.newContext();
    const { page } = await loadInContext(context, `<form id="signup"><div data-cf-challenge data-sitekey="cf-site-key-123" data-action="register" data-cdata="data-value" data-chl-page-data="page-data"></div><input name="cf-turnstile-response"></form>`);
    try {
      const contract = await requiredContract(page, "cloudflare_challenge");
      await expect(buildExtendedCaptchaSolveInput(page, contract)).rejects.toMatchObject({
        code: "unsupported_user_agent"
      } satisfies Partial<ExtendedCaptchaBridgeError>);
    } finally {
      await context.close();
    }
  });

  async function openPage(html: string) {
    if (!browser) throw new Error("Chromium is unavailable");
    const context = await browser.newContext({ userAgent: windowsUserAgent });
    return { context, ...(await loadInContext(context, html)) };
  }

  async function openGeeTestV3RefreshPage(challengeForRequest: (requestNumber: number) => string) {
    if (!browser) throw new Error("Chromium is unavailable");
    const context = await browser.newContext({ userAgent: windowsUserAgent });
    await installExtendedCaptchaInitInstrumentation(context);
    const page = await context.newPage();
    let refreshRequests = 0;
    await page.route("**/*", async (route) => {
      const requestUrl = new URL(route.request().url());
      if (route.request().resourceType() === "document" && route.request().url() === pageUrl) {
        await route.fulfill({
          contentType: "text/html",
          body: `<form id="signup"><div id="geetest-widget"></div></form><script>
            window.initGeetest = (_config, ready) => ready({ appendTo: () => {}, onSuccess: () => {} });
            fetch("/captcha/geetest-v3").then((response) => response.json()).then(({ payload }) => {
              window.initGeetest(payload, (instance) => instance.appendTo("#geetest-widget"));
              window.geetestFixtureReady = true;
            });
          </script>`
        });
      } else if (requestUrl.origin === origin && requestUrl.pathname === "/captcha/geetest-v3") {
        refreshRequests += 1;
        await route.fulfill({
          contentType: "application/json",
          body: JSON.stringify({ payload: { gt: "gt-fresh-key", challenge: challengeForRequest(refreshRequests) } })
        });
      } else {
        await route.fulfill({ contentType: "application/javascript", body: "" });
      }
    });
    await page.goto(pageUrl, { waitUntil: "domcontentloaded" });
    await page.waitForFunction(() => {
      const state = (window as typeof window & Record<PropertyKey, unknown>)[Symbol.for("veriflow.extendedCaptcha.init.v1")] as
        { read?: () => Array<{ family?: string }> } | undefined;
      const families = state?.read?.().map((record) => record.family) ?? [];
      return families.includes("geetest_v3") && families.includes("geetest_v3_refresh");
    });
    return { context, page, requestCount: () => refreshRequests };
  }
});

async function loadInContext(context: BrowserContext, html: string) {
  await installExtendedCaptchaInitInstrumentation(context);
  const page = await context.newPage();
  let requests = 0;
  let writes = 0;
  const writeBodies: string[] = [];
  await page.route("**/*", async (route) => {
    if (route.request().method() !== "GET") {
      writes += 1;
      writeBodies.push(route.request().postData() ?? "");
    }
    if (route.request().resourceType() === "document" && route.request().url() === pageUrl) {
      requests += 1;
      await route.fulfill({ contentType: "text/html", body: html });
    } else {
      await route.fulfill({ contentType: "application/javascript", body: "" });
    }
  });
  await page.goto(pageUrl, { waitUntil: "domcontentloaded" });
  return {
    page,
    documentRequests: () => requests,
    mutationRequests: () => writes,
    mutationBodies: () => writeBodies.join("\n")
  };
}

async function requiredContract(page: Page, kind: Parameters<typeof detectExtendedCaptchaChallenge>[1]["expectedKind"]) {
  const contract = await detectExtendedCaptchaChallenge(page, { expectedOrigin: origin, expectedKind: kind });
  if (!contract) throw new Error("Expected CAPTCHA contract was not detected");
  return contract;
}

async function readNamedFields(page: Page, names: string[]) {
  return page.locator("form#signup").evaluate((form, fieldNames) => Object.fromEntries(fieldNames.map((name) => [
    name,
    (form.querySelector<HTMLInputElement | HTMLTextAreaElement>(`[name='${name}']`)?.value ?? null)
  ])), names);
}
