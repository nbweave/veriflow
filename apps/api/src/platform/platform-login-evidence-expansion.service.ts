import { Injectable } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { createHash } from "node:crypto";
import { PrismaService } from "../prisma/prisma.service";
import { stableSerialize } from "./platform-domain";

const MAX_PREVIEW = 20;
const MAX_HTTP_SITES = 5;

/** Phase 11C is DB-only. The existing HTTP enrichment runner is intentionally
 * not reused because it probes guessed paths; this service can only prepare an
 * immutable plan for a later explicit approval. */
@Injectable()
export class PlatformLoginEvidenceExpansionService {
  constructor(private readonly prisma: PrismaService, private readonly config: ConfigService) {}

  async preview(limit = MAX_PREVIEW) {
    const sites = await this.prisma.site.findMany({
      where: { status: "candidate", automationAllowed: true, OR: [{ disabledUntil: null }, { disabledUntil: { lt: new Date() } }] },
      take: Math.min(Math.max(limit, 1), MAX_PREVIEW), orderBy: { domain: "asc" },
      select: { id: true, domain: true, url: true,
        adapterFactoryCandidate: { select: { policyStatus: true, networkHealth: true } },
        browserObservations: { orderBy: { observedAt: "desc" }, take: 3, select: { sourceUrl: true, observedEntrypoints: true, blockedReason: true } },
        anonymousEnrichments: { orderBy: { observedAt: "desc" }, take: 3, select: { sourceUrl: true, observedEntrypoints: true, blockedReason: true } },
        loginEntrypointEvidence: { orderBy: { observedAt: "desc" }, take: 3, select: { targetUrl: true, kind: true, evidenceHash: true } },
        anonymousLoginFormObservationPlans: { select: { runs: { select: { status: true, failureCategory: true } } } }
      }
    });
    const candidates: Array<Record<string, unknown>> = []; const recovered: Array<Record<string, unknown>> = []; const excluded: Array<Record<string, unknown>> = [];
    for (const site of sites) {
      const blocked = site.adapterFactoryCandidate?.policyStatus === "blocked";
      const networkCooldown = /cooldown|unhealthy|blocked/i.test(String(site.adapterFactoryCandidate?.networkHealth ?? ""));
      const security = [...site.browserObservations, ...site.anonymousEnrichments].some((row) => /external|mutation/i.test(String(row.blockedReason ?? ""))) || site.anonymousLoginFormObservationPlans.flatMap((plan) => plan.runs).some((run) => ["BLOCKED_SECURITY", "BLOCKED_EXTERNAL_NAVIGATION", "BLOCKED_MUTATION"].includes(run.status) || /blocked_security|external|mutation/i.test(String(run.failureCategory ?? "")));
      const login = recoveredLogin(site.domain, [...site.browserObservations.map((row) => ({ ...row, provenance: "browser_observation" })), ...site.anonymousEnrichments.map((row) => ({ ...row, provenance: "anonymous_enrichment" }))]);
      if (blocked) { excluded.push({ domain: site.domain, result: "POLICY_BLOCKED", reason: "structured_policy_status" }); continue; }
      if (networkCooldown) { excluded.push({ domain: site.domain, result: "HUMAN_REQUIRED", reason: "network_cooldown_or_unhealthy" }); continue; }
      if (security) { excluded.push({ domain: site.domain, result: "HUMAN_REQUIRED", reason: "historical_security_failure_without_fresh_evidence" }); continue; }
      if (login || site.loginEntrypointEvidence.length) { recovered.push({ domain: site.domain, result: "OBSERVED_LOGIN_URL_RECOVERED", loginUrl: login?.url ?? site.loginEntrypointEvidence[0]?.targetUrl, provenance: login?.provenance ?? "persisted_login_entrypoint_evidence" }); continue; }
      const homepageUrl = homepage(site.url, site.domain);
      if (!homepageUrl || /^api\./i.test(site.domain)) { excluded.push({ domain: site.domain, result: "LOGIN_URL_NOT_FOUND", reason: "no_safe_http_homepage" }); continue; }
      const policyStatus = site.adapterFactoryCandidate?.policyStatus ?? "unknown";
      candidates.push({ siteId: site.id, domain: site.domain, homepageUrl, currentEvidenceSource: "none", policyStatus, policyReviewRequired: policyStatus !== "allowed", pilotSafe: policyStatus === "allowed", captchaHumanState: "no_verified_hard_gate", httpReadiness: "APPROVAL_REQUIRED_EXISTING_RUNTIME_GUESSES_PATHS", expectedRequestCount: 3, expectedCostUsd: 0.001, probabilityStaticLoginLink: 0.3, exclusionReason: null });
    }
    return { status: "DB_ONLY_LOGIN_EVIDENCE_EXPANSION", minimumPilotCardinality: 3, currentSafeShortlist: ["notepad-fixture-a.example", "pad-fixture-a.example"], safeCandidateCount: 2, recovered, candidates: candidates.slice(0, MAX_HTTP_SITES), excluded, limits: { preview: MAX_PREVIEW, maxDomains: MAX_HTTP_SITES, maxPagesPerSite: 3, maxRequestsTotal: 15, maxCostPerSiteUsd: 0.001, maxCostTotalUsd: 0.005, concurrency: 1, retries: 0 }, sideEffects: { browser: 0, http: 0, ai: 0, credentials: 0, queueJobs: 0, writes: 0 } };
  }

  async prepareHttpPlan() {
    const preview = await this.preview(); const candidates = preview.candidates as Array<{ siteId: string; homepageUrl: string }>;
    const releaseSha = this.config.get<string>("VERIFLOW_BUILD_SHA")?.trim(); if (!releaseSha) throw new Error("login_evidence_expansion_release_sha_missing");
    const payload = { discoveryType: "LOGIN_FORM", candidateIds: candidates.map((item) => item.siteId), candidateUrls: candidates.map((item) => ({ siteId: item.siteId, url: item.homepageUrl })), releaseSha, maxPagesPerSite: 3, maxRequestsTotal: 15, maxCostPerSite: 0.001, maxCostTotal: Number((candidates.length * 0.001).toFixed(3)), concurrency: 1, retries: 0, sameHostOnly: true, methods: ["GET", "HEAD"], runner: "not_implemented", approvalRequired: true };
    if (!candidates.length) return { status: "HTTP_ACQUISITION_NOT_PREPARED", reason: "no_safe_candidates", preview, plan: null };
    const planHash = createHash("sha256").update(stableSerialize(payload)).digest("hex");
    const plan = await this.prisma.httpLoginAcquisitionPlan.findUnique({ where: { planHash } }) ?? await this.prisma.httpLoginAcquisitionPlan.create({ data: {
      candidateIds: payload.candidateIds as never, candidateUrls: payload.candidateUrls as never,
      scope: { discoveryType: payload.discoveryType, sameHostOnly: payload.sameHostOnly, methods: payload.methods, runner: payload.runner, approvalRequired: payload.approvalRequired } as never,
      releaseSha: payload.releaseSha, maxPagesPerSite: payload.maxPagesPerSite, maxRequestsTotal: payload.maxRequestsTotal,
      maxCostPerSite: payload.maxCostPerSite, maxCostTotal: payload.maxCostTotal, concurrency: payload.concurrency, retries: payload.retries, planHash
    } });
    return { status: "HTTP_ACQUISITION_APPROVAL_REQUIRED", preview, plan, executionBlockedReason: "existing_http_runtime_probes_unobserved_standard_paths" };
  }
}

function recoveredLogin(domain: string, rows: Array<{ sourceUrl: string; observedEntrypoints: unknown; provenance: string }>) { for (const row of rows) { const data = row.observedEntrypoints && typeof row.observedEntrypoints === "object" && !Array.isArray(row.observedEntrypoints) ? row.observedEntrypoints as Record<string, unknown> : {}; for (const value of (Array.isArray(data.login) ? data.login : [data.login])) { if (typeof value !== "string") continue; try { const url = new URL(value, row.sourceUrl); if (url.hostname.toLowerCase() === domain && /^https?:$/.test(url.protocol)) return { url: url.toString(), provenance: row.provenance }; } catch { /* invalid evidence is ignored */ } } } return null; }
function homepage(value: string, domain: string) { try { const url = new URL(value); return url.hostname.toLowerCase() === domain && /^https?:$/.test(url.protocol) ? url.toString() : null; } catch { return null; } }
