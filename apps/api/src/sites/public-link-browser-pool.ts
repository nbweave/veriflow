import { chromium, type Browser } from "playwright";

export interface PublicLinkBrowserPoolOptions {
  maxConcurrentVerifications?: number;
  recycleAfterVerifications?: number;
  acquireTimeoutMs?: number;
}

export interface NormalizedPublicLinkBrowserPoolOptions {
  maxConcurrentVerifications: number;
  recycleAfterVerifications: number;
  acquireTimeoutMs: number;
}

export interface PublicLinkBrowserPoolDependencies {
  launchBrowser?: () => Promise<Browser>;
}

interface PoolWaiter {
  resolve(): void;
  reject(error: Error): void;
  timer: NodeJS.Timeout;
}

/**
 * A bounded process-local Chromium pool for authoritative public-link checks.
 *
 * A worker callback used to launch a whole Chromium process and then create two
 * short-lived contexts. At production concurrency that multiplied browser
 * processes by the number of callbacks. The pool keeps context isolation while
 * amortising the expensive browser launch across many verifications.
 */
export class PublicLinkBrowserPool {
  readonly options: NormalizedPublicLinkBrowserPoolOptions;
  private readonly launchBrowser: () => Promise<Browser>;
  private readonly waiters: PoolWaiter[] = [];
  private browser: Browser | null = null;
  private launching: Promise<Browser> | null = null;
  private activeVerifications = 0;
  private completedOnCurrentBrowser = 0;
  private closing = false;

  constructor(options: PublicLinkBrowserPoolOptions = {}, dependencies: PublicLinkBrowserPoolDependencies = {}) {
    this.options = normalizePublicLinkBrowserPoolOptions(options);
    this.launchBrowser = dependencies.launchBrowser ?? (() => chromium.launch({ headless: true }));
  }

  async withBrowser<T>(operation: (browser: Browser) => Promise<T>): Promise<T> {
    await this.acquire();
    try {
      const browser = await this.getBrowser();
      return await operation(browser);
    } finally {
      this.completedOnCurrentBrowser += 1;
      this.release();
      this.recycleIfIdle();
    }
  }

  snapshot() {
    return {
      closing: this.closing,
      connected: Boolean(this.browser?.isConnected()),
      launching: Boolean(this.launching),
      activeVerifications: this.activeVerifications,
      waitingVerifications: this.waiters.length,
      completedOnCurrentBrowser: this.completedOnCurrentBrowser
    };
  }

  async close() {
    if (this.closing) return;
    this.closing = true;
    const error = new Error("Public-link browser pool is shutting down");
    for (const waiter of this.waiters.splice(0)) {
      clearTimeout(waiter.timer);
      waiter.reject(error);
    }
    const launching = this.launching;
    const browser = this.browser;
    this.browser = null;
    this.completedOnCurrentBrowser = 0;
    if (browser) await browser.close({ reason: "VeriFlow public-link verifier shutdown" }).catch(() => undefined);
    if (launching) {
      const launched = await launching.catch(() => null);
      if (launched && launched !== browser) {
        await launched.close({ reason: "VeriFlow public-link verifier shutdown" }).catch(() => undefined);
      }
    }
  }

  private async acquire() {
    if (this.closing) throw new Error("Public-link browser pool is shutting down");
    if (this.activeVerifications < this.options.maxConcurrentVerifications) {
      this.activeVerifications += 1;
      return;
    }
    await new Promise<void>((resolve, reject) => {
      const waiter: PoolWaiter = {
        resolve,
        reject,
        timer: setTimeout(() => {
          const index = this.waiters.indexOf(waiter);
          if (index >= 0) this.waiters.splice(index, 1);
          reject(new Error(`Timed out waiting for public-link browser capacity after ${this.options.acquireTimeoutMs}ms`));
        }, this.options.acquireTimeoutMs)
      };
      waiter.timer.unref?.();
      this.waiters.push(waiter);
    });
  }

  private release() {
    this.activeVerifications = Math.max(0, this.activeVerifications - 1);
    const waiter = this.waiters.shift();
    if (!waiter) return;
    clearTimeout(waiter.timer);
    this.activeVerifications += 1;
    waiter.resolve();
  }

  private async getBrowser() {
    if (this.closing) throw new Error("Public-link browser pool is shutting down");
    if (this.browser?.isConnected()) return this.browser;
    if (!this.launching) {
      const launch = this.launchBrowser();
      this.launching = launch;
      void launch.then((browser) => {
        browser.on("disconnected", () => {
          if (this.browser === browser) {
            this.browser = null;
            this.completedOnCurrentBrowser = 0;
          }
        });
      }).catch(() => undefined);
    }
    try {
      const browser = await this.launching;
      if (this.closing) {
        await browser.close({ reason: "VeriFlow public-link verifier shut down during launch" }).catch(() => undefined);
        throw new Error("Public-link browser pool is shutting down");
      }
      this.browser = browser;
      this.completedOnCurrentBrowser = 0;
      return browser;
    } finally {
      this.launching = null;
    }
  }

  private recycleIfIdle() {
    if (
      this.activeVerifications > 0 ||
      this.completedOnCurrentBrowser < this.options.recycleAfterVerifications ||
      !this.browser
    ) {
      return;
    }
    const browser = this.browser;
    this.browser = null;
    this.completedOnCurrentBrowser = 0;
    void browser.close({ reason: "VeriFlow public-link verifier recycle" }).catch(() => undefined);
  }
}

export function normalizePublicLinkBrowserPoolOptions(
  options: PublicLinkBrowserPoolOptions = {}
): NormalizedPublicLinkBrowserPoolOptions {
  return {
    maxConcurrentVerifications: positiveInteger(options.maxConcurrentVerifications, 10),
    recycleAfterVerifications: positiveInteger(options.recycleAfterVerifications, 250),
    acquireTimeoutMs: positiveInteger(options.acquireTimeoutMs, 60_000)
  };
}

function positiveInteger(value: number | undefined, fallback: number) {
  return Number.isInteger(value) && value! > 0 ? value! : fallback;
}
