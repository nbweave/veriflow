import { BadRequestException, ConflictException, Injectable, NotFoundException, Optional } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { normalizeDomain } from "@veriflow/shared";
import { QueueService } from "../common/queue.service";
import { PrismaService } from "../prisma/prisma.service";
import { isUsefulPlacementExampleUrl } from "./linkbuilding-workbook";
import { analyzeSiteIntakeCandidate } from "./site-intake-analysis";
import { createBrowserSiteIntakeAnalyzer } from "./browser-site-intake-analysis";
import {
  buildDeterministicLearningAdmission,
  getDeterministicLearningAdmissionReasons
} from "./deterministic-learning-admission";
import {
  assertPublicCandidateUrl,
  classifyLearningPreflight,
  readFreshLearningPreflight,
  type LearningCandidatePreflight
} from "./learning-candidate-preflight";
import { resolvePreflightEntryUrls, shouldContinuePreflightFallback } from "./learning-preflight-entry";
import {
  createLearningPreflightProxyPool,
  readLearningPreflightRuntimeConfig,
  type LearningPreflightProxyPool
} from "./learning-preflight-runtime";
import {
  classifyReadOnlyProxyFailure,
  isBetterReadOnlyPreflight,
  planReadOnlyPreflightProxyAttempts,
  shouldTryReadOnlyProxyFallback
} from "./read-only-preflight-proxy";
import {
  buildScenarioFamilyPlans,
  enforceScenarioFamilyLimits,
  findFamilyPreflightBlocks,
  isReusableFamilyFingerprint,
  selectScenarioFamilyPlan,
  type ScenarioFamilyPlan
} from "./scenario-family-conveyor";
import { deriveScenarioFingerprint } from "./scenario-recipe-learner";
import { buildIndividualScenarioPlan } from "./individual-scenario-plan";
import {
  REGISTRATION_PROBE_TARGET_URL,
  buildRegistrationProbeSchema,
  buildRegistrationProbeSchemaFromAnalysis,
  isSortableBoardActivationResendHiddenMarkerRetry
} from "./registration-probe";
import { buildAuthenticatedMappingProbeSchema } from "./authenticated-mapping-probe";
import {
  isUntouchedSuccessfulRegistrationForMapping,
  planAuthenticatedMappingWave,
  sprint500RegisteredEmailAccountId
} from "./authenticated-mapping-wave";
import { resolveAuthenticatedPlacementCanary } from "./authenticated-placement-canary";
import {
  AUTHENTICATED_PLACEMENT_PUBLIC_NOFOLLOW_MESSAGE,
  AUTHENTICATED_PLACEMENT_PUBLIC_TARGET_MISSING_MESSAGE,
  authenticatedPlacementKnownPublicBlockReason,
  authenticatedPlacementKnownUsableSurface,
  isAuthenticatedPlacementRecoverySiteStatus,
  readAuthenticatedPlacementCanaryMode,
  withAuthenticatedPlacementCanaryMode,
  withAuthenticatedPlacementSiteClaim
} from "./authenticated-placement-status";
import { createScenarioSmokeJob, ScenarioSmokeJobError } from "./scenario-smoke-job";
import { validateScenarioSchema } from "./site-scenario-schema";
import { getCandidatePublicExamplePreflightOutcome } from "./site-candidate-public-example-preflight";
import { captchaConfigFromEnv, checkCaptchaProviders, type CaptchaProviderId } from "../config/captcha-provider-health";
import { chooseCaptchaAutoLearnProvider, upgradeScenarioSchemaForCaptcha } from "./site-candidate-auto-learner";
import {
  parseAuthenticatedMappingCandidateId,
  parseAuthenticatedPlacementCandidateId,
  parseRegistrationProbeCandidateId,
  parseSmokeScenarioId
} from "../worker/scenario-selection";
import { SITE_MUTATION_PERMISSION_ERROR, siteMutationPermissionFailure } from "./site-mutation-permission";
import { getSiteCandidateRegistrationGate } from "./site-candidate-test-gate";
import { withSiteCandidateAdmissionMetadata } from "./site-candidate-admission-metadata";
import {
  allocateStagedAdmissionBudget,
  planStagedAdmissionCandidate,
  selectStagedAdmissionWindow,
  type StagedAdmissionAction,
  type StagedAdmissionBudget,
  type StagedAdmissionCandidatePlan
} from "./staged-admission-coordinator";
import { registrationProbeRequiresCaptcha } from "./registration-probe-admission";
import { captchaRequirementsFromScenario } from "./captcha-control-plane";
import { exactForumPublicProfileGate } from "./forum-public-profile-preflight";
import { isAutomaticAuthenticatedLoginAdmissionEligible } from "./authenticated-login-audit-disposition";
import {
  exactNodebbRegistrationFamilyContract,
  isTypedNodebbRegistrationContract,
  type ExactNodebbRegistrationFamilyContract
} from "./nodebb-family-contract";
import {
  resolveRegistrationRouteEvidenceMerge,
  sanitizeAnalysisRouteStateForPersistence,
  sanitizeRegistrationMapRouteStateForPersistence
} from "./registration-route-evidence";
import { isExactLocalDeterministicRegistrationCaptcha } from "./local-deterministic-registration-captcha";
import {
  lockSiteRegistrationAttemptTx,
  siteRegistrationAttemptGateFailureTx
} from "./registration-attempt-ledger";
import { readPlacementSuccessPolicy, allowsPersistedFallbackPlacement } from "./placement-success-policy";

export interface LearningWaveDto {
  stage: number;
  targetUrl: string;
  anchor?: string;
  description?: string;
  batchSize?: number;
  maxConcurrency?: number;
  candidateIds?: string[];
  familyFingerprint?: string;
}

export interface LearningPreflightDto {
  stage: number;
  limit?: number;
  candidateIds?: string[];
  /** Reserved for the exact-family GET-only preflight runner. */
  exactFamilyReadOnly?: boolean;
  force?: boolean;
}

export interface LearningIndividualScenarioDto {
  stage: number;
  limit?: number;
}

export interface RegistrationProbeDto {
  stage: number;
  limit?: number;
  candidateIds?: string[];
  retryFailed?: boolean;
  allowCaptcha?: boolean;
  captchaProvider?: CaptchaProviderId;
  timeoutSeconds?: number;
}

export interface AuthenticatedMappingDto {
  candidateIds: string[];
  limit?: number;
  /** Internal strictness flag used only by the bulk read-only wave. */
  firstAttemptOnly?: boolean;
}

export interface AuthenticatedMappingWaveDto {
  dryRun?: boolean;
  candidateIds?: string[];
  limit?: number;
}

export interface AuthenticatedPlacementCanaryDto {
  candidateId: string;
  targetUrl: string;
  description: string;
  timeoutSeconds?: number;
}

export interface StagedAdmissionCoordinatorDto {
  dryRun?: boolean;
  stage?: number;
  limit?: number;
  candidateIds?: string[];
  allowPlacementWrites?: boolean;
  allowCaptcha?: boolean;
  captchaProvider?: CaptchaProviderId;
  targetUrl?: string;
  description?: string;
  timeoutSeconds?: number;
  budget?: Partial<StagedAdmissionBudget>;
}

@Injectable()
export class SiteLearningService {
  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly queue?: QueueService
  ) {}

  async coordinateSingleCandidateAdmission(candidateId: string) {
    const candidate = await this.prisma.siteIntakeCandidate.findUnique({
      where: { id: candidateId },
      select: {
        id: true,
        analysis: true,
        draftSchema: true,
        scenario: { select: { schema: true } }
      }
    });
    if (!candidate) throw new NotFoundException("Site candidate not found");
    return this.coordinateStagedAdmission({
      dryRun: false,
      stage: candidateLearningStage(candidate),
      limit: 1,
      candidateIds: [candidate.id],
      allowCaptcha: false,
      allowPlacementWrites: false,
      budget: {
        metadata: 1,
        preflight: 1,
        registrations: 1,
        captchaRegistrations: 0,
        mappings: 1,
        placementCanaries: 0,
        queuedJobs: 1
      }
    });
  }

  /**
   * Advances at most one stage per candidate. Dry-run is the default. Account
   * creation and placement remain behind the ordinary site permission guard;
   * placement additionally requires an exact authenticated canary and an
   * explicit allowPlacementWrites flag.
   */
  async coordinateStagedAdmission(input: StagedAdmissionCoordinatorDto = {}) {
    const options = validateStagedCoordinatorInput(input);
    const requestedIds = [...new Set(input.candidateIds?.map((value) => value.trim()).filter(Boolean) ?? [])];
    const loadedCandidates = await this.prisma.siteIntakeCandidate.findMany({
      where: {
        siteId: { not: null },
        status: { notIn: ["invalid", "duplicate", "promoted"] },
        ...(requestedIds.length ? { id: { in: requestedIds } } : {})
      },
      orderBy: [{ updatedAt: "asc" }, { domain: "asc" }],
      take: requestedIds.length ? Math.min(5_000, Math.max(options.limit, requestedIds.length)) : 5_000,
      include: { site: true, scenario: { select: { schema: true, lastSmokeStatus: true } } }
    });
    if (requestedIds.length) {
      loadedCandidates.sort((left, right) => requestedIds.indexOf(left.id) - requestedIds.indexOf(right.id));
    }
    const candidatePool = loadedCandidates
      .filter((candidate) =>
        candidateLearningStage(candidate) === options.stage &&
        isAutomaticAuthenticatedLoginAdmissionEligible(candidate.analysis)
      );

    const activeJobs = await this.prisma.job.findMany({
      where: {
        status: { in: ["queued", "running", "retrying"] },
        OR: [
          { selectionReason: { contains: "registration_probe:" } },
          { selectionReason: { contains: "authenticated_mapping:" } },
          { selectionReason: { contains: "authenticated_placement:" } }
        ]
      },
      select: { selectionReason: true }
    });
    const activeJobKinds = stagedActiveJobKinds(activeJobs);
    const allPlans = candidatePool.map((candidate) => planStagedAdmissionCandidate({
      ...candidate,
      activeJobKinds: activeJobKinds.get(candidate.id) ?? new Set()
    }, { allowPlacementWrites: options.allowPlacementWrites, allowCaptcha: options.allowCaptcha }));
    const plans = selectStagedAdmissionWindow(allPlans, options.limit);
    const allocation = allocateStagedAdmissionBudget(plans, options.budget);
    const baseResult = {
      dryRun: options.dryRun,
      stage: options.stage,
      scanned: candidatePool.length,
      windowed: plans.length,
      budgets: options.budget,
      candidates: plans.map(publicCoordinatorPlan),
      selected: allocation.selected.map(publicCoordinatorPlan),
      deferred: allocation.deferred.map(({ refreshedAnalysis: _analysis, ...plan }) => plan),
      summary: countCoordinatorActions(allPlans),
      safety: {
        oneStagePerCandidate: true,
        captchaDefaultOff: true,
        captchaAutomationEnabled: options.allowCaptcha,
        paidCaptchaOptIn: options.allowCaptcha,
        captchaProvider: options.captchaProvider ?? null,
        captchaRegistrationBudget: options.budget.captchaRegistrations,
        placementWritesAllowed: options.allowPlacementWrites,
        exactAuthenticatedCanaryRequired: true,
        explicitSitePermissionRequired: true
      }
    };
    if (options.dryRun || allocation.selected.length === 0) return baseResult;

    const executed: Array<{ action: StagedAdmissionAction; candidateIds: string[]; result: unknown }> = [];
    const errors: Array<{ action: StagedAdmissionAction; candidateIds: string[]; reason: string }> = [];
    const byAction = groupCoordinatorPlans(allocation.selected);

    for (const plan of byAction.refresh_metadata ?? []) {
      try {
        await this.prisma.siteIntakeCandidate.update({
          where: { id: plan.candidateId },
          data: { analysis: plan.refreshedAnalysis as Prisma.InputJsonValue }
        });
        executed.push({ action: "refresh_metadata", candidateIds: [plan.candidateId], result: { updated: true } });
      } catch (error) {
        errors.push({ action: "refresh_metadata", candidateIds: [plan.candidateId], reason: errorMessage(error) });
      }
    }

    const preflightIds = (byAction.read_only_preflight ?? []).map((plan) => plan.candidateId);
    if (preflightIds.length) {
      try {
        const result = await this.preflight({ stage: options.stage, candidateIds: preflightIds, limit: preflightIds.length });
        executed.push({ action: "read_only_preflight", candidateIds: preflightIds, result });
      } catch (error) {
        errors.push({ action: "read_only_preflight", candidateIds: preflightIds, reason: errorMessage(error) });
      }
    }

    const registrationIds = (byAction.registration_probe ?? []).map((plan) => plan.candidateId);
    if (registrationIds.length) {
      try {
        const result = await this.queueRegistrationProbes({
          stage: options.stage,
          candidateIds: registrationIds,
          limit: registrationIds.length,
          allowCaptcha: false,
          timeoutSeconds: options.timeoutSeconds,
          retryFailed: true
        });
        executed.push({ action: "registration_probe", candidateIds: registrationIds, result });
      } catch (error) {
        errors.push({ action: "registration_probe", candidateIds: registrationIds, reason: errorMessage(error) });
      }
    }

    const captchaRegistrationIds = (byAction.captcha_registration_probe ?? []).map((plan) => plan.candidateId);
    if (captchaRegistrationIds.length) {
      try {
        const result = await this.queueRegistrationProbes({
          stage: options.stage,
          candidateIds: captchaRegistrationIds,
          limit: captchaRegistrationIds.length,
          allowCaptcha: true,
          captchaProvider: options.captchaProvider,
          timeoutSeconds: options.timeoutSeconds,
          retryFailed: true
        });
        executed.push({ action: "captcha_registration_probe", candidateIds: captchaRegistrationIds, result });
      } catch (error) {
        errors.push({ action: "captcha_registration_probe", candidateIds: captchaRegistrationIds, reason: errorMessage(error) });
      }
    }

    const mappingIds = (byAction.authenticated_mapping ?? []).map((plan) => plan.candidateId);
    if (mappingIds.length) {
      try {
        const result = await this.queueAuthenticatedMappings({ candidateIds: mappingIds, limit: mappingIds.length });
        executed.push({ action: "authenticated_mapping", candidateIds: mappingIds, result });
      } catch (error) {
        errors.push({ action: "authenticated_mapping", candidateIds: mappingIds, reason: errorMessage(error) });
      }
    }

    for (const plan of byAction.placement_canary ?? []) {
      try {
        const result = await this.queueAuthenticatedPlacementCanary({
          candidateId: plan.candidateId,
          targetUrl: options.targetUrl!,
          description: options.description!,
          timeoutSeconds: options.timeoutSeconds
        });
        executed.push({ action: "placement_canary", candidateIds: [plan.candidateId], result });
      } catch (error) {
        errors.push({ action: "placement_canary", candidateIds: [plan.candidateId], reason: errorMessage(error) });
      }
    }

    return { ...baseResult, executed, errors };
  }

  async preview(input: LearningWaveDto) {
    const options = validateWaveInput(input);
    // The legacy learning wave always creates placement-oriented attempts and
    // its runner requires an already bound scenario. Scenario-less workbook
    // rows belong only to the staged read-only/registration conveyor until
    // queueRegistrationProbes atomically creates and binds their first schema.
    const candidates = (await this.loadEligibleCandidates(options.stage, input.candidateIds))
      .filter((candidate) => candidate.scenario !== null);
    const attemptsSince = new Date(Date.now() - 24 * 60 * 60 * 1000);
    const recent = await this.prisma.learningAttempt.groupBy({
      by: ["candidateId"],
      where: { candidateId: { in: candidates.map((candidate) => candidate.id) }, createdAt: { gte: attemptsSince } },
      _count: { _all: true }
    });
    const attemptCount = new Map(recent.map((entry) => [entry.candidateId, entry._count._all]));
    const freshProbes = candidates.map((candidate) => ({ candidate, probe: readFreshLearningPreflight(candidate.analysis) }));
    const viable = freshProbes
      .filter((entry) => entry.probe?.status === "viable")
      .sort((a, b) => (b.probe?.score ?? 0) - (a.probe?.score ?? 0));
    const eligible = viable.filter(({ candidate }) => (attemptCount.get(candidate.id) ?? 0) < 2);
    const patterns = await this.prisma.scenarioPattern.findMany({
      select: { id: true, fingerprint: true, placementType: true, status: true, successCount: true, successfulDomains: true }
    });
    const familyCandidates = eligible.map(({ candidate, probe }) => {
      const summary = candidateSummary(candidate, probe);
      return { ...summary, placementType: summary.exampleClass, score: probe?.score ?? 0, analysis: candidate.analysis, scenarioSchema: candidate.scenario?.schema };
    });
    const families = buildScenarioFamilyPlans(familyCandidates, patterns);
    const selectedFamily = selectScenarioFamilyPlan(families, input.familyFingerprint);
    if (input.familyFingerprint?.trim() && !selectedFamily) {
      throw new BadRequestException("Selected scenario family is no longer eligible; refresh preview");
    }
    const probeCounts = freshProbes.reduce<Record<string, number>>((counts, { probe }) => {
      const key = probe?.status ?? "not_checked";
      counts[key] = (counts[key] ?? 0) + 1;
      return counts;
    }, {});
    return {
      stage: options.stage,
      requested: options.batchSize,
      eligibleCount: eligible.length,
      selected: selectFamilyCandidates(familyCandidates, selectedFamily, options.batchSize),
      selectedFamily,
      families: families.map(familySummary),
      blockedByDailyLimit: viable.length - eligible.length,
      probeCounts,
      needsPreflight: probeCounts.not_checked ?? 0,
      maxConcurrency: options.maxConcurrency,
      rules: {
        attemptsPerDomainPer24h: 2,
        newPatternCanary: 3,
        expansionBatch: 25,
        stopAfterSameFamilyErrors: 2,
        botRateLimitStopPercent: 40,
        delayedVerificationMinutes: 15
      }
    };
  }

  async preflight(input: LearningPreflightDto) {
    const stage = validateStage(input.stage);
    const limit = input.limit ?? 10;
    if (!Number.isInteger(limit) || limit < 1 || limit > 25) throw new BadRequestException("limit must be an integer from 1 to 25");
    const allowCooldownRecovery = input.force === true && Boolean(input.candidateIds?.length);
    // The exact-family runner nominates IDs that it already proved against a
    // compiled contract.  Family quarantine is a normal batch guard, but it
    // must not make that runner advance its cursor while the endpoint silently
    // checks nothing. Fresh preflight evidence is still respected below;
    // `force` remains the only path that can recover a cooldown state.
    const exactFamilyReadOnly = input.exactFamilyReadOnly === true && Boolean(input.candidateIds?.length);
    const existingFamilyBlocks = await this.applyRepeatedFamilyPreflightBlocks(stage);
    const candidates = selectFamilyFirstPreflightCandidates(
      (await this.loadPreflightCandidates(stage, input.candidateIds, { includeFutureCooldown: allowCooldownRecovery }))
        .filter((candidate) =>
          (input.force || exactFamilyReadOnly || !isFamilyPreflightBlocked(candidate.analysis)) &&
          (input.force || !readFreshLearningPreflight(candidate.analysis) || exactForumPublicProfileGate(candidate.analysis, undefined, {
            allowPersistedOnly: readPlacementSuccessPolicy() === "persisted"
          }).needsPreflight)
        ),
      limit
    );
    const runtime = readLearningPreflightRuntimeConfig();
    let browserAnalyzer: Awaited<ReturnType<typeof createBrowserSiteIntakeAnalyzer>> | undefined;
    let proxyPool: LearningPreflightProxyPool = { analyzers: [], recordsRead: 0, rejected: 0 };
    let checked: Array<{ id: string; domain: string; url: string; cooldownRecovered: boolean } & LearningCandidatePreflight>;
    try {
      browserAnalyzer = runtime.useBrowser
        ? await createBrowserSiteIntakeAnalyzer({
            timeoutMs: runtime.timeoutMs,
            settleMs: runtime.settleMs,
            maxEntryLinksToFetch: runtime.maxEntryLinksToFetch,
            followAgreementForms: false,
            revealSignupModals: runtime.revealSignupModals,
            strictGetOnly: true,
            maxHtmlBytes: runtime.maxHtmlBytes
          })
        : undefined;
      // Proxy inventory is optional. A transient inventory/secret-store issue
      // must not suppress the ordinary direct, read-only preflight pass.
      proxyPool = await createLearningPreflightProxyPool(this.prisma, runtime).catch(() => ({
        analyzers: [],
        recordsRead: 0,
        rejected: 0
      }));
      checked = await mapWithConcurrency(candidates, runtime.concurrency, async (candidate) => {
        // A workbook example is historical evidence, not the current write
        // route. Its disappearance must remain a smoke/promotion blocker, but
        // it must not prevent this read-only pass from discovering a live
        // registration form: sites routinely delete old posts while keeping
        // account creation and new publishing available.
        const publicExamplePreflight = await getCandidatePublicExamplePreflightOutcome(candidate);
        // Browser intake is read-only: it observes forms and entry links but never fills or submits them.
        // Workbook imports often store the homepage in candidate.url and the
        // actual registration form in registrationMap.registrationUrl.  Using
        // the homepage here loses the exact email/password selectors and
        // incorrectly sends a usable site to the individual-scenario backlog.
        const entryUrls = resolvePreflightEntryUrls(candidate.analysis, candidate.url);
        const pendingEntryUrls = [...entryUrls];
        const scheduledEntryUrls = new Set(pendingEntryUrls);
        const entryUrlsTried: string[] = [];
        let entryUrl = candidate.url;
        let probe: LearningCandidatePreflight = publicExampleFailurePreflight(
          candidate.url,
          "Candidate entry URLs failed public-address validation"
        );
        let accumulatedAnalysis: unknown = candidate.analysis;
        let hasDirectProbe = false;
        for (let index = 0; index < pendingEntryUrls.length && index < runtime.maxEntryUrls; index += 1) {
          const currentEntryUrl = pendingEntryUrls[index];
          try {
            await assertPublicCandidateUrl(currentEntryUrl);
          } catch {
            continue;
          }
          entryUrlsTried.push(currentEntryUrl);
          const fresh = browserAnalyzer
            ? await browserAnalyzer.analyze(currentEntryUrl)
            : await analyzeSiteIntakeCandidate(currentEntryUrl, {
                timeoutMs: runtime.timeoutMs,
                maxEntryLinksToFetch: runtime.maxEntryLinksToFetch,
                followAgreementForms: false
              });
          const currentProbe = classifyLearningPreflight(fresh.analysis);
          accumulatedAnalysis = mergeLearningPreflightAnalysis(accumulatedAnalysis, fresh.analysis, currentProbe, currentEntryUrl);
          if (!hasDirectProbe || isBetterReadOnlyPreflight(currentProbe, probe)) {
            entryUrl = currentEntryUrl;
            probe = currentProbe;
          }
          hasDirectProbe = true;
          if (!shouldContinuePreflightFallback(fresh.analysis)) break;

          // A homepage may reveal a live /register route that was absent from
          // the workbook. Admit at most one newly observed same-host route and
          // keep the overall read-only traversal within the configured cap.
          for (const discoveredUrl of resolvePreflightEntryUrls(accumulatedAnalysis, candidate.url)) {
            if (scheduledEntryUrls.has(discoveredUrl) || pendingEntryUrls.length >= runtime.maxEntryUrls) continue;
            scheduledEntryUrls.add(discoveredUrl);
            pendingEntryUrls.push(discoveredUrl);
          }
        }
        const directProbe = probe;
        let bestProxyProbe: LearningCandidatePreflight | null = null;
        let proxyFallbackAttempted = false;
        let proxyFallbackImproved = false;
        let proxyAttempts = 0;
        const proxyFailures = new Set<string>();
        if (proxyPool.analyzers.length > 0 && shouldTryReadOnlyProxyFallback(probe)) {
          const proxyEntryUrls = [...new Set([
            ...entryUrlsTried,
            ...resolvePreflightEntryUrls(accumulatedAnalysis, candidate.url)
          ])];
          const plannedAttempts = planReadOnlyPreflightProxyAttempts(
            candidate.id,
            proxyPool.analyzers.length,
            runtime.proxyAttempts,
            proxyEntryUrls
          );
          for (const attempt of plannedAttempts) {
            if (!shouldTryReadOnlyProxyFallback(probe)) break;
            const proxyAnalyzer = proxyPool.analyzers[attempt.proxyIndex];
            if (!proxyAnalyzer) continue;
            try {
              await assertPublicCandidateUrl(attempt.entryUrl);
              proxyFallbackAttempted = true;
              proxyAttempts += 1;
              entryUrlsTried.push(attempt.entryUrl);
              const fresh = await (await proxyAnalyzer.get()).analyze(attempt.entryUrl);
              const proxyProbe = classifyLearningPreflight(fresh.analysis);
              if (!bestProxyProbe || isBetterReadOnlyPreflight(proxyProbe, bestProxyProbe)) bestProxyProbe = proxyProbe;
              if (isBetterReadOnlyPreflight(proxyProbe, probe)) {
                probe = proxyProbe;
                entryUrl = attempt.entryUrl;
                accumulatedAnalysis = mergeLearningPreflightAnalysis(accumulatedAnalysis, fresh.analysis, proxyProbe, attempt.entryUrl);
                proxyFallbackImproved = true;
              }
            } catch (error) {
              proxyFailures.add(classifyReadOnlyProxyFailure(error));
            }
          }
        }
        const versionedProbe: LearningCandidatePreflight = {
          ...probe,
          strategyVersion: 2,
          entryUrlsTried: [...new Set(entryUrlsTried)]
        };
        const accumulated = readRecord(accumulatedAnalysis) ?? {};
        const mergedEvidence = mergeHistoricalPublicExampleWarnings(
          { ...accumulated, learningPreflight: versionedProbe },
          [...publicExamplePreflight.historicalWarnings, ...publicExamplePreflight.blockingReasons]
        );
        const mergedPublicProfileEvidence = publicExamplePreflight.anonymousForumPublicProfilePreflight
          ? {
              ...mergedEvidence,
              anonymousForumPublicProfilePreflight: publicExamplePreflight.anonymousForumPublicProfilePreflight
            }
          : mergedEvidence;
        const merged = withSiteCandidateAdmissionMetadata(mergedPublicProfileEvidence, {
          siteUrl: candidate.url,
          scenarioSchema: candidate.scenario?.schema ?? candidate.draftSchema,
          siteRequiresCaptcha: candidate.site?.requiresCaptcha === true
        });
        const cooldownRecovered = shouldRecoverViableCandidateCooldown(allowCooldownRecovery, candidate.site, probe);
        await this.prisma.$transaction(async (tx) => {
          const candidateUpdate = await tx.siteIntakeCandidate.updateMany({
            where: { id: candidate.id, updatedAt: candidate.updatedAt },
            data: { analysis: jsonValue(merged) }
          });
          if (candidateUpdate.count !== 1) {
            throw new ConflictException("updated_during_preflight");
          }
          if (cooldownRecovered && candidate.siteId) {
            const siteUpdate = await tx.site.updateMany({
              where: {
                id: candidate.siteId,
                status: candidate.site!.status,
                updatedAt: candidate.site!.updatedAt
              },
              data: { status: "candidate", disabledUntil: null, errorStreak: 0 }
            });
            if (siteUpdate.count !== 1) {
              throw new ConflictException("site_updated_during_preflight");
            }
          }
        });
        return {
          id: candidate.id,
          domain: candidate.domain,
          url: entryUrl,
          ...versionedProbe,
          cooldownRecovered,
          proxyFallbackAttempted,
          proxyFallbackImproved,
          selectedRoute: proxyFallbackImproved ? "proxy" : "direct",
          directStatus: directProbe.status,
          proxyFallbackStatus: bestProxyProbe?.status ?? null,
          proxyAttempts,
          proxyErrors: [...proxyFailures]
        };
      });
    } finally {
      await Promise.all([
        browserAnalyzer?.close(),
        ...proxyPool.analyzers.map((entry) => entry.close())
      ]);
    }
    const counts = checked.reduce<Record<string, number>>((result, probe) => {
      result[probe.status] = (result[probe.status] ?? 0) + 1;
      return result;
    }, {});
    const newFamilyBlocks = await this.applyRepeatedFamilyPreflightBlocks(stage);
    return { stage, requested: limit, checked: checked.length, counts, candidates: checked, familyBlocks: uniqueFamilyBlocks([...existingFamilyBlocks, ...newFamilyBlocks]) };
  }

  /**
   * Read-only work queue for sites whose preflight found real HTML but not a
   * complete executable schema.  These rows are intentionally not waves and
   * cannot create accounts or placements.
   */
  async listIndividualScenarios(input: LearningIndividualScenarioDto) {
    const stage = validateStage(input.stage);
    const limit = input.limit ?? 25;
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new BadRequestException("limit must be an integer from 1 to 100");
    const plans = (await this.loadEligibleCandidates(stage))
      .filter((candidate) => readFreshLearningPreflight(candidate.analysis)?.status === "individual_scenario_required")
      .map((candidate) => buildIndividualScenarioPlan({
        id: candidate.id,
        domain: candidate.domain,
        url: candidate.url,
        analysis: candidate.analysis,
        examples: extractLearningExamples(candidate.analysis, candidate.scenario?.schema)
      }))
      .sort((left, right) => individualPlanRank(left.status) - individualPlanRank(right.status) || left.domain.localeCompare(right.domain));
    const counts = plans.reduce<Record<string, number>>((result, plan) => {
      result[plan.status] = (result[plan.status] ?? 0) + 1;
      return result;
    }, {});
    return { stage, total: plans.length, counts, plans: plans.slice(0, limit) };
  }

  /**
   * Queue a small, independent batch of account-registration probes. These
   * jobs cannot publish: the generated schema ends immediately after
   * registration and records authenticated form/navigation evidence instead.
   */
  async queueRegistrationProbes(input: RegistrationProbeDto) {
    const stage = validateStage(input.stage);
    const limit = input.limit ?? 10;
    if (!Number.isInteger(limit) || limit < 1 || limit > 10) {
      throw new BadRequestException("limit must be an integer from 1 to 10");
    }
    const timeoutSeconds = input.timeoutSeconds === undefined
      ? undefined
      : integerInRange("timeoutSeconds", input.timeoutSeconds, 30, 900);
    if (!this.queue) throw new BadRequestException("Registration probe queue is unavailable");

    const captchaHealth = input.allowCaptcha
      ? await checkCaptchaProviders(captchaConfigFromEnv())
      : null;
    const captchaDecision = input.allowCaptcha
      ? chooseCaptchaAutoLearnProvider(captchaHealth!, input.captchaProvider)
      : { enabled: false as const, reason: "CAPTCHA use was not approved for this registration batch" };
    if (input.allowCaptcha && !captchaDecision.enabled) throw new BadRequestException(captchaDecision.reason);
    const eligible = (await this.loadRegistrationProbeCandidates(stage, input.candidateIds))
      .filter((candidate) => isRegistrationProbeEligible(candidate, input.retryFailed === true, { allowCaptcha: captchaDecision.enabled }));
    const selected = eligible.slice(0, limit);
    if (selected.length === 0) {
      throw new BadRequestException("No registration candidates with exact email, password, and submit selectors are ready for probing under the selected CAPTCHA policy");
    }
    await this.queue.assertCanAcceptPlacementJobs(selected.length);

    const queued: Array<{ candidateId: string; domain: string; jobId: string }> = [];
    const skipped: Array<{ candidateId: string; domain: string; reason: string }> = [];
    for (const selectedCandidate of selected) {
      try {
        const created = await this.prisma.$transaction(async (tx) => {
          if (!selectedCandidate.siteId) throw new ScenarioSmokeJobError("Candidate no longer has a Site");
          await lockSiteRegistrationAttemptTx(tx, selectedCandidate.siteId);
          await lockStagedCandidateTx(tx, selectedCandidate.id, "registration");
          const candidate = await tx.siteIntakeCandidate.findUnique({
            where: { id: selectedCandidate.id },
            include: { site: true, scenario: true }
          });
          if (!candidate?.site) throw new ScenarioSmokeJobError("Candidate no longer has a site");
          const latestScenarioRepository = (tx as unknown as {
            siteScenario?: {
              findFirst(args: {
                where: { siteId: string };
                orderBy: { version: "desc" };
                select: { status: true; schema: true };
              }): Promise<{ status: string; schema: unknown } | null>;
            };
          }).siteScenario;
          const latestScenario = typeof latestScenarioRepository?.findFirst === "function"
            ? await latestScenarioRepository.findFirst({
                where: { siteId: candidate.site.id },
                orderBy: { version: "desc" },
                select: { status: true, schema: true }
              })
            : null;
          const planningCandidate = {
            ...candidate,
            scenario: latestScenario ?? candidate.scenario
          };
          if (
            !isAutomaticAuthenticatedLoginAdmissionEligible(planningCandidate.analysis) ||
            !isRegistrationProbeEligible(planningCandidate, input.retryFailed === true, { allowCaptcha: captchaDecision.enabled })
          ) {
            throw new ScenarioSmokeJobError("Candidate is no longer eligible for a registration-only probe");
          }
          if (await hasActiveStagedJobTx(tx, candidate.id, "registration_probe")) {
            throw new ScenarioSmokeJobError("Registration-only probe is already queued or running");
          }
          const registrationAttemptFailure = await siteRegistrationAttemptGateFailureTx(tx, {
            siteId: candidate.site.id,
            candidate,
            retryRequested: input.retryFailed === true
          });
          if (registrationAttemptFailure) throw new ScenarioSmokeJobError(registrationAttemptFailure);
          if (siteMutationPermissionFailure(candidate.site)) throw new ScenarioSmokeJobError(SITE_MUTATION_PERMISSION_ERROR);
          const requiresCaptcha = registrationProbeRequiresCaptcha(planningCandidate);
          const baseProbeSchema = buildCurrentRegistrationProbeSchema(planningCandidate.analysis, planningCandidate.scenario?.schema);
          const resumeWithoutCaptcha = isRegistrationProbeResumeWithoutCaptcha(baseProbeSchema);
          const localDeterministicCaptcha = isLocalDeterministicRegistrationCaptcha(baseProbeSchema);
          let probeSchema = baseProbeSchema;
          if (requiresCaptcha && !resumeWithoutCaptcha && !localDeterministicCaptcha) {
            const requirements = captchaRequirementsFromScenario(baseProbeSchema);
            if (requirements.unknown || requirements.kinds.length === 0) {
              throw new ScenarioSmokeJobError("CAPTCHA kind must be explicit before a paid registration probe is queued");
            }
            const candidateCaptchaDecision = chooseCaptchaAutoLearnProvider(
              captchaHealth!,
              input.captchaProvider,
              requirements.kinds
            );
            if (!candidateCaptchaDecision.enabled || !candidateCaptchaDecision.provider) {
              throw new ScenarioSmokeJobError(candidateCaptchaDecision.reason);
            }
            const upgraded = upgradeScenarioSchemaForCaptcha(baseProbeSchema, candidateCaptchaDecision.provider);
            if (upgraded.blocked) throw new ScenarioSmokeJobError(upgraded.reason);
            probeSchema = readRecord(upgraded.schema);
          }
          if (!probeSchema) throw new ScenarioSmokeJobError("Candidate scenario has no deterministic registration checkpoint");
          const schemaIssues = validateScenarioSchema(probeSchema);
          if (schemaIssues.length) throw new ScenarioSmokeJobError(`Registration probe schema is unsafe: ${schemaIssues.join("; ")}`);
          await assertDurableNodebbRegistrationObservation(tx, candidate.id, candidate.analysis, probeSchema);
          const resetCaptchaCooldown = shouldResetRegistrationCaptchaCooldown({
            analysis: candidate.analysis,
            probeSchema,
            retryFailed: input.retryFailed === true,
            captchaEnabled: captchaDecision.enabled
          });
          const resetPreSubmitCooldown = shouldResetRegistrationPreSubmitCooldown({
            analysis: candidate.analysis,
            probeSchema,
            retryFailed: input.retryFailed === true
          });
          const resetRegistrationCooldown = resetCaptchaCooldown || resetPreSubmitCooldown;

          const latest = await tx.siteScenario.findFirst({
            where: { siteId: candidate.siteId ?? "__missing__" },
            orderBy: { version: "desc" },
            select: { version: true }
          });
          const previousRegistrationJob = input.retryFailed
            ? await tx.job.findFirst({
                where: {
                  emailAccountId: { not: null },
                  selectionReason: { contains: `registration_probe:${candidate.id}` }
                },
                orderBy: { finishedAt: "desc" },
                select: { emailAccountId: true }
              })
            : null;
          const reusableEmail = previousRegistrationJob?.emailAccountId
            ? await tx.emailAccount.findFirst({
                where: {
                  id: previousRegistrationJob.emailAccountId,
                  status: { in: ["available", "used"] },
                  secretRef: { not: null }
                },
                select: { id: true }
              })
            : null;
          const siteClaim = await tx.site.updateMany({
            where: { id: candidate.site.id, updatedAt: candidate.site.updatedAt },
            data: {
              automationAllowed: true,
              executorType: "playwright",
              requiresEmail: true,
              requiresCaptcha,
              disabledUntil: resetRegistrationCooldown ? null : undefined,
              errorStreak: resetRegistrationCooldown ? 0 : undefined
            }
          });
          if (siteClaim.count !== 1) {
            throw new ScenarioSmokeJobError("site_updated_during_registration_queue");
          }
          const probeScenario = await tx.siteScenario.create({
            data: {
              siteId: candidate.site.id,
              version: (latest?.version ?? 0) + 1,
              status: "candidate",
              schema: probeSchema as Prisma.InputJsonValue,
              notes: "Registration-only probe. Stops after confirmation and authenticated evidence capture; never publishes a target URL."
            },
            include: { site: true }
          });
          const smoke = await createScenarioSmokeJob(tx, probeScenario, {
            targetUrl: REGISTRATION_PROBE_TARGET_URL,
            timeoutSeconds: timeoutSeconds ?? defaultRegistrationProbeTimeoutSeconds(probeSchema),
            maxAttempts: 1,
            projectNumber: `REG-PROBE-${candidate.domain.replace(/[^a-z0-9]+/gi, "-").slice(0, 35)}-${Date.now()}`,
            registrationProbeCandidateId: candidate.id,
            reuseEmailAccountId: reusableEmail?.id,
            updateScenarioSmoke: false
          });
          const analysis = withSiteCandidateAdmissionMetadata(
            recordRegistrationProbeQueued(
              candidate.analysis,
              smoke.job.id,
              readRecord(probeSchema)?.registrationAdapter,
              input.retryFailed === true
            ),
            { siteUrl: candidate.url, scenarioSchema: probeSchema, siteRequiresCaptcha: candidate.site.requiresCaptcha }
          );
          const candidateClaim = await tx.siteIntakeCandidate.updateMany({
            where: { id: candidate.id, updatedAt: candidate.updatedAt },
            data: {
              analysis: analysis as Prisma.InputJsonValue,
              scenarioId: probeScenario.id,
              status: "testing",
              testStatus: "not_started",
              reason: "Registration-only probe queued: it will not write or publish a target URL."
            }
          });
          if (candidateClaim.count !== 1) {
            throw new ScenarioSmokeJobError("candidate_updated_during_registration_queue");
          }
          return { candidateId: candidate.id, domain: candidate.domain, jobId: smoke.job.id };
        });
        await this.queue.addPlacementJob(created.jobId, { priority: 50 });
        queued.push(created);
      } catch (error) {
        skipped.push({
          candidateId: selectedCandidate.id,
          domain: selectedCandidate.domain,
          reason: error instanceof Error ? error.message : String(error)
        });
      }
    }
    return {
      stage,
      requested: limit,
      selected: selected.length,
      queued,
      skipped,
      captcha: captchaDecision.enabled ? { enabled: true, provider: captchaDecision.provider } : { enabled: false },
      safety: "Registration-only: no target URL, profile save, content submit, or Placement record is allowed."
    };
  }

  /**
   * Maps one already-registered account's profile/settings page. Unlike a
   * placement run it reuses the exact mailbox that registered the account,
   * opens only a previously observed navigation item, and never writes a
   * target URL or submits a form.
   */
  async runAuthenticatedMappingWave(input: AuthenticatedMappingWaveDto = {}) {
    const options = validateAuthenticatedMappingWaveInput(input);
    const requestedIds = [...new Set(input.candidateIds?.map((value) => value.trim()).filter(Boolean) ?? [])];
    const candidates = await this.prisma.siteIntakeCandidate.findMany({
      where: {
        siteId: { not: null },
        status: { notIn: ["invalid", "duplicate", "promoted"] },
        ...(requestedIds.length ? { id: { in: requestedIds } } : {})
      },
      orderBy: [{ updatedAt: "asc" }, { domain: "asc" }],
      take: requestedIds.length ? requestedIds.length : 5_000,
      select: { id: true, siteId: true, domain: true, analysis: true }
    });
    if (requestedIds.length) {
      candidates.sort((left, right) => requestedIds.indexOf(left.id) - requestedIds.indexOf(right.id));
    }

    // A registrationProbe record alone is not enough: a worker might have
    // stopped after a browser checkpoint.  Require the succeeded registration
    // job and its same-account mailbox before a read-only login is planned.
    const [successfulRegistrationJobs, priorMappingJobs, sprint500Credentials] = await Promise.all([
      this.prisma.job.findMany({
        where: {
          status: "succeeded",
          emailAccountId: { not: null },
          selectionReason: { contains: "registration_probe:" }
        },
        select: { selectionReason: true }
      }),
      this.prisma.job.findMany({
        where: { selectionReason: { contains: "authenticated_mapping:" } },
        select: { selectionReason: true }
      }),
      this.prisma.siteAccountCredential.findMany({
        where: {
          siteId: {
            in: candidates
              .map((candidate) => candidate.siteId)
              .filter((siteId): siteId is string => Boolean(siteId))
          }
        },
        select: { siteId: true, emailAccountId: true }
      })
    ]);
    const sprint500CredentialKeys = new Set(
      sprint500Credentials.map((credential) => `${credential.siteId}:${credential.emailAccountId}`)
    );
    const successfulRegistrationCandidateIds = new Set(successfulRegistrationJobs
      .map((job) => parseRegistrationProbeCandidateId(job.selectionReason))
      .filter((candidateId): candidateId is string => Boolean(candidateId)));
    for (const candidate of candidates) {
      const emailAccountId = sprint500RegisteredEmailAccountId(candidate.analysis);
      if (
        candidate.siteId &&
        emailAccountId &&
        sprint500CredentialKeys.has(`${candidate.siteId}:${emailAccountId}`)
      ) {
        successfulRegistrationCandidateIds.add(candidate.id);
      }
    }
    const history = {
      successfulRegistrationCandidateIds,
      attemptedMappingCandidateIds: new Set(priorMappingJobs
        .map((job) => parseAuthenticatedMappingCandidateId(job.selectionReason))
        .filter((candidateId): candidateId is string => Boolean(candidateId)))
    };
    const planning = planAuthenticatedMappingWave(candidates, history, options.limit);
    const baseResult = {
      dryRun: options.dryRun,
      requested: options.limit,
      requestedCandidateIds: requestedIds.length,
      scanned: candidates.length,
      selected: planning.selected,
      skipped: planning.plans.filter((plan) => plan.action === "skipped"),
      summary: planning.summary,
      safety: {
        registrationMustHaveSucceeded: true,
        registeredMailboxMustExist: true,
        firstMappingAttemptOnly: true,
        neverRetriesRegistration: true,
        neverRepeatsMapping: true,
        writesDisabled: "no target URL, profile save, content submit, or Placement record is allowed"
      }
    };
    if (options.dryRun || planning.selected.length === 0) return baseResult;

    const execution = await this.queueAuthenticatedMappings({
      candidateIds: planning.selected.map((plan) => plan.candidateId),
      limit: planning.selected.length,
      firstAttemptOnly: true
    });
    return { ...baseResult, execution };
  }

  async queueAuthenticatedMappings(input: AuthenticatedMappingDto) {
    const requestedIds = [...new Set(input.candidateIds ?? [])];
    const limit = input.limit ?? 10;
    if (requestedIds.length === 0) throw new BadRequestException("candidateIds must contain at least one registered candidate");
    const maxLimit = input.firstAttemptOnly ? 25 : 10;
    if (!Number.isInteger(limit) || limit < 1 || limit > maxLimit) {
      throw new BadRequestException(`limit must be an integer from 1 to ${maxLimit}`);
    }
    if (!this.queue) throw new BadRequestException("Authenticated mapping queue is unavailable");

    const candidates = await this.prisma.siteIntakeCandidate.findMany({
      where: { id: { in: requestedIds }, siteId: { not: null } },
      include: { site: true },
      take: maxLimit
    });
    // requiresCaptcha is phase-specific: a board may protect only account
    // creation while keeping ordinary sign-in and profile editing CAPTCHA-free.
    // The worker performs its own CAPTCHA guard before entering credentials,
    // so a registration CAPTCHA must not blanket-block read-only mapping.
    const selected = candidates
      .filter((candidate) => candidate.site && Boolean(buildAuthenticatedMappingProbeSchema(candidate.analysis)))
      .sort((left, right) => requestedIds.indexOf(left.id) - requestedIds.indexOf(right.id))
      .slice(0, limit);
    if (selected.length === 0) {
      throw new BadRequestException("No registered candidates with observed authenticated navigation are ready for mapping");
    }
    await this.queue.assertCanAcceptPlacementJobs(selected.length);

    const queued: Array<{ candidateId: string; domain: string; jobId: string }> = [];
    const skipped: Array<{ candidateId: string; domain: string; reason: string }> = [];
    for (const selectedCandidate of selected) {
      try {
        const created = await this.prisma.$transaction(async (tx) => {
          await lockStagedCandidateTx(tx, selectedCandidate.id, "mapping");
          const candidate = await tx.siteIntakeCandidate.findUnique({ where: { id: selectedCandidate.id }, include: { site: true } });
          if (!candidate?.site) throw new ScenarioSmokeJobError("Candidate no longer has a site");
          const mapping = readRecord(readRecord(candidate.analysis)?.authenticatedMapping);
          const mappingStatus = mapping?.status;
          const reusableEmailAccountId = await resolveAuthenticatedMappingEmailAccountIdTx(tx, {
            id: candidate.id,
            analysis: candidate.analysis,
            site: { id: candidate.site.id }
          });
          if (input.firstAttemptOnly) {
            const previousMapping = await tx.job.findFirst({
              where: { selectionReason: { contains: `authenticated_mapping:${candidate.id}` } },
              select: { id: true }
            });
            if (previousMapping) {
              throw new ScenarioSmokeJobError("Authenticated mapping was already attempted; mass waves never repeat it");
            }
            if (!reusableEmailAccountId || !isUntouchedSuccessfulRegistrationForMapping(candidate, {
              successfulRegistrationCandidateIds: new Set([candidate.id]),
              attemptedMappingCandidateIds: new Set()
            })) {
              throw new ScenarioSmokeJobError("Candidate is not an untouched successful registration for the read-only mapping wave");
            }
          }
          const legacyMapped = mappingStatus === "mapped" && Number(mapping?.discoveryVersion ?? 0) < 2;
          if (["queued", "retrying"].includes(String(mappingStatus ?? "")) || (mappingStatus === "mapped" && !legacyMapped)) {
            throw new ScenarioSmokeJobError(`Authenticated mapping is already ${String(mappingStatus)}`);
          }
          if (await hasActiveStagedJobTx(tx, candidate.id, "authenticated_mapping")) {
            throw new ScenarioSmokeJobError("Authenticated mapping is already queued or running");
          }
          const schema = buildAuthenticatedMappingProbeSchema(candidate.analysis);
          if (!schema) throw new ScenarioSmokeJobError("Candidate has no deterministic authenticated mapping schema");
          const schemaIssues = validateScenarioSchema(schema);
          if (schemaIssues.length) throw new ScenarioSmokeJobError(`Authenticated mapping schema is unsafe: ${schemaIssues.join("; ")}`);
          if (!reusableEmailAccountId) {
            throw new ScenarioSmokeJobError("No completed registration account is available for authenticated mapping");
          }
          const latest = await tx.siteScenario.findFirst({
            where: { siteId: candidate.site.id },
            orderBy: { version: "desc" },
            select: { version: true }
          });
          const scenario = await tx.siteScenario.create({
            data: {
              siteId: candidate.site.id,
              version: (latest?.version ?? 0) + 1,
              status: "candidate",
              schema: schema as Prisma.InputJsonValue,
              notes: "Authenticated mapping-only probe. Reuses the registered account, records profile field evidence, never writes a target URL or submits content."
            },
            include: { site: true }
          });
          const smoke = await createScenarioSmokeJob(tx, scenario, {
            targetUrl: REGISTRATION_PROBE_TARGET_URL,
            timeoutSeconds: resolveAuthenticatedMappingTimeoutSeconds(candidate.analysis),
            maxAttempts: 1,
            projectNumber: `AUTH-MAP-${candidate.domain.replace(/[^a-z0-9]+/gi, "-").slice(0, 35)}-${Date.now()}`,
            authenticatedMappingCandidateId: candidate.id,
            reuseEmailAccountId: reusableEmailAccountId,
            updateScenarioSmoke: false
          });
          await tx.siteIntakeCandidate.update({
            where: { id: candidate.id },
            data: {
              analysis: recordAuthenticatedMappingQueued(candidate.analysis, smoke.job.id) as Prisma.InputJsonValue,
              status: "testing",
              testStatus: "not_started",
              reason: "Authenticated mapping probe queued: it will not write or publish a target URL."
            }
          });
          return { candidateId: candidate.id, domain: candidate.domain, jobId: smoke.job.id };
        });
        await this.queue.addPlacementJob(created.jobId, { priority: 50 });
        queued.push(created);
      } catch (error) {
        skipped.push({
          candidateId: selectedCandidate.id,
          domain: selectedCandidate.domain,
          reason: error instanceof Error ? error.message : String(error)
        });
      }
    }
    return {
      requested: limit,
      selected: selected.length,
      queued,
      skipped,
      safety: "Authenticated mapping-only: no target URL, profile save, content submit, or Placement record is allowed."
    };
  }

  /**
   * Queues one explicitly approved external write using only selectors that
   * were observed in a fresh authenticated session. Profile-family links are
   * plain URLs: custom anchor HTML is never injected into a text/url field.
   */
  async queueAuthenticatedPlacementCanary(input: AuthenticatedPlacementCanaryDto) {
    if (!this.queue) throw new BadRequestException("Authenticated placement canary queue is unavailable");
    const candidateId = input.candidateId?.trim();
    const targetUrl = validateAuthenticatedPlacementTarget(input.targetUrl);
    const description = input.description?.trim();
    const timeoutSeconds = input.timeoutSeconds === undefined
      ? undefined
      : integerInRange("timeoutSeconds", input.timeoutSeconds, 30, 600);
    if (!candidateId) throw new BadRequestException("candidateId is required");
    if (!description) throw new BadRequestException("description is required for an authenticated placement canary");

    const selected = await this.prisma.siteIntakeCandidate.findUnique({
      where: { id: candidateId },
      include: {
        site: { include: { publicLinkSourceJob: { select: { siteId: true, selectionReason: true } } } },
        scenario: true
      }
    });
    if (!selected?.site) throw new NotFoundException("Authenticated placement candidate was not found");
    if (siteMutationPermissionFailure(selected.site)) throw new BadRequestException(SITE_MUTATION_PERMISSION_ERROR);
    if (!isAuthenticatedPlacementRecoverySiteStatus(selected.site.status)) {
      throw new BadRequestException(`Site status ${selected.site.status} blocks authenticated placement recovery`);
    }
    if (
      ["active", "placement_only"].includes(selected.site.status) &&
      (["strict_dofollow", "public_nofollow", "non_indexable"].includes(selected.site.publicLinkClass ?? "") ||
        (allowsPersistedFallbackPlacement(readPlacementSuccessPolicy()) &&
          selected.site.status === "active" &&
          selected.site.publicLinkClass === null))
    ) {
      throw new BadRequestException("Site already has verified usable public-link evidence");
    }
    if (selected.queuedTests > 0) {
      throw new BadRequestException("Authenticated placement candidate already has a queued test");
    }
    const resolvedCanary = resolveAuthenticatedPlacementCanary({
      analysis: selected.analysis,
      draftSchema: selected.draftSchema,
      siteUrl: selected.site.url
    });
    if (!resolvedCanary) {
      throw new BadRequestException(
        "Candidate lacks exact authenticated profile selectors or a registered account with an exact same-site content adapter"
      );
    }
    const { schema, canaryMode } = resolvedCanary;
    const selectedSourceScenarioId = authenticatedPlacementSourceScenarioId(selected.site);
    const selectedSourceScenario = selectedSourceScenarioId
      ? await this.prisma.siteScenario.findUnique({
          where: { id: selectedSourceScenarioId },
          select: { schema: true, lastSmokeJobId: true, lastSmokeStatus: true, lastSmokeMessage: true }
        })
      : null;
    const [selectedStructuredErrors, selectedStructuredPlacements] = await Promise.all([
      this.prisma.errorRecord.findMany({
        where: {
          siteId: selected.site.id,
          jobId: { not: null },
          diagnosticClass: { in: ["public_nofollow", "non_indexable", "public_target_link_missing"] }
        },
        select: { jobId: true, diagnosticClass: true },
        orderBy: { createdAt: "desc" }
      }),
      this.prisma.placement.findMany({
        where: {
          siteId: selected.site.id,
          publicLinkClass: { in: ["public_nofollow", "non_indexable"] }
        },
        select: { jobId: true, publicLinkClass: true },
        orderBy: { placedAt: "desc" }
      })
    ]);
    const selectedStructuredEvidence = [
      ...selectedStructuredErrors,
      ...selectedStructuredPlacements.map((placement) => ({
        jobId: placement.jobId,
        diagnosticClass: placement.publicLinkClass
      }))
    ];
    const selectedFailedSurfaceScenarios = await this.prisma.siteScenario.findMany({
      where: {
        siteId: selected.site.id,
        lastSmokeJobId: { not: null },
        OR: [
          { lastSmokeMessage: AUTHENTICATED_PLACEMENT_PUBLIC_NOFOLLOW_MESSAGE },
          { lastSmokeMessage: AUTHENTICATED_PLACEMENT_PUBLIC_TARGET_MISSING_MESSAGE },
          { lastSmokeJobId: { in: selectedStructuredEvidence.flatMap((evidence) => evidence.jobId ?? []) } }
        ]
      },
      select: { schema: true, lastSmokeJobId: true, lastSmokeStatus: true, lastSmokeMessage: true },
      orderBy: { lastSmokeAt: "desc" }
    });
    const knownPublicBlock = [
      selected.scenario,
      selectedSourceScenario,
      ...attachAuthenticatedPlacementFailureClasses(selectedFailedSurfaceScenarios, selectedStructuredEvidence)
    ]
      .map((scenario) => authenticatedPlacementKnownPublicBlockReason(selected.site!, canaryMode, scenario))
      .find((reason): reason is string => Boolean(reason));
    if (knownPublicBlock) throw new BadRequestException(`${knownPublicBlock}; choose a different proven placement surface`);
    const schemaIssues = validateScenarioSchema(schema);
    if (schemaIssues.length) throw new BadRequestException(`Authenticated placement canary schema is unsafe: ${schemaIssues.join("; ")}`);
    await this.queue.assertCanAcceptPlacementJobs(1);

    const created = await this.prisma.$transaction(async (tx) => {
      await lockStagedCandidateTx(tx, candidateId, "placement");
      const candidate = await tx.siteIntakeCandidate.findUnique({
        where: { id: candidateId },
        include: {
          site: { include: { publicLinkSourceJob: { select: { siteId: true, selectionReason: true } } } },
          scenario: true
        }
      });
      if (!candidate?.site) throw new ScenarioSmokeJobError("Candidate no longer has a site");
      if (candidate.queuedTests > 0) throw new ScenarioSmokeJobError("Authenticated placement candidate already has a queued test");
      if (await hasActiveStagedJobTx(tx, candidate.id, "authenticated_placement")) {
        throw new ScenarioSmokeJobError("Authenticated placement canary is already queued or running");
      }
      if (siteMutationPermissionFailure(candidate.site)) throw new ScenarioSmokeJobError(SITE_MUTATION_PERMISSION_ERROR);
      if (!isAuthenticatedPlacementRecoverySiteStatus(candidate.site.status)) {
        throw new ScenarioSmokeJobError(`Site status ${candidate.site.status} blocks authenticated placement recovery`);
      }
      if (
        ["active", "placement_only"].includes(candidate.site.status) &&
        (["strict_dofollow", "public_nofollow", "non_indexable"].includes(candidate.site.publicLinkClass ?? "") ||
          (allowsPersistedFallbackPlacement(readPlacementSuccessPolicy()) &&
            candidate.site.status === "active" &&
            candidate.site.publicLinkClass === null))
      ) {
        throw new ScenarioSmokeJobError("Site already has verified usable public-link evidence");
      }
      const transactionCanary = resolveAuthenticatedPlacementCanary({
        analysis: candidate.analysis,
        draftSchema: candidate.draftSchema,
        siteUrl: candidate.site.url
      });
      if (!transactionCanary) {
        throw new ScenarioSmokeJobError("Candidate no longer has an exact authenticated placement schema");
      }
      const transactionSchemaIssues = validateScenarioSchema(transactionCanary.schema);
      if (transactionSchemaIssues.length) {
        throw new ScenarioSmokeJobError(`Authenticated placement canary schema changed unsafely: ${transactionSchemaIssues.join("; ")}`);
      }
      const transactionSourceScenarioId = authenticatedPlacementSourceScenarioId(candidate.site);
      const transactionSourceScenario = transactionSourceScenarioId
        ? await tx.siteScenario.findUnique({
            where: { id: transactionSourceScenarioId },
            select: { schema: true, lastSmokeJobId: true, lastSmokeStatus: true, lastSmokeMessage: true }
          })
        : null;
      const [transactionStructuredErrors, transactionStructuredPlacements] = await Promise.all([
        tx.errorRecord.findMany({
          where: {
            siteId: candidate.site.id,
            jobId: { not: null },
            diagnosticClass: { in: ["public_nofollow", "non_indexable", "public_target_link_missing"] }
          },
          select: { jobId: true, diagnosticClass: true },
          orderBy: { createdAt: "desc" }
        }),
        tx.placement.findMany({
          where: {
            siteId: candidate.site.id,
            publicLinkClass: { in: ["public_nofollow", "non_indexable"] }
          },
          select: { jobId: true, publicLinkClass: true },
          orderBy: { placedAt: "desc" }
        })
      ]);
      const transactionStructuredEvidence = [
        ...transactionStructuredErrors,
        ...transactionStructuredPlacements.map((placement) => ({
          jobId: placement.jobId,
          diagnosticClass: placement.publicLinkClass
        }))
      ];
      const transactionFailedSurfaceScenarios = await tx.siteScenario.findMany({
        where: {
          siteId: candidate.site.id,
          lastSmokeJobId: { not: null },
          OR: [
            { lastSmokeMessage: AUTHENTICATED_PLACEMENT_PUBLIC_NOFOLLOW_MESSAGE },
            { lastSmokeMessage: AUTHENTICATED_PLACEMENT_PUBLIC_TARGET_MISSING_MESSAGE },
            { lastSmokeJobId: { in: transactionStructuredEvidence.flatMap((evidence) => evidence.jobId ?? []) } }
          ]
        },
        select: { schema: true, lastSmokeJobId: true, lastSmokeStatus: true, lastSmokeMessage: true },
        orderBy: { lastSmokeAt: "desc" }
      });
      const transactionPublicBlock = [
        candidate.scenario,
        transactionSourceScenario,
        ...attachAuthenticatedPlacementFailureClasses(transactionFailedSurfaceScenarios, transactionStructuredEvidence)
      ]
        .map((scenario) => authenticatedPlacementKnownPublicBlockReason(
          candidate.site!,
          transactionCanary.canaryMode,
          scenario
        ))
        .find((reason): reason is string => Boolean(reason));
      if (transactionPublicBlock) {
        throw new ScenarioSmokeJobError(`${transactionPublicBlock}; choose a different proven placement surface`);
      }
      if (candidate.queuedTests > 0) throw new ScenarioSmokeJobError("Candidate already has a queued placement test");
      const claimedCandidate = await tx.siteIntakeCandidate.updateMany({
        where: { id: candidate.id, updatedAt: candidate.updatedAt, queuedTests: 0 },
        data: {
          status: "testing",
          testStatus: "not_started",
          ...freshAuthenticatedPlacementCampaignCounters()
        }
      });
      if (!claimedCandidate.count) {
        throw new ScenarioSmokeJobError("Candidate changed while the authenticated placement canary was being prepared");
      }
      const registrationJob = await tx.job.findFirst({
        where: {
          status: "succeeded",
          emailAccountId: { not: null },
          selectionReason: { contains: `registration_probe:${candidate.id}` }
        },
        orderBy: { finishedAt: "desc" },
        select: { emailAccountId: true }
      });
      if (!registrationJob?.emailAccountId) throw new ScenarioSmokeJobError("No completed registration account is available for authenticated placement");
      const latest = await tx.siteScenario.findFirst({
        where: { siteId: candidate.site.id },
        orderBy: { version: "desc" },
        select: { version: true }
      });
      const scenario = await tx.siteScenario.create({
        data: {
          siteId: candidate.site.id,
          version: (latest?.version ?? 0) + 1,
          status: "candidate",
          schema: withAuthenticatedPlacementSiteClaim(
            withAuthenticatedPlacementCanaryMode(transactionCanary.schema, transactionCanary.canaryMode),
            {
              status: candidate.site.status,
              updatedAt: candidate.site.updatedAt
            }
          ) as Prisma.InputJsonValue,
          notes: ["profile", "profile_social"].includes(transactionCanary.canaryMode)
            ? "Authenticated placement canary. Reuses an exact registered account and exact observed profile selectors; writes one plain target URL and requires public smoke verification."
            : transactionCanary.canaryMode === "dle_profile"
            ? "Authenticated DLE profile canary. Reuses the exact owner form and writes one neutral description plus plain target URL with public verification."
            : transactionCanary.canaryMode === "wowonder_feed"
            ? "Authenticated WoWonder feed canary. Reuses an exact observed timeline composer; writes one dynamic plain URL and requires public profile verification."
            : transactionCanary.canaryMode === "writefreely_content"
            ? "Authenticated WriteFreely content canary. Reuses exact observed editor selectors; writes one dynamic Markdown link and requires public smoke verification."
            : transactionCanary.canaryMode === "ossn_content"
            ? "Authenticated OSSN content canary. Reuses exact observed wall-composer selectors; writes one dynamic plain URL and requires public profile verification."
            : "Authenticated placement canary. Reuses an exact registered account and a same-site strict read-blog family recipe; writes one dynamic target URL and requires public smoke verification."
        },
        include: { site: true }
      });
      const smoke = await createScenarioSmokeJob(tx, scenario, {
        targetUrl,
        description,
        timeoutSeconds: timeoutSeconds ?? 180,
        maxAttempts: 1,
        projectNumber: `AUTH-PLACE-${candidate.domain.replace(/[^a-z0-9]+/gi, "-").slice(0, 32)}-${Date.now()}`,
        siteIntakeCandidateId: candidate.id,
        authenticatedPlacementCandidateId: candidate.id,
        reuseEmailAccountId: registrationJob.emailAccountId
      });
      await tx.siteIntakeCandidate.update({
        where: { id: candidate.id },
        data: {
          scenarioId: scenario.id,
          status: "testing",
          testStatus: "not_started",
          ...freshAuthenticatedPlacementCampaignCounters(),
          jobIds: { push: smoke.job.id },
          reason: ["profile", "profile_social"].includes(transactionCanary.canaryMode)
            ? "Operator-approved authenticated placement canary queued with exact observed selectors and public verification."
            : transactionCanary.canaryMode === "dle_profile"
            ? "Operator-approved authenticated DLE profile canary queued with exact owner-form evidence and public verification."
            : transactionCanary.canaryMode === "wowonder_feed"
            ? "Operator-approved authenticated WoWonder feed canary queued with exact observed composer and public profile verification."
            : transactionCanary.canaryMode === "writefreely_content"
            ? "Operator-approved authenticated WriteFreely content canary queued with exact observed editor selectors and public verification."
            : transactionCanary.canaryMode === "ossn_content"
            ? "Operator-approved authenticated OSSN wall-post canary queued with exact observed composer selectors and public verification."
            : "Operator-approved authenticated read-blog content canary queued with strict family selectors and public verification."
        }
      });
      return {
        candidateId: candidate.id,
        domain: candidate.domain,
        scenarioId: scenario.id,
        jobId: smoke.job.id,
        canaryMode: transactionCanary.canaryMode
      };
    });
    await this.queue.addPlacementJob(created.jobId, { priority: 40 });
    return {
      queued: created,
      canaryMode: created.canaryMode,
      linkMode: "dynamic_plain_url",
      safety: "This endpoint performs one external profile/content write only after an explicit targetUrl and description are supplied; promotion still requires the ordinary public smoke gate."
    };
  }

  async create(input: LearningWaveDto) {
    const options = validateWaveInput(input);
    const preview = await this.preview(input);
    if (!preview.selectedFamily) {
      throw new BadRequestException("No reusable scenario family was selected. Choose one individual site explicitly or preflight a common platform family.");
    }
    if (preview.selected.length === 0) throw new BadRequestException("No eligible candidates for this learning wave");
    try {
      enforceScenarioFamilyLimits(preview.selectedFamily, { ...options, candidateIds: input.candidateIds });
    } catch (error) {
      throw new BadRequestException(error instanceof Error ? error.message : String(error));
    }
    return this.prisma.learningWave.create({
      data: {
        status: "queued",
        stage: options.stage,
        batchSize: preview.selected.length,
        maxConcurrency: options.maxConcurrency,
        targetUrl: input.targetUrl,
        anchor: input.anchor?.trim() || undefined,
        description: input.description?.trim() || undefined,
        config: {
          requestedBatchSize: options.batchSize,
          candidateIds: input.candidateIds ?? [],
          family: {
            fingerprint: preview.selectedFamily.fingerprint,
            placementType: preview.selectedFamily.placementType,
            mode: preview.selectedFamily.mode,
            ...(preview.selectedFamily.patternId ? { patternId: preview.selectedFamily.patternId } : {})
          }
        } as Prisma.InputJsonValue,
        counts: { queued: preview.selected.length },
        attempts: {
          create: preview.selected.map((candidate) => ({
            candidateId: candidate.id,
            domain: candidate.domain,
            stage: options.stage,
            targetUrl: input.targetUrl,
            anchor: input.anchor?.trim() || undefined
          }))
        }
      },
      include: { attempts: { orderBy: { createdAt: "asc" } } }
    });
  }

  async getWave(id: string) {
    const wave = await this.prisma.learningWave.findUnique({
      where: { id },
      include: {
        attempts: {
          orderBy: [{ createdAt: "asc" }],
          include: { pattern: { select: { id: true, fingerprint: true, placementType: true, status: true, successCount: true, failureCount: true } } }
        }
      }
    });
    if (!wave) throw new NotFoundException("Learning wave not found");
    return wave;
  }

  listWaves() {
    return this.prisma.learningWave.findMany({ orderBy: { createdAt: "desc" }, take: 25 });
  }

  listPatterns() {
    return this.prisma.scenarioPattern.findMany({ orderBy: [{ status: "asc" }, { successCount: "desc" }, { updatedAt: "desc" }] });
  }

  async disablePattern(id: string) {
    const result = await this.prisma.scenarioPattern.updateMany({ where: { id }, data: { status: "disabled" } });
    if (result.count === 0) throw new NotFoundException("Scenario pattern not found");
    return this.prisma.scenarioPattern.findUnique({ where: { id } });
  }

  private async loadEligibleCandidates(stage: number, candidateIds?: string[], options: { includeFutureCooldown?: boolean } = {}) {
    const candidates = await this.prisma.siteIntakeCandidate.findMany({
      where: {
        siteId: { not: null }
      },
      orderBy: [{ updatedAt: "desc" }, { domain: "asc" }],
      include: {
        site: {
          select: {
            status: true,
            updatedAt: true,
            disabledUntil: true,
            requiresCaptcha: true,
            publicLinkClass: true,
            publicLinkSourceJobId: true,
            scenarios: {
              where: { lastSmokeJobId: { not: null } },
              orderBy: { lastSmokeAt: "desc" },
              select: {
                schema: true,
                lastSmokeJobId: true,
                lastSmokeStatus: true,
                lastSmokeMessage: true
              }
            },
            errors: {
              where: {
                jobId: { not: null },
                diagnosticClass: { in: ["public_nofollow", "non_indexable"] }
              },
              select: { jobId: true, diagnosticClass: true }
            },
            placements: {
              where: { publicLinkClass: { in: ["public_nofollow", "non_indexable"] } },
              select: { jobId: true, publicLinkClass: true }
            }
          }
        },
        scenario: {
          select: {
            status: true,
            schema: true,
            lastSmokeJobId: true,
            lastSmokeStatus: true,
            lastSmokeMessage: true
          }
        }
      },
      take: 5000
    });
    const requestedIds = candidateIds?.length ? new Set(candidateIds) : null;
    const admission = buildDeterministicLearningAdmission(candidates);
    const eligible = candidates.filter((candidate) => {
      if (requestedIds && !requestedIds.has(candidate.id)) return false;
      if (["invalid", "duplicate", "promoted"].includes(candidate.status)) return false;
      if (!isAutomaticAuthenticatedLoginAdmissionEligible(candidate.analysis)) return false;
      if (getDeterministicLearningAdmissionReasons(candidate, admission).length > 0) return false;
      if (/\.(?:html?|php|aspx?|jsp)$/i.test(candidate.domain)) return false;
      if (candidate.site?.status === "active" && candidate.site.publicLinkClass === "strict_dofollow") return false;
      if (
        candidate.site?.status === "active" &&
        candidate.site.publicLinkClass === null &&
        allowsPersistedFallbackPlacement(readPlacementSuccessPolicy())
      ) {
        return false;
      }
      if (candidate.site?.status === "active" && candidate.scenario?.status === "active") return false;
      if (isKnownUsableAuthenticatedSurface(candidate)) return false;
      if (!options.includeFutureCooldown && candidate.site?.disabledUntil && candidate.site.disabledUntil > new Date()) return false;
      return candidateLearningStage(candidate) === stage;
    });
    // Imports contain multiple historical rows for the same domain.  The
    // previous first-row-wins rule let a newly imported stale row hide a
    // browser result stored on an older sibling.  Pick the sibling with a
    // current preflight first, so a domain is examined once and its latest
    // observed state drives both the queue and the operator backlog.
    return selectCurrentDomainRepresentatives(eligible);
  }

  /**
   * An explicitly nominated preflight is read-only: it only opens pages and
   * records current evidence. Historical manual_review must not prevent that
   * evidence refresh, otherwise legacy combined register-and-publish failures
   * permanently hide usable registration forms from the new conveyor.
   */
  private async loadPreflightCandidates(stage: number, candidateIds?: string[], options: { includeFutureCooldown?: boolean } = {}) {
    if (!candidateIds?.length) return this.loadEligibleCandidates(stage, undefined, options);
    const requested = new Set(candidateIds);
    const candidates = await this.prisma.siteIntakeCandidate.findMany({
      where: { id: { in: [...requested] }, siteId: { not: null } },
      include: {
        site: {
          select: {
            status: true,
            updatedAt: true,
            disabledUntil: true,
            requiresCaptcha: true,
            publicLinkClass: true,
            publicLinkSourceJobId: true
          }
        },
        scenario: {
          select: {
            status: true,
            schema: true,
            lastSmokeJobId: true,
            lastSmokeStatus: true,
            lastSmokeMessage: true
          }
        }
      },
      take: 5000
    });
    return candidates
      .filter((candidate) => {
        if (["invalid", "duplicate", "promoted"].includes(candidate.status)) return false;
        if (!isAutomaticAuthenticatedLoginAdmissionEligible(candidate.analysis)) return false;
        if (candidateLearningStage(candidate) !== stage) return false;
        if (!options.includeFutureCooldown && candidate.site?.disabledUntil && candidate.site.disabledUntil > new Date()) return false;
        return true;
      })
      .sort((left, right) => (candidateIds.indexOf(left.id) - candidateIds.indexOf(right.id)) || left.domain.localeCompare(right.domain));
  }

  /**
   * An operator may explicitly nominate a domain that was put into
   * manual_review by the obsolete "register and publish in one run" flow.
   * We never do this for a general batch: explicit candidates still have to
   * pass all current non-CAPTCHA and exact-selector guards below.
   */
  private async loadRegistrationProbeCandidates(stage: number, candidateIds?: string[]) {
    if (!candidateIds?.length) return this.loadEligibleCandidates(stage);
    const requested = new Set(candidateIds);
    const candidates = await this.prisma.siteIntakeCandidate.findMany({
      where: { id: { in: [...requested] }, siteId: { not: null } },
      include: {
        site: { select: { status: true, disabledUntil: true, requiresCaptcha: true } },
        scenario: { select: { status: true, schema: true } }
      },
      take: 10
    });
    const scenarioRepository = (this.prisma as unknown as {
      siteScenario?: {
        findMany(args: {
          where: { siteId: { in: string[] } };
          orderBy: Array<{ siteId: "asc" } | { version: "desc" }>;
          select: { siteId: true; status: true; schema: true };
        }): Promise<Array<{ siteId: string; status: string; schema: unknown }>>;
      };
    }).siteScenario;
    const latestScenarios = scenarioRepository && candidates.length > 0
      ? await scenarioRepository.findMany({
          where: { siteId: { in: candidates.flatMap((candidate) => candidate.siteId ?? []) } },
          orderBy: [{ siteId: "asc" }, { version: "desc" }],
          select: { siteId: true, status: true, schema: true }
        })
      : [];
    const latestScenarioBySiteId = new Map<string, { status: string; schema: unknown }>();
    for (const scenario of latestScenarios) {
      if (!latestScenarioBySiteId.has(scenario.siteId)) latestScenarioBySiteId.set(scenario.siteId, scenario);
    }
    return candidates
      .map((candidate) => ({
        ...candidate,
        scenario: (candidate.siteId ? latestScenarioBySiteId.get(candidate.siteId) : null) ?? candidate.scenario
      }))
      .filter((candidate) =>
        !["invalid", "duplicate", "promoted"].includes(candidate.status) &&
        isAutomaticAuthenticatedLoginAdmissionEligible(candidate.analysis)
      )
      .sort((left, right) => (candidateIds.indexOf(left.id) - candidateIds.indexOf(right.id)) || left.domain.localeCompare(right.domain));
  }

  private async applyRepeatedFamilyPreflightBlocks(stage: number) {
    const candidates = await this.loadEligibleCandidates(stage);
    const fingerprints = new Map<string, string>();
    const observations = candidates.flatMap((candidate) => {
      const fingerprint = learningCandidateFingerprint(candidate);
      fingerprints.set(candidate.id, fingerprint);
      const probe = readFreshLearningPreflight(candidate.analysis);
      if (!probe) return [];
      return [{ fingerprint, domain: candidate.domain, status: probe.status, reason: probe.reason }];
    });
    const decisions = findFamilyPreflightBlocks(observations);
    if (decisions.length === 0) return [];
    const now = new Date();
    const expiresAt = new Date(now.getTime() + 14 * 24 * 60 * 60 * 1000).toISOString();
    const applied = [];
    for (const decision of decisions) {
      const affected = candidates.filter((candidate) => fingerprints.get(candidate.id) === decision.fingerprint && !isFamilyPreflightBlocked(candidate.analysis, now));
      const updates = await mapWithConcurrency(affected, 6, async (candidate) => {
        const update = await this.prisma.siteIntakeCandidate.updateMany({
          where: { id: candidate.id, updatedAt: candidate.updatedAt },
          data: { analysis: jsonValue(markFamilyPreflightBlocked(candidate.analysis, { ...decision, expiresAt })) }
        });
        return update.count === 1;
      });
      applied.push({ ...decision, affectedCandidates: updates.filter(Boolean).length, expiresAt });
    }
    return applied;
  }
}

/**
 * An exact authenticated canary is a new scenario-version campaign, not a
 * continuation of broad workbook smoke attempts. One successful run already
 * proves fresh login, exact owner controls and a publicly rendered link; the
 * family promotion gate supplies cross-domain repetition separately.
 */
export function freshAuthenticatedPlacementCampaignCounters() {
  return {
    requestedTests: 1,
    queuedTests: 1,
    passedTests: 0,
    failedTests: 0,
    manualReviewTests: 0
  } as const;
}

export function isRegistrationProbeEligible(candidate: {
  analysis: unknown;
  site: { requiresCaptcha: boolean } | null;
  scenario: { schema: unknown } | null;
}, allowFailedRetry = false, options: { allowCaptcha?: boolean } = {}) {
  const currentSchema = buildCurrentRegistrationProbeSchema(candidate.analysis, candidate.scenario?.schema);
  const publicProfileGate = exactForumPublicProfileGate(
    candidate.analysis,
    readRecord(currentSchema)?.registrationAdapter,
    { allowPersistedOnly: readPlacementSuccessPolicy() === "persisted" }
  );
  if (!publicProfileGate.ready) return false;
  const resumeWithoutCaptcha = isRegistrationProbeResumeWithoutCaptcha(currentSchema);
  const localDeterministicCaptcha = isLocalDeterministicRegistrationCaptcha(currentSchema);
  if (registrationProbeRequiresCaptcha(candidate) && !options.allowCaptcha && !resumeWithoutCaptcha && !localDeterministicCaptcha) return false;
  const preflight = readFreshLearningPreflight(candidate.analysis);
  const analysis = readRecord(candidate.analysis);
  const registrationProbe = readRecord(analysis?.registrationProbe);
  const activationResume = resumeWithoutCaptcha && registrationProbe?.status === "failed";
  const captchaDeferred = Boolean(
    (options.allowCaptcha || resumeWithoutCaptcha) &&
    preflight?.status === "terminal_blocked" &&
    preflight.reason === "CAPTCHA deferred by deterministic non-CAPTCHA policy" &&
    registrationProbeRequiresCaptcha(candidate)
  );
  const exactTermsInterstitialDeferred = localDeterministicCaptcha && preflight?.status === "terminal_blocked";
  if (!preflight || (!["individual_scenario_required", "viable"].includes(preflight.status) && !captchaDeferred && !exactTermsInterstitialDeferred && !activationResume)) return false;
  if (typeof registrationProbe?.status === "string" && !(allowFailedRetry && registrationProbe.status === "failed")) return false;
  if (localDeterministicCaptcha) return true;
  if (resumeWithoutCaptcha) return Boolean(currentSchema);
  const passwordOptional = [
    "catalogportala_email_activation_mapping_v1",
    "catalogportala_account_setup_v2",
    "catalogportala_exact_login_resume_v3",
    "punbbforuma_punbb_activation_mapping_v1"
  ]
    .includes(String(readRecord(currentSchema)?.registrationAdapter ?? ""));
  const registrationGate = getSiteCandidateRegistrationGate(candidate.analysis, {
    allowCaptcha: options.allowCaptcha || resumeWithoutCaptcha,
    passwordOptional
  });
  if (!registrationGate.canQueue) return false;
  return Boolean(currentSchema);
}

export async function assertDurableNodebbRegistrationObservation(
  tx: Pick<Prisma.TransactionClient, "siteObservation">,
  candidateId: string,
  analysisInput: unknown,
  probeSchema: unknown
) {
  if (readRecord(probeSchema)?.registrationAdapter !== "nodebb_standard_registration_v1") return;
  const analysis = readRecord(analysisInput);
  const contract = exactNodebbRegistrationFamilyContract(readRecord(analysis?.registrationMap));
  if (!contract) throw new ScenarioSmokeJobError("Exact NodeBB registration contract is malformed");
  const durableObservation = await tx.siteObservation.findFirst({
    where: {
      id: contract.observationEvidence.observationId,
      candidateId,
      observationHash: contract.observationEvidence.observationHash,
      analyzerVersion: contract.observationEvidence.analyzerVersion,
      outcome: "exact_contract_proved"
    },
    select: { id: true }
  });
  if (!durableObservation) {
    throw new ScenarioSmokeJobError("Exact NodeBB registration contract has no matching immutable observation");
  }
}

export function shouldResetRegistrationCaptchaCooldown(input: {
  analysis: unknown;
  probeSchema: unknown;
  retryFailed: boolean;
  captchaEnabled: boolean;
}) {
  if (!input.retryFailed || !input.captchaEnabled || !scenarioHasCaptchaHandling(input.probeSchema)) return false;
  const previousProbe = readRecord(readRecord(input.analysis)?.registrationProbe);
  return previousProbe?.status === "failed" && previousProbe?.errorType === "captcha";
}

export function shouldResetRegistrationPreSubmitCooldown(input: {
  analysis: unknown;
  probeSchema: unknown;
  retryFailed: boolean;
}) {
  if (!input.retryFailed || readRecord(input.probeSchema)?.registrationAdapter !== "phpbb3_sortable_board_activation_resend_v3") return false;
  const previousProbe = readRecord(readRecord(input.analysis)?.registrationProbe);
  return isSortableBoardActivationResendHiddenMarkerRetry(previousProbe);
}

function scenarioHasCaptchaHandling(schema: unknown) {
  const steps = readRecord(schema)?.steps;
  if (!Array.isArray(steps)) return false;
  return steps.some((step) => {
    const candidate = readRecord(step);
    return candidate?.action === "solveCaptcha" ||
      candidate?.action === "solveExtendedCaptcha" ||
      candidate?.action === "solveTurnstile" ||
      candidate?.action === "solveImageCaptcha" ||
      (candidate?.action === "verifyFreshAuthenticatedSession" && candidate.allowLoginCaptcha === true) ||
      (candidate?.action === "completeWoWonderPasswordRecovery" && typeof candidate.captchaProvider === "string");
  });
}

function scenarioHasAction(schema: unknown, action: string) {
  const steps = readRecord(schema)?.steps;
  return Array.isArray(steps) && steps.some((step) => readRecord(step)?.action === action);
}

function isRegistrationProbeResumeWithoutCaptcha(schema: unknown) {
  const adapter = String(readRecord(schema)?.registrationAdapter ?? "");
  return [
    "captcha_registration_email_confirmation_resume_v1",
    "dle_fresh_login_resume_v1",
    "news_portal_a_email_confirmation_resume_v1",
    "ossn_email_confirmation_resume_v2",
    "phpbb3_sortable_board_activation_resume_v2",
    "phpbb3_sortable_board_activation_resend_v3"
  ].includes(adapter) &&
    !scenarioHasAction(schema, "completeWoWonderPasswordRecovery") &&
    !scenarioHasAction(schema, "solveCaptcha") &&
    !scenarioHasAction(schema, "solveExtendedCaptcha") &&
    !scenarioHasAction(schema, "solveTurnstile") &&
    !scenarioHasAction(schema, "solveImageCaptcha");
}

export function isLocalDeterministicRegistrationCaptcha(schema: unknown) {
  return isExactLocalDeterministicRegistrationCaptcha(schema);
}

function validateAuthenticatedPlacementTarget(input: string) {
  let url: URL;
  try {
    url = new URL(input?.trim());
  } catch {
    throw new BadRequestException("targetUrl must be an absolute public HTTP(S) URL");
  }
  const hostname = url.hostname.toLowerCase();
  if (!["http:", "https:"].includes(url.protocol) || !hostname || hostname === "localhost" || hostname.endsWith(".localhost") || hostname.endsWith(".invalid")) {
    throw new BadRequestException("targetUrl must be an absolute public HTTP(S) URL");
  }
  return url.toString();
}

/**
 * Runtime browser evidence wins over a historical scenario. Imported scenarios
 * frequently preserve selectors from an earlier version of a registration
 * form, while preflight observes the form that exists today.
 */
export function buildCurrentRegistrationProbeSchema(analysis: unknown, historicalSchema: unknown) {
  const current = buildRegistrationProbeSchemaFromAnalysis(analysis);
  const registrationProbe = readRecord(readRecord(analysis)?.registrationProbe);
  const failedAdapter = registrationProbe?.status === "failed" && typeof registrationProbe.registrationAdapter === "string"
    ? registrationProbe.registrationAdapter
    : null;
  const historical = buildRegistrationProbeSchema(historicalSchema) ??
    storedRegistrationProbeSchemaForRetry(historicalSchema, failedAdapter);
  if (current) {
    if (
      failedAdapter &&
      readRecord(current)?.registrationAdapter !== failedAdapter &&
      readRecord(historical)?.registrationAdapter === failedAdapter
    ) {
      return historical;
    }
    return current;
  }
  // Once any registration probe has a durable state, a null current schema is
  // an intentional one-shot stop. Falling back to an imported historical
  // scenario could submit a second account after an adapter blocked retry.
  const adapter = String(registrationProbe?.registrationAdapter ?? "");
  if (
    registrationProbe?.stage === "controlled_one_shot_guard" ||
    [
      "ossn_standard_registration_v1",
      "discuz_image_captcha_v1",
      "phpbb2_image_captcha_v1",
      "phpbb3_standard_v1",
      "phpbb3_standard_hcaptcha_v2",
      "phpbb3_sortable_board_sortable_captcha_v1",
      "phpbb3_sortable_board_activation_resume_v2",
      "phpbb3_sortable_board_activation_resend_v3",
      "smf_standard_v1",
      "smf_standard_hcaptcha_v2",
      "nodebb_standard_registration_v1"
    ].includes(adapter)
  ) return null;
  return historical;
}

function storedRegistrationProbeSchemaForRetry(historicalSchema: unknown, failedAdapter: string | null) {
  if (!failedAdapter) return null;
  const schema = readRecord(historicalSchema);
  if (
    schema?.kind !== "playwright_steps" ||
    schema.probeOnly !== true ||
    schema.registrationAdapter !== failedAdapter ||
    !Array.isArray(schema.steps)
  ) return null;
  return schema;
}

export function resolveAuthenticatedMappingTimeoutSeconds(analysis: unknown) {
  const registrationProbe = readRecord(readRecord(analysis)?.registrationProbe);
  return registrationProbe?.registrationAdapter === "captcha_registration_fresh_login_resume_v1" ? 300 : 120;
}

function recordRegistrationProbeQueued(existingAnalysis: unknown, jobId: string, registrationAdapter?: unknown, retryFailed = false) {
  const analysis = readRecord(existingAnalysis) ?? {};
  const previousProbe = readRecord(analysis.registrationProbe) ?? {};
  const previousRetryCount = typeof previousProbe.automatedRetryCount === "number" && Number.isInteger(previousProbe.automatedRetryCount)
    ? Math.max(0, previousProbe.automatedRetryCount)
    : 0;
  const automatedRetryCount = retryFailed && previousProbe.status === "failed"
    ? previousRetryCount + 1
    : previousRetryCount;
  return {
    ...analysis,
    registrationProbe: {
      ...previousProbe,
      version: 1,
      status: "queued",
      queuedAt: new Date().toISOString(),
      jobId,
      automatedRetryCount,
      registrationAdapter: typeof registrationAdapter === "string" ? registrationAdapter : null,
      safety: "no_target_write_or_publication"
    }
  };
}

function recordAuthenticatedMappingQueued(existingAnalysis: unknown, jobId: string) {
  const analysis = readRecord(existingAnalysis) ?? {};
  const previousMapping = readRecord(analysis.authenticatedMapping) ?? {};
  const previousRetryCount = typeof previousMapping.automatedRetryCount === "number" && Number.isInteger(previousMapping.automatedRetryCount)
    ? Math.max(0, previousMapping.automatedRetryCount)
    : 0;
  return {
    ...analysis,
    authenticatedMapping: {
      ...previousMapping,
      version: 1,
      status: "queued",
      queuedAt: new Date().toISOString(),
      jobId,
      automatedRetryCount: previousMapping.status === "failed" ? previousRetryCount + 1 : previousRetryCount,
      safety: "no_target_write_or_publication"
    }
  };
}

export async function resolveAuthenticatedMappingEmailAccountIdTx(
  tx: Prisma.TransactionClient,
  candidate: {
    id: string;
    analysis: unknown;
    site: { id: string };
  }
) {
  const registrationJob = await tx.job.findFirst({
    where: {
      status: "succeeded",
      emailAccountId: { not: null },
      selectionReason: { contains: `registration_probe:${candidate.id}` }
    },
    orderBy: { finishedAt: "desc" },
    select: { emailAccountId: true }
  });
  if (registrationJob?.emailAccountId) return registrationJob.emailAccountId;

  const sprint500EmailAccountId = sprint500RegisteredEmailAccountId(candidate.analysis);
  if (!sprint500EmailAccountId) return null;
  const credential = await tx.siteAccountCredential.findFirst({
    where: {
      siteId: candidate.site.id,
      emailAccountId: sprint500EmailAccountId
    },
    select: { emailAccountId: true }
  });
  return credential?.emailAccountId ?? null;
}

export function shouldRecoverViableCandidateCooldown(
  explicitlyAllowed: boolean,
  site: { status: string; disabledUntil: Date | null } | null,
  probe: LearningCandidatePreflight
) {
  if (!explicitlyAllowed || probe.status !== "viable" || !site || site.status === "active") return false;
  if (site.status === "broken") return true;
  if (!(["candidate", "manual_review"] as string[]).includes(site.status)) return false;
  return Boolean(site.disabledUntil && site.disabledUntil > new Date());
}

export function mergeLearningPreflightAnalysis(
  existingAnalysis: unknown,
  freshAnalysis: unknown,
  probe: LearningCandidatePreflight,
  attemptedUrl?: string
) {
  const existing = readRecord(existingAnalysis) ?? {};
  const fresh = readRecord(freshAnalysis) ?? {};
  const existingRegistration = readRecord(existing.registrationMap) ?? {};
  const freshRegistration = readRecord(fresh.registrationMap) ?? {};
  const persistedExisting = sanitizeAnalysisRouteStateForPersistence(existing);
  const persistedFresh = sanitizeAnalysisRouteStateForPersistence(fresh);
  const persistedExistingRegistration = sanitizeRegistrationMapRouteStateForPersistence(existingRegistration);
  const persistedFreshRegistration = sanitizeRegistrationMapRouteStateForPersistence(freshRegistration);
  const mergedDiscoveredEntryLinks = mergeDiscoveredEntryLinks(
    persistedExistingRegistration.discoveredEntryLinks,
    persistedFreshRegistration.discoveredEntryLinks
  );
  const durableDiscoveredEntryLinks = mergeDiscoveredEntryLinks(
    persistedExistingRegistration.discoveredEntryLinks,
    undefined
  );
  // A typed NodeBB registration map is an evidence-bound execution bundle:
  // fields, submit evidence and the immutable observation must agree. Generic
  // GET-only analysis may add entry links, but only the dedicated exact audit
  // is allowed to replace or repair that bundle. This also keeps malformed
  // typed maps fail-closed instead of accidentally "repairing" them from
  // lower-confidence explorer selectors.
  const existingNodebbContract = exactNodebbRegistrationFamilyContract(existingRegistration);
  const nodebbRequiresRevalidation = existingNodebbContract
    ? hasExplicitNodebbRegistrationConflict(fresh, freshRegistration, existingNodebbContract, attemptedUrl)
    : false;
  const routeDecision = resolveRegistrationRouteEvidenceMerge(
    existing,
    fresh,
    { probeStatus: probe.status, checkedAt: probe.checkedAt },
    attemptedUrl
  );
  const mergedGenericRegistration: Record<string, unknown> = routeDecision.acceptedFresh
    ? { ...persistedExistingRegistration, ...persistedFreshRegistration, discoveredEntryLinks: mergedDiscoveredEntryLinks }
    : {
        ...persistedExistingRegistration,
        ...(Object.prototype.hasOwnProperty.call(persistedFreshRegistration, "blockers")
          ? { blockers: persistedFreshRegistration.blockers }
          : {}),
        discoveredEntryLinks: durableDiscoveredEntryLinks
      };
  if (routeDecision.registrationUrl && routeDecision.registrationRouteEvidence) {
    mergedGenericRegistration.registrationUrl = routeDecision.registrationUrl;
    mergedGenericRegistration.registrationRouteEvidence = routeDecision.registrationRouteEvidence;
  } else {
    delete mergedGenericRegistration.registrationUrl;
    delete mergedGenericRegistration.registrationRouteEvidence;
  }
  const registrationMap = isTypedNodebbRegistrationContract(existingRegistration)
    ? {
        ...existingRegistration,
        discoveredEntryLinks: mergedDiscoveredEntryLinks,
        ...(nodebbRequiresRevalidation
          ? {
              nodebbContractRevalidation: {
                version: 1,
                status: "required",
                checkedAt: probe.checkedAt,
                reason: "fresh_registration_structure_conflict"
              }
            }
          : {})
      }
    : mergedGenericRegistration;

  return sanitizeAnalysisRouteStateForPersistence({
    ...persistedExisting,
    ...persistedFresh,
    registrationMap,
    learningPreflight: probe
  });
}

function hasExplicitNodebbRegistrationConflict(
  freshAnalysis: Record<string, unknown>,
  freshRegistration: Record<string, unknown>,
  contract: ExactNodebbRegistrationFamilyContract,
  attemptedUrl?: string
) {
  if (
    freshAnalysis.source !== "html_fetch" ||
    typeof freshAnalysis.httpStatus !== "number" ||
    freshAnalysis.httpStatus < 200 || freshAnalysis.httpStatus >= 300 ||
    !sameCanonicalHttpUrl(attemptedUrl ?? freshAnalysis.fetchedUrl, contract.registrationUrl)
  ) return false;
  if (!sameCanonicalHttpUrl(freshAnalysis.fetchedUrl, contract.registrationUrl)) return true;
  const fields = readRecord(freshRegistration.fields);
  const submit = readRecord(freshRegistration.submit);
  const capabilities = readRecord(freshAnalysis.capabilities);
  const observedActionUrls = [...new Set(stringArray(submit?.evidence)
    .filter((value) => value.startsWith("form action="))
    .map((value) => value.slice("form action=".length)))];
  const observedMethods = [...new Set(stringArray(submit?.evidence)
    .filter((value) => value.startsWith("form method="))
    .map((value) => value.slice("form method=".length).trim().toLowerCase()))];
  return freshRegistration.mode !== "registration" ||
    !sameCanonicalHttpUrl(freshRegistration.registrationUrl, contract.registrationUrl) ||
    exactDetectedFieldSelector(fields?.email) !== contract.emailSelector ||
    exactDetectedFieldSelector(fields?.username) !== contract.usernameSelector ||
    exactDetectedFieldSelector(fields?.password) !== contract.passwordSelector ||
    exactDetectedFieldSelector(fields?.passwordConfirmation) !== contract.passwordConfirmationSelector ||
    submit?.selector !== contract.submitSelector ||
    observedActionUrls.length !== 1 ||
    !sameCanonicalHttpUrl(observedActionUrls[0], contract.registrationActionUrl, contract.registrationUrl) ||
    observedMethods.length !== 1 || observedMethods[0] !== "post" ||
    (Array.isArray(freshRegistration.requiredCheckboxes) && freshRegistration.requiredCheckboxes.length > 0) ||
    Boolean(readRecord(freshRegistration.hcaptcha)) ||
    capabilities?.registrationFormDetected !== true ||
    capabilities?.captchaDetected === true ||
    capabilities?.botChallengeDetected === true ||
    capabilities?.unsupportedRequiredFieldDetected === true;
}

function exactDetectedFieldSelector(input: unknown) {
  const field = readRecord(input);
  return field?.source === "detected" && typeof field.selector === "string" ? field.selector : null;
}

function sameCanonicalHttpUrl(leftInput: unknown, rightInput: unknown, leftBase?: string) {
  if (typeof leftInput !== "string" || typeof rightInput !== "string") return false;
  try {
    const left = new URL(leftInput, leftBase);
    const right = new URL(rightInput);
    if (![left.protocol, right.protocol].every((protocol) => protocol === "http:" || protocol === "https:")) return false;
    if (left.username || left.password || right.username || right.password) return false;
    const path = (value: URL) => `/${value.pathname.split("/").filter(Boolean).join("/")}`;
    return left.protocol === right.protocol && left.host === right.host &&
      path(left) === path(right) && left.search === right.search && !left.hash && !right.hash;
  } catch {
    return false;
  }
}

/**
 * Historical workbook examples can disappear, redirect behind a login, or be
 * de-indexed. Keep that result visible to an operator without replacing a
 * current, explicit workbook route with a terminal failure.
 */
export function mergeHistoricalPublicExampleWarnings(analysis: unknown, warnings: string[]) {
  const base = readRecord(analysis) ?? {};
  if (warnings.length === 0) return base;
  return {
    ...base,
    workbookHistoricalExamplePreflight: {
      version: 1,
      checkedAt: new Date().toISOString(),
      warnings: [...new Set(warnings)]
    }
  };
}

export function resolvePreflightEntryUrl(analysis: unknown, fallbackUrl: string) {
  return resolvePreflightEntryUrls(analysis, fallbackUrl, 1)[0] ?? fallbackUrl;
}

export function isFamilyPreflightBlocked(analysis: unknown, now = new Date()) {
  const block = readRecord(readRecord(analysis)?.familyPreflight);
  if (block?.status !== "blocked" || typeof block.expiresAt !== "string") return false;
  const expiresAt = new Date(block.expiresAt);
  return Number.isFinite(expiresAt.getTime()) && expiresAt > now;
}

export function markFamilyPreflightBlocked(
  analysis: unknown,
  input: { fingerprint: string; reasonCode: string; domains: string[]; expiresAt: string }
) {
  return {
    ...(readRecord(analysis) ?? {}),
    familyPreflight: {
      version: 1,
      status: "blocked",
      fingerprint: input.fingerprint,
      reasonCode: input.reasonCode,
      sourceDomains: input.domains,
      blockedAt: new Date().toISOString(),
      expiresAt: input.expiresAt
    }
  };
}

/**
 * Intake must discover evidence for one real platform family before spending
 * browser capacity on unrelated generic websites.  Generic domains remain a
 * fallback, never the first batch when a shared fingerprint is available.
 */
export function selectFamilyFirstPreflightCandidates<
  T extends { id: string; url: string; analysis: unknown; scenario: { schema: unknown } | null }
>(candidates: T[], limit: number) {
  const byFingerprint = new Map<string, T[]>();
  for (const candidate of candidates) {
    const examples = extractLearningExamples(candidate.analysis, candidate.scenario?.schema);
    const fingerprint = deriveScenarioFingerprint({
      siteUrl: candidate.url,
      exampleUrls: examples,
      analysis: readRecord(candidate.analysis),
      scenarioSchema: candidate.scenario?.schema
    });
    if (!isReusableFamilyFingerprint(fingerprint)) continue;
    const family = byFingerprint.get(fingerprint) ?? [];
    family.push(candidate);
    byFingerprint.set(fingerprint, family);
  }
  const familyFirst = [...byFingerprint.entries()]
    .filter(([, family]) => family.length >= 2)
    .sort(([leftFingerprint, left], [rightFingerprint, right]) => right.length - left.length || leftFingerprint.localeCompare(rightFingerprint))
    .flatMap(([, family]) => family);
  const selected: T[] = [];
  const seen = new Set<string>();
  for (const candidate of [...familyFirst, ...candidates]) {
    if (seen.has(candidate.id)) continue;
    seen.add(candidate.id);
    selected.push(candidate);
    if (selected.length >= limit) break;
  }
  return selected;
}

export function selectCurrentDomainRepresentatives<T extends { domain: string; analysis: unknown }>(candidates: T[]) {
  const representatives = new Map<string, T>();
  for (const candidate of candidates) {
    const domain = normalizeDomain(candidate.domain) || candidate.domain.toLowerCase();
    const current = representatives.get(domain);
    if (!current || shouldReplaceDomainRepresentative(current, candidate)) {
      representatives.set(domain, candidate);
    }
  }
  return [...representatives.values()];
}

export function isKnownUsableAuthenticatedSurface(candidate: {
  site: {
    publicLinkClass: string | null;
    publicLinkSourceJobId?: string | null;
    scenarios?: Array<{
      schema: unknown;
      lastSmokeJobId: string | null;
      lastSmokeStatus: string | null;
      lastSmokeMessage?: string | null;
    }>;
    errors?: Array<{ jobId: string | null; diagnosticClass: string | null }>;
    placements?: Array<{ jobId: string; publicLinkClass: string | null }>;
  } | null;
  scenario: {
    schema: unknown;
    lastSmokeJobId: string | null;
    lastSmokeStatus: string | null;
    lastSmokeMessage?: string | null;
  } | null;
}) {
  if (!candidate.site) return false;
  const candidateMode = readAuthenticatedPlacementCanaryMode(candidate.scenario?.schema);
  if (!candidateMode) return false;
  const structuredEvidence = [
    ...(candidate.site.errors ?? []),
    ...(candidate.site.placements ?? []).map((placement) => ({
      jobId: placement.jobId,
      diagnosticClass: placement.publicLinkClass
    }))
  ];
  const scenarios = [
    candidate.scenario,
    ...attachAuthenticatedPlacementFailureClasses(candidate.site.scenarios ?? [], structuredEvidence)
  ];
  return scenarios.some((scenario) => Boolean(
    authenticatedPlacementKnownUsableSurface(candidate.site!, candidateMode, scenario)
  ));
}

export function authenticatedPlacementSourceScenarioId(site: {
  id: string;
  publicLinkSourceJobId?: string | null;
  publicLinkSourceJob?: { siteId: string; selectionReason: string | null } | null;
}) {
  if (
    !site.publicLinkSourceJobId ||
    !site.publicLinkSourceJob ||
    site.publicLinkSourceJob.siteId !== site.id
  ) return null;
  return parseSmokeScenarioId(site.publicLinkSourceJob.selectionReason);
}

export function attachAuthenticatedPlacementFailureClasses<Scenario extends {
  lastSmokeJobId: string | null;
}>(
  scenarios: Scenario[],
  errors: Array<{ jobId: string | null; diagnosticClass: string | null }>
) {
  const classifications = new Map(
    errors
      .filter((error): error is { jobId: string; diagnosticClass: string } => Boolean(error.jobId && error.diagnosticClass))
      .map((error) => [error.jobId, error.diagnosticClass])
  );
  return scenarios.map((scenario) => ({
    ...scenario,
    publicLinkClass: scenario.lastSmokeJobId ? classifications.get(scenario.lastSmokeJobId) ?? null : null
  }));
}

export function publicExampleFailurePreflight(candidateUrl: string, reason: string): LearningCandidatePreflight {
  return {
    version: 1,
    status: "terminal_blocked",
    score: 0,
    checkedAt: new Date().toISOString(),
    fetchedUrl: candidateUrl,
    reason,
    signals: ["public_example_unavailable"]
  };
}

function shouldReplaceDomainRepresentative<T extends { analysis: unknown }>(current: T, candidate: T) {
  const currentProbe = readFreshLearningPreflight(current.analysis);
  const candidateProbe = readFreshLearningPreflight(candidate.analysis);
  if (candidateProbe && !currentProbe) return true;
  if (!candidateProbe && currentProbe) return false;
  if (candidateProbe && currentProbe) {
    return new Date(candidateProbe.checkedAt).getTime() > new Date(currentProbe.checkedAt).getTime();
  }

  // Freshness controls whether a probe may be reused, but it must not decide
  // which duplicate row represents a domain.  Once both probes expire, keep
  // the newest observation so the next preflight refreshes the current route
  // instead of reviving an older workbook/import sibling.
  const currentCheckedAt = learningPreflightCheckedAt(current.analysis);
  const candidateCheckedAt = learningPreflightCheckedAt(candidate.analysis);
  if (candidateCheckedAt === null) return false;
  if (currentCheckedAt === null) return true;
  return candidateCheckedAt > currentCheckedAt;
}

function learningPreflightCheckedAt(analysis: unknown) {
  const raw = readRecord(readRecord(analysis)?.learningPreflight)?.checkedAt;
  if (typeof raw !== "string") return null;
  const value = new Date(raw).getTime();
  return Number.isFinite(value) ? value : null;
}

function learningCandidateFingerprint(candidate: { url: string; analysis: unknown; scenario: { schema: unknown } | null }) {
  return deriveScenarioFingerprint({
    siteUrl: candidate.url,
    exampleUrls: extractLearningExamples(candidate.analysis, candidate.scenario?.schema),
    analysis: readRecord(candidate.analysis),
    scenarioSchema: candidate.scenario?.schema
  });
}

function uniqueFamilyBlocks<T extends { fingerprint: string; reasonCode: string }>(blocks: T[]) {
  const seen = new Set<string>();
  return blocks.filter((block) => {
    const key = `${block.fingerprint}\u0000${block.reasonCode}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function individualPlanRank(status: string) {
  if (status === "ready_for_approved_probe") return 0;
  if (status === "needs_authenticated_mapping") return 1;
  if (status === "needs_registration_mapping") return 2;
  return 3;
}

function mergeDiscoveredEntryLinks(existing: unknown, fresh: unknown) {
  const result: unknown[] = [];
  const seen = new Set<string>();
  for (const value of [
    ...(Array.isArray(existing) ? existing : []),
    ...(Array.isArray(fresh) ? fresh : [])
  ]) {
    const record = readRecord(value);
    const identity = record
      ? `${String(record.url ?? "")}|${String(record.evidence ?? "")}`
      : JSON.stringify(value);
    if (seen.has(identity)) continue;
    seen.add(identity);
    result.push(value);
  }
  return result;
}

function validateWaveInput(input: LearningWaveDto) {
  const stage = validateStage(input.stage);
  try {
    const target = new URL(input.targetUrl);
    if (!["http:", "https:"].includes(target.protocol)) throw new Error();
  } catch {
    throw new BadRequestException("targetUrl must include http:// or https://");
  }
  const defaultBatch = input.stage === 1 ? 10 : 25;
  const batchSize = input.batchSize ?? defaultBatch;
  if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > 25) throw new BadRequestException("batchSize must be an integer from 1 to 25");
  const maxConcurrency = input.maxConcurrency ?? 6;
  if (!Number.isInteger(maxConcurrency) || maxConcurrency < 1 || maxConcurrency > 6) throw new BadRequestException("maxConcurrency must be an integer from 1 to 6");
  return { stage, batchSize, maxConcurrency };
}

function validateStagedCoordinatorInput(input: StagedAdmissionCoordinatorDto) {
  const stage = validateStage(input.stage ?? 4);
  const limit = integerInRange("limit", input.limit ?? 25, 1, 100);
  const allowPlacementWrites = input.allowPlacementWrites === true;
  const allowCaptcha = input.allowCaptcha === true;
  const captchaProvider = validateOptionalCaptchaProvider(input.captchaProvider);
  const timeoutSeconds = input.timeoutSeconds === undefined
    ? undefined
    : integerInRange("timeoutSeconds", input.timeoutSeconds, 30, 600);
  const defaults: StagedAdmissionBudget = {
    metadata: limit,
    preflight: Math.min(limit, 25),
    registrations: Math.min(limit, 10),
    captchaRegistrations: 0,
    mappings: Math.min(limit, 10),
    placementCanaries: allowPlacementWrites ? Math.min(limit, 1) : 0,
    queuedJobs: 10
  };
  const budget: StagedAdmissionBudget = {
    metadata: integerInRange("budget.metadata", input.budget?.metadata ?? defaults.metadata, 0, 100),
    preflight: integerInRange("budget.preflight", input.budget?.preflight ?? defaults.preflight, 0, 25),
    registrations: integerInRange("budget.registrations", input.budget?.registrations ?? defaults.registrations, 0, 10),
    captchaRegistrations: integerInRange("budget.captchaRegistrations", input.budget?.captchaRegistrations ?? defaults.captchaRegistrations, 0, 10),
    mappings: integerInRange("budget.mappings", input.budget?.mappings ?? defaults.mappings, 0, 10),
    placementCanaries: integerInRange("budget.placementCanaries", input.budget?.placementCanaries ?? defaults.placementCanaries, 0, 10),
    queuedJobs: integerInRange("budget.queuedJobs", input.budget?.queuedJobs ?? defaults.queuedJobs, 0, 10)
  };
  const candidateIds = [...new Set(input.candidateIds?.map((value) => value.trim()).filter(Boolean) ?? [])];
  if (candidateIds.length > 100) throw new BadRequestException("candidateIds must contain at most 100 unique ids");
  let targetUrl: string | undefined;
  let description: string | undefined;
  if (allowPlacementWrites) {
    targetUrl = validateAuthenticatedPlacementTarget(input.targetUrl ?? "");
    description = input.description?.trim();
    if (!description) throw new BadRequestException("description is required when allowPlacementWrites=true");
    if (budget.placementCanaries < 1) {
      throw new BadRequestException("budget.placementCanaries must be at least 1 when allowPlacementWrites=true");
    }
  }
  return {
    dryRun: input.dryRun !== false,
    stage,
    limit,
    budget,
    allowPlacementWrites,
    allowCaptcha,
    captchaProvider,
    timeoutSeconds,
    targetUrl,
    description
  };
}

function defaultRegistrationProbeTimeoutSeconds(probeSchema: Record<string, unknown>) {
  const adapter = String(readRecord(probeSchema)?.registrationAdapter ?? "");
  if ([
    "news_portal_a_email_confirmation_resume_v1",
    "ossn_email_confirmation_resume_v2",
    "captcha_registration_email_confirmation_resume_v1",
    "captcha_registration_fresh_login_resume_v1",
    "phpbb3_sortable_board_sortable_captcha_v1",
    "phpbb3_sortable_board_activation_resume_v2",
    "phpbb3_sortable_board_activation_resend_v3"
  ].includes(adapter)) {
    return 900;
  }
  if (adapter === "dle_image_captcha_v1") return 300;
  if (adapter === "news_portal_a_dynamic_form_v1") return 300;
  return 180;
}

function integerInRange(name: string, value: number, min: number, max: number) {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new BadRequestException(`${name} must be an integer from ${min} to ${max}`);
  }
  return value;
}

function validateOptionalCaptchaProvider(input: unknown): CaptchaProviderId | undefined {
  if (input === undefined || input === null || input === "") return undefined;
  if (input === "capmonster" || input === "capguru" || input === "rucaptcha") return input;
  throw new BadRequestException("captchaProvider must be capmonster, capguru or rucaptcha");
}

function stagedActiveJobKinds(jobs: Array<{ selectionReason: string | null }>) {
  const result = new Map<string, Set<"registration" | "mapping" | "placement">>();
  const add = (candidateId: string | null, kind: "registration" | "mapping" | "placement") => {
    if (!candidateId) return;
    const kinds = result.get(candidateId) ?? new Set();
    kinds.add(kind);
    result.set(candidateId, kinds);
  };
  for (const job of jobs) {
    add(parseRegistrationProbeCandidateId(job.selectionReason), "registration");
    add(parseAuthenticatedMappingCandidateId(job.selectionReason), "mapping");
    add(parseAuthenticatedPlacementCandidateId(job.selectionReason), "placement");
  }
  return result;
}

function publicCoordinatorPlan(plan: StagedAdmissionCandidatePlan) {
  const { refreshedAnalysis: _analysis, ...result } = plan;
  return result;
}

function groupCoordinatorPlans(plans: StagedAdmissionCandidatePlan[]) {
  const result: Partial<Record<StagedAdmissionAction, StagedAdmissionCandidatePlan[]>> = {};
  for (const plan of plans) (result[plan.action] ??= []).push(plan);
  return result;
}

function countCoordinatorActions(plans: StagedAdmissionCandidatePlan[]) {
  return plans.reduce<Partial<Record<StagedAdmissionAction, number>>>((counts, plan) => {
    counts[plan.action] = (counts[plan.action] ?? 0) + 1;
    return counts;
  }, {});
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

async function lockStagedCandidateTx(
  tx: Prisma.TransactionClient,
  candidateId: string,
  stage: "registration" | "mapping" | "placement"
) {
  if (typeof tx.$executeRaw !== "function") return;
  await tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${`staged-admission:${candidateId}:${stage}`}))`);
}

async function hasActiveStagedJobTx(
  tx: Prisma.TransactionClient,
  candidateId: string,
  token: "registration_probe" | "authenticated_mapping" | "authenticated_placement"
) {
  if (!tx.job || typeof tx.job.findFirst !== "function") return false;
  return Boolean(await tx.job.findFirst({
    where: {
      status: { in: ["queued", "running", "retrying"] },
      selectionReason: { contains: `${token}:${candidateId}` }
    },
    select: { id: true }
  }));
}

function validateStage(stage: number) {
  if (!Number.isInteger(stage) || stage < 1 || stage > 4) throw new BadRequestException("stage must be an integer from 1 to 4");
  return stage;
}

function validateAuthenticatedMappingWaveInput(input: AuthenticatedMappingWaveDto) {
  if (input.candidateIds !== undefined && !Array.isArray(input.candidateIds)) {
    throw new BadRequestException("candidateIds must be an array when provided");
  }
  const candidateIds = input.candidateIds?.map((value) => value.trim()).filter(Boolean) ?? [];
  if (candidateIds.length > 5_000) {
    throw new BadRequestException("candidateIds must contain no more than 5000 candidates");
  }
  const limit = input.limit ?? 10;
  if (!Number.isInteger(limit) || limit < 1 || limit > 25) {
    throw new BadRequestException("limit must be an integer from 1 to 25");
  }
  return { dryRun: input.dryRun !== false, limit };
}

export function candidateLearningStage(candidate: { analysis: unknown; draftSchema: unknown; scenario: { schema: unknown } | null }) {
  const schema = readRecord(candidate.scenario?.schema) ?? readRecord(candidate.draftSchema);
  const recipe = readRecord(schema?.placementRecipe);
  const examples = extractExamples(candidate.analysis, schema);
  const placementType = String(recipe?.placementType ?? classifyExamples(examples));
  const analysis = readRecord(candidate.analysis);
  const metadata = readRecord(analysis?.workbookMetadata);
  const registrationMap = readRecord(analysis?.registrationMap);
  const hasInstruction = stringArray(metadata?.sourceSheets).some((sheet) => /instruction|инструкц/i.test(sheet));
  const directProfile = registrationMap?.mode === "direct_submission";
  if (hasInstruction || (placementType === "profile" && directProfile)) return 1;
  if (placementType === "profile") return 2;
  if (["content", "forum", "query_based", "article"].includes(placementType)) return 3;
  return 4;
}

export function extractLearningExamples(analysis: unknown, schema: unknown) {
  return extractExamples(analysis, readRecord(schema));
}

function extractExamples(analysis: unknown, schema: Record<string, unknown> | null) {
  const analysisRecord = readRecord(analysis);
  const map = readRecord(analysisRecord?.registrationMap);
  const workbookEvidence = readRecord(analysisRecord?.workbookInstructionEvidence);
  const links = Array.isArray(map?.discoveredEntryLinks)
    ? map.discoveredEntryLinks
        .filter((item) => ["linkbuilding_workbook_example", "linkbuilding_workbook_public_example"].includes(String(readRecord(item)?.evidence ?? "")))
        .map((item) => readRecord(item)?.url)
        .filter((value): value is string => typeof value === "string")
    : [];
  return [...new Set([
    ...stringArray(schema?.workbookExampleUrls),
    ...stringArray(schema?.noLegacyTemplateWorkbookExampleUrls),
    ...stringArray(workbookEvidence?.publicUrlExamples),
    ...links
  ])]
    .filter(isUsefulPlacementExampleUrl)
    .slice(0, 5);
}

function classifyExamples(examples: string[]) {
  const value = examples[0]?.toLowerCase() ?? "";
  if (/\/(?:users?|members?|profile|author|u)\b|profile\.aspx/.test(value)) return "profile";
  if (/\?(?:.*(?:post|forum|topic|thread)_?id=)/.test(value)) return "query_based";
  if (/\/(?:forum|topic|thread|discussion)\b/.test(value)) return "forum";
  if (value) return "content";
  return "unknown";
}

function candidateSummary(
  candidate: { id: string; domain: string; url: string; analysis: unknown; scenario: { schema: unknown } | null },
  preflight = readFreshLearningPreflight(candidate.analysis)
) {
  const examples = extractLearningExamples(candidate.analysis, candidate.scenario?.schema);
  return { id: candidate.id, domain: candidate.domain, url: candidate.url, examples, exampleClass: classifyExamples(examples), preflight };
}

function selectFamilyCandidates<
  T extends { id: string; score: number; analysis: unknown }
>(candidates: T[], family: ScenarioFamilyPlan | null, requestedBatchSize: number) {
  if (!family) return [];
  const allowed = new Set(family.candidateIds.slice(0, Math.min(requestedBatchSize, family.maxBatchSize)));
  return candidates
    .filter((candidate) => allowed.has(candidate.id))
    .map(({ score: _score, analysis: _analysis, ...candidate }) => candidate);
}

function familySummary(family: ScenarioFamilyPlan) {
  return {
    fingerprint: family.fingerprint,
    placementType: family.placementType,
    mode: family.mode,
    eligibleCount: family.eligibleCount,
    maxBatchSize: family.maxBatchSize,
    maxConcurrency: family.maxConcurrency,
    verifiedDomains: family.verifiedDomains,
    ...(family.patternId ? { patternId: family.patternId } : {})
  };
}

function readRecord(input: unknown): Record<string, unknown> | null {
  return input && typeof input === "object" && !Array.isArray(input) ? (input as Record<string, unknown>) : null;
}

function stringArray(input: unknown): string[] {
  return Array.isArray(input) ? input.filter((value): value is string => typeof value === "string") : [];
}

function jsonValue(input: unknown) {
  return JSON.parse(JSON.stringify(input)) as Prisma.InputJsonValue;
}

export async function mapWithConcurrency<T, R>(items: T[], concurrency: number, task: (item: T) => Promise<R>) {
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  let failed = false;
  let firstError: unknown;
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (nextIndex < items.length && !failed) {
      const index = nextIndex;
      nextIndex += 1;
      try {
        results[index] = await task(items[index]);
      } catch (error) {
        if (!failed) {
          failed = true;
          firstError = error;
        }
      }
    }
  }));
  if (failed) throw firstError;
  return results;
}
