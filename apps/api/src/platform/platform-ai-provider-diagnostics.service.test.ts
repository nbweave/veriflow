import { ConfigService } from "@nestjs/config";
import { describe, expect, it, vi } from "vitest";
import { PlatformAiProviderDiagnosticsService } from "./platform-ai-provider-diagnostics.service";

describe("provider diagnostics", () => {
  it("never issues a paid provider generation probe", async () => {
    const factory = { evidencePayloadDiagnostics: vi.fn(async (domain: string) => ({ domain, largestEvidenceTextBytes: 12 })), probeProvider: vi.fn() };
    const service = new PlatformAiProviderDiagnosticsService(new ConfigService({ OPENAI_API_BASE_URL: "https://api.openai.com/v1" }), factory as never);
    const result = await service.run({ phaseRunner: async () => ({ dns: { status: "error", durationMs: 1 }, tcp: { status: "error", durationMs: 0 }, tls: { status: "error", durationMs: 0 } }) });
    expect(factory.probeProvider).not.toHaveBeenCalled(); expect(result.providerGeneration).toMatchObject({ status: "not_performed", costUsd: 0 }); expect(result.safety).toMatchObject({ providerCalls: 0, adapterDraftWrites: 0, retries: 0 });
  });

  it("reports only payload sizes and never an evidence text value", async () => {
    const factory = { evidencePayloadDiagnostics: vi.fn(async (domain: string) => ({ domain, sanitizedInputBytes: 10, largestEvidenceTextBytes: 20 })), probeProvider: vi.fn() };
    const service = new PlatformAiProviderDiagnosticsService(new ConfigService({ OPENAI_API_BASE_URL: "https://api.openai.com/v1" }), factory as never);
    const result = await service.run({ phaseRunner: async () => ({ dns: { status: "ok", durationMs: 1 }, tcp: { status: "ok", durationMs: 1 }, tls: { status: "ok", durationMs: 1 } }) });
    expect(JSON.stringify(result)).not.toContain("evidence text"); expect(result.payloadPreflight).toHaveLength(2); expect(factory.probeProvider).not.toHaveBeenCalled();
  });
});
