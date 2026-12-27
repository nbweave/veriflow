import { boundedRef, deepFreeze, digest } from "./platform-placement-fulfillment-envelope";
import type { CanonicalTraceCandidate, CanonicalTraceStep, VerifiedPublicEvidence } from "./platform-placement-fulfillment-contract";
import type { VNextSemanticAdapterContract } from "./platform-vnext-semantic-adapter";

export class CanonicalTraceCompiler {
  compile(input: Readonly<{ fulfillmentRef: string; domain: string; accountRoute?: "ACCOUNTLESS" | "ACCOUNT_REQUIRED"; executor?: VNextSemanticAdapterContract["executor"]; publicEvidence: VerifiedPublicEvidence; steps: CanonicalTraceStep[] }>): CanonicalTraceCandidate {
    boundedRef(input.fulfillmentRef, "fulfillmentRef");
    const domain = input.domain.trim().toLowerCase();
    if (!domain || input.publicEvidence.status !== "VERIFIED_PUBLIC") throw new Error("TRACE_PUBLIC_EVIDENCE_REQUIRED");
    if (!input.steps.length || input.steps.some((step) => !["ALREADY_SATISFIED", "APPLIED_PROGRESS", "DISPATCH_CONFIRMED", "TERMINAL_EVIDENCE"].includes(step.outcome))) throw new Error("TRACE_SUCCESS_STEPS_ONLY");
    for (const step of input.steps) validateTraceStep(step);
    const loginIndex = input.steps.findIndex((step) => step.derivedIntent === "LOGIN_SUBMIT" && step.outcome === "DISPATCH_CONFIRMED");
    const websiteIndexes = input.steps.map((step, index) => step.valueRef === "WEBSITE" && step.outcome === "APPLIED_PROGRESS" ? index : -1).filter((index) => index >= 0);
    const placementIndexes = input.steps.map((step, index) => step.derivedIntent === "PLACEMENT_WRITE" && step.outcome === "DISPATCH_CONFIRMED" ? index : -1).filter((index) => index >= 0);
    const accountRoute = input.accountRoute ?? "ACCOUNT_REQUIRED";
    const executor = input.executor ?? { kind: "SEMANTIC_BROWSER" as const };
    const executorProjection = executor.kind === "TYPED_API" ? { kind: "TYPED_API" as const, contractHash: executor.contract.contractHash } : executor;
    if (websiteIndexes.length !== 1 || placementIndexes.length !== 1 || !(websiteIndexes[0]! < placementIndexes[0]!)
      || executor.kind === "SEMANTIC_BROWSER" && accountRoute === "ACCOUNT_REQUIRED" && (loginIndex < 0 || !(loginIndex < websiteIndexes[0]!))
      || executor.kind === "SEMANTIC_BROWSER" && accountRoute === "ACCOUNTLESS" && loginIndex >= 0
      || executor.kind === "TYPED_API" && (accountRoute !== "ACCOUNT_REQUIRED" || loginIndex >= 0)) throw new Error("TRACE_STATIC_REPLAY_FAILED");
    const registrationIndex = input.steps.findIndex((step) => step.derivedIntent === "REGISTRATION_SUBMIT");
    const verificationIndex = input.steps.findIndex((step) => step.derivedIntent === "EMAIL_VERIFICATION_SUBMIT");
    const typedAccountProofIndex = input.steps.findIndex((step) => step.semanticFamily === "TYPED_API:ACCOUNT_PROOF"
      && step.derivedIntent === "NON_MUTATING_CONTROL" && step.outcome === "TERMINAL_EVIDENCE");
    if (executor.kind === "SEMANTIC_BROWSER" && accountRoute === "ACCOUNTLESS" && (registrationIndex >= 0 || verificationIndex >= 0)
      || executor.kind === "SEMANTIC_BROWSER" && accountRoute === "ACCOUNT_REQUIRED" && (registrationIndex >= 0 && !(registrationIndex < loginIndex) || verificationIndex >= 0 && !(registrationIndex >= 0 && registrationIndex < verificationIndex && verificationIndex < loginIndex))
      || executor.kind === "TYPED_API" && (verificationIndex >= 0
        || registrationIndex >= 0 && typedAccountProofIndex >= 0
        || registrationIndex < 0 && typedAccountProofIndex < 0
        || Math.max(registrationIndex, typedAccountProofIndex) >= websiteIndexes[0]!)) throw new Error("TRACE_ACCOUNT_LINEAGE_INVALID");
    const contractSteps = input.steps.map((step) => ({ semanticFamily: step.semanticFamily, derivedIntent: step.derivedIntent, valueRef: step.valueRef }));
    const familyFingerprint = `sha256:${digest({ accountRoute, executor: executorProjection, steps: contractSteps })}`;
    const candidateRef = `adapter-candidate:${digest({ fulfillmentRef: input.fulfillmentRef, domain, publicEvidenceId: input.publicEvidence.evidenceId, executor: executorProjection, contractSteps })}`;
    return deepFreeze({
      schemaVersion: "canonical-trace-ir/v1",
      candidateRef,
      adapterVersionId: `adapter-version:${digest({ candidateRef })}`,
      domain,
      status: "CANDIDATE_NOT_ROUTABLE",
      routability: "UNKNOWN",
      staticReplay: "PASS",
      familyFingerprint,
      publicEvidenceId: input.publicEvidence.evidenceId,
      contract: { schemaVersion: "site-contract/vnext-candidate-v1", exactDomain: domain, accountRoute, executor: executorProjection, steps: contractSteps },
    });
  }
}

function validateTraceStep(step: CanonicalTraceStep) {
  if (!Number.isSafeInteger(step.sequence) || step.sequence < 0) throw new Error("TRACE_STEP_INVALID");
  boundedRef(step.actionId, "trace.actionId");
  boundedRef(step.semanticFamily, "trace.semanticFamily");
  if (!/^sha256:[a-f0-9]{64}$/u.test(step.sourceSemanticStateHash) || !/^sha256:[a-f0-9]{64}$/u.test(step.resultSemanticStateHash)) throw new Error("TRACE_HASH_INVALID");
  if (["REGISTRATION_SUBMIT", "EMAIL_VERIFICATION_SUBMIT", "LOGIN_SUBMIT", "PLACEMENT_WRITE"].includes(step.derivedIntent) && (step.outcome !== "DISPATCH_CONFIRMED" || !step.mutationIntentRef)) throw new Error("TRACE_MUTATION_RECEIPT_REQUIRED");
  if (step.mutationIntentRef) boundedRef(step.mutationIntentRef, "trace.mutationIntentRef");
}
