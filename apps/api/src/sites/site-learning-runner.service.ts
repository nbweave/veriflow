import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from "@nestjs/common";
import { normalizeDomain } from "@veriflow/shared";
import { Prisma } from "@prisma/client";
import { readFile, stat } from "node:fs/promises";
import { extname, resolve } from "node:path";
import { QueueService } from "../common/queue.service";
import { buildWriterStamp } from "../common/m1-writer-ownership";
import { PrismaService } from "../prisma/prisma.service";
import { reconcilePlacementJobProjectStatusTx } from "../projects/project-placement-status";
import { applyPlacementRecipeToSchema, buildPlacementRecipeFromExamples, type PlacementRecipe } from "./placement-recipe";
import { createScenarioSmokeJob } from "./scenario-smoke-job";
import { reconcileInvalidVerifiedLearningAttempts } from "./learning-attempt-reconciliation";
import { isSearchResultPlacementUrl } from "./learning-placement-validation";
import { deriveScenarioFingerprint, ScenarioRecipeLearner, validateLearnedPlacementRecipe } from "./scenario-recipe-learner";
import { extractLearningExamples } from "./site-learning.service";
import { isControlledLearningScenarioRepair } from "./learning-failure-policy";
import { validateScenarioSchema } from "./site-scenario-schema";
import { getScenarioFamilyPauseReason, readScenarioFamilyConfig } from "./scenario-family-conveyor";
import { recordConfirmedScenarioPatternSuccess, withScenarioFamilyIdentity } from "./scenario-pattern-promotion";
import type { PublicLinkClassification } from "./site-learning-public-link-verification";
import { verifyPublicLink } from "./site-public-link-verifier";
import { parseAuthenticatedPlacementCandidateId, parseSmokeScenarioId } from "../worker/scenario-selection";
import {
  authenticatedPlacementSiteClaimMatches,
  isAuthenticatedPlacementRecoverySiteStatus,
  isAuthenticatedPlacementScenarioStatus,
  readAuthenticatedPlacementSiteClaim
} from "./authenticated-placement-status";
import { resolveAuthenticatedPlacementCanary } from "./authenticated-placement-canary";

const SITE_LEARNING_PLACEMENT_WRITER = buildWriterStamp("site-learning-runner");
import {
  readSitePreparationPlacement,
  withSitePreparationPlacementMetadata
} from "./site-preparation";

export function buildPromotionPublicEvidence(
  classification: PublicLinkClassification,
  reason: string,
  verifiedAt = new Date()
) {
  if (!["strict_dofollow", "public_nofollow", "non_indexable"].includes(classification)) {
    throw new Error(`Cannot promote unusable public-link classification ${classification}`);
  }
  return {
    publicLinkClass: classification as "strict_dofollow" | "public_nofollow" | "non_indexable",
    publicLinkReason: reason,
    publicLinkVerifiedAt: verifiedAt
  };
}

export function resolveLearningPlacementExecutionSchema(input: {
  analysis: unknown;
  draftSchema: unknown;
  siteUrl: string;
}) {
  return resolveAuthenticatedPlacementCanary(input)?.schema ?? null;
}

export function resolveSiteLearningRunnerTickPlan(_env: NodeJS.ProcessEnv = process.env) {
  return {
    learningWavesEnabled: false,
    // Public verification is an invariant, not optional execution authority.
    authenticatedPlacementVerificationEnabled: true
  };
}

@Injectable()
export class SiteLearningRunnerService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(SiteLearningRunnerService.name);
  private timer?: NodeJS.Timeout;
  private processing = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly queue: QueueService,
    private readonly learner: ScenarioRecipeLearner
  ) {}

  onModuleInit() {
    this.timer = setInterval(() => void this.tick(), 15_000);
    this.timer.unref();
    void this.tick();
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }

  async tick() {
    const plan = resolveSiteLearningRunnerTickPlan();
    if (this.processing || (!plan.learningWavesEnabled && !plan.authenticatedPlacementVerificationEnabled)) return;
    this.processing = true;
    try {
      if (plan.learningWavesEnabled) {
        await reconcileInvalidVerifiedLearningAttempts(this.prisma);
        await this.verifyDueAttempts();
      }
      if (plan.authenticatedPlacementVerificationEnabled) await this.verifyDueAuthenticatedPlacements();
      if (!plan.learningWavesEnabled) return;
      await this.resumeCooldownAttempts();
      await this.createRepairAttempts();
      const waves = await this.prisma.learningWave.findMany({
        where: { status: { in: ["queued", "running"] } },
        orderBy: { createdAt: "asc" },
        take: 5
      });
      for (const wave of waves) await this.processWave(wave.id);
    } catch (error) {
      this.logger.error(error instanceof Error ? error.stack : String(error));
    } finally {
      this.processing = false;
    }
  }

  private async processWave(waveId: string) {
    const wave = await this.prisma.learningWave.findUnique({ where: { id: waveId }, include: { attempts: { orderBy: { createdAt: "asc" } } } });
    if (!wave) return;
    const family = readScenarioFamilyConfig(wave.config);
    const familyPauseReason = getScenarioFamilyPauseReason(family, wave.attempts);
    if (familyPauseReason) {
      await this.prisma.learningWave.update({
        where: { id: wave.id },
        data: { status: "paused", counts: { ...countStatuses(wave.attempts), pauseReason: familyPauseReason } }
      });
      return;
    }
    if (shouldPauseForBotRate(wave.attempts.slice(-10))) {
      await this.prisma.learningWave.update({ where: { id: wave.id }, data: { status: "paused", counts: countStatuses(wave.attempts) } });
      return;
    }
    if (wave.status === "queued") await this.prisma.learningWave.update({ where: { id: wave.id }, data: { status: "running", startedAt: new Date() } });

    const running = wave.attempts.filter((attempt) => ["preparing", "queued_job", "running"].includes(attempt.status)).length;
    const slots = Math.max(0, wave.maxConcurrency - running);
    const queued = wave.attempts.filter((attempt) => attempt.status === "queued").slice(0, slots);
    if (queued.length) await this.queue.assertCanAcceptPlacementJobs(queued.length);
    for (const attempt of queued) await this.prepareAttempt(attempt.id);

    const refreshed = await this.prisma.learningWave.findUnique({ where: { id: wave.id }, include: { attempts: true } });
    if (!refreshed) return;
    const counts = countStatuses(refreshed.attempts);
    const unfinished = refreshed.attempts.some((attempt) => ["queued", "preparing", "queued_job", "running", "awaiting_verification", "verifying"].includes(attempt.status)) ||
      refreshed.attempts.some((attempt) => attempt.status === "failed" && attempt.attemptNo === 1 && !refreshed.attempts.some((other) => other.candidateId === attempt.candidateId && other.attemptNo === 2));
    const waitingCooldown = refreshed.attempts.some((attempt) => attempt.status === "cooldown");
    await this.prisma.learningWave.update({
      where: { id: wave.id },
      data: { counts, ...(unfinished ? {} : waitingCooldown ? { status: "paused" } : { status: "completed", completedAt: new Date() }) }
    });
  }

  private async prepareAttempt(attemptId: string) {
    const claimed = await this.prisma.learningAttempt.updateMany({ where: { id: attemptId, status: "queued" }, data: { status: "preparing" } });
    if (!claimed.count) return;
    try {
      const attempt = await this.prisma.learningAttempt.findUnique({
        where: { id: attemptId },
        include: { wave: true, pattern: true, candidate: { include: { site: true, scenario: true } } }
      });
      if (!attempt) throw new TerminalLearningError("Learning attempt not found");
      const candidate = attempt.candidate;
      const site = candidate.site;
      const existingScenario = candidate.scenario;
      if (!site || !existingScenario) throw new TerminalLearningError("Candidate has no site or scenario");
      const authenticatedCanarySchema = resolveLearningPlacementExecutionSchema({
        analysis: candidate.analysis,
        draftSchema: candidate.draftSchema ?? existingScenario.schema,
        siteUrl: site.url
      });
      if (!authenticatedCanarySchema) {
        throw new TerminalLearningError(
          "Learning placement requires a registered account and exact fresh authenticated mapping; run staged registration/mapping first"
        );
      }
      const examples = extractLearningExamples(candidate.analysis, existingScenario.schema);
      const exampleClass = classifyExample(examples[0]);
      const fingerprint = deriveScenarioFingerprint({
        siteUrl: candidate.url,
        exampleUrls: examples,
        analysis: candidate.analysis as Record<string, unknown> | null,
        scenarioSchema: existingScenario.schema
      });
      const family = readScenarioFamilyConfig(attempt.wave.config);
      if (family && (family.fingerprint !== fingerprint || family.placementType !== exampleClass)) {
        throw new TerminalLearningError("Candidate fingerprint does not match the learning-wave family guard");
      }
      const activeReusable = await this.prisma.scenarioPattern.findFirst({
        where: { fingerprint, ...(family ? { placementType: family.placementType } : {}), status: "active", successCount: { gte: 3 } },
        orderBy: { confidence: "desc" }
      });
      if (family?.mode === "verified_expansion" && (!activeReusable || activeReusable.successfulDomains.length < 3)) {
        throw new TerminalLearningError("Verified family lost its three-domain pattern invariant");
      }
      const reusable = attempt.attemptNo > 2 && attempt.pattern?.status !== "disabled" ? attempt.pattern : activeReusable;
      if (activeReusable && activeReusable.successfulDomains.length < 3) throw new Error("Pattern activation invariant failed");

      const runtimeEvidence = attempt.attemptNo > 1 ? await this.loadPreviousRuntimeEvidence(attempt) : undefined;
      const controlledScenarioRepair =
        attempt.attemptNo > 1 && isControlledLearningScenarioRepair(runtimeEvidence?.diagnosticClass, attempt.reason);
      const learned = reusable
        ? { fingerprint, recipe: { ...(reusable.recipe as PlacementRecipe), source: "platform_pattern" as const, fingerprint }, source: "platform_pattern" as const, aiDecision: undefined }
        : await this.learner.learn({
            siteUrl: candidate.url,
            domain: candidate.domain,
            exampleUrls: examples,
            exampleClass,
            analysis: candidate.analysis as Record<string, unknown> | null,
            repairReason: attempt.attemptNo > 1 ? attempt.reason ?? "Repair the previous placement failure" : undefined,
            screenshotDataUrl: attempt.attemptNo > 1 ? await loadLearningScreenshot(attempt.screenshotPath) : undefined,
            runtimeEvidence
          });
      const familyPlacementType = family?.placementType ?? learned.recipe.placementType ?? exampleClass;
      const recipe = withScenarioFamilyIdentity(learned.recipe, {
        fingerprint,
        placementType: familyPlacementType
      });
      if (!recipe) throw new TerminalLearningError("Learned recipe has no scenario family identity");
      const recipeIssues = validateLearnedPlacementRecipe(recipe, { siteUrl: candidate.url, exampleUrls: examples });
      if (recipeIssues.length) throw new TerminalLearningError(recipeIssues.join("; "));
      if (reusable?.status === "disabled") throw new TerminalLearningError("Scenario pattern is disabled after repeated failures");

      // Recipe learning still groups and promotes reusable families, but the
      // production write itself must execute the exact authenticated canary.
      // Never reintroduce runtime placement discovery here.
      const schema = authenticatedCanarySchema;
      const schemaIssues = validateScenarioSchema(schema);
      if (schemaIssues.length) throw new TerminalLearningError(`Learned scenario is unsafe: ${schemaIssues.join("; ")}`);

      const created = await this.prisma.$transaction(async (tx) => {
        await tx.site.update({
          where: { id: site.id },
          data: {
            automationAllowed: true,
            executorType: "playwright",
            requiresEmail: recipe.requiresEmail ?? site.requiresEmail,
            requiresCaptcha: Boolean(recipe.captchaKinds?.length) || site.requiresCaptcha,
            supportsAnchor: true,
            supportsDescription: true,
            ...(controlledScenarioRepair
              ? {
                  status: site.status === "active" ? "active" : "candidate",
                  disabledUntil: null,
                  errorStreak: 0
                }
              : {})
          }
        });
        const updatedScenario = await tx.siteScenario.update({
          where: { id: existingScenario.id },
          data: { schema: schema as Prisma.InputJsonValue, lastSmokeStatus: "queued", lastSmokeAt: new Date(), lastSmokeMessage: "Learning wave smoke queued" },
          include: { site: true }
        });
        await tx.learningAttempt.update({
          where: { id: attempt.id },
          data: {
            patternId: reusable?.id ?? null,
            recipe: recipe as Prisma.InputJsonValue,
            aiDecision: learned.aiDecision ? learned.aiDecision as Prisma.InputJsonValue : undefined
          }
        });
        const smoke = await createScenarioSmokeJob(tx, updatedScenario, {
          targetUrl: attempt.targetUrl,
          anchor: attempt.anchor ?? undefined,
          description: attempt.wave.description ?? undefined,
          timeoutSeconds: 240,
          maxAttempts: 1,
          learningAttemptId: attempt.id,
          projectNumber: `LEARN-${attempt.domain.replace(/[^a-z0-9]+/gi, "-").slice(0, 35)}-${Date.now()}`
        });
        await tx.learningAttempt.update({ where: { id: attempt.id }, data: { status: "queued_job", jobId: smoke.job.id } });
        return smoke.job;
      });
      await this.queue.addPlacementJob(created.id, { priority: Math.max(1, 100 - created.priority) });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const resourceContention = /resource was leased|no active proxy|no available email|currently leased/i.test(message);
      await this.prisma.learningAttempt.updateMany({
        where: { id: attemptId, status: { in: ["preparing", "queued_job"] } },
        data: { status: resourceContention ? "queued" : error instanceof TerminalLearningError ? "terminal_blocked" : "failed", reason: message.slice(0, 1000) }
      });
    }
  }

  private async loadPreviousRuntimeEvidence(attempt: { waveId: string; candidateId: string; attemptNo: number }) {
    const previousAttempt = await this.prisma.learningAttempt.findFirst({
      where: {
        waveId: attempt.waveId,
        candidateId: attempt.candidateId,
        attemptNo: { lt: attempt.attemptNo },
        jobId: { not: null }
      },
      orderBy: { attemptNo: "desc" },
      select: { jobId: true }
    });
    if (!previousAttempt?.jobId) return undefined;
    const error = await this.prisma.errorRecord.findFirst({
      where: { jobId: previousAttempt.jobId },
      orderBy: { createdAt: "desc" },
      select: {
        stage: true,
        message: true,
        diagnosticClass: true,
        context: true,
        htmlFragment: true
      }
    });
    return error ?? undefined;
  }

  private async createRepairAttempts() {
    const failed = await this.prisma.learningAttempt.findMany({
      where: { status: "failed", attemptNo: 1, wave: { status: "running" } },
      orderBy: { updatedAt: "asc" },
      take: 20,
      include: { wave: { select: { config: true } } }
    });
    for (const attempt of failed) {
      const family = readScenarioFamilyConfig(attempt.wave.config);
      if (family && family.mode !== "verified_expansion") continue;
      const exists = await this.prisma.learningAttempt.findFirst({ where: { waveId: attempt.waveId, candidateId: attempt.candidateId, attemptNo: 2 } });
      const attempts24h = await this.prisma.learningAttempt.count({ where: { candidateId: attempt.candidateId, createdAt: { gte: new Date(Date.now() - 24 * 60 * 60 * 1000) } } });
      if (!exists && attempts24h < 2) {
        await this.prisma.learningAttempt.create({
          data: {
            waveId: attempt.waveId,
            candidateId: attempt.candidateId,
            domain: attempt.domain,
            status: "queued",
            stage: attempt.stage,
            attemptNo: 2,
            targetUrl: attempt.targetUrl,
            anchor: attempt.anchor,
            screenshotPath: attempt.screenshotPath,
            tracePath: attempt.tracePath,
            logPath: attempt.logPath,
            reason: attempt.reason
          }
        });
      }
    }
  }

  private async resumeCooldownAttempts() {
    const due = await this.prisma.learningAttempt.findMany({
      where: { status: "cooldown", delayedVerificationAt: { lte: new Date() } },
      orderBy: { delayedVerificationAt: "asc" },
      take: 20,
      include: { wave: { select: { config: true } } }
    });
    for (const attempt of due) {
      const family = readScenarioFamilyConfig(attempt.wave.config);
      if (family && family.mode !== "verified_expansion") {
        await this.prisma.learningAttempt.update({
          where: { id: attempt.id },
          data: { status: "terminal_blocked", reason: `${attempt.reason ?? "Temporary blocker"}; automatic retry disabled for ${family.mode} family` }
        });
        continue;
      }
      const since = new Date(Date.now() - 24 * 60 * 60 * 1000);
      const attempts24h = await this.prisma.learningAttempt.count({ where: { candidateId: attempt.candidateId, createdAt: { gte: since } } });
      if (attempts24h >= 2) {
        const oldest = await this.prisma.learningAttempt.findFirst({ where: { candidateId: attempt.candidateId, createdAt: { gte: since } }, orderBy: { createdAt: "asc" } });
        await this.prisma.learningAttempt.update({ where: { id: attempt.id }, data: { delayedVerificationAt: new Date((oldest?.createdAt.getTime() ?? Date.now()) + 24 * 60 * 60 * 1000 + 60_000) } });
        continue;
      }
      const concurrent = await this.prisma.learningAttempt.findFirst({ where: { candidateId: attempt.candidateId, status: { in: ["queued", "preparing", "queued_job", "running", "awaiting_verification", "verifying"] } } });
      if (concurrent) continue;
      const latest = await this.prisma.learningAttempt.findFirst({ where: { candidateId: attempt.candidateId }, orderBy: { attemptNo: "desc" } });
      await this.prisma.$transaction([
        this.prisma.learningAttempt.update({ where: { id: attempt.id }, data: { status: "cooldown_retried" } }),
        this.prisma.learningAttempt.create({
          data: {
            waveId: attempt.waveId,
            candidateId: attempt.candidateId,
            patternId: attempt.patternId,
            domain: attempt.domain,
            status: "queued",
            stage: attempt.stage,
            attemptNo: (latest?.attemptNo ?? attempt.attemptNo) + 1,
            targetUrl: attempt.targetUrl,
            anchor: attempt.anchor,
            recipe: attempt.recipe ?? undefined,
            screenshotPath: attempt.screenshotPath,
            tracePath: attempt.tracePath,
            logPath: attempt.logPath,
            reason: `Cooldown resumed after: ${attempt.reason ?? "temporary blocker"}`
          }
        }),
        this.prisma.learningWave.update({ where: { id: attempt.waveId }, data: { status: "running", completedAt: null } })
      ]);
    }
  }

  private async verifyDueAttempts() {
    const now = new Date();
    await this.prisma.learningAttempt.updateMany({
      where: {
        status: "verifying",
        delayedVerificationAt: { lte: new Date(now.getTime() - 10 * 60 * 1000) }
      },
      data: {
        status: "awaiting_verification",
        delayedVerificationAt: now,
        reason: "Reclaimed after a stale delayed-verification claim"
      }
    });
    const attempts = await this.prisma.learningAttempt.findMany({
      where: { status: "awaiting_verification", delayedVerificationAt: { lte: now } },
      include: { candidate: { include: { site: true, scenario: true } }, pattern: true, wave: { select: { config: true } } },
      take: 10
    });
    for (const attempt of attempts) {
      const claimed = await this.prisma.learningAttempt.updateMany({
        where: { id: attempt.id, status: "awaiting_verification", delayedVerificationAt: attempt.delayedVerificationAt },
        data: { status: "verifying", delayedVerificationAt: now }
      });
      if (!claimed.count) continue;
      try {
        await this.verifyAttempt(attempt);
      } catch (error) {
        await this.prisma.learningAttempt.updateMany({
          where: { id: attempt.id, status: "verifying" },
          data: {
            status: "awaiting_verification",
            delayedVerificationAt: new Date(Date.now() + 60_000),
            reason: `Delayed verification will retry after an internal error: ${error instanceof Error ? error.message : String(error)}`
          }
        });
        throw error;
      }
    }
  }

  /**
   * Authenticated canaries are ordinary Job/Placement evidence, but they do
   * not belong to a LearningWave. Reuse the same delayed public verifier and
   * promote their family without manufacturing a LearningAttempt row.
   *
   * The second query is a bounded compatibility path for canaries completed
   * before `awaiting_verification` was introduced. Exact selection tokens and
   * the scenario's lastSmokeJobId still have to agree before it is claimed.
   */
  private async verifyDueAuthenticatedPlacements() {
    const now = new Date();
    const cutoff = new Date(now.getTime() - 15 * 60 * 1000);
    const legacyJobIds = authenticatedPlacementLegacyBackfillJobIds(
      process.env.AUTHENTICATED_PLACEMENT_LEGACY_BACKFILL_JOB_IDS
    );
    const [awaitingScenarios, legacyJobs] = await Promise.all([
      this.prisma.siteScenario.findMany({
        where: authenticatedPlacementDueWhere(now),
        include: { site: true, intakeCandidates: true },
        orderBy: { lastSmokeAt: "asc" },
        take: 20
      }),
      legacyJobIds.length === 0 ? Promise.resolve([]) : this.prisma.job.findMany({
        where: {
          id: { in: legacyJobIds },
          status: "succeeded",
          finishedAt: { lte: cutoff },
          selectionReason: { contains: "authenticated_placement:" },
          placement: { status: "succeeded" }
        },
        select: { id: true },
        orderBy: { finishedAt: "desc" },
        take: 20
      })
    ]);

    const scenarios = new Map(awaitingScenarios.map((scenario) => [scenario.id, { scenario, legacy: false }]));
    for (const legacyJob of legacyJobs) {
      if ([...scenarios.values()].some((entry) => entry.scenario.lastSmokeJobId === legacyJob.id)) continue;
      const job = await this.prisma.job.findUnique({ where: { id: legacyJob.id }, select: { selectionReason: true } });
      const scenarioId = parseSmokeScenarioId(job?.selectionReason ?? null);
      if (!scenarioId || scenarios.has(scenarioId)) continue;
      const scenario = await this.prisma.siteScenario.findUnique({
        where: { id: scenarioId },
        include: { site: true, intakeCandidates: true }
      });
      if (
        scenario?.lastSmokeJobId === legacyJob.id &&
        scenario.lastSmokeStatus === "succeeded" &&
        scenario.lastSmokeMessage === "Smoke job passed" &&
        scenario.lastSmokeAt && scenario.lastSmokeAt <= cutoff
      ) scenarios.set(scenario.id, { scenario, legacy: true });
    }

    for (const entry of scenarios.values()) {
      await this.verifyAuthenticatedPlacementScenario(entry.scenario, entry.legacy);
    }
  }

  private async verifyAuthenticatedPlacementScenario(
    scenario: Prisma.SiteScenarioGetPayload<{ include: { site: true; intakeCandidates: true } }>,
    legacy = false
  ) {
    if (!scenario.lastSmokeJobId) return;
    const job = await this.prisma.job.findUnique({
      where: { id: scenario.lastSmokeJobId },
      include: { site: true, targetLink: true, placement: true }
    });
    const candidateId = parseAuthenticatedPlacementCandidateId(job?.selectionReason ?? null);
    const smokeScenarioId = parseSmokeScenarioId(job?.selectionReason ?? null);
    const candidate = resolveAuthenticatedPlacementCandidate(
      scenario.intakeCandidates,
      candidateId,
      job?.id ?? null
    );
    const evidenceFailure = authenticatedPlacementEvidenceFailure({ scenario, candidate, job, smokeScenarioId });
    const approvedSiteClaim = readAuthenticatedPlacementSiteClaim(scenario.schema);
    const siteClaim = {
      expectedSiteStatus: approvedSiteClaim?.status ?? scenario.site.status,
      expectedSiteUpdatedAt: approvedSiteClaim?.updatedAt ?? scenario.site.updatedAt
    };
    // Compatibility backfill is read-only unless every historical linkage is
    // still exact. A stale allowlisted job must never demote current state.
    if (legacy && (evidenceFailure || authenticatedPlacementActivationBlockReason(scenario, true))) return;

    const claimStartedAt = new Date();
    const verificationClaim = { ...siteClaim, expectedScenarioLastSmokeAt: claimStartedAt };
    const claimed = await this.prisma.siteScenario.updateMany({
      where: {
        id: scenario.id,
        lastSmokeJobId: scenario.lastSmokeJobId,
        lastSmokeStatus: scenario.lastSmokeStatus,
        lastSmokeAt: scenario.lastSmokeAt,
        ...(legacy ? { lastSmokeMessage: "Smoke job passed" } : {})
      },
      data: {
        lastSmokeStatus: "verifying",
        lastSmokeAt: claimStartedAt,
        lastSmokeMessage: "Clean-context delayed verification running"
      }
    });
    if (!claimed.count) return;
    if (evidenceFailure) {
      await this.failAuthenticatedPlacementVerification(
        scenario.id,
        candidate?.id,
        scenario.lastSmokeJobId,
        evidenceFailure,
        { legacy, ...verificationClaim }
      );
      return;
    }
    const activationBlockReason = authenticatedPlacementActivationBlockReason(scenario, legacy);
    if (activationBlockReason) {
      await this.failAuthenticatedPlacementVerification(
        scenario.id,
        candidate!.id,
        job!.id,
        activationBlockReason,
        { legacy, ...verificationClaim }
      );
      return;
    }

    const familyEvidence = authenticatedPlacementFamilyEvidence(candidate!, scenario.schema, job!.placement!.placedUrl);
    if (!familyEvidence) {
      await this.failAuthenticatedPlacementVerification(
        scenario.id,
        candidate!.id,
        job!.id,
        "Authenticated placement has no stable scenario family identity",
        { legacy, ...verificationClaim }
      );
      return;
    }

    let acceptedClassification: PublicLinkClassification | null = null;
    try {
      const result = await verifyPublicLink({
        placedUrl: job!.placement!.placedUrl,
        targetUrl: job!.targetLink!.url,
        expectedAnchor: familyEvidence.family.placementType === "profile" ? null : job!.targetLink!.anchor
      });
      if (!result.ok) {
        if (result.cooldown) {
          await this.prisma.$transaction(async (tx) => {
            const released = await tx.siteScenario.updateMany({
              where: { id: scenario.id, lastSmokeJobId: job!.id, lastSmokeStatus: "verifying" },
              data: {
                lastSmokeStatus: "awaiting_verification",
                lastSmokeAt: new Date(),
                lastSmokeMessage: result.reason
              }
            });
            if (!released.count) return;
            await tx.siteIntakeCandidate.updateMany({
              where: { id: candidate!.id, scenarioId: scenario.id },
              data: { status: "testing", testStatus: "running", reason: result.reason }
            });
          });
        } else {
          await this.failAuthenticatedPlacementVerification(
            scenario.id,
            candidate!.id,
            job!.id,
            result.reason,
            {
              legacy,
              family: familyEvidence.family,
              domain: candidate!.domain,
              classification: result.classification,
              placedUrl: job!.placement!.placedUrl,
              ...verificationClaim
            }
          );
        }
        return;
      }
      acceptedClassification = result.classification;

      await this.prisma.$transaction(async (tx) => {
        const publicEvidence = buildPromotionPublicEvidence(result.classification, result.reason);
        const stillOwned = await tx.siteScenario.updateMany({
          where: {
            id: scenario.id,
            lastSmokeJobId: job!.id,
            lastSmokeStatus: "verifying",
            lastSmokeAt: claimStartedAt,
            status: { in: ["candidate", "active"] }
          },
          data: { lastSmokeMessage: "Clean-context delayed verification finalizing" }
        });
        if (!stillOwned.count) throw new AuthenticatedPlacementClaimLostError();

        await tx.placement.updateMany({
          where: { jobId: job!.id, siteId: scenario.siteId, placedUrl: job!.placement!.placedUrl },
          data: { ...publicEvidence, ...SITE_LEARNING_PLACEMENT_WRITER }
        });

        const patternResult = await recordConfirmedScenarioPatternSuccess(tx, {
          jobId: job!.id,
          siteId: scenario.siteId,
          domain: candidate!.domain,
          placedUrl: job!.placement!.placedUrl,
          publicLinkClass: result.classification,
          recipe: familyEvidence.recipe,
          family: familyEvidence.family
        });
        if (!patternResult.confirmed) {
          throw new AuthenticatedPlacementTerminalError(patternResult.reason);
        }
        const now = publicEvidence.publicLinkVerifiedAt;
        if (isSitePreparationPlacementVerification(candidate?.analysis, job!.id)) {
          const finalizedScenario = await tx.siteScenario.updateMany({
            where: { id: scenario.id, lastSmokeJobId: job!.id, lastSmokeStatus: "verifying" },
            data: {
              schema: { ...(readRecord(scenario.schema) ?? {}), placementRecipe: patternResult.recipe } as unknown as Prisma.InputJsonValue,
              lastSmokeStatus: "succeeded",
              lastSmokeAt: now,
              lastSmokeMessage: "Smoke and delayed clean-context verification passed; awaiting operator promotion"
            }
          });
          if (!finalizedScenario.count) throw new AuthenticatedPlacementClaimLostError();
          const updatedSite = await tx.site.updateMany({
            where: {
              id: scenario.siteId,
              status: siteClaim.expectedSiteStatus,
              updatedAt: siteClaim.expectedSiteUpdatedAt
            },
            data: {
              automationAllowed: true,
              ...publicEvidence,
              publicLinkSourceJobId: job!.id,
              disabledUntil: null,
              errorStreak: 0,
              lastCheckedAt: now
            }
          });
          if (!updatedSite.count) throw new AuthenticatedPlacementSiteClaimLostError();
          const updatedCandidate = await tx.siteIntakeCandidate.updateMany({
            where: { id: candidate!.id, scenarioId: scenario.id },
            data: {
              status: "passed",
              testStatus: "passed",
              queuedTests: 0,
              passedTests: legacy ? Math.max(1, candidate!.passedTests) : Math.max(1, candidate!.passedTests + 1),
              reason: "Authenticated placement smoke and delayed verification passed; awaiting operator promotion",
              analysis: withSitePreparationPlacementMetadata(candidate!.analysis as Record<string, unknown>, {
                status: "ready_for_promotion",
                placementJobId: job!.id,
                smokeJobId: job!.id,
                placedUrl: job!.placement!.placedUrl,
                publicLinkClass: result.classification,
                verificationStatus: "verified_public",
                completedAt: now.toISOString(),
                nextAction: "Public evidence is ready. Operator promotion is required before Site becomes active."
              }) as Prisma.InputJsonValue
            }
          });
          if (!updatedCandidate.count) throw new AuthenticatedPlacementClaimLostError();
          await reconcilePlacementJobProjectStatusTx(tx, job!.id);
          return;
        }
        const targetSiteStatus = "active" as const;
        const activatedScenario = await tx.siteScenario.updateMany({
          where: { id: scenario.id, lastSmokeJobId: job!.id, lastSmokeStatus: "verifying" },
          data: {
            schema: { ...(readRecord(scenario.schema) ?? {}), placementRecipe: patternResult.recipe } as unknown as Prisma.InputJsonValue,
            status: "active",
            lastSmokeStatus: "succeeded",
            lastSmokeAt: now,
            lastSmokeMessage: "Smoke and delayed clean-context verification passed"
          }
        });
        if (!activatedScenario.count) throw new AuthenticatedPlacementClaimLostError();
        const activatedSite = await tx.site.updateMany({
          where: {
            id: scenario.siteId,
            status: siteClaim.expectedSiteStatus,
            updatedAt: siteClaim.expectedSiteUpdatedAt,
            ...(legacy ? { automationAllowed: true } : {})
          },
          data: {
            status: targetSiteStatus,
            automationAllowed: true,
            ...publicEvidence,
            publicLinkSourceJobId: job!.id,
            disabledUntil: null,
            errorStreak: 0,
            lastCheckedAt: now
          }
        });
        if (!activatedSite.count) throw new AuthenticatedPlacementSiteClaimLostError();
        const promotedCandidate = await tx.siteIntakeCandidate.updateMany({
          where: { id: candidate!.id, scenarioId: scenario.id },
          data: {
            status: "promoted",
            testStatus: "passed",
            passedTests: legacy ? Math.max(1, candidate!.passedTests) : { increment: 1 },
            reason: "Promoted after authenticated placement smoke and delayed verification"
          }
        });
        if (!promotedCandidate.count) throw new AuthenticatedPlacementClaimLostError();
        await reconcilePlacementJobProjectStatusTx(tx, job!.id);
      });
    } catch (error) {
      if (error instanceof AuthenticatedPlacementClaimLostError) return;
      if (error instanceof AuthenticatedPlacementSiteClaimLostError) {
        await this.failAuthenticatedPlacementVerification(
          scenario.id,
          candidate!.id,
          job!.id,
          "Site state changed after the authenticated placement canary was approved",
          {
            legacy,
            classification: acceptedClassification ?? undefined,
            placedUrl: job!.placement!.placedUrl,
            ...verificationClaim
          }
        );
        return;
      }
      if (error instanceof AuthenticatedPlacementTerminalError) {
        await this.failAuthenticatedPlacementVerification(
          scenario.id,
          candidate!.id,
          job!.id,
          error.message,
          {
            legacy,
            family: familyEvidence.family,
            domain: candidate!.domain,
            classification: acceptedClassification ?? undefined,
            placedUrl: job!.placement!.placedUrl,
            ...verificationClaim
          }
        );
        return;
      }
      const reason = `Delayed verification failed: ${error instanceof Error ? error.message : String(error)}`;
      this.logger.warn(reason);
      await this.prisma.$transaction(async (tx) => {
        const released = await tx.siteScenario.updateMany({
          where: { id: scenario.id, lastSmokeJobId: job!.id, lastSmokeStatus: "verifying" },
          data: { lastSmokeStatus: "awaiting_verification", lastSmokeAt: new Date(), lastSmokeMessage: reason }
        });
        if (!released.count) return;
        await tx.siteIntakeCandidate.updateMany({
          where: { id: candidate!.id, scenarioId: scenario.id },
          data: { status: "testing", testStatus: "running", reason }
        });
      });
    }
  }

  private async failAuthenticatedPlacementVerification(
    scenarioId: string,
    candidateId: string | undefined,
    jobId: string,
    reason: string,
    options: {
      legacy?: boolean;
      family?: { fingerprint: string; placementType: string };
      domain?: string;
      classification?: PublicLinkClassification;
      placedUrl?: string;
      expectedSiteStatus?: string;
      expectedSiteUpdatedAt?: Date;
      expectedScenarioLastSmokeAt?: Date;
    } = {}
  ) {
    const classification = options.classification;
    const placementOnly = classification === "public_nofollow" || classification === "non_indexable";
    await this.prisma.$transaction(async (tx) => {
      const currentScenario = await tx.siteScenario.findUnique({
        where: { id: scenarioId },
        select: {
          siteId: true,
          site: { select: { status: true, notes: true, updatedAt: true } }
        }
      });
      if (!currentScenario) return;
      const phaseCCandidate = candidateId
        ? await tx.siteIntakeCandidate.findUnique({ where: { id: candidateId }, select: { analysis: true, scenarioId: true } })
        : null;
      const phaseCStopsBeforeActive = Boolean(
        phaseCCandidate?.scenarioId === scenarioId &&
          isSitePreparationPlacementVerification(phaseCCandidate.analysis, jobId)
      );
      const expectedSiteClaimMatches = !options.expectedSiteStatus || !options.expectedSiteUpdatedAt ||
        authenticatedPlacementSiteClaimMatches(currentScenario.site, {
          status: options.expectedSiteStatus,
          updatedAt: options.expectedSiteUpdatedAt
        });
      const otherPassedScenarios = placementOnly
        ? await tx.siteScenario.count({
            where: {
              siteId: currentScenario.siteId,
              id: { not: scenarioId },
              status: "active",
              lastSmokeStatus: "succeeded"
            }
          })
        : 0;
      const placementOnlySiteStatusAllowed = options.legacy
        ? isAuthenticatedPlacementScenarioStatus(currentScenario.site.status)
        : isAuthenticatedPlacementRecoverySiteStatus(currentScenario.site.status);
      const activatePlacementOnly = !phaseCStopsBeforeActive && placementOnly && otherPassedScenarios === 0 &&
        placementOnlySiteStatusAllowed && expectedSiteClaimMatches;
      const failed = await tx.siteScenario.updateMany({
        where: {
          id: scenarioId,
          lastSmokeJobId: jobId,
          lastSmokeStatus: "verifying",
          status: { in: ["candidate", "active"] },
          ...(options.expectedScenarioLastSmokeAt ? { lastSmokeAt: options.expectedScenarioLastSmokeAt } : {})
        },
        data: {
          status: activatePlacementOnly ? "active" : undefined,
          lastSmokeStatus: activatePlacementOnly || (phaseCStopsBeforeActive && placementOnly) ? "succeeded" : "failed",
          lastSmokeAt: new Date(),
          lastSmokeMessage: activatePlacementOnly
            ? `Placement-only verified (${classification}): ${reason}`
            : phaseCStopsBeforeActive && placementOnly
            ? `Placement-only verified (${classification}); awaiting operator promotion`
            : reason
        }
      });
      if (!failed.count) return;
      const verifiedAt = new Date();
      if (classification) {
        if (!options.placedUrl) throw new Error("Public-link classification requires the exact verified placement URL");
        const classifiedPlacement = await tx.placement.updateMany({
          where: { jobId, siteId: currentScenario.siteId, placedUrl: options.placedUrl },
          data: {
            publicLinkClass: classification,
            publicLinkReason: reason,
            publicLinkVerifiedAt: verifiedAt,
            ...SITE_LEARNING_PLACEMENT_WRITER,
          }
        });
        if (classifiedPlacement.count !== 1) throw new Error("Verified placement changed before classification was recorded");
        await reconcilePlacementJobProjectStatusTx(tx, jobId);
        if (phaseCStopsBeforeActive && placementOnly) {
          await tx.site.updateMany({
            where: { id: currentScenario.siteId, status: currentScenario.site.status, updatedAt: currentScenario.site.updatedAt },
            data: {
              automationAllowed: true,
              publicLinkClass: classification,
              publicLinkReason: reason,
              publicLinkVerifiedAt: verifiedAt,
              publicLinkSourceJobId: jobId,
              disabledUntil: null,
              errorStreak: 0,
              lastCheckedAt: verifiedAt
            }
          });
        }
      }
      if (candidateId) {
        const candidate = await tx.siteIntakeCandidate.findUnique({ where: { id: candidateId } });
        if (candidate?.scenarioId === scenarioId) {
          const phaseCPlacement = readSitePreparationPlacement(candidate.analysis);
          await tx.siteIntakeCandidate.update({
            where: { id: candidateId },
            data: {
              status: phaseCStopsBeforeActive && placementOnly ? "passed" : "manual_review",
              testStatus: phaseCStopsBeforeActive && placementOnly ? "passed" : "manual_review",
              queuedTests: phaseCStopsBeforeActive && placementOnly ? 0 : undefined,
              passedTests: phaseCStopsBeforeActive && placementOnly ? Math.max(1, candidate.passedTests + 1) : options.legacy ? Math.max(0, candidate.passedTests - 1) : candidate.passedTests,
              manualReviewTests: phaseCStopsBeforeActive && placementOnly ? candidate.manualReviewTests : candidate.manualReviewTests + 1,
              reason: phaseCStopsBeforeActive && placementOnly ? "Placement-only public evidence verified; awaiting operator promotion" : reason,
              ...(phaseCPlacement
                ? {
                    analysis: withSitePreparationPlacementMetadata(candidate.analysis as Record<string, unknown>, {
                      status: classification === "public_nofollow" || classification === "non_indexable" ? "ready_for_promotion" : "placement_failed",
                      placementJobId: jobId,
                      smokeJobId: jobId,
                      placedUrl: options.placedUrl,
                      publicLinkClass: classification ?? null,
                      verificationStatus: classification === "public_nofollow" || classification === "non_indexable" ? "verified_public" : "blocked",
                      blockerCode: classification ? null : "public_verification_failed",
                      blockerDetails: classification === "public_nofollow" || classification === "non_indexable" ? null : reason,
                      completedAt: new Date().toISOString(),
                      nextAction: classification === "public_nofollow" || classification === "non_indexable"
                        ? "Placement-only public evidence is verified; operator promotion is still required."
                        : "Public verification failed; do not promote until evidence is fixed."
                    }) as Prisma.InputJsonValue
                  }
                : {})
            }
          });
        }
      }
      if (options.family && options.domain && !placementOnly) {
        await recordScenarioPatternFamilyFailure(tx, options.family, options.domain, reason);
      }
      if (activatePlacementOnly) {
        const site = currentScenario.site;
        const placementOnlyReason = `Placement-only classification ${classification}: ${reason}`.slice(0, 1_000);
        const updatedSite = await tx.site.updateMany({
          where: { id: currentScenario.siteId, status: site.status, updatedAt: site.updatedAt },
          data: {
            status: "active",
            automationAllowed: true,
            publicLinkClass: classification,
            publicLinkReason: reason,
            publicLinkVerifiedAt: verifiedAt,
            publicLinkSourceJobId: jobId,
            disabledUntil: null,
            notes: appendUniqueNote(site.notes, placementOnlyReason)
          }
        });
        if (updatedSite.count !== 1) throw new AuthenticatedPlacementClaimLostError();
        if (site.status !== "active") {
          await tx.siteStatusHistory.create({
            data: {
              siteId: currentScenario.siteId,
              from: site.status,
              to: "active",
              reason: placementOnlyReason
            }
          });
        }
        return;
      }
      const remainingPassedScenarios = await tx.siteScenario.count({
        where: {
          siteId: currentScenario.siteId,
          status: "active",
          lastSmokeStatus: "succeeded"
        }
      });
      if (remainingPassedScenarios > 0) return;
      const site = await tx.site.findUnique({
        where: { id: currentScenario.siteId },
        select: { status: true, notes: true, updatedAt: true }
      });
      const lateSiteClaimMatches = site && (!options.expectedSiteStatus || !options.expectedSiteUpdatedAt ||
        authenticatedPlacementSiteClaimMatches(site, {
          status: options.expectedSiteStatus,
          updatedAt: options.expectedSiteUpdatedAt
        }));
      if (site?.status !== "active" || !lateSiteClaimMatches) return;
      const demotionReason = `Strict delayed placement verification failed: ${reason}`.slice(0, 1_000);
      const demoted = await tx.site.updateMany({
        where: { id: currentScenario.siteId, status: site.status, updatedAt: site.updatedAt },
        data: {
          status: "manual_review",
          automationAllowed: false,
          publicLinkClass: classification,
          publicLinkReason: classification ? reason : undefined,
          publicLinkVerifiedAt: classification ? verifiedAt : undefined,
          publicLinkSourceJobId: classification ? jobId : undefined,
          notes: [site.notes, demotionReason].filter(Boolean).join("\n")
        }
      });
      if (!demoted.count) return;
      await tx.siteStatusHistory.create({
        data: {
          siteId: currentScenario.siteId,
          from: "active",
          to: "manual_review",
          reason: demotionReason
        }
      });
    });
  }

  private async verifyAttempt(attempt: Prisma.LearningAttemptGetPayload<{ include: { candidate: { include: { site: true, scenario: true } }; pattern: true; wave: { select: { config: true } } } }>) {
    if (!attempt.placedUrl || !attempt.candidate.site || !attempt.candidate.scenario) return;
    const placementType = readRecord(attempt.recipe)?.placementType;
    const result = await verifyPublicLink({
      placedUrl: attempt.placedUrl,
      targetUrl: attempt.targetUrl,
      expectedAnchor: placementType === "profile" ? null : attempt.anchor
    });
    if (!result.ok) {
      await this.prisma.$transaction(async (tx) => {
        await tx.learningAttempt.update({
          where: { id: attempt.id },
          data: { status: result.cooldown ? "cooldown" : "failed", reason: result.reason }
        });
        await tx.placement.updateMany({
          where: {
            jobId: attempt.jobId ?? "__missing__",
            siteId: attempt.candidate.site!.id,
            placedUrl: attempt.placedUrl!
          },
          data: { publicLinkClass: result.classification, publicLinkReason: result.reason, publicLinkVerifiedAt: new Date(), ...SITE_LEARNING_PLACEMENT_WRITER }
        });
        if (attempt.jobId) await reconcilePlacementJobProjectStatusTx(tx, attempt.jobId);
      });
      if (result.classification !== "public_nofollow" && result.classification !== "non_indexable") {
        await this.recordPatternFailure(attempt.patternId, attempt.domain, result.reason);
      }
      return;
    }
    await this.prisma.$transaction(async (tx) => {
      const publicEvidence = buildPromotionPublicEvidence(result.classification, result.reason);
      const targetSiteStatus = "active" as const;
      await tx.placement.updateMany({
        where: { jobId: attempt.jobId ?? "__missing__", siteId: attempt.candidate.site!.id, placedUrl: attempt.placedUrl! },
        data: { ...publicEvidence, ...SITE_LEARNING_PLACEMENT_WRITER }
      });
      const family = readScenarioFamilyConfig(attempt.wave.config);
      const patternResult = await recordConfirmedScenarioPatternSuccess(tx, {
        attemptId: attempt.id,
        jobId: attempt.jobId,
        siteId: attempt.candidate.site!.id,
        domain: attempt.domain,
        placedUrl: attempt.placedUrl,
        publicLinkClass: result.classification,
        recipe: attempt.recipe,
        family
      });
      if (!patternResult.confirmed) {
        await tx.learningAttempt.update({
          where: { id: attempt.id },
          data: { status: "failed", diagnosticClass: "unconfirmed_placement_job", reason: patternResult.reason }
        });
        return;
      }
      const confirmedSchema = ensureInstructionStep(
        applyPlacementRecipeToSchema(attempt.candidate.scenario!.schema, patternResult.recipe),
        patternResult.recipe,
        extractLearningExamples(attempt.candidate.analysis, attempt.candidate.scenario!.schema)
      );
      const schemaIssues = validateScenarioSchema(confirmedSchema);
      if (schemaIssues.length) throw new Error(`Confirmed scenario is unsafe: ${schemaIssues.join("; ")}`);
      await tx.learningAttempt.update({ where: { id: attempt.id }, data: { status: "verified", verifiedAt: publicEvidence.publicLinkVerifiedAt, reason: "Clean-context delayed verification passed" } });
      await tx.siteScenario.update({ where: { id: attempt.candidate.scenario!.id }, data: { schema: confirmedSchema as Prisma.InputJsonValue, status: "active", lastSmokeStatus: "succeeded", lastSmokeAt: publicEvidence.publicLinkVerifiedAt, lastSmokeMessage: "Smoke and delayed clean-context verification passed" } });
      const activatedSite = await tx.site.updateMany({
        where: { id: attempt.candidate.site!.id, status: { in: ["candidate", "active"] } },
        data: {
          status: targetSiteStatus,
          automationAllowed: true,
          ...publicEvidence,
          publicLinkSourceJobId: attempt.jobId,
          disabledUntil: null,
          errorStreak: 0,
          lastCheckedAt: publicEvidence.publicLinkVerifiedAt
        }
      });
      if (activatedSite.count !== 1) throw new Error("Site state changed while delayed verification was running");
      await tx.siteIntakeCandidate.update({ where: { id: attempt.candidateId }, data: { status: "promoted", testStatus: "passed", passedTests: { increment: 1 }, reason: "Promoted after learning smoke and delayed verification" } });
      if (attempt.jobId) await reconcilePlacementJobProjectStatusTx(tx, attempt.jobId);
    });
  }

  private async recordPatternFailure(patternId: string | null, domain: string, reason: string) {
    if (!patternId) return;
    const pattern = await this.prisma.scenarioPattern.findUnique({ where: { id: patternId } });
    if (!pattern) return;
    const errorClass = classifyFailure(reason);
    const repeated = pattern.lastErrorClass === errorClass ? pattern.consecutiveFailureCount + 1 : 1;
    const failedDomains = unique([...pattern.failedDomains, domain]);
    await this.prisma.scenarioPattern.update({
      where: { id: pattern.id },
      data: { failureCount: { increment: 1 }, failedDomains, lastErrorClass: errorClass, consecutiveFailureCount: repeated, status: repeated >= 5 ? "disabled" : pattern.status }
    });
  }
}

class TerminalLearningError extends Error {}
class AuthenticatedPlacementClaimLostError extends Error {}
class AuthenticatedPlacementSiteClaimLostError extends Error {}
class AuthenticatedPlacementTerminalError extends Error {}

function ensureInstructionStep(schema: unknown, recipe: PlacementRecipe, examples: string[]) {
  const record = readRecord(schema);
  if (!record || record.kind !== "playwright_steps") return schema;
  const steps = Array.isArray(record.steps) ? [...record.steps] : [];
  if (!steps.some((step) => readRecord(step)?.action === "followPlacementInstructions")) {
    steps.push({ action: "followPlacementInstructions", recipe, titleValue: "{{anchor}}", descriptionValue: "{{description}}", linkValue: "{{plainUrl}}", publicUrlExamples: examples, timeoutMs: 45_000, fallbackToProfileDiscovery: true });
  }
  return { ...record, placementRecipe: recipe, workbookExampleUrls: examples, steps };
}

export function authenticatedPlacementEvidenceFailure(input: {
  scenario: { id: string; siteId: string; lastSmokeJobId: string | null };
  candidate: { id: string; siteId: string | null; scenarioId: string | null; domain: string } | undefined;
  smokeScenarioId: string | null;
  job: {
    id: string;
    siteId: string;
    status: string;
    targetLink: { url: string } | null;
    site: { domain: string };
    placement: { jobId: string; siteId: string; status: string; placedUrl: string } | null;
  } | null;
}) {
  const { scenario, candidate, job } = input;
  if (!job || job.status !== "succeeded") return "Authenticated placement job is not confirmed succeeded";
  if (scenario.lastSmokeJobId !== job.id || input.smokeScenarioId !== scenario.id) {
    return "Authenticated placement job does not match the smoke scenario";
  }
  if (!candidate || candidate.siteId !== scenario.siteId || candidate.scenarioId !== scenario.id) {
    return "Authenticated placement candidate does not match the smoke scenario";
  }
  if (job.siteId !== scenario.siteId || normalizeDomain(job.site.domain) !== normalizeDomain(candidate.domain)) {
    return "Authenticated placement job belongs to another site or domain";
  }
  if (!job.targetLink?.url) return "Authenticated placement target link is missing";
  if (
    !job.placement ||
    job.placement.status !== "succeeded" ||
    job.placement.jobId !== job.id ||
    job.placement.siteId !== scenario.siteId ||
    !job.placement.placedUrl
  ) return "Authenticated placement row is missing or does not match the job";
  const placedDomain = httpUrlDomain(job.placement.placedUrl);
  if (!placedDomain || normalizeDomain(placedDomain) !== normalizeDomain(job.site.domain)) {
    return "Authenticated placement URL belongs to another domain";
  }
  return null;
}

export function resolveAuthenticatedPlacementCandidate<
  T extends { id: string; jobIds: string[] }
>(candidates: T[], selectedCandidateId: string | null, jobId: string | null): T | undefined {
  const exact = selectedCandidateId
    ? candidates.find((candidate) => candidate.id === selectedCandidateId)
    : undefined;
  if (exact || !jobId) return exact;
  // Candidate reconciliation may replace an older workbook row after its job
  // succeeded. Accept that replacement only when exactly one candidate still
  // linked to this scenario carries the authoritative job id.
  const replacements = candidates.filter((candidate) => candidate.jobIds.includes(jobId));
  return replacements.length === 1 ? replacements[0] : undefined;
}

export function authenticatedPlacementFamilyEvidence(
  candidate: { url: string; analysis: unknown; draftSchema?: unknown },
  scenarioSchema: unknown,
  placedUrl: string
) {
  const examples = [...new Set([...extractLearningExamples(candidate.analysis, scenarioSchema), placedUrl])];
  const fingerprint = deriveScenarioFingerprint({
    siteUrl: candidate.url,
    exampleUrls: examples,
    analysis: readRecord(candidate.analysis),
    scenarioSchema
  });
  const placementType = fingerprint.split(":").at(-2);
  if (!placementType || !["profile", "content", "forum", "root_slug", "query_based"].includes(placementType)) return null;
  const family = { fingerprint, placementType };
  const scenarioRecipe = readRecord(readRecord(scenarioSchema)?.placementRecipe);
  const draftRecipe = readRecord(readRecord(candidate.draftSchema)?.placementRecipe);
  const sourceRecipe = scenarioRecipe ?? draftRecipe ?? buildPlacementRecipeFromExamples(candidate.url, examples);
  if (!sourceRecipe) return null;
  const recipe = withScenarioFamilyIdentity(domainNeutralPlacementRecipe(sourceRecipe, candidate.url), family);
  return recipe ? { family, recipe } : null;
}

export function authenticatedPlacementLegacyBackfillJobIds(input: string | undefined) {
  if (!input?.trim()) return [];
  return [...new Set(input.split(/[\s,]+/).map((value) => value.trim()).filter(Boolean))].slice(0, 20);
}

export function authenticatedPlacementDueWhere(now = new Date()): Prisma.SiteScenarioWhereInput {
  return {
    lastSmokeJobId: { not: null },
    OR: [
      { lastSmokeStatus: "awaiting_verification", lastSmokeAt: { lte: new Date(now.getTime() - 15 * 60 * 1000) } },
      { lastSmokeStatus: "verifying", lastSmokeAt: { lte: new Date(now.getTime() - 10 * 60 * 1000) } }
    ]
  };
}

export function authenticatedPlacementActivationBlockReason(
  scenario: { status: string; site: { status: string; automationAllowed: boolean } },
  legacy = false
) {
  if (!isAuthenticatedPlacementScenarioStatus(scenario.status)) {
    return `Scenario status ${scenario.status} blocks authenticated placement activation`;
  }
  const siteStatusAllowed = legacy
    ? isAuthenticatedPlacementScenarioStatus(scenario.site.status)
    : isAuthenticatedPlacementRecoverySiteStatus(scenario.site.status);
  if (!siteStatusAllowed) return `Site status ${scenario.site.status} blocks authenticated placement activation`;
  if (legacy && !scenario.site.automationAllowed) return "Legacy site has automation disabled";
  return null;
}

function domainNeutralPlacementRecipe(input: unknown, siteUrl: string): PlacementRecipe {
  const result: Record<string, unknown> = { ...(readRecord(input) ?? {}) };
  for (const key of ["registrationUrls", "loginUrls", "editUrls", "contentSubmitUrls", "submitUrls", "avoidUrls"]) {
    const values = Array.isArray(result[key]) ? result[key] : [];
    const portable = [...new Set(values.map((value) => portableRecipePath(value, siteUrl)).filter((value): value is string => Boolean(value)))];
    if (portable.length > 0) result[key] = portable;
    else delete result[key];
  }
  delete result.publicUrlExamples;
  delete result.domainAliases;
  if (typeof result.publicUrlPattern === "string") {
    const pattern = result.publicUrlPattern.trim();
    if (pattern.startsWith("^/") || (pattern.startsWith("/") && !pattern.startsWith("//"))) {
      result.publicUrlPattern = pattern;
    } else {
      const portablePattern = portableRecipePath(pattern, siteUrl);
      if (portablePattern) result.publicUrlPattern = portablePattern;
      else delete result.publicUrlPattern;
    }
  }
  return result as PlacementRecipe;
}

function portableRecipePath(value: unknown, siteUrl: string) {
  if (typeof value !== "string" || !value.trim()) return null;
  const trimmed = value.trim();
  if (trimmed.startsWith("/") && !trimmed.startsWith("//")) return trimmed;
  try {
    const candidate = new URL(siteUrl);
    const absolute = new URL(trimmed);
    if (!["http:", "https:"].includes(absolute.protocol)) return null;
    if (normalizeDomain(candidate.hostname) !== normalizeDomain(absolute.hostname)) return null;
    return `${absolute.pathname}${absolute.search}`;
  } catch {
    return null;
  }
}

function httpUrlDomain(input: string) {
  try {
    const url = new URL(input);
    return ["http:", "https:"].includes(url.protocol) ? url.hostname : null;
  } catch {
    return null;
  }
}

async function recordScenarioPatternFamilyFailure(
  tx: Prisma.TransactionClient,
  family: { fingerprint: string; placementType: string },
  domain: string,
  reason: string
) {
  await tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${`scenario-pattern:${family.fingerprint}:${family.placementType}`}))`);
  const pattern = await tx.scenarioPattern.findUnique({
    where: { fingerprint_placementType: family }
  });
  if (!pattern) return;
  const errorClass = classifyFailure(reason);
  const consecutiveFailureCount = pattern.lastErrorClass === errorClass ? pattern.consecutiveFailureCount + 1 : 1;
  const normalizedDomain = normalizeDomain(domain);
  await tx.scenarioPattern.update({
    where: { id: pattern.id },
    data: {
      failureCount: { increment: 1 },
      failedDomains: unique([...pattern.failedDomains, normalizedDomain].filter(Boolean)),
      lastErrorClass: errorClass,
      consecutiveFailureCount,
      status: consecutiveFailureCount >= 5 ? "disabled" : pattern.status
    }
  });
}

export { isSearchResultPlacementUrl } from "./learning-placement-validation";

function shouldPauseForBotRate(attempts: Array<{ status: string; diagnosticClass: string | null; reason: string | null }>) {
  if (attempts.length < 10) return false;
  const blocked = attempts.filter((attempt) => /bot|rate.?limit|cloudflare/i.test(`${attempt.diagnosticClass ?? ""} ${attempt.reason ?? ""}`)).length;
  return blocked / attempts.length > 0.4;
}

function countStatuses(attempts: Array<{ status: string }>) {
  return attempts.reduce<Record<string, number>>((counts, attempt) => ({ ...counts, [attempt.status]: (counts[attempt.status] ?? 0) + 1 }), {});
}

function classifyExample(input?: string) {
  const value = input?.toLowerCase() ?? "";
  if (/\/(?:users?|members?|profile|author|u)\b|profile\.aspx/.test(value)) return "profile";
  if (/\?(?:.*(?:post|forum|topic|thread)_?id=)/.test(value)) return "query_based";
  if (/\/(?:forum|topic|thread|discussion)\b/.test(value)) return "forum";
  return value ? "content" : "unknown";
}

function classifyFailure(reason: string) {
  const value = reason.toLowerCase();
  if (/captcha/.test(value)) return "captcha";
  if (/bot|cloudflare/.test(value)) return "bot_challenge";
  if (/rate.?limit|429/.test(value)) return "rate_limit";
  if (/auth|login|sign.?in/.test(value)) return "auth_wall";
  if (/public|target link|absent/.test(value)) return "public_link_missing";
  return "runtime";
}

function isSitePreparationPlacementVerification(analysis: unknown, jobId: string) {
  const placement = readSitePreparationPlacement(analysis);
  return Boolean(
    placement &&
      placement.confirmedByOperator &&
      placement.placementWriteConfirmed &&
      placement.termsAccepted &&
      (placement.placementJobId === jobId || placement.smokeJobId === jobId)
  );
}

function unique(values: string[]) {
  return [...new Set(values)];
}

function appendUniqueNote(existing: string | null, note: string) {
  if (!existing) return note;
  return existing.split("\n").includes(note) ? existing : `${existing}\n${note}`;
}

function readRecord(input: unknown): Record<string, unknown> | null {
  return input && typeof input === "object" && !Array.isArray(input) ? input as Record<string, unknown> : null;
}

async function loadLearningScreenshot(input: string | null) {
  if (!input) return undefined;
  const artifactRoot = resolve(process.env.ARTIFACTS_DIR ?? "/app/artifacts");
  const path = resolve(input);
  if (path !== artifactRoot && !path.startsWith(`${artifactRoot}/`)) return undefined;
  const extension = extname(path).toLowerCase();
  const mime = extension === ".png" ? "image/png" : [".jpg", ".jpeg"].includes(extension) ? "image/jpeg" : extension === ".webp" ? "image/webp" : undefined;
  if (!mime) return undefined;
  try {
    const info = await stat(path);
    if (info.size > 5 * 1024 * 1024) return undefined;
    return `data:${mime};base64,${(await readFile(path)).toString("base64")}`;
  } catch {
    return undefined;
  }
}
