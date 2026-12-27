import type { WorkKind } from "./platform-placement-fulfillment";

export type FulfillmentRecovery = Readonly<{
  stage: WorkKind;
  attempts: number;
  diagnosticRef: string;
  decision?: "WAIT" | "REOBSERVE" | "RETRY_STAGE" | "REFRESH_RESOURCE";
}>;
export type RecoveryFence = Readonly<{ stage: WorkKind; noUnresolvedStageMutation: boolean }>;

export function recoveryLimit(stage: WorkKind) { return stage === "VERIFY_PUBLIC" || stage === "RECONCILE" ? 24 : stage === "VERIFY_EMAIL" ? 6 : 3; }
export function recoveryDelayMs(recovery: FulfillmentRecovery) {
  // Publication moderation can take hours. Only read-only verification is
  // delayed this long; the pool deadline and pause/stop still fence claims.
  return recovery.stage === "VERIFY_PUBLIC" || recovery.stage === "RECONCILE" ? Math.min(3_600_000, 60_000 * 2 ** Math.max(0, recovery.attempts - 1))
    : 30_000 * Math.min(recovery.attempts, 4);
}
export function recoveryDecision(stage: WorkKind, reason: string): NonNullable<FulfillmentRecovery["decision"]> {
  if (stage === "VERIFY_EMAIL" || stage === "VERIFY_PUBLIC") return "WAIT";
  if (reason.startsWith("registration-resource-")) return "REFRESH_RESOURCE";
  return stage === "OBSERVE_CURRENT_STATE" ? "REOBSERVE" : "RETRY_STAGE";
}

/** Only the repository can attest to absence of a stage mutation. A worker
 * saying RETRY_LATER alone never grants permission to resubmit. */
export function retryableStage(fence?: RecoveryFence): WorkKind | null {
  return fence?.noUnresolvedStageMutation && ["OBSERVE_CURRENT_STATE", "REGISTER", "CLEAN_LOGIN", "PLACE"].includes(fence.stage) ? fence.stage : null;
}
