import { installSafeBrowserContextRouting } from "./browser-site-intake-analysis";
import { assertPublicCandidateUrl } from "./learning-candidate-preflight";
import type { RegisteredProfileReverificationPreparation } from "./registered-profile-public-reverification";

type Browser = { newContext(options: Record<string, unknown>): Promise<Context>; close(): Promise<void> };
type Context = { newPage(): Promise<Page>; route(pattern: string, handler: (route: unknown) => Promise<void>): Promise<unknown>; close(): Promise<void> };
type Locator = { evaluate<T>(callback: (element: Element, arg: string) => T, arg: string): Promise<T>; waitFor(options: Record<string, unknown>): Promise<void> };
type Page = { goto(url: string, options: Record<string, unknown>): Promise<{ status(): number } | null>; locator(selector: string): Locator; waitForTimeout(timeout: number): Promise<void>; url(): string; close(): Promise<void> };

export interface RegisteredProfilePublicObservation {
  observedUrl: string;
  observedAt: string;
  httpStatus: number;
  targetUrlVisible: boolean;
  visibleTargetLinkCount: number;
  visibleTargetText: boolean;
}

export type RegisteredProfilePublicReverificationResult =
  | { observation: RegisteredProfilePublicObservation; reason: null }
  | { observation: null; reason: "invalid" | "http_status" | "navigation_timeout" | "navigation_error" | "redirect_cross_origin" };

export interface BrowserRegisteredProfilePublicReverifier {
  observe(preparation: RegisteredProfileReverificationPreparation): Promise<RegisteredProfilePublicReverificationResult>;
  close(): Promise<void>;
}

/**
 * Fresh anonymous browser contexts only.  The request guard blocks every
 * non-GET/HEAD request before dispatch, and this observer contains no form,
 * login, registration, CAPTCHA, queue, or placement capability.
 */
export async function createBrowserRegisteredProfilePublicReverifier(options: {
  timeoutMs: number;
  settleMs: number;
}): Promise<BrowserRegisteredProfilePublicReverifier> {
  const { chromium } = await importPlaywright();
  const browser = await chromium.launch({ headless: true, timeout: options.timeoutMs + 5_000 });
  return {
    async observe(preparation) {
      let context: Context | undefined;
      let page: Page | undefined;
      try {
        try {
          await assertPublicCandidateUrl(preparation.profileUrl);
        } catch {
          return { observation: null, reason: "invalid" };
        }
        const freshContext = await browser.newContext({
          userAgent: "VeriFlow registered profile public reverifier/1.0",
          viewport: { width: 1440, height: 1100 },
          ignoreHTTPSErrors: true,
          serviceWorkers: "block"
        });
        context = freshContext;
        await installSafeBrowserContextRouting(freshContext as never);
        page = await freshContext.newPage();
        let response: { status(): number } | null;
        try {
          response = await page.goto(preparation.profileUrl, { waitUntil: "domcontentloaded", timeout: options.timeoutMs });
        } catch (error) {
          return { observation: null, reason: classifyNavigationFailure(error) };
        }
        if (!response) return { observation: null, reason: "navigation_error" };
        if (response.status() >= 400) return { observation: null, reason: "http_status" };
        if (!sameHostname(preparation.profileUrl, page.url())) return { observation: null, reason: "redirect_cross_origin" };

        const body = page.locator("body");
        try {
          await body.waitFor({ state: "attached", timeout: Math.min(options.timeoutMs, 3_000) });
          if (options.settleMs > 0) await page.waitForTimeout(options.settleMs);
          const evidence = await body.evaluate(inspectRegisteredProfileDocumentInBrowser, preparation.targetUrl);
          return {
            observation: {
              observedUrl: page.url(),
              observedAt: new Date().toISOString(),
              httpStatus: response.status(),
              ...evidence
            },
            reason: null
          };
        } catch (error) {
          return { observation: null, reason: classifyNavigationFailure(error) };
        }
      } catch (error) {
        return { observation: null, reason: classifyNavigationFailure(error) };
      } finally {
        await page?.close().catch(() => undefined);
        await context?.close().catch(() => undefined);
      }
    },
    async close() { await browser.close().catch(() => undefined); }
  };
}

export function classifyNavigationFailure(error: unknown): "navigation_timeout" | "navigation_error" {
  const message = error instanceof Error ? error.message : String(error);
  return /\btimeout\b|timed out|deadline exceeded/i.test(message) ? "navigation_timeout" : "navigation_error";
}

/**
 * Static source prevents tsx/esbuild's Node-only __name helper from being
 * serialized into Chromium.  It returns only booleans and capped counts;
 * neither HTML, selector, target URL nor link text leaves the browser realm.
 */
const REGISTERED_PROFILE_DOCUMENT_INSPECTOR_SOURCE = String.raw`
function(root, targetUrl) {
  const canonical = (value, base) => {
    try {
      const url = new URL(value, base);
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return null;
      url.hash = '';
      return url.toString();
    } catch { return null; }
  };
  const target = canonical(targetUrl, location.href);
  if (!target) return { targetUrlVisible: false, visibleTargetLinkCount: 0, visibleTargetText: false };
  const visible = (element) => {
    const style = window.getComputedStyle(element);
    if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) return false;
    const rect = element.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  };
  const links = Array.from(root.querySelectorAll('a[href]'))
    .filter(visible)
    .filter((anchor) => canonical(anchor.href, location.href) === target);
  const plain = (root.innerText || '').replace(/\s+/g, ' ');
  const visibleTargetText = plain.includes(target);
  return {
    targetUrlVisible: links.length > 0 || visibleTargetText,
    visibleTargetLinkCount: Math.min(links.length, 10000),
    visibleTargetText
  };
}
`;

export const inspectRegisteredProfileDocumentInBrowser = new Function(
  `return (${REGISTERED_PROFILE_DOCUMENT_INSPECTOR_SOURCE});`
)() as (element: Element, targetUrl: string) => {
  targetUrlVisible: boolean;
  visibleTargetLinkCount: number;
  visibleTargetText: boolean;
};

function sameHostname(left: string, right: string) {
  try {
    return new URL(left).hostname.toLowerCase() === new URL(right).hostname.toLowerCase();
  } catch {
    return false;
  }
}

async function importPlaywright() {
  return import("playwright");
}
