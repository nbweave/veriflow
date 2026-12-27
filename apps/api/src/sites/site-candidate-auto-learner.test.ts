import { describe, expect, it } from "vitest";
import {
  canAutoLearnCaptchaRoute,
  chooseCaptchaAutoLearnProvider,
  upgradeScenarioSchemaForCaptcha
} from "./site-candidate-auto-learner";

describe("site candidate auto learner", () => {
  it("chooses the first healthy captcha provider", () => {
    expect(
      chooseCaptchaAutoLearnProvider({
        capMonster: { provider: "capmonster", name: "CapMonster", status: "ok", balance: "10" },
        capGuru: { provider: "capguru", name: "Cap.Guru", status: "ok", balance: "20" }
      })
    ).toMatchObject({ enabled: true, provider: "capmonster" });
  });

  it("honors a healthy preferred captcha provider", () => {
    expect(
      chooseCaptchaAutoLearnProvider(
        {
          capMonster: { provider: "capmonster", name: "CapMonster", status: "ok", balance: "10" },
          capGuru: { provider: "capguru", name: "Cap.Guru", status: "ok", balance: "20" }
        },
        "capguru"
      )
    ).toMatchObject({ enabled: true, provider: "capguru" });
  });

  it("overrides an incompatible preference with a healthy compatible provider", () => {
    expect(
      chooseCaptchaAutoLearnProvider(
        {
          capMonster: { provider: "capmonster", name: "CapMonster", status: "ok", balance: "10" },
          capGuru: { provider: "capguru", name: "Cap.Guru", status: "ok", balance: "20" }
        },
        "capguru",
        ["turnstile"]
      )
    ).toMatchObject({ enabled: true, provider: "capmonster" });
  });

  it("fails closed when no healthy provider supports an advanced kind", () => {
    expect(
      chooseCaptchaAutoLearnProvider(
        {
          capMonster: { provider: "capmonster", name: "CapMonster", status: "failed" },
          capGuru: { provider: "capguru", name: "Cap.Guru", status: "ok", balance: "20" }
        },
        "capguru",
        ["datadome"]
      )
    ).toEqual({ enabled: false, reason: "No healthy CAPTCHA provider supports datadome" });
  });

  it.each([undefined, "", "0", "-1", "NaN", "Infinity"])(
    "does not auto-learn through a provider with status ok but unusable balance: %s",
    (balance) => {
      expect(
        chooseCaptchaAutoLearnProvider({
          capMonster: { provider: "capmonster", name: "CapMonster", status: "ok", balance },
          capGuru: { provider: "capguru", name: "Cap.Guru", status: "failed" }
        })
      ).toEqual({ enabled: false, reason: "No CAPTCHA provider is available" });
    }
  );

  it("falls back from a preferred provider with zero balance to a funded provider", () => {
    expect(
      chooseCaptchaAutoLearnProvider(
        {
          capMonster: { provider: "capmonster", name: "CapMonster", status: "ok", balance: "5" },
          capGuru: { provider: "capguru", name: "Cap.Guru", status: "ok", balance: "0" }
        },
        "capguru"
      )
    ).toMatchObject({ enabled: true, provider: "capmonster" });
  });

  it("allows captcha auto-learning only for captcha-only reasons and an available provider", () => {
    expect(
      canAutoLearnCaptchaRoute("captcha_review", ["registration_blocker:captcha", "strict_signal:bot_challenge"], {
        enabled: true,
        provider: "capmonster",
        reason: "available"
      })
    ).toBe(true);
    expect(
      canAutoLearnCaptchaRoute("captcha_review", ["strict_signal:captcha", "strict_signal:noindex"], {
        enabled: true,
        provider: "capmonster",
        reason: "available"
      })
    ).toBe(false);
  });

  it("replaces a captcha manual-review guard with a provider-backed solve step", () => {
    const result = upgradeScenarioSchemaForCaptcha(
      {
        kind: "playwright_steps",
        steps: [
          { action: "goto", url: "https://example.com/register" },
          {
            action: "manualReviewIfSelector",
            selector: ".cf-turnstile, [class*='captcha' i]",
            message: "CAPTCHA detected",
            errorType: "captcha"
          },
          { action: "assertPageContains", value: "{{plainUrl}}" }
        ]
      },
      "capmonster"
    );

    expect(result.changed).toBe(true);
    expect(result.schema).toMatchObject({
      kind: "playwright_steps",
      autoLearnerCaptcha: true,
      steps: [
        { action: "goto" },
        { action: "solveCaptcha", provider: "capmonster", optional: true },
        { action: "assertPageContains" }
      ]
    });
  });

  it("refuses to stamp an incompatible provider onto solveExtendedCaptcha", () => {
    const schema = {
      kind: "playwright_steps",
      steps: [
        { action: "goto", url: "https://example.com/register" },
        { action: "solveExtendedCaptcha", kind: "aws_waf" },
        { action: "assertPageContains", value: "done" }
      ]
    };
    expect(upgradeScenarioSchemaForCaptcha(schema, "capguru")).toEqual({
      schema,
      changed: false,
      blocked: true,
      reason: "captcha_provider_incompatible:capguru:aws_waf"
    });
    expect(upgradeScenarioSchemaForCaptcha(schema, "capmonster")).toMatchObject({
      changed: true,
      schema: {
        steps: expect.arrayContaining([
          expect.objectContaining({ action: "solveExtendedCaptcha", kind: "aws_waf", provider: "capmonster" })
        ])
      }
    });
  });

  it("replaces all duplicate CAPTCHA guards with one solve at the last check", () => {
    const result = upgradeScenarioSchemaForCaptcha(
      {
        kind: "playwright_steps",
        steps: [
          { action: "goto", url: "https://example.com/register" },
          { action: "manualReviewIfSelector", selector: ".captcha", message: "CAPTCHA detected", errorType: "captcha" },
          { action: "waitForSelector", selector: "body" },
          { action: "manualReviewIfSelector", selector: "[data-sitekey]", message: "CAPTCHA detected", errorType: "captcha" },
          { action: "fill", selector: "#email", value: "{{email}}" }
        ]
      },
      "capmonster"
    );

    const steps = (result.schema as { steps: Array<{ action: string }> }).steps;
    expect(steps.filter((step) => step.action === "solveCaptcha")).toHaveLength(1);
    expect(steps.some((step) => step.action === "manualReviewIfSelector")).toBe(false);
    expect(steps.map((step) => step.action)).toEqual(["goto", "waitForSelector", "solveCaptcha", "fill"]);
  });

  it("moves an existing CAPTCHA solve immediately before the registration submit", () => {
    const result = upgradeScenarioSchemaForCaptcha(
      {
        kind: "playwright_steps",
        steps: [
          { action: "goto", url: "https://example.com/register" },
          { action: "solveCaptcha", provider: "capmonster", optional: true },
          { action: "fill", selector: "#email", value: "{{email}}" },
          { action: "check", selector: "#terms", checked: true },
          { action: "click", selector: "button[type='submit']" },
          { action: "waitForTimeout", timeoutMs: 1_000 },
          { action: "registrationCheckpoint" }
        ]
      },
      "capmonster"
    );

    expect(result).toMatchObject({ changed: true, reason: "captcha_solve_positioned_before_registration_submit" });
    expect((result.schema as { steps: Array<{ action: string }> }).steps.map((step) => step.action))
      .toEqual(["goto", "fill", "check", "solveCaptcha", "click", "waitForTimeout", "registrationCheckpoint"]);
  });

  it("assigns the selected provider to an existing image CAPTCHA solve", () => {
    const result = upgradeScenarioSchemaForCaptcha({
      kind: "playwright_steps",
      probeOnly: true,
      registrationAdapter: "mybb_standard_image_captcha_v1",
      steps: [
        { action: "goto", url: "https://forum.example/member.php?action=register" },
        { action: "solveImageCaptcha", imageSelector: "img.captcha", responseSelector: "input[name=imagestring]" },
        { action: "click", selector: "input[name=regsubmit]" },
        { action: "registrationCheckpoint" },
        { action: "verifyFreshAuthenticatedSession" }
      ]
    }, "capmonster");

    expect(result).toMatchObject({ changed: true });
    expect(result.schema).toMatchObject({
      steps: expect.arrayContaining([
        expect.objectContaining({ action: "solveImageCaptcha", provider: "capmonster" })
      ])
    });
    expect(JSON.stringify(result.schema)).not.toContain("fallbackEnabled");
  });

  it("writes fallback policy to token CAPTCHA solve steps", () => {
    const result = upgradeScenarioSchemaForCaptcha(
      {
        kind: "playwright_steps",
        steps: [
          { action: "goto", url: "https://example.com/register" },
          { action: "solveCaptcha", provider: "capmonster" },
          { action: "click", selector: "button[type='submit']" }
        ]
      },
      "capmonster",
      { fallbackEnabled: false }
    );

    expect(result.schema).toMatchObject({
      steps: expect.arrayContaining([
        expect.objectContaining({ action: "solveCaptcha", provider: "capmonster", fallbackEnabled: false })
      ])
    });
  });

  it("enables provider-backed CAPTCHA for both registration submit and fresh login", () => {
    const result = upgradeScenarioSchemaForCaptcha(
      {
        kind: "playwright_steps",
        probeOnly: true,
        registrationAdapter: "generic_exact_registration_v1",
        steps: [
          { action: "goto", url: "https://example.com/register" },
          { action: "solveCaptcha", optional: true, provider: "capmonster" },
          { action: "click", selector: "button[type='submit']" },
          { action: "registrationCheckpoint" },
          { action: "verifyFreshAuthenticatedSession", timeoutMs: 30_000 }
        ]
      },
      "capmonster"
    );

    expect(result.changed).toBe(true);
    expect(result.schema).toMatchObject({
      steps: expect.arrayContaining([
        expect.objectContaining({ action: "solveCaptcha", provider: "capmonster" }),
        expect.objectContaining({
          action: "verifyFreshAuthenticatedSession",
          allowLoginCaptcha: true,
          captchaProvider: "capmonster",
          timeoutMs: 180_000
        })
      ])
    });
  });

  it("enables CAPTCHA only inside the exact fresh-login recovery action", () => {
    const result = upgradeScenarioSchemaForCaptcha(
      {
        kind: "playwright_steps",
        probeOnly: true,
        registrationAdapter: "captcha_registration_fresh_login_resume_v1",
        steps: [
          { action: "goto", url: "https://example.com/register" },
          { action: "verifyFreshAuthenticatedSession", timeoutMs: 60_000 },
          { action: "capturePostRegistrationEvidence", maxFields: 40 }
        ]
      },
      "capmonster"
    );

    expect(result).toMatchObject({ changed: true, reason: "fresh_login_captcha_provider_enabled" });
    expect(result.schema).toMatchObject({
      autoLearnerCaptcha: true,
      steps: [
        { action: "goto" },
        {
          action: "verifyFreshAuthenticatedSession",
          allowLoginCaptcha: true,
          captchaProvider: "capmonster",
          timeoutMs: 180_000
        },
        { action: "capturePostRegistrationEvidence" }
      ]
    });
    expect(JSON.stringify(result.schema)).not.toContain('"action":"solveCaptcha"');
  });

  it("enables login CAPTCHA inside a generic fresh-login resume", () => {
    const result = upgradeScenarioSchemaForCaptcha(
      {
        kind: "playwright_steps",
        probeOnly: true,
        registrationAdapter: "generic_fresh_login_resume_v1",
        steps: [
          { action: "goto", url: "https://example.com/register" },
          { action: "verifyFreshAuthenticatedSession", timeoutMs: 120_000 },
          { action: "capturePostRegistrationEvidence" }
        ]
      },
      "capmonster"
    );

    expect(result).toMatchObject({ changed: true, reason: "fresh_login_captcha_provider_enabled" });
    expect(result.schema).toMatchObject({
      steps: [
        { action: "goto" },
        { action: "verifyFreshAuthenticatedSession", allowLoginCaptcha: true, captchaProvider: "capmonster", timeoutMs: 180_000 },
        { action: "capturePostRegistrationEvidence" }
      ]
    });
  });

  it("enables CAPTCHA only inside exact WoWonder password recovery", () => {
    const result = upgradeScenarioSchemaForCaptcha(
      {
        kind: "playwright_steps",
        probeOnly: true,
        registrationAdapter: "captcha_registration_email_confirmation_resume_v1",
        steps: [
          { action: "goto", url: "https://example.com/forgot-password" },
          { action: "completeWoWonderPasswordRecovery", timeoutMs: 180_000 },
          { action: "registrationCheckpoint", registrationUrl: "https://example.com/register" },
          { action: "verifyFreshAuthenticatedSession" },
          { action: "capturePostRegistrationEvidence" }
        ]
      },
      "capmonster"
    );

    expect(result).toMatchObject({ changed: true, reason: "password_recovery_captcha_provider_enabled" });
    expect(result.schema).toMatchObject({
      autoLearnerCaptcha: true,
      steps: [
        { action: "goto" },
        { action: "completeWoWonderPasswordRecovery", captchaProvider: "capmonster", timeoutMs: 300_000 },
        { action: "registrationCheckpoint" },
        { action: "verifyFreshAuthenticatedSession" },
        { action: "capturePostRegistrationEvidence" }
      ]
    });
    expect(JSON.stringify(result.schema)).not.toContain('"action":"solveCaptcha"');
  });
});
