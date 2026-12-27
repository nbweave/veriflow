import { createHash } from "node:crypto";
import { Injectable } from "@nestjs/common";
import { PlatformAcceptedEvidenceMaterializerService } from "./platform-accepted-evidence-manifest.service";
import { stableSerialize } from "./platform-domain";
import { siteStateSnapshotCanonical, type SiteStateSnapshot } from "./platform-site-state-model";
import { TERMINAL_EVIDENCE_AUTHORITY_CONTEXT_SCHEMA_VERSION, type TerminalEvidenceAuthorityContext } from "./platform-terminal-evidence-authority-materializer.service";

export const AUTHORITY_AWARE_SITE_STATE_SCHEMA_VERSION = "authority-aware-site-state-v1" as const;
export type AuthorityAwareSiteState = {
  schemaVersion: typeof AUTHORITY_AWARE_SITE_STATE_SCHEMA_VERSION; domain: string; authorityHash: string; siteState?: SiteStateSnapshot;
  terminalState: TerminalEvidenceAuthorityContext["terminalKnowledge"];
  authoritySource: { authorityHash: string; acceptedEvidence?: TerminalEvidenceAuthorityContext["acceptedEvidence"]; terminalArtifacts: Array<{ id: string; artifactHash: string }>; stateMaterializerVersion: typeof AUTHORITY_AWARE_SITE_STATE_SCHEMA_VERSION };
  stateHash: string;
};

/** Pure state-level projection of an exact authority context; it never infers unavailable positive evidence. */
@Injectable()
export class PlatformAuthorityAwareStateMaterializer {
  constructor(private readonly accepted: PlatformAcceptedEvidenceMaterializerService) {}

  async materialize(authority: TerminalEvidenceAuthorityContext): Promise<AuthorityAwareSiteState> {
    validateAuthority(authority);
    const siteState = authority.acceptedEvidence ? await this.materializeAccepted(authority) : undefined;
    const terminalState = structuredClone(authority.terminalKnowledge);
    const authoritySource = { authorityHash: authority.authorityHash, ...(authority.acceptedEvidence ? { acceptedEvidence: { ...authority.acceptedEvidence } } : {}), terminalArtifacts: terminalState.artifacts.map((item) => ({ id: item.artifactId, artifactHash: item.artifactHash })), stateMaterializerVersion: AUTHORITY_AWARE_SITE_STATE_SCHEMA_VERSION };
    const canonical = { schemaVersion: AUTHORITY_AWARE_SITE_STATE_SCHEMA_VERSION, domain: authority.domain, authorityHash: authority.authorityHash, siteStateSnapshotHash: siteState?.snapshotHash ?? null, terminalState, authoritySource };
    return freeze({ schemaVersion: canonical.schemaVersion, domain: canonical.domain, authorityHash: canonical.authorityHash, ...(siteState ? { siteState } : {}), terminalState, authoritySource, stateHash: digest(canonical) });
  }

  private async materializeAccepted(authority: TerminalEvidenceAuthorityContext) {
    const evidence = authority.acceptedEvidence!;
    const snapshot = await this.accepted.materialize({ manifestId: evidence.manifestId, expectedManifestHash: evidence.manifestHash });
    const manifest = snapshot.source.aggregation?.acceptedEvidenceManifest;
    if (snapshot.source.domain !== authority.domain || snapshot.snapshotHash !== evidence.snapshotHash || digest(siteStateSnapshotCanonical(snapshot)) !== snapshot.snapshotHash || manifest?.id !== evidence.manifestId || manifest.manifestHash !== evidence.manifestHash || snapshot.source.aggregation?.packages.length !== evidence.packageCount) throw new Error("authority_aware_state_snapshot_invalid");
    return snapshot;
  }
}

function validateAuthority(value: TerminalEvidenceAuthorityContext) {
  if (!value || value.schemaVersion !== TERMINAL_EVIDENCE_AUTHORITY_CONTEXT_SCHEMA_VERSION || !domain(value.domain) || !isHash(value.authorityHash) || !value.terminalKnowledge) throw new Error("authority_aware_state_authority_invalid");
  const knowledge = value.terminalKnowledge;
  if (!Array.isArray(knowledge.artifacts) || !Array.isArray(knowledge.transport) || !Array.isArray(knowledge.policy) || !Array.isArray(knowledge.authBoundaries) || !Array.isArray(knowledge.unsupported) || [knowledge.hasTransportBlocker, knowledge.hasPolicyBoundary, knowledge.hasAuthenticatedDiscoveryBoundary, knowledge.hasUnsupportedAnonymousSurface].some((item) => typeof item !== "boolean")) throw new Error("authority_aware_state_authority_invalid");
  for (const item of knowledge.artifacts) if (!item || item.sourceIdentity !== `research-batch-domain-result:${item.sourceResultId}` || !isHash(item.artifactHash) || !isHash(item.sourceResultHash) || !terminalKind(item.terminalClassification, item.terminalReasonCode, item.kind)) throw new Error("authority_aware_state_terminal_invalid");
  const expected = { schemaVersion: value.schemaVersion, domain: value.domain, ...(value.acceptedEvidence ? { acceptedEvidence: value.acceptedEvidence } : {}), terminalKnowledge: value.terminalKnowledge };
  if (digest(expected) !== value.authorityHash) throw new Error("authority_aware_state_authority_hash_mismatch");
}
function terminalKind(classification: string, reason: string, kind: string) { return ({ "TECHNICAL_BLOCKER:http_timeout": "HTTP_TIMEOUT", "TECHNICAL_BLOCKER:http_dns_error": "DNS_ERROR", "TECHNICAL_BLOCKER:http_tls_error": "TLS_ERROR", "TECHNICAL_BLOCKER:http_unknown_error": "UNKNOWN_TRANSPORT_ERROR", "POLICY_REVIEW_REQUIRED:robots_blocked": "ROBOTS_BLOCKED", "POLICY_REVIEW_REQUIRED:robots_http_401": "ROBOTS_HTTP_401", "AUTHENTICATED_DISCOVERY_REQUIRED:public_evidence_stops_at_authenticated_boundary": "PUBLIC_EVIDENCE_STOPS_AT_AUTH_BOUNDARY", "UNSUPPORTED_SITE:bounded_anonymous_evidence_insufficient": "BOUNDED_ANONYMOUS_EVIDENCE_INSUFFICIENT" } as Record<string, string>)[`${classification}:${reason}`] === kind; }
function domain(value: string) { return /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/iu.test(value); }
function isHash(value: unknown): value is string { return typeof value === "string" && /^[a-f0-9]{64}$/u.test(value); }
function digest(value: unknown) { return createHash("sha256").update(stableSerialize(value)).digest("hex"); }
function freeze<T>(value: T): T { if (value && typeof value === "object" && !Object.isFrozen(value)) { Object.freeze(value); for (const child of Object.values(value as Record<string, unknown>)) freeze(child); } return value; }
