import { PrismaClient } from "../api/node_modules/@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { classifyShortCodeOccurrences, scanDatabaseShortCode } from "./support/email-confirmation/leak-scan";
import { settledEventId, validateRecordedPlan } from "../api/src/platform/placement-fulfillment-durable-internal";
import { computeStructuredPageStateHashes, type StructuredPageState } from "../api/node_modules/@veriflow/shared";
import { AuditService } from "../api/src/common/audit.service";
import { PlatformRunService } from "../api/src/platform/platform-run.service";
import { createSiteEvidencePackage } from "../api/src/platform/platform-research-batch-evidence";

// Retained independent-review producer counterexamples. A canonical-looking position without its source proof
// is deliberately a negative control; the native proof calibration lives in native-event-provenance.test.ts.
const databaseUrl = process.env.EMAIL_VERIFICATION_OTP_REVIEW_DATABASE_URL;
const suite = databaseUrl ? describe : describe.skip;
const CODE = "9357";
suite("whole-column short-code source controls", () => {
  const prisma = new PrismaClient({ datasourceUrl: databaseUrl });
  beforeAll(async () => {
    await prisma.$connect();
    await prisma.$executeRawUnsafe('CREATE TABLE "OtpReviewPositiveControl" (payload jsonb NOT NULL)');
  });
  afterAll(async () => { await prisma.$disconnect(); });
  it("does not silently discard a raw column match in an unknown JSON object key", async () => {
    await prisma.$executeRawUnsafe('DELETE FROM "OtpReviewPositiveControl"');
    await prisma.$executeRawUnsafe('INSERT INTO "OtpReviewPositiveControl" (payload) VALUES ($1::jsonb)', JSON.stringify({ nested: { ["code-" + CODE]: "ordinary" } }));
    const scan = await scanDatabaseShortCode(prisma, CODE);
    expect(scan.rawMatchingRows).toBe(1);
    expect(scan.classifiedHashes.length).toBe(0);
    expect(scan.findings.length).toBe(1);
  });
  it("retains positive detection for unknown nested text and hash-looking cookie values", async () => {
    await prisma.$executeRawUnsafe('DELETE FROM "OtpReviewPositiveControl"');
    await prisma.$executeRawUnsafe('INSERT INTO "OtpReviewPositiveControl" (payload) VALUES ($1::jsonb)', JSON.stringify({ nested: { text: CODE }, cookies: [{ value: "sha256:" + "a".repeat(30) + CODE + "b".repeat(30) }] }));
    const scan = await scanDatabaseShortCode(prisma, CODE);
    expect(scan.rawMatchingRows).toBe(1);
    expect(scan.findings.length).toBe(1);
  });
  it("classifies an event id produced by the exact frozen source function at its enabled source path", () => {
    // This is a conditioned hash-oracle calibration, not an OTP completion trial or fixture/token resampling.
    // The specimen is computed by the real event-id function before selecting a decimal substring from that hash.
    const event = settledEventId("otp-review-fixed-work-121");
    const code = /\d{4}/u.exec(event)?.[0];
    expect(typeof code).toBe("string");
    const found = classifyShortCodeOccurrences(event, code!, "id", "root", "PlatformRunEvent.id");
    expect(found.leaks.length).toBe(0);
    expect(found.hashes.length).toBe(1);
  });
  it("detects a matching caller payload persisted by the real generic event writer on PostgreSQL", async () => {
    await prisma.$executeRawUnsafe('DELETE FROM "OtpReviewPositiveControl"');
    const service = new PlatformRunService(prisma as never, { assertPipelineEnabled() {} } as never);
    const run = await service.createRun({ idempotencyKey: "otp-review-generic-event" });
    const leaf = "sha256:" + "a".repeat(30) + CODE + "b".repeat(30);
    const row = await service.appendEvent({ id: run.id, expectedVersion: run.version, stage: "review", eventType: "review-generic", payload: { hashes: { semanticStateHash: leaf } } });
    expect((row.payload as any).hashes.semanticStateHash === leaf).toBe(true);
    const scan = await scanDatabaseShortCode(prisma, CODE);
    expect(scan.rawMatchingRows > 0).toBe(true);
    expect(scan.findings.some(item => item.surface === "db:PlatformRunEvent.payload")).toBe(true);
  });
});

describe("exact-path scanner source boundaries", () => {
  it("does not exempt canonical-looking hash keys under an unknown nested root", () => {
    const hash = "sha256:" + "a".repeat(30) + CODE + "b".repeat(30);
    const allowed = classifyShortCodeOccurrences({ controls: [{ labelHash: hash }] }, CODE, "", "root", "PlatformRunEvent.payload");
    // A canonical-looking location alone is no longer producer proof.
    expect(allowed.hashes.length).toBe(0);
    expect(allowed.leaks.length).toBe(1);
    const unknown = classifyShortCodeOccurrences({ nested: { root: { controls: [{ labelHash: hash }] } } }, CODE, "", "root", "PlatformRunEvent.payload");
    expect(unknown.leaks.length).toBe(1);
    expect(unknown.hashes.length).toBe(0);
  });
  it("keeps a typed but opaque model-plan identifier UNKNOWN rather than guessing it was computed", () => {
    const body: Omit<StructuredPageState, "hashes"> = {
      schemaVersion: "structured-page-state/v1", observationId: "review-observation", capturedAt: "2026-10-27T12:00:00.000Z",
      site: { siteId: "review-site", canonicalHost: "review.test", location: { scheme: "https", origin: "https://review.test", path: "/register", pathClass: "REGISTER", queryKeys: [] } },
      stage: "REGISTERING", page: { kind: "REGISTRATION", frameworkHints: [], dialogs: [] },
      session: { contextGeneration: 1, mode: "ANONYMOUS", credentialPath: "NONE", auth: "UNPROVEN", emailVerification: "NOT_REQUIRED" },
      surfaces: [], controls: [], actions: [], blockers: [],
      progress: { businessCheckpoint: "REGISTRATION_PREFILL_READY", completedSemanticActions: [], failedTransitionIds: [], materialTransition: false, registrationSubmitOutcome: "NOT_ATTEMPTED", placementPersistence: "NOT_STARTED" }, evidence: [],
    };
    const state = { ...body, hashes: computeStructuredPageStateHashes(body, null) };
    const leaf = "plan:" + "a".repeat(30) + CODE + "b".repeat(30);
    const raw = { source: "AI" as const, metrics: { plannerCalls: 1, schemaRepairs: 0, inputTokens: 1, outputTokens: 1, costUsd: 0 }, plan: {
      schemaVersion: "typed-execution-plan/v1", planId: leaf, generation: 1, goal: "VERIFIED_PUBLIC", planType: "REGISTRATION",
      basedOn: { observationId: state.observationId, executionStateHash: state.hashes.executionStateHash, semanticStateHash: state.hashes.semanticStateHash },
      nodes: [{ nodeId: "review-stop", kind: "STOP", disposition: "UNSUPPORTED", evidenceRefs: [] }], edges: [], exits: [], limits: { maxNodes: 16, maxAiRepairs: 1, maxProviderRetries: 1 },
    } };
    const validated = validateRecordedPlan(raw as never, state);
    expect(validated.plan.planId === leaf).toBe(true);
    const scan = classifyShortCodeOccurrences({ schemaVersion: "adapter-research-plan/v1", planned: validated }, CODE, "", "root", "PlatformRunEvent.payload");
    expect(scan.leaks.length).toBe(1);
    expect(scan.hashes.length).toBe(0);
  });
  it("keeps candidate-looking data in generic audit metadata UNKNOWN without producer action/context proof", async () => {
    let captured: unknown;
    const prisma = { auditEvent: { create: async (input: any) => { captured = input.data.metadata; } } };
    const service = new AuditService(prisma as never, { markWritten() {} } as never);
    await service.write({ action: "review_generic_record", entity: "ReviewUnknown", metadata: { candidateRef: "adapter-candidate-draft:" + "a".repeat(30) + CODE + "b".repeat(30) } });
    const scan = classifyShortCodeOccurrences(captured, CODE, "", "root", "AuditEvent.metadata");
    expect(scan.leaks.length).toBe(1);
    expect(scan.hashes.length).toBe(0);
  });
  it("keeps the copied nested fact value UNKNOWN even when the outer fact hash was generated", () => {
    const leaf = "sha256:" + "a".repeat(30) + CODE + "b".repeat(30);
    const packaged = createSiteEvidencePackage({ domain: "review.test", resultId: null, terminalStatus: "EVIDENCE_READY", facts: [{ kind: "REVIEW_UNKNOWN", url: "https://review.test/register", value: { evidenceHash: leaf }, provenance: { mode: "http", sourceId: "review-source", observedAt: "2026-10-27T12:00:00.000Z" } }], visitedUrls: ["https://review.test/register"], redirects: [], counters: { httpRequests: 1, browserRequests: 0, browserContexts: 0 } });
    expect((packaged.facts[0]!.value as any).evidenceHash === leaf).toBe(true);
    const scan = classifyShortCodeOccurrences(packaged.facts, CODE, "", "root", "SiteEvidencePackage.facts");
    expect(scan.leaks.length).toBe(1);
  });
});
