import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException
} from "@nestjs/common";
import {
  CrowdDispatchState,
  CrowdOpportunityAction,
  CrowdOpportunityStatus,
  CrowdPlanRunStatus,
  CrowdPlacementPlanStatus,
  ForumApprovalDecision,
  Prisma,
  ProjectRunStatus,
  ProjectStatus,
  SiteStatus
} from "@prisma/client";
import { normalizeDomain, selectSitesForProject } from "@veriflow/shared";
import { buildWriterStamp } from "../common/m1-writer-ownership";
import { readPlacementSuccessPolicy, allowsPersistedFallbackPlacement } from "../sites/placement-success-policy";
import { PrismaService } from "../prisma/prisma.service";
import { activeSitePermissionWhere } from "../sites/cms-permission-gate";
import {
  AnalyzeCrowdPlanDto,
  CollectCrowdPlanDto,
  CreateCrowdPlansDto,
  CreateForumDraftDto,
  GenerateForumDraftDto,
  CrowdPlanDecisionDto,
  CrowdPlanQueryDto
} from "./crowd-placement.dto";
import { planForumDispatch } from "./discourse-dispatch-adapter";
import { crowdWriteCapabilities } from "./crowd-dispatch.service";
import { collectForumOpportunities } from "./forum-opportunity-collector";
import { buildForumDraft, FORUM_DRAFT_GENERATOR_VERSION } from "./forum-draft-generator";
import {
  CROWD_ANALYZER_VERSION,
  CROWD_APPROVAL_TTL_MINUTES,
  CROWD_POLICY_VERSION,
  contentHash,
  decideOpportunity,
  evaluateForumDraft,
  normalizeForumUrl,
  requiredPermissionScopes,
  stableHash
} from "./crowd-placement-policy";

const CROWD_PLACEMENT_WRITER = buildWriterStamp("crowd-placement-service");

const PLAN_CARD_INCLUDE = Prisma.validator<Prisma.CrowdPlacementPlanInclude>()({
  planRun: true,
  project: { select: { id: true, number: true, targetUrl: true, status: true, placementWorkflow: true } },
  projectRun: true,
  site: {
    select: {
      id: true,
      domain: true,
      url: true,
      status: true,
      automationAllowed: true,
      publicLinkClass: true,
      accountCredentials: {
        select: { id: true, emailAccount: { select: { email: true, status: true } } },
        orderBy: { createdAt: "desc" }
      }
    }
  },
  targetLink: true,
  opportunities: {
    orderBy: { createdAt: "desc" },
    include: { observations: { orderBy: { observedAt: "desc" } } }
  },
  draftRevisions: { orderBy: { revision: "desc" } },
  approvals: {
    orderBy: { createdAt: "desc" },
    include: { operator: { select: { id: true, email: true } } }
  },
  dispatchOutbox: { orderBy: { createdAt: "desc" } },
  verificationChecks: { orderBy: { checkedAt: "desc" } }
});

const TERMINAL_PLAN_STATUSES = new Set<CrowdPlacementPlanStatus>([
  CrowdPlacementPlanStatus.cancelled,
  CrowdPlacementPlanStatus.rejected
]);

const WRITABLE_OPPORTUNITY_ACTIONS = new Set<CrowdOpportunityAction>([
  CrowdOpportunityAction.reply_existing,
  CrowdOpportunityAction.create_topic
]);

const PLANNING_RUN_STATUSES = new Set<ProjectRunStatus>([
  ProjectRunStatus.queued,
  ProjectRunStatus.running,
  ProjectRunStatus.planning,
  ProjectRunStatus.awaiting_approval
]);

const CROWD_NEW_RUN_PROJECT_STATUSES = new Set<ProjectStatus>([
  ProjectStatus.draft,
  ProjectStatus.stopped,
  ProjectStatus.completed,
  ProjectStatus.manual_review,
  ProjectStatus.insufficient_sites
]);

const ACTIVE_PROJECT_RUN_STATUSES = new Set<ProjectRunStatus>([
  ...PLANNING_RUN_STATUSES,
  ProjectRunStatus.paused
]);

@Injectable()
export class CrowdPlacementService {
  constructor(private readonly prisma: PrismaService) {}

  async getPlanningOptions() {
    const [projects, sites] = await Promise.all([
      this.prisma.project.findMany({
        where: {
          targetLinks: { some: {} },
          OR: [
            { status: { in: [...CROWD_NEW_RUN_PROJECT_STATUSES] } },
            { runs: { some: { status: { in: [...PLANNING_RUN_STATUSES] } } } }
          ]
        },
        orderBy: [{ priority: "desc" }, { createdAt: "desc" }],
        select: {
          id: true,
          number: true,
          status: true,
          placementWorkflow: true,
          targetLinks: {
            orderBy: [{ position: "asc" }, { id: "asc" }],
            select: { id: true, url: true, anchor: true, description: true }
          },
          runs: {
            where: { status: { in: [...PLANNING_RUN_STATUSES] } },
            orderBy: { sequence: "desc" },
            select: { id: true, sequence: true, status: true, startedAt: true }
          }
        }
      }),
      this.prisma.site.findMany({
        where: {
          status: SiteStatus.active,
          automationAllowed: true,
          scenarios: { some: { status: SiteStatus.active, lastSmokeStatus: "succeeded", lastSmokeJobId: { not: null } } }
        },
        orderBy: [{ priority: "desc" }, { domain: "asc" }],
        select: {
          id: true,
          domain: true,
          url: true,
          publicLinkClass: true,
          scenarios: {
            where: { status: SiteStatus.active, lastSmokeStatus: "succeeded", lastSmokeJobId: { not: null } },
            orderBy: { version: "desc" },
            take: 1,
            select: { id: true, version: true }
          }
        }
      })
    ]);

    return {
      projects: projects.map((project) => ({
        ...project,
        canCreatePlanningRun: CROWD_NEW_RUN_PROJECT_STATUSES.has(project.status)
      })),
      sites,
      constraints: {
        shadowMode: true,
        externalWriteEnabled: false,
        projectRunStatuses: [...PLANNING_RUN_STATUSES].sort(),
        siteRequires: ["active", "automation_allowed", "active_passed_smoke_scenario"]
      }
    };
  }

  async planExistingProjectRun(projectId: string, projectRunId: string, createdById?: string) {
    const [project, projectRun, sites, priorCrowdPlans] = await Promise.all([
      this.prisma.project.findUnique({
        where: { id: projectId },
        include: {
          targetLinks: { orderBy: [{ position: "asc" }, { id: "asc" }] },
          stopLists: true,
          jobs: { select: { siteId: true, status: true, purpose: true } },
          placements: { where: { status: "succeeded" }, select: { siteId: true } }
        }
      }),
      this.prisma.projectRun.findUnique({ where: { id: projectRunId } }),
      this.prisma.site.findMany({
        where: { status: SiteStatus.active, automationAllowed: true },
        orderBy: [{ priority: "desc" }, { domain: "asc" }],
        include: {
          scenarios: {
            where: { status: SiteStatus.active },
            orderBy: { version: "desc" },
            select: { id: true, lastSmokeStatus: true }
          }
        }
      }),
      this.prisma.crowdPlacementPlan.findMany({
        where: {
          projectId,
          status: { notIn: [CrowdPlacementPlanStatus.cancelled, CrowdPlacementPlanStatus.rejected] }
        },
        select: { siteId: true }
      })
    ]);
    if (!project) throw new NotFoundException("Project not found");
    if (!projectRun || projectRun.projectId !== projectId) {
      throw new BadRequestException("projectRunId does not belong to this project");
    }
    if (projectRun.executionOwner !== "crowd") throw new ConflictException("Project run planning is closed after VNext admission starts");
    if (project.placementWorkflow !== "forum_approval") {
      throw new ConflictException("Project workflow is not forum_approval");
    }
    assertProjectRunAllowsPlanning(projectRun.status);
    if (!project.targetLinks.length) throw new BadRequestException("Project has no target links for crowd planning");

    const alreadyUsedSiteIds = new Set([
      ...project.placements.map((placement) => placement.siteId),
      ...project.jobs
        .filter((job) => job.purpose === "production_placement" && job.status !== "cancelled")
        .map((job) => job.siteId),
      ...priorCrowdPlans.map((plan) => plan.siteId)
    ]);
    const selection = selectSitesForProject({
      requiredCount: project.requiredLinks,
      targetLinks: project.targetLinks.map((targetLink) => ({
        url: targetLink.url,
        anchor: targetLink.anchor,
        description: targetLink.description,
        linkFormat: targetLink.linkFormat
      })),
      sites: sites.map((site) => ({
        id: site.id,
        domain: site.domain,
        status: site.status,
        supportsAnchor: site.supportsAnchor,
        supportsDescription: site.supportsDescription,
        requiresEmail: site.requiresEmail,
        requiresProxy: site.requiresProxy,
        automationAllowed: site.automationAllowed,
        publicLinkClass: site.publicLinkClass,
        disabledUntil: site.disabledUntil,
        executorType: site.executorType,
        priority: site.priority,
        hasActiveScenario: site.scenarios.length > 0,
        hasPassedSmokeScenario: site.scenarios.some((scenario) => scenario.lastSmokeStatus === "succeeded")
      })),
      stopDomains: project.stopLists.map((entry) => entry.value),
      alreadyUsedSiteIds: [...alreadyUsedSiteIds],
      placementPolicy: project.placementPolicy,
      allowPersistedPlacementOnly: allowsPersistedFallbackPlacement(readPlacementSuccessPolicy())
    });

    if (!selection.selected.length) {
      const reason = selection.rejected[0]?.reason ?? "no_eligible_forum_sites";
      const run = await this.prisma.$transaction(async (tx) => {
        await lockProjectLifecycle(tx, projectId);
        await tx.project.update({ where: { id: projectId }, data: { status: ProjectStatus.insufficient_sites } });
        return tx.projectRun.update({
          where: { id: projectRunId },
          data: { status: ProjectRunStatus.insufficient_sites }
        });
      });
      return {
        run,
        jobsCreated: 0,
        plansCreated: 0,
        selected: [],
        rejected: selection.rejected,
        reason,
        externalWriteCreated: false
      };
    }

    const items = selection.selected.map((selected, index) => ({
      siteId: selected.site.id,
      targetLinkId: project.targetLinks[index % project.targetLinks.length]!.id,
      seedUrl: sites.find((site) => site.id === selected.site.id)?.url
    }));
    const crowdPlanRun = await this.createPlans(projectId, { projectRunId, items, maxContextsPerSite: 10 }, createdById);
    const run = await this.prisma.projectRun.findUniqueOrThrow({ where: { id: projectRunId } });
    return {
      run,
      crowdPlanRun,
      jobsCreated: 0,
      plansCreated: crowdPlanRun.plans.length,
      selected: crowdPlanRun.plans,
      rejected: selection.rejected,
      externalWriteCreated: false
    };
  }

  async createPlans(projectId: string, input: CreateCrowdPlansDto, createdById?: string) {
    const uniqueItems = new Set(input.items.map((item) => `${item.siteId}:${item.targetLinkId}`));
    if (uniqueItems.size !== input.items.length) {
      throw new BadRequestException("Each siteId/targetLinkId pair must be unique in one plan run");
    }
    if (!input.projectRunId) {
      return this.createPlansWithDedicatedRun(projectId, input, createdById);
    }
    const projectRunId = input.projectRunId;

    const [project, projectRun] = await Promise.all([
      this.prisma.project.findUnique({ where: { id: projectId }, select: { id: true, status: true } }),
      this.prisma.projectRun.findUnique({ where: { id: projectRunId }, select: { id: true, projectId: true, status: true, executionOwner: true } })
    ]);
    if (!project) throw new NotFoundException("Project not found");
    if (!projectRun || projectRun.projectId !== projectId) throw new BadRequestException("projectRunId does not belong to this project");
    if (projectRun.executionOwner !== "crowd") throw new ConflictException("Project run planning is closed after VNext admission starts");
    assertProjectRunAllowsPlanning(projectRun.status);

    const targetIds = [...new Set(input.items.map((item) => item.targetLinkId))];
    const siteIds = [...new Set(input.items.map((item) => item.siteId))];
    const [targetLinks, sites, existing] = await Promise.all([
      this.prisma.targetLink.findMany({
        where: { id: { in: targetIds }, projectId },
        select: { id: true }
      }),
      this.prisma.site.findMany({
        where: {
          id: { in: siteIds },
          status: SiteStatus.active,
          automationAllowed: true,
          scenarios: { some: { status: SiteStatus.active, lastSmokeStatus: "succeeded", lastSmokeJobId: { not: null } } }
        },
        select: { id: true, domain: true }
      }),
      this.prisma.crowdPlacementPlan.findMany({
        where: {
          projectRunId,
          targetLinkId: { in: targetIds },
          siteId: { in: siteIds }
        },
        select: { siteId: true, targetLinkId: true }
      })
    ]);

    assertExactIds("target links", targetIds, targetLinks.map((target) => target.id));
    assertExactIds("eligible active sites with a passed smoke", siteIds, sites.map((site) => site.id));
    if (existing.length) {
      throw new ConflictException({
        message: "A crowd placement plan already exists for this project run/site/target link",
        conflicts: existing
      });
    }

    const sitesById = new Map(sites.map((site) => [site.id, site]));
    const normalizedItems = input.items.map((item) => ({
      ...item,
      seedUrl: item.seedUrl ? validateSiteUrl(item.seedUrl, sitesById.get(item.siteId)!.domain) : undefined
    }));

    return this.prisma.crowdPlanRun.create({
      data: {
        projectId,
        projectRunId,
        createdById,
        parameters: {
          mode: "shadow",
          writeEnabled: false,
          maxContextsPerSite: input.maxContextsPerSite ?? 10,
          policyVersion: CROWD_POLICY_VERSION
        },
        counters: { plans: normalizedItems.length, opportunities: 0, drafts: 0, approvals: 0 },
        cost: { currency: "USD", total: 0 },
        plans: {
          create: normalizedItems.map((item) => ({
            projectId,
            projectRunId,
            siteId: item.siteId,
            targetLinkId: item.targetLinkId,
            seedUrl: item.seedUrl,
            policyVersion: CROWD_POLICY_VERSION,
            riskFlags: ["shadow_mode_write_disabled"]
          }))
        }
      },
      include: { plans: { include: { site: true, targetLink: true } } }
    });
  }

  private async createPlansWithDedicatedRun(projectId: string, input: CreateCrowdPlansDto, createdById?: string) {
    const targetIds = [...new Set(input.items.map((item) => item.targetLinkId))];
    const siteIds = [...new Set(input.items.map((item) => item.siteId))];

    return this.prisma.$transaction(async (tx) => {
      await lockProjectLifecycle(tx, projectId);
      const project = await tx.project.findUnique({
        where: { id: projectId },
        select: { id: true, status: true }
      });
      if (!project) throw new NotFoundException("Project not found");
      if (!CROWD_NEW_RUN_PROJECT_STATUSES.has(project.status)) {
        throw new ConflictException(`Project status ${project.status} does not allow a dedicated crowd planning run`);
      }

      const activeRun = await tx.projectRun.findFirst({
        where: { projectId, status: { in: [...ACTIVE_PROJECT_RUN_STATUSES] } },
        orderBy: { sequence: "desc" },
        select: { id: true, status: true, sequence: true }
      });
      if (activeRun) {
        throw new ConflictException({
          message: "Project already has an active run; select it explicitly or finish it first",
          projectRunId: activeRun.id,
          status: activeRun.status
        });
      }

      const [latestRun, targetLinks, sites] = await Promise.all([
        tx.projectRun.findFirst({ where: { projectId }, orderBy: { sequence: "desc" }, select: { sequence: true } }),
        tx.targetLink.findMany({ where: { id: { in: targetIds }, projectId }, select: { id: true } }),
        tx.site.findMany({
          where: {
            id: { in: siteIds },
            status: SiteStatus.active,
            automationAllowed: true,
            scenarios: { some: { status: SiteStatus.active, lastSmokeStatus: "succeeded", lastSmokeJobId: { not: null } } }
          },
          select: { id: true, domain: true }
        })
      ]);
      assertExactIds("target links", targetIds, targetLinks.map((target) => target.id));
      assertExactIds("eligible active sites with a passed smoke", siteIds, sites.map((site) => site.id));

      const sitesById = new Map(sites.map((site) => [site.id, site]));
      const normalizedItems = input.items.map((item) => ({
        ...item,
        seedUrl: item.seedUrl ? validateSiteUrl(item.seedUrl, sitesById.get(item.siteId)!.domain) : undefined
      }));
      const now = new Date();
      const projectRun = await tx.projectRun.create({
        data: {
          projectId,
          sequence: (latestRun?.sequence ?? 0) + 1,
          status: ProjectRunStatus.planning,
          executionOwner: "crowd",
          startedById: createdById,
          startedAt: now
        }
      });
      await tx.project.update({
        where: { id: projectId },
        data: {
          placementWorkflow: "forum_approval",
          status: ProjectStatus.planning,
          startedAt: now,
          stoppedAt: null
        }
      });

      return tx.crowdPlanRun.create({
        data: {
          projectId,
          projectRunId: projectRun.id,
          createdById,
          parameters: {
            mode: "shadow",
            writeEnabled: false,
            dedicatedPlanningRun: true,
            maxContextsPerSite: input.maxContextsPerSite ?? 10,
            policyVersion: CROWD_POLICY_VERSION
          },
          counters: { plans: normalizedItems.length, opportunities: 0, drafts: 0, approvals: 0 },
          cost: { currency: "USD", total: 0 },
          plans: {
            create: normalizedItems.map((item) => ({
              projectId,
              projectRunId: projectRun.id,
              siteId: item.siteId,
              targetLinkId: item.targetLinkId,
              seedUrl: item.seedUrl,
              policyVersion: CROWD_POLICY_VERSION,
              riskFlags: ["shadow_mode_write_disabled"]
            }))
          }
        },
        include: { plans: { include: { site: true, targetLink: true } } }
      });
    });
  }

  async listPlans(query: CrowdPlanQueryDto) {
    await this.refreshApprovalValidity();
    const where: Prisma.CrowdPlacementPlanWhereInput = {
      ...(query.projectId ? { projectId: query.projectId } : {}),
      ...(query.status ? { status: query.status } : {}),
      ...(query.engine ? { opportunities: { some: { engine: { equals: query.engine, mode: "insensitive" } } } } : {}),
      ...(query.risk ? { riskFlags: { has: query.risk } } : {})
    };
    return this.prisma.crowdPlacementPlan.findMany({
      where,
      orderBy: [{ updatedAt: "desc" }, { id: "asc" }],
      take: query.limit ?? 50,
      include: {
        planRun: { select: { id: true, status: true, createdAt: true } },
        project: { select: { id: true, number: true } },
        site: { select: { id: true, domain: true, status: true } },
        targetLink: true,
        opportunities: {
          orderBy: { createdAt: "desc" },
          take: 1,
          include: { observations: { orderBy: { observedAt: "desc" }, take: 1 } }
        },
        draftRevisions: { orderBy: { revision: "desc" }, take: 1 },
        approvals: {
          orderBy: { createdAt: "desc" },
          take: 1,
          include: { operator: { select: { id: true, email: true } } }
        },
        dispatchOutbox: { orderBy: { createdAt: "desc" }, take: 1 }
      }
    });
  }

  async getPlan(id: string) {
    await this.refreshApprovalValidity();
    const plan = await this.prisma.crowdPlacementPlan.findUnique({ where: { id }, include: PLAN_CARD_INCLUDE });
    if (!plan) throw new NotFoundException("Crowd placement plan not found");
    const { accountCredentials, ...site } = plan.site;
    return {
      ...plan,
      site: {
        ...site,
        availableAccounts: accountCredentials.filter((account) => account.emailAccount !== null).map((account) => ({
          id: account.id,
          identityRef: `site-account:${account.id}`,
          email: maskEmail(account.emailAccount!.email),
          status: account.emailAccount!.status
        }))
      },
      capabilities: crowdWriteCapabilities(plan.siteId, plan.dispatchOutbox[0]?.adapterKey)
    };
  }

  async analyzePlan(id: string, input: AnalyzeCrowdPlanDto, options: { select?: boolean } = {}) {
    const plan = await this.prisma.crowdPlacementPlan.findUnique({
      where: { id },
      include: {
        site: { select: { domain: true, disabledUntil: true, errorStreak: true } },
        targetLink: { select: { url: true } },
        project: { select: { stopLists: true } },
        projectRun: { select: { status: true } }
      }
    });
    if (!plan) throw new NotFoundException("Crowd placement plan not found");
    assertPlanMutable(plan.status, { allowApproved: true });
    assertProjectRunAllowsPlanning(plan.projectRun.status);

    const canonicalUrl = validateSiteUrl(input.canonicalUrl, plan.site.domain);
    assertJsonSize(input.evidence, 50_000, "evidence");
    if (input.sourceDiscoveryCandidateId) {
      const candidate = await this.prisma.discoveryCandidate.findUnique({
        where: { id: input.sourceDiscoveryCandidateId },
        select: {
          normalizedUrl: true,
          run: { select: { projectId: true } },
          siteIntakeCandidate: { select: { siteId: true } }
        }
      });
      if (!candidate) throw new BadRequestException("sourceDiscoveryCandidateId was not found");
      if (candidate.run.projectId !== plan.projectId || candidate.siteIntakeCandidate?.siteId !== plan.siteId) {
        throw new BadRequestException("sourceDiscoveryCandidateId is not the promoted candidate for this project and site");
      }
      validateSiteUrl(candidate.normalizedUrl, plan.site.domain);
    }

    const now = new Date();
    const requiresExactPermission = WRITABLE_OPPORTUNITY_ACTIONS.has(input.recommendedAction);
    const limits = crowdPlanningLimits();
    const hourAgo = new Date(now.getTime() - 60 * 60_000);
    const dayAgo = new Date(now.getTime() - 24 * 60 * 60_000);
    const [
      permission,
      duplicateJob,
      duplicatePlacement,
      duplicatePlan,
      siteHourlyContexts,
      siteDailyContexts,
      projectHourlyPlans,
      projectDailyPlans
    ] = await Promise.all([
      requiresExactPermission
        ? this.prisma.sitePermissionEvidence.findFirst({
            where: {
              siteId: plan.siteId,
              ...activeSitePermissionWhere(now),
              scope: { hasEvery: requiredPermissionScopes(input.recommendedAction) }
            },
            select: { id: true }
          })
        : Promise.resolve(null),
      this.prisma.job.findFirst({
        where: {
          projectId: plan.projectId,
          siteId: plan.siteId,
          status: { not: "cancelled" }
        },
        select: { id: true }
      }),
      this.prisma.placement.findFirst({
        where: { projectId: plan.projectId, siteId: plan.siteId, status: "succeeded" },
        select: { id: true }
      }),
      this.prisma.crowdPlacementPlan.findFirst({
        where: {
          id: { not: id },
          projectId: plan.projectId,
          siteId: plan.siteId,
          status: { notIn: [CrowdPlacementPlanStatus.cancelled, CrowdPlacementPlanStatus.rejected] }
        },
        select: { id: true }
      }),
      this.prisma.crowdOpportunity.count({
        where: { plan: { siteId: plan.siteId }, observedAt: { gte: hourAgo } }
      }),
      this.prisma.crowdOpportunity.count({
        where: { plan: { siteId: plan.siteId }, observedAt: { gte: dayAgo } }
      }),
      this.prisma.crowdPlacementPlan.count({
        where: { projectId: plan.projectId, createdAt: { gte: hourAgo } }
      }),
      this.prisma.crowdPlacementPlan.count({
        where: { projectId: plan.projectId, createdAt: { gte: dayAgo } }
      })
    ]);
    const decision = decideOpportunity({
      requestedAction: input.recommendedAction,
      contextType: input.contextType,
      engineSupported: input.engineSupported,
      formAvailable: input.formAvailable,
      isLocked: input.isLocked,
      captchaDetected: input.captchaDetected,
      relevantThreadFound: input.relevantThreadFound,
      relevanceScore: input.relevanceScore,
      moderationState: input.moderationState,
      contextExcerpt: input.contextExcerpt,
      termsPolicyObserved: input.termsPolicyObserved,
      exactActionPermissionPresent: !requiresExactPermission || Boolean(permission),
      projectStopListed: plan.project.stopLists.some((entry) => normalizeDomain(entry.value) === normalizeDomain(plan.site.domain)),
      projectSiteDuplicate: Boolean(duplicateJob || duplicatePlacement || duplicatePlan),
      targetUrlAlreadyPresent: targetUrlAlreadyPresent(input.contextExcerpt, plan.targetLink.url),
      siteCooldownActive: Boolean(plan.site.disabledUntil && plan.site.disabledUntil.getTime() > now.getTime()),
      siteCircuitOpen: plan.site.errorStreak >= 3,
      siteRateLimitExhausted: siteHourlyContexts >= limits.siteContextsPerHour
        || siteDailyContexts >= limits.siteContextsPerDay,
      projectRateLimitExhausted: projectHourlyPlans >= limits.projectPlansPerHour
        || projectDailyPlans >= limits.projectPlansPerDay
    });
    const observedAt = new Date();
    const analyzerVersion = input.analyzerVersion?.trim() || CROWD_ANALYZER_VERSION;
    const contextHash = stableHash({
      canonicalUrl,
      contextType: input.contextType,
      engine: input.engine.toLowerCase(),
      title: input.title?.trim() || null,
      contextExcerpt: input.contextExcerpt?.trim() || null,
      language: input.language?.toLowerCase() || null,
      activityAt: input.activityAt || null,
      formAvailable: input.formAvailable,
      isLocked: input.isLocked,
      moderationState: input.moderationState || null,
      termsPolicyHash: input.termsPolicyHash,
      termsPolicyObserved: input.termsPolicyObserved,
      analyzerVersion
    });
    const riskFlags = [...new Set([
      "shadow_mode_write_disabled",
      ...(input.riskFlags ?? []),
      ...decision.reasonCodes
    ])].sort();
    const observation = {
      title: input.title?.trim(),
      contextExcerpt: input.contextExcerpt?.trim(),
      language: input.language?.toLowerCase(),
      activityAt: input.activityAt ? new Date(input.activityAt) : undefined,
      formAvailable: input.formAvailable,
      isLocked: input.isLocked,
      moderationState: input.moderationState,
      evidence: input.evidence as Prisma.InputJsonValue | undefined,
      contextHash,
      analyzerVersion,
      observedAt
    };

    const opportunity = await this.prisma.$transaction(async (tx) => {
      const saved = await tx.crowdOpportunity.upsert({
        where: { planId_canonicalUrl_contextHash: { planId: id, canonicalUrl, contextHash } },
        update: {
          sourceDiscoveryCandidateId: input.sourceDiscoveryCandidateId,
          recommendedAction: decision.action,
          status: decision.eligible ? CrowdOpportunityStatus.eligible : CrowdOpportunityStatus.rejected,
          relevanceScore: input.relevanceScore,
          confidence: input.confidence,
          reasonCodes: decision.reasonCodes,
          termsPolicyHash: input.termsPolicyHash,
          observedAt,
          observations: { create: observation }
        },
        create: {
          planId: id,
          sourceDiscoveryCandidateId: input.sourceDiscoveryCandidateId,
          canonicalUrl,
          contextType: input.contextType,
          engine: input.engine.trim().toLowerCase(),
          recommendedAction: decision.action,
          status: decision.eligible ? CrowdOpportunityStatus.eligible : CrowdOpportunityStatus.rejected,
          relevanceScore: input.relevanceScore,
          confidence: input.confidence,
          reasonCodes: decision.reasonCodes,
          contextHash,
          termsPolicyHash: input.termsPolicyHash,
          observedAt,
          observations: { create: observation }
        },
        include: { observations: true }
      });
      const snapshotChanged = plan.status === CrowdPlacementPlanStatus.approved
        && plan.selectedOpportunityId !== saved.id;
      if (snapshotChanged) {
        await tx.forumApproval.updateMany({
          where: { planId: id, decision: ForumApprovalDecision.approved, revokedAt: null },
          data: { revokedAt: observedAt, revocationReason: "snapshot_changed", ...CROWD_PLACEMENT_WRITER }
        });
        await tx.crowdDispatchOutbox.updateMany({
          where: { planId: id, state: { in: [CrowdDispatchState.blocked, CrowdDispatchState.ready] } },
          data: { state: CrowdDispatchState.cancelled, lastError: "snapshot_changed" }
        });
        await tx.crowdPlacementPlan.update({
          where: { id },
          data: {
            selectedOpportunityId: saved.id,
            activeApprovalId: null,
            status: CrowdPlacementPlanStatus.awaiting_approval,
            statusReason: "snapshot_changed",
            riskFlags
          }
        });
        await tx.auditEvent.create({
          data: {
            action: "crowd.approval.snapshot_changed",
            entity: "crowd_placement_plan",
            entityId: id,
            metadata: { opportunityId: saved.id, contextHash, externalWriteCreated: false }
          }
        });
      }
      if (options.select !== false && (plan.status !== CrowdPlacementPlanStatus.approved || snapshotChanged)) {
        await tx.crowdPlacementPlan.update({
          where: { id },
          data: {
            selectedOpportunityId: saved.id,
            status: decision.eligible ? CrowdPlacementPlanStatus.collecting : CrowdPlacementPlanStatus.manual_review,
            statusReason: decision.reasonCodes[0] ?? null,
            riskFlags,
            activeApprovalId: null
          }
        });
      }
      await tx.crowdPlanRun.update({
        where: { id: plan.planRunId },
        data: { counters: await countersForRun(tx, plan.planRunId) }
      });
      return saved;
    });

    return { opportunity, decision, riskFlags, externalWriteCreated: false };
  }

  async collectPlan(id: string, input: CollectCrowdPlanDto) {
    const plan = await this.prisma.crowdPlacementPlan.findUnique({
      where: { id },
      include: {
        site: { select: { domain: true, url: true } },
        targetLink: true,
        projectRun: { select: { status: true } }
      }
    });
    if (!plan) throw new NotFoundException("Crowd placement plan not found");
    assertPlanMutable(plan.status, { allowApproved: true });
    assertProjectRunAllowsPlanning(plan.projectRun.status);

    const rawSeeds = input.seedUrls?.length
      ? input.seedUrls
      : [plan.seedUrl ?? plan.site.url];
    const seedUrls = rawSeeds.map((url) => validateSiteUrl(url, plan.site.domain));
    const collected = await collectForumOpportunities({
      siteDomain: plan.site.domain,
      seedUrls,
      targetUrl: plan.targetLink.url,
      targetAnchor: plan.targetLink.anchor,
      targetDescription: plan.targetLink.description,
      maxPages: input.maxPages,
      maxDepth: input.maxDepth,
      timeoutMs: input.timeoutMs
    });
    const sourceCandidate = await this.prisma.discoveryCandidate.findFirst({
      where: {
        status: "intake_created",
        run: { projectId: plan.projectId },
        siteIntakeCandidate: { is: { siteId: plan.siteId } }
      },
      orderBy: { updatedAt: "desc" },
      select: { id: true }
    });

    const persisted = [];
    for (const candidate of collected.candidates) {
      persisted.push(await this.analyzePlan(id, {
        ...candidate,
        sourceDiscoveryCandidateId: sourceCandidate?.id
      }, { select: false }));
    }
    const selected = [...persisted].sort((left, right) => {
      if (left.decision.eligible !== right.decision.eligible) return Number(right.decision.eligible) - Number(left.decision.eligible);
      const actionPriority = (value: CrowdOpportunityAction) => value === CrowdOpportunityAction.reply_existing ? 2 : value === CrowdOpportunityAction.create_topic ? 1 : 0;
      return actionPriority(right.decision.action) - actionPriority(left.decision.action)
        || (right.opportunity.relevanceScore ?? 0) - (left.opportunity.relevanceScore ?? 0)
        || (right.opportunity.confidence ?? 0) - (left.opportunity.confidence ?? 0);
    })[0];
    const reasonCodes = [...new Set(persisted.flatMap((item) => item.decision.reasonCodes))].sort();
    const preserveApprovedSnapshot = plan.status === CrowdPlacementPlanStatus.approved
      && selected?.opportunity.id === plan.selectedOpportunityId;
    if (plan.status === CrowdPlacementPlanStatus.approved && !preserveApprovedSnapshot && !selected) {
      await this.prisma.$transaction(async (tx) => {
        await lockPlan(tx, id);
        await tx.forumApproval.updateMany({
          where: { planId: id, decision: ForumApprovalDecision.approved, revokedAt: null },
          data: { revokedAt: new Date(), revocationReason: "snapshot_changed", ...CROWD_PLACEMENT_WRITER }
        });
        await tx.crowdDispatchOutbox.updateMany({
          where: { planId: id, state: { in: [CrowdDispatchState.blocked, CrowdDispatchState.ready] } },
          data: { state: CrowdDispatchState.cancelled, lastError: "snapshot_changed" }
        });
        await tx.crowdPlacementPlan.update({
          where: { id },
          data: {
            selectedOpportunityId: null,
            activeApprovalId: null,
            status: CrowdPlacementPlanStatus.awaiting_approval,
            statusReason: "snapshot_changed",
            riskFlags: { set: ["shadow_mode_write_disabled", "snapshot_changed", ...reasonCodes] }
          }
        });
        await tx.auditEvent.create({
          data: {
            action: "crowd.approval.snapshot_changed",
            entity: "crowd_placement_plan",
            entityId: id,
            metadata: { opportunityId: null, reason: "collector_no_candidates", externalWriteCreated: false }
          }
        });
      });
    }
    await this.prisma.crowdPlacementPlan.update({
      where: { id },
      data: preserveApprovedSnapshot ? {
        statusReason: "shadow_mode_write_disabled",
        riskFlags: { set: [...new Set(["shadow_mode_write_disabled", ...reasonCodes])] }
      } : plan.status === CrowdPlacementPlanStatus.approved ? {
        selectedOpportunityId: selected?.opportunity.id,
        activeApprovalId: null,
        status: CrowdPlacementPlanStatus.awaiting_approval,
        statusReason: "snapshot_changed",
        riskFlags: { set: [...new Set(["shadow_mode_write_disabled", "snapshot_changed", ...reasonCodes])] }
      } : selected ? {
        selectedOpportunityId: selected.opportunity.id,
        activeApprovalId: null,
        status: selected.decision.eligible ? CrowdPlacementPlanStatus.collecting : CrowdPlacementPlanStatus.manual_review,
        statusReason: selected.decision.reasonCodes[0] ?? null,
        riskFlags: {
          set: [...new Set(["shadow_mode_write_disabled", ...reasonCodes])]
        }
      } : {
        activeApprovalId: null,
        status: CrowdPlacementPlanStatus.manual_review,
        statusReason: "collector_no_candidates",
        riskFlags: { set: ["shadow_mode_write_disabled", "collector_no_candidates"] }
      }
    });

    return {
      summary: collected.summary,
      opportunities: persisted.map((item) => ({
        id: item.opportunity.id,
        canonicalUrl: item.opportunity.canonicalUrl,
        action: item.decision.action,
        eligible: item.decision.eligible,
        reasonCodes: item.decision.reasonCodes,
        relevanceScore: item.opportunity.relevanceScore,
        confidence: item.opportunity.confidence
      })),
      selectedOpportunityId: selected?.opportunity.id ?? null,
      externalWriteCreated: false
    };
  }

  async queueCollection(id: string, input: CollectCrowdPlanDto, userId: string) {
    return this.prisma.$transaction(async (tx) => {
      await lockPlan(tx, id);
      const plan = await tx.crowdPlacementPlan.findUnique({
        where: { id },
        include: { projectRun: { select: { status: true } } }
      });
      if (!plan) throw new NotFoundException("Crowd placement plan not found");
      assertPlanMutable(plan.status, { allowApproved: true });
      assertProjectRunAllowsPlanning(plan.projectRun.status);
      if (plan.statusReason === "collector_queued" || plan.statusReason === "collector_running") {
        return { accepted: true, replayed: true, planId: id, status: plan.statusReason };
      }
      const queuedAt = new Date();
      await tx.crowdPlacementPlan.update({
        where: { id },
        data: {
          statusReason: "collector_queued",
          collectionRequest: {
            seedUrls: input.seedUrls ?? [],
            maxPages: input.maxPages ?? 10,
            maxDepth: input.maxDepth ?? 1,
            timeoutMs: input.timeoutMs ?? 8_000
          },
          collectionQueuedAt: queuedAt,
          collectionStartedAt: null,
          collectionFinishedAt: null
        }
      });
      await tx.auditEvent.create({
        data: {
          userId,
          action: "crowd.plan.collection_queued",
          entity: "crowd_placement_plan",
          entityId: id,
          metadata: { queuedAt: queuedAt.toISOString(), bounded: true, externalWriteCreated: false }
        }
      });
      return { accepted: true, replayed: false, planId: id, status: "collector_queued", queuedAt };
    });
  }

  async processQueuedCollections(limit = 2) {
    const queued = await this.prisma.crowdPlacementPlan.findMany({
      where: { statusReason: "collector_queued", collectionQueuedAt: { not: null } },
      orderBy: { collectionQueuedAt: "asc" },
      take: Math.max(1, Math.min(limit, 10)),
      select: {
        id: true,
        projectId: true,
        projectRunId: true,
        planRunId: true,
        collectionRequest: true
      }
    });
    const results: Array<{ planId: string; status: string; reason?: string }> = [];
    for (const item of queued) {
      const claimed = await this.prisma.$transaction(async (tx) => {
        await lockPlan(tx, item.id);
        const updated = await tx.crowdPlacementPlan.updateMany({
          where: { id: item.id, statusReason: "collector_queued" },
          data: { statusReason: "collector_running", collectionStartedAt: new Date() }
        });
        return updated.count === 1;
      });
      if (!claimed) continue;
      try {
        const request = collectionRequest(item.collectionRequest);
        const collected = await this.collectPlan(item.id, request);
        await this.prisma.$transaction(async (tx) => {
          await lockPlan(tx, item.id);
          await tx.crowdPlacementPlan.update({
            where: { id: item.id },
            data: { collectionFinishedAt: new Date() }
          });
          await tx.auditEvent.create({
            data: {
              action: "crowd.plan.collection_completed",
              entity: "crowd_placement_plan",
              entityId: item.id,
              metadata: {
                summary: collected.summary,
                opportunityCount: collected.opportunities.length,
                selectedOpportunityId: collected.selectedOpportunityId,
                externalWriteCreated: false
              }
            }
          });
        });
        results.push({ planId: item.id, status: "completed" });
      } catch (error) {
        const reason = safeReason(error, "collector_failed");
        await this.prisma.$transaction(async (tx) => {
          await lockPlan(tx, item.id);
          await tx.crowdPlacementPlan.update({
            where: { id: item.id },
            data: {
              status: CrowdPlacementPlanStatus.manual_review,
              statusReason: reason,
              collectionFinishedAt: new Date(),
              riskFlags: { push: reason }
            }
          });
          await tx.crowdPlanRun.update({
            where: { id: item.planRunId },
            data: { status: CrowdPlanRunStatus.manual_review }
          });
          await tx.projectRun.updateMany({
            where: {
              id: item.projectRunId,
              status: { notIn: [ProjectRunStatus.paused, ProjectRunStatus.stopped] }
            },
            data: { status: ProjectRunStatus.manual_review }
          });
          await tx.project.updateMany({
            where: {
              id: item.projectId,
              status: { notIn: [ProjectStatus.paused, ProjectStatus.stopped] }
            },
            data: { status: ProjectStatus.manual_review }
          });
          await tx.auditEvent.create({
            data: {
              action: "crowd.plan.collection_failed",
              entity: "crowd_placement_plan",
              entityId: item.id,
              metadata: { reason, externalWriteCreated: false }
            }
          });
        });
        results.push({ planId: item.id, status: "manual_review", reason });
      }
    }
    return results;
  }

  async generateDraft(id: string, input: GenerateForumDraftDto, createdById: string) {
    const plan = await this.prisma.crowdPlacementPlan.findUnique({
      where: { id },
      include: {
        targetLink: true,
        draftRevisions: { select: { id: true } },
        opportunities: {
          where: { id: input.opportunityId },
          include: { observations: { orderBy: { observedAt: "desc" }, take: 1 } }
        }
      }
    });
    if (!plan) throw new NotFoundException("Crowd placement plan not found");
    const opportunity = plan.opportunities[0];
    if (!opportunity) throw new BadRequestException("Opportunity does not belong to this plan");
    if (opportunity.status !== CrowdOpportunityStatus.eligible || !WRITABLE_OPPORTUNITY_ACTIONS.has(opportunity.recommendedAction)) {
      throw new BadRequestException("Only an eligible reply_existing/create_topic opportunity can be generated");
    }
    const generated = buildForumDraft({
      action: opportunity.recommendedAction,
      targetUrl: plan.targetLink.url,
      targetAnchor: plan.targetLink.anchor,
      targetDescription: plan.targetLink.description,
      contextTitle: opportunity.observations[0]?.title,
      language: input.expectedLanguage ?? opportunity.observations[0]?.language,
      variant: plan.draftRevisions.length + 1
    });
    return this.createDraft(id, {
      opportunityId: opportunity.id,
      title: generated.title,
      body: generated.body,
      disclosure: input.disclosure,
      identityRef: input.identityRef,
      expectedLanguage: input.expectedLanguage ?? opportunity.observations[0]?.language ?? undefined,
      disclosureRequired: input.disclosureRequired,
      generatorVersion: FORUM_DRAFT_GENERATOR_VERSION
    }, createdById, { currency: "USD", total: 0, mode: "deterministic" });
  }

  async createDraft(
    id: string,
    input: CreateForumDraftDto,
    createdById: string,
    cost: Prisma.InputJsonObject = { currency: "USD", total: 0, mode: "operator" }
  ) {
    return this.prisma.$transaction(async (tx) => {
      await lockPlan(tx, id);
      const plan = await tx.crowdPlacementPlan.findUnique({
        where: { id },
        include: { targetLink: true, projectRun: { select: { status: true } } }
      });
      if (!plan) throw new NotFoundException("Crowd placement plan not found");
      assertPlanMutable(plan.status, { allowApproved: true });
      assertProjectRunAllowsPlanning(plan.projectRun.status);
      const accountId = parseSiteAccountIdentity(input.identityRef);
      const account = await tx.siteAccountCredential.findFirst({
        where: { id: accountId, siteId: plan.siteId },
        select: { id: true, emailAccount: { select: { status: true } } }
      });
      if (!account) throw new BadRequestException("identityRef must reference an existing account bound to this site");
      if (!account.emailAccount || ["failed", "disabled"].includes(account.emailAccount.status)) {
        throw new ConflictException("account_circuit_breaker_open");
      }
      const draftNow = Date.now();
      const [accountHourlyDrafts, accountDailyDrafts] = await Promise.all([
        tx.forumDraftRevision.count({
          where: {
            identityRef: input.identityRef,
            createdAt: { gte: new Date(draftNow - 60 * 60_000) }
          }
        }),
        tx.forumDraftRevision.count({
          where: {
            identityRef: input.identityRef,
            createdAt: { gte: new Date(draftNow - 24 * 60 * 60_000) }
          }
        })
      ]);
      const limits = crowdPlanningLimits();
      if (accountHourlyDrafts >= limits.accountDraftsPerHour || accountDailyDrafts >= limits.accountDraftsPerDay) {
        throw new ConflictException("account_rate_limit_exhausted");
      }

      const opportunity = await tx.crowdOpportunity.findFirst({
        where: { id: input.opportunityId, planId: id },
        include: { observations: { orderBy: { observedAt: "desc" }, take: 1 } }
      });
      if (!opportunity) throw new BadRequestException("Opportunity does not belong to this plan");
      if (opportunity.status !== CrowdOpportunityStatus.eligible || !WRITABLE_OPPORTUNITY_ACTIONS.has(opportunity.recommendedAction)) {
        throw new BadRequestException("Only an eligible reply_existing/create_topic opportunity can have an approvable draft");
      }

      const hash = contentHash({
        action: opportunity.recommendedAction,
        title: input.title,
        body: input.body,
        targetUrl: plan.targetLink.url,
        disclosure: input.disclosure
      });
      const duplicateContent = await tx.forumDraftRevision.count({
        where: { contentHash: hash, plan: { projectId: plan.projectId }, NOT: { planId: id } }
      }) > 0;
      const evaluation = evaluateForumDraft({
        action: opportunity.recommendedAction,
        title: input.title,
        body: input.body,
        targetUrl: plan.targetLink.url,
        disclosure: input.disclosure,
        disclosureRequired: input.disclosureRequired,
        expectedLanguage: input.expectedLanguage ?? opportunity.observations[0]?.language ?? undefined,
        duplicateContent
      });
      const aggregate = await tx.forumDraftRevision.aggregate({ where: { planId: id }, _max: { revision: true } });
      const revisionNumber = (aggregate._max.revision ?? 0) + 1;
      const now = new Date();

      const revokedApprovals = await tx.forumApproval.updateMany({
        where: { planId: id, decision: ForumApprovalDecision.approved, revokedAt: null },
        data: { revokedAt: now, revocationReason: "draft_changed", ...CROWD_PLACEMENT_WRITER }
      });
      await tx.crowdDispatchOutbox.updateMany({
        where: { planId: id, state: { in: [CrowdDispatchState.blocked, CrowdDispatchState.ready] } },
        data: { state: CrowdDispatchState.cancelled, lastError: "draft_changed" }
      });
      if (revokedApprovals.count) {
        await tx.auditEvent.create({
          data: {
            userId: createdById,
            action: "crowd.approval.draft_changed",
            entity: "crowd_placement_plan",
            entityId: id,
            metadata: {
              opportunityId: opportunity.id,
              revokedApprovals: revokedApprovals.count,
              externalWriteCreated: false
            }
          }
        });
      }
      const revision = await tx.forumDraftRevision.create({
        data: {
          planId: id,
          opportunityId: opportunity.id,
          revision: revisionNumber,
          action: opportunity.recommendedAction,
          title: input.title?.trim() || null,
          body: input.body.trim(),
          targetUrl: plan.targetLink.url,
          disclosure: input.disclosure?.trim() || null,
          identityRef: input.identityRef,
          contentHash: hash,
          contextHash: opportunity.contextHash,
          generatorVersion: input.generatorVersion?.trim() || "operator-v1",
          policyVersion: CROWD_POLICY_VERSION,
          evaluation: evaluation as unknown as Prisma.InputJsonValue,
          cost,
          createdById
        }
      });
      const status = evaluation.passed
        ? CrowdPlacementPlanStatus.awaiting_approval
        : CrowdPlacementPlanStatus.drafted;
      await tx.crowdPlacementPlan.update({
        where: { id },
        data: {
          selectedOpportunityId: opportunity.id,
          selectedDraftRevisionId: revision.id,
          activeApprovalId: null,
          status,
          statusReason: evaluation.failedReasonCodes[0] ?? null,
          policyVersion: CROWD_POLICY_VERSION,
          riskFlags: evaluation.passed
            ? { set: ["shadow_mode_write_disabled"] }
            : { set: ["shadow_mode_write_disabled", ...evaluation.failedReasonCodes] }
        }
      });
      if (evaluation.passed) {
        await tx.crowdPlanRun.update({
          where: { id: plan.planRunId },
          data: { status: "awaiting_approval", counters: await countersForRun(tx, plan.planRunId) }
        });
        await tx.projectRun.updateMany({
          where: { id: plan.projectRunId, status: { in: [ProjectRunStatus.planning, ProjectRunStatus.awaiting_approval] } },
          data: { status: ProjectRunStatus.awaiting_approval }
        });
        await tx.project.updateMany({
          where: { id: plan.projectId, status: { in: [ProjectStatus.planning, ProjectStatus.awaiting_approval] } },
          data: { status: ProjectStatus.awaiting_approval }
        });
      } else {
        await tx.crowdPlanRun.update({
          where: { id: plan.planRunId },
          data: { counters: await countersForRun(tx, plan.planRunId) }
        });
      }
      return { revision, evaluation, planStatus: status, externalWriteCreated: false };
    });
  }

  async decide(id: string, input: CrowdPlanDecisionDto, operatorId: string, idempotencyKey: string) {
    await this.refreshApprovalValidity();
    const key = idempotencyKey.trim();
    if (!key || key.length > 200) throw new BadRequestException("A non-empty Idempotency-Key header up to 200 characters is required");
    const requestDigest = stableHash({
      planId: id,
      operatorId,
      decision: input.decision,
      opportunityId: input.opportunityId,
      draftRevisionId: input.draftRevisionId,
      comment: input.comment?.trim() || null,
      ttlMinutes: input.ttlMinutes ?? CROWD_APPROVAL_TTL_MINUTES,
      placementWriteConfirmed: input.placementWriteConfirmed === true,
      termsAccepted: input.termsAccepted === true
    });

    return this.prisma.$transaction(async (tx) => {
      await lockPlan(tx, id);
      const replay = await tx.forumApproval.findUnique({ where: { idempotencyKey: key } });
      if (replay) {
        if (
          replay.planId !== id
          || replay.decision !== input.decision
          || replay.operatorId !== operatorId
          || replay.opportunityId !== input.opportunityId
          || replay.draftRevisionId !== input.draftRevisionId
          || (replay.requestDigest != null && replay.requestDigest !== requestDigest)
        ) {
          throw new ConflictException("Idempotency-Key is already bound to a different decision");
        }
        const dispatchOutbox = await tx.crowdDispatchOutbox.findUnique({ where: { approvalId: replay.id } });
        return { approval: replay, dispatchOutbox, replayed: true, externalWriteCreated: false };
      }

      const plan = await tx.crowdPlacementPlan.findUnique({
        where: { id },
        include: {
          targetLink: true,
          site: true,
          projectRun: { select: { status: true } }
        }
      });
      if (!plan) throw new NotFoundException("Crowd placement plan not found");
      assertPlanMutable(plan.status);
      assertProjectRunAllowsPlanning(plan.projectRun.status);

      const [opportunity, draft] = await Promise.all([
        tx.crowdOpportunity.findFirst({ where: { id: input.opportunityId, planId: id } }),
        tx.forumDraftRevision.findFirst({ where: { id: input.draftRevisionId, planId: id } })
      ]);
      if (!opportunity || !draft || draft.opportunityId !== opportunity.id) {
        throw new BadRequestException("Decision must reference an opportunity and draft from this exact plan");
      }
      if (plan.selectedOpportunityId !== opportunity.id || plan.selectedDraftRevisionId !== draft.id) {
        throw new ConflictException("Decision references a stale opportunity or draft revision");
      }
      if (draft.contextHash !== opportunity.contextHash || draft.policyVersion !== plan.policyVersion) {
        throw new ConflictException("Frozen context or policy version changed; create a new draft");
      }

      let scenario: { id: string; version: number } | null = null;
      let permission: { id: string; registryDigest: string; documentHash: string | null; scope: string[] } | null = null;
      let account: { id: string; emailAccount: { status: string } | null } | null = null;
      let expiresAt: Date | null = null;
      if (input.decision === ForumApprovalDecision.approved) {
        if (input.placementWriteConfirmed !== true || input.termsAccepted !== true) {
          throw new BadRequestException("Approval requires placementWriteConfirmed=true and termsAccepted=true");
        }
        if (plan.status !== CrowdPlacementPlanStatus.awaiting_approval || !evaluationPassed(draft.evaluation)) {
          throw new BadRequestException("Draft policy evaluation must pass before approval");
        }
        if (opportunity.status !== CrowdOpportunityStatus.eligible || !WRITABLE_OPPORTUNITY_ACTIONS.has(opportunity.recommendedAction)) {
          throw new BadRequestException("Opportunity is not eligible for approval");
        }
        const now = new Date();
        [scenario, permission, account] = await Promise.all([
          tx.siteScenario.findFirst({
            where: {
              siteId: plan.siteId,
              status: SiteStatus.active,
              lastSmokeStatus: "succeeded",
              lastSmokeJobId: { not: null }
            },
            orderBy: { version: "desc" },
            select: { id: true, version: true }
          }),
          tx.sitePermissionEvidence.findFirst({
            where: {
              siteId: plan.siteId,
              ...activeSitePermissionWhere(now),
              scope: { hasEvery: requiredPermissionScopes(opportunity.recommendedAction) }
            },
            orderBy: { createdAt: "desc" },
            select: { id: true, registryDigest: true, documentHash: true, scope: true }
          }),
          tx.siteAccountCredential.findFirst({
            where: { id: parseSiteAccountIdentity(draft.identityRef), siteId: plan.siteId },
            select: { id: true, emailAccount: { select: { status: true } } }
          })
        ]);
        if (!scenario) throw new ForbiddenException("No active passed-smoke scenario is available for this site");
        if (!permission) {
          throw new ForbiddenException({
            message: "Exact forum action permission is missing",
            requiredScopes: requiredPermissionScopes(opportunity.recommendedAction)
          });
        }
        if (!account?.emailAccount || ["failed", "disabled"].includes(account.emailAccount.status)) {
          throw new ForbiddenException("The frozen site account is not active or is no longer bound to this site");
        }
        expiresAt = new Date(now.getTime() + (input.ttlMinutes ?? CROWD_APPROVAL_TTL_MINUTES) * 60_000);
      }

      const snapshot = {
        version: 1,
        plan: {
          id: plan.id,
          projectId: plan.projectId,
          projectRunId: plan.projectRunId,
          siteId: plan.siteId,
          targetLinkId: plan.targetLinkId,
          policyVersion: plan.policyVersion
        },
        opportunity: {
          id: opportunity.id,
          canonicalUrl: opportunity.canonicalUrl,
          action: opportunity.recommendedAction,
          contextHash: opportunity.contextHash,
          termsPolicyHash: opportunity.termsPolicyHash
        },
        draft: {
          id: draft.id,
          revision: draft.revision,
          contentHash: draft.contentHash,
          identityRef: draft.identityRef,
          targetUrl: draft.targetUrl
        },
        scenario,
        permission: permission ? { ...permission, scope: [...permission.scope].sort() } : null,
        account: account ? { id: account.id } : null,
        decision: input.decision
      };
      const snapshotHash = stableHash(snapshot);
      const now = new Date();
      await tx.forumApproval.updateMany({
        where: { planId: id, decision: ForumApprovalDecision.approved, revokedAt: null },
        data: { revokedAt: now, revocationReason: "superseded_by_decision", ...CROWD_PLACEMENT_WRITER }
      });
      await tx.crowdDispatchOutbox.updateMany({
        where: { planId: id, state: { in: [CrowdDispatchState.blocked, CrowdDispatchState.ready] } },
        data: { state: CrowdDispatchState.cancelled, lastError: "superseded_by_decision" }
      });
      const approval = await tx.forumApproval.create({
        data: {
          planId: id,
          opportunityId: opportunity.id,
          draftRevisionId: draft.id,
          decision: input.decision,
          operatorId,
          snapshotHash,
          scenarioId: scenario?.id,
          scenarioVersion: scenario?.version,
          permissionEvidenceId: permission?.id,
          termsPolicyHash: opportunity.termsPolicyHash,
          policyVersion: plan.policyVersion,
          idempotencyKey: key,
          requestDigest,
          expiresAt,
          comment: input.comment?.trim() || null,
          ...CROWD_PLACEMENT_WRITER,
        }
      });
      let dispatchOutbox = null;
      if (input.decision === ForumApprovalDecision.approved) {
        const dispatchPlan = planForumDispatch({
          engine: opportunity.engine,
          action: opportunity.recommendedAction,
          contextUrl: opportunity.canonicalUrl,
          title: draft.title,
          body: draft.body,
          identityRef: draft.identityRef,
          targetUrl: draft.targetUrl,
          snapshotHash,
          termsPolicyHash: opportunity.termsPolicyHash
        });
        const fallbackPayload = {
          version: 1,
          adapterSupported: false,
          reason: dispatchPlan.supported ? null : dispatchPlan.reason,
          contextUrl: opportunity.canonicalUrl,
          action: opportunity.recommendedAction,
          title: draft.title,
          body: draft.body,
          identityRef: draft.identityRef,
          targetUrl: draft.targetUrl,
          snapshotHash,
          termsPolicyHash: opportunity.termsPolicyHash,
          externalWriteCreated: false
        };
        const payload = dispatchPlan.supported ? dispatchPlan.envelope : fallbackPayload;
        const blockedReasons = [
          "shadow_mode_write_disabled",
          ...(!dispatchPlan.supported ? [dispatchPlan.reason] : [])
        ];
        dispatchOutbox = await tx.crowdDispatchOutbox.create({
          data: {
            planId: id,
            approvalId: approval.id,
            state: CrowdDispatchState.blocked,
            adapterKey: dispatchPlan.adapterKey,
            action: opportunity.recommendedAction,
            payload: payload as unknown as Prisma.InputJsonValue,
            snapshotHash,
            dedupeKey: dispatchPlan.supported
              ? dispatchPlan.envelope.dedupeKey
              : stableHash({ snapshotHash, reason: dispatchPlan.reason, state: "blocked" }),
            blockedReasons
          }
        });
      }
      const status = decisionPlanStatus(input.decision);
      await tx.crowdPlacementPlan.update({
        where: { id },
        data: {
          status,
          statusReason: input.decision === ForumApprovalDecision.approved ? "shadow_mode_write_disabled" : input.decision,
          activeApprovalId: input.decision === ForumApprovalDecision.approved ? approval.id : null
        }
      });
      await tx.crowdPlanRun.update({
        where: { id: plan.planRunId },
        data: { counters: await countersForRun(tx, plan.planRunId) }
      });
      await tx.auditEvent.create({
        data: {
          userId: operatorId,
          action: `crowd.decision.${input.decision}`,
          entity: "forum_approval",
          entityId: approval.id,
          metadata: {
            planId: id,
            opportunityId: approval.opportunityId,
            draftRevisionId: approval.draftRevisionId,
            snapshotHash: approval.snapshotHash,
            expiresAt: approval.expiresAt?.toISOString() ?? null,
            dispatchOutboxId: dispatchOutbox?.id ?? null,
            dispatchState: dispatchOutbox?.state ?? null,
            placementWriteConfirmed: input.placementWriteConfirmed === true,
            termsAccepted: input.termsAccepted === true,
            externalWriteCreated: false
          }
        }
      });
      return { approval, dispatchOutbox, replayed: false, frozenSnapshot: snapshot, externalWriteCreated: false };
    });
  }

  async cancel(id: string) {
    return this.prisma.$transaction(async (tx) => {
      await lockPlan(tx, id);
      const plan = await tx.crowdPlacementPlan.findUnique({
        where: { id },
        include: { projectRun: { select: { executionOwner: true } } }
      });
      if (!plan) throw new NotFoundException("Crowd placement plan not found");
      if (plan.status === CrowdPlacementPlanStatus.cancelled) return plan;
      if (plan.projectRun.executionOwner === "vnext") {
        throw new ConflictException({
          message: "This plan is owned by the VNext project conveyor; pause or stop the project instead",
          code: "crowd_vnext_project_control_required"
        });
      }
      const startedMutation = await tx.crowdDispatchOutbox.findFirst({
        where: { planId: id, mutationStartedAt: { not: null }, state: { in: [CrowdDispatchState.dispatching, CrowdDispatchState.dispatched] } },
        select: { id: true }
      });
      if (startedMutation) {
        throw new ConflictException({
          message: "Crowd placement cannot be cancelled after the external mutation checkpoint; reconciliation is required",
          code: "crowd_mutation_already_started"
        });
      }
      const now = new Date();
      await tx.forumApproval.updateMany({
        where: { planId: id, decision: ForumApprovalDecision.approved, revokedAt: null },
        data: { revokedAt: now, revocationReason: "plan_cancelled", ...CROWD_PLACEMENT_WRITER }
      });
      const pendingOutbox = await tx.crowdDispatchOutbox.findMany({
        where: { planId: id, state: { in: [CrowdDispatchState.blocked, CrowdDispatchState.ready] } },
        select: { jobId: true }
      });
      const jobIds = pendingOutbox.map((item) => item.jobId).filter((jobId): jobId is string => Boolean(jobId));
      await tx.crowdDispatchOutbox.updateMany({
        where: { planId: id, state: { in: [CrowdDispatchState.blocked, CrowdDispatchState.ready] } },
        data: { state: CrowdDispatchState.cancelled, lastError: "plan_cancelled" }
      });
      if (jobIds.length) {
        await tx.job.updateMany({
          where: { id: { in: jobIds }, status: { in: ["queued", "retrying"] } },
          data: { status: "cancelled", finalReason: "plan_cancelled", finishedAt: now, ...CROWD_PLACEMENT_WRITER }
        });
        await tx.resourceLease.updateMany({
          where: { jobId: { in: jobIds }, status: "active" },
          data: { status: "released", releasedAt: now, reason: "plan_cancelled", ...CROWD_PLACEMENT_WRITER }
        });
      }
      return tx.crowdPlacementPlan.update({
        where: { id },
        data: { status: CrowdPlacementPlanStatus.cancelled, statusReason: "operator_cancelled", activeApprovalId: null }
      });
    });
  }

  async stopProjectRun(projectId: string, projectRunId: string, reason = "project_run_stopped") {
    return this.prisma.$transaction(async (tx) => {
      await lockProjectLifecycle(tx, projectId);
      const projectRun = await tx.projectRun.findFirst({
        where: { id: projectRunId, projectId, status: ProjectRunStatus.stopped },
        orderBy: { sequence: "desc" },
        select: { id: true, executionOwner: true }
      });
      if (!projectRun) return { plans: 0, approvals: 0, outbox: 0 };
      const now = new Date();
      const approvals = await tx.forumApproval.updateMany({
        where: {
          plan: { projectRunId: projectRun.id },
          decision: ForumApprovalDecision.approved,
          revokedAt: null
        },
        data: { revokedAt: now, revocationReason: reason, ...CROWD_PLACEMENT_WRITER }
      });
      const dispatches = await tx.crowdDispatchOutbox.findMany({
        where: { plan: { projectRunId: projectRun.id } },
        select: { id: true, planId: true, jobId: true, placementConveyorId: true, state: true, mutationStartedAt: true }
      });
      const vnextPlanIds = projectRun.executionOwner === "vnext"
        ? [...new Set(dispatches
          .filter((item) => item.placementConveyorId && (
            item.state === CrowdDispatchState.blocked
            || item.state === CrowdDispatchState.ready
            || item.state === CrowdDispatchState.dispatching
          ))
          .map((item) => item.planId))]
        : [];
      const pendingJobIds = dispatches
        .filter((item) => !item.mutationStartedAt && item.jobId)
        .map((item) => item.jobId!)
        .filter(Boolean);
      const mutationPlanIds = [...new Set(dispatches.filter((item) => item.mutationStartedAt).map((item) => item.planId))];
      const outbox = await tx.crowdDispatchOutbox.updateMany({
        where: {
          plan: { projectRunId: projectRun.id },
          placementConveyorId: null,
          state: { in: [CrowdDispatchState.blocked, CrowdDispatchState.ready] }
        },
        data: { state: CrowdDispatchState.cancelled, lastError: reason }
      });
      if (vnextPlanIds.length) {
        await tx.crowdDispatchOutbox.updateMany({
          where: { planId: { in: vnextPlanIds }, state: { in: [CrowdDispatchState.blocked, CrowdDispatchState.ready, CrowdDispatchState.dispatching] } },
          data: { lastError: "project_stopped_vnext_reconciliation" }
        });
      }
      await tx.crowdDispatchOutbox.updateMany({
        where: { plan: { projectRunId: projectRun.id }, mutationStartedAt: { not: null }, state: CrowdDispatchState.dispatching },
        data: { lastError: "project_stopped_after_mutation", reconcileRequiredAt: now }
      });
      if (pendingJobIds.length) {
        await tx.job.updateMany({
          where: { id: { in: pendingJobIds }, status: { in: ["queued", "retrying"] } },
          data: { status: "cancelled", finalReason: reason, finishedAt: now, ...CROWD_PLACEMENT_WRITER }
        });
        await tx.resourceLease.updateMany({
          where: { jobId: { in: pendingJobIds }, status: "active" },
          data: { status: "released", releasedAt: now, reason, ...CROWD_PLACEMENT_WRITER }
        });
      }
      const plans = await tx.crowdPlacementPlan.updateMany({
        where: {
          projectRunId: projectRun.id,
          ...([...mutationPlanIds, ...vnextPlanIds].length ? { id: { notIn: [...new Set([...mutationPlanIds, ...vnextPlanIds])] } } : {}),
          status: { notIn: [CrowdPlacementPlanStatus.cancelled, CrowdPlacementPlanStatus.rejected] }
        },
        data: {
          status: CrowdPlacementPlanStatus.cancelled,
          statusReason: reason,
          activeApprovalId: null
        }
      });
      if (mutationPlanIds.length) {
        await tx.crowdPlacementPlan.updateMany({
          where: { id: { in: mutationPlanIds } },
          data: { status: CrowdPlacementPlanStatus.manual_review, statusReason: "project_stopped_after_mutation", nextVerificationAt: now }
        });
      }
      if (vnextPlanIds.length) {
        await tx.crowdPlacementPlan.updateMany({
          where: { id: { in: vnextPlanIds }, status: { not: CrowdPlacementPlanStatus.verified } },
          data: { status: CrowdPlacementPlanStatus.manual_review, statusReason: "project_stopped_vnext_reconciliation", nextVerificationAt: now }
        });
      }
      await tx.crowdPlanRun.updateMany({
        where: { projectRunId: projectRun.id, status: { not: "cancelled" } },
        data: { status: mutationPlanIds.length || vnextPlanIds.length ? "manual_review" : "cancelled" }
      });
      return { plans: plans.count, approvals: approvals.count, outbox: outbox.count };
    });
  }

  async refreshApprovalValidity(now = new Date()) {
    const approvals = await this.prisma.forumApproval.findMany({
      where: {
        decision: ForumApprovalDecision.approved,
        revokedAt: null,
        dispatchOutbox: { is: { state: { in: [CrowdDispatchState.blocked, CrowdDispatchState.ready] } } }
      },
      orderBy: { createdAt: "asc" },
      take: 200,
      include: {
        plan: {
          select: {
            id: true,
            activeApprovalId: true,
            selectedOpportunityId: true,
            selectedDraftRevisionId: true,
            policyVersion: true,
            projectId: true,
            projectRunId: true,
            planRunId: true,
            siteId: true,
            targetLinkId: true,
            projectRun: { select: { executionOwner: true } }
          }
        },
        opportunity: {
          select: {
            id: true,
            canonicalUrl: true,
            recommendedAction: true,
            contextHash: true,
            termsPolicyHash: true
          }
        },
        draftRevision: {
          select: {
            id: true,
            revision: true,
            contentHash: true,
            identityRef: true,
            targetUrl: true,
            contextHash: true,
            policyVersion: true
          }
        },
        scenario: {
          select: { id: true, version: true, status: true, lastSmokeStatus: true, lastSmokeJobId: true }
        },
        permissionEvidence: {
          select: {
            id: true,
            registryDigest: true,
            documentHash: true,
            scope: true,
            revokedAt: true,
            validUntil: true
          }
        },
        dispatchOutbox: {
          select: {
            placementConveyor: { select: { projectRun: { select: { executionAdmittedAt: true } } } }
          }
        },
      }
    });
    const accountIdByApproval = new Map(approvals.map((approval) => [
      approval.id,
      tryParseSiteAccountIdentity(approval.draftRevision.identityRef)
    ]));
    const accountIds = [...new Set([...accountIdByApproval.values()].filter(Boolean))];
    const accounts = accountIds.length
      ? await this.prisma.siteAccountCredential.findMany({
          where: { id: { in: accountIds } },
          select: { id: true, siteId: true, emailAccount: { select: { status: true } } }
        })
      : [];
    const accountState = new Map(accounts.map((account) => [account.id, {
      siteId: account.siteId,
      active: Boolean(account.emailAccount && !["failed", "disabled"].includes(account.emailAccount.status))
    }]));
    const invalid: Array<{
      approval: (typeof approvals)[number];
      reason: "approval_expired" | "snapshot_changed";
    }> = [];
    for (const approval of approvals) {
      if (approval.plan.projectRun.executionOwner === "vnext"
        || approval.dispatchOutbox?.placementConveyor?.projectRun?.executionAdmittedAt) continue;
      if (approval.expiresAt && approval.expiresAt.getTime() <= now.getTime()) {
        invalid.push({ approval, reason: "approval_expired" });
        continue;
      }
      const exactScopes = requiredPermissionScopes(approval.opportunity.recommendedAction);
      const permissionValid = approval.permissionEvidence
        && approval.permissionEvidence.revokedAt === null
        && (!approval.permissionEvidence.validUntil || approval.permissionEvidence.validUntil.getTime() > now.getTime())
        && exactScopes.every((scope) => approval.permissionEvidence!.scope.includes(scope));
      const scenarioValid = approval.scenario
        && approval.scenario.id === approval.scenarioId
        && approval.scenario.version === approval.scenarioVersion
        && approval.scenario.status === SiteStatus.active
        && approval.scenario.lastSmokeStatus === "succeeded"
        && Boolean(approval.scenario.lastSmokeJobId);
      const accountId = accountIdByApproval.get(approval.id) ?? "";
      const reconstructedSnapshot = {
        version: 1,
        plan: {
          id: approval.plan.id,
          projectId: approval.plan.projectId,
          projectRunId: approval.plan.projectRunId,
          siteId: approval.plan.siteId,
          targetLinkId: approval.plan.targetLinkId,
          policyVersion: approval.plan.policyVersion
        },
        opportunity: {
          id: approval.opportunity.id,
          canonicalUrl: approval.opportunity.canonicalUrl,
          action: approval.opportunity.recommendedAction,
          contextHash: approval.opportunity.contextHash,
          termsPolicyHash: approval.opportunity.termsPolicyHash
        },
        draft: {
          id: approval.draftRevision.id,
          revision: approval.draftRevision.revision,
          contentHash: approval.draftRevision.contentHash,
          identityRef: approval.draftRevision.identityRef,
          targetUrl: approval.draftRevision.targetUrl
        },
        scenario: approval.scenario ? { id: approval.scenario.id, version: approval.scenario.version } : null,
        permission: approval.permissionEvidence ? {
          id: approval.permissionEvidence.id,
          registryDigest: approval.permissionEvidence.registryDigest,
          documentHash: approval.permissionEvidence.documentHash,
          scope: [...approval.permissionEvidence.scope].sort()
        } : null,
        account: accountId ? { id: accountId } : null,
        decision: approval.decision
      };
      const snapshotValid = approval.plan.activeApprovalId === approval.id
        && approval.plan.selectedOpportunityId === approval.opportunityId
        && approval.plan.selectedDraftRevisionId === approval.draftRevisionId
        && approval.plan.policyVersion === approval.policyVersion
        && approval.opportunity.termsPolicyHash === approval.termsPolicyHash
        && approval.opportunity.contextHash === approval.draftRevision.contextHash
        && approval.draftRevision.policyVersion === approval.policyVersion
        && accountState.get(accountId)?.siteId === approval.plan.siteId
        && accountState.get(accountId)?.active === true
        && stableHash(reconstructedSnapshot) === approval.snapshotHash;
      if (!permissionValid || !scenarioValid || !snapshotValid) {
        invalid.push({ approval, reason: "snapshot_changed" });
      }
    }
    if (!invalid.length) return { revoked: 0 };

    return this.prisma.$transaction(async (tx) => {
      let revoked = 0;
      for (const item of invalid) {
        await lockPlan(tx, item.approval.plan.id);
        const admitted = await tx.crowdDispatchOutbox.findUnique({
          where: { approvalId: item.approval.id },
          select: {
            plan: { select: { projectRun: { select: { executionOwner: true } } } },
            placementConveyor: { select: { projectRun: { select: { executionAdmittedAt: true } } } },
          },
        });
        if (admitted?.plan.projectRun.executionOwner === "vnext"
          || admitted?.placementConveyor?.projectRun?.executionAdmittedAt) continue;
        const changed = await tx.forumApproval.updateMany({
          where: { id: item.approval.id, revokedAt: null },
          data: { revokedAt: now, revocationReason: item.reason, ...CROWD_PLACEMENT_WRITER }
        });
        if (!changed.count) continue;
        revoked += changed.count;
        const pendingDispatches = typeof tx.crowdDispatchOutbox.findMany === "function"
          ? await tx.crowdDispatchOutbox.findMany({
              where: {
                approvalId: item.approval.id,
                state: { in: [CrowdDispatchState.blocked, CrowdDispatchState.ready] },
                jobId: { not: null }
              },
              select: { jobId: true }
            })
          : [];
        const pendingJobIds = pendingDispatches.map((dispatch) => dispatch.jobId).filter((jobId): jobId is string => Boolean(jobId));
        await tx.crowdDispatchOutbox.updateMany({
          where: {
            approvalId: item.approval.id,
            state: { in: [CrowdDispatchState.blocked, CrowdDispatchState.ready] }
          },
          data: { state: CrowdDispatchState.cancelled, lastError: item.reason }
        });
        if (pendingJobIds.length) {
          await tx.job.updateMany({
            where: { id: { in: pendingJobIds }, status: { in: ["queued", "retrying"] } },
            data: { status: "cancelled", finalReason: item.reason, finishedAt: now, ...CROWD_PLACEMENT_WRITER }
          });
          await tx.resourceLease.updateMany({
            where: { jobId: { in: pendingJobIds }, status: "active" },
            data: { status: "released", releasedAt: now, reason: item.reason, ...CROWD_PLACEMENT_WRITER }
          });
        }
        await tx.crowdPlacementPlan.updateMany({
          where: { id: item.approval.plan.id, activeApprovalId: item.approval.id },
          data: {
            status: CrowdPlacementPlanStatus.awaiting_approval,
            statusReason: item.reason,
            activeApprovalId: null
          }
        });
        await tx.crowdPlanRun.update({
          where: { id: item.approval.plan.planRunId },
          data: { status: "awaiting_approval" }
        });
        await tx.projectRun.updateMany({
          where: {
            id: item.approval.plan.projectRunId,
            status: { notIn: [ProjectRunStatus.paused, ProjectRunStatus.stopped] }
          },
          data: { status: ProjectRunStatus.awaiting_approval }
        });
        await tx.project.updateMany({
          where: {
            id: item.approval.plan.projectId,
            status: { notIn: [ProjectStatus.paused, ProjectStatus.stopped] }
          },
          data: { status: ProjectStatus.awaiting_approval }
        });
        await tx.auditEvent.create({
          data: {
            action: `crowd.approval.${item.reason}`,
            entity: "forum_approval",
            entityId: item.approval.id,
            metadata: {
              planId: item.approval.plan.id,
              snapshotHash: item.approval.snapshotHash,
              reason: item.reason,
              externalWriteCreated: false
            }
          }
        });
      }
      return { revoked };
    });
  }

  async getVerifications(id: string) {
    const exists = await this.prisma.crowdPlacementPlan.count({ where: { id } });
    if (!exists) throw new NotFoundException("Crowd placement plan not found");
    return this.prisma.crowdVerificationCheck.findMany({ where: { planId: id }, orderBy: { checkedAt: "desc" } });
  }

  queueDisabled(): never {
    throw new ConflictException({
      message: "External forum writes are disabled in Crowd Placement MVP-A shadow mode",
      shadowMode: true,
      externalWriteEnabled: false
    });
  }
}

function assertExactIds(label: string, expected: string[], actual: string[]) {
  const found = new Set(actual);
  const missing = expected.filter((id) => !found.has(id));
  if (missing.length) throw new BadRequestException({ message: `Unknown or ineligible ${label}`, ids: missing });
}

function assertProjectRunAllowsPlanning(status: ProjectRunStatus) {
  if (!PLANNING_RUN_STATUSES.has(status)) {
    throw new ConflictException(`Project run status ${status} does not allow crowd planning`);
  }
}

function assertPlanMutable(status: CrowdPlacementPlanStatus, options: { allowApproved?: boolean } = {}) {
  if (TERMINAL_PLAN_STATUSES.has(status)) throw new ConflictException(`Crowd plan status ${status} is terminal`);
  if (status === CrowdPlacementPlanStatus.approved && !options.allowApproved) {
    throw new ConflictException("Approved snapshot is immutable; create a new plan after revocation");
  }
}

function validateSiteUrl(raw: string, expectedDomain: string) {
  let normalized: string;
  try {
    normalized = normalizeForumUrl(raw);
  } catch (error) {
    throw new BadRequestException(error instanceof Error ? error.message : "Invalid forum URL");
  }
  const actualDomain = normalizeDomain(new URL(normalized).hostname);
  if (actualDomain !== normalizeDomain(expectedDomain)) {
    throw new BadRequestException(`Forum URL must belong to site domain ${expectedDomain}`);
  }
  return normalized;
}

function assertJsonSize(value: unknown, maxBytes: number, field: string) {
  if (value === undefined) return;
  if (Buffer.byteLength(JSON.stringify(value), "utf8") > maxBytes) {
    throw new BadRequestException(`${field} exceeds ${maxBytes} bytes`);
  }
}

function targetUrlAlreadyPresent(contextExcerpt: string | undefined, targetUrl: string) {
  if (!contextExcerpt?.trim()) return false;
  let target: string;
  try {
    target = normalizeForumUrl(targetUrl).replace(/\/$/u, "");
  } catch {
    return false;
  }
  const urls = contextExcerpt.match(/https?:\/\/[^\s<>"'\])}]+/giu) ?? [];
  return urls.some((value) => {
    try {
      return normalizeForumUrl(value.replace(/[.,;:!?]+$/u, "")).replace(/\/$/u, "") === target;
    } catch {
      return false;
    }
  });
}

function maskEmail(email: string) {
  const [local = "", domain = ""] = email.split("@");
  const visible = local.slice(0, Math.min(2, local.length));
  return `${visible}${"*".repeat(Math.max(3, local.length - visible.length))}@${domain}`;
}

function parseSiteAccountIdentity(identityRef: string) {
  const match = /^site-account:([A-Za-z0-9._-]+)$/u.exec(identityRef.trim());
  if (!match) throw new BadRequestException("identityRef must use site-account:<credential-id>");
  return match[1]!;
}

function tryParseSiteAccountIdentity(identityRef: string) {
  const match = /^site-account:([A-Za-z0-9._-]+)$/u.exec(identityRef.trim());
  return match?.[1] ?? "";
}

function collectionRequest(value: Prisma.JsonValue | null): CollectCrowdPlanDto {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const record = value as Record<string, unknown>;
  return {
    seedUrls: Array.isArray(record.seedUrls)
      ? record.seedUrls.filter((item): item is string => typeof item === "string").slice(0, 10)
      : undefined,
    maxPages: typeof record.maxPages === "number" ? record.maxPages : 10,
    maxDepth: typeof record.maxDepth === "number" ? record.maxDepth : 1,
    timeoutMs: typeof record.timeoutMs === "number" ? record.timeoutMs : 8_000
  };
}

function safeReason(error: unknown, fallback: string) {
  const raw = error instanceof Error ? error.message : fallback;
  return /^[a-z0-9_]{1,100}$/u.test(raw) ? raw : fallback;
}

function crowdPlanningLimits() {
  return {
    siteContextsPerHour: positiveEnv("CROWD_SITE_CONTEXTS_PER_HOUR", 20),
    siteContextsPerDay: positiveEnv("CROWD_SITE_CONTEXTS_PER_DAY", 100),
    projectPlansPerHour: positiveEnv("CROWD_PROJECT_PLANS_PER_HOUR", 25),
    projectPlansPerDay: positiveEnv("CROWD_PROJECT_PLANS_PER_DAY", 100),
    accountDraftsPerHour: positiveEnv("CROWD_ACCOUNT_DRAFTS_PER_HOUR", 10),
    accountDraftsPerDay: positiveEnv("CROWD_ACCOUNT_DRAFTS_PER_DAY", 50)
  };
}

function positiveEnv(name: string, fallback: number) {
  const value = Number(process.env[name]);
  return Number.isInteger(value) && value > 0 ? value : fallback;
}

function evaluationPassed(value: Prisma.JsonValue) {
  return Boolean(value && typeof value === "object" && !Array.isArray(value) && value.passed === true);
}

function decisionPlanStatus(decision: ForumApprovalDecision) {
  if (decision === ForumApprovalDecision.approved) return CrowdPlacementPlanStatus.approved;
  if (decision === ForumApprovalDecision.rejected) return CrowdPlacementPlanStatus.rejected;
  return CrowdPlacementPlanStatus.changes_requested;
}

async function lockPlan(tx: Prisma.TransactionClient, planId: string) {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`crowd-plan:${planId}`}))`;
}

async function lockProjectLifecycle(tx: Prisma.TransactionClient, projectId: string) {
  await tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${`project-status:${projectId}`}))`);
}

async function countersForRun(tx: Prisma.TransactionClient, planRunId: string): Promise<Prisma.InputJsonObject> {
  const [plans, opportunities, drafts, approvals] = await Promise.all([
    tx.crowdPlacementPlan.count({ where: { planRunId } }),
    tx.crowdOpportunity.count({ where: { plan: { planRunId } } }),
    tx.forumDraftRevision.count({ where: { plan: { planRunId } } }),
    tx.forumApproval.count({ where: { plan: { planRunId } } })
  ]);
  return { plans, opportunities, drafts, approvals };
}
