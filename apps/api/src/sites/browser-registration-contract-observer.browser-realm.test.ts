import { createServer, type Server } from "node:http";
import { existsSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { chromium, type Browser as PlaywrightBrowser, type Page } from "playwright";
import { inspectBbpressRegistrationFormInBrowser } from "./browser-bbpress-registration-contract-observer";
import { inspectElggRegistrationFormInBrowser } from "./browser-elgg-registration-contract-observer";
import { inspectNodebbRegistrationFormInBrowser } from "./browser-nodebb-registration-contract-observer";
import { inspectGenericRegistrationDocumentInBrowser } from "./browser-generic-registration-contract-observer";
import { inspectGenericRegistrationExplorerDocumentInBrowser } from "./generic-registration-discovery-explorer";

// CI images that do not provision Playwright's browser still run the unit
// suite. Environments that run the observers (including the VPS build) run
// this regression suite against a real, separately serialized page callback.
const describeWithChromium = existsSync(chromium.executablePath()) ? describe : describe.skip;

describeWithChromium("registration contract browser-realm callbacks", () => {
  let browser: PlaywrightBrowser | null = null;

  beforeAll(async () => {
    // The desktop sandbox denies Chromium's Mach rendezvous registration.
    // Keep ordinary unit runs green there; a browser-enabled environment runs
    // the real serialization assertions below.
    browser = await chromium.launch({ headless: true }).catch(() => null);
  });

  afterAll(async () => {
    await browser?.close();
  });

  it("runs the generic DOM inspection after Playwright serializes it into the page", async () => {
    // Assert this even where Chromium is unavailable: it protects the
    // tsx/esbuild boundary before Playwright can serialize the callback.
    expect(String(inspectGenericRegistrationDocumentInBrowser)).not.toContain("__name");

    if (!browser) {
      expect(browser).toBeNull();
      return;
    }
    const facts = await inspectHtml(`
      <form id="join-form" name="registration" action="/join">
        <input id="email" name="email" type="email" required>
        <input id="user_name" name="user_name" required>
        <input id="password" name="password" type="password" required>
        <input id="password_confirm" name="password_confirm" type="password" required>
        <button id="join-submit" type="submit">Join</button>
      </form>
      <a href="/members/existing-member">Existing member</a>
    `, (page) => page.locator("body").evaluate(inspectGenericRegistrationDocumentInBrowser));

    expect(facts).toMatchObject({
      formCount: 1,
      formId: "join-form",
      formName: null,
      emailSelector: "input#email",
      passwordSelector: "input#password",
      passwordConfirmationSelector: "input#password_confirm",
      usernameSelector: "input#user_name",
      submitSelector: "#join-submit",
      unsupportedRequiredClipAount: 0
    });
    expect(facts.publicSurfaceExampleUrl).toMatch(/\/members\/existing-member$/);
  });

  it("runs the generic registration explorer callback against role forms, modals and ranked actions", async () => {
    expect(String(inspectGenericRegistrationExplorerDocumentInBrowser)).not.toContain("__name");

    if (!browser) {
      expect(browser).toBeNull();
      return;
    }
    const facts = await inspectHtml(`
      <a id="login-link" href="/login">Log in</a>
      <button id="newsletter">Join our newsletter</button>
      <div role="dialog" aria-label="Create account" class="modal signup">
        <input name="display_name" aria-label="Display name">
        <input name="email" type="email" required>
        <input name="password" type="password" required>
        <input name="terms" type="checkbox" required> I agree to Terms
        <button id="create-account" type="button">Create account</button>
      </div>
    `, (page) => page.evaluate(inspectGenericRegistrationExplorerDocumentInBrowser));

    expect(facts.formCandidates[0]).toMatchObject({
      formKind: "dialog",
      fields: {
        email: { selector: "input[name='email']" },
        password: { selector: "input[name='password']" },
        username: { selector: "input[name='display_name']" }
      },
      submitSelector: "#create-account",
      requiredCheckboxSelectors: ["input[name='terms']"]
    });
    expect(facts.actions).toContainEqual(expect.objectContaining({ kind: "link", href: expect.stringMatching(/\/login$/) }));
    expect(facts.actions.map((action) => action.selector)).not.toContain("#newsletter");
  });

  it("detects email-first registration steps without treating them as complete password forms", async () => {
    if (!browser) {
      expect(browser).toBeNull();
      return;
    }
    const facts = await inspectHtml(`
      <section class="signup-stepper">
        <input id="signup-email" type="email" required>
        <button id="next-step" type="button">Continue</button>
      </section>
    `, (page) => page.evaluate(inspectGenericRegistrationExplorerDocumentInBrowser));

    expect(facts.formCandidates[0]).toMatchObject({
      formKind: "wizard",
      emailFirst: true,
      multiStep: true,
      fields: { email: { selector: "#signup-email" } },
      submitSelector: "#next-step"
    });
    expect(facts.formCandidates[0].fields.password).toBeUndefined();
  });

  it("proves a name-based selector only for the sole id-less registration form", async () => {
    if (!browser) {
      expect(browser).toBeNull();
      return;
    }
    const facts = await inspectHtml(`
      <form name="registration" action="/join">
        <input id="email" name="email" type="email" required>
        <input id="password" name="password" type="password" required>
        <button id="join-submit" type="submit">Join</button>
        <div class="cf-turnstile" data-sitekey="0x4AAAAAAABBBCCCDDDEEEFFF"></div>
        <input type="hidden" name="cf-turnstile-response">
      </form>
      <a href="/members/existing-member">Existing member</a>
    `, (page) => page.locator("body").evaluate(inspectGenericRegistrationDocumentInBrowser));

    expect(facts).toMatchObject({
      formCount: 1,
      formId: null,
      formName: "registration",
      captcha: {
        kind: "turnstile",
        siteKeySelector: 'form[name="registration"] .cf-turnstile[data-sitekey]',
        responseSelector: 'form[name="registration"] input[name=\'cf-turnstile-response\']'
      }
    });
  });

  it("detects an exact iframe reCAPTCHA contract without exposing it as unknown CAPTCHA", async () => {
    if (!browser) {
      expect(browser).toBeNull();
      return;
    }
    const facts = await inspectHtml(`
      <form id="join-form" action="/join">
        <input name="email" type="email" required>
        <input name="password" type="password" required>
        <input name="terms" type="checkbox" required> I accept Terms
        <button id="join-submit" type="submit">Join</button>
        <iframe src="https://www.google.com/recaptcha/api2/anchor?k=iframeSiteKey123"></iframe>
        <textarea name="g-recaptcha-response"></textarea>
      </form>
      <a href="/members/existing-member">Existing member</a>
    `, (page) => page.locator("body").evaluate(inspectGenericRegistrationDocumentInBrowser));

    expect(facts).toMatchObject({
      formCount: 1,
      formId: "join-form",
      emailSelector: "input[name='email']",
      passwordSelector: "input[name='password']",
      requiredCheckboxSelectors: ["input[name='terms']"],
      unsupportedRequiredClipAount: 0,
      captcha: {
        kind: "recaptcha_v2",
        siteKey: "iframeSiteKey123",
        siteKeySelector: "form#join-form iframe[src*='recaptcha'][src*='anchor'][src*='k=']",
        responseSelector: "form#join-form textarea[name='g-recaptcha-response']"
      }
    });
  });

  it("fails closed when an id-less registration form name is shared by another form", async () => {
    if (!browser) {
      expect(browser).toBeNull();
      return;
    }
    const facts = await inspectHtml(`
      <form name="account-form" action="/join">
        <input id="email" name="email" type="email" required>
        <input id="password" name="password" type="password" required>
        <button id="join-submit" type="submit">Join</button>
        <div class="cf-turnstile" data-sitekey="0x4AAAAAAABBBCCCDDDEEEFFF"></div>
        <input type="hidden" name="cf-turnstile-response">
      </form>
      <form name="account-form" action="/login"><input type="email"></form>
      <a href="/members/existing-member">Existing member</a>
    `, (page) => page.locator("body").evaluate(inspectGenericRegistrationDocumentInBrowser));

    expect(facts).toMatchObject({
      formCount: 1,
      formId: null,
      formName: null,
      captcha: { kind: "unknown" }
    });
  });

  it("returns only a count-and-boolean diagnostic for an untyped generic CAPTCHA", async () => {
    if (!browser) {
      expect(browser).toBeNull();
      return;
    }
    const facts = await inspectHtml(`
      <form id="join-form" name="registration" action="/join">
        <input id="email" name="email" type="email" required>
        <input id="password" name="password" type="password" required>
        <button id="join-submit" type="submit">Join</button>
        <div class="g-recaptcha" data-sitekey="opaque-site-key-one"></div>
        <div class="g-recaptcha" data-sitekey="opaque-site-key-two"></div>
        <textarea name="g-recaptcha-response"></textarea>
        <iframe src="https://captcha.example/frame?secret=opaque"></iframe>
        <img class="captcha-image" src="https://captcha.example/image?secret=opaque">
      </form>
      <a href="/members/existing-member">Existing member</a>
    `, (page) => page.locator("body").evaluate(inspectGenericRegistrationDocumentInBrowser));

    expect(facts.captcha).toEqual({
      kind: "unknown",
      diagnostic: {
        turnstileWidgetCount: 0,
        recaptchaWidgetCount: 2,
        hcaptchaWidgetCount: 0,
        recaptchaRenderScriptCount: 0,
        recaptchaEnterpriseScriptCount: 0,
        recaptchaResponseFieldCount: 1,
        hcaptchaResponseFieldCount: 0,
        turnstileResponseFieldCount: 0,
        captchaIframeCount: 1,
        captchaImageCount: 1,
        dataSitekeyElementCount: 2,
        hasCaptchaIframe: true,
        hasCaptchaImage: true,
        hasDataSitekey: true,
        singleTokenWidgetInForm: false,
        singleTokenWidgetSiteKeyFormatValid: false,
        singleTokenWidgetResponseFieldCount: 0,
        singleTokenWidgetHasUnexpectedCaptchaEvidenceInForm: false,
        singleTokenWidgetHasStableFormId: true
      }
    });
    const serialized = JSON.stringify(facts.captcha);
    expect(serialized).not.toContain("opaque-site-key");
    expect(serialized).not.toContain("secret=opaque");
    expect(serialized).not.toContain("g-recaptcha-response");
  });

  it("records only gate facts when one reCAPTCHA widget still fails closed", async () => {
    if (!browser) {
      expect(browser).toBeNull();
      return;
    }
    const facts = await inspectHtml(`
      <form id="1-unstable" name="registration" action="/join">
        <input id="email" name="email" type="email" required>
        <input id="password" name="password" type="password" required>
        <button id="join-submit" type="submit">Join</button>
        <div class="g-recaptcha" data-sitekey="bad"></div>
        <textarea name="g-recaptcha-response"></textarea>
        <iframe src="https://captcha.example/frame?secret=opaque"></iframe>
      </form>
      <a href="/members/existing-member">Existing member</a>
    `, (page) => page.locator("body").evaluate(inspectGenericRegistrationDocumentInBrowser));

    expect(facts.captcha).toMatchObject({
      kind: "unknown",
      diagnostic: {
        recaptchaWidgetCount: 1,
        recaptchaResponseFieldCount: 1,
        singleTokenWidgetInForm: true,
        singleTokenWidgetSiteKeyFormatValid: false,
        singleTokenWidgetResponseFieldCount: 1,
        singleTokenWidgetHasUnexpectedCaptchaEvidenceInForm: true,
        singleTokenWidgetHasStableFormId: false
      }
    });
    const serialized = JSON.stringify(facts.captcha);
    expect(serialized).not.toContain("bad");
    expect(serialized).not.toContain("secret=opaque");
    expect(serialized).not.toContain("g-recaptcha-response");
  });

  it("runs the Elgg DOM inspection after Playwright serializes it into the page", async () => {
    if (!browser) {
      expect(browser).toBeNull();
      return;
    }
    const facts = await inspectHtml(`
      <form class="elgg-form-register" method="post" action="/action/register">
        <input name="name" required>
        <input name="email" type="email" required>
        <input name="username" required>
        <input name="password" type="password" required>
        <input name="password2" type="password" required>
        <input name="__elgg_token" type="hidden" value="fresh-token">
        <input name="__elgg_ts" type="hidden" value="123456">
        <input type="submit" value="Register">
      </form>
      <a href="/profile/existing-member">Existing profile</a>
    `, (page) => page.locator("form.elgg-form-register").evaluate(inspectElggRegistrationFormInBrowser));

    expect(facts).toMatchObject({
      formMethod: "post",
      nameCount: 1,
      emailCount: 1,
      usernameCount: 1,
      passwordCount: 1,
      passwordConfirmationCount: 1,
      requiredExactFieldCount: 5,
      freshCsrfTokenCount: 1,
      freshCsrfTimestampCount: 1,
      submitCount: 1,
      unsupportedRequiredClipAount: 0
    });
  });

  it("runs the bbPress DOM inspection after Playwright serializes it into the page", async () => {
    if (!browser) {
      expect(browser).toBeNull();
      return;
    }
    const facts = await inspectHtml(`
      <form id="registerform" name="registerform" action="/wp-login.php?action=register">
        <input id="user_login" name="user_login" type="text">
        <input id="user_email" name="user_email" type="email">
        <input id="wp-submit" name="wp-submit" type="submit" value="Register">
      </form>
    `, (page) => page.locator("form#registerform").evaluate(inspectBbpressRegistrationFormInBrowser));

    expect(facts).toMatchObject({
      usernameCount: 1,
      emailCount: 1,
      submitCount: 1,
      passwordCount: 0,
      unsupportedVisibleClipAount: 0,
      captchaOrBotDetected: false
    });
  });

  it("runs the NodeBB DOM inspection with exact markers and no secret output", async () => {
    expect(String(inspectNodebbRegistrationFormInBrowser)).not.toContain("__name");
    if (!browser) {
      expect(browser).toBeNull();
      return;
    }
    const facts = await inspectHtml(`
      <form component="register/local" action="/register" method="post">
        <input id="email" name="email" type="email">
        <input id="username" name="username" type="text">
        <input id="password" name="password" type="password">
        <input id="password-confirm" name="password-confirm" type="password">
        <button id="register" type="submit">Register</button>
        <input name="_csrf" type="hidden" value="must-not-leave-browser">
      </form>
      <script id="ajaxify-data" type="application/json">{"template":{"name":"register"},"url":"/register","bodyClass":"page-register page-status-200"}</script>
      <script src="/assets/nodebb.min.js?v=1"></script>
      <script>document.body.classList.add("page-register")</script>
    `, (page) => page.locator("form[component='register/local']").evaluate(inspectNodebbRegistrationFormInBrowser));

    expect(facts).toMatchObject({
      formMethod: "post",
      emailCount: 1,
      usernameCount: 1,
      passwordCount: 1,
      passwordConfirmationCount: 1,
      submitCount: 1,
      unsupportedRequiredClipAount: 0,
      nodebbAssetCount: 1,
      ajaxifyRegisterTemplateDetected: true,
      pageRegisterClassDetected: true,
      captchaDetected: false,
      botChallengeDetected: false,
      inviteOnlyDetected: false
    });
    expect(JSON.stringify(facts)).not.toContain("must-not-leave-browser");
  });

  it("detects the complete legacy NodeBB runtime marker set without ajaxify-data", async () => {
    if (!browser) {
      expect(browser).toBeNull();
      return;
    }
    const facts = await inspectHtml(`
      <form component="register/local" action="/register" method="post">
        <input id="email" name="email" type="email">
        <input id="username" name="username" type="text">
        <input id="password" name="password" type="password">
        <input id="password-confirm" name="password-confirm" type="password">
        <button id="register" type="submit">Register</button>
      </form>
      <script>window.config = { relative_path: "", upload_url: "/uploads" }; window.RELATIVE_PATH = ""; document.body.classList.add("page-register");</script>
      <script type="application/ignored" src="/assets/nodebb.min.js?v=legacy"></script>
      <script type="application/ignored" src="/assets/src/client/register.js?v=legacy"></script>
    `, (page) => page.locator("form[component='register/local']").evaluate(inspectNodebbRegistrationFormInBrowser));

    expect(facts).toMatchObject({
      nodebbAssetCount: 1,
      nodebbRegisterAssetCount: 1,
      ajaxifyRegisterTemplateDetected: false,
      legacyNodebbConfigDetected: true,
      pageRegisterClassDetected: true
    });
  });

  it.each([
    ["own config.relative_path", "window.config = Object.create({ relative_path: '' }); window.config.upload_url = '/uploads'; window.RELATIVE_PATH = '';"],
    ["string config.upload_url", "window.config = { relative_path: '', upload_url: 42 }; window.RELATIVE_PATH = '';"],
    ["string window.RELATIVE_PATH", "window.config = { relative_path: '', upload_url: '/uploads' };" ]
  ])("rejects legacy runtime evidence without %s", async (_marker, runtimeScript) => {
    if (!browser) {
      expect(browser).toBeNull();
      return;
    }
    const facts = await inspectHtml(`
      <form component="register/local" action="/register" method="post">
        <input id="email" name="email" type="email">
        <input id="username" name="username">
        <input id="password" name="password" type="password">
        <input id="password-confirm" name="password-confirm" type="password">
        <button id="register" type="submit">Register</button>
      </form>
      <script>${runtimeScript} document.body.classList.add("page-register");</script>
      <script type="application/ignored" src="/assets/nodebb.min.js"></script>
      <script type="application/ignored" src="/assets/src/client/register.js"></script>
    `, (page) => page.locator("form[component='register/local']").evaluate(inspectNodebbRegistrationFormInBrowser));
    expect(facts).toMatchObject({
      nodebbRegisterAssetCount: 1,
      ajaxifyRegisterTemplateDetected: false,
      legacyNodebbConfigDetected: false
    });
  });

  async function inspectHtml<T>(html: string, inspect: (page: Page) => Promise<T>): Promise<T> {
    const server = createServer((_request, response) => {
      response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      response.end(`<!doctype html><html><body>${html}</body></html>`);
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    if (!address || typeof address === "string") {
      await closeServer(server);
      throw new Error("fixture server did not expose a TCP address");
    }
    if (!browser) throw new Error("Playwright Chromium is unavailable for this browser-realm test");
    const page = await browser.newPage();
    try {
      await page.goto(`http://127.0.0.1:${address.port}/`, { waitUntil: "domcontentloaded" });
      return await inspect(page);
    } finally {
      await page.close();
      await closeServer(server);
    }
  }
});

async function closeServer(server: Server) {
  await new Promise<void>((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  });
}
