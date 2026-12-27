import { randomUUID } from "node:crypto";
import { BadRequestException, Injectable, NotFoundException } from "@nestjs/common";
import {
  Prisma,
  ProjectStatus,
  ResourceLeaseKind,
  ResourceLeaseStatus,
  SiteAccountCredentialStatus
} from "@prisma/client";
import { buildWriterStamp } from "../common/m1-writer-ownership";
import { PLACEMENT_PROXY_AVAILABILITY_WHERE } from "../common/proxy-pool-eligibility";
import { readSecret, readSiteAccountPassword } from "../common/secret-store";
import { PrismaService } from "../prisma/prisma.service";
import { activeSitePermissionWhere } from "../sites/cms-permission-gate";
import { siteMutationPermissionFailure } from "../sites/site-mutation-permission";
import { ensureSprint500ProjectTx, SPRINT500_PROJECT_NUMBER, type Sprint500ProjectRef } from "./sprint500-project";
import { buildSprint500ProxyLeaseTargets, isSprint500RotatingProxyEndpoint, sprint500RotatingProxyMaxLeases } from "./sprint500-proxy-reservation";
import {
  mergeSprint500PlacementAnalysis,
  toPlacementMap,
  toLoginMap,
  normalizePlacementPayload,
  compactPlacementResult,
  compactPlacementOpportunity,
  compactPlacementRouteDiagnostic,
  compactPlacementScanNetwork,
  sprint500PlacementStatus,
  sprint500ProxyDisposition,
  placementTestStatus,
  placementCandidateReason,
  isRetryablePreviousPlacementStatus,
  sprint500Username,
  normalizeProxyProtocol,
  formatProxyHost,
  countActiveLeasesByResource,
  positiveInt,
  record,
  array,
  stringValue,
  numberValue,
  resolveSprint500CmsFamily,
  sprint500CmsFamilyFilter,
  sprint500DomainFilter,
  truthy,
  type PlacementCandidateRow,
  type Sprint500CmsFamilyFilter,
  type Sprint500PersistPlacementResultDto,
  type Sprint500ProxyDisposition
} from "./sprint500-placement-analysis";

export {
  type Sprint500PersistPlacementResultDto
};

const SPRINT500_PLACEMENT_WRITER = buildWriterStamp("sprint500-placement-service");

export interface Sprint500ReservePlacementProxiesDto {
  limit: number;
  candidateCount: number;
  concurrency: number;
  purpose: "placement_scan";
}

export interface Sprint500PlacementOpportunityCandidatesDto {
  limit: number;
  domains?: unknown;
  forceSelected?: unknown;
}

export interface Sprint500PlacementOpportunityStateDto {
  candidateIds?: unknown;
  batchId?: unknown;
  status?: unknown;
  reason?: unknown;
  failureKind?: unknown;
}

export interface Sprint500PersistPlacementOpportunityResultDto {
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
  result?: Record<string, unknown>;
  proxyDisposition?: unknown;
}

export interface Sprint500PersistPlacementMapDto {
  candidate?: {
    id?: unknown;
    siteId?: unknown;
    domain?: unknown;
  };
  placementMap?: Record<string, unknown> | null;
  mappingResult?: Record<string, unknown> | null;
}

export interface Sprint500FinalizePlacementBatchDto {
  stats?: Record<string, unknown>;
  candidateCount?: unknown;
  proxyCount?: unknown;
  totalDurationMs?: unknown;
  persisted?: Record<string, unknown>;
}

interface Sprint500TargetLinkRef {
  id: string;
}

const SPRINT500_LEASE_TTL_MS = 20 * 60 * 1000;
const MAX_BATCH_FETCH_MULTIPLIER = 50;
const MAX_BATCH_SCAN_ROWS = 2_000;

@Injectable()
export class Sprint500PlacementService {
  constructor(private readonly prisma: PrismaService) {}

  async fetchPlacementOpportunityCandidates(input: Sprint500PlacementOpportunityCandidatesDto) {
    const limit = positiveInt(input.limit, "limit", 100);
    const domains = sprint500DomainFilter(input.domains);
    const forceSelected = truthy(input.forceSelected);
    const candidates = await this.prisma.siteIntakeCandidate.findMany({
      where: {
        siteId: { not: null },
        ...(domains.length ? { domain: { in: domains } } : {}),
        status: { in: ["added", "testing", "manual_review"] },
        site: {
          is: {
            automationAllowed: true,
            status: { notIn: ["active", "archived", "blocked_for_project", "broken"] }
          }
        }
      },
      select: {
        id: true,
        siteId: true,
        domain: true,
        url: true,
        status: true,
        testStatus: true,
        analysis: true,
        site: {
          select: {
            status: true,
            automationAllowed: true
          }
        }
      },
      orderBy: [{ updatedAt: "desc" }, { id: "desc" }],
      take: Math.min(MAX_BATCH_SCAN_ROWS, Math.max(limit, limit * 5))
    });

    const ready = [];
    const seen = new Set<string>();
    for (const candidate of candidates) {
      const domain = candidate.domain.trim().toLowerCase();
      if (!domain || seen.has(domain)) continue;
      if (domains.length && !domains.includes(domain)) continue;
      const previous = record(record(candidate.analysis)?.sprint500PlacementOpportunityScan);
      if (
        !forceSelected &&
        previous &&
        ["queued", "scanning", "detected", "deferred"].includes(stringValue(previous.status) ?? "")
      ) {
        continue;
      }
      seen.add(domain);
      ready.push({
        id: candidate.id,
        siteId: candidate.siteId,
        domain,
        url: candidate.url,
        analysis: record(candidate.analysis) ?? {},
        metadata: {
          source: "api_prisma_sprint500_placement_opportunity",
          siteStatus: candidate.site?.status,
          candidateStatus: candidate.status,
          candidateTestStatus: candidate.testStatus
        }
      });
      if (ready.length >= limit) break;
    }
    return ready;
  }

  async markPlacementOpportunityBatchState(input: Sprint500PlacementOpportunityStateDto) {
    const candidateIds = array(input.candidateIds)
      .map(stringValue)
      .filter((value): value is string => Boolean(value))
      .slice(0, 100);
    if (!candidateIds.length) throw new BadRequestException("candidateIds are required");
    const status = stringValue(input.status);
    if (status !== "scanning" && status !== "failed") {
      throw new BadRequestException("status must be scanning or failed");
    }
    const observedAt = new Date().toISOString();
    await this.prisma.$transaction(async (tx) => {
      for (const candidateId of candidateIds) {
        const candidate = await tx.siteIntakeCandidate.findUnique({
          where: { id: candidateId },
          select: { analysis: true }
        });
        if (!candidate) continue;
        const analysis = record(candidate.analysis) ?? {};
        const previous = record(analysis.sprint500PlacementOpportunityScan) ?? {};
        await tx.siteIntakeCandidate.update({
          where: { id: candidateId },
          data: {
            analysis: {
              ...analysis,
              sprint500PlacementOpportunityScan: {
                ...previous,
                version: 1,
                status,
                batchId: stringValue(input.batchId),
                observedAt,
                reason: stringValue(input.reason),
                failureKind: stringValue(input.failureKind),
                retryable: status === "failed",
                source: "sprint500_bulk_readonly_placement_scan"
              }
            } as Prisma.InputJsonValue
          }
        });
      }
    });
    return { ok: true, updated: candidateIds.length };
  }

  async persistPlacementOpportunityResult(input: Sprint500PersistPlacementOpportunityResultDto) {
    const candidateId = stringValue(input.candidate?.id);
    if (!candidateId) throw new BadRequestException("candidate.id is required");
    const result = record(input.result);
    if (!result) throw new BadRequestException("result is required");
    const status = stringValue(result.status);
    if (!["detected", "deferred", "failed"].includes(status ?? "")) {
      throw new BadRequestException("invalid placement opportunity result status");
    }
    const finishedAt = new Date();
    const saved = await this.prisma.$transaction(async (tx) => {
      const candidate = await tx.siteIntakeCandidate.findUnique({
        where: { id: candidateId },
        select: { id: true, analysis: true }
      });
      if (!candidate) throw new NotFoundException("Sprint500 placement opportunity candidate not found");
      const previous = record(record(candidate.analysis)?.sprint500PlacementOpportunityScan) ?? {};
      const opportunities = array(result.opportunities)
        .map(record)
        .filter((value): value is Record<string, unknown> => Boolean(value))
        .slice(0, 20)
        .map(compactPlacementOpportunity);
      const attemptedUrls = array(result.attemptedUrls).map(stringValue)
        .filter((value): value is string => Boolean(value))
        .slice(0, 12);
      const routeDiagnostics = array(result.routeDiagnostics)
        .map(record)
        .filter((value): value is Record<string, unknown> => Boolean(value))
        .slice(0, 12)
        .map(compactPlacementRouteDiagnostic);
      const nextAnalysis = {
        ...(record(candidate.analysis) ?? {}),
        sprint500PlacementOpportunityScan: {
          ...previous,
          version: 1,
          status,
          outcome: stringValue(result.outcome),
          reason: stringValue(result.reason),
          failureKind: stringValue(result.failureKind),
          retryable: result.retryable === true,
          batchId: stringValue(result.batchId),
          observedAt: finishedAt.toISOString(),
          currentUrl: stringValue(result.currentUrl),
          durationMs: numberValue(result.durationMs) ?? 0,
          bestOpportunity: compactPlacementOpportunity(record(result.bestOpportunity)),
          opportunities,
          attemptedUrls,
          routeDiagnostics,
          scanNetwork: compactPlacementScanNetwork(record(result.scanNetwork)),
          source: "sprint500_bulk_readonly_placement_scan"
        }
      };
      await tx.siteIntakeCandidate.update({
        where: { id: candidateId },
        data: { analysis: nextAnalysis as Prisma.InputJsonValue }
      });
      const proxyEndpointId = stringValue(input.proxy?.proxyEndpointId) ?? stringValue(input.proxy?.id);
      if (proxyEndpointId) {
        await releaseLeaseTx(tx, {
          leaseId: stringValue(input.proxy?.leaseId),
          kind: ResourceLeaseKind.proxy,
          resourceId: proxyEndpointId,
          reason: "sprint500_placement_opportunity_scan_completed"
        });
      }
      return candidate.id;
    });
    return { ok: true, candidateId: saved, status };
  }

  async fetchRegisteredCandidates(input: { limit: number; cmsFamily?: unknown; domains?: unknown }) {
    const limit = positiveInt(input.limit, "limit", 100);
    const cmsFamily = sprint500CmsFamilyFilter(input.cmsFamily);
    const domains = sprint500DomainFilter(input.domains);
    const scanRows = cmsFamily ? MAX_BATCH_SCAN_ROWS : Math.min(MAX_BATCH_SCAN_ROWS, Math.max(limit, limit * MAX_BATCH_FETCH_MULTIPLIER));
    const candidates = await this.prisma.siteIntakeCandidate.findMany({
      where: {
        siteId: { not: null },
        ...(domains.length ? { domain: { in: domains } } : {}),
        status: { notIn: ["duplicate", "invalid"] },
        site: {
          is: {
            automationAllowed: true,
            permissionEvidence: { some: activeSitePermissionWhere() },
            status: { notIn: ["archived", "blocked_for_project", "broken"] },
            accountCredentials: {
              some: { status: SiteAccountCredentialStatus.confirmed }
            },
            placements: {
              none: {
                status: "succeeded",
                project: { number: SPRINT500_PROJECT_NUMBER }
              }
            }
          }
        }
      },
      include: {
        site: {
          select: {
            id: true,
            domain: true,
            url: true,
            automationAllowed: true,
            status: true,
            permissionSource: true,
            accountCredentials: {
              where: { status: SiteAccountCredentialStatus.confirmed },
              orderBy: [{ updatedAt: "desc" }, { id: "asc" }],
              take: 1,
              select: {
                id: true,
                emailAccountId: true,
                secretRef: true,
                status: true,
                emailAccount: {
                  select: { id: true, email: true, status: true }
                }
              }
            }
          }
        }
      },
      orderBy: [{ updatedAt: "asc" }, { id: "asc" }],
      take: scanRows
    });

    const ready = [];
    for (const candidate of candidates as PlacementCandidateRow[]) {
      if (domains.length && !domains.includes(candidate.domain.toLowerCase())) continue;
      const mapped = await this.toRegisteredPlacementCandidateRecord(candidate, { cmsFamily });
      if (!mapped) continue;
      ready.push(mapped);
      if (ready.length >= limit) break;
    }
    return ready;
  }

  async reserveActiveProxies(input: Sprint500ReservePlacementProxiesDto) {
    if (input.purpose !== "placement_scan") {
      throw new BadRequestException("SPRINT500_PLACEMENT_MUTATION_RETIRED");
    }
    const limit = positiveInt(input.limit, "limit", 100);
    if (limit === 0) return [];

    const reserved = await this.prisma.$transaction(async (tx) => {
      const now = new Date();
      const project = await ensureSprint500ProjectTx(tx);
      if (project.status !== ProjectStatus.running) throw new BadRequestException("SPRINT500_PROJECT_NOT_RUNNING");
      await expireSprint500PlacementLeasesTx(tx, now);
      const leased = await tx.resourceLease.findMany({
        where: { kind: ResourceLeaseKind.proxy, status: ResourceLeaseStatus.active },
        select: { resourceId: true, proxyEndpointId: true }
      });
      const proxies = await tx.proxyEndpoint.findMany({
        where: PLACEMENT_PROXY_AVAILABILITY_WHERE,
        orderBy: [{ errorCount: "asc" }, { updatedAt: "asc" }],
        take: Math.max(limit, 250),
        select: {
          id: true,
          host: true,
          port: true,
          protocol: true,
          secretRef: true,
          errorCount: true,
          type: true
        }
      });
      const leaseTargets = buildSprint500ProxyLeaseTargets({
        proxies,
        activeLeaseCounts: countActiveLeasesByResource(leased),
        limit,
        rotatingProxyMaxLeases: sprint500RotatingProxyMaxLeases()
      });
      const reserved = [];
      for (const proxy of leaseTargets) {
        const lease = await tx.resourceLease.create({
          data: {
            kind: ResourceLeaseKind.proxy,
            resourceId: sprint500ProxyLeaseResourceId(proxy),
            projectId: project.id,
            proxyEndpointId: proxy.id,
            reason: "sprint500_placement_scan",
            expiresAt: new Date(now.getTime() + SPRINT500_LEASE_TTL_MS),
            ...SPRINT500_PLACEMENT_WRITER,
          },
          select: { id: true }
        });
        reserved.push({ ...proxy, leaseId: lease.id });
      }
      return reserved;
    });

    return Promise.all(reserved.map(async (proxy) => {
      const secret = await readSecret<{ username?: string; password?: string }>("proxies", proxy.secretRef);
      return {
        id: proxy.id,
        proxyEndpointId: proxy.id,
        leaseId: proxy.leaseId,
        networkFailureCount: proxy.errorCount,
        proxy: {
          server: `${normalizeProxyProtocol(proxy.protocol)}://${formatProxyHost(proxy.host)}:${proxy.port}`,
          ...(secret?.username ? { username: secret.username } : {}),
          ...(secret?.password ? { password: secret.password } : {})
        }
      };
    }));
  }

  async persistPlacementMap(input: Sprint500PersistPlacementMapDto) {
    const candidateId = stringValue(input.candidate?.id);
    if (!candidateId) throw new BadRequestException("candidate.id is required");
    const placementMap = record(input.placementMap);
    if (!placementMap) throw new BadRequestException("placementMap is required");

    const updated = await this.prisma.siteIntakeCandidate.update({
      where: { id: candidateId },
      data: {
        analysis: await this.mergeCandidateAnalysis(candidateId, (existing) => ({
          ...existing,
          sprint500Placement: {
            ...(record(existing.sprint500Placement) ?? {}),
            version: 1,
            status: "placement_map_ready",
            placementMap,
            mappingResult: compactPlacementResult(record(input.mappingResult)),
            mappedAt: new Date().toISOString()
          }
        })) as Prisma.InputJsonValue
      },
      select: { id: true }
    });

    return { ok: true, candidateId: updated.id };
  }

  async persistPlacementResult(input: Sprint500PersistPlacementResultDto) {
    const candidateId = stringValue(input.candidate?.id);
    if (!candidateId) throw new BadRequestException("candidate.id is required");

    const placementStatus = sprint500PlacementStatus(input.placementStatus);
    const proxyDisposition = sprint500ProxyDisposition(input.proxyDisposition);
    const result = record(input.result) ?? {};
    const payload = normalizePlacementPayload(input.payload);
    const finishedAt = new Date();

    const outcome = await this.prisma.$transaction(async (tx) => {
      const candidate = await tx.siteIntakeCandidate.findUnique({
        where: { id: candidateId },
        select: {
          id: true,
          siteId: true,
          domain: true,
          url: true,
          status: true,
          testStatus: true,
          analysis: true,
          site: { select: { id: true, domain: true, url: true, status: true } }
        }
      });
      if (!candidate) throw new NotFoundException("Sprint500 placement candidate not found");
      if (!candidate.siteId || !candidate.site) throw new BadRequestException("candidate.siteId is required");

      const project = await ensureSprint500ProjectTx(tx);
      const targetLink = await ensureSprint500TargetLinkTx(tx, project, payload);
      const analysis = mergeSprint500PlacementAnalysis(candidate.analysis, {
        placementStatus,
        result,
        input,
        payload,
        finishedAt
      });

      const siteUpdate = placementStatus === "placement_succeeded"
        ? {
            status: "active" as const,
            errorStreak: 0,
            disabledUntil: null,
            lastCheckedAt: finishedAt,
            publicLinkVerifiedAt: truthy(record(result.evidence)?.publicVisible) ? finishedAt : undefined,
            publicLinkReason: truthy(record(result.evidence)?.publicVisible)
              ? "Sprint500 authenticated placement public visibility observed."
              : "Sprint500 authenticated placement persisted; public proof not required."
          }
        : {
            lastCheckedAt: finishedAt
          };

      await tx.site.update({
        where: { id: candidate.siteId },
        data: siteUpdate
      });
      if (placementStatus === "placement_succeeded" && candidate.site.status !== "active") {
        await tx.siteStatusHistory.create({
          data: {
            siteId: candidate.siteId,
            from: candidate.site.status,
            to: "active",
            reason: "Sprint500 authenticated placement succeeded."
          }
        });
      }

      await tx.siteIntakeCandidate.update({
        where: { id: candidate.id },
        data: {
          analysis: analysis as Prisma.InputJsonValue,
          status: placementStatus === "placement_succeeded" ? "promoted" : "testing",
          testStatus: placementStatus === "placement_succeeded" ? "passed" : placementTestStatus(placementStatus),
          reason: placementCandidateReason(placementStatus, result)
        }
      });

      const jobData = {
        targetLinkId: targetLink.id,
        proxyEndpointId: stringValue(input.proxy?.proxyEndpointId) ?? stringValue(input.proxy?.id),
        emailAccountId: stringValue(input.session?.emailAccountId),
        status: placementStatus === "placement_succeeded" ? "succeeded" as const : placementStatus === "placement_login_failed" ? "manual_review" as const : "failed" as const,
        purpose: "authenticated_placement" as const,
        attempt: { increment: 1 },
        maxAttempts: 1,
        timeoutSeconds: numberValue(result.durationMs) ? Math.ceil((numberValue(result.durationMs) ?? 0) / 1000) : 180,
        selectionReason: "sprint500_placement_batch",
        startedAt: finishedAt,
        finishedAt,
        finalReason: placementStatus,
        ...SPRINT500_PLACEMENT_WRITER,
      };
      const existingJob = await tx.job.findFirst({
        where: { projectId: project.id, siteId: candidate.siteId },
        select: { id: true }
      });
      const job = existingJob
        ? await tx.job.update({
            where: { id: existingJob.id },
            data: jobData,
            select: { id: true }
          })
        : await tx.job.create({
            data: {
              projectId: project.id,
              siteId: candidate.siteId,
              ...jobData,
              attempt: 1
            },
            select: { id: true }
          });

      if (placementStatus === "placement_succeeded") {
        const existingPlacement = await tx.placement.findFirst({
          where: {
            projectId: project.id,
            siteId: candidate.siteId,
            status: "succeeded"
          },
          select: { id: true }
        });
        if (!existingPlacement) {
          await tx.placement.create({
            data: {
              projectId: project.id,
              siteId: candidate.siteId,
              jobId: job.id,
              profileUrl: stringValue(result.currentUrl) ?? stringValue(record(result.evidence)?.currentUrl),
              placedUrl: stringValue(record(result.evidence)?.currentUrl) ?? stringValue(result.currentUrl) ?? candidate.site.url,
              fallbackAction: "plain_url",
              status: "succeeded",
              publicLinkClass: truthy(record(result.evidence)?.publicVisible) ? "public_nofollow" : undefined,
              publicLinkReason: truthy(record(result.evidence)?.publicVisible)
                ? "Sprint500 public visibility observed."
                : "Sprint500 persisted placement; public proof not required.",
              publicLinkVerifiedAt: truthy(record(result.evidence)?.publicVisible) ? finishedAt : undefined,
              ...SPRINT500_PLACEMENT_WRITER,
            }
          });
        }
      } else {
        await tx.errorRecord.create({
          data: {
            projectId: project.id,
            siteId: candidate.siteId,
            jobId: job.id,
            stage: "sprint500_authenticated_placement",
            type: placementStatus,
            message: stringValue(result.error) ?? placementStatus,
            diagnosticClass: placementStatus
          }
        });
      }

      await applyPlacementProxyDispositionTx(tx, {
        proxyEndpointId: stringValue(input.proxy?.proxyEndpointId) ?? stringValue(input.proxy?.id),
        leaseId: stringValue(input.proxy?.leaseId),
        disposition: proxyDisposition,
        reason: placementStatus,
        finishedAt
      });

      return { projectId: project.id, jobId: job.id };
    });

    return { ok: true, candidateId, projectId: outcome.projectId, jobId: outcome.jobId, placementStatus };
  }

  async finalizePlacementBatch(input: Sprint500FinalizePlacementBatchDto) {
    return {
      ok: true,
      candidateCount: numberValue(input.candidateCount) ?? 0,
      proxyCount: numberValue(input.proxyCount) ?? 0,
      totalDurationMs: numberValue(input.totalDurationMs) ?? 0,
      persisted: record(input.persisted) ?? {},
      stats: record(input.stats) ?? {}
    };
  }

  private async toRegisteredPlacementCandidateRecord(candidate: PlacementCandidateRow, options: { cmsFamily: Sprint500CmsFamilyFilter | null }) {
    if (!candidate.site || candidate.site.automationAllowed !== true) return null;
    if (siteMutationPermissionFailure(candidate.site)) return null;
    const analysis = record(candidate.analysis);
    if (!analysis) return null;
    if (options.cmsFamily && resolveSprint500CmsFamily(analysis) !== options.cmsFamily) return null;
    const registrationProbe = record(analysis.registrationProbe);
    const sprint500Registration = record(analysis.sprint500Registration);
    if (registrationProbe?.status !== "registered" && sprint500Registration?.status !== "registered") return null;
    const sprint500Placement = record(analysis.sprint500Placement);
    const previousPlacementStatus = stringValue(sprint500Placement?.status);
    const previousPlacementError = stringValue(record(sprint500Placement?.mappingResult)?.error);
    if (
      previousPlacementStatus &&
      !isRetryablePreviousPlacementStatus(previousPlacementStatus, previousPlacementError)
    ) {
      return null;
    }

    const credential = candidate.site.accountCredentials[0];
    if (!credential) return null;
    let password: string;
    try {
      password = await readSiteAccountPassword(credential.secretRef, {
        siteId: candidate.site.id,
        emailAccountId: credential.emailAccountId
      });
    } catch {
      return null;
    }

    const placementMap = toPlacementMap(record(sprint500Placement?.placementMap) ?? record(analysis.placementMap));
    const loginMap = placementMap?.loginMap ?? toLoginMap(analysis, candidate);
    if (!loginMap) return null;
    const entryUrl = stringValue(placementMap?.entryUrl)
      ?? stringValue(sprint500Placement?.entryUrl)
      ?? stringValue(registrationProbe?.currentUrl)
      ?? stringValue(sprint500Registration?.currentUrl)
      ?? candidate.site.url
      ?? candidate.url;

    return {
      id: candidate.id,
      siteId: candidate.siteId,
      domain: candidate.domain,
      candidate: {
        domain: candidate.domain,
        entryUrl,
        loginMap,
        ...(placementMap ? { placementMap } : {})
      },
      session: {
        siteAccountCredentialId: credential.id,
        emailAccountId: credential.emailAccountId,
        session: {
          email: credential.emailAccount.email,
          password,
          username: stringValue(registrationProbe?.assignedUsername)
            ?? stringValue(sprint500Registration?.assignedUsername)
            ?? sprint500Username(candidate.domain, credential.emailAccountId)
        }
      },
      metadata: {
        source: "api_prisma_sprint500_placement",
        siteStatus: candidate.site.status,
        candidateStatus: candidate.status,
        candidateTestStatus: candidate.testStatus,
        previousPlacementStatus
      }
    };
  }

  private async mergeCandidateAnalysis(
    candidateId: string,
    merge: (existing: Record<string, unknown>) => Record<string, unknown>
  ) {
    const candidate = await this.prisma.siteIntakeCandidate.findUnique({
      where: { id: candidateId },
      select: { analysis: true }
    });
    if (!candidate) throw new NotFoundException("Sprint500 candidate not found");
    return merge(record(candidate.analysis) ?? {});
  }

}

async function ensureSprint500TargetLinkTx(
  tx: Prisma.TransactionClient,
  project: Sprint500ProjectRef,
  payload: { targetUrl: string; shortDescription: string }
): Promise<Sprint500TargetLinkRef> {
  const existing = await tx.targetLink.findFirst({
    where: {
      projectId: project.id,
      url: payload.targetUrl,
      linkFormat: "plain_url"
    },
    select: { id: true }
  });
  if (existing) return existing;
  const lastTargetLink = await tx.targetLink.findFirst({
    where: { projectId: project.id },
    orderBy: [{ position: "desc" }, { id: "desc" }],
    select: { position: true }
  });
  if (!lastTargetLink && project.targetUrl !== payload.targetUrl) {
    await tx.project.update({
      where: { id: project.id },
      data: { targetUrl: payload.targetUrl }
    });
  }
  return tx.targetLink.create({
    data: {
      projectId: project.id,
      position: (lastTargetLink?.position ?? -1) + 1,
      url: payload.targetUrl,
      description: payload.shortDescription,
      linkFormat: "plain_url"
    },
    select: { id: true }
  });
}

async function expireSprint500PlacementLeasesTx(tx: Prisma.TransactionClient, now: Date) {
  await tx.resourceLease.updateMany({
    where: {
      status: ResourceLeaseStatus.active,
      reason: { in: ["sprint500_placement_scan", "sprint500_placement_batch"] },
      expiresAt: { lte: now }
    },
    data: {
      status: ResourceLeaseStatus.expired,
      releasedAt: now,
      reason: "lease_ttl_expired",
      ...SPRINT500_PLACEMENT_WRITER,
    }
  });
}

async function applyPlacementProxyDispositionTx(
  tx: Prisma.TransactionClient,
  input: {
    proxyEndpointId: string | null;
    leaseId: string | null;
    disposition: Sprint500ProxyDisposition;
    reason: string;
    finishedAt: Date;
  }
) {
  if (!input.proxyEndpointId) return;
  await releaseLeaseTx(tx, {
    leaseId: input.leaseId,
    kind: ResourceLeaseKind.proxy,
    resourceId: input.proxyEndpointId,
    reason: `sprint500_${input.reason}`
  });
  if (input.disposition === "mark_failed" || input.disposition === "increment_failure") {
    await tx.proxyEndpoint.update({
      where: { id: input.proxyEndpointId },
      data: {
        errorCount: { increment: 1 },
        notes: `Sprint500 placement reported a network failure; independent proxy health check required: ${input.reason}`
      }
    });
  }
}

async function releaseLeaseTx(
  tx: Prisma.TransactionClient,
  input: {
    leaseId: string | null;
    kind: ResourceLeaseKind;
    resourceId: string;
    reason: string;
  }
) {
  const data = { status: ResourceLeaseStatus.released, releasedAt: new Date(), reason: input.reason, ...SPRINT500_PLACEMENT_WRITER };
  if (input.leaseId) {
    await tx.resourceLease.updateMany({
      where: { id: input.leaseId, status: ResourceLeaseStatus.active },
      data
    });
    return;
  }
  await tx.resourceLease.updateMany({
    where: { kind: input.kind, resourceId: input.resourceId, status: ResourceLeaseStatus.active },
    data
  });
}

function sprint500ProxyLeaseResourceId(proxy: { id: string; type?: string | null }) {
  return isSprint500RotatingProxyEndpoint(proxy) ? `${proxy.id}:slot:${randomUUID()}` : proxy.id;
}
