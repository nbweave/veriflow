import { ConfigService } from "@nestjs/config";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { browserDraftCatalogSnapshot } from "./platform-ai-adapter-factory";
import { PlatformAiLocalSandboxService, browserFixtureTransitionPreflight, type ResolvedBrowserAction } from "./platform-ai-local-sandbox.service";

const hashes = ["a", "b", "c", "d", "e", "f"].map((value) => value.repeat(64));
const actions: ResolvedBrowserAction[] = [
  { action: { type: "goto", url: "https://notepad-fixture-a.example/login" }, evidenceHash: hashes[0]! },
  { action: { type: "goto", url: "https://notepad-fixture-a.example/" }, evidenceHash: hashes[1]! },
  { action: { type: "click", target: { text: "New Note" } }, evidenceHash: hashes[2]! },
  { action: { type: "fill", target: { placeholder: "Note Title" }, valueFrom: "displayName" }, evidenceHash: hashes[3]! },
  { action: { type: "click", target: { text: "Save" } }, evidenceHash: hashes[4]! }
];
const contract = { id: "browser-draft", domain: "notepad-fixture-a.example", version: 1, adapterType: "generated", policy: { automationAllowed: null, allowedHosts: ["notepad-fixture-a.example"], humanGates: [] }, capabilities: ["login"], entrypoints: { login: "https://notepad-fixture-a.example/login" }, auth: { kind: "password" }, flows: { loginProbe: { actions: actions.map((item) => item.action) } }, successAssertions: { registration: [], login: [], placement: [], publicPage: [] }, fingerprint: { registrationKind: "unknown", placementKind: "unknown", publicationKind: "unknown", detectedPaths: {}, formSignature: [], authMarkers: [], frameworkHints: [], networkHints: [] }, confidence: .9 };
const catalog = { entrypoints: [{ kind: "login" as const, url: "https://notepad-fixture-a.example/login", evidenceHash: hashes[0]! }, { kind: "placement" as const, url: "https://notepad-fixture-a.example/", evidenceHash: hashes[1]! }], targets: [{ target: "New Note", evidenceSource: "button_text" as const, evidenceText: "New Note", evidenceConfidence: 1, evidenceHash: hashes[2]! }, { target: "Note Title", evidenceSource: "placeholder" as const, evidenceText: "Note Title", evidenceConfidence: 1, evidenceHash: hashes[3]! }, { target: "Save", evidenceSource: "button_text" as const, evidenceText: "Save", evidenceConfidence: 1, evidenceHash: hashes[4]! }], allowedAssertions: [{ evidenceHash: hashes[5]!, evidenceClass: "success_message" as const }] };
const snapshot = browserDraftCatalogSnapshot({ sourceBrowserSiteObservationId: "obs-1", sourcePageObservationIds: ["page-1"], sourceCheckpointIds: ["checkpoint-1"], catalog });
const browserDraftRow = () => ({ id: "draft-1", proposedContract: contract, proposedDsl: { actionEvidence: hashes }, qualityMetrics: { source: { kind: "browser_observation", id: "obs-1" } }, evidenceCatalogSnapshots: [snapshot] });

describe("browser-evidence synthetic fixture transition", () => {
  const artifactDirs: string[] = [];
  afterEach(async () => { await Promise.all(artifactDirs.splice(0).map((directory) => rm(directory, { recursive: true, force: true }))); });

  it("maps New Note to a non-submit editor transition and Save to the only submit", () => {
    const result = browserFixtureTransitionPreflight(actions);
    expect(result).toMatchObject({ ok: true });
    if (!result.ok) return;
    expect(result.model.transitions[2]).toMatchObject({ role: "action", controlType: "button", transition: "open_editor", submitBehavior: "none", resultingView: "editor", targetAvailability: ["Note Title", "Save"] });
    expect(result.model.transitions[3]).toMatchObject({ role: "typed_field", resultingView: "editor" });
    expect(result.model.transitions[4]).toMatchObject({ role: "save", transition: "save", submitBehavior: "submit", resultingView: "success" });
  });

  it("fails closed before browser startup when the reviewed transition semantics are absent", () => {
    const invalid = actions.map((item) => ({ ...item })); invalid[2] = { ...invalid[2]!, action: { type: "click", target: { text: "Unknown" } } };
    expect(browserFixtureTransitionPreflight(invalid)).toEqual({ ok: false, reason: "fixture_transition_mapping_missing" });
  });

  it("replays the five snapshot-backed actions locally, reaches assertion only after Save, and persists success artifacts", async () => {
    const artifactDir = await mkdtemp(join(tmpdir(), "phase8d-sandbox-")); artifactDirs.push(artifactDir);
    const create = vi.fn(async ({ data }) => ({ id: "sandbox-result", ...data }));
    const prisma = { adapterDraft: { findUnique: vi.fn(async () => browserDraftRow()) }, adapterDraftSandboxResult: { create } };
    const flags = { enabled: vi.fn((name: string) => name === "AI_ADAPTER_SANDBOX_TEST") };
    const service = new PlatformAiLocalSandboxService(prisma as never, flags as never, new ConfigService({ PLATFORM_ARTIFACTS_DIR: artifactDir }));
    const result = await service.runBrowserObservationSynthetic("draft-1", "obs-1");
    expect(result).toMatchObject({ status: "passed" });
    const record = create.mock.calls[0]?.[0].data.actionResults as { fixture: { submits: number; view: string }; syntheticAssertionEvidence: { passed: boolean }; artifacts: { screenshot: { path?: string }; trace: { path?: string } } };
    expect(record.fixture).toMatchObject({ submits: 1, view: "success", externalRequests: 0 });
    expect(record.syntheticAssertionEvidence).toMatchObject({ passed: true });
    expect(existsSync(record.artifacts.screenshot.path!)).toBe(true); expect(existsSync(record.artifacts.trace.path!)).toBe(true);
  }, 30_000);

  it("persists the failure result when the artifact directory is unavailable", async () => {
    const create = vi.fn(async ({ data }) => ({ id: "sandbox-result", ...data }));
    const prisma = { adapterDraft: { findUnique: vi.fn(async () => browserDraftRow()) }, adapterDraftSandboxResult: { create } };
    const flags = { enabled: vi.fn((name: string) => name === "AI_ADAPTER_SANDBOX_TEST") };
    const service = new PlatformAiLocalSandboxService(prisma as never, flags as never, new ConfigService({ PLATFORM_ARTIFACTS_DIR: "/dev/null/phase8d-artifacts" }));
    const result = await service.runBrowserObservationSynthetic("draft-1", "obs-1");
    expect(result).toMatchObject({ status: "runtime_error" }); expect(create).toHaveBeenCalledOnce();
    expect(create.mock.calls[0]?.[0].data.actionResults).toMatchObject({ code: "runtime_error", artifacts: { screenshot: { disposition: "failed" }, trace: { disposition: "failed" } } });
  }, 30_000);
});
