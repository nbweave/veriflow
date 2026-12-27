/** Synthetic DB-shaped inputs only. No service startup, external requests or writes. */
export type ReadinessCase = {
  name: string;
  history?: "autonomous" | "assisted" | "mixed";
  outcome?: string | null;
  attemptStatus?: string;
  siteStatus?: string;
  automationAllowed?: boolean;
  adapter?: "APPROVED" | "REVOKED" | "PENDING_REVIEW" | "REJECTED" | "INVALID";
  candidateStatus?: string;
  factoryStatus?: string;
  missingEvidenceMetadata?: boolean;
  omitFactoryItem?: boolean;
  expectedConcern?: string;
};

export const READINESS_CASES: ReadinessCase[] = [
  { name: "historical success then failure", history: "autonomous", outcome: "PUBLIC_VERIFICATION_FAILED", expectedConcern: "LATEST_ATTEMPT_UNVERIFIED" },
  { name: "revoked adapter retains history", history: "autonomous", adapter: "REVOKED", expectedConcern: "ADAPTER_REVOKED" },
  { name: "automation disabled retains history", history: "autonomous", automationAllowed: false, expectedConcern: "AUTOMATION_DISABLED" },
  { name: "broken site retains history", history: "autonomous", siteStatus: "broken", expectedConcern: "SITE_BROKEN" },
  { name: "archived site retains history", history: "autonomous", siteStatus: "archived", expectedConcern: "SITE_ARCHIVED" },
  { name: "factory quarantine retains history", history: "autonomous", factoryStatus: "QUARANTINED", expectedConcern: "FACTORY_QUARANTINED" },
  { name: "factory degradation retains history", history: "autonomous", factoryStatus: "DEGRADED", expectedConcern: "FACTORY_DEGRADED" },
  { name: "approved adapter does not hide failure", adapter: "APPROVED", outcome: "PUBLIC_VERIFICATION_FAILED", expectedConcern: "LATEST_ATTEMPT_UNVERIFIED" },
  { name: "approved adapter does not hide quarantine", adapter: "APPROVED", factoryStatus: "QUARANTINED", expectedConcern: "FACTORY_QUARANTINED" },
  { name: "no history" },
  { name: "recent verified success", history: "autonomous", outcome: "VERIFIED_PUBLIC", adapter: "APPROVED" },
  { name: "approved adapter without placement", adapter: "APPROVED" },
  { name: "pending research", factoryStatus: "ENRICHING" },
  { name: "candidate pending review", candidateStatus: "STATIC_VALIDATED" },
  { name: "compiled adapter pending review", history: "autonomous", adapter: "PENDING_REVIEW" },
  { name: "running attempt retains current status", history: "autonomous", attemptStatus: "RUNNING", outcome: null },
  { name: "missing historical date and version", history: "autonomous", missingEvidenceMetadata: true },
  { name: "latest assisted evidence with earlier autonomous success", history: "mixed" },
  { name: "rejected adapter", adapter: "REJECTED", expectedConcern: "ADAPTER_REJECTED" },
  { name: "invalid approval", adapter: "INVALID", expectedConcern: "ADAPTER_INVALID" },
  { name: "invalid candidate", candidateStatus: "INVALID", expectedConcern: "CANDIDATE_INVALID" },
  { name: "temporary terminal outcome is not degradation", outcome: "HUMAN_REQUIRED", expectedConcern: "LATEST_ATTEMPT_UNVERIFIED" },
];

export function readinessFixture(cases: ReadinessCase[]) {
  const queries: Array<{ model: string; input: any }> = [];
  const date = new Date("2026-09-09T12:00:00.000Z");
  const sites = cases.map((value, index) => ({ id: `site-${index}`, domain: `site-${index}.example.test`, status: value.siteStatus ?? "active", automationAllowed: value.automationAllowed ?? true }));
  const contract = (index: number) => ({ exactDomain: sites[index]!.domain, accountRoute: "ACCOUNTLESS" });
  const approval = (value: ReadinessCase, index: number) => value.adapter === "PENDING_REVIEW" || value.adapter === "REJECTED" ? null : ({
    domain: sites[index]!.domain, contractHash: value.adapter === "INVALID" ? "invalid" : "synthetic-hash", candidateRef: "synthetic-candidate", publicEvidenceId: "synthetic-proof",
    revokedAt: value.adapter === "REVOKED" ? date : null,
  });
  const attempts = cases.flatMap((value, index) => value.outcome !== undefined || value.attemptStatus ? [{
    id: `latest-${index}`, siteId: sites[index]!.id, conveyorId: `conveyor-${index}`, platformRunId: null,
    status: value.attemptStatus ?? "TERMINAL", outcome: value.outcome ?? null,
    blockerCode: value.outcome && value.outcome !== "VERIFIED_PUBLIC" ? value.outcome : null,
    accountProven: false, verifiedPublic: value.outcome === "VERIFIED_PUBLIC", operatorInterventions: 0,
    createdAt: new Date("2026-09-10T09:00:00.000Z"), conveyor: { status: "COMPLETED", projectRunId: "synthetic-project-run" },
  }] : []);
  const evidence = cases.flatMap((value, index) => !value.history ? [] : (value.history === "mixed" ? [1, 0] : [value.history === "assisted" ? 1 : 0]).map((operatorInterventions, ordinal) => ({
    id: `history-${index}-${ordinal}`, siteId: sites[index]!.id, operatorInterventions,
    adapterVersionId: value.missingEvidenceMetadata ? null : `historical-version-${index}-${ordinal}`,
    placementEvidence: { publicUrl: `https://${sites[index]!.domain}/result-${ordinal}`, checkedAt: value.missingEvidenceMetadata ? null : date, verificationStatus: "verified", sourceLane: "VNEXT" },
  })));
  const reader = (model: string, result: any | ((input: any) => any)) => ({ findMany: async (input: any) => {
    queries.push({ model, input });
    return typeof result === "function" ? result(input) : result;
  } });
  const forbidden = () => { throw new Error("Unexpected mutation or provider call in read-model test"); };
  const prisma = {
    site: reader("site", sites),
    vNextAdapterCandidateDraft: reader("candidate", cases.flatMap((value, index) => value.candidateStatus ? [{ id: `candidate-${index}`, siteId: sites[index]!.id, status: value.candidateStatus, contract: null, createdAt: date }] : [])),
    adapterPlatformBinding: reader("binding", cases.flatMap((value, index) => value.adapter === "APPROVED" || value.adapter === "REVOKED" ? [{ domain: sites[index]!.domain, adapterVersionId: `current-version-${index}`, adapterVersion: { contract: contract(index), vnextApproval: approval(value, index) } }] : [])),
    adapterVersion: reader("version", cases.flatMap((value, index) => value.adapter ? [{ id: `current-version-${index}`, version: 2, contract: contract(index), adapter: { status: value.adapter === "REJECTED" ? "quarantined" : "production" }, vnextApproval: approval(value, index) }] : [])),
    placementConveyorAttempt: reader("attempt", (input: any) => input.distinct ? attempts : input.select.placementEvidence ? evidence.filter((row) => input.where.siteId.in.includes(row.siteId)) : evidence.map(({ siteId, operatorInterventions }) => ({ siteId, operatorInterventions }))),
    adapterFactoryCandidate: reader("factoryCandidate", cases.flatMap((value, index) => value.factoryStatus ? [{ siteId: sites[index]!.id, status: value.factoryStatus }] : [])),
    adapterFactoryCostEvent: { aggregate: async () => ({ _sum: { amountUsd: 0 } }) },
    adapterFactoryBatch: reader("batch", []), placementConveyor: reader("conveyor", []), resourceLease: reader("lease", []),
    siteAccountCredential: reader("credential", []), platformAccount: reader("account", []), adapterFactoryBatchSite: reader("batchSite", []),
    $transaction: forbidden,
  };
  const factory = { dashboard: async (input: { siteIds: string[] }) => ({ items: sites.flatMap((site, index) => input.siteIds.includes(site.id) && !cases[index]!.omitFactoryItem ? [{ siteId: site.id, domain: site.domain, blockers: [], spentUsd: 0, estimatedRemainingUsd: 0 }] : []) }), createHttpBatch: forbidden, stopHttpBatch: forbidden };
  const queue = { addAdapterFactoryWorkJob: forbidden };
  const registry = { approve: forbidden, reject: forbidden };
  return { prisma, factory, queue, registry, queries };
}
