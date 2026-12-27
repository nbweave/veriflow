import { afterEach, describe, expect, it, vi } from "vitest";
import { PlatformAcceptedEvidenceManifestService, PlatformAcceptedEvidenceMaterializerService } from "./platform-accepted-evidence-manifest.service";
import { PlatformEvidenceAggregationService } from "./platform-evidence-aggregation.service";
import { PlatformEvidenceQualificationService } from "./platform-evidence-qualification.service";
import { PlatformSiteEvidencePackageService } from "./platform-site-evidence-package.service";

const now = new Date();
const observedAt = new Date(now.getTime() - 60_000);
const contentHash = "a".repeat(64);
const site = { id: "site-1", domain: "example.test", url: "https://example.test/", status: "active", automationAllowed: true, disabledUntil: null, humanGateProvenance: [] };
const permission = { id: "permission-1", siteId: site.id, evidenceType: "public-registration-reviewed", registrySource: "operator-registry", registryDigest: "b".repeat(64), scope: ["content:publish", "automation:execute"], validUntil: null, revokedAt: null, createdAt: new Date(observedAt.getTime() - 60_000) };
const enrichment = {
  id: "http-1", siteId: site.id, sourceUrl: site.url, finalUrl: site.url, observedAt, mode: "http", httpStatus: 200,
  visitedUrls: [site.url], redirects: [], pageSummaries: [{ url: site.url, finalUrl: site.url, status: 200, title: "Example", semanticPageType: "PLACEMENT", forms: [{ formIndex: 0, semanticType: "PLACEMENT", action: site.url, fields: [{ name: "url", type: "url" }], buttons: ["Publish"] }], controls: [{ formIndex: 0, label: "URL" }], labels: ["URL"], buttons: ["Publish"], links: [], frameworkHints: [] }],
  observedEntrypoints: { placement: site.url }, captchaMarkers: [], blockedReason: null, policyUncertain: false, requestCount: 2, pagesAttempted: 1, pagesSucceeded: 1,
  sanitizationVersion: "anonymous-enrichment-v2", contentHash
};
const browserObservation = {
  id: "browser-1", siteId: site.id, batchId: "batch-1", sourceUrl: site.url, finalUrl: site.url, observedAt, title: "Example editor", pageStatus: 200,
  frameworkHints: ["spa"], observedEntrypoints: { placement: [site.url] }, semanticTargets: [{ kind: "field", label: "URL" }],
  forms: [{ action: site.url, method: "POST", fields: [{ name: "url", type: "url" }], buttons: ["Publish"] }], inputs: [{ name: "url", type: "url" }], buttons: ["Publish"], labels: ["URL"],
  captchaMarkers: [], botWallMarkers: [], blockedReason: null, requestCount: 7, browserContexts: 1, sanitizationVersion: "anonymous-browser-observation-v6", contentHash: "c".repeat(64),
  pageObservations: [{ approvedUrl: site.url, finalUrl: site.url, httpStatus: 200, forms: [{ formIndex: 0, action: site.url, method: "POST", fields: [{ name: "url", type: "url" }], buttons: ["Publish"] }], semanticTargets: [{ kind: "input", targetType: "field", tag: "input", type: "url", name: "url", cssHint: '[name="url"]', formIndex: 0 }, { kind: "button", targetType: "button", tag: "button", type: "button", formIndex: 0, visibleText: "Publish", runtimeActivation: "DOM_HANDLER" }], typedEvidence: [{ type: "ENTRYPOINT", value: site.url }, { type: "CONTROL_TARGET", value: "url", evidenceHash: "d".repeat(64) }], sanitizationVersion: "browser-page-observation-v5" }]
};

describe("PlatformSiteEvidencePackageService", () => {
  it.each(["candidate", "active"])("materializes one exact %s-site HTTP observation into an idempotent unqualified package", async (status) => {
    const db = database(); const service = new PlatformSiteEvidencePackageService(db as never);
    db.rows.site.status = status;
    const input = { siteId: site.id, permissionEvidenceId: permission.id, source: { id: enrichment.id, expectedContentHash: contentHash } };
    const first = await service.materializeHttp(input); const again = await service.materializeHttp(input);

    expect(first.package).toMatchObject({ resultId: null, domain: site.domain, terminalStatus: "EVIDENCE_READY" });
    expect(first.qualificationStatus).toBe("UNQUALIFIED"); expect(first.nextAction).toBe("AUTONOMOUS_QUALIFICATION_READY");
    expect((first.package.facts as any[]).map((fact) => fact.kind)).toEqual(expect.arrayContaining(["HTTP_STATUS", "PAGE_TITLE", "FORM", "CONTROL", "POLICY_PERMISSION"]));
    expect((first.package.facts as any[]).find((fact) => fact.kind === "POLICY_PERMISSION")?.value).toMatchObject({ sourceIdentity: first.sourceIdentity, sourceSnapshotHash: first.sourceSnapshotHash, observerContentHash: contentHash });
    expect(first.package.provenance).toMatchObject({ acquisition: { contentHash: first.sourceSnapshotHash, observerContentHash: contentHash, permissionEvidenceId: permission.id, sourceIdentity: first.sourceIdentity } });
    expect(again.package.packageHash).toBe(first.package.packageHash); expect(db.siteEvidencePackage.create).toHaveBeenCalledOnce();
  });

  it.each(["anonymous-enrichment-v2", "anonymous-enrichment-v3", "anonymous-enrichment-v4"])("materializes a stored %s HTTP row", async (version) => {
    const db = database(); db.rows.enrichment.sanitizationVersion = version;
    const result = await new PlatformSiteEvidencePackageService(db as never).materializeHttp({ siteId: site.id, source: { id: enrichment.id, expectedContentHash: contentHash } });
    expect((result.package.facts as any[]).find((fact) => fact.kind === "AUTONOMOUS_RESEARCH")?.value).toMatchObject({ sanitizationVersion: version });
  });

  it.each(["anonymous-enrichment-v1", "anonymous-enrichment-v5", ""])("refuses an HTTP row of unknown version %j", async (version) => {
    const db = database(); db.rows.enrichment.sanitizationVersion = version;
    await expect(new PlatformSiteEvidencePackageService(db as never).materializeHttp({ siteId: site.id, source: { id: enrichment.id, expectedContentHash: contentHash } })).rejects.toThrow("selected_site_evidence_source_invalid");
    expect(db.siteEvidencePackage.create).not.toHaveBeenCalled();
  });

  it.each(["P2002", "P2034"])("retries one bounded Prisma %s materialization conflict", async (code) => {
    const db = database(); const run = db.$transaction.getMockImplementation()!;
    db.$transaction.mockRejectedValueOnce(Object.assign(new Error("retryable"), { code })).mockImplementation(run);
    const result = await new PlatformSiteEvidencePackageService(db as never).materializeHttp({ siteId: site.id, permissionEvidenceId: permission.id, source: { id: enrichment.id, expectedContentHash: contentHash } });
    expect(result.package.packageHash).toMatch(/^[a-f0-9]{64}$/u);
    expect(db.$transaction).toHaveBeenCalledTimes(2);
  });

  it("keeps package creation fail-closed for unsafe authority or source lineage", async () => {
    for (const mutate of [
      (db: ReturnType<typeof database>) => { db.rows.enrichment.pageSummaries[0].finalUrl = "https://outside.test/"; }
    ]) {
      const db = database(); mutate(db);
      await expect(new PlatformSiteEvidencePackageService(db as never).materializeHttp({ siteId: site.id, permissionEvidenceId: permission.id, source: { id: enrichment.id, expectedContentHash: contentHash } })).rejects.toThrow();
      expect(db.siteEvidencePackage.create).not.toHaveBeenCalled();
    }
  });

  it("materializes an exact bounded browser observation with its real request and context counters", async () => {
    const db = database(); const result = await new PlatformSiteEvidencePackageService(db as never).materializeBrowser({ siteId: site.id, permissionEvidenceId: permission.id, source: { id: browserObservation.id, expectedContentHash: browserObservation.contentHash } });
    expect(result.package.counters).toEqual({ httpRequests: 0, browserRequests: 7, browserContexts: 1 });
    expect((result.package.facts as any[]).map((fact) => fact.kind)).toEqual(expect.arrayContaining(["HTTP_STATUS", "FORM", "CONTROL", "POLICY_PERMISSION"]));
    expect((result.package.facts as any[]).find((fact) => fact.kind === "CONTROL" && fact.value.visibleText === "Publish")?.value).toMatchObject({ formIndex: 0, type: "button", runtimeActivation: "DOM_HANDLER" });
    expect(result.package.provenance).toMatchObject({ acquisition: { batchId: "batch-1", routePolicyVersion: "anonymous-readonly-route-v3" } });
    expect(result.qualificationStatus).toBe("UNQUALIFIED");
  });

  it("packages a browser page's typed notice item as an EMAIL_VERIFICATION_NOTICE fact without any version change", async () => {
    const db = database();
    db.rows.browser.pageObservations[0].typedEvidence.push({ type: "EMAIL_VERIFICATION_NOTICE", value: "MAGIC_LINK", evidenceHash: "e".repeat(64) });
    const result = await new PlatformSiteEvidencePackageService(db as never).materializeBrowser({ siteId: site.id, source: { id: browserObservation.id, expectedContentHash: browserObservation.contentHash } });
    expect((result.package.facts as any[]).filter((fact) => fact.kind === "EMAIL_VERIFICATION_NOTICE").map((fact) => ({ url: fact.url, value: fact.value }))).toEqual([{ url: site.url, value: { shape: "MAGIC_LINK" } }]);
    expect((result.package.facts as any[]).find((fact) => fact.kind === "AUTONOMOUS_RESEARCH")?.value).toMatchObject({ sanitizationVersion: "anonymous-browser-observation-v6" });
  });

  it("rejects browser evidence that is not bound to the current exact route policy", async () => {
    const db = database(); db.rows.batch.sites[0].riskReview.runtime.routePolicyVersion = "anonymous-readonly-route-v2";
    await expect(new PlatformSiteEvidencePackageService(db as never).materializeBrowser({ siteId: site.id, permissionEvidenceId: permission.id, source: { id: browserObservation.id, expectedContentHash: browserObservation.contentHash } })).rejects.toThrow("selected_site_evidence_source_invalid");
    expect(db.siteEvidencePackage.create).not.toHaveBeenCalled();
  });

  it("selects only observations that the materializer can consume", async () => {
    const db = database();
    const service = new PlatformSiteEvidencePackageService(db as never);
    expect(await service.findEligibleBrowserObservation(site.id)).toMatchObject({ id: browserObservation.id });
    db.rows.batch.sites[0].status = "enrichment_insufficient";
    expect(await service.findEligibleBrowserObservation(site.id)).toBeNull();
    db.rows.batch.sites[0].status = "enrichment_useful";
    db.rows.batch.sites[0].result.browserObservationId = "different-observation";
    expect(await service.findEligibleBrowserObservation(site.id)).toBeNull();
  });

  it("rejects a browser package when any page uses an older evidence schema", async () => {
    const db = database(); db.rows.browser.pageObservations[0].sanitizationVersion = "browser-page-observation-v3";
    await expect(new PlatformSiteEvidencePackageService(db as never).materializeBrowser({ siteId: site.id, permissionEvidenceId: permission.id, source: { id: browserObservation.id, expectedContentHash: browserObservation.contentHash } })).rejects.toThrow("selected_site_evidence_source_invalid");
    expect(db.siteEvidencePackage.create).not.toHaveBeenCalled();
  });

  it("rejects a browser package whose only useful-looking evidence is page metadata", async () => {
    const db = database();
    db.rows.browser.semanticTargets = [];
    db.rows.browser.forms = [];
    db.rows.browser.inputs = [];
    db.rows.browser.buttons = [];
    db.rows.browser.labels = [];
    db.rows.browser.observedEntrypoints = {};
    db.rows.browser.pageObservations[0].forms = [];
    db.rows.browser.pageObservations[0].semanticTargets = [];
    db.rows.browser.pageObservations[0].typedEvidence = [];

    await expect(new PlatformSiteEvidencePackageService(db as never).materializeBrowser({ siteId: site.id, permissionEvidenceId: permission.id, source: { id: browserObservation.id, expectedContentHash: browserObservation.contentHash } })).rejects.toThrow("selected_site_evidence_source_insufficient");
    expect(db.siteEvidencePackage.create).not.toHaveBeenCalled();
  });

  it("requires explicit qualification and manifest selection before materializing authoritative state", async () => {
    const db = database(); const packaged = await new PlatformSiteEvidencePackageService(db as never).materializeHttp({ siteId: site.id, permissionEvidenceId: permission.id, source: { id: enrichment.id, expectedContentHash: contentHash } });
    expect(db.rows.qualifications).toHaveLength(0); expect(db.rows.manifests).toHaveLength(0);

    await expect(new PlatformEvidenceQualificationService(db as never).qualify({ packageId: packaged.package.id, expectedPackageHash: packaged.package.packageHash, domain: site.domain, verdict: "ACCEPTED", reasonCode: "VALIDATED", extractorVersion: "operator-typo", validatorRevision: "operator-review-v1" })).rejects.toThrow("evidence_qualification_extractor_version_mismatch");

    const qualification = await new PlatformEvidenceQualificationService(db as never).qualify({ packageId: packaged.package.id, expectedPackageHash: packaged.package.packageHash, domain: site.domain, verdict: "ACCEPTED", reasonCode: "VALIDATED", extractorVersion: "selected-site-evidence-package-v1", validatorRevision: "operator-review-v1" });
    const manifest = await new PlatformAcceptedEvidenceManifestService(db as never).create({ domain: site.domain, entries: [{ packageId: packaged.package.id, packageHash: packaged.package.packageHash, qualificationId: qualification.id, qualificationHash: qualification.qualificationHash }] });
    const snapshot = await new PlatformAcceptedEvidenceMaterializerService(db as never, new PlatformEvidenceAggregationService(db as never)).materialize({ manifestId: manifest.id, expectedManifestHash: manifest.manifestHash });

    expect(snapshot.source.aggregation?.acceptedEvidenceManifest).toEqual({ id: manifest.id, manifestHash: manifest.manifestHash });
    expect(snapshot.pages[0]?.httpStatus).toEqual({ state: "observed", value: 200 });
  });
});

/** Golden selected packages for stored notice-free observations, captured on the interface base b151980 before any P9
 * product change: a stored v2 HTTP row and a stored v6 browser row with v5 pages must keep materializing into exactly
 * these packages (autonomous research authority, as Site Laboratory uses it). */
describe("notice-free selected packages stay byte-identical", () => {
  afterEach(() => { vi.useRealTimers(); });

  it("materializes a stored v2 HTTP row into the same package", async () => {
    vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(new Date("2026-10-01T00:01:00.000Z"));
    const db = database(); db.rows.enrichment.observedAt = new Date("2026-10-01T00:00:00.000Z");
    const result = await new PlatformSiteEvidencePackageService(db as never).materializeHttp({ siteId: site.id, source: { id: enrichment.id, expectedContentHash: contentHash } });
    expectPackageGolden("httpV2", { packageHash: result.package.packageHash, sourceSnapshotHash: result.sourceSnapshotHash, sourceIdentity: result.sourceIdentity });
  });

  it("materializes a stored v6 browser row with v5 pages into the same package", async () => {
    vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(new Date("2026-10-01T00:01:00.000Z"));
    const db = database(); db.rows.browser.observedAt = new Date("2026-10-01T00:00:00.000Z");
    const result = await new PlatformSiteEvidencePackageService(db as never).materializeBrowser({ siteId: site.id, source: { id: browserObservation.id, expectedContentHash: browserObservation.contentHash } });
    expectPackageGolden("browserV6", { packageHash: result.package.packageHash, sourceSnapshotHash: result.sourceSnapshotHash, sourceIdentity: result.sourceIdentity });
  });
});

const PACKAGE_GOLDEN: Record<"httpV2" | "browserV6", { packageHash: string; sourceSnapshotHash: string; sourceIdentity: string }> = {
  httpV2: { packageHash: "122584a7746b193e3a7f90ba38273bee74a83525465709e93c43657f1cfe6805", sourceSnapshotHash: "ff2463b525d6fbdebd7bfc64b1e7ed5ad09ab08ebfffe0cb922c682b4f139aa5", sourceIdentity: "4feebec8704af03242d3ed813e200fe528f7ce6e5008caf6fcd1438ce43ac871" },
  browserV6: { packageHash: "4694181caccd137482da458adde1e726872070a8380debddef8cd5f07b735d01", sourceSnapshotHash: "4763dbc6aca7f07f27b2b0a0eccb5ace80f61ea801081b91ef277d4569a9fc9e", sourceIdentity: "8e6acfada5556c063015c4cd71bafa34bc8adb502967b5c632f78149c7b03684" },
};
function expectPackageGolden(name: keyof typeof PACKAGE_GOLDEN, actual: { packageHash: string; sourceSnapshotHash: string; sourceIdentity: string }) { expect(actual).toEqual(PACKAGE_GOLDEN[name]); }

function database() {
  const packages: any[] = [], qualifications: any[] = [], manifests: any[] = [];
  const batch = { id: "batch-1", type: "BROWSER_OBSERVATION_ONLY", sites: [{ status: "enrichment_useful", riskReview: { runtime: { routePolicyVersion: "anonymous-readonly-route-v3" } }, result: { browserObservationId: browserObservation.id } }] };
  const rows = { site: structuredClone(site), permission: structuredClone(permission), enrichment: structuredClone(enrichment), browser: structuredClone(browserObservation), batch: structuredClone(batch), packages, qualifications, manifests };
  const tx: any = {
    site: { findUnique: vi.fn(async () => rows.site) },
    sitePermissionEvidence: { findUnique: vi.fn(async () => rows.permission) },
    anonymousSiteEnrichment: { findUnique: vi.fn(async () => rows.enrichment) },
    browserSiteObservation: { findMany: vi.fn(async () => [rows.browser]), findUnique: vi.fn(async () => rows.browser) },
    adapterFactoryBatch: { findUnique: vi.fn(async () => rows.batch) },
    siteEvidencePackage: {
      findUnique: vi.fn(async ({ where }: any) => packages.find((row) => row.packageHash === where.packageHash || row.id === where.id) ?? null),
      findMany: vi.fn(async ({ where }: any) => packages.filter((row) => where.id.in.includes(row.id))),
      create: vi.fn(async ({ data }: any) => { const row = { id: `package-${packages.length + 1}`, createdAt: new Date(), acquisitionRunId: null, acquisitionStepRun: null, ...data }; packages.push(row); return row; })
    },
    evidenceQualification: {
      findUnique: vi.fn(async ({ where }: any) => qualifications.find((row) => row.qualificationHash === where.qualificationHash) ?? null),
      findFirst: vi.fn(async ({ where }: any) => qualifications.find((row) => row.packageId === where.packageId && row.verdict === where.verdict) ?? null),
      findMany: vi.fn(async ({ where }: any) => qualifications.filter((row) => where.id.in.includes(row.id))),
      create: vi.fn(async ({ data }: any) => { const row = { id: `qualification-${qualifications.length + 1}`, createdAt: new Date(), ...data }; qualifications.push(row); return row; })
    },
    acceptedEvidenceManifest: {
      findUnique: vi.fn(async ({ where }: any) => manifests.find((row) => where.id ? row.id === where.id : row.manifestHash === where.manifestHash) ?? null),
      create: vi.fn(async ({ data }: any) => { const row = { id: `manifest-${manifests.length + 1}`, createdAt: new Date(), ...data }; manifests.push(row); return row; })
    }
  };
  return Object.assign(tx, { $executeRaw: vi.fn(async () => 1), $transaction: vi.fn(async (run: (value: typeof tx) => Promise<unknown>) => run(tx)), rows });
}
