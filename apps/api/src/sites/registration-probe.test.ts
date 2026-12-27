import { describe, expect, it } from "vitest";
import { buildRegistrationProbeSchema, buildRegistrationProbeSchemaFromAnalysis } from "./registration-probe";
import { validateScenarioSchema } from "./site-scenario-schema";

function exactDiscuzAnalysis(registrationProbe?: Record<string, unknown>) {
  return {
    ...(registrationProbe ? { registrationProbe } : {}),
    registrationMap: {
      version: 1,
      registrationUrl: "https://forum-discuz.example/member.php?mod=register",
      fields: {
        email: { selector: "input[name='KSsAf1']", source: "detected" },
        password: { selector: "input[name='I5Kuo5']", source: "detected" },
        passwordConfirmation: { selector: "input[name='GzScTc']", source: "detected" }
      },
      submit: {
        selector: "button[name='regsubmit']",
        evidence: ["form id=registerform", "form name=register", "form action=member.php?mod=register"]
      },
      requiredCheckboxes: [{ selector: "input[name='agreebbrule']" }],
      discoveredEntryLinks: [
        { url: "https://forum-discuz.example/home.php?mod=space&uid=500300", evidence: "linkbuilding_workbook_public_example" }
      ]
    }
  };
}

function exactOssnAnalysis(registrationProbe?: Record<string, unknown>) {
  return {
    ...(registrationProbe ? { registrationProbe } : {}),
    registrationMap: {
      version: 1,
      mode: "registration",
      registrationUrl: "https://social.example/chat/",
      fields: {
        email: { selector: "input[name='email']", source: "detected" },
        password: { selector: "input[name='password']", source: "detected" },
        username: { selector: "input[name='firstname']", source: "detected" }
      },
      submit: {
        selector: "#ossn-submit-button",
        evidence: [
          "form id=ossn-home-signup",
          "form action=https://social.example/chat/action/user/register"
        ]
      },
      extendedRegistration: {
        kind: "ossn_standard_v1",
        registrationActionUrl: "https://social.example/chat/action/user/register",
        formSelector: "form#ossn-home-signup",
        firstNameSelector: "input[name='firstname']",
        lastNameSelector: "input[name='lastname']",
        emailSelector: "input[name='email']",
        emailConfirmationSelector: "input[name='email_re']",
        usernameSelector: "input[name='username']",
        passwordSelector: "input[name='password']",
        birthdateSelector: "input[name='birthdate']",
        genderSelector: "input[name='gender']",
        gdprTermsSelector: "input[name='gdpr_agree']",
        submitSelector: "#ossn-submit-button"
      }
    }
  };
}

function exactHcaptchaEvidence(registrationUrl: string, formSelector: string) {
  return {
    capabilities: {
      captchaDetected: true,
      botChallengeDetected: false
    },
    learningPreflight: {
      version: 1,
      strategyVersion: 2,
      status: "terminal_blocked",
      reason: "CAPTCHA deferred by deterministic non-CAPTCHA policy",
      signals: ["captcha"],
      checkedAt: new Date().toISOString()
    },
    hcaptcha: {
      kind: "hcaptcha",
      contractVersion: "exact_registration_v1",
      browserProxyMode: "proxyless_required",
      observedUrl: registrationUrl,
      observedAt: new Date().toISOString(),
      formSelector,
      siteKey: "10000000-ffff-ffff-ffff-000000000001",
      siteKeySelector: `${formSelector} .h-captcha[data-sitekey]`,
      responseSelector: `${formSelector} textarea[name='h-captcha-response']`
    }
  };
}

function exactGenericHcaptchaAnalysis(overrides: Record<string, unknown> = {}) {
  const registrationUrl = "https://captcha.example/register";
  const formSelector = "form#register";
  const evidence = exactHcaptchaEvidence(registrationUrl, formSelector);
  return {
    ...evidence,
    ...overrides,
    registrationMap: {
      version: 1,
      mode: "registration",
      registrationUrl,
      fields: {
        email: { selector: "input[name='email']", source: "detected" },
        password: { selector: "input[name='password']", source: "detected" },
        username: { selector: "input[name='username']", source: "detected" }
      },
      submit: { selector: "#register-submit", evidence: ["form id=register"] },
      blockers: [{ type: "captcha", severity: "manual_review", message: "hCaptcha widget observed" }],
      hcaptcha: evidence.hcaptcha
    }
  };
}

function exactOssnHcaptchaAnalysis(registrationProbe?: Record<string, unknown>) {
  const base = exactOssnAnalysis(registrationProbe) as { registrationMap: Record<string, unknown> };
  const registrationUrl = String(base.registrationMap.registrationUrl);
  const evidence = exactHcaptchaEvidence(registrationUrl, "form#ossn-home-signup");
  return {
    ...base,
    ...evidence,
    registrationMap: {
      ...base.registrationMap,
      blockers: [{ type: "captcha", severity: "manual_review", message: "hCaptcha widget observed" }],
      hcaptcha: evidence.hcaptcha
    }
  };
}

function exactMybbAgreementAnalysis(registrationProbe?: Record<string, unknown>) {
  return {
    ...(registrationProbe ? { registrationProbe } : {}),
    registrationMap: {
      version: 1,
      mode: "registration",
      registrationUrl: "https://forum.example/community/member.php?action=register",
      submit: {
        selector: "input[name='agree'][type='submit']",
        evidence: ["form action=member.php", "input action=register", "mybb agreement form observed"]
      },
      extendedRegistration: {
        kind: "mybb_standard_image_captcha_v1",
        registrationUrl: "https://forum.example/community/member.php?action=register",
        agreementActionUrl: "https://forum.example/community/member.php",
        agreementRequired: true,
        registrationFormSelector: "form[action='member.php']:has(input[name='action'][value='do_register'])",
        agreementFormSelector: "form[action='member.php']:has(input[name='action'][value='register'])",
        agreementSubmitSelector: "input[name='agree'][type='submit']",
        usernameSelector: "input[name='username']",
        emailSelector: "input[name='email']",
        emailConfirmationSelector: "input[name='email2']",
        passwordSelector: "input[name='password']",
        passwordConfirmationSelector: "input[name='password2']",
        captchaImageSelector: "img[src*='captcha.php?action=regimage']",
        captchaResponseSelector: "input[name='imagestring']",
        submitSelector: "input[name='regsubmit'][type='submit']"
      }
    }
  };
}

function exactElggAnalysis(
  registrationProbe?: Record<string, unknown>,
  registrationAttempt?: Record<string, unknown>
) {
  return {
    ...(registrationProbe ? { registrationProbe } : {}),
    ...(registrationAttempt ? { registrationAttempt } : {}),
    registrationMap: {
      version: 1,
      mode: "registration",
      registrationUrl: "https://community.example/network/register",
      // Older intake rows retain generated element ids. The strict adapter
      // must use only the typed Elgg contract below, never these ids.
      fields: {
        email: { selector: "#elgg-field-email-42", source: "detected" },
        password: { selector: "#elgg-field-password-42", source: "detected" },
        passwordConfirmation: { selector: "#elgg-field-password2-42", source: "detected" },
        username: { selector: "#elgg-field-username-42", source: "detected" }
      },
      submit: {
        selector: "input[type='submit']",
        evidence: [
          "form action=https://community.example/network/action/register",
          "elgg standard registration form observed"
        ]
      },
      extendedRegistration: {
        kind: "elgg_standard_registration_v1",
        registrationUrl: "https://community.example/network/register",
        registrationActionUrl: "https://community.example/network/action/register",
        formSelector: "form.elgg-form-register",
        csrfTokenSelector: "input[name='__elgg_token']",
        csrfTimestampSelector: "input[name='__elgg_ts']",
        nameSelector: "input[name='name']",
        emailSelector: "input[name='email']",
        usernameSelector: "input[name='username']",
        passwordSelector: "input[name='password']",
        passwordConfirmationSelector: "input[name='password2']",
        submitSelector: "input[type='submit']"
      }
    }
  };
}

function exactDiscourseAnalysis(
  registrationProbe?: Record<string, unknown>,
  registrationAttempt?: Record<string, unknown>
) {
  const registrationUrl = "https://community.example/discuss/signup";
  const signupApiUrl = "https://community.example/discuss/u";
  const profilePreferencesUrl = "https://community.example/discuss/my/preferences/profile";
  const publicProfileExampleUrl = "https://community.example/discuss/u/existing-member/summary";
  return {
    ...(registrationProbe ? { registrationProbe } : {}),
    ...(registrationAttempt ? { registrationAttempt } : {}),
    registrationMap: {
      version: 1,
      mode: "registration",
      registrationUrl,
      fields: {
        email: { selector: "input#new-account-email", source: "detected" },
        username: { selector: "input#new-account-username", source: "detected" },
        password: { selector: "input#new-account-password", source: "detected" }
      },
      submit: {
        selector: "button#create-account",
        evidence: [
          "form id=new-account",
          "discourse standard signup form observed",
          `discourse signup api=${signupApiUrl}`,
          `discourse public profile=${publicProfileExampleUrl}`
        ]
      },
      discoveredEntryLinks: [{
        url: publicProfileExampleUrl,
        evidence: "discourse public profile surface observed"
      }],
      extendedRegistration: {
        kind: "discourse_standard_signup_v1",
        signupApiUrl,
        profilePreferencesUrl,
        publicProfileExampleUrl,
        formSelector: "form#new-account",
        emailSelector: "input#new-account-email",
        usernameSelector: "input#new-account-username",
        passwordSelector: "input#new-account-password",
        submitSelector: "button#create-account"
      }
    }
  };
}

function exactPhpBb3Analysis(registrationProbe?: Record<string, unknown>) {
  return {
    ...(registrationProbe ? { registrationProbe } : {}),
    capabilities: {
      registrationFormDetected: true,
      captchaDetected: false,
      botChallengeDetected: false,
      unsupportedRequiredFieldDetected: false
    },
    registrationMap: {
      version: 1,
      mode: "registration",
      registrationUrl: "https://forum.example/community/ucp.php?mode=register&language=ru&sid=stale-session",
      fields: {
        email: { selector: "input[name='email']", source: "detected" },
        password: { selector: "input[name='new_password']", source: "detected" },
        passwordConfirmation: { selector: "input[name='password_confirm']", source: "detected" },
        username: { selector: "input[name='username']", source: "detected" }
      },
      submit: {
        selector: "input[name='submit']",
        evidence: [
          "form id=register",
          "form action=/community/ucp.php?language=ru&mode=register&sid=dynamic-session"
        ]
      },
      requiredCheckboxes: [],
      blockers: []
    }
  };
}

function exactSmfAnalysis(registrationProbe?: Record<string, unknown>) {
  return {
    ...(registrationProbe ? { registrationProbe } : {}),
    capabilities: {
      registrationFormDetected: true,
      captchaDetected: false,
      botChallengeDetected: false,
      unsupportedRequiredFieldDetected: false
    },
    registrationMap: {
      version: 1,
      mode: "registration",
      registrationUrl: "https://forum.example/boards/index.php?action=signup;PHPSESSID=stale-session",
      fields: {
        email: { selector: "input[name='email']", source: "detected" },
        password: { selector: "input[name='passwrd1']", source: "detected" },
        passwordConfirmation: { selector: "input[name='passwrd2']", source: "detected" },
        username: { selector: "input[name='user']", source: "detected" }
      },
      submit: {
        selector: "input[name='regSubmit']",
        evidence: [
          "form id=registration",
          "form name=registration",
          "form action=/boards/index.php?action=signup2;PHPSESSID=dynamic-session"
        ]
      },
      requiredCheckboxes: [],
      blockers: []
    }
  };
}

function exactPhpBb3HcaptchaAnalysis() {
  const base = exactPhpBb3Analysis() as { capabilities: Record<string, unknown>; registrationMap: Record<string, unknown> };
  const registrationUrl = "https://forum.example/community/ucp.php?mode=register&language=ru";
  const evidence = exactHcaptchaEvidence(registrationUrl, "form#register");
  return {
    ...base,
    capabilities: { ...base.capabilities, ...evidence.capabilities },
    learningPreflight: evidence.learningPreflight,
    registrationMap: {
      ...base.registrationMap,
      blockers: [{ type: "captcha", severity: "manual_review", message: "hCaptcha widget observed" }],
      hcaptcha: evidence.hcaptcha
    }
  };
}

function exactSmfHcaptchaAnalysis() {
  const base = exactSmfAnalysis() as { capabilities: Record<string, unknown>; registrationMap: Record<string, unknown> };
  const registrationUrl = "https://forum.example/boards/index.php?action=signup";
  const formSelector = "form#registration[name='registration']";
  const evidence = exactHcaptchaEvidence(registrationUrl, formSelector);
  return {
    ...base,
    capabilities: { ...base.capabilities, ...evidence.capabilities },
    learningPreflight: evidence.learningPreflight,
    registrationMap: {
      ...base.registrationMap,
      blockers: [{ type: "captcha", severity: "manual_review", message: "hCaptcha widget observed" }],
      hcaptcha: evidence.hcaptcha
    }
  };
}

function exactPhpBb2Analysis(registrationProbe?: Record<string, unknown>) {
  return {
    ...(registrationProbe ? { registrationProbe } : {}),
    registrationMap: {
      version: 1,
      registrationUrl: "https://forum.example/phpBB2/profile.php?mode=register&agreed=true&sid=stale-session",
      fields: {
        email: { selector: "input[name='email']", source: "detected" },
        password: { selector: "input[name='new_password']", source: "detected" },
        passwordConfirmation: { selector: "input[name='password_confirm']", source: "detected" },
        username: { selector: "input[name='username']", source: "detected" },
        link: { selector: "input[name='website']", source: "detected" }
      },
      submit: {
        selector: "input[name='submit']",
        evidence: ["form action=profile.php?sid=dynamic-session"]
      },
      discoveredEntryLinks: [
        { url: "https://forum.example/phpBB2/profile.php?mode=viewprofile&u=42", evidence: "workbook" }
      ]
    }
  };
}

function exactXenForoAnalysis(
  options: { captcha?: boolean; registrationProbe?: Record<string, unknown>; action?: string; unknownCheckbox?: boolean } = {}
) {
  const registrationUrl = "https://forum.example/community/register/";
  const formSelector = "form:has(#js-signUpButton)";
  const hcaptcha = options.captcha ? exactHcaptchaEvidence(registrationUrl, formSelector) : null;
  return {
    ...(options.registrationProbe ? { registrationProbe: options.registrationProbe } : {}),
    ...(hcaptcha ? { ...hcaptcha } : {}),
    capabilities: {
      registrationFormDetected: true,
      captchaDetected: options.captcha === true,
      botChallengeDetected: false,
      unsupportedRequiredFieldDetected: options.captcha === true
    },
    registrationMap: {
      version: 1,
      mode: "registration",
      registrationUrl,
      fields: {
        email: { selector: "input[name='d244799b8c17744446199e62a272a64fd2222cb9']", source: "detected" },
        password: { selector: "input[name='password']", source: "detected" },
        passwordConfirmation: { selector: "input[name='d240636628ce6079b0f9a9d7aa32cab6c92568a5']", source: "detected" },
        username: { selector: "input[name='username']", source: "detected" }
      },
      submit: {
        selector: "#js-signUpButton",
        evidence: [
          `form action=${options.action ?? "/community/register/register"}`,
          "Username Please leave this field blank. Username Required This is the name that will be shown with your messages."
        ]
      },
      blockers: options.captcha ? [
        { type: "captcha", severity: "manual_review", message: "CAPTCHA or bot-check markup was detected." },
        { type: "missing_description", severity: "warning", message: "Description field selector was not detected." },
        { type: "missing_link", severity: "warning", message: "Link field selector was not detected." }
      ] : [],
      requiredCheckboxes: [
        { selector: "input[name='username']", evidence: ["honeypot field"] },
        { selector: "input[name='email_hp']", evidence: ["honeypot field"] },
        { selector: "input[name='accept']", evidence: ["form action=/community/register/register"] },
        ...(options.unknownCheckbox ? [{ selector: "input[name='custom_required']", evidence: ["unknown required checkbox"] }] : [])
      ],
      ...(hcaptcha ? { hcaptcha: hcaptcha.hcaptcha } : {})
    }
  };
}

describe("registration-only probe schema", () => {
  it("builds the one-shot SortableBoard sortable adapter from the preserved workbook route after strict GET-only terms preflight", () => {
    const schema = buildRegistrationProbeSchemaFromAnalysis({
      workbookInstructionEvidence: {
        registrationUrls: ["https://board-fixture-a.example/boardforum/ucp.php?mode=register"]
      },
      capabilities: {
        registrationFormDetected: false,
        captchaDetected: false,
        botChallengeDetected: false,
        unsupportedRequiredFieldDetected: false
      },
      registrationMap: {
        version: 1,
        mode: "registration",
        registrationUrl: "https://board-fixture-a.example/boardforum/",
        discoveredEntryLinks: [{
          url: "https://board-fixture-a.example/boardforum/ucp.php?mode=register",
          evidence: "linkbuilding_workbook_instruction"
        }],
        fields: {},
        blockers: [{ type: "missing_registration_form", severity: "manual_review" }]
      }
    });

    expect(schema).toMatchObject({
      probeOnly: true,
      registrationAdapter: "phpbb3_sortable_board_sortable_captcha_v1"
    });
    const steps = schema?.steps as Array<Record<string, unknown>>;
    expect(steps.map((step) => step.action)).toEqual([
      "goto",
      "acceptSortableBoardRegistrationTerms",
      "waitForSelector",
      "manualReviewIfSelector",
      "solveSortableBoardSortableCaptcha",
      "fill",
      "fill",
      "fill",
      "fill",
      "click",
      "waitForTimeout",
      "waitForEmailLink",
      "registrationCheckpoint",
      "verifyFreshAuthenticatedSession",
      "saveCurrentUrl",
      "capturePostRegistrationEvidence",
      "screenshot"
    ]);
    expect(steps[0]).toEqual({
      action: "goto",
      url: "https://board-fixture-a.example/boardforum/ucp.php?mode=register"
    });
    expect(steps[1]).toEqual({ action: "acceptSortableBoardRegistrationTerms", timeoutMs: 30_000 });
    expect(steps[4]).toEqual({ action: "solveSortableBoardSortableCaptcha" });
    expect(steps[9]).toEqual({
      action: "click",
      selector: "form#register input[name='submit'][type='submit']",
      singleAttempt: true
    });
    expect(steps[11]).toMatchObject({
      action: "waitForEmailLink",
      urlContains: "board-fixture-a.example/boardforum/ucp.php?mode=activate",
      timeoutMs: 600_000,
      open: true
    });
    expect((schema?.retryPolicy as { nonRetryableStages: string[] }).nonRetryableStages).toEqual(
      steps.slice(9).map((_, offset) => `playwright_steps:${10 + offset}:*`)
    );
    expect(validateScenarioSchema(schema)).toEqual([]);
  });

  it("does not build the SortableBoard adapter without one exact preserved workbook route or from an unapproved prior state", () => {
    const base = {
      workbookInstructionEvidence: {
        registrationUrls: ["https://board-fixture-a.example/boardforum/ucp.php?mode=register"]
      },
      registrationMap: {
        mode: "registration",
        registrationUrl: "https://board-fixture-a.example/boardforum/",
        fields: {},
        blockers: [{ type: "missing_registration_form", severity: "manual_review" }]
      }
    };
    expect(buildRegistrationProbeSchemaFromAnalysis({
      ...base,
      workbookInstructionEvidence: { registrationUrls: ["https://other.board-fixture-a.example/boardforum/ucp.php?mode=register"] }
    })).toBeNull();
    expect(buildRegistrationProbeSchemaFromAnalysis({
      ...base,
      workbookInstructionEvidence: {
        registrationUrls: ["https://board-fixture-a.example/boardforum/ucp.php?mode=register&language=ru"]
      }
    })).toBeNull();
    expect(buildRegistrationProbeSchemaFromAnalysis({
      ...base,
      registrationProbe: {
        status: "failed",
        registrationAdapter: "phpbb3_sortable_board_sortable_captcha_v1"
      }
    })).toBeNull();
  });

  it("resumes SortableBoard activation from e-mail without submitting a second account", () => {
    const analysis = {
      workbookInstructionEvidence: {
        registrationUrls: ["https://board-fixture-a.example/boardforum/ucp.php?mode=register"]
      },
      registrationMap: {
        version: 1,
        mode: "registration",
        registrationUrl: "https://board-fixture-a.example/boardforum/ucp.php?mode=register",
        fields: {},
        blockers: [{ type: "missing_registration_form", severity: "manual_review" }]
      },
      registrationProbe: {
        status: "failed",
        registrationAdapter: "phpbb3_sortable_board_sortable_captcha_v1",
        reason: "Magic link not found",
        errorType: "timeout",
        stage: "playwright_steps:12:waitForEmailLink",
        screenshotPath: "/app/artifacts/job/screenshot.png",
        assignedUsername: "sortable_board_resume_user"
      }
    };
    const schema = buildRegistrationProbeSchemaFromAnalysis(analysis);

    expect(schema).toMatchObject({
      probeOnly: true,
      registrationAdapter: "phpbb3_sortable_board_activation_resume_v2"
    });
    const steps = schema?.steps as Array<Record<string, unknown>>;
    expect(steps.map((step) => step.action)).toEqual([
      "waitForEmailLink",
      "registrationCheckpoint",
      "verifyFreshAuthenticatedSession",
      "saveCurrentUrl",
      "capturePostRegistrationEvidence",
      "screenshot"
    ]);
    expect(steps[0]).toMatchObject({
      urlContains: "board-fixture-a.example/boardforum/ucp.php?mode=activate",
      timeoutMs: 600_000,
      open: true
    });
    expect(steps.some((step) => [
      "acceptSortableBoardRegistrationTerms",
      "solveSortableBoardSortableCaptcha",
      "fill",
      "click"
    ].includes(String(step.action)))).toBe(false);
    expect(validateScenarioSchema(schema)).toEqual([]);
    expect(buildRegistrationProbeSchemaFromAnalysis({
      ...analysis,
      registrationProbe: {
        ...analysis.registrationProbe,
        registrationAdapter: "phpbb3_sortable_board_activation_resume_v2"
      }
    })).toMatchObject({ registrationAdapter: "phpbb3_sortable_board_activation_resend_v3" });
  });

  it("resends SortableBoard activation once after the mailbox-only resume timed out", () => {
    const analysis = {
      workbookInstructionEvidence: {
        registrationUrls: ["https://board-fixture-a.example/boardforum/ucp.php?mode=register"]
      },
      registrationMap: {
        version: 1,
        mode: "registration",
        registrationUrl: "https://board-fixture-a.example/boardforum/ucp.php?mode=register",
        fields: {},
        blockers: [{ type: "missing_registration_form", severity: "manual_review" }]
      },
      registrationProbe: {
        status: "failed",
        registrationAdapter: "phpbb3_sortable_board_activation_resume_v2",
        reason: "Magic link not found",
        errorType: "timeout",
        stage: "playwright_steps:1:waitForEmailLink",
        screenshotPath: "/app/artifacts/job/screenshot.png",
        assignedUsername: "sortable_board_resume_user"
      }
    };

    const schema = buildRegistrationProbeSchemaFromAnalysis(analysis);
    expect(schema).toMatchObject({
      probeOnly: true,
      registrationAdapter: "phpbb3_sortable_board_activation_resend_v3"
    });
    const steps = schema?.steps as Array<Record<string, unknown>>;
    expect(steps.map((step) => step.action)).toEqual([
      "goto",
      "waitForSelector",
      "assertAttributeContains",
      "assertAttachedAttributeContains",
      "assertAttachedAttributeContains",
      "manualReviewIfSelector",
      "fill",
      "fill",
      "click",
      "waitForTimeout",
      "manualReviewIfSelector",
      "waitForEmailLink",
      "registrationCheckpoint",
      "verifyFreshAuthenticatedSession",
      "saveCurrentUrl",
      "capturePostRegistrationEvidence",
      "screenshot"
    ]);
    expect(steps[0]).toEqual({
      action: "goto",
      url: "https://board-fixture-a.example/boardforum/ucp.php?mode=resend_act"
    });
    expect(steps[8]).toMatchObject({
      action: "click",
      selector: "form#resend[method='post'] input#submit[name='submit'][type='submit']",
      singleAttempt: true
    });
    expect(steps.filter((step) => step.action === "fill").map((step) => step.value)).toEqual([
      "{{uniqueUsername}}",
      "{{email}}"
    ]);
    expect(JSON.stringify(schema)).not.toContain("acceptSortableBoardRegistrationTerms");
    expect(JSON.stringify(schema)).not.toContain("solveSortableBoardSortableCaptcha");
    expect(validateScenarioSchema(schema)).toEqual([]);
    for (const mutate of [
      (value: Record<string, unknown>) => ((value.steps as Array<Record<string, unknown>>)[0]!.url = "https://attacker.example/ucp.php?mode=resend_act"),
      (value: Record<string, unknown>) => (value.steps as Array<Record<string, unknown>>).splice(8, 0, { action: "fill", selector: "form#register input[name='new_password']", value: "{{sitePassword}}" }),
      (value: Record<string, unknown>) => delete (value.steps as Array<Record<string, unknown>>)[8]!.singleAttempt,
      (value: Record<string, unknown>) => ((value.steps as Array<Record<string, unknown>>)[3]!.action = "assertAttributeContains"),
      (value: Record<string, unknown>) => ((value.steps as Array<Record<string, unknown>>)[12]!.allowRegistrationRepair = true)
    ]) {
      const unsafe = structuredClone(schema) as Record<string, unknown>;
      mutate(unsafe);
      expect(validateScenarioSchema(unsafe)).toContain(
        "SortableBoard activation resend must submit the assigned identity once, open activation e-mail, then prove a fresh authenticated session"
      );
    }
    const hiddenMarkerRetry = buildRegistrationProbeSchemaFromAnalysis({
      ...analysis,
      registrationProbe: {
        ...analysis.registrationProbe,
        registrationAdapter: "phpbb3_sortable_board_activation_resend_v3",
        stage: "playwright_steps:4:waitForSelector",
        automatedRetryCount: 2,
        reason: "locator.waitFor timed out while waiting for locator('form#resend[method=\\'post\\'] input[name=\\'creation_time\\'][type=\\'hidden\\']') to be visible; locator resolved to hidden"
      }
    });
    expect(hiddenMarkerRetry).toMatchObject({ registrationAdapter: "phpbb3_sortable_board_activation_resend_v3" });
    expect((hiddenMarkerRetry?.steps as Array<Record<string, unknown>>).slice(3, 5)).toEqual([
      {
        action: "assertAttachedAttributeContains",
        selector: "form#resend[method='post'] input[name='creation_time'][type='hidden']",
        attribute: "type",
        value: "hidden"
      },
      {
        action: "assertAttachedAttributeContains",
        selector: "form#resend[method='post'] input[name='form_token'][type='hidden']",
        attribute: "type",
        value: "hidden"
      }
    ]);
    expect(buildRegistrationProbeSchemaFromAnalysis({
      ...analysis,
      registrationProbe: {
        ...analysis.registrationProbe,
        registrationAdapter: "phpbb3_sortable_board_activation_resend_v3",
        stage: "playwright_steps:4:waitForSelector",
        automatedRetryCount: 2,
        reason: "unrelated timeout"
      }
    })).toBeNull();
    const repairedReleaseRetry = buildRegistrationProbeSchemaFromAnalysis({
      ...analysis,
      registrationProbe: {
        ...analysis.registrationProbe,
        registrationAdapter: "phpbb3_sortable_board_activation_resend_v3",
        stage: "playwright_steps:4:assertAttributeContains",
        automatedRetryCount: 3,
        reason: "locator.waitFor timed out while waiting for locator('form#resend[method=\\'post\\'] input[name=\\'creation_time\\'][type=\\'hidden\\']') to be visible; locator resolved to hidden"
      }
    });
    expect(repairedReleaseRetry).toMatchObject({ registrationAdapter: "phpbb3_sortable_board_activation_resend_v3" });
    expect(buildRegistrationProbeSchemaFromAnalysis({
      ...analysis,
      registrationProbe: {
        ...analysis.registrationProbe,
        registrationAdapter: "phpbb3_sortable_board_activation_resend_v3",
        stage: "playwright_steps:4:assertAttributeContains",
        automatedRetryCount: 4,
        reason: "locator.waitFor timed out while waiting for locator('form#resend[method=\\'post\\'] input[name=\\'creation_time\\'][type=\\'hidden\\']') to be visible; locator resolved to hidden"
      }
    })).toBeNull();
    expect(buildRegistrationProbeSchemaFromAnalysis({
      ...analysis,
      registrationProbe: {
        ...analysis.registrationProbe,
        registrationAdapter: "phpbb3_sortable_board_activation_resend_v3",
        stage: "playwright_steps:4:assertAttributeContains",
        automatedRetryCount: "3",
        reason: "locator.waitFor timed out while waiting for locator('form#resend[method=\\'post\\'] input[name=\\'creation_time\\'][type=\\'hidden\\']') to be visible; locator resolved to hidden"
      }
    })).toBeNull();
    expect(buildRegistrationProbeSchemaFromAnalysis({
      ...analysis,
      registrationProbe: {
        ...analysis.registrationProbe,
        registrationAdapter: "phpbb3_sortable_board_activation_resend_v3"
      }
    })).toBeNull();
  });

  it("builds an exact path-prefix-aware phpBB3 registration adapter", () => {
    const schema = buildRegistrationProbeSchemaFromAnalysis(exactPhpBb3Analysis());

    expect(schema).toMatchObject({
      probeOnly: true,
      registrationAdapter: "phpbb3_standard_v1",
      steps: expect.arrayContaining([
        { action: "goto", url: "https://forum.example/community/ucp.php?mode=register&language=ru" },
        { action: "fill", selector: "form#register input[name='username']", value: "{{uniqueUsername}}" },
        { action: "fill", selector: "form#register input[name='email']", value: "{{email}}" },
        { action: "click", selector: "form#register input[name='submit'][type='submit']" }
      ])
    });
    const steps = schema?.steps as Array<Record<string, unknown>>;
    const submitIndex = steps.findIndex((step) => step.action === "click");
    expect(schema?.retryPolicy).toMatchObject({
      nonRetryableStages: steps.slice(submitIndex).map((_, offset) => `playwright_steps:${submitIndex + offset + 1}:*`)
    });
    expect(JSON.stringify(schema)).not.toContain("stale-session");
    expect(validateScenarioSchema(schema)).toEqual([]);
  });

  it("builds an exact phpBB3 image-CAPTCHA adapter when intake selected refresh_vc", () => {
    const input = exactPhpBb3Analysis();
    input.capabilities.captchaDetected = true;
    input.registrationMap.submit.selector = "input[name='refresh_vc']";
    input.registrationMap.submit.evidence.push("Visual confirmation confirm_code mode=confirm");

    const schema = buildRegistrationProbeSchemaFromAnalysis(input);

    expect(schema).toMatchObject({
      probeOnly: true,
      registrationAdapter: "phpbb3_image_captcha_v1"
    });
    const steps = schema?.steps as Array<Record<string, unknown>>;
    const unsupportedGuard = steps.find((step) =>
      step.action === "manualReviewIfSelector" &&
      String(step.message).includes("phpBB3 image-CAPTCHA")
    );
    const imageCaptcha = steps.find((step) => step.action === "solveImageCaptcha");
    expect(imageCaptcha).toMatchObject({
      responseSelector: "form#register input[name='confirm_code']",
      optional: false
    });
    expect(String(imageCaptcha?.imageSelector)).toContain("mode=confirm");
    expect(steps).toContainEqual({ action: "click", selector: "form#register input[name='submit'][type='submit']" });
    expect(String(unsupportedGuard?.selector)).not.toContain(".captcha");
    expect(String(unsupportedGuard?.selector)).toContain("iframe[src*='hcaptcha']");
    expect(String(unsupportedGuard?.selector)).toContain("iframe[src*='recaptcha']");
    expect(JSON.stringify(schema)).not.toContain("stale-session");
    expect(validateScenarioSchema(schema)).toEqual([]);
  });

  it("does not promote a generic CAPTCHA mention to the phpBB3 image adapter", () => {
    const input = exactPhpBb3Analysis();
    input.capabilities.captchaDetected = true;
    input.registrationMap.submit.evidence.push("CAPTCHA observed");

    expect(buildRegistrationProbeSchemaFromAnalysis(input)).toBeNull();
  });

  it("builds an exact path-prefix-aware SMF registration adapter", () => {
    const schema = buildRegistrationProbeSchemaFromAnalysis(exactSmfAnalysis());

    expect(schema).toMatchObject({
      probeOnly: true,
      registrationAdapter: "smf_standard_v1",
      steps: expect.arrayContaining([
        { action: "goto", url: "https://forum.example/boards/index.php?action=signup" },
        { action: "fill", selector: "form#registration[name='registration'] input[name='user']", value: "{{uniqueUsername}}" },
        { action: "fill", selector: "form#registration[name='registration'] input[name='passwrd2']", value: "{{sitePassword}}" },
        { action: "click", selector: "form#registration[name='registration'] input[name='regSubmit'][type='submit']" }
      ])
    });
    expect(JSON.stringify(schema)).not.toContain("stale-session");
    expect(validateScenarioSchema(schema)).toEqual([]);
  });

  it.each([
    ["phpBB3", exactPhpBb3HcaptchaAnalysis],
    ["SMF", exactSmfHcaptchaAnalysis]
  ])("fails closed for %s hCaptcha while no token provider is configured", (_label, factory) => {
    const schema = buildRegistrationProbeSchemaFromAnalysis(factory());

    expect(schema).toBeNull();
  });

  it("rejects an untyped phpBB3 or SMF CAPTCHA instead of falling back to a normal adapter", () => {
    const phpBb = exactPhpBb3Analysis();
    phpBb.capabilities.captchaDetected = true;
    (phpBb.registrationMap as Record<string, unknown>).blockers = [{ type: "captcha", severity: "manual_review" }];
    expect(buildRegistrationProbeSchemaFromAnalysis(phpBb)).toBeNull();

    const smf = exactSmfAnalysis();
    smf.capabilities.captchaDetected = true;
    (smf.registrationMap as Record<string, unknown>).blockers = [{ type: "captcha", severity: "manual_review" }];
    expect(buildRegistrationProbeSchemaFromAnalysis(smf)).toBeNull();
  });

  it("fails closed for phpBB3 and SMF near matches, cross-origin actions and unknown required controls", () => {
    const phpBbNearMatch = exactPhpBb3Analysis();
    phpBbNearMatch.registrationMap.fields.passwordConfirmation.selector = "input[name='new_password_confirm']";
    expect(buildRegistrationProbeSchemaFromAnalysis(phpBbNearMatch)).toBeNull();

    const phpBbCrossOrigin = exactPhpBb3Analysis();
    phpBbCrossOrigin.registrationMap.submit.evidence[1] = "form action=https://attacker.example/community/ucp.php?mode=register&language=ru";
    expect(buildRegistrationProbeSchemaFromAnalysis(phpBbCrossOrigin)).toBeNull();

    const smfNearMatch = exactSmfAnalysis();
    smfNearMatch.registrationMap.submit.selector = "button[name='regSubmit']";
    expect(buildRegistrationProbeSchemaFromAnalysis(smfNearMatch)).toBeNull();

    const smfCrossOrigin = exactSmfAnalysis();
    smfCrossOrigin.registrationMap.submit.evidence[2] = "form action=https://attacker.example/boards/index.php?action=signup2";
    expect(buildRegistrationProbeSchemaFromAnalysis(smfCrossOrigin)).toBeNull();

    const unknownRequired = exactSmfAnalysis();
    unknownRequired.capabilities.unsupportedRequiredFieldDetected = true;
    expect(buildRegistrationProbeSchemaFromAnalysis(unknownRequired)).toBeNull();

    const customTerms = exactPhpBb3Analysis();
    (customTerms.registrationMap as Record<string, unknown>).requiredCheckboxes = [
      { selector: "input[name='custom_terms']" }
    ];
    expect(buildRegistrationProbeSchemaFromAnalysis(customTerms)).toBeNull();
  });

  it.each([
    ["phpBB3", exactPhpBb3Analysis],
    ["SMF", exactSmfAnalysis]
  ])("never resubmits an exact %s registration after any prior probe", (_label, factory) => {
    const schema = buildRegistrationProbeSchemaFromAnalysis(factory({
      status: "failed",
      registrationAdapter: "generic_exact_registration_v1",
      stage: "playwright_steps:8:registrationCheckpoint",
      errorType: "network",
      reason: "Connection closed after submit"
    }));

    expect(schema).toBeNull();
  });

  it("allows one exact phpBB3 retry after a consent overlay hid the form before any submit", () => {
    const retry = buildRegistrationProbeSchemaFromAnalysis(exactPhpBb3Analysis({
      status: "failed",
      registrationAdapter: "phpbb3_standard_v1",
      stage: "playwright_steps:2:waitForSelector",
      errorType: "timeout",
      reason: "locator resolved to hidden <form id=\"register\"> form#register",
      screenshotPath: "/artifacts/job/screenshot.png",
      automatedRetryCount: 0
    }));
    expect(retry).toMatchObject({ registrationAdapter: "phpbb3_standard_v1" });

    expect(buildRegistrationProbeSchemaFromAnalysis(exactPhpBb3Analysis({
      status: "failed",
      registrationAdapter: "phpbb3_standard_v1",
      stage: "playwright_steps:2:waitForSelector",
      errorType: "timeout",
      reason: "locator resolved to hidden <form id=\"register\"> form#register",
      screenshotPath: "/artifacts/job/screenshot.png",
      automatedRetryCount: 1
    }))).toBeNull();
  });

  it("builds a strict one-shot XenForo registration adapter with dynamic fields and known honeypots", () => {
    const schema = buildRegistrationProbeSchemaFromAnalysis(exactXenForoAnalysis());
    const steps = schema?.steps as Array<Record<string, unknown>>;
    const submitIndex = steps.findIndex((step) => step.action === "click");

    expect(schema).toMatchObject({
      probeOnly: true,
      registrationAdapter: "xenforo_standard_v1",
      steps: expect.arrayContaining([
        { action: "goto", url: "https://forum.example/community/register/" },
        { action: "waitForSelector", selector: "form:has(#js-signUpButton)", timeoutMs: 30_000 },
        {
          action: "fill",
          selector: "form:has(#js-signUpButton) input[name='username']",
          value: "{{uniqueUsername}}"
        },
        {
          action: "fill",
          selector: "form:has(#js-signUpButton) input[name='d244799b8c17744446199e62a272a64fd2222cb9']",
          value: "{{email}}"
        },
        { action: "fill", selector: "form:has(#js-signUpButton) input[name='password']", value: "{{sitePassword}}" },
        {
          action: "fillIfVisible",
          selector: "form:has(#js-signUpButton) input[name='d240636628ce6079b0f9a9d7aa32cab6c92568a5']",
          value: "{{sitePassword}}",
          timeoutMs: 2_000
        },
        { action: "checkIfVisible", selector: "form:has(#js-signUpButton) input[name='accept']", checked: true, timeoutMs: 2_000 },
        { action: "click", selector: "form:has(#js-signUpButton) #js-signUpButton" },
        {
          action: "verifyFreshAuthenticatedSession",
          startUrl: "https://forum.example/community/account/account-details",
          timeoutMs: 60_000
        }
      ])
    });
    expect(JSON.stringify(schema)).not.toContain("email_hp");
    expect(schema?.retryPolicy).toMatchObject({
      nonRetryableStages: steps.slice(submitIndex).map((_, offset) => `playwright_steps:${submitIndex + offset + 1}:*`)
    });
    expect(validateScenarioSchema(schema)).toEqual([]);
  });

  it("fails closed for XenForo hCaptcha while no token provider is configured", () => {
    const schema = buildRegistrationProbeSchemaFromAnalysis(exactXenForoAnalysis({ captcha: true }));

    expect(schema).toBeNull();
  });

  it("fails closed for XenForo near matches, cross-origin actions and prior probes", () => {
    expect(buildRegistrationProbeSchemaFromAnalysis(exactXenForoAnalysis({
      action: "https://attacker.example/register/register"
    }))).toBeNull();

    expect(buildRegistrationProbeSchemaFromAnalysis(exactXenForoAnalysis({
      unknownCheckbox: true
    }))).toBeNull();

    const missingPassword = exactXenForoAnalysis();
    delete (missingPassword.registrationMap.fields as Record<string, unknown>).password;
    expect(buildRegistrationProbeSchemaFromAnalysis(missingPassword)).toBeNull();

    expect(buildRegistrationProbeSchemaFromAnalysis(exactXenForoAnalysis({
      registrationProbe: {
        status: "failed",
        registrationAdapter: "xenforo_standard_v1",
        stage: "playwright_steps:9:registrationCheckpoint",
        errorType: "network",
        reason: "Connection closed after submit"
      }
    }))).toBeNull();
  });

  it("makes phpBB2 submit and every later stage non-retryable and never submits after a prior probe", () => {
    const schema = buildRegistrationProbeSchemaFromAnalysis(exactPhpBb2Analysis());
    const steps = schema?.steps as Array<Record<string, unknown>>;
    const submitIndex = steps.findIndex((step) => step.action === "click");

    expect(schema).toMatchObject({ registrationAdapter: "phpbb2_image_captcha_v1" });
    expect(schema?.retryPolicy).toMatchObject({
      nonRetryableStages: steps.slice(submitIndex).map((_, offset) => `playwright_steps:${submitIndex + offset + 1}:*`)
    });
    expect(buildRegistrationProbeSchemaFromAnalysis(exactPhpBb2Analysis({
      status: "failed",
      registrationAdapter: "phpbb2_image_captcha_v1",
      stage: `playwright_steps:${submitIndex}:click`,
      errorType: "network",
      reason: "Connection closed after submit"
    }))).toBeNull();
  });

  it("builds a one-shot exact MyBB agreement and image-CAPTCHA adapter", () => {
    const schema = buildRegistrationProbeSchemaFromAnalysis(exactMybbAgreementAnalysis());
    const steps = schema?.steps as Array<Record<string, unknown>>;
    const submitIndex = steps.findIndex((step) => step.action === "click" && step.selector === "input[name='regsubmit'][type='submit']");

    expect(schema).toMatchObject({ probeOnly: true, registrationAdapter: "mybb_standard_image_captcha_v1" });
    expect(steps).toContainEqual({ action: "goto", url: "https://forum.example/community/member.php?action=register" });
    expect(steps).toContainEqual({ action: "completeMybbRegistrationAgreement", timeoutMs: 30_000 });
    expect(steps).toContainEqual({ action: "answerMybbSimpleSecurityQuestion", timeoutMs: 10_000 });
    expect(steps).toContainEqual({ action: "fill", selector: "input[name='email2']", value: "{{email}}" });
    expect(steps).toContainEqual(expect.objectContaining({
      action: "solveImageCaptcha",
      imageSelector: "img[src*='captcha.php?action=regimage']",
      responseSelector: "input[name='imagestring']"
    }));
    expect(steps).toContainEqual({ action: "click", selector: "input[name='regsubmit'][type='submit']" });
    expect(schema?.retryPolicy).toMatchObject({
      nonRetryableStages: steps.slice(submitIndex).map((_, offset) => `playwright_steps:${submitIndex + offset + 1}:*`)
    });
    expect(validateScenarioSchema(schema)).toEqual([]);
  });

  it("fails closed for bare MyBB member pages and never re-submits a prior MyBB probe", () => {
    const bare = exactMybbAgreementAnalysis();
    bare.registrationMap.extendedRegistration.registrationUrl = "https://forum.example/community/member.php";
    expect(buildRegistrationProbeSchemaFromAnalysis(bare)).toBeNull();

    expect(buildRegistrationProbeSchemaFromAnalysis(exactMybbAgreementAnalysis({
      status: "failed",
      registrationAdapter: "mybb_standard_image_captcha_v1",
      stage: "playwright_steps:12:registrationCheckpoint",
      errorType: "network",
      reason: "Connection closed after submit"
    }))).toBeNull();
  });

  it("allows one MyBB retry only when the scope guard stopped before agreement submission", () => {
    const retry = buildRegistrationProbeSchemaFromAnalysis(exactMybbAgreementAnalysis({
      status: "failed",
      registrationAdapter: "mybb_standard_image_captcha_v1",
      automatedRetryCount: 0,
      stage: "playwright_steps:2:completeMybbRegistrationAgreement",
      errorType: "manual_review",
      reason: "Scenario navigation target is outside the configured HTTPS site scope"
    }));
    expect(retry).toMatchObject({ registrationAdapter: "mybb_standard_image_captcha_v1" });
    expect((retry?.steps as Array<Record<string, unknown>>)[1]).toEqual({ action: "completeMybbRegistrationAgreement", timeoutMs: 30_000 });

    expect(buildRegistrationProbeSchemaFromAnalysis(exactMybbAgreementAnalysis({
      status: "failed",
      registrationAdapter: "mybb_standard_image_captcha_v1",
      automatedRetryCount: 0,
      stage: "playwright_steps:3:manualReviewIfSelector",
      errorType: "manual_review",
      reason: "Scenario navigation target is outside the configured HTTPS site scope"
    }))).toBeNull();
  });

  it("builds a strict one-shot Elgg adapter with semantic controls and fresh CSRF fields", () => {
    const schema = buildRegistrationProbeSchemaFromAnalysis(exactElggAnalysis());
    const steps = schema?.steps as Array<Record<string, unknown>>;
    const submitIndex = steps.findIndex((step) => step.action === "click");

    expect(schema).toMatchObject({
      kind: "playwright_steps",
      probeOnly: true,
      registrationAdapter: "elgg_standard_registration_v1",
      steps: expect.arrayContaining([
        { action: "goto", url: "https://community.example/network/register" },
        { action: "waitForSelector", selector: "form.elgg-form-register", timeoutMs: 30_000 },
        { action: "waitForSelector", selector: "form.elgg-form-register input[name='__elgg_token']", timeoutMs: 10_000 },
        { action: "waitForSelector", selector: "form.elgg-form-register input[name='__elgg_ts']", timeoutMs: 10_000 },
        { action: "fill", selector: "form.elgg-form-register input[name='name']", value: "{{uniqueProfileName}}" },
        { action: "fill", selector: "form.elgg-form-register input[name='email']", value: "{{email}}" },
        { action: "fill", selector: "form.elgg-form-register input[name='username']", value: "{{uniqueUsername}}" },
        { action: "fill", selector: "form.elgg-form-register input[name='password']", value: "{{sitePassword}}" },
        { action: "fill", selector: "form.elgg-form-register input[name='password2']", value: "{{sitePassword}}" },
        { action: "click", selector: "form.elgg-form-register input[type='submit']" }
      ])
    });
    expect(schema?.retryPolicy).toMatchObject({
      nonRetryableStages: steps.slice(submitIndex).map((_, offset) => `playwright_steps:${submitIndex + offset + 1}:*`)
    });
    expect(JSON.stringify(schema)).not.toContain("#elgg-field-");
    expect(validateScenarioSchema(schema!)).toEqual([]);
  });

  it("fails closed for Elgg near matches and cross-origin action URLs", () => {
    const dynamicForm = exactElggAnalysis();
    dynamicForm.registrationMap.extendedRegistration.formSelector = "form#elgg-register";
    expect(buildRegistrationProbeSchemaFromAnalysis(dynamicForm)).toBeNull();

    const missingCsrf = exactElggAnalysis();
    missingCsrf.registrationMap.extendedRegistration.csrfTokenSelector = "input[name='token']";
    expect(buildRegistrationProbeSchemaFromAnalysis(missingCsrf)).toBeNull();

    const crossOrigin = exactElggAnalysis();
    crossOrigin.registrationMap.extendedRegistration.registrationActionUrl = "https://attacker.example/action/register";
    expect(buildRegistrationProbeSchemaFromAnalysis(crossOrigin)).toBeNull();

    const wrongSubmit = exactElggAnalysis();
    wrongSubmit.registrationMap.submit.selector = "button[type='submit']";
    expect(buildRegistrationProbeSchemaFromAnalysis(wrongSubmit)).toBeNull();
  });

  it("never resubmits Elgg after a prior probe or recorded registration attempt", () => {
    expect(buildRegistrationProbeSchemaFromAnalysis(exactElggAnalysis({
      status: "failed",
      registrationAdapter: "elgg_standard_registration_v1",
      stage: "playwright_steps:11:click",
      errorType: "network",
      reason: "Connection closed after submit"
    }))).toBeNull();

    expect(buildRegistrationProbeSchemaFromAnalysis(exactElggAnalysis(undefined, {
      status: "submitted",
      at: new Date().toISOString()
    }))).toBeNull();
  });

  it("builds a strict one-shot Discourse adapter only from an observed public-profile contract", () => {
    const schema = buildRegistrationProbeSchemaFromAnalysis(exactDiscourseAnalysis());
    const steps = schema?.steps as Array<Record<string, unknown>>;
    const submitIndex = steps.findIndex((step) => step.action === "click");

    expect(schema).toMatchObject({
      kind: "playwright_steps",
      probeOnly: true,
      registrationAdapter: "discourse_standard_signup_v1",
      steps: expect.arrayContaining([
        { action: "goto", url: "https://community.example/discuss/signup" },
        { action: "waitForSelector", selector: "form#new-account", timeoutMs: 30_000 },
        { action: "fill", selector: "form#new-account input#new-account-email", value: "{{email}}" },
        { action: "fill", selector: "form#new-account input#new-account-username", value: "{{uniqueUsername}}" },
        { action: "fill", selector: "form#new-account input#new-account-password", value: "{{sitePassword}}" },
        { action: "click", selector: "form#new-account button#create-account" },
        {
          action: "verifyFreshAuthenticatedSession",
          startUrl: "https://community.example/discuss/my/preferences/profile",
          timeoutMs: 60_000
        }
      ])
    });
    expect(schema?.retryPolicy).toMatchObject({
      nonRetryableStages: steps.slice(submitIndex).map((_, offset) => `playwright_steps:${submitIndex + offset + 1}:*`)
    });
    expect(validateScenarioSchema(schema!)).toEqual([]);
  });

  it("fails closed and never resubmits a typed Discourse contract", () => {
    const malformed = exactDiscourseAnalysis();
    malformed.registrationMap.extendedRegistration.publicProfileExampleUrl = "https://community.example/discuss/u/member";
    expect(buildRegistrationProbeSchemaFromAnalysis(malformed)).toBeNull();

    expect(buildRegistrationProbeSchemaFromAnalysis(exactDiscourseAnalysis({
      status: "failed",
      registrationAdapter: "discourse_standard_signup_v1",
      stage: "playwright_steps:7:click",
      errorType: "network",
      reason: "Connection closed after submit"
    }))).toBeNull();

    expect(buildRegistrationProbeSchemaFromAnalysis(exactDiscourseAnalysis(undefined, {
      status: "submitted",
      at: new Date().toISOString()
    }))).toBeNull();
  });

  it("builds the exact subpath-aware OSSN family registration adapter", () => {
    const schema = buildRegistrationProbeSchemaFromAnalysis(exactOssnAnalysis());

    expect(schema).toMatchObject({
      kind: "playwright_steps",
      probeOnly: true,
      registrationAdapter: "ossn_standard_registration_v1"
    });
    expect(schema?.steps).toEqual(expect.arrayContaining([
      { action: "fill", selector: "form#ossn-home-signup input[name='firstname']", value: "{{uniqueProfileName}}" },
      { action: "fill", selector: "form#ossn-home-signup input[name='lastname']", value: "{{uniqueProfileName}}" },
      { action: "fill", selector: "form#ossn-home-signup input[name='email_re']", value: "{{email}}" },
      { action: "fill", selector: "form#ossn-home-signup input[name='username']", value: "{{uniqueUsername}}" },
      { action: "fillOssnRegistrationBirthdate", value: "01/01/1990" },
      { action: "check", selector: "form#ossn-home-signup input[name='gender'][value='female']", checked: true },
      { action: "checkIfVisible", selector: "form#ossn-home-signup input[name='gdpr_agree']", checked: true, timeoutMs: 1_000 },
      { action: "click", selector: "form#ossn-home-signup #ossn-submit-button" },
      { action: "waitForTimeout", timeoutMs: 15_000 },
      {
        action: "registrationCheckpoint",
        registrationUrl: "https://social.example/chat/",
        timeoutMs: 60_000,
        allowLoginAfterRegistration: true,
        allowRegistrationRepair: false
      },
      { action: "verifyFreshAuthenticatedSession", startUrl: "https://social.example/chat/home", timeoutMs: 45_000 }
    ]));
    const steps = schema?.steps as Array<Record<string, unknown>>;
    const submitIndex = steps.findIndex((step) => step.action === "click" && String(step.selector).includes("ossn-submit-button"));
    expect(schema?.retryPolicy).toMatchObject({
      nonRetryableStages: steps.slice(submitIndex).map((_, offset) => `playwright_steps:${submitIndex + offset + 1}:*`)
    });
    expect(JSON.stringify(schema)).not.toContain("targetUrl");
    expect(validateScenarioSchema(schema!)).toEqual([]);
  });

  it("fails closed for the exact OSSN hCaptcha variant without a token provider", () => {
    const schema = buildRegistrationProbeSchemaFromAnalysis(exactOssnHcaptchaAnalysis());

    expect(schema).toBeNull();
  });

  it("resumes OSSN email confirmation after the hCaptcha variant without submitting again", () => {
    const schema = buildRegistrationProbeSchemaFromAnalysis(exactOssnHcaptchaAnalysis({
      status: "failed",
      registrationAdapter: "ossn_standard_hcaptcha_registration_v2",
      assignedUsername: "nora-safe-01",
      stage: "playwright_steps:15:registrationCheckpoint",
      errorType: "auth",
      reason: "Email confirmation is required before registration can continue"
    }));

    expect(schema?.registrationAdapter).toBe("ossn_email_confirmation_resume_v2");
    expect(JSON.stringify(schema)).not.toContain("ossn-submit-button");
  });

  it("does not submit a second OSSN registration after any prior attempt", () => {
    const retry = buildRegistrationProbeSchemaFromAnalysis(exactOssnAnalysis({
      status: "failed",
      registrationAdapter: "ossn_standard_registration_v1",
      stage: "playwright_steps:12:registrationCheckpoint",
      errorType: "network",
      reason: "Connection closed after submit"
    }));

    expect(JSON.stringify(retry)).not.toContain("ossn-submit-button");
    expect(retry?.registrationAdapter).not.toBe("ossn_standard_registration_v1");
  });

  it("resumes exact OSSN email activation without submitting registration again", () => {
    const schema = buildRegistrationProbeSchemaFromAnalysis(exactOssnAnalysis({
      status: "failed",
      registrationAdapter: "ossn_standard_registration_v1",
      assignedUsername: "nora-safe-01",
      stage: "playwright_steps:15:registrationCheckpoint",
      errorType: "auth",
      reason: "Email confirmation is required before registration can continue"
    }));

    expect(schema).toMatchObject({
      kind: "playwright_steps",
      probeOnly: true,
      registrationAdapter: "ossn_email_confirmation_resume_v2"
    });
    expect(schema?.steps).toEqual(expect.arrayContaining([
      {
        action: "waitForEmailLink",
        urlContains: "https://social.example/chat/uservalidate/activate/",
        saveAs: "emailLink",
        open: true,
        timeoutMs: 300_000,
        pollIntervalMs: 5_000,
        lookbackMs: 24 * 60 * 60_000
      },
      { action: "verifyFreshAuthenticatedSession", startUrl: "https://social.example/chat/home", timeoutMs: 60_000 }
    ]));
    expect(JSON.stringify(schema)).not.toContain("ossn-submit-button");
    expect(JSON.stringify(schema)).not.toContain("registrationCheckpoint");
    expect(JSON.stringify(schema)).not.toMatch(/\"action\":\"(?:fill|check|checkIfVisible|fillOssnRegistrationBirthdate|click)\"/);
    expect(validateScenarioSchema(schema!)).toEqual([]);
  });

  it("can poll the OSSN activation mailbox again without another registration submit", () => {
    const schema = buildRegistrationProbeSchemaFromAnalysis(exactOssnAnalysis({
      status: "failed",
      registrationAdapter: "ossn_email_confirmation_resume_v2",
      assignedUsername: "nora-safe-01",
      stage: "playwright_steps:1:waitForEmailLink",
      errorType: "timeout",
      reason: "Magic link not found"
    }));

    expect(schema?.registrationAdapter).toBe("ossn_email_confirmation_resume_v2");
    expect(JSON.stringify(schema)).not.toContain("ossn-submit-button");
  });

  it("refuses near-match OSSN maps instead of guessing selectors", () => {
    const changedSubmit = exactOssnAnalysis();
    changedSubmit.registrationMap.submit.selector = "button[type='submit']";
    expect(buildRegistrationProbeSchemaFromAnalysis(changedSubmit)?.registrationAdapter).not.toBe("ossn_standard_registration_v1");

    const crossOriginAction = exactOssnAnalysis();
    crossOriginAction.registrationMap.extendedRegistration.registrationActionUrl = "https://attacker.example/action/user/register";
    expect(buildRegistrationProbeSchemaFromAnalysis(crossOriginAction)?.registrationAdapter).not.toBe("ossn_standard_registration_v1");

    const fallbackField = exactOssnAnalysis();
    fallbackField.registrationMap.fields.email.source = "fallback";
    expect(buildRegistrationProbeSchemaFromAnalysis(fallbackField)?.registrationAdapter).not.toBe("ossn_standard_registration_v1");
  });

  it("keeps registration and removes every placement write", () => {
    const schema = buildRegistrationProbeSchema({
      kind: "playwright_steps",
      steps: [
        { action: "goto", url: "https://site.example/register" },
        { action: "fill", selector: "#email", value: "{{email}}" },
        { action: "fill", selector: "#password", value: "{{sitePassword}}" },
        { action: "click", selector: "button[type=submit]" },
        { action: "registrationCheckpoint", registrationUrl: "https://site.example/register" },
        { action: "setHtml", selector: "#bio", value: "{{linkHtml}}" },
        { action: "click", selector: "button.save" }
      ],
      success: { placedUrl: "{{placedUrl}}" }
    });

    expect(schema).toMatchObject({ probeOnly: true });
    expect(JSON.stringify(schema)).toContain("verifyFreshAuthenticatedSession");
    expect(JSON.stringify(schema)).not.toContain("linkHtml");
    expect(JSON.stringify(schema)).not.toContain("button.save");
    expect(validateScenarioSchema(schema)).toEqual([]);
  });

  it("does not manufacture a probe without a registration checkpoint", () => {
    expect(buildRegistrationProbeSchema({ kind: "playwright_steps", steps: [{ action: "goto", url: "https://site.example" }] })).toBeNull();
  });

  it("rebuilds a safe probe from an exact historical registration map", () => {
    const schema = buildRegistrationProbeSchemaFromAnalysis({
      registrationMap: {
        version: 1,
        registrationUrl: "https://site.example/register",
        fields: {
          email: { selector: "#email", source: "detected" },
          password: { selector: "#password", source: "detected" },
          passwordConfirmation: { selector: "#confirm", source: "detected" },
          username: { selector: "#username", source: "detected" }
        },
        submit: { evidence: ["form id=register"] },
        requiredCheckboxes: [{ selector: "#terms" }]
      }
    });

    expect(schema).toMatchObject({
      probeOnly: true,
      registrationAdapter: "generic_exact_registration_v1"
    });
    expect(JSON.stringify(schema)).toContain("form#register");
    expect(JSON.stringify(schema)).toContain("form#register select");
    expect(JSON.stringify(schema)).toContain("form#register button[type='submit']");
    expect(JSON.stringify(schema)).toContain("fillRequiredTextFields");
    expect(JSON.stringify(schema)).toContain("female");
    expect(JSON.stringify(schema)).toContain("Performing security verification");
    expect(JSON.stringify(schema)).toContain("verifyFreshAuthenticatedSession");
    expect(JSON.stringify(schema)).not.toContain("registration-probe.invalid");
    expect(validateScenarioSchema(schema)).toEqual([]);
  });

  it("does not compile a generic CAPTCHA-deferred observation without a dedicated CAPTCHA lane", () => {
    const schema = buildRegistrationProbeSchemaFromAnalysis({
      capabilities: { registrationFormDetected: true, captchaDetected: true, botChallengeDetected: false },
      registrationMap: {
        version: 1,
        mode: "registration",
        registrationUrl: "https://captcha.example/join",
        fields: {
          email: { selector: "input#email", source: "detected" },
          password: { selector: "input#password", source: "detected" }
        },
        submit: { selector: "#join-submit", evidence: ["form id=join-form", "form action=https://captcha.example/join"] },
        blockers: [{ type: "captcha", severity: "manual_review" }],
        genericExactRegistration: {
          version: 1,
          kind: "generic_exact_registration_captcha_required_v1",
          captcha: "required",
          registrationUrl: "https://captcha.example/join",
          observedUrl: "https://captcha.example/join",
          observedAt: new Date().toISOString(),
          formSelector: "form#join-form",
          formAction: "https://captcha.example/join",
          emailSelector: "input#email",
          passwordSelector: "input#password",
          passwordConfirmationSelector: null,
          usernameSelector: null,
          submitSelector: "#join-submit",
          publicSurfaceExampleUrl: "https://captcha.example/members/example"
        }
      }
    });

    expect(schema).toBeNull();
  });

  it("compiles one fresh exact generic token CAPTCHA solve immediately before one submit", () => {
    const observedAt = new Date().toISOString();
    const schema = buildRegistrationProbeSchemaFromAnalysis({
      capabilities: {
        registrationFormDetected: true,
        captchaDetected: true,
        botChallengeDetected: false,
        unsupportedRequiredFieldDetected: false
      },
      registrationMap: {
        version: 1,
        mode: "registration",
        registrationUrl: "https://captcha.example/join",
        fields: {
          email: { selector: "input#email", source: "detected" },
          password: { selector: "input#password", source: "detected" },
          username: { selector: "input#username", source: "detected" }
        },
        submit: { selector: "#join-submit", evidence: ["form id=join-form", "form action=https://captcha.example/join"] },
        blockers: [{ type: "captcha", severity: "manual_review" }],
        genericExactRegistration: {
          version: 1,
          kind: "generic_exact_registration_token_captcha_v2",
          captcha: "required",
          registrationUrl: "https://captcha.example/join",
          observedUrl: "https://captcha.example/join",
          observedAt,
          formSelector: "form#join-form",
          formAction: "https://captcha.example/join",
          emailSelector: "input#email",
          passwordSelector: "input#password",
          passwordConfirmationSelector: null,
          usernameSelector: "input#username",
          submitSelector: "#join-submit",
          publicSurfaceExampleUrl: "https://captcha.example/members/example",
          tokenCaptcha: {
            version: 1,
            kind: "turnstile",
            siteKey: "0x4AAAAAAABBBCCCDDDEEEFFF",
            siteKeySelector: "form#join-form .cf-turnstile[data-sitekey]",
            responseSelector: "form#join-form input[name='cf-turnstile-response']",
            observedAt,
            formHash: "1a2b3c4d5e6f7081"
          }
        }
      }
    });
    const steps = schema?.steps as Array<Record<string, unknown>>;
    const solveIndex = steps.findIndex((step) => step.action === "solveTurnstile");
    const submitIndex = steps.findIndex((step) => step.action === "click");

    expect(schema).toMatchObject({
      probeOnly: true,
      registrationAdapter: "generic_exact_token_captcha_registration_v3",
      captchaExecution: {
        kind: "turnstile",
        primaryProvider: "capmonster"
      }
    });
    expect(steps[solveIndex]).toMatchObject({
      action: "solveTurnstile",
      provider: "capmonster",
      siteKeySelector: "form#join-form .cf-turnstile[data-sitekey]",
      responseSelector: "form#join-form input[name='cf-turnstile-response']"
    });
    expect(solveIndex).toBe(submitIndex - 1);
    expect(steps.filter((step) => step.action === "click")).toHaveLength(1);
    expect(validateScenarioSchema(schema!)).toEqual([]);
  });

  it("compiles exact generic iframe reCAPTCHA with name-based fields and a single submit button", () => {
    const observedAt = new Date().toISOString();
    const schema = buildRegistrationProbeSchemaFromAnalysis({
      capabilities: {
        registrationFormDetected: true,
        captchaDetected: true,
        botChallengeDetected: false,
        unsupportedRequiredFieldDetected: false
      },
      registrationMap: {
        version: 1,
        mode: "registration",
        registrationUrl: "https://captcha.example/join",
        fields: {
          email: { selector: "input[name='email']", source: "detected" },
          password: { selector: "input[name='password']", source: "detected" }
        },
        submit: { selector: "button[type='submit']", evidence: ["form id=join-form", "form action=https://captcha.example/join"] },
        blockers: [{ type: "captcha", severity: "manual_review" }],
        genericExactRegistration: {
          version: 1,
          kind: "generic_exact_registration_token_captcha_v2",
          captcha: "required",
          registrationUrl: "https://captcha.example/join",
          observedUrl: "https://captcha.example/join",
          observedAt,
          formSelector: "form#join-form",
          formAction: "https://captcha.example/join",
          emailSelector: "input[name='email']",
          passwordSelector: "input[name='password']",
          passwordConfirmationSelector: null,
          usernameSelector: null,
          requiredCheckboxSelectors: ["input[name='terms']"],
          submitSelector: "button[type='submit']",
          publicSurfaceExampleUrl: "https://captcha.example/",
          tokenCaptcha: {
            version: 1,
            kind: "recaptcha_v2",
            siteKey: "iframeSiteKey123",
            siteKeySelector: "form#join-form iframe[src*='recaptcha'][src*='anchor'][src*='k=']",
            responseSelector: "form#join-form textarea[name='g-recaptcha-response']",
            observedAt,
            formHash: "1a2b3c4d5e6f7081"
          }
        }
      }
    });
    const steps = schema?.steps as Array<Record<string, unknown>>;
    const solveIndex = steps.findIndex((step) => step.action === "solveCaptcha");
    const submitIndex = steps.findIndex((step) => step.action === "click");

    expect(schema).toMatchObject({
      registrationAdapter: "generic_exact_token_captcha_registration_v3"
    });
    expect(steps[solveIndex]).toMatchObject({
      action: "solveCaptcha",
      kind: "recaptcha_v2",
      siteKeySelector: "form#join-form iframe[src*='recaptcha'][src*='anchor'][src*='k=']"
    });
    expect(steps).toContainEqual({ action: "check", selector: "form#join-form input[name='terms']", checked: true });
    expect(steps[submitIndex]).toEqual({ action: "click", selector: "form#join-form button[type='submit']" });
    expect(solveIndex).toBe(submitIndex - 1);
    expect(validateScenarioSchema(schema!)).toEqual([]);
  });

  it("builds the CommentsA-like exact registration write plan with CAPTCHA immediately before submit", () => {
    const observedAt = new Date().toISOString();
    const schema = buildRegistrationProbeSchemaFromAnalysis({
      capabilities: {
        registrationFormDetected: true,
        captchaDetected: true,
        botChallengeDetected: false,
        unsupportedRequiredFieldDetected: false
      },
      registrationMap: {
        version: 1,
        mode: "registration",
        registrationUrl: "https://comments-fixture-a.example/profile/signup/",
        fields: {
          username: { selector: "input[name='display_name']", source: "detected" },
          email: { selector: "input[name='email']", source: "detected" },
          password: { selector: "input[name='password']", source: "detected" }
        },
        submit: { selector: "#signup-button", evidence: ["form id=login-form"] },
        blockers: [
          { type: "captcha", severity: "manual_review" },
          { type: "missing_link", severity: "warning" }
        ],
        genericExactRegistration: {
          version: 1,
          kind: "generic_exact_registration_token_captcha_v2",
          captcha: "required",
          registrationUrl: "https://comments-fixture-a.example/profile/signup/",
          observedUrl: "https://comments-fixture-a.example/profile/signup/",
          observedAt,
          formSelector: "form#login-form",
          formAction: "https://comments-fixture-a.example/profile/signup/",
          emailSelector: "input[name='email']",
          passwordSelector: "input[name='password']",
          passwordConfirmationSelector: null,
          usernameSelector: "input[name='display_name']",
          requiredCheckboxSelectors: ["input[name='age-declaration']", "input[name='tos']", "input[name='privacy-policy']"],
          submitSelector: "#signup-button",
          publicSurfaceExampleUrl: "https://comments-fixture-a.example/by/veriflow/about/",
          tokenCaptcha: {
            version: 1,
            kind: "recaptcha_v2",
            siteKey: "commentsaSiteKey123",
            siteKeySelector: "form#login-form .g-recaptcha[data-sitekey]",
            responseSelector: "form#login-form textarea[name='g-recaptcha-response']",
            observedAt,
            formHash: "1a2b3c4d5e6f7081"
          }
        }
      }
    });
    const steps = schema?.steps as Array<Record<string, unknown>>;

    expect(steps.map((step) => step.action)).toEqual([
      "goto",
      "waitForSelector",
      "manualReviewIfSelector",
      "fill",
      "fill",
      "fill",
      "check",
      "check",
      "check",
      "solveCaptcha",
      "click",
      "waitForTimeout",
      "registrationCheckpoint",
      "verifyFreshAuthenticatedSession",
      "saveCurrentUrl",
      "capturePostRegistrationEvidence",
      "screenshot"
    ]);
    expect(steps.slice(3, 11)).toEqual([
      { action: "fill", selector: "form#login-form input[name='display_name']", value: "{{uniqueUsername}}" },
      { action: "fill", selector: "form#login-form input[name='email']", value: "{{email}}" },
      { action: "fill", selector: "form#login-form input[name='password']", value: "{{sitePassword}}" },
      { action: "check", selector: "form#login-form input[name='age-declaration']", checked: true },
      { action: "check", selector: "form#login-form input[name='tos']", checked: true },
      { action: "check", selector: "form#login-form input[name='privacy-policy']", checked: true },
      {
        action: "solveCaptcha",
        kind: "recaptcha_v2",
        siteKey: "commentsaSiteKey123",
        siteKeySelector: "form#login-form .g-recaptcha[data-sitekey]",
        responseSelector: "form#login-form textarea[name='g-recaptcha-response']",
        provider: "capmonster",
        timeoutMs: 120_000,
        pollIntervalMs: 1_000
      },
      { action: "click", selector: "form#login-form #signup-button" }
    ]);
    expect(JSON.stringify(schema)).not.toContain("#google-signup");
    expect(validateScenarioSchema(schema!)).toEqual([]);
  });

  it("keeps stale or structurally changed generic token CAPTCHA records non-executable", () => {
    const observedAt = new Date(Date.now() - 6 * 60_000).toISOString();
    const schema = buildRegistrationProbeSchemaFromAnalysis({
      capabilities: {
        registrationFormDetected: true,
        captchaDetected: true,
        botChallengeDetected: false,
        unsupportedRequiredFieldDetected: false
      },
      registrationMap: {
        version: 1,
        mode: "registration",
        registrationUrl: "https://captcha.example/join",
        fields: {
          email: { selector: "input#email", source: "detected" },
          password: { selector: "input#password", source: "detected" }
        },
        submit: { selector: "#join-submit" },
        blockers: [{ type: "captcha", severity: "manual_review" }],
        genericExactRegistration: {
          version: 1,
          kind: "generic_exact_registration_token_captcha_v2",
          captcha: "required",
          registrationUrl: "https://captcha.example/join",
          observedUrl: "https://captcha.example/join",
          observedAt,
          formSelector: "form#join-form",
          formAction: "https://captcha.example/join",
          emailSelector: "input#email",
          passwordSelector: "input#password",
          passwordConfirmationSelector: null,
          usernameSelector: null,
          submitSelector: "#join-submit",
          publicSurfaceExampleUrl: "https://captcha.example/members/example",
          tokenCaptcha: {
            version: 1,
            kind: "hcaptcha",
            siteKey: "10000000-ffff-ffff-ffff-000000000001",
            siteKeySelector: ".h-captcha[data-sitekey]",
            responseSelector: "form#join-form textarea[name='h-captcha-response']",
            observedAt,
            formHash: "1a2b3c4d5e6f7081"
          }
        }
      }
    });

    expect(schema).toBeNull();
  });

  it("does not compile an exact hCaptcha probe without a compatible token provider", () => {
    const schema = buildRegistrationProbeSchemaFromAnalysis(exactGenericHcaptchaAnalysis());

    expect(schema).toBeNull();
  });

  it("fails closed for hCaptcha evidence that is stale, not proxyless, or not tied to the exact form", () => {
    const stale = exactGenericHcaptchaAnalysis();
    stale.registrationMap.hcaptcha.observedAt = "2026-01-01T00:00:00.000Z";
    expect(buildRegistrationProbeSchemaFromAnalysis(stale)).toBeNull();

    const proxyCompatibleClaim = exactGenericHcaptchaAnalysis();
    proxyCompatibleClaim.registrationMap.hcaptcha.browserProxyMode = "proxy_compatible";
    expect(buildRegistrationProbeSchemaFromAnalysis(proxyCompatibleClaim)).toBeNull();

    const wrongForm = exactGenericHcaptchaAnalysis();
    wrongForm.registrationMap.hcaptcha.formSelector = "form#other";
    expect(buildRegistrationProbeSchemaFromAnalysis(wrongForm)).toBeNull();
  });

  it("never routes a recorded exact hCaptcha registration into another submitter", () => {
    const schema = buildRegistrationProbeSchemaFromAnalysis(exactGenericHcaptchaAnalysis({
      registrationProbe: {
        status: "failed",
        registrationAdapter: "generic_exact_hcaptcha_registration_v2",
        stage: "playwright_steps:13:registrationCheckpoint",
        errorType: "network",
        reason: "Connection closed after submit"
      }
    }));

    expect(JSON.stringify(schema)).not.toContain('"action":"click"');
    expect(schema?.registrationAdapter).not.toBe("generic_exact_registration_v2");
  });

  it("builds an exact extended WoWonder registration probe with neutral images", () => {
    const schema = buildRegistrationProbeSchemaFromAnalysis({
      registrationMap: {
        version: 1,
        registrationUrl: "https://social.example/register",
        fields: {
          email: { selector: "input[name='email']", source: "detected" },
          password: { selector: "input[name='password']", source: "detected" }
        },
        extendedRegistration: {
          kind: "wowonder_extended_v1",
          formSelector: "form#register",
          usernameSelector: "#username",
          emailSelector: "#email",
          firstNameSelector: "#first_name",
          lastNameSelector: "#last_name",
          passwordSelector: "#password",
          passwordConfirmationSelector: "#confirm_password",
          birthdaySelector: "#birthday",
          relationshipSelector: "#relationship",
          aboutSelector: "#about",
          schoolSelector: "#school",
          workingSelector: "#working",
          genderSelector: "#gender",
          avatarSelector: "#register_avatar",
          coverSelector: "#register_cover",
          termsSelector: "#accept_terms",
          locationButtonSelector: "#vev-register-location-btn",
          locationStatusSelector: "#vev-register-location-status",
          latitudeSelector: "#register_lat",
          longitudeSelector: "#register_lng",
          accuracySelector: "#register_accuracy",
          locationSourceSelector: "#register_location_source",
          submitSelector: "#sign_submit"
        }
      }
    });

    expect(schema).toMatchObject({
      probeOnly: true,
      registrationAdapter: "wowonder_extended_registration_v1"
    });
    expect(schema?.steps).toEqual(expect.arrayContaining([
      { action: "fill", selector: "#birthday", value: "1990-01-01" },
      { action: "verifyPreciseRegistrationGeolocation", timeoutMs: 30_000 },
      { action: "uploadNeutralRegistrationImage", selector: "#register_avatar", role: "avatar", timeoutMs: 10_000 },
      { action: "uploadNeutralRegistrationImage", selector: "#register_cover", role: "cover", timeoutMs: 10_000 },
      { action: "click", selector: "#sign_submit" }
    ]));
    expect(JSON.stringify(schema)).not.toContain("targetUrl");
    expect(validateScenarioSchema(schema!)).toEqual([]);
  });

  it("builds a named executable adapter for the exact standard WoWonder contract", () => {
    const schema = buildRegistrationProbeSchemaFromAnalysis({
      registrationMap: {
        version: 1,
        registrationUrl: "https://social.example/register",
        fields: {
          email: { selector: "input[name='email']", source: "detected" },
          password: { selector: "input[name='password']", source: "detected" },
          passwordConfirmation: { selector: "input[name='confirm_password']", source: "detected" },
          username: { selector: "input[name='username']", source: "detected" }
        },
        submit: {
          selector: "#sign_submit",
          evidence: ["form id=register", "browser verified accept_terms enables #sign_submit"]
        },
        requiredCheckboxes: [{ selector: "input[name='accept_terms']" }]
      }
    });

    expect(schema).toMatchObject({
      probeOnly: true,
      registrationAdapter: "wowonder_standard_registration_v1"
    });
    expect(schema?.steps).toEqual(expect.arrayContaining([
      { action: "check", selector: "input[name='accept_terms']", checked: true },
      { action: "click", selector: "#sign_submit" }
    ]));
    expect(validateScenarioSchema(schema)).toEqual([]);
  });

  it("does not label a disabled WoWonder submit executable without a browser toggle proof", () => {
    const schema = buildRegistrationProbeSchemaFromAnalysis({
      registrationMap: {
        registrationUrl: "https://social.example/register",
        fields: {
          email: { selector: "input[name='email']", source: "detected" },
          password: { selector: "input[name='password']", source: "detected" },
          passwordConfirmation: { selector: "input[name='confirm_password']", source: "detected" },
          username: { selector: "input[name='username']", source: "detected" }
        },
        submit: { selector: "#sign_submit", evidence: ["form id=register"] },
        requiredCheckboxes: [{ selector: "input[name='accept_terms']" }]
      }
    });

    expect(schema?.registrationAdapter).not.toBe("wowonder_standard_registration_v1");
  });

  it("allows one sngine-network-a retry with neutral single-token names after exact name validation failed", () => {
    const schema = buildRegistrationProbeSchemaFromAnalysis({
      registrationProbe: {
        status: "failed",
        registrationAdapter: "snginenetworka_sngine_registration_v1",
        reason: "Registration form is still present after submission",
        errorType: "validation",
        stage: "playwright_steps:16:registrationCheckpoint"
      },
      registrationMap: {
        registrationUrl: "https://network-fixture-a.example/signup",
        fields: {
          email: { selector: "input[name='username_email']", source: "detected" },
          password: { selector: "input[name='password']", source: "detected" }
        }
      }
    });

    expect(schema).toMatchObject({ registrationAdapter: "snginenetworka_sngine_neutral_name_fix_v2" });
    expect(schema?.steps).toEqual(expect.arrayContaining([
      { action: "fill", selector: "form.js_ajax-forms[data-url='core/signup.php'] input[name='first_name']", value: "Alex" },
      { action: "fill", selector: "form.js_ajax-forms[data-url='core/signup.php'] input[name='last_name']", value: "Morgan" }
    ]));
    expect(validateScenarioSchema(schema!)).toEqual([]);
  });

  it("builds a one-shot exact DevnetPortalA DevNet registration probe", () => {
    const schema = buildRegistrationProbeSchemaFromAnalysis({
      registrationProbe: {
        status: "failed",
        reason: "CAPTCHA blocks registration completion",
        errorType: "captcha",
        stage: "playwright_steps:8:registrationCheckpoint"
      },
      registrationMap: {
        version: 1,
        registrationUrl: "https://devnet.devnet-fixture-a.example/register",
        fields: {
          email: { selector: "input[name='p$lt$zonContent$wPlc$p$lt$ctl00$wRF$txtEmail']", source: "detected" },
          password: { selector: "input[name='p$lt$zonContent$wPlc$p$lt$ctl00$wRF$txtPassword']", source: "detected" },
          passwordConfirmation: { selector: "input[name='p$lt$zonContent$wPlc$p$lt$ctl00$wRF$txtConfirmPassword']", source: "detected" }
        },
        submit: { selector: "input[name='p$lt$zoneHeaderSearch$wSB1$btnSearch']" }
      }
    });

    expect(schema).toMatchObject({
      probeOnly: true,
      registrationAdapter: "devnetportala_devnet_registration_v1"
    });
    expect(schema?.steps).toEqual(expect.arrayContaining([
      { action: "fill", selector: "#p_lt_zonContent_wPlc_p_lt_ctl00_wRF_txtLastName", value: "{{uniqueProfileName}}" },
      { action: "click", selector: "#p_lt_zonContent_wPlc_p_lt_ctl00_wRF_btnOK" },
      expect.objectContaining({ action: "openEmailLinkIfAvailable", urlContains: "devnet.devnet-fixture-a.example" }),
      { action: "verifyFreshAuthenticatedSession", startUrl: "https://devnet.devnet-fixture-a.example/sign-in", timeoutMs: 60_000 }
    ]));
    expect(JSON.stringify(schema)).not.toContain("zoneHeaderSearch");
    expect(JSON.stringify(schema)).not.toContain("targetUrl");
    expect(validateScenarioSchema(schema!)).toEqual([]);
  });

  it("builds the exact HNPU OJS2 registration-only adapter", () => {
    const schema = buildRegistrationProbeSchemaFromAnalysis({
      registrationProbe: {
        status: "failed",
        reason: "Registration form is still present after submission",
        errorType: "validation",
        stage: "playwright_steps:10:registrationCheckpoint"
      },
      registrationMap: {
        version: 1,
        registrationUrl: "https://journal-ojs.example/index.php/newcollegium/user/register",
        fields: {
          email: { selector: "input[name='email']", source: "detected" },
          password: { selector: "input[name='password']", source: "detected" },
          passwordConfirmation: { selector: "input[name='password2']", source: "detected" },
          username: { selector: "input[name='username']", source: "detected" }
        },
        submit: {
          selector: "input[type='submit']",
          evidence: [
            "form id=registerForm",
            "form action=https://journal-ojs.example/index.php/newcollegium/user/registerUser"
          ]
        }
      }
    });

    expect(schema).toMatchObject({
      probeOnly: true,
      registrationAdapter: "ojs2_hnpu_registration_v1"
    });
    expect(schema?.steps).toEqual(expect.arrayContaining([
      { action: "fill", selector: "form#registerForm input#firstName", value: "{{uniqueProfileName}}" },
      { action: "fill", selector: "form#registerForm input#lastName", value: "{{uniqueProfileName}}" },
      { action: "fill", selector: "form#registerForm input#confirmEmail", value: "{{email}}" },
      { action: "click", selector: "form#registerForm input[type='submit'].defaultButton" }
    ]));
    expect(JSON.stringify(schema)).not.toContain("userUrl");
    expect(JSON.stringify(schema)).not.toContain("targetUrl");
    expect(validateScenarioSchema(schema!)).toEqual([]);
  });

  it("resumes MathForumA only through its exact CAPTCHA-free login URL", () => {
    const schema = buildRegistrationProbeSchemaFromAnalysis({
      registrationProbe: {
        status: "failed",
        reason: "No usable login form for authenticated mapping",
        errorType: "auth",
        stage: "playwright_steps:16:verifyFreshAuthenticatedSession",
        screenshotPath: "/app/artifacts/job/screenshot.png",
        assignedUsername: "verified-user"
      },
      registrationMap: {
        version: 1,
        registrationUrl: "https://math-fixture-a.example/register/",
        fields: {
          email: { selector: "input[name='ctl00$MainContent$MembershipSignUp1$txtEmail']", source: "detected" },
          password: { selector: "input[name='ctl00$MainContent$MembershipSignUp1$txtPassword']", source: "detected" }
        }
      }
    });

    expect(schema).toMatchObject({
      probeOnly: true,
      registrationAdapter: "mathforuma_exact_login_resume_v1"
    });
    expect((schema?.steps as Array<Record<string, unknown>>)).toEqual([
      { action: "goto", url: "https://math-fixture-a.example/login" },
      { action: "authenticateWithAssignedCredentials", timeoutMs: 60_000 },
      { action: "registrationCheckpoint", registrationUrl: "https://math-fixture-a.example/login", timeoutMs: 30_000, allowLoginAfterRegistration: true },
      { action: "verifyFreshAuthenticatedSession", startUrl: "https://math-fixture-a.example/login", timeoutMs: 60_000 },
      { action: "saveCurrentUrl", saveAs: "profileUrl" },
      { action: "capturePostRegistrationEvidence", maxFields: 40 },
      { action: "screenshot", name: "registration-probe-mathforuma-login-resume" }
    ]);
    expect(JSON.stringify(schema)).not.toMatch(/"action":"(?:fill|click|solveCaptcha)"/);
    expect(validateScenarioSchema(schema!)).toEqual([]);
  });

  it("builds one exact GalleryPortalA registration after the generic flow opened search", () => {
    const schema = buildRegistrationProbeSchemaFromAnalysis({
      registrationProbe: {
        status: "failed",
        reason: "Exact GalleryPortalA registration was not submitted; the global search form was opened instead.",
        errorType: "validation",
        stage: "registration_contract_mismatch"
      },
      registrationMap: {
        version: 1,
        registrationUrl: "https://gallery-fixture-a.example/users/registration",
        fields: {
          email: { selector: "input[name='email']", source: "detected" },
          password: { selector: "input[name='password']", source: "detected" },
          passwordConfirmation: { selector: "input[name='password_confirm']", source: "detected" }
        }
      }
    });

    expect(schema).toMatchObject({ probeOnly: true, registrationAdapter: "galleryportala_exact_registration_v1" });
    expect(schema?.steps).toEqual(expect.arrayContaining([
      { action: "fill", selector: "#f2[name='lastname']", value: "{{uniqueProfileName}}" },
      { action: "fill", selector: "#f5[name='username']", value: "{{uniqueUsername}}" },
      { action: "check", selector: "#f15[name='who_am_i[]'][value='None of these']", checked: true },
      { action: "check", selector: "#f8[name='terms'][value='1']", checked: true },
      { action: "click", selector: "#registrationSubmitButton" },
      { action: "verifyFreshAuthenticatedSession", startUrl: "https://gallery-fixture-a.example/users/login", timeoutMs: 60_000 }
    ]));
    expect(JSON.stringify(schema)).not.toContain("/search?keyword=");
    expect(JSON.stringify(schema)).not.toContain("targetUrl");
    expect(validateScenarioSchema(schema!)).toEqual([]);
  });

  it("allows one GalleryPortalA selector correction when registration was never submitted", () => {
    const schema = buildRegistrationProbeSchemaFromAnalysis({
      registrationProbe: {
        status: "failed",
        registrationAdapter: "galleryportala_exact_registration_v1",
        reason: "locator.waitFor timed out for #f15[name='who_am_i[]'][value='None']",
        errorType: "timeout",
        stage: "playwright_steps:10:check"
      },
      registrationMap: {
        registrationUrl: "https://gallery-fixture-a.example/users/registration",
        fields: {
          email: { selector: "input[name='email']", source: "detected" },
          password: { selector: "input[name='password']", source: "detected" },
          passwordConfirmation: { selector: "input[name='password_confirm']", source: "detected" }
        }
      }
    });

    expect(schema).toMatchObject({ registrationAdapter: "galleryportala_exact_registration_selector_fix_v2" });
    expect(JSON.stringify(schema)).toContain("None of these");
    expect(validateScenarioSchema(schema!)).toEqual([]);
  });

  it("confirms the GalleryPortalA e-mail once and resumes at the exact login", () => {
    const schema = buildRegistrationProbeSchemaFromAnalysis({
      registrationProbe: {
        status: "failed",
        registrationAdapter: "galleryportala_exact_registration_selector_fix_v2",
        reason: "Email confirmation is required before registration can continue",
        errorType: "auth",
        stage: "playwright_steps:14:registrationCheckpoint",
        assignedUsername: "verified-user"
      },
      registrationMap: {
        registrationUrl: "https://gallery-fixture-a.example/users/registration",
        fields: {
          email: { selector: "input[name='email']", source: "detected" },
          password: { selector: "input[name='password']", source: "detected" },
          passwordConfirmation: { selector: "input[name='password_confirm']", source: "detected" }
        }
      }
    });

    expect(schema).toMatchObject({ registrationAdapter: "galleryportala_email_confirmation_resume_v3" });
    expect(schema?.steps).toEqual(expect.arrayContaining([
      expect.objectContaining({ action: "openEmailLinkIfAvailable", urlContains: "https://gallery-fixture-a.example/", open: true }),
      { action: "goto", url: "https://gallery-fixture-a.example/users/login" },
      { action: "authenticateWithAssignedCredentials", timeoutMs: 60_000 }
    ]));
    expect(JSON.stringify(schema)).not.toContain("#registrationSubmitButton");
    expect(validateScenarioSchema(schema!)).toEqual([]);
  });

  it("allows one login-only GalleryPortalA attempt after activation navigation timed out", () => {
    const schema = buildRegistrationProbeSchemaFromAnalysis({
      registrationProbe: {
        status: "failed",
        registrationAdapter: "galleryportala_email_confirmation_resume_v3",
        reason: "page.goto timed out navigating to https://gallery-fixture-a.example/users/login",
        errorType: "timeout",
        stage: "playwright_steps:2:goto",
        assignedUsername: "verified-user"
      },
      registrationMap: {
        registrationUrl: "https://gallery-fixture-a.example/users/registration",
        fields: {
          email: { selector: "input[name='email']", source: "detected" },
          password: { selector: "input[name='password']", source: "detected" },
          passwordConfirmation: { selector: "input[name='password_confirm']", source: "detected" }
        }
      }
    });

    expect(schema).toMatchObject({ registrationAdapter: "galleryportala_exact_login_after_activation_v4" });
    expect(JSON.stringify(schema)).not.toContain("openEmailLinkIfAvailable");
    expect(JSON.stringify(schema)).not.toContain("#registrationSubmitButton");
    expect(validateScenarioSchema(schema!)).toEqual([]);
  });

  it("does not repeat the exact GalleryPortalA registration adapter", () => {
    expect(buildRegistrationProbeSchemaFromAnalysis({
      registrationProbe: {
        status: "failed",
        registrationAdapter: "galleryportala_exact_registration_v1",
        reason: "Registration completion could not be confirmed",
        errorType: "timeout",
        stage: "playwright_steps:14:registrationCheckpoint"
      },
      registrationMap: {
        registrationUrl: "https://gallery-fixture-a.example/users/registration",
        fields: {
          email: { selector: "input[name='email']", source: "detected" },
          password: { selector: "input[name='password']", source: "detected" },
          passwordConfirmation: { selector: "input[name='password_confirm']", source: "detected" }
        }
      }
    })).toBeNull();
  });

  it("captures the private CatalogPortalA activation contract without inventing a password", () => {
    const schema = buildRegistrationProbeSchemaFromAnalysis({
      registrationMap: {
        version: 1,
        registrationUrl: "https://catalog-fixture-a.example/SignUp.aspx",
        fields: {
          email: { selector: "input[name='ctl00$cphMain$txtEmail']", source: "detected" },
          password: { selector: "input[type='password']", source: "fallback" }
        },
        blockers: [{ type: "missing_password", severity: "blocking" }]
      }
    });

    expect(schema).toMatchObject({ probeOnly: true, registrationAdapter: "catalogportala_email_activation_mapping_v1" });
    expect(schema?.steps).toEqual(expect.arrayContaining([
      { action: "fill", selector: "#cphMain_txtEmailDupe[name='ctl00$cphMain$txtEmailDupe']", value: "{{email}}" },
      { action: "click", selector: "#cphMain_ibtnSubmit[name='ctl00$cphMain$ibtnSubmit']" },
      expect.objectContaining({ action: "openEmailLinkIfAvailable", urlContains: "catalog-fixture-a.example/" }),
      expect.objectContaining({ action: "manualReviewIfSelector", selector: "body", errorType: "manual_review" })
    ]));
    expect(JSON.stringify(schema)).not.toContain("sitePassword");
    expect(JSON.stringify(schema)).not.toContain("targetUrl");
    expect(validateScenarioSchema(schema!)).toEqual([]);
  });

  it("completes the exact CatalogPortalA account setup once after contract capture", () => {
    const schema = buildRegistrationProbeSchemaFromAnalysis({
      registrationProbe: {
        status: "failed",
        registrationAdapter: "catalogportala_email_activation_mapping_v1",
        reason: "CatalogPortalA activation contract captured; exact phase-2 adapter is required",
        errorType: "manual_review",
        stage: "playwright_steps:13:manualReviewIfSelector"
      },
      registrationMap: {
        version: 1,
        registrationUrl: "https://catalog-fixture-a.example/SignUp.aspx",
        fields: {
          email: { selector: "input[name='ctl00$cphMain$txtEmail']", source: "detected" },
          password: { selector: "input[type='password']", source: "fallback" }
        }
      }
    });

    expect(schema).toMatchObject({ registrationAdapter: "catalogportala_account_setup_v2" });
    expect(schema?.steps).toEqual(expect.arrayContaining([
      expect.objectContaining({ action: "openEmailLinkIfAvailable", urlContains: "catalog-fixture-a.example/AccountSetup.aspx" }),
      { action: "fill", selector: "#cphMain_txtUsername[name='ctl00$cphMain$txtUsername']", value: "{{uniqueUsername}}" },
      { action: "check", selector: "#cphMain_cbxMailerOptIn[name='ctl00$cphMain$cbxMailerOptIn']", checked: false },
      { action: "click", selector: "#cphMain_btnSubmit[name='ctl00$cphMain$btnSubmit']" }
    ]));
    expect(JSON.stringify(schema)).not.toContain("txtReferrer");
    expect(JSON.stringify(schema)).not.toContain("targetUrl");
    expect(validateScenarioSchema(schema!)).toEqual([]);
  });

  it("retries only exact CatalogPortalA login after WebForms account setup succeeded", () => {
    const schema = buildRegistrationProbeSchemaFromAnalysis({
      registrationProbe: {
        status: "failed",
        registrationAdapter: "catalogportala_account_setup_v2",
        reason: "Authenticated mapping login was not confirmed",
        errorType: "auth",
        stage: "playwright_steps:11:verifyFreshAuthenticatedSession",
        assignedUsername: "verified-user"
      },
      registrationMap: {
        version: 1,
        registrationUrl: "https://catalog-fixture-a.example/SignUp.aspx",
        fields: {
          email: { selector: "input[name='ctl00$cphMain$txtEmail']", source: "detected" },
          password: { selector: "input[type='password']", source: "fallback" }
        }
      }
    });

    expect(schema).toMatchObject({ registrationAdapter: "catalogportala_exact_login_resume_v3" });
    expect(JSON.stringify(schema)).not.toContain("AccountSetup.aspx");
    expect(JSON.stringify(schema)).not.toContain("openEmailLinkIfAvailable");
    expect(JSON.stringify(schema)).not.toMatch(/"action":"(?:fill|click)"/);
    expect(validateScenarioSchema(schema!)).toEqual([]);
  });

  it("builds the exact two-stage sngine-network-a Sngine registration", () => {
    const schema = buildRegistrationProbeSchemaFromAnalysis({
      registrationMap: {
        version: 1,
        registrationUrl: "https://network-fixture-a.example/signup",
        fields: {
          email: { selector: "input[name='username_email']", source: "detected" },
          password: { selector: "input[name='password']", source: "detected" }
        }
      }
    });

    expect(schema).toMatchObject({ probeOnly: true, registrationAdapter: "snginenetworka_sngine_registration_v1" });
    expect(schema?.steps).toEqual(expect.arrayContaining([
      { action: "fill", selector: "form.js_ajax-forms[data-url='core/signup.php'] input[name='email']", value: "{{email}}" },
      { action: "selectOptionIfVisible", selector: "form.js_ajax-forms[data-url='core/signup.php'] select[name='gender']", preferredValues: ["3"], timeoutMs: 2_000 },
      { action: "checkIfVisible", selector: "form.js_ajax-forms[data-url='core/signup.php'] input[name='privacy_agree']", checked: true, timeoutMs: 2_000 },
      { action: "verifyFreshAuthenticatedSession", startUrl: "https://network-fixture-a.example/signin", timeoutMs: 60_000 }
    ]));
    expect(JSON.stringify(schema)).not.toContain("newsletter_agree");
    expect(JSON.stringify(schema)).not.toContain("targetUrl");
    expect(validateScenarioSchema(schema!)).toEqual([]);
  });

  it("captures the exact PunbbForumA PunBB activation contract without inventing a password", () => {
    const schema = buildRegistrationProbeSchemaFromAnalysis({
      registrationMap: {
        version: 1,
        registrationUrl: "https://forum-fixture-a.example/forum/register.php",
        fields: {
          email: { selector: "input[name='req_email1']", source: "detected" },
          password: { selector: "input[type='password']", source: "fallback" },
          username: { selector: "input[name='req_username']", source: "detected" }
        },
        blockers: [{ type: "missing_password", severity: "manual_review" }]
      }
    });

    expect(schema).toMatchObject({
      probeOnly: true,
      registrationAdapter: "punbbforuma_punbb_activation_mapping_v1"
    });
    expect(schema?.steps).toEqual(expect.arrayContaining([
      { action: "fill", selector: "form#afocus[action='https://forum-fixture-a.example/forum/register.php?action=register'] #fld1[name='req_email1']", value: "{{email}}" },
      { action: "fill", selector: "form#afocus[action='https://forum-fixture-a.example/forum/register.php?action=register'] #fld2[name='req_username']", value: "{{uniqueUsername}}" },
      expect.objectContaining({ action: "waitForEmailLink", urlContains: "forum-fixture-a.example/forum/", open: true }),
      expect.objectContaining({ action: "capturePostRegistrationEvidence" }),
      expect.objectContaining({ action: "manualReviewIfSelector", selector: "body", errorType: "manual_review" })
    ]));
    expect(JSON.stringify(schema)).not.toContain("sitePassword");
    expect(JSON.stringify(schema)).not.toContain("targetUrl");
    expect(validateScenarioSchema(schema!)).toEqual([]);
  });

  it("builds the exact free-account Notes Portal registration probe", () => {
    const schema = buildRegistrationProbeSchemaFromAnalysis({
      registrationMap: {
        version: 1,
        registrationUrl: "https://notes-fixture-a.example/account/register?plan=Pro",
        fields: {
          email: { selector: "input[name='email']", source: "detected" },
          password: { selector: "input[name='password']", source: "detected" },
          passwordConfirmation: { selector: "input[name='confirm_password']", source: "detected" }
        }
      }
    });

    expect(schema).toMatchObject({
      probeOnly: true,
      registrationAdapter: "notesportala_exact_registration_v1"
    });
    expect(schema?.steps).toEqual(expect.arrayContaining([
      { action: "goto", url: "https://notes-fixture-a.example/account/register" },
      { action: "fill", selector: "form#register-form #confirm_email[name='confirm_email']", value: "{{email}}" },
      { action: "fill", selector: "form#register-form #confirm_password[name='confirm_password']", value: "{{sitePassword}}" },
      { action: "verifyFreshAuthenticatedSession", startUrl: "https://notes-fixture-a.example/account/login", timeoutMs: 60_000 }
    ]));
    expect(JSON.stringify(schema)).not.toContain("targetUrl");
    expect(validateScenarioSchema(schema!)).toEqual([]);
  });

  it("builds one Turnstile-aware Notes Portal correction after the form was hidden by Cloudflare", () => {
    const schema = buildRegistrationProbeSchemaFromAnalysis({
      registrationProbe: {
        status: "failed",
        registrationAdapter: "notesportala_exact_registration_v1",
        errorType: "timeout",
        reason: "locator.waitFor: waiting for locator('form#register-form') to be visible"
      },
      registrationMap: {
        registrationUrl: "https://notes-fixture-a.example/account/register",
        fields: {
          email: { selector: "input[name='email']", source: "detected" },
          password: { selector: "input[name='password']", source: "detected" }
        }
      }
    });

    expect(schema).toMatchObject({
      probeOnly: true,
      registrationAdapter: "notesportala_cloudflare_turnstile_v2"
    });
    expect(schema?.steps).toEqual(expect.arrayContaining([
      expect.objectContaining({ action: "solveTurnstile", provider: "capmonster", optional: true }),
      { action: "waitForSelector", selector: "form#register-form", timeoutMs: 30_000 }
    ]));
    expect(validateScenarioSchema(schema!)).toEqual([]);
  });

  it("does not repeat the Turnstile-aware Notes Portal correction", () => {
    expect(buildRegistrationProbeSchemaFromAnalysis({
      registrationProbe: { status: "failed", registrationAdapter: "notesportala_cloudflare_turnstile_v2", errorType: "captcha" },
      registrationMap: {
        registrationUrl: "https://notes-fixture-a.example/account/register",
        fields: {
          email: { selector: "input[name='email']", source: "detected" },
          password: { selector: "input[name='password']", source: "detected" }
        }
      }
    })).toBeNull();
  });

  it("builds the exact SocialPortalA SocialEngine probe with a dynamic email selector", () => {
    const schema = buildRegistrationProbeSchemaFromAnalysis({
      registrationMap: {
        version: 1,
        registrationUrl: "https://social-fixture-a.example/",
        fields: {
          email: { selector: "input[name='randomizedEmailField']", source: "detected" },
          password: { selector: "input[name='password']", source: "detected" }
        }
      }
    });

    expect(schema).toMatchObject({
      probeOnly: true,
      registrationAdapter: "socialportala_socialengine_dynamic_email_v1"
    });
    expect(schema?.steps).toEqual(expect.arrayContaining([
      { action: "goto", url: "https://social-fixture-a.example/signup" },
      { action: "fill", selector: "form#signup_account_form[action='/signup'] input[type='email']:not([type='hidden'])", value: "{{email}}" },
      { action: "fill", selector: "form#signup_account_form[action='/signup'] input#username[name='username']", value: "{{uniqueUsername}}" },
      { action: "verifyFreshAuthenticatedSession", startUrl: "https://social-fixture-a.example/login", timeoutMs: 90_000 }
    ]));
    expect(JSON.stringify(schema)).not.toContain("targetUrl");
    expect(validateScenarioSchema(schema!)).toEqual([]);
  });

  it("does not repeat the exact SocialPortalA registration adapter", () => {
    expect(buildRegistrationProbeSchemaFromAnalysis({
      registrationProbe: { status: "failed", registrationAdapter: "socialportala_socialengine_optional_name_v2" },
      registrationMap: {
        registrationUrl: "https://social-fixture-a.example/signup",
        fields: {
          email: { selector: "input[type='email']", source: "detected" },
          password: { selector: "input[name='password']", source: "detected" }
        }
      }
    })).toBeNull();
  });

  it("builds one optional-name correction for the SocialPortalA form variant", () => {
    const schema = buildRegistrationProbeSchemaFromAnalysis({
      registrationProbe: {
        status: "failed",
        registrationAdapter: "socialportala_socialengine_dynamic_email_v1",
        errorType: "manual_review",
        reason: "Visible target not found for fill: form#signup_account_form[action='/signup'] input#name[name='name']"
      },
      registrationMap: {
        registrationUrl: "https://social-fixture-a.example/signup",
        fields: {
          email: { selector: "input[type='email']", source: "detected" },
          password: { selector: "input[name='password']", source: "detected" }
        }
      }
    });

    expect(schema).toMatchObject({ registrationAdapter: "socialportala_socialengine_optional_name_v2" });
    expect(schema?.steps).toContainEqual({
      action: "fillIfVisible",
      selector: "form#signup_account_form[action='/signup'] input#name[name='name']",
      value: "VeriFlow Technical Verification",
      timeoutMs: 1_000
    });
    expect(validateScenarioSchema(schema!)).toEqual([]);
  });

  it("does not repeat the PunbbForumA activation mapper", () => {
    expect(buildRegistrationProbeSchemaFromAnalysis({
      registrationProbe: {
        status: "failed",
        registrationAdapter: "punbbforuma_punbb_activation_mapping_v1",
        reason: "PunbbForumA activation contract captured; exact phase-2 adapter is required"
      },
      registrationMap: {
        registrationUrl: "https://forum-fixture-a.example/forum/register.php",
        fields: {
          email: { selector: "input[name='req_email1']", source: "detected" },
          password: { selector: "input[type='password']", source: "fallback" },
          username: { selector: "input[name='req_username']", source: "detected" }
        }
      }
    })).toBeNull();
  });

  it("checks one MathForumA activation email before the final exact login retry", () => {
    const schema = buildRegistrationProbeSchemaFromAnalysis({
      registrationProbe: {
        status: "failed",
        registrationAdapter: "mathforuma_exact_login_resume_v1",
        reason: "Authenticated mapping login was not confirmed",
        errorType: "auth",
        stage: "playwright_steps:2:authenticateWithAssignedCredentials",
        screenshotPath: "/app/artifacts/job/screenshot.png",
        assignedUsername: "verified-user"
      },
      registrationMap: {
        registrationUrl: "https://math-fixture-a.example/register/",
        fields: {
          email: { selector: "input[name='ctl00$MainContent$MembershipSignUp1$txtEmail']", source: "detected" },
          password: { selector: "input[name='ctl00$MainContent$MembershipSignUp1$txtPassword']", source: "detected" }
        }
      }
    });

    expect(schema).toMatchObject({ registrationAdapter: "mathforuma_email_activation_resume_v2" });
    expect(schema?.steps).toEqual(expect.arrayContaining([
      expect.objectContaining({ action: "openEmailLinkIfAvailable", urlContains: "math-fixture-a.example", open: true }),
      { action: "authenticateWithAssignedCredentials", timeoutMs: 60_000 }
    ]));
    expect(JSON.stringify(schema)).not.toMatch(/"action":"(?:fill|click|solveCaptcha)"/);
    expect(validateScenarioSchema(schema!)).toEqual([]);
  });

  it("does not repeat the exact HNPU OJS2 adapter after it fails", () => {
    expect(buildRegistrationProbeSchemaFromAnalysis({
      registrationProbe: {
        status: "failed",
        registrationAdapter: "ojs2_hnpu_registration_v1"
      },
      registrationMap: {
        registrationUrl: "https://journal-ojs.example/index.php/newcollegium/user/register",
        fields: {
          email: { selector: "input[name='email']", source: "detected" },
          password: { selector: "input[name='password']", source: "detected" },
          passwordConfirmation: { selector: "input[name='password2']", source: "detected" },
          username: { selector: "input[name='username']", source: "detected" }
        },
        submit: {
          selector: "input[type='submit']",
          evidence: [
            "form id=registerForm",
            "form action=https://journal-ojs.example/index.php/newcollegium/user/registerUser"
          ]
        }
      }
    })).toBeNull();
  });

  it("checks HNPU email and exact login once after an ambiguous registration submit", () => {
    const schema = buildRegistrationProbeSchemaFromAnalysis({
      registrationProbe: {
        status: "failed",
        registrationAdapter: "ojs2_hnpu_registration_v1",
        reason: "Registration form is still present after submission",
        errorType: "validation",
        stage: "playwright_steps:14:registrationCheckpoint",
        screenshotPath: "/app/artifacts/job/screenshot.png"
      },
      registrationMap: {
        registrationUrl: "https://journal-ojs.example/index.php/newcollegium/user/register",
        fields: {
          email: { selector: "input[name='email']", source: "detected" },
          password: { selector: "input[name='password']", source: "detected" },
          passwordConfirmation: { selector: "input[name='password2']", source: "detected" },
          username: { selector: "input[name='username']", source: "detected" }
        },
        submit: {
          selector: "input[type='submit']",
          evidence: [
            "form id=registerForm",
            "form action=https://journal-ojs.example/index.php/newcollegium/user/registerUser"
          ]
        }
      }
    });

    expect(schema).toMatchObject({ registrationAdapter: "ojs2_hnpu_login_resume_v2" });
    expect(schema?.steps).toEqual(expect.arrayContaining([
      { action: "goto", url: "https://journal-ojs.example/index.php/newcollegium/login" },
      expect.objectContaining({ action: "openEmailLinkIfAvailable", urlContains: "journal-ojs.example" }),
      { action: "authenticateWithAssignedCredentials", timeoutMs: 60_000 }
    ]));
    expect(JSON.stringify(schema)).not.toMatch(/"action":"(?:fill|click|solveCaptcha)"/);
    expect(validateScenarioSchema(schema!)).toEqual([]);
  });

  it("rejects a partial or non-register extended WoWonder contract", () => {
    const contract = {
      kind: "wowonder_extended_v1",
      formSelector: "form#register",
      usernameSelector: "#username",
      emailSelector: "#email",
      firstNameSelector: "#first_name",
      lastNameSelector: "#last_name",
      passwordSelector: "#password",
      passwordConfirmationSelector: "#confirm_password",
      birthdaySelector: "#birthday",
      relationshipSelector: "#relationship",
      aboutSelector: "#about",
      schoolSelector: "#school",
      workingSelector: "#working",
      genderSelector: "#gender",
      avatarSelector: "#register_avatar",
      coverSelector: "#register_cover",
      termsSelector: "#accept_terms",
      locationButtonSelector: "#vev-register-location-btn",
      locationStatusSelector: "#vev-register-location-status",
      latitudeSelector: "#register_lat",
      longitudeSelector: "#register_lng",
      accuracySelector: "#register_accuracy",
      locationSourceSelector: "#register_location_source",
      submitSelector: "#sign_submit"
    };
    const input = (registrationUrl: string, extendedRegistration: Record<string, unknown>) => ({
      registrationMap: {
        registrationUrl,
        fields: {
          email: { selector: "#email", source: "detected" },
          password: { selector: "#password", source: "detected" }
        },
        extendedRegistration
      }
    });

    expect(buildRegistrationProbeSchemaFromAnalysis(input("https://social.example/register", { ...contract, coverSelector: undefined }))).toBeNull();
    expect(buildRegistrationProbeSchemaFromAnalysis(input("https://social.example/account/register", contract))).toBeNull();
  });

  it("uses an observed stable submit id when the intake map has no form-id evidence", () => {
    const schema = buildRegistrationProbeSchemaFromAnalysis({
      registrationMap: {
        version: 1,
        registrationUrl: "https://site.example/signup",
        fields: {
          email: { selector: "input[name='email']", source: "detected" },
          password: { selector: "input[name='password']", source: "detected" },
          passwordConfirmation: { selector: "input[name='passwordConfirmation']", source: "detected" }
        },
        submit: { selector: "#submit-signup", evidence: ["Create your account"] }
      }
    });

    expect(schema).toBeTruthy();
    expect(JSON.stringify(schema)).toContain("form:has(#submit-signup)");
    expect(JSON.stringify(schema)).toContain('\"selector\":\"#submit-signup\"');
    expect(JSON.stringify(schema)).not.toContain("targetUrl");
    expect(validateScenarioSchema(schema)).toEqual([]);
  });

  it("fills an exact last-name field for first-name based WoWonder registration forms", () => {
    const schema = buildRegistrationProbeSchemaFromAnalysis({
      registrationMap: {
        version: 1,
        registrationUrl: "https://social.example/register",
        fields: {
          email: { selector: "input[name='email']", source: "detected" },
          password: { selector: "input[name='password']", source: "detected" },
          username: { selector: "input[name='first_name']", source: "detected" }
        },
        submit: { evidence: ["form id=register"] }
      }
    });

    expect(schema?.steps).toEqual(expect.arrayContaining([
      {
        action: "fillIfVisible",
        selector: "form#register input[name='last_name']",
        value: "{{uniqueProfileName}}",
        timeoutMs: 2_000
      }
    ]));
    expect(validateScenarioSchema(schema!)).toEqual([]);
  });

  it("resumes a CAPTCHA-created read-blog account from email without resubmitting registration", () => {
    const schema = buildRegistrationProbeSchemaFromAnalysis({
      registrationProbe: {
        status: "failed",
        reason: "CAPTCHA blocks registration completion",
        errorType: "captcha",
        stage: "playwright_steps:13:registrationCheckpoint",
        assignedUsername: "verified-user",
        screenshotPath: "/app/artifacts/job/screenshot.png"
      },
      registrationMap: {
        version: 1,
        registrationUrl: "https://social.example/register",
        fields: {
          email: { selector: "input[name='email']", source: "detected" },
          password: { selector: "input[name='password']", source: "detected" }
        },
        discoveredEntryLinks: [
          { url: "https://social.example/read-blog/3124", evidence: "linkbuilding_workbook_public_example" }
        ]
      }
    });

    expect(schema).toMatchObject({
      probeOnly: true,
      registrationAdapter: "captcha_registration_email_confirmation_resume_v1"
    });
    expect(schema?.steps).toEqual(expect.arrayContaining([
      expect.objectContaining({ action: "goto", url: "https://social.example/welcome" }),
      expect.objectContaining({ action: "completeWoWonderEmailActivation", activationPath: "/user-activation" })
    ]));
    expect(JSON.stringify(schema)).not.toContain('"action":"fill"');
    expect(JSON.stringify(schema)).not.toContain('"action":"click"');
    expect(validateScenarioSchema(schema!)).toEqual([]);
  });

  it("keeps a controlled recovery cancellation on the password-recovery path", () => {
    const schema = buildRegistrationProbeSchemaFromAnalysis({
      registrationProbe: {
        status: "failed",
        reason: "Controlled retry cancelled before submit after recovery state mismatch",
        errorType: "manual_review",
        stage: "controlled_recovery_state_guard",
        registrationAdapter: "wowonder_extended_registration_v1",
        assignedUsername: "verified-user"
      },
      registrationMap: {
        registrationUrl: "https://social.example/register",
        fields: {
          email: { selector: "input[name='email']", source: "detected" },
          password: { selector: "input[name='password']", source: "detected" }
        },
        discoveredEntryLinks: [
          { url: "https://social.example/read-blog/3124", evidence: "linkbuilding_workbook_public_example" }
        ]
      }
    });

    expect(schema).toMatchObject({ registrationAdapter: "captcha_registration_email_confirmation_resume_v1" });
    expect(schema?.steps).toEqual(expect.arrayContaining([
      expect.objectContaining({ action: "goto", url: "https://social.example/forgot-password" }),
      expect.objectContaining({ action: "completeWoWonderPasswordRecovery" })
    ]));
    expect(JSON.stringify(schema)).not.toContain('"action":"fill"');
    expect(validateScenarioSchema(schema!)).toEqual([]);
  });

  it("does not fall back to fresh registration after an unknown recovery failure", () => {
    expect(buildRegistrationProbeSchemaFromAnalysis({
      registrationProbe: {
        status: "failed",
        reason: "Unexpected recovery state",
        errorType: "manual_review",
        stage: "playwright_steps:2:completeWoWonderPasswordRecovery",
        registrationAdapter: "captcha_registration_email_confirmation_resume_v1",
        assignedUsername: "verified-user",
        screenshotPath: "/app/artifacts/job/screenshot.png"
      },
      registrationMap: {
        registrationUrl: "https://social.example/register",
        fields: {
          email: { selector: "input[name='email']", source: "detected" },
          password: { selector: "input[name='password']", source: "detected" }
        },
        submit: { evidence: ["form id=register"] },
        discoveredEntryLinks: [{ url: "https://social.example/read-blog/3124" }]
      }
    })).toBeNull();
  });

  it("retries only password recovery after its localized success signal was missed", () => {
    const schema = buildRegistrationProbeSchemaFromAnalysis({
      registrationProbe: {
        status: "failed",
        reason: "WoWonder password recovery request was not accepted",
        errorType: "validation",
        stage: "playwright_steps:2:completeWoWonderPasswordRecovery",
        registrationAdapter: "captcha_registration_email_confirmation_resume_v1",
        assignedUsername: "verified-user",
        screenshotPath: "/app/artifacts/job/screenshot.png"
      },
      registrationMap: {
        registrationUrl: "https://social.example/register",
        fields: {
          email: { selector: "input[name='email']", source: "detected" },
          password: { selector: "input[name='password']", source: "detected" }
        },
        discoveredEntryLinks: [{ url: "https://social.example/read-blog/3124" }]
      }
    });

    expect(schema).toMatchObject({ registrationAdapter: "captcha_registration_email_confirmation_resume_v1" });
    expect(schema?.steps).toEqual(expect.arrayContaining([expect.objectContaining({ action: "completeWoWonderPasswordRecovery" })]));
    expect(JSON.stringify(schema)).not.toContain('"action":"fill"');
  });

  it("resumes a CAPTCHA registration that reached the cookie-cleared login check", () => {
    const schema = buildRegistrationProbeSchemaFromAnalysis({
      registrationProbe: {
        status: "failed",
        reason: "CAPTCHA blocks authenticated mapping",
        errorType: "captcha",
        stage: "playwright_steps:14:verifyFreshAuthenticatedSession",
        assignedUsername: "verified-user",
        screenshotPath: "/app/artifacts/job/screenshot.png"
      },
      registrationMap: {
        version: 1,
        registrationUrl: "https://social.example/register",
        fields: {
          email: { selector: "input[name='email']", source: "detected" },
          password: { selector: "input[name='password']", source: "detected" }
        },
        discoveredEntryLinks: [
          { url: "https://social.example/read-blog/3124", evidence: "linkbuilding_workbook_public_example" }
        ]
      }
    });

    expect(schema).toMatchObject({
      probeOnly: true,
      registrationAdapter: "captcha_registration_fresh_login_resume_v1"
    });
    expect((schema?.steps as Array<{ action: string }>).map((step) => step.action)).toEqual([
      "goto",
      "verifyFreshAuthenticatedSession",
      "saveCurrentUrl",
      "capturePostRegistrationEvidence",
      "screenshot"
    ]);
    expect(JSON.stringify(schema)).not.toContain('"action":"fill"');
    expect(JSON.stringify(schema)).not.toContain('"action":"click"');
    expect(JSON.stringify(schema)).not.toContain('"action":"solveCaptcha"');
    expect(validateScenarioSchema(schema!)).toEqual([]);
  });

  it("keeps using fresh-login recovery after an intermediate recovery failure", () => {
    const schema = buildRegistrationProbeSchemaFromAnalysis({
      registrationProbe: {
        status: "failed",
        reason: "No usable login form for authenticated mapping",
        errorType: "auth",
        stage: "playwright_steps:2:verifyFreshAuthenticatedSession",
        screenshotPath: "/app/artifacts/job/screenshot.png",
        assignedUsername: "verified-user",
        registrationAdapter: "captcha_registration_fresh_login_resume_v1"
      },
      registrationMap: {
        version: 1,
        registrationUrl: "https://social.example/register",
        fields: {
          email: { selector: "input[name='email']", source: "detected" },
          password: { selector: "input[name='password']", source: "detected" }
        },
        discoveredEntryLinks: [
          { url: "https://social.example/read-blog/3124", evidence: "linkbuilding_workbook_public_example" }
        ]
      }
    });

    expect(schema).toMatchObject({ registrationAdapter: "captcha_registration_fresh_login_resume_v1" });
    expect((schema?.steps as Array<{ action: string }>).map((step) => step.action)).toEqual([
      "goto",
      "verifyFreshAuthenticatedSession",
      "saveCurrentUrl",
      "capturePostRegistrationEvidence",
      "screenshot"
    ]);
    expect(JSON.stringify(schema)).not.toMatch(/"action":"(?:fill|click|solveCaptcha)"/);
    expect(validateScenarioSchema(schema!)).toEqual([]);
  });

  it("starts fresh-login recovery when duplicate Login controls blocked the cookie-cleared check", () => {
    const schema = buildRegistrationProbeSchemaFromAnalysis({
      registrationProbe: {
        status: "failed",
        reason: "No usable login form for authenticated mapping",
        errorType: "auth",
        stage: "playwright_steps:14:verifyFreshAuthenticatedSession",
        screenshotPath: "/app/artifacts/job/screenshot.png",
        assignedUsername: "verified-user"
      },
      registrationMap: {
        version: 1,
        registrationUrl: "https://social.example/register",
        fields: {
          email: { selector: "input[name='email']", source: "detected" },
          password: { selector: "input[name='password']", source: "detected" }
        },
        discoveredEntryLinks: [
          { url: "https://social.example/read-blog/3124", evidence: "linkbuilding_workbook_public_example" }
        ]
      }
    });

    expect(schema).toMatchObject({ registrationAdapter: "captcha_registration_fresh_login_resume_v1" });
    expect(JSON.stringify(schema)).not.toMatch(/"action":"(?:fill|click|solveCaptcha)"/);
    expect(validateScenarioSchema(schema!)).toEqual([]);
  });

  it("switches a completed password recovery to a cookie-cleared fresh login", () => {
    const schema = buildRegistrationProbeSchemaFromAnalysis({
      registrationProbe: {
        status: "failed",
        reason: "WoWonder password recovery did not expose a usable login form",
        errorType: "auth",
        stage: "playwright_steps:2:completeWoWonderPasswordRecovery",
        screenshotPath: "/app/artifacts/job/screenshot.png",
        assignedUsername: "verified-user",
        registrationAdapter: "captcha_registration_email_confirmation_resume_v1"
      },
      registrationMap: {
        version: 1,
        registrationUrl: "https://social.example/register",
        fields: {
          email: { selector: "input[name='email']", source: "detected" },
          password: { selector: "input[name='password']", source: "detected" }
        },
        discoveredEntryLinks: [
          { url: "https://social.example/read-blog/3124", evidence: "linkbuilding_workbook_public_example" }
        ]
      }
    });

    expect(schema).toMatchObject({ registrationAdapter: "captcha_registration_fresh_login_resume_v1" });
    expect(schema?.steps).toEqual(expect.arrayContaining([
      expect.objectContaining({ action: "goto", url: "https://social.example/welcome" }),
      expect.objectContaining({ action: "verifyFreshAuthenticatedSession" })
    ]));
    expect(JSON.stringify(schema)).not.toContain("completeWoWonderPasswordRecovery");
    expect(validateScenarioSchema(schema!)).toEqual([]);
  });

  it("switches a confirmed fresh-login inactive account to WoWonder e-mail activation", () => {
    const schema = buildRegistrationProbeSchemaFromAnalysis({
      registrationProbe: {
        status: "failed",
        reason: "Authenticated mapping credentials were rejected",
        errorType: "auth",
        stage: "playwright_steps:2:verifyFreshAuthenticatedSession",
        screenshotPath: "/app/artifacts/job/screenshot.png",
        assignedUsername: "verified-user",
        registrationAdapter: "captcha_registration_fresh_login_resume_v1"
      },
      registrationMap: {
        version: 1,
        registrationUrl: "https://social.example/register",
        fields: {
          email: { selector: "input[name='email']", source: "detected" },
          password: { selector: "input[name='password']", source: "detected" }
        },
        discoveredEntryLinks: [
          { url: "https://social.example/read-blog/3124", evidence: "linkbuilding_workbook_public_example" }
        ]
      }
    });

    expect(schema).toMatchObject({ registrationAdapter: "captcha_registration_email_confirmation_resume_v1" });
    expect((schema?.steps as Array<{ action: string }>).map((step) => step.action)).toContain("completeWoWonderEmailActivation");
    expect(JSON.stringify(schema)).not.toMatch(/"action":"(?:fill|solveCaptcha)"/);
    expect(validateScenarioSchema(schema!)).toEqual([]);
  });

  it("resumes e-mail activation after a fresh registration reached login before activation", () => {
    const schema = buildRegistrationProbeSchemaFromAnalysis({
      registrationProbe: {
        status: "failed",
        reason: "Authenticated mapping credentials were rejected",
        errorType: "auth",
        stage: "playwright_steps:15:verifyFreshAuthenticatedSession",
        screenshotPath: "/app/artifacts/job/screenshot.png",
        assignedUsername: "verified-user"
      },
      registrationMap: {
        version: 1,
        registrationUrl: "https://social.example/register",
        fields: {
          email: { selector: "input[name='email']", source: "detected" },
          password: { selector: "input[name='password']", source: "detected" }
        },
        discoveredEntryLinks: [
          { url: "https://social.example/read-blog/3124", evidence: "linkbuilding_workbook_public_example" }
        ]
      }
    });

    expect(schema).toMatchObject({ registrationAdapter: "captcha_registration_email_confirmation_resume_v1" });
    expect((schema?.steps as Array<{ action: string }>).map((step) => step.action)).toContain("completeWoWonderEmailActivation");
    expect(schema?.steps).toEqual(expect.arrayContaining([
      expect.objectContaining({
        action: "openEmailLinkIfAvailable",
        urlContains: "social.example",
        lookbackMs: 86_400_000,
        open: true
      })
    ]));
    expect(JSON.stringify(schema)).not.toMatch(/"action":"(?:fill|click|solveCaptcha)"/);
    expect(validateScenarioSchema(schema!)).toEqual([]);
  });

  it("retries the bounded WoWonder code activation after the first email-resume login was still inactive", () => {
    const schema = buildRegistrationProbeSchemaFromAnalysis({
      registrationProbe: {
        status: "failed",
        reason: "Login after registration was not confirmed",
        errorType: "auth",
        stage: "playwright_steps:1:registrationCheckpoint",
        assignedUsername: "verified-user",
        screenshotPath: "/app/artifacts/job/screenshot.png"
      },
      registrationMap: {
        version: 1,
        registrationUrl: "https://social.example/register",
        fields: {
          email: { selector: "input[name='email']", source: "detected" },
          password: { selector: "input[name='password']", source: "detected" }
        },
        discoveredEntryLinks: [
          { url: "https://social.example/read-blog/3124", evidence: "linkbuilding_workbook_public_example" }
        ]
      }
    });

    expect(schema).toMatchObject({ registrationAdapter: "captcha_registration_email_confirmation_resume_v1" });
    expect(schema?.steps).toEqual(expect.arrayContaining([
      expect.objectContaining({ action: "completeWoWonderEmailActivation", fromContains: "social.example" })
    ]));
    expect(validateScenarioSchema(schema!)).toEqual([]);
  });

  it("resumes a legacy WoWonder account that stopped at required email confirmation", () => {
    const schema = buildRegistrationProbeSchemaFromAnalysis({
      registrationProbe: {
        status: "failed",
        reason: "Email confirmation is required before registration can continue",
        errorType: "auth",
        stage: "playwright_steps:14:registrationCheckpoint",
        assignedUsername: "verified-user",
        screenshotPath: "/app/artifacts/job/screenshot.png"
      },
      registrationMap: {
        version: 1,
        registrationUrl: "https://social.example/register",
        fields: {
          email: { selector: "input[name='email']", source: "detected" },
          password: { selector: "input[name='password']", source: "detected" }
        },
        discoveredEntryLinks: [
          { url: "https://social.example/read-blog/3124", evidence: "linkbuilding_workbook_public_example" }
        ]
      }
    });

    expect(schema).toMatchObject({
      probeOnly: true,
      registrationAdapter: "captcha_registration_email_confirmation_resume_v1"
    });
    expect(schema?.steps).toEqual(expect.arrayContaining([
      expect.objectContaining({ action: "goto", url: "https://social.example/welcome" }),
      expect.objectContaining({ action: "completeWoWonderEmailActivation", activationPath: "/user-activation" })
    ]));
    expect(JSON.stringify(schema)).not.toContain('"action":"fill"');
    expect(JSON.stringify(schema)).not.toContain('"action":"click"');
    expect(validateScenarioSchema(schema!)).toEqual([]);
  });

  it("keeps the WoWonder recovery adapter when the historical activation link fell outside the default mailbox window", () => {
    const schema = buildRegistrationProbeSchemaFromAnalysis({
      registrationProbe: {
        status: "failed",
        reason: "Magic link not found",
        errorType: "timeout",
        stage: "playwright_steps:1:waitForEmailLink",
        assignedUsername: "verified-user",
        screenshotPath: "/app/artifacts/job/screenshot.png"
      },
      registrationMap: {
        version: 1,
        registrationUrl: "https://social.example/register",
        fields: {
          email: { selector: "input[name='email']", source: "detected" },
          password: { selector: "input[name='password']", source: "detected" }
        },
        discoveredEntryLinks: [
          { url: "https://social.example/read-blog/3124", evidence: "linkbuilding_workbook_public_example" }
        ]
      }
    });

    expect(schema?.steps).toEqual(expect.arrayContaining([
      expect.objectContaining({ action: "goto", url: "https://social.example/welcome" })
    ]));
    expect(validateScenarioSchema(schema!)).toEqual([]);
  });

  it("keeps the WoWonder recovery adapter after a non-activation URL from the same email was rejected", () => {
    const schema = buildRegistrationProbeSchemaFromAnalysis({
      registrationProbe: {
        status: "failed",
        reason: "WoWonder activation link did not open the expected same-site path",
        errorType: "manual_review",
        stage: "playwright_steps:2:completeWoWonderEmailActivation",
        assignedUsername: "verified-user",
        screenshotPath: "/app/artifacts/job/screenshot.png"
      },
      registrationMap: {
        version: 1,
        registrationUrl: "https://social.example/register",
        fields: {
          email: { selector: "input[name='email']", source: "detected" },
          password: { selector: "input[name='password']", source: "detected" }
        },
        discoveredEntryLinks: [
          { url: "https://social.example/read-blog/3124", evidence: "linkbuilding_workbook_public_example" }
        ]
      }
    });

    expect(schema).toMatchObject({ registrationAdapter: "captcha_registration_email_confirmation_resume_v1" });
    expect(validateScenarioSchema(schema!)).toEqual([]);
  });

  it("keeps the WoWonder recovery adapter when pre-activation login masks the account as invalid", () => {
    const schema = buildRegistrationProbeSchemaFromAnalysis({
      registrationProbe: {
        status: "failed",
        reason: "WoWonder assigned login did not open the expected activation path",
        errorType: "auth",
        stage: "playwright_steps:2:completeWoWonderEmailActivation",
        assignedUsername: "verified-user",
        screenshotPath: "/app/artifacts/job/screenshot.png",
        registrationAdapter: "captcha_registration_email_confirmation_resume_v1"
      },
      registrationMap: {
        version: 1,
        registrationUrl: "https://social.example/register",
        fields: {
          email: { selector: "input[name='email']", source: "detected" },
          password: { selector: "input[name='password']", source: "detected" }
        },
        discoveredEntryLinks: [
          { url: "https://social.example/read-blog/3124", evidence: "linkbuilding_workbook_public_example" }
        ]
      }
    });

    expect(schema).toMatchObject({ registrationAdapter: "captcha_registration_email_confirmation_resume_v1" });
    expect(schema?.steps).toEqual(expect.arrayContaining([
      expect.objectContaining({ action: "goto", url: "https://social.example/forgot-password" }),
      expect.objectContaining({ action: "completeWoWonderPasswordRecovery", fromContains: "social.example" })
    ]));
    expect(JSON.stringify(schema)).not.toContain("openEmailLinkIfAvailable");
    expect(validateScenarioSchema(schema!)).toEqual([]);
  });

  it("keeps exact password recovery after its CAPTCHA was deferred", () => {
    const schema = buildRegistrationProbeSchemaFromAnalysis({
      registrationProbe: {
        status: "failed",
        reason: "CAPTCHA blocks WoWonder password recovery",
        errorType: "captcha",
        stage: "playwright_steps:2:completeWoWonderPasswordRecovery",
        assignedUsername: "verified-user",
        screenshotPath: "/app/artifacts/job/screenshot.png",
        registrationAdapter: "captcha_registration_email_confirmation_resume_v1"
      },
      registrationMap: {
        version: 1,
        registrationUrl: "https://social.example/register",
        fields: {
          email: { selector: "input[name='email']", source: "detected" },
          password: { selector: "input[name='password']", source: "detected" }
        },
        discoveredEntryLinks: [
          { url: "https://social.example/read-blog/3124", evidence: "linkbuilding_workbook_public_example" }
        ]
      }
    });

    expect(schema?.steps).toEqual(expect.arrayContaining([
      expect.objectContaining({ action: "completeWoWonderPasswordRecovery" })
    ]));
    expect(validateScenarioSchema(schema!)).toEqual([]);
  });

  it("keeps exact password recovery after mapping a nonstandard reset form", () => {
    const schema = buildRegistrationProbeSchemaFromAnalysis({
      registrationProbe: {
        status: "failed",
        reason: "Exact WoWonder password reset form was not ready",
        errorType: "manual_review",
        stage: "playwright_steps:2:completeWoWonderPasswordRecovery",
        assignedUsername: "verified-user",
        screenshotPath: "/app/artifacts/job/screenshot.png",
        registrationAdapter: "captcha_registration_email_confirmation_resume_v1"
      },
      registrationMap: {
        version: 1,
        registrationUrl: "https://social.example/register",
        fields: {
          email: { selector: "input[name='email']", source: "detected" },
          password: { selector: "input[name='password']", source: "detected" }
        },
        discoveredEntryLinks: [
          { url: "https://social.example/read-blog/3124", evidence: "linkbuilding_workbook_public_example" }
        ]
      }
    });

    expect(schema?.steps).toEqual(expect.arrayContaining([
      expect.objectContaining({ action: "completeWoWonderPasswordRecovery" })
    ]));
    expect(validateScenarioSchema(schema!)).toEqual([]);
  });

  it("keeps the WoWonder recovery adapter after detecting link delivery instead of a numeric-code form", () => {
    const schema = buildRegistrationProbeSchemaFromAnalysis({
      registrationProbe: {
        status: "failed",
        reason: "WoWonder activation-code input did not appear",
        errorType: "validation",
        stage: "playwright_steps:2:completeWoWonderEmailActivation",
        assignedUsername: "verified-user",
        screenshotPath: "/app/artifacts/job/screenshot.png"
      },
      registrationMap: {
        version: 1,
        registrationUrl: "https://social.example/register",
        fields: {
          email: { selector: "input[name='email']", source: "detected" },
          password: { selector: "input[name='password']", source: "detected" }
        },
        discoveredEntryLinks: [
          { url: "https://social.example/read-blog/3124", evidence: "linkbuilding_workbook_public_example" }
        ]
      }
    });

    expect(schema).toMatchObject({ registrationAdapter: "captcha_registration_email_confirmation_resume_v1" });
    expect(validateScenarioSchema(schema!)).toEqual([]);
  });

  it("scopes a broad submit control to an observed same-origin registration action", () => {
    const schema = buildRegistrationProbeSchemaFromAnalysis({
      registrationMap: {
        registrationUrl: "https://site.example/register",
        fields: {
          email: { selector: "#email", source: "detected" },
          password: { selector: "#password", source: "detected" }
        },
        submit: { selector: "button[type='submit']", evidence: ["form action=https://site.example/register"] }
      }
    });

    expect(schema).toBeTruthy();
    expect(JSON.stringify(schema)).toContain("form[action$='\\/register']".replace("\\/", "/"));
    expect(JSON.stringify(schema)).toContain("form[action$='\\/register'] button[type='submit']".replace("\\/", "/"));
    expect(validateScenarioSchema(schema)).toEqual([]);
  });

  it("uses the stable NewsPortalA form structure instead of rotated identity field names", () => {
    const schema = buildRegistrationProbeSchemaFromAnalysis({
      registrationMap: {
        version: 1,
        registrationUrl: "https://news-fixture-a.example/signup?rotating-token=1",
        fields: {
          email: { selector: "input[name='eml']", source: "detected" },
          password: { selector: "input[name='e0$rotated-password']", source: "detected" }
        },
        submit: {
          selector: "input[type='submit']",
          evidence: ["form action=https://news-fixture-a.example/signup"]
        }
      }
    });

    expect(schema).toMatchObject({ probeOnly: true, registrationAdapter: "news_portal_a_dynamic_form_v1" });
    expect(JSON.stringify(schema)).toContain("#foo");
    expect(JSON.stringify(schema)).toContain("input[type='password'] >> nth=1");
    expect(JSON.stringify(schema)).toContain("select[name='doby']");
    expect(JSON.stringify(schema)).toContain("waitForEmailLink");
    expect(JSON.stringify(schema)).not.toContain("rotated-password");
    expect(JSON.stringify(schema)).not.toContain("bio");
    expect(JSON.stringify(schema)).not.toContain("picture");
    expect(validateScenarioSchema(schema)).toEqual([]);
  });

  it("uses the exact codeforuma image CAPTCHA and e-mail code forms", () => {
    const schema = buildRegistrationProbeSchemaFromAnalysis({
      registrationMap: {
        version: 1,
        registrationUrl: "https://code-fixture-a.example/user/access.cgi?w=signup",
        fields: {
          email: { selector: "input[name='email']", source: "detected" },
          password: { selector: "input[name='pass']", source: "detected" },
          passwordConfirmation: { selector: "input[name='pass2']", source: "detected" }
        },
        submit: { selector: "input[type='submit']", evidence: ["form action=/user/access.cgi"] }
      }
    });

    expect(schema).toMatchObject({ probeOnly: true, registrationAdapter: "codeforuma_image_captcha_email_code_v1" });
    expect(JSON.stringify(schema)).toContain("solveImageCaptcha");
    expect(JSON.stringify(schema)).toContain("token.do?token=");
    expect(JSON.stringify(schema)).toContain("fillEmailVerificationCode");
    expect(JSON.stringify(schema)).toContain("w=signup2");
    expect(JSON.stringify(schema)).not.toContain("{{targetUrl}}");
    expect(validateScenarioSchema(schema)).toEqual([]);
  });

  it("builds an exact Discuz image-CAPTCHA adapter from the public-space contract", () => {
    const schema = buildRegistrationProbeSchemaFromAnalysis(exactDiscuzAnalysis());

    expect(schema).toMatchObject({ probeOnly: true, registrationAdapter: "discuz_image_captcha_v1" });
    expect(schema?.steps).toEqual(expect.arrayContaining([
      expect.objectContaining({ action: "manualReviewIfSelector", selector: expect.stringContaining("input[name='secanswer']") }),
      expect.objectContaining({
        action: "fill",
        selector: expect.stringContaining("input[type='text'][required][maxlength='15'][autocomplete='off']"),
        value: "{{uniqueUsername}}"
      }),
      expect.objectContaining({
        action: "solveImageCaptcha",
        imageSelector: expect.stringContaining("misc.php?mod=seccode"),
        responseSelector: expect.stringContaining("input[name='seccodeverify']"),
        optional: true
      }),
      { action: "goto", url: "https://forum-discuz.example/" },
      { action: "verifyFreshAuthenticatedSession", startUrl: "https://forum-discuz.example/", timeoutMs: 60_000 }
    ]));
    expect(JSON.stringify(schema)).not.toContain("{{targetUrl}}");
    const steps = schema?.steps as Array<Record<string, unknown>>;
    const pointOfNoReturn = steps.findIndex((step) => step.action === "solveImageCaptcha");
    expect(pointOfNoReturn).toBeGreaterThan(0);
    expect((schema?.retryPolicy as { nonRetryableStages?: string[] }).nonRetryableStages).toEqual(
      steps.slice(pointOfNoReturn).map((_, offset) => `playwright_steps:${pointOfNoReturn + offset + 1}:*`)
    );
    expect(validateScenarioSchema(schema)).toEqual([]);

    const registerInow = exactDiscuzAnalysis();
    registerInow.registrationMap.registrationUrl = "https://media-fixture-c.example/member.php?mod=registerinow";
    registerInow.registrationMap.submit.evidence[2] = "form action=member.php?mod=registerinow";
    registerInow.registrationMap.discoveredEntryLinks[0].url = "https://media-fixture-c.example/space-uid-3361768.html";
    expect(buildRegistrationProbeSchemaFromAnalysis(registerInow)).toMatchObject({
      registrationAdapter: "discuz_image_captcha_v1"
    });
  });

  it("does not apply Discuz registration logic without exact same-site public profile and form evidence", () => {
    const crossHost = exactDiscuzAnalysis();
    crossHost.registrationMap.discoveredEntryLinks[0].url = "https://attacker.example/home.php?mod=space&uid=42";
    expect(buildRegistrationProbeSchemaFromAnalysis(crossHost)?.registrationAdapter).not.toBe("discuz_image_captcha_v1");

    const missingForm = exactDiscuzAnalysis();
    missingForm.registrationMap.submit.evidence = ["form id=registerform"];
    expect(buildRegistrationProbeSchemaFromAnalysis(missingForm)?.registrationAdapter).not.toBe("discuz_image_captcha_v1");
  });

  it("resumes an exact Discuz account without re-submitting registration or CAPTCHA", () => {
    const schema = buildRegistrationProbeSchemaFromAnalysis(exactDiscuzAnalysis({
      status: "failed",
      registrationAdapter: "discuz_image_captcha_v1",
      reason: "CAPTCHA blocks authenticated mapping login",
      errorType: "captcha",
      stage: "playwright_steps:16:verifyFreshAuthenticatedSession"
    }));

    expect(schema).toMatchObject({ probeOnly: true, registrationAdapter: "discuz_fresh_login_resume_v1" });
    expect(schema?.steps).toEqual(expect.arrayContaining([
      { action: "goto", url: "https://forum-discuz.example/" },
      {
        action: "verifyFreshAuthenticatedSession",
        startUrl: "https://forum-discuz.example/",
        timeoutMs: 120_000,
        allowLoginCaptcha: true,
        captchaProvider: "capmonster"
      },
      { action: "goto", url: "https://forum-discuz.example/home.php?mod=spacecp&ac=profile&op=base" },
      { action: "verifyAuthenticatedMappingSession", timeoutMs: 15_000 }
    ]));
    expect(JSON.stringify(schema)).not.toMatch(/"action":"(?:fill|click|solveImageCaptcha|registrationCheckpoint)"/);
    expect(validateScenarioSchema(schema)).toEqual([]);

    expect(buildRegistrationProbeSchemaFromAnalysis(exactDiscuzAnalysis({
      status: "failed",
      registrationAdapter: "discuz_image_captcha_v1",
      reason: "Registration checkpoint navigation failed",
      errorType: "network",
      stage: "playwright_steps:14:registrationCheckpoint"
    }))).toMatchObject({ registrationAdapter: "discuz_fresh_login_resume_v1" });

    expect(buildRegistrationProbeSchemaFromAnalysis(exactDiscuzAnalysis({
      status: "failed",
      registrationAdapter: "discuz_fresh_login_resume_v1",
      errorType: "auth",
      stage: "playwright_steps:1:verifyFreshAuthenticatedSession"
    }))).toBeNull();
  });

  it("builds one exact DLE registration adapter for workbook-backed public profiles", () => {
    const schema = buildRegistrationProbeSchemaFromAnalysis({
      registrationMap: {
        version: 1,
        registrationUrl: "https://board-dle.example/index.php?do=register",
        fields: {
          email: { selector: "input[name='email']", source: "detected" },
          password: { selector: "input[name='password1']", source: "detected" },
          passwordConfirmation: { selector: "input[name='password2']", source: "detected" },
          username: { selector: "input[name='name']", source: "detected" }
        },
        submit: {
          selector: "button[name='submit']",
          evidence: ["form id=registration", "form name=registration"]
        },
        discoveredEntryLinks: [
          { url: "https://board-dle.example/user/example/", evidence: "linkbuilding_workbook_public_example" }
        ]
      }
    });

    expect(schema).toMatchObject({ probeOnly: true, registrationAdapter: "dle_image_captcha_v1" });
    expect(JSON.stringify(schema)).toContain("acceptDleRegistrationRulesIfPresent");
    expect(JSON.stringify(schema)).toContain("engine/modules/antibot");
    expect(JSON.stringify(schema)).toContain("input[name='sec_code']");
    expect(schema?.steps).toEqual(expect.arrayContaining([
      { action: "goto", url: "https://board-dle.example/" },
      { action: "verifyFreshAuthenticatedSession", startUrl: "https://board-dle.example/", timeoutMs: 60_000 }
    ]));
    expect(JSON.stringify(schema)).not.toContain("{{targetUrl}}");
    expect(validateScenarioSchema(schema)).toEqual([]);
  });

  it("does not apply the DLE adapter without an exact form and workbook public-profile contract", () => {
    const schema = buildRegistrationProbeSchemaFromAnalysis({
      registrationMap: {
        registrationUrl: "https://example.com/index.php?do=register",
        fields: {
          email: { selector: "input[name='email']" },
          password: { selector: "input[name='password1']" },
          passwordConfirmation: { selector: "input[name='password2']" },
          username: { selector: "input[name='name']" }
        },
        submit: { selector: "button[name='submit']", evidence: ["form id=registration"] }
      }
    });

    expect(JSON.stringify(schema)).not.toContain("dle_image_captcha_v1");
  });

  it("resumes a created DLE account from a fresh home-page login without another CAPTCHA", () => {
    const schema = buildRegistrationProbeSchemaFromAnalysis({
      registrationProbe: {
        status: "failed",
        registrationAdapter: "dle_image_captcha_v1",
        reason: "No usable login form for authenticated mapping",
        errorType: "auth",
        stage: "playwright_steps:12:verifyFreshAuthenticatedSession",
        screenshotPath: "/app/artifacts/job/screenshot.png",
        assignedUsername: "assigned-user"
      },
      registrationMap: {
        version: 1,
        registrationUrl: "https://board-dle.example/index.php?do=register",
        fields: {
          email: { selector: "input[name='email']", source: "detected" },
          password: { selector: "input[name='password1']", source: "detected" },
          passwordConfirmation: { selector: "input[name='password2']", source: "detected" },
          username: { selector: "input[name='name']", source: "detected" }
        },
        submit: {
          selector: "button[name='submit']",
          evidence: ["form id=registration", "form name=registration"]
        },
        discoveredEntryLinks: [
          { url: "https://board-dle.example/user/example/", evidence: "linkbuilding_workbook_public_example" }
        ]
      }
    });

    expect(schema).toMatchObject({ probeOnly: true, registrationAdapter: "dle_fresh_login_resume_v1" });
    expect(JSON.stringify(schema)).toContain("verifyFreshAuthenticatedSession");
    expect(JSON.stringify(schema)).not.toContain("authenticateWithAssignedCredentials");
    expect(JSON.stringify(schema)).not.toContain("registrationCheckpoint");
    expect(JSON.stringify(schema)).toContain("https://board-dle.example/");
    expect(JSON.stringify(schema)).not.toContain("solveImageCaptcha");
    expect(JSON.stringify(schema)).not.toContain("{{targetUrl}}");
    expect(validateScenarioSchema(schema)).toEqual([]);
  });

  it("recovers a DLE checkpoint false-negative through assigned-account login and exact own-profile mapping only", () => {
    const schema = buildRegistrationProbeSchemaFromAnalysis({
      registrationProbe: {
        status: "failed",
        registrationAdapter: "dle_image_captcha_v1",
        reason: "Registration form is still present after submission",
        errorType: "validation",
        stage: "playwright_steps:11:registrationCheckpoint",
        assignedUsername: "assigned-user"
      },
      registrationMap: {
        version: 1,
        registrationUrl: "https://portal-fixture-b.example/index.php?do=register",
        fields: {
          email: { selector: "input[name='email']", source: "detected" },
          password: { selector: "input[name='password1']", source: "detected" },
          passwordConfirmation: { selector: "input[name='password2']", source: "detected" },
          username: { selector: "input[name='name']", source: "detected" }
        },
        submit: {
          selector: "input[name='submit']",
          evidence: ["form id=registration", "form name=registration"]
        },
        discoveredEntryLinks: [
          { url: "http://portal-fixture-b.example/user/workbook-owner/", evidence: "linkbuilding_workbook_public_example" }
        ]
      }
    });

    expect(schema).toMatchObject({ probeOnly: true, registrationAdapter: "dle_fresh_login_resume_v1" });
    expect(schema?.steps).toEqual(expect.arrayContaining([
      { action: "goto", url: "https://portal-fixture-b.example/" },
      { action: "verifyFreshAuthenticatedSession", startUrl: "https://portal-fixture-b.example/", timeoutMs: 60_000 },
      { action: "goto", url: "https://portal-fixture-b.example/user/assigned-user/" },
      { action: "openDleProfileEdit", timeoutMs: 10_000 },
      { action: "verifyAuthenticatedMappingSession", timeoutMs: 15_000 },
      { action: "capturePostRegistrationEvidence", maxFields: 40 }
    ]));
    expect(JSON.stringify(schema)).not.toMatch(/"action":"(?:authenticateWithAssignedCredentials|registrationCheckpoint|fill|click|solveCaptcha|solveImageCaptcha|submitDleRegistration)"/);
    expect(JSON.stringify(schema)).not.toContain("index.php?do=register");
    expect(validateScenarioSchema(schema)).toEqual([]);
  });

  it("accepts only the explicit www alias in either direction for DLE owner-profile evidence", () => {
    const analysis = (registrationHost: string, workbookHost: string) => ({
      registrationProbe: {
        status: "failed",
        registrationAdapter: "dle_image_captcha_v1",
        reason: "Registration completion could not be confirmed",
        errorType: "validation",
        stage: "playwright_steps:11:registrationCheckpoint",
        assignedUsername: "assigned-user"
      },
      registrationMap: {
        registrationUrl: `https://${registrationHost}/index.php?do=register`,
        fields: {
          email: { selector: "input[name='email']", source: "detected" },
          password: { selector: "input[name='password1']", source: "detected" },
          passwordConfirmation: { selector: "input[name='password2']", source: "detected" },
          username: { selector: "input[name='name']", source: "detected" }
        },
        submit: {
          selector: "input[name='submit']",
          evidence: ["form id=registration", "form name=registration"]
        },
        discoveredEntryLinks: [
          { url: `https://${workbookHost}/user/workbook-owner/`, evidence: "linkbuilding_workbook_public_example" }
        ]
      }
    });

    expect(buildRegistrationProbeSchemaFromAnalysis(analysis("portal-fixture-b.example", "portal-fixture-b.example"))?.steps)
      .toContainEqual({ action: "goto", url: "https://portal-fixture-b.example/user/assigned-user/" });
    expect(buildRegistrationProbeSchemaFromAnalysis(analysis("portal-fixture-b.example", "portal-fixture-b.example"))?.steps)
      .toContainEqual({ action: "goto", url: "https://portal-fixture-b.example/user/assigned-user/" });
    expect(buildRegistrationProbeSchemaFromAnalysis(analysis("portal-fixture-b.example", "www2.portal-fixture-b.example"))).toBeNull();
  });

  it("does not classify a rejected DLE form as a checkpoint false-negative", () => {
    const analysis = (diagnostics: Record<string, unknown>) => ({
      registrationProbe: {
        status: "failed",
        registrationAdapter: "dle_image_captcha_v1",
        reason: "Registration form is still present after submission",
        errorType: "validation",
        stage: "playwright_steps:11:registrationCheckpoint",
        assignedUsername: "assigned-user",
        ...diagnostics
      },
      registrationMap: {
        registrationUrl: "https://portal-fixture-b.example/index.php?do=register",
        fields: {
          email: { selector: "input[name='email']", source: "detected" },
          password: { selector: "input[name='password1']", source: "detected" },
          passwordConfirmation: { selector: "input[name='password2']", source: "detected" },
          username: { selector: "input[name='name']", source: "detected" }
        },
        submit: { selector: "input[name='submit']", evidence: ["form id=registration", "form name=registration"] },
        discoveredEntryLinks: [
          { url: "https://portal-fixture-b.example/user/example/", evidence: "linkbuilding_workbook_public_example" }
        ]
      }
    });

    expect(buildRegistrationProbeSchemaFromAnalysis(analysis({ validationMessages: ["Username is already taken"] }))).toBeNull();
    expect(buildRegistrationProbeSchemaFromAnalysis(analysis({ context: { checkpoint: { invalidFields: ["sec_code"] } } }))).toBeNull();
    expect(buildRegistrationProbeSchemaFromAnalysis(analysis({ evidence: { runtime: { validationMessages: ["Invalid CAPTCHA"] } } }))).toBeNull();
  });

  it("does not recover or re-register a DLE checkpoint false-negative without exact same-site assigned-profile evidence", () => {
    const checkpointAnalysis = (assignedUsername: string | undefined, workbookUrl: string) => ({
      registrationProbe: {
        status: "failed",
        registrationAdapter: "dle_image_captcha_v1",
        reason: "Registration completion could not be confirmed",
        errorType: "validation",
        stage: "playwright_steps:11:registrationCheckpoint",
        assignedUsername
      },
      registrationMap: {
        registrationUrl: "https://portal-fixture-b.example/index.php?do=register",
        fields: {
          email: { selector: "input[name='email']", source: "detected" },
          password: { selector: "input[name='password1']", source: "detected" },
          passwordConfirmation: { selector: "input[name='password2']", source: "detected" },
          username: { selector: "input[name='name']", source: "detected" }
        },
        submit: {
          selector: "input[name='submit']",
          evidence: ["form id=registration", "form name=registration"]
        },
        discoveredEntryLinks: [
          { url: workbookUrl, evidence: "linkbuilding_workbook_public_example" }
        ]
      }
    });

    expect(buildRegistrationProbeSchemaFromAnalysis(checkpointAnalysis(undefined, "https://portal-fixture-b.example/user/example/"))).toBeNull();
    expect(buildRegistrationProbeSchemaFromAnalysis(checkpointAnalysis("assigned-user", "https://external.example/user/example/"))).toBeNull();
    expect(buildRegistrationProbeSchemaFromAnalysis(checkpointAnalysis("assigned-user", "https://portal-fixture-b.example/members/example/"))).toBeNull();
  });

  it("never falls back to DLE registration after a login-only recovery fails", () => {
    expect(buildRegistrationProbeSchemaFromAnalysis({
      registrationProbe: {
        status: "failed",
        registrationAdapter: "dle_fresh_login_resume_v1",
        reason: "Authenticated mapping credentials were rejected",
        errorType: "auth",
        stage: "playwright_steps:2:verifyFreshAuthenticatedSession",
        assignedUsername: "assigned-user"
      },
      registrationMap: {
        registrationUrl: "https://portal-fixture-b.example/index.php?do=register",
        fields: {
          email: { selector: "input[name='email']", source: "detected" },
          password: { selector: "input[name='password1']", source: "detected" },
          passwordConfirmation: { selector: "input[name='password2']", source: "detected" },
          username: { selector: "input[name='name']", source: "detected" }
        },
        submit: {
          selector: "input[name='submit']",
          evidence: ["form id=registration", "form name=registration"]
        },
        discoveredEntryLinks: [
          { url: "https://portal-fixture-b.example/user/example/", evidence: "linkbuilding_workbook_public_example" }
        ]
      }
    })).toBeNull();
  });

  it("resumes a created NewsPortalA account at email confirmation without submitting the form again", () => {
    const schema = buildRegistrationProbeSchemaFromAnalysis({
      registrationProbe: {
        status: "failed",
        reason: "Magic link not found",
        stage: "playwright_steps:17:waitForEmailLink",
        assignedUsername: "danielharperei2dkypw"
      },
      registrationMap: {
        registrationUrl: "https://news-fixture-a.example/signup?rotating-token=1",
        fields: {
          email: { selector: "input[name='eml']", source: "detected" },
          password: { selector: "input[name='rotated-password']", source: "detected" }
        },
        submit: { evidence: ["form action=https://news-fixture-a.example/signup"] }
      }
    });

    expect(schema).toMatchObject({ probeOnly: true, registrationAdapter: "news_portal_a_email_confirmation_resume_v1" });
    expect(JSON.stringify(schema)).toContain('"timeoutMs":600000');
    expect(JSON.stringify(schema)).not.toContain('"action":"fill"');
    expect(JSON.stringify(schema)).not.toContain('"action":"click"');
    expect(validateScenarioSchema(schema)).toEqual([]);
  });

  it("builds a registration-only phpBB2 adapter for a verified public website profile", () => {
    const schema = buildRegistrationProbeSchemaFromAnalysis({
      registrationMap: {
        version: 1,
        registrationUrl: "http://board-phpbb2.example/profile.php?mode=register&agreed=true&sid=stale-session",
        fields: {
          email: { selector: "input[name='email']", source: "detected" },
          password: { selector: "input[name='new_password']", source: "detected" },
          passwordConfirmation: { selector: "input[name='password_confirm']", source: "detected" },
          username: { selector: "input[name='username']", source: "detected" },
          link: { selector: "input[name='website']", source: "detected" }
        },
        submit: {
          selector: "input[name='submit']",
          evidence: ["form action=profile.php?sid=dynamic-session"]
        },
        discoveredEntryLinks: [
          { url: "http://board-phpbb2.example/profile.php?mode=viewprofile&u=138543", evidence: "workbook" }
        ]
      }
    });

    expect(schema).toMatchObject({ probeOnly: true, registrationAdapter: "phpbb2_image_captcha_v1" });
    expect(JSON.stringify(schema)).toContain("solveImageCaptcha");
    expect(JSON.stringify(schema)).toContain("confirm_code");
    expect(JSON.stringify(schema)).not.toContain("stale-session");
    expect(JSON.stringify(schema)).not.toContain("{{targetUrl}}");
    expect(JSON.stringify(schema)).not.toContain("input[name='website']");
    expect(validateScenarioSchema(schema)).toEqual([]);
  });

  it("rechecks a generic account by fresh login after the submitted form disappeared", () => {
    const schema = buildRegistrationProbeSchemaFromAnalysis({
      registrationProbe: {
        status: "failed",
        reason: "Registration completion could not be confirmed",
        errorType: "validation",
        stage: "playwright_steps:11:registrationCheckpoint",
        screenshotPath: "/app/artifacts/job/screenshot.png",
        assignedUsername: "neutralaccount"
      },
      registrationMap: {
        version: 1,
        registrationUrl: "https://example.com/register",
        fields: {
          email: { selector: "input[name='user[email]']", source: "detected" },
          password: { selector: "input[name='user[password]']", source: "detected" }
        },
        submit: { selector: "button[type='submit']", evidence: ["form action=/register"] }
      }
    });

    expect(schema).toMatchObject({ probeOnly: true, registrationAdapter: "generic_fresh_login_resume_v1" });
    expect(JSON.stringify(schema)).toContain("verifyFreshAuthenticatedSession");
    expect(JSON.stringify(schema)).not.toContain('"action":"fill"');
    expect(JSON.stringify(schema)).not.toContain('"action":"click"');
    expect(validateScenarioSchema(schema)).toEqual([]);
  });

  it("performs one read-only login check when the registration form remained after submit", () => {
    const schema = buildRegistrationProbeSchemaFromAnalysis({
      registrationProbe: {
        status: "failed",
        reason: "Registration form is still present after submission",
        errorType: "validation",
        stage: "playwright_steps:11:registrationCheckpoint",
        screenshotPath: "/app/artifacts/job/screenshot.png",
        assignedUsername: "neutralaccount"
      },
      registrationMap: {
        registrationUrl: "https://example.com/register",
        fields: {
          email: { selector: "input[name='email']", source: "detected" },
          password: { selector: "input[name='password']", source: "detected" }
        },
        submit: { selector: "button[type='submit']", evidence: ["form action=/register"] }
      }
    });

    expect(schema).toMatchObject({ registrationAdapter: "generic_fresh_login_resume_v1" });
    expect(JSON.stringify(schema)).not.toContain('"action":"fill"');
    expect(JSON.stringify(schema)).not.toContain('"action":"click"');
    expect(validateScenarioSchema(schema)).toEqual([]);
  });

  it("does not loop a generic fresh-login resume when no login form exists", () => {
    const schema = buildRegistrationProbeSchemaFromAnalysis({
      registrationProbe: {
        status: "failed",
        registrationAdapter: "generic_fresh_login_resume_v1",
        reason: "No usable login form for authenticated mapping",
        errorType: "auth",
        stage: "playwright_steps:2:verifyFreshAuthenticatedSession",
        screenshotPath: "/app/artifacts/job/screenshot.png"
      },
      registrationMap: {
        registrationUrl: "https://example.com/register",
        fields: {
          email: { selector: "input[name='email']", source: "detected" },
          password: { selector: "input[name='password']", source: "detected" }
        },
        submit: { selector: "button[type='submit']", evidence: ["form action=/register"] }
      }
    });

    expect(schema).toBeNull();
  });

  it("resumes a missing generic login form only through a persisted exact observed contract", () => {
    const exactLogin = {
      version: 1,
      kind: "authenticated_login_observed_v1",
      loginEntryUrl: "https://example.com/account/login",
      observedUrl: "https://example.com/account/login",
      observedAt: "2026-07-18T12:00:00.000Z",
      formSelector: "form#member-login",
      formAction: "https://example.com/account/login",
      identifierSelector: "input#member-id",
      identifierKind: "username_or_email",
      passwordSelector: "input#member-password",
      submitSelector: "#member-submit"
    };
    const schema = buildRegistrationProbeSchemaFromAnalysis({
      registrationProbe: {
        status: "failed",
        registrationAdapter: "generic_fresh_login_resume_v1",
        reason: "No usable login form for authenticated mapping",
        errorType: "auth",
        stage: "playwright_steps:2:verifyFreshAuthenticatedSession",
        screenshotPath: "/app/artifacts/job/screenshot.png"
      },
      registrationMap: {
        registrationUrl: "https://example.com/register",
        authenticatedLogin: exactLogin
      }
    });

    expect(schema).toMatchObject({ probeOnly: true, registrationAdapter: "generic_fresh_login_resume_v1" });
    expect(schema?.steps).toEqual(expect.arrayContaining([
      { action: "goto", url: exactLogin.loginEntryUrl },
      expect.objectContaining({
        action: "verifyFreshAuthenticatedSession",
        startUrl: exactLogin.loginEntryUrl,
        authenticatedLoginContract: exactLogin
      })
    ]));
    expect(JSON.stringify(schema)).not.toMatch(/"action":"(?:fill|click|authenticateWithAssignedCredentials)"/);
    expect(validateScenarioSchema(schema)).toEqual([]);
  });

  it("does not compile an exact login retry from a malformed or cross-origin persisted contract", () => {
    const schema = buildRegistrationProbeSchemaFromAnalysis({
      registrationProbe: {
        status: "failed",
        registrationAdapter: "generic_fresh_login_resume_v1",
        reason: "No usable login form for authenticated mapping",
        errorType: "auth",
        stage: "playwright_steps:2:verifyFreshAuthenticatedSession",
        screenshotPath: "/app/artifacts/job/screenshot.png"
      },
      registrationMap: {
        registrationUrl: "https://example.com/register",
        authenticatedLogin: {
          version: 1,
          kind: "authenticated_login_observed_v1",
          loginEntryUrl: "https://example.com/login",
          observedUrl: "https://attacker.example/login",
          observedAt: "2026-07-18T12:00:00.000Z",
          formSelector: "form#member-login",
          formAction: "https://attacker.example/login",
          identifierSelector: "input#member-id",
          identifierKind: "username",
          passwordSelector: "input#member-password",
          submitSelector: "#member-submit"
        }
      }
    });

    expect(schema).toBeNull();
  });

  it("accepts a stable observed form name and an exact matching query action", () => {
    const schema = buildRegistrationProbeSchemaFromAnalysis({
      registrationMap: {
        registrationUrl: "https://example.com/signup/registration?r=%2Fnext",
        fields: {
          email: { selector: "input[name='email']", source: "detected" },
          password: { selector: "input[name='password']", source: "detected" }
        },
        submit: {
          selector: "button[type='submit']",
          evidence: [
            "form name=registrationForm",
            "form action=/signup/registration?r=%2Fnext"
          ]
        }
      }
    });

    expect(schema).not.toBeNull();
    expect(JSON.stringify(schema)).toContain("form[name='registrationForm']");
    expect(validateScenarioSchema(schema)).toEqual([]);
  });

  it("keeps the observed registration page as the entry URL for exact same-origin form actions", () => {
    const schema = buildRegistrationProbeSchemaFromAnalysis({
      registrationMap: {
        registrationUrl: "https://example.com/investor/setup/account",
        fields: {
          email: { selector: "input[name='email']", source: "detected" },
          password: { selector: "input[name='password']", source: "detected" }
        },
        submit: {
          selector: "button[type='submit']",
          evidence: ["form action=https://example.com/user/signup"]
        }
      }
    });

    expect(schema).not.toBeNull();
    expect(JSON.stringify(schema)).toContain("form[action='https://example.com/user/signup']");
    expect(schema?.steps).toEqual(expect.arrayContaining([
      { action: "goto", url: "https://example.com/investor/setup/account" },
      {
        action: "fill",
        selector: "form[action='https://example.com/user/signup'] input[name='email']",
        value: "{{email}}"
      }
    ]));
    expect(validateScenarioSchema(schema)).toEqual([]);
  });

  it("does not fill an email confirmation selector with the account password", () => {
    const schema = buildRegistrationProbeSchemaFromAnalysis({
      registrationMap: {
        registrationUrl: "https://example.com/user/register",
        fields: {
          email: { selector: "input[name='reg_user[username]']", source: "detected" },
          password: { selector: "input[name='reg_user[password]']", source: "detected" },
          passwordConfirmation: { selector: "input[name='reg_user[email_confirm]']", source: "detected" }
        },
        submit: {
          selector: "#register",
          evidence: ["form id=register_form", "form action=/user/register"]
        }
      }
    });

    expect(schema).not.toBeNull();
    expect(JSON.stringify(schema)).not.toContain("reg_user[email_confirm]");
    expect(validateScenarioSchema(schema)).toEqual([]);
  });

  it("continues the generic fresh-login resume after a login CAPTCHA", () => {
    const schema = buildRegistrationProbeSchemaFromAnalysis({
      registrationProbe: {
        status: "failed",
        registrationAdapter: "generic_fresh_login_resume_v1",
        reason: "CAPTCHA blocks authenticated mapping",
        errorType: "captcha",
        stage: "playwright_steps:2:verifyFreshAuthenticatedSession",
        screenshotPath: "/app/artifacts/job/screenshot.png",
        assignedUsername: "neutralaccount"
      },
      registrationMap: {
        registrationUrl: "https://example.com/register",
        fields: {
          email: { selector: "input[name='email']", source: "detected" },
          password: { selector: "input[name='password']", source: "detected" }
        },
        submit: { selector: "button[type='submit']", evidence: ["form action=/register"] }
      }
    });

    expect(schema).toMatchObject({ registrationAdapter: "generic_fresh_login_resume_v1" });
    expect(JSON.stringify(schema)).not.toContain('"action":"fill"');
    expect(validateScenarioSchema(schema)).toEqual([]);
  });

  it("checks email confirmation before retrying a rejected generic fresh login", () => {
    const schema = buildRegistrationProbeSchemaFromAnalysis({
      registrationProbe: {
        status: "failed",
        registrationAdapter: "generic_fresh_login_resume_v1",
        reason: "Authenticated mapping login was not confirmed",
        errorType: "auth",
        stage: "playwright_steps:2:verifyFreshAuthenticatedSession",
        screenshotPath: "/app/artifacts/job/screenshot.png",
        assignedUsername: "neutralaccount"
      },
      registrationMap: {
        registrationUrl: "https://example.com/register",
        fields: {
          email: { selector: "input[name='email']", source: "detected" },
          password: { selector: "input[name='password']", source: "detected" }
        },
        submit: { selector: "button[type='submit']", evidence: ["form action=/register"] }
      }
    });

    expect(schema).toMatchObject({ registrationAdapter: "generic_fresh_login_resume_v1" });
    expect(schema?.steps).toEqual(expect.arrayContaining([
      expect.objectContaining({ action: "openEmailLinkIfAvailable", urlContains: "example.com", open: true })
    ]));
    expect(validateScenarioSchema(schema)).toEqual([]);
  });

  it("checks email confirmation after the initial generic fresh login is not confirmed", () => {
    const schema = buildRegistrationProbeSchemaFromAnalysis({
      registrationProbe: {
        status: "failed",
        reason: "Authenticated mapping login was not confirmed",
        errorType: "auth",
        stage: "playwright_steps:14:verifyFreshAuthenticatedSession",
        screenshotPath: "/app/artifacts/job/screenshot.png"
      },
      registrationMap: {
        registrationUrl: "https://example.com/register",
        fields: {
          email: { selector: "input[name='email']", source: "detected" },
          password: { selector: "input[name='password']", source: "detected" }
        },
        submit: { selector: "button[type='submit']", evidence: ["form id=registration"] }
      }
    });

    expect(schema).toMatchObject({ registrationAdapter: "generic_fresh_login_resume_v1" });
    expect(schema?.steps).toEqual(expect.arrayContaining([
      expect.objectContaining({ action: "openEmailLinkIfAvailable", open: true })
    ]));
    expect(validateScenarioSchema(schema)).toEqual([]);
  });

  it("allows one controlled re-registration after email confirmation still leaves credentials rejected", () => {
    const input = {
      registrationProbe: {
        status: "failed",
        registrationAdapter: "generic_fresh_login_resume_v1",
        reason: "Authenticated mapping login was not confirmed",
        errorType: "auth",
        stage: "playwright_steps:3:verifyFreshAuthenticatedSession",
        screenshotPath: "/app/artifacts/job/screenshot.png",
        assignedUsername: "neutralaccount"
      },
      registrationMap: {
        registrationUrl: "https://example.com/register",
        fields: {
          email: { selector: "input[name='email']", source: "detected" },
          password: { selector: "input[name='password']", source: "detected" }
        },
        submit: { selector: "button[type='submit']", evidence: ["form action=/register"] }
      }
    };
    const schema = buildRegistrationProbeSchemaFromAnalysis(input);

    expect(schema).toMatchObject({ probeOnly: true, registrationAdapter: "generic_registration_recovery_v1" });
    expect(JSON.stringify(schema)).toContain('"action":"click"');
    expect(validateScenarioSchema(schema)).toEqual([]);

    expect(buildRegistrationProbeSchemaFromAnalysis({
      ...input,
      registrationProbe: {
        ...input.registrationProbe,
        registrationAdapter: "generic_registration_recovery_v1"
      }
    })).toBeNull();
  });

  it("checks whether phpBB2 created the account before its broken mailer failed", () => {
    const schema = buildRegistrationProbeSchemaFromAnalysis({
      registrationProbe: {
        status: "failed",
        reason: "Registration completion could not be confirmed",
        stage: "playwright_steps:10:registrationCheckpoint",
        assignedUsername: "milesfoster6n7ulgqd"
      },
      phpBb2Recovery: { serverErrorCode: "phpbb_emailer_failure" },
      registrationMap: {
        registrationUrl: "http://board-phpbb2.example/profile.php?mode=register&agreed=true&sid=stale-session",
        fields: {
          email: { selector: "input[name='email']", source: "detected" },
          password: { selector: "input[name='new_password']", source: "detected" },
          passwordConfirmation: { selector: "input[name='password_confirm']", source: "detected" },
          username: { selector: "input[name='username']", source: "detected" },
          link: { selector: "input[name='website']", source: "detected" }
        },
        submit: { selector: "input[name='submit']", evidence: ["form action=profile.php?sid=dynamic-session"] },
        discoveredEntryLinks: [{ url: "http://board-phpbb2.example/profile.php?mode=viewprofile&u=138543" }]
      }
    });

    expect(schema).toMatchObject({ probeOnly: true, registrationAdapter: "phpbb2_email_failure_login_recovery_v1" });
    expect(JSON.stringify(schema)).toContain("authenticateWithAssignedCredentials");
    expect(JSON.stringify(schema)).toContain("login.php");
    expect(JSON.stringify(schema)).not.toContain("solveImageCaptcha");
    expect(JSON.stringify(schema)).not.toContain('"action":"fill"');
    expect(validateScenarioSchema(schema)).toEqual([]);
  });

  it("supports localized phpBB2 boards installed below a path prefix", () => {
    const schema = buildRegistrationProbeSchemaFromAnalysis({
      registrationMap: {
        registrationUrl: "https://directory-fixture-b.example/phpBB2/profile.php?mode=register&agreed=true&sid=stale",
        fields: {
          email: { selector: "input[name='email']", source: "detected" },
          password: { selector: "input[name='new_password']", source: "detected" },
          passwordConfirmation: { selector: "input[name='password_confirm']", source: "detected" },
          username: { selector: "input[name='username']", source: "detected" },
          link: { selector: "input[name='website']", source: "detected" }
        },
        submit: { selector: "input[name='submit']", evidence: ["form action=profile.php"] },
        discoveredEntryLinks: [{ url: "https://directory-fixture-b.example/phpBB2/profile.php?mode=viewprofile&u=576749" }]
      }
    });

    expect(schema).toMatchObject({ registrationAdapter: "phpbb2_image_captcha_v1" });
    expect(JSON.stringify(schema)).toContain("/phpBB2/profile.php?mode=register&agreed=true");
    expect(JSON.stringify(schema)).toContain("input[name='submit'][type='submit']");
    expect(validateScenarioSchema(schema)).toEqual([]);
  });

  it("does not widen a probe to an unbounded submit selector", () => {
    expect(buildRegistrationProbeSchemaFromAnalysis({
      registrationMap: {
        registrationUrl: "https://site.example/signup",
        fields: {
          email: { selector: "#email", source: "detected" },
          password: { selector: "#password", source: "detected" }
        },
        submit: { selector: "button[type='submit']", evidence: ["Create your account"] }
      }
    })).toBeNull();
  });

  it("rejects a login form reached through a nominal registration URL", () => {
    expect(buildRegistrationProbeSchemaFromAnalysis({
      registrationMap: {
        registrationUrl: "https://site.example/account/register",
        fields: {
          email: { selector: "input[name='loginEmail']", source: "detected" },
          password: { selector: "input[name='loginPassword']", source: "detected" }
        },
        submit: {
          selector: "input[name='submit']",
          evidence: ["form id=login-form", "Username or Email Password Remember Me I forget my password"]
        }
      }
    })).toBeNull();
  });
});
