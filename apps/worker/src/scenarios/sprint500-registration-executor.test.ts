import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Page } from "playwright";
import { describe, expect, it, vi } from "vitest";
import {
  applySprint500LiveRecaptchaObservation,
  runSprint500ReadyNoCaptchaRegistration,
  validateReadyNoCaptchaCandidate,
  type Sprint500ReadyNoCaptchaCandidate,
  type Sprint500RegistrationPageLease
} from "./sprint500-registration-executor";

describe("Sprint 500 ready_no_captcha registration executor", () => {
  it("upgrades a stale v2 contract from the live invisible Enterprise widget", () => {
    expect(applySprint500LiveRecaptchaObservation({
      kind: "recaptcha_v2",
      siteKey: "site-key",
      responseSelector: "textarea[name='g-recaptcha-response']"
    }, {
      isEnterprise: true,
      isInvisible: true,
      recaptchaDataSValue: "dynamic-data-s"
    })).toMatchObject({
      kind: "recaptcha_v2_enterprise",
      isEnterprise: true,
      isInvisible: true,
      recaptchaDataSValue: "dynamic-data-s"
    });
  });

  it("refuses to send site credentials to an unrelated social OAuth destination", async () => {
    const fixture = pageFixture("https://www.facebook.com/login");
    const result = await runSprint500ReadyNoCaptchaRegistration(
      candidate({
        domain: "merchant.example",
        registrationMap: {
          ...candidate().registrationMap,
          registrationUrl: "https://www.facebook.com/login?next=https%3A%2F%2Fmerchant.example"
        }
      }),
      {
        proxy: null,
        session: { email: "operator@example.com", password: "SitePass123!", username: "operator_user" }
      },
      { createPage: async () => fixture.lease }
    );

    expect(result.success).toBe(false);
    expect(result.error).toContain("registration_destination_social_oauth_mismatch:facebook.com");
    expect(result.submitAttempted).toBe(false);
    expect(fixture.locator("input[name='email']").pressSequentially).not.toHaveBeenCalled();
  });

  it("fills detected registration fields, checks visible checkboxes, submits, and requires a hard success marker", async () => {
    const fixture = pageFixture("https://site.example/register");

    const result = await runSprint500ReadyNoCaptchaRegistration(
      candidate(),
      {
        proxy: { server: "http://proxy.example:8080", username: "proxy-user", password: "proxy-pass" },
        session: { email: "operator@example.com", password: "SitePass123!", username: "operator_user" }
      },
      {
        createPage: async () => fixture.lease,
        typingDelayMs: 50,
        successMarkers: ["text=/account created/i"]
      }
    );

    expect(result).toMatchObject({
      success: true,
      error: null,
      registrationUrl: "https://site.example/register",
      currentUrl: "https://site.example/welcome",
      filledFields: ["email", "password", "username", "passwordConfirmation"],
      checkedCheckboxes: ["input[name='terms']"],
      successSignal: "success_marker"
    });
    expect(fixture.page.goto).toHaveBeenCalledWith("https://site.example/register", expect.objectContaining({ waitUntil: "domcontentloaded" }));
    expect(fixture.locator("input[name='email']").pressSequentially).toHaveBeenCalledWith("operator@example.com", { delay: 50 });
    expect(fixture.locator("input[name='email']").focus).toHaveBeenCalledOnce();
    expect(fixture.locator("input[name='email']").dispatchEvent).toHaveBeenCalledWith("input");
    expect(fixture.locator("input[name='email']").dispatchEvent).toHaveBeenCalledWith("change");
    expect(fixture.locator("input[name='email']").dispatchEvent).toHaveBeenCalledWith("blur");
    expect(fixture.locator("input[name='password']").pressSequentially).toHaveBeenCalledWith("SitePass123!", { delay: 50 });
    expect(fixture.locator("input[name='username']").pressSequentially).toHaveBeenCalledWith("operator_user", { delay: 50 });
    expect(fixture.locator("input[name='password_confirmation']").pressSequentially).toHaveBeenCalledWith("SitePass123!", { delay: 50 });
    expect(fixture.locator("input[name='terms']").check).toHaveBeenCalledOnce();
    expect(fixture.locator("button[type='submit']").click).toHaveBeenCalledOnce();
    expect(fixture.close).toHaveBeenCalledOnce();
  });

  it("falls back to DOM checkbox activation when a visible checkbox click is intercepted", async () => {
    const fixture = pageFixture("https://site.example/register");
    fixture.locator("input[name='terms']").check.mockRejectedValueOnce(new Error("intercepts pointer events"));

    const result = await runSprint500ReadyNoCaptchaRegistration(
      candidate(),
      {
        proxy: null,
        session: { email: "operator@example.com", password: "SitePass123!", username: "operator_user" }
      },
      {
        createPage: async () => fixture.lease,
        successMarkers: ["text=/account created/i"]
      }
    );

    expect(result.success).toBe(true);
    expect(result.checkedCheckboxes).toEqual(["input[name='terms']"]);
    expect(result.warnings).toContain("Checkbox checked through DOM fallback after click interception: input[name='terms']");
    expect(fixture.domCheckedSelectors).toEqual(["input[name='terms']"]);
  });

  it("falls back to DOM submit activation when a visible submit click is intercepted", async () => {
    const fixture = pageFixture("https://site.example/register");
    fixture.locator("button[type='submit']").click.mockRejectedValueOnce(new Error("intercepts pointer events"));

    const result = await runSprint500ReadyNoCaptchaRegistration(
      candidate(),
      {
        proxy: null,
        session: { email: "operator@example.com", password: "SitePass123!", username: "operator_user" }
      },
      {
        createPage: async () => fixture.lease,
        successMarkers: ["text=/account created/i"]
      }
    );

    expect(result.success).toBe(true);
    expect(result.warnings).toContain("Submit clicked through DOM fallback after click interception: button[type='submit']");
    expect(fixture.domCheckedSelectors).toContain("button[type='submit']");
  });

  it("waits for a dynamically disabled submit control to become enabled", async () => {
    const fixture = pageFixture("https://site.example/register");
    fixture.locator("button[type='submit']").isEnabled
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(true);

    const result = await runSprint500ReadyNoCaptchaRegistration(
      candidate(),
      {
        proxy: null,
        session: { email: "operator@example.com", password: "SitePass123!", username: "operator_user" }
      },
      {
        createPage: async () => fixture.lease,
        successMarkers: ["text=/account created/i"]
      }
    );

    expect(result.success).toBe(true);
    expect(fixture.page.waitForFunction).toHaveBeenCalledOnce();
    expect(result.warnings).toContain("Submit became enabled after a dynamic form update: button[type='submit']");
    expect(fixture.locator("button[type='submit']").click).toHaveBeenCalledOnce();
  });

  it("supports settle-only submit clicks for sites that hang while Playwright waits for navigation", async () => {
    const fixture = pageFixture("https://site.example/register");

    const result = await runSprint500ReadyNoCaptchaRegistration(
      candidate({
        registrationMap: {
          ...candidate().registrationMap,
          submit: {
            ...candidate().registrationMap.submit,
            waitAfterSubmit: "settle"
          }
        }
      }),
      {
        proxy: null,
        session: { email: "operator@example.com", password: "SitePass123!", username: "operator_user" }
      },
      {
        createPage: async () => fixture.lease,
        successMarkers: ["text=/account created/i"]
      }
    );

    expect(result.success).toBe(true);
    expect(fixture.locator("button[type='submit']").click).toHaveBeenCalledWith(expect.objectContaining({ noWaitAfter: true }));
    expect(fixture.page.waitForURL).not.toHaveBeenCalled();
    expect(fixture.page.waitForLoadState).not.toHaveBeenCalled();
    expect(fixture.page.waitForTimeout).toHaveBeenCalledWith(2_000);
  });

  it("fills detected additional registration fields and uses direct fill for date values", async () => {
    const fixture = pageFixture("https://site.example/register");

    const result = await runSprint500ReadyNoCaptchaRegistration(
      candidate({
        registrationMap: {
          ...candidate().registrationMap,
          additionalFields: [
            {
              name: "birthdate",
              kind: "date",
              selector: "input[name='birthdate']",
              source: "detected",
              value: "1995-05-15",
              inputMode: "fill"
            }
          ]
        }
      }),
      {
        proxy: null,
        session: { email: "operator@example.com", password: "SitePass123!", username: "operator_user" }
      },
      {
        createPage: async () => fixture.lease,
        successMarkers: ["text=/account created/i"]
      }
    );

    expect(result.success).toBe(true);
    expect(result.filledFields).toContain("additional:birthdate");
    expect(fixture.locator("input[name='birthdate']").fill).toHaveBeenCalledWith("1995-05-15");
    expect(fixture.locator("input[name='birthdate']").pressSequentially).not.toHaveBeenCalled();
  });

  it("selects exact values for detected select fields", async () => {
    const fixture = pageFixture("https://site.example/register");

    const result = await runSprint500ReadyNoCaptchaRegistration(
      candidate({
        registrationMap: {
          ...candidate().registrationMap,
          additionalFields: [
            {
              name: "profileType",
              kind: "select",
              selector: "select[name='profile_type']",
              source: "detected",
              value: "143",
              valueSource: "literal",
              inputMode: "select"
            }
          ]
        }
      }),
      {
        proxy: null,
        session: { email: "operator@example.com", password: "SitePass123!", username: "operator_user" }
      },
      {
        createPage: async () => fixture.lease,
        successMarkers: ["text=/account created/i"]
      }
    );

    expect(result.success).toBe(true);
    expect(result.filledFields).toContain("additional:profileType");
    expect(fixture.locator("select[name='profile_type']").selectOption).toHaveBeenCalledWith("143");
    expect(fixture.locator("select[name='profile_type']").fill).not.toHaveBeenCalled();
  });

  it("resolves session-backed confirmation fields and checks detected radio controls", async () => {
    const fixture = pageFixture("https://site.example/register");

    const result = await runSprint500ReadyNoCaptchaRegistration(
      candidate({
        registrationMap: {
          ...candidate().registrationMap,
          additionalFields: [
            {
              name: "email_verify",
              kind: "email_confirmation",
              selector: "input[name='email_verify']",
              source: "detected",
              valueSource: "session_email",
              inputMode: "fill"
            },
            {
              name: "age",
              kind: "radio",
              selector: "input[name='age'][value='adult']",
              source: "detected",
              value: "adult",
              valueSource: "literal",
              inputMode: "check"
            }
          ]
        }
      }),
      {
        proxy: null,
        session: { email: "operator@example.com", password: "SitePass123!", username: "operator_user" }
      },
      {
        createPage: async () => fixture.lease,
        successMarkers: ["text=/account created/i"]
      }
    );

    expect(result.success).toBe(true);
    expect(fixture.locator("input[name='email_verify']").fill).toHaveBeenCalledWith("operator@example.com");
    expect(fixture.locator("input[name='age'][value='adult']").check).toHaveBeenCalledOnce();
  });

  it("solves and injects a supported captcha before submit for ready_with_captcha candidates", async () => {
    const fixture = pageFixture("https://site.example/register");
    const captchaSolver = vi.fn(async () => ({
      provider: "capmonster" as const,
      taskId: 123,
      token: "provider-token"
    }));

    const result = await runSprint500ReadyNoCaptchaRegistration(
      candidate({
        admissionStatus: "ready_with_captcha",
        capabilities: {
          registrationFormDetected: true,
          captchaDetected: true,
          botChallengeDetected: false,
          unsupportedRequiredFieldDetected: false
        },
        registrationMap: {
          ...candidate().registrationMap,
          blockers: [{ type: "captcha" }],
          captcha: {
            kind: "recaptcha_v2",
            siteKey: "site-key",
            responseSelector: "textarea[name='g-recaptcha-response']"
          }
        }
      }),
      {
        proxy: { server: "http://proxy.example:8080", username: "proxy-user", password: "proxy-pass" },
        session: { email: "operator@example.com", password: "SitePass123!", username: "operator_user" }
      },
      {
        createPage: async () => fixture.lease,
        captchaConfig: { capMonsterApiKey: "capmonster-key", capMonsterBaseUrl: "https://api.capmonster.cloud" },
        captchaSolver,
        successMarkers: ["text=/account created/i"]
      }
    );

    expect(result.success).toBe(true);
    expect(result.captcha).toEqual({
      kind: "recaptcha_v2",
      provider: "capmonster",
      taskId: 123,
      responseSelector: "textarea[name='g-recaptcha-response']",
      applied: true
    });
    expect(captchaSolver).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "recaptcha_v2",
        websiteURL: "https://site.example/register",
        websiteKey: "site-key",
        responseSelector: "textarea[name='g-recaptcha-response']",
        proxy: expect.objectContaining({ protocol: "http", host: "proxy.example", port: 8080 })
      }),
      expect.objectContaining({ capMonsterApiKey: "capmonster-key" })
    );
    expect(fixture.captchaInjections).toEqual([
      expect.objectContaining({
        captchaKind: "recaptcha_v2",
        selector: "textarea[name='g-recaptcha-response']",
        siteKey: "site-key",
        value: "provider-token"
      })
    ]);
    expect(fixture.locator("button[type='submit']").click).toHaveBeenCalledOnce();
  });

  it("logs the domain before returning a CAPTCHA timeout failure", async () => {
    const fixture = pageFixture("https://site.example/register");
    const captchaSolver = vi.fn(async () => {
      throw new Error("CAPTCHA solve timed out");
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    try {
      const result = await runSprint500ReadyNoCaptchaRegistration(
        candidate({
          admissionStatus: "ready_with_captcha",
          capabilities: {
            registrationFormDetected: true,
            captchaDetected: true,
            botChallengeDetected: false,
            unsupportedRequiredFieldDetected: false
          },
          registrationMap: {
            ...candidate().registrationMap,
            blockers: [{ type: "captcha" }],
            captcha: {
              kind: "turnstile",
              siteKey: "site-key",
              responseSelector: "input[name='cf-turnstile-response']"
            }
          }
        }),
        {
          proxy: null,
          session: { email: "operator@example.com", password: "SitePass123!", username: "operator_user" }
        },
        {
          createPage: async () => fixture.lease,
          captchaSolver,
          successMarkers: ["text=/account created/i"]
        }
      );

      expect(result.success).toBe(false);
      expect(result.error).toContain("CAPTCHA solve timed out");
      expect(warn).toHaveBeenCalledWith("[Captcha] Timeout reached for domain site.example. Status still: processing");
    } finally {
      warn.mockRestore();
    }
  });

  it("does not treat network idle or URL change as registration success without a hard marker or login verification", async () => {
    const fixture = pageFixture("https://site.example/register");
    const artifactsDir = await mkdtemp(join(tmpdir(), "sprint500-unverified-"));

    try {
      const result = await runSprint500ReadyNoCaptchaRegistration(
        candidate(),
        {
          proxy: null,
          session: { email: "operator@example.com", password: "SitePass123!", username: "operator_user" }
        },
        {
          createPage: async () => fixture.lease,
          successMarkers: [],
          errorArtifactsDir: artifactsDir
        }
      );

      expect(result).toMatchObject({
        success: false,
        successSignal: null,
        currentUrl: "https://site.example/welcome",
        errorArtifact: {
          domain: "site.example",
          currentUrl: "https://site.example/welcome"
        }
      });
      expect(result.error).toContain("no hard success marker or post-registration login verification");
      expect(result.errorArtifact?.diagnosticsPath).toMatch(/site\.example-.*\.json$/);
    } finally {
      await rm(artifactsDir, { recursive: true, force: true });
    }
  });

  it("fails when the registration form remains visible after submit", async () => {
    const fixture = pageFixture("https://site.example/register", { submitChangesUrl: false, registrationFormStillVisible: true });

    const result = await runSprint500ReadyNoCaptchaRegistration(
      candidate(),
      {
        proxy: null,
        session: { email: "operator@example.com", password: "SitePass123!", username: "operator_user" }
      },
      {
        createPage: async () => fixture.lease,
        successMarkers: []
      }
    );

    expect(result.success).toBe(false);
    expect(result.error).toContain("registration form remained visible after submit");
  });

  it("accepts a post-submit authenticated surface only when an auth marker and session-like cookie are both present", async () => {
    const fixture = pageFixture("https://site.example/register", {
      registrationFormStillVisible: true,
      authenticatedRegistrationPageVisible: true,
      sessionCookies: [{ name: "sessionid", value: "session-value" }]
    });

    const result = await runSprint500ReadyNoCaptchaRegistration(
      candidate(),
      {
        proxy: null,
        session: { email: "operator@example.com", password: "SitePass123!", username: "operator_user" }
      },
      {
        createPage: async () => fixture.lease,
        successMarkers: []
      }
    );

    expect(result.success).toBe(true);
    expect(result.successSignal).toBe("post_submit_login_verified");
    expect(result.warnings).toContain(
      "Registration form remained visible, but post-submit auth indicators were observed: text=/logout/i; cookie=sessionid"
    );
  });

  it("does not accept a post-submit auth marker without a session-like cookie", async () => {
    const fixture = pageFixture("https://site.example/register", {
      registrationFormStillVisible: true,
      authenticatedRegistrationPageVisible: true
    });

    const result = await runSprint500ReadyNoCaptchaRegistration(
      candidate(),
      {
        proxy: null,
        session: { email: "operator@example.com", password: "SitePass123!", username: "operator_user" }
      },
      {
        createPage: async () => fixture.lease,
        successMarkers: []
      }
    );

    expect(result.success).toBe(false);
    expect(result.successSignal).toBeNull();
    expect(result.error).toContain("registration form remained visible after submit");
    expect(result.warnings).toContain("Authenticated session marker was visible after submit, but no session-like cookie was present: text=/logout/i");
  });

  it("captures private screenshot, redacted HTML, and form-error diagnostics on registration failure", async () => {
    const artifactsDir = await mkdtemp(join(tmpdir(), "sprint500-errors-"));
    try {
      const fixture = pageFixture("https://site.example/register", {
        submitChangesUrl: false,
        registrationFormStillVisible: true,
        formErrorMessages: ["Password must contain a symbol"],
        visibleTextExcerpt: "Create account Password must contain a symbol"
      });

      const result = await runSprint500ReadyNoCaptchaRegistration(
        candidate(),
        {
          proxy: null,
          session: { email: "operator@example.com", password: "SitePass123!", username: "operator_user" }
        },
        {
          createPage: async () => fixture.lease,
          successMarkers: [],
          errorArtifactsDir: artifactsDir
        }
      );

      expect(result.success).toBe(false);
      expect(result.errorArtifact).toMatchObject({
        domain: "site.example",
        currentUrl: "https://site.example/register",
        formErrorMessages: ["Password must contain a symbol"]
      });
      expect(result.errorArtifact?.screenshotPath).toMatch(/site\.example-.*\.png$/);
      expect(result.errorArtifact?.htmlPath).toMatch(/site\.example-.*\.html$/);
      expect(result.errorArtifact?.diagnosticsPath).toMatch(/site\.example-.*\.json$/);

      const html = await readFile(result.errorArtifact!.htmlPath!, "utf8");
      const diagnostics = await readFile(result.errorArtifact!.diagnosticsPath!, "utf8");
      expect(html).toContain("[REDACTED]");
      expect(html).not.toContain("operator@example.com");
      expect(html).not.toContain("SitePass123!");
      expect(diagnostics).toContain("Password must contain a symbol");
      expect(diagnostics).not.toContain("operator@example.com");
      expect(fixture.page.screenshot).toHaveBeenCalledWith(expect.objectContaining({ fullPage: true }));
    } finally {
      await rm(artifactsDir, { recursive: true, force: true });
    }
  });

  it("can verify registration through a post-submit login map", async () => {
    const fixture = pageFixture("https://site.example/register");

    const result = await runSprint500ReadyNoCaptchaRegistration(
      candidate({
        registrationMap: {
          ...candidate().registrationMap,
          postRegistrationLoginMap: {
            loginUrl: "https://site.example/login",
            fields: {
              email: { selector: "#loginEmail", source: "detected" },
              password: { selector: "#loginPassword", source: "detected" }
            },
            submit: { selector: "#loginSubmit", source: "detected" },
            successMarkers: ["text=/logout/i"]
          }
        }
      }),
      {
        proxy: null,
        session: { email: "operator@example.com", password: "SitePass123!", username: "operator_user" }
      },
      {
        createPage: async () => fixture.lease,
        successMarkers: []
      }
    );

    expect(result).toMatchObject({
      success: true,
      successSignal: "post_submit_login_verified",
      currentUrl: "https://site.example/account"
    });
    expect(fixture.locator("#loginEmail").pressSequentially).toHaveBeenCalledWith("operator@example.com", { delay: 75 });
    expect(fixture.locator("#loginPassword").pressSequentially).toHaveBeenCalledWith("SitePass123!", { delay: 75 });
  });

  it("uses the assigned username for username-only post-registration login maps", async () => {
    const fixture = pageFixture("https://site.example/register");

    const result = await runSprint500ReadyNoCaptchaRegistration(
      candidate({
        registrationMap: {
          ...candidate().registrationMap,
          postRegistrationLoginMap: {
            loginUrl: "https://site.example/login",
            fields: {
              email: { selector: "#loginUsername", source: "detected", kind: "username" },
              password: { selector: "#loginPassword", source: "detected" }
            },
            submit: { selector: "#loginSubmit", source: "detected" },
            successMarkers: ["text=/logout/i"]
          }
        }
      }),
      {
        proxy: null,
        session: { email: "operator@example.com", password: "SitePass123!", username: "operator_user" }
      },
      {
        createPage: async () => fixture.lease,
        successMarkers: []
      }
    );

    expect(result.success).toBe(true);
    expect(fixture.locator("#loginUsername").pressSequentially).toHaveBeenCalledWith("operator_user", { delay: 75 });
    expect(fixture.locator("#loginPassword").pressSequentially).toHaveBeenCalledWith("SitePass123!", { delay: 75 });
  });

  it("accepts an already-authenticated session before waiting for login fields", async () => {
    const fixture = pageFixture("https://site.example/register", { alreadyAuthenticatedOnLoginUrl: true });

    const result = await runSprint500ReadyNoCaptchaRegistration(
      candidate({
        registrationMap: {
          ...candidate().registrationMap,
          postRegistrationLoginMap: {
            loginUrl: "https://site.example/login",
            fields: {
              email: { selector: "#loginEmail", source: "detected" },
              password: { selector: "#loginPassword", source: "detected" }
            },
            submit: { selector: "#loginSubmit", source: "detected" },
            successMarkers: ["text=/logout/i"]
          }
        }
      }),
      {
        proxy: null,
        session: { email: "operator@example.com", password: "SitePass123!", username: "operator_user" }
      },
      {
        createPage: async () => fixture.lease,
        successMarkers: []
      }
    );

    expect(result).toMatchObject({
      success: true,
      successSignal: "post_submit_login_verified"
    });
    expect(fixture.locator("#loginEmail").pressSequentially).not.toHaveBeenCalled();
    expect(fixture.locator("#loginPassword").pressSequentially).not.toHaveBeenCalled();
  });

  it("does not accept a public account marker and anonymous session cookie as proof of a reused credential", async () => {
    const fixture = pageFixture("https://site.example/register", {
      authenticatedRegistrationPageVisible: true,
      sessionCookies: [{ name: "PHPSESSID", value: "anonymous-session" }]
    });

    const result = await runSprint500ReadyNoCaptchaRegistration(
      candidate({
        registrationRepair: {
          mode: "auto",
          action: "recovery_only",
          source: "legacy_inference"
        }
      }),
      {
        proxy: null,
        session: {
          email: "operator@example.com",
          password: "SitePass123!",
          username: "operator_user",
          reusedExistingCredential: true,
          credentialStatus: "allocated"
        }
      },
      {
        createPage: async () => fixture.lease,
        existingAccountRecoveryEnabled: true
      }
    );

    expect(result.success).toBe(false);
    expect(result.error).toContain("existing_account_recovery_inconclusive");
    expect(result.accountRecovery).toMatchObject({
      attempted: true,
      outcome: "inconclusive",
      freshRegistrationAllowed: false
    });
    expect(result.submitAttempted).toBe(false);
    expect(fixture.locator("button[type='submit']").click).not.toHaveBeenCalled();
  });

  it("activates required email confirmation before accepting post-submit login verification", async () => {
    const fixture = pageFixture("https://site.example/register", {
      emailConfirmationVisible: true,
      activationSuccessVisible: true
    });
    const pollActivationLink = vi.fn(async () => ({
      found: true,
      activationUrl: "https://site.example/account/confirm?token=abc",
      activationUrlHost: "site.example",
      receivedAt: "2026-07-24T10:00:00.000Z",
      mailbox: "INBOX"
    }));

    const result = await runSprint500ReadyNoCaptchaRegistration(
      candidate({
        registrationMap: {
          ...candidate().registrationMap,
          postRegistrationLoginMap: {
            loginUrl: "https://site.example/login",
            fields: {
              email: { selector: "#loginEmail", source: "detected" },
              password: { selector: "#loginPassword", source: "detected" }
            },
            submit: { selector: "#loginSubmit", source: "detected" },
            successMarkers: ["text=/logout/i"]
          }
        }
      }),
      {
        proxy: null,
        session: { email: "operator@example.com", password: "SitePass123!", username: "operator_user" },
        emailActivation: {
          candidateId: "candidate-1",
          siteId: "site-1",
          emailAccountId: "email-1",
          domain: "site.example"
        }
      },
      {
        createPage: async () => fixture.lease,
        successMarkers: [],
        emailActivationBridge: { pollActivationLink },
        emailActivationTimeoutMs: 60_000,
        emailActivationPollIntervalMs: 2_000
      }
    );

    expect(result).toMatchObject({
      success: true,
      successSignal: "email_activation_login_verified",
      emailActivation: {
        required: true,
        attempted: true,
        found: true,
        activated: true,
        activationUrlHost: "site.example",
        mailbox: "INBOX"
      }
    });
    expect(pollActivationLink).toHaveBeenCalledWith(expect.objectContaining({
      candidateId: "candidate-1",
      siteId: "site-1",
      emailAccountId: "email-1",
      domain: "site.example",
      timeoutMs: 60_000,
      pollIntervalMs: 2_000
    }));
    expect(fixture.activationPage.goto).toHaveBeenCalledWith(
      "https://site.example/account/confirm?token=abc",
      expect.objectContaining({ waitUntil: "domcontentloaded" })
    );
    expect(fixture.locator("#loginEmail").pressSequentially).toHaveBeenCalledWith("operator@example.com", { delay: 75 });
  });

  it("accepts a verified same-site email activation when no login map was discovered", async () => {
    const fixture = pageFixture("https://site.example/register", {
      emailConfirmationVisible: true,
      activationSuccessVisible: true
    });
    const pollActivationLink = vi.fn(async () => ({
      found: true,
      activationUrl: "https://site.example/account/confirm?token=abc",
      activationUrlHost: "site.example",
      receivedAt: "2026-07-24T10:00:00.000Z",
      mailbox: "INBOX"
    }));

    const result = await runSprint500ReadyNoCaptchaRegistration(
      candidate(),
      {
        proxy: null,
        session: { email: "operator@example.com", password: "SitePass123!", username: "operator_user" },
        emailActivation: {
          candidateId: "candidate-1",
          emailAccountId: "email-1",
          domain: "site.example"
        }
      },
      {
        createPage: async () => fixture.lease,
        successMarkers: [],
        emailActivationBridge: { pollActivationLink }
      }
    );

    expect(result).toMatchObject({
      success: true,
      successSignal: "email_activation_verified",
      emailActivation: {
        attempted: true,
        found: true,
        activated: true
      }
    });
    expect(result.warnings).toContain(
      "Email activation was verified, but a fresh login contract was unavailable or did not verify."
    );
  });

  it("continues to a later activation URL when the first accepted page has no hard success evidence", async () => {
    const fixture = pageFixture("https://site.example/register", {
      emailConfirmationVisible: true,
      activationSuccessVisible: true,
      activationSuccessUrlContains: "token=second"
    });
    const pollActivationLink = vi.fn(async () => ({
      found: true,
      activationUrl: "https://site.example/account/confirm?token=first",
      activationUrls: [
        "https://site.example/account/confirm?token=first",
        "https://site.example/account/confirm?token=second"
      ]
    }));

    const result = await runSprint500ReadyNoCaptchaRegistration(
      candidate(),
      {
        proxy: null,
        session: { email: "operator@example.com", password: "SitePass123!", username: "operator_user" },
        emailActivation: {
          candidateId: "candidate-1",
          emailAccountId: "email-1",
          domain: "site.example"
        }
      },
      {
        createPage: async () => fixture.lease,
        successMarkers: [],
        emailActivationBridge: { pollActivationLink }
      }
    );

    expect(result).toMatchObject({
      success: true,
      successSignal: "email_activation_verified",
      emailActivation: {
        activated: true,
        currentUrl: "https://site.example/account/confirm?token=second"
      }
    });
    expect(fixture.activationPage.goto).toHaveBeenCalledTimes(2);
  });

  it("accepts an authenticated post-registration page even when an email reminder is visible", async () => {
    const fixture = pageFixture("https://site.example/register", {
      emailConfirmationVisible: true,
      authenticatedRegistrationPageVisible: true
    });
    const pollActivationLink = vi.fn();

    const result = await runSprint500ReadyNoCaptchaRegistration(
      candidate({
        registrationMap: {
          ...candidate().registrationMap,
          postRegistrationLoginMap: {
            loginUrl: "https://site.example/login",
            fields: {
              email: { selector: "#loginEmail", source: "detected" },
              password: { selector: "#loginPassword", source: "detected" }
            },
            submit: { selector: "#loginSubmit", source: "detected" },
            successMarkers: ["text=/logout/i"]
          }
        }
      }),
      {
        proxy: null,
        session: { email: "operator@example.com", password: "SitePass123!", username: "operator_user" },
        emailActivation: {
          candidateId: "candidate-1",
          siteId: "site-1",
          emailAccountId: "email-1",
          domain: "site.example"
        }
      },
      {
        createPage: async () => fixture.lease,
        successMarkers: [],
        emailActivationBridge: { pollActivationLink }
      }
    );

    expect(result).toMatchObject({
      success: true,
      successSignal: "success_marker",
      emailActivation: null
    });
    expect(pollActivationLink).not.toHaveBeenCalled();
  });

  it("does not treat an email-confirmation page as registered when activation bridge is missing", async () => {
    const fixture = pageFixture("https://site.example/register", { emailConfirmationVisible: true });

    const result = await runSprint500ReadyNoCaptchaRegistration(
      candidate({
        registrationMap: {
          ...candidate().registrationMap,
          postRegistrationLoginMap: {
            loginUrl: "https://site.example/login",
            fields: {
              email: { selector: "#loginEmail", source: "detected" },
              password: { selector: "#loginPassword", source: "detected" }
            },
            submit: { selector: "#loginSubmit", source: "detected" }
          }
        }
      }),
      {
        proxy: null,
        session: { email: "operator@example.com", password: "SitePass123!", username: "operator_user" },
        emailActivation: {
          candidateId: "candidate-1",
          emailAccountId: "email-1",
          domain: "site.example"
        }
      },
      {
        createPage: async () => fixture.lease,
        successMarkers: []
      }
    );

    expect(result.success).toBe(false);
    expect(result.error).toContain("email activation bridge is not configured");
    expect(result.successSignal).toBeNull();
  });

  it("rejects heuristic selectors before opening the browser", async () => {
    const createPage = vi.fn(async () => pageFixture("https://site.example/register").lease);
    const dirty = candidate({
      registrationMap: {
        ...candidate().registrationMap,
        fields: {
          ...candidate().registrationMap.fields,
          email: { selector: "input[type='email']", source: "heuristic" }
        }
      }
    });

    const result = await runSprint500ReadyNoCaptchaRegistration(
      dirty,
      { proxy: null, session: { email: "operator@example.com", password: "SitePass123!" } },
      { createPage }
    );

    expect(result.success).toBe(false);
    expect(result.error).toContain("source must be detected");
    expect(createPage).not.toHaveBeenCalled();
  });

  it("requires ready_no_captcha safety conditions", () => {
    expect(() =>
      validateReadyNoCaptchaCandidate(
        candidate({ capabilities: { captchaDetected: true } }),
        { email: "operator@example.com", password: "SitePass123!" }
      )
    ).toThrow("captchaDetected=true");
    expect(() =>
      validateReadyNoCaptchaCandidate(
        candidate({
          registrationMap: {
            ...candidate().registrationMap,
            blockers: [{ type: "phone_required" }]
          }
        }),
        { email: "operator@example.com", password: "SitePass123!" }
      )
    ).toThrow("registrationMap has blockers: phone_required");
    expect(() =>
      validateReadyNoCaptchaCandidate(
        candidate({
          registrationMap: {
            ...candidate().registrationMap,
            blockers: [{ type: "missing_description" }, { type: "missing_link" }]
          }
        }),
        { email: "operator@example.com", password: "SitePass123!" }
      )
    ).not.toThrow();
    expect(() =>
      validateReadyNoCaptchaCandidate(
        candidate({
          registrationMap: {
            ...candidate().registrationMap,
            blockers: [{ type: "missing_description" }, { type: "phone_required" }, { type: "missing_link" }]
          }
        }),
        { email: "operator@example.com", password: "SitePass123!" }
      )
    ).toThrow("registrationMap has blockers: phone_required");
  });

  it("admits an explicit automatic-repair seed for live DOM revalidation", () => {
    expect(() =>
      validateReadyNoCaptchaCandidate(
        candidate({
          admissionStatus: "ready_with_captcha",
          capabilities: {
            registrationFormDetected: true,
            captchaDetected: true,
            botChallengeDetected: false,
            unsupportedRequiredFieldDetected: true
          },
          registrationRepair: {
            mode: "auto",
            action: "map_refresh",
            source: "legacy_inference"
          },
          registrationMap: {
            version: 1,
            mode: "registration",
            registrationUrl: "https://site.example/register",
            fields: {
              email: {
                selector: "#__veriflow_runtime_repair_missing_email",
                source: "detected"
              },
              password: {
                selector: "#__veriflow_runtime_repair_missing_password",
                source: "detected"
              }
            },
            submit: {
              selector: "#__veriflow_runtime_repair_missing_submit",
              source: "detected"
            },
            blockers: [{ type: "missing_registration_form" }]
          }
        }),
        { email: "operator@example.com", password: "SitePass123!" }
      )
    ).not.toThrow();
  });

  it("fails closed for ready_with_captcha without CapMonster config and for unsupported captcha kinds", async () => {
    const withCaptcha = candidate({
      admissionStatus: "ready_with_captcha",
      capabilities: {
        registrationFormDetected: true,
        captchaDetected: true,
        botChallengeDetected: false,
        unsupportedRequiredFieldDetected: false
      },
      registrationMap: {
        ...candidate().registrationMap,
        blockers: [{ type: "captcha" }],
        captcha: {
          kind: "turnstile",
          siteKey: "site-key",
          responseSelector: "input[name='cf-turnstile-response']"
        }
      }
    });
    const noKey = await runSprint500ReadyNoCaptchaRegistration(
      withCaptcha,
      { proxy: null, session: { email: "operator@example.com", password: "SitePass123!" } },
      { createPage: async () => pageFixture("https://site.example/register").lease }
    );

    expect(noKey.success).toBe(false);
    expect(noKey.error).toContain("A CAPTCHA provider API key is required");
    expect(
      validateReadyNoCaptchaCandidate(
        {
          ...withCaptcha,
          registrationMap: {
            ...withCaptcha.registrationMap,
            captcha: {
              kind: "hcaptcha",
              siteKey: "hcaptcha-key",
              responseSelector: "textarea[name='h-captcha-response']"
            }
          }
        },
        { email: "operator@example.com", password: "SitePass123!" }
      )
    ).toMatchObject({ captcha: { kind: "hcaptcha", siteKey: "hcaptcha-key" } });
  });
});

function candidate(overrides: Partial<Sprint500ReadyNoCaptchaCandidate> = {}): Sprint500ReadyNoCaptchaCandidate {
  return {
    domain: "site.example",
    admissionStatus: "ready_no_captcha",
    capabilities: {
      registrationFormDetected: true,
      captchaDetected: false,
      botChallengeDetected: false,
      unsupportedRequiredFieldDetected: false
    },
    registrationMap: {
      version: 1,
      mode: "registration",
      registrationUrl: "https://site.example/register",
      fields: {
        email: { selector: "input[name='email']", source: "detected" },
        password: { selector: "input[name='password']", source: "detected" },
        username: { selector: "input[name='username']", source: "detected", optional: true },
        passwordConfirmation: { selector: "input[name='password_confirmation']", source: "detected", optional: true }
      },
      submit: { selector: "button[type='submit']", source: "detected", evidence: ["form id=register"] },
      requiredCheckboxes: [{ selector: "input[name='terms']", source: "detected", optional: true }],
      blockers: []
    },
    ...overrides
  };
}

function pageFixture(
  registrationUrl: string,
  options: {
    submitChangesUrl?: boolean;
    registrationFormStillVisible?: boolean;
    emailConfirmationVisible?: boolean;
    activationSuccessVisible?: boolean;
    activationSuccessUrlContains?: string;
    authenticatedRegistrationPageVisible?: boolean;
    alreadyAuthenticatedOnLoginUrl?: boolean;
    sessionCookies?: Array<{ name: string; value: string }>;
    formErrorMessages?: string[];
    visibleTextExcerpt?: string;
    liveRecaptchaObservation?: {
      isEnterprise: boolean;
      isInvisible: boolean;
      recaptchaDataSValue?: string;
    } | null;
  } = {}
) {
  let currentUrl = registrationUrl;
  let activationCurrentUrl = "about:blank";
  const captchaInjections: Array<{
    captchaKind?: string;
    selector: string;
    siteKey?: string;
    scopeSelector?: string;
    value: string;
  }> = [];
  const domCheckedSelectors: string[] = [];
  const locators = new Map<string, ReturnType<typeof locatorFixture>>();
  const activationPage = {
    goto: vi.fn(async (url: string) => {
      activationCurrentUrl = url;
      return null;
    }),
    waitForLoadState: vi.fn(async () => undefined),
    locator: vi.fn((selector: string) => locatorFixture(
      selector,
      undefined,
      () => Boolean(
        options.activationSuccessVisible &&
        (!options.activationSuccessUrlContains || activationCurrentUrl.includes(options.activationSuccessUrlContains)) &&
        /account .*activated|activation successful|email .*verified|verification successful|successfully .*activated/i.test(selector)
      )
    )),
    url: vi.fn(() => activationCurrentUrl),
    close: vi.fn(async () => undefined)
  } as unknown as Page;
  const newPage = vi.fn(async () => activationPage);
  const locator = (selector: string) => {
    const existing = locators.get(selector);
    if (existing) return existing;
    const created = locatorFixture(selector, () => {
      if (selector === "button[type='submit']" && options.submitChangesUrl !== false) currentUrl = "https://site.example/welcome";
      if (selector === "#loginSubmit") currentUrl = "https://site.example/account";
    }, () => {
      if (selector === "input[name='terms']") return true;
      if (selector === "text=/account created/i") return currentUrl === "https://site.example/welcome";
      if (options.alreadyAuthenticatedOnLoginUrl && selector === "text=/logout/i" && currentUrl === "https://site.example/login") return true;
      if (options.authenticatedRegistrationPageVisible && selector === "text=/logout/i") return true;
      if (selector === "text=/logout/i") return currentUrl === "https://site.example/account";
      if (options.emailConfirmationVisible && /verify your email|confirm your email|check your email|check your inbox/i.test(selector)) return true;
      if (options.registrationFormStillVisible && [
        "input[name='email']",
        "input[name='password']",
        "button[type='submit']"
      ].includes(selector)) return true;
      return false;
    });
    locators.set(selector, created);
    return created;
  };
  const page = {
    setDefaultTimeout: vi.fn(),
    setDefaultNavigationTimeout: vi.fn(),
    goto: vi.fn(async (url: string) => {
      currentUrl = url;
      return null;
    }),
    locator: vi.fn((selector: string) => locator(selector)),
    getByRole: vi.fn((role: string, roleOptions?: { name?: RegExp }) =>
      locator(`role=${role}:${String(roleOptions?.name ?? "")}`)),
    url: vi.fn(() => currentUrl),
    waitForURL: vi.fn(async (predicate: (url: URL) => boolean) => {
      await new Promise((resolve) => setTimeout(resolve, 0));
      if (!predicate(new URL(currentUrl))) throw new Error("timeout");
    }),
    waitForLoadState: vi.fn(async () => undefined),
    waitForTimeout: vi.fn(async () => undefined),
    waitForFunction: vi.fn(async () => true),
    screenshot: vi.fn(async (screenshotOptions: { path?: string }) => {
      if (screenshotOptions.path) await writeFile(screenshotOptions.path, "fake-png");
      return Buffer.from("fake-png");
    }),
    content: vi.fn(async () => `<html><body><input value="operator@example.com"><input value="SitePass123!"><div>Password must contain a symbol</div></body></html>`),
    evaluate: vi.fn(async (_fn: unknown, arg?: unknown) => {
      const functionSource = typeof _fn === "function" ? String(_fn) : "";
      if (
        functionSource.includes("identitySelector") ||
        functionSource.includes("querySelectorAll(\"a[href]\")")
      ) {
        return null;
      }
      if (
        arg &&
        typeof arg === "object" &&
        "expectedWebsiteKey" in arg &&
        functionSource.includes("recaptcha/enterprise")
      ) {
        return options.liveRecaptchaObservation ?? null;
      }
      if (
        typeof _fn === "function" &&
        _fn.name === "runtimeRegistrationSnapshot" &&
        arg &&
        typeof arg === "object" &&
        "fields" in arg &&
        "submit" in arg
      ) {
        const map = arg as Sprint500ReadyNoCaptchaCandidate["registrationMap"];
        return {
          version: 1,
          fields: {
            email: map.fields.email,
            password: map.fields.password,
            passwordConfirmation: map.fields.passwordConfirmation ?? null,
            username: map.fields.username ?? null
          },
          submit: map.submit,
          additionalFields: map.additionalFields ?? [],
          requiredCheckboxes: map.requiredCheckboxes ?? [],
          captcha: map.captcha ?? null,
          captchaDetectedKind: map.captcha?.kind ?? null,
          unresolvedRequiredControls: []
        };
      }
      if (arg && typeof arg === "object" && "selector" in arg && "value" in arg) {
        captchaInjections.push(arg as {
          captchaKind?: string;
          selector: string;
          siteKey?: string;
          scopeSelector?: string;
          value: string;
        });
        return undefined;
      }
      if (arg && typeof arg === "object" && "selector" in arg) {
        const selector = (arg as { selector: string }).selector;
        domCheckedSelectors.push(selector);
        if (selector === "button[type='submit']") currentUrl = "https://site.example/welcome";
        return true;
      }
      if (options.formErrorMessages || options.visibleTextExcerpt) {
        return {
          title: "Registration",
          formErrorMessages: options.formErrorMessages ?? [],
          visibleTextExcerpt: options.visibleTextExcerpt ?? ""
        };
      }
      return "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0.0.0 Safari/537.36";
    }),
    context: vi.fn(() => ({
      newPage,
      cookies: vi.fn(async () => options.sessionCookies ?? [])
    }))
  } as unknown as Page;
  const close = vi.fn(async () => undefined);
  const lease: Sprint500RegistrationPageLease = { page, close };
  return { page, lease, close, locator, captchaInjections, domCheckedSelectors, activationPage, newPage };
}

function locatorFixture(selector: string, onClick?: () => void, isVisible?: () => boolean) {
  const fixture = {
    first: vi.fn(() => fixture),
    waitFor: vi.fn(async () => undefined),
    isEnabled: vi.fn(async () => true),
    isVisible: vi.fn(async () => Boolean(isVisible?.())),
    getAttribute: vi.fn(async (name: string) => {
      if (name !== "type") return null;
      if (/checkbox|terms/.test(selector)) return "checkbox";
      if (/radio|\[name=['"]age['"]\]/.test(selector)) return "radio";
      if (/password/i.test(selector)) return "password";
      if (/button|submit/i.test(selector)) return "submit";
      if (/email/i.test(selector)) return "email";
      return "text";
    }),
    focus: vi.fn(async () => undefined),
    fill: vi.fn(async () => undefined),
    pressSequentially: vi.fn(async () => undefined),
    selectOption: vi.fn(async () => []),
    dispatchEvent: vi.fn(async () => undefined),
    check: vi.fn(async () => undefined),
    click: vi.fn(async () => {
      onClick?.();
    })
  };
  return fixture;
}
