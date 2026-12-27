import { Prisma } from "@prisma/client";

export type DiscoveryRunLeaseTransaction = Pick<Prisma.TransactionClient, "$executeRaw">;

/**
 * Serializes queue/cancellation decisions and persisted stats snapshots for
 * one DiscoveryRun across all API processes. The transaction-scoped lock is
 * released automatically on commit/rollback, including when Redis rejects a
 * queue write.
 */
export async function lockDiscoveryRunLease(tx: DiscoveryRunLeaseTransaction, runId: string): Promise<void> {
  await tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${`discovery-run:${runId}`}))`);
}

/** All actions for one run deliberately share one BullMQ identity. */
export function discoveryRunJobId(runId: string): string {
  return `discovery-job-${runId}`;
}

export function legacyDiscoveryRunJobIds(runId: string): string[] {
  return ["run", "retry", "ahrefs"].map((name) => `discovery-${name}-${runId}`);
}
