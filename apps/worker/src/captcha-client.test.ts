import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createCaptchaBoundedVisualRejectionDetails } from "@veriflow/shared";
import {
  buildCapMonsterTask,
  captchaProviderAttemptTimeout,
  CaptchaSolveError,
  reportCaptchaProviderOutcome,
  solveCaptcha,
  solveTurnstile,
  persistVisualCaptchaRejection,
  type CaptchaAttemptTelemetry
} from "./captcha-client";

function testPng(width = 120, height = 160) {
  const image = Buffer.alloc(24);
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(image);
  image.writeUInt32BE(width, 16);
  image.writeUInt32BE(height, 20);
  return image;
}

describe("captcha client", () => {
  const temporaryDirectories: string[] = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    await Promise.all(temporaryDirectories.splice(0).map((path) => rm(path, { recursive: true, force: true })));
  });

  it.each(["correct", "incorrect"] as const)("reports a RuCaptcha %s site outcome through its documented task endpoint", async (outcome) => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(jsonResponse({ errorId: 0, status: "success" }));

    await expect(reportCaptchaProviderOutcome("rucaptcha", "54550329190", outcome, {
      ruCaptchaApiKey: "ru-key",
      ruCaptchaBaseUrl: "https://api.rucaptcha.test",
    })).resolves.toBe("reported");

    expect(fetchMock).toHaveBeenCalledWith(
      `https://api.rucaptcha.test/${outcome === "correct" ? "reportCorrect" : "reportIncorrect"}`,
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ clientKey: "ru-key", taskId: 54550329190 }),
      }),
    );
  });

  it("does not invent feedback endpoints for providers without a confirmed contract", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch");
    await expect(reportCaptchaProviderOutcome("capguru", 42, "incorrect", {})).resolves.toBe("unsupported");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("solves Turnstile through CapMonster", async () => {
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(jsonResponse({ errorId: 0, taskId: 42 }))
      .mockResolvedValueOnce(jsonResponse({ errorId: 0, status: "processing" }))
      .mockResolvedValueOnce(jsonResponse({ errorId: 0, status: "ready", solution: { token: "token-1" } }));

    await expect(
      solveTurnstile(
        {
          websiteURL: "https://site.example/signup",
          websiteKey: "site-key",
          action: "register",
          userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64)",
          proxy: { protocol: "https", host: "192.0.2.10", port: 8443, username: "proxy-user", password: "proxy-pass" },
          timeoutMs: 10_000,
          pollIntervalMs: 1
        },
        { capMonsterApiKey: "cm-key", capMonsterBaseUrl: "https://api.capmonster.cloud" }
      )
    ).resolves.toEqual({ provider: "capmonster", token: "token-1", taskId: 42 });

    expect(fetchMock).toHaveBeenCalledWith(
      "https://api.capmonster.cloud/createTask",
      expect.objectContaining({
        method: "POST",
        body: expect.stringContaining('"type":"TurnstileTask"')
      })
    );
    expect(String(fetchMock.mock.calls[0]?.[1]?.body)).not.toContain("TurnstileTaskProxyless");
    expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).toMatchObject({
      task: {
        type: "TurnstileTask",
        pageAction: "register",
        userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64)",
        proxyType: "https",
        proxyAddress: "192.0.2.10",
        proxyPort: 8443,
        proxyLogin: "proxy-user",
        proxyPassword: "proxy-pass"
      }
    });
  });

  it("fails closed before HTTP when Cap.Guru is selected for unavailable Turnstile", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch");

    await expect(
      solveTurnstile(
        { websiteURL: "https://site.example/signup", websiteKey: "site-key", provider: "capguru", timeoutMs: 10_000, pollIntervalMs: 1 },
        { capGuruApiKey: "cg-key", capGuruBaseUrl: "https://api.cap.guru" }
      )
    ).rejects.toThrow("does not document turnstile support");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("solves reCAPTCHA v2 through CapMonster", async () => {
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(jsonResponse({ errorId: 0, taskId: 43 }))
      .mockResolvedValueOnce(jsonResponse({ errorId: 0, status: "ready", solution: { gRecaptchaResponse: "recaptcha-token" } }));

    await expect(
      solveCaptcha(
        {
          kind: "recaptcha_v2",
          websiteURL: "https://site.example/signup",
          websiteKey: "recaptcha-key",
          isInvisible: true,
          recaptchaDataSValue: "dynamic-data-s",
          userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64)",
          proxy: { protocol: "https", host: "192.0.2.12", port: 8443, username: "proxy-user", password: "proxy-pass" },
          timeoutMs: 10_000,
          pollIntervalMs: 1
        },
        { capMonsterApiKey: "cm-key", capMonsterBaseUrl: "https://api.capmonster.cloud" }
      )
    ).resolves.toEqual({ provider: "capmonster", token: "recaptcha-token", taskId: 43 });

    expect(fetchMock).toHaveBeenCalledWith(
      "https://api.capmonster.cloud/createTask",
      expect.objectContaining({
        method: "POST",
        body: expect.stringContaining("RecaptchaV2Task")
      })
    );
    expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).toMatchObject({
      task: {
        type: "RecaptchaV2Task",
        isInvisible: true,
        recaptchaDataSValue: "dynamic-data-s",
        userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64)",
        proxyType: "https",
        proxyAddress: "192.0.2.12",
        proxyPort: 8443,
        proxyLogin: "proxy-user",
        proxyPassword: "proxy-pass"
      }
    });
  });

  it.each([
    {
      kind: "recaptcha_v2" as const,
      proxy: undefined,
      expectedType: "RecaptchaV2TaskProxyless",
      expectsProxy: false
    },
    {
      kind: "recaptcha_v2" as const,
      proxy: testProxy,
      expectedType: "RecaptchaV2Task",
      expectsProxy: true
    },
    {
      kind: "recaptcha_v2_enterprise" as const,
      proxy: undefined,
      expectedType: "RecaptchaV2EnterpriseTaskProxyless",
      expectsProxy: false
    },
    {
      kind: "recaptcha_v2_enterprise" as const,
      proxy: testProxy,
      expectedType: "RecaptchaV2EnterpriseTask",
      expectsProxy: true
    }
  ])("builds $expectedType for $kind", ({ kind, proxy, expectedType, expectsProxy }) => {
    const task = buildCapMonsterTask({
      kind,
      websiteURL: "https://site.example/signup",
      websiteKey: "site-key",
      userAgent: windowsUserAgent,
      ...(proxy ? { proxy } : {})
    });

    expect(task.type).toBe(expectedType);
    if (expectsProxy) {
      expect(task).toMatchObject({
        proxyType: testProxy.protocol,
        proxyAddress: testProxy.host,
        proxyPort: testProxy.port,
        proxyLogin: testProxy.username,
        proxyPassword: testProxy.password
      });
    } else {
      expect(task).not.toHaveProperty("proxyType");
      expect(task).not.toHaveProperty("proxyAddress");
      expect(task).not.toHaveProperty("proxyPort");
    }
  });

  it("sends reCAPTCHA v3 action and score to CapMonster", async () => {
    const attempts: CaptchaAttemptTelemetry[] = [];
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(jsonResponse({ errorId: 0, taskId: 44 }))
      .mockResolvedValueOnce(jsonResponse({
        errorId: 0,
        status: "ready",
        solution: { gRecaptchaResponse: "v3-token", userAgent: windowsUserAgent }
      }));

    await expect(
      solveCaptcha(
        {
          kind: "recaptcha_v3",
          websiteURL: "https://site.example/signup",
          websiteKey: "v3-key",
          action: "register",
          minScore: 0.3,
          isEnterprise: true,
          provider: "capguru",
          userAgent: windowsUserAgent,
          timeoutMs: 10_000,
          pollIntervalMs: 1
        },
        {
          capMonsterApiKey: "cm-key",
          capGuruApiKey: "cg-key",
          onAttempt: (attempt) => attempts.push(attempt)
        }
      )
    ).resolves.toMatchObject({ provider: "capmonster", token: "v3-token", userAgent: windowsUserAgent });

    expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).toMatchObject({
      task: {
        type: "RecaptchaV3TaskProxyless",
        websiteURL: "https://site.example/signup",
        websiteKey: "v3-key",
        pageAction: "register",
        minScore: 0.3,
        isEnterprise: true
      }
    });
    expect(String(fetchMock.mock.calls[0]?.[0])).toContain("capmonster.cloud/createTask");
    expect(attempts).toEqual([
      expect.objectContaining({ provider: "capguru", status: "skipped", classification: "unsupported", attempts: 0 }),
      expect.objectContaining({ provider: "capmonster", status: "succeeded", classification: "solved", attempts: 1 })
    ]);
  });

  it("fails reCAPTCHA v3 Enterprise before HTTP when Cap.Guru is the only configured provider", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch");

    await expect(solveCaptcha({
      kind: "recaptcha_v3",
      websiteURL: "https://site.example/signup",
      websiteKey: "enterprise-v3-key",
      isEnterprise: true,
      provider: "capguru"
    }, { capGuruApiKey: "cg-key" })).rejects.toThrow(
      "Cap.Guru token API does not document reCAPTCHA v3 Enterprise support"
    );

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("never falls back from CapMonster to Cap.Guru for reCAPTCHA v3 Enterprise", async () => {
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(jsonResponse({ errorId: 1, errorCode: "ERROR_ZERO_BALANCE" }));

    await expect(solveCaptcha({
      kind: "recaptcha_v3",
      websiteURL: "https://site.example/signup",
      websiteKey: "enterprise-v3-key",
      isEnterprise: true,
      timeoutMs: 10_000
    }, {
      capMonsterApiKey: "cm-key",
      capGuruApiKey: "cg-key"
    })).rejects.toThrow("ERROR_ZERO_BALANCE");

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0]?.[0])).toContain("capmonster.cloud/createTask");
  });

  it("fails a CapMonster reCAPTCHA v3 result closed when the provider User-Agent differs", async () => {
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(jsonResponse({ errorId: 0, taskId: 441 }))
      .mockResolvedValueOnce(jsonResponse({
        errorId: 0,
        status: "ready",
        solution: { gRecaptchaResponse: "bound-token", userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)" }
      }));

    await expect(solveCaptcha({
      kind: "recaptcha_v3",
      websiteURL: "https://site.example/signup",
      websiteKey: "v3-key",
      userAgent: windowsUserAgent,
      timeoutMs: 10_000,
      pollIntervalMs: 1
    }, { capMonsterApiKey: "cm-key" })).rejects.toThrow(
      "solution User-Agent does not match the current browser User-Agent"
    );

    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("forwards the current browser proxy and User-Agent to Cap.Guru reCAPTCHA v2", async () => {
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(textResponse(JSON.stringify({ status: 1, request: "v2-task" })))
      .mockResolvedValueOnce(textResponse(JSON.stringify({ status: 1, request: "v2-token" })));

    await expect(solveCaptcha({
      kind: "recaptcha_v2",
      websiteURL: "https://site.example/signup",
      websiteKey: "v2-key",
      provider: "capguru",
      userAgent: windowsUserAgent,
      proxy: testProxy,
      timeoutMs: 10_000,
      pollIntervalMs: 1
    }, { capGuruApiKey: "cg-key" })).resolves.toMatchObject({ provider: "capguru", token: "v2-token" });

    const createUrl = new URL(String(fetchMock.mock.calls[0]?.[0]));
    expect(createUrl.searchParams.get("method")).toBe("userrecaptcha");
    expect(createUrl.searchParams.get("googlekey")).toBe("v2-key");
    expect(createUrl.searchParams.get("userAgent")).toBe(windowsUserAgent);
    expect(createUrl.searchParams.get("proxy")).toBe("proxy-user:proxy-pass@192.0.2.25:8443");
    expect(createUrl.searchParams.get("proxytype")).toBe("HTTPS");
  });

  it("uses the documented Cap.Guru v3 parameters", async () => {
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(textResponse(JSON.stringify({ status: 1, request: "v3-task" })))
      .mockResolvedValueOnce(textResponse(JSON.stringify({ status: 1, request: "v3-token" })));

    await expect(
      solveCaptcha(
        {
          kind: "recaptcha_v3",
          websiteURL: "https://site.example/signup",
          websiteKey: "v3-key",
          action: "register",
          provider: "capguru",
          userAgent: windowsUserAgent,
          proxy: testProxy,
          timeoutMs: 10_000,
          pollIntervalMs: 1
        },
        { capGuruApiKey: "cg-key" }
      )
    ).resolves.toMatchObject({ provider: "capguru", token: "v3-token" });

    const createUrl = String(fetchMock.mock.calls[0]?.[0]);
    expect(createUrl).toContain("method=userrecaptcha");
    expect(createUrl).toContain("version=v3");
    expect(createUrl).toContain("min_score=0.3");
    expect(createUrl).toContain("action=register");
    expect(new URL(createUrl).searchParams.get("userAgent")).toBe(windowsUserAgent);
    expect(new URL(createUrl).searchParams.get("proxy")).toBe("proxy-user:proxy-pass@192.0.2.25:8443");
    expect(new URL(createUrl).searchParams.get("proxytype")).toBe("HTTPS");
  });

  it("fails hCaptcha locally when only Cap.Guru click recognition is configured", async () => {
    const attempts: CaptchaAttemptTelemetry[] = [];
    const fetchMock = vi.spyOn(globalThis, "fetch");

    await expect(
      solveCaptcha(
        { kind: "hcaptcha", websiteURL: "https://site.example/signup", websiteKey: "hcaptcha-key", timeoutMs: 10_000, pollIntervalMs: 1 },
        {
          capMonsterApiKey: "cm-key",
          capGuruApiKey: "cg-key",
          capGuruBaseUrl: "https://api.cap.guru",
          onAttempt: (attempt) => attempts.push(attempt)
        }
      )
    ).rejects.toThrow("Cap.Guru supports hCaptcha click recognition, not the token contract required by this worker");

    expect(attempts).toEqual([
      expect.objectContaining({ provider: "capmonster", type: "hcaptcha", status: "skipped", classification: "unsupported", attempts: 0 }),
      expect.objectContaining({ provider: "capguru", type: "hcaptcha", status: "skipped", classification: "unsupported", attempts: 0 })
    ]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("fails hCaptcha locally when CapMonster is the only configured provider", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch");

    await expect(
      solveCaptcha(
        { kind: "hcaptcha", websiteURL: "https://site.example/signup", websiteKey: "hcaptcha-key" },
        { capMonsterApiKey: "cm-key" }
      )
    ).rejects.toThrow("CapMonster does not document an hCaptcha token task; provider dispatch is blocked");

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("builds and parses the documented Cloudflare Challenge token contract", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(jsonResponse({ errorId: 0, taskId: 501 }))
      .mockResolvedValueOnce(jsonResponse({
        errorId: 0,
        status: "ready",
        solution: { token: "cloudflare-token", userAgent: windowsUserAgent }
      }));

    await expect(solveCaptcha({
      kind: "cloudflare_challenge",
      cloudflareTaskType: "token",
      websiteURL: "https://protected.example/",
      websiteKey: "cf-key",
      pageAction: "managed",
      pageData: "dynamic-page-data",
      data: "dynamic-cdata",
      userAgent: windowsUserAgent,
      timeoutMs: 10_000,
      pollIntervalMs: 1
    }, { capMonsterApiKey: "cm-key" })).resolves.toMatchObject({
      provider: "capmonster",
      kind: "cloudflare_challenge",
      token: "cloudflare-token",
      solution: { cloudflareTaskType: "token", token: "cloudflare-token", userAgent: windowsUserAgent }
    });

    expect(createTaskBody(fetchMock).task).toEqual({
      type: "TurnstileTask",
      websiteURL: "https://protected.example/",
      websiteKey: "cf-key",
      cloudflareTaskType: "token",
      userAgent: windowsUserAgent,
      pageAction: "managed",
      pageData: "dynamic-page-data",
      data: "dynamic-cdata"
    });
  });

  it("returns a structured cf_clearance result for Cloudflare Challenge cookie mode", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(jsonResponse({ errorId: 0, taskId: 502 }))
      .mockResolvedValueOnce(jsonResponse({ errorId: 0, status: "ready", solution: { cf_clearance: "clearance-cookie" } }));

    const solved = await solveCaptcha({
      kind: "cloudflare_challenge",
      cloudflareTaskType: "cf_clearance",
      websiteURL: "https://protected.example/",
      websiteKey: "cf-key",
      htmlPageBase64: "PGh0bWw+PC9odG1sPg==",
      userAgent: windowsUserAgent,
      proxy: testProxy,
      timeoutMs: 10_000,
      pollIntervalMs: 1
    }, { capMonsterApiKey: "cm-key" });

    expect(solved).toMatchObject({
      kind: "cloudflare_challenge",
      solution: { cloudflareTaskType: "cf_clearance", cf_clearance: "clearance-cookie" }
    });
    expect(solved.token).toBeUndefined();
    expect(createTaskBody(fetchMock).task).toMatchObject({
      type: "TurnstileTask",
      cloudflareTaskType: "cf_clearance",
      htmlPageBase64: "PGh0bWw+PC9odG1sPg==",
      proxyType: "https",
      proxyAddress: "192.0.2.25",
      proxyPort: 8443
    });
  });

  it("builds Cloudflare Waiting Room with an own proxy and returns its cookie", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(jsonResponse({ errorId: 0, taskId: 503 }))
      .mockResolvedValueOnce(jsonResponse({ errorId: 0, status: "ready", solution: { cf_clearance: "waiting-room-cookie" } }));

    await expect(solveCaptcha({
      kind: "cloudflare_waiting_room",
      websiteURL: "https://queue.example/",
      websiteKey: "waiting-room-key",
      htmlPageBase64: "PGh0bWw+PC9odG1sPg==",
      userAgent: windowsUserAgent,
      proxy: testProxy,
      timeoutMs: 10_000,
      pollIntervalMs: 1
    }, { capMonsterApiKey: "cm-key" })).resolves.toMatchObject({
      kind: "cloudflare_waiting_room",
      solution: { cf_clearance: "waiting-room-cookie" }
    });

    expect(createTaskBody(fetchMock).task).toMatchObject({
      type: "TurnstileTask",
      cloudflareTaskType: "wait_room",
      userAgent: windowsUserAgent,
      proxyLogin: "proxy-user",
      proxyPassword: "proxy-pass"
    });
  });

  it("builds and validates structured GeeTest v3 and v4 results", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(jsonResponse({ errorId: 0, taskId: 504 }))
      .mockResolvedValueOnce(jsonResponse({
        errorId: 0,
        status: "ready",
        solution: { challenge: "challenge-out", validate: "validate-out", seccode: "seccode-out" }
      }))
      .mockResolvedValueOnce(jsonResponse({ errorId: 0, taskId: 505 }))
      .mockResolvedValueOnce(jsonResponse({
        errorId: 0,
        status: "ready",
        solution: {
          captcha_id: "captcha-id",
          lot_number: "lot-number",
          pass_token: "pass-token",
          gen_time: "1683794919",
          captcha_output: "captcha-output"
        }
      }));

    await expect(solveCaptcha({
      kind: "geetest_v3",
      websiteURL: "https://geetest.example/",
      gt: "gt-v3",
      challenge: "fresh-challenge",
      geetestApiServerSubdomain: "api-na.geetest.com",
      timeoutMs: 10_000,
      pollIntervalMs: 1
    }, { capMonsterApiKey: "cm-key" })).resolves.toMatchObject({
      kind: "geetest_v3",
      solution: { challenge: "challenge-out", validate: "validate-out", seccode: "seccode-out" }
    });
    expect(createTaskBody(fetchMock, 0).task).toMatchObject({
      type: "GeeTestTask",
      version: 3,
      gt: "gt-v3",
      challenge: "fresh-challenge",
      geetestApiServerSubdomain: "api-na.geetest.com"
    });

    await expect(solveCaptcha({
      kind: "geetest_v4",
      websiteURL: "https://geetest.example/",
      gt: "captcha-id",
      initParameters: { riskType: "slide" },
      timeoutMs: 10_000,
      pollIntervalMs: 1
    }, { capMonsterApiKey: "cm-key" })).resolves.toMatchObject({
      kind: "geetest_v4",
      solution: {
        captcha_id: "captcha-id",
        lot_number: "lot-number",
        pass_token: "pass-token",
        gen_time: "1683794919",
        captcha_output: "captcha-output"
      }
    });
    expect(createTaskBody(fetchMock, 2).task).toMatchObject({
      type: "GeeTestTask",
      version: 4,
      gt: "captcha-id",
      initParameters: { riskType: "slide" }
    });
  });

  it("builds DataDome CustomTask and returns validated domain cookies", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(jsonResponse({ errorId: 0, taskId: 506 }))
      .mockResolvedValueOnce(jsonResponse({
        errorId: 0,
        status: "ready",
        solution: {
          domains: {
            "www.example.com": { cookies: { datadome: "solved-datadome-cookie" }, localStorage: null }
          },
          url: null,
          fingerprint: null,
          headers: null,
          data: null
        }
      }));

    await expect(solveCaptcha({
      kind: "datadome",
      websiteURL: "https://www.example.com/",
      metadata: {
        captchaUrl: "https://geo.captcha-delivery.com/captcha/?initialCid=fresh",
        datadomeCookie: "datadome=initial-cookie",
        datadomeVersion: "new"
      },
      userAgent: windowsUserAgent,
      proxy: testProxy,
      timeoutMs: 10_000,
      pollIntervalMs: 1
    }, { capMonsterApiKey: "cm-key" })).resolves.toMatchObject({
      kind: "datadome",
      solution: {
        domains: { "www.example.com": { cookies: { datadome: "solved-datadome-cookie" }, localStorage: null } }
      }
    });
    expect(createTaskBody(fetchMock).task).toMatchObject({
      type: "CustomTask",
      class: "DataDome",
      metadata: {
        captchaUrl: "https://geo.captcha-delivery.com/captcha/?initialCid=fresh",
        datadomeCookie: "datadome=initial-cookie",
        datadomeVersion: "new"
      },
      proxyType: "https"
    });
  });

  it("builds AWS WAF challenge mode and returns an aws-waf-token cookie", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(jsonResponse({ errorId: 0, taskId: 507 }))
      .mockResolvedValueOnce(jsonResponse({
        errorId: 0,
        status: "ready",
        solution: { cookies: { "aws-waf-token": "aws-cookie" }, userAgent: windowsUserAgent }
      }));

    await expect(solveCaptcha({
      kind: "aws_waf",
      mode: "challenge",
      websiteURL: "https://aws-waf.example/",
      websiteKey: "aws-key",
      challengeScript: "https://token.awswaf.com/path/challenge.js",
      captchaScript: "https://captcha.awswaf.com/path/captcha.js",
      context: "dynamic-context",
      iv: "dynamic-iv",
      cookieSolution: true,
      userAgent: windowsUserAgent,
      timeoutMs: 10_000,
      pollIntervalMs: 1
    }, { capMonsterApiKey: "cm-key" })).resolves.toMatchObject({
      kind: "aws_waf",
      solution: { cookies: { "aws-waf-token": "aws-cookie" }, userAgent: windowsUserAgent }
    });
    expect(createTaskBody(fetchMock).task).toMatchObject({
      type: "AmazonTask",
      websiteKey: "aws-key",
      challengeScript: "https://token.awswaf.com/path/challenge.js",
      captchaScript: "https://captcha.awswaf.com/path/captcha.js",
      context: "dynamic-context",
      iv: "dynamic-iv",
      cookieSolution: true
    });
  });

  it("keeps the documented AWS WAF voucher response structured", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(jsonResponse({ errorId: 0, taskId: 508 }))
      .mockResolvedValueOnce(jsonResponse({
        errorId: 0,
        status: "ready",
        solution: { captcha_voucher: "voucher", existing_token: "existing" }
      }));

    const solved = await solveCaptcha({
      kind: "aws_waf",
      mode: "captcha",
      websiteURL: "https://aws-waf.example/",
      websiteKey: "aws-key",
      captchaScript: "https://captcha-sdk.awswaf.com/path/jsapi.js",
      timeoutMs: 10_000,
      pollIntervalMs: 1
    }, { capMonsterApiKey: "cm-key" });

    expect(solved).toMatchObject({
      kind: "aws_waf",
      solution: { captcha_voucher: "voucher", existing_token: "existing" }
    });
    expect(solved.token).toBeUndefined();
    expect(createTaskBody(fetchMock).task).toMatchObject({
      type: "AmazonTask",
      captchaScript: "https://captcha-sdk.awswaf.com/path/jsapi.js",
      cookieSolution: false
    });
  });

  it("builds FunCaptcha/Arkose with data[blob] and returns a structured token", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(jsonResponse({ errorId: 0, taskId: 509 }))
      .mockResolvedValueOnce(jsonResponse({
        errorId: 0,
        status: "ready",
        solution: { token: "arkose-token", userAgent: windowsUserAgent }
      }));

    await expect(solveCaptcha({
      kind: "funcaptcha",
      websiteURL: "https://arkose.example/",
      websitePublicKey: "arkose-public-key",
      data: JSON.stringify({ blob: "fresh-blob" }),
      funcaptchaApiJSSubdomain: "client-api.arkoselabs.com",
      cookies: "session=fresh",
      userAgent: windowsUserAgent,
      timeoutMs: 10_000,
      pollIntervalMs: 1
    }, { capMonsterApiKey: "cm-key" })).resolves.toMatchObject({
      kind: "funcaptcha",
      token: "arkose-token",
      solution: { token: "arkose-token", userAgent: windowsUserAgent }
    });
    expect(createTaskBody(fetchMock).task).toMatchObject({
      type: "FunCaptchaTask",
      websitePublicKey: "arkose-public-key",
      data: JSON.stringify({ blob: "fresh-blob" }),
      funcaptchaApiJSSubdomain: "client-api.arkoselabs.com",
      cookies: "session=fresh"
    });
  });

  it("blocks advanced challenge kinds on Cap.Guru before any provider request", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch");

    await expect(solveCaptcha({
      kind: "funcaptcha",
      websiteURL: "https://arkose.example/",
      websitePublicKey: "arkose-public-key",
      provider: "capguru"
    }, { capGuruApiKey: "cg-key" })).rejects.toThrow(
      "Cap.Guru API does not document funcaptcha support; provider dispatch is blocked"
    );

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("fails closed on malformed structured CapMonster results without exposing values", async () => {
    vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(jsonResponse({ errorId: 0, taskId: 510 }))
      .mockResolvedValueOnce(jsonResponse({
        errorId: 0,
        status: "ready",
        solution: { domains: { "www.example.com": { cookies: { unrelated: "do-not-log-this" }, localStorage: null } } }
      }));

    let failure: unknown;
    try {
      await solveCaptcha({
        kind: "datadome",
        websiteURL: "https://www.example.com/",
        metadata: {
          captchaUrl: "https://geo.captcha-delivery.com/captcha/?initialCid=fresh",
          datadomeCookie: "datadome=initial-cookie"
        },
        proxy: testProxy,
        timeoutMs: 10_000,
        pollIntervalMs: 1
      }, { capMonsterApiKey: "cm-key" });
    } catch (error) {
      failure = error;
    }
    expect(String(failure)).toContain("does not contain a datadome cookie");
    expect(String(failure)).not.toContain("do-not-log-this");
  });

  it("solves an image CAPTCHA through CapMonster without sending page credentials", async () => {
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(jsonResponse({ errorId: 0, taskId: 45 }))
      .mockResolvedValueOnce(jsonResponse({ errorId: 0, status: "ready", solution: { text: "aB12cD" } }));

    await expect(
      solveCaptcha(
        { kind: "image_to_text", imageBase64: "data:image/png;base64,QUJD", provider: "capmonster", timeoutMs: 10_000, pollIntervalMs: 1 },
        { capMonsterApiKey: "cm-key" }
      )
    ).resolves.toEqual({ provider: "capmonster", token: "aB12cD", taskId: 45 });

    const body = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body));
    expect(body.task).toEqual({ type: "ImageToTextTask", body: "QUJD", recognizingThreshold: 70 });
    expect(JSON.stringify(body.task)).not.toContain("website");
  });

  it("solves a reCAPTCHA image grid through CapMonster without page credentials", async () => {
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(jsonResponse({ errorId: 0, taskId: 46 }))
      .mockResolvedValueOnce(jsonResponse({
        errorId: 0,
        status: "ready",
        solution: { answer: [true, false, false, false, false, false, false, false, true] },
      }));

    await expect(solveCaptcha({
      kind: "recaptcha_click",
      imageBase64: "data:image/png;base64,QUJD",
      grid: "3x3",
      task: "Click on waterfalls",
      provider: "capmonster",
      timeoutMs: 10_000,
      pollIntervalMs: 1,
      allowFallback: false,
    }, { capMonsterApiKey: "cm-key" })).resolves.toEqual({
      provider: "capmonster",
      taskId: 46,
      kind: "recaptcha_click",
      solution: { answer: [true, false, false, false, false, false, false, false, true] },
    });

    const body = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body));
    expect(body.task).toEqual({
      type: "ComplexImageTask",
      class: "recaptcha",
      imagesBase64: ["QUJD"],
      metadata: { Grid: "3x3", Task: "Click on waterfalls" },
    });
    expect(JSON.stringify(body.task)).not.toMatch(/cookie|password|website/iu);
  });

  it("prefers an exact observed reCAPTCHA task definition over translated text", () => {
    expect(buildCapMonsterTask({
      kind: "recaptcha_click",
      imageBase64: "QUJD",
      grid: "3x3",
      task: "Select all images with traffic lights.",
      taskDefinition: "/m/015qff",
      provider: "capmonster",
      allowFallback: false,
    })).toMatchObject({
      metadata: { Grid: "3x3", TaskDefinition: "/m/015qff" },
    });
    expect(buildCapMonsterTask({
      kind: "recaptcha_click",
      imageBase64: "QUJD",
      grid: "3x3",
      task: "Select all images with traffic lights.",
      taskDefinition: "/m/015qff",
      provider: "capmonster",
      allowFallback: false,
    })).not.toHaveProperty("metadata.Task");
  });

  it("posts an image CAPTCHA to Cap.Guru as base64 form data", async () => {
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(textResponse(JSON.stringify({ status: 1, request: "2003" })))
      .mockResolvedValueOnce(textResponse(JSON.stringify({ status: 1, request: "Qw9eRt" })));

    await expect(
      solveCaptcha(
        { kind: "image_to_text", imageBase64: "QUJD", provider: "capguru", timeoutMs: 10_000, pollIntervalMs: 1 },
        { capGuruApiKey: "cg-key" }
      )
    ).resolves.toEqual({ provider: "capguru", token: "Qw9eRt", taskId: "2003" });

    expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({ method: "POST" });
    expect(String(fetchMock.mock.calls[0]?.[1]?.body)).toContain("method=base64");
    expect(String(fetchMock.mock.calls[0]?.[1]?.body)).toContain("body=QUJD");
  });

  it("solves a bounded custom image grid through RuCaptcha as cell indexes", async () => {
    const order: string[] = [];
    const fetchMock = vi.spyOn(globalThis, "fetch")
      .mockImplementationOnce(async () => {
        order.push("createTask");
        return textResponse(JSON.stringify({ errorId: 0, taskId: 2004 }));
      })
      .mockImplementationOnce(async () => {
        order.push("getTaskResult");
        return textResponse(JSON.stringify({ errorId: 0, status: "ready", solution: { click: [1, 3, 9] } }));
      });
    const onProviderCheckpoint = vi.fn(async (checkpoint: { phase: string }) => {
      order.push(checkpoint.phase);
    });

    await expect(solveCaptcha({
      kind: "image_grid_click",
      imageBase64: testPng().toString("base64"),
      grid: "3x3",
      task: "Select all images with waterfalls.",
      websiteURL: "https://site.example/signup",
      provider: "rucaptcha",
      timeoutMs: 10_000,
      pollIntervalMs: 1,
      allowFallback: false,
      onProviderCheckpoint,
    }, { ruCaptchaApiKey: "rc-key" })).resolves.toEqual({
      provider: "rucaptcha",
      taskId: 2004,
      kind: "image_grid_click",
      solution: { answer: [true, false, true, false, false, false, false, false, true] },
    });

    const body = String(fetchMock.mock.calls[0]?.[1]?.body);
    expect(JSON.parse(body).task.type).toBe("GridTask");
    expect(JSON.parse(body).task).toMatchObject({ rows: 3, columns: 3 });
    expect(JSON.parse(body).task.comment).toBe("Select all images with waterfalls.");
    expect(body).not.toMatch(/cookie|password/iu);
    expect(order).toEqual([
      "ATTEMPT_STARTED",
      "TASK_DISPATCH_STARTED",
      "createTask",
      "TASK_CREATED",
      "getTaskResult",
      "ATTEMPT_FINISHED",
    ]);
  });

  it("does not contact a provider when the durable dispatch checkpoint is unavailable", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch");

    await expect(solveCaptcha({
      kind: "image_grid_click",
      imageBase64: testPng().toString("base64"),
      grid: "3x3",
      task: "Select all images with bicycles.",
      provider: "rucaptcha",
      timeoutMs: 10_000,
      allowFallback: false,
      onProviderCheckpoint: async (checkpoint) => {
        if (checkpoint.phase === "TASK_DISPATCH_STARTED") throw new Error("checkpoint unavailable");
      },
    }, { ruCaptchaApiKey: "rc-key" })).rejects.toMatchObject({
      dispatchState: "AMBIGUOUS",
      errorCode: "CAPTCHA_PROVIDER_CHECKPOINT_FAILED",
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("does not misreport a replayed dispatch checkpoint as a provider rejection", async () => {
    const phases: string[] = [];
    const fetchMock = vi.spyOn(globalThis, "fetch");

    await expect(solveCaptcha({
      kind: "image_grid_click",
      imageBase64: testPng().toString("base64"),
      grid: "3x3",
      task: "Select all images with bicycles.",
      provider: "rucaptcha",
      timeoutMs: 10_000,
      allowFallback: false,
      onProviderCheckpoint: async (checkpoint) => {
        phases.push(checkpoint.phase);
        return checkpoint.phase === "TASK_DISPATCH_STARTED" ? { replay: true } : undefined;
      },
    }, { ruCaptchaApiKey: "rc-key" })).rejects.toMatchObject({
      dispatchState: "AMBIGUOUS",
      errorCode: "CAPTCHA_PROVIDER_DISPATCH_REPLAY_REQUIRES_RECONCILIATION",
    });

    expect(phases).not.toContain("TASK_NOT_CREATED");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    {
      provider: "capmonster" as const,
      config: { capMonsterApiKey: "cm-key" },
      response: () => jsonResponse({ errorId: 1, errorCode: "ERROR_ZERO_BALANCE", taskId: 9012 }),
      taskId: 9012,
    },
    {
      provider: "capguru" as const,
      config: { capGuruApiKey: "cg-key" },
      response: () => textResponse(JSON.stringify({ status: 0, request: "grid-2004", error_text: "provider rejection" })),
      taskId: "grid-2004",
    },
    {
      provider: "capguru" as const,
      config: { capGuruApiKey: "cg-key" },
      response: () => textResponse(JSON.stringify({ status: 0, request: 2005, error_text: "provider rejection" })),
      taskId: 2005,
    },
  ])("keeps a contradictory $provider rejection with a task receipt ambiguous", async ({ provider, config, response, taskId }) => {
    const phases: string[] = [];
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(response());

    await expect(solveCaptcha({
      kind: "recaptcha_v2",
      websiteURL: "https://site.example/signup",
      websiteKey: "site-key",
      provider,
      timeoutMs: 10_000,
      allowFallback: false,
      onProviderCheckpoint: async (checkpoint) => { phases.push(checkpoint.phase); },
    }, config)).rejects.toMatchObject({ taskId, dispatchState: "AMBIGUOUS" });

    expect(phases).not.toContain("TASK_NOT_CREATED");
  });

  it("solves a bounded rectangular image grid through RuCaptcha coordinates", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(textResponse(JSON.stringify({ errorId: 0, taskId: 2007 })))
      .mockResolvedValueOnce(textResponse(JSON.stringify({ errorId: 0, status: "ready", solution: { click: [1, 12] } })));
    const cells = Array.from({ length: 12 }, (_, index) => ({
      x: index % 3 * 40, y: Math.floor(index / 3) * 40, width: 40, height: 40,
    }));

    await expect(solveCaptcha({
      kind: "image_grid_click", imageBase64: testPng().toString("base64"), grid: "3x4", cells,
      task: "Select all images with waterfalls.", provider: "rucaptcha",
      timeoutMs: 10_000, pollIntervalMs: 1, allowFallback: false,
    }, { ruCaptchaApiKey: "rc-key" })).resolves.toEqual({
      provider: "rucaptcha", taskId: 2007, kind: "image_grid_click",
      solution: { answer: [true, false, false, false, false, false, false, false, false, false, false, true] },
    });
    expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body)).task).toMatchObject({ type: "GridTask", columns: 3, rows: 4 });
    expect(String(fetchMock.mock.calls[0]?.[1]?.body)).not.toContain("click=recap2");
  });

  it("returns only bounded coordinates for one exact visual CAPTCHA image", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(textResponse(JSON.stringify({ errorId: 0, taskId: 2005 })))
      .mockResolvedValueOnce(textResponse(JSON.stringify({ errorId: 0, status: "ready", solution: { coordinates: [{ x: 20, y: 20 }, { x: 100, y: 140 }] } })));

    await expect(solveCaptcha({
      kind: "visual_click_coordinates",
      imageBase64: testPng().toString("base64"),
      width: 120,
      height: 160,
      task: "Click the blue squares.",
      websiteURL: "https://site.example/signup",
      provider: "rucaptcha",
      timeoutMs: 10_000,
      pollIntervalMs: 1,
      allowFallback: false,
    }, { ruCaptchaApiKey: "rc-key" })).resolves.toEqual({
      provider: "rucaptcha",
      taskId: 2005,
      kind: "visual_click_coordinates",
      solution: { points: [{ x: 20, y: 20 }, { x: 100, y: 140 }] },
    });

    const body = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body)).task;
    expect(body.body).toBe(testPng().toString("base64"));
    expect(body.type).toBe("CoordinatesTask");
    expect(body.comment).toBe("Click the blue squares.");
  });

  it("rejects the exact incomplete production instruction before provider I/O", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch");

    await expect(solveCaptcha({
      kind: "visual_click_coordinates",
      imageBase64: testPng().toString("base64"),
      width: 400,
      height: 74,
      task: "Select all images with .",
      websiteURL: "https://site.example/signup",
      provider: "rucaptcha",
      timeoutMs: 10_000,
      allowFallback: false,
    }, { ruCaptchaApiKey: "rc-key" })).rejects.toThrow("CAPTCHA instruction target is incomplete");

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    { kind: "visual_click_coordinates", grid: "3x3" },
    { kind: "image_grid_click", grid: "3x3" },
    { kind: "image_grid_click", grid: "3x4" },
    { kind: "image_grid_click", grid: "4x4" },
  ] as const)("persists one protected replay artifact when RuCaptcha cannot solve $kind $grid", async ({ kind, grid }) => {
    const artifactsDir = await mkdtemp(join(tmpdir(), "captcha-provider-failure-"));
    temporaryDirectories.push(artifactsDir);
    const checkpoints: Array<Record<string, unknown>> = [];
    const image = kind === "image_grid_click" ? testPng() : testPng(400, 74);
    vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(textResponse(JSON.stringify({ errorId: 0, taskId: 2008 })))
      .mockResolvedValueOnce(textResponse(JSON.stringify({ errorId: 12, errorCode: "ERROR_CAPTCHA_UNSOLVABLE" })));

    await expect(solveCaptcha({
      ...(kind === "image_grid_click" ? { kind, grid,
        ...(grid === "3x4" ? { cells: Array.from({ length: 12 }, (_, index) => ({
          x: index % 3 * 40, y: Math.floor(index / 3) * 40, width: 40, height: 40,
        })) } : {}),
      } : { kind, width: 400, height: 74 }),
      imageBase64: image.toString("base64"),
      task: "Click the blue square.",
      artifactBindingHash: `sha256:${"a".repeat(64)}`,
      artifactChallengeHash: `sha256:${"b".repeat(64)}`,
      provider: "rucaptcha",
      timeoutMs: 10_000,
      pollIntervalMs: 1,
      allowFallback: false,
      onProviderCheckpoint: async (checkpoint) => { checkpoints.push(checkpoint); },
    }, { ruCaptchaApiKey: "rc-key", artifactsDir })).rejects.toMatchObject({
      taskId: 2008,
      errorCode: "ERROR_CAPTCHA_UNSOLVABLE",
    });

    const directories = await readdir(artifactsDir);
    expect(directories.filter((name) => name.startsWith("captcha-attempt-"))).toHaveLength(1);
    const evidenceDirectories = directories.filter((name) => name.startsWith("captcha-failure-"));
    expect(evidenceDirectories).toEqual([expect.stringMatching(/^captcha-failure-[a-f0-9]{64}$/u)]);
    const evidenceDir = join(artifactsDir, evidenceDirectories[0]!);
    const files = await readdir(evidenceDir);
    expect(files).toHaveLength(2);
    const manifestName = files.find((name) => name.endsWith(".json"));
    const imageName = files.find((name) => name.endsWith(".png"));
    expect(manifestName).toBeDefined();
    expect(imageName).toBeDefined();
    const manifest = JSON.parse(await readFile(join(evidenceDir, manifestName!), "utf8"));
    expect(manifest).toMatchObject({
      schemaVersion: "captcha-provider-failure-evidence/v1",
      artifactKind: kind,
      ...(kind === "image_grid_click" ? { grid } : { width: 400, height: 74 }),
      task: "Click the blue square.",
      taskTextHash: `sha256:${createHash("sha256").update("Click the blue square.").update("\0").digest("hex")}`,
      artifactBindingHash: `sha256:${"a".repeat(64)}`,
      artifactChallengeHash: `sha256:${"b".repeat(64)}`,
      provider: "rucaptcha",
      providerRequestId: "2008",
      classification: "provider_rejected",
      errorCode: "ERROR_CAPTCHA_UNSOLVABLE",
      imageFile: imageName,
    });
    expect(await readFile(join(evidenceDir, imageName!))).toEqual(image);
    expect((await stat(join(evidenceDir, manifestName!))).mode & 0o777).toBe(0o600);
    expect((await stat(join(evidenceDir, imageName!))).mode & 0o777).toBe(0o600);
    expect(checkpoints.at(-1)).toMatchObject({
      phase: "ATTEMPT_FINISHED",
      failureEvidenceRef: `${evidenceDirectories[0]}/${manifestName}`,
      failureEvidenceHash: expect.stringMatching(/^sha256:[a-f0-9]{64}$/u),
    });
    expect(await readFile(join(evidenceDir, manifestName!), "utf8")).not.toContain("rc-key");
  });

  const rejectionEvidence = () => {
    // The unit exercises header validation; the browser regression supplies a real PNG.
    const image = Buffer.alloc(24);
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(image);
    image.writeUInt32BE(418, 16);
    image.writeUInt32BE(458, 20);
    return {
      image, width: 418, height: 458,
      bindingHash: `sha256:${"a".repeat(64)}` as const,
      taskTextHash: `sha256:${"b".repeat(64)}` as const,
      diagnostic: createCaptchaBoundedVisualRejectionDetails("surface", "VISUAL_REFERENCE_UNPROVEN", true,
        { visualChoiceCount: 9, visualReferenceCount: 0 }, "REFERENCE_CARDINALITY"),
    };
  };

  it("stores pre-provider rejection separately with hashed ownership and restricted permissions", async () => {
    const artifactsDir = await mkdtemp(join(tmpdir(), "captcha-rejection-"));
    temporaryDirectories.push(artifactsDir);
    const fetchMock = vi.spyOn(globalThis, "fetch");
    const evidence = rejectionEvidence();
    const identity = { workRef: "opaque-work-reference", revealRef: "opaque-reveal-reference" };
    await persistVisualCaptchaRejection(evidence, identity, { artifactsDir }, Date.now() + 5_000);
    const directories = await readdir(artifactsDir);
    expect(directories).toEqual([expect.stringMatching(/^captcha-rejection-[a-f0-9]{64}$/u)]);
    const directory = join(artifactsDir, directories[0]!);
    const serialized = await readFile(join(directory, "manifest.json"), "utf8");
    expect(JSON.parse(serialized)).toMatchObject({
      schemaVersion: "captcha-visual-rejection-evidence/v1", dispatchState: "NOT_DISPATCHED",
      workRefHash: `sha256:${createHash("sha256").update(identity.workRef).digest("hex")}`,
      revealRefHash: `sha256:${createHash("sha256").update(identity.revealRef).digest("hex")}`,
      width: 418, height: 458, diagnostic: evidence.diagnostic,
      imageHash: `sha256:${createHash("sha256").update(evidence.image).digest("hex")}`,
    });
    expect(serialized).not.toMatch(/opaque-|providerRequestId|taskId|"task":/u);
    expect(await readFile(join(directory, "challenge.png"))).toEqual(evidence.image);
    expect((await stat(directory)).mode & 0o777).toBe(0o700);
    for (const name of ["challenge.png", "manifest.json"]) expect((await stat(join(directory, name))).mode & 0o777).toBe(0o600);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("keeps rejected, expired and unavailable diagnostic writes out of settlement", async () => {
    const artifactsDir = await mkdtemp(join(tmpdir(), "captcha-rejection-invalid-"));
    temporaryDirectories.push(artifactsDir);
    const evidence = rejectionEvidence();
    const identity = { workRef: "work", revealRef: "reveal" };
    for (const invalid of [{ ...evidence, image: Buffer.from("not a PNG") }, { ...evidence, width: 400 },
      { ...evidence, image: Buffer.alloc(4_000_001) }]) {
      await expect(persistVisualCaptchaRejection(invalid, identity, { artifactsDir }, Date.now() + 5_000)).resolves.toBeUndefined();
    }
    await persistVisualCaptchaRejection(evidence, identity, { artifactsDir }, Date.now() - 1);
    await persistVisualCaptchaRejection(evidence, identity, {}, Date.now() + 5_000);
    await expect(persistVisualCaptchaRejection(evidence, identity, { artifactsDir: join(artifactsDir, "missing") }, Date.now() + 5_000)).resolves.toBeUndefined();
    expect(await readdir(artifactsDir)).toEqual([]);
  });

  it("does not follow a rejection evidence directory symlink", async () => {
    const artifactsDir = await mkdtemp(join(tmpdir(), "captcha-rejection-link-"));
    const target = await mkdtemp(join(tmpdir(), "captcha-rejection-protected-"));
    temporaryDirectories.push(artifactsDir, target);
    const identity = { workRef: "work", revealRef: "reveal" };
    const hashes = [identity.workRef, identity.revealRef].map((ref) => `sha256:${createHash("sha256").update(ref).digest("hex")}`);
    const evidenceId = createHash("sha256").update(hashes[0]!).update("\0").update(hashes[1]!).digest("hex");
    await symlink(target, join(artifactsDir, `captcha-rejection-${evidenceId}`));
    await persistVisualCaptchaRejection(rejectionEvidence(), identity, { artifactsDir }, Date.now() + 5_000);
    expect(await readdir(target)).toEqual([]);
  });

  it("rejects a visual CAPTCHA coordinate outside submitted image", async () => {
    vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(textResponse(JSON.stringify({ errorId: 0, taskId: 2006 })))
      .mockResolvedValueOnce(textResponse(JSON.stringify({ errorId: 0, status: "ready", solution: { coordinates: [{ x: 120, y: 20 }] } })));

    await expect(solveCaptcha({
      kind: "visual_click_coordinates",
      imageBase64: testPng().toString("base64"),
      width: 120,
      height: 160,
      task: "Click the blue squares.",
      provider: "rucaptcha",
      timeoutMs: 10_000,
      pollIntervalMs: 1,
      allowFallback: false,
    }, { ruCaptchaApiKey: "rc-key" })).rejects.toThrow("outside submitted image");
  });

  it("falls back from CapMonster to Cap.Guru for a documented shared kind", async () => {
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(jsonResponse({ errorId: 1, errorCode: "ERROR_ZERO_BALANCE" }))
      .mockResolvedValueOnce(textResponse(JSON.stringify({ status: 1, request: "3003" })))
      .mockResolvedValueOnce(textResponse(JSON.stringify({ status: 1, request: "fallback-token" })));

    await expect(
      solveCaptcha(
        { kind: "recaptcha_v2", websiteURL: "https://site.example/signup", websiteKey: "site-key", timeoutMs: 10_000, pollIntervalMs: 1 },
        { capMonsterApiKey: "cm-key", capGuruApiKey: "cg-key" }
      )
    ).resolves.toEqual({ provider: "capguru", token: "fallback-token", taskId: "3003" });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("keeps the safety-dominant task lineage after a safe fallback later becomes ambiguous", async () => {
    const phases: string[] = [];
    vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(jsonResponse({ errorId: 1, errorCode: "ERROR_ZERO_BALANCE" }))
      .mockResolvedValueOnce(textResponse(JSON.stringify({ status: 1, request: "fallback-ambiguous-task" })))
      .mockResolvedValueOnce(textResponse(JSON.stringify({ status: 0, request: "CAPCHA_NOT_READY" })));

    await expect(solveCaptcha(
      {
        kind: "recaptcha_v2",
        websiteURL: "https://site.example/signup",
        websiteKey: "site-key",
        timeoutMs: 40,
        pollIntervalMs: 1,
        onProviderCheckpoint: async (checkpoint) => { phases.push(checkpoint.phase); },
      },
      { capMonsterApiKey: "cm-key", capGuruApiKey: "cg-key" },
    )).rejects.toMatchObject({
      provider: "capguru",
      taskId: "fallback-ambiguous-task",
      dispatchState: "AMBIGUOUS",
    });

    expect(phases).toContain("TASK_NOT_CREATED");
    expect(phases.filter((phase) => phase === "TASK_DISPATCH_STARTED")).toHaveLength(2);
  });

  it("does not fall back to Cap.Guru when a shared-kind scenario disables fallback", async () => {
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(jsonResponse({ errorId: 1, errorCode: "ERROR_ZERO_BALANCE" }));

    await expect(
      solveCaptcha(
        { kind: "recaptcha_v2", websiteURL: "https://site.example/signup", websiteKey: "site-key", timeoutMs: 10_000, pollIntervalMs: 1, allowFallback: false },
        { capMonsterApiKey: "cm-key", capGuruApiKey: "cg-key" }
      )
    ).rejects.toThrow("ERROR_ZERO_BALANCE");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0]?.[0])).not.toContain("cap.guru");
  });

  it("does not substitute another configured provider when an exact provider is unavailable", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch");

    await expect(
      solveCaptcha(
        { kind: "recaptcha_v2", websiteURL: "https://site.example/signup", websiteKey: "site-key", provider: "capmonster", timeoutMs: 10_000, allowFallback: false },
        { capGuruApiKey: "cg-key" }
      )
    ).rejects.toThrow();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("emits provider attempt telemetry across fallback and captures provider cost", async () => {
    const attempts: CaptchaAttemptTelemetry[] = [];
    vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(jsonResponse({ errorId: 1, errorCode: "ERROR_ZERO_BALANCE" }))
      .mockResolvedValueOnce(textResponse(JSON.stringify({ status: 1, request: "telemetry-task" })))
      .mockResolvedValueOnce(textResponse(JSON.stringify({ status: 1, request: "telemetry-token" })));

    await solveCaptcha(
      { kind: "recaptcha_v2", websiteURL: "https://site.example/signup", websiteKey: "site-key", timeoutMs: 10_000, pollIntervalMs: 1 },
      {
        capMonsterApiKey: "cm-key",
        capGuruApiKey: "cg-key",
        onAttempt: (attempt) => attempts.push(attempt)
      }
    );

    expect(attempts).toEqual([
      expect.objectContaining({ provider: "capmonster", type: "recaptcha_v2", status: "failed", classification: "budget_exhausted", retryable: false, attempts: 1, timeoutMs: 5_000 }),
      expect.objectContaining({ provider: "capguru", type: "recaptcha_v2", status: "succeeded", classification: "solved", attempts: 2, taskId: "telemetry-task", timeoutMs: expect.any(Number) })
    ]);
  });

  it("normalizes mixed-case provider error codes in CAPTCHA telemetry", async () => {
    const attempts: CaptchaAttemptTelemetry[] = [];
    vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(textResponse(JSON.stringify({ status: 1, request: "unsolvable-task" })))
      .mockResolvedValueOnce(textResponse(JSON.stringify({ status: 0, request: "ERROR_captcha_UNSOLVABLE" })));

    await expect(
      solveCaptcha(
        {
          kind: "recaptcha_v2",
          websiteURL: "https://site.example/signup",
          websiteKey: "site-key",
          provider: "capguru",
          timeoutMs: 10_000,
          pollIntervalMs: 1
        },
        {
          capGuruApiKey: "cg-key",
          onAttempt: (attempt) => attempts.push(attempt)
        }
      )
    ).rejects.toMatchObject({
      name: "CaptchaSolveError",
      classification: "provider_rejected",
      retryable: false
    });

    expect(attempts).toEqual([
      expect.objectContaining({
        provider: "capguru",
        status: "failed",
        classification: "provider_rejected",
        errorCode: "ERROR_CAPTCHA_UNSOLVABLE",
        taskId: "unsolvable-task"
      })
    ]);
  });

  it("reserves a bounded share of the deadline for a compatible fallback", () => {
    expect(captchaProviderAttemptTimeout(120_000, 2)).toBe(80_000);
    expect(captchaProviderAttemptTimeout(10_000, 2)).toBe(5_000);
    expect(captchaProviderAttemptTimeout(120_000, 1)).toBe(120_000);
  });

  it("marks a created-task timeout as retryable and preserves only the safe task id", async () => {
    const attempts: CaptchaAttemptTelemetry[] = [];
    vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(jsonResponse({ errorId: 0, taskId: 991 }))
      .mockResolvedValueOnce(jsonResponse({ errorId: 0, status: "processing" }));

    await expect(
      solveCaptcha(
        { kind: "turnstile", websiteURL: "https://site.example/signup", websiteKey: "site-key", timeoutMs: 20, pollIntervalMs: 1 },
        { capMonsterApiKey: "cm-key", onAttempt: (attempt) => attempts.push(attempt) }
      )
    ).rejects.toMatchObject({
      name: "CaptchaSolveError",
      errorType: "timeout",
      retryable: true,
      classification: "timeout"
    });

    expect(attempts).toEqual([expect.objectContaining({
      provider: "capmonster",
      status: "failed",
      classification: "timeout",
      retryable: true,
      taskId: 991
    })]);
  });

  it("skips the unsupported Cap.Guru enterprise route without an HTTP request", async () => {
    const attempts: CaptchaAttemptTelemetry[] = [];
    const fetchMock = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(jsonResponse({ errorId: 1, errorCode: "ERROR_ZERO_BALANCE" }));

    await expect(
      solveCaptcha(
        { kind: "recaptcha_v2_enterprise", websiteURL: "https://site.example/signup", websiteKey: "enterprise-key", timeoutMs: 10_000 },
        { capMonsterApiKey: "cm-key", capGuruApiKey: "cg-key", onAttempt: (attempt) => attempts.push(attempt) }
      )
    ).rejects.toMatchObject({ errorType: "captcha", retryable: false });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0]?.[0])).toContain("capmonster.cloud/createTask");
    expect(attempts).toEqual(expect.arrayContaining([
      expect.objectContaining({ provider: "capguru", status: "skipped", classification: "unsupported", retryable: false, attempts: 0 }),
      expect.objectContaining({ provider: "capmonster", status: "failed", classification: "budget_exhausted", retryable: false, attempts: 1 })
    ]));
  });

  it("redacts credential-like provider diagnostics before emitting telemetry", async () => {
    const attempts: CaptchaAttemptTelemetry[] = [];
    vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(jsonResponse({ errorId: 1, errorDescription: "key=telemetry-test-secret" }));

    await expect(
      solveCaptcha(
        { kind: "turnstile", websiteURL: "https://site.example/signup", websiteKey: "site-key", timeoutMs: 10_000 },
        { capMonsterApiKey: "cm-key", onAttempt: (attempt) => attempts.push(attempt) }
      )
    ).rejects.toThrow("key=[redacted]");

    expect(attempts[0]).toMatchObject({ error: expect.stringContaining("key=[redacted]") });
    expect(JSON.stringify(attempts)).not.toContain("telemetry-test-secret");
  });

  it("returns and reports the task cost supplied by CapMonster", async () => {
    const onAttempt = vi.fn();
    vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(jsonResponse({ errorId: 0, taskId: 46 }))
      .mockResolvedValueOnce(jsonResponse({ errorId: 0, status: "ready", cost: "0.00125", solution: { token: "priced-token" } }));

    await expect(
      solveCaptcha(
        { kind: "turnstile", websiteURL: "https://site.example/signup", websiteKey: "site-key", timeoutMs: 10_000, pollIntervalMs: 1 },
        { capMonsterApiKey: "cm-key", onAttempt }
      )
    ).resolves.toMatchObject({ provider: "capmonster", taskId: 46, cost: 0.00125 });
    expect(onAttempt).toHaveBeenCalledWith(expect.objectContaining({ status: "succeeded", cost: 0.00125 }));
  });

  it("records a persistent ten-percent budget baseline without storing provider keys", async () => {
    const directory = await mkdtemp(join(tmpdir(), "veriflow-captcha-budget-"));
    temporaryDirectories.push(directory);
    const statePath = join(directory, "budget.json");
    vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(jsonResponse({ errorId: 0, balance: 100 }))
      .mockResolvedValueOnce(jsonResponse({ errorId: 0, taskId: 44 }))
      .mockResolvedValueOnce(jsonResponse({ errorId: 0, status: "ready", solution: { token: "budgeted-token" } }))
      .mockResolvedValueOnce(jsonResponse({ errorId: 0, balance: 99.5 }));

    await expect(
      solveCaptcha(
        { kind: "recaptcha_v2", websiteURL: "https://site.example/signup", websiteKey: "site-key", timeoutMs: 10_000, pollIntervalMs: 1 },
        {
          capMonsterApiKey: "secret-provider-key",
          captchaBudgetMaxPercent: 10,
          captchaBudgetSafetyPercent: 1,
          captchaBudgetStatePath: statePath
        }
      )
    ).resolves.toMatchObject({ provider: "capmonster", token: "budgeted-token" });

    const state = await readFile(statePath, "utf8");
    expect(state).toContain('"baselineBalance": 100');
    expect(state).toContain('"minimumBalance": 90');
    expect(state).toContain('"observedSpend": 0.5');
    expect(state).not.toContain("secret-provider-key");
  });

  it("fails closed before creating another task when the safety reserve would cross the ten-percent ceiling", async () => {
    const directory = await mkdtemp(join(tmpdir(), "veriflow-captcha-budget-"));
    temporaryDirectories.push(directory);
    const statePath = join(directory, "budget.json");
    await writeFile(
      statePath,
      JSON.stringify({
        version: 1,
        maxPercent: 10,
        safetyPercent: 1,
        providers: {
          capmonster: {
            baselineBalance: 100,
            lastBalance: 90.5,
            minimumBalance: 90,
            observedSpend: 9.5,
            startedAt: "2026-07-14T00:00:00.000Z",
            updatedAt: "2026-07-14T00:00:00.000Z"
          }
        }
      })
    );
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(jsonResponse({ errorId: 0, balance: 90.5 }));

    await expect(
      solveCaptcha(
        { kind: "recaptcha_v2", websiteURL: "https://site.example/signup", websiteKey: "site-key" },
        {
          capMonsterApiKey: "cm-key",
          captchaBudgetMaxPercent: 10,
          captchaBudgetSafetyPercent: 1,
          captchaBudgetStatePath: statePath
        }
      )
    ).rejects.toThrow("maximum spend is 10%");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0]?.[0])).toContain("/getBalance");
  });

  it("marks a budget preflight failure as not dispatched", async () => {
    const directory = await mkdtemp(join(tmpdir(), "veriflow-captcha-budget-"));
    temporaryDirectories.push(directory);
    const fetchMock = vi.spyOn(globalThis, "fetch").mockRejectedValueOnce(new Error("provider fetch failed"));

    await expect(
      solveCaptcha(
        { kind: "recaptcha_v2", websiteURL: "https://site.example/signup", websiteKey: "site-key", timeoutMs: 10_000 },
        { capMonsterApiKey: "cm-key", captchaBudgetMaxPercent: 10, captchaBudgetStatePath: join(directory, "budget.json") }
      )
    ).rejects.toMatchObject({ dispatchState: "NOT_DISPATCHED", classification: "network", retryable: true });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("subtracts budget preflight time from the single provider deadline", async () => {
    const directory = await mkdtemp(join(tmpdir(), "veriflow-captcha-budget-"));
    temporaryDirectories.push(directory);
    let now = 1_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      now = 1_101;
      return jsonResponse({ errorId: 0, balance: 100 });
    });

    await expect(solveCaptcha(
      { kind: "recaptcha_v2", websiteURL: "https://site.example/signup", websiteKey: "site-key", timeoutMs: 100 },
      { capMonsterApiKey: "cm-key", captchaBudgetMaxPercent: 10, captchaBudgetStatePath: join(directory, "budget.json") },
    )).rejects.toMatchObject({
      dispatchState: "NOT_DISPATCHED",
      errorCode: "CAPTCHA_PROVIDER_PREFLIGHT_TIMEOUT",
    });

    expect(fetchMock.mock.calls.every(([url]) => String(url).includes("/getBalance"))).toBe(true);
  });

  it("times out a queued budget lock without dispatching a second task", async () => {
    const directory = await mkdtemp(join(tmpdir(), "veriflow-captcha-budget-"));
    temporaryDirectories.push(directory);
    const statePath = join(directory, "budget.json");
    let releaseCreate!: (response: Response) => void;
    const pendingCreate = new Promise<Response>((resolve) => { releaseCreate = resolve; });
    const fetchMock = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(jsonResponse({ errorId: 0, balance: 100 }))
      .mockImplementationOnce(() => pendingCreate)
      .mockResolvedValueOnce(jsonResponse({ errorId: 0, status: "ready", solution: { token: "first-token" } }))
      .mockResolvedValueOnce(jsonResponse({ errorId: 0, balance: 99.9 }));
    const config = { capMonsterApiKey: "cm-key", captchaBudgetMaxPercent: 10, captchaBudgetStatePath: statePath };
    const first = solveCaptcha(
      { kind: "recaptcha_v2", websiteURL: "https://site.example/signup", websiteKey: "site-key", timeoutMs: 2_000 },
      config
    );
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));

    await expect(
      solveCaptcha(
        { kind: "recaptcha_v2", websiteURL: "https://site.example/signup", websiteKey: "site-key", timeoutMs: 25 },
        config
      )
    ).rejects.toMatchObject({ dispatchState: "NOT_DISPATCHED", classification: "timeout", retryable: true });

    releaseCreate(jsonResponse({ errorId: 0, taskId: 901 }));
    await expect(first).resolves.toMatchObject({ provider: "capmonster", token: "first-token", taskId: 901 });
  });
});

const windowsUserAgent = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/138.0.0.0 Safari/537.36";
const testProxy = {
  protocol: "https",
  host: "192.0.2.25",
  port: 8443,
  username: "proxy-user",
  password: "proxy-pass"
} as const;

function createTaskBody(fetchMock: { mock: { calls: readonly (readonly unknown[])[] } }, callIndex = 0) {
  const request = fetchMock.mock.calls[callIndex]?.[1] as RequestInit | undefined;
  if (typeof request?.body !== "string") throw new Error("Expected a JSON createTask request body");
  return JSON.parse(request.body) as { task: Record<string, unknown> };
}

function jsonResponse(body: unknown) {
  return {
    ok: true,
    json: vi.fn(async () => body)
  } as unknown as Response;
}

function textResponse(body: string) {
  return {
    ok: true,
    json: vi.fn(async () => JSON.parse(body)),
    text: vi.fn(async () => body)
  } as unknown as Response;
}
