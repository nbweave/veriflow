import { ConflictException, Injectable, NotFoundException } from "@nestjs/common";
import { Prisma, type PlatformFailureCode as PrismaPlatformFailureCode, type PlatformRunStatus as PrismaPlatformRunStatus } from "@prisma/client";
import { PrismaService } from "../prisma/prisma.service";
import { buildWriterStamp, type WriterSourceLane } from "../common/m1-writer-ownership";
import { PlatformFlagsService } from "./platform-flags";
import { assertPlatformTransition, isPlatformTerminalStatus, PlatformFailureCode, PlatformRunStatus, type PlatformTransitionInput } from "./platform-domain";
import type { AgentWorkflowOutcome } from "./platform-agent-workflow";
import { successOutcomeForAgent, type PlacementConveyorOutcome, type PlacementExecutionFence } from "./platform-conveyor-contract";

export interface CreatePlatformRunInput { idempotencyKey: string; siteId?: string; candidateId?: string; entityId?: string; siteContractId?: string; adapterVersionId?: string; budgetMaxUsd?: number }
export interface CreateConveyorPlatformRunInput { attemptId: string; conveyorId: string; siteId: string; candidateId?: string; entityId: string; siteContractId?: string; adapterVersionId?: string; budgetMaxUsd: number }
export interface TransitionPlatformRunInput { id: string; expectedVersion: number; to: PlatformRunStatus; stage: string; payload?: Record<string, unknown>; publicVerificationSucceeded?: boolean; separateCleanLoginRun?: boolean; existingAccountReady?: boolean; onboardingPlacementException?: boolean; failureCode?: PlatformFailureCode; failureMessage?: string }

export const VNEXT_CONVEYOR_RUN_POLICY_VERSION = "placement-conveyor-policy-v1" as const;
const PLATFORM_RUN_WRITER_ID = "platform-run-service";
const RESERVED_VNEXT_IDEMPOTENCY_PREFIX = "placement-conveyor:";
type OwnedCreateLineage = Readonly<{ sourceLane: "PLATFORM_V1" | "VNEXT"; intentId: string; cohortId: string | null; policyVersion: string }>;

@Injectable()
export class PlatformRunService {
  constructor(private readonly prisma: PrismaService, private readonly flags: PlatformFlagsService) {}

  async createRun(input: CreatePlatformRunInput) {
    if (input.idempotencyKey.startsWith(RESERVED_VNEXT_IDEMPOTENCY_PREFIX)) throw new ConflictException("PLATFORM_RUN_SOURCE_CONTRACT_INVALID");
    const idempotencyKey = sourceContractValue(input.idempotencyKey, "idempotencyKey");
    return this.createOwnedRun(
      { ...input, idempotencyKey },
      { sourceLane: "PLATFORM_V1", intentId: idempotencyKey, cohortId: null, policyVersion: "platform-run/v1" }
    );
  }

  async createConveyorRun(input: CreateConveyorPlatformRunInput) {
    const attemptId = sourceContractValue(input.attemptId, "attemptId");
    const conveyorId = sourceContractValue(input.conveyorId, "conveyorId");
    return this.createOwnedRun(
      {
        idempotencyKey: `${RESERVED_VNEXT_IDEMPOTENCY_PREFIX}${attemptId}`,
        siteId: input.siteId,
        candidateId: input.candidateId,
        entityId: input.entityId,
        siteContractId: input.siteContractId,
        adapterVersionId: input.adapterVersionId,
        budgetMaxUsd: input.budgetMaxUsd,
      },
      { sourceLane: "VNEXT", intentId: attemptId, cohortId: conveyorId, policyVersion: VNEXT_CONVEYOR_RUN_POLICY_VERSION }
    );
  }

  private async createOwnedRun(input: CreatePlatformRunInput, lineage: OwnedCreateLineage) {
    this.flags.assertPipelineEnabled();
    const existing = await this.prisma.platformRun.findUnique({ where: { idempotencyKey: input.idempotencyKey } });
    if (existing) return existing;
    try {
      return await this.prisma.$transaction(async (tx) => {
        const stamp = platformRunWriterStamp(lineage.sourceLane);
        const run = await tx.platformRun.create({ data: {
          idempotencyKey: input.idempotencyKey,
          siteId: input.siteId,
          candidateId: input.candidateId,
          entityId: input.entityId,
          siteContractId: input.siteContractId,
          adapterVersionId: input.adapterVersionId,
          budgetMaxUsd: input.budgetMaxUsd ?? 1,
          intentId: lineage.intentId,
          cohortId: lineage.cohortId,
          policyVersion: lineage.policyVersion,
          mutationIntentId: null,
          ...stamp,
          status: "DISCOVERED",
          currentStage: "discovery"
        } });
        await tx.platformRunEvent.create({ data: { runId: run.id, sequence: 0, toStatus: "DISCOVERED", stage: "discovery", eventType: "run_created", payload: {}, ...eventProvenance(run) } });
        return run;
      }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
    } catch (error) {
      if (isUnique(error)) return this.prisma.platformRun.findUniqueOrThrow({ where: { idempotencyKey: input.idempotencyKey } });
      throw error;
    }
  }

  getRun(id: string) { return this.prisma.platformRun.findUnique({ where: { id }, include: { site: { select: { id: true, domain: true, url: true, status: true } }, candidate: { select: { id: true, domain: true, status: true } }, adapter: true, adapterVersion: true, fingerprint: true, accounts: true, placementAttempts: true, evidence: true } }); }

  getConveyorExecutionContext(runId: string) {
    return this.prisma.placementConveyorAttempt.findUnique({
      where: { platformRunId: runId },
      select: { id: true, status: true, route: true, domain: true, permissionEvidenceId: true, leaseOwner: true, leaseGeneration: true, leaseExpiresAt: true, conveyor: { select: { status: true, targetLinkId: true, policy: true, attempts: { select: { id: true, costUsd: true } } } } }
    });
  }

  async listReadOnly(input: { status?: PlatformRunStatus; siteId?: string; createdFrom?: Date; createdTo?: Date; sort: "createdAt" | "startedAt" | "updatedAt"; direction: "asc" | "desc"; page: number; limit: number }) {
    const where = {
      ...(input.status ? { status: toPrismaStatus(input.status) } : {}), ...(input.siteId ? { siteId: input.siteId } : {}),
      ...(input.createdFrom || input.createdTo ? { createdAt: { ...(input.createdFrom ? { gte: input.createdFrom } : {}), ...(input.createdTo ? { lte: input.createdTo } : {}) } } : {})
    };
    const orderBy = { [input.sort]: input.direction } as Prisma.PlatformRunOrderByWithRelationInput;
    const [items, total] = await Promise.all([
      this.prisma.platformRun.findMany({ where, orderBy, skip: input.page * input.limit, take: input.limit, include: { site: { select: { id: true, domain: true } }, adapter: { select: { id: true } } } }),
      this.prisma.platformRun.count({ where })
    ]);
    return { items, total, page: input.page, limit: input.limit };
  }
  async shadowDashboard(input: { batchId: string; revision: string; status?: PlatformRunStatus; page: number; limit: number }) {
    const prefix = `platform-shadow:${input.batchId}:${input.revision}:`;
    const where = { idempotencyKey: { startsWith: prefix }, ...(input.status ? { status: toPrismaStatus(input.status) } : {}) };
    const [items, total, grouped, resolutionEvents] = await Promise.all([
      this.prisma.platformRun.findMany({
        where, orderBy: { createdAt: "desc" }, skip: input.page * input.limit, take: input.limit,
        include: {
          site: { select: { id: true, domain: true, status: true } }, candidate: { select: { id: true, domain: true, status: true } },
          adapter: { select: { id: true, type: true, status: true, familyId: true } }, adapterVersion: { select: { id: true, version: true, contract: true } },
          fingerprint: true, accounts: { select: { cleanLoginPassed: true } }, placementAttempts: { select: { status: true, candidatePublicUrl: true } },
          evidence: { select: { id: true, publicUrl: true } }, events: { where: { stage: "shadow_resolution", eventType: "transition" }, orderBy: { sequence: "desc" }, take: 1, select: { payload: true } }
        }
      }),
      this.prisma.platformRun.count({ where }),
      this.prisma.platformRun.groupBy({ by: ["status"], where, _count: { _all: true } }),
      this.prisma.platformRunEvent.findMany({ where: { stage: "shadow_resolution", eventType: "transition", run: { idempotencyKey: { startsWith: prefix } } }, select: { payload: true } })
    ]);
    const counts = Object.fromEntries(grouped.map((row) => [row.status.toLowerCase(), row._count._all])) as Record<string, number>;
    const confidences = resolutionEvents.flatMap((event) => {
      const value = event.payload && typeof event.payload === "object" && !Array.isArray(event.payload) ? (event.payload as { confidence?: unknown }).confidence : undefined;
      return typeof value === "number" && Number.isFinite(value) ? [value] : [];
    });
    return {
      total, page: input.page, limit: input.limit, items,
      metrics: {
        fingerprinted: total - (counts.discovered ?? 0) - (counts.analyzing ?? 0), exactMatches: counts.exact_adapter_found ?? 0,
        familyMatches: counts.family_adapter_found ?? 0, adapterCandidates: counts.adapter_candidate ?? 0, humanRequired: counts.human_required ?? 0,
        readyForCanary: (counts.exact_adapter_found ?? 0) + (counts.family_adapter_found ?? 0), averageConfidence: confidences.length ? confidences.reduce((sum, value) => sum + value, 0) / confidences.length : 0,
        estimatedMaxCostUsd: 0
      },
      funnel: {
        imported: total, fingerprinted: total - (counts.discovered ?? 0), adapterMatched: (counts.exact_adapter_found ?? 0) + (counts.family_adapter_found ?? 0),
        contractReviewed: (counts.exact_adapter_found ?? 0) + (counts.family_adapter_found ?? 0), readyForCanary: (counts.exact_adapter_found ?? 0) + (counts.family_adapter_found ?? 0),
        registered: counts.registered ?? 0, cleanLogin: counts.clean_login_ok ?? 0, placement: counts.placement_submitted ?? 0, live: counts.live ?? 0
      }
    };
  }
  listEvents(id: string) { return this.prisma.platformRunEvent.findMany({ where: { runId: id }, orderBy: { sequence: "asc" } }); }
  listEvidence(id: string) { return this.prisma.placementEvidence.findMany({ where: { runId: id }, orderBy: { checkedAt: "desc" } }); }

  async transition(input: TransitionPlatformRunInput) {
    this.flags.assertPipelineEnabled();
    return this.prisma.$transaction(async (tx) => {
      const run = await tx.platformRun.findUnique({ where: { id: input.id }, include: { evidence: { select: { id: true } }, siteContract: { select: { contract: true } } } });
      if (!run) throw new NotFoundException("Platform run not found");
      if (run.version !== input.expectedVersion) throw new ConflictException("Platform run version is stale");
      const contractPolicy = policyFromContract(run.siteContract?.contract, input.onboardingPlacementException);
      assertPlatformTransition({ from: toDomainStatus(run.status), to: input.to, hasPublicEvidence: run.evidence.length > 0, publicVerificationSucceeded: input.publicVerificationSucceeded, separateCleanLoginRun: input.separateCleanLoginRun, existingAccountReady: input.existingAccountReady, contract: { policy: contractPolicy } });
      const terminal = isPlatformTerminalStatus(input.to);
      const claimed = await tx.platformRun.updateMany({
        where: { id: run.id, version: run.version, status: run.status },
        data: { status: toPrismaStatus(input.to), currentStage: input.stage, version: { increment: 1 }, ...runWriteProvenance(run), ...(input.failureCode ? { failureCode: toPrismaFailureCode(input.failureCode), failureMessage: input.failureMessage ?? null } : {}), ...(terminal ? { finishedAt: new Date() } : {}) }
      });
      if (!claimed.count) throw new ConflictException("Platform run transition conflicted");
      await tx.platformRunEvent.create({ data: { runId: run.id, sequence: run.version + 1, fromStatus: run.status, toStatus: toPrismaStatus(input.to), stage: input.stage, eventType: "transition", payload: (input.payload ?? {}) as Prisma.InputJsonValue, ...eventProvenance(run) } });
      return tx.platformRun.findUniqueOrThrow({ where: { id: run.id } });
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
  }

  async appendEvent(input: { id: string; expectedVersion: number; stage: string; eventType: string; payload?: Record<string, unknown>; counters?: { spentUsd?: number; browserSeconds?: number; llmCalls?: number; retryCount?: number } }) {
    this.flags.assertPipelineEnabled();
    for (const value of Object.values(input.counters ?? {})) if (!Number.isFinite(value) || value < 0) throw new ConflictException("Platform run counters may only increase");
    return this.prisma.$transaction(async (tx) => {
      const run = await tx.platformRun.findUnique({ where: { id: input.id } });
      if (!run) throw new NotFoundException("Platform run not found");
      if (isPlatformTerminalStatus(toDomainStatus(run.status))) throw new ConflictException("Finished platform run cannot be mutated");
      if (run.version !== input.expectedVersion) throw new ConflictException("Platform run version is stale");
      const updated = await tx.platformRun.updateMany({ where: { id: run.id, version: run.version }, data: { version: { increment: 1 }, spentUsd: input.counters?.spentUsd ? { increment: input.counters.spentUsd } : undefined, browserSeconds: input.counters?.browserSeconds ? { increment: input.counters.browserSeconds } : undefined, llmCalls: input.counters?.llmCalls ? { increment: input.counters.llmCalls } : undefined, retryCount: input.counters?.retryCount ? { increment: input.counters.retryCount } : undefined, ...runWriteProvenance(run) } });
      if (!updated.count) throw new ConflictException("Platform run event conflicted");
      return tx.platformRunEvent.create({ data: { runId: run.id, sequence: run.version + 1, toStatus: run.status, stage: input.stage, eventType: input.eventType, payload: (input.payload ?? {}) as Prisma.InputJsonValue, ...eventProvenance(run) } });
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
  }

  /** Canonical terminal writer shared by direct agent runs and conveyor runs.
   * PlatformRun, BUSINESS_OUTCOME and the correlated domain attempt move in
   * one serializable transaction, so a terminal result cannot remain DISCOVERED. */
  async recordBusinessOutcome(input: { id: string; expectedVersion: number; payload: AgentWorkflowOutcome }) {
    this.flags.assertPipelineEnabled();
    return this.prisma.$transaction(async (tx) => {
      const run = await tx.platformRun.findUnique({ where: { id: input.id } });
      if (!run) throw new NotFoundException("Platform run not found");
      const existing = await tx.platformRunEvent.findFirst({ where: { runId: run.id, eventType: "BUSINESS_OUTCOME" }, orderBy: { sequence: "desc" } });
      if (existing && isPlatformTerminalStatus(toDomainStatus(run.status))) return run;
      const conveyorAttempt = await tx.placementConveyorAttempt.findUnique({
        where: { platformRunId: run.id },
        include: { conveyor: { select: { projectRunId: true } } },
      });
      if (conveyorAttempt) assertExecutionFence(conveyorAttempt, input.payload.executionFence);
      if (run.version !== input.expectedVersion) throw new ConflictException("Platform run version is stale");

      const outcome = classifyAgentConveyorOutcome(input.payload);
      const to = terminalPlatformStatus(outcome);
      const stage = terminalConveyorStage(outcome);
      const browser = record(input.payload.browser);
      const placementIntent = await tx.placementMutationIntent.findFirst({ where: { runId: run.id }, orderBy: { mutationGeneration: "desc" } });
      if (outcome === "VERIFIED_PUBLIC" && conveyorAttempt && (nonNegativeInteger(browser.placementWrites) !== 1 || placementIntent?.status !== "DISPATCHED")) throw new ConflictException("VERIFIED_PUBLIC_PLACEMENT_INTENT_MISSING");
      let evidence = await tx.placementEvidence.findFirst({ where: { runId: run.id }, orderBy: { checkedAt: "desc" } });
      if (outcome === "VERIFIED_PUBLIC" && !evidence && input.payload.businessEvidence) {
        const businessEvidence = assertBusinessEvidence(input.payload.businessEvidence);
        if (!run.entityId) throw new ConflictException("VERIFIED_PUBLIC_ENTITY_MISSING");
        const account = await tx.platformAccount.findFirst({ where: { runId: run.id, siteId: run.siteId, cleanLoginPassed: true }, select: { id: true } });
        if (!account) throw new ConflictException("VERIFIED_PUBLIC_ACCOUNT_MISSING");
        const idempotencyKey = `agent-business:${run.id}:${run.entityId}:1`;
        const existingAttempt = await tx.placementAttempt.findUnique({ where: { idempotencyKey } });
        const placementAttempt = existingAttempt ?? await tx.placementAttempt.create({ data: { runId: run.id, platformAccountId: account.id, entityId: run.entityId, entityVersion: 1, placementKind: "user_profile", status: "verified_public", candidatePublicUrl: businessEvidence.publicUrl, idempotencyKey, submittedAt: new Date(businessEvidence.checkedAt), finishedAt: new Date(businessEvidence.checkedAt), ...canonicalRecordProvenance(run, placementIntent?.id) } });
        evidence = await tx.placementEvidence.create({ data: { runId: run.id, placementAttemptId: placementAttempt.id, publicUrl: businessEvidence.publicUrl, finalUrl: businessEvidence.finalUrl, httpStatus: businessEvidence.httpStatus, textExcerpt: businessEvidence.classification, redirectChain: [businessEvidence.publicUrl, businessEvidence.finalUrl] as Prisma.InputJsonValue, matchedAssertions: { assertions: businessEvidence.matchedAssertions, classification: businessEvidence.classification, canonicalUrl: businessEvidence.canonicalUrl ?? null, robotsDirectives: businessEvidence.robotsDirectives ?? [], matchedLinkRels: businessEvidence.matchedLinkRels ?? [] } as Prisma.InputJsonValue, verificationSource: businessEvidence.source, verificationStatus: businessEvidence.status.toLowerCase(), publicLinkClass: businessEvidence.classification, entityVersion: 1, checkedAt: new Date(businessEvidence.checkedAt), ...canonicalRecordProvenance(run, placementIntent?.id) } });
      }
      if (outcome === "VERIFIED_PUBLIC" && !evidence) throw new ConflictException("VERIFIED_PUBLIC_EVIDENCE_MISSING");
      if (outcome === "VERIFIED_PUBLIC" && evidence && conveyorAttempt && run.siteId && run.entityId) {
        const matched = record(evidence.matchedAssertions);
        const classification = safePublicLinkClass(input.payload.businessEvidence?.classification) ?? safePublicLinkClass(matched.classification);
        if (!classification) throw new ConflictException("VERIFIED_PUBLIC_CLASSIFICATION_MISSING");
        if (evidence.publicLinkClass && evidence.publicLinkClass !== classification) {
          throw new ConflictException("VERIFIED_PUBLIC_CLASSIFICATION_CONFLICT");
        }
        if (!evidence.publicLinkClass) {
          evidence = await tx.placementEvidence.update({
            where: { id: evidence.id },
            data: { publicLinkClass: classification },
          });
        }
      }
      if (placementIntent?.status === "DISPATCHED") {
        await tx.placementMutationIntent.update({ where: { id: placementIntent.id }, data: outcome === "VERIFIED_PUBLIC" ? { status: "VERIFIED", reconciledAt: new Date(), reconciliationCode: "ANONYMOUS_PUBLIC_EVIDENCE_VERIFIED", ...mutationIntentWriteProvenance(run) } : { status: "RECONCILIATION_REQUIRED", reconciledAt: new Date(), reconciliationCode: "TERMINAL_WITHOUT_PUBLIC_EVIDENCE", ...mutationIntentWriteProvenance(run) } });
      }
      const finishedAt = new Date();
      const updated = await tx.platformRun.updateMany({
        where: { id: run.id, version: run.version, status: run.status },
        data: {
          status: toPrismaStatus(to),
          currentStage: stage.toLowerCase(),
          version: { increment: 1 },
          finishedAt,
          ...runWriteProvenance(run, placementIntent?.id),
          ...(to === PlatformRunStatus.FAILED ? { failureCode: "UNKNOWN", failureMessage: input.payload.reasonCode } : {}),
          ...(evidence?.adapterVersionId ? { adapterVersionId: evidence.adapterVersionId } : {})
        }
      });
      if (!updated.count) throw new ConflictException("Platform run terminal write conflicted");
      await tx.platformRunEvent.create({ data: { runId: run.id, sequence: run.version + 1, fromStatus: run.status, toStatus: toPrismaStatus(to), stage: stage.toLowerCase(), eventType: "BUSINESS_OUTCOME", payload: input.payload as unknown as Prisma.InputJsonValue, ...eventProvenance(run, placementIntent?.id) } });

      if (conveyorAttempt) {
        const priorDetail = record(conveyorAttempt.blockerDetail);
        const routeDetail = {
          routeReason: safeRouteTelemetry(priorDetail.routeReason),
          adapterEligibilityClass: safeRouteTelemetry(priorDetail.adapterEligibilityClass),
          executorKind: safeRouteTelemetry(priorDetail.executorKind),
          intelligenceDisposition: safeRouteTelemetry(priorDetail.intelligenceDisposition),
          researchBlocker: safeRouteTelemetry(priorDetail.researchBlocker),
          registrationComplexity: safeRouteTelemetry(priorDetail.registrationComplexity),
          credentialAllocated: input.payload.credentialAllocated === true,
          authenticatedPlacementDiscoveryInvoked: input.payload.authenticatedPlacementDiscoveryInvoked === true,
          placementSurfaceFound: input.payload.placementSurfaceFound === true,
          placementPattern: safeRouteTelemetry(input.payload.placementPattern),
          writableWebsiteTarget: input.payload.writableWebsiteTarget === true,
          commitMechanism: safeRouteTelemetry(input.payload.commitMechanism),
          currentRuntimeSupport: safeRouteTelemetry(input.payload.currentRuntimeSupport),
          publicIdentityReadiness: safeRouteTelemetry(input.payload.publicIdentityReadiness),
          readyWithCurrentRuntime: input.payload.readyWithCurrentRuntime === true,
          authenticatedSurfacePaths: safeRoutePathList(input.payload.authenticatedSurfacePaths),
          placementDiscoveryBlocker: safeRouteTelemetry(input.payload.placementDiscoveryBlocker),
          placementSemanticCandidates: safeRouteTelemetryList(input.payload.placementSemanticCandidates)
        };
        const terminalized = await tx.placementConveyorAttempt.updateMany({
          where: { id: conveyorAttempt.id, status: "RUNNING", leaseOwner: input.payload.executionFence!.leaseOwner, leaseGeneration: input.payload.executionFence!.leaseGeneration, leaseExpiresAt: { gt: new Date() } },
          data: {
            status: "TERMINAL",
            stage,
            outcome,
            blockerCode: isBusinessSuccess(outcome) ? null : input.payload.reasonCode,
            blockerDetail: { ...routeDetail, ...(outcome === "VERIFIED_PUBLIC" ? {} : { boundary: input.payload.boundary, agentOutcome: input.payload.outcome }) } as Prisma.InputJsonValue,
            aiCalls: nonNegativeInteger(input.payload.aiCalls),
            inputTokens: nonNegativeInteger(input.payload.inputTokens),
            outputTokens: nonNegativeInteger(input.payload.outputTokens),
            costUsd: nonNegativeNumber(input.payload.costUsd),
            durationMs: conveyorAttempt.startedAt ? Math.max(0, finishedAt.getTime() - conveyorAttempt.startedAt.getTime()) : 0,
            registrationSubmits: nonNegativeInteger(browser.registrationSubmissions),
            accountProven: input.payload.registrationStatus === "ACCOUNT_CONFIRMED" && input.payload.cleanLoginStatus === "CLEAN_LOGIN_VERIFIED",
            placementWrites: nonNegativeInteger(browser.placementWrites),
            verifiedPublic: outcome === "VERIFIED_PUBLIC",
            adapterVersionId: evidence?.adapterVersionId ?? input.payload.adapterVersionId ?? run.adapterVersionId,
            placementEvidenceId: evidence?.id,
            leaseOwner: null,
            leaseExpiresAt: null,
            finishedAt
          }
        });
        if (!terminalized.count) throw new ConflictException("CONVEYOR_EXECUTION_FENCED");
      }
      return tx.platformRun.findUniqueOrThrow({ where: { id: run.id } });
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
  }

  /** A failed run is terminal with an explicit code.  Recovery is expressed as
   * a new durable attempt, never as a second ambiguous quarantine state. */
  async recordFailure(input: { id: string; expectedVersion: number; code: PlatformFailureCode; message?: string; stage: string }) {
    this.flags.assertPipelineEnabled();
    const to = PlatformRunStatus.FAILED;
    const run = await this.transition({ id: input.id, expectedVersion: input.expectedVersion, to, stage: input.stage, failureCode: input.code, failureMessage: input.message, payload: { failureCode: input.code, message: input.message } });
    await this.prisma.platformFailure.create({ data: { runId: run.id, code: toPrismaFailureCode(input.code), message: input.message, stage: input.stage } });
    return run;
  }

  async recordCost(input: { id: string; expectedVersion: number; spentUsd?: number; browserSeconds?: number; llmCalls?: number; retryCount?: number }) {
    this.flags.assertPipelineEnabled();
    for (const value of [input.spentUsd, input.browserSeconds, input.llmCalls, input.retryCount]) if (value !== undefined && (!Number.isFinite(value) || value < 0)) throw new ConflictException("Platform run counters may only increase");
    return this.prisma.$transaction(async (tx) => {
      const run = await tx.platformRun.findUnique({ where: { id: input.id } });
      if (!run) throw new NotFoundException("Platform run not found");
      if (isPlatformTerminalStatus(toDomainStatus(run.status))) throw new ConflictException("Finished platform run cannot be mutated");
      if (run.version !== input.expectedVersion) throw new ConflictException("Platform run version is stale");
      const updated = await tx.platformRun.updateMany({ where: { id: run.id, version: run.version }, data: { spentUsd: input.spentUsd ? { increment: input.spentUsd } : undefined, browserSeconds: input.browserSeconds ? { increment: input.browserSeconds } : undefined, llmCalls: input.llmCalls ? { increment: input.llmCalls } : undefined, retryCount: input.retryCount ? { increment: input.retryCount } : undefined, version: { increment: 1 }, ...runWriteProvenance(run) } });
      if (!updated.count) throw new ConflictException("Platform run cost conflicted");
      await tx.platformRunEvent.create({ data: { runId: run.id, sequence: run.version + 1, toStatus: run.status, stage: run.currentStage, eventType: "cost_recorded", payload: { spentUsd: input.spentUsd ?? 0, browserSeconds: input.browserSeconds ?? 0, llmCalls: input.llmCalls ?? 0, retryCount: input.retryCount ?? 0 }, ...eventProvenance(run) } });
      return tx.platformRun.findUniqueOrThrow({ where: { id: run.id } });
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
  }

  finishRun(input: TransitionPlatformRunInput) { return this.transition(input); }

  async recordEvidenceAndLive(input: { id: string; expectedVersion: number; stage: string; executionFence?: PlacementExecutionFence; evidence: { placementAttemptId?: string; publicUrl: string; finalUrl?: string; httpStatus?: number; screenshotPath?: string; tracePath?: string; textExcerpt?: string; redirectChain: string[]; matchedAssertions: string[]; adapterVersionId: string; entityVersion: number; publicLinkClass?: "strict_dofollow" | "public_nofollow" | "non_indexable" } }) {
    this.flags.assertPipelineEnabled();
    return this.prisma.$transaction(async (tx) => {
      const run = await tx.platformRun.findUnique({ where: { id: input.id } });
      if (!run) throw new NotFoundException("Platform run not found");
      const conveyorAttempt = await tx.placementConveyorAttempt.findUnique({ where: { platformRunId: run.id } });
      if (conveyorAttempt) assertExecutionFence(conveyorAttempt, input.executionFence);
      if (run.version !== input.expectedVersion) throw new ConflictException("Platform run version is stale");
      assertPlatformTransition({ from: toDomainStatus(run.status), to: PlatformRunStatus.LIVE, hasPublicEvidence: true, publicVerificationSucceeded: true });
      const placementIntent = await tx.placementMutationIntent.findFirst({ where: { runId: run.id }, orderBy: { mutationGeneration: "desc" } });
      if (conveyorAttempt && placementIntent?.status !== "DISPATCHED") throw new ConflictException("VERIFIED_PUBLIC_PLACEMENT_INTENT_MISSING");
      const checkedAt = new Date();
      const evidence = await tx.placementEvidence.create({ data: { runId: run.id, placementAttemptId: input.evidence.placementAttemptId, publicUrl: input.evidence.publicUrl, finalUrl: input.evidence.finalUrl, httpStatus: input.evidence.httpStatus, screenshotPath: input.evidence.screenshotPath, tracePath: input.evidence.tracePath, textExcerpt: input.evidence.textExcerpt, redirectChain: input.evidence.redirectChain as Prisma.InputJsonValue, matchedAssertions: input.evidence.matchedAssertions as Prisma.InputJsonValue, adapterVersionId: input.evidence.adapterVersionId, entityVersion: input.evidence.entityVersion, checkedAt, ...canonicalRecordProvenance(run, placementIntent?.id) } });
      if (placementIntent) await tx.placementMutationIntent.update({ where: { id: placementIntent.id }, data: { status: "VERIFIED", reconciledAt: checkedAt, reconciliationCode: "ANONYMOUS_PUBLIC_EVIDENCE_VERIFIED", ...mutationIntentWriteProvenance(run) } });
      const updated = await tx.platformRun.updateMany({ where: { id: run.id, version: run.version, status: run.status }, data: { status: toPrismaStatus(PlatformRunStatus.LIVE), currentStage: input.stage, version: { increment: 1 }, finishedAt: new Date(), ...runWriteProvenance(run, placementIntent?.id) } });
      if (!updated.count) throw new ConflictException("Platform run evidence transition conflicted");
      await tx.platformRunEvent.create({ data: { runId: run.id, sequence: run.version + 1, fromStatus: run.status, toStatus: "LIVE", stage: input.stage, eventType: "public_evidence_recorded", payload: { publicUrl: input.evidence.publicUrl, httpStatus: input.evidence.httpStatus, matchedAssertions: input.evidence.matchedAssertions }, ...eventProvenance(run, placementIntent?.id) } });
      return tx.platformRun.findUniqueOrThrow({ where: { id: run.id } });
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
  }

  async bindAdapter(input: { id: string; expectedVersion: number; adapterId: string; adapterVersionId: string; stage: string }) {
    this.flags.assertPipelineEnabled();
    return this.prisma.$transaction(async (tx) => {
      const run = await tx.platformRun.findUnique({ where: { id: input.id } });
      if (!run) throw new NotFoundException("Platform run not found");
      if (run.version !== input.expectedVersion) throw new ConflictException("Platform run version is stale");
      const updated = await tx.platformRun.updateMany({ where: { id: run.id, version: run.version }, data: { adapterId: input.adapterId, adapterVersionId: input.adapterVersionId, version: { increment: 1 }, ...runWriteProvenance(run) } });
      if (!updated.count) throw new ConflictException("Platform run adapter binding conflicted");
      await tx.platformRunEvent.create({ data: { runId: run.id, sequence: run.version + 1, toStatus: run.status, stage: input.stage, eventType: "adapter_bound", payload: { adapterId: input.adapterId, adapterVersionId: input.adapterVersionId }, ...eventProvenance(run) } });
      return tx.platformRun.findUniqueOrThrow({ where: { id: run.id } });
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
  }

  async bindEntity(input: { id: string; expectedVersion: number; entityId: string; stage: string }) {
    this.flags.assertPipelineEnabled();
    return this.prisma.$transaction(async (tx) => {
      const run = await tx.platformRun.findUnique({ where: { id: input.id } });
      if (!run) throw new NotFoundException("Platform run not found");
      if (run.version !== input.expectedVersion) throw new ConflictException("Platform run version is stale");
      if (run.entityId && run.entityId !== input.entityId) throw new ConflictException("Platform run entity is already bound");
      const updated = await tx.platformRun.updateMany({ where: { id: run.id, version: run.version }, data: { entityId: input.entityId, version: { increment: 1 }, ...runWriteProvenance(run) } });
      if (!updated.count) throw new ConflictException("Platform run entity binding conflicted");
      await tx.platformRunEvent.create({ data: { runId: run.id, sequence: run.version + 1, toStatus: run.status, stage: input.stage, eventType: "entity_bound", payload: { entityId: input.entityId }, ...eventProvenance(run) } });
      return tx.platformRun.findUniqueOrThrow({ where: { id: run.id } });
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
  }
}

export function classifyAgentConveyorOutcome(payload: AgentWorkflowOutcome): PlacementConveyorOutcome {
  const success = successOutcomeForAgent(payload);
  if (success) return success;
  if (payload.outcome === "NEEDS_OPERATOR" || payload.reasonCode === "REMOTE_SUBMIT_OUTCOME_UNKNOWN") return "HUMAN_REQUIRED";
  if (payload.reasonCode === "INTERNAL_ERROR") return "INTERNAL_ERROR";
  if (/CAPTCHA|HOST_POLICY|POLICY_BLOCKED|AUTOMATION_NOT_ALLOWED/u.test(payload.reasonCode)) return "POLICY_BLOCKED";
  if (/BUDGET_EXHAUSTED|BUDGET_EXCEEDED/u.test(payload.reasonCode)) return "BUDGET_EXHAUSTED";
  if (payload.emailVerificationStatus === "FAILED") return "VERIFICATION_FAILED";
  if (payload.placementStatus === "FAILED") return /PUBLIC|VERIF|REPLAY/u.test(payload.reasonCode) ? "VERIFICATION_FAILED" : "PLACEMENT_FAILED";
  if (/INVALID_AI|AI_DECISION_CONTRACT|UNSUPPORTED|CONTROL_|REQUIRED_CONTROL|CURRENT_VALIDATION|FORM_VALIDATION/u.test(payload.reasonCode)) return "UNSUPPORTED";
  if (payload.registrationStatus !== "ACCOUNT_CONFIRMED") return "REGISTRATION_FAILED";
  if (payload.cleanLoginStatus !== "CLEAN_LOGIN_VERIFIED") return "LOGIN_FAILED";
  return "INTERNAL_ERROR";
}

function terminalPlatformStatus(outcome: PlacementConveyorOutcome) {
  if (outcome === "VERIFIED_PUBLIC") return PlatformRunStatus.LIVE;
  if (outcome === "REGISTRATION_COMPLETE") return PlatformRunStatus.REGISTRATION_COMPLETE;
  if (outcome === "ACCOUNT_PROVEN") return PlatformRunStatus.ACCOUNT_PROVEN;
  if (outcome === "READONLY_DISCOVERY_COMPLETE") return PlatformRunStatus.READONLY_DISCOVERY_COMPLETE;
  if (outcome === "HUMAN_REQUIRED" || outcome === "UNSUPPORTED") return PlatformRunStatus.HUMAN_REQUIRED;
  if (outcome === "POLICY_BLOCKED") return PlatformRunStatus.AUTOMATION_NOT_ALLOWED;
  return PlatformRunStatus.FAILED;
}
function terminalConveyorStage(outcome: PlacementConveyorOutcome) { if (outcome === "VERIFIED_PUBLIC" || outcome === "VERIFICATION_FAILED") return "PUBLIC_VERIFICATION"; if (outcome === "PLACEMENT_FAILED") return "PLACEMENT"; if (outcome === "LOGIN_FAILED") return "LOGIN"; if (["REGISTRATION_COMPLETE", "REGISTRATION_FAILED"].includes(outcome)) return "REGISTRATION"; return "TERMINAL"; }
function record(value: unknown) { return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {}; }
function assertBusinessEvidence(input: NonNullable<AgentWorkflowOutcome["businessEvidence"]>) {
  const publicUrl = new URL(input.publicUrl); const finalUrl = new URL(input.finalUrl); const checkedAt = new Date(input.checkedAt);
  if (input.source !== "agent_anonymous_public_verifier" || input.status !== "VERIFIED" || publicUrl.protocol !== "https:" || finalUrl.protocol !== "https:" || !Number.isInteger(input.httpStatus) || input.httpStatus < 200 || input.httpStatus >= 300 || !["non_indexable", "public_nofollow", "strict_dofollow"].includes(input.classification) || Number.isNaN(checkedAt.getTime()) || !Array.isArray(input.matchedAssertions) || !input.matchedAssertions.includes("expected_public_identity") || !input.matchedAssertions.includes("exact_target_href")) throw new ConflictException("VERIFIED_PUBLIC_EVIDENCE_INVALID");
  return input;
}
function safeRouteTelemetry(value: unknown) { return typeof value === "string" && /^[A-Z0-9_:.-]{1,128}$/u.test(value) ? value : null; }
function safeRouteTelemetryList(value: unknown) { return Array.isArray(value) ? value.flatMap((item) => { const safe = safeRouteTelemetry(item); return safe ? [safe] : []; }).slice(0, 8) : []; }
function safeRoutePathList(value: unknown) { return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string" && /^\/[A-Za-z0-9._~!$&'()*+,;=:@%/-]{0,511}$/u.test(item)).slice(0, 4) : []; }
function nonNegativeInteger(value: unknown) { return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : 0; }
function nonNegativeNumber(value: unknown) { return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0; }
function isBusinessSuccess(outcome: PlacementConveyorOutcome) { return outcome === "VERIFIED_PUBLIC" || outcome === "REGISTRATION_COMPLETE" || outcome === "ACCOUNT_PROVEN" || outcome === "READONLY_DISCOVERY_COMPLETE"; }

function sourceContractValue(value: string, field: string) {
  if (!/^[A-Za-z0-9][A-Za-z0-9:._/@+-]{0,255}$/u.test(value)) throw new ConflictException(`PLATFORM_RUN_SOURCE_CONTRACT_INVALID:${field}`);
  return value;
}

function platformRunSourceLane(value: string): Extract<WriterSourceLane, "PLATFORM_V1" | "VNEXT" | "LEGACY"> {
  if (value !== "PLATFORM_V1" && value !== "VNEXT" && value !== "LEGACY") throw new ConflictException("PLATFORM_RUN_SOURCE_LANE_INVALID");
  return value;
}

function platformRunWriterStamp(sourceLane: string) {
  return buildWriterStamp(PLATFORM_RUN_WRITER_ID, platformRunSourceLane(sourceLane));
}

function eventProvenance(run: { idempotencyKey: string; intentId: string | null; cohortId: string | null; policyVersion: string | null; sourceLane: string }, mutationIntentId?: string) {
  const stamp = platformRunWriterStamp(run.sourceLane);
  return {
    ...stamp,
    intentId: run.intentId ?? run.idempotencyKey,
    cohortId: run.cohortId,
    policyVersion: run.policyVersion ?? "platform-run/v1",
    ...(mutationIntentId ? { mutationIntentId } : {}),
  };
}

function runWriteProvenance(run: { idempotencyKey: string; intentId: string | null; cohortId: string | null; policyVersion: string | null; sourceLane: string }, mutationIntentId?: string) {
  const stamp = platformRunWriterStamp(run.sourceLane);
  return {
    ...stamp,
    intentId: run.intentId ?? run.idempotencyKey,
    cohortId: run.cohortId,
    policyVersion: run.policyVersion ?? "platform-run/v1",
    mutationIntentId: mutationIntentId ?? null,
  };
}

function canonicalRecordProvenance(run: { idempotencyKey: string; intentId: string | null; cohortId: string | null; policyVersion: string | null; sourceLane: string }, mutationIntentId?: string) {
  const stamp = platformRunWriterStamp(run.sourceLane);
  return {
    ...stamp,
    intentId: run.intentId ?? run.idempotencyKey,
    cohortId: run.cohortId,
    policyVersion: run.policyVersion ?? "platform-run/v1",
    mutationIntentId: mutationIntentId ?? null,
  };
}

function mutationIntentWriteProvenance(run: { cohortId: string | null; policyVersion: string | null; sourceLane: string }) {
  return { ...platformRunWriterStamp(run.sourceLane), cohortId: run.cohortId, policyVersion: run.policyVersion ?? "platform-run/v1" };
}

function assertExecutionFence(attempt: { status: string; leaseOwner: string | null; leaseGeneration: number; leaseExpiresAt: Date | null }, fence: PlacementExecutionFence | undefined) {
  if (!fence || attempt.status !== "RUNNING" || attempt.leaseOwner !== fence.leaseOwner || attempt.leaseGeneration !== fence.leaseGeneration || !attempt.leaseExpiresAt || attempt.leaseExpiresAt <= new Date()) throw new ConflictException("CONVEYOR_EXECUTION_FENCED");
}

function safePublicLinkClass(value: unknown): "strict_dofollow" | "public_nofollow" | "non_indexable" | null {
  return value === "strict_dofollow" || value === "public_nofollow" || value === "non_indexable" ? value : null;
}

function policyFromContract(contract: unknown, onboardingPlacementException?: boolean) {
  const candidate = contract && typeof contract === "object" ? contract as { policy?: { onboardingPlacementException?: unknown } } : null;
  return { onboardingPlacementException: onboardingPlacementException === true || candidate?.policy?.onboardingPlacementException === true, automationAllowed: null, allowedHosts: [], humanGates: [] };
}
function toDomainStatus(value: PrismaPlatformRunStatus) { return value.toLowerCase() as PlatformRunStatus; }
function toPrismaStatus(value: PlatformRunStatus) { return value.toUpperCase() as PrismaPlatformRunStatus; }
function toPrismaFailureCode(value: PlatformFailureCode) { return value.toUpperCase() as PrismaPlatformFailureCode; }
function isUnique(error: unknown) { return error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002" || Boolean(error && typeof error === "object" && "code" in error && error.code === "P2002"); }
