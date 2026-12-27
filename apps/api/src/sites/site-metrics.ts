export interface SiteMetricsSnapshot {
  totalRuns: number;
  successfulRuns: number;
  failedRuns: number;
  retryableFailures: number;
  manualReviewFailures: number;
  averageDurationMs: number | null;
  lastDurationMs: number | null;
  fastestDurationMs: number | null;
  slowestDurationMs: number | null;
}

export type SiteRunOutcome = "succeeded" | "retrying" | "manual_review" | "dead_letter" | "failed";

export interface SiteRunMetricsInput {
  outcome: SiteRunOutcome;
  durationMs: number | null;
}

export function nextSiteMetrics(current: SiteMetricsSnapshot | null, input: SiteRunMetricsInput): SiteMetricsSnapshot {
  const base = current ?? {
    totalRuns: 0,
    successfulRuns: 0,
    failedRuns: 0,
    retryableFailures: 0,
    manualReviewFailures: 0,
    averageDurationMs: null,
    lastDurationMs: null,
    fastestDurationMs: null,
    slowestDurationMs: null
  };
  const totalRuns = base.totalRuns + 1;
  const failed = input.outcome !== "succeeded";
  const durationMs = input.durationMs;

  return {
    totalRuns,
    successfulRuns: base.successfulRuns + (input.outcome === "succeeded" ? 1 : 0),
    failedRuns: base.failedRuns + (failed ? 1 : 0),
    retryableFailures: base.retryableFailures + (input.outcome === "retrying" ? 1 : 0),
    manualReviewFailures: base.manualReviewFailures + (input.outcome === "manual_review" ? 1 : 0),
    averageDurationMs: updateAverage(base.averageDurationMs, base.totalRuns, durationMs),
    lastDurationMs: durationMs,
    fastestDurationMs: durationMs === null ? base.fastestDurationMs : Math.min(base.fastestDurationMs ?? durationMs, durationMs),
    slowestDurationMs: durationMs === null ? base.slowestDurationMs : Math.max(base.slowestDurationMs ?? durationMs, durationMs)
  };
}

export function siteSuccessRate(metrics?: Pick<SiteMetricsSnapshot, "totalRuns" | "successfulRuns"> | null): number | null {
  if (!metrics?.totalRuns) return null;
  return Math.round((metrics.successfulRuns / metrics.totalRuns) * 1000) / 10;
}

function updateAverage(currentAverage: number | null, previousRuns: number, durationMs: number | null): number | null {
  if (durationMs === null) return currentAverage;
  if (!previousRuns || currentAverage === null) return durationMs;
  return Math.round((currentAverage * previousRuns + durationMs) / (previousRuns + 1));
}
