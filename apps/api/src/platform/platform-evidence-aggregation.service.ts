import { createHash } from "node:crypto";
import { Injectable } from "@nestjs/common";
import { PrismaService } from "../prisma/prisma.service";
import { stableSerialize } from "./platform-domain";
import { deriveSiteState, siteEvidencePackageCanonical, type SiteEvidencePackageInput } from "./platform-site-state-model";

export type EvidenceAggregationInput = {
  domain: string;
  packageIds: string[];
  acceptedEvidenceManifest?: { id: string; manifestHash: string };
};
@Injectable()
export class PlatformEvidenceAggregationService {
  constructor(private readonly prisma: PrismaService) {}
  async materialize(input: EvidenceAggregationInput) {
    if (!input.domain || !input.packageIds.length || new Set(input.packageIds).size !== input.packageIds.length) throw new Error("evidence_aggregation_input_invalid");
    const rows = await this.prisma.siteEvidencePackage.findMany({ where: { id: { in: input.packageIds } } });
    if (rows.length !== input.packageIds.length) throw new Error("evidence_aggregation_package_not_found");
    const packages = rows.map(toInput).sort((a, b) => a.packageHash.localeCompare(b.packageHash));
    if (packages.some((item) => item.domain !== input.domain)) throw new Error("evidence_aggregation_domain_mismatch");
    for (const item of packages) if (digest(siteEvidencePackageCanonical(item)) !== item.packageHash) throw new Error("evidence_aggregation_package_hash_mismatch");
    conflicts(packages);
    const facts = dedup(packages.flatMap((item) => item.facts.map((fact) => ({ ...fact, sourcePackageHash: item.packageHash }))));
    if (input.acceptedEvidenceManifest && (!input.acceptedEvidenceManifest.id || !isHash(input.acceptedEvidenceManifest.manifestHash))) throw new Error("evidence_aggregation_manifest_invalid");
    const aggregate: SiteEvidencePackageInput = { id: undefined, resultId: null, domain: input.domain, schemaVersion: "site-evidence-package-v1", terminalStatus: "EVIDENCE_READY", visitedUrls: unique(packages.flatMap((item) => item.visitedUrls)), redirects: packages.flatMap((item) => item.redirects).sort(stable), facts, counters: packages.reduce((sum, item) => ({ httpRequests: sum.httpRequests + item.counters.httpRequests, browserRequests: sum.browserRequests + item.counters.browserRequests, browserContexts: sum.browserContexts + item.counters.browserContexts }), { httpRequests: 0, browserRequests: 0, browserContexts: 0 }), packageHash: "", aggregation: { schemaVersion: "site-evidence-aggregation-v1", packages: packages.map((item) => ({ id: item.id!, packageHash: item.packageHash })), ...(input.acceptedEvidenceManifest ? { acceptedEvidenceManifest: { ...input.acceptedEvidenceManifest } } : {}) } };
    aggregate.packageHash = digest(siteEvidencePackageCanonical(aggregate)); return deriveSiteState(aggregate);
  }
}
function toInput(row: any): SiteEvidencePackageInput { if (row.schemaVersion !== "site-evidence-package-v1" || row.terminalStatus !== "EVIDENCE_READY" || !Array.isArray(row.visitedUrls) || !Array.isArray(row.redirects) || !Array.isArray(row.facts) || !row.counters || !row.provenance || !Array.isArray(row.provenance.sourceIds)) throw new Error("evidence_aggregation_package_malformed"); return { id: row.id, resultId: row.resultId, domain: row.domain, schemaVersion: row.schemaVersion, terminalStatus: row.terminalStatus, visitedUrls: structuredClone(row.visitedUrls), redirects: structuredClone(row.redirects), facts: structuredClone(row.facts), counters: structuredClone(row.counters), packageHash: row.packageHash, provenance: { sourceIds: [...row.provenance.sourceIds] } }; }
function isHash(value: unknown): value is string { return typeof value === "string" && /^[a-f0-9]{64}$/u.test(value); }
function conflicts(packages: SiteEvidencePackageInput[]) { const values = new Map<string, string>(); for (const fact of packages.flatMap((item) => item.facts)) if (fact.kind === "HTTP_STATUS") { const key = `${fact.kind}:${fact.url}`; const value = stableSerialize(fact.value); if (values.has(key) && values.get(key) !== value) throw new Error("evidence_aggregation_conflicting_status"); values.set(key, value); } }
function dedup(facts: SiteEvidencePackageInput["facts"]) { const seen = new Set<string>(); return facts.filter((fact) => { const key = stableSerialize({ kind: fact.kind, url: fact.url, value: fact.value, evidenceHash: fact.evidenceHash, provenance: fact.provenance, sourcePackageHash: fact.sourcePackageHash }); if (seen.has(key)) return false; seen.add(key); return true; }).sort(stable); }
function unique(values: string[]) { return [...new Set(values)].sort((a, b) => a.localeCompare(b)); }
function stable(a: unknown, b: unknown) { return stableSerialize(a).localeCompare(stableSerialize(b)); }
function digest(value: unknown) { return createHash("sha256").update(stableSerialize(value)).digest("hex"); }
