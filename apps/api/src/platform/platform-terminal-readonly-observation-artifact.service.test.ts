import { describe, expect, it } from "vitest";
import { createTerminalReadonlyObservationArtifact } from "./platform-terminal-readonly-observation-artifact.service";

const startedAt = new Date("2026-08-08T00:00:00.000Z");
const finishedAt = new Date("2026-08-08T00:00:05.000Z");

describe("TerminalReadonlyObservationArtifact contract", () => {
  it.each([
    ["TECHNICAL_BLOCKER", "http_timeout"], ["TECHNICAL_BLOCKER", "http_dns_error"], ["TECHNICAL_BLOCKER", "http_tls_error"],
    ["POLICY_REVIEW_REQUIRED", "robots_http_401"], ["POLICY_REVIEW_REQUIRED", "robots_blocked"],
    ["AUTHENTICATED_DISCOVERY_REQUIRED", "public_evidence_stops_at_authenticated_boundary"], ["UNSUPPORTED_SITE", "bounded_anonymous_evidence_insufficient"]
  ] as const)("freezes deterministic %s/%s observation content", (terminalClassification, terminalReasonCode) => {
    const input = source({ blockedReason: terminalReasonCode.replace(/^http_/u, ""), secret: "must-not-persist" });
    const first = createTerminalReadonlyObservationArtifact({ result: input, terminalClassification, terminalReasonCode, detail: { sourceId: "http-1", authorization: "never" }, finishedAt });
    const second = createTerminalReadonlyObservationArtifact({ result: input, terminalClassification, terminalReasonCode, detail: { sourceId: "http-1", authorization: "never" }, finishedAt });
    expect(first.artifactHash).toBe(second.artifactHash);
    expect(first.partialFacts).toHaveLength(1);
    expect(JSON.stringify(first)).not.toMatch(/must-not-persist|never/);
    expect(first.counters).toEqual({ httpRequests: 1, browserRequests: 0, browserContexts: 0, aiCalls: 0, credentialReads: 0, mutations: 0 });
  });

  it("keeps a changed later run distinct while keeping exact replay stable", () => {
    const original = createTerminalReadonlyObservationArtifact({ result: source(), terminalClassification: "TECHNICAL_BLOCKER", terminalReasonCode: "http_timeout", detail: {}, finishedAt });
    const later = createTerminalReadonlyObservationArtifact({ result: source({ id: "result-2", contentHash: "b".repeat(64) }), terminalClassification: "TECHNICAL_BLOCKER", terminalReasonCode: "http_timeout", detail: {}, finishedAt });
    expect(later.artifactHash).not.toBe(original.artifactHash);
    expect(later.sourceIdentity).not.toBe(original.sourceIdentity);
  });

  it("fails closed for missing source provenance or broken source linkage", () => {
    expect(() => createTerminalReadonlyObservationArtifact({ result: source({ startedAt: null }), terminalClassification: "TECHNICAL_BLOCKER", terminalReasonCode: "http_timeout", detail: {}, finishedAt })).toThrow("terminal_observation_source_provenance_invalid");
    expect(() => createTerminalReadonlyObservationArtifact({ result: source({ httpEnrichmentId: "different" }), terminalClassification: "TECHNICAL_BLOCKER", terminalReasonCode: "http_timeout", detail: {}, finishedAt })).toThrow("terminal_observation_source_linkage_invalid");
  });

  it("reproduces every historical ten-domain terminal mapping without network, AI, browser, credentials, mutation, or executor input", () => {
    const mappings = [
      ["timeout-fixture-a.example", "TECHNICAL_BLOCKER", "http_timeout"], ["error-fixture-a.example", "TECHNICAL_BLOCKER", "http_unknown_error"], ["dns-fixture-a.example", "TECHNICAL_BLOCKER", "http_dns_error"], ["error-fixture-b.example", "TECHNICAL_BLOCKER", "http_unknown_error"], ["timeout-fixture-b.example", "TECHNICAL_BLOCKER", "http_timeout"], ["unsupported-fixture-a.example", "UNSUPPORTED_SITE", "bounded_anonymous_evidence_insufficient"], ["policy-fixture-a.example", "POLICY_REVIEW_REQUIRED", "robots_http_401"], ["collab-fixture-a.example", "AUTHENTICATED_DISCOVERY_REQUIRED", "public_evidence_stops_at_authenticated_boundary"], ["tls-fixture-a.example", "TECHNICAL_BLOCKER", "http_tls_error"], ["policy-fixture-b.example", "POLICY_REVIEW_REQUIRED", "robots_blocked"]
    ] as const;
    const values = mappings.map(([domain, terminalClassification, terminalReasonCode], index) => createTerminalReadonlyObservationArtifact({ result: source({ id: `result-${index}`, domain, sourceUrl: `https://${domain}/`, resultHash: `${index}`.repeat(64).slice(0, 64) }), terminalClassification, terminalReasonCode, detail: {}, finishedAt }));
    expect(values).toHaveLength(10);
    expect(new Set(values.map((value) => value.artifactHash)).size).toBe(10);
  });
});

function source(overrides: Record<string, unknown> = {}) {
  const http = { id: "http-1", sourceUrl: "https://fixture.example.test/", finalUrl: "https://fixture.example.test/", observedAt: startedAt.toISOString(), httpStatus: 200, visitedUrls: ["https://fixture.example.test/"], pageSummaries: [{ url: "https://fixture.example.test/", finalUrl: "https://fixture.example.test/", status: 200, title: "Fixture", forms: [{ name: "form" }], controls: [{ name: "email" }] }], observedEntrypoints: { login: "https://fixture.example.test/login" }, sanitizationVersion: "fixture-v1", contentHash: "a".repeat(64), requestCount: 1, pagesAttempted: 1, pagesSucceeded: 1, durationMs: 5, policyUncertain: false, blockedReason: null };
  return { id: "result-1", batchId: "batch-1", domain: "fixture.example.test", sourceUrl: "https://fixture.example.test/", resultHash: "f".repeat(64), httpRequestsUsed: 1, browserRequestsUsed: 0, browserContextsUsed: 0, startedAt, createdAt: startedAt, httpEnrichmentId: "http-1", browserObservationId: null, selectionSnapshot: {}, http, browser: null, ...overrides } as any;
}
