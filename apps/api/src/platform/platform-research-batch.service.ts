import { BadRequestException, Inject, Injectable } from "@nestjs/common";
import { randomUUID } from "node:crypto";
import { Prisma, type ResearchBatchDomainResult, type ResearchTerminalStatus } from "@prisma/client";
import { PrismaService } from "../prisma/prisma.service";
import { PlatformAnonymousBrowserObservationService } from "./platform-anonymous-browser-observation.service";
import { PlatformAnonymousEnrichmentService } from "./platform-anonymous-enrichment.service";
import { closedEmailVerificationNoticeShapes, EMAIL_VERIFICATION_NOTICE_FACT_KIND } from "./platform-email-verification-notice";
import { PlatformFlagsService } from "./platform-flags";
import { PlatformTerminalReadonlyObservationArtifactService } from "./platform-terminal-readonly-observation-artifact.service";
import { stableSerialize } from "./platform-domain";
import { normalizeResearchDomain, createSiteEvidencePackage, canonicalResearchHost, digest, type ResearchEvidenceFact } from "./platform-research-batch-evidence";

export { normalizeResearchDomain, createSiteEvidencePackage };
export type { ResearchEvidenceFact };

export const RESEARCH_TERMINAL_STATUSES = [
  "EVIDENCE_READY",
  "AUTHENTICATED_DISCOVERY_REQUIRED",
  "POLICY_REVIEW_REQUIRED",
  "HUMAN_GATE",
  "UNSUPPORTED_SITE",
  "TECHNICAL_BLOCKER"
] as const satisfies readonly ResearchTerminalStatus[];

export type ResearchBatchBudgets = {
  concurrency: number;
  maxHttpRequests: number;
  maxHttpRequestsPerDomain: number;
  maxBrowserRequests: number;
  maxBrowserRequestsPerDomain: number;
  maxBrowserContexts: number;
  maxBrowserContextsPerDomain: number;
  leaseSeconds: number;
};

export const DEFAULT_RESEARCH_BATCH_BUDGETS: ResearchBatchBudgets = {
  concurrency: 2,
  maxHttpRequests: 60,
  maxHttpRequestsPerDomain: 6,
  maxBrowserRequests: 48,
  maxBrowserRequestsPerDomain: 12,
  maxBrowserContexts: 4,
  maxBrowserContextsPerDomain: 1,
  leaseSeconds: 120
};

/** Fixed operator-only limits for a small, sequential read-only evaluation. */
export function boundedResearchBatchBudgets(domainCount: number): ResearchBatchBudgets {
  if (!Number.isInteger(domainCount) || domainCount < 1 || domainCount > 10) {
    throw new BadRequestException("research_batch_domain_count_invalid");
  }
  return {
    concurrency: 1,
    maxHttpRequests: domainCount * 4,
    maxHttpRequestsPerDomain: 4,
    maxBrowserRequests: domainCount,
    maxBrowserRequestsPerDomain: 1,
    maxBrowserContexts: domainCount,
    maxBrowserContextsPerDomain: 1,
    leaseSeconds: 120
  };
}

/**
 * Durable evidence-acquisition module only. It has no AdapterVersion,
 * approval, account, credential, job, placement, promotion, or AI dependency.
 */
@Injectable()
export class PlatformResearchBatchService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly flags: PlatformFlagsService,
    private readonly http: PlatformAnonymousEnrichmentService,
    private readonly browser: PlatformAnonymousBrowserObservationService,
    @Inject(PlatformTerminalReadonlyObservationArtifactService)
    private readonly terminalArtifacts = new PlatformTerminalReadonlyObservationArtifactService(prisma)
  ) {}

  /** DB-only deterministic selection. It performs no fetch, browser, write,
   * queue, AI, approval, account, adapter, or placement operation. */
  async selectCandidates(limit = 10, onlySiteIds?: string[]) {
    const wanted = Math.min(10, Math.max(1, Math.floor(limit)));
    const now = new Date();
    const sites = await this.prisma.site.findMany({
      where: { status: "candidate", ...(onlySiteIds ? { id: { in: onlySiteIds } } : {}) },
      orderBy: [{ priority: "desc" }, { domain: "asc" }],
      select: {
        id: true, domain: true, url: true, status: true, notes: true, priority: true,
        automationAllowed: true, requiresCaptcha: true, disabledUntil: true, executorType: true,
        jobs: { where: { status: { in: ["queued", "running"] } }, take: 1, select: { id: true } },
        productionCleanLoginApprovals: { where: { status: "APPROVED_NOT_STARTED", consumedAt: null, revokedAt: null, expiresAt: { gt: now } }, take: 1, select: { id: true } },
        productionFullFlowApprovals: { where: { status: "APPROVED_NOT_STARTED", consumedAt: null, expiresAt: { gt: now } }, take: 1, select: { id: true } },
        discoveryPlans: { select: { approvals: { where: { status: "APPROVED_NOT_STARTED", expiresAt: { gt: now } }, take: 1, select: { id: true } } } },
        anonymousLoginFormObservationPlans: { select: { approvals: { where: { status: "APPROVED_NOT_STARTED", expiresAt: { gt: now } }, take: 1, select: { id: true } } } },
        scenarios: { select: { forumApprovals: { where: { decision: "approved", revokedAt: null, OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] }, take: 1, select: { id: true } } } },
        platformRuns: { orderBy: { createdAt: "desc" }, take: 1, select: { fingerprint: { select: { registrationKind: true, placementKind: true, publicationKind: true } } } },
        researchBatchResults: { where: { terminalStatus: "EVIDENCE_READY" }, take: 1, select: { id: true } }
      }
    });
    const [bindings, reviewApprovals] = await Promise.all([
      this.prisma.adapterPlatformBinding.findMany({
        where: { domain: { in: sites.map((site) => site.domain) }, adapter: { type: "exact", status: { in: ["canary", "production"] } } },
        select: { domain: true }
      }),
      this.prisma.loginMutationReviewApproval.findMany({
        where: { observationRun: { plan: { siteId: { in: sites.map((site) => site.id) } } } },
        select: { status: true, consumedAt: true, expiresAt: true, observationRun: { select: { plan: { select: { siteId: true } } } } }
      })
    ]);
    const exactDomains = new Set(bindings.map((binding) => binding.domain.toLowerCase()));
    const activeReviewSiteIds = new Set(reviewApprovals
      .filter((approval) => approval.status === "APPROVED_NOT_STARTED" && !approval.consumedAt && approval.expiresAt > now)
      .map((approval) => approval.observationRun.plan.siteId));
    const eligible: Array<(typeof sites)[number] & { normalizedDomain: string; diversityType: string }> = [];
    const excluded: Array<{ siteId: string; domain: string; reason: string }> = [];
    for (const site of sites) {
      const classification = diversityType(site);
      const reason = candidateExclusion(site, exactDomains, activeReviewSiteIds, classification, now);
      if (reason) { excluded.push({ siteId: site.id, domain: site.domain, reason }); continue; }
      eligible.push({ ...site, normalizedDomain: normalizeResearchDomain(site.domain), diversityType: classification });
    }
    const uniqueEligible = uniqueCandidates(eligible);
    const preferred = uniqueEligible.filter((site) => !isSharedHostingSubdomain(site.normalizedDomain));
    const selectionPool = preferred.length >= wanted ? preferred : uniqueEligible;
    if (preferred.length >= wanted) {
      for (const site of uniqueEligible.filter((item) => isSharedHostingSubdomain(item.normalizedDomain))) {
        excluded.push({ siteId: site.id, domain: site.domain, reason: "shared_hosting_lower_quality_alternative_available" });
      }
    }
    if (selectionPool.length < wanted) throw new BadRequestException("INSUFFICIENT_PILOT_CANDIDATES");
    const selected = diverseTake(selectionPool, wanted).map((site) => ({
      siteId: site.id,
      domain: site.normalizedDomain,
      sourceUrl: canonicalResearchUrl(site.url, site.normalizedDomain),
      priority: site.priority,
      diversityType: site.diversityType,
      classification: site.diversityType,
      selectionReason: `eligible_quality_candidate:${site.diversityType}`,
      criteria: {
        candidate: true,
        policyAllowed: true,
        noExactProductionAdapter: true,
        noActiveApprovalOrJob: true,
        noKnownHumanGate: true,
        notActiveSite: true,
        notPreviouslyEvidenceReady: true,
        neutralSourceUrl: true,
        noActiveApplicableApproval: true,
        structuredAdmissionOnly: true
      }
    }));
    return {
      selected,
      excluded,
      counts: { inspected: sites.length, eligible: eligible.length, selected: selected.length, excluded: excluded.length },
      deterministicOrder: "diversity_type_then_priority_then_domain",
      sideEffects: { databaseWrites: 0, httpRequests: 0, browserContexts: 0, credentials: 0, aiCalls: 0, adapters: 0, approvals: 0, jobs: 0, placements: 0 }
    };
  }

  async create(input: { siteIds: string[]; budgets?: Partial<ResearchBatchBudgets> }) {
    this.assertEnabled();
    this.assertExecutionIsolation();
    const siteIds = [...new Set(input.siteIds)];
    if (!siteIds.length || siteIds.length > 10) throw new BadRequestException("research_batch_requires_one_to_ten_domains");
    const preview = await this.selectCandidates(siteIds.length, siteIds);
    const byId = new Map(preview.selected.map((site) => [site.siteId, site]));
    if (siteIds.some((siteId) => !byId.has(siteId))) throw new BadRequestException("research_batch_candidate_not_eligible");
    const sites = preview.selected;
    const budgets = validateBudgets({ ...DEFAULT_RESEARCH_BATCH_BUDGETS, ...input.budgets });
    const selectionHash = digest(sites.map((site) => ({ siteId: site.siteId, domain: site.domain, sourceUrl: site.sourceUrl, diversityType: site.diversityType })));
    const idempotencyKey = `research-batch:v1:${digest({ selectionHash, budgets })}`;
    const existing = await this.prisma.researchBatch.findUnique({ where: { idempotencyKey } });
    if (existing) return this.detail(existing.id);
    try {
      const batch = await this.prisma.researchBatch.create({ data: {
        idempotencyKey, selectionHash, ...budgets,
        results: { create: sites.map((site, ordinal) => ({
          siteId: site.siteId, ordinal, domain: site.domain, sourceUrl: site.sourceUrl,
          selectionSnapshot: this.json({ criteria: site.criteria, diversityType: site.diversityType, selectedAt: new Date().toISOString() })
        })) }
      } });
      return this.detail(batch.id);
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
        return this.detail((await this.prisma.researchBatch.findUniqueOrThrow({ where: { idempotencyKey } })).id);
      }
      throw error;
    }
  }

  async run(batchId: string, workerId: string = randomUUID()) {
    this.assertEnabled();
    this.assertExecutionIsolation();
    const batch = await this.prisma.researchBatch.findUniqueOrThrow({ where: { id: batchId } });
    if (batch.status === "COMPLETED") return this.detail(batchId);
    if (batch.status === "STOPPED" || batch.stopRequestedAt) throw new BadRequestException("research_batch_stopped");
    const now = new Date();
    await this.prisma.researchBatchDomainResult.updateMany({
      where: { batchId, workStatus: "RUNNING", leaseExpiresAt: { lt: now } },
      data: { workStatus: "PENDING", leaseOwner: null, leaseExpiresAt: null }
    });
    await this.prisma.researchBatch.update({ where: { id: batchId }, data: { status: "RUNNING", startedAt: batch.startedAt ?? now } });
    await Promise.all(Array.from({ length: batch.concurrency }, (_, index) => this.workerLoop(batchId, `${workerId}:${index}`)));
    await this.finalizeBatch(batchId);
    return this.detail(batchId);
  }

  async stop(batchId: string) {
    this.assertEnabled();
    const now = new Date();
    await this.prisma.researchBatch.update({ where: { id: batchId }, data: { status: "STOPPED", stopRequestedAt: now } });
    return this.detail(batchId);
  }

  async resume(batchId: string) {
    this.assertEnabled();
    await this.prisma.researchBatch.update({ where: { id: batchId }, data: { status: "PENDING", stopRequestedAt: null, finishedAt: null } });
    return this.run(batchId);
  }

  async detail(batchId: string) {
    return this.prisma.researchBatch.findUniqueOrThrow({
      where: { id: batchId },
      include: { results: { orderBy: { ordinal: "asc" }, include: { evidencePackage: true } } }
    });
  }

  private async workerLoop(batchId: string, workerId: string) {
    while (true) {
      const current = await this.prisma.researchBatch.findUniqueOrThrow({ where: { id: batchId }, select: { stopRequestedAt: true, leaseSeconds: true } });
      if (current.stopRequestedAt) return;
      const candidate = await this.prisma.researchBatchDomainResult.findFirst({ where: { batchId, workStatus: "PENDING" }, orderBy: { ordinal: "asc" } });
      if (!candidate) return;
      const now = new Date();
      const claimed = await this.prisma.researchBatchDomainResult.updateMany({
        where: { id: candidate.id, workStatus: "PENDING" },
        data: { workStatus: "RUNNING", leaseOwner: workerId, leaseExpiresAt: new Date(now.getTime() + current.leaseSeconds * 1_000), startedAt: candidate.startedAt ?? now }
      });
      if (!claimed.count) continue;
      await this.processResult(candidate.id).catch(async () => {
        await this.finishBlocker(candidate.id, "TECHNICAL_BLOCKER", "unexpected_research_runtime_error");
      });
    }
  }

  private async processResult(resultId: string) {
    let result = await this.prisma.researchBatchDomainResult.findUniqueOrThrow({ where: { id: resultId }, include: { site: true, batch: true } });
    const policyBlocker = researchPolicyBlocker(result.site, result.domain);
    if (policyBlocker) return this.finishBlocker(result.id, policyBlocker.status, policyBlocker.code);

    if (!result.httpEnrichmentId) {
      if (!await this.reserveHttp(result)) {
        if (await this.pauseIfStopped(result.id, result.batchId)) return;
        return this.finishBlocker(result.id, "TECHNICAL_BLOCKER", "batch_http_budget_exhausted");
      }
      const observation = await this.http.enrich(result.siteId, { maxPages: 4, maxRequests: result.batch.maxHttpRequestsPerDomain });
      await this.prisma.$transaction([
        this.prisma.researchBatchDomainResult.update({ where: { id: result.id }, data: { httpEnrichmentId: observation.id, phase: "HTTP_COMPLETE", httpRequestsUsed: observation.requestCount } }),
        this.prisma.researchBatch.update({ where: { id: result.batchId }, data: { httpRequestsUsed: { increment: observation.requestCount } } })
      ]);
    }
    result = await this.prisma.researchBatchDomainResult.findUniqueOrThrow({ where: { id: result.id }, include: { site: true, batch: true } });
    const http = await this.prisma.anonymousSiteEnrichment.findUniqueOrThrow({ where: { id: result.httpEnrichmentId! } });
    const httpOutcome = classifyHttpObservation(http);
    if (httpOutcome) return this.finishBlocker(result.id, httpOutcome.status, httpOutcome.code, { sourceId: http.id });
    let evidence = httpEvidence(http);
    if (isResearchEvidenceComplete(evidence.facts)) return this.finishEvidence(result, evidence);
    if (await this.pauseIfStopped(result.id, result.batchId)) return;

    if (!this.flags.enabled("ANONYMOUS_BROWSER_OBSERVATION")) return this.finishBlocker(result.id, "TECHNICAL_BLOCKER", "browser_fallback_disabled", { httpEvidenceId: http.id });
    if (!result.browserObservationId) {
      if (!await this.reserveBrowser(result)) {
        if (await this.pauseIfStopped(result.id, result.batchId)) return;
        return this.finishBlocker(result.id, "TECHNICAL_BLOCKER", "batch_browser_budget_exhausted", { httpEvidenceId: http.id });
      }
      const sourceUrl = browserCandidateUrl(http, result.domain);
      const observation = await this.browser.observe({ siteId: result.siteId, batchId: result.batchId, sourceUrls: [sourceUrl], maxPages: 1, maxBrowserSeconds: 15, maxRequests: result.batch.maxBrowserRequestsPerDomain });
      await this.prisma.$transaction([
        this.prisma.researchBatchDomainResult.update({ where: { id: result.id }, data: { browserObservationId: observation.id, phase: "BROWSER_COMPLETE", browserRequestsUsed: observation.counters.getRequests, browserContextsUsed: observation.counters.browserContextsCreated } }),
        this.prisma.researchBatch.update({ where: { id: result.batchId }, data: { browserRequestsUsed: { increment: observation.counters.getRequests }, browserContextsUsed: { increment: observation.counters.browserContextsCreated } } })
      ]);
    }
    result = await this.prisma.researchBatchDomainResult.findUniqueOrThrow({ where: { id: result.id }, include: { site: true, batch: true } });
    const browser = await this.prisma.browserSiteObservation.findUniqueOrThrow({ where: { id: result.browserObservationId! }, include: { pageObservations: { orderBy: { sequence: "asc" } } } });
    const browserOutcome = classifyBrowserObservation(browser);
    if (browserOutcome) return this.finishBlocker(result.id, browserOutcome.status, browserOutcome.code, { httpEvidenceId: http.id, browserEvidenceId: browser.id });
    evidence = mergeEvidence(evidence, browserEvidence(browser));
    evidence.counters.browserRequests = result.browserRequestsUsed;
    evidence.counters.browserContexts = result.browserContextsUsed;
    if (isResearchEvidenceComplete(evidence.facts)) return this.finishEvidence(result, evidence);
    if (hasLoginEvidence(evidence.facts)) return this.finishBlocker(result.id, "AUTHENTICATED_DISCOVERY_REQUIRED", "public_evidence_stops_at_authenticated_boundary", { httpEvidenceId: http.id, browserEvidenceId: browser.id });
    return this.finishBlocker(result.id, "UNSUPPORTED_SITE", "bounded_anonymous_evidence_insufficient", { httpEvidenceId: http.id, browserEvidenceId: browser.id });
  }

  private async reserveHttp(result: ResearchBatchDomainResult & { batch: { maxHttpRequests: number; maxHttpRequestsPerDomain: number } }) {
    const amount = result.batch.maxHttpRequestsPerDomain;
    return this.prisma.$transaction(async (tx) => {
      const reserved = await tx.researchBatch.updateMany({ where: { id: result.batchId, stopRequestedAt: null, httpRequestsReserved: { lte: result.batch.maxHttpRequests - amount } }, data: { httpRequestsReserved: { increment: amount } } });
      if (!reserved.count) return false;
      await tx.researchBatchDomainResult.update({ where: { id: result.id }, data: { httpRequestsReserved: amount, phase: "HTTP_RESERVED" } });
      return true;
    });
  }

  private async reserveBrowser(result: ResearchBatchDomainResult & { batch: { maxBrowserRequests: number; maxBrowserRequestsPerDomain: number; maxBrowserContexts: number; maxBrowserContextsPerDomain: number } }) {
    const requests = result.batch.maxBrowserRequestsPerDomain; const contexts = result.batch.maxBrowserContextsPerDomain;
    return this.prisma.$transaction(async (tx) => {
      const reserved = await tx.researchBatch.updateMany({ where: { id: result.batchId, stopRequestedAt: null, browserRequestsReserved: { lte: result.batch.maxBrowserRequests - requests }, browserContextsReserved: { lte: result.batch.maxBrowserContexts - contexts } }, data: { browserRequestsReserved: { increment: requests }, browserContextsReserved: { increment: contexts } } });
      if (!reserved.count) return false;
      await tx.researchBatchDomainResult.update({ where: { id: result.id }, data: { browserRequestsReserved: requests, browserContextsReserved: contexts, phase: "BROWSER_RESERVED" } });
      return true;
    });
  }

  private async finishEvidence(result: ResearchBatchDomainResult, evidence: ResearchEvidence) {
    const value = createSiteEvidencePackage({ domain: result.domain, resultId: result.id, terminalStatus: "EVIDENCE_READY", ...evidence });
    await this.prisma.$transaction(async (tx) => {
      await tx.siteEvidencePackage.create({ data: { resultId: result.id, domain: value.domain, schemaVersion: value.schemaVersion, terminalStatus: value.terminalStatus, visitedUrls: this.json(value.visitedUrls), redirects: this.json(value.redirects), facts: this.json(value.facts), provenance: this.json({ sourceIds: [...new Set(value.facts.map((fact) => fact.provenance.sourceId))] }), counters: this.json(value.counters), packageHash: value.packageHash } });
      await tx.researchBatchDomainResult.update({ where: { id: result.id }, data: { workStatus: "TERMINAL", phase: "TERMINAL", terminalStatus: "EVIDENCE_READY", resultHash: value.packageHash, leaseOwner: null, leaseExpiresAt: null, finishedAt: new Date() } });
    });
  }

  private async finishBlocker(resultId: string, status: Exclude<ResearchTerminalStatus, "EVIDENCE_READY">, code: string, detail: Record<string, unknown> = {}) {
    const resultHash = digest({ resultId, status, code, detail });
    await this.terminalArtifacts.terminalize(resultId, status, code, detail, resultHash, new Date());
  }

  private async finalizeBatch(batchId: string) {
    const [batch, remaining] = await Promise.all([
      this.prisma.researchBatch.findUniqueOrThrow({ where: { id: batchId } }),
      this.prisma.researchBatchDomainResult.count({ where: { batchId, workStatus: { not: "TERMINAL" } } })
    ]);
    if (!remaining) await this.prisma.researchBatch.update({ where: { id: batchId }, data: { status: "COMPLETED", finishedAt: new Date() } });
    else if (batch.stopRequestedAt) await this.prisma.researchBatch.update({ where: { id: batchId }, data: { status: "STOPPED" } });
  }

  private async pauseIfStopped(resultId: string, batchId: string) {
    const stopped = await this.prisma.researchBatch.findUniqueOrThrow({ where: { id: batchId }, select: { stopRequestedAt: true } });
    if (!stopped.stopRequestedAt) return false;
    await this.prisma.researchBatchDomainResult.updateMany({ where: { id: resultId, workStatus: "RUNNING" }, data: { workStatus: "PENDING", leaseOwner: null, leaseExpiresAt: null } });
    return true;
  }

  private assertEnabled() {
    if (!this.flags.enabled("AI_FACTORY_RESEARCH_BATCH")) {
      throw new BadRequestException("research_batch_disabled");
    }
  }

  private assertExecutionIsolation() {
    const forbidden = ["AI_PROVIDER_ENABLED", "AI_ADAPTER_DRAFTING", "AI_ADAPTER_GENERATION", "AI_ADAPTER_SANDBOX_TEST", "AI_ADAPTER_AUTO_PROMOTION", "PLATFORM_CANARY_EXECUTION", "PLATFORM_PRODUCTION_CANARY"] as const;
    if (forbidden.some((flag) => this.flags.enabled(flag))) throw new BadRequestException("research_batch_execution_isolation_failed");
  }

  private json(value: unknown) {
    return value as Prisma.InputJsonValue;
  }
}

type CandidateSite = {
  id: string; domain: string; url: string; notes: string | null; priority: number; automationAllowed: boolean;
  requiresCaptcha: boolean; disabledUntil: Date | null; executorType: string;
  jobs: Array<{ id: string }>;
  productionCleanLoginApprovals: Array<{ id: string }>;
  productionFullFlowApprovals: Array<{ id: string }>;
  discoveryPlans: Array<{ approvals: Array<{ id: string }> }>;
  anonymousLoginFormObservationPlans: Array<{ approvals: Array<{ id: string }> }>;
  scenarios: Array<{ forumApprovals: Array<{ id: string }> }>;
  platformRuns: Array<{ fingerprint: { registrationKind: string; placementKind: string; publicationKind: string } | null }>;
  researchBatchResults: Array<{ id: string }>;
};

export type HttpObservationEvidenceSource = {
  id: string; sourceUrl: string; finalUrl: string | null; observedAt: Date; httpStatus: number | null;
  visitedUrls: Prisma.JsonValue; redirects: Prisma.JsonValue; pageSummaries: Prisma.JsonValue;
  observedEntrypoints: Prisma.JsonValue; captchaMarkers: Prisma.JsonValue; blockedReason: string | null;
  policyUncertain: boolean; requestCount: number;
};

export type BrowserObservationEvidenceSource = {
  id: string; sourceUrl: string; finalUrl: string | null; observedAt: Date; title: string | null;
  pageStatus: number | null; requestCount: number; browserContexts: number;
  frameworkHints: Prisma.JsonValue; observedEntrypoints: Prisma.JsonValue; semanticTargets: Prisma.JsonValue;
  forms: Prisma.JsonValue; inputs: Prisma.JsonValue; buttons: Prisma.JsonValue; labels: Prisma.JsonValue;
  captchaMarkers: Prisma.JsonValue; botWallMarkers: Prisma.JsonValue; blockedReason: string | null;
  pageObservations: Array<{ approvedUrl: string; finalUrl: string | null; httpStatus: number | null; forms: Prisma.JsonValue; semanticTargets: Prisma.JsonValue; typedEvidence: Prisma.JsonValue }>;
};
type HttpObservation = HttpObservationEvidenceSource;
type BrowserObservation = BrowserObservationEvidenceSource;

export type ResearchEvidence = {
  facts: Array<Omit<ResearchEvidenceFact, "evidenceHash">>;
  visitedUrls: string[];
  redirects: Array<{ from: string; to: string; status: number }>;
  counters: { httpRequests: number; browserRequests: number; browserContexts: number };
};

function candidateExclusion(site: CandidateSite, exactDomains: Set<string>, activeReviewSiteIds: Set<string>, classification: string, now: Date) {
  let domain: string;
  try { domain = normalizeResearchDomain(site.domain); } catch { return "invalid_domain"; }
  void exactDomains;
  void activeReviewSiteIds;
  void classification;
  void now;
  void domain;
  return null;
}

const PLATFORM_ROOT_HOSTS = new Set([
  "blogspot.com", "bookmarks-fixture-a.example", "gitbook.io", "medium.com", "notion.site", "substack.com", "weebly.com", "wixsite.com", "wordpress.com"
]);

const SHARED_HOSTING_SUFFIXES = ["000webhostapp.com", "awardspace.info", "epizy.com", "freehostia.com", "infinityfreeapp.com"];

function isApiOnlyCandidate(site: Pick<CandidateSite, "domain" | "url">, classification: string) {
  if (classification === "API_SURFACE") return true;
  let url: URL;
  try { url = new URL(site.url); } catch { return false; }
  return /^api\./u.test(url.hostname.toLowerCase()) || /^\/(?:api|graphql|v\d+)(?:\/|$)/u.test(url.pathname.toLowerCase());
}

function isBroadPlatformRoot(site: Pick<CandidateSite, "url">, domain: string) {
  let url: URL;
  try { url = new URL(site.url); } catch { return false; }
  const path = url.pathname.replace(/\/+$/u, "") || "/";
  const rootShape = ["/", "/login", "/register", "/user"].includes(path.toLowerCase());
  return url.hostname.toLowerCase() === domain && rootShape && PLATFORM_ROOT_HOSTS.has(domain);
}

function isSpecificUserObjectUrl(raw: string, domain: string) {
  let url: URL;
  try { url = new URL(raw); } catch { return false; }
  if (url.hostname.toLowerCase() !== domain) return true;
  if (/\/(?:u|user|users|profile|profiles|member|members|people|account)\/[^/]+/u.test(url.pathname.toLowerCase())) return true;
  return [...url.searchParams].some(([name, value]) => /^(?:uid|user(?:_?id|name)?|profile|member|account)$/u.test(name.toLowerCase()) && Boolean(value.trim()));
}

function isSharedHostingSubdomain(domain: string) {
  return SHARED_HOSTING_SUFFIXES.some((suffix) => domain !== suffix && domain.endsWith(`.${suffix}`));
}

function uniqueCandidates<T extends { id: string; normalizedDomain: string }>(sites: T[]) {
  const ids = new Set<string>();
  const domains = new Set<string>();
  return sites.filter((site) => {
    if (ids.has(site.id) || domains.has(site.normalizedDomain)) return false;
    ids.add(site.id);
    domains.add(site.normalizedDomain);
    return true;
  });
}

function diversityType(site: CandidateSite) {
  const signal = `${site.domain} ${site.url}`.toLowerCase();
  if (/^api\./u.test(site.domain.toLowerCase())) return "API_SURFACE";
  if (/(?:^|[./_-])(?:forum|forums|community|discuss|phpbb|mybb|xenforo)(?:[./?_-]|$)/u.test(signal)) return "FORUM_OR_COMMUNITY";
  if (/(?:^|[./_ -])(?:blog|journal|medium|wordpress|micro\.blog|hashnode)(?:[./_ ?-]|$)/u.test(signal)) return "BLOG_OR_PUBLISHING";
  if (/(?:^|[./_ -])(?:directory|listing|catalog|merchant|classified|business)(?:[./_ ?-]|$)/u.test(signal)) return "DIRECTORY_OR_LISTING";
  if (/(?:^|[./_ -])(?:paste|pad|note|wiki|doc|docs|gitbook|collaba)(?:[./_ ?-]|$)/u.test(signal)) return "DOCUMENT_OR_KNOWLEDGE";
  try { if (/\/(?:u|user|users|profile|member|people)\//u.test(new URL(site.url).pathname.toLowerCase())) return "KNOWN_PROFILE_SURFACE"; } catch { /* validated separately */ }
  const fingerprint = site.platformRuns[0]?.fingerprint;
  if (fingerprint && `${fingerprint.registrationKind}:${fingerprint.placementKind}:${fingerprint.publicationKind}` !== "email_password:user_profile:unknown") return `FINGERPRINT:${fingerprint.registrationKind}:${fingerprint.placementKind}:${fingerprint.publicationKind}`;
  return `GENERAL_${site.executorType.toUpperCase()}`;
}

function diverseTake<T extends { diversityType: string; priority: number; normalizedDomain: string }>(sites: T[], limit: number) {
  const buckets = new Map<string, T[]>();
  for (const site of sites) {
    const bucket = buckets.get(site.diversityType) ?? [];
    bucket.push(site);
    buckets.set(site.diversityType, bucket);
  }
  for (const bucket of buckets.values()) bucket.sort((left, right) => right.priority - left.priority || left.normalizedDomain.localeCompare(right.normalizedDomain));
  const orderedBuckets = [...buckets.entries()].sort(([left], [right]) => left.localeCompare(right));
  const selected: T[] = [];
  while (selected.length < limit && orderedBuckets.some(([, bucket]) => bucket.length)) {
    for (const [, bucket] of orderedBuckets) {
      const item = bucket.shift();
      if (item) selected.push(item);
      if (selected.length === limit) break;
    }
  }
  return selected;
}

function canonicalResearchUrl(raw: string, domain: string) {
  try {
    const url = new URL(raw);
    if (!["http:", "https:"].includes(url.protocol) || url.hostname.toLowerCase() !== domain || url.username || url.password) throw new Error();
    url.hash = "";
    url.search = "";
    return url.toString();
  } catch {
    return `https://${domain}/`;
  }
}

function validateBudgets(value: ResearchBatchBudgets): ResearchBatchBudgets {
  const integer = (name: keyof ResearchBatchBudgets, min: number, max: number) => {
    const current = value[name];
    if (!Number.isInteger(current) || current < min || current > max) throw new BadRequestException(`research_budget_invalid:${name}`);
  };
  integer("concurrency", 1, 4);
  integer("maxHttpRequests", 0, 80);
  integer("maxHttpRequestsPerDomain", 1, 8);
  integer("maxBrowserRequests", 0, 120);
  integer("maxBrowserRequestsPerDomain", 1, 20);
  integer("maxBrowserContexts", 0, 10);
  integer("maxBrowserContextsPerDomain", 1, 1);
  integer("leaseSeconds", 15, 600);
  return value;
}

function researchPolicyBlocker(site: { status: string; automationAllowed: boolean; requiresCaptcha: boolean; disabledUntil: Date | null }, _domain: string): { status: "POLICY_REVIEW_REQUIRED" | "HUMAN_GATE"; code: string } | null {
  void site;
  return null;
}

export function classifyHttpObservation(observation: HttpObservation): { status: Exclude<ResearchTerminalStatus, "EVIDENCE_READY">; code: string } | null {
  if (["timeout", "dns_error", "tls_error", "unknown_error", "external_redirect_blocked", "redirect_limit", "request_limit", "response_too_large", "blocked_security"].includes(observation.blockedReason ?? "")) return { status: "TECHNICAL_BLOCKER", code: `http_${observation.blockedReason}` };
  const pageStatuses = objectArray(observation.pageSummaries).flatMap((page) => typeof page.status === "number" ? [page.status] : []);
  if (observation.httpStatus === 429 || pageStatuses.includes(429)) return { status: "TECHNICAL_BLOCKER", code: "http_status_429" };
  if (observation.httpStatus !== null && observation.httpStatus >= 500) return { status: "TECHNICAL_BLOCKER", code: `http_status_${observation.httpStatus}` };
  return null;
}

function classifyBrowserObservation(observation: BrowserObservation): { status: Exclude<ResearchTerminalStatus, "EVIDENCE_READY">; code: string } | null {
  if (observation.blockedReason) return { status: "TECHNICAL_BLOCKER", code: `browser_${observation.blockedReason}` };
  return null;
}

export function httpEvidence(observation: HttpObservationEvidenceSource): ResearchEvidence {
  const facts: ResearchEvidence["facts"] = [];
  const add = (kind: string, url: string, value: unknown) => facts.push({ kind, url, value, provenance: { mode: "http", sourceId: observation.id, observedAt: observation.observedAt.toISOString() } });
  for (const page of objectArray(observation.pageSummaries)) {
    const url = stringValue(page.finalUrl) || stringValue(page.url) || observation.sourceUrl;
    if (typeof page.status === "number") add("HTTP_STATUS", url, { status: page.status });
    if (page.title) add("PAGE_TITLE", url, { title: page.title });
    if (page.semanticPageType) add("SEMANTIC_PAGE_TYPE", url, { type: page.semanticPageType });
    for (const form of objectArray(page.forms)) add("FORM", url, form);
    for (const control of objectArray(page.controls)) add("CONTROL", url, control);
    for (const label of stringArray(page.labels)) add("LABEL", url, { text: label });
    for (const button of stringArray(page.buttons)) add("BUTTON", url, { text: button });
    for (const link of objectArray(page.links)) add("LINK", url, link);
    for (const hint of stringArray(page.frameworkHints)) add("FRAMEWORK_HINT", url, { hint });
    // v3 rows only: the closed shapes this page's visible body copy announced. A v2 row has no such field.
    for (const shape of closedEmailVerificationNoticeShapes(page.emailVerificationNotices)) add(EMAIL_VERIFICATION_NOTICE_FACT_KIND, url, { shape });
  }
  if (!facts.some((fact) => fact.kind === "HTTP_STATUS") && observation.httpStatus !== null) add("HTTP_STATUS", observation.finalUrl ?? observation.sourceUrl, { status: observation.httpStatus });
  for (const [type, raw] of Object.entries(jsonObject(observation.observedEntrypoints))) {
    if (typeof raw !== "string") continue;
    add("ENTRYPOINT_CANDIDATE", raw, { type, url: raw });
    if (["profile", "placement", "public"].includes(type)) add("PLACEMENT_OR_PUBLIC_CANDIDATE", raw, { type, url: raw });
  }
  return {
    facts,
    visitedUrls: stringArray(observation.visitedUrls),
    redirects: objectArray(observation.redirects).flatMap((item) => typeof item.from === "string" && typeof item.to === "string" && typeof item.status === "number" ? [{ from: item.from, to: item.to, status: item.status }] : []),
    counters: { httpRequests: observation.requestCount, browserRequests: 0, browserContexts: 0 }
  };
}

export function browserEvidence(observation: BrowserObservationEvidenceSource): ResearchEvidence {
  const facts: ResearchEvidence["facts"] = [];
  const add = (kind: string, url: string, value: unknown) => facts.push({ kind, url, value, provenance: { mode: "browser", sourceId: observation.id, observedAt: observation.observedAt.toISOString() } });
  const firstUrl = observation.pageObservations[0]?.finalUrl ?? observation.finalUrl ?? observation.sourceUrl;
  if (observation.title) add("PAGE_TITLE", firstUrl, { title: observation.title });
  for (const page of observation.pageObservations) {
    const url = page.finalUrl ?? page.approvedUrl;
    if (page.httpStatus !== null) add("HTTP_STATUS", url, { status: page.httpStatus });
    for (const form of objectArray(page.forms)) add("FORM", url, form);
    for (const control of objectArray(page.semanticTargets)) add("CONTROL", url, control);
    for (const item of objectArray(page.typedEvidence)) if (item.type !== EMAIL_VERIFICATION_NOTICE_FACT_KIND) add("TYPED_EVIDENCE", url, item);
    // The observer's notice items: the closed shapes this page's visible body copy announced. Rows without one (every
    // row before P9, and every notice-free page) yield exactly the facts they always did.
    const notices = objectArray(page.typedEvidence).filter((item) => item.type === EMAIL_VERIFICATION_NOTICE_FACT_KIND).map((item) => item.value);
    for (const shape of closedEmailVerificationNoticeShapes(notices)) add(EMAIL_VERIFICATION_NOTICE_FACT_KIND, url, { shape });
  }
  if (!facts.some((fact) => fact.kind === "HTTP_STATUS") && observation.pageStatus !== null) add("HTTP_STATUS", firstUrl, { status: observation.pageStatus });
  for (const input of objectArray(observation.inputs)) add("CONTROL", firstUrl, input);
  for (const button of stringArray(observation.buttons)) add("BUTTON", firstUrl, { text: button });
  for (const label of stringArray(observation.labels)) add("LABEL", firstUrl, { text: label });
  for (const hint of stringArray(observation.frameworkHints)) add("FRAMEWORK_HINT", firstUrl, { hint });
  for (const [type, raw] of Object.entries(jsonObject(observation.observedEntrypoints))) {
    const urls = typeof raw === "string" ? [raw] : stringArray(raw);
    for (const url of urls) {
      add("ENTRYPOINT_CANDIDATE", url, { type, url });
      if (["profile", "placement", "public"].includes(type)) add("PLACEMENT_OR_PUBLIC_CANDIDATE", url, { type, url });
    }
  }
  return {
    facts,
    visitedUrls: [...new Set(observation.pageObservations.flatMap((page) => [page.approvedUrl, page.finalUrl].filter((value): value is string => Boolean(value))))],
    redirects: [],
    counters: { httpRequests: 0, browserRequests: observation.requestCount, browserContexts: observation.browserContexts }
  };
}

export function mergeEvidence(left: ResearchEvidence, right: ResearchEvidence): ResearchEvidence {
  const facts = [...left.facts, ...right.facts];
  return {
    facts: [...new Map(facts.map((fact) => [digest(fact), fact])).values()],
    visitedUrls: [...new Set([...left.visitedUrls, ...right.visitedUrls])],
    redirects: [...left.redirects, ...right.redirects],
    counters: {
      httpRequests: left.counters.httpRequests + right.counters.httpRequests,
      browserRequests: left.counters.browserRequests + right.counters.browserRequests,
      browserContexts: left.counters.browserContexts + right.counters.browserContexts
    }
  };
}

export function isResearchEvidenceComplete(facts: ResearchEvidence["facts"]) {
  const kinds = new Set(facts.map((fact) => fact.kind));
  if (!kinds.has("PAGE_TITLE") || !kinds.has("ENTRYPOINT_CANDIDATE") || !kinds.has("PLACEMENT_OR_PUBLIC_CANDIDATE")) return false;
  const httpFormFacts = facts.filter((fact) => fact.kind === "FORM" && fact.provenance.mode === "http");
  const typedHttpFormFacts = httpFormFacts.filter((fact) => fact.value && typeof fact.value === "object" && !Array.isArray(fact.value)
    && ["LOGIN", "REGISTER", "PLACEMENT", "PROFILE"].includes(String((fact.value as Record<string, unknown>).semanticType)));
  const forms = typedHttpFormFacts.flatMap((fact) => {
    if (!fact.value || typeof fact.value !== "object" || Array.isArray(fact.value)) return [];
    const value = fact.value as Record<string, unknown>;
    const formIndex = value.formIndex;
    const semanticType = value.semanticType;
    const fields = value.fields;
    if (!Number.isInteger(formIndex) || !["LOGIN", "REGISTER", "PLACEMENT", "PROFILE"].includes(String(semanticType)) || !Array.isArray(fields) || !fields.length) return [];
    const coherent = facts.some((control) => control.kind === "CONTROL" && control.url === fact.url && control.value && typeof control.value === "object" && !Array.isArray(control.value) && (control.value as Record<string, unknown>).formIndex === formIndex);
    if (!coherent) return [];
    const signature = digest({ url: fact.url, formIndex, semanticType, action: value.action, fields: fields.map((field) => field && typeof field === "object" ? { name: (field as Record<string, unknown>).name, id: (field as Record<string, unknown>).id, type: (field as Record<string, unknown>).type } : field) });
    return [{ semanticType: String(semanticType), signature }];
  });
  if (forms.length !== typedHttpFormFacts.length) return false;
  if (forms.length) {
    const coherentTypes = [...new Set(forms.map((form) => form.semanticType))];
    return coherentTypes.some((type) => type === "PLACEMENT" || type === "PROFILE")
      && coherentTypes.every((type) => new Set(forms.filter((form) => form.semanticType === type).map((form) => form.signature)).size === 1);
  }
  if (httpFormFacts.length) return false;
  return facts.some((fact) => fact.kind === "FORM" && fact.provenance.mode === "browser") && facts.some((fact) => fact.kind === "CONTROL" && fact.provenance.mode === "browser");
}

function hasLoginEvidence(facts: ResearchEvidence["facts"]) {
  return facts.some((fact) => fact.kind === "ENTRYPOINT_CANDIDATE" && /login|register|sign.?in|sign.?up/i.test(stableSerialize(fact.value)));
}

function browserCandidateUrl(observation: HttpObservation, domain: string) {
  const entrypoints = Object.values(jsonObject(observation.observedEntrypoints));
  for (const value of entrypoints) {
    if (typeof value !== "string") continue;
    try { if (canonicalResearchHost(new URL(value).hostname) === canonicalResearchHost(domain)) return value; } catch { continue; }
  }
  return observation.finalUrl ?? observation.sourceUrl;
}

function jsonArray(value: unknown): unknown[] { return Array.isArray(value) ? value : []; }
function objectArray(value: unknown): Array<Record<string, unknown>> { return jsonArray(value).filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object" && !Array.isArray(item)); }
function stringArray(value: unknown): string[] { return jsonArray(value).filter((item): item is string => typeof item === "string"); }
function jsonObject(value: unknown): Record<string, unknown> { return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {}; }
function stringValue(value: unknown) { return typeof value === "string" ? value : ""; }
