import type { Page } from "playwright";
import type {
  AwsWafSolveResult,
  CloudflareChallengeSolveResult,
  CloudflareWaitingRoomSolveResult,
  DataDomeSolveResult,
  FunCaptchaSolveResult,
  GeeTestV3SolveResult,
  GeeTestV4SolveResult
} from "../captcha-client";
import {
  assertExtendedCaptchaContractCurrentUrl,
  detectExtendedCaptchaChallenge,
  type DetectedExtendedCaptchaChallenge,
  type ExtendedCaptchaKind
} from "./captcha-detection";

export type ExtendedCaptchaSolveResult =
  | CloudflareChallengeSolveResult
  | CloudflareWaitingRoomSolveResult
  | GeeTestV3SolveResult
  | GeeTestV4SolveResult
  | DataDomeSolveResult
  | AwsWafSolveResult
  | FunCaptchaSolveResult;

export interface ExtendedCaptchaApplicationOptions {
  reloadCookieChallenges?: boolean;
}

export interface ExtendedCaptchaApplicationReceipt {
  kind: ExtendedCaptchaKind;
  applied: true;
  method: "token_field" | "structured_fields" | "origin_cookie";
  fieldNames?: string[];
  cookieName?: "cf_clearance" | "datadome" | "aws-waf-token";
  reloaded?: boolean;
  currentUrl: string;
}

export type ExtendedCaptchaApplicationErrorCode =
  | "kind_mismatch"
  | "stale_contract"
  | "unsafe_solution"
  | "user_agent_mismatch"
  | "application_failed"
  | "navigation_escape";

export class ExtendedCaptchaApplicationError extends Error {
  constructor(message: string, readonly code: ExtendedCaptchaApplicationErrorCode) {
    super(message);
    this.name = "ExtendedCaptchaApplicationError";
  }
}

export function isExtendedCaptchaSolveResult(value: unknown): value is ExtendedCaptchaSolveResult {
  if (!value || typeof value !== "object" || !("kind" in value)) return false;
  return [
    "cloudflare_challenge",
    "cloudflare_waiting_room",
    "geetest_v3",
    "geetest_v4",
    "datadome",
    "aws_waf",
    "funcaptcha"
  ].includes(String((value as { kind?: unknown }).kind));
}

/**
 * Applies a provider result only to the exact challenge detected on the current
 * origin. The receipt is deliberately secret-free and safe for telemetry.
 */
export async function applyExtendedCaptchaSolution(
  page: Page,
  contract: DetectedExtendedCaptchaChallenge,
  result: ExtendedCaptchaSolveResult,
  options: ExtendedCaptchaApplicationOptions = {}
): Promise<ExtendedCaptchaApplicationReceipt> {
  assertResultKind(contract, result);
  assertExtendedCaptchaContractCurrentUrl(page.url(), contract);
  const current = await detectExtendedCaptchaChallenge(page, {
    expectedOrigin: contract.expectedOrigin,
    expectedKind: contract.kind
  });
  if (!current || current.fingerprint !== contract.fingerprint) {
    throw new ExtendedCaptchaApplicationError("CAPTCHA contract changed before solution application", "stale_contract");
  }

  switch (contract.kind) {
    case "cloudflare_challenge": {
      if (result.kind !== "cloudflare_challenge") return impossibleResult();
      if (contract.mode === "token") {
        if (result.solution.cloudflareTaskType !== "token") {
          throw new ExtendedCaptchaApplicationError("Cloudflare solution mode does not match the browser contract", "kind_mismatch");
        }
        await assertUserAgentParity(page, result.solution.userAgent);
        const token = safeOpaqueValue(result.solution.token, 2_000_000);
        await applyExactTokenField(page, contract.formSelector, contract.responseSelector, token);
        return {
          kind: contract.kind,
          applied: true,
          method: "token_field",
          fieldNames: ["cf-turnstile-response"],
          currentUrl: page.url()
        };
      }
      if (result.solution.cloudflareTaskType !== "cf_clearance") {
        throw new ExtendedCaptchaApplicationError("Cloudflare solution mode does not match the browser contract", "kind_mismatch");
      }
      return applyOriginCookie(page, contract, "cf_clearance", result.solution.cf_clearance, options);
    }
    case "cloudflare_waiting_room":
      if (result.kind !== "cloudflare_waiting_room") return impossibleResult();
      return applyOriginCookie(page, contract, "cf_clearance", result.solution.cf_clearance, options);
    case "geetest_v3": {
      if (result.kind !== "geetest_v3") return impossibleResult();
      const fields = {
        geetest_challenge: safeOpaqueValue(result.solution.challenge, 2_000_000),
        geetest_validate: safeOpaqueValue(result.solution.validate, 2_000_000),
        geetest_seccode: safeOpaqueValue(result.solution.seccode, 2_000_000)
      };
      await applyExactStructuredFields(page, contract.formSelector, fields);
      return {
        kind: contract.kind,
        applied: true,
        method: "structured_fields",
        fieldNames: Object.keys(fields),
        currentUrl: page.url()
      };
    }
    case "geetest_v4": {
      if (result.kind !== "geetest_v4") return impossibleResult();
      const fields = {
        captcha_id: safeOpaqueValue(result.solution.captcha_id, 2_000_000),
        lot_number: safeOpaqueValue(result.solution.lot_number, 2_000_000),
        pass_token: safeOpaqueValue(result.solution.pass_token, 2_000_000),
        gen_time: safeOpaqueValue(result.solution.gen_time, 2_000_000),
        captcha_output: safeOpaqueValue(result.solution.captcha_output, 2_000_000)
      };
      if (fields.captcha_id !== contract.gt) {
        throw new ExtendedCaptchaApplicationError("GeeTest v4 result belongs to a different CAPTCHA id", "unsafe_solution");
      }
      await applyExactStructuredFields(page, contract.formSelector, fields);
      return {
        kind: contract.kind,
        applied: true,
        method: "structured_fields",
        fieldNames: Object.keys(fields),
        currentUrl: page.url()
      };
    }
    case "datadome": {
      if (result.kind !== "datadome") return impossibleResult();
      const value = exactDataDomeCookieForCurrentHost(result, new URL(contract.expectedOrigin).hostname);
      return applyOriginCookie(page, contract, "datadome", value, options);
    }
    case "aws_waf": {
      if (result.kind !== "aws_waf") return impossibleResult();
      const solutionUserAgent = "userAgent" in result.solution ? result.solution.userAgent : undefined;
      await assertUserAgentParity(page, solutionUserAgent);
      const value = "cookies" in result.solution
        ? result.solution.cookies["aws-waf-token"]
        : result.solution.existing_token;
      return applyOriginCookie(page, contract, "aws-waf-token", value, options);
    }
    case "funcaptcha": {
      if (result.kind !== "funcaptcha") return impossibleResult();
      await assertUserAgentParity(page, result.solution.userAgent);
      const token = safeOpaqueValue(result.solution.token || result.token, 2_000_000);
      await applyExactTokenField(page, contract.formSelector, contract.responseSelector, token);
      return {
        kind: contract.kind,
        applied: true,
        method: "token_field",
        fieldNames: ["fc-token"],
        currentUrl: page.url()
      };
    }
  }
}

function assertResultKind(contract: DetectedExtendedCaptchaChallenge, result: ExtendedCaptchaSolveResult) {
  if (!("kind" in result) || result.kind !== contract.kind) {
    throw new ExtendedCaptchaApplicationError("CAPTCHA result kind does not match the browser contract", "kind_mismatch");
  }
}

async function applyExactTokenField(
  page: Page,
  formSelector: string,
  responseSelector: string,
  token: string
) {
  return page.evaluate(
    ({ exactFormSelector, exactResponseSelector, value }) => {
      const forms = document.querySelectorAll<HTMLFormElement>(exactFormSelector);
      const responses = document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>(exactResponseSelector);
      if (forms.length !== 1 || responses.length !== 1 || !forms[0]!.contains(responses[0]!)) {
        return false;
      }
      // Never invoke page-owned completion callbacks or synthetic input/change
      // handlers here. Either can submit or call fetch/XHR before the scenario's
      // explicit write step. A later submit serializes this exact field value.
      setValue(responses[0]!, value);
      return responses[0]!.value === value;

      function setValue(element: HTMLInputElement | HTMLTextAreaElement, nextValue: string) {
        const prototype = element instanceof HTMLInputElement ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;
        const setter = Object.getOwnPropertyDescriptor(prototype, "value")?.set;
        if (setter) setter.call(element, nextValue);
        else element.value = nextValue;
      }
    },
    {
      exactFormSelector: formSelector,
      exactResponseSelector: responseSelector,
      value: token
    }
  ).then((applied) => {
    if (!applied) throw new ExtendedCaptchaApplicationError("Exact CAPTCHA response field could not be updated", "application_failed");
  });
}

async function applyExactStructuredFields(
  page: Page,
  formSelector: string,
  fields: Record<string, string>
) {
  return page.evaluate(
    ({ exactFormSelector, exactFields }) => {
      const forms = document.querySelectorAll<HTMLFormElement>(exactFormSelector);
      if (forms.length !== 1) return false;
      const form = forms[0]!;
      for (const [name, value] of Object.entries(exactFields)) {
        const matches = form.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>(`input[name='${name}'], textarea[name='${name}']`);
        if (matches.length > 1) return false;
        const field = matches[0] ?? createHiddenField(form, name);
        // Keep solution application inert. The explicit scenario submit owns
        // all page callbacks, validation events and network side effects.
        setValue(field, value);
        if (field.value !== value) return false;
      }
      return true;

      function createHiddenField(parent: HTMLFormElement, name: string) {
        const input = document.createElement("input");
        input.type = "hidden";
        input.name = name;
        parent.appendChild(input);
        return input;
      }
      function setValue(element: HTMLInputElement | HTMLTextAreaElement, nextValue: string) {
        const prototype = element instanceof HTMLInputElement ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;
        const setter = Object.getOwnPropertyDescriptor(prototype, "value")?.set;
        if (setter) setter.call(element, nextValue);
        else element.value = nextValue;
      }
    },
    {
      exactFormSelector: formSelector,
      exactFields: fields
    }
  ).then((applied) => {
    if (!applied) throw new ExtendedCaptchaApplicationError("Exact GeeTest fields could not be updated", "application_failed");
  });
}

async function applyOriginCookie(
  page: Page,
  contract: DetectedExtendedCaptchaChallenge,
  name: "cf_clearance" | "datadome" | "aws-waf-token",
  rawValue: string,
  options: ExtendedCaptchaApplicationOptions
): Promise<ExtendedCaptchaApplicationReceipt> {
  const value = safeCookieValue(rawValue);
  assertExtendedCaptchaContractCurrentUrl(page.url(), contract);
  const origin = new URL(contract.expectedOrigin);
  await page.context().addCookies([{
    name,
    value,
    url: `${origin.origin}/`,
    secure: origin.protocol === "https:",
    sameSite: "Lax"
  }]);
  const stored = (await page.context().cookies(contract.observedUrl)).filter((cookie) => cookie.name === name);
  if (stored.length !== 1 || stored[0]!.value !== value || stored[0]!.domain.replace(/^\./, "") !== origin.hostname) {
    throw new ExtendedCaptchaApplicationError("Origin-scoped CAPTCHA cookie could not be verified", "application_failed");
  }

  const reload = options.reloadCookieChallenges !== false;
  if (reload) {
    await page.reload({ waitUntil: "domcontentloaded" });
    let currentOrigin: string;
    try { currentOrigin = new URL(page.url()).origin; } catch { currentOrigin = ""; }
    if (currentOrigin !== contract.expectedOrigin) {
      throw new ExtendedCaptchaApplicationError("CAPTCHA cookie reload left the authorized origin", "navigation_escape");
    }
  }
  return {
    kind: contract.kind,
    applied: true,
    method: "origin_cookie",
    cookieName: name,
    ...(reload ? { reloaded: true } : {}),
    currentUrl: page.url()
  };
}

function exactDataDomeCookieForCurrentHost(result: DataDomeSolveResult, currentHostname: string) {
  const values = new Set<string>();
  for (const [domain, state] of Object.entries(result.solution.domains)) {
    if (!domainMatchesCurrentHost(domain, currentHostname)) continue;
    for (const [name, value] of Object.entries(state.cookies)) {
      if (name.toLowerCase() === "datadome") values.add(safeCookieValue(value));
    }
  }
  if (values.size !== 1) {
    throw new ExtendedCaptchaApplicationError("DataDome solution has no unique cookie for the current origin", "unsafe_solution");
  }
  return [...values][0]!;
}

function domainMatchesCurrentHost(value: string, currentHostname: string) {
  const normalized = value.trim().toLowerCase();
  if (normalized === currentHostname || normalized === `.${currentHostname}`) return true;
  try {
    const url = new URL(normalized.includes("://") ? normalized : `https://${normalized.replace(/^\./, "")}`);
    return !url.username && !url.password && url.hostname === currentHostname;
  } catch {
    return false;
  }
}

async function assertUserAgentParity(page: Page, solutionUserAgent: string | undefined) {
  if (!solutionUserAgent) return;
  const browserUserAgent = await page.evaluate(() => navigator.userAgent);
  if (solutionUserAgent !== browserUserAgent) {
    throw new ExtendedCaptchaApplicationError("Solver and browser User-Agent values do not match", "user_agent_mismatch");
  }
}

function safeOpaqueValue(value: string, maxLength: number) {
  if (typeof value !== "string" || value.length === 0 || value.length > maxLength || value.includes("\0")) {
    throw new ExtendedCaptchaApplicationError("CAPTCHA solution contains an invalid opaque value", "unsafe_solution");
  }
  return value;
}

function safeCookieValue(value: string) {
  if (typeof value !== "string" || value.length === 0 || value.length > 64_000 || /[;\r\n\0]/.test(value)) {
    throw new ExtendedCaptchaApplicationError("CAPTCHA solution contains an invalid cookie value", "unsafe_solution");
  }
  return value;
}

function impossibleResult(): never {
  throw new ExtendedCaptchaApplicationError("CAPTCHA result kind does not match the browser contract", "kind_mismatch");
}
