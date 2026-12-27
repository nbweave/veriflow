import { describe, expect, it, vi } from "vitest";
import { createProjectCommands } from "./project-commands";
import { createProjectPayload, editProjectDraft, editProjectPayload, newProjectDraft } from "./project-form-model";
import { createProjectsReadOwner, type ReadTransport } from "./project-reads";
import type { ProjectQualificationPreview } from "../project-lifecycle";
import type { ProjectDetail } from "./types";

vi.mock("@/lib/utils", () => import("../../../lib/utils"));

const project: ProjectDetail = { id: "a", number: "A", targetUrl: "https://target.example/", requiredLinks: 1, maxBudgetUsd: .26,
  placementPolicy: "allow_placement_only", placementWorkflow: "direct", status: "draft", priority: 0, notes: null,
  createdAt: "2026-09-01T00:00:00.000Z", updatedAt: "2026-09-01T00:00:00.000Z",
  targetLinks: [{ id: "target-a", url: "https://target.example/", anchor: null, description: null, linkFormat: "plain_url" }], stopLists: [], runs: [] };

const preview: ProjectQualificationPreview = {
  projectId: "a", placementPolicy: "allow_placement_only", remainingLinks: 1,
  budget: { maximumUsd: .26, spentUsd: 0, reservedUsd: 0, remainingUsd: .26, nextCanaryMaxUsd: .26,
    breakdown: { aiUsd: 0, browserUsd: 0, proxyUsd: 0, captchaUsd: 0, mailboxUsd: 0, otherUsd: 0 } },
  targetLink: { id: "target-a", url: "https://target.example/", linkFormat: "plain_url" },
  runtime: { ready: true, blockers: [], apiBrowserExecutionEnabled: true, workerBrowserExecutionEnabled: true, workerFulfillmentConsumerRunning: true, workerHeartbeatReady: true },
  counts: { pool: 1, admitted: 1, rejected: 0, readyNow: 1, boundedUnknown: 0, routeScanned: 1, routeScanTruncated: false },
  candidates: [{ siteId: "site-a", domain: "site.example", admitted: true, blocker: null, accountCapability: "existing", readyNow: true,
    boundedUnknownCandidate: false, routeBlocker: null, candidateCanary: null, costForecast: null,
    routePreview: { route: "KNOWN", reasonCode: "VNEXT_SEMANTIC_ADAPTER_READY", adapterVersionId: "adapter-a", executorKind: "BOUNDED_ADAPTIVE_AGENT", accountRouteKind: "EXISTING_CREDENTIAL" } }],
};

async function harness(role = "operator") {
  let failReads = false;
  let failPreview = false;
  const read = vi.fn(async (path: string) => {
    if (failReads && path === "/projects") throw new Error("refresh unavailable");
    if (path === "/auth/me") return { sub: "user", email: "user@example.test", role };
    if (path === "/projects") return [project];
    if (path.endsWith("qualification-preview")) {
      if (failPreview) throw new Error("preview unavailable");
      return preview;
    }
    return project;
  });
  const reads = createProjectsReadOwner(read as ReadTransport);
  const dispose = reads.activate(); await reads.load(false);
  const api = vi.fn<ReadTransport>();
  const upload = vi.fn<(<T>(path: string, body: FormData) => Promise<T>)>();
  const download = vi.fn(async () => undefined);
  const commands = createProjectCommands(reads, { api: api as unknown as ReadTransport, upload: upload as unknown as (<T>(path: string, body: FormData) => Promise<T>), download });
  return { reads, dispose, commands, api, upload, download, read, failRefresh: () => { failReads = true; }, failPreview: () => { failPreview = true; } };
}

const payload = createProjectPayload({ ...newProjectDraft(), number: "A", targetUrl: "https://target.example/" });

describe("real page command payloads and synchronous submission ownership", () => {
  it("sends create once in the same tick, with exactly the existing body, and retains success when refresh fails", async () => {
    const h = await harness();
    let resolve!: (value: unknown) => void;
    h.api.mockImplementation(() => new Promise<unknown>((done) => { resolve = done; }) as Promise<never>);
    const first = h.commands.create(payload);
    const duplicate = h.commands.create(payload);
    expect(h.api).toHaveBeenCalledTimes(1);
    expect(await duplicate).toBe(false);
    expect(h.api).toHaveBeenCalledWith("/projects", { method: "POST", body: JSON.stringify(payload) });
    h.failRefresh(); resolve({ id: "a" }); expect(await first).toBe(true);
    expect(h.reads.getSnapshot().projects.error).toBe("refresh unavailable");
    expect(h.commands.getSnapshot().error).toBe("");
    h.dispose();
  });

  it("sends the pinned PATCH without retrying a stale-draft refusal or discarding its source", async () => {
    const h = await harness(); await h.reads.openDraft("a");
    const definition = editProjectPayload({ ...editProjectDraft(project), number: "Edited" }, project);
    h.api.mockRejectedValue(new Error("PROJECT_DRAFT_STALE"));
    expect(await h.commands.saveDraft("a", definition)).toBe(false);
    expect(h.api).toHaveBeenCalledExactlyOnceWith("/projects/a", { method: "PATCH", body: JSON.stringify(definition) });
    expect(h.reads.getSnapshot().draft.data?.updatedAt).toBe(project.updatedAt);
    expect(h.reads.getSnapshot().editingProjectId).toBe("a");
    expect(h.commands.getSnapshot().error).toBe("PROJECT_DRAFT_STALE");
    await h.reads.load(false);
    expect(h.commands.getSnapshot().error).toBe("PROJECT_DRAFT_STALE");
    h.dispose();
  });

  it("keeps bodyless lifecycle routes and serializes all lifecycle buttons together", async () => {
    const h = await harness();
    let resolve!: (value: unknown) => void;
    h.api.mockImplementation(() => new Promise<unknown>((done) => { resolve = done; }) as Promise<never>);
    const pause = h.commands.runLifecycleAction(project, "pause");
    await h.commands.runLifecycleAction(project, "stop");
    expect(h.api).toHaveBeenCalledExactlyOnceWith("/projects/a/pause", { method: "POST" });
    resolve({}); await pause;
    h.api.mockResolvedValue({});
    await h.commands.runLifecycleAction(project, "resume");
    await h.commands.runLifecycleAction(project, "stop");
    await h.commands.runLifecycleAction({ ...project, placementWorkflow: "forum_approval" }, "start");
    expect(h.api.mock.calls.slice(1)).toEqual([
      ["/projects/a/resume", { method: "POST" }], ["/projects/a/stop", { method: "POST" }], ["/projects/a/start", { method: "POST" }],
    ]);
    h.dispose();
  });

  it("keeps direct start read-only until explicit exact canary confirmation", async () => {
    const h = await harness(); h.api.mockResolvedValue({});
    await h.commands.runLifecycleAction(project, "start");
    expect(h.api).not.toHaveBeenCalled();
    await h.commands.startCanary(project);
    expect(h.api).toHaveBeenCalledExactlyOnceWith("/projects/a/start", { method: "POST", body: JSON.stringify({ canary: {
      authorityKind: "APPROVED_ADAPTER", domain: "site.example", adapterVersionId: "adapter-a", targetLinkId: "target-a",
      perDomainAiBudgetUsd: .26, globalAiBudgetUsd: .26, maxRegistrationSubmissions: 0, maxCaptchaSolves: 1, maxPlacementMutations: 1, maxBusinessRetries: 0,
    } }) });
    h.dispose();
  });

  it("will not start from a failed refreshed preview or after preview close", async () => {
    const h = await harness(); await h.reads.loadQualificationPreview("a"); h.failPreview();
    await h.reads.loadQualificationPreview("a"); await h.commands.startCanary(project);
    expect(h.api).not.toHaveBeenCalled();
    h.reads.closePreview(); await h.commands.startCanary(project);
    expect(h.api).not.toHaveBeenCalled(); h.dispose();
  });

  it("preserves journey normalization and does not steal a different expanded project on late child completion", async () => {
    const h = await harness(); h.api.mockResolvedValue({}); await h.reads.loadQualificationPreview("a");
    await h.commands.startDomainJourney(project, " SITE.EXAMPLE ");
    expect(h.api).toHaveBeenCalledExactlyOnceWith("/projects/a/start", { method: "POST", body: '{"journeyDomain":"site.example"}' });
    expect(h.reads.getSnapshot().expandedProjectId).toBe("a");
    h.reads.setExpandedProjectId("b"); await h.commands.onBatchStarted("a");
    expect(h.reads.getSnapshot().expandedProjectId).toBe("b"); h.dispose();
  });

  it("preserves the dry-run batch envelope and zero result feedback", async () => {
    const h = await harness(); h.api.mockResolvedValue({ selectedCount: 0, candidateCount: 0, started: [], skipped: [], failed: [], remainingCandidateCount: 0 });
    await h.commands.previewBatch();
    expect(h.api).toHaveBeenCalledExactlyOnceWith("/projects/batch/start", { method: "POST", body: '{"limit":20,"waveSize":20,"dryRun":true}' });
    expect(h.commands.getSnapshot().batchMessage).toContain("выбрано 0/0; готово 0"); h.dispose();
  });

  it("preserves report creation/download and template paths without repeating a pending report", async () => {
    const h = await harness(); let resolve!: (value: unknown) => void;
    h.api.mockImplementation(() => new Promise<unknown>((done) => { resolve = done; }) as Promise<never>);
    const report = h.commands.report(project); await h.commands.report(project);
    expect(h.api).toHaveBeenCalledExactlyOnceWith("/projects/a/reports", { method: "POST" });
    resolve({ id: "report-a", projectId: "a", format: "xlsx" }); await report;
    expect(h.download).toHaveBeenCalledWith("/api/reports/report-a/download", "project-A.xlsx", "Не удалось скачать XLSX", expect.any(Function));
    await h.commands.downloadTemplate();
    expect(h.download).toHaveBeenLastCalledWith("/api/projects/import-brief/template", "project-brief-template.xlsx", "Не удалось скачать шаблон", expect.any(Function));
    h.dispose();
  });

  it("preserves upload field/file and never retries import after rejection", async () => {
    const h = await harness(); const file = new File(["fixture"], "brief.xlsx");
    let reject!: (reason: unknown) => void;
    h.upload.mockImplementation(() => new Promise<never>((_, fail) => { reject = fail; }));
    const first = h.commands.importBrief(file); expect(await h.commands.importBrief(file)).toBe(false);
    expect(h.upload).toHaveBeenCalledTimes(1);
    expect(h.upload.mock.calls[0]![0]).toBe("/projects/import-brief");
    const body = h.upload.mock.calls[0]![1];
    const keys: string[] = [];
    body.forEach((_, key) => keys.push(key));
    expect(keys).toEqual(["file"]); expect((body.get("file") as File).name).toBe("brief.xlsx");
    reject(new Error("upload failed")); expect(await first).toBe(false);
    expect(h.commands.getSnapshot().importError).toBe("upload failed"); expect(h.upload).toHaveBeenCalledTimes(1); h.dispose();
  });

  it("keeps viewers read-only and old lifetimes from publishing success or follow-up reads", async () => {
    const viewer = await harness("viewer"); expect(await viewer.commands.create(payload)).toBe(false);
    await viewer.commands.runLifecycleAction(project, "pause"); await viewer.commands.report(project); await viewer.commands.previewBatch();
    expect(viewer.api).not.toHaveBeenCalled(); viewer.dispose();
    const h = await harness(); let resolve!: (value: unknown) => void;
    h.api.mockImplementation(() => new Promise<unknown>((done) => { resolve = done; }) as Promise<never>);
    const create = h.commands.create(payload); h.dispose(); const cleanup = h.reads.activate();
    h.read.mockClear(); resolve({}); expect(await create).toBe(false);
    expect(h.read).not.toHaveBeenCalled(); expect(h.commands.getSnapshot().error).toBe(""); cleanup();
  });
});
