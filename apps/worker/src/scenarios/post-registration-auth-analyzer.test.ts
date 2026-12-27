import { describe, expect, it } from "vitest";
import { analyzePostRegistrationAuth } from "./post-registration-auth-analyzer";

describe("post-registration auth analyzer", () => {
  const base = {
    registrationUrl: "https://site.example/register",
    currentUrl: "https://site.example/dashboard",
    siteDomain: "site.example"
  };

  it("confirms an authenticated session when registration redirects to account navigation and no login form exists", () => {
    const outcome = analyzePostRegistrationAuth({
      ...base,
      snapshot: {
        accountNavigation: ["My account /account", "Settings /settings/profile"],
        successMessages: ["Registration complete"]
      },
      cookieNames: ["csrf", "sessionid"]
    });

    expect(outcome).toMatchObject({
      outcome: "authenticated_session_confirmed",
      confidence: "medium",
      loginFormPresent: false,
      signals: expect.arrayContaining(["account_navigation", "authenticated_only_url", "session_cookie_names"]),
      sessionCookieNames: ["sessionid"]
    });
  });

  it("confirms auth when a stale registration form remains but logout evidence is visible", () => {
    const outcome = analyzePostRegistrationAuth({
      ...base,
      currentUrl: "https://site.example/register",
      snapshot: {
        registrationForm: "/register#signup.form",
        authenticatedSignal: "sign out /logout",
        accountNavigation: ["sign out /logout"]
      },
      cookieNames: ["PHPSESSID"]
    });

    expect(outcome).toMatchObject({
      outcome: "authenticated_session_confirmed",
      confidence: "high",
      registrationFormPresent: true,
      signals: expect.arrayContaining(["logout_or_signout_marker", "stale_registration_form_present"])
    });
  });

  it("confirms a stale registration form when profile access and session cookies exist", () => {
    const outcome = analyzePostRegistrationAuth({
      ...base,
      currentUrl: "https://site.example/profile",
      snapshot: {
        registrationForm: "/register#signup.form"
      },
      cookieNames: ["sessionid"]
    });

    expect(outcome).toMatchObject({
      outcome: "authenticated_session_confirmed",
      confidence: "medium",
      registrationFormPresent: true,
      signals: expect.arrayContaining(["authenticated_only_url", "session_cookie_names", "stale_registration_form_present"])
    });
  });

  it("confirms auth when a login form is still present but account/logout markers are visible", () => {
    const outcome = analyzePostRegistrationAuth({
      ...base,
      currentUrl: "https://site.example/login",
      snapshot: {
        loginForm: "/login#login.form",
        authenticatedSignal: "logout /logout",
        accountNavigation: ["logout /logout", "dashboard /dashboard"]
      },
      cookieNames: ["sessionid"]
    });

    expect(outcome).toMatchObject({
      outcome: "authenticated_session_confirmed",
      loginFormPresent: true,
      signals: expect.arrayContaining(["logout_or_signout_marker"])
    });
  });

  it("returns email verification before login or auth failure", () => {
    const outcome = analyzePostRegistrationAuth({
      ...base,
      currentUrl: "https://site.example/register/complete?token=secret-token",
      snapshot: {
        emailConfirmationRequired: true,
        loginForm: "/login#login.form"
      },
      cookieNames: ["session=secret-value"]
    });

    expect(outcome).toMatchObject({
      outcome: "email_verification_required",
      currentUrl: "https://site.example/register/complete",
      signals: ["email_verification_text"]
    });
    expect(JSON.stringify(outcome)).not.toContain("secret-token");
    expect(JSON.stringify(outcome)).not.toContain("secret-value");
  });

  it("detects an exact usable login form when no authenticated session exists", () => {
    const outcome = analyzePostRegistrationAuth({
      ...base,
      currentUrl: "https://site.example/login",
      snapshot: {
        loginForm: "/login#login.form",
        loginSelectors: ["form#login", "input[name='email']", "input[type='password']", "button[type='submit']"]
      },
      cookieNames: []
    });

    expect(outcome).toMatchObject({
      outcome: "exact_login_available",
      loginFormPresent: true,
      signals: expect.arrayContaining(["exact_login_available"]),
      loginSelectors: expect.arrayContaining(["input[name='email']", "input[type='password']"])
    });
  });

  it("keeps non-exact login form evidence as available but not exact", () => {
    const outcome = analyzePostRegistrationAuth({
      ...base,
      currentUrl: "https://site.example/login",
      snapshot: {
        loginForm: ".login",
        loginSelectors: [".login", ".email", ".password", ".submit"]
      },
      cookieNames: []
    });

    expect(outcome).toMatchObject({
      outcome: "login_form_available",
      loginFormPresent: true,
      signals: expect.arrayContaining(["login_form_available"])
    });
  });

  it("reports login form missing when there is no session evidence", () => {
    const outcome = analyzePostRegistrationAuth({
      ...base,
      currentUrl: "https://site.example/register",
      snapshot: {
        registrationForm: "/register#signup.form"
      },
      cookieNames: []
    });

    expect(outcome).toMatchObject({
      outcome: "login_form_missing",
      confidence: "low",
      registrationFormPresent: true
    });
  });

  it("keeps weak account-page hints ambiguous without markers or session cookies", () => {
    const outcome = analyzePostRegistrationAuth({
      ...base,
      currentUrl: "https://site.example/account",
      snapshot: {},
      cookieNames: []
    });

    expect(outcome).toMatchObject({
      outcome: "session_ambiguous",
      confidence: "low",
      signals: expect.arrayContaining(["authenticated_only_url"])
    });
  });

  it("redacts cookie values and token-like text from evidence", () => {
    const outcome = analyzePostRegistrationAuth({
      ...base,
      snapshot: {
        authenticatedSignal: "logout token=abcdefghijklmnopqrstuvwxyz0123456789abcdef",
        accountNavigation: ["Profile person@example.com /settings"]
      },
      cookieNames: ["sessionid", "auth=abcdefghijklmnopqrstuvwxyz0123456789abcdef"]
    });

    const serialized = JSON.stringify(outcome);
    expect(serialized).not.toContain("person@example.com");
    expect(serialized).not.toContain("abcdefghijklmnopqrstuvwxyz0123456789abcdef");
    expect(outcome.cookieNames).toEqual(["sessionid", "auth"]);
  });
});
