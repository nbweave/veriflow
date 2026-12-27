import { describe, expect, it } from "vitest";
import { registrationProbeRequiresCaptcha } from "./registration-probe-admission";

describe("registration probe CAPTCHA admission", () => {
  it("treats the exact MyBB agreement contract as CAPTCHA-required before its form is opened", () => {
    expect(registrationProbeRequiresCaptcha({
      site: { requiresCaptcha: false },
      analysis: {
        registrationMap: {
          extendedRegistration: { kind: "mybb_standard_image_captcha_v1" },
          blockers: []
        },
        capabilities: { captchaDetected: false, botChallengeDetected: false }
      }
    })).toBe(true);
  });

  it("does not promote a near-match extended contract to CAPTCHA admission", () => {
    expect(registrationProbeRequiresCaptcha({
      site: { requiresCaptcha: false },
      analysis: {
        registrationMap: {
          extendedRegistration: { kind: "mybb_standard_v1" },
          blockers: []
        },
        capabilities: { captchaDetected: false, botChallengeDetected: false }
      }
    })).toBe(false);
  });

  it("requires paid CAPTCHA admission for the exact phpBB3 visual-confirmation control", () => {
    expect(registrationProbeRequiresCaptcha({
      site: { requiresCaptcha: false },
      analysis: {
        registrationMap: {
          submit: { selector: "input[name='refresh_vc']" },
          blockers: []
        },
        capabilities: { captchaDetected: false, botChallengeDetected: false }
      }
    })).toBe(true);
  });

  it("does not require a provider for a normal phpBB3 submit control", () => {
    expect(registrationProbeRequiresCaptcha({
      site: { requiresCaptcha: false },
      analysis: {
        registrationMap: {
          submit: { selector: "input[name='submit']" },
          blockers: []
        },
        capabilities: { captchaDetected: false, botChallengeDetected: false }
      }
    })).toBe(false);
  });
});
