import { createHash } from "node:crypto";
import { BadRequestException } from "@nestjs/common";
import type { Prisma, SiteAccountCredentialStatus } from "@prisma/client";
import { SPRINT500_TARGET_URL } from "./sprint500-project";

export interface Sprint500PersistPlacementResultDto {
  candidate?: {
    id?: unknown;
    siteId?: unknown;
    domain?: unknown;
  };
  proxy?: {
    id?: unknown;
    proxyEndpointId?: unknown;
    leaseId?: unknown;
  } | null;
  session?: {
    siteAccountCredentialId?: unknown;
    emailAccountId?: unknown;
    session?: {
      email?: unknown;
      username?: unknown;
    };
  } | null;
  payload?: {
    targetUrl?: unknown;
    shortDescription?: unknown;
  };
  mappingResult?: Record<string, unknown> | null;
  result?: Record<string, unknown>;
  placementStatus?: unknown;
  proxyDisposition?: unknown;
}

export interface PlacementCandidateRow {
  id: string;
  siteId: string | null;
  domain: string;
  url: string;
  status: string;
  testStatus: string;
  analysis: Prisma.JsonValue | null;
  site: {
    id: string;
    domain: string;
    url: string;
    automationAllowed: boolean;
    status: string;
    permissionSource?: string | null;
    accountCredentials: Array<{
      id: string;
      emailAccountId: string;
      secretRef: string;
      status: SiteAccountCredentialStatus;
      emailAccount: {
        id: string;
        email: string;
        status: string;
      };
    }>;
  } | null;
}

type Sprint500PlacementStatus =
  | "placement_succeeded"
  | "deferred_placement_map_missing"
  | "placement_login_failed"
  | "placement_failed_timeout"
  | "placement_failed_selector"
  | "placement_failed_validation"
  | "placement_failed_network"
  | "placement_deferred_blocker"
  | "placement_failed_other";

export type Sprint500ProxyDisposition = "release" | "increment_failure" | "mark_failed" | "not_assigned";

const SPRINT500_SHORT_DESCRIPTION = "Example Project — creative digital initiative.";

export function mergeSprint500PlacementAnalysis(
  existing: unknown,
  input: {
    placementStatus: Sprint500PlacementStatus;
    result: Record<string, unknown>;
    input: Sprint500PersistPlacementResultDto;
    payload: { targetUrl: string; shortDescription: string };
    finishedAt: Date;
  }
) {
  const base = record(existing) ?? {};
  const previous = record(base.sprint500Placement) ?? {};
  return {
    ...base,
    ...(input.placementStatus === "placement_login_failed"
      ? {
          registrationProbe: {
            ...(record(base.registrationProbe) ?? {}),
            status: "registered_unverified",
            verificationFailedAt: input.finishedAt.toISOString(),
            verificationFailureReason: stringValue(input.result.error) ?? "placement_login_failed"
          }
        }
      : {}),
    sprint500Placement: {
      ...previous,
      version: 1,
      status: input.placementStatus,
      completedAt: input.finishedAt.toISOString(),
      result: compactPlacementResult(input.result),
      evidence: record(input.result.evidence) ?? {},
      payload: input.payload,
      mappingResult: compactPlacementResult(record(input.input.mappingResult)),
      proxyEndpointId: stringValue(input.input.proxy?.proxyEndpointId) ?? stringValue(input.input.proxy?.id),
      emailAccountId: stringValue(input.input.session?.emailAccountId),
      siteAccountCredentialId: stringValue(input.input.session?.siteAccountCredentialId)
    }
  };
}

export function toPlacementMap(input: Record<string, unknown> | null) {
  if (!input || input.mode !== "authenticated_placement") return null;
  if (!stringValue(input.entryUrl) || !/^https?:\/\//i.test(stringValue(input.entryUrl)!)) return null;
  return input;
}

export function toLoginMap(analysis: Record<string, unknown>, candidate: PlacementCandidateRow) {
  const direct = toStoredLoginMap(record(analysis.loginMap))
    ?? toStoredLoginMap(record(record(analysis.sprint500Placement)?.loginMap))
    ?? toStoredLoginMap(record(record(analysis.authenticatedPlacement)?.loginMap))
    ?? toStoredLoginMap(record(record(analysis.registrationMap)?.loginMap));
  if (direct) return direct;
  return fallbackLoginMapFromRegistrationMap(record(analysis.registrationMap), candidate);
}

function toStoredLoginMap(input: Record<string, unknown> | null) {
  if (!input) return null;
  const loginUrl = stringValue(input.loginUrl);
  const fields = record(input.fields);
  const email = toDetectedField(fields?.email);
  const password = toDetectedField(fields?.password);
  const submit = toControl(input.submit);
  const openLogin = toControl(input.openLogin);
  if (!loginUrl || !/^https?:\/\//i.test(loginUrl) || !email || !password || !submit) return null;
  return {
    loginUrl,
    fields: {
      email,
      password,
      ...(toDetectedField(fields?.username, true) ? { username: toDetectedField(fields?.username, true) } : {})
    },
    ...(toLoginCaptcha(input.captcha) ? { captcha: toLoginCaptcha(input.captcha) } : {}),
    ...(openLogin ? { openLogin } : {}),
    submit,
    successMarkers: array(input.successMarkers).map(String).slice(0, 10)
  };
}

function fallbackLoginMapFromRegistrationMap(registrationMap: Record<string, unknown> | null, candidate: PlacementCandidateRow) {
  const registrationUrl = stringValue(registrationMap?.registrationUrl);
  const loginUrl = inferLoginUrl(registrationUrl) ?? inferLoginUrl(candidate.url) ?? new URL("/", candidate.site?.url ?? candidate.url).toString();
  return {
    loginUrl,
    fields: {
      email: {
        selector: "input[type='email'], input[name='email' i], input[name*='email' i], input[name*='mail' i], input[name*='login' i], input[id*='email' i], input[id*='mail' i]",
        source: "detected"
      },
      password: {
        selector: "input[type='password'], input[name*='pass' i], input[id*='pass' i]",
        source: "detected"
      }
    },
    submit: {
      selector: "button[type='submit'], input[type='submit'], button:has-text('Log in'), button:has-text('Login'), button:has-text('Sign in')",
      source: "detected"
    },
    successMarkers: [
      "text=/logout|log out|sign out|my account|profile|dashboard/i"
    ]
  };
}

function inferLoginUrl(input: string | null) {
  if (!input || !/^https?:\/\//i.test(input)) return null;
  try {
    const url = new URL(input);
    const lowerPath = url.pathname.toLowerCase();
    const replacements: Array<[RegExp, string]> = [
      [/register/g, "login"],
      [/registration/g, "login"],
      [/signup/g, "login"],
      [/sign-up/g, "login"],
      [/join/g, "login"]
    ];
    for (const [pattern, replacement] of replacements) {
      if (pattern.test(lowerPath)) {
        url.pathname = url.pathname.replace(pattern, replacement);
        return url.toString();
      }
    }
    for (const key of ["action", "mode", "view"]) {
      const value = url.searchParams.get(key);
      if (value && /register|signup|join/i.test(value)) {
        url.searchParams.set(key, "login");
        return url.toString();
      }
    }
    return new URL("/login", url.origin).toString();
  } catch {
    return null;
  }
}

function toDetectedField(input: unknown, optional = false) {
  const field = record(input);
  const selector = stringValue(field?.selector);
  if (!field || !selector || field.source !== "detected") return null;
  return {
    selector,
    source: "detected",
    ...(stringValue(field.kind) ? { kind: stringValue(field.kind) } : {}),
    ...(optional || field.optional === true ? { optional: true } : {}),
    ...(field.active === false ? { active: false } : {}),
    evidence: array(field.evidence).map(String).slice(0, 10)
  };
}

function toControl(input: unknown) {
  const control = record(input);
  const selector = stringValue(control?.selector);
  if (!selector) return null;
  return {
    selector,
    ...(stringValue(control?.source) ? { source: stringValue(control?.source) } : { source: "detected" }),
    ...(control?.optional === true ? { optional: true } : {}),
    ...(control?.active === false ? { active: false } : {}),
    evidence: array(control?.evidence).map(String).slice(0, 10)
  };
}

function toLoginCaptcha(input: unknown) {
  const captcha = record(input);
  if (!captcha) return null;
  const responseSelector = stringValue(captcha.responseSelector);
  const siteKey = stringValue(captcha.siteKey ?? captcha.websiteKey);
  const siteKeySelector = stringValue(captcha.siteKeySelector);
  if (!responseSelector || (!siteKey && !siteKeySelector)) return null;
  return {
    ...(stringValue(captcha.kind) ? { kind: stringValue(captcha.kind) } : {}),
    ...(stringValue(captcha.type) ? { type: stringValue(captcha.type) } : {}),
    ...(stringValue(captcha.captchaType) ? { captchaType: stringValue(captcha.captchaType) } : {}),
    ...(siteKey ? { siteKey } : {}),
    ...(siteKeySelector ? { siteKeySelector } : {}),
    responseSelector,
    ...(stringValue(captcha.action) ? { action: stringValue(captcha.action) } : {}),
    ...(numberValue(captcha.minScore) === null ? {} : { minScore: numberValue(captcha.minScore)! }),
    ...(typeof captcha.isEnterprise === "boolean" ? { isEnterprise: captcha.isEnterprise } : {}),
    ...(stringValue(captcha.source) ? { source: stringValue(captcha.source) } : {})
  };
}

export function normalizePlacementPayload(input: Sprint500PersistPlacementResultDto["payload"]) {
  const targetUrl = stringValue(input?.targetUrl) ?? SPRINT500_TARGET_URL;
  const shortDescription = stringValue(input?.shortDescription) ?? SPRINT500_SHORT_DESCRIPTION;
  if (!/^https?:\/\//i.test(targetUrl)) throw new BadRequestException("payload.targetUrl must be an http(s) URL");
  return { targetUrl, shortDescription };
}

export function compactPlacementResult(input: Record<string, unknown> | null) {
  if (!input) return null;
  return {
    success: typeof input.success === "boolean" ? input.success : undefined,
    error: stringValue(input.error),
    domain: stringValue(input.domain),
    entryUrl: stringValue(input.entryUrl),
    currentUrl: stringValue(input.currentUrl),
    durationMs: numberValue(input.durationMs),
    filledFields: array(input.filledFields).map(String).slice(0, 30),
    clickedControls: array(input.clickedControls).map(String).slice(0, 30),
    successSignal: stringValue(input.successSignal),
    blockers: array(input.blockers).map(String).slice(0, 20),
    warnings: array(input.warnings).map(String).slice(0, 20)
  };
}

export function compactPlacementOpportunity(input: Record<string, unknown> | null) {
  if (!input) return null;
  return {
    type: stringValue(input.type),
    access: stringValue(input.access),
    entryUrl: stringValue(input.entryUrl),
    formSelector: stringValue(input.formSelector),
    urlSelector: stringValue(input.urlSelector),
    textSelector: stringValue(input.textSelector),
    titleSelector: stringValue(input.titleSelector),
    submitSelector: stringValue(input.submitSelector),
    confidence: stringValue(input.confidence),
    score: numberValue(input.score) ?? 0,
    captchaDetected: input.captchaDetected === true,
    evidence: array(input.evidence).map(String).slice(0, 12)
  };
}

export function compactPlacementRouteDiagnostic(input: Record<string, unknown>) {
  return {
    requestedUrl: stringValue(input.requestedUrl),
    finalUrl: stringValue(input.finalUrl),
    httpStatus: numberValue(input.httpStatus),
    outcome: stringValue(input.outcome),
    failureKind: stringValue(input.failureKind),
    reason: stringValue(input.reason),
    server: stringValue(input.server),
    protection: stringValue(input.protection)
  };
}

export function compactPlacementScanNetwork(input: Record<string, unknown> | null) {
  if (!input) return null;
  return {
    path: stringValue(input.path),
    directAttemptedRoutes: numberValue(input.directAttemptedRoutes) ?? 0,
    proxyAttemptedRoutes: numberValue(input.proxyAttemptedRoutes) ?? 0,
    proxyFallbackReason: stringValue(input.proxyFallbackReason),
    proxyFallbackSkippedReason: stringValue(input.proxyFallbackSkippedReason)
  };
}

export function sprint500PlacementStatus(input: unknown): Sprint500PlacementStatus {
  const value = stringValue(input);
  if ([
    "placement_succeeded",
    "deferred_placement_map_missing",
    "placement_login_failed",
    "placement_failed_timeout",
    "placement_failed_selector",
    "placement_failed_validation",
    "placement_failed_network",
    "placement_deferred_blocker",
    "placement_failed_other"
  ].includes(value ?? "")) return value as Sprint500PlacementStatus;
  throw new BadRequestException("placementStatus is invalid");
}

export function sprint500ProxyDisposition(input: unknown): Sprint500ProxyDisposition {
  const value = stringValue(input);
  if (["release", "increment_failure", "mark_failed", "not_assigned"].includes(value ?? "")) return value as Sprint500ProxyDisposition;
  return "not_assigned";
}

export function placementTestStatus(status: Sprint500PlacementStatus) {
  if (status === "placement_failed_network" || status === "placement_failed_timeout") return "not_started";
  return "manual_review";
}

export function placementCandidateReason(status: Sprint500PlacementStatus, result: Record<string, unknown>) {
  if (status === "placement_succeeded") return "Sprint500 placement succeeded; site promoted to active.";
  return `Sprint500 placement ${status}: ${stringValue(result.error) ?? "no detail"}`;
}

export function isRetryablePreviousPlacementStatus(status: string, error: string | null) {
  if (["placement_map_ready", "deferred_placement_map_missing", "placement_failed_network", "placement_failed_timeout"].includes(status)) {
    return true;
  }
  if (status !== "placement_deferred_blocker") return false;
  return Boolean(error && /locator\.waitFor|ReferenceError|page\.evaluate|mapping_error/i.test(error));
}

export function sprint500Username(seed: string, emailId: string) {
  const digest = createHash("sha256").update(`${seed}|${emailId}`).digest("hex").slice(0, 10);
  return `veriflow_${digest}`;
}

export function normalizeProxyProtocol(input: string) {
  const protocol = input.trim().toLowerCase().replace(/:$/, "");
  return ["http", "https", "socks4", "socks5"].includes(protocol) ? protocol : "http";
}

export function formatProxyHost(host: string) {
  const value = host.trim();
  return value.includes(":") && !value.startsWith("[") ? `[${value}]` : value;
}

export function countActiveLeasesByResource(leases: Array<{ resourceId: string; proxyEndpointId?: string | null }>) {
  const counts = new Map<string, number>();
  for (const lease of leases) {
    const key = lease.proxyEndpointId ?? lease.resourceId;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return counts;
}

export function positiveInt(input: unknown, name: string, max: number) {
  const parsed = Number(input);
  if (!Number.isInteger(parsed) || parsed < 0) throw new BadRequestException(`${name} must be a non-negative integer`);
  return Math.min(parsed, max);
}

export function record(input: unknown): Record<string, unknown> | null {
  return input && typeof input === "object" && !Array.isArray(input) ? input as Record<string, unknown> : null;
}

export function array(input: unknown): unknown[] {
  return Array.isArray(input) ? input : [];
}

export function stringValue(input: unknown) {
  return typeof input === "string" && input.trim().length > 0 ? input.trim() : null;
}

export function numberValue(input: unknown) {
  const parsed = Number(input);
  return Number.isFinite(parsed) ? parsed : null;
}

export type Sprint500CmsFamilyFilter = "xenforo" | "phpbb" | "wordpress";

export function resolveSprint500CmsFamily(analysis: Record<string, unknown>) {
  return normalizeSprint500CmsFamily(
    record(analysis.sprint500CmsFamilyTemplate)?.family ??
      record(record(analysis.sprint500Placement)?.familyTemplate)?.family ??
      record(record(analysis.sprint500Placement)?.placementMap)?.platformFamily ??
      record(record(analysis.admission)?.registration)?.family
  );
}

function normalizeSprint500CmsFamily(input: unknown): Sprint500CmsFamilyFilter | null {
  const value = stringValue(input)?.toLowerCase();
  if (value === "xenforo" || value === "phpbb" || value === "wordpress") return value;
  return null;
}

export function sprint500CmsFamilyFilter(input: unknown): Sprint500CmsFamilyFilter | null {
  const value = stringValue(input)?.toLowerCase();
  if (!value) return null;
  if (value === "xenforo" || value === "phpbb" || value === "wordpress") return value;
  throw new BadRequestException("cmsFamily must be xenforo, phpbb, or wordpress");
}

export function sprint500DomainFilter(input: unknown) {
  const raw = Array.isArray(input) ? input : String(input ?? "").split(",");
  return [...new Set(raw
    .map((value) => String(value).trim().toLowerCase().replace(/^https?:\/\//, "").replace(/^www\./, "").replace(/\/.*$/, ""))
    .filter(Boolean)
  )].slice(0, 100);
}

export function truthy(input: unknown) {
  return input === true || input === "true" || input === 1 || input === "1";
}
