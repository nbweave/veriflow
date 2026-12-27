import type { Browser, BrowserContext, Page, Request, Route } from "playwright";
import { describe, expect, it, vi } from "vitest";
import {
  classifyRegistrationError,
  decideRegistrationFailure,
  runSprint500RegistrationOrchestrator,
  type Sprint500RegistrationOrchestratorInput
} from "./sprint500-registration-orchestrator";
import type {
  Sprint500ReadyNoCaptchaCandidate,
  Sprint500RegistrationResult
} from "./sprint500-registration-executor";

describe("Sprint 500 registration orchestrator", () => {
  it("keeps post-submit uncertainty out of selector failures", () => {
    expect(classifyRegistrationError(
      "registration_success_unverified: registration form remained visible after submit"
    )).toBe("other");
    expect(classifyRegistrationError("registration_form_invalid: country:value missing")).toBe("validation");
    expect(classifyRegistrationError("runtime_captcha_detected:hcaptcha")).toBe("validation");
    expect(classifyRegistrationError(
      "All compatible CAPTCHA providers failed: capmonster: CAPTCHA solve timed out; capguru: ERROR_GOOGLEKEY"
    )).toBe("validation");
    expect(classifyRegistrationError(
      "All compatible CAPTCHA providers failed: capmonster: CAPTCHA solve timed out"
    )).toBe("timeout");
  });

  it("chooses the next safe action from structured result evidence", () => {
    expect(decideRegistrationFailure(failureResult({
      error: "activation_poll_timeout:imap_network_timeout",
      emailActivation: {
        required: true,
        attempted: true,
        found: false,
        activated: false,
        marker: null,
        reason: "activation_poll_timeout:imap_network_timeout"
      }
    }))).toMatchObject({
      failureClass: "transport",
      retryable: true,
      nextAction: "technical_retry",
      submitSafety: "no_submit_observed"
    });

    expect(decideRegistrationFailure(failureResult({
      error: "activation_poll_timeout:imap_network_timeout",
      submitAttempted: true,
      emailActivation: {
        required: true,
        attempted: true,
        found: false,
        activated: false,
        marker: null,
        reason: "activation_poll_timeout:imap_network_timeout"
      }
    }))).toMatchObject({
      failureClass: "transport",
      retryable: true,
      nextAction: "recovery_only",
      submitSafety: "submitted_unverified"
    });

    expect(decideRegistrationFailure(failureResult({
      error: "registration_form_not_found"
    }))).toMatchObject({
      failureClass: "form_contract",
      nextAction: "map_refresh"
    });

    expect(decideRegistrationFailure(failureResult({
      error: "All compatible CAPTCHA providers failed: timeout + ERROR_GOOGLEKEY"
    }), [{
      provider: "capmonster",
      type: "recaptcha_v2",
      status: "failed",
      classification: "timeout",
      retryable: true,
      attempts: 1,
      durationMs: 1
    }])).toMatchObject({
      failureClass: "form_contract",
      nextAction: "map_refresh",
      reason: "captcha_contract_invalid"
    });

    expect(decideRegistrationFailure(failureResult({
      error: "registration_success_unverified",
      submitAttempted: true
    }))).toEqual({
      failureClass: "uncertain",
      retryable: true,
      nextAction: "recovery_only",
      submitSafety: "submitted_unverified",
      reason: "submit_observed_without_confirmed_registration"
    });

    expect(decideRegistrationFailure(failureResult({
      error: "Registration resource unavailable: password_provision_failed"
    }))).toMatchObject({
      failureClass: "resource",
      nextAction: "technical_retry",
      reason: "password_provision_failed"
    });
  });

  it("classifies network signatures before a generic timeout for safe pre-submit proxy fallback", () => {
    expect(classifyRegistrationError(
      "Navigation timeout after net::ERR_TIMED_OUT"
    )).toBe("network");
  });

  it("runs candidates direct-first through isolated contexts even when fallback proxies are reserved", async () => {
    const browser = browserFixture();
    const onProgress = vi.fn(async () => undefined);
    const result = await runSprint500RegistrationOrchestrator({
      candidates: [candidate("one.example"), candidate("two.example"), candidate("three.example")],
      proxies: [
        { server: "http://proxy-a.example:8080", username: "a", password: "secret-a" },
        { server: "http://proxy-b.example:8080" }
      ],
      sessions: [
        { email: "one@example.com", password: "Pass-1", username: "one" },
        { email: "two@example.com", password: "Pass-2", username: "two" },
        { email: "three@example.com", password: "Pass-3", username: "three" }
      ],
      concurrency: 2,
      typingDelayMs: 60,
      onProgress,
      createBrowser: async () => browser.browser
    });

    expect(result.stats).toMatchObject({
      total: 3,
      attempted: 3,
      successful: 3,
      failed: 0,
      timeoutFailures: 0,
      selectorFailures: 0,
      validationFailures: 0,
      sessionUnavailable: 0,
      concurrency: 2
    });
    expect(result.results.map((entry) => entry.domain)).toEqual(["one.example", "two.example", "three.example"]);
    expect(result.results.map((entry) => entry.proxyIndex)).toEqual([0, 1, 0]);
    expect(result.results.map((entry) => entry.networkPath)).toEqual(["direct", "direct", "direct"]);
    expect(result.results.map((entry) => entry.sessionIndex)).toEqual([0, 1, 2]);
    expect(browser.newContext).toHaveBeenCalledTimes(3);
    expect(browser.close).toHaveBeenCalledOnce();
    expect(browser.contexts.every((context) => (
      context.newContextOptions as { proxy?: unknown; serviceWorkers?: string }
    ).proxy === undefined)).toBe(true);
    expect(browser.contexts.every((context) => (
      context.newContextOptions as { serviceWorkers?: string }
    ).serviceWorkers === "block")).toBe(true);
    expect(browser.contexts.every((context) => context.close.mock.calls.length === 1)).toBe(true);
    expect(browser.pages.every((page) => (page.route.mock.calls as unknown as Array<[string, unknown]>)[0]?.[0] === "**/*")).toBe(true);
    expect(onProgress).toHaveBeenCalledTimes(3);
    expect(onProgress).toHaveBeenLastCalledWith({
      processed: 3,
      total: 3,
      successful: 3,
      failed: 0
    });
  });

  it("does not reuse sessions by default and reports missing session without opening a context", async () => {
    const browser = browserFixture();
    const result = await runSprint500RegistrationOrchestrator({
      candidates: [candidate("one.example"), candidate("two.example")],
      sessions: [{ email: "one@example.com", password: "Pass-1" }],
      sessionUnavailableReasons: [null, "password_provision_failed"],
      concurrency: 2,
      createBrowser: async () => browser.browser
    });

    expect(result.stats).toMatchObject({
      total: 2,
      attempted: 1,
      successful: 1,
      failed: 1,
      sessionUnavailable: 1
    });
    expect(result.results[1]).toMatchObject({
      success: false,
      errorClass: "session_unavailable",
      sessionIndex: null,
      error: "Registration resource unavailable: password_provision_failed",
      failureDecision: {
        failureClass: "resource",
        nextAction: "technical_retry",
        reason: "password_provision_failed"
      }
    });
    expect(browser.newContext).toHaveBeenCalledTimes(1);
  });

  it("classifies validation failures from fail-closed candidates", async () => {
    const browser = browserFixture();
    const dirty = candidate("dirty.example", {
      registrationMap: {
        ...candidate("dirty.example").registrationMap,
        fields: {
          ...candidate("dirty.example").registrationMap.fields,
          email: { selector: "input[type='email']", source: "heuristic" }
        }
      }
    });

    const result = await runSprint500RegistrationOrchestrator({
      candidates: [dirty],
      sessions: [{ email: "one@example.com", password: "Pass-1" }],
      createBrowser: async () => browser.browser
    });

    expect(result.stats).toMatchObject({
      successful: 0,
      failed: 1,
      validationFailures: 1
    });
    expect(result.results[0]?.errorClass).toBe("validation");
    expect(browser.newContext).not.toHaveBeenCalled();
  });

  it("blocks heavy resource requests when route handler is invoked", async () => {
    const browser = browserFixture();
    await runSprint500RegistrationOrchestrator({
      candidates: [candidate("one.example")],
      sessions: [{ email: "one@example.com", password: "Pass-1" }],
      createBrowser: async () => browser.browser
    });

    const handler = (browser.pages[0]?.route.mock.calls as unknown as Array<[string, (route: Route) => Promise<void>]>)[0]?.[1];
    expect(handler).toBeTypeOf("function");
    const imageRoute = routeFixture("https://one.example/logo.png", "image");
    await handler!(imageRoute.route);
    expect(imageRoute.abort).toHaveBeenCalledWith("blockedbyclient");

    const trackerRoute = routeFixture("https://www.google-analytics.com/g/collect", "fetch");
    await handler!(trackerRoute.route);
    expect(trackerRoute.abort).toHaveBeenCalledWith("blockedbyclient");

    const websocketRoute = routeFixture("wss://one.example/socket", "websocket");
    await handler!(websocketRoute.route);
    expect(websocketRoute.abort).toHaveBeenCalledWith("blockedbyclient");

    const captchaRoute = routeFixture("https://newassets.hcaptcha.com/captcha.js", "script");
    await handler!(captchaRoute.route);
    expect(captchaRoute.continueRoute).toHaveBeenCalledOnce();

    const documentRoute = routeFixture("https://one.example/register", "document");
    await handler!(documentRoute.route);
    expect(documentRoute.continueRoute).toHaveBeenCalledOnce();
  });

  it("does not bypass a required proxy after a pre-submit network failure", async () => {
    const browser = browserFixture({ failProxyNavigation: true });
    const result = await runSprint500RegistrationOrchestrator({
      candidates: [candidate("proxy-only.example", { requiresProxy: true })],
      proxies: [{ server: "http://proxy.example:8080" }],
      sessions: [{ email: "one@example.com", password: "Pass-1" }],
      createBrowser: async () => browser.browser
    });

    expect(result.results[0]).toMatchObject({
      success: false,
      errorClass: "network",
      submitAttempted: false,
      networkPath: "proxy"
    });
    expect(browser.newContext).toHaveBeenCalledTimes(1);
  });

  it("fails closed without opening a browser when a required proxy is unavailable", async () => {
    const browser = browserFixture();
    const result = await runSprint500RegistrationOrchestrator({
      candidates: [candidate("proxy-only.example", { requiresProxy: true })],
      proxies: [],
      sessions: [{ email: "one@example.com", password: "Pass-1" }],
      createBrowser: async () => browser.browser
    });

    expect(result.results[0]).toMatchObject({
      success: false,
      errorClass: "network",
      error: expect.stringContaining("Required proxy is unavailable"),
      submitAttempted: false
    });
    expect(browser.newContext).not.toHaveBeenCalled();
  });

  it("retries through a proxy only after a pre-submit direct network failure", async () => {
    const browser = browserFixture({ failDirectNavigation: "net::ERR_CONNECTION_RESET" });
    const result = await runSprint500RegistrationOrchestrator({
      candidates: [candidate("fallback.example")],
      proxies: [{ server: "http://proxy.example:8080" }],
      sessions: [{ email: "one@example.com", password: "Pass-1" }],
      createBrowser: async () => browser.browser
    });

    expect(result.results[0]).toMatchObject({
      success: true,
      errorClass: null,
      networkPath: "direct_then_proxy"
    });
    expect(result.results[0]?.warnings).toContain(
      "Registration retried through the proxy after a confirmed pre-submit direct access/network failure."
    );
    expect(browser.newContext).toHaveBeenCalledTimes(2);
    expect(browser.contexts[0]?.newContextOptions).toMatchObject({ serviceWorkers: "block" });
    expect(browser.contexts[1]?.newContextOptions).toMatchObject({
      serviceWorkers: "block",
      proxy: { server: "http://proxy.example:8080" }
    });
  });

  it("retries through a proxy after a confirmed direct HTTP 403", async () => {
    const browser = browserFixture({ directHttpStatus: 403 });
    const result = await runSprint500RegistrationOrchestrator({
      candidates: [candidate("blocked.example")],
      proxies: [{ server: "http://proxy.example:8080" }],
      sessions: [{ email: "one@example.com", password: "Pass-1" }],
      createBrowser: async () => browser.browser
    });

    expect(result.results[0]).toMatchObject({
      success: true,
      errorClass: null,
      networkPath: "direct_then_proxy"
    });
    expect(browser.newContext).toHaveBeenCalledTimes(2);
  });

  it("does not spend proxy traffic on TLS or non-network failures", async () => {
    const browser = browserFixture({ failDirectNavigation: "net::ERR_CERT_COMMON_NAME_INVALID" });
    const result = await runSprint500RegistrationOrchestrator({
      candidates: [candidate("tls.example")],
      proxies: [{ server: "http://proxy.example:8080" }],
      sessions: [{ email: "one@example.com", password: "Pass-1" }],
      createBrowser: async () => browser.browser
    });

    expect(result.results[0]).toMatchObject({
      success: false,
      errorClass: "network",
      networkPath: "direct"
    });
    expect(browser.newContext).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["registration_form_invalid: unsupported required control", "validation"],
    ["runtime_captcha_detected:hcaptcha", "validation"],
    ["selector missing for email field", "selector"],
    ["email_activation_timeout:imap_network_timeout", "timeout"]
  ] as const)("does not proxy-retry %s", async (directFailure, errorClass) => {
    const browser = browserFixture({ failDirectNavigation: directFailure });
    const result = await runSprint500RegistrationOrchestrator({
      candidates: [candidate("no-proxy-retry.example")],
      proxies: [{ server: "http://proxy.example:8080" }],
      sessions: [{ email: "one@example.com", password: "Pass-1" }],
      createBrowser: async () => browser.browser
    });

    expect(result.results[0]).toMatchObject({
      success: false,
      errorClass,
      networkPath: "direct"
    });
    expect(browser.newContext).toHaveBeenCalledTimes(1);
  });
});

function failureResult(overrides: Partial<Sprint500RegistrationResult>): Sprint500RegistrationResult {
  return {
    success: false,
    error: "unknown",
    registrationUrl: "https://example.com/register",
    currentUrl: "https://example.com/register",
    durationMs: 1,
    filledFields: [],
    checkedCheckboxes: [],
    successSignal: null,
    warnings: [],
    captcha: null,
    emailActivation: null,
    errorArtifact: null,
    submitAttempted: false,
    ...overrides
  };
}

function candidate(domain: string, overrides: Partial<Sprint500ReadyNoCaptchaCandidate> = {}): Sprint500ReadyNoCaptchaCandidate {
  return {
    domain,
    admissionStatus: "ready_no_captcha",
    capabilities: {
      registrationFormDetected: true,
      captchaDetected: false,
      botChallengeDetected: false,
      unsupportedRequiredFieldDetected: false
    },
    registrationMap: {
      version: 1,
      mode: "registration",
      registrationUrl: `https://${domain}/register`,
      fields: {
        email: { selector: "input[name='email']", source: "detected" },
        password: { selector: "input[name='password']", source: "detected" },
        username: { selector: "input[name='username']", source: "detected", optional: true }
      },
      submit: { selector: "button[type='submit']", source: "detected" },
      blockers: []
    },
    ...overrides
  };
}

function browserFixture(fixtureOptions: {
  failProxyNavigation?: boolean;
  failDirectNavigation?: string;
  directHttpStatus?: number;
} = {}) {
  const pages: Array<ReturnType<typeof pageFixture>> = [];
  const contexts: Array<ReturnType<typeof contextFixture>> = [];
  const newContext = vi.fn(async (contextOptions) => {
    const page = pageFixture();
    if (fixtureOptions.failProxyNavigation && contextOptions?.proxy) {
      page.goto.mockRejectedValue(new Error("net::ERR_TUNNEL_CONNECTION_FAILED"));
    }
    if (fixtureOptions.failDirectNavigation && !contextOptions?.proxy) {
      page.goto.mockRejectedValue(new Error(fixtureOptions.failDirectNavigation));
    }
    if (fixtureOptions.directHttpStatus && !contextOptions?.proxy) {
      page.goto.mockResolvedValue({ status: () => fixtureOptions.directHttpStatus } as never);
    }
    pages.push(page);
    const context = contextFixture(contextOptions, page);
    contexts.push(context);
    return context as unknown as BrowserContext;
  });
  const close = vi.fn(async () => undefined);
  return {
    browser: { newContext, close } as unknown as Pick<Browser, "newContext" | "close">,
    newContext,
    close,
    contexts,
    pages
  };
}

function contextFixture(newContextOptions: unknown, page: ReturnType<typeof pageFixture>) {
  return {
    newContextOptions,
    newPage: vi.fn(async () => page as unknown as Page),
    close: vi.fn(async () => undefined)
  };
}

function pageFixture() {
  let currentUrl = "about:blank";
  const locators = new Map<string, ReturnType<typeof locatorFixture>>();
  const getLocator = (selector: string) => {
    const existing = locators.get(selector);
    if (existing) return existing;
    const created = locatorFixture(selector, () => {
      currentUrl = currentUrl.replace(/\/register$/, "/welcome");
    });
    locators.set(selector, created);
    return created;
  };
  return {
    setDefaultTimeout: vi.fn(),
    setDefaultNavigationTimeout: vi.fn(),
    route: vi.fn(async () => undefined),
    goto: vi.fn(async (url: string) => {
      currentUrl = url;
      return null;
    }),
    locator: vi.fn((selector: string) => getLocator(selector)),
    getByRole: vi.fn((role: string, options?: { name?: RegExp }) =>
      getLocator(`role=${role}:${String(options?.name ?? "")}`)),
    url: vi.fn(() => currentUrl),
    waitForURL: vi.fn(async (predicate: (url: URL) => boolean) => {
      await new Promise((resolve) => setTimeout(resolve, 0));
      if (!predicate(new URL(currentUrl))) throw new Error("timeout");
    }),
    waitForLoadState: vi.fn(async () => undefined),
    waitForTimeout: vi.fn(async () => undefined),
    evaluate: vi.fn(async (fn: unknown, arg?: unknown) => {
      if (
        typeof fn === "function" &&
        fn.name === "runtimeRegistrationSnapshot" &&
        arg &&
        typeof arg === "object" &&
        "fields" in arg &&
        "submit" in arg
      ) {
        const map = arg as Sprint500ReadyNoCaptchaCandidate["registrationMap"];
        return {
          version: 1,
          fields: {
            email: map.fields.email,
            password: map.fields.password,
            passwordConfirmation: map.fields.passwordConfirmation ?? null,
            username: map.fields.username ?? null
          },
          submit: map.submit,
          additionalFields: map.additionalFields ?? [],
          requiredCheckboxes: map.requiredCheckboxes ?? [],
          captcha: map.captcha ?? null,
          captchaDetectedKind: map.captcha?.kind ?? null,
          unresolvedRequiredControls: []
        };
      }
      return [];
    })
  };
}

function locatorFixture(selector: string, onClick?: () => void) {
  const fixture = {
    first: vi.fn(() => fixture),
    waitFor: vi.fn(async () => undefined),
    isEnabled: vi.fn(async () => true),
    isVisible: vi.fn(async () => false),
    getAttribute: vi.fn(async (name: string) => {
      if (name !== "type") return null;
      if (/password/i.test(selector)) return "password";
      if (/button|submit/i.test(selector)) return "submit";
      if (/email/i.test(selector)) return "email";
      return "text";
    }),
    focus: vi.fn(async () => undefined),
    fill: vi.fn(async () => undefined),
    pressSequentially: vi.fn(async () => undefined),
    dispatchEvent: vi.fn(async () => undefined),
    check: vi.fn(async () => undefined),
    click: vi.fn(async () => {
      onClick?.();
    })
  };
  fixture.isVisible.mockImplementation(async () => selector.includes("success"));
  return fixture;
}

function routeFixture(url: string, resourceType: string) {
  const abort = vi.fn(async () => undefined);
  const continueRoute = vi.fn(async () => undefined);
  const request = {
    url: vi.fn(() => url),
    resourceType: vi.fn(() => resourceType)
  } as unknown as Request;
  const route = {
    request: vi.fn(() => request),
    abort,
    continue: continueRoute
  } as unknown as Route;
  return { route, abort, continueRoute };
}
