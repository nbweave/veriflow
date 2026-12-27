import { existsSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { chromium, type Browser } from "playwright";
import { discoverCaptchaChallenge, injectCaptchaToken } from "./playwright-steps";

const chromiumExecutableExists = existsSync(chromium.executablePath());
if (process.env.CI && !chromiumExecutableExists) throw new Error("Chromium is required for browser-realm tests in CI");
const describeWithChromium = chromiumExecutableExists ? describe : describe.skip;

describeWithChromium("legacy CAPTCHA field application in a real Chromium page", () => {
  let browser: Browser | null = null;

  beforeAll(async () => {
    browser = await chromium.launch({ headless: true });
  });

  afterAll(async () => {
    await browser?.close();
  });

  it("sets the exact response field without callbacks, events or network writes", async () => {
    if (!browser) throw new Error("Chromium did not start");
    const context = await browser.newContext();
    const page = await context.newPage();
    let mutationRequests = 0;
    await page.route("https://site.example/**", async (route) => {
      if (route.request().method() !== "GET") mutationRequests += 1;
      await route.fulfill({
        contentType: "text/html",
        body: `<form id="signup" method="post">
          <div class="g-recaptcha" data-sitekey="site-key" data-callback="captchaDone"></div>
          <textarea name="g-recaptcha-response" oninput="window.inputCalled=true" onchange="window.changeCalled=true"></textarea>
        </form>
        <script>
          window.captchaDone = () => {
            fetch("/unexpected", { method: "POST" });
            document.querySelector("#signup").requestSubmit();
          };
        </script>`
      });
    });
    try {
      await page.goto("https://site.example/signup", { waitUntil: "domcontentloaded" });
      await injectCaptchaToken(page, "recaptcha_v2", "form#signup textarea[name='g-recaptcha-response']", "provider-token");

      expect(await page.locator("textarea[name='g-recaptcha-response']").inputValue()).toBe("provider-token");
      expect(await page.evaluate(() => ({
        input: (window as typeof window & { inputCalled?: boolean }).inputCalled,
        change: (window as typeof window & { changeCalled?: boolean }).changeCalled
      }))).toEqual({ input: undefined, change: undefined });
      expect(mutationRequests).toBe(0);
    } finally {
      await context.close();
    }
  });

  it("rejects mixed legacy CAPTCHA families before selecting a site key", async () => {
    if (!browser) throw new Error("Chromium did not start");
    const page = await browser.newPage();
    try {
      await page.setContent(`
        <div class="g-recaptcha" data-sitekey="recaptcha-site-key"></div>
        <div class="h-captcha" data-sitekey="hcaptcha-site-key"></div>
      `);
      await expect(discoverCaptchaChallenge(page)).rejects.toMatchObject({
        errorType: "captcha",
        context: expect.objectContaining({ manualReviewCode: "legacy_captcha_ambiguous" })
      });
    } finally {
      await page.close();
    }
  });

  it("discovers fresh invisible Enterprise and data-s metadata from the live widget", async () => {
    if (!browser) throw new Error("Chromium did not start");
    const page = await browser.newPage();
    await page.route("**/*", (route) => route.fulfill({ contentType: "text/javascript", body: "" }));
    try {
      await page.setContent(`
        <script src="https://www.google.com/recaptcha/enterprise.js"></script>
        <div class="g-recaptcha" data-sitekey="enterprise-site-key" data-size="invisible" data-s="fresh-data-s">
          <iframe src="https://www.google.com/recaptcha/enterprise/anchor?k=enterprise-site-key&size=invisible"></iframe>
        </div>
      `);

      await expect(discoverCaptchaChallenge(page)).resolves.toEqual({
        kind: "recaptcha_v2_enterprise",
        apiDomain: "google.com",
        siteKey: "enterprise-site-key",
        isInvisible: true,
        recaptchaDataSValue: "fresh-data-s"
      });
    } finally {
      await page.close();
    }
  });

  it.each([
    [`<script src="https://www.recaptcha.net/recaptcha/api.js"></script><div class="g-recaptcha" data-sitekey="same-site-key"></div>`, { kind: "recaptcha_v2", siteKey: "same-site-key", apiDomain: "recaptcha.net" }],
    [`<script src="https://www.recaptcha.net/recaptcha/api.js?render=same-site-key"></script><div class="g-recaptcha" data-sitekey="same-site-key" data-action="register">Go</div>`, { kind: "recaptcha_v3", siteKey: "same-site-key", apiDomain: "recaptcha.net", action: "register" }],
    [`<div class="cf-turnstile" data-sitekey="same-site-key" data-action="register"></div>`, { kind: "turnstile", siteKey: "same-site-key", action: "register" }],
    [`<script>turnstile.render('#widget', {sitekey:'same-site-key', action:'register'});</script>`, { kind: "turnstile", siteKey: "same-site-key", action: "register" }],
  ])("preserves the exact provider metadata: %s", async (html, expected) => {
    const page = await browser!.newPage();
    await page.route("**/*", (route) => route.fulfill({ contentType: "text/javascript", body: "" }));
    try {
      await page.setContent(html as string);
      await expect(discoverCaptchaChallenge(page)).resolves.toEqual(expected);
    } finally { await page.close(); }
  });

  it.each([
    `<div class="cf-turnstile" data-sitekey="same-site-key" data-action="register"></div><script>turnstile.render('#widget',{sitekey:'same-site-key',action:'login'});</script>`,
    `<script src="https://www.google.com/recaptcha/api.js"></script><iframe src="https://www.recaptcha.net/recaptcha/api2/anchor?k=same-site-key"></iframe>`,
    `<script src="https://www.google.com/recaptcha/api.js?render=same-site-key"></script><button data-sitekey="same-site-key" data-action="register"></button><script>grecaptcha.execute('same-site-key',{action:'login'});</script>`,
  ])("rejects conflicting metadata before provider dispatch: %s", async (html) => {
    const page = await browser!.newPage();
    await page.route("**/*", (route) => route.fulfill({ contentType: "text/javascript", body: "" }));
    try {
      await page.setContent(html);
      await expect(discoverCaptchaChallenge(page)).rejects.toMatchObject({ context: { manualReviewCode: "legacy_captcha_ambiguous" } });
    } finally { await page.close(); }
  });

  it("does not classify a generic Cloudflare challenge iframe as standard Turnstile", async () => {
    if (!browser) throw new Error("Chromium did not start");
    const page = await browser.newPage();
    await page.route("**/*", (route) => route.fulfill({ contentType: "text/html", body: "" }));
    try {
      await page.setContent(`
        <iframe src="https://challenges.cloudflare.com/cdn-cgi/challenge-platform/h/g/orchestrate/chl_page/v1?k=not-a-turnstile-key"></iframe>
      `, { waitUntil: "domcontentloaded" });
      await expect(discoverCaptchaChallenge(page, "turnstile")).resolves.toBeNull();
    } finally {
      await page.close();
    }
  });

  it("rejects an ambiguous exact response selector without modifying any field", async () => {
    if (!browser) throw new Error("Chromium did not start");
    const page = await browser.newPage();
    try {
      await page.setContent(`
        <form id="signup">
          <textarea class="captcha-response" name="g-recaptcha-response"></textarea>
          <textarea class="captcha-response" name="g-recaptcha-response"></textarea>
        </form>
      `);
      await expect(injectCaptchaToken(page, "recaptcha_v2", ".captcha-response", "provider-token"))
        .rejects.toThrow(/response selector is ambiguous/);
      expect(await page.locator(".captcha-response").evaluateAll((elements) =>
        elements.map((element) => (element as HTMLTextAreaElement).value))).toEqual(["", ""]);
    } finally {
      await page.close();
    }
  });

  it("never creates a response field in an arbitrary first form", async () => {
    if (!browser) throw new Error("Chromium did not start");
    const page = await browser.newPage();
    try {
      await page.setContent(`<form id="first"></form><form id="second"></form>`);
      await expect(injectCaptchaToken(page, "turnstile", undefined, "provider-token"))
        .rejects.toThrow(/response field was not found/);
      expect(await page.locator("input[name='cf-turnstile-response'], textarea[name='cf-turnstile-response']").count()).toBe(0);
      expect(await page.locator("form#first, form#second").count()).toBe(2);
    } finally {
      await page.close();
    }
  });

  it("rejects multiple implicit hCaptcha response fields instead of writing to either", async () => {
    if (!browser) throw new Error("Chromium did not start");
    const page = await browser.newPage();
    try {
      await page.setContent(`
        <form id="signup">
          <textarea name="h-captcha-response"></textarea>
          <textarea name="g-recaptcha-response"></textarea>
        </form>
      `);
      await expect(injectCaptchaToken(page, "hcaptcha", undefined, "provider-token"))
        .rejects.toThrow(/response selector is ambiguous/);
      expect(await page.locator("textarea[name='h-captcha-response']").inputValue()).toBe("");
      expect(await page.locator("textarea[name='g-recaptcha-response']").inputValue()).toBe("");
    } finally {
      await page.close();
    }
  });
});
