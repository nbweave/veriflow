import { createHash } from "node:crypto";
import { Injectable } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { PrismaService } from "../prisma/prisma.service";
import { stableSerialize } from "./platform-domain";
import { deriveSiteState, siteEvidencePackageCanonical, type SiteEvidencePackageInput } from "./platform-site-state-model";

export const EVIDENCE_QUALIFICATION_SCHEMA_VERSION = "evidence-qualification-v1" as const;
export type EvidenceQualificationVerdict = "ACCEPTED" | "REJECTED";
export type EvidenceQualificationReasonCode = "VALIDATED" | "EXTRACTOR_FALSE_POSITIVE" | "INVALID_PROVENANCE" | "UNSAFE_EVIDENCE" | "SUPERSEDED";
export type EvidenceQualificationPackageInput = { packageHash: string; packageId?: never } | { packageId: string; expectedPackageHash: string };
export type EvidenceQualificationDecisionProvenance = Readonly<{
  kind: "SITE_LABORATORY_AUTO";
  authorityHash: string;
  batchId: string;
  actorId: string;
}>;
export type EvidenceQualificationInput = EvidenceQualificationPackageInput & {
  domain: string;
  verdict: EvidenceQualificationVerdict;
  reasonCode: EvidenceQualificationReasonCode;
  reasonDetail?: string;
  extractorVersion: string;
  validatorRevision: string;
  decisionProvenance?: EvidenceQualificationDecisionProvenance;
  supersedingPackage?: EvidenceQualificationPackageInput;
};

/** Explicit decision persistence only; no extractor, network, AI, or executor dependency. */
@Injectable()
export class PlatformEvidenceQualificationService {
  constructor(private readonly prisma: PrismaService) {}

  async qualify(input: EvidenceQualificationInput) {
    validateInput(input);
    const row = await findPackage(this.prisma, input);
    validatePackage(row, "evidence_qualification_package");
    if (row.domain !== input.domain) throw new Error("evidence_qualification_domain_mismatch");
    const observed = provenance(row);
    if (observed.extractorVersion && observed.extractorVersion !== input.extractorVersion) throw new Error("evidence_qualification_extractor_version_mismatch");
    const superseding = input.supersedingPackage ? await findPackage(this.prisma, input.supersedingPackage) : null;
    if (superseding) {
      validatePackage(superseding, "evidence_qualification_superseding_package");
      if (superseding.id === row.id || superseding.domain !== row.domain) throw new Error("evidence_qualification_superseding_linkage_invalid");
    }
    const canonical = {
      schemaVersion: EVIDENCE_QUALIFICATION_SCHEMA_VERSION, packageId: row.id, packageHash: row.packageHash, domain: row.domain,
      verdict: input.verdict, reasonCode: input.reasonCode, ...(input.reasonDetail ? { reasonDetail: input.reasonDetail } : {}),
      extractorVersion: input.extractorVersion, validatorRevision: input.validatorRevision,
      ...(observed.sourceContentHash ? { sourceContentHash: observed.sourceContentHash } : {}),
      ...(observed.sourceIdentity ? { sourceIdentity: observed.sourceIdentity } : {}),
      ...(superseding ? { supersedingPackageId: superseding.id, supersedingPackageHash: superseding.packageHash } : {}),
      ...(row.acquisitionRunId ? { runId: row.acquisitionRunId } : {}),
      ...(row.acquisitionStepRun?.id ? { stepRunId: row.acquisitionStepRun.id } : {}),
      ...(input.decisionProvenance ? { decisionProvenance: input.decisionProvenance } : {}),
    };
    const qualificationHash = digest(canonical);
    const persist = async (db: Pick<PrismaService, "evidenceQualification">) => {
      const existing = await db.evidenceQualification.findUnique({ where: { qualificationHash } });
      if (existing) return freeze(existing);
      return freeze(await db.evidenceQualification.create({ data: {
        packageId: row.id, packageHash: row.packageHash, domain: row.domain, verdict: input.verdict, reasonCode: input.reasonCode,
        reasonDetail: input.reasonDetail ?? null, extractorVersion: input.extractorVersion, validatorRevision: input.validatorRevision,
        sourceContentHash: observed.sourceContentHash ?? null, sourceIdentity: observed.sourceIdentity ?? null,
        supersedingPackageId: superseding?.id ?? null, supersedingPackageHash: superseding?.packageHash ?? null,
        runId: row.acquisitionRunId ?? null, stepRunId: row.acquisitionStepRun?.id ?? null,
        provenanceVersion: EVIDENCE_QUALIFICATION_SCHEMA_VERSION,
        decisionProvenance: input.decisionProvenance as unknown as Prisma.InputJsonValue | undefined,
        qualificationHash,
      } }));
    };
    return this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${`evidence-qualification:${row.id}`}))`);
      if (input.decisionProvenance) {
        const rejected = await tx.evidenceQualification.findFirst({ where: { packageId: row.id, verdict: "REJECTED" }, select: { id: true } });
        if (rejected) throw new Error("evidence_qualification_prior_rejection");
      }
      return persist(tx as unknown as Pick<PrismaService, "evidenceQualification">);
    });
  }
}

export async function findPackage(prisma: PrismaService, input: EvidenceQualificationPackageInput) {
  const expectedHash = "packageHash" in input ? input.packageHash : input.expectedPackageHash;
  if (!isHash(expectedHash)) throw new Error("evidence_qualification_package_hash_invalid");
  const row = await prisma.siteEvidencePackage.findUnique({
    where: "packageHash" in input ? { packageHash: input.packageHash } : { id: input.packageId },
    include: { acquisitionStepRun: { select: { id: true } } }
  });
  if (!row) throw new Error("evidence_qualification_package_not_found");
  if (row.packageHash !== expectedHash) throw new Error("evidence_qualification_package_hash_mismatch");
  return row;
}

export function validatePackage(row: any, prefix: string) {
  if (!row || row.schemaVersion !== "site-evidence-package-v1" || row.terminalStatus !== "EVIDENCE_READY" || typeof row.domain !== "string" || !row.domain) throw new Error(`${prefix}_malformed`);
  const input: SiteEvidencePackageInput = {
    id: row.id, resultId: row.resultId, domain: row.domain, schemaVersion: row.schemaVersion, terminalStatus: row.terminalStatus,
    visitedUrls: array(row.visitedUrls, `${prefix}_visited_urls`) as string[], redirects: array(row.redirects, `${prefix}_redirects`) as SiteEvidencePackageInput["redirects"],
    facts: array(row.facts, `${prefix}_facts`) as SiteEvidencePackageInput["facts"], counters: counters(row.counters, prefix), packageHash: row.packageHash,
    createdAt: row.createdAt instanceof Date ? row.createdAt.toISOString() : undefined, provenance: packageProvenance(row.provenance, prefix)
  };
  if (digest(siteEvidencePackageCanonical(input)) !== row.packageHash) throw new Error(`${prefix}_hash_mismatch`);
  deriveSiteState(input);
}

function validateInput(input: EvidenceQualificationInput) {
  if (!input || !input.domain || !input.extractorVersion || !input.validatorRevision || !["ACCEPTED", "REJECTED"].includes(input.verdict)
    || !["VALIDATED", "EXTRACTOR_FALSE_POSITIVE", "INVALID_PROVENANCE", "UNSAFE_EVIDENCE", "SUPERSEDED"].includes(input.reasonCode)
    || (input.verdict === "ACCEPTED" ? input.reasonCode !== "VALIDATED" : input.reasonCode === "VALIDATED")
    || (input.reasonDetail !== undefined && (!input.reasonDetail.trim() || input.reasonDetail.length > 240 || /[\r\n\u0000]/u.test(input.reasonDetail)))
    || input.decisionProvenance !== undefined && (input.decisionProvenance.kind !== "SITE_LABORATORY_AUTO" || !isPrefixedHash(input.decisionProvenance.authorityHash)
      || !safeRef(input.decisionProvenance.batchId) || !safeRef(input.decisionProvenance.actorId))) throw new Error("evidence_qualification_input_invalid");
}
function provenance(row: any) {
  const acquisition = row.provenance && typeof row.provenance === "object" && !Array.isArray(row.provenance) ? row.provenance.acquisition : null;
  const firstFact = Array.isArray(row.facts) ? row.facts.find((fact: any) => fact?.value?.extractor) : null;
  const extractor = firstFact?.value?.extractor;
  return {
    sourceContentHash: typeof acquisition?.contentHash === "string" && isHash(acquisition.contentHash) ? acquisition.contentHash : typeof extractor?.contentHash === "string" && isHash(extractor.contentHash) ? extractor.contentHash : undefined,
    sourceIdentity: typeof acquisition?.sourceIdentity === "string" && isHash(acquisition.sourceIdentity) ? acquisition.sourceIdentity : typeof extractor?.sourceIdentity === "string" && isHash(extractor.sourceIdentity) ? extractor.sourceIdentity : Array.isArray(row.provenance?.sourceIds) && row.provenance.sourceIds.length === 1 && typeof row.provenance.sourceIds[0] === "string" ? row.provenance.sourceIds[0] : undefined,
    extractorVersion: typeof acquisition?.materializerVersion === "string" ? acquisition.materializerVersion : typeof extractor?.version === "string" ? extractor.version : undefined
  };
}
function packageProvenance(value: unknown, prefix: string) { if (!value || typeof value !== "object" || Array.isArray(value) || !Array.isArray((value as any).sourceIds) || (value as any).sourceIds.some((id: unknown) => typeof id !== "string")) throw new Error(`${prefix}_provenance_invalid`); return { sourceIds: [...(value as any).sourceIds] }; }
function array(value: unknown, error: string) { if (!Array.isArray(value)) throw new Error(error); return structuredClone(value); }
function counters(value: unknown, prefix: string) { if (!value || typeof value !== "object" || Array.isArray(value) || ["httpRequests", "browserRequests", "browserContexts"].some((key) => !Number.isInteger((value as any)[key]) || (value as any)[key] < 0)) throw new Error(`${prefix}_counters_invalid`); return { httpRequests: (value as any).httpRequests, browserRequests: (value as any).browserRequests, browserContexts: (value as any).browserContexts }; }
function isHash(value: unknown): value is string { return typeof value === "string" && /^[a-f0-9]{64}$/u.test(value); }
function isPrefixedHash(value: unknown): value is string { return typeof value === "string" && /^sha256:[a-f0-9]{64}$/u.test(value); }
function safeRef(value: unknown): value is string { return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9:._/-]{0,255}$/u.test(value); }
function digest(value: unknown) { return createHash("sha256").update(stableSerialize(value)).digest("hex"); }
function freeze<T>(value: T): T { if (value && typeof value === "object" && !Object.isFrozen(value)) { Object.freeze(value); for (const child of Object.values(value as Record<string, unknown>)) freeze(child); } return value; }
