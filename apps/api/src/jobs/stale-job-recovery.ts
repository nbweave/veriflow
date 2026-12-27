export interface StaleJobRecoveryInput {
  attempt: number;
  maxAttempts: number;
  startedAt: Date | null;
  timeoutSeconds: number;
}

export interface StaleJobRecoveryDecision {
  stale: boolean;
  nextStatus: "retrying" | "dead_letter" | null;
  reason: string | null;
}

export interface RetryingJobRecoveryInput {
  attempt: number;
  maxAttempts: number;
  updatedAt: Date;
}

export interface QueuedJobRecoveryInput {
  updatedAt: Date;
}

export function resolveStaleJobRecovery(input: StaleJobRecoveryInput, now = new Date()): StaleJobRecoveryDecision {
  if (!input.startedAt) return { stale: false, nextStatus: null, reason: null };

  const timeoutMs = Math.max(1, input.timeoutSeconds) * 1000;
  const ageMs = now.getTime() - input.startedAt.getTime();
  if (ageMs <= timeoutMs) return { stale: false, nextStatus: null, reason: null };

  const retryable = input.attempt < input.maxAttempts;
  return {
    stale: true,
    nextStatus: retryable ? "retrying" : "dead_letter",
    reason: `Running job exceeded timeoutSeconds=${input.timeoutSeconds}`
  };
}

export function resolveOrphanedRetryingJobRecovery(
  input: RetryingJobRecoveryInput,
  now = new Date(),
  staleAfterMs = 30_000
): StaleJobRecoveryDecision {
  const ageMs = now.getTime() - input.updatedAt.getTime();
  if (ageMs <= staleAfterMs) return { stale: false, nextStatus: null, reason: null };

  const retryable = input.attempt < input.maxAttempts;
  return {
    stale: true,
    nextStatus: retryable ? "retrying" : "dead_letter",
    reason: `Retrying job was not present in placement queue after ${Math.round(ageMs / 1000)}s`
  };
}

export function resolveOrphanedQueuedJobRecovery(input: QueuedJobRecoveryInput, now = new Date(), staleAfterMs = 30_000) {
  const ageMs = now.getTime() - input.updatedAt.getTime();
  if (ageMs <= staleAfterMs) return { stale: false, reason: null };
  return {
    stale: true,
    reason: `Queued job was not present in placement queue after ${Math.round(ageMs / 1000)}s`
  };
}
