import type { Page } from "playwright";
import type {
  AwsWafSolveInput,
  CaptchaProvider,
  CaptchaProxy,
  CloudflareChallengeSolveInput,
  CloudflareWaitingRoomSolveInput,
  DataDomeSolveInput,
  FunCaptchaSolveInput,
  GeeTestV3SolveInput,
  GeeTestV4SolveInput
} from "../captcha-client";
import {
  assertExtendedCaptchaContractCurrentUrl,
  detectExtendedCaptchaChallenge,
  type DetectedExtendedCaptchaChallenge
} from "./captcha-detection";

export type ExtendedCaptchaSolveInput =
  | CloudflareChallengeSolveInput
  | CloudflareWaitingRoomSolveInput
  | GeeTestV3SolveInput
  | GeeTestV4SolveInput
  | DataDomeSolveInput
  | AwsWafSolveInput
  | FunCaptchaSolveInput;

export interface ExtendedCaptchaSolveRuntimeOptions {
  proxy?: CaptchaProxy;
  provider?: CaptchaProvider;
  allowFallback?: boolean;
  timeoutMs?: number;
  pollIntervalMs?: number;
}

export class ExtendedCaptchaBridgeError extends Error {
  constructor(message: string, readonly code: "stale_contract" | "proxy_required" | "cookie_missing" | "unsupported_user_agent") {
    super(message);
    this.name = "ExtendedCaptchaBridgeError";
  }
}

/**
 * Converts a browser-observed public contract into the live captcha-client
 * input. Secrets such as HTML and cookies are read just-in-time and are never
 * included in the persisted detection fingerprint or an error message.
 */
export async function buildExtendedCaptchaSolveInput(
  page: Page,
  contract: DetectedExtendedCaptchaChallenge,
  options: ExtendedCaptchaSolveRuntimeOptions = {}
): Promise<ExtendedCaptchaSolveInput> {
  assertExtendedCaptchaContractCurrentUrl(page.url(), contract);
  const current = await detectExtendedCaptchaChallenge(page, {
    expectedOrigin: contract.expectedOrigin,
    expectedKind: contract.kind
  });
  if (!current || current.fingerprint !== contract.fingerprint) {
    throw new ExtendedCaptchaBridgeError("CAPTCHA contract changed before provider dispatch", "stale_contract");
  }

  const userAgent = await page.evaluate(() => navigator.userAgent);
  const common = {
    ...(options.provider ? { provider: options.provider } : {}),
    ...(options.allowFallback === undefined ? {} : { allowFallback: options.allowFallback }),
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
    ...(options.pollIntervalMs === undefined ? {} : { pollIntervalMs: options.pollIntervalMs }),
    ...(options.proxy ? { proxy: options.proxy } : {}),
    userAgent
  };

  switch (contract.kind) {
    case "cloudflare_challenge": {
      requireWindowsUserAgent(userAgent, contract.kind);
      if (contract.mode === "token") {
        return {
          ...common,
          kind: "cloudflare_challenge",
          cloudflareTaskType: "token",
          websiteURL: contract.observedUrl,
          websiteKey: contract.websiteKey,
          pageAction: contract.pageAction,
          pageData: contract.pageData,
          data: contract.data
        };
      }
      const proxy = requireProxy(options.proxy, contract.kind);
      return {
        ...common,
        kind: "cloudflare_challenge",
        cloudflareTaskType: "cf_clearance",
        websiteURL: contract.observedUrl,
        websiteKey: contract.websiteKey,
        htmlPageBase64: await boundedPageHtmlBase64(page),
        proxy
      };
    }
    case "cloudflare_waiting_room": {
      requireWindowsUserAgent(userAgent, contract.kind);
      const proxy = requireProxy(options.proxy, contract.kind);
      return {
        ...common,
        kind: "cloudflare_waiting_room",
        websiteURL: contract.observedUrl,
        websiteKey: contract.websiteKey,
        htmlPageBase64: await boundedPageHtmlBase64(page),
        proxy
      };
    }
    case "geetest_v3": {
      const refreshed = await refreshGeeTestV3Contract(page, contract);
      assertExtendedCaptchaContractCurrentUrl(page.url(), contract);
      const afterRefresh = await detectExtendedCaptchaChallenge(page, {
        expectedOrigin: contract.expectedOrigin,
        expectedKind: contract.kind
      });
      if (!afterRefresh || afterRefresh.fingerprint !== contract.fingerprint) {
        throw new ExtendedCaptchaBridgeError("CAPTCHA contract changed during GeeTest refresh", "stale_contract");
      }
      return {
        ...common,
        kind: "geetest_v3",
        websiteURL: contract.observedUrl,
        gt: refreshed.gt,
        challenge: refreshed.challenge,
        ...(contract.geetestApiServerSubdomain ? { geetestApiServerSubdomain: contract.geetestApiServerSubdomain } : {})
      };
    }
    case "geetest_v4":
      return {
        ...common,
        kind: "geetest_v4",
        websiteURL: contract.observedUrl,
        gt: contract.gt,
        ...(contract.geetestGetLib ? { geetestGetLib: contract.geetestGetLib } : {}),
        ...(contract.initParameters ? { initParameters: contract.initParameters } : {})
      };
    case "datadome": {
      const proxy = requireProxy(options.proxy, contract.kind);
      const cookies = await page.context().cookies(contract.observedUrl);
      const datadome = cookies.filter((cookie) => cookie.name.toLowerCase() === "datadome");
      if (datadome.length !== 1 || !validCookieValue(datadome[0]!.value)) {
        throw new ExtendedCaptchaBridgeError("DataDome browser cookie is missing or ambiguous", "cookie_missing");
      }
      return {
        ...common,
        kind: "datadome",
        websiteURL: contract.observedUrl,
        metadata: {
          captchaUrl: contract.captchaUrl,
          datadomeCookie: `datadome=${datadome[0]!.value}`,
          ...(contract.scriptVersion === "modern_c" ? { datadomeVersion: "new" as const } : {})
        },
        proxy
      };
    }
    case "aws_waf":
      if (contract.mode === "captcha") {
        return {
          ...common,
          kind: "aws_waf",
          mode: "captcha",
          websiteURL: contract.observedUrl,
          websiteKey: contract.websiteKey,
          captchaScript: contract.captchaScript,
          cookieSolution: true
        };
      }
      if (contract.mode === "challenge") {
        return {
          ...common,
          kind: "aws_waf",
          mode: "challenge",
          websiteURL: contract.observedUrl,
          websiteKey: contract.websiteKey,
          challengeScript: contract.challengeScript,
          context: contract.context,
          iv: contract.iv,
          ...(contract.captchaScript ? { captchaScript: contract.captchaScript } : {}),
          cookieSolution: true
        };
      }
      return {
        ...common,
        kind: "aws_waf",
        mode: "challenge_only",
        websiteURL: contract.observedUrl,
        challengeScript: contract.challengeScript,
        cookieSolution: true
      };
    case "funcaptcha":
      return {
        ...common,
        kind: "funcaptcha",
        websiteURL: contract.observedUrl,
        websitePublicKey: contract.websitePublicKey,
        ...(contract.data ? { data: contract.data } : {}),
        ...(contract.funcaptchaApiJSSubdomain ? { funcaptchaApiJSSubdomain: contract.funcaptchaApiJSSubdomain } : {})
      };
  }
}

function requireProxy(proxy: CaptchaProxy | undefined, kind: string) {
  if (!proxy) throw new ExtendedCaptchaBridgeError(`${kind} requires the browser job proxy`, "proxy_required");
  return proxy;
}

function requireWindowsUserAgent(userAgent: string, kind: string) {
  if (!/Windows NT/i.test(userAgent)) {
    throw new ExtendedCaptchaBridgeError(`${kind} requires a Windows browser context with solver/browser User-Agent parity`, "unsupported_user_agent");
  }
}

async function boundedPageHtmlBase64(page: Page) {
  const html = await page.content();
  const encoded = Buffer.from(html, "utf8").toString("base64");
  if (!encoded || encoded.length > 12_000_000) {
    throw new ExtendedCaptchaBridgeError("CAPTCHA page HTML is outside the provider size limit", "stale_contract");
  }
  return encoded;
}

function validCookieValue(value: string) {
  return value.length > 0 && value.length <= 64_000 && !/[;\r\n\0]/.test(value);
}

async function refreshGeeTestV3Contract(
  page: Page,
  contract: Extract<DetectedExtendedCaptchaChallenge, { kind: "geetest_v3" }>
) {
  if (!contract.refresh) {
    throw new ExtendedCaptchaBridgeError("GeeTest v3 freshness cannot be proven before provider dispatch", "stale_contract");
  }
  let refreshUrl: URL;
  try {
    refreshUrl = new URL(contract.refresh.url);
  } catch {
    throw new ExtendedCaptchaBridgeError("GeeTest v3 refresh contract is invalid", "stale_contract");
  }
  if (refreshUrl.origin !== contract.expectedOrigin || refreshUrl.username || refreshUrl.password || refreshUrl.hash) {
    throw new ExtendedCaptchaBridgeError("GeeTest v3 refresh left the authorized origin", "stale_contract");
  }

  const refreshed = await page.evaluate(async ({ exactUrl, gtPath, challengePath }) => {
    try {
      const response = await fetch(exactUrl, {
        method: "GET",
        credentials: "include",
        cache: "no-store",
        redirect: "error",
        headers: { accept: "application/json" }
      });
      if (!response.ok || response.redirected || response.url !== exactUrl ||
        !/\b(?:application|text)\/(?:[A-Za-z0-9.+-]*\+)?json\b/i.test(response.headers.get("content-type") ?? "")) return null;
      const body = await response.text();
      if (!body || body.length > 1_000_000) return null;
      const parsed = JSON.parse(body) as unknown;
      return {
        gt: readPath(parsed, gtPath),
        challenge: readPath(parsed, challengePath)
      };
    } catch {
      return null;
    }

    function readPath(value: unknown, path: string[]) {
      let current = value;
      for (const part of path) {
        if (!current || typeof current !== "object" || Array.isArray(current) ||
          !Object.prototype.hasOwnProperty.call(current, part)) return null;
        current = (current as Record<string, unknown>)[part];
      }
      return typeof current === "string" ? current : null;
    }
  }, {
    exactUrl: refreshUrl.toString(),
    gtPath: contract.refresh.gtPath,
    challengePath: contract.refresh.challengePath
  });

  if (!refreshed || !validRefreshValue(refreshed.gt, 8_192) ||
    !validRefreshValue(refreshed.challenge, 32_768) || refreshed.gt !== contract.gt ||
    refreshed.challenge === contract.challenge) {
    throw new ExtendedCaptchaBridgeError("GeeTest v3 refresh did not produce a fresh matching challenge", "stale_contract");
  }
  return { gt: refreshed.gt, challenge: refreshed.challenge };
}

function validRefreshValue(value: unknown, maxLength: number): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= maxLength && !value.includes("\0");
}
