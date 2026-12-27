import { Injectable } from "@nestjs/common";
import { Prisma, type ProjectPlacementPolicy, type PublicLinkClass } from "@prisma/client";
import { PrismaService } from "../prisma/prisma.service";
import {
  isCoherentPlacementResultEvidence,
  summarizePlacedSiteRows,
  type PlacedSiteEvidenceRow,
} from "../sites/placed-site-summary";
import {
  CANONICAL_PUBLIC_VERIFICATION_SOURCES,
  allowedPlacementClasses,
  buildCompletedPlacementWhere,
  isExactPlacementAcceptedForPolicy,
} from "../sites/site-public-evidence";
import { isInternalHarnessSite } from "../sites/internal-sites";
import { projectPipelineFailure } from "../platform/platform-pipeline-failure";

const ACCEPTED_PUBLIC_LINK_CLASSES: readonly PublicLinkClass[] = [
  "strict_dofollow",
  "public_nofollow",
  "non_indexable",
];

const canonicalEvidenceInclude = Prisma.validator<Prisma.PlacementEvidenceInclude>()({
  placementConveyorAttempts: {
    where: { status: "TERMINAL", verifiedPublic: true },
    orderBy: [{ finishedAt: "desc" }, { id: "desc" }],
    include: {
      site: true,
      conveyor: { include: { targetLink: { include: { project: true } } } },
    },
  },
});

type CanonicalEvidence = Prisma.PlacementEvidenceGetPayload<{ include: typeof canonicalEvidenceInclude }>;
type ExecutionSummary = { queued: number; running: number; succeeded: number; failed: number; manualReview: number; deadLetter: number };
type PlacementReadRepository = Pick<Prisma.TransactionClient, "placement" | "placementEvidence">;

export async function readPlacementRows(prisma: PlacementReadRepository, projectId?: string) {
  const [persisted, canonical] = await Promise.all([
    prisma.placement.findMany({
      where: { status: "succeeded", ...(projectId ? { projectId } : {}) },
      orderBy: [{ placedAt: "desc" }, { id: "desc" }],
      include: { project: true, site: true, job: { include: { targetLink: true } } },
    }),
    readCanonicalEvidence(prisma, projectId),
  ]);
  const canonicalRows = canonical
    .map(canonicalPlacementRow)
    .filter((row): row is NonNullable<typeof row> => Boolean(row));
  const canonicalEvidenceIds = new Set(canonicalRows.map((row) => row.canonicalEvidenceId));
  const persistedRows = persisted
    .filter((placement) => isCoherentPlacementResultEvidence(placement))
    .filter((placement) => placement.sourceLane !== "VNEXT"
      || !canonicalEvidenceIds.has(canonicalEvidenceId(placement.publicLinkReason) ?? ""))
    .map((placement) => ({
      ...placement,
      projectRunId: placement.job.projectRunId,
      canonicalEvidenceId: null,
      targetLink: placement.job.targetLink,
    }));
  return [...persistedRows, ...canonicalRows]
    .sort((left, right) => right.placedAt.getTime() - left.placedAt.getTime() || right.id.localeCompare(left.id));
}

export async function readPlacedSiteSummary(prisma: PlacementReadRepository, snapshotAt = new Date()) {
  return summarizePlacedSiteRows((await readPlacementRows(prisma)).map(placementSummaryRow), snapshotAt);
}

export async function readAcceptedPlacementCounts(
  prisma: PlacementReadRepository,
  projects: Array<{ id: string; placementPolicy: ProjectPlacementPolicy }>,
  projectRunId?: string,
) {
  if (!projects.length) return new Map<string, number>();
  const counts = new Map<string, number>();
  const byPolicy = new Map<ProjectPlacementPolicy, string[]>();
  for (const project of projects) {
    byPolicy.set(project.placementPolicy, [...(byPolicy.get(project.placementPolicy) ?? []), project.id]);
  }
  await Promise.all([...byPolicy].map(async ([policy, projectIds]) => {
    const [placements, canonical] = await Promise.all([
      prisma.placement.findMany({
        where: {
          ...buildCompletedPlacementWhere({ in: projectIds }, policy),
          ...(projectRunId ? { job: { projectRunId } } : {}),
        },
        select: {
          projectId: true,
          siteId: true,
          sourceLane: true,
          status: true,
          publicLinkClass: true,
          publicLinkReason: true,
          publicLinkVerifiedAt: true,
          site: { select: { id: true, status: true, domain: true, url: true } },
          job: { select: { projectId: true, siteId: true, status: true, purpose: true } },
        },
      }),
      prisma.placementEvidence.findMany({
        where: {
          sourceLane: "VNEXT",
          verificationSource: { in: [...CANONICAL_PUBLIC_VERIFICATION_SOURCES] },
          verificationStatus: "verified",
          publicLinkClass: { in: [...allowedPlacementClasses(policy)] },
          placementConveyorAttempts: {
            some: {
              status: "TERMINAL",
              verifiedPublic: true,
              conveyor: {
                targetLink: { projectId: { in: projectIds } },
                ...(projectRunId ? { projectRunId } : {}),
              },
            },
          },
        },
        select: {
          id: true,
          placementConveyorAttempts: {
            where: { status: "TERMINAL", verifiedPublic: true },
            select: {
              site: { select: { domain: true, url: true } },
              conveyor: { select: { targetLink: { select: { projectId: true } } } },
            },
          },
        },
      }),
    ]);
    const validCanonicalIds = new Set<string>();
    for (const evidence of canonical) {
      if (evidence.placementConveyorAttempts.length !== 1) continue;
      const attempt = evidence.placementConveyorAttempts[0]!;
      if (isInternalHarnessSite(attempt.site ?? {})) continue;
      const projectId = attempt.conveyor.targetLink.projectId;
      if (!projectIds.includes(projectId)) continue;
      validCanonicalIds.add(evidence.id);
      counts.set(projectId, (counts.get(projectId) ?? 0) + 1);
    }
    for (const placement of placements) {
      if (isInternalHarnessSite(placement.site)
        || !isCoherentPlacementResultEvidence(placement)
        || !isExactPlacementAcceptedForPolicy(policy, placement)) continue;
      const evidenceId = canonicalEvidenceId(placement.publicLinkReason);
      if (placement.sourceLane === "VNEXT" && evidenceId && validCanonicalIds.has(evidenceId)) continue;
      counts.set(placement.projectId, (counts.get(placement.projectId) ?? 0) + 1);
    }
  }));
  return counts;
}

@Injectable()
export class PlacementReadService {
  constructor(private readonly prisma: PrismaService) {}

  async list(projectId?: string) {
    return readPlacementRows(this.prisma, projectId);
  }

  async acceptedCounts(projects: Array<{ id: string; placementPolicy: ProjectPlacementPolicy }>) {
    return readAcceptedPlacementCounts(this.prisma, projects);
  }

  async placedSiteSummary(snapshotAt = new Date()) {
    return readPlacedSiteSummary(this.prisma, snapshotAt);
  }

  async canonicalFailures(projectId?: string, limit?: number) {
    const boundedLimit = limit === undefined ? undefined : Math.min(100, Math.max(1, Math.trunc(limit)));
    if (!projectId && boundedLimit === undefined) throw new Error("CANONICAL_FAILURE_SCOPE_REQUIRED");
    const attempts = await this.prisma.placementConveyorAttempt.findMany({
      where: {
        status: "TERMINAL",
        verifiedPublic: false,
        conveyor: {
          projectRunId: { not: null },
          projectRun: { executionOwner: "vnext" },
          ...(projectId ? { targetLink: { projectId } } : {}),
        },
      },
      orderBy: [{ finishedAt: "desc" }, { id: "desc" }],
      ...(boundedLimit ? { take: boundedLimit } : {}),
      include: {
        site: true,
        conveyor: { include: { targetLink: { include: { project: true } } } },
      },
    });
    return attempts
      .filter((attempt) => attempt.site)
      .map((attempt) => {
        const failure = projectPipelineFailure(attempt.blockerCode, attempt.outcome);
        return {
          id: `canonical:${attempt.id}`,
          projectId: attempt.conveyor.targetLink.projectId,
          siteId: attempt.siteId,
          jobId: null,
          stage: attempt.stage,
          message: attempt.blockerCode ?? attempt.outcome ?? "CANONICAL_EXECUTION_FAILED",
          type: "canonical",
          diagnosticClass: attempt.blockerCode,
          failure,
          recoveryAction: failure?.continuation ?? null,
          createdAt: attempt.finishedAt ?? attempt.updatedAt,
          project: attempt.conveyor.targetLink.project,
          site: attempt.site,
          job: null,
        };
      });
  }

  async executionSummary() {
    const [legacyJobs, canonicalAttempts] = await Promise.all([
      this.prisma.job.groupBy({
        by: ["status"],
        where: {
          OR: [
            { sourceLane: { not: "VNEXT" } },
            { sourceLane: "VNEXT", projectRunId: null },
          ],
          NOT: { selectionReason: { startsWith: "scenario_smoke:" } },
        },
        _count: { _all: true },
      }),
      this.prisma.$queryRaw<Array<{
        status: string;
        outcome: string | null;
        conveyorStatus: string;
        count: bigint;
      }>>(Prisma.sql`
        SELECT latest."status", latest."outcome", latest."conveyorStatus", COUNT(*)::bigint AS "count"
        FROM (
          SELECT DISTINCT ON (attempt."conveyorId", attempt."inputIndex")
            attempt."status",
            attempt."outcome",
            conveyor."status" AS "conveyorStatus",
            attempt."conveyorId",
            attempt."inputIndex"
          FROM "PlacementConveyorAttempt" attempt
          JOIN "PlacementConveyor" conveyor ON conveyor."id" = attempt."conveyorId"
          JOIN "ProjectRun" project_run ON project_run."id" = conveyor."projectRunId"
          WHERE conveyor."projectRunId" IS NOT NULL
            AND project_run."executionOwner" = 'vnext'
          ORDER BY attempt."conveyorId", attempt."inputIndex", attempt."attemptNumber" DESC
        ) latest
        GROUP BY latest."status", latest."outcome", latest."conveyorStatus"
      `),
    ]);
    const summary = { queued: 0, running: 0, succeeded: 0, failed: 0, manualReview: 0, deadLetter: 0 };
    for (const job of legacyJobs) incrementExecutionStatus(summary, legacyExecutionStatus(job.status), Number(job._count._all));
    for (const attempt of canonicalAttempts) {
      incrementExecutionStatus(
        summary,
        canonicalExecutionStatus({ ...attempt, conveyor: { status: attempt.conveyorStatus } }),
        Number(attempt.count),
      );
    }
    return summary;
  }

  async parity(projectId?: string) {
    const [canonical, projections] = await Promise.all([
      readCanonicalEvidence(this.prisma, projectId),
      this.prisma.placement.findMany({
        where: { sourceLane: "VNEXT", ...(projectId ? { projectId } : {}) },
        select: {
          id: true,
          projectId: true,
          siteId: true,
          placedUrl: true,
          publicLinkClass: true,
          publicLinkVerifiedAt: true,
          publicLinkReason: true,
          runId: true,
        },
      }),
    ]);
    const canonicalById = new Map(canonical.map((evidence) => [evidence.id, evidence] as const));
    const projectionByEvidenceId = new Map(
      projections.flatMap((projection) => {
        const evidenceId = canonicalEvidenceId(projection.publicLinkReason);
        return evidenceId ? [[evidenceId, projection] as const] : [];
      }),
    );
    const missingProjection: string[] = [];
    const mismatched: string[] = [];
    for (const [evidenceId, evidence] of canonicalById) {
      const projection = projectionByEvidenceId.get(evidenceId);
      if (!projection) {
        missingProjection.push(evidenceId);
        continue;
      }
      const row = canonicalPlacementRow(evidence);
      if (!row || projection.projectId !== row.projectId || projection.siteId !== row.siteId
        || projection.placedUrl !== row.placedUrl || projection.publicLinkClass !== row.publicLinkClass
        || projection.runId !== row.runId || projection.publicLinkVerifiedAt?.getTime() !== row.publicLinkVerifiedAt.getTime()) {
        mismatched.push(evidenceId);
      }
    }
    const orphanProjection = [...projectionByEvidenceId.keys()].filter((evidenceId) => !canonicalById.has(evidenceId));
    return {
      canonical: canonicalById.size,
      projections: projectionByEvidenceId.size,
      matched: canonicalById.size - missingProjection.length - mismatched.length,
      missingProjection: boundedIds(missingProjection),
      orphanProjection: boundedIds(orphanProjection),
      mismatched: boundedIds(mismatched),
    };
  }

}

function readCanonicalEvidence(prisma: Pick<PlacementReadRepository, "placementEvidence">, projectId?: string) {
  return prisma.placementEvidence.findMany({
    where: {
      sourceLane: "VNEXT",
      verificationSource: { in: [...CANONICAL_PUBLIC_VERIFICATION_SOURCES] },
      verificationStatus: "verified",
      publicLinkClass: { in: [...ACCEPTED_PUBLIC_LINK_CLASSES] },
      placementConveyorAttempts: {
        some: {
          status: "TERMINAL",
          verifiedPublic: true,
          ...(projectId ? { conveyor: { targetLink: { projectId } } } : {}),
        },
      },
    },
    orderBy: [{ checkedAt: "desc" }, { id: "desc" }],
    include: canonicalEvidenceInclude,
  });
}

function canonicalPlacementRow(evidence: CanonicalEvidence) {
  if (evidence.placementConveyorAttempts.length !== 1) return null;
  const attempt = evidence.placementConveyorAttempts[0]!;
  if (!attempt.site || !evidence.publicLinkClass) return null;
  const targetLink = attempt.conveyor.targetLink;
  const row = {
    id: `canonical:${evidence.id}`,
    projectId: targetLink.projectId,
    siteId: attempt.site.id,
    jobId: null,
    profileUrl: evidence.publicUrl,
    placedUrl: evidence.publicUrl,
    anchor: targetLink.anchor,
    fallbackAction: "none" as const,
    status: "succeeded",
    publicLinkClass: evidence.publicLinkClass,
    publicLinkReason: `canonical_evidence:${evidence.id}`,
    publicLinkVerifiedAt: evidence.checkedAt,
    sourceLane: "VNEXT",
    runId: evidence.runId,
    projectRunId: attempt.conveyor.projectRunId,
    placedAt: evidence.checkedAt,
    createdAt: evidence.createdAt,
    canonicalEvidenceId: evidence.id,
    project: targetLink.project,
    site: attempt.site,
    job: null,
    targetLink,
  };
  return isCoherentPlacementResultEvidence(placementSummaryRow(row)) ? row : null;
}

function placementSummaryRow(row: {
  id: string;
  projectId: string;
  siteId: string;
  status: string;
  placedAt: Date;
  site: PlacedSiteEvidenceRow["site"];
  job: (PlacedSiteEvidenceRow["job"] & { targetLink?: unknown }) | null;
}): PlacedSiteEvidenceRow {
  const job = row.job ?? {
    id: `canonical:${row.id}`,
    siteId: row.siteId,
    projectId: row.projectId,
    status: "succeeded" as const,
    purpose: "production_placement" as const,
  };
  return { ...row, jobId: job.id, job };
}

function legacyExecutionStatus(status: string): keyof ExecutionSummary | null {
  return ({
    queued: "queued",
    retrying: "queued",
    running: "running",
    succeeded: "succeeded",
    failed: "failed",
    manual_review: "manualReview",
    dead_letter: "deadLetter",
  } as const)[status as "queued"] ?? null;
}

function canonicalExecutionStatus(attempt: { status: string; outcome: string | null; conveyor: { status: string } }) {
  if (attempt.status === "RUNNING") return "running" as const;
  if (attempt.status === "PENDING") {
    return ["ADMISSION_PENDING", "RUNNING"].includes(attempt.conveyor.status) ? "queued" as const : null;
  }
  if (attempt.outcome === "VERIFIED_PUBLIC") return "succeeded" as const;
  if ([
    "HUMAN_REQUIRED",
    "REGISTRATION_FAILED",
    "LOGIN_FAILED",
    "PLACEMENT_FAILED",
    "VERIFICATION_FAILED",
    "BUDGET_EXHAUSTED",
    "INTERNAL_ERROR",
  ].includes(attempt.outcome ?? "")) return "manualReview" as const;
  return "failed" as const;
}

function incrementExecutionStatus(
  summary: { queued: number; running: number; succeeded: number; failed: number; manualReview: number; deadLetter: number },
  status: keyof typeof summary | null,
  count = 1,
) {
  if (status) summary[status] += count;
}

function boundedIds(ids: string[]) {
  return { count: ids.length, ids: ids.sort().slice(0, 100), truncated: ids.length > 100 };
}

function canonicalEvidenceId(reason: string | null | undefined) {
  return reason?.match(/^canonical_evidence:(.+)$/u)?.[1] ?? null;
}
