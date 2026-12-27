import type { BrowserContext, Page } from "playwright";

export interface Sprint500CloseGuardOptions {
  label?: string;
  timeoutMs?: number;
  onTimeout?: (message: string) => void;
}

export interface Sprint500CloseGuardResult {
  timedOut: boolean;
}

type Closeable = {
  close: () => Promise<unknown> | unknown;
};

type ChildProcessLike = {
  killed?: boolean;
  kill: (signal?: NodeJS.Signals | number) => boolean;
};

type BrowserCloseable = Closeable & {
  process?: () => ChildProcessLike | null;
};

const DEFAULT_CLOSE_TIMEOUT_MS = 5_000;

export async function closeResourceWithDeadline(
  resource: Closeable | null | undefined,
  options: Sprint500CloseGuardOptions = {}
): Promise<Sprint500CloseGuardResult> {
  if (!resource) return { timedOut: false };
  const timeoutMs = boundedTimeout(options.timeoutMs);
  let timer: NodeJS.Timeout | undefined;
  let timedOut = false;
  await Promise.race([
    Promise.resolve()
      .then(() => resource.close())
      .catch(() => undefined),
    new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        timedOut = true;
        options.onTimeout?.(`${options.label ?? "resource"} close timed out after ${timeoutMs}ms`);
        resolve();
      }, timeoutMs);
    })
  ]);
  if (timer) clearTimeout(timer);
  return { timedOut };
}

export async function closeBrowserWithDeadline(
  browser: BrowserCloseable | null | undefined,
  options: Sprint500CloseGuardOptions = {}
): Promise<Sprint500CloseGuardResult> {
  if (!browser) return { timedOut: false };
  const result = await closeResourceWithDeadline(browser, {
    label: options.label ?? "browser",
    timeoutMs: options.timeoutMs,
    onTimeout: (message) => {
      killBrowserProcess(browser);
      options.onTimeout?.(message);
    }
  });
  return result;
}

export async function closePageWithDeadline(page: Page | null | undefined, options: Sprint500CloseGuardOptions = {}) {
  return closeResourceWithDeadline(page, { label: options.label ?? "page", timeoutMs: options.timeoutMs, onTimeout: options.onTimeout });
}

export async function closeContextWithDeadline(context: BrowserContext | null | undefined, options: Sprint500CloseGuardOptions = {}) {
  return closeResourceWithDeadline(context, { label: options.label ?? "browser context", timeoutMs: options.timeoutMs, onTimeout: options.onTimeout });
}

function killBrowserProcess(browser: { process?: () => ChildProcessLike | null }) {
  const processRef = typeof browser.process === "function" ? browser.process() : null;
  if (!processRef) return;
  tryKill(processRef, "SIGTERM");
  setTimeout(() => tryKill(processRef, "SIGKILL"), 1_000).unref();
}

function tryKill(processRef: ChildProcessLike, signal: NodeJS.Signals) {
  try {
    if (!processRef.killed) processRef.kill(signal);
  } catch {
    // best-effort shutdown only
  }
}

function boundedTimeout(input: unknown) {
  const parsed = Number(input ?? DEFAULT_CLOSE_TIMEOUT_MS);
  if (!Number.isInteger(parsed)) return DEFAULT_CLOSE_TIMEOUT_MS;
  return Math.min(30_000, Math.max(100, parsed));
}
