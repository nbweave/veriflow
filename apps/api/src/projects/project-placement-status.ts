import { Prisma, ProjectPlacementPolicy, ProjectRunStatus } from "@prisma/client";
import { readAcceptedPlacementCounts } from "../placements/placement-read.service";
import {
  buildCompletedPlacementWhere,
  isExactPlacementAcceptedForPolicy,
  type ExactPlacementEvidence
} from "../sites/site-public-evidence";

export { buildCompletedPlacementWhere } from "../sites/site-public-evidence";

type ComputedPlacementProjectStatus =
  | "completed"
  | "running"
  | "manual_review"
  | "insufficient_sites";

export type ResolvedPlacementProjectStatus = ComputedPlacementProjectStatus
  | "planning"
  | "awaiting_approval"
  | "paused"
  | "stopped";

/**
 * A project is completed only by the quality recorded for the exact public
 * placement. Site-level qualification is an input to scheduling, not proof
 * that a particular worker result kept the requested link quality.
 */
export function isProjectJobReservation(
  placementPolicy: ProjectPlacementPolicy,
  job: { status: string; placement?: ExactPlacementEvidence | null }
): boolean {
  if (["queued", "running", "retrying"].includes(job.status)) return true;
  return job.status === "succeeded" &&
    isExactPlacementAcceptedForPolicy(placementPolicy, job.placement);
}

async function countAcceptedPlacements(
  tx: Prisma.TransactionClient,
  projectId: string,
  placementPolicy: ProjectPlacementPolicy,
  projectRunId?: string,
) {
  const counts = await readAcceptedPlacementCounts(
    tx,
    [{ id: projectId, placementPolicy }],
    projectRunId,
  );
  return counts.get(projectId) ?? 0;
}

export async function resolveProjectStatusAfterWorkerError(
  tx: Prisma.TransactionClient,
  projectId: string,
  requiredLinks: number,
  placementPolicy: ProjectPlacementPolicy,
  finalStatus: string
): Promise<"completed" | "running" | "manual_review" | "planning" | "awaiting_approval" | "paused" | "stopped"> {
  const lifecycleStatus = await readProtectedLifecycleStatus(tx, projectId);
  if (lifecycleStatus) return lifecycleStatus;
  const succeededCount = await countAcceptedPlacements(tx, projectId, placementPolicy);
  const status = succeededCount >= requiredLinks
    ? "completed"
    : finalStatus === "retrying" ? "running" : "manual_review";
  await updateLatestProjectRunStatusTx(tx, projectId, status);
  return status;
}

export async function resolveProjectStatus(
  tx: Prisma.TransactionClient,
  projectId: string,
  requiredLinks: number,
  placementPolicy: ProjectPlacementPolicy
): Promise<ComputedPlacementProjectStatus> {
  const [succeededCount, activeCount, manualReviewCount] = await Promise.all([
    countAcceptedPlacements(tx, projectId, placementPolicy),
    tx.job.count({ where: { projectId, status: { in: ["queued", "running", "retrying"] } } }),
    tx.job.count({ where: { projectId, status: { in: ["manual_review", "dead_letter"] } } })
  ]);

  if (succeededCount >= requiredLinks) return "completed";
  if (activeCount > 0) return "running";
  if (manualReviewCount > 0) return "manual_review";
  return "insufficient_sites";
}

export async function reconcileProjectStatusTx(
  tx: Prisma.TransactionClient,
  projectId: string,
  requiredLinks: number,
  placementPolicy: ProjectPlacementPolicy
) {
  await tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${`project-status:${projectId}`}))`);
  const lifecycleStatus = await readProtectedLifecycleStatus(tx, projectId);
  if (lifecycleStatus) return lifecycleStatus;
  const status = await resolveProjectStatus(tx, projectId, requiredLinks, placementPolicy);
  await tx.project.update({ where: { id: projectId }, data: { status } });
  await updateLatestProjectRunStatusTx(tx, projectId, status);
  return status;
}

async function readProtectedLifecycleStatus(
  tx: Prisma.TransactionClient,
  projectId: string
): Promise<"planning" | "awaiting_approval" | "paused" | "stopped" | null> {
  const projectClient = (tx as Prisma.TransactionClient & {
    project?: { findUnique?: (args: unknown) => Promise<{ status: string } | null> };
  }).project;
  if (typeof projectClient?.findUnique !== "function") return null;
  const project = await projectClient.findUnique({ where: { id: projectId }, select: { status: true } });
  return project && ["planning", "awaiting_approval", "paused", "stopped"].includes(project.status)
    ? project.status as "planning" | "awaiting_approval" | "paused" | "stopped"
    : null;
}

async function updateLatestProjectRunStatusTx(
  tx: Prisma.TransactionClient,
  projectId: string,
  status: ComputedPlacementProjectStatus
) {
  const projectRunClient = (tx as Prisma.TransactionClient & {
    projectRun?: {
      findFirst?: (args: unknown) => Promise<{ id: string } | null>;
      update?: (args: unknown) => Promise<unknown>;
    };
  }).projectRun;
  if (typeof projectRunClient?.findFirst !== "function" || typeof projectRunClient.update !== "function") return;
  const run = await projectRunClient.findFirst({
    where: { projectId, status: { in: ["queued", "running"] } },
    orderBy: { sequence: "desc" },
    select: { id: true }
  });
  if (!run) return;
  await projectRunClient.update({
    where: { id: run.id },
    data: {
      status: status as ProjectRunStatus,
      ...(status === "completed" ? { completedAt: new Date() } : {})
    }
  });
}

export async function reconcilePlacementJobProjectStatusTx(
  tx: Prisma.TransactionClient,
  jobId: string
) {
  const job = await tx.job.findUnique({
    where: { id: jobId },
    select: {
      projectId: true,
      project: { select: { requiredLinks: true, placementPolicy: true } }
    }
  });
  if (!job) return null;
  return reconcileProjectStatusTx(
    tx,
    job.projectId,
    job.project.requiredLinks,
    job.project.placementPolicy
  );
}

/** Canonical ProjectRun reconciliation. The exact run relation prevents a
 * late terminal callback from overwriting a newer operator run. */
export async function reconcileVnextProjectRunTx(
  tx: Prisma.TransactionClient,
  projectRunId: string,
) {
  const owner = await tx.projectRun.findUnique({ where: { id: projectRunId }, select: { projectId: true } });
  if (!owner) return null;
  await tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${`project-status:${owner.projectId}`}))`);
  const run = await tx.projectRun.findUnique({
    where: { id: projectRunId },
    include: {
      project: { select: { id: true, status: true, requiredLinks: true, placementPolicy: true } },
      placementConveyors: {
        include: { attempts: { orderBy: [{ inputIndex: "asc" }, { attemptNumber: "desc" }] } },
      },
    },
  });
  if (!run || run.executionOwner !== "vnext") return null;
  if (["paused", "stopped"].includes(run.status) || ["paused", "stopped"].includes(run.project.status)) return run.status;
  const latestRun = await tx.projectRun.findFirst({
    where: { projectId: run.projectId },
    orderBy: { sequence: "desc" },
    select: { id: true },
  });
  const [acceptedForRun, acceptedForProject] = await Promise.all([
    countAcceptedPlacements(tx, run.projectId, run.project.placementPolicy, run.id),
    latestRun?.id === run.id
      ? countAcceptedPlacements(tx, run.projectId, run.project.placementPolicy)
      : Promise.resolve(0),
  ]);
  const ownedAttempts = run.placementConveyors.flatMap((conveyor) =>
    latestCanonicalAttempts(conveyor.attempts).map((attempt) => ({ attempt, conveyorStatus: conveyor.status })),
  );
  const attempts = ownedAttempts.map((entry) => entry.attempt);
  const active = ownedAttempts.filter(({ attempt, conveyorStatus }) =>
    attempt.status === "RUNNING"
    || attempt.status === "PENDING" && ["ADMISSION_PENDING", "RUNNING"].includes(conveyorStatus),
  );
  const preparing = run.domainPlan ? await tx.domainJourney.count({ where: { runId: run.id, status: { in: ["DISCOVERY_REQUIRED", "RESEARCH_QUEUED", "CANDIDATE_READY"] } } }) : 0;
  const runQuotaSatisfied = latestRun?.id !== run.id
    && run.placementConveyors.length > 0
    && acceptedForRun >= run.placementConveyors.length;
  const projectQuotaSatisfied = latestRun?.id === run.id
    && acceptedForProject >= run.project.requiredLinks;
  let status: "completed" | "queued" | "running" | "manual_review" | "insufficient_sites";
  if (runQuotaSatisfied || projectQuotaSatisfied) {
    status = "completed";
    const now = new Date();
    for (const conveyor of run.placementConveyors) {
      if (!["ADMISSION_PENDING", "RUNNING", "STOP_REQUESTED"].includes(conveyor.status)) continue;
      const hasRunning = conveyor.attempts.some((attempt) => attempt.status === "RUNNING");
      await tx.placementConveyor.update({
        where: { id: conveyor.id },
        data: { status: hasRunning ? "STOP_REQUESTED" : "STOPPED", stopRequestedAt: now },
      });
    }
  } else if (active.length || preparing) {
    status = active.some(({ attempt }) => attempt.status === "RUNNING") ? "running" : "queued";
  } else {
    const repairable = attempts.some((attempt) => [
      "HUMAN_REQUIRED",
      "REGISTRATION_FAILED",
      "LOGIN_FAILED",
      "PLACEMENT_FAILED",
      "VERIFICATION_FAILED",
      "BUDGET_EXHAUSTED",
      "INTERNAL_ERROR",
    ].includes(attempt.outcome ?? ""));
    status = repairable ? "manual_review" : "insufficient_sites";
  }

  await tx.projectRun.update({
    where: { id: run.id },
    data: {
      status,
      executionReconciledAt: new Date(),
      ...(status === "completed" ? { completedAt: new Date() } : {}),
    },
  });
  if (latestRun?.id === run.id && !["paused", "stopped"].includes(run.project.status)) {
    await tx.project.update({ where: { id: run.projectId }, data: { status } });
  }
  return status;
}

function latestCanonicalAttempts<T extends { inputIndex: number; attemptNumber: number }>(attempts: T[]) {
  const latest = new Map<number, T>();
  for (const attempt of attempts) {
    const current = latest.get(attempt.inputIndex);
    if (!current || current.attemptNumber < attempt.attemptNumber) latest.set(attempt.inputIndex, attempt);
  }
  return [...latest.values()];
}
