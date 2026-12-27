import { BadRequestException, Injectable } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { createHash } from "node:crypto";
import { access } from "node:fs/promises";
import { constants as fsConstants } from "node:fs";
import { PrismaService } from "../prisma/prisma.service";
import { SiteContractSchema, stableSerialize } from "./platform-domain";
import { PlatformFlagsService } from "./platform-flags";

export const ANONYMOUS_LOGIN_FORM_MODE = "anonymous_login_form_readonly";
export const PORTAL_FIXTURE_A_LOGIN_URL = "https://portal-fixture-a.example/user";
const MAX_WALL_SECONDS = 30;
const MAX_COST_USD = 0.003;
const REDACTED_KEYS = /csrf|token|cookie|password|secret|authorization|email/i;

export type LoginFormForensicClassification =
  | "EXACT_FORM_ACTION_ALREADY_OBSERVED"
  | "FORM_ACTION_MISSING"
  | "CLIENT_SIDE_LOGIN_MUTATION"
  | "MULTI_FORM_AMBIGUOUS"
  | "MULTI_SUBMIT_AMBIGUOUS"
  | "HUMAN_REQUIRED"
  | "UNKNOWN";

export type NormalizedLoginFormAction =
  | { status: "observed"; host: string; path: string; queryPolicy: "none" | "query_present_not_persisted" }
  | { status: "same_document_candidate"; host: string; path: string; queryPolicy: "none" | "query_present_not_persisted" }
  | { status: "blocked_external" | "blocked_javascript" | "malformed" | "missing" };

export type AnonymousLoginFormEvidenceInput = {
  method?: string | null;
  action?: string | null;
  fields?: Array<{ role?: string; type?: string; label?: string; placeholder?: string; hidden?: boolean }>;
  submit?: { role?: string; type?: string; label?: string; formIndex?: number } | Array<{ role?: string; type?: string; label?: string; formIndex?: number }> | null;
  captchaMarker?: string | null;
  mfaMarker?: string | null;
};

export function normalizeLoginFormAction(rawAction: string | null | undefined, sourceUrl: string, allowedHost: string): NormalizedLoginFormAction {
  let source: URL;
  try { source = new URL(sourceUrl); } catch { return { status: "malformed" }; }
  if (!rawAction || rawAction.trim() === "") {
    return { status: "same_document_candidate", host: source.hostname.toLowerCase(), path: source.pathname || "/", queryPolicy: source.search ? "query_present_not_persisted" : "none" };
  }
  if (/^\s*javascript:/i.test(rawAction)) return { status: "blocked_javascript" };
  let action: URL;
  try { action = new URL(rawAction, source); } catch { return { status: "malformed" }; }
  if (!["https:", "http:"].includes(action.protocol)) return { status: "malformed" };
  if (action.hostname.toLowerCase() !== allowedHost.toLowerCase()) return { status: "blocked_external" };
  return { status: "observed", host: action.hostname.toLowerCase(), path: action.pathname || "/", queryPolicy: action.search ? "query_present_not_persisted" : "none" };
}

export function submitControlSignature(input: NonNullable<AnonymousLoginFormEvidenceInput["submit"]>) {
  if (Array.isArray(input)) throw new Error("anonymous_login_form_multiple_submit_controls");
  const role = sanitizeText(input.role, 48) || "unknown";
  const type = sanitizeText(input.type, 48) || "unknown";
  const label = sanitizeText(input.label, 120) || "";
  const formIndex = Number.isInteger(input.formIndex) && (input.formIndex ?? -1) >= 0 ? input.formIndex : -1;
  return createHash("sha256").update(stableSerialize({ role, type, label, formIndex, version: 1 })).digest("hex");
}

/** Classifies only sanitized, structural form facts. It never treats a page
 * URL, a selector, or a hidden field as proof of a POST endpoint. */
export function classifyAnonymousLoginFormEvidence(input: {
  forms: AnonymousLoginFormEvidenceInput[];
  sourceUrl: string;
  allowedHost: string;
}): { classification: LoginFormForensicClassification; action: NormalizedLoginFormAction | null; blocker: string | null } {
  if (input.forms.some((form) => form.captchaMarker || form.mfaMarker)) return { classification: "HUMAN_REQUIRED", action: null, blocker: "captcha_or_mfa_marker_observed" };
  if (input.forms.length > 1) return { classification: "MULTI_FORM_AMBIGUOUS", action: null, blocker: "multiple_login_forms" };
  const form = input.forms[0];
  if (!form) return { classification: "FORM_ACTION_MISSING", action: null, blocker: "login_form_not_observed" };
  const action = normalizeLoginFormAction(form.action, input.sourceUrl, input.allowedHost);
  if (action.status === "blocked_javascript") return { classification: "CLIENT_SIDE_LOGIN_MUTATION", action, blocker: "javascript_action_forbidden" };
  if (action.status === "blocked_external") return { classification: "HUMAN_REQUIRED", action, blocker: "external_form_action_blocked" };
  if (action.status !== "observed" || String(form.method ?? "").toUpperCase() !== "POST") return { classification: "FORM_ACTION_MISSING", action, blocker: "exact_post_action_not_observed" };
  if (Array.isArray(form.submit)) return { classification: "MULTI_SUBMIT_AMBIGUOUS", action, blocker: "multiple_submit_controls" };
  if (!form.submit || !isSubmitControl(form.submit)) return { classification: "FORM_ACTION_MISSING", action, blocker: "submit_evidence_missing" };
  const hasUsername = form.fields?.some((field) => !field.hidden && /email|user|name/i.test(`${field.label ?? ""} ${field.placeholder ?? ""} ${field.type ?? ""}`)) ?? false;
  const hasPassword = form.fields?.some((field) => !field.hidden && String(field.type ?? "").toLowerCase() === "password") ?? false;
  return hasUsername && hasPassword
    ? { classification: "EXACT_FORM_ACTION_ALREADY_OBSERVED", action, blocker: null }
    : { classification: "FORM_ACTION_MISSING", action, blocker: "login_field_evidence_missing" };
}

function isSubmitControl(value: Exclude<NonNullable<AnonymousLoginFormEvidenceInput["submit"]>, unknown[]>) {
  const type = String(value.type ?? "").toLowerCase();
  return type === "submit" || (String(value.role ?? "").toLowerCase() === "button" && /sign in|log in|login/i.test(String(value.label ?? "")));
}

function sanitizeText(value: unknown, limit: number) {
  if (typeof value !== "string" || REDACTED_KEYS.test(value)) return "";
  return value.replace(/\s+/g, " ").trim().slice(0, limit);
}

async function isWritableDirectory(path: string | undefined) {
  if (!path?.trim()) return false;
  try { await access(path, fsConstants.R_OK | fsConstants.W_OK); return true; } catch { return false; }
}

@Injectable()
export class PlatformAnonymousLoginFormObservationService {
  constructor(private readonly prisma: PrismaService, private readonly config: ConfigService, private readonly flags: PlatformFlagsService) {}

  async forensic(domain = "portal-fixture-a.example") {
    const normalizedDomain = normalizeDomain(domain);
    const site = await this.prisma.site.findUnique({ where: { domain: normalizedDomain }, select: { id: true, domain: true } });
    if (!site) throw new BadRequestException("anonymous_login_form_site_not_found");
    const binding = await this.prisma.adapterPlatformBinding.findFirst({
      where: { domain: normalizedDomain, adapter: { type: "exact", status: { in: ["canary", "production"] } }, adapterVersionId: { not: null } },
      orderBy: { confidence: "desc" },
      select: { adapterId: true, adapterVersionId: true, adapterVersion: { select: { contract: true, version: true } } }
    });
    const [envelopes, browserRows, enrichmentRows, completionEvidenceCount, scenarioCount, confirmedLoginMetadataCount] = await Promise.all([
      binding?.adapterVersionId ? this.prisma.loginMutationEnvelope.findMany({ where: { adapterVersionId: binding.adapterVersionId }, select: { id: true, status: true, allowedMethod: true, allowedHost: true, allowedPath: true, expectedSubmitEvidenceHash: true, expectedFieldEvidenceHashes: true, envelopeHash: true, provenance: true } }) : Promise.resolve([]),
      this.prisma.browserSiteObservation.findMany({ where: { siteId: site.id }, select: { id: true, sourceUrl: true, forms: true, captchaMarkers: true, botWallMarkers: true, policyStatus: true }, take: 25, orderBy: { observedAt: "desc" } }),
      this.prisma.anonymousSiteEnrichment.findMany({ where: { siteId: site.id }, select: { id: true, sourceUrl: true, forms: true, captchaMarkers: true, blockedReason: true, policyUncertain: true }, take: 25, orderBy: { observedAt: "desc" } }),
      this.prisma.platformContractCompletionEvidence.count({ where: { completion: { siteId: site.id } } }),
      this.prisma.siteScenario.count({ where: { siteId: site.id } }),
      this.prisma.siteAccountCredential.count({ where: { siteId: site.id, status: "confirmed", confirmedAt: { not: null } } })
    ]);
    const contract = SiteContractSchema.safeParse(binding?.adapterVersion?.contract);
    const observedForms = [...browserRows, ...enrichmentRows].flatMap((row) => Array.isArray(row.forms) ? row.forms.filter(isSanitizedForm) : []);
    const classified = contract.success
      ? classifyAnonymousLoginFormEvidence({ forms: observedForms, sourceUrl: contract.data.loginFlow?.loginUrl ?? PORTAL_FIXTURE_A_LOGIN_URL, allowedHost: normalizedDomain })
      : { classification: "UNKNOWN" as const, action: null, blocker: "exact_validated_login_contract_missing" };
    const reviewedEnvelope = envelopes.find((envelope) => envelope.status === "REVIEWED" && envelope.allowedMethod === "POST" && envelope.allowedHost === normalizedDomain && envelope.allowedPath && envelope.expectedSubmitEvidenceHash && Array.isArray(envelope.expectedFieldEvidenceHashes) && envelope.expectedFieldEvidenceHashes.length >= 2);
    const classification = reviewedEnvelope ? "EXACT_FORM_ACTION_ALREADY_OBSERVED" as const : classified.classification;
    const exactMethodActionObserved = Boolean(reviewedEnvelope);
    return {
      domain: normalizedDomain,
      siteId: site.id,
      classification,
      exactMethodActionObserved,
      submitEvidenceObserved: Boolean(reviewedEnvelope?.expectedSubmitEvidenceHash),
      action: reviewedEnvelope ? { method: reviewedEnvelope.allowedMethod, host: reviewedEnvelope.allowedHost, path: reviewedEnvelope.allowedPath, queryPolicy: "reviewed" } : classified.action,
      blocker: reviewedEnvelope ? null : classified.blocker,
      exactAdapter: contract.success && binding ? { adapterId: binding.adapterId, adapterVersionId: binding.adapterVersionId, version: binding.adapterVersion?.version ?? null, loginUrl: contract.data.loginFlow?.loginUrl ?? null } : null,
      sources: {
        reviewedSiteContract: contract.success,
        exactAdapterVersion: Boolean(binding?.adapterVersionId),
        legacyScenarioMetadataCount: scenarioCount,
        browserSiteObservationCount: browserRows.length,
        anonymousSiteEnrichmentCount: enrichmentRows.length,
        completionEvidenceCount,
        historicalConfirmedLoginMetadataCount: confirmedLoginMetadataCount,
        screenshotOrTraceRead: false,
        secretOrAccountValueRead: false
      },
      envelope: reviewedEnvelope ? { id: reviewedEnvelope.id, hash: reviewedEnvelope.envelopeHash, status: reviewedEnvelope.status } : envelopes[0] ? { id: envelopes[0].id, hash: envelopes[0].envelopeHash, status: envelopes[0].status } : null,
      sideEffects: zeroSideEffects()
    };
  }

  async prepare(domain = "portal-fixture-a.example") {
    const forensic = await this.forensic(domain);
    if (!forensic.exactAdapter?.adapterVersionId) throw new BadRequestException("anonymous_login_form_exact_adapter_missing");
    if (forensic.classification === "EXACT_FORM_ACTION_ALREADY_OBSERVED") return { forensic, plan: null, reused: false, sideEffects: zeroSideEffects() };
    const approvedUrl = approvedSameHostLoginUrl(forensic.exactAdapter.loginUrl, forensic.domain);
    if (!approvedUrl) throw new BadRequestException("anonymous_login_form_same_host_login_url_missing");
    const guardrails = anonymousGuardrails();
    const planData = {
      siteId: forensic.siteId,
      sourceAdapterVersionId: forensic.exactAdapter.adapterVersionId,
      mode: ANONYMOUS_LOGIN_FORM_MODE,
      approvedUrls: [approvedUrl],
      guardrails,
      maxWallTimeSeconds: MAX_WALL_SECONDS,
      maxCostUsd: MAX_COST_USD,
      maxRetries: 0,
      maxContexts: 1,
      forensicClassification: forensic.classification
    };
    const latest = await this.prisma.anonymousLoginFormObservationPlan.findFirst({
      where: { siteId: planData.siteId, sourceAdapterVersionId: planData.sourceAdapterVersionId, mode: planData.mode },
      orderBy: { planVersion: "desc" }, include: { _count: { select: { runs: true } } }
    });
    let planVersion = latest?.planVersion ?? 1;
    let planHash = createHash("sha256").update(stableSerialize({ version: planVersion, ...planData })).digest("hex");
    if (latest && latest.planHash === planHash && latest._count.runs === 0) return { forensic, plan: latest, reused: true, sideEffects: zeroSideEffects() };
    if (latest) { planVersion += 1; planHash = createHash("sha256").update(stableSerialize({ version: planVersion, ...planData })).digest("hex"); }
    const existing = await this.prisma.anonymousLoginFormObservationPlan.findUnique({ where: { planHash } });
    if (existing) return { forensic, plan: existing, reused: true, sideEffects: zeroSideEffects() };
    const plan = await this.prisma.anonymousLoginFormObservationPlan.create({ data: { ...planData, planVersion, status: "OBSERVATION_PREPARED_NOT_APPROVED", planHash } });
    return { forensic, plan, reused: false, sideEffects: zeroSideEffects() };
  }

  async preflight(planId: string) {
    const plan = await this.prisma.anonymousLoginFormObservationPlan.findUnique({ where: { id: planId }, include: { site: { select: { domain: true } }, evidence: { select: { id: true } } } });
    if (!plan) throw new BadRequestException("anonymous_login_form_plan_not_found");
    const forensic = await this.forensic(plan.site.domain);
    const approvedUrls = Array.isArray(plan.approvedUrls) ? plan.approvedUrls.filter((url): url is string => typeof url === "string") : [];
    const recomputedHash = createHash("sha256").update(stableSerialize({
      version: plan.planVersion, siteId: plan.siteId, sourceAdapterVersionId: plan.sourceAdapterVersionId, mode: plan.mode,
      approvedUrls, guardrails: plan.guardrails, maxWallTimeSeconds: plan.maxWallTimeSeconds, maxCostUsd: Number(plan.maxCostUsd),
      maxRetries: plan.maxRetries, maxContexts: plan.maxContexts, forensicClassification: plan.forensicClassification
    })).digest("hex");
    const artifactsDir = this.config.get<string>("PLATFORM_ARTIFACTS_DIR");
    const guardrails = plan.guardrails as Record<string, unknown>;
    const allowedMethods = Array.isArray(guardrails.allowedMethods) ? guardrails.allowedMethods : [];
    const checks = {
      immutablePlan: plan.status === "OBSERVATION_PREPARED_NOT_APPROVED",
      planHashValid: plan.planHash === recomputedHash,
      exactApprovedUrl: approvedUrls.length === 1 && approvedSameHostLoginUrl(approvedUrls[0], plan.site.domain) === approvedUrls[0],
      sameHostOnly: guardrails.sameHostOnly === true,
      getHeadOnly: allowedMethods.join(",") === "GET,HEAD",
      artifactDirectoryWritable: await isWritableDirectory(artifactsDir),
      exactAdapter: Boolean(forensic.exactAdapter?.adapterVersionId === plan.sourceAdapterVersionId),
      noAccountReference: true,
      maxWallTime: plan.maxWallTimeSeconds === MAX_WALL_SECONDS,
      maxCost: Number(plan.maxCostUsd) === MAX_COST_USD,
      retries: plan.maxRetries === 0,
      maxContexts: plan.maxContexts === 1,
      browserExecutionFlagDisabled: !this.flags.enabled("ANONYMOUS_BROWSER_OBSERVATION"),
      anonymousLoginFormExecutionFlagDisabled: !this.flags.enabled("ANONYMOUS_LOGIN_FORM_OBSERVATION"),
      noEvidenceRowsBeforeApproval: plan.evidence.length === 0
    };
    const valid = Object.values(checks).every(Boolean);
    return {
      planId: plan.id, planHash: plan.planHash, status: valid ? "ANONYMOUS_LOGIN_FORM_OBSERVATION_APPROVAL_REQUIRED" : "ANONYMOUS_LOGIN_FORM_OBSERVATION_PREFLIGHT_BLOCKED",
      forensic, approvedUrls, guardrails: plan.guardrails, checks,
      nextApproval: valid ? "operator approval for one anonymous GET-only login-form observation" : null,
      sideEffects: zeroSideEffects()
    };
  }

  async listPlans(limit = 5) {
    return this.prisma.anonymousLoginFormObservationPlan.findMany({
      take: Math.min(Math.max(limit, 1), 25), orderBy: { createdAt: "desc" },
      select: { id: true, status: true, planVersion: true, planHash: true, approvedUrls: true, maxWallTimeSeconds: true, maxCostUsd: true, maxRetries: true, maxContexts: true, forensicClassification: true, createdAt: true, site: { select: { domain: true } }, _count: { select: { evidence: true } } }
    });
  }
}

function normalizeDomain(domain: string) {
  const value = domain.trim().toLowerCase();
  if (!/^[a-z0-9.-]+$/.test(value) || value.includes("..") || !value.includes(".")) throw new BadRequestException("anonymous_login_form_domain_invalid");
  return value;
}

function approvedSameHostLoginUrl(value: string | null | undefined, domain: string) {
  if (!value) return null;
  try { const url = new URL(value); return ["http:", "https:"].includes(url.protocol) && url.hostname.toLowerCase() === domain ? url.toString() : null; } catch { return null; }
}

function isSanitizedForm(value: unknown): value is AnonymousLoginFormEvidenceInput {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  return !containsRedactedKey(value);
}

function containsRedactedKey(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(containsRedactedKey);
  if (!value || typeof value !== "object") return false;
  return Object.entries(value as Record<string, unknown>).some(([key, nested]) => REDACTED_KEYS.test(key) || containsRedactedKey(nested));
}

function anonymousGuardrails() {
  return {
    allowedMethods: ["GET", "HEAD"], blockedMethods: ["POST", "PUT", "PATCH", "DELETE"], sameHostOnly: true,
    oneFreshAnonymousContext: true, initialCookies: 0, noStorageState: true, noFill: true, noClick: true, noSubmit: true,
    noCredentials: true, noAccountReference: true, noMailbox: true, noProxy: true, noCaptchaProvider: true, noAi: true,
    noQueue: true, noExternalNavigation: true, screenshotAndTraceRequired: true, domContentLoadedOnly: true, boundedHydration: true
  };
}

function zeroSideEffects() { return { browser: 0, http: 0, loginAttempts: 0, openai: 0, sandbox: 0, execution: 0, queueJobs: 0 }; }
