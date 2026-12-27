import { describe, expect, it } from "vitest";
import {
  siteCandidateAdmissionMetadataChanged,
  withSiteCandidateAdmissionMetadata
} from "./site-candidate-admission-metadata";

describe("site candidate staged admission metadata", () => {
  it("persists engine, fingerprint and adapter while admitting registration without post-auth fields", () => {
    const analysis = withSiteCandidateAdmissionMetadata({
      registrationMap: {
        mode: "registration",
        registrationUrl: "https://forum.example/register",
        fields: {
          email: { selector: "#email", source: "detected" },
          password: { selector: "#password", source: "detected" },
          description: { selector: "textarea", source: "fallback" },
          link: { selector: "input[type=url]", source: "fallback" }
        },
        submit: { evidence: ["form id=register"] },
        blockers: [
          { type: "missing_description" },
          { type: "missing_link" }
        ]
      },
      capabilities: { registrationFormDetected: true }
    }, {
      siteUrl: "https://forum.example/",
      discoveryEngine: "phpBB"
    });

    expect(analysis.admission).toMatchObject({
      engine: "phpbb",
      engineSource: "discovery",
      fingerprint: expect.any(String),
      registrationAdapter: "generic_exact_registration_v1",
      stage: "registration_probe",
      registration: { ready: true, reasons: [] },
      authenticatedPlacement: { exactMappingReady: false, permissionRequiredAtQueue: true }
    });
  });

  it("preserves a persisted discovery engine when a later coordinator pass has no discovery join", () => {
    const first = withSiteCandidateAdmissionMetadata({
      registrationMap: { mode: "unknown", fields: {}, blockers: [] }
    }, {
      siteUrl: "https://forum.example/",
      discoveryEngine: "xenforo"
    });

    const second = withSiteCandidateAdmissionMetadata(first, {
      siteUrl: "https://forum.example/"
    });

    expect(second.admission).toMatchObject({
      engine: "xenforo",
      engineSource: "discovery"
    });
    expect(second.admission).toEqual(first.admission);
  });

  it("does not treat PostgreSQL JSONB key reordering as stale metadata", () => {
    expect(siteCandidateAdmissionMetadataChanged(
      { admission: { version: 1, engine: "xenforo", registration: { ready: true, reasons: [] } } },
      { admission: { registration: { reasons: [], ready: true }, engine: "xenforo", version: 1 } }
    )).toBe(false);
  });

  it("does not mark a production write ready from fallback placement selectors", () => {
    const analysis = withSiteCandidateAdmissionMetadata({
      registrationProbe: { status: "registered", registrationAdapter: "generic_exact_registration_v1" },
      registrationMap: {
        mode: "registration",
        registrationUrl: "https://site.example/register",
        fields: {
          email: { selector: "#email", source: "detected" },
          password: { selector: "#password", source: "detected" },
          description: { selector: "textarea", source: "fallback" },
          link: { selector: "input[type=url]", source: "fallback" }
        },
        submit: { evidence: ["form id=register"] },
        blockers: []
      }
    }, { siteUrl: "https://site.example/" });

    expect(analysis.admission).toMatchObject({
      stage: "authenticated_mapping",
      authenticatedPlacement: { exactMappingReady: false, canaryMode: null }
    });
  });

  it("does not mark CAPTCHA registration ready without a typed solver action", () => {
    const analysis = withSiteCandidateAdmissionMetadata({
      registrationMap: {
        mode: "registration",
        registrationUrl: "https://captcha.example/register",
        fields: {
          email: { selector: "#email", source: "detected" },
          password: { selector: "#password", source: "detected" }
        },
        submit: { evidence: ["form id=register"] },
        blockers: [{ type: "captcha" }]
      },
      capabilities: { registrationFormDetected: true, captchaDetected: true }
    }, {
      siteUrl: "https://captcha.example/",
      siteRequiresCaptcha: true
    });

    expect(analysis.admission.registration).toMatchObject({
      ready: false,
      readyWithoutCaptcha: false,
      readyWithCaptcha: false,
      requiresCaptcha: true,
      reasons: ["registration_stage:captcha_not_approved"],
      reasonsWithCaptcha: ["registration_stage:captcha_solver_missing"]
    });
  });

  it("marks CAPTCHA registration ready when its exact schema contains a typed image solver", () => {
    const analysis = withSiteCandidateAdmissionMetadata({
      registrationMap: {
        mode: "registration",
        registrationUrl: "https://forum.example/phpBB2/profile.php?mode=register&agreed=true&sid=stale",
        fields: {
          email: { selector: "input[name='email']", source: "detected" },
          password: { selector: "input[name='new_password']", source: "detected" },
          passwordConfirmation: { selector: "input[name='password_confirm']", source: "detected" },
          username: { selector: "input[name='username']", source: "detected" },
          link: { selector: "input[name='website']", source: "detected" }
        },
        submit: {
          selector: "input[name='submit']",
          evidence: ["form action=profile.php?sid=dynamic"]
        },
        discoveredEntryLinks: [
          { url: "https://forum.example/phpBB2/profile.php?mode=viewprofile&u=42", evidence: "workbook" }
        ],
        blockers: [{ type: "captcha" }]
      },
      capabilities: { registrationFormDetected: true, captchaDetected: true }
    }, {
      siteUrl: "https://forum.example/phpBB2/",
      siteRequiresCaptcha: true
    });

    expect(analysis.admission.registration).toMatchObject({
      ready: false,
      readyWithoutCaptcha: false,
      readyWithCaptcha: true,
      requiresCaptcha: true,
      reasonsWithCaptcha: []
    });
  });

  it("routes an exact MyBB agreement contract through the CAPTCHA registration path before Agree", () => {
    const analysis = withSiteCandidateAdmissionMetadata(exactMybbAgreementAnalysis(), {
      siteUrl: "https://forum.example/community/"
    });

    expect(analysis.admission).toMatchObject({
      registrationAdapter: "mybb_standard_image_captcha_v1",
      registration: {
        ready: false,
        readyWithoutCaptcha: false,
        readyWithCaptcha: true,
        requiresCaptcha: true,
        reasonsWithCaptcha: []
      }
    });
  });

  it("marks the runtime-fingerprinted SortableBoard local challenge ready despite the GET-only terms interstitial", () => {
    const inputAnalysis = {
      workbookInstructionEvidence: {
        registrationUrls: ["https://board-fixture-a.example/boardforum/ucp.php?mode=register"]
      },
      registrationMap: {
        mode: "registration",
        registrationUrl: "https://board-fixture-a.example/boardforum/",
        fields: {},
        blockers: [{ type: "missing_registration_form" }]
      }
    };
    const analysis = withSiteCandidateAdmissionMetadata(inputAnalysis, {
      siteUrl: "https://board-fixture-a.example/boardforum/",
      siteRequiresCaptcha: false
    });

    expect(analysis.admission).toMatchObject({
      registrationAdapter: "phpbb3_sortable_board_sortable_captcha_v1",
      stage: "registration_probe",
      registration: {
        ready: true,
        readyWithoutCaptcha: true,
        requiresCaptcha: false,
        reasons: []
      }
    });
    expect(withSiteCandidateAdmissionMetadata(inputAnalysis, {
      siteUrl: "https://board-fixture-a.example/boardforum/",
      siteRequiresCaptcha: true
    }).admission.registration).toMatchObject({
      readyWithoutCaptcha: true,
      readyWithCaptcha: true,
      requiresCaptcha: true
    });
  });
});

function exactMybbAgreementAnalysis() {
  return {
    registrationMap: {
      mode: "registration",
      registrationUrl: "https://forum.example/community/member.php?action=register",
      fields: {
        email: { selector: "input[name='email']", source: "detected" },
        password: { selector: "input[name='password']", source: "detected" },
        passwordConfirmation: { selector: "input[name='password2']", source: "detected" },
        username: { selector: "input[name='username']", source: "detected" }
      },
      submit: {
        selector: "input[name='agree'][type='submit']",
        evidence: ["form action=member.php", "input action=register", "mybb agreement form observed"]
      },
      blockers: [],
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
    },
    capabilities: { registrationFormDetected: true, captchaDetected: false, botChallengeDetected: false }
  };
}
