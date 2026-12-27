import { chromium, type Browser, type BrowserContext, type BrowserContextOptions, type LaunchOptions } from "playwright";
import { installBrowserNetworkPolicy, publicRequestFailure } from "./browser-network-policy";
import { startSafeEgressProxy, type SafeEgressProxy } from "./safe-egress-proxy";

export interface BrowserPoolOptions {
  maxBrowsers?: number;
  maxContextsPerBrowser?: number;
  recycleAfterContexts?: number;
  recycleAfterBrowserErrors?: number;
  acquireTimeoutMs?: number;
  launchTimeoutMs?: number;
  releaseTimeoutMs?: number;
  shutdownGraceMs?: number;
  controlledPrivateHosts?: string[];
  canonicalControlledFixture?: { origin: string; hostname: string; ipv4: string };
}

export interface NormalizedBrowserPoolOptions {
  maxBrowsers: number;
  maxContextsPerBrowser: number;
  recycleAfterContexts: number;
  recycleAfterBrowserErrors: number;
  acquireTimeoutMs: number;
  launchTimeoutMs: number;
  releaseTimeoutMs: number;
  shutdownGraceMs: number;
  controlledPrivateHosts: string[];
  canonicalControlledFixture?: { origin: string; hostname: string; ipv4: string };
}

export interface BrowserNetworkPolicyOverrides {
  controlledPrivateHost?: string;
}

export interface BrowserContextLease {
  readonly context: BrowserContext;
  readonly browserId: number;
  /** The context's own request policy (publicRequestFailure with this lease's exact parameters), for checks the
   * context route cannot make itself: Playwright routes never see a redirect hop. BrowserPool provides it on every
   * lease; it is optional only so that existing test doubles compile, and a guard that needs it refuses to install
   * without it. */
  requestPolicy?(url: string): Promise<string | null>;
  markBrowserError(error?: unknown): void;
  release(error?: unknown): Promise<void>;
}

interface BrowserSlot {
  id: number;
  browser: Browser;
  activeContexts: number;
  contextsCreated: number;
  browserErrors: number;
  retiring: boolean;
  closing: boolean;
  disconnected: boolean;
}

interface BrowserPoolDependencies {
  launchBrowser?: (options: LaunchOptions) => Promise<Browser>;
  now?: () => number;
  startEgressProxy?: typeof startSafeEgressProxy;
}

export class BrowserPool {
  readonly options: NormalizedBrowserPoolOptions;
  private readonly launchBrowser: (options: LaunchOptions) => Promise<Browser>;
  private readonly now: () => number;
  private readonly startEgressProxy: typeof startSafeEgressProxy;
  private readonly controlledPrivateHosts: ReadonlySet<string>;
  private readonly canonicalControlledFixture?: { origin: string; hostname: string; ipv4: string };
  private readonly slots = new Set<BrowserSlot>();
  private readonly waiters = new Set<() => void>();
  private launching = 0;
  private nextBrowserId = 1;
  private closing = false;

  constructor(options: BrowserPoolOptions = {}, dependencies: BrowserPoolDependencies = {}) {
    this.options = normalizeBrowserPoolOptions(options);
    this.controlledPrivateHosts = new Set(this.options.controlledPrivateHosts);
    this.canonicalControlledFixture = this.options.canonicalControlledFixture;
    this.launchBrowser = dependencies.launchBrowser ?? ((launchOptions) => chromium.launch(launchOptions));
    this.now = dependencies.now ?? Date.now;
    this.startEgressProxy = dependencies.startEgressProxy ?? startSafeEgressProxy;
  }

  async acquireContext(
    contextOptions: BrowserContextOptions = {},
    requestedTimeoutMs = this.options.acquireTimeoutMs,
    networkPolicy: BrowserNetworkPolicyOverrides = {}
  ): Promise<BrowserContextLease> {
    const controlledPrivateHosts = this.authorizedControlledPrivateHosts(networkPolicy.controlledPrivateHost);
    if (controlledPrivateHosts.size && contextOptions.proxy) {
      throw new Error("Controlled private browser fixtures cannot be used through an upstream proxy");
    }
    const acquireTimeoutMs = Math.max(1, Math.min(this.options.acquireTimeoutMs, requestedTimeoutMs));
    const deadlineAt = this.now() + acquireTimeoutMs;
    let lastError: unknown;

    while (this.now() < deadlineAt) {
      if (this.closing) throw new Error("Browser pool is shutting down");
      const slot = this.availableSlot();
      if (slot) {
        try {
          return await this.createLease(slot, contextOptions, controlledPrivateHosts);
        } catch (error) {
          lastError = error;
          continue;
        }
      }
      if (this.slots.size + this.launching < this.options.maxBrowsers) {
        try {
          await this.launchSlot();
        } catch (error) {
          lastError = error;
          await delay(Math.min(250, Math.max(1, deadlineAt - this.now())));
        }
        continue;
      }
      await this.waitForCapacity(deadlineAt);
    }

    const suffix = lastError instanceof Error ? `: ${lastError.message}` : "";
    throw new Error(`Timed out acquiring an isolated browser context after ${acquireTimeoutMs}ms${suffix}`);
  }

  async close(graceMs = this.options.shutdownGraceMs) {
    if (this.closing) return;
    this.closing = true;
    this.signalCapacity();
    const deadlineAt = this.now() + Math.max(0, graceMs);
    while ((this.activeContextCount() > 0 || this.launching > 0) && this.now() < deadlineAt) {
      await this.waitForCapacity(deadlineAt).catch(() => undefined);
    }
    const browsers = Array.from(this.slots, (slot) => slot.browser);
    await Promise.all(browsers.map((browser) => settleCleanup(
      browser.close({ reason: "VeriFlow worker shutdown" }),
      this.options.releaseTimeoutMs,
      "Browser close",
    )));
    this.slots.clear();
    this.signalCapacity();
  }

  snapshot() {
    return {
      closing: this.closing,
      browsers: this.slots.size,
      launching: this.launching,
      activeContexts: this.activeContextCount(),
      slots: Array.from(this.slots, (slot) => ({
        id: slot.id,
        activeContexts: slot.activeContexts,
        contextsCreated: slot.contextsCreated,
        browserErrors: slot.browserErrors,
        retiring: slot.retiring,
        closing: slot.closing,
        disconnected: slot.disconnected
      }))
    };
  }

  private availableSlot() {
    return Array.from(this.slots)
      .filter(
        (slot) =>
          !slot.retiring &&
          !slot.disconnected &&
          slot.browser.isConnected() &&
          slot.activeContexts < this.options.maxContextsPerBrowser &&
          slot.contextsCreated < this.options.recycleAfterContexts
      )
      .sort((left, right) => left.activeContexts - right.activeContexts || left.contextsCreated - right.contextsCreated)[0];
  }

  private async launchSlot() {
    this.launching += 1;
    try {
      const browser = await this.launchBrowser({
        headless: true,
        chromiumSandbox: true,
        timeout: this.options.launchTimeoutMs,
        args: [
          "--disable-quic",
          "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
          ...(this.canonicalControlledFixture ? ["--use-system-ca"] : [])
        ]
      });
      if (this.closing) {
        await settleCleanup(
          browser.close({ reason: "Browser pool shut down during launch" }),
          this.options.releaseTimeoutMs,
          "Browser close",
        );
        throw new Error("Browser pool is shutting down");
      }
      const slot: BrowserSlot = {
        id: this.nextBrowserId++,
        browser,
        activeContexts: 0,
        contextsCreated: 0,
        browserErrors: 0,
        retiring: false,
        closing: false,
        disconnected: false
      };
      this.slots.add(slot);
      browser.on("disconnected", () => {
        slot.disconnected = true;
        slot.retiring = true;
        // A disconnected browser no longer counts toward the process limit;
        // its outstanding context leases will fail and clean themselves up.
        this.slots.delete(slot);
        this.signalCapacity();
      });
    } finally {
      this.launching -= 1;
      this.signalCapacity();
    }
  }

  private async createLease(
    slot: BrowserSlot,
    contextOptions: BrowserContextOptions,
    controlledPrivateHosts: ReadonlySet<string>
  ): Promise<BrowserContextLease> {
    slot.activeContexts += 1;
    let context: BrowserContext | undefined;
    let safeProxy: SafeEgressProxy | null = null;
    const pinnedFixture = this.canonicalControlledFixture
      && controlledPrivateHosts.has(this.canonicalControlledFixture.hostname)
      ? this.canonicalControlledFixture
      : undefined;
    try {
      safeProxy = controlledPrivateHosts.size
        ? pinnedFixture
          ? await this.startEgressProxy(contextOptions.proxy, undefined, controlledPrivateHosts, pinnedFixture)
          : await this.startEgressProxy(contextOptions.proxy, undefined, controlledPrivateHosts)
        : await this.startEgressProxy(contextOptions.proxy);
      context = await slot.browser.newContext({
        ...contextOptions,
        acceptDownloads: false,
        serviceWorkers: "block",
        proxy: { server: safeProxy.server, bypass: "" }
      });
      if (controlledPrivateHosts.size) await installBrowserNetworkPolicy(context, undefined, controlledPrivateHosts, pinnedFixture);
      else await installBrowserNetworkPolicy(context);
      slot.contextsCreated += 1;
      if (slot.contextsCreated >= this.options.recycleAfterContexts) slot.retiring = true;
    } catch (error) {
      let cleanupError: unknown;
      if (context) {
        cleanupError = await settleCleanup(
          context.close({ reason: "Browser context setup failed" }),
          this.options.releaseTimeoutMs,
          "Browser context close",
        );
      }
      if (safeProxy) {
        const proxyCleanupError = await settleCleanup(safeProxy.close(), this.options.releaseTimeoutMs, "Safe egress proxy close");
        cleanupError ??= proxyCleanupError;
      }
      slot.activeContexts -= 1;
      this.recordBrowserError(slot, error);
      if (cleanupError) slot.retiring = true;
      this.closeRetiredSlotIfIdle(slot);
      this.signalCapacity();
      throw error;
    }
    if (!context) throw new Error("Browser context was not created");

    let releasePromise: Promise<void> | null = null;
    let markedBrowserError: unknown;
    return {
      context,
      browserId: slot.id,
      // Exactly the context route's rule (installBrowserNetworkPolicy above): the same controlled hosts and pin.
      requestPolicy: (url) => controlledPrivateHosts.size
        ? publicRequestFailure(url, undefined, controlledPrivateHosts, pinnedFixture)
        : publicRequestFailure(url),
      markBrowserError: (error) => {
        markedBrowserError = error ?? new Error("Browser context reported an infrastructure failure");
      },
      release: (error) => {
        if (releasePromise) return releasePromise;
        releasePromise = (async () => {
          let closeError: unknown;
          // Playwright 1.59+ exposes isClosed(). Avoid treating an already
          // closed job context as a browser infrastructure failure: at high
          // concurrency a timeout/abort can close it before the lease's
          // idempotent release path runs.
          if (!context.isClosed()) {
            closeError = await settleCleanup(
              context.close({ reason: "VeriFlow job context released" }),
              this.options.releaseTimeoutMs,
              "Browser context close",
            );
          }
          const proxyCloseError = await settleCleanup(
            safeProxy.close(),
            this.options.releaseTimeoutMs,
            "Safe egress proxy close",
          );
          slot.activeContexts = Math.max(0, slot.activeContexts - 1);
          closeError ??= proxyCloseError;
          const browserError = markedBrowserError ?? (isBrowserInfrastructureError(error) ? error : undefined) ?? closeError;
          if (browserError) {
            this.recordBrowserError(slot, browserError);
            // Failed isolation cleanup makes this browser unsafe to reuse even
            // when the normal browser-error recycle threshold is greater than one.
            slot.retiring = true;
          }
          this.closeRetiredSlotIfIdle(slot);
          this.signalCapacity();
        })();
        return releasePromise;
      }
    };
  }

  private authorizedControlledPrivateHosts(requestedHost?: string): ReadonlySet<string> {
    if (!requestedHost) return new Set();
    const hostname = normalizeControlledPrivateHost(requestedHost);
    if (!this.controlledPrivateHosts.has(hostname)) {
      throw new Error(`Controlled private browser host is not allowlisted: ${hostname}`);
    }
    return new Set([hostname]);
  }

  private recordBrowserError(slot: BrowserSlot, _error: unknown) {
    slot.browserErrors += 1;
    if (slot.browserErrors >= this.options.recycleAfterBrowserErrors) slot.retiring = true;
  }

  private closeRetiredSlotIfIdle(slot: BrowserSlot) {
    if (!slot.retiring || slot.closing || slot.activeContexts > 0 || !this.slots.has(slot)) return;
    slot.closing = true;
    const close = slot.browser.close({ reason: "VeriFlow browser pool recycle" });
    void close.then(
      () => this.forgetSlot(slot),
      () => undefined,
    );
    void settleCleanup(
      close,
      this.options.releaseTimeoutMs,
      "Browser close",
    );
  }

  private forgetSlot(slot: BrowserSlot) {
    if (!this.slots.delete(slot)) return;
    this.signalCapacity();
  }

  private activeContextCount() {
    return Array.from(this.slots).reduce((total, slot) => total + slot.activeContexts, 0);
  }

  private waitForCapacity(deadlineAt: number) {
    return new Promise<void>((resolve, reject) => {
      const remainingMs = deadlineAt - this.now();
      if (remainingMs <= 0) {
        reject(new Error("Browser pool capacity wait timed out"));
        return;
      }
      let timer: NodeJS.Timeout;
      const wake = () => {
        clearTimeout(timer);
        this.waiters.delete(wake);
        resolve();
      };
      timer = setTimeout(() => {
        this.waiters.delete(wake);
        reject(new Error("Browser pool capacity wait timed out"));
      }, remainingMs);
      timer.unref?.();
      this.waiters.add(wake);
    });
  }

  private signalCapacity() {
    const waiters = Array.from(this.waiters);
    this.waiters.clear();
    for (const wake of waiters) wake();
  }
}

export function normalizeBrowserPoolOptions(options: BrowserPoolOptions = {}): NormalizedBrowserPoolOptions {
  return {
    maxBrowsers: positiveInteger(options.maxBrowsers, 2),
    maxContextsPerBrowser: positiveInteger(options.maxContextsPerBrowser, 10),
    recycleAfterContexts: positiveInteger(options.recycleAfterContexts, 100),
    recycleAfterBrowserErrors: positiveInteger(options.recycleAfterBrowserErrors, 3),
    acquireTimeoutMs: positiveInteger(options.acquireTimeoutMs, 45_000),
    launchTimeoutMs: positiveInteger(options.launchTimeoutMs, 30_000),
    releaseTimeoutMs: positiveInteger(options.releaseTimeoutMs, 5_000),
    shutdownGraceMs: nonNegativeInteger(options.shutdownGraceMs, 15 * 60_000),
    controlledPrivateHosts: [...new Set((options.controlledPrivateHosts ?? []).map(normalizeControlledPrivateHost))].sort(),
    canonicalControlledFixture: options.canonicalControlledFixture
  };
}

export function normalizeControlledPrivateHost(value: string) {
  const hostname = value.trim().toLowerCase().replace(/\.$/u, "");
  const labels = hostname.split(".");
  const validLabels = hostname.length <= 253
    && labels.length >= 2
    && labels.at(-1) === "test"
    && labels.every((label) => label.length >= 1
      && label.length <= 63
      && /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/u.test(label));
  if (!validLabels) {
    throw new Error("WORKER_CONTROLLED_PRIVATE_HOSTS accepts only exact reserved .test hostnames");
  }
  return hostname;
}

/**
 * Fixed-message errors whose underlying failure this classifier already recognized as browser infrastructure. Only
 * membership is kept: nothing is attached to the error (no property, symbol or cause), so the raw failure text stays
 * private while lease release still retires the browser exactly as it would have for the raw failure.
 */
const classifiedBrowserInfrastructureErrors = new WeakSet<Error>();

/** Marks `error` as standing for a failure that {@link isBrowserInfrastructureError} recognized; returns it unchanged. */
export function markBrowserInfrastructureError<T extends Error>(error: T): T {
  classifiedBrowserInfrastructureErrors.add(error);
  return error;
}

export function isBrowserInfrastructureError(error: unknown) {
  if (error instanceof Error && classifiedBrowserInfrastructureErrors.has(error)) return true;
  const message = error instanceof Error ? error.message : String(error ?? "");
  return /browser has been closed|browser.*disconnected|target page, context or browser has been closed|page crashed|browser process|protocol error|connection closed|econnreset|epipe/i.test(
    message
  );
}

function positiveInteger(value: number | undefined, fallback: number) {
  return Number.isInteger(value) && value! > 0 ? value! : fallback;
}

function nonNegativeInteger(value: number | undefined, fallback: number) {
  return Number.isInteger(value) && value! >= 0 ? value! : fallback;
}

function delay(ms: number) {
  return new Promise<void>((resolve) => setTimeout(resolve, ms));
}

async function settleCleanup(promise: Promise<unknown>, timeoutMs: number, label: string): Promise<unknown> {
  let timer: NodeJS.Timeout | undefined;
  const outcome = promise.then(
    () => undefined,
    (error) => error,
  );
  const timeout = new Promise<Error>((resolve) => {
    timer = setTimeout(() => resolve(new Error(`${label} timed out after ${timeoutMs}ms`)), timeoutMs);
    timer.unref?.();
  });
  try {
    return await Promise.race([outcome, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
