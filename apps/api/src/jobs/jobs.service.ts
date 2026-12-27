import { BadRequestException, Injectable } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { PrismaService } from "../prisma/prisma.service";

@Injectable()
export class JobsService {
  constructor(private readonly prisma: PrismaService) {}

  list(projectId?: string, includeSmoke = false) {
    return this.prisma.job.findMany({
      where: buildJobWhere(projectId, includeSmoke),
      orderBy: [{ status: "asc" }, { priority: "desc" }, { createdAt: "desc" }],
      include: { project: true, site: true, targetLink: true, proxyEndpoint: true, emailAccount: true, placement: true, errors: true }
    });
  }

  async listCanonical(projectId?: string) {
    const rows = await this.prisma.placementConveyorAttempt.findMany({
      where: { conveyor: { projectRunId: { not: null }, ...(projectId ? { projectRun: { projectId } } : {}) } },
      orderBy: { createdAt: "desc" }, take: 500,
      select: { id: true, attemptNumber: true, status: true, stage: true, outcome: true, blockerCode: true, costUsd: true, verifiedPublic: true,
        domain: true, conveyorId: true, inputIndex: true, placementEvidence: { select: { publicUrl: true } },
        conveyor: { select: { status: true, targetLink: { select: { url: true, anchor: true } }, projectRun: { select: { status: true, project: { select: { id: true, number: true } } } } } } },
    });
    const latest = new Map<string, typeof rows[number]>();
    for (const row of rows) {
      const key = `${row.conveyorId}:${row.inputIndex}`;
      if (!latest.has(key) || latest.get(key)!.attemptNumber < row.attemptNumber) latest.set(key, row);
    }
    return [...latest.values()].map((row) => ({
      id: row.id, engine: "vnext", attempt: row.attemptNumber, maxAttempts: row.attemptNumber,
      status: canonicalJobStatus(row), stage: row.stage, costUsd: Number(row.costUsd),
      finalReason: row.blockerCode ?? row.outcome, fallbackAction: "none",
      site: { domain: row.domain }, project: row.conveyor.projectRun!.project,
      targetLink: row.conveyor.targetLink, publicUrl: row.placementEvidence?.publicUrl ?? null,
    }));
  }

  async retry(_id: string): Promise<never> {
    throw new BadRequestException("LEGACY_JOB_RETRY_DISABLED");
  }
}

export function canonicalJobStatus(row: { status: string; outcome: string | null; verifiedPublic: boolean; conveyor: { status: string; projectRun: { status: string } | null } }) {
  if (row.verifiedPublic) return "succeeded";
  if (row.status === "TERMINAL") return row.outcome === "HUMAN_REQUIRED" ? "manual_review" : "failed";
  if (row.conveyor.projectRun?.status === "paused") return "paused";
  if (row.conveyor.projectRun?.status === "stopped" || row.conveyor.status === "STOPPED") return "cancelled";
  if (["manual_review", "insufficient_sites"].includes(row.conveyor.projectRun?.status ?? "")) return "manual_review";
  return row.status === "RUNNING" ? "running" : "queued";
}

export function buildJobWhere(projectId?: string, includeSmoke = false): Prisma.JobWhereInput {
  const where: Prisma.JobWhereInput = {};
  if (projectId) where.projectId = projectId;
  if (!includeSmoke) {
    where.NOT = {
      selectionReason: {
        startsWith: "scenario_smoke:"
      }
    };
  }
  return where;
}
