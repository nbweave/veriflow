import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { stableSerialize } from "./platform-domain";
import { deriveSiteState, siteEvidencePackageCanonical } from "./platform-site-state-model";
import { PlatformAuthorityAwareStateMaterializer } from "./platform-authority-aware-state-materializer.service";

const domain = "example.test";
const manifest = { manifestId: "manifest-1", manifestHash: "a".repeat(64), packageCount: 1 };

describe("AuthorityAwareStateMaterializer", () => {
  it("preserves accepted SiteStateSnapshot content exactly", async () => {
    const snapshot = acceptedSnapshot(); const authority = context([], { ...manifest, snapshotHash: snapshot.snapshotHash }); const test = materializer(snapshot);
    const value = await test.service.materialize(authority);
    expect(value.siteState).toEqual(snapshot);
    expect(value.siteState?.snapshotHash).toBe(snapshot.snapshotHash);
    expect(value.terminalState.artifacts).toEqual([]);
    expect(Object.isFrozen(value)).toBe(true);
  });

  it.each([
    ["TECHNICAL_BLOCKER", "http_timeout", "HTTP_TIMEOUT"], ["TECHNICAL_BLOCKER", "http_dns_error", "DNS_ERROR"], ["TECHNICAL_BLOCKER", "http_tls_error", "TLS_ERROR"], ["TECHNICAL_BLOCKER", "http_unknown_error", "UNKNOWN_TRANSPORT_ERROR"],
    ["POLICY_REVIEW_REQUIRED", "robots_blocked", "ROBOTS_BLOCKED"], ["POLICY_REVIEW_REQUIRED", "robots_http_401", "ROBOTS_HTTP_401"], ["AUTHENTICATED_DISCOVERY_REQUIRED", "public_evidence_stops_at_authenticated_boundary", "PUBLIC_EVIDENCE_STOPS_AT_AUTH_BOUNDARY"], ["UNSUPPORTED_SITE", "bounded_anonymous_evidence_insufficient", "BOUNDED_ANONYMOUS_EVIDENCE_INSUFFICIENT"]
  ] as const)("materializes terminal-only %s/%s", async (terminalClassification, terminalReasonCode, kind) => {
    const value = await materializer().service.materialize(context([observation({ terminalClassification, terminalReasonCode, kind })]));
    expect(value.siteState).toBeUndefined();
    expect(value.terminalState.artifacts[0]?.kind).toBe(kind);
    expect(value.terminalState.hasTransportBlocker).toBe(terminalClassification === "TECHNICAL_BLOCKER");
  });

  it("preserves multiple historical terminal observations and hashes deterministically", async () => {
    const first = observation({ id: "a", artifactHash: "a".repeat(64), resultId: "result-a", terminalReasonCode: "http_timeout", kind: "HTTP_TIMEOUT" });
    const second = observation({ id: "b", artifactHash: "b".repeat(64), resultId: "result-b", terminalClassification: "AUTHENTICATED_DISCOVERY_REQUIRED", terminalReasonCode: "public_evidence_stops_at_authenticated_boundary", kind: "PUBLIC_EVIDENCE_STOPS_AT_AUTH_BOUNDARY" });
    const authority = context([second, first]); const test = materializer(); const one = await test.service.materialize(authority); const two = await test.service.materialize(authority);
    expect(one.stateHash).toBe(two.stateHash);
    expect(one.terminalState.artifacts.map((item) => item.artifactId)).toEqual(["a", "b"]);
    expect(one.terminalState.hasTransportBlocker).toBe(true);
    expect(one.terminalState.hasAuthenticatedDiscoveryBoundary).toBe(true);
  });

  it("keeps terminal knowledge out of positive form predicates and does not fabricate a snapshot", async () => {
    const value = await materializer().service.materialize(context([observation()]));
    expect(value.siteState).toBeUndefined();
    expect(JSON.stringify(value)).not.toMatch(/registration.*absent|placement.*absent/i);
  });

  it("supports mixed accepted and terminal authority without changing accepted state", async () => {
    const snapshot = acceptedSnapshot(); const authority = context([observation()], { ...manifest, snapshotHash: snapshot.snapshotHash });
    const value = await materializer(snapshot).service.materialize(authority);
    expect(value.siteState?.snapshotHash).toBe(snapshot.snapshotHash);
    expect(value.terminalState.hasTransportBlocker).toBe(true);
  });

  it("fails closed for authority hash, accepted snapshot, and domain mismatches", async () => {
    const terminal = context([observation()]);
    await expect(materializer().service.materialize({ ...terminal, authorityHash: "f".repeat(64) })).rejects.toThrow("authority_aware_state_authority_hash_mismatch");
    const snapshot = acceptedSnapshot(); const accepted = context([], { ...manifest, snapshotHash: "e".repeat(64) });
    await expect(materializer(snapshot).service.materialize(accepted)).rejects.toThrow("authority_aware_state_snapshot_invalid");
    await expect(materializer().service.materialize({ ...terminal, domain: "other.test" })).rejects.toThrow("authority_aware_state_authority_hash_mismatch");
  });

  it("does no DB write, HTTP, browser, AI, Runner, credential, mutation, login, registration, placement, or executor work", async () => {
    const test = materializer(); await test.service.materialize(context([observation()]));
    expect(test.accepted.materialize).not.toHaveBeenCalled();
    expect(Object.keys(test.accepted)).toEqual(["materialize"]);
  });
});

function materializer(snapshot?: any) { const accepted = { materialize: vi.fn(async () => snapshot ?? acceptedSnapshot()) }; return { service: new PlatformAuthorityAwareStateMaterializer(accepted as never), accepted }; }
function context(items: any[], acceptedEvidence?: any) {
  const artifacts = [...items].sort((left, right) => `${left.artifactHash}\u0000${left.artifactId}`.localeCompare(`${right.artifactHash}\u0000${right.artifactId}`));
  const transport = artifacts.filter((item) => item.terminalClassification === "TECHNICAL_BLOCKER").map(({ artifactId, kind, observedAt }) => ({ artifactId, kind, observedAt }));
  const policy = artifacts.filter((item) => item.terminalClassification === "POLICY_REVIEW_REQUIRED").map(({ artifactId, kind, observedAt }) => ({ artifactId, kind, observedAt }));
  const authBoundaries = artifacts.filter((item) => item.terminalClassification === "AUTHENTICATED_DISCOVERY_REQUIRED").map(({ artifactId, observedAt }) => ({ artifactId, kind: "PUBLIC_EVIDENCE_STOPS_AT_AUTH_BOUNDARY", observedAt }));
  const unsupported = artifacts.filter((item) => item.terminalClassification === "UNSUPPORTED_SITE").map(({ artifactId, observedAt }) => ({ artifactId, kind: "BOUNDED_ANONYMOUS_EVIDENCE_INSUFFICIENT", observedAt }));
  const terminalKnowledge = { artifacts, transport, policy, authBoundaries, unsupported, hasTransportBlocker: Boolean(transport.length), hasPolicyBoundary: Boolean(policy.length), hasAuthenticatedDiscoveryBoundary: Boolean(authBoundaries.length), hasUnsupportedAnonymousSurface: Boolean(unsupported.length) };
  const canonical = { schemaVersion: "terminal-evidence-authority-context-v1", domain, ...(acceptedEvidence ? { acceptedEvidence } : {}), terminalKnowledge };
  return { ...canonical, authorityHash: hash(canonical) } as any;
}
function observation(overrides: any = {}) { const artifactId = overrides.id ?? "artifact-1", resultId = overrides.resultId ?? "result-1"; return { artifactId, artifactHash: overrides.artifactHash ?? "a".repeat(64), sourceIdentity: `research-batch-domain-result:${resultId}`, sourceResultId: resultId, sourceResultHash: "b".repeat(64), sourceBatchId: "batch-1", terminalClassification: "TECHNICAL_BLOCKER", terminalReasonCode: "http_timeout", kind: "HTTP_TIMEOUT", observedAt: "2026-08-08T00:00:02.000Z", startedAt: "2026-08-08T00:00:00.000Z", finishedAt: "2026-08-08T00:00:01.000Z", requestedUrls: ["https://example.test/"], successfulUrls: [], counters: { httpRequests: 1, browserRequests: 0, browserContexts: 0, aiCalls: 0, credentialReads: 0, mutations: 0 }, failureSummaries: [], contentHashes: {}, partialFacts: [], ...overrides }; }
function acceptedSnapshot() { const input: any = { id: undefined, resultId: null, domain, schemaVersion: "site-evidence-package-v1", terminalStatus: "EVIDENCE_READY", visitedUrls: ["https://example.test/"], redirects: [], facts: [], counters: { httpRequests: 1, browserRequests: 0, browserContexts: 0 }, packageHash: "", aggregation: { schemaVersion: "site-evidence-aggregation-v1", packages: [{ id: "package-1", packageHash: "c".repeat(64) }], acceptedEvidenceManifest: { id: manifest.manifestId, manifestHash: manifest.manifestHash } } }; input.packageHash = hash(siteEvidencePackageCanonical(input)); return deriveSiteState(input); }
function hash(value: unknown) { return createHash("sha256").update(stableSerialize(value)).digest("hex"); }
