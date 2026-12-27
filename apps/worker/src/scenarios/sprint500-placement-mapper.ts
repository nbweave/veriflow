import { chromium, type Browser, type BrowserContext, type BrowserContextOptions, type Page } from "playwright";
import type {
  Sprint500CaptchaSolver,
  Sprint500SupportedCaptchaKind,
  Sprint500RegistrationPageLease,
  Sprint500RegistrationProxy,
  Sprint500RegistrationSession
} from "./sprint500-registration-executor";
import { solveCaptcha, type CaptchaConfig, type CaptchaProxy, type LegacyCaptchaSolveResult } from "../captcha-client";
import { closeBrowserWithDeadline, closeContextWithDeadline } from "./sprint500-browser-close";

export type Sprint500PlacementFieldSource = "detected" | "authenticated_evidence" | string;
export type Sprint500PlacementFieldInputMode = "sequential" | "fill" | "select" | "check" | "tinymce";
export type Sprint500PlacementType = "profile_fields" | "new_topic" | "reply" | "about_page" | "listing" | "note" | "unknown";

export interface Sprint500PlacementField {
  selector: string;
  source: Sprint500PlacementFieldSource;
  kind?: string;
  required?: boolean;
  payload?: "targetUrl" | "shortDescription";
  template?: string;
  active?: boolean;
  inputMode?: Sprint500PlacementFieldInputMode;
  evidence?: string[];
}

export interface Sprint500PlacementAdditionalField extends Sprint500PlacementField {
  name?: string;
  value?: string;
  valueSource?: "literal" | string;
}

export interface Sprint500PlacementControl {
  selector: string;
  source: Sprint500PlacementFieldSource;
  optional?: boolean;
  active?: boolean;
  evidence?: string[];
}

export interface Sprint500PlacementLoginCaptchaContract {
  kind?: Sprint500SupportedCaptchaKind | "recaptcha" | "recaptcha_v2_enterprise" | "hcaptcha" | string;
  type?: Sprint500SupportedCaptchaKind | "recaptcha" | "hcaptcha" | string;
  captchaType?: Sprint500SupportedCaptchaKind | "recaptcha" | "hcaptcha" | string;
  source?: string;
  siteKey?: string;
  websiteKey?: string;
  siteKeySelector?: string;
  responseSelector: string;
  action?: string;
  minScore?: number;
  isEnterprise?: boolean;
}

export interface Sprint500PlacementLoginMap {
  loginUrl: string;
  fields: {
    email?: Sprint500PlacementField;
    password?: Sprint500PlacementField;
    username?: Sprint500PlacementField;
  };
  captcha?: Sprint500PlacementLoginCaptchaContract;
  openLogin?: Sprint500PlacementControl;
  submit: Sprint500PlacementControl;
  successMarkers?: string[];
}

export interface Sprint500PlacementMap {
  version?: number;
  mode: "authenticated_placement";
  platformFamily?: string;
  placementType: Sprint500PlacementType;
  entryUrl: string;
  requiresLogin: true;
  loginMap: Sprint500PlacementLoginMap;
  fields: {
    url?: Sprint500PlacementField;
    description?: Sprint500PlacementField;
    combinedText?: Sprint500PlacementField;
    title?: Sprint500PlacementField;
  };
  additionalFields?: Sprint500PlacementAdditionalField[];
  controls: {
    openComposer?: Sprint500PlacementControl;
    submit: Sprint500PlacementControl;
  };
  postSubmit: {
    waitFor: Array<"url_changed" | "network_idle" | "success_marker">;
    successMarkers: string[];
    reloadVerify: boolean;
    verifySelectors: string[];
  };
  successPolicy: "persisted";
  publicProofPolicy: "best_effort";
  blockers?: Array<{ type?: string; message?: string } | string>;
}

export interface Sprint500PlacementMapperCandidate {
  domain?: string;
  platformFamily?: string;
  placementType?: Sprint500PlacementType;
  entryUrl: string;
  loginMap: Sprint500PlacementLoginMap;
}

export interface Sprint500AuthenticatedPlacementMapperOptions {
  headless?: boolean;
  timeoutMs?: number;
  navigationTimeoutMs?: number;
  typingDelayMs?: number;
  successTimeoutMs?: number;
  createPage?: (proxy: Sprint500RegistrationProxy | null) => Promise<Sprint500RegistrationPageLease>;
  captchaConfig?: CaptchaConfig;
  captchaSolver?: Sprint500CaptchaSolver;
}

export interface Sprint500PlacementMappingResult {
  success: boolean;
  error: string | null;
  placementMap: Sprint500PlacementMap | null;
  blockers: string[];
  currentUrl: string | null;
  durationMs: number;
  evidence: Sprint500PlacementMappingEvidence;
  warnings: string[];
}

export interface Sprint500PlacementMappingEvidence {
  entryUrl: string;
  loginUrl: string;
  loginSignal: Sprint500PlacementLoginSignal | null;
  detectedFields: Array<{ kind: string; selector: string; evidence: string[] }>;
  detectedControls: Array<{ kind: string; selector: string; evidence: string[] }>;
}

export type Sprint500PlacementLoginSignal = "url_changed" | "success_marker" | "network_idle";

const DEFAULT_TIMEOUT_MS = 20_000;
const DEFAULT_NAVIGATION_TIMEOUT_MS = 25_000;
const DEFAULT_TYPING_DELAY_MS = 75;
const DEFAULT_SUCCESS_TIMEOUT_MS = 8_000;
const DEFAULT_SUCCESS_MARKERS = [
  "text=/saved|updated|posted|submitted|pending moderation|awaiting approval|profile updated/i"
];

export async function runSprint500AuthenticatedPlacementMapper(
  candidate: Sprint500PlacementMapperCandidate,
  input: {
    proxy?: Sprint500RegistrationProxy | null;
    session: Sprint500RegistrationSession;
  },
  options: Sprint500AuthenticatedPlacementMapperOptions = {}
): Promise<Sprint500PlacementMappingResult> {
  const startedAt = Date.now();
  const warnings: string[] = [];
  let lease: Sprint500RegistrationPageLease | null = null;
  let currentUrl: string | null = null;
  let loginSignal: Sprint500PlacementLoginSignal | null = null;

  try {
    validateSprint500PlacementLoginMap(candidate.loginMap);
    assertHttpUrl(candidate.entryUrl, "entryUrl");
    lease = await (options.createPage ?? createDefaultPageLease)(input.proxy ?? null, options);
    const { page } = lease;
    page.setDefaultTimeout(options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    page.setDefaultNavigationTimeout(options.navigationTimeoutMs ?? DEFAULT_NAVIGATION_TIMEOUT_MS);

    loginSignal = await loginWithSprint500PlacementMap(page, candidate.loginMap, input.session, {
      timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      navigationTimeoutMs: options.navigationTimeoutMs ?? DEFAULT_NAVIGATION_TIMEOUT_MS,
      typingDelayMs: options.typingDelayMs ?? DEFAULT_TYPING_DELAY_MS,
      successTimeoutMs: options.successTimeoutMs ?? DEFAULT_SUCCESS_TIMEOUT_MS,
      proxy: input.proxy ?? null,
      captchaConfig: options.captchaConfig,
      captchaSolver: options.captchaSolver
    });

    await page.goto(candidate.entryUrl, {
      waitUntil: "domcontentloaded",
      timeout: options.navigationTimeoutMs ?? DEFAULT_NAVIGATION_TIMEOUT_MS
    });
    currentUrl = page.url();

    const blocker = await detectSprint500PlacementBlocker(page);
    if (blocker) {
      return failedMapping(candidate, {
        startedAt,
        currentUrl,
        loginSignal,
        error: `Placement mapping blocked by ${blocker}`,
        blockers: [blocker],
        warnings
      });
    }

    const observation = normalizePlacementObservation(await page.evaluate(PLACEMENT_SURFACE_OBSERVER_SCRIPT));
    const placementMap = buildPlacementMap(candidate, observation);
    if (!placementMap) {
      return failedMapping(candidate, {
        startedAt,
        currentUrl,
        loginSignal,
        error: "No bounded placement surface was detected",
        blockers: ["placement_surface_not_found"],
        evidence: observation,
        warnings
      });
    }

    return {
      success: true,
      error: null,
      placementMap,
      blockers: [],
      currentUrl,
      durationMs: Date.now() - startedAt,
      warnings,
      evidence: {
        entryUrl: candidate.entryUrl,
        loginUrl: candidate.loginMap.loginUrl,
        loginSignal,
        detectedFields: observation.fields,
        detectedControls: observation.controls
      }
    };
  } catch (error) {
    return failedMapping(candidate, {
      startedAt,
      currentUrl,
      loginSignal,
      error: error instanceof Error ? error.message : String(error),
      blockers: ["mapping_error"],
      warnings
    });
  } finally {
    await lease?.close().catch(() => undefined);
  }
}

export async function loginWithSprint500PlacementMap(
  page: Page,
  loginMap: Sprint500PlacementLoginMap,
  session: Sprint500RegistrationSession,
  options: {
    timeoutMs?: number;
    navigationTimeoutMs?: number;
    typingDelayMs?: number;
    successTimeoutMs?: number;
    proxy?: Sprint500RegistrationProxy | null;
    captchaConfig?: CaptchaConfig;
    captchaSolver?: Sprint500CaptchaSolver;
  } = {}
): Promise<Sprint500PlacementLoginSignal> {
  validateSprint500PlacementLoginMap(loginMap);
  await page.goto(loginMap.loginUrl, {
    waitUntil: "domcontentloaded",
    timeout: options.navigationTimeoutMs ?? DEFAULT_NAVIGATION_TIMEOUT_MS
  });
  const blocker = await detectSprint500PlacementBlocker(page);
  if (blocker && blocker !== "oauth_only" && (blocker !== "captcha" || !loginMap.captcha)) {
    throw new Error(`Login blocked by ${blocker}`);
  }

  if (loginMap.openLogin && loginMap.openLogin.active !== false) {
    await clickSprint500PlacementControl(page, loginMap.openLogin.selector, options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  }

  if (loginMap.captcha) {
    await solveAndInjectPlacementLoginCaptcha(page, loginMap.captcha, {
      loginUrl: loginMap.loginUrl,
      proxy: options.proxy ?? null,
      config: options.captchaConfig,
      solver: options.captchaSolver
    });
  }

  await typeDetectedPlacementField(
    page,
    "email",
    loginMap.fields.email,
    resolvePlacementLoginFieldValue(loginMap.fields.email, "email", session),
    options
  );
  await typeDetectedPlacementField(page, "password", loginMap.fields.password, session.password, options);
  await typeDetectedPlacementField(
    page,
    "username",
    loginMap.fields.username,
    resolvePlacementLoginFieldValue(loginMap.fields.username, "username", session),
    options
  );

  const beforeSubmitUrl = page.url();
  const urlChanged = waitForUrlChange(page, beforeSubmitUrl, options.successTimeoutMs ?? DEFAULT_SUCCESS_TIMEOUT_MS);
  await clickSprint500PlacementControl(page, loginMap.submit.selector, options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const networkIdle = page.waitForLoadState("networkidle", {
    timeout: options.successTimeoutMs ?? DEFAULT_SUCCESS_TIMEOUT_MS
  }).then(() => true, () => false);
  const [changed, idle] = await Promise.all([urlChanged, networkIdle]);
  const marker = await firstVisibleMarker(page, loginMap.successMarkers ?? []);
  const credentialFailure = await firstVisibleLoginFailureMarker(page);
  if (credentialFailure) {
    throw new Error(`placement_login_failed: ${credentialFailure}`);
  }
  const loginSurfaceVisible = await isSprint500LoginSurfaceVisible(page, loginMap);
  if (loginSurfaceVisible && !marker) {
    throw new Error("placement_login_failed: login form remained visible after submit");
  }
  return changed ? "url_changed" : marker ? "success_marker" : idle ? "network_idle" : "network_idle";
}

export async function clickSprint500PlacementControl(page: Page, selector: string, timeoutMs = DEFAULT_TIMEOUT_MS) {
  const control = page.locator(selector).first();
  await control.waitFor({ state: "visible", timeout: timeoutMs });
  if (!(await control.isEnabled())) throw new Error(`Placement control is disabled: ${selector}`);
  try {
    await control.click({ timeout: Math.min(timeoutMs, 3_000) });
  } catch (error) {
    const clicked = await page.evaluate(({ selector: controlSelector }) => {
      const element = document.querySelector(controlSelector);
      if (!(element instanceof HTMLElement)) return false;
      if (
        (element instanceof HTMLButtonElement || element instanceof HTMLInputElement) &&
        element.disabled
      ) {
        return false;
      }
      element.click();
      return true;
    }, { selector }).catch(() => false);
    if (!clicked) throw error;
  }
}

export async function detectSprint500PlacementBlocker(page: Page): Promise<string | null> {
  const checks: Array<{ type: string; selector: string }> = [
    { type: "captcha", selector: "iframe[src*='captcha'], iframe[src*='recaptcha'], .g-recaptcha, .h-captcha, .cf-turnstile" },
    { type: "captcha", selector: "text=/captcha|recaptcha|hcaptcha|turnstile|verify you are human/i" },
    { type: "oauth_only", selector: "text=/continue with google|sign in with google|facebook login|oauth/i" },
    { type: "phone_required", selector: "text=/phone number|sms verification|verify.*phone/i" },
    { type: "paywall", selector: "text=/upgrade|subscribe|paid plan|payment required|billing/i" }
  ];
  for (const check of checks) {
    const visible = await page.locator(check.selector).first().isVisible().catch(() => false);
    if (!visible) continue;
    if (check.type === "oauth_only" && await hasNativePasswordLoginSurface(page)) continue;
    return check.type;
  }
  return null;
}

async function hasNativePasswordLoginSurface(page: Page) {
  const passwordVisible = await page.locator("input[type='password'], input[name*='pass' i], input[id*='pass' i]").first().isVisible().catch(() => false);
  if (!passwordVisible) return false;
  return page.locator("input[type='email'], input[name*='email' i], input[id*='email' i], input[name*='login' i], input[id*='login' i]").first()
    .isVisible()
    .catch(() => false);
}

export function validateSprint500PlacementLoginMap(loginMap: Sprint500PlacementLoginMap) {
  assertHttpUrl(loginMap.loginUrl, "loginMap.loginUrl");
  assertExecutableField(loginMap.fields.email, "loginMap.fields.email");
  assertExecutableField(loginMap.fields.password, "loginMap.fields.password");
  assertOptionalExecutableField(loginMap.fields.username, "loginMap.fields.username");
  assertExecutableControl(loginMap.submit, "loginMap.submit");
}

async function createDefaultPageLease(
  proxy: Sprint500RegistrationProxy | null,
  options: Sprint500AuthenticatedPlacementMapperOptions
): Promise<Sprint500RegistrationPageLease> {
  let browser: Browser | null = null;
  let context: BrowserContext | null = null;
  browser = await chromium.launch({ headless: options.headless ?? true });
  context = await browser.newContext(contextOptions(proxy));
  const page = await context.newPage();
  return {
    page,
    close: async () => {
      await closeContextWithDeadline(context, { label: "sprint500 placement mapper context", timeoutMs: 2_000 });
      await closeBrowserWithDeadline(browser, { label: "sprint500 placement mapper browser" });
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

async function typeDetectedPlacementField(
  page: Page,
  name: string,
  field: Sprint500PlacementField | undefined,
  value: string | undefined,
  options: { timeoutMs?: number; typingDelayMs?: number }
) {
  if (!field || field.active === false) return;
  if (!value) {
    if (field.required === false) return;
    throw new Error(`Session value is missing for required login field: ${name}`);
  }
  assertExecutableField(field, `loginMap.fields.${name}`);
  const locator = page.locator(field.selector).first();
  await locator.waitFor({ state: "visible", timeout: options.timeoutMs ?? DEFAULT_TIMEOUT_MS });
  if (!(await locator.isEnabled())) throw new Error(`Login field is disabled: ${name}`);
  await locator.fill("");
  await locator.pressSequentially(value, { delay: options.typingDelayMs ?? DEFAULT_TYPING_DELAY_MS });
  const typedValue = typeof locator.inputValue === "function"
    ? await locator.inputValue({ timeout: Math.min(options.timeoutMs ?? DEFAULT_TIMEOUT_MS, 500) }).catch(() => null)
    : null;
  if (typedValue !== null && typedValue !== value) {
    await locator.fill("");
    await locator.fill(value);
  }
}

function buildPlacementMap(
  candidate: Sprint500PlacementMapperCandidate,
  observation: PlacementSurfaceObservation
): Sprint500PlacementMap | null {
  const url = firstField(observation, "url");
  const description = firstField(observation, "description");
  const combinedText = firstField(observation, "combinedText");
  const title = firstField(observation, "title");
  const submit = firstControl(observation, "submit");
  const openComposer = firstControl(observation, "openComposer");
  if (!submit) return null;
  if (!url && !description && !combinedText) return null;

  const placementType = candidate.placementType ?? inferPlacementType({ url, description, combinedText, title, openComposer });
  return {
    version: 1,
    mode: "authenticated_placement",
    ...(candidate.platformFamily ? { platformFamily: candidate.platformFamily } : {}),
    placementType,
    entryUrl: candidate.entryUrl,
    requiresLogin: true,
    loginMap: candidate.loginMap,
    fields: {
      ...(url ? { url: toPlacementField(url, { required: true, payload: "targetUrl" }) } : {}),
      ...(description ? { description: toPlacementField(description, { required: false, payload: "shortDescription" }) } : {}),
      ...(combinedText ? { combinedText: toPlacementField(combinedText, { required: false, template: "{shortDescription}\n{targetUrl}" }) } : {}),
      ...(title ? { title: toPlacementField(title, { required: false, template: "Example Project" }) } : {})
    },
    controls: {
      ...(openComposer ? { openComposer: toPlacementControl(openComposer, { optional: true }) } : {}),
      submit: toPlacementControl(submit)
    },
    postSubmit: {
      waitFor: ["url_changed", "network_idle", "success_marker"],
      successMarkers: DEFAULT_SUCCESS_MARKERS,
      reloadVerify: true,
      verifySelectors: [...new Set([url?.selector, description?.selector, combinedText?.selector].filter(Boolean) as string[])]
    },
    successPolicy: "persisted",
    publicProofPolicy: "best_effort",
    blockers: []
  };
}

function inferPlacementType(input: {
  url: PlacementSurfaceItem | null;
  description: PlacementSurfaceItem | null;
  combinedText: PlacementSurfaceItem | null;
  title: PlacementSurfaceItem | null;
  openComposer: PlacementSurfaceItem | null;
}): Sprint500PlacementType {
  if (input.url || input.description) return "profile_fields";
  if (input.title || input.openComposer) return "new_topic";
  if (input.combinedText) return "note";
  return "unknown";
}

function toPlacementField(
  item: PlacementSurfaceItem,
  options: { required?: boolean; payload?: Sprint500PlacementField["payload"]; template?: string } = {}
): Sprint500PlacementField {
  return {
    selector: item.selector,
    source: "detected",
    ...(options.required === undefined ? {} : { required: options.required }),
    ...(options.payload ? { payload: options.payload } : {}),
    ...(options.template ? { template: options.template } : {}),
    evidence: item.evidence
  };
}

function toPlacementControl(
  item: PlacementSurfaceItem,
  options: { optional?: boolean } = {}
): Sprint500PlacementControl {
  return {
    selector: item.selector,
    source: "detected",
    ...(options.optional === undefined ? {} : { optional: options.optional }),
    evidence: item.evidence
  };
}

function firstField(observation: PlacementSurfaceObservation, kind: string) {
  return observation.fields.find((field) => field.kind === kind) ?? null;
}

function firstControl(observation: PlacementSurfaceObservation, kind: string) {
  return observation.controls.find((control) => control.kind === kind) ?? null;
}

function failedMapping(
  candidate: Sprint500PlacementMapperCandidate,
  input: {
    startedAt: number;
    currentUrl: string | null;
    loginSignal: Sprint500PlacementLoginSignal | null;
    error: string;
    blockers: string[];
    evidence?: PlacementSurfaceObservation;
    warnings: string[];
  }
): Sprint500PlacementMappingResult {
  return {
    success: false,
    error: input.error,
    placementMap: null,
    blockers: input.blockers,
    currentUrl: input.currentUrl,
    durationMs: Date.now() - input.startedAt,
    warnings: input.warnings,
    evidence: {
      entryUrl: candidate.entryUrl,
      loginUrl: candidate.loginMap.loginUrl,
      loginSignal: input.loginSignal,
      detectedFields: input.evidence?.fields ?? [],
      detectedControls: input.evidence?.controls ?? []
    }
  };
}

async function waitForUrlChange(page: Page, beforeSubmitUrl: string, timeoutMs: number) {
  return page.waitForURL((url) => url.href !== beforeSubmitUrl, { timeout: timeoutMs }).then(() => true, () => false);
}

async function firstVisibleMarker(page: Page, markers: string[]) {
  for (const marker of markers) {
    const visible = await page.locator(marker).first().isVisible().catch(() => false);
    if (visible) return marker;
  }
  return null;
}

async function firstVisibleLoginFailureMarker(page: Page) {
  const markers = [
    "text=/wrong username or password|wrong password|invalid credentials|invalid login|incorrect username|incorrect password|authentication failed|login failed/i",
    "text=/неверн(?:ый|ые).*парол|неверн(?:ый|ые).*логин|ошибка авторизации/i"
  ];
  return firstVisibleMarker(page, markers);
}

async function isSprint500LoginSurfaceVisible(page: Page, loginMap: Sprint500PlacementLoginMap) {
  const identitySelector = loginMap.fields.username?.active === false
    ? loginMap.fields.email?.selector
    : loginMap.fields.username?.selector ?? loginMap.fields.email?.selector;
  const passwordSelector = loginMap.fields.password?.selector;
  const submitSelector = loginMap.submit.selector;
  const identityVisible = identitySelector ? await page.locator(identitySelector).first().isVisible().catch(() => false) : false;
  const passwordVisible = passwordSelector ? await page.locator(passwordSelector).first().isVisible().catch(() => false) : false;
  const submitVisible = submitSelector ? await page.locator(submitSelector).first().isVisible().catch(() => false) : false;
  return passwordVisible && (identityVisible || submitVisible);
}

function resolvePlacementLoginFieldValue(
  field: Sprint500PlacementField | undefined,
  name: "email" | "username",
  session: Sprint500RegistrationSession
) {
  if (field?.kind === "username" || field?.kind === "login_username") return session.username;
  if (field?.kind === "email" || field?.kind === "login_email") return session.email;
  return name === "username" ? session.username : session.email;
}

async function solveAndInjectPlacementLoginCaptcha(
  page: Page,
  contract: Sprint500PlacementLoginCaptchaContract,
  input: {
    loginUrl: string;
    proxy: Sprint500RegistrationProxy | null;
    config: CaptchaConfig | undefined;
    solver: Sprint500CaptchaSolver | undefined;
  }
) {
  const normalized = normalizePlacementLoginCaptchaContract(contract);
  if (!normalized) return;
  if (!input.config?.capMonsterApiKey && !input.solver) {
    throw new Error("CAPMONSTER_API_KEY is required for Sprint500 placement login CAPTCHA");
  }
  const websiteKey = normalized.siteKey ?? await readPlacementCaptchaSiteKey(page, normalized.siteKeySelector);
  if (!websiteKey) throw new Error("Placement login CAPTCHA siteKey could not be resolved");
  const userAgent = await page.evaluate(() => navigator.userAgent).catch(() => undefined);
  const solved = await (input.solver ?? solveSprint500PlacementCaptcha)({
    kind: normalized.kind,
    websiteURL: input.loginUrl,
    websiteKey,
    responseSelector: normalized.responseSelector,
    ...(normalized.action ? { action: normalized.action } : {}),
    ...(normalized.minScore === undefined ? {} : { minScore: normalized.minScore }),
    ...(normalized.isEnterprise === undefined ? {} : { isEnterprise: normalized.isEnterprise }),
    ...(userAgent ? { userAgent } : {}),
    ...(toCaptchaProxy(input.proxy) ? { proxy: toCaptchaProxy(input.proxy)! } : {})
  }, {
    ...(input.config ?? {}),
    captchaProvider: "capmonster"
  });
  if (!solved.token) throw new Error("Placement login CAPTCHA provider returned an empty token");
  await injectPlacementCaptchaToken(page, normalized.responseSelector, solved.token);
}

async function solveSprint500PlacementCaptcha(
  request: {
    kind: Sprint500SupportedCaptchaKind;
    websiteURL: string;
    websiteKey: string;
    responseSelector: string;
    action?: string;
    minScore?: number;
    isEnterprise?: boolean;
    proxy?: CaptchaProxy;
    userAgent?: string;
  },
  config: CaptchaConfig
): Promise<Pick<LegacyCaptchaSolveResult, "token" | "provider" | "taskId">> {
  return solveCaptcha({
    kind: request.kind,
    websiteURL: request.websiteURL,
    websiteKey: request.websiteKey,
    provider: "capmonster",
    allowFallback: false,
    timeoutMs: 120_000,
    pollIntervalMs: 2_000,
    ...(request.action ? { action: request.action } : {}),
    ...(request.minScore === undefined ? {} : { minScore: request.minScore }),
    ...(request.isEnterprise === undefined ? {} : { isEnterprise: request.isEnterprise }),
    ...(request.userAgent ? { userAgent: request.userAgent } : {}),
    ...(request.proxy ? { proxy: request.proxy } : {})
  }, config);
}

function normalizePlacementLoginCaptchaContract(contract: Sprint500PlacementLoginCaptchaContract | undefined) {
  if (!contract) return null;
  const kind = normalizePlacementCaptchaKind(contract.kind ?? contract.type ?? contract.captchaType, contract.isEnterprise);
  if (!kind) return null;
  const responseSelector = stringValue(contract.responseSelector);
  if (!responseSelector) throw new Error("loginMap.captcha.responseSelector must be a non-empty selector");
  assertSelector(responseSelector, "loginMap.captcha.responseSelector");
  const siteKey = stringValue(contract.siteKey ?? contract.websiteKey);
  const siteKeySelector = stringValue(contract.siteKeySelector);
  if (!siteKey && !siteKeySelector) throw new Error("loginMap.captcha.siteKey or siteKeySelector is required");
  if (siteKeySelector) assertSelector(siteKeySelector, "loginMap.captcha.siteKeySelector");
  return {
    kind,
    ...(siteKey ? { siteKey } : {}),
    ...(siteKeySelector ? { siteKeySelector } : {}),
    responseSelector,
    ...(stringValue(contract.action) ? { action: stringValue(contract.action)! } : {}),
    ...(numberValue(contract.minScore) === null ? {} : { minScore: numberValue(contract.minScore)! }),
    ...(typeof contract.isEnterprise === "boolean" ? { isEnterprise: contract.isEnterprise } : {})
  };
}

function normalizePlacementCaptchaKind(input: unknown, isEnterprise: unknown): Sprint500SupportedCaptchaKind | null {
  const value = String(input ?? "").trim().toLowerCase().replace(/[-\s]+/g, "_");
  if (value === "recaptcha" || value === "recaptcha_v2" || value === "nocaptcha") {
    return isEnterprise === true ? "recaptcha_v2_enterprise" : "recaptcha_v2";
  }
  if (value === "recaptcha_v2_enterprise") return "recaptcha_v2_enterprise";
  if (value === "recaptcha_v3") return "recaptcha_v3";
  if (value === "turnstile" || value === "cf_turnstile") return "turnstile";
  return null;
}

async function readPlacementCaptchaSiteKey(page: Page, selector: string | undefined) {
  if (!selector) return null;
  return page.evaluate((siteKeySelector) => {
    const elements = Array.from(document.querySelectorAll(siteKeySelector));
    if (elements.length !== 1) throw new Error(`Placement login CAPTCHA siteKey selector must match exactly one element, got ${elements.length}`);
    const element = elements[0] as HTMLInputElement | HTMLTextAreaElement | HTMLElement;
    const value = element.getAttribute("data-sitekey")
      ?? element.getAttribute("data-site-key")
      ?? element.getAttribute("sitekey")
      ?? ("value" in element ? element.value : null)
      ?? element.textContent;
    return value?.trim() || null;
  }, selector);
}

async function injectPlacementCaptchaToken(page: Page, responseSelector: string, token: string) {
  await page.evaluate(({ selector, value }) => {
    let elements = Array.from(document.querySelectorAll(selector));
    if (!elements.length && /g-recaptcha-response/i.test(selector)) {
      const fallback = document.createElement("textarea");
      fallback.id = "g-recaptcha-response";
      fallback.name = "g-recaptcha-response";
      fallback.style.display = "none";
      document.forms[0]?.appendChild(fallback);
      elements = [fallback];
    }
    if (elements.length !== 1) throw new Error(`Placement login CAPTCHA response selector must match exactly one element, got ${elements.length}`);
    const element = elements[0] as HTMLInputElement | HTMLTextAreaElement;
    if (!("value" in element)) throw new Error("Placement login CAPTCHA response selector does not point to a writable field");
    element.value = value;
    element.dispatchEvent(new Event("input", { bubbles: true }));
    element.dispatchEvent(new Event("change", { bubbles: true }));
  }, { selector: responseSelector, value: token });
}

function toCaptchaProxy(proxy: Sprint500RegistrationProxy | null): CaptchaProxy | undefined {
  if (!proxy) return undefined;
  let url: URL;
  try {
    url = new URL(proxy.server);
  } catch {
    return undefined;
  }
  const protocol = url.protocol.replace(/:$/, "") || "http";
  const port = Number(url.port || (protocol === "https" ? 443 : 80));
  if (!url.hostname || !Number.isInteger(port) || port < 1 || port > 65_535) return undefined;
  return {
    protocol,
    host: url.hostname.replace(/^\[(.*)]$/, "$1"),
    port,
    ...(proxy.username ? { username: proxy.username } : {}),
    ...(proxy.password ? { password: proxy.password } : {})
  };
}

function assertExecutableField(field: Sprint500PlacementField | undefined, path: string) {
  if (!field) throw new Error(`${path} is required`);
  if (field.active === false) throw new Error(`${path} is inactive`);
  if (!isExecutableSource(field.source)) throw new Error(`${path}.source must be detected`);
  assertSelector(field.selector, `${path}.selector`);
}

function assertOptionalExecutableField(field: Sprint500PlacementField | undefined, path: string) {
  if (!field || field.active === false) return;
  if (!isExecutableSource(field.source)) throw new Error(`${path}.source must be detected`);
  assertSelector(field.selector, `${path}.selector`);
}

function assertExecutableControl(control: Sprint500PlacementControl | undefined, path: string) {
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

function assertHttpUrl(input: unknown, path: string) {
  if (typeof input !== "string") throw new Error(`${path} must be a URL string`);
  const url = new URL(input);
  if (!["http:", "https:"].includes(url.protocol)) throw new Error(`${path} must be http(s)`);
  return url.toString();
}

function stringValue(input: unknown) {
  return typeof input === "string" && input.trim() ? input.trim() : null;
}

function numberValue(input: unknown) {
  return typeof input === "number" && Number.isFinite(input) ? input : null;
}

interface PlacementSurfaceItem {
  kind: string;
  selector: string;
  evidence: string[];
}

interface PlacementSurfaceObservation {
  fields: PlacementSurfaceItem[];
  controls: PlacementSurfaceItem[];
}

const PLACEMENT_SURFACE_OBSERVER_SCRIPT = `(() => {
  function dedupeItems(items) {
    const seen = new Set();
    const deduped = [];
    for (const item of items) {
      const key = item.kind + "|" + item.selector;
      if (seen.has(key)) continue;
      seen.add(key);
      deduped.push(item);
    }
    return deduped;
  }
  function isElementVisible(element) {
    const style = window.getComputedStyle(element);
    const rect = element.getBoundingClientRect();
    return style.visibility !== "hidden" && style.display !== "none" && rect.width > 0 && rect.height > 0;
  }
  function cssEscape(value) {
    const escape = globalThis.CSS && globalThis.CSS.escape;
    return escape ? escape(String(value)) : String(value).replace(/['"\\\\]/g, "\\\\$&");
  }
  function selectorFor(element) {
    const tag = element.tagName.toLowerCase();
    const id = element.getAttribute("id");
    if (id) return "#" + cssEscape(id);
    const name = element.getAttribute("name");
    if (name) return tag + "[name='" + cssEscape(name) + "']";
    const aria = element.getAttribute("aria-label");
    if (aria) return tag + "[aria-label='" + cssEscape(aria) + "']";
    const type = element.getAttribute("type");
    if (type) return tag + "[type='" + cssEscape(type) + "']";
    return tag;
  }
  function labelText(element) {
    const id = element.getAttribute("id");
    const explicit = id ? (document.querySelector("label[for='" + cssEscape(id) + "']")?.textContent || "") : "";
    const implicit = element.closest("label")?.textContent || "";
    return [explicit, implicit].filter(Boolean).join(" ");
  }
  function elementEvidenceText(element) {
    const id = element.getAttribute("id") || "";
    const name = element.getAttribute("name") || "";
    const placeholder = element.getAttribute("placeholder") || "";
    const aria = element.getAttribute("aria-label") || "";
    const text = element.textContent || "";
    const value = element.value || "";
    const label = labelText(element);
    return [id, name, placeholder, aria, text, value, label].filter(Boolean).join(" ").trim();
  }

  const fields = [];
  const controls = [];
  const fieldElements = Array.from(document.querySelectorAll("input, textarea, [contenteditable='true']"))
    .filter((element) => isElementVisible(element));
  for (const element of fieldElements) {
    const selector = selectorFor(element);
    if (!selector) continue;
    const haystack = elementEvidenceText(element);
    if (/website|web site|homepage|home page|url|link|portfolio|site/i.test(haystack)) {
      fields.push({ kind: "url", selector, evidence: [haystack].filter(Boolean) });
      continue;
    }
    if (/bio|about|description|signature|profile|introduction|summary/i.test(haystack)) {
      fields.push({ kind: "description", selector, evidence: [haystack].filter(Boolean) });
      continue;
    }
    if (/message|content|body|post|comment|note|text/i.test(haystack)) {
      fields.push({ kind: "combinedText", selector, evidence: [haystack].filter(Boolean) });
      continue;
    }
    if (/title|subject|topic/i.test(haystack)) {
      fields.push({ kind: "title", selector, evidence: [haystack].filter(Boolean) });
    }
  }

  const controlElements = Array.from(document.querySelectorAll("button, input[type='submit'], input[type='button'], a"))
    .filter((element) => isElementVisible(element));
  for (const element of controlElements) {
    const selector = selectorFor(element);
    if (!selector) continue;
    const haystack = elementEvidenceText(element);
    if (/new topic|create topic|new post|create post|reply|add post|start discussion/i.test(haystack)) {
      controls.push({ kind: "openComposer", selector, evidence: [haystack].filter(Boolean) });
      continue;
    }
    if (/save|update|submit|post|publish|create|send|continue/i.test(haystack)) {
      controls.push({ kind: "submit", selector, evidence: [haystack].filter(Boolean) });
    }
  }
  if (!controls.some((control) => control.kind === "submit")) {
    const submit = fieldElements[0]?.closest("form")?.querySelector("button, input[type='submit']");
    const selector = submit ? selectorFor(submit) : null;
    if (selector) controls.push({ kind: "submit", selector, evidence: ["nearest form submit"] });
  }
  return { fields: dedupeItems(fields), controls: dedupeItems(controls) };
})()`;

function normalizePlacementObservation(input: unknown): PlacementSurfaceObservation {
  const record = input && typeof input === "object" && !Array.isArray(input) ? input as Record<string, unknown> : {};
  return {
    fields: normalizeSurfaceItems(record.fields),
    controls: normalizeSurfaceItems(record.controls)
  };
}

function normalizeSurfaceItems(input: unknown) {
  if (!Array.isArray(input)) return [];
  return input
    .map((item) => item && typeof item === "object" && !Array.isArray(item) ? item as Record<string, unknown> : null)
    .filter((item): item is Record<string, unknown> => Boolean(item))
    .map((item) => ({
      kind: String(item.kind ?? ""),
      selector: String(item.selector ?? ""),
      evidence: Array.isArray(item.evidence) ? item.evidence.map(String).slice(0, 8) : []
    }))
    .filter((item) => item.kind && item.selector);
}

function observePlacementSurface(): PlacementSurfaceObservation {
  function localDedupeItems(items: PlacementSurfaceItem[]) {
    const seen = new Set<string>();
    const deduped: PlacementSurfaceItem[] = [];
    for (const item of items) {
      const key = `${item.kind}|${item.selector}`;
      if (seen.has(key)) continue;
      seen.add(key);
      deduped.push(item);
    }
    return deduped;
  }

  function localIsElementVisible(element: HTMLElement) {
    const style = window.getComputedStyle(element);
    const rect = element.getBoundingClientRect();
    return style.visibility !== "hidden" && style.display !== "none" && rect.width > 0 && rect.height > 0;
  }

  function localElementEvidenceText(element: HTMLElement) {
    const id = element.getAttribute("id") ?? "";
    const name = element.getAttribute("name") ?? "";
    const placeholder = element.getAttribute("placeholder") ?? "";
    const aria = element.getAttribute("aria-label") ?? "";
    const text = element.textContent ?? "";
    const value = (element as HTMLInputElement).value ?? "";
    const label = localLabelText(element);
    return [id, name, placeholder, aria, text, value, label].filter(Boolean).join(" ").trim();
  }

  function localLabelText(element: HTMLElement) {
    const id = element.getAttribute("id");
    const explicit = id ? document.querySelector(`label[for='${localCssEscape(id)}']`)?.textContent ?? "" : "";
    const implicit = element.closest("label")?.textContent ?? "";
    return [explicit, implicit].filter(Boolean).join(" ");
  }

  function localSelectorFor(element: HTMLElement) {
    const id = element.getAttribute("id");
    if (id) return `#${localCssEscape(id)}`;
    const name = element.getAttribute("name");
    if (name) return `${element.tagName.toLowerCase()}[name='${localCssEscape(name)}']`;
    const aria = element.getAttribute("aria-label");
    if (aria) return `${element.tagName.toLowerCase()}[aria-label='${localCssEscape(aria)}']`;
    const type = element.getAttribute("type");
    if (type) return `${element.tagName.toLowerCase()}[type='${localCssEscape(type)}']`;
    return element.tagName.toLowerCase();
  }

  function localCssEscape(value: string) {
    const escape = (globalThis as unknown as { CSS?: { escape?: (input: string) => string } }).CSS?.escape;
    return escape ? escape(value) : value.replace(/['"\\]/g, "\\$&");
  }

  function localMatches(input: string, regex: RegExp) {
    return regex.test(input);
  }

  const fields: PlacementSurfaceItem[] = [];
  const controls: PlacementSurfaceItem[] = [];
  const fieldElements = Array.from(document.querySelectorAll("input, textarea, [contenteditable='true']"))
    .filter((element) => localIsElementVisible(element as HTMLElement));
  for (const element of fieldElements) {
    const html = element as HTMLInputElement | HTMLTextAreaElement | HTMLElement;
    const selector = localSelectorFor(html);
    if (!selector) continue;
    const haystack = localElementEvidenceText(html);
    if (localMatches(haystack, /website|web site|homepage|home page|url|link|portfolio|site/i)) {
      fields.push({ kind: "url", selector, evidence: [haystack].filter(Boolean) });
      continue;
    }
    if (localMatches(haystack, /bio|about|description|signature|profile|introduction|summary/i)) {
      fields.push({ kind: "description", selector, evidence: [haystack].filter(Boolean) });
      continue;
    }
    if (localMatches(haystack, /message|content|body|post|comment|note|text/i)) {
      fields.push({ kind: "combinedText", selector, evidence: [haystack].filter(Boolean) });
      continue;
    }
    if (localMatches(haystack, /title|subject|topic/i)) {
      fields.push({ kind: "title", selector, evidence: [haystack].filter(Boolean) });
    }
  }

  const controlElements = Array.from(document.querySelectorAll("button, input[type='submit'], input[type='button'], a"))
    .filter((element) => localIsElementVisible(element as HTMLElement));
  for (const element of controlElements) {
    const html = element as HTMLElement;
    const selector = localSelectorFor(html);
    if (!selector) continue;
    const haystack = localElementEvidenceText(html);
    if (localMatches(haystack, /new topic|create topic|new post|create post|reply|add post|start discussion/i)) {
      controls.push({ kind: "openComposer", selector, evidence: [haystack].filter(Boolean) });
      continue;
    }
    if (localMatches(haystack, /save|update|submit|post|publish|create|send|continue/i)) {
      controls.push({ kind: "submit", selector, evidence: [haystack].filter(Boolean) });
    }
  }
  if (!controls.some((control) => control.kind === "submit")) {
    const submit = fieldElements[0]?.closest("form")?.querySelector("button, input[type='submit']");
    const selector = submit ? localSelectorFor(submit as HTMLElement) : null;
    if (selector) controls.push({ kind: "submit", selector, evidence: ["nearest form submit"] });
  }
  return { fields: localDedupeItems(fields), controls: localDedupeItems(controls) };
}
