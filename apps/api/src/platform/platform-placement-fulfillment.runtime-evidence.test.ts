import { describe, expect, it } from "vitest";
import { FulfillmentReducer, type InternalFulfillment } from "./platform-placement-fulfillment";

// Pure reducer characterization, not a database/queue or browser test.
// Authored statically; execution and typechecking are left to local reviewers.
describe("runtime planning evidence propagation", () => {
  for (const pendingReconciliation of [null, "REGISTRATION_SUBMIT"] as const) {
    it.each(["NEW_INTENT", "OPERATOR"] as const)(
      `INDETERMINATE/%s stays terminal with pending reconciliation ${pendingReconciliation}`,
      (next) => {
        const current: InternalFulfillment = {
          ref: "fulfillment:runtime-evidence" as InternalFulfillment["ref"],
          intentRef: "placement-intent:runtime-evidence" as InternalFulfillment["intentRef"],
          version: 2,
          milestone: "OBSERVED",
          receiptId: "receipt:before-stop",
          spentUsd: 0.07,
          result: null,
          accountRoute: "FRESH_REGISTRATION",
          latestPageState: null,
          accountState: "NONE",
          placementState: "NONE",
          credentialRef: "credential-runtime-evidence",
          authStateRef: "auth-runtime-evidence",
          mailboxLeaseRef: "mailbox-runtime-evidence",
          pendingReconciliation,
          candidatePublicUrl: null,
          traceCandidateRef: null,
        };
        const reducer = new FulfillmentReducer();
        const diagnosticRef = "model-request-already-dispatched-reconciliation-required";
        const reduced = reducer.reduce(current, {
          kind: "WORK_STOPPED", disposition: "INDETERMINATE", next, diagnosticRef,
        }, { stage: "REGISTER", noUnresolvedStageMutation: true });

        // Even an otherwise retryable stage fence is not authorization to
        // repeat an indeterminate operation. The advice is persisted, not run.
        expect(reduced.next).toBeNull();
        expect(reduced.state.result).toEqual({
          kind: "STOPPED", disposition: "INDETERMINATE", next, diagnosticRef,
        });
        expect(reduced.state).toMatchObject({
          version: current.version + 1,
          milestone: current.milestone,
          spentUsd: current.spentUsd,
          accountRoute: current.accountRoute,
          accountState: current.accountState,
          placementState: current.placementState,
          latestPageState: current.latestPageState,
          credentialRef: current.credentialRef,
          authStateRef: current.authStateRef,
          mailboxLeaseRef: current.mailboxLeaseRef,
          pendingReconciliation,
          candidatePublicUrl: current.candidatePublicUrl,
          traceCandidateRef: current.traceCandidateRef,
        });
        expect(reduced.state.automaticRecovery).toBeUndefined();
        expect(reduced.state.recoveryAttempts).toBeUndefined();
        expect(current.result).toBeNull();

        // A late duplicate cannot reopen or rewrite a settled result.
        const duplicate = reducer.reduce(reduced.state, {
          kind: "WORK_STOPPED", disposition: "TRANSIENT", next: "RETRY_LATER",
          diagnosticRef: "late-duplicate",
        }, { stage: "REGISTER", noUnresolvedStageMutation: true });
        expect(duplicate.state).toBe(reduced.state);
        expect(duplicate.next).toBeNull();
      },
    );
  }
});
