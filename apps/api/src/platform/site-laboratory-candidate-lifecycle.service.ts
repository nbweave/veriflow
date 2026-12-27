import { activeSitePermissionWhere } from "../sites/cms-permission-gate";
import { Injectable } from "@nestjs/common";
import { assertProjectResearchStage } from "../projects/project-research-budget";
import { AdapterFactoryCandidateStatus, Prisma, VNextAdapterCandidateDraftStatus } from "@prisma/client";
import { PrismaService } from "../prisma/prisma.service";
import { PlatformAcceptedEvidenceManifestService } from "./platform-accepted-evidence-manifest.service";
import { PlatformAdapterFactoryService } from "./platform-adapter-factory.service";
import { PlatformAiAdapterCandidateService, candidateCorrectionReasonCodes } from "./platform-ai-adapter-candidate.service";
import { PlatformEvidenceQualificationService } from "./platform-evidence-qualification.service";
import { AI_ADAPTER_CANDIDATE_PROMPT_VERSION } from "./platform-vnext-adapter-candidate-contract";
import {
  PlatformSiteEvidencePackageService,
} from "./platform-site-evidence-package.service";
import {
  siteLaboratoryCandidatePlan,
  type SiteLaboratoryCandidatePlan,
} from "./site-laboratory-contract";

/** Deep lifecycle seam for the preparation half of Site Laboratory. It owns
 * the durable handoff from sanitized research to a non-routable VNext
 * candidate; it never creates execution authority, AdapterVersion or binding. */
@Injectable()
export class SiteLaboratoryCandidateLifecycleService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly factory: PlatformAdapterFactoryService,
    private readonly packages: PlatformSiteEvidencePackageService,
    private readonly qualifications: PlatformEvidenceQualificationService,
    private readonly manifests: PlatformAcceptedEvidenceManifestService,
    private readonly candidates: PlatformAiAdapterCandidateService,
  ) {}

  async processBatchFromWorker(batchId: string) {
    let batch = await this.load(batchId);
    const plan = siteLaboratoryCandidatePlan(batch.filters, batch.allowedStages);
    if (!plan) return this.factory.processHttpBatchFromWorker(batchId);

    if (!batch.events.some((event) => event.eventType === "http_stage_completed")) {
      await this.factory.processHttpBatchFromWorker(batchId);
      batch = await this.load(batchId);
    }
    if (batch.status === "stopped" || batch.stopRequestedAt) return this.factory.batchDetail(batchId);
    // A re-observation batch (contract reobservation-20261004) is durable, not flag-dependent: it publishes a manifest
    // from its OWN fresh observation and never calls a model, records AI cost, promotes or rewrites the factory status.
    const reobservation = record(batch.filters).reobservation !== undefined;
    let transientFailure: unknown = null;
    for (const site of batch.sites) {
      if ((!batch.projectRunId && site.status !== "enrichment_useful") || !site.enrichmentId || completedSite(batch.events, site.siteId)) continue;
      const stopped = await this.prisma.adapterFactoryBatch.findUnique({ where: { id: batchId }, select: { stopRequestedAt: true } });
      if (stopped?.stopRequestedAt) break;
      try {
        if (reobservation) {
          const published = await this.publishReobservedManifest(batchId, batch.startedAt, batch.approvedById ?? null, site, plan);
          await this.appendEvent(batchId, `factory:reobservation-manifest:${batchId}:${site.siteId}`, "reobservation_manifest_ready", { siteId: site.siteId, domain: site.site.domain, ...published });
          continue;
        }
        const result = await this.prepareSite(batchId, batch.approvedById ?? null, site, plan, batch.projectRunId);
        await this.appendEvent(batchId, `factory:candidate-prepared:${batchId}:${site.siteId}`, "candidate_preparation_site_completed", {
          siteId: site.siteId,
          domain: site.site.domain,
          candidateId: result.id,
          candidateStatus: result.status,
          ...(result.status !== VNextAdapterCandidateDraftStatus.CANARY_ELIGIBLE ? { blocker: `CANDIDATE_NOT_READY:${candidateCorrectionReasonCodes(result).join(":") || result.status}` } : {}),
          attempts: result.attemptOrdinal,
        });
      } catch (error) {
        if (!terminalSiteFailure(error)) {
          transientFailure ??= error;
          continue;
        }
        if (!reobservation) await this.prisma.adapterFactoryCandidate.updateMany({ where: { siteId: site.siteId }, data: { status: AdapterFactoryCandidateStatus.AI_INVALID } });
        await this.appendEvent(batchId, `factory:candidate-failed:${batchId}:${site.siteId}`, "candidate_preparation_site_failed", {
          siteId: site.siteId,
          domain: site.site.domain,
          blocker: safeFailure(error),
        });
      }
    }

    if (transientFailure) throw transientFailure;
    await this.settle(batchId);
    return this.factory.batchDetail(batchId);
  }

  private async prepareSite(batchId: string, approvedById: string | null, site: BatchSite, plan: SiteLaboratoryCandidatePlan, projectRunId?: string | null) {
    if (plan.candidatePipelineVersion !== AI_ADAPTER_CANDIDATE_PROMPT_VERSION || !plan.siteIds.includes(site.siteId)) throw new Error("SITE_LABORATORY_CANDIDATE_PLAN_CHANGED");
    const [observation, priorBrowserObservation] = await Promise.all([
      this.prisma.anonymousSiteEnrichment.findUnique({ where: { id: site.enrichmentId! }, select: { id: true, contentHash: true, blockedReason: true } }),
      this.packages.findEligibleBrowserObservation(site.siteId),
    ]);
    if (!observation) throw new Error("SITE_LABORATORY_OBSERVATION_MISSING");

    let browserObservation = priorBrowserObservation;
    let browserFailure: string | null = null;
    // Research dynamic surfaces before spending the bounded AI attempts.
    // The child batch owns its cost reservation and GET-only scope.
    if (projectRunId && !browserObservation && !/^(?:blocked_security|robots_|operator_or_policy_denied|external_redirect_blocked)/u.test(observation.blockedReason ?? "")) {
      try {
        await assertProjectResearchStage(this.prisma, projectRunId);
        const browserBatch = await this.factory.prepareProjectBrowser(batchId, site.siteId);
        browserObservation = await this.packages.findEligibleBrowserObservation(site.siteId, browserBatch.id);
      } catch (error) {
        if (error instanceof Error && /^(?:PROJECT_RESEARCH_PAUSED_OR_STOPPED|PROJECT_BROWSER_RESEARCH_IN_PROGRESS)/u.test(error.message)) throw error;
        browserFailure = safeFailure(error);
        await this.appendEvent(batchId, `factory:browser-fallback:${batchId}:${site.siteId}`, "browser_research_unavailable", { siteId: site.siteId, blocker: browserFailure });
      }
    }
    if (!browserObservation && site.status !== "enrichment_useful") throw new Error(`SITE_LABORATORY_RESEARCH:${browserFailure ?? observation.blockedReason ?? site.status}`);

    const sourceKind = browserObservation ? "browser" as const : "http" as const;
    const selectedObservation = browserObservation ?? observation;
    const packaged = await (sourceKind === "browser" ? this.packages.materializeBrowser({
      siteId: site.siteId,
      source: { id: selectedObservation.id, expectedContentHash: selectedObservation.contentHash },
    }) : this.packages.materializeHttp({
      siteId: site.siteId,
      source: { id: selectedObservation.id, expectedContentHash: selectedObservation.contentHash },
    }));
    assertAutomaticQualificationPackage(packaged, plan, site.site.domain, sourceKind);
    const qualification = await this.qualifications.qualify({
      packageId: packaged.package.id,
      expectedPackageHash: packaged.package.packageHash,
      domain: site.site.domain,
      verdict: "ACCEPTED",
      reasonCode: "VALIDATED",
      reasonDetail: "AUTOMATIC_RESEARCH_VALIDATION",
      extractorVersion: plan.materializerVersion,
      validatorRevision: "site-laboratory-evidence-validator/v2",
      decisionProvenance: {
        kind: "SITE_LABORATORY_AUTO",
        authorityHash: plan.previewHash,
        batchId,
        actorId: approvedById ?? "autonomous",
      },
    });
    const manifest = await this.manifests.create({
      domain: site.site.domain,
      entries: [{
        packageId: packaged.package.id,
        packageHash: packaged.package.packageHash,
        qualificationId: qualification.id,
        qualificationHash: qualification.qualificationHash,
      }],
    });

    await assertProjectResearchStage(this.prisma, projectRunId);
    let candidate = await this.candidates.create({ manifestId: manifest.id, expectedManifestHash: manifest.manifestHash, attemptOrdinal: 1, maxPhysicalProviderAttempts: 1 });
    await this.recordCandidateCost(batchId, site.siteId, candidate);
    if ((candidate.status === VNextAdapterCandidateDraftStatus.INVALID || candidate.status === VNextAdapterCandidateDraftStatus.DRAFT) && plan.maxAttemptsPerSite === 2 && candidateCorrectionReasonCodes(candidate).length) {
      await assertProjectResearchStage(this.prisma, projectRunId);
      candidate = await this.candidates.create({ manifestId: manifest.id, expectedManifestHash: manifest.manifestHash, attemptOrdinal: 2, correctionCandidateId: candidate.id, maxPhysicalProviderAttempts: 1 });
      await this.recordCandidateCost(batchId, site.siteId, candidate);
    }
    if (candidate.status === VNextAdapterCandidateDraftStatus.STATIC_VALIDATED) {
      const now = new Date();
      // Eligibility is checked in the promotion write itself, so a revoked
      // permission cannot be replaced by stale research or caller evidence.
      const promoted = await this.prisma.vNextAdapterCandidateDraft.updateMany({
        where: { id: candidate.id, status: VNextAdapterCandidateDraftStatus.STATIC_VALIDATED, site: {
          status: { in: ["candidate", "active"] }, automationAllowed: true,
          OR: [{ disabledUntil: null }, { disabledUntil: { lte: now } }],
          permissionEvidence: { some: activeSitePermissionWhere(now) },
        } },
        data: { status: VNextAdapterCandidateDraftStatus.CANARY_ELIGIBLE },
      });
      if (promoted.count !== 1) throw new Error("SITE_LABORATORY_PERMISSION_NOT_ADMITTED");
      candidate = await this.prisma.vNextAdapterCandidateDraft.findUniqueOrThrow({ where: { id: candidate.id } });
    }
    await this.prisma.adapterFactoryCandidate.updateMany({
      where: { siteId: site.siteId },
      data: { status: candidate.status === VNextAdapterCandidateDraftStatus.CANARY_ELIGIBLE ? AdapterFactoryCandidateStatus.READY_FOR_CANARY : AdapterFactoryCandidateStatus.AI_INVALID },
    });
    return candidate;
  }

  /** The re-observation half: the batch site's own HTTP observation only (never a prior browser observation), which must
   * belong to this site and be observed after this batch started; then package, automatic qualification and manifest,
   * exactly as an ordinary preparation, and nothing after the manifest. */
  private async publishReobservedManifest(batchId: string, batchStartedAt: Date | null, approvedById: string | null, site: BatchSite, plan: SiteLaboratoryCandidatePlan) {
    if (plan.candidatePipelineVersion !== AI_ADAPTER_CANDIDATE_PROMPT_VERSION || !plan.siteIds.includes(site.siteId)) throw new Error("SITE_LABORATORY_CANDIDATE_PLAN_CHANGED");
    if (site.status !== "enrichment_useful" || !site.enrichmentId) throw new Error(`SITE_LABORATORY_RESEARCH:${site.status}`);
    const observation = await this.prisma.anonymousSiteEnrichment.findUnique({ where: { id: site.enrichmentId }, select: { id: true, siteId: true, contentHash: true, observedAt: true } });
    if (!observation) throw new Error("SITE_LABORATORY_OBSERVATION_MISSING");
    if (!batchStartedAt || observation.siteId !== site.siteId || observation.observedAt < batchStartedAt) throw new Error("SITE_LABORATORY_OBSERVATION_NOT_FRESH");
    const packaged = await this.packages.materializeHttp({ siteId: site.siteId, source: { id: observation.id, expectedContentHash: observation.contentHash } });
    assertAutomaticQualificationPackage(packaged, plan, site.site.domain, "http");
    const qualification = await this.qualifications.qualify({
      packageId: packaged.package.id,
      expectedPackageHash: packaged.package.packageHash,
      domain: site.site.domain,
      verdict: "ACCEPTED",
      reasonCode: "VALIDATED",
      reasonDetail: "AUTOMATIC_RESEARCH_VALIDATION",
      extractorVersion: plan.materializerVersion,
      validatorRevision: "site-laboratory-evidence-validator/v2",
      decisionProvenance: {
        kind: "SITE_LABORATORY_AUTO",
        authorityHash: plan.previewHash,
        batchId,
        actorId: approvedById ?? "autonomous",
      },
    });
    const manifest = await this.manifests.create({
      domain: site.site.domain,
      entries: [{
        packageId: packaged.package.id,
        packageHash: packaged.package.packageHash,
        qualificationId: qualification.id,
        qualificationHash: qualification.qualificationHash,
      }],
    });
    return { manifestId: manifest.id, manifestHash: manifest.manifestHash, observationId: observation.id, packageId: packaged.package.id, qualificationId: qualification.id };
  }

  private async recordCandidateCost(batchId: string, siteId: string, candidate: CandidateRow) {
    const projection = await this.prisma.adapterFactoryCandidate.findUnique({ where: { siteId }, select: { id: true } });
    await this.factory.recordCost({
      siteId,
      candidateId: projection?.id,
      batchId,
      stage: "ai_draft",
      provider: "openai",
      model: candidate.model,
      inputTokens: candidate.inputTokens,
      outputTokens: candidate.outputTokens,
      amountUsd: Number(candidate.estimatedCostUsd),
      kind: "actual",
      idempotencyKey: `factory:vnext-candidate:${candidate.id}`,
    });
  }

  private async settle(batchId: string) {
    const current = await this.prisma.adapterFactoryBatch.findUniqueOrThrow({ where: { id: batchId }, select: { status: true, stopRequestedAt: true, approvedById: true } });
    if (current.status === "stopped") return;
    const now = new Date();
    await this.prisma.$transaction(async (tx) => {
      await tx.adapterFactoryBatch.updateMany({ where: { id: batchId, status: "running" }, data: { status: current.stopRequestedAt ? "stopped" : "completed", finishedAt: now } });
      const idempotencyKey = `factory:candidate-preparation-completed:${batchId}`;
      await tx.adapterFactoryBatchEvent.upsert({
        where: { idempotencyKey },
        create: {
          batchId,
          actorId: current.approvedById,
          idempotencyKey,
          eventType: current.stopRequestedAt ? "candidate_preparation_stopped" : "candidate_preparation_completed",
          payload: { outcome: current.stopRequestedAt ? "stopped" : "completed" },
        },
        update: {},
      });
    });
  }

  private async appendEvent(batchId: string, idempotencyKey: string, eventType: string, payload: Record<string, unknown>) {
    await this.prisma.adapterFactoryBatchEvent.upsert({
      where: { idempotencyKey },
      create: { batchId, idempotencyKey, eventType, payload: payload as Prisma.InputJsonValue },
      update: {},
    });
  }

  private load(batchId: string) {
    return this.prisma.adapterFactoryBatch.findUniqueOrThrow({
      where: { id: batchId },
      select: {
        id: true,
        status: true,
        approvedById: true,
        projectRunId: true,
        filters: true,
        allowedStages: true,
        stopRequestedAt: true,
        startedAt: true,
        events: { select: { eventType: true, payload: true } },
        sites: { orderBy: { ordinal: "asc" }, select: { siteId: true, status: true, enrichmentId: true, site: { select: { domain: true } } } },
      },
    });
  }
}

type BatchSite = { siteId: string; status: string; enrichmentId: string | null; site: { domain: string } };
type CandidateRow = Awaited<ReturnType<PlatformAiAdapterCandidateService["create"]>>;

function completedSite(events: Array<{ eventType: string; payload: unknown }>, siteId: string) {
  return events.some((event) => ["candidate_preparation_site_completed", "candidate_preparation_site_failed", "reobservation_manifest_ready"].includes(event.eventType) && record(event.payload).siteId === siteId);
}

function safeFailure(error: unknown) {
  const message = error instanceof Error ? error.message : "SITE_LABORATORY_CANDIDATE_PREPARATION_FAILED";
  const code = message.trim().slice(0, 160).replace(/[^A-Za-z0-9:_-]/gu, "_");
  return code || "SITE_LABORATORY_CANDIDATE_PREPARATION_FAILED";
}

// A candidate refusal that a redelivery cannot change is terminal for the site: the registration bundle that cannot fit
// the evidence catalog (refused before any reservation or model call) and an evidence/attempt slot already held by
// another candidate (409). Neither is emitted by main's candidate service, so main's classifications are unchanged.
function terminalSiteFailure(error: unknown) {
  const message = error instanceof Error ? error.message : "";
  return /^(?:SITE_LABORATORY_(?:RESEARCH|OBSERVATION|PERMISSION|CANDIDATE_(?:PIPELINE|PLAN))|site_laboratory_auto_qualification_|selected_site_evidence_|evidence_qualification_|accepted_evidence_manifest_|ai_adapter_candidate_(?:site_not_eligible|permission_evidence_missing|evidence_empty|accepted_evidence_invalid|registration_bundle_exceeds_catalog|attempt_already_used))/u.test(message);
}

function assertAutomaticQualificationPackage(
  result: { package: Record<string, any>; qualificationStatus?: string; nextAction?: string },
  plan: SiteLaboratoryCandidatePlan,
  domain: string,
  sourceKind: "http" | "browser",
) {
  const row = result.package;
  const provenance = record(row?.provenance);
  const acquisition = record(provenance.acquisition);
  const counters = record(row?.counters);
  const facts = Array.isArray(row?.facts) ? row.facts.filter((fact): fact is Record<string, unknown> => Boolean(fact) && typeof fact === "object" && !Array.isArray(fact)) : [];
  const authorityFacts = facts.filter((fact) => ["POLICY_PERMISSION", "AUTONOMOUS_RESEARCH"].includes(String(fact.kind)));
  const usefulFacts = facts.filter((fact) => !["HTTP_STATUS", "POLICY_PERMISSION", "AUTONOMOUS_RESEARCH"].includes(String(fact.kind)));
  if (row?.schemaVersion !== "site-evidence-package-v1" || row?.terminalStatus !== "EVIDENCE_READY" || row?.domain !== domain
    || acquisition.materializerVersion !== plan.materializerVersion || acquisition.sourceKind !== sourceKind
    || result.qualificationStatus !== "UNQUALIFIED" || result.nextAction !== "AUTONOMOUS_QUALIFICATION_READY"
    || authorityFacts.length !== 1 || usefulFacts.length < 1
    || sourceKind === "http" && (counters.browserRequests !== 0 || counters.browserContexts !== 0 || !Number.isSafeInteger(counters.httpRequests) || Number(counters.httpRequests) < 1)
    || sourceKind === "browser" && (counters.httpRequests !== 0 || counters.browserContexts !== 1 || !Number.isSafeInteger(counters.browserRequests) || Number(counters.browserRequests) < 1)) {
    throw new Error("site_laboratory_auto_qualification_policy_failed");
  }
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
