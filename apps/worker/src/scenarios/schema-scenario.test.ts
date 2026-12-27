import type { Browser, BrowserContext } from "playwright";
import { describe, expect, it, vi } from "vitest";
import type { WorkerJobPayload } from "../api-client";
import { PlaywrightStepError } from "./playwright-steps";
import {
  browserContextOptionsForJob,
  finishFailedTrace,
  finishSuccessfulTrace,
  hasCompletedRegistrationProbe,
  publicVerificationContextOptions,
  requiresWorkerPublicVerification,
  resolveScenarioResultUrl,
  shouldSkipPublicVerificationForPersistedPlacement,
  shouldSampleSuccessfulTrace,
  shouldTraceSchemaScenario,
  workerPlacementSuccessPolicy,
  verifyPublicPlacementUrl
} from "./schema-scenario";

describe("schema scenario public placement verification", () => {
  it("accepts a placement URL only when the public page links to the target URL with the required anchor", async () => {
    const browser = fakeBrowser('<a href="https://target.example/page">target</a>');

    await expect(verifyPublicPlacementUrl(browser, "https://forum.example/post-1", baseJob(), futureDeadline())).resolves.toBeUndefined();
  });

  it("accepts a strict public backlink already present in the DOM when legacy navigation times out", async () => {
    const browser = fakeBrowser('<a href="https://target.example/page">target</a>', new Error("page.goto timeout"));

    await expect(verifyPublicPlacementUrl(browser, "https://forum.example/post-1", baseJob(), futureDeadline())).resolves.toBeUndefined();
  });

  it("rejects a placement URL outside the exact HTTPS site scope before opening a browser context", async () => {
    const newContext = vi.fn();
    const browser = { newContext } as unknown as Browser;

    await expect(
      verifyPublicPlacementUrl(browser, "http://forum.example/post-1", baseJob(), futureDeadline())
    ).rejects.toMatchObject({
      context: { manualReviewCode: "placed_url_outside_site_scope" }
    } satisfies Partial<PlaywrightStepError>);
    expect(newContext).not.toHaveBeenCalled();
  });

  it("rejects an external final URL after redirect even when that page contains a strict backlink", async () => {
    const browser = fakeBrowser(
      '<a href="https://target.example/page">target</a>',
      undefined,
      "https://attacker.example/captured"
    );

    await expect(
      verifyPublicPlacementUrl(browser, "https://forum.example/post-1", baseJob(), futureDeadline())
    ).rejects.toMatchObject({
      context: {
        manualReviewCode: "public_placement_external_redirect",
        publicUrl: "https://attacker.example/captured"
      }
    } satisfies Partial<PlaywrightStepError>);
  });

  it("allows the configured host's www equivalent after navigation", async () => {
    const browser = fakeBrowser('<a href="https://target.example/page">target</a>', undefined, "https://www.forum.example/post-1");

    await expect(verifyPublicPlacementUrl(browser, "https://forum.example/post-1", baseJob(), futureDeadline())).resolves.toBeUndefined();
  });

  it("accepts nofollow evidence already present in the DOM when navigation times out", async () => {
    const browser = fakeBrowser('<a href="https://target.example/page" rel="nofollow">target</a>', new Error("page.goto timeout"));

    await expect(verifyPublicPlacementUrl(browser, "https://forum.example/post-1", baseJob(), futureDeadline())).resolves.toBe("public_nofollow");
  });

  it("accepts a protocol-normalized direct backlink to the same host, path and query", async () => {
    const browser = fakeBrowser('<a href="http://target.example/page">target</a>');

    await expect(verifyPublicPlacementUrl(browser, "https://forum.example/post-1", baseJob(), futureDeadline())).resolves.toBeUndefined();
  });

  it.each(["nofollow", "ugc", "sponsored"])("accepts a usable public backlink marked rel=%s", async (rel) => {
    const browser = fakeBrowser(`<a href="https://target.example/page" rel="${rel}">target</a>`);

    await expect(verifyPublicPlacementUrl(browser, "https://forum.example/post-1", baseJob(), futureDeadline())).resolves.toBe("public_nofollow");
  });

  it("does not normalize protocol when the destination path differs", async () => {
    const browser = fakeBrowser('<a href="http://target.example/other">target</a>');

    await expect(verifyPublicPlacementUrl(browser, "https://forum.example/post-1", baseJob(), futureDeadline())).rejects.toMatchObject({
      message: "Placed URL does not publicly render the target link"
    } satisfies Partial<PlaywrightStepError>);
  });

  it("rejects plain text mentions of the target URL without a backlink", async () => {
    const browser = fakeBrowser("Published text with https://target.example/page inside.");

    await expect(verifyPublicPlacementUrl(browser, "https://forum.example/post-1", baseJob(), futureDeadline())).rejects.toMatchObject({
      message: "Placed URL does not publicly render the target link",
      errorType: "manual_review",
      retryable: false
    } satisfies Partial<PlaywrightStepError>);
  });

  it("rejects a target backlink with the wrong anchor text when an anchor is required", async () => {
    const browser = fakeBrowser('<a href="https://target.example/page">wrong text</a>');

    await expect(verifyPublicPlacementUrl(browser, "https://forum.example/post-1", baseJob(), futureDeadline())).rejects.toMatchObject({
      message: "Placed URL publicly renders the target URL with the wrong anchor text",
      errorType: "manual_review",
      retryable: false,
      context: { manualReviewCode: "public_target_anchor_mismatch", publicLinkEvidence: "anchor_mismatch" }
    } satisfies Partial<PlaywrightStepError>);
  });

  it("rejects a public placement URL that does not render the target link", async () => {
    const browser = fakeBrowser("Published text without the target.");

    await expect(verifyPublicPlacementUrl(browser, "https://forum.example/post-1", baseJob(), futureDeadline())).rejects.toMatchObject({
      message: "Placed URL does not publicly render the target link",
      errorType: "manual_review",
      retryable: false,
      context: {
        manualReviewCode: "public_target_link_missing",
        placedUrl: "https://forum.example/post-1",
        targetUrl: "https://target.example/page",
        publicUrl: "https://forum.example/post-1"
      }
    } satisfies Partial<PlaywrightStepError>);
  });

  it("rejects the target URL itself as a placement URL", async () => {
    const newContext = vi.fn();
    const browser = { newContext } as unknown as Browser;

    await expect(verifyPublicPlacementUrl(browser, "https://target.example/page/", baseJob(), futureDeadline())).rejects.toMatchObject({
      message: "Placed URL points to the target URL, not to a placement page",
      errorType: "manual_review",
      retryable: false,
      context: {
        manualReviewCode: "placed_url_is_target"
      }
    } satisfies Partial<PlaywrightStepError>);
    expect(newContext).not.toHaveBeenCalled();
  });

  it("rejects search-result URLs before checking page anchors", async () => {
    const newContext = vi.fn();
    const browser = { newContext } as unknown as Browser;

    await expect(
      verifyPublicPlacementUrl(
        browser,
        "https://directory.example/search/?q=https%3A%2F%2Ftarget.example%2Fpage",
        baseJob(),
        futureDeadline()
      )
    ).rejects.toMatchObject({
      message: "Placed URL points to search results, not to a durable placement page",
      context: { manualReviewCode: "placed_url_is_search_result" }
    } satisfies Partial<PlaywrightStepError>);
    expect(newContext).not.toHaveBeenCalled();
  });

  it("resolves relative result URLs against the final scenario page", () => {
    expect(resolveScenarioResultUrl("/users/maya", "https://forum.example/settings/profile")).toBe("https://forum.example/users/maya");
    expect(resolveScenarioResultUrl("posts/1", "https://forum.example/profile/edit")).toBe("https://forum.example/profile/posts/1");
    expect(resolveScenarioResultUrl("https://forum.example/post-1", "https://forum.example/profile/edit")).toBe("https://forum.example/post-1");
  });

  it("accepts only an authenticated fresh-login recovery as a completed registration probe", () => {
    expect(hasCompletedRegistrationProbe(
      { registrationAdapter: "captcha_registration_fresh_login_resume_v1" },
      { authenticatedSession: true, registrationCheckpointUrl: "https://site.example/account" }
    )).toBe(true);
    expect(hasCompletedRegistrationProbe(
      { registrationAdapter: "captcha_registration_fresh_login_resume_v1" },
      { authenticatedSession: false, registrationCheckpointUrl: "https://site.example/register" }
    )).toBe(false);
    expect(hasCompletedRegistrationProbe(
      { registrationAdapter: "generic_fresh_login_resume_v1" },
      { authenticatedSession: true, registrationCheckpointUrl: "https://site.example/account" }
    )).toBe(true);
    expect(hasCompletedRegistrationProbe(
      { registrationAdapter: "other_adapter" },
      { authenticatedSession: true, registrationCheckpointUrl: "https://site.example/account" }
    )).toBe(false);
    expect(hasCompletedRegistrationProbe({}, { registrationCompleted: true })).toBe(true);
  });

  it("puts proxy credentials and CAPTCHA user agent on the isolated job context", () => {
    const job = baseJob();
    job.site.requiresCaptcha = true;
    job.proxy = {
      id: "proxy-1",
      protocol: "http",
      host: "proxy.example",
      port: 8080,
      username: "worker-user",
      password: "secret"
    };

    expect(browserContextOptionsForJob(job)).toMatchObject({
      proxy: {
        server: "http://proxy.example:8080",
        username: "worker-user",
        password: "secret"
      }
    });
    expect(browserContextOptionsForJob(job)).not.toHaveProperty("userAgent");
    const advancedUserAgent = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/149.0.0.0 Safari/537.36";
    expect(browserContextOptionsForJob(job, advancedUserAgent)).toMatchObject({
      userAgent: advancedUserAgent,
      proxy: {
        server: "http://proxy.example:8080",
        username: "worker-user",
        password: "secret"
      }
    });
    expect(browserContextOptionsForJob(baseJob())).toEqual({});
    expect(publicVerificationContextOptions()).toEqual({});
  });

  it("defers production public verification to the authoritative API callback", () => {
    expect(requiresWorkerPublicVerification({ purpose: "production_placement" })).toBe(false);
    expect(requiresWorkerPublicVerification({ purpose: "authenticated_placement" })).toBe(true);
    expect(requiresWorkerPublicVerification({ purpose: "cms_publication_canary" })).toBe(true);
    expect(requiresWorkerPublicVerification({})).toBe(true);
  });

  it("honors the explicitly configured persisted policy in production", () => {
    expect(workerPlacementSuccessPolicy({ NODE_ENV: "production", PLACEMENT_SUCCESS_POLICY: "persisted" } as NodeJS.ProcessEnv))
      .toBe("persisted");
    expect(workerPlacementSuccessPolicy({ NODE_ENV: "test", PLACEMENT_SUCCESS_POLICY: "persisted" } as NodeJS.ProcessEnv))
      .toBe("persisted");
    expect(workerPlacementSuccessPolicy({ NODE_ENV: "production", PLACEMENT_SUCCESS_POLICY: "prefer_public_fallback_persisted" } as NodeJS.ProcessEnv))
      .toBe("prefer_public_fallback_persisted");
  });

  it("skips public verification for authenticated saved placements only under persisted policy", () => {
    const persistedState = {
      placementPersistenceStatus: "persisted" as const,
      placementPersistenceEvidence: { authenticatedPersisted: true }
    };

    expect(shouldSkipPublicVerificationForPersistedPlacement(
      { purpose: "authenticated_placement" },
      persistedState,
      { PLACEMENT_SUCCESS_POLICY: "persisted" } as NodeJS.ProcessEnv
    )).toBe(true);
    expect(shouldSkipPublicVerificationForPersistedPlacement(
      { purpose: "authenticated_placement" },
      persistedState,
      { PLACEMENT_SUCCESS_POLICY: "strict_public" } as NodeJS.ProcessEnv
    )).toBe(false);
    expect(shouldSkipPublicVerificationForPersistedPlacement(
      { purpose: "production_placement" },
      persistedState,
      { PLACEMENT_SUCCESS_POLICY: "persisted" } as NodeJS.ProcessEnv
    )).toBe(false);
    expect(shouldSkipPublicVerificationForPersistedPlacement(
      { purpose: "authenticated_placement" },
      { placementPersistenceStatus: "persisted", placementPersistenceEvidence: {} },
      { PLACEMENT_SUCCESS_POLICY: "persisted" } as NodeJS.ProcessEnv
    )).toBe(false);
  });

  it("discards successful traces by default and saves only samples or failures", async () => {
    const stop = vi.fn(async () => undefined);
    const context = { tracing: { stop } } as unknown as BrowserContext;

    await expect(finishSuccessfulTrace(context, "/tmp/trace.zip", false)).resolves.toBe(false);
    expect(stop).toHaveBeenNthCalledWith(1);
    await expect(finishSuccessfulTrace(context, "/tmp/trace.zip", true)).resolves.toBe(true);
    expect(stop).toHaveBeenNthCalledWith(2, { path: "/tmp/trace.zip" });
    await expect(finishFailedTrace(context, "/tmp/trace.zip")).resolves.toBe(true);
    expect(stop).toHaveBeenNthCalledWith(3, { path: "/tmp/trace.zip" });
  });

  it("samples successful traces deterministically", () => {
    expect(shouldSampleSuccessfulTrace("job-1", 0)).toBe(false);
    expect(shouldSampleSuccessfulTrace("job-1", 100)).toBe(true);
    expect(shouldSampleSuccessfulTrace("job-stable", 12.5)).toBe(shouldSampleSuccessfulTrace("job-stable", 12.5));
  });

  it("disables tracing whenever the worker payload contains a runtime credential", () => {
    const job = baseJob();
    expect(shouldTraceSchemaScenario({ ...job, siteAccount: { password: "site-secret" } }, [])).toBe(false);
    expect(shouldTraceSchemaScenario({ ...job, email: { id: "mail-1", email: "a@example.test", password: "mail-secret" } }, [])).toBe(false);
    expect(shouldTraceSchemaScenario({
      ...job,
      proxy: { id: "proxy-1", protocol: "http", host: "proxy.example", port: 8080, username: "proxy-user" }
    }, [])).toBe(false);
    expect(shouldTraceSchemaScenario({
      ...job,
      cms: {
        credentialId: "cms-1",
        version: 1,
        family: "wordpress",
        apiBaseUrl: "https://cms.example",
        auth: { kind: "wordpress_application_password", username: "cms-user", applicationPassword: "cms-secret" }
      }
    }, [])).toBe(false);
  });

  it("disables tracing for explicit and implicit CAPTCHA, mailbox and credential-template flows", () => {
    const job = baseJob();
    expect(shouldTraceSchemaScenario(job, [{ action: "solveExtendedCaptcha", kind: "funcaptcha" }])).toBe(false);
    expect(shouldTraceSchemaScenario(job, [{ action: "solveImageCaptcha", imageSelector: "#captcha", responseSelector: "#answer" }])).toBe(false);
    expect(shouldTraceSchemaScenario(job, [{ action: "authenticateWithAssignedCredentials" }])).toBe(false);
    expect(shouldTraceSchemaScenario(job, [{ action: "waitForEmailLink", urlContains: "forum.example" }])).toBe(false);
    expect(shouldTraceSchemaScenario(job, [{ action: "fill", selector: "#password", value: "{{sitePassword}}" }])).toBe(false);
  });

  it("allows tracing only for a scenario with no supplied or obtainable runtime secret", () => {
    expect(shouldTraceSchemaScenario(baseJob(), [
      { action: "goto", url: "https://forum.example/public" },
      { action: "assertTextContains", selector: "body", value: "Public page" }
    ])).toBe(true);
  });
});

function fakeBrowser(html: string, gotoError?: Error, finalUrl = "https://forum.example/post-1"): Browser {
  const page = {
    goto: vi.fn(async (url: string) => {
      if (gotoError) throw gotoError;
      return { url, status: () => 200 };
    }),
    evaluate: vi.fn(async (
      _callback: unknown,
      input: {
        targetUrlCandidates: string[];
        targetUrlIdentity: { hostname: string; port: string; pathname: string; search: string } | null;
        anchorNeedle: string | null;
      }
    ) => htmlPublicTargetLinkEvidence(html, input)),
    url: vi.fn(() => finalUrl)
  };
  const context = {
    newPage: vi.fn(async () => page),
    close: vi.fn(async () => undefined)
  };
  return {
    newContext: vi.fn(async () => context)
  } as unknown as Browser;
}

function htmlPublicTargetLinkEvidence(
  html: string,
  input: {
    targetUrlCandidates: string[];
    targetUrlIdentity: { hostname: string; port: string; pathname: string; search: string } | null;
    anchorNeedle: string | null;
  }
) {
  const links = Array.from(html.matchAll(/<a\s+([^>]*)href=["']([^"']+)["']([^>]*)>([\s\S]*?)<\/a>/gi));
  let sawNofollow = false;
  let sawAnchorMismatch = false;
  for (const match of links) {
    const attributes = `${match[1] ?? ""} ${match[3] ?? ""}`;
    const rel = attributes.match(/\brel=["']([^"']*)["']/i)?.[1]?.toLowerCase().split(/\s+/).filter(Boolean) ?? [];
    const href = match[2]?.replace(/\/$/, "") ?? "";
    const text = stripTags(match[4] ?? "").toLowerCase();
    let hrefMatches = input.targetUrlCandidates.includes(href);
    if (!hrefMatches && input.targetUrlIdentity) {
      try {
        const url = new URL(href, "https://forum.example/post-1");
        hrefMatches =
          ["http:", "https:"].includes(url.protocol) &&
          !url.username &&
          !url.password &&
          url.hostname.toLowerCase() === input.targetUrlIdentity.hostname &&
          url.port === input.targetUrlIdentity.port &&
          (url.pathname.replace(/\/$/, "") || "/") === input.targetUrlIdentity.pathname &&
          url.search === input.targetUrlIdentity.search;
      } catch {
        hrefMatches = false;
      }
    }
    if (!hrefMatches) continue;
    if (["nofollow", "ugc", "sponsored"].some((token) => rel.includes(token))) {
      sawNofollow = true;
      continue;
    }
    if (input.anchorNeedle && !text.includes(input.anchorNeedle)) {
      sawAnchorMismatch = true;
      continue;
    }
    return "strict_dofollow";
  }
  if (sawAnchorMismatch) return "anchor_mismatch";
  if (sawNofollow) return "public_nofollow";
  return "missing";
}

function stripTags(input: string) {
  return input.replace(/<[^>]+>/g, "");
}

function baseJob(): WorkerJobPayload {
  return {
    id: "job-1",
    executorType: "playwright",
    fallbackAction: "none",
    attempt: 1,
    maxAttempts: 3,
    timeoutSeconds: 180,
    project: {
      id: "project-1",
      number: "AUTO-1",
      targetUrl: "https://target.example/page"
    },
    site: {
      id: "site-1",
      domain: "forum.example",
      url: "https://forum.example",
      supportsAnchor: true,
      supportsDescription: true,
      scenarios: []
    },
    targetLink: {
      url: "https://target.example/page",
      anchor: "target",
      linkFormat: "anchor_html"
    },
    proxy: null,
    email: null
  };
}

function futureDeadline() {
  return Date.now() + 30_000;
}
