export const SPRINT500_BATCH_QUEUE_NAME = "sprint500-batches";
export const SPRINT500_BATCH_QUEUE_JOB_NAME = "sprint500-batch";
export const SPRINT500_OPERATOR_BATCH_DOMAIN_LIMIT = 100;

export type Sprint500ReadOnlyBatchKind = "scan" | "placement_scan";
/** @deprecated Compatibility only for mutation payloads queued before Sprint500 execution retirement. */
export type Sprint500RetiredMutationBatchKind = "registration" | "placement";
export type Sprint500BatchKind = Sprint500ReadOnlyBatchKind | Sprint500RetiredMutationBatchKind;
export type Sprint500CmsFamilyFilter = "xenforo" | "phpbb" | "wordpress";

export interface PlacementConveyorQueueData {
  /** @deprecated Compatibility only for jobs queued before the dedicated conveyor queue cutover. */
  kind: "placement_conveyor";
  conveyorId: string;
  attemptId: string;
  requestedAt: string;
  source: "placement_conveyor";
}

export interface Sprint500OperatorBatchQueueData {
  kind: Sprint500ReadOnlyBatchKind;
  domains: string[];
  batchSize: number;
  concurrency: number;
  proxyLimit?: number;
  sessionLimit?: number;
  processWithCaptcha?: boolean;
  emailActivationEnabled?: boolean;
  cmsFamily?: Sprint500CmsFamilyFilter;
  forceSelected?: boolean;
  retryTechnicalOnly?: boolean;
  retryFailed?: boolean;
  repairFailed?: boolean;
  requestedByUserId?: string | null;
  requestedAt: string;
  source: "operator_ui";
}

export interface Sprint500RetiredMutationQueueData extends Omit<Sprint500OperatorBatchQueueData, "kind"> {
  /** @deprecated The worker rejects this payload without executing it. */
  kind: Sprint500RetiredMutationBatchKind;
}

export type Sprint500BatchQueueData =
  | Sprint500OperatorBatchQueueData
  | Sprint500RetiredMutationQueueData
  | PlacementConveyorQueueData;

export type Sprint500ScanBatchState = "queued" | "scanning" | "completed" | "failed";

export interface Sprint500ScanBatchStats {
  total: number;
  processed: number;
  detected: number;
  readyNoCaptcha: number;
  readyWithCaptcha: number;
  deferred: number;
  failed: number;
  retryableFailed: number;
  proxyUnavailable: boolean;
  directAttempts: number;
  proxyFallbackAttempts: number;
  proxyFallbackSkipped: number;
  directRouteAttempts: number;
  proxyRouteAttempts: number;
  byReason: Record<string, number>;
  totalDurationMs: number;
}

export interface Sprint500ScanBatchSummary {
  batchId: string;
  state: Sprint500ScanBatchState;
  domains: string[];
  batchSize: number;
  requestedAt: string;
  startedAt?: string | null;
  finishedAt?: string | null;
  retryTechnicalOnly: boolean;
  stats: Sprint500ScanBatchStats;
  failedReason?: string | null;
}

export interface Sprint500PlacementScanBatchStats {
  total: number;
  processed: number;
  opportunitiesFound: number;
  withCaptcha: number;
  readyDirect: number;
  accountRequired: number;
  candidateFound: number;
  noSurface: number;
  deferred: number;
  failed: number;
  retryableFailed: number;
  proxyUnavailable: boolean;
  directAttempts: number;
  proxyFallbackAttempts: number;
  proxyFallbackSkipped: number;
  directRouteAttempts: number;
  proxyRouteAttempts: number;
  byReason: Record<string, number>;
  byPlacementType: Record<string, number>;
  totalDurationMs: number;
}

export interface Sprint500PlacementScanBatchSummary {
  batchId: string;
  state: Sprint500ScanBatchState;
  domains: string[];
  batchSize: number;
  requestedAt: string;
  startedAt?: string | null;
  finishedAt?: string | null;
  stats: Sprint500PlacementScanBatchStats;
  failedReason?: string | null;
}
