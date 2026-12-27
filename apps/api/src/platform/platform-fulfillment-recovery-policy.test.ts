import { describe, expect, it, vi } from "vitest";
import { FulfillmentReducer, type InternalFulfillment } from "./platform-placement-fulfillment";
import { pendingPublicVerificationDeadlineTx } from "./platform-placement-fulfillment-durable";
import { recoveryDelayMs, recoveryLimit } from "./platform-fulfillment-recovery-policy";

const current = (): InternalFulfillment => ({ ref: "fulfillment:test" as never, intentRef: "intent:test" as never,
  version: 1, milestone: "PLACEMENT_DISPATCHED", receiptId: "receipt:test", spentUsd: 0, result: null,
  accountRoute: "ACCOUNTLESS", latestPageState: null, accountState: "ACCOUNT_NOT_REQUIRED", placementState: "PERSISTED",
  credentialRef: null, authStateRef: null, mailboxLeaseRef: null, pendingReconciliation: null,
  candidatePublicUrl: "https://site.example/post/one", traceCandidateRef: null });

describe("durable stage recovery", () => {
  it("waits for moderation without requesting another publication and eventually stops", () => {
    const reducer = new FulfillmentReducer();
    let state = current();
    let elapsed = 0;
    const fact = { kind: "PUBLIC_VERIFICATION_TRANSIENT" as const, diagnosticRef: "public-link-not-observed" };
    for (let index = 0; index < recoveryLimit("VERIFY_PUBLIC"); index++) {
      const outcome = reducer.reduce(state, fact);
      expect(outcome.next).toBe("VERIFY_PUBLIC");
      expect(outcome.state).toMatchObject({ result: null, placementState: "PERSISTED", candidatePublicUrl: state.candidatePublicUrl });
      elapsed += recoveryDelayMs(outcome.state.automaticRecovery!);
      // Simulate a worker/process restart through the persisted representation.
      state = JSON.parse(JSON.stringify(outcome.state));
    }
    expect(elapsed).toBeGreaterThan(12 * 3_600_000);
    expect(elapsed).toBeLessThan(24 * 3_600_000);
    expect(reducer.reduce(state, fact)).toMatchObject({ next: null, state: { result: { kind: "STOPPED", diagnosticRef: "public-verification-wait-exhausted" } } });
  });

  it("requires repository proof before retrying a stage and keeps its retry count across stage changes", () => {
    const reducer = new FulfillmentReducer();
    const fact = { kind: "WORK_STOPPED" as const, disposition: "TRANSIENT" as const, next: "RETRY_LATER" as const, diagnosticRef: "browser-navigation-timeout" };
    const state = { ...current(), placementState: "NONE" as const };
    expect(reducer.reduce(state, fact).next).toBeNull();
    expect(reducer.reduce(state, fact, { stage: "PLACE", noUnresolvedStageMutation: false }).next).toBeNull();
    const first = reducer.reduce(state, fact, { stage: "PLACE", noUnresolvedStageMutation: true });
    expect(first.next).toBe("PLACE");
    expect(reducer.reduce({ ...first.state, automaticRecovery: { stage: "OBSERVE_CURRENT_STATE", attempts: 1, diagnosticRef: "other" }, recoveryAttempts: { PLACE: 3 } }, fact,
      { stage: "PLACE", noUnresolvedStageMutation: true }).next).toBeNull();
  });

  it("keeps an unresolved publication in bounded read-only reconciliation while its result is hidden", () => {
    const reducer = new FulfillmentReducer();
    let state: InternalFulfillment = { ...current(), placementState: "DISPATCHED", pendingReconciliation: "PLACEMENT_WRITE" };
    const fact = { kind: "RECONCILIATION_COMPLETED" as const, operation: "PLACEMENT_WRITE" as const,
      outcome: "INDETERMINATE" as const, pageState: {} as never, publicUrl: state.candidatePublicUrl };
    for (let i = 0; i < recoveryLimit("RECONCILE"); i++) {
      const outcome = reducer.reduce(state, fact);
      expect(outcome.next).toBe("RECONCILE");
      expect(outcome.state.pendingReconciliation).toBe("PLACEMENT_WRITE");
      expect(outcome.state.result).toBeNull();
      state = outcome.state;
    }
    expect(reducer.reduce(state, fact).next).toBeNull();
  });

  it.each(["current", "settled", "wrong-stage", "old-generation", "uncertain", "deadline", "corrective"] as const)("renews only an outstanding canonical public wait: %s", async (condition) => {
    const now = new Date("2026-09-07T10:00:00Z");
    const state: InternalFulfillment = { ...current(), pendingReconciliation: condition === "uncertain" ? "PLACEMENT_WRITE" : null };
    const work = { ref: "work-public-test", fulfillmentRef: state.ref, kind: condition === "wrong-stage" ? "PLACE" : "VERIFY_PUBLIC",
      generation: condition === "old-generation" ? 1 : 2,
      ...(condition === "corrective" ? { executionFence: { noFollowup: true, requiredReleaseSha: "a".repeat(40) } } : {}) };
    const tx = { platformRunEvent: {
      findFirst: vi.fn(async (query: any) => query.where.eventType === "FULFILLMENT_WORK_REQUESTED"
        ? { payload: { schemaVersion: "fulfillment-work/v1", work } }
        : { payload: { schemaVersion: "placement-fulfillment-state/v1", fulfillmentRef: state.ref, state } }),
      findUnique: vi.fn(async () => condition === "settled" ? { id: "settled" } : null),
    } };
    const deadline = await pendingPublicVerificationDeadlineTx(tx as never, { platformRunId: "run-test", startedAt: new Date(now.getTime() - (condition === "deadline" ? 25 : 2) * 3_600_000) }, now);
    if (condition === "current") expect(deadline?.getTime()).toBe(now.getTime() + 22 * 3_600_000);
    else expect(deadline).toBeNull();
  });
});
