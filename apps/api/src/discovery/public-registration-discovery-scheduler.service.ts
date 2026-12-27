import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { DiscoveryRunStatus } from "@prisma/client";
import { PrismaService } from "../prisma/prisma.service";
import { DiscoveryQueueService } from "./discovery-queue.service";
import { DiscoveryService } from "./discovery.service";
import {
  PUBLIC_REGISTRATION_DISCOVERY_QUERY_GROUPS,
  publicRegistrationDiscoveryQueries
} from "./public-registration-discovery";

const RUN_PREFIX = "Auto public-registration expansion";
const INITIAL_TICK_DELAY_MS = 10_000;
const ACTIVE_JOB_RECOVERY_DELAY_MS = 30_000;
const ACTIVE_JOB_RECOVERY_MAX_CHECKS = 2;

@Injectable()
export class PublicRegistrationDiscoverySchedulerService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(PublicRegistrationDiscoverySchedulerService.name);
  private timer?: NodeJS.Timeout;
  private initialTimer?: NodeJS.Timeout;
  private activeJobRecoveryTimer?: NodeJS.Timeout;
  private activeJobRecoveryChecks = 0;
  private processing = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly discovery: DiscoveryService,
    private readonly queue: DiscoveryQueueService,
    private readonly config: ConfigService
  ) {}

  onModuleInit() {
    if (!readBoolean(this.config.get<string>("VNEXT_SHADOW_ENABLED"), false)) return;
    const intervalMs = readInteger(
      this.config.get<string>("PUBLIC_REGISTRATION_DISCOVERY_INTERVAL_MS"),
      30 * 60_000,
      5 * 60_000,
      24 * 60 * 60_000
    );
    this.initialTimer = setTimeout(() => {
      this.initialTimer = undefined;
      void this.tick(true);
    }, INITIAL_TICK_DELAY_MS);
    this.initialTimer.unref();
    this.timer = setInterval(() => void this.tick(), intervalMs);
    this.timer.unref();
  }

  onModuleDestroy() {
    if (this.initialTimer) clearTimeout(this.initialTimer);
    if (this.timer) clearInterval(this.timer);
    if (this.activeJobRecoveryTimer) clearTimeout(this.activeJobRecoveryTimer);
  }

  async tick(recheckActiveJob = false) {
    if (this.processing || !readBoolean(this.config.get<string>("VNEXT_SHADOW_ENABLED"), false)) return;
    this.processing = true;
    try {
      const target = readInteger(this.config.get<string>("PUBLIC_REGISTRATION_DISCOVERY_TARGET"), 500, 1, 5_000);
      const active = await this.prisma.site.count({
        where: {
          status: "active",
          automationAllowed: true,
          publicLinkClass: { in: ["strict_dofollow", "public_nofollow", "non_indexable"] },
          publicLinkVerifiedAt: { not: null }
        }
      });
      if (active >= target) return;

      const running = await this.prisma.discoveryRun.findFirst({
        where: {
          name: { startsWith: RUN_PREFIX },
          status: { in: [DiscoveryRunStatus.draft, DiscoveryRunStatus.queued, DiscoveryRunStatus.running] }
        },
        select: { id: true, status: true }
      });
      if (running) {
        const jobState = await this.queue.getRunJobState(running.id);
        if (["active", "waiting", "delayed", "prioritized"].includes(jobState)) {
          if (jobState === "active" && recheckActiveJob) this.scheduleActiveJobRecovery();
          return;
        }
        if (running.status === DiscoveryRunStatus.running) {
          const recovered = await this.prisma.discoveryRun.updateMany({
            where: { id: running.id, status: DiscoveryRunStatus.running },
            data: {
              status: DiscoveryRunStatus.draft,
              startedAt: null,
              completedAt: null,
              error: `Interrupted discovery run recovered from queue state: ${jobState}`
            }
          });
          if (recovered.count === 0) return;
        }
        await this.queue.enqueueRun(running.id);
        this.logger.warn(JSON.stringify({ recoveredRunId: running.id, previousStatus: running.status, jobState }));
        return;
      }

      const runIndex = await this.prisma.discoveryRun.count({ where: { name: { startsWith: RUN_PREFIX } } });
      const queries = publicRegistrationDiscoveryQueries(runIndex);
      // Search-provider page tails are finite.  Cycle a small, explicit page
      // window instead of letting a long-running scheduler request page 50+
      // for every query group.  The first pass over every fresh query group is
      // always page 1; repeating the same group/page is deterministic, which
      // lets downstream URL/domain dedupe remain the authority.
      const serpMaxPage = readInteger(
        this.config.get<string>("PUBLIC_REGISTRATION_DISCOVERY_SERP_MAX_PAGE"),
        3,
        1,
        10
      );
      const page = publicRegistrationDiscoverySerpPage(runIndex, serpMaxPage);
      const targetUrl = this.config.get<string>("PUBLIC_REGISTRATION_AUTORUN_TARGET_URL")?.trim();
      if (!targetUrl) {
        this.logger.warn("PUBLIC_REGISTRATION_AUTORUN_TARGET_URL is required for discovery expansion");
        return;
      }
      const run = await this.discovery.createRun({
        name: `${RUN_PREFIX} #${runIndex + 1}`,
        topic: "public self-registration profile placement",
        queries,
        language: "en",
        region: this.config.get<string>("PUBLIC_REGISTRATION_DISCOVERY_REGION")?.trim() || undefined,
        targetUrl,
        description: "VeriFlow public registration placement verification.",
        sources: ["serper"],
        filters: {
          purpose: "public_registration_expansion",
          targetActiveSites: target,
          discoveryCycle: {
            queryGroup: runIndex % PUBLIC_REGISTRATION_DISCOVERY_QUERY_GROUPS.length,
            serpPage: page,
            serpMaxPage
          }
        },
        limits: {
          maxUrls: 500,
          maxDomains: 500,
          maxQueries: queries.length,
          serpResultsPerQuery: 100,
          serpPage: page,
          fetchTimeoutMs: 8_000,
          allowMultiplePagesPerDomain: false,
          ahrefsLimit: 0
        },
        dryRun: false,
        respectRobots: true
      });
      await this.queue.enqueueRun(run.id);
      this.logger.log(JSON.stringify({ runId: run.id, runIndex, queries: queries.length, page, serpMaxPage, active, target }));
    } catch (error) {
      this.logger.error(error instanceof Error ? error.stack : String(error));
    } finally {
      this.processing = false;
    }
  }

  private scheduleActiveJobRecovery() {
    if (this.activeJobRecoveryTimer || this.activeJobRecoveryChecks >= ACTIVE_JOB_RECOVERY_MAX_CHECKS) return;
    this.activeJobRecoveryChecks += 1;
    this.activeJobRecoveryTimer = setTimeout(() => {
      this.activeJobRecoveryTimer = undefined;
      void this.tick(true);
    }, ACTIVE_JOB_RECOVERY_DELAY_MS);
    this.activeJobRecoveryTimer.unref();
  }
}

/**
 * Deterministic page schedule for the fixed query-group ring. For example,
 * with four groups and a three-page cap it emits 1,1,1,1,2,2,2,2,3,3,3,3,
 * then starts over at 1. This intentionally has no provider or DB state.
 */
export function publicRegistrationDiscoverySerpPage(
  runIndex: number,
  maxPage: number,
  groupCount = PUBLIC_REGISTRATION_DISCOVERY_QUERY_GROUPS.length
) {
  const safeRunIndex = Number.isInteger(runIndex) && runIndex >= 0 ? runIndex : 0;
  const safeMaxPage = Number.isInteger(maxPage) && maxPage >= 1 ? maxPage : 1;
  const safeGroupCount = Number.isInteger(groupCount) && groupCount >= 1 ? groupCount : 1;
  return (Math.floor(safeRunIndex / safeGroupCount) % safeMaxPage) + 1;
}

function readBoolean(input: string | undefined, fallback: boolean) {
  const value = input?.trim().toLowerCase();
  if (!value) return fallback;
  return ["1", "true", "yes", "on"].includes(value);
}

function readInteger(input: string | undefined, fallback: number, min: number, max: number) {
  const value = Number(input ?? fallback);
  return Number.isInteger(value) && value >= min && value <= max ? value : fallback;
}
