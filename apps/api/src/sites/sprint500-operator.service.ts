import { BadRequestException, Injectable, Logger } from "@nestjs/common";
import { createHash, randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import {
  SPRINT500_OPERATOR_BATCH_DOMAIN_LIMIT,
  type Sprint500BatchKind,
  type Sprint500BatchQueueData
} from "@veriflow/shared";
import { QueueService } from "../common/queue.service";
import { PrismaService } from "../prisma/prisma.service";
import type { Sprint500BatchDto } from "./sprint500-operator.dto";

type Sprint500ReadonlyBatchKind = Extract<Sprint500BatchKind, "scan" | "placement_scan">;

export interface Sprint500OperatorBatchResponse {
  accepted: true;
  batchId: string;
  kind: Sprint500ReadonlyBatchKind;
  domains: string[];
  batchSize: number;
  concurrency: number;
}

@Injectable()
export class Sprint500OperatorService {
  private readonly logger = new Logger(Sprint500OperatorService.name);

  constructor(
    private readonly queue: QueueService,
    private readonly prisma: PrismaService
  ) {}

  async queueScanBatch(input: Sprint500BatchDto, idempotencyKey: string | undefined, requestedByUserId?: string | null) {
    return this.queueScanOperation(input, idempotencyKey, requestedByUserId, false);
  }

  async queueTechnicalScanRetryBatch(
    input: Sprint500BatchDto,
    idempotencyKey: string | undefined,
    requestedByUserId?: string | null
  ) {
    return this.queueScanOperation(input, idempotencyKey, requestedByUserId, true);
  }

  listScanBatches(requestedByUserId: string | null | undefined, limit?: number) {
    return this.queue.listSprint500ScanBatchJobs(requestedByUserId, limit);
  }

  listPlacementScanBatches(requestedByUserId: string | null | undefined, limit?: number) {
    return this.queue.listSprint500PlacementScanBatchJobs(requestedByUserId, limit);
  }

  async queuePlacementScanBatch(
    input: Sprint500BatchDto,
    idempotencyKey: string | undefined,
    requestedByUserId?: string | null
  ) {
    const requestedDomains = normalizeDomains(input.domains);
    const candidates = await this.findEligiblePlacementScanCandidates(requestedDomains);
    if (!candidates.length) {
      throw new BadRequestException("selected domains do not contain candidates eligible for placement scanning");
    }
    return this.queueBatch("placement_scan", { domains: candidates.map((candidate) => candidate.domain) }, {
      concurrency: 5,
      idempotencyKey,
      requestedByUserId,
      forceSelected: true,
      proxyLimit: 2,
      placementScanCandidates: candidates
    });
  }

  private async queueScanOperation(
    input: Sprint500BatchDto,
    idempotencyKey: string | undefined,
    requestedByUserId: string | null | undefined,
    retryTechnicalOnly: boolean
  ) {
    const requestedDomains = normalizeDomains(input.domains);
    const scanCandidates = await this.findEligibleScanCandidates(requestedDomains, retryTechnicalOnly);
    if (!scanCandidates.length) {
      throw new BadRequestException(
        retryTechnicalOnly
          ? "selected domains do not contain retryable technical scan failures"
          : "selected domains do not contain candidates eligible for scanning"
      );
    }
    return this.queueBatch("scan", { domains: scanCandidates.map((candidate) => candidate.domain) }, {
      concurrency: 5,
      idempotencyKey,
      requestedByUserId,
      forceSelected: !retryTechnicalOnly,
      retryTechnicalOnly,
      scanCandidates
    });
  }

  private async queueBatch(
    kind: Sprint500ReadonlyBatchKind,
    input: Sprint500BatchDto,
    options: {
      concurrency: number;
      idempotencyKey: string | undefined;
      requestedByUserId?: string | null;
      forceSelected?: boolean;
      retryTechnicalOnly?: boolean;
      proxyLimit?: number;
      scanCandidates?: ScanCandidateStateRecord[];
      placementScanCandidates?: ScanCandidateStateRecord[];
    }
  ): Promise<Sprint500OperatorBatchResponse> {
    const domains = normalizeDomains(input.domains);
    const batchId = sprint500BatchJobId(kind, domains, options.idempotencyKey);
    const data: Sprint500BatchQueueData = {
      kind,
      domains,
      batchSize: domains.length,
      concurrency: options.concurrency,
      proxyLimit: options.proxyLimit,
      forceSelected: options.forceSelected,
      retryTechnicalOnly: options.retryTechnicalOnly,
      requestedByUserId: options.requestedByUserId ?? null,
      requestedAt: new Date().toISOString(),
      source: "operator_ui"
    };
    if (kind === "placement_scan" && options.placementScanCandidates?.length) {
      await this.markPlacementScanCandidatesQueued(
        options.placementScanCandidates,
        batchId,
        data.requestedAt
      );
    }
    const job = await this.queue.addSprint500BatchJob(data, batchId);
    if (kind === "scan" && options.scanCandidates?.length) {
      await this.markScanCandidatesQueued(
        options.scanCandidates,
        String(job.id ?? batchId),
        data.requestedAt
      ).catch((error) => {
        this.logger.error(
          `Sprint500 scan batch queued but candidate state update failed: ${error instanceof Error ? error.message : String(error)}`
        );
      });
    }
    return {
      accepted: true,
      batchId: String(job.id ?? batchId),
      kind,
      domains,
      batchSize: domains.length,
      concurrency: options.concurrency
    };
  }

  private async findEligibleScanCandidates(domains: string[], retryTechnicalOnly: boolean): Promise<ScanCandidateStateRecord[]> {
    const rows = await this.prisma.siteIntakeCandidate.findMany({
      where: {
        siteId: { not: null },
        domain: { in: domains },
        status: { in: ["added", "testing", "manual_review"] },
        site: {
          is: {
            automationAllowed: true,
            status: { notIn: ["active", "archived", "blocked_for_project", "broken"] }
          }
        }
      },
      orderBy: [{ updatedAt: "desc" }, { id: "desc" }],
      select: { id: true, domain: true, analysis: true }
    });
    const byDomain = new Map<string, ScanCandidateStateRecord>();
    for (const row of rows) {
      const domain = row.domain.toLowerCase();
      if (byDomain.has(domain)) continue;
      const analysis = valueRecord(row.analysis) ?? {};
      if (valueRecord(analysis.registrationProbe)?.status === "registered") continue;
      const backfill = valueRecord(analysis.sprint500RegistrationMapBackfill);
      if (
        retryTechnicalOnly &&
        !(backfill?.retryable === true && isRetryableTechnicalFailure(valueString(backfill.failureKind)))
      ) {
        continue;
      }
      byDomain.set(domain, { id: row.id, domain, analysis });
    }
    return domains.map((domain) => byDomain.get(domain)).filter((candidate): candidate is ScanCandidateStateRecord => Boolean(candidate));
  }

  private async markScanCandidatesQueued(candidates: ScanCandidateStateRecord[], batchId: string, requestedAt: string) {
    await this.prisma.$transaction(
      candidates.map((candidate) => {
        const backfill = valueRecord(candidate.analysis.sprint500RegistrationMapBackfill) ?? {};
        return this.prisma.siteIntakeCandidate.update({
          where: { id: candidate.id },
          data: {
            analysis: {
              ...candidate.analysis,
              sprint500RegistrationMapBackfill: {
                ...backfill,
                version: 5,
                status: "queued",
                batchId,
                queuedAt: requestedAt,
                source: "sprint500_bulk_readonly_mapper"
              }
            } as Prisma.InputJsonValue
          }
        });
      })
    );
  }

  private async findEligiblePlacementScanCandidates(domains: string[]): Promise<ScanCandidateStateRecord[]> {
    const rows = await this.prisma.siteIntakeCandidate.findMany({
      where: {
        siteId: { not: null },
        domain: { in: domains },
        status: { in: ["added", "testing", "manual_review"] },
        site: {
          is: {
            automationAllowed: true,
            status: { notIn: ["active", "archived", "blocked_for_project", "broken"] }
          }
        }
      },
      orderBy: [{ updatedAt: "desc" }, { id: "desc" }],
      select: { id: true, domain: true, analysis: true }
    });
    const byDomain = new Map<string, ScanCandidateStateRecord>();
    for (const row of rows) {
      const domain = row.domain.toLowerCase();
      if (!byDomain.has(domain)) {
        byDomain.set(domain, {
          id: row.id,
          domain,
          analysis: valueRecord(row.analysis) ?? {}
        });
      }
    }
    return domains.map((domain) => byDomain.get(domain))
      .filter((candidate): candidate is ScanCandidateStateRecord => Boolean(candidate));
  }

  private async markPlacementScanCandidatesQueued(
    candidates: ScanCandidateStateRecord[],
    batchId: string,
    requestedAt: string
  ) {
    await this.prisma.$transaction(
      candidates.map((candidate) => {
        const previous = valueRecord(candidate.analysis.sprint500PlacementOpportunityScan) ?? {};
        return this.prisma.siteIntakeCandidate.update({
          where: { id: candidate.id },
          data: {
            analysis: {
              ...candidate.analysis,
              sprint500PlacementOpportunityScan: {
                ...previous,
                version: 1,
                status: "queued",
                batchId,
                queuedAt: requestedAt,
                source: "sprint500_bulk_readonly_placement_scan"
              }
            } as Prisma.InputJsonValue
          }
        });
      })
    );
  }
}

interface ScanCandidateStateRecord {
  id: string;
  domain: string;
  analysis: Record<string, unknown>;
}

function normalizeDomains(input: string[]) {
  const domains = [...new Set(input.map(normalizeDomain).filter(Boolean))];
  if (!domains.length) throw new BadRequestException("domains must contain at least one valid domain");
  if (domains.length > SPRINT500_OPERATOR_BATCH_DOMAIN_LIMIT) {
    throw new BadRequestException(`domains must contain no more than ${SPRINT500_OPERATOR_BATCH_DOMAIN_LIMIT} unique domains`);
  }
  return domains;
}

function normalizeDomain(input: string) {
  const value = input.trim().toLowerCase().replace(/^https?:\/\//, "").replace(/^www\./, "").replace(/\/.*$/, "");
  if (!value || value.length > 253 || /[\s:@]/.test(value) || !value.includes(".")) return "";
  return value;
}

function sprint500BatchJobId(kind: Sprint500BatchKind, domains: string[], idempotencyKey: string | undefined) {
  const key = idempotencyKey?.trim();
  if (key) {
    if (key.length < 8 || key.length > 200 || /[\r\n\0]/.test(key)) {
      throw new BadRequestException("Idempotency-Key header must contain 8-200 safe characters");
    }
    return `sprint500:${kind}:${createHash("sha256").update(key).digest("hex")}`;
  }
  return `sprint500:${kind}:${createHash("sha256").update(`${domains.join(",")}:${randomUUID()}`).digest("hex")}`;
}

function valueRecord(input: unknown): Record<string, unknown> | null {
  return input && typeof input === "object" && !Array.isArray(input)
    ? input as Record<string, unknown>
    : null;
}

function valueString(input: unknown) {
  return typeof input === "string" && input.trim() ? input.trim() : null;
}

function isRetryableTechnicalFailure(input: string | null) {
  return ["network", "proxy", "dns", "timeout", "tls", "browser", "access_blocked", "site_unavailable"].includes(input ?? "");
}
