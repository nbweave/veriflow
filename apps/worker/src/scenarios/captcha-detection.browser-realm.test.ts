import { existsSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { chromium, type Browser, type Page } from "playwright";
import { detectExtendedCaptchaChallenge, ExtendedCaptchaDetectionError } from "./captcha-detection";
import { installExtendedCaptchaInitInstrumentation } from "./captcha-instrumentation";

const chromiumExecutableExists = existsSync(chromium.executablePath());
if (process.env.CI && !chromiumExecutableExists) throw new Error("Chromium is required for browser-realm tests in CI");
const describeWithChromium = chromiumExecutableExists ? describe : describe.skip;
const origin = "https://site.example";
const pageUrl = `${origin}/signup`;

describeWithChromium("extended CAPTCHA detection in the browser realm", () => {
  let browser: Browser | null = null;

  beforeAll(async () => {
    browser = await chromium.launch({ headless: true });
  });

  afterAll(async () => {
    await browser?.close();
  });

  it.each([
    {
      name: "Cloudflare token challenge",
      html: `<form id="signup"><div data-cf-challenge data-sitekey="cf-site-key-123" data-action="register" data-cdata="opaque-data" data-chl-page-data="opaque-page-data"></div><input name="cf-turnstile-response"></form>`,
      expected: { kind: "cloudflare_challenge", mode: "token", websiteKey: "cf-site-key-123" }
    },
    {
      name: "Cloudflare clearance challenge",
      html: `<main data-cloudflare-challenge="cf_clearance" data-sitekey="cf-clearance-key"></main><script src="https://challenges.cloudflare.com/cdn-cgi/challenge-platform/h/g/orchestrate/chl_page/v1"></script>`,
      expected: { kind: "cloudflare_challenge", mode: "cf_clearance", websiteKey: "cf-clearance-key" }
    },
    {
      name: "GeeTest v3",
      html: `<form id="signup"><div data-geetest-v3 data-gt="geetest-public-key" data-challenge="geetest-challenge-value" data-api-server="api.geetest.com"></div></form>`,
      expected: { kind: "geetest_v3", gt: "geetest-public-key", challenge: "geetest-challenge-value", formSelector: "form#signup" }
    },
    {
      name: "GeeTest v4",
      html: `<form id="signup"><div data-geetest-v4 data-captcha-id="geetest-v4-id" data-get-lib="https://static.geetest.com/v4/get.php" data-init-parameters='{"riskType":"slide","language":"en"}'></div></form>`,
      expected: { kind: "geetest_v4", gt: "geetest-v4-id", formSelector: "form#signup", initParameters: { riskType: "slide", language: "en" } }
    },
    {
      name: "DataDome",
      html: `<script src="https://ct.captcha-delivery.com/i.js"></script><iframe data-datadome-captcha src="https://geo.captcha-delivery.com/captcha/?referer=${encodeURIComponent(pageUrl)}&cid=public"></iframe>`,
      expected: { kind: "datadome", scriptVersion: "legacy_i", captchaUrl: expect.stringContaining("geo.captcha-delivery.com/captcha/") }
    },
    {
      name: "AWS WAF",
      html: `<main data-aws-waf data-aws-waf-key="aws-public-key" data-aws-waf-context="aws-context" data-aws-waf-iv="aws-iv"></main><script src="/aws/challenge.js"></script><script src="/aws/captcha.js"></script>`,
      expected: { kind: "aws_waf", mode: "challenge", websiteKey: "aws-public-key", context: "aws-context", iv: "aws-iv" }
    },
    {
      name: "FunCaptcha",
      html: `<form id="signup"><div data-funcaptcha data-pkey="arkose-public-key" data-callback="captchaCallbacks.done"><iframe src="https://client-api.arkoselabs.com/fc/gc/?pk=arkose-public-key"></iframe></div><input name="fc-token"></form>`,
      expected: { kind: "funcaptcha", websitePublicKey: "arkose-public-key", formSelector: "form#signup", callbackName: "captchaCallbacks.done" }
    }
  ])("detects one exact $name contract", async ({ html, expected }) => {
    if (!browser) throw new Error("Chromium did not start");
    const page = await openPage(html);
    try {
      await expect(detectExtendedCaptchaChallenge(page, { expectedOrigin: origin })).resolves.toMatchObject(expected);
    } finally {
      await page.close();
    }
  });

  it.each([
    {
      name: "turnstile.render",
      html: `<form id="signup"><div id="cf-widget"></div><input name="cf-turnstile-response"></form><script>
        window.turnstile = { render: () => "widget-id" };
        window.turnstile.render(document.querySelector("#cf-widget"), { sitekey: "cf-real-key", action: "register", cData: "real-data", chlPageData: "real-page-data", callback: (token) => { window.realCallbackToken = token; } });
      </script>`,
      expected: { kind: "cloudflare_challenge", mode: "token", websiteKey: "cf-real-key", instrumentationId: expect.stringMatching(/^captcha-init-/) }
    },
    {
      name: "turnstile.render Cloudflare clearance",
      html: `<form id="challenge-form" action="/cdn-cgi/challenge-platform/h/g/orchestrate/chl_page/?__cf_chl_f_tk=fresh"><div id="cf-widget"></div></form>
        <script src="https://challenges.cloudflare.com/cdn-cgi/challenge-platform/h/g/orchestrate/chl_page/v1"></script>
        <script>
          window.turnstile = { render: () => "widget-id" };
          window.turnstile.render(document.querySelector("#cf-widget"), { sitekey: "cf-clearance-real-key" });
        </script>`,
      expected: { kind: "cloudflare_challenge", mode: "cf_clearance", websiteKey: "cf-clearance-real-key" }
    },
    {
      name: "turnstile.render Cloudflare Waiting Room",
      html: `<title>Waiting Room powered by Cloudflare</title>
        <main id="waiting-room"></main>
        <script src="https://challenges.cloudflare.com/cdn-cgi/challenge-platform/h/b/waitingroom/v1"></script>
        <script>
          window.turnstile = { render: () => "waiting-room-widget" };
          window.turnstile.render(document.querySelector("#waiting-room"), { sitekey: "cf-wait-live-key" });
        </script>`,
      expected: {
        kind: "cloudflare_waiting_room",
        websiteKey: "cf-wait-live-key",
        scriptUrls: ["https://challenges.cloudflare.com/cdn-cgi/challenge-platform/h/b/waitingroom/v1"]
      }
    },
    {
      name: "initGeetest",
      html: `<form id="signup"><div id="geetest-widget"></div></form><script>
        window.initGeetest = (_config, ready) => ready({ appendTo: () => {}, onSuccess: () => {} });
        window.initGeetest({ gt: "gt-real-key", challenge: "gt-real-challenge", api_server: "api.geetest.com" }, (instance) => {
          instance.appendTo("#geetest-widget"); instance.onSuccess(() => { window.geetestCompleted = true; });
        });
      </script>`,
      expected: { kind: "geetest_v3", gt: "gt-real-key", challenge: "gt-real-challenge", instrumentationId: expect.stringMatching(/^captcha-init-/) }
    },
    {
      name: "initGeetest4",
      html: `<form id="signup"><div id="geetest4-widget"></div></form><script>
        window.initGeetest4 = (_config, ready) => ready({ appendTo: () => {}, onSuccess: () => {} });
        window.initGeetest4({ captchaId: "gt4-real-key", language: "en" }, (instance) => instance.appendTo("#geetest4-widget"));
      </script>`,
      expected: { kind: "geetest_v4", gt: "gt4-real-key", instrumentationId: expect.stringMatching(/^captcha-init-/) }
    },
    {
      name: "Arkose constructor",
      html: `<form id="signup"><div id="arkose-widget"></div><input name="fc-token"></form><script>
        window.ArkoseEnforcement = function () {};
        new window.ArkoseEnforcement({ publicKey: "arkose-real-key", selector: "#arkose-widget", apiSubdomain: "client-api.arkoselabs.com", data: { blob: "public-blob" }, onCompleted: (token) => { window.arkoseCompleted = token; } });
      </script>`,
      expected: { kind: "funcaptcha", websitePublicKey: "arkose-real-key", instrumentationId: expect.stringMatching(/^captcha-init-/) }
    }
  ])("observes the real $name initialization pattern before navigation", async ({ html, expected }) => {
    if (!browser) throw new Error("Chromium did not start");
    const page = await openPage(html);
    try {
      await expect(detectExtendedCaptchaChallenge(page, { expectedOrigin: origin })).resolves.toMatchObject(expected);
    } finally {
      await page.close();
    }
  });

  it("fails closed for a synthetic Waiting Room data attribute", async () => {
    if (!browser) throw new Error("Chromium did not start");
    const page = await openPage(`
      <title>Waiting Room powered by Cloudflare</title>
      <main data-cloudflare-waiting-room data-sitekey="synthetic-key"></main>
      <script src="https://challenges.cloudflare.com/cdn-cgi/challenge-platform/h/b/waitingroom/v1"></script>
    `);
    try {
      await expect(detectExtendedCaptchaChallenge(page, { expectedOrigin: origin })).rejects.toMatchObject({
        code: "unsafe_metadata"
      } satisfies Partial<ExtendedCaptchaDetectionError>);
    } finally {
      await page.close();
    }
  });

  it("fails closed when the live Waiting Room initialization has no Cloudflare script", async () => {
    if (!browser) throw new Error("Chromium did not start");
    const page = await openPage(`
      <title>Waiting Room powered by Cloudflare</title>
      <main id="waiting-room"></main>
      <script>
        window.turnstile = { render: () => "waiting-room-widget" };
        window.turnstile.render(document.querySelector("#waiting-room"), { sitekey: "cf-wait-live-key" });
      </script>
    `);
    try {
      await expect(detectExtendedCaptchaChallenge(page, { expectedOrigin: origin })).rejects.toMatchObject({
        code: "unsafe_metadata"
      } satisfies Partial<ExtendedCaptchaDetectionError>);
    } finally {
      await page.close();
    }
  });

  it("fails closed when the Waiting Room script is not an allowlisted Cloudflare resource", async () => {
    if (!browser) throw new Error("Chromium did not start");
    const page = await openPage(`
      <title>Waiting Room powered by Cloudflare</title>
      <main id="waiting-room"></main>
      <script src="https://attacker.example/cloudflare/waitingroom.js"></script>
      <script>
        window.turnstile = { render: () => "waiting-room-widget" };
        window.turnstile.render(document.querySelector("#waiting-room"), { sitekey: "cf-wait-live-key" });
      </script>
    `);
    try {
      await expect(detectExtendedCaptchaChallenge(page, { expectedOrigin: origin })).rejects.toMatchObject({
        code: "unsafe_metadata"
      } satisfies Partial<ExtendedCaptchaDetectionError>);
    } finally {
      await page.close();
    }
  });

  it("re-extracts the Waiting Room site key after a browser navigation", async () => {
    if (!browser) throw new Error("Chromium did not start");
    const page = await browser.newPage();
    await installExtendedCaptchaInitInstrumentation(page.context());
    let websiteKey = "cf-wait-initial-key";
    await page.route("**/*", async (route) => {
      if (route.request().resourceType() === "document" && route.request().url() === pageUrl) {
        await route.fulfill({
          contentType: "text/html",
          body: `<title>Waiting Room powered by Cloudflare</title>
            <main id="waiting-room"></main>
            <script src="https://challenges.cloudflare.com/cdn-cgi/challenge-platform/h/b/waitingroom/v1"></script>
            <script>
              window.turnstile = { render: () => "waiting-room-widget" };
              window.turnstile.render(document.querySelector("#waiting-room"), { sitekey: ${JSON.stringify(websiteKey)} });
            </script>`
        });
      } else {
        await route.fulfill({ contentType: "application/javascript", body: "" });
      }
    });
    try {
      await page.goto(pageUrl, { waitUntil: "domcontentloaded" });
      const initial = await detectExtendedCaptchaChallenge(page, { expectedOrigin: origin });
      expect(initial).toMatchObject({ kind: "cloudflare_waiting_room", websiteKey: "cf-wait-initial-key" });

      websiteKey = "cf-wait-fresh-key";
      await page.reload({ waitUntil: "domcontentloaded" });
      const fresh = await detectExtendedCaptchaChallenge(page, { expectedOrigin: origin });
      expect(fresh).toMatchObject({ kind: "cloudflare_waiting_room", websiteKey: "cf-wait-fresh-key" });
      expect(fresh?.fingerprint).not.toBe(initial?.fingerprint);
    } finally {
      await page.close();
    }
  });

  it("fails closed for mixed challenge families", async () => {
    if (!browser) throw new Error("Chromium did not start");
    const page = await openPage(`
      <form id="signup">
        <div data-geetest-v3 data-gt="geetest-public-key" data-challenge="geetest-challenge-value"></div>
        <div data-funcaptcha data-pkey="arkose-public-key"></div><input name="fc-token">
      </form>
    `);
    try {
      await expect(detectExtendedCaptchaChallenge(page, { expectedOrigin: origin })).rejects.toMatchObject({
        code: "ambiguous_challenge"
      } satisfies Partial<ExtendedCaptchaDetectionError>);
    } finally {
      await page.close();
    }
  });

  it("rejects an arbitrary DataDome-like provider domain", async () => {
    if (!browser) throw new Error("Chromium did not start");
    const page = await openPage(`<iframe data-datadome-captcha src="https://attacker.example/captcha/?referer=${encodeURIComponent(pageUrl)}"></iframe>`);
    try {
      await expect(detectExtendedCaptchaChallenge(page, { expectedOrigin: origin })).rejects.toMatchObject({
        code: "unsafe_metadata"
      } satisfies Partial<ExtendedCaptchaDetectionError>);
    } finally {
      await page.close();
    }
  });

  it("distinguishes modern DataDome c.js from legacy i.js using allowlisted current-navigation resources", async () => {
    if (!browser) throw new Error("Chromium did not start");
    const page = await openPage(`
      <script src="https://ct.captcha-delivery.com/c.js?build=modern"></script>
      <iframe data-datadome-captcha src="https://geo.captcha-delivery.com/captcha/?referer=${encodeURIComponent(pageUrl)}&cid=public"></iframe>
    `);
    try {
      await expect(detectExtendedCaptchaChallenge(page, { expectedOrigin: origin, expectedKind: "datadome" }))
        .resolves.toMatchObject({ kind: "datadome", scriptVersion: "modern_c", scriptUrls: [expect.stringContaining("/c.js?")] });
    } finally {
      await page.close();
    }
  });

  it.each([
    {
      name: "no proven DataDome script",
      scripts: ""
    },
    {
      name: "mixed c.js and i.js generations",
      scripts: `<script src="https://ct.captcha-delivery.com/c.js"></script><script src="https://ct.captcha-delivery.com/i.js"></script>`
    },
    {
      name: "lookalike c.js on an untrusted host",
      scripts: `<script src="https://attacker.example/c.js"></script>`
    }
  ])("fails closed for $name", async ({ scripts }) => {
    if (!browser) throw new Error("Chromium did not start");
    const page = await openPage(`${scripts}<iframe data-datadome-captcha src="https://geo.captcha-delivery.com/captcha/?referer=${encodeURIComponent(pageUrl)}"></iframe>`);
    try {
      await expect(detectExtendedCaptchaChallenge(page, { expectedOrigin: origin, expectedKind: "datadome" })).rejects.toMatchObject({
        code: "unsafe_metadata"
      } satisfies Partial<ExtendedCaptchaDetectionError>);
    } finally {
      await page.close();
    }
  });

  it("rejects a page outside the authorized exact origin before DOM inspection", async () => {
    if (!browser) throw new Error("Chromium did not start");
    const page = await openPage(`<form id="signup"><div data-geetest-v3 data-gt="geetest-public-key" data-challenge="challenge-value"></div></form>`);
    try {
      await expect(detectExtendedCaptchaChallenge(page, { expectedOrigin: "https://other.example" })).rejects.toMatchObject({
        code: "origin_mismatch"
      } satisfies Partial<ExtendedCaptchaDetectionError>);
    } finally {
      await page.close();
    }
  });

  async function openPage(html: string): Promise<Page> {
    if (!browser) throw new Error("Chromium is unavailable");
    const page = await browser.newPage();
    await installExtendedCaptchaInitInstrumentation(page.context());
    await page.route("**/*", async (route) => {
      if (route.request().resourceType() === "document" && route.request().url() === pageUrl) {
        await route.fulfill({ contentType: "text/html", body: html });
      } else {
        await route.fulfill({ contentType: "application/javascript", body: "" });
      }
    });
    await page.goto(pageUrl, { waitUntil: "domcontentloaded" });
    return page;
  }
});
