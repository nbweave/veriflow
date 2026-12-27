import { BadRequestException, Injectable, NotFoundException, Optional } from "@nestjs/common";
import { ExecutorType, JobPurpose, JobStatus, Prisma, SiteStatus } from "@prisma/client";
import { parse } from "csv-parse/sync";
import {
  findSecretLikeColumns,
  normalizeDomain,
  parseBoolean,
  selectCaptchaProviderRoute,
  SITE_IMPORT_TEMPLATE_COLUMNS,
  validateSiteImportRows,
  type CaptchaChallengeKind,
  type SiteImportRow
} from "@veriflow/shared";
import { PrismaService } from "../prisma/prisma.service";
import { PlacementReadService } from "../placements/placement-read.service";
import { buildWriterStamp } from "../common/m1-writer-ownership";
import { enforceImportRowLimit, requireTextUpload } from "../common/upload-policy";
import { QueueService } from "../common/queue.service";
import { siteSuccessRate } from "./site-metrics";
import { createScenarioSmokeJob, ScenarioSmokeJobError } from "./scenario-smoke-job";
import { getScenarioSmokeBatchSkipReason, getScenarioSmokeStartBlockReason } from "./scenario-smoke-batch";
import { getScenarioPromotionBatchSkipReason } from "./scenario-promotion-batch";
import { promotePassedSmokeScenario } from "./scenario-promotion";
import { isSafeScenarioSchema, validateScenarioSchema } from "./site-scenario-schema";
import { parseSmokeScenarioId } from "../worker/scenario-selection";
import { analyzeSiteIntakeCandidate, type SiteIntakeAnalysis } from "./site-intake-analysis";
import { deriveSiteCandidateRoute } from "./site-candidate-scan";
import { isInternalHarnessSite } from "./internal-sites";
import type { PlacedSiteSummary } from "./placed-site-summary";
import {
  hasExplicitSiteMutationPermission,
  SITE_MUTATION_PERMISSION_ERROR,
  siteMutationPermissionFailure
} from "./site-mutation-permission";
import { withSiteCandidateAdmissionMetadata } from "./site-candidate-admission-metadata";
import { activeSitePermissionWhere } from "./cms-permission-gate";
import {
  automationEnableReason,
  directPermissionSourceMutationReason,
  permissionSourceImportColumnReason
} from "./site-permission-mutation-boundary";
import { createBrowserSiteIntakeAnalyzer } from "./browser-site-intake-analysis";
import { classifyLearningPreflight } from "./learning-candidate-preflight";
import { readLearningPreflightRuntimeConfig } from "./learning-preflight-runtime";
import { captchaConfigFromEnv, checkCaptchaProviders, type CaptchaProviderHealthSummary, type CaptchaProviderId } from "../config/captcha-provider-health";
import { upgradeScenarioSchemaForCaptcha } from "./site-candidate-auto-learner";
import { getSiteCandidateRegistrationGate } from "./site-candidate-test-gate";
import { registrationProbeRequiresCaptcha } from "./registration-probe-admission";
import { resolveCaptchaRequirements } from "./captcha-control-plane";
import { buildCurrentRegistrationProbeSchema } from "./site-learning.service";
import { buildAuthenticatedMappingProbeSchema } from "./authenticated-mapping-probe";
import { resolveAuthenticatedPlacementCanary } from "./authenticated-placement-canary";
import {
  discoverPlacementSurfaceCandidates,
  evaluatePersistedPlacementFallbackReadiness,
  isRunnableSurfaceCandidate,
  operatorSelectedRunnablePlacementSurfaceCandidate
} from "./placement-surface-discovery";
import {
  withAuthenticatedPlacementCanaryMode,
  withAuthenticatedPlacementSiteClaim
} from "./authenticated-placement-status";
import {
  isSortableBoardActivationResendHiddenMarkerRetry,
  isNodebbPreSubmitMarkerRetry,
  REGISTRATION_PROBE_TARGET_URL
} from "./registration-probe";
import { exactForumPublicProfileGate } from "./forum-public-profile-preflight";
import { exactNodebbRegistrationFamilyContract, hasDeclaredNodebbEngineMarker } from "./nodebb-family-contract";
import {
  buildSitePreparationMetadata,
  buildSitePreparationView,
  classifySurfaceValueSavedButNotPubliclyRendered,
  mergeSitePreparationBrowserAnalysis,
  normalizePlacementTypeHint,
  readSitePreparationPlacement,
  readSitePreparationRegistration,
  shouldRunSitePreparationBrowserFallback,
  sitePreparationPromotionEvidenceFailure,
  withSitePreparationMetadata,
  withSitePreparationPlacementMetadata,
  withSitePreparationRegistrationMetadata,
  withSitePreparationSchemaMetadata,
  type PlacementTypeHint,
  type SitePreparationMetadata,
  type SitePreparationOperatorInput,
  type SitePreparationPlacementStatus,
  type SitePreparationPlacementState,
  type SitePreparationRegistrationState
} from "./site-preparation";
import {
  buildRegistrationRecipeSnapshot,
  recoverGenericRegistrationRecipeForRetry,
  type RegistrationRecipeRecoveryJob,
  type RegistrationRecipeRecoveryResult
} from "./registration-recipe-recovery";
import {
  lockSiteRegistrationAttemptTx,
  siteRegistrationAttemptGateFailureTx
} from "./registration-attempt-ledger";
import {
  NON_PUBLIC_PLACEMENT_LINK_CLASS,
  allowsPersistedFallbackPlacement,
  derivePlacementOutcome,
  isPersistedPlacementStatus,
  nonPublicPlacementReason,
  placementQualityFromOutcome,
  placementUsesPersistedProfileEvidence,
  readPlacementSuccessPolicy
} from "./placement-success-policy";

const SITES_WRITER = buildWriterStamp("sites-service");

export interface UpdateSiteDto {
  status?: SiteStatus;
  notes?: string;
  supportsAnchor?: boolean;
  supportsDescription?: boolean;
  requiresEmail?: boolean;
  requiresCaptcha?: boolean;
  requiresProxy?: boolean;
  automationAllowed?: boolean;
  executorType?: ExecutorType;
  priority?: number;
  errorStreak?: number;
  disabledUntil?: string | null;
}

export interface BulkUpdateSitesDto extends UpdateSiteDto {
  ids: string[];
}

export interface UpsertScenarioDto {
  version?: number;
  status?: SiteStatus;
  schema: unknown;
  notes?: string;
}

export interface CreateScenarioSmokeDto {
  targetUrl: string;
  anchor?: string;
  description?: string;
  timeoutSeconds?: number;
}

export interface CreateScenarioSmokeBatchDto {
  targetUrl: string;
  anchor?: string;
  description?: string;
  limit?: number;
  includePassed?: boolean;
  includeRunning?: boolean;
}

export interface PromotePassedSmokeBatchDto {
  limit?: number;
}

export interface CreateSiteCandidateBatchDto {
  urls?: string[];
  text?: string;
  targetUrl: string;
  anchor?: string;
  description?: string;
  requestedTests?: number;
  source?: string;
  placementTypeHint?: PlacementTypeHint;
  exampleUrl?: string;
  instruction?: string;
}

export interface PrepareSiteDto extends SitePreparationOperatorInput {
  url: string;
  targetUrl: string;
  anchor?: string;
  siteId?: string;
  candidateId?: string;
}

export interface ConfirmSitePreparationRegistrationDto {
  registrationWriteConfirmed?: boolean;
  termsAccepted?: boolean;
  termsReference?: string;
  captchaSolveConfirmed?: boolean;
  captchaProvider?: CaptchaProviderSelection;
  idempotencyKey?: string;
}

type CaptchaProviderSelection = CaptchaProviderId | "auto";

export interface DiscoverSitePreparationPlacementDto {
  placementType?: PlacementTypeHint;
  idempotencyKey?: string;
}

export interface ConfirmSitePreparationPlacementDto {
  placementType?: PlacementTypeHint;
  placementWriteConfirmed?: boolean;
  termsAccepted?: boolean;
  idempotencyKey?: string;
}

export interface SelectSitePreparationPlacementSurfaceDto {
  surfaceCandidateId?: string;
}

export interface ReconcileSitePreparationPersistedPlacementDto {
  placementPersistenceConfirmed?: boolean;
  operatorOverride?: boolean;
}

export interface SiteScenarioListItem {
  id: string;
  siteId: string;
  version: number;
  status: SiteStatus;
  schema: unknown;
  notes?: string | null;
  createdAt: Date;
  updatedAt: Date;
}

@Injectable()
export class SitesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly queue: QueueService,
    @Optional() private readonly placementReads?: PlacementReadService,
  ) {}

  async list(status?: string) {
    const [sites, placedSummary] = await Promise.all([this.prisma.site.findMany({
      where: status ? { status: status as SiteStatus } : undefined,
      orderBy: [{ status: "asc" }, { priority: "desc" }, { domain: "asc" }],
      include: siteListInclude()
    }), this.placedSiteSummary()]);

    const placedSiteIds = new Set(placedSummary.placedSiteIds);
    return sites.map((site) => siteListDto(site, placedSiteIds, placedSummary));
  }

  async get(id: string) {
    const [site, placedSummary] = await Promise.all([
      this.prisma.site.findUnique({
        where: { id },
        include: siteListInclude()
      }),
      this.placedSiteSummary()
    ]);
    if (!site) throw new NotFoundException("Site not found");

    return siteListDto(site, new Set(placedSummary.placedSiteIds), placedSummary);
  }

  private placedSiteSummary() {
    if (!this.placementReads) throw new Error("PLACEMENT_READ_MODEL_UNAVAILABLE");
    return this.placementReads.placedSiteSummary();
  }

  templateCsv() {
    return `${SITE_IMPORT_TEMPLATE_COLUMNS.join(",")}\nhttps://example.com,example.com,candidate,true,true,true,false,false,false,playwright,Needs permission review before automation\n`;
  }

  async importCsv(file?: Express.Multer.File) {
    file = requireTextUpload(file, "CSV file");

    const records = parse(file.buffer.toString("utf8"), {
      columns: true,
      skip_empty_lines: true,
      bom: true,
      trim: true
    }) as Record<string, string>[];
    enforceImportRowLimit(records.length, "Site import");

    const columns = records.length ? Object.keys(records[0]) : [];
    const permissionColumnError = permissionSourceImportColumnReason(columns);
    if (permissionColumnError) throw new BadRequestException(permissionColumnError);
    const secretColumns = findSecretLikeColumns(columns);
    if (secretColumns.length) {
      throw new BadRequestException(`Import contains secret-like columns: ${secretColumns.join(", ")}`);
    }

    const rows: SiteImportRow[] = records.map((record) => ({
      url: record.url,
      domain: record.domain || normalizeDomain(record.url),
      status: (record.status || "candidate") as SiteStatus,
      supportsAnchor: parseBoolean(record.supportsAnchor),
      supportsDescription: parseBoolean(record.supportsDescription),
      requiresEmail: parseBoolean(record.requiresEmail),
      requiresCaptcha: parseBoolean(record.requiresCaptcha),
      requiresProxy: parseBoolean(record.requiresProxy),
      automationAllowed: parseBoolean(record.automationAllowed),
      executorType: (record.executorType || "playwright") as ExecutorType,
      notes: record.notes
    }));

    if (rows.some((row) => row.status === "placement_only")) {
      throw new BadRequestException("placement_only can only be assigned from verified public-link evidence");
    }

    const issues = validateSiteImportRows(rows);
    if (issues.length) throw new BadRequestException({ message: "Import validation failed", issues });

    const imported = [];
    for (const row of rows) {
      const domain = normalizeDomain(row.domain || row.url);
      const existing = await this.prisma.site.findUnique({
        where: { domain },
        include: {
          scenarios: {
            where: { status: "active", lastSmokeStatus: "succeeded" },
            select: { id: true },
            take: 1
          }
        }
      });
      const importStatus = resolveImportedSiteStatus({
        requestedStatus: row.status,
        executorType: row.executorType,
        hasPassedSmokeScenario: Boolean(existing?.scenarios.length),
        hasStrictPublicLinkEvidence: existing?.publicLinkClass === "strict_dofollow"
      });
      const notes = importStatus.wasDowngraded
        ? appendSiteNote(row.notes ?? null, "Quality gate: imported active site kept in manual_review until strict public-link evidence and required scenario checks pass.")
        : row.notes;
      const site = await this.prisma.site.upsert({
        where: { domain },
        update: {
          url: row.url,
          status: importStatus.status,
          supportsAnchor: row.supportsAnchor ?? false,
          supportsDescription: row.supportsDescription ?? false,
          requiresEmail: row.requiresEmail ?? false,
          requiresCaptcha: row.requiresCaptcha ?? false,
          requiresProxy: row.requiresProxy ?? false,
          automationAllowed: row.automationAllowed ?? false,
          executorType: row.executorType ?? "playwright",
          notes
        },
        create: {
          url: row.url,
          domain,
          status: importStatus.status,
          supportsAnchor: row.supportsAnchor ?? false,
          supportsDescription: row.supportsDescription ?? false,
          requiresEmail: row.requiresEmail ?? false,
          requiresCaptcha: row.requiresCaptcha ?? false,
          requiresProxy: row.requiresProxy ?? false,
          automationAllowed: row.automationAllowed ?? false,
          executorType: row.executorType ?? "playwright",
          notes
        }
      });
      imported.push(site);
    }

    return { imported: imported.length, sites: imported };
  }

  async update(id: string, input: UpdateSiteDto) {
    const permissionMutationError = directPermissionSourceMutationReason(input);
    if (permissionMutationError) throw new BadRequestException(permissionMutationError);
    const existing = await this.prisma.site.findUnique({
      where: { id },
      include: {
        permissionEvidence: {
          where: activeSitePermissionWhere(),
          take: 1,
          select: { id: true }
        }
      }
    });
    if (!existing) throw new NotFoundException("Site not found");
    assertOperatorSiteMutationTarget(existing, input.status);
    const automationError = automationEnableReason(existing, input.automationAllowed === true || input.status === "active");
    if (automationError) throw new BadRequestException(automationError);
    assertOperatorSiteStatusTransition(existing.status, input.status);
    if (input.status === "active") {
      assertUsableSiteActivation(existing.publicLinkClass);
      if (existing.status !== "active") await this.assertSiteHasPassedSmoke(id);
    }

    const site = await this.prisma.site.update({
      where: { id },
      data: {
        status: input.status,
        notes: input.notes,
        supportsAnchor: input.supportsAnchor,
        supportsDescription: input.supportsDescription,
        requiresEmail: input.requiresEmail,
        requiresCaptcha: input.requiresCaptcha,
        requiresProxy: input.requiresProxy,
        automationAllowed: input.automationAllowed,
        executorType: input.executorType,
        priority: input.priority,
        errorStreak: input.errorStreak,
        disabledUntil: parseOptionalDate(input.disabledUntil)
      }
    });

    if (input.status && input.status !== existing.status) {
      await this.prisma.siteStatusHistory.create({
        data: {
          siteId: id,
          from: existing.status,
          to: input.status,
          reason: input.notes
        }
      });
    }

    return site;
  }

  async bulkUpdate(input: BulkUpdateSitesDto) {
    const permissionMutationError = directPermissionSourceMutationReason(input);
    if (permissionMutationError) throw new BadRequestException(permissionMutationError);
    const ids = Array.from(new Set(input.ids.filter(Boolean)));
    if (!ids.length) throw new BadRequestException("ids must contain at least one site id");

    const existing = await this.prisma.site.findMany({
      where: { id: { in: ids } },
      select: {
        id: true,
        status: true,
        domain: true,
        url: true,
        notes: true,
        publicLinkClass: true,
        permissionSource: true,
        permissionEvidence: {
          where: activeSitePermissionWhere(),
          take: 1,
          select: { id: true }
        }
      }
    });
    if (existing.length !== ids.length) throw new NotFoundException("One or more sites were not found");
    for (const site of existing) {
      assertOperatorSiteMutationTarget(site, input.status);
      assertOperatorSiteStatusTransition(site.status, input.status);
      const automationError = automationEnableReason(site, input.automationAllowed === true || input.status === "active");
      if (automationError) throw new BadRequestException(automationError);
    }
    if (input.status === "active") {
      for (const site of existing) {
        assertUsableSiteActivation(site.publicLinkClass);
        if (site.status !== "active") await this.assertSiteHasPassedSmoke(site.id);
      }
    }

    const updated = await this.prisma.$transaction(async (tx) => {
      const result = [];

      for (const site of existing) {
        const next = await tx.site.update({
          where: { id: site.id },
          data: {
            status: input.status,
            notes: input.notes,
            supportsAnchor: input.supportsAnchor,
            supportsDescription: input.supportsDescription,
            requiresEmail: input.requiresEmail,
            requiresCaptcha: input.requiresCaptcha,
            requiresProxy: input.requiresProxy,
            automationAllowed: input.automationAllowed,
            executorType: input.executorType,
            priority: input.priority,
            errorStreak: input.errorStreak,
            disabledUntil: parseOptionalDate(input.disabledUntil)
          }
        });

        if (input.status && input.status !== site.status) {
          await tx.siteStatusHistory.create({
            data: {
              siteId: site.id,
              from: site.status,
              to: input.status,
              reason: input.notes
            }
          });
        }

        result.push(next);
      }

      return result;
    });

    return { updated: updated.length, sites: updated };
  }

  async getScenarios(siteId: string) {
    const site = await this.prisma.site.findUnique({
      where: { id: siteId },
      select: {
        id: true,
        domain: true,
        url: true,
        status: true,
        executorType: true,
        automationAllowed: true,
        publicLinkClass: true
      }
    });
    if (!site) throw new NotFoundException("Site not found");

    const scenarios = await this.prisma.siteScenario.findMany({
      where: { siteId },
      orderBy: [{ version: "desc" }, { updatedAt: "desc" }]
    });

    return { site, scenarios };
  }

  async upsertScenario(siteId: string, input: UpsertScenarioDto) {
    const site = await this.prisma.site.findUnique({ where: { id: siteId } });
    if (!site) throw new NotFoundException("Site not found");
    const schemaIssues = validateScenarioSchema(input.schema);
    if (schemaIssues.length) {
      throw new BadRequestException(
        {
          message:
            "Unsupported scenario schema. Expected kind=playwright_steps or demo.",
          issues: schemaIssues
        }
      );
    }

    const version = input.version ?? 1;
    const existing = await this.prisma.siteScenario.findUnique({
      where: {
        siteId_version: {
          siteId,
          version
        }
      }
    });
    const schemaChanged = Boolean(existing) && JSON.stringify(existing?.schema) !== JSON.stringify(input.schema);
    const requiresSmokeGate = input.status === "active" && (existing?.status !== "active" || schemaChanged);
    if (requiresSmokeGate && (!existing || schemaChanged || existing.lastSmokeStatus !== "succeeded")) {
      throw new BadRequestException("Scenario must pass smoke test before it can be activated");
    }

    return this.prisma.siteScenario.upsert({
      where: {
        siteId_version: {
          siteId,
          version
        }
      },
      update: {
        status: input.status ?? "candidate",
        schema: input.schema as Prisma.InputJsonValue,
        notes: input.notes,
        lastSmokeStatus: schemaChanged ? null : undefined,
        lastSmokeJobId: schemaChanged ? null : undefined,
        lastSmokeAt: schemaChanged ? null : undefined,
        lastSmokeMessage: schemaChanged ? "Smoke reset because scenario schema changed" : undefined
      },
      create: {
        siteId,
        version,
        status: input.status ?? "candidate",
        schema: input.schema as Prisma.InputJsonValue,
        notes: input.notes
      }
    });
  }

  async createScenarioSmoke(siteId: string, scenarioId: string, input: CreateScenarioSmokeDto) {
    if (!isValidHttpUrl(input.targetUrl)) throw new BadRequestException("targetUrl must include http:// or https://");
    const timeoutSeconds = input.timeoutSeconds ?? 180;
    if (!Number.isInteger(timeoutSeconds) || timeoutSeconds < 30 || timeoutSeconds > 900) {
      throw new BadRequestException("timeoutSeconds must be an integer from 30 to 900");
    }
    await this.queue.assertCanAcceptPlacementJobs(1);

    const scenario = await this.prisma.siteScenario.findUnique({
      where: { id: scenarioId },
      include: { site: true }
    });
    if (!scenario || scenario.siteId !== siteId) throw new NotFoundException("Scenario not found");
    const schemaIssues = validateScenarioSchema(scenario.schema);
    if (schemaIssues.length) throw new BadRequestException({ message: "Scenario schema is unsupported", issues: schemaIssues });
    const scenarioSchema = readRecord(scenario.schema);
    if (scenarioSchema?.probeOnly === true || scenarioSchema?.mappingOnly === true) {
      throw new BadRequestException(
        "Internal probe-only and mapping-only scenarios must be queued through their controlled preparation endpoints"
      );
    }
    if (!scenario.site.automationAllowed) throw new BadRequestException("Site automation must be allowed before smoke test");
    if (scenario.site.executorType !== "playwright") {
      throw new BadRequestException("Only playwright scenarios can be smoke-tested");
    }

    const latest = await this.prisma.siteScenario.findFirst({
      where: { siteId },
      orderBy: [{ version: "desc" }, { updatedAt: "desc" }]
    });
    if (latest?.id !== scenario.id) {
      throw new BadRequestException("Only the latest scenario version can be smoke-tested");
    }
    const smokeBlockReason = getScenarioSmokeStartBlockReason(scenario);
    if (smokeBlockReason) {
      throw new BadRequestException(`Scenario smoke is already in progress: ${smokeBlockReason}`);
    }

    let created;
    try {
      created = await this.prisma.$transaction((tx) =>
        createScenarioSmokeJob(tx, scenario, {
          targetUrl: input.targetUrl,
          anchor: input.anchor,
          description: input.description,
          timeoutSeconds
        })
      );
    } catch (error) {
      if (error instanceof ScenarioSmokeJobError) throw new BadRequestException(error.message);
      throw error;
    }

    await this.queue.addPlacementJob(created.job.id, { priority: Math.max(1, 100 - created.job.priority) });
    return created;
  }

  async createScenarioSmokeBatch(input: CreateScenarioSmokeBatchDto) {
    if (!isValidHttpUrl(input.targetUrl)) throw new BadRequestException("targetUrl must include http:// or https://");
    const limit = input.limit ?? 20;
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
      throw new BadRequestException("limit must be an integer from 1 to 100");
    }
    await this.queue.assertCanAcceptPlacementJobs(limit);

    const sites = await this.prisma.site.findMany({
      where: {
        automationAllowed: true,
        executorType: "playwright",
        status: { in: ["candidate", "active", "manual_review"] }
      },
      orderBy: [{ priority: "desc" }, { domain: "asc" }],
      include: {
        scenarios: {
          orderBy: [{ version: "desc" }, { updatedAt: "desc" }]
        }
      }
    });

    const queued = [];
    const failed = [];
    const skipped: Array<{ siteId: string; domain: string; reason: string }> = [];
    let selected = 0;

    for (const site of sites) {
      if (selected >= limit) break;
      const scenario = site.scenarios[0];
      const skipReason = getScenarioSmokeBatchSkipReason(scenario, input);
      if (skipReason) {
        skipped.push({ siteId: site.id, domain: site.domain, reason: skipReason });
        continue;
      }
      if (!scenario) continue;

      selected += 1;
      try {
        const created = await this.prisma.$transaction((tx) =>
          createScenarioSmokeJob(
            tx,
            {
              ...scenario,
              site
            },
            {
              targetUrl: input.targetUrl,
              anchor: input.anchor,
              description: input.description,
              timeoutSeconds: 180
            }
          )
        );
        await this.queue.addPlacementJob(created.job.id, { priority: Math.max(1, 100 - created.job.priority) });
        queued.push({
          siteId: site.id,
          domain: site.domain,
          scenarioId: scenario.id,
          jobId: created.job.id
        });
      } catch (error) {
        failed.push({
          siteId: site.id,
          domain: site.domain,
          scenarioId: scenario.id,
          reason: error instanceof Error ? error.message : "unknown_error"
        });
      }
    }

    return {
      selected,
      queued,
      failed,
      skippedCount: skipped.length,
      skipped
    };
  }

  async promoteScenario(siteId: string, scenarioId: string) {
    const scenario = await this.prisma.siteScenario.findUnique({
      where: { id: scenarioId },
      include: { site: true }
    });
    if (!scenario || scenario.siteId !== siteId) throw new NotFoundException("Scenario not found");
    if (scenario.lastSmokeStatus !== "succeeded") {
      throw new BadRequestException("Scenario must pass smoke test before promotion");
    }

    const latest = await this.prisma.siteScenario.findFirst({
      where: { siteId },
      orderBy: [{ version: "desc" }, { updatedAt: "desc" }]
    });
    if (latest?.id !== scenario.id) {
      throw new BadRequestException("Only the latest scenario version can be promoted");
    }

    return this.prisma.$transaction((tx) => promotePassedSmokeScenario(tx, scenario));
  }

  async promotePassedSmokeBatch(input: PromotePassedSmokeBatchDto = {}) {
    const limit = input.limit ?? 100;
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
      throw new BadRequestException("limit must be an integer from 1 to 200");
    }

    const sites = await this.prisma.site.findMany({
      where: {
        automationAllowed: true,
        executorType: "playwright",
        status: { in: ["candidate", "active", "manual_review"] }
      },
      orderBy: [{ priority: "desc" }, { domain: "asc" }],
      include: {
        scenarios: {
          orderBy: [{ version: "desc" }, { updatedAt: "desc" }]
        }
      }
    });

    const promoted = [];
    const failed = [];
    const skipped: Array<{ siteId: string; domain: string; reason: string }> = [];
    let selected = 0;

    for (const site of sites) {
      if (selected >= limit) break;
      const scenario = site.scenarios[0];
      const skipReason = getScenarioPromotionBatchSkipReason(site);
      if (skipReason) {
        skipped.push({ siteId: site.id, domain: site.domain, reason: skipReason });
        continue;
      }
      if (!scenario) continue;

      selected += 1;
      try {
        const result = await this.promoteScenario(site.id, scenario.id);
        promoted.push({
          siteId: site.id,
          domain: site.domain,
          scenarioId: scenario.id,
          scenarioVersion: scenario.version,
          siteStatus: result.site.status,
          scenarioStatus: result.scenario.status
        });
      } catch (error) {
        failed.push({
          siteId: site.id,
          domain: site.domain,
          scenarioId: scenario.id,
          reason: error instanceof Error ? error.message : "unknown_error"
        });
      }
    }

    return {
      selected,
      promoted,
      failed,
      skippedCount: skipped.length,
      skipped
    };
  }

  listSiteCandidateBatches() {
    return this.prisma.siteIntakeBatch.findMany({
      orderBy: { createdAt: "desc" },
      take: 25,
      include: {
        candidates: {
          orderBy: [{ status: "asc" }, { domain: "asc" }],
          include: {
            site: { select: { id: true, status: true, automationAllowed: true } },
            scenario: { select: { id: true, version: true, status: true, lastSmokeStatus: true, lastSmokeMessage: true, lastSmokeAt: true } }
          }
        }
      }
    });
  }

  async createSiteCandidateBatch(input: CreateSiteCandidateBatchDto) {
    if (!isValidHttpUrl(input.targetUrl)) throw new BadRequestException("targetUrl must include http:// or https://");
    const requestedTests = parseRequestedTests(input.requestedTests);
    const parsed = parseCandidateUrlList(input);
    if (!parsed.length) throw new BadRequestException("At least one candidate URL is required");
    const preparationMetadata = hasSitePreparationInput(input)
      ? buildSitePreparationMetadata(input)
      : null;

    const batch = await this.prisma.siteIntakeBatch.create({
      data: {
        source: input.source || "manual",
        targetUrl: input.targetUrl,
        anchor: input.anchor,
        description: input.description,
        requestedTests
      }
    });

    const candidates = [];
    for (const [index, item] of parsed.entries()) {
      if (!item.url) {
        candidates.push(
          await this.prisma.siteIntakeCandidate.create({
            data: {
              batchId: batch.id,
              url: item.raw,
              domain: `invalid-${index + 1}`,
              status: "invalid",
              testStatus: "failed",
              requestedTests,
              reason: item.reason
            }
          })
        );
        continue;
      }

      const candidateUrl = item.url;
      const domain = normalizeDomain(candidateUrl);
      const { analysis, draftSchema } = await analyzeSiteIntakeCandidate(candidateUrl, {
        followAgreementForms: false
      });
      const preparedAnalysis = preparationMetadata
        ? withSitePreparationMetadata(analysis, preparationMetadata)
        : analysis;
      const preparedDraftSchema = preparationMetadata
        ? withSitePreparationSchemaMetadata(draftSchema, preparationMetadata)
        : draftSchema;
      const admissionAnalysis = withSiteCandidateAdmissionMetadata(preparedAnalysis, {
        siteUrl: candidateUrl,
        scenarioSchema: preparedDraftSchema
      });
      const candidateRequiresEmail = candidateAnalysisRequiresEmail(admissionAnalysis as unknown as SiteIntakeAnalysis);
      const routing = deriveSiteCandidateRoute(admissionAnalysis);
      const saved = await this.prisma.$transaction(async (tx) => {
        const existing = await tx.site.findUnique({
          where: { domain },
          include: {
            scenarios: {
              orderBy: [{ version: "desc" }, { updatedAt: "desc" }],
              take: 1
            }
          }
        });
        const latestScenario = existing?.scenarios[0];

        if (existing?.status === "active" && latestScenario?.status === "active") {
          const scenario = preparationMetadata
            ? await tx.siteScenario.create({
                data: {
                  siteId: existing.id,
                  version: latestScenario.version + 1,
                  status: "candidate",
                  schema: preparedDraftSchema as unknown as Prisma.InputJsonValue,
                  notes: buildCandidateRouteReason(routing, "Site preparation draft for an already active Site. Active scenario remains unchanged until a future promotion.")
                }
              })
            : latestScenario;
          return tx.siteIntakeCandidate.create({
            data: {
              batchId: batch.id,
              siteId: existing.id,
              scenarioId: scenario.id,
              url: candidateUrl,
              domain,
              status: "duplicate",
              testStatus: "passed",
              analysis: admissionAnalysis as unknown as Prisma.InputJsonValue,
              draftSchema: scenario.schema as Prisma.InputJsonValue,
              requestedTests,
              reason: buildCandidateRouteReason(routing, "Site already exists as active; operator can keep the current active scenario.")
            }
          });
        }

        const site = existing
          ? await tx.site.update({
              where: { id: existing.id },
              data: {
                url: candidateUrl,
                status: existing.status === "candidate" ? "candidate" : "manual_review",
                supportsAnchor: true,
                supportsDescription: true,
                requiresEmail: candidateRequiresEmail,
                automationAllowed: hasExplicitSiteMutationPermission(existing),
                executorType: "playwright",
                notes: appendSiteNote(existing.notes, buildSiteRouteNote(routing, "MVP4 candidate intake created a draft schema for testing."))
              }
            })
          : await tx.site.create({
              data: {
                url: candidateUrl,
                domain,
                status: "manual_review",
                supportsAnchor: true,
                supportsDescription: true,
                requiresEmail: candidateRequiresEmail,
                automationAllowed: false,
                executorType: "playwright",
                notes: buildSiteRouteNote(routing, "MVP4 candidate intake created a draft schema for testing.")
              }
            });

        const scenario = await tx.siteScenario.create({
          data: {
            siteId: site.id,
            version: latestScenario ? latestScenario.version + 1 : 1,
            status: "candidate",
            schema: preparedDraftSchema as unknown as Prisma.InputJsonValue,
            notes: buildCandidateRouteReason(routing, "MVP4 auto-analysis draft. Route must be reviewed before queueing tests.")
          }
        });

        return tx.siteIntakeCandidate.create({
          data: {
            batchId: batch.id,
            siteId: site.id,
            scenarioId: scenario.id,
            url: candidateUrl,
            domain,
            status: "added",
            testStatus: "not_started",
            analysis: admissionAnalysis as unknown as Prisma.InputJsonValue,
            draftSchema: preparedDraftSchema as unknown as Prisma.InputJsonValue,
            requestedTests,
            reason: buildCandidateRouteReason(routing, "Draft schema created; run candidate tests before operator promotion.")
          }
        });
      });
      candidates.push(saved);
    }

    return { batch, candidates, summary: summarizeCandidates(candidates) };
  }

  async prepareSite(input: PrepareSiteDto) {
    if (!isValidHttpUrl(input.url)) throw new BadRequestException("url must include http:// or https://");
    if (!isValidHttpUrl(input.targetUrl)) throw new BadRequestException("targetUrl must include http:// or https://");
    const metadata = buildSitePreparationMetadata(input);
    if (input.siteId || input.candidateId) {
      return this.prepareExistingSiteCandidate(input, metadata);
    }
    const intake = await this.createSiteCandidateBatch({
      urls: [input.url],
      targetUrl: input.targetUrl,
      anchor: input.anchor,
      description: input.instruction,
      requestedTests: 10,
      source: "operator_site_preparation",
      placementTypeHint: metadata.placementTypeHint,
      exampleUrl: metadata.exampleUrl,
      instruction: metadata.instruction
    });
    const candidate = intake.candidates[0];
    if (!candidate) throw new BadRequestException("No site candidate was created");

    const fallback = shouldRunSitePreparationBrowserFallback(candidate.analysis, candidate.url);
    if (candidate.siteId && fallback.shouldRun) {
      await this.runSitePreparationBrowserFallback(candidate.id, metadata, fallback.reasons);
    } else if (candidate.siteId) {
      await this.recordSitePreparationBrowserFallbackStatus(candidate.id, {
        ...metadata,
        browserFallback: {
          status: "not_required",
          reason: fallback.reasons.join(", ") || "Static analysis is reliable",
          checkedAt: new Date().toISOString()
        }
      });
    }

    return this.getSitePreparationView(candidate.id);
  }

  private async prepareExistingSiteCandidate(input: PrepareSiteDto, metadata: SitePreparationMetadata) {
    const candidate = input.candidateId
      ? await this.prisma.siteIntakeCandidate.findUnique({
          where: { id: input.candidateId },
          include: {
            batch: { select: { targetUrl: true, anchor: true, description: true } },
            site: { select: { id: true, domain: true, url: true, status: true, automationAllowed: true, requiresCaptcha: true, permissionSource: true, notes: true, publicLinkClass: true, publicLinkReason: true, publicLinkVerifiedAt: true, publicLinkSourceJobId: true, updatedAt: true } },
            scenario: { select: { id: true, version: true, status: true, schema: true, lastSmokeStatus: true, lastSmokeJobId: true, lastSmokeAt: true, lastSmokeMessage: true } }
          }
        })
      : await this.findSitePreparationCandidateForSite(input.siteId!);
    if (!candidate) throw new NotFoundException("Site preparation candidate not found");
    if (!candidate.site) throw new BadRequestException("Site preparation candidate is not linked to a Site");
    const batchCandidateCount = await this.prisma.siteIntakeCandidate.count({
      where: { batchId: candidate.batchId }
    });
    if (batchCandidateCount !== 1) {
      throw new BadRequestException(
        "Existing-candidate preparation is allowed only for a single-candidate batch; call POST /sites/prepare without siteId or candidateId to create an isolated preparation batch"
      );
    }
    if (input.siteId && candidate.site.id !== input.siteId) throw new BadRequestException("Site preparation candidate does not belong to the requested Site");
    const domain = normalizeDomain(input.url);
    if (domain !== candidate.site.domain && domain !== candidate.domain) {
      throw new BadRequestException("Prepared URL must belong to the existing Site domain");
    }

    const { analysis, draftSchema } = await analyzeSiteIntakeCandidate(input.url, {
      followAgreementForms: false
    });
    const preparedAnalysis = withSitePreparationMetadata(analysis, metadata);
    const preparedDraftSchema = withSitePreparationSchemaMetadata(draftSchema, metadata);
    const admissionAnalysis = withSiteCandidateAdmissionMetadata(preparedAnalysis, {
      siteUrl: input.url,
      scenarioSchema: preparedDraftSchema,
      siteRequiresCaptcha: candidate.site.requiresCaptcha
    });
    const candidateRequiresEmail = candidateAnalysisRequiresEmail(admissionAnalysis as unknown as SiteIntakeAnalysis);
    const routing = deriveSiteCandidateRoute(admissionAnalysis);

    await this.prisma.$transaction(async (tx) => {
      await lockSitePreparationRegistrationTx(tx, candidate.site!.id);
      const currentCandidate = await tx.siteIntakeCandidate.findUnique({
        where: { id: candidate.id },
        select: { analysis: true }
      });
      if (!currentCandidate) throw new NotFoundException("Site preparation candidate not found");
      const currentRegistration = readSitePreparationRegistration(currentCandidate.analysis);
      const activeRegistrationJob = await findActiveRegistrationJobTx(tx, candidate.id, currentRegistration?.jobId);
      if (activeRegistrationJob) {
        throw new BadRequestException("Existing candidate preparation is blocked while its registration job is queued or running");
      }
      const scenario = candidate.scenario && candidate.scenario.status !== "active"
        ? await tx.siteScenario.update({
            where: { id: candidate.scenario.id },
            data: {
              schema: jsonValue(preparedDraftSchema),
              notes: buildCandidateRouteReason(routing, "Site preparation metadata ensured for existing candidate. Route must be reviewed before registration.")
            }
          })
        : await tx.siteScenario.create({
            data: {
              siteId: candidate.site!.id,
              version: ((await tx.siteScenario.findFirst({
                where: { siteId: candidate.site!.id },
                orderBy: { version: "desc" },
                select: { version: true }
              }))?.version ?? 0) + 1,
              status: "candidate",
              schema: jsonValue(preparedDraftSchema),
              notes: buildCandidateRouteReason(routing, "Site preparation metadata ensured for existing candidate. Route must be reviewed before registration.")
            }
          });
      const site = await tx.site.update({
        where: { id: candidate.site!.id },
        data: {
          url: input.url,
          status: candidate.site!.status === "candidate" || candidate.site!.status === "active" ? candidate.site!.status : "manual_review",
          supportsAnchor: true,
          supportsDescription: true,
          requiresEmail: candidateRequiresEmail,
          automationAllowed: hasExplicitSiteMutationPermission(candidate.site!),
          executorType: "playwright",
          notes: appendSiteNote(candidate.site!.notes, buildSiteRouteNote(routing, "Site preparation metadata ensured for existing candidate."))
        }
      });
      await tx.siteIntakeBatch.update({
        where: { id: candidate.batchId },
        data: {
          targetUrl: input.targetUrl,
          anchor: input.anchor,
          description: input.instruction
        }
      });
      await tx.siteIntakeCandidate.update({
        where: { id: candidate.id },
        data: {
          siteId: site.id,
          scenarioId: scenario.id,
          url: input.url,
          domain,
          analysis: jsonValue(admissionAnalysis),
          draftSchema: jsonValue(preparedDraftSchema),
          reason: buildCandidateRouteReason(routing, "Site preparation metadata ensured for existing candidate.")
        }
      });
    });

    const fallback = shouldRunSitePreparationBrowserFallback(admissionAnalysis, input.url);
    if (fallback.shouldRun) {
      await this.runSitePreparationBrowserFallback(candidate.id, metadata, fallback.reasons);
    } else {
      await this.recordSitePreparationBrowserFallbackStatus(candidate.id, {
        ...metadata,
        browserFallback: {
          status: "not_required",
          reason: fallback.reasons.join(", ") || "Static analysis is reliable",
          checkedAt: new Date().toISOString()
        }
      });
    }

    return this.getSitePreparationView(candidate.id);
  }

  async getSitePreparationView(candidateId: string) {
    const candidate = await this.prisma.siteIntakeCandidate.findUnique({
      where: { id: candidateId },
      include: {
        batch: { select: { targetUrl: true, anchor: true, description: true } },
        site: { select: { id: true, domain: true, url: true, status: true, automationAllowed: true, publicLinkClass: true, publicLinkVerifiedAt: true, publicLinkSourceJobId: true } },
        scenario: { select: { id: true, status: true, lastSmokeStatus: true, lastSmokeJobId: true, lastSmokeAt: true, lastSmokeMessage: true } }
      }
    });
    if (!candidate) throw new NotFoundException("Site preparation candidate not found");
    return buildSitePreparationView({
      batchId: candidate.batchId,
      candidate,
      batch: candidate.batch,
      registrationRuntime: await this.resolveSitePreparationRegistrationRuntime(candidate),
      placementRuntime: await this.resolveSitePreparationPlacementRuntime(candidate)
    });
  }

  async getSitePreparationViewForSite(siteId: string) {
    const candidate = await this.findSitePreparationCandidateForSite(siteId);
    return buildSitePreparationView({
      batchId: candidate.batchId,
      candidate,
      batch: candidate.batch,
      registrationRuntime: await this.resolveSitePreparationRegistrationRuntime(candidate),
      placementRuntime: await this.resolveSitePreparationPlacementRuntime(candidate)
    });
  }

  async confirmSitePreparationRegistration(
    siteId: string,
    input: ConfirmSitePreparationRegistrationDto,
    headerIdempotencyKey: string | undefined,
    currentUserId: string
  ) {
    return this.queueSitePreparationRegistration(siteId, input, headerIdempotencyKey, false, currentUserId);
  }

  async retrySitePreparationRegistration(
    siteId: string,
    input: ConfirmSitePreparationRegistrationDto,
    headerIdempotencyKey: string | undefined,
    currentUserId: string
  ) {
    return this.queueSitePreparationRegistration(siteId, input, headerIdempotencyKey, true, currentUserId);
  }

  async cancelSitePreparationRegistration(siteId: string) {
    const candidate = await this.findSitePreparationCandidateForSite(siteId);
    const registration = readSitePreparationRegistration(candidate.analysis);
    const activeJob = await this.findActiveRegistrationJob(candidate.id, registration?.jobId);
    if (!activeJob) {
      await this.updateSitePreparationRegistration(candidate.id, {
        status: "cancelled",
        completedAt: new Date().toISOString(),
        blockerCode: "no_active_registration_run",
        blockerDetails: "No queued or running registration job was found.",
        nextAction: "Registration run is already inactive."
      });
      return this.getSitePreparationViewForSite(siteId);
    }

    await this.prisma.$transaction(async (tx) => {
      await lockSitePreparationRegistrationTx(tx, siteId);
      const job = await tx.job.findUnique({ where: { id: activeJob.id } });
      if (!job || !["queued", "running", "retrying"].includes(job.status)) return;
      if (job.status === "running") {
        throw new BadRequestException(
          "A running registration cannot be cancelled safely; wait for its terminal worker acknowledgement"
        );
      }
      await tx.job.update({
        where: { id: job.id },
        data: {
          status: "cancelled",
          finalReason: "site_preparation_registration_cancelled_by_operator",
          finishedAt: new Date(),
          ...SITES_WRITER,
        }
      });
      await tx.resourceLease.updateMany({
        where: { jobId: job.id, status: "active" },
        data: {
          status: "released",
          releasedAt: new Date(),
          reason: "site_preparation_registration_cancelled",
          ...SITES_WRITER,
        }
      });
      if (job.emailAccountId) {
        await tx.emailAccount.updateMany({
          where: { id: job.emailAccountId, status: "reserved" },
          data: { status: "available", projectId: null }
        });
      }
      await tx.project.updateMany({
        where: { id: job.projectId, status: { not: "completed" } },
        data: { status: "manual_review", notes: "Site preparation registration cancelled by operator. No placement was created." }
      });
      const current = await tx.siteIntakeCandidate.findUnique({ where: { id: candidate.id }, select: { analysis: true } });
      if (current) {
        await tx.siteIntakeCandidate.update({
          where: { id: candidate.id },
          data: {
            analysis: jsonValue(withSitePreparationRegistrationMetadata(readRecord(current.analysis) ?? {}, {
              status: "cancelled",
              completedAt: new Date().toISOString(),
              blockerCode: "operator_cancelled",
              blockerDetails: "Operator cancelled the registration run.",
              nextAction: "Review blockers/resources before retrying registration."
            }))
          }
        });
      }
    });

    return this.getSitePreparationViewForSite(siteId);
  }

  async discoverSitePreparationPlacement(siteId: string, input: DiscoverSitePreparationPlacementDto, headerIdempotencyKey?: string) {
    const idempotencyKey = cleanIdempotencyKey(headerIdempotencyKey) ?? cleanIdempotencyKey(input.idempotencyKey);
    if (!idempotencyKey) throw new BadRequestException("Idempotency-Key header or idempotencyKey body field is required");
    const candidate = await this.findSitePreparationCandidateForSite(siteId);
    const existingPlacement = readSitePreparationPlacement(candidate.analysis);
    const existingActiveDiscovery = await this.findActiveSitePreparationJob(candidate.id, "authenticated_mapping", existingPlacement?.discoveryJobId);
    const existingActivePlacement = await this.findActiveSitePreparationJob(candidate.id, "authenticated_placement", existingPlacement?.placementJobId);
    if (existingActiveDiscovery || existingActivePlacement) return this.getSitePreparationViewForSite(siteId);
    const refreshObservedSurface = shouldRefreshObservedAuthenticatedPlacementSurface(candidate.analysis, existingPlacement);
    if (
      (isCompletedSitePreparationDiscoveryState(existingPlacement?.status) && !refreshObservedSurface) ||
      (hasObservedAuthenticatedPlacementSurface(candidate.analysis) && !refreshObservedSurface)
    ) {
      return this.getSitePreparationViewForSite(siteId);
    }
    if (existingPlacement?.idempotencyKey === idempotencyKey && existingPlacement.discoveryJobId) {
      return this.getSitePreparationViewForSite(siteId);
    }

    await this.queue.assertCanAcceptPlacementJobs(1);
    let queuedJobId: string | null = null;
    await this.prisma.$transaction(async (tx) => {
      await lockSitePreparationPlacementTx(tx, siteId);
      const current = await findSitePreparationCandidateForSiteTx(tx, siteId);
      if (!current) throw new NotFoundException("Site preparation candidate not found");
      if (!current.site || !current.scenario) throw new BadRequestException("Site preparation is missing Site or Scenario linkage");
      const currentPlacement = readSitePreparationPlacement(current.analysis);
      const refreshCurrentObservedSurface = shouldRefreshObservedAuthenticatedPlacementSurface(current.analysis, currentPlacement);
      if (
        (isCompletedSitePreparationDiscoveryState(currentPlacement?.status) && !refreshCurrentObservedSurface) ||
        (hasObservedAuthenticatedPlacementSurface(current.analysis) && !refreshCurrentObservedSurface)
      ) return;
      if (refreshCurrentObservedSurface) {
        const existingPlacementCount = await tx.placement.count({ where: { siteId } });
        if (existingPlacementCount > 0) return;
      }
      const validation = await validateSitePreparationDiscoveryReadinessTx(tx, current);
      if (validation.blockerCode) {
        await updateSitePreparationPlacementTx(tx, current.id, {
          status: "needs_operator_input",
          placementType: resolveSitePreparationPlacementType(current.analysis, input.placementType),
          idempotencyKey,
          blockerCode: validation.blockerCode,
          blockerDetails: validation.blockerDetails,
          nextAction: "Resolve the placement discovery blocker before retrying."
        });
        return;
      }
      const schema = buildAuthenticatedMappingProbeSchema(current.analysis);
      if (!schema) {
        await updateSitePreparationPlacementTx(tx, current.id, {
          status: "needs_operator_input",
          placementType: resolveSitePreparationPlacementType(current.analysis, input.placementType),
          idempotencyKey,
          blockerCode: "unsupported_surface",
          blockerDetails: "No deterministic authenticated mapping schema is available.",
          nextAction: "Operator adapter repair or manual placement review is required."
        });
        return;
      }
      const schemaIssues = validateScenarioSchema(schema);
      if (schemaIssues.length) throw new BadRequestException(`Authenticated discovery schema is unsafe: ${schemaIssues.join("; ")}`);
      const activeJob = await findActiveSitePreparationJobTx(tx, current.id, "authenticated_mapping", currentPlacement?.discoveryJobId);
      if (activeJob) {
        await updateSitePreparationPlacementTx(tx, current.id, {
          status: activeJob.status === "running" ? "placement_discovery_in_progress" : "placement_discovery_queued",
          discoveryJobId: activeJob.id,
          projectId: activeJob.projectId,
          idempotencyKey,
          nextAction: "Authenticated discovery is already queued or running."
        });
        queuedJobId = activeJob.id;
        return;
      }
      const registrationJob = await findSuccessfulRegistrationJobTx(tx, current.id);
      if (!registrationJob?.emailAccountId) throw new BadRequestException("No completed registration account is available for authenticated discovery");
      const latest = await tx.siteScenario.findFirst({
        where: { siteId },
        orderBy: { version: "desc" },
        select: { version: true }
      });
      const scenario = await tx.siteScenario.create({
        data: {
          siteId,
          version: (latest?.version ?? 0) + 1,
          status: "candidate",
          schema: jsonValue(schema),
          notes: "Site preparation authenticated placement discovery. Read-only: no target URL, save, submit, publish, or Placement."
        },
        include: { site: true }
      });
      const smoke = await createScenarioSmokeJob(tx, scenario, {
        targetUrl: REGISTRATION_PROBE_TARGET_URL,
        timeoutSeconds: 120,
        maxAttempts: 1,
        projectNumber: `SITE-PREP-DISC-${current.domain.replace(/[^a-z0-9]+/gi, "-").slice(0, 32)}-${Date.now()}`,
        authenticatedMappingCandidateId: current.id,
        reuseEmailAccountId: registrationJob.emailAccountId,
        updateScenarioSmoke: false
      });
      const now = new Date().toISOString();
      const analysis = withSiteCandidateAdmissionMetadata(
        withSitePreparationPlacementMetadata(recordAuthenticatedDiscoveryQueued(current.analysis, smoke.job.id), {
          status: "placement_discovery_queued",
          placementType: resolveSitePreparationPlacementType(current.analysis, input.placementType),
          discoveryJobId: smoke.job.id,
          projectId: smoke.project.id,
          scenarioId: scenario.id,
          idempotencyKey,
          attemptCount: Math.max(1, (readSitePreparationPlacement(current.analysis)?.attemptCount ?? 0) + 1),
          blockerCode: null,
          blockerDetails: null,
          startedAt: now,
          nextAction: "Read-only authenticated discovery queued. It cannot create a Placement or publish content."
        }),
        { siteUrl: current.url, scenarioSchema: schema }
      );
      await tx.siteIntakeCandidate.update({
        where: { id: current.id },
        data: {
          scenarioId: scenario.id,
          analysis: jsonValue(analysis),
          draftSchema: jsonValue(schema),
          status: "testing",
          testStatus: "not_started",
          reason: "Site preparation authenticated discovery queued; no placement write is allowed."
        }
      });
      queuedJobId = smoke.job.id;
    });
    if (queuedJobId) await this.queue.addPlacementJob(queuedJobId, { priority: 50 });
    return this.getSitePreparationViewForSite(siteId);
  }

  async selectSitePreparationPlacementSurface(siteId: string, input: SelectSitePreparationPlacementSurfaceDto) {
    const surfaceCandidateId = typeof input.surfaceCandidateId === "string" ? input.surfaceCandidateId.trim() : "";
    if (!surfaceCandidateId) throw new BadRequestException("surfaceCandidateId is required");

    await this.prisma.$transaction(async (tx) => {
      await lockSitePreparationPlacementTx(tx, siteId);
      const current = await findSitePreparationCandidateForSiteTx(tx, siteId);
      if (!current) throw new NotFoundException("Site preparation candidate not found");
      if (!current.site || !current.scenario) throw new BadRequestException("Site preparation is missing Site or Scenario linkage");
      const placement = readSitePreparationPlacement(current.analysis);
      const activeDiscovery = await findActiveSitePreparationJobTx(tx, current.id, "authenticated_mapping", placement?.discoveryJobId);
      const activePlacement = await findActiveSitePreparationJobTx(tx, current.id, "authenticated_placement", placement?.placementJobId);
      if (activeDiscovery || activePlacement) {
        throw new BadRequestException("Cannot change placement surface while discovery or placement is active");
      }
      const placementCount = await tx.placement.count({ where: { siteId } });
      if (placementCount > 0) {
        throw new BadRequestException("Cannot change placement surface after a Placement exists");
      }
      const snapshot = discoverPlacementSurfaceCandidates({
        analysis: current.analysis,
        placement,
        siteId,
        candidateId: current.id,
        sourceJobId: placement?.discoveryJobId ?? null
      });
      const selected = snapshot.candidates.find((candidate) => candidate.id === surfaceCandidateId) ?? null;
      if (!selected) throw new BadRequestException("Selected placement surface candidate was not found; run authenticated discovery first");
      const selectedBlockerCode = selected.blockerCode;
      const selectedStatus = selected.status;
      if (!isRunnableSurfaceCandidate(selected)) {
        throw new BadRequestException(`Selected placement surface is not runnable: ${selectedBlockerCode ?? selectedStatus}`);
      }
      const analysis = withSitePreparationPlacementMetadata({
        ...(readRecord(current.analysis) ?? {}),
        placementSurfaceDiscovery: {
          ...snapshot,
          selectedCandidateId: selected.id
        }
      }, {
        status: "waiting_for_placement_confirmation",
        placementType: resolveSitePreparationPlacementType(current.analysis, placement?.placementType ?? "profile"),
        selectedSurfaceCandidateId: selected.id,
        placementJobId: null,
        smokeJobId: null,
        projectId: null,
        scenarioId: current.scenario.id,
        confirmedByOperator: false,
        placementWriteConfirmed: false,
        termsAccepted: false,
        confirmedAt: null,
        idempotencyKey: null,
        discoveredSurface: `${selected.surfaceType}: ${selected.fieldSelector}`,
        publicUrlPattern: selected.publicUrl ?? selected.publicUrlPattern ?? null,
        blockerCode: null,
        blockerDetails: null,
        nextAction: "Selected placement surface is ready for explicit operator placement confirmation."
      });
      await tx.siteIntakeCandidate.update({
        where: { id: current.id },
        data: {
          analysis: jsonValue(analysis),
          reason: `Placement surface selected by operator: ${selected.surfaceType}.`
        }
      });
    });

    return this.getSitePreparationViewForSite(siteId);
  }

  async confirmSitePreparationPlacement(siteId: string, input: ConfirmSitePreparationPlacementDto, headerIdempotencyKey?: string) {
    return this.queueSitePreparationPlacement(siteId, input, headerIdempotencyKey, false);
  }

  async retrySitePreparationPlacement(siteId: string, input: ConfirmSitePreparationPlacementDto, headerIdempotencyKey?: string) {
    return this.queueSitePreparationPlacement(siteId, input, headerIdempotencyKey, true);
  }

  async retrySitePreparationPublicVerification(siteId: string, headerIdempotencyKey?: string) {
    const idempotencyKey = cleanIdempotencyKey(headerIdempotencyKey);
    if (!idempotencyKey) throw new BadRequestException("Idempotency-Key header is required");
    const candidate = await this.findSitePreparationCandidateForSite(siteId);
    const activePlacement = await this.findActiveSitePreparationJob(candidate.id, "authenticated_placement", readSitePreparationPlacement(candidate.analysis)?.placementJobId);
    if (activePlacement) return this.getSitePreparationViewForSite(siteId);

    await this.prisma.$transaction(async (tx) => {
      await lockSitePreparationPlacementTx(tx, siteId);
      const current = await findSitePreparationCandidateForSiteTx(tx, siteId);
      if (!current) throw new NotFoundException("Site preparation candidate not found");
      if (!current.site || !current.scenario) throw new BadRequestException("Site preparation is missing Site or Scenario linkage");
      const placement = readSitePreparationPlacement(current.analysis);
      if (placement?.idempotencyKey === idempotencyKey && placement.status === "public_verification") return;
      const activeJob = await findActiveSitePreparationJobTx(tx, current.id, "authenticated_placement", placement?.placementJobId);
      if (activeJob) return;
      if (placement?.status === "public_verification" && ["awaiting_verification", "verifying"].includes(current.scenario.lastSmokeStatus ?? "")) return;
      if (placement?.status !== "placement_failed" || placement.verificationStatus !== "blocked") {
        throw new BadRequestException("Public verification retry is available only after a blocked placement verification");
      }
      const jobId = placement.placementJobId ?? placement.smokeJobId;
      if (!jobId || !placement.placedUrl) {
        throw new BadRequestException("Public verification retry requires an existing placement job and placedUrl");
      }
      if (current.scenario.lastSmokeJobId !== jobId || current.scenario.lastSmokeStatus !== "failed") {
        throw new BadRequestException("Current scenario is not the failed public verification scenario");
      }
      const targetUrl = validateSitePreparationTargetUrl(current.batch.targetUrl);
      const expectedAnchor = current.batch.anchor?.trim() || null;
      const job = await tx.job.findUnique({
        where: { id: jobId },
        include: { placement: true, targetLink: true }
      });
      if (!job || job.siteId !== siteId || job.status !== "succeeded" || job.purpose !== "authenticated_placement") {
        throw new BadRequestException("Existing placement job is not a succeeded authenticated placement job");
      }
      if (!job.selectionReason?.includes(`authenticated_placement:${current.id}`) || !job.selectionReason?.includes(`scenario_smoke:${current.scenario.id}`)) {
        throw new BadRequestException("Existing placement job is not linked to the current site-preparation candidate");
      }
      if (!job.placement || job.placement.jobId !== job.id || job.placement.siteId !== siteId || job.placement.placedUrl !== placement.placedUrl) {
        throw new BadRequestException("Existing placement row is missing or does not match the prepared placedUrl");
      }
      if (job.targetLink?.url !== targetUrl || (job.targetLink?.anchor ?? null) !== expectedAnchor) {
        throw new BadRequestException("Existing placement target does not match the prepared target");
      }

      const now = new Date();
      const dueAt = new Date(now.getTime() - 16 * 60 * 1000);
      await tx.placement.updateMany({
        where: { jobId, siteId, placedUrl: placement.placedUrl },
        data: {
          publicLinkClass: null,
          publicLinkReason: null,
          publicLinkVerifiedAt: null,
          ...SITES_WRITER,
        }
      });
      await tx.siteScenario.update({
        where: { id: current.scenario.id },
        data: {
          lastSmokeStatus: "awaiting_verification",
          lastSmokeAt: dueAt,
          lastSmokeMessage: "Clean-context public verification retry requested; no placement write will be repeated"
        }
      });
      await tx.siteIntakeCandidate.update({
        where: { id: current.id },
        data: {
          status: "testing",
          testStatus: "running",
          requestedTests: Math.max(1, current.requestedTests),
          queuedTests: 1,
          passedTests: 0,
          failedTests: 0,
          manualReviewTests: 0,
          reason: "Clean-context public verification retry requested; no placement write will be repeated.",
          analysis: jsonValue(withSitePreparationPlacementMetadata(current.analysis as Record<string, unknown>, {
            status: "public_verification",
            placementType: placement.placementType,
            idempotencyKey,
            placementJobId: jobId,
            smokeJobId: jobId,
            projectId: job.projectId,
            scenarioId: current.scenario.id,
            placedUrl: placement.placedUrl,
            targetUrl,
            anchor: expectedAnchor,
            verificationStatus: "pending",
            publicLinkClass: null,
            blockerCode: null,
            blockerDetails: null,
            completedAt: null,
            nextAction: "Clean-context public verification retry is pending. The existing Placement and placedUrl are reused."
          }))
        }
      });
    });

    return this.getSitePreparationViewForSite(siteId);
  }

  async reconcileSitePreparationPersistedPlacement(
    siteId: string,
    input: ReconcileSitePreparationPersistedPlacementDto,
    headerIdempotencyKey?: string
  ) {
    const placementSuccessPolicy = readPlacementSuccessPolicy();
    if (!allowsPersistedFallbackPlacement(placementSuccessPolicy)) {
      throw new BadRequestException("Persisted placement reconciliation requires PLACEMENT_SUCCESS_POLICY=persisted or prefer_public_fallback_persisted");
    }
    if (input.placementPersistenceConfirmed !== true) {
      throw new BadRequestException("placementPersistenceConfirmed=true is required before creating a Placement from persisted evidence");
    }
    const idempotencyKey = cleanIdempotencyKey(headerIdempotencyKey);
    if (!idempotencyKey) throw new BadRequestException("Idempotency-Key header is required");

    await this.prisma.$transaction(async (tx) => {
      await lockSitePreparationPlacementTx(tx, siteId);
      const current = await findSitePreparationCandidateForSiteTx(tx, siteId);
      if (!current) throw new NotFoundException("Site preparation candidate not found");
      if (!current.site || !current.scenario) throw new BadRequestException("Site preparation is missing Site or Scenario linkage");
      const placement = readSitePreparationPlacement(current.analysis);
      if (!placement) throw new BadRequestException("Site preparation placement metadata is missing");
      const compatibility = classifySurfaceValueSavedButNotPubliclyRendered(current.analysis, placement);
      const fallbackReadiness = evaluatePersistedPlacementFallbackReadiness({
        analysis: current.analysis,
        placement,
        candidateId: current.id,
        siteId: current.site.id,
        sourceJobId: placement.discoveryJobId ?? null
      });
      if (placementSuccessPolicy === "prefer_public_fallback_persisted" && !fallbackReadiness.canUsePersistedFallback) {
        const remaining = fallbackReadiness.publicCandidatesRemaining.map((candidate) => candidate.surfaceType).join(", ") || "unknown";
        throw new BadRequestException(`Hybrid placement policy requires testing remaining public surface candidates before persisted fallback: ${remaining}`);
      }
      const jobId = placement.placementJobId ?? placement.smokeJobId;
      if (!jobId) throw new BadRequestException("Persisted placement reconciliation requires an existing placement job");
      if (placement.idempotencyKey === idempotencyKey && placement.status === "ready_for_promotion") return;

      const activeJob = await findActiveSitePreparationJobTx(tx, current.id, "authenticated_placement", jobId);
      if (activeJob) throw new BadRequestException("Cannot reconcile persisted placement while placement job is active");

      const job = await tx.job.findUnique({
        where: { id: jobId },
        include: { targetLink: true, placement: true }
      });
      if (!job || job.siteId !== siteId || job.purpose !== "authenticated_placement") {
        throw new BadRequestException("Existing job is not an authenticated placement job for this Site");
      }
      if (!job.selectionReason?.includes(`authenticated_placement:${current.id}`) || !job.selectionReason?.includes(`scenario_smoke:${current.scenario.id}`)) {
        throw new BadRequestException("Existing placement job is not linked to the current site-preparation candidate");
      }
      const targetUrl = validateSitePreparationTargetUrl(current.batch.targetUrl);
      const expectedAnchor = current.batch.anchor?.trim() || null;
      if (job.targetLink?.url !== targetUrl || (job.targetLink?.anchor ?? null) !== expectedAnchor) {
        throw new BadRequestException("Existing placement target does not match the prepared target");
      }
      const persistedEvidence = placement.placementPersistenceStatus === "persisted" ||
        placement.placementPersistenceStatus === "persisted_private_or_not_rendered" ||
        placement.authenticatedPersisted === true ||
        placement.persistenceEvidence?.authenticatedPersisted === true ||
        compatibility?.authenticatedPersisted === true;
      if (!persistedEvidence) {
        throw new BadRequestException("Persisted placement reconciliation requires persisted-value evidence; HTTP 200 alone is insufficient");
      }

      const placedUrl = placement.publicUrl ?? placement.placedUrl ?? fallbackReadiness.persistedFallbackCandidate?.publicUrl ?? compatibility?.publicUrl ?? placement.publicUrlPattern;
      if (!placedUrl) throw new BadRequestException("Persisted placement reconciliation requires a placed/public profile URL");
      const duplicatePlacement = await tx.placement.findFirst({
        where: { siteId }
      });
      if (duplicatePlacement && duplicatePlacement.jobId !== jobId) {
        throw new BadRequestException("A Placement already exists for this Site; duplicate persisted reconciliation is blocked");
      }
      const publicLinkReason = nonPublicPlacementReason({
        surfaceType: placement.surfaceType ?? fallbackReadiness.persistedFallbackCandidate?.surfaceType ?? compatibility?.surfaceType,
        fieldSelector: placement.fieldSelector ?? fallbackReadiness.persistedFallbackCandidate?.fieldSelector ?? compatibility?.fieldSelector,
        publicVisibilityStatus: "not_publicly_rendered"
      });
      const placementOutcome = derivePlacementOutcome({
        publicLinkClass: null,
        placementPersistenceStatus: "persisted",
        publicVisibilityStatus: "not_publicly_rendered"
      });
      if (!duplicatePlacement) {
        await tx.placement.create({
          data: {
            projectId: job.projectId,
            siteId,
            jobId,
            profileUrl: placedUrl,
            placedUrl,
            anchor: expectedAnchor,
            fallbackAction: job.fallbackAction,
            status: "succeeded",
            publicLinkClass: null,
            publicLinkReason,
            publicLinkVerifiedAt: null,
            placedAt: new Date(),
            ...SITES_WRITER,
          }
        });
      } else {
        await tx.placement.update({
          where: { id: duplicatePlacement.id },
          data: {
            status: "succeeded",
            profileUrl: placedUrl,
            placedUrl,
            anchor: expectedAnchor,
            fallbackAction: job.fallbackAction,
            publicLinkClass: null,
            publicLinkReason,
            publicLinkVerifiedAt: null,
            ...SITES_WRITER,
          }
        });
      }
      await tx.job.updateMany({
        where: { id: jobId },
        data: {
          status: "succeeded",
          finalReason: duplicatePlacement ? job.finalReason : publicLinkReason,
          finishedAt: job.finishedAt ?? new Date(),
          ...SITES_WRITER,
        }
      });
      await tx.project.updateMany({
        where: { id: job.projectId, status: { not: "completed" } },
        data: { status: "completed", notes: "Authenticated placement persisted on platform; public visibility was not confirmed." }
      });
      await tx.siteScenario.update({
        where: { id: current.scenario.id },
        data: {
          lastSmokeStatus: "succeeded",
          lastSmokeJobId: jobId,
          lastSmokeAt: new Date(),
          lastSmokeMessage: "Authenticated placement persisted on platform; public visibility was not confirmed"
        }
      });
      await tx.siteIntakeCandidate.update({
        where: { id: current.id },
        data: {
          status: "passed",
          testStatus: "passed",
          requestedTests: Math.max(1, current.requestedTests),
          queuedTests: 0,
          passedTests: Math.max(1, current.requestedTests),
          failedTests: 0,
          manualReviewTests: 0,
          reason: "Authenticated placement persisted on platform; awaiting operator promotion.",
          analysis: jsonValue(withSitePreparationPlacementMetadata(current.analysis as Record<string, unknown>, {
            status: "ready_for_promotion",
            placementSuccessPolicy,
            placementPersistenceStatus: "persisted",
            publicVisibilityStatus: "not_publicly_rendered",
            placementOutcome,
            placementQuality: placementQualityFromOutcome(placementOutcome),
            fallbackUsed: true,
            publicCandidatesExhausted: fallbackReadiness.publicCandidatesExhausted,
            compatibilityReason: compatibility?.compatibilityReason,
            placementCapability: compatibility?.placementCapability,
            surfaceType: placement.surfaceType ?? fallbackReadiness.persistedFallbackCandidate?.surfaceType ?? compatibility?.surfaceType,
            fieldSelector: placement.fieldSelector ?? fallbackReadiness.persistedFallbackCandidate?.fieldSelector ?? compatibility?.fieldSelector,
            publicUrl: placement.publicUrl ?? fallbackReadiness.persistedFallbackCandidate?.publicUrl ?? compatibility?.publicUrl,
            publicRendered: false,
            authenticatedPersisted: true,
            persistenceEvidence: {
              ...placement.persistenceEvidence,
              authenticatedPersisted: true,
              source: placement.persistenceEvidence ? "persisted_evidence" : "legacy_private_only_compatibility",
              reconciledFromJobId: jobId,
              reconciledAt: new Date().toISOString()
            },
            publicLinkClass: NON_PUBLIC_PLACEMENT_LINK_CLASS,
            verificationStatus: "not_publicly_rendered",
            idempotencyKey,
            placementJobId: jobId,
            smokeJobId: jobId,
            projectId: job.projectId,
            scenarioId: current.scenario.id,
            placedUrl,
            targetUrl,
            anchor: expectedAnchor,
            blockerCode: null,
            blockerDetails: null,
            completedAt: new Date().toISOString(),
            nextAction: "Placement is persisted on platform but not publicly visible; operator promotion is allowed by persisted policy."
          }))
        }
      });
    });

    return this.getSitePreparationViewForSite(siteId);
  }

  async cancelSitePreparationPlacement(siteId: string) {
    const candidate = await this.findSitePreparationCandidateForSite(siteId);
    const placement = readSitePreparationPlacement(candidate.analysis);
    const activeDiscovery = await this.findActiveSitePreparationJob(candidate.id, "authenticated_mapping", placement?.discoveryJobId);
    const activePlacement = await this.findActiveSitePreparationJob(candidate.id, "authenticated_placement", placement?.placementJobId);
    const activeJob = activePlacement ?? activeDiscovery;
    if (!activeJob) {
      return this.getSitePreparationViewForSite(siteId);
    }
    await this.prisma.$transaction(async (tx) => {
      await lockSitePreparationPlacementTx(tx, siteId);
      const job = await tx.job.findUnique({ where: { id: activeJob.id } });
      if (!job || !["queued", "running", "retrying"].includes(job.status)) return;
      await tx.job.update({
        where: { id: job.id },
        data: { status: "cancelled", finalReason: "site_preparation_placement_cancelled_by_operator", finishedAt: new Date(), ...SITES_WRITER }
      });
      await tx.resourceLease.updateMany({
        where: { jobId: job.id, status: "active" },
        data: { status: "released", releasedAt: new Date(), reason: "site_preparation_placement_cancelled", ...SITES_WRITER }
      });
      if (job.emailAccountId) {
        await tx.emailAccount.updateMany({
          where: { id: job.emailAccountId, status: "reserved" },
          data: { status: "used", projectId: job.projectId }
        });
      }
      await tx.project.updateMany({
        where: { id: job.projectId, status: { not: "completed" } },
        data: { status: "manual_review", notes: "Site preparation placement cancelled by operator." }
      });
      await updateSitePreparationPlacementTx(tx, candidate.id, {
        status: "cancelled",
        completedAt: new Date().toISOString(),
        blockerCode: "operator_cancelled",
        blockerDetails: activePlacement ? "Operator cancelled placement. If submit already happened, public verification is still required before retry." : "Operator cancelled read-only discovery.",
        nextAction: "Review job state and artifacts before retrying."
      });
    });
    return this.getSitePreparationViewForSite(siteId);
  }

  async promoteSitePreparation(siteId: string) {
    const candidate = await this.findSitePreparationCandidateForSite(siteId);
    await this.assertSitePreparationPromotionReady(candidate);
    if (!candidate.site || !candidate.scenario) throw new BadRequestException("Candidate does not have a draft site scenario");
    const placement = readSitePreparationPlacement(candidate.analysis);
    const allowPersistedProfileEvidence = placementUsesPersistedProfileEvidence({
      policy: readPlacementSuccessPolicy(),
      placementOutcome: placement?.placementOutcome,
      fallbackUsed: placement?.fallbackUsed,
      placementPersistenceStatus: placement?.placementPersistenceStatus,
      publicVisibilityStatus: placement?.publicVisibilityStatus
    });
    const result = await this.prisma.$transaction(async (tx) => {
      const currentCandidate = await tx.siteIntakeCandidate.findUnique({
        where: { id: candidate.id },
        include: { site: true, scenario: true }
      });
      if (!currentCandidate?.site || !currentCandidate.scenario) throw new BadRequestException("Candidate does not have a draft site scenario");
      const promoted = await promotePassedSmokeScenario(tx, {
        ...currentCandidate.scenario,
        site: currentCandidate.site
      }, { allowPersistedProfileEvidence });
      const updatedCandidate = await tx.siteIntakeCandidate.update({
        where: { id: candidate.id },
        data: {
          status: "promoted",
          testStatus: "passed",
          reason: allowPersistedProfileEvidence
            ? "Promoted by operator after persisted authenticated placement evidence."
            : "Promoted by operator after site-preparation public verification."
        }
      });
      await tx.siteIntakeCandidate.update({
        where: { id: candidate.id },
        data: {
          analysis: jsonValue(withSitePreparationPlacementMetadata(readRecord(currentCandidate.analysis) ?? {}, {
            status: "active",
            promotionRequested: true,
            completedAt: new Date().toISOString(),
            nextAction: "Site is active after site-centric operator promotion."
          }))
        }
      });
      return { ...promoted, candidate: updatedCandidate };
    });
    return {
      ...result,
      preparation: await this.getSitePreparationViewForSite(siteId)
    };
  }

  private async assertSitePreparationPromotionReady(candidate: Awaited<ReturnType<SitesService["findSitePreparationCandidateForSite"]>>) {
    const placement = readSitePreparationPlacement(candidate.analysis);
    const placementSuccessPolicy = readPlacementSuccessPolicy();
    const usesPersistedProfileEvidence = placementUsesPersistedProfileEvidence({
      policy: placementSuccessPolicy,
      placementOutcome: placement?.placementOutcome,
      fallbackUsed: placement?.fallbackUsed,
      placementPersistenceStatus: placement?.placementPersistenceStatus,
      publicVisibilityStatus: placement?.publicVisibilityStatus
    });
    const sourceJobId = usesPersistedProfileEvidence
      ? placement?.placementJobId ?? placement?.smokeJobId ?? null
      : candidate.site?.publicLinkSourceJobId ?? null;
    const sourceJob = sourceJobId
      ? await this.prisma.job.findUnique({
          where: { id: sourceJobId },
          include: { placement: true, targetLink: true }
        })
      : null;
    const failure = sitePreparationPromotionEvidenceFailure({
      candidateId: candidate.id,
      placementSuccessPolicy,
      requestedTests: candidate.requestedTests,
      passedTests: candidate.passedTests,
      failedTests: candidate.failedTests,
      manualReviewTests: candidate.manualReviewTests,
      site: candidate.site,
      scenario: candidate.scenario,
      batch: candidate.batch,
      placement,
      evidenceJob: sourceJob
    });
    if (failure) throw new BadRequestException(failure);
  }

  private async queueSitePreparationRegistration(
    siteId: string,
    input: ConfirmSitePreparationRegistrationDto,
    headerIdempotencyKey: string | undefined,
    retry: boolean,
    currentUserId: string
  ) {
    if (input.registrationWriteConfirmed !== true) {
      throw new BadRequestException("registrationWriteConfirmed=true is required before creating a real account");
    }
    if (input.termsAccepted !== true) {
      throw new BadRequestException("termsAccepted=true is required before registration writes");
    }
    const idempotencyKey = cleanIdempotencyKey(headerIdempotencyKey) ?? cleanIdempotencyKey(input.idempotencyKey);
    if (!idempotencyKey) throw new BadRequestException("Idempotency-Key header or idempotencyKey body field is required");
    if (!currentUserId?.trim()) throw new BadRequestException("Authenticated user id is required");
    const termsReference = cleanTermsReference(input.termsReference);
    if (!termsReference) {
      throw new BadRequestException("termsReference is required and must identify the explicitly reviewed terms page");
    }

    const candidate = await this.findSitePreparationCandidateForSite(siteId);
    if (hasDeclaredNodebbEngineMarker(candidate.analysis)) {
      let compiledRegistrationSchema: unknown = null;
      try {
        compiledRegistrationSchema = buildCurrentRegistrationProbeSchema(candidate.analysis, candidate.scenario?.schema);
      } catch {
        // The exact assertion below maps every malformed/absent NodeBB recipe
        // to the same stable fail-closed blocker code.
      }
      assertDeclaredNodebbExactRegistrationRecipe(candidate.analysis, compiledRegistrationSchema);
    }
    const snapshot = sitePreparationCandidateSnapshot(candidate, siteId);
    const replayed = await this.prisma.$transaction(async (tx) => {
      const current = await lockAndResolveSitePreparationCandidateSnapshotTx(tx, snapshot);
      const currentRegistration = readSitePreparationRegistration(current.analysis);
      const activeJob = await findActiveRegistrationJobTx(tx, current.id, currentRegistration?.jobId);
      if (activeJob) {
        await createSitePreparationRegistrationReplayAuditTx(tx, {
          current,
          registration: currentRegistration,
          activeJob,
          requestedByUserId: currentUserId,
          requestedIdempotencyKey: idempotencyKey,
          requestedTermsReference: termsReference,
          retry
        });
        return true;
      }
      if (!retry && currentRegistration?.idempotencyKey === idempotencyKey && currentRegistration.jobId) {
        const previousJob = await tx.job.findUnique({
          where: { id: currentRegistration.jobId },
          select: { id: true, projectId: true, sitePermissionEvidenceId: true, status: true, attempt: true }
        });
        await createSitePreparationRegistrationReplayAuditTx(tx, {
          current,
          registration: currentRegistration,
          activeJob: previousJob ?? {
            id: currentRegistration.jobId,
            projectId: currentRegistration.projectId ?? "",
            sitePermissionEvidenceId: null,
            status: "unknown",
            attempt: currentRegistration.attemptCount ?? 0
          },
          requestedByUserId: currentUserId,
          requestedIdempotencyKey: idempotencyKey,
          requestedTermsReference: termsReference,
          retry
        });
        return true;
      }
      const registrationAttemptFailure = await siteRegistrationAttemptGateFailureTx(tx, {
        siteId: current.siteId!,
        candidate: current,
        retryRequested: retry
      });
      if (registrationAttemptFailure) throw new BadRequestException(registrationAttemptFailure);
      if (!retry && sitePreparationRegistrationRequiresRetry(current.analysis)) {
        throw new BadRequestException(
          "A previous registration attempt failed; use the controlled retry-registration endpoint"
        );
      }
      return false;
    });
    if (replayed) {
      return this.getSitePreparationViewForSite(siteId);
    }

    const captchaConfig = readSitePreparationRegistrationConfig();
    const captchaPlan = await this.resolveRegistrationCaptchaPlan(candidate, {
      captchaSolveConfirmed: input.captchaSolveConfirmed === true,
      providerSelection: normalizeCaptchaProviderSelection(input.captchaProvider)
    }, captchaConfig);
    if (captchaPlan.blockerCode) {
      await this.prisma.$transaction(async (tx) => {
        const current = await lockAndResolveSitePreparationCandidateSnapshotTx(tx, snapshot);
        const currentRegistration = readSitePreparationRegistration(current.analysis);
        const activeJob = await findActiveRegistrationJobTx(tx, current.id, currentRegistration?.jobId);
        if (activeJob) {
          await createSitePreparationRegistrationReplayAuditTx(tx, {
            current,
            registration: currentRegistration,
            activeJob,
            requestedByUserId: currentUserId,
            requestedIdempotencyKey: idempotencyKey,
            requestedTermsReference: termsReference,
            retry
          });
          return;
        }
        await updateSitePreparationRegistrationTx(tx, current.id, {
          status: captchaPlan.status ?? "needs_operator_input",
          confirmedByOperator: true,
          confirmedAt: new Date().toISOString(),
          confirmedByUserId: currentUserId,
          termsAccepted: true,
          termsReference,
          idempotencyKey,
          blockerCode: captchaPlan.blockerCode,
          blockerDetails: captchaPlan.blockerDetails,
          captchaSolveConfirmed: input.captchaSolveConfirmed === true,
          captchaProviderSelection: input.captchaProvider ?? "auto",
          captchaProvider: captchaPlan.provider ?? null,
          captchaType: captchaPlan.captchaType,
          nextAction: "Enable a bounded CAPTCHA provider or handle this registration manually."
        });
      });
      return this.getSitePreparationViewForSite(siteId);
    }

    await this.queue.assertCanAcceptPlacementJobs(1);

    let queuedJobId: string | null = null;
    await this.prisma.$transaction(async (tx) => {
      const current = await lockAndResolveSitePreparationCandidateSnapshotTx(tx, snapshot);
      if (!current.site || !current.scenario) throw new BadRequestException("Site preparation is missing Site or Scenario linkage");

      const currentRegistration = readSitePreparationRegistration(current.analysis);
      const previousProbe = readRecord(readRecord(current.analysis)?.registrationProbe) ?? {};
      const activeJob = await findActiveRegistrationJobTx(tx, current.id, currentRegistration?.jobId);
      if (activeJob) {
        await createSitePreparationRegistrationReplayAuditTx(tx, {
          current,
          registration: currentRegistration,
          activeJob,
          requestedByUserId: currentUserId,
          requestedIdempotencyKey: idempotencyKey,
          requestedTermsReference: termsReference,
          retry
        });
        return;
      }
      if (currentRegistration?.idempotencyKey === idempotencyKey && currentRegistration.jobId) {
        const previousJob = await tx.job.findUnique({
          where: { id: currentRegistration.jobId },
          select: { id: true, projectId: true, sitePermissionEvidenceId: true, status: true, attempt: true }
        });
        await createSitePreparationRegistrationReplayAuditTx(tx, {
          current,
          registration: currentRegistration,
          activeJob: previousJob ?? {
            id: currentRegistration.jobId,
            projectId: currentRegistration.projectId ?? "",
            sitePermissionEvidenceId: null,
            status: "unknown",
            attempt: currentRegistration.attemptCount ?? 0
          },
          requestedByUserId: currentUserId,
          requestedIdempotencyKey: idempotencyKey,
          requestedTermsReference: termsReference,
          retry
        });
        return;
      }
      const registrationAttemptFailure = await siteRegistrationAttemptGateFailureTx(tx, {
        siteId: current.site.id,
        candidate: current,
        retryRequested: retry
      });
      if (registrationAttemptFailure) throw new BadRequestException(registrationAttemptFailure);
      if (!retry && sitePreparationRegistrationRequiresRetry(current.analysis)) {
        throw new BadRequestException(
          "A previous registration attempt failed; use the controlled retry-registration endpoint"
        );
      }

      const validation = await resolveSitePreparationRegistrationReadinessTx(tx, current, {
        allowCaptcha: captchaPlan.enabled === true,
        retry
      });
      const plannedRegistrationAdapter = stringValue(readRecord(validation.schema)?.registrationAdapter);
      const nextAttempt = Math.max(1, (currentRegistration?.attemptCount ?? 0) + (retry ? 1 : currentRegistration?.jobId ? 0 : 1));
      const effectiveMaxAttempts = isSortableBoardActivationResendHiddenMarkerRetry(previousProbe)
        ? Math.max(5, captchaConfig.maxAttempts)
        : plannedRegistrationAdapter === "phpbb3_sortable_board_activation_resend_v3"
        ? Math.max(3, captchaConfig.maxAttempts)
        : captchaConfig.maxAttempts;
      if (retry && nextAttempt > effectiveMaxAttempts) {
        await updateSitePreparationRegistrationTx(tx, current.id, {
          status: "needs_operator_input",
          confirmedByOperator: true,
          confirmedAt: new Date().toISOString(),
          confirmedByUserId: currentUserId,
          termsAccepted: true,
          termsReference,
          idempotencyKey,
          blockerCode: "max_attempts_reached",
          blockerDetails: `Registration retry limit reached (${effectiveMaxAttempts}).`,
          attemptCount: currentRegistration?.attemptCount ?? 0,
          nextAction: "Manual review is required before another registration attempt."
        });
        return;
      }

      const baseSchema = validation.schema;
      const captchaUpgrade = captchaPlan.enabled
        ? upgradeScenarioSchemaForCaptcha(baseSchema, captchaPlan.provider, { fallbackEnabled: captchaPlan.fallbackEnabled })
        : null;
      if (captchaUpgrade?.blocked) {
        throw new BadRequestException(`Registration CAPTCHA route is unsafe: ${captchaUpgrade.reason}`);
      }
      const probeSchema = captchaUpgrade?.schema ?? baseSchema;
      const schemaIssues = validateScenarioSchema(probeSchema);
      if (schemaIssues.length) throw new BadRequestException({ message: "Registration probe schema is unsafe", issues: schemaIssues });

      const permissionEvidence = await tx.sitePermissionEvidence.findFirst({
        where: {
          siteId: current.site.id,
          ...activeSitePermissionWhere()
        },
        orderBy: { createdAt: "desc" }
      });
      if (!permissionEvidence) {
        throw new BadRequestException(
          "Active site permission evidence must be applied by an administrator before registration can be confirmed"
        );
      }
      const permissionFailure = siteMutationPermissionFailure(current.site);
      if (permissionFailure) throw new BadRequestException(permissionFailure);

      const now = new Date();
      const resetPreSubmitCooldown = retry &&
        plannedRegistrationAdapter === "phpbb3_sortable_board_activation_resend_v3" &&
        isSortableBoardActivationResendHiddenMarkerRetry(previousProbe);
      const permissionedSite = await tx.site.update({
        where: { id: current.site.id },
        data: {
          automationAllowed: true,
          executorType: "playwright",
          requiresEmail: true,
          requiresCaptcha: captchaPlan.requiresCaptcha,
          disabledUntil: resetPreSubmitCooldown ? null : undefined,
          errorStreak: resetPreSubmitCooldown ? 0 : undefined,
          notes: appendSiteNote(current.site.notes, "Phase B registration confirmed by operator after independent permission evidence was verified. Registration-only job may create an account; placement/smoke/promotion remain disabled.")
        }
      });
      const latest = await tx.siteScenario.findFirst({
        where: { siteId },
        orderBy: { version: "desc" },
        select: { version: true }
      });
      const probeScenario = await tx.siteScenario.create({
        data: {
          siteId,
          version: (latest?.version ?? 0) + 1,
          status: "candidate",
          schema: jsonValue(probeSchema),
          notes: "Site preparation registration-only job. Stops after account confirmation; never creates Placement or promotes Site."
        },
        include: { site: true }
      });
      const reusableEmailAccountId = retry
        ? await findReusableRegistrationEmailAccountIdTx(tx, current.id)
        : undefined;
      const created = await createScenarioSmokeJob(tx, { ...probeScenario, site: permissionedSite }, {
        targetUrl: REGISTRATION_PROBE_TARGET_URL,
        timeoutSeconds: registrationProbeTimeoutSeconds(probeSchema),
        maxAttempts: 1,
        projectNumber: `SITE-PREP-REG-${current.domain.replace(/[^a-z0-9]+/gi, "-").slice(0, 35)}-${Date.now()}`,
        registrationProbeCandidateId: current.id,
        reuseEmailAccountId: reusableEmailAccountId,
        sitePermissionEvidenceId: permissionEvidence.id,
        updateScenarioSmoke: false
      });
      const emailAccount = created.job.emailAccountId
        ? await tx.emailAccount.findUnique({
            where: { id: created.job.emailAccountId },
            select: { id: true, email: true, provider: true }
          })
        : null;
      const previousAssignedUsername = stringValue(previousProbe.assignedUsername);
      const reuseAssignedUsername = retry && (
        isNodebbPreSubmitMarkerRetry(readRecord(current.analysis), previousProbe) ||
        isSortableBoardActivationRecoveryAdapter(plannedRegistrationAdapter)
      );
      const plannedUsername = reuseAssignedUsername &&
        previousAssignedUsername && /^[a-z0-9][a-z0-9._-]{1,63}$/i.test(previousAssignedUsername)
        ? previousAssignedUsername
        : buildSitePreparationUsername(current.domain, current.id, currentRegistration?.attemptCount ?? 0);
      const queuedAnalysis = {
        ...(readRecord(current.analysis) ?? {}),
        registrationProbe: {
          ...previousProbe,
          version: 1,
          status: "queued",
          queuedAt: now.toISOString(),
          jobId: created.job.id,
          automatedRetryCount: retry ? Math.max(0, Number(previousProbe.automatedRetryCount) || 0) + 1 : Number(previousProbe.automatedRetryCount) || 0,
          registrationAdapter: stringValue(readRecord(probeSchema)?.registrationAdapter),
          ...(validation.recovery.source ? { recoveredRecipeSource: validation.recovery.source } : {}),
          ...(validation.recovery.resumeMode ? { resumeMode: validation.recovery.resumeMode } : {}),
          ...(validation.recipeSnapshot ? { recipeSnapshot: validation.recipeSnapshot as unknown as Record<string, unknown> } : {}),
          assignedUsername: plannedUsername,
          safety: "no_target_write_or_publication"
        }
      };
      const analysis = withSiteCandidateAdmissionMetadata(
        withSitePreparationRegistrationMetadata(queuedAnalysis, {
          status: "registration_queued",
          confirmedByOperator: true,
          confirmedAt: now.toISOString(),
          confirmedByUserId: currentUserId,
          termsAccepted: true,
          termsReference,
          idempotencyKey,
          jobId: created.job.id,
          projectId: created.project.id,
          emailAccountIdMaskedOrReference: emailAccount ? maskEmailAddress(emailAccount.email) : null,
          captchaSolveConfirmed: captchaPlan.requiresCaptcha ? true : false,
          captchaProviderSelection: captchaPlan.requiresCaptcha ? captchaPlan.providerSelection ?? "auto" : null,
          captchaProvider: captchaPlan.provider ?? null,
          captchaType: captchaPlan.captchaType,
          ...(validation.recipeSnapshot ? { recipeSnapshot: validation.recipeSnapshot as unknown as Record<string, unknown> } : {}),
          attemptCount: nextAttempt,
          nextAction: "Registration-only job queued. It cannot publish a target URL, create Placement, run smoke, promote, or activate Site."
        }),
        { siteUrl: current.url, scenarioSchema: probeSchema, siteRequiresCaptcha: captchaPlan.requiresCaptcha }
      );
      await tx.siteIntakeCandidate.update({
        where: { id: current.id },
        data: {
          scenarioId: probeScenario.id,
          analysis: jsonValue(analysis),
          draftSchema: jsonValue(probeSchema),
          status: "testing",
          testStatus: "not_started",
          reason: "Site preparation registration-only job queued after explicit operator confirmation."
        }
      });
      await tx.auditEvent.create({
        data: {
          userId: currentUserId,
          action: retry
            ? "site.preparation.registration_retried"
            : "site.preparation.registration_confirmed",
          entity: "site_intake_candidate",
          entityId: current.id,
          metadata: {
            actorUserId: currentUserId,
            siteId: current.site.id,
            candidateId: current.id,
            idempotencyKey,
            jobId: created.job.id,
            projectId: created.project.id,
            permissionEvidenceId: permissionEvidence.id,
            termsAccepted: true,
            termsReference,
            retry,
            externalMutation: "account_registration_only",
            secretMaterialIncluded: false
          } as Prisma.InputJsonValue
        }
      });
      queuedJobId = created.job.id;
    });

    if (queuedJobId) await this.queue.addPlacementJob(queuedJobId, { priority: 50 });
    return this.getSitePreparationViewForSite(siteId);
  }

  private async queueSitePreparationPlacement(
    siteId: string,
    input: ConfirmSitePreparationPlacementDto,
    headerIdempotencyKey: string | undefined,
    retry: boolean
  ) {
    if (input.placementWriteConfirmed !== true) {
      throw new BadRequestException("placementWriteConfirmed=true is required before creating a real placement");
    }
    if (input.termsAccepted !== true) {
      throw new BadRequestException("termsAccepted=true is required before placement writes");
    }
    const idempotencyKey = cleanIdempotencyKey(headerIdempotencyKey) ?? cleanIdempotencyKey(input.idempotencyKey);
    if (!idempotencyKey) throw new BadRequestException("Idempotency-Key header or idempotencyKey body field is required");

    const candidate = await this.findSitePreparationCandidateForSite(siteId);
    const existingPlacement = readSitePreparationPlacement(candidate.analysis);
    const existingActivePlacement = await this.findActiveSitePreparationJob(candidate.id, "authenticated_placement", existingPlacement?.placementJobId);
    if (existingActivePlacement) return this.getSitePreparationViewForSite(siteId);
    if (!retry && existingPlacement?.idempotencyKey === idempotencyKey && existingPlacement.placementJobId) {
      return this.getSitePreparationViewForSite(siteId);
    }
    await this.queue.assertCanAcceptPlacementJobs(1);

    let queuedJobId: string | null = null;
    await this.prisma.$transaction(async (tx) => {
      await lockSitePreparationPlacementTx(tx, siteId);
      const current = await findSitePreparationCandidateForSiteTx(tx, siteId);
      if (!current) throw new NotFoundException("Site preparation candidate not found");
      if (!current.site || !current.scenario) throw new BadRequestException("Site preparation is missing Site or Scenario linkage");
      const placement = readSitePreparationPlacement(current.analysis);
      const activeJob = await findActiveSitePreparationJobTx(tx, current.id, "authenticated_placement", placement?.placementJobId);
      if (activeJob) {
        await updateSitePreparationPlacementTx(tx, current.id, {
          status: activeJob.status === "running" ? "placement_in_progress" : "placement_queued",
          placementJobId: activeJob.id,
          smokeJobId: activeJob.id,
          projectId: activeJob.projectId,
          idempotencyKey,
          nextAction: "Placement job is already queued or running; duplicate confirmation was ignored."
        });
        queuedJobId = activeJob.id;
        return;
      }
      if (!retry && placement?.idempotencyKey === idempotencyKey && placement.placementJobId) return;
      const validation = await validateSitePreparationPlacementReadinessTx(tx, current);
      if (validation.blockerCode) {
        await updateSitePreparationPlacementTx(tx, current.id, {
          status: "needs_operator_input",
          placementType: resolveSitePreparationPlacementType(current.analysis, input.placementType),
          confirmedByOperator: true,
          placementWriteConfirmed: true,
          termsAccepted: true,
          confirmedAt: new Date().toISOString(),
          idempotencyKey,
          blockerCode: validation.blockerCode,
          blockerDetails: validation.blockerDetails,
          nextAction: "Resolve the placement blocker before retrying."
        });
        return;
      }
      const targetUrl = validateSitePreparationTargetUrl(current.batch.targetUrl);
      const resolvedCanary = resolveAuthenticatedPlacementCanary({
        analysis: current.analysis,
        draftSchema: current.draftSchema,
        siteUrl: current.site.url
      });
      if (!resolvedCanary) {
        await updateSitePreparationPlacementTx(tx, current.id, {
          status: "needs_operator_input",
          placementType: resolveSitePreparationPlacementType(current.analysis, input.placementType),
          confirmedByOperator: true,
          placementWriteConfirmed: true,
          termsAccepted: true,
          confirmedAt: new Date().toISOString(),
          idempotencyKey,
          blockerCode: "unsupported_surface",
          blockerDetails: "Candidate lacks exact authenticated selectors or a supported content adapter.",
          nextAction: "Run authenticated discovery or repair the adapter before placement."
        });
        return;
      }
      const schemaIssues = validateScenarioSchema(resolvedCanary.schema);
      if (schemaIssues.length) throw new BadRequestException(`Authenticated placement schema is unsafe: ${schemaIssues.join("; ")}`);
      const duplicate = await findVerifiedSitePreparationPlacementTx(tx, {
        siteId,
        targetUrl,
        anchor: current.batch.anchor
      });
      if (duplicate) {
        const duplicateSourceJob = await tx.job.findUnique({
          where: { id: duplicate.jobId },
          include: { placement: true, targetLink: true }
        });
        const duplicateFailure = sitePreparationPromotionEvidenceFailure({
          candidateId: current.id,
          requestedTests: current.requestedTests,
          passedTests: current.passedTests,
          failedTests: current.failedTests,
          manualReviewTests: current.manualReviewTests,
          site: current.site,
          scenario: current.scenario,
          batch: current.batch,
          placement: {
            version: 1,
            status: "ready_for_promotion",
            placementType: placementTypeFromCanaryMode(resolvedCanary.canaryMode, current.analysis, input.placementType),
            confirmedByOperator: true,
            placementWriteConfirmed: true,
            termsAccepted: true,
            placementJobId: duplicate.jobId,
            smokeJobId: duplicate.jobId,
            publicLinkClass: duplicate.publicLinkClass
          },
          evidenceJob: duplicateSourceJob
        });
        const duplicateHasCoherentEvidence = duplicateFailure === null;
        await updateSitePreparationPlacementTx(tx, current.id, {
          status: duplicateHasCoherentEvidence ? "ready_for_promotion" : "needs_operator_input",
          placementType: placementTypeFromCanaryMode(resolvedCanary.canaryMode, current.analysis, input.placementType),
          confirmedByOperator: true,
          placementWriteConfirmed: true,
          termsAccepted: true,
          confirmedAt: new Date().toISOString(),
          idempotencyKey,
          placementJobId: duplicate.jobId,
          smokeJobId: duplicate.jobId,
          placedUrl: duplicate.placedUrl,
          publicLinkClass: duplicate.publicLinkClass,
          verificationStatus: "verified_public",
          blockerCode: duplicateHasCoherentEvidence ? null : "existing_placement_evidence_not_coherent",
          blockerDetails: duplicateHasCoherentEvidence
            ? null
            : `A verified Placement exists for this target, but promotion evidence is not coherent: ${duplicateFailure}`,
          nextAction: duplicateHasCoherentEvidence
            ? "Existing verified placement evidence matches this target and smoke chain; operator can promote without another publication."
            : "No duplicate publication was queued. Review existing evidence or run a fresh confirmed placement before promotion."
        });
        return;
      }
      const registrationJob = await findSuccessfulRegistrationJobTx(tx, current.id);
      if (!registrationJob?.emailAccountId) throw new BadRequestException("No completed registration account is available for authenticated placement");
      const latest = await tx.siteScenario.findFirst({
        where: { siteId },
        orderBy: { version: "desc" },
        select: { version: true }
      });
      const now = new Date();
      const scenario = await tx.siteScenario.create({
        data: {
          siteId,
          version: (latest?.version ?? 0) + 1,
          status: "candidate",
          schema: jsonValue(withAuthenticatedPlacementSiteClaim(
            withAuthenticatedPlacementCanaryMode(resolvedCanary.schema, resolvedCanary.canaryMode),
            { status: current.site.status, updatedAt: current.site.updatedAt }
          )),
          notes: "Site preparation authenticated placement canary. One operator-confirmed test placement; active requires separate promotion."
        },
        include: { site: true }
      });
      const description = buildSitePreparationPlacementDescription(current.domain, current.batch.description);
      const smoke = await createScenarioSmokeJob(tx, scenario, {
        targetUrl,
        anchor: current.batch.anchor ?? undefined,
        description,
        timeoutSeconds: 180,
        maxAttempts: 1,
        projectNumber: `SITE-PREP-PLACE-${current.domain.replace(/[^a-z0-9]+/gi, "-").slice(0, 30)}-${Date.now()}`,
        siteIntakeCandidateId: current.id,
        authenticatedPlacementCandidateId: current.id,
        reuseEmailAccountId: registrationJob.emailAccountId
      });
      const placementType = placementTypeFromCanaryMode(resolvedCanary.canaryMode, current.analysis, input.placementType);
      const selectedSurfaceCandidateId = typeof resolvedCanary.schema.placementSurfaceCandidateId === "string"
        ? resolvedCanary.schema.placementSurfaceCandidateId
        : null;
      const analysis = withSiteCandidateAdmissionMetadata(
        withSitePreparationPlacementMetadata(current.analysis as Record<string, unknown>, {
          status: "placement_queued",
          placementType,
          selectedSurfaceCandidateId,
          confirmedByOperator: true,
          placementWriteConfirmed: true,
          termsAccepted: true,
          confirmedAt: now.toISOString(),
          idempotencyKey,
          placementJobId: smoke.job.id,
          smokeJobId: smoke.job.id,
          projectId: smoke.project.id,
          scenarioId: scenario.id,
          targetUrl,
          anchor: current.batch.anchor ?? null,
          description,
          canaryMode: resolvedCanary.canaryMode,
          attemptCount: Math.max(1, (placement?.attemptCount ?? 0) + 1),
          startedAt: now.toISOString(),
          nextAction: "One operator-confirmed placement job queued. Public verification and operator promotion are still required."
        }),
        { siteUrl: current.url, scenarioSchema: scenario.schema }
      );
      await tx.siteIntakeCandidate.update({
        where: { id: current.id },
        data: {
          scenarioId: scenario.id,
          status: "testing",
          testStatus: "not_started",
          requestedTests: 1,
          queuedTests: 1,
          passedTests: 0,
          failedTests: 0,
          manualReviewTests: 0,
          jobIds: { push: smoke.job.id },
          analysis: jsonValue(analysis),
          draftSchema: jsonValue(scenario.schema),
          reason: "Site preparation placement queued after explicit operator confirmation; promotion remains separate."
        }
      });
      queuedJobId = smoke.job.id;
    });

    if (queuedJobId) await this.queue.addPlacementJob(queuedJobId, { priority: 40 });
    return this.getSitePreparationViewForSite(siteId);
  }

  private async resolveRegistrationCaptchaPlan(
    candidate: Awaited<ReturnType<SitesService["findSitePreparationCandidateForSite"]>>,
    input: { captchaSolveConfirmed: boolean; providerSelection: CaptchaProviderSelection },
    config: SitePreparationRegistrationConfig
  ): Promise<{
    requiresCaptcha: boolean;
    enabled: boolean;
    provider?: CaptchaProviderId;
    providerSelection?: CaptchaProviderSelection;
    fallbackEnabled?: boolean;
    captchaType?: string | null;
    status?: SitePreparationRegistrationState["status"];
    blockerCode?: string;
    blockerDetails?: string;
  }> {
    const requiresCaptcha = registrationProbeRequiresCaptcha({
      analysis: candidate.analysis,
      site: { requiresCaptcha: candidate.site?.requiresCaptcha === true }
    });
    let plannedSchema: unknown = candidate.scenario?.schema ?? candidate.draftSchema;
    try {
      plannedSchema = buildCurrentRegistrationProbeSchema(candidate.analysis, plannedSchema);
    } catch {
      // Readiness remains fail-closed below when no exact kind can be read.
    }
    if (isSortableBoardActivationRecoveryAdapter(stringValue(readRecord(plannedSchema)?.registrationAdapter))) {
      return { requiresCaptcha, enabled: false, captchaType: null };
    }
    const requirements = requiresCaptcha
      ? resolveCaptchaRequirements(plannedSchema, candidate.analysis)
      : { kinds: [] as CaptchaChallengeKind[], unknown: false };
    const captchaType = requiresCaptcha
      ? requirements.kinds.length > 0 ? requirements.kinds.join(",") : "unknown"
      : null;
    if (!requiresCaptcha) return { requiresCaptcha: false, enabled: false, captchaType };
    if (!input.captchaSolveConfirmed) {
      return {
        requiresCaptcha: true,
        enabled: false,
        providerSelection: input.providerSelection,
        captchaType,
        status: "captcha_approval_required",
        blockerCode: "captcha_approval_required",
        blockerDetails: "CAPTCHA is present; paid CAPTCHA solving requires explicit operator approval."
      };
    }
    if (!config.captchaEnabled) {
      return {
        requiresCaptcha: true,
        enabled: false,
        providerSelection: input.providerSelection,
        captchaType,
        status: "captcha_detected_provider_disabled",
        blockerCode: "captcha_disabled",
        blockerDetails: "CAPTCHA provider execution is disabled by the initial-cohort safety policy."
      };
    }
    if (config.maxCostUsd <= 0 || config.dailyBudgetUsd <= 0) {
      return {
        requiresCaptcha: true,
        enabled: false,
        providerSelection: input.providerSelection,
        captchaType,
        status: "captcha_budget_exceeded",
        blockerCode: "captcha_budget_exceeded",
        blockerDetails: "CAPTCHA budget is not configured with a positive bounded value."
      };
    }
    if (requirements.unknown || requirements.kinds.length === 0) {
      return {
        requiresCaptcha: true,
        enabled: false,
        providerSelection: input.providerSelection,
        captchaType,
        status: "needs_operator_input",
        blockerCode: "captcha_kind_unknown",
        blockerDetails: "An exact CAPTCHA kind is required before provider readiness can be claimed or a paid solve can be queued."
      };
    }
    const decision = selectSitePreparationCaptchaProvider(
      await checkCaptchaProviders(captchaConfigFromEnv()),
      input.providerSelection,
      config.captchaFallbackEnabled,
      requirements.kinds
    );
    if (!decision.enabled || !decision.provider) {
      return {
        requiresCaptcha: true,
        enabled: false,
        providerSelection: input.providerSelection,
        captchaType,
        status: "captcha_failed",
        blockerCode: "captcha_provider_unavailable",
        blockerDetails: decision.reason
      };
    }
    return {
      requiresCaptcha: true,
      enabled: true,
      provider: decision.provider,
      providerSelection: input.providerSelection,
      fallbackEnabled: decision.fallbackEnabled,
      captchaType,
      status: "captcha_ready"
    };
  }

  private async updateSitePreparationRegistration(candidateId: string, patch: Partial<SitePreparationRegistrationState>) {
    const candidate = await this.prisma.siteIntakeCandidate.findUnique({ where: { id: candidateId }, select: { analysis: true } });
    if (!candidate) return;
    await this.prisma.siteIntakeCandidate.update({
      where: { id: candidateId },
      data: {
        analysis: jsonValue(withSitePreparationRegistrationMetadata(readRecord(candidate.analysis) ?? {}, patch))
      }
    });
  }

  private async updateSitePreparationPlacement(candidateId: string, patch: Partial<SitePreparationPlacementState>) {
    const candidate = await this.prisma.siteIntakeCandidate.findUnique({ where: { id: candidateId }, select: { analysis: true } });
    if (!candidate) return;
    await this.prisma.siteIntakeCandidate.update({
      where: { id: candidateId },
      data: {
        analysis: jsonValue(withSitePreparationPlacementMetadata(readRecord(candidate.analysis) ?? {}, patch))
      }
    });
  }

  private async findSitePreparationCandidateForSite(siteId: string) {
    const candidates = await this.prisma.siteIntakeCandidate.findMany({
      where: { siteId },
      orderBy: { updatedAt: "desc" },
      take: 25,
      include: {
        batch: { select: { targetUrl: true, anchor: true, description: true } },
        site: { select: { id: true, domain: true, url: true, status: true, automationAllowed: true, requiresCaptcha: true, permissionSource: true, notes: true, publicLinkClass: true, publicLinkReason: true, publicLinkVerifiedAt: true, publicLinkSourceJobId: true, updatedAt: true } },
        scenario: { select: { id: true, version: true, status: true, schema: true, lastSmokeStatus: true, lastSmokeJobId: true, lastSmokeAt: true, lastSmokeMessage: true } }
      }
    });
    const candidate = candidates.find((item) => Boolean(readRecord(item.analysis)?.sitePreparation)) ?? candidates[0];
    if (!candidate) throw new NotFoundException("Site preparation candidate not found");
    return candidate;
  }

  private async resolveSitePreparationRegistrationRuntime(candidate: {
    id: string;
    analysis: unknown;
  }) {
    const registration = readSitePreparationRegistration(candidate.analysis);
    const activeJob = await this.findActiveRegistrationJob(candidate.id, registration?.jobId);
    const activeEmail = activeJob?.emailAccountId
      ? await this.prisma.emailAccount.findUnique({
          where: { id: activeJob.emailAccountId },
          select: { email: true }
        })
      : null;
    const availableEmail = activeJob
      ? null
      : await this.prisma.emailAccount.findFirst({
          where: { status: "available", secretRef: { not: null } },
          orderBy: { updatedAt: "asc" },
          select: { email: true }
        });
    return {
      availableEmailAccountMasked: availableEmail ? maskEmailAddress(availableEmail.email) : null,
      activeJob: activeJob
        ? {
            id: activeJob.id,
            projectId: activeJob.projectId,
            status: activeJob.status,
            attempt: activeJob.attempt,
            startedAt: activeJob.startedAt,
            finishedAt: activeJob.finishedAt,
            emailAccountMasked: activeEmail ? maskEmailAddress(activeEmail.email) : null
          }
        : null
    };
  }

  private findActiveRegistrationJob(candidateId: string, jobId?: string | null) {
    return this.prisma.job.findFirst({
      where: registrationJobWhere(candidateId, jobId, [JobStatus.queued, JobStatus.running, JobStatus.retrying]),
      orderBy: { createdAt: "desc" },
      select: {
        id: true,
        projectId: true,
        status: true,
        attempt: true,
        emailAccountId: true,
        startedAt: true,
        finishedAt: true
      }
    });
  }

  private findActiveSitePreparationJob(
    candidateId: string,
    token: "authenticated_mapping" | "authenticated_placement",
    jobId?: string | null
  ) {
    return this.prisma.job.findFirst({
      where: sitePreparationJobWhere(candidateId, token, jobId, [JobStatus.queued, JobStatus.running, JobStatus.retrying]),
      orderBy: { createdAt: "desc" },
      select: {
        id: true,
        projectId: true,
        status: true,
        attempt: true,
        startedAt: true,
        finishedAt: true
      }
    });
  }

  private async resolveSitePreparationPlacementRuntime(candidate: {
    id: string;
    analysis: unknown;
    site?: { publicLinkSourceJobId?: string | null } | null;
  }) {
    const placement = readSitePreparationPlacement(candidate.analysis);
    const usesPersistedProfileEvidence = placementUsesPersistedProfileEvidence({
      policy: readPlacementSuccessPolicy(),
      placementOutcome: placement?.placementOutcome,
      fallbackUsed: placement?.fallbackUsed,
      placementPersistenceStatus: placement?.placementPersistenceStatus,
      publicVisibilityStatus: placement?.publicVisibilityStatus
    });
    const promotionEvidenceJobId = usesPersistedProfileEvidence
      ? placement?.smokeJobId ?? placement?.placementJobId ?? candidate.site?.publicLinkSourceJobId ?? null
      : candidate.site?.publicLinkSourceJobId ?? placement?.smokeJobId ?? placement?.placementJobId ?? null;
    const [activeDiscoveryJob, activePlacementJob, latestPlacement, promotionEvidenceJob] = await Promise.all([
      this.findActiveSitePreparationJob(candidate.id, "authenticated_mapping", placement?.discoveryJobId),
      this.findActiveSitePreparationJob(candidate.id, "authenticated_placement", placement?.placementJobId),
      placement?.placementJobId
        ? this.prisma.placement.findUnique({
            where: { jobId: placement.placementJobId },
            select: {
              jobId: true,
              placedUrl: true,
              status: true,
              publicLinkClass: true,
              publicLinkReason: true,
              publicLinkVerifiedAt: true
            }
          })
        : Promise.resolve(null),
      promotionEvidenceJobId
        ? this.prisma.job.findUnique({
            where: { id: promotionEvidenceJobId },
            include: { placement: true, targetLink: true }
          })
        : Promise.resolve(null)
    ]);
    return {
      activeDiscoveryJob,
      activePlacementJob,
      latestPlacement,
      promotionEvidenceJob
    };
  }

  private async runSitePreparationBrowserFallback(candidateId: string, metadata: SitePreparationMetadata, reasons: string[]) {
    const candidate = await this.prisma.siteIntakeCandidate.findUnique({
      where: { id: candidateId },
      include: {
        site: { select: { id: true, url: true, status: true, notes: true, requiresCaptcha: true } },
        scenario: { select: { id: true, status: true, schema: true } }
      }
    });
    if (!candidate?.site || !candidate.scenario) return;
    const runtime = readLearningPreflightRuntimeConfig();
    if (!runtime.useBrowser) {
      await this.recordSitePreparationBrowserFallbackStatus(candidate.id, {
        ...metadata,
        browserFallback: {
          status: "skipped",
          reason: "BROWSER_EXECUTION_ENABLED=false",
          checkedAt: new Date().toISOString()
        }
      });
      return;
    }

    let analyzer: Awaited<ReturnType<typeof createBrowserSiteIntakeAnalyzer>> | undefined;
    try {
      analyzer = await createBrowserSiteIntakeAnalyzer({
        timeoutMs: runtime.timeoutMs,
        settleMs: runtime.settleMs,
        maxEntryLinksToFetch: runtime.maxEntryLinksToFetch,
        followAgreementForms: false,
        revealSignupModals: runtime.revealSignupModals,
        strictGetOnly: true,
        maxHtmlBytes: runtime.maxHtmlBytes,
        artifacts: {
          enabled: true,
          prefix: `site-preparation-${candidate.id}`,
          screenshot: true,
          trace: true
        }
      });
      const fresh = await analyzer.analyze(candidate.url);
      const probe = classifyLearningPreflight(fresh.analysis);
      const merged = mergeSitePreparationBrowserAnalysis(candidate.analysis, fresh, probe, metadata);
      const admissionAnalysis = withSiteCandidateAdmissionMetadata(merged.analysis, {
        siteUrl: candidate.url,
        scenarioSchema: merged.draftSchema,
        siteRequiresCaptcha: candidate.site.requiresCaptcha
      });
      const routing = deriveSiteCandidateRoute(admissionAnalysis);
      const candidateRequiresEmail = candidateAnalysisRequiresEmail(admissionAnalysis as unknown as SiteIntakeAnalysis);
      await this.prisma.$transaction(async (tx) => {
        await tx.siteIntakeCandidate.update({
          where: { id: candidate.id },
          data: {
            analysis: jsonValue(admissionAnalysis),
            draftSchema: jsonValue(merged.draftSchema),
            reason: buildCandidateRouteReason(routing, `Read-only browser fallback completed after: ${reasons.join(", ") || "static analysis fallback"}.`)
          }
        });
        if (candidate.scenario!.status !== "active") {
          await tx.siteScenario.update({
            where: { id: candidate.scenario!.id },
            data: {
              schema: jsonValue(merged.draftSchema),
              notes: buildCandidateRouteReason(routing, "Read-only browser fallback updated the draft scenario. Route must be reviewed before queueing tests.")
            }
          });
        }
        await tx.site.update({
          where: { id: candidate.site!.id },
          data: {
            requiresEmail: candidateRequiresEmail,
            notes: appendSiteNote(candidate.site!.notes, buildSiteRouteNote(routing, "Read-only browser fallback updated the candidate analysis."))
          }
        });
      });
    } catch (error) {
      await this.recordSitePreparationBrowserFallbackStatus(candidate.id, {
        ...metadata,
        browserFallback: {
          status: "failed",
          reason: sanitizePreparationBrowserError(error),
          checkedAt: new Date().toISOString()
        }
      });
    } finally {
      await analyzer?.close();
    }
  }

  private async recordSitePreparationBrowserFallbackStatus(candidateId: string, metadata: SitePreparationMetadata) {
    const candidate = await this.prisma.siteIntakeCandidate.findUnique({
      where: { id: candidateId },
      select: { analysis: true }
    });
    if (!candidate) return;
    await this.prisma.siteIntakeCandidate.update({
      where: { id: candidateId },
      data: {
        analysis: jsonValue(withSitePreparationMetadata(readRecord(candidate.analysis) ?? {}, metadata))
      }
    });
  }

  async promoteSiteCandidate(candidateId: string) {
    const candidate = await this.prisma.siteIntakeCandidate.findUnique({
      where: { id: candidateId },
      include: { site: true, scenario: true }
    });
    if (!candidate) throw new NotFoundException("Site candidate not found");
    if (!candidate.site || !candidate.scenario) throw new BadRequestException("Candidate does not have a draft site scenario");
    const candidateSite = candidate.site;
    const candidateScenario = candidate.scenario;
    if (candidate.passedTests < candidate.requestedTests || candidate.failedTests > 0 || candidate.manualReviewTests > 0) {
      throw new BadRequestException("Candidate must pass all requested tests before promotion");
    }
    if (candidateScenario.lastSmokeStatus !== "succeeded") {
      throw new BadRequestException("Latest candidate smoke status must be succeeded before promotion");
    }

    return this.prisma.$transaction(async (tx) => {
      const promoted = await promotePassedSmokeScenario(tx, {
        ...candidateScenario,
        site: candidateSite
      });
      const updatedCandidate = await tx.siteIntakeCandidate.update({
        where: { id: candidate.id },
        data: {
          status: "promoted",
          testStatus: "passed",
          reason: "Promoted by operator after MVP4 candidate tests."
        }
      });
      return { ...promoted, candidate: updatedCandidate };
    });
  }

  private async assertSiteHasPassedSmoke(siteId: string) {
    const scenario = await this.prisma.siteScenario.findFirst({
      where: { siteId, status: "active", lastSmokeStatus: "succeeded" },
      orderBy: [{ version: "desc" }, { updatedAt: "desc" }]
    });
    if (!scenario) {
      throw new BadRequestException("Site must have an active scenario with a passed smoke test before activation");
    }
  }
}

export function assertOperatorSiteStatusTransition(current: SiteStatus, requested?: SiteStatus) {
  if (!requested) return;
  if (requested === "placement_only") {
    throw new BadRequestException("placement_only can only be assigned from verified public-link evidence");
  }
}

export function assertOperatorSiteMutationTarget(site: { domain?: string | null; url?: string | null; notes?: string | null; permissionSource?: string | null }, requested?: SiteStatus) {
  if (requested === "broken" && isInternalHarnessSite(site)) {
    throw new BadRequestException("Internal test harness sites cannot be marked as non-working from the operator UI");
  }
}

export function assertUsableSiteActivation(publicLinkClass: string | null) {
  if (!["strict_dofollow", "public_nofollow", "non_indexable"].includes(publicLinkClass ?? "")) {
    throw new BadRequestException("Site cannot become active without verified publicly visible link evidence");
  }
}

/** @deprecated Use assertUsableSiteActivation. */
export const assertStrictSiteActivation = assertUsableSiteActivation;

interface SitePreparationRegistrationConfig {
  captchaEnabled: boolean;
  maxAttempts: number;
  captchaFallbackEnabled: boolean;
  maxCostUsd: number;
  dailyBudgetUsd: number;
}

type SitePreparationRegistrationCandidate = NonNullable<Awaited<ReturnType<typeof findSitePreparationCandidateForSiteTx>>>;

interface SitePreparationCandidateSnapshot {
  candidateId: string;
  batchId: string;
  siteId: string;
}

function sitePreparationCandidateSnapshot(
  candidate: { id: string; batchId: string; siteId?: string | null; site?: { id: string } | null },
  requestedSiteId: string
): SitePreparationCandidateSnapshot {
  if (!candidate.site || candidate.site.id !== requestedSiteId || candidate.siteId !== requestedSiteId) {
    throw new BadRequestException("Site preparation candidate identity does not match the requested Site");
  }
  return { candidateId: candidate.id, batchId: candidate.batchId, siteId: requestedSiteId };
}

async function lockSitePreparationRegistrationTx(tx: Prisma.TransactionClient, siteId: string) {
  if (typeof tx.$executeRaw !== "function") return;
  await tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${`site-preparation-registration:${siteId}`}))`);
}

async function lockSitePreparationCandidateSnapshotTx(
  tx: Prisma.TransactionClient,
  snapshot: SitePreparationCandidateSnapshot
) {
  if (typeof tx.$queryRaw !== "function") return;
  await tx.$queryRaw(Prisma.sql`SELECT "id" FROM "SiteIntakeBatch" WHERE "id" = ${snapshot.batchId} FOR UPDATE`);
  await tx.$queryRaw(Prisma.sql`SELECT "id" FROM "SiteIntakeCandidate" WHERE "id" = ${snapshot.candidateId} FOR UPDATE`);
}

async function lockAndResolveSitePreparationCandidateSnapshotTx(
  tx: Prisma.TransactionClient,
  snapshot: SitePreparationCandidateSnapshot
) {
  await lockSiteRegistrationAttemptTx(tx, snapshot.siteId);
  await lockSitePreparationRegistrationTx(tx, snapshot.siteId);
  await lockSitePreparationCandidateSnapshotTx(tx, snapshot);
  const current = await findSitePreparationCandidateForSiteTx(tx, snapshot.siteId);
  if (!current) throw new NotFoundException("Site preparation candidate not found");
  if (
    current.id !== snapshot.candidateId ||
    current.batchId !== snapshot.batchId ||
    current.batch?.id !== snapshot.batchId ||
    current.siteId !== snapshot.siteId ||
    current.site?.id !== snapshot.siteId
  ) {
    throw new BadRequestException(
      "Site preparation candidate or batch changed after confirmation started; run POST /sites/prepare without siteId or candidateId to create a new isolated preparation batch"
    );
  }
  const batchCandidateCount = await tx.siteIntakeCandidate.count({
    where: { batchId: snapshot.batchId }
  });
  if (batchCandidateCount !== 1) {
    throw new BadRequestException(
      "Registration confirmation is allowed only for an isolated single-candidate batch; run POST /sites/prepare without siteId or candidateId"
    );
  }
  return current;
}

async function findSitePreparationCandidateForSiteTx(tx: Prisma.TransactionClient, siteId: string) {
  const candidates = await tx.siteIntakeCandidate.findMany({
    where: { siteId },
    orderBy: { updatedAt: "desc" },
    take: 25,
    include: {
      batch: true,
      site: true,
      scenario: true
    }
  });
  return candidates.find((item) => Boolean(readRecord(item.analysis)?.sitePreparation)) ?? candidates[0] ?? null;
}

async function findActiveRegistrationJobTx(
  tx: Prisma.TransactionClient,
  candidateId: string,
  jobId?: string | null
) {
  return tx.job.findFirst({
    where: registrationJobWhere(candidateId, jobId, [JobStatus.queued, JobStatus.running, JobStatus.retrying]),
    orderBy: { createdAt: "desc" },
    select: {
      id: true,
      projectId: true,
      sitePermissionEvidenceId: true,
      status: true,
      attempt: true
    }
  });
}

async function createSitePreparationRegistrationReplayAuditTx(
  tx: Prisma.TransactionClient,
  input: {
    current: SitePreparationRegistrationCandidate;
    registration: SitePreparationRegistrationState | null;
    activeJob: {
      id: string;
      projectId: string;
      sitePermissionEvidenceId: string | null;
      status: string;
      attempt: number;
    };
    requestedByUserId: string;
    requestedIdempotencyKey: string;
    requestedTermsReference: string;
    retry: boolean;
  }
) {
  await tx.auditEvent.create({
    data: {
      userId: input.requestedByUserId,
      action: "site.preparation.registration_confirmation_replayed",
      entity: "site_intake_candidate",
      entityId: input.current.id,
      metadata: {
        actorUserId: input.requestedByUserId,
        siteId: input.current.siteId,
        candidateId: input.current.id,
        batchId: input.current.batchId,
        requestedOperation: input.retry ? "retry" : "confirm",
        requestedIdempotencyKey: input.requestedIdempotencyKey,
        requestedTermsReference: input.requestedTermsReference,
        originalConfirmedByUserId: input.registration?.confirmedByUserId ?? null,
        originalIdempotencyKey: input.registration?.idempotencyKey ?? null,
        originalTermsReference: input.registration?.termsReference ?? null,
        jobId: input.activeJob.id,
        projectId: input.activeJob.projectId || input.registration?.projectId || null,
        permissionEvidenceId: input.activeJob.sitePermissionEvidenceId,
        jobStatus: input.activeJob.status,
        jobAttempt: input.activeJob.attempt,
        stateMutation: false,
        externalMutationCreated: false,
        secretMaterialIncluded: false
      } as Prisma.InputJsonValue
    }
  });
}

function registrationJobWhere(candidateId: string, jobId: string | null | undefined, statuses?: JobStatus[]): Prisma.JobWhereInput {
  const or = [
    { selectionReason: { contains: `registration_probe:${candidateId}` } },
    ...(jobId ? [{ id: jobId }] : [])
  ];
  return {
    OR: or,
    ...(statuses ? { status: { in: statuses } } : {})
  };
}

async function updateSitePreparationRegistrationTx(
  tx: Prisma.TransactionClient,
  candidateId: string,
  patch: Partial<SitePreparationRegistrationState>
) {
  const candidate = await tx.siteIntakeCandidate.findUnique({ where: { id: candidateId }, select: { analysis: true } });
  if (!candidate) return;
  await tx.siteIntakeCandidate.update({
    where: { id: candidateId },
    data: {
      analysis: jsonValue(withSitePreparationRegistrationMetadata(readRecord(candidate.analysis) ?? {}, patch))
    }
  });
}

async function updateSitePreparationPlacementTx(
  tx: Prisma.TransactionClient,
  candidateId: string,
  patch: Partial<SitePreparationPlacementState>
) {
  const candidate = await tx.siteIntakeCandidate.findUnique({ where: { id: candidateId }, select: { analysis: true } });
  if (!candidate) return;
  await tx.siteIntakeCandidate.update({
    where: { id: candidateId },
    data: {
      analysis: jsonValue(withSitePreparationPlacementMetadata(readRecord(candidate.analysis) ?? {}, patch))
    }
  });
}

async function lockSitePreparationPlacementTx(tx: Prisma.TransactionClient, siteId: string) {
  if (typeof tx.$executeRaw !== "function") return;
  await tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${`site-preparation-placement:${siteId}`}))`);
}

async function findActiveSitePreparationJobTx(
  tx: Prisma.TransactionClient,
  candidateId: string,
  token: "authenticated_mapping" | "authenticated_placement",
  jobId?: string | null
) {
  return tx.job.findFirst({
    where: sitePreparationJobWhere(candidateId, token, jobId, [JobStatus.queued, JobStatus.running, JobStatus.retrying]),
    orderBy: { createdAt: "desc" },
    select: { id: true, projectId: true, status: true, attempt: true }
  });
}

function sitePreparationJobWhere(
  candidateId: string,
  token: "authenticated_mapping" | "authenticated_placement",
  jobId: string | null | undefined,
  statuses?: JobStatus[]
): Prisma.JobWhereInput {
  return {
    OR: [
      { selectionReason: { contains: `${token}:${candidateId}` } },
      ...(jobId ? [{ id: jobId }] : [])
    ],
    ...(statuses ? { status: { in: statuses } } : {})
  };
}

function isCompletedSitePreparationDiscoveryState(status: SitePreparationPlacementStatus | undefined) {
  return status === "waiting_for_placement_confirmation" ||
    status === "placement_ready" ||
    status === "ready_for_promotion" ||
    status === "active";
}

function hasObservedAuthenticatedPlacementSurface(analysis: unknown) {
  return readRecord(readRecord(analysis)?.authenticatedPlacementMap)?.status === "selectors_observed";
}

function shouldRefreshObservedAuthenticatedPlacementSurface(
  analysis: unknown,
  placement: SitePreparationPlacementState | null
) {
  return shouldRefreshUnsupportedObservedPlacementSurface(analysis, placement) ||
    shouldRetryTransientAuthenticatedDiscoveryFailure(analysis, placement) ||
    shouldRefreshStaleCommentsAPrivateProfileSurface(analysis, placement);
}

function shouldRefreshUnsupportedObservedPlacementSurface(
  analysis: unknown,
  placement: SitePreparationPlacementState | null
) {
  return placement?.status === "needs_operator_input" &&
    placement.blockerCode === "unsupported_surface" &&
    hasObservedAuthenticatedPlacementSurface(analysis) &&
    !hasObservedOwnPublicProfileUrl(analysis);
}

function shouldRetryTransientAuthenticatedDiscoveryFailure(
  analysis: unknown,
  placement: SitePreparationPlacementState | null
) {
  return placement?.status === "needs_operator_input" &&
    hasObservedAuthenticatedPlacementSurface(analysis) &&
    !placement.placementJobId &&
    !placement.smokeJobId &&
    isTransientAuthenticatedDiscoveryBlocker(placement.blockerCode, placement.blockerDetails);
}

function shouldRefreshStaleCommentsAPrivateProfileSurface(
  analysis: unknown,
  placement: SitePreparationPlacementState | null
) {
  return placement?.status === "waiting_for_placement_confirmation" &&
    hasObservedAuthenticatedPlacementSurface(analysis) &&
    !placement.placementJobId &&
    !placement.smokeJobId &&
    isExactCommentsASitePreparationAnalysis(analysis) &&
    isCommentsAPrivateHomeUrl(placement.publicUrlPattern) &&
    hasObservedOwnPublicProfileUrl(analysis);
}

function isExactCommentsASitePreparationAnalysis(analysis: unknown) {
  const registrationMap = readRecord(readRecord(analysis)?.registrationMap);
  const fields = readRecord(registrationMap?.fields);
  const submit = readRecord(registrationMap?.submit);
  const contract = readRecord(registrationMap?.genericExactRegistration);
  return registrationMap?.mode === "registration" &&
    stringValue(registrationMap?.registrationUrl) === "https://comments-fixture-a.example/profile/signup/" &&
    stringValue(readRecord(fields?.username)?.selector) === "input[name='display_name']" &&
    stringValue(readRecord(fields?.email)?.selector) === "input[name='email']" &&
    stringValue(readRecord(fields?.password)?.selector) === "input[name='password']" &&
    submit?.selector === "#signup-button" &&
    contract?.kind === "generic_exact_registration_token_captcha_v2";
}

function isCommentsAPrivateHomeUrl(input: string | null | undefined) {
  const raw = input?.trim();
  if (!raw) return false;
  try {
    const url = new URL(raw);
    return url.protocol === "https:" &&
      url.hostname.toLowerCase() === "comments-fixture-a.example" &&
      url.pathname.toLowerCase().startsWith("/home/");
  } catch {
    return false;
  }
}

const TRANSIENT_AUTHENTICATED_DISCOVERY_BLOCKER_CODES = new Set([
  "worker_unhandled",
  "artifact_write_failed",
  "artifact_write_error",
  "artifact_write_failure",
  "artifact_permission_denied",
  "artifact_fs_error"
]);

function isTransientAuthenticatedDiscoveryBlocker(blockerCode?: string | null, blockerDetails?: string | null) {
  const code = blockerCode?.trim().toLowerCase();
  if (!code) return false;
  if (TRANSIENT_AUTHENTICATED_DISCOVERY_BLOCKER_CODES.has(code)) return true;
  if (code.startsWith("artifact_") && /(write|permission|mkdir|fs)/i.test(code)) return true;
  const details = blockerDetails?.trim();
  return code === "worker_unhandled" && Boolean(details && /\b(?:EACCES|permission denied|mkdir|artifact)\b/i.test(details));
}

function hasObservedOwnPublicProfileUrl(analysis: unknown) {
  const root = readRecord(analysis);
  const registrationProbe = readRecord(root?.registrationProbe);
  const username = stringValue(registrationProbe?.assignedUsername)?.toLowerCase();
  if (!username) return false;
  const registrationEvidence = readRecord(registrationProbe?.evidence);
  const authenticatedMapping = readRecord(root?.authenticatedMapping);
  const authenticatedMappingEvidence = readRecord(authenticatedMapping?.evidence);
  const placementMap = readRecord(root?.authenticatedPlacementMap);
  const baseUrl = stringValue(placementMap?.profileUrl) ??
    stringValue(authenticatedMappingEvidence?.url) ??
    stringValue(registrationProbe?.profileUrl) ??
    stringValue(registrationEvidence?.url);
  if (!baseUrl) return false;
  let base: URL;
  try {
    base = new URL(baseUrl);
  } catch {
    return false;
  }
  const navigation = [
    ...readArray(registrationEvidence?.navigation),
    ...readArray(authenticatedMappingEvidence?.navigation),
    ...readArray(placementMap?.navigation)
  ];
  return navigation.some((entry) => {
    const href = stringValue(readRecord(entry)?.href);
    if (!href) return false;
    try {
      const observed = new URL(href, base);
      const segments = observed.pathname
        .split("/")
        .map((segment) => decodeURIComponent(segment).toLowerCase())
        .filter(Boolean);
      return observed.hostname.toLowerCase() === base.hostname.toLowerCase() && segments.includes(username);
    } catch {
      return false;
    }
  });
}

async function findSuccessfulRegistrationJobTx(tx: Prisma.TransactionClient, candidateId: string) {
  return tx.job.findFirst({
    where: {
      status: "succeeded",
      emailAccountId: { not: null },
      selectionReason: { contains: `registration_probe:${candidateId}` }
    },
    orderBy: { finishedAt: "desc" },
    select: { id: true, emailAccountId: true }
  });
}

async function validateSitePreparationDiscoveryReadinessTx(
  tx: Prisma.TransactionClient,
  candidate: SitePreparationRegistrationCandidate
): Promise<{ blockerCode?: string; blockerDetails?: string }> {
  const registration = readSitePreparationRegistration(candidate.analysis);
  if (!["account_ready", "placement_discovery_ready"].includes(registration?.status ?? "")) {
    return { blockerCode: "account_not_ready", blockerDetails: "Registration must reach account_ready before authenticated discovery." };
  }
  if (!candidate.site || !candidate.scenario) {
    return { blockerCode: "missing_site_or_scenario", blockerDetails: "Site and Scenario linkage are required." };
  }
  const terminal = terminalRegistrationBlocker(readRecord(candidate.analysis));
  if (terminal) return { blockerCode: terminal, blockerDetails: `Terminal policy blocker remains: ${terminal}` };
  const registrationJob = await findSuccessfulRegistrationJobTx(tx, candidate.id);
  if (!registrationJob?.emailAccountId) {
    return { blockerCode: "registration_account_missing", blockerDetails: "No succeeded registration job with reusable account identity was found." };
  }
  return {};
}

async function validateSitePreparationPlacementReadinessTx(
  tx: Prisma.TransactionClient,
  candidate: SitePreparationRegistrationCandidate
): Promise<{ blockerCode?: string; blockerDetails?: string }> {
  const discovery = await validateSitePreparationDiscoveryReadinessTx(tx, candidate);
  if (discovery.blockerCode) return discovery;
  const placement = readSitePreparationPlacement(candidate.analysis);
  const placementMap = readRecord(readRecord(candidate.analysis)?.authenticatedPlacementMap);
  if (!placementMap && placement?.status !== "waiting_for_placement_confirmation" && placement?.status !== "placement_ready") {
    return { blockerCode: "discovery_missing", blockerDetails: "Authenticated discovery must find a supported placement surface before publication." };
  }
  const compatibility = classifySurfaceValueSavedButNotPubliclyRendered(candidate.analysis, placement);
  const selectedSurface = operatorSelectedRunnablePlacementSurfaceCandidate(candidate.analysis);
  const surfaceDiscovery = discoverPlacementSurfaceCandidates({
    analysis: candidate.analysis,
    placement,
    candidateId: candidate.id,
    siteId: candidate.site?.id ?? null,
    sourceJobId: placement?.discoveryJobId ?? null
  });
  const hasSurfaceCandidates = surfaceDiscovery.candidates.some(isRunnableSurfaceCandidate) ||
    Boolean(placement?.selectedSurfaceCandidateId);
  if (compatibility && placement?.status === "placement_failed" && !selectedSurface) {
    return {
      blockerCode: compatibility.blockerCode,
      blockerDetails: `${compatibility.blockerDetails}. placementCapability=${compatibility.placementCapability}; new authenticated evidence, a revised placement contract, or operator override is required before retry.`
    };
  }
  if (placement?.status === "waiting_for_placement_confirmation" && hasSurfaceCandidates && !selectedSurface) {
    return {
      blockerCode: "placement_surface_not_selected",
      blockerDetails: "Select one active placement surface before confirming placement."
    };
  }
  if (candidate.site && siteMutationPermissionFailure(candidate.site)) {
    return { blockerCode: "site_permission_not_recorded", blockerDetails: SITE_MUTATION_PERMISSION_ERROR };
  }
  return {};
}

function resolveSitePreparationPlacementType(analysis: unknown, input?: PlacementTypeHint): PlacementTypeHint {
  if (input && input !== "auto") return input;
  const hint = normalizePlacementTypeHint(readRecord(readRecord(analysis)?.sitePreparation)?.placementTypeHint);
  if (hint !== "auto") return hint;
  const exampleUrl = stringValue(readRecord(readRecord(analysis)?.sitePreparation)?.exampleUrl);
  if (exampleUrl && /\/(?:forum|topic|thread|discussion)\b|\?(?:.*(?:topic|thread)_?id=)/i.test(exampleUrl)) return "forum";
  if (exampleUrl && /\/(?:post|posts|article|blog|story|entry)\b/i.test(exampleUrl)) return "article";
  if (exampleUrl && /\/(?:u|user|users|member|members|profile|author)\b|profile\.php/i.test(exampleUrl)) return "profile";
  return "auto";
}

function placementTypeFromCanaryMode(canaryMode: string, analysis: unknown, input?: PlacementTypeHint): PlacementTypeHint {
  const explicit = resolveSitePreparationPlacementType(analysis, input);
  if (explicit !== "auto") return explicit;
  if (["profile", "profile_social", "dle_profile", "mybb_profile"].includes(canaryMode)) return "profile";
  if (["read_blog_content", "writefreely_content"].includes(canaryMode)) return "article";
  if (["ossn_content", "wowonder_feed"].includes(canaryMode)) return "forum";
  return "auto";
}

function validateSitePreparationTargetUrl(input: string) {
  if (!isValidHttpUrl(input)) throw new BadRequestException("Prepared targetUrl must include http:// or https://");
  const url = new URL(input);
  const host = url.hostname.toLowerCase();
  if (!host || host === "localhost" || host.endsWith(".localhost") || host.endsWith(".invalid")) {
    throw new BadRequestException("Prepared targetUrl must be a public HTTP(S) URL");
  }
  return url.toString();
}

async function findVerifiedSitePreparationPlacementTx(
  tx: Prisma.TransactionClient,
  input: { siteId: string; targetUrl: string; anchor?: string | null }
) {
  return tx.placement.findFirst({
    where: {
      siteId: input.siteId,
      status: "succeeded",
      publicLinkClass: { in: ["strict_dofollow", "public_nofollow", "non_indexable"] },
      job: {
        targetLink: {
          url: input.targetUrl,
          anchor: input.anchor?.trim() || null
        }
      }
    },
    orderBy: { publicLinkVerifiedAt: "desc" },
    select: { jobId: true, placedUrl: true, publicLinkClass: true }
  });
}

function buildSitePreparationPlacementDescription(domain: string, sourceDescription?: string | null) {
  const source = sourceDescription?.trim();
  const marker = `VeriFlow verification test placement for ${domain}.`;
  return source ? `${marker} ${source}`.slice(0, 500) : `${marker} Safe one-time public evidence check.`;
}

function recordAuthenticatedDiscoveryQueued(existingAnalysis: unknown, jobId: string) {
  const analysis = readRecord(existingAnalysis) ?? {};
  const previousMapping = readRecord(analysis.authenticatedMapping) ?? {};
  return {
    ...analysis,
    authenticatedMapping: {
      ...previousMapping,
      version: 1,
      status: "queued",
      queuedAt: new Date().toISOString(),
      jobId,
      safety: "no_target_write_or_publication"
    }
  };
}

function sitePreparationRegistrationRequiresRetry(analysisValue: unknown) {
  const analysis = readRecord(analysisValue);
  const registrationProbe = readRecord(analysis?.registrationProbe);
  const registration = readSitePreparationRegistration(analysisValue);
  return registrationProbe?.status === "failed" || registration?.status === "registration_failed";
}

async function resolveSitePreparationRegistrationReadinessTx(
  tx: Prisma.TransactionClient,
  candidate: SitePreparationRegistrationCandidate,
  options: { allowCaptcha: boolean; retry: boolean }
) {
  const analysis = readRecord(candidate.analysis);
  const sitePreparation = readRecord(analysis?.sitePreparation);
  if (!sitePreparation) throw new BadRequestException("Site preparation metadata is missing; run POST /sites/prepare first");
  const browserFallbackStatus = stringValue(readRecord(sitePreparation.browserFallback)?.status);
  if (!["completed", "not_required"].includes(browserFallbackStatus ?? "")) {
    throw new BadRequestException("Browser/static discovery must finish before registration can be confirmed");
  }
  if (!candidate.site || !candidate.scenario) throw new BadRequestException("Site preparation is missing Site or Scenario linkage");
  const terminalBlocker = terminalRegistrationBlocker(analysis);
  if (terminalBlocker) throw new BadRequestException(`Registration requires operator input: ${terminalBlocker}`);

  const currentSchema = buildCurrentRegistrationProbeSchema(candidate.analysis, candidate.scenario.schema);
  const recovery = options.retry
    ? recoverGenericRegistrationRecipeForRetry({
        candidate: {
          id: candidate.id,
          siteId: candidate.siteId,
          analysis: candidate.analysis,
          scenario: candidate.scenario
        },
        currentSchema,
        previousJobs: await findPreviousRegistrationRecipeJobsTx(tx, candidate),
        now: new Date()
      })
    : currentSchema
    ? {
        canQueue: true,
        schema: currentSchema,
        source: "current_verified_candidate_analysis",
        fingerprint: null,
        resumeMode: null,
        plannedSteps: [],
        snapshot: buildRegistrationRecipeSnapshot({
          schema: currentSchema,
          source: "current_verified_candidate_analysis",
          resumeMode: "full_registration_retry"
        })
      } satisfies RegistrationRecipeRecoveryResult
    : {
        canQueue: false,
        schema: null,
        source: null,
        fingerprint: null,
        resumeMode: null,
        plannedSteps: [],
        snapshot: null,
        blockerCode: "registration_recipe_missing",
        blockerDetails: "No verified registration recipe is available for write-mode execution."
      } satisfies RegistrationRecipeRecoveryResult;
  const schema = recovery.schema;
  if (!schema) {
    throw new BadRequestException({
      message: "Registration recipe recovery failed",
      blockerCode: recovery.blockerCode ?? "registration_recipe_missing",
      blockerDetails: recovery.blockerDetails ?? "Verified registration recipe is missing."
    });
  }
  const adapter = stringValue(readRecord(schema)?.registrationAdapter);
  assertDeclaredNodebbExactRegistrationRecipe(candidate.analysis, schema);
  const publicProfileGate = exactForumPublicProfileGate(candidate.analysis, adapter);
  if (!publicProfileGate.ready) {
    throw new BadRequestException({
      message: "Anonymous public-profile proof is required before exact forum registration",
      family: publicProfileGate.family,
      reason: publicProfileGate.reason
    });
  }
  if (adapter === "nodebb_standard_registration_v1") {
    const contract = exactNodebbRegistrationFamilyContract(readRecord(analysis?.registrationMap));
    if (!contract) throw new BadRequestException("Exact NodeBB registration contract is malformed");
    const durableObservation = await tx.siteObservation.findFirst({
      where: {
        id: contract.observationEvidence.observationId,
        candidateId: candidate.id,
        observationHash: contract.observationEvidence.observationHash,
        analyzerVersion: contract.observationEvidence.analyzerVersion,
        outcome: "exact_contract_proved"
      },
      select: { id: true }
    });
    if (!durableObservation) {
      throw new BadRequestException("Exact NodeBB registration contract has no matching immutable observation");
    }
  }
  const gate = getSiteCandidateRegistrationGate(candidate.analysis, {
    allowCaptcha: options.allowCaptcha || isSortableBoardActivationRecoveryAdapter(adapter),
    passwordOptional: isPasswordOptionalRegistrationAdapter(adapter)
  });
  if (!gate.canQueue) {
    throw new BadRequestException({
      message: "Registration recipe is not ready for write-mode execution",
      reasons: gate.reasons
    });
  }
  return { schema, recipeSnapshot: recovery.snapshot, recovery };
}

async function findPreviousRegistrationRecipeJobsTx(
  tx: Prisma.TransactionClient,
  candidate: SitePreparationRegistrationCandidate
): Promise<RegistrationRecipeRecoveryJob[]> {
  if (!candidate.siteId) return [];
  const jobs = await tx.job.findMany({
    where: {
      siteId: candidate.siteId,
      purpose: JobPurpose.registration_probe,
      selectionReason: { contains: `registration_probe:${candidate.id}` },
      status: { in: [JobStatus.failed, JobStatus.manual_review, JobStatus.dead_letter, JobStatus.cancelled, JobStatus.succeeded] }
    },
    orderBy: { createdAt: "desc" },
    take: 10,
    select: {
      id: true,
      siteId: true,
      selectionReason: true,
      status: true,
      createdAt: true,
      finishedAt: true
    }
  });
  const scenarioIds = [...new Set(jobs.map((job) => parseSmokeScenarioId(job.selectionReason)).filter((value): value is string => Boolean(value)))];
  const scenarios = scenarioIds.length
    ? await tx.siteScenario.findMany({
        where: { id: { in: scenarioIds } },
        select: { id: true, schema: true }
      })
    : [];
  const scenarioById = new Map(scenarios.map((scenario) => [scenario.id, scenario]));
  return jobs.map((job) => {
    const scenarioId = parseSmokeScenarioId(job.selectionReason);
    return {
      id: job.id,
      siteId: job.siteId,
      selectionReason: job.selectionReason,
      status: job.status,
      createdAt: job.createdAt,
      finishedAt: job.finishedAt,
      scenario: scenarioId ? scenarioById.get(scenarioId) ?? null : null
    };
  });
}

function validateSitePreparationRegistrationReadiness(
  candidate: SitePreparationRegistrationCandidate,
  allowCaptcha: boolean
) {
  const analysis = readRecord(candidate.analysis);
  const sitePreparation = readRecord(analysis?.sitePreparation);
  if (!sitePreparation) throw new BadRequestException("Site preparation metadata is missing; run POST /sites/prepare first");
  const browserFallbackStatus = stringValue(readRecord(sitePreparation.browserFallback)?.status);
  if (!["completed", "not_required"].includes(browserFallbackStatus ?? "")) {
    throw new BadRequestException("Browser/static discovery must finish before registration can be confirmed");
  }
  if (!candidate.site || !candidate.scenario) throw new BadRequestException("Site preparation is missing Site or Scenario linkage");
  const terminalBlocker = terminalRegistrationBlocker(analysis);
  if (terminalBlocker) throw new BadRequestException(`Registration requires operator input: ${terminalBlocker}`);
  const schema = buildCurrentRegistrationProbeSchema(candidate.analysis, candidate.scenario.schema);
  if (!schema) throw new BadRequestException("Verified registration recipe is missing");
  const adapter = stringValue(readRecord(schema)?.registrationAdapter);
  assertDeclaredNodebbExactRegistrationRecipe(candidate.analysis, schema);
  const publicProfileGate = exactForumPublicProfileGate(candidate.analysis, adapter);
  if (!publicProfileGate.ready) {
    throw new BadRequestException({
      message: "Anonymous public-profile proof is required before exact forum registration",
      family: publicProfileGate.family,
      reason: publicProfileGate.reason
    });
  }
  const gate = getSiteCandidateRegistrationGate(candidate.analysis, {
    allowCaptcha,
    passwordOptional: isPasswordOptionalRegistrationAdapter(adapter)
  });
  if (!gate.canQueue) {
    throw new BadRequestException({
      message: "Registration recipe is not ready for write-mode execution",
      reasons: gate.reasons
    });
  }
  return { schema };
}

function assertDeclaredNodebbExactRegistrationRecipe(analysisInput: unknown, compiledSchema: unknown) {
  if (!hasDeclaredNodebbEngineMarker(analysisInput)) return;
  const analysis = readRecord(analysisInput);
  const adapter = stringValue(readRecord(compiledSchema)?.registrationAdapter);
  const contract = exactNodebbRegistrationFamilyContract(readRecord(analysis?.registrationMap));
  if (adapter === "nodebb_standard_registration_v1" && contract) return;
  throw new BadRequestException({
    message: "Declared NodeBB candidates require the exact typed NodeBB registration contract",
    blockerCode: "exact_nodebb_contract_required"
  });
}

async function findReusableRegistrationEmailAccountIdTx(tx: Prisma.TransactionClient, candidateId: string) {
  const previous = await tx.job.findFirst({
    where: {
      emailAccountId: { not: null },
      selectionReason: { contains: `registration_probe:${candidateId}` },
      status: { in: ["failed", "manual_review", "dead_letter", "cancelled"] }
    },
    orderBy: { finishedAt: "desc" },
    select: { emailAccountId: true }
  });
  if (!previous?.emailAccountId) return undefined;
  const account = await tx.emailAccount.findFirst({
    where: {
      id: previous.emailAccountId,
      status: { in: ["available", "used"] },
      secretRef: { not: null }
    },
    select: { id: true }
  });
  return account?.id;
}

function terminalRegistrationBlocker(analysis: Record<string, unknown> | null) {
  const blockers = readArray(readRecord(analysis?.registrationMap)?.blockers)
    .map(readRecord)
    .map((blocker) => stringValue(blocker?.type))
    .filter((value): value is string => Boolean(value));
  const terminal = blockers.find((blocker) =>
    [
      "phone_required",
      "payment_required",
      "document_required",
      "invite_required",
      "registration_closed",
      "moderator_approval",
      "oauth_only",
      "OAuth_only",
      "blocked",
      "policy_blocked"
    ].includes(blocker)
  );
  return terminal ?? null;
}

function readSitePreparationRegistrationConfig(env: NodeJS.ProcessEnv = process.env): SitePreparationRegistrationConfig {
  return {
    captchaEnabled: false,
    maxAttempts: integerEnv(env.URL_TO_ACTIVE_CAPTCHA_MAX_ATTEMPTS, 2, 1, 10),
    captchaFallbackEnabled: false,
    maxCostUsd: numberEnv(env.URL_TO_ACTIVE_CAPTCHA_MAX_COST_USD, 2, 0, 100),
    dailyBudgetUsd: numberEnv(env.URL_TO_ACTIVE_CAPTCHA_DAILY_BUDGET_USD, 10, 0, 1_000)
  };
}

function normalizeCaptchaProviderSelection(input: unknown): CaptchaProviderSelection {
  const value = typeof input === "string" ? input.trim().toLowerCase() : "";
  if (!value || value === "auto") return "auto";
  if (value === "capmonster" || value === "capguru" || value === "rucaptcha") return value;
  throw new BadRequestException("captchaProvider must be auto, capmonster, capguru or rucaptcha");
}

function selectSitePreparationCaptchaProvider(
  health: CaptchaProviderHealthSummary,
  selection: CaptchaProviderSelection,
  fallbackEnabled: boolean,
  kinds: readonly CaptchaChallengeKind[]
): { enabled: boolean; provider?: CaptchaProviderId; fallbackEnabled: boolean; reason: string } {
  const capMonsterOk = health.capMonster.status === "ok";
  const capGuruOk = health.capGuru.status === "ok";
  const healthy = (["capmonster", "capguru", "rucaptcha"] as const).filter((provider) =>
    provider === "rucaptcha" ? health.ruCaptcha?.status === "ok" : provider === "capmonster" ? capMonsterOk : capGuruOk
  );
  if (selection === "capmonster" && !capMonsterOk) {
    return { enabled: false, fallbackEnabled: false, reason: health.capMonster.detail ?? "CapMonster is unavailable" };
  }
  if (selection === "capguru" && !capGuruOk) {
    return { enabled: false, fallbackEnabled: false, reason: health.capGuru.detail ?? "Cap.Guru is unavailable" };
  }
  if (selection === "rucaptcha" && health.ruCaptcha?.status !== "ok") {
    return { enabled: false, fallbackEnabled: false, reason: health.ruCaptcha?.detail ?? "RuCaptcha is unavailable" };
  }

  const available = selection === "auto" ? healthy : healthy.filter((provider) => provider === selection);
  const route = selectCaptchaProviderRoute(kinds, available, selection === "auto" ? undefined : selection);
  if (!route.primary) {
    return {
      enabled: false,
      fallbackEnabled: false,
      reason: selection === "auto"
        ? `No healthy CAPTCHA provider supports ${kinds.join(", ")}`
        : `${selection} does not support ${kinds.join(", ")}`
    };
  }
  return {
    enabled: true,
    provider: route.primary,
    fallbackEnabled: fallbackEnabled && Boolean(route.fallback),
    reason: route.fallback && fallbackEnabled
      ? `${route.primary} available; compatible fallback ${route.fallback} available`
      : `${route.primary} available and compatible with ${kinds.join(", ")}`
  };
}

function registrationProbeTimeoutSeconds(schema: unknown) {
  const adapter = String(readRecord(schema)?.registrationAdapter ?? "");
  if ([
    "news_portal_a_email_confirmation_resume_v1",
    "ossn_email_confirmation_resume_v2",
    "captcha_registration_email_confirmation_resume_v1",
    "captcha_registration_fresh_login_resume_v1",
    "phpbb3_sortable_board_activation_resume_v2",
    "phpbb3_sortable_board_activation_resend_v3"
  ].includes(adapter)) return 900;
  if (adapter === "dle_image_captcha_v1" || adapter === "news_portal_a_dynamic_form_v1") return 300;
  return 180;
}

function isSortableBoardActivationRecoveryAdapter(adapter: string | null) {
  return [
    "phpbb3_sortable_board_activation_resume_v2",
    "phpbb3_sortable_board_activation_resend_v3"
  ].includes(adapter ?? "");
}

function buildSitePreparationUsername(domain: string, candidateId: string, attemptCount: number) {
  const base = domain.replace(/^www\./, "").replace(/[^a-z0-9]+/gi, "").toLowerCase().slice(0, 18) || "site";
  const suffix = candidateId.replace(/[^a-z0-9]+/gi, "").slice(-8).toLowerCase() || "user";
  const attempt = attemptCount > 0 ? String(attemptCount + 1) : "";
  return `${base}_${suffix}${attempt}`.slice(0, 63);
}

function maskEmailAddress(email: string) {
  const [local = "", domain = ""] = email.split("@");
  if (!domain) return "[masked-email]";
  const visible = local.slice(0, 2);
  return `${visible}${"*".repeat(Math.max(3, Math.min(8, local.length - visible.length)))}@${domain}`;
}

function cleanIdempotencyKey(input: string | undefined) {
  const value = input?.trim();
  if (!value) return null;
  return value.replace(/[^a-zA-Z0-9:_-]+/g, "").slice(0, 160) || null;
}

function cleanTermsReference(input: string | undefined) {
  if (input === undefined) return null;
  const value = input.trim();
  if (!value) throw new BadRequestException("termsReference cannot be blank when provided");
  if (value.length > 2_000) throw new BadRequestException("termsReference cannot exceed 2000 characters");
  try {
    const url = new URL(value);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) {
      throw new Error("unsupported URL");
    }
    return sanitizeTermsReferenceUrl(url);
  } catch {
    throw new BadRequestException("termsReference must be an http(s) URL without embedded credentials");
  }
}

function sanitizeTermsReferenceUrl(url: URL) {
  url.hash = "";
  for (const key of [...url.searchParams.keys()]) {
    if (/(?:token|secret|password|pass|auth|session|sid|nonce|code|api[_-]?key)/i.test(key)) {
      url.searchParams.delete(key);
    }
  }
  return url.toString();
}

function isPasswordOptionalRegistrationAdapter(adapter: string | null) {
  return [
    "catalogportala_email_activation_mapping_v1",
    "catalogportala_account_setup_v2",
    "catalogportala_exact_login_resume_v3",
    "punbbforuma_punbb_activation_mapping_v1",
    "wordpress_standard_password_reset_v1"
  ].includes(adapter ?? "");
}

function integerEnv(input: string | undefined, fallback: number, min: number, max: number) {
  const value = Number(input ?? fallback);
  return Number.isInteger(value) && value >= min && value <= max ? value : fallback;
}

function numberEnv(input: string | undefined, fallback: number, min: number, max: number) {
  const value = Number(input ?? fallback);
  return Number.isFinite(value) && value >= min && value <= max ? value : fallback;
}

function parseOptionalDate(input: string | null | undefined): Date | null | undefined {
  if (input === null) return null;
  if (input === undefined || input === "") return undefined;
  const date = new Date(input);
  if (Number.isNaN(date.getTime())) throw new BadRequestException("disabledUntil must be a valid date");
  return date;
}

function appendSiteNote(existing: string | null, note: string): string {
  return [existing, note].filter(Boolean).join("\n");
}

function buildSiteRouteNote(routing: ReturnType<typeof deriveSiteCandidateRoute>, prefix: string): string {
  return [
    prefix,
    `route=${routing.route}.`,
    `routeReasons=${routing.reasons.length ? routing.reasons.join("|") : "none"}.`,
    `nextAction=${routing.nextAction}`
  ].join(" ");
}

function buildCandidateRouteReason(routing: ReturnType<typeof deriveSiteCandidateRoute>, prefix: string): string {
  return buildSiteRouteNote(routing, prefix);
}

export function resolveImportedSiteStatus(input: {
  requestedStatus?: SiteStatus;
  executorType?: ExecutorType;
  hasPassedSmokeScenario?: boolean;
  hasStrictPublicLinkEvidence?: boolean;
}): { status: SiteStatus; wasDowngraded: boolean } {
  const status = input.requestedStatus ?? "candidate";
  const executorType = input.executorType ?? "playwright";
  if (status === "active" && executorType === "legacy") {
    return { status: "manual_review", wasDowngraded: true };
  }
  if (status === "active" && !input.hasStrictPublicLinkEvidence) {
    return { status: "manual_review", wasDowngraded: true };
  }
  if (status === "active" && executorType === "playwright" && !input.hasPassedSmokeScenario) {
    return { status: "manual_review", wasDowngraded: true };
  }
  return { status, wasDowngraded: false };
}

function parseCandidateUrlList(input: CreateSiteCandidateBatchDto): Array<{ raw: string; url?: string; reason?: string }> {
  const rawValues = [...(input.urls ?? []), ...(input.text ?? "").split(/[\s,;]+/)]
    .map((value) => value.trim())
    .filter(Boolean);
  const uniqueValues = Array.from(new Set(rawValues));
  const seenDomains = new Set<string>();
  const result: Array<{ raw: string; url?: string; reason?: string }> = [];

  for (const raw of uniqueValues) {
    if (!isValidHttpUrl(raw)) {
      result.push({ raw, reason: "Candidate URL must include http:// or https://" });
      continue;
    }
    const url = normalizeCandidateUrl(raw);
    const domain = normalizeDomain(url);
    if (seenDomains.has(domain)) continue;
    seenDomains.add(domain);
    result.push({ raw, url });
  }

  return result;
}

function hasSitePreparationInput(input: CreateSiteCandidateBatchDto): boolean {
  return Boolean(
    input.placementTypeHint ||
    input.exampleUrl?.trim() ||
    input.instruction?.trim()
  );
}

function parseRequestedTests(input: number | undefined): number {
  const value = input ?? 10;
  if (!Number.isInteger(value) || value < 1 || value > 10) {
    throw new BadRequestException("requestedTests must be an integer from 1 to 10");
  }
  return value;
}

function normalizeCandidateUrl(input: string): string {
  const url = new URL(input);
  url.hash = "";
  return url.toString();
}

function summarizeCandidates(candidates: Array<{ status: string }>) {
  return candidates.reduce(
    (summary, candidate) => ({
      ...summary,
      [candidate.status]: (summary[candidate.status] ?? 0) + 1
    }),
    {} as Record<string, number>
  );
}

function candidateAnalysisRequiresEmail(analysis: SiteIntakeAnalysis): boolean {
  const registration = analysis.stages.find((stage) => stage.stage === "registration");
  return Boolean(registration?.selectors.some((selector) => /email|mail/i.test(selector)));
}

type LatestSprint500IntakeCandidate = {
  id: string;
  analysis: unknown;
  reason: string | null;
  status: unknown;
  testStatus: unknown;
  updatedAt: Date;
};

type SiteListEntity = Prisma.SiteGetPayload<{ include: ReturnType<typeof siteListInclude> }>;

function siteListInclude() {
  return {
    scenarios: {
      where: { status: "active" },
      select: { id: true, lastSmokeStatus: true }
    },
    permissionEvidence: {
      where: activeSitePermissionWhere(),
      orderBy: { createdAt: "desc" },
      take: 1,
      select: { id: true, evidenceType: true, evidenceReference: true, validUntil: true }
    },
    _count: { select: { jobs: true, placements: true, errors: true } },
    metrics: true,
    intakeCandidates: {
      orderBy: { updatedAt: "desc" },
      take: 1,
      select: { id: true, analysis: true, reason: true, status: true, testStatus: true, updatedAt: true }
    }
  } satisfies Prisma.SiteInclude;
}

function siteListDto(site: SiteListEntity, placedSiteIds: ReadonlySet<string>, placedSummary: PlacedSiteSummary) {
  const { intakeCandidates, ...siteView } = site;
  return {
    ...siteView,
    isInternalHarness: isInternalHarnessSite(site),
    hasSucceededPlacement: placedSiteIds.has(site.id),
    succeededPlacementCount: placedSummary.succeededPlacementCountBySite[site.id] ?? 0,
    hasMutationPermission: hasExplicitSiteMutationPermission(site) && site.permissionEvidence.length > 0,
    mutationPermissionEvidence: site.permissionEvidence[0] ?? null,
    hasActiveScenario: site.scenarios.length > 0,
    hasPassedSmokeScenario: site.scenarios.some((scenario) => scenario.lastSmokeStatus === "succeeded"),
    successRate: siteSuccessRate(site.metrics),
    ...sprint500SiteStatusProjection(intakeCandidates[0])
  };
}

function sprint500SiteStatusProjection(candidate: LatestSprint500IntakeCandidate | undefined) {
  const analysis = readRecord(candidate?.analysis);
  const backfill = readRecord(analysis?.sprint500RegistrationMapBackfill);
  const autoDefer = readRecord(analysis?.sprint500AutoDefer);
  const registration = readRecord(analysis?.sprint500Registration);
  const placement = readRecord(analysis?.sprint500Placement);
  const placementScan = readRecord(analysis?.sprint500PlacementOpportunityScan);
  const placementOpportunity = readRecord(placementScan?.bestOpportunity);
  const authenticatedMapping = readRecord(analysis?.authenticatedMapping);
  const authenticatedPlacementMap = readRecord(analysis?.authenticatedPlacementMap);
  const admission = readRecord(analysis?.admission);
  const admissionRegistration = readRecord(admission?.registration);
  const scanDiagnostics = readRecord(backfill?.diagnostics);
  const blockers = readArray(backfill?.blockers);
  const blockerReason = blockers
    .map((blocker) => stringValue(readRecord(blocker)?.message) ?? stringValue(readRecord(blocker)?.type))
    .find(Boolean) ?? null;

  return {
    sprint500_candidate_id: candidate?.id ?? null,
    sprint500_admission_status: stringValue(backfill?.admissionStatus)
      ?? stringValue(analysis?.admissionStatus)
      ?? sprint500AdmissionFromRegistration(admissionRegistration)
      ?? stringValue(autoDefer?.status),
    sprint500_backfill_status: stringValue(backfill?.status),
    sprint500_scan_batch_id: stringValue(backfill?.batchId),
    sprint500_scan_failure_kind: stringValue(backfill?.failureKind),
    sprint500_scan_retryable: backfill?.retryable === true,
    sprint500_scan_attempted_routes: readArray(backfill?.attemptedUrls).length,
    sprint500_unsupported_required_controls: readArray(scanDiagnostics?.unsupportedRequiredControls)
      .map((control) => {
        const value = readRecord(control);
        return value
          ? {
              tag: stringValue(value.tag),
              type: stringValue(value.type),
              name: stringValue(value.name),
              id: stringValue(value.id),
              label: stringValue(value.label),
              selector: stringValue(value.selector)
            }
          : null;
      })
      .filter(Boolean),
    sprint500_error_reason: stringValue(autoDefer?.reason)
      ?? stringValue(autoDefer?.message)
      ?? stringValue(registration?.error)
      ?? stringValue(backfill?.reason)
      ?? blockerReason
      ?? candidate?.reason
      ?? null,
    sprint500_runtime_error: stringValue(registration?.error),
    sprint500_registration_status: stringValue(registration?.status),
    sprint500_placement_status: stringValue(placement?.status),
    sprint500_placement_scan_status: stringValue(placementScan?.status),
    sprint500_placement_scan_outcome: stringValue(placementScan?.outcome),
    sprint500_placement_scan_reason: stringValue(placementScan?.reason),
    sprint500_placement_scan_failure_kind: stringValue(placementScan?.failureKind),
    sprint500_placement_scan_retryable: placementScan?.retryable === true,
    sprint500_placement_scan_attempted_routes: readArray(placementScan?.attemptedUrls).length,
    sprint500_placement_opportunity_type: stringValue(placementOpportunity?.type),
    sprint500_placement_opportunity_access: stringValue(placementOpportunity?.access),
    sprint500_placement_opportunity_confidence: stringValue(placementOpportunity?.confidence),
    sprint500_placement_opportunity_captcha: placementOpportunity?.captchaDetected === true,
    sprint500_placement_opportunity_url: stringValue(placementOpportunity?.entryUrl),
    sprint500_authenticated_mapping_status: stringValue(authenticatedMapping?.status),
    sprint500_authenticated_mapping_reason: stringValue(authenticatedMapping?.reason),
    sprint500_authenticated_mapping_profile_url: stringValue(authenticatedMapping?.profileUrl)
      ?? stringValue(authenticatedMapping?.currentUrl),
    sprint500_authenticated_placement_map_status: stringValue(authenticatedPlacementMap?.status),
    sprint500_candidate_status: typeof candidate?.status === "string" ? candidate.status : null,
    sprint500_candidate_test_status: typeof candidate?.testStatus === "string" ? candidate.testStatus : null,
    sprint500_last_observed_at: stringValue(backfill?.observedAt)
      ?? stringValue(autoDefer?.observedAt)
      ?? stringValue(registration?.completedAt)
      ?? stringValue(authenticatedMapping?.completedAt)
      ?? stringValue(authenticatedMapping?.failedAt)
      ?? stringValue(authenticatedPlacementMap?.observedAt)
      ?? stringValue(placementScan?.observedAt)
      ?? stringValue(placement?.completedAt)
      ?? candidate?.updatedAt.toISOString()
      ?? null
  };
}

function sprint500AdmissionFromRegistration(input: Record<string, unknown> | null) {
  if (input?.readyWithoutCaptcha === true) return "ready_no_captcha";
  if (input?.readyWithCaptcha === true) return "ready_with_captcha";
  return null;
}

function jsonValue(input: unknown): Prisma.InputJsonValue {
  return JSON.parse(JSON.stringify(input)) as Prisma.InputJsonValue;
}

function readRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function readArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function stringValue(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function sanitizePreparationBrowserError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message
    .replace(/(authorization|cookie|password|passwd|token|secret|api[_-]?key|access[_-]?token|refresh[_-]?token)\s*[:=]\s*[^\s,;'"<>]+/gi, "$1=[redacted]")
    .replace(/\bBearer\s+[A-Za-z0-9._~-]{8,}/gi, "Bearer [redacted]")
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, "[redacted-jwt]")
    .slice(0, 1000)
    .trim() || "browser_intake_error";
}

function isValidHttpUrl(input: string): boolean {
  try {
    const url = new URL(input);
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}
