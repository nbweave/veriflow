import { describe, expect, it } from "vitest";
import {
  decideSprint500RegistrationFailure,
  planSprint500RegistrationRepair
} from "./sprint500-registration-repair";

describe("Sprint500 registration repair planner", () => {
  it("preserves a current structured decision", () => {
    expect(planSprint500RegistrationRepair({
      registration: {
        status: "failed_timeout",
        failureDecision: {
          failureClass: "transport",
          retryable: true,
          nextAction: "technical_retry",
          submitSafety: "no_submit_observed",
          reason: "transport_timeout"
        }
      }
    })).toEqual({
      failureClass: "transport",
      retryable: true,
      nextAction: "technical_retry",
      submitSafety: "no_submit_observed",
      reason: "transport_timeout",
      source: "stored_decision"
    });
  });

  it.each([
    ["locator.waitFor: Timeout waiting for input[name=email]", "form_contract", "map_refresh"],
    ["All compatible CAPTCHA providers failed: CAPTCHA solve timed out", "provider", "provider_canary"],
    ["runtime_captcha_detected:turnstile: exact sitekey/response contract is unavailable", "form_contract", "map_refresh"],
    ["page.goto: net::ERR_TIMED_OUT", "transport", "technical_retry"],
    ["existing_account_recovery_inconclusive: password_reset_surface_not_found", "uncertain", "recovery_only"],
    ["registration_destination_social_oauth_mismatch:facebook.com", "form_contract", "map_refresh"]
  ])("routes legacy error %s", (error, failureClass, nextAction) => {
    expect(planSprint500RegistrationRepair({
      registration: {
        status: "failed_other",
        error,
        submitAttempted: false
      }
    })).toMatchObject({ failureClass, nextAction, source: "legacy_inference" });
  });

  it("never turns a prior submit into a fresh retry", () => {
    expect(planSprint500RegistrationRepair({
      registration: {
        status: "failed_timeout",
        error: "locator timeout",
        submitAttempted: true
      }
    })).toMatchObject({
      nextAction: "recovery_only",
      submitSafety: "submitted_unverified"
    });
  });

  it("routes isolated resource failures without overwriting the site result", () => {
    expect(planSprint500RegistrationRepair({
      resourceFailure: {
        reason: "password_provision_failed"
      }
    })).toMatchObject({
      failureClass: "resource",
      nextAction: "technical_retry",
      source: "resource_failure"
    });
  });

  it("temporarily prioritizes a newer resource failure over an older site failure", () => {
    expect(planSprint500RegistrationRepair({
      registration: {
        status: "failed_validation",
        error: "registration_form_not_found",
        completedAt: "2026-07-29T10:00:00.000Z"
      },
      resourceFailure: {
        observedAt: "2026-07-29T11:00:00.000Z",
        reason: "password_provision_failed",
        failureDecision: {
          failureClass: "resource",
          retryable: true,
          nextAction: "technical_retry",
          submitSafety: "no_submit_observed",
          reason: "password_provision_failed"
        }
      }
    })).toMatchObject({
      failureClass: "resource",
      nextAction: "technical_retry",
      source: "resource_failure"
    });
  });

  it.each([
    [
      {
        error: "activation_poll_timeout:imap_network_timeout",
        emailActivation: { reason: "imap_network_timeout" }
      },
      [],
      "transport",
      "technical_retry"
    ],
    [
      {
        error: "runtime_captcha_detected:recaptcha_v2: exact sitekey/response contract is unavailable"
      },
      [],
      "form_contract",
      "map_refresh"
    ],
    [
      { error: "All compatible CAPTCHA providers failed" },
      [{
        status: "failed",
        classification: "rate_limited",
        retryable: true
      }],
      "provider",
      "provider_canary"
    ],
    [
      { error: "registration_destination_social_oauth_mismatch:facebook.com" },
      [],
      "form_contract",
      "map_refresh"
    ]
  ])(
    "uses the shared decision model for new failure %#",
    (result, captchaAttempts, failureClass, nextAction) => {
      expect(decideSprint500RegistrationFailure({
        result: { success: false, submitAttempted: false, ...result },
        captchaAttempts
      })).toMatchObject({ failureClass, nextAction });
    }
  );

  it("never classifies a newly observed submit as a fresh retry", () => {
    expect(decideSprint500RegistrationFailure({
      result: {
        success: false,
        error: "navigation timeout after click",
        submitAttempted: true
      }
    })).toMatchObject({
      nextAction: "recovery_only",
      submitSafety: "submitted_unverified"
    });
  });

  it("keeps account recovery ahead of a concurrent mailbox timeout", () => {
    expect(decideSprint500RegistrationFailure({
      result: {
        success: false,
        submitAttempted: false,
        error: "existing_account_recovery_inconclusive: password_reset_form_not_found",
        emailActivation: { reason: "imap_network_timeout" },
        accountRecovery: { reason: "password_reset_form_not_found" }
      }
    })).toMatchObject({
      nextAction: "recovery_only",
      submitSafety: "submitted_unverified"
    });
  });

  it("repairs a stale unclassified decision when stronger recovery evidence exists", () => {
    expect(planSprint500RegistrationRepair({
      registration: {
        status: "failed_other",
        error: "existing_account_recovery_inconclusive: password_reset_form_not_found",
        accountRecovery: { reason: "password_reset_form_not_found" },
        failureDecision: {
          failureClass: "uncertain",
          retryable: false,
          nextAction: "manual_review",
          submitSafety: "no_submit_observed",
          reason: "unclassified_registration_failure"
        }
      }
    })).toMatchObject({
      nextAction: "recovery_only",
      retryable: true,
      source: "legacy_inference"
    });
  });
});
