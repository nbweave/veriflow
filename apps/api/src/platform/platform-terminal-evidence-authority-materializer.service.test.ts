import { describe, expect, it, vi } from "vitest";
import { PlatformTerminalEvidenceAuthorityMaterializer } from "./platform-terminal-evidence-authority-materializer.service";

const domain = "example.test";
const manifest = { id: "manifest-1", manifestHash: "m".repeat(64) };

describe("TerminalEvidenceAuthorityMaterializer", () => {
  it.each([
    ["TECHNICAL_BLOCKER", "http_timeout", "HTTP_TIMEOUT"], ["TECHNICAL_BLOCKER", "http_dns_error", "DNS_ERROR"], ["TECHNICAL_BLOCKER", "http_tls_error", "TLS_ERROR"], ["TECHNICAL_BLOCKER", "http_unknown_error", "UNKNOWN_TRANSPORT_ERROR"],
    ["POLICY_REVIEW_REQUIRED", "robots_blocked", "ROBOTS_BLOCKED"], ["POLICY_REVIEW_REQUIRED", "robots_http_401", "ROBOTS_HTTP_401"], ["AUTHENTICATED_DISCOVERY_REQUIRED", "public_evidence_stops_at_authenticated_boundary", "PUBLIC_EVIDENCE_STOPS_AT_AUTH_BOUNDARY"], ["UNSUPPORTED_SITE", "bounded_anonymous_evidence_insufficient", "BOUNDED_ANONYMOUS_EVIDENCE_INSUFFICIENT"]
  ] as const)("materializes terminal-only %s/%s as %s", async (terminalClassification, terminalReasonCode, kind) => {
    const value = artifact({ terminalClassification, terminalReasonCode }); const test = materializer([value]);
    const context = await test.service.materialize({ domain, terminalArtifacts: [reference(value)] });
    expect(context.terminalKnowledge.artifacts[0]?.kind).toBe(kind);
    expect(context.terminalKnowledge.hasTransportBlocker).toBe(terminalClassification === "TECHNICAL_BLOCKER");
    expect(Object.isFrozen(context)).toBe(true);
    expect(test.accepted.materialize).not.toHaveBeenCalled();
  });

  it("preserves exact contradictory historical observations without a latest winner and canonicalizes input order", async () => {
    const timeout = artifact({ id: "timeout", resultId: "result-timeout", artifactHash: "a".repeat(64), terminalReasonCode: "http_timeout" });
    const auth = artifact({ id: "auth", resultId: "result-auth", artifactHash: "b".repeat(64), terminalClassification: "AUTHENTICATED_DISCOVERY_REQUIRED", terminalReasonCode: "public_evidence_stops_at_authenticated_boundary" });
    const test = materializer([timeout, auth]);
    const first = await test.service.materialize({ domain, terminalArtifacts: [reference(auth), reference(timeout)] });
    const second = await test.service.materialize({ domain, terminalArtifacts: [reference(timeout), reference(auth)] });
    expect(first.authorityHash).toBe(second.authorityHash);
    expect(first.terminalKnowledge.artifacts.map((item) => item.artifactId)).toEqual(["timeout", "auth"]);
    expect(first.terminalKnowledge.hasTransportBlocker).toBe(true);
    expect(first.terminalKnowledge.hasAuthenticatedDiscoveryBoundary).toBe(true);
    expect(test.terminal.materialize).toHaveBeenCalledWith({ artifactId: "auth", expectedArtifactHash: auth.artifactHash });
  });

  it("fails closed for mismatched hash, wrong domain, duplicate identity, and unsupported terminal semantics", async () => {
    const value = artifact();
    await expect(materializer([value]).service.materialize({ domain, terminalArtifacts: [{ id: value.id, artifactHash: "f".repeat(64) }] })).rejects.toThrow("terminal_authority_artifact_invalid");
    await expect(materializer([value]).service.materialize({ domain: "other.test", terminalArtifacts: [reference(value)] })).rejects.toThrow("terminal_authority_artifact_invalid");
    await expect(materializer([value]).service.materialize({ domain, terminalArtifacts: [reference(value), reference(value)] })).rejects.toThrow("terminal_authority_artifact_reference_invalid");
    await expect(materializer([artifact({ terminalReasonCode: "not_a_known_reason" })]).service.materialize({ domain, terminalArtifacts: [reference(artifact({ terminalReasonCode: "not_a_known_reason" }))] })).rejects.toThrow("terminal_authority_terminal_classification_invalid");
  });

  it("changes authority identity when the explicit artifact set changes", async () => {
    const first = artifact({ artifactHash: "a".repeat(64) }), second = artifact({ id: "artifact-2", resultId: "result-2", artifactHash: "b".repeat(64), terminalReasonCode: "http_dns_error" }); const test = materializer([first, second]);
    const one = await test.service.materialize({ domain, terminalArtifacts: [reference(first)] }); const two = await test.service.materialize({ domain, terminalArtifacts: [reference(first), reference(second)] });
    expect(one.authorityHash).not.toBe(two.authorityHash);
  });

  it("materializes manifest-only accepted evidence and mixed authority without changing the accepted snapshot", async () => {
    const value = artifact(); const test = materializer([value], snapshot());
    const manifestOnly = await test.service.materialize({ domain, acceptedManifest: manifest, terminalArtifacts: [] });
    const mixed = await test.service.materialize({ domain, acceptedManifest: manifest, terminalArtifacts: [reference(value)] });
    expect(manifestOnly.acceptedEvidence).toEqual({ manifestId: manifest.id, manifestHash: manifest.manifestHash, packageCount: 11, snapshotHash: "e".repeat(64) });
    expect(manifestOnly.terminalKnowledge.artifacts).toEqual([]);
    expect(mixed.acceptedEvidence?.snapshotHash).toBe(manifestOnly.acceptedEvidence?.snapshotHash);
    expect(mixed.authorityHash).not.toBe(manifestOnly.authorityHash);
    expect(test.accepted.materialize).toHaveBeenCalledWith({ manifestId: manifest.id, expectedManifestHash: manifest.manifestHash });
  });

  it("fails closed for rejected or cross-domain manifests", async () => {
    const value = artifact(); const rejected = materializer([value]); rejected.accepted.materialize.mockRejectedValueOnce(new Error("accepted_evidence_manifest_hash_mismatch"));
    await expect(rejected.service.materialize({ domain, acceptedManifest: manifest, terminalArtifacts: [] })).rejects.toThrow("accepted_evidence_manifest_hash_mismatch");
    await expect(materializer([value], { ...snapshot(), source: { ...snapshot().source, domain: "other.test" } }).service.materialize({ domain, acceptedManifest: manifest, terminalArtifacts: [] })).rejects.toThrow("terminal_authority_manifest_invalid");
  });

  it("does not discover latest records, write, fetch, use browser, AI, Runner, credentials, or mutations", async () => {
    const value = artifact(); const test = materializer([value]);
    await test.service.materialize({ domain, terminalArtifacts: [reference(value)] });
    expect(test.terminal.materialize).toHaveBeenCalledTimes(1);
    expect(test.accepted.materialize).not.toHaveBeenCalled();
    expect(Object.keys(test.terminal).sort()).toEqual(["materialize"]);
    expect(Object.keys(test.accepted).sort()).toEqual(["materialize"]);
  });
});

function materializer(rows: any[], acceptedSnapshot?: any) {
  const accepted = { materialize: vi.fn(async () => acceptedSnapshot ?? snapshot()) };
  const terminal = { materialize: vi.fn(async ({ artifactId }: any) => rows.find((row) => row.id === artifactId) ?? null) };
  return { service: new PlatformTerminalEvidenceAuthorityMaterializer(accepted as never, terminal as never), accepted, terminal };
}
function artifact(overrides: any = {}) {
  const id = overrides.id ?? "artifact-1", resultId = overrides.resultId ?? "result-1", artifactHash = overrides.artifactHash ?? "a".repeat(64);
  return { id, domain, canonicalDomain: domain, artifactHash, schemaVersion: "terminal-readonly-observation-artifact-v1", observationVersion: "research-batch-observation-v1", researchBatchId: "batch-1", researchBatchDomainResultId: resultId, sourceIdentity: `research-batch-domain-result:${resultId}`, terminalClassification: "TECHNICAL_BLOCKER", terminalReasonCode: "http_timeout", startedAt: new Date("2026-08-08T00:00:00.000Z"), finishedAt: new Date("2026-08-08T00:00:01.000Z"), createdAt: new Date("2026-08-08T00:00:02.000Z"), counters: { httpRequests: 1, browserRequests: 0, browserContexts: 0, aiCalls: 0, credentialReads: 0, mutations: 0 }, requestedUrls: ["https://example.test/"], successfulUrls: [], failureSummaries: [{ source: "http", classification: "timeout" }], contentHashes: { http: "c".repeat(64) }, partialFacts: [], sanitizedObservations: {}, provenance: { sourceResultId: resultId, sourceResultHash: "d".repeat(64), sourceBatchId: "batch-1", resultHash: "d".repeat(64), interpretation: {} }, ...overrides };
}
function reference(value: any) { return { id: value.id, artifactHash: value.artifactHash }; }
function snapshot() { return { source: { domain, aggregation: { acceptedEvidenceManifest: manifest, packages: Array.from({ length: 11 }, (_, index) => ({ id: `package-${index}`, packageHash: `${index}`.repeat(64).slice(0, 64) })) } }, snapshotHash: "e".repeat(64) }; }
