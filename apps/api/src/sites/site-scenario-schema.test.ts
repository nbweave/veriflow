import { describe, expect, it } from "vitest";
import { isSafeAuthenticatedMappingScenarioSchema, isSafeScenarioSchema, validateScenarioSchema } from "./site-scenario-schema";

describe("site scenario schema validation", () => {
  it("accepts typed semantic locators while keeping CSS selector strings compatible", () => {
    expect(validateScenarioSchema({
      kind: "playwright_steps",
      steps: [
        { action: "fill", selector: { kind: "label", value: "E-mail", exact: true }, value: "{{email}}" },
        { action: "fill", selector: { kind: "placeholder", value: "Password" }, value: "{{sitePassword}}" },
        { action: "check", selector: { kind: "role", role: "checkbox", name: "Terms" }, checked: true },
        { action: "selectOption", selector: { kind: "testId", value: "country" }, value: "de" },
        { action: "click", selector: { kind: "role", role: "button", name: "Register", exact: true } },
        { action: "waitForSelector", selector: { kind: "text", value: "Profile saved" }, timeoutMs: 5_000 },
        {
          action: "assertTextContains",
          selector: {
            kind: "frame",
            frame: { kind: "css", value: "iframe.editor" },
            target: { kind: "role", role: "document", name: "Editor" }
          },
          value: "{{plainUrl}}"
        },
        { action: "assertAttributeContains", selector: "a.profile-link", attribute: "href", value: "{{targetUrl}}" }
      ]
    })).toEqual([]);
  });

  it("rejects malformed or unsupported semantic locators", () => {
    expect(validateScenarioSchema({
      kind: "playwright_steps",
      steps: [
        { action: "fill", selector: { kind: "role", role: "not-a-role", name: "Email", extra: true }, value: "{{email}}" },
        { action: "click", selector: { kind: "frame", frame: { kind: "css", value: "" }, target: { kind: "unknown" } } },
        { action: "assertPageContains", value: "done" }
      ]
    })).toEqual(expect.arrayContaining([
      "steps[0].selector.extra is unsupported",
      "steps[0].selector.role must be a supported ARIA role",
      "steps[1].selector.frame.value must be a non-empty string",
      "steps[1].selector.target.kind must be css, role, label, placeholder, text, testId or frame"
    ]));
  });

  it("rejects a non-boolean single-attempt click policy", () => {
    expect(validateScenarioSchema({
      kind: "playwright_steps",
      steps: [{ action: "click", selector: "#register", singleAttempt: "yes" }]
    })).toContain("steps[0].singleAttempt must be boolean");
  });

  it("accepts a rich playwright_steps schema", () => {
    const schema = {
      kind: "playwright_steps",
      retryPolicy: {
        retryableErrorTypes: ["timeout"],
        nonRetryableStages: ["playwright_steps:5:*"]
      },
      steps: [
        { action: "goto", url: "{{siteUrl}}" },
        { action: "gotoIfSelectorMissing", selector: "input[type='password']", url: "{{siteUrl}}/sign-up", timeoutMs: 1_000 },
        { action: "fill", selector: "#description", value: "{{description}}" },
        { action: "fillIfEmpty", selector: "input[name='last_name']", value: "Verification", timeoutMs: 1_000 },
        { action: "fillRequiredTextFields", selector: "#register", value: "{{uniqueProfileName}}", maxFields: 5, timeoutMs: 1_000 },
        { action: "setHtml", selector: "[contenteditable=true]", value: "{{linkHtml}}" },
        { action: "click", selector: "#publish" },
        { action: "clickIfVisible", selector: "#continue", timeoutMs: 1_000 },
        { action: "checkIfVisible", selector: "input[type='checkbox']", checked: true, timeoutMs: 1_000 },
        { action: "selectOption", selector: "select[name='expiry']", label: "Never expires" },
        { action: "selectOptionIfVisible", selector: "select[name='gender']", preferredValues: ["male", "m", "1"], timeoutMs: 1_000 },
        { action: "waitForURL", value: "/profile/", timeoutMs: 10_000 },
        { action: "manualReviewIfSelector", selector: ".captcha", message: "CAPTCHA detected", timeoutMs: 500, errorType: "captcha" },
        { action: "registrationCheckpoint", registrationUrl: "{{siteUrl}}/register", timeoutMs: 15_000, allowLoginAfterRegistration: true },
        { action: "verifyFreshAuthenticatedSession", timeoutMs: 30_000 },
        { action: "solveTurnstile", siteKeySelector: ".cf-turnstile", provider: "capmonster", timeoutMs: 120_000 },
        { action: "solveCaptcha", kind: "recaptcha_v2", siteKeySelector: ".g-recaptcha", provider: "capguru", fallbackEnabled: false, timeoutMs: 120_000, optional: true },
        { action: "waitForEmailLink", urlContains: "confirm", subjectContains: "Confirm", timeoutMs: 120_000, saveAs: "emailLink", open: true },
        { action: "fillEmailVerificationCode", selector: "input[name='code']", fromContains: "{{siteDomain}}", timeoutMs: 120_000, lookbackMs: 300_000 },
        { action: "openEmailLinkIfAvailable", urlContains: "{{siteDomain}}", timeoutMs: 30_000, pollIntervalMs: 5_000, saveAs: "emailLink", open: true },
        { action: "completeWoWonderEmailActivation", activationPath: "/user-activation", fromContains: "{{siteDomain}}", timeoutMs: 300_000 },
        {
          action: "followPlacementInstructions",
          titleValue: "{{anchor}}",
          descriptionValue: "{{description}}",
          linkValue: "{{plainUrl}}",
          timeoutMs: 45_000,
          publicUrlExamples: ["https://site.example/read-blog/123"],
          fallbackToProfileDiscovery: true,
          recipe: {
            placementType: "blog",
            submitPaths: ["/guest-post"],
            avoidPaths: ["/contact-us"],
            titleSelectors: ["input[name='title']"],
            descriptionSelectors: ["textarea[name='body']"],
            linkSelectors: ["input[name='url']"],
            submitSelectors: ["button[type='submit']"]
          }
        },
        { action: "discoverAndFillProfilePlacement", descriptionValue: "{{description}}", linkValue: "{{plainUrl}}", timeoutMs: 30_000 },
        { action: "assertPageContains", value: "{{anchor}}" },
        { action: "saveCurrentUrl", saveAs: "placedUrl" },
        { action: "screenshot", name: "after-placement" }
      ],
      success: {
        placedUrl: "{{placedUrl}}"
      }
    };

    expect(validateScenarioSchema(schema)).toEqual([]);
    expect(isSafeScenarioSchema(schema)).toBe(true);
  });

  it.each([
    "cloudflare_challenge",
    "cloudflare_waiting_room",
    "geetest_v3",
    "geetest_v4",
    "datadome",
    "aws_waf",
    "funcaptcha"
  ])("accepts stable runtime-only intent for solveExtendedCaptcha kind %s", (kind) => {
    expect(validateScenarioSchema({
      kind: "playwright_steps",
      requiresCleanPublicVerification: true,
      steps: [{
        action: "solveExtendedCaptcha",
        kind,
        provider: "capmonster",
        fallbackEnabled: false,
        timeoutMs: 120_000,
        pollIntervalMs: 5_000,
        optional: true
      }]
    })).toEqual([]);
  });

  it("keeps advanced kinds off the legacy solveCaptcha action", () => {
    expect(validateScenarioSchema({
      kind: "playwright_steps",
      requiresCleanPublicVerification: true,
      steps: [{ action: "solveCaptcha", kind: "datadome", provider: "capmonster" }]
    })).toContain(
      "steps[0].kind must be turnstile, recaptcha_v2, recaptcha_v2_enterprise, recaptcha_v3 or hcaptcha"
    );
  });

  it("rejects incompatible provider routes including temporarily unavailable Cap.Guru Turnstile", () => {
    expect(validateScenarioSchema({
      kind: "playwright_steps",
      requiresCleanPublicVerification: true,
      steps: [
        { action: "solveTurnstile", provider: "capguru" },
        { action: "solveExtendedCaptcha", kind: "aws_waf", provider: "capguru" },
        { action: "solveCaptcha", kind: "hcaptcha", provider: "capmonster" }
      ]
    })).toEqual(expect.arrayContaining([
      "steps[0].provider capguru does not support turnstile",
      "steps[1].provider capguru does not support aws_waf",
      "steps[2].provider capmonster does not support hcaptcha"
    ]));
  });

  it("rejects persisted live challenge parameters on solveExtendedCaptcha", () => {
    const issues = validateScenarioSchema({
      kind: "playwright_steps",
      requiresCleanPublicVerification: true,
      steps: [{
        action: "solveExtendedCaptcha",
        kind: "cloudflare_challenge",
        provider: "capmonster",
        pageData: "ephemeral-page-data",
        cData: "ephemeral-cdata",
        htmlPageBase64: "ephemeral-html",
        siteKey: "runtime-site-key",
        responseSelector: "textarea[name=response]"
      }]
    });
    expect(issues).toEqual(expect.arrayContaining([
      "steps[0].pageData is runtime-only for cloudflare_challenge and must not be persisted",
      "steps[0].cData is runtime-only for cloudflare_challenge and must not be persisted",
      "steps[0].htmlPageBase64 is runtime-only for cloudflare_challenge and must not be persisted",
      "steps[0].siteKey is runtime-only for cloudflare_challenge and must not be persisted",
      "steps[0].responseSelector is runtime-only for cloudflare_challenge and must not be persisted"
    ]));
  });

  it("validates registration checkpoint fields", () => {
    expect(
      validateScenarioSchema({
        kind: "playwright_steps",
        steps: [
          { action: "registrationCheckpoint", registrationUrl: 123, timeoutMs: 0, allowLoginAfterRegistration: "yes" },
          { action: "assertPageContains", value: "{{plainUrl}}" }
        ]
      })
    ).toEqual([
      "steps[0].registrationUrl must be a non-empty string",
      "steps[0].timeoutMs must be a positive integer",
      "steps[0].allowLoginAfterRegistration must be boolean"
    ]);
  });

  it("validates optional image CAPTCHA steps", () => {
    expect(validateScenarioSchema({
      kind: "playwright_steps",
      steps: [
        { action: "solveImageCaptcha", imageSelector: "#captcha", responseSelector: "#answer", optional: "yes" },
        { action: "assertPageContains", value: "done" }
      ]
    })).toContain("steps[0].optional must be boolean");
  });

  it.each([
    { action: "fillRequiredTextFields", selector: "form", value: "neutral" },
    { action: "clickIfVisible", selector: "button" },
    { action: "check", selector: "#terms", checked: true },
    { action: "checkIfVisible", selector: "#terms", checked: true },
    { action: "selectOption", selector: "select", value: "1" },
    { action: "selectOptionIfVisible", selector: "select", preferredValues: ["1"] },
    { action: "solveTurnstile", siteKey: "key" },
    { action: "solveImageCaptcha", imageSelector: "img", responseSelector: "#answer" },
    { action: "submitDleProfile" },
    { action: "fillEmailVerificationCode", selector: "#code" },
    { action: "completeWoWonderEmailActivation", activationPath: "/activate" }
  ])("rejects $action inside a fresh-login-only resume", (writeStep) => {
    expect(validateScenarioSchema({
      kind: "playwright_steps",
      probeOnly: true,
      registrationAdapter: "discuz_fresh_login_resume_v1",
      steps: [
        { action: "goto", url: "https://forum.example/" },
        writeStep,
        { action: "verifyFreshAuthenticatedSession" },
        { action: "capturePostRegistrationEvidence" }
      ],
      success: { profileUrl: "{{profileUrl}}" }
    })).toContain(`fresh-login resume cannot use ${writeStep.action}`);
  });

  it("accepts an exact OSSN e-mail activation resume without a registration checkpoint", () => {
    expect(validateScenarioSchema({
      kind: "playwright_steps",
      probeOnly: true,
      registrationAdapter: "ossn_email_confirmation_resume_v2",
      steps: [
        {
          action: "waitForEmailLink",
          urlContains: "https://social.example/chat/uservalidate/activate/",
          open: true,
          timeoutMs: 300_000
        },
        { action: "manualReviewIfSelector", selector: ".captcha", message: "challenge", errorType: "captcha" },
        { action: "verifyFreshAuthenticatedSession", startUrl: "https://social.example/chat/home" },
        { action: "capturePostRegistrationEvidence", maxFields: 40 }
      ],
      success: { profileUrl: "{{profileUrl}}" }
    })).toEqual([]);
  });

  it("accepts a mapping-only schema that cannot write a placement", () => {
    expect(
      validateScenarioSchema({
        kind: "playwright_steps",
        mappingOnly: true,
        steps: [
          { action: "goto", url: "https://site.example/account" },
          { action: "authenticateWithAssignedCredentials", timeoutMs: 10_000 },
          { action: "openDleProfileEdit", timeoutMs: 10_000 },
          { action: "capturePostRegistrationEvidence", maxFields: 40 }
        ],
        success: { profileUrl: "{{profileUrl}}" }
      })
    ).toEqual([]);
  });

  it("accepts an authenticated landing-page mapping without inferred navigation", () => {
    expect(
      validateScenarioSchema({
        kind: "playwright_steps",
        mappingOnly: true,
        steps: [
          { action: "goto", url: "https://site.example/account" },
          { action: "authenticateWithAssignedCredentials", timeoutMs: 10_000 },
          { action: "capturePostRegistrationEvidence", maxFields: 40 }
        ],
        success: { profileUrl: "{{profileUrl}}" }
      })
    ).toEqual([]);
  });

  it("requires CareerPortalA owner evidence to be captured after owner navigation", () => {
    expect(validateScenarioSchema({
      kind: "playwright_steps",
      mappingOnly: true,
      steps: [
        { action: "authenticateWithAssignedCredentials" },
        { action: "capturePostRegistrationEvidence" },
        { action: "openCareerPortalAOwnedCompany", timeoutMs: 10_000 }
      ]
    })).toContain("mappingOnly steps must capture authenticated evidence after navigation");
  });

  it("rejects placement actions in a mapping-only schema", () => {
    expect(
      validateScenarioSchema({
        kind: "playwright_steps",
        mappingOnly: true,
        steps: [
          { action: "authenticateWithAssignedCredentials" },
          { action: "openAuthenticatedNavigation", text: "Edit Profile" },
          { action: "fill", selector: "#website", value: "{{targetUrl}}" },
          { action: "capturePostRegistrationEvidence" }
        ]
      })
    ).toContain("mappingOnly steps cannot use fill");
  });

  it.each(["clickIfVisible", "submitDleProfile", "solveCaptcha", "followPlacementInstructions"])(
    "rejects hostile %s actions in a mapping-only schema",
    (action) => {
      const schema = {
        kind: "playwright_steps",
        mappingOnly: true,
        steps: [
          { action: "authenticateWithAssignedCredentials" },
          action === "clickIfVisible"
            ? { action, selector: "#publish" }
            : action === "solveCaptcha"
            ? { action, kind: "recaptcha_v2", siteKey: "key" }
            : { action },
          { action: "capturePostRegistrationEvidence" }
        ]
      };
      expect(validateScenarioSchema(schema)).toContain(`mappingOnly steps cannot use ${action}`);
      expect(isSafeAuthenticatedMappingScenarioSchema(schema)).toBe(false);
    }
  );

  it("reports invalid playwright step fields", () => {
    expect(
      validateScenarioSchema({
        kind: "playwright_steps",
        steps: [
          { action: "goto" },
          { action: "extractAttribute", selector: "#link", attribute: "href", saveAs: "unknown" },
          { action: "waitForTimeout", timeoutMs: 0 },
          { action: "manualReview", errorType: "" },
          { action: "clickIfVisible", timeoutMs: 0 },
          { action: "solveTurnstile", siteKey: 123, provider: "unknown", pollIntervalMs: 0 },
          { action: "solveCaptcha", kind: "unknown", responseSelector: 123, timeoutMs: 0, optional: "yes" },
          { action: "waitForEmailLink", urlContains: "", saveAs: "unknown", open: "yes" },
          { action: "followPlacementInstructions", timeoutMs: 0, publicUrlExamples: [123], fallbackToProfileDiscovery: "yes", recipe: { submitPaths: ["/post", 1] } },
          { action: "unknown_action" }
        ]
      })
    ).toEqual([
      "steps[0].url must be a non-empty string",
      "steps[1].saveAs must be profileUrl or placedUrl",
      "steps[2].timeoutMs must be a positive integer",
      "steps[3].message must be a non-empty string",
      "steps[3].errorType must be a non-empty string",
      "steps[4].selector must be a non-empty string or semantic locator",
      "steps[4].timeoutMs must be a positive integer",
      "steps[5].siteKey must be a string",
      "steps[5].provider must be capmonster, capguru or rucaptcha",
      "steps[5].pollIntervalMs must be a positive integer",
      "steps[6].kind must be turnstile, recaptcha_v2, recaptcha_v2_enterprise, recaptcha_v3 or hcaptcha",
      "steps[6].responseSelector must be a string",
      "steps[6].optional must be boolean",
      "steps[6].timeoutMs must be a positive integer",
      "steps[7].urlContains must be a non-empty string",
      "steps[7].saveAs must be emailLink, profileUrl or placedUrl",
      "steps[7].open must be boolean",
      "steps[8].publicUrlExamples must be an array of strings",
      "steps[8].fallbackToProfileDiscovery must be boolean",
      "steps[8].recipe.submitPaths must be an array of strings",
      "steps[8].timeoutMs must be a positive integer",
      "steps[9].action is unsupported: unknown_action"
    ]);
  });

  it("requires non-empty playwright steps with result verification", () => {
    expect(validateScenarioSchema({ kind: "playwright_steps", steps: [] })).toEqual([
      "steps must contain at least one step",
      "steps must include at least one verification step"
    ]);
    expect(validateScenarioSchema({ kind: "playwright_steps", steps: [{ action: "goto", url: "{{siteUrl}}" }] })).toEqual([
      "steps must include at least one verification step"
    ]);
  });

  it("reports invalid retry policy and success values", () => {
    expect(
      validateScenarioSchema({
        kind: "playwright_steps",
        retryPolicy: { retryableErrorTypes: ["timeout", 123] },
        steps: [{ action: "assertPageContains", value: "{{anchor}}" }],
        success: { placedUrl: 42 }
      })
    ).toEqual(["retryPolicy.retryableErrorTypes must be an array of strings", "success.placedUrl must be a string"]);
  });

  it("accepts a bounded PlacementRecipeV2 as a verification-capable step", () => {
    expect(
      validateScenarioSchema({
        kind: "playwright_steps",
        steps: [
          {
            action: "followPlacementInstructions",
            recipe: {
              version: 2,
              placementType: "profile",
              fingerprint: "wordpress:buddypress",
              source: "ai",
              confidence: 0.81,
              registrationUrls: ["https://site.example/register"],
              publicUrlPattern: "https://site.example/members/{owner}",
              fieldSelectors: { bio: ["textarea[name='description']"], website: ["input[name='url']"] },
              avoidSelectors: ["form[action*='search' i]"]
            }
          }
        ]
      })
    ).toEqual([]);
  });

  it("rejects executable content and unknown PlacementRecipeV2 fields", () => {
    expect(
      validateScenarioSchema({
        kind: "playwright_steps",
        steps: [
          {
            action: "followPlacementInstructions",
            recipe: {
              version: 2,
              placementType: "profile",
              arbitraryJavaScript: "document.cookie",
              fieldSelectors: { website: ["javascript:alert(1)"], password: ["#password"] }
            }
          }
        ]
      })
    ).toEqual([
      "steps[0].recipe.arbitraryJavaScript is unsupported",
      "steps[0].recipe.fieldSelectors.password is unsupported",
      "steps[0].recipe contains executable content"
    ]);
  });

  it("keeps known non-playwright scenario kinds allowed", () => {
    expect(isSafeScenarioSchema({ kind: "demo" })).toBe(true);
    expect(validateScenarioSchema({ kind: "unknown" })).toEqual(["unsupported scenario kind: unknown"]);
  });
});
