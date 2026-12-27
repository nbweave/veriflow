import { ConflictException } from "@nestjs/common";
import { Prisma } from "@prisma/client";

const ACTIVE_LEGACY_JOB_STATUSES = ["queued", "running", "retrying", "manual_review"] as const;

/** Serializes every execution owner for one site/target pair. Legacy Job
 * creation uses the same advisory locks in its database trigger. */
export async function assertVnextExecutionOwnerAvailable(
  tx: Pick<Prisma.TransactionClient, "$executeRaw" | "job" | "placementConveyorAttempt" | "resourceLease">,
  siteId: string,
  targetLinkId: string,
  allowedSiteLeaseId?: string,
) {
  for (const ownerKey of [`execution-owner-site:${siteId}`, `execution-owner:${siteId}:${targetLinkId}`]) {
    await tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtextextended(${ownerKey}, 0))`);
  }
  const [legacyJob, activeVnextAttempt, activeSiteLease] = await Promise.all([
    tx.job.findFirst({
      where: {
        siteId,
        sourceLane: { not: "VNEXT" },
        status: { in: [...ACTIVE_LEGACY_JOB_STATUSES] },
        OR: [{ targetLinkId }, { targetLinkId: null }],
      },
      select: { id: true },
    }),
    tx.placementConveyorAttempt.findFirst({
      where: {
        siteId,
        status: { in: ["PENDING", "RUNNING"] },
        // One site-wide execution owner prevents two projects from creating
        // separate accounts or publishing concurrently on the same domain.
        conveyor: { status: { in: ["RUNNING", "STOP_REQUESTED"] } },
      },
      select: { id: true },
    }),
    tx.resourceLease.findFirst({
      where: {
        kind: "site",
        resourceId: siteId,
        status: "active",
        expiresAt: { gt: new Date() },
        ...(allowedSiteLeaseId ? { id: { not: allowedSiteLeaseId } } : {}),
      },
      select: { id: true },
    }),
  ]);
  if (legacyJob || activeVnextAttempt || activeSiteLease) throw new ConflictException("AMBIGUOUS_EXECUTION_OWNERSHIP");
}
