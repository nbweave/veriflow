import { Injectable } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { createHash } from "node:crypto";
import { PrismaService } from "../prisma/prisma.service";
import { stableSerialize } from "./platform-domain";
import { LOGIN_FORM_EXTRACTOR_VERSION, LOGIN_FORM_NETWORK_POLICY_VERSION, loginFormNetworkPolicyHash } from "./platform-login-form-network-policy";

const MAX_SITES = 10;
const MAX_SITE_USD = 0.003;

/** DB-only selection and immutable planning. This service intentionally has no
 * browser/AI/queue dependency and exposes no start operation. */
@Injectable()
export class PlatformDiscoveryFactoryPilotService {
  constructor(private readonly prisma: PrismaService, private readonly config: ConfigService) {}

  async preview(limit = MAX_SITES) {
    const sites = await this.prisma.site.findMany({
      where: { status: "candidate", automationAllowed: true, requiresCaptcha: false, OR: [{ disabledUntil: null }, { disabledUntil: { lt: new Date() } }] },
      select: {
        id: true, domain: true, automationAllowed: true, requiresCaptcha: true, disabledUntil: true,
        adapterFactoryCandidate: { select: { policyStatus: true, networkHealth: true, readinessScore: true } },
        browserObservations: { orderBy: { observedAt: "desc" }, take: 3, select: { sourceUrl: true, observedEntrypoints: true, forms: true, blockedReason: true, policyStatus: true } },
        anonymousEnrichments: { orderBy: { observedAt: "desc" }, take: 3, select: { sourceUrl: true, observedEntrypoints: true, forms: true, blockedReason: true, policyUncertain: true } },
        anonymousLoginFormObservationPlans: { select: { runs: { select: { status: true, failureCategory: true } } } }
      }
    });
    const bindings = await this.prisma.adapterPlatformBinding.findMany({
      where: { domain: { in: sites.map((site) => site.domain) }, adapter: { type: "exact", status: { in: ["canary", "production"] } }, adapterVersionId: { not: null } },
      orderBy: { confidence: "desc" }, select: { domain: true, confidence: true, adapterVersion: { select: { id: true, contract: true } } }
    });
    const bindingByDomain = new Map<string, (typeof bindings)[number]>();
    for (const binding of bindings) if (!bindingByDomain.has(binding.domain)) bindingByDomain.set(binding.domain, binding);
    const excluded: Array<{ domain: string; reason: string; provenance: string }> = [];
    const candidates = [] as Array<Record<string, unknown>>;
    for (const site of sites) {
      const binding = bindingByDomain.get(site.domain);
      const contractLoginUrl = loginUrlFor(binding?.adapterVersion?.contract, site.domain);
      const observedLogin = observedLoginUrl(site.domain, [
        ...site.browserObservations.map((row) => ({ ...row, provenance: "browser_observation" })),
        ...site.anonymousEnrichments.map((row) => ({ ...row, provenance: "anonymous_enrichment" }))
      ]);
      const loginUrl = contractLoginUrl ?? observedLogin?.url ?? null;
      const priorObservedSecurityFailure = [...site.browserObservations, ...site.anonymousEnrichments].some((observation) => String(observation.blockedReason ?? "").includes("external") || String(observation.blockedReason ?? "").includes("mutation"));
      const priorLoginFormSecurityRun = site.anonymousLoginFormObservationPlans.flatMap((plan) => plan.runs).find((run) => ["BLOCKED_SECURITY", "BLOCKED_EXTERNAL_NAVIGATION", "BLOCKED_MUTATION"].includes(run.status) || /blocked_security|external|mutation/i.test(String(run.failureCategory ?? "")));
      const policyAllowed = site.automationAllowed && site.adapterFactoryCandidate?.policyStatus !== "blocked";
      if (!policyAllowed) { excluded.push({ domain: site.domain, reason: "policy_not_allowed", provenance: site.adapterFactoryCandidate?.policyStatus ?? "site.automationAllowed" }); continue; }
      if (!loginUrl) { excluded.push({ domain: site.domain, reason: "same_host_login_url_not_observed", provenance: binding ? "exact_contract_missing_login" : "no_observed_login_entrypoint" }); continue; }
      if (priorObservedSecurityFailure || (priorLoginFormSecurityRun && !observedLogin)) { excluded.push({ domain: site.domain, reason: "previous_security_failure", provenance: priorLoginFormSecurityRun ? `anonymous_login_form_run:${priorLoginFormSecurityRun.status}` : "historical_observation" }); continue; }
      const browserForms = site.browserObservations.reduce((total, observation) => total + arraySize(observation.forms), 0);
      const httpForms = site.anonymousEnrichments.reduce((total, observation) => total + arraySize(observation.forms), 0);
      const renderer = browserForms || httpForms ? "likely_server_rendered" : "unknown_static";
      const score = 100 + Math.min(25, browserForms * 4 + httpForms * 2) + Math.round((binding?.confidence ?? 0) * 10) + (site.adapterFactoryCandidate?.readinessScore ?? 0);
      candidates.push({ siteId: site.id, domain: site.domain, loginUrl, loginUrlProvenance: contractLoginUrl ? "exact_reviewed_contract" : observedLogin?.provenance, loginUrlSourceUrl: observedLogin?.sourceUrl ?? null, policyStatus: site.adapterFactoryCandidate?.policyStatus ?? "policyAllowed", captchaObservations: [], exactAdapterBonus: Boolean(binding), expectedRendererType: renderer, priorHttpBrowserResult: { browserForms, httpForms }, expectedCoverageGain: { LOGIN_FORM: browserForms || httpForms ? 70 : 40, LOGIN_MUTATION: 0 }, expectedCostUsd: MAX_SITE_USD, score, selectionReason: ["policyAllowed", "same_host_login_url", ...(binding ? ["exact_adapter_bonus"] : []), renderer, "cost_within_0.003"], blockers: [] });
    }
    const selected = candidates.sort((left, right) => Number(right.score) - Number(left.score) || String(left.domain).localeCompare(String(right.domain))).slice(0, Math.min(Math.max(limit, 1), MAX_SITES));
    return { discoveryType: "LOGIN_FORM", status: "DB_ONLY_PILOT_PREVIEW", networkPolicyVersion: LOGIN_FORM_NETWORK_POLICY_VERSION, networkPolicyHash: loginFormNetworkPolicyHash(), extractorVersion: LOGIN_FORM_EXTRACTOR_VERSION, selected, excluded: excluded.slice(0, 100), eligibleCount: candidates.length, sideEffects: { browser: 0, http: 0, openai: 0, sandbox: 0, approvals: 0, costEvents: 0, queueJobs: 0 } };
  }

  async preparePilot() {
    const preview = await this.preview(MAX_SITES);
    if (preview.selected.length < 3) return { status: "LOGIN_FORM_PILOT_BATCH_NOT_PREPARED", reason: "minimum_three_safe_candidates_not_met", preview, batch: null };
    const releaseSha = this.config.get<string>("VERIFLOW_BUILD_SHA")?.trim();
    if (!releaseSha) throw new Error("discovery_factory_release_sha_missing");
    const limits = { maxWallTimeSeconds: 30, maxCostUsd: MAX_SITE_USD, maxContexts: 1, allowedMethods: ["GET", "HEAD"], sameHostOnly: true, noCredentials: true, noAccounts: true };
    const payload = { discoveryType: "LOGIN_FORM" as const, candidateIds: preview.selected.map((item) => item.siteId), candidateUrls: preview.selected.map((item) => ({ siteId: item.siteId, url: item.loginUrl })), releaseSha, networkPolicyVersion: LOGIN_FORM_NETWORK_POLICY_VERSION, networkPolicyHash: loginFormNetworkPolicyHash(), extractorVersion: LOGIN_FORM_EXTRACTOR_VERSION, perSiteLimits: limits, totalBudgetUsd: Number((preview.selected.length * MAX_SITE_USD).toFixed(6)), concurrency: 1, retries: 0 };
    const batchHash = createHash("sha256").update(stableSerialize(payload)).digest("hex");
    const existing = await this.prisma.discoveryFactoryBatch.findUnique({ where: { batchHash } });
    const batch = existing ?? await this.prisma.discoveryFactoryBatch.create({ data: { ...payload, candidateIds: payload.candidateIds as never, candidateUrls: payload.candidateUrls as never, perSiteLimits: payload.perSiteLimits as never, batchHash } });
    return { status: "LOGIN_FORM_PILOT_BATCH_APPROVAL_REQUIRED", preview, batch, sideEffects: { browser: 0, http: 0, openai: 0, sandbox: 0, approvals: 0, costEvents: 0, queueJobs: 0 } };
  }
}

function loginUrlFor(contract: unknown, domain: string) {
  if (!contract || typeof contract !== "object") return null;
  const value = (contract as { loginFlow?: { loginUrl?: unknown }; entrypoints?: { login?: unknown } }).loginFlow?.loginUrl ?? (contract as { entrypoints?: { login?: unknown } }).entrypoints?.login;
  if (typeof value !== "string") return null;
  try { const url = new URL(value); return url.hostname.toLowerCase() === domain && ["http:", "https:"].includes(url.protocol) ? url.toString() : null; } catch { return null; }
}
function observedLoginUrl(domain: string, rows: Array<{ sourceUrl: string; observedEntrypoints: unknown; provenance: string }>) {
  for (const row of rows) {
    const entrypoints = row.observedEntrypoints && typeof row.observedEntrypoints === "object" && !Array.isArray(row.observedEntrypoints) ? row.observedEntrypoints as Record<string, unknown> : {};
    const values = Array.isArray(entrypoints.login) ? entrypoints.login : [entrypoints.login];
    for (const value of values) {
      if (typeof value !== "string") continue;
      try { const url = new URL(value, row.sourceUrl); if (["http:", "https:"].includes(url.protocol) && url.hostname.toLowerCase() === domain) return { url: url.toString(), provenance: row.provenance, sourceUrl: row.sourceUrl }; } catch { /* sanitized malformed entrypoint is excluded */ }
    }
  }
  return null;
}
function arraySize(value: unknown) { return Array.isArray(value) ? value.length : 0; }
