import { describe, expect, it, vi } from "vitest";
import { runEvidenceRedraftCli } from "./platform-ai-evidence-cli";
import { PlatformAiAdapterFactory } from "./platform-ai-adapter-factory";
import { PlatformFlagsService } from "./platform-flags";

const preflight = (ready = true) => ({
  ready,
  providerReadiness: "READY_CONFIGURATION_ONLY" as const,
  models: { classifierModel: "cheap", adapterModel: "cheap", repairModel: "cheap" },
  currentAdapterDraftCount: 14,
  projectedCalls: 2,
  projectedMaximumCostUsd: .5,
  sites: [
    { domain: "pad-fixture-a.example", siteId: "paper", enrichmentId: "enrich-paper", contentHash: "a".repeat(64), evidenceCount: 16, idempotencyKey: "b".repeat(64), idempotencyExists: false, ready, blockers: ready ? [] : ["missing"] },
    { domain: "notepad-fixture-a.example", siteId: "note", enrichmentId: "enrich-note", contentHash: "c".repeat(64), evidenceCount: 49, idempotencyKey: "d".repeat(64), idempotencyExists: false, ready, blockers: ready ? [] : ["missing"] }
  ]
});

function harness(ready = true) {
  const stdout: string[] = []; const stderr: string[] = [];
  const factory = { preflightEvidenceRedraft: vi.fn(async () => preflight(ready)), createEvidenceBackedDraft: vi.fn() };
  const flags = { all: vi.fn(() => ({ AI_PROVIDER_ENABLED: true, AI_ADAPTER_DRAFTING: true, AI_ADAPTER_GENERATION: false, AI_ADAPTER_SANDBOX_TEST: false })) };
  const close = vi.fn(async () => undefined);
  return { stdout, stderr, factory, close, dependencies: { createApplicationContext: vi.fn(async () => ({ get: (token: unknown) => token === PlatformAiAdapterFactory ? factory : flags, close })), services: { factory: PlatformAiAdapterFactory, flags: PlatformFlagsService }, io: { stdout: (line: string) => stdout.push(line), stderr: (line: string) => stderr.push(line) }, moduleName: "AppModule", compiledEntrypoint: "/app/dist/scripts/platform-ai-evidence-pilot.js" } };
}

const sites = ["--site", "pad-fixture-a.example", "--site", "notepad-fixture-a.example"];

describe("evidence redraft CLI", () => {
  it("classifies a bootstrap failure without losing sanitized diagnostics", async () => {
    const test = harness(); test.dependencies.createApplicationContext = vi.fn(async () => { throw Object.assign(new Error("DATABASE_URL=postgres://secret"), { code: "P1001" }); });
    await expect(runEvidenceRedraftCli(sites, test.dependencies as never)).resolves.toBe(1);
    expect(test.stderr.join("\n")).toContain("CLI_BOOTSTRAP_ERROR");
    expect(test.stderr.join("\n")).toContain("P1001");
    expect(test.stderr.join("\n")).not.toContain("postgres://secret");
  });

  it("defaults to DB-only preflight with zero provider calls and zero draft writes", async () => {
    const test = harness(); const fetchSpy = vi.fn(); vi.stubGlobal("fetch", fetchSpy);
    await expect(runEvidenceRedraftCli(["--diagnostic", ...sites], test.dependencies as never)).resolves.toBe(0);
    expect(test.factory.createEvidenceBackedDraft).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(test.stdout.join("\n")).toContain("READY_CONFIGURATION_ONLY");
    expect(test.close).toHaveBeenCalledOnce();
  });

  it("allows a single approved domain only for DB-only preflight", async () => {
    const test = harness();
    await expect(runEvidenceRedraftCli(["--site", "pad-fixture-a.example"], test.dependencies as never)).resolves.toBe(0);
    expect(test.factory.preflightEvidenceRedraft).toHaveBeenCalledWith(["pad-fixture-a.example"], expect.any(Object));
    expect(test.factory.createEvidenceBackedDraft).not.toHaveBeenCalled();
  });

  it("requires the exact approved pair for explicit provider execution", async () => {
    const test = harness();
    await expect(runEvidenceRedraftCli(["--execute-ai", "--site", "pad-fixture-a.example"], test.dependencies as never)).resolves.toBe(1);
    expect(test.factory.preflightEvidenceRedraft).not.toHaveBeenCalled();
    expect(test.factory.createEvidenceBackedDraft).not.toHaveBeenCalled();
  });

  it("permits the explicit one-site provider gate only for pad-fixture-a.example", async () => {
    const test = harness(); test.factory.preflightEvidenceRedraft.mockResolvedValue({ ...preflight(), sites: [preflight().sites[0]!] }); test.factory.createEvidenceBackedDraft.mockResolvedValue({ id: "draft-paper", siteId: "paper", status: "needs_review", providerRequestId: "req-safe", providerDurationMs: 1, inputTokens: 1, outputTokens: 1, estimatedCostUsd: 0, evidenceCoverage: 1, finalConfidence: 1, proposedDsl: { actions: [] }, qualityMetrics: { sandboxEligible: false } });
    await expect(runEvidenceRedraftCli(["--execute-ai", "--single-site", "--site", "pad-fixture-a.example"], test.dependencies as never)).resolves.toBe(0);
    expect(test.factory.createEvidenceBackedDraft).toHaveBeenCalledTimes(1);
  });

  it("keeps the context open until the explicit provider operation settles", async () => {
    const test = harness(); const resolvers: Array<(value: object) => void> = [];
    test.factory.createEvidenceBackedDraft.mockImplementation(() => new Promise((done) => { resolvers.push(done); }));
    const running = runEvidenceRedraftCli(["--execute-ai", ...sites], test.dependencies as never);
    await vi.waitFor(() => expect(resolvers).toHaveLength(1)); expect(test.close).not.toHaveBeenCalled();
    resolvers[0]!({ id: "draft-paper", siteId: "paper", status: "needs_review", inputTokens: 1, outputTokens: 1, estimatedCostUsd: 0, evidenceCoverage: 1, finalConfidence: 1, proposedDsl: { actions: [] } });
    await vi.waitFor(() => expect(resolvers).toHaveLength(2));
    resolvers[1]!({ id: "draft-note", siteId: "note", status: "needs_review", inputTokens: 1, outputTokens: 1, estimatedCostUsd: 0, evidenceCoverage: 1, finalConfidence: 1, proposedDsl: { actions: [] } });
    await expect(running).resolves.toBe(0);
    expect(test.close).toHaveBeenCalledOnce();
  });

  it("redacts secrets and preserves sanitized provider request IDs", async () => {
    const test = harness(); test.factory.createEvidenceBackedDraft.mockRejectedValue(Object.assign(new Error("Authorization=sk-secret-value"), { category: "AUTH_FAILED", status: 401, requestId: "req_safe-1" }));
    await expect(runEvidenceRedraftCli(["--execute-ai", ...sites], test.dependencies as never)).resolves.toBe(1);
    const output = test.stdout.join("\n");
    expect(output).toContain("req_safe-1"); expect(output).toContain("AUTH_FAILED"); expect(output).not.toContain("sk-secret-value");
  });
});
