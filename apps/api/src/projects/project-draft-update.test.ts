import { Prisma, ProjectPlacementPolicy, ProjectPlacementWorkflow, ProjectStatus } from "@prisma/client";
import { describe, expect, it, vi } from "vitest";
import { ProjectsService } from "./projects.service";

const emptyCounts = {
  runs: 0,
  jobs: 0,
  placements: 0,
  resourceLeases: 0,
  discoveryRuns: 0,
  crowdPlanRuns: 0,
  crowdPlacementPlans: 0,
};

function setup(input: {
  counts?: Partial<typeof emptyCounts>;
  startedAt?: Date | null;
  status?: ProjectStatus;
  conveyors?: number;
  mutationIntents?: number;
  domainJourneys?: number;
  updatedAt?: Date;
} = {}) {
  const audit = { write: vi.fn(async () => undefined) };
  const targetLinkDeleteMany = vi.fn(async () => ({ count: 1 }));
  const stopListDeleteMany = vi.fn(async () => ({ count: 1 }));
  const update = vi.fn(async ({ data }: { data: Record<string, unknown> }) => ({
    id: "project-1",
    ...data,
    maxBudgetUsd: new Prisma.Decimal(2.6),
    targetLinks: [],
    stopLists: [],
  }));
  const tx = {
    placementPool: { findFirst: vi.fn(async () => null) },
    $executeRaw: vi.fn(async () => 1),
    project: {
      findUnique: vi.fn(async () => ({
        id: "project-1",
        status: input.status ?? ProjectStatus.draft,
        startedAt: input.startedAt ?? null,
        updatedAt: input.updatedAt ?? new Date("2026-08-24T07:00:00.000Z"),
        targetLinks: [{ id: "target-1" }],
        _count: { ...emptyCounts, ...input.counts },
      })),
      update,
    },
    placementConveyor: { count: vi.fn(async () => input.conveyors ?? 0) },
    placementMutationIntent: { count: vi.fn(async () => input.mutationIntents ?? 0) },
    domainJourney: { count: vi.fn(async () => input.domainJourneys ?? 0) },
    targetLink: { deleteMany: targetLinkDeleteMany },
    stopList: { deleteMany: stopListDeleteMany },
  };
  const prisma = { $transaction: vi.fn(async (callback: (client: typeof tx) => unknown) => callback(tx)) };
  const service = new ProjectsService(prisma as never, audit as never, {} as never, {} as never);
  return { service, audit, tx, update, targetLinkDeleteMany, stopListDeleteMany };
}

const definition = {
  expectedUpdatedAt: "2026-08-24T07:00:00.000Z",
  number: " UPDATED-1 ",
  targetUrl: " https://target.example/new ",
  requiredLinks: 10,
  maxBudgetUsd: 2.6,
  placementPolicy: ProjectPlacementPolicy.allow_placement_only,
  placementWorkflow: ProjectPlacementWorkflow.direct,
  targetLinks: [{
    url: " https://target.example/new ",
    anchor: " Brand ",
    description: " New copy ",
    linkFormat: "anchor_html" as const,
  }, {
    url: "https://target.example/second",
    anchor: "Second",
    description: "Second copy",
    linkFormat: "anchor_markdown" as const,
  }],
  stopList: ["https://www.Blocked.example/path", "blocked.example"],
};

describe("project draft update", () => {
  it("reserves the retired Sprint500 system project number from operator-created projects", async () => {
    const create = vi.fn();
    const service = new ProjectsService({ project: { create } } as never, { write: vi.fn() } as never, {} as never, {} as never);

    await expect(service.create({
      number: "SPRINT500-REGISTRATION",
      targetUrl: "https://target.example/new",
      requiredLinks: 1,
      maxBudgetUsd: 0.26,
    }, "operator-1")).rejects.toThrow("PROJECT_NUMBER_RESERVED");
    expect(create).not.toHaveBeenCalled();
  });

  it("atomically replaces a never-started definition and normalizes exclusions", async () => {
    const { service, audit, update, targetLinkDeleteMany, stopListDeleteMany } = setup();

    await expect(service.updateDraft("project-1", definition, "operator-1")).resolves.toMatchObject({
      id: "project-1",
      maxBudgetUsd: 2.6,
    });

    expect(targetLinkDeleteMany).toHaveBeenCalledWith({ where: { projectId: "project-1" } });
    expect(stopListDeleteMany).toHaveBeenCalledWith({ where: { projectId: "project-1" } });
    expect(update).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        number: "UPDATED-1",
        targetUrl: "https://target.example/new",
        targetLinks: { create: [{
          position: 0,
          url: "https://target.example/new",
          anchor: "Brand",
          description: "New copy",
          linkFormat: "anchor_html",
        }, {
          position: 1,
          url: "https://target.example/second",
          anchor: "Second",
          description: "Second copy",
          linkFormat: "anchor_markdown",
        }] },
        stopLists: { create: [{ value: "blocked.example", kind: "domain" }] },
      }),
    }));
    expect(audit.write).toHaveBeenCalledWith(expect.objectContaining({ action: "project.draft_update", userId: "operator-1" }));
  });

  it("rejects a draft whose immutable ProjectRun history already exists", async () => {
    const { service, targetLinkDeleteMany } = setup({ counts: { runs: 1 } });

    await expect(service.updateDraft("project-1", definition, "operator-1"))
      .rejects.toThrow("PROJECT_DEFINITION_IMMUTABLE_AFTER_PREPARATION");
    expect(targetLinkDeleteMany).not.toHaveBeenCalled();
  });

  it("rejects a stale full-draft snapshot instead of overwriting a newer edit", async () => {
    const { service, targetLinkDeleteMany } = setup({ updatedAt: new Date("2026-08-24T07:01:00.000Z") });

    await expect(service.updateDraft("project-1", definition, "operator-1"))
      .rejects.toThrow("PROJECT_DRAFT_STALE");
    expect(targetLinkDeleteMany).not.toHaveBeenCalled();
  });

  it("does not infer or increase a missing budget during draft replacement", async () => {
    const { service, targetLinkDeleteMany } = setup();

    await expect(service.updateDraft("project-1", { ...definition, maxBudgetUsd: undefined } as never, "operator-1"))
      .rejects.toThrow("maxBudgetUsd is required when updating a project");
    expect(targetLinkDeleteMany).not.toHaveBeenCalled();
  });

  it("does not create a ProjectRun when the definition changed after qualification", async () => {
    const { service } = setup({ updatedAt: new Date("2026-08-24T07:01:00.000Z") });

    await expect((service as unknown as {
      createProjectRun: (projectId: string, userId: string, budget: undefined, expectedUpdatedAt: Date) => Promise<unknown>;
    }).createProjectRun("project-1", "operator-1", undefined, new Date("2026-08-24T07:00:00.000Z")))
      .rejects.toThrow("PROJECT_DEFINITION_CHANGED_AFTER_QUALIFICATION");
  });

  it.each([
    ["placement conveyor", { conveyors: 1 }],
    ["mutation intent", { mutationIntents: 1 }],
    ["domain journey", { domainJourneys: 1 }],
  ])("rejects a draft with an existing %s", async (_label, blocker) => {
    const { service, targetLinkDeleteMany } = setup(blocker);

    await expect(service.updateDraft("project-1", definition, "operator-1"))
      .rejects.toThrow("PROJECT_DEFINITION_IMMUTABLE_AFTER_PREPARATION");
    expect(targetLinkDeleteMany).not.toHaveBeenCalled();
  });
});
