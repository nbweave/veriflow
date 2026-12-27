import { assertPublicCandidateUrl } from "./learning-candidate-preflight";
import { installSafeBrowserContextRouting } from "./browser-site-intake-analysis";
import type {
  HcaptchaBackfillSkipReason,
  HcaptchaContractBackfillPreparation,
  HcaptchaRegistrationFormObservation
} from "./hcaptcha-registration-contract-backfill";

type Browser = {
  newContext(options: Record<string, unknown>): Promise<BrowserContext>;
  close(): Promise<void>;
};

type BrowserContext = {
  newPage(): Promise<Page>;
  route(pattern: string, handler: (route: unknown) => Promise<void>): Promise<void>;
  close(): Promise<void>;
};

type Locator = {
  count(): Promise<number>;
  evaluate<T>(callback: (element: Element) => T): Promise<T>;
  waitFor(options: Record<string, unknown>): Promise<void>;
};

type Page = {
  goto(url: string, options: Record<string, unknown>): Promise<{ status(): number } | null>;
  locator(selector: string): Locator;
  waitForTimeout(timeoutMs: number): Promise<void>;
  url(): string;
  close(): Promise<void>;
};

export interface BrowserHcaptchaContractObserverOptions {
  timeoutMs: number;
  settleMs: number;
}

export interface BrowserHcaptchaContractObserver {
  observe(preparation: HcaptchaContractBackfillPreparation): Promise<BrowserHcaptchaContractObservationResult>;
  close(): Promise<void>;
}

export type BrowserHcaptchaContractObservationResult =
  | { observation: HcaptchaRegistrationFormObservation; skipReason: null }
  | { observation: null; skipReason: Extract<HcaptchaBackfillSkipReason, "navigation_or_browser_error" | "http_error"> };

/**
 * This observer has no proxy option by design. It only navigates with GET,
 * never fills, clicks, submits, asks a CAPTCHA provider, or creates a job.
 */
export async function createBrowserHcaptchaContractObserver(
  options: BrowserHcaptchaContractObserverOptions
): Promise<BrowserHcaptchaContractObserver> {
  const { chromium } = await importPlaywright();
  const browser = await chromium.launch({
    headless: true,
    timeout: options.timeoutMs + 5_000
  });
  return {
    async observe(preparation) {
      let context: BrowserContext | undefined;
      let page: Page | undefined;
      try {
        await assertPublicCandidateUrl(preparation.registrationUrl);
        context = await browser.newContext({
          userAgent: "VeriFlow hCaptcha contract observer/1.0",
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
        if ((response?.status() ?? 599) >= 400) return { observation: null, skipReason: "http_error" };
        await page.locator("body").waitFor({ state: "attached", timeout: Math.min(options.timeoutMs, 3_000) });
        if (options.settleMs > 0) await page.waitForTimeout(options.settleMs);

        const observedUrl = page.url();
        const form = page.locator(preparation.formSelector);
        const formCount = await form.count().catch(() => 0);
        if (formCount !== 1) {
          return { observation: emptyObservation(preparation, observedUrl, formCount), skipReason: null };
        }
        const facts = await form.evaluate((element) => {
          if (!(element instanceof HTMLFormElement)) {
            return { hcaptchaWidgetCount: 0, responseFieldCount: 0, submitClipAount: 0, siteKey: null };
          }
          const widgets = Array.from(element.querySelectorAll<HTMLElement>(".h-captcha[data-sitekey]"));
          const siteKeys = widgets
            .map((widget) => widget.getAttribute("data-sitekey")?.trim() ?? "")
            .filter(Boolean);
          const submitClipAount = Array.from(element.querySelectorAll<HTMLElement>("button, input"))
            .filter((control) => {
              if (control instanceof HTMLButtonElement) {
                const type = (control.getAttribute("type") ?? "submit").trim().toLowerCase();
                return type === "submit";
              }
              if (control instanceof HTMLInputElement) {
                const type = (control.getAttribute("type") ?? "text").trim().toLowerCase();
                return type === "submit" || type === "image";
              }
              return false;
            }).length;
          return {
            hcaptchaWidgetCount: widgets.length,
            responseFieldCount: element.querySelectorAll("textarea[name='h-captcha-response']").length,
            submitClipAount,
            siteKey: siteKeys.length === 1 ? siteKeys[0] : null
          };
        }).catch(() => null);
        if (!facts) return { observation: null, skipReason: "navigation_or_browser_error" };
        return {
          observation: {
            observedUrl,
            observedAt: new Date().toISOString(),
            formSelector: preparation.formSelector,
            formCount,
            ...facts
          },
          skipReason: null
        };
      } catch {
        return { observation: null, skipReason: "navigation_or_browser_error" };
      } finally {
        if (context) await closeQuietly(context);
        else if (page) await closeQuietly(page);
      }
    },
    async close() {
      await closeQuietly(browser);
    }
  };
}

function emptyObservation(
  preparation: HcaptchaContractBackfillPreparation,
  observedUrl: string,
  formCount: number
): HcaptchaRegistrationFormObservation {
  return {
    observedUrl,
    observedAt: new Date().toISOString(),
    formSelector: preparation.formSelector,
    formCount,
    hcaptchaWidgetCount: 0,
    responseFieldCount: 0,
    submitClipAount: 0,
    siteKey: null
  };
}

async function importPlaywright(): Promise<{
  chromium: { launch(options: Record<string, unknown>): Promise<Browser> };
}> {
  const dynamicImport = new Function("specifier", "return import(specifier)") as (specifier: string) => Promise<unknown>;
  return (await dynamicImport("playwright")) as {
    chromium: { launch(options: Record<string, unknown>): Promise<Browser> };
  };
}

async function closeQuietly(target: { close(): Promise<void> }) {
  await target.close().catch(() => undefined);
}
