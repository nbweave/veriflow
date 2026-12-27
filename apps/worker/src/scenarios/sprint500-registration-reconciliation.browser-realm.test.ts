import type { Browser, BrowserContext } from "playwright";
import { chromium } from "playwright";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { runSprint500ReadyNoCaptchaRegistration } from "./sprint500-registration-executor";

describe("Sprint500 registration reconciliation in a real Chromium page", () => {
  let browser: Browser;
  let context: BrowserContext;

  beforeAll(async () => {
    browser = await chromium.launch({ headless: true });
    context = await browser.newContext();
  });

  afterAll(async () => {
    await context.close();
    await browser.close();
  });

  it("logs into an already-created account with the same quarantined credentials instead of submitting a duplicate", async () => {
    await context.route("https://site.example/**", async (route) => {
      const path = new URL(route.request().url()).pathname;
      if (path === "/account") {
        await route.fulfill({
          contentType: "text/html",
          body: "<main><h1>Welcome to your account</h1><a href='/logout'>Logout</a></main>"
        });
        return;
      }
      if (path === "/login") {
        await route.fulfill({
          contentType: "text/html",
          body: `
            <form id="login">
              <h1>Sign in</h1>
              <input id="login-email" type="email" name="email" required>
              <input id="login-password" type="password" name="password" required>
              <button id="login-submit" type="submit">Sign in</button>
            </form>
            <script>
              document.querySelector("#login").addEventListener("submit", (event) => {
                event.preventDefault();
                document.cookie = "sessionid=verified-session; path=/";
                location.href = "/account";
              });
            </script>
          `
        });
        return;
      }
      await route.fulfill({
        contentType: "text/html",
        body: `
          <form id="register">
            <h1>Create account</h1>
            <input id="email" type="email" name="email" required>
            <input id="password" type="password" name="password" required>
            <button id="register-submit" type="submit">Create account</button>
          </form>
          <button id="open-login" type="button" onclick="location.href='/login'">Sign in</button>
          <div id="error" role="alert"></div>
          <script>
            document.querySelector("#register").addEventListener("submit", (event) => {
              event.preventDefault();
              document.querySelector("#error").textContent = "Email already registered";
            });
          </script>
        `
      });
    });
    const page = await context.newPage();

    const result = await runSprint500ReadyNoCaptchaRegistration(
      {
        domain: "site.example",
        admissionStatus: "ready_no_captcha",
        capabilities: {
          registrationFormDetected: true,
          captchaDetected: false,
          botChallengeDetected: false,
          unsupportedRequiredFieldDetected: false
        },
        registrationMap: {
          mode: "registration",
          registrationUrl: "https://site.example/register",
          fields: {
            email: { selector: "#email", source: "detected" },
            password: { selector: "#password", source: "detected" }
          },
          submit: {
            selector: "#register-submit",
            source: "detected",
            waitAfterSubmit: "settle"
          },
          blockers: []
        }
      },
      {
        proxy: null,
        session: {
          email: "quarantined@example.com",
          password: "SitePass123!",
          username: "quarantined_user"
        }
      },
      {
        createPage: async () => ({ page, close: async () => undefined }),
        existingAccountRecoveryEnabled: true,
        successMarkers: [],
        errorArtifactsEnabled: false,
        timeoutMs: 5_000,
        navigationTimeoutMs: 5_000,
        successTimeoutMs: 2_000,
        typingDelayMs: 0
      }
    );

    expect(result).toMatchObject({
      success: true,
      successSignal: "post_submit_login_verified",
      currentUrl: "https://site.example/account",
      submitAttempted: true
    });
    expect(result.warnings).toEqual(expect.arrayContaining([
      expect.stringContaining("existing account was reconciled"),
      expect.stringContaining("Fresh same-site login verified")
    ]));
    await page.close();
  }, 15_000);

  it("recovers a quarantined account through a same-site password reset and verifies a fresh login", async () => {
    const recoveryContext = await browser.newContext();
    await recoveryContext.route("https://recover.example/**", async (route) => {
      const path = new URL(route.request().url()).pathname;
      if (path === "/account") {
        await route.fulfill({
          contentType: "text/html",
          body: "<main><h1>Account dashboard</h1><a href='/logout'>Logout</a></main>"
        });
        return;
      }
      if (path === "/login") {
        await route.fulfill({
          contentType: "text/html",
          body: `
            <form id="login">
              <h1>Sign in</h1>
              <input id="login-email" type="email" name="email" required>
              <input id="login-password" type="password" name="password" required>
              <button id="login-submit" type="submit">Sign in</button>
              <p id="login-error" role="alert"></p>
            </form>
            <a href="/forgot-password">Forgot password?</a>
            <script>
              document.querySelector("#login").addEventListener("submit", (event) => {
                event.preventDefault();
                if (localStorage.getItem("resetDone") === "1") {
                  document.cookie = "sessionid=recovered-session; path=/";
                  location.href = "/account";
                  return;
                }
                document.querySelector("#login-error").textContent = "Invalid credentials";
              });
            </script>
          `
        });
        return;
      }
      if (path === "/forgot-password") {
        await route.fulfill({
          contentType: "text/html",
          body: `
            <form id="forgot-password">
              <h1>Reset password</h1>
              <div class="control-group email">
                <input id="reset-by-email" type="radio" name="reset-mode" value="email" checked>
                <label for="reset-by-email">Your email</label>
                <input id="reset-email" type="email" name="email" required>
              </div>
              <div class="control-group username">
                <input id="reset-by-username" type="radio" name="reset-mode" value="username">
                <label for="reset-by-username">Username</label>
                <input id="reset-username" type="text" name="username" required>
              </div>
              <div class="h-captcha" data-sitekey="recovery-site-key"></div>
              <textarea name="h-captcha-response"></textarea>
              <button id="send-reset" type="submit" disabled>Send reset link</button>
            </form>
            <p id="reset-sent"></p>
            <script>
              document.querySelector("#forgot-password").addEventListener("submit", (event) => {
                event.preventDefault();
                if (document.querySelector("[name='h-captcha-response']").value !== "recovery-token") {
                  document.querySelector("#reset-sent").textContent = "Complete the CAPTCHA";
                  return;
                }
                document.querySelector("#reset-sent").textContent = "Password reset instructions sent. Check your email.";
              });
            </script>
          `
        });
        return;
      }
      if (path === "/password/reset") {
        await route.fulfill({
          contentType: "text/html",
          body: `
            <form id="apply-reset">
              <h1>Choose a new password</h1>
              <input id="new-password" type="password" name="password" required>
              <input id="confirm-password" type="password" name="password_confirmation" required>
              <button type="submit">Reset password</button>
            </form>
            <script>
              document.querySelector("#apply-reset").addEventListener("submit", (event) => {
                event.preventDefault();
                localStorage.setItem("resetDone", "1");
                document.body.innerHTML = "<p>Password has been reset successfully.</p><a href='/login'>Sign in</a>";
              });
            </script>
          `
        });
        return;
      }
      await route.fulfill({
        contentType: "text/html",
        body: `
          <form id="register">
            <h1>Create account</h1>
            <input id="email" type="email" name="email" required>
            <input id="password" type="password" name="password" required>
            <button id="register-submit" type="submit">Create account</button>
          </form>
          <a href="/login">Sign in</a>
        `
      });
    });
    const page = await recoveryContext.newPage();
    const captchaSolver = vi.fn(async () => ({
      token: "recovery-token",
      provider: "capmonster" as const,
      taskId: "recovery-task"
    }));
    const pollActivationLink = async (input: { purpose?: string }) => input.purpose === "password_reset"
      ? {
          found: true,
          activationUrl: "https://recover.example/password/reset?reset_token=abc",
          activationUrls: ["https://recover.example/password/reset?reset_token=abc"],
          activationUrlHost: "recover.example"
        }
      : { found: false, reason: "activation_link_not_found" };

    const result = await runSprint500ReadyNoCaptchaRegistration(
      {
        domain: "recover.example",
        admissionStatus: "ready_no_captcha",
        capabilities: {
          registrationFormDetected: true,
          captchaDetected: false,
          botChallengeDetected: false,
          unsupportedRequiredFieldDetected: false
        },
        registrationMap: {
          mode: "registration",
          registrationUrl: "https://recover.example/register",
          fields: {
            email: { selector: "#email", source: "detected" },
            password: { selector: "#password", source: "detected" }
          },
          submit: { selector: "#register-submit", source: "detected", waitAfterSubmit: "settle" },
          blockers: []
        }
      },
      {
        proxy: null,
        session: {
          email: "quarantined@example.com",
          password: "SitePass123!",
          username: "quarantined_user",
          reusedExistingCredential: true,
          recovery: {
            previousAttemptAt: "2026-07-28T16:48:44.523Z",
            previousSubmitAttempted: true
          }
        },
        emailActivation: {
          candidateId: "candidate-recovery",
          siteId: "site-recovery",
          emailAccountId: "email-recovery",
          domain: "recover.example"
        }
      },
      {
        createPage: async () => ({ page, close: async () => undefined }),
        existingAccountRecoveryEnabled: true,
        successMarkers: [],
        captchaSolver,
        emailActivationBridge: { pollActivationLink },
        errorArtifactsEnabled: false,
        timeoutMs: 5_000,
        navigationTimeoutMs: 5_000,
        successTimeoutMs: 2_000,
        typingDelayMs: 0
      }
    );

    expect(result).toMatchObject({
      success: true,
      successSignal: "password_reset_login_verified",
      submitAttempted: false,
      accountRecovery: {
        attempted: true,
        outcome: "password_reset_login_verified",
        freshRegistrationAllowed: false,
        passwordResetAttempted: true,
        passwordResetCaptchaAttempted: true,
        passwordResetCaptchaSolved: true,
        passwordResetCaptchaKind: "hcaptcha"
      },
      captcha: {
        kind: "hcaptcha",
        provider: "capmonster",
        applied: true
      }
    });
    expect(captchaSolver).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "hcaptcha",
        websiteURL: "https://recover.example/forgot-password",
        websiteKey: "recovery-site-key"
      }),
      expect.any(Object)
    );
    await page.close();
    await recoveryContext.close();
  }, 20_000);

  it("opens a hidden reset modal and treats an explicit multilingual account-absent response as safe evidence", async () => {
    const recoveryContext = await browser.newContext();
    await recoveryContext.route("https://modal.example/**", async (route) => {
      const path = new URL(route.request().url()).pathname;
      if (path === "/login") {
        await route.fulfill({
          contentType: "text/html; charset=utf-8",
          body: `
            <form id="login">
              <h1>Sign in</h1>
              <input id="login-email" type="email" name="email" required>
              <input id="login-password" type="password" name="password" required>
              <button id="login-submit" type="submit">Sign in</button>
              <p id="login-error" role="alert"></p>
            </form>
            <a id="forgot-trigger" href="#">Forgot your password?</a>
            <div id="reset-modal" role="dialog" style="display:none">
              <form id="modal-reset-form">
                <h2>Reset password</h2>
                <input id="modal-reset-email" type="email" name="email" required>
                <button type="submit">Send reset instructions</button>
                <p id="reset-result" role="alert"></p>
              </form>
            </div>
            <script>
              document.querySelector("#login").addEventListener("submit", (event) => {
                event.preventDefault();
                document.querySelector("#login-error").textContent = "Invalid credentials";
              });
              document.querySelector("#forgot-trigger").addEventListener("click", (event) => {
                event.preventDefault();
                document.querySelector("#reset-modal").style.display = "block";
              });
              document.querySelector("#modal-reset-form").addEventListener("submit", (event) => {
                event.preventDefault();
                document.querySelector("#reset-result").textContent = "我们找不到这封电子邮件。";
              });
            </script>
          `
        });
        return;
      }
      if (path === "/welcome") {
        await route.fulfill({
          contentType: "text/html",
          body: "<main><h1>Account created</h1><a href='/logout'>Logout</a></main>"
        });
        return;
      }
      await route.fulfill({
        contentType: "text/html",
        body: `
          <form id="register">
            <h1>Create account</h1>
            <input id="email" type="email" name="email" required>
            <input id="password" type="password" name="password" required>
            <button id="register-submit" type="submit">Create account</button>
          </form>
          <a href="/login">Sign in</a>
          <script>
            document.querySelector("#register").addEventListener("submit", (event) => {
              event.preventDefault();
              document.cookie = "sessionid=new-session; path=/";
              location.href = "/welcome";
            });
          </script>
        `
      });
    });
    const page = await recoveryContext.newPage();

    const result = await runSprint500ReadyNoCaptchaRegistration(
      {
        domain: "modal.example",
        admissionStatus: "ready_no_captcha",
        capabilities: {
          registrationFormDetected: true,
          captchaDetected: false,
          botChallengeDetected: false,
          unsupportedRequiredFieldDetected: false
        },
        registrationMap: {
          mode: "registration",
          registrationUrl: "https://modal.example/register",
          fields: {
            email: { selector: "#email", source: "detected" },
            password: { selector: "#password", source: "detected" }
          },
          submit: { selector: "#register-submit", source: "detected", waitAfterSubmit: "settle" },
          blockers: []
        }
      },
      {
        proxy: null,
        session: {
          email: "missing@example.com",
          password: "SitePass123!",
          username: "missing_user",
          reusedExistingCredential: true,
          recovery: {
            previousAttemptAt: "2026-07-28T16:48:44.523Z",
            previousSubmitAttempted: true
          }
        }
      },
      {
        createPage: async () => ({ page, close: async () => undefined }),
        existingAccountRecoveryEnabled: true,
        successMarkers: ["text=/account created/i"],
        errorArtifactsEnabled: false,
        timeoutMs: 5_000,
        navigationTimeoutMs: 5_000,
        successTimeoutMs: 2_000,
        typingDelayMs: 0
      }
    );

    expect(result.error).toBeNull();
    expect(result).toMatchObject({
      success: true,
      submitAttempted: true,
      accountRecovery: {
        attempted: true,
        outcome: "account_absent",
        freshRegistrationAllowed: true,
        passwordResetAttempted: true
      }
    });
    await page.close();
    await recoveryContext.close();
  }, 20_000);

  it("returns from a login error route to the real same-site login surface before searching for password reset", async () => {
    const recoveryContext = await browser.newContext();
    await recoveryContext.route("https://login-hop.example/**", async (route) => {
      const path = new URL(route.request().url()).pathname;
      if (path === "/") {
        await route.fulfill({
          contentType: "text/html",
          body: "<main><a href='/portal'>Member login</a></main>"
        });
        return;
      }
      if (path === "/portal") {
        await route.fulfill({
          contentType: "text/html",
          body: `
            <form id="login">
              <h1>Member login</h1>
              <input id="login-email" type="email" name="email" required>
              <input id="login-password" type="password" name="password" required>
              <button id="login-submit" type="submit">Sign in</button>
            </form>
            <a href="/recover-account">Forgot password?</a>
            <script>
              document.querySelector("#login").addEventListener("submit", (event) => {
                event.preventDefault();
                location.href = "/login-error";
              });
            </script>
          `
        });
        return;
      }
      if (path === "/login-error") {
        await route.fulfill({
          contentType: "text/html",
          body: "<main><p role='alert'>Invalid credentials</p></main>"
        });
        return;
      }
      if (path === "/recover-account") {
        await route.fulfill({
          contentType: "text/html",
          body: `
            <form id="recover-account">
              <h1>Recover password</h1>
              <input id="recover-email" type="email" name="email" required>
              <button id="recover-submit" type="submit">Send reset instructions</button>
              <p id="recover-result" role="alert"></p>
            </form>
            <script>
              document.querySelector("#recover-account").addEventListener("submit", (event) => {
                event.preventDefault();
                document.querySelector("#recover-result").textContent = "No account was found for this email.";
              });
            </script>
          `
        });
        return;
      }
      if (path === "/welcome") {
        await route.fulfill({
          contentType: "text/html",
          body: "<main><h1>Account created</h1><a href='/logout'>Logout</a></main>"
        });
        return;
      }
      await route.fulfill({
        contentType: "text/html",
        body: `
          <form id="register">
            <h1>Create account</h1>
            <input id="email" type="email" name="email" required>
            <input id="password" type="password" name="password" required>
            <button id="register-submit" type="submit">Create account</button>
          </form>
          <script>
            document.querySelector("#register").addEventListener("submit", (event) => {
              event.preventDefault();
              document.cookie = "sessionid=new-session; path=/";
              location.href = "/welcome";
            });
          </script>
        `
      });
    });
    const page = await recoveryContext.newPage();

    const result = await runSprint500ReadyNoCaptchaRegistration(
      {
        domain: "login-hop.example",
        admissionStatus: "ready_no_captcha",
        capabilities: {
          registrationFormDetected: true,
          captchaDetected: false,
          botChallengeDetected: false,
          unsupportedRequiredFieldDetected: false
        },
        registrationMap: {
          mode: "registration",
          registrationUrl: "https://login-hop.example/register",
          fields: {
            email: { selector: "#email", source: "detected" },
            password: { selector: "#password", source: "detected" }
          },
          submit: { selector: "#register-submit", source: "detected", waitAfterSubmit: "settle" },
          blockers: []
        }
      },
      {
        proxy: null,
        session: {
          email: "missing@example.com",
          password: "SitePass123!",
          username: "missing_user",
          reusedExistingCredential: true,
          recovery: {
            previousAttemptAt: "2026-07-28T16:48:44.523Z",
            previousSubmitAttempted: true
          }
        }
      },
      {
        createPage: async () => ({ page, close: async () => undefined }),
        existingAccountRecoveryEnabled: true,
        successMarkers: ["text=/account created/i"],
        errorArtifactsEnabled: false,
        timeoutMs: 5_000,
        navigationTimeoutMs: 5_000,
        successTimeoutMs: 2_000,
        typingDelayMs: 0
      }
    );

    expect(result).toMatchObject({
      success: true,
      submitAttempted: true,
      accountRecovery: {
        attempted: true,
        outcome: "account_absent",
        freshRegistrationAllowed: true,
        passwordResetAttempted: true
      }
    });
    await page.close();
    await recoveryContext.close();
  }, 20_000);

  it("allows one fresh registration only after the site explicitly reports that the account is absent", async () => {
    const recoveryContext = await browser.newContext();
    await recoveryContext.route("https://absent.example/**", async (route) => {
      const path = new URL(route.request().url()).pathname;
      if (path === "/login") {
        await route.fulfill({
          contentType: "text/html",
          body: `
            <form id="login">
              <h1>Sign in</h1>
              <input id="login-email" type="email" name="email" required>
              <input id="login-password" type="password" name="password" required>
              <button id="login-submit" type="submit">Sign in</button>
              <p id="login-error" role="alert"></p>
            </form>
            <script>
              document.querySelector("#login").addEventListener("submit", (event) => {
                event.preventDefault();
                document.querySelector("#login-error").textContent = "No account found for this email";
              });
            </script>
          `
        });
        return;
      }
      if (path === "/welcome") {
        await route.fulfill({
          contentType: "text/html",
          body: "<main><h1>Account created</h1><a href='/logout'>Logout</a></main>"
        });
        return;
      }
      await route.fulfill({
        contentType: "text/html",
        body: `
          <form id="register">
            <h1>Create account</h1>
            <input id="email" type="email" name="email" required>
            <input id="password" type="password" name="password" required>
            <button id="register-submit" type="submit">Create account</button>
          </form>
          <a href="/login">Sign in</a>
          <script>
            document.querySelector("#register").addEventListener("submit", (event) => {
              event.preventDefault();
              location.href = "/welcome";
            });
          </script>
        `
      });
    });
    const page = await recoveryContext.newPage();

    const result = await runSprint500ReadyNoCaptchaRegistration(
      {
        domain: "absent.example",
        admissionStatus: "ready_no_captcha",
        capabilities: {
          registrationFormDetected: true,
          captchaDetected: false,
          botChallengeDetected: false,
          unsupportedRequiredFieldDetected: false
        },
        registrationMap: {
          mode: "registration",
          registrationUrl: "https://absent.example/register",
          fields: {
            email: { selector: "#email", source: "detected" },
            password: { selector: "#password", source: "detected" }
          },
          submit: { selector: "#register-submit", source: "detected", waitAfterSubmit: "settle" },
          blockers: []
        }
      },
      {
        proxy: null,
        session: {
          email: "missing@example.com",
          password: "SitePass123!",
          reusedExistingCredential: true,
          recovery: {
            previousAttemptAt: "2026-07-28T16:48:44.523Z",
            previousSubmitAttempted: true
          }
        }
      },
      {
        createPage: async () => ({ page, close: async () => undefined }),
        existingAccountRecoveryEnabled: true,
        successMarkers: ["text=/account created/i"],
        errorArtifactsEnabled: false,
        timeoutMs: 5_000,
        navigationTimeoutMs: 5_000,
        successTimeoutMs: 2_000,
        typingDelayMs: 0
      }
    );

    expect(result).toMatchObject({
      success: true,
      successSignal: "success_marker",
      submitAttempted: true,
      accountRecovery: {
        attempted: true,
        outcome: "account_absent",
        freshRegistrationAllowed: true
      }
    });
    await page.close();
    await recoveryContext.close();
  }, 20_000);

  it("does not treat static account-absent help text as permission for a duplicate registration", async () => {
    const recoveryContext = await browser.newContext();
    let registrationSubmits = 0;
    await recoveryContext.route("https://static-copy.example/**", async (route) => {
      const path = new URL(route.request().url()).pathname;
      if (path === "/registration-submit-observed") {
        registrationSubmits += 1;
        await route.fulfill({ status: 204, body: "" });
        return;
      }
      if (path === "/login") {
        await route.fulfill({
          contentType: "text/html",
          body: `
            <form id="login">
              <h1>Sign in</h1>
              <p class="notice">If your email is not registered, create an account.</p>
              <input id="login-email" type="email" name="email" required>
              <input id="login-password" type="password" name="password" required>
              <button id="login-submit" type="submit">Sign in</button>
              <p id="login-error" role="alert"></p>
            </form>
            <script>
              document.querySelector("#login").addEventListener("submit", (event) => {
                event.preventDefault();
                document.querySelector("#login-error").textContent = "Invalid credentials";
              });
            </script>
          `
        });
        return;
      }
      await route.fulfill({
        contentType: "text/html",
        body: `
          <form id="register">
            <h1>Create account</h1>
            <input id="email" type="email" name="email" required>
            <input id="password" type="password" name="password" required>
            <button id="register-submit" type="submit">Create account</button>
          </form>
          <a href="/login">Sign in</a>
          <script>
            document.querySelector("#register").addEventListener("submit", (event) => {
              event.preventDefault();
              fetch("/registration-submit-observed", { method: "POST" });
            });
          </script>
        `
      });
    });
    const page = await recoveryContext.newPage();

    const result = await runSprint500ReadyNoCaptchaRegistration(
      {
        domain: "static-copy.example",
        admissionStatus: "ready_no_captcha",
        capabilities: {
          registrationFormDetected: true,
          captchaDetected: false,
          botChallengeDetected: false,
          unsupportedRequiredFieldDetected: false
        },
        registrationMap: {
          mode: "registration",
          registrationUrl: "https://static-copy.example/register",
          fields: {
            email: { selector: "#email", source: "detected" },
            password: { selector: "#password", source: "detected" }
          },
          submit: { selector: "#register-submit", source: "detected", waitAfterSubmit: "settle" },
          blockers: []
        }
      },
      {
        proxy: null,
        session: {
          email: "unknown@example.com",
          password: "SitePass123!",
          reusedExistingCredential: true,
          recovery: {
            previousAttemptAt: "2026-07-28T16:48:44.523Z",
            previousSubmitAttempted: true
          }
        }
      },
      {
        createPage: async () => ({ page, close: async () => undefined }),
        existingAccountRecoveryEnabled: true,
        errorArtifactsEnabled: false,
        timeoutMs: 3_000,
        navigationTimeoutMs: 3_000,
        successTimeoutMs: 1_000,
        typingDelayMs: 0
      }
    );

    expect(result.success).toBe(false);
    expect(result.error).toContain("existing_account_recovery_inconclusive");
    expect(result.submitAttempted).toBe(false);
    expect(registrationSubmits).toBe(0);
    await page.close();
    await recoveryContext.close();
  }, 20_000);

  it("uses a fresh asynchronous registration-field availability result as safe account-absence evidence", async () => {
    const recoveryContext = await browser.newContext();
    let registrationSubmits = 0;
    await recoveryContext.route("https://availability.example/**", async (route) => {
      const url = new URL(route.request().url());
      if (url.pathname === "/login") {
        await route.fulfill({
          contentType: "text/html",
          body: `
            <form id="login">
              <input id="login-email" type="email" name="email" required>
              <input id="login-password" type="password" name="password" required>
              <button id="login-submit" type="submit">Sign in</button>
              <p id="login-error" role="alert"></p>
            </form>
            <script>
              document.querySelector("#login").addEventListener("submit", (event) => {
                event.preventDefault();
                document.querySelector("#login-error").textContent = "Invalid credentials";
              });
            </script>
          `
        });
        return;
      }
      if (url.pathname === "/welcome") {
        await route.fulfill({
          contentType: "text/html",
          body: "<main><h1>Account created</h1><a href='/logout'>Logout</a></main>"
        });
        return;
      }
      if (url.pathname !== "/" && url.pathname !== "/register") {
        await route.fulfill({ status: 404, contentType: "text/html", body: "<h1>Not found</h1>" });
        return;
      }
      await route.fulfill({
        contentType: "text/html",
        body: `
          <form id="register">
            <h1>Create account</h1>
            <input id="email" type="email" name="email" required>
            <p id="email-availability" role="status"></p>
            <input id="password" type="password" name="password" required>
            <button id="register-submit" type="submit">Create account</button>
          </form>
          <a href="/login">Sign in</a>
          <script>
            document.querySelector("#email").addEventListener("change", () => {
              document.querySelector("#email-availability").textContent = "Email is available";
            });
            document.querySelector("#register").addEventListener("submit", (event) => {
              event.preventDefault();
              fetch("/registration-submit-observed", { method: "POST" });
              location.href = "/welcome";
            });
          </script>
        `
      });
    });
    await recoveryContext.route("https://availability.example/registration-submit-observed", async (route) => {
      registrationSubmits += 1;
      await route.fulfill({ status: 204, body: "" });
    });
    const page = await recoveryContext.newPage();

    const result = await runSprint500ReadyNoCaptchaRegistration(
      {
        domain: "availability.example",
        admissionStatus: "ready_no_captcha",
        capabilities: {
          registrationFormDetected: true,
          captchaDetected: false,
          botChallengeDetected: false,
          unsupportedRequiredFieldDetected: false
        },
        registrationMap: {
          mode: "registration",
          registrationUrl: "https://availability.example/register",
          fields: {
            email: { selector: "#email", source: "detected" },
            password: { selector: "#password", source: "detected" }
          },
          submit: { selector: "#register-submit", source: "detected", waitAfterSubmit: "settle" },
          blockers: []
        }
      },
      {
        proxy: null,
        session: {
          email: "available@example.com",
          password: "SitePass123!",
          reusedExistingCredential: true,
          recovery: {
            previousAttemptAt: "2026-07-28T16:48:44.523Z",
            previousSubmitAttempted: true
          }
        }
      },
      {
        createPage: async () => ({ page, close: async () => undefined }),
        existingAccountRecoveryEnabled: true,
        successMarkers: ["text=/account created/i"],
        errorArtifactsEnabled: false,
        timeoutMs: 3_000,
        navigationTimeoutMs: 3_000,
        successTimeoutMs: 1_000,
        typingDelayMs: 0
      }
    );

    expect(result).toMatchObject({
      success: true,
      submitAttempted: true,
      accountRecovery: {
        outcome: "account_absent",
        freshRegistrationAllowed: true,
        accountAbsentEvidence: "registration_identity_account_absent:en"
      }
    });
    expect(result.accountRecovery?.evidenceTrace).toEqual(expect.arrayContaining([
      expect.stringContaining("registration_identity_probe:account_absent")
    ]));
    expect(registrationSubmits).toBe(1);
    await page.close();
    await recoveryContext.close();
  }, 30_000);

  it("rediscovers a password-reset submit control replaced by a reactive form update", async () => {
    const recoveryContext = await browser.newContext();
    await recoveryContext.route("https://dynamic-reset.example/**", async (route) => {
      const url = new URL(route.request().url());
      if (url.pathname === "/login") {
        await route.fulfill({
          contentType: "text/html",
          body: `
            <form id="login">
              <input id="login-email" type="email" name="email" required>
              <input id="login-password" type="password" name="password" required>
              <button id="login-submit" type="submit">Sign in</button>
              <p id="login-error" role="alert"></p>
            </form>
            <a href="/forgot-password">Forgot password?</a>
            <script>
              document.querySelector("#login").addEventListener("submit", (event) => {
                event.preventDefault();
                document.querySelector("#login-error").textContent = "Invalid credentials";
              });
            </script>
          `
        });
        return;
      }
      if (url.pathname === "/forgot-password") {
        await route.fulfill({
          contentType: "text/html",
          body: `
            <form id="reset">
              <h1>Reset password</h1>
              <input id="reset-email" type="email" name="email" required>
              <span id="submit-slot"><button id="reset-submit-old" type="submit">Send reset instructions</button></span>
              <p id="reset-result" role="alert"></p>
            </form>
            <script>
              let replaced = false;
              document.querySelector("#reset-email").addEventListener("input", () => {
                if (replaced) return;
                replaced = true;
                document.querySelector("#submit-slot").innerHTML =
                  '<button id="reset-submit-new" type="submit">Send reset instructions</button>';
              });
              document.querySelector("#reset").addEventListener("submit", (event) => {
                event.preventDefault();
                document.querySelector("#reset-result").textContent = "No account was found for this email.";
              });
            </script>
          `
        });
        return;
      }
      if (url.pathname === "/welcome") {
        await route.fulfill({
          contentType: "text/html",
          body: "<main><h1>Account created</h1><a href='/logout'>Logout</a></main>"
        });
        return;
      }
      await route.fulfill({
        contentType: "text/html",
        body: `
          <form id="register">
            <input id="email" type="email" name="email" required>
            <input id="password" type="password" name="password" required>
            <button id="register-submit" type="submit">Create account</button>
          </form>
          <a href="/login">Sign in</a>
          <script>
            document.querySelector("#register").addEventListener("submit", (event) => {
              event.preventDefault();
              location.href = "/welcome";
            });
          </script>
        `
      });
    });
    const page = await recoveryContext.newPage();

    const result = await runSprint500ReadyNoCaptchaRegistration(
      {
        domain: "dynamic-reset.example",
        admissionStatus: "ready_no_captcha",
        capabilities: {
          registrationFormDetected: true,
          captchaDetected: false,
          botChallengeDetected: false,
          unsupportedRequiredFieldDetected: false
        },
        registrationMap: {
          mode: "registration",
          registrationUrl: "https://dynamic-reset.example/register",
          fields: {
            email: { selector: "#email", source: "detected" },
            password: { selector: "#password", source: "detected" }
          },
          submit: { selector: "#register-submit", source: "detected", waitAfterSubmit: "settle" },
          blockers: []
        }
      },
      {
        proxy: null,
        session: {
          email: "missing@example.com",
          password: "SitePass123!",
          reusedExistingCredential: true,
          recovery: {
            previousAttemptAt: "2026-07-28T16:48:44.523Z",
            previousSubmitAttempted: true
          }
        }
      },
      {
        createPage: async () => ({ page, close: async () => undefined }),
        existingAccountRecoveryEnabled: true,
        successMarkers: ["text=/account created/i"],
        errorArtifactsEnabled: false,
        timeoutMs: 3_000,
        navigationTimeoutMs: 3_000,
        successTimeoutMs: 1_000,
        typingDelayMs: 0
      }
    );

    expect(result).toMatchObject({
      success: true,
      accountRecovery: {
        outcome: "account_absent",
        passwordResetAttempted: true
      }
    });
    expect(result.warnings).toEqual(expect.arrayContaining([
      expect.stringContaining("Password-reset controls were rediscovered")
    ]));
    await page.close();
    await recoveryContext.close();
  }, 30_000);
});
