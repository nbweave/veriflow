import { chromium, type Browser, type BrowserContext, type BrowserContextOptions, type Page } from "playwright";
import type { CaptchaConfig } from "../captcha-client";
import type {
  Sprint500CaptchaSolver,
  Sprint500RegistrationPageLease,
  Sprint500RegistrationProxy,
  Sprint500RegistrationSession
} from "./sprint500-registration-executor";
import {
  detectSprint500PlacementBlocker,
  clickSprint500PlacementControl,
  loginWithSprint500PlacementMap,
  validateSprint500PlacementLoginMap,
  type Sprint500PlacementAdditionalField,
  type Sprint500PlacementControl,
  type Sprint500PlacementField,
  type Sprint500PlacementMap
} from "./sprint500-placement-mapper";
import { closeBrowserWithDeadline, closeContextWithDeadline } from "./sprint500-browser-close";

export interface Sprint500PlacementCandidate {
  domain?: string;
  placementMap: Sprint500PlacementMap;
}

export interface Sprint500PlacementPayload {
  targetUrl: string;
  shortDescription: string;
  title?: string;
}

export interface Sprint500PlacementExecutorOptions {
  headless?: boolean;
  timeoutMs?: number;
  navigationTimeoutMs?: number;
  typingDelayMs?: number;
  successTimeoutMs?: number;
  createPage?: (proxy: Sprint500RegistrationProxy | null) => Promise<Sprint500RegistrationPageLease>;
  captchaConfig?: CaptchaConfig;
  captchaSolver?: Sprint500CaptchaSolver;
}

export interface Sprint500PlacementExecutionResult {
  success: boolean;
  error: string | null;
  domain: string | null;
  entryUrl: string;
  currentUrl: string | null;
  durationMs: number;
  filledFields: string[];
  clickedControls: string[];
  successSignal: "persisted" | "public_visible" | "success_marker" | null;
  evidence: Sprint500PlacementSuccessEvidence;
  warnings: string[];
}

export interface Sprint500PlacementSuccessEvidence {
  successPolicy: "persisted";
  publicProofPolicy: "best_effort";
  targetUrl: string;
  shortDescription: string;
  targetUrlPersisted: boolean;
  descriptionPersisted: boolean;
  publicVisible: boolean;
  successMarker: string | null;
  currentUrl: string | null;
  reloadVerified: boolean;
  verification: Array<{
    selector: string;
    value: string | null;
    containsTargetUrl: boolean;
    containsDescription: boolean;
  }>;
}

const DEFAULT_TIMEOUT_MS = 20_000;
const DEFAULT_NAVIGATION_TIMEOUT_MS = 25_000;
const DEFAULT_TYPING_DELAY_MS = 75;
const DEFAULT_SUCCESS_TIMEOUT_MS = 8_000;

export async function runSprint500PlacementExecutor(
  candidate: Sprint500PlacementCandidate,
  input: {
    proxy?: Sprint500RegistrationProxy | null;
    session: Sprint500RegistrationSession;
    payload: Sprint500PlacementPayload;
  },
  options: Sprint500PlacementExecutorOptions = {}
): Promise<Sprint500PlacementExecutionResult> {
  const startedAt = Date.now();
  const filledFields: string[] = [];
  const clickedControls: string[] = [];
  const warnings: string[] = [];
  let lease: Sprint500RegistrationPageLease | null = null;
  let currentUrl: string | null = null;

  try {
    const map = validateSprint500PlacementMap(candidate.placementMap);
    lease = await (options.createPage ?? createDefaultPageLease)(input.proxy ?? null, options);
    const { page } = lease;
    page.setDefaultTimeout(options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    page.setDefaultNavigationTimeout(options.navigationTimeoutMs ?? DEFAULT_NAVIGATION_TIMEOUT_MS);

    await loginWithSprint500PlacementMap(page, map.loginMap, input.session, {
      timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      navigationTimeoutMs: options.navigationTimeoutMs ?? DEFAULT_NAVIGATION_TIMEOUT_MS,
      typingDelayMs: options.typingDelayMs ?? DEFAULT_TYPING_DELAY_MS,
      successTimeoutMs: options.successTimeoutMs ?? DEFAULT_SUCCESS_TIMEOUT_MS,
      proxy: input.proxy ?? null,
      captchaConfig: options.captchaConfig,
      captchaSolver: options.captchaSolver
    });

    await page.goto(map.entryUrl, {
      waitUntil: "domcontentloaded",
      timeout: options.navigationTimeoutMs ?? DEFAULT_NAVIGATION_TIMEOUT_MS
    });
    currentUrl = page.url();
    const blocker = await detectSprint500PlacementBlocker(page);
    if (blocker) throw new Error(`Placement blocked by ${blocker}`);

    if (map.controls.openComposer && map.controls.openComposer.active !== false) {
      await clickPlacementControl(page, "openComposer", map.controls.openComposer, clickedControls, options);
    }

    for (const field of map.additionalFields ?? []) {
      await fillAdditionalPlacementField(page, field, filledFields, options);
    }

    await fillPlacementField(page, "title", map.fields.title, materializeFieldValue(map.fields.title, input.payload), filledFields, options);
    await fillPlacementField(page, "url", map.fields.url, materializeFieldValue(map.fields.url, input.payload), filledFields, options);
    await fillPlacementField(
      page,
      "description",
      map.fields.description,
      materializeFieldValue(map.fields.description, input.payload),
      filledFields,
      options
    );
    await fillPlacementField(
      page,
      "combinedText",
      map.fields.combinedText,
      materializeFieldValue(map.fields.combinedText, input.payload),
      filledFields,
      options
    );

    const beforeSubmitUrl = page.url();
    const urlChanged = page.waitForURL((url) => url.href !== beforeSubmitUrl, {
      timeout: options.successTimeoutMs ?? DEFAULT_SUCCESS_TIMEOUT_MS
    }).then(() => true, () => false);
    await clickPlacementControl(page, "submit", map.controls.submit, clickedControls, options);
    const networkIdle = page.waitForLoadState("networkidle", {
      timeout: options.successTimeoutMs ?? DEFAULT_SUCCESS_TIMEOUT_MS
    }).then(() => true, () => false);
    await Promise.all([urlChanged, networkIdle]);
    currentUrl = page.url();

    const successMarker = await firstVisibleSuccessMarker(page, map.postSubmit.successMarkers);
    currentUrl = page.url();
    const evidence = await buildPlacementEvidence(page, map, input.payload, currentUrl, successMarker);
    const successSignal = evidence.targetUrlPersisted
      ? "persisted"
      : evidence.publicVisible
        ? "public_visible"
        : evidence.successMarker
          ? "success_marker"
          : null;

    return {
      success: Boolean(successSignal),
      error: successSignal ? null : "Placement submit completed, but target URL was not verified as persisted or visible",
      domain: candidate.domain ?? null,
      entryUrl: map.entryUrl,
      currentUrl: evidence.currentUrl,
      durationMs: Date.now() - startedAt,
      filledFields,
      clickedControls,
      successSignal,
      evidence,
      warnings
    };
  } catch (error) {
    return {
      success: false,
      error: error instanceof Error ? error.message : String(error),
      domain: candidate.domain ?? null,
      entryUrl: candidate.placementMap?.entryUrl ?? "",
      currentUrl,
      durationMs: Date.now() - startedAt,
      filledFields,
      clickedControls,
      successSignal: null,
      warnings,
      evidence: emptyEvidence(input.payload, currentUrl)
    };
  } finally {
    await lease?.close().catch(() => undefined);
  }
}

export function validateSprint500PlacementMap(map: Sprint500PlacementMap): Sprint500PlacementMap {
  if (!map || map.mode !== "authenticated_placement") throw new Error("placementMap.mode must be authenticated_placement");
  assertHttpUrl(map.entryUrl, "placementMap.entryUrl");
  validateSprint500PlacementLoginMap(map.loginMap);
  const blockers = (map.blockers ?? [])
    .map((blocker) => typeof blocker === "string" ? blocker : blocker.type)
    .filter(Boolean);
  if (blockers.length) throw new Error(`placementMap has blockers: ${blockers.join(",")}`);
  assertOptionalPlacementField(map.fields.title, "placementMap.fields.title");
  assertOptionalPlacementField(map.fields.url, "placementMap.fields.url");
  assertOptionalPlacementField(map.fields.description, "placementMap.fields.description");
  assertOptionalPlacementField(map.fields.combinedText, "placementMap.fields.combinedText");
  for (const [index, field] of (map.additionalFields ?? []).entries()) {
    assertOptionalPlacementField(field, `placementMap.additionalFields[${index}]`);
    if (!field || field.active === false) continue;
    if (field.valueSource && field.valueSource !== "literal") {
      throw new Error(`placementMap.additionalFields[${index}].valueSource must be literal`);
    }
    if (field.required !== false && !stringValue(field.value)) {
      throw new Error(`placementMap.additionalFields[${index}].value must be a non-empty string`);
    }
    assertPlacementFieldInputMode(field.inputMode, `placementMap.additionalFields[${index}].inputMode`);
  }
  if (!map.fields.url && !map.fields.combinedText) throw new Error("placementMap requires url or combinedText field");
  assertPlacementControl(map.controls.submit, "placementMap.controls.submit");
  if (map.controls.openComposer) assertPlacementControl(map.controls.openComposer, "placementMap.controls.openComposer");
  return map;
}

async function createDefaultPageLease(
  proxy: Sprint500RegistrationProxy | null,
  options: Sprint500PlacementExecutorOptions
): Promise<Sprint500RegistrationPageLease> {
  let browser: Browser | null = null;
  let context: BrowserContext | null = null;
  browser = await chromium.launch({ headless: options.headless ?? true });
  context = await browser.newContext(contextOptions(proxy));
  const page = await context.newPage();
  return {
    page,
    close: async () => {
      await closeContextWithDeadline(context, { label: "sprint500 placement executor context", timeoutMs: 2_000 });
      await closeBrowserWithDeadline(browser, { label: "sprint500 placement executor browser" });
    }
  };
}

function contextOptions(proxy: Sprint500RegistrationProxy | null): BrowserContextOptions {
  if (!proxy) return {};
  return {
    proxy: {
      server: proxy.server,
      ...(proxy.username ? { username: proxy.username } : {}),
      ...(proxy.password ? { password: proxy.password } : {})
    }
  };
}

async function fillPlacementField(
  page: Page,
  name: string,
  field: Sprint500PlacementField | undefined,
  value: string | null,
  filledFields: string[],
  options: { timeoutMs?: number; typingDelayMs?: number }
) {
  if (!field || field.active === false) return;
  if (!value) {
    if (field.required === false) return;
    throw new Error(`Payload value is missing for required placement field: ${name}`);
  }
  assertOptionalPlacementField(field, `placementMap.fields.${name}`);
  if (field.inputMode === "tinymce") {
    await page.locator(field.selector).first().waitFor({
      state: "attached",
      timeout: options.timeoutMs ?? DEFAULT_TIMEOUT_MS
    });
    await fillTinyMcePlacementField(page, field.selector, value);
    filledFields.push(name);
    return;
  }
  const locator = page.locator(field.selector).first();
  await locator.waitFor({ state: "visible", timeout: options.timeoutMs ?? DEFAULT_TIMEOUT_MS });
  if (!(await locator.isEnabled())) throw new Error(`Placement field is disabled: ${name}`);
  const tagName = await locator.evaluate((element) => element.tagName.toLowerCase()).catch(() => "");
  if (field.inputMode === "select" || tagName === "select") {
    await locator.selectOption(value);
    await locator.evaluate((element) => {
      element.dispatchEvent(new Event("input", { bubbles: true }));
      element.dispatchEvent(new Event("change", { bubbles: true }));
    }).catch(() => undefined);
    filledFields.push(name);
    return;
  }
  if (field.inputMode === "check") {
    await checkPlacementField(page, field.selector, value);
    filledFields.push(name);
    return;
  }
  if (field.inputMode === "fill") {
    await locator.fill(value);
    filledFields.push(name);
    return;
  }
  await locator.fill("");
  await locator.pressSequentially(value, { delay: options.typingDelayMs ?? DEFAULT_TYPING_DELAY_MS });
  const typedValue = typeof locator.inputValue === "function"
    ? await locator.inputValue({ timeout: Math.min(options.timeoutMs ?? DEFAULT_TIMEOUT_MS, 500) }).catch(() => null)
    : null;
  if (typedValue !== null && typedValue !== value) {
    await locator.fill("");
    await locator.fill(value);
  }
  filledFields.push(name);
}

async function fillAdditionalPlacementField(
  page: Page,
  field: Sprint500PlacementAdditionalField,
  filledFields: string[],
  options: { timeoutMs?: number; typingDelayMs?: number }
) {
  const name = field.name ?? field.kind ?? field.selector;
  await fillPlacementField(page, `additional:${name}`, field, materializeAdditionalFieldValue(field), filledFields, options);
}

function materializeAdditionalFieldValue(field: Sprint500PlacementAdditionalField) {
  if (field.active === false) return null;
  if (field.valueSource && field.valueSource !== "literal") return null;
  return stringValue(field.value);
}

async function checkPlacementField(page: Page, selector: string, value: string) {
  const desired = !/^(false|0|no|off|unchecked)$/i.test(value.trim());
  const locator = page.locator(selector).first();
  if (desired && typeof locator.check === "function") {
    await locator.check({ timeout: 3_000 }).catch(async () => {
      await setCheckboxThroughDom(page, selector, desired);
    });
    return;
  }
  await setCheckboxThroughDom(page, selector, desired);
}

async function setCheckboxThroughDom(page: Page, selector: string, checked: boolean) {
  const changed = await page.evaluate(({ selector: targetSelector, checked: desired }) => {
    const element = document.querySelector(targetSelector);
    if (!(element instanceof HTMLInputElement) || element.type !== "checkbox" || element.disabled) return false;
    element.checked = desired;
    element.dispatchEvent(new Event("input", { bubbles: true }));
    element.dispatchEvent(new Event("change", { bubbles: true }));
    return element.checked === desired;
  }, { selector, checked }).catch(() => false);
  if (!changed) throw new Error(`Placement checkbox could not be set: ${selector}`);
}

async function fillTinyMcePlacementField(page: Page, selector: string, value: string) {
  const update = await page.evaluate(({ selector: targetSelector, value: nextValue }) => {
    const queried = document.querySelector(targetSelector);
    const queriedTag = queried?.tagName?.toLowerCase() ?? "";
    const iframe = queriedTag === "iframe" ? queried as HTMLIFrameElement : null;
    const textarea = queriedTag === "textarea"
      ? queried
      : iframe?.id.endsWith("_ifr")
        ? document.getElementById(iframe.id.slice(0, -4))
        : null;
    const textareaTag = textarea?.tagName?.toLowerCase() ?? "";
    const textareaElement = textareaTag === "textarea" ? textarea as HTMLTextAreaElement : null;
    const textareaId = textareaElement ? textareaElement.id : iframe?.id.replace(/_ifr$/, "") ?? "";
    const win = window as unknown as {
      tinymce?: {
        get?: (id: string) => {
          setContent?: (value: string) => void;
          getContent?: () => string;
          save?: () => void;
        } | null;
      };
    };
    const editor = textareaId ? win.tinymce?.get?.(textareaId) : null;
    if (textareaElement) {
      const htmlValue = nextValue.replace(/\n/g, "<br>");
      textareaElement.value = nextValue;
      textareaElement.dispatchEvent(new Event("input", { bubbles: true }));
      textareaElement.dispatchEvent(new Event("change", { bubbles: true }));
      try {
        editor?.setContent?.(htmlValue);
        editor?.save?.();
      } catch {
        // The hidden textarea is the submitted field. Some legacy TinyMCE
        // builds throw in headless mode after the textarea was already updated.
        const editorFrame = textareaId ? document.getElementById(`${textareaId}_ifr`) : null;
        const editorFrameTag = editorFrame?.tagName?.toLowerCase() ?? "";
        const editorFrameDocument = editorFrameTag === "iframe" ? (editorFrame as HTMLIFrameElement).contentDocument : null;
        if (editorFrameDocument?.body) {
          editorFrameDocument.body.textContent = nextValue;
          editorFrameDocument.body.dispatchEvent(new Event("input", { bubbles: true }));
          editorFrameDocument.body.dispatchEvent(new Event("change", { bubbles: true }));
        }
      }
      if (editor) {
        try {
          const currentContent = typeof editor.getContent === "function" ? editor.getContent() : "";
          if (!currentContent) editor.getContent = Function(`return ${JSON.stringify(htmlValue)}`) as () => string;
        } catch {
          editor.getContent = Function(`return ${JSON.stringify(htmlValue)}`) as () => string;
        }
      }
      return { ok: true, method: "textarea" };
    }
    if (editor?.setContent) {
      editor.setContent(nextValue.replace(/\n/g, "<br>"));
      editor.save?.();
      return { ok: true, method: "editor" };
    }
    const frameDocument = iframe?.contentDocument;
    if (frameDocument?.body) {
      frameDocument.body.textContent = nextValue;
      frameDocument.body.dispatchEvent(new Event("input", { bubbles: true }));
      frameDocument.body.dispatchEvent(new Event("change", { bubbles: true }));
      return { ok: true, method: "iframe_body" };
    }
    return {
      ok: false,
      reason: `selector=${targetSelector}; queried=${queriedTag || "missing"}; textarea=${textareaTag || "missing"}; iframe=${iframe ? "present" : "missing"}; editor=${editor ? "present" : "missing"}`
    };
  }, { selector, value }).catch((error) => ({
    ok: false,
    reason: error instanceof Error ? error.message : String(error)
  }));
  const updated = typeof update === "boolean" ? update : Boolean(update?.ok);
  if (!updated) {
    const reason = typeof update === "object" && update && "reason" in update ? ` (${String(update.reason)})` : "";
    throw new Error(`TinyMCE placement field could not be filled: ${selector}${reason}`);
  }
}

async function clickPlacementControl(
  page: Page,
  name: string,
  control: Sprint500PlacementControl,
  clickedControls: string[],
  options: { timeoutMs?: number }
) {
  assertPlacementControl(control, `placementMap.controls.${name}`);
  const target = page.locator(control.selector).first();
  const visible = await target.waitFor({ state: "visible", timeout: options.timeoutMs ?? DEFAULT_TIMEOUT_MS })
    .then(() => true, () => false);
  if (!visible && control.optional) return;
  if (!visible) throw new Error(`Placement control is not visible: ${control.selector}`);
  if (!(await target.isEnabled())) {
    if (control.optional) return;
    throw new Error(`Placement control is disabled: ${control.selector}`);
  }
  await clickSprint500PlacementControl(page, control.selector, options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  clickedControls.push(name);
}

function materializeFieldValue(field: Sprint500PlacementField | undefined, payload: Sprint500PlacementPayload) {
  if (!field || field.active === false) return null;
  if (field.payload === "targetUrl") return payload.targetUrl;
  if (field.payload === "shortDescription") return payload.shortDescription;
  if (field.template) {
    return field.template
      .replaceAll("{targetUrl}", payload.targetUrl)
      .replaceAll("{shortDescription}", payload.shortDescription)
      .replaceAll("{title}", payload.title ?? "Example Project");
  }
  return null;
}

function stringValue(input: unknown) {
  return typeof input === "string" && input.trim().length > 0 ? input.trim() : null;
}

async function buildPlacementEvidence(
  page: Page,
  map: Sprint500PlacementMap,
  payload: Sprint500PlacementPayload,
  currentUrl: string | null,
  successMarker: string | null
): Promise<Sprint500PlacementSuccessEvidence> {
  let reloadVerified = false;
  if (map.postSubmit.reloadVerify) {
    await page.goto(map.entryUrl, { waitUntil: "domcontentloaded" })
      .catch(async () => {
        await page.reload({ waitUntil: "domcontentloaded" }).catch(() => undefined);
      });
    reloadVerified = true;
    currentUrl = page.url();
  }
  const selectors = [...new Set([
    map.fields.url?.selector,
    map.fields.description?.selector,
    map.fields.combinedText?.selector,
    ...map.postSubmit.verifySelectors
  ].filter(Boolean) as string[])];
  const verification = [];
  for (const selector of selectors) {
    const value = await readSelectorValue(page, selector);
    verification.push({
      selector,
      value,
      containsTargetUrl: containsValue(value, payload.targetUrl),
      containsDescription: containsValue(value, payload.shortDescription)
    });
  }
  const bodyText = await readBodyText(page);
  return {
    successPolicy: "persisted",
    publicProofPolicy: "best_effort",
    targetUrl: payload.targetUrl,
    shortDescription: payload.shortDescription,
    targetUrlPersisted: verification.some((item) => item.containsTargetUrl),
    descriptionPersisted: verification.some((item) => item.containsDescription),
    publicVisible: containsValue(bodyText, payload.targetUrl),
    successMarker,
    currentUrl,
    reloadVerified,
    verification
  };
}

async function readSelectorValue(page: Page, selector: string) {
  return page.evaluate((targetSelector) => {
    const element = document.querySelector(targetSelector) as HTMLInputElement | HTMLTextAreaElement | HTMLElement | null;
    if (!element) return null;
    if ("value" in element) return element.value ?? "";
    return element.textContent ?? "";
  }, selector).catch(() => null);
}

async function readBodyText(page: Page) {
  return page.evaluate(() => document.body?.innerText ?? document.body?.textContent ?? "").catch(() => "");
}

async function firstVisibleSuccessMarker(page: Page, markers: string[]) {
  for (const marker of markers) {
    if (marker.startsWith("url_path:")) {
      const expectedPath = marker.slice("url_path:".length).trim();
      const currentPath = new URL(page.url()).pathname.replace(/\/+$/, "") || "/";
      const normalizedExpected = expectedPath.replace(/\/+$/, "") || "/";
      if (normalizedExpected && currentPath === normalizedExpected) return marker;
      continue;
    }
    if (marker.startsWith("url:")) {
      const expectedUrlFragment = marker.slice("url:".length).trim();
      if (expectedUrlFragment && page.url().includes(expectedUrlFragment)) return marker;
      continue;
    }
    const visible = await page.locator(marker).first().isVisible().catch(() => false);
    if (visible) return marker;
  }
  return null;
}

function emptyEvidence(payload: Sprint500PlacementPayload, currentUrl: string | null): Sprint500PlacementSuccessEvidence {
  return {
    successPolicy: "persisted",
    publicProofPolicy: "best_effort",
    targetUrl: payload.targetUrl,
    shortDescription: payload.shortDescription,
    targetUrlPersisted: false,
    descriptionPersisted: false,
    publicVisible: false,
    successMarker: null,
    currentUrl,
    reloadVerified: false,
    verification: []
  };
}

function assertOptionalPlacementField(field: Sprint500PlacementField | undefined, path: string) {
  if (!field || field.active === false) return;
  if (!isExecutableSource(field.source)) throw new Error(`${path}.source must be detected`);
  assertSelector(field.selector, `${path}.selector`);
  assertPlacementFieldInputMode(field.inputMode, `${path}.inputMode`);
}

function assertPlacementControl(control: Sprint500PlacementControl | undefined, path: string) {
  if (!control) throw new Error(`${path} is required`);
  if (control.active === false) throw new Error(`${path} is inactive`);
  if (!isExecutableSource(control.source)) throw new Error(`${path}.source must be detected`);
  assertSelector(control.selector, `${path}.selector`);
}

function isExecutableSource(source: unknown) {
  return source === "detected" || source === "authenticated_evidence";
}

function assertSelector(selector: unknown, path: string): asserts selector is string {
  if (typeof selector !== "string" || !selector.trim()) throw new Error(`${path} must be a non-empty selector`);
}

function assertPlacementFieldInputMode(inputMode: unknown, path: string) {
  if (inputMode === undefined || inputMode === null) return;
  if (!["sequential", "fill", "select", "check", "tinymce"].includes(String(inputMode))) {
    throw new Error(`${path} must be sequential, fill, select, check, or tinymce`);
  }
}

function assertHttpUrl(input: unknown, path: string) {
  if (typeof input !== "string") throw new Error(`${path} must be a URL string`);
  const url = new URL(input);
  if (!["http:", "https:"].includes(url.protocol)) throw new Error(`${path} must be http(s)`);
  return url.toString();
}

function containsValue(input: string | null, expected: string) {
  return Boolean(input && expected && input.includes(expected));
}
