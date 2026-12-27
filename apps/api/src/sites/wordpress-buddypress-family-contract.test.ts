import { describe, expect, it } from "vitest";
import { buildRegistrationProbeSchemaFromAnalysis } from "./registration-probe";
import { exactWordpressRegistrationFamilyContract } from "./wordpress-buddypress-family-contract";

function wordpressMap() {
  const registrationUrl = "https://blog.example/wp-login.php?action=register";
  const loginUrl = "https://blog.example/wp-login.php";
  return {
    version: 1,
    registrationUrl,
    fields: {
      username: { selector: "input#user_login[name='user_login']", source: "detected" },
      email: { selector: "input#user_email[name='user_email']", source: "detected" }
    },
    submit: { selector: "input#wp-submit[name='wp-submit'][type='submit']", evidence: ["wordpress exact registration form observed"] },
    extendedRegistration: {
      kind: "wordpress_standard_password_reset_v1",
      registrationUrl,
      loginUrl,
      passwordResetUrlContains: `${loginUrl}?action=rp`,
      formSelector: "form#registerform[name='registerform']",
      usernameSelector: "input#user_login[name='user_login']",
      emailSelector: "input#user_email[name='user_email']",
      submitSelector: "input#wp-submit[name='wp-submit'][type='submit']",
      resetFormSelector: "form#resetpassform",
      resetPasswordSelector: "input#pass1[name='pass1']",
      resetPasswordConfirmationSelector: "input#pass2[name='pass2']",
      resetSubmitSelector: "button#wp-submit[type='submit'], input#wp-submit[type='submit']",
      publicSurfaceContract: "cohort:author_profile"
    }
  };
}

describe("exact WordPress/BuddyPress registration family", () => {
  it("builds the stock WordPress reset-password flow only from its typed read-only form contract", () => {
    const registrationMap = wordpressMap();
    expect(exactWordpressRegistrationFamilyContract(registrationMap)).toMatchObject({
      kind: "wordpress_standard_password_reset_v1",
      publicSurfaceContract: "cohort:author_profile"
    });
    const schema = buildRegistrationProbeSchemaFromAnalysis({ registrationMap });
    expect(schema).toMatchObject({ registrationAdapter: "wordpress_standard_password_reset_v1" });
    expect(schema?.steps).toContainEqual(expect.objectContaining({
      action: "waitForEmailLink", urlContains: "https://blog.example/wp-login.php?action=rp", open: true
    }));
    expect(schema?.steps).toContainEqual(expect.objectContaining({
      action: "fill", selector: "input#pass1[name='pass1']", value: "{{sitePassword}}"
    }));
  });

  it("fails closed for a generic wp-login registration route without the exact contract", () => {
    expect(buildRegistrationProbeSchemaFromAnalysis({
      registrationMap: {
        version: 1,
        registrationUrl: "https://blog.example/wp-login.php?action=register",
        fields: {
          email: { selector: "input[name='user_email']", source: "detected" },
          password: { selector: "input[type='password']", source: "detected" }
        },
        submit: { selector: "input[type='submit']", evidence: ["form id=registerform"] }
      }
    })).toBeNull();
  });

  it("fails closed for an exact WordPress hCaptcha contract without a token provider", () => {
    const registrationMap = wordpressMap() as any;
    registrationMap.blockers = [{ type: "captcha", severity: "manual_review" }];
    registrationMap.hcaptcha = {
      contractVersion: "exact_registration_v1",
      kind: "hcaptcha",
      formSelector: "form#registerform[name='registerform']",
      siteKey: "10000000-ffff-ffff-ffff-000000000001",
      siteKeySelector: "form#registerform[name='registerform'] .h-captcha[data-sitekey]",
      responseSelector: "form#registerform[name='registerform'] textarea[name='h-captcha-response']",
      observedUrl: registrationMap.registrationUrl,
      observedAt: new Date().toISOString(),
      browserProxyMode: "proxyless_required"
    };
    const schema = buildRegistrationProbeSchemaFromAnalysis({
      capabilities: { captchaDetected: true, botChallengeDetected: false },
      learningPreflight: {
        version: 1,
        strategyVersion: 2,
        status: "terminal_blocked",
        reason: "CAPTCHA deferred by deterministic non-CAPTCHA policy",
        signals: ["captcha"],
        checkedAt: new Date().toISOString()
      },
      registrationMap
    });
    expect(schema).toBeNull();
  });

  it("fails closed for exact BuddyPress hCaptcha without a token provider", () => {
    const registrationUrl = "https://community.example/register/";
    const formSelector = "form#signup_form[name='signup_form']";
    const schema = buildRegistrationProbeSchemaFromAnalysis({
      capabilities: { captchaDetected: true, botChallengeDetected: false },
      learningPreflight: {
        version: 1,
        strategyVersion: 2,
        status: "terminal_blocked",
        reason: "CAPTCHA deferred by deterministic non-CAPTCHA policy",
        signals: ["captcha"],
        checkedAt: new Date().toISOString()
      },
      registrationMap: {
        version: 1,
        registrationUrl,
        fields: {
          username: { selector: "input#signup_username[name='signup_username']", source: "detected" },
          email: { selector: "input#signup_email[name='signup_email']", source: "detected" },
          password: { selector: "input#signup_password[name='signup_password']", source: "detected" },
          passwordConfirmation: { selector: "input#signup_password_confirm[name='signup_password_confirm']", source: "detected" }
        },
        submit: { selector: "input#signup_submit[name='signup_submit'][type='submit']" },
        blockers: [{ type: "captcha", severity: "manual_review" }],
        hcaptcha: {
          contractVersion: "exact_registration_v1", kind: "hcaptcha", formSelector,
          siteKey: "10000000-ffff-ffff-ffff-000000000001",
          siteKeySelector: `${formSelector} .h-captcha[data-sitekey]`,
          responseSelector: `${formSelector} textarea[name='h-captcha-response']`,
          observedUrl: registrationUrl, observedAt: new Date().toISOString(), browserProxyMode: "proxyless_required"
        },
        extendedRegistration: {
          kind: "wordpress_buddypress_standard_v1", registrationUrl, loginUrl: "https://community.example/wp-login.php",
          formSelector, usernameSelector: "input#signup_username[name='signup_username']", emailSelector: "input#signup_email[name='signup_email']",
          passwordSelector: "input#signup_password[name='signup_password']", passwordConfirmationSelector: "input#signup_password_confirm[name='signup_password_confirm']",
          submitSelector: "input#signup_submit[name='signup_submit'][type='submit']", publicSurfaceContract: "surface_seed:community_member"
        }
      }
    });

    expect(schema).toBeNull();
  });
});
