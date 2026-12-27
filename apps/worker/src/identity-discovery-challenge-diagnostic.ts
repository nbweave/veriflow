import type { StructuredPageState } from "@veriflow/shared";
import type { Page } from "playwright";

export type DiscoveryChallengeDiagnostic = Readonly<{
  stopPredicate: "BLOCKERS" | "VERIFICATION_SELECTOR" | "VERIFICATION_PATH";
  blockerCodes: ReadonlyArray<StructuredPageState["blockers"][number]["code"]>;
  inspection: null | Readonly<{
    sameSiteUnusualRoute: boolean;
    expectedCodeWording: boolean;
    uniqueVisibleFillableCodeInput: boolean;
    visibleEnabledConfirmControl: boolean;
  }>;
}>;

/** Same querySelector || pathname predicate as verificationEvidencePresent; return only the term actually evaluated true. */
export async function discoveryVerificationPredicate(page: Page): Promise<"VERIFICATION_SELECTOR" | "VERIFICATION_PATH" | null> {
  return page.evaluate(() => Boolean(document.querySelector('input[autocomplete="one-time-code"], input[name*="verification" i], input[name*="otp" i], [data-verification-required="true"]'))
    ? "VERIFICATION_SELECTOR" as const
    : /verify|activate|confirm/i.test(location.pathname) ? "VERIFICATION_PATH" as const : null);
}

// The existing legacy exact-route classifier is pure, but importing its scenario
// module also imports action/provider modules. Mirror its URL-only test here.
function sameSiteUnusualRoute(rawUrl: string, siteDomain: string): boolean {
  try {
    const url = new URL(rawUrl);
    const host = url.hostname.toLowerCase().replace(/^www\./, "");
    const expected = siteDomain.toLowerCase().replace(/^www\./, "");
    const path = `/${url.pathname.split("/").filter(Boolean).join("/")}`;
    return url.protocol === "https:" && !url.username && !url.password && !url.port
      && Boolean(host && expected && host === expected) && path === "/unusual-login";
  } catch { return false; }
}

/**
 * Read-only best-effort observation AFTER a stop has been decided. No text, values,
 * URLs or node handles are emitted; only four booleans are. The Playwright
 * selectors match the legacy unusual-login concepts; uniqueness and Playwright's
 * editable/enabled checks are deliberately stronger diagnostic constraints.
 * Timeout, too many candidates or any failed read means unavailable, never false.
 */
export async function inspectDiscoveryChallenge(page: Page, siteDomain: string, deadline: number): Promise<DiscoveryChallengeDiagnostic["inspection"]> {
  const startedAt = Date.now();
  const remaining = Math.min(1_000, deadline - startedAt);
  if (!Number.isFinite(remaining) || remaining <= 0 || typeof siteDomain !== "string" || !siteDomain) return null;
  const inspectionDeadline = startedAt + remaining;
  let active = true;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => { active = false; resolve(null); }, Math.max(0, inspectionDeadline - Date.now()));
  });
  try {
    const timeoutOptions = () => {
      const left = inspectionDeadline - Date.now();
      if (!active || left <= 0) throw new Error("INSPECTION_UNAVAILABLE");
      return { timeout: Math.max(1, left) };
    };
    const inspect = async (): Promise<DiscoveryChallengeDiagnostic["inspection"]> => {
      const observedUrl = page.url();
      const routeMatches = sameSiteUnusualRoute(observedUrl, siteDomain);
      const expectedCodeWording = await page.locator("body").evaluate((body) => {
        const text = (body as HTMLElement).innerText;
        return Boolean(/(?:protect|confirm|verify)\s+your\s+account/i.test(text) && /confirmation\s+code/i.test(text));
      }, undefined, timeoutOptions());
      if (!active || typeof expectedCodeWording !== "boolean") return null;
      const inputs = page.locator("input[name*='code' i], input[id*='code' i], input[placeholder*='code' i], input[autocomplete='one-time-code']");
      const inputCount = await inputs.count();
      if (!active || !Number.isSafeInteger(inputCount) || inputCount < 0 || inputCount > 64) return null;
      let visibleFillable = 0;
      for (let i = 0; i < inputCount && visibleFillable < 2; i += 1) {
        if (!active) return null;
        const input = inputs.nth(i);
        const visible = await input.isVisible();
        if (typeof visible !== "boolean") return null;
        if (!visible) continue;
        if (!active) return null;
        const legacyFillable = await input.evaluate((element) => {
          if (!(element instanceof HTMLInputElement) || element.getAttribute("aria-disabled") === "true") return false;
          if (["hidden", "submit", "button", "image", "reset", "checkbox", "radio", "file"].includes(element.type.toLowerCase())) return false;
          return !element.disabled && !element.readOnly;
        }, undefined, timeoutOptions());
        if (!active || typeof legacyFillable !== "boolean") return null;
        if (legacyFillable) {
          const editable = await input.isEditable(timeoutOptions());
          if (typeof editable !== "boolean") return null;
          if (editable) visibleFillable += 1;
        }
      }
      if (!active) return null;
      const confirms = page.locator("button:text-is('Confirm'), input[type='submit'][value='Confirm' i], input[type='button'][value='Confirm' i]");
      const confirmCount = await confirms.count();
      if (!active || !Number.isSafeInteger(confirmCount) || confirmCount < 0 || confirmCount > 64) return null;
      let visibleEnabledConfirmControl = false;
      for (let i = 0; i < confirmCount && !visibleEnabledConfirmControl; i += 1) {
        if (!active) return null;
        const confirm = confirms.nth(i);
        const visible = await confirm.isVisible();
        if (typeof visible !== "boolean") return null;
        if (!visible) continue;
        if (!active) return null;
        const enabled = await confirm.isEnabled(timeoutOptions());
        if (typeof enabled !== "boolean") return null;
        if (!enabled) continue;
        if (!active) return null;
        const legacyEnabled = await confirm.evaluate((element) => {
          const disabled = (element instanceof HTMLButtonElement || element instanceof HTMLInputElement || element instanceof HTMLSelectElement) && element.disabled;
          return !disabled && element.getAttribute("aria-disabled") !== "true";
        }, undefined, timeoutOptions());
        if (typeof legacyEnabled !== "boolean") return null;
        visibleEnabledConfirmControl = legacyEnabled;
      }
      if (!active || page.url() !== observedUrl) return null;
      return { sameSiteUnusualRoute: routeMatches, expectedCodeWording, uniqueVisibleFillableCodeInput: visibleFillable === 1, visibleEnabledConfirmControl };
    };
    return await Promise.race([inspect(), timeout]);
  } catch {
    return null;
  } finally {
    active = false;
    if (timer !== undefined) clearTimeout(timer);
  }
}
