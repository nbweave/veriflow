import type { SiteAccountRoute, SiteState } from "./site-laboratory-presenter";
import type { EvidenceProvenance, LaboratoryAttempt, SiteReadinessFacts } from "./site-readiness-presenter";
export type WorkAction = "PAUSE" | "RESUME" | "STOP";
export type SiteStateFilter = SiteState | "ATTENTION" | "ALL";

export interface LaboratorySite {
  siteId: string;
  domain: string;
  state: SiteState;
  readiness?: Partial<SiteReadinessFacts> | null;
  latestAttempt?: LaboratoryAttempt | null;
  blockerCode: string | null;
  adapter: {
    candidateId: string | null;
    candidateStatus: string | null;
    adapterVersionId: string | null;
    version: number | null;
    reviewState: "PENDING_REVIEW" | "APPROVED" | "REJECTED" | "REVOKED" | "INVALID" | null;
    approved: boolean;
  };
  account: { route: SiteAccountRoute; state: "NOT_REQUIRED" | "MISSING" | "READY" | "PROVEN" };
  evidence: EvidenceProvenance & { count: number; publicUrl: string | null; verifiedAt: string | null; autonomous: boolean; humanAssisted: boolean };
  latestRun: { id: string; kind: "FACTORY_BATCH" | "CONVEYOR"; status: string; outcome: string | null } | null;
  cost: { actualUsd: number; estimatedRemainingUsd: number };
  handoff: { state: "AVAILABLE" | "ACTIVE" | "VERIFYING"; runId: string; expiresAt: string | null } | null;
}

export interface LaboratoryResponse {
  summary: {
    totalSites: number;
    historicallyVerifiedSiteCount?: number | null;
    approvedAdapterSiteCount?: number | null;
    attentionSiteCount?: number | null;
    newCount: number;
    researchingCount: number;
    candidateReadyCount: number;
    adapterReadyCount: number;
    runningCount: number;
    verifiedPublicCount: number;
    autonomousVerifiedPublicCount: number;
    humanAssistedVerifiedPublicCount: number;
    needsAttentionCount: number;
    actualCostUsd: number;
  };
  currentWork: Array<{
    id: string;
    kind: "FACTORY_BATCH" | "CONVEYOR";
    status: string;
    domains: string[];
    startedAt: string | null;
    finishedAt: string | null;
    projectId?: string | null;
    projectNumber?: string | null;
    allowedActions: WorkAction[];
  }>;
  sites: LaboratorySite[];
  pagination: { total: number; limit: number; offset: number };
}

export interface PreparationPreview {
  schemaVersion: "site-laboratory-preparation-preview/v1";
  kind: "PREPARE_ADAPTER";
  previewHash: string;
  researchPreviewHash: string;
  admitted: boolean;
  selected: Array<{ siteId: string; domain: string; readiness: { mode: string; score: number; reasons: string[] }; permission: { permissionEvidenceId: string } | null }>;
  excluded: Array<{ siteId: string; domain: string | null; reasonCode: string; reason: string }>;
  limits: {
    concurrency: number;
    perSiteExpectedHttpRequests: number;
    perSiteMaxHttpRequests: number;
    expectedHttpRequests: number;
    maxHttpRequests: number;
    estimatedCostUsd: number;
    maxBatchUsd: number;
    maxAiCalls: number;
    maxAiUsd: number;
  };
  sideEffects: { httpRequests: 0; openAiCalls: 0; browserContexts: 0; queueJobs: 0; persistedBatches: 0; persistedCostEvents: 0 };
}

export interface CandidateProject {
  id: string;
  number: string;
  status: string;
  placementWorkflow: "direct" | "forum_approval";
}

export type CurrentWork = LaboratoryResponse["currentWork"][number];
