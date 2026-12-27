import { BadRequestException, Injectable } from "@nestjs/common";
import { createHash } from "node:crypto";
import { Prisma } from "@prisma/client";
import { PrismaService } from "../prisma/prisma.service";
import { ANONYMOUS_BROWSER_OBSERVATION_VERSION, BROWSER_PAGE_SCHEMA_VERSION, L1_ROUTE_POLICY_VERSION } from "./platform-anonymous-browser-observation.service";
import { ANONYMOUS_ENRICHMENT_ACCEPTED_VERSIONS } from "./platform-anonymous-enrichment.service";
import { stableSerialize } from "./platform-domain";
import { browserEvidence, createSiteEvidencePackage, httpEvidence, mergeEvidence, type BrowserObservationEvidenceSource, type HttpObservationEvidenceSource, type ResearchEvidence } from "./platform-research-batch.service";

export const SELECTED_SITE_EVIDENCE_PACKAGE_MATERIALIZER_VERSION = "selected-site-evidence-package-v1";
const MAX_OBSERVATION_AGE_MS = 24 * 60 * 60_000;
type SourceReference = { id: string; expectedContentHash: string };
export type SelectedSiteEvidencePackageInput = { siteId: string; permissionEvidenceId?: string; source: SourceReference };

/** Exact sanitized observation -> immutable, still-unqualified package.
 * Qualification, manifest selection, adapters and execution stay separate. */
@Injectable()
export class PlatformSiteEvidencePackageService {
  constructor(private readonly prisma: PrismaService) {}

  async findEligibleBrowserObservation(siteId: string, batchId?: string) {
    const observations = await this.prisma.browserSiteObservation.findMany({
      where: { siteId, batchId: batchId ?? { not: null }, blockedReason: null, observedAt: { gte: new Date(Date.now() - MAX_OBSERVATION_AGE_MS) } },
      orderBy: { observedAt: "desc" }, take: 10,
      include: { pageObservations: true },
    });
    for (const observation of observations) {
      const lineage = await loadBrowserRouteLineage(this.prisma, observation);
      try { validateSource("browser", observation, null, new Date(), lineage); }
      catch { continue; }
      if (hasSuccessfulUsefulEvidence("browser", browserEvidence(observation as unknown as BrowserObservationEvidenceSource))) return { id: observation.id, contentHash: observation.contentHash };
    }
    return null;
  }

  materializeHttp(input: SelectedSiteEvidencePackageInput) {
    return this.materialize("http", input);
  }

  materializeBrowser(input: SelectedSiteEvidencePackageInput) {
    return this.materialize("browser", input);
  }

  private async materialize(kind: "http" | "browser", input: SelectedSiteEvidencePackageInput) {
    validateInput(input);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try { return await this.materializeOnce(kind, input); }
      catch (error) { if (attempt === 1 || !isRetryableMaterializationConflict(error)) throw error; }
    }
    throw new Error("selected_site_evidence_materialization_retry_exhausted");
  }

  private materializeOnce(kind: "http" | "browser", input: SelectedSiteEvidencePackageInput) {
    return this.prisma.$transaction(async (tx) => {
      const now = new Date();
      const site = await tx.site.findUnique({ where: { id: input.siteId }, select: {
        id: true, domain: true,
      } });
      if (!site) throw new BadRequestException("selected_site_evidence_site_not_found");
      const permission = input.permissionEvidenceId ? await tx.sitePermissionEvidence.findUnique({ where: { id: input.permissionEvidenceId }, select: {
        id: true, siteId: true, evidenceType: true, registrySource: true, registryDigest: true, scope: true, validUntil: true, revokedAt: true, createdAt: true
      } }) : null;
      if (input.permissionEvidenceId && (!permission || permission.siteId !== site.id || !isHash(permission.registryDigest))) throw new BadRequestException("selected_site_evidence_permission_invalid");

      const loaded = kind === "http"
        ? await tx.anonymousSiteEnrichment.findUnique({ where: { id: input.source.id }, select: {
            id: true, siteId: true, sourceUrl: true, finalUrl: true, observedAt: true, mode: true, httpStatus: true, visitedUrls: true, redirects: true, pageSummaries: true,
            observedEntrypoints: true, captchaMarkers: true, blockedReason: true, policyUncertain: true, requestCount: true, pagesAttempted: true, pagesSucceeded: true,
            sanitizationVersion: true, contentHash: true
          } })
        : await tx.browserSiteObservation.findUnique({ where: { id: input.source.id }, select: {
            id: true, siteId: true, batchId: true, sourceUrl: true, finalUrl: true, observedAt: true, title: true, pageStatus: true, frameworkHints: true, observedEntrypoints: true,
            semanticTargets: true, forms: true, inputs: true, buttons: true, labels: true, captchaMarkers: true, botWallMarkers: true, blockedReason: true,
            requestCount: true, browserContexts: true, sanitizationVersion: true, contentHash: true,
            pageObservations: { orderBy: { sequence: "asc" }, select: { approvedUrl: true, finalUrl: true, httpStatus: true, forms: true, semanticTargets: true, typedEvidence: true, sanitizationVersion: true } }
          } });
      if (!loaded || loaded.siteId !== site.id || loaded.contentHash !== input.source.expectedContentHash) throw new BadRequestException("selected_site_evidence_source_mismatch");
      const browserRouteLineage = kind === "browser" ? await loadBrowserRouteLineage(tx, loaded) : null;
      validateSource(kind, loaded, permission, now, browserRouteLineage);

      const sourceSnapshotHash = digest(sourceSnapshot(kind, loaded, browserRouteLineage));
      const sourceIdentity = digest({ kind, sourceId: loaded.id, sourceSnapshotHash, researchAuthority: permission?.id ?? "autonomous" });
      const sourceEvidence = kind === "http" ? httpEvidence(loaded as unknown as HttpObservationEvidenceSource) : browserEvidence(loaded as unknown as BrowserObservationEvidenceSource);
      const authorityEvidence: ResearchEvidence = {
        facts: [{
          kind: permission ? "POLICY_PERMISSION" : "AUTONOMOUS_RESEARCH", url: `https://${site.domain}/`,
          value: permission ? {
            permissionEvidenceId: permission.id, evidenceType: permission.evidenceType, registrySource: permission.registrySource,
            registryDigest: permission.registryDigest, scope: [...permission.scope].sort(), sourceKind: kind, sourceIdentity, sourceSnapshotHash,
            observerContentHash: loaded.contentHash, materializerVersion: SELECTED_SITE_EVIDENCE_PACKAGE_MATERIALIZER_VERSION, sanitizationVersion: loaded.sanitizationVersion,
            ...(browserRouteLineage ? { batchId: browserRouteLineage.batchId, routePolicyVersion: browserRouteLineage.routePolicyVersion } : {})
          } : { sourceKind: kind, sourceIdentity, sourceSnapshotHash, observerContentHash: loaded.contentHash, materializerVersion: SELECTED_SITE_EVIDENCE_PACKAGE_MATERIALIZER_VERSION, sanitizationVersion: loaded.sanitizationVersion },
          provenance: { mode: permission ? "policy" : kind, sourceId: permission?.id ?? loaded.id, observedAt: (permission?.createdAt ?? loaded.observedAt).toISOString() }
        }],
        visitedUrls: [], redirects: [], counters: { httpRequests: 0, browserRequests: 0, browserContexts: 0 }
      };
      const evidence = mergeEvidence(sourceEvidence, authorityEvidence);
      if (!hasSuccessfulUsefulEvidence(kind, evidence)) throw new BadRequestException("selected_site_evidence_source_insufficient");
      const value = createSiteEvidencePackage({ domain: site.domain, resultId: null, terminalStatus: "EVIDENCE_READY", ...evidence });
      const existing = await tx.siteEvidencePackage.findUnique({ where: { packageHash: value.packageHash } });
      const packageRow = existing ?? await tx.siteEvidencePackage.create({ data: {
        resultId: null, domain: value.domain, schemaVersion: value.schemaVersion, terminalStatus: value.terminalStatus,
        visitedUrls: value.visitedUrls as Prisma.InputJsonValue, redirects: value.redirects as Prisma.InputJsonValue, facts: value.facts as unknown as Prisma.InputJsonValue,
        provenance: { sourceIds: permission ? [loaded.id, permission.id] : [loaded.id], acquisition: { materializerVersion: SELECTED_SITE_EVIDENCE_PACKAGE_MATERIALIZER_VERSION, sourceKind: kind, sourceIdentity, contentHash: sourceSnapshotHash, observerContentHash: loaded.contentHash, ...(permission ? { permissionEvidenceId: permission.id } : { researchAuthority: "autonomous" }), ...(browserRouteLineage ? { batchId: browserRouteLineage.batchId, routePolicyVersion: browserRouteLineage.routePolicyVersion } : {}) } },
        counters: value.counters, packageHash: value.packageHash
      } });
      return { package: packageRow, qualificationStatus: "UNQUALIFIED" as const, nextAction: "AUTONOMOUS_QUALIFICATION_READY" as const, sourceIdentity, sourceSnapshotHash };
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
  }
}

function validateInput(input: SelectedSiteEvidencePackageInput) {
  if (!input?.siteId || !input.source?.id || !isHash(input.source.expectedContentHash)) throw new BadRequestException("selected_site_evidence_input_invalid");
}

type BrowserRouteLineage = { batchId: string; routePolicyVersion: string };

async function loadBrowserRouteLineage(tx: any, source: any): Promise<BrowserRouteLineage | null> {
  if (!source.batchId) return null;
  const batch = await tx.adapterFactoryBatch.findUnique({ where: { id: source.batchId }, select: {
    id: true, type: true,
    sites: { where: { siteId: source.siteId }, select: { status: true, riskReview: true, result: true } }
  } });
  const batchSite = batch?.sites?.[0];
  const runtime = jsonObject(jsonObject(batchSite?.riskReview).runtime);
  const result = jsonObject(batchSite?.result);
  if (batch?.type !== "BROWSER_OBSERVATION_ONLY" || batchSite?.status !== "enrichment_useful" || result.browserObservationId !== source.id) return null;
  return { batchId: batch.id, routePolicyVersion: typeof runtime.routePolicyVersion === "string" ? runtime.routePolicyVersion : "" };
}

function validateSource(kind: "http" | "browser", source: any, permission: { createdAt: Date; validUntil: Date | null } | null, now: Date, browserRouteLineage: BrowserRouteLineage | null) {
  const observedAt = source.observedAt instanceof Date ? source.observedAt : new Date(source.observedAt);
  if (!Number.isFinite(observedAt.getTime()) || observedAt > now || now.getTime() - observedAt.getTime() > MAX_OBSERVATION_AGE_MS || permission && (permission.createdAt > observedAt || permission.validUntil && permission.validUntil <= observedAt)) throw new BadRequestException("selected_site_evidence_source_stale");
  if (kind === "http") {
    if (source.mode !== "http" || !(ANONYMOUS_ENRICHMENT_ACCEPTED_VERSIONS as readonly unknown[]).includes(source.sanitizationVersion) || source.policyUncertain || source.pagesSucceeded < 1 || source.pagesSucceeded > source.pagesAttempted || source.requestCount < 1) throw new BadRequestException("selected_site_evidence_source_invalid");
  } else if (source.sanitizationVersion !== ANONYMOUS_BROWSER_OBSERVATION_VERSION || source.browserContexts !== 1 || source.requestCount < 1 || !source.pageObservations.length || source.pageObservations.some((page: { sanitizationVersion?: unknown }) => page.sanitizationVersion !== BROWSER_PAGE_SCHEMA_VERSION) || browserRouteLineage?.routePolicyVersion !== L1_ROUTE_POLICY_VERSION) throw new BadRequestException("selected_site_evidence_source_invalid");
}

function sourceSnapshot(kind: "http" | "browser", source: any, browserRouteLineage: BrowserRouteLineage | null) {
  const common = { kind, id: source.id, siteId: source.siteId, sourceUrl: source.sourceUrl, finalUrl: source.finalUrl, observedAt: source.observedAt.toISOString(), sanitizationVersion: source.sanitizationVersion, observerContentHash: source.contentHash };
  return kind === "http"
    ? { ...common, mode: source.mode, httpStatus: source.httpStatus, visitedUrls: source.visitedUrls, redirects: source.redirects, pageSummaries: source.pageSummaries, observedEntrypoints: source.observedEntrypoints, requestCount: source.requestCount, pagesAttempted: source.pagesAttempted, pagesSucceeded: source.pagesSucceeded }
    : { ...common, batchId: browserRouteLineage?.batchId, routePolicyVersion: browserRouteLineage?.routePolicyVersion, pageStatus: source.pageStatus, frameworkHints: source.frameworkHints, observedEntrypoints: source.observedEntrypoints, semanticTargets: source.semanticTargets, forms: source.forms, inputs: source.inputs, buttons: source.buttons, labels: source.labels, requestCount: source.requestCount, browserContexts: source.browserContexts, pageObservations: source.pageObservations };
}

function hasSuccessfulUsefulEvidence(kind: "http" | "browser", evidence: ResearchEvidence) {
  const successful = evidence.facts.some((fact) => fact.kind === "HTTP_STATUS" && typeof (fact.value as any)?.status === "number" && (fact.value as any).status >= 200 && (fact.value as any).status < 400);
  const useful = kind === "browser"
    ? evidence.facts.some((fact) => fact.kind === "CONTROL")
      && evidence.facts.some((fact) => fact.kind === "TYPED_EVIDENCE" && ["CONTROL_TARGET", "FORM_TARGET", "ACTION_TARGET"].includes(String((fact.value as any)?.type)))
    : evidence.facts.some((fact) => !["HTTP_STATUS", "POLICY_PERMISSION"].includes(fact.kind));
  return successful && useful;
}

function jsonArray(value: unknown) { return Array.isArray(value) ? value : []; }
function jsonObject(value: unknown) { return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {}; }
function isHash(value: unknown): value is string { return typeof value === "string" && /^[a-f0-9]{64}$/u.test(value); }
function digest(value: unknown) { return createHash("sha256").update(stableSerialize(value)).digest("hex"); }
function isRetryableMaterializationConflict(error: unknown) { return Boolean(error && typeof error === "object" && "code" in error && ["P2002", "P2034"].includes(String((error as { code?: unknown }).code))); }
