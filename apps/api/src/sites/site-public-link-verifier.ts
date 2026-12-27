import {
  type APIRequestContext,
  type APIResponse,
  type Browser,
  type BrowserContext
} from "playwright";
import { assertPublicStandardHttpsUrl } from "./learning-candidate-preflight";
import { isSearchResultPlacementUrl } from "./learning-placement-validation";
import {
  evaluateLearningPublicLinkEvidence,
  type LearningPublicLinkEvidence,
  type PublicLinkClassification
} from "./site-learning-public-link-verification";
import { PublicLinkBrowserPool } from "./public-link-browser-pool";

export interface PublicLinkVerificationResult {
  ok: boolean;
  classification: PublicLinkClassification;
  cooldown?: boolean;
  reason: string;
  evidence?: { finalUrl: string; httpStatus: number; canonicalUrl: string | null; robotsDirectives: string[]; matchedLinkRels: string[] };
}

export interface PublicLinkVerificationInput {
  placedUrl: string;
  targetUrl: string;
  expectedAnchor?: string | null;
}

export interface PublicLinkVerifierOptions {
  launchBrowser?: () => Promise<Browser>;
  navigationTimeoutMs?: number;
  robotsTimeoutMs?: number;
  settleMs?: number;
  includeEvidence?: boolean;
}

const defaultBrowserPool = new PublicLinkBrowserPool({
  maxConcurrentVerifications: readPositiveInteger(process.env.PUBLIC_LINK_VERIFIER_CONCURRENCY, 10),
  recycleAfterVerifications: readPositiveInteger(process.env.PUBLIC_LINK_VERIFIER_RECYCLE_AFTER, 250),
  acquireTimeoutMs: readPositiveInteger(process.env.PUBLIC_LINK_VERIFIER_ACQUIRE_TIMEOUT_MS, 60_000)
});

/**
 * GET-only public-link verification shared by delayed learning checks and
 * strict-pilot re-verification. It never submits forms, creates content, or
 * authenticates to the placement site.
 */
export async function verifyPublicLink(
  input: PublicLinkVerificationInput,
  options: PublicLinkVerifierOptions = {}
): Promise<PublicLinkVerificationResult> {
  if (isSearchResultPlacementUrl(input.placedUrl)) {
    return { ok: false, classification: "blocked", reason: "Delayed verification rejected a search-result URL" };
  }
  try {
    await assertPublicStandardHttpsUrl(input.placedUrl);
  } catch {
    return { ok: false, classification: "blocked", reason: "Delayed verification rejected a non-public HTTPS placement URL" };
  }

  const verifyWithBrowser = async (browser: Browser) => {
    // Public evidence is fail-closed across both representations. The static
    // view catches scripts that hide server-delivered restrictions, while the
    // rendered view catches restrictions added by client-side code.
    const staticResult = await verifyPublicLinkView(input, browser, options, false);
    if (!staticResult.ok) return staticResult;

    const renderedResult = await verifyPublicLinkView(input, browser, options, true);
    if (!renderedResult.ok) return renderedResult;
    return weakerPublicClassification(staticResult, renderedResult);
  };
  try {
    if (options.launchBrowser) {
      const browser = await options.launchBrowser();
      try {
        return await verifyWithBrowser(browser);
      } finally {
        await browser.close().catch(() => undefined);
      }
    }
    return await defaultBrowserPool.withBrowser(verifyWithBrowser);
  } catch (error) {
    return {
      ok: false,
      classification: "blocked",
      cooldown: true,
      reason: `Delayed verification failed: ${error instanceof Error ? error.message : String(error)}`
    };
  }
}

async function verifyPublicLinkView(
  input: PublicLinkVerificationInput,
  browser: Browser,
  options: PublicLinkVerifierOptions,
  javaScriptEnabled: boolean
): Promise<PublicLinkVerificationResult> {
  const context = await browser.newContext({ serviceWorkers: "block", javaScriptEnabled });
  try {
    await installPublicVerificationRequestGuard(context);
    const page = await context.newPage();
    const response = await page.goto(input.placedUrl, {
      waitUntil: "domcontentloaded",
      timeout: options.navigationTimeoutMs ?? 45_000
    });
    if (!response) {
      return { ok: false, classification: "blocked", cooldown: true, reason: "Delayed verification HTTP no-response" };
    }
    await page.waitForTimeout(options.settleMs ?? 750);
    const finalUrl = page.url();
    try {
      await assertPublicStandardHttpsUrl(finalUrl);
    } catch {
      return { ok: false, classification: "blocked", reason: "Delayed verification redirected to a non-public HTTPS URL" };
    }
    const pageEvidence = await page.evaluate(() => {
      const canonical = Array.from(document.querySelectorAll<HTMLLinkElement>("link[rel~='canonical'][href]"));
      return {
        links: Array.from(document.querySelectorAll<HTMLAnchorElement>("a[href]")).map((anchor) => ({
          href: anchor.href,
          rel: anchor.getAttribute("rel"),
          text: anchor.textContent
        })),
        metaRobots: Array.from(document.querySelectorAll<HTMLMetaElement>("meta[name][content]"))
          .filter((meta) => ["robots", "googlebot", "bingbot"].includes((meta.getAttribute("name") ?? "").toLowerCase()))
          .map((meta) => meta.getAttribute("content") ?? ""),
        canonicalUrl: canonical.length === 0 ? null : canonical.length === 1 ? canonical[0].href : "ambiguous-canonical"
      };
    });

    let robots: LearningPublicLinkEvidence["robots"];
    try {
      const robotsResponse = await guardedPublicGet(
        context.request,
        new URL("/robots.txt", finalUrl).toString(),
        options.robotsTimeoutMs ?? 8_000
      );
      robots = { status: robotsResponse.status(), text: robotsResponse.status() === 404 ? "" : await robotsResponse.text() };
      await robotsResponse.dispose();
    } catch (error) {
      robots = { error: error instanceof Error ? error.message : String(error) };
    }

    const headers = response.headers();
    const evaluated = evaluateLearningPublicLinkEvidence({
      placedUrl: input.placedUrl,
      finalUrl,
      targetUrl: input.targetUrl,
      expectedAnchor: input.expectedAnchor,
      httpStatus: response.status(),
      contentType: headers["content-type"] ?? "",
      xRobotsTag: headers["x-robots-tag"] ?? "",
      metaRobots: pageEvidence.metaRobots,
      canonicalUrl: pageEvidence.canonicalUrl,
      links: pageEvidence.links,
      robots
    });
    return options.includeEvidence ? { ...evaluated, evidence: { finalUrl, httpStatus: response.status(), canonicalUrl: pageEvidence.canonicalUrl, robotsDirectives: [headers["x-robots-tag"] ?? "", ...pageEvidence.metaRobots].filter(Boolean), matchedLinkRels: matchingLinkRels(pageEvidence.links, input.targetUrl) } } : evaluated;
  } finally {
    await context.close().catch(() => undefined);
  }
}

function weakerPublicClassification(
  staticResult: PublicLinkVerificationResult,
  renderedResult: PublicLinkVerificationResult
) {
  const rank: Record<PublicLinkClassification, number> = {
    blocked: 0,
    non_indexable: 1,
    public_nofollow: 2,
    strict_dofollow: 3
  };
  return rank[staticResult.classification] <= rank[renderedResult.classification]
    ? staticResult
    : renderedResult;
}

async function installPublicVerificationRequestGuard(context: BrowserContext) {
  await context.route("**/*", async (route) => {
    const request = route.request();
    if (!["GET", "HEAD"].includes(request.method().toUpperCase())) {
      await route.abort("blockedbyclient");
      return;
    }
    try {
      await assertPublicStandardHttpsUrl(request.url());
    } catch {
      await route.abort("blockedbyclient");
      return;
    }
    await route.continue();
  });
}

async function guardedPublicGet(request: APIRequestContext, initialUrl: string, timeoutMs: number): Promise<APIResponse> {
  let currentUrl = initialUrl;
  for (let redirectCount = 0; redirectCount <= 5; redirectCount += 1) {
    await assertPublicStandardHttpsUrl(currentUrl);
    const response = await request.get(currentUrl, {
      timeout: timeoutMs,
      maxRedirects: 0,
      headers: { "user-agent": "VeriFlow-Public-Placement-Verification/1.0" }
    });
    const status = response.status();
    if (status < 300 || status >= 400 || status === 304) return response;

    const location = response.headers()["location"];
    if (!location) return response;
    if (redirectCount === 5) {
      await response.dispose();
      throw new Error("robots.txt exceeded the safe redirect limit");
    }
    const nextUrl = new URL(location, currentUrl).toString();
    try {
      await assertPublicStandardHttpsUrl(nextUrl);
    } catch (error) {
      await response.dispose();
      throw error;
    }
    await response.dispose();
    currentUrl = nextUrl;
  }
  throw new Error("robots.txt exceeded the safe redirect limit");
}

function readPositiveInteger(input: string | undefined, fallback: number) {
  const value = Number(input);
  return Number.isInteger(value) && value > 0 ? value : fallback;
}
function matchingLinkRels(links: Array<{ href: string; rel?: string | null }>, target: string) { let normalized: string; try { const value = new URL(target); value.hash = ""; normalized = value.toString().replace(/\/$/u, ""); } catch { return []; } return [...new Set(links.flatMap((link) => { try { const value = new URL(link.href); value.hash = ""; if (value.toString().replace(/\/$/u, "") !== normalized) return []; return (link.rel ?? "").toLowerCase().split(/\s+/u).filter(Boolean); } catch { return []; } }))].sort(); }
