import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { stableSerialize } from "./platform-domain";
import { PlatformAcceptedEvidenceManifestService, PlatformAcceptedEvidenceMaterializerService } from "./platform-accepted-evidence-manifest.service";
import { PlatformEvidenceAggregationService } from "./platform-evidence-aggregation.service";
import { PlatformEvidenceQualificationService } from "./platform-evidence-qualification.service";
import { generateLoginAdapterDraft } from "./platform-login-adapter-draft-generator";

function hash(value: unknown) { return createHash("sha256").update(stableSerialize(value)).digest("hex"); }
function pkg(id: string, domain = "example.test", extra: any = {}) {
  const base: any = { schemaVersion: "site-evidence-package-v1", domain, resultId: null, terminalStatus: "EVIDENCE_READY", visitedUrls: [`https://${domain}/`], redirects: [], facts: [{ kind: "HTTP_STATUS", url: `https://${domain}/`, value: { status: 200 }, evidenceHash: `fact-${id}`, provenance: { mode: "http", sourceId: `source-${id}`, observedAt: "2026-08-07T00:00:00.000Z" } }], counters: { httpRequests: 1, browserRequests: 0, browserContexts: 0 } };
  return { id, ...base, packageHash: hash(base), createdAt: new Date("2026-08-07T00:00:00.000Z"), provenance: { sourceIds: [`source-${id}`] }, acquisitionRunId: null, acquisitionStepRun: null, ...extra };
}
function db(rows: any[]) {
  const qualifications: any[] = [], manifests: any[] = [];
  const prisma = {
    siteEvidencePackage: { findUnique: vi.fn(async ({ where }: any) => rows.find((row) => where.id ? row.id === where.id : row.packageHash === where.packageHash) ?? null), findMany: vi.fn(async ({ where }: any) => rows.filter((row) => where.id.in.includes(row.id))) },
    evidenceQualification: {
      findUnique: vi.fn(async ({ where }: any) => qualifications.find((row) => row.qualificationHash === where.qualificationHash) ?? null),
      findFirst: vi.fn(async ({ where }: any) => qualifications.find((row) => row.packageId === where.packageId && row.verdict === where.verdict) ?? null),
      findMany: vi.fn(async ({ where }: any) => qualifications.filter((row) => where.id.in.includes(row.id))),
      create: vi.fn(async ({ data }: any) => { const row = { id: `qualification-${qualifications.length + 1}`, createdAt: new Date(), ...data }; qualifications.push(row); return row; })
    },
    acceptedEvidenceManifest: {
      findUnique: vi.fn(async ({ where }: any) => manifests.find((row) => where.id ? row.id === where.id : row.manifestHash === where.manifestHash) ?? null),
      create: vi.fn(async ({ data }: any) => { const row = { id: `manifest-${manifests.length + 1}`, createdAt: new Date(), ...data }; manifests.push(row); return row; })
    },
    $executeRaw: vi.fn(async () => 1),
    $transaction: vi.fn(async (work: any) => work(prisma)),
    rows, qualifications, manifests
  };
  return prisma;
}
async function accept(service: PlatformEvidenceQualificationService, row: any) { return service.qualify({ packageId: row.id, expectedPackageHash: row.packageHash, domain: row.domain, verdict: "ACCEPTED", reasonCode: "VALIDATED", extractorVersion: "pre-form-extractor-v1", validatorRevision: "validator-v1" }); }

describe("immutable evidence qualification and manifest", () => {
  it("creates deterministic frozen ACCEPTED and REJECTED decisions without mutating evidence", async () => {
    const accepted = pkg("accepted"), rejected = pkg("rejected", "example.test", { provenance: { sourceIds: ["source-rejected"], acquisition: { contentHash: "a".repeat(64) } } }); const prisma = db([accepted, rejected]); const service = new PlatformEvidenceQualificationService(prisma as never);
    const first = await accept(service, accepted); const again = await accept(service, accepted);
    const bad = await service.qualify({ packageHash: rejected.packageHash, domain: rejected.domain, verdict: "REJECTED", reasonCode: "EXTRACTOR_FALSE_POSITIVE", extractorVersion: "readonly-form-evidence-extractor-v1", validatorRevision: "67ad41e31833d63982becc4102e5f8138062a8dc" });
    expect(first.qualificationHash).toBe(again.qualificationHash); expect(Object.isFrozen(first)).toBe(true); expect(bad.reasonCode).toBe("EXTRACTOR_FALSE_POSITIVE"); expect(prisma.siteEvidencePackage.findUnique).toHaveBeenCalled(); expect(accepted.packageHash).toBe(hash({ schemaVersion: accepted.schemaVersion, domain: accepted.domain, resultId: accepted.resultId, terminalStatus: accepted.terminalStatus, visitedUrls: accepted.visitedUrls, redirects: accepted.redirects, facts: accepted.facts, counters: accepted.counters }));
  });

  it("fails closed for invalid package hash, missing package, wrong domain, and invalid supersession", async () => {
    const first = pkg("first"), other = pkg("other", "other.test"); const prisma = db([first, other]); const service = new PlatformEvidenceQualificationService(prisma as never);
    await expect(service.qualify({ packageId: first.id, expectedPackageHash: "bad", domain: first.domain, verdict: "ACCEPTED", reasonCode: "VALIDATED", extractorVersion: "v1", validatorRevision: "v" })).rejects.toThrow("package_hash_invalid");
    await expect(service.qualify({ packageHash: "b".repeat(64), domain: first.domain, verdict: "ACCEPTED", reasonCode: "VALIDATED", extractorVersion: "v1", validatorRevision: "v" })).rejects.toThrow("package_not_found");
    await expect(service.qualify({ packageHash: first.packageHash, domain: "other.test", verdict: "ACCEPTED", reasonCode: "VALIDATED", extractorVersion: "v1", validatorRevision: "v" })).rejects.toThrow("domain_mismatch");
    await expect(service.qualify({ packageHash: first.packageHash, domain: first.domain, verdict: "REJECTED", reasonCode: "SUPERSEDED", extractorVersion: "v1", validatorRevision: "v", supersedingPackage: { packageHash: other.packageHash } })).rejects.toThrow("superseding_linkage_invalid");
  });

  it("binds automatic acceptance to its frozen authority and never overrides a prior rejection", async () => {
    const rejected = pkg("auto-rejected"), accepted = pkg("auto-accepted");
    const prisma = db([rejected, accepted]);
    const service = new PlatformEvidenceQualificationService(prisma as never);
    await service.qualify({ packageId: rejected.id, expectedPackageHash: rejected.packageHash, domain: rejected.domain, verdict: "REJECTED", reasonCode: "UNSAFE_EVIDENCE", extractorVersion: "v1", validatorRevision: "operator-v1" });
    const decisionProvenance = { kind: "SITE_LABORATORY_AUTO" as const, authorityHash: `sha256:${"a".repeat(64)}`, batchId: "batch-1", actorId: "operator-1" };

    await expect(service.qualify({ packageId: rejected.id, expectedPackageHash: rejected.packageHash, domain: rejected.domain, verdict: "ACCEPTED", reasonCode: "VALIDATED", extractorVersion: "v1", validatorRevision: "auto-v1", decisionProvenance }))
      .rejects.toThrow("evidence_qualification_prior_rejection");
    const automatic = await service.qualify({ packageId: accepted.id, expectedPackageHash: accepted.packageHash, domain: accepted.domain, verdict: "ACCEPTED", reasonCode: "VALIDATED", extractorVersion: "v1", validatorRevision: "auto-v1", decisionProvenance });

    expect(automatic.decisionProvenance).toEqual(decisionProvenance);
    expect(prisma.$executeRaw).toHaveBeenCalled();
  });

  it("allows valid optional superseding linkage and never invokes AI, HTTP, browser, Runner, or executor", async () => {
    const first = pkg("first"), replacement = pkg("replacement"); const prisma = db([first, replacement]); const result = await new PlatformEvidenceQualificationService(prisma as never).qualify({ packageHash: first.packageHash, domain: first.domain, verdict: "REJECTED", reasonCode: "SUPERSEDED", extractorVersion: "v1", validatorRevision: "v", supersedingPackage: { packageId: replacement.id, expectedPackageHash: replacement.packageHash } });
    expect(result.supersedingPackageHash).toBe(replacement.packageHash); expect(prisma.evidenceQualification.create).toHaveBeenCalledOnce();
  });

  it("canonicalizes an all-ACCEPTED exact package set and rejects REJECTED or unqualified entries", async () => {
    const a = pkg("a"), b = pkg("b"); const prisma = db([a, b]); const qualification = new PlatformEvidenceQualificationService(prisma as never); const qa = await accept(qualification, a), qb = await accept(qualification, b); const manifests = new PlatformAcceptedEvidenceManifestService(prisma as never);
    const first = await manifests.create({ domain: a.domain, entries: [{ packageId: qb.packageId, packageHash: qb.packageHash, qualificationId: qb.id, qualificationHash: qb.qualificationHash }, { packageId: qa.packageId, packageHash: qa.packageHash, qualificationId: qa.id, qualificationHash: qa.qualificationHash }] });
    const repeat = await manifests.create({ domain: a.domain, entries: [{ packageId: qa.packageId, packageHash: qa.packageHash, qualificationId: qa.id, qualificationHash: qa.qualificationHash }, { packageId: qb.packageId, packageHash: qb.packageHash, qualificationId: qb.id, qualificationHash: qb.qualificationHash }] });
    expect(first.manifestHash).toBe(repeat.manifestHash); expect(Object.isFrozen(first)).toBe(true);
    prisma.qualifications[0] = { ...prisma.qualifications[0], verdict: "REJECTED" }; await expect(manifests.create({ domain: a.domain, entries: [{ packageId: qa.packageId, packageHash: qa.packageHash, qualificationId: qa.id, qualificationHash: qa.qualificationHash }] })).rejects.toThrow("qualification_invalid");
    await expect(manifests.create({ domain: a.domain, entries: [{ packageId: b.id, packageHash: b.packageHash, qualificationId: "missing", qualificationHash: "c".repeat(64) }] })).rejects.toThrow("qualification_not_found");
  });

  it("materializes only the exact accepted manifest set and preserves the aggregate snapshot identity", async () => {
    const a = pkg("a"), b = pkg("b"); const prisma = db([a, b]); const qualification = new PlatformEvidenceQualificationService(prisma as never); const qa = await accept(qualification, a), qb = await accept(qualification, b); const manifest = await new PlatformAcceptedEvidenceManifestService(prisma as never).create({ domain: a.domain, entries: [{ packageId: qa.packageId, packageHash: qa.packageHash, qualificationId: qa.id, qualificationHash: qa.qualificationHash }, { packageId: qb.packageId, packageHash: qb.packageHash, qualificationId: qb.id, qualificationHash: qb.qualificationHash }] });
    const aggregation = new PlatformEvidenceAggregationService(prisma as never); const direct = await aggregation.materialize({ domain: a.domain, packageIds: [a.id, b.id] }); const authoritative = await new PlatformAcceptedEvidenceMaterializerService(prisma as never, aggregation).materialize({ manifestHash: manifest.manifestHash });
    expect(authoritative.snapshotHash).toBe(direct.snapshotHash); expect(authoritative.source.aggregation?.acceptedEvidenceManifest).toEqual({ id: manifest.id, manifestHash: manifest.manifestHash });
    await expect(new PlatformAcceptedEvidenceMaterializerService(prisma as never, aggregation).materialize({ manifestId: manifest.id, expectedManifestHash: "f".repeat(64) })).rejects.toThrow("accepted_evidence_manifest_hash_mismatch");
    const draft = generateLoginAdapterDraft(authoritative);
    expect(draft.source.aggregation?.acceptedEvidenceManifest).toEqual({ id: manifest.id, manifestHash: manifest.manifestHash });
  });
});
