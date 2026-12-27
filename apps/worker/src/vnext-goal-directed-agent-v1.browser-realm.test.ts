import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright";
import { compileAdapterReplayRoute, FreshAdapterReplayExecutor, type StructuredPageState, type TypedExecutionPlan } from "@veriflow/shared";
import { extractWorkerStructuredPageState, restateWorkerStructuredPageState } from "./browser-structured-page-state";
import { discoverCaptchaChallenge, injectCaptchaToken } from "./scenarios/playwright-steps";
import {
  captureFulfillmentCaptchaRequest,
  FulfillmentCaptchaBrokerError,
  type FulfillmentCaptchaHydrationAuthority,
  inspectFulfillmentCaptchaContract,
  ProductionCaptchaChallengeExecutor,
  releaseCaptchaPostSolveMutationGuards,
  trackFulfillmentCaptchaResources,
} from "./captcha-challenge-executor";
import { classifyFulfillmentNavigationInterruption } from "./fulfillment-live-browser-runtime";

function legacyCaptchaHarness(config: any, dependencies: any = {}) {
  const executor = new ProductionCaptchaChallengeExecutor(config, dependencies) as any;
  const solveCurrent = executor.solveCurrent.bind(executor);
  const solveImageGridCurrent = executor.solveImageGridCurrent.bind(executor);
  executor.inspectCurrent = (page: Page) => inspectFulfillmentCaptchaContract(
    page,
    dependencies.discover,
    config.recaptchaClickEnabled === true,
  );
  executor.solveCurrent = async (
    page: Page,
    deadlineAt: number,
    provider: "capmonster" | "capguru" | "rucaptcha",
    proxy?: unknown,
    expectedBindingHash?: string,
    hydrationAuthority?: FulfillmentCaptchaHydrationAuthority,
    onProviderCheckpoint?: unknown,
    sessionCookiePolicy?: { kind: "fresh-registration"; emptyContextProven: true },
  ) => {
    if (hydrationAuthority) {
      return solveImageGridCurrent(
        page,
        deadlineAt,
        provider,
        expectedBindingHash,
        hydrationAuthority,
        onProviderCheckpoint,
        sessionCookiePolicy,
      );
    }
    return solveCurrent(
      page,
      deadlineAt,
      provider,
      proxy,
      expectedBindingHash,
      onProviderCheckpoint,
      sessionCookiePolicy,
      undefined,
      undefined,
      undefined,
      config.recaptchaClickEnabled === true,
    );
  };
  return executor;
}

function hydrationAuthority(
  bindingRef: string,
  authorize: FulfillmentCaptchaHydrationAuthority["authorize"],
  settle: FulfillmentCaptchaHydrationAuthority["settle"],
) {
  return {
    bind: vi.fn(async (request: Parameters<FulfillmentCaptchaHydrationAuthority["bind"]>[0]) => ({
      bindingRef,
      requestFingerprint: request.requestFingerprint,
    })),
    authorize,
    settle,
  } satisfies FulfillmentCaptchaHydrationAuthority;
}

describe("VNext goal-directed production-shaped browser acceptance", () => {
  let browser: Browser;
  beforeAll(async () => { browser = await chromium.launch({ headless: true }); });
  afterAll(async () => { await browser?.close(); });

  it("1: obvious signup is one deterministic current navigation", async () => {
    const fixture = await open(`<a href="/signup">Create account</a>`);
    const state = await observe(fixture.page, 1);
    expect(state.actions).toEqual([expect.objectContaining({ tool: "NAVIGATE", navigation: expect.objectContaining({ pathClass: "REGISTER" }) })]);
    await fixture.close();
  });

  it("2: hidden SPA signup is reachable through a safe current menu activation", async () => {
    const fixture = await open(`<button aria-label="Account menu" onclick="document.querySelector('a').hidden=false">Account</button><a hidden href="/signup">Create account</a>`);
    const initial = await observe(fixture.page, 1);
    expect(initial.actions).toEqual([expect.objectContaining({ tool: "CLICK", derivedIntent: "NON_MUTATING_CONTROL" })]);
    await fixture.page.getByRole("button", { name: "Account menu" }).click();
    const materialized = await observe(fixture.page, 2);
    expect(materialized.actions).toEqual(expect.arrayContaining([expect.objectContaining({ tool: "NAVIGATE", navigation: expect.objectContaining({ pathClass: "REGISTER" }) })]));
    await fixture.close();
  });

  it("3: existing-account login exposes username/password and one owned submit", async () => {
    const fixture = await open(loginHtml());
    const state = await observe(fixture.page, 1, "LOGGING_IN");
    expect(state.page.kind).toBe("LOGIN");
    expect(state.controls.map((control) => control.semanticRole)).toEqual(expect.arrayContaining(["USERNAME", "PASSWORD"]));
    expect(state.actions.filter((action) => action.derivedIntent === "LOGIN_SUBMIT")).toHaveLength(1);
    await fixture.close();
  });

  it("4: rejected existing account can materialize a current fresh-registration alternative", async () => {
    const fixture = await open(`${loginHtml()}<a href="/signup">Create a new account</a>`);
    const rejected = await observe(fixture.page, 1, "LOGGING_IN");
    const alternative = rejected.actions.find((action) => action.navigation?.pathClass === "REGISTER");
    expect(alternative).toBeTruthy();
    await fixture.page.goto("https://site.test/signup");
    await fixture.page.setContent(registrationHtml());
    const registration = await observe(fixture.page, 2, "REGISTERING");
    expect(registration.surfaces).toEqual([expect.objectContaining({ role: "REGISTRATION", active: true })]);
    await fixture.close();
  });

  it("5: OTP verification exposes only an opaque typed value ref and owned submit", async () => {
    const fixture = await open(`<form method="post" action="/verify"><label>Verification code<input autocomplete="one-time-code" aria-label="Security code" name="verification_code" required></label><button type="submit">Verify email</button></form>`);
    const state = await observe(fixture.page, 1, "VERIFYING_EMAIL");
    expect(state.actions).toEqual(expect.arrayContaining([
      expect.objectContaining({ valueRef: "EMAIL_VERIFICATION_CODE" }),
      expect.objectContaining({ derivedIntent: "EMAIL_VERIFICATION_SUBMIT" }),
    ]));
    expect(state.blockers).not.toEqual(expect.arrayContaining([expect.objectContaining({ code: "CAPTCHA" })]));
    expect(JSON.stringify(state)).not.toContain("123456");
    await fixture.close();
  });

  it.each([
    ["input without autocomplete", `<form method="post" action="/verify"><label>Verification code<input name="verification_code" required></label><button type="submit">Verify email</button></form>`],
    ["textarea one-time-code", `<form method="post" action="/verify"><label>Security code<textarea autocomplete="one-time-code" name="verification_code" required></textarea></label><button type="submit">Verify email</button></form>`],
    ["security-code OTP without autocomplete", `<form method="post" action="/verify"><label>Security code<input name="otp" aria-label="Security code" required></label><button type="submit">Verify email</button></form>`],
    ["ordinary challenge title", `<form method="post" action="/signup"><label>Challenge title<input name="challenge_title" required></label><button type="submit">Continue</button></form>`],
  ] as const)("5a: %s remains email verification rather than CAPTCHA", async (_label, html) => {
    const fixture = await open(html);
    const state = await observe(fixture.page, 1, "VERIFYING_EMAIL");
    expect(state.blockers).not.toEqual(expect.arrayContaining([expect.objectContaining({ code: "CAPTCHA" })]));
    await fixture.close();
  });

  it("6: magic-link token remains runtime-only while the resulting page is observable", async () => {
    const fixture = await open(`<h1>Email verified</h1>`, "https://site.test/verify?token=runtime-only-secret");
    const state = await observe(fixture.page, 1, "VERIFYING_EMAIL");
    expect(state.site.location.queryKeys).toEqual(["token"]);
    expect(JSON.stringify(state)).not.toContain("runtime-only-secret");
    await fixture.close();
  });

  it("7: supported CAPTCHA is represented only as a blocker/capability boundary", async () => {
    const fixture = await open(`<div class="turnstile-captcha" data-sitekey="public-site-key"></div><a href="/signup">Create account</a>`);
    const state = await observe(fixture.page, 1);
    expect(state.blockers).toEqual([expect.objectContaining({ code: "CAPTCHA" })]);
    expect(JSON.stringify(state)).not.toMatch(/captcha.?token|solver.?token/iu);
    await fixture.close();
  });

  it("7a: a trusted Cloudflare diagnostic page is recoverable and stores no page content", async () => {
    const fixture = await open(`<main id="cf-error-details"><a href="https://www.cloudflare.com/">Cloudflare</a></main>`, "https://site.test/signup");
    await expect(classifyFulfillmentNavigationInterruption(fixture.page, { status: () => 403 } as never))
      .resolves.toBe("cdn_diagnostic_page");
    await fixture.close();
  });

  it("7a-security: a lookalike vendor link cannot classify an ordinary page as a Cloudflare diagnostic", async () => {
    const fixture = await open(`<main id="cf-error-details"><a href="https://cloudflare.com.attacker.test/">Help</a></main>`, "https://site.test/signup");
    await expect(classifyFulfillmentNavigationInterruption(fixture.page, { status: () => 403 } as never))
      .resolves.toBeNull();
    await fixture.close();
  });

  it.each([
    ["reCAPTCHA", '<div class="g-recaptcha" data-sitekey="public-site-key"></div>'],
    ["hCaptcha", '<div class="h-captcha" data-sitekey="public-site-key"></div>'],
    ["Turnstile", '<div class="cf-turnstile" data-sitekey="public-site-key"></div>'],
  ])("7a-captcha: supported %s on HTTP 503 remains owned by the CAPTCHA capability", async (_label, html) => {
    const fixture = await open(html, "https://site.test/signup");
    await expect(classifyFulfillmentNavigationInterruption(fixture.page, { status: () => 503 } as never))
      .resolves.toBeNull();
    await fixture.close();
  });

  it("7a-loose: an unproved challenge shell on HTTP 503 remains transport-transient", async () => {
    const fixture = await open('<form id="challenge-form"><button>Continue</button></form>', "https://site.test/signup");
    await expect(classifyFulfillmentNavigationInterruption(fixture.page, { status: () => 503 } as never))
      .resolves.toBe("upstream_http_503");
    await fixture.close();
  });

  it("7b: an injected provider token clears the CAPTCHA blocker without exposing the token", async () => {
    const fixture = await open(`<form method="post" action="/signup"><div class="h-captcha" data-sitekey="public-site-key"></div><textarea name="h-captcha-response">provider-secret-token</textarea><button type="submit">Create account</button></form>`);
    const state = await observe(fixture.page, 1);
    expect(state.blockers).toEqual([]);
    expect(JSON.stringify(state)).not.toContain("provider-secret-token");
    await fixture.close();
  });

  it("7c: hidden generic CAPTCHA markup does not block an otherwise current registration surface", async () => {
    const fixture = await open(`<form method="post" action="/signup"><div id="captcha-template" hidden></div><label>Email<input type="email" name="email" required></label><label>Password<input type="password" name="password" autocomplete="new-password" required></label><button type="submit">Create account</button></form>`, "https://site.test/signup");
    const state = await observe(fixture.page, 1, "REGISTERING");
    expect(state.page.kind).toBe("REGISTRATION");
    expect(state.blockers).not.toEqual(expect.arrayContaining([expect.objectContaining({ code: "CAPTCHA" })]));
    expect(state.actions).toEqual(expect.arrayContaining([expect.objectContaining({ derivedIntent: "REGISTRATION_SUBMIT" })]));
    await expect(discoverCaptchaChallenge(fixture.page)).resolves.toBeNull();
    await fixture.close();
  });

  it("7d: hidden exact invisible CAPTCHA remains blocked with a solvable contract", async () => {
    const fixture = await open(`<form method="post" action="/signup"><div class="g-recaptcha" data-sitekey="public-site-key" data-size="invisible" hidden></div><label>Email<input type="email" name="email" required></label><label>Password<input type="password" name="password" autocomplete="new-password" required></label><button type="submit">Create account</button></form>`, "https://site.test/signup");
    const state = await observe(fixture.page, 1, "REGISTERING");
    expect(state.blockers).toEqual(expect.arrayContaining([expect.objectContaining({ code: "CAPTCHA" })]));
    await expect(discoverCaptchaChallenge(fixture.page)).resolves.toMatchObject({
      kind: "recaptcha_v2",
      siteKey: "public-site-key",
      isInvisible: true,
    });
    expect(JSON.stringify(state)).not.toContain("public-site-key");
    await fixture.close();
  });

  it("7e: hidden incomplete provider placeholder does not invent an unsolvable CAPTCHA", async () => {
    const fixture = await open(`<form method="post" action="/signup"><div class="g-recaptcha" data-sitekey="x" hidden></div><label>Email<input type="email" name="email" required></label><label>Password<input type="password" name="password" autocomplete="new-password" required></label><button type="submit">Create account</button></form>`, "https://site.test/signup");
    const state = await observe(fixture.page, 1, "REGISTERING");
    expect(state.blockers).not.toEqual(expect.arrayContaining([expect.objectContaining({ code: "CAPTCHA" })]));
    expect(state.actions).toEqual(expect.arrayContaining([expect.objectContaining({ derivedIntent: "REGISTRATION_SUBMIT" })]));
    await expect(discoverCaptchaChallenge(fixture.page)).rejects.toMatchObject({
      errorType: "captcha",
      context: { manualReviewCode: "legacy_captcha_incomplete" },
    });
    await fixture.close();
  });

  it("7f: visible incomplete provider placeholder stays fail-closed with redacted evidence", async () => {
    const fixture = await open(`<form method="post" action="/signup"><div class="g-recaptcha" data-sitekey="not valid!"></div><textarea name="g-recaptcha-response">stale-provider-token</textarea><label>Email<input type="email" name="email" required></label><label>Password<input type="password" name="password" autocomplete="new-password" required></label><button type="submit">Create account</button></form>`, "https://site.test/signup");
    const state = await observe(fixture.page, 1, "REGISTERING");
    expect(state.blockers).toEqual(expect.arrayContaining([expect.objectContaining({ code: "CAPTCHA" })]));
    expect(JSON.stringify(state)).not.toContain("not valid!");
    await expect(discoverCaptchaChallenge(fixture.page)).rejects.toMatchObject({
      errorType: "captcha",
      context: { manualReviewCode: "legacy_captcha_incomplete" },
    });
    await fixture.close();
  });

  it("7g: a token from another CAPTCHA family cannot clear the current challenge", async () => {
    const fixture = await open(`<form method="post" action="/signup"><div class="h-captcha" data-sitekey="public-site-key"></div><textarea name="g-recaptcha-response">wrong-family-token</textarea><button type="submit">Create account</button></form>`, "https://site.test/signup");
    const state = await observe(fixture.page, 1, "REGISTERING");
    expect(state.blockers).toEqual(expect.arrayContaining([expect.objectContaining({ code: "CAPTCHA" })]));
    expect(JSON.stringify(state)).not.toContain("wrong-family-token");
    await fixture.close();
  });

  it("7h: a generic widget becomes solvable only when one provider script proves its family", async () => {
    const fixture = await open(`<form method="post" action="/signup"><script src="https://www.google.com/recaptcha/api.js?render=explicit"></script><div class="captcha" data-sitekey="public-site-key"></div><label>Email<input type="email" name="email" required></label><button type="submit">Create account</button></form>`, "https://site.test/signup");
    await expect(discoverCaptchaChallenge(fixture.page)).resolves.toMatchObject({ kind: "recaptcha_v2", siteKey: "public-site-key" });
    const state = await observe(fixture.page, 1, "REGISTERING");
    expect(state.blockers).toEqual(expect.arrayContaining([expect.objectContaining({ code: "CAPTCHA" })]));
    expect(JSON.stringify(state)).not.toContain("public-site-key");
    await fixture.close();
  });

  it("7h-resource: retains a strict official reCAPTCHA contract after its provider frame is removed", async () => {
    const html = `<form method="post" action="/signup"><div class="captcha">Human verification</div><label>Email<input type="email" name="email" required></label><button type="submit">Create account</button><script>
      const frame = document.createElement('iframe');
      frame.src = 'https://www.google.com/recaptcha/api2/anchor?k=public-site-key';
      frame.addEventListener('load', () => frame.remove());
      document.querySelector('.captcha').append(frame);
    </script></form>`;
    const fixture = await routed(async (page) => {
      await trackFulfillmentCaptchaResources(page);
      await page.route("https://site.test/**", (route) => route.fulfill({ status: 200, contentType: "text/html", body: html }));
      await page.route("https://www.google.com/recaptcha/api2/anchor**", async (route) => {
        await captureFulfillmentCaptchaRequest(page, route.request());
        await route.fulfill({ status: 200, contentType: "text/html", body: "<main>anchor</main>" });
      });
    }, "https://site.test/signup");
    await expect.poll(() => fixture.page.frames().length).toBe(1);

    await expect(discoverCaptchaChallenge(fixture.page)).resolves.toBeNull();
    const solve = vi.fn(async () => ({ provider: "capmonster" as const, token: "provider-secret-token", taskId: 73, cost: 0.002 }));
    const broker = legacyCaptchaHarness({}, {
      discover: discoverCaptchaChallenge,
      solve,
      apply: injectCaptchaToken,
    });
    await expect(broker.inspectCurrent(fixture.page)).resolves.toEqual({
      status: "SUPPORTED", reason: "EXACT_CHALLENGE", blocking: true, kind: "recaptcha_v2",
    });
    await expect(broker.solveCurrent(fixture.page, Date.now() + 30_000, "capmonster")).resolves.toMatchObject({
      kind: "recaptcha_v2", provider: "capmonster", applied: true, taskId: "73",
    });
    const state = await observe(fixture.page, 1, "REGISTERING");
    expect(state.blockers).not.toEqual(expect.arrayContaining([expect.objectContaining({ code: "CAPTCHA" })]));
    expect(solve).toHaveBeenCalledOnce();
    expect(JSON.stringify(state)).not.toContain("provider-secret-token");
    await fixture.close();
  });

  it("7h-resource-lookalike: ignores an official-host image request that resembles a provider frame", async () => {
    const fixture = await routed(async (page) => {
      await trackFulfillmentCaptchaResources(page);
      await page.route("https://site.test/**", (route) => route.fulfill({ status: 200, contentType: "text/html", body: `<form method="post" action="/signup"><div class="captcha">Human verification<img src="https://www.google.com/recaptcha/api2/anchor?k=fake-site-key"></div><button type="submit">Create account</button></form>` }));
      await page.route("https://www.google.com/recaptcha/api2/anchor**", async (route) => {
        await captureFulfillmentCaptchaRequest(page, route.request());
        await route.fulfill({ status: 200, contentType: "image/png", body: Buffer.from([]) });
      });
    }, "https://site.test/signup");
    await expect(discoverCaptchaChallenge(fixture.page)).resolves.toBeNull();
    const broker = legacyCaptchaHarness({}, {
      discover: discoverCaptchaChallenge,
      solve: vi.fn(),
      apply: injectCaptchaToken,
    });
    await expect(broker.inspectCurrent(fixture.page)).resolves.toMatchObject({ status: "CONTRACT_INCOMPLETE" });
    await fixture.close();
  });

  it("7h-resource-mixed: rejects a detached provider contract when another CAPTCHA marker is present", async () => {
    const html = `<form method="post" action="/signup"><div class="captcha">Human verification</div><div id="secondary-captcha">Other challenge</div><button type="submit">Create account</button><script>
      const frame = document.createElement('iframe'); frame.src='https://www.google.com/recaptcha/api2/anchor?k=public-site-key'; frame.addEventListener('load', () => frame.remove()); document.querySelector('.captcha').append(frame);
    </script></form>`;
    const fixture = await routed(async (page) => {
      await trackFulfillmentCaptchaResources(page);
      await page.route("https://site.test/**", (route) => route.fulfill({ status: 200, contentType: "text/html", body: html }));
      await page.route("https://www.google.com/recaptcha/api2/anchor**", async (route) => {
        await captureFulfillmentCaptchaRequest(page, route.request());
        await route.fulfill({ status: 200, contentType: "text/html", body: "anchor" });
      });
    }, "https://site.test/signup");
    await expect.poll(() => fixture.page.frames().length).toBe(1);
    const solve = vi.fn();
    const broker = legacyCaptchaHarness({}, { discover: discoverCaptchaChallenge, solve, apply: injectCaptchaToken });
    await expect(broker.inspectCurrent(fixture.page)).resolves.toMatchObject({ status: "CONTRACT_AMBIGUOUS", reason: "MIXED_CHALLENGE_FAMILIES" });
    await expect(broker.solveCurrent(fixture.page, Date.now() + 30_000, "capmonster")).rejects.toMatchObject({
      code: "CONTRACT_INVALID", dispatchState: "NOT_DISPATCHED", reason: "MIXED_CHALLENGE_FAMILIES",
    } satisfies Partial<FulfillmentCaptchaBrokerError>);
    expect(solve).not.toHaveBeenCalled();
    await fixture.close();
  });

  it("7h-resource-topology: does not dispatch when a detached widget cannot be bound to one form", async () => {
    const html = `<form><div class="captcha">Human verification</div><script>
      const frame = document.createElement('iframe'); frame.src='https://www.google.com/recaptcha/api2/anchor?k=public-site-key'; frame.addEventListener('load', () => frame.remove()); document.querySelector('.captcha').append(frame);
    </script></form><form><button>Other form</button></form>`;
    const fixture = await routed(async (page) => {
      await trackFulfillmentCaptchaResources(page);
      await page.route("https://site.test/**", (route) => route.fulfill({ status: 200, contentType: "text/html", body: html }));
      await page.route("https://www.google.com/recaptcha/api2/anchor**", async (route) => {
        await captureFulfillmentCaptchaRequest(page, route.request());
        await route.fulfill({ status: 200, contentType: "text/html", body: "anchor" });
      });
    }, "https://site.test/signup");
    await expect.poll(() => fixture.page.frames().length).toBe(1);
    const solve = vi.fn();
    const broker = legacyCaptchaHarness({}, { discover: discoverCaptchaChallenge, solve, apply: injectCaptchaToken });
    await expect(broker.solveCurrent(fixture.page, Date.now() + 30_000, "capmonster")).rejects.toMatchObject({
      code: "CONTRACT_INVALID", dispatchState: "NOT_DISPATCHED", reason: "PROVIDER_RESPONSE_FIELD_MISSING_CONTRACT",
    } satisfies Partial<FulfillmentCaptchaBrokerError>);
    expect(solve).not.toHaveBeenCalled();
    await fixture.close();
  });

  it("7h-resource-stale: never applies a paid token after the page changes", async () => {
    const captchaHtml = `<form><div class="captcha">Human verification</div><script>
      const frame = document.createElement('iframe'); frame.src='https://www.google.com/recaptcha/api2/anchor?k=public-site-key'; frame.addEventListener('load', () => frame.remove()); document.querySelector('.captcha').append(frame);
    </script></form>`;
    const fixture = await routed(async (page) => {
      await trackFulfillmentCaptchaResources(page);
      await page.route("https://site.test/**", (route) => route.fulfill({ status: 200, contentType: "text/html", body: new URL(route.request().url()).pathname === "/signup" ? captchaHtml : "<main>Different page</main>" }));
      await page.route("https://www.google.com/recaptcha/api2/anchor**", async (route) => {
        await captureFulfillmentCaptchaRequest(page, route.request());
        await route.fulfill({ status: 200, contentType: "text/html", body: "anchor" });
      });
    }, "https://site.test/signup");
    await expect.poll(() => fixture.page.frames().length).toBe(1);
    const apply = vi.fn(injectCaptchaToken);
    const solve = vi.fn(async () => {
      await fixture.page.goto("https://site.test/changed");
      return { provider: "capmonster" as const, token: "provider-secret-token", taskId: 74, cost: 0.002 };
    });
    const broker = legacyCaptchaHarness({}, { discover: discoverCaptchaChallenge, solve, apply });
    await expect(broker.solveCurrent(fixture.page, Date.now() + 30_000, "capmonster")).rejects.toMatchObject({
      code: "CONTRACT_INVALID", dispatchState: "CONFIRMED", reason: "MALFORMED_PROVIDER_CONTRACT",
    } satisfies Partial<FulfillmentCaptchaBrokerError>);
    expect(solve).toHaveBeenCalledOnce();
    expect(apply).not.toHaveBeenCalled();
    await fixture.close();
  });

  it("7h-resource-mutated: never applies a paid token after challenge topology changes in place", async () => {
    const captchaHtml = `<form><div class="captcha">Human verification</div><script>
      const frame = document.createElement('iframe'); frame.src='https://www.google.com/recaptcha/api2/anchor?k=public-site-key'; frame.addEventListener('load', () => frame.remove()); document.querySelector('.captcha').append(frame);
    </script></form>`;
    const fixture = await routed(async (page) => {
      await trackFulfillmentCaptchaResources(page);
      await page.route("https://site.test/**", (route) => route.fulfill({ status: 200, contentType: "text/html", body: captchaHtml }));
      await page.route("https://www.google.com/recaptcha/api2/anchor**", async (route) => {
        await captureFulfillmentCaptchaRequest(page, route.request());
        await route.fulfill({ status: 200, contentType: "text/html", body: "anchor" });
      });
    }, "https://site.test/signup");
    await expect.poll(() => fixture.page.frames().length).toBe(1);
    const apply = vi.fn(injectCaptchaToken);
    const solve = vi.fn(async () => {
      await fixture.page.evaluate(() => document.querySelector("form")!.insertAdjacentHTML("beforeend", '<div id="secondary-captcha">Other challenge</div>'));
      return { provider: "capmonster" as const, token: "provider-secret-token", taskId: 75, cost: 0.002 };
    });
    const broker = legacyCaptchaHarness({}, { discover: discoverCaptchaChallenge, solve, apply });
    await expect(broker.solveCurrent(fixture.page, Date.now() + 30_000, "capmonster")).rejects.toMatchObject({
      code: "CONTRACT_INVALID", dispatchState: "CONFIRMED", reason: "MALFORMED_PROVIDER_CONTRACT",
    } satisfies Partial<FulfillmentCaptchaBrokerError>);
    expect(solve).toHaveBeenCalledOnce();
    expect(apply).not.toHaveBeenCalled();
    await fixture.close();
  });

  it("7i: a same-origin iframe path containing recaptcha is not a provider contract", async () => {
    const fixture = await open(`<form method="post" action="/signup"><iframe src="/docs/recaptcha/help"></iframe><label>Email<input type="email" name="email" required></label><button type="submit">Create account</button></form>`, "https://site.test/signup");
    await expect(discoverCaptchaChallenge(fixture.page)).resolves.toBeNull();
    const state = await observe(fixture.page, 1, "REGISTERING");
    expect(state.blockers).not.toEqual(expect.arrayContaining([expect.objectContaining({ code: "CAPTCHA" })]));
    await fixture.close();
  });

  it("7j: script-only reCAPTCHA v3 is detected before registration submit", async () => {
    const fixture = await open(`<form method="post" action="/signup"><script src="https://www.google.com/recaptcha/api.js?render=public-site-key"></script><label>Email<input type="email" name="email" required></label><button type="submit">Create account</button></form>`, "https://site.test/signup");
    await expect(discoverCaptchaChallenge(fixture.page)).resolves.toMatchObject({ kind: "recaptcha_v3", siteKey: "public-site-key" });
    const state = await observe(fixture.page, 1, "REGISTERING");
    expect(state.blockers).toEqual(expect.arrayContaining([expect.objectContaining({ code: "CAPTCHA" })]));
    expect(JSON.stringify(state)).not.toContain("public-site-key");
    await fixture.close();
  });

  it("7j-apply: solves script-only reCAPTCHA v3 and clears the canonical blocker", async () => {
    const fixture = await open(`<form method="post" action="/signup"><script src="https://www.google.com/recaptcha/api.js?render=public-site-key"></script><script>window.grecaptcha={execute:async()=>"site-token"}</script><label>Email<input type="email" name="email" required></label><button type="submit">Create account</button></form>`, "https://site.test/signup");
    const solve = async () => ({ provider: "capmonster" as const, token: "provider-secret-token", taskId: 7, cost: 0.002 });
    const broker = legacyCaptchaHarness({}, {
      discover: discoverCaptchaChallenge,
      solve,
      apply: injectCaptchaToken,
    });

    await expect(broker.inspectCurrent(fixture.page)).resolves.toMatchObject({ status: "SUPPORTED", kind: "recaptcha_v3" });
    await expect(broker.solveCurrent(fixture.page, Date.now() + 30_000, "capmonster")).resolves.toMatchObject({
      kind: "recaptcha_v3", applied: true, taskId: "7", actualUsd: 0.002,
    });
    await expect(fixture.page.evaluate(async () => ({
      execute: await (window as any).grecaptcha.execute(),
      response: (document.querySelector('[name="g-recaptcha-response"]') as HTMLTextAreaElement | null)?.value,
    }))).resolves.toEqual({ execute: "provider-secret-token", response: "provider-secret-token" });
    const state = await observe(fixture.page, 2, "REGISTERING");
    expect(state.blockers).not.toEqual(expect.arrayContaining([expect.objectContaining({ code: "CAPTCHA" })]));
    expect(JSON.stringify(state)).not.toContain("provider-secret-token");
    await fixture.close();
  });

  it("7j-image: solves one exact image challenge in the same browser context", async () => {
    const fixture = await open(`<form method="post" action="/signup"><canvas class="captcha-image" width="120" height="40"></canvas><label>Security code<input type="text" name="captcha" required></label><button type="submit">Create account</button></form>`, "https://site.test/signup");
    const solve = vi.fn(async () => ({ provider: "capmonster" as const, token: "image-answer", taskId: 71, cost: 0.001 }));
    const broker = legacyCaptchaHarness({}, {
      discover: discoverCaptchaChallenge,
      solve,
      apply: injectCaptchaToken,
    });
    await expect(broker.inspectCurrent(fixture.page)).resolves.toEqual({
      status: "SUPPORTED", reason: "EXACT_CHALLENGE", blocking: true, kind: "image_to_text",
    });
    const before = await observe(fixture.page, 1, "REGISTERING");
    expect(before.blockers).toEqual(expect.arrayContaining([expect.objectContaining({ code: "CAPTCHA" })]));
    const receipt = await broker.solveCurrent(fixture.page, Date.now() + 30_000, "capmonster");
    expect(receipt).toEqual({ kind: "image_to_text", provider: "capmonster", applied: true, taskId: "71", actualUsd: 0.001 });
    expect(JSON.stringify(receipt)).not.toContain("image-answer");
    expect(solve).toHaveBeenCalledWith(expect.objectContaining({ kind: "image_to_text", provider: "capmonster", allowFallback: false }), expect.anything());
    await expect(fixture.page.locator("input[name=captcha]").inputValue()).resolves.toBe("image-answer");
    await expect(broker.inspectCurrent(fixture.page)).resolves.toMatchObject({ status: "SUPPORTED", blocking: false, kind: "image_to_text" });
    const after = await observe(fixture.page, 2, "REGISTERING");
    expect(after.blockers).not.toEqual(expect.arrayContaining([expect.objectContaining({ code: "CAPTCHA" })]));
    expect(JSON.stringify(after)).not.toContain("image-answer");
    await fixture.close();
  });

  it("7j-recaptcha-click: materializes and solves one exact image grid in the same browser context", async () => {
    const image = `data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="300" height="300"><rect width="300" height="300" fill="steelblue"/></svg>')}`;
    const mainHtml = `<form method="post" action="/signup">
      <label>Email<input type="email" name="email" required></label>
      <iframe src="https://www.google.com/recaptcha/api2/anchor"></iframe>
      <textarea name="g-recaptcha-response" hidden></textarea>
      <button type="submit">Create account</button>
    </form>
    <script>
      window.__selected=[];
      addEventListener('message',(event)=>{
        if(event.origin!=='https://www.google.com')return;
        if(event.data==='open-grid'&&!document.querySelector('iframe[src*="bframe"]')){
          const frame=document.createElement('iframe');frame.src='https://www.google.com/recaptcha/api2/bframe';document.querySelector('form').append(frame);
        }
        if(event.data?.selected!==undefined)window.__selected.push(event.data.selected);
        if(event.data==='solved')document.querySelector('[name="g-recaptcha-response"]').value='worker-local-proof';
      });
    </script>`;
    const anchorHtml = `<button type="button" id="recaptcha-anchor" onclick="parent.postMessage('open-grid','https://site.test')">I am human</button>`;
    const gridHtml = `<div class="rc-imageselect-desc"><strong>waterfalls</strong></div>
      <img class="rc-image-tile-33" src="${image}">
      ${Array.from({ length: 9 }, (_, index) => `<button type="button" class="rc-imageselect-tile" onclick="parent.postMessage({selected:${index}},'https://site.test')">${index + 1}</button>`).join("")}
      <button type="button" id="recaptcha-verify-button" onclick="parent.postMessage('solved','https://site.test')">Verify</button>`;
    const fixture = await routed(async (page) => {
      await page.route("https://www.google.com/recaptcha/api2/anchor**", (route) => route.fulfill({ status: 200, contentType: "text/html", body: anchorHtml }));
      await page.route("https://www.google.com/recaptcha/api2/bframe**", (route) => route.fulfill({ status: 200, contentType: "text/html", body: gridHtml }));
      await page.route("https://site.test/**", (route) => route.fulfill({ status: 200, contentType: "text/html", body: mainHtml }));
    }, "https://site.test/signup");
    const solve = vi.fn(async () => ({
      provider: "capmonster" as const,
      kind: "recaptcha_click" as const,
      solution: { answer: [true, false, false, false, false, false, false, false, true] },
      taskId: 72,
      cost: 0.003,
    }));
    const broker = legacyCaptchaHarness({ recaptchaClickEnabled: true }, {
      discover: discoverCaptchaChallenge,
      solve,
      apply: injectCaptchaToken,
    });

    await expect(broker.inspectCurrent(fixture.page)).resolves.toEqual({
      status: "SUPPORTED", reason: "EXACT_CHALLENGE", blocking: true, kind: "recaptcha_click",
    });
    await expect(broker.solveCurrent(fixture.page, Date.now() + 30_000, "capmonster")).resolves.toEqual({
      kind: "recaptcha_click", provider: "capmonster", applied: true, taskId: "72", actualUsd: 0.003,
    });
    expect(solve).toHaveBeenCalledWith(expect.objectContaining({
      kind: "recaptcha_click", grid: "3x3", task: "Click on waterfalls", provider: "capmonster", allowFallback: false,
    }), expect.anything());
    expect(await fixture.page.evaluate(() => (window as any).__selected)).toEqual([0, 8]);
    await expect(broker.inspectCurrent(fixture.page)).resolves.toMatchObject({ status: "SUPPORTED", blocking: false, kind: "recaptcha_click" });
    const state = await observe(fixture.page, 2, "REGISTERING");
    expect(state.blockers).not.toEqual(expect.arrayContaining([expect.objectContaining({ code: "CAPTCHA" })]));
    expect(JSON.stringify(state)).not.toContain("worker-local-proof");
    expect(await releaseCaptchaPostSolveMutationGuards(fixture.page)).toBe(true);
    await fixture.page.reload();
    await expect(broker.inspectCurrent(fixture.page)).resolves.toMatchObject({
      status: "SUPPORTED", blocking: true, kind: "recaptcha_click",
    });
    await fixture.close();
  });

  it("7j-recaptcha-click-open-grid: solves one already-open official grid when the checkbox frame is absent", async () => {
    const image = `data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="300" height="300"><rect width="300" height="300" fill="steelblue"/></svg>')}`;
    const mainHtml = `<form method="post" action="/signup">
      <iframe src="https://www.google.com/recaptcha/api2/bframe"></iframe>
      <textarea name="g-recaptcha-response" hidden></textarea>
      <button type="submit">Create account</button>
    </form>
    <script>
      window.__selected=[];
      addEventListener('message',(event)=>{
        if(event.origin!=='https://www.google.com')return;
        if(event.data?.selected!==undefined)window.__selected.push(event.data.selected);
        if(event.data==='solved')document.querySelector('[name="g-recaptcha-response"]').value='worker-local-proof';
      });
    </script>`;
    const gridHtml = `<div class="rc-imageselect-desc"><strong>waterfalls</strong></div>
      <img class="rc-image-tile-33" src="${image}">
      ${Array.from({ length: 9 }, (_, index) => `<button type="button" class="rc-imageselect-tile" onclick="parent.postMessage({selected:${index}},'https://site.test')">${index + 1}</button>`).join("")}
      <button type="button" id="recaptcha-verify-button" onclick="parent.postMessage('solved','https://site.test')">Verify</button>`;
    const fixture = await routed(async (page) => {
      await page.route("https://www.google.com/recaptcha/api2/bframe**", (route) => route.fulfill({ status: 200, contentType: "text/html", body: gridHtml }));
      await page.route("https://site.test/**", (route) => route.fulfill({ status: 200, contentType: "text/html", body: mainHtml }));
    }, "https://site.test/signup");
    const solve = vi.fn(async () => ({
      provider: "capmonster" as const,
      kind: "recaptcha_click" as const,
      solution: { answer: [true, false, false, false, false, false, false, false, true] },
      taskId: 73,
      cost: 0.003,
    }));
    const broker = legacyCaptchaHarness({ recaptchaClickEnabled: true }, {
      discover: discoverCaptchaChallenge,
      solve,
      apply: injectCaptchaToken,
    });

    await expect(broker.inspectCurrent(fixture.page)).resolves.toEqual({
      status: "SUPPORTED", reason: "EXACT_CHALLENGE", blocking: true, kind: "recaptcha_click",
    });
    await expect(broker.solveCurrent(fixture.page, Date.now() + 30_000, "capmonster")).resolves.toEqual({
      kind: "recaptcha_click", provider: "capmonster", applied: true, taskId: "73", actualUsd: 0.003,
    });
    expect(await fixture.page.evaluate(() => (window as any).__selected)).toEqual([0, 8]);
    await expect(broker.inspectCurrent(fixture.page)).resolves.toMatchObject({ status: "SUPPORTED", blocking: false, kind: "recaptcha_click" });
    await fixture.close();
  });

  it("7j-recaptcha-click-prefilled: refuses a stale response before provider dispatch", async () => {
    const mainHtml = `<form><iframe src="https://www.google.com/recaptcha/api2/anchor"></iframe><textarea name="g-recaptcha-response">stale-response</textarea></form>`;
    const fixture = await routed(async (page) => {
      await page.route("https://www.google.com/recaptcha/api2/anchor**", (route) => route.fulfill({ status: 200, contentType: "text/html", body: `<button id="recaptcha-anchor">I am human</button>` }));
      await page.route("https://site.test/**", (route) => route.fulfill({ status: 200, contentType: "text/html", body: mainHtml }));
    }, "https://site.test/signup");
    const solve = vi.fn();
    const broker = legacyCaptchaHarness({ recaptchaClickEnabled: true }, {
      discover: discoverCaptchaChallenge,
      solve,
      apply: injectCaptchaToken,
    });

    await expect(broker.solveCurrent(fixture.page, Date.now() + 30_000, "capmonster")).rejects.toMatchObject({
      code: "CONTRACT_INVALID",
      dispatchState: "NOT_DISPATCHED",
      reason: "IMAGE_ANSWER_UNPROVEN",
    });
    expect(solve).not.toHaveBeenCalled();
    await fixture.close();
  });

  it("7j-image-hydration: reclassifies one dynamically rendered image challenge before solving", async () => {
    const fixture = await open(`<form method="post" action="/signup"><div class="captcha-loader"></div><label>Email<input type="email" name="email" required></label><button type="submit">Create account</button></form><script>setTimeout(() => { const form=document.querySelector('form'); const canvas=document.createElement('canvas'); canvas.className='captcha-image'; canvas.width=120; canvas.height=40; const label=document.createElement('label'); label.textContent='Security code'; const input=document.createElement('input'); input.name='captcha'; input.required=true; label.append(input); form.prepend(canvas, label); }, 50)</script>`, "https://site.test/signup");
    const broker = legacyCaptchaHarness({}, {
      discover: discoverCaptchaChallenge,
      solve: vi.fn(),
      apply: injectCaptchaToken,
    });

    await expect(broker.inspectCurrent(fixture.page)).resolves.toEqual({
      status: "SUPPORTED", reason: "EXACT_CHALLENGE", blocking: true, kind: "image_to_text",
    });
    await fixture.close();
  });

  it("7j-lazy-recaptcha: reveals one offscreen in-form widget before classifying it", async () => {
    const mainHtml = `<div style="height:1600px"></div><form method="post" action="/signup">
      <div id="captcha-placeholder">Security check</div>
      <textarea name="g-recaptcha-response" hidden></textarea>
      <button type="submit">Create account</button>
    </form><script>
      addEventListener('scroll',()=>{
        const marker=document.querySelector('#captcha-placeholder');
        if(marker.getBoundingClientRect().top<innerHeight&&!marker.querySelector('iframe')&&!marker.dataset.loading){
          marker.dataset.loading='true';
          setTimeout(()=>{const frame=document.createElement('iframe');frame.src='https://www.google.com/recaptcha/api2/anchor';marker.append(frame);},2500);
        }
      });
    </script>`;
    const fixture = await routed(async (page) => {
      await page.route("https://www.google.com/recaptcha/api2/anchor**", (route) => route.fulfill({ status: 200, contentType: "text/html", body: `<button type="button" id="recaptcha-anchor">I am human</button>` }));
      await page.route("https://site.test/**", (route) => route.fulfill({ status: 200, contentType: "text/html", body: mainHtml }));
    }, "https://site.test/signup");
    const broker = legacyCaptchaHarness({ recaptchaClickEnabled: true }, {
      discover: discoverCaptchaChallenge,
      solve: vi.fn(),
      apply: injectCaptchaToken,
    });
    const snapshot = await observe(fixture.page, 1, "REGISTERING");
    expect(snapshot.blockers).toEqual(expect.arrayContaining([expect.objectContaining({ code: "CAPTCHA" })]));

    await expect(broker.inspectCurrent(fixture.page)).resolves.toEqual({
      status: "SUPPORTED", reason: "EXACT_CHALLENGE", blocking: true, kind: "recaptcha_click",
    });
    await expect(fixture.page.evaluate(() => scrollY)).resolves.toBeGreaterThan(0);
    await fixture.close();
  }, 12_000);

  it("7j-lazy-recaptcha-current: read-only observation cannot consume the authorized broker wait", async () => {
    const mainHtml = `<form method="post" action="/signup">
      <div id="captcha-placeholder">Security check</div>
      <button type="submit">Create account</button>
    </form><script>
      setTimeout(()=>{
        const marker=document.querySelector('#captcha-placeholder');
        const frame=document.createElement('iframe');
        frame.src='https://www.google.com/recaptcha/api2/anchor';
        marker.append(frame);
      },2500);
    </script>`;
    const fixture = await routed(async (page) => {
      await page.route("https://www.google.com/recaptcha/api2/anchor**", (route) => route.fulfill({ status: 200, contentType: "text/html", body: `<button type="button" id="recaptcha-anchor">I am human</button>` }));
      await page.route("https://site.test/**", (route) => route.fulfill({ status: 200, contentType: "text/html", body: mainHtml }));
    }, "https://site.test/signup");
    const broker = legacyCaptchaHarness({ recaptchaClickEnabled: true }, {
      discover: discoverCaptchaChallenge,
      solve: vi.fn(),
      apply: injectCaptchaToken,
    });

    const snapshot = await observe(fixture.page, 1, "REGISTERING");
    expect(snapshot.blockers).toEqual(expect.arrayContaining([expect.objectContaining({ code: "CAPTCHA" })]));
    await expect(broker.inspectCurrent(fixture.page)).resolves.toEqual({
      status: "SUPPORTED", reason: "EXACT_CHALLENGE", blocking: true, kind: "recaptcha_click",
    });
    await fixture.close();
  }, 12_000);

  it("7j-false-marker: a decorative CAPTCHA status does not block registration", async () => {
    const fixture = await open(`<form method="post" action="/signup"><div class="captcha-status" role="status">No challenge required</div><label>Email<input type="email" name="email" required></label><button type="submit">Create account</button></form>`, "https://site.test/signup");
    const state = await observe(fixture.page, 1, "REGISTERING");
    expect(state.blockers).not.toEqual(expect.arrayContaining([expect.objectContaining({ code: "CAPTCHA" })]));
    await fixture.close();
  });

  it.each([
    [
      "visible marker only",
      `<form method="post" action="/signup"><div id="custom-captcha" data-private="marker-only-sentinel">Security check</div><label>Email<input type="email" name="email" required></label><button type="submit">Create account</button></form>`,
      "VISIBLE_GENERIC_MARKER",
      "marker-only-sentinel",
    ],
    [
      "image without answer",
      `<form method="post" action="/signup" data-private="image-only-sentinel"><canvas aria-label="Security code" width="120" height="40"></canvas><label>Email<input type="email" name="email" required></label><button type="submit">Create account</button></form>`,
      "IMAGE_WITHOUT_ANSWER",
      "image-only-sentinel",
    ],
    [
      "answer without image",
      `<form method="post" action="/signup" data-private="answer-only-sentinel"><label>CAPTCHA answer<input type="text" name="captcha_answer" required></label><button type="submit">Create account</button></form>`,
      "ANSWER_WITHOUT_IMAGE",
      "answer-only-sentinel",
    ],
    [
      "image and answer in unrelated forms",
      `<main data-private="unrelated-forms-sentinel"><form><canvas aria-label="Security code" width="120" height="40"></canvas></form><form method="post" action="/signup"><label>CAPTCHA answer<input type="text" name="captcha_answer" required></label><button type="submit">Create account</button></form></main>`,
      "IMAGE_ANSWER_RELATION_UNPROVEN",
      "unrelated-forms-sentinel",
    ],
  ] as const)("7j-topology: classifies %s without persisting page content", async (_label, html, reason, sentinel) => {
    const fixture = await open(html, "https://site.test/signup");
    const broker = legacyCaptchaHarness({}, {
      discover: discoverCaptchaChallenge,
      solve: vi.fn(),
      apply: injectCaptchaToken,
    });

    await expect(broker.inspectCurrent(fixture.page)).resolves.toEqual({
      status: "CONTRACT_INCOMPLETE",
      reason,
      blocking: true,
    });
    const state = await observe(fixture.page, 1, "REGISTERING");
    expect(state.blockers).toEqual(expect.arrayContaining([expect.objectContaining({ code: "CAPTCHA" })]));
    expect(JSON.stringify(state)).not.toContain(sentinel);
    await fixture.close();
  });

  it("7j-topology-grid: solves one exact custom image grid without submitting the registration form", async () => {
    const cells = Array.from({ length: 9 }, (_, index) => `<button type="button" style="order:${8 - index}" onclick="window.__selected.push(${index})"><img alt="tile ${index}" src="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='40' height='40'%3E%3Crect width='40' height='40' fill='rgb(${index * 20},80,120)'/%3E%3C/svg%3E"></button>`).join("");
    const fixture = await open(`<form method="post" action="/signup" onsubmit="window.__submitted=true"><div id="custom-captcha" data-private="grid-sentinel"><p>Select all images with waterfalls.</p><div style="display:grid;grid-template-columns:repeat(3,40px)">${cells}</div><button type="button" onclick="document.querySelector('#custom-captcha').remove()">Verify</button></div><button type="submit">Create account</button></form><script>window.__selected=[];window.__submitted=false</script>`, "https://site.test/signup");
    const solve = vi.fn(async () => ({
      provider: "rucaptcha" as const,
      kind: "image_grid_click" as const,
      solution: { answer: [true, false, false, false, false, false, false, false, true] },
      taskId: "grid-75",
    }));
    const broker = legacyCaptchaHarness({ recaptchaClickEnabled: true }, {
      discover: discoverCaptchaChallenge,
      solve,
      apply: injectCaptchaToken,
    });

    const inspection = await broker.inspectCurrent(fixture.page);
    expect(inspection).toEqual({ status: "SUPPORTED", reason: "EXACT_CHALLENGE", blocking: true, kind: "image_grid_click" });
    expect(JSON.stringify(inspection)).not.toContain("grid-sentinel");
    await expect(broker.solveCurrent(fixture.page, Date.now() + 30_000, "rucaptcha")).resolves.toEqual({
      kind: "image_grid_click", provider: "rucaptcha", applied: true, taskId: "grid-75",
    });
    expect(await fixture.page.evaluate(() => ({ selected: (window as any).__selected, submitted: (window as any).__submitted })))
      .toEqual({ selected: [8, 0], submitted: false });
    expect(solve).toHaveBeenCalledWith(expect.objectContaining({
      kind: "image_grid_click", grid: "3x3", task: "Select all images with waterfalls.", provider: "rucaptcha", allowFallback: false,
    }), expect.anything());
    await fixture.close();
  });

  it("7j-topology-grid-rectangular: solves one exact 3x4 custom grid through bounded coordinates", async () => {
    const cells = Array.from({ length: 12 }, (_, index) => `<button type="button" onclick="window.__selected.push(${index})"><img alt="tile ${index}" src="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='40' height='40'%3E%3Crect width='40' height='40' fill='rgb(${index * 15},80,120)'/%3E%3C/svg%3E"></button>`).join("");
    const fixture = await open(`<form method="post" action="/signup" onsubmit="window.__submitted=true"><div id="custom-captcha"><p>Select all images with waterfalls.</p><div style="display:grid;grid-template-columns:repeat(3,40px)">${cells}</div><button type="button" onclick="document.querySelector('#custom-captcha').remove()">Verify</button></div><button type="submit">Create account</button></form><script>window.__selected=[];window.__submitted=false</script>`, "https://site.test/signup");
    const solve = vi.fn(async () => ({
      provider: "rucaptcha" as const, kind: "image_grid_click" as const,
      solution: { answer: [true, false, false, false, false, false, false, false, false, false, false, true] },
      taskId: "grid-rect",
    }));
    const broker = legacyCaptchaHarness({ recaptchaClickEnabled: true }, {
      discover: discoverCaptchaChallenge, solve, apply: injectCaptchaToken,
    });

    await expect(broker.inspectCurrent(fixture.page)).resolves.toEqual({
      status: "SUPPORTED", reason: "EXACT_CHALLENGE", blocking: true, kind: "image_grid_click",
    });
    await expect(broker.solveCurrent(fixture.page, Date.now() + 30_000, "rucaptcha")).resolves.toMatchObject({
      kind: "image_grid_click", provider: "rucaptcha", applied: true,
    });
    expect(solve).toHaveBeenCalledWith(expect.objectContaining({ kind: "image_grid_click", grid: "3x4", cells: expect.any(Array) }), expect.anything());
    expect(await fixture.page.evaluate(() => ({ selected: (window as any).__selected, submitted: (window as any).__submitted })))
      .toEqual({ selected: [0, 11], submitted: false });
    await fixture.close();
  });

  it("7j-topology-grid-lazy: opens one checkbox-bound grid before solving it", async () => {
    const cells = Array.from({ length: 12 }, (_, index) => `<button type="button" onclick="window.__selected.push(${index})"><img alt="tile ${index}" src="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='40' height='40'%3E%3Crect width='40' height='40' fill='rgb(${index * 15},80,120)'/%3E%3C/svg%3E"></button>`).join("");
    const fixture = await open(`<form method="post" action="/signup" onsubmit="window.__submitted=true"><div id="custom-captcha"><label><input type="checkbox" onclick="document.querySelector('#grid').hidden=false">Human verification</label><div id="grid" hidden><p>Select all images with waterfalls.</p><div style="display:grid;grid-template-columns:repeat(3,40px)">${cells}</div><button type="button" onclick="document.querySelector('#custom-captcha').remove()">Verify</button></div></div><button type="submit">Create account</button></form><script>window.__selected=[];window.__submitted=false</script>`, "https://site.test/signup");
    const solve = vi.fn(async () => ({
      provider: "rucaptcha" as const, kind: "image_grid_click" as const,
      solution: { answer: [true, false, false, false, false, false, false, false, false, false, false, true] },
      taskId: "grid-lazy",
    }));
    const broker = legacyCaptchaHarness({ recaptchaClickEnabled: true }, {
      discover: discoverCaptchaChallenge, solve, apply: injectCaptchaToken,
    });

    await expect(broker.inspectCurrent(fixture.page)).resolves.toEqual({
      status: "SUPPORTED", reason: "EXACT_CHALLENGE", blocking: true, kind: "image_grid_click",
    });
    await expect(broker.solveCurrent(fixture.page, Date.now() + 30_000, "rucaptcha")).resolves.toMatchObject({
      kind: "image_grid_click", provider: "rucaptcha", applied: true,
    });
    expect(solve).toHaveBeenCalledWith(expect.objectContaining({ kind: "image_grid_click", grid: "3x4" }), expect.anything());
    expect(await fixture.page.evaluate(() => ({ selected: (window as any).__selected, submitted: (window as any).__submitted })))
      .toEqual({ selected: [0, 11], submitted: false });
    await fixture.close();
  });

  it("7j-topology-grid-opaque: binds one non-semantic CAPTCHA control before revealing its grid", async () => {
    const cells = Array.from({ length: 12 }, (_, index) => `<button type="button" onclick="window.__selected.push(${index})"><img alt="tile ${index}" src="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='40' height='40'%3E%3Crect width='40' height='40' fill='rgb(${index * 15},80,120)'/%3E%3C/svg%3E"></button>`).join("");
    const fixture = await open(`<form method="post" action="/signup" onsubmit="window.__submitted=true"><div id="custom-captcha" style="width:32px;height:32px"></div><button type="submit">Create account</button></form><template id="grid-template"><div id="grid"><p>Select all images with waterfalls.</p><div style="display:grid;grid-template-columns:repeat(3,40px)">${cells}</div><button type="button" onclick="document.querySelector('#custom-captcha').remove()">Verify</button></div></template><script>window.__selected=[];window.__submitted=false;window.__SavedRaf=requestAnimationFrame;window.__SavedMicrotask=queueMicrotask;document.querySelector('#custom-captcha').addEventListener('click',function(event){if(event.target!==this||this.querySelector('#grid'))return;this.insertAdjacentHTML('beforeend',document.querySelector('#grid-template').innerHTML)})</script>`, "https://site.test/signup");
    const solve = vi.fn(async () => ({
      provider: "rucaptcha" as const, kind: "image_grid_click" as const,
      solution: { answer: [true, false, false, false, false, false, false, false, false, false, false, true] },
      taskId: "grid-opaque",
    }));
    const broker = legacyCaptchaHarness({ recaptchaClickEnabled: true }, {
      discover: discoverCaptchaChallenge, solve, apply: injectCaptchaToken,
    });

    const exerciseSavedSchedulers = () => fixture.page.evaluate(() => Promise.all([
      new Promise<string>((resolve) => (window as any).__SavedRaf(() => resolve("raf"))),
      new Promise<string>((resolve) => (window as any).__SavedMicrotask(() => resolve("microtask"))),
    ]));

    await expect(exerciseSavedSchedulers()).resolves.toEqual(["raf", "microtask"]);
    const inspection = await broker.inspectCurrent(fixture.page);
    expect(inspection).toMatchObject({
      status: "SUPPORTED", reason: "EXACT_CHALLENGE", blocking: true, kind: "image_grid_click",
      bindingHash: expect.stringMatching(/^sha256:[a-f0-9]{64}$/u),
    });
    await expect(broker.solveCurrent(fixture.page, Date.now() + 30_000, "rucaptcha", undefined, inspection.bindingHash)).resolves.toMatchObject({
      kind: "image_grid_click", provider: "rucaptcha", applied: true,
    });
    expect(solve).toHaveBeenCalledWith(expect.objectContaining({ kind: "image_grid_click", grid: "3x4" }), expect.anything());
    expect(await fixture.page.evaluate(() => ({ selected: (window as any).__selected, submitted: (window as any).__submitted })))
      .toEqual({ selected: [0, 11], submitted: false });
    await expect(exerciseSavedSchedulers()).resolves.toEqual(["raf", "microtask"]);
    await fixture.close();
  }, 15_000);

  it("7j-topology-grid-hydration: permits only one authorized same-origin CAPTCHA loader before solver dispatch", async () => {
    const cells = Array.from({ length: 12 }, (_, index) => `<button type="button" onclick="window.__selected.push(${index})"><img alt="tile ${index}" src="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='40' height='40'%3E%3Crect width='40' height='40' fill='rgb(${index * 15},80,120)'/%3E%3C/svg%3E"></button>`).join("");
    const html = `<form method="post" action="/signup" onsubmit="window.__submitted=true"><label>Username<input name="username"></label><div id="custom-captcha" style="width:32px;height:32px"></div><button type="submit">Create account</button></form><template id="grid-template"><div id="grid"><p>Select all images with waterfalls.</p><div style="display:grid;grid-template-columns:repeat(3,40px)">${cells}</div><button type="button" onclick="document.querySelector('#custom-captcha').remove()">Verify</button></div></template><script>window.__selected=[];window.__submitted=false;window.__delayedHydration=false;window.__hydrationDelayMs=0;window.__useHydrationInterval=false;window.__syncHydration=true;window.__fillBeforeHydration=false;window.__fillAfterHydration=false;document.querySelector('#custom-captcha').addEventListener('click',function(event){if(event.target!==this)return;const marker=this;if(window.__fillBeforeHydration)document.querySelector('[name=username]').value='unexpected';const hydrate=()=>{const xhr=new XMLHttpRequest();xhr.open('POST','/captcha/hydrate',!window.__syncHydration);xhr.setRequestHeader('content-type','application/x-www-form-urlencoded;charset=UTF-8');xhr.addEventListener('load',function(){if(xhr.status===200)marker.insertAdjacentHTML('beforeend',document.querySelector('#grid-template').innerHTML)});xhr.send('site=blog-fixture-a.example&pageurl=%2Fsignup&challenge=one');if(window.__fillAfterHydration)document.querySelector('[name=username]').value='unexpected'};if(window.__delayedHydration)(window.__useHydrationInterval?setInterval:setTimeout)(hydrate,window.__hydrationDelayMs);else hydrate()})</script>`;
    let postCount = 0;
    const server = createServer((request, response) => {
      if (request.method === "POST" && request.url === "/captcha/hydrate") {
        postCount += 1;
        response.writeHead(200, { "content-type": "text/plain" });
        response.end("ok");
        return;
      }
      response.writeHead(200, { "content-type": "text/html" });
      response.end(html);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("fixture server missing address");
    const origin = `http://127.0.0.1:${address.port}`;
    const context = await browser.newContext();
    const page = await context.newPage();
    const settle = vi.fn(async () => undefined);
    const authorize = vi.fn(async () => ({ hydrationRef: "hydration-1", dispatch: "CREATED" as const }));
    const solve = vi.fn(async () => ({
      provider: "rucaptcha" as const, kind: "image_grid_click" as const,
      solution: { answer: [true, false, false, false, false, false, false, false, false, false, false, true] },
      taskId: "grid-hydration",
    }));
    try {
      await trackFulfillmentCaptchaResources(page);
      await page.goto(`${origin}/signup`);
      const callbackToken = "captcha-hydration-test-key";
      const broker = legacyCaptchaHarness({ recaptchaClickEnabled: true, callbackToken }, {
        discover: discoverCaptchaChallenge, solve, apply: injectCaptchaToken,
      });
      const inspection = await broker.inspectCurrent(page);
      expect(inspection).toMatchObject({ kind: "image_grid_click", bindingHash: expect.stringMatching(/^sha256:[a-f0-9]{64}$/u) });
      const probe = await broker.solveCurrent(page, Date.now() + 30_000, "rucaptcha", undefined, inspection.bindingHash).catch((error: unknown) => error);
      expect(probe).toMatchObject({
        code: "CONTRACT_INVALID", dispatchState: "NOT_DISPATCHED", reason: "CUSTOM_GRID_HYDRATION_AUTHORITY",
        diagnosticSuffix: expect.stringMatching(/^hr_post_same_xhr_small_[a-f0-9]{64}_proof_[a-f0-9]{64}$/u),
      });
      expect(postCount).toBe(0);
      expect(solve).not.toHaveBeenCalled();
      expect(await page.evaluate(() => (window as any).__submitted)).toBe(false);
      expect(page.url()).toBe(`${origin}/signup`);
      expect(await page.evaluate(() => ({ schedulerPublished: Object.prototype.hasOwnProperty.call(window, "__veriflowCaptchaSchedulerGate"), revealGuardPresent: Boolean((window as any).__veriflowCaptchaRevealGuard), formGuardPresent: Boolean((window as any).__veriflowCaptchaGuard) }))
      ).toEqual({ schedulerPublished: false, revealGuardPresent: false, formGuardPresent: false });

      // The failed probe must retain the exact DOM control so a same-context
      // authority bind can continue without replacing the element by hash.
      const samePageAuthorize = vi.fn(async () => ({ hydrationRef: "hydration-same-page", dispatch: "CREATED" as const }));
      const samePageAuthority = hydrationAuthority(
        "binding-same-page",
        samePageAuthorize,
        vi.fn(async () => undefined),
      );
      await expect(broker.solveCurrent(
        page,
        Date.now() + 30_000,
        "rucaptcha",
        undefined,
        inspection.bindingHash,
        samePageAuthority,
      )).resolves.toMatchObject({ kind: "image_grid_click", provider: "rucaptcha", applied: true });
      expect(samePageAuthority.bind).toHaveBeenCalledOnce();
      expect(samePageAuthorize).toHaveBeenCalledWith({
        bindingRef: "binding-same-page",
        triggerBindingHash: inspection.bindingHash,
        requestFingerprint: expect.stringMatching(/^hr_post_same_xhr_small_[a-f0-9]{64}_proof_[a-f0-9]{64}$/u),
        requestDigest: expect.stringMatching(/^sha256:[a-f0-9]{64}$/u),
      }, expect.any(Number));
      expect(postCount).toBe(1);
      expect(solve).toHaveBeenCalledOnce();

      const authorizedPage = await context.newPage();
      await trackFulfillmentCaptchaResources(authorizedPage);
      await authorizedPage.goto(`${origin}/signup`);
      await authorizedPage.evaluate(() => { (window as any).__delayedHydration = true; });
      const authorizedInspection = await broker.inspectCurrent(authorizedPage);
      expect(authorizedInspection.bindingHash).toBe(inspection.bindingHash);
      const authority = hydrationAuthority("binding-1", authorize, settle);

      const result = await broker.solveCurrent(
        authorizedPage,
        Date.now() + 30_000,
        "rucaptcha",
        undefined,
        authorizedInspection.bindingHash,
        authority,
      );
      expect(result).toMatchObject({ kind: "image_grid_click", provider: "rucaptcha", applied: true });
      expect(postCount).toBe(2);
      expect(authority.bind).toHaveBeenCalledWith({
        triggerBindingHash: authorizedInspection.bindingHash,
        requestFingerprint: expect.stringMatching(/^hr_post_same_xhr_small_[a-f0-9]{64}_proof_[a-f0-9]{64}$/u),
        diagnosticSuffix: expect.stringMatching(/^hr_post_same_xhr_small_[a-f0-9]{64}_proof_[a-f0-9]{64}$/u),
        diagnosticProjection: expect.objectContaining({ rejection: "AUTHORITY_MISSING" }),
      }, expect.any(Number));
      expect(authorize).toHaveBeenCalledWith({
        bindingRef: "binding-1",
        triggerBindingHash: authorizedInspection.bindingHash,
        requestFingerprint: expect.stringMatching(/^hr_post_same_xhr_small_[a-f0-9]{64}_proof_[a-f0-9]{64}$/u),
        requestDigest: expect.stringMatching(/^sha256:[a-f0-9]{64}$/u),
      }, expect.any(Number));
      expect(authority.bind.mock.invocationCallOrder[0]).toBeLessThan(authorize.mock.invocationCallOrder[0]!);
      expect(settle).toHaveBeenCalledWith({ hydrationRef: "hydration-1", outcome: "GRID_PROVEN" }, expect.any(Number));
      expect(solve).toHaveBeenCalledTimes(2);
      expect(await authorizedPage.evaluate(() => (window as any).__submitted)).toBe(false);
      expect(authorizedPage.url()).toBe(`${origin}/signup`);

      const mutatingPage = await context.newPage();
      await trackFulfillmentCaptchaResources(mutatingPage);
      await mutatingPage.goto(`${origin}/signup`);
      await mutatingPage.evaluate(() => { (window as any).__fillBeforeHydration = true; });
      const mutatingInspection = await broker.inspectCurrent(mutatingPage);
      const mutatingAuthorize = vi.fn(async () => ({ hydrationRef: "hydration-mutating", dispatch: "CREATED" as const }));
      let mutatingSettleAttempts = 0;
      const mutatingSettle = vi.fn(async () => {
        mutatingSettleAttempts += 1;
        if (mutatingSettleAttempts === 1) throw new Error("transient settlement failure");
      });
      const mutatingSolve = vi.fn();
      const mutatingBroker = legacyCaptchaHarness({ recaptchaClickEnabled: true, callbackToken }, {
        discover: discoverCaptchaChallenge, solve: mutatingSolve, apply: injectCaptchaToken,
      });
      const mutatingAuthority = hydrationAuthority("binding-mutating", mutatingAuthorize, mutatingSettle);
      await expect(mutatingBroker.solveCurrent(
        mutatingPage,
        Date.now() + 30_000,
        "rucaptcha",
        undefined,
        mutatingInspection.bindingHash,
        mutatingAuthority,
      )).rejects.toMatchObject({
        code: "CONTRACT_INVALID", dispatchState: "NOT_DISPATCHED", reason: "CUSTOM_GRID_HYDRATION_FORM_FILLED",
      });
      expect(mutatingAuthority.bind).toHaveBeenCalledOnce();
      expect(mutatingAuthorize).toHaveBeenCalledOnce();
      expect(mutatingSettle).toHaveBeenCalledTimes(2);
      expect(mutatingSettle).toHaveBeenNthCalledWith(2, { hydrationRef: "hydration-mutating", outcome: "RESPONSE_REJECTED" }, expect.any(Number));
      expect(mutatingSolve).not.toHaveBeenCalled();
      expect(postCount).toBe(3);

      const asyncMutatingPage = await context.newPage();
      await trackFulfillmentCaptchaResources(asyncMutatingPage);
      await asyncMutatingPage.goto(`${origin}/signup`);
      await asyncMutatingPage.evaluate(() => {
        (window as any).__syncHydration = false;
        (window as any).__fillAfterHydration = true;
      });
      const asyncMutatingInspection = await broker.inspectCurrent(asyncMutatingPage);
      const asyncMutatingAuthorize = vi.fn(async () => ({ hydrationRef: "hydration-async-mutating", dispatch: "CREATED" as const }));
      const asyncMutatingSettle = vi.fn(async () => undefined);
      const asyncMutatingSolve = vi.fn();
      const asyncMutatingBroker = legacyCaptchaHarness({ recaptchaClickEnabled: true, callbackToken }, {
        discover: discoverCaptchaChallenge, solve: asyncMutatingSolve, apply: injectCaptchaToken,
      });
      const asyncMutatingAuthority = hydrationAuthority("binding-async-mutating", asyncMutatingAuthorize, asyncMutatingSettle);
      await expect(asyncMutatingBroker.solveCurrent(
        asyncMutatingPage,
        Date.now() + 30_000,
        "rucaptcha",
        undefined,
        asyncMutatingInspection.bindingHash,
        asyncMutatingAuthority,
      )).rejects.toMatchObject({
        code: "CONTRACT_INVALID", dispatchState: "NOT_DISPATCHED", reason: "CUSTOM_GRID_HYDRATION_FORM_FILLED",
      });
      expect(asyncMutatingAuthority.bind).toHaveBeenCalledOnce();
      expect(asyncMutatingAuthorize).toHaveBeenCalledOnce();
      expect(asyncMutatingSettle).toHaveBeenCalledWith({ hydrationRef: "hydration-async-mutating", outcome: "RESPONSE_REJECTED" }, expect.any(Number));
      expect(asyncMutatingSolve).not.toHaveBeenCalled();
      expect(postCount).toBe(4);

      const slowPage = await context.newPage();
      await trackFulfillmentCaptchaResources(slowPage);
      await slowPage.goto(`${origin}/signup`);
      const slowInspection = await broker.inspectCurrent(slowPage);
      // Resolves the moment the broker calls authorize, i.e. when the hydration
      // authorization is in flight. The scenario below needs the page to close
      // in exactly that state.
      let markAuthorizeInFlight!: () => void;
      const authorizeInFlight = new Promise<void>((resolve) => { markAuthorizeInFlight = resolve; });
      const slowAuthorize = vi.fn(async () => {
        markAuthorizeInFlight();
        await new Promise<void>((resolve) => setTimeout(resolve, 1_200));
        return { hydrationRef: "hydration-after-timeout", dispatch: "CREATED" as const };
      });
      const slowSettle = vi.fn(async () => undefined);
      const slowSolve = vi.fn();
      const slowBroker = legacyCaptchaHarness({ recaptchaClickEnabled: true, callbackToken }, {
        discover: discoverCaptchaChallenge, solve: slowSolve, apply: injectCaptchaToken,
      });
      const slowAuthority = hydrationAuthority("binding-slow", slowAuthorize, slowSettle);
      const postCountBeforeSlowClose = postCount;
      const slowAttempt = slowBroker.solveCurrent(
        slowPage,
        Date.now() + 30_000,
        "rucaptcha",
        undefined,
        slowInspection.bindingHash,
        slowAuthority,
      ).catch((error: unknown) => error);
      // Close the page while the authorization is pending. This used to be a
      // fixed 200 ms sleep, which raced the broker: on an idle machine the
      // broker reaches authorize ~110 ms after solveCurrent starts, so under
      // full-suite load the page closed BEFORE authorize was ever called, no
      // hydrationRef existed, and the DISPATCH_AMBIGUOUS settlement asserted
      // below could never happen (observed as "Number of calls: 0"). Waiting
      // for the in-flight state itself removes the race without changing what
      // the scenario proves; the 1.2 s authorize latency still outlives the page.
      // Bounded: if the broker finishes without ever reaching authorize (the
      // regression this scenario guards), the race resolves on `slowAttempt`
      // and the next line fails with a readable "expected to be called once"
      // instead of hanging until the test-level timeout and skipping teardown.
      await Promise.race([authorizeInFlight, slowAttempt]);
      expect(slowAuthorize).toHaveBeenCalledOnce();
      await slowPage.close();
      expect(await slowAttempt).toMatchObject({ dispatchState: "NOT_DISPATCHED" });
      await vi.waitFor(() => expect(slowSettle).toHaveBeenCalledWith({
        hydrationRef: "hydration-after-timeout", outcome: "DISPATCH_AMBIGUOUS",
      }, expect.any(Number)), { timeout: 2_000 });
      expect(slowSolve).not.toHaveBeenCalled();
      // Closing a page can race with the one already-authorized same-origin
      // request. Either cancellation or one dispatch is valid; the durable
      // ambiguous settlement prevents a replay in both cases.
      expect(postCount).toBeGreaterThanOrEqual(postCountBeforeSlowClose);
      expect(postCount).toBeLessThanOrEqual(postCountBeforeSlowClose + 1);
      const postCountAfterSlowClose = postCount;

      const lateScheduledAttempt = async (useInterval: boolean) => {
        const latePage = await context.newPage();
        await trackFulfillmentCaptchaResources(latePage);
        await latePage.goto(`${origin}/signup`);
        await latePage.evaluate((interval) => {
          (window as any).__delayedHydration = true;
          (window as any).__hydrationDelayMs = 8_500;
          (window as any).__useHydrationInterval = interval;
        }, useInterval);
        const lateInspection = await broker.inspectCurrent(latePage);
        const lateAuthorize = vi.fn(async () => ({ hydrationRef: `hydration-late-${useInterval}`, dispatch: "CREATED" as const }));
        const lateSolve = vi.fn();
        const lateBroker = legacyCaptchaHarness({ recaptchaClickEnabled: true, callbackToken }, {
          discover: discoverCaptchaChallenge, solve: lateSolve, apply: injectCaptchaToken,
        });
        const lateAuthority = hydrationAuthority(
          `binding-late-${useInterval}`,
          lateAuthorize,
          vi.fn(async () => undefined),
        );
        const error = await lateBroker.solveCurrent(
          latePage,
          Date.now() + 30_000,
          "rucaptcha",
          undefined,
          lateInspection.bindingHash,
          lateAuthority,
          undefined,
          { kind: "fresh-registration", emptyContextProven: true },
        ).catch((caught: unknown) => caught);
        return { error, lateAuthority, lateAuthorize, lateSolve };
      };
      const lateScheduled = await Promise.all([lateScheduledAttempt(false), lateScheduledAttempt(true)]);
      for (const late of lateScheduled) {
        expect(late.error).toMatchObject({
          dispatchState: "NOT_DISPATCHED", reason: "CUSTOM_GRID_FORBIDDEN_DEFERRED_JAVASCRIPT",
        });
        expect(late.lateAuthority.bind).not.toHaveBeenCalled();
        expect(late.lateAuthorize).not.toHaveBeenCalled();
        expect(late.lateSolve).not.toHaveBeenCalled();
      }
      await new Promise<void>((resolve) => setTimeout(resolve, 1_000));
      expect(postCount).toBe(postCountAfterSlowClose);

      const filledPage = await context.newPage();
      await trackFulfillmentCaptchaResources(filledPage);
      await filledPage.goto(`${origin}/signup`);
      await filledPage.getByLabel("Username").fill("worker-secret");
      const filledInspection = await broker.inspectCurrent(filledPage);
      const filledBindingHash = filledInspection.bindingHash!;
      const filledAuthorize = vi.fn(async () => ({ hydrationRef: "hydration-unsafe", dispatch: "CREATED" as const }));
      const filledSolve = vi.fn();
      const filledBroker = legacyCaptchaHarness({ recaptchaClickEnabled: true, callbackToken }, {
        discover: discoverCaptchaChallenge, solve: filledSolve, apply: injectCaptchaToken,
      });
      const filledAuthority = hydrationAuthority(
        "binding-unsafe",
        filledAuthorize,
        vi.fn(async () => undefined),
      );
      await expect(filledBroker.solveCurrent(
        filledPage,
        Date.now() + 30_000,
        "rucaptcha",
        undefined,
        filledBindingHash,
        filledAuthority,
      )).rejects.toMatchObject({
        code: "CONTRACT_INVALID", dispatchState: "NOT_DISPATCHED", reason: "CUSTOM_GRID_HYDRATION_FORM_FILLED",
        diagnosticProjection: expect.objectContaining({ rejection: "FORM_NOT_EMPTY" }),
      });
      expect(filledAuthority.bind).not.toHaveBeenCalled();
      expect(filledAuthorize).not.toHaveBeenCalled();
      expect(filledSolve).not.toHaveBeenCalled();
      expect(postCount).toBe(postCountAfterSlowClose);
    } finally {
      await context.close();
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  }, 20_000);

  it("7j-topology-grid-hydration-deferred: renders the exact grid through a bounded authorized callback chain", async () => {
    const cells = Array.from({ length: 9 }, (_, index) => `<button type="button" onclick="window.__selected.push(${index})"><img alt="tile ${index}" src="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='40' height='40'%3E%3Crect width='40' height='40' fill='navy'/%3E%3C/svg%3E"></button>`).join("");
    const html = `<form method="post" action="/signup" onsubmit="window.__submitted=true"><div id="custom-captcha" style="width:32px;height:32px"></div><button type="submit">Create account</button></form><button id="unrelated" type="button">Other</button><template id="grid-template"><div id="grid"><p>Select all images with waterfalls.</p><div style="display:grid;grid-template-columns:repeat(3,40px)">${cells}</div><button type="button" onclick="document.querySelector('#custom-captcha').remove()">Verify</button></div></template><script>window.__selected=[];window.__submitted=false;window.__directDeferredRender=false;window.__renderScheduled=false;document.querySelector('#custom-captcha').addEventListener('click',function(event){if(event.target!==this)return;const marker=this;const xhr=new XMLHttpRequest();xhr.open('POST','/captcha/hydrate',true);xhr.setRequestHeader('content-type','application/x-www-form-urlencoded');xhr.addEventListener('load',()=>{if(xhr.status!==200)return;window.__renderScheduled=true;const render=()=>marker.insertAdjacentHTML('beforeend',document.querySelector('#grid-template').innerHTML);if(window.__directDeferredRender)setTimeout(render,100);else setTimeout(()=>requestAnimationFrame(()=>queueMicrotask(render)),25)});xhr.send('challenge=one')})</script>`;
    let postCount = 0;
    const server = createServer((request, response) => {
      if (request.method === "POST" && request.url === "/captcha/hydrate") {
        postCount += 1;
        response.writeHead(200, { "content-type": "text/plain" });
        response.end("ok");
        return;
      }
      response.writeHead(200, { "content-type": "text/html" });
      response.end(html);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("fixture server missing address");
    const context = await browser.newContext();
    const solve = vi.fn(async () => ({
      provider: "rucaptcha" as const,
      kind: "image_grid_click" as const,
      solution: { answer: [true, false, false, false, false, false, false, false, true] },
      taskId: "grid-hydration-deferred",
    }));
    const broker = legacyCaptchaHarness({ recaptchaClickEnabled: true, callbackToken: "deferred-hydration-proof" }, {
      discover: discoverCaptchaChallenge, solve, apply: injectCaptchaToken,
    });
    try {
      const probePage = await context.newPage();
      await trackFulfillmentCaptchaResources(probePage);
      await probePage.goto(`http://127.0.0.1:${address.port}/signup`);
      const probeInspection = await broker.inspectCurrent(probePage);
      const probe = await broker.solveCurrent(probePage, Date.now() + 30_000, "rucaptcha", undefined, probeInspection.bindingHash).catch((error: unknown) => error);
      expect(probe).toMatchObject({ reason: "CUSTOM_GRID_HYDRATION_AUTHORITY", dispatchState: "NOT_DISPATCHED" });
      expect(postCount).toBe(0);

      const strictPage = await context.newPage();
      await trackFulfillmentCaptchaResources(strictPage);
      await strictPage.goto(`http://127.0.0.1:${address.port}/signup`);
      const strictInspection = await broker.inspectCurrent(strictPage);
      const strictAuthorize = vi.fn(async () => ({ hydrationRef: "hydration-deferred-strict", dispatch: "CREATED" as const }));
      const strictAuthority = hydrationAuthority(
        "binding-deferred-strict",
        strictAuthorize,
        vi.fn(async () => undefined),
      );
      await expect(broker.solveCurrent(
        strictPage,
        Date.now() + 30_000,
        "rucaptcha",
        undefined,
        strictInspection.bindingHash,
        strictAuthority,
      )).rejects.toMatchObject({ reason: "CUSTOM_GRID_FORBIDDEN_DEFERRED_JAVASCRIPT", dispatchState: "NOT_DISPATCHED" });
      expect(strictAuthority.bind).toHaveBeenCalledOnce();
      expect(strictAuthorize).toHaveBeenCalledOnce();
      expect(postCount).toBe(1);
      expect(solve).not.toHaveBeenCalled();

      const invalidatedPage = await context.newPage();
      await trackFulfillmentCaptchaResources(invalidatedPage);
      await invalidatedPage.goto(`http://127.0.0.1:${address.port}/signup`);
      await invalidatedPage.evaluate(() => { (window as any).__directDeferredRender = true; });
      const invalidatedInspection = await broker.inspectCurrent(invalidatedPage);
      const invalidatedAuthorize = vi.fn(async () => ({ hydrationRef: "hydration-deferred-invalidated", dispatch: "CREATED" as const }));
      const invalidatedAuthority = hydrationAuthority(
        "binding-deferred-invalidated",
        invalidatedAuthorize,
        vi.fn(async () => undefined),
      );
      const invalidatedAttempt = broker.solveCurrent(
        invalidatedPage,
        Date.now() + 30_000,
        "rucaptcha",
        undefined,
        invalidatedInspection.bindingHash,
        invalidatedAuthority,
        undefined,
        { kind: "fresh-registration", emptyContextProven: true },
      ).catch((error: unknown) => error);
      await expect.poll(
        () => invalidatedPage.evaluate(() => (window as any).__renderScheduled === true),
        { interval: 25, timeout: 5_000 },
      ).toBe(true);
      await invalidatedPage.evaluate(() => (document.querySelector("#unrelated") as HTMLElement).click());
      expect(await invalidatedAttempt).toMatchObject({ reason: "CUSTOM_GRID_FORBIDDEN_DEFERRED_JAVASCRIPT", dispatchState: "NOT_DISPATCHED" });
      expect(invalidatedAuthority.bind).toHaveBeenCalledOnce();
      expect(invalidatedAuthorize).toHaveBeenCalledOnce();
      expect(await invalidatedPage.locator("#grid").count()).toBe(0);
      expect(postCount).toBe(2);
      expect(solve).not.toHaveBeenCalled();

      const authorizedPage = await context.newPage();
      await trackFulfillmentCaptchaResources(authorizedPage);
      await authorizedPage.goto(`http://127.0.0.1:${address.port}/signup`);
      const authorizedInspection = await broker.inspectCurrent(authorizedPage);
      const authorize = vi.fn(async () => ({ hydrationRef: "hydration-deferred", dispatch: "CREATED" as const }));
      const settle = vi.fn(async () => undefined);
      const policy = { kind: "fresh-registration" as const, emptyContextProven: true as const };
      const authority = hydrationAuthority("binding-deferred", authorize, settle);

      await expect(broker.solveCurrent(
        authorizedPage,
        Date.now() + 30_000,
        "rucaptcha",
        undefined,
        authorizedInspection.bindingHash,
        authority,
        undefined,
        policy,
      )).resolves.toMatchObject({ kind: "image_grid_click", provider: "rucaptcha", applied: true });
      expect(authority.bind).toHaveBeenCalledOnce();
      expect(authorize).toHaveBeenCalledOnce();
      expect(settle).toHaveBeenCalledWith({ hydrationRef: "hydration-deferred", outcome: "GRID_PROVEN" }, expect.any(Number));
      expect(postCount).toBe(3);
      expect(solve).toHaveBeenCalledOnce();
      expect(await authorizedPage.evaluate(() => ({ selected: (window as any).__selected, submitted: (window as any).__submitted })))
        .toEqual({ selected: [0, 8], submitted: false });
    } finally {
      await context.close();
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  }, 15_000);

  it("7j-topology-grid-hydration-fetch-boundary: scans once more after the permitted fetch completes", async () => {
    const cells = Array.from({ length: 9 }, (_, index) => `<button type="button" onclick="window.__selected.push(${index})"><img alt="tile ${index}" src="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='40' height='40'%3E%3Crect width='40' height='40' fill='navy'/%3E%3C/svg%3E"></button>`).join("");
    const html = `<form method="post" action="/signup"><div id="custom-captcha" style="width:32px;height:32px"></div><button type="submit">Create account</button></form><template id="grid-template"><div id="grid"><p>Select all images with waterfalls.</p><div style="display:grid;grid-template-columns:repeat(3,40px)">${cells}</div><button type="button" onclick="document.querySelector('#custom-captcha').remove()">Verify</button></div></template><script>window.__selected=[];document.querySelector('#custom-captcha').addEventListener('click',function(event){if(event.target!==this)return;const marker=this;const xhr=new XMLHttpRequest();xhr.open('POST','/captcha/hydrate',true);xhr.setRequestHeader('content-type','application/x-www-form-urlencoded');xhr.addEventListener('load',()=>{if(xhr.status===200)setTimeout(()=>marker.insertAdjacentHTML('beforeend',document.querySelector('#grid-template').innerHTML),1100)});xhr.send('challenge=one')})</script>`;
    let postCount = 0;
    const server = createServer((request, response) => {
      if (request.method === "POST" && request.url === "/captcha/hydrate") {
        postCount += 1;
        setTimeout(() => {
          response.writeHead(200, { "content-type": "text/plain" });
          response.end("ok");
        }, 7_000);
        return;
      }
      response.writeHead(200, { "content-type": "text/html" });
      response.end(html);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("fixture server missing address");
    const context = await browser.newContext();
    const solve = vi.fn(async () => ({
      provider: "rucaptcha" as const,
      kind: "image_grid_click" as const,
      solution: { answer: [true, false, false, false, false, false, false, false, true] },
      taskId: "grid-hydration-fetch-boundary",
    }));
    const broker = legacyCaptchaHarness({ recaptchaClickEnabled: true, callbackToken: "hydration-fetch-boundary-proof" }, {
      discover: discoverCaptchaChallenge, solve, apply: injectCaptchaToken,
    });
    try {
      const probePage = await context.newPage();
      await trackFulfillmentCaptchaResources(probePage);
      await probePage.goto(`http://127.0.0.1:${address.port}/signup`);
      const probeInspection = await broker.inspectCurrent(probePage);
      const probe = await broker.solveCurrent(probePage, Date.now() + 30_000, "rucaptcha", undefined, probeInspection.bindingHash).catch((error: unknown) => error);
      expect(probe).toMatchObject({ reason: "CUSTOM_GRID_HYDRATION_AUTHORITY", dispatchState: "NOT_DISPATCHED" });

      const page = await context.newPage();
      await trackFulfillmentCaptchaResources(page);
      await page.goto(`http://127.0.0.1:${address.port}/signup`);
      const inspection = await broker.inspectCurrent(page);
      const authorize = vi.fn(async () => ({ hydrationRef: "hydration-fetch-boundary", dispatch: "CREATED" as const }));
      const settle = vi.fn(async () => undefined);
      const authority = hydrationAuthority("binding-fetch-boundary", authorize, settle);
      await expect(broker.solveCurrent(
        page,
        Date.now() + 30_000,
        "rucaptcha",
        undefined,
        inspection.bindingHash,
        authority,
        undefined,
        { kind: "fresh-registration", emptyContextProven: true },
      )).resolves.toMatchObject({
        kind: "image_grid_click", provider: "rucaptcha", applied: true,
      });
      expect(authority.bind).toHaveBeenCalledOnce();
      expect(postCount).toBe(1);
      expect(settle).toHaveBeenCalledWith({ hydrationRef: "hydration-fetch-boundary", outcome: "GRID_PROVEN" }, expect.any(Number));
      expect(solve).toHaveBeenCalledOnce();
    } finally {
      await context.close();
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  }, 20_000);

  it("7j-topology-grid-hydration-diagnostic: reports the exact final detector rejection after a safe response", async () => {
    const unrelatedCells = Array.from({ length: 4 }, (_, index) => `<button type="button"><img alt="unrelated ${index}" src="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='40' height='40'%3E%3Crect width='40' height='40' fill='gray'/%3E%3C/svg%3E"></button>`).join("");
    const validCells = Array.from({ length: 9 }, (_, index) => `<button type="button"><img alt="tile ${index}" src="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='40' height='40'%3E%3Crect width='40' height='40' fill='navy'/%3E%3C/svg%3E"></button>`).join("");
    const html = `<form method="post" action="/signup"><div id="custom-captcha" style="width:32px;height:32px"></div><button type="submit">Create account</button></form><form id="unrelated-form"><div id="unrelated-captcha" hidden><div style="display:grid;grid-template-columns:repeat(2,40px)">${unrelatedCells}</div></div></form><div id="unrelated-shadow-host"></div><template id="grid-template"><p>Select all images with waterfalls.</p><img alt="only tile" src="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='40' height='40'%3E%3Crect width='40' height='40' fill='navy'/%3E%3C/svg%3E"></template><template id="valid-grid-template"><p>Select all images with waterfalls.</p><div style="display:grid;grid-template-columns:repeat(3,40px)">${validCells}</div><button type="button">Verify</button></template><script>window.__skipHydration=false;window.__validBoundGrid=false;document.querySelector('#custom-captcha').addEventListener('click',function(event){if(event.target!==this)return;if(window.__skipHydration){this.insertAdjacentHTML('beforeend',document.querySelector('#grid-template').innerHTML);return}const xhr=new XMLHttpRequest();xhr.open('POST','/captcha/hydrate',true);xhr.setRequestHeader('content-type','application/x-www-form-urlencoded');xhr.addEventListener('load',()=>{if(xhr.status!==200)return;const template=window.__validBoundGrid?'#valid-grid-template':'#grid-template';this.insertAdjacentHTML('beforeend',document.querySelector(template).innerHTML);document.querySelector('#unrelated-captcha').hidden=false;document.querySelector('#unrelated-shadow-host').attachShadow({mode:'open'}).innerHTML='<div id="shadow-captcha">unrelated</div>'});xhr.send('challenge=one')})</script>`;
    let postCount = 0;
    const server = createServer((request, response) => {
      if (request.method === "POST" && request.url === "/captcha/hydrate") {
        postCount += 1;
        response.writeHead(200, { "content-type": "text/plain" });
        response.end("ok");
        return;
      }
      response.writeHead(200, { "content-type": "text/html" });
      response.end(html);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("fixture server missing address");
    const context = await browser.newContext();
    const solve = vi.fn();
    const broker = legacyCaptchaHarness({ recaptchaClickEnabled: true, callbackToken: "hydration-diagnostic-proof" }, {
      discover: discoverCaptchaChallenge, solve, apply: injectCaptchaToken,
    });
    try {
      const noDispatchPage = await context.newPage();
      await trackFulfillmentCaptchaResources(noDispatchPage);
      await noDispatchPage.goto(`http://127.0.0.1:${address.port}/signup`);
      await noDispatchPage.evaluate(() => { (window as any).__skipHydration = true; });
      const noDispatchInspection = await broker.inspectCurrent(noDispatchPage);
      await expect(broker.solveCurrent(noDispatchPage, Date.now() + 30_000, "rucaptcha", undefined, noDispatchInspection.bindingHash))
        .rejects.toMatchObject({
          code: "CONTRACT_INVALID", dispatchState: "NOT_DISPATCHED", reason: "CUSTOM_IMAGE_GRID_UNPROVEN",
        });
      expect(postCount).toBe(0);

      const page = await context.newPage();
      await trackFulfillmentCaptchaResources(page);
      await page.goto(`http://127.0.0.1:${address.port}/signup`);
      const inspection = await broker.inspectCurrent(page);
      const probe = await broker.solveCurrent(page, Date.now() + 30_000, "rucaptcha", undefined, inspection.bindingHash).catch((error: unknown) => error);
      expect(probe).toMatchObject({ reason: "CUSTOM_GRID_HYDRATION_AUTHORITY", dispatchState: "NOT_DISPATCHED" });

      const settle = vi.fn(async () => undefined);
      const authorize = vi.fn(async () => ({ hydrationRef: "hydration-diagnostic", dispatch: "CREATED" as const }));
      const authority = hydrationAuthority("binding-diagnostic", authorize, settle);
      await expect(broker.solveCurrent(
        page,
        Date.now() + 30_000,
        "rucaptcha",
        undefined,
        inspection.bindingHash,
        authority,
      )).rejects.toMatchObject({
        code: "CONTRACT_INVALID", dispatchState: "NOT_DISPATCHED", reason: "CUSTOM_GRID_IMAGE_COUNT",
      });
      expect(authority.bind).toHaveBeenCalledOnce();
      expect(authorize).toHaveBeenCalledOnce();
      expect(postCount).toBe(1);
      expect(settle).toHaveBeenCalledWith({ hydrationRef: "hydration-diagnostic", outcome: "NO_GRID" }, expect.any(Number));
      expect(solve).not.toHaveBeenCalled();

      const ambiguousPage = await context.newPage();
      await trackFulfillmentCaptchaResources(ambiguousPage);
      await ambiguousPage.goto(`http://127.0.0.1:${address.port}/signup`);
      await ambiguousPage.evaluate(() => { (window as any).__validBoundGrid = true; });
      const ambiguousInspection = await broker.inspectCurrent(ambiguousPage);
      const ambiguousSettle = vi.fn(async () => undefined);
      const ambiguousAuthorize = vi.fn(async () => ({ hydrationRef: "hydration-diagnostic-ambiguous", dispatch: "CREATED" as const }));
      const ambiguousAuthority = hydrationAuthority(
        "binding-diagnostic-ambiguous",
        ambiguousAuthorize,
        ambiguousSettle,
      );
      await expect(broker.solveCurrent(
        ambiguousPage,
        Date.now() + 30_000,
        "rucaptcha",
        undefined,
        ambiguousInspection.bindingHash,
        ambiguousAuthority,
      )).rejects.toMatchObject({
        code: "CONTRACT_INVALID", dispatchState: "NOT_DISPATCHED", reason: "CUSTOM_IMAGE_GRID_UNPROVEN",
      });
      expect(ambiguousAuthority.bind).toHaveBeenCalledOnce();
      expect(ambiguousAuthorize).toHaveBeenCalledOnce();
      expect(postCount).toBe(2);
      expect(ambiguousSettle).toHaveBeenCalledWith({ hydrationRef: "hydration-diagnostic-ambiguous", outcome: "NO_GRID" }, expect.any(Number));
      expect(solve).not.toHaveBeenCalled();

      const interruptedPage = await context.newPage();
      await trackFulfillmentCaptchaResources(interruptedPage);
      await interruptedPage.goto(`http://127.0.0.1:${address.port}/signup`);
      const interruptedInspection = await broker.inspectCurrent(interruptedPage);
      const interruptedAuthorize = vi.fn(async () => ({ hydrationRef: "hydration-diagnostic-interrupted", dispatch: "CREATED" as const }));
      const interruptedAuthority = hydrationAuthority(
        "binding-diagnostic-interrupted",
        interruptedAuthorize,
        vi.fn(async () => undefined),
      );
      const interruptedAttempt = broker.solveCurrent(
        interruptedPage,
        Date.now() + 30_000,
        "rucaptcha",
        undefined,
        interruptedInspection.bindingHash,
        interruptedAuthority,
      ).catch((error: unknown) => error);
      await expect.poll(() => postCount, { timeout: 5_000 }).toBe(3);
      await expect.poll(() => interruptedPage.locator("#custom-captcha img").count(), { timeout: 5_000 }).toBe(1);
      await new Promise<void>((resolve) => setTimeout(resolve, 250));
      await interruptedPage.close();
      const interruptedError = await interruptedAttempt;
      expect(interruptedError).toBeInstanceOf(FulfillmentCaptchaBrokerError);
      expect(interruptedError).not.toMatchObject({ reason: "CUSTOM_GRID_IMAGE_COUNT" });
      expect(interruptedAuthority.bind).toHaveBeenCalledOnce();
      expect(interruptedAuthorize).toHaveBeenCalledOnce();
      expect(solve).not.toHaveBeenCalled();
    } finally {
      await context.close();
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  }, 45_000);

  it("7j-topology-grid-cookie: replays one HttpOnly fresh-session Cookie only under the scoped policy", async () => {
    const cells = Array.from({ length: 9 }, (_, index) => `<button type="button" onclick="window.__selected.push(${index})"><img alt="tile ${index}" src="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='40' height='40'%3E%3Crect width='40' height='40' fill='rgb(${index * 20},80,120)'/%3E%3C/svg%3E"></button>`).join("");
    const html = `<form method="post" action="/signup" onsubmit="window.__submitted=true"><div id="custom-captcha" style="width:32px;height:32px"></div><button type="submit">Create account</button></form><template id="grid-template"><div id="grid"><p>Select all images with waterfalls.</p><div style="display:grid;grid-template-columns:repeat(3,40px)">${cells}</div><button type="button" onclick="document.querySelector('#custom-captcha').remove()">Verify</button></div></template><script>window.__selected=[];window.__submitted=false;document.querySelector('#custom-captcha').addEventListener('click',function(event){if(event.target!==this)return;const xhr=new XMLHttpRequest();xhr.open('POST','/captcha/hydrate',false);xhr.setRequestHeader('content-type','application/x-www-form-urlencoded');xhr.addEventListener('load',()=>this.insertAdjacentHTML('beforeend',document.querySelector('#grid-template').innerHTML));xhr.send('challenge=one')})</script>`;
    let postCount = 0;
    let cookieObserved = false;
    const server = createServer((request, response) => {
      if (request.method === "POST" && request.url === "/captcha/hydrate") {
        postCount += 1;
        cookieObserved = request.headers.cookie === "captcha_session=fresh-only";
        response.writeHead(cookieObserved ? 200 : 401, { "content-type": "text/plain" });
        response.end(cookieObserved ? "ok" : "missing session");
        return;
      }
      response.writeHead(200, { "content-type": "text/html", "set-cookie": "captcha_session=fresh-only; HttpOnly; SameSite=Lax; Path=/" });
      response.end(html);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("fixture server missing address");
    const context = await browser.newContext();
    const page = await context.newPage();
    const policy = { kind: "fresh-registration" as const, emptyContextProven: true as const };
    const solve = vi.fn(async () => ({
      provider: "rucaptcha" as const, kind: "image_grid_click" as const,
      solution: { answer: [true, false, false, false, false, false, false, false, true] }, taskId: "grid-cookie",
    }));
    try {
      await trackFulfillmentCaptchaResources(page);
      await page.goto(`http://127.0.0.1:${address.port}/signup`);
      const broker = legacyCaptchaHarness({ recaptchaClickEnabled: true, callbackToken: "cookie-policy-proof" }, {
        discover: discoverCaptchaChallenge, solve, apply: injectCaptchaToken,
      });
      const inspection = await broker.inspectCurrent(page);
      const probe = await broker.solveCurrent(page, Date.now() + 30_000, "rucaptcha", undefined, inspection.bindingHash, undefined, undefined, policy).catch((error: unknown) => error);
      expect(probe).toMatchObject({
        reason: "CUSTOM_GRID_HYDRATION_AUTHORITY", dispatchState: "NOT_DISPATCHED",
        diagnosticProjection: { headerClass: "safe", sessionCookie: "fresh-registration", rejection: "AUTHORITY_MISSING" },
      });
      expect(postCount).toBe(0);
      const authorize = vi.fn(async () => ({ hydrationRef: "hydration-cookie", dispatch: "CREATED" as const }));
      const authority = hydrationAuthority(
        "binding-cookie",
        authorize,
        vi.fn(async () => undefined),
      );
      await expect(broker.solveCurrent(
        page,
        Date.now() + 30_000,
        "rucaptcha",
        undefined,
        inspection.bindingHash,
        authority,
        undefined,
        policy,
      )).resolves.toMatchObject({ kind: "image_grid_click", applied: true });
      expect(authority.bind).toHaveBeenCalledWith(expect.objectContaining({
        triggerBindingHash: inspection.bindingHash,
        sessionCookie: "fresh-registration",
      }), expect.any(Number));
      expect(authorize).toHaveBeenCalledWith(expect.objectContaining({
        bindingRef: "binding-cookie",
        triggerBindingHash: inspection.bindingHash,
        requestFingerprint: expect.stringMatching(/^hr_post_same_xhr_small_[a-f0-9]{64}_proof_[a-f0-9]{64}$/u),
        requestDigest: expect.stringMatching(/^sha256:[a-f0-9]{64}$/u),
        sessionCookie: "fresh-registration",
      }), expect.any(Number));
      expect(postCount).toBe(1);
      expect(cookieObserved).toBe(true);
      expect(await page.evaluate(() => (window as any).__submitted)).toBe(false);
    } finally {
      await context.close();
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  }, 15_000);

  it("7j-topology-grid-opaque-listeners: keeps proof while one exact click listener remains", async () => {
    const cells = Array.from({ length: 12 }, (_, index) => `<button type="button" onclick="window.__selected.push(${index})"><img alt="tile ${index}" src="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='40' height='40'%3E%3Crect width='40' height='40' fill='rgb(${index * 15},80,120)'/%3E%3C/svg%3E"></button>`).join("");
    const fixture = await open(`<form method="post" action="/signup"><div id="custom-captcha" style="width:32px;height:32px"></div><button type="submit">Create account</button></form><template id="grid-template"><div id="grid"><p>Select all images with waterfalls.</p><div style="display:grid;grid-template-columns:repeat(3,40px)">${cells}</div><button type="button" onclick="document.querySelector('#custom-captcha').remove()">Verify</button></div></template><script>window.__selected=[];const control=document.querySelector('#custom-captcha');const removed=()=>{};const retained=function(event){if(event.target!==this||this.querySelector('#grid'))return;this.insertAdjacentHTML('beforeend',document.querySelector('#grid-template').innerHTML)};control.addEventListener('click',removed);control.addEventListener('click',retained);control.removeEventListener('click',()=>{});control.removeEventListener('click',removed)</script>`, "https://site.test/signup");
    const solve = vi.fn(async () => ({
      provider: "rucaptcha" as const, kind: "image_grid_click" as const,
      solution: { answer: [true, false, false, false, false, false, false, false, false, false, false, true] },
      taskId: "grid-opaque-listeners",
    }));
    const broker = legacyCaptchaHarness({ recaptchaClickEnabled: true }, {
      discover: discoverCaptchaChallenge, solve, apply: injectCaptchaToken,
    });

    const inspection = await broker.inspectCurrent(fixture.page);
    expect(inspection).toMatchObject({
      status: "SUPPORTED", reason: "EXACT_CHALLENGE", blocking: true, kind: "image_grid_click",
      bindingHash: expect.stringMatching(/^sha256:[a-f0-9]{64}$/u),
    });
    await expect(broker.solveCurrent(fixture.page, Date.now() + 30_000, "rucaptcha", undefined, inspection.bindingHash)).resolves.toMatchObject({
      kind: "image_grid_click", provider: "rucaptcha", applied: true,
    });
    expect(solve).toHaveBeenCalledOnce();
    await fixture.close();
  }, 15_000);

  it("7j-topology-grid-opaque-delegated: binds the sole control when its CAPTCHA marker owns the click listener", async () => {
    const cells = Array.from({ length: 12 }, (_, index) => `<button type="button" onclick="window.__selected.push(${index})"><img alt="tile ${index}" src="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='40' height='40'%3E%3Crect width='40' height='40' fill='rgb(${index * 15},80,120)'/%3E%3C/svg%3E"></button>`).join("");
    const fixture = await open(`<form method="post" action="/signup"><div id="custom-captcha"><div class="opaque-toggle" style="width:32px;height:32px"></div></div><button type="submit">Create account</button></form><template id="grid-template"><div id="grid"><p>Select all images with waterfalls.</p><div style="display:grid;grid-template-columns:repeat(3,40px)">${cells}</div><button type="button" onclick="document.querySelector('#custom-captcha').remove()">Verify</button></div></template><script>window.__selected=[];const marker=document.querySelector('#custom-captcha');marker.addEventListener('click',function(event){if(event.target.matches('.opaque-toggle'))this.insertAdjacentHTML('beforeend',document.querySelector('#grid-template').innerHTML)})</script>`, "https://site.test/signup");
    const solve = vi.fn(async () => ({
      provider: "rucaptcha" as const, kind: "image_grid_click" as const,
      solution: { answer: [true, false, false, false, false, false, false, false, false, false, false, true] },
      taskId: "grid-opaque-delegated",
    }));
    const broker = legacyCaptchaHarness({ recaptchaClickEnabled: true }, {
      discover: discoverCaptchaChallenge, solve, apply: injectCaptchaToken,
    });

    const inspection = await broker.inspectCurrent(fixture.page);
    expect(inspection).toMatchObject({
      status: "SUPPORTED", reason: "EXACT_CHALLENGE", blocking: true, kind: "image_grid_click",
      bindingHash: expect.stringMatching(/^sha256:[a-f0-9]{64}$/u),
    });
    await expect(broker.solveCurrent(fixture.page, Date.now() + 30_000, "rucaptcha", undefined, inspection.bindingHash)).resolves.toMatchObject({
      kind: "image_grid_click", provider: "rucaptcha", applied: true,
    });
    expect(solve).toHaveBeenCalledOnce();
    await fixture.close();
  }, 15_000);

  it("7j-topology-grid-opaque-owner: prefers the sole exact click-listener owner over decorative pointer siblings", async () => {
    const cells = Array.from({ length: 12 }, (_, index) => `<button type="button" onclick="window.__selected.push(${index})"><img alt="tile ${index}" src="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='40' height='40'%3E%3Crect width='40' height='40' fill='rgb(${index * 15},80,120)'/%3E%3C/svg%3E"></button>`).join("");
    const fixture = await open(`<form method="post" action="/signup"><div id="custom-captcha"><div class="decoration" style="cursor:pointer;width:32px;height:32px"></div><div class="opaque-toggle" style="cursor:pointer;width:32px;height:32px"></div></div><button type="submit">Create account</button></form><template id="grid-template"><div id="grid"><p>Select all images with waterfalls.</p><div style="display:grid;grid-template-columns:repeat(3,40px)">${cells}</div><button type="button" onclick="document.querySelector('#custom-captcha').remove()">Verify</button></div></template><script>window.__selected=[];document.querySelector('.opaque-toggle').addEventListener('click',function(event){if(event.target!==this||this.querySelector('#grid'))return;this.insertAdjacentHTML('beforeend',document.querySelector('#grid-template').innerHTML)})</script>`, "https://site.test/signup");
    const solve = vi.fn(async () => ({
      provider: "rucaptcha" as const, kind: "image_grid_click" as const,
      solution: { answer: [true, false, false, false, false, false, false, false, false, false, false, true] },
      taskId: "grid-opaque-owner",
    }));
    const broker = legacyCaptchaHarness({ recaptchaClickEnabled: true }, {
      discover: discoverCaptchaChallenge, solve, apply: injectCaptchaToken,
    });

    const inspection = await broker.inspectCurrent(fixture.page);
    expect(inspection).toMatchObject({
      status: "SUPPORTED", reason: "EXACT_CHALLENGE", blocking: true, kind: "image_grid_click",
      bindingHash: expect.stringMatching(/^sha256:[a-f0-9]{64}$/u),
    });
    await expect(broker.solveCurrent(fixture.page, Date.now() + 30_000, "rucaptcha", undefined, inspection.bindingHash)).resolves.toMatchObject({
      kind: "image_grid_click", provider: "rucaptcha", applied: true,
    });
    expect(solve).toHaveBeenCalledOnce();
    await fixture.close();
  }, 15_000);

  it("7j-topology-grid-opaque-document-delegated: reports missing interaction proof without clicking", async () => {
    const fixture = await open(`<form method="post" action="/signup"><div id="custom-captcha" style="width:32px;height:32px"><div class="opaque-toggle" style="width:32px;height:32px"></div></div><button type="submit">Create account</button></form><script>window.__lastClickTarget='';document.addEventListener('click',(event)=>{window.__lastClickTarget=event.target.id||event.target.className})</script>`, "https://site.test/signup");
    const solve = vi.fn();
    const broker = legacyCaptchaHarness({ recaptchaClickEnabled: true }, {
      discover: discoverCaptchaChallenge, solve, apply: injectCaptchaToken,
    });

    await expect(broker.inspectCurrent(fixture.page)).resolves.toMatchObject({
      status: "CONTRACT_INCOMPLETE", reason: "CUSTOM_GRID_TRIGGER_INTERACTION_UNPROVEN", blocking: true,
    });
    const solveAttempt = broker.solveCurrent(
      fixture.page,
      Date.now() + 30_000,
      "rucaptcha",
      undefined,
      undefined,
      hydrationAuthority("document-delegated", vi.fn(), vi.fn()),
    ).catch(() => undefined);
    await expect.poll(() => fixture.page.evaluate(() => (window as any).__lastClickTarget), { timeout: 2_000 }).not.toBe("");
    expect(await fixture.page.evaluate(() => (window as any).__lastClickTarget)).toBe("custom-captcha");
    expect(solve).not.toHaveBeenCalled();
    await fixture.close();
    await solveAttempt;
  }, 10_000);

  it("7j-topology-grid-opaque-group: treats visual CAPTCHA pieces as one bounded control", async () => {
    const cells = Array.from({ length: 12 }, (_, index) => `<button type="button" onclick="window.__selected.push(${index})"><img alt="tile ${index}" src="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='40' height='40'%3E%3Crect width='40' height='40' fill='rgb(${index * 15},80,120)'/%3E%3C/svg%3E"></button>`).join("");
    const fixture = await open(`<form method="post" action="/signup" onsubmit="window.__submitted=true"><div id="custom-captcha" style="display:flex;width:32px;height:32px"><div class="captcha-piece" style="cursor:pointer;width:16px;height:32px"></div><div class="captcha-piece" style="cursor:pointer;width:16px;height:32px"></div></div><button type="submit">Create account</button></form><template id="grid-template"><div id="grid"><p>Select all images with waterfalls.</p><div style="display:grid;grid-template-columns:repeat(3,40px)">${cells}</div><button type="button" onclick="document.querySelector('#custom-captcha').remove()">Verify</button></div></template><script>window.__selected=[];window.__submitted=false;for(const piece of document.querySelectorAll('.captcha-piece'))piece.addEventListener('click',()=>{if(!document.querySelector('#grid'))document.querySelector('#custom-captcha').insertAdjacentHTML('beforeend',document.querySelector('#grid-template').innerHTML)})</script>`, "https://site.test/signup");
    const solve = vi.fn(async () => ({
      provider: "rucaptcha" as const, kind: "image_grid_click" as const,
      solution: { answer: [true, false, false, false, false, false, false, false, false, false, false, true] },
      taskId: "grid-opaque-group",
    }));
    const broker = legacyCaptchaHarness({ recaptchaClickEnabled: true }, {
      discover: discoverCaptchaChallenge, solve, apply: injectCaptchaToken,
    });

    const inspection = await broker.inspectCurrent(fixture.page);
    expect(inspection).toMatchObject({
      status: "SUPPORTED", reason: "EXACT_CHALLENGE", blocking: true, kind: "image_grid_click",
      bindingHash: expect.stringMatching(/^sha256:[a-f0-9]{64}$/u),
    });
    await expect(broker.solveCurrent(fixture.page, Date.now() + 30_000, "rucaptcha", undefined, inspection.bindingHash)).resolves.toMatchObject({
      kind: "image_grid_click", provider: "rucaptcha", applied: true,
    });
    expect(solve).toHaveBeenCalledOnce();
    expect(await fixture.page.evaluate(() => ({ selected: (window as any).__selected, submitted: (window as any).__submitted })))
      .toEqual({ selected: [0, 11], submitted: false });
    await fixture.close();
  }, 15_000);

  it("7j-topology-grid-opaque-group-shell: sends one proven visual group despite unrelated form controls", async () => {
    const cells = Array.from({ length: 12 }, (_, index) => `<button type="button" onclick="window.__selected.push(${index})"><img alt="tile ${index}" src="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='40' height='40'%3E%3Crect width='40' height='40' fill='rgb(${index * 15},80,120)'/%3E%3C/svg%3E"></button>`).join("");
    const fixture = await open(`<form method="post" action="/signup" onsubmit="window.__submitted=true"><div id="custom-captcha" style="position:relative;display:flex;width:32px;height:32px"><button type="button" aria-label="captcha helper" style="position:absolute;left:40px;top:0">Help</button><div class="captcha-piece" style="cursor:pointer;width:16px;height:32px"></div><div class="captcha-piece" style="cursor:pointer;width:16px;height:32px"></div></div><button type="submit">Create account</button><button type="submit" formaction="/signup/alternate">Alternate</button></form><template id="grid-template"><div id="grid"><p>Select all images with waterfalls.</p><div style="display:grid;grid-template-columns:repeat(3,40px)">${cells}</div><button type="button" onclick="document.querySelector('#custom-captcha').remove()">Verify</button></div></template><script>window.__selected=[];window.__submitted=false;for(const piece of document.querySelectorAll('.captcha-piece'))piece.addEventListener('click',()=>{if(!document.querySelector('#grid')){document.querySelector('[aria-label="captcha helper"]')?.remove();document.querySelector('#custom-captcha').insertAdjacentHTML('beforeend',document.querySelector('#grid-template').innerHTML)}})</script>`, "https://site.test/signup");
    const solve = vi.fn(async () => ({
      provider: "rucaptcha" as const, kind: "image_grid_click" as const,
      solution: { answer: [true, false, false, false, false, false, false, false, false, false, false, true] },
      taskId: "grid-opaque-group-shell",
    }));
    const broker = legacyCaptchaHarness({ recaptchaClickEnabled: true }, {
      discover: discoverCaptchaChallenge, solve, apply: injectCaptchaToken,
    });

    const inspection = await broker.inspectCurrent(fixture.page);
    expect(inspection).toMatchObject({
      status: "SUPPORTED", reason: "EXACT_CHALLENGE", blocking: true, kind: "image_grid_click",
      bindingHash: expect.stringMatching(/^sha256:[a-f0-9]{64}$/u),
    });
    await expect(broker.solveCurrent(fixture.page, Date.now() + 30_000, "rucaptcha", undefined, inspection.bindingHash)).resolves.toMatchObject({
      kind: "image_grid_click", provider: "rucaptcha", applied: true,
    });
    expect(solve).toHaveBeenCalledOnce();
    expect(await fixture.page.evaluate(() => ({ selected: (window as any).__selected, submitted: (window as any).__submitted })))
      .toEqual({ selected: [0, 11], submitted: false });
    await fixture.close();
  }, 15_000);

  it("7j-topology-grid-opaque-group-drift: does not replay a pointer click after the visual group changes", async () => {
    const fixture = await open(`<form method="post" action="/signup"><div id="custom-captcha" style="display:flex;width:32px;height:32px"><div class="captcha-piece" style="cursor:pointer;width:16px;height:32px"></div><div class="captcha-piece" style="cursor:pointer;width:16px;height:32px"></div></div><button type="submit">Create account</button></form><script>window.__clicks=0;window.__captchaHandler=()=>window.__clicks++;for(const piece of document.querySelectorAll('.captcha-piece'))piece.addEventListener('click',window.__captchaHandler)</script>`, "https://site.test/signup");
    const solve = vi.fn();
    const broker = legacyCaptchaHarness({ recaptchaClickEnabled: true }, {
      discover: discoverCaptchaChallenge, solve, apply: injectCaptchaToken,
    });
    const inspection = await broker.inspectCurrent(fixture.page);
    expect(inspection).toMatchObject({ kind: "image_grid_click", bindingHash: expect.stringMatching(/^sha256:[a-f0-9]{64}$/u) });
    await fixture.page.evaluate(() => {
      for (const piece of Array.from(document.querySelectorAll(".captcha-piece"))) {
        piece.removeEventListener("click", (window as any).__captchaHandler);
        piece.addEventListener("click", () => { (window as any).__clicks += 100; });
      }
    });
    const solveAttempt = broker.solveCurrent(
      fixture.page,
      Date.now() + 30_000,
      "rucaptcha",
      undefined,
      inspection.bindingHash,
      hydrationAuthority("visual-group-drift", vi.fn(), vi.fn()),
    ).catch(() => undefined);
    const first = await Promise.race([
      solveAttempt.then(() => "settled" as const),
      fixture.page.waitForFunction(() => (window as any).__clicks > 0, undefined, { timeout: 2_000 })
        .then(() => "clicked" as const)
        .catch(() => "quiet" as const),
    ]);
    expect(first).toBe("settled");
    expect(await fixture.page.evaluate(() => (window as any).__clicks)).toBe(0);
    expect(solve).not.toHaveBeenCalled();
    await fixture.close();
    await solveAttempt;
  }, 10_000);

  it("7j-topology-grid-opaque-effect: blocks an unsafe request before provider dispatch", async () => {
    const fixture = await open(`<form method="post" action="/signup"><div id="custom-captcha"><div style="cursor:pointer;width:32px;height:32px" onclick="fetch('/mutate?query-secret=do-not-store',{method:'POST',credentials:'include',headers:{'x-secret':'do-not-store'},body:'body-secret=do-not-store'})"></div></div><button type="submit">Create account</button></form>`, "https://site.test/signup");
    let mutationDelivered = false;
    await fixture.page.route("https://site.test/mutate", async (route) => {
      mutationDelivered = true;
      await route.fulfill({ status: 204 });
    });
    const solve = vi.fn();
    const broker = legacyCaptchaHarness({ recaptchaClickEnabled: true }, {
      discover: discoverCaptchaChallenge, solve, apply: injectCaptchaToken,
    });
    const inspection = await broker.inspectCurrent(fixture.page);

    const error = await broker.solveCurrent(fixture.page, Date.now() + 30_000, "rucaptcha", undefined, inspection.bindingHash).catch((caught: unknown) => caught);
    const targetHash = createHash("sha256").update("https://site.test/mutate").digest("hex");
    expect(error).toMatchObject({
      code: "CONTRACT_INVALID", dispatchState: "NOT_DISPATCHED", reason: "CUSTOM_GRID_HYDRATION_HEADER",
      diagnosticSuffix: `hr_post_same_fetch_small_${targetHash}`,
      diagnosticProjection: expect.objectContaining({ rejection: "FORBIDDEN_HEADER", headerClass: "forbidden" }),
    });
    expect(JSON.stringify(error)).not.toMatch(/query-secret|body-secret|do-not-store|x-secret/iu);
    expect(mutationDelivered).toBe(false);
    expect(solve).not.toHaveBeenCalled();
    await fixture.close();
  });

  it("7j-topology-grid-opaque-effect: maps a site-controlled HTTP method to a closed class", async () => {
    const fixture = await open(`<form method="post" action="/signup"><div id="custom-captcha"><div style="cursor:pointer;width:32px;height:32px" onclick="fetch('/mutate',{method:'SECRET42'})"></div></div><button type="submit">Create account</button></form>`, "https://site.test/signup");
    const broker = legacyCaptchaHarness({ recaptchaClickEnabled: true }, {
      discover: discoverCaptchaChallenge, solve: vi.fn(), apply: injectCaptchaToken,
    });
    const inspection = await broker.inspectCurrent(fixture.page);
    const error = await broker.solveCurrent(fixture.page, Date.now() + 30_000, "rucaptcha", undefined, inspection.bindingHash).catch((caught: unknown) => caught);

    expect(error).toMatchObject({
      code: "CONTRACT_INVALID",
      dispatchState: "NOT_DISPATCHED",
      diagnosticSuffix: expect.stringMatching(/^hr_other_same_fetch_none_[a-f0-9]{64}$/u),
    });
    expect(JSON.stringify(error)).not.toContain("secret42");
    await fixture.close();
  });

  it.each([
    ["delayed HTTP", "setTimeout(()=>fetch('/mutate',{method:'POST'}),50)", "CUSTOM_GRID_FORBIDDEN_DEFERRED_JAVASCRIPT"],
    ["beacon", "navigator.sendBeacon('/mutate','x')", "CUSTOM_GRID_FORBIDDEN_BEACON"],
    ["WebSocket", "new WebSocket('wss://site.test/socket')", "CUSTOM_GRID_FORBIDDEN_WEBSOCKET"],
    ["pre-captured WebSocket", "new window.__SavedWebSocket('wss://site.test/socket')", "CUSTOM_GRID_FORBIDDEN_WEBSOCKET"],
  ])("7j-topology-grid-opaque-effect: blocks %s scheduled by the bound trigger", async (_label, effect, reason) => {
    const cells = Array.from({ length: 9 }, (_, index) => `<button type="button"><img alt="tile ${index}" src="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='40' height='40'%3E%3Crect width='40' height='40' fill='navy'/%3E%3C/svg%3E"></button>`).join("");
    const fixture = await open(`<form method="post" action="/signup"><div id="custom-captcha"><div style="cursor:pointer;width:32px;height:32px" onclick="this.insertAdjacentHTML('afterend',document.querySelector('#grid-template').innerHTML);${effect}"></div></div><button type="submit">Create account</button></form><template id="grid-template"><div><p>Select all images with waterfalls.</p>${cells}<button type="button">Verify</button></div></template><script>window.__SavedWebSocket=WebSocket</script>`, "https://site.test/signup");
    let mutationDelivered = false;
    await fixture.page.route("https://site.test/mutate", async (route) => {
      mutationDelivered = true;
      await route.fulfill({ status: 204 });
    });
    const solve = vi.fn();
    const broker = legacyCaptchaHarness({ recaptchaClickEnabled: true }, {
      discover: discoverCaptchaChallenge, solve, apply: injectCaptchaToken,
    });
    const inspection = await broker.inspectCurrent(fixture.page);

    await expect(broker.solveCurrent(fixture.page, Date.now() + 30_000, "rucaptcha", undefined, inspection.bindingHash)).rejects.toMatchObject({
      code: "CONTRACT_INVALID", dispatchState: "NOT_DISPATCHED", reason,
    });
    expect(mutationDelivered).toBe(false);
    expect(solve).not.toHaveBeenCalled();
    await fixture.close();
  }, 15_000);

  it("7j-topology-grid-opaque-effect: refuses a pre-existing captured WebSocket", async () => {
    let socketDelivered = false;
    const html = `<form method="post" action="/signup"><div id="custom-captcha"><div style="cursor:pointer;width:32px;height:32px" onclick="window.__SavedSocket.send('mutation')"></div></div><button type="submit">Create account</button></form><script>window.__ready=false;window.__SavedSocket=new WebSocket('wss://site.test/socket');window.__SavedSocket.onopen=()=>{window.__ready=true}</script>`;
    const fixture = await routed(async (page) => {
      await page.routeWebSocket("wss://site.test/socket", (socket) => socket.onMessage(() => { socketDelivered = true; }));
      await page.route("https://site.test/**", (route) => route.fulfill({ status: 200, contentType: "text/html", body: html }));
    }, "https://site.test/signup");
    await expect.poll(() => fixture.page.evaluate(() => (window as any).__ready)).toBe(true);
    const solve = vi.fn();
    const broker = legacyCaptchaHarness({ recaptchaClickEnabled: true }, {
      discover: discoverCaptchaChallenge, solve, apply: injectCaptchaToken,
    });
    const inspection = await broker.inspectCurrent(fixture.page);

    await expect(broker.solveCurrent(fixture.page, Date.now() + 30_000, "rucaptcha", undefined, inspection.bindingHash)).rejects.toMatchObject({
      code: "CONTRACT_INVALID", dispatchState: "NOT_DISPATCHED", reason: "CUSTOM_GRID_FORBIDDEN_WEBSOCKET",
    });
    expect(socketDelivered).toBe(false);
    expect(solve).not.toHaveBeenCalled();
    await fixture.close();
  });

  it("7j-topology-grid-opaque-effect: keeps delayed mutations blocked through grid settlement", async () => {
    const cells = Array.from({ length: 9 }, (_, index) => `<button type="button"><img alt="tile ${index}" onclick="${index === 0 ? "window.__SavedTimeout(()=>fetch('/mutate',{method:'POST'}),15000)" : ""}" src="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='40' height='40'%3E%3Crect width='40' height='40' fill='navy'/%3E%3C/svg%3E"></button>`).join("");
    const fixture = await open(`<form method="post" action="/signup"><div id="custom-captcha"><div style="cursor:pointer;width:32px;height:32px" onclick="this.insertAdjacentHTML('afterend',document.querySelector('#grid-template').innerHTML)"></div></div><button type="submit">Create account</button></form><template id="grid-template"><div><p>Select all images with waterfalls.</p><div style="display:grid;grid-template-columns:repeat(3,40px)">${cells}</div><button type="button" onclick="document.querySelector('#custom-captcha').remove()">Verify</button></div></template><script>window.__SavedTimeout=setTimeout</script>`, "https://site.test/signup");
    let mutationDelivered = false;
    await fixture.page.route("https://site.test/mutate", async (route) => {
      mutationDelivered = true;
      await route.fulfill({ status: 204 });
    });
    const solve = vi.fn(async () => ({
      provider: "rucaptcha" as const, kind: "image_grid_click" as const,
      solution: { answer: [true, false, false, false, false, false, false, false, false] },
      taskId: "grid-delayed-effect",
    }));
    const broker = legacyCaptchaHarness({ recaptchaClickEnabled: true }, {
      discover: discoverCaptchaChallenge, solve, apply: injectCaptchaToken,
    });
    const inspection = await broker.inspectCurrent(fixture.page);

    await expect(broker.solveCurrent(fixture.page, Date.now() + 30_000, "rucaptcha", undefined, inspection.bindingHash)).rejects.toMatchObject({
      code: "CONTRACT_INVALID", dispatchState: "CONFIRMED", reason: "CUSTOM_GRID_FORBIDDEN_DEFERRED_JAVASCRIPT",
    });
    expect(mutationDelivered).toBe(false);
    expect(solve).toHaveBeenCalledTimes(1);
    await fixture.close();
  }, 15_000);

  it("7j-topology-grid-opaque-drift: rejects a stale CAPTCHA binding before provider dispatch", async () => {
    const cells = Array.from({ length: 9 }, (_, index) => `<button type="button"><img alt="tile ${index}" src="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='40' height='40'%3E%3Crect width='40' height='40' fill='navy'/%3E%3C/svg%3E"></button>`).join("");
    const fixture = await open(`<form method="post" action="/signup"><div id="custom-captcha"><div style="cursor:pointer;width:32px;height:32px" onclick="this.remove()"></div><div hidden><p>Select all images with waterfalls.</p>${cells}<button type="button">Verify</button></div></div><button type="submit">Create account</button></form>`, "https://site.test/signup");
    const solve = vi.fn();
    const broker = legacyCaptchaHarness({ recaptchaClickEnabled: true }, {
      discover: discoverCaptchaChallenge, solve, apply: injectCaptchaToken,
    });

    await expect(broker.solveCurrent(fixture.page, Date.now() + 30_000, "rucaptcha", undefined, `sha256:${"f".repeat(64)}`)).rejects.toMatchObject({
      code: "CONTRACT_INVALID", dispatchState: "NOT_DISPATCHED", reason: "CUSTOM_GRID_TRIGGER_BINDING_MISMATCH",
    });
    expect(solve).not.toHaveBeenCalled();
    await fixture.close();
  });

  it("7j-topology-grid-opaque-node-drift: rejects a same-shape replacement before clicking or provider dispatch", async () => {
    const cells = Array.from({ length: 9 }, (_, index) => `<button type="button"><img alt="tile ${index}" src="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='40' height='40'%3E%3Crect width='40' height='40' fill='navy'/%3E%3C/svg%3E"></button>`).join("");
    const fixture = await open(`<form method="post" action="/signup"><div id="custom-captcha"><div class="opaque-toggle" style="cursor:pointer;width:32px;height:32px" onclick="document.querySelector('#grid').hidden=false"></div><div id="grid" hidden><p>Select all images with waterfalls.</p>${cells}<button type="button">Verify</button></div></div><button type="submit">Create account</button></form><script>window.__wrong=false</script>`, "https://site.test/signup");
    const solve = vi.fn();
    const broker = legacyCaptchaHarness({ recaptchaClickEnabled: true }, {
      discover: discoverCaptchaChallenge, solve, apply: injectCaptchaToken,
    });
    const inspection = await broker.inspectCurrent(fixture.page);
    await fixture.page.evaluate(() => {
      const prior = document.querySelector(".opaque-toggle")!;
      const replacement = prior.cloneNode(true) as HTMLElement;
      replacement.onclick = () => { (window as any).__wrong = true; };
      prior.replaceWith(replacement);
    });

    await expect(broker.solveCurrent(fixture.page, Date.now() + 30_000, "rucaptcha", undefined, inspection.bindingHash)).rejects.toMatchObject({
      code: "CONTRACT_INVALID", dispatchState: "NOT_DISPATCHED",
    });
    expect(solve).not.toHaveBeenCalled();
    expect(await fixture.page.evaluate(() => (window as any).__wrong)).toBe(false);
    await fixture.close();
  });

  it("7j-topology-grid-opaque-guard-race: never re-resolves a replacement installed while guards arm", async () => {
    const cells = Array.from({ length: 9 }, (_, index) => `<button type="button"><img alt="tile ${index}" src="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='40' height='40'%3E%3Crect width='40' height='40' fill='navy'/%3E%3C/svg%3E"></button>`).join("");
    const fixture = await open(`<form method="post" action="/signup"><div id="custom-captcha"><div class="opaque-toggle" style="cursor:pointer;width:32px;height:32px" onclick="document.querySelector('#grid').hidden=false"></div><div id="grid" hidden><p>Select all images with waterfalls.</p>${cells}<button type="button">Verify</button></div></div><button type="submit">Create account</button></form><script>window.__wrong=false;window.__swapped=false;const form=document.querySelector('form');const nativeAdd=form.addEventListener.bind(form);form.addEventListener=function(type,listener,options){if(type==='submit'&&!window.__swapped){window.__swapped=true;const prior=document.querySelector('.opaque-toggle');const replacement=prior.cloneNode(true);replacement.onclick=()=>{window.__wrong=true};prior.replaceWith(replacement)}return nativeAdd(type,listener,options)}</script>`, "https://site.test/signup");
    const solve = vi.fn();
    const broker = legacyCaptchaHarness({ recaptchaClickEnabled: true }, {
      discover: discoverCaptchaChallenge, solve, apply: injectCaptchaToken,
    });
    const inspection = await broker.inspectCurrent(fixture.page);

    await expect(broker.solveCurrent(fixture.page, Date.now() + 30_000, "rucaptcha", undefined, inspection.bindingHash)).rejects.toBeTruthy();
    expect(solve).not.toHaveBeenCalled();
    expect(await fixture.page.evaluate(() => ({ wrong: (window as any).__wrong, swapped: (window as any).__swapped })))
      .toEqual({ wrong: false, swapped: true });
    await fixture.close();
  });

  it.each([
    ["navigation", "location.href='/escaped'", "CUSTOM_GRID_FORBIDDEN_NAVIGATION"],
    ["popup", "window.open('/escaped', '_blank')", "CUSTOM_GRID_FORBIDDEN_POPUP"],
    ["submit", "document.querySelector('form').requestSubmit()", "CUSTOM_GRID_FORBIDDEN_FORM_SUBMIT"],
  ])("7j-topology-grid-lazy-guard: blocks trigger %s before provider dispatch", async (_label, triggerAction, reason) => {
    const fixture = await open(`<form method="post" action="/signup"><div id="custom-captcha"><label><input type="checkbox" onclick="${triggerAction}">Human verification</label></div><button type="submit">Create account</button></form>`, "https://site.test/signup");
    let destinationReached = false;
    await fixture.page.route("https://site.test/escaped", async (route) => {
      destinationReached = true;
      await route.fulfill({ status: 200, body: "escaped" });
    });
    const solve = vi.fn();
    const broker = legacyCaptchaHarness({ recaptchaClickEnabled: true }, {
      discover: discoverCaptchaChallenge, solve, apply: injectCaptchaToken,
    });

    await expect(broker.solveCurrent(fixture.page, Date.now() + 30_000, "rucaptcha")).rejects.toMatchObject({
      code: "CONTRACT_INVALID", dispatchState: "NOT_DISPATCHED", reason,
    });
    expect(solve).not.toHaveBeenCalled();
    expect(destinationReached).toBe(false);
    expect(fixture.page.url()).not.toBe("https://site.test/escaped");
    await expect.poll(() => fixture.page.context().pages().length).toBe(1);
    await fixture.close();
  }, 15_000);

  it("7j-topology-grid-submit-guard: blocks a tile that tries to submit registration", async () => {
    const cells = Array.from({ length: 9 }, (_, index) => `<button type="button" onclick="${index === 0 ? "document.querySelector('form').requestSubmit()" : ""}"><img alt="tile ${index}" src="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='40' height='40'%3E%3Crect width='40' height='40' fill='rgb(${index * 20},80,120)'/%3E%3C/svg%3E"></button>`).join("");
    const fixture = await open(`<form method="post" action="/signup" onsubmit="window.__submitted=true"><div id="custom-captcha"><p>Select all images with waterfalls.</p><div style="display:grid;grid-template-columns:repeat(3,40px)">${cells}</div><button type="button" onclick="document.querySelector('#custom-captcha').remove()">Verify</button></div><button type="submit">Create account</button></form><script>window.__submitted=false</script>`, "https://site.test/signup");
    const broker = legacyCaptchaHarness({ recaptchaClickEnabled: true }, {
      discover: discoverCaptchaChallenge,
      solve: vi.fn(async () => ({
        provider: "rucaptcha" as const,
        kind: "image_grid_click" as const,
        solution: { answer: [true, false, false, false, false, false, false, false, false] },
        taskId: "grid-unsafe",
      })),
      apply: injectCaptchaToken,
    });

    await expect(broker.solveCurrent(fixture.page, Date.now() + 30_000, "rucaptcha")).rejects.toMatchObject({
      code: "CONTRACT_INVALID", dispatchState: "CONFIRMED", reason: "CUSTOM_GRID_FORBIDDEN_FORM_SUBMIT",
    });
    expect(await fixture.page.evaluate(() => (window as any).__submitted)).toBe(false);
    await fixture.close();
  });

  it("7j-topology-grid-ambiguous: rejects duplicate cells, mixed frames, links, and grids outside forms", async () => {
    const image = (index: number, style = "") => `<img style="${style}" alt="tile ${index}" src="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='40' height='40'%3E%3C/svg%3E">`;
    const cases = [
      ["duplicate", `<form><div id="custom-captcha" style="position:relative;width:120px;height:120px"><p>Select all images with waterfalls.</p>${Array.from({ length: 9 }, (_, index) => image(index, `position:absolute;left:${index === 1 ? 0 : index % 3 * 40}px;top:${Math.floor(index / 3) * 40}px`)).join("")}</div></form>`],
      ["frame", `<form><div id="custom-captcha"><p>Select all images with waterfalls.</p><div style="display:grid;grid-template-columns:repeat(3,40px)">${Array.from({ length: 9 }, (_, index) => image(index)).join("")}</div><iframe srcdoc="loading"></iframe></div></form>`],
      ["link", `<form><div id="custom-captcha"><p>Select all images with waterfalls.</p><div style="display:grid;grid-template-columns:repeat(3,40px)">${Array.from({ length: 9 }, (_, index) => index === 0 ? `<a href="/changed">${image(index)}</a>` : image(index)).join("")}</div></div></form>`],
      ["outside-form", `<div id="custom-captcha"><p>Select all images with waterfalls.</p><div style="display:grid;grid-template-columns:repeat(3,40px)">${Array.from({ length: 9 }, (_, index) => image(index)).join("")}</div></div>`],
    ];
    for (const [name, html] of cases) {
      const fixture = await open(html, "https://site.test/signup");
      const solve = vi.fn();
      const broker = legacyCaptchaHarness({ recaptchaClickEnabled: true }, {
        discover: discoverCaptchaChallenge, solve, apply: injectCaptchaToken,
      });
      const inspection = await broker.inspectCurrent(fixture.page);
      expect(inspection, name).toMatchObject({ status: "CONTRACT_INCOMPLETE", blocking: true });
      expect(solve).not.toHaveBeenCalled();
      await fixture.close();
    }
  }, 30_000);

  it("7j-topology-loader: distinguishes a challenge loader from a stable marker", async () => {
    const fixture = await open(`<form method="post" action="/signup"><div id="custom-captcha" class="captcha-loader" aria-busy="true" data-private="loader-sentinel">Loading</div><button type="submit">Create account</button></form>`, "https://site.test/signup");
    const broker = legacyCaptchaHarness({}, {
      discover: discoverCaptchaChallenge,
      solve: vi.fn(),
      apply: injectCaptchaToken,
    });

    const inspection = await broker.inspectCurrent(fixture.page);
    expect(inspection).toEqual({ status: "CONTRACT_INCOMPLETE", reason: "CHALLENGE_LOADER", blocking: true });
    expect(JSON.stringify(inspection)).not.toContain("loader-sentinel");
    await fixture.close();
  });

  it("7j-topology-frame: distinguishes a blank embedded challenge frame", async () => {
    const fixture = await open(`<form method="post" action="/signup"><div id="custom-captcha" data-private="frame-sentinel"><iframe src="about:blank" title="Security check"></iframe></div><button type="submit">Create account</button></form>`, "https://site.test/signup");
    const broker = legacyCaptchaHarness({}, {
      discover: discoverCaptchaChallenge,
      solve: vi.fn(),
      apply: injectCaptchaToken,
    });

    const inspection = await broker.inspectCurrent(fixture.page);
    expect(inspection).toEqual({ status: "CONTRACT_INCOMPLETE", reason: "CHALLENGE_FRAME_LOADING", blocking: true });
    expect(JSON.stringify(inspection)).not.toContain("frame-sentinel");
    await fixture.close();
  });

  it("7j-topology-fallback: real discovery cannot dispatch an official fallback challenge", async () => {
    const mainHtml = `<form method="post" action="/signup"><div id="custom-captcha"><iframe src="https://www.google.com/recaptcha/api/fallback?k=private-site-key"></iframe></div><textarea name="g-recaptcha-response" hidden></textarea><button type="submit">Create account</button></form>`;
    const fixture = await routed(async (page) => {
      await page.route("https://www.google.com/recaptcha/api/fallback**", (route) => route.fulfill({ status: 200, contentType: "text/html", body: "<main>fallback challenge</main>" }));
      await page.route("https://site.test/**", (route) => route.fulfill({ status: 200, contentType: "text/html", body: mainHtml }));
    }, "https://site.test/signup");
    const solve = vi.fn();
    const broker = legacyCaptchaHarness({ recaptchaClickEnabled: true }, {
      discover: discoverCaptchaChallenge,
      solve,
      apply: injectCaptchaToken,
    });

    await expect(broker.inspectCurrent(fixture.page)).resolves.toEqual({
      status: "CONTRACT_INCOMPLETE", reason: "RECAPTCHA_FALLBACK_CONTRACT", blocking: true,
    });
    await expect(broker.solveCurrent(fixture.page, Date.now() + 30_000, "capmonster")).rejects.toMatchObject({
      code: "CONTRACT_INVALID", dispatchState: "NOT_DISPATCHED", reason: "RECAPTCHA_FALLBACK_CONTRACT",
    });
    expect(solve).not.toHaveBeenCalled();
    await fixture.close();
  });

  it("7j-topology-mixed: real discovery cannot dispatch mixed fallback and anchor frames", async () => {
    const mainHtml = `<form method="post" action="/signup"><div id="custom-captcha"><iframe src="https://www.google.com/recaptcha/api2/anchor?k=private-site-key"></iframe><iframe src="https://www.google.com/recaptcha/api/fallback?k=private-site-key"></iframe></div><textarea name="g-recaptcha-response" hidden></textarea><button type="submit">Create account</button></form>`;
    const fixture = await routed(async (page) => {
      await page.route("https://www.google.com/recaptcha/**", (route) => route.fulfill({ status: 200, contentType: "text/html", body: "<main>challenge</main>" }));
      await page.route("https://site.test/**", (route) => route.fulfill({ status: 200, contentType: "text/html", body: mainHtml }));
    }, "https://site.test/signup");
    const solve = vi.fn();
    const broker = legacyCaptchaHarness({ recaptchaClickEnabled: true }, {
      discover: discoverCaptchaChallenge,
      solve,
      apply: injectCaptchaToken,
    });

    await expect(broker.inspectCurrent(fixture.page)).resolves.toEqual({
      status: "CONTRACT_AMBIGUOUS", reason: "MULTIPLE_CHALLENGES", blocking: true,
    });
    await expect(broker.solveCurrent(fixture.page, Date.now() + 30_000, "capmonster")).rejects.toMatchObject({
      code: "CONTRACT_INVALID", dispatchState: "NOT_DISPATCHED", reason: "MULTIPLE_CHALLENGES",
    });
    expect(solve).not.toHaveBeenCalled();
    await fixture.close();
  });

  it("7j-unmarked-image: accessible image evidence reaches the broker without a captcha class", async () => {
    const fixture = await open(`<form method="post" action="/signup"><canvas aria-label="Security code" width="120" height="40"></canvas><label>Security code<input type="text" name="security_code" required></label><button type="submit">Create account</button></form>`, "https://site.test/signup");
    const state = await observe(fixture.page, 1, "REGISTERING");
    expect(state.blockers).toEqual(expect.arrayContaining([expect.objectContaining({ code: "CAPTCHA" })]));
    await fixture.close();
  });

  it("7j-verification-image: verification-code labels form one exact image CAPTCHA contract", async () => {
    const fixture = await open(`<form method="post" action="/signup"><canvas aria-label="Verification code" width="120" height="40"></canvas><label>Verification code<input type="text" name="verification_code" required></label><button type="submit">Create account</button></form>`, "https://site.test/signup");
    const broker = legacyCaptchaHarness({}, {
      discover: discoverCaptchaChallenge,
      solve: vi.fn(),
      apply: injectCaptchaToken,
    });
    await expect(broker.inspectCurrent(fixture.page)).resolves.toEqual({
      status: "SUPPORTED", reason: "EXACT_CHALLENGE", blocking: true, kind: "image_to_text",
    });
    const state = await observe(fixture.page, 1, "REGISTERING");
    expect(state.blockers).toEqual(expect.arrayContaining([expect.objectContaining({ code: "CAPTCHA" })]));
    await fixture.close();
  });

  it("7j-ancestor-image: a shared security-code ancestor forms one exact image CAPTCHA contract", async () => {
    const fixture = await open(`<form method="post" action="/signup"><div class="security-code"><canvas width="120" height="40"></canvas><input type="text" name="answer" required></div><button type="submit">Create account</button></form>`, "https://site.test/signup");
    const broker = legacyCaptchaHarness({}, {
      discover: discoverCaptchaChallenge,
      solve: vi.fn(),
      apply: injectCaptchaToken,
    });
    await expect(broker.inspectCurrent(fixture.page)).resolves.toEqual({
      status: "SUPPORTED", reason: "EXACT_CHALLENGE", blocking: true, kind: "image_to_text",
    });
    const state = await observe(fixture.page, 1, "REGISTERING");
    expect(state.blockers).toEqual(expect.arrayContaining([expect.objectContaining({ code: "CAPTCHA" })]));
    await fixture.close();
  });

  it("7j-prefilled-image: a prefilled answer never bypasses broker proof", async () => {
    const fixture = await open(`<form method="post" action="/signup"><canvas class="captcha-image" width="120" height="40"></canvas><label>Security code<input type="text" name="captcha" value="wrong-answer" required></label><button type="submit">Create account</button></form>`, "https://site.test/signup");
    const solve = vi.fn();
    const broker = legacyCaptchaHarness({}, {
      discover: discoverCaptchaChallenge,
      solve,
      apply: injectCaptchaToken,
    });
    await expect(broker.inspectCurrent(fixture.page)).resolves.toEqual({
      status: "CONTRACT_INCOMPLETE", reason: "IMAGE_ANSWER_UNPROVEN", blocking: true,
    });
    const state = await observe(fixture.page, 1, "REGISTERING");
    expect(state.blockers).toEqual(expect.arrayContaining([expect.objectContaining({ code: "CAPTCHA" })]));
    await expect(broker.solveCurrent(fixture.page, Date.now() + 30_000, "capmonster")).rejects.toMatchObject({
      code: "CONTRACT_INVALID", dispatchState: "NOT_DISPATCHED", reason: "IMAGE_ANSWER_UNPROVEN",
    });
    expect(solve).not.toHaveBeenCalled();
    await fixture.close();
  });

  it("7j-mixed: token and image challenge families stay ambiguous", async () => {
    const fixture = await open(`<form method="post" action="/signup"><div class="cf-turnstile" data-sitekey="public-site-key"></div><canvas class="captcha-image" width="120" height="40"></canvas><label>Security code<input type="text" name="captcha" required></label><button type="submit">Create account</button></form>`, "https://site.test/signup");
    const broker = legacyCaptchaHarness({}, {
      discover: discoverCaptchaChallenge,
      solve: vi.fn(),
      apply: injectCaptchaToken,
    });
    await expect(broker.inspectCurrent(fixture.page)).resolves.toEqual({
      status: "CONTRACT_AMBIGUOUS", reason: "MIXED_CHALLENGE_FAMILIES", blocking: true,
    });
    await fixture.close();
  });

  it("7j-image-refresh: never applies an answer to a refreshed image challenge", async () => {
    const fixture = await open(`<form method="post" action="/signup"><canvas class="captcha-image" width="120" height="40"></canvas><label>Security code<input type="text" name="captcha" required></label><button type="submit">Create account</button></form>`, "https://site.test/signup");
    const solve = vi.fn(async () => {
      await fixture.page.locator("canvas").evaluate((canvas) => (canvas as HTMLCanvasElement).getContext("2d")?.fillRect(0, 0, 20, 20));
      return { provider: "capmonster" as const, token: "stale-answer", taskId: 72, cost: 0.001 };
    });
    const broker = legacyCaptchaHarness({}, {
      discover: discoverCaptchaChallenge,
      solve,
      apply: injectCaptchaToken,
    });
    await expect(broker.solveCurrent(fixture.page, Date.now() + 30_000, "capmonster")).rejects.toMatchObject({
      code: "CONTRACT_INVALID",
      dispatchState: "CONFIRMED",
      reason: "IMAGE_CHALLENGE_AMBIGUOUS",
      receipt: { kind: "image_to_text", provider: "capmonster", applied: false, taskId: "72" },
    });
    await expect(fixture.page.locator("input[name=captcha]").inputValue()).resolves.toBe("");
    await fixture.close();
  });

  it.each([
    ["same-origin lookalike path", "/assets/google.com/recaptcha/api.js?render=explicit"],
    ["lookalike provider hostname", "https://www.google.com.attacker.test/recaptcha/api.js?render=explicit"],
  ])("7k: %s cannot prove a generic CAPTCHA family", async (_label, scriptSrc) => {
    const fixture = await open(`<form method="post" action="/signup"><script src="${scriptSrc}"></script><div class="captcha" data-sitekey="public-site-key"></div><label>Email<input type="email" name="email" required></label><button type="submit">Create account</button></form>`, "https://site.test/signup");
    await expect(discoverCaptchaChallenge(fixture.page)).resolves.toBeNull();
    const state = await observe(fixture.page, 1, "REGISTERING");
    expect(state.blockers).toEqual(expect.arrayContaining([expect.objectContaining({ code: "CAPTCHA" })]));
    expect(JSON.stringify(state)).not.toContain("public-site-key");
    await fixture.close();
  });

  it("8: unsupported challenge stays blocked and exposes no mutation action", async () => {
    const fixture = await open(`<div id="custom-captcha"><input name="phone" required></div><button>Continue</button>`);
    const state = await observe(fixture.page, 1);
    expect(state.blockers).toEqual(expect.arrayContaining([expect.objectContaining({ code: "CAPTCHA" })]));
    expect(state.actions.some((action) => /SUBMIT|WRITE/u.test(action.derivedIntent))).toBe(false);
    await fixture.close();
  });

  it("9: authenticated settings/Website discovery needs no historical URL", async () => {
    const fixture = await open(`<a href="/settings">Profile settings</a>`);
    const landing = await observe(fixture.page, 1, "PLACING", "CLEAN_LOGIN_VERIFIED");
    expect(landing.actions[0]).toMatchObject({ navigation: { pathClass: "SETTINGS" } });
    await fixture.page.goto("https://site.test/settings");
    await fixture.page.setContent(placementHtml());
    const settings = await observe(fixture.page, 2, "PLACING", "CLEAN_LOGIN_VERIFIED");
    expect(settings.surfaces).toEqual([expect.objectContaining({ role: "PLACEMENT" })]);
    expect(settings.actions).toEqual(expect.arrayContaining([expect.objectContaining({ valueRef: "WEBSITE" }), expect.objectContaining({ derivedIntent: "PLACEMENT_WRITE" })]));
    await fixture.close();
  });

  it("10: full placement reaches a fresh anonymous oracle and fresh adapter replay stays AI=0", async () => {
    let saved = false;
    const sourceFixture = await routed(async (page) => installProfileRoutes(page, () => saved, () => { saved = true; }));
    await sourceFixture.page.goto("https://site.test/settings");
    const source = await observe(sourceFixture.page, 1, "PLACING", "CLEAN_LOGIN_VERIFIED");
    const plan = placementPlan(source);
    const route = compileAdapterReplayRoute({ domain: "site.test", records: [{ plan, sourceState: source }] });
    await sourceFixture.close();

    saved = false;
    const replay = await new FreshAdapterReplayExecutor(async () => {
      const fixture = await routed(async (page) => installProfileRoutes(page, () => saved, () => { saved = true; }));
      await fixture.page.goto("https://site.test/settings");
      let ordinal = 1;
      const nextState = () => observe(fixture.page, ordinal++, "PLACING", "CLEAN_LOGIN_VERIFIED");
      return {
        freshContext: true as const,
        observe: nextState,
        executeReadonly: async ({ action, state }) => {
          const control = state.controls.find((candidate) => candidate.controlId === action.controlId)!;
          await fixture.page.getByLabel(control.accessibleName!).fill("https://target.test/path");
          return { outcome: "APPLIED_PROGRESS" as const, pageState: await nextState() };
        },
        dispatchMutation: async ({ action, state }) => {
          const control = state.controls.find((candidate) => candidate.controlId === action.controlId)!;
          await fixture.page.getByRole("button", { name: control.accessibleName! }).click();
          await fixture.page.waitForURL("**/public");
          return { outcome: "DISPATCH_CONFIRMED" as const, mutationIntentRef: "replay:placement-1", pageState: await nextState() };
        },
        verifyPublicAnonymously: async () => {
          const anonymous = await routed(async (page) => installProfileRoutes(page, () => saved, () => undefined));
          await anonymous.page.goto("https://site.test/public");
          const count = await anonymous.page.locator('a[href="https://target.test/path"]', { hasText: "Target" }).count();
          await anonymous.close();
          return count === 1 ? { status: "VERIFIED_PUBLIC" as const, evidenceRef: "evidence:fresh-public" } : { status: "NOT_VERIFIED" as const, evidenceRef: null };
        },
        close: fixture.close,
      };
    }).execute(route);

    expect(replay).toEqual({ status: "PASS", aiCalls: 0, stepsExecuted: 2, publicEvidenceRef: "evidence:fresh-public", reason: null });
  });

  async function open(html: string, url = "https://site.test/") {
    return routed(async (page) => { await page.route("https://site.test/**", (route) => route.fulfill({ status: 200, contentType: "text/html", body: html })); }, url);
  }
  async function routed(install: (page: Page) => Promise<void>, url?: string) {
    const context = await browser.newContext();
    const page = await context.newPage();
    await trackFulfillmentCaptchaResources(page);
    await install(page);
    if (url) await page.goto(url);
    return { page, context, close: () => context.close() };
  }
});

async function observe(page: Page, ordinal: number, stage: StructuredPageState["stage"] = "OBSERVING", auth: StructuredPageState["session"]["auth"] = "UNPROVEN") {
  const executionRef = `observation-${ordinal}-${stage.toLowerCase()}`;
  const state = await extractWorkerStructuredPageState(page, {
    schemaVersion: "browser-execution-command/v1", executionRef, operation: "OBSERVE_SAME_ORIGIN", siteId: "site-1", runId: "run-1", intentId: "intent-1", policyVersion: "policy-v1",
    requestedAt: "2026-08-18T05:00:00.000Z", deadlineAt: "2026-08-18T05:01:00.000Z", contextGeneration: ordinal,
    capability: { scope: "BROWSER_READONLY", conveyorAttemptId: "attempt-1", leaseOwner: "worker-1", leaseGeneration: 1 }, target: { canonicalOrigin: "https://site.test", path: new URL(page.url()).pathname },
  }, "2026-08-18T05:00:00.000Z");
  return restateWorkerStructuredPageState(state, { stage, session: { mode: auth === "CLEAN_LOGIN_VERIFIED" ? "AUTHENTICATED_READONLY" : "ANONYMOUS", credentialPath: auth === "CLEAN_LOGIN_VERIFIED" ? "EXISTING_ACCOUNT" : "NONE", auth } });
}

function loginHtml() { return `<form method="post" action="/login"><label>Username<input name="username" autocomplete="username" required></label><label>Password<input type="password" name="password" autocomplete="current-password" required></label><button type="submit">Log in</button></form>`; }
function registrationHtml() { return `<form method="post" action="/signup"><label>Email<input type="email" name="email" required></label><label>Password<input type="password" name="password" autocomplete="new-password" required></label><label>Confirm password<input type="password" name="password_confirmation" autocomplete="new-password" required></label><button type="submit">Create account</button></form>`; }
function placementHtml() { return `<form id="profile" method="post" action="/settings"><label>Website<input name="website" autocomplete="url" required></label><button type="submit">Save profile</button></form>`; }

async function installProfileRoutes(page: Page, isSaved: () => boolean, save: () => void) {
  await page.route("https://site.test/**", async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/public") return route.fulfill({ status: 200, contentType: "text/html", body: isSaved() ? `<main><a href="https://target.test/path">Target</a></main>` : `<main>Empty</main>` });
    return route.fulfill({ status: 200, contentType: "text/html", body: `${placementHtml()}<script>document.querySelector('#profile').addEventListener('submit', event => { event.preventDefault(); window.__saved = true; location.href='/public'; });</script>` });
  });
  await page.exposeFunction("recordSaved", save).catch(() => undefined);
  await page.addInitScript(() => { document.addEventListener("submit", () => { void (window as any).recordSaved?.(); }); });
}

function placementPlan(state: StructuredPageState): TypedExecutionPlan {
  const fill = state.actions.find((action) => action.valueRef === "WEBSITE")!;
  const save = state.actions.find((action) => action.derivedIntent === "PLACEMENT_WRITE")!;
  return {
    schemaVersion: "typed-execution-plan/v1", planId: "placement-route", generation: 1, goal: "VERIFIED_PUBLIC",
    basedOn: { observationId: state.observationId, executionStateHash: state.hashes.executionStateHash, semanticStateHash: state.hashes.semanticStateHash }, planType: "PLACEMENT",
    nodes: [
      { nodeId: "fill", kind: "BROWSER_ACTION", actionId: fill.actionId, preconditions: [], postcondition: { kind: "CONTROL_COMPLETION", controlId: fill.controlId!, oneOf: ["SATISFIED"] } },
      { nodeId: "save", kind: "BROWSER_ACTION", actionId: save.actionId, preconditions: [], postcondition: { kind: "MATERIAL_SEMANTIC_CHANGE", previousSemanticStateHash: state.hashes.semanticStateHash } },
    ],
    edges: [{ from: "fill", to: "save", when: "SUCCESS" }], exits: [{ from: "save", outcome: "BOUNDARY_REACHED", when: ["DISPATCH_CONFIRMED"] }],
    limits: { maxNodes: 16, maxAiRepairs: 1, maxProviderRetries: 1 },
  };
}
