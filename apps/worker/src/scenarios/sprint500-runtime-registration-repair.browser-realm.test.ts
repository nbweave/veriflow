import type { Browser, Page } from "playwright";
import { chromium } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  advanceSprint500RegistrationIdentityStep,
  liveRegistrationValidityIssues,
  repairSprint500RuntimeRegistrationMap
} from "./sprint500-runtime-registration-repair";
import {
  clickStrongSprint500PasswordResetTrigger,
  clickStrongSprint500LoginTrigger,
  dismissSprint500CookieConsent,
  discoverSprint500PasswordResetRequestContract,
  type Sprint500RegistrationMap
} from "./sprint500-registration-executor";

describe("Sprint500 runtime registration repair in a real Chromium page", () => {
  let browser: Browser;
  let page: Page;

  beforeAll(async () => {
    browser = await chromium.launch({ headless: true });
    page = await browser.newPage();
  });

  afterAll(async () => {
    await browser.close();
  });

  it("repairs wrong stored controls and discovers required fields plus hCaptcha", async () => {
    await page.setContent(`
      <form id="signup" action="/register">
        <h1>Create account</h1>
        <input id="wrong-email" type="submit" value="Not an email">
        <label>Email <input name="user_email" type="email" required></label>
        <label>Username <input name="handle" autocomplete="username" required></label>
        <label>Password <input name="password" type="password" required></label>
        <label>Confirm password <input name="password_confirmation" type="password" required></label>
        <label>First name <input name="first_name" required></label>
        <label>Country
          <select name="country" required>
            <option value="">Choose</option>
            <option value="US">United States</option>
          </select>
        </label>
        <label><input name="terms" type="checkbox" required> Accept terms</label>
        <div class="h-captcha" data-sitekey="hcaptcha-site-key"></div>
        <textarea name="h-captcha-response" style="display:none"></textarea>
        <button id="create-account" type="submit">Create account</button>
      </form>
    `);

    const warnings: string[] = [];
    const result = await repairSprint500RuntimeRegistrationMap(page, storedMap(), warnings);

    expect(result.map).toMatchObject({
      fields: {
        email: { selector: "form#signup input[name='user_email']" },
        username: { selector: "form#signup input[name='handle']" },
        password: { selector: "form#signup input[name='password']" },
        passwordConfirmation: { selector: "form#signup input[name='password_confirmation']" }
      },
      submit: { selector: "button#create-account" },
      captcha: {
        kind: "hcaptcha",
        siteKey: "hcaptcha-site-key",
        responseSelector: "form#signup textarea[name='h-captcha-response']"
      }
    });
    expect(result.map.additionalFields).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "first_name", value: "Alex" }),
      expect.objectContaining({ kind: "country", value: "US", inputMode: "select" })
    ]));
    expect(result.map.requiredCheckboxes).toEqual([
      expect.objectContaining({ selector: "form#signup input[name='terms']" })
    ]);
    expect(result.unresolvedRequiredControls).toEqual([]);
    expect(warnings).toEqual(expect.arrayContaining([
      expect.stringContaining("email #wrong-email -> form#signup input[name='user_email']"),
      expect.stringContaining("submit #wrong-submit -> button#create-account")
    ]));

    const issues = await liveRegistrationValidityIssues(page, result.map.submit.selector);
    expect(issues).toEqual(expect.arrayContaining([
      expect.stringMatching(/^user_email:/),
      expect.stringMatching(/^first_name:/),
      expect.stringMatching(/^country:/),
      expect.stringMatching(/^terms:/)
    ]));
  });

  it("advances a strict identity-only SPA signup step without treating a newsletter as registration", async () => {
    await page.setContent(`
      <main>
        <section>
          <h1>Sign up</h1>
          <form id="signup-step-one">
            <label>Email <input name="email" type="email" required></label>
            <button id="continue-signup" type="button">Continue</button>
          </form>
        </section>
      </main>
      <script>
        document.querySelector("#continue-signup").addEventListener("click", () => {
          document.querySelector("#signup-step-one").innerHTML =
            '<input name="email" type="email" value="person@example.com">' +
            '<input name="password" type="password" required>' +
            '<button type="submit">Create account</button>';
        });
      </script>
    `);
    const warnings: string[] = [];

    await expect(advanceSprint500RegistrationIdentityStep(
      page,
      { email: "person@example.com", username: "person" },
      warnings
    )).resolves.toBe(true);

    await expect(page.locator("input[type='password']").isVisible()).resolves.toBe(true);
    expect(warnings).toEqual([
      expect.stringContaining("dynamic registration identity step")
    ]);

    await page.setContent(`
      <main>
        <h1>Newsletter</h1>
        <form>
          <input type="email" name="email">
          <button type="button">Continue</button>
        </form>
      </main>
    `);
    await expect(advanceSprint500RegistrationIdentityStep(
      page,
      { email: "person@example.com" },
      []
    )).resolves.toBe(false);
  });

  it("advances an identity-only step when the email and button have no id or name", async () => {
    await page.setContent(`
      <main>
        <section>
          <h1>Let's get started — Sign up now</h1>
          <div class="step-one">
            <label>Email <input type="email" required></label>
            <button type="button">Sign up now</button>
          </div>
        </section>
      </main>
      <script>
        document.querySelector("button").addEventListener("click", () => {
          document.querySelector(".step-one").innerHTML =
            '<input name="email" type="email" value="person@example.com">' +
            '<input name="password" type="password" required>' +
            '<button type="submit">Create account</button>';
        });
      </script>
    `);

    await expect(advanceSprint500RegistrationIdentityStep(
      page,
      { email: "person@example.com" },
      []
    )).resolves.toBe(true);
    await expect(page.locator("input[type='password']").isVisible()).resolves.toBe(true);
  });

  it("prefers strong email evidence over stale username markup", async () => {
    await page.setContent(`
      <form id="signup" action="/register">
        <h1>Create account</h1>
        <input name="handle" autocomplete="username" required>
        <input id="login-username" name="user[email]" type="text" required>
        <input name="password" type="password" required>
        <button type="submit">Create account</button>
      </form>
    `);

    const result = await repairSprint500RuntimeRegistrationMap(page, storedMap(), []);

    expect(result.map.fields.email).toMatchObject({
      selector: "input#login-username"
    });
    expect(result.unresolvedRequiredControls).not.toContain("registration_email_not_found");

    await page.setContent(`
      <form id="signup" action="/register">
        <h1>Create account</h1>
        <input name="user[email]" type="email" autocomplete="username" required>
        <input name="password" type="password" required>
        <button type="submit">Create account</button>
      </form>
    `);
    const autocompleteResult = await repairSprint500RuntimeRegistrationMap(page, storedMap(), []);
    expect(autocompleteResult.map.fields.email).toMatchObject({
      selector: "form#signup input[name='user\\[email\\]']"
    });
    expect(autocompleteResult.unresolvedRequiredControls).not.toContain("registration_email_not_found");
  });

  it("classifies a custom drag-to-verify challenge as an unsupported CAPTCHA", async () => {
    await page.setContent(`
      <form id="signup" action="/register">
        <h1>Create account</h1>
        <input name="email" type="email" required>
        <input name="password" type="password" required>
        <p>Drag the circle into place to verify you're human</p>
        <div class="human-slider"></div>
        <button type="submit">Create account</button>
      </form>
    `);

    const result = await repairSprint500RuntimeRegistrationMap(page, storedMap(), []);

    expect(result.captchaDetectedKind).toBe("unknown_captcha");
    expect(result.map.captcha).toBeUndefined();
  });

  it("discovers password reset controls in a virtual div panel", async () => {
    await page.setContent(`
      <main>
        <div class="recovery-panel">
          <h1>Forgot your password?</h1>
          <label>Email <input id="recover-email" type="email"></label>
          <button type="button">Reset my password</button>
        </div>
      </main>
    `);

    const contract = await discoverSprint500PasswordResetRequestContract(page);

    expect(contract).toMatchObject({
      identitySelector: "input#recover-email",
      identityKind: "email"
    });
    expect(contract?.submitSelector).toMatch(/^body > |^main|^div|^button/);
  });

  it("opens a data-popup password reset trigger and detects the injected panel", async () => {
    await page.setContent(`
      <div id="login-modal">
        <input type="email" name="login">
        <input type="password" name="password">
        <a data-popup="/auth/password-forgotten/modal">Passwort vergessen</a>
      </div>
      <script>
        document.querySelector("[data-popup]").addEventListener("click", () => {
          document.body.insertAdjacentHTML("beforeend", \`
            <div id="reset-modal">
              <h2>Passwort vergessen</h2>
              <input id="reset-email" type="email">
              <button id="reset-submit" type="button">Reset password</button>
            </div>
          \`);
        });
      </script>
    `);

    await expect(clickStrongSprint500PasswordResetTrigger(page)).resolves.toBe(true);
    await expect(discoverSprint500PasswordResetRequestContract(page)).resolves.toMatchObject({
      identitySelector: "input#reset-email",
      submitSelector: "button#reset-submit"
    });
  });

  it("opens a non-semantic login div before searching its password-reset popup", async () => {
    await page.setContent(`
      <div title="LOGIN">LOGIN</div>
      <script>
        document.querySelector("[title='LOGIN']").addEventListener("click", () => {
          document.body.insertAdjacentHTML("beforeend", \`
            <div id="login-modal">
              <input type="email">
              <input type="password">
              <a data-popup="/auth/password-forgotten/modal">Passwort vergessen</a>
            </div>
          \`);
        });
      </script>
    `);

    await expect(clickStrongSprint500LoginTrigger(page)).resolves.toBe(true);
    await expect(page.locator("[data-popup]").isVisible()).resolves.toBe(true);
  });

  it("dismisses a cookie overlay with the non-essential deny action", async () => {
    await page.setContent(`
      <div role="dialog">
        <p>This website uses cookies</p>
        <button id="CybotCookiebotDialogBodyButtonDecline">DENY</button>
      </div>
      <input id="signup-email" type="email" disabled>
      <script>
        document.querySelector("button").addEventListener("click", () => {
          document.querySelector("[role='dialog']").remove();
          document.querySelector("#signup-email").disabled = false;
        });
      </script>
    `);
    const warnings: string[] = [];

    await expect(dismissSprint500CookieConsent(page, warnings)).resolves.toBe(true);
    await expect(page.locator("#signup-email").isEnabled()).resolves.toBe(true);
    expect(warnings).toEqual([expect.stringContaining("cookie-consent")]);
  });

  it("discovers a registration form rendered inside an open shadow root", async () => {
    await page.setContent("<signup-shell></signup-shell>");
    await page.evaluate(() => {
      const shell = document.querySelector("signup-shell")!;
      const root = shell.attachShadow({ mode: "open" });
      root.innerHTML = `
        <form id="shadow-signup" action="/register">
          <h1>Create account</h1>
          <input id="shadow-email" type="email" required>
          <input id="shadow-password" type="password" required>
          <button id="shadow-submit" type="submit">Create account</button>
        </form>
      `;
    });

    const result = await repairSprint500RuntimeRegistrationMap(page, storedMap(), []);

    expect(result.map).toMatchObject({
      fields: {
        email: { selector: "input#shadow-email" },
        password: { selector: "input#shadow-password" }
      },
      submit: { selector: "button#shadow-submit" }
    });
    expect(result.unresolvedRequiredControls).toEqual([]);
    await expect(page.locator(result.map.fields.email!.selector).isVisible()).resolves.toBe(true);
  });

  it("detects a virtual SPA registration panel, generic profile fields, postal code, and page-level CAPTCHA", async () => {
    await page.setContent(`
      <main>
        <div id="signup-panel" role="dialog">
          <h1>Sign up</h1>
          <label>Email <input name="email" type="email" required></label>
          <label>Password <input name="password" type="password" required></label>
          <label>Profile field <input name="field_1" type="text" required></label>
          <label>Second profile field <input name="field_2" type="text" required></label>
          <label>ZIP <input name="zipcode" type="text" required></label>
          <button name="create" type="button">Create account</button>
        </div>
      </main>
      <div class="g-recaptcha" data-sitekey="recaptcha-key"></div>
      <textarea name="g-recaptcha-response" style="display:none"></textarea>
    `);

    const result = await repairSprint500RuntimeRegistrationMap(page, storedMap(), []);

    expect(result.map).toMatchObject({
      fields: {
        email: { selector: "input[name='email']" },
        password: { selector: "input[name='password']" }
      },
      submit: { selector: "button[name='create']" },
      captcha: {
        kind: "recaptcha_v2",
        siteKey: "recaptcha-key"
      }
    });
    expect(result.map.additionalFields).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: "field_1", kind: "first_name", value: "Alex" }),
      expect.objectContaining({ name: "field_2", kind: "last_name", value: "Morgan" }),
      expect.objectContaining({ name: "zipcode", kind: "postal_code", value: "10001" })
    ]));
    expect(result.unresolvedRequiredControls).toEqual([]);
  });

  it("maps split birth-date fields and an email-validated account-name field without reusing stale selectors", async () => {
    await page.setContent(`
      <form id="signup" action="/register">
        <h1>Create account</h1>
        <label>Blog name <input name="username" type="email" required></label>
        <label>Your email <input name="email" type="email" required></label>
        <label>Password <input name="password" type="password" required></label>
        <label>Birth month <input name="birthMonth" placeholder="MM" required></label>
        <label>Birth day <input name="birthDay" placeholder="DD" required></label>
        <label>Birth year <input name="birthYear" placeholder="YYYY" required></label>
        <button id="create-account" type="submit">Create account</button>
      </form>
    `);
    const stored = storedMap();
    stored.fields.username = { selector: "input[type='checkbox']", source: "detected", optional: true };

    const result = await repairSprint500RuntimeRegistrationMap(page, stored, []);

    expect(result.map.fields.username).toBeUndefined();
    expect(result.map.additionalFields).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "email_like_username", valueSource: "session_email" }),
      expect.objectContaining({ kind: "birth_month", value: "01" }),
      expect.objectContaining({ kind: "birth_day", value: "01" }),
      expect.objectContaining({ kind: "birth_year", value: "1990" })
    ]));
    expect(result.unresolvedRequiredControls).toEqual([]);
  });

  it("scopes duplicate field names to the visible registration form without filling optional profile data", async () => {
    await page.setContent(`
      <form id="login" action="/login" style="display:none">
        <input name="email" type="email">
        <input name="password" type="password">
      </form>
      <form id="signup" action="/register">
        <h1>Create account</h1>
        <label>Email <input name="email" type="email" required></label>
        <label>Full name <input name="full_name" autocomplete="name"></label>
        <label>Password <input name="password" type="password" required></label>
        <button name="create" type="submit">Create account</button>
      </form>
    `);

    const result = await repairSprint500RuntimeRegistrationMap(page, storedMap(), []);

    expect(result.map.fields).toMatchObject({
      email: { selector: "form#signup input[name='email']" },
      password: { selector: "form#signup input[name='password']" }
    });
    expect(result.map.additionalFields).toEqual([]);
    expect(result.unresolvedRequiredControls).toEqual([]);
  });

  it("keeps a verified stored form usable when the live page has no registration words", async () => {
    await page.setContent(`
      <form id="opaque-flow" action="/flow/step-two">
        <input id="opaque-identity" type="email" required>
        <input id="opaque-secret" type="password" required>
        <button id="opaque-next" type="submit">Continue</button>
      </form>
    `);
    const stored = storedMap();
    stored.registrationUrl = "https://site.example/flow/step-two";
    stored.fields.email = { selector: "#opaque-identity", source: "detected" };
    stored.fields.password = { selector: "#opaque-secret", source: "detected" };
    stored.submit = { selector: "#opaque-next", source: "detected" };

    const result = await repairSprint500RuntimeRegistrationMap(page, stored, []);

    expect(result.map).toMatchObject({
      fields: {
        email: { selector: "input#opaque-identity" },
        password: { selector: "input#opaque-secret" }
      },
      submit: { selector: "button#opaque-next" }
    });
    expect(result.unresolvedRequiredControls).toEqual([]);
  });

  it("uses a runtime CAPTCHA render contract when the provider does not expose a static data-sitekey", async () => {
    await page.setContent(`
      <form id="signup" action="/register">
        <h1>Create account</h1>
        <input name="email" type="email" required>
        <input name="password" type="password" required>
        <div id="captcha-slot"></div>
        <button type="submit">Create account</button>
      </form>
    `);
    await page.evaluate(() => {
      (window as typeof window & {
        __veriflowCaptchaContracts?: unknown[];
      }).__veriflowCaptchaContracts = [{
        kind: "turnstile",
        siteKey: "runtime-turnstile-key",
        action: "signup",
        responseSelector: "input[name='cf-turnstile-response']"
      }];
    });

    const result = await repairSprint500RuntimeRegistrationMap(page, storedMap(), []);

    expect(result.map.captcha).toMatchObject({
      kind: "turnstile",
      siteKey: "runtime-turnstile-key",
      action: "signup",
      responseSelector: "input[name='cf-turnstile-response']"
    });
    expect(result.captchaDetectedKind).toBe("turnstile");
  });

  it("uses only the CAPTCHA render contract bound to the registration form", async () => {
    await page.setContent(`
      <form id="login" action="/login">
        <input name="login_email" type="email">
        <input name="login_password" type="password">
        <div id="login-captcha"></div>
      </form>
      <form id="signup" action="/register">
        <h1>Create account</h1>
        <input name="email" type="email" required>
        <input name="password" type="password" required>
        <div id="signup-captcha"></div>
        <textarea name="h-captcha-response" style="display:none"></textarea>
        <button type="submit">Create account</button>
      </form>
    `);
    await page.evaluate(() => {
      (window as typeof window & {
        __veriflowCaptchaContracts?: unknown[];
      }).__veriflowCaptchaContracts = [
        {
          kind: "hcaptcha",
          siteKey: "login-key",
          responseSelector: "textarea[name='h-captcha-response']",
          scopeSelector: "form#login"
        },
        {
          kind: "hcaptcha",
          siteKey: "signup-key",
          responseSelector: "textarea[name='h-captcha-response']",
          scopeSelector: "form#signup"
        }
      ];
    });

    const result = await repairSprint500RuntimeRegistrationMap(page, storedMap(), []);

    expect(result.map.captcha).toMatchObject({
      kind: "hcaptcha",
      siteKey: "signup-key",
      scopeSelector: "form#signup"
    });
    expect(result.unresolvedRequiredControls).not.toContain("captcha_multiple_widgets");
  });

  it("does not invent a phone number for a mandatory phone field", async () => {
    await page.setContent(`
      <form id="signup" action="/register">
        <h1>Create account</h1>
        <input name="email" type="email" required>
        <input name="password" type="password" required>
        <input name="phone" type="tel" required>
        <button type="submit">Create account</button>
      </form>
    `);

    const result = await repairSprint500RuntimeRegistrationMap(page, storedMap(), []);

    expect(result.map.additionalFields).not.toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "phone" })
    ]));
    expect(result.unresolvedRequiredControls).toContain("phone_required");
  });
});

function storedMap(): Sprint500RegistrationMap {
  return {
    version: 1,
    mode: "registration",
    registrationUrl: "https://site.example/register",
    fields: {
      email: { selector: "#wrong-email", source: "detected" },
      password: { selector: "#wrong-password", source: "detected" }
    },
    submit: { selector: "#wrong-submit", source: "detected" },
    blockers: []
  };
}
