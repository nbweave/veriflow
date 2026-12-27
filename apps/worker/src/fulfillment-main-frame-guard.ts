import type { BrowserContext, Page } from "playwright";
import { BrowserExecutionPreflightError } from "./browser-execution-preflight";

export const MAIN_FRAME_GUARD_MAX_REDIRECTS = 5;
export const MAIN_FRAME_GUARD_FAILED = "FULFILLMENT_NAVIGATION_GUARD_FAILED";
const REDIRECT_INVALID = "FULFILLMENT_NAVIGATION_REDIRECT_INVALID";
/** A hop whose host did not resolve: refused, but not a permanent policy stop (a first request's resolver failure is
 * not one either). */
const HOP_UNRESOLVED = "FULFILLMENT_NAVIGATION_HOP_UNRESOLVED";

export interface MainFrameGuard {
  /** True once the guard can no longer vouch for the page (its CDP session closed, or its own code failed). */
  readonly failed: boolean;
  /** Main-frame document requests refused before they were sent. */
  readonly refusals: number;
  /** Document requests of any other page of the context (popups) refused before they were sent. */
  readonly popupsBlocked: number;
}

type RequestPaused = Readonly<{ requestId: string; frameId?: string; redirectedRequestId?: string; request: Readonly<{ url: string }> }>;

const guards = new WeakMap<Page, MainFrameGuard>();
const guardedContexts = new WeakSet<BrowserContext>();

/** The guard installed on this page, if any. */
export function mainFrameGuardFor(page: Page): MainFrameGuard | undefined {
  return guards.get(page);
}

/**
 * Checks every main-frame document request of one page BEFORE Chromium sends it, including each server-side
 * redirect hop. Playwright's own routes never see a redirect hop: it continues them itself. So this runs in a
 * separate CDP session, with Fetch interception of Document requests at the request stage, where Chromium pauses the
 * first request and every hop. An allowed request continues unmodified, so the browser keeps its own TLS
 * validation, cookies, method, body and redirect semantics. A refused one fails with BlockedByClient, and the
 * forbidden destination receives nothing.
 *
 * - A main-frame request must be https on the canonical origin with no credentials, and at most `maxRedirects`
 *   hops deep. Each redirect hop also passes the lease's request policy and the caller's preflight. The first
 *   request of a navigation gets those two from the caller's Playwright page route and the context network policy.
 * - Subframe documents continue unchanged. Their hops, and subresource redirects, are constrained only by the
 *   context's safe egress proxy.
 * - A document request of any other page of the context (a popup) is aborted before it is sent, same-origin ones
 *   included. Popups never fail the task; they are counted.
 * - Not covered: prefetch, prerender and speculation rules (other targets or resource types); service workers are
 *   blocked by the pool's context option instead.
 * - Strict by design: a chain that leaves the canonical origin and returns (SSO or identity-provider bounces, www
 *   canonicalisation, tracking redirects) is refused at its first off-origin hop, and more than 5 same-origin hops
 *   per navigation are refused. There is no allowlist.
 *
 * Every refusal is a fixed code, and nothing here logs or returns a URL. Installation completes before this
 * resolves, and the caller must not navigate before that. The session is never detached and Fetch is never
 * disabled: Chromium lets a paused request go when interception ends. The guard lives until its page closes; a page
 * closed by its task ends the guard without a failure. One guarded page per context.
 */
export async function installMainFrameGuard(context: BrowserContext, page: Page, input: Readonly<{
  canonicalOrigin: string;
  assertAllowed: (url: string) => Promise<unknown>;
  requestPolicy: ((url: string) => Promise<string | null>) | undefined;
  onBlocked: (error: Error) => void;
  maxRedirects?: number;
}>): Promise<MainFrameGuard> {
  const maxRedirects = input.maxRedirects ?? MAIN_FRAME_GUARD_MAX_REDIRECTS;
  const state = { failed: false, refusals: 0, popupsBlocked: 0 };
  const guard: MainFrameGuard = Object.freeze({
    get failed() { return state.failed; },
    get refusals() { return state.refusals; },
    get popupsBlocked() { return state.popupsBlocked; },
  });
  let pageClosed = false;
  let ownerClosing = false;
  const ownerClose = typeof page.close === "function" ? page.close.bind(page) : null;
  const closePage = () => Promise.resolve().then(() => ownerClose?.({ runBeforeUnload: false })).catch(() => undefined);
  const report = () => {
    input.onBlocked(new BrowserExecutionPreflightError("POLICY_REJECTED", MAIN_FRAME_GUARD_FAILED));
    void closePage();
  };
  const fail = () => {
    if (state.failed) return;
    state.failed = true;
    report();
  };
  // The session also closes when its page closes, and Playwright may deliver either event first. A page closed by
  // its task (a CAPTCHA timeout quarantines its page, for one) ends the guard without a failure, so the task keeps
  // its own outcome; page.close is wrapped so that the guard knows of that close before the session reports it.
  // Any other session close fails at once and closes the page: without the session, Chromium no longer pauses a
  // redirect hop, so the page must not live on unguarded.
  const sessionClosed = () => {
    if (state.failed) return;
    state.failed = true;
    if (ownerClosing || pageClosed || page.isClosed()) return;
    report();
  };
  const redirectInvalid = () => new BrowserExecutionPreflightError("POLICY_REJECTED", REDIRECT_INVALID);
  try {
    const requestPolicy = input.requestPolicy;
    if (typeof requestPolicy !== "function" || guardedContexts.has(context)) throw new Error(MAIN_FRAME_GUARD_FAILED);
    guardedContexts.add(context);
    page.on("close", () => { pageClosed = true; });
    if (ownerClose) (page as { close: Page["close"] }).close = (options) => { ownerClosing = true; return ownerClose(options); };

    // Registered after the context network policy, so it runs first; fallback hands every other request on to it.
    await context.route("**/*", async (route) => {
      const request = route.request();
      if (request.resourceType() === "document") {
        let owner: Page | null = null;
        try { owner = request.frame().page(); } catch { owner = null; }
        if (owner !== page) {
          state.popupsBlocked += 1;
          await route.abort("blockedbyclient").catch(() => undefined);
          return;
        }
      }
      await route.fallback();
    });

    const session = await context.newCDPSession(page);
    const [{ targetInfo }, { frameTree }] = await Promise.all([session.send("Target.getTargetInfo"), session.send("Page.getFrameTree")]);
    const mainFrameId = targetInfo.targetId;
    if (!mainFrameId || frameTree.frame.id !== mainFrameId) throw new Error(MAIN_FRAME_GUARD_FAILED);

    // A rejected answer means Chromium already cancelled the paused request (a removed frame, a newer navigation, a
    // timeout): nothing was sent and nothing is left to decide.
    const answer = (method: "Fetch.continueRequest" | "Fetch.failRequest", requestId: string) => (method === "Fetch.continueRequest"
      ? session.send(method, { requestId })
      : session.send(method, { requestId, errorReason: "BlockedByClient" })).then(() => undefined, () => undefined);
    // Hop depth per paused main-frame request, keyed by its Fetch request id; a hop names its parent in
    // redirectedRequestId. A request without one starts a new navigation at depth 0.
    const depths = new Map<string, number>();
    const mainFrameRefusal = async (value: string, depth: number): Promise<Error | null> => {
      let target: URL;
      try { target = new URL(value); } catch { return redirectInvalid(); }
      if (!Number.isInteger(depth) || depth > maxRedirects) return redirectInvalid();
      if (target.protocol !== "https:" || target.username || target.password || target.origin !== input.canonicalOrigin) return redirectInvalid();
      if (depth === 0) return null;
      const policy = await requestPolicy(target.href);
      if (policy === "browser_request_dns_unresolved") return new BrowserExecutionPreflightError("POLICY_REJECTED", HOP_UNRESOLVED);
      if (policy !== null) return redirectInvalid();
      try { await input.assertAllowed(target.href); }
      catch (error) { return error instanceof Error ? error : redirectInvalid(); }
      return null;
    };
    const decide = async (event: RequestPaused) => {
      if (state.failed) { await answer("Fetch.failRequest", event.requestId); return; }
      let refusal: Error | null;
      try {
        // Every Document request belongs to a frame; one without a frame id cannot be placed, so nothing is trusted.
        if (typeof event.frameId !== "string" || !event.frameId) throw new Error(MAIN_FRAME_GUARD_FAILED);
        if (event.frameId !== mainFrameId) { await answer("Fetch.continueRequest", event.requestId); return; }
        const parent = event.redirectedRequestId;
        const depth = parent === undefined ? 0 : (depths.get(parent) ?? Number.NaN) + 1;
        if (parent !== undefined) depths.delete(parent);
        refusal = await mainFrameRefusal(event.request.url, depth);
        if (!refusal) depths.set(event.requestId, depth);
      } catch {
        fail();
        await answer("Fetch.failRequest", event.requestId);
        return;
      }
      if (refusal) {
        // Recorded before the request fails, so whoever the failed navigation wakes already sees why.
        state.refusals += 1;
        input.onBlocked(refusal);
        await answer("Fetch.failRequest", event.requestId);
        return;
      }
      await answer("Fetch.continueRequest", event.requestId);
    };
    session.on("close", sessionClosed);
    session.on("Fetch.requestPaused", (event) => { void decide(event); });
    await session.send("Fetch.enable", { patterns: [{ urlPattern: "*", resourceType: "Document", requestStage: "Request" }] });
  } catch {
    state.failed = true;
    await closePage();
    throw new BrowserExecutionPreflightError("POLICY_REJECTED", MAIN_FRAME_GUARD_FAILED);
  }
  guards.set(page, guard);
  return guard;
}
