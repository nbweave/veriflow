import { ConflictException } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { buildWriterProvenance, buildWriterStamp } from "../common/m1-writer-ownership";
import type { PrismaService } from "../prisma/prisma.service";
import type { PlacementExecutionFence } from "./platform-conveyor-contract";

const PLACEMENT_INTENT_WRITER = buildWriterStamp("platform-placement-mutation-intent");

export async function preparePlacementMutationIntent(prisma: PrismaService, input: { runId: string; siteId: string; credentialId: string; conveyorAttemptId: string; targetLinkId: string; fence: PlacementExecutionFence }) {
  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${`placement-intent:${input.siteId}:${input.targetLinkId}`}))`);
    const attempt = await tx.placementConveyorAttempt.findFirst({ where: { id: input.conveyorAttemptId, platformRunId: input.runId, status: "RUNNING", leaseOwner: input.fence.leaseOwner, leaseGeneration: input.fence.leaseGeneration, leaseExpiresAt: { gt: new Date() }, conveyor: { targetLinkId: input.targetLinkId } }, select: { id: true } });
    if (!attempt) throw new ConflictException("CONVEYOR_EXECUTION_FENCED");
    const platformAccount = await tx.platformAccount.findFirst({ where: { runId: input.runId, siteId: input.siteId, siteAccountCredentialId: input.credentialId, cleanLoginPassed: true }, select: { id: true } });
    if (!platformAccount) throw new ConflictException("PLACEMENT_INTENT_ACCOUNT_NOT_PROVEN");
    const run = await tx.platformRun.findUnique({ where: { id: input.runId }, select: { idempotencyKey: true, intentId: true, cohortId: true, policyVersion: true } });
    if (!run) throw new ConflictException("PLACEMENT_INTENT_RUN_NOT_FOUND");
    const unresolved = await tx.placementMutationIntent.findFirst({ where: { siteId: input.siteId, targetLinkId: input.targetLinkId, status: { in: ["PREPARED", "DISPATCHED", "RECONCILIATION_REQUIRED"] } }, select: { id: true } });
    if (unresolved) throw new ConflictException("PLACEMENT_RECONCILIATION_REQUIRED");
    const latest = await tx.placementMutationIntent.findFirst({ where: { runId: input.runId }, orderBy: { mutationGeneration: "desc" }, select: { mutationGeneration: true } });
    const mutationGeneration = (latest?.mutationGeneration ?? 0) + 1;
    const provenance = buildWriterProvenance("platform-placement-mutation-intent", { intentId: run.intentId ?? run.idempotencyKey, runId: input.runId, cohortId: run.cohortId, policyVersion: run.policyVersion ?? "platform-placement-intent/v1" });
    return tx.placementMutationIntent.create({ data: { idempotencyKey: `canonical-placement:${input.runId}:${mutationGeneration}`, runId: input.runId, fulfillmentRef: provenance.intentId!, conveyorAttemptId: input.conveyorAttemptId, siteId: input.siteId, platformAccountId: platformAccount.id, targetLinkId: input.targetLinkId, mutationGeneration, logicalMutationOrdinal: mutationGeneration, leaseGeneration: input.fence.leaseGeneration, leaseOwner: input.fence.leaseOwner, mutationClass: "PLACEMENT_WRITE", operation: "PLACEMENT_WRITE", writerId: provenance.writerId, sourceLane: provenance.sourceLane, cohortId: provenance.cohortId, policyVersion: provenance.policyVersion, status: "PREPARED" } });
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
}

export async function finalizePlacementMutationIntent(prisma: PrismaService, id: string, status: "DISPATCHED" | "CANCELLED" | "RECONCILIATION_REQUIRED", reconciliationCode: string) {
  const now = new Date();
  const updated = await prisma.placementMutationIntent.updateMany({ where: { id, status: "PREPARED" }, data: { status, reconciliationCode, ...(status === "DISPATCHED" ? { dispatchedAt: now } : { reconciledAt: now }), ...PLACEMENT_INTENT_WRITER } });
  if (!updated.count) throw new ConflictException("PLACEMENT_INTENT_STATE_CONFLICT");
}
