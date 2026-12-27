import type { BrowserContext, Page } from "playwright";

export const EXTENDED_CAPTCHA_KINDS = [
  "cloudflare_challenge",
  "cloudflare_waiting_room",
  "geetest_v3",
  "geetest_v4",
  "datadome",
  "aws_waf",
  "funcaptcha"
] as const;

export type ExtendedCaptchaKind = typeof EXTENDED_CAPTCHA_KINDS[number];

interface DetectedCaptchaBase {
  kind: ExtendedCaptchaKind;
  observedUrl: string;
  expectedOrigin: string;
  /** Non-secret identifier used to reject a changed page before application. */
  fingerprint: string;
}

interface ExactFormChallenge {
  formSelector: string;
  callbackName?: string;
  instrumentationId?: string;
}

interface GeeTestV3RefreshContract {
  /** Exact same-origin GET observed producing the widget's gt/challenge pair. */
  url: string;
  gtPath: string[];
  challengePath: string[];
  evidenceId: string;
}

export type DetectedExtendedCaptchaChallenge =
  | (DetectedCaptchaBase & ExactFormChallenge & {
      kind: "cloudflare_challenge";
      mode: "token";
      websiteKey: string;
      pageAction: string;
      pageData: string;
      data: string;
      responseSelector: string;
    })
  | (DetectedCaptchaBase & {
      kind: "cloudflare_challenge";
      mode: "cf_clearance";
      websiteKey: string;
    })
  | (DetectedCaptchaBase & {
      kind: "cloudflare_waiting_room";
      websiteKey: string;
      /** Cloudflare resources observed in the current browser navigation. */
      scriptUrls: string[];
    })
  | (DetectedCaptchaBase & ExactFormChallenge & {
      kind: "geetest_v3";
      gt: string;
      challenge: string;
      geetestApiServerSubdomain?: string;
      refresh?: GeeTestV3RefreshContract;
    })
  | (DetectedCaptchaBase & ExactFormChallenge & {
      kind: "geetest_v4";
      gt: string;
      geetestGetLib?: string;
      initParameters?: Record<string, string | number | boolean>;
    })
  | (DetectedCaptchaBase & {
      kind: "datadome";
      captchaUrl: string;
      scriptVersion: "modern_c" | "legacy_i";
      scriptUrls: string[];
    })
  | (DetectedCaptchaBase & {
      kind: "aws_waf";
      mode: "captcha";
      websiteKey: string;
      captchaScript: string;
    })
  | (DetectedCaptchaBase & {
      kind: "aws_waf";
      mode: "challenge";
      websiteKey: string;
      challengeScript: string;
      context: string;
      iv: string;
      captchaScript?: string;
    })
  | (DetectedCaptchaBase & {
      kind: "aws_waf";
      mode: "challenge_only";
      challengeScript: string;
    })
  | (DetectedCaptchaBase & ExactFormChallenge & {
      kind: "funcaptcha";
      websitePublicKey: string;
      responseSelector: string;
      data?: string;
      funcaptchaApiJSSubdomain?: string;
    });

export interface ExtendedCaptchaDetectionOptions {
  /** Exact origin authorized by the job, for example `https://forum.example`. */
  expectedOrigin: string;
  expectedKind?: ExtendedCaptchaKind;
}

export type ExtendedCaptchaDetectionErrorCode =
  | "origin_mismatch"
  | "ambiguous_challenge"
  | "unsafe_metadata"
  | "incomplete_contract";

export class ExtendedCaptchaDetectionError extends Error {
  constructor(
    message: string,
    readonly code: ExtendedCaptchaDetectionErrorCode
  ) {
    super(message);
    this.name = "ExtendedCaptchaDetectionError";
  }
}

interface RawFormCandidate {
  formSelector: string | null;
  callbackName?: string;
  instrumentationId?: string;
}

interface RawDetectionObservation {
  cloudflareTokens: Array<RawFormCandidate & {
    websiteKey: string;
    pageAction: string;
    pageData: string;
    data: string;
    responseSelector: string | null;
  }>;
  cloudflareClearance: Array<{ websiteKey: string; scriptUrls: string[] }>;
  cloudflareWaitingRoom: Array<{ websiteKey: string; scriptUrls: string[] }>;
  geetestV3: Array<RawFormCandidate & {
    gt: string;
    challenge: string;
    apiServer?: string;
    refresh?: {
      url: string;
      gtPath: unknown;
      challengePath: unknown;
      evidenceId: string;
    };
  }>;
  geetestV4: Array<RawFormCandidate & {
    gt: string;
    getLib?: string;
    initParameters?: unknown;
  }>;
  datadome: Array<{ captchaUrl: string; scriptUrls: string[] }>;
  awsWaf: Array<{
    websiteKey?: string;
    context?: string;
    iv?: string;
    captchaScript?: string;
    challengeScript?: string;
  }>;
  funcaptcha: Array<RawFormCandidate & {
    websitePublicKey: string;
    responseSelector: string | null;
    data?: string;
    apiSubdomain?: string;
    resourceUrl?: string;
  }>;
  evidenceCount: number;
}

/**
 * Detects only an exact, single extended CAPTCHA contract. Unknown, mixed or
 * structurally ambiguous pages fail closed and never become provider inputs.
 */
export async function detectExtendedCaptchaChallenge(
  page: Page,
  options: ExtendedCaptchaDetectionOptions
): Promise<DetectedExtendedCaptchaChallenge | null> {
  const expectedOrigin = normalizeExpectedOrigin(options.expectedOrigin);
  const observedUrl = assertPageOrigin(page.url(), expectedOrigin);
  const raw = await inspectExtendedCaptchaDocument(page);
  const candidates: DetectedExtendedCaptchaChallenge[] = [];
  let unsafeEvidence = 0;

  for (const item of raw.cloudflareTokens) {
    if (!item.formSelector || !item.responseSelector || !validPublicKey(item.websiteKey) ||
      !validBoundedValue(item.pageAction, 1_024) || !validBoundedValue(item.pageData, 2_000_000) ||
      !validBoundedValue(item.data, 2_000_000)) {
      unsafeEvidence += 1;
      continue;
    }
    const contract = {
      kind: "cloudflare_challenge" as const,
      mode: "token" as const,
      observedUrl,
      expectedOrigin,
      websiteKey: item.websiteKey,
      pageAction: item.pageAction,
      pageData: item.pageData,
      data: item.data,
      formSelector: item.formSelector,
      responseSelector: item.responseSelector,
      ...(validInstrumentationId(item.instrumentationId) ? { instrumentationId: item.instrumentationId } : {}),
      ...(validCallbackName(item.callbackName) ? { callbackName: item.callbackName } : {})
    };
    candidates.push(withFingerprint(contract));
  }

  for (const item of raw.cloudflareClearance) {
    if (!validPublicKey(item.websiteKey) || item.scriptUrls.length === 0 || !item.scriptUrls.every((url) => isAllowedCloudflareResource(url, expectedOrigin))) {
      unsafeEvidence += 1;
      continue;
    }
    candidates.push(withFingerprint({
      kind: "cloudflare_challenge" as const,
      mode: "cf_clearance" as const,
      observedUrl,
      expectedOrigin,
      websiteKey: item.websiteKey
    }));
  }

  for (const item of raw.cloudflareWaitingRoom) {
    if (!validPublicKey(item.websiteKey) || item.scriptUrls.length === 0 || !item.scriptUrls.every((url) => isAllowedCloudflareResource(url, expectedOrigin))) {
      unsafeEvidence += 1;
      continue;
    }
    candidates.push(withFingerprint({
      kind: "cloudflare_waiting_room" as const,
      observedUrl,
      expectedOrigin,
      websiteKey: item.websiteKey,
      scriptUrls: [...new Set(item.scriptUrls)].sort()
    }));
  }

  for (const item of raw.geetestV3) {
    const apiServer = optionalAllowedHostname(item.apiServer, GEETEST_HOST_SUFFIXES);
    const refreshUrl = item.refresh ? optionalExactOriginGetUrl(item.refresh.url, expectedOrigin) : undefined;
    const gtPath = item.refresh ? exactJsonPath(item.refresh.gtPath) : undefined;
    const challengePath = item.refresh ? exactJsonPath(item.refresh.challengePath) : undefined;
    const refreshEvidenceId = item.refresh?.evidenceId;
    if (!item.formSelector || !validPublicKey(item.gt) || !validBoundedValue(item.challenge, 32_768) ||
      (item.apiServer !== undefined && !apiServer) ||
      (item.refresh !== undefined && (!refreshUrl || !gtPath || !challengePath || !validInstrumentationId(refreshEvidenceId)))) {
      unsafeEvidence += 1;
      continue;
    }
    candidates.push(withFingerprint({
      kind: "geetest_v3" as const,
      observedUrl,
      expectedOrigin,
      gt: item.gt,
      challenge: item.challenge,
      formSelector: item.formSelector,
      ...(validInstrumentationId(item.instrumentationId) ? { instrumentationId: item.instrumentationId } : {}),
      ...(apiServer ? { geetestApiServerSubdomain: apiServer } : {}),
      ...(refreshUrl && gtPath && challengePath && refreshEvidenceId ? {
        refresh: { url: refreshUrl, gtPath, challengePath, evidenceId: refreshEvidenceId }
      } : {}),
      ...(validCallbackName(item.callbackName) ? { callbackName: item.callbackName } : {})
    }));
  }

  for (const item of raw.geetestV4) {
    const getLib = optionalAllowedHttpsUrl(item.getLib, expectedOrigin, GEETEST_HOST_SUFFIXES);
    const initParameters = exactPrimitiveRecord(item.initParameters);
    if (!item.formSelector || !validPublicKey(item.gt) || (item.getLib !== undefined && !getLib) ||
      (item.initParameters !== undefined && !initParameters)) {
      unsafeEvidence += 1;
      continue;
    }
    candidates.push(withFingerprint({
      kind: "geetest_v4" as const,
      observedUrl,
      expectedOrigin,
      gt: item.gt,
      formSelector: item.formSelector,
      ...(validInstrumentationId(item.instrumentationId) ? { instrumentationId: item.instrumentationId } : {}),
      ...(getLib ? { geetestGetLib: getLib } : {}),
      ...(initParameters ? { initParameters } : {}),
      ...(validCallbackName(item.callbackName) ? { callbackName: item.callbackName } : {})
    }));
  }

  for (const item of raw.datadome) {
    const captchaUrl = allowedDataDomeUrl(item.captchaUrl, expectedOrigin);
    const scripts = item.scriptUrls.map(classifyDataDomeScriptUrl);
    if (!captchaUrl || scripts.length === 0 || scripts.some((script) => !script)) {
      unsafeEvidence += 1;
      continue;
    }
    const versions = new Set(scripts.map((script) => script!.version));
    if (versions.size !== 1) {
      unsafeEvidence += 1;
      continue;
    }
    const scriptUrls = [...new Set(scripts.map((script) => script!.url))].sort();
    candidates.push(withFingerprint({
      kind: "datadome" as const,
      observedUrl,
      expectedOrigin,
      captchaUrl,
      scriptVersion: [...versions][0]!,
      scriptUrls
    }));
  }

  for (const item of raw.awsWaf) {
    const captchaScript = optionalAllowedHttpsUrl(item.captchaScript, expectedOrigin, AWS_HOST_SUFFIXES);
    const challengeScript = optionalAllowedHttpsUrl(item.challengeScript, expectedOrigin, AWS_HOST_SUFFIXES);
    if ((item.captchaScript && !captchaScript) || (item.challengeScript && !challengeScript)) {
      unsafeEvidence += 1;
      continue;
    }
    if (challengeScript && item.websiteKey && item.context !== undefined && item.iv !== undefined) {
      if (!validPublicKey(item.websiteKey) || !validBoundedValue(item.context, 2_000_000, true) || !validBoundedValue(item.iv, 64_000, true)) {
        unsafeEvidence += 1;
        continue;
      }
      candidates.push(withFingerprint({
        kind: "aws_waf" as const,
        mode: "challenge" as const,
        observedUrl,
        expectedOrigin,
        websiteKey: item.websiteKey,
        challengeScript,
        context: item.context,
        iv: item.iv,
        ...(captchaScript ? { captchaScript } : {})
      }));
    } else if (captchaScript && item.websiteKey) {
      if (!validPublicKey(item.websiteKey)) {
        unsafeEvidence += 1;
        continue;
      }
      candidates.push(withFingerprint({
        kind: "aws_waf" as const,
        mode: "captcha" as const,
        observedUrl,
        expectedOrigin,
        websiteKey: item.websiteKey,
        captchaScript
      }));
    } else if (challengeScript && !item.websiteKey && item.context === undefined && item.iv === undefined) {
      candidates.push(withFingerprint({
        kind: "aws_waf" as const,
        mode: "challenge_only" as const,
        observedUrl,
        expectedOrigin,
        challengeScript
      }));
    } else {
      unsafeEvidence += 1;
    }
  }

  for (const item of raw.funcaptcha) {
    const resourceHost = hostnameFromAllowedHttpsUrl(item.resourceUrl, FUNCAPTCHA_HOST_SUFFIXES);
    const apiSubdomain = optionalAllowedHostname(item.apiSubdomain ?? resourceHost, FUNCAPTCHA_HOST_SUFFIXES);
    const data = optionalJsonObjectString(item.data);
    if (!item.formSelector || !item.responseSelector || !validPublicKey(item.websitePublicKey) ||
      (item.resourceUrl !== undefined && !resourceHost) ||
      ((item.apiSubdomain !== undefined || resourceHost !== undefined) && !apiSubdomain) ||
      (item.data !== undefined && !data)) {
      unsafeEvidence += 1;
      continue;
    }
    candidates.push(withFingerprint({
      kind: "funcaptcha" as const,
      observedUrl,
      expectedOrigin,
      websitePublicKey: item.websitePublicKey,
      formSelector: item.formSelector,
      responseSelector: item.responseSelector,
      ...(validInstrumentationId(item.instrumentationId) ? { instrumentationId: item.instrumentationId } : {}),
      ...(data ? { data } : {}),
      ...(apiSubdomain ? { funcaptchaApiJSSubdomain: apiSubdomain } : {}),
      ...(validCallbackName(item.callbackName) ? { callbackName: item.callbackName } : {})
    }));
  }

  const filtered = options.expectedKind
    ? candidates.filter((candidate) => candidate.kind === options.expectedKind)
    : candidates;
  const unmatchedEvidence = raw.evidenceCount > candidates.length || unsafeEvidence > 0;
  if (unmatchedEvidence) {
    throw new ExtendedCaptchaDetectionError("Extended CAPTCHA metadata is incomplete or unsafe", "unsafe_metadata");
  }
  if (filtered.length === 0) return null;
  if (candidates.length !== 1 || filtered.length !== 1) {
    throw new ExtendedCaptchaDetectionError("Multiple or mixed extended CAPTCHA challenges were detected", "ambiguous_challenge");
  }
  return filtered[0]!;
}

export function assertExtendedCaptchaContractCurrentUrl(
  currentUrl: string,
  contract: Pick<DetectedCaptchaBase, "observedUrl" | "expectedOrigin">
) {
  const normalized = assertPageOrigin(currentUrl, contract.expectedOrigin);
  if (normalized !== contract.observedUrl) {
    throw new ExtendedCaptchaDetectionError("CAPTCHA page changed after detection", "origin_mismatch");
  }
}

async function inspectExtendedCaptchaDocument(page: Page): Promise<RawDetectionObservation> {
  return page.evaluate(() => {
    type CandidateBase = { formSelector: string | null; callbackName?: string };
    const stableValue = (value: string | null | undefined, max = 2_000_000) => {
      const normalized = value?.trim() ?? "";
      return normalized && normalized.length <= max && !normalized.includes("\0") ? normalized : "";
    };
    const exactFormSelector = (element: Element): string | null => {
      const form = element.closest("form");
      if (!form) return null;
      if (/^[A-Za-z][A-Za-z0-9_-]{0,127}$/.test(form.id) && document.querySelectorAll(`form#${form.id}`).length === 1) {
        return `form#${form.id}`;
      }
      const name = form.getAttribute("name") ?? "";
      if (/^[A-Za-z][A-Za-z0-9_-]{0,127}$/.test(name) && document.querySelectorAll(`form[name='${name}']`).length === 1) {
        return `form[name='${name}']`;
      }
      return null;
    };
    const exactResponseSelector = (element: Element, names: string[]): string | null => {
      const formSelector = exactFormSelector(element);
      const form = element.closest("form");
      if (!formSelector || !form) return null;
      for (const name of names) {
        const matches = form.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>(`input[name='${name}'], textarea[name='${name}']`);
        if (matches.length !== 1) continue;
        const tag = matches[0]!.tagName.toLowerCase();
        return `${formSelector} ${tag}[name='${name}']`;
      }
      return null;
    };
    const base = (element: Element): CandidateBase => {
      const callbackName = stableValue(element.getAttribute("data-callback"), 256);
      return {
        formSelector: exactFormSelector(element),
        ...(callbackName ? { callbackName } : {})
      };
    };
    const absolute = (value: string | null | undefined) => {
      if (!value) return "";
      try { return new URL(value, window.location.href).toString(); } catch { return ""; }
    };
    type InstrumentedRecord = Record<string, unknown> & { id?: string; family?: string; containerSelector?: string };
    const instrumentedState = (window as typeof window & Record<PropertyKey, unknown>)[Symbol.for("veriflow.extendedCaptcha.init.v1")] as
      { read?: () => InstrumentedRecord[] } | undefined;
    const instrumented = (() => {
      try {
        const values = instrumentedState?.read?.();
        return Array.isArray(values) && values.length <= 16 ? values : [];
      } catch {
        return [];
      }
    })();
    const exactInstrumentedElement = (selector: unknown) => {
      if (typeof selector !== "string" || selector.length > 1_024) return null;
      try {
        const matches = document.querySelectorAll(selector);
        return matches.length === 1 ? matches[0] : null;
      } catch {
        return null;
      }
    };
    const instrumentedBase = (record: InstrumentedRecord): CandidateBase & { instrumentationId?: string } => {
      const element = exactInstrumentedElement(record.containerSelector);
      const instrumentationId = stableValue(typeof record.id === "string" ? record.id : undefined, 64);
      return {
        formSelector: element ? exactFormSelector(element) : null,
        ...(instrumentationId ? { instrumentationId } : {})
      };
    };
    const scripts = Array.from(document.querySelectorAll<HTMLScriptElement>("script[src]"));
    const currentNavigationScriptUrls = performance.getEntriesByType("resource")
      .flatMap((entry) => "initiatorType" in entry && entry.initiatorType === "script"
        ? [absolute(entry.name)]
        : []);
    const cloudflareScriptUrls = [...new Set([
      ...scripts.map((script) => absolute(script.getAttribute("src"))),
      ...currentNavigationScriptUrls
    ])]
      .filter((url) => /cloudflare|\/cdn-cgi\/challenge-platform\//i.test(url));

    const waitingRoomTitle = document.title.trim().toLowerCase() === "waiting room powered by cloudflare";
    const explicitlyInstrumentedWaitingRoomRecords = instrumented.filter((record) => record.family === "cloudflare_waiting_room");
    const instrumentedCloudflareRecords = instrumented.filter((record) =>
      record.family === "cloudflare_token" || record.family === "cloudflare_waiting_room"
    );
    const instrumentedCloudflareTokens = instrumentedCloudflareRecords
      .filter((record) => record.family === "cloudflare_token")
      .filter((record) => [record.websiteKey, record.pageAction, record.pageData, record.data].every((value) => typeof value === "string" && value.length > 0))
      .map((record) => {
      const element = exactInstrumentedElement(record.containerSelector);
      return {
        ...instrumentedBase(record),
        websiteKey: stableValue(typeof record.websiteKey === "string" ? record.websiteKey : undefined, 8_192),
        pageAction: stableValue(typeof record.pageAction === "string" ? record.pageAction : undefined, 1_024),
        pageData: stableValue(typeof record.pageData === "string" ? record.pageData : undefined),
        data: stableValue(typeof record.data === "string" ? record.data : undefined),
        responseSelector: element ? exactResponseSelector(element, ["cf-turnstile-response"]) : null
      };
    });
    // Explicit deterministic fixture/SSR fallback. Real JS initialization is
    // preferred whenever pre-navigation instrumentation captured the family.
    const fallbackCloudflareTokens = Array.from(document.querySelectorAll<HTMLElement>(
      "[data-cf-challenge][data-sitekey][data-action][data-cdata][data-chl-page-data], .cf-turnstile[data-sitekey][data-action][data-cdata][data-chl-page-data]"
    )).map((element) => ({
      ...base(element),
      websiteKey: stableValue(element.getAttribute("data-sitekey"), 8_192),
      pageAction: stableValue(element.getAttribute("data-action"), 1_024),
      pageData: stableValue(element.getAttribute("data-chl-page-data")),
      data: stableValue(element.getAttribute("data-cdata")),
      responseSelector: exactResponseSelector(element, ["cf-turnstile-response"])
    }));
    const cloudflareTokens = waitingRoomTitle
      ? []
      : instrumentedCloudflareTokens.length ? instrumentedCloudflareTokens : fallbackCloudflareTokens;

    const instrumentedCloudflareClearance = document.querySelectorAll("form#challenge-form[action*='__cf_chl_f_tk=']").length === 1
      ? instrumentedCloudflareRecords
          .filter((record) => ![record.pageAction, record.pageData, record.data].every((value) => typeof value === "string" && value.length > 0))
          .map((record) => ({
            websiteKey: stableValue(typeof record.websiteKey === "string" ? record.websiteKey : undefined, 8_192),
            scriptUrls: cloudflareScriptUrls
          }))
      : [];
    const fallbackCloudflareClearance = Array.from(document.querySelectorAll<HTMLElement>("[data-cloudflare-challenge='cf_clearance'][data-sitekey]"))
      .map((element) => ({
        websiteKey: stableValue(element.getAttribute("data-sitekey"), 8_192),
        scriptUrls: cloudflareScriptUrls
      }));
    const cloudflareClearance = waitingRoomTitle
      ? []
      : instrumentedCloudflareClearance.length
        ? instrumentedCloudflareClearance
        : fallbackCloudflareClearance;
    // Waiting Room has no trustworthy SSR/data-attribute fallback. The
    // provider contract identifies the live page by its exact title, while
    // the site key must be captured from the real Turnstile initialization.
    const cloudflareWaitingRoom = waitingRoomTitle
      ? instrumentedCloudflareRecords.map((record) => ({
        websiteKey: stableValue(typeof record.websiteKey === "string" ? record.websiteKey : undefined, 8_192),
        scriptUrls: cloudflareScriptUrls
      }))
      : [];

    const geetestV3RefreshRecords = instrumented.filter((record) => record.family === "geetest_v3_refresh");
    const exactRefreshFor = (gt: string, challenge: string) => {
      const unique = new Map<string, InstrumentedRecord>();
      for (const record of geetestV3RefreshRecords) {
        if (record.gt !== gt || record.challenge !== challenge || typeof record.refreshUrl !== "string" ||
          !Array.isArray(record.gtPath) || !Array.isArray(record.challengePath)) continue;
        const signature = JSON.stringify([record.refreshUrl, record.gtPath, record.challengePath]);
        unique.set(signature, record);
      }
      if (unique.size !== 1) return undefined;
      const record = [...unique.values()][0]!;
      return {
        url: stableValue(record.refreshUrl as string, 8_192),
        gtPath: record.gtPath,
        challengePath: record.challengePath,
        evidenceId: stableValue(typeof record.id === "string" ? record.id : undefined, 64)
      };
    };
    const instrumentedGeetestV3 = instrumented.filter((record) => record.family === "geetest_v3").map((record) => {
      const gt = stableValue(typeof record.gt === "string" ? record.gt : undefined, 8_192);
      const challenge = stableValue(typeof record.challenge === "string" ? record.challenge : undefined, 32_768);
      const refresh = exactRefreshFor(gt, challenge);
      return {
        ...instrumentedBase(record),
        gt,
        challenge,
        ...(typeof record.apiServer === "string" ? { apiServer: stableValue(record.apiServer, 1_024) } : {}),
        ...(refresh ? { refresh } : {})
      };
    });
    const fallbackGeetestV3 = Array.from(document.querySelectorAll<HTMLElement>("[data-geetest-v3][data-gt][data-challenge]"))
      .map((element) => ({
        ...base(element),
        gt: stableValue(element.getAttribute("data-gt"), 8_192),
        challenge: stableValue(element.getAttribute("data-challenge"), 32_768),
        ...(element.getAttribute("data-api-server") ? { apiServer: stableValue(element.getAttribute("data-api-server"), 1_024) } : {})
      }));
    const geetestV3 = instrumentedGeetestV3.length ? instrumentedGeetestV3 : fallbackGeetestV3;
    const instrumentedGeetestV4 = instrumented.filter((record) => record.family === "geetest_v4").map((record) => ({
      ...instrumentedBase(record),
      gt: stableValue(typeof record.gt === "string" ? record.gt : undefined, 8_192),
      ...(typeof record.getLib === "string" ? { getLib: absolute(record.getLib) } : {}),
      ...(record.initParameters !== undefined ? { initParameters: record.initParameters } : {})
    }));
    const fallbackGeetestV4 = Array.from(document.querySelectorAll<HTMLElement>("[data-geetest-v4][data-captcha-id]"))
      .map((element) => {
        const rawParameters = element.getAttribute("data-init-parameters");
        let initParameters: unknown;
        if (rawParameters) {
          try { initParameters = JSON.parse(rawParameters); } catch { initParameters = null; }
        }
        return {
          ...base(element),
          gt: stableValue(element.getAttribute("data-captcha-id"), 8_192),
          ...(element.getAttribute("data-get-lib") ? { getLib: absolute(element.getAttribute("data-get-lib")) } : {}),
          ...(rawParameters ? { initParameters } : {})
        };
      });
    const geetestV4 = instrumentedGeetestV4.length ? instrumentedGeetestV4 : fallbackGeetestV4;

    const datadomeUrls = Array.from(document.querySelectorAll<HTMLIFrameElement>("iframe[src*='captcha-delivery' i], iframe[data-datadome-captcha][src]"))
      .map((iframe) => absolute(iframe.getAttribute("src")))
      .filter(Boolean);
    const datadomeScriptUrls = [...new Set([
      ...scripts.map((script) => absolute(script.getAttribute("src"))),
      ...currentNavigationScriptUrls
    ])].filter((url) => /(?:^|\/)[ci]\.js(?:[?#]|$)/i.test(url));
    const datadome = datadomeUrls.map((captchaUrl) => ({ captchaUrl, scriptUrls: datadomeScriptUrls }));

    const awsCaptchaScripts = scripts
      .map((script) => absolute(script.getAttribute("src")))
      .filter((url) => /(?:^|\/)captcha\.js(?:[?#]|$)/i.test(url));
    const awsChallengeScripts = scripts
      .map((script) => absolute(script.getAttribute("src")))
      .filter((url) => /(?:^|\/)challenge\.js(?:[?#]|$)/i.test(url));
    const awsRoots = Array.from(document.querySelectorAll<HTMLElement>("[data-aws-waf], [data-aws-waf-key]"));
    const awsWaf = awsRoots.length === 1
      ? [{
          ...(stableValue(awsRoots[0]!.getAttribute("data-aws-waf-key"), 64_000) ? { websiteKey: stableValue(awsRoots[0]!.getAttribute("data-aws-waf-key"), 64_000) } : {}),
          ...(awsRoots[0]!.hasAttribute("data-aws-waf-context") ? { context: stableValue(awsRoots[0]!.getAttribute("data-aws-waf-context"), 2_000_000) } : {}),
          ...(awsRoots[0]!.hasAttribute("data-aws-waf-iv") ? { iv: stableValue(awsRoots[0]!.getAttribute("data-aws-waf-iv"), 64_000) } : {}),
          ...(awsCaptchaScripts.length === 1 ? { captchaScript: awsCaptchaScripts[0] } : {}),
          ...(awsChallengeScripts.length === 1 ? { challengeScript: awsChallengeScripts[0] } : {})
        }]
      : awsRoots.length === 0 && awsChallengeScripts.length === 1 && awsCaptchaScripts.length === 0
        ? [{ challengeScript: awsChallengeScripts[0] }]
        : [];

    const instrumentedFunCaptcha = instrumented.filter((record) => record.family === "funcaptcha").map((record) => {
      const element = exactInstrumentedElement(record.containerSelector);
      return {
        ...instrumentedBase(record),
        websitePublicKey: stableValue(typeof record.websitePublicKey === "string" ? record.websitePublicKey : undefined, 8_192),
        responseSelector: element ? exactResponseSelector(element, ["fc-token", "FunCaptcha-Token"]) : null,
        ...(typeof record.data === "string" ? { data: stableValue(record.data) } : {}),
        ...(typeof record.apiSubdomain === "string" ? { apiSubdomain: stableValue(record.apiSubdomain, 1_024) } : {})
      };
    });
    const fallbackFunCaptcha = Array.from(document.querySelectorAll<HTMLElement>("[data-funcaptcha][data-pkey], [data-arkose][data-public-key]"))
      .map((element) => {
        const iframe = element.querySelector<HTMLIFrameElement>("iframe[src]");
        const resourceUrl = absolute(iframe?.getAttribute("src"));
        return {
          ...base(element),
          websitePublicKey: stableValue(element.getAttribute("data-pkey") ?? element.getAttribute("data-public-key"), 8_192),
          responseSelector: exactResponseSelector(element, ["fc-token", "FunCaptcha-Token"]),
          ...(element.getAttribute("data-blob") ? { data: stableValue(element.getAttribute("data-blob")) } : {}),
          ...(element.getAttribute("data-api-subdomain") ? { apiSubdomain: stableValue(element.getAttribute("data-api-subdomain"), 1_024) } : {}),
          ...(resourceUrl ? { resourceUrl } : {})
        };
      });
    const funcaptcha = instrumentedFunCaptcha.length ? instrumentedFunCaptcha : fallbackFunCaptcha;

    return {
      cloudflareTokens,
      cloudflareClearance,
      cloudflareWaitingRoom,
      geetestV3,
      geetestV4,
      datadome,
      awsWaf,
      funcaptcha,
      evidenceCount:
        cloudflareTokens.length + cloudflareClearance.length +
        Math.max(
          cloudflareWaitingRoom.length,
          waitingRoomTitle ? 1 : 0,
          explicitlyInstrumentedWaitingRoomRecords.length
        ) +
        geetestV3.length + geetestV4.length + Math.max(datadomeUrls.length, datadomeScriptUrls.length) +
        Math.max(awsRoots.length, awsWaf.length, awsCaptchaScripts.length, awsChallengeScripts.length) +
        funcaptcha.length
    };
  });
}

const GEETEST_HOST_SUFFIXES = ["geetest.com", "geetest.net"] as const;
const FUNCAPTCHA_HOST_SUFFIXES = ["arkoselabs.com", "funcaptcha.com"] as const;
const AWS_HOST_SUFFIXES = ["amazonaws.com", "aws.amazon.com", "awswaf.com"] as const;

function normalizeExpectedOrigin(value: string) {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new ExtendedCaptchaDetectionError("Expected CAPTCHA origin is invalid", "origin_mismatch");
  }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
    throw new ExtendedCaptchaDetectionError("Expected CAPTCHA origin must be an exact HTTP(S) origin", "origin_mismatch");
  }
  return url.origin;
}

function assertPageOrigin(value: string, expectedOrigin: string) {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new ExtendedCaptchaDetectionError("CAPTCHA page URL is invalid", "origin_mismatch");
  }
  if (url.origin !== expectedOrigin || url.username || url.password) {
    throw new ExtendedCaptchaDetectionError("CAPTCHA page is outside the authorized origin", "origin_mismatch");
  }
  return url.toString();
}

function validPublicKey(value: string) {
  return /^[A-Za-z0-9_.:-]{6,8192}$/.test(value);
}

function validBoundedValue(value: string, maxLength: number, allowEmpty = false) {
  return typeof value === "string" && value.length <= maxLength && !value.includes("\0") && (allowEmpty || value.trim().length > 0);
}

function validCallbackName(value: string | undefined): value is string {
  return typeof value === "string" && /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*$/.test(value);
}

function validInstrumentationId(value: string | undefined): value is string {
  return typeof value === "string" && /^captcha-init-[1-9][0-9]{0,8}$/.test(value);
}

function optionalAllowedHostname(value: string | undefined, suffixes: readonly string[]) {
  if (value === undefined) return undefined;
  const normalized = value.trim().toLowerCase().replace(/\.$/, "");
  if (!normalized || normalized.length > 1_024 || /[:/]/.test(normalized)) return undefined;
  return hostnameAllowed(normalized, suffixes) ? normalized : undefined;
}

function optionalAllowedHttpsUrl(value: string | undefined, expectedOrigin: string, suffixes: readonly string[]) {
  if (value === undefined) return undefined;
  try {
    const url = new URL(value);
    if (url.username || url.password || url.protocol !== "https:") return undefined;
    if (url.origin !== expectedOrigin && !hostnameAllowed(url.hostname, suffixes)) return undefined;
    return url.toString();
  } catch {
    return undefined;
  }
}

function optionalExactOriginGetUrl(value: string, expectedOrigin: string) {
  try {
    const url = new URL(value);
    if (url.origin !== expectedOrigin || url.username || url.password || url.hash) return undefined;
    return url.toString();
  } catch {
    return undefined;
  }
}

function exactJsonPath(value: unknown): string[] | undefined {
  if (!Array.isArray(value) || value.length === 0 || value.length > 8) return undefined;
  const path = value.filter((part): part is string =>
    typeof part === "string" && /^[A-Za-z0-9_.:-]{1,128}$/.test(part) &&
    !["__proto__", "prototype", "constructor"].includes(part)
  );
  return path.length === value.length ? path : undefined;
}

function hostnameFromAllowedHttpsUrl(value: string | undefined, suffixes: readonly string[]) {
  if (value === undefined) return undefined;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password && hostnameAllowed(url.hostname, suffixes)
      ? url.hostname.toLowerCase()
      : undefined;
  } catch {
    return undefined;
  }
}

function hostnameAllowed(hostname: string, suffixes: readonly string[]) {
  const normalized = hostname.toLowerCase().replace(/\.$/, "");
  return suffixes.some((suffix) => normalized === suffix || normalized.endsWith(`.${suffix}`));
}

function isAllowedCloudflareResource(value: string, expectedOrigin: string) {
  try {
    const url = new URL(value);
    if (url.username || url.password || url.protocol !== "https:") return false;
    if (url.origin === expectedOrigin) return url.pathname.startsWith("/cdn-cgi/challenge-platform/");
    return url.hostname.toLowerCase() === "challenges.cloudflare.com";
  } catch {
    return false;
  }
}

function allowedDataDomeUrl(value: string, expectedOrigin: string) {
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password || !hostnameAllowed(url.hostname, ["captcha-delivery.com", "datadome.co"])) {
      return undefined;
    }
    const referer = url.searchParams.get("referer");
    if (referer) {
      try {
        if (new URL(referer).origin !== expectedOrigin) return undefined;
      } catch {
        return undefined;
      }
    }
    return url.toString();
  } catch {
    return undefined;
  }
}

function classifyDataDomeScriptUrl(value: string) {
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password ||
      !hostnameAllowed(url.hostname, ["captcha-delivery.com", "datadome.co"])) return undefined;
    if (/(?:^|\/)c\.js$/i.test(url.pathname)) return { url: url.toString(), version: "modern_c" as const };
    if (/(?:^|\/)i\.js$/i.test(url.pathname)) return { url: url.toString(), version: "legacy_i" as const };
    return undefined;
  } catch {
    return undefined;
  }
}

function exactPrimitiveRecord(value: unknown): Record<string, string | number | boolean> | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const entries = Object.entries(value as Record<string, unknown>);
  if (entries.length > 64) return undefined;
  const result: Record<string, string | number | boolean> = {};
  for (const [key, child] of entries) {
    if (!/^[A-Za-z0-9_.:-]{1,128}$/.test(key) || !["string", "number", "boolean"].includes(typeof child)) return undefined;
    if (typeof child === "string" && (!validBoundedValue(child, 8_192, true))) return undefined;
    if (typeof child === "number" && !Number.isFinite(child)) return undefined;
    result[key] = child as string | number | boolean;
  }
  return result;
}

function optionalJsonObjectString(value: string | undefined) {
  if (value === undefined) return undefined;
  if (!validBoundedValue(value, 2_000_000)) return undefined;
  try {
    const parsed = JSON.parse(value) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? value : undefined;
  } catch {
    return undefined;
  }
}

function withFingerprint<T extends Omit<DetectedExtendedCaptchaChallenge, "fingerprint">>(contract: T): T & { fingerprint: string } {
  return { ...contract, fingerprint: stableHash(JSON.stringify(contract)) };
}

function stableHash(value: string) {
  let first = 0x811c9dc5;
  let second = 0x01000193;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    first = Math.imul(first ^ code, 0x01000193);
    second = Math.imul(second ^ (code + index), 0x27d4eb2d);
  }
  return (first >>> 0).toString(16).padStart(8, "0") + (second >>> 0).toString(16).padStart(8, "0");
}
