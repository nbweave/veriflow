import { assertPublicCandidateUrl } from "./learning-candidate-preflight";
import { installSafeBrowserContextRouting } from "./browser-site-intake-analysis";
import type {
  GenericContractBackfillPreparation,
  GenericContractBackfillSkipReason,
  GenericRegistrationObservation
} from "./generic-registration-contract-backfill";

type Browser = { newContext(options: Record<string, unknown>): Promise<Context>; close(): Promise<void> };
type Context = { newPage(): Promise<Page>; route(pattern: string, handler: (route: unknown) => Promise<void>): Promise<void>; close(): Promise<void> };
type Locator = { count(): Promise<number>; evaluate<T>(callback: (element: Element) => T): Promise<T>; waitFor(options: Record<string, unknown>): Promise<void> };
type Page = { goto(url: string, options: Record<string, unknown>): Promise<{ status(): number } | null>; locator(selector: string): Locator; waitForTimeout(timeout: number): Promise<void>; url(): string; close(): Promise<void> };

export interface BrowserGenericContractObserver {
  observe(preparation: GenericContractBackfillPreparation): Promise<BrowserGenericContractObservationResult>;
  close(): Promise<void>;
}

export type BrowserGenericContractObservationResult =
  | { observation: GenericRegistrationObservation; reason: null }
  | { observation: null; reason: Extract<GenericContractBackfillSkipReason, "invalid"> };

/**
 * Read-only browser observer. It has no proxy, fill, click, submit, mailbox,
 * CAPTCHA, or job-queue capability: every navigation is a document GET.
 */
export async function createBrowserGenericContractObserver(options: {
  timeoutMs: number;
  settleMs: number;
}): Promise<BrowserGenericContractObserver> {
  const { chromium } = await importPlaywright();
  const browser = await chromium.launch({ headless: true, timeout: options.timeoutMs + 5_000 });
  return {
    async observe(preparation) {
      let context: Context | undefined;
      let page: Page | undefined;
      try {
        await assertPublicCandidateUrl(preparation.registrationUrl);
        context = await browser.newContext({
          userAgent: "VeriFlow generic registration contract observer/1.0",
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
        if ((response?.status() ?? 599) >= 400) return { observation: null, reason: "invalid" };
        await page.locator("body").waitFor({ state: "attached", timeout: Math.min(options.timeoutMs, 3_000) });
        if (options.settleMs > 0) await page.waitForTimeout(options.settleMs);
        const body = page.locator("body");
        // Playwright evaluates this function in the page, not in Node. Keep it
        // self-contained: module helpers are unavailable in that browser realm.
        const observation = await body.evaluate(inspectGenericRegistrationDocumentInBrowser);
        return {
          observation: {
            observedUrl: page.url(),
            observedAt: new Date().toISOString(),
            ...observation
          },
          reason: null
        };
      } catch {
        return { observation: null, reason: "invalid" };
      } finally {
        await page?.close().catch(() => undefined);
        await context?.close().catch(() => undefined);
      }
    },
    async close() { await browser.close().catch(() => undefined); }
  };
}

/**
 * This literal is evaluated into a plain browser-realm function below. Do not
 * turn it into a TypeScript callback: tsx/esbuild injects a Node-only
 * `__name` helper into local arrows, and Playwright serializes that helper
 * reference into the remote page. A static JS source string is deliberately
 * more robust than a transpiled closure for this boundary.
 */
const GENERIC_REGISTRATION_DOCUMENT_INSPECTOR_SOURCE = String.raw`
function(root) {
  const baseUrl = location.href;
  const exactlyOne = (entries) => entries.length === 1 ? entries[0] : null;
  const stableId = (input) => /^[A-Za-z][A-Za-z0-9_-]{0,80}$/.test(input) ? input : null;
  // A stable name is only a safe form anchor when it is unique in the
  // observed document. The narrow character set means the resulting quoted
  // attribute selector needs no escaping or browser-dependent CSS handling.
  const exactUniqueFormName = (form) => {
    const name = stableId(form.getAttribute("name") ?? "");
    return name && root.querySelectorAll("form[name='" + name + "']").length === 1 ? name : null;
  };
  const siteKeyPattern = /^[A-Za-z0-9_-]{6,256}$/;
  const exactInputSelector = (input, activeForm) => {
    const id = input ? stableId(input.id) : null;
    if (id) return "input#" + id;
    const name = input ? stableId(input.getAttribute("name") ?? "") : null;
    if (!name || !activeForm) return null;
    return activeForm.querySelectorAll("input[name='" + name + "']").length === 1 ? "input[name='" + name + "']" : null;
  };
  const exactIdSelector = (input) => {
    const id = input ? stableId(input.id) : null;
    return id ? "#" + id : null;
  };
  const isHiddenInput = (control) => control instanceof HTMLInputElement && control.type.toLowerCase() === "hidden";
  const isTokenCaptchaResponseControl = (control) => (control instanceof HTMLTextAreaElement || control instanceof HTMLInputElement) &&
    /^(?:g-recaptcha-response|h-captcha-response|cf-turnstile-response)$/.test((control.getAttribute("name") ?? "").trim());
  const exactRequiredCheckboxSelector = (input, activeForm) => {
    if (!(input instanceof HTMLInputElement) || input.type.toLowerCase() !== "checkbox") return null;
    const name = stableId(input.getAttribute("name") ?? "");
    if (!name || !activeForm) return null;
    return activeForm.querySelectorAll("input[name='" + name + "']").length === 1 ? "input[name='" + name + "']" : null;
  };
  const checkboxContext = (input) => [
    input.getAttribute("name"),
    input.id,
    input.getAttribute("value"),
    input.getAttribute("class"),
    input.getAttribute("aria-label"),
    input.labels ? Array.from(input.labels).map((label) => label.textContent || "").join(" ") : ""
  ].filter(Boolean).join(" ").toLowerCase();
  const isConsentCheckbox = (input) => {
    if (!(input instanceof HTMLInputElement) || input.type.toLowerCase() !== "checkbox") return false;
    const context = checkboxContext(input);
    const termsSignal = /agree|accept|terms|privacy|policy|conditions|rules|tos|gdpr|consent|agreement/.test(context);
    const marketingOnly = /newsletter|marketing|promo|promotion|offers?|updates?|subscribe|mailing|advertis/.test(context) && !termsSignal;
    return !marketingOnly && (input.required || input.getAttribute("aria-required") === "true" || termsSignal);
  };
  const isSubmitControl = (control) => {
    if (control instanceof HTMLButtonElement) return (control.getAttribute("type") ?? "submit").trim().toLowerCase() === "submit";
    if (control instanceof HTMLInputElement) return ["submit", "image"].includes((control.getAttribute("type") ?? "text").trim().toLowerCase());
    return false;
  };
  const isRegistrationForm = (form) => {
    const identity = (form.id + " " + (form.getAttribute("name") ?? "")).toLowerCase();
    if (/(?:register|registration|signup|sign-up|join|create(?:-account)?)/.test(identity)) return true;
    try {
      const action = new URL(form.getAttribute("action") || baseUrl, baseUrl);
      return /(?:^|\/)(?:register|registration|signup|sign-up|join|create-account)(?:\/|$)/i.test(action.pathname);
    } catch {
      return false;
    }
  };
  const publicSurfaceExampleUrl = () => {
    for (const link of Array.from(root.querySelectorAll("a[href]"))) {
      try {
        const url = new URL(link.getAttribute("href"), baseUrl);
        if (url.origin !== new URL(baseUrl).origin || !["http:", "https:"].includes(url.protocol) || url.hash) continue;
        const route = (url.pathname + url.search).toLowerCase();
        if (/(?:^|\/)(?:register|registration|signup|sign-up|join|create-account|login|log-in|signin|sign-in|auth|password|reset|admin|wp-admin)(?:\/|$)/.test(url.pathname.toLowerCase())) continue;
        if (/(?:profile|member|user|author|people|community|blog|article|post|topic|forum|discussion|directory|listing|entry|story)/.test(route)) return url.toString();
      } catch {
        // A malformed anchor is not evidence.
      }
    }
    return null;
  };
  const captchaHint = (element) => [
    element.getAttribute("src"),
    element.getAttribute("alt"),
    element.getAttribute("class"),
    element.getAttribute("id")
  ].some((value) => /(?:captcha|recaptcha|hcaptcha|turnstile|challenge)/i.test(value ?? ""));
  const hasCaptchaEvidence = () => Boolean(root.querySelector(".h-captcha, .g-recaptcha, .cf-turnstile, [data-sitekey], textarea[name='g-recaptcha-response'], textarea[name='h-captcha-response'], input[name='cf-turnstile-response']")) ||
    Array.from(root.querySelectorAll("iframe, img")).some(captchaHint);
  const captchaUnknown = (activeForm) => ({ kind: "unknown", diagnostic: captchaDiagnosticFingerprint(activeForm) });
  // Count-only evidence for an untyped challenge. This may guide a later
  // human/adapter decision, but contains no selector, source URL, site key,
  // response token, element text, or DOM fragment and cannot be executed.
  const captchaDiagnosticFingerprint = (activeForm) => {
    const count = (selector) => Math.min(root.querySelectorAll(selector).length, 10000);
    const captchaIframeCount = Array.from(root.querySelectorAll("iframe")).filter(captchaHint).length;
    const captchaImageCount = Array.from(root.querySelectorAll("img")).filter(captchaHint).length;
    const dataSitekeyElementCount = count("[data-sitekey]");
    const widgets = activeForm ? [
      ...Array.from(activeForm.querySelectorAll(".cf-turnstile[data-sitekey]")).map((element) => ({ kind: "turnstile", element })),
      ...Array.from(activeForm.querySelectorAll(".g-recaptcha[data-sitekey]")).map((element) => ({ kind: "recaptcha", element })),
      ...Array.from(activeForm.querySelectorAll(".h-captcha[data-sitekey]")).map((element) => ({ kind: "hcaptcha", element }))
    ] : [];
    const singleWidget = widgets.length === 1 ? widgets[0] : null;
    const responseName = singleWidget?.kind === "turnstile"
      ? "cf-turnstile-response"
      : singleWidget?.kind === "hcaptcha"
        ? "h-captcha-response"
        : "g-recaptcha-response";
    const singleTokenWidgetResponseFieldCount = singleWidget
      ? Math.min(activeForm.querySelectorAll("textarea[name='" + responseName + "']").length, 10000)
      : 0;
    const singleTokenWidgetHasUnexpectedCaptchaEvidenceInForm = singleWidget
      ? hasUnexpectedCaptchaEvidenceInForm(activeForm, singleWidget.element)
      : false;
    return {
      turnstileWidgetCount: count(".cf-turnstile"),
      recaptchaWidgetCount: count(".g-recaptcha"),
      hcaptchaWidgetCount: count(".h-captcha"),
      recaptchaRenderScriptCount: count("script[src*='recaptcha'][src*='render=']"),
      recaptchaEnterpriseScriptCount: count("script[src*='/recaptcha/enterprise.js']"),
      recaptchaResponseFieldCount: count("textarea[name='g-recaptcha-response']"),
      hcaptchaResponseFieldCount: count("textarea[name='h-captcha-response']"),
      turnstileResponseFieldCount: count("input[name='cf-turnstile-response']"),
      captchaIframeCount: Math.min(captchaIframeCount, 10000),
      captchaImageCount: Math.min(captchaImageCount, 10000),
      dataSitekeyElementCount,
      hasCaptchaIframe: captchaIframeCount > 0,
      hasCaptchaImage: captchaImageCount > 0,
      hasDataSitekey: dataSitekeyElementCount > 0,
      singleTokenWidgetInForm: Boolean(singleWidget),
      singleTokenWidgetSiteKeyFormatValid: Boolean(singleWidget && siteKeyPattern.test(singleWidget.element.getAttribute("data-sitekey")?.trim() ?? "")),
      singleTokenWidgetResponseFieldCount,
      singleTokenWidgetHasUnexpectedCaptchaEvidenceInForm,
      singleTokenWidgetHasStableFormId: Boolean(activeForm && stableId(activeForm.id))
    };
  };
  const hasUnexpectedCaptchaEvidenceInForm = (activeForm, widget) => {
    for (const node of Array.from(activeForm.querySelectorAll(".cf-turnstile[data-sitekey], .g-recaptcha[data-sitekey], .h-captcha[data-sitekey]"))) {
      if (node !== widget && !widget.contains(node)) return true;
    }
    const unrelatedIframe = Array.from(activeForm.querySelectorAll("iframe[src*='captcha' i], iframe[src*='challenges.cloudflare.com' i]"))
      .some((node) => !widget.contains(node));
    const unrelatedKey = Array.from(activeForm.querySelectorAll("[data-sitekey]"))
      .some((node) => node !== widget && !widget.contains(node));
    return unrelatedIframe || unrelatedKey;
  };
  const hasBotChallenge = () => {
    if (root.querySelector("iframe[src*='challenges.cloudflare.com'], [class*='bot-challenge' i], [id*='bot-challenge' i]")) return true;
    const text = (root.textContent ?? "").replace(/\s+/g, " ").toLowerCase();
    return ["verify you are human", "checking your browser", "performing security verification", "just a moment"].some((marker) => text.includes(marker));
  };
  const captchaWithoutForm = () => hasBotChallenge()
    ? { kind: "bot_wall" }
    : hasCaptchaEvidence()
      ? captchaUnknown()
      : { kind: "none" };
  const emptyObservation = (formCount, captcha, publicSurface) => ({
    formCount,
    formId: null,
    formName: null,
    formAction: null,
    emailSelector: null,
    passwordSelector: null,
    passwordConfirmationSelector: null,
    usernameSelector: null,
    requiredCheckboxSelectors: [],
    submitSelector: null,
    submitCount: 0,
    unsupportedRequiredClipAount: 0,
    captcha,
    publicSurfaceExampleUrl: publicSurface
  });
  const forms = Array.from(root.querySelectorAll("form")).filter(isRegistrationForm);
  const form = forms.length === 1 ? forms[0] : null;
  if (!form) return emptyObservation(forms.length, captchaWithoutForm(), publicSurfaceExampleUrl());

  const controls = Array.from(form.querySelectorAll("input"));
  const email = exactlyOne(controls.filter((input) => input.type.toLowerCase() === "email" || /email|e-mail/i.test(input.id + " " + input.name)));
  const passwordInputs = controls.filter((input) => input.type.toLowerCase() === "password");
  const confirmation = exactlyOne(passwordInputs.filter((input) => /confirm|repeat|again|verify/i.test(input.id + " " + input.name)));
  const password = exactlyOne(passwordInputs.filter((input) => input !== confirmation));
  const username = exactlyOne(controls.filter((input) => input !== email && input !== password && input !== confirmation &&
    /(?:^|[_-])(user(?:name)?|login|nick(?:name)?|handle)(?:$|[_-])/i.test(input.id + " " + input.name)));
  const submitControls = Array.from(form.querySelectorAll("button, input")).filter(isSubmitControl);
  const submit = exactlyOne(submitControls);
  const requiredCheckboxSelectors = Array.from(form.querySelectorAll("input[type='checkbox']")).filter(isConsentCheckbox)
    .map((input) => exactRequiredCheckboxSelector(input, form))
    .filter(Boolean)
    .slice(0, 10);
  const accepted = new Set([email, password, confirmation, username].filter(Boolean));
  for (const selector of requiredCheckboxSelectors) {
    const checkbox = form.querySelector(selector);
    if (checkbox) accepted.add(checkbox);
  }
  const unsupportedRequiredClipAount = Array.from(form.querySelectorAll("input[required], select[required], textarea[required]"))
    .filter((control) => !isHiddenInput(control) && !isTokenCaptchaResponseControl(control) && !accepted.has(control)).length;
  const action = form.getAttribute("action")?.trim() || baseUrl;
  let formAction = null;
  try { formAction = new URL(action, baseUrl).toString(); } catch { /* classification fails closed */ }
  const formId = stableId(form.id);
  const formName = formId ? null : exactUniqueFormName(form);
  const formSelector = formId
    ? "form#" + formId
    : formName
      ? 'form[name="' + formName + '"]'
      : null;
  const captcha = inspectExactTokenCaptcha(form, formSelector);
  return {
    formCount: forms.length,
    formId,
    formName,
    formAction,
    emailSelector: exactInputSelector(email, form),
    passwordSelector: exactInputSelector(password, form),
    passwordConfirmationSelector: exactInputSelector(confirmation, form),
    usernameSelector: exactInputSelector(username, form),
    requiredCheckboxSelectors,
    submitSelector: exactIdSelector(submit),
    submitCount: submitControls.length,
    unsupportedRequiredClipAount,
    captcha,
    publicSurfaceExampleUrl: publicSurfaceExampleUrl()
  };

  function inspectExactTokenCaptcha(currentForm, formSelector) {
    if (hasBotChallenge()) return { kind: "bot_wall" };
    if (!formSelector) return hasCaptchaEvidence() ? captchaUnknown(currentForm) : { kind: "none" };
    const selectorFor = {
      turnstile: formSelector + " .cf-turnstile[data-sitekey]",
      recaptcha_v2: formSelector + " .g-recaptcha[data-sitekey]",
      recaptcha_v2_enterprise: formSelector + " .g-recaptcha[data-sitekey]",
      recaptcha_v3: "script[src*='recaptcha'][src*='render=']",
      hcaptcha: formSelector + " .h-captcha[data-sitekey]"
    };
    const responseFor = {
      turnstile: formSelector + " input[name='cf-turnstile-response']",
      recaptcha_v2: formSelector + " textarea[name='g-recaptcha-response']",
      recaptcha_v2_enterprise: formSelector + " textarea[name='g-recaptcha-response']",
      recaptcha_v3: formSelector + " textarea[name='g-recaptcha-response']",
      hcaptcha: formSelector + " textarea[name='h-captcha-response']"
    };
    const enterpriseScripts = document.querySelectorAll("script[src*='/recaptcha/enterprise.js']");
    if (enterpriseScripts.length > 1) return captchaUnknown(currentForm);
    const widgets = [
      ...Array.from(currentForm.querySelectorAll(".cf-turnstile[data-sitekey]")).map((element) => ({ kind: "turnstile", element })),
      ...Array.from(currentForm.querySelectorAll(".g-recaptcha[data-sitekey]")).map((element) => ({
        kind: enterpriseScripts.length === 1 ? "recaptcha_v2_enterprise" : "recaptcha_v2",
        element
      })),
      ...Array.from(currentForm.querySelectorAll(".h-captcha[data-sitekey]")).map((element) => ({ kind: "hcaptcha", element }))
    ];
    if (widgets.length === 1) {
      const widget = widgets[0];
      const siteKey = widget.element.getAttribute("data-sitekey")?.trim() ?? "";
      const responseName = widget.kind === "turnstile"
        ? "cf-turnstile-response"
        : widget.kind === "hcaptcha"
          ? "h-captcha-response"
          : "g-recaptcha-response";
      const responseTag = widget.kind === "turnstile" ? "input" : "textarea";
      const responseCount = currentForm.querySelectorAll(responseTag + "[name='" + responseName + "']").length;
      if (siteKeyPattern.test(siteKey) && responseCount === 1 && !hasUnexpectedCaptchaEvidenceInForm(currentForm, widget.element)) {
        return {
          kind: widget.kind,
          siteKey,
          siteKeySelector: selectorFor[widget.kind],
          responseSelector: responseFor[widget.kind],
          formHash: structuralFormHash(currentForm),
          ...(widget.kind === "recaptcha_v2_enterprise" ? { enterprise: true } : {})
        };
      }
      return captchaUnknown(currentForm);
    }
    if (widgets.length > 1) return captchaUnknown(currentForm);

    const iframeChallenge = exactIframeTokenChallenge(currentForm);
    if (iframeChallenge) return iframeChallenge;
    const v3 = exactV3Challenge(currentForm);
    if (v3) return v3;
    const hasRecaptchaV3Script = Boolean(document.querySelector("script[src*='recaptcha'][src*='render=']"));
    return hasCaptchaEvidence() || hasRecaptchaV3Script ? captchaUnknown(currentForm) : { kind: "none" };
    function exactV3Challenge(activeForm) {
      const scripts = Array.from(document.querySelectorAll("script[src*='recaptcha'][src*='render=']"));
      const renders = scripts.map((script) => {
        try { return new URL(script.src, baseUrl).searchParams.get("render")?.trim() ?? ""; } catch { return ""; }
      }).filter(Boolean);
      const siteKeys = [...new Set(renders)];
      const html = document.documentElement.outerHTML;
      const matches = [...html.matchAll(/grecaptcha(?:\.enterprise)?\.execute\(\s*["']([A-Za-z0-9_-]{6,256})["'][\s\S]{0,300}?action\s*:\s*["']([A-Za-z0-9_.:-]{1,100})["']/gi)];
      const exactMatches = matches.filter((match) => siteKeys.length === 1 && match[1] === siteKeys[0]);
      const actions = [...new Set(exactMatches.map((match) => match[2]))];
      const responseCount = activeForm.querySelectorAll("textarea[name='g-recaptcha-response']").length;
      if (siteKeys.length !== 1 || actions.length !== 1 || responseCount !== 1 || hasCaptchaEvidenceOutsideV3(activeForm)) return null;
      const enterprise = scripts.every((script) => /\/recaptcha\/enterprise\.js/i.test(script.src));
      return {
        kind: "recaptcha_v3",
        siteKey: siteKeys[0],
        siteKeySelector: selectorFor.recaptcha_v3,
        responseSelector: responseFor.recaptcha_v3,
        formHash: structuralFormHash(activeForm),
        action: actions[0],
        ...(enterprise ? { enterprise: true } : {})
      };
    }
    function hasCaptchaEvidenceOutsideV3(activeForm) {
      return Boolean(activeForm.querySelector("iframe[src*='captcha' i], .cf-turnstile, .g-recaptcha, .h-captcha, [data-sitekey], textarea[name='h-captcha-response'], input[name='cf-turnstile-response']"));
    }
    function exactIframeTokenChallenge(activeForm) {
      const iframeCandidates = [
        ...Array.from(activeForm.querySelectorAll("iframe[src*='recaptcha'][src*='anchor'][src*='k=']")).map((element) => ({
          kind: enterpriseScripts.length === 1 ? "recaptcha_v2_enterprise" : "recaptcha_v2",
          element,
          keyParam: "k",
          siteKeySelector: formSelector + " iframe[src*='recaptcha'][src*='anchor'][src*='k=']",
          responseSelector: formSelector + " textarea[name='g-recaptcha-response']",
          responseTag: "textarea",
          responseName: "g-recaptcha-response"
        })),
        ...Array.from(activeForm.querySelectorAll("iframe[src*='hcaptcha.com'][src*='sitekey=']")).map((element) => ({
          kind: "hcaptcha",
          element,
          keyParam: "sitekey",
          siteKeySelector: formSelector + " iframe[src*='hcaptcha.com'][src*='sitekey=']",
          responseSelector: formSelector + " textarea[name='h-captcha-response']",
          responseTag: "textarea",
          responseName: "h-captcha-response"
        })),
        ...Array.from(activeForm.querySelectorAll("iframe[src*='turnstile'][src*='sitekey=']")).map((element) => ({
          kind: "turnstile",
          element,
          keyParam: "sitekey",
          siteKeySelector: formSelector + " iframe[src*='turnstile'][src*='sitekey=']",
          responseSelector: formSelector + " input[name='cf-turnstile-response']",
          responseTag: "input",
          responseName: "cf-turnstile-response"
        }))
      ];
      if (iframeCandidates.length !== 1) return null;
      const challenge = iframeCandidates[0];
      let siteKey = "";
      try {
        siteKey = new URL(challenge.element.getAttribute("src") || "", baseUrl).searchParams.get(challenge.keyParam)?.trim() ?? "";
      } catch {
        siteKey = "";
      }
      const responseCount = activeForm.querySelectorAll(challenge.responseTag + "[name='" + challenge.responseName + "']").length;
      if (!siteKeyPattern.test(siteKey) || responseCount !== 1 || hasUnexpectedCaptchaEvidenceInForm(activeForm, challenge.element)) return null;
      return {
        kind: challenge.kind,
        siteKey,
        siteKeySelector: challenge.siteKeySelector,
        responseSelector: challenge.responseSelector,
        formHash: structuralFormHash(activeForm),
        ...(challenge.kind === "recaptcha_v2_enterprise" ? { enterprise: true } : {})
      };
    }
    function structuralFormHash(activeForm) {
      const structural = [
        "form:" + activeForm.id + ":" + (activeForm.getAttribute("name") ?? "") + ":" + (activeForm.getAttribute("action") ?? ""),
        ...Array.from(activeForm.querySelectorAll("input, textarea, select, button, iframe, [data-sitekey]"))
          .map((element) => [
            element.tagName.toLowerCase(), element.id, element.getAttribute("name") ?? "", element.getAttribute("type") ?? "",
            element.getAttribute("data-sitekey") ?? "", element.hasAttribute("required") ? "required" : ""
          ].join(":"))
      ].join("|");
      let first = 0x811c9dc5;
      let second = 0x01000193;
      for (let index = 0; index < structural.length; index += 1) {
        const code = structural.charCodeAt(index);
        first = Math.imul(first ^ code, 0x01000193);
        second = Math.imul(second ^ (code + index), 0x27d4eb2d);
      }
      return (first >>> 0).toString(16).padStart(8, "0") + (second >>> 0).toString(16).padStart(8, "0");
    }
  }
}
`;

/**
 * The generated function has no lexical closure and its `.toString()` remains
 * valid JavaScript when Playwright evaluates it in the remote document.
 */
export const inspectGenericRegistrationDocumentInBrowser = new Function(
  `return (${GENERIC_REGISTRATION_DOCUMENT_INSPECTOR_SOURCE});`
)() as (root: Element) => Omit<GenericRegistrationObservation, "observedUrl" | "observedAt">;

export function parseGenericRegistrationObservationHeader(input: string | null): GenericRegistrationObservation | undefined {
  if (!input?.trim()) return undefined;
  try {
    const parsed = JSON.parse(decodeURIComponent(input)) as GenericRegistrationObservation;
    return typeof parsed?.observedUrl === "string" &&
      typeof parsed.observedAt === "string" &&
      typeof parsed.formCount === "number"
      ? parsed
      : undefined;
  } catch {
    return undefined;
  }
}

export function serializeGenericRegistrationObservationHeader(input: GenericRegistrationObservation): string {
  return encodeURIComponent(JSON.stringify(input));
}

async function importPlaywright(): Promise<{ chromium: { launch(options: Record<string, unknown>): Promise<Browser> } }> {
  const loader = new Function("specifier", "return import(specifier)") as (specifier: string) => Promise<unknown>;
  return await loader("playwright") as { chromium: { launch(options: Record<string, unknown>): Promise<Browser> } };
}
