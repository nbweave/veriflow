import { Injectable } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { PrismaService } from "../prisma/prisma.service";
import { ScalingService } from "./scaling.service";
import type { ScalingPolicy } from "./scaling-policy";

type RuntimeThrottlePolicy = Pick<
  ScalingPolicy,
  | "perSiteConcurrency"
  | "perDomainConcurrency"
  | "perProjectConcurrency"
  | "perProxyPoolConcurrency"
  | "runtimeThrottleRetryDelayMs"
>;

export interface RuntimeThrottleInput {
  policy: RuntimeThrottlePolicy;
  runningSiteJobs: number;
  runningDomainJobs: number;
  runningProjectJobs: number;
  runningProxyPoolJobs: number;
  proxyPoolId: string | null;
  proxyPoolScopeRequired: boolean;
}

export interface RuntimeThrottleDecision {
  accepted: boolean;
  reasons: string[];
  runningSiteJobs: number;
  runningDomainJobs: number;
  runningProjectJobs: number;
  runningProxyPoolJobs: number;
  maxSiteJobs: number;
  maxDomainJobs: number;
  maxProjectJobs: number;
  maxProxyPoolJobs: number;
  proxyPoolId: string | null;
  retryAfterMs: number;
}

export interface RuntimeThrottleJobScope {
  id: string;
  siteId: string;
  projectId: string;
  projectRunId?: string | null;
  proxyEndpointId?: string | null;
  site: { domain: string };
  proxyEndpoint?: { poolId: string | null } | null;
}

type RuntimeThrottleTransaction = Pick<Prisma.TransactionClient, "$executeRaw" | "job">;

@Injectable()
export class RuntimeThrottleService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly scaling: ScalingService
  ) {}

  async resolveJobStartDecision(job: RuntimeThrottleJobScope) {
    return this.resolveJobStartDecisionTx(this.prisma, job);
  }

  async resolveJobStartDecisionTx(tx: RuntimeThrottleTransaction, job: RuntimeThrottleJobScope) {
    await lockRuntimeThrottleScopes(tx, job);

    const proxyPoolId = job.proxyEndpoint?.poolId ?? null;
    const [runningSiteJobs, runningDomainJobs, runningProjectJobs, runningProxyPoolJobs] = await Promise.all([
      tx.job.count({
        where: {
          id: { not: job.id },
          siteId: job.siteId,
          status: "running"
        }
      }),
      tx.job.count({
        where: {
          id: { not: job.id },
          status: "running",
          site: { domain: job.site.domain }
        }
      }),
      tx.job.count({
        where: {
          id: { not: job.id },
          projectId: job.projectId,
          status: "running"
        }
      }),
      proxyPoolId
        ? tx.job.count({
            where: {
              id: { not: job.id },
              status: "running",
              proxyEndpoint: { poolId: proxyPoolId }
            }
          })
        : Promise.resolve(0)
    ]);

    return resolveRuntimeThrottle({
      policy: this.scaling.getPolicy(),
      runningSiteJobs,
      runningDomainJobs,
      runningProjectJobs,
      runningProxyPoolJobs,
      proxyPoolId,
      proxyPoolScopeRequired: Boolean(job.proxyEndpointId)
    });
  }
}

export function resolveRuntimeThrottle(input: RuntimeThrottleInput): RuntimeThrottleDecision {
  const maxSiteJobs = positiveLimit(input.policy.perSiteConcurrency, 1);
  const maxDomainJobs = positiveLimit(input.policy.perDomainConcurrency, 1);
  const maxProjectJobs = positiveLimit(input.policy.perProjectConcurrency, 1);
  const maxProxyPoolJobs = positiveLimit(input.policy.perProxyPoolConcurrency, 1);
  const runningSiteJobs = safeRunningCount(input.runningSiteJobs, maxSiteJobs);
  const runningDomainJobs = safeRunningCount(input.runningDomainJobs, maxDomainJobs);
  const runningProjectJobs = safeRunningCount(input.runningProjectJobs, maxProjectJobs);
  const runningProxyPoolJobs = safeRunningCount(input.runningProxyPoolJobs, maxProxyPoolJobs);
  const retryAfterMs = positiveLimit(input.policy.runtimeThrottleRetryDelayMs, 30_000, 1_000);
  const reasons: string[] = [];

  if (runningSiteJobs >= maxSiteJobs) {
    reasons.push(`site_concurrency_limit_reached:${runningSiteJobs}/${maxSiteJobs}`);
  }
  if (runningDomainJobs >= maxDomainJobs) {
    reasons.push(`domain_concurrency_limit_reached:${runningDomainJobs}/${maxDomainJobs}`);
  }
  if (runningProjectJobs >= maxProjectJobs) {
    reasons.push(`project_concurrency_limit_reached:${runningProjectJobs}/${maxProjectJobs}`);
  }
  if (input.proxyPoolScopeRequired && !input.proxyPoolId) {
    reasons.push("proxy_pool_scope_missing");
  } else if (input.proxyPoolId && runningProxyPoolJobs >= maxProxyPoolJobs) {
    reasons.push(`proxy_pool_concurrency_limit_reached:${runningProxyPoolJobs}/${maxProxyPoolJobs}`);
  }

  return {
    accepted: reasons.length === 0,
    reasons,
    runningSiteJobs,
    runningDomainJobs,
    runningProjectJobs,
    runningProxyPoolJobs,
    maxSiteJobs,
    maxDomainJobs,
    maxProjectJobs,
    maxProxyPoolJobs,
    proxyPoolId: input.proxyPoolId,
    retryAfterMs
  };
}

export function runtimeThrottleLockKeys(job: RuntimeThrottleJobScope): string[] {
  const proxyPoolId = job.proxyEndpoint?.poolId;
  return [
    `runtime-throttle:project:${job.projectId}`,
    ...(job.projectRunId ? [`runtime-throttle:project-run:${job.projectRunId}`] : []),
    `runtime-throttle:domain:${job.site.domain.trim().toLowerCase()}`,
    `runtime-throttle:site:${job.siteId}`,
    ...(proxyPoolId
      ? [`runtime-throttle:proxy-pool:${proxyPoolId}`]
      : job.proxyEndpointId ? [`runtime-throttle:proxy-unassigned:${job.proxyEndpointId}`] : [])
  ].sort();
}

async function lockRuntimeThrottleScopes(tx: RuntimeThrottleTransaction, job: RuntimeThrottleJobScope) {
  for (const key of runtimeThrottleLockKeys(job)) {
    await tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${key}))`);
  }
}

function positiveLimit(value: number | undefined, fallback: number, minimum = 1): number {
  return Number.isSafeInteger(value) && (value ?? 0) >= minimum ? value! : Math.max(minimum, fallback);
}

function safeRunningCount(value: number, rejectionThreshold: number): number {
  return Number.isSafeInteger(value) && value >= 0 ? value : rejectionThreshold;
}
