import { assertPublicCandidateUrl } from "./learning-candidate-preflight";
import { installSafeBrowserContextRouting } from "./browser-site-intake-analysis";
import type {
  NodebbContractBackfillPreparation,
  NodebbContractBackfillSkipReason,
  NodebbRegistrationObservation
} from "./nodebb-registration-contract-backfill";

type Browser = { newContext(options: Record<string, unknown>): Promise<Context>; close(): Promise<void> };
type Context = { newPage(): Promise<Page>; route(pattern: string, handler: (route: unknown) => Promise<void>): Promise<void>; close(): Promise<void> };
type Locator = { count(): Promise<number>; evaluate<T>(callback: (element: Element) => T): Promise<T>; waitFor(options: Record<string, unknown>): Promise<void> };
type Page = { goto(url: string, options: Record<string, unknown>): Promise<{ status(): number } | null>; locator(selector: string): Locator; waitForTimeout(timeout: number): Promise<void>; url(): string; close(): Promise<void> };

type NodebbFormFacts = Omit<NodebbRegistrationObservation, "observedUrl" | "observedAt" | "formCount">;

export interface BrowserNodebbContractObserver {
  observe(preparation: NodebbContractBackfillPreparation): Promise<BrowserNodebbContractObservationResult>;
  close(): Promise<void>;
}

export type BrowserNodebbContractObservationResult =
  | { observation: NodebbRegistrationObservation; reason: null }
  | { observation: null; reason: Extract<NodebbContractBackfillSkipReason, "invalid" | "http_error" | "observer_error"> };

/**
 * Anonymous GET-only NodeBB observer. It never fills or clicks a control,
 * submits a form, reads cookies, invokes mail/CAPTCHA providers, or queues a
 * job. Only non-secret form shape and three independent engine markers leave
 * the browser context.
 */
export async function createBrowserNodebbContractObserver(options: {
  timeoutMs: number;
  settleMs: number;
}): Promise<BrowserNodebbContractObserver> {
  const { chromium } = await importPlaywright();
  const browser = await chromium.launch({ headless: true, timeout: options.timeoutMs + 5_000 });
  return {
    async observe(preparation) {
      let context: Context | undefined;
      let page: Page | undefined;
      try {
        // DNS lookup is part of this SSRF guard. A lookup outage must block
        // navigation but remain retryable; it must never retire a candidate.
        await assertPublicCandidateUrl(preparation.registrationUrl);
        context = await browser.newContext({
          userAgent: "VeriFlow NodeBB contract observer/1.0",
          viewport: { width: 1440, height: 1100 },
          ignoreHTTPSErrors: true,
          serviceWorkers: "block"
        });
        await installSafeBrowserContextRouting(context as never);
        page = await context.newPage();
        const response = await page.goto(preparation.registrationUrl, {
          waitUntil: "domcontentloaded",
          timeout: options.timeoutMs
        });
        if ((response?.status() ?? 599) >= 400) return { observation: null, reason: "http_error" };
        await page.locator("body").waitFor({ state: "attached", timeout: Math.min(options.timeoutMs, 3_000) });
        if (options.settleMs > 0) await page.waitForTimeout(options.settleMs);

        const form = page.locator("form[component='register/local']");
        const formCount = await form.count();
        // An evaluate failure is not evidence of an empty form. Let the outer
        // fail-closed handler classify it as a transient observer error
        // instead of fabricating null facts that look like a redirect.
        const facts = formCount === 1
          ? await form.evaluate(inspectNodebbRegistrationFormInBrowser)
          : null;
        if (formCount === 1 && !facts) return { observation: null, reason: "observer_error" };
        return {
          observation: {
            observedUrl: page.url(),
            observedAt: new Date().toISOString(),
            formCount,
            ...(facts ?? emptyFacts())
          },
          reason: null
        };
      } catch {
        return { observation: null, reason: "observer_error" };
      } finally {
        if (context) await context.close().catch(() => undefined);
        else if (page) await page.close().catch(() => undefined);
      }
    },
    async close() { await browser.close().catch(() => undefined); }
  };
}

/** Self-contained callback because Playwright serializes it into the page. */
export function inspectNodebbRegistrationFormInBrowser(element: Element): NodebbFormFacts | null {
  if (!(element instanceof HTMLFormElement)) return null;
  const count = (selector: string) => element.querySelectorAll(selector).length;
  const hasCaptcha = Boolean(document.querySelector([
    "iframe[src*='recaptcha' i]", "iframe[src*='hcaptcha' i]", ".g-recaptcha", ".h-captcha", ".cf-turnstile",
    "[class*='turnstile' i]", "[data-sitekey]", "textarea[name$='captcha-response' i]", "input[name*='captcha' i]"
  ].join(", ")));
  const botSelectors = "iframe[src*='challenges.cloudflare.com'], [class*='bot-challenge' i], [id*='bot-challenge' i], [class*='challenge-form' i]";
  const visibleText = (document.body?.textContent ?? "").replace(/\s+/g, " ").toLowerCase();
  const botChallengeDetected = Boolean(document.querySelector(botSelectors)) ||
    ["verify you are human", "checking your browser", "performing security verification", "just a moment"].some((text) => visibleText.includes(text));

  const allowed = new Set(["email", "username", "password", "password-confirm", "referrer", "_csrf"]);
  const controls = Array.from(element.querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>("input, select, textarea"));
  const unsupportedRequiredClipAount = controls.filter((control) => {
    if (!control.required || control.disabled) return false;
    if (control instanceof HTMLInputElement && ["hidden", "submit", "button", "image"].includes(control.type.toLowerCase())) return false;
    return !allowed.has(control.getAttribute("name")?.trim() ?? "");
  }).length;
  const inviteOnlyDetected = Boolean(element.querySelector([
    "#invite-code", "input[name='inviteCode' i]", "input[name='invite_code' i]", "input[name='invite' i]"
  ].join(", "))) || /(?:invite[- ]only|invitation code|required invite)/i.test(visibleText);

  let ajaxifyRegisterTemplateDetected = false;
  const ajaxify = document.querySelector("script#ajaxify-data[type='application/json']");
  if (ajaxify?.textContent) {
    try {
      const data = JSON.parse(ajaxify.textContent) as { template?: { name?: unknown }; url?: unknown; bodyClass?: unknown };
      ajaxifyRegisterTemplateDetected = data.template?.name === "register" && data.url === "/register" &&
        typeof data.bodyClass === "string" && data.bodyClass.split(/\s+/).includes("page-register");
    } catch {
      ajaxifyRegisterTemplateDetected = false;
    }
  }

  const sameOriginScriptPathCount = (pathname: string) => Array.from(document.querySelectorAll<HTMLScriptElement>("script[src]"))
    .filter((script) => {
      try {
        const url = new URL(script.getAttribute("src") ?? "", document.baseURI);
        return url.origin === location.origin && url.pathname.replace(/\/+$/, "") === pathname;
      } catch {
        return false;
      }
    }).length;
  const runtime = window as unknown as { config?: unknown; RELATIVE_PATH?: unknown };
  const legacyConfig = runtime.config;
  const legacyNodebbConfigDetected = Boolean(
    legacyConfig && typeof legacyConfig === "object" && !Array.isArray(legacyConfig) &&
    Object.prototype.hasOwnProperty.call(legacyConfig, "relative_path") &&
    typeof (legacyConfig as { relative_path?: unknown }).relative_path === "string" &&
    typeof (legacyConfig as { upload_url?: unknown }).upload_url === "string" &&
    typeof runtime.RELATIVE_PATH === "string"
  );

  return {
    // Preserve the literal attributes: admission must match the exact CSS
    // selector used later by the runtime, including whitespace semantics.
    formMethod: element.getAttribute("method"),
    formActionAttribute: element.getAttribute("action"),
    formActionUrl: new URL(element.getAttribute("action") || location.href, document.baseURI).toString(),
    emailCount: count("input#email[name='email'][type='email']"),
    usernameCount: count("input#username[name='username']"),
    passwordCount: count("input#password[name='password'][type='password']"),
    passwordConfirmationCount: count("input#password-confirm[name='password-confirm'][type='password']"),
    submitCount: count("button#register[type='submit']"),
    unsupportedRequiredClipAount,
    nodebbAssetCount: document.querySelectorAll("script[src*='/assets/nodebb.min.js']").length,
    nodebbRegisterAssetCount: sameOriginScriptPathCount("/assets/src/client/register.js"),
    ajaxifyRegisterTemplateDetected,
    legacyNodebbConfigDetected,
    pageRegisterClassDetected: document.body?.classList.contains("page-register") === true,
    captchaDetected: hasCaptcha,
    botChallengeDetected,
    inviteOnlyDetected
  };
}

function emptyFacts(): NodebbFormFacts {
  return {
    formMethod: null,
    formActionAttribute: null,
    formActionUrl: null,
    emailCount: 0,
    usernameCount: 0,
    passwordCount: 0,
    passwordConfirmationCount: 0,
    submitCount: 0,
    unsupportedRequiredClipAount: 0,
    nodebbAssetCount: 0,
    nodebbRegisterAssetCount: 0,
    ajaxifyRegisterTemplateDetected: false,
    legacyNodebbConfigDetected: false,
    pageRegisterClassDetected: false,
    captchaDetected: false,
    botChallengeDetected: false,
    inviteOnlyDetected: false
  };
}

async function importPlaywright(): Promise<{ chromium: { launch(options: Record<string, unknown>): Promise<Browser> } }> {
  const loader = new Function("specifier", "return import(specifier)") as (specifier: string) => Promise<unknown>;
  return await loader("playwright") as { chromium: { launch(options: Record<string, unknown>): Promise<Browser> } };
}
