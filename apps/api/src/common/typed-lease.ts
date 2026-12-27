export type LeaseScope = "FULFILLMENT" | "RESOURCE" | "MAILBOX";

export type LeaseFence<Scope extends LeaseScope = LeaseScope> = Readonly<{
  scope: Scope;
  leaseId: string;
  ownerId: string;
  generation: number;
  policyVersion: string;
}>;

export function assertLeaseFence<Scope extends LeaseScope>(fence: LeaseFence<Scope>): LeaseFence<Scope> {
  if (!fence || !fence.leaseId.trim() || !fence.ownerId.trim() || !fence.policyVersion.trim() || !Number.isSafeInteger(fence.generation) || fence.generation < 1) {
    throw new Error("LEASE_FENCE_INVALID");
  }
  return Object.freeze({ ...fence });
}

/** Prisma predicate adapter for the existing conveyor lease columns. Expiry is
 * deliberately supplied by the caller and never trusted from a capability. */
export function activeFenceWhere(fence: LeaseFence<"FULFILLMENT">, now = new Date()) {
  const current = assertLeaseFence(fence);
  return {
    id: current.leaseId,
    leaseOwner: current.ownerId,
    leaseGeneration: current.generation,
    leaseExpiresAt: { gt: now }
  } as const;
}

export function nextLeaseGeneration(current: number, proposed: number) {
  if (!Number.isSafeInteger(current) || current < 0 || !Number.isSafeInteger(proposed) || proposed <= current) {
    throw new Error("LEASE_GENERATION_REGRESSION");
  }
  return proposed;
}
