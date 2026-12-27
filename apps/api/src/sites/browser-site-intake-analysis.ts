import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { relative, resolve } from "node:path";
import { defaultArtifactRoot } from "../artifacts/artifact-paths";
import { analyzeSiteIntakeCandidate, type SiteIntakeAnalysisResult } from "./site-intake-analysis";
import { assertPublicCandidateUrl } from "./learning-candidate-preflight";
import {
  runGenericRegistrationExplorer,
  serializeGenericRegistrationExplorerHeader,
  type GenericRegistrationExplorerObservation
} from "./generic-registration-discovery-explorer";

type Browser = {
  newContext(options: Record<string, unknown>): Promise<BrowserContext>;
  close(): Promise<void>;
};

type SafeCdpRequestPaused = {
  requestId: string;
  request: { method: string; url: string };
};

type SafeCdpSession = {
  send(method: string, params?: Record<string, unknown>): Promise<unknown>;
  on(event: string, handler: (payload: SafeCdpRequestPaused) => void): unknown;
};

export type SafeBrowserRoutingContext = {
  newPage(): Promise<Page>;
  newCDPSession(page: any): Promise<SafeCdpSession>;
  route(pattern: string, handler: (route: SafeRoute) => Promise<void>): Promise<void>;
  tracing?: {
    start(options: Record<string, unknown>): Promise<void>;
    stop(options: Record<string, unknown>): Promise<void>;
  };
  close(): Promise<void>;
};

type BrowserContext = SafeBrowserRoutingContext;

type SafeRoute = {
  request(): { method(): string; url(): string; resourceType(): string };
  continue(): Promise<void>;
  abort(errorCode?: string): Promise<void>;
};

type Locator = {
  waitFor(options: Record<string, unknown>): Promise<void>;
  count(): Promise<number>;
  nth(index: number): Locator;
  evaluate<T>(callback: (element: Element) => T): Promise<T>;
  click(options: Record<string, unknown>): Promise<void>;
};

type Page = {
  goto(url: string, options: Record<string, unknown>): Promise<{ status(): number } | null>;
  locator(selector: string): Locator;
  waitForLoadState(state: string, options: Record<string, unknown>): Promise<void>;
  waitForTimeout(timeoutMs: number): Promise<void>;
  content(): Promise<string>;
  title(): Promise<string>;
  screenshot(options: Record<string, unknown>): Promise<Buffer>;
  url(): string;
  evaluate<T>(callback: () => T): Promise<T>;
  close(): Promise<void>;
};

export interface BrowserSiteIntakeAnalyzerOptions {
  timeoutMs: number;
  settleMs: number;
  maxEntryLinksToFetch: number;
  followAgreementForms?: boolean;
  /** Explicit opt-in: this performs one guarded UI click and is not GET-only. */
  revealSignupModals?: boolean;
  /** Must remain enabled for intake/preflight. */
  strictGetOnly?: boolean;
  /** Maximum rendered HTML retained per response. */
  maxHtmlBytes?: number;
  /** Optional read-only artifacts for operator diagnostics. */
  artifacts?: BrowserSiteIntakeArtifactOptions;
  /** Optional trusted outbound proxy. Credentials remain separate from the server URL. */
  proxy?: {
    server: string;
    username?: string;
    password?: string;
  };
}

export interface BrowserSiteIntakeArtifactOptions {
  enabled: boolean;
  rootDir?: string;
  prefix?: string;
  screenshot?: boolean;
  trace?: boolean;
}

export interface BrowserSiteIntakeAnalyzer {
  analyze(url: string): Promise<SiteIntakeAnalysisResult>;
  close(): Promise<void>;
}

export interface SignupRevealControl {
  tagName: string;
  role?: string | null;
  type?: string | null;
  text?: string | null;
  href?: string | null;
  insideForm: boolean;
  associatedForm?: boolean;
  submitAttributes?: boolean;
  disabled: boolean;
  ariaDisabled?: string | null;
  visible: boolean;
}

interface BrowserIntakeArtifacts {
  screenshotPath?: string;
  tracePath?: string;
}

const SAFE_SIGNUP_REVEAL_LABELS = new Set([
  "sign up",
  "signup",
  "register",
  "register now",
  "create account",
  "create an account",
  "join now",
  "регистрация",
  "зарегистрироваться",
  "создать аккаунт",
  "criar conta",
  "crear cuenta",
  "crear una cuenta",
  "registrarse",
  "registrieren",
  "konto erstellen",
  "s'inscrire",
  "créer un compte",
  "registrati",
  "crea account",
  "kayıt ol",
  "üye ol",
  "注册",
  "註冊",
  "新規登録",
  "회원가입"
]);

export async function createBrowserSiteIntakeAnalyzer(options: BrowserSiteIntakeAnalyzerOptions): Promise<BrowserSiteIntakeAnalyzer> {
  if (options.strictGetOnly === false) throw new Error("Browser site-intake requires strict GET/HEAD-only mode");
  const { chromium } = await importPlaywright();
  const browser = await chromium.launch({
    headless: true,
    timeout: options.timeoutMs + 5_000,
    ...(options.proxy ? { proxy: options.proxy } : {})
  });
  return {
    async analyze(url: string) {
      return analyzeSiteIntakeCandidate(url, {
        timeoutMs: options.timeoutMs,
        maxEntryLinksToFetch: options.maxEntryLinksToFetch,
        followAgreementForms: false,
        trustedBrowserEvidence: true,
        fetchImpl: createBrowserFetch(browser, options)
      });
    },
    async close() {
      await closeQuietly(browser);
    }
  };
}

export function createBrowserFetch(browser: Browser, options: BrowserSiteIntakeAnalyzerOptions): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method ?? "GET").toString().toUpperCase();
    if (method !== "GET" && method !== "HEAD") {
      throw new Error(`Browser site-intake blocked unsafe method ${method}`);
    }

    let context: BrowserContext | undefined;
    let page: Page | undefined;
    let blockAllRequests = false;
    let traceStarted = false;
    let artifacts: BrowserIntakeArtifacts = {};
    let initialSnapshot: { url: string; status: number; html: string; pageTitle?: string } | undefined;
    try {
      context = await browser.newContext({
        userAgent: "VeriFlow MVP4 browser site-intake analyzer/1.0",
        viewport: { width: 1440, height: 1100 },
        ignoreHTTPSErrors: true,
        serviceWorkers: "block"
      });
      await installSafeBrowserContextRouting(context, () => blockAllRequests);
      if (shouldCaptureTrace(options) && context.tracing) {
        await context.tracing.start({ screenshots: true, snapshots: true, sources: false });
        traceStarted = true;
      }
      const openedPage = await withTimeout(context.newPage(), Math.min(options.timeoutMs, 5_000), `Browser intake page open timeout after ${options.timeoutMs}ms`);
      page = openedPage;
      return await withPageTimeout(openedPage, options, async () => {
        let response: { status(): number } | null | undefined;
        let initialNavigationError: unknown;
        try {
          response = await openedPage.goto(url, {
            waitUntil: "domcontentloaded",
            timeout: initialBrowserIntakeNavigationTimeoutMs(method, options)
          });
          await waitForRenderedBody(openedPage, options);
          let renderedHtml = await openedPage.content();
          if (method === "GET" && options.revealSignupModals === true && shouldAttemptSignupModalReveal(renderedHtml)) {
            await revealSignupModal(openedPage, options);
            renderedHtml = await openedPage.content();
          }
          initialSnapshot = {
            url: openedPage.url(),
            status: response?.status() ?? 200,
            html: renderedHtml.slice(0, options.maxHtmlBytes ?? 2_000_000),
            pageTitle: await safePageTitle(openedPage)
          };
        } catch (error) {
          if (method !== "GET") throw error;
          initialNavigationError = error;
        }
        const explorer = method === "GET"
          ? await runGenericRegistrationExplorer(openedPage, {
            timeoutMs: options.timeoutMs,
            settleMs: options.settleMs,
            nodeTimeoutMs: Math.min(options.timeoutMs, 4_000),
            maxDepth: 3,
            maxNodes: Math.max(8, (options.maxEntryLinksToFetch ?? 3) * 6),
            maxActionsPerNode: Math.max(4, options.maxEntryLinksToFetch ?? 3),
            startUrl: url,
            skipStartUrlNode: Boolean(initialNavigationError),
            reuseStartPage: !initialNavigationError,
            stopAfterFirstExecutable: true
          }).catch(() => undefined)
          : undefined;
        if (initialNavigationError && !explorer?.selectedHtml) throw initialNavigationError;
        const html = (explorer?.selectedHtml ?? await openedPage.content()).slice(0, options.maxHtmlBytes ?? 2_000_000);
        artifacts = {
          ...artifacts,
          ...(await captureBrowserIntakeScreenshot(openedPage, options, url, "after-render"))
        };
        if (context && traceStarted) {
          artifacts = {
            ...artifacts,
            ...(await stopBrowserIntakeTrace(context, options, url, "trace"))
          };
          traceStarted = false;
        }
        // The proof runs only after the immutable report snapshot is captured.
        // Keep every subsequent network request blocked and dispose the whole
        // browser context so handler side effects cannot leak to another URL.
        blockAllRequests = true;
        const termsSubmitToggleVerified = method === "GET" && await verifyTermsSubmitToggle(openedPage);
        return createRenderedResponse({
          url: explorer?.selectedUrl ?? openedPage.url(),
          status: response?.status() ?? 200,
          html,
          termsSubmitToggleVerified,
          pageTitle: await safePageTitle(openedPage),
          artifacts,
          registrationExplorer: explorer?.observation
        });
      });
    } catch (error) {
      if (page) {
        artifacts = {
          ...artifacts,
          ...(await captureBrowserIntakeScreenshot(page, options, url, "error"))
        };
      }
      if (context && traceStarted) {
        artifacts = {
          ...artifacts,
          ...(await stopBrowserIntakeTrace(context, options, url, "error-trace"))
        };
        traceStarted = false;
      }
      return createRenderedResponse({
        url: initialSnapshot?.url ?? page?.url() ?? url,
        status: initialSnapshot?.status ?? 599,
        html: initialSnapshot?.html ?? (page ? await safePageContent(page, error) : createDiagnosticHtml(error)),
        pageTitle: initialSnapshot?.pageTitle ?? (page ? await safePageTitle(page) : undefined),
        errorMessage: sanitizeBrowserIntakeMessage(error),
        artifacts
      });
    } finally {
      if (context?.tracing && traceStarted) await context.tracing.stop({}).catch(() => undefined);
      if (context) await closeQuietly(context);
      else if (page) await closeQuietly(page);
    }
  }) as typeof fetch;
}

function initialBrowserIntakeNavigationTimeoutMs(method: string, options: BrowserSiteIntakeAnalyzerOptions) {
  if (method !== "GET") return options.timeoutMs;
  return Math.min(options.timeoutMs, 8_000);
}

/** CDP pauses every request, including redirect hops, before network dispatch. */
export async function installSafeBrowserPageRouting(context: Pick<SafeBrowserRoutingContext, "newCDPSession">, page: any) {
  const session = await context.newCDPSession(page);
  await session.send("Fetch.enable", { patterns: [{ urlPattern: "*", requestStage: "Request" }] });
  session.on("Fetch.requestPaused", (payload) => {
    void (async () => {
      const method = payload.request.method.toUpperCase();
      let allowed = ["GET", "HEAD"].includes(method);
      let parsed: URL | undefined;
      try {
        parsed = new URL(payload.request.url);
      } catch {
        allowed = false;
      }
      if (allowed && parsed) {
        if (!["http:", "https:"].includes(parsed.protocol)) allowed = false;
        else allowed = await assertPublicCandidateUrl(parsed.origin).then(() => true, () => false);
      }
      await session.send(allowed ? "Fetch.continueRequest" : "Fetch.failRequest", allowed
        ? { requestId: payload.requestId }
        : { requestId: payload.requestId, errorReason: "BlockedByClient" });
    })().catch(() => undefined);
  });
}

export async function installSafeBrowserContextRouting(context: BrowserContext, blockAllRequests: () => boolean = () => false) {
  await context.route("**/*", async (route) => {
    const request = route.request();
    const method = request.method().toUpperCase();
    if (blockAllRequests() || !["GET", "HEAD"].includes(method) || ["image", "media", "font", "websocket", "eventsource"].includes(request.resourceType())) {
      await route.abort("blockedbyclient");
      return;
    }
    const allowed = await assertPublicCandidateUrl(request.url()).then(() => true, () => false);
    if (!allowed) {
      await route.abort("blockedbyclient");
      return;
    }
    await route.continue();
  });
}

/**
 * A deliberately conservative page-level guard. Any existing form containing
 * both an email and password control suppresses the click, even if it may be a
 * login form, because intake analysis must prefer a false negative to an
 * unintended submit or account mutation.
 */
export function shouldAttemptSignupModalReveal(html: string) {
  if (!html.trim() || hasCaptchaOrBotChallenge(html)) return false;
  return !hasEmailPasswordForm(html);
}

export function isSafeSignupRevealControl(control: SignupRevealControl) {
  const tagName = control.tagName.trim().toLowerCase();
  const role = control.role?.trim().toLowerCase() ?? "";
  const type = control.type?.trim().toLowerCase() ?? "";
  if (tagName === "a" || control.href) return false;
  if (tagName !== "button" && role !== "button") return false;
  if (
    control.insideForm ||
    control.associatedForm ||
    control.submitAttributes ||
    control.disabled ||
    control.ariaDisabled?.toLowerCase() === "true" ||
    !control.visible
  ) return false;
  if (["submit", "reset", "image"].includes(type)) return false;
  return SAFE_SIGNUP_REVEAL_LABELS.has(normalizeControlLabel(control.text ?? ""));
}

async function revealSignupModal(page: Page, options: BrowserSiteIntakeAnalyzerOptions) {
  const controls = page.locator("button, [role='button']");
  const count = Math.min(await controls.count().catch(() => 0), 100);
  for (let index = 0; index < count; index += 1) {
    const control = controls.nth(index);
    const descriptor = await control.evaluate((element) => {
      const html = element as HTMLElement;
      const style = window.getComputedStyle(html);
      const rect = html.getBoundingClientRect();
      const inputValue = element instanceof HTMLInputElement ? element.value : "";
      return {
        tagName: element.tagName,
        role: element.getAttribute("role"),
        type: element.getAttribute("type"),
        text: element.getAttribute("aria-label") || element.textContent || inputValue,
        href: element.getAttribute("href"),
        insideForm: Boolean(element.closest("form")),
        associatedForm:
          Boolean(element.getAttribute("form")) ||
          (element instanceof HTMLButtonElement && Boolean(element.form)) ||
          (element instanceof HTMLInputElement && Boolean(element.form)),
        submitAttributes: ["formaction", "formmethod", "formenctype", "formtarget", "formnovalidate"].some((name) =>
          element.hasAttribute(name)
        ),
        disabled: element.hasAttribute("disabled"),
        ariaDisabled: element.getAttribute("aria-disabled"),
        visible:
          style.display !== "none" &&
          style.visibility !== "hidden" &&
          Number(style.opacity) !== 0 &&
          rect.width > 0 &&
          rect.height > 0
      } satisfies SignupRevealControl;
    }).catch(() => null);
    if (!descriptor || !isSafeSignupRevealControl(descriptor)) continue;

    // One click attempt is the hard page limit. A click may have taken effect
    // even when Playwright reports a navigation timeout, so never try another.
    await control.click({ timeout: Math.min(options.timeoutMs, 3_000) }).catch(() => undefined);
    await settleAfterSignupReveal(page, options);
    return;
  }
}

async function settleAfterSignupReveal(page: Page, options: BrowserSiteIntakeAnalyzerOptions) {
  await Promise.race([
    page.waitForLoadState("networkidle", { timeout: Math.min(options.timeoutMs, 2_000) }).catch(() => undefined),
    page.waitForTimeout(Math.min(Math.max(options.settleMs, 250), 2_000))
  ]);
  if (options.settleMs > 0) await page.waitForTimeout(Math.min(options.settleMs, 2_000));
}

function hasEmailPasswordForm(html: string) {
  return (html.match(/<form\b[\s\S]*?<\/form>/gi) ?? []).some((form) => {
    const inputs = form.match(/<input\b[^>]*>/gi) ?? [];
    const hasEmail = inputs.some((input) => {
      const normalized = input.toLowerCase();
      return /\btype\s*=\s*["']?email\b/.test(normalized) || /\b(?:name|id)\s*=\s*["'][^"']*e-?mail/.test(normalized);
    });
    const hasPassword = inputs.some((input) => /\btype\s*=\s*["']?password\b/i.test(input));
    return hasEmail && hasPassword;
  });
}

function hasCaptchaOrBotChallenge(html: string) {
  if (/recaptcha|hcaptcha|turnstile|captcha|cf[-_]?chl|challenges\.cloudflare\.com|verify (?:that )?you are human|performing security verification|checking your browser/i.test(html)) {
    return true;
  }
  const anubisStructure = /<script\b[^>]*\bid=["']anubis_(?:version|base_prefix)["']|\/\.within\.website\/x\/(?:cmd\/anubis\/static|xess\/)|cmd\/anubis\/static/i.test(html);
  const anubisDenial = /\baccess denied\b|<title[^>]*>\s*oh noes!?\s*<\/title>|\btry again\b|reject\.webp|<meta\b[^>]*\bcontent=["'][^"']*\bnoindex\b[^"']*\bnofollow\b/i.test(html);
  return anubisStructure && anubisDenial;
}

function normalizeControlLabel(input: string) {
  return input
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\s\u00a0]+/g, " ")
    .replace(/^[\s:;,.!¡¿?\-–—]+|[\s:;,.!¡¿?\-–—]+$/g, "")
    .trim();
}

async function withPageTimeout<T>(page: Page, options: BrowserSiteIntakeAnalyzerOptions, task: () => Promise<T>): Promise<T> {
  let timeout: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      task(),
      new Promise<T>((_, reject) => {
        timeout = setTimeout(() => {
          void closeQuietly(page);
          reject(new Error(`Browser intake page timeout after ${options.timeoutMs}ms`));
        }, options.timeoutMs + Math.min(options.settleMs, 2_000) + 1_000);
      })
    ]);
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}

async function importPlaywright(): Promise<{
  chromium: {
    launch(options: Record<string, unknown>): Promise<Browser>;
  };
}> {
  const dynamicImport = new Function("specifier", "return import(specifier)") as (specifier: string) => Promise<unknown>;
  return (await dynamicImport("playwright")) as {
    chromium: {
      launch(options: Record<string, unknown>): Promise<Browser>;
    };
  };
}

async function waitForRenderedBody(page: Page, options: BrowserSiteIntakeAnalyzerOptions) {
  await page.locator("body").waitFor({
    state: "attached",
    timeout: Math.min(options.timeoutMs, 3_000)
  });

  await Promise.race([
    page.waitForLoadState("networkidle", { timeout: Math.min(options.timeoutMs, 2_000) }).catch(() => undefined),
    page.waitForTimeout(Math.min(options.settleMs, options.timeoutMs))
  ]);
  if (options.settleMs > 0) {
    await page.waitForTimeout(Math.min(options.settleMs, 2_000));
  }
}

async function safePageContent(page: Page, error: unknown) {
  try {
    const html = await withTimeout(page.content(), 1_000, "Browser intake content timeout");
    if (html.trim()) return html;
  } catch {
    // Ignore and return a small diagnostic page below.
  }
  return createDiagnosticHtml(error);
}

function createDiagnosticHtml(error: unknown) {
  const message = sanitizeBrowserIntakeMessage(error);
  return `<!doctype html><html><body data-veriflow-browser-error="${escapeHtml(message)}"></body></html>`;
}

function createRenderedResponse(input: {
  url: string;
  status: number;
  html: string;
  termsSubmitToggleVerified?: boolean;
  pageTitle?: string;
  errorMessage?: string;
  artifacts?: BrowserIntakeArtifacts;
  registrationExplorer?: GenericRegistrationExplorerObservation;
}): Response {
  const response = new Response(input.html, {
    status: input.status >= 200 && input.status <= 599 ? input.status : 599,
    headers: {
      "content-type": "text/html; charset=utf-8",
      ...(input.termsSubmitToggleVerified ? { "x-veriflow-terms-submit-toggle": "verified" } : {}),
      ...(input.pageTitle ? { "x-veriflow-browser-title": encodeURIComponent(input.pageTitle.slice(0, 500)) } : {}),
      ...(input.errorMessage ? { "x-veriflow-browser-error": encodeURIComponent(input.errorMessage) } : {}),
      ...(input.artifacts?.screenshotPath ? { "x-veriflow-browser-screenshot-path": input.artifacts.screenshotPath } : {}),
      ...(input.artifacts?.tracePath ? { "x-veriflow-browser-trace-path": input.artifacts.tracePath } : {}),
      ...(input.registrationExplorer ? { "x-veriflow-registration-explorer": serializeGenericRegistrationExplorerHeader(input.registrationExplorer) } : {})
    }
  });
  Object.defineProperty(response, "url", {
    value: input.url,
    configurable: true
  });
  return response;
}

async function captureBrowserIntakeScreenshot(
  page: Page,
  options: BrowserSiteIntakeAnalyzerOptions,
  url: string,
  label: string
): Promise<BrowserIntakeArtifacts> {
  if (!options.artifacts?.enabled || options.artifacts.screenshot === false) return {};
  const target = await browserIntakeArtifactPath(options, url, label, "png");
  try {
    await page.screenshot({ path: target.filePath, fullPage: true, timeout: Math.min(options.timeoutMs, 3_000) });
    return { screenshotPath: target.storedPath };
  } catch {
    return {};
  }
}

async function stopBrowserIntakeTrace(
  context: BrowserContext,
  options: BrowserSiteIntakeAnalyzerOptions,
  url: string,
  label: string
): Promise<BrowserIntakeArtifacts> {
  if (!context.tracing || !shouldCaptureTrace(options)) return {};
  const target = await browserIntakeArtifactPath(options, url, label, "zip");
  try {
    await context.tracing.stop({ path: target.filePath });
    return { tracePath: target.storedPath };
  } catch {
    await context.tracing.stop({}).catch(() => undefined);
    return {};
  }
}

function shouldCaptureTrace(options: BrowserSiteIntakeAnalyzerOptions) {
  return options.artifacts?.enabled === true && options.artifacts.trace !== false;
}

async function browserIntakeArtifactPath(
  options: BrowserSiteIntakeAnalyzerOptions,
  url: string,
  label: string,
  extension: "png" | "zip"
) {
  const root = resolve(options.artifacts?.rootDir ?? process.env.ARTIFACTS_DIR ?? process.env.WORKER_ARTIFACTS_DIR ?? defaultArtifactRoot());
  const prefix = sanitizeArtifactSegment(options.artifacts?.prefix ?? "site-preparation");
  const host = sanitizeArtifactSegment(hostnameForArtifact(url));
  const dir = resolve(root, prefix);
  await mkdir(dir, { recursive: true });
  const fileName = `${new Date().toISOString().replace(/[-:.TZ]/g, "").slice(0, 14)}-${host}-${sanitizeArtifactSegment(label)}-${randomUUID().slice(0, 8)}.${extension}`;
  const filePath = resolve(dir, fileName);
  return {
    filePath,
    storedPath: relative(root, filePath)
  };
}

async function safePageTitle(page: Page) {
  return sanitizeBrowserIntakeText(await page.title().catch(() => ""));
}

function sanitizeBrowserIntakeMessage(error: unknown) {
  return sanitizeBrowserIntakeText(error instanceof Error ? error.message : String(error)) || "browser_intake_error";
}

function sanitizeBrowserIntakeText(input: string) {
  return input
    .replace(/(authorization|cookie|password|passwd|token|secret|api[_-]?key|access[_-]?token|refresh[_-]?token)\s*[:=]\s*[^\s,;'"<>]+/gi, "$1=[redacted]")
    .replace(/\bBearer\s+[A-Za-z0-9._~-]{8,}/gi, "Bearer [redacted]")
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, "[redacted-jwt]")
    .slice(0, 1000)
    .trim();
}

function hostnameForArtifact(input: string) {
  try {
    return new URL(input).hostname;
  } catch {
    return "unknown-host";
  }
}

function sanitizeArtifactSegment(input: string) {
  const sanitized = input.replace(/[^a-zA-Z0-9_.-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 80);
  return sanitized || "artifact";
}

export async function verifyTermsSubmitToggle(page: Pick<Page, "locator">) {
  const forms = page.locator("form#register");
  if (await forms.count().catch(() => 0) !== 1) return false;
  return forms.evaluate((form) => {
    const checkbox = form.querySelector<HTMLInputElement>("input[name='accept_terms'][type='checkbox']");
    const submit = form.querySelector<HTMLButtonElement>("button#sign_submit[type='submit']");
    if (!checkbox || !submit || !submit.disabled) return false;
    const originalChecked = checkbox.checked;
    const originalDisabled = submit.disabled;
    try {
      checkbox.checked = true;
      checkbox.dispatchEvent(new Event("change", { bubbles: true }));
      return !submit.matches(":disabled");
    } catch {
      return false;
    } finally {
      checkbox.checked = originalChecked;
      submit.disabled = originalDisabled;
    }
  }).catch(() => false);
}

async function closeQuietly(target: { close(): Promise<void> }) {
  try {
    await withTimeout(target.close(), 2_000, "Browser intake close timeout");
  } catch {
    // Browser cleanup should not mask scan results.
  }
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        timeout = setTimeout(() => reject(new Error(message)), timeoutMs);
        timeout.unref?.();
      })
    ]);
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}

function escapeHtml(input: string) {
  return input.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}
