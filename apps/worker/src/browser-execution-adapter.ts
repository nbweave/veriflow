import {
  parseBrowserExecutionCommand,
  parseBrowserExecutionReceipt,
  type BrowserExecutionCommand,
  type BrowserExecutionFailureReceipt,
  type BrowserExecutionPort,
  type BrowserExecutionReceipt
} from "@veriflow/shared";
import type { BrowserPool } from "./browser-pool";
import { extractWorkerStructuredPageState } from "./browser-structured-page-state";
import {
  BrowserExecutionPreflightDeadlineError,
  BrowserExecutionPreflightError,
  isPermanentBrowserExecutionPreflightError,
  ProductionBrowserExecutionPreflight,
  type BrowserExecutionPreflight
} from "./browser-execution-preflight";
import { withPooledBrowserContext } from "./scenarios/browser-scenario-runtime";
import { installMainFrameGuard } from "./fulfillment-main-frame-guard";
import { canonicalFixtureNetworkHost, type CanonicalControlledFixture } from "./canonical-controlled-fixture";

export class WorkerBrowserExecutionAdapter implements BrowserExecutionPort {
  constructor(
    private readonly browserPool: BrowserPool,
    private readonly preflight: BrowserExecutionPreflight = new ProductionBrowserExecutionPreflight(),
    private readonly controlledFixture?: CanonicalControlledFixture,
  ) {}

  async execute(rawCommand: BrowserExecutionCommand, signal?: AbortSignal): Promise<BrowserExecutionReceipt> {
    const command = parseBrowserExecutionCommand(rawCommand);
    const started = Date.now();
    if (started >= Date.parse(command.deadlineAt)) return failure(command, started, "DEADLINE_EXCEEDED", "ABORTED");
    if (signal?.aborted) return failure(command, started, "ABORTED", "ABORTED");
    let stage: "PREFLIGHT" | "ACQUIRE" | "NAVIGATE" | "OBSERVE" = "PREFLIGHT";
    const targetUrl = new URL(command.target.path, command.target.canonicalOrigin).href;

    try {
      await this.preflight.assertAllowed(targetUrl, Date.parse(command.deadlineAt), signal);
      stage = "ACQUIRE";
      const fixtureHost = canonicalFixtureNetworkHost(command.target.canonicalOrigin, this.controlledFixture);
      return await withPooledBrowserContext({
        browserPool: this.browserPool,
        abortSignal: signal,
        deadlineAt: Date.parse(command.deadlineAt)
      }, {}, async (context, controls) => {
        stage = "NAVIGATE";
        controls.throwIfAborted();
        const page = await context.newPage();
        controls.trackPage(page);
        let navigationPolicyViolation = false;
        let navigationPreflightFailure: Error | null = null;
        let initialNavigationAuthorized = false;
        // Before anything can navigate: every main-frame request and redirect hop, and every popup, is checked
        // before it is sent (fulfillment-main-frame-guard.ts). The route below sees only first requests.
        await installMainFrameGuard(context, page, {
          canonicalOrigin: command.target.canonicalOrigin,
          assertAllowed: (url) => this.preflight.assertAllowed(url, Date.parse(command.deadlineAt), signal),
          requestPolicy: controls.requestPolicy,
          onBlocked: (error) => {
            if (error instanceof BrowserExecutionPreflightError && error.message === "FULFILLMENT_NAVIGATION_REDIRECT_INVALID") navigationPolicyViolation = true;
            else navigationPreflightFailure = error instanceof BrowserExecutionPreflightError || error instanceof BrowserExecutionPreflightDeadlineError
              ? error
              : new BrowserExecutionPolicyError();
          },
        });
        await page.route("**/*", async (route) => {
          const request = route.request();
          if (request.isNavigationRequest() && request.frame() === page.mainFrame()) {
            let requested: URL | null = null;
            try { requested = new URL(request.url()); } catch { /* blocked below */ }
            if (!requested || requested.protocol !== "https:" || requested.username || requested.password || requested.origin !== command.target.canonicalOrigin) {
              navigationPolicyViolation = true;
              await route.abort("blockedbyclient");
              return;
            }
            if (requested.href === targetUrl && !initialNavigationAuthorized) initialNavigationAuthorized = true;
            else {
              try {
                await this.preflight.assertAllowed(requested.href, Date.parse(command.deadlineAt), signal);
              } catch (error) {
                navigationPreflightFailure = error instanceof BrowserExecutionPreflightError || error instanceof BrowserExecutionPreflightDeadlineError
                  ? error
                  : new BrowserExecutionPolicyError();
                await route.abort("blockedbyclient");
                return;
              }
            }
          }
          await route.fallback();
        });
        let response;
        try {
          response = await page.goto(targetUrl, {
            waitUntil: "domcontentloaded",
            timeout: controls.remainingMs(30_000)
          });
        } catch (error) {
          if (navigationPreflightFailure) throw navigationPreflightFailure;
          if (navigationPolicyViolation) throw new BrowserExecutionPolicyError();
          throw error;
        }
        if (navigationPreflightFailure) throw navigationPreflightFailure;
        if (navigationPolicyViolation) throw new BrowserExecutionPolicyError();
        controls.throwIfAborted();

        const finalUrl = new URL(page.url());
        if (
          finalUrl.protocol !== "https:" ||
          finalUrl.username ||
          finalUrl.password ||
          finalUrl.origin !== command.target.canonicalOrigin
        ) throw new BrowserExecutionPolicyError();
        if (finalUrl.href !== targetUrl) {
          // Network redirect hops were checked by the main-frame guard before
          // they were sent. This second check also covers history.pushState/
          // replaceState, which do not emit a navigation request but still
          // change robots scope.
          await this.preflight.assertAllowed(finalUrl.href, Date.parse(command.deadlineAt), signal);
        }

        stage = "OBSERVE";
        const capturedAt = new Date().toISOString();
        const pageState = await extractWorkerStructuredPageState(page, command, capturedAt);
        controls.throwIfAborted();
        const finished = Date.now();
        return parseBrowserExecutionReceipt({
          schemaVersion: "browser-execution-receipt/v1",
          executionRef: command.executionRef,
          status: "SUCCEEDED",
          startedAt: new Date(started).toISOString(),
          finishedAt: new Date(finished).toISOString(),
          contextGeneration: command.contextGeneration,
          browserSeconds: elapsedSeconds(started, finished),
          httpStatus: response?.status() ?? null,
          pageState
        });
      }, fixtureHost ? { controlledPrivateHost: fixtureHost } : {});
    } catch (error) {
      const finished = Date.now();
      if (signal?.aborted) return failure(command, started, "ABORTED", "ABORTED", finished);
      if (error instanceof BrowserExecutionPreflightDeadlineError) return failure(command, started, "DEADLINE_EXCEEDED", "ABORTED", finished);
      if (finished >= Date.parse(command.deadlineAt)) return failure(command, started, "DEADLINE_EXCEEDED", "ABORTED", finished);
      if (error instanceof BrowserExecutionPreflightError) {
        return failure(
          command,
          started,
          isPermanentBrowserExecutionPreflightError(error) ? error.failureCode : "BROWSER_UNAVAILABLE",
          "FAILED",
          finished,
        );
      }
      if (error instanceof BrowserExecutionPolicyError) return failure(command, started, "POLICY_REJECTED", "FAILED", finished);
      return failure(command, started, stage === "PREFLIGHT" ? "POLICY_REJECTED" : stage === "ACQUIRE" ? "BROWSER_UNAVAILABLE" : "NAVIGATION_FAILED", "FAILED", finished);
    }
  }
}

/** Deterministic test adapter; it never imports or constructs a browser. */
export class InMemoryBrowserExecutionAdapter implements BrowserExecutionPort {
  readonly executions: string[] = [];

  constructor(private readonly respond: (command: BrowserExecutionCommand) => BrowserExecutionReceipt) {}

  async execute(rawCommand: BrowserExecutionCommand): Promise<BrowserExecutionReceipt> {
    const command = parseBrowserExecutionCommand(rawCommand);
    this.executions.push(command.executionRef);
    const receipt = parseBrowserExecutionReceipt(this.respond(command));
    if (receipt.executionRef !== command.executionRef || receipt.contextGeneration !== command.contextGeneration) {
      throw new Error("In-memory browser receipt does not belong to the command");
    }
    return receipt;
  }
}

class BrowserExecutionPolicyError extends Error {}

function failure(
  command: BrowserExecutionCommand,
  started: number,
  failureCode: BrowserExecutionFailureReceipt["failureCode"],
  status: BrowserExecutionFailureReceipt["status"],
  finished = Date.now()
): BrowserExecutionFailureReceipt {
  return {
    schemaVersion: "browser-execution-receipt/v1",
    executionRef: command.executionRef,
    status,
    startedAt: new Date(started).toISOString(),
    finishedAt: new Date(Math.max(started, finished)).toISOString(),
    contextGeneration: command.contextGeneration,
    browserSeconds: elapsedSeconds(started, finished),
    failureCode
  };
}

function elapsedSeconds(started: number, finished: number) {
  return Math.max(0, Math.ceil((finished - started) / 1_000));
}
