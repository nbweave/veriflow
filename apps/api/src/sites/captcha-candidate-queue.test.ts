import { describe, expect, it } from "vitest";
import { summarizeCaptchaCandidateQueue } from "./captcha-candidate-queue";

const now = new Date("2026-07-17T12:00:00.000Z");

describe("CAPTCHA candidate queue report", () => {
  it("reports exact ready IDs by provider without checking provider health or creating a queue", () => {
    const report = summarizeCaptchaCandidateQueue([
      candidate("monster", captchaAnalysis(), captchaSchema("recaptcha_v2"), "phpBB"),
      candidate("enterprise", captchaAnalysis(), captchaSchema("recaptcha_v2_enterprise"), "phpBB")
    ], now);

    expect(report.counts).toEqual({
      addedCandidates: 2,
      captchaObservedCandidates: 2,
      captchaCapableCandidates: 2,
      readyForCapMonster: 2,
      readyForCapGuru: 1,
      readyForRuCaptcha: 2,
    });
    expect(report.capMonsterCandidateIds).toEqual(["enterprise", "monster"]);
    expect(report.capGuruCandidateIds).toEqual(["monster"]);
    expect(report.ruCaptchaCandidateIds).toEqual(["enterprise", "monster"]);
    expect(report.providerReady).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: "enterprise",
        engine: "phpbb",
        adapterAvailability: "generic_exact_adapter_available",
        captchaTypes: ["recaptcha_v2_enterprise"],
        preflightState: "fresh_captcha_deferred",
        providerEligibility: { capmonster: true, capguru: false, rucaptcha: true },
        reasons: expect.arrayContaining(["capguru_unsupported:recaptcha_v2_enterprise"])
      })
    ]));
  });

  it("keeps stale, adapter-less and type-unknown CAPTCHA candidates out of explicit provider IDs", () => {
    const report = summarizeCaptchaCandidateQueue([
      candidate("stale", staleCaptchaAnalysis(), captchaSchema("turnstile")),
      candidate("missing-adapter", missingAdapterAnalysis(), null),
      candidate("unknown-type", captchaAnalysis(), captchaSchema(undefined))
    ], now);

    expect(report.capMonsterCandidateIds).toEqual([]);
    expect(report.capGuruCandidateIds).toEqual([]);
    expect(report.needsFreshPreflight.map((entry) => entry.id)).toEqual(["stale"]);
    expect(report.needsExactAdapter.map((entry) => entry.id)).toEqual(["missing-adapter"]);
    expect(report.needsExplicitCaptchaType.map((entry) => entry.id)).toEqual(["unknown-type"]);
    expect(report.matrix).toEqual(expect.arrayContaining([
      expect.objectContaining({ candidateIds: ["stale"], freshPreflight: "not_fresh", route: "needs_fresh_preflight" })
    ]));
  });

  it("uses a specific family adapter when one is compiled from exact analysis", () => {
    const report = summarizeCaptchaCandidateQueue([
      candidate("mybb", mybbCaptchaAnalysis(), captchaSchema("turnstile"), "MyBB")
    ], now);

    expect(report.providerReady).toEqual([
      expect.objectContaining({
        id: "mybb",
        engine: "mybb",
        registrationAdapter: "mybb_standard_image_captcha_v1",
        adapterAvailability: "specific_exact_adapter_available",
        captchaTypes: ["image_to_text"],
        providerEligibility: { capmonster: true, capguru: true, rucaptcha: true }
      })
    ]);
  });

  it("selects only policy-compatible providers and exposes a deterministic route", () => {
    const report = summarizeCaptchaCandidateQueue([
      candidate("hcaptcha", captchaAnalysis(), captchaSchema("hcaptcha"), "WordPress"),
      candidate("enterprise", captchaAnalysis(), captchaSchema("recaptcha_v2_enterprise"), "phpBB")
    ], now);

    expect(report.capMonsterCandidateIds).toEqual(["enterprise"]);
    expect(report.capGuruCandidateIds).toEqual([]);
    expect(report.providerReady).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: "enterprise",
        providerEligibility: { capmonster: true, capguru: false, rucaptcha: true },
        providerPlan: { primaryProvider: "capmonster", fallbackProvider: "rucaptcha" },
        reasons: expect.arrayContaining(["capguru_unsupported:recaptcha_v2_enterprise"])
      })
    ]));
    expect(report.needsCompatibleProvider).toEqual([
      expect.objectContaining({
        id: "hcaptcha",
        providerEligibility: { capmonster: false, capguru: false, rucaptcha: false },
        providerPlan: { primaryProvider: null, fallbackProvider: null },
        reasons: expect.arrayContaining(["no_compatible_captcha_provider"])
      })
    ]);
  });

  it("does not call a mixed incompatible CAPTCHA contract provider-ready", () => {
    const report = summarizeCaptchaCandidateQueue([
      candidate("mixed", captchaAnalysis(), captchaSchema("hcaptcha", "recaptcha_v2_enterprise"), "phpBB")
    ], now);

    expect(report.providerReady).toEqual([]);
    expect(report.capMonsterCandidateIds).toEqual([]);
    expect(report.capGuruCandidateIds).toEqual([]);
    expect(report.needsCompatibleProvider).toEqual([
      expect.objectContaining({
        id: "mixed",
        route: "needs_compatible_provider",
        providerEligibility: { capmonster: false, capguru: false, rucaptcha: false },
        providerPlan: { primaryProvider: null, fallbackProvider: null },
        reasons: expect.arrayContaining([
          "no_compatible_captcha_provider"
        ])
      })
    ]);
  });

  it("keeps observed hCaptcha waiting for a compatible token provider", () => {
    const analysis = captchaAnalysis();
    (analysis.registrationMap as Record<string, unknown>).hcaptcha = {
      kind: "hcaptcha",
      contractVersion: "exact_registration_v1"
    };
    const report = summarizeCaptchaCandidateQueue([
      candidate("hcaptcha-manual", analysis, null, "WordPress")
    ], now);

    expect(report.needsCompatibleProvider).toEqual([
      expect.objectContaining({
        id: "hcaptcha-manual",
        adapterAvailability: "adapter_missing",
        captchaTypes: ["hcaptcha"],
        captchaTypeSource: "analysis",
        route: "needs_compatible_provider",
        providerEligibility: { capmonster: false, capguru: false, rucaptcha: false },
        providerPlan: { primaryProvider: null, fallbackProvider: null },
        reasons: expect.arrayContaining(["no_compatible_captcha_provider"])
      })
    ]);
    expect(report.needsExactAdapter).toEqual([]);
  });

  it("routes every advanced runtime kind only to CapMonster", () => {
    const kinds = [
      "cloudflare_challenge",
      "cloudflare_waiting_room",
      "geetest_v3",
      "geetest_v4",
      "datadome",
      "aws_waf",
      "funcaptcha"
    ];
    const report = summarizeCaptchaCandidateQueue(kinds.map((kind) =>
      candidate(kind, captchaAnalysis(), extendedCaptchaSchema(kind), "phpBB")
    ), now);

    expect(report.capMonsterCandidateIds).toEqual([...kinds].sort());
    expect(report.capGuruCandidateIds).toEqual([]);
    for (const entry of report.providerReady) {
      const ruCompatible = ["geetest_v3", "geetest_v4", "funcaptcha"].includes(entry.captchaTypes[0]!);
      expect(entry.providerEligibility).toEqual({ capmonster: true, capguru: false, rucaptcha: ruCompatible });
      expect(entry.providerPlan).toEqual({ primaryProvider: "capmonster", fallbackProvider: ruCompatible ? "rucaptcha" : null });
      expect(entry.reasons).toContain(`capguru_unsupported:${entry.captchaTypes[0]}`);
    }
  });

  it("does not advertise Cap.Guru for temporarily unavailable Turnstile", () => {
    const report = summarizeCaptchaCandidateQueue([
      candidate("turnstile-only", captchaAnalysis(), captchaSchema("turnstile"), "phpBB")
    ], now);
    expect(report.providerReady[0]).toMatchObject({
      providerEligibility: { capmonster: true, capguru: false, rucaptcha: true },
      providerPlan: { primaryProvider: "capmonster", fallbackProvider: "rucaptcha" },
      reasons: expect.arrayContaining(["capguru_unsupported:turnstile"])
    });
  });

  it("keeps an ambiguous challenges.cloudflare.com observation unknown instead of calling it Turnstile", () => {
    const analysis = {
      ...missingAdapterAnalysis(),
      challengeUrl: "https://challenges.cloudflare.com/cdn-cgi/challenge-platform/managed"
    };
    const report = summarizeCaptchaCandidateQueue([
      candidate("ambiguous-cloudflare", analysis, null, "phpBB")
    ], now);
    expect(report.needsExactAdapter[0]).toMatchObject({
      captchaTypes: ["unknown"],
      providerEligibility: { capmonster: false, capguru: false, rucaptcha: false }
    });
  });
});

function candidate(id: string, analysis: Record<string, unknown>, schema: unknown, engine?: string) {
  return {
    id,
    domain: `${id}.example`,
    url: `https://${id}.example/`,
    analysis,
    draftSchema: schema,
    discoveryCandidates: engine ? [{ engine }] : [],
    site: { status: "candidate", requiresCaptcha: false },
    scenario: schema ? { status: "candidate", schema } : null
  };
}

function captchaAnalysis() {
  return {
    learningPreflight: {
      version: 1,
      status: "terminal_blocked",
      checkedAt: now.toISOString(),
      score: 0,
      reason: "CAPTCHA deferred by deterministic non-CAPTCHA policy",
      signals: ["captcha"]
    },
    registrationMap: {
      mode: "registration",
      registrationUrl: "https://example.test/register",
      fields: {
        email: { selector: "input[name=email]", source: "detected" },
        password: { selector: "input[name=password]", source: "detected" }
      },
      blockers: [{ type: "captcha" }]
    },
    capabilities: { registrationFormDetected: true, captchaDetected: true }
  };
}

function staleCaptchaAnalysis() {
  return {
    ...captchaAnalysis(),
    learningPreflight: {
      ...captchaAnalysis().learningPreflight as Record<string, unknown>,
      checkedAt: "2026-06-01T00:00:00.000Z"
    }
  };
}

function missingAdapterAnalysis() {
  return {
    ...captchaAnalysis(),
    registrationMap: {
      mode: "registration",
      registrationUrl: "https://missing-adapter.example/register",
      fields: {},
      blockers: [{ type: "captcha" }]
    }
  };
}

function captchaSchema(...kinds: Array<string | undefined>) {
  return {
    kind: "playwright_steps",
    probeOnly: true,
    registrationAdapter: "generic_exact_registration_v1",
    steps: [
      { action: "goto", url: "https://example.test/register" },
      ...kinds.map((kind) => ({ action: "solveCaptcha", ...(kind ? { kind } : {}) })),
      { action: "registrationCheckpoint" },
      { action: "verifyFreshAuthenticatedSession" }
    ]
  };
}

function extendedCaptchaSchema(kind: string) {
  return {
    kind: "playwright_steps",
    probeOnly: true,
    registrationAdapter: "generic_exact_registration_v1",
    steps: [
      { action: "goto", url: "https://example.test/register" },
      { action: "solveExtendedCaptcha", kind },
      { action: "registrationCheckpoint" },
      { action: "verifyFreshAuthenticatedSession" }
    ]
  };
}

function mybbCaptchaAnalysis() {
  return {
    ...captchaAnalysis(),
    registrationMap: {
      version: 1,
      mode: "registration",
      registrationUrl: "https://mybb.example/member.php?action=register",
      submit: {
        selector: "input[name='agree'][type='submit']",
        evidence: ["form action=member.php", "input action=register", "mybb agreement form observed"]
      },
      extendedRegistration: {
        kind: "mybb_standard_image_captcha_v1",
        agreementUrl: "https://mybb.example/member.php?action=register",
        registrationFormUrl: "https://mybb.example/member.php?action=register",
        registrationUrl: "https://mybb.example/member.php?action=register",
        agreementActionUrl: "https://mybb.example/member.php",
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
      },
      fields: {
        email: { selector: "input[name=email]", source: "detected" },
        password: { selector: "input[name=password]", source: "detected" }
      },
      blockers: [{ type: "captcha" }]
    }
  };
}
