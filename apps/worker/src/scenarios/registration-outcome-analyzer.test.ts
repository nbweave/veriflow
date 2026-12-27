import { describe, expect, it } from "vitest";
import {
  analyzeGenericRegistrationOutcome,
  registrationOutcomeErrorType,
  sanitizeRegistrationDiagnostic
} from "./registration-outcome-analyzer";

describe("generic registration outcome analyzer", () => {
  const base = {
    registrationUrl: "https://site.example/register",
    currentUrl: "https://site.example/register"
  };

  it("classifies account-created success banners even when the registration form remains visible", () => {
    const outcome = analyzeGenericRegistrationOutcome({
      ...base,
      snapshot: {
        registrationForm: "/register#signup.form",
        successMessages: ["Registration successful. Welcome to the site."],
        validationMessages: [],
        invalidFields: []
      }
    });

    expect(outcome).toMatchObject({
      outcome: "account_created",
      confidence: "high",
      signals: expect.arrayContaining(["success_banner", "registration_form_still_present"]),
      registrationFormPresent: true
    });
  });

  it("classifies email verification text before generic success signals", () => {
    const outcome = analyzeGenericRegistrationOutcome({
      ...base,
      currentUrl: "https://site.example/register/complete?token=secret-token",
      snapshot: {
        accountCreatedSignal: "registration successful",
        emailConfirmationRequired: true,
        validationMessages: [],
        invalidFields: []
      }
    });

    expect(outcome).toMatchObject({
      outcome: "email_verification_required",
      currentUrl: "https://site.example/register/complete",
      signals: ["email_verification_text"]
    });
    expect(registrationOutcomeErrorType(outcome.outcome)).toBe("auth");
  });

  it("classifies duplicate account validation separately from generic field errors", () => {
    const outcome = analyzeGenericRegistrationOutcome({
      ...base,
      snapshot: {
        registrationForm: "/register#signup.form",
        validationMessages: ["Email person@example.com is already registered"],
        invalidFields: []
      }
    });

    expect(outcome).toMatchObject({
      outcome: "duplicate_account",
      validationMessages: ["Email [email] is already registered"],
      signals: expect.arrayContaining(["duplicate_account_message", "registration_form_present"])
    });
  });

  it("classifies CAPTCHA failure without exposing response tokens", () => {
    const outcome = analyzeGenericRegistrationOutcome({
      ...base,
      snapshot: {
        registrationForm: "/register#signup.form",
        captchaSelector: ".g-recaptcha",
        validationMessages: ["g-recaptcha-response=03AFcWeA1234567890123456789012345678901234567890"],
        invalidFields: []
      },
      captchaSolvedRecently: true
    });

    expect(outcome).toMatchObject({
      outcome: "captcha_failed",
      captchaSolvedRecently: true,
      captchaSelector: ".g-recaptcha"
    });
    expect(JSON.stringify(outcome)).not.toContain("03AFcWeA");
    expect(registrationOutcomeErrorType(outcome.outcome)).toBe("captcha");
  });

  it("classifies pending moderation as manual review", () => {
    const outcome = analyzeGenericRegistrationOutcome({
      ...base,
      currentUrl: "https://site.example/register/thanks",
      snapshot: {
        successMessages: ["Your account is pending moderator approval."],
        validationMessages: [],
        invalidFields: []
      }
    });

    expect(outcome.outcome).toBe("pending_moderation");
    expect(registrationOutcomeErrorType(outcome.outcome)).toBe("manual_review");
  });

  it("classifies redirects with authenticated-only evidence as redirect success", () => {
    const outcome = analyzeGenericRegistrationOutcome({
      ...base,
      currentUrl: "https://site.example/dashboard?sid=secret",
      snapshot: {
        accountNavigation: ["My profile /users/me", "Settings /settings/profile"],
        validationMessages: [],
        invalidFields: []
      },
      cookieSignals: { totalCookieCount: 3, sessionLikeCookieCount: 1 }
    });

    expect(outcome).toMatchObject({
      outcome: "redirect_success",
      confidence: "high",
      currentUrl: "https://site.example/dashboard",
      sessionCookieCount: 3,
      sessionLikeCookieCount: 1
    });
  });

  it("classifies a visible registration form with field errors", () => {
    const outcome = analyzeGenericRegistrationOutcome({
      ...base,
      snapshot: {
        registrationForm: "/register#signup.form",
        validationMessages: ["Password must be at least 12 characters"],
        invalidFields: [{ name: "password", type: "password", required: true, message: "Too short" }]
      }
    });

    expect(outcome).toMatchObject({
      outcome: "still_on_registration_with_errors",
      signals: expect.arrayContaining(["registration_form_present", "validation_summary", "visible_field_errors"])
    });
  });

  it("classifies validation evidence even when the original form is gone", () => {
    const outcome = analyzeGenericRegistrationOutcome({
      ...base,
      currentUrl: "https://site.example/register/submit",
      snapshot: {
        authenticationFailureSignal: "invalid credentials",
        validationMessages: [],
        invalidFields: []
      }
    });

    expect(outcome.outcome).toBe("validation_error");
  });

  it("classifies server response errors as validation evidence", () => {
    const outcome = analyzeGenericRegistrationOutcome({
      ...base,
      currentUrl: "https://site.example/register/submit",
      snapshot: {
        serverErrorSignal: "internal server error",
        validationMessages: [],
        invalidFields: []
      }
    });

    expect(outcome).toMatchObject({
      outcome: "validation_error",
      serverErrorSignal: "internal server error",
      signals: ["server_response_error"]
    });
  });

  it("classifies a form with no confirming or rejecting evidence as ambiguous", () => {
    const outcome = analyzeGenericRegistrationOutcome({
      ...base,
      snapshot: {
        registrationForm: "/register#signup.form",
        validationMessages: [],
        invalidFields: []
      }
    });

    expect(outcome).toMatchObject({
      outcome: "ambiguous",
      confidence: "low",
      signals: ["registration_form_present"]
    });
  });

  it("redacts emails, keys, passwords and long provider tokens from diagnostics", () => {
    expect(
      sanitizeRegistrationDiagnostic(
        "email=user@example.com password=s3cr3t CAPMONSTER_API_KEY=abc token=012345678901234567890123456789012345678901"
      )
    ).toBe("email=[redacted] password=[redacted] CAPMONSTER_API_KEY=[redacted] token=[redacted]");
  });
});
