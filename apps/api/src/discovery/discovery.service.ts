import { BadRequestException, ConflictException, Injectable, NotFoundException } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { DiscoveryCandidateStatus, DiscoveryExclusionScope, DiscoveryRunStatus, Prisma } from "@prisma/client";
import ExcelJS from "exceljs";
import { createHash } from "node:crypto";
import { isIP } from "node:net";
import { PrismaService } from "../prisma/prisma.service";
import { SitesService } from "../sites/sites.service";
import { candidateLearningStage, SiteLearningService } from "../sites/site-learning.service";
import {
  buildAhrefsBatchRequest,
  evaluateAhrefsSeoFilters,
  normalizeAhrefsMetrics,
  readAhrefsSeoFilters,
  type AhrefsMetrics,
  type AhrefsSeoFilters
} from "./ahrefs-provider";
import {
  assessDiscoveryCandidate,
  buildDiscoverySearchQueries,
  normalizeDiscoveryUrl,
  parseDiscoveryUrlList,
  robotsTxtDisallows,
  type DiscoveryAssessment
} from "./discovery-filter";
import { buildSerperSearchRequest, readSerperOrganicLinks, type SerperSearchResponse } from "./serper-provider";
import { withSiteCandidateAdmissionMetadata } from "../sites/site-candidate-admission-metadata";
import { SitePermissionEvidenceIntakeService } from "../sites/site-permission-evidence-intake.service";
import { planPublicRegistrationPermissionBackfill } from "../sites/public-registration-permission-backfill";
import { auditDiscoveryRunRegistrationContracts } from "../sites/discovery-run-registration-contract-audit";
import { buildSiteObservationAppendData } from "../sites/site-observation";
import { createBrowserDiscoveryRegistrationRouteResolver } from "../sites/discovery-registration-route-resolver";
import {
  gatePublicRegistrationIntakeRoute,
  PUBLIC_REGISTRATION_INTAKE_ROUTE_GATE_STAGE
} from "./public-registration-intake-route-gate";
import { planPublicRegistrationContractDisposition } from "./public-registration-contract-disposition";
import { discoveryAbortError, isDiscoveryAbortError, safeDiscoveryFetchText, throwIfDiscoveryAborted } from "./safe-discovery-http";
import { crawlDiscoverySeeds } from "./bounded-crawler";
import { lockDiscoveryRunLease } from "./discovery-run-lease";
import { lockProjectLifecycle } from "../projects/project-lifecycle-lock";

export interface CreateDiscoveryRunDto {
  startImmediately?: boolean;
  name?: string;
  projectId?: string;
  topic?: string;
  topics?: string[];
  /** Exact provider queries. When omitted, topic-based multilingual queries are generated. */
  queries?: string[];
  language?: string;
  region?: string;
  targetUrl?: string;
  anchor?: string;
  description?: string;
  sources?: string[];
  manualUrls?: string[];
  manualText?: string;
  filters?: Record<string, unknown>;
  limits?: DiscoveryRunLimitsInput;
  dryRun?: boolean;
  respectRobots?: boolean;
}

export interface DiscoveryRunLimitsInput {
  maxUrls?: number;
  maxDomains?: number;
  maxQueries?: number;
  serpResultsPerQuery?: number;
  serpPage?: number;
  fetchTimeoutMs?: number;
  allowMultiplePagesPerDomain?: boolean;
  ahrefsLimit?: number;
  crawlerMaxDepth?: number;
  crawlerMaxPagesPerDomain?: number;
  crawlerDelayMs?: number;
}

export interface RunAhrefsDto {
  limit?: number;
  forceRefresh?: boolean;
}

export interface RejectDiscoveryCandidateDto {
  reason?: string;
}

export interface ExcludeDiscoveryCandidateDto {
  reason?: string;
  scope?: DiscoveryExclusionScope;
  projectId?: string;
  urlOnly?: boolean;
  expiresAt?: string | null;
}

export interface CreateDiscoveryExclusionDto {
  scope?: DiscoveryExclusionScope;
  projectId?: string;
  domain?: string;
  url?: string;
  reason: string;
  expiresAt?: string | null;
}

interface CollectedDiscoveryUrl {
  url: string;
  source: string;
}

interface DiscoveryRunLimits {
  maxUrls: number;
  maxDomains: number;
  maxQueries: number;
  serpResultsPerQuery: number;
  serpPage: number;
  fetchTimeoutMs: number;
  allowMultiplePagesPerDomain: boolean;
  ahrefsLimit: number;
  crawlerMaxDepth: number;
  crawlerMaxPagesPerDomain: number;
  crawlerDelayMs: number;
}

interface AhrefsRunSummary {
  selected: number;
  checked: number;
  cacheHits: number;
  apiRequests: number;
  apiTargets: number;
  apiUnitsUsed?: number;
  unitsUsageApiKey?: number;
  unitsLimitApiKey?: number | null;
  usageResetDate?: string;
  accepted: number;
  rejected: number;
  manualReview: number;
  intakeCreated: number;
  skipped: number;
}

interface AhrefsUsageSnapshot {
  unitsUsageApiKey: number;
  unitsLimitApiKey: number | null;
  usageResetDate?: string;
}

interface SourceStats {
  source: string;
  collected: number;
  errors: string[];
}

interface DiscoveryCapabilityCandidate {
  status: DiscoveryCandidateStatus;
  rejectionReason: string | null;
}

const RETRYABLE_DISCOVERY_STATUSES = new Set<DiscoveryCandidateStatus>([
  DiscoveryCandidateStatus.technical_rejected,
  DiscoveryCandidateStatus.index_rejected,
  DiscoveryCandidateStatus.manual_review,
  DiscoveryCandidateStatus.pending_ahrefs
]);
const NON_RETRYABLE_DISCOVERY_REASONS = new Set(["manual_reject", "ahrefs_filter_failed"]);
const AHREFS_ELIGIBLE_DISCOVERY_STATUS_LIST: DiscoveryCandidateStatus[] = [
  DiscoveryCandidateStatus.technical_passed,
  DiscoveryCandidateStatus.pending_ahrefs,
  DiscoveryCandidateStatus.ahrefs_checked
];
const AHREFS_ELIGIBLE_DISCOVERY_STATUSES = new Set(AHREFS_ELIGIBLE_DISCOVERY_STATUS_LIST);
const REPEATABLE_DISCOVERY_RUN_STATUSES = new Set<DiscoveryRunStatus>([
  DiscoveryRunStatus.completed,
  DiscoveryRunStatus.failed,
  DiscoveryRunStatus.cancelled
]);

@Injectable()
export class DiscoveryService {
  private readonly activeRunControllers = new Map<string, AbortController>();
  private readonly cancellationPollIntervalMs: number;

  constructor(
    private readonly prisma: PrismaService,
    private readonly sites: SitesService,
    private readonly config: ConfigService,
    private readonly permissionEvidence: SitePermissionEvidenceIntakeService,
    private readonly learning: SiteLearningService
  ) {
    this.cancellationPollIntervalMs = readConfigInteger(
      this.config.get?.<string>("DISCOVERY_CANCEL_POLL_INTERVAL_MS", "250"),
      250,
      100,
      2_000
    );
  }

  async listRuns() {
    const runs = await this.prisma.discoveryRun.findMany({
      orderBy: { createdAt: "desc" },
      take: 50,
      include: {
        _count: { select: { candidates: true } },
        project: { select: { id: true, number: true, targetUrl: true } },
        user: { select: { id: true, email: true } },
        candidates: { select: { status: true, rejectionReason: true } }
      }
    });
    return runs.map(({ candidates, ...run }) => this.withRunCapabilities(run, candidates));
  }

  async getRun(id: string) {
    const run = await this.prisma.discoveryRun.findUnique({
      where: { id },
      include: {
        project: { select: { id: true, number: true, targetUrl: true } },
        user: { select: { id: true, email: true } },
        candidates: { orderBy: [{ status: "asc" }, { domain: "asc" }] }
      }
    });
    if (!run) throw new NotFoundException("Discovery run not found");
    return this.withRunCapabilities(run, run.candidates);
  }

  async createRun(input: CreateDiscoveryRunDto, userId?: string) {
    const topics = normalizeTopics(input);
    if (!topics.length) throw new BadRequestException("At least one discovery topic is required");
    const manualUrls = parseAndValidateManualUrls(input);
    const language = input.language?.trim() || "en";
    const sources = normalizeSources(input.sources, manualUrls.length > 0);
    const limits = normalizeLimits(input.limits);
    const generatedQueries = normalizeExactQueries(input.queries) ?? buildDiscoverySearchQueries(topics, language);
    const create = async (
      db: PrismaService | Prisma.TransactionClient,
      projectContext?: Awaited<ReturnType<DiscoveryService["getProjectContext"]>>,
    ) => {
      const target = parseRequiredHttpUrl(input.targetUrl ?? projectContext?.targetUrl, "targetUrl");
      const run = await db.discoveryRun.create({
        data: {
          name: input.name?.trim() || topics.join(", ").slice(0, 120),
          status: DiscoveryRunStatus.draft,
          topics,
          language,
          region: input.region?.trim() || undefined,
          targetUrl: target,
          anchor: input.anchor?.trim() || projectContext?.anchor || undefined,
          description: input.description?.trim() || projectContext?.description || undefined,
          projectId: projectContext?.id,
          sources,
          manualUrls,
          generatedQueries,
          filters: (input.filters ?? {}) as Prisma.InputJsonValue,
          limits: limits as unknown as Prisma.InputJsonValue,
          dryRun: input.dryRun ?? true,
          respectRobots: input.respectRobots ?? true,
          stats: emptyStats() as Prisma.InputJsonValue,
          createdBy: userId
        }
      });
      return this.withRunCapabilities(run, []);
    };
    if (!input.projectId) return create(this.prisma);
    return this.prisma.$transaction(async (tx) => {
      await lockProjectLifecycle(tx, input.projectId!);
      return create(tx, await this.getProjectContext(input.projectId!, tx));
    });
  }

  async repeatRun(id: string, userId?: string) {
    const source = await this.prisma.discoveryRun.findUnique({ where: { id } });
    if (!source) throw new NotFoundException("Discovery run not found");
    if (!REPEATABLE_DISCOVERY_RUN_STATUSES.has(source.status)) {
      throw new BadRequestException("Only completed, failed, or cancelled discovery runs can be repeated");
    }

    const repeated = await this.prisma.discoveryRun.create({
      data: {
        name: repeatedRunName(source.name),
        status: DiscoveryRunStatus.draft,
        topics: source.topics,
        language: source.language,
        region: source.region,
        targetUrl: source.targetUrl,
        anchor: source.anchor,
        description: source.description,
        projectId: source.projectId,
        sources: source.sources,
        manualUrls: source.manualUrls,
        generatedQueries: source.generatedQueries,
        filters: source.filters === null ? undefined : source.filters as Prisma.InputJsonValue,
        limits: source.limits === null ? undefined : source.limits as Prisma.InputJsonValue,
        dryRun: source.dryRun,
        respectRobots: source.respectRobots,
        stats: { ...emptyStats(), repeatedFromRunId: source.id } as Prisma.InputJsonValue,
        createdBy: userId ?? source.createdBy ?? undefined
      }
    });
    return this.withRunCapabilities(repeated, []);
  }

  async startRun(id: string) {
    const run = await this.prisma.discoveryRun.findUnique({ where: { id } });
    if (!run) throw new NotFoundException("Discovery run not found");
    if (run.status === DiscoveryRunStatus.running) throw new BadRequestException("Discovery run is already running");
    if (run.status !== DiscoveryRunStatus.queued) {
      throw new BadRequestException(
        REPEATABLE_DISCOVERY_RUN_STATUSES.has(run.status)
          ? "Terminal discovery runs cannot be restarted in place; use the repeat endpoint"
          : "Discovery run must be queued before it can be started"
      );
    }

    const limits = readLimits(run.limits);
    const transition = await this.prisma.discoveryRun.updateMany({
      where: { id, status: DiscoveryRunStatus.queued },
      data: {
        status: DiscoveryRunStatus.running,
        error: null,
        startedAt: new Date(),
        completedAt: null,
        stats: resetRunStats(run.stats) as Prisma.InputJsonValue
      }
    });
    if (transition.count === 0) return this.getRun(id);

    const cancellation = this.beginRunCancellation(id);

    try {
      if (await this.isRunCancelled(id)) this.abortActiveRun(id);
      throwIfDiscoveryAborted(cancellation.signal);
      const { urls, sourceStats } = await this.collectRunUrls(run, limits, cancellation.signal);
      throwIfDiscoveryAborted(cancellation.signal);
      const collectionStats = await this.rebuildRunStats(run.id, sourceStats);
      throwIfDiscoveryAborted(cancellation.signal);
      await this.prisma.discoveryRun.updateMany({
        where: { id: run.id, status: DiscoveryRunStatus.running },
        data: { stats: collectionStats as unknown as Prisma.InputJsonValue }
      });
      if (await this.isRunCancelled(run.id)) return this.getRun(run.id);
      await this.processCollectedUrls(
        run.id,
        run.projectId,
        urls,
        limits,
        run.respectRobots,
        isPublicRegistrationExpansionRun(run.filters),
        cancellation.signal
      );
      if (await this.isRunCancelled(run.id)) return this.getRun(run.id);
      let ahrefsSummary: AhrefsRunSummary | undefined;
      let publicRegistrationPipeline: Record<string, unknown> | undefined;
      if (limits.ahrefsLimit > 0) {
        ahrefsSummary = await this.runAhrefsForRunInternal(run.id, { limit: limits.ahrefsLimit }, cancellation.signal);
      } else if (!run.dryRun) {
        await this.autoIntakeTechnicalPasses(run.id, cancellation.signal);
        publicRegistrationPipeline = await this.auditFreshPublicRegistrationCandidates(run.id, cancellation.signal);
      }
      if (await this.isRunCancelled(run.id)) return this.getRun(run.id);
      const rawStats = await this.rebuildRunStats(run.id, sourceStats, ahrefsSummary);
      const stats = publicRegistrationPipeline
        ? { ...rawStats, publicRegistrationPipeline }
        : rawStats;
      await this.prisma.discoveryRun.updateMany({
        where: { id, status: DiscoveryRunStatus.running },
        data: {
          status: DiscoveryRunStatus.completed,
          completedAt: new Date(),
          stats: stats as unknown as Prisma.InputJsonValue
        }
      });
      return this.getRun(id);
    } catch (error) {
      if (cancellation.signal.aborted || isDiscoveryAbortError(error) || await this.isRunCancelled(id)) return this.getRun(id);
      await this.prisma.discoveryRun.updateMany({
        where: { id, status: DiscoveryRunStatus.running },
        data: {
          status: DiscoveryRunStatus.failed,
          completedAt: new Date(),
          error: error instanceof Error ? error.message : "unknown_error"
        }
      });
      throw error;
    } finally {
      cancellation.dispose();
    }
  }

  async cancelRun(id: string) {
    await this.prisma.$transaction(async (tx) => {
      await lockDiscoveryRunLease(tx, id);
      const run = await tx.discoveryRun.findUnique({ where: { id } });
      if (!run) throw new NotFoundException("Discovery run not found");
      if (run.status !== DiscoveryRunStatus.queued && run.status !== DiscoveryRunStatus.running) {
        throw new BadRequestException("Only a queued or running discovery run can be cancelled");
      }
      return tx.discoveryRun.update({
        where: { id },
        data: {
          status: DiscoveryRunStatus.cancelled,
          completedAt: new Date()
        }
      });
    });
    this.abortActiveRun(id);
    return this.getRun(id);
  }

  async retryFailedRun(id: string) {
    const run = await this.prisma.discoveryRun.findUnique({ where: { id } });
    if (!run) throw new NotFoundException("Discovery run not found");
    if (run.status === DiscoveryRunStatus.running) throw new BadRequestException("Discovery run is already running");

    const candidates = await this.prisma.discoveryCandidate.findMany({
      where: {
        runId: id,
        status: {
          in: [
            DiscoveryCandidateStatus.technical_rejected,
            DiscoveryCandidateStatus.index_rejected,
            DiscoveryCandidateStatus.manual_review,
            DiscoveryCandidateStatus.pending_ahrefs
          ]
        },
        NOT: {
          rejectionReason: { in: ["manual_reject", "ahrefs_filter_failed"] }
        }
      },
      orderBy: [{ updatedAt: "asc" }, { domain: "asc" }],
      take: 100
    });

    if (!candidates.length && run.status === DiscoveryRunStatus.failed) return this.startRun(id);

    const transition = await this.prisma.discoveryRun.updateMany({
      where: { id, status: DiscoveryRunStatus.queued },
      data: { status: DiscoveryRunStatus.running, error: null, startedAt: new Date(), completedAt: null }
    });
    if (transition.count === 0) return { retried: 0, run: await this.getRun(id) };
    const cancellation = this.beginRunCancellation(id);

    try {
      if (await this.isRunCancelled(id)) this.abortActiveRun(id);
      throwIfDiscoveryAborted(cancellation.signal);
      const limits = readLimits(run.limits);
      let retried = 0;
      for (const candidate of candidates) {
        if (cancellation.signal.aborted || await this.isRunCancelled(id)) break;
        await this.recheckCandidateInternal(candidate.id, limits.fetchTimeoutMs, run.respectRobots, cancellation.signal);
        retried += 1;
      }

      if (await this.isRunCancelled(id)) return { retried, run: await this.getRun(id) };
      const stats = await this.rebuildRunStats(id);
      await this.prisma.discoveryRun.updateMany({
        where: { id, status: DiscoveryRunStatus.running },
        data: {
          status: DiscoveryRunStatus.completed,
          completedAt: new Date(),
          stats: stats as unknown as Prisma.InputJsonValue
        }
      });

      return { retried, run: await this.getRun(id) };
    } catch (error) {
      if (cancellation.signal.aborted || isDiscoveryAbortError(error) || await this.isRunCancelled(id)) {
        return { retried: 0, run: await this.getRun(id) };
      }
      await this.prisma.discoveryRun.updateMany({
        where: { id, status: DiscoveryRunStatus.running },
        data: {
          status: DiscoveryRunStatus.failed,
          completedAt: new Date(),
          error: error instanceof Error ? error.message : "unknown_error"
        }
      });
      throw error;
    } finally {
      cancellation.dispose();
    }
  }

  async runAhrefsForRun(id: string, input: RunAhrefsDto = {}, signal?: AbortSignal) {
    const validated = await this.validateAhrefsRequest(id, input);
    const summary = await this.runAhrefsForRunInternal(id, validated, signal);
    const stats = await this.rebuildRunStats(id, undefined, summary);
    throwIfDiscoveryAborted(signal);
    const updated = await this.prisma.discoveryRun.update({
      where: { id },
      data: { stats: stats as unknown as Prisma.InputJsonValue },
      include: { candidates: { orderBy: [{ status: "asc" }, { domain: "asc" }] } }
    });
    return { summary, run: updated };
  }

  async validateAhrefsRequest(id: string, input: RunAhrefsDto = {}) {
    const run = await this.prisma.discoveryRun.findUnique({ where: { id } });
    if (!run) throw new NotFoundException("Discovery run not found");
    const limits = readLimits(run.limits);
    return {
      limit: resolveAhrefsBudget(input.limit, limits.ahrefsLimit),
      forceRefresh: input.forceRefresh
    };
  }

  async runQueuedAhrefs(id: string, input: RunAhrefsDto = {}) {
    await this.assertRunExists(id);
    const transition = await this.prisma.discoveryRun.updateMany({
      where: { id, status: DiscoveryRunStatus.queued },
      data: { status: DiscoveryRunStatus.running, error: null, startedAt: new Date(), completedAt: null }
    });
    if (transition.count === 0) return { summary: undefined, run: await this.getRun(id) };
    const cancellation = this.beginRunCancellation(id);
    try {
      if (await this.isRunCancelled(id)) this.abortActiveRun(id);
      throwIfDiscoveryAborted(cancellation.signal);
      const result = await this.runAhrefsForRun(id, input, cancellation.signal);
      if (await this.isRunCancelled(id)) return result;
      await this.prisma.discoveryRun.updateMany({
        where: { id, status: DiscoveryRunStatus.running },
        data: { status: DiscoveryRunStatus.completed, completedAt: new Date() }
      });
      return { ...result, run: await this.getRun(id) };
    } catch (error) {
      if (cancellation.signal.aborted || isDiscoveryAbortError(error) || await this.isRunCancelled(id)) {
        return { summary: undefined, run: await this.getRun(id) };
      }
      await this.prisma.discoveryRun.updateMany({
        where: { id, status: DiscoveryRunStatus.running },
        data: {
          status: DiscoveryRunStatus.failed,
          completedAt: new Date(),
          error: error instanceof Error ? error.message : "unknown_error"
        }
      });
      throw error;
    } finally {
      cancellation.dispose();
    }
  }

  async listCandidates(runId: string, status?: string) {
    await this.assertRunExists(runId);
    return this.prisma.discoveryCandidate.findMany({
      where: {
        runId,
        status: status ? (status as DiscoveryCandidateStatus) : undefined
      },
      orderBy: [{ status: "asc" }, { domain: "asc" }]
    });
  }

  async getCandidate(id: string) {
    const candidate = await this.prisma.discoveryCandidate.findUnique({
      where: { id },
      include: { run: true, siteIntakeCandidate: true }
    });
    if (!candidate) throw new NotFoundException("Discovery candidate not found");
    return candidate;
  }

  async recheckCandidate(id: string) {
    const candidate = await this.prisma.discoveryCandidate.findUnique({ where: { id }, include: { run: true } });
    if (!candidate) throw new NotFoundException("Discovery candidate not found");
    this.assertManualCandidateMutationAllowed(candidate.run.status);
    const limits = readLimits(candidate.run.limits);
    const updated = await this.recheckCandidateInternal(id, limits.fetchTimeoutMs, candidate.run.respectRobots);
    await this.persistRunStats(candidate.runId);
    return updated;
  }

  async acceptCandidate(id: string, signal?: AbortSignal) {
    throwIfDiscoveryAborted(signal);
    const candidate = await this.prisma.discoveryCandidate.findUnique({ where: { id }, include: { run: true } });
    if (!candidate) throw new NotFoundException("Discovery candidate not found");
    if (!signal) this.assertManualCandidateMutationAllowed(candidate.run.status);
    if (!["technical_passed", "manual_review", "accepted", "pending_ahrefs", "ahrefs_checked"].includes(candidate.status)) {
      throw new BadRequestException(`Candidate with status ${candidate.status} cannot be accepted`);
    }

    // Keep the admission invariant even when a candidate is accepted through
    // the API after a run has completed. The early collection gate handles
    // the normal path; this prevents a manual/retry path from creating a
    // SiteIntakeCandidate for a topic, article, or public profile.
    if (isPublicRegistrationExpansionRun(candidate.run.filters)) {
      const routeGate = gatePublicRegistrationIntakeRoute(candidate.normalizedUrl);
      if (!routeGate.accepted) {
        throwIfDiscoveryAborted(signal);
        const updated = await this.prisma.discoveryCandidate.update({
          where: { id },
          data: {
            status: DiscoveryCandidateStatus.technical_rejected,
            stage: PUBLIC_REGISTRATION_INTAKE_ROUTE_GATE_STAGE,
            rejectionReason: routeGate.reason
          }
        });
        await this.persistRunStats(candidate.runId);
        return updated;
      }
    }

    throwIfDiscoveryAborted(signal);
    const intake = await this.sites.createSiteCandidateBatch({
      urls: [candidate.normalizedUrl],
      targetUrl: candidate.run.targetUrl,
      anchor: candidate.run.anchor ?? undefined,
      description: candidate.run.description ?? undefined,
      requestedTests: 10,
      source: `discovery:${candidate.runId}`
    });
    throwIfDiscoveryAborted(signal);
    const linked = intake.candidates.find((item) => item.domain === candidate.domain) ?? intake.candidates[0];
    if (linked) {
      throwIfDiscoveryAborted(signal);
      await this.prisma.siteIntakeCandidate.update({
        where: { id: linked.id },
        data: {
          analysis: withSiteCandidateAdmissionMetadata(linked.analysis, {
            siteUrl: linked.url,
            scenarioSchema: linked.draftSchema,
            discoveryEngine: candidate.engine
          }) as Prisma.InputJsonValue
        }
      });
      throwIfDiscoveryAborted(signal);
      await this.recordObservedPublicRegistrationEvidence(candidate.runId, candidate.run.createdBy, linked, signal);
    }

    throwIfDiscoveryAborted(signal);
    const updated = await this.prisma.discoveryCandidate.update({
      where: { id },
      data: {
        status: DiscoveryCandidateStatus.intake_created,
        stage: "intake",
        rejectionReason: null,
        siteIntakeCandidateId: linked?.id
      },
      include: { siteIntakeCandidate: true }
    });
    await this.persistRunStats(candidate.runId);
    return updated;
  }

  /**
   * A non-dry discovery run without an Ahrefs stage is an operational pool
   * expansion run. It should not stop at a list of URLs: accepted technical
   * candidates are handed to intake immediately, while each site still has to
   * pass registration, authenticated mapping, placement and public checks.
   */
  private async autoIntakeTechnicalPasses(runId: string, signal?: AbortSignal) {
    throwIfDiscoveryAborted(signal);
    const candidates = await this.prisma.discoveryCandidate.findMany({
      where: {
        runId,
        // CAPTCHA/anti-bot observations are an explicit operator decision.
        // They remain manual_review and can only enter intake through the
        // authenticated candidate acceptance endpoint.
        status: DiscoveryCandidateStatus.technical_passed
      },
      orderBy: [{ domain: "asc" }, { id: "asc" }],
      take: 500,
      select: { id: true }
    });
    for (const candidate of candidates) {
      throwIfDiscoveryAborted(signal);
      try {
        await this.acceptCandidate(candidate.id, signal);
      } catch (error) {
        if (signal?.aborted || isDiscoveryAbortError(error)) throw error;
        throwIfDiscoveryAborted(signal);
        await this.prisma.discoveryCandidate.update({
          where: { id: candidate.id },
          data: {
            status: DiscoveryCandidateStatus.manual_review,
            stage: "intake",
            rejectionReason: "automatic_intake_failed"
          }
        });
      }
    }
  }

  /**
   * A discovery hit is only a seed.  Directly after intake, audit that one
   * bounded run with the exact family observers, then give only proven
   * contracts a fresh read-only preflight.  This is deliberately before the
   * account/CAPTCHA/placement scheduler: it never fills forms or creates a
   * job, and an unavailable browser must not make the discovery run fail.
   */
  private async auditFreshPublicRegistrationCandidates(runId: string, signal?: AbortSignal): Promise<Record<string, unknown>> {
    throwIfDiscoveryAborted(signal);
    if (!readConfigBoolean(this.config.get<string>("PUBLIC_REGISTRATION_DISCOVERY_CONTRACT_AUDIT_ENABLED"), true)) {
      return { enabled: false };
    }
    const maxCandidates = readConfigInteger(
      this.config.get<string>("PUBLIC_REGISTRATION_DISCOVERY_CONTRACT_AUDIT_MAX_CANDIDATES"),
      100,
      1,
      500
    );
    const concurrency = readConfigInteger(
      this.config.get<string>("PUBLIC_REGISTRATION_DISCOVERY_CONTRACT_AUDIT_CONCURRENCY"),
      2,
      1,
      4
    );
    const timeoutMs = readConfigInteger(
      this.config.get<string>("PUBLIC_REGISTRATION_DISCOVERY_CONTRACT_AUDIT_TIMEOUT_MS"),
      12_000,
      5_000,
      30_000
    );
    const settleMs = readConfigInteger(
      this.config.get<string>("PUBLIC_REGISTRATION_DISCOVERY_CONTRACT_AUDIT_SETTLE_MS"),
      750,
      0,
      3_000
    );

    try {
      const routeResolution = await this.resolveFreshRegistrationRoutes(runId, {
        maxCandidates: Math.min(maxCandidates, readConfigInteger(
          this.config.get<string>("PUBLIC_REGISTRATION_DISCOVERY_ROUTE_RESOLUTION_MAX_CANDIDATES"),
          20,
          1,
          100
        )),
        concurrency,
        timeoutMs,
        settleMs
      }, signal);
      throwIfDiscoveryAborted(signal);
      const audit = await auditDiscoveryRunRegistrationContracts(this.prisma, {
        runId,
        execute: true,
        maxCandidates,
        concurrency,
        timeoutMs,
        settleMs,
        signal
      });
      throwIfDiscoveryAborted(signal);
      const afterAudit = await this.loadRunIntakeCandidates(runId);
      const exact = afterAudit.filter((candidate) => hasExactRegistrationContract(candidate.analysis));
      await this.appendContractAuditObservations(runId, afterAudit, audit, signal);
      const disposition = planPublicRegistrationContractDisposition(audit.candidateOutcomes);
      const retirement = await this.retireFinalContractAuditFailures(disposition.retirements, signal);

      let preflight: { requested: number; checked: number; viable: number; byStage: Record<string, number>; error?: string } = {
        requested: 0,
        checked: 0,
        viable: 0,
        byStage: {}
      };
      if (exact.length) {
        const selectedExact = exact.slice(0, 25);
        const stageGroups = new Map<number, typeof exact>();
        for (const candidate of selectedExact) {
          const stage = candidateLearningStage(candidate);
          const group = stageGroups.get(stage) ?? [];
          group.push(candidate);
          stageGroups.set(stage, group);
        }
        const candidateIds = selectedExact.map((candidate) => candidate.id);
        try {
          for (const [stage, candidates] of stageGroups) {
            throwIfDiscoveryAborted(signal);
            const ids = candidates.slice(0, 25).map((candidate) => candidate.id);
            const result = await this.learning.preflight({
              stage,
              limit: ids.length,
              candidateIds: ids,
              exactFamilyReadOnly: true
            });
            throwIfDiscoveryAborted(signal);
            preflight.requested += ids.length;
            preflight.checked += result.checked;
            preflight.viable += result.candidates.filter((entry) => entry.status === "viable").length;
            preflight.byStage[String(stage)] = result.checked;
          }
        } catch (error) {
          if (signal?.aborted || isDiscoveryAbortError(error)) throw error;
          preflight = {
            ...preflight,
            error: safePipelineError(error)
          };
        }
        const afterPreflight = await this.loadRunIntakeCandidates(runId, candidateIds);
        await this.appendPreflightObservations(runId, afterPreflight, signal);
        // Fresh exact evidence is what makes public-registration permission
        // meaningful. Re-evaluate it only after the read-only preflight.
        for (const candidate of afterPreflight) {
          throwIfDiscoveryAborted(signal);
          await this.recordObservedPublicRegistrationEvidence(runId, null, candidate, signal);
        }
      }

      return {
        enabled: true,
        routeResolution,
        audit: {
          planned: audit.pool.planned,
          loaded: audit.pool.linkedAddedLoaded,
          persistedContracts: Object.values(audit.families).reduce((sum, family) => sum + (family?.persisted ?? 0), 0),
          families: Object.fromEntries(Object.entries(audit.families).map(([family, report]) => [family, {
            prepared: report?.prepared ?? 0,
            persisted: report?.persisted ?? 0,
            reasons: report?.reasons ?? {}
          }]))
        },
        disposition: {
          finalFailures: disposition.retirements.length,
          excluded: retirement.excluded,
          retryable: disposition.retryable,
          exactContracts: disposition.exactContracts
        },
        exactContracts: exact.length,
        preflight
      };
    } catch (error) {
      if (signal?.aborted || isDiscoveryAbortError(error)) throw error;
      return { enabled: true, error: safePipelineError(error) };
    }
  }

  private async loadRunIntakeCandidates(runId: string, onlyIds?: string[]) {
    return this.prisma.siteIntakeCandidate.findMany({
      where: {
        status: "added",
        ...(onlyIds?.length ? { id: { in: onlyIds } } : {}),
        discoveryCandidates: { some: { runId } }
      },
      select: {
        id: true,
        siteId: true,
        domain: true,
        url: true,
        analysis: true,
        updatedAt: true,
        draftSchema: true,
        scenario: { select: { schema: true } }
      }
    });
  }

  /**
   * A negative exact-contract conclusion removes only that candidate from the
   * operational pool. Immutable audit observations remain the source of
   * evidence; transient outcomes never reach this method.
   */
  private async retireFinalContractAuditFailures(
    retirements: Array<{ candidateId: string; reason: string }>,
    signal?: AbortSignal
  ) {
    let excluded = 0;
    for (const retirement of retirements) {
      throwIfDiscoveryAborted(signal);
      const update = await this.prisma.siteIntakeCandidate.updateMany({
        where: { id: retirement.candidateId, status: "added" },
        data: { status: "invalid", testStatus: "failed", reason: retirement.reason }
      });
      excluded += update.count;
    }
    return { excluded };
  }

  private async resolveFreshRegistrationRoutes(
    runId: string,
    options: { maxCandidates: number; concurrency: number; timeoutMs: number; settleMs: number },
    signal?: AbortSignal
  ) {
    throwIfDiscoveryAborted(signal);
    const candidates = (await this.loadRunIntakeCandidates(runId))
      .filter((candidate) => !hasExactRegistrationContract(candidate.analysis))
      .slice(0, options.maxCandidates);
    if (!candidates.length) return { attempted: 0, resolved: 0 };
    let resolver: Awaited<ReturnType<typeof createBrowserDiscoveryRegistrationRouteResolver>>;
    try {
      throwIfDiscoveryAborted(signal);
      resolver = await createBrowserDiscoveryRegistrationRouteResolver({
        timeoutMs: options.timeoutMs,
        settleMs: options.settleMs,
        maxEntryLinksToFetch: 8
      });
    } catch (error) {
      if (signal?.aborted || isDiscoveryAbortError(error)) throw error;
      // Route observation is an accelerator, not a prerequisite for the
      // exact contract audit below.  A transient browser startup failure must
      // leave that audit running for the same discovery batch.
      return { attempted: candidates.length, resolved: 0, error: safePipelineError(error) };
    }
    let resolved = 0;
    let errors = 0;
    try {
      throwIfDiscoveryAborted(signal);
      for (let offset = 0; offset < candidates.length; offset += options.concurrency) {
        throwIfDiscoveryAborted(signal);
        const group = candidates.slice(offset, offset + options.concurrency);
        const outcomes = await Promise.allSettled(group.map(async (candidate) => {
          throwIfDiscoveryAborted(signal);
          const result = await raceDiscoveryCancellation(
            resolver.resolve({ candidateUrl: candidate.url, analysis: candidate.analysis }),
            signal
          );
          if (!result.mergedAnalysis || !result.resolution) return false;
          throwIfDiscoveryAborted(signal);
          const update = await this.prisma.siteIntakeCandidate.updateMany({
            where: { id: candidate.id, status: "added", updatedAt: candidate.updatedAt },
            data: { analysis: result.mergedAnalysis as Prisma.InputJsonValue }
          });
          if (update.count !== 1) return false;
          throwIfDiscoveryAborted(signal);
          await this.prisma.siteObservation.create({
            data: buildSiteObservationAppendData({
              siteId: candidate.siteId,
              candidateId: candidate.id,
              stage: "discovery_registration_route_resolution",
              outcome: "same_host_registration_route_observed",
              analyzerVersion: result.resolution.analyzer,
              sourceUrl: candidate.url,
              finalUrl: result.resolution.registrationUrl,
              facts: { discoveryRunId: runId, resolution: result.resolution }
            })
          });
          return true;
        }));
        throwIfDiscoveryAborted(signal);
        for (const outcome of outcomes) {
          if (outcome.status === "fulfilled" && outcome.value) resolved += 1;
          if (outcome.status === "rejected") errors += 1;
        }
      }
    } finally {
      try {
        await resolver.close();
      } catch {
        // The persisted route evidence is already complete.  Do not discard
        // it or prevent the downstream audit if browser cleanup fails.
      }
    }
    return { attempted: candidates.length, resolved, ...(errors ? { errors } : {}) };
  }

  private async appendContractAuditObservations(
    runId: string,
    candidates: Array<{ id: string; siteId: string | null; url: string; analysis: Prisma.JsonValue | null }>,
    audit: Awaited<ReturnType<typeof auditDiscoveryRunRegistrationContracts>>,
    signal?: AbortSignal
  ) {
    const families = Object.fromEntries(Object.entries(audit.families).map(([family, report]) => [family, {
      prepared: report?.prepared ?? 0,
      persisted: report?.persisted ?? 0,
      reasons: report?.reasons ?? {}
    }]));
    throwIfDiscoveryAborted(signal);
    await this.prisma.siteObservation.createMany({
      data: candidates.map((candidate) => buildSiteObservationAppendData({
        siteId: candidate.siteId,
        candidateId: candidate.id,
        stage: "discovery_exact_contract_audit",
        outcome: hasExactRegistrationContract(candidate.analysis) ? "exact_contract_proved" : "exact_contract_not_proved",
        analyzerVersion: "discovery-contract-audit-v1",
        sourceUrl: candidate.url,
        facts: { discoveryRunId: runId, auditFamilies: families }
      }))
    });
  }

  private async appendPreflightObservations(
    runId: string,
    candidates: Array<{ id: string; siteId: string | null; url: string; analysis: Prisma.JsonValue | null }>,
    signal?: AbortSignal
  ) {
    const records = candidates.flatMap((candidate) => {
      const preflight = jsonRecord(jsonRecord(candidate.analysis)?.learningPreflight);
      const status = stringValue(preflight?.status);
      if (!status) return [];
      return [buildSiteObservationAppendData({
        siteId: candidate.siteId,
        candidateId: candidate.id,
        stage: "discovery_exact_contract_preflight",
        outcome: status,
        reason: stringValue(preflight?.reason),
        observedAt: stringValue(preflight?.checkedAt) ?? undefined,
        analyzerVersion: `learning-preflight-v${numberValue(preflight?.strategyVersion) ?? 1}`,
        sourceUrl: candidate.url,
        finalUrl: stringValue(preflight?.entryUrl),
        facts: { discoveryRunId: runId, signals: jsonArray(preflight?.signals) }
      })];
    });
    throwIfDiscoveryAborted(signal);
    if (records.length) await this.prisma.siteObservation.createMany({ data: records });
  }

  private async recordObservedPublicRegistrationEvidence(
    runId: string,
    userId: string | null,
    linked: { id: string; siteId: string | null; domain: string; url: string; analysis: Prisma.JsonValue | null },
    signal?: AbortSignal
  ) {
    throwIfDiscoveryAborted(signal);
    if (!linked.siteId) return;
    const site = await this.prisma.site.findUnique({
      where: { id: linked.siteId },
      select: {
        id: true,
        domain: true,
        permissionSource: true,
        permissionEvidence: {
          where: { revokedAt: null },
          select: { id: true }
        }
      }
    });
    if (!site) return;
    const planned = planPublicRegistrationPermissionBackfill([{
      id: linked.id,
      domain: linked.domain,
      url: linked.url,
      analysis: linked.analysis,
      site
    }]);
    if (!planned.entries.length) return;
    throwIfDiscoveryAborted(signal);
    await this.permissionEvidence.intake({
      source: `discovery-public-registration:${runId}`,
      apply: true,
      entries: planned.entries.map((entry) => ({
        domain: entry.domain,
        evidenceType: entry.evidenceType,
        evidenceReference: entry.evidenceReference,
        note: entry.note
      }))
    }, userId ?? undefined);
  }

  async rejectCandidate(id: string, input: RejectDiscoveryCandidateDto = {}) {
    const candidate = await this.prisma.discoveryCandidate.findUnique({ where: { id }, include: { run: { select: { status: true } } } });
    if (!candidate) throw new NotFoundException("Discovery candidate not found");
    this.assertManualCandidateMutationAllowed(candidate.run.status);
    const updated = await this.prisma.discoveryCandidate.update({
      where: { id },
      data: {
        status: DiscoveryCandidateStatus.rejected,
        stage: "manual_review",
        rejectionReason: input.reason?.trim() || "manual_reject"
      }
    });
    await this.persistRunStats(candidate.runId);
    return updated;
  }

  async excludeCandidate(id: string, input: ExcludeDiscoveryCandidateDto = {}, userId?: string) {
    const candidate = await this.prisma.discoveryCandidate.findUnique({ where: { id }, include: { run: { select: { status: true } } } });
    if (!candidate) throw new NotFoundException("Discovery candidate not found");
    this.assertManualCandidateMutationAllowed(candidate.run.status);
    const scope = input.scope ?? (input.projectId ? DiscoveryExclusionScope.project : DiscoveryExclusionScope.global);
    if (scope === DiscoveryExclusionScope.project && !input.projectId) throw new BadRequestException("projectId is required for project-scoped exclusions");
    const exclusion = await this.prisma.discoveryExclusion.create({
      data: {
        scope,
        projectId: scope === DiscoveryExclusionScope.project ? input.projectId : undefined,
        domain: input.urlOnly ? undefined : candidate.domain,
        url: candidate.normalizedUrl,
        reason: input.reason?.trim() || "manual_reject",
        sourceCandidateId: candidate.id,
        expiresAt: parseOptionalDate(input.expiresAt),
        createdBy: userId
      }
    });
    const updated = await this.prisma.discoveryCandidate.update({
      where: { id },
      data: {
        status: DiscoveryCandidateStatus.excluded,
        stage: "exclusion",
        rejectionReason: exclusion.reason
      }
    });
    await this.persistRunStats(candidate.runId);
    return { exclusion, candidate: updated };
  }

  listExclusions() {
    return this.prisma.discoveryExclusion.findMany({
      orderBy: { createdAt: "desc" },
      take: 200,
      include: {
        user: { select: { id: true, email: true } },
        sourceCandidate: { select: { id: true, domain: true, normalizedUrl: true, status: true } }
      }
    });
  }

  async createExclusion(input: CreateDiscoveryExclusionDto, userId?: string) {
    if (!input.reason?.trim()) throw new BadRequestException("reason is required");
    let url: string | undefined;
    let domain = input.domain ? normalizePublicDiscoveryExclusionDomain(input.domain) : undefined;
    if (input.url) {
      try {
        const normalized = normalizeDiscoveryUrl(input.url);
        const urlDomain = normalizePublicDiscoveryExclusionDomain(normalized.domain);
        if (domain && domain !== urlDomain) throw new BadRequestException("domain must match the exclusion URL host");
        url = normalized.url;
        domain = domain ?? urlDomain;
      } catch (error) {
        if (error instanceof BadRequestException) throw error;
        throw new BadRequestException(error instanceof Error ? error.message : "url must be a public HTTP(S) URL");
      }
    }
    if (!domain && !url) throw new BadRequestException("domain or url is required");
    const scope = input.scope ?? (input.projectId ? DiscoveryExclusionScope.project : DiscoveryExclusionScope.global);
    if (scope === DiscoveryExclusionScope.project && !input.projectId) throw new BadRequestException("projectId is required for project-scoped exclusions");

    return this.prisma.discoveryExclusion.create({
      data: {
        scope,
        projectId: scope === DiscoveryExclusionScope.project ? input.projectId : undefined,
        domain,
        url,
        reason: input.reason.trim(),
        expiresAt: parseOptionalDate(input.expiresAt),
        createdBy: userId
      }
    });
  }

  async updateExclusion(id: string, input: Partial<CreateDiscoveryExclusionDto>) {
    const existing = await this.prisma.discoveryExclusion.findUnique({ where: { id } });
    if (!existing) throw new NotFoundException("Discovery exclusion not found");
    return this.prisma.discoveryExclusion.update({
      where: { id },
      data: {
        reason: input.reason?.trim(),
        expiresAt: input.expiresAt === undefined ? undefined : parseOptionalDate(input.expiresAt)
      }
    });
  }

  async deleteExclusion(id: string) {
    const existing = await this.prisma.discoveryExclusion.findUnique({ where: { id } });
    if (!existing) throw new NotFoundException("Discovery exclusion not found");
    await this.prisma.discoveryExclusion.delete({ where: { id } });
    return { deleted: true };
  }

  async exportCsv(runId: string) {
    const candidates = await this.listCandidates(runId);
    const rows = [
      [
        "url",
        "normalizedUrl",
        "domain",
        "source",
        "status",
        "stage",
        "engine",
        "rejectionReason",
        "httpStatus",
        "domainRating",
        "urlRating",
        "organicTraffic",
        "refDomains",
        "backlinks",
        "topCountry",
        "siteIntakeCandidateId",
        "title"
      ],
      ...candidates.map((candidate) => {
        const ahrefs = readAhrefsMetrics(candidate.ahrefsMetrics);
        return [
          candidate.url,
          candidate.normalizedUrl,
          candidate.domain,
          candidate.source,
          candidate.status,
          candidate.stage,
          candidate.engine ?? "",
          candidate.rejectionReason ?? "",
          candidate.httpStatus?.toString() ?? "",
          formatMetric(ahrefs?.domainRating),
          formatMetric(ahrefs?.urlRating),
          formatMetric(ahrefs?.organicTraffic),
          formatMetric(ahrefs?.refDomains),
          formatMetric(ahrefs?.backlinks),
          ahrefs?.topCountry ?? "",
          candidate.siteIntakeCandidateId ?? "",
          candidate.title ?? ""
        ];
      })
    ];
    return rows.map((row) => row.map(escapeCsvCell).join(",")).join("\n");
  }

  async exportXlsx(runId: string) {
    const run = await this.getRun(runId);
    const workbook = new ExcelJS.Workbook();
    workbook.creator = "VeriFlow Platform";
    workbook.created = new Date();

    const summary = workbook.addWorksheet("Summary");
    summary.columns = [
      { header: "Field", key: "field", width: 28 },
      { header: "Value", key: "value", width: 80 }
    ];
    summary.addRows([
      { field: "Run", value: run.name },
      { field: "Status", value: run.status },
      { field: "Topics", value: run.topics.join(", ") },
      { field: "Project", value: run.project ? `${run.project.number} (${run.project.targetUrl})` : "" },
      { field: "Target URL", value: run.targetUrl },
      { field: "Sources", value: run.sources.join(", ") },
      { field: "Generated at", value: new Date().toISOString() },
      { field: "Stats", value: JSON.stringify(run.stats ?? {}) }
    ]);
    summary.getRow(1).font = { bold: true };

    const sheet = workbook.addWorksheet("Candidates");
    sheet.columns = [
      { header: "URL", key: "url", width: 64 },
      { header: "Normalized URL", key: "normalizedUrl", width: 64 },
      { header: "Domain", key: "domain", width: 28 },
      { header: "Source", key: "source", width: 16 },
      { header: "Status", key: "status", width: 20 },
      { header: "Stage", key: "stage", width: 20 },
      { header: "Engine", key: "engine", width: 24 },
      { header: "Reason", key: "rejectionReason", width: 32 },
      { header: "HTTP", key: "httpStatus", width: 10 },
      { header: "DR", key: "domainRating", width: 10 },
      { header: "UR", key: "urlRating", width: 10 },
      { header: "Organic traffic", key: "organicTraffic", width: 18 },
      { header: "Ref domains", key: "refDomains", width: 14 },
      { header: "Backlinks", key: "backlinks", width: 14 },
      { header: "Top country", key: "topCountry", width: 14 },
      { header: "Intake candidate ID", key: "siteIntakeCandidateId", width: 28 },
      { header: "Title", key: "title", width: 48 },
      { header: "Indexability", key: "indexability", width: 64 },
      { header: "Signals", key: "technicalSignals", width: 64 }
    ];
    sheet.addRows(
      run.candidates.map((candidate) => {
        const ahrefs = readAhrefsMetrics(candidate.ahrefsMetrics);
        return {
          url: candidate.url,
          normalizedUrl: candidate.normalizedUrl,
          domain: candidate.domain,
          source: candidate.source,
          status: candidate.status,
          stage: candidate.stage,
          engine: candidate.engine ?? "",
          rejectionReason: candidate.rejectionReason ?? "",
          httpStatus: candidate.httpStatus ?? "",
          domainRating: ahrefs?.domainRating ?? "",
          urlRating: ahrefs?.urlRating ?? "",
          organicTraffic: ahrefs?.organicTraffic ?? "",
          refDomains: ahrefs?.refDomains ?? "",
          backlinks: ahrefs?.backlinks ?? "",
          topCountry: ahrefs?.topCountry ?? "",
          siteIntakeCandidateId: candidate.siteIntakeCandidateId ?? "",
          title: candidate.title ?? "",
          indexability: JSON.stringify(candidate.indexability ?? {}),
          technicalSignals: JSON.stringify(candidate.technicalSignals ?? {})
        };
      })
    );
    sheet.getRow(1).font = { bold: true };

    return workbook.xlsx.writeBuffer();
  }

  private async collectRunUrls(run: {
    id: string;
    manualUrls: string[];
    sources: string[];
    generatedQueries: string[];
    language: string;
    region: string | null;
    respectRobots: boolean;
  }, limits: DiscoveryRunLimits, signal?: AbortSignal) {
    const urls: CollectedDiscoveryUrl[] = [];
    const sourceStats: SourceStats[] = [];

    if (run.sources.includes("manual")) {
      urls.push(...run.manualUrls.map((url) => ({ url, source: "manual" })));
      sourceStats.push({ source: "manual", collected: run.manualUrls.length, errors: [] });
    }

    if (run.sources.includes("serpapi")) {
      const serp = await this.collectSerpApiUrls(run, limits, signal);
      urls.push(...serp.urls);
      sourceStats.push(serp.stats);
    }

    if (run.sources.includes("serper")) {
      const serper = await this.collectSerperUrls(run, limits, signal);
      urls.push(...serper.urls);
      sourceStats.push(serper.stats);
    }

    if (run.sources.includes("crawler")) {
      const crawler = await crawlDiscoverySeeds({
        seeds: run.manualUrls,
        maxDepth: limits.crawlerMaxDepth,
        maxPagesPerDomain: limits.crawlerMaxPagesPerDomain,
        maxUrls: limits.maxUrls,
        delayMs: limits.crawlerDelayMs,
        timeoutMs: limits.fetchTimeoutMs,
        respectRobots: run.respectRobots
      }, {
        fetchText: (url, timeoutMs, maxBytes, requestSignal) => safeDiscoveryFetchText({ url, timeoutMs, maxBytes, signal: requestSignal }),
        isCancelled: () => this.isRunCancelled(run.id),
        signal
      });
      urls.push(...crawler.urls.map((url) => ({ url, source: "crawler" })));
      sourceStats.push({ source: "crawler", collected: crawler.urls.length, errors: crawler.errors });
    }

    return {
      urls: urls.slice(0, limits.maxUrls),
      sourceStats
    };
  }

  private async collectSerpApiUrls(
    run: { generatedQueries: string[]; language: string; region: string | null },
    limits: DiscoveryRunLimits,
    signal?: AbortSignal
  ): Promise<{ urls: CollectedDiscoveryUrl[]; stats: SourceStats }> {
    const apiKey = this.config.get<string>("SERPAPI_KEY");
    const stats: SourceStats = { source: "serpapi", collected: 0, errors: [] };
    if (!apiKey) {
      stats.errors.push("SERPAPI_KEY is not configured");
      return { urls: [], stats };
    }

    const urls: CollectedDiscoveryUrl[] = [];
    for (const query of run.generatedQueries.slice(0, limits.maxQueries)) {
      throwIfDiscoveryAborted(signal);
      try {
        const endpoint = new URL("https://serpapi.com/search.json");
        endpoint.searchParams.set("engine", "google");
        endpoint.searchParams.set("q", query);
        endpoint.searchParams.set("num", String(limits.serpResultsPerQuery));
        if (limits.serpPage > 1) endpoint.searchParams.set("start", String((limits.serpPage - 1) * limits.serpResultsPerQuery));
        endpoint.searchParams.set("api_key", apiKey);
        endpoint.searchParams.set("hl", run.language);
        if (run.region) endpoint.searchParams.set("gl", run.region.toLowerCase());
        const response = await fetchRetryable({
          request: () => fetchWithTimeout(endpoint.toString(), limits.fetchTimeoutMs, {}, signal),
          signal
        });
        if (!response.ok) {
          await response.body?.cancel().catch(() => undefined);
          stats.errors.push(`${query}: ${response.status}`);
          continue;
        }
        const payload = (await response.json()) as { organic_results?: Array<{ link?: string }> };
        const links = (payload.organic_results ?? []).map((result) => result.link).filter((link): link is string => Boolean(link));
        urls.push(...links.map((url) => ({ url, source: "serpapi" })));
        stats.collected += links.length;
      } catch (error) {
        if (signal?.aborted || isDiscoveryAbortError(error)) throw error;
        stats.errors.push(`${query}: ${error instanceof Error ? error.message : "unknown_error"}`);
      }
    }

    return { urls, stats };
  }

  private async collectSerperUrls(
    run: { generatedQueries: string[]; language: string; region: string | null },
    limits: DiscoveryRunLimits,
    signal?: AbortSignal
  ): Promise<{ urls: CollectedDiscoveryUrl[]; stats: SourceStats }> {
    const apiKey = this.config.get<string>("SERPER_API_KEY")?.trim();
    const stats: SourceStats = { source: "serper", collected: 0, errors: [] };
    if (!apiKey) {
      stats.errors.push("SERPER_API_KEY is not configured");
      return { urls: [], stats };
    }

    const urls: CollectedDiscoveryUrl[] = [];
    for (const query of run.generatedQueries.slice(0, limits.maxQueries)) {
      throwIfDiscoveryAborted(signal);
      try {
        const requestBody = JSON.stringify(buildSerperSearchRequest({
          query,
          language: run.language,
          region: run.region,
          results: limits.serpResultsPerQuery,
          page: limits.serpPage
        }));
        const response = await fetchRetryable({
          request: () => fetchWithTimeout("https://google.serper.dev/search", limits.fetchTimeoutMs, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "x-api-key": apiKey,
              "x-idempotency-key": requestFingerprint("serper", requestBody)
            },
            body: requestBody
          }, signal),
          signal
        });
        if (!response.ok) {
          await response.body?.cancel().catch(() => undefined);
          stats.errors.push(`${query}: ${response.status}`);
          continue;
        }
        const links = readSerperOrganicLinks((await response.json()) as SerperSearchResponse);
        urls.push(...links.map((url) => ({ url, source: "serper" })));
        stats.collected += links.length;
      } catch (error) {
        if (signal?.aborted || isDiscoveryAbortError(error)) throw error;
        stats.errors.push(`${query}: ${error instanceof Error ? error.message : "unknown_error"}`);
      }
    }

    return { urls, stats };
  }

  private async processCollectedUrls(
    runId: string,
    projectId: string | null,
    urls: CollectedDiscoveryUrl[],
    limits: DiscoveryRunLimits,
    respectRobots: boolean,
    strictPublicRegistrationRoutes = false,
    signal?: AbortSignal
  ) {
    const seenUrls = new Set<string>();
    const seenDomains = new Set<string>();
    let checkedDomains = 0;

    for (const item of urls) {
      if (signal?.aborted || await this.isRunCancelled(runId)) break;
      let normalized: ReturnType<typeof normalizeDiscoveryUrl>;
      try {
        normalized = normalizeDiscoveryUrl(item.url);
      } catch {
        continue;
      }
      if (seenUrls.has(normalized.url)) continue;
      seenUrls.add(normalized.url);

      // Public-registration expansion must begin at a real account-entry
      // route.  This happens before domain limiting and before any fetch, so
      // an article/profile result cannot consume the domain slot or reach
      // SiteIntakeCandidate creation later in the run.
      if (strictPublicRegistrationRoutes) {
        const routeGate = gatePublicRegistrationIntakeRoute(normalized.url);
        if (!routeGate.accepted) {
          await this.upsertCandidate(runId, item, normalized, {
            status: DiscoveryCandidateStatus.technical_rejected,
            stage: PUBLIC_REGISTRATION_INTAKE_ROUTE_GATE_STAGE,
            rejectionReason: routeGate.reason
          });
          continue;
        }
      }

      if (!limits.allowMultiplePagesPerDomain && seenDomains.has(normalized.domain)) {
        await this.upsertCandidate(runId, item, normalized, {
          status: DiscoveryCandidateStatus.duplicate,
          stage: "dedupe",
          rejectionReason: "duplicate_domain_in_run"
        });
        continue;
      }

      if (!seenDomains.has(normalized.domain)) checkedDomains += 1;
      if (checkedDomains > limits.maxDomains) break;
      seenDomains.add(normalized.domain);

      const duplicateReason = await this.findDuplicateReason(normalized.domain);
      if (duplicateReason) {
        await this.upsertCandidate(runId, item, normalized, {
          status: DiscoveryCandidateStatus.duplicate,
          stage: "precheck",
          rejectionReason: duplicateReason
        });
        continue;
      }

      const exclusion = await this.findActiveExclusion(normalized.domain, normalized.url, projectId);
      if (exclusion) {
        await this.upsertCandidate(runId, item, normalized, {
          status: DiscoveryCandidateStatus.excluded,
          stage: "precheck",
          rejectionReason: exclusion.reason
        });
        continue;
      }

      const candidate = await this.upsertCandidate(runId, item, normalized, {
        status: DiscoveryCandidateStatus.found,
        stage: "found"
      });
      const assessment = await this.fetchAndAssessCandidate(normalized.url, limits.fetchTimeoutMs, respectRobots, signal);
      throwIfDiscoveryAborted(signal);
      await this.prisma.discoveryCandidate.update({
        where: { id: candidate.id },
        data: {
          status: assessment.status as DiscoveryCandidateStatus,
          stage: assessment.stage,
          engine: assessment.engine,
          title: assessment.title,
          httpStatus: assessment.httpStatus,
          fetchedUrl: assessment.fetchedUrl,
          rejectionReason: assessment.rejectionReason,
          technicalSignals: assessment.technicalSignals as unknown as Prisma.InputJsonValue,
          indexability: assessment.indexability as unknown as Prisma.InputJsonValue
        }
      });
    }
  }

  private async runAhrefsForRunInternal(
    runId: string,
    input: { limit: number; forceRefresh?: boolean },
    signal?: AbortSignal
  ): Promise<AhrefsRunSummary> {
    throwIfDiscoveryAborted(signal);
    const apiKey = this.config.get<string>("AHREFS_API_KEY")?.trim();
    if (!apiKey) throw new BadRequestException("AHREFS_API_KEY is not configured");

    const run = await this.prisma.discoveryRun.findUnique({ where: { id: runId } });
    if (!run) throw new NotFoundException("Discovery run not found");

    const candidates = await this.prisma.discoveryCandidate.findMany({
      where: {
        runId,
        status: { in: AHREFS_ELIGIBLE_DISCOVERY_STATUS_LIST }
      },
      orderBy: [{ updatedAt: "asc" }, { domain: "asc" }],
      take: input.limit
    });

    const summary: AhrefsRunSummary = {
      selected: candidates.length,
      checked: 0,
      cacheHits: 0,
      apiRequests: 0,
      apiTargets: 0,
      accepted: 0,
      rejected: 0,
      manualReview: 0,
      intakeCreated: 0,
      skipped: 0
    };
    if (!candidates.length) return summary;

    throwIfDiscoveryAborted(signal);
    await this.prisma.discoveryCandidate.updateMany({
      where: {
        id: { in: candidates.map((candidate) => candidate.id) },
        status: { in: AHREFS_ELIGIBLE_DISCOVERY_STATUS_LIST }
      },
      data: { status: DiscoveryCandidateStatus.pending_ahrefs, stage: "ahrefs" }
    });

    const usageBefore = await this.fetchAhrefsUsage(apiKey, signal).catch((error) => {
      if (signal?.aborted || isDiscoveryAbortError(error)) throw error;
      return undefined;
    });
    const metricsResult = await this.getAhrefsMetricsForCandidates({
      candidates,
      apiKey,
      country: run.region,
      forceRefresh: input.forceRefresh,
      signal
    });
    const metricsByCandidateId = metricsResult.metricsByCandidateId;
    summary.apiRequests = metricsResult.apiRequests;
    summary.apiTargets = metricsResult.apiTargets;
    const usageAfter = metricsResult.apiRequests > 0 ? await this.fetchAhrefsUsage(apiKey, signal).catch((error) => {
      if (signal?.aborted || isDiscoveryAbortError(error)) throw error;
      return undefined;
    }) : usageBefore;
    if (usageBefore && usageAfter) summary.apiUnitsUsed = Math.max(0, usageAfter.unitsUsageApiKey - usageBefore.unitsUsageApiKey);
    if (usageAfter) {
      summary.unitsUsageApiKey = usageAfter.unitsUsageApiKey;
      summary.unitsLimitApiKey = usageAfter.unitsLimitApiKey;
      summary.usageResetDate = usageAfter.usageResetDate;
    }
    const seoFilters = readAhrefsSeoFilters(run.filters);

    for (const candidate of candidates) {
      if (signal?.aborted || await this.isRunCancelled(runId)) {
        summary.skipped += 1;
        continue;
      }
      const metrics = metricsByCandidateId.get(candidate.id);
      if (!metrics) {
        throwIfDiscoveryAborted(signal);
        const transition = await this.prisma.discoveryCandidate.updateMany({
          where: { id: candidate.id, status: DiscoveryCandidateStatus.pending_ahrefs },
          data: {
            status: DiscoveryCandidateStatus.manual_review,
            stage: "ahrefs",
            rejectionReason: "ahrefs_unavailable"
          }
        });
        if (transition.count === 0) summary.skipped += 1;
        else summary.manualReview += 1;
        continue;
      }

      const decision = evaluateAhrefsSeoFilters(metrics, seoFilters);
      if (decision.status === "accepted") {
        throwIfDiscoveryAborted(signal);
        const transition = await this.prisma.discoveryCandidate.updateMany({
          where: { id: candidate.id, status: DiscoveryCandidateStatus.pending_ahrefs },
          data: {
            status: DiscoveryCandidateStatus.accepted,
            stage: "ahrefs",
            rejectionReason: null,
            ahrefsMetrics: metrics as unknown as Prisma.InputJsonValue
          }
        });
        if (transition.count === 0) {
          summary.skipped += 1;
          continue;
        }
        summary.checked += 1;
        if (metrics.cacheHit) summary.cacheHits += 1;
        summary.accepted += 1;
        if (!run.dryRun) {
          await this.acceptCandidate(candidate.id, signal);
          summary.intakeCreated += 1;
        }
        continue;
      }

      if (decision.status === "rejected") {
        throwIfDiscoveryAborted(signal);
        const transition = await this.prisma.discoveryCandidate.updateMany({
          where: { id: candidate.id, status: DiscoveryCandidateStatus.pending_ahrefs },
          data: {
            status: DiscoveryCandidateStatus.rejected,
            stage: "ahrefs",
            rejectionReason: decision.reason ?? "ahrefs_filter_failed",
            ahrefsMetrics: {
              ...metrics,
              seoFailed: decision.failed
            } as unknown as Prisma.InputJsonValue
          }
        });
        if (transition.count === 0) {
          summary.skipped += 1;
          continue;
        }
        summary.checked += 1;
        if (metrics.cacheHit) summary.cacheHits += 1;
        summary.rejected += 1;
        throwIfDiscoveryAborted(signal);
        await this.createCandidateExclusionFromAhrefs(candidate.id, candidate.domain, candidate.normalizedUrl, decision.reason ?? "ahrefs_filter_failed");
        continue;
      }

      throwIfDiscoveryAborted(signal);
      const transition = await this.prisma.discoveryCandidate.updateMany({
        where: { id: candidate.id, status: DiscoveryCandidateStatus.pending_ahrefs },
        data: {
          status: DiscoveryCandidateStatus.manual_review,
          stage: "ahrefs",
          rejectionReason: decision.reason ?? "ahrefs_manual_review",
          ahrefsMetrics: {
            ...metrics,
            seoFailed: decision.failed
          } as unknown as Prisma.InputJsonValue
        }
      });
      if (transition.count === 0) {
        summary.skipped += 1;
        continue;
      }
      summary.checked += 1;
      if (metrics.cacheHit) summary.cacheHits += 1;
      summary.manualReview += 1;
    }

    return summary;
  }

  private async getAhrefsMetricsForCandidates(input: {
    candidates: Array<{ id: string; domain: string; normalizedUrl: string }>;
    apiKey: string;
    country?: string | null;
    forceRefresh?: boolean;
    signal?: AbortSignal;
  }) {
    const metricsByCandidateId = new Map<string, AhrefsMetrics>();
    const now = new Date();
    const missed: Array<{ id: string; domain: string; normalizedUrl: string }> = [];

    for (const candidate of input.candidates) {
      throwIfDiscoveryAborted(input.signal);
      const cache = input.forceRefresh
        ? null
        : await this.prisma.ahrefsMetricCache.findUnique({
            where: {
              provider_domain_url: {
                provider: "ahrefs",
                domain: candidate.domain,
                url: candidate.normalizedUrl
              }
            }
          });
      if (cache && cache.expiresAt > now) {
        metricsByCandidateId.set(candidate.id, { ...(cache.metrics as unknown as AhrefsMetrics), cacheHit: true });
        continue;
      }
      missed.push(candidate);
    }

    if (!missed.length) return { metricsByCandidateId, apiRequests: 0, apiTargets: 0 };

    const expiresAt = new Date(now.getTime() + getAhrefsCacheTtlDays(this.config) * 24 * 60 * 60 * 1000);
    let apiRequests = 0;

    for (let offset = 0; offset < missed.length; offset += 100) {
      throwIfDiscoveryAborted(input.signal);
      const chunk = missed.slice(offset, offset + 100);
      const batch = await this.fetchAhrefsBatch({
        apiKey: input.apiKey,
        urls: chunk.map((candidate) => candidate.normalizedUrl),
        country: input.country,
        signal: input.signal
      });
      apiRequests += batch.attempts;
      const responseTargets = batch.targets;

      for (const [index, candidate] of chunk.entries()) {
        throwIfDiscoveryAborted(input.signal);
        const raw = responseTargets[index];
        if (!raw) continue;
        const metrics = normalizeAhrefsMetrics(raw, now);
        metricsByCandidateId.set(candidate.id, metrics);
        throwIfDiscoveryAborted(input.signal);
        await this.prisma.ahrefsMetricCache.upsert({
          where: {
            provider_domain_url: {
              provider: "ahrefs",
              domain: candidate.domain,
              url: candidate.normalizedUrl
            }
          },
          update: {
            metrics: metrics as unknown as Prisma.InputJsonValue,
            fetchedAt: now,
            expiresAt
          },
          create: {
            provider: "ahrefs",
            domain: candidate.domain,
            url: candidate.normalizedUrl,
            metrics: metrics as unknown as Prisma.InputJsonValue,
            fetchedAt: now,
            expiresAt
          }
        });
      }
    }

    return { metricsByCandidateId, apiRequests, apiTargets: missed.length };
  }

  private async fetchAhrefsBatch(input: {
    apiKey: string;
    urls: string[];
    country?: string | null;
    signal?: AbortSignal;
  }): Promise<{ targets: Array<Record<string, unknown>>; attempts: number }> {
    const requestBody = JSON.stringify(buildAhrefsBatchRequest({ urls: input.urls, country: input.country }));
    let attempts = 0;
    const response = await fetchRetryable({
      request: () => fetchWithTimeout("https://api.ahrefs.com/v3/batch-analysis/batch-analysis", 30_000, {
        method: "POST",
        headers: {
          authorization: `Bearer ${input.apiKey}`,
          accept: "application/json",
          "content-type": "application/json",
          "x-idempotency-key": requestFingerprint("ahrefs", requestBody)
        },
        body: requestBody
      }, input.signal),
      signal: input.signal,
      attempts: getAhrefsRetryAttempts(this.config),
      onAttempt: () => { attempts += 1; }
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new BadRequestException(`Ahrefs API request failed with HTTP ${response.status}`);
    }
    const payload = (await response.json()) as { targets?: Array<Record<string, unknown>> };
    return { targets: payload.targets ?? [], attempts };
  }

  private async fetchAhrefsUsage(apiKey: string, signal?: AbortSignal): Promise<AhrefsUsageSnapshot | undefined> {
    const response = await fetchRetryable({
      request: () => fetchWithTimeout("https://api.ahrefs.com/v3/subscription-info/limits-and-usage?output=json", 10_000, {
        headers: {
          authorization: `Bearer ${apiKey}`,
          accept: "application/json"
        }
      }, signal),
      signal,
      attempts: getAhrefsRetryAttempts(this.config)
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      return undefined;
    }
    const payload = (await response.json()) as { limits_and_usage?: Record<string, unknown> };
    const usage = payload.limits_and_usage;
    const unitsUsageApiKey = readFiniteNumber(usage?.units_usage_api_key);
    if (unitsUsageApiKey === undefined) return undefined;
    const rawLimit = usage?.units_limit_api_key;
    return {
      unitsUsageApiKey,
      unitsLimitApiKey: rawLimit === null ? null : readFiniteNumber(rawLimit) ?? null,
      usageResetDate: typeof usage?.usage_reset_date === "string" ? usage.usage_reset_date : undefined
    };
  }

  private async createCandidateExclusionFromAhrefs(candidateId: string, domain: string, normalizedUrl: string, reason: string) {
    await this.prisma.discoveryExclusion.create({
      data: {
        scope: DiscoveryExclusionScope.global,
        domain,
        url: normalizedUrl,
        reason,
        sourceCandidateId: candidateId,
        expiresAt: new Date(Date.now() + getDiscoveryExclusionTtlDays(this.config) * 24 * 60 * 60 * 1000)
      }
    });
  }

  private async recheckCandidateInternal(id: string, timeoutMs: number, respectRobots: boolean, signal?: AbortSignal) {
    throwIfDiscoveryAborted(signal);
    const candidate = await this.prisma.discoveryCandidate.findUnique({ where: { id } });
    if (!candidate) throw new NotFoundException("Discovery candidate not found");
    const normalized = normalizeDiscoveryUrl(candidate.normalizedUrl);

    const duplicateReason = await this.findDuplicateReason(normalized.domain);
    if (duplicateReason) {
      return this.prisma.discoveryCandidate.update({
        where: { id },
        data: {
          domain: normalized.domain,
          normalizedUrl: normalized.url,
          status: DiscoveryCandidateStatus.duplicate,
          stage: "precheck",
          rejectionReason: duplicateReason,
          ahrefsMetrics: Prisma.JsonNull
        }
      });
    }

    const run = await this.prisma.discoveryRun.findUnique({ where: { id: candidate.runId }, select: { projectId: true } });
    const exclusion = await this.findActiveExclusion(normalized.domain, normalized.url, run?.projectId ?? null);
    if (exclusion) {
      return this.prisma.discoveryCandidate.update({
        where: { id },
        data: {
          domain: normalized.domain,
          normalizedUrl: normalized.url,
          status: DiscoveryCandidateStatus.excluded,
          stage: "precheck",
          rejectionReason: exclusion.reason,
          ahrefsMetrics: Prisma.JsonNull
        }
      });
    }

    await this.prisma.discoveryCandidate.update({
      where: { id },
      data: {
        status: DiscoveryCandidateStatus.found,
        stage: "recheck",
        rejectionReason: null,
        ahrefsMetrics: Prisma.JsonNull
      }
    });

    const assessment = await this.fetchAndAssessCandidate(normalized.url, timeoutMs, respectRobots, signal);
    throwIfDiscoveryAborted(signal);
    return this.prisma.discoveryCandidate.update({
      where: { id },
      data: {
        domain: normalized.domain,
        normalizedUrl: normalized.url,
        status: assessment.status as DiscoveryCandidateStatus,
        stage: assessment.stage,
        engine: assessment.engine,
        title: assessment.title,
        httpStatus: assessment.httpStatus,
        fetchedUrl: assessment.fetchedUrl,
        rejectionReason: assessment.rejectionReason,
        technicalSignals: assessment.technicalSignals as unknown as Prisma.InputJsonValue,
        indexability: assessment.indexability as unknown as Prisma.InputJsonValue
      }
    });
  }

  private async fetchAndAssessCandidate(
    normalizedUrl: string,
    timeoutMs: number,
    respectRobots: boolean,
    signal?: AbortSignal
  ): Promise<DiscoveryAssessment & { httpStatus?: number; fetchedUrl?: string }> {
    try {
      const response = await safeDiscoveryFetchText({
        url: normalizedUrl,
        timeoutMs,
        maxBytes: 800_000,
        maxRedirects: 5,
        signal
      });
      const contentType = discoveryHeader(response.headers, "content-type");
      const xRobotsTag = discoveryHeader(response.headers, "x-robots-tag");
      if (response.status < 200 || response.status >= 300) {
        return technicalUnavailable(response.status, response.url, contentType);
      }
      if (contentType && !contentType.toLowerCase().includes("html")) {
        return technicalUnavailable(response.status, response.url, contentType, "technical_unavailable");
      }
      const html = response.body;
      const robotsBlocked = respectRobots ? await this.isRobotsBlocked(response.url, timeoutMs, signal) : false;
      const assessment = assessDiscoveryCandidate({
        url: response.url,
        html,
        contentType,
        xRobotsTag,
        robotsBlocked
      });
      return {
        ...assessment,
        httpStatus: response.status,
        fetchedUrl: response.url
      };
    } catch (error) {
      if (signal?.aborted || isDiscoveryAbortError(error)) throw error;
      return {
        ...technicalUnavailable(undefined, normalizedUrl, undefined, "technical_unavailable"),
        technicalSignals: {
          contentType: undefined,
          htmlBytes: 0,
          engine: "unknown",
          registrationSignal: false,
          replySignal: false,
          commentSignal: false,
          profileSignal: false,
          closedSignal: false,
          captchaSignal: false,
          botChallengeSignal: false
        },
        indexability: {
          noindexMeta: false,
          xRobotsNoindex: false,
          canonicalDifferentDomain: false,
          robotsBlocked: false
        },
        rejectionReason: error instanceof Error && error.name === "AbortError" ? "technical_unavailable" : "technical_unavailable"
      };
    }
  }

  private async isRobotsBlocked(url: string, timeoutMs: number, signal?: AbortSignal) {
    try {
      const target = new URL(url);
      const robotsUrl = new URL("/robots.txt", target.origin).toString();
      const response = await safeDiscoveryFetchText({
        url: robotsUrl,
        timeoutMs: Math.min(timeoutMs, 4000),
        maxBytes: 256_000,
        maxRedirects: 5,
        headers: { accept: "text/plain,*/*;q=0.1" },
        signal
      });
      if (response.status < 200 || response.status >= 300) return false;
      return robotsTxtDisallows(response.body, url);
    } catch (error) {
      if (signal?.aborted || isDiscoveryAbortError(error)) throw error;
      return false;
    }
  }

  private async findDuplicateReason(domain: string) {
    const [site, intake] = await Promise.all([
      this.prisma.site.findUnique({ where: { domain }, select: { id: true } }),
      this.prisma.siteIntakeCandidate.findFirst({ where: { domain }, select: { id: true } })
    ]);
    if (site) return "duplicate_existing_site";
    if (intake) return "duplicate_existing_intake_candidate";
    return undefined;
  }

  private findActiveExclusion(domain: string, normalizedUrl: string, projectId?: string | null) {
    const scopeFilter = projectId
      ? {
          OR: [{ scope: DiscoveryExclusionScope.global }, { scope: DiscoveryExclusionScope.project, projectId }]
        }
      : { scope: DiscoveryExclusionScope.global };

    return this.prisma.discoveryExclusion.findFirst({
      where: {
        AND: [
          scopeFilter,
          { OR: [{ domain }, { url: normalizedUrl }] },
          { OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }] }
        ]
      }
    });
  }

  private upsertCandidate(
    runId: string,
    item: CollectedDiscoveryUrl,
    normalized: ReturnType<typeof normalizeDiscoveryUrl>,
    data: {
      status: DiscoveryCandidateStatus;
      stage: string;
      rejectionReason?: string;
    }
  ) {
    return this.prisma.discoveryCandidate.upsert({
      where: {
        runId_normalizedUrl: {
          runId,
          normalizedUrl: normalized.url
        }
      },
      update: {
        source: item.source,
        status: data.status,
        stage: data.stage,
        rejectionReason: data.rejectionReason
      },
      create: {
        runId,
        url: item.url,
        normalizedUrl: normalized.url,
        domain: normalized.domain,
        source: item.source,
        status: data.status,
        stage: data.stage,
        rejectionReason: data.rejectionReason
      }
    });
  }

  private withRunCapabilities<T extends { status: DiscoveryRunStatus }>(run: T, candidates: DiscoveryCapabilityCandidate[]) {
    let retryableCount = 0;
    let ahrefsEligibleCount = 0;
    for (const candidate of candidates) {
      if (
        RETRYABLE_DISCOVERY_STATUSES.has(candidate.status) &&
        !NON_RETRYABLE_DISCOVERY_REASONS.has(candidate.rejectionReason ?? "")
      ) {
        retryableCount += 1;
      }
      if (AHREFS_ELIGIBLE_DISCOVERY_STATUSES.has(candidate.status)) ahrefsEligibleCount += 1;
    }

    return {
      ...run,
      capabilities: {
        canStart: run.status === DiscoveryRunStatus.draft,
        canRepeat: REPEATABLE_DISCOVERY_RUN_STATUSES.has(run.status),
        canCancel: run.status === DiscoveryRunStatus.queued || run.status === DiscoveryRunStatus.running,
        retryableCount,
        ahrefsEligibleCount,
        exportableCount: candidates.length
      }
    };
  }

  private assertManualCandidateMutationAllowed(status: DiscoveryRunStatus) {
    if (status === DiscoveryRunStatus.queued || status === DiscoveryRunStatus.running) {
      throw new ConflictException("Discovery candidates cannot be changed while the run is queued or running");
    }
  }

  private async persistRunStats(runId: string) {
    await this.prisma.$transaction(async (tx) => {
      await lockDiscoveryRunLease(tx, runId);
      const stats = await this.rebuildRunStats(runId, undefined, undefined, tx);
      await tx.discoveryRun.update({
        where: { id: runId },
        data: { stats: stats as unknown as Prisma.InputJsonValue }
      });
    });
  }

  private async rebuildRunStats(
    runId: string,
    sourceStats?: SourceStats[],
    ahrefsSummary?: AhrefsRunSummary,
    client: Pick<Prisma.TransactionClient, "discoveryCandidate" | "discoveryRun"> = this.prisma
  ) {
    const [candidates, run] = await Promise.all([
      client.discoveryCandidate.findMany({
        where: { runId },
        select: { status: true, source: true, rejectionReason: true }
      }),
      client.discoveryRun.findUnique({ where: { id: runId }, select: { stats: true } })
    ]);
    const byStatus: Record<string, number> = {};
    const byReason: Record<string, number> = {};
    const bySource: Record<string, number> = {};
    for (const candidate of candidates) {
      byStatus[candidate.status] = (byStatus[candidate.status] ?? 0) + 1;
      bySource[candidate.source] = (bySource[candidate.source] ?? 0) + 1;
      if (candidate.rejectionReason) byReason[candidate.rejectionReason] = (byReason[candidate.rejectionReason] ?? 0) + 1;
    }
    const existing = readRecordValue(run?.stats);
    return {
      ...existing,
      totalCandidates: candidates.length,
      byStatus,
      byReason,
      bySource,
      sources: sourceStats ?? readSourceStats(existing.sources),
      ...(ahrefsSummary ? { ahrefs: ahrefsSummary } : {})
    };
  }

  private async isRunCancelled(runId: string) {
    const run = await this.prisma.discoveryRun.findUnique({ where: { id: runId }, select: { status: true } });
    return run?.status === DiscoveryRunStatus.cancelled;
  }

  private beginRunCancellation(runId: string) {
    const existing = this.activeRunControllers.get(runId);
    if (existing) return {
      signal: existing.signal,
      dispose: () => undefined
    };

    const controller = new AbortController();
    this.activeRunControllers.set(runId, controller);
    let polling = false;
    const poll = async () => {
      if (polling || controller.signal.aborted) return;
      polling = true;
      try {
        if (await this.isRunCancelled(runId)) controller.abort();
      } catch {
        // A transient database error must not be interpreted as cancellation.
        // The normal run path remains bounded by its provider timeouts and will
        // surface database failures independently.
      } finally {
        polling = false;
      }
    };
    const timer = setInterval(() => void poll(), this.cancellationPollIntervalMs);
    timer.unref?.();
    void poll();

    return {
      signal: controller.signal,
      dispose: () => {
        clearInterval(timer);
        if (this.activeRunControllers.get(runId) === controller) this.activeRunControllers.delete(runId);
      }
    };
  }

  private abortActiveRun(runId: string) {
    this.activeRunControllers.get(runId)?.abort();
  }

  private async assertRunExists(runId: string) {
    const run = await this.prisma.discoveryRun.findUnique({ where: { id: runId }, select: { id: true } });
    if (!run) throw new NotFoundException("Discovery run not found");
  }

  private async getProjectContext(projectId: string, db: PrismaService | Prisma.TransactionClient = this.prisma) {
    const project = await db.project.findUnique({
      where: { id: projectId },
      include: { targetLinks: { orderBy: [{ position: "asc" }, { id: "asc" }], take: 1 } }
    });
    if (!project) throw new NotFoundException("Project not found");
    const primaryTarget = project.targetLinks[0];
    return {
      id: project.id,
      number: project.number,
      targetUrl: primaryTarget?.url ?? project.targetUrl,
      anchor: primaryTarget?.anchor ?? undefined,
      description: primaryTarget?.description ?? undefined
    };
  }
}

export function resolveAhrefsBudget(requestedLimit: unknown, configuredLimit: unknown): number {
  const requested = requestedLimit === undefined || requestedLimit === null || requestedLimit === ""
    ? undefined
    : Number(requestedLimit);
  const configured = Number(configuredLimit);
  const budget = requested ?? configured;
  if (!Number.isInteger(budget) || budget < 1 || budget > 100) {
    throw new BadRequestException("An explicit Ahrefs budget from 1 to 100 targets is required");
  }
  if (Number.isInteger(configured) && configured > 0 && budget > configured) {
    throw new BadRequestException(`Ahrefs request exceeds the run budget of ${configured} targets`);
  }
  return budget;
}

function normalizeTopics(input: CreateDiscoveryRunDto) {
  return Array.from(new Set([...(input.topics ?? []), input.topic ?? ""].map((topic) => topic.trim()).filter(Boolean)));
}

function normalizeExactQueries(input: string[] | undefined) {
  if (input === undefined) return undefined;
  if (!Array.isArray(input)) throw new BadRequestException("queries must be an array of strings");
  const queries = Array.from(new Set(input.map((query) => {
    if (typeof query !== "string") throw new BadRequestException("queries must contain strings");
    const value = query.trim();
    if (!value) throw new BadRequestException("queries cannot contain blank values");
    if (value.length > 500) throw new BadRequestException("Each discovery query cannot exceed 500 characters");
    return value;
  })));
  if (!queries.length) throw new BadRequestException("queries cannot be empty");
  if (queries.length > 50) throw new BadRequestException("queries cannot contain more than 50 values");
  return queries;
}

function normalizeSources(input: string[] | undefined, hasManualUrls: boolean) {
  const sources = Array.from(new Set((input?.length ? input : hasManualUrls ? ["manual"] : ["serper"]).map((source) => source.trim().toLowerCase()).filter(Boolean)));
  if (hasManualUrls && !sources.includes("manual")) sources.unshift("manual");
  const supported = new Set(["manual", "serpapi", "serper", "crawler"]);
  const unsupported = sources.filter((source) => !supported.has(source));
  if (unsupported.length) throw new BadRequestException(`Unsupported discovery sources: ${unsupported.join(", ")}`);
  return sources;
}

function parseAndValidateManualUrls(input: CreateDiscoveryRunDto) {
  return parseDiscoveryUrlList(input).map((raw) => {
    try {
      return normalizeDiscoveryUrl(raw).url;
    } catch {
      throw new BadRequestException(`Invalid manual URL: ${raw}`);
    }
  });
}

function normalizeLimits(input: DiscoveryRunLimitsInput | undefined): DiscoveryRunLimits {
  const maxUrls = clampInteger(input?.maxUrls, 100, 1, 500);
  return {
    maxUrls,
    maxDomains: clampInteger(input?.maxDomains, maxUrls, 1, 500),
    maxQueries: clampInteger(input?.maxQueries, 5, 1, 50),
    serpResultsPerQuery: clampInteger(input?.serpResultsPerQuery, 10, 1, 100),
    serpPage: clampInteger(input?.serpPage, 1, 1, 100),
    fetchTimeoutMs: clampInteger(input?.fetchTimeoutMs, 8000, 1000, 30000),
    allowMultiplePagesPerDomain: input?.allowMultiplePagesPerDomain ?? false,
    ahrefsLimit: clampInteger(input?.ahrefsLimit, 0, 0, 500),
    crawlerMaxDepth: clampInteger(input?.crawlerMaxDepth, 1, 0, 3),
    crawlerMaxPagesPerDomain: clampInteger(input?.crawlerMaxPagesPerDomain, 10, 1, 100),
    crawlerDelayMs: clampInteger(input?.crawlerDelayMs, 500, 0, 10_000)
  };
}

function readLimits(input: Prisma.JsonValue | null): DiscoveryRunLimits {
  if (!input || typeof input !== "object" || Array.isArray(input)) return normalizeLimits(undefined);
  return normalizeLimits(input as DiscoveryRunLimitsInput);
}

function clampInteger(input: unknown, fallback: number, min: number, max: number) {
  if (input === undefined || input === null || input === "") return fallback;
  const value = Number(input);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new BadRequestException(`Limit must be an integer from ${min} to ${max}`);
  }
  return value;
}

function parseRequiredHttpUrl(input: string | undefined, field: string) {
  if (!input) throw new BadRequestException(`${field} is required`);
  try {
    return normalizeDiscoveryUrl(input).url;
  } catch {
    throw new BadRequestException(`${field} must include http:// or https://`);
  }
}

function parseOptionalDate(input: string | null | undefined): Date | null | undefined {
  if (input === undefined) return undefined;
  if (input === null || input === "") return null;
  const date = new Date(input);
  if (Number.isNaN(date.getTime())) throw new BadRequestException("expiresAt must be a valid date");
  return date;
}

export function normalizePublicDiscoveryExclusionDomain(input: string): string {
  const value = input.trim();
  if (!value || value.includes("://")) throw new BadRequestException("domain must be a public hostname without a protocol");
  if (value.includes("*")) throw new BadRequestException("domain wildcards are not allowed");
  try {
    const parsed = new URL(`https://${value}`);
    if (
      parsed.username || parsed.password || parsed.port || parsed.search || parsed.hash ||
      (parsed.pathname !== "/" && parsed.pathname !== "")
    ) {
      throw new BadRequestException("domain must contain only a public hostname");
    }
    const hostname = parsed.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase();
    const ipKind = isIP(hostname);
    if (!ipKind && !hostname.includes(".")) {
      throw new BadRequestException("domain must be a public hostname");
    }
    if (!ipKind) {
      const labels = hostname.split(".");
      if (
        hostname.length > 253 ||
        labels.some((label) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))
      ) {
        throw new BadRequestException("domain must be a valid public hostname");
      }
    }
    const hostForUrl = hostname.includes(":") ? `[${hostname}]` : hostname;
    const normalized = normalizeDiscoveryUrl(`https://${hostForUrl}/`);
    return normalized.domain.replace(/\.$/, "");
  } catch (error) {
    if (error instanceof BadRequestException) throw error;
    throw new BadRequestException(error instanceof Error ? error.message : "domain must be a public hostname");
  }
}

function emptyStats() {
  return {
    totalCandidates: 0,
    byStatus: {},
    byReason: {},
    bySource: {},
    sources: []
  };
}

function resetRunStats(input: unknown) {
  const repeatedFromRunId = readRecordValue(input).repeatedFromRunId;
  return {
    ...emptyStats(),
    ...(typeof repeatedFromRunId === "string" ? { repeatedFromRunId } : {})
  };
}

function repeatedRunName(name: string) {
  const suffix = " (repeat)";
  return `${name.slice(0, Math.max(0, 120 - suffix.length))}${suffix}`;
}

function readRecordValue(input: unknown): Record<string, unknown> {
  if (!input || typeof input !== "object" || Array.isArray(input)) return {};
  return input as Record<string, unknown>;
}

function isPublicRegistrationExpansionRun(filters: Prisma.JsonValue | null) {
  return readRecordValue(filters).purpose === "public_registration_expansion";
}

function readSourceStats(input: unknown): SourceStats[] {
  if (!Array.isArray(input)) return [];
  return input.flatMap((item) => {
    const record = readRecordValue(item);
    if (typeof record.source !== "string") return [];
    return [
      {
        source: record.source,
        collected: readFiniteNumber(record.collected) ?? 0,
        errors: Array.isArray(record.errors) ? record.errors.map(String) : []
      }
    ];
  });
}

function readFiniteNumber(input: unknown): number | undefined {
  const value = Number(input);
  return Number.isFinite(value) ? value : undefined;
}

function getAhrefsCacheTtlDays(config: ConfigService) {
  const value = Number(config.get<string>("AHREFS_CACHE_TTL_DAYS", "30"));
  return Number.isFinite(value) && value > 0 ? value : 30;
}

function getAhrefsRetryAttempts(config: ConfigService) {
  const value = Number(config.get?.<string>("DISCOVERY_AHREFS_RETRY_ATTEMPTS", "3") ?? 3);
  if (!Number.isInteger(value)) return 3;
  return Math.max(1, Math.min(3, value));
}

function getDiscoveryExclusionTtlDays(config: ConfigService) {
  const value = Number(config.get<string>("DISCOVERY_EXCLUSION_TTL_DAYS", "30"));
  return Number.isFinite(value) && value > 0 ? value : 30;
}

function readConfigBoolean(input: string | undefined, fallback: boolean) {
  const value = input?.trim().toLowerCase();
  if (!value) return fallback;
  if (["1", "true", "yes", "on"].includes(value)) return true;
  if (["0", "false", "no", "off"].includes(value)) return false;
  return fallback;
}

function readConfigInteger(input: string | undefined, fallback: number, min: number, max: number) {
  const value = Number(input ?? fallback);
  return Number.isInteger(value) && value >= min && value <= max ? value : fallback;
}

function hasExactRegistrationContract(analysis: unknown) {
  const map = jsonRecord(jsonRecord(analysis)?.registrationMap);
  if (!map) return false;
  return [
    "extendedRegistration",
    "genericExactRegistration",
    "bbpressRegistration",
    "mybbDiscuzRegistration",
    "phpbbXenforoRegistration",
    "smfDleRegistration",
    "ossnSocialEngineRegistration"
  ].some((key) => jsonRecord(map[key]) !== null);
}

function jsonRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function jsonArray(value: unknown) {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];
}

function stringValue(value: unknown) {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function numberValue(value: unknown) {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function safePipelineError(error: unknown) {
  return (error instanceof Error ? error.message : String(error))
    .replace(/https?:\/\/[^\s)]+/gi, "<url>")
    .replace(/\s+/g, " ")
    .slice(0, 240);
}

function technicalUnavailable(httpStatus: number | undefined, fetchedUrl: string, contentType?: string | null, reason = "technical_unavailable") {
  return {
    status: "technical_rejected" as const,
    stage: "technical_filter",
    engine: "unknown",
    httpStatus,
    fetchedUrl,
    rejectionReason: reason,
    technicalSignals: {
      contentType: contentType ?? undefined,
      htmlBytes: 0,
      engine: "unknown",
      registrationSignal: false,
      replySignal: false,
      commentSignal: false,
      profileSignal: false,
      closedSignal: false,
      captchaSignal: false,
      botChallengeSignal: false
    },
    indexability: {
      noindexMeta: false,
      xRobotsNoindex: false,
      canonicalDifferentDomain: false,
      robotsBlocked: false
    }
  };
}

function discoveryHeader(headers: Record<string, string | string[] | undefined>, name: string) {
  const value = headers[name.toLowerCase()];
  return Array.isArray(value) ? value[0] : value;
}

async function fetchWithTimeout(url: string, timeoutMs: number, options: RequestInit = {}, signal?: AbortSignal) {
  throwIfDiscoveryAborted(signal);
  const controller = new AbortController();
  let timeout: NodeJS.Timeout | undefined;
  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    if (timeout) clearTimeout(timeout);
    signal?.removeEventListener("abort", abortFromRun);
  };
  const abortFromRun = () => {
    controller.abort();
    cleanup();
  };
  signal?.addEventListener("abort", abortFromRun, { once: true });
  if (signal?.aborted) abortFromRun();
  timeout = setTimeout(() => {
    controller.abort();
    cleanup();
  }, timeoutMs);
  try {
    const headers = new Headers(options.headers);
    if (!headers.has("user-agent")) headers.set("user-agent", "VeriFlowDiscovery/0.1 (+https://veriflow.local)");
    const response = await fetch(url, {
      ...options,
      redirect: "follow",
      signal: controller.signal,
      headers
    });
    if (!response.body) {
      cleanup();
      return response;
    }
    const reader = response.body.getReader();
    const body = new ReadableStream<Uint8Array>({
      async pull(streamController) {
        try {
          const chunk = await reader.read();
          if (chunk.done) {
            cleanup();
            streamController.close();
          } else {
            streamController.enqueue(chunk.value);
          }
        } catch (error) {
          cleanup();
          streamController.error(signal?.aborted ? discoveryAbortError() : error);
        }
      },
      async cancel(reason) {
        cleanup();
        await reader.cancel(reason).catch(() => undefined);
      }
    });
    return new Response(body, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers
    });
  } catch (error) {
    cleanup();
    if (signal?.aborted) throw discoveryAbortError();
    throw error;
  }
}

export async function fetchRetryable(input: {
  request: () => Promise<Response>;
  attempts?: number;
  onAttempt?: (attempt: number) => void;
  sleep?: (milliseconds: number) => Promise<void>;
  signal?: AbortSignal;
}): Promise<Response> {
  const attempts = Math.max(1, Math.min(5, input.attempts ?? 3));
  const sleep = input.sleep ?? ((milliseconds: number) => new Promise<void>((resolve) => setTimeout(resolve, milliseconds)));
  let lastError: unknown;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    throwIfDiscoveryAborted(input.signal);
    input.onAttempt?.(attempt);
    try {
      const response = await input.request();
      if (!isRetryableHttpStatus(response.status) || attempt === attempts) return response;
      await response.body?.cancel().catch(() => undefined);
      await sleepWithDiscoveryCancellation(
        retryDelayMilliseconds(response.headers.get("retry-after"), attempt),
        sleep,
        input.signal
      );
    } catch (error) {
      lastError = error;
      if (input.signal?.aborted || isDiscoveryAbortError(error)) throw error;
      if (attempt === attempts) throw error;
      await sleepWithDiscoveryCancellation(retryDelayMilliseconds(null, attempt), sleep, input.signal);
    }
  }
  throw lastError;
}

export async function raceDiscoveryCancellation<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  throwIfDiscoveryAborted(signal);
  if (!signal) return promise;
  let onAbort: (() => void) | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        onAbort = () => reject(discoveryAbortError());
        signal.addEventListener("abort", onAbort, { once: true });
        if (signal.aborted) onAbort();
      })
    ]);
  } finally {
    if (onAbort) signal.removeEventListener("abort", onAbort);
  }
}

async function sleepWithDiscoveryCancellation(
  milliseconds: number,
  sleep: (milliseconds: number) => Promise<void>,
  signal?: AbortSignal
) {
  throwIfDiscoveryAborted(signal);
  let onAbort: (() => void) | undefined;
  try {
    await Promise.race([
      sleep(milliseconds),
      ...(signal ? [new Promise<never>((_, reject) => {
        onAbort = () => {
          const error = new Error("discovery_run_cancelled");
          error.name = "AbortError";
          reject(error);
        };
        signal.addEventListener("abort", onAbort, { once: true });
        if (signal.aborted) onAbort();
      })] : [])
    ]);
  } finally {
    if (onAbort) signal?.removeEventListener("abort", onAbort);
  }
}

export function retryDelayMilliseconds(retryAfter: string | null, attempt: number): number {
  if (retryAfter) {
    const seconds = Number(retryAfter);
    if (Number.isFinite(seconds) && seconds >= 0) return Math.min(10_000, Math.round(seconds * 1_000));
    const at = Date.parse(retryAfter);
    if (Number.isFinite(at)) return Math.max(0, Math.min(10_000, at - Date.now()));
  }
  return Math.min(2_000, 250 * 2 ** Math.max(0, attempt - 1));
}

function isRetryableHttpStatus(status: number) {
  return status === 408 || status === 425 || status === 429 || status >= 500;
}

function requestFingerprint(provider: string, body: string) {
  return createHash("sha256").update(`${provider}\0${body}`).digest("hex");
}

function escapeCsvCell(input: string) {
  return `"${input.replace(/"/g, '""')}"`;
}

function readAhrefsMetrics(input: Prisma.JsonValue | null): AhrefsMetrics | undefined {
  if (!input || typeof input !== "object" || Array.isArray(input)) return undefined;
  return input as unknown as AhrefsMetrics;
}

function formatMetric(input: number | undefined) {
  return input === undefined ? "" : String(input);
}
