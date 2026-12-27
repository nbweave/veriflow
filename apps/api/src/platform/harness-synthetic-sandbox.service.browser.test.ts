import { ConfigService } from "@nestjs/config";
import { afterEach, describe, expect, it, vi } from "vitest";
import { evidenceCatalog, enrichmentFromAnonymousEvidence } from "./platform-ai-adapter-factory";
import { enrichmentHash, sanitizeReadonlyEnrichment } from "./platform-ai-draft-quality";
import { HARNESS_SYNTHETIC_REPAIR_PREVIEW_DRAFT_ID, HarnessSyntheticSyntheticSandboxError, HarnessSyntheticSyntheticSandboxService, buildHarnessSyntheticSyntheticCandidate } from "./harness-synthetic-sandbox.service";
import { startHarnessSyntheticSyntheticFixture, type HarnessSyntheticSyntheticFixture } from "./testing/harness-synthetic-fixture";
import type { AdapterAction } from "./platform-domain";

describe("pad-fixture-a.example synthetic local sandbox", () => {
  let fixture: HarnessSyntheticSyntheticFixture | undefined;
  afterEach(async () => fixture?.close());

  it("maps exactly four retained evidence-backed actions to localhost and persists a test-only pass", async () => {
    fixture = await startHarnessSyntheticSyntheticFixture();
    const source = sourceRecord(); const created = vi.fn(async ({ data }) => ({ id: "sandbox-result", ...data }));
    const service = new HarnessSyntheticSyntheticSandboxService(prismaFor(source, created) as never, localFlags() as never, new ConfigService({ PLATFORM_ARTIFACTS_DIR: "/tmp/veriflow-phase4d-test", AI_SYNTHETIC_SANDBOX_TIMEOUT_MS: "2000" }));
    const result = await service.run(fixture.baseUrl);
    expect(result.status).toBe("passed");
    expect(created).toHaveBeenCalledOnce();
    const actionResults = created.mock.calls[0][0].data.actionResults as { mappedActionCount: number; allowedHosts: string[]; syntheticAssertionEvidence: { evidenceSource: string }; noProductionAdapterCreated: boolean; noQueueJobCreated: boolean };
    expect(actionResults).toMatchObject({ mappedActionCount: 4, allowedHosts: ["127.0.0.1"], syntheticAssertionEvidence: { evidenceSource: "synthetic_fixture" }, noProductionAdapterCreated: true, noQueueJobCreated: true });
    expect(fixture.diagnostics()).toMatchObject({ submitAttempts: 1, dashboardReads: 1, externalRequests: 0 });
  });

  it("stops at the synthetic CAPTCHA marker before fill or submit", async () => {
    fixture = await startHarnessSyntheticSyntheticFixture(); const source = sourceRecord(); const created = vi.fn(async ({ data }) => ({ id: "sandbox-result", ...data }));
    const service = new HarnessSyntheticSyntheticSandboxService(prismaFor(source, created) as never, localFlags() as never, new ConfigService({ PLATFORM_ARTIFACTS_DIR: "/tmp/veriflow-phase4d-test", AI_SYNTHETIC_SANDBOX_TIMEOUT_MS: "2000" }));
    await expect(service.run(fixture.baseUrl, "captcha")).resolves.toMatchObject({ status: "blocked_human_gate" });
    expect(fixture.diagnostics()).toMatchObject({ submitAttempts: 0 });
  });

  it("classifies a changed local target as failed_selector", async () => {
    fixture = await startHarnessSyntheticSyntheticFixture(); const source = sourceRecord(); const created = vi.fn(async ({ data }) => ({ id: "sandbox-result", ...data }));
    const service = new HarnessSyntheticSyntheticSandboxService(prismaFor(source, created) as never, localFlags() as never, new ConfigService({ PLATFORM_ARTIFACTS_DIR: "/tmp/veriflow-phase4d-test", AI_SYNTHETIC_SANDBOX_TIMEOUT_MS: "2000" }));
    await expect(service.run(fixture.baseUrl, "changed_selector")).resolves.toMatchObject({ status: "failed_selector" });
    expect(fixture.diagnostics()).toMatchObject({ submitAttempts: 0 });
  });

  it("blocks real pad-fixture-a.example and any external fixture origin before database/browser access", async () => {
    const service = new HarnessSyntheticSyntheticSandboxService({ adapterDraft: { findUnique: vi.fn() } } as never, localFlags() as never, new ConfigService({}));
    await expect(service.run("https://pad-fixture-a.example")).rejects.toMatchObject({ code: "sandbox_requires_local_fixture" });
  });

  it("rejects unknown evidence hashes as a security boundary", () => {
    expect(() => buildHarnessSyntheticSyntheticCandidate({ ...candidateInput(), fixtureOrigin: "http://127.0.0.1:3999", dsl: { actions: fourActions(), actionEvidence: ["entry-hash", "unknown", "password-hash", "submit-hash"] } })).toThrow(HarnessSyntheticSyntheticSandboxError);
    expect(() => buildHarnessSyntheticSyntheticCandidate({ ...candidateInput(), fixtureOrigin: "https://pad-fixture-a.example", dsl: { actions: fourActions(), actionEvidence: ["entry-hash", "email-hash", "password-hash", "submit-hash"] } })).toThrow(HarnessSyntheticSyntheticSandboxError);
  });

  it("fails closed when sandbox flag is absent without reading a source draft", async () => {
    const findUnique = vi.fn(); const service = new HarnessSyntheticSyntheticSandboxService({ adapterDraft: { findUnique } } as never, { enabled: vi.fn(() => false) } as never, new ConfigService({}));
    await expect(service.run("http://127.0.0.1:3000")).rejects.toMatchObject({ code: "sandbox_flags_invalid" });
    expect(findUnique).not.toHaveBeenCalled();
  });
});

function localFlags() { return { enabled: vi.fn((name: string) => name === "AI_ADAPTER_SANDBOX_TEST") }; }
function fourActions(): AdapterAction[] { return [{ type: "goto", url: "https://pad-fixture-a.example/login" }, { type: "fill", target: { label: "Account email" }, valueFrom: "email" }, { type: "fill", target: { label: "Account password" }, valueFrom: "password" }, { type: "click", target: { role: "button", name: "Continue" } }]; }
function candidateInput() { return { sourceDraftId: HARNESS_SYNTHETIC_REPAIR_PREVIEW_DRAFT_ID, sourceEnrichmentId: "enrichment-1", entrypointEvidenceHashes: ["entry-hash"], targetEvidenceHashes: ["email-hash", "password-hash", "submit-hash"] }; }
function sourceRecord() {
  const row = { id: "enrichment-1", siteId: "site-paper", sourceUrl: "https://pad-fixture-a.example", observedAt: new Date("2026-08-03T00:00:00.000Z"), observedEntrypoints: { login: "https://pad-fixture-a.example/login" }, observedTargets: [{ label: "Account email", pageUrl: "https://pad-fixture-a.example/login", evidenceHash: "email-hash" }, { label: "Account password", pageUrl: "https://pad-fixture-a.example/login", evidenceHash: "password-hash" }, { role: "button", pageUrl: "https://pad-fixture-a.example/login", evidenceHash: "submit-hash", visibleText: "Continue" }], title: "", contentHash: "content-hash", blockedReason: null };
  const catalog = evidenceCatalog(sanitizeReadonlyEnrichment(enrichmentFromAnonymousEvidence(row, "pad-fixture-a.example"), "pad-fixture-a.example"), row.observedEntrypoints, "pad-fixture-a.example");
  return { row, draft: { id: HARNESS_SYNTHETIC_REPAIR_PREVIEW_DRAFT_ID, siteId: "site-paper", site: { id: "site-paper", domain: "pad-fixture-a.example" }, enrichmentHash: enrichmentHash(sanitizeReadonlyEnrichment(enrichmentFromAnonymousEvidence(row, "pad-fixture-a.example"), "pad-fixture-a.example")), proposedDsl: { actions: fourActions(), actionEvidence: [catalog.entrypoints[0].evidenceHash, "email-hash", "password-hash", "submit-hash"] } } };
}
function prismaFor(source: ReturnType<typeof sourceRecord>, create: ReturnType<typeof vi.fn>) { return { adapterDraft: { findUnique: vi.fn(async () => source.draft) }, anonymousSiteEnrichment: { findFirst: vi.fn(async () => source.row) }, adapterDraftSandboxResult: { create } }; }
