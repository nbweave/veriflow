import type { BrowserContext, BrowserContextOptions, Page } from "playwright";
import type { WorkerJobPayload } from "../api-client";
import type { BrowserContextLease, BrowserNetworkPolicyOverrides, BrowserPool } from "../browser-pool";

export interface BrowserScenarioRuntime {
  browserPool: BrowserPool;
  abortSignal?: AbortSignal;
  deadlineAt: number | (() => number);
}

export interface BrowserScenarioControls {
  readonly signal: AbortSignal;
  remainingMs(capMs?: number): number;
  throwIfAborted(): void;
  trackPage(page: Page): void;
  /** The leased context's request policy (BrowserContextLease.requestPolicy); absent only for a lease that is not
   * from BrowserPool, and a guard that needs it then refuses to install. */
  readonly requestPolicy?: (url: string) => Promise<string | null>;
}

/**
 * Runs one scenario in a fresh context leased from the process-wide browser
 * pool. The local deadline is deliberately earlier than the worker's hard
 * timeout grace so the context can be closed and drained before the callback
 * reports a timeout.
 */
export async function withPooledBrowserContext<T>(
  runtime: BrowserScenarioRuntime,
  contextOptions: BrowserContextOptions,
  run: (context: BrowserContext, controls: BrowserScenarioControls) => Promise<T>,
  networkPolicy: BrowserNetworkPolicyOverrides = {}
): Promise<T> {
  const deadline = createDeadline(runtime.abortSignal, runtime.deadlineAt);
  let lease: BrowserContextLease | null = null;
  let failure: unknown;
  let abortActiveContext: (() => void) | null = null;

  try {
    deadline.throwIfAborted();
    const requestedTimeoutMs = deadline.remainingMs();
    const acquisition = networkPolicy.controlledPrivateHost
      ? runtime.browserPool.acquireContext(contextOptions, requestedTimeoutMs, networkPolicy)
      : runtime.browserPool.acquireContext(contextOptions, requestedTimeoutMs);
    try {
      lease = await raceAgainstAbort(acquisition, deadline.signal);
    } catch (error) {
      // acquireContext cannot currently be cancelled. If capacity becomes
      // available after an external abort, immediately return that late lease.
      if (deadline.signal.aborted) {
        void acquisition.then((lateLease) => lateLease.release(deadline.signal.reason), () => undefined);
      }
      throw error;
    }

    const activeLease = lease;
    abortActiveContext = () => {
      void activeLease.release(deadline.signal.reason);
    };
    deadline.signal.addEventListener("abort", abortActiveContext, { once: true });

    const defaultTimeoutMs = deadline.remainingMs(30_000);
    activeLease.context.setDefaultTimeout(defaultTimeoutMs);
    activeLease.context.setDefaultNavigationTimeout(defaultTimeoutMs);

    const controls: BrowserScenarioControls = {
      signal: deadline.signal,
      remainingMs: deadline.remainingMs,
      throwIfAborted: deadline.throwIfAborted,
      trackPage: (page) => {
        page.on("crash", () => activeLease.markBrowserError(new Error("Playwright page crashed")));
      },
      ...(typeof activeLease.requestPolicy === "function"
        ? { requestPolicy: (url: string) => activeLease.requestPolicy!(url) }
        : {}),
    };
    return await raceAgainstAbort(run(activeLease.context, controls), deadline.signal);
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    if (abortActiveContext) deadline.signal.removeEventListener("abort", abortActiveContext);
    await lease?.release(failure);
    deadline.dispose();
  }
}

export function browserContextOptionsForSpecialJob(
  job: WorkerJobPayload,
  overrides: BrowserContextOptions = {}
): BrowserContextOptions {
  return {
    ...(job.proxy
      ? {
          proxy: {
            server: `${job.proxy.protocol}://${job.proxy.host}:${job.proxy.port}`,
            username: job.proxy.username,
            password: job.proxy.password
          }
        }
      : {}),
    ...overrides
  };
}

export function shouldArmDiagnosticTrace(job: Pick<WorkerJobPayload, "attempt" | "purpose">) {
  return job.attempt > 1 || job.purpose === "cms_publication_canary";
}

interface DeadlineHandle {
  readonly signal: AbortSignal;
  remainingMs(capMs?: number): number;
  throwIfAborted(): void;
  dispose(): void;
}

function createDeadline(externalSignal: AbortSignal | undefined, deadlineInput: number | (() => number)): DeadlineHandle {
  const controller = new AbortController();
  const abortFromExternal = () => controller.abort(externalSignal?.reason ?? new Error("Scenario aborted"));
  const deadlineAt = () => typeof deadlineInput === "function" ? deadlineInput() : deadlineInput;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const armDeadline = () => {
    const remaining = deadlineAt() - Date.now();
    if (remaining <= 0) { controller.abort(new Error("Scenario deadline exceeded")); return; }
    timer = setTimeout(armDeadline, remaining);
    timer.unref?.();
  };
  armDeadline();

  if (externalSignal?.aborted) abortFromExternal();
  else externalSignal?.addEventListener("abort", abortFromExternal, { once: true });

  const throwIfAborted = () => {
    if (!controller.signal.aborted && Date.now() >= deadlineAt()) controller.abort(new Error("Scenario deadline exceeded"));
    if (controller.signal.aborted) throw abortReason(controller.signal);
  };
  const remainingMs = (capMs = Number.POSITIVE_INFINITY) => {
    throwIfAborted();
    return Math.max(1, Math.min(capMs, deadlineAt() - Date.now()));
  };

  return {
    signal: controller.signal,
    remainingMs,
    throwIfAborted,
    dispose: () => {
      if (timer) clearTimeout(timer);
      externalSignal?.removeEventListener("abort", abortFromExternal);
    }
  };
}

function raceAgainstAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    void promise.catch(() => undefined);
    return Promise.reject(abortReason(signal));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      void promise.catch(() => undefined);
      reject(abortReason(signal));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      }
    );
  });
}

function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new Error("Scenario aborted");
}
