import { describe, expect, it, vi } from "vitest";
import {
  createLearningPreflightProxyPool,
  isEligibleLearningPreflightProxy,
  readLearningPreflightRuntimeConfig
} from "./learning-preflight-runtime";

describe("production learning preflight runtime", () => {
  it("fails browser execution closed and keeps interactive/proxy scope expansion hard-disabled", () => {
    expect(readLearningPreflightRuntimeConfig({})).toMatchObject({
      useBrowser: false,
      concurrency: 6,
      timeoutMs: 8_000,
      settleMs: 750,
      maxEntryLinksToFetch: 1,
      maxEntryUrls: 4,
      revealSignupModals: false,
      proxyMode: "off",
      proxyPoolSize: 2,
      proxyAttempts: 1,
      proxyMaxAgeHours: 72,
      allowUnscopedProxies: false
    });
    expect(readLearningPreflightRuntimeConfig({ BROWSER_EXECUTION_ENABLED: "true" })).toMatchObject({
      useBrowser: true,
      proxyMode: "challenge_fallback"
    });
    expect(readLearningPreflightRuntimeConfig({ LEARNING_PREFLIGHT_BROWSER: "true" }).useBrowser).toBe(false);
    expect(readLearningPreflightRuntimeConfig({ LEARNING_PREFLIGHT_REVEAL_SIGNUP_MODALS: "1" }).revealSignupModals).toBe(false);
    expect(readLearningPreflightRuntimeConfig({ LEARNING_PREFLIGHT_REVEAL_SIGNUP_MODALS: "true" }).revealSignupModals).toBe(false);
    expect(readLearningPreflightRuntimeConfig({ LEARNING_PREFLIGHT_ALLOW_UNSCOPED_PROXIES: "1" }).allowUnscopedProxies).toBe(false);
    expect(readLearningPreflightRuntimeConfig({ LEARNING_PREFLIGHT_ALLOW_UNSCOPED_PROXIES: "true" }).allowUnscopedProxies).toBe(false);
  });

  it("caps operator-controlled browser and fallback bounds", () => {
    expect(readLearningPreflightRuntimeConfig({
      LEARNING_PREFLIGHT_CONCURRENCY: "99",
      LEARNING_PREFLIGHT_TIMEOUT_MS: "999999",
      LEARNING_PREFLIGHT_SETTLE_MS: "999999",
      LEARNING_PREFLIGHT_MAX_ENTRY_LINKS: "99",
      LEARNING_PREFLIGHT_MAX_ENTRY_URLS: "99",
      LEARNING_PREFLIGHT_MAX_HTML_BYTES: "99999999",
      LEARNING_PREFLIGHT_PROXY_POOL_SIZE: "99",
      LEARNING_PREFLIGHT_PROXY_ATTEMPTS: "99",
      LEARNING_PREFLIGHT_PROXY_MAX_AGE_HOURS: "9999"
    })).toMatchObject({
      concurrency: 6,
      timeoutMs: 30_000,
      settleMs: 2_000,
      maxEntryLinksToFetch: 2,
      maxEntryUrls: 4,
      maxHtmlBytes: 3_000_000,
      proxyPoolSize: 4,
      proxyAttempts: 2,
      proxyMaxAgeHours: 720
    });
    expect(readLearningPreflightRuntimeConfig({
      LEARNING_PREFLIGHT_BROWSER: "false",
      LEARNING_PREFLIGHT_PROXY_MODE: "challenge_fallback"
    }).proxyMode).toBe("off");
    expect(readLearningPreflightRuntimeConfig({ LEARNING_PREFLIGHT_PROXY_MODE: "typo" }).proxyMode).toBe("off");
  });

  it("requires active, fresh and explicitly scoped proxy records", () => {
    const freshAfter = new Date("2026-07-15T00:00:00.000Z");
    const base = { status: "active", allowedUse: "site_intake", lastCheckedAt: new Date("2026-07-16T00:00:00.000Z") };
    expect(isEligibleLearningPreflightProxy(base, freshAfter)).toBe(true);
    expect(isEligibleLearningPreflightProxy({ ...base, status: "candidate" }, freshAfter)).toBe(false);
    expect(isEligibleLearningPreflightProxy({ ...base, allowedUse: null }, freshAfter)).toBe(false);
    expect(isEligibleLearningPreflightProxy({ ...base, allowedUse: null }, freshAfter)).toBe(false);
    expect(isEligibleLearningPreflightProxy({ ...base, allowedUse: "captcha_only" }, freshAfter)).toBe(false);
    expect(isEligibleLearningPreflightProxy({ ...base, lastCheckedAt: new Date("2026-07-14T23:59:59.000Z") }, freshAfter)).toBe(false);
  });

  it("builds a lazy pool from the secret store without embedding or returning credentials", async () => {
    const now = new Date("2026-07-16T12:00:00.000Z");
    const findMany = vi.fn().mockResolvedValue([
      {
        id: "eligible",
        protocol: "https",
        host: "proxy.example",
        port: 8443,
        status: "active",
        allowedUse: "preflight",
        usernameMasked: "op***",
        secretRef: "proxy-secret",
        errorCount: 0,
        lastCheckedAt: new Date("2026-07-16T11:00:00.000Z")
      },
      {
        id: "unscoped",
        protocol: "http",
        host: "unscoped.example",
        port: 8080,
        status: "active",
        allowedUse: null,
        usernameMasked: null,
        secretRef: null,
        errorCount: 0,
        lastCheckedAt: new Date("2026-07-16T11:00:00.000Z")
      }
    ]);
    const analyzer = { analyze: vi.fn(), close: vi.fn(async () => undefined) };
    const createAnalyzer = vi.fn(async () => analyzer as never);
    const readProxySecret = vi.fn(async () => ({ username: "operator", password: "not-output" }));
    const config = readLearningPreflightRuntimeConfig({
      BROWSER_EXECUTION_ENABLED: "true",
      LEARNING_PREFLIGHT_PROXY_POOL_SIZE: "2",
      LEARNING_PREFLIGHT_PROXY_MAX_AGE_HOURS: "24"
    });

    const pool = await createLearningPreflightProxyPool(
      { proxyEndpoint: { findMany } } as never,
      config,
      {
        assertPublicEndpoint: vi.fn(async () => undefined),
        readProxySecret,
        createAnalyzer
      },
      now
    );

    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { status: "active", lastCheckedAt: { gte: new Date("2026-07-15T12:00:00.000Z") } }
    }));
    expect(readProxySecret).toHaveBeenCalledWith("proxy-secret");
    expect(pool).toMatchObject({ recordsRead: 2, rejected: 1 });
    expect(JSON.stringify(pool)).not.toContain("not-output");
    expect(createAnalyzer).not.toHaveBeenCalled();

    await pool.analyzers[0].get();
    expect(createAnalyzer).toHaveBeenCalledWith(expect.objectContaining({
      strictGetOnly: true,
      followAgreementForms: false,
      proxy: {
        server: "https://proxy.example:8443",
        username: "operator",
        password: "not-output"
      }
    }));
    await pool.analyzers[0].close();
    expect(analyzer.close).toHaveBeenCalledOnce();
  });
});
