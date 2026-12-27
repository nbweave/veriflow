import { createHash, randomUUID } from "node:crypto";
import { ConfigService } from "@nestjs/config";
import { AdapterFactoryCandidateStatus, Prisma, PrismaClient } from "@prisma/client";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { PlatformAdapterFactoryService } from "./platform-adapter-factory.service";
import { SiteLaboratoryCandidateLifecycleService } from "./site-laboratory-candidate-lifecycle.service";
import { SiteLaboratoryService } from "./site-laboratory.service";
import { AI_ADAPTER_CANDIDATE_PROMPT_VERSION } from "./platform-vnext-adapter-candidate-contract";
import { AI_ADAPTER_CANDIDATE_SERVED_READ_PROMPT_VERSION } from "./platform-vnext-adapter-candidate-contract";
import { SELECTED_SITE_EVIDENCE_PACKAGE_MATERIALIZER_VERSION } from "./platform-site-evidence-package.service";
import {
  SITE_LABORATORY_PREPARATION_SOURCE,
  createSiteLaboratoryCandidatePlan,
  siteLaboratoryCandidatePlan,
  type SiteLaboratoryCandidatePlan,
} from "./site-laboratory-contract";

/**
 * FALSIFIER (independent, adversarial) for OPERATOR-PREPARE-REOBSERVATION-20261004, written from the contract
 * (contract.md, sha256 b04ab74b...) without reading the implementation. Base 874abba lacks the capability, so every
 * capability test fails there; titles marked "HOLDS@874abba" pin unchanged behaviour and pass on both sides.
 *
 * Section 4 runs on a REAL disposable PostgreSQL only when REOBSERVATION_TEST_DATABASE_URL is set (loopback host only):
 *   REOBSERVATION_TEST_DATABASE_URL=postgresql://<user>:<password>@127.0.0.1:<port>/<db>?schema=public \
 *     npx vitest run apps/api/src/platform/site-laboratory-reobservation.falsifier.test.ts
 * It only inserts rows with random ids; nothing is dropped or truncated.
 * The final "R2" block (round 2) attacks the implementation at e296bf2 (contract incl. §6) on the same database; its
 * "VIOLATION:" tests fail while the defect exists.
 *
 * Interpretations where the contract is open (each pinned by its own titled test so a dispute is visible):
 *   - reasonSha256 is accepted as bare hex or "sha256:<hex>" of the UTF-8 trimmed reason;
 *   - the batch_approved binding is accepted as payload.reobservation or spread into the payload;
 *   - "control characters" is read as Unicode Cc (C0, DEL, C1) and "newline" includes U+2028/U+2029 (separate titles);
 *   - a terminal NOT_FRESH is accepted when the code is recorded in any successor event payload or batch-site result.
 */

const BINDING_SCHEMA = "site-laboratory-reobservation-v1";
const PRIOR_ID = "cmus3y52v00000000priorbatch";
const SUCCESSOR_ID = "cmusreobs0000000successor1";
const REASON = "Fresh read-only observation after the stopped prepare batch QX7";
const HEX64 = /^[a-f0-9]{64}$/u;
const HASH_A = `sha256:${"a".repeat(64)}`;
const HASH_B = `sha256:${"b".repeat(64)}`;
const OPERATOR = { id: "operator-1", email: "operator@example.test" };

const sha256Hex = (value: string) => createHash("sha256").update(value, "utf8").digest("hex");
/** The 874abba identity hash (platform-adapter-factory.service.ts stableHash: sha256 hex of JSON.stringify). */
const legacyStableHash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const reobservationOf = (supersedesBatchId: string, reason = REASON) => ({ supersedesBatchId, reason });

type Outcome = { status: "resolved"; id: string | null } | { status: number | "not-http"; code: string };

function httpStatus(error: unknown) {
  const getStatus = (error as { getStatus?: () => number } | null)?.getStatus;
  return typeof getStatus === "function" ? getStatus.call(error) : "not-http" as const;
}

async function outcome(work: Promise<unknown>): Promise<Outcome> {
  try {
    const value = await work;
    return { status: "resolved", id: (value as { id?: string } | null)?.id ?? null };
  } catch (error) {
    return { status: httpStatus(error), code: error instanceof Error ? error.message : String(error) };
  }
}

function expectReasonDigest(value: unknown, reason: string) {
  const hex = sha256Hex(reason.trim());
  expect([hex, `sha256:${hex}`]).toContain(value);
}

function expectBinding(actual: unknown, expected: { supersedesBatchId: string; originalApprovalHash: string; actorId: string; reason: string }) {
  expect(actual).toEqual({
    schemaVersion: BINDING_SCHEMA,
    supersedesBatchId: expected.supersedesBatchId,
    originalApprovalHash: expected.originalApprovalHash,
    ordinal: 1,
    reasonSha256: expect.any(String),
    actorId: expected.actorId,
  });
  expectReasonDigest((actual as { reasonSha256: unknown }).reasonSha256, expected.reason);
}

function expectEventBinding(payload: unknown, expected: Parameters<typeof expectBinding>[1]) {
  const record = payload as Record<string, unknown>;
  if (record && typeof record === "object" && "reobservation" in record) return expectBinding(record.reobservation, expected);
  expect(record).toMatchObject({ schemaVersion: BINDING_SCHEMA, supersedesBatchId: expected.supersedesBatchId, originalApprovalHash: expected.originalApprovalHash, ordinal: 1, actorId: expected.actorId });
  expectReasonDigest(record.reasonSha256, expected.reason);
}

/* ------------------------------------------------------------------------------------------------------------------ */
/* 1. API: SiteLaboratoryService.start / readOnlyStart                                                               */
/* ------------------------------------------------------------------------------------------------------------------ */

describe("1 API · SiteLaboratoryService.start reobservation field", () => {
  const user = { sub: "operator-1", email: "operator@example.test" } as never;
  const candidatePlan = { previewHash: HASH_B, researchPreviewHash: HASH_A, siteIds: ["site-1"], maxAttemptsPerSite: 1, maxAiCalls: 1, maxAiUsd: .26 };
  const base = { kind: "PREPARE_ADAPTER", siteIds: ["site-1"], maxBatchUsd: .268, concurrency: 1, previewHash: HASH_B, maxAiAttemptsPerSite: 1 };
  const valid = reobservationOf(PRIOR_ID);

  function lab() {
    const factory = {
      previewCandidatePreparation: vi.fn(async (..._args: unknown[]) => ({ admitted: true, previewHash: HASH_B, researchPreviewHash: HASH_A, limits: { maxBatchUsd: .268 }, candidatePlan })),
      previewHttpBatchSelection: vi.fn(async (..._args: unknown[]) => ({ admitted: true, previewHash: HASH_B })),
      createHttpBatch: vi.fn(async (..._args: unknown[]) => ({ id: "successor-1", status: "approved" })),
      recoverStalledHttpBatch: vi.fn(),
      stopUndeliverableHttpBatch: vi.fn(),
      stopHttpBatch: vi.fn(),
    };
    const queue = { addAdapterFactoryWorkJob: vi.fn(async (..._args: unknown[]) => ({})), adapterFactoryWorkJobState: vi.fn(async () => null) };
    const prisma = {
      adapterFactoryBatch: { findMany: vi.fn(async (..._args: unknown[]) => [] as unknown[]) },
      adapterFactoryBatchEvent: { count: vi.fn(async () => 0), create: vi.fn(async () => ({})) },
    };
    const service = new SiteLaboratoryService(prisma as never, factory as never, queue as never, { approve: vi.fn(), reject: vi.fn() } as never);
    return { service, factory, queue, prisma };
  }

  const malformed: Array<[string, Record<string, unknown>]> = [
    ["reobservation: null", { reobservation: null }],
    ["reobservation as a bare id string", { reobservation: PRIOR_ID }],
    ["reobservation as an array", { reobservation: [PRIOR_ID, REASON] }],
    ["reobservation as a number", { reobservation: 1 }],
    ["reobservation: true", { reobservation: true }],
    ["an empty reobservation object", { reobservation: {} }],
    ["a missing supersedesBatchId", { reobservation: { reason: REASON } }],
    ["a missing reason", { reobservation: { supersedesBatchId: PRIOR_ID } }],
    ["an extra key ordinal", { reobservation: { ...valid, ordinal: 1 } }],
    ["an extra key actorId (no caller-supplied operator identity)", { reobservation: { ...valid, actorId: "operator-2" } }],
    ["an extra key approvalHash (successor identity is server-computed)", { reobservation: { ...valid, approvalHash: "c".repeat(64) } }],
    ["an extra key originalApprovalHash", { reobservation: { ...valid, originalApprovalHash: "c".repeat(64) } }],
    ["an extra key reasonSha256", { reobservation: { ...valid, reasonSha256: sha256Hex(REASON) } }],
    ["supersedesBatchId as a number", { reobservation: { supersedesBatchId: 12345678901234567890, reason: REASON } }],
    ["supersedesBatchId: null", { reobservation: { supersedesBatchId: null, reason: REASON } }],
    ["an empty supersedesBatchId", { reobservation: { supersedesBatchId: "", reason: REASON } }],
    ["a 19-character supersedesBatchId", { reobservation: { supersedesBatchId: "a".repeat(19), reason: REASON } }],
    ["a 41-character supersedesBatchId", { reobservation: { supersedesBatchId: "a".repeat(41), reason: REASON } }],
    ["an uppercase supersedesBatchId", { reobservation: { supersedesBatchId: "CMUS3Y52V00000000PRIORBATCH", reason: REASON } }],
    ["a supersedesBatchId with a hyphen", { reobservation: { supersedesBatchId: "cmus3y52v-0000000priorbatch", reason: REASON } }],
    ["a supersedesBatchId with an underscore", { reobservation: { supersedesBatchId: "cmus3y52v_0000000priorbatch", reason: REASON } }],
    ["a whitespace-padded supersedesBatchId", { reobservation: { supersedesBatchId: ` ${PRIOR_ID} `, reason: REASON } }],
    ["a supersedesBatchId with a trailing newline", { reobservation: { supersedesBatchId: `${PRIOR_ID}\n`, reason: REASON } }],
    ["a supersedesBatchId with non-ASCII digits", { reobservation: { supersedesBatchId: "cmus3y52v٣٣٣٣٣٣٣٣priorbatch", reason: REASON } }],
    ["reason as a number", { reobservation: { supersedesBatchId: PRIOR_ID, reason: 12345 } }],
    ["reason: null", { reobservation: { supersedesBatchId: PRIOR_ID, reason: null } }],
    ["reason as an array", { reobservation: { supersedesBatchId: PRIOR_ID, reason: [REASON] } }],
    ["reason as an object", { reobservation: { supersedesBatchId: PRIOR_ID, reason: { text: REASON } } }],
    ["an empty reason", { reobservation: { supersedesBatchId: PRIOR_ID, reason: "" } }],
    ["a whitespace-only reason", { reobservation: { supersedesBatchId: PRIOR_ID, reason: "      " } }],
    ["a reason of trimmed length 2", { reobservation: { supersedesBatchId: PRIOR_ID, reason: "ab" } }],
    ["a padded reason of trimmed length 2", { reobservation: { supersedesBatchId: PRIOR_ID, reason: "   ab   " } }],
    ["a reason of length 201 (max+1)", { reobservation: { supersedesBatchId: PRIOR_ID, reason: "x".repeat(201) } }],
    ["a padded reason of trimmed length 201", { reobservation: { supersedesBatchId: PRIOR_ID, reason: `  ${"x".repeat(201)}  ` } }],
    ["a reason with NUL", { reobservation: { supersedesBatchId: PRIOR_ID, reason: "stop\u0000reason" } }],
    ["a reason with TAB", { reobservation: { supersedesBatchId: PRIOR_ID, reason: "stop\treason" } }],
    ["a reason with LF", { reobservation: { supersedesBatchId: PRIOR_ID, reason: "stop\nreason" } }],
    ["a reason with CR", { reobservation: { supersedesBatchId: PRIOR_ID, reason: "stop\rreason" } }],
    ["a reason with CRLF", { reobservation: { supersedesBatchId: PRIOR_ID, reason: "stop\r\nreason" } }],
    ["a reason with ESC", { reobservation: { supersedesBatchId: PRIOR_ID, reason: "stop\u001b[31mreason" } }],
    ["a reason with DEL", { reobservation: { supersedesBatchId: PRIOR_ID, reason: "stop\u007freason" } }],
    ["a reason with <", { reobservation: { supersedesBatchId: PRIOR_ID, reason: "stop <reason" } }],
    ["a reason with >", { reobservation: { supersedesBatchId: PRIOR_ID, reason: "stop > reason" } }],
    ["a reason with markup", { reobservation: { supersedesBatchId: PRIOR_ID, reason: "<b>stop</b> reason" } }],
    ["kind READONLY_RESEARCH", { kind: "READONLY_RESEARCH", reobservation: valid }],
    ["two sites", { siteIds: ["site-1", "site-2"], reobservation: valid }],
    ["maxAiAttemptsPerSite 2", { maxAiAttemptsPerSite: 2, reobservation: valid }],
  ];

  it.each(malformed)("refuses %s with 400 SITE_LABORATORY_REOBSERVATION_INVALID and writes nothing", async (_title, patch) => {
    const h = lab();
    expect(await outcome(h.service.start({ ...base, ...patch }, user))).toEqual({ status: 400, code: "SITE_LABORATORY_REOBSERVATION_INVALID" });
    expect(h.factory.createHttpBatch).not.toHaveBeenCalled();
    expect(h.queue.addAdapterFactoryWorkJob).not.toHaveBeenCalled();
    expect(h.prisma.adapterFactoryBatchEvent.create).not.toHaveBeenCalled();
  });

  const strictReading: Array<[string, string]> = [
    ["C1 control NEL U+0085", "stop\u0085reason"],
    ["C1 control CSI U+009B", "stop\u009breason"],
    ["LINE SEPARATOR U+2028", "stop reason"],
    ["PARAGRAPH SEPARATOR U+2029", "stop reason"],
  ];

  it.each(strictReading)("strict reading of 'no control characters or newline': refuses a reason with %s", async (_title, reason) => {
    const h = lab();
    expect(await outcome(h.service.start({ ...base, reobservation: reobservationOf(PRIOR_ID, reason) }, user))).toEqual({ status: 400, code: "SITE_LABORATORY_REOBSERVATION_INVALID" });
    expect(h.factory.createHttpBatch).not.toHaveBeenCalled();
  });

  const accepted: Array<[string, { supersedesBatchId: string; reason: string }]> = [
    ["a 20-character id", { supersedesBatchId: "a1".repeat(10), reason: REASON }],
    ["a 40-character id", { supersedesBatchId: "z9".repeat(20), reason: REASON }],
    ["a cuid-shaped id", { supersedesBatchId: PRIOR_ID, reason: REASON }],
    ["a reason of length 3 (min)", { supersedesBatchId: PRIOR_ID, reason: "abc" }],
    ["a padded reason of trimmed length 3", { supersedesBatchId: PRIOR_ID, reason: "   abc   " }],
    ["a reason of length 199 (max-1)", { supersedesBatchId: PRIOR_ID, reason: "y".repeat(199) }],
    ["a reason of length 200 (max)", { supersedesBatchId: PRIOR_ID, reason: "y".repeat(200) }],
    ["a padded reason of raw length 204 and trimmed length 200", { supersedesBatchId: PRIOR_ID, reason: `  ${"y".repeat(200)}  ` }],
    ["a Cyrillic reason", { supersedesBatchId: PRIOR_ID, reason: "Повторное наблюдение после остановки" }],
    ["a reason with punctuation and quotes", { supersedesBatchId: PRIOR_ID, reason: "Re-run: \"fresh\" read-only check (seq 475) & notes; 50% /path?x=1" }],
  ];

  it.each(accepted)("accepts %s and passes exactly {supersedesBatchId, reason} into createHttpBatch as the authenticated user", async (_title, reobservation) => {
    const h = lab();
    h.prisma.adapterFactoryBatch.findMany.mockResolvedValue([{ id: "successor-1", filters: { source: SITE_LABORATORY_PREPARATION_SOURCE, selectionPreviewHash: HASH_A } }]);
    await expect(h.service.start({ ...base, reobservation }, user)).resolves.toEqual({ id: "successor-1", kind: "FACTORY_BATCH", status: "queued" });
    expect(h.factory.createHttpBatch).toHaveBeenCalledTimes(1);
    const [batchInput, operator, ...rest] = h.factory.createHttpBatch.mock.calls[0] as [Record<string, any>, unknown, ...unknown[]];
    expect(rest.filter((value) => value !== undefined)).toEqual([]);
    expect(operator).toEqual({ id: "operator-1", email: "operator@example.test" });
    expect(batchInput).toMatchObject({ siteIds: ["site-1"], maxBatchUsd: .268, concurrency: 1, selectionPreviewHash: HASH_A, candidatePlan });
    expect(batchInput.reobservation, "createHttpBatch input carries no reobservation").toBeTypeOf("object");
    expect(Object.keys(batchInput.reobservation ?? {}).sort()).toEqual(["reason", "supersedesBatchId"]);
    expect(batchInput.reobservation.supersedesBatchId).toBe(reobservation.supersedesBatchId);
    expect(String(batchInput.reobservation.reason).trim()).toBe(reobservation.reason.trim());
    expect(h.queue.addAdapterFactoryWorkJob).toHaveBeenCalledWith("successor-1");
  });

  it("accepts an absent maxAiAttemptsPerSite with a reobservation (contract: 'absent or 1')", async () => {
    const h = lab();
    const { maxAiAttemptsPerSite: _omitted, ...withoutAttempts } = base;
    await expect(h.service.start({ ...withoutAttempts, reobservation: valid }, user)).resolves.toMatchObject({ id: "successor-1", kind: "FACTORY_BATCH" });
    expect((h.factory.createHttpBatch.mock.calls[0]![0] as Record<string, any>).reobservation).toMatchObject({ supersedesBatchId: PRIOR_ID });
  });

  it("HOLDS@874abba: an absent field passes the identical PREPARE_ADAPTER batch input and response", async () => {
    const h = lab();
    await expect(h.service.start(base, user)).resolves.toEqual({ id: "successor-1", kind: "FACTORY_BATCH", status: "queued" });
    expect(h.factory.previewCandidatePreparation).toHaveBeenCalledWith({ siteIds: ["site-1"], concurrency: 1, maxAiAttemptsPerSite: 1 });
    expect(h.factory.createHttpBatch).toHaveBeenCalledWith({ siteIds: ["site-1"], maxBatchUsd: .268, concurrency: 1, selectionPreviewHash: HASH_A, candidatePlan }, { id: "operator-1", email: "operator@example.test" });
  });

  it("HOLDS@874abba: an absent field keeps READONLY_RESEARCH, two sites and maxAiAttemptsPerSite 2 admissible", async () => {
    const readonly = lab();
    await expect(readonly.service.start({ kind: "READONLY_RESEARCH", siteIds: ["site-1", "site-2"], maxBatchUsd: .016, concurrency: 2, previewHash: HASH_B }, user)).resolves.toMatchObject({ id: "successor-1" });
    expect(readonly.factory.createHttpBatch).toHaveBeenCalledWith({ siteIds: ["site-1", "site-2"], maxBatchUsd: .016, concurrency: 2, selectionPreviewHash: HASH_B }, { id: "operator-1", email: "operator@example.test" });
    const twice = lab();
    await expect(twice.service.start({ ...base, maxAiAttemptsPerSite: 2 }, user)).resolves.toMatchObject({ id: "successor-1" });
    expect(twice.factory.createHttpBatch).toHaveBeenCalledTimes(1);
  });
});

/* ------------------------------------------------------------------------------------------------------------------ */
/* 2. Factory: PlatformAdapterFactoryService.createHttpBatch (no database)                                             */
/* ------------------------------------------------------------------------------------------------------------------ */

function factoryRow(id: string, domain: string) {
  return {
    id, domain, status: "candidate", notes: null, automationAllowed: true, requiresCaptcha: false, createdAt: new Date("2026-08-03T00:00:00.000Z"),
    adapterFactoryCandidate: null, anonymousEnrichments: [], browserObservations: [], adapterDrafts: [], vnextAdapterCandidateDrafts: [], platformRuns: [], adapterFactoryCostEvents: [], _count: { placements: 0 },
  };
}

function factoryUnit(options: { flags?: (name: string) => boolean; existing?: Record<string, unknown> | null } = {}) {
  const writes: Array<{ op: string; args: unknown }> = [];
  const rows = [factoryRow("site-1", "safe.example"), factoryRow("site-2", "second.example")];
  const read = (value: unknown) => vi.fn(async (..._args: unknown[]) => value);
  let sequence = 0;
  const write = (op: string, result: (args: any) => unknown = () => ({ count: 0 })) => vi.fn(async (args: any) => { writes.push({ op, args }); return result(args); });
  const prisma: Record<string, any> = {
    site: { findMany: vi.fn(async ({ where }: any = {}) => rows.filter((row) => !where?.id?.in || where.id.in.includes(row.id))) },
    sitePermissionEvidence: { findMany: read([]) },
    adapterFactoryBatch: {
      findUnique: read(options.existing ?? null), findFirst: read(null), findMany: read([]), count: read(0),
      create: write("adapterFactoryBatch.create", ({ data }) => ({ id: `batch-${++sequence}`, ...data })),
      update: write("adapterFactoryBatch.update"), updateMany: write("adapterFactoryBatch.updateMany"), upsert: write("adapterFactoryBatch.upsert"),
    },
    adapterFactoryBatchSite: { findFirst: read(null), findMany: read([]), count: read(0), updateMany: write("adapterFactoryBatchSite.updateMany"), create: write("adapterFactoryBatchSite.create") },
    placementConveyorAttempt: { findFirst: read(null), findMany: read([]), count: read(0) },
    adapterFactoryBatchEvent: { findFirst: read(null), findMany: read([]), count: read(0), create: write("adapterFactoryBatchEvent.create", ({ data }) => data), upsert: write("adapterFactoryBatchEvent.upsert") },
    $executeRaw: vi.fn(async () => 1), $executeRawUnsafe: vi.fn(async () => 1), $queryRaw: vi.fn(async () => []), $queryRawUnsafe: vi.fn(async () => []),
  };
  prisma.$transaction = vi.fn(async (work: unknown) => typeof work === "function" ? (work as (tx: unknown) => unknown)(prisma) : Promise.all(work as Promise<unknown>[]));
  const flags = { enabled: vi.fn(options.flags ?? ((name: string) => name === "AI_READONLY_ENRICHMENT")) };
  const service = new PlatformAdapterFactoryService(prisma as never, new ConfigService({ ADAPTER_FACTORY_HTTP_REQUEST_COST_USD: ".001" }), undefined, undefined, flags as never);
  vi.spyOn(service, "batchDetail").mockImplementation(async (id: string) => ({ id, status: "approved" }) as never);
  return { service, prisma, writes };
}

async function preparationInput(service: PlatformAdapterFactoryService, siteIds: string[], maxAiAttemptsPerSite: 1 | 2) {
  const preview = await service.previewCandidatePreparation({ siteIds, concurrency: 1, maxAiAttemptsPerSite });
  expect(preview.admitted).toBe(true);
  return { siteIds, concurrency: 1, maxBatchUsd: preview.limits.maxBatchUsd, selectionPreviewHash: preview.researchPreviewHash, candidatePlan: preview.candidatePlan! };
}

function ordinaryApprovalHash(input: { selectionPreviewHash: string; candidatePlan: SiteLaboratoryCandidatePlan; maxBatchUsd: number; concurrency: number }, domains: string[]) {
  const plan = siteLaboratoryCandidatePlan({ source: SITE_LABORATORY_PREPARATION_SOURCE, candidatePlan: input.candidatePlan }, ["http_enrichment", "ai_candidate"]);
  return legacyStableHash({ type: "HTTP_ENRICHMENT_ONLY", source: SITE_LABORATORY_PREPARATION_SOURCE, selectionPreviewHash: input.selectionPreviewHash, candidatePlan: plan, sites: domains, maxHttpRequests: domains.length * 8, maxBatchUsd: input.maxBatchUsd, concurrency: input.concurrency, timeout: 8_000, retries: 1 });
}

describe("2 Factory · createHttpBatch reobservation admission (no database)", () => {
  it("refuses a reobservation with projectOwnership: 400 factory_reobservation_project_owned, nothing written", async () => {
    const h = factoryUnit();
    const input = await preparationInput(h.service, ["site-1"], 1);
    expect(await outcome(h.service.createHttpBatch({ ...input, reobservation: reobservationOf(PRIOR_ID) } as never, OPERATOR, { projectId: "project-1", projectRunId: "run-1" }))).toEqual({ status: 400, code: "factory_reobservation_project_owned" });
    expect(h.writes).toEqual([]);
  });

  it("refuses a plan with maxAttemptsPerSite 2: 400 factory_reobservation_plan_invalid, nothing written", async () => {
    const h = factoryUnit();
    const input = await preparationInput(h.service, ["site-1"], 2);
    expect(await outcome(h.service.createHttpBatch({ ...input, reobservation: reobservationOf(PRIOR_ID) } as never, OPERATOR))).toEqual({ status: 400, code: "factory_reobservation_plan_invalid" });
    expect(h.writes).toEqual([]);
  });

  it("refuses two selected sites: 400 factory_reobservation_plan_invalid, nothing written", async () => {
    const h = factoryUnit();
    const input = await preparationInput(h.service, ["site-1", "site-2"], 1);
    expect(await outcome(h.service.createHttpBatch({ ...input, reobservation: reobservationOf(PRIOR_ID) } as never, OPERATOR))).toEqual({ status: 400, code: "factory_reobservation_plan_invalid" });
    expect(h.writes).toEqual([]);
  });

  it("refuses a request without a candidatePlan (plain HTTP research): 400 factory_reobservation_plan_invalid, nothing written", async () => {
    const h = factoryUnit();
    const preview = await h.service.previewHttpBatchSelection({ siteIds: ["site-1"], concurrency: 1 });
    const input = { siteIds: ["site-1"], concurrency: 1, maxBatchUsd: preview.limits.maxBatchUsd, selectionPreviewHash: preview.previewHash };
    expect(await outcome(h.service.createHttpBatch({ ...input, reobservation: reobservationOf(PRIOR_ID) } as never, OPERATOR))).toEqual({ status: 400, code: "factory_reobservation_plan_invalid" });
    expect(h.writes).toEqual([]);
  });

  it("HOLDS@874abba: the unchanged checks run before the reobservation requirements (flags, plan validation, preview binding)", async () => {
    const guarded = factoryUnit({ flags: (name) => name === "AI_READONLY_ENRICHMENT" || name === "PLATFORM_CANARY_EXECUTION" });
    const guardedInput = await preparationInput(guarded.service, ["site-1"], 2);
    expect(await outcome(guarded.service.createHttpBatch({ ...guardedInput, reobservation: reobservationOf(PRIOR_ID) } as never, OPERATOR))).toEqual({ status: 400, code: "factory_http_batch_execution_guard_failed" });

    const tampered = factoryUnit();
    const tamperedInput = await preparationInput(tampered.service, ["site-1"], 2);
    expect(await outcome(tampered.service.createHttpBatch({ ...tamperedInput, candidatePlan: { ...tamperedInput.candidatePlan, siteIds: ["different-site"] }, reobservation: reobservationOf(PRIOR_ID) } as never, OPERATOR))).toEqual({ status: 400, code: "factory_candidate_plan_invalid" });

    const mismatched = factoryUnit();
    const mismatchedInput = await preparationInput(mismatched.service, ["site-1"], 2);
    expect(await outcome(mismatched.service.createHttpBatch({ ...mismatchedInput, maxBatchUsd: mismatchedInput.maxBatchUsd + .001, reobservation: reobservationOf(PRIOR_ID) } as never, OPERATOR))).toEqual({ status: 400, code: "factory_http_selection_preview_mismatch" });
    expect([...guarded.writes, ...tampered.writes, ...mismatched.writes]).toEqual([]);
  });

  it("HOLDS@874abba: an absent field writes the 874abba batch, approvalHash, idempotencyKey and batch_approved event", async () => {
    const h = factoryUnit();
    const input = await preparationInput(h.service, ["site-1"], 1);
    await h.service.createHttpBatch(input, OPERATOR);
    const plan = siteLaboratoryCandidatePlan({ source: SITE_LABORATORY_PREPARATION_SOURCE, candidatePlan: input.candidatePlan }, ["http_enrichment", "ai_candidate"])!;
    const approvalHash = ordinaryApprovalHash(input, ["safe.example"]);
    const filters = { source: SITE_LABORATORY_PREPARATION_SOURCE, selectionPreviewHash: input.selectionPreviewHash, candidatePlan: plan, aiDrafting: true, playwright: false, productionExecution: false };
    expect(h.writes.map((entry) => entry.op)).toEqual(["adapterFactoryBatch.create", "adapterFactoryBatchEvent.create"]);
    expect((h.writes[0]!.args as { data: unknown }).data).toEqual({
      projectRunId: null, status: "approved", type: "HTTP_ENRICHMENT_ONLY", requestedLimit: 1, allowedStages: ["http_enrichment", "ai_candidate"], filters,
      maxBatchUsd: input.maxBatchUsd, maxSiteUsd: Math.round((8 * .001 + plan.maxAiUsd) * 1_000_000) / 1_000_000, concurrency: 1, maxHttpRequests: 8, pageTimeoutMs: 8_000, maxTransientRetries: 1,
      stopConditions: { stopAfterCurrentRequest: true, noAi: false, maxCandidateAttemptsPerSite: 1, noBrowser: true },
      preview: { source: SITE_LABORATORY_PREPARATION_SOURCE, selectionPreviewHash: input.selectionPreviewHash, candidatePlan: plan, expectedUsefulEnrichments: expect.any(Number), shortlisted: [expect.objectContaining({ siteId: "site-1", domain: "safe.example" })] },
      approvedSiteIds: ["site-1"], approvedById: "operator-1", approvedAt: expect.any(Date), approvalHash, idempotencyKey: `factory:http-batch:${approvalHash}`,
      sites: { create: [expect.objectContaining({ siteId: "site-1", ordinal: 0 })] },
    });
    expect((h.writes[1]!.args as { data: unknown }).data).toEqual({
      batchId: "batch-1", actorId: "operator-1", eventType: "batch_approved",
      payload: { type: "HTTP_ENRICHMENT_ONLY", source: SITE_LABORATORY_PREPARATION_SOURCE, selectionPreviewHash: input.selectionPreviewHash, candidatePlan: plan, approvedDomains: ["safe.example"], approvalHash, maxHttpRequests: 8, maxBatchUsd: input.maxBatchUsd, concurrency: 1, expectedUsefulEnrichments: expect.any(Number) },
    });
  });

  it("HOLDS@874abba: an absent field still replays a stopped batch with the same approvalHash and writes nothing", async () => {
    const h = factoryUnit({ existing: { id: PRIOR_ID, status: "stopped", type: "HTTP_ENRICHMENT_ONLY", costEvents: [], sites: [{ status: "stopped", result: null, enrichmentId: null, requestsUsed: 0, actualCostUsd: 0 }] } });
    const input = await preparationInput(h.service, ["site-1"], 1);
    await expect(h.service.createHttpBatch(input, OPERATOR)).resolves.toMatchObject({ id: PRIOR_ID });
    expect(h.writes).toEqual([]);
  });
});

/* ------------------------------------------------------------------------------------------------------------------ */
/* 3. Lifecycle: SiteLaboratoryCandidateLifecycleService on a relational in-memory store                              */
/* ------------------------------------------------------------------------------------------------------------------ */

type Row = Record<string, any>;
const MODEL_NAMES = new Set(Object.values(Prisma.ModelName).map((name) => `${name.charAt(0).toLowerCase()}${name.slice(1)}`));
const FILTER_OPERATORS = new Set(["equals", "in", "notIn", "not", "gt", "gte", "lt", "lte", "contains", "startsWith", "endsWith"]);

function scalar(value: unknown) { return value instanceof Date ? value.getTime() : value === undefined ? null : value; }
function same(left: unknown, right: unknown) { return JSON.stringify(scalar(left)) === JSON.stringify(scalar(right)); }
function compare(left: unknown, right: unknown) { const a = scalar(left) as number | string | null; const b = scalar(right) as number | string | null; if (a === b) return 0; if (a === null) return -1; if (b === null) return 1; return a < b ? -1 : 1; }
function plainObject(value: unknown): value is Row { return Boolean(value) && typeof value === "object" && !Array.isArray(value) && !(value instanceof Date); }

function matches(row: Row, where: Row | undefined): boolean {
  if (!where) return true;
  for (const [key, condition] of Object.entries(where)) {
    if (condition === undefined) continue;
    if (key === "AND") { if (!(Array.isArray(condition) ? condition : [condition]).every((item) => matches(row, item))) return false; continue; }
    if (key === "OR") { if (!(condition as Row[]).some((item) => matches(row, item))) return false; continue; }
    if (key === "NOT") { if ((Array.isArray(condition) ? condition : [condition]).some((item) => matches(row, item))) return false; continue; }
    const value = row[key];
    if (plainObject(condition)) {
      if (!Object.keys(condition).some((operator) => FILTER_OPERATORS.has(operator))) {
        if (plainObject(value) && !matches(value, condition)) return false;
        continue;
      }
      if ("equals" in condition && !same(value, condition.equals)) return false;
      if ("in" in condition && !(condition.in as unknown[]).some((item) => same(value, item))) return false;
      if ("notIn" in condition && (condition.notIn as unknown[]).some((item) => same(value, item))) return false;
      if ("not" in condition && (plainObject(condition.not) ? matches({ [key]: value }, { [key]: condition.not }) : same(value, condition.not))) return false;
      if ("gt" in condition && !(compare(value, condition.gt) > 0)) return false;
      if ("gte" in condition && !(compare(value, condition.gte) >= 0)) return false;
      if ("lt" in condition && !(compare(value, condition.lt) < 0)) return false;
      if ("lte" in condition && !(compare(value, condition.lte) <= 0)) return false;
      if ("startsWith" in condition && !String(value ?? "").startsWith(condition.startsWith)) return false;
      continue;
    }
    if (!same(value, condition)) return false;
  }
  return true;
}

class FakeDb {
  readonly tables = new Map<string, Row[]>();
  readonly writes: Array<{ model: string; op: string; args: unknown }> = [];
  readonly client: any;
  private sequence = 0;

  constructor() {
    const base: Record<string, unknown> = {
      $transaction: vi.fn(async (work: unknown) => typeof work === "function" ? (work as (tx: unknown) => unknown)(this.client) : Promise.all(work as Promise<unknown>[])),
      $executeRaw: vi.fn(async () => 1), $executeRawUnsafe: vi.fn(async () => 1), $queryRaw: vi.fn(async () => []), $queryRawUnsafe: vi.fn(async () => []),
    };
    const models = new Map<string, unknown>();
    this.client = new Proxy(base, {
      get: (target, property) => {
        if (typeof property !== "string") return undefined;
        if (property in target) return target[property];
        if (!MODEL_NAMES.has(property)) return undefined;
        if (!models.has(property)) models.set(property, this.model(property));
        return models.get(property);
      },
    });
  }

  rows(name: string) { if (!this.tables.has(name)) this.tables.set(name, []); return this.tables.get(name)!; }
  row(name: string, id: string) { return this.rows(name).find((row) => row.id === id)!; }
  seed(name: string, row: Row) { const full = { createdAt: new Date(`2026-10-0${1 + (this.sequence++ % 3)}T00:00:00.000Z`), ...row }; this.rows(name).push(full); return full; }
  writesTo(name: string) { return this.writes.filter((entry) => entry.model === name); }

  private hydrate(name: string, row: Row): Row {
    const copy = structuredClone(row);
    if (name === "adapterFactoryBatch") {
      return {
        ...copy,
        sites: this.rows("adapterFactoryBatchSite").filter((site) => site.batchId === row.id).sort((a, b) => a.ordinal - b.ordinal).map((site) => this.hydrate("adapterFactoryBatchSite", site)),
        events: this.rows("adapterFactoryBatchEvent").filter((event) => event.batchId === row.id).map((event) => structuredClone(event)),
        costEvents: this.rows("adapterFactoryCostEvent").filter((event) => event.batchId === row.id).map((event) => structuredClone(event)),
        approvedBy: row.approvedById ? { id: row.approvedById, email: "operator@example.test" } : null,
      };
    }
    if (name === "adapterFactoryBatchSite") return { ...copy, site: structuredClone(this.rows("site").find((site) => site.id === row.siteId) ?? null) };
    return copy;
  }

  private model(name: string) {
    const find = (where?: Row) => this.rows(name).filter((row) => matches(row, where));
    const sort = (rows: Row[], orderBy?: unknown) => {
      const orders = (Array.isArray(orderBy) ? orderBy : orderBy ? [orderBy] : []) as Row[];
      return [...rows].sort((a, b) => {
        for (const order of orders) {
          const [key, direction] = Object.entries(order)[0] ?? [];
          if (!key || typeof direction !== "string") continue;
          const result = compare(a[key], b[key]);
          if (result) return direction === "desc" ? -result : result;
        }
        return 0;
      });
    };
    const apply = (row: Row, data: Row = {}) => {
      for (const [key, value] of Object.entries(data)) {
        if (value === undefined) continue;
        row[key] = plainObject(value) && "set" in value ? value.set : plainObject(value) && "increment" in value ? (row[key] ?? 0) + value.increment : value;
      }
      row.updatedAt = new Date();
    };
    const insert = (data: Row) => {
      if (data.idempotencyKey && this.rows(name).some((row) => row.idempotencyKey === data.idempotencyKey)) throw Object.assign(new Error(`Unique constraint failed on ${name}.idempotencyKey`), { code: "P2002" });
      const now = new Date();
      const row = { id: data.id ?? `${name}-${++this.sequence}`, createdAt: now, updatedAt: now, ...data };
      this.rows(name).push(row);
      return row;
    };
    const log = (op: string, args: unknown) => this.writes.push({ model: name, op, args });
    return {
      findUnique: async ({ where }: Row = {}) => { const row = find(where)[0]; return row ? this.hydrate(name, row) : null; },
      findUniqueOrThrow: async ({ where }: Row = {}) => { const row = find(where)[0]; if (!row) throw new Error(`${name} not found`); return this.hydrate(name, row); },
      findFirst: async ({ where, orderBy }: Row = {}) => { const row = sort(find(where), orderBy)[0]; return row ? this.hydrate(name, row) : null; },
      findFirstOrThrow: async ({ where, orderBy }: Row = {}) => { const row = sort(find(where), orderBy)[0]; if (!row) throw new Error(`${name} not found`); return this.hydrate(name, row); },
      findMany: async ({ where, orderBy, take, skip }: Row = {}) => sort(find(where), orderBy).slice(skip ?? 0, take === undefined ? undefined : (skip ?? 0) + take).map((row) => this.hydrate(name, row)),
      count: async ({ where }: Row = {}) => find(where).length,
      aggregate: async ({ where }: Row = {}) => ({ _sum: { amountUsd: find(where).reduce((sum, row) => sum + Number(row.amountUsd ?? 0), 0) }, _count: { _all: find(where).length } }),
      create: async ({ data }: Row) => { log("create", { data }); return this.hydrate(name, insert(data)); },
      createMany: async ({ data }: Row) => { log("createMany", { data }); const items = Array.isArray(data) ? data : [data]; items.forEach(insert); return { count: items.length }; },
      update: async ({ where, data }: Row) => { log("update", { where, data }); const row = find(where)[0]; if (!row) throw Object.assign(new Error(`${name} not found`), { code: "P2025" }); apply(row, data); return this.hydrate(name, row); },
      updateMany: async ({ where, data }: Row) => { log("updateMany", { where, data }); const rows = find(where); rows.forEach((row) => apply(row, data)); return { count: rows.length }; },
      upsert: async ({ where, create, update }: Row) => { log("upsert", { where, create, update }); const row = find(where)[0]; if (row) { apply(row, update); return this.hydrate(name, row); } return this.hydrate(name, insert(create)); },
      delete: async ({ where }: Row) => { log("delete", { where }); throw new Error(`fixture forbids deleting ${name}`); },
      deleteMany: async ({ where }: Row) => { log("deleteMany", { where }); throw new Error(`fixture forbids deleting ${name}`); },
    };
  }
}

const T0 = new Date("2026-10-04T10:00:00.000Z");
const at = (ms: number) => new Date(T0.getTime() + ms);
const AI_FLAG_NAMES = ["AI_PROVIDER_ENABLED", "AI_SITE_CLASSIFICATION", "AI_ADAPTER_DRAFTING", "AI_ADAPTER_GENERATION", "AI_ADAPTER_AUTO_PROMOTION", "AI_ADAPTER_SANDBOX_TEST", "AI_EVIDENCE_ACQUISITION_ENABLED", "AI_READONLY_ENRICHMENT"];
const LIFE_PLAN = createSiteLaboratoryCandidatePlan({
  researchPreviewHash: HASH_A,
  materializerVersion: SELECTED_SITE_EVIDENCE_PACKAGE_MATERIALIZER_VERSION,
  candidatePipelineVersion: AI_ADAPTER_CANDIDATE_PROMPT_VERSION,
  siteIds: ["site-1"],
  maxAttemptsPerSite: 1,
  maxAiCalls: 1,
  maxAiUsd: .26,
});
const LIFE_BINDING = { schemaVersion: BINDING_SCHEMA, supersedesBatchId: PRIOR_ID, originalApprovalHash: "1".repeat(64), ordinal: 1, reasonSha256: sha256Hex(REASON), actorId: "operator-1" };

function lifecycleWorld(options: { reobservation?: boolean; siteStatus?: string; siteEnrichmentId?: string; freshObservedAt?: Date; browserObservation?: boolean; preEvents?: Row[] } = {}) {
  const reobservation = options.reobservation ?? true;
  const db = new FakeDb();
  db.seed("site", { id: "site-1", domain: "example.test", status: "candidate", automationAllowed: true });
  db.seed("site", { id: "site-2", domain: "other.test", status: "candidate", automationAllowed: true });
  db.seed("adapterFactoryCandidate", { id: "factory-candidate-1", siteId: "site-1", status: "AI_INVALID" });
  // History: the stopped prior, its site and events, its old observation and a REJECTED candidate.
  db.seed("adapterFactoryBatch", {
    id: PRIOR_ID, type: "HTTP_ENRICHMENT_ONLY", status: "stopped", projectRunId: null, approvedById: "operator-1", approvalHash: "1".repeat(64), idempotencyKey: `factory:http-batch:${"1".repeat(64)}`,
    allowedStages: ["http_enrichment", "ai_candidate"], filters: { source: SITE_LABORATORY_PREPARATION_SOURCE, selectionPreviewHash: HASH_A, candidatePlan: LIFE_PLAN, aiDrafting: true, playwright: false, productionExecution: false },
    stopConditions: { stopAfterCurrentRequest: true, noAi: false, maxCandidateAttemptsPerSite: 1, noBrowser: true }, startedAt: at(-86_400_000), stopRequestedAt: at(-86_000_000), finishedAt: at(-86_000_000),
  });
  db.seed("adapterFactoryBatchSite", { id: "prior-site-1", batchId: PRIOR_ID, siteId: "site-1", ordinal: 0, status: "stopped", enrichmentId: "enrichment-prior", result: { blocker: null } });
  db.seed("adapterFactoryBatchEvent", { id: "prior-event-1", batchId: PRIOR_ID, idempotencyKey: null, eventType: "batch_approved", payload: { approvalHash: "1".repeat(64) } });
  db.seed("adapterFactoryBatchEvent", { id: "prior-event-2", batchId: PRIOR_ID, idempotencyKey: null, eventType: "stop_requested", payload: { after: "current_request" } });
  db.seed("vNextAdapterCandidateDraft", { id: "cmus42wxu0000rejected", siteId: "site-1", status: "REJECTED", attemptOrdinal: 1, acceptedEvidenceManifestId: "cmus3y52v0000manifest", manifestHash: "prior-manifest-hash", promptVersion: AI_ADAPTER_CANDIDATE_PROMPT_VERSION });
  db.seed("anonymousSiteEnrichment", { id: "enrichment-prior", siteId: "site-1", observedAt: at(-86_300_000), contentHash: "prior-content-hash", blockedReason: null });
  db.seed("anonymousSiteEnrichment", { id: "enrichment-foreign", siteId: "site-2", observedAt: at(30_000), contentHash: "foreign-content-hash", blockedReason: null });
  // The successor (or, with reobservation false, an ordinary preparation batch with the same shape).
  db.seed("adapterFactoryBatch", {
    id: SUCCESSOR_ID, type: "HTTP_ENRICHMENT_ONLY", status: "approved", projectRunId: null, approvedById: "operator-1", approvalHash: "2".repeat(64), idempotencyKey: `factory:http-batch:${"2".repeat(64)}`,
    allowedStages: ["http_enrichment", "ai_candidate"],
    filters: { source: SITE_LABORATORY_PREPARATION_SOURCE, selectionPreviewHash: HASH_A, candidatePlan: LIFE_PLAN, aiDrafting: !reobservation, playwright: false, productionExecution: false, ...(reobservation ? { reobservation: LIFE_BINDING } : {}) },
    stopConditions: { stopAfterCurrentRequest: true, noAi: reobservation, maxCandidateAttemptsPerSite: reobservation ? 0 : 1, noBrowser: true }, startedAt: null, stopRequestedAt: null, finishedAt: null,
  });
  db.seed("adapterFactoryBatchSite", { id: "successor-site-1", batchId: SUCCESSOR_ID, siteId: "site-1", ordinal: 0, status: "approved", enrichmentId: null, result: null });
  db.seed("adapterFactoryBatchEvent", { id: "successor-event-1", batchId: SUCCESSOR_ID, idempotencyKey: null, eventType: "batch_approved", payload: { approvalHash: "2".repeat(64) } });
  for (const event of options.preEvents ?? []) db.seed("adapterFactoryBatchEvent", { batchId: SUCCESSOR_ID, ...event });

  // The factory's HTTP stage (startHttpBatch) is stubbed: it claims the batch at T0 and stores one fresh enrichment.
  const runHttpStage = () => {
    const batch = db.row("adapterFactoryBatch", SUCCESSOR_ID);
    const site = db.row("adapterFactoryBatchSite", "successor-site-1");
    batch.status = "running"; batch.startedAt = T0;
    db.seed("anonymousSiteEnrichment", { id: "enrichment-fresh", siteId: "site-1", observedAt: options.freshObservedAt ?? at(30_000), contentHash: "fresh-content-hash", blockedReason: null });
    db.seed("anonymousSiteEnrichment", { id: "enrichment-unrelated-newer", siteId: "site-1", observedAt: at(90_000), contentHash: "unrelated-content-hash", blockedReason: null });
    site.status = options.siteStatus ?? "enrichment_useful"; site.enrichmentId = options.siteEnrichmentId ?? "enrichment-fresh"; site.startedAt = T0; site.finishedAt = at(40_000);
    db.seed("adapterFactoryBatchEvent", { batchId: SUCCESSOR_ID, idempotencyKey: null, eventType: "batch_started", payload: { aiCalls: 0 } });
    db.seed("adapterFactoryBatchEvent", { batchId: SUCCESSOR_ID, idempotencyKey: null, eventType: "http_stage_completed", payload: { aiCalls: 0 } });
  };
  const factory = {
    processHttpBatchFromWorker: vi.fn(async (batchId: string) => { if (batchId === SUCCESSOR_ID && db.row("adapterFactoryBatch", SUCCESSOR_ID).status === "approved") runHttpStage(); return { id: batchId }; }),
    batchDetail: vi.fn(async (batchId: string) => ({ id: batchId })),
    recordCost: vi.fn(async (..._args: unknown[]) => ({})),
    prepareProjectBrowser: vi.fn(async (..._args: unknown[]) => ({ id: "browser-batch-1" })),
  };
  const packaged = (sourceKind: "http" | "browser", source: { id: string }) => ({
    package: {
      id: `package-${source.id}`, packageHash: `package-hash-${source.id}`, schemaVersion: "site-evidence-package-v1", terminalStatus: "EVIDENCE_READY", domain: "example.test",
      facts: [{ kind: "AUTONOMOUS_RESEARCH", value: { source: "test" } }, { kind: "CONTROL", value: { target: "placement" } }],
      counters: sourceKind === "browser" ? { httpRequests: 0, browserRequests: 1, browserContexts: 1 } : { httpRequests: 4, browserRequests: 0, browserContexts: 0 },
      provenance: { acquisition: { materializerVersion: SELECTED_SITE_EVIDENCE_PACKAGE_MATERIALIZER_VERSION, sourceKind } },
    },
    qualificationStatus: "UNQUALIFIED",
    nextAction: "AUTONOMOUS_QUALIFICATION_READY",
  });
  const packages = {
    findEligibleBrowserObservation: vi.fn(async (..._args: unknown[]) => options.browserObservation ? { id: "browser-observation-fresh", contentHash: "browser-content-hash" } : null),
    materializeHttp: vi.fn(async (input: { siteId: string; source: { id: string } }) => packaged("http", input.source)),
    materializeBrowser: vi.fn(async (input: { siteId: string; source: { id: string } }) => packaged("browser", input.source)),
  };
  const qualifications = { qualify: vi.fn(async (input: { decisionProvenance: { batchId: string } }) => ({ id: `qualification-${input.decisionProvenance.batchId}`, qualificationHash: `qualification-hash-${input.decisionProvenance.batchId}` })) };
  const manifests = { create: vi.fn(async (input: { entries: Array<{ qualificationId: string }> }) => ({ id: `manifest-${input.entries[0]!.qualificationId}`, manifestHash: `manifest-hash-${input.entries[0]!.qualificationId}` })) };
  const candidates = { create: vi.fn(async (..._args: unknown[]) => ({ id: "candidate-new", status: "INVALID", attemptOrdinal: 1, validation: { valid: false, errors: ["unknown_action_evidence:LOGIN:1"] }, model: "gpt-test", inputTokens: 10, outputTokens: 5, estimatedCostUsd: .01 })) };
  const flagsAllOn = { enabled: vi.fn(() => true) };
  const Lifecycle = SiteLaboratoryCandidateLifecycleService as unknown as new (...args: unknown[]) => SiteLaboratoryCandidateLifecycleService;
  const service = new Lifecycle(db.client, factory, packages, qualifications, manifests, candidates, flagsAllOn);
  const events = (eventType?: string) => db.rows("adapterFactoryBatchEvent").filter((event) => event.batchId === SUCCESSOR_ID && (!eventType || event.eventType === eventType));
  const history = () => structuredClone({
    batch: db.row("adapterFactoryBatch", PRIOR_ID),
    sites: db.rows("adapterFactoryBatchSite").filter((site) => site.batchId === PRIOR_ID),
    events: db.rows("adapterFactoryBatchEvent").filter((event) => event.batchId === PRIOR_ID),
    candidates: db.rows("vNextAdapterCandidateDraft"),
    enrichment: db.row("anonymousSiteEnrichment", "enrichment-prior"),
  });
  return { db, service, factory, packages, qualifications, manifests, candidates, events, history };
}

function expectNoModelPath(w: ReturnType<typeof lifecycleWorld>) {
  expect(w.candidates.create).not.toHaveBeenCalled();
  expect(w.factory.recordCost).not.toHaveBeenCalled();
  expect(w.db.writesTo("vNextAdapterCandidateDraft")).toEqual([]);
  expect(w.db.writesTo("adapterFactoryCandidate")).toEqual([]);
  expect(w.db.writesTo("adapterFactoryCostEvent")).toEqual([]);
}

function expectNotFresh(w: ReturnType<typeof lifecycleWorld>) {
  expect(w.packages.materializeHttp).not.toHaveBeenCalled();
  expect(w.packages.materializeBrowser).not.toHaveBeenCalled();
  expect(w.qualifications.qualify).not.toHaveBeenCalled();
  expect(w.manifests.create).not.toHaveBeenCalled();
  expect(w.events("reobservation_manifest_ready")).toEqual([]);
  expectNoModelPath(w);
  const recorded = JSON.stringify([...w.events().map((event) => event.payload), ...w.db.rows("adapterFactoryBatchSite").filter((site) => site.batchId === SUCCESSOR_ID).map((site) => site.result)]);
  expect(recorded).toContain("SITE_LABORATORY_OBSERVATION_NOT_FRESH");
}

describe("3 Lifecycle · a batch with filters.reobservation (in-memory relational store)", () => {
  beforeEach(() => { for (const name of AI_FLAG_NAMES) vi.stubEnv(name, "true"); });
  afterEach(() => { vi.unstubAllEnvs(); });

  it("never calls candidates.create, records no AI cost, never promotes and never writes the factory candidate, with every AI flag on", async () => {
    const w = lifecycleWorld();
    await w.service.processBatchFromWorker(SUCCESSOR_ID);
    expect(w.factory.processHttpBatchFromWorker).toHaveBeenCalledWith(SUCCESSOR_ID);
    expect(w.manifests.create).toHaveBeenCalledTimes(1);
    expectNoModelPath(w);
  });

  it("packages the HTTP source, qualifies under the successor's batchId and emits exactly one reobservation_manifest_ready event", async () => {
    const w = lifecycleWorld();
    await w.service.processBatchFromWorker(SUCCESSOR_ID);
    expect(w.packages.materializeHttp).toHaveBeenCalledWith({ siteId: "site-1", source: { id: "enrichment-fresh", expectedContentHash: "fresh-content-hash" } });
    expect(w.qualifications.qualify).toHaveBeenCalledWith(expect.objectContaining({ packageId: "package-enrichment-fresh", verdict: "ACCEPTED", decisionProvenance: expect.objectContaining({ kind: "SITE_LABORATORY_AUTO", batchId: SUCCESSOR_ID }) }));
    const ready = w.events("reobservation_manifest_ready");
    expect(ready).toHaveLength(1);
    expect(ready[0]!.idempotencyKey).toBe(`factory:reobservation-manifest:${SUCCESSOR_ID}:site-1`);
    expect(ready[0]!.payload).toEqual({
      siteId: "site-1", domain: "example.test",
      manifestId: `manifest-qualification-${SUCCESSOR_ID}`, manifestHash: `manifest-hash-qualification-${SUCCESSOR_ID}`,
      observationId: "enrichment-fresh", packageId: "package-enrichment-fresh", qualificationId: `qualification-${SUCCESSOR_ID}`,
    });
  });

  it("settles the batch completed with the existing completion event", async () => {
    const w = lifecycleWorld();
    await w.service.processBatchFromWorker(SUCCESSOR_ID);
    const batch = w.db.row("adapterFactoryBatch", SUCCESSOR_ID);
    expect(batch.status).toBe("completed");
    expect(batch.finishedAt).toBeInstanceOf(Date);
    const completion = w.events("candidate_preparation_completed");
    expect(completion).toHaveLength(1);
    expect(completion[0]).toMatchObject({ idempotencyKey: `factory:candidate-preparation-completed:${SUCCESSOR_ID}`, payload: { outcome: "completed" } });
  });

  it("never consults or uses a prior browser observation, even a fresh eligible one", async () => {
    const w = lifecycleWorld({ browserObservation: true });
    await w.service.processBatchFromWorker(SUCCESSOR_ID);
    expect(w.packages.findEligibleBrowserObservation).not.toHaveBeenCalled();
    expect(w.packages.materializeBrowser).not.toHaveBeenCalled();
    expect(w.factory.prepareProjectBrowser).not.toHaveBeenCalled();
    expect(w.packages.materializeHttp).toHaveBeenCalledWith({ siteId: "site-1", source: { id: "enrichment-fresh", expectedContentHash: "fresh-content-hash" } });
    expectNoModelPath(w);
  });

  it("HOLDS@874abba: the source is the batch site's own enrichmentId, never the site's newest enrichment", async () => {
    const w = lifecycleWorld();
    await w.service.processBatchFromWorker(SUCCESSOR_ID);
    expect(w.packages.materializeHttp.mock.calls.map(([input]) => input.source.id)).toEqual(["enrichment-fresh"]);
  });

  it("refuses an old enrichment (the prior's, observed before batch.startedAt) as terminal SITE_LABORATORY_OBSERVATION_NOT_FRESH", async () => {
    const w = lifecycleWorld({ siteEnrichmentId: "enrichment-prior" });
    await expect(w.service.processBatchFromWorker(SUCCESSOR_ID)).resolves.toBeDefined();
    expectNotFresh(w);
  });

  it("refuses another site's enrichment, even a fresh one, as terminal SITE_LABORATORY_OBSERVATION_NOT_FRESH", async () => {
    const w = lifecycleWorld({ siteEnrichmentId: "enrichment-foreign" });
    await expect(w.service.processBatchFromWorker(SUCCESSOR_ID)).resolves.toBeDefined();
    expectNotFresh(w);
  });

  it("freshness is observedAt >= batch.startedAt: 1 ms before is refused, exactly at startedAt is accepted", async () => {
    const early = lifecycleWorld({ freshObservedAt: at(-1) });
    await expect(early.service.processBatchFromWorker(SUCCESSOR_ID)).resolves.toBeDefined();
    expectNotFresh(early);
    const boundary = lifecycleWorld({ freshObservedAt: at(0) });
    await boundary.service.processBatchFromWorker(SUCCESSOR_ID);
    expect(boundary.events("reobservation_manifest_ready")).toHaveLength(1);
    expectNoModelPath(boundary);
  });

  it("requires site.status enrichment_useful: an insufficient site gets no package, manifest, browser research or model call", async () => {
    const w = lifecycleWorld({ siteStatus: "enrichment_insufficient" });
    await expect(w.service.processBatchFromWorker(SUCCESSOR_ID)).resolves.toBeDefined();
    expect(w.packages.materializeHttp).not.toHaveBeenCalled();
    expect(w.manifests.create).not.toHaveBeenCalled();
    expect(w.factory.prepareProjectBrowser).not.toHaveBeenCalled();
    expect(w.events("reobservation_manifest_ready")).toEqual([]);
    expectNoModelPath(w);
  });

  it("is idempotent: a second delivery emits no second manifest event, manifest or completion event", async () => {
    const w = lifecycleWorld();
    await w.service.processBatchFromWorker(SUCCESSOR_ID);
    await w.service.processBatchFromWorker(SUCCESSOR_ID);
    expect(w.manifests.create).toHaveBeenCalledTimes(1);
    expect(w.events("reobservation_manifest_ready")).toHaveLength(1);
    expect(w.events("candidate_preparation_completed")).toHaveLength(1);
    expect(w.db.row("adapterFactoryBatch", SUCCESSOR_ID).status).toBe("completed");
    expectNoModelPath(w);
  });

  it("counts an already-emitted manifest event as a completed site: a redelivery after a crash does not redo it and settles completed", async () => {
    const preEvents = [
      { idempotencyKey: null, eventType: "batch_started", payload: {} },
      { idempotencyKey: null, eventType: "http_stage_completed", payload: {} },
      { idempotencyKey: `factory:reobservation-manifest:${SUCCESSOR_ID}:site-1`, eventType: "reobservation_manifest_ready", payload: { siteId: "site-1", domain: "example.test", manifestId: "manifest-earlier", manifestHash: "manifest-hash-earlier", observationId: "enrichment-fresh", packageId: "package-earlier", qualificationId: "qualification-earlier" } },
    ];
    const w = lifecycleWorld({ preEvents });
    const batch = w.db.row("adapterFactoryBatch", SUCCESSOR_ID);
    Object.assign(batch, { status: "running", startedAt: T0 });
    w.db.seed("anonymousSiteEnrichment", { id: "enrichment-fresh", siteId: "site-1", observedAt: at(30_000), contentHash: "fresh-content-hash", blockedReason: null });
    Object.assign(w.db.row("adapterFactoryBatchSite", "successor-site-1"), { status: "enrichment_useful", enrichmentId: "enrichment-fresh" });
    await w.service.processBatchFromWorker(SUCCESSOR_ID);
    expect(w.factory.processHttpBatchFromWorker).not.toHaveBeenCalled();
    expect(w.packages.materializeHttp).not.toHaveBeenCalled();
    expect(w.manifests.create).not.toHaveBeenCalled();
    expect(w.events("reobservation_manifest_ready")).toHaveLength(1);
    expect(batch.status).toBe("completed");
    expect(w.events("candidate_preparation_completed")).toHaveLength(1);
    expectNoModelPath(w);
  });

  it("HOLDS@874abba: leaves the prior batch, its sites, events, old enrichment and the REJECTED candidate byte-identical", async () => {
    const w = lifecycleWorld();
    const before = w.history();
    await w.service.processBatchFromWorker(SUCCESSOR_ID);
    expect(w.history()).toEqual(before);
    expect(w.db.row("vNextAdapterCandidateDraft", "cmus42wxu0000rejected").status).toBe("REJECTED");
  });

  it("HOLDS@874abba: an ordinary preparation batch (no filters.reobservation) still calls the model and records its AI cost", async () => {
    const w = lifecycleWorld({ reobservation: false });
    await w.service.processBatchFromWorker(SUCCESSOR_ID);
    expect(w.candidates.create).toHaveBeenCalledTimes(1);
    expect(w.candidates.create).toHaveBeenCalledWith({ manifestId: `manifest-qualification-${SUCCESSOR_ID}`, expectedManifestHash: `manifest-hash-qualification-${SUCCESSOR_ID}`, attemptOrdinal: 1, maxPhysicalProviderAttempts: 1 });
    expect(w.factory.recordCost).toHaveBeenCalledWith(expect.objectContaining({ batchId: SUCCESSOR_ID, siteId: "site-1", stage: "ai_draft", kind: "actual", idempotencyKey: "factory:vnext-candidate:candidate-new" }));
    expect(w.events("reobservation_manifest_ready")).toEqual([]);
    expect(w.events("candidate_preparation_site_completed")).toHaveLength(1);
  });

  it("HOLDS@874abba: an ordinary preparation batch still prefers a fresh eligible browser observation", async () => {
    const w = lifecycleWorld({ reobservation: false, browserObservation: true });
    await w.service.processBatchFromWorker(SUCCESSOR_ID);
    expect(w.packages.findEligibleBrowserObservation).toHaveBeenCalledWith("site-1");
    expect(w.packages.materializeBrowser).toHaveBeenCalledWith({ siteId: "site-1", source: { id: "browser-observation-fresh", expectedContentHash: "browser-content-hash" } });
    expect(w.packages.materializeHttp).not.toHaveBeenCalled();
  });
});

/* ------------------------------------------------------------------------------------------------------------------ */
/* 4. REAL PostgreSQL: identity, refusals, busy site, retries, conflicts, concurrency and history                      */
/* ------------------------------------------------------------------------------------------------------------------ */

const databaseUrl = process.env.REOBSERVATION_TEST_DATABASE_URL;
const describePostgres = databaseUrl ? describe : describe.skip;

function canonical(value: unknown): unknown {
  if (value instanceof Date) return value.toISOString();
  if (Prisma.Decimal.isDecimal(value)) return (value as Prisma.Decimal).toString();
  if (typeof value === "bigint") return value.toString();
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical((value as Row)[key])]));
  return value;
}
const rowHash = (row: unknown) => sha256Hex(JSON.stringify(canonical(row)));

/** §7 quiet window (REOBSERVATION_PRIOR_QUIET_MS): the prior is admitted only when its newest own write is this old. */
const QUIET_MS = 15 * 60_000;
/** Makes a stopped prior realistic for admission under §7: every write the rule counts (stopRequestedAt, finishedAt, each
 * site's startedAt/finishedAt, every batch event, every cost event), and the batch startedAt, moves to `ageMs` ago, keeping
 * null columns null and the start before the stop. */
async function settleQuietly(client: PrismaClient, batchId: string, ageMs = QUIET_MS + 5 * 60_000) {
  return settleAt(client, batchId, new Date(Date.now() - ageMs));
}
/** Moves every write the §7 rule counts to the instant `at` (the batch and site starts two minutes earlier). */
async function settleAt(client: PrismaClient, batchId: string, at: Date) {
  const earlier = new Date(at.getTime() - 120_000);
  const batch = await client.adapterFactoryBatch.findUniqueOrThrow({ where: { id: batchId } });
  await client.adapterFactoryBatch.update({ where: { id: batchId }, data: { startedAt: batch.startedAt ? earlier : null, stopRequestedAt: batch.stopRequestedAt ? at : null, finishedAt: batch.finishedAt ? at : null } });
  await client.adapterFactoryBatchSite.updateMany({ where: { batchId, startedAt: { not: null } }, data: { startedAt: earlier } });
  await client.adapterFactoryBatchSite.updateMany({ where: { batchId, finishedAt: { not: null } }, data: { finishedAt: at } });
  await client.adapterFactoryBatchEvent.updateMany({ where: { batchId }, data: { createdAt: at } });
  await client.adapterFactoryCostEvent.updateMany({ where: { batchId }, data: { occurredAt: at } });
}

describePostgres("4 REAL PostgreSQL · createHttpBatch reobservation", () => {
  const prisma = new PrismaClient({ datasourceUrl: databaseUrl });
  const racer = new PrismaClient({ datasourceUrl: databaseUrl });
  const flags = { enabled: (name: string) => name === "AI_READONLY_ENRICHMENT" };
  const factoryOn = (client: PrismaClient) => new PlatformAdapterFactoryService(client as never, new ConfigService({ ADAPTER_FACTORY_HTTP_REQUEST_COST_USD: ".001" }), undefined, undefined, flags as never);
  const racerFactory = factoryOn(racer);

  beforeAll(async () => {
    const url = new URL(databaseUrl!);
    if (!["127.0.0.1", "localhost", "::1", "[::1]"].includes(url.hostname)) throw new Error(`refusing to run against non-loopback host ${url.hostname}`);
    await Promise.all([prisma.$connect(), racer.$connect()]);
    const [{ current_database: name }] = await prisma.$queryRawUnsafe<Array<{ current_database: string }>>("select current_database()");
    if (!/reobservation|falsifier|test/iu.test(name)) throw new Error(`refusing to run against database ${name}; expected a disposable test database`);
  });
  afterAll(async () => { await Promise.all([prisma.$disconnect(), racer.$disconnect()]); });

  type World = Awaited<ReturnType<typeof world>>;
  async function world(label: string) {
    const s = randomUUID().replace(/-/gu, "").slice(0, 12);
    const [user, other] = await Promise.all([1, 2].map((n) => prisma.user.create({ data: { email: `reobs-${label}-${n}-${s}@example.test`, passwordHash: `fixture:${s}`, role: "operator" } })));
    const domain = `${label}-${s}.reobservation.example.test`;
    const site = await prisma.site.create({ data: { domain, url: `https://${domain}/`, status: "candidate", automationAllowed: true } });
    const factory = factoryOn(prisma);
    const operator = { id: user!.id, email: user!.email };
    const otherOperator = { id: other!.id, email: other!.email };
    const request = async (maxAiAttemptsPerSite: 1 | 2 = 1) => {
      const preview = await factory.previewCandidatePreparation({ siteIds: [site.id], concurrency: 1, maxAiAttemptsPerSite });
      expect(preview.admitted).toBe(true);
      return { siteIds: [site.id], concurrency: 1, maxBatchUsd: preview.limits.maxBatchUsd, selectionPreviewHash: preview.researchPreviewHash, candidatePlan: preview.candidatePlan! };
    };
    const reobserve = async (supersedesBatchId: string, reason = REASON, actor = operator, service = factory) =>
      service.createHttpBatch({ ...(await request()), reobservation: { supersedesBatchId, reason } } as never, actor);
    return { s, user: user!, other: other!, site, domain, factory, operator, otherOperator, request, reobserve };
  }

  /** The real create path, then a realistic run-and-stop: the batch and its site were running when stopHttpBatch landed. */
  async function stoppedPrior(w: World, siteStatus = "stopped") {
    const created = await w.factory.createHttpBatch(await w.request(), w.operator);
    const startedAt = new Date(Date.now() - 120_000);
    await prisma.adapterFactoryBatch.update({ where: { id: created.id }, data: { status: "running", startedAt } });
    await prisma.adapterFactoryBatchSite.updateMany({ where: { batchId: created.id }, data: { status: "running", startedAt } });
    await w.factory.stopHttpBatch(created.id, w.operator);
    if (siteStatus !== "stopped") await prisma.adapterFactoryBatchSite.updateMany({ where: { batchId: created.id }, data: { status: siteStatus as never } });
    await settleQuietly(prisma, created.id);
    return prisma.adapterFactoryBatch.findUniqueOrThrow({ where: { id: created.id } });
  }

  async function rejectedDraft(w: World) {
    return prisma.vNextAdapterCandidateDraft.create({ data: {
      siteId: w.site.id, acceptedEvidenceManifestId: `manifest${w.s}`, manifestHash: "f".repeat(64), snapshotHash: "e".repeat(64), attemptOrdinal: 1,
      idempotencyKey: `reobs-draft-${w.s}`, candidateRef: `candidate:reobs-${w.s}`, promptVersion: "accepted-evidence-vnext-candidate-v5", model: "gpt-fixture",
      contract: { fixture: true }, validation: { valid: false, errors: ["fixture"] }, missingInformation: [], status: "REJECTED",
    } });
  }

  async function otherBatch(w: World, status: string) {
    const key = randomUUID().replace(/-/gu, "");
    return prisma.adapterFactoryBatch.create({ data: {
      status: status as never, type: "HTTP_ENRICHMENT_ONLY", requestedLimit: 1, allowedStages: ["http_enrichment"], filters: { source: "fixture_unrelated_v1" },
      maxBatchUsd: .008, maxSiteUsd: .008, concurrency: 1, maxHttpRequests: 8, stopConditions: { noAi: true }, preview: {}, approvedSiteIds: [w.site.id], approvedById: w.user.id,
      approvedAt: new Date(), approvalHash: `fixture-${key}`, idempotencyKey: `fixture:other-batch:${key}`, sites: { create: [{ siteId: w.site.id, ordinal: 0, riskReview: {} }] },
    } });
  }

  async function conveyorAttempt(w: World, status: string) {
    const key = randomUUID().replace(/-/gu, "").slice(0, 16);
    const project = await prisma.project.create({ data: { number: `reobs-${key}`, targetUrl: "https://target.example.test/", requiredLinks: 1 } });
    const link = await prisma.targetLink.create({ data: { projectId: project.id, url: "https://target.example.test/page" } });
    const intake = await prisma.siteIntakeBatch.create({ data: { targetUrl: "https://target.example.test/" } });
    const conveyor = await prisma.placementConveyor.create({ data: { idempotencyKey: `reobs-conveyor-${key}`, intakeBatchId: intake.id, targetLinkId: link.id, inputDomains: [w.domain], policy: { fixture: true }, status: status === "TERMINAL" ? "COMPLETED" : "RUNNING" } });
    return prisma.placementConveyorAttempt.create({ data: { conveyorId: conveyor.id, siteId: w.site.id, domain: w.domain, inputIndex: 0, route: "UNKNOWN", status, stage: status === "TERMINAL" ? "TERMINAL" : "ADMISSION", outcome: status === "TERMINAL" ? "HUMAN_REQUIRED" : null } });
  }

  async function projectRunId() {
    const key = randomUUID().replace(/-/gu, "").slice(0, 16);
    const project = await prisma.project.create({ data: { number: `reobs-owned-${key}`, targetUrl: "https://target.example.test/", requiredLinks: 1 } });
    return (await prisma.projectRun.create({ data: { projectId: project.id, sequence: 1 } })).id;
  }

  async function batchesOfSite(siteId: string) {
    return prisma.adapterFactoryBatch.findMany({ where: { sites: { some: { siteId } } }, orderBy: { createdAt: "asc" } });
  }

  async function snapshotBatch(batchId: string, siteId: string) {
    const [batch, sites, events, costs, drafts] = await Promise.all([
      prisma.adapterFactoryBatch.findUniqueOrThrow({ where: { id: batchId } }),
      prisma.adapterFactoryBatchSite.findMany({ where: { batchId }, orderBy: { id: "asc" } }),
      prisma.adapterFactoryBatchEvent.findMany({ where: { batchId }, orderBy: { id: "asc" } }),
      prisma.adapterFactoryCostEvent.findMany({ where: { batchId }, orderBy: { id: "asc" } }),
      prisma.vNextAdapterCandidateDraft.findMany({ where: { siteId }, orderBy: { id: "asc" } }),
    ]);
    return { batch: rowHash(batch), sites: sites.map(rowHash), events: events.map(rowHash), costs: costs.map(rowHash), drafts: drafts.map(rowHash) };
  }

  async function snapshotSite(siteId: string) {
    const batches = await prisma.adapterFactoryBatch.findMany({ where: { sites: { some: { siteId } } }, orderBy: { id: "asc" } });
    const ids = batches.map((batch) => batch.id);
    const [sites, events] = await Promise.all([
      prisma.adapterFactoryBatchSite.findMany({ where: { batchId: { in: ids } }, orderBy: { id: "asc" } }),
      prisma.adapterFactoryBatchEvent.findMany({ where: { batchId: { in: ids } }, orderBy: { id: "asc" } }),
    ]);
    return { batches: batches.map(rowHash), sites: sites.map(rowHash), events: events.map(rowHash) };
  }

  async function successorOf(w: World, prior: { id: string }) {
    const result = await w.reobserve(prior.id);
    expect(result.id).not.toBe(prior.id);
    return prisma.adapterFactoryBatch.findUniqueOrThrow({ where: { id: result.id }, include: { sites: true, events: true } });
  }

  it("creates exactly one successor: server-computed identity, binding in filters/preview/event, zero-AI stop conditions, unchanged stages", async () => {
    const w = await world("create");
    await rejectedDraft(w);
    const prior = await stoppedPrior(w);
    const input = await w.request();
    expect(prior.approvalHash).toBe(ordinaryApprovalHash(input, [w.domain]));
    const before = await snapshotBatch(prior.id, w.site.id);

    const successor = await successorOf(w, prior);
    const expected = { supersedesBatchId: prior.id, originalApprovalHash: prior.approvalHash!, actorId: w.user.id, reason: REASON };
    expect(successor.approvalHash).toMatch(HEX64);
    expect(successor.approvalHash).not.toBe(prior.approvalHash);
    expect(successor.idempotencyKey).toBe(`factory:http-batch:${successor.approvalHash}`);
    const filters = successor.filters as Row; const preview = successor.preview as Row;
    expectBinding(filters.reobservation, expected);
    expectBinding(preview.reobservation, expected);
    expect(filters).toEqual({ ...(prior.filters as Row), aiDrafting: false, reobservation: filters.reobservation });
    expect(preview).toEqual({ ...(prior.preview as Row), reobservation: preview.reobservation });
    expect(successor.stopConditions).toEqual({ ...(prior.stopConditions as Row), noAi: true, maxCandidateAttemptsPerSite: 0 });
    expect(successor.allowedStages).toEqual(["http_enrichment", "ai_candidate"]);
    expect(siteLaboratoryCandidatePlan(successor.filters, successor.allowedStages)).toEqual(siteLaboratoryCandidatePlan(prior.filters, prior.allowedStages));
    expect(siteLaboratoryCandidatePlan(successor.filters, successor.allowedStages)).not.toBeNull();
    expect({
      type: successor.type, status: successor.status, projectRunId: successor.projectRunId, approvedById: successor.approvedById, approvedSiteIds: successor.approvedSiteIds,
      requestedLimit: successor.requestedLimit, maxBatchUsd: successor.maxBatchUsd.toString(), maxSiteUsd: successor.maxSiteUsd.toString(), concurrency: successor.concurrency,
      maxHttpRequests: successor.maxHttpRequests, pageTimeoutMs: successor.pageTimeoutMs, maxTransientRetries: successor.maxTransientRetries,
      startedAt: successor.startedAt, finishedAt: successor.finishedAt, stopRequestedAt: successor.stopRequestedAt,
    }).toEqual({
      type: "HTTP_ENRICHMENT_ONLY", status: "approved", projectRunId: null, approvedById: w.user.id, approvedSiteIds: [w.site.id],
      requestedLimit: prior.requestedLimit, maxBatchUsd: prior.maxBatchUsd.toString(), maxSiteUsd: prior.maxSiteUsd.toString(), concurrency: prior.concurrency,
      maxHttpRequests: prior.maxHttpRequests, pageTimeoutMs: prior.pageTimeoutMs, maxTransientRetries: prior.maxTransientRetries,
      startedAt: null, finishedAt: null, stopRequestedAt: null,
    });
    expect(successor.sites.map((site) => ({ siteId: site.siteId, ordinal: site.ordinal, status: site.status, enrichmentId: site.enrichmentId }))).toEqual([{ siteId: w.site.id, ordinal: 0, status: "approved", enrichmentId: null }]);
    expect(successor.events.map((event) => ({ eventType: event.eventType, actorId: event.actorId }))).toEqual([{ eventType: "batch_approved", actorId: w.user.id }]);
    expectEventBinding(successor.events[0]!.payload, expected);
    expect((await batchesOfSite(w.site.id)).map((batch) => batch.id)).toEqual([prior.id, successor.id]);
    expect(await snapshotBatch(prior.id, w.site.id)).toEqual(before);
  }, 30_000);

  it("never stores the raw reason anywhere, only its digest", async () => {
    const w = await world("rawreason");
    const prior = await stoppedPrior(w);
    const successor = await successorOf(w, prior);
    const stored = JSON.stringify(canonical(await prisma.adapterFactoryBatch.findMany({ where: { sites: { some: { siteId: w.site.id } } }, include: { sites: true, events: true } })));
    expect(stored).not.toContain("QX7");
    expect(stored).not.toContain(REASON);
    expect(successor.id).not.toBe(prior.id);
  }, 30_000);

  it("identical retry FIRST: returns the same successor with no new batch or event, although the successor itself now makes the site busy", async () => {
    const w = await world("retry");
    const prior = await stoppedPrior(w);
    const successor = await successorOf(w, prior);
    const before = await snapshotSite(w.site.id);
    await expect(w.reobserve(prior.id)).resolves.toMatchObject({ id: successor.id });
    await expect(w.reobserve(prior.id, `   ${REASON}   `)).resolves.toMatchObject({ id: successor.id });
    expect(await snapshotSite(w.site.id)).toEqual(before);
  }, 30_000);

  it("identical retry does no eligibility check: another approved batch on the site does not stop it returning the successor", async () => {
    const w = await world("retrybusy");
    const prior = await stoppedPrior(w);
    const successor = await successorOf(w, prior);
    await otherBatch(w, "approved");
    const before = await snapshotSite(w.site.id);
    await expect(w.reobserve(prior.id)).resolves.toMatchObject({ id: successor.id });
    expect(await snapshotSite(w.site.id)).toEqual(before);
  }, 30_000);

  it("identical retry after the successor stopped, and after it completed, returns it; never a second successor", async () => {
    const w = await world("retryterminal");
    const prior = await stoppedPrior(w);
    const successor = await successorOf(w, prior);
    await w.factory.stopHttpBatch(successor.id, w.operator);
    const stopped = await snapshotSite(w.site.id);
    await expect(w.reobserve(prior.id)).resolves.toMatchObject({ id: successor.id, status: "stopped" });
    expect(await snapshotSite(w.site.id)).toEqual(stopped);
    await prisma.adapterFactoryBatch.update({ where: { id: successor.id }, data: { status: "completed", stopRequestedAt: null } });
    const completed = await snapshotSite(w.site.id);
    await expect(w.reobserve(prior.id)).resolves.toMatchObject({ id: successor.id, status: "completed" });
    expect(await snapshotSite(w.site.id)).toEqual(completed);
    expect((await batchesOfSite(w.site.id)).map((batch) => batch.id)).toEqual([prior.id, successor.id]);
  }, 30_000);

  it("conflicting reuse: a different reason is 409 factory_reobservation_conflict, before and after the successor stopped", async () => {
    const w = await world("conflictreason");
    const prior = await stoppedPrior(w);
    await successorOf(w, prior);
    const before = await snapshotSite(w.site.id);
    expect(await outcome(w.reobserve(prior.id, "A different operator reason"))).toEqual({ status: 409, code: "factory_reobservation_conflict" });
    expect(await snapshotSite(w.site.id)).toEqual(before);
    const successorId = (await batchesOfSite(w.site.id))[1]!.id;
    await w.factory.stopHttpBatch(successorId, w.operator);
    const stopped = await snapshotSite(w.site.id);
    expect(await outcome(w.reobserve(prior.id, "A different operator reason"))).toEqual({ status: 409, code: "factory_reobservation_conflict" });
    expect(await snapshotSite(w.site.id)).toEqual(stopped);
  }, 30_000);

  it("conflicting reuse: the same reason from a different actor is 409 factory_reobservation_conflict", async () => {
    const w = await world("conflictactor");
    const prior = await stoppedPrior(w);
    await successorOf(w, prior);
    const before = await snapshotSite(w.site.id);
    expect(await outcome(w.reobserve(prior.id, REASON, w.otherOperator))).toEqual({ status: 409, code: "factory_reobservation_conflict" });
    expect(await snapshotSite(w.site.id)).toEqual(before);
  }, 30_000);

  const priorStatesThatAreAccepted = ["stopped", "enrichment_useful", "enrichment_insufficient", "transient_failure", "rejected"];
  it.each(priorStatesThatAreAccepted)("accepts a stopped prior whose site settled as %s", async (siteStatus) => {
    const w = await world("accept");
    const prior = await stoppedPrior(w, siteStatus);
    const successor = await successorOf(w, prior);
    expect(successor.status).toBe("approved");
  }, 30_000);

  type PriorMutation = (w: World, prior: Awaited<ReturnType<typeof stoppedPrior>>) => Promise<string | void>;
  const priorRefusals: Array<[string, PriorMutation]> = [
    ["a stopped prior whose site never ran (still approved: stopped before start)", async (_w, prior) => { await prisma.adapterFactoryBatchSite.updateMany({ where: { batchId: prior.id }, data: { status: "approved", startedAt: null, finishedAt: null } }); }],
    ["a stopped prior whose site is still running", async (_w, prior) => { await prisma.adapterFactoryBatchSite.updateMany({ where: { batchId: prior.id }, data: { status: "running", finishedAt: null } }); }],
    ["a running prior", async (_w, prior) => { await prisma.adapterFactoryBatch.update({ where: { id: prior.id }, data: { status: "running", stopRequestedAt: null, finishedAt: null } }); }],
    ["an approved prior", async (_w, prior) => { await prisma.adapterFactoryBatch.update({ where: { id: prior.id }, data: { status: "approved", startedAt: null, stopRequestedAt: null, finishedAt: null } }); }],
    ["a completed prior", async (_w, prior) => { await prisma.adapterFactoryBatch.update({ where: { id: prior.id }, data: { status: "completed", stopRequestedAt: null } }); }],
    ["a stopped prior without stopRequestedAt", async (_w, prior) => { await prisma.adapterFactoryBatch.update({ where: { id: prior.id }, data: { stopRequestedAt: null } }); }],
    ["a stopped prior without finishedAt", async (_w, prior) => { await prisma.adapterFactoryBatch.update({ where: { id: prior.id }, data: { finishedAt: null } }); }],
    ["a project-owned prior", async (_w, prior) => { await prisma.adapterFactoryBatch.update({ where: { id: prior.id }, data: { projectRunId: await projectRunId() } }); }],
    ["a prior of another batch type", async (_w, prior) => { await prisma.adapterFactoryBatch.update({ where: { id: prior.id }, data: { type: "BROWSER_OBSERVATION_ONLY" } }); }],
    ["a prior whose stored candidatePlan differs from the request's", async (_w, prior) => { const filters = prior.filters as Row; await prisma.adapterFactoryBatch.update({ where: { id: prior.id }, data: { filters: { ...filters, candidatePlan: { ...filters.candidatePlan, maxAiUsd: .25 } } } }); }],
    ["a prior that carries filters.reobservation (a successor can never be a prior)", async (w, prior) => { await prisma.adapterFactoryBatch.update({ where: { id: prior.id }, data: { filters: { ...(prior.filters as Row), reobservation: { schemaVersion: BINDING_SCHEMA, supersedesBatchId: "a1".repeat(12), originalApprovalHash: "0".repeat(64), ordinal: 1, reasonSha256: sha256Hex(REASON), actorId: w.user.id } } } }); }],
    ["a wrong supersedesBatchId", async () => "nonexistentpriorbatch0000"],
    ["another site's stopped batch", async () => { const elsewhere = await world("elsewhere"); return (await stoppedPrior(elsewhere)).id; }],
  ];

  it.each(priorRefusals)("refuses %s: 409 factory_reobservation_prior_invalid, nothing written", async (_title, mutate) => {
    const w = await world("refuse");
    const prior = await stoppedPrior(w);
    const supersedesBatchId = (await mutate(w, prior)) ?? prior.id;
    const before = await snapshotSite(w.site.id);
    expect(await outcome(w.reobserve(supersedesBatchId))).toEqual({ status: 409, code: "factory_reobservation_prior_invalid" });
    expect(await snapshotSite(w.site.id)).toEqual(before);
  }, 30_000);

  it("refuses when no prior with the original approvalHash exists: 409 factory_reobservation_prior_invalid, no batch at all", async () => {
    const w = await world("missing");
    expect(await outcome(w.reobserve("nonexistentpriorbatch0000"))).toEqual({ status: 409, code: "factory_reobservation_prior_invalid" });
    expect(await batchesOfSite(w.site.id)).toEqual([]);
  }, 30_000);

  it("refuses a successor offered as the prior (ordinal is fixed at 1): 409 factory_reobservation_prior_invalid", async () => {
    const w = await world("chain");
    const prior = await stoppedPrior(w);
    const successor = await successorOf(w, prior);
    await prisma.adapterFactoryBatch.update({ where: { id: successor.id }, data: { status: "running", startedAt: new Date() } });
    await prisma.adapterFactoryBatchSite.updateMany({ where: { batchId: successor.id }, data: { status: "running" } });
    await w.factory.stopHttpBatch(successor.id, w.operator);
    const before = await snapshotSite(w.site.id);
    expect(await outcome(w.reobserve(successor.id))).toEqual({ status: 409, code: "factory_reobservation_prior_invalid" });
    expect(await snapshotSite(w.site.id)).toEqual(before);
    expect((await batchesOfSite(w.site.id)).map((batch) => batch.id)).toEqual([prior.id, successor.id]);
  }, 30_000);

  const busyCases: Array<[string, (w: World) => Promise<unknown>]> = [
    ["another approved batch", (w) => otherBatch(w, "approved")],
    ["another running batch", (w) => otherBatch(w, "running")],
    ["another planned batch", (w) => otherBatch(w, "planned")],
    ["a PENDING conveyor attempt", (w) => conveyorAttempt(w, "PENDING")],
    ["a RUNNING conveyor attempt", (w) => conveyorAttempt(w, "RUNNING")],
  ];

  it.each(busyCases)("refuses a site busy with %s: 409 factory_reobservation_site_busy, nothing written", async (_title, occupy) => {
    const w = await world("busy");
    const prior = await stoppedPrior(w);
    await occupy(w);
    const before = await snapshotSite(w.site.id);
    expect(await outcome(w.reobserve(prior.id))).toEqual({ status: 409, code: "factory_reobservation_site_busy" });
    expect(await snapshotSite(w.site.id)).toEqual(before);
  }, 30_000);

  it("does not treat completed, stopped or preview batches or a TERMINAL conveyor attempt as busy", async () => {
    const w = await world("idle");
    const prior = await stoppedPrior(w);
    await otherBatch(w, "completed");
    await otherBatch(w, "stopped");
    await otherBatch(w, "preview");
    await conveyorAttempt(w, "TERMINAL");
    const successor = await successorOf(w, prior);
    expect(successor.status).toBe("approved");
  }, 30_000);

  it("checks the prior before the busy site: a completed prior on a busy site is prior_invalid", async () => {
    const w = await world("order");
    const prior = await stoppedPrior(w);
    await prisma.adapterFactoryBatch.update({ where: { id: prior.id }, data: { status: "completed", stopRequestedAt: null } });
    await otherBatch(w, "approved");
    expect(await outcome(w.reobserve(prior.id))).toEqual({ status: 409, code: "factory_reobservation_prior_invalid" });
  }, 30_000);

  it("two identical concurrent requests create exactly one successor and one batch_approved event (4 rounds, two clients)", async () => {
    for (let round = 0; round < 4; round += 1) {
      const w = await world(`race${round}`);
      const prior = await stoppedPrior(w);
      const before = await snapshotBatch(prior.id, w.site.id);
      const body = { ...(await w.request()), reobservation: reobservationOf(prior.id) };
      const results = await Promise.allSettled([w.factory.createHttpBatch(body as never, w.operator), racerFactory.createHttpBatch(body as never, w.operator)]);
      expect(results.map((result) => result.status === "fulfilled" ? "fulfilled" : `${httpStatus(result.reason)} ${(result.reason as Error).message}`)).toEqual(["fulfilled", "fulfilled"]);
      const ids = results.map((result) => (result as PromiseFulfilledResult<{ id: string }>).value.id);
      expect(ids[0]).toBe(ids[1]);
      expect(ids[0]).not.toBe(prior.id);
      expect((await batchesOfSite(w.site.id)).map((batch) => batch.id)).toEqual([prior.id, ids[0]]);
      expect(await prisma.adapterFactoryBatchEvent.count({ where: { batchId: ids[0], eventType: "batch_approved" } })).toBe(1);
      expect(await prisma.adapterFactoryBatchEvent.count({ where: { batchId: ids[0] } })).toBe(1);
      expect(await snapshotBatch(prior.id, w.site.id)).toEqual(before);
    }
  }, 120_000);

  it("two concurrent requests with different reasons create one successor and one 409 conflict (4 rounds, two clients)", async () => {
    for (let round = 0; round < 4; round += 1) {
      const w = await world(`clash${round}`);
      const prior = await stoppedPrior(w);
      const before = await snapshotBatch(prior.id, w.site.id);
      const input = await w.request();
      const reasons = [`${REASON} first`, `${REASON} second`];
      const results = await Promise.allSettled([
        w.factory.createHttpBatch({ ...input, reobservation: reobservationOf(prior.id, reasons[0]) } as never, w.operator),
        racerFactory.createHttpBatch({ ...input, reobservation: reobservationOf(prior.id, reasons[1]) } as never, w.operator),
      ]);
      const winner = results.findIndex((result) => result.status === "fulfilled");
      const loser = results.findIndex((result) => result.status === "rejected");
      expect(results.map((result) => result.status).sort()).toEqual(["fulfilled", "rejected"]);
      const rejection = (results[loser] as PromiseRejectedResult).reason as Error;
      expect({ status: httpStatus(rejection), code: rejection.message }).toEqual({ status: 409, code: "factory_reobservation_conflict" });
      const successorId = (results[winner] as PromiseFulfilledResult<{ id: string }>).value.id;
      expect(successorId).not.toBe(prior.id);
      expect((await batchesOfSite(w.site.id)).map((batch) => batch.id)).toEqual([prior.id, successorId]);
      expect(await prisma.adapterFactoryBatchEvent.count({ where: { batchId: successorId, eventType: "batch_approved" } })).toBe(1);
      const successor = await prisma.adapterFactoryBatch.findUniqueOrThrow({ where: { id: successorId } });
      expectReasonDigest(((successor.filters as Row).reobservation as Row).reasonSha256, reasons[winner]!);
      expect(await snapshotBatch(prior.id, w.site.id)).toEqual(before);
    }
  }, 120_000);

  it("HOLDS@874abba: an absent field creates an ordinary batch with the 874abba approvalHash, idempotencyKey, filters and stop conditions", async () => {
    const w = await world("ordinary");
    const input = await w.request();
    const created = await w.factory.createHttpBatch(input, w.operator);
    const row = await prisma.adapterFactoryBatch.findUniqueOrThrow({ where: { id: created.id }, include: { events: true } });
    const approvalHash = ordinaryApprovalHash(input, [w.domain]);
    const plan = siteLaboratoryCandidatePlan({ source: SITE_LABORATORY_PREPARATION_SOURCE, candidatePlan: input.candidatePlan }, ["http_enrichment", "ai_candidate"]);
    expect({ approvalHash: row.approvalHash, idempotencyKey: row.idempotencyKey, filters: row.filters, stopConditions: row.stopConditions, allowedStages: row.allowedStages }).toEqual({
      approvalHash, idempotencyKey: `factory:http-batch:${approvalHash}`,
      filters: { source: SITE_LABORATORY_PREPARATION_SOURCE, selectionPreviewHash: input.selectionPreviewHash, candidatePlan: plan, aiDrafting: true, playwright: false, productionExecution: false },
      stopConditions: { stopAfterCurrentRequest: true, noAi: false, maxCandidateAttemptsPerSite: 1, noBrowser: true },
      allowedStages: ["http_enrichment", "ai_candidate"],
    });
    expect(Object.keys(row.preview as Row).sort()).toEqual(["candidatePlan", "expectedUsefulEnrichments", "selectionPreviewHash", "shortlisted", "source"]);
    expect(row.events.map((event) => [event.eventType, Object.keys(event.payload as Row).sort()])).toEqual([["batch_approved", ["approvalHash", "approvedDomains", "candidatePlan", "concurrency", "expectedUsefulEnrichments", "maxBatchUsd", "maxHttpRequests", "selectionPreviewHash", "source", "type"]]]);
  }, 30_000);

  it("an absent field after a successor exists still replays the prior (never the successor) and writes nothing", async () => {
    const w = await world("replay");
    const prior = await stoppedPrior(w);
    await successorOf(w, prior);
    const before = await snapshotSite(w.site.id);
    await expect(w.factory.createHttpBatch(await w.request(), w.operator)).resolves.toMatchObject({ id: prior.id });
    expect(await snapshotSite(w.site.id)).toEqual(before);
  }, 30_000);
});

/* ------------------------------------------------------------------------------------------------------------------ */
/* R2. Round 2 against the IMPLEMENTATION (e296bf2, contract incl. §6), REAL PostgreSQL only.                          */
/* "VIOLATION:" asserts the contract and fails while the defect exists; "HOLDS:" an attacked guarantee that held;      */
/* "GAP (documents):" / "DISCLOSED (documents):" pin observed behaviour the contract permits but that defeats or       */
/* qualifies its purpose (they pass; the finding is in the title). The real factory, lifecycle and recovery code run   */
/* against the database; only the network-facing enrichment and the evidence/AI services are stubbed. Recovery is      */
/* driven per batch (startedAt moved to a private past epoch, the global approved-delivery sweep stubbed), so no other  */
/* test's rows are touched.                                                                                            */
/* ------------------------------------------------------------------------------------------------------------------ */

describePostgres("R2 · implementation attack on REAL PostgreSQL (e296bf2)", () => {
  const R2_REASON = "Fresh read-only observation after the stopped prepare batch R2";
  const numericValue = (value: number) => Math.round(value * 1_000_000) / 1_000_000;
  /** A private past epoch per recovery test: recoverResearchWork(now) then only sees batches started before it. */
  const epoch = (n: number) => new Date(Date.UTC(1999, 0, 1) - n * 86_400_000 + Math.floor(Math.random() * 3_600_000));
  const settledView = (result: PromiseSettledResult<{ id: string }>) => result.status === "fulfilled" ? `ok:${result.value.id}` : `${httpStatus(result.reason)}:${(result.reason as Error).message}`;
  const clients = [0, 1, 2].map(() => new PrismaClient({ datasourceUrl: databaseUrl }));
  const prisma = clients[0]!;
  const flags = { enabled: (name: string) => name === "AI_READONLY_ENRICHMENT" };

  beforeAll(async () => {
    const url = new URL(databaseUrl!);
    if (!["127.0.0.1", "localhost", "::1", "[::1]"].includes(url.hostname)) throw new Error(`refusing to run against non-loopback host ${url.hostname}`);
    await Promise.all(clients.map((client) => client.$connect()));
    const [{ current_database: name }] = await prisma.$queryRawUnsafe<Array<{ current_database: string }>>("select current_database()");
    if (!/reobservation|falsifier|test/iu.test(name)) throw new Error(`refusing to run against database ${name}; expected a disposable test database`);
  });
  afterAll(async () => { await Promise.all(clients.map((client) => client.$disconnect())); });

  /** Network-free HTTP enrichment: writes one useful AnonymousSiteEnrichment row; holdNext() parks the next call. */
  function enrichmentFake() {
    const created: string[] = [];
    let hold: Promise<void> | null = null; let release = () => {}; let entered = () => {};
    return {
      created,
      holdNext() {
        hold = new Promise<void>((resolve) => { release = resolve; });
        const enteredPromise = new Promise<void>((resolve) => { entered = resolve; });
        return { entered: enteredPromise, release: () => release() };
      },
      service: {
        enrich: vi.fn(async (siteId: string) => {
          const site = await prisma.site.findUniqueOrThrow({ where: { id: siteId } });
          if (hold) { const parked = hold; hold = null; entered(); await parked; }
          const row = await prisma.anonymousSiteEnrichment.create({ data: {
            siteId, sourceUrl: `https://${site.domain}/`, mode: "http", httpStatus: 200, sanitizationVersion: "anonymous-enrichment-v4", contentHash: sha256Hex(randomUUID()),
            evidenceCount: 6, observedEntrypoints: { register: "/register", login: "/login" }, forms: [{ action: "/register" }], observedTargets: ["email", "submit"],
            requestCount: 4, pagesAttempted: 3, pagesSucceeded: 3, durationMs: 12, policyUncertain: false, observedAt: new Date(),
          } });
          created.push(row.id);
          return row;
        }),
      },
    };
  }

  function lifecycleFor(factory: PlatformAdapterFactoryService) {
    const packaged = async (siteId: string, sourceKind: "http" | "browser", sourceId: string) => ({
      package: {
        id: `package-${sourceId}`, packageHash: `package-hash-${sourceId}`, schemaVersion: "site-evidence-package-v1", terminalStatus: "EVIDENCE_READY",
        domain: (await prisma.site.findUniqueOrThrow({ where: { id: siteId } })).domain,
        facts: [{ kind: "AUTONOMOUS_RESEARCH", value: { source: "fixture" } }, { kind: "CONTROL", value: { target: "placement" } }],
        counters: sourceKind === "browser" ? { httpRequests: 0, browserRequests: 1, browserContexts: 1 } : { httpRequests: 4, browserRequests: 0, browserContexts: 0 },
        provenance: { acquisition: { materializerVersion: SELECTED_SITE_EVIDENCE_PACKAGE_MATERIALIZER_VERSION, sourceKind } },
      },
      qualificationStatus: "UNQUALIFIED",
      nextAction: "AUTONOMOUS_QUALIFICATION_READY",
    });
    const packages = {
      findEligibleBrowserObservation: vi.fn(async (..._args: unknown[]) => null),
      materializeHttp: vi.fn(async (input: { siteId: string; source: { id: string } }) => packaged(input.siteId, "http", input.source.id)),
      materializeBrowser: vi.fn(async (input: { siteId: string; source: { id: string } }) => packaged(input.siteId, "browser", input.source.id)),
    };
    const qualifications = { qualify: vi.fn(async (input: Row) => ({ id: `qualification-${input.decisionProvenance.batchId}-${input.packageId}`, qualificationHash: `qh-${input.packageId}` })) };
    const manifests = { create: vi.fn(async (input: Row) => ({ id: `manifest-${input.entries[0].qualificationId}`, manifestHash: `mh-${input.entries[0].qualificationId}` })) };
    const candidates = { create: vi.fn(async (..._args: unknown[]) => ({ id: `candidate-${randomUUID()}`, status: "INVALID", attemptOrdinal: 1, validation: { valid: false, errors: ["fixture"] }, model: "gpt-fixture", inputTokens: 1, outputTokens: 1, estimatedCostUsd: .01 })) };
    const service = new SiteLaboratoryCandidateLifecycleService(prisma as never, factory as never, packages as never, qualifications as never, manifests as never, candidates as never);
    return { service, packages, qualifications, manifests, candidates };
  }

  type World = Awaited<ReturnType<typeof world>>;
  async function world(label: string) {
    const s = randomUUID().replace(/-/gu, "").slice(0, 12);
    const [user, other] = await Promise.all([1, 2].map((n) => prisma.user.create({ data: { email: `r2-${label}-${n}-${s}@example.test`, passwordHash: `fixture:${s}`, role: "operator" } })));
    const domain = `${label}-${s}.reobservation-r2.example.test`;
    const site = await prisma.site.create({ data: { domain, url: `https://${domain}/`, status: "candidate", automationAllowed: true } });
    const enrichment = enrichmentFake();
    const factories = clients.map((client) => new PlatformAdapterFactoryService(client as never, new ConfigService({ ADAPTER_FACTORY_HTTP_REQUEST_COST_USD: ".001" }), enrichment.service as never, undefined, flags as never));
    const factory = factories[0]!;
    const operator = { id: user!.id, email: user!.email };
    const otherOperator = { id: other!.id, email: other!.email };
    const request = async (concurrency: 1 | 2 = 1, siteId = site.id) => {
      const preview = await factory.previewCandidatePreparation({ siteIds: [siteId], concurrency, maxAiAttemptsPerSite: 1 });
      expect(preview.admitted).toBe(true);
      return { siteIds: [siteId], concurrency, maxBatchUsd: preview.limits.maxBatchUsd, selectionPreviewHash: preview.researchPreviewHash, candidatePlan: preview.candidatePlan! };
    };
    const reobserve = async (supersedesBatchId: string, options: { reason?: string; actor?: typeof operator; client?: number; concurrency?: 1 | 2; siteId?: string } = {}) =>
      factories[options.client ?? 0]!.createHttpBatch({ ...(await request(options.concurrency ?? 1, options.siteId ?? site.id)), reobservation: { supersedesBatchId, reason: options.reason ?? R2_REASON } } as never, options.actor ?? operator);
    const queue = { adapterFactoryWorkJobState: vi.fn(async (..._args: unknown[]) => null as string | null), addAdapterFactoryWorkJob: vi.fn(async (..._args: unknown[]) => ({})) };
    const lab = new SiteLaboratoryService(prisma as never, factory, queue as never, { approve: vi.fn(), reject: vi.fn() } as never);
    return { s, user: user!, other: other!, site, domain, enrichment, factories, factory, operator, otherOperator, request, reobserve, queue, lab, lifecycle: lifecycleFor(factory) };
  }

  /** The real create path, then a run interrupted by the real stopHttpBatch (batch and site were running). */
  async function stoppedPrior(w: World, options: { siteStatus?: string; concurrency?: 1 | 2 } = {}) {
    const created = await w.factory.createHttpBatch(await w.request(options.concurrency ?? 1), w.operator);
    const startedAt = new Date(Date.now() - 120_000);
    await prisma.adapterFactoryBatch.update({ where: { id: created.id }, data: { status: "running", startedAt } });
    await prisma.adapterFactoryBatchSite.updateMany({ where: { batchId: created.id }, data: { status: "running", startedAt } });
    await w.factory.stopHttpBatch(created.id, w.operator);
    if (options.siteStatus && options.siteStatus !== "stopped") await prisma.adapterFactoryBatchSite.updateMany({ where: { batchId: created.id }, data: { status: options.siteStatus as never } });
    await settleQuietly(prisma, created.id);
    return prisma.adapterFactoryBatch.findUniqueOrThrow({ where: { id: created.id } });
  }

  const batchesOfSite = async (siteId: string) => (await prisma.adapterFactoryBatch.findMany({ where: { sites: { some: { siteId } } }, orderBy: { createdAt: "asc" } }));
  const successorsOf = async (siteId: string) => (await batchesOfSite(siteId)).filter((batch) => (batch.filters as Row)?.reobservation !== undefined);
  const eventsOf = (batchId: string, eventType?: string) => prisma.adapterFactoryBatchEvent.findMany({ where: { batchId, ...(eventType ? { eventType } : {}) }, orderBy: { createdAt: "asc" } });
  const factoryCandidate = (siteId: string) => prisma.adapterFactoryCandidate.findUnique({ where: { siteId } });
  /** "Nothing written": every batch touching the site, their sites, events and cost events, the factory row and the site's drafts. */
  async function r3Snapshot(siteId: string) {
    const batches = await prisma.adapterFactoryBatch.findMany({ where: { sites: { some: { siteId } } }, orderBy: { id: "asc" } });
    const ids = batches.map((batch) => batch.id);
    const [sites, events, costs, projection, drafts] = await Promise.all([
      prisma.adapterFactoryBatchSite.findMany({ where: { batchId: { in: ids } }, orderBy: { id: "asc" } }),
      prisma.adapterFactoryBatchEvent.findMany({ where: { batchId: { in: ids } }, orderBy: { id: "asc" } }),
      prisma.adapterFactoryCostEvent.findMany({ where: { batchId: { in: ids } }, orderBy: { id: "asc" } }),
      prisma.adapterFactoryCandidate.findUnique({ where: { siteId } }),
      prisma.vNextAdapterCandidateDraft.findMany({ where: { siteId }, orderBy: { id: "asc" } }),
    ]);
    return { batches: batches.map(rowHash), sites: sites.map(rowHash), events: events.map(rowHash), costs: costs.map(rowHash), projection: projection ? rowHash(projection) : null, drafts: drafts.map(rowHash) };
  }
  /** A real site claim (runHttpBatchSite -> moveCandidateToEnriching) leaves the factory candidate ENRICHING before the request. */
  const claimedFactoryCandidate = (w: World) => prisma.adapterFactoryCandidate.upsert({ where: { siteId: w.site.id }, create: { siteId: w.site.id, status: "ENRICHING" }, update: { status: "ENRICHING" } });

  async function readonlyBatch(w: World) {
    const preview = await w.factory.previewHttpBatchSelection({ siteIds: [w.site.id], concurrency: 1 });
    return w.factory.createHttpBatch({ siteIds: [w.site.id], concurrency: 1, maxBatchUsd: preview.limits.maxBatchUsd, selectionPreviewHash: preview.previewHash }, w.operator);
  }

  /* ---------------------------------------------- concurrency ---------------------------------------------- */

  it("HOLDS: three concurrent identical requests on three clients create one successor and one batch_approved event (4 rounds)", async () => {
    for (let round = 0; round < 4; round += 1) {
      const w = await world(`tri${round}`);
      const prior = await stoppedPrior(w);
      const body = { ...(await w.request()), reobservation: { supersedesBatchId: prior.id, reason: R2_REASON } };
      const results = await Promise.allSettled(w.factories.map((factory) => factory.createHttpBatch(body as never, w.operator)));
      const views = results.map(settledView);
      const successors = await successorsOf(w.site.id);
      expect(successors).toHaveLength(1);
      expect(views).toEqual([`ok:${successors[0]!.id}`, `ok:${successors[0]!.id}`, `ok:${successors[0]!.id}`]);
      expect(await eventsOf(successors[0]!.id)).toHaveLength(1);
    }
  }, 120_000);

  it("HOLDS: three concurrent requests with two reasons create one successor; only the winner's reason gets it, the others 409 conflict (4 rounds)", async () => {
    for (let round = 0; round < 4; round += 1) {
      const w = await world(`trireason${round}`);
      const prior = await stoppedPrior(w);
      const input = await w.request();
      const reasons = [`${R2_REASON} A`, `${R2_REASON} B`, `${R2_REASON} A`];
      const results = await Promise.allSettled(w.factories.map((factory, index) => factory.createHttpBatch({ ...input, reobservation: { supersedesBatchId: prior.id, reason: reasons[index]! } } as never, w.operator)));
      const successors = await successorsOf(w.site.id);
      expect(successors).toHaveLength(1);
      const winner = ((successors[0]!.filters as Row).reobservation as Row).reasonSha256;
      expect(results.map(settledView)).toEqual(reasons.map((reason) => sha256Hex(reason) === winner ? `ok:${successors[0]!.id}` : "409:factory_reobservation_conflict"));
      expect(await eventsOf(successors[0]!.id, "batch_approved")).toHaveLength(1);
    }
  }, 120_000);

  it("HOLDS: three concurrent requests, same reason, two actors: one successor; only the winner's actor gets it (4 rounds)", async () => {
    for (let round = 0; round < 4; round += 1) {
      const w = await world(`triactor${round}`);
      const prior = await stoppedPrior(w);
      const input = await w.request();
      const actors = [w.operator, w.otherOperator, w.operator];
      const results = await Promise.allSettled(w.factories.map((factory, index) => factory.createHttpBatch({ ...input, reobservation: { supersedesBatchId: prior.id, reason: R2_REASON } } as never, actors[index]!)));
      const successors = await successorsOf(w.site.id);
      expect(successors).toHaveLength(1);
      const winner = ((successors[0]!.filters as Row).reobservation as Row).actorId;
      expect(results.map(settledView)).toEqual(actors.map((actor) => actor.id === winner ? `ok:${successors[0]!.id}` : "409:factory_reobservation_conflict"));
    }
  }, 120_000);

  it("HOLDS: reobservations of two different stopped priors on the same site serialize on the site lock: one successor, one site_busy (4 rounds)", async () => {
    for (let round = 0; round < 4; round += 1) {
      const w = await world(`twoprior${round}`);
      const first = await stoppedPrior(w, { concurrency: 1 });
      const second = await stoppedPrior(w, { concurrency: 2 });
      expect(first.approvalHash).not.toBe(second.approvalHash);
      const results = await Promise.allSettled([w.reobserve(first.id, { client: 0, concurrency: 1 }), w.reobserve(second.id, { client: 1, concurrency: 2 })]);
      const views = results.map(settledView);
      expect(await successorsOf(w.site.id)).toHaveLength(1);
      expect(views.filter((view) => view.startsWith("ok:"))).toHaveLength(1);
      expect(views.filter((view) => !view.startsWith("ok:"))).toEqual(["409:factory_reobservation_site_busy"]);
    }
  }, 120_000);

  it("HOLDS: an ordinary research batch committed on the site first makes the reobservation 409 site_busy", async () => {
    const w = await world("ordinaryfirst");
    const prior = await stoppedPrior(w);
    await readonlyBatch(w);
    expect(await outcome(w.reobserve(prior.id))).toEqual({ status: 409, code: "factory_reobservation_site_busy" });
    expect(await successorsOf(w.site.id)).toEqual([]);
  }, 30_000);

  it("HOLDS: the ordinary identical request racing a reobservation still replays the prior and creates nothing", async () => {
    for (let round = 0; round < 3; round += 1) {
      const w = await world(`replayrace${round}`);
      const prior = await stoppedPrior(w);
      const input = await w.request();
      const [ordinary, reobservation] = await Promise.all([w.factories[1]!.createHttpBatch(input, w.operator), w.reobserve(prior.id)]);
      expect(ordinary.id).toBe(prior.id);
      expect((await batchesOfSite(w.site.id)).map((batch) => batch.id)).toEqual([prior.id, reobservation.id]);
    }
  }, 90_000);

  it("DISCLOSED (documents, contract §2): an ordinary batch not yet committed is not seen by the busy check, and an ordinary batch after the successor is not refused: both end approved on the site", async () => {
    const w = await world("disclosed");
    const prior = await stoppedPrior(w);
    let inserted = () => {}; let commit = () => {};
    const insertedPromise = new Promise<void>((resolve) => { inserted = resolve; });
    const commitGate = new Promise<void>((resolve) => { commit = resolve; });
    const key = randomUUID().replace(/-/gu, "");
    const external = clients[1]!.$transaction(async (tx) => {
      await tx.adapterFactoryBatch.create({ data: {
        status: "approved", type: "HTTP_ENRICHMENT_ONLY", requestedLimit: 1, allowedStages: ["http_enrichment"], filters: { source: "fixture_concurrent_ordinary_v1" },
        maxBatchUsd: .008, maxSiteUsd: .008, concurrency: 1, maxHttpRequests: 8, stopConditions: { noAi: true }, preview: {}, approvedSiteIds: [w.site.id], approvedById: w.user.id,
        approvedAt: new Date(), approvalHash: `fixture-${key}`, idempotencyKey: `fixture:concurrent-ordinary:${key}`, sites: { create: [{ siteId: w.site.id, ordinal: 0, riskReview: {} }] },
      } });
      inserted();
      await commitGate;
    }, { timeout: 30_000 });
    await insertedPromise;
    const successor = await w.reobserve(prior.id);
    commit();
    await external;
    const approved = (await batchesOfSite(w.site.id)).filter((batch) => batch.status === "approved");
    expect(approved.map((batch) => batch.id)).toContain(successor.id);
    expect(approved).toHaveLength(2);
    const later = await readonlyBatch(w);
    expect((await batchesOfSite(w.site.id)).filter((batch) => batch.status === "approved").map((batch) => batch.id)).toEqual(expect.arrayContaining([successor.id, later.id]));
  }, 60_000);

  it("HOLDS (§7 F1): a STOP of the running prior that has not committed is not seen (409 prior_invalid); once committed it is 409 prior_not_quiet with nothing written; only a quiet prior gets the successor", async () => {
    const w = await world("uncommittedstop");
    const created = await w.factory.createHttpBatch(await w.request(), w.operator);
    await prisma.adapterFactoryBatch.update({ where: { id: created.id }, data: { status: "running", startedAt: new Date() } });
    await prisma.adapterFactoryBatchSite.updateMany({ where: { batchId: created.id }, data: { status: "running" } });
    let updated = () => {}; let commit = () => {};
    const updatedPromise = new Promise<void>((resolve) => { updated = resolve; });
    const commitGate = new Promise<void>((resolve) => { commit = resolve; });
    const external = clients[1]!.$transaction(async (tx) => {
      const now = new Date();
      await tx.adapterFactoryBatch.update({ where: { id: created.id }, data: { status: "stopped", stopRequestedAt: now, finishedAt: now } });
      await tx.adapterFactoryBatchSite.updateMany({ where: { batchId: created.id, status: "running" }, data: { status: "stopped", finishedAt: now } });
      updated();
      await commitGate;
    }, { timeout: 30_000 });
    await updatedPromise;
    expect(await outcome(w.reobserve(created.id))).toEqual({ status: 409, code: "factory_reobservation_prior_invalid" });
    commit();
    await external;
    const before = await r3Snapshot(w.site.id);
    expect(await outcome(w.reobserve(created.id))).toEqual({ status: 409, code: "factory_reobservation_prior_not_quiet" });
    expect(await r3Snapshot(w.site.id)).toEqual(before);
    await settleQuietly(prisma, created.id);
    const successor = await w.reobserve(created.id);
    expect(successor.id).not.toBe(created.id);
  }, 60_000);

  it("HOLDS (§7 F1 + enrichable site, was GAP r2): a prior stopped mid-request is 409 prior_not_quiet; hung past the window it is 409 site_not_enrichable (ENRICHING); its late finish restarts the window; nothing is written and the one successor is not spent until the prior is quiet, then it publishes", async () => {
    const w = await world("inflight");
    await prisma.anonymousSiteEnrichment.create({ data: { siteId: w.site.id, sourceUrl: `https://${w.domain}/`, mode: "http", httpStatus: 200, sanitizationVersion: "anonymous-enrichment-v4", contentHash: sha256Hex(`seed-${w.s}`), evidenceCount: 6, observedEntrypoints: { register: "/register", login: "/login" }, forms: [{ action: "/register" }], observedTargets: ["email", "submit"], requestCount: 4, pagesAttempted: 3, pagesSucceeded: 3, policyUncertain: false, observedAt: new Date(Date.now() - 86_400_000) } });
    const prior = await w.factory.createHttpBatch(await w.request(), w.operator);
    const hold = w.enrichment.holdNext();
    const priorRun = w.factory.startHttpBatch(prior.id, w.operator);
    await hold.entered;
    await w.factory.stopHttpBatch(prior.id, w.operator);
    const justStopped = await r3Snapshot(w.site.id);
    expect(await outcome(w.reobserve(prior.id))).toEqual({ status: 409, code: "factory_reobservation_prior_not_quiet" });
    expect(await r3Snapshot(w.site.id)).toEqual(justStopped);
    await settleQuietly(prisma, prior.id);
    expect((await factoryCandidate(w.site.id))?.status).toBe("ENRICHING");
    const hung = await r3Snapshot(w.site.id);
    expect(await outcome(w.reobserve(prior.id))).toEqual({ status: 409, code: "factory_reobservation_site_not_enrichable" });
    expect(await r3Snapshot(w.site.id)).toEqual(hung);
    hold.release();
    await priorRun;
    expect((await prisma.adapterFactoryBatchSite.findFirstOrThrow({ where: { batchId: prior.id } })).status).toBe("enrichment_useful");
    const lateFinish = await r3Snapshot(w.site.id);
    expect(await outcome(w.reobserve(prior.id))).toEqual({ status: 409, code: "factory_reobservation_prior_not_quiet" });
    expect(await r3Snapshot(w.site.id)).toEqual(lateFinish);
    expect(await successorsOf(w.site.id)).toEqual([]);
    await settleQuietly(prisma, prior.id);
    const successor = await w.reobserve(prior.id);
    expect(successor.id).not.toBe(prior.id);
    await w.lifecycle.service.processBatchFromWorker(successor.id);
    expect(await eventsOf(successor.id, "reobservation_manifest_ready")).toHaveLength(1);
    expect(w.lifecycle.candidates.create).not.toHaveBeenCalled();
  }, 60_000);

  const LEGACY_ENRICHABLE = ["UNANALYZED", "ENRICHMENT_QUEUED", "ENRICHMENT_USEFUL", "ENRICHMENT_INSUFFICIENT", "AI_INVALID", "DEGRADED"];
  const LEGACY_VNEXT_REFRESHABLE = ["AI_NEEDS_REVIEW", "SANDBOX_ELIGIBLE", "SANDBOX_PASSED", "ADAPTER_REVIEW", "READY_FOR_CANARY"];
  const enrichableCases: Array<[string, boolean]> = [["(no factory row)", false], ...Object.values(AdapterFactoryCandidateStatus).flatMap((status): Array<[string, boolean]> => [[status, false], [status, true]])];

  it.each(enrichableCases)("HOLDS (§7 enrichable site, parity with moveCandidateToEnriching and the 874abba lists): factory candidate %s, current-prompt vNext draft %s: admission allowed iff the HTTP stage can enrich; a refusal is 409 site_not_enrichable with nothing written; an admission publishes", async (status, withDraft) => {
    const w = await world("enrichable");
    const twins = await Promise.all(["prepare", "readonly"].map((kind) => prisma.site.create({ data: { domain: `${kind}-twin-${w.s}.reobservation-r2.example.test`, url: `https://${kind}-twin-${w.s}.reobservation-r2.example.test/`, status: "candidate", automationAllowed: true } })));
    for (const siteId of [w.site.id, ...twins.map((twin) => twin.id)]) {
      if (status !== "(no factory row)") await prisma.adapterFactoryCandidate.create({ data: { siteId, status: status as never } });
      if (withDraft) await prisma.vNextAdapterCandidateDraft.create({ data: {
        siteId, acceptedEvidenceManifestId: `manifest${randomUUID().slice(0, 8)}`, manifestHash: "f".repeat(64), snapshotHash: "e".repeat(64), attemptOrdinal: 1, idempotencyKey: `r3-draft-${randomUUID()}`,
        candidateRef: `candidate:r3-${randomUUID()}`, promptVersion: AI_ADAPTER_CANDIDATE_PROMPT_VERSION, model: "gpt-fixture", contract: {}, validation: {}, missingInformation: [], status: "REJECTED",
      } });
    }
    const legacyStatus = status === "(no factory row)" ? null : status;
    const preparationAllowed = !legacyStatus || LEGACY_ENRICHABLE.includes(legacyStatus) || (LEGACY_VNEXT_REFRESHABLE.includes(legacyStatus) && !withDraft);
    const readonlyAllowed = !legacyStatus || LEGACY_ENRICHABLE.includes(legacyStatus);
    const move = (siteId: string, vnextPreparation: boolean) => (w.factory as unknown as { moveCandidateToEnriching(siteId: string, vnext: boolean, project: boolean): Promise<unknown> }).moveCandidateToEnriching(siteId, vnextPreparation, false);
    expect({ preparation: (await outcome(move(twins[0]!.id, true))).status === "resolved", readonly: (await outcome(move(twins[1]!.id, false))).status === "resolved" }).toEqual({ preparation: preparationAllowed, readonly: readonlyAllowed });
    const prior = await stoppedPrior(w);
    const before = await r3Snapshot(w.site.id);
    const result = await outcome(w.reobserve(prior.id));
    if (!preparationAllowed) {
      expect(result).toEqual({ status: 409, code: "factory_reobservation_site_not_enrichable" });
      expect(await r3Snapshot(w.site.id)).toEqual(before);
      return;
    }
    expect(result.status).toBe("resolved");
    const successorId = (result as { id: string }).id;
    await w.lifecycle.service.processBatchFromWorker(successorId);
    expect(await prisma.adapterFactoryBatchSite.findFirstOrThrow({ where: { batchId: successorId } })).toMatchObject({ status: "enrichment_useful" });
    expect(await eventsOf(successorId, "reobservation_manifest_ready")).toHaveLength(1);
    expect(w.lifecycle.candidates.create).not.toHaveBeenCalled();
  }, 30_000);

  /* Q5 (integrator decision): the served build's active prompt version v14 counts as CURRENT in both lock-step predicates
   * (moveCandidateToEnriching non-project vNext refresh and the re-observation admission); an older v12 draft does not. */
  const q5DraftCases: Array<[string, string]> = [["(no factory row)"], ...Object.values(AdapterFactoryCandidateStatus).map((status) => [status])]
    .flatMap(([status]): Array<[string, string]> => [[status!, AI_ADAPTER_CANDIDATE_SERVED_READ_PROMPT_VERSION], [status!, "accepted-evidence-vnext-candidate-v12"]]);

  it.each(q5DraftCases)("HOLDS (Q5, served v14 current): factory candidate %s with only a %s draft: admission allowed iff the HTTP stage can enrich; v14 counts like v13, v12 like no draft; a refusal is 409 site_not_enrichable with nothing written (projection unchanged); an admission publishes", async (status, promptVersion) => {
    const w = await world("q5draft");
    const twins = await Promise.all(["prepare", "readonly"].map((kind) => prisma.site.create({ data: { domain: `${kind}-q5-${w.s}.reobservation-r2.example.test`, url: `https://${kind}-q5-${w.s}.reobservation-r2.example.test/`, status: "candidate", automationAllowed: true } })));
    for (const siteId of [w.site.id, ...twins.map((twin) => twin.id)]) {
      if (status !== "(no factory row)") await prisma.adapterFactoryCandidate.create({ data: { siteId, status: status as never } });
      await prisma.vNextAdapterCandidateDraft.create({ data: {
        siteId, acceptedEvidenceManifestId: `manifest${randomUUID().slice(0, 8)}`, manifestHash: "f".repeat(64), snapshotHash: "e".repeat(64), attemptOrdinal: 1, idempotencyKey: `q5-draft-${randomUUID()}`,
        candidateRef: `candidate:q5-${randomUUID()}`, promptVersion, model: "gpt-fixture", contract: {}, validation: {}, missingInformation: [], status: "CANARY_ELIGIBLE",
      } });
    }
    const currentDraft = promptVersion === AI_ADAPTER_CANDIDATE_SERVED_READ_PROMPT_VERSION;
    const legacyStatus = status === "(no factory row)" ? null : status;
    const preparationAllowed = !legacyStatus || LEGACY_ENRICHABLE.includes(legacyStatus) || (LEGACY_VNEXT_REFRESHABLE.includes(legacyStatus) && !currentDraft);
    const readonlyAllowed = !legacyStatus || LEGACY_ENRICHABLE.includes(legacyStatus);
    const move = (siteId: string, vnextPreparation: boolean) => (w.factory as unknown as { moveCandidateToEnriching(siteId: string, vnext: boolean, project: boolean): Promise<unknown> }).moveCandidateToEnriching(siteId, vnextPreparation, false);
    expect({ preparation: (await outcome(move(twins[0]!.id, true))).status === "resolved", readonly: (await outcome(move(twins[1]!.id, false))).status === "resolved" }).toEqual({ preparation: preparationAllowed, readonly: readonlyAllowed });
    const prior = await stoppedPrior(w);
    const before = await r3Snapshot(w.site.id);
    const batchCount = (await batchesOfSite(w.site.id)).length;
    const result = await outcome(w.reobserve(prior.id));
    if (!preparationAllowed) {
      expect(result).toEqual({ status: 409, code: "factory_reobservation_site_not_enrichable" });
      expect(await r3Snapshot(w.site.id)).toEqual(before);
      expect(await batchesOfSite(w.site.id)).toHaveLength(batchCount);
      expect((await factoryCandidate(w.site.id))?.status ?? null).toBe(legacyStatus);
      return;
    }
    expect(result.status).toBe("resolved");
    const successorId = (result as { id: string }).id;
    await w.lifecycle.service.processBatchFromWorker(successorId);
    expect(await prisma.adapterFactoryBatchSite.findFirstOrThrow({ where: { batchId: successorId } })).toMatchObject({ status: "enrichment_useful" });
    expect(await eventsOf(successorId, "reobservation_manifest_ready")).toHaveLength(1);
    expect(w.lifecycle.candidates.create).not.toHaveBeenCalled();
  }, 30_000);

  /* ------------------------------------- lifecycle gate through recovery ------------------------------------- */

  it("HOLDS: a stale successor after its HTTP stage is redelivered by recoverResearchWork and publishes its manifest without any model call", async () => {
    const w = await world("recoverdelivery");
    const prior = await stoppedPrior(w);
    const successor = await w.reobserve(prior.id);
    await w.factory.processHttpBatchFromWorker(successor.id);
    const startedAt = epoch(1);
    await prisma.adapterFactoryBatch.update({ where: { id: successor.id }, data: { startedAt } });
    vi.spyOn(w.lab, "recoverApprovedResearchDeliveries").mockResolvedValue(0);
    await w.lab.recoverResearchWork(new Date(startedAt.getTime() + 21 * 60_000));
    expect(w.queue.addAdapterFactoryWorkJob).toHaveBeenCalledWith(successor.id);
    await w.lifecycle.service.processBatchFromWorker(successor.id);
    const ready = await eventsOf(successor.id, "reobservation_manifest_ready");
    expect(ready).toHaveLength(1);
    expect((ready[0]!.payload as Row).observationId).toBe(w.enrichment.created[0]);
    expect(w.lifecycle.candidates.create).not.toHaveBeenCalled();
    expect(w.lifecycle.packages.findEligibleBrowserObservation).not.toHaveBeenCalled();
    expect((await prisma.adapterFactoryBatch.findUniqueOrThrow({ where: { id: successor.id } })).status).toBe("completed");
    expect(await prisma.adapterFactoryCostEvent.count({ where: { batchId: successor.id, stage: "ai_draft" } })).toBe(0);
  }, 30_000);

  it("HOLDS: a worker redelivery while the successor's request was in flight settles it interrupted, replays no request and calls no model", async () => {
    const w = await world("redelivery");
    const prior = await stoppedPrior(w);
    const successor = await w.reobserve(prior.id);
    await prisma.adapterFactoryBatch.update({ where: { id: successor.id }, data: { status: "running", startedAt: new Date() } });
    await prisma.adapterFactoryBatchSite.updateMany({ where: { batchId: successor.id }, data: { status: "running", startedAt: new Date() } });
    await claimedFactoryCandidate(w);
    await w.lifecycle.service.processBatchFromWorker(successor.id);
    expect(w.enrichment.service.enrich).not.toHaveBeenCalled();
    expect(await prisma.adapterFactoryBatchSite.findFirstOrThrow({ where: { batchId: successor.id } })).toMatchObject({ status: "transient_failure", result: { blocker: "worker_delivery_interrupted" } });
    expect(await eventsOf(successor.id, "reobservation_manifest_ready")).toEqual([]);
    expect(w.lifecycle.candidates.create).not.toHaveBeenCalled();
    expect((await prisma.adapterFactoryBatch.findUniqueOrThrow({ where: { id: successor.id } })).status).toBe("completed");
  }, 30_000);

  it("HOLDS: a stale successor stalled mid-request is settled by recoverStalledHttpBatch; a later redelivery is refused and calls no model", async () => {
    const w = await world("stalled");
    const prior = await stoppedPrior(w);
    const successor = await w.reobserve(prior.id);
    const startedAt = epoch(3);
    await prisma.adapterFactoryBatch.update({ where: { id: successor.id }, data: { status: "running", startedAt } });
    await prisma.adapterFactoryBatchSite.updateMany({ where: { batchId: successor.id }, data: { status: "running", startedAt } });
    await claimedFactoryCandidate(w);
    vi.spyOn(w.lab, "recoverApprovedResearchDeliveries").mockResolvedValue(0);
    await w.lab.recoverResearchWork(new Date(startedAt.getTime() + 21 * 60_000));
    expect((await prisma.adapterFactoryBatch.findUniqueOrThrow({ where: { id: successor.id } })).status).toBe("completed");
    expect(await outcome(w.lifecycle.service.processBatchFromWorker(successor.id))).toEqual({ status: 409, code: "factory_http_batch_not_startable" });
    expect(w.enrichment.service.enrich).not.toHaveBeenCalled();
    expect(w.lifecycle.candidates.create).not.toHaveBeenCalled();
  }, 30_000);

  it("HOLDS: freshness after a restart that rewrites startedAt: the successor publishes from the observation made after the NEW startedAt, never an older one", async () => {
    const w = await world("restart");
    const prior = await stoppedPrior(w);
    const successor = await w.reobserve(prior.id);
    const firstStart = epoch(4);
    await prisma.adapterFactoryBatch.update({ where: { id: successor.id }, data: { status: "running", startedAt: firstStart } });
    const decoy = await prisma.anonymousSiteEnrichment.create({ data: { siteId: w.site.id, sourceUrl: `https://${w.domain}/`, mode: "http", sanitizationVersion: "anonymous-enrichment-v4", contentHash: sha256Hex("decoy"), evidenceCount: 6, observedAt: new Date(firstStart.getTime() + 1_000) } });
    vi.spyOn(w.lab, "recoverApprovedResearchDeliveries").mockResolvedValue(0);
    await w.lab.recoverResearchWork(new Date(firstStart.getTime() + 21 * 60_000));
    expect(await prisma.adapterFactoryBatch.findUniqueOrThrow({ where: { id: successor.id } })).toMatchObject({ status: "approved", startedAt: null });
    await (w.lab as unknown as { recoverDelivery(id: string, stop: boolean): Promise<number> }).recoverDelivery(successor.id, true);
    expect(w.queue.addAdapterFactoryWorkJob).toHaveBeenCalledWith(successor.id);
    await w.lifecycle.service.processBatchFromWorker(successor.id);
    const batch = await prisma.adapterFactoryBatch.findUniqueOrThrow({ where: { id: successor.id } });
    expect(batch.startedAt!.getTime()).toBeGreaterThan(firstStart.getTime());
    const ready = await eventsOf(successor.id, "reobservation_manifest_ready");
    expect(ready).toHaveLength(1);
    expect((ready[0]!.payload as Row).observationId).toBe(w.enrichment.created[0]);
    expect((ready[0]!.payload as Row).observationId).not.toBe(decoy.id);
    expect(batch.status).toBe("completed");
  }, 30_000);

  async function exhaustedAfterHttpStage(label: string, n: number, options: { published?: boolean } = {}) {
    const w = await world(label);
    const prior = await stoppedPrior(w);
    const successor = await w.reobserve(prior.id);
    await w.factory.processHttpBatchFromWorker(successor.id);
    const site = await prisma.adapterFactoryBatchSite.findFirstOrThrow({ where: { batchId: successor.id } });
    expect(site.status).toBe("enrichment_useful");
    expect((await factoryCandidate(w.site.id))?.status).toBe("ENRICHMENT_USEFUL");
    if (options.published) {
      await prisma.adapterFactoryBatchEvent.create({ data: { batchId: successor.id, idempotencyKey: `factory:reobservation-manifest:${successor.id}:${w.site.id}`, eventType: "reobservation_manifest_ready", payload: {
        siteId: w.site.id, domain: w.domain, manifestId: `manifest-${w.s}`, manifestHash: `mh-${w.s}`, observationId: site.enrichmentId, packageId: `package-${site.enrichmentId}`, qualificationId: `qualification-${w.s}`,
      } } });
    }
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      await prisma.adapterFactoryBatchEvent.create({ data: { idempotencyKey: `factory:http-delivery:${successor.id}:${attempt}`, batchId: successor.id, eventType: "worker_delivery_enqueued", payload: { attempt, maxAttempts: 3 } } });
    }
    const startedAt = epoch(n);
    await prisma.adapterFactoryBatch.update({ where: { id: successor.id }, data: { startedAt } });
    w.queue.adapterFactoryWorkJobState.mockResolvedValue("failed");
    vi.spyOn(w.lab, "recoverApprovedResearchDeliveries").mockResolvedValue(0);
    await w.lab.recoverResearchWork(new Date(startedAt.getTime() + 21 * 60_000));
    expect((await prisma.adapterFactoryBatch.findUniqueOrThrow({ where: { id: successor.id } })).status).toBe("stopped");
    return { w, successor };
  }

  it("HOLDS (§7 F2, was VIOLATION r2 at stopUndeliverableHttpBatch): delivery exhaustion after the successor's HTTP stage, before its manifest, never rewrites the factory candidate (no AI_INVALID)", async () => {
    const { w } = await exhaustedAfterHttpStage("exhausted", 11);
    expect((await factoryCandidate(w.site.id))?.status).toBe("ENRICHMENT_USEFUL");
  }, 30_000);

  it("HOLDS (§7 F2, was VIOLATION r2 at stopUndeliverableHttpBatch): delivery exhaustion after the manifest was published counts the site as completed: no candidate_preparation_site_failed", async () => {
    const { w, successor } = await exhaustedAfterHttpStage("exhaustedpublished", 12, { published: true });
    const failed = (await eventsOf(successor.id, "candidate_preparation_site_failed")).filter((event) => (event.payload as Row).siteId === w.site.id);
    expect(failed.map((event) => (event.payload as Row).blocker)).toEqual([]);
  }, 30_000);

  /* --------------------------------------------- identity (§6) --------------------------------------------- */

  it("HOLDS (§7 F3, was GAP r2): a request scoped to ANOTHER site that names this prior with the same reason and actor is 409 factory_reobservation_conflict and writes nothing", async () => {
    const w = await world("scope");
    const prior = await stoppedPrior(w);
    const successor = await w.reobserve(prior.id);
    const elsewhere = await prisma.site.create({ data: { domain: `elsewhere-${w.s}.reobservation-r2.example.test`, url: `https://elsewhere-${w.s}.reobservation-r2.example.test/`, status: "candidate", automationAllowed: true } });
    const before = await r3Snapshot(w.site.id);
    expect(await outcome(w.reobserve(prior.id, { siteId: elsewhere.id }))).toEqual({ status: 409, code: "factory_reobservation_conflict" });
    expect(await r3Snapshot(w.site.id)).toEqual(before);
    expect(await batchesOfSite(elsewhere.id)).toEqual([]);
    await expect(w.reobserve(prior.id)).resolves.toMatchObject({ id: successor.id });
  }, 30_000);

  it("HOLDS: a stopped prior of another scope on the same site cannot be named by this scope (prior_invalid)", async () => {
    const w = await world("otherscope");
    const otherScope = await stoppedPrior(w, { concurrency: 2 });
    expect(await outcome(w.reobserve(otherScope.id, { concurrency: 1 }))).toEqual({ status: 409, code: "factory_reobservation_prior_invalid" });
    expect(await successorsOf(w.site.id)).toEqual([]);
  }, 30_000);

  it("GAP (documents, §6 'exactly the batch this request replays'): a stopped zero-effect recovery batch, which the identical request replays today, can never be superseded (its approval is not the original)", async () => {
    const w = await world("zeroeffect");
    const original = await w.factory.createHttpBatch(await w.request(), w.operator);
    await prisma.adapterFactoryBatch.update({ where: { id: original.id }, data: { status: "completed", startedAt: new Date(Date.now() - 60_000), finishedAt: new Date() } });
    await prisma.adapterFactoryBatchSite.updateMany({ where: { batchId: original.id }, data: { status: "transient_failure", result: { blocker: "site_callback_failed", retryable: false } } });
    const recovery = await w.factory.createHttpBatch(await w.request(), w.operator);
    expect(recovery.id).not.toBe(original.id);
    await prisma.adapterFactoryBatch.update({ where: { id: recovery.id }, data: { status: "running", startedAt: new Date() } });
    await prisma.adapterFactoryBatchSite.updateMany({ where: { batchId: recovery.id }, data: { status: "running" } });
    await w.factory.stopHttpBatch(recovery.id, w.operator);
    await expect(w.factory.createHttpBatch(await w.request(), w.operator)).resolves.toMatchObject({ id: recovery.id });
    expect(await outcome(w.reobserve(recovery.id))).toEqual({ status: 409, code: "factory_reobservation_prior_invalid" });
    expect(await outcome(w.reobserve(original.id))).toEqual({ status: 409, code: "factory_reobservation_prior_invalid" });
  }, 30_000);

  it("HOLDS: after the successor's own observation moved the preview, the identical retry (new preview) still returns it, naming the successor is prior_invalid, and no second successor exists", async () => {
    const w = await world("moved");
    const prior = await stoppedPrior(w);
    const successor = await w.reobserve(prior.id);
    await w.lifecycle.service.processBatchFromWorker(successor.id);
    expect(await eventsOf(successor.id, "reobservation_manifest_ready")).toHaveLength(1);
    const moved = await w.request();
    expect(moved.selectionPreviewHash).not.toBe((prior.filters as Row).selectionPreviewHash);
    await expect(w.reobserve(prior.id)).resolves.toMatchObject({ id: successor.id });
    expect(await outcome(w.reobserve(successor.id))).toEqual({ status: 409, code: "factory_reobservation_prior_invalid" });
    expect(await outcome(w.reobserve(prior.id, { reason: "A different operator reason" }))).toEqual({ status: 409, code: "factory_reobservation_conflict" });
    expect((await successorsOf(w.site.id)).map((batch) => batch.id)).toEqual([successor.id]);
  }, 30_000);

  /* ------------------------------------------ ordinary byte identity ------------------------------------------ */

  async function expectOrdinaryRow(w: World, kind: "prepare" | "readonly") {
    const selection = await (w.factory as unknown as { httpBatchSelectionContract(input: unknown, vnext: boolean): Promise<{ preview: Row; reviews: Array<{ readiness: Row }> }> }).httpBatchSelectionContract({ siteIds: [w.site.id], concurrency: 1 }, kind === "prepare");
    const readiness = selection.reviews[0]!.readiness;
    const input = kind === "prepare" ? await w.request() : { siteIds: [w.site.id], concurrency: 1, maxBatchUsd: selection.preview.limits.maxBatchUsd, selectionPreviewHash: selection.preview.previewHash };
    const created = await w.factory.createHttpBatch({ ...input, reobservation: undefined } as never, w.operator);
    const row = await prisma.adapterFactoryBatch.findUniqueOrThrow({ where: { id: created.id }, include: { sites: true, events: true } });
    const plan = kind === "prepare" ? siteLaboratoryCandidatePlan({ source: SITE_LABORATORY_PREPARATION_SOURCE, candidatePlan: (input as Row).candidatePlan }, ["http_enrichment", "ai_candidate"]) : null;
    const source = kind === "prepare" ? SITE_LABORATORY_PREPARATION_SOURCE : "explicit_selection_preview_v1";
    const approvalHash = legacyStableHash({ type: "HTTP_ENRICHMENT_ONLY", source, selectionPreviewHash: input.selectionPreviewHash, candidatePlan: plan, sites: [w.domain], maxHttpRequests: 8, maxBatchUsd: input.maxBatchUsd, concurrency: 1, timeout: 8_000, retries: 1 });
    const shortlisted = [{ siteId: w.site.id, domain: w.domain, readinessScore: readiness.readinessScore, predictedUsefulProbability: readiness.predictedUsefulProbability, reasons: readiness.readinessReasons, strongSignals: readiness.strongSignals }];
    expect({
      projectRunId: row.projectRunId, status: row.status, type: row.type, requestedLimit: row.requestedLimit, allowedStages: row.allowedStages, filters: row.filters,
      maxBatchUsd: Number(row.maxBatchUsd), maxSiteUsd: Number(row.maxSiteUsd), concurrency: row.concurrency, maxHttpRequests: row.maxHttpRequests, pageTimeoutMs: row.pageTimeoutMs,
      maxTransientRetries: row.maxTransientRetries, maxBrowserSeconds: row.maxBrowserSeconds, maxPagesPerSite: row.maxPagesPerSite, stopConditions: row.stopConditions, preview: row.preview,
      approvedSiteIds: row.approvedSiteIds, approvedById: row.approvedById, approvalHash: row.approvalHash, idempotencyKey: row.idempotencyKey, startedAt: row.startedAt, finishedAt: row.finishedAt, stopRequestedAt: row.stopRequestedAt,
    }).toEqual({
      projectRunId: null, status: "approved", type: "HTTP_ENRICHMENT_ONLY", requestedLimit: 1, allowedStages: plan ? ["http_enrichment", "ai_candidate"] : ["http_enrichment"],
      filters: { source, selectionPreviewHash: input.selectionPreviewHash, ...(plan ? { candidatePlan: plan } : {}), aiDrafting: Boolean(plan), playwright: false, productionExecution: false },
      maxBatchUsd: input.maxBatchUsd, maxSiteUsd: numericValue(8 * .001 + (plan ? plan.maxAiUsd : 0)), concurrency: 1, maxHttpRequests: 8, pageTimeoutMs: 8_000,
      maxTransientRetries: 1, maxBrowserSeconds: 0, maxPagesPerSite: 0, stopConditions: { stopAfterCurrentRequest: true, noAi: !plan, maxCandidateAttemptsPerSite: plan ? 1 : 0, noBrowser: true },
      preview: { source, selectionPreviewHash: input.selectionPreviewHash, candidatePlan: plan, expectedUsefulEnrichments: readiness.predictedUsefulProbability, shortlisted },
      approvedSiteIds: [w.site.id], approvedById: w.user.id, approvalHash, idempotencyKey: `factory:http-batch:${approvalHash}`, startedAt: null, finishedAt: null, stopRequestedAt: null,
    });
    expect(row.sites.map((site) => ({ siteId: site.siteId, ordinal: site.ordinal, status: site.status, riskReview: site.riskReview, result: site.result, enrichmentId: site.enrichmentId, requestsUsed: site.requestsUsed, actualCostUsd: Number(site.actualCostUsd) }))).toEqual([{
      siteId: w.site.id, ordinal: 0, status: "approved", result: null, enrichmentId: null, requestsUsed: 0, actualCostUsd: 0,
      riskReview: { readinessScore: readiness.readinessScore, predictedUsefulProbability: readiness.predictedUsefulProbability, strongSignals: readiness.strongSignals, readinessReasons: readiness.readinessReasons, exclusionReasons: readiness.exclusionReasons },
    }]);
    expect(row.events.map((event) => ({ eventType: event.eventType, actorId: event.actorId, idempotencyKey: event.idempotencyKey, payload: event.payload }))).toEqual([{
      eventType: "batch_approved", actorId: w.user.id, idempotencyKey: null,
      payload: { type: "HTTP_ENRICHMENT_ONLY", source, selectionPreviewHash: input.selectionPreviewHash, candidatePlan: plan, approvedDomains: [w.domain], approvalHash, maxHttpRequests: 8, maxBatchUsd: input.maxBatchUsd, concurrency: 1, expectedUsefulEnrichments: readiness.predictedUsefulProbability },
    }]);
  }

  it("HOLDS: the ordinary PREPARE_ADAPTER path (reobservation: undefined) writes every column, site row and event byte-identically to 874abba", async () => {
    await expectOrdinaryRow(await world("bytesprepare"), "prepare");
  }, 30_000);

  it("HOLDS: the ordinary READONLY_RESEARCH path writes every column, site row and event byte-identically to 874abba", async () => {
    await expectOrdinaryRow(await world("bytesreadonly"), "readonly");
  }, 30_000);

  /* ------------------------------------- R3 · contract §7 (candidate patch) ------------------------------------- */

  it("R3 HOLDS (§7 quiet boundary, API clock): a newest write 15 min + 3 s old is admitted; 15 min - 5 s old is 409 prior_not_quiet with nothing written", async () => {
    const quiet = await world("edgequiet");
    const quietPrior = await stoppedPrior(quiet);
    await settleQuietly(prisma, quietPrior.id, QUIET_MS + 3_000);
    expect((await outcome(quiet.reobserve(quietPrior.id))).status).toBe("resolved");
    const loud = await world("edgeloud");
    const loudPrior = await stoppedPrior(loud);
    await settleQuietly(prisma, loudPrior.id, QUIET_MS - 5_000);
    const before = await r3Snapshot(loud.site.id);
    expect(await outcome(loud.reobserve(loudPrior.id))).toEqual({ status: 409, code: "factory_reobservation_prior_not_quiet" });
    expect(await r3Snapshot(loud.site.id)).toEqual(before);
  }, 30_000);

  it("R3 HOLDS (§7 quiet boundary, exact ms with a frozen API clock): a newest write exactly 15 min old is admitted, 1 ms younger is 409 prior_not_quiet", async () => {
    const exact = await world("exactms");
    const exactPrior = await stoppedPrior(exact);
    const young = await world("youngms");
    const youngPrior = await stoppedPrior(young);
    const now = new Date(Math.floor(Date.now() / 1_000) * 1_000);
    await settleAt(prisma, exactPrior.id, new Date(now.getTime() - QUIET_MS));
    await settleAt(prisma, youngPrior.id, new Date(now.getTime() - QUIET_MS + 1));
    vi.useFakeTimers({ toFake: ["Date"], now });
    let admitted: Awaited<ReturnType<typeof outcome>>; let refused: Awaited<ReturnType<typeof outcome>>;
    try {
      admitted = await outcome(exact.reobserve(exactPrior.id));
      refused = await outcome(young.reobserve(youngPrior.id));
    } finally { vi.useRealTimers(); }
    expect(admitted.status).toBe("resolved");
    expect(refused).toEqual({ status: 409, code: "factory_reobservation_prior_not_quiet" });
  }, 30_000);

  type WriteSource = "stopRequestedAt" | "finishedAt" | "site startedAt" | "site finishedAt" | "a newer batch event" | "a newer cost event";
  async function writeAt(w: World, priorId: string, source: WriteSource, at: Date) {
    if (source === "stopRequestedAt") await prisma.adapterFactoryBatch.update({ where: { id: priorId }, data: { stopRequestedAt: at } });
    if (source === "finishedAt") await prisma.adapterFactoryBatch.update({ where: { id: priorId }, data: { finishedAt: at } });
    if (source === "site startedAt") await prisma.adapterFactoryBatchSite.updateMany({ where: { batchId: priorId }, data: { startedAt: at } });
    if (source === "site finishedAt") await prisma.adapterFactoryBatchSite.updateMany({ where: { batchId: priorId }, data: { finishedAt: at } });
    if (source === "a newer batch event") await prisma.adapterFactoryBatchEvent.create({ data: { batchId: priorId, eventType: "site_finished", payload: { siteId: w.site.id, late: true }, createdAt: at } });
    if (source === "a newer cost event") await prisma.adapterFactoryCostEvent.create({ data: { siteId: w.site.id, batchId: priorId, stage: "http_enrichment", provider: "anonymous_http", httpRequests: 1, amountUsd: .001, kind: "actual", idempotencyKey: `r3-late-cost-${randomUUID()}`, occurredAt: at } });
  }
  const writeSources: WriteSource[] = ["stopRequestedAt", "finishedAt", "site startedAt", "site finishedAt", "a newer batch event", "a newer cost event"];

  it.each(writeSources)("R3 HOLDS (§7 which writes count): a quiet prior with only its %s written 14 min ago (after the STOP) is 409 prior_not_quiet with nothing written", async (source) => {
    const w = await world("onewrite");
    const prior = await stoppedPrior(w);
    await writeAt(w, prior.id, source, new Date(Date.now() - 14 * 60_000));
    const before = await r3Snapshot(w.site.id);
    expect(await outcome(w.reobserve(prior.id))).toEqual({ status: 409, code: "factory_reobservation_prior_not_quiet" });
    expect(await r3Snapshot(w.site.id)).toEqual(before);
  }, 30_000);

  it.each(writeSources)("R3 HOLDS (§7 future write): a quiet prior with its %s one hour in the future is 409 prior_not_quiet with nothing written", async (source) => {
    const w = await world("future");
    const prior = await stoppedPrior(w);
    await writeAt(w, prior.id, source, new Date(Date.now() + 3_600_000));
    const before = await r3Snapshot(w.site.id);
    expect(await outcome(w.reobserve(prior.id))).toEqual({ status: 409, code: "factory_reobservation_prior_not_quiet" });
    expect(await r3Snapshot(w.site.id)).toEqual(before);
  }, 30_000);

  it("R3 GAP (documents, §7 F2 covers AI_INVALID only): an undelivered successor that never ran is stopped by delivery exhaustion and overwrites the site's DEGRADED factory status with ENRICHMENT_INSUFFICIENT; the one successor is spent", async () => {
    const w = await world("undelivered");
    await prisma.adapterFactoryCandidate.create({ data: { siteId: w.site.id, status: "DEGRADED" } });
    const prior = await stoppedPrior(w);
    const successor = await w.reobserve(prior.id);
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      await prisma.adapterFactoryBatchEvent.create({ data: { idempotencyKey: `factory:http-delivery:${successor.id}:${attempt}`, batchId: successor.id, eventType: "worker_delivery_enqueued", payload: { attempt, maxAttempts: 3 } } });
    }
    w.queue.adapterFactoryWorkJobState.mockResolvedValue("failed");
    await (w.lab as unknown as { recoverDelivery(id: string, stop: boolean): Promise<number> }).recoverDelivery(successor.id, true);
    expect((await prisma.adapterFactoryBatch.findUniqueOrThrow({ where: { id: successor.id } })).status).toBe("stopped");
    expect(w.enrichment.service.enrich).not.toHaveBeenCalled();
    expect((await factoryCandidate(w.site.id))?.status).toBe("ENRICHMENT_INSUFFICIENT");
    await expect(w.reobserve(prior.id)).resolves.toMatchObject({ id: successor.id, status: "stopped" });
  }, 30_000);

  it("R3 HOLDS (§7 F3 under concurrency): a request scoped to another site racing the real request never gets or creates the successor (4 rounds)", async () => {
    for (let round = 0; round < 4; round += 1) {
      const w = await world(`scoperace${round}`);
      const prior = await stoppedPrior(w);
      const elsewhere = await prisma.site.create({ data: { domain: `race-elsewhere-${w.s}.reobservation-r2.example.test`, url: `https://race-elsewhere-${w.s}.reobservation-r2.example.test/`, status: "candidate", automationAllowed: true } });
      const [own, other] = await Promise.allSettled([w.reobserve(prior.id, { client: 0 }), w.reobserve(prior.id, { client: 1, siteId: elsewhere.id })]);
      expect(own.status).toBe("fulfilled");
      expect(["409:factory_reobservation_prior_invalid", "409:factory_reobservation_conflict"]).toContain(settledView(other as PromiseSettledResult<{ id: string }>));
      expect(await successorsOf(w.site.id)).toHaveLength(1);
      expect(await batchesOfSite(elsewhere.id)).toEqual([]);
    }
  }, 60_000);

  /** Each case prepares its state and returns the request as a thunk, run after the "nothing written" snapshot. */
  type OrderCase = [string, string, (w: World) => Promise<() => Promise<unknown>>];
  const refusalOrder: OrderCase[] = [
    ["prior_invalid before prior_not_quiet (a just-stopped prior whose site is still running)", "409:factory_reobservation_prior_invalid", async (w) => {
      const created = await w.factory.createHttpBatch(await w.request(), w.operator);
      await prisma.adapterFactoryBatch.update({ where: { id: created.id }, data: { status: "running", startedAt: new Date() } });
      await prisma.adapterFactoryBatchSite.updateMany({ where: { batchId: created.id }, data: { status: "running" } });
      await w.factory.stopHttpBatch(created.id, w.operator);
      await prisma.adapterFactoryBatchSite.updateMany({ where: { batchId: created.id }, data: { status: "running" } });
      return () => w.reobserve(created.id);
    }],
    ["prior_not_quiet before site_busy (a re-STOP just now, another approved batch on the site)", "409:factory_reobservation_prior_not_quiet", async (w) => {
      const prior = await stoppedPrior(w);
      await readonlyBatch(w);
      await w.factory.stopHttpBatch(prior.id, w.operator);
      return () => w.reobserve(prior.id);
    }],
    ["prior_not_quiet before site_not_enrichable (a re-STOP just now, factory REJECTED)", "409:factory_reobservation_prior_not_quiet", async (w) => {
      const prior = await stoppedPrior(w);
      await prisma.adapterFactoryCandidate.create({ data: { siteId: w.site.id, status: "REJECTED" } });
      await w.factory.stopHttpBatch(prior.id, w.operator);
      return () => w.reobserve(prior.id);
    }],
    ["site_busy before site_not_enrichable (quiet prior, another approved batch, factory REJECTED)", "409:factory_reobservation_site_busy", async (w) => {
      const prior = await stoppedPrior(w);
      await readonlyBatch(w);
      await prisma.adapterFactoryCandidate.create({ data: { siteId: w.site.id, status: "REJECTED" } });
      return () => w.reobserve(prior.id);
    }],
    ["plan_invalid before every locked refusal (two AI attempts, a just-stopped prior, factory REJECTED)", "400:factory_reobservation_plan_invalid", async (w) => {
      const prior = await stoppedPrior(w);
      await prisma.adapterFactoryCandidate.create({ data: { siteId: w.site.id, status: "REJECTED" } });
      await w.factory.stopHttpBatch(prior.id, w.operator);
      const preview = await w.factory.previewCandidatePreparation({ siteIds: [w.site.id], concurrency: 1, maxAiAttemptsPerSite: 2 });
      return () => w.factory.createHttpBatch({ siteIds: [w.site.id], concurrency: 1, maxBatchUsd: preview.limits.maxBatchUsd, selectionPreviewHash: preview.researchPreviewHash, candidatePlan: preview.candidatePlan!, reobservation: { supersedesBatchId: prior.id, reason: R2_REASON } } as never, w.operator);
    }],
    ["actor_required before every locked refusal (no operator id, no such prior)", "400:factory_reobservation_actor_required", async (w) => {
      const input = await w.request();
      return () => w.factory.createHttpBatch({ ...input, reobservation: { supersedesBatchId: "nonexistentpriorbatch0000", reason: R2_REASON } } as never, { email: "autonomous@veriflow.local" });
    }],
  ];

  it.each(refusalOrder)("R3 HOLDS (§7 order of refusals): %s", async (_title, expected, attempt) => {
    const w = await world("order");
    const send = await attempt(w);
    const before = await r3Snapshot(w.site.id);
    const result = await outcome(send());
    expect(`${result.status}:${(result as { code?: string }).code}`).toBe(expected);
    expect(await r3Snapshot(w.site.id)).toEqual(before);
  }, 30_000);

  it("R3 HOLDS (§7 identical retry precedes every locked refusal): after a re-STOP, a busy site and a REJECTED factory row, the identical request still returns the successor and writes nothing", async () => {
    const w = await world("retryfirst");
    const prior = await stoppedPrior(w);
    const successor = await w.reobserve(prior.id);
    await w.factory.stopHttpBatch(prior.id, w.operator);
    await readonlyBatch(w);
    await prisma.adapterFactoryCandidate.upsert({ where: { siteId: w.site.id }, create: { siteId: w.site.id, status: "REJECTED" }, update: { status: "REJECTED" } });
    const before = await r3Snapshot(w.site.id);
    await expect(w.reobserve(prior.id)).resolves.toMatchObject({ id: successor.id });
    expect(await r3Snapshot(w.site.id)).toEqual(before);
  }, 30_000);

  it("R3 HOLDS (§7 F4): after the successor ran, the old previewHash fails first with SITE_LABORATORY_PREVIEW_CONFIRMATION_INVALID; a fresh preview with the same reobservation returns the same successor through SiteLaboratoryService.start", async () => {
    const w = await world("f4");
    const prior = await stoppedPrior(w);
    vi.spyOn(w.lab, "recoverApprovedResearchDeliveries").mockResolvedValue(0);
    const user = { sub: w.user.id, email: w.user.email } as never;
    const body = (preview: { previewHash: string; limits: { maxBatchUsd: number } }) => ({ kind: "PREPARE_ADAPTER", siteIds: [w.site.id], maxBatchUsd: preview.limits.maxBatchUsd, concurrency: 1, previewHash: preview.previewHash, maxAiAttemptsPerSite: 1, reobservation: { supersedesBatchId: prior.id, reason: R2_REASON } });
    const first = await w.factory.previewCandidatePreparation({ siteIds: [w.site.id], concurrency: 1, maxAiAttemptsPerSite: 1 });
    const started = await w.lab.start(body(first), user);
    expect(started).toMatchObject({ kind: "FACTORY_BATCH", status: "queued" });
    expect(started.id).not.toBe(prior.id);
    await w.lifecycle.service.processBatchFromWorker(started.id);
    expect(await outcome(w.lab.start(body(first), user))).toEqual({ status: 400, code: "SITE_LABORATORY_PREVIEW_CONFIRMATION_INVALID" });
    const second = await w.factory.previewCandidatePreparation({ siteIds: [w.site.id], concurrency: 1, maxAiAttemptsPerSite: 1 });
    expect(second.previewHash).not.toBe(first.previewHash);
    await expect(w.lab.start(body(second), user)).resolves.toEqual({ id: started.id, kind: "FACTORY_BATCH", status: "completed" });
    expect((await successorsOf(w.site.id)).map((batch) => batch.id)).toEqual([started.id]);
  }, 30_000);

  it("R3 HOLDS (ordinary path ignores §7): the identical ordinary request for a just-stopped prior on a REJECTED, busy site still replays the prior and writes nothing", async () => {
    const w = await world("ordinaryignores");
    const created = await w.factory.createHttpBatch(await w.request(), w.operator);
    await w.factory.stopHttpBatch(created.id, w.operator);
    await readonlyBatch(w);
    await prisma.adapterFactoryCandidate.create({ data: { siteId: w.site.id, status: "REJECTED" } });
    const before = await r3Snapshot(w.site.id);
    await expect(w.factory.createHttpBatch(await w.request(), w.operator)).resolves.toMatchObject({ id: created.id });
    expect(await r3Snapshot(w.site.id)).toEqual(before);
  }, 30_000);

  /** Persists a realistic quiet stopped prior created under an explicit candidatePipelineVersion (with its own recomputed
   * plan previewHash and HTTP_ENRICHMENT_ONLY approvalHash), exactly as a batch created by that build appears in PostgreSQL. */
  async function stoppedPriorForPromptVersion(w: World, candidatePipelineVersion: string) {
    const prior = await stoppedPrior(w);
    if (candidatePipelineVersion === AI_ADAPTER_CANDIDATE_PROMPT_VERSION) return prior;
    const req = await w.request(1);
    const versionedPlan = createSiteLaboratoryCandidatePlan({
      researchPreviewHash: req.candidatePlan.researchPreviewHash,
      materializerVersion: req.candidatePlan.materializerVersion,
      candidatePipelineVersion,
      siteIds: req.candidatePlan.siteIds,
      maxAttemptsPerSite: req.candidatePlan.maxAttemptsPerSite,
      maxAiCalls: req.candidatePlan.maxAiCalls,
      maxAiUsd: req.candidatePlan.maxAiUsd,
    });
    const approvalHash = legacyStableHash({
      type: "HTTP_ENRICHMENT_ONLY",
      source: SITE_LABORATORY_PREPARATION_SOURCE,
      selectionPreviewHash: req.selectionPreviewHash,
      candidatePlan: versionedPlan,
      sites: [w.domain],
      maxHttpRequests: 8,
      maxBatchUsd: req.maxBatchUsd,
      concurrency: 1,
      timeout: 8_000,
      retries: 1,
    });
    const filters = { ...(prior.filters as Row), candidatePlan: versionedPlan };
    const preview = { ...(prior.preview as Row), candidatePlan: versionedPlan };
    await prisma.adapterFactoryBatch.update({
      where: { id: prior.id },
      data: { approvalHash, idempotencyKey: `factory:http-batch:${approvalHash}`, filters, preview },
    });
    await settleQuietly(prisma, prior.id);
    return prisma.adapterFactoryBatch.findUniqueOrThrow({ where: { id: prior.id } });
  }

  it("reobservation prior promptVersion gate (1/3): accepts a v13 prior on real PostgreSQL, publishes its manifest, calls no model and performs no promotion", async () => {
    const w = await world("gap2v13");
    const prior = await stoppedPriorForPromptVersion(w, "accepted-evidence-vnext-candidate-v13");
    expect(((prior.filters as Row).candidatePlan as Row).candidatePipelineVersion).toBe("accepted-evidence-vnext-candidate-v13");
    const draftsBefore = await prisma.vNextAdapterCandidateDraft.findMany({ where: { siteId: w.site.id } });
    const successor = await w.reobserve(prior.id);
    expect(successor.id).not.toBe(prior.id);
    const stored = await prisma.adapterFactoryBatch.findUniqueOrThrow({ where: { id: successor.id } });
    expect(((stored.filters as Row).reobservation as Row).originalApprovalHash).toBe(prior.approvalHash);
    await w.lifecycle.service.processBatchFromWorker(successor.id);
    expect((await prisma.adapterFactoryBatch.findUniqueOrThrow({ where: { id: successor.id } })).status).toBe("completed");
    expect(await eventsOf(successor.id, "reobservation_manifest_ready")).toHaveLength(1);
    expect(w.lifecycle.manifests.create).toHaveBeenCalledTimes(1);
    expect(w.lifecycle.candidates.create).not.toHaveBeenCalled();
    expect(await prisma.adapterFactoryCostEvent.findMany({ where: { batchId: successor.id, stage: "ai_draft" } })).toEqual([]);
    expect(await prisma.vNextAdapterCandidateDraft.findMany({ where: { siteId: w.site.id } })).toEqual(draftsBefore);
  }, 30_000);

  it("reobservation prior promptVersion gate (2/3): accepts a served v14 (accepted-evidence-vnext-candidate-v14) prior on real PostgreSQL, publishes its manifest, calls no model, performs no promotion, and replays idempotently", async () => {
    const w = await world("gap2v14");
    const prior = await stoppedPriorForPromptVersion(w, "accepted-evidence-vnext-candidate-v14");
    expect(((prior.filters as Row).candidatePlan as Row).candidatePipelineVersion).toBe("accepted-evidence-vnext-candidate-v14");
    const draftsBefore = await prisma.vNextAdapterCandidateDraft.findMany({ where: { siteId: w.site.id } });
    const successor = await w.reobserve(prior.id);
    expect(successor.id).not.toBe(prior.id);
    const stored = await prisma.adapterFactoryBatch.findUniqueOrThrow({ where: { id: successor.id } });
    expect(((stored.filters as Row).reobservation as Row).originalApprovalHash).toBe(prior.approvalHash);
    await w.lifecycle.service.processBatchFromWorker(successor.id);
    expect((await prisma.adapterFactoryBatch.findUniqueOrThrow({ where: { id: successor.id } })).status).toBe("completed");
    expect(await eventsOf(successor.id, "reobservation_manifest_ready")).toHaveLength(1);
    expect(w.lifecycle.manifests.create).toHaveBeenCalledTimes(1);
    expect(w.lifecycle.candidates.create).not.toHaveBeenCalled();
    expect(await prisma.adapterFactoryCostEvent.findMany({ where: { batchId: successor.id, stage: "ai_draft" } })).toEqual([]);
    expect(await prisma.vNextAdapterCandidateDraft.findMany({ where: { siteId: w.site.id } })).toEqual(draftsBefore);
    await expect(w.reobserve(prior.id)).resolves.toMatchObject({ id: successor.id, status: "completed" });
    expect(await successorsOf(w.site.id)).toHaveLength(1);
  }, 30_000);

  it("reobservation prior promptVersion gate (3/3): refuses a v12 (accepted-evidence-vnext-candidate-v12) prior on real PostgreSQL with 409 factory_reobservation_prior_invalid and writes nothing", async () => {
    const w = await world("gap2v12");
    const prior = await stoppedPriorForPromptVersion(w, "accepted-evidence-vnext-candidate-v12");
    expect(((prior.filters as Row).candidatePlan as Row).candidatePipelineVersion).toBe("accepted-evidence-vnext-candidate-v12");
    const before = await r3Snapshot(w.site.id);
    expect(await outcome(w.reobserve(prior.id))).toEqual({ status: 409, code: "factory_reobservation_prior_invalid" });
    expect(await r3Snapshot(w.site.id)).toEqual(before);
    expect(w.lifecycle.candidates.create).not.toHaveBeenCalled();
  }, 30_000);

  /* ---- E5: negative cases of the v14 read-compat prior (served prompt scope). Each is refused with the same code and writes nothing. ---- */
  const refusedAndUntouched = async (w: World, priorId: string, options: Parameters<World["reobserve"]>[1] = {}) => {
    const before = await r3Snapshot(w.site.id);
    expect(await outcome(w.reobserve(priorId, options))).toEqual({ status: 409, code: "factory_reobservation_prior_invalid" });
    expect(await r3Snapshot(w.site.id)).toEqual(before);
    expect(await successorsOf(w.site.id)).toEqual([]);
    expect(w.lifecycle.candidates.create).not.toHaveBeenCalled();
  };

  it("reobservation v14 prior negative (1/4): a v14 prior of ANOTHER scope (different recomputed scope of the same site) is refused with 409 factory_reobservation_prior_invalid and writes nothing", async () => {
    const w = await world("gap2v14scope");
    const prior = await stoppedPriorForPromptVersion(w, "accepted-evidence-vnext-candidate-v14");
    expect(((prior.filters as Row).candidatePlan as Row).candidatePipelineVersion).toBe("accepted-evidence-vnext-candidate-v14");
    await refusedAndUntouched(w, prior.id, { concurrency: 2 });
    // Control: the same v14 prior under ITS OWN scope is accepted (promptVersion gate 2/3), so the refusal above is the scope.
    await expect(w.reobserve(prior.id)).resolves.toMatchObject({ status: "approved" });
  }, 30_000);

  it("reobservation v14 prior negative (2/4): a v14 prior whose stored approvalHash was tampered is refused with 409 factory_reobservation_prior_invalid and writes nothing", async () => {
    const w = await world("gap2v14hash");
    const prior = await stoppedPriorForPromptVersion(w, "accepted-evidence-vnext-candidate-v14");
    const tamperedHash = "f".repeat(64);
    await prisma.adapterFactoryBatch.update({ where: { id: prior.id }, data: { approvalHash: tamperedHash, idempotencyKey: `factory:http-batch:${tamperedHash}` } });
    await refusedAndUntouched(w, prior.id);
  }, 30_000);

  it("reobservation v14 prior negative (3/4): a v14 prior whose stored plan was tampered (approvalHash untouched) is refused with 409 factory_reobservation_prior_invalid and writes nothing", async () => {
    const w = await world("gap2v14plan");
    const prior = await stoppedPriorForPromptVersion(w, "accepted-evidence-vnext-candidate-v14");
    const plan = (prior.filters as Row).candidatePlan as Row;
    await prisma.adapterFactoryBatch.update({ where: { id: prior.id }, data: { filters: { ...(prior.filters as Row), candidatePlan: { ...plan, maxAiUsd: Number(plan.maxAiUsd) + 1 } } as never } });
    const tampered = await prisma.adapterFactoryBatch.findUniqueOrThrow({ where: { id: prior.id } });
    expect(tampered.approvalHash).toBe(prior.approvalHash);
    expect(((tampered.filters as Row).candidatePlan as Row).maxAiUsd).not.toBe(plan.maxAiUsd);
    await refusedAndUntouched(w, prior.id);
  }, 30_000);

  it("reobservation v14 prior negative (4/4): a prior of a non-listed version (accepted-evidence-vnext-candidate-v15, built exactly like a v14 one) is refused with 409 factory_reobservation_prior_invalid and writes nothing", async () => {
    const w = await world("gap2v15");
    const prior = await stoppedPriorForPromptVersion(w, "accepted-evidence-vnext-candidate-v15");
    expect(((prior.filters as Row).candidatePlan as Row).candidatePipelineVersion).toBe("accepted-evidence-vnext-candidate-v15");
    await refusedAndUntouched(w, prior.id);
  }, 30_000);
});
