import { ConflictException, ForbiddenException } from "@nestjs/common";
import {
  CrowdOpportunityAction,
  CrowdOpportunityStatus,
  CrowdPlacementPlanStatus,
  ForumApprovalDecision,
  ProjectRunStatus,
  ProjectStatus
} from "@prisma/client";
import { describe, expect, it, vi } from "vitest";
import type { PrismaService } from "../prisma/prisma.service";
import { CrowdPlacementService } from "./crowd-placement.service";

describe("CrowdPlacementService shadow mode", () => {
  it("returns only planning runs and smoke-tested active sites as creation options", async () => {
    const projectFindMany = vi.fn(async () => []);
    const siteFindMany = vi.fn(async () => []);
    const prisma = {
      project: { findMany: projectFindMany },
      site: { findMany: siteFindMany }
    } as unknown as PrismaService;

    const result = await new CrowdPlacementService(prisma).getPlanningOptions();

    expect(projectFindMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        OR: expect.arrayContaining([
          expect.objectContaining({ runs: { some: { status: { in: expect.arrayContaining([
            ProjectRunStatus.queued,
            ProjectRunStatus.running,
            ProjectRunStatus.planning,
            ProjectRunStatus.awaiting_approval
          ]) } } } })
        ])
      })
    }));
    expect(siteFindMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        status: "active",
        automationAllowed: true,
        scenarios: { some: expect.objectContaining({ lastSmokeStatus: "succeeded", lastSmokeJobId: { not: null } }) }
      })
    }));
    expect(result.constraints).toMatchObject({ shadowMode: true, externalWriteEnabled: false });
  });

  it("creates isolated plans only for an eligible active smoke-tested site", async () => {
    const create = vi.fn(async ({ data }: { data: Record<string, any> }) => ({
      id: "plan-run-1",
      plans: data.plans.create
    }));
    const prisma = {
      project: { findUnique: vi.fn(async () => ({ id: "project-1", status: "running" })) },
      projectRun: { findUnique: vi.fn(async () => ({ id: "run-1", projectId: "project-1", status: ProjectRunStatus.running, executionOwner: "crowd" })) },
      targetLink: { findMany: vi.fn(async () => [{ id: "target-1" }]) },
      site: { findMany: vi.fn(async () => [{ id: "site-1", domain: "forum.example" }]) },
      crowdPlacementPlan: { findMany: vi.fn(async () => []) },
      crowdPlanRun: { create }
    } as unknown as PrismaService;

    const result = await new CrowdPlacementService(prisma).createPlans("project-1", {
      projectRunId: "run-1",
      items: [{ siteId: "site-1", targetLinkId: "target-1", seedUrl: "https://forum.example/section/" }]
    }, "operator-1");

    expect(result).toMatchObject({ id: "plan-run-1" });
    expect(create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        parameters: expect.objectContaining({ mode: "shadow", writeEnabled: false }),
        plans: {
          create: [expect.objectContaining({
            siteId: "site-1",
            targetLinkId: "target-1",
            seedUrl: "https://forum.example/section",
            riskFlags: ["shadow_mode_write_disabled"]
          })]
        }
      })
    }));
    expect((prisma as unknown as { job?: unknown }).job).toBeUndefined();
  });

  it("creates a dedicated planning run without scheduling ordinary jobs", async () => {
    const createProjectRun = vi.fn(async () => ({ id: "run-3", sequence: 3, status: ProjectRunStatus.planning }));
    const updateProject = vi.fn(async () => ({}));
    const createPlanRun = vi.fn(async ({ data }: { data: Record<string, any> }) => ({
      id: "plan-run-1",
      projectRunId: data.projectRunId,
      plans: data.plans.create
    }));
    const findProjectRun = vi.fn()
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ sequence: 2 });
    const tx = {
      $executeRaw: vi.fn(async () => 1),
      project: {
        findUnique: vi.fn(async () => ({ id: "project-1", status: ProjectStatus.draft })),
        update: updateProject
      },
      projectRun: { findFirst: findProjectRun, create: createProjectRun },
      targetLink: { findMany: vi.fn(async () => [{ id: "target-1" }]) },
      site: { findMany: vi.fn(async () => [{ id: "site-1", domain: "forum.example" }]) },
      crowdPlanRun: { create: createPlanRun }
    };
    const prisma = {
      $transaction: vi.fn(async (callback: (client: typeof tx) => Promise<unknown>) => callback(tx))
    } as unknown as PrismaService;

    const result = await new CrowdPlacementService(prisma).createPlans("project-1", {
      items: [{ siteId: "site-1", targetLinkId: "target-1", seedUrl: "https://forum.example/forum" }]
    }, "operator-1");

    expect(createProjectRun).toHaveBeenCalledWith({
      data: expect.objectContaining({
        projectId: "project-1",
        sequence: 3,
        status: ProjectRunStatus.planning,
        executionOwner: "crowd",
        startedById: "operator-1"
      })
    });
    expect(updateProject).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ placementWorkflow: "forum_approval", status: ProjectStatus.planning })
    }));
    expect(createPlanRun).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        projectRunId: "run-3",
        parameters: expect.objectContaining({ dedicatedPlanningRun: true, writeEnabled: false })
      })
    }));
    expect(result).toMatchObject({ projectRunId: "run-3" });
    expect((tx as unknown as { job?: unknown }).job).toBeUndefined();
  });

  it("rejects a site that did not pass the active-site eligibility query", async () => {
    const create = vi.fn();
    const prisma = {
      project: { findUnique: vi.fn(async () => ({ id: "project-1", status: "running" })) },
      projectRun: { findUnique: vi.fn(async () => ({ id: "run-1", projectId: "project-1", status: ProjectRunStatus.running, executionOwner: "crowd" })) },
      targetLink: { findMany: vi.fn(async () => [{ id: "target-1" }]) },
      site: { findMany: vi.fn(async () => []) },
      crowdPlacementPlan: { findMany: vi.fn(async () => []) },
      crowdPlanRun: { create }
    } as unknown as PrismaService;

    await expect(new CrowdPlacementService(prisma).createPlans("project-1", {
      projectRunId: "run-1",
      items: [{ siteId: "site-unsafe", targetLinkId: "target-1" }]
    }, "operator-1")).rejects.toThrow("Unknown or ineligible eligible active sites with a passed smoke");
    expect(create).not.toHaveBeenCalled();
  });

  it("does not add a new Crowd plan after the run ownership moved to VNext", async () => {
    const prisma = {
      project: { findUnique: vi.fn(async () => ({ id: "project-1", status: "queued" })) },
      projectRun: { findUnique: vi.fn(async () => ({ id: "run-1", projectId: "project-1", status: ProjectRunStatus.queued, executionOwner: "vnext" })) },
    } as unknown as PrismaService;

    await expect(new CrowdPlacementService(prisma).createPlans("project-1", {
      projectRunId: "run-1",
      items: [{ siteId: "site-1", targetLinkId: "target-1" }],
    }, "operator-1")).rejects.toThrow("planning is closed after VNext admission starts");
  });

  it("requires project-level control after a Crowd plan moves to VNext", async () => {
    const tx = {
      $executeRaw: vi.fn(async () => 1),
      crowdPlacementPlan: {
        findUnique: vi.fn(async () => ({
          id: "plan-1",
          status: CrowdPlacementPlanStatus.queued,
          projectRun: { executionOwner: "vnext" }
        }))
      },
      forumApproval: { updateMany: vi.fn() },
      crowdDispatchOutbox: { findFirst: vi.fn() }
    };
    const prisma = {
      $transaction: vi.fn(async (callback: (client: typeof tx) => Promise<unknown>) => callback(tx))
    } as unknown as PrismaService;

    await expect(new CrowdPlacementService(prisma).cancel("plan-1")).rejects.toMatchObject({
      response: expect.objectContaining({ code: "crowd_vnext_project_control_required" })
    });
    expect(tx.forumApproval.updateMany).not.toHaveBeenCalled();
    expect(tx.crowdDispatchOutbox.findFirst).not.toHaveBeenCalled();
  });

  it("keeps a stopped VNext-bound plan available for canonical reconciliation", async () => {
    const outboxUpdateMany = vi.fn(async () => ({ count: 0 }));
    const planUpdateMany = vi.fn(async (args: { where: { projectRunId?: string } }) => ({ count: args.where.projectRunId ? 0 : 1 }));
    const tx = {
      $executeRaw: vi.fn(async () => 1),
      projectRun: {
        findFirst: vi.fn(async () => ({ id: "run-1", executionOwner: "vnext" }))
      },
      forumApproval: { updateMany: vi.fn(async () => ({ count: 1 })) },
      crowdDispatchOutbox: {
        findMany: vi.fn(async () => [{
          id: "outbox-1",
          planId: "plan-1",
          jobId: null,
          placementConveyorId: "conveyor-1",
          state: "dispatching",
          mutationStartedAt: null
        }]),
        updateMany: outboxUpdateMany
      },
      crowdPlacementPlan: { updateMany: planUpdateMany },
      crowdPlanRun: { updateMany: vi.fn(async () => ({ count: 1 })) }
    };
    const prisma = {
      $transaction: vi.fn(async (callback: (client: typeof tx) => Promise<unknown>) => callback(tx))
    } as unknown as PrismaService;

    await expect(new CrowdPlacementService(prisma).stopProjectRun("project-1", "run-1")).resolves.toEqual({
      plans: 0,
      approvals: 1,
      outbox: 0
    });
    expect(outboxUpdateMany).toHaveBeenCalledWith({
      where: { planId: { in: ["plan-1"] }, state: { in: ["blocked", "ready", "dispatching"] } },
      data: { lastError: "project_stopped_vnext_reconciliation" }
    });
    expect(planUpdateMany).toHaveBeenCalledWith({
      where: { id: { in: ["plan-1"] }, status: { not: "verified" } },
      data: {
        status: "manual_review",
        statusReason: "project_stopped_vnext_reconciliation",
        nextVerificationAt: expect.any(Date)
      }
    });
  });

  it("appends an observation when an exact opportunity context is analyzed again", async () => {
    const upsert = vi.fn(async ({ create }: { create: Record<string, any> }) => ({
      id: "opportunity-1",
      ...create,
      observations: []
    }));
    const tx = {
      crowdOpportunity: { upsert, count: vi.fn(async () => 1) },
      crowdPlacementPlan: { update: vi.fn(async () => ({})), count: vi.fn(async () => 1) },
      crowdPlanRun: { update: vi.fn(async () => ({})) },
      forumDraftRevision: { count: vi.fn(async () => 0) },
      forumApproval: { count: vi.fn(async () => 0) }
    };
    const prisma = {
      crowdPlacementPlan: {
        findUnique: vi.fn(async () => ({
          id: "plan-1",
          planRunId: "plan-run-1",
          projectId: "project-1",
          siteId: "site-1",
          status: CrowdPlacementPlanStatus.collecting,
          site: { domain: "forum.example", disabledUntil: null, errorStreak: 0 },
          targetLink: { url: "https://target.example/guide" },
          project: { stopLists: [] },
          projectRun: { status: ProjectRunStatus.running }
        })),
        findFirst: vi.fn(async () => null),
        count: vi.fn(async () => 1)
      },
      sitePermissionEvidence: { findFirst: vi.fn(async () => ({ id: "permission-1" })) },
      job: { findFirst: vi.fn(async () => null) },
      placement: { findFirst: vi.fn(async () => null) },
      crowdOpportunity: { count: vi.fn(async () => 0) },
      $transaction: vi.fn(async (callback: (client: typeof tx) => Promise<unknown>) => callback(tx))
    } as unknown as PrismaService;

    await new CrowdPlacementService(prisma).analyzePlan("plan-1", {
      canonicalUrl: "https://forum.example/t/automation/1",
      contextType: "thread",
      engine: "discourse",
      engineSupported: true,
      recommendedAction: CrowdOpportunityAction.reply_existing,
      formAvailable: true,
      isLocked: false,
      relevanceScore: 0.9,
      confidence: 0.85,
      termsPolicyHash: "a".repeat(64),
      termsPolicyObserved: true,
      contextExcerpt: "Relevant public discussion about link automation."
    });

    expect(upsert).toHaveBeenCalledWith(expect.objectContaining({
      update: expect.objectContaining({
        observedAt: expect.any(Date),
        observations: { create: expect.objectContaining({ analyzerVersion: expect.any(String) }) }
      }),
      create: expect.objectContaining({
        observations: { create: expect.objectContaining({ analyzerVersion: expect.any(String) }) }
      })
    }));
  });

  it("fails approval closed when exact thread permission is absent", async () => {
    const createApproval = vi.fn();
    const tx = {
      $executeRaw: vi.fn(async () => 1),
      forumApproval: {
        findUnique: vi.fn(async () => null),
        create: createApproval,
        updateMany: vi.fn()
      },
      crowdPlacementPlan: {
        findUnique: vi.fn(async () => ({
          id: "plan-1",
          planRunId: "plan-run-1",
          projectId: "project-1",
          projectRunId: "run-1",
          siteId: "site-1",
          targetLinkId: "target-1",
          status: CrowdPlacementPlanStatus.awaiting_approval,
          policyVersion: "crowd-shadow-v1",
          selectedOpportunityId: "opportunity-1",
          selectedDraftRevisionId: "draft-1",
          targetLink: { id: "target-1", url: "https://target.example/guide" },
          site: { id: "site-1" },
          projectRun: { status: ProjectRunStatus.running }
        }))
      },
      crowdOpportunity: {
        findFirst: vi.fn(async () => ({
          id: "opportunity-1",
          planId: "plan-1",
          status: CrowdOpportunityStatus.eligible,
          recommendedAction: CrowdOpportunityAction.reply_existing,
          canonicalUrl: "https://forum.example/thread/1",
          contextHash: "context-hash",
          termsPolicyHash: "a".repeat(64)
        }))
      },
      forumDraftRevision: {
        findFirst: vi.fn(async () => ({
          id: "draft-1",
          planId: "plan-1",
          opportunityId: "opportunity-1",
          revision: 1,
          contextHash: "context-hash",
          policyVersion: "crowd-shadow-v1",
          contentHash: "content-hash",
          identityRef: "site-account:account-1",
          targetUrl: "https://target.example/guide",
          evaluation: { passed: true }
        }))
      },
      siteScenario: {
        findFirst: vi.fn(async () => ({ id: "scenario-1", version: 3 }))
      },
      sitePermissionEvidence: {
        findFirst: vi.fn(async () => null)
      },
      siteAccountCredential: { findFirst: vi.fn(async () => ({ id: "account-1", emailAccount: { status: "used" } })) }
    };
    const prisma = {
      forumApproval: { findMany: vi.fn(async () => []) },
      $transaction: vi.fn(async (callback: (client: typeof tx) => Promise<unknown>) => callback(tx))
    } as unknown as PrismaService;

    await expect(new CrowdPlacementService(prisma).decide("plan-1", {
      decision: ForumApprovalDecision.approved,
      opportunityId: "opportunity-1",
      draftRevisionId: "draft-1",
      placementWriteConfirmed: true,
      termsAccepted: true
    }, "operator-1", "decision-key-1")).rejects.toBeInstanceOf(ForbiddenException);
    expect(tx.sitePermissionEvidence.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ scope: { hasEvery: expect.arrayContaining(["thread:reply"]) } })
    }));
    expect(createApproval).not.toHaveBeenCalled();
    expect((tx as unknown as { job?: unknown }).job).toBeUndefined();
  });

  it("persists a blocked Discourse outbox envelope in the approval transaction", async () => {
    const createOutbox = vi.fn(async ({ data }: { data: Record<string, any> }) => ({ id: "outbox-1", ...data }));
    const tx = {
      $executeRaw: vi.fn(async () => 1),
      forumApproval: {
        findUnique: vi.fn(async () => null),
        updateMany: vi.fn(async () => ({ count: 0 })),
        create: vi.fn(async ({ data }: { data: Record<string, any> }) => ({ id: "approval-1", ...data })),
        count: vi.fn(async () => 1)
      },
      crowdDispatchOutbox: {
        updateMany: vi.fn(async () => ({ count: 0 })),
        create: createOutbox
      },
      crowdPlacementPlan: {
        findUnique: vi.fn(async () => ({
          id: "plan-1",
          planRunId: "plan-run-1",
          projectId: "project-1",
          projectRunId: "run-1",
          siteId: "site-1",
          targetLinkId: "target-1",
          status: CrowdPlacementPlanStatus.awaiting_approval,
          policyVersion: "crowd-shadow-v1",
          selectedOpportunityId: "opportunity-1",
          selectedDraftRevisionId: "draft-1",
          targetLink: { id: "target-1", url: "https://target.example/guide" },
          site: { id: "site-1" },
          projectRun: { status: ProjectRunStatus.planning }
        })),
        update: vi.fn(async () => ({})),
        count: vi.fn(async () => 1)
      },
      crowdOpportunity: {
        findFirst: vi.fn(async () => ({
          id: "opportunity-1",
          planId: "plan-1",
          status: CrowdOpportunityStatus.eligible,
          engine: "discourse",
          recommendedAction: CrowdOpportunityAction.reply_existing,
          canonicalUrl: "https://forum.example/t/link-automation/42",
          contextHash: "context-hash",
          termsPolicyHash: "a".repeat(64)
        })),
        count: vi.fn(async () => 1)
      },
      forumDraftRevision: {
        findFirst: vi.fn(async () => ({
          id: "draft-1",
          planId: "plan-1",
          opportunityId: "opportunity-1",
          revision: 1,
          action: CrowdOpportunityAction.reply_existing,
          title: null,
          body: "Полезный ответ и ссылка https://target.example/guide",
          contextHash: "context-hash",
          policyVersion: "crowd-shadow-v1",
          contentHash: "content-hash",
          identityRef: "site-account:account-1",
          targetUrl: "https://target.example/guide",
          evaluation: { passed: true }
        })),
        count: vi.fn(async () => 1)
      },
      siteScenario: { findFirst: vi.fn(async () => ({ id: "scenario-1", version: 3 })) },
      sitePermissionEvidence: {
        findFirst: vi.fn(async () => ({
          id: "permission-1",
          registryDigest: "registry-hash",
          documentHash: "document-hash",
          scope: ["content:publish", "automation:execute", "thread:reply"]
        }))
      },
      siteAccountCredential: { findFirst: vi.fn(async () => ({ id: "account-1", emailAccount: { status: "used" } })) },
      crowdPlanRun: { update: vi.fn(async () => ({})) },
      auditEvent: { create: vi.fn(async () => ({})) }
    };
    const prisma = {
      forumApproval: { findMany: vi.fn(async () => []) },
      $transaction: vi.fn(async (callback: (client: typeof tx) => Promise<unknown>) => callback(tx))
    } as unknown as PrismaService;

    const result = await new CrowdPlacementService(prisma).decide("plan-1", {
      decision: ForumApprovalDecision.approved,
      opportunityId: "opportunity-1",
      draftRevisionId: "draft-1",
      placementWriteConfirmed: true,
      termsAccepted: true
    }, "operator-1", "decision-key-outbox");

    expect(createOutbox).toHaveBeenCalledWith({
      data: expect.objectContaining({
        planId: "plan-1",
        approvalId: "approval-1",
        state: "blocked",
        adapterKey: "discourse-posts-v1",
        blockedReasons: ["shadow_mode_write_disabled"],
        payload: expect.objectContaining({
          endpointUrl: "https://forum.example/posts.json",
          operation: "reply_topic",
          externalWriteCreated: false
        })
      })
    });
    expect(result).toMatchObject({
      dispatchOutbox: { id: "outbox-1", state: "blocked" },
      externalWriteCreated: false
    });
    expect(tx.forumApproval.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ requestDigest: expect.stringMatching(/^[a-f0-9]{64}$/) })
    });
    expect(tx.auditEvent.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        action: "crowd.decision.approved",
        metadata: expect.objectContaining({ snapshotHash: expect.stringMatching(/^[a-f0-9]{64}$/) })
      })
    });
    expect((tx as unknown as { job?: unknown }).job).toBeUndefined();
  });

  it("replays an idempotent approval with its existing outbox and creates nothing", async () => {
    const existingApproval = {
      id: "approval-1",
      planId: "plan-1",
      decision: ForumApprovalDecision.approved,
      operatorId: "operator-1",
      opportunityId: "opportunity-1",
      draftRevisionId: "draft-1"
    };
    const tx = {
      $executeRaw: vi.fn(async () => 1),
      forumApproval: { findUnique: vi.fn(async () => existingApproval), create: vi.fn() },
      crowdDispatchOutbox: {
        findUnique: vi.fn(async () => ({ id: "outbox-1", approvalId: "approval-1", state: "blocked" })),
        create: vi.fn()
      }
    };
    const prisma = {
      forumApproval: { findMany: vi.fn(async () => []) },
      $transaction: vi.fn(async (callback: (client: typeof tx) => Promise<unknown>) => callback(tx))
    } as unknown as PrismaService;

    const result = await new CrowdPlacementService(prisma).decide("plan-1", {
      decision: ForumApprovalDecision.approved,
      opportunityId: "opportunity-1",
      draftRevisionId: "draft-1",
      placementWriteConfirmed: true,
      termsAccepted: true
    }, "operator-1", "same-key");

    expect(result).toMatchObject({ replayed: true, dispatchOutbox: { id: "outbox-1", state: "blocked" } });
    expect(tx.forumApproval.create).not.toHaveBeenCalled();
    expect(tx.crowdDispatchOutbox.create).not.toHaveBeenCalled();
  });

  it.each([
    ["missing exact permission", { permission: false, contextExcerpt: "Relevant automation discussion." }, "exact_action_permission_missing"],
    ["target already in thread", { permission: true, contextExcerpt: "Already linked: https://target.example/guide" }, "target_url_already_present"],
    ["project stop-list", { permission: true, stopListed: true, contextExcerpt: "Relevant automation discussion." }, "project_stop_list"]
  ])("blocks %s before an opportunity becomes eligible", async (_label, options, expectedReason) => {
    const harness = analyzeHarness(options);
    const result = await new CrowdPlacementService(harness.prisma).analyzePlan("plan-1", {
      canonicalUrl: "https://forum.example/t/automation/1",
      contextType: "thread",
      engine: "discourse",
      engineSupported: true,
      recommendedAction: CrowdOpportunityAction.reply_existing,
      formAvailable: true,
      isLocked: false,
      relevanceScore: 0.95,
      confidence: 0.9,
      termsPolicyHash: "b".repeat(64),
      termsPolicyObserved: true,
      contextExcerpt: options.contextExcerpt
    });

    expect(result.decision).toMatchObject({ eligible: false, action: CrowdOpportunityAction.manual_review });
    expect(result.decision.reasonCodes).toContain(expectedReason);
  });

  it("rejects Discovery provenance from another project or promoted Site", async () => {
    const harness = analyzeHarness({ permission: true, contextExcerpt: "Relevant automation discussion." });
    (harness.prisma as any).discoveryCandidate = {
      findUnique: vi.fn(async () => ({
        normalizedUrl: "https://forum.example/thread/1",
        run: { projectId: "another-project" },
        siteIntakeCandidate: { siteId: "site-1" }
      }))
    };

    await expect(new CrowdPlacementService(harness.prisma).analyzePlan("plan-1", {
      canonicalUrl: "https://forum.example/t/automation/1",
      contextType: "thread",
      engine: "discourse",
      engineSupported: true,
      recommendedAction: CrowdOpportunityAction.reply_existing,
      formAvailable: true,
      isLocked: false,
      relevanceScore: 0.95,
      confidence: 0.9,
      termsPolicyHash: "b".repeat(64),
      termsPolicyObserved: true,
      sourceDiscoveryCandidateId: "candidate-1"
    })).rejects.toThrow("not the promoted candidate for this project and site");
  });

  it("requires explicit terms and placement confirmations for approval", async () => {
    const tx = {
      $executeRaw: vi.fn(async () => 1),
      forumApproval: { findUnique: vi.fn(async () => null) },
      crowdPlacementPlan: {
        findUnique: vi.fn(async () => ({
          id: "plan-1",
          planRunId: "plan-run-1",
          projectId: "project-1",
          projectRunId: "run-1",
          siteId: "site-1",
          targetLinkId: "target-1",
          status: CrowdPlacementPlanStatus.awaiting_approval,
          policyVersion: "crowd-shadow-v1",
          selectedOpportunityId: "opportunity-1",
          selectedDraftRevisionId: "draft-1",
          targetLink: { url: "https://target.example/guide" },
          site: { id: "site-1" },
          projectRun: { status: ProjectRunStatus.planning }
        }))
      },
      crowdOpportunity: { findFirst: vi.fn(async () => ({
        id: "opportunity-1",
        planId: "plan-1",
        contextHash: "context-hash"
      })) },
      forumDraftRevision: { findFirst: vi.fn(async () => ({
        id: "draft-1",
        planId: "plan-1",
        opportunityId: "opportunity-1",
        contextHash: "context-hash",
        policyVersion: "crowd-shadow-v1"
      })) }
    };
    const prisma = {
      forumApproval: { findMany: vi.fn(async () => []) },
      $transaction: vi.fn(async (callback: (client: typeof tx) => Promise<unknown>) => callback(tx))
    } as unknown as PrismaService;

    await expect(new CrowdPlacementService(prisma).decide("plan-1", {
      decision: ForumApprovalDecision.approved,
      opportunityId: "opportunity-1",
      draftRevisionId: "draft-1"
    }, "operator-1", "missing-confirmations")).rejects.toThrow("requires placementWriteConfirmed=true and termsAccepted=true");
  });

  it("automatically revokes an expired approval and returns the plan to awaiting_approval", async () => {
    const approval = {
      id: "approval-expired",
      decision: ForumApprovalDecision.approved,
      expiresAt: new Date("2026-07-22T00:00:00.000Z"),
      scenarioId: "scenario-1",
      scenarioVersion: 1,
      opportunityId: "opportunity-1",
      draftRevisionId: "draft-1",
      termsPolicyHash: "a".repeat(64),
      policyVersion: "crowd-shadow-v1",
      snapshotHash: "snapshot-hash",
      createdAt: new Date("2026-07-21T00:00:00.000Z"),
      plan: {
        id: "plan-1",
        activeApprovalId: "approval-expired",
        selectedOpportunityId: "opportunity-1",
        selectedDraftRevisionId: "draft-1",
        policyVersion: "crowd-shadow-v1",
        projectId: "project-1",
        projectRunId: "run-1",
        planRunId: "plan-run-1",
        siteId: "site-1",
        projectRun: { executionOwner: "crowd" }
      },
      opportunity: {
        id: "opportunity-1",
        recommendedAction: CrowdOpportunityAction.reply_existing,
        contextHash: "context-hash",
        termsPolicyHash: "a".repeat(64)
      },
      draftRevision: {
        id: "draft-1",
        identityRef: "site-account:account-1",
        contextHash: "context-hash",
        policyVersion: "crowd-shadow-v1"
      },
      scenario: null,
      permissionEvidence: null
    };
    const updatePlan = vi.fn(async () => ({ count: 1 }));
    const tx = {
      $executeRaw: vi.fn(async () => 1),
      forumApproval: { updateMany: vi.fn(async () => ({ count: 1 })) },
      crowdDispatchOutbox: { findUnique: vi.fn(async () => null), updateMany: vi.fn(async () => ({ count: 1 })) },
      crowdPlacementPlan: { updateMany: updatePlan },
      crowdPlanRun: { update: vi.fn(async () => ({})) },
      projectRun: { updateMany: vi.fn(async () => ({ count: 1 })) },
      project: { updateMany: vi.fn(async () => ({ count: 1 })) },
      auditEvent: { create: vi.fn(async () => ({})) }
    };
    const prisma = {
      forumApproval: { findMany: vi.fn(async () => [approval]) },
      siteAccountCredential: { findMany: vi.fn(async () => [{ id: "account-1", siteId: "site-1", emailAccount: { status: "used" } }]) },
      $transaction: vi.fn(async (callback: (client: typeof tx) => Promise<unknown>) => callback(tx))
    } as unknown as PrismaService;

    const result = await new CrowdPlacementService(prisma).refreshApprovalValidity(new Date("2026-07-23T00:00:00.000Z"));

    expect(result).toEqual({ revoked: 1 });
    expect(updatePlan).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ status: CrowdPlacementPlanStatus.awaiting_approval, statusReason: "approval_expired", activeApprovalId: null })
    }));
    expect(tx.crowdDispatchOutbox.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ state: "cancelled", lastError: "approval_expired" })
    }));
  });

  it("does not revoke an approval already consumed by an admitted VNext run", async () => {
    const transaction = vi.fn();
    const prisma = {
      forumApproval: { findMany: vi.fn(async () => [{
        id: "approval-admitted",
        expiresAt: new Date("2026-07-22T00:00:00.000Z"),
        plan: { projectRun: { executionOwner: "vnext" } },
        draftRevision: { identityRef: "site-account:account-1" },
        dispatchOutbox: { placementConveyor: { projectRun: { executionAdmittedAt: new Date("2026-07-21T12:00:00.000Z") } } },
      }]) },
      siteAccountCredential: { findMany: vi.fn(async () => []) },
      $transaction: transaction,
    } as unknown as PrismaService;

    await expect(new CrowdPlacementService(prisma).refreshApprovalValidity(new Date("2026-07-23T00:00:00.000Z")))
      .resolves.toEqual({ revoked: 0 });
    expect(transaction).not.toHaveBeenCalled();
  });

  it("revokes an approval when its frozen snapshot hash no longer matches", async () => {
    const approval = {
      id: "approval-stale",
      decision: ForumApprovalDecision.approved,
      expiresAt: new Date("2026-07-24T00:00:00.000Z"),
      scenarioId: "scenario-1",
      scenarioVersion: 1,
      opportunityId: "opportunity-1",
      draftRevisionId: "draft-1",
      termsPolicyHash: "a".repeat(64),
      policyVersion: "crowd-shadow-v1",
      snapshotHash: "stale-snapshot-hash",
      createdAt: new Date("2026-07-22T00:00:00.000Z"),
      plan: {
        id: "plan-1",
        activeApprovalId: "approval-stale",
        selectedOpportunityId: "opportunity-1",
        selectedDraftRevisionId: "draft-1",
        policyVersion: "crowd-shadow-v1",
        projectId: "project-1",
        projectRunId: "run-1",
        planRunId: "plan-run-1",
        siteId: "site-1",
        targetLinkId: "target-1",
        projectRun: { executionOwner: "crowd" }
      },
      opportunity: {
        id: "opportunity-1",
        canonicalUrl: "https://forum.example/t/1",
        recommendedAction: CrowdOpportunityAction.reply_existing,
        contextHash: "context-hash",
        termsPolicyHash: "a".repeat(64)
      },
      draftRevision: {
        id: "draft-1",
        revision: 1,
        contentHash: "content-hash",
        identityRef: "site-account:account-1",
        targetUrl: "https://target.example/guide",
        contextHash: "context-hash",
        policyVersion: "crowd-shadow-v1"
      },
      scenario: {
        id: "scenario-1",
        version: 1,
        status: "active",
        lastSmokeStatus: "succeeded",
        lastSmokeJobId: "smoke-1"
      },
      permissionEvidence: {
        id: "permission-1",
        registryDigest: "registry-digest",
        documentHash: "document-hash",
        scope: ["content:publish", "automation:execute", "thread:reply"],
        revokedAt: null,
        validUntil: new Date("2026-07-24T00:00:00.000Z")
      }
    };
    const updatePlan = vi.fn(async () => ({ count: 1 }));
    const tx = {
      $executeRaw: vi.fn(async () => 1),
      forumApproval: { updateMany: vi.fn(async () => ({ count: 1 })) },
      crowdDispatchOutbox: { findUnique: vi.fn(async () => null), updateMany: vi.fn(async () => ({ count: 1 })) },
      crowdPlacementPlan: { updateMany: updatePlan },
      crowdPlanRun: { update: vi.fn(async () => ({})) },
      projectRun: { updateMany: vi.fn(async () => ({ count: 1 })) },
      project: { updateMany: vi.fn(async () => ({ count: 1 })) },
      auditEvent: { create: vi.fn(async () => ({})) }
    };
    const prisma = {
      forumApproval: { findMany: vi.fn(async () => [approval]) },
      siteAccountCredential: {
        findMany: vi.fn(async () => [{ id: "account-1", siteId: "site-1", emailAccount: { status: "used" } }])
      },
      $transaction: vi.fn(async (callback: (client: typeof tx) => Promise<unknown>) => callback(tx))
    } as unknown as PrismaService;

    const result = await new CrowdPlacementService(prisma).refreshApprovalValidity(new Date("2026-07-23T00:00:00.000Z"));

    expect(result).toEqual({ revoked: 1 });
    expect(updatePlan).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ statusReason: "snapshot_changed", activeApprovalId: null })
    }));
    expect(tx.auditEvent.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ action: "crowd.approval.snapshot_changed" })
    });
  });

  it("queues bounded collection persistently without creating a Job", async () => {
    const update = vi.fn(async () => ({}));
    const tx = {
      $executeRaw: vi.fn(async () => 1),
      crowdPlacementPlan: {
        findUnique: vi.fn(async () => ({
          id: "plan-1",
          status: CrowdPlacementPlanStatus.collecting,
          statusReason: null,
          projectRun: { status: ProjectRunStatus.planning }
        })),
        update
      },
      auditEvent: { create: vi.fn(async () => ({})) }
    };
    const prisma = {
      $transaction: vi.fn(async (callback: (client: typeof tx) => Promise<unknown>) => callback(tx))
    } as unknown as PrismaService;

    const result = await new CrowdPlacementService(prisma).queueCollection("plan-1", {
      maxPages: 7,
      maxDepth: 1,
      timeoutMs: 5_000
    }, "operator-1");

    expect(result).toMatchObject({ accepted: true, replayed: false, status: "collector_queued" });
    expect(update).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        statusReason: "collector_queued",
        collectionRequest: expect.objectContaining({ maxPages: 7, maxDepth: 1, timeoutMs: 5_000 })
      })
    }));
    expect((tx as unknown as { job?: unknown }).job).toBeUndefined();
  });

  it("exposes queue as an explicit disabled capability in MVP-A", () => {
    const service = new CrowdPlacementService({} as PrismaService);
    expect(() => service.queueDisabled()).toThrow(ConflictException);
  });
});

function analyzeHarness(options: { permission?: boolean; stopListed?: boolean; contextExcerpt?: string }) {
  const upsert = vi.fn(async ({ create }: { create: Record<string, any> }) => ({
    id: "opportunity-1",
    ...create,
    observations: []
  }));
  const tx = {
    crowdOpportunity: { upsert, count: vi.fn(async () => 1) },
    crowdPlacementPlan: { update: vi.fn(async () => ({})), count: vi.fn(async () => 1) },
    crowdPlanRun: { update: vi.fn(async () => ({})) },
    forumDraftRevision: { count: vi.fn(async () => 0) },
    forumApproval: { count: vi.fn(async () => 0) }
  };
  const prisma = {
    crowdPlacementPlan: {
      findUnique: vi.fn(async () => ({
        id: "plan-1",
        planRunId: "plan-run-1",
        projectId: "project-1",
        projectRunId: "run-1",
        siteId: "site-1",
        targetLinkId: "target-1",
        selectedOpportunityId: null,
        status: CrowdPlacementPlanStatus.collecting,
        site: { domain: "forum.example", disabledUntil: null, errorStreak: 0 },
        targetLink: { url: "https://target.example/guide" },
        project: { stopLists: options.stopListed ? [{ value: "forum.example" }] : [] },
        projectRun: { status: ProjectRunStatus.planning }
      })),
      findFirst: vi.fn(async () => null),
      count: vi.fn(async () => 1)
    },
    sitePermissionEvidence: { findFirst: vi.fn(async () => options.permission === false ? null : { id: "permission-1" }) },
    job: { findFirst: vi.fn(async () => null) },
    placement: { findFirst: vi.fn(async () => null) },
    crowdOpportunity: { count: vi.fn(async () => 0) },
    $transaction: vi.fn(async (callback: (client: typeof tx) => Promise<unknown>) => callback(tx))
  } as unknown as PrismaService;
  return { prisma, upsert };
}
