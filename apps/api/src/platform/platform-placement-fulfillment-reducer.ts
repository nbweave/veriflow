import { recoveryDecision, recoveryLimit, retryableStage, type RecoveryFence } from "./platform-fulfillment-recovery-policy";
import { deepFreeze, digest } from "./platform-placement-fulfillment-envelope";
import type { StructuredPageState } from "@veriflow/shared";
import {
  ACCOUNT_ACTIVATION_PREFIX,
  ACCOUNT_ACTIVATION_VERIFIED,
  ACCOUNT_RECOVERY_ACTIVATION_NEEDED,
  ACCOUNT_RECOVERY_CONFIRMED,
  ACCOUNT_RECOVERY_REJECTED,
  ACCOUNT_RECOVERY_UNKNOWN,
  type AccountActivationDispatchClass,
  type AccountRecoveryMarker,
  type FulfillmentWorkFact,
  type InternalFulfillment,
  type WorkKind,
} from "./platform-placement-fulfillment-contract";
import type { EmailVerificationRoute } from "./platform-email-verification-contract";

/** What the durable layer, never the worker, states about a stop: the stage's recovery fence and, for a VERIFY_EMAIL
 * work, the run's e-mail verification route, which the durable layer derives from the run's own immutable lineage
 * (REG-W5-R0-01, LEAD DECISIONS 14.4). It only scopes the related-mail wait below; it grants no stage retry (a
 * VERIFY_EMAIL fence never attests the absence of a stage mutation). */
export type FulfillmentStopFence = RecoveryFence & Readonly<{ emailVerificationRoute?: EmailVerificationRoute }>;

/** Root1425: the durable layer's statement, from the persisted conveyor policy (never the worker), that this
 * fulfillment is ONE login-only proof of the bound credential. It ends at ACCOUNT_PROVEN and never registers or places. */
export type FulfillmentAccountProofScope = Readonly<{ credentialRef: string }>;

/** Pure owner of durable business progress. It returns at most one next work
 * kind and knows nothing about queue transport or browser mechanics. */
export class FulfillmentReducer {
  reduce(current: InternalFulfillment, fact: FulfillmentWorkFact, recoveryFence?: FulfillmentStopFence, accountProof?: FulfillmentAccountProofScope): Readonly<{ state: InternalFulfillment; next: WorkKind | null }> {
    if (current.accountRecovery && accountProof) throw new Error("ACCOUNT_RECOVERY_AUTHORITY_EXCLUSIVE");
    if (current.accountRecovery?.mode === "ACTIVATION_ONLY" && !current.result) return reduceAccountActivation(current, fact);
    if (current.accountRecovery && !current.result) return reduceAccountRecovery(current, fact, (state, next) => this.reduceOrdinary(state, next, recoveryFence, accountProof));
    return this.reduceOrdinary(current, fact, recoveryFence, accountProof);
  }

  private reduceOrdinary(current: InternalFulfillment, fact: FulfillmentWorkFact, recoveryFence?: FulfillmentStopFence, accountProof?: FulfillmentAccountProofScope): Readonly<{ state: InternalFulfillment; next: WorkKind | null }> {
    if (current.result) return { state: current, next: null };
    if (fact.kind === "WORK_STOPPED") {
      const candidateStage = automaticRecoveryStage(current, fact, recoveryFence?.emailVerificationRoute) ?? (fact.disposition === "TRANSIENT" && fact.next === "RETRY_LATER" && !current.pendingReconciliation ? retryableStage(recoveryFence) : null);
      // A login-only proof recovers only its own observation/login stages (a login retry only before any LOGIN_SUBMIT).
      const recoveryStage = accountProof && candidateStage && !["OBSERVE_CURRENT_STATE", "CLEAN_LOGIN"].includes(candidateStage) ? null : candidateStage;
      const recoveryAttempts = recoveryStage ? current.recoveryAttempts?.[recoveryStage] ?? (current.automaticRecovery?.stage === recoveryStage ? current.automaticRecovery.attempts : 0) : 0;
      if (recoveryStage && recoveryAttempts < recoveryLimit(recoveryStage)) {
        return { state: advanceFulfillment(current, {
          automaticRecovery: { stage: recoveryStage, attempts: recoveryAttempts + 1, diagnosticRef: fact.diagnosticRef, decision: recoveryDecision(recoveryStage, fact.diagnosticRef) },
          recoveryAttempts: { ...current.recoveryAttempts, [recoveryStage]: recoveryAttempts + 1 },
          latestPageState: fact.pageState ?? current.latestPageState,
        }), next: recoveryStage };
      }
      if (shouldProbeSubmittedFreshAccountAfterMissingVerificationMail(current, fact)) {
        return {
          state: advanceFulfillment(current, {
            accountState: "REGISTERED",
            latestPageState: fact.pageState ?? current.latestPageState,
            verificationMailMissing: true,
          }),
          next: "CLEAN_LOGIN",
        };
      }
      return {
        state: advanceFulfillment(current, {
          result: { kind: "STOPPED", disposition: fact.disposition, next: fact.next, diagnosticRef: fact.diagnosticRef },
        }),
        next: null,
      };
    }
    if (fact.kind === "READONLY_RESEARCH_COMPLETED") {
      if (current.milestone !== "ACCEPTED") throw new Error("FULFILLMENT_FACT_OUT_OF_ORDER");
      return {
        state: advanceFulfillment(current, {
          milestone: "OBSERVED",
          latestPageState: fact.pageState,
          result: {
            kind: "READONLY_RESEARCH_COMPLETE",
            observationId: fact.pageState.observationId,
            executionStateHash: fact.pageState.hashes.executionStateHash,
          },
        }),
        next: null,
      };
    }
    if (fact.kind === "OBSERVATION_COMPLETED") {
      if (current.milestone !== "ACCEPTED") throw new Error("FULFILLMENT_FACT_OUT_OF_ORDER");
      if (accountProof && (fact.accountRoute !== "EXISTING_ACCOUNT" || fact.existingCredentialRef !== accountProof.credentialRef)) {
        return { state: advanceFulfillment(current, { latestPageState: fact.pageState, result: accountProofStop("UNSUPPORTED", "account-proof-bound-existing-account-required") }), next: null };
      }
      if (fact.accountRoute === "ACCOUNTLESS") {
        if (fact.existingCredentialRef || fact.registrationPrefillReady) throw new Error("ACCOUNTLESS_RESOURCE_BINDING_INVALID");
        return {
          state: advanceFulfillment(current, {
            milestone: "ACCOUNT_NOT_REQUIRED",
            accountRoute: "ACCOUNTLESS",
            accountState: "ACCOUNT_NOT_REQUIRED",
            placementState: "DISCOVERED",
            latestPageState: fact.pageState,
          }),
          next: "PLACE",
        };
      }
      if (fact.accountRoute === "FRESH_REGISTRATION" && !fact.registrationPrefillReady) {
        return {
          state: advanceFulfillment(current, {
            latestPageState: fact.pageState,
            result: {
              kind: "STOPPED",
              disposition: "UNSUPPORTED",
              next: "NEW_INTENT",
              diagnosticRef: "registration-surface-not-ready-after-exploration",
            },
          }),
          next: null,
        };
      }
      if (fact.accountRoute === "EXISTING_ACCOUNT" && !fact.existingCredentialRef) {
        throw new Error("EXISTING_CREDENTIAL_REQUIRED");
      }
      return {
        state: advanceFulfillment(current, {
          milestone: "OBSERVED" as const,
          accountRoute: fact.accountRoute,
          accountState: fact.accountRoute === "EXISTING_ACCOUNT" ? "EXISTING_SELECTED" : "NONE",
          latestPageState: fact.pageState,
          // A proof binds its one credential from observation on, so an uncertain login reconciles against it alone.
          ...(accountProof ? { credentialRef: accountProof.credentialRef } : {}),
        }),
        next: fact.accountRoute === "EXISTING_ACCOUNT" ? "CLEAN_LOGIN" : "REGISTER",
      };
    }
    if (fact.kind === "EXISTING_ACCOUNT_REJECTED") {
      if (current.milestone !== "OBSERVED" || current.accountRoute !== "EXISTING_ACCOUNT") throw new Error("FULFILLMENT_FACT_OUT_OF_ORDER");
      // Never a fresh registration after a refused proof: the original submitted episode stays as it is.
      if (accountProof) return { state: advanceFulfillment(current, { latestPageState: fact.pageState, result: accountProofStop("INDETERMINATE", "account-proof-existing-account-rejected") }), next: null };
      return {
        state: advanceFulfillment(current, { accountRoute: "FRESH_REGISTRATION", accountState: "NONE", latestPageState: fact.pageState }),
        next: "REGISTER",
      };
    }
    if (fact.kind === "REGISTRATION_COMPLETED") {
      if (current.milestone !== "OBSERVED" || current.accountRoute !== "FRESH_REGISTRATION") throw new Error("FULFILLMENT_FACT_OUT_OF_ORDER");
      return {
        state: advanceFulfillment(current, {
          accountState: fact.verificationRequired ? "VERIFICATION_REQUIRED" : "REGISTERED",
          latestPageState: fact.pageState,
          credentialRef: fact.credentialRef,
          authStateRef: fact.authStateRef,
          mailboxLeaseRef: fact.mailboxLeaseRef,
          verificationMailMissing: false,
        }),
        next: fact.verificationRequired ? "VERIFY_EMAIL" : "CLEAN_LOGIN",
      };
    }
    if (fact.kind === "EMAIL_VERIFICATION_COMPLETED") {
      if (current.accountState !== "VERIFICATION_REQUIRED") throw new Error("FULFILLMENT_FACT_OUT_OF_ORDER");
      return { state: advanceFulfillment(current, { accountState: "VERIFIED", latestPageState: fact.pageState }), next: "CLEAN_LOGIN" };
    }
    if (fact.kind === "IDENTITY_DISCOVERY_OBSERVED") {
      // Root2365: one discovery login of exactly the bound credential under its own LOGIN_SUBMIT; always STOPPED
      // unproven. It never sets ACCOUNT_PROVEN, a credential/auth-state binding or a next stage.
      if (!accountProof || fact.credentialRef !== accountProof.credentialRef || !fact.mutationIntentRef) throw new Error("ACCOUNT_IDENTITY_DISCOVERY_SCOPE_REQUIRED");
      if (!current.credentialRef && current.accountRoute !== "EXISTING_ACCOUNT") throw new Error("FULFILLMENT_CREDENTIAL_REQUIRED");
      if (fact.freshContextGeneration <= (current.latestPageState?.session.contextGeneration ?? 0)) throw new Error("CLEAN_LOGIN_FRESH_PROOF_REQUIRED");
      // Root2692: an e-mail-code page after the discovery login is stated by its finite report: no capability, no usable
      // code, or an admitted confirmation never clicked. A SUBMITTED confirmation keeps the observed outcome (a cleared
      // code form is never identity proof); discovery still only observes.
      const confirmation = fact.loginEmailConfirmation?.state;
      const diagnosticRef = confirmation === "REQUIRED_NO_CAPABILITY" ? "account-identity-discovery:email-code-required"
        : confirmation === "UNAVAILABLE" ? "account-identity-discovery:email-code-unavailable"
          : confirmation === "NOT_DISPATCHED" ? "account-identity-discovery:email-code-not-dispatched"
            : `account-identity-discovery:${fact.outcome.toLowerCase().replace(/_/gu, "-")}`;
      return { state: advanceFulfillment(current, { latestPageState: fact.pageState, result: accountProofStop("INDETERMINATE", diagnosticRef) }), next: null };
    }
    if (fact.kind === "CLEAN_LOGIN_COMPLETED") {
      if (!current.credentialRef && current.accountRoute !== "EXISTING_ACCOUNT") throw new Error("FULFILLMENT_CREDENTIAL_REQUIRED");
      if (fact.pageState.session.auth !== "CLEAN_LOGIN_VERIFIED" || fact.freshContextGeneration <= (current.latestPageState?.session.contextGeneration ?? 0)) throw new Error("CLEAN_LOGIN_FRESH_PROOF_REQUIRED");
      if (accountProof) {
        // The proof is a fresh login of exactly the bound credential under this run's own admitted LOGIN_SUBMIT; a reused
        // session (no LOGIN_SUBMIT) proves nothing new.
        if (fact.credentialRef !== accountProof.credentialRef || !fact.mutationIntentRef) throw new Error("ACCOUNT_PROOF_FRESH_LOGIN_REQUIRED");
        return {
          state: advanceFulfillment(current, {
            milestone: "ACCOUNT_PROVEN",
            accountState: "ACCOUNT_PROVEN",
            credentialRef: fact.credentialRef,
            authStateRef: fact.authStateRef,
            latestPageState: fact.pageState,
            result: { kind: "ACCOUNT_PROVEN", credentialRef: fact.credentialRef, accountProofRef: fact.accountProofRef, executionStateHash: fact.pageState.hashes.executionStateHash },
          }),
          next: null,
        };
      }
      return {
        state: advanceFulfillment(current, {
          milestone: "ACCOUNT_PROVEN",
          accountState: "ACCOUNT_PROVEN",
          placementState: "DISCOVERED",
          credentialRef: fact.credentialRef,
          authStateRef: fact.authStateRef,
          latestPageState: fact.pageState,
        }),
        next: "PLACE",
      };
    }
    if (fact.kind === "MUTATION_DISPATCH_NOT_STARTED") {
      if (fact.operation === "REGISTRATION_SUBMIT" && (current.milestone !== "OBSERVED" || current.accountRoute !== "FRESH_REGISTRATION")
        || fact.operation === "PLACEMENT_WRITE" && !placementAccountAccessSatisfied(current)) throw new Error("FULFILLMENT_FACT_OUT_OF_ORDER");
      return {
        state: advanceFulfillment(current, {
          latestPageState: fact.pageState,
          result: { kind: "STOPPED", disposition: fact.disposition, next: fact.next, diagnosticRef: fact.diagnosticRef },
        }),
        next: null,
      };
    }
    if (fact.kind === "MUTATION_DISPATCH_UNCERTAIN") {
      if (current.pendingReconciliation) throw new Error("RECONCILIATION_ALREADY_PENDING");
      if (fact.operation === "REGISTRATION_SUBMIT") {
        if (current.milestone !== "OBSERVED" || current.accountRoute !== "FRESH_REGISTRATION" || !fact.credentialRef) throw new Error("FULFILLMENT_FACT_OUT_OF_ORDER");
        return {
          state: advanceFulfillment(current, {
            accountState: "FRESH_LEASED", latestPageState: fact.pageState, credentialRef: fact.credentialRef,
            authStateRef: fact.authStateRef ?? null, mailboxLeaseRef: fact.mailboxLeaseRef, pendingReconciliation: fact.operation,
          }),
          next: "RECONCILE",
        };
      }
      if (fact.operation === "EMAIL_VERIFICATION_SUBMIT") {
        if (current.accountState !== "VERIFICATION_REQUIRED") throw new Error("FULFILLMENT_FACT_OUT_OF_ORDER");
        return { state: advanceFulfillment(current, { latestPageState: fact.pageState, pendingReconciliation: fact.operation }), next: "RECONCILE" };
      }
      if (fact.operation === "LOGIN_SUBMIT") {
        if (current.milestone !== "OBSERVED" || !current.accountRoute) throw new Error("FULFILLMENT_FACT_OUT_OF_ORDER");
        return { state: advanceFulfillment(current, { latestPageState: fact.pageState, credentialRef: fact.credentialRef ?? current.credentialRef, authStateRef: fact.authStateRef ?? current.authStateRef, pendingReconciliation: fact.operation }), next: "RECONCILE" };
      }
      if (!placementAccountAccessSatisfied(current)) throw new Error("ACCOUNT_ACCESS_REQUIRED");
      return {
        state: advanceFulfillment(current, {
          milestone: "PLACEMENT_DISPATCHED", placementState: "INTENT_PREPARED", latestPageState: fact.pageState,
          candidatePublicUrl: fact.publicUrl, pendingReconciliation: fact.operation,
        }),
        next: "RECONCILE",
      };
    }
    if (fact.kind === "PLACEMENT_COMPLETED") {
      if (!placementAccountAccessSatisfied(current)) throw new Error("ACCOUNT_ACCESS_REQUIRED");
      const uncertain = fact.dispatch === "UNCERTAIN" || fact.persistence === "UNCERTAIN";
      return {
        state: advanceFulfillment(current, {
          milestone: "PLACEMENT_DISPATCHED",
          placementState: fact.dispatch === "CONFIRMED" ? fact.persistence === "PROVEN" ? "PERSISTED" : "DISPATCHED" : "INTENT_PREPARED",
          latestPageState: fact.pageState,
          candidatePublicUrl: fact.publicUrl,
          pendingReconciliation: uncertain ? "PLACEMENT_WRITE" : null,
        }),
        next: uncertain ? "RECONCILE" : "VERIFY_PUBLIC",
      };
    }
    if (fact.kind === "RECONCILIATION_COMPLETED") {
      if (current.pendingReconciliation !== fact.operation) throw new Error("RECONCILIATION_SCOPE_MISMATCH");
      // A known result URL may remain hidden while the site moderates the
      // submitted post. Continue read-only reconciliation of that exact write.
      if (fact.operation === "PLACEMENT_WRITE" && fact.outcome !== "EFFECT_EXISTS" && current.candidatePublicUrl) {
        const attempts = current.recoveryAttempts?.RECONCILE ?? 0;
        if (attempts < recoveryLimit("RECONCILE")) return {
          state: advanceFulfillment(current, {
            latestPageState: fact.pageState,
            automaticRecovery: { stage: "RECONCILE", attempts: attempts + 1, diagnosticRef: "placement-awaiting-persistence", decision: "WAIT" },
            recoveryAttempts: { ...current.recoveryAttempts, RECONCILE: attempts + 1 },
          }), next: "RECONCILE",
        };
      }
      // A login-only proof whose login is not proven stops non-confirming; it never turns into mail verification.
      if (accountProof && fact.operation === "LOGIN_SUBMIT") {
        return { state: advanceFulfillment(current, { pendingReconciliation: null, latestPageState: fact.pageState, result: accountProofStop("INDETERMINATE", "account-proof-login-not-proven") }), next: null };
      }
      const activationMayBePending = current.accountRoute === "EXISTING_ACCOUNT" && current.accountState === "EXISTING_SELECTED"
        || current.accountRoute === "FRESH_REGISTRATION" && current.accountState === "REGISTERED" && !current.verificationMailMissing;
      if (fact.operation === "LOGIN_SUBMIT" && fact.outcome === "EFFECT_ABSENT"
        && current.accountRoute === "FRESH_REGISTRATION" && current.accountState === "REGISTERED" && current.verificationMailMissing) {
        return {
          state: advanceFulfillment(current, {
            pendingReconciliation: null,
            latestPageState: fact.pageState,
            result: { kind: "STOPPED", disposition: "UNSUPPORTED", next: "NEW_INTENT", diagnosticRef: "fresh-login-effect-absent-after-missing-verification-mail" },
          }),
          next: null,
        };
      }
      if (fact.operation === "LOGIN_SUBMIT" && fact.outcome === "EFFECT_ABSENT"
        && activationMayBePending && current.credentialRef && current.authStateRef && current.mailboxLeaseRef) {
        return {
          state: advanceFulfillment(current, {
            pendingReconciliation: null,
            accountState: "VERIFICATION_REQUIRED",
            latestPageState: fact.pageState,
          }),
          next: "VERIFY_EMAIL",
        };
      }
      if (fact.outcome !== "EFFECT_EXISTS") {
        return {
          state: advanceFulfillment(current, {
            pendingReconciliation: null,
            result: { kind: "STOPPED", disposition: "INDETERMINATE", next: "NEW_INTENT", diagnosticRef: `reconciliation:${fact.operation.toLowerCase()}:${fact.outcome.toLowerCase()}` },
          }),
          next: null,
        };
      }
      if (fact.operation === "PLACEMENT_WRITE") {
        if (fact.pageState.progress.placementPersistence !== "PROVEN" || !fact.publicUrl) throw new Error("RECONCILIATION_PROOF_INVALID");
        return {
          state: advanceFulfillment(current, { pendingReconciliation: null, placementState: "PERSISTED", latestPageState: fact.pageState, candidatePublicUrl: fact.publicUrl }),
          next: "VERIFY_PUBLIC",
        };
      }
      if (fact.operation === "LOGIN_SUBMIT") {
        if (fact.pageState.session.auth !== "CLEAN_LOGIN_VERIFIED") throw new Error("RECONCILIATION_PROOF_INVALID");
        return {
          state: advanceFulfillment(current, { pendingReconciliation: null, milestone: "ACCOUNT_PROVEN", accountState: "ACCOUNT_PROVEN", latestPageState: fact.pageState }),
          next: "PLACE",
        };
      }
      if (fact.operation === "EMAIL_VERIFICATION_SUBMIT") {
        return { state: advanceFulfillment(current, { pendingReconciliation: null, accountState: "VERIFIED", latestPageState: fact.pageState }), next: "CLEAN_LOGIN" };
      }
      return {
        state: advanceFulfillment(current, { pendingReconciliation: null, accountState: fact.pageState.session.emailVerification === "PENDING" ? "VERIFICATION_REQUIRED" : "REGISTERED", latestPageState: fact.pageState }),
        next: fact.pageState.session.emailVerification === "PENDING" ? "VERIFY_EMAIL" : "CLEAN_LOGIN",
      };
    }
    if (fact.kind === "PUBLIC_VERIFICATION_TRANSIENT") {
      if (current.placementState !== "PERSISTED" || current.pendingReconciliation) throw new Error("PUBLIC_VERIFICATION_SCOPE_MISMATCH");
      const attempts = current.recoveryAttempts?.VERIFY_PUBLIC ?? 0;
      if (attempts >= recoveryLimit("VERIFY_PUBLIC")) return {
        state: advanceFulfillment(current, { result: { kind: "STOPPED", disposition: "TRANSIENT", next: "OPERATOR", diagnosticRef: "public-verification-wait-exhausted" } }), next: null,
      };
      return {
        state: advanceFulfillment(current, {
          recoveryAttempts: { ...current.recoveryAttempts, VERIFY_PUBLIC: attempts + 1 },
          automaticRecovery: { stage: "VERIFY_PUBLIC", attempts: attempts + 1, diagnosticRef: fact.diagnosticRef, decision: "WAIT" },
        }),
        next: "VERIFY_PUBLIC",
      };
    }
    if (fact.kind === "PUBLIC_VERIFICATION_COMPLETED") {
      if (current.placementState !== "PERSISTED" || !current.candidatePublicUrl || current.candidatePublicUrl !== fact.publicUrl
        || current.pendingReconciliation && current.pendingReconciliation !== "PUBLIC_VERIFICATION") throw new Error("PUBLIC_VERIFICATION_SCOPE_MISMATCH");
      return {
        state: advanceFulfillment(current, {
          milestone: "VERIFIED_PUBLIC",
          placementState: "VERIFIED_PUBLIC",
          pendingReconciliation: null,
          traceCandidateRef: fact.traceCandidateRef,
          result: { kind: "VERIFIED_PUBLIC", publicUrl: fact.publicUrl, evidenceId: fact.evidenceId, adapter: fact.adapter },
        }),
        next: null,
      };
    }
    throw new Error("UNSUPPORTED_FULFILLMENT_FACT");
  }
}

type Reduction = Readonly<{ state: InternalFulfillment; next: WorkKind | null }>;

/** The value-free class of an uncertain EMAIL_VERIFICATION_SUBMIT dispatch, from the worker's or the API's closed-set
 * diagnostics. Covers both served's transition codes and main's account-bound/navigation codes without value leakage. */
export function accountActivationDispatchClass(diagnosticRef: string | undefined): AccountActivationDispatchClass {
  if (diagnosticRef === "email_verification:effect_unproven" || diagnosticRef === "email-verification-effect-unproven") return "unproven";
  if (diagnosticRef === "email_verification:rejected") return "rejected";
  if (diagnosticRef === "email_verification:preexisting_session") return "preexisting-session";
  if (diagnosticRef === "email_verification:account_status_unproven") return "account-status-unproven";
  if (diagnosticRef === "email_verification:echo_unverifiable") return "echo-unverifiable";
  if (diagnosticRef === "email_verification:session_unchanged") return "session-unchanged";
  if (diagnosticRef === "email_verification:navigation_unbound") return "unbound";
  if (diagnosticRef === "email_verification:navigation_refused") return "navigation-refused";
  if (diagnosticRef === "email_verification:navigation_guard_failed") return "navigation-guard-failed";
  if (diagnosticRef === "email_verification:navigation_failed") return "navigation-failed";
  if (diagnosticRef === "email_verification:navigation_interrupted") return "navigation-interrupted";
  if (diagnosticRef === "email_verification:final_status_not_ok") return "non-2xx";
  if (diagnosticRef === "email_verification:result_observation_failed") return "result-observation-failed";
  return "unknown";
}

/** A stop label from a product diagnostic: kept only when it is a bounded code, so no value can ride into it. Every word
 * (split on : _ . -) must be lower- or upper-case letters (at most 14), a number of at most 3 digits, or an HTTP class
 * like 2xx; and the structured-page-state token rule must not fire. Anything else becomes "unclassified" (the fact
 * itself keeps its diagnostic in the settled event). */
export function activationStopLabel(kind: string, diagnosticRef: string | undefined) {
  const tokenLike = (value: string) => /[0-9]{4}/u.test(value)
    || (value.match(/[A-Za-z0-9_-]{16,}/gu) ?? []).some((run) => /[A-Za-z]/u.test(run) && /[0-9]/u.test(run));
  const wordsBounded = (value: string) => value.split(/[:_.-]/u).every((word) => word === ""
    || /^[a-z]{1,14}$/u.test(word) || /^[A-Z]{1,14}$/u.test(word) || /^[0-9]{1,3}$/u.test(word) || /^[0-9]xx$/u.test(word));
  const code = typeof diagnosticRef === "string" && /^[A-Za-z0-9:_.-]{1,120}$/u.test(diagnosticRef) && !tokenLike(diagnosticRef) && wordsBounded(diagnosticRef)
    ? diagnosticRef : "unclassified";
  return `${ACCOUNT_ACTIVATION_PREFIX}:${kind}:${code}`;
}

function stopAccountActivation(current: InternalFulfillment, diagnosticRef: string, changes: Partial<InternalFulfillment> = {}): Reduction {
  return { state: advanceFulfillment(current, { ...changes, result: { kind: "STOPPED", disposition: "POLICY", next: "OPERATOR", diagnosticRef } }), next: null };
}

/** Bounded reduction of an owner-authorized activation (marker ACTIVATION_ONLY). OBSERVE, then one VERIFY_EMAIL on the
 * exact reservation the marker names, then a stop. It never logs in, registers, places, verifies publicly or retries;
 * the credential is never written. Every end is a classified stop for the operator. */
function reduceAccountActivation(current: InternalFulfillment, fact: FulfillmentWorkFact): Reduction {
  const marker = current.accountRecovery as Extract<AccountRecoveryMarker, { mode: "ACTIVATION_ONLY" }>;
  if (fact.kind === "REGISTRATION_COMPLETED" || fact.kind === "PLACEMENT_COMPLETED" || fact.kind === "CLEAN_LOGIN_COMPLETED"
    || fact.kind === "EXISTING_ACCOUNT_REJECTED" || fact.kind === "PUBLIC_VERIFICATION_COMPLETED" || fact.kind === "PUBLIC_VERIFICATION_TRANSIENT"
    || fact.kind === "IDENTITY_DISCOVERY_OBSERVED"
    || (fact.kind === "MUTATION_DISPATCH_UNCERTAIN" || fact.kind === "MUTATION_DISPATCH_NOT_STARTED" || fact.kind === "RECONCILIATION_COMPLETED")
      && fact.operation !== "EMAIL_VERIFICATION_SUBMIT") {
    throw new Error("ACCOUNT_ACTIVATION_EFFECT_FORBIDDEN");
  }
  if ("credentialRef" in fact && fact.credentialRef !== null && fact.credentialRef !== marker.credentialId
    || current.credentialRef !== null && current.credentialRef !== marker.credentialId) {
    throw new Error("ACCOUNT_ACTIVATION_CREDENTIAL_MISMATCH");
  }
  if (fact.kind === "READONLY_RESEARCH_COMPLETED") {
    if (current.milestone !== "ACCEPTED") throw new Error("FULFILLMENT_FACT_OUT_OF_ORDER");
    return stopAccountActivation(current, `${ACCOUNT_ACTIVATION_PREFIX}:stopped:readonly-research-completed`, { latestPageState: fact.pageState });
  }
  if (fact.kind === "OBSERVATION_COMPLETED") {
    if (current.milestone !== "ACCEPTED") throw new Error("FULFILLMENT_FACT_OUT_OF_ORDER");
    if (fact.accountRoute !== "EXISTING_ACCOUNT" || fact.existingCredentialRef !== marker.credentialId) {
      return stopAccountActivation(current, `${ACCOUNT_ACTIVATION_PREFIX}:route-not-existing-credential`, { latestPageState: fact.pageState });
    }
    return {
      state: advanceFulfillment(current, {
        milestone: "OBSERVED",
        accountRoute: "EXISTING_ACCOUNT",
        accountState: "VERIFICATION_REQUIRED",
        credentialRef: marker.credentialId,
        mailboxLeaseRef: marker.reservationLifecycleId,
        latestPageState: fact.pageState,
      }),
      next: "VERIFY_EMAIL",
    };
  }
  if (fact.kind === "EMAIL_VERIFICATION_COMPLETED") {
    if (current.milestone !== "OBSERVED" || current.accountState !== "VERIFICATION_REQUIRED" || current.pendingReconciliation) throw new Error("FULFILLMENT_FACT_OUT_OF_ORDER");
    return stopAccountActivation(current, ACCOUNT_ACTIVATION_VERIFIED, { accountState: "VERIFIED", latestPageState: fact.pageState });
  }
  if (fact.kind === "MUTATION_DISPATCH_UNCERTAIN") {
    if (current.milestone !== "OBSERVED" || current.accountState !== "VERIFICATION_REQUIRED" || current.pendingReconciliation) throw new Error("FULFILLMENT_FACT_OUT_OF_ORDER");
    // The submit may have happened. Reconciliation settles the intent without any navigation (it is always
    // INDETERMINATE for this operation); the class of the dispatch rides to the stop label.
    return {
      state: advanceFulfillment(current, {
        pendingReconciliation: "EMAIL_VERIFICATION_SUBMIT",
        activationDispatch: accountActivationDispatchClass(fact.diagnosticRef),
        latestPageState: fact.pageState,
      }),
      next: "RECONCILE",
    };
  }
  if (fact.kind === "MUTATION_DISPATCH_NOT_STARTED") {
    return stopAccountActivation(current, activationStopLabel("not-dispatched", fact.diagnosticRef), { latestPageState: fact.pageState });
  }
  if (fact.kind === "RECONCILIATION_COMPLETED") {
    if (current.pendingReconciliation !== "EMAIL_VERIFICATION_SUBMIT") throw new Error("RECONCILIATION_SCOPE_MISMATCH");
    return stopAccountActivation(current, `${ACCOUNT_ACTIVATION_PREFIX}:dispatched:${current.activationDispatch ?? "unknown"}`,
      { pendingReconciliation: null, latestPageState: fact.pageState });
  }
  if (fact.kind === "WORK_STOPPED") {
    // Never an automatic retry: a stopped activation is the operator's.
    return stopAccountActivation(current, activationStopLabel("stopped", fact.diagnosticRef), { latestPageState: fact.pageState ?? current.latestPageState });
  }
  throw new Error("UNSUPPORTED_FULFILLMENT_FACT");
}

/** Bounded reduction of an operator-selected submitted-account recovery. It
 * may observe and log in once. It never reads mail, registers, places or
 * verifies publicly: account proof ends the run before PLACE, and every other
 * end is a classified stop that leaves the credential as it was. */
function reduceAccountRecovery(current: InternalFulfillment, fact: FulfillmentWorkFact, ordinary: (state: InternalFulfillment, fact: FulfillmentWorkFact) => Reduction): Reduction {
  const recovery = current.accountRecovery!;
  if (fact.kind === "REGISTRATION_COMPLETED" || fact.kind === "PLACEMENT_COMPLETED"
    || fact.kind === "PUBLIC_VERIFICATION_COMPLETED" || fact.kind === "PUBLIC_VERIFICATION_TRANSIENT"
    || fact.kind === "EMAIL_VERIFICATION_COMPLETED" || fact.kind === "IDENTITY_DISCOVERY_OBSERVED"
    || (fact.kind === "MUTATION_DISPATCH_UNCERTAIN" || fact.kind === "MUTATION_DISPATCH_NOT_STARTED" || fact.kind === "RECONCILIATION_COMPLETED")
      && fact.operation !== "LOGIN_SUBMIT") {
    throw new Error("ACCOUNT_RECOVERY_EFFECT_FORBIDDEN");
  }
  // Every login fact binds to the one selected credential; a
  // fact naming another credential could otherwise confirm the wrong account.
  if ("credentialRef" in fact && fact.credentialRef !== null && fact.credentialRef !== recovery.credentialId
    || current.credentialRef !== null && current.credentialRef !== recovery.credentialId) {
    throw new Error("ACCOUNT_RECOVERY_CREDENTIAL_MISMATCH");
  }
  if (fact.kind === "READONLY_RESEARCH_COMPLETED") {
    if (current.milestone !== "ACCEPTED") throw new Error("FULFILLMENT_FACT_OUT_OF_ORDER");
    return stopAccountRecovery(current, "POLICY", `${ACCOUNT_RECOVERY_UNKNOWN}:readonly-research-completed`, { latestPageState: fact.pageState });
  }
  if (fact.kind === "OBSERVATION_COMPLETED" && (fact.accountRoute !== "EXISTING_ACCOUNT" || fact.existingCredentialRef !== recovery.credentialId)) {
    if (current.milestone !== "ACCEPTED") throw new Error("FULFILLMENT_FACT_OUT_OF_ORDER");
    return stopAccountRecovery(current, "POLICY", `${ACCOUNT_RECOVERY_UNKNOWN}:route-not-existing-credential`, { latestPageState: fact.pageState });
  }
  // Explicit negative login evidence. Recovery never falls back to a fresh
  // registration and never invalidates the credential.
  if (fact.kind === "EXISTING_ACCOUNT_REJECTED") {
    if (current.milestone !== "OBSERVED" || current.accountRoute !== "EXISTING_ACCOUNT") throw new Error("FULFILLMENT_FACT_OUT_OF_ORDER");
    return stopAccountRecovery(current, "POLICY", ACCOUNT_RECOVERY_REJECTED, { latestPageState: fact.pageState });
  }
  // The login had no effect. A recovery never reads mail, so it stops here
  // whether or not a reservation is current. It is activation-needed only when
  // the parsed reconcile page itself shows pending mail activation.
  if (fact.kind === "RECONCILIATION_COMPLETED" && fact.operation === "LOGIN_SUBMIT" && fact.outcome === "EFFECT_ABSENT"
    && current.pendingReconciliation === "LOGIN_SUBMIT" && current.accountRoute === "EXISTING_ACCOUNT"
    && current.accountState === "EXISTING_SELECTED") {
    return stopAccountRecovery(current, "POLICY", showsPendingActivation(fact.pageState) ? ACCOUNT_RECOVERY_ACTIVATION_NEEDED : `${ACCOUNT_RECOVERY_UNKNOWN}:login-effect-absent`,
      { pendingReconciliation: null, latestPageState: fact.pageState });
  }
  const reduced = ordinary(current, fact);
  if (reduced.state.credentialRef !== null && reduced.state.credentialRef !== recovery.credentialId) throw new Error("ACCOUNT_RECOVERY_CREDENTIAL_MISMATCH");
  if (reduced.next === "PLACE") {
    if (reduced.state.milestone !== "ACCOUNT_PROVEN" || reduced.state.accountState !== "ACCOUNT_PROVEN") throw new Error("ACCOUNT_RECOVERY_PROOF_REQUIRED");
    return { state: deepFreeze({ ...reduced.state, result: { kind: "STOPPED" as const, disposition: "POLICY" as const, next: "NONE" as const, diagnosticRef: ACCOUNT_RECOVERY_CONFIRMED } }), next: null };
  }
  if (reduced.next === "REGISTER" || reduced.next === "VERIFY_EMAIL" || reduced.next === "VERIFY_PUBLIC") {
    return { state: deepFreeze({ ...reduced.state, result: { kind: "STOPPED" as const, disposition: "POLICY" as const, next: "OPERATOR" as const, diagnosticRef: `${ACCOUNT_RECOVERY_UNKNOWN}:work-forbidden` } }), next: null };
  }
  // Only the classifications above carry an outcome label; any stop the
  // ordinary reducer or the worker supplies is unknown, whatever it says.
  const result = reduced.state.result;
  if (result?.kind === "STOPPED") {
    return { state: deepFreeze({ ...reduced.state, result: { ...result, diagnosticRef: `${ACCOUNT_RECOVERY_UNKNOWN}:${result.diagnosticRef}` } }), next: null };
  }
  return reduced;
}

function showsPendingActivation(pageState: StructuredPageState) {
  return ["PENDING", "CODE_AVAILABLE", "LINK_AVAILABLE"].includes(pageState.session.emailVerification)
    || pageState.progress.businessCheckpoint === "EMAIL_VERIFICATION_REQUIRED";
}

function stopAccountRecovery(current: InternalFulfillment, disposition: "POLICY", diagnosticRef: string, changes: Partial<InternalFulfillment>): Reduction {
  return { state: advanceFulfillment(current, { ...changes, result: { kind: "STOPPED", disposition, next: "OPERATOR", diagnosticRef } }), next: null };
}

/** A submitted fresh registration that is waiting for its verification mail, with the resources a later wait needs. */
function awaitingSubmittedFreshVerificationMail(current: InternalFulfillment, fact: Extract<FulfillmentWorkFact, { kind: "WORK_STOPPED" }>) {
  return current.milestone === "OBSERVED"
    && current.accountRoute === "FRESH_REGISTRATION"
    && current.accountState === "VERIFICATION_REQUIRED"
    && Boolean(current.credentialRef)
    && Boolean(current.authStateRef)
    && Boolean(current.mailboxLeaseRef)
    && !current.verificationMailMissing
    && fact.disposition === "TRANSIENT"
    && fact.next === "RETRY_LATER";
}

function shouldProbeSubmittedFreshAccountAfterMissingVerificationMail(current: InternalFulfillment, fact: Extract<FulfillmentWorkFact, { kind: "WORK_STOPPED" }>) {
  return awaitingSubmittedFreshVerificationMail(current, fact)
    && /^email-verification-mail-timeout:(?:verification_mailbox_timeout:)?no_related_verification_message$/u.test(fact.diagnosticRef);
}

/** SEC-W4-R1-02 (lead decisions section 12), CANDIDATE route: this site's own verification mail arrived but holds no
 * supported link or code (for example a link-free "we are sending you a separate confirmation" pre-mail). While the
 * VERIFY_EMAIL budget lasts it waits again, as missing mail does, so a confirmation mail that follows is still found.
 * Once the budget is spent it is a truthful stop: it never starts the missing-mail probe, because the site's mail did
 * arrive.
 * REG-W5-R0-01 (LEAD DECISIONS 14.4): a KNOWN run keeps the stop on its first work exactly as before 4c714ac. The
 * legacy rule applies only for exactly "KNOWN", which the durable settle states for a VERIFY_EMAIL stop of a KNOWN run;
 * anything else (the CANDIDATE route, or a direct call without a route) keeps the candidate rule, as the worker keeps
 * its strict observer for anything but exactly "KNOWN" (R9). */
function shouldWaitAgainAfterRelatedUnusableVerificationMail(current: InternalFulfillment, fact: Extract<FulfillmentWorkFact, { kind: "WORK_STOPPED" }>, route: EmailVerificationRoute | undefined) {
  return route !== "KNOWN"
    && awaitingSubmittedFreshVerificationMail(current, fact)
    && /^email-verification-mail-timeout:(?:verification_mailbox_timeout:)?related_message_has_no_supported_link_or_code$/u.test(fact.diagnosticRef);
}

/** C2 (final review), W3 F2: an IMAP SEARCH the server refused (NO/BAD) is a mailbox command failure, no longer read
 * as an empty mailbox. Before W3 that refusal answered "no related verification message" and waited again within the
 * VERIFY_EMAIL budget; it waits again here under the same route rule as the related unusable mail above. It never
 * starts the missing-mail probe (the mailbox was not read), and once the budget is spent it is a truthful stop. Only the
 * exact diagnostic the product emits for that refusal (the poll loop's "verification mailbox timeout:
 * imap_command_failed:UID_SEARCH", normalised by the broker and the worker) is covered: any other mailbox failure
 * (network, TLS, authentication, poll failure, a command timeout, another refused command) keeps its first stop. */
function shouldWaitAgainAfterRefusedVerificationMailboxSearch(current: InternalFulfillment, fact: Extract<FulfillmentWorkFact, { kind: "WORK_STOPPED" }>, route: EmailVerificationRoute | undefined) {
  return route !== "KNOWN"
    && awaitingSubmittedFreshVerificationMail(current, fact)
    && fact.diagnosticRef === "email-verification-mail-timeout:verification_mailbox_timeout:imap_command_failed:uid_search";
}

function automaticRecoveryStage(current: InternalFulfillment, fact: Extract<FulfillmentWorkFact, { kind: "WORK_STOPPED" }>, emailVerificationRoute: EmailVerificationRoute | undefined): "VERIFY_EMAIL" | "OBSERVE_CURRENT_STATE" | "REGISTER" | null {
  if (current.pendingReconciliation || fact.disposition !== "TRANSIENT" || fact.next !== "RETRY_LATER") return null;
  if (shouldProbeSubmittedFreshAccountAfterMissingVerificationMail(current, fact)) return "VERIFY_EMAIL";
  if (shouldWaitAgainAfterRelatedUnusableVerificationMail(current, fact, emailVerificationRoute)) return "VERIFY_EMAIL";
  if (shouldWaitAgainAfterRefusedVerificationMailboxSearch(current, fact, emailVerificationRoute)) return "VERIFY_EMAIL";
  // Resource selection failed before an account or external submission exists.
  // A timeout after any dispatch is handled exclusively by reconciliation.
  if (current.milestone === "ACCEPTED" && !current.credentialRef && !current.authStateRef
    && fact.diagnosticRef === "registration-resource-no-claimable-mailbox") return "OBSERVE_CURRENT_STATE";
  if (current.milestone === "OBSERVED" && current.accountRoute === "FRESH_REGISTRATION" && current.accountState === "NONE"
    && !current.credentialRef && !current.authStateRef && fact.diagnosticRef === "registration-resource-no-claimable-mailbox") return "REGISTER";
  return null;
}

function accountProofStop(disposition: "UNSUPPORTED" | "INDETERMINATE", diagnosticRef: string) {
  return { kind: "STOPPED" as const, disposition, next: "NEW_INTENT" as const, diagnosticRef };
}

function placementAccountAccessSatisfied(state: Pick<InternalFulfillment, "milestone" | "accountRoute" | "accountState">) {
  return state.milestone === "ACCOUNT_PROVEN" && state.accountState === "ACCOUNT_PROVEN"
    || state.milestone === "ACCOUNT_NOT_REQUIRED" && state.accountRoute === "ACCOUNTLESS" && state.accountState === "ACCOUNT_NOT_REQUIRED";
}

function advanceFulfillment(current: InternalFulfillment, changes: Partial<InternalFulfillment>): InternalFulfillment {
  const version = current.version + 1;
  return deepFreeze({ ...current, ...changes, version, receiptId: `receipt:${digest({ ref: current.ref, version })}` });
}
