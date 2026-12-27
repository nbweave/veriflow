import { ConfigService } from "@nestjs/config";
import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { assertFactoryLifecycleTransition, planZeroAiScaleFunnel, PlatformAdapterFactoryService } from "./platform-adapter-factory.service";
import { L1_ROUTE_POLICY_VERSION, zeroCounters } from "./platform-anonymous-browser-observation.service";
import { createSiteLaboratoryCandidatePlan, SITE_LABORATORY_PREPARATION_SOURCE } from "./site-laboratory-contract";
import { SELECTED_SITE_EVIDENCE_PACKAGE_MATERIALIZER_VERSION } from "./platform-site-evidence-package.service";
import { AI_ADAPTER_CANDIDATE_PROMPT_VERSION } from "./platform-vnext-adapter-candidate-contract";
import { AI_ADAPTER_CANDIDATE_SERVED_READ_PROMPT_VERSION } from "./platform-vnext-adapter-candidate-contract";

/** Q5: a minimal Prisma `where` evaluator for vNextAdapterCandidateDraft.findFirst over stored drafts (siteId + promptVersion
 * as an equality or an `in` list); any other shape fails the test, so the evaluated clause is exactly the production one. */
const CURRENT_DRAFT_WHERE = { siteId: "site-1", promptVersion: { in: [AI_ADAPTER_CANDIDATE_PROMPT_VERSION, AI_ADAPTER_CANDIDATE_SERVED_READ_PROMPT_VERSION] } };
function draftLookup(drafts: Array<{ id: string; siteId: string; promptVersion: string }>) {
  return vi.fn(async ({ where }: any) => {
    const keys = Object.keys(where).sort().join(",");
    if (keys !== "promptVersion,siteId") throw new Error(`unexpected draft where ${keys}`);
    const versionMatches = (version: string) => typeof where.promptVersion === "string" ? version === where.promptVersion
      : Array.isArray(where.promptVersion?.in) && Object.keys(where.promptVersion).length === 1 ? where.promptVersion.in.includes(version)
      : (() => { throw new Error("unexpected promptVersion filter"); })();
    const found = drafts.find((draft) => draft.siteId === where.siteId && versionMatches(draft.promptVersion));
    return found ? { id: found.id } : null;
  });
}

const approvedBrowserSite = (status: string) => ({ status, riskReview: { runtime: { routePolicyVersion: L1_ROUTE_POLICY_VERSION } } });

describe("operator re-observation (contract reobservation-20261004)", () => {
  const OPERATOR = { id: "user-1", email: "operator@example.test" };
  const REASON = "fresh observation for the recovery candidate";
  const sha = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

  /** An in-memory store over the queries the ordinary and re-observation creates use. */
  function harness(options: { sites?: string[] } = {}) {
    const sites = options.sites ?? ["site-1"];
    const batches: any[] = []; const events: any[] = []; const locks: string[] = []; const isolation: unknown[] = [];
    const busy = { batchSite: null as unknown, attempt: null as unknown };
    const projection = { factory: null as null | { status: string }, currentDraft: null as unknown };
    let uniqueRace: any = null;
    const find = (where: any) => batches.find((b) => (where.approvalHash !== undefined ? b.approvalHash === where.approvalHash : b.id === where.id)) ?? null;
    const tx = {
      $executeRaw: vi.fn(async (sql: any) => { locks.push(String(sql.values?.[0] ?? "")); return 1; }),
      adapterFactoryBatch: {
        findUnique: vi.fn(async ({ where }: any) => find(where)),
        create: vi.fn(async ({ data }: any) => {
          if (uniqueRace) { const racer = uniqueRace; uniqueRace = null; batches.push(racer); const error: any = new Error("unique"); error.code = "P2002"; throw error; }
          const batch = { ...data, id: `batch-${batches.length + 1}`, sites: (data.sites?.create ?? []).map((site: any) => ({ ...site, status: "approved" })) };
          batches.push(batch); return batch;
        }),
      },
      adapterFactoryBatchEvent: { create: vi.fn(async ({ data }: any) => { events.push(data); return data; }) },
      adapterFactoryBatchSite: { findFirst: vi.fn(async () => busy.batchSite) },
      placementConveyorAttempt: { findFirst: vi.fn(async () => busy.attempt) },
      adapterFactoryCandidate: { findUnique: vi.fn(async () => projection.factory) },
      vNextAdapterCandidateDraft: { findFirst: vi.fn(async () => projection.currentDraft) },
    };
    const prisma = {
      site: { findMany: vi.fn(async () => sites.map((id) => row({ id, domain: `${id}.example`, automationAllowed: true }))) },
      sitePermissionEvidence: { findMany: vi.fn(async () => sites.map((id) => permission(id))) },
      adapterFactoryBatch: { findUnique: vi.fn(async ({ where }: any) => find(where)) },
      $transaction: vi.fn(async (fn: (t: typeof tx) => unknown, opts?: unknown) => { isolation.push(opts); return fn(tx); }),
    };
    const flags = { enabled: vi.fn((name: string) => name === "AI_READONLY_ENRICHMENT") };
    const service = new PlatformAdapterFactoryService(prisma as never, new ConfigService({ ADAPTER_FACTORY_HTTP_REQUEST_COST_USD: ".001" }), undefined, undefined, flags as never);
    vi.spyOn(service, "batchDetail").mockImplementation(async (id: string) => ({ id } as never));
    const input = async (maxAiAttemptsPerSite: 1 | 2 = 1) => {
      const preview = await service.previewCandidatePreparation({ siteIds: sites, concurrency: 1, maxAiAttemptsPerSite });
      return { siteIds: sites, concurrency: 1, maxBatchUsd: preview.limits.maxBatchUsd, selectionPreviewHash: preview.researchPreviewHash, candidatePlan: preview.candidatePlan! };
    };
    /** The ordinary request creates the prior; the test then settles it as the operator's STOP would. */
    const priorStopped = async () => {
      const base = await input();
      await service.createHttpBatch(base, OPERATOR);
      const prior = batches[0];
      const stoppedAt = new Date(Date.now() - 60 * 60_000);                       // well past the quiet window (contract §7)
      Object.assign(prior, { status: "stopped", stopRequestedAt: stoppedAt, finishedAt: stoppedAt, projectRunId: null });
      prior.sites.forEach((site: any) => { site.status = "enrichment_useful"; });
      events.length = 0; tx.adapterFactoryBatch.create.mockClear();
      return { base, prior };
    };
    return { service, prisma, tx, batches, events, locks, isolation, busy, projection, input, priorStopped, setUniqueRace: (value: any) => { uniqueRace = value; } };
  }

  it("leaves the ordinary request unchanged: same identity formula, no re-observation anywhere, and a replay returns the stopped batch", async () => {
    const h = harness();
    const { base, prior } = await h.priorStopped();
    expect(prior.approvalHash).toBe(sha({ type: "HTTP_ENRICHMENT_ONLY", source: SITE_LABORATORY_PREPARATION_SOURCE, selectionPreviewHash: base.selectionPreviewHash,
      candidatePlan: base.candidatePlan, sites: ["site-1.example"], maxHttpRequests: 8, maxBatchUsd: base.maxBatchUsd, concurrency: 1, timeout: 8_000, retries: 1 }));
    expect(prior.idempotencyKey).toBe(`factory:http-batch:${prior.approvalHash}`);
    expect(JSON.stringify(prior)).not.toContain("reobservation");
    await expect(h.service.createHttpBatch(base, OPERATOR)).resolves.toEqual({ id: prior.id });
    expect(h.tx.adapterFactoryBatch.create).not.toHaveBeenCalled();
  });

  it("creates ONE successor bound to the stopped prior, under both locks, ReadCommitted, with a value-free audit binding and no AI", async () => {
    const h = harness();
    const { base, prior } = await h.priorStopped();
    const result = await h.service.createHttpBatch({ ...base, reobservation: { supersedesBatchId: prior.id, reason: `  ${REASON} ` } }, OPERATOR);
    const successor = h.batches[1];
    expect(result).toEqual({ id: successor.id });
    expect(successor.approvalHash).toBe(sha({ type: "HTTP_ENRICHMENT_REOBSERVATION", supersedesBatchId: prior.id, ordinal: 1 }));
    expect(successor.maxSiteUsd).toBe(prior.maxSiteUsd);
    const binding = { schemaVersion: "site-laboratory-reobservation-v1", supersedesBatchId: prior.id, originalApprovalHash: prior.approvalHash, ordinal: 1,
      reasonSha256: createHash("sha256").update(REASON).digest("hex"), actorId: "user-1" };
    expect(successor.filters).toMatchObject({ reobservation: binding, aiDrafting: false, candidatePlan: base.candidatePlan });
    expect(successor.preview.reobservation).toEqual(binding);
    expect(successor.stopConditions).toMatchObject({ noAi: true, maxCandidateAttemptsPerSite: 0, noBrowser: true });
    expect(successor).toMatchObject({ projectRunId: null, status: "approved", approvedById: "user-1", approvedSiteIds: ["site-1"], maxBatchUsd: base.maxBatchUsd, maxHttpRequests: 8 });
    expect(JSON.stringify(successor)).not.toContain(REASON);
    expect(h.events).toHaveLength(1);
    expect(h.events[0]).toMatchObject({ eventType: "batch_approved", actorId: "user-1", payload: { reobservation: binding, approvalHash: successor.approvalHash } });
    expect(h.locks).toEqual([`factory-reobservation:${prior.approvalHash}`, "factory-site-research:site-1"]);
    expect(h.isolation.at(-1)).toEqual({ isolationLevel: "ReadCommitted" });
    expect(prior).toMatchObject({ status: "stopped" });                                   // the prior is never written
  });

  it("returns the same successor on an identical retry, also after it stopped or completed, with no new event or batch", async () => {
    const h = harness();
    const { base, prior } = await h.priorStopped();
    const request = { ...base, reobservation: { supersedesBatchId: prior.id, reason: REASON } };
    const first = await h.service.createHttpBatch(request, OPERATOR);
    for (const status of ["approved", "running", "stopped", "completed"]) {
      h.batches[1].status = status;
      await expect(h.service.createHttpBatch(request, OPERATOR)).resolves.toEqual(first);
    }
    expect(h.batches).toHaveLength(2); expect(h.events).toHaveLength(1);
    expect(h.tx.adapterFactoryBatch.create).toHaveBeenCalledTimes(1);
  });

  it("finds its successor on an identical retry after the selection preview moved, and refuses a moved scope without one", async () => {
    const h = harness();
    const { base, prior } = await h.priorStopped();
    const request = { ...base, reobservation: { supersedesBatchId: prior.id, reason: REASON } };
    const first = await h.service.createHttpBatch(request, OPERATOR);
    h.prisma.site.findMany.mockResolvedValue([row({ id: "site-1", domain: "site-1.moved.example", automationAllowed: true })] as never);   // scope moved
    const moved = await h.input();
    await expect(h.service.createHttpBatch({ ...moved, reobservation: request.reobservation }, OPERATOR)).resolves.toEqual(first);
    await expect(h.service.createHttpBatch({ ...moved, reobservation: { ...request.reobservation, reason: "another purpose" } }, OPERATOR)).rejects.toThrow("factory_reobservation_conflict");
    expect(h.batches).toHaveLength(2);
    const h2 = harness();
    const second = await h2.priorStopped();
    h2.prisma.site.findMany.mockResolvedValue([row({ id: "site-1", domain: "site-1.moved.example", automationAllowed: true })] as never);
    await expect(h2.service.createHttpBatch({ ...(await h2.input()), reobservation: { supersedesBatchId: second.prior.id, reason: REASON } }, OPERATOR)).rejects.toThrow("factory_reobservation_prior_invalid");
    expect(h2.tx.adapterFactoryBatch.create).not.toHaveBeenCalled();
  });

  it("refuses conflicting reuse: another reason or another actor", async () => {
    const h = harness();
    const { base, prior } = await h.priorStopped();
    await h.service.createHttpBatch({ ...base, reobservation: { supersedesBatchId: prior.id, reason: REASON } }, OPERATOR);
    await expect(h.service.createHttpBatch({ ...base, reobservation: { supersedesBatchId: prior.id, reason: "a different purpose" } }, OPERATOR)).rejects.toThrow("factory_reobservation_conflict");
    await expect(h.service.createHttpBatch({ ...base, reobservation: { supersedesBatchId: prior.id, reason: REASON } }, { id: "user-2", email: "other@example.test" })).rejects.toThrow("factory_reobservation_conflict");
    expect(h.batches).toHaveLength(2);
  });

  it.each([
    ["no prior batch for this request", (h: any) => { h.batches.length = 0; }],
    ["another batch id named", (h: any, prior: any) => { prior.id = "cmotherbatch000000000000001"; }],
    ["a running prior", (h: any, prior: any) => { prior.status = "running"; }],
    ["an approved prior", (h: any, prior: any) => { prior.status = "approved"; }],
    ["a completed prior", (h: any, prior: any) => { prior.status = "completed"; }],
    ["a prior without a stop request", (h: any, prior: any) => { prior.stopRequestedAt = null; }],
    ["an unsettled prior", (h: any, prior: any) => { prior.finishedAt = null; }],
    ["a project-owned prior", (h: any, prior: any) => { prior.projectRunId = "run-1"; }],
    ["a prior that is itself a successor", (h: any, prior: any) => { prior.filters = { ...prior.filters, reobservation: { ordinal: 1 } }; }],
    ["a prior with another plan", (h: any, prior: any) => { prior.filters = { ...prior.filters, candidatePlan: { ...prior.filters.candidatePlan, maxAiUsd: 9 } }; }],
    ["a prior with a site still running", (h: any, prior: any) => { prior.sites[0].status = "running"; }],
    ["a prior for another site", (h: any, prior: any) => { prior.approvedSiteIds = ["site-9"]; prior.sites[0].siteId = "site-9"; }],
    ["a prior with the same plan that carries another approval", (h: any, prior: any) => { prior.approvalHash = "f".repeat(64); }],
  ])("refuses %s (409 factory_reobservation_prior_invalid) and writes nothing", async (_label, mutate) => {
    const h = harness();
    const { base, prior } = await h.priorStopped();
    const named = prior.id;
    mutate(h, prior);
    await expect(h.service.createHttpBatch({ ...base, reobservation: { supersedesBatchId: named, reason: REASON } }, OPERATOR)).rejects.toThrow("factory_reobservation_prior_invalid");
    expect(h.tx.adapterFactoryBatch.create).not.toHaveBeenCalled(); expect(h.events).toHaveLength(0);
  });

  it.each([
    ["the stop itself", (prior: any, at: Date) => { Object.assign(prior, { stopRequestedAt: at, finishedAt: at }); }],
    ["a site that settled after the stop", (prior: any, at: Date) => { prior.sites[0].finishedAt = at; }],
    ["a site start after the stop", (prior: any, at: Date) => { prior.sites[0].startedAt = at; }],
    ["a batch event after the stop", (prior: any, at: Date) => { prior.events = [{ createdAt: at }]; }],
    ["a cost event after the stop", (prior: any, at: Date) => { prior.costEvents = [{ occurredAt: at }]; }],
  ])("refuses a prior whose last own write (%s) is under 15 minutes old (409 factory_reobservation_prior_not_quiet), admits it at 15", async (_label, write) => {
    const last = new Date("2026-10-04T12:00:00.000Z");
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const h = harness();
      const { base, prior } = await h.priorStopped();
      Object.assign(prior, { stopRequestedAt: new Date(last.getTime() - 3_600_000), finishedAt: new Date(last.getTime() - 3_600_000) });
      write(prior, last);
      const request = { ...base, reobservation: { supersedesBatchId: prior.id, reason: REASON } };
      for (const early of [-60_000, 0, 15 * 60_000 - 1]) {
        vi.setSystemTime(last.getTime() + early);
        await expect(h.service.createHttpBatch(request, OPERATOR)).rejects.toThrow("factory_reobservation_prior_not_quiet");
      }
      expect(h.tx.adapterFactoryBatch.create).not.toHaveBeenCalled(); expect(h.events).toHaveLength(0);
      vi.setSystemTime(last.getTime() + 15 * 60_000);
      await expect(h.service.createHttpBatch(request, OPERATOR)).resolves.toEqual({ id: "batch-2" });
    } finally { vi.useRealTimers(); }
  });

  it("refuses an identical binding that names the prior for another site (409 factory_reobservation_conflict)", async () => {
    const h = harness();
    const { base, prior } = await h.priorStopped();
    const request = { ...base, reobservation: { supersedesBatchId: prior.id, reason: REASON } };
    await h.service.createHttpBatch(request, OPERATOR);
    h.batches[1].approvedSiteIds = ["site-9"];                                     // the stored successor belongs to another site
    await expect(h.service.createHttpBatch(request, OPERATOR)).rejects.toThrow("factory_reobservation_conflict");
    expect(h.batches).toHaveLength(2); expect(h.events).toHaveLength(1);
  });

  it.each([
    ["before its manifest", [], true],
    ["after its manifest", [{ eventType: "reobservation_manifest_ready", payload: { siteId: "site-1" } }], false],
  ])("stops an undeliverable successor %s without marking its factory candidate AI_INVALID", async (_label, events, failed) => {
    const candidatePlan = createSiteLaboratoryCandidatePlan({ researchPreviewHash: `sha256:${"a".repeat(64)}`, siteIds: ["site-1"],
      materializerVersion: SELECTED_SITE_EVIDENCE_PACKAGE_MATERIALIZER_VERSION, candidatePipelineVersion: AI_ADAPTER_CANDIDATE_PROMPT_VERSION, maxAttemptsPerSite: 1, maxAiCalls: 1, maxAiUsd: .26 });
    const prisma: any = {
      adapterFactoryBatch: {
        findUnique: vi.fn(async () => ({
          status: "running", type: "HTTP_ENRICHMENT_ONLY", approvedById: "operator", allowedStages: ["http_enrichment", "ai_candidate"],
          filters: { source: "site_laboratory_prepare_v1", candidatePlan, reobservation: { ordinal: 1 } },
          sites: [{ siteId: "site-1", status: "enrichment_useful", site: { domain: "safe.example" } }], events,
        })),
        updateMany: vi.fn(async () => ({ count: 1 })),
      },
      adapterFactoryBatchSite: { updateMany: vi.fn(async () => ({ count: 0 })) },
      adapterFactoryCandidate: { updateMany: vi.fn(async () => ({ count: 1 })) },
      adapterFactoryBatchEvent: { upsert: vi.fn(async ({ create }) => create), create: vi.fn(async ({ data }) => data) },
    };
    const service = new PlatformAdapterFactoryService(prisma, new ConfigService({}));
    await expect(service.stopUndeliverableHttpBatch("batch-1")).resolves.toBe(true);
    expect(prisma.adapterFactoryCandidate.updateMany).not.toHaveBeenCalled();
    expect(prisma.adapterFactoryBatchEvent.upsert).toHaveBeenCalledTimes(failed ? 1 : 0);
    if (failed) expect(prisma.adapterFactoryBatchEvent.upsert).toHaveBeenCalledWith(expect.objectContaining({ create: expect.objectContaining({ eventType: "candidate_preparation_site_failed", payload: expect.objectContaining({ blocker: "worker_delivery_exhausted" }) }) }));
  });

  it.each([["another active batch on the site", "batchSite"], ["a nonterminal conveyor attempt on the site", "attempt"]])("refuses %s (409 factory_reobservation_site_busy)", async (_label, key) => {
    const h = harness();
    const { base, prior } = await h.priorStopped();
    (h.busy as any)[key] = { id: "busy-1" };
    await expect(h.service.createHttpBatch({ ...base, reobservation: { supersedesBatchId: prior.id, reason: REASON } }, OPERATOR)).rejects.toThrow("factory_reobservation_site_busy");
    expect(h.tx.adapterFactoryBatch.create).not.toHaveBeenCalled();
  });

  it.each(["ENRICHING", "BROWSER_REVIEW_REQUIRED", "AI_DRAFTING", "SANDBOX_FAILED", "HUMAN_REQUIRED", "REJECTED", "PRODUCTION", "QUARANTINED"])(
    "refuses a site whose factory status %s the successor's HTTP stage could not enrich (409 factory_reobservation_site_not_enrichable)", async (status) => {
      const h = harness();
      const { base, prior } = await h.priorStopped();
      h.projection.factory = { status };
      await expect(h.service.createHttpBatch({ ...base, reobservation: { supersedesBatchId: prior.id, reason: REASON } }, OPERATOR)).rejects.toThrow("factory_reobservation_site_not_enrichable");
      expect(h.tx.adapterFactoryBatch.create).not.toHaveBeenCalled(); expect(h.events).toHaveLength(0);
    });

  it("admits an enrichable site: none yet, DEGRADED (a rejected approval), AI_INVALID; a vNext-refreshable status only without a current vNext candidate", async () => {
    for (const [factory, currentDraft, admitted] of [[null, null, true], [{ status: "DEGRADED" }, { id: "draft-1" }, true], [{ status: "AI_INVALID" }, null, true],
      [{ status: "AI_NEEDS_REVIEW" }, null, true], [{ status: "READY_FOR_CANARY" }, { id: "draft-1" }, false]] as const) {
      const h = harness();
      const { base, prior } = await h.priorStopped();
      Object.assign(h.projection, { factory, currentDraft });
      const created = h.service.createHttpBatch({ ...base, reobservation: { supersedesBatchId: prior.id, reason: REASON } }, OPERATOR);
      if (admitted) await expect(created).resolves.toEqual({ id: "batch-2" });
      else await expect(created).rejects.toThrow("factory_reobservation_site_not_enrichable");
    }
  });

  it("Q5: counts a served v14 draft as current like v13 in the admission check (v12 does not count); the where clause is IN (v13, v14)", async () => {
    for (const [status, promptVersion, admitted] of [
      ["READY_FOR_CANARY", AI_ADAPTER_CANDIDATE_SERVED_READ_PROMPT_VERSION, false], ["AI_NEEDS_REVIEW", AI_ADAPTER_CANDIDATE_SERVED_READ_PROMPT_VERSION, false],
      ["READY_FOR_CANARY", AI_ADAPTER_CANDIDATE_PROMPT_VERSION, false], ["READY_FOR_CANARY", "accepted-evidence-vnext-candidate-v12", true],
      ["DEGRADED", AI_ADAPTER_CANDIDATE_SERVED_READ_PROMPT_VERSION, true], ["AI_INVALID", AI_ADAPTER_CANDIDATE_SERVED_READ_PROMPT_VERSION, true],
    ] as const) {
      const h = harness();
      const { base, prior } = await h.priorStopped();
      h.projection.factory = { status };
      h.tx.vNextAdapterCandidateDraft.findFirst.mockImplementation(draftLookup([{ id: "draft-1", siteId: "site-1", promptVersion }]) as never);
      const created = h.service.createHttpBatch({ ...base, reobservation: { supersedesBatchId: prior.id, reason: REASON } }, OPERATOR);
      if (admitted) await expect(created, `${status} ${promptVersion}`).resolves.toEqual({ id: "batch-2" });
      else {
        await expect(created, `${status} ${promptVersion}`).rejects.toThrow("factory_reobservation_site_not_enrichable");
        expect(h.tx.adapterFactoryBatch.create).not.toHaveBeenCalled(); expect(h.events).toHaveLength(0);
      }
      if (["READY_FOR_CANARY", "AI_NEEDS_REVIEW"].includes(status)) expect(h.tx.vNextAdapterCandidateDraft.findFirst).toHaveBeenCalledWith({ where: CURRENT_DRAFT_WHERE, select: { id: true } });
      else expect(h.tx.vNextAdapterCandidateDraft.findFirst).not.toHaveBeenCalled();
    }
  });

  it("refuses a plan with two AI attempts or two sites, a project owner and a missing actor", async () => {
    const h = harness();
    const { prior } = await h.priorStopped();
    await expect(h.service.createHttpBatch({ ...(await h.input(2)), reobservation: { supersedesBatchId: prior.id, reason: REASON } }, OPERATOR)).rejects.toThrow("factory_reobservation_plan_invalid");
    const two = harness({ sites: ["site-1", "site-2"] });
    await expect(two.service.createHttpBatch({ ...(await two.input()), reobservation: { supersedesBatchId: prior.id, reason: REASON } }, OPERATOR)).rejects.toThrow("factory_reobservation_plan_invalid");
    await expect(h.service.createHttpBatch({ ...(await h.input()), reobservation: { supersedesBatchId: prior.id, reason: REASON } }, OPERATOR, { projectId: "project-1", projectRunId: "run-1" })).rejects.toThrow("factory_reobservation_project_owned");
    await expect(h.service.createHttpBatch({ ...(await h.input()), reobservation: { supersedesBatchId: prior.id, reason: REASON } }, { email: "operator@example.test" })).rejects.toThrow("factory_reobservation_actor_required");
    expect(h.batches).toHaveLength(1);
  });

  it("resolves a unique race by the stored binding: same request returns the racer, another binding conflicts", async () => {
    const h = harness();
    const { base, prior } = await h.priorStopped();
    const approvalHash = sha({ type: "HTTP_ENRICHMENT_REOBSERVATION", supersedesBatchId: prior.id, ordinal: 1 });
    const binding = { schemaVersion: "site-laboratory-reobservation-v1", supersedesBatchId: prior.id, originalApprovalHash: prior.approvalHash, ordinal: 1, reasonSha256: createHash("sha256").update(REASON).digest("hex"), actorId: "user-1" };
    h.setUniqueRace({ id: "batch-racer", approvalHash, approvedSiteIds: ["site-1"], filters: { reobservation: binding } });
    await expect(h.service.createHttpBatch({ ...base, reobservation: { supersedesBatchId: prior.id, reason: REASON } }, OPERATOR)).resolves.toEqual({ id: "batch-racer" });
    const h2 = harness();
    const second = await h2.priorStopped();
    const hash2 = sha({ type: "HTTP_ENRICHMENT_REOBSERVATION", supersedesBatchId: second.prior.id, ordinal: 1 });
    h2.setUniqueRace({ id: "batch-racer", approvalHash: hash2, approvedSiteIds: ["site-1"], filters: { reobservation: { ...binding, originalApprovalHash: second.prior.approvalHash, actorId: "user-2" } } });
    await expect(h2.service.createHttpBatch({ ...second.base, reobservation: { supersedesBatchId: second.prior.id, reason: REASON } }, OPERATOR)).rejects.toThrow("factory_reobservation_conflict");
  });
});

describe("Adapter Factory control center", () => {
  it("binds research to its project run before dispatch and scopes approval idempotency by owner", async () => {
    const created: any[] = [];
    let ownerRun = "run-1";
    let maximum = .788;
    const tx = {
      $executeRaw: vi.fn(async () => 1),
      projectRun: {
        findUnique: vi.fn(async () => ({ projectId: "project-1", status: "running", project: { status: "running", maxBudgetUsd: maximum } })),
        findMany: vi.fn(async () => [{ id: ownerRun, status: "running", budgetMaxUsd: maximum, adapterFactoryBatches: [] }]),
      },
      placementConveyorAttempt: { findMany: vi.fn(async () => []) },
      budgetLedgerEntry: { findMany: vi.fn(async () => []) },
      adapterFactoryBatch: { findUnique: vi.fn(async () => null), create: vi.fn(async ({ data }: any) => { created.push(data); return { id: "batch-owned" }; }) },
      adapterFactoryBatchEvent: { create: vi.fn(async () => undefined) },
    };
    const prisma = {
      site: { findMany: vi.fn(async () => [row({ id: "site-1", domain: "safe.example", automationAllowed: true })]) },
      sitePermissionEvidence: { findMany: vi.fn(async () => [permission("site-1")]) },
      adapterFactoryBatch: { findUnique: vi.fn(async () => null) },
      $transaction: vi.fn(async (fn: (t: typeof tx) => unknown) => fn(tx)),
    };
    const flags = { enabled: vi.fn(() => true) };
    const service = new PlatformAdapterFactoryService(prisma as never, new ConfigService({ ADAPTER_FACTORY_HTTP_REQUEST_COST_USD: ".001" }), undefined, undefined, flags as never);
    vi.spyOn(service, "batchDetail").mockResolvedValue({ id: "batch-owned", status: "approved" } as never);
    const preview = await service.previewCandidatePreparation({ siteIds: ["site-1"], concurrency: 1 });
    const input = { siteIds: ["site-1"], concurrency: 1, maxBatchUsd: preview.limits.maxBatchUsd, selectionPreviewHash: preview.researchPreviewHash, candidatePlan: preview.candidatePlan! };
    await service.createHttpBatch(input, { email: "operator@example.test" }, { projectId: "project-1", projectRunId: ownerRun });
    ownerRun = "run-2";
    await service.createHttpBatch(input, { email: "operator@example.test" }, { projectId: "project-1", projectRunId: ownerRun });
    expect(created.map((batch) => batch.projectRunId)).toEqual(["run-1", "run-2"]);
    expect(created[0].approvalHash).not.toBe(created[1].approvalHash);
    expect(created[0]).toMatchObject({ allowedStages: ["http_enrichment", "ai_candidate"], filters: { playwright: false, productionExecution: false }, stopConditions: { noBrowser: true } });
    await expect(service.createHttpBatch(input, { email: "operator@example.test" })).rejects.toThrow("factory_http_batch_execution_guard_failed");
    expect(tx.$executeRaw.mock.invocationCallOrder[0]).toBeLessThan(tx.adapterFactoryBatch.create.mock.invocationCallOrder[0]!);
    maximum = .26;
    await expect(service.createHttpBatch(input, { email: "operator@example.test" }, { projectId: "project-1", projectRunId: ownerRun })).rejects.toThrow("PROJECT_RESEARCH_BUDGET_EXHAUSTED");
    expect(created).toHaveLength(2);
  });
  it("checks the live project before delivering research with placement switches enabled", async () => {
    let projectStatus = "running";
    const candidatePlan = createSiteLaboratoryCandidatePlan({ researchPreviewHash: `sha256:${"a".repeat(64)}`,
      materializerVersion: SELECTED_SITE_EVIDENCE_PACKAGE_MATERIALIZER_VERSION, candidatePipelineVersion: AI_ADAPTER_CANDIDATE_PROMPT_VERSION,
      siteIds: ["site-1"], maxAttemptsPerSite: 1, maxAiCalls: 1, maxAiUsd: .26 });
    const batch = { id: "batch-owned", status: "approved", type: "HTTP_ENRICHMENT_ONLY", projectRunId: "run-1", stopRequestedAt: null,
      filters: { source: SITE_LABORATORY_PREPARATION_SOURCE, candidatePlan }, allowedStages: ["http_enrichment", "ai_candidate"], sites: [], concurrency: 1 };
    const tx = { $executeRaw: vi.fn(), projectRun: { findUnique: vi.fn(async () => ({ projectId: "project-1", status: projectStatus, project: { status: projectStatus } })) } };
    const prisma = { $transaction: vi.fn(async (fn: (value: typeof tx) => unknown) => fn(tx)),
      adapterFactoryBatch: { findUnique: vi.fn(async () => batch), findUniqueOrThrow: vi.fn(async () => batch), updateMany: vi.fn(async () => ({ count: 1 })), update: vi.fn() },
      adapterFactoryBatchEvent: { create: vi.fn() } };
    const flags = { enabled: vi.fn(() => true) };
    const service = new PlatformAdapterFactoryService(prisma as never, new ConfigService({}), undefined, undefined, flags as never);
    vi.spyOn(service, "batchDetail").mockResolvedValue({ id: batch.id } as never);
    await service.startHttpBatch(batch.id, { email: "operator@example.test" });
    expect(prisma.adapterFactoryBatch.updateMany).toHaveBeenCalledTimes(1);
    projectStatus = "paused";
    await expect(service.startHttpBatch(batch.id, { email: "operator@example.test" })).rejects.toThrow("PROJECT_RESEARCH_PAUSED_OR_STOPPED");
    expect(prisma.adapterFactoryBatch.updateMany).toHaveBeenCalledTimes(1);
    batch.projectRunId = "";
    await expect(service.startHttpBatch(batch.id, { email: "operator@example.test" })).rejects.toThrow("factory_http_batch_execution_guard_failed");
  });
  it("accepts only lifecycle transitions and keeps terminal states closed", () => {
    expect(() => assertFactoryLifecycleTransition("UNANALYZED", "ENRICHMENT_QUEUED")).not.toThrow();
    expect(() => assertFactoryLifecycleTransition("AI_NEEDS_REVIEW", "SANDBOX_ELIGIBLE")).not.toThrow();
    expect(() => assertFactoryLifecycleTransition("SANDBOX_PASSED", "ADAPTER_REVIEW")).not.toThrow();
    expect(() => assertFactoryLifecycleTransition("DEGRADED", "ENRICHING")).not.toThrow();
    expect(() => assertFactoryLifecycleTransition("UNANALYZED", "READY_FOR_CANARY")).toThrow("factory_transition_not_allowed");
    expect(() => assertFactoryLifecycleTransition("REJECTED", "AI_DRAFT_QUEUED")).toThrow("factory_candidate_terminal");
  });

  it("writes an idempotent append-only cost row and never overwrites it", async () => {
    const existing = { id: "cost-1", idempotencyKey: "same" };
    const prisma = { adapterFactoryCostEvent: { findUnique: vi.fn(async () => existing), create: vi.fn() } };
    const service = new PlatformAdapterFactoryService(prisma as never, new ConfigService({}));
    await expect(service.recordCost({ siteId: "site-1", stage: "ai_draft", amountUsd: .1, kind: "actual", idempotencyKey: "same" } as never)).resolves.toEqual(existing);
    expect(prisma.adapterFactoryCostEvent.create).not.toHaveBeenCalled();
  });

  it("previews a budget-bounded batch with zero persistence or external calls", async () => {
    const safe = row({ id: "safe", domain: "safe.example", automationAllowed: true });
    const archived = row({ id: "archived", domain: "archived.example", status: "archived", automationAllowed: true });
    const policyUnknown = row({ id: "unknown", domain: "unknown.example", automationAllowed: false });
    const prisma = { site: { findMany: vi.fn(async () => [safe, archived, policyUnknown]) }, adapterFactoryBatch: { create: vi.fn() } };
    const fetchMock = vi.spyOn(globalThis, "fetch");
    const service = new PlatformAdapterFactoryService(prisma as never, new ConfigService({ AI_DRAFT_MAX_USD: ".25" }));
    const preview = await service.previewBatch({ limit: 20, allowedStages: ["http_enrichment", "ai_draft"], maxBatchUsd: 5, maxSiteUsd: .5 });
    expect(preview.selected).toHaveLength(1); expect(preview.selected[0]?.domain).toBe("safe.example");
    expect(preview.excluded).toEqual(expect.arrayContaining([expect.objectContaining({ domain: "archived.example", reason: "archived" }), expect.objectContaining({ domain: "unknown.example", reason: "automation_policy_unknown" })]));
    expect(preview.sideEffects).toEqual({ httpRequests: 0, openAiCalls: 0, browserContexts: 0, queueJobs: 0, persistedBatches: 0, persistedCostEvents: 0 });
    expect(prisma.adapterFactoryBatch.create).not.toHaveBeenCalled(); expect(fetchMock).not.toHaveBeenCalled(); fetchMock.mockRestore();
  });

  it("supports bounded domain search and offset for the laboratory read facade", async () => {
    const prisma = { site: { findMany: vi.fn(async () => [
      row({ id: "one", domain: "one.example", automationAllowed: true }),
      row({ id: "two", domain: "two.example", automationAllowed: true }),
      row({ id: "three", domain: "three.test", automationAllowed: true }),
    ]) } };
    const service = new PlatformAdapterFactoryService(prisma as never, new ConfigService({}));

    const page = await service.dashboard({ search: ".example", limit: 1, offset: 1 });

    expect(page).toMatchObject({ total: 2, limit: 1, offset: 1 });
    expect(page.items.map((item) => item.domain)).toEqual(["two.example"]);
  });

  it("rejects production lifecycle requests even if a caller bypasses the UI", async () => {
    const prisma = { adapterFactoryCandidate: { findUnique: vi.fn(), upsert: vi.fn() } };
    const service = new PlatformAdapterFactoryService(prisma as never, new ConfigService({}));
    await expect(service.transition("site-1", "PRODUCTION_CANARY")).rejects.toThrow("factory_cannot_start_production_execution");
    expect(prisma.adapterFactoryCandidate.findUnique).not.toHaveBeenCalled();
  });

  it("freezes a zero-AI 100-domain L0/L1 scan into at most 25 full-flow candidates", () => {
    const candidates = Array.from({ length: 100 }, (_, index) => ({ siteId: `site-${index}`, domain: `fresh-${index}.example`, l0Eligible: index < 80, l0Score: 100 - index, l1Required: index % 2 === 0, l1Eligible: index % 4 === 0, l1Score: 200 - index }));
    const result = planZeroAiScaleFunnel(candidates, 25);

    expect(result).toMatchObject({ scanned: 100, l0Eligible: 80, l1Required: 40, l1Eligible: 20, aiCalls: 0, mutations: 0, sideEffects: false });
    expect(result.fullFlowFrozen).toHaveLength(25);
    expect(new Set(result.fullFlowFrozen.map((item) => item.domain)).size).toBe(25);
  });

  it("enforces per-site and batch ceilings in preview without creating work", async () => {
    const prisma = { site: { findMany: vi.fn(async () => [row({ id: "safe", domain: "safe.example", automationAllowed: true })]) } };
    const service = new PlatformAdapterFactoryService(prisma as never, new ConfigService({ AI_DRAFT_MAX_USD: ".25", ADAPTER_FACTORY_HTTP_MAX_USD: ".01" }));
    const preview = await service.previewBatch({ limit: 1, allowedStages: ["http_enrichment", "ai_draft"], maxBatchUsd: .1, maxSiteUsd: .1 });
    expect(preview.selected).toEqual([]); expect(preview.excluded).toContainEqual(expect.objectContaining({ reason: "batch_or_site_budget" }));
    expect(preview.sideEffects.persistedCostEvents).toBe(0);
  });

  it("rejects an adaptive batch below the minimum expected useful enrichment threshold", async () => {
    const flags = { enabled: vi.fn((name: string) => name === "AI_READONLY_ENRICHMENT") };
    const service = new PlatformAdapterFactoryService({} as never, new ConfigService({}), undefined, undefined, flags as never);
    vi.spyOn(service, "adaptiveReadinessAudit").mockResolvedValue({ shortlist: [{ siteId: "site-1", domain: "site.example", readiness: { predictedUsefulProbability: .5, recommendedMode: "HTTP_READY" } }], threshold: {}, metrics: {}, calibration: [], ranked: [], networkCalls: 0, sideEffects: {} } as never);
    await expect(service.createHttpBatch({ siteIds: ["site-1"], concurrency: 2 }, { id: "operator", email: "operator@example.test" })).rejects.toThrow("factory_http_selection_preview_required");
  });

  it("previews one explicitly selected safe low-confidence site with exact HTTP cost bounds", async () => {
    const prisma = { site: { findMany: vi.fn(async () => [row({ id: "site-1", domain: "safe.example", automationAllowed: true })]) }, sitePermissionEvidence: { findMany: vi.fn(async () => []) } };
    const service = new PlatformAdapterFactoryService(prisma as never, new ConfigService({ ADAPTER_FACTORY_HTTP_REQUEST_COST_USD: ".001" }));

    const preview = await service.previewHttpBatchSelection({ siteIds: ["site-1"], concurrency: 1 });

    expect(preview).toMatchObject({ schemaVersion: "factory-http-selection-preview/v1", admitted: true, selected: [{ siteId: "site-1", domain: "safe.example", readiness: { mode: "HTTP_LOW_CONFIDENCE" } }], excluded: [], limits: { concurrency: 1, expectedHttpRequests: 4, maxHttpRequests: 8, estimatedCostUsd: .004, maxBatchUsd: .008 }, sideEffects: { httpRequests: 0, persistedBatches: 0 } });
    expect(preview.previewHash).toMatch(/^sha256:[a-f0-9]{64}$/u);
  });

  it("freezes the research plan and worst-case AI cost into a preparation preview", async () => {
    const prisma = {
      site: { findMany: vi.fn(async () => [row({ id: "site-1", domain: "safe.example", automationAllowed: true })]) },
      sitePermissionEvidence: { findMany: vi.fn(async () => [permission("site-1")]) },
    };
    const service = new PlatformAdapterFactoryService(prisma as never, new ConfigService({ ADAPTER_FACTORY_HTTP_REQUEST_COST_USD: ".001" }));

    const preview = await service.previewCandidatePreparation({ siteIds: ["site-1"], concurrency: 1 });

    expect(preview).toMatchObject({
      schemaVersion: "site-laboratory-preparation-preview/v1",
      kind: "PREPARE_ADAPTER",
      admitted: true,
      limits: { maxHttpRequests: 8, maxAiCalls: 2, maxAiUsd: .52, maxBatchUsd: .528 },
      candidatePlan: {
        maxAttemptsPerSite: 2,
        siteIds: ["site-1"],
      },
    });
    expect(preview.previewHash).toBe(preview.candidatePlan?.previewHash);
  });

  it("can freeze a single AI attempt when the operator authorizes only one request", async () => {
    const prisma = {
      site: { findMany: vi.fn(async () => [row({ id: "site-1", domain: "safe.example", automationAllowed: true })]) },
      sitePermissionEvidence: { findMany: vi.fn(async () => [permission("site-1")]) },
    };
    const service = new PlatformAdapterFactoryService(prisma as never, new ConfigService({ ADAPTER_FACTORY_HTTP_REQUEST_COST_USD: ".001" }));

    const preview = await service.previewCandidatePreparation({ siteIds: ["site-1"], concurrency: 1, maxAiAttemptsPerSite: 1 });

    expect(preview).toMatchObject({
      admitted: true,
      limits: { maxAiCalls: 1, maxAiUsd: .26, maxBatchUsd: .268 },
      candidatePlan: { maxAttemptsPerSite: 1, maxAiCalls: 1, maxAiUsd: .26 },
    });
  });

  it("admits a degraded active site with an old draft for fresh preparation", async () => {
    const degraded = row({ id: "site-1", domain: "changed.example", status: "active", automationAllowed: true }) as any;
    degraded.adapterFactoryCandidate = { status: "DEGRADED", blockers: [], policyStatus: "reviewed", updatedAt: new Date("2026-08-24T00:00:00.000Z") };
    degraded.adapterDrafts = [{ id: "old-draft", status: "rejected", model: "model", finalConfidence: .8, evidenceCoverage: .8, estimatedCostUsd: .01, inputTokens: 10, outputTokens: 10, createdAt: new Date("2026-08-23T00:00:00.000Z"), sandboxResults: [] }];
    const prisma = {
      site: { findMany: vi.fn(async () => [degraded]) },
      sitePermissionEvidence: { findMany: vi.fn(async () => [permission("site-1")]) },
    };
    const service = new PlatformAdapterFactoryService(prisma as never, new ConfigService({ ADAPTER_FACTORY_HTTP_REQUEST_COST_USD: ".001" }));

    const preview = await service.previewCandidatePreparation({ siteIds: ["site-1"], concurrency: 1 });

    expect(preview).toMatchObject({ admitted: true, selected: [{ siteId: "site-1", domain: "changed.example" }], excluded: [] });
  });

  it("does not let a legacy AI draft block the first VNext candidate preparation", async () => {
    const legacy = row({ id: "site-1", domain: "legacy-draft.example", automationAllowed: true }) as any;
    legacy.adapterDrafts = [{ id: "legacy-draft", status: "needs_review", model: "legacy-model", finalConfidence: .8, evidenceCoverage: .8, estimatedCostUsd: .01, inputTokens: 10, outputTokens: 10, createdAt: new Date("2026-08-23T00:00:00.000Z"), sandboxResults: [] }];
    const prisma = {
      site: { findMany: vi.fn(async () => [legacy]) },
      sitePermissionEvidence: { findMany: vi.fn(async () => [permission("site-1")]) },
    };
    const service = new PlatformAdapterFactoryService(prisma as never, new ConfigService({ ADAPTER_FACTORY_HTTP_REQUEST_COST_USD: ".001" }));

    const preview = await service.previewCandidatePreparation({ siteIds: ["site-1"], concurrency: 1 });

    expect(preview).toMatchObject({ admitted: true, selected: [{ siteId: "site-1", domain: "legacy-draft.example" }], excluded: [] });
  });

  it("allows a current VNext candidate to be researched again", async () => {
    const current = row({ id: "site-1", domain: "vnext-candidate.example", automationAllowed: true }) as any;
    current.vnextAdapterCandidateDrafts = [{ id: "candidate-1", status: "STATIC_VALIDATED", promptVersion: AI_ADAPTER_CANDIDATE_PROMPT_VERSION, createdAt: new Date("2026-08-24T00:00:00.000Z") }];
    const prisma = {
      site: { findMany: vi.fn(async () => [current]) },
      sitePermissionEvidence: { findMany: vi.fn(async () => [permission("site-1")]) },
    };
    const service = new PlatformAdapterFactoryService(prisma as never, new ConfigService({ ADAPTER_FACTORY_HTTP_REQUEST_COST_USD: ".001" }));

    const preview = await service.previewCandidatePreparation({ siteIds: ["site-1"], concurrency: 1 });

    expect(preview).toMatchObject({ admitted: true, selected: [expect.objectContaining({ siteId: "site-1" })], excluded: [] });
  });

  it("allows a current VNext candidate to be rebuilt from newer useful browser evidence", async () => {
    const current = row({ id: "site-1", domain: "vnext-candidate.example", automationAllowed: true }) as any;
    current.vnextAdapterCandidateDrafts = [{ id: "candidate-1", status: "CANARY_ELIGIBLE", promptVersion: AI_ADAPTER_CANDIDATE_PROMPT_VERSION, createdAt: new Date("2026-08-24T00:00:00.000Z") }];
    current.browserObservations = [{ observedAt: new Date("2026-08-25T00:00:00.000Z"), blockedReason: null, semanticTargets: [{ kind: "form" }, { kind: "submit" }] }];
    const prisma = {
      site: { findMany: vi.fn(async () => [current]) },
      sitePermissionEvidence: { findMany: vi.fn(async () => [permission("site-1")]) },
    };
    const service = new PlatformAdapterFactoryService(prisma as never, new ConfigService({ ADAPTER_FACTORY_HTTP_REQUEST_COST_USD: ".001" }));

    const preview = await service.previewCandidatePreparation({ siteIds: ["site-1"], concurrency: 1 });

    expect(preview).toMatchObject({ admitted: true, selected: [{ siteId: "site-1", domain: "vnext-candidate.example" }], excluded: [] });
  });

  it("allows the canonical preparation path to supersede a draft from an older prompt contract", async () => {
    const stale = row({ id: "site-1", domain: "stale-vnext-candidate.example", automationAllowed: true }) as any;
    stale.vnextAdapterCandidateDrafts = [{ id: "candidate-1", status: "DRAFT", promptVersion: "accepted-evidence-vnext-candidate-v5", createdAt: new Date("2026-08-24T00:00:00.000Z") }];
    stale.adapterFactoryCandidate = { status: "AI_INVALID", blockers: [], policyStatus: "reviewed", updatedAt: new Date("2026-08-24T00:00:00.000Z") };
    const update = vi.fn(async () => ({ status: "ENRICHING" }));
    const prisma = {
      site: { findMany: vi.fn(async () => [stale]) },
      sitePermissionEvidence: { findMany: vi.fn(async () => [permission("site-1")]) },
      adapterFactoryCandidate: { findUnique: vi.fn(async () => ({ status: "AI_INVALID" })), update },
    };
    const service = new PlatformAdapterFactoryService(prisma as never, new ConfigService({ ADAPTER_FACTORY_HTTP_REQUEST_COST_USD: ".001" }));

    await expect(service.previewCandidatePreparation({ siteIds: ["site-1"], concurrency: 1 }))
      .resolves.toMatchObject({ admitted: true, selected: [{ siteId: "site-1", domain: "stale-vnext-candidate.example" }], excluded: [] });
    await expect((service as any).moveCandidateToEnriching("site-1")).resolves.toEqual({ status: "ENRICHING" });
    expect(update).toHaveBeenCalledWith({ where: { siteId: "site-1" }, data: { status: "ENRICHING" } });
  });

  it("changes candidate plan identity when the candidate pipeline changes", () => {
    const input = {
      researchPreviewHash: `sha256:${"a".repeat(64)}`,
      materializerVersion: SELECTED_SITE_EVIDENCE_PACKAGE_MATERIALIZER_VERSION,
      siteIds: ["site-1"],
      maxAttemptsPerSite: 1 as const,
      maxAiCalls: 1,
      maxAiUsd: .26,
    };

    const previous = createSiteLaboratoryCandidatePlan({ ...input, candidatePipelineVersion: "accepted-evidence-vnext-candidate-v5" });
    const current = createSiteLaboratoryCandidatePlan({ ...input, candidatePipelineVersion: AI_ADAPTER_CANDIDATE_PROMPT_VERSION });

    expect(current.previewHash).not.toBe(previous.previewHash);
  });

  it("moves a degraded candidate into the existing enrichment path", async () => {
    const update = vi.fn(async () => ({ status: "ENRICHING" }));
    const prisma = { adapterFactoryCandidate: { findUnique: vi.fn(async () => ({ status: "DEGRADED" })), update } };
    const service = new PlatformAdapterFactoryService(prisma as never, new ConfigService({}));

    await (service as any).moveCandidateToEnriching("site-1");

    expect(update).toHaveBeenCalledWith({ where: { siteId: "site-1" }, data: { status: "ENRICHING" } });
  });

  it("refreshes useful legacy evidence for the first VNext candidate preparation", async () => {
    const update = vi.fn(async () => ({ status: "ENRICHING" }));
    const prisma = { adapterFactoryCandidate: { findUnique: vi.fn(async () => ({ status: "ENRICHMENT_USEFUL" })), update } };
    const service = new PlatformAdapterFactoryService(prisma as never, new ConfigService({}));

    await (service as any).moveCandidateToEnriching("site-1");

    expect(update).toHaveBeenCalledWith({ where: { siteId: "site-1" }, data: { status: "ENRICHING" } });
  });

  it("refreshes a reviewed candidate only for a newer VNext preparation contract", async () => {
    const update = vi.fn(async () => ({ status: "ENRICHING" }));
    const prisma = {
      adapterFactoryCandidate: { findUnique: vi.fn(async () => ({ status: "AI_NEEDS_REVIEW" })), update },
      vNextAdapterCandidateDraft: { findFirst: vi.fn(async () => null) },
    };
    const service = new PlatformAdapterFactoryService(prisma as never, new ConfigService({}));

    await expect((service as any).moveCandidateToEnriching("site-1", true)).resolves.toEqual({ status: "ENRICHING" });
    await expect((service as any).moveCandidateToEnriching("site-1", false)).rejects.toThrow("factory_batch_candidate_not_enrichable");
    expect(update).toHaveBeenCalledTimes(1);
  });

  it("does not refresh a reviewed candidate when the current VNext contract already exists", async () => {
    const update = vi.fn();
    const prisma = {
      adapterFactoryCandidate: { findUnique: vi.fn(async () => ({ status: "AI_NEEDS_REVIEW" })), update },
      vNextAdapterCandidateDraft: { findFirst: vi.fn(async () => ({ id: "current-candidate" })) },
    };
    const service = new PlatformAdapterFactoryService(prisma as never, new ConfigService({}));

    await expect((service as any).moveCandidateToEnriching("site-1", true)).rejects.toThrow("factory_batch_candidate_not_enrichable");
    expect(update).not.toHaveBeenCalled();
  });

  it("allows project-owned research of an incompatible current candidate without changing its approval", async () => {
    const update = vi.fn(async () => ({ status: "ENRICHING" }));
    const drafts = { findFirst: vi.fn(async () => ({ id: "current-candidate" })), update: vi.fn() };
    const prisma = {
      adapterFactoryCandidate: { findUnique: vi.fn(async () => ({ status: "READY_FOR_CANARY" })), update },
      vNextAdapterCandidateDraft: drafts,
    };
    const service = new PlatformAdapterFactoryService(prisma as never, new ConfigService({}));
    await expect((service as any).moveCandidateToEnriching("site-1", true, true)).resolves.toEqual({ status: "ENRICHING" });
    expect(update).toHaveBeenCalledOnce();
    expect(drafts.update).not.toHaveBeenCalled();
    await expect((service as any).moveCandidateToEnriching("site-1", true, false)).rejects.toThrow("factory_batch_candidate_not_enrichable");
  });

  it("Q5: a served v14 draft is current for the non-project vNext refresh (like v13, unlike v12); project preparation still refreshes", async () => {
    for (const [promptVersion, refreshed] of [[AI_ADAPTER_CANDIDATE_SERVED_READ_PROMPT_VERSION, false], [AI_ADAPTER_CANDIDATE_PROMPT_VERSION, false], ["accepted-evidence-vnext-candidate-v12", true]] as const) {
      const update = vi.fn(async () => ({ status: "ENRICHING" }));
      const drafts = { findFirst: draftLookup([{ id: "served-candidate", siteId: "site-1", promptVersion }]), update: vi.fn() };
      const prisma = { adapterFactoryCandidate: { findUnique: vi.fn(async () => ({ status: "READY_FOR_CANARY" })), update }, vNextAdapterCandidateDraft: drafts };
      const service = new PlatformAdapterFactoryService(prisma as never, new ConfigService({}));
      const move = (service as any).moveCandidateToEnriching("site-1", true, false);
      if (refreshed) await expect(move, promptVersion).resolves.toEqual({ status: "ENRICHING" });
      else await expect(move, promptVersion).rejects.toThrow("factory_batch_candidate_not_enrichable");
      expect(drafts.findFirst).toHaveBeenCalledWith({ where: CURRENT_DRAFT_WHERE, select: { id: true } });
      expect(update).toHaveBeenCalledTimes(refreshed ? 1 : 0);
      drafts.findFirst.mockClear();
      await expect((service as any).moveCandidateToEnriching("site-1", true, true)).resolves.toEqual({ status: "ENRICHING" });
      expect(drafts.findFirst).not.toHaveBeenCalled(); expect(drafts.update).not.toHaveBeenCalled();
      expect(update).toHaveBeenCalledTimes(refreshed ? 2 : 1);
    }
  });

  it("prepares every requested site without policy-based sibling exclusion", async () => {
    const rows = [
      row({ id: "ready", domain: "ready.example", automationAllowed: true }),
      row({ id: "blocked", domain: "blocked.example", automationAllowed: false }),
    ];
    const created: Array<Record<string, any>> = [];
    const prisma = {
      site: { findMany: vi.fn(async ({ where }: any = {}) => rows.filter((site) => !where?.id?.in || where.id.in.includes(site.id))) },
      sitePermissionEvidence: { findMany: vi.fn(async ({ where }: any = {}) => [permission("ready")].filter((item) => !where?.siteId?.in || where.siteId.in.includes(item.siteId))) },
      adapterFactoryBatch: { findUnique: vi.fn(async () => null) },
      $transaction: vi.fn(async (run: (tx: any) => Promise<unknown>) => run({
        adapterFactoryBatch: { create: vi.fn(async ({ data }) => { created.push(data); return { id: "batch-partial" }; }) },
        adapterFactoryBatchEvent: { create: vi.fn(async () => undefined) },
      })),
    };
    const flags = { enabled: vi.fn((name: string) => name === "AI_READONLY_ENRICHMENT") };
    const service = new PlatformAdapterFactoryService(prisma as never, new ConfigService({ ADAPTER_FACTORY_HTTP_REQUEST_COST_USD: ".001" }), undefined, undefined, flags as never);
    vi.spyOn(service, "batchDetail").mockResolvedValue({ id: "batch-partial", status: "approved" } as never);

    const preview = await service.previewCandidatePreparation({ siteIds: rows.map((site) => site.id), concurrency: 2 });

    expect(preview.admitted).toBe(true);
    expect(preview.selected.map((site) => site.siteId)).toEqual(["ready", "blocked"]);
    expect(preview.excluded).toEqual([]);
    expect(preview.limits).toMatchObject({ expectedHttpRequests: 8, maxHttpRequests: 16, maxAiCalls: 4, maxBatchUsd: 1.056 });

    await service.createHttpBatch({
      siteIds: preview.selected.map((site) => site.siteId),
      concurrency: preview.limits.concurrency,
      maxBatchUsd: preview.limits.maxBatchUsd,
      selectionPreviewHash: preview.researchPreviewHash,
      candidatePlan: preview.candidatePlan!,
    }, { id: "operator", email: "operator@example.test" });

    expect(created[0]).toMatchObject({ requestedLimit: 2, approvedSiteIds: ["ready", "blocked"], maxHttpRequests: 16, maxBatchUsd: 1.056 });
  });

  it("rejects a malformed research plan before persistence", async () => {
    const prisma = {
      site: { findMany: vi.fn(async () => [row({ id: "site-1", domain: "safe.example", automationAllowed: true })]) },
      sitePermissionEvidence: { findMany: vi.fn(async () => [permission("site-1")]) },
      adapterFactoryBatch: { findUnique: vi.fn() },
      $transaction: vi.fn(),
    };
    const flags = { enabled: vi.fn((name: string) => name === "AI_READONLY_ENRICHMENT") };
    const service = new PlatformAdapterFactoryService(prisma as never, new ConfigService({ ADAPTER_FACTORY_HTTP_REQUEST_COST_USD: ".001" }), undefined, undefined, flags as never);
    const preview = await service.previewCandidatePreparation({ siteIds: ["site-1"], concurrency: 1 });

    await expect(service.createHttpBatch({
      siteIds: ["site-1"], concurrency: 1, maxBatchUsd: preview.limits.maxBatchUsd,
      selectionPreviewHash: preview.researchPreviewHash, candidatePlan: { ...preview.candidatePlan!, siteIds: ["different-site"] },
    }, { id: "operator", email: "operator@example.test" })).rejects.toThrow("factory_candidate_plan_invalid");
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it("persists only the frozen research and candidate stages for an admitted preparation", async () => {
    const created: Array<Record<string, any>> = [];
    const prisma = {
      site: { findMany: vi.fn(async () => [row({ id: "site-1", domain: "safe.example", automationAllowed: true })]) },
      sitePermissionEvidence: { findMany: vi.fn(async () => [permission("site-1")]) },
      adapterFactoryBatch: { findUnique: vi.fn(async () => null) },
      $transaction: vi.fn(async (run: (tx: any) => Promise<unknown>) => run({
        adapterFactoryBatch: { create: vi.fn(async ({ data }) => { created.push(data); return { id: "batch-prepare" }; }) },
        adapterFactoryBatchEvent: { create: vi.fn(async () => undefined) },
      })),
    };
    const flags = { enabled: vi.fn((name: string) => name === "AI_READONLY_ENRICHMENT") };
    const service = new PlatformAdapterFactoryService(prisma as never, new ConfigService({ ADAPTER_FACTORY_HTTP_REQUEST_COST_USD: ".001" }), undefined, undefined, flags as never);
    vi.spyOn(service, "batchDetail").mockResolvedValue({ id: "batch-prepare", status: "approved" } as never);
    const preview = await service.previewCandidatePreparation({ siteIds: ["site-1"], concurrency: 1 });

    await service.createHttpBatch({
      siteIds: ["site-1"], concurrency: 1, maxBatchUsd: preview.limits.maxBatchUsd,
      selectionPreviewHash: preview.researchPreviewHash, candidatePlan: preview.candidatePlan!,
    }, { id: "operator", email: "operator@example.test" });

    expect(created[0]).toMatchObject({
      allowedStages: ["http_enrichment", "ai_candidate"],
      filters: { source: "site_laboratory_prepare_v1", selectionPreviewHash: preview.researchPreviewHash, candidatePlan: preview.candidatePlan, aiDrafting: true, productionExecution: false },
      stopConditions: { noAi: false, maxCandidateAttemptsPerSite: 2, noBrowser: true },
      maxBatchUsd: .528,
    });
  });

  it("creates exactly one successor after a terminal candidate batch failed before any effect", async () => {
    const created: Array<Record<string, any>> = [];
    const zeroEffectFailure = {
      id: "batch-failed", status: "completed", type: "HTTP_ENRICHMENT_ONLY", costEvents: [],
      sites: [{ status: "transient_failure", result: { blocker: "site_callback_failed", retryable: false }, enrichmentId: null, requestsUsed: 0, actualCostUsd: 0 }],
    };
    const prisma = {
      site: { findMany: vi.fn(async () => [row({ id: "site-1", domain: "safe.example", automationAllowed: true })]) },
      sitePermissionEvidence: { findMany: vi.fn(async () => [permission("site-1")]) },
      adapterFactoryBatch: { findUnique: vi.fn().mockResolvedValueOnce(zeroEffectFailure).mockResolvedValueOnce(null) },
      $transaction: vi.fn(async (run: (tx: any) => Promise<unknown>) => run({
        adapterFactoryBatch: { create: vi.fn(async ({ data }) => { created.push(data); return { id: "batch-recovery" }; }) },
        adapterFactoryBatchEvent: { create: vi.fn(async () => undefined) },
      })),
    };
    const flags = { enabled: vi.fn((name: string) => name === "AI_READONLY_ENRICHMENT") };
    const service = new PlatformAdapterFactoryService(prisma as never, new ConfigService({ ADAPTER_FACTORY_HTTP_REQUEST_COST_USD: ".001" }), undefined, undefined, flags as never);
    vi.spyOn(service, "batchDetail").mockResolvedValue({ id: "batch-recovery", status: "approved" } as never);
    const preview = await service.previewCandidatePreparation({ siteIds: ["site-1"], concurrency: 1 });

    await service.createHttpBatch({ siteIds: ["site-1"], concurrency: 1, maxBatchUsd: preview.limits.maxBatchUsd, selectionPreviewHash: preview.researchPreviewHash, candidatePlan: preview.candidatePlan! }, { id: "operator", email: "operator@example.test" });

    expect(created).toHaveLength(1);
    expect(created[0]).toMatchObject({
      status: "approved",
      filters: { recoveryOfBatchId: "batch-failed", recoveryOrdinal: 1 },
      preview: { recoveryOfBatchId: "batch-failed", recoveryOrdinal: 1 },
    });
    expect(created[0]!.approvalHash).not.toBe(created[0]!.filters.originalApprovalHash);
  });

  it("returns the frozen batch instead of recovering after any HTTP request was used", async () => {
    const existing = {
      id: "batch-partial", status: "completed", type: "HTTP_ENRICHMENT_ONLY", costEvents: [],
      sites: [{ status: "transient_failure", result: { blocker: "site_callback_failed" }, enrichmentId: null, requestsUsed: 1, actualCostUsd: 0 }],
    };
    const prisma = {
      site: { findMany: vi.fn(async () => [row({ id: "site-1", domain: "safe.example", automationAllowed: true })]) },
      sitePermissionEvidence: { findMany: vi.fn(async () => [permission("site-1")]) },
      adapterFactoryBatch: { findUnique: vi.fn(async () => existing) },
      $transaction: vi.fn(),
    };
    const flags = { enabled: vi.fn((name: string) => name === "AI_READONLY_ENRICHMENT") };
    const service = new PlatformAdapterFactoryService(prisma as never, new ConfigService({ ADAPTER_FACTORY_HTTP_REQUEST_COST_USD: ".001" }), undefined, undefined, flags as never);
    vi.spyOn(service, "batchDetail").mockResolvedValue({ id: "batch-partial", status: "completed" } as never);
    const preview = await service.previewCandidatePreparation({ siteIds: ["site-1"], concurrency: 1 });

    await expect(service.createHttpBatch({ siteIds: ["site-1"], concurrency: 1, maxBatchUsd: preview.limits.maxBatchUsd, selectionPreviewHash: preview.researchPreviewHash, candidatePlan: preview.candidatePlan! }, { id: "operator", email: "operator@example.test" })).resolves.toMatchObject({ id: "batch-partial", status: "completed" });

    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it("reuses the single zero-effect successor and never creates a third batch", async () => {
    const zeroEffectFailure = {
      id: "batch-failed", status: "completed", type: "HTTP_ENRICHMENT_ONLY", costEvents: [],
      sites: [{ status: "transient_failure", result: { blocker: "site_callback_failed" }, enrichmentId: null, requestsUsed: 0, actualCostUsd: 0 }],
    };
    const prisma = {
      site: { findMany: vi.fn(async () => [row({ id: "site-1", domain: "safe.example", automationAllowed: true })]) },
      sitePermissionEvidence: { findMany: vi.fn(async () => [permission("site-1")]) },
      adapterFactoryBatch: { findUnique: vi.fn().mockResolvedValueOnce(zeroEffectFailure).mockResolvedValueOnce({ id: "batch-recovery" }) },
      $transaction: vi.fn(),
    };
    const flags = { enabled: vi.fn((name: string) => name === "AI_READONLY_ENRICHMENT") };
    const service = new PlatformAdapterFactoryService(prisma as never, new ConfigService({ ADAPTER_FACTORY_HTTP_REQUEST_COST_USD: ".001" }), undefined, undefined, flags as never);
    vi.spyOn(service, "batchDetail").mockResolvedValue({ id: "batch-recovery", status: "completed" } as never);
    const preview = await service.previewCandidatePreparation({ siteIds: ["site-1"], concurrency: 1 });

    await expect(service.createHttpBatch({ siteIds: ["site-1"], concurrency: 1, maxBatchUsd: preview.limits.maxBatchUsd, selectionPreviewHash: preview.researchPreviewHash, candidatePlan: preview.candidatePlan! }, { id: "operator", email: "operator@example.test" })).resolves.toMatchObject({ id: "batch-recovery" });

    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it("runs an admitted explicit selection without applying the auto-ranked efficiency threshold", async () => {
    const created: Array<Record<string, any>> = [];
    const prisma = {
      site: { findMany: vi.fn(async () => [row({ id: "site-1", domain: "safe.example", automationAllowed: true })]) },
      sitePermissionEvidence: { findMany: vi.fn(async () => []) },
      adapterFactoryBatch: { findUnique: vi.fn(async () => null) },
      $transaction: vi.fn(async (run: (tx: any) => Promise<unknown>) => run({ adapterFactoryBatch: { create: vi.fn(async ({ data }) => { created.push(data); return { id: "batch-1" }; }) }, adapterFactoryBatchEvent: { create: vi.fn(async () => undefined) } })),
    };
    const flags = { enabled: vi.fn((name: string) => name === "AI_READONLY_ENRICHMENT") };
    const service = new PlatformAdapterFactoryService(prisma as never, new ConfigService({ ADAPTER_FACTORY_HTTP_REQUEST_COST_USD: ".001" }), undefined, undefined, flags as never);
    vi.spyOn(service, "batchDetail").mockResolvedValue({ id: "batch-1", status: "approved" } as never);
    const adaptive = vi.spyOn(service, "adaptiveReadinessAudit");
    const preview = await service.previewHttpBatchSelection({ siteIds: ["site-1"], concurrency: 1 });

    await expect(service.createHttpBatch({ siteIds: ["site-1"], concurrency: 1, maxBatchUsd: preview.limits.maxBatchUsd, selectionPreviewHash: preview.previewHash }, { id: "operator", email: "operator@example.test" })).resolves.toMatchObject({ id: "batch-1" });

    expect(adaptive).not.toHaveBeenCalled();
    expect(created[0]).toMatchObject({ requestedLimit: 1, maxHttpRequests: 8, maxBatchUsd: .008, concurrency: 1, filters: { source: "explicit_selection_preview_v1", selectionPreviewHash: preview.previewHash } });
  });

  it("accepts explicit selection without permission evidence while retaining the exact cost snapshot", async () => {
    const safe = row({ id: "safe", domain: "safe.example", automationAllowed: true });
    const blocked = row({ id: "blocked", domain: "blocked.example", automationAllowed: false });
    const prisma = { site: { findMany: vi.fn(async () => [safe, blocked]) }, sitePermissionEvidence: { findMany: vi.fn(async () => []) }, adapterFactoryBatch: { findUnique: vi.fn() }, $transaction: vi.fn() };
    const flags = { enabled: vi.fn((name: string) => name === "AI_READONLY_ENRICHMENT") };
    const service = new PlatformAdapterFactoryService(prisma as never, new ConfigService({ ADAPTER_FACTORY_HTTP_REQUEST_COST_USD: ".001" }), undefined, undefined, flags as never);
    const blockedPreview = await service.previewHttpBatchSelection({ siteIds: ["blocked"], concurrency: 1 });
    expect(blockedPreview).toMatchObject({ admitted: true, selected: [expect.objectContaining({ siteId: "blocked" })], excluded: [] });
    const safePreview = await service.previewHttpBatchSelection({ siteIds: ["safe"], concurrency: 1 });
    await expect(service.createHttpBatch({ siteIds: ["safe"], concurrency: 1, maxBatchUsd: safePreview.limits.maxBatchUsd + .001, selectionPreviewHash: safePreview.previewHash }, { id: "operator", email: "operator@example.test" })).rejects.toThrow("factory_http_selection_preview_mismatch");
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it("keeps AI drafting unavailable when its provider flags are false", async () => {
    const flags = { enabled: vi.fn(() => false) };
    const service = new PlatformAdapterFactoryService({} as never, new ConfigService({}), undefined, undefined, flags as never);
    await expect(service.runAiDraft("site-1")).rejects.toThrow("factory_ai_drafting_disabled");
  });

  it("freezes the explicit same-host URL set and runtime limits into a browser approval hash", async () => {
    const created: Array<Record<string, any>> = [];
    const prisma = { adapterFactoryBatch: { findUnique: vi.fn(async () => null), create: vi.fn(async ({ data }) => { created.push(data); return { id: `batch-${created.length}` }; }) }, adapterFactoryBatchEvent: { create: vi.fn(async () => undefined) } };
    const flags = { enabled: vi.fn((name: string) => name === "BROWSER_EXECUTION_ENABLED" || name === "ANONYMOUS_BROWSER_OBSERVATION") };
    const browser = { previewExact: vi.fn(async () => ({ siteId: "site-1", domain: "notepad-fixture-a.example", reason: ["approved"], estimatedBrowserSeconds: 30, estimatedUsd: .003 })) };
    const service = new PlatformAdapterFactoryService(prisma as never, new ConfigService({ ADAPTER_FACTORY_BROWSER_SECOND_COST_USD: ".0001" }), undefined, undefined, flags as never, browser as never);
    vi.spyOn(service, "batchDetail").mockResolvedValue({} as never);
    const base = { siteIds: ["site-1"], sourceUrls: ["https://notepad-fixture-a.example/", "https://notepad-fixture-a.example/login", "https://notepad-fixture-a.example/register", "https://notepad-fixture-a.example/signup"], maxBatchUsd: .006 };
    await service.createBrowserBatch(base, { id: "operator", email: "operator@example.test" });
    await service.createBrowserBatch({ ...base, sourceUrls: [...base.sourceUrls.slice(0, 3), "https://notepad-fixture-a.example/signin"] }, { id: "operator", email: "operator@example.test" });
    expect(created).toHaveLength(2); expect(created[0]!.pageTimeoutMs).toBe(7_000); expect(created[0]!.maxBrowserSeconds).toBe(30);
    expect(created[0]!.sites.create[0].riskReview.sourceUrls).toEqual(base.sourceUrls); expect(created[0]!.sites.create[0].riskReview.runtime).toMatchObject({ routePolicyVersion: L1_ROUTE_POLICY_VERSION, maxRequests: 64, retries: 1, maxAttempts: 2, maxAttemptCostUsd: .003, maxCostUsd: .006 });
    expect(created[0]!.maxTransientRetries).toBe(1); expect(created[0]!.stopConditions).toMatchObject({ manualRetryOnly: true });
    expect(created[0]!.approvalHash).not.toBe(created[1]!.approvalHash);
  });

  it("rejects a browser approval that exceeds the hard $0.003 ceiling before persistence", async () => {
    const prisma = { adapterFactoryBatch: { findUnique: vi.fn(), create: vi.fn() } };
    const flags = { enabled: vi.fn((name: string) => name === "BROWSER_EXECUTION_ENABLED" || name === "AI_READONLY_ENRICHMENT" || name === "ANONYMOUS_BROWSER_OBSERVATION") };
    const browser = { previewExact: vi.fn(async () => ({ siteId: "site-1", domain: "notepad-fixture-a.example", reason: [], estimatedBrowserSeconds: 30, estimatedUsd: .003 })) };
    const service = new PlatformAdapterFactoryService(prisma as never, new ConfigService({ ADAPTER_FACTORY_BROWSER_SECOND_COST_USD: ".0001" }), undefined, undefined, flags as never, browser as never);
    await expect(service.createBrowserBatch({ siteIds: ["site-1"], sourceUrls: ["https://notepad-fixture-a.example/"], maxBatchUsd: .0061 }, { id: "operator", email: "operator@example.test" })).rejects.toThrow("browser_observation_budget_invalid");
    expect(prisma.adapterFactoryBatch.create).not.toHaveBeenCalled();
  });

  it.each([
    "https://notepad-fixture-a.example/login?token=secret-value",
    "https://notepad-fixture-a.example/activate/ordinary-looking-path",
    "https://notepad-fixture-a.example/abc1234567890abc1234567890abc123",
    "https://notepad-fixture-a.example/reset_password/550e8400-e29b-41d4-a716-446655440000"
  ])("rejects credential-like browser source URL material before persistence: %s", async (sourceUrl) => {
    const prisma = { adapterFactoryBatch: { findUnique: vi.fn(), create: vi.fn() } };
    const flags = { enabled: vi.fn((name: string) => name === "BROWSER_EXECUTION_ENABLED" || name === "ANONYMOUS_BROWSER_OBSERVATION") };
    const browser = { previewExact: vi.fn(async () => ({ siteId: "site-1", domain: "notepad-fixture-a.example", reason: [], estimatedBrowserSeconds: 30, estimatedUsd: .003 })) };
    const service = new PlatformAdapterFactoryService(prisma as never, new ConfigService({ ADAPTER_FACTORY_BROWSER_SECOND_COST_USD: ".0001" }), undefined, undefined, flags as never, browser as never);

    await expect(service.createBrowserBatch({ siteIds: ["site-1"], sourceUrls: [sourceUrl], maxBatchUsd: .003 }, { id: "operator", email: "operator@example.test" })).rejects.toThrow("browser_observation_url_contains_sensitive_material");
    expect(prisma.adapterFactoryBatch.create).not.toHaveBeenCalled();
  });

  it("returns the winning browser approval when concurrent callers race on the same hash", async () => {
    const prisma = {
      adapterFactoryBatch: {
        findUnique: vi.fn().mockResolvedValueOnce(null).mockResolvedValueOnce({ id: "batch-existing" }),
        create: vi.fn(async () => { throw { code: "P2002" }; })
      },
      adapterFactoryBatchEvent: { create: vi.fn() }
    };
    const flags = { enabled: vi.fn((name: string) => name === "BROWSER_EXECUTION_ENABLED" || name === "ANONYMOUS_BROWSER_OBSERVATION") };
    const browser = { previewExact: vi.fn(async () => ({ siteId: "site-1", domain: "notepad-fixture-a.example", reason: ["approved"], estimatedBrowserSeconds: 30, estimatedUsd: .003 })) };
    const service = new PlatformAdapterFactoryService(prisma as never, new ConfigService({ ADAPTER_FACTORY_BROWSER_SECOND_COST_USD: ".0001" }), undefined, undefined, flags as never, browser as never);
    vi.spyOn(service, "batchDetail").mockResolvedValue({ id: "batch-existing" } as never);

    await expect(service.createBrowserBatch({ siteIds: ["site-1"], sourceUrls: ["https://notepad-fixture-a.example/"], maxBatchUsd: .003 }, { id: "operator", email: "operator@example.test" })).resolves.toEqual({ id: "batch-existing" });
    expect(prisma.adapterFactoryBatchEvent.create).not.toHaveBeenCalled();
  });

  it("refuses an approval frozen under an older read-only route policy", async () => {
    const prisma = { adapterFactoryBatch: { findUnique: vi.fn().mockResolvedValueOnce(null).mockResolvedValueOnce({ status: "approved", type: "BROWSER_OBSERVATION_ONLY", maxBrowserSeconds: 30, maxSiteUsd: .003, maxTransientRetries: 0, sites: [{ status: "approved", riskReview: { runtime: { routePolicyVersion: "anonymous-readonly-route-v1" } } }] }), updateMany: vi.fn() }, adapterFactoryCostEvent: { aggregate: vi.fn() } };
    const flags = { enabled: vi.fn((name: string) => name === "BROWSER_EXECUTION_ENABLED" || name === "ANONYMOUS_BROWSER_OBSERVATION") };
    const browser = { observeSelected: vi.fn() };
    const service = new PlatformAdapterFactoryService(prisma as never, new ConfigService({}), undefined, undefined, flags as never, browser as never);

    await expect(service.startBrowserBatch("old-batch", { id: "operator", email: "operator@example.test" })).rejects.toThrow("browser_observation_route_policy_version_mismatch");
    expect(prisma.adapterFactoryCostEvent.aggregate).not.toHaveBeenCalled(); expect(prisma.adapterFactoryBatch.updateMany).not.toHaveBeenCalled(); expect(browser.observeSelected).not.toHaveBeenCalled();
  });

  it("executes an approved exact browser batch only through selected-active admission", async () => {
    const batch = { id: "batch-1", maxBrowserSeconds: 30, sites: [{ id: "batch-site-1", siteId: "site-1", status: "approved", riskReview: { sourceUrls: ["https://notepad-fixture-a.example/"] }, site: { domain: "notepad-fixture-a.example" } }] };
    const prisma: any = {
      adapterFactoryBatch: {
        findUnique: vi.fn().mockResolvedValueOnce(null).mockResolvedValueOnce({ status: "approved", type: "BROWSER_OBSERVATION_ONLY", maxBrowserSeconds: 30, maxSiteUsd: .003, maxTransientRetries: 0, sites: [approvedBrowserSite("approved")] }),
        updateMany: vi.fn(async () => ({ count: 1 })),
        findUniqueOrThrow: vi.fn().mockResolvedValueOnce(batch).mockResolvedValueOnce({ stopRequestedAt: null }).mockResolvedValueOnce({ stopRequestedAt: null }),
        update: vi.fn(async () => undefined)
      },
      adapterFactoryBatchSite: { updateMany: vi.fn(async () => ({ count: 1 })), update: vi.fn(async () => undefined) },
      adapterFactoryCandidate: { updateMany: vi.fn(async () => ({ count: 0 })) },
      adapterFactoryCostEvent: { aggregate: vi.fn(async () => ({ _sum: { amountUsd: 0 } })), findUnique: vi.fn(async () => null), create: vi.fn(async ({ data }) => data) },
      adapterFactoryBatchEvent: { findUnique: vi.fn(async () => null), create: vi.fn(async () => undefined) }
    };
    prisma.$transaction = vi.fn(async (run: (tx: typeof prisma) => Promise<unknown>) => run(prisma));
    const flags = { enabled: vi.fn((name: string) => name === "BROWSER_EXECUTION_ENABLED" || name === "AI_READONLY_ENRICHMENT" || name === "ANONYMOUS_BROWSER_OBSERVATION") };
    const observation = { id: "observation-1", browserSeconds: 1, durationMs: 1_000, blockedReason: null, useful: true, aiEligible: false, counters: { ...zeroCounters(), stateChangingRequests: 1, blockedStateChangingRequests: 1 }, billableDurationMs: 1_000, cleanupDurationMs: 10 };
    const browser = { observe: vi.fn(), observeSelected: vi.fn(async () => observation) };
    const service = new PlatformAdapterFactoryService(prisma, new ConfigService({ ADAPTER_FACTORY_BROWSER_SECOND_COST_USD: ".0001" }), undefined, undefined, flags as never, browser as never);
    vi.spyOn(service, "batchDetail").mockResolvedValue({ id: batch.id } as never);

    await service.startBrowserBatch(batch.id, { id: "operator", email: "operator@example.test" });

    expect(browser.observeSelected).toHaveBeenCalledWith({ siteId: "site-1", batchId: batch.id, sourceUrls: ["https://notepad-fixture-a.example/"], maxPages: 4, maxBrowserSeconds: 30, maxRequests: 64 });
    expect(browser.observe).not.toHaveBeenCalled();
    expect(prisma.adapterFactoryBatch.updateMany).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: "completed", finishedAt: expect.any(Date) }) }));
    expect(prisma.adapterFactoryCandidate.updateMany).toHaveBeenCalledWith({ where: { siteId: "site-1" }, data: { status: "ENRICHMENT_USEFUL" } });
  });

  it.each([
    ["permanent admission change", "browser_observation_blocked:site_not_active", "rejected", "selected_site_admission_changed", false, "browser_site_finished", 0],
    ["temporary site cooldown", "browser_observation_blocked:site_disabled", "transient_failure", "browser_observation_preflight_failed", true, "browser_site_transient_failure", 0],
    ["temporary DNS preflight failure", "browser_observation_network_preflight_failed", "transient_failure", "browser_observation_preflight_failed", true, "browser_site_transient_failure", 0],
    ["ambiguous post-launch failure", "browser observation persistence failed", "transient_failure", "browser_observation_preflight_failed", true, "browser_site_transient_failure", .003]
  ])("settles an exact browser batch after %s", async (_case, errorMessage, expectedStatus, expectedBlocker, retryable, eventType, expectedFailureCost) => {
    const batch = { id: "batch-1", maxBrowserSeconds: 30, sites: [{ id: "batch-site-1", siteId: "site-1", status: "approved", riskReview: { sourceUrls: ["https://notepad-fixture-a.example/"] }, site: { domain: "notepad-fixture-a.example" } }] };
    let storedEvent: any = null;
    let storedCost: any = null;
    const eventCreate = vi.fn(async ({ data }) => { storedEvent = data; return data; });
    const costCreate = vi.fn(async ({ data }) => { storedCost = data; return data; });
    const prisma: any = {
      adapterFactoryBatch: { findUnique: vi.fn().mockResolvedValueOnce(null).mockResolvedValueOnce({ status: "approved", type: "BROWSER_OBSERVATION_ONLY", maxBrowserSeconds: 30, maxSiteUsd: .003, maxTransientRetries: 0, sites: [approvedBrowserSite("approved")] }), updateMany: vi.fn(async () => ({ count: 1 })), findUniqueOrThrow: vi.fn().mockResolvedValueOnce(batch).mockResolvedValueOnce({ stopRequestedAt: null }), update: vi.fn(async () => undefined) },
      adapterFactoryBatchSite: { updateMany: vi.fn(async () => ({ count: 1 })), update: vi.fn(async () => undefined) }, adapterFactoryCandidate: { updateMany: vi.fn(async () => ({ count: 0 })) },
      adapterFactoryCostEvent: { aggregate: vi.fn(async () => ({ _sum: { amountUsd: 0 } })), findUnique: vi.fn(async () => storedCost), create: costCreate }, adapterFactoryBatchEvent: { findUnique: vi.fn(async () => storedEvent), create: eventCreate }
    };
    let transactionAttempt = 0;
    prisma.$transaction = vi.fn(async (run: (tx: typeof prisma) => Promise<unknown>) => { const result = await run(prisma); transactionAttempt += 1; if (_case === "ambiguous post-launch failure" && transactionAttempt === 2) throw new Error("commit acknowledgement lost"); return result; });
    const flags = { enabled: vi.fn((name: string) => name === "BROWSER_EXECUTION_ENABLED" || name === "AI_READONLY_ENRICHMENT" || name === "ANONYMOUS_BROWSER_OBSERVATION") };
    const browser = { observeSelected: vi.fn(async () => { throw new Error(errorMessage); }) };
    const service = new PlatformAdapterFactoryService(prisma, new ConfigService({ ADAPTER_FACTORY_BROWSER_SECOND_COST_USD: ".0001" }), undefined, undefined, flags as never, browser as never);
    vi.spyOn(service, "batchDetail").mockResolvedValue({ id: batch.id } as never);

    await service.startBrowserBatch(batch.id, { id: "operator", email: "operator@example.test" });

    expect(prisma.adapterFactoryBatchSite.updateMany).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: expectedStatus, actualCostUsd: expectedFailureCost, result: expect.objectContaining({ blocker: expectedBlocker, retryable, costUpperBoundApplied: expectedFailureCost > 0 }) }) }));
    expect(prisma.adapterFactoryBatchEvent.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ eventType }) }));
    expect(prisma.adapterFactoryBatch.updateMany).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: "completed", finishedAt: expect.any(Date) }) }));
    expect(prisma.$transaction).toHaveBeenCalledTimes(_case === "ambiguous post-launch failure" ? 3 : 2);
    expect(eventCreate).toHaveBeenCalledTimes(1);
    if (expectedFailureCost > 0) { expect(costCreate).toHaveBeenCalledTimes(1); expect(costCreate).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ amountUsd: .003, browserSeconds: 30, kind: "actual" }) })); }
  });

  it("allows exactly one explicit retry after a transient selected-site browser failure", async () => {
    const batch = { id: "batch-1", maxBrowserSeconds: 30, sites: [{ id: "batch-site-1", siteId: "site-1", status: "transient_failure", riskReview: { sourceUrls: ["https://notepad-fixture-a.example/"] }, site: { domain: "notepad-fixture-a.example" } }] };
    const prisma: any = {
      adapterFactoryBatch: { findUnique: vi.fn().mockResolvedValueOnce(null).mockResolvedValueOnce({ status: "completed", type: "BROWSER_OBSERVATION_ONLY", maxBrowserSeconds: 30, maxSiteUsd: .003, maxTransientRetries: 1, sites: [approvedBrowserSite("transient_failure")] }), updateMany: vi.fn(async () => ({ count: 1 })), findUniqueOrThrow: vi.fn().mockResolvedValueOnce(batch).mockResolvedValueOnce({ stopRequestedAt: null }), update: vi.fn(async () => undefined) },
      adapterFactoryBatchSite: { updateMany: vi.fn(async () => ({ count: 1 })), update: vi.fn(async () => undefined) }, adapterFactoryCandidate: { updateMany: vi.fn(async () => ({ count: 0 })) },
      adapterFactoryCostEvent: { aggregate: vi.fn(async () => ({ _sum: { amountUsd: 0 } })), findUnique: vi.fn(async () => null), create: vi.fn(async ({ data }) => data) }, adapterFactoryBatchEvent: { count: vi.fn(async () => 1), findUnique: vi.fn(async () => null), create: vi.fn(async () => undefined) }
    };
    prisma.$transaction = vi.fn(async (run: (tx: typeof prisma) => Promise<unknown>) => run(prisma));
    const flags = { enabled: vi.fn((name: string) => name === "BROWSER_EXECUTION_ENABLED" || name === "AI_READONLY_ENRICHMENT" || name === "ANONYMOUS_BROWSER_OBSERVATION") };
    const browser = { observeSelected: vi.fn(async () => ({ id: "observation-2", browserSeconds: 1, durationMs: 1_000, blockedReason: null, useful: true, aiEligible: false, counters: zeroCounters(), billableDurationMs: 1_000, cleanupDurationMs: 10 })) };
    const service = new PlatformAdapterFactoryService(prisma, new ConfigService({ ADAPTER_FACTORY_BROWSER_SECOND_COST_USD: ".0001" }), undefined, undefined, flags as never, browser as never);
    vi.spyOn(service, "batchDetail").mockResolvedValue({ id: batch.id } as never);

    await service.startBrowserBatch(batch.id, { id: "operator", email: "operator@example.test" });

    expect(prisma.adapterFactoryBatch.updateMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ status: "completed" }) }));
    expect(prisma.adapterFactoryBatchSite.updateMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ status: "transient_failure" }) }));
    expect(browser.observeSelected).toHaveBeenCalledOnce();
  });

  it("recovers an expired running owner within its frozen budget without replaying the browser", async () => {
    const staleStartedAt = new Date("2026-08-20T00:00:00.000Z");
    const prisma: any = {
      adapterFactoryBatch: {
        findUnique: vi.fn()
          .mockResolvedValueOnce({ id: "batch-1", type: "BROWSER_OBSERVATION_ONLY", status: "running", startedAt: staleStartedAt, maxBrowserSeconds: 30, maxSiteUsd: .006, sites: [{ id: "batch-site-1", siteId: "site-1", status: "running", riskReview: { runtime: { maxAttemptCostUsd: .003, maxCostUsd: .006 } }, site: { domain: "notepad-fixture-a.example" } }] })
          .mockResolvedValueOnce({ status: "completed", type: "BROWSER_OBSERVATION_ONLY", maxBrowserSeconds: 30, maxSiteUsd: .003, maxTransientRetries: 0, sites: [approvedBrowserSite("transient_failure")] }),
        updateMany: vi.fn(async () => ({ count: 1 }))
      },
      adapterFactoryBatchSite: { updateMany: vi.fn(async () => ({ count: 1 })) },
      adapterFactoryCandidate: { updateMany: vi.fn(async () => ({ count: 1 })) },
      adapterFactoryCostEvent: { aggregate: vi.fn(async () => ({ _sum: { amountUsd: 0 } })), findUnique: vi.fn(async () => null), create: vi.fn(async ({ data }) => data) },
      adapterFactoryBatchEvent: { count: vi.fn().mockResolvedValueOnce(0).mockResolvedValueOnce(1), findUnique: vi.fn(async () => null), create: vi.fn(async ({ data }) => data) }
    };
    prisma.$transaction = vi.fn(async (run: (tx: typeof prisma) => Promise<unknown>) => run(prisma));
    const flags = { enabled: vi.fn((name: string) => name === "BROWSER_EXECUTION_ENABLED" || name === "ANONYMOUS_BROWSER_OBSERVATION") };
    const browser = { observeSelected: vi.fn() };
    const service = new PlatformAdapterFactoryService(prisma, new ConfigService({ ADAPTER_FACTORY_BROWSER_SECOND_COST_USD: ".01" }), undefined, undefined, flags as never, browser as never);
    vi.spyOn(service, "batchDetail").mockResolvedValue({ id: "batch-1", status: "completed" } as never);

    await expect(service.startBrowserBatch("batch-1", { id: "operator", email: "operator@example.test" })).resolves.toEqual({ id: "batch-1", status: "completed" });

    expect(browser.observeSelected).not.toHaveBeenCalled();
    expect(prisma.adapterFactoryBatchSite.updateMany).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: "transient_failure", actualCostUsd: .003, result: expect.objectContaining({ blocker: "browser_observation_owner_stalled", retryable: true, costUpperBoundApplied: true }) }) }));
    expect(prisma.adapterFactoryBatchEvent.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ eventType: "browser_site_transient_failure" }) }));
    expect(prisma.adapterFactoryCostEvent.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ amountUsd: .003, kind: "actual" }) }));
  });

  it("does not turn a concurrent duplicate stale recovery into a browser retry", async () => {
    const staleStartedAt = new Date("2026-08-20T00:00:00.000Z");
    const prisma: any = {
      adapterFactoryBatch: {
        findUnique: vi.fn(async () => ({ id: "batch-1", type: "BROWSER_OBSERVATION_ONLY", status: "running", startedAt: staleStartedAt, maxBrowserSeconds: 30, maxSiteUsd: .006, sites: [{ id: "batch-site-1", siteId: "site-1", status: "running", riskReview: { runtime: { maxAttemptCostUsd: .003 } }, site: { domain: "notepad-fixture-a.example" } }] })),
        updateMany: vi.fn(async () => ({ count: 0 }))
      },
      adapterFactoryBatchSite: { updateMany: vi.fn() },
      adapterFactoryCandidate: { updateMany: vi.fn() },
      adapterFactoryCostEvent: { aggregate: vi.fn(async () => ({ _sum: { amountUsd: 0 } })), findUnique: vi.fn(), create: vi.fn() },
      adapterFactoryBatchEvent: { count: vi.fn(async () => 0), findUnique: vi.fn(), create: vi.fn() }
    };
    prisma.$transaction = vi.fn(async (run: (tx: typeof prisma) => Promise<unknown>) => run(prisma));
    const flags = { enabled: vi.fn((name: string) => name === "BROWSER_EXECUTION_ENABLED" || name === "ANONYMOUS_BROWSER_OBSERVATION") };
    const browser = { observeSelected: vi.fn() };
    const service = new PlatformAdapterFactoryService(prisma, new ConfigService({}), undefined, undefined, flags as never, browser as never);
    vi.spyOn(service, "batchDetail").mockResolvedValue({ id: "batch-1", status: "completed" } as never);

    await expect(service.startBrowserBatch("batch-1", { id: "operator", email: "operator@example.test" })).resolves.toEqual({ id: "batch-1", status: "completed" });

    expect(prisma.adapterFactoryBatch.findUnique).toHaveBeenCalledTimes(1);
    expect(browser.observeSelected).not.toHaveBeenCalled();
    expect(prisma.adapterFactoryBatchSite.updateMany).not.toHaveBeenCalled();
    expect(prisma.adapterFactoryCostEvent.create).not.toHaveBeenCalled();
  });

  it("stops an expired owner with an invalid frozen budget without retry or synthetic zero-cost settlement", async () => {
    const staleStartedAt = new Date("2026-08-20T00:00:00.000Z");
    const prisma: any = {
      adapterFactoryBatch: {
        findUnique: vi.fn(async () => ({ id: "batch-1", type: "BROWSER_OBSERVATION_ONLY", status: "running", startedAt: staleStartedAt, maxBrowserSeconds: 30, maxSiteUsd: .006, sites: [{ id: "batch-site-1", siteId: "site-1", status: "running", riskReview: { runtime: {} }, site: { domain: "notepad-fixture-a.example" } }] })),
        updateMany: vi.fn(async () => ({ count: 1 }))
      },
      adapterFactoryBatchSite: { updateMany: vi.fn(async () => ({ count: 1 })) },
      adapterFactoryCandidate: { updateMany: vi.fn(async () => ({ count: 1 })) },
      adapterFactoryCostEvent: { aggregate: vi.fn(async () => ({ _sum: { amountUsd: 0 } })), findUnique: vi.fn(), create: vi.fn() },
      adapterFactoryBatchEvent: { count: vi.fn(async () => 0), findUnique: vi.fn(async () => null), create: vi.fn(async ({ data }) => data) }
    };
    prisma.$transaction = vi.fn(async (run: (tx: typeof prisma) => Promise<unknown>) => run(prisma));
    const flags = { enabled: vi.fn((name: string) => name === "BROWSER_EXECUTION_ENABLED" || name === "ANONYMOUS_BROWSER_OBSERVATION") };
    const browser = { observeSelected: vi.fn() };
    const service = new PlatformAdapterFactoryService(prisma, new ConfigService({}), undefined, undefined, flags as never, browser as never);
    vi.spyOn(service, "batchDetail").mockResolvedValue({ id: "batch-1", status: "stopped" } as never);

    await expect(service.startBrowserBatch("batch-1", { id: "operator", email: "operator@example.test" })).resolves.toEqual({ id: "batch-1", status: "stopped" });

    expect(browser.observeSelected).not.toHaveBeenCalled();
    expect(prisma.adapterFactoryBatch.updateMany).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: "stopped", stopRequestedAt: expect.any(Date) }) }));
    expect(prisma.adapterFactoryBatchSite.updateMany).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: "stopped", actualCostUsd: 0, result: expect.objectContaining({ blocker: "browser_observation_frozen_budget_invalid", retryable: false, costUpperBoundApplied: false }) }) }));
    expect(prisma.adapterFactoryCostEvent.create).not.toHaveBeenCalled();
    expect(prisma.adapterFactoryBatchEvent.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ eventType: "browser_site_finished" }) }));
  });

  it("does not overwrite recovery when a browser result loses the startedAt settlement fence", async () => {
    const batch = { id: "batch-1", maxBrowserSeconds: 30, sites: [{ id: "batch-site-1", siteId: "site-1", status: "running", riskReview: { sourceUrls: ["https://notepad-fixture-a.example/"] }, site: { domain: "notepad-fixture-a.example" } }] };
    const prisma: any = {
      adapterFactoryBatch: {
        findUnique: vi.fn().mockResolvedValueOnce(null).mockResolvedValueOnce({ status: "approved", type: "BROWSER_OBSERVATION_ONLY", maxBrowserSeconds: 30, maxSiteUsd: .003, maxTransientRetries: 0, sites: [approvedBrowserSite("approved")] }),
        updateMany: vi.fn().mockResolvedValueOnce({ count: 1 }).mockResolvedValueOnce({ count: 0 }),
        findUniqueOrThrow: vi.fn().mockResolvedValueOnce(batch).mockResolvedValueOnce({ stopRequestedAt: null })
      },
      adapterFactoryBatchSite: { updateMany: vi.fn(async () => ({ count: 1 })) },
      adapterFactoryCandidate: { updateMany: vi.fn() },
      adapterFactoryCostEvent: { aggregate: vi.fn(async () => ({ _sum: { amountUsd: 0 } })), findUnique: vi.fn(), create: vi.fn() },
      adapterFactoryBatchEvent: { findUnique: vi.fn(), create: vi.fn() }
    };
    prisma.$transaction = vi.fn(async (run: (tx: typeof prisma) => Promise<unknown>) => run(prisma));
    const flags = { enabled: vi.fn((name: string) => name === "BROWSER_EXECUTION_ENABLED" || name === "ANONYMOUS_BROWSER_OBSERVATION") };
    const browser = { observeSelected: vi.fn(async () => ({ id: "observation-late", browserSeconds: 1, durationMs: 1_000, blockedReason: null, useful: true, aiEligible: false, counters: zeroCounters(), billableDurationMs: 1_000, cleanupDurationMs: 10 })) };
    const service = new PlatformAdapterFactoryService(prisma, new ConfigService({ ADAPTER_FACTORY_BROWSER_SECOND_COST_USD: ".0001" }), undefined, undefined, flags as never, browser as never);
    vi.spyOn(service, "batchDetail").mockResolvedValue({ id: batch.id } as never);

    await service.startBrowserBatch(batch.id, { id: "operator", email: "operator@example.test" });

    expect(prisma.adapterFactoryBatchSite.updateMany).toHaveBeenCalledTimes(1);
    expect(prisma.adapterFactoryCandidate.updateMany).not.toHaveBeenCalled();
    expect(prisma.adapterFactoryCostEvent.create).not.toHaveBeenCalled();
    expect(prisma.adapterFactoryBatchEvent.create).not.toHaveBeenCalled();
  });

  it("atomically stops a running browser batch and its owned site", async () => {
    const prisma: any = {
      adapterFactoryBatch: { update: vi.fn(async () => ({ id: "batch-1" })) },
      adapterFactoryBatchSite: { updateMany: vi.fn(async () => ({ count: 1 })) },
      adapterFactoryBatchEvent: { create: vi.fn(async ({ data }) => data) }
    };
    prisma.$transaction = vi.fn(async (run: (tx: typeof prisma) => Promise<unknown>) => run(prisma));
    const service = new PlatformAdapterFactoryService(prisma, new ConfigService({}));
    vi.spyOn(service, "batchDetail").mockResolvedValue({ id: "batch-1", status: "stopped" } as never);

    await service.stopHttpBatch("batch-1", { id: "operator", email: "operator@example.test" });

    expect(prisma.adapterFactoryBatch.update).toHaveBeenCalledWith({ where: { id: "batch-1" }, data: { stopRequestedAt: expect.any(Date), status: "stopped", finishedAt: expect.any(Date) } });
    expect(prisma.adapterFactoryBatchSite.updateMany).toHaveBeenCalledWith({ where: { batchId: "batch-1", status: "running" }, data: { status: "stopped", finishedAt: expect.any(Date) } });
    expect(prisma.adapterFactoryBatchEvent.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ eventType: "stop_requested" }) }));
  });

  it("reconciles a stale HTTP batch and requeues only untouched sites", async () => {
    const prisma: any = {
      adapterFactoryBatch: {
        findUnique: vi.fn(async () => ({ status: "running", type: "HTTP_ENRICHMENT_ONLY", stopRequestedAt: null, approvedBy: { id: "operator", email: "operator@example.test" } })),
        updateMany: vi.fn(async () => ({ count: 1 })),
      },
      adapterFactoryBatchSite: { findMany: vi.fn(async () => []), count: vi.fn(async () => 1) },
      adapterFactoryBatchEvent: { create: vi.fn(async ({ data }) => data) },
    };
    const service = new PlatformAdapterFactoryService(prisma, new ConfigService({}));

    await expect(service.recoverStalledHttpBatch("batch-1")).resolves.toBe(true);

    expect(prisma.adapterFactoryBatch.updateMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ status: "running" }), data: { status: "approved", startedAt: null } }));
    expect(prisma.adapterFactoryBatchEvent.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ eventType: "worker_delivery_recovered" }) }));
  });

  it("terminalizes an approved HTTP batch after its bounded delivery budget", async () => {
    const prisma: any = {
      adapterFactoryBatch: {
        findUnique: vi.fn(async () => ({ status: "approved", type: "HTTP_ENRICHMENT_ONLY", approvedById: "operator" })),
        updateMany: vi.fn(async () => ({ count: 1 })),
      },
      adapterFactoryBatchSite: { updateMany: vi.fn(async () => ({ count: 1 })) },
      adapterFactoryBatchEvent: { create: vi.fn(async ({ data }) => data) },
    };
    const service = new PlatformAdapterFactoryService(prisma, new ConfigService({}));

    await expect(service.stopUndeliverableHttpBatch("batch-1")).resolves.toBe(true);

    expect(prisma.adapterFactoryBatchSite.updateMany).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: "transient_failure", result: { blocker: "worker_delivery_exhausted", retryable: false } }) }));
    expect(prisma.adapterFactoryBatchEvent.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ eventType: "worker_delivery_exhausted" }) }));
  });

  it("terminalizes unfinished candidate preparation without leaving a phantom running state", async () => {
    const candidatePlan = createSiteLaboratoryCandidatePlan({
      researchPreviewHash: `sha256:${"a".repeat(64)}`,
      siteIds: ["site-1"],
      materializerVersion: SELECTED_SITE_EVIDENCE_PACKAGE_MATERIALIZER_VERSION,
      candidatePipelineVersion: AI_ADAPTER_CANDIDATE_PROMPT_VERSION,
      maxAttemptsPerSite: 2,
      maxAiCalls: 2,
      maxAiUsd: .52,
    });
    const prisma: any = {
      adapterFactoryBatch: {
        findUnique: vi.fn(async () => ({
          status: "running", type: "HTTP_ENRICHMENT_ONLY", approvedById: "operator",
          filters: { source: "site_laboratory_prepare_v1", candidatePlan }, allowedStages: ["http_enrichment", "ai_candidate"],
          sites: [{ siteId: "site-1", status: "enrichment_useful", site: { domain: "safe.example" } }], events: [],
        })),
        updateMany: vi.fn(async () => ({ count: 1 })),
      },
      adapterFactoryBatchSite: { updateMany: vi.fn(async () => ({ count: 0 })) },
      adapterFactoryCandidate: { updateMany: vi.fn(async () => ({ count: 1 })) },
      adapterFactoryBatchEvent: { upsert: vi.fn(async ({ create }) => create), create: vi.fn(async ({ data }) => data) },
    };
    const service = new PlatformAdapterFactoryService(prisma, new ConfigService({}));

    await expect(service.stopUndeliverableHttpBatch("batch-1")).resolves.toBe(true);
    expect(prisma.adapterFactoryCandidate.updateMany).toHaveBeenCalledWith({ where: { siteId: { in: ["site-1"] } }, data: { status: "AI_INVALID" } });
    expect(prisma.adapterFactoryBatchEvent.upsert).toHaveBeenCalledWith(expect.objectContaining({ create: expect.objectContaining({ eventType: "candidate_preparation_site_failed", payload: expect.objectContaining({ blocker: "worker_delivery_exhausted" }) }) }));
    expect(prisma.adapterFactoryBatchEvent.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ payload: expect.objectContaining({ outcome: "terminal_without_candidate_completion" }) }) }));
  });

  it("refuses a second browser retry after the one-retry budget is exhausted", async () => {
    const prisma = { adapterFactoryBatch: { findUnique: vi.fn().mockResolvedValueOnce(null).mockResolvedValueOnce({ status: "completed", type: "BROWSER_OBSERVATION_ONLY", maxBrowserSeconds: 30, maxSiteUsd: .003, maxTransientRetries: 1, sites: [approvedBrowserSite("transient_failure")] }), updateMany: vi.fn() }, adapterFactoryBatchEvent: { count: vi.fn(async () => 2) } };
    const flags = { enabled: vi.fn((name: string) => name === "BROWSER_EXECUTION_ENABLED" || name === "AI_READONLY_ENRICHMENT" || name === "ANONYMOUS_BROWSER_OBSERVATION") };
    const browser = { observeSelected: vi.fn() };
    const service = new PlatformAdapterFactoryService(prisma as never, new ConfigService({ ADAPTER_FACTORY_BROWSER_SECOND_COST_USD: ".0001" }), undefined, undefined, flags as never, browser as never);
    await expect(service.startBrowserBatch("batch-1", { id: "operator", email: "operator@example.test" })).rejects.toThrow("browser_observation_batch_not_startable");
    expect(prisma.adapterFactoryBatch.updateMany).not.toHaveBeenCalled(); expect(browser.observeSelected).not.toHaveBeenCalled();
  });

  it("refuses a browser attempt when cumulative actual cost would exceed the frozen envelope", async () => {
    const prisma = { adapterFactoryBatch: { findUnique: vi.fn().mockResolvedValueOnce(null).mockResolvedValueOnce({ status: "approved", type: "BROWSER_OBSERVATION_ONLY", maxBrowserSeconds: 30, maxSiteUsd: .006, maxTransientRetries: 1, sites: [approvedBrowserSite("approved")] }), updateMany: vi.fn() }, adapterFactoryCostEvent: { aggregate: vi.fn(async () => ({ _sum: { amountUsd: .004 } })) } };
    const flags = { enabled: vi.fn((name: string) => name === "BROWSER_EXECUTION_ENABLED" || name === "AI_READONLY_ENRICHMENT" || name === "ANONYMOUS_BROWSER_OBSERVATION") };
    const browser = { observeSelected: vi.fn() };
    const service = new PlatformAdapterFactoryService(prisma as never, new ConfigService({ ADAPTER_FACTORY_BROWSER_SECOND_COST_USD: ".0001" }), undefined, undefined, flags as never, browser as never);
    await expect(service.startBrowserBatch("batch-1", { id: "operator", email: "operator@example.test" })).rejects.toThrow("browser_observation_cost_ceiling_exceeded");
    expect(prisma.adapterFactoryBatch.updateMany).not.toHaveBeenCalled(); expect(browser.observeSelected).not.toHaveBeenCalled();
  });

  it("allows isolated read-only browser research while the live runtime kill switches are enabled", () => {
    const prisma = { adapterFactoryBatch: { create: vi.fn() } }; const browser = { previewExact: vi.fn() };
    const flags = { enabled: vi.fn((name: string) => ["BROWSER_EXECUTION_ENABLED", "AI_READONLY_ENRICHMENT", "ANONYMOUS_BROWSER_OBSERVATION", "PLACEMENT_MUTATION_ENABLED"].includes(name)) };
    const service = new PlatformAdapterFactoryService(prisma as never, new ConfigService({}), undefined, undefined, flags as never, browser as never);
    expect(() => (service as any).assertBrowserBatchFlags()).not.toThrow();
    expect(browser.previewExact).not.toHaveBeenCalled(); expect(prisma.adapterFactoryBatch.create).not.toHaveBeenCalled();
  });
});

function row(input: { id: string; domain: string; status?: string; automationAllowed: boolean }) {
  return {
    id: input.id, domain: input.domain, status: input.status ?? "candidate", notes: null, automationAllowed: input.automationAllowed, requiresCaptcha: false, createdAt: new Date("2026-08-03T00:00:00.000Z"),
    adapterFactoryCandidate: null, anonymousEnrichments: [], browserObservations: [], adapterDrafts: [], vnextAdapterCandidateDrafts: [], platformRuns: [], adapterFactoryCostEvents: [], _count: { placements: 0 }
  };
}

function permission(siteId: string) {
  return {
    id: `permission-${siteId}`, siteId, evidenceType: "operator", registrySource: "test", registryDigest: `digest-${siteId}`,
    scope: ["content:publish", "automation:execute"], validUntil: null, revokedAt: null, policyVersion: "v1", createdAt: new Date("2026-08-01T00:00:00.000Z"),
  };
}
