export interface ScalingPolicy {
  targetProjects: number;
  targetLinksPerProject: number;
  targetWorkerConcurrency: number;
  workerConcurrency: number;
  queueAdmissionEnabled: boolean;
  maxWaitingJobs: number;
  maxActiveJobs: number;
  perDomainConcurrency: number;
  perSiteConcurrency: number;
  perProjectConcurrency?: number;
  perProxyPoolConcurrency?: number;
  runtimeThrottleRetryDelayMs: number;
  resourceLeaseTtlSeconds: number;
  siteCooldownMinutes: number;
  siteCooldownFailureThreshold: number;
  projectBatchMaxProjects: number;
  projectBatchWaveSize: number;
}

export interface QueueAdmissionInput {
  policy: ScalingPolicy;
  waitingJobs: number;
  activeJobs: number;
  plannedJobs: number;
}

export interface QueueAdmissionDecision {
  accepted: boolean;
  reasons: string[];
  waitingJobs: number;
  activeJobs: number;
  plannedJobs: number;
  projectedWaitingJobs: number;
  maxWaitingJobs: number;
  maxActiveJobs: number;
}

export function buildScalingPolicy(get: (key: string) => string | undefined): ScalingPolicy {
  const targetProjects = parsePositiveInteger(get("SCALING_TARGET_PROJECTS"), 20);
  const targetLinksPerProject = parsePositiveInteger(get("SCALING_TARGET_LINKS_PER_PROJECT"), 500);
  const targetWorkerConcurrency = parsePositiveInteger(get("SCALING_TARGET_WORKER_CONCURRENCY"), 20);
  const workerConcurrency = parsePositiveInteger(get("WORKER_CONCURRENCY"), 2);

  return {
    targetProjects,
    targetLinksPerProject,
    targetWorkerConcurrency,
    workerConcurrency,
    queueAdmissionEnabled: true,
    maxWaitingJobs: parsePositiveInteger(get("QUEUE_MAX_WAITING_JOBS"), targetProjects * targetLinksPerProject),
    maxActiveJobs: parsePositiveInteger(get("QUEUE_MAX_ACTIVE_JOBS"), Math.max(workerConcurrency, targetWorkerConcurrency)),
    perDomainConcurrency: parsePositiveInteger(get("SITE_MAX_CONCURRENT_PER_DOMAIN"), 1),
    perSiteConcurrency: parsePositiveInteger(get("SITE_MAX_CONCURRENT_PER_SITE"), 1),
    perProjectConcurrency: parsePositiveInteger(
      get("PROJECT_MAX_CONCURRENT_JOBS"),
      Math.max(1, Math.ceil(workerConcurrency / targetProjects))
    ),
    perProxyPoolConcurrency: parsePositiveInteger(get("PROXY_POOL_MAX_CONCURRENT_JOBS"), workerConcurrency),
    runtimeThrottleRetryDelayMs: parsePositiveInteger(get("RUNTIME_THROTTLE_RETRY_DELAY_MS"), 30_000),
    resourceLeaseTtlSeconds: parsePositiveInteger(get("RESOURCE_LEASE_TTL_SECONDS"), 900),
    siteCooldownMinutes: parsePositiveInteger(get("SITE_COOLDOWN_MINUTES"), 30),
    siteCooldownFailureThreshold: parsePositiveInteger(get("SITE_COOLDOWN_FAILURE_THRESHOLD"), 2),
    projectBatchMaxProjects: parsePositiveInteger(get("PROJECT_BATCH_MAX_PROJECTS"), targetProjects),
    projectBatchWaveSize: parsePositiveInteger(get("PROJECT_BATCH_WAVE_SIZE"), targetWorkerConcurrency)
  };
}

export function resolveQueueAdmission(input: QueueAdmissionInput): QueueAdmissionDecision {
  const plannedJobs = Math.max(0, input.plannedJobs);
  const waitingJobs = Math.max(0, input.waitingJobs);
  const activeJobs = Math.max(0, input.activeJobs);
  const projectedWaitingJobs = waitingJobs + plannedJobs;
  const reasons: string[] = [];

  if (input.policy.queueAdmissionEnabled) {
    if (projectedWaitingJobs > input.policy.maxWaitingJobs) {
      reasons.push(`queue_waiting_limit_exceeded:${projectedWaitingJobs}/${input.policy.maxWaitingJobs}`);
    }

    // Planned jobs enter BullMQ's waiting/prioritized backlog. They do not
    // increase the active count: BullMQ's worker concurrency controls that
    // transition. Rejecting a wave merely because every worker slot is busy
    // makes a healthy saturated worker unable to accept the next project.
  }

  return {
    accepted: reasons.length === 0,
    reasons,
    waitingJobs,
    activeJobs,
    plannedJobs,
    projectedWaitingJobs,
    maxWaitingJobs: input.policy.maxWaitingJobs,
    maxActiveJobs: input.policy.maxActiveJobs
  };
}

export function isTargetConcurrencyReady(policy: ScalingPolicy): boolean {
  return policy.workerConcurrency >= policy.targetWorkerConcurrency;
}

function parsePositiveInteger(input: string | undefined, fallback: number): number {
  const parsed = Number(input);
  if (!Number.isInteger(parsed) || parsed <= 0) return fallback;
  return parsed;
}
