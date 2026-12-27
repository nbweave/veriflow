import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_ADVANCED_CAPTCHA_USER_AGENT, loadConfig } from "./config";

describe("worker browser pool config", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("opts into resource diagnostics with an exact JS path", () => {
    vi.stubEnv("WORKER_CALLBACK_TOKEN", "test-token");
    vi.stubEnv("VNEXT_CAPTCHA_RESOURCE_DIAGNOSTIC_PATH", "");
    expect(loadConfig().captchaResourceDiagnosticPath).toBeUndefined();
    vi.stubEnv("VNEXT_CAPTCHA_RESOURCE_DIAGNOSTIC_PATH", "/plugins/captcha/captcha.js");
    expect(loadConfig()).toMatchObject({ captchaResourceDiagnosticPath: "/plugins/captcha/captcha.js" });
    vi.stubEnv("VNEXT_CAPTCHA_RESOURCE_DIAGNOSTIC_PATH", "");
    expect(loadConfig().captchaResourceDiagnosticPath).toBeUndefined();
  });

  it.each(["https://site.test/captcha.js", "//site.test/captcha.js", "/captcha.js?key=secret", "/captcha.js#fragment", "/a/../captcha.js", "/%2e%2e/captcha.js", "/captcha.json", "/captcha\\x.js"])("rejects diagnostic path %s before any worker starts", (path) => {
    vi.stubEnv("WORKER_CALLBACK_TOKEN", "test-token");
    vi.stubEnv("VNEXT_CAPTCHA_RESOURCE_DIAGNOSTIC_PATH", path);
    expect(() => loadConfig()).toThrow("VNEXT_CAPTCHA_RESOURCE_DIAGNOSTIC_PATH_INVALID");
  });

  it("loads bounded browser-pool and success-trace controls", () => {
    vi.stubEnv("WORKER_CALLBACK_TOKEN", "test-token");
    vi.stubEnv("BROWSER_POOL_MAX_BROWSERS", "3");
    vi.stubEnv("BROWSER_POOL_MAX_CONTEXTS_PER_BROWSER", "7");
    vi.stubEnv("BROWSER_POOL_RECYCLE_AFTER_CONTEXTS", "80");
    vi.stubEnv("BROWSER_POOL_RECYCLE_AFTER_ERRORS", "4");
    vi.stubEnv("BROWSER_POOL_ACQUIRE_TIMEOUT_MS", "12000");
    vi.stubEnv("BROWSER_POOL_LAUNCH_TIMEOUT_MS", "13000");
    vi.stubEnv("BROWSER_POOL_RELEASE_TIMEOUT_MS", "13500");
    vi.stubEnv("BROWSER_POOL_SHUTDOWN_GRACE_MS", "14000");
    vi.stubEnv("WORKER_CONTROLLED_PRIVATE_HOSTS", " Crowd-Fixture.Test,crowd-fixture.test ");
    vi.stubEnv("WORKER_TRACE_SUCCESS_SAMPLE_PERCENT", "2.5");

    expect(loadConfig()).toMatchObject({
      browserPool: {
        maxBrowsers: 3,
        maxContextsPerBrowser: 7,
        recycleAfterContexts: 80,
        recycleAfterBrowserErrors: 4,
        acquireTimeoutMs: 12000,
        launchTimeoutMs: 13000,
        releaseTimeoutMs: 13500,
        shutdownGraceMs: 14000,
        controlledPrivateHosts: ["crowd-fixture.test"]
      },
      traceSuccessSamplePercent: 2.5,
      advancedCaptchaUserAgent: DEFAULT_ADVANCED_CAPTCHA_USER_AGENT
    });
  });

  it.each([
    "forum.example",
    "https://crowd-fixture.test",
    "*.test",
    ".fixture.test",
    "fixture..test",
    "-fixture.test",
    "fixture-.test"
  ])("rejects unsafe controlled private host %s", (hostname) => {
    vi.stubEnv("WORKER_CALLBACK_TOKEN", "test-token");
    vi.stubEnv("WORKER_CONTROLLED_PRIVATE_HOSTS", hostname);
    expect(() => loadConfig()).toThrow(/exact reserved \.test hostnames/);
  });

  it("accepts only an explicit Windows Chrome UA for advanced CAPTCHA contexts", () => {
    vi.stubEnv("WORKER_CALLBACK_TOKEN", "test-token");
    vi.stubEnv("ADVANCED_CAPTCHA_USER_AGENT", "Mozilla/5.0 (X11; Linux x86_64) Chrome/149.0.0.0 Safari/537.36");
    expect(() => loadConfig()).toThrow(/Windows Chrome User-Agent/);

    vi.stubEnv("ADVANCED_CAPTCHA_USER_AGENT", "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/149.0.0.0 Safari/537.36");
    expect(loadConfig().advancedCaptchaUserAgent).toContain("Windows NT 10.0");
  });

  it("rejects an unknown CAPTCHA provider instead of silently using provider defaults", () => {
    vi.stubEnv("WORKER_CALLBACK_TOKEN", "test-token");
    vi.stubEnv("CAPTCHA_PROVIDER", "anti-captcha");

    expect(() => loadConfig()).toThrow(/CAPTCHA_PROVIDER must be capmonster, capguru or rucaptcha/);
  });

  it("normalizes a supported CAPTCHA provider and permits an unset provider", () => {
    vi.stubEnv("WORKER_CALLBACK_TOKEN", "test-token");
    vi.stubEnv("CAPTCHA_PROVIDER", " CapMonster ");
    expect(loadConfig().captchaProvider).toBe("capmonster");

    vi.stubEnv("CAPTCHA_PROVIDER", " RuCaptcha ");
    vi.stubEnv("RUCAPTCHA_API_KEY", "fixture-key");
    expect(loadConfig()).toMatchObject({ captchaProvider: "rucaptcha", ruCaptchaApiKey: "fixture-key", ruCaptchaBaseUrl: "https://api.rucaptcha.com" });

    vi.stubEnv("CAPTCHA_PROVIDER", "");
    expect(loadConfig().captchaProvider).toBeUndefined();
  });

  it("rejects an invalid trace percentage", () => {
    vi.stubEnv("WORKER_CALLBACK_TOKEN", "test-token");
    vi.stubEnv("WORKER_TRACE_SUCCESS_SAMPLE_PERCENT", "101");

    expect(() => loadConfig()).toThrow(/between 0 and 100/);
  });

  it("derives runtime mutation capabilities only from canonical kill switches", () => {
    vi.stubEnv("WORKER_CALLBACK_TOKEN", "test-token");
    vi.stubEnv("LEGACY_OPENAI_CONTENT_ENABLED", "true");
    vi.stubEnv("SPRINT500_EXISTING_ACCOUNT_RECOVERY_ENABLED", "true");
    expect(loadConfig()).toMatchObject({
      browserExecutionEnabled: false,
      registrationMutationEnabled: false,
      placementMutationEnabled: false,
      typedApiExecutionEnabled: false
    });

    vi.stubEnv("AI_PROVIDER_ENABLED", "true");
    vi.stubEnv("LEGACY_EXECUTOR_ENABLED", "true");
    vi.stubEnv("BROWSER_EXECUTION_ENABLED", "true");
    vi.stubEnv("REGISTRATION_MUTATION_ENABLED", "true");
    vi.stubEnv("PLACEMENT_MUTATION_ENABLED", "true");
    vi.stubEnv("TYPED_API_EXECUTION_ENABLED", "true");
    expect(loadConfig()).toMatchObject({
      browserExecutionEnabled: true,
      registrationMutationEnabled: true,
      placementMutationEnabled: true,
      typedApiExecutionEnabled: true
    });
  });

  it.each(["TRUE", " true ", "1", "false", ""])("keeps browser execution disabled for non-literal value %j", (value) => {
    vi.stubEnv("WORKER_CALLBACK_TOKEN", "test-token");
    vi.stubEnv("BROWSER_EXECUTION_ENABLED", value);

    expect(loadConfig().browserExecutionEnabled).toBe(false);
  });


  it("loads a bounded email verification poll limit", () => {
    vi.stubEnv("WORKER_CALLBACK_TOKEN", "test-token");
    expect(loadConfig().fulfillmentEmailVerificationMaxPolls).toBe(3);

    vi.stubEnv("FULFILLMENT_EMAIL_VERIFICATION_MAX_POLLS", "3");
    expect(loadConfig().fulfillmentEmailVerificationMaxPolls).toBe(3);

    vi.stubEnv("FULFILLMENT_EMAIL_VERIFICATION_MAX_POLLS", "0");
    expect(() => loadConfig()).toThrow(/FULFILLMENT_EMAIL_VERIFICATION_MAX_POLLS must be a positive integer/);
  });

});
