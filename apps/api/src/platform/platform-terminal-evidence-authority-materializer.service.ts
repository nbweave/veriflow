import { createHash } from "node:crypto";
import { Injectable } from "@nestjs/common";
import { stableSerialize } from "./platform-domain";
import { PlatformAcceptedEvidenceMaterializerService } from "./platform-accepted-evidence-manifest.service";
import { PlatformTerminalReadonlyObservationArtifactService, TERMINAL_READONLY_OBSERVATION_ARTIFACT_SCHEMA_VERSION, TERMINAL_READONLY_OBSERVATION_VERSION } from "./platform-terminal-readonly-observation-artifact.service";

export const TERMINAL_EVIDENCE_AUTHORITY_CONTEXT_SCHEMA_VERSION = "terminal-evidence-authority-context-v1" as const;
export type TerminalEvidenceAuthorityReference = { id: string; artifactHash: string };
export type TerminalEvidenceAuthorityInput = { domain: string; acceptedManifest?: { id: string; manifestHash: string }; terminalArtifacts: TerminalEvidenceAuthorityReference[] };
type TerminalKind = "HTTP_TIMEOUT" | "DNS_ERROR" | "TLS_ERROR" | "UNKNOWN_TRANSPORT_ERROR" | "ROBOTS_BLOCKED" | "ROBOTS_HTTP_401" | "PUBLIC_EVIDENCE_STOPS_AT_AUTH_BOUNDARY" | "BOUNDED_ANONYMOUS_EVIDENCE_INSUFFICIENT";
type TerminalClass = "TECHNICAL_BLOCKER" | "POLICY_REVIEW_REQUIRED" | "AUTHENTICATED_DISCOVERY_REQUIRED" | "UNSUPPORTED_SITE";

export type TerminalAuthorityObservation = {
  artifactId: string; artifactHash: string; sourceIdentity: string; sourceResultId: string; sourceResultHash: string; sourceBatchId: string;
  terminalClassification: TerminalClass; terminalReasonCode: string; kind: TerminalKind;
  observedAt: string; startedAt: string; finishedAt: string;
  requestedUrls: string[]; successfulUrls: string[]; counters: Record<string, number>; failureSummaries: Array<Record<string, unknown>>; contentHashes: Record<string, string>; partialFacts: Array<Record<string, unknown>>;
};
export type TerminalEvidenceAuthorityContext = {
  schemaVersion: typeof TERMINAL_EVIDENCE_AUTHORITY_CONTEXT_SCHEMA_VERSION; domain: string;
  acceptedEvidence?: { manifestId: string; manifestHash: string; packageCount: number; snapshotHash: string };
  terminalKnowledge: {
    artifacts: TerminalAuthorityObservation[];
    transport: Array<{ artifactId: string; kind: Extract<TerminalKind, "HTTP_TIMEOUT" | "DNS_ERROR" | "TLS_ERROR" | "UNKNOWN_TRANSPORT_ERROR">; observedAt: string }>;
    policy: Array<{ artifactId: string; kind: Extract<TerminalKind, "ROBOTS_BLOCKED" | "ROBOTS_HTTP_401">; observedAt: string }>;
    authBoundaries: Array<{ artifactId: string; kind: "PUBLIC_EVIDENCE_STOPS_AT_AUTH_BOUNDARY"; observedAt: string }>;
    unsupported: Array<{ artifactId: string; kind: "BOUNDED_ANONYMOUS_EVIDENCE_INSUFFICIENT"; observedAt: string }>;
    hasTransportBlocker: boolean; hasPolicyBoundary: boolean; hasAuthenticatedDiscoveryBoundary: boolean; hasUnsupportedAnonymousSurface: boolean;
  };
  authorityHash: string;
};

/** Exact immutable authority inputs only; it performs no selection, persistence, acquisition, or policy resolution. */
@Injectable()
export class PlatformTerminalEvidenceAuthorityMaterializer {
  constructor(private readonly accepted: PlatformAcceptedEvidenceMaterializerService, private readonly terminal: PlatformTerminalReadonlyObservationArtifactService) {}

  async materialize(input: TerminalEvidenceAuthorityInput): Promise<TerminalEvidenceAuthorityContext> {
    const domain = canonicalDomain(input?.domain);
    const references = canonicalReferences(input?.terminalArtifacts);
    if (!input.acceptedManifest && !references.length) throw new Error("terminal_authority_input_invalid");
    const snapshot = input.acceptedManifest
      ? await this.accepted.materialize({ manifestId: input.acceptedManifest.id, expectedManifestHash: input.acceptedManifest.manifestHash })
      : undefined;
    const acceptedEvidence = snapshot ? acceptedEvidenceFor(snapshot, input.acceptedManifest!, domain) : undefined;
    const artifacts = (await Promise.all(references.map(async (reference) => terminalObservation(await this.terminal.materialize({ artifactId: reference.id, expectedArtifactHash: reference.artifactHash }), reference, domain)))).sort(byArtifact);
    const transport = artifacts.filter((item) => item.terminalClassification === "TECHNICAL_BLOCKER").map((item) => ({ artifactId: item.artifactId, kind: item.kind as Extract<TerminalKind, "HTTP_TIMEOUT" | "DNS_ERROR" | "TLS_ERROR" | "UNKNOWN_TRANSPORT_ERROR">, observedAt: item.observedAt }));
    const policy = artifacts.filter((item) => item.terminalClassification === "POLICY_REVIEW_REQUIRED").map((item) => ({ artifactId: item.artifactId, kind: item.kind as Extract<TerminalKind, "ROBOTS_BLOCKED" | "ROBOTS_HTTP_401">, observedAt: item.observedAt }));
    const authBoundaries = artifacts.filter((item) => item.terminalClassification === "AUTHENTICATED_DISCOVERY_REQUIRED").map((item) => ({ artifactId: item.artifactId, kind: "PUBLIC_EVIDENCE_STOPS_AT_AUTH_BOUNDARY" as const, observedAt: item.observedAt }));
    const unsupported = artifacts.filter((item) => item.terminalClassification === "UNSUPPORTED_SITE").map((item) => ({ artifactId: item.artifactId, kind: "BOUNDED_ANONYMOUS_EVIDENCE_INSUFFICIENT" as const, observedAt: item.observedAt }));
    const canonical = { schemaVersion: TERMINAL_EVIDENCE_AUTHORITY_CONTEXT_SCHEMA_VERSION, domain, ...(acceptedEvidence ? { acceptedEvidence } : {}), terminalKnowledge: { artifacts, transport, policy, authBoundaries, unsupported, hasTransportBlocker: Boolean(transport.length), hasPolicyBoundary: Boolean(policy.length), hasAuthenticatedDiscoveryBoundary: Boolean(authBoundaries.length), hasUnsupportedAnonymousSurface: Boolean(unsupported.length) } };
    return freeze({ ...canonical, authorityHash: digest(canonical) });
  }
}

function acceptedEvidenceFor(snapshot: any, reference: { id: string; manifestHash: string }, domain: string) {
  const manifest = snapshot?.source?.aggregation?.acceptedEvidenceManifest, packages = snapshot?.source?.aggregation?.packages;
  if (snapshot?.source?.domain !== domain || manifest?.id !== reference.id || manifest?.manifestHash !== reference.manifestHash || !Array.isArray(packages) || !isHash(snapshot?.snapshotHash)) throw new Error("terminal_authority_manifest_invalid");
  return { manifestId: manifest.id, manifestHash: manifest.manifestHash, packageCount: packages.length, snapshotHash: snapshot.snapshotHash };
}
function terminalObservation(value: any, reference: TerminalEvidenceAuthorityReference, domain: string): TerminalAuthorityObservation {
  if (!value || value.id !== reference.id || value.artifactHash !== reference.artifactHash || value.domain !== domain || value.canonicalDomain !== domain || value.schemaVersion !== TERMINAL_READONLY_OBSERVATION_ARTIFACT_SCHEMA_VERSION || value.observationVersion !== TERMINAL_READONLY_OBSERVATION_VERSION) throw new Error("terminal_authority_artifact_invalid");
  const kind = terminalKind(value.terminalClassification, value.terminalReasonCode), provenance = record(value.provenance), resultId = string(provenance.sourceResultId), resultHash = string(provenance.resultHash), batchId = string(provenance.sourceBatchId);
  if (!value.researchBatchDomainResultId || value.researchBatchDomainResultId !== resultId || value.researchBatchId !== batchId || value.sourceIdentity !== `research-batch-domain-result:${resultId}` || !isHash(resultHash)) throw new Error("terminal_authority_artifact_lineage_invalid");
  const counters = numberRecord(value.counters), requestedUrls = urls(value.requestedUrls), successfulUrls = urls(value.successfulUrls), failureSummaries = records(value.failureSummaries), contentHashes = hashRecord(value.contentHashes), partialFacts = records(value.partialFacts);
  const startedAt = iso(value.startedAt), finishedAt = iso(value.finishedAt), observedAt = iso(value.createdAt);
  if (!record(value.sanitizedObservations) || !record(provenance.interpretation)) throw new Error("terminal_authority_artifact_provenance_invalid");
  return { artifactId: value.id, artifactHash: value.artifactHash, sourceIdentity: value.sourceIdentity, sourceResultId: resultId, sourceResultHash: resultHash, sourceBatchId: batchId, terminalClassification: value.terminalClassification, terminalReasonCode: value.terminalReasonCode, kind, observedAt, startedAt, finishedAt, requestedUrls, successfulUrls, counters, failureSummaries, contentHashes, partialFacts };
}
function terminalKind(classification: unknown, reason: unknown): TerminalKind {
  const kinds: Record<string, TerminalKind> = { "TECHNICAL_BLOCKER:http_timeout": "HTTP_TIMEOUT", "TECHNICAL_BLOCKER:http_dns_error": "DNS_ERROR", "TECHNICAL_BLOCKER:http_tls_error": "TLS_ERROR", "TECHNICAL_BLOCKER:http_unknown_error": "UNKNOWN_TRANSPORT_ERROR", "POLICY_REVIEW_REQUIRED:robots_blocked": "ROBOTS_BLOCKED", "POLICY_REVIEW_REQUIRED:robots_http_401": "ROBOTS_HTTP_401", "AUTHENTICATED_DISCOVERY_REQUIRED:public_evidence_stops_at_authenticated_boundary": "PUBLIC_EVIDENCE_STOPS_AT_AUTH_BOUNDARY", "UNSUPPORTED_SITE:bounded_anonymous_evidence_insufficient": "BOUNDED_ANONYMOUS_EVIDENCE_INSUFFICIENT" };
  if (!kinds[`${classification}:${reason}`]) throw new Error("terminal_authority_terminal_classification_invalid"); return kinds[`${classification}:${reason}`]!;
}
function canonicalReferences(value: unknown): TerminalEvidenceAuthorityReference[] { if (!Array.isArray(value)) throw new Error("terminal_authority_input_invalid"); const ids = new Set<string>(), hashes = new Set<string>(); return value.map((reference) => { const item = reference as any; if (!item || typeof item !== "object" || !string(item.id) || !isHash(item.artifactHash) || ids.has(item.id) || hashes.has(item.artifactHash)) throw new Error("terminal_authority_artifact_reference_invalid"); ids.add(item.id); hashes.add(item.artifactHash); return { id: item.id, artifactHash: item.artifactHash }; }).sort((left, right) => `${left.artifactHash}\u0000${left.id}`.localeCompare(`${right.artifactHash}\u0000${right.id}`)); }
function canonicalDomain(value: unknown) { if (typeof value !== "string" || !/^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/iu.test(value)) throw new Error("terminal_authority_domain_invalid"); return value.toLowerCase(); }
function byArtifact(left: TerminalAuthorityObservation, right: TerminalAuthorityObservation) { return `${left.artifactHash}\u0000${left.artifactId}`.localeCompare(`${right.artifactHash}\u0000${right.artifactId}`); }
function record(value: unknown): Record<string, any> { if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("terminal_authority_artifact_shape_invalid"); return value as Record<string, any>; }
function records(value: unknown): Array<Record<string, unknown>> { if (!Array.isArray(value) || value.some((item) => !item || typeof item !== "object" || Array.isArray(item))) throw new Error("terminal_authority_artifact_shape_invalid"); return structuredClone(value); }
function numberRecord(value: unknown): Record<string, number> { const item = record(value); if (Object.values(item).some((entry) => typeof entry !== "number" || !Number.isFinite(entry) || entry < 0)) throw new Error("terminal_authority_artifact_shape_invalid"); return structuredClone(item); }
function hashRecord(value: unknown): Record<string, string> { const item = record(value); if (Object.values(item).some((entry) => !isHash(entry))) throw new Error("terminal_authority_artifact_shape_invalid"); return structuredClone(item); }
function urls(value: unknown): string[] { if (!Array.isArray(value) || value.some((item) => typeof item !== "string" || !/^https?:\/\//u.test(item))) throw new Error("terminal_authority_artifact_shape_invalid"); return [...value].sort((left, right) => left.localeCompare(right)); }
function iso(value: unknown) { const result = value instanceof Date ? value.toISOString() : typeof value === "string" ? value : ""; if (!/^\d{4}-\d{2}-\d{2}T/u.test(result) || Number.isNaN(Date.parse(result))) throw new Error("terminal_authority_artifact_shape_invalid"); return result; }
function string(value: unknown) { if (typeof value !== "string" || !value) throw new Error("terminal_authority_artifact_lineage_invalid"); return value; }
function isHash(value: unknown): value is string { return typeof value === "string" && /^[a-f0-9]{64}$/u.test(value); }
function digest(value: unknown) { return createHash("sha256").update(stableSerialize(value)).digest("hex"); }
function freeze<T>(value: T): T { if (value && typeof value === "object" && !Object.isFrozen(value)) { Object.freeze(value); for (const child of Object.values(value as Record<string, unknown>)) freeze(child); } return value; }
