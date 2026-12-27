import { createHash } from "node:crypto";
import { Injectable } from "@nestjs/common";
import { PrismaService } from "../prisma/prisma.service";
import { stableSerialize } from "./platform-domain";
import { PlatformEvidenceAggregationService } from "./platform-evidence-aggregation.service";

export const ACCEPTED_EVIDENCE_MANIFEST_SCHEMA_VERSION = "accepted-evidence-manifest-v1" as const;
export type AcceptedEvidenceManifestEntry = { packageId: string; packageHash: string; qualificationId: string; qualificationHash: string };
export type AcceptedEvidenceManifestInput = { domain: string; entries: AcceptedEvidenceManifestEntry[] };
export type AcceptedEvidenceManifestReference = { manifestHash: string; manifestId?: never } | { manifestId: string; expectedManifestHash: string };

/** Persists only caller-selected, already ACCEPTED qualification identities. */
@Injectable()
export class PlatformAcceptedEvidenceManifestService {
  constructor(private readonly prisma: PrismaService) {}

  async create(input: AcceptedEvidenceManifestInput) {
    const entries = canonicalEntries(input);
    const qualifications = await this.prisma.evidenceQualification.findMany({ where: { id: { in: entries.map((entry) => entry.qualificationId) } } });
    if (qualifications.length !== entries.length) throw new Error("accepted_evidence_manifest_qualification_not_found");
    const byId = new Map(qualifications.map((item) => [item.id, item]));
    for (const entry of entries) {
      const qualification = byId.get(entry.qualificationId)!;
      if (qualification.qualificationHash !== entry.qualificationHash || qualification.verdict !== "ACCEPTED" || qualification.domain !== input.domain
        || qualification.packageId !== entry.packageId || qualification.packageHash !== entry.packageHash) throw new Error("accepted_evidence_manifest_qualification_invalid");
    }
    const canonical = { schemaVersion: ACCEPTED_EVIDENCE_MANIFEST_SCHEMA_VERSION, domain: input.domain, packages: entries };
    const manifestHash = digest(canonical);
    const existing = await this.prisma.acceptedEvidenceManifest.findUnique({ where: { manifestHash } });
    if (existing) return freeze(existing);
    return freeze(await this.prisma.acceptedEvidenceManifest.create({ data: { domain: input.domain, schemaVersion: canonical.schemaVersion, packages: entries as never, manifestHash } }));
  }
}

/** Authoritative read boundary: exact manifest -> exact accepted package ids -> existing aggregation. */
@Injectable()
export class PlatformAcceptedEvidenceMaterializerService {
  constructor(private readonly prisma: PrismaService, private readonly aggregation: PlatformEvidenceAggregationService) {}

  async materialize(input: AcceptedEvidenceManifestReference) {
    const expectedHash = "manifestHash" in input ? input.manifestHash : input.expectedManifestHash;
    if (!isHash(expectedHash)) throw new Error("accepted_evidence_manifest_hash_invalid");
    const manifest = await this.prisma.acceptedEvidenceManifest.findUnique({ where: "manifestHash" in input ? { manifestHash: input.manifestHash } : { id: input.manifestId } });
    if (!manifest) throw new Error("accepted_evidence_manifest_not_found");
    if (manifest.manifestHash !== expectedHash) throw new Error("accepted_evidence_manifest_hash_mismatch");
    const entries = canonicalEntries({ domain: manifest.domain, entries: manifest.packages as AcceptedEvidenceManifestEntry[] });
    if (manifest.schemaVersion !== ACCEPTED_EVIDENCE_MANIFEST_SCHEMA_VERSION || digest({ schemaVersion: manifest.schemaVersion, domain: manifest.domain, packages: entries }) !== manifest.manifestHash) throw new Error("accepted_evidence_manifest_malformed");
    const qualifications = await this.prisma.evidenceQualification.findMany({ where: { id: { in: entries.map((entry) => entry.qualificationId) } } });
    if (qualifications.length !== entries.length) throw new Error("accepted_evidence_manifest_qualification_not_found");
    const byId = new Map(qualifications.map((item) => [item.id, item]));
    for (const entry of entries) {
      const qualification = byId.get(entry.qualificationId)!;
      if (qualification.verdict !== "ACCEPTED" || qualification.domain !== manifest.domain || qualification.qualificationHash !== entry.qualificationHash
        || qualification.packageId !== entry.packageId || qualification.packageHash !== entry.packageHash) throw new Error("accepted_evidence_manifest_qualification_invalid");
    }
    return this.aggregation.materialize({ domain: manifest.domain, packageIds: entries.map((entry) => entry.packageId), acceptedEvidenceManifest: { id: manifest.id, manifestHash: manifest.manifestHash } });
  }
}

function canonicalEntries(input: AcceptedEvidenceManifestInput) {
  if (!input || !validDomain(input.domain) || !Array.isArray(input.entries) || !input.entries.length) throw new Error("accepted_evidence_manifest_input_invalid");
  const ids = new Set<string>(), hashes = new Set<string>(), qualificationIds = new Set<string>(), qualificationHashes = new Set<string>();
  for (const entry of input.entries) {
    if (!entry || !entry.packageId || !entry.qualificationId || !isHash(entry.packageHash) || !isHash(entry.qualificationHash)
      || ids.has(entry.packageId) || hashes.has(entry.packageHash) || qualificationIds.has(entry.qualificationId) || qualificationHashes.has(entry.qualificationHash)) throw new Error("accepted_evidence_manifest_entry_invalid");
    ids.add(entry.packageId); hashes.add(entry.packageHash); qualificationIds.add(entry.qualificationId); qualificationHashes.add(entry.qualificationHash);
  }
  return input.entries.map((entry) => ({ ...entry })).sort((left, right) => `${left.packageHash}\u0000${left.packageId}`.localeCompare(`${right.packageHash}\u0000${right.packageId}`));
}
function validDomain(value: string) { return /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/iu.test(value); }
function isHash(value: unknown): value is string { return typeof value === "string" && /^[a-f0-9]{64}$/u.test(value); }
function digest(value: unknown) { return createHash("sha256").update(stableSerialize(value)).digest("hex"); }
function freeze<T>(value: T): T { if (value && typeof value === "object" && !Object.isFrozen(value)) { Object.freeze(value); for (const child of Object.values(value as Record<string, unknown>)) freeze(child); } return value; }
