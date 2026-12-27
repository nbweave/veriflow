export type DiscoveryTab = "candidates" | "runs" | "exclusions";

export interface DiscoveryRunLike {
  id: string;
  status: string;
  capabilities?: Record<string, unknown> | null;
  stats?: {
    byStatus?: Record<string, number>;
  } | null;
}

export interface DiscoveryCandidateLike {
  status: string;
}

export interface DiscoveryRunActions {
  start: boolean;
  repeat: boolean;
  cancel: boolean;
  retry: boolean;
  ahrefs: boolean;
  export: boolean;
}

export interface DiscoveryQueuedRunLike {
  name?: string;
  queue?: { enqueued?: boolean; error?: string } | null;
}

const DISCOVERY_TABS = new Set<DiscoveryTab>(["candidates", "runs", "exclusions"]);
const ACTIVE_RUN_STATUSES = new Set(["queued", "running"]);
const TERMINAL_RUN_STATUSES = new Set(["completed", "failed", "cancelled"]);
const RETRYABLE_CANDIDATE_STATUSES = new Set(["technical_rejected", "index_rejected", "manual_review", "pending_ahrefs"]);
const AHREFS_CANDIDATE_STATUSES = new Set(["technical_passed", "pending_ahrefs", "ahrefs_checked"]);

export function parseDiscoveryTab(value?: string | null): DiscoveryTab {
  return value && DISCOVERY_TABS.has(value as DiscoveryTab) ? value as DiscoveryTab : "candidates";
}

export function resolveDiscoveryRunId(
  runs: Array<{ id: string }>,
  urlRunId?: string | null,
  storedRunId?: string | null
) {
  if (urlRunId && runs.some((run) => run.id === urlRunId)) return urlRunId;
  if (storedRunId && runs.some((run) => run.id === storedRunId)) return storedRunId;
  const activeRun = runs.find((run) => "status" in run && ["queued", "running"].includes(String(run.status)));
  if (activeRun) return activeRun.id;
  return runs[0]?.id ?? null;
}

export function discoveryRunActions(
  run: DiscoveryRunLike,
  candidates: DiscoveryCandidateLike[] = []
): DiscoveryRunActions {
  const capability = (key: string, fallback: boolean) => {
    const value = run.capabilities?.[key];
    return typeof value === "boolean" ? value : fallback;
  };
  const byStatus = run.stats?.byStatus;
  const hasStatus = (statuses: Set<string>) => byStatus
    ? Array.from(statuses).some((status) => (byStatus[status] ?? 0) > 0)
    : candidates.some((candidate) => statuses.has(candidate.status));
  const active = ACTIVE_RUN_STATUSES.has(run.status);
  const terminal = TERMINAL_RUN_STATUSES.has(run.status);

  return {
    start: capability("canStart", run.status === "draft"),
    repeat: capability("canRepeat", terminal),
    cancel: capability("canCancel", active),
    retry: numericCapability(run.capabilities?.retryableCount, !active && run.status !== "cancelled" && (run.status === "failed" || hasStatus(RETRYABLE_CANDIDATE_STATUSES))),
    ahrefs: numericCapability(run.capabilities?.ahrefsEligibleCount, !active && run.status !== "cancelled" && hasStatus(AHREFS_CANDIDATE_STATUSES)),
    export: numericCapability(run.capabilities?.exportableCount, candidates.length > 0)
  };
}

export function discoveryRunAhrefsLimit(run: { limits?: Record<string, unknown> | null; capabilities?: Record<string, unknown> | null }) {
  for (const value of [run.capabilities?.ahrefsLimit, run.limits?.ahrefsLimit]) {
    if (typeof value === "number" && Number.isInteger(value) && value >= 0) return Math.min(value, 100);
  }
  return 0;
}

export function isDiscoveryRunActive(status?: string | null) {
  return Boolean(status && ACTIVE_RUN_STATUSES.has(status));
}

export function isDiscoveryCandidateTransferred(status?: string | null) {
  return status === "intake_created" || status === "accepted";
}

export function discoveryEnqueueNotice(run: DiscoveryQueuedRunLike, action: "create" | "repeat") {
  if (run.queue?.enqueued === false) {
    const prefix = action === "repeat"
      ? "Повтор сохранён как черновик, но не поставлен в очередь"
      : `Черновик «${run.name ?? "Discovery"}» сохранён, но не поставлен в очередь`;
    return `${prefix}: ${run.queue.error ?? "очередь недоступна"}`;
  }
  return action === "repeat"
    ? "Создан повторный запуск с теми же настройками."
    : `Анализ «${run.name ?? "Discovery"}» поставлен в очередь.`;
}

function numericCapability(value: unknown, fallback: boolean) {
  return typeof value === "number" && Number.isFinite(value) ? value > 0 : fallback;
}
