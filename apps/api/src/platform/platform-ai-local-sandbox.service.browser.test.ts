import { ConfigService } from "@nestjs/config";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PlatformAiLocalSandboxService } from "./platform-ai-local-sandbox.service";
import { startDeterministicCanaryFixture, type DeterministicCanaryFixture } from "./testing/deterministic-canary-fixture";

describe("PlatformAiLocalSandboxService", () => {
  let fixture: DeterministicCanaryFixture | undefined;
  afterEach(async () => fixture?.close());
  it("fails closed while the local-sandbox flag is false without reading a draft or opening a browser", async () => {
    const prisma = { adapterDraft: { findUnique: vi.fn() } };
    const service = new PlatformAiLocalSandboxService(prisma as never, { enabled: vi.fn(() => false) } as never, new ConfigService({}));
    await expect(service.run("draft-1", "http://127.0.0.1:3000")).rejects.toMatchObject({ message: "local_sandbox_disabled" });
    expect(prisma.adapterDraft.findUnique).not.toHaveBeenCalled();
  });

  it("rejects a production origin before database access or browser execution", async () => {
    const prisma = { adapterDraft: { findUnique: vi.fn() } };
    const flags = { enabled: vi.fn((name: string) => name === "AI_ADAPTER_SANDBOX_TEST") };
    const service = new PlatformAiLocalSandboxService(prisma as never, flags as never, new ConfigService({}));
    await expect(service.run("draft-1", "https://example.com")).rejects.toMatchObject({ message: "sandbox_requires_local_fixture" });
    expect(prisma.adapterDraft.findUnique).not.toHaveBeenCalled();
  });

  it("requires an explicit manual approval before a local browser can start", async () => {
    const prisma = { adapterDraft: { findUnique: vi.fn(async () => ({ id: "draft-1", status: "needs_review" })) } };
    const flags = { enabled: vi.fn((name: string) => name === "AI_ADAPTER_SANDBOX_TEST") };
    const service = new PlatformAiLocalSandboxService(prisma as never, flags as never, new ConfigService({}));
    await expect(service.run("draft-1", "http://127.0.0.1:3000")).rejects.toMatchObject({ message: "draft_not_manually_approved_for_local_sandbox" });
  });

  it("rejects a browser-sandbox request whose draft is not bound to that exact observation before opening a browser", async () => {
    const create = vi.fn(async ({ data }) => ({ id: "result-1", ...data })); const prisma = {
      adapterDraft: { findUnique: vi.fn(async () => ({ id: "draft-1", qualityMetrics: { source: { kind: "browser_observation", id: "other-observation" } } })) },
      browserSiteObservation: { findUnique: vi.fn(async () => ({ id: "obs-1" })) },
      adapterDraftSandboxResult: { create }
    };
    const flags = { enabled: vi.fn((name: string) => name === "AI_ADAPTER_SANDBOX_TEST") };
    const service = new PlatformAiLocalSandboxService(prisma as never, flags as never, new ConfigService({}));
    await expect(service.runBrowserObservationSynthetic("draft-1", "obs-1")).resolves.toMatchObject({ status: "blocked_security" });
    expect(create).toHaveBeenCalledOnce();
  });

  it("blocks before browser startup when the immutable catalog snapshot is missing", async () => {
    const create = vi.fn(async ({ data }) => ({ id: "result-1", ...data }));
    const contract = { id: "draft-1", domain: "fixture.example", version: 1, adapterType: "generated", policy: { automationAllowed: null, allowedHosts: ["fixture.example"], humanGates: [] }, capabilities: ["login"], entrypoints: { login: "https://fixture.example/login" }, auth: { kind: "password" }, flows: { loginProbe: { actions: [{ type: "goto", url: "https://fixture.example/login" }] } }, successAssertions: { registration: [], login: [], placement: [], publicPage: [] }, fingerprint: { registrationKind: "unknown", placementKind: "unknown", publicationKind: "unknown", detectedPaths: {}, formSignature: [], authMarkers: [], frameworkHints: [], networkHints: [] }, confidence: .5 };
    const prisma = { adapterDraft: { findUnique: vi.fn(async () => ({ id: "draft-1", proposedContract: contract, qualityMetrics: { source: { kind: "browser_observation", id: "obs-1" } }, evidenceCatalogSnapshots: [] })) }, adapterDraftSandboxResult: { create } };
    const flags = { enabled: vi.fn((name: string) => name === "AI_ADAPTER_SANDBOX_TEST") };
    const service = new PlatformAiLocalSandboxService(prisma as never, flags as never, new ConfigService({}));
    await expect(service.runBrowserObservationSynthetic("draft-1", "obs-1")).resolves.toMatchObject({ status: "blocked_security", actionResults: { reason: "catalog_snapshot_missing" } });
    expect(create).toHaveBeenCalledOnce();
  });

  it("executes only a reviewed local-fixture contract and persists no Adapter or queue record", async () => {
    fixture = await startDeterministicCanaryFixture();
    const host = new URL(fixture.baseUrl).hostname;
    const contract = { id: "ai-local-login", domain: host, version: 1, adapterType: "generated", policy: { automationAllowed: null, allowedHosts: [host], humanGates: [] }, capabilities: ["login"], entrypoints: { login: `${fixture.baseUrl}/login` }, auth: { kind: "password" }, flows: { loginProbe: { actions: [{ type: "goto", url: `${fixture.baseUrl}/login` }, { type: "assert", assertion: { kind: "element_visible", value: "Login", target: { role: "heading", name: "Login" } } }] } }, successAssertions: { registration: [], login: [], placement: [], publicPage: [] }, fingerprint: { registrationKind: "email_password", placementKind: "unknown", publicationKind: "unknown", detectedPaths: { login: "/login" }, formSignature: [], authMarkers: [], frameworkHints: [], networkHints: [] }, confidence: .9 };
    const create = vi.fn(async ({ data }) => ({ id: "sandbox-result", ...data }));
    const prisma = { adapterDraft: { findUnique: vi.fn(async () => ({ id: "draft-1", status: "approved_for_sandbox", proposedContract: contract, securityValidation: { valid: true } })) }, adapterDraftSandboxResult: { create } };
    const flags = { enabled: vi.fn((name: string) => name === "AI_ADAPTER_SANDBOX_TEST") };
    const service = new PlatformAiLocalSandboxService(prisma as never, flags as never, new ConfigService({ PLATFORM_ARTIFACTS_DIR: "/tmp/veriflow-artifacts-test" }));
    await expect(service.run("draft-1", fixture.baseUrl)).resolves.toMatchObject({ status: "passed" });
    expect(create).toHaveBeenCalledOnce();
  });
});
