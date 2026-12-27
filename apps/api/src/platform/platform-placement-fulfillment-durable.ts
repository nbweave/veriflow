import { ACTIVATION_CONSUMED, activationAuthorityTx, activationFence, assertActivationReleaseFence, claimActivationMailWaitTx, claimActivationSubmitTx } from "./account-activation-authorization";
import { assertReauthorizationReleaseFence } from "./account-recovery-reauthorization";
import { boundAccountProofAuthority, accountProofObservation, expectedAccountProofRef, expectedIdentityDiscoveryRef, identityDiscoveryOperatorBoundTx, isIdentityDiscoveryAuthority } from "./platform-account-proof-authority";
import { recoveryDelayMs } from "./platform-fulfillment-recovery-policy";
import type { FulfillmentStopFence } from "./platform-placement-fulfillment-reducer";
import { ACCOUNT_PROOF_WORK_KINDS, accountProofScope, assertAccountProofSubject } from "./platform-account-proof";
import { assertLoginProofPurpose, isLoginProofRoute, parseVNextLoginProofAdapter } from "./platform-vnext-login-proof-adapter";
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { ConflictException, Inject, Injectable, NotFoundException, Optional } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { isSecureImgVerificationArtifact, parseCaptchaVerificationAuthorizationInput, parseCaptchaVerificationAuthorizationResponse, parseCaptchaVerificationSettlementInput, parseCaptchaVerificationSettlementResponse, type CaptchaVerificationAuthorizationResponse, type CaptchaVerificationSettlementResponse } from "@veriflow/shared";
import { Prisma } from "@prisma/client";
import { LOGIN_EMAIL_CONFIRMATION_CODE, LOGIN_EMAIL_CONFIRMATION_PURPOSE, loginEmailConfirmationCapabilityApplies, parseLoginEmailConfirmationCapability, type LoginEmailConfirmationCapability, type LoginEmailConfirmationUnavailableReason } from "@veriflow/shared";
import { buildGoalCapabilityCatalog, computeStructuredPageStateHashes, mailboxVerificationArtifactId, FULFILLMENT_CAPTCHA_CLAIM_MS, FULFILLMENT_REGISTRATION_RESOURCE_CLAIM_MS, FULFILLMENT_WORK_CLAIM_MS, FULFILLMENT_WORK_MAX_CLAIMS, inspectCurrentRegistrationCapability, inspectCurrentRegistrationPrefillCapability, parseCanonicalStructuredPageState, parseFulfillmentWorkerReceipt, selectCaptchaProviderRoute, type CaptchaChallengeArtifact, type CaptchaProvider, type FulfillmentAdvancedCaptchaAuthority, type FulfillmentWorkerReceipt, type StructuredPageState, type TypedExecutionPlan } from "@veriflow/shared";
import { QueueService } from "../common/queue.service";
import { PrismaService } from "../prisma/prisma.service";
import { PLACEMENT_PROXY_AVAILABILITY_WHERE } from "../common/proxy-pool-eligibility";
import {
  FulfillmentReducer,
  CanonicalTraceCompiler,
  PublicPlacementVerifier,
  classifyVerifiedPublicLink,
  sameCanonicalTargetUrl,
  assertSecretSafeEnvelope,
  type CanonicalTraceStep,
  type FulfillmentRef,
  type FulfillmentView,
  type FulfillmentWorkFact,
  type InternalFulfillment,
  type MaterializedPlacementIntent,
  type OrdinaryWork,
  type PlacementFulfillment,
  type PlacementIntentRef,
  type PlannedExecution,
  type PublicVerificationInput,
  type WorkKind,
  type WorkRef,
  ACCOUNT_RECOVERY_AUTHORITY_EXCLUSIVE,
  parseAccountRecoveryMarker,
  semanticPlanningActionKey,
} from "./platform-placement-fulfillment";
import { isUnresolvedSubmittedBrowserCredential, projectAccountRef } from "../projects/project-account-capability";
import { PrismaBudgetLedger } from "./platform-budget-ledger";
import { forgetLoginEmailConfirmationBinding, forgetLoginEmailConfirmationBindingsForWork, loginEmailConfirmationBinding, loginEmailConfirmationValueMatches } from "./login-email-confirmation-binding-store";
import {
  LOGIN_EMAIL_CONFIRMATION_SUBMIT,
  loginEmailConfirmationSubmitShape,
  type BindLoginEmailConfirmationTx,
  type ExecutionOperation,
  type MutationAdmissionInput,
  mutationReconciliationReceiptRef,
  mutationSettlementReceiptRef,
  PrismaMutationAdmission,
  settleMutationDispatchTx,
  settleMutationReconciliationTx,
} from "./platform-mutation-admission";
import { registrationFieldProvisioningIdentifier } from "./platform-registration-field-value-provisioning.service";
import { SiteContractSchema } from "./platform-domain";
import { isRecoverableSubmittedBrowserCredential, isRegistrationProvisionedBrowserCredential, isTypedApiCredentialLineage } from "./platform-credential-access";
import { compileVNextSemanticAdapter, parseVNextSemanticAdapter, vNextAdapterApprovalState, type VNextSemanticAdapterContract } from "./platform-vnext-semantic-adapter";
import { PlatformFlagsService } from "./platform-flags";
import { parseProjectRouteCostForecast } from "./platform-provider-cost";
import { assertVnextExecutionOwnerAvailable } from "./platform-execution-owner";
import { projectSiteRouteKnowledge } from "./platform-site-route-knowledge";
import { retryTransactionConflict } from "./platform-transaction-retry";
import { admittedEmailVerificationShapes, emailVerificationSubmitShape, isActivationVerificationResourceContext, type ActivationVerificationResourceContext, type BindEmailVerificationTx, type EmailVerificationBindInput, type EmailVerificationRoute, type VerificationResourceContext } from "./platform-email-verification-contract";

import {
  STAGE,
  ACCEPTED,
  STATE,
  WORK_REQUESTED,
  WORK_CLAIMED,
  WORK_CLAIM_RENEWED,
  WORK_SETTLED,
  RECONCILIATION_REAUTHORIZED,
  ADAPTER_RESEARCH_PLAN,
  PLANNING_PREPARED,
  PLANNING_OUTCOME,
  SEMANTIC_TRANSITION,
  ADAPTER_RESEARCH_CANDIDATE,
  CAPTCHA_AUTHORIZED,
  CAPTCHA_REVEAL_AUTHORIZED,
  CAPTCHA_REVEAL_SETTLED,
  CAPTCHA_PROVIDER_CHECKPOINT,
  CAPTCHA_SETTLED,
  CAPTCHA_HYDRATION_BOUND,
  CAPTCHA_HYDRATION_DISPATCHED,
  CAPTCHA_HYDRATION_SETTLED,
  CAPTCHA_VERIFICATION_DISPATCHED,
  CAPTCHA_VERIFICATION_SETTLED,
  VERIFICATION_ARTIFACT_ISSUED,
  VERIFICATION_ARTIFACT_CONSUMED,
  VERIFICATION_ARTIFACT_CLAIMED,
  LOGIN_EMAIL_CONFIRMATION_ARTIFACT_ISSUED,
  LOGIN_EMAIL_CONFIRMATION_ARTIFACT_CLAIMED,
  LOGIN_EMAIL_CONFIRMATION_ARTIFACT_CONSUMED,
  LOGIN_EMAIL_CONFIRMATION_DISPOSED,
  MUTATION_CRASH_RECOVERY,
  SUBMITTED_LOGIN_MAIL_RECOVERY,
  SUPERVISED_HANDOFF_STARTED,
  SUPERVISED_HANDOFF_COMPLETED,
  SUPERVISED_HANDOFF_CANCELLED,
  SUPERVISED_HANDOFF_REASON,
  SUPERVISED_HANDOFF_LEASE_MS,
  FULFILLMENT_ATTEMPT_LEASE_MS,
  MAX_WORK_AGE_MS,
  MUTATION_RECONCILIATION_GRACE_MS,
  SUBMITTED_LOGIN_MAIL_RECOVERY_TTL_MS,
  PLANNING_PROVIDER_WINDOW_MS,
  CURRENT_STATE_MAX_AGE_MS,
  projectAdvancedCaptchaAuthority,
  assertCurrentAdvancedCaptchaAuthorityTx,
  confirmedSemanticAdapterDrift,
  confirmedCandidateReplayMismatch,
  invalidateFailedCandidateReplayTx,
  selectFulfillmentEntryCandidate,
  assertAccountRecoveryMutationScope,
  assertFulfillmentMutationWorkScope,
  assertVNextAdapterApproval,
  assertKnownReplayCurrentBinding,
  candidateCanaryReplayContract,
  candidateEmailVerificationDeclarationTx,
  fulfillmentWorkClaimCeiling,
  fulfillmentWorkClaimMs,
  durableCanonicalTrace,
  buildAdapterResearchCandidate,
  recordedAdapterPlans,
  registrationLabelCheckPlannedTx,
  validateRecordedPlan,
  materializeIntent,
  initialState,
  initialWork,
  requestedWork,
  canonicalFact,
  parseAccepted,
  parseWork,
  assertCorrectiveWorkReleaseFence,
  parseClaim,
  workClaims,
  workClaimWindow,
  latestWorkClaim,
  claimMatchesFence,
  pendingPublicVerificationDeadlineTx,
  renewFulfillmentAttemptLease,
  parseStatePayload,
  parseSettled,
  activeCrashRecoveryMutation,
  isExactAllocatedRegistrationReconciliation,
  buildCrashRecoveryContext,
  submittedRegistrationAuthRecoverySource,
  workContext,
  toView,
  platformStatus,
  MAX_TOTAL_ATTEMPTS_PER_DOMAIN,
  recordedMaxTotalAttempts,
  effectiveMaxTotalAttempts,
  shouldRetrySubmittedEmailDelivery,
  proxyBinding,
  assertFulfillmentProxyCostLineageTx,
  projectProxyPoolId,
  accountFulfillmentProviderCostTx,
  reserveFulfillmentProviderCostTx,
  captchaRevealAuthorizationPayload,
  captchaRevealSettlementInput,
  captchaRevealSettlementPayload,
  captchaSolverAuthorizationInput,
  captchaAuthorizationPayload,
  captchaAuthorizationHistoryPayload,
  parseCaptchaVerificationCallback,
  captchaVerificationDispatchRef,
  captchaVerificationSettlementRef,
  captchaVerificationDispatchPayload,
  captchaVerificationSettlementPayload,
  assertCaptchaVerificationSettlementScope,
  captchaSettlementPayload,
  exactCurrentCaptchaSettlementEvidence,
  captchaProviderCheckpointInput,
  boundedCaptchaFailureEvidenceVerification,
  captchaProviderCheckpointPayload,
  captchaHydrationInput,
  captchaFreshRegistrationCookieContext,
  captchaHydrationBindingInput,
  captchaHydrationBindingPayload,
  captchaHydrationSettlementInput,
  captchaApplicationDiagnostic,
  parseCaptchaDiagnosticSuffix,
  parseCaptchaDiagnosticProjection,
  captchaHydrationDispatchPayload,
  configuredCaptchaProviders,
  safeProviderRequestId,
  boundedCaptchaCost,
  quotedCaptchaSolveUsd,
  terminalOutcome,
  assertNoAccountRecoveryHandoff,
  handoffReason,
  terminalHandoffState,
  hasUnsettledWork,
  structuredStateUrl,
  supervisedHandoffUrl,
  recoverSubmittedLoginMailVerificationTx,
  validRegistrationMailReservationReceipt,
  canonicalMutationDispatchReceiptRef,
  freshCredentialConfirmationLineage,
  withFailedTransitions,
  fulfillmentIdentity,
  acceptedEventId,
  stateEventId,
  settledEventId,
  mutationCrashRecoveryEventId,
  submittedLoginMailRecoveryEventId,
  claimEventId,
  claimRenewalEventId,
  reconciliationReauthorizedEventId,
  planningDecisionContextHash,
  resolvePlanningAttemptRef,
  latestPreparedAttemptRef,
  planningPlanEventId,
  planningOutcomeEventId,
  structuredPageStateEventId,
  adapterCandidateEventId,
  verificationArtifactEventId,
  verificationArtifactConsumedEventId,
  verificationArtifactClaimEventId,
  loginEmailConfirmationArtifactEventId,
  loginEmailConfirmationClaimEventId,
  loginEmailConfirmationConsumedEventId,
  boundedRef,
  boundedOpaque,
  normalizePublicVerificationCorrectiveRecoveryFence,
  validPublicVerificationCorrectiveLineage,
  record,
  asOptionalRecord,
  attemptBlockerDetailWithMailDiagnostic,
  deterministicExecutionFenceDiagnostic,
  contentHash,
  digest,
  captchaRevealBindingNonce,
  stable,
  submittedEmailVerificationTerminalMailboxFailure,
  submittedEmailVerificationReservationEnded,
  rejectedReceiptFact,
  boundedMoney,
  safeEntryPath,
  parsePlanningStop,
  parsePlanningStopPayload,
  parsePlanningPrepared,
  parsePlanningAttemptEvent,
  replayPlanningAttemptEvent,
  safeDiagnostic,
} from "./placement-fulfillment-durable-internal";
import type {
  AcceptedPayload,
  WorkPayload,
  ClaimPayload,
  PublicVerificationCorrectiveRecoveryFence,
  DurableFulfillmentClaim,
  PlanningStop,
  ActiveCrashRecoveryMutation,
} from "./placement-fulfillment-durable-internal";

export {
  FULFILLMENT_ATTEMPT_LEASE_MS,
  MAX_FULFILLMENT_ATTEMPT_AGE_MS,
  MAX_TOTAL_ATTEMPTS_PER_DOMAIN,
  recordedMaxTotalAttempts,
  effectiveMaxTotalAttempts,
  confirmedSemanticAdapterDrift,
  confirmedCandidateReplayMismatch,
  invalidateFailedCandidateReplayTx,
  selectFulfillmentEntryCandidate,
  assertAccountRecoveryMutationScope,
  assertFulfillmentMutationWorkScope,
  fulfillmentMutationGrantOrigins,
  assertVNextAdapterApproval,
  assertKnownReplayCurrentBinding,
  candidateCanaryReplayContract,
  fulfillmentMutationRequestCeiling,
  fulfillmentWorkClaimCeiling,
  durableCanonicalTrace,
  pendingPublicVerificationDeadlineTx,
  submittedRegistrationAuthRecoverySource,
  assertFulfillmentProxyCostLineageTx,
  recoverSubmittedLoginMailVerificationTx,
  validRegistrationMailReservationReceipt,
  canonicalMutationDispatchReceiptRef,
  freshCredentialConfirmationLineage,
  acceptedEventId,
  verificationArtifactEventId,
  verificationArtifactConsumedEventId,
  verificationArtifactClaimEventId,
} from "./placement-fulfillment-durable-internal";
export type {
  PublicVerificationCorrectiveRecoveryFence,
  DurableFulfillmentClaim,
} from "./placement-fulfillment-durable-internal";


const WRITER_ID = "platform-placement-fulfillment-durable";
export const PLACEMENT_FULFILLMENT_CLOCK = Symbol("PLACEMENT_FULFILLMENT_CLOCK");

@Injectable()
export class PrismaPlacementFulfillmentRepository implements PlacementFulfillment {
  private readonly reducer = new FulfillmentReducer();
  private readonly compiler = new CanonicalTraceCompiler();
  private readonly publicVerifier = new PublicPlacementVerifier();
  private readonly now: () => Date;
  private exhaustedBoundedRecoveryOffset = 0;

  constructor(
    private readonly prisma: PrismaService,
    private readonly queue: QueueService,
    private readonly flags: PlatformFlagsService,
    @Optional() @Inject(PLACEMENT_FULFILLMENT_CLOCK) now?: () => Date,
    @Optional() private readonly config?: ConfigService,
    @Optional() private readonly budgets?: PrismaBudgetLedger,
  ) { this.now = now ?? (() => new Date()); }

  private async captchaLifecycleScope(workRef: string) {
    const request = await this.prisma.platformRunEvent.findUnique({ where: { id: workRef } });
    if (!request) throw new NotFoundException("FULFILLMENT_WORK_NOT_FOUND");
    const work = parseWork(request.payload);
    return Object.freeze({
      runId: request.runId,
      fulfillmentRef: work.fulfillmentRef,
      lockKey: `fulfillment-work:${work.fulfillmentRef}`,
    });
  }

  private async expectedCaptchaFailureArtifact(
    workRef: string,
    input: ReturnType<typeof captchaProviderCheckpointInput>,
  ): Promise<CaptchaChallengeArtifact | null> {
    try {
      const authorizationEvent = await this.prisma.platformRunEvent.findUnique({ where: { id: input.authorizationRef } });
      if (!authorizationEvent || authorizationEvent.eventType !== CAPTCHA_AUTHORIZED) return null;
      const authorization = captchaAuthorizationPayload(authorizationEvent.payload, authorizationEvent.id);
      if (authorization.workRef !== workRef || authorization.workerId !== input.workerId
        || authorization.provider !== input.provider
        || authorization.captchaKind !== "visual_click_coordinates" && authorization.captchaKind !== "image_grid_click"
        || !authorization.artifactRef) return null;
      const artifactEvent = await this.prisma.platformRunEvent.findUnique({ where: { id: authorization.artifactRef } });
      if (!artifactEvent || artifactEvent.runId !== authorizationEvent.runId || artifactEvent.eventType !== CAPTCHA_REVEAL_SETTLED) return null;
      const ready = captchaRevealSettlementPayload(artifactEvent.payload, artifactEvent.id);
      if (ready.outcome !== "ARTIFACT_READY" || !ready.artifact || ready.workRef !== workRef
        || ready.fulfillmentRef !== authorization.fulfillmentRef
        || ready.artifact.artifactKind !== authorization.captchaKind
        || ready.artifact.bindingHash !== authorization.captchaBindingHash) return null;
      return ready.artifact;
    } catch {
      return null;
    }
  }

  async ensure(rawIntentRef: PlacementIntentRef): Promise<FulfillmentRef> {
    const intentRef = boundedRef(rawIntentRef, "intentRef") as PlacementIntentRef;
    const fulfillmentRef = fulfillmentIdentity(intentRef);
    let workRef: WorkRef | null = null;
    await retryTransactionConflict(() => this.prisma.$transaction(async (tx) => {
      workRef = null;
      await tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${`fulfillment:${intentRef}`}))`);
      const accepted = await tx.platformRunEvent.findUnique({ where: { id: acceptedEventId(fulfillmentRef) } });
      if (accepted) {
        const parsed = parseAccepted(accepted.payload);
        if (parsed.intent.ref !== intentRef) throw new ConflictException("PLACEMENT_FULFILLMENT_IDEMPOTENCY_CONFLICT");
        workRef = initialWork(parsed.state, parsed.intent).ref;
        return;
      }

      const rows = await tx.platformRun.findMany({ where: { intentId: intentRef, sourceLane: "VNEXT" }, take: 2 });
      if (rows.length !== 1) throw new NotFoundException(rows.length ? "PLACEMENT_INTENT_AMBIGUOUS" : "PLACEMENT_INTENT_NOT_FOUND");
      const run = rows[0]!;
      const attempt = await tx.placementConveyorAttempt.findUnique({ where: { platformRunId: run.id }, include: {
        conveyor: { include: { targetLink: true } },
        site: true,
      } });
      if (!attempt?.site || !run.siteId || !run.entityId || attempt.conveyor.targetLinkId !== run.entityId) throw new ConflictException("PLACEMENT_INTENT_LINEAGE_INVALID");
      const intent = materializeIntent(run, attempt, this.now());
      const accountRecovery = parseAccountRecoveryMarker(record(attempt.conveyor.policy).accountRecovery);
      if (accountRecovery === "INVALID") throw new ConflictException("ACCOUNT_RECOVERY_POLICY_INVALID");
      const initial = accountRecovery
        ? Object.freeze({ ...initialState(fulfillmentRef, intentRef), accountRecovery })
        : initialState(fulfillmentRef, intentRef);
      const work = initialWork(initial, intent);
      workRef = work.ref;
      const baseSequence = run.version + 1;
      const updated = await tx.platformRun.updateMany({ where: { id: run.id, version: run.version }, data: { version: { increment: 2 }, currentStage: STAGE, writerId: "platform-run-service", sourceLane: "VNEXT", intentId: run.intentId, cohortId: run.cohortId, policyVersion: run.policyVersion } });
      if (!updated.count) throw new ConflictException("PLACEMENT_FULFILLMENT_ENSURE_CONFLICT");
      await tx.platformRunEvent.createMany({ data: [
        eventData(run, baseSequence, acceptedEventId(fulfillmentRef), ACCEPTED, { schemaVersion: "placement-fulfillment-durable/v1", intent, state: initial } satisfies AcceptedPayload),
        eventData(run, baseSequence + 1, work.ref, WORK_REQUESTED, { schemaVersion: "fulfillment-work/v1", work } satisfies WorkPayload),
      ] });
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable }));
    if (!workRef) throw new Error("FULFILLMENT_INITIAL_WORK_MISSING");
    await this.deliver(workRef);
    return fulfillmentRef;
  }

  async inspect(rawRef: FulfillmentRef): Promise<FulfillmentView> {
    const ref = boundedRef(rawRef, "fulfillmentRef") as FulfillmentRef;
    const accepted = await this.prisma.platformRunEvent.findUnique({ where: { id: acceptedEventId(ref) } });
    if (!accepted) throw new NotFoundException("FULFILLMENT_NOT_FOUND");
    const latest = await this.prisma.platformRunEvent.findFirst({ where: { runId: accepted.runId, eventType: STATE, payload: { path: ["fulfillmentRef"], equals: ref } }, orderBy: { sequence: "desc" } });
    const state = latest ? parseStatePayload(latest.payload, ref) : parseAccepted(accepted.payload).state;
    return toView(state);
  }

  async startSupervisedBrowserHandoff(rawRunId: string, rawActorId: string, rawReason: string) {
    const runId = boundedOpaque(rawRunId, "runId");
    const actorId = boundedOpaque(rawActorId, "actorId");
    const reason = handoffReason(rawReason);
    return this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${`supervised-handoff:${runId}`}))`);
      const run = await tx.platformRun.findUnique({ where: { id: runId } });
      const attempt = await tx.placementConveyorAttempt.findUnique({
        where: { platformRunId: runId },
        include: { conveyor: { include: { targetLink: true, projectRun: { include: { project: true } } } } },
      });
      assertNoAccountRecoveryHandoff(attempt?.conveyor.policy);
      if (!run || run.sourceLane !== "VNEXT" || run.status !== "HUMAN_REQUIRED" || run.currentStage !== "settled" || !run.finishedAt
        || !attempt || attempt.status !== "TERMINAL" || attempt.outcome !== "HUMAN_REQUIRED" || attempt.placementWrites !== 0
        || attempt.verifiedPublic || attempt.placementEvidenceId || attempt.leaseOwner || attempt.leaseExpiresAt
        || !attempt.siteId || !attempt.conveyor.projectRun || attempt.conveyor.projectRun.status !== "manual_review"
        || attempt.conveyor.projectRun.project.status !== "manual_review") {
        throw new ConflictException("SUPERVISED_HANDOFF_RUN_NOT_ELIGIBLE");
      }
      const { accepted, state } = await terminalHandoffState(tx, run, attempt);
      const entryUrl = supervisedHandoffUrl(structuredStateUrl(state.latestPageState), accepted.intent.canonicalOrigin);
      const activeLease = await tx.resourceLease.findFirst({
        where: { kind: "site", resourceId: attempt.siteId, status: "active", expiresAt: { gt: this.now() } },
      });
      if (activeLease) {
        if (activeLease.runId !== runId || activeLease.scope !== attempt.id || activeLease.reason !== SUPERVISED_HANDOFF_REASON || activeLease.ownerId !== actorId) {
          throw new ConflictException("AMBIGUOUS_EXECUTION_OWNERSHIP");
        }
        return Object.freeze({ state: "ACTIVE" as const, runId, attemptId: attempt.id, mode: "ISOLATED_OPERATOR_BROWSER" as const, resultClass: "HUMAN_ASSISTED" as const, entryUrl, expiresAt: activeLease.expiresAt.toISOString() });
      }
      if (attempt.operatorInterventions !== 0) throw new ConflictException("SUPERVISED_HANDOFF_ALREADY_USED");
      const [placementCount, evidenceCount, unsafeIntentCount, budgetCount] = await Promise.all([
        tx.placementAttempt.count({ where: { runId } }),
        tx.placementEvidence.count({ where: { runId } }),
        tx.placementMutationIntent.count({ where: { runId, status: { in: ["PREPARED", "DISPATCHED", "RECONCILIATION_REQUIRED"] } } }),
        tx.budgetLedgerEntry.count({ where: { runId, status: "RESERVED" } }),
      ]);
      if (placementCount || evidenceCount || unsafeIntentCount || budgetCount || await hasUnsettledWork(tx, runId)) {
        throw new ConflictException("SUPERVISED_HANDOFF_OPEN_AUTHORITY");
      }
      const now = this.now();
      await tx.resourceLease.updateMany({
        where: { kind: "site", resourceId: attempt.siteId, status: "active", expiresAt: { lte: now } },
        data: { status: "expired", releasedAt: now, reason: "vnext_supervised_browser_handoff_expired", writerId: WRITER_ID, sourceLane: "VNEXT" },
      });
      await assertVnextExecutionOwnerAvailable(tx, attempt.siteId, attempt.conveyor.targetLinkId);
      const expiresAt = new Date(now.getTime() + SUPERVISED_HANDOFF_LEASE_MS);
      const lease = await tx.resourceLease.create({ data: {
        kind: "site", resourceId: attempt.siteId, projectId: attempt.conveyor.projectRun.projectId, siteId: attempt.siteId,
        reason: SUPERVISED_HANDOFF_REASON, scope: attempt.id, ownerId: actorId, generation: 1,
        policyVersion: run.policyVersion, writerId: WRITER_ID, sourceLane: "VNEXT", intentId: run.intentId,
        runId, cohortId: run.cohortId, expiresAt,
      } });
      const intervention = await tx.placementConveyorAttempt.updateMany({
        where: { id: attempt.id, status: "TERMINAL", outcome: "HUMAN_REQUIRED", operatorInterventions: 0, leaseOwner: null, leaseExpiresAt: null },
        data: { operatorInterventions: 1 },
      });
      if (intervention.count !== 1) throw new ConflictException("SUPERVISED_HANDOFF_FENCE_LOST");
      const payload = { schemaVersion: "supervised-browser-handoff/v1", mode: "ISOLATED_OPERATOR_BROWSER", resultClass: "HUMAN_ASSISTED", runId, attemptId: attempt.id, leaseGeneration: lease.generation, startedAt: now.toISOString(), expiresAt: expiresAt.toISOString(), actorId, reason };
      await appendEvent(tx, run, `supervised_handoff_started_${digest({ runId, generation: lease.generation })}`, SUPERVISED_HANDOFF_STARTED, payload);
      await tx.auditEvent.create({ data: { userId: actorId, action: "supervised_browser_handoff_started", entity: "PlatformRun", entityId: runId, metadata: payload } });
      return Object.freeze({ state: "ACTIVE" as const, runId, attemptId: attempt.id, mode: "ISOLATED_OPERATOR_BROWSER" as const, resultClass: "HUMAN_ASSISTED" as const, entryUrl, expiresAt: expiresAt.toISOString() });
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
  }

  async completeSupervisedBrowserHandoff(rawRunId: string, rawActorId: string, rawPublicUrl: string, rawReason: string) {
    if (typeof rawPublicUrl !== "string" || !rawPublicUrl.trim()) throw new ConflictException("SUPERVISED_HANDOFF_URL_INVALID");
    const runId = boundedOpaque(rawRunId, "runId");
    const actorId = boundedOpaque(rawActorId, "actorId");
    const reason = handoffReason(rawReason);
    let workRef: WorkRef | null = null;
    const result = await this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${`supervised-handoff:${runId}`}))`);
      const now = this.now();
      const run = await tx.platformRun.findUnique({ where: { id: runId } });
      const attempt = await tx.placementConveyorAttempt.findUnique({
        where: { platformRunId: runId },
        include: { conveyor: { include: { targetLink: true, projectRun: { include: { project: true } } } } },
      });
      assertNoAccountRecoveryHandoff(attempt?.conveyor.policy);
      if (!run || run.sourceLane !== "VNEXT" || run.status !== "HUMAN_REQUIRED" || run.currentStage !== "settled" || !run.finishedAt
        || !attempt || attempt.status !== "TERMINAL" || attempt.outcome !== "HUMAN_REQUIRED" || attempt.operatorInterventions !== 1
        || attempt.placementWrites !== 0 || attempt.verifiedPublic || attempt.placementEvidenceId || attempt.leaseOwner || attempt.leaseExpiresAt
        || !attempt.siteId || !attempt.conveyor.projectRun || attempt.conveyor.projectRun.status !== "manual_review"
        || attempt.conveyor.projectRun.project.status !== "manual_review") {
        throw new ConflictException("SUPERVISED_HANDOFF_RUN_NOT_ELIGIBLE");
      }
      const lease = await tx.resourceLease.findFirst({ where: { kind: "site", resourceId: attempt.siteId, status: "active", runId, scope: attempt.id, reason: SUPERVISED_HANDOFF_REASON } });
      if (!lease || lease.ownerId !== actorId || lease.expiresAt <= now) throw new ConflictException("SUPERVISED_HANDOFF_LEASE_INVALID");
      await assertVnextExecutionOwnerAvailable(tx, attempt.siteId, attempt.conveyor.targetLinkId, lease.id);
      const { accepted, state } = await terminalHandoffState(tx, run, attempt);
      const publicUrl = supervisedHandoffUrl(rawPublicUrl, accepted.intent.canonicalOrigin);
      const [placementCount, evidenceCount, unsafeIntentCount, budgetCount, otherLeaseCount] = await Promise.all([
        tx.placementAttempt.count({ where: { runId } }),
        tx.placementEvidence.count({ where: { runId } }),
        tx.placementMutationIntent.count({ where: { runId, status: { in: ["PREPARED", "DISPATCHED", "RECONCILIATION_REQUIRED"] } } }),
        tx.budgetLedgerEntry.count({ where: { runId, status: "RESERVED" } }),
        tx.resourceLease.count({ where: { runId, status: "active", id: { not: lease.id } } }),
      ]);
      if (placementCount || evidenceCount || unsafeIntentCount || budgetCount || otherLeaseCount || await hasUnsettledWork(tx, runId)) {
        throw new ConflictException("SUPERVISED_HANDOFF_OPEN_AUTHORITY");
      }
      const placement = await tx.placementAttempt.create({ data: {
        runId, adapterVersionId: attempt.adapterVersionId, entityId: attempt.conveyor.targetLinkId,
        placementKind: "human_assisted", status: "PERSISTED", candidatePublicUrl: publicUrl,
        idempotencyKey: `vnext-supervised-handoff:${lease.id}`, writerId: WRITER_ID, sourceLane: "VNEXT",
        intentId: run.intentId, cohortId: run.cohortId, policyVersion: run.policyVersion, mutationIntentId: null,
        submittedAt: now, finishedAt: now,
      } });
      const version = state.version + 1;
      const recoveredState: InternalFulfillment = Object.freeze({
        ...state, version, receiptId: `receipt:${digest({ ref: state.ref, version })}`, result: null,
        milestone: "PLACEMENT_DISPATCHED", placementState: "PERSISTED", pendingReconciliation: null, candidatePublicUrl: publicUrl,
      });
      const work = requestedWork(recoveredState, accepted.intent, "VERIFY_PUBLIC");
      workRef = work.ref;
      const leaseOwner = `supervised-handoff-verification:${digest({ runId, workRef: work.ref, actorId })}`;
      const leaseExpiresAt = new Date(now.getTime() + FULFILLMENT_ATTEMPT_LEASE_MS);
      const attemptUpdated = await tx.placementConveyorAttempt.updateMany({
        where: { id: attempt.id, status: "TERMINAL", outcome: "HUMAN_REQUIRED", operatorInterventions: 1, leaseOwner: null, leaseExpiresAt: null, leaseGeneration: attempt.leaseGeneration },
        data: { status: "RUNNING", stage: "RECONCILING", outcome: null, blockerCode: null, placementWrites: 1, startedAt: now, finishedAt: null, leaseOwner, leaseExpiresAt, leaseGeneration: attempt.leaseGeneration + 1 },
      });
      if (attemptUpdated.count !== 1) throw new ConflictException("SUPERVISED_HANDOFF_FENCE_LOST");
      const released = await tx.resourceLease.updateMany({
        where: { id: lease.id, status: "active", ownerId: actorId, generation: lease.generation, expiresAt: lease.expiresAt },
        data: { status: "released", releasedAt: now, reason: "vnext_supervised_browser_handoff_completed", writerId: WRITER_ID, sourceLane: "VNEXT" },
      });
      if (released.count !== 1) throw new ConflictException("SUPERVISED_HANDOFF_LEASE_FENCE_LOST");
      await tx.placementConveyor.update({ where: { id: attempt.conveyorId }, data: { status: "RUNNING", finishedAt: null, stopRequestedAt: null } });
      await tx.projectRun.update({ where: { id: attempt.conveyor.projectRun.id }, data: { status: "running", completedAt: null, executionReconciledAt: null } });
      await tx.project.update({ where: { id: attempt.conveyor.projectRun.projectId }, data: { status: "running" } });
      const payload = { schemaVersion: "supervised-browser-handoff/v1", mode: "ISOLATED_OPERATOR_BROWSER", resultClass: "HUMAN_ASSISTED", runId, attemptId: attempt.id, placementAttemptId: placement.id, publicUrl, completedAt: now.toISOString(), actorId, reason };
      const events = [
        { id: `supervised_handoff_completed_${digest({ runId, generation: lease.generation })}`, eventType: SUPERVISED_HANDOFF_COMPLETED, payload },
        { id: stateEventId(work.fulfillmentRef, recoveredState.version), eventType: STATE, payload: { schemaVersion: "placement-fulfillment-state/v1", fulfillmentRef: work.fulfillmentRef, state: recoveredState } },
        { id: work.ref, eventType: WORK_REQUESTED, payload: { schemaVersion: "fulfillment-work/v1", work } satisfies WorkPayload },
      ];
      const runUpdated = await tx.platformRun.updateMany({ where: { id: run.id, version: run.version }, data: {
        version: { increment: events.length }, status: "PLACEMENT_SUBMITTED", currentStage: "verify_public", finishedAt: null,
        writerId: "platform-run-service", sourceLane: "VNEXT",
      } });
      if (runUpdated.count !== 1) throw new ConflictException("SUPERVISED_HANDOFF_RUN_FENCE_LOST");
      await tx.platformRunEvent.createMany({ data: events.map((event, index) => eventData(run, run.version + index + 1, event.id, event.eventType, event.payload)) });
      await tx.auditEvent.create({ data: { userId: actorId, action: "supervised_browser_handoff_completed", entity: "PlatformRun", entityId: runId, metadata: payload } });
      return Object.freeze({ state: "VERIFYING" as const, runId, attemptId: attempt.id, resultClass: "HUMAN_ASSISTED" as const, publicUrl });
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
    if (!workRef) throw new ConflictException("SUPERVISED_HANDOFF_WORK_MISSING");
    await this.deliver(workRef);
    return result;
  }

  async cancelSupervisedBrowserHandoff(rawRunId: string, rawActorId: string, rawReason: string) {
    const runId = boundedOpaque(rawRunId, "runId");
    const actorId = boundedOpaque(rawActorId, "actorId");
    const reason = handoffReason(rawReason);
    return this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${`supervised-handoff:${runId}`}))`);
      const run = await tx.platformRun.findUnique({ where: { id: runId } });
      const attempt = await tx.placementConveyorAttempt.findUnique({ where: { platformRunId: runId }, include: { conveyor: { include: { projectRun: true } } } });
      if (!run || run.sourceLane !== "VNEXT" || !attempt?.siteId || attempt.operatorInterventions !== 1 || attempt.status !== "TERMINAL" || attempt.outcome !== "HUMAN_REQUIRED") {
        throw new ConflictException("SUPERVISED_HANDOFF_RUN_NOT_ELIGIBLE");
      }
      const lease = await tx.resourceLease.findFirst({ where: { kind: "site", resourceId: attempt.siteId, status: "active", runId, scope: attempt.id, reason: SUPERVISED_HANDOFF_REASON } });
      if (!lease || lease.ownerId !== actorId) throw new ConflictException("SUPERVISED_HANDOFF_LEASE_INVALID");
      await assertVnextExecutionOwnerAvailable(tx, attempt.siteId, attempt.conveyor.targetLinkId, lease.id);
      const now = this.now();
      const released = await tx.resourceLease.updateMany({
        where: { id: lease.id, status: "active", ownerId: actorId, generation: lease.generation, expiresAt: lease.expiresAt },
        data: { status: "released", releasedAt: now, reason: "vnext_supervised_browser_handoff_cancelled", writerId: WRITER_ID, sourceLane: "VNEXT" },
      });
      if (released.count !== 1) throw new ConflictException("SUPERVISED_HANDOFF_LEASE_FENCE_LOST");
      const payload = { schemaVersion: "supervised-browser-handoff/v1", mode: "ISOLATED_OPERATOR_BROWSER", resultClass: "HUMAN_ASSISTED", runId, attemptId: attempt.id, cancelledAt: now.toISOString(), actorId, reason };
      await appendEvent(tx, run, `supervised_handoff_cancelled_${digest({ runId, generation: lease.generation })}`, SUPERVISED_HANDOFF_CANCELLED, payload);
      await tx.auditEvent.create({ data: { userId: actorId, action: "supervised_browser_handoff_cancelled", entity: "PlatformRun", entityId: runId, metadata: payload } });
      return Object.freeze({ state: "CANCELLED" as const, runId, attemptId: attempt.id });
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
  }

  /** One-shot operator recovery for a terminalized canary whose only
   * remaining work is the original read-only reconciliation. It reopens no
   * mutation intent and creates no new business attempt. */
  async reauthorizeReadOnlyReconciliation(rawRunId: string, rawActorId: string, rawReason: string) {
    const runId = boundedOpaque(rawRunId, "runId");
    const actorId = boundedOpaque(rawActorId, "actorId");
    const reason = rawReason.trim();
    if (!reason || reason.length > 240 || /[\r\n\0]/u.test(reason)) throw new ConflictException("FULFILLMENT_RECONCILIATION_RECOVERY_REASON_INVALID");
    // Root2722: the same operator owner disposes of a finished run's RECONCILIATION_REQUIRED login e-mail confirmation.
    const disposed = await this.disposeLoginEmailConfirmationReconciliation(runId, actorId, reason);
    if (disposed) return disposed;
    let workRef: WorkRef | null = null;
    const result = await this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${`fulfillment-reconciliation-recovery:${runId}`}))`);
      const run = await tx.platformRun.findUnique({ where: { id: runId } });
      const pendingRun = Boolean(run && !run.finishedAt && run.status === "PLACEMENT_SUBMITTED" && run.currentStage === "reconcile");
      const expiredRun = Boolean(run?.finishedAt && run.status === "FAILED" && run.currentStage === "settled");
      if (!run || run.sourceLane !== "VNEXT" || !pendingRun && !expiredRun) {
        throw new ConflictException("FULFILLMENT_RECONCILIATION_RECOVERY_RUN_INVALID");
      }
      const attempt = await tx.placementConveyorAttempt.findUnique({
        where: { platformRunId: runId },
        include: {
          conveyor: { include: { projectRun: { include: { project: true } } } },
        },
      });
      if (!attempt || attempt.status !== "TERMINAL" || attempt.outcome !== "INTERNAL_ERROR" || attempt.placementWrites !== 1
        || attempt.verifiedPublic || attempt.placementEvidenceId
        || attempt.conveyor.status !== "COMPLETED" || !attempt.conveyor.projectRun
        || attempt.conveyor.projectRun.status !== "manual_review" || attempt.conveyor.projectRun.project.status !== "manual_review") {
        throw new ConflictException("FULFILLMENT_RECONCILIATION_RECOVERY_ATTEMPT_INVALID");
      }
      const [placements, evidenceCount, mutations, openLeaseCount] = await Promise.all([
        tx.placementAttempt.findMany({ where: { runId }, select: { id: true, status: true, mutationIntentId: true, candidatePublicUrl: true } }),
        tx.placementEvidence.count({ where: { runId } }),
        tx.placementMutationIntent.findMany({ where: { runId }, orderBy: { mutationGeneration: "asc" } }),
        tx.resourceLease.count({ where: { runId, status: "active" } }),
      ]);
      const placement = placements.length === 1 ? placements[0] : null;
      const mutation = mutations.length === 1 ? mutations[0] : null;
      if (!placement || placement.status !== "RECONCILIATION_REQUIRED" || !placement.candidatePublicUrl
        || !mutation || placement.mutationIntentId !== mutation.id || mutation.status !== "SETTLED"
        || mutation.operation !== "PLACEMENT_WRITE" || mutation.reconciliationCode !== "PLACEMENT_COMPLETED"
        || !mutation.dispatchedAt || !mutation.dispatchReceiptRef || !mutation.settlementReceiptRef
        || evidenceCount || openLeaseCount) {
        throw new ConflictException("FULFILLMENT_RECONCILIATION_RECOVERY_LINEAGE_INVALID");
      }
      const requests = await tx.platformRunEvent.findMany({ where: { runId, eventType: WORK_REQUESTED }, orderBy: { sequence: "asc" } });
      const pending: Array<{ event: typeof requests[number]; work: OrdinaryWork }> = [];
      const expired: Array<{ event: typeof requests[number]; work: OrdinaryWork }> = [];
      for (const event of requests) {
        const work = parseWork(event.payload);
        const settlement = await tx.platformRunEvent.findUnique({ where: { id: settledEventId(event.id) } });
        if (!settlement) {
          pending.push({ event, work });
          continue;
        }
        const fact = record(record(settlement.payload).fact);
        if (work.kind === "RECONCILE" && fact.kind === "WORK_STOPPED"
          && fact.disposition === "TRANSIENT" && fact.next === "RETRY_LATER"
          && fact.diagnosticRef === "fulfillment-work-max-age-exceeded") expired.push({ event, work });
      }
      const recoverExpiredSettlement = expiredRun && pending.length === 0 && expired.length === 1;
      if (!recoverExpiredSettlement && (!pendingRun || pending.length !== 1 || pending[0]!.work.kind !== "RECONCILE")) {
        throw new ConflictException("FULFILLMENT_RECONCILIATION_RECOVERY_WORK_INVALID");
      }
      const request = recoverExpiredSettlement ? expired[0]! : pending[0]!;
      const eventId = reconciliationReauthorizedEventId(request.work.ref);
      if (await tx.platformRunEvent.findUnique({ where: { id: eventId } })) throw new ConflictException("FULFILLMENT_RECONCILIATION_RECOVERY_ALREADY_USED");
      const claims = await workClaims(tx, run.id, request.work.ref);
      if (!claims.length) throw new ConflictException("FULFILLMENT_RECONCILIATION_RECOVERY_CLAIM_MISSING");
      const now = this.now();
      const leaseOwner = `reconciliation-recovery:${digest({ runId, workRef: request.work.ref, actorId })}`;
      const leaseExpiresAt = new Date(now.getTime() + FULFILLMENT_ATTEMPT_LEASE_MS);
      const generation = attempt.leaseGeneration + 1;
      const attemptUpdated = await tx.placementConveyorAttempt.updateMany({
        where: { id: attempt.id, status: "TERMINAL", outcome: "INTERNAL_ERROR", leaseOwner: null, leaseExpiresAt: null },
        data: { status: "RUNNING", stage: "RECONCILING", outcome: null, blockerCode: null, startedAt: now, finishedAt: null, leaseOwner, leaseExpiresAt, leaseGeneration: generation },
      });
      if (attemptUpdated.count !== 1) throw new ConflictException("FULFILLMENT_RECONCILIATION_RECOVERY_FENCE_LOST");
      await tx.placementConveyor.update({ where: { id: attempt.conveyorId }, data: { status: "RUNNING", finishedAt: null, stopRequestedAt: null } });
      await tx.projectRun.update({ where: { id: attempt.conveyor.projectRun.id }, data: { status: "running", completedAt: null, executionReconciledAt: null } });
      await tx.project.update({ where: { id: attempt.conveyor.projectRun.projectId }, data: { status: "running" } });
      const priorClaimAttempt = Math.max(...claims.map((event) => parseClaim(event.payload).claimAttempt));
      let deliveryWork = request.work;
      let recoveredState: InternalFulfillment | null = null;
      if (recoverExpiredSettlement) {
        const accepted = await tx.platformRunEvent.findUnique({ where: { id: acceptedEventId(request.work.fulfillmentRef) } });
        const latestStateEvent = await tx.platformRunEvent.findFirst({ where: { runId, eventType: STATE, payload: { path: ["fulfillmentRef"], equals: request.work.fulfillmentRef } }, orderBy: { sequence: "desc" } });
        if (!accepted || !latestStateEvent) throw new ConflictException("FULFILLMENT_RECONCILIATION_RECOVERY_STATE_INVALID");
        const terminalState = parseStatePayload(latestStateEvent.payload, request.work.fulfillmentRef);
        if (terminalState.result?.kind !== "STOPPED" || terminalState.result.disposition !== "TRANSIENT"
          || terminalState.result.next !== "RETRY_LATER" || terminalState.result.diagnosticRef !== "fulfillment-work-max-age-exceeded"
          || terminalState.pendingReconciliation !== "PLACEMENT_WRITE" || !terminalState.candidatePublicUrl) {
          throw new ConflictException("FULFILLMENT_RECONCILIATION_RECOVERY_STATE_INVALID");
        }
        const version = terminalState.version + 1;
        recoveredState = Object.freeze({ ...terminalState, version, receiptId: `receipt:${digest({ ref: terminalState.ref, version })}`, result: null });
        deliveryWork = requestedWork(recoveredState, parseAccepted(accepted.payload).intent, "RECONCILE");
      }
      const payload = {
        schemaVersion: "fulfillment-reconciliation-reauthorized/v1", workRef: deliveryWork.ref,
        ...(deliveryWork.ref === request.work.ref ? {} : { sourceWorkRef: request.work.ref, recoveredExpiredSettlement: true }),
        reauthorizedAt: now.toISOString(), actorId, reason, priorClaimAttempt,
        mutationIntentRef: mutation.id, placementAttemptId: placement.id,
      };
      const events: Array<{ id: string; eventType: string; payload: unknown }> = [
        { id: eventId, eventType: RECONCILIATION_REAUTHORIZED, payload },
        ...(recoveredState ? [
          { id: stateEventId(request.work.fulfillmentRef, recoveredState.version), eventType: STATE, payload: { schemaVersion: "placement-fulfillment-state/v1", fulfillmentRef: request.work.fulfillmentRef, state: recoveredState } },
          { id: deliveryWork.ref, eventType: WORK_REQUESTED, payload: { schemaVersion: "fulfillment-work/v1", work: deliveryWork } satisfies WorkPayload },
        ] : []),
      ];
      const runUpdated = await tx.platformRun.updateMany({ where: { id: run.id, version: run.version }, data: {
        version: { increment: events.length }, status: "PLACEMENT_SUBMITTED", currentStage: "reconcile", finishedAt: null,
        writerId: "platform-run-service", sourceLane: "VNEXT",
      } });
      if (runUpdated.count !== 1) throw new ConflictException("FULFILLMENT_RECONCILIATION_RECOVERY_RUN_FENCE_LOST");
      await tx.platformRunEvent.createMany({ data: events.map((event, index) => eventData(run, run.version + index + 1, event.id, event.eventType, event.payload)) });
      await tx.auditEvent.create({ data: { userId: actorId, action: "fulfillment_reconciliation_reauthorized", entity: "PlatformRun", entityId: runId, metadata: payload } });
      workRef = deliveryWork.ref;
      return Object.freeze({ state: "REAUTHORIZED" as const, runId, workRef, attemptId: attempt.id, mutationIntentId: mutation.id, recoveredExpiredSettlement: recoverExpiredSettlement });
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
    if (!workRef) throw new ConflictException("FULFILLMENT_RECONCILIATION_RECOVERY_WORK_MISSING");
    await this.deliver(workRef);
    return result;
  }

  /**
   * Root2722: the operator-only terminal disposition of a login e-mail confirmation whose click is indeterminate
   * (RECONCILIATION_REQUIRED). There is no read-only check that could tell whether the site accepted one code, so the
   * only disposition is INDETERMINATE: the intent is SETTLED with reconciliationCode INDETERMINATE and the canonical
   * reconcile receipt (settleMutationReconciliationTx), exactly as an indeterminate registration closure. Nothing is
   * resubmitted, no login or work is created, no account is confirmed or proven, no attempt or run is reopened, and the
   * LOGIN_SUBMIT and every other reference are untouched. Only for a finished run (no unsettled work, terminal attempt).
   * Returns null when the run has no such confirmation (the placement recovery below then applies unchanged).
   */
  private async disposeLoginEmailConfirmationReconciliation(runId: string, actorId: string, reason: string) {
    return this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${`fulfillment-reconciliation-recovery:${runId}`}))`);
      const run = await tx.platformRun.findUnique({ where: { id: runId } });
      if (!run || run.sourceLane !== "VNEXT") return null;
      const pending = await tx.placementMutationIntent.findMany({ where: { runId, operation: LOGIN_EMAIL_CONFIRMATION_SUBMIT, sourceLane: "VNEXT", status: { in: ["RECONCILIATION_REQUIRED"] } } });
      if (!pending.length) return null;
      const attempt = await tx.placementConveyorAttempt.findUnique({ where: { platformRunId: runId } });
      if (pending.length !== 1 || !run.finishedAt || await hasUnsettledWork(tx, runId) || !attempt || attempt.status !== "TERMINAL") {
        throw new ConflictException("LOGIN_EMAIL_CONFIRMATION_DISPOSITION_RUN_ACTIVE");
      }
      const intent = pending[0]!;
      const now = this.now();
      await settleMutationReconciliationTx(tx, { runId, operation: LOGIN_EMAIL_CONFIRMATION_SUBMIT, outcome: "INDETERMINATE", now });
      const payload = { schemaVersion: "fulfillment-login-email-confirmation-disposition/v1", runId, fulfillmentRef: intent.fulfillmentRef, mutationIntentRef: intent.id,
        disposition: "INDETERMINATE", settlementReceiptRef: mutationReconciliationReceiptRef(intent.id, "INDETERMINATE"), actorId, reason, disposedAt: now.toISOString() };
      await appendEvent(tx, run, `login_email_confirmation_disposed_${digest(intent.id)}`, LOGIN_EMAIL_CONFIRMATION_DISPOSED, payload);
      await tx.auditEvent.create({ data: { userId: actorId, action: "login_email_confirmation_disposed_indeterminate", entity: "PlatformRun", entityId: runId, metadata: payload } });
      return Object.freeze({ state: "INDETERMINATE_DISPOSED" as const, runId, mutationIntentId: intent.id, operation: LOGIN_EMAIL_CONFIRMATION_SUBMIT });
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
  }

  /** Recovery for an already persisted placement whose anonymous verification
   * failed internally. Every corrective claim is bound to the exact durable
   * history and release, and never creates or reopens a mutation. */
  async reauthorizeReadOnlyPublicVerification(rawRunId: string, rawActorId: string, rawReason: string, rawCorrectiveFence?: PublicVerificationCorrectiveRecoveryFence) {
    const runId = boundedOpaque(rawRunId, "runId");
    const actorId = boundedOpaque(rawActorId, "actorId");
    const reason = rawReason.trim();
    if (!reason || reason.length > 240 || /[\r\n\0]/u.test(reason)) throw new ConflictException("FULFILLMENT_PUBLIC_VERIFICATION_RECOVERY_REASON_INVALID");
    const correctiveFence = normalizePublicVerificationCorrectiveRecoveryFence(rawCorrectiveFence, this.config?.get<string>("VERIFLOW_BUILD_SHA")?.trim() ?? "");
    let workRef: WorkRef | null = null;
    const result = await this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${`fulfillment-public-verification-recovery:${runId}`}))`);
      const run = await tx.platformRun.findUnique({ where: { id: runId } });
      const pendingRun = Boolean(run && !run.finishedAt && run.status === "PLACEMENT_SUBMITTED" && run.currentStage === "verify_public");
      const expiredRun = Boolean(run?.finishedAt && run.status === "FAILED" && run.currentStage === "settled");
      if (!run || run.sourceLane !== "VNEXT" || !pendingRun && !expiredRun) {
        throw new ConflictException("FULFILLMENT_PUBLIC_VERIFICATION_RECOVERY_RUN_INVALID");
      }
      const attempt = await tx.placementConveyorAttempt.findUnique({
        where: { platformRunId: runId },
        include: { conveyor: { include: { projectRun: { include: { project: true } } } } },
      });
      const pendingAttempt = Boolean(attempt && pendingRun && attempt.status === "RUNNING" && attempt.stage === "RECONCILING" && attempt.conveyor.status === "RUNNING");
      const expiredAttempt = Boolean(attempt && expiredRun && attempt.status === "TERMINAL" && ["INTERNAL_ERROR", "POLICY_BLOCKED"].includes(String(attempt.outcome))
        && attempt.conveyor.status === "COMPLETED");
      const terminalPendingAttempt = Boolean(attempt && pendingRun && attempt.status === "TERMINAL" && attempt.outcome === "INTERNAL_ERROR"
        && attempt.conveyor.status === "COMPLETED" && !attempt.leaseOwner && !attempt.leaseExpiresAt);
      if (!attempt || !pendingAttempt && !expiredAttempt && !terminalPendingAttempt || attempt.placementWrites !== 1 || attempt.verifiedPublic || attempt.placementEvidenceId) {
        throw new ConflictException("FULFILLMENT_PUBLIC_VERIFICATION_RECOVERY_ATTEMPT_INVALID");
      }
      const [placements, evidenceCount, mutations, openLeaseCount] = await Promise.all([
        tx.placementAttempt.findMany({ where: { runId }, select: { id: true, status: true, mutationIntentId: true, candidatePublicUrl: true } }),
        tx.placementEvidence.count({ where: { runId } }),
        tx.placementMutationIntent.findMany({ where: { runId }, orderBy: { mutationGeneration: "asc" } }),
        tx.resourceLease.count({ where: { runId, status: "active" } }),
      ]);
      const placement = placements.length === 1 ? placements[0] : null;
      const mutation = mutations.length === 1 ? mutations[0] : null;
      if (!placement || placement.status !== "PERSISTED" || !placement.candidatePublicUrl
        || !mutation || placement.mutationIntentId !== mutation.id || mutation.status !== "SETTLED"
        || mutation.operation !== "PLACEMENT_WRITE" || mutation.reconciliationCode !== "EFFECT_EXISTS" || !mutation.reconciledAt
        || evidenceCount || openLeaseCount) {
        throw new ConflictException("FULFILLMENT_PUBLIC_VERIFICATION_RECOVERY_LINEAGE_INVALID");
      }
      const [requests, recoveryEvents] = await Promise.all([
        tx.platformRunEvent.findMany({ where: { runId, eventType: WORK_REQUESTED }, orderBy: { sequence: "asc" } }),
        tx.platformRunEvent.findMany({ where: { runId, eventType: RECONCILIATION_REAUTHORIZED }, orderBy: { sequence: "asc" } }),
      ]);
      const priorRecoveries = recoveryEvents.filter((event) => record(event.payload).closureKind === "VERIFY_PUBLIC");
      const pending: Array<{ event: typeof requests[number]; work: OrdinaryWork }> = [];
      const expired: Array<{ event: typeof requests[number]; work: OrdinaryWork; diagnosticRef: string }> = [];
      for (const event of requests) {
        const work = parseWork(event.payload);
        const settlement = await tx.platformRunEvent.findUnique({ where: { id: settledEventId(event.id) } });
        if (!settlement) {
          pending.push({ event, work });
          continue;
        }
        const fact = record(record(settlement.payload).fact);
        if (work.kind === "VERIFY_PUBLIC" && fact.kind === "WORK_STOPPED"
          && (fact.disposition === "TRANSIENT" && fact.next === "RETRY_LATER"
              && ["fulfillment-work-max-age-exceeded", "fulfillment-work-recovery-exhausted"].includes(String(fact.diagnosticRef))
            || fact.disposition === "INDETERMINATE" && fact.next === "OPERATOR"
              && ["fulfillment-work-recovery-exhausted", "corrective-public-verification-transient"].includes(String(fact.diagnosticRef))
            || fact.disposition === "POLICY" && fact.next === "NONE"
              && fact.diagnosticRef === "vnext-candidate-canary-public-link-class-mismatch")) {
          expired.push({ event, work, diagnosticRef: fact.diagnosticRef });
        }
      }
      const lastRecovery = priorRecoveries.at(-1);
      const lastRecoveryPayload = lastRecovery ? record(lastRecovery.payload) : null;
      const latestRecoveryMatches = (workRef: WorkRef, recoveryOrdinal = 2) => lastRecoveryPayload?.schemaVersion === "fulfillment-reconciliation-reauthorized/v1"
        && lastRecoveryPayload.closureKind === "VERIFY_PUBLIC"
        && lastRecoveryPayload.workRef === workRef
        && lastRecoveryPayload.recoveryOrdinal === recoveryOrdinal
        && lastRecoveryPayload.maxRecoveryClaims === 1;
      const potentiallyUnclaimedPendingCorrection = priorRecoveries.length === 2
        && pendingRun && terminalPendingAttempt && pending.length === 1 && pending[0]!.work.kind === "VERIFY_PUBLIC"
        && latestRecoveryMatches(pending[0]!.work.ref);
      const potentiallyUnclaimedExpiredCorrection = priorRecoveries.length === 2
        && expiredRun && expiredAttempt && pending.length === 0 && expired.length === 3
        && expired[0]!.diagnosticRef === "fulfillment-work-max-age-exceeded"
        && expired[1]!.diagnosticRef === "fulfillment-work-recovery-exhausted"
        && expired[2]!.diagnosticRef === "fulfillment-work-max-age-exceeded"
        && expired[2]!.work.kind === "VERIFY_PUBLIC" && latestRecoveryMatches(expired[2]!.work.ref);
      const potentiallyUnclaimedCorrectiveRecovery = potentiallyUnclaimedPendingCorrection || potentiallyUnclaimedExpiredCorrection;
      const latestExpired = expired.at(-1);
      const releaseCorrectiveExpiredSettlement = Boolean(correctiveFence
        && priorRecoveries.length === correctiveFence.expectedPriorRecoveries
        && priorRecoveries.length >= 3
        && expiredRun && expiredAttempt && pending.length === 0
        && validPublicVerificationCorrectiveLineage(priorRecoveries, expired)
        && latestExpired?.work.kind === "VERIFY_PUBLIC"
        && ["fulfillment-work-recovery-exhausted", "corrective-public-verification-transient", "vnext-candidate-canary-public-link-class-mismatch"].includes(latestExpired.diagnosticRef)
        && correctiveFence.expectedLastWorkRef === latestExpired.work.ref
        && latestRecoveryMatches(latestExpired.work.ref, priorRecoveries.length));
      if (priorRecoveries.length >= 2 && !potentiallyUnclaimedCorrectiveRecovery && !releaseCorrectiveExpiredSettlement) {
        throw new ConflictException("FULFILLMENT_PUBLIC_VERIFICATION_RECOVERY_ALREADY_USED");
      }
      const initialExpiredSettlement = expiredRun && pending.length === 0 && expired.length === 1
        && expired[0]!.diagnosticRef === "fulfillment-work-max-age-exceeded";
      const correctiveExpiredSettlement = expiredRun && pending.length === 0 && expired.length === 2
        && expired[0]!.diagnosticRef === "fulfillment-work-max-age-exceeded"
        && expired[1]!.diagnosticRef === "fulfillment-work-recovery-exhausted";
      const recoverExpiredSettlement = initialExpiredSettlement || correctiveExpiredSettlement || potentiallyUnclaimedExpiredCorrection || releaseCorrectiveExpiredSettlement;
      if (!recoverExpiredSettlement && (!pendingRun || pending.length !== 1 || pending[0]!.work.kind !== "VERIFY_PUBLIC")) {
        throw new ConflictException("FULFILLMENT_PUBLIC_VERIFICATION_RECOVERY_WORK_INVALID");
      }
      const recoveryDiagnosticRef = correctiveExpiredSettlement ? expired[1]!.diagnosticRef
        : initialExpiredSettlement ? expired[0]!.diagnosticRef : null;
      const request = releaseCorrectiveExpiredSettlement ? latestExpired!
        : potentiallyUnclaimedExpiredCorrection ? expired[2]!
        : correctiveExpiredSettlement ? expired[1]!
        : initialExpiredSettlement ? expired[0]! : pending[0]!;
      const claims = await workClaims(tx, run.id, request.work.ref);
      const unclaimedCorrectiveRecovery = potentiallyUnclaimedCorrectiveRecovery
        && request.work.ref === (potentiallyUnclaimedExpiredCorrection ? expired[2]!.work.ref : pending[0]!.work.ref) && claims.length === 0
        && lastRecoveryPayload!.workRef === request.work.ref;
      if (priorRecoveries.length >= 2 && !unclaimedCorrectiveRecovery && !releaseCorrectiveExpiredSettlement) {
        throw new ConflictException("FULFILLMENT_PUBLIC_VERIFICATION_RECOVERY_ALREADY_USED");
      }
      if (!claims.length && !unclaimedCorrectiveRecovery) throw new ConflictException("FULFILLMENT_PUBLIC_VERIFICATION_RECOVERY_CLAIM_MISSING");
      const now = this.now();
      const correctiveExpiredRecovery = recoveryDiagnosticRef === "fulfillment-work-recovery-exhausted";
      if (priorRecoveries.length === 1 && !terminalPendingAttempt && !correctiveExpiredRecovery) {
        throw new ConflictException("FULFILLMENT_PUBLIC_VERIFICATION_RECOVERY_ALREADY_USED");
      }
      if (priorRecoveries.length === 0 && (terminalPendingAttempt || correctiveExpiredRecovery)) {
        throw new ConflictException("FULFILLMENT_PUBLIC_VERIFICATION_RECOVERY_LINEAGE_INVALID");
      }
      const claimWindow = await workClaimWindow(tx, run.id, request.work.ref);
      const latestClaim = claimWindow.latest;
      if (!latestClaim && !unclaimedCorrectiveRecovery) throw new ConflictException("FULFILLMENT_PUBLIC_VERIFICATION_RECOVERY_CLAIM_MISSING");
      let deliveryWork = request.work;
      let recoveredState: InternalFulfillment | null = null;
      if (recoverExpiredSettlement) {
        const accepted = await tx.platformRunEvent.findUnique({ where: { id: acceptedEventId(request.work.fulfillmentRef) } });
        const latestStateEvent = await tx.platformRunEvent.findFirst({ where: { runId, eventType: STATE, payload: { path: ["fulfillmentRef"], equals: request.work.fulfillmentRef } }, orderBy: { sequence: "desc" } });
        if (!accepted || !latestStateEvent) throw new ConflictException("FULFILLMENT_PUBLIC_VERIFICATION_RECOVERY_STATE_INVALID");
        const terminalState = parseStatePayload(latestStateEvent.payload, request.work.fulfillmentRef);
        const recoverableExpiry = terminalState.result?.kind === "STOPPED"
          && terminalState.result.disposition === "TRANSIENT" && terminalState.result.next === "RETRY_LATER"
          && terminalState.result.diagnosticRef === "fulfillment-work-max-age-exceeded" && priorRecoveries.length === 0;
        const recoverableExhaustion = terminalState.result?.kind === "STOPPED"
          && (terminalState.result.disposition === "INDETERMINATE" && terminalState.result.next === "OPERATOR"
            || terminalState.result.disposition === "TRANSIENT" && terminalState.result.next === "RETRY_LATER")
          && terminalState.result.diagnosticRef === "fulfillment-work-recovery-exhausted" && priorRecoveries.length === 1;
        const recoverableUnclaimedCorrection = terminalState.result?.kind === "STOPPED"
          && terminalState.result.disposition === "TRANSIENT" && terminalState.result.next === "RETRY_LATER"
          && terminalState.result.diagnosticRef === "fulfillment-work-max-age-exceeded"
          && priorRecoveries.length === 2 && potentiallyUnclaimedExpiredCorrection && unclaimedCorrectiveRecovery;
        const recoverableReleaseCorrection = terminalState.result?.kind === "STOPPED"
          && terminalState.result.diagnosticRef === latestExpired?.diagnosticRef
          && (terminalState.result.disposition === "INDETERMINATE" && terminalState.result.next === "OPERATOR"
            || terminalState.result.disposition === "TRANSIENT" && terminalState.result.next === "RETRY_LATER"
            || terminalState.result.disposition === "POLICY" && terminalState.result.next === "NONE"
              && terminalState.result.diagnosticRef === "vnext-candidate-canary-public-link-class-mismatch")
          && priorRecoveries.length >= 3 && releaseCorrectiveExpiredSettlement;
        if (!recoverableExpiry && !recoverableExhaustion && !recoverableUnclaimedCorrection && !recoverableReleaseCorrection
          || terminalState.placementState !== "PERSISTED" || terminalState.pendingReconciliation || !terminalState.candidatePublicUrl) {
          throw new ConflictException("FULFILLMENT_PUBLIC_VERIFICATION_RECOVERY_STATE_INVALID");
        }
        const version = terminalState.version + 1;
        recoveredState = Object.freeze({ ...terminalState, version, receiptId: `receipt:${digest({ ref: terminalState.ref, version })}`, result: null });
        deliveryWork = requestedWork(
          recoveredState,
          parseAccepted(accepted.payload).intent,
          "VERIFY_PUBLIC",
          releaseCorrectiveExpiredSettlement
            ? { requiredReleaseSha: correctiveFence!.releaseSha, noFollowup: true }
            : undefined,
        );
      }
      const recoveryOrdinal = priorRecoveries.length + 1;
      const eventId = reconciliationReauthorizedEventId(deliveryWork.ref, recoveryOrdinal);
      if (await tx.platformRunEvent.findUnique({ where: { id: eventId } })) throw new ConflictException("FULFILLMENT_PUBLIC_VERIFICATION_RECOVERY_ALREADY_USED");
      if (!recoverExpiredSettlement && !unclaimedCorrectiveRecovery
        && (Date.parse(latestClaim!.claimExpiresAt) > now.getTime() || attempt.leaseExpiresAt && attempt.leaseExpiresAt > now)) {
        throw new ConflictException("FULFILLMENT_PUBLIC_VERIFICATION_RECOVERY_WORK_ACTIVE");
      }
      const leaseOwner = `public-verification-recovery:${digest({ runId, workRef: request.work.ref, actorId })}`;
      const leaseExpiresAt = new Date(now.getTime() + FULFILLMENT_ATTEMPT_LEASE_MS);
      const leaseGeneration = attempt.leaseGeneration + 1;
      const reactivateTerminalAttempt = recoverExpiredSettlement || terminalPendingAttempt;
      const attemptUpdated = await tx.placementConveyorAttempt.updateMany({
        where: reactivateTerminalAttempt
          ? { id: attempt.id, status: "TERMINAL", outcome: attempt.outcome, leaseOwner: null, leaseExpiresAt: null, leaseGeneration: attempt.leaseGeneration }
          : { id: attempt.id, status: "RUNNING", leaseGeneration: attempt.leaseGeneration },
        data: {
          status: "RUNNING", stage: "RECONCILING", outcome: null, blockerCode: null,
          startedAt: now, finishedAt: null, leaseOwner, leaseExpiresAt, leaseGeneration,
        },
      });
      if (attemptUpdated.count !== 1) throw new ConflictException("FULFILLMENT_PUBLIC_VERIFICATION_RECOVERY_FENCE_LOST");
      if (reactivateTerminalAttempt) {
        await tx.placementConveyor.update({ where: { id: attempt.conveyorId }, data: { status: "RUNNING", finishedAt: null, stopRequestedAt: null } });
        if (attempt.conveyor.projectRun) {
          await tx.projectRun.update({ where: { id: attempt.conveyor.projectRun.id }, data: { status: "running", completedAt: null, executionReconciledAt: null } });
          await tx.project.update({ where: { id: attempt.conveyor.projectRun.projectId }, data: { status: "running" } });
        }
      }
      const priorClaimAttempt = deliveryWork.ref === request.work.ref
        ? Math.max(0, ...claims.map((event) => parseClaim(event.payload).claimAttempt))
        : 0;
      const payload = {
        schemaVersion: "fulfillment-reconciliation-reauthorized/v1", workRef: deliveryWork.ref,
        ...(deliveryWork.ref === request.work.ref ? {} : { sourceWorkRef: request.work.ref, recoveredExpiredSettlement: true }),
        closureKind: "VERIFY_PUBLIC", recoveryOrdinal, maxRecoveryClaims: 1, reauthorizedAt: now.toISOString(), actorId, reason, priorClaimAttempt,
        mutationIntentRef: mutation.id, placementAttemptId: placement.id,
        ...(releaseCorrectiveExpiredSettlement ? { correctiveReleaseSha: correctiveFence!.releaseSha, expectedPreviousWorkRef: correctiveFence!.expectedLastWorkRef } : {}),
      };
      const events: Array<{ id: string; eventType: string; payload: unknown }> = [
        { id: eventId, eventType: RECONCILIATION_REAUTHORIZED, payload },
        ...(recoveredState ? [
          { id: stateEventId(request.work.fulfillmentRef, recoveredState.version), eventType: STATE, payload: { schemaVersion: "placement-fulfillment-state/v1", fulfillmentRef: request.work.fulfillmentRef, state: recoveredState } },
          { id: deliveryWork.ref, eventType: WORK_REQUESTED, payload: { schemaVersion: "fulfillment-work/v1", work: deliveryWork } satisfies WorkPayload },
        ] : []),
      ];
      const runUpdated = await tx.platformRun.updateMany({ where: { id: run.id, version: run.version }, data: {
        version: { increment: events.length }, status: "PLACEMENT_SUBMITTED", currentStage: "verify_public", finishedAt: null,
        writerId: "platform-run-service", sourceLane: "VNEXT",
      } });
      if (runUpdated.count !== 1) throw new ConflictException("FULFILLMENT_PUBLIC_VERIFICATION_RECOVERY_RUN_FENCE_LOST");
      await tx.platformRunEvent.createMany({ data: events.map((event, index) => eventData(run, run.version + index + 1, event.id, event.eventType, event.payload)) });
      await tx.auditEvent.create({ data: { userId: actorId, action: "fulfillment_public_verification_reauthorized", entity: "PlatformRun", entityId: runId, metadata: payload } });
      workRef = deliveryWork.ref;
      return Object.freeze({ state: "REAUTHORIZED" as const, runId, workRef, attemptId: attempt.id, mutationIntentId: mutation.id, recoveredExpiredSettlement: recoverExpiredSettlement });
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
    if (!workRef) throw new ConflictException("FULFILLMENT_PUBLIC_VERIFICATION_RECOVERY_WORK_MISSING");
    await this.deliver(workRef);
    return result;
  }

  /** Repairs only the internal certification projection of an already
   * VERIFIED_PUBLIC deterministic replay. It performs no provider call and
   * cannot create, reopen, or repeat a remote mutation. */
  async reconcileVerifiedReplayCertification(rawRunId: string, rawActorId: string, rawReason: string) {
    const runId = boundedOpaque(rawRunId, "runId");
    const actorId = boundedOpaque(rawActorId, "actorId");
    const reason = rawReason.trim();
    if (!reason || reason.length > 240 || /[\r\n\0]/u.test(reason)) throw new ConflictException("VERIFIED_REPLAY_CERTIFICATION_REASON_INVALID");
    return this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${`verified-replay-certification:${runId}`}))`);
      const actor = await tx.user.findUnique({ where: { id: actorId }, select: { id: true, role: true, isActive: true } });
      if (!actor?.isActive || !["admin", "operator"].includes(actor.role)) throw new ConflictException("VERIFIED_REPLAY_CERTIFICATION_ACTOR_INVALID");
      const run = await tx.platformRun.findUnique({ where: { id: runId } });
      const attempt = await tx.placementConveyorAttempt.findUnique({
        where: { platformRunId: runId },
        include: {
          conveyor: { select: { status: true, projectRunId: true, targetLinkId: true } },
          adapterVersion: { include: {
            adapter: { select: { id: true, type: true, status: true } },
            bindings: { select: { domain: true, adapterId: true, adapterVersionId: true } },
            vnextApproval: true,
          } },
        },
      });
      if (!run || run.sourceLane !== "VNEXT" || run.status !== "LIVE" || run.currentStage !== "settled" || !run.finishedAt
        || !attempt || attempt.status !== "TERMINAL" || attempt.outcome !== "VERIFIED_PUBLIC" || attempt.route !== "KNOWN"
        || !attempt.verifiedPublic || attempt.placementWrites !== 1 || attempt.operatorInterventions !== 0
        || !attempt.placementEvidenceId || !attempt.conveyor.projectRunId || attempt.conveyor.status !== "COMPLETED"
        || attempt.aiCalls !== 0 || attempt.leaseOwner || attempt.leaseExpiresAt || !attempt.adapterVersion) {
        throw new ConflictException("VERIFIED_REPLAY_CERTIFICATION_RUN_INVALID");
      }
      assertKnownReplayCurrentBinding(attempt);
      const replay = parseVNextSemanticAdapter(attempt.adapterVersion.contract);
      if (!replay || run.adapterVersionId && run.adapterVersionId !== attempt.adapterVersion.id
        || run.adapterId && run.adapterId !== attempt.adapterVersion.adapterId) {
        throw new ConflictException("VERIFIED_REPLAY_CERTIFICATION_ADAPTER_INVALID");
      }
      const [acceptedEvent, settlements, placements, evidenceRows, mutations, openBudgetCount, openLeaseCount] = await Promise.all([
        tx.platformRunEvent.findFirst({ where: { runId, eventType: ACCEPTED }, orderBy: { sequence: "asc" } }),
        tx.platformRunEvent.findMany({ where: { runId, eventType: WORK_SETTLED }, orderBy: { sequence: "asc" }, select: { payload: true } }),
        tx.placementAttempt.findMany({ where: { runId } }),
        tx.placementEvidence.findMany({ where: { runId } }),
        tx.placementMutationIntent.findMany({ where: { runId }, orderBy: { mutationGeneration: "asc" } }),
        tx.budgetLedgerEntry.count({ where: { runId, status: "RESERVED" } }),
        tx.resourceLease.count({ where: { runId, status: "active" } }),
      ]);
      if (!acceptedEvent || openBudgetCount || openLeaseCount || await hasUnsettledWork(tx, runId)) {
        throw new ConflictException("VERIFIED_REPLAY_CERTIFICATION_OPEN_AUTHORITY");
      }
      const accepted = parseAccepted(acceptedEvent.payload);
      const completed = settlements.flatMap((event) => {
        const payload = record(event.payload);
        const fact = record(payload.fact);
        return fact.kind === "PUBLIC_VERIFICATION_COMPLETED" && typeof payload.workRef === "string"
          ? [{ workRef: payload.workRef, fact }]
          : [];
      });
      const placement = placements.length === 1 ? placements[0] : null;
      const evidenceRow = evidenceRows.length === 1 ? evidenceRows[0] : null;
      const placementMutations = mutations.filter((mutation) => mutation.operation === "PLACEMENT_WRITE");
      const placementMutation = placementMutations.length === 1 ? placementMutations[0] : null;
      if (completed.length !== 1 || !placement || placement.status !== "PERSISTED" || !placement.candidatePublicUrl
        || placement.adapterVersionId && placement.adapterVersionId !== attempt.adapterVersion.id
        || !evidenceRow || evidenceRow.id !== attempt.placementEvidenceId || evidenceRow.verificationStatus !== "verified"
        || evidenceRow.verificationSource !== "vnext_anonymous_browser" || evidenceRow.adapterVersionId && evidenceRow.adapterVersionId !== attempt.adapterVersion.id
        || !placementMutation || placement.mutationIntentId !== placementMutation.id || placementMutation.status !== "SETTLED"
        || !["EFFECT_EXISTS", "PLACEMENT_COMPLETED"].includes(String(placementMutation.reconciliationCode))
        || mutations.some((mutation) => mutation.status !== "SETTLED")) {
        throw new ConflictException("VERIFIED_REPLAY_CERTIFICATION_LINEAGE_INVALID");
      }
      const storedEvidence = record(completed[0]!.fact.verificationEvidence);
      const verifiedEvidence = this.publicVerifier.verify(storedEvidence.input as PublicVerificationInput);
      if (verifiedEvidence.evidenceId !== storedEvidence.evidenceId || verifiedEvidence.evidenceHash !== storedEvidence.evidenceHash
        || verifiedEvidence.publicUrl !== storedEvidence.publicUrl || verifiedEvidence.targetUrl !== storedEvidence.targetUrl
        || verifiedEvidence.evidenceId !== evidenceRow.id || verifiedEvidence.publicUrl !== evidenceRow.publicUrl
        || verifiedEvidence.publicUrl !== placement.candidatePublicUrl || !sameCanonicalTargetUrl(accepted.intent.targetLink.url, verifiedEvidence.targetUrl)
        || verifiedEvidence.input.siteId !== accepted.intent.siteId || replay.exactDomain !== accepted.intent.domain) {
        throw new ConflictException("VERIFIED_REPLAY_CERTIFICATION_EVIDENCE_INVALID");
      }
      const canonicalTrace = await durableCanonicalTrace(tx, runId, verifiedEvidence);
      const candidate = this.compiler.compile({
        fulfillmentRef: accepted.state.ref,
        domain: accepted.intent.domain,
        accountRoute: replay.accountRoute,
        executor: replay.executor,
        publicEvidence: verifiedEvidence,
        steps: canonicalTrace,
      });
      const eventId = `trace_certified_${digest({ workRef: completed[0]!.workRef, candidateRef: candidate.candidateRef, adapterVersionId: attempt.adapterVersion.id })}`;
      const existing = await tx.platformRunEvent.findFirst({
        where: {
          runId,
          eventType: "ADAPTER_REPLAY_CERTIFIED",
          payload: { path: ["registry", "adapterVersionId"], equals: attempt.adapterVersion.id },
        },
        orderBy: { sequence: "asc" },
      });
      if (existing) {
        await bindGeneratedAdapterProjection(tx, runId, evidenceRow.id, attempt.adapterVersion.adapterId, attempt.adapterVersion.id);
        return Object.freeze({ state: "ALREADY_CERTIFIED" as const, runId, adapterVersionId: attempt.adapterVersion.id, evidenceId: evidenceRow.id, eventId: existing.id });
      }
      const certified = await certifyVNextReplayAdapter(tx, run, attempt.adapterVersion, evidenceRow.id);
      await appendEvent(tx, run, eventId, "ADAPTER_REPLAY_CERTIFIED", {
        ...candidate,
        canonicalTrace,
        registry: certified,
        reconciliation: { schemaVersion: "verified-replay-certification-reconciliation/v1", actorId, reason },
      });
      await tx.auditEvent.create({ data: {
        userId: actorId,
        action: "verified_replay_certification_reconciled",
        entity: "PlatformRun",
        entityId: runId,
        metadata: { adapterVersionId: attempt.adapterVersion.id, evidenceId: evidenceRow.id, eventId, reason },
      } });
      return Object.freeze({ state: "CERTIFIED" as const, runId, adapterVersionId: attempt.adapterVersion.id, evidenceId: evidenceRow.id, eventId });
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
  }

  async claim(rawWorkRef: string, rawWorkerId: string, rawWorkerReleaseSha?: string): Promise<DurableFulfillmentClaim> {
    const workRef = boundedOpaque(rawWorkRef, "workRef");
    const workerId = boundedOpaque(rawWorkerId, "workerId");
    let terminalRunId: string | null = null;
    const result = await this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${`fulfillment-work:${workRef}`}))`);
      const request = await tx.platformRunEvent.findUnique({ where: { id: workRef } });
      if (!request || request.eventType !== WORK_REQUESTED) throw new NotFoundException("FULFILLMENT_WORK_NOT_FOUND");
      const work = parseWork(request.payload);
      if (work.notBefore && Date.parse(work.notBefore) > this.now().getTime()) throw new ConflictException("FULFILLMENT_WORK_NOT_DUE");
      assertCorrectiveWorkReleaseFence(
        work,
        rawWorkerReleaseSha,
        this.config?.get<string>("VERIFLOW_BUILD_SHA")?.trim(),
      );
      const settled = await tx.platformRunEvent.findUnique({ where: { id: settledEventId(workRef) } });
      if (settled) return { state: "COMPLETED" as const };
      const run = await tx.platformRun.findUnique({ where: { id: request.runId } });
      const attempt = await tx.placementConveyorAttempt.findUnique({ where: { platformRunId: request.runId }, include: {
        conveyor: { select: { status: true, policy: true, projectRunId: true, createdByUserId: true, targetLink: { select: { projectId: true } } } },
        site: { select: { requiresProxy: true } },
        adapterVersion: { include: {
          adapter: { select: { id: true, type: true, status: true } },
          bindings: { select: { domain: true, adapterId: true, adapterVersionId: true } },
          vnextApproval: true,
        } },
      } });
      if (!run || !attempt || run.sourceLane !== "VNEXT") throw new ConflictException("FULFILLMENT_EXECUTION_FENCE_INVALID");
      // A reauthorized recovery runs only on the release its record approved: worker and API alike, at every claim.
      assertReauthorizationReleaseFence(attempt.conveyor.policy, rawWorkerReleaseSha, this.config?.get<string>("VERIFLOW_BUILD_SHA")?.trim());
      // An activation likewise: worker and API alike, at every claim (account-activation-authorization.ts).
      assertActivationReleaseFence(attempt.conveyor.policy, rawWorkerReleaseSha, this.config?.get<string>("VERIFLOW_BUILD_SHA")?.trim());
      const conveyorPolicy = record(attempt.conveyor.policy);
      const allowedEffects = conveyorPolicy.executionScope === "READONLY" || conveyorPolicy.allowedEffects === "READONLY" ? "READONLY" : "LIVE";
      // The DomainJourney route and the persisted adapter/candidate contract
      // are the execution authority. Runtime feature flags must not strand a
      // durable journey after research has already selected its route.
      if (attempt.status !== "RUNNING" || !["RUNNING", "STOP_REQUESTED"].includes(attempt.conveyor.status)) {
        throw new ConflictException("FULFILLMENT_EXECUTION_FENCE_INVALID");
      }
      if (!attempt.conveyor.projectRunId && conveyorPolicy.allowedEffects !== "READONLY") {
        const terminalized = await terminalizeWorkWithFact(tx, this.reducer, run, work, this.now(), Object.freeze({
          kind: "WORK_STOPPED",
          disposition: "POLICY",
          next: "NONE",
          diagnosticRef: "ownerless-live-conveyor-retired",
        }));
        if (terminalized) terminalRunId = run.id;
        return { state: "COMPLETED" as const };
      }
      const claimWindow = await workClaimWindow(tx, run.id, workRef);
      const priorClaims = claimWindow.claims;
      if (work.executionFence?.noFollowup && priorClaims.length > 0) {
        throw new ConflictException("FULFILLMENT_CORRECTIVE_WORK_ALREADY_CLAIMED");
      }
      const now = this.now();
      const firstClaimedAt = claimWindow.startedAt;
      const crashMutation = await activeCrashRecoveryMutation(tx, work);
      const workDeadline = Math.max(
        (firstClaimedAt ?? now.getTime()) + MAX_WORK_AGE_MS,
        crashMutation ? crashMutation.createdAt.getTime() + MUTATION_RECONCILIATION_GRACE_MS : 0,
      );
      if (firstClaimedAt !== null && now.getTime() >= workDeadline) {
        const terminalized = await terminalizeExpiredWork(tx, this.reducer, run, work, now, Boolean(crashMutation));
        if (terminalized) terminalRunId = run.id;
        return { state: "COMPLETED" as const };
      }
      if (attempt.status !== "RUNNING" || !attempt.leaseOwner || !Number.isSafeInteger(attempt.leaseGeneration) || !attempt.leaseExpiresAt || attempt.leaseExpiresAt <= now || !["RUNNING", "STOP_REQUESTED"].includes(attempt.conveyor.status)) throw new ConflictException("FULFILLMENT_EXECUTION_FENCE_INVALID");
      if (!crashMutation && !["RECONCILE", "VERIFY_PUBLIC"].includes(work.kind)) {
        try {
          assertKnownReplayCurrentBinding(attempt);
          const routeDetail = asOptionalRecord(attempt.blockerDetail);
          if (attempt.route === "UNKNOWN" && routeDetail.routeReason === "VNEXT_CANDIDATE_CANARY_APPROVED") {
            const replay = await candidateCanaryReplayContract(tx, attempt, now, this.config?.get<string>("VERIFLOW_BUILD_SHA")?.trim());
            if (!replay) throw new ConflictException("VNEXT_CANDIDATE_CANARY_EXECUTION_FENCE_INVALID");
          }
        } catch (error) {
          const diagnosticRef = deterministicExecutionFenceDiagnostic(error);
          if (!diagnosticRef) throw error;
          const terminalized = await terminalizeWorkWithFact(tx, this.reducer, run, work, now, Object.freeze({
            kind: "WORK_STOPPED",
            disposition: "POLICY",
            next: "NONE",
            diagnosticRef,
          }));
          if (terminalized) terminalRunId = run.id;
          return { state: "COMPLETED" as const };
        }
      }
      if (attempt.conveyor.status === "STOP_REQUESTED" && !["OBSERVE_CURRENT_STATE", "RECONCILE"].includes(work.kind)) throw new ConflictException("FULFILLMENT_EXECUTION_FENCE_INVALID");
      // Another worker's live claim stays refused as before: it does not end a healthy run.
      if (claimWindow.latest && Date.parse(claimWindow.latest.claimExpiresAt) > now.getTime() && claimWindow.latest.workerId !== workerId) throw new ConflictException("FULFILLMENT_WORK_ALREADY_CLAIMED");
      // A REGISTER work is never claimed again (a re-claim, a recovery REGISTER, or the same worker while its claim is
      // live) once any REGISTRATION plan of this fulfillment contained a label-operated (consent) check: that click may
      // have happened, and a new claim would make it again. Fail closed, even when no click can be proven; an active
      // mutation intent is left to crash recovery.
      if (work.kind === "REGISTER" && !crashMutation && await registrationLabelCheckPlannedTx(tx, run.id, work.fulfillmentRef)) {
        const terminalized = await terminalizeWorkWithFact(tx, this.reducer, run, work, now, Object.freeze({
          kind: "WORK_STOPPED", disposition: "UNSUPPORTED", next: "NEW_INTENT", diagnosticRef: "registration-label-check-not-reissued",
        }));
        if (terminalized) terminalRunId = run.id;
        return { state: "COMPLETED" as const };
      }
      const latest = claimWindow.latest;
      if (latest && Date.parse(latest.claimExpiresAt) > now.getTime()) {
        if (latest.workerId !== workerId) throw new ConflictException("FULFILLMENT_WORK_ALREADY_CLAIMED");
        if (!claimMatchesFence(latest, work, workerId, attempt, now, ["RUNNING", "STOP_REQUESTED"])) throw new ConflictException("FULFILLMENT_EXECUTION_FENCE_INVALID");
        return this.claimResult(tx, run, attempt, work, latest, crashMutation);
      }
      const claimAttempt = Math.max(0, ...priorClaims.map((event) => parseClaim(event.payload).claimAttempt)) + 1;
      const claimCeiling = claimWindow.claimAttemptFloor + (claimWindow.maxRecoveryClaims
        ?? (crashMutation ? FULFILLMENT_WORK_MAX_CLAIMS + 2 : fulfillmentWorkClaimCeiling(work.kind)));
      const terminalObservationClaim = attempt.conveyor.status === "STOP_REQUESTED"
        && work.kind === "OBSERVE_CURRENT_STATE"
        && claimAttempt === claimCeiling + 1;
      if (claimAttempt > claimCeiling && !terminalObservationClaim) {
        const reconciliationExhausted = Boolean(crashMutation);
        const terminalized = await terminalizeWorkWithFact(tx, this.reducer, run, work, now, reconciliationExhausted
          ? Object.freeze({ kind: "WORK_STOPPED", disposition: "INDETERMINATE", next: "OPERATOR", diagnosticRef: "mutation-reconciliation-recovery-exhausted" })
          : Object.freeze({ kind: "WORK_STOPPED", disposition: "TRANSIENT", next: "RETRY_LATER", diagnosticRef: "fulfillment-work-recovery-exhausted" }),
        reconciliationExhausted);
        if (terminalized) terminalRunId = run.id;
        return { state: "COMPLETED" as const };
      }
      const parentLeaseExpiresAt = await renewFulfillmentAttemptLease(
        tx,
        attempt,
        now,
        "FULFILLMENT_EXECUTION_FENCE_INVALID",
        crashMutation ? new Date(workDeadline) : ["VERIFY_PUBLIC", "RECONCILE"].includes(work.kind) ? await pendingPublicVerificationDeadlineTx(tx, attempt, now) ?? undefined : undefined,
      );
      const claimExpiresAt = new Date(Math.min(now.getTime() + fulfillmentWorkClaimMs(work.kind), workDeadline, parentLeaseExpiresAt.getTime()));
      const payload: ClaimPayload = { schemaVersion: "fulfillment-work-claim/v1", workRef, workerId, generation: work.generation, claimAttempt, claimedAt: now.toISOString(), claimExpiresAt: claimExpiresAt.toISOString(), leaseOwner: attempt.leaseOwner, leaseGeneration: attempt.leaseGeneration };
      await appendEvent(tx, run, claimEventId(workRef, claimAttempt), WORK_CLAIMED, payload);
      return this.claimResult(tx, { ...run, version: run.version + 1 }, { ...attempt, leaseExpiresAt: parentLeaseExpiresAt }, work, payload, crashMutation);
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
    if (terminalRunId) await this.scheduleConveyorSuccessor(terminalRunId);
    return result;
  }

  async settle(rawWorkRef: string, rawWorkerId: string, rawReceipt: FulfillmentWorkerReceipt) {
    // The worker's settle callback starts now: an e-mail verification's retrying ends inside its budget (PGB-02).
    const retryDeadline = emailVerificationRetryDeadline();
    const workRef = boundedOpaque(rawWorkRef, "workRef");
    const workerId = boundedOpaque(rawWorkerId, "workerId");
    const receipt = parseFulfillmentWorkerReceipt(rawReceipt);
    if (receipt.workRef !== workRef) throw new ConflictException("FULFILLMENT_RECEIPT_WORK_MISMATCH");
    let deterministicRejection: "fulfillment-receipt-secret-detected" | null = null;
    try { assertSecretSafeEnvelope(receipt, "FULFILLMENT_RECEIPT_SECRET_DETECTED"); }
    catch (error) {
      if (!(error instanceof Error) || error.message !== "FULFILLMENT_RECEIPT_SECRET_DETECTED") throw error;
      deterministicRejection = "fulfillment-receipt-secret-detected";
    }
    let nextWorkRef: WorkRef | null = null;
    // An e-mail verification's settlement is retried when PostgreSQL rolls it back (PG-R0-01), for as long as the
    // callback's budget allows (PGB-02): an aborted settle is re-delivered as a crash-recovery reconciliation, which can
    // never prove the effect, so the abort would cost a confirmed account. Every other work kind keeps its single
    // attempt (pre-existing; PGB-03).
    const retryRolledBack = await this.emailVerificationWork(workRef);
    const settlement = () => this.prisma.$transaction(async (tx) => {
      nextWorkRef = null;
      await tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${`fulfillment-work:${workRef}`}))`);
      const existing = await tx.platformRunEvent.findUnique({ where: { id: settledEventId(workRef) } });
      if (existing) {
        // PG-W5-R0-01 (LEAD DECISIONS 14.4): a VERIFY_EMAIL work settles one fact. A replay of that receipt answers the
        // earlier settlement; any other fact (a late completion of a duplicate execution, after the work's stop was
        // accepted) is refused, so the worker never takes the earlier settlement for its own. Other work kinds keep
        // answering the earlier settlement (pre-existing).
        if (await settledEmailVerificationReceiptDiffers(tx, workRef, existing.payload, receipt, deterministicRejection)) throw new ConflictException(EMAIL_VERIFICATION_WORK_ALREADY_SETTLED);
        return parseSettled(existing.payload);
      }
      const request = await tx.platformRunEvent.findUnique({ where: { id: workRef } });
      if (!request || request.eventType !== WORK_REQUESTED) throw new NotFoundException("FULFILLMENT_WORK_NOT_FOUND");
      const work = parseWork(request.payload);
      if (receipt.generation !== work.generation) throw new ConflictException("FULFILLMENT_WORK_GENERATION_STALE");
      const run = await tx.platformRun.findUnique({ where: { id: request.runId } });
      if (!run) throw new NotFoundException("FULFILLMENT_RUN_NOT_FOUND");
      const claim = await latestWorkClaim(tx, run.id, workRef);
      const attempt = await tx.placementConveyorAttempt.findUnique({ where: { platformRunId: run.id }, include: {
        conveyor: { select: { status: true, policy: true, createdByUserId: true } },
        adapterVersion: { include: { adapter: true } },
      } });
      if (!attempt || !claim || !claimMatchesFence(claim, work, workerId, attempt, this.now(), ["RUNNING", "STOP_REQUESTED"])) throw new ConflictException("FULFILLMENT_WORK_CLAIM_STALE");
      await renewFulfillmentAttemptLease(tx, attempt, this.now(), "FULFILLMENT_WORK_CLAIM_STALE",
        ["VERIFY_PUBLIC", "RECONCILE"].includes(work.kind) ? await pendingPublicVerificationDeadlineTx(tx, attempt, this.now()) ?? undefined : undefined);
      const accepted = await tx.platformRunEvent.findUnique({ where: { id: acceptedEventId(work.fulfillmentRef) } });
      if (!accepted) throw new NotFoundException("FULFILLMENT_NOT_FOUND");
      const acceptedPayload = parseAccepted(accepted.payload);
      const latestStateEvent = await tx.platformRunEvent.findFirst({ where: { runId: run.id, eventType: STATE, payload: { path: ["fulfillmentRef"], equals: work.fulfillmentRef } }, orderBy: { sequence: "desc" } });
      const current = latestStateEvent ? parseStatePayload(latestStateEvent.payload, work.fulfillmentRef) : acceptedPayload.state;
      if (work.generation !== current.version + 1) throw new ConflictException("FULFILLMENT_WORK_REDUCER_VERSION_STALE");
      const rawFact = record(receipt.fact);
      const crashMutation = !deterministicRejection && work.kind !== "RECONCILE" && rawFact.kind === "RECONCILIATION_COMPLETED"
        ? await activeCrashRecoveryMutation(tx, work)
        : null;
      const crashRecovery = crashMutation ? await buildCrashRecoveryContext(tx, run, work, current, crashMutation) : null;
      let fact: FulfillmentWorkFact;
      if (deterministicRejection) fact = rejectedReceiptFact(deterministicRejection);
      else {
        try { fact = canonicalFact(receipt.fact, crashRecovery ? "RECONCILE" : work.kind); }
        catch { fact = rejectedReceiptFact("fulfillment-receipt-contract-invalid"); }
      }
      if (crashRecovery && fact.kind !== "RECONCILIATION_COMPLETED") {
        throw new ConflictException("MUTATION_CRASH_RECOVERY_RECEIPT_INVALID");
      }
      if (work.executionFence?.noFollowup && fact.kind === "PUBLIC_VERIFICATION_TRANSIENT") {
        fact = Object.freeze({
          kind: "WORK_STOPPED",
          disposition: "INDETERMINATE",
          next: "OPERATOR",
          diagnosticRef: "corrective-public-verification-transient",
        });
      }
      // A verification is done only with post-effect proof bound to its claimed artifact and a single use of its
      // reservation; anything less is an uncertain dispatch, which stops the run after a read-only reconciliation.
      fact = await emailVerificationFactWithProofTx(tx, { runId: run.id, workRef, fulfillmentRef: work.fulfillmentRef, fact, now: this.now(), accountRecovery: current.accountRecovery });
      if (fact.kind === "WORK_STOPPED" && fact.diagnosticRef === "registration-resource-no-claimable-mailbox") {
        const priorMutation = await tx.placementMutationIntent.findFirst({ where: { runId: run.id }, select: { id: true } });
        if (priorMutation || attempt && (attempt.registrationSubmits > 0 || attempt.placementWrites > 0)) fact = Object.freeze({
          kind: "WORK_STOPPED", disposition: "INDETERMINATE", next: "OPERATOR", diagnosticRef: "resource-retry-conflicts-with-mutation-history",
        });
      }
      let reductionState = current;
      if (crashRecovery) {
        const recovered = this.reducer.reduce(current, crashRecovery.uncertainFact);
        await persistFactProjection(tx, run, acceptedPayload.intent, crashRecovery.uncertainFact, recovered.state, this.now());
        reductionState = recovered.state;
      }
      // Root1425: the proof scope comes from the persisted conveyor policy, never from the worker. A proof never opens the
      // submitted-login mail recovery (it is not e-mail verification). A legacy fixture without a policy is not a proof.
      const conveyorPolicy = attempt.conveyor.policy && typeof attempt.conveyor.policy === "object" ? record(attempt.conveyor.policy) : {};
      const accountProof = accountProofScope(conveyorPolicy, acceptedPayload.intent.domain) ?? undefined;
      const settlementLoginProofContract = await assertLoginProofPurpose(tx, { attempt, proof: accountProof ?? null, siteId: run.siteId!, runId: run.id, now: this.now(), atSettlement: true });
      if (accountProof) {
        const subject = await assertAccountProofSubject(tx, { credentialId: accountProof.credentialRef, siteId: run.siteId!, runId: run.id, attemptId: attempt.id, currentWork: { ref: work.ref, fulfillmentRef: work.fulfillmentRef, mutationIntentRef: "mutationIntentRef" in fact ? fact.mutationIntentRef : null } });
        const authority = await boundAccountProofAuthority(subject, acceptedPayload.intent.domain, attempt.adapterVersionId!);
        // Reconciliation can never turn an earlier heuristic-only uncertain
        // login into confirmation. A fresh trusted resource observation is
        // required on CLEAN_LOGIN; unknown reconciliations remain nonconfirming.
        if (fact.kind === "RECONCILIATION_COMPLETED" && fact.operation === "LOGIN_SUBMIT" && fact.outcome === "EFFECT_EXISTS")
          fact = { kind: "WORK_STOPPED", disposition: "INDETERMINATE", next: "OPERATOR", diagnosticRef: "account-proof-reconciliation-unproven" };
        // Root2365: a discovery authority never proves, and a proof authority never accepts a discovery fact.
        const discovery = isIdentityDiscoveryAuthority(authority);
        if (discovery && fact.kind === "CLEAN_LOGIN_COMPLETED")
          fact = { kind: "WORK_STOPPED", disposition: "INDETERMINATE", next: "OPERATOR", diagnosticRef: "account-identity-discovery-cannot-prove" };
        if (!discovery && fact.kind === "IDENTITY_DISCOVERY_OBSERVED")
          fact = { kind: "WORK_STOPPED", disposition: "INDETERMINATE", next: "OPERATOR", diagnosticRef: "account-proof-discovery-fact-forbidden" };
        if (fact.kind === "IDENTITY_DISCOVERY_OBSERVED") {
          const observation = accountProofObservation(authority, work.ref, work.fulfillmentRef, run.siteId!, subject.id, attempt.adapterVersionId!);
          const mutation = await tx.placementMutationIntent.findUnique({ where: { id: fact.mutationIntentRef } });
          // An unbound discovery fact is stopped WITHOUT its mutation reference: the LOGIN_SUBMIT stays unresolved and holds.
          if (!mutation || mutation.runId !== run.id || mutation.fulfillmentRef !== work.fulfillmentRef || mutation.siteId !== run.siteId
            || mutation.operation !== "LOGIN_SUBMIT" || !["PREPARED", "DISPATCHED"].includes(mutation.status)
            || mutation.status === "DISPATCHED" && (!mutation.dispatchedAt || mutation.dispatchReceiptRef !== `dispatch:${createHash("sha256").update(mutation.id).digest("hex")}`)
            || fact.credentialRef !== subject.id || fact.freshContextGeneration < 2
            || fact.discoveryRef !== expectedIdentityDiscoveryRef(observation, mutation.id)
            || !settlementLoginProofContract || settlementLoginProofContract.loginEvidence.id !== authority.discovery.loginEvidenceId
            || settlementLoginProofContract.entrypoints.login !== authority.discovery.entrypointUrl
            || !await identityDiscoveryOperatorBoundTx(tx, authority, { siteId: run.siteId!, runId: run.id, credentialId: subject.id,
              adapterVersionId: attempt.adapterVersionId!, startedByUserId: attempt.conveyor.createdByUserId }))
            fact = { kind: "WORK_STOPPED", disposition: "INDETERMINATE", next: "OPERATOR", diagnosticRef: "account-identity-discovery-unbound" };
        }
        // Root2374 r2 (Root 7af minimalContract[2]): a discovery saves no auth state/session. An uncertain discovery login that carries a
        // saved-state reference is stopped WITHOUT its mutation reference: the LOGIN_SUBMIT stays unresolved and holds; nothing is persisted.
        if (discovery && fact.kind === "MUTATION_DISPATCH_UNCERTAIN" && fact.authStateRef != null)
          fact = { kind: "WORK_STOPPED", disposition: "INDETERMINATE", next: "OPERATOR", diagnosticRef: "account-identity-discovery-session-saved" };
        if (fact.kind === "CLEAN_LOGIN_COMPLETED") {
          const proof = accountProofObservation(authority, work.ref, work.fulfillmentRef, run.siteId!, subject.id, attempt.adapterVersionId!);
          const mutation = fact.mutationIntentRef && await tx.placementMutationIntent.findUnique({ where: { id: fact.mutationIntentRef } });
          if (!mutation || mutation.runId !== run.id || mutation.fulfillmentRef !== work.fulfillmentRef || mutation.siteId !== run.siteId
            || mutation.operation !== "LOGIN_SUBMIT" || !["PREPARED", "DISPATCHED"].includes(mutation.status)
            || mutation.status === "DISPATCHED" && (!mutation.dispatchedAt || mutation.dispatchReceiptRef !== `dispatch:${createHash("sha256").update(mutation.id).digest("hex")}`)
            || fact.credentialRef !== subject.id || fact.freshContextGeneration < 2
            || fact.accountProofRef !== expectedAccountProofRef(proof, mutation.id))
            fact = { kind: "WORK_STOPPED", disposition: "INDETERMINATE", next: "OPERATOR", diagnosticRef: "account-proof-authenticated-identity-unproven" };
        }
      }
      if (!accountProof && fact.kind === "IDENTITY_DISCOVERY_OBSERVED")   // Root2365: discovery exists only inside a proof scope
        fact = { kind: "WORK_STOPPED", disposition: "INDETERMINATE", next: "OPERATOR", diagnosticRef: "identity-discovery-outside-account-proof" };
      // Root2692: the login's one e-mail confirmation is bound to this work's report, or the work stops and holds.
      // Root2722: a crash-recovery reconciliation settles the active confirmation by the lifecycle rule.
      const loginConfirmation = work.kind === "CLEAN_LOGIN"
        ? await loginEmailConfirmationSettlementTx(tx, { run, work, attemptId: attempt.id, fact, crashRecovery: Boolean(crashRecovery) })
        : null;
      if (loginConfirmation) fact = loginConfirmation.fact;
      const submittedLoginMailRecovery = accountProof ? null : await recoverSubmittedLoginMailVerificationTx(tx, {
        run,
        intent: acceptedPayload.intent,
        state: reductionState,
        fact,
        now: this.now(),
      });
      if (submittedLoginMailRecovery) {
        reductionState = Object.freeze({ ...reductionState, mailboxLeaseRef: submittedLoginMailRecovery.reservationLifecycleId });
      }
      let recoveryFence: FulfillmentStopFence | undefined;
      if (fact.kind === "WORK_STOPPED" && fact.disposition === "TRANSIENT" && fact.next === "RETRY_LATER"
        && !work.executionFence?.noFollowup && !reductionState.pendingReconciliation && !crashMutation
        && ["OBSERVE_CURRENT_STATE", "REGISTER", "CLEAN_LOGIN", "PLACE"].includes(work.kind)) {
        const operation = { REGISTER: "REGISTRATION_SUBMIT", CLEAN_LOGIN: "LOGIN_SUBMIT", PLACE: "PLACEMENT_WRITE" }[work.kind as "REGISTER" | "CLEAN_LOGIN" | "PLACE"];
        const stageMutation = await tx.placementMutationIntent.findFirst({ where: { runId: run.id,
          OR: [{ status: { in: ["PREPARED", "DISPATCHED", "RECONCILIATION_REQUIRED"] } }, ...(operation ? [{ operation }] : [])] }, select: { id: true } });
        recoveryFence = { stage: work.kind, noUnresolvedStageMutation: !stageMutation && (work.kind !== "REGISTER" || !attempt?.registrationSubmits) && (work.kind !== "PLACE" || !attempt?.placementWrites) };
      }
      // REG-W5-R0-01 (LEAD DECISIONS 14.4): a VERIFY_EMAIL stop states the run's e-mail verification route to the
      // reducer, from the run's immutable lineage and never from the worker, so the related-mail wait (4c714ac) stays
      // CANDIDATE only. The fence attests no stage mutation, so it grants no stage retry.
      if (work.kind === "VERIFY_EMAIL") recoveryFence = { stage: work.kind, noUnresolvedStageMutation: false, emailVerificationRoute: emailVerificationLineageRoute(run) };
      const reduced = this.reducer.reduce(reductionState, fact, recoveryFence, accountProof);
      if (loginConfirmation?.settlement) {
        await settleMutationDispatchTx(tx, { ...loginConfirmation.settlement, runId: run.id, now: this.now() });
      }
      await persistFactProjection(tx, run, acceptedPayload.intent, fact, reduced.state, this.now(), reductionState);
      const reducedView = toView(reduced.state);
      const events: Array<{ id: string; eventType: string; payload: unknown }> = [
        ...(crashRecovery ? [{ id: mutationCrashRecoveryEventId(workRef, crashRecovery.mutation.id), eventType: MUTATION_CRASH_RECOVERY, payload: { schemaVersion: "fulfillment-mutation-crash-recovery/v1", workRef, mutationIntentRef: crashRecovery.mutation.id, operation: crashRecovery.mutation.operation, uncertainFact: crashRecovery.uncertainFact } }] : []),
        ...(submittedLoginMailRecovery ? [{ id: submittedLoginMailRecovery.eventId, eventType: SUBMITTED_LOGIN_MAIL_RECOVERY, payload: { schemaVersion: "fulfillment-submitted-login-mail-recovery/v1", fulfillmentRef: work.fulfillmentRef, credentialRef: submittedLoginMailRecovery.credentialRef, reservationLifecycleId: submittedLoginMailRecovery.reservationLifecycleId, authorizedAt: submittedLoginMailRecovery.authorizedAt, authorizationExpiresAt: submittedLoginMailRecovery.authorizationExpiresAt } }] : []),
        ...(fact.kind === "READONLY_RESEARCH_COMPLETED" ? [{ id: structuredPageStateEventId(workRef, fact.pageState), eventType: "STRUCTURED_PAGE_STATE", payload: fact.pageState }] : []),
        { id: settledEventId(workRef), eventType: WORK_SETTLED, payload: { schemaVersion: "fulfillment-work-settlement/v1", workRef, generation: work.generation, workerId, inputHash: work.inputHash, outputHash: contentHash(fact), fact, ...(crashRecovery ? { recoveredDispatchFact: crashRecovery.uncertainFact } : {}), view: reducedView } },
        { id: stateEventId(work.fulfillmentRef, reduced.state.version), eventType: STATE, payload: { schemaVersion: "placement-fulfillment-state/v1", fulfillmentRef: work.fulfillmentRef, state: reduced.state } },
      ];
      if (reduced.next) {
        const recovery = reduced.state.automaticRecovery;
        const notBefore = (fact.kind === "WORK_STOPPED" || fact.kind === "PUBLIC_VERIFICATION_TRANSIENT" || fact.kind === "RECONCILIATION_COMPLETED" && fact.operation === "PLACEMENT_WRITE" && fact.outcome !== "EFFECT_EXISTS") && recovery?.stage === reduced.next
          ? new Date(this.now().getTime() + recoveryDelayMs(recovery)).toISOString() : undefined;
        const next = requestedWork(reduced.state, acceptedPayload.intent, reduced.next, undefined, notBefore);
        nextWorkRef = next.ref;
        events.push({ id: next.ref, eventType: WORK_REQUESTED, payload: { schemaVersion: "fulfillment-work/v1", work: next } satisfies WorkPayload });
      }
      if (reduced.state.result) {
        const candidate = await buildAdapterResearchCandidate(tx, run.id, acceptedPayload.intent, fact, reduced.state, this.now());
        if (candidate) events.push({ id: adapterCandidateEventId(work.fulfillmentRef, reduced.state.version), eventType: ADAPTER_RESEARCH_CANDIDATE, payload: candidate });
        const degradedReplay = attempt?.adapterVersion ? parseVNextSemanticAdapter(attempt.adapterVersion.contract) : null;
        if (confirmedSemanticAdapterDrift(fact) && attempt?.route === "KNOWN" && attempt.adapterVersion && degradedReplay) {
          await invalidateDegradedSemanticAdapterTx(tx, {
            adapterId: attempt.adapterVersion.adapterId,
            adapterVersionId: attempt.adapterVersion.id,
            sourceCandidateRef: degradedReplay.sourceCandidateRef,
            sourceRunId: attempt.adapterVersion.runId,
            siteId: attempt.siteId,
            diagnosticRef: fact.diagnosticRef,
            now: this.now(),
          });
          events.push({ id: `adapter_replay_degraded_${digest({ workRef, adapterVersionId: attempt.adapterVersion.id })}`, eventType: "ADAPTER_REPLAY_DEGRADED", payload: { adapterId: attempt.adapterVersion.adapterId, adapterVersionId: attempt.adapterVersion.id, diagnosticRef: fact.diagnosticRef } });
        }
        const candidateRoute = asOptionalRecord(attempt?.blockerDetail);
        const candidateId = typeof candidateRoute.candidateId === "string" ? candidateRoute.candidateId : null;
        if (confirmedCandidateReplayMismatch(fact) && attempt?.route === "UNKNOWN" && attempt.siteId && candidateId) {
          const invalidated = await invalidateFailedCandidateReplayTx(tx, {
            candidateId,
            siteId: attempt.siteId,
            diagnosticRef: fact.diagnosticRef,
            now: this.now(),
          });
          if (invalidated) events.push({
            id: `candidate_replay_rejected_${digest({ workRef, candidateId })}`,
            eventType: "CANDIDATE_REPLAY_REJECTED",
            payload: { candidateId, diagnosticRef: fact.diagnosticRef },
          });
        }
      }
      const updated = await tx.platformRun.updateMany({ where: { id: run.id, version: run.version }, data: {
        version: { increment: events.length }, currentStage: reduced.state.result ? "settled" : reduced.next?.toLowerCase() ?? STAGE,
        status: platformStatus(reduced.state), finishedAt: reduced.state.result ? this.now() : undefined,
        spentUsd: new Prisma.Decimal(reduced.state.spentUsd), writerId: "platform-run-service", sourceLane: "VNEXT",
      } });
      if (!updated.count) throw new ConflictException("FULFILLMENT_SETTLEMENT_CONFLICT");
      await tx.platformRunEvent.createMany({ data: events.map((event, index) => eventData(run, run.version + index + 1, event.id, event.eventType, event.payload)) });
      if (reduced.state.result) await terminalizeAttempt(tx, run.id, reduced.state, this.now(), fact);
      return reducedView;
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
    const result = retryRolledBack ? await retryEmailVerificationTransaction(settlement, { deadline: retryDeadline }) : await settlement();
    // Root2722 (best effort): a settled work's login confirmation values are never needed again in this process.
    forgetLoginEmailConfirmationBindingsForWork(workRef);
    if (nextWorkRef) await this.deliver(nextWorkRef);
    if (result.state === "SETTLED") {
      const request = await this.prisma.platformRunEvent.findUnique({ where: { id: workRef }, select: { runId: true } });
      if (request) await this.scheduleConveyorSuccessor(request.runId);
    }
    return result;
  }

  async recover(limit = 100) {
    const target = Math.max(1, Math.min(200, Math.trunc(limit)));
    // Recovery only resumes durable work.  It no longer creates a second
    // authority state machine or strands an autonomous journey.
    let delivered = 0;
    delivered += await this.recoverMissingHandoffs(target);
    delivered += await this.recoverStopRequestedWork(target - delivered);
    delivered += await this.recoverExhaustedBoundedWork(target - delivered);
    let skip = 0;
    while (delivered < target) {
      const requests = await this.prisma.platformRunEvent.findMany({ where: { eventType: WORK_REQUESTED, sourceLane: "VNEXT" }, orderBy: [{ createdAt: "asc" }, { id: "asc" }], skip, take: 200 });
      if (!requests.length) break;
      skip += requests.length;
      for (const request of requests) {
        if (await this.prisma.platformRunEvent.findUnique({ where: { id: settledEventId(request.id) } })) continue;
        if (await this.exhaustBoundedRecoveryIfNeeded(request.id as WorkRef)) {
          delivered += 1;
          if (delivered >= target) break;
          continue;
        }
        if (await this.expireWorkIfNeeded(request.id as WorkRef)) {
          delivered += 1;
          if (delivered >= target) break;
          continue;
        }
        const work = parseWork(request.payload);
        const fence = await this.prisma.placementConveyorAttempt.findUnique({
          where: { platformRunId: request.runId },
          select: { status: true, conveyor: { select: { status: true } } },
        });
        if (!fence || fence.status !== "RUNNING" || !["RUNNING", "STOP_REQUESTED"].includes(fence.conveyor.status)) continue;
        if (fence.conveyor.status === "STOP_REQUESTED" && !["OBSERVE_CURRENT_STATE", "RECONCILE"].includes(work.kind)) continue;
        const claimWindow = await this.prisma.$transaction((tx) => workClaimWindow(tx, request.runId, request.id));
        if (claimWindow.latest && Date.parse(claimWindow.latest.claimExpiresAt) > this.now().getTime()) continue;
        if (await this.deliver(request.id as WorkRef)) delivered += 1;
        if (delivered >= target) break;
      }
      if (requests.length < 200) break;
    }
    const terminalAttempts = await this.prisma.placementConveyorAttempt.findMany({
      where: { status: "TERMINAL", platformRunId: { not: null }, conveyor: { status: "RUNNING" } },
      select: { platformRunId: true },
      orderBy: { finishedAt: "asc" },
      take: Math.max(1, Math.min(200, Math.trunc(limit))),
    });
    for (const attempt of terminalAttempts) {
      if (attempt.platformRunId && await this.scheduleConveyorSuccessor(attempt.platformRunId)) delivered += 1;
    }
    return delivered;
  }

  private async recoverMissingHandoffs(limit: number) {
    const runs = await this.prisma.platformRun.findMany({
      where: {
        sourceLane: "VNEXT", intentId: { not: null }, finishedAt: null,
        createdAt: { lte: new Date(this.now().getTime() - 15_000) },
        events: { none: { eventType: ACCEPTED } },
        placementMutationIntents: { none: {} },
        placementConveyorAttempt: { is: {
          status: "RUNNING", registrationSubmits: 0, placementWrites: 0,
          conveyor: { OR: [
            { status: "STOP_REQUESTED" },
            { status: "RUNNING", projectRun: { is: { status: { in: ["queued", "running"] } } } },
          ] },
        } },
      },
      select: { intentId: true }, orderBy: { createdAt: "asc" }, take: limit,
    });
    let recovered = 0;
    for (const run of runs) {
      try {
        // ensure is idempotent and issues no external action. STOP_REQUESTED
        // receipts are then settled by the ordinary stop recovery below.
        await this.ensure(run.intentId as PlacementIntentRef);
        recovered += 1;
      } catch {
        // One malformed intent must not starve unrelated durable work.
      }
    }
    return recovered;
  }

  private async recoverStopRequestedWork(limit: number) {
    if (limit <= 0) return 0;
    const requests = await this.prisma.platformRunEvent.findMany({
      where: {
        eventType: WORK_REQUESTED,
        sourceLane: "VNEXT",
        run: {
          placementConveyorAttempt: {
            is: { status: "RUNNING", conveyor: { status: "STOP_REQUESTED" } },
          },
        },
      },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      take: limit,
    });
    let recovered = 0;
    for (const request of requests) {
      const terminalized = await this.prisma.$transaction(async (tx) => {
        await tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${`fulfillment-work:${request.id}`}))`);
        const currentRequest = await tx.platformRunEvent.findUnique({ where: { id: request.id } });
        if (!currentRequest || currentRequest.eventType !== WORK_REQUESTED
          || await tx.platformRunEvent.findUnique({ where: { id: settledEventId(request.id) } })) return false;
        const work = parseWork(currentRequest.payload);
        const [run, attempt] = await Promise.all([
          tx.platformRun.findUnique({ where: { id: currentRequest.runId } }),
          tx.placementConveyorAttempt.findUnique({
            where: { platformRunId: currentRequest.runId },
            include: { conveyor: { select: { status: true } } },
          }),
        ]);
        if (!run || run.sourceLane !== "VNEXT" || !attempt || attempt.status !== "RUNNING"
          || attempt.conveyor.status !== "STOP_REQUESTED") return false;
        const unresolvedMutation = await tx.placementMutationIntent.findFirst({
          where: {
            conveyorAttemptId: attempt.id,
            sourceLane: "VNEXT",
            status: { in: ["PREPARED", "DISPATCHED", "RECONCILIATION_REQUIRED"] },
          },
          select: { id: true, fulfillmentRef: true, status: true, createdAt: true },
        });
        if (unresolvedMutation) {
          const now = this.now();
          if (work.kind !== "RECONCILE" || unresolvedMutation.status !== "RECONCILIATION_REQUIRED"
            || unresolvedMutation.fulfillmentRef !== work.fulfillmentRef
            || unresolvedMutation.createdAt.getTime() + MUTATION_RECONCILIATION_GRACE_MS > now.getTime()) return false;
          return terminalizeExpiredWork(tx, this.reducer, run, work, now, true);
        }
        return terminalizeWorkWithFact(tx, this.reducer, run, work, this.now(), Object.freeze({
          kind: "WORK_STOPPED",
          disposition: "HUMAN_REQUIRED",
          next: "NONE",
          diagnosticRef: "operator-stop-requested",
        }));
      }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
      if (!terminalized) continue;
      recovered += 1;
      await this.scheduleConveyorSuccessor(request.runId);
    }
    return recovered;
  }

  private async recoverExhaustedBoundedWork(limit: number) {
    if (limit <= 0) return 0;
    const scanBudget = Math.min(20, limit);
    const recoveries = await this.prisma.platformRunEvent.findMany({
      where: {
        eventType: RECONCILIATION_REAUTHORIZED,
        sourceLane: "VNEXT",
        payload: { path: ["maxRecoveryClaims"], equals: 1 },
        run: { finishedAt: null },
      },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      skip: this.exhaustedBoundedRecoveryOffset,
      take: scanBudget,
    });
    this.exhaustedBoundedRecoveryOffset = recoveries.length < scanBudget
      ? 0
      : this.exhaustedBoundedRecoveryOffset + recoveries.length;
    let recovered = 0;
    for (const recovery of recoveries) {
      const workRef = record(recovery.payload).workRef;
      if (typeof workRef === "string" && await this.exhaustBoundedRecoveryIfNeeded(workRef as WorkRef)) recovered += 1;
      if (recovered >= limit) break;
    }
    return recovered;
  }

  private async expireWorkIfNeeded(workRef: WorkRef) {
    let terminalRunId: string | null = null;
    const expired = await this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${`fulfillment-work:${workRef}`}))`);
      const request = await tx.platformRunEvent.findUnique({ where: { id: workRef } });
      if (!request || request.eventType !== WORK_REQUESTED || await tx.platformRunEvent.findUnique({ where: { id: settledEventId(workRef) } })) return false;
      const work = parseWork(request.payload);
      const claimWindow = await workClaimWindow(tx, request.runId, workRef);
      const crashMutation = await activeCrashRecoveryMutation(tx, work);
      const deadline = Math.max(
        claimWindow.startedAt === null ? 0 : claimWindow.startedAt + MAX_WORK_AGE_MS,
        crashMutation ? crashMutation.createdAt.getTime() + MUTATION_RECONCILIATION_GRACE_MS : 0,
      );
      if (claimWindow.startedAt === null || this.now().getTime() < deadline) return false;
      const run = await tx.platformRun.findUnique({ where: { id: request.runId } });
      if (!run || run.sourceLane !== "VNEXT") return false;
      const terminalized = await terminalizeExpiredWork(tx, this.reducer, run, work, this.now(), Boolean(crashMutation));
      if (terminalized) terminalRunId = run.id;
      return true;
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
    if (terminalRunId) await this.scheduleConveyorSuccessor(terminalRunId);
    return expired;
  }

  private async exhaustBoundedRecoveryIfNeeded(workRef: WorkRef) {
    let terminalRunId: string | null = null;
    const exhausted = await this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${`fulfillment-work:${workRef}`}))`);
      const request = await tx.platformRunEvent.findUnique({ where: { id: workRef } });
      if (!request || request.eventType !== WORK_REQUESTED || await tx.platformRunEvent.findUnique({ where: { id: settledEventId(workRef) } })) return false;
      const work = parseWork(request.payload);
      const claimWindow = await workClaimWindow(tx, request.runId, workRef);
      const crashMutation = await activeCrashRecoveryMutation(tx, work);
      const latest = claimWindow.latest;
      if (claimWindow.maxRecoveryClaims !== 1 || !latest || Date.parse(latest.claimExpiresAt) > this.now().getTime()) return false;
      const highestAttempt = Math.max(0, ...claimWindow.claims.map((event) => parseClaim(event.payload).claimAttempt));
      if (highestAttempt < claimWindow.claimAttemptFloor + claimWindow.maxRecoveryClaims) return false;
      const run = await tx.platformRun.findUnique({ where: { id: request.runId } });
      if (!run || run.sourceLane !== "VNEXT") return false;
      const reconciliationExhausted = Boolean(crashMutation);
      const terminalized = await terminalizeWorkWithFact(tx, this.reducer, run, work, this.now(), reconciliationExhausted
        ? Object.freeze({ kind: "WORK_STOPPED", disposition: "INDETERMINATE", next: "OPERATOR", diagnosticRef: "mutation-reconciliation-recovery-exhausted" })
        : Object.freeze({ kind: "WORK_STOPPED", disposition: "TRANSIENT", next: "RETRY_LATER", diagnosticRef: "fulfillment-work-recovery-exhausted" }),
      reconciliationExhausted);
      if (terminalized) terminalRunId = run.id;
      return terminalized;
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
    if (terminalRunId) await this.scheduleConveyorSuccessor(terminalRunId);
    return exhausted;
  }

  private async scheduleConveyorSuccessor(runId: string) {
    const owner = await this.prisma.placementConveyorAttempt.findUnique({
      where: { platformRunId: runId },
      select: { conveyorId: true, conveyor: { select: { projectRun: { select: { projectId: true } } } } },
    });
    const next = await this.prisma.$transaction(async (tx) => {
      if (owner?.conveyor.projectRun) {
        await tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${`project-status:${owner.conveyor.projectRun.projectId}`}))`);
      }
      const completed = await tx.placementConveyorAttempt.findUnique({
        where: { platformRunId: runId },
        select: {
          conveyorId: true,
          status: true,
          conveyor: { select: { projectRun: { select: { projectId: true } } } },
        },
      });
      if (!completed || completed.status !== "TERMINAL" || owner && owner.conveyorId !== completed.conveyorId) return null;
      await tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${`placement-conveyor:${completed.conveyorId}`}))`);
      const conveyor = await tx.placementConveyor.findUnique({ where: { id: completed.conveyorId }, select: { status: true } });
      if (!conveyor) return null;
      if (conveyor.status === "STOP_REQUESTED") {
        const active = await tx.placementConveyorAttempt.count({ where: { conveyorId: completed.conveyorId, status: "RUNNING" } });
        if (!active) await tx.placementConveyor.update({ where: { id: completed.conveyorId }, data: { status: "STOPPED" } });
        return null;
      }
      if (conveyor.status !== "RUNNING") return null;
      const running = await tx.placementConveyorAttempt.findFirst({ where: { conveyorId: completed.conveyorId, status: "RUNNING" }, select: { id: true } });
      if (running) return null;
      const pending = await tx.placementConveyorAttempt.findFirst({ where: { conveyorId: completed.conveyorId, status: "PENDING" }, orderBy: [{ inputIndex: "asc" }, { attemptNumber: "asc" }], select: { id: true } });
      if (pending) return { conveyorId: completed.conveyorId, attemptId: pending.id };
      await tx.placementConveyor.update({ where: { id: completed.conveyorId }, data: { status: "COMPLETED", finishedAt: this.now() } });
      return null;
    }, { isolationLevel: owner?.conveyor.projectRun ? Prisma.TransactionIsolationLevel.ReadCommitted : Prisma.TransactionIsolationLevel.Serializable });
    if (!next) return false;
    await this.queue.addPlacementConveyorJob(next.conveyorId, next.attemptId);
    return true;
  }

  async planningContext(rawWorkRef: string, rawWorkerId: string, rawState: unknown) {
    const workRef = boundedOpaque(rawWorkRef, "workRef");
    const workerId = boundedOpaque(rawWorkerId, "workerId");
    let state = parseCanonicalStructuredPageState(rawState);
    return this.prisma.$transaction(async (tx) => {
      const request = await tx.platformRunEvent.findUnique({ where: { id: workRef } });
      if (!request || request.eventType !== WORK_REQUESTED) throw new NotFoundException("FULFILLMENT_WORK_NOT_FOUND");
      const work = parseWork(request.payload);
      const run = await tx.platformRun.findUnique({ where: { id: request.runId } });
      const claim = run ? await latestWorkClaim(tx, run.id, workRef) : null;
      const accepted = await tx.platformRunEvent.findUnique({ where: { id: acceptedEventId(work.fulfillmentRef) } });
      if (!run || !claim || !accepted) throw new ConflictException("FULFILLMENT_PLANNING_CLAIM_STALE");
      const acceptedPayload = parseAccepted(accepted.payload);
      const intent = acceptedPayload.intent;
      if (state.site.siteId !== intent.siteId || state.site.location.origin !== intent.canonicalOrigin) throw new ConflictException("FULFILLMENT_PLANNING_STATE_SCOPE_INVALID");
      const attempt = await tx.placementConveyorAttempt.findUnique({ where: { platformRunId: run.id }, include: {
        conveyor: { select: { policy: true, status: true, projectRunId: true } },
        adapterVersion: { include: {
          adapter: { select: { id: true, type: true, status: true } },
          bindings: { select: { domain: true, adapterId: true, adapterVersionId: true } },
          vnextApproval: true,
        } },
      } });
      if (!attempt) throw new ConflictException("FULFILLMENT_PLANNING_POLICY_MISSING");
      if (!claimMatchesFence(claim, work, workerId, attempt, this.now(), ["RUNNING"])) throw new ConflictException("FULFILLMENT_PLANNING_CLAIM_STALE");
      if (!["RECONCILE", "VERIFY_PUBLIC"].includes(work.kind)) assertKnownReplayCurrentBinding(attempt);
      const policy = record(attempt.conveyor.policy);
      const providerCostForecast = parseProjectRouteCostForecast(policy.providerCostForecast);
      if (attempt.conveyor.projectRunId && (!providerCostForecast || providerCostForecast.status !== "READY")) throw new ConflictException("PROJECT_PROVIDER_COST_FORECAST_REQUIRED");
      const latestStateEvent = await tx.platformRunEvent.findFirst({ where: { runId: run.id, eventType: STATE, payload: { path: ["fulfillmentRef"], equals: work.fulfillmentRef } }, orderBy: { sequence: "desc" } });
      const durableState = latestStateEvent ? parseStatePayload(latestStateEvent.payload, work.fulfillmentRef) : acceptedPayload.state;
      const transitionEvents = [...await tx.platformRunEvent.findMany({ where: { runId: run.id, eventType: SEMANTIC_TRANSITION }, orderBy: { sequence: "desc" }, take: 128 })].reverse();
      const priorRunIds = attempt.siteId ? (await tx.placementConveyorAttempt.findMany({
        where: { siteId: attempt.siteId, platformRunId: { not: null }, NOT: { platformRunId: run.id } },
        orderBy: { createdAt: "desc" },
        take: 8,
        select: { platformRunId: true },
      })).flatMap((row) => row.platformRunId ? [row.platformRunId] : []) : [];
      const historicalTransitionEvents = priorRunIds.length ? [...await tx.platformRunEvent.findMany({
        where: { runId: { in: priorRunIds }, eventType: SEMANTIC_TRANSITION, payload: { path: ["outcome"], equals: "PROGRESS" } },
        orderBy: { createdAt: "desc" },
        take: 256,
      })].reverse() : [];
      const routeTransitions = [...historicalTransitionEvents, ...transitionEvents].flatMap((event) => {
        const payload = record(event.payload);
        const outcome = String(payload.outcome);
        return typeof payload.fromSemanticStateHash === "string" && typeof payload.toSemanticStateHash === "string"
          && typeof payload.semanticFamily === "string" && ["PROGRESS", "NO_PROGRESS", "REENTRY", "BLOCKED"].includes(outcome)
          ? [{
              fromSemanticStateHash: payload.fromSemanticStateHash,
              toSemanticStateHash: payload.toSemanticStateHash,
              semanticFamily: payload.semanticFamily,
              outcome: outcome as "PROGRESS" | "NO_PROGRESS" | "REENTRY" | "BLOCKED",
            }]
          : [];
      });
      const relevantTransitions = transitionEvents.flatMap((event) => {
        const payload = record(event.payload);
        return payload.fromSemanticStateHash === state.hashes.semanticStateHash
          && ["NO_PROGRESS", "REENTRY", "BLOCKED"].includes(String(payload.outcome))
          && typeof payload.actionId === "string" ? [payload] : [];
      });
      const failedTargets = new Set(relevantTransitions.flatMap((payload) => typeof payload.actionEquivalenceKey === "string" ? [payload.actionEquivalenceKey] : []));
      const excluded = [...new Set([
        ...relevantTransitions.map((payload) => String(payload.actionId)),
        ...state.actions.filter((action) => failedTargets.has(semanticPlanningActionKey(action))).map((action) => action.actionId),
      ])].slice(-64);
      if (excluded.length) state = withFailedTransitions(state, excluded);
      const allowedEffects = policy.executionScope === "READONLY" || policy.allowedEffects === "READONLY" ? "READONLY" : "LIVE";
      const account = record(record(policy.existingAccountsByDomain)[intent.domain] ?? {});
      const loginCurrent = state.surfaces.some((surface) => surface.active && surface.role === "LOGIN" && surface.commit.kind !== "NONE" && surface.commit.kind !== "UNKNOWN" && !surface.blockers.length);
      const registrationCurrent = state.surfaces.some((surface) => surface.active && surface.role === "REGISTRATION" && surface.commit.kind !== "NONE" && surface.commit.kind !== "UNKNOWN" && !surface.blockers.length);
      const capabilityCatalog = buildGoalCapabilityCatalog({
        allowedEffects,
        workKind: work.kind,
        blockers: state.blockers.map((blocker) => blocker.code),
        currentActionIds: state.actions.map((action) => action.actionId),
        existingAccount: typeof account.credentialId === "string" && loginCurrent ? "AVAILABLE" : "NONE",
        freshRegistration: registrationCurrent,
        emailVerification: state.session.emailVerification === "CODE_AVAILABLE" ? "OTP" : state.session.emailVerification === "LINK_AVAILABLE" ? "MAGIC_LINK" : state.session.emailVerification === "PENDING" ? "PENDING" : "NONE",
        captcha: state.blockers.some((blocker) => blocker.code === "CAPTCHA") ? Number(policy.captchaSolves) > 0 ? "SUPPORTED_AND_ALLOWED" : "SUPPORTED_POLICY_BLOCKED" : "NONE",
        accountProven: state.session.auth === "CLEAN_LOGIN_VERIFIED",
        placementSurface: state.surfaces.some((surface) => surface.active && surface.role === "PLACEMENT"),
        placementPersisted: state.progress.placementPersistence === "PROVEN",
      });
      const replayContract = attempt.route === "KNOWN" ? parseVNextSemanticAdapter(attempt.adapterVersion?.contract) : null;
      const candidateReplayContract = await candidateCanaryReplayContract(tx, attempt, this.now(), this.config?.get<string>("VERIFLOW_BUILD_SHA")?.trim(), ["RECONCILE", "VERIFY_PUBLIC"].includes(work.kind) ? "READ_ONLY_CLOSURE" : "EXECUTION");
      const routeKnowledge = projectSiteRouteKnowledge({ currentState: state, durableState, routeContract: replayContract ?? candidateReplayContract, transitions: routeTransitions });
      // Root1780: an ACCOUNT_PROOF (and any LOGIN_PROOF_ONLY route) plans provider-free only: no model context, so a
      // typed ambiguity stops instead of calling a model. Ordinary planning is unchanged.
      const modelPlanningAllowed = !accountProofScope(policy, acceptedPayload.intent.domain) && !isLoginProofRoute(attempt);
      return Object.freeze({ state, capabilityCatalog, routeKnowledge, replayContract, candidateReplayContract, modelPlanningAllowed, candidateRegistrationPlanHash: null, providerCostForecast, projectOwned: Boolean(attempt.conveyor.projectRunId), runId: run.id, workRef, fulfillmentRef: work.fulfillmentRef, cohortId: run.cohortId ?? work.fulfillmentRef, policyVersion: run.policyVersion ?? intent.policyVersion, intentBudgetUsd: boundedMoney(policy.perDomainAiBudgetUsd, Number(run.budgetMaxUsd)), cohortBudgetUsd: boundedMoney(policy.globalAiBudgetUsd, 1), ordinal: work.generation });
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
  }

  async planningAttempt(rawWorkRef: string, rawWorkerId: string, rawState: unknown, planType: TypedExecutionPlan["planType"]) {
    const workerId = boundedOpaque(rawWorkerId, "workerId");
    const base = await this.planningContext(rawWorkRef, workerId, rawState);
    return this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${`fulfillment-work:${base.workRef}`}))`);
      const request = await tx.platformRunEvent.findUnique({ where: { id: base.workRef } });
      const run = request ? await tx.platformRun.findUnique({ where: { id: request.runId } }) : null;
      const work = request ? parseWork(request.payload) : null;
      const claim = run ? await latestWorkClaim(tx, run.id, base.workRef) : null;
      if (!request || !run || !work) throw new NotFoundException("FULFILLMENT_WORK_NOT_FOUND");
      if (!claim || claim.workerId !== workerId || claim.generation !== work.generation || Date.parse(claim.claimExpiresAt) <= this.now().getTime()) throw new ConflictException("FULFILLMENT_PLANNING_CLAIM_STALE");
      const decisionContextHash = planningDecisionContextHash(base.state, planType, base.capabilityCatalog, base.routeKnowledge);
      const attemptRef = await resolvePlanningAttemptRef(tx, base.workRef, base.state, planType, decisionContextHash);
      let prepared = await tx.platformRunEvent.findUnique({ where: { id: attemptRef } });
      let currentRun = run;
      if (!prepared) {
        const ordinal = await tx.platformRunEvent.count({ where: { runId: run.id, eventType: PLANNING_PREPARED, payload: { path: ["fulfillmentRef"], equals: base.fulfillmentRef } } }) + 1;
        const payload = { schemaVersion: "fulfillment-planning-prepared/v1", planningAttemptRef: attemptRef, workRef: base.workRef, fulfillmentRef: base.fulfillmentRef, planType, semanticStateHash: base.state.hashes.semanticStateHash, decisionContextHash, sourceState: base.state, ordinal };
        await appendEvent(tx, run, attemptRef, PLANNING_PREPARED, payload);
        currentRun = { ...run, version: run.version + 1 };
        prepared = { id: attemptRef, eventType: PLANNING_PREPARED, payload } as never;
      }
      const activeClaim = await renewClaimAtPlanningCheckpoint(tx, currentRun, work, claim, attemptRef, "PREPARED", this.now());
      const parsed = parsePlanningPrepared(prepared.payload);
      const planEvent = await tx.platformRunEvent.findUnique({ where: { id: planningPlanEventId(attemptRef) } });
      const stopEvent = await tx.platformRunEvent.findUnique({ where: { id: planningOutcomeEventId(attemptRef) } });
      const event = planEvent ?? stopEvent;
      return Object.freeze({
        context: Object.freeze({ ...base, state: parsed.sourceState, ordinal: parsed.ordinal, planningAttemptRef: attemptRef }),
        existing: event ? replayPlanningAttemptEvent(event.eventType, event.payload, base.state) : null,
        claimExpiresAt: activeClaim.claimExpiresAt,
      });
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
  }

  async renewPublicVerificationClaim(rawWorkRef: string, rawWorkerId: string) {
    const workRef = boundedOpaque(rawWorkRef, "workRef");
    const workerId = boundedOpaque(rawWorkerId, "workerId");
    return this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${`fulfillment-work:${workRef}`}))`);
      const request = await tx.platformRunEvent.findUnique({ where: { id: workRef } });
      const run = request ? await tx.platformRun.findUnique({ where: { id: request.runId } }) : null;
      const work = request ? parseWork(request.payload) : null;
      const claim = run ? await latestWorkClaim(tx, run.id, workRef) : null;
      if (!request || !run || !work) throw new NotFoundException("FULFILLMENT_WORK_NOT_FOUND");
      if (work.kind !== "VERIFY_PUBLIC") throw new ConflictException("PUBLIC_VERIFICATION_WORK_KIND_INVALID");
      if (!claim || claim.workerId !== workerId || claim.generation !== work.generation || Date.parse(claim.claimExpiresAt) <= this.now().getTime()) {
        throw new ConflictException("PUBLIC_VERIFICATION_CLAIM_STALE");
      }
      const activeClaim = await renewClaimAtPlanningCheckpoint(
        tx,
        run,
        work,
        claim,
        `public-verification:${workRef}:${claim.claimAttempt}:${claim.leaseGeneration ?? 0}`,
        "PUBLIC_VERIFICATION",
        this.now(),
      );
      return Object.freeze({ claimExpiresAt: activeClaim.claimExpiresAt });
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
  }

  async renewCaptchaClaim(rawWorkRef: string, rawWorkerId: string) {
    const workRef = boundedOpaque(rawWorkRef, "workRef");
    const workerId = boundedOpaque(rawWorkerId, "workerId");
    const lifecycle = await this.captchaLifecycleScope(workRef);
    return this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${lifecycle.lockKey}))`);
      const request = await tx.platformRunEvent.findUnique({ where: { id: workRef } });
      const run = request ? await tx.platformRun.findUnique({ where: { id: request.runId } }) : null;
      const work = request ? parseWork(request.payload) : null;
      const claim = run ? await latestWorkClaim(tx, run.id, workRef) : null;
      if (!request || !run || !work || run.id !== lifecycle.runId || work.fulfillmentRef !== lifecycle.fulfillmentRef) throw new NotFoundException("FULFILLMENT_WORK_NOT_FOUND");
      if (!["REGISTER", "CLEAN_LOGIN", "VERIFY_EMAIL", "PLACE"].includes(work.kind)) throw new ConflictException("CAPTCHA_WORK_KIND_INVALID");
      if (!claim || claim.workerId !== workerId || claim.generation !== work.generation || Date.parse(claim.claimExpiresAt) <= this.now().getTime()) {
        throw new ConflictException("CAPTCHA_CLAIM_STALE");
      }
      const attempt = await tx.placementConveyorAttempt.findUnique({ where: { platformRunId: run.id }, include: {
        conveyor: { select: { policy: true } },
        adapterVersion: { include: {
          adapter: { select: { id: true, type: true, status: true } },
          bindings: { select: { domain: true, adapterId: true, adapterVersionId: true } },
          vnextApproval: true,
        } },
      } });
      if (!attempt) throw new ConflictException("CAPTCHA_AUTHORIZATION_CONTEXT_INVALID");
      const activeClaim = await renewClaimAtPlanningCheckpoint(tx, run, work, claim, `captcha:${workRef}:${claim.claimAttempt}:${claim.leaseGeneration ?? 0}`, "CAPTCHA", this.now());
      const policy = record(attempt.conveyor.policy);
      const allowedEffects = policy.executionScope === "READONLY" || policy.allowedEffects === "READONLY" ? "READONLY" as const : "LIVE" as const;
      let advancedCaptchaAuthority: FulfillmentAdvancedCaptchaAuthority | null = null;
      if (allowedEffects === "LIVE" && Number(policy.captchaSolves) >= 1 && ["KNOWN", "UNKNOWN"].includes(attempt.route)) {
        await assertCurrentAdvancedCaptchaAuthorityTx(
          tx,
          attempt,
          this.now(),
          this.config?.get<string>("VERIFLOW_BUILD_SHA")?.trim(),
        );
        advancedCaptchaAuthority = projectAdvancedCaptchaAuthority(
          run.id,
          attempt,
          work,
          activeClaim,
          allowedEffects,
          work.kind,
          policy.captchaSolves,
        );
      }
      return Object.freeze({ claimExpiresAt: activeClaim.claimExpiresAt, advancedCaptchaAuthority });
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
  }

  /** Extends only the active REGISTER claim while its local prerequisites are
   * prepared. This is separate from CAPTCHA authority and never authorizes a
   * mutation or a provider task. */
  async renewRegistrationResourceClaim(rawWorkRef: string, rawWorkerId: string) {
    const workRef = boundedOpaque(rawWorkRef, "workRef");
    const workerId = boundedOpaque(rawWorkerId, "workerId");
    return this.prisma.$transaction(async (tx) => {
      const request = await tx.platformRunEvent.findUnique({ where: { id: workRef } });
      const run = request ? await tx.platformRun.findUnique({ where: { id: request.runId } }) : null;
      const work = request ? parseWork(request.payload) : null;
      const claim = run ? await latestWorkClaim(tx, run.id, workRef) : null;
      const attempt = run ? await tx.placementConveyorAttempt.findUnique({ where: { platformRunId: run.id }, include: { conveyor: { select: { status: true } } } }) : null;
      if (!request || !run || !work || work.kind !== "REGISTER" || !claim || !attempt
        || !claimMatchesFence(claim, work, workerId, attempt, this.now(), ["RUNNING"])) {
        throw new ConflictException("REGISTRATION_RESOURCE_CLAIM_STALE");
      }
      const activeClaim = await renewClaimAtPlanningCheckpoint(
        tx, run, work, claim,
        `registration-resources:${workRef}:${claim.claimAttempt}:${claim.leaseGeneration ?? 0}`,
        "REGISTRATION_RESOURCE", this.now(),
      );
      return Object.freeze({ claimExpiresAt: activeClaim.claimExpiresAt });
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
  }

  async recordSemanticTransition(rawWorkRef: string, rawWorkerId: string, raw: Readonly<{ fromState: unknown; actionId: string; toState: unknown; outcome: "PROGRESS" | "NO_PROGRESS" | "REENTRY" | "BLOCKED" }>) {
    const workRef = boundedOpaque(rawWorkRef, "workRef");
    const workerId = boundedOpaque(rawWorkerId, "workerId");
    const fromState = parseCanonicalStructuredPageState(raw.fromState);
    const toState = parseCanonicalStructuredPageState(raw.toState);
    const actionId = boundedOpaque(raw.actionId, "actionId");
    if (!["PROGRESS", "NO_PROGRESS", "REENTRY", "BLOCKED"].includes(raw.outcome)) throw new ConflictException("SEMANTIC_TRANSITION_OUTCOME_INVALID");
    if (fromState.site.siteId !== toState.site.siteId || fromState.site.location.origin !== toState.site.location.origin) throw new ConflictException("SEMANTIC_TRANSITION_SCOPE_INVALID");
    if (!fromState.actions.some((action) => action.actionId === actionId)) throw new ConflictException("SEMANTIC_TRANSITION_ACTION_NOT_CURRENT");
    await this.planningContext(workRef, workerId, fromState);
    return this.prisma.$transaction(async (tx) => {
      const request = await tx.platformRunEvent.findUnique({ where: { id: workRef } });
      if (!request) throw new NotFoundException("FULFILLMENT_WORK_NOT_FOUND");
      const run = await tx.platformRun.findUnique({ where: { id: request.runId } });
      if (!run) throw new NotFoundException("FULFILLMENT_RUN_NOT_FOUND");
      const eventId = `semantic_transition_${digest({ workRef, from: fromState.hashes.semanticStateHash, actionId, to: toState.hashes.semanticStateHash })}`;
      const action = fromState.actions.find((candidate) => candidate.actionId === actionId)!;
      const payload = { schemaVersion: "fulfillment-semantic-transition/v1", workRef, actionId, semanticFamily: action.semanticFamily, actionEquivalenceKey: semanticPlanningActionKey(action), fromSemanticStateHash: fromState.hashes.semanticStateHash, toSemanticStateHash: toState.hashes.semanticStateHash, outcome: raw.outcome };
      const existing = await tx.platformRunEvent.findUnique({ where: { id: eventId } });
      if (existing) {
        const { actionEquivalenceKey: _newField, ...legacyPayload } = payload;
        if (contentHash(existing.payload) !== contentHash(payload) && contentHash(existing.payload) !== contentHash(legacyPayload)) throw new ConflictException("SEMANTIC_TRANSITION_IDEMPOTENCY_CONFLICT");
        return { eventId, recorded: false } as const;
      }
      await appendEvent(tx, run, eventId, SEMANTIC_TRANSITION, payload);
      return { eventId, recorded: true } as const;
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
  }

  async authorizeCaptchaReveal(rawWorkRef: string, rawWorkerId: unknown, rawState: unknown) {
    const workRef = boundedOpaque(rawWorkRef, "workRef");
    const workerId = boundedOpaque(rawWorkerId, "workerId");
    const state = parseCanonicalStructuredPageState(rawState);
    if (!state.blockers.some((blocker) => blocker.code === "CAPTCHA")) throw new ConflictException("CAPTCHA_NOT_CURRENT");
    await this.planningContext(workRef, workerId, state);
    const lifecycle = await this.captchaLifecycleScope(workRef);
    return this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${lifecycle.lockKey}))`);
      const request = await tx.platformRunEvent.findUnique({ where: { id: workRef } });
      const run = request ? await tx.platformRun.findUnique({ where: { id: request.runId } }) : null;
      const work = request ? parseWork(request.payload) : null;
      const attempt = run ? await tx.placementConveyorAttempt.findUnique({ where: { platformRunId: run.id }, include: {
        conveyor: { select: { policy: true, status: true, projectRunId: true } },
        adapterVersion: { include: {
          adapter: { select: { id: true, type: true, status: true } },
          bindings: { select: { domain: true, adapterId: true, adapterVersionId: true } },
          vnextApproval: true,
        } },
      } }) : null;
      if (!request || !run || !work || !attempt || run.id !== lifecycle.runId || work.fulfillmentRef !== lifecycle.fulfillmentRef) throw new ConflictException("CAPTCHA_REVEAL_CONTEXT_INVALID");
      const claim = await latestWorkClaim(tx, run.id, workRef);
      if (!claim || !claimMatchesFence(claim, work, workerId, attempt, this.now(), ["RUNNING"])) throw new ConflictException("CAPTCHA_CLAIM_STALE");
      const policy = record(attempt.conveyor.policy);
      if (policy.allowedEffects === "READONLY" || policy.executionScope === "READONLY" || !Number.isSafeInteger(Number(policy.captchaSolves)) || Number(policy.captchaSolves) < 1) {
        throw new ConflictException("CAPTCHA_POLICY_BLOCKED");
      }
      const limit = Number(policy.captchaSolves);
      const priorAuthorizations = await tx.platformRunEvent.findMany({
        where: { runId: run.id, eventType: CAPTCHA_AUTHORIZED },
        orderBy: { sequence: "desc" },
      });
      const authorizedArtifactRefs = new Set<string>();
      let budgetRevealRef: string | null = null;
      let dispatchedSolves = 0;
      for (const event of priorAuthorizations) {
        let authorization: ReturnType<typeof captchaAuthorizationHistoryPayload>;
        try { authorization = captchaAuthorizationHistoryPayload(event.payload, event.id); }
        catch {
          return Object.freeze({
            authorized: false as const,
            dispatch: "RECONCILIATION_REQUIRED" as const,
            authorizationRef: event.id,
            revealRef: event.id,
          });
        }
        if (authorization.fulfillmentRef !== work.fulfillmentRef) {
          return Object.freeze({
            authorized: false as const,
            dispatch: "RECONCILIATION_REQUIRED" as const,
            authorizationRef: event.id,
            revealRef: event.id,
          });
        }
        if ("artifactRef" in authorization && typeof authorization.artifactRef === "string") {
          authorizedArtifactRefs.add(authorization.artifactRef);
        }
        const settlementEvent = await tx.platformRunEvent.findUnique({
          where: { id: `captcha_settled_${digest({ authorizationRef: event.id })}` },
        });
        if (!settlementEvent) {
          const artifactRef = "artifactRef" in authorization && typeof authorization.artifactRef === "string"
            ? authorization.artifactRef
            : null;
          const artifactEvent = artifactRef
            ? await tx.platformRunEvent.findUnique({ where: { id: artifactRef } })
            : null;
          let revealRef = event.id;
          let hydrationRef: string | null = null;
          let hydrationTriggerBindingHash: string | null = null;
          let readyArtifact: ReturnType<typeof captchaRevealSettlementPayload> | null = null;
          let revealAuthority: ReturnType<typeof captchaRevealAuthorizationPayload> | null = null;
          if (artifactEvent?.runId === run.id && artifactEvent.eventType === CAPTCHA_REVEAL_SETTLED) {
            try {
              readyArtifact = captchaRevealSettlementPayload(artifactEvent.payload, artifactEvent.id);
              revealRef = readyArtifact.revealRef;
              const revealEvent = await tx.platformRunEvent.findUnique({ where: { id: revealRef } });
              if (revealEvent?.runId === run.id && revealEvent.eventType === CAPTCHA_REVEAL_AUTHORIZED) {
                revealAuthority = captchaRevealAuthorizationPayload(revealEvent.payload, revealEvent.id);
              }
            }
            catch { /* The authorization remains unresolved and is reconciled below. */ }
            const hydrationEvent = await tx.platformRunEvent.findUnique({
              where: { id: `captcha_hydration_dispatched_${digest({ revealRef })}` },
            });
            if (hydrationEvent?.runId === run.id && hydrationEvent.eventType === CAPTCHA_HYDRATION_DISPATCHED) {
              try {
                const hydration = captchaHydrationDispatchPayload(hydrationEvent.payload, hydrationEvent.id);
                if ((hydration.schemaVersion === "fulfillment-captcha-hydration-dispatch/v2"
                  || hydration.schemaVersion === "fulfillment-captcha-hydration-dispatch/v3")
                  && hydration.revealRef === revealRef && hydration.workRef === authorization.workRef
                  && hydration.fulfillmentRef === authorization.fulfillmentRef) {
                  hydrationRef = hydrationEvent.id;
                  hydrationTriggerBindingHash = hydration.schemaVersion === "fulfillment-captcha-hydration-dispatch/v3"
                    ? hydration.triggerBindingHash
                    : null;
                }
              } catch { /* The authorization remains unresolved and is reconciled below. */ }
            }
          }
          let taskNotCreated = false;
          if ("provider" in authorization) {
            const checkpointEvent = await tx.platformRunEvent.findUnique({
              where: { id: `captcha_provider_checkpoint_${digest({ authorizationRef: event.id, phase: "TASK_NOT_CREATED" })}` },
            });
            if (checkpointEvent?.runId === run.id && checkpointEvent.eventType === CAPTCHA_PROVIDER_CHECKPOINT) {
              try {
                const checkpoint = captchaProviderCheckpointPayload(checkpointEvent.payload, checkpointEvent.id);
                taskNotCreated = checkpoint.authorizationRef === event.id
                  && checkpoint.workRef === authorization.workRef
                  && checkpoint.fulfillmentRef === work.fulfillmentRef
                  && checkpoint.workerId === authorization.workerId
                  && checkpoint.provider === authorization.provider
                  && checkpoint.ordinal === authorization.ordinal
                  && checkpoint.phase === "TASK_NOT_CREATED";
              } catch { taskNotCreated = false; }
            }
          }
          const safeAuthorizationReplay = "workerId" in authorization
            && authorization.workRef === workRef
            && authorization.workerId === workerId
            && revealAuthority?.semanticStateHash === state.hashes.semanticStateHash;
          if (taskNotCreated && authorization.workRef !== workRef
            && readyArtifact?.outcome === "ARTIFACT_READY" && readyArtifact.artifact
            && readyArtifact.workRef === authorization.workRef
            && readyArtifact.fulfillmentRef === authorization.fulfillmentRef
            && revealAuthority?.workRef === authorization.workRef
            && revealAuthority.fulfillmentRef === authorization.fulfillmentRef
            && "workerId" in authorization && revealAuthority.workerId === authorization.workerId) {
            continue;
          }
          if (readyArtifact?.outcome === "ARTIFACT_READY" && readyArtifact.artifact
            && authorization.workRef === workRef
            && (safeAuthorizationReplay || taskNotCreated)) {
            return Object.freeze({
              authorized: false as const,
              dispatch: "ARTIFACT_READY" as const,
              revealRef,
              artifactRef: readyArtifact.artifactRef,
              artifact: readyArtifact.artifact,
              ...(hydrationRef ? { hydrationRef } : {}),
              ...(hydrationTriggerBindingHash ? { triggerBindingHash: hydrationTriggerBindingHash } : {}),
            });
          }
          return Object.freeze({
            authorized: false as const,
            dispatch: "RECONCILIATION_REQUIRED" as const,
            authorizationRef: event.id,
            revealRef,
            ...(hydrationRef ? { hydrationRef } : {}),
          });
        }
        let settlement: ReturnType<typeof captchaSettlementPayload>;
        try { settlement = captchaSettlementPayload(settlementEvent.payload); }
        catch {
          return Object.freeze({
            authorized: false as const,
            dispatch: "RECONCILIATION_REQUIRED" as const,
            authorizationRef: event.id,
            revealRef: event.id,
          });
        }
        if (settlementEvent.runId !== run.id
          || settlement.authorizationRef !== event.id
          || settlement.workRef !== authorization.workRef
          || settlement.fulfillmentRef !== work.fulfillmentRef
          || "provider" in authorization && settlement.provider !== authorization.provider
          || settlement.ordinal !== authorization.ordinal
          || "artifactRef" in authorization && settlement.artifactRef !== null && settlement.artifactRef !== authorization.artifactRef
          || !(await exactCurrentCaptchaSettlementEvidence(tx, run.id, event, authorization, settlementEvent, settlement))) {
          return Object.freeze({
            authorized: false as const,
            dispatch: "RECONCILIATION_REQUIRED" as const,
            authorizationRef: event.id,
            revealRef: event.id,
          });
        }
        if (settlement.outcome === "DISPATCH_AMBIGUOUS") {
          return Object.freeze({
            authorized: false as const,
            dispatch: "RECONCILIATION_REQUIRED" as const,
            authorizationRef: event.id,
            revealRef: event.id,
          });
        }
        if (!budgetRevealRef && "artifactRef" in authorization && typeof authorization.artifactRef === "string") {
          const artifactEvent = await tx.platformRunEvent.findUnique({ where: { id: authorization.artifactRef } });
          if (artifactEvent?.runId === run.id && artifactEvent.eventType === CAPTCHA_REVEAL_SETTLED) {
            try {
              const artifact = captchaRevealSettlementPayload(artifactEvent.payload, artifactEvent.id);
              if (artifact.workRef === authorization.workRef && artifact.fulfillmentRef === work.fulfillmentRef) {
                budgetRevealRef = artifact.revealRef;
              }
            } catch { /* Exact settlement validation above remains canonical. */ }
          }
        }
        if (settlement.outcome === "SOLVED" || settlement.outcome === "REJECTED") dispatchedSolves += 1;
      }
      if (dispatchedSolves >= limit) {
        return Object.freeze({
          authorized: false as const,
          dispatch: "BUDGET_EXHAUSTED" as const,
          revealRef: budgetRevealRef ?? priorAuthorizations[0]?.id ?? workRef,
        });
      }
      const priorReveals = await tx.platformRunEvent.findMany({
        where: { runId: run.id, eventType: CAPTCHA_REVEAL_AUTHORIZED },
        orderBy: { sequence: "desc" },
      });
      for (const event of priorReveals) {
        let reveal: ReturnType<typeof captchaRevealAuthorizationPayload>;
        try { reveal = captchaRevealAuthorizationPayload(event.payload, event.id); }
        catch {
          return Object.freeze({ authorized: false as const, dispatch: "RECONCILIATION_REQUIRED" as const, revealRef: event.id });
        }
        if (reveal.workRef !== workRef || reveal.fulfillmentRef !== work.fulfillmentRef) continue;
        const settlementEvent = await tx.platformRunEvent.findUnique({
          where: { id: `captcha_reveal_settled_${digest({ revealRef: event.id })}` },
        });
        if (!settlementEvent) {
          if (reveal.semanticStateHash !== state.hashes.semanticStateHash) {
            return Object.freeze({ authorized: false as const, dispatch: "RECONCILIATION_REQUIRED" as const, revealRef: event.id });
          }
          continue;
        }
        let settlement: ReturnType<typeof captchaRevealSettlementPayload>;
        try { settlement = captchaRevealSettlementPayload(settlementEvent.payload, settlementEvent.id); }
        catch {
          return Object.freeze({ authorized: false as const, dispatch: "RECONCILIATION_REQUIRED" as const, revealRef: event.id });
        }
        if (settlementEvent.runId !== run.id || settlement.revealRef !== event.id
          || settlement.workRef !== workRef || settlement.fulfillmentRef !== work.fulfillmentRef) {
          return Object.freeze({ authorized: false as const, dispatch: "RECONCILIATION_REQUIRED" as const, revealRef: event.id });
        }
        if (settlement.outcome === "DISPATCH_AMBIGUOUS") {
          return Object.freeze({ authorized: false as const, dispatch: "RECONCILIATION_REQUIRED" as const, revealRef: event.id });
        }
        if (settlement.outcome === "ARTIFACT_READY" && settlement.artifact
          && !authorizedArtifactRefs.has(settlement.artifactRef)) {
          const hydrationEvent = await tx.platformRunEvent.findUnique({
            where: { id: `captcha_hydration_dispatched_${digest({ revealRef: event.id })}` },
          });
          let triggerBindingHash: string | null = null;
          if (hydrationEvent) {
            try {
              const hydration = captchaHydrationDispatchPayload(hydrationEvent.payload, hydrationEvent.id);
              if (hydrationEvent.runId !== run.id || hydrationEvent.eventType !== CAPTCHA_HYDRATION_DISPATCHED
                || hydration.workRef !== workRef
                || hydration.fulfillmentRef !== work.fulfillmentRef) {
                return Object.freeze({ authorized: false as const, dispatch: "RECONCILIATION_REQUIRED" as const, revealRef: event.id });
              }
              if ("revealRef" in hydration && hydration.revealRef !== event.id) {
                return Object.freeze({ authorized: false as const, dispatch: "RECONCILIATION_REQUIRED" as const, revealRef: event.id });
              }
              triggerBindingHash = hydration.schemaVersion === "fulfillment-captcha-hydration-dispatch/v3"
                ? hydration.triggerBindingHash
                : null;
            } catch {
              return Object.freeze({ authorized: false as const, dispatch: "RECONCILIATION_REQUIRED" as const, revealRef: event.id });
            }
          }
          return Object.freeze({
            authorized: false as const,
            dispatch: "ARTIFACT_READY" as const,
            revealRef: event.id,
            artifactRef: settlement.artifactRef,
            artifact: settlement.artifact,
            ...(triggerBindingHash ? { triggerBindingHash } : {}),
          });
        }
      }
      const priorHydrations = await tx.platformRunEvent.findMany({
        where: { runId: run.id, eventType: CAPTCHA_HYDRATION_DISPATCHED },
        orderBy: { sequence: "desc" },
      });
      for (const event of priorHydrations) {
        let hydration: ReturnType<typeof captchaHydrationDispatchPayload>;
        try { hydration = captchaHydrationDispatchPayload(event.payload, event.id); }
        catch {
          return Object.freeze({
            authorized: false as const,
            dispatch: "RECONCILIATION_REQUIRED" as const,
            revealRef: event.id,
            hydrationRef: event.id,
          });
        }
        if (hydration.fulfillmentRef !== work.fulfillmentRef) {
          return Object.freeze({
            authorized: false as const,
            dispatch: "RECONCILIATION_REQUIRED" as const,
            revealRef: "revealRef" in hydration ? hydration.revealRef : hydration.authorizationRef,
            hydrationRef: hydration.hydrationRef,
          });
        }
        {
          const hydrationSettlementEvent = await tx.platformRunEvent.findUnique({
            where: { id: `captcha_hydration_settled_${digest({ hydrationRef: hydration.hydrationRef })}` },
          });
          const revealBasedHydration = "revealRef" in hydration;
          const legacyHydration = hydration.schemaVersion === "fulfillment-captcha-hydration-dispatch/v1" ? hydration : null;
          const reconciliationRevealRef = "revealRef" in hydration
            ? hydration.revealRef
            : hydration.authorizationRef;
          const revealRef = "revealRef" in hydration ? hydration.revealRef : null;
          const revealSettlementEvent = revealRef ? await tx.platformRunEvent.findUnique({
            where: { id: `captcha_reveal_settled_${digest({ revealRef })}` },
          }) : null;
          const hydrationSettlement = hydrationSettlementEvent?.eventType === CAPTCHA_HYDRATION_SETTLED
            ? record(hydrationSettlementEvent.payload)
            : {};
          let revealSettlement: ReturnType<typeof captchaRevealSettlementPayload> | null = null;
          if (revealSettlementEvent?.eventType === CAPTCHA_REVEAL_SETTLED) {
            try { revealSettlement = captchaRevealSettlementPayload(revealSettlementEvent.payload, revealSettlementEvent.id); }
            catch { revealSettlement = null; }
          }
          const expectedSettlementSchema = hydration.schemaVersion === "fulfillment-captcha-hydration-dispatch/v3"
            ? "fulfillment-captcha-hydration-settlement/v3"
            : hydration.schemaVersion === "fulfillment-captcha-hydration-dispatch/v2"
              ? "fulfillment-captcha-hydration-settlement/v2"
              : "fulfillment-captcha-hydration-settlement/v1";
          const hydrationTriggerBindingHash = hydration.schemaVersion === "fulfillment-captcha-hydration-dispatch/v3"
            ? hydration.triggerBindingHash
            : hydration.captchaBindingHash;
          const settlementTriggerBindingHash = hydrationSettlement.schemaVersion === "fulfillment-captcha-hydration-settlement/v3"
            ? hydrationSettlement.triggerBindingHash
            : hydrationSettlement.captchaBindingHash;
          const hydrationKnown = hydrationSettlementEvent?.runId === run.id
            && hydrationSettlement.schemaVersion === expectedSettlementSchema
            && hydrationSettlement.hydrationRef === hydration.hydrationRef
            && (revealBasedHydration
              ? hydrationSettlement.revealRef === revealRef
              : hydrationSettlement.authorizationRef === legacyHydration?.authorizationRef)
            && hydrationSettlement.workRef === hydration.workRef
            && hydrationSettlement.fulfillmentRef === hydration.fulfillmentRef
            && settlementTriggerBindingHash === hydrationTriggerBindingHash
            && hydrationSettlement.requestFingerprint === hydration.requestFingerprint
            && hydrationSettlement.requestDigest === hydration.requestDigest
            && (hydrationSettlement.sessionCookie ?? null) === (hydration.sessionCookie ?? null)
            && (revealBasedHydration
              ? ["ARTIFACT_PROVEN", "GRID_PROVEN", "NO_GRID", "RESPONSE_REJECTED"].includes(String(hydrationSettlement.outcome))
              : ["GRID_PROVEN", "NO_GRID", "RESPONSE_REJECTED"].includes(String(hydrationSettlement.outcome)));
          let lifecycleSettled = revealBasedHydration && hydrationKnown
            && revealSettlement?.workRef === hydration.workRef
            && revealSettlement.fulfillmentRef === work.fulfillmentRef
            && revealSettlement.revealRef === revealRef
            && ["NO_ARTIFACT", "UNSUPPORTED"].includes(revealSettlement.outcome);
          if (legacyHydration && hydrationKnown) {
            const solverAuthorization = await tx.platformRunEvent.findUnique({ where: { id: legacyHydration.authorizationRef } });
            const solverSettlement = solverAuthorization ? await tx.platformRunEvent.findUnique({
              where: { id: `captcha_settled_${digest({ authorizationRef: legacyHydration.authorizationRef })}` },
            }) : null;
            let authorization: ReturnType<typeof captchaAuthorizationHistoryPayload> | null = null;
            let settlement: ReturnType<typeof captchaSettlementPayload> | null = null;
            try {
              authorization = solverAuthorization ? captchaAuthorizationHistoryPayload(solverAuthorization.payload, solverAuthorization.id) : null;
              settlement = solverSettlement ? captchaSettlementPayload(solverSettlement.payload) : null;
            } catch { /* Invalid legacy correlation remains unresolved. */ }
            const rawSolverSettlement = solverSettlement ? record(solverSettlement.payload) : null;
            if (solverAuthorization && solverSettlement && authorization && settlement && rawSolverSettlement && hydrationSettlementEvent) {
              lifecycleSettled = solverAuthorization.runId === run.id && solverAuthorization.eventType === CAPTCHA_AUTHORIZED
                && solverSettlement.runId === run.id && solverSettlement.eventType === CAPTCHA_SETTLED
                && authorization.workRef === legacyHydration.workRef && authorization.fulfillmentRef === legacyHydration.fulfillmentRef
                && "workerId" in authorization && authorization.workerId === legacyHydration.workerId
                && "captchaKind" in authorization && authorization.captchaKind === legacyHydration.captchaKind
                && "captchaBindingHash" in authorization && authorization.captchaBindingHash === legacyHydration.captchaBindingHash
                && (!("captchaHydrationRequestFingerprint" in authorization)
                  || authorization.captchaHydrationRequestFingerprint === legacyHydration.requestFingerprint)
                && settlement.authorizationRef === legacyHydration.authorizationRef
                && settlement.workRef === legacyHydration.workRef && settlement.fulfillmentRef === legacyHydration.fulfillmentRef
                && "provider" in authorization && settlement.provider === authorization.provider
                && settlement.ordinal === authorization.ordinal
                && rawSolverSettlement.captchaKind === legacyHydration.captchaKind
                && rawSolverSettlement.captchaBindingHash === legacyHydration.captchaBindingHash
                && Number(solverAuthorization.sequence) < Number(event.sequence)
                && Number(event.sequence) < Number(hydrationSettlementEvent.sequence)
                && Number(hydrationSettlementEvent.sequence) < Number(solverSettlement.sequence)
                && ["SOLVED", "REJECTED", "NOT_DISPATCHED"].includes(settlement.outcome)
                && await exactCurrentCaptchaSettlementEvidence(
                  tx,
                  run.id,
                  solverAuthorization,
                  authorization,
                  solverSettlement,
                  settlement,
                );
            }
          }
          if (hydrationKnown && revealSettlement?.outcome === "ARTIFACT_READY" && revealSettlement.artifact) {
            const solverAuthorization = await tx.platformRunEvent.findFirst({
              where: { runId: run.id, eventType: CAPTCHA_AUTHORIZED, payload: { path: ["artifactRef"], equals: revealSettlement.artifactRef } },
              orderBy: { sequence: "desc" },
            });
            if (!solverAuthorization) {
              if (hydration.workRef === workRef) {
                return Object.freeze({
                  authorized: false as const,
                  dispatch: "ARTIFACT_READY" as const,
                  revealRef: revealSettlement.revealRef,
                  artifactRef: revealSettlement.artifactRef,
                  artifact: revealSettlement.artifact,
                  ...(hydration.schemaVersion === "fulfillment-captcha-hydration-dispatch/v3"
                    ? { triggerBindingHash: hydration.triggerBindingHash }
                    : {}),
                });
              }
            }
            if (solverAuthorization) {
              const solverSettlement = await tx.platformRunEvent.findUnique({
                where: { id: `captcha_settled_${digest({ authorizationRef: solverAuthorization.id })}` },
              });
              let authorization: ReturnType<typeof captchaAuthorizationHistoryPayload> | null = null;
              let settlement: ReturnType<typeof captchaSettlementPayload> | null = null;
              try {
                authorization = captchaAuthorizationHistoryPayload(solverAuthorization.payload, solverAuthorization.id);
                settlement = solverSettlement ? captchaSettlementPayload(solverSettlement.payload) : null;
              } catch { /* Invalid correlation remains unresolved. */ }
              const exactSolverSettlement = Boolean(solverSettlement && authorization && settlement)
                && await exactCurrentCaptchaSettlementEvidence(tx, run.id, solverAuthorization, authorization!, solverSettlement!, settlement!);
              lifecycleSettled = Boolean(solverSettlement)
                && solverSettlement?.runId === run.id
                && solverSettlement.eventType === CAPTCHA_SETTLED
                && authorization?.workRef === hydration.workRef
                && authorization.fulfillmentRef === work.fulfillmentRef
                && "artifactRef" in authorization && authorization.artifactRef === revealSettlement.artifactRef
                && settlement?.authorizationRef === solverAuthorization.id
                && settlement.workRef === hydration.workRef
                && settlement.fulfillmentRef === work.fulfillmentRef
                && settlement.ordinal === authorization.ordinal
                && (settlement.artifactRef === null || settlement.artifactRef === revealSettlement.artifactRef)
                && ["SOLVED", "REJECTED", "NOT_DISPATCHED"].includes(settlement.outcome)
                && exactSolverSettlement;
            }
          }
          // A crashed browser process can leave the reveal open after the
          // durable hydration proof has already established NO_GRID. That
          // proof is pre-provider and exact, so a reclaimed worker may only
          // settle this same reveal as NO_ARTIFACT; it must not reveal again.
          const recoverableNoArtifactReplay = revealBasedHydration
            && hydration.workRef === workRef
            && hydrationSettlement.outcome === "NO_GRID"
            && (revealSettlementEvent === null
              || revealSettlement?.outcome === "NO_ARTIFACT");
          if (hydrationKnown && recoverableNoArtifactReplay && revealRef) {
            return Object.freeze({
              authorized: false as const,
              dispatch: "NO_ARTIFACT_REPLAY" as const,
              revealRef,
              hydrationRef: hydration.hydrationRef,
            });
          }
          if (lifecycleSettled) continue;
          // The durable event is written before route.fetch(). Across a crash
          // we cannot distinguish "permission returned" from "POST sent".
          // A second reveal would therefore risk duplicating an external
          // mutation; stop at the explicit reconciliation boundary instead.
          return Object.freeze({
            authorized: false as const,
            dispatch: "RECONCILIATION_REQUIRED" as const,
            revealRef: reconciliationRevealRef,
            hydrationRef: hydration.hydrationRef,
          });
        }
      }
      // The reveal identity must survive worker-process replacement. A worker
      // UUID in this key let a reclaimed job authorize the same external POST
      // again after a crash.
      const revealRef = `captcha_reveal_authorized_${digest({ fulfillmentRef: work.fulfillmentRef, workRef, semanticStateHash: state.hashes.semanticStateHash })}`;
      const callbackToken = this.config?.get<string>("WORKER_CALLBACK_TOKEN")?.trim();
      const recoverableNonce = callbackToken
        ? captchaRevealBindingNonce(callbackToken, revealRef)
        : null;
      let existing = await tx.platformRunEvent.findUnique({ where: { id: revealRef } });
      if (!existing) {
        // Transition guard for v1 reveal ids that included workerId. Never
        // create a new authority beside an unresolved legacy authority.
        existing = priorReveals.find((event) => {
          try {
            const prior = captchaRevealAuthorizationPayload(event.payload, event.id);
            return prior.workRef === workRef
              && prior.fulfillmentRef === work.fulfillmentRef
              && prior.semanticStateHash === state.hashes.semanticStateHash;
          } catch {
            return false;
          }
        }) ?? null;
      }
      if (existing) {
        const replay = captchaRevealAuthorizationPayload(existing.payload, existing.id);
        const [hydration, settlement] = await Promise.all([
          tx.platformRunEvent.findUnique({ where: { id: `captcha_hydration_dispatched_${digest({ revealRef: existing.id })}` } }),
          tx.platformRunEvent.findUnique({ where: { id: `captcha_reveal_settled_${digest({ revealRef: existing.id })}` } }),
        ]);
        const nonceHash = recoverableNonce
          ? `sha256:${createHash("sha256").update(recoverableNonce).digest("hex")}`
          : null;
        const safePreDispatchContinuation = existing.id === revealRef
          && !hydration
          && !settlement
          && nonceHash === replay.hydrationBindingNonceHash;
        let replayTriggerBindingHash: string | null = null;
        if (hydration) {
          try {
            const dispatched = captchaHydrationDispatchPayload(hydration.payload, hydration.id);
            if (hydration.runId !== run.id || hydration.eventType !== CAPTCHA_HYDRATION_DISPATCHED) {
              throw new Error("invalid hydration replay");
            }
            if (dispatched.schemaVersion === "fulfillment-captcha-hydration-dispatch/v2"
              || dispatched.schemaVersion === "fulfillment-captcha-hydration-dispatch/v3") {
              if (dispatched.revealRef !== existing.id || dispatched.workRef !== workRef
                || dispatched.fulfillmentRef !== work.fulfillmentRef) {
                throw new Error("invalid reveal hydration replay");
              }
              replayTriggerBindingHash = dispatched.schemaVersion === "fulfillment-captcha-hydration-dispatch/v3"
                ? dispatched.triggerBindingHash
                : null;
            }
          } catch {
            return Object.freeze({
              authorized: false as const,
              dispatch: "RECONCILIATION_REQUIRED" as const,
              revealRef: existing.id,
            });
          }
        }
        if (settlement?.eventType === CAPTCHA_REVEAL_SETTLED) {
          let settled: ReturnType<typeof captchaRevealSettlementPayload> | null = null;
          try { settled = captchaRevealSettlementPayload(settlement.payload, settlement.id); }
          catch { /* A malformed durable settlement must not be replayed. */ }
          if (settled?.workRef === workRef && settled.fulfillmentRef === work.fulfillmentRef
            && settled.revealRef === existing.id && settled.outcome === "ARTIFACT_READY" && settled.artifact) {
            return Object.freeze({
              authorized: false as const,
              dispatch: "ARTIFACT_READY" as const,
              revealRef: existing.id,
              artifactRef: settlement.id,
              artifact: settled.artifact,
              ...(replayTriggerBindingHash ? { triggerBindingHash: replayTriggerBindingHash } : {}),
            });
          }
          return Object.freeze({
            authorized: false as const,
            dispatch: "RECONCILIATION_REQUIRED" as const,
            revealRef: existing.id,
          });
        }
        return Object.freeze({
          ...replay,
          dispatch: "REPLAY" as const,
          ...(safePreDispatchContinuation ? { hydrationBindingNonce: recoverableNonce! } : {}),
        });
      }
      const hydrationBindingNonce = recoverableNonce ?? `nonce:${randomBytes(32).toString("hex")}` as const;
      const payload = {
        schemaVersion: "fulfillment-captcha-reveal-authorization/v1",
        fulfillmentRef: work.fulfillmentRef,
        workRef,
        workerId,
        observationId: state.observationId,
        semanticStateHash: state.hashes.semanticStateHash,
        hydrationBindingNonceHash: `sha256:${createHash("sha256").update(hydrationBindingNonce).digest("hex")}`,
      } as const;
      await appendEvent(tx, run, revealRef, CAPTCHA_REVEAL_AUTHORIZED, payload);
      return Object.freeze({ authorized: true as const, revealRef, dispatch: "CREATED" as const, hydrationBindingNonce, ...payload });
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
  }

  async settleCaptchaReveal(rawWorkRef: string, rawWorkerId: unknown, rawInput: unknown) {
    const workRef = boundedOpaque(rawWorkRef, "workRef");
    const input = captchaRevealSettlementInput(rawWorkerId, rawInput);
    const lifecycle = await this.captchaLifecycleScope(workRef);
    return this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${lifecycle.lockKey}))`);
      const reveal = await tx.platformRunEvent.findUnique({ where: { id: input.revealRef } });
      if (!reveal || reveal.eventType !== CAPTCHA_REVEAL_AUTHORIZED) throw new ConflictException("CAPTCHA_REVEAL_AUTHORIZATION_NOT_FOUND");
      const authorized = captchaRevealAuthorizationPayload(reveal.payload, reveal.id);
      const request = await tx.platformRunEvent.findUnique({ where: { id: workRef } });
      const run = request ? await tx.platformRun.findUnique({ where: { id: request.runId } }) : null;
      const work = request ? parseWork(request.payload) : null;
      const attempt = run ? await tx.placementConveyorAttempt.findUnique({
        where: { platformRunId: run.id },
        include: { conveyor: { select: { policy: true, status: true, projectRunId: true } } },
      }) : null;
      const claim = run ? await latestWorkClaim(tx, run.id, workRef) : null;
      if (!request || !run || !work || !attempt || run.id !== lifecycle.runId || work.fulfillmentRef !== lifecycle.fulfillmentRef || reveal.runId !== run.id
        || authorized.workRef !== workRef || authorized.fulfillmentRef !== work.fulfillmentRef
        || !claim || !claimMatchesFence(claim, work, input.workerId, attempt, this.now(), ["RUNNING"])) {
        throw new ConflictException("CAPTCHA_REVEAL_SCOPE_INVALID");
      }
      let hydration: ReturnType<typeof captchaHydrationDispatchPayload> | null = null;
      if (input.hydrationRef) {
        const event = await tx.platformRunEvent.findUnique({ where: { id: input.hydrationRef } });
        hydration = event?.eventType === CAPTCHA_HYDRATION_DISPATCHED ? captchaHydrationDispatchPayload(event.payload, event.id) : null;
        const hydrationAuthorityRef = hydration
          ? "revealRef" in hydration ? hydration.revealRef : hydration.authorizationRef
          : null;
        if (!hydration || hydrationAuthorityRef !== input.revealRef || hydration.workRef !== workRef) {
          throw new ConflictException("CAPTCHA_REVEAL_HYDRATION_SCOPE_INVALID");
        }
        if (input.outcome === "ARTIFACT_READY" || input.diagnosticDetails
          || input.outcome === "NO_ARTIFACT") {
          const settled = await tx.platformRunEvent.findUnique({
            where: { id: `captcha_hydration_settled_${digest({ hydrationRef: input.hydrationRef })}` },
          });
          const proof = settled?.eventType === CAPTCHA_HYDRATION_SETTLED ? record(settled.payload) : {};
          const expectedSettlementSchema = hydration.schemaVersion === "fulfillment-captcha-hydration-dispatch/v3"
            ? "fulfillment-captcha-hydration-settlement/v3"
            : hydration.schemaVersion === "fulfillment-captcha-hydration-dispatch/v2"
              ? "fulfillment-captcha-hydration-settlement/v2"
              : "fulfillment-captcha-hydration-settlement/v1";
          const hydrationTriggerBindingHash = hydration.schemaVersion === "fulfillment-captcha-hydration-dispatch/v3"
            ? hydration.triggerBindingHash
            : hydration.captchaBindingHash;
          const proofTriggerBindingHash = proof.schemaVersion === "fulfillment-captcha-hydration-settlement/v3"
            ? proof.triggerBindingHash
            : proof.captchaBindingHash;
          if (!settled || settled.runId !== reveal.runId
            || proof.schemaVersion !== expectedSettlementSchema
            || proof.hydrationRef !== input.hydrationRef
            || (hydration.schemaVersion === "fulfillment-captcha-hydration-dispatch/v1"
              ? proof.authorizationRef !== input.revealRef
              : proof.revealRef !== input.revealRef)
            || proof.workRef !== workRef || proof.fulfillmentRef !== authorized.fulfillmentRef
            || proofTriggerBindingHash !== hydrationTriggerBindingHash
            || proof.requestFingerprint !== hydration.requestFingerprint || proof.requestDigest !== hydration.requestDigest
            || (proof.sessionCookie ?? null) !== (hydration.sessionCookie ?? null)
            || (input.outcome === "NO_ARTIFACT" || input.diagnosticDetails
              ? proof.outcome !== "NO_GRID"
              : !["ARTIFACT_PROVEN", "GRID_PROVEN"].includes(String(proof.outcome)))) {
            throw new ConflictException("CAPTCHA_REVEAL_HYDRATION_NOT_SETTLED");
          }
        }
      }
      const eventId = `captcha_reveal_settled_${digest({ revealRef: input.revealRef })}`;
      const settlement = {
        schemaVersion: "fulfillment-captcha-reveal-settlement/v1",
        revealRef: input.revealRef,
        workRef,
        fulfillmentRef: authorized.fulfillmentRef,
        workerId: input.workerId,
        ...(input.hydrationRef ? { hydrationRef: input.hydrationRef } : {}),
        outcome: input.outcome,
        ...(input.diagnosticCode ? { diagnosticCode: input.diagnosticCode } : {}),
        ...(input.diagnosticDetails ? { diagnosticDetails: input.diagnosticDetails } : {}),
        ...(input.artifact ? { artifact: input.artifact } : {}),
      } as const;
      const existing = await tx.platformRunEvent.findUnique({ where: { id: eventId } });
      if (existing) {
        const replay = existing.eventType === CAPTCHA_REVEAL_SETTLED
          ? captchaRevealSettlementPayload(existing.payload, eventId)
          : null;
        if (existing.runId !== reveal.runId || !replay
          || replay.revealRef !== input.revealRef || replay.workRef !== workRef
          || replay.fulfillmentRef !== authorized.fulfillmentRef
          || (replay.hydrationRef ?? null) !== (input.hydrationRef ?? null)
          || replay.outcome !== input.outcome
          || (replay.diagnosticCode ?? null) !== (input.diagnosticCode ?? null)
          || contentHash(replay.diagnosticDetails ?? null) !== contentHash(input.diagnosticDetails ?? null)
          || contentHash(replay.artifact ?? null) !== contentHash(input.artifact ?? null)) {
          throw new ConflictException("CAPTCHA_REVEAL_SETTLEMENT_CONFLICT");
        }
        return Object.freeze({ settled: true as const, replay: true as const, ...(replay.artifact ? { artifactRef: eventId } : {}), ...replay });
      }
      await appendEvent(tx, run, eventId, CAPTCHA_REVEAL_SETTLED, settlement);
      return Object.freeze({ settled: true as const, replay: false as const, ...(input.artifact ? { artifactRef: eventId } : {}), ...settlement });
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
  }

  async authorizeCaptcha(rawWorkRef: string, rawInput: unknown) {
    const workRef = boundedOpaque(rawWorkRef, "workRef");
    const input = captchaSolverAuthorizationInput(rawInput);
    const workerId = input.workerId;
    const state = input.pageState;
    if (!state.blockers.some((blocker) => blocker.code === "CAPTCHA")) throw new ConflictException("CAPTCHA_NOT_CURRENT");
    await this.planningContext(workRef, workerId, state);
    const lifecycle = await this.captchaLifecycleScope(workRef);
    return this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${lifecycle.lockKey}))`);
      const request = await tx.platformRunEvent.findUnique({ where: { id: workRef } });
      const run = request ? await tx.platformRun.findUnique({ where: { id: request.runId } }) : null;
      const work = request ? parseWork(request.payload) : null;
      const attempt = run ? await tx.placementConveyorAttempt.findUnique({ where: { platformRunId: run.id }, include: {
        conveyor: { select: { policy: true, status: true, projectRunId: true } },
        adapterVersion: { include: {
          adapter: { select: { id: true, type: true, status: true } },
          bindings: { select: { domain: true, adapterId: true, adapterVersionId: true } },
          vnextApproval: true,
        } },
      } }) : null;
      const artifactEvent = await tx.platformRunEvent.findUnique({ where: { id: input.artifactRef } });
      if (!request || !run || !work || !attempt || run.id !== lifecycle.runId || work.fulfillmentRef !== lifecycle.fulfillmentRef
        || !artifactEvent || artifactEvent.runId !== run.id || artifactEvent.eventType !== CAPTCHA_REVEAL_SETTLED) {
        throw new ConflictException("CAPTCHA_ARTIFACT_READY_REQUIRED");
      }
      const readyArtifact = captchaRevealSettlementPayload(artifactEvent.payload, artifactEvent.id);
      if (readyArtifact.outcome !== "ARTIFACT_READY" || !readyArtifact.artifact) {
        throw new ConflictException("CAPTCHA_ARTIFACT_READY_REQUIRED");
      }
      const revealEvent = await tx.platformRunEvent.findUnique({ where: { id: readyArtifact.revealRef } });
      if (readyArtifact.workRef !== workRef || readyArtifact.fulfillmentRef !== work.fulfillmentRef
        || !revealEvent || revealEvent.runId !== run.id || revealEvent.eventType !== CAPTCHA_REVEAL_AUTHORIZED) {
        throw new ConflictException("CAPTCHA_AUTHORIZATION_ARTIFACT_MISMATCH");
      }
      const reveal = captchaRevealAuthorizationPayload(revealEvent.payload, revealEvent.id);
      if (reveal.revealRef !== readyArtifact.revealRef || reveal.workRef !== workRef || reveal.fulfillmentRef !== work.fulfillmentRef
        || reveal.semanticStateHash !== state.hashes.semanticStateHash) {
        throw new ConflictException("CAPTCHA_AUTHORIZATION_ARTIFACT_MISMATCH");
      }
      const captchaKind = readyArtifact.artifact.artifactKind;
      const captchaBindingHash = readyArtifact.artifact.bindingHash ?? null;
      const claim = await latestWorkClaim(tx, run.id, workRef);
      if (!claim || !claimMatchesFence(claim, work, workerId, attempt, this.now(), ["RUNNING"])) throw new ConflictException("CAPTCHA_CLAIM_STALE");
      const policy = record(attempt.conveyor.policy);
      if (policy.allowedEffects === "READONLY" || policy.executionScope === "READONLY") throw new ConflictException("CAPTCHA_POLICY_BLOCKED");
      if (["image_grid_click", "recaptcha_click", "visual_click_coordinates"].includes(captchaKind)) {
        await assertCurrentAdvancedCaptchaAuthorityTx(
          tx,
          attempt,
          this.now(),
          this.config?.get<string>("VERIFLOW_BUILD_SHA")?.trim(),
        );
      }
      const limit = Number(policy.captchaSolves);
      const baseEventId = `captcha_authorized_${digest({
        fulfillmentRef: work.fulfillmentRef,
        workRef,
        semanticStateHash: state.hashes.semanticStateHash,
        artifactRef: input.artifactRef,
      })}`;
      const priorAuthorizations = await tx.platformRunEvent.findMany({ where: { runId: run.id, eventType: CAPTCHA_AUTHORIZED }, orderBy: { sequence: "desc" } });
      for (const priorEvent of priorAuthorizations) {
        const prior = captchaAuthorizationHistoryPayload(priorEvent.payload, priorEvent.id);
        if (prior.schemaVersion === "fulfillment-captcha-authorization/v1") continue;
        const priorSettlement = await tx.platformRunEvent.findUnique({
          where: { id: `captcha_settled_${digest({ authorizationRef: priorEvent.id })}` },
        });
        if (priorSettlement) {
          let settlement: ReturnType<typeof captchaSettlementPayload>;
          try { settlement = captchaSettlementPayload(priorSettlement.payload); }
          catch { throw new ConflictException("CAPTCHA_RECONCILIATION_REQUIRED"); }
          if (priorSettlement.runId !== run.id || priorSettlement.eventType !== CAPTCHA_SETTLED
            || settlement.authorizationRef !== priorEvent.id || settlement.workRef !== prior.workRef
            || settlement.fulfillmentRef !== prior.fulfillmentRef || settlement.provider !== prior.provider
            || settlement.ordinal !== prior.ordinal
            || settlement.artifactRef !== null && settlement.artifactRef !== prior.artifactRef
            || !(await exactCurrentCaptchaSettlementEvidence(tx, run.id, priorEvent, prior, priorSettlement, settlement))) {
            throw new ConflictException("CAPTCHA_RECONCILIATION_REQUIRED");
          }
          continue;
        }
        const taskNotCreatedEvent = await tx.platformRunEvent.findUnique({
          where: { id: `captcha_provider_checkpoint_${digest({ authorizationRef: priorEvent.id, phase: "TASK_NOT_CREATED" })}` },
        });
        if (!taskNotCreatedEvent || taskNotCreatedEvent.runId !== run.id || taskNotCreatedEvent.eventType !== CAPTCHA_PROVIDER_CHECKPOINT) continue;
        const proof = captchaProviderCheckpointPayload(taskNotCreatedEvent.payload, taskNotCreatedEvent.id);
        if (proof.authorizationRef !== priorEvent.id || proof.workRef !== prior.workRef || proof.fulfillmentRef !== prior.fulfillmentRef
          || proof.workerId !== prior.workerId || proof.provider !== prior.provider
          || proof.ordinal !== prior.ordinal || proof.phase !== "TASK_NOT_CREATED") {
          throw new ConflictException("CAPTCHA_PROVIDER_CHECKPOINT_RECONCILIATION_REQUIRED");
        }
        if (!this.budgets) throw new ConflictException("PROVIDER_COST_LEDGER_UNAVAILABLE");
        await this.budgets.releaseTx(tx, { reservationKey: prior.reservationKey, dispatchProvenAbsent: true });
        const recoveredSettlement = {
          schemaVersion: "fulfillment-captcha-settlement/v1",
          authorizationRef: priorEvent.id,
          workRef: prior.workRef,
          fulfillmentRef: prior.fulfillmentRef,
          provider: prior.provider,
          ...(prior.captchaKind ? { captchaKind: prior.captchaKind } : {}),
          ...(prior.captchaBindingHash ? { captchaBindingHash: prior.captchaBindingHash } : {}),
          ...(prior.captchaHydrationRequestFingerprint ? { captchaHydrationRequestFingerprint: prior.captchaHydrationRequestFingerprint } : {}),
          ...(prior.artifactRef ? { artifactRef: prior.artifactRef } : {}),
          ordinal: prior.ordinal,
          outcome: "NOT_DISPATCHED" as const,
          applied: false,
          billedUsd: 0,
          billingBasis: "released_no_dispatch",
        };
        const currentRun = await tx.platformRun.findUnique({ where: { id: run.id } });
        if (!currentRun) throw new ConflictException("CAPTCHA_AUTHORIZATION_CONTEXT_INVALID");
        await appendEvent(tx, currentRun, `captcha_settled_${digest({ authorizationRef: priorEvent.id })}`, CAPTCHA_SETTLED, recoveredSettlement);
        if (prior.workRef !== workRef) continue;
        return Object.freeze({ ...prior, dispatch: "REPLAY" as const, providerDispatchProof: "TASK_NOT_CREATED" as const, settlementOutcome: "NOT_DISPATCHED" as const });
      }
      const existing = await tx.platformRunEvent.findUnique({ where: { id: baseEventId } });
      let existingSettlementOutcome: "SOLVED" | "DISPATCH_AMBIGUOUS" | "REJECTED" | "NOT_DISPATCHED" | undefined;
      if (existing) {
        const replay = captchaAuthorizationPayload(existing.payload, baseEventId, captchaKind, captchaBindingHash, input.artifactRef);
        const settlement = await tx.platformRunEvent.findUnique({
          where: { id: `captcha_settled_${digest({ authorizationRef: baseEventId })}` },
        });
        let settlementOutcome: "SOLVED" | "DISPATCH_AMBIGUOUS" | "REJECTED" | "NOT_DISPATCHED" | undefined;
        if (settlement) {
          let parsed: ReturnType<typeof captchaSettlementPayload>;
          try { parsed = captchaSettlementPayload(settlement.payload); }
          catch { throw new ConflictException("CAPTCHA_SETTLEMENT_REPLAY_INVALID"); }
          if (settlement.runId !== run.id || settlement.eventType !== CAPTCHA_SETTLED
            || parsed.authorizationRef !== baseEventId || parsed.workRef !== workRef
            || parsed.fulfillmentRef !== work.fulfillmentRef || parsed.provider !== replay.provider
            || parsed.ordinal !== replay.ordinal
            || parsed.artifactRef !== null && parsed.artifactRef !== input.artifactRef
            || !(await exactCurrentCaptchaSettlementEvidence(tx, run.id, existing, replay, settlement, parsed))) {
            throw new ConflictException("CAPTCHA_SETTLEMENT_REPLAY_INVALID");
          }
          settlementOutcome = parsed.outcome;
        }
        if (settlementOutcome !== undefined && !["SOLVED", "DISPATCH_AMBIGUOUS", "REJECTED", "NOT_DISPATCHED"].includes(String(settlementOutcome))) {
          throw new ConflictException("CAPTCHA_SETTLEMENT_REPLAY_INVALID");
        }
        if (settlementOutcome !== "NOT_DISPATCHED" && settlementOutcome !== "REJECTED") {
          let providerDispatchProof: "TASK_NOT_CREATED" | undefined;
          if (!settlement) {
            const taskNotCreatedEvent = await tx.platformRunEvent.findUnique({
              where: { id: `captcha_provider_checkpoint_${digest({ authorizationRef: baseEventId, phase: "TASK_NOT_CREATED" })}` },
            });
            if (taskNotCreatedEvent) {
              if (taskNotCreatedEvent.runId !== run.id || taskNotCreatedEvent.eventType !== CAPTCHA_PROVIDER_CHECKPOINT) {
                throw new ConflictException("CAPTCHA_PROVIDER_CHECKPOINT_RECONCILIATION_REQUIRED");
              }
              const proof = captchaProviderCheckpointPayload(taskNotCreatedEvent.payload, taskNotCreatedEvent.id);
              if (proof.authorizationRef !== baseEventId || proof.workRef !== workRef
                || proof.fulfillmentRef !== work.fulfillmentRef || proof.workerId !== replay.workerId
                || proof.provider !== replay.provider || proof.ordinal !== replay.ordinal || proof.phase !== "TASK_NOT_CREATED") {
                throw new ConflictException("CAPTCHA_PROVIDER_CHECKPOINT_RECONCILIATION_REQUIRED");
              }
              providerDispatchProof = "TASK_NOT_CREATED";

              // A persisted TASK_NOT_CREATED checkpoint belongs to the
              // original authorization, not to whichever worker reclaimed
              // the work. Recover its release on the server so a crashed
              // worker cannot strand the reservation forever. The current
              // claimant was already fenced above; this lock serializes the
              // recovery with late checkpoints and ordinary settlement.
              const concurrentSettlement = await tx.platformRunEvent.findUnique({
                where: { id: `captcha_settled_${digest({ authorizationRef: baseEventId })}` },
              });
              if (concurrentSettlement) {
                let concurrent: ReturnType<typeof captchaSettlementPayload>;
                try { concurrent = captchaSettlementPayload(concurrentSettlement.payload); }
                catch { throw new ConflictException("CAPTCHA_SETTLEMENT_REPLAY_INVALID"); }
                if (concurrentSettlement.runId !== run.id || concurrentSettlement.eventType !== CAPTCHA_SETTLED
                  || concurrent.authorizationRef !== baseEventId || concurrent.workRef !== workRef
                  || concurrent.fulfillmentRef !== work.fulfillmentRef || concurrent.provider !== replay.provider
                  || concurrent.ordinal !== replay.ordinal
                  || concurrent.artifactRef !== null && concurrent.artifactRef !== input.artifactRef
                  || !(await exactCurrentCaptchaSettlementEvidence(tx, run.id, existing, replay, concurrentSettlement, concurrent))) {
                  throw new ConflictException("CAPTCHA_SETTLEMENT_REPLAY_INVALID");
                }
                return Object.freeze({
                  ...replay,
                  dispatch: "REPLAY" as const,
                  ...(concurrent.outcome === "NOT_DISPATCHED" ? { providerDispatchProof } : {}),
                  settlementOutcome: concurrent.outcome,
                });
              }
              if (!this.budgets) throw new ConflictException("PROVIDER_COST_LEDGER_UNAVAILABLE");
              await this.budgets.releaseTx(tx, { reservationKey: replay.reservationKey, dispatchProvenAbsent: true });
              const recoveredSettlement = {
                schemaVersion: "fulfillment-captcha-settlement/v1",
                authorizationRef: baseEventId,
                workRef,
                fulfillmentRef: replay.fulfillmentRef,
                provider: replay.provider,
                ...(replay.captchaKind ? { captchaKind: replay.captchaKind } : {}),
                ...(replay.captchaBindingHash ? { captchaBindingHash: replay.captchaBindingHash } : {}),
                ...(replay.captchaHydrationRequestFingerprint ? { captchaHydrationRequestFingerprint: replay.captchaHydrationRequestFingerprint } : {}),
                ...(replay.artifactRef ? { artifactRef: replay.artifactRef } : {}),
                ordinal: replay.ordinal,
                outcome: "NOT_DISPATCHED" as const,
                applied: false,
                billedUsd: 0,
                billingBasis: "released_no_dispatch",
              };
              const currentRun = await tx.platformRun.findUnique({ where: { id: run.id } });
              if (!currentRun) throw new ConflictException("CAPTCHA_AUTHORIZATION_CONTEXT_INVALID");
              await appendEvent(
                tx,
                currentRun,
                `captcha_settled_${digest({ authorizationRef: baseEventId })}`,
                CAPTCHA_SETTLED,
                recoveredSettlement,
              );
              return Object.freeze({
                ...replay,
                dispatch: "REPLAY" as const,
                providerDispatchProof,
                settlementOutcome: "NOT_DISPATCHED" as const,
              });
            }
          }
          return Object.freeze({
            ...replay,
            dispatch: "REPLAY" as const,
            ...(providerDispatchProof ? { providerDispatchProof } : {}),
            ...(settlementOutcome ? { settlementOutcome: settlementOutcome as "SOLVED" | "DISPATCH_AMBIGUOUS" | "REJECTED" | "NOT_DISPATCHED" } : {}),
          });
        }
        // A NOT_DISPATCHED settlement releases the reservation and proves that
        // no provider request was sent. Permit one fresh authorization so a
        // safe topology correction can proceed without replaying a mutation.
        existingSettlementOutcome = settlementOutcome;
      }
      const [authorizedEvents, settledEvents] = await Promise.all([
        tx.platformRunEvent.findMany({ where: { runId: run.id, eventType: CAPTCHA_AUTHORIZED }, select: { id: true } }),
        tx.platformRunEvent.findMany({ where: { runId: run.id, eventType: CAPTCHA_SETTLED }, select: { payload: true } }),
      ]);
      const used = authorizedEvents.length;
      const settled = settledEvents.length;
      const dispatched = settledEvents.filter((event) => {
        const outcome = asOptionalRecord(event.payload).outcome;
        return outcome === "SOLVED" || outcome === "REJECTED" || outcome === "DISPATCH_AMBIGUOUS";
      }).length;
      const ambiguous = await tx.platformRunEvent.findFirst({ where: { runId: run.id, eventType: CAPTCHA_SETTLED, payload: { path: ["outcome"], equals: "DISPATCH_AMBIGUOUS" } } });
      if (settled < used || ambiguous) throw new ConflictException("CAPTCHA_RECONCILIATION_REQUIRED");
      if (!Number.isSafeInteger(limit) || limit < 1 || dispatched >= limit || used >= limit + 1) throw new ConflictException("CAPTCHA_BUDGET_EXHAUSTED");
      const providerCostForecast = parseProjectRouteCostForecast(policy.providerCostForecast);
      const quote = providerCostForecast?.quotes.find((candidate) => candidate.category === "captcha") ?? null;
      if (!attempt.conveyor.projectRunId || !quote || providerCostForecast?.status !== "READY" || quote.state !== "KNOWN"
        || quote.safeMaximumUsd === null || quote.basis !== "per_solve" || quote.sku !== "captcha-solve"
        || quote.tariffVersion !== "operator-captcha-ceiling-v1"
        || !["capmonster", "capguru", "rucaptcha"].includes(quote.provider)) throw new ConflictException("PROJECT_CAPTCHA_COST_QUOTE_INVALID");
      const provider = selectCaptchaProviderRoute(
        captchaKind,
        configuredCaptchaProviders(this.config),
        quote.provider as CaptchaProvider,
        { recaptchaV3Enterprise: readyArtifact.artifact.enterprise === true, recaptchaApiDomain: readyArtifact.artifact.apiDomain },
      ).primary;
      if (!provider) throw new ConflictException("CAPTCHA_PROVIDER_UNAVAILABLE");
      const routedQuote = provider === quote.provider ? quote : Object.freeze({ ...quote, provider });
      const authorizationOrdinal = used + 1;
      // Keep the persisted solve ordinal within maxSolves even when the
      // bounded safe correction is the extra (non-dispatched) attempt.
      const ordinal = authorizationOrdinal <= limit ? authorizationOrdinal : dispatched + 1;
      const safeMaximumUsd = quotedCaptchaSolveUsd(routedQuote.safeMaximumUsd!, limit, dispatched + 1);
      const boundedRetry = existingSettlementOutcome === "NOT_DISPATCHED" || existingSettlementOutcome === "REJECTED";
      const reservationKey = boundedRetry
        ? `captcha:${work.fulfillmentRef}:${existingSettlementOutcome === "REJECTED" ? "rejected-retry" : "safe-correction"}:${authorizationOrdinal}`
        : `captcha:${work.fulfillmentRef}:${ordinal}`;
      const eventId = boundedRetry
        ? `captcha_authorized_${digest({ baseEventId, authorizationOrdinal })}`
        : baseEventId;
      const reservation = await reserveFulfillmentProviderCostTx(tx, this.budgets, run, attempt, work, routedQuote, "CAPTCHA_SOLVE", reservationKey, {
        // BudgetLedgerEntry has an append-preserving unique ordinal. A safe
        // NOT_DISPATCHED correction must therefore reserve a fresh ledger
        // ordinal even though its logical CAPTCHA solve ordinal remains within
        // the configured domain limit.
        ordinal: authorizationOrdinal,
        amountUsd: safeMaximumUsd,
      });
      if (!reservation || reservation.reservationDisposition !== "CREATED") throw new ConflictException("CAPTCHA_AUTHORIZATION_REPLAY_REQUIRES_RECONCILIATION");
      const payload = {
        schemaVersion: "fulfillment-captcha-authorization/v6",
        fulfillmentRef: work.fulfillmentRef,
        workRef,
        workerId,
        observationId: state.observationId,
        semanticStateHash: state.hashes.semanticStateHash,
        artifactRef: input.artifactRef,
        captchaKind,
        ...(captchaBindingHash ? { captchaBindingHash } : {}),
        ordinal,
        maxSolves: limit,
        provider,
        reservationKey,
        safeMaximumUsd,
      } as const;
      const currentRun = await tx.platformRun.findUnique({ where: { id: run.id } });
      if (!currentRun) throw new ConflictException("CAPTCHA_AUTHORIZATION_CONTEXT_INVALID");
      await appendEvent(tx, currentRun, eventId, CAPTCHA_AUTHORIZED, payload);
      return Object.freeze({ authorized: true as const, authorizationRef: eventId, dispatch: "CREATED" as const, ...payload });
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
  }

  async authorizeCaptchaHydration(rawWorkRef: string, rawWorkerId: unknown, rawInput: unknown) {
    const workRef = boundedOpaque(rawWorkRef, "workRef");
    const input = captchaHydrationInput(rawWorkerId, rawInput);
    const lifecycle = await this.captchaLifecycleScope(workRef);
    return this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${lifecycle.lockKey}))`);
      const [request, reveal, binding] = await Promise.all([
        tx.platformRunEvent.findUnique({ where: { id: workRef } }),
        tx.platformRunEvent.findUnique({ where: { id: input.revealRef } }),
        tx.platformRunEvent.findUnique({ where: { id: input.bindingRef } }),
      ]);
      const run = request ? await tx.platformRun.findUnique({ where: { id: request.runId } }) : null;
      const work = request ? parseWork(request.payload) : null;
      const attempt = run ? await tx.placementConveyorAttempt.findUnique({ where: { platformRunId: run.id }, include: {
        conveyor: { select: { policy: true, status: true, projectRunId: true, targetLinkId: true, targetLink: { select: { projectId: true } } } },
        adapterVersion: { include: {
          adapter: { select: { id: true, type: true, status: true } },
          bindings: { select: { domain: true, adapterId: true, adapterVersionId: true } },
          vnextApproval: true,
        } },
      } }) : null;
      if (!request || !run || !work || !attempt || run.id !== lifecycle.runId || work.fulfillmentRef !== lifecycle.fulfillmentRef
        || !reveal || reveal.runId !== run.id || reveal.eventType !== CAPTCHA_REVEAL_AUTHORIZED
        || !binding || binding.runId !== run.id || binding.eventType !== CAPTCHA_HYDRATION_BOUND) {
        throw new ConflictException("CAPTCHA_HYDRATION_CONTEXT_INVALID");
      }
      if (await tx.platformRunEvent.findUnique({ where: { id: `captcha_reveal_settled_${digest({ revealRef: input.revealRef })}` } })) {
        throw new ConflictException("CAPTCHA_HYDRATION_AFTER_REVEAL_SETTLED");
      }
      const authority = captchaRevealAuthorizationPayload(reveal.payload, reveal.id);
      const bound = captchaHydrationBindingPayload(binding.payload, binding.id);
      const boundTriggerBindingHash = bound.schemaVersion === "fulfillment-captcha-hydration-bind/v3"
        ? bound.triggerBindingHash
        : bound.captchaBindingHash;
      const expectedBindingSchema = input.schemaVersion === "captcha-hydration-authorization/v3"
        ? "fulfillment-captcha-hydration-bind/v3"
        : "fulfillment-captcha-hydration-bind/v2";
      if (authority.workRef !== workRef || authority.fulfillmentRef !== work.fulfillmentRef
        || bound.schemaVersion !== expectedBindingSchema
        || bound.revealRef !== input.revealRef || bound.workRef !== workRef || bound.fulfillmentRef !== work.fulfillmentRef
        || boundTriggerBindingHash !== input.triggerBindingHash
        || bound.requestFingerprint !== input.requestFingerprint || bound.bindingRef !== input.bindingRef
        || (bound.diagnosticProjection.sessionCookie ?? null) !== (input.sessionCookie ?? null)) {
        throw new ConflictException("CAPTCHA_HYDRATION_SCOPE_INVALID");
      }
      const claim = await latestWorkClaim(tx, run.id, workRef);
      const now = this.now();
      if (!claim || !claimMatchesFence(claim, work, input.workerId, attempt, now, ["RUNNING"])) throw new ConflictException("CAPTCHA_CLAIM_STALE");
      const policy = record(attempt.conveyor.policy);
      if (policy.allowedEffects === "READONLY" || policy.executionScope === "READONLY") throw new ConflictException("CAPTCHA_POLICY_BLOCKED");
      await assertCurrentAdvancedCaptchaAuthorityTx(
        tx,
        attempt,
        now,
        this.config?.get<string>("VERIFLOW_BUILD_SHA")?.trim(),
      );
      if (input.sessionCookie) {
        const latest = await tx.platformRunEvent.findFirst({
          where: { runId: run.id, eventType: STATE, payload: { path: ["fulfillmentRef"], equals: work.fulfillmentRef } },
          orderBy: { sequence: "desc" },
        });
        const state = latest ? parseStatePayload(latest.payload, work.fulfillmentRef) : null;
        if (!state || !await captchaFreshRegistrationCookieContext(
          tx, work, state, attempt, policy, now,
          this.config?.get<string>("VERIFLOW_BUILD_SHA")?.trim(),
        )) throw new ConflictException("CAPTCHA_HYDRATION_SESSION_COOKIE_SCOPE_INVALID");
        if (Number(attempt.registrationSubmits ?? 0) !== 0 || Number(attempt.placementWrites ?? 0) !== 0) {
          throw new ConflictException("CAPTCHA_HYDRATION_SESSION_COOKIE_MUTATION_PROGRESS");
        }
      }
      const eventId = `captcha_hydration_dispatched_${digest({ revealRef: input.revealRef })}`;
      const payload = input.schemaVersion === "captcha-hydration-authorization/v3" ? {
        schemaVersion: "fulfillment-captcha-hydration-dispatch/v3" as const,
        revealRef: input.revealRef,
        bindingRef: input.bindingRef,
        workRef,
        fulfillmentRef: work.fulfillmentRef,
        workerId: input.workerId,
        triggerBindingHash: input.triggerBindingHash,
        requestFingerprint: input.requestFingerprint,
        requestDigest: input.requestDigest,
        ...(input.sessionCookie ? { sessionCookie: input.sessionCookie } : {}),
        outcome: "DISPATCHED" as const,
      } : {
        schemaVersion: "fulfillment-captcha-hydration-dispatch/v2" as const,
        revealRef: input.revealRef,
        bindingRef: input.bindingRef,
        workRef,
        fulfillmentRef: work.fulfillmentRef,
        workerId: input.workerId,
        captchaBindingHash: input.captchaBindingHash,
        requestFingerprint: input.requestFingerprint,
        requestDigest: input.requestDigest,
        ...(input.sessionCookie ? { sessionCookie: input.sessionCookie } : {}),
        outcome: "DISPATCHED" as const,
      };
      const existing = await tx.platformRunEvent.findUnique({ where: { id: eventId } });
      if (existing) {
        const replay = captchaHydrationDispatchPayload(existing.payload, existing.id);
        if (replay.schemaVersion !== payload.schemaVersion || contentHash(existing.payload) !== contentHash(payload)) {
          throw new ConflictException("CAPTCHA_HYDRATION_ALREADY_DISPATCHED");
        }
        return Object.freeze({ ...replay, dispatch: "REPLAY" as const });
      }
      await appendEvent(tx, run, eventId, CAPTCHA_HYDRATION_DISPATCHED, payload);
      return Object.freeze({ authorized: true as const, hydrationRef: eventId, dispatch: "CREATED" as const, ...payload });
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
  }
  async bindCaptchaHydration(rawWorkRef: string, rawWorkerId: unknown, rawInput: unknown) {
    const workRef = boundedOpaque(rawWorkRef, "workRef");
    const input = captchaHydrationBindingInput(rawWorkerId, rawInput);
    const callbackToken = this.config?.get<string>("WORKER_CALLBACK_TOKEN")?.trim();
    if (!callbackToken) throw new ConflictException("CAPTCHA_HYDRATION_ATTESTATION_UNAVAILABLE");
    const lifecycle = await this.captchaLifecycleScope(workRef);
    return this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${lifecycle.lockKey}))`);
      const [request, reveal] = await Promise.all([
        tx.platformRunEvent.findUnique({ where: { id: workRef } }),
        tx.platformRunEvent.findUnique({ where: { id: input.revealRef } }),
      ]);
      const run = request ? await tx.platformRun.findUnique({ where: { id: request.runId } }) : null;
      const work = request ? parseWork(request.payload) : null;
      const attempt = run ? await tx.placementConveyorAttempt.findUnique({ where: { platformRunId: run.id }, include: {
        conveyor: { select: { policy: true, status: true, projectRunId: true, targetLinkId: true, targetLink: { select: { projectId: true } } } },
        adapterVersion: { include: {
          adapter: { select: { id: true, type: true, status: true } },
          bindings: { select: { domain: true, adapterId: true, adapterVersionId: true } },
          vnextApproval: true,
        } },
      } }) : null;
      if (!request || !run || !work || !attempt || run.id !== lifecycle.runId || work.fulfillmentRef !== lifecycle.fulfillmentRef
        || !reveal || reveal.runId !== run.id || reveal.eventType !== CAPTCHA_REVEAL_AUTHORIZED) {
        throw new ConflictException("CAPTCHA_HYDRATION_BIND_CONTEXT_INVALID");
      }
      if (await tx.platformRunEvent.findUnique({ where: { id: `captcha_reveal_settled_${digest({ revealRef: input.revealRef })}` } })) {
        throw new ConflictException("CAPTCHA_HYDRATION_AFTER_REVEAL_SETTLED");
      }
      const authority = captchaRevealAuthorizationPayload(reveal.payload, reveal.id);
      if (authority.workRef !== workRef || authority.fulfillmentRef !== work.fulfillmentRef) {
        throw new ConflictException("CAPTCHA_HYDRATION_BIND_SCOPE_INVALID");
      }
      const nonceHash = createHash("sha256").update(input.hydrationBindingNonce).digest("hex");
      if (!timingSafeEqual(
        Buffer.from(authority.hydrationBindingNonceHash.slice("sha256:".length), "utf8"),
        Buffer.from(nonceHash, "utf8"),
      )) throw new ConflictException("CAPTCHA_HYDRATION_BIND_NONCE_INVALID");
      const claim = await latestWorkClaim(tx, run.id, workRef);
      const now = this.now();
      if (!claim || !claimMatchesFence(claim, work, input.workerId, attempt, now, ["RUNNING"])) throw new ConflictException("CAPTCHA_HYDRATION_BIND_CLAIM_STALE");
      const policy = record(attempt.conveyor.policy);
      if (policy.allowedEffects === "READONLY" || policy.executionScope === "READONLY") throw new ConflictException("CAPTCHA_POLICY_BLOCKED");
      await assertCurrentAdvancedCaptchaAuthorityTx(
        tx,
        attempt,
        now,
        this.config?.get<string>("VERIFLOW_BUILD_SHA")?.trim(),
      );
      if (input.diagnosticProjection.sessionCookie) {
        const latest = await tx.platformRunEvent.findFirst({
          where: { runId: run.id, eventType: STATE, payload: { path: ["fulfillmentRef"], equals: work.fulfillmentRef } },
          orderBy: { sequence: "desc" },
        });
        const state = latest ? parseStatePayload(latest.payload, work.fulfillmentRef) : null;
        if (!state || !await captchaFreshRegistrationCookieContext(
          tx, work, state, attempt, policy, now,
          this.config?.get<string>("VERIFLOW_BUILD_SHA")?.trim(),
        )) throw new ConflictException("CAPTCHA_HYDRATION_SESSION_COOKIE_SCOPE_INVALID");
      }
      if (Number(attempt.registrationSubmits ?? 0) !== 0 || Number(attempt.placementWrites ?? 0) !== 0) {
        throw new ConflictException("CAPTCHA_HYDRATION_BIND_MUTATION_PROGRESS");
      }
      const unresolvedMutation = await tx.placementMutationIntent.findFirst({
        where: { runId: run.id, status: { in: ["PREPARED", "DISPATCHED", "RECONCILIATION_REQUIRED"] } },
        select: { id: true },
      });
      if (unresolvedMutation) throw new ConflictException("CAPTCHA_HYDRATION_BIND_MUTATION_PROGRESS");
      const dispatchedRef = `captcha_hydration_dispatched_${digest({ revealRef: input.revealRef })}`;
      if (await tx.platformRunEvent.findUnique({ where: { id: dispatchedRef } })) throw new ConflictException("CAPTCHA_HYDRATION_BIND_ALREADY_DISPATCHED");
      const attestationInput = input.schemaVersion === "captcha-hydration-bind/v3" ? {
        schemaVersion: "captcha-hydration-bind/v3" as const,
        workRef,
        workerId: input.workerId,
        revealRef: input.revealRef,
        hydrationBindingNonce: input.hydrationBindingNonce,
        triggerBindingHash: input.triggerBindingHash,
        requestFingerprint: input.requestFingerprint,
        diagnosticSuffix: input.diagnosticSuffix,
        diagnosticProjection: input.diagnosticProjection,
        ...(input.diagnosticProjection.sessionCookie ? { sessionCookie: input.diagnosticProjection.sessionCookie } : {}),
      } : {
        schemaVersion: "captcha-hydration-bind/v2" as const,
        workRef,
        workerId: input.workerId,
        revealRef: input.revealRef,
        hydrationBindingNonce: input.hydrationBindingNonce,
        captchaBindingHash: input.captchaBindingHash,
        requestFingerprint: input.requestFingerprint,
        diagnosticSuffix: input.diagnosticSuffix,
        diagnosticProjection: input.diagnosticProjection,
        ...(input.diagnosticProjection.sessionCookie ? { sessionCookie: input.diagnosticProjection.sessionCookie } : {}),
      };
      const expectedAttestation = createHmac("sha256", callbackToken).update(stable(attestationInput)).digest("hex");
      if (!timingSafeEqual(Buffer.from(expectedAttestation, "utf8"), Buffer.from(input.attestation.slice("sha256:".length), "utf8"))) {
        throw new ConflictException("CAPTCHA_HYDRATION_BIND_ATTESTATION_INVALID");
      }
      const bindingRef = `captcha_hydration_bound_${digest({ revealRef: input.revealRef })}`;
      const payload = input.schemaVersion === "captcha-hydration-bind/v3" ? {
        schemaVersion: "fulfillment-captcha-hydration-bind/v3" as const,
        revealRef: input.revealRef,
        workRef,
        fulfillmentRef: work.fulfillmentRef,
        workerId: input.workerId,
        triggerBindingHash: input.triggerBindingHash,
        requestFingerprint: input.requestFingerprint,
        diagnosticSuffix: input.diagnosticSuffix,
        diagnosticProjection: input.diagnosticProjection,
        attestation: input.attestation,
      } : {
        schemaVersion: "fulfillment-captcha-hydration-bind/v2" as const,
        revealRef: input.revealRef,
        workRef,
        fulfillmentRef: work.fulfillmentRef,
        workerId: input.workerId,
        captchaBindingHash: input.captchaBindingHash,
        requestFingerprint: input.requestFingerprint,
        diagnosticSuffix: input.diagnosticSuffix,
        diagnosticProjection: input.diagnosticProjection,
        attestation: input.attestation,
      } as const;
      const existing = await tx.platformRunEvent.findUnique({ where: { id: bindingRef } });
      if (existing) {
        const replay = existing.eventType === CAPTCHA_HYDRATION_BOUND
          ? captchaHydrationBindingPayload(existing.payload, existing.id)
          : null;
        const replayBindingHash = replay?.schemaVersion === "fulfillment-captcha-hydration-bind/v3"
          ? replay.triggerBindingHash
          : replay?.schemaVersion === "fulfillment-captcha-hydration-bind/v2" ? replay.captchaBindingHash : null;
        if (existing.runId !== run.id || !replay || replay.schemaVersion !== payload.schemaVersion
          || replay.revealRef !== input.revealRef || replay.workRef !== workRef
          || replay.fulfillmentRef !== work.fulfillmentRef || replayBindingHash !== input.triggerBindingHash
          || replay.requestFingerprint !== input.requestFingerprint || replay.diagnosticSuffix !== input.diagnosticSuffix
          || contentHash(replay.diagnosticProjection) !== contentHash(input.diagnosticProjection)) {
          throw new ConflictException("CAPTCHA_HYDRATION_BIND_IDEMPOTENCY_CONFLICT");
        }
        return Object.freeze({ bound: true as const, replay: true as const, bindingRef, requestFingerprint: input.requestFingerprint });
      }
      await appendEvent(tx, run, bindingRef, CAPTCHA_HYDRATION_BOUND, payload);
      return Object.freeze({ bound: true as const, replay: false as const, bindingRef, requestFingerprint: input.requestFingerprint });
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
  }
  async settleCaptchaHydration(rawWorkRef: string, rawWorkerId: unknown, rawInput: unknown) {
    const workRef = boundedOpaque(rawWorkRef, "workRef");
    const input = captchaHydrationSettlementInput(rawWorkerId, rawInput);
    const lifecycle = await this.captchaLifecycleScope(workRef);
    return this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${lifecycle.lockKey}))`);
      const dispatched = await tx.platformRunEvent.findUnique({ where: { id: input.hydrationRef } });
      if (!dispatched || dispatched.eventType !== CAPTCHA_HYDRATION_DISPATCHED) throw new ConflictException("CAPTCHA_HYDRATION_AUTHORIZATION_NOT_FOUND");
      const payload = captchaHydrationDispatchPayload(dispatched.payload, dispatched.id);
      const request = await tx.platformRunEvent.findUnique({ where: { id: workRef } });
      const run = request ? await tx.platformRun.findUnique({ where: { id: request.runId } }) : null;
      const work = request ? parseWork(request.payload) : null;
      if (!request || !run || !work || run.id !== lifecycle.runId || work.fulfillmentRef !== lifecycle.fulfillmentRef || dispatched.runId !== run.id
        || payload.workRef !== workRef || payload.fulfillmentRef !== work.fulfillmentRef
        || payload.workerId !== input.workerId) {
        throw new ConflictException("CAPTCHA_HYDRATION_SCOPE_INVALID");
      }
      if (payload.schemaVersion === "fulfillment-captcha-hydration-dispatch/v3"
        || payload.schemaVersion === "fulfillment-captcha-hydration-dispatch/v2") {
        const [revealEvent, bindingEvent] = await Promise.all([
          tx.platformRunEvent.findUnique({ where: { id: payload.revealRef } }),
          tx.platformRunEvent.findUnique({ where: { id: payload.bindingRef } }),
        ]);
        let reveal: ReturnType<typeof captchaRevealAuthorizationPayload>;
        let binding: ReturnType<typeof captchaHydrationBindingPayload>;
        try {
          reveal = captchaRevealAuthorizationPayload(revealEvent?.payload, payload.revealRef);
          binding = captchaHydrationBindingPayload(bindingEvent?.payload, payload.bindingRef);
        } catch {
          throw new ConflictException("CAPTCHA_HYDRATION_SCOPE_INVALID");
        }
        const payloadTriggerBindingHash = payload.schemaVersion === "fulfillment-captcha-hydration-dispatch/v3"
          ? payload.triggerBindingHash
          : payload.captchaBindingHash;
        const bindingTriggerBindingHash = binding.schemaVersion === "fulfillment-captcha-hydration-bind/v3"
          ? binding.triggerBindingHash
          : binding.captchaBindingHash;
        const expectedBindingSchema = payload.schemaVersion === "fulfillment-captcha-hydration-dispatch/v3"
          ? "fulfillment-captcha-hydration-bind/v3"
          : "fulfillment-captcha-hydration-bind/v2";
        if (!revealEvent || revealEvent.runId !== run.id || revealEvent.eventType !== CAPTCHA_REVEAL_AUTHORIZED
          || !bindingEvent || bindingEvent.runId !== run.id || bindingEvent.eventType !== CAPTCHA_HYDRATION_BOUND
          || reveal.workRef !== workRef || reveal.fulfillmentRef !== work.fulfillmentRef
          || binding.schemaVersion !== expectedBindingSchema
          || binding.revealRef !== payload.revealRef || binding.workRef !== workRef
          || binding.fulfillmentRef !== work.fulfillmentRef || binding.bindingRef !== payload.bindingRef
          || bindingTriggerBindingHash !== payloadTriggerBindingHash
          || binding.requestFingerprint !== payload.requestFingerprint) {
          throw new ConflictException("CAPTCHA_HYDRATION_SCOPE_INVALID");
        }
      }
      const eventId = `captcha_hydration_settled_${digest({ hydrationRef: input.hydrationRef })}`;
      const settlement = payload.schemaVersion === "fulfillment-captcha-hydration-dispatch/v3" ? {
        schemaVersion: "fulfillment-captcha-hydration-settlement/v3" as const,
        hydrationRef: input.hydrationRef,
        revealRef: payload.revealRef,
        workRef,
        fulfillmentRef: payload.fulfillmentRef,
        triggerBindingHash: payload.triggerBindingHash,
        requestFingerprint: payload.requestFingerprint,
        requestDigest: payload.requestDigest,
        ...(payload.sessionCookie ? { sessionCookie: payload.sessionCookie } : {}),
        outcome: input.outcome,
      } : payload.schemaVersion === "fulfillment-captcha-hydration-dispatch/v2" ? {
        schemaVersion: "fulfillment-captcha-hydration-settlement/v2",
        hydrationRef: input.hydrationRef,
        revealRef: payload.revealRef,
        workRef,
        fulfillmentRef: payload.fulfillmentRef,
        captchaBindingHash: payload.captchaBindingHash,
        requestFingerprint: payload.requestFingerprint,
        requestDigest: payload.requestDigest,
        ...(payload.sessionCookie ? { sessionCookie: payload.sessionCookie } : {}),
        outcome: input.outcome,
      } : {
        schemaVersion: "fulfillment-captcha-hydration-settlement/v1",
        hydrationRef: input.hydrationRef,
        authorizationRef: payload.authorizationRef,
        workRef,
        fulfillmentRef: payload.fulfillmentRef,
        captchaBindingHash: payload.captchaBindingHash,
        requestFingerprint: payload.requestFingerprint,
        requestDigest: payload.requestDigest,
        ...(payload.sessionCookie ? { sessionCookie: payload.sessionCookie } : {}),
        outcome: input.outcome,
      };
      const existing = await tx.platformRunEvent.findUnique({ where: { id: eventId } });
      if (existing) {
        if (contentHash(existing.payload) !== contentHash(settlement)) throw new ConflictException("CAPTCHA_HYDRATION_SETTLEMENT_CONFLICT");
        return Object.freeze({ settled: true as const, replay: true as const, ...settlement });
      }
      await appendEvent(tx, run, eventId, CAPTCHA_HYDRATION_SETTLED, settlement);
      return Object.freeze({ settled: true as const, replay: false as const, ...settlement });
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
  }

  /** Consumes one child dispatch before the exact native VERIFY request may leave the worker. */
  async authorizeCaptchaVerification(rawWorkRef: string, rawWorkerId: unknown, rawInput: unknown): Promise<CaptchaVerificationAuthorizationResponse> {
    const workRef = boundedOpaque(rawWorkRef, "workRef");
    const input = parseCaptchaVerificationCallback(parseCaptchaVerificationAuthorizationInput, rawInput);
    if (input.workerId !== rawWorkerId) throw new ConflictException("CAPTCHA_VERIFICATION_SCOPE_INVALID");
    const lifecycle = await this.captchaLifecycleScope(workRef);
    return this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${lifecycle.lockKey}))`);
      const [request, authorizationEvent, artifactEvent] = await Promise.all([
        tx.platformRunEvent.findUnique({ where: { id: workRef } }),
        tx.platformRunEvent.findUnique({ where: { id: input.authorizationRef } }),
        tx.platformRunEvent.findUnique({ where: { id: input.artifactRef } }),
      ]);
      const run = request ? await tx.platformRun.findUnique({ where: { id: request.runId } }) : null;
      const work = request ? parseWork(request.payload) : null;
      if (!request || request.eventType !== WORK_REQUESTED || !run || !work || run.id !== lifecycle.runId
        || work.fulfillmentRef !== lifecycle.fulfillmentRef || !authorizationEvent || authorizationEvent.runId !== run.id
        || authorizationEvent.eventType !== CAPTCHA_AUTHORIZED || !artifactEvent || artifactEvent.runId !== run.id
        || artifactEvent.eventType !== CAPTCHA_REVEAL_SETTLED) throw new ConflictException("CAPTCHA_VERIFICATION_CONTEXT_INVALID");
      const parent = captchaAuthorizationPayload(authorizationEvent.payload, authorizationEvent.id);
      const ready = captchaRevealSettlementPayload(artifactEvent.payload, artifactEvent.id);
      if (parent.schemaVersion !== "fulfillment-captcha-authorization/v6" || parent.workRef !== workRef
        || parent.fulfillmentRef !== work.fulfillmentRef || parent.workerId !== input.workerId || parent.provider !== input.provider
        || parent.artifactRef !== input.artifactRef || parent.captchaBindingHash !== input.captchaBindingHash
        || ready.workRef !== workRef || ready.fulfillmentRef !== work.fulfillmentRef || ready.outcome !== "ARTIFACT_READY"
        || !ready.artifact || !isSecureImgVerificationArtifact(ready.artifact)
        || ready.artifact.artifactKind !== parent.captchaKind || ready.artifact.bindingHash !== input.captchaBindingHash
        || ready.artifact.snapshot.challengeHash !== input.challengeHash) throw new ConflictException("CAPTCHA_VERIFICATION_ARTIFACT_INVALID");
      const attempt = await tx.placementConveyorAttempt.findUnique({ where: { platformRunId: run.id }, include: {
        conveyor: { select: { policy: true, status: true, projectRunId: true, targetLinkId: true, targetLink: { select: { projectId: true } } } },
        adapterVersion: { include: { adapter: { select: { id: true, type: true, status: true } }, bindings: { select: { domain: true, adapterId: true, adapterVersionId: true } }, vnextApproval: true } },
      } });
      const claim = await latestWorkClaim(tx, run.id, workRef);
      const now = this.now();
      if (!attempt || !claim || !claimMatchesFence(claim, work, input.workerId, attempt, now, ["RUNNING"])) throw new ConflictException("CAPTCHA_VERIFICATION_CLAIM_STALE");
      const policy = record(attempt.conveyor.policy);
      if (policy.allowedEffects === "READONLY" || policy.executionScope === "READONLY") throw new ConflictException("CAPTCHA_POLICY_BLOCKED");
      await assertCurrentAdvancedCaptchaAuthorityTx(tx, attempt, now, this.config?.get<string>("VERIFLOW_BUILD_SHA")?.trim());
      const latest = await tx.platformRunEvent.findFirst({ where: { runId: run.id, eventType: STATE, payload: { path: ["fulfillmentRef"], equals: work.fulfillmentRef } }, orderBy: { sequence: "desc" } });
      const state = latest ? parseStatePayload(latest.payload, work.fulfillmentRef) : null;
      if (!state || !await captchaFreshRegistrationCookieContext(tx, work, state, attempt, policy, now,
        this.config?.get<string>("VERIFLOW_BUILD_SHA")?.trim())) {
        throw new ConflictException("CAPTCHA_VERIFICATION_FRESH_REGISTRATION_REQUIRED");
      }
      if (Number(attempt.registrationSubmits ?? 0) !== 0 || Number(attempt.placementWrites ?? 0) !== 0
        || await tx.placementMutationIntent.findFirst({ where: { runId: run.id, status: { in: ["PREPARED", "DISPATCHED", "RECONCILIATION_REQUIRED"] } }, select: { id: true } })) {
        throw new ConflictException("CAPTCHA_VERIFICATION_MUTATION_PROGRESS");
      }
      // TASK_CREATED proves spending, not a usable answer. ATTEMPT_FINISHED is
      // best-effort in the provider client; the worker must durably confirm it before asking here.
      let previousSequence = authorizationEvent.sequence;
      for (const phase of ["TASK_DISPATCH_STARTED", "TASK_CREATED", "ATTEMPT_FINISHED"] as const) {
        const event = await tx.platformRunEvent.findUnique({ where: { id: `captcha_provider_checkpoint_${digest({ authorizationRef: input.authorizationRef, phase })}` } });
        if (!event || event.runId !== run.id || event.eventType !== CAPTCHA_PROVIDER_CHECKPOINT
          || !Number.isSafeInteger(previousSequence) || !Number.isSafeInteger(event.sequence) || event.sequence <= previousSequence) throw new ConflictException("CAPTCHA_VERIFICATION_PROVIDER_PROOF_REQUIRED");
        const checkpoint = captchaProviderCheckpointPayload(event.payload, event.id);
        if (checkpoint.authorizationRef !== input.authorizationRef || checkpoint.workRef !== workRef || checkpoint.fulfillmentRef !== work.fulfillmentRef
          || checkpoint.workerId !== input.workerId || checkpoint.provider !== input.provider || checkpoint.ordinal !== parent.ordinal || checkpoint.phase !== phase || checkpoint.captchaKind !== parent.captchaKind
          || phase !== "TASK_DISPATCH_STARTED" && (checkpoint.dispatchState !== "CONFIRMED" || checkpoint.providerRequestId !== input.taskId)
          || phase === "ATTEMPT_FINISHED" && (checkpoint.classification !== "solved" || checkpoint.retryable !== false)) throw new ConflictException("CAPTCHA_VERIFICATION_PROVIDER_PROOF_REQUIRED");
        previousSequence = event.sequence;
      }
      if (await tx.platformRunEvent.findUnique({ where: { id: `captcha_provider_checkpoint_${digest({ authorizationRef: input.authorizationRef, phase: "TASK_NOT_CREATED" })}` } })) throw new ConflictException("CAPTCHA_VERIFICATION_PROVIDER_PROOF_REQUIRED");
      const verificationRef = captchaVerificationDispatchRef(input.authorizationRef);
      const existing = await tx.platformRunEvent.findUnique({ where: { id: verificationRef } });
      if (existing) {
        const dispatched = captchaVerificationDispatchPayload(existing.payload);
        if (existing.runId !== run.id || existing.eventType !== CAPTCHA_VERIFICATION_DISPATCHED
          || dispatched.workRef !== workRef || dispatched.fulfillmentRef !== work.fulfillmentRef || contentHash(dispatched.input) !== contentHash(input)) {
          throw new ConflictException("CAPTCHA_VERIFICATION_IDEMPOTENCY_CONFLICT");
        }
        const settled = await tx.platformRunEvent.findUnique({ where: { id: captchaVerificationSettlementRef(verificationRef) } });
        if (settled) {
          const result = captchaVerificationSettlementPayload(settled.payload);
          assertCaptchaVerificationSettlementScope(settled, run.id, dispatched, result, verificationRef);
          return parseCaptchaVerificationAuthorizationResponse({ authorized: false, verificationRef, dispatch: "SETTLED", outcome: result.outcome });
        }
        return parseCaptchaVerificationAuthorizationResponse({ authorized: false, verificationRef, dispatch: "RECONCILIATION_REQUIRED" });
      }
      if (await tx.platformRunEvent.findUnique({ where: { id: `captcha_settled_${digest({ authorizationRef: input.authorizationRef })}` } })) throw new ConflictException("CAPTCHA_VERIFICATION_PARENT_SETTLED");
      const expiresAt = new Date(Math.min(Date.parse(claim.claimExpiresAt), attempt.leaseExpiresAt!.getTime())).toISOString();
      await appendEvent(tx, run, verificationRef, CAPTCHA_VERIFICATION_DISPATCHED, {
        schemaVersion: "fulfillment-captcha-verification-dispatch/v1", workRef, fulfillmentRef: work.fulfillmentRef, input, expiresAt,
      });
      return parseCaptchaVerificationAuthorizationResponse({ authorized: true, verificationRef, dispatch: "CREATED", expiresAt });
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
  }

  async settleCaptchaVerification(rawWorkRef: string, rawWorkerId: unknown, rawInput: unknown): Promise<CaptchaVerificationSettlementResponse> {
    const workRef = boundedOpaque(rawWorkRef, "workRef");
    const input = parseCaptchaVerificationCallback(parseCaptchaVerificationSettlementInput, rawInput);
    if (input.workerId !== rawWorkerId) throw new ConflictException("CAPTCHA_VERIFICATION_SCOPE_INVALID");
    const lifecycle = await this.captchaLifecycleScope(workRef);
    return this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${lifecycle.lockKey}))`);
      const event = await tx.platformRunEvent.findUnique({ where: { id: input.verificationRef } });
      if (!event || event.eventType !== CAPTCHA_VERIFICATION_DISPATCHED) throw new ConflictException("CAPTCHA_VERIFICATION_NOT_FOUND");
      const dispatched = captchaVerificationDispatchPayload(event.payload);
      if (event.runId !== lifecycle.runId || dispatched.workRef !== workRef || dispatched.fulfillmentRef !== lifecycle.fulfillmentRef
        || dispatched.input.workerId !== input.workerId || input.verificationRef !== captchaVerificationDispatchRef(dispatched.input.authorizationRef)) throw new ConflictException("CAPTCHA_VERIFICATION_SCOPE_INVALID");
      const run = await tx.platformRun.findUnique({ where: { id: lifecycle.runId } });
      if (!run) throw new ConflictException("CAPTCHA_VERIFICATION_CONTEXT_INVALID");
      const settlement = { schemaVersion: "fulfillment-captcha-verification-settlement/v1", workRef, fulfillmentRef: lifecycle.fulfillmentRef,
        authorizationRef: dispatched.input.authorizationRef, workerId: input.workerId, verificationRef: input.verificationRef, outcome: input.outcome };
      const eventId = captchaVerificationSettlementRef(input.verificationRef);
      const existing = await tx.platformRunEvent.findUnique({ where: { id: eventId } });
      if (existing && (existing.runId !== run.id || existing.eventType !== CAPTCHA_VERIFICATION_SETTLED || contentHash(existing.payload) !== contentHash(settlement))) throw new ConflictException("CAPTCHA_VERIFICATION_SETTLEMENT_CONFLICT");
      // Late exact outcomes may be recorded after lease expiry; no new dispatch is granted here.
      if (!existing) await appendEvent(tx, run, eventId, CAPTCHA_VERIFICATION_SETTLED, settlement);
      return parseCaptchaVerificationSettlementResponse({ settled: true, replay: Boolean(existing), verificationRef: input.verificationRef, outcome: input.outcome });
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
  }

  async recordCaptchaProgress(rawWorkRef: string, rawWorkerId: unknown, rawInput: unknown) {
    const workRef = boundedOpaque(rawWorkRef, "workRef");
    const input = captchaProviderCheckpointInput(rawWorkerId, rawInput);
    if (input.failureEvidenceRef) {
      const expectedArtifact = await this.expectedCaptchaFailureArtifact(workRef, input);
      if (!expectedArtifact || !await boundedCaptchaFailureEvidenceVerification(input, expectedArtifact, this.config)) {
        throw new ConflictException("CAPTCHA_FAILURE_EVIDENCE_INVALID");
      }
    }
    const lifecycle = await this.captchaLifecycleScope(workRef);
    return this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${lifecycle.lockKey}))`);
      const [request, authorization] = await Promise.all([
        tx.platformRunEvent.findUnique({ where: { id: workRef } }),
        tx.platformRunEvent.findUnique({ where: { id: input.authorizationRef } }),
      ]);
      const run = request ? await tx.platformRun.findUnique({ where: { id: request.runId } }) : null;
      const work = request ? parseWork(request.payload) : null;
      if (!request || !run || !work || run.id !== lifecycle.runId || work.fulfillmentRef !== lifecycle.fulfillmentRef
        || !authorization || authorization.runId !== run.id || authorization.eventType !== CAPTCHA_AUTHORIZED) {
        throw new ConflictException("CAPTCHA_PROVIDER_CHECKPOINT_CONTEXT_INVALID");
      }
      const captcha = captchaAuthorizationPayload(authorization.payload, input.authorizationRef);
      if (captcha.workRef !== workRef || captcha.fulfillmentRef !== work.fulfillmentRef
        || captcha.workerId !== input.workerId || captcha.provider !== input.provider) {
        throw new ConflictException("CAPTCHA_PROVIDER_CHECKPOINT_SCOPE_INVALID");
      }
      if (input.phase === "TASK_DISPATCH_STARTED") {
        const attempt = await tx.placementConveyorAttempt.findUnique({
          where: { platformRunId: run.id },
          include: {
            conveyor: { select: { policy: true, status: true, projectRunId: true } },
            adapterVersion: { include: {
              adapter: { select: { id: true, type: true, status: true } },
              bindings: { select: { domain: true, adapterId: true, adapterVersionId: true } },
              vnextApproval: true,
            } },
          },
        });
        const claim = await latestWorkClaim(tx, run.id, workRef);
        const checkpointNow = this.now();
        if (!attempt || !claim || !claimMatchesFence(claim, work, input.workerId, attempt, checkpointNow, ["RUNNING"])) {
          throw new ConflictException("CAPTCHA_PROVIDER_CHECKPOINT_CLAIM_STALE");
        }
        if (["image_grid_click", "recaptcha_click", "visual_click_coordinates"].includes(String(captcha.captchaKind))) {
          await assertCurrentAdvancedCaptchaAuthorityTx(
            tx,
            attempt,
            checkpointNow,
            this.config?.get<string>("VERIFLOW_BUILD_SHA")?.trim(),
          );
        }
      }
      const payload = {
        schemaVersion: "fulfillment-captcha-provider-checkpoint/v1",
        authorizationRef: input.authorizationRef,
        workRef,
        fulfillmentRef: work.fulfillmentRef,
        workerId: input.workerId,
        provider: input.provider,
        ...(captcha.captchaKind ? { captchaKind: captcha.captchaKind } : {}),
        ordinal: captcha.ordinal,
        phase: input.phase,
        dispatchState: input.dispatchState,
        ...(input.classification ? { classification: input.classification } : {}),
        ...(input.retryable === undefined ? {} : { retryable: input.retryable }),
        ...(input.errorCode ? { errorCode: input.errorCode } : {}),
        ...(input.providerRequestId ? { providerRequestId: input.providerRequestId } : {}),
        ...(input.failureEvidenceRef ? {
          failureEvidenceRef: input.failureEvidenceRef,
          failureEvidenceHash: input.failureEvidenceHash,
        } : {}),
      } as const;
      const eventId = `captcha_provider_checkpoint_${digest({ authorizationRef: input.authorizationRef, phase: input.phase })}`;
      const existing = await tx.platformRunEvent.findUnique({ where: { id: eventId } });
      if (existing) {
        if (existing.runId !== run.id || existing.eventType !== CAPTCHA_PROVIDER_CHECKPOINT
          || contentHash(existing.payload) !== contentHash(payload)) {
          throw new ConflictException("CAPTCHA_PROVIDER_CHECKPOINT_IDEMPOTENCY_CONFLICT");
        }
        return Object.freeze({ recorded: true as const, replay: true as const, checkpointRef: eventId, ...payload });
      }
      const settlement = await tx.platformRunEvent.findUnique({
        where: { id: `captcha_settled_${digest({ authorizationRef: input.authorizationRef })}` },
      });
      if (settlement) {
        let parsed: ReturnType<typeof captchaSettlementPayload>;
        try { parsed = captchaSettlementPayload(settlement.payload); }
        catch { throw new ConflictException("CAPTCHA_PROVIDER_CHECKPOINT_RECONCILIATION_REQUIRED"); }
        if (settlement.runId !== run.id || settlement.eventType !== CAPTCHA_SETTLED
          || parsed.authorizationRef !== input.authorizationRef || parsed.workRef !== workRef
          || parsed.fulfillmentRef !== work.fulfillmentRef || parsed.provider !== captcha.provider
          || parsed.ordinal !== captcha.ordinal
          || parsed.artifactRef !== null && parsed.artifactRef !== captcha.artifactRef
          || !(await exactCurrentCaptchaSettlementEvidence(tx, run.id, authorization, captcha, settlement, parsed))) {
          throw new ConflictException("CAPTCHA_PROVIDER_CHECKPOINT_RECONCILIATION_REQUIRED");
        }
        throw new ConflictException("CAPTCHA_PROVIDER_CHECKPOINT_AFTER_SETTLEMENT");
      }
      if (input.phase === "TASK_CREATED" || input.phase === "TASK_NOT_CREATED") {
        const dispatchStarted = await tx.platformRunEvent.findUnique({
          where: { id: `captcha_provider_checkpoint_${digest({ authorizationRef: input.authorizationRef, phase: "TASK_DISPATCH_STARTED" })}` },
        });
        if (!dispatchStarted || dispatchStarted.runId !== run.id || dispatchStarted.eventType !== CAPTCHA_PROVIDER_CHECKPOINT) {
          throw new ConflictException("CAPTCHA_PROVIDER_CHECKPOINT_ORDER_INVALID");
        }
        const started = captchaProviderCheckpointPayload(dispatchStarted.payload, dispatchStarted.id);
        if (started.authorizationRef !== input.authorizationRef || started.workRef !== workRef
          || started.fulfillmentRef !== work.fulfillmentRef || started.workerId !== input.workerId
          || started.provider !== input.provider || started.ordinal !== captcha.ordinal || started.phase !== "TASK_DISPATCH_STARTED") {
          throw new ConflictException("CAPTCHA_PROVIDER_CHECKPOINT_ORDER_INVALID");
        }
        const mutuallyExclusivePhase = input.phase === "TASK_CREATED" ? "TASK_NOT_CREATED" : "TASK_CREATED";
        const mutuallyExclusive = await tx.platformRunEvent.findUnique({
          where: { id: `captcha_provider_checkpoint_${digest({ authorizationRef: input.authorizationRef, phase: mutuallyExclusivePhase })}` },
        });
        if (mutuallyExclusive) throw new ConflictException("CAPTCHA_PROVIDER_CHECKPOINT_ORDER_INVALID");
      }
      await appendEvent(tx, run, eventId, CAPTCHA_PROVIDER_CHECKPOINT, payload);
      return Object.freeze({ recorded: true as const, replay: false as const, checkpointRef: eventId, ...payload });
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
  }

  async settleCaptcha(rawWorkRef: string, rawWorkerId: unknown, rawInput: unknown) {
    if (!rawInput || typeof rawInput !== "object" || Array.isArray(rawInput)) throw new ConflictException("CAPTCHA_SETTLEMENT_INPUT_INVALID");
    const raw = rawInput as Record<string, unknown>;
    const workRef = boundedOpaque(rawWorkRef, "workRef");
    if (typeof rawWorkerId !== "string" || !/^[A-Za-z0-9_-]{1,160}$/u.test(rawWorkerId)
      || typeof raw.authorizationRef !== "string" || !/^[A-Za-z0-9_-]{1,160}$/u.test(raw.authorizationRef)) {
      throw new ConflictException("CAPTCHA_SETTLEMENT_INPUT_INVALID");
    }
    const workerId = rawWorkerId;
    const authorizationRef = raw.authorizationRef;
    const outcome = String(raw.outcome);
    if (!["SOLVED", "DISPATCH_AMBIGUOUS", "REJECTED", "NOT_DISPATCHED"].includes(outcome)) throw new ConflictException("CAPTCHA_SETTLEMENT_OUTCOME_INVALID");
    const applied = raw.applied === true;
    if ((outcome === "SOLVED") !== applied || outcome === "NOT_DISPATCHED" && (raw.taskId !== undefined || raw.actualUsd !== undefined)) {
      throw new ConflictException("CAPTCHA_SETTLEMENT_INPUT_INVALID");
    }
    const diagnosticSuffix = parseCaptchaDiagnosticSuffix(raw.diagnosticSuffix);
    const diagnosticProjection = parseCaptchaDiagnosticProjection(raw.diagnosticProjection);
    const applicationDiagnostic = captchaApplicationDiagnostic(raw.applicationDiagnostic);
    if (outcome === "SOLVED" && (diagnosticSuffix || diagnosticProjection || applicationDiagnostic)) throw new ConflictException("CAPTCHA_SETTLEMENT_INPUT_INVALID");
    const lifecycle = await this.captchaLifecycleScope(workRef);
    return this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${lifecycle.lockKey}))`);
      const authorization = await tx.platformRunEvent.findUnique({ where: { id: authorizationRef } });
      if (!authorization || authorization.eventType !== CAPTCHA_AUTHORIZED) throw new ConflictException("CAPTCHA_AUTHORIZATION_NOT_FOUND");
      const payload = captchaAuthorizationPayload(authorization.payload, authorizationRef);
      if (payload.workRef !== workRef || payload.workerId !== workerId || raw.provider !== payload.provider) throw new ConflictException("CAPTCHA_SETTLEMENT_SCOPE_INVALID");
      const request = await tx.platformRunEvent.findUnique({ where: { id: workRef } });
      const run = request ? await tx.platformRun.findUnique({ where: { id: request.runId } }) : null;
      const work = request ? parseWork(request.payload) : null;
      if (!request || !run || !work || run.id !== lifecycle.runId || work.fulfillmentRef !== lifecycle.fulfillmentRef
        || work.fulfillmentRef !== payload.fulfillmentRef || authorization.runId !== run.id) throw new ConflictException("CAPTCHA_SETTLEMENT_CONTEXT_INVALID");
      const [dispatchStartedEvent, taskCreatedEvent, taskNotCreatedEvent] = await Promise.all([
        tx.platformRunEvent.findUnique({
          where: { id: `captcha_provider_checkpoint_${digest({ authorizationRef, phase: "TASK_DISPATCH_STARTED" })}` },
        }),
        tx.platformRunEvent.findUnique({
          where: { id: `captcha_provider_checkpoint_${digest({ authorizationRef, phase: "TASK_CREATED" })}` },
        }),
        tx.platformRunEvent.findUnique({
          where: { id: `captcha_provider_checkpoint_${digest({ authorizationRef, phase: "TASK_NOT_CREATED" })}` },
        }),
      ]);
      const checkpoint = (event: typeof dispatchStartedEvent, phase: "TASK_DISPATCH_STARTED" | "TASK_CREATED" | "TASK_NOT_CREATED") => {
        if (!event) return null;
        if (event.runId !== run.id || event.eventType !== CAPTCHA_PROVIDER_CHECKPOINT) {
          throw new ConflictException("CAPTCHA_PROVIDER_CHECKPOINT_RECONCILIATION_REQUIRED");
        }
        const parsed = captchaProviderCheckpointPayload(event.payload, event.id);
        if (parsed.authorizationRef !== authorizationRef || parsed.workRef !== workRef
          || parsed.fulfillmentRef !== payload.fulfillmentRef || parsed.workerId !== workerId
          || parsed.provider !== payload.provider || parsed.ordinal !== payload.ordinal || parsed.phase !== phase) {
          throw new ConflictException("CAPTCHA_PROVIDER_CHECKPOINT_RECONCILIATION_REQUIRED");
        }
        return parsed;
      };
      const dispatchStarted = checkpoint(dispatchStartedEvent, "TASK_DISPATCH_STARTED");
      const taskCreated = checkpoint(taskCreatedEvent, "TASK_CREATED");
      const taskNotCreated = checkpoint(taskNotCreatedEvent, "TASK_NOT_CREATED");
      if (payload.schemaVersion === "fulfillment-captcha-authorization/v6"
        && (outcome === "SOLVED" || outcome === "REJECTED") && (!dispatchStarted || !taskCreated)) {
        throw new ConflictException("CAPTCHA_PROVIDER_CHECKPOINT_RECONCILIATION_REQUIRED");
      }
      if (outcome === "NOT_DISPATCHED" && (taskCreated || dispatchStarted && !taskNotCreated)) {
        throw new ConflictException("CAPTCHA_SETTLEMENT_DISPATCH_STATE_CONFLICT");
      }
      const eventId = `captcha_settled_${digest({ authorizationRef })}`;
      const suppliedProviderRequestId = safeProviderRequestId(raw.taskId);
      if (taskNotCreated && (taskCreated || raw.taskId !== undefined || suppliedProviderRequestId || raw.actualUsd !== undefined || applied || outcome === "SOLVED")) {
        throw new ConflictException("CAPTCHA_PROVIDER_CHECKPOINT_RECONCILIATION_REQUIRED");
      }
      // The terminal checkpoint is canonical proof that provider IO did not
      // create a task. If its HTTP acknowledgement was lost, the worker may
      // conservatively submit DISPATCH_AMBIGUOUS; recover the safe release
      // idempotently instead of quarantining a proven non-dispatch forever.
      const settlementOutcome = taskNotCreated && outcome === "DISPATCH_AMBIGUOUS" ? "NOT_DISPATCHED" : outcome;
      if (taskCreated && raw.taskId !== undefined && suppliedProviderRequestId !== taskCreated.providerRequestId) {
        throw new ConflictException("CAPTCHA_SETTLEMENT_PROVIDER_RECEIPT_CONFLICT");
      }
      const providerRequestId = taskCreated?.providerRequestId ?? suppliedProviderRequestId;
      const verificationRef = captchaVerificationDispatchRef(authorizationRef);
      const verification = await tx.platformRunEvent.findUnique({ where: { id: verificationRef } });
      if (verification && (outcome === "SOLVED" || outcome === "REJECTED")) {
        const dispatched = captchaVerificationDispatchPayload(verification.payload);
        const accepted = await tx.platformRunEvent.findUnique({ where: { id: captchaVerificationSettlementRef(verificationRef) } });
        if (verification.runId !== run.id || verification.eventType !== CAPTCHA_VERIFICATION_DISPATCHED
          || dispatched.workRef !== workRef || dispatched.fulfillmentRef !== work.fulfillmentRef
          || dispatched.input.authorizationRef !== authorizationRef || dispatched.input.workerId !== workerId
          || dispatched.input.provider !== payload.provider || dispatched.input.taskId !== providerRequestId
          || dispatched.input.artifactRef !== payload.artifactRef || dispatched.input.captchaBindingHash !== payload.captchaBindingHash
          || !accepted) throw new ConflictException("CAPTCHA_VERIFICATION_ACCEPTANCE_REQUIRED");
        const result = captchaVerificationSettlementPayload(accepted.payload);
        assertCaptchaVerificationSettlementScope(accepted, run.id, dispatched, result, verificationRef);
        const expectedVerificationOutcome = outcome === "SOLVED" ? "ACCEPTED" : "REJECTED";
        if (result.outcome !== expectedVerificationOutcome) throw new ConflictException("CAPTCHA_VERIFICATION_ACCEPTANCE_REQUIRED");
      }
      if (outcome === "REJECTED" && (!verification || applicationDiagnostic?.reason !== "CAPTCHA_VERIFY_RESPONSE_REJECTED")) {
        throw new ConflictException("CAPTCHA_VERIFICATION_REJECTION_REQUIRED");
      }
      const billedUsd = settlementOutcome === "NOT_DISPATCHED" ? 0
        : settlementOutcome === "SOLVED" && raw.actualUsd !== undefined ? boundedCaptchaCost(raw.actualUsd) : payload.safeMaximumUsd;
      const billingBasis = settlementOutcome === "NOT_DISPATCHED" ? "released_no_dispatch"
        : settlementOutcome === "SOLVED" && raw.actualUsd !== undefined ? "provider_reported" : "unknown_conservative_projection";
      const settlement = {
        schemaVersion: "fulfillment-captcha-settlement/v1",
        authorizationRef,
        workRef,
        fulfillmentRef: payload.fulfillmentRef,
        provider: payload.provider,
        ...(payload.captchaKind ? { captchaKind: payload.captchaKind } : {}),
        ...(payload.captchaBindingHash ? { captchaBindingHash: payload.captchaBindingHash } : {}),
        ...(payload.captchaHydrationRequestFingerprint ? { captchaHydrationRequestFingerprint: payload.captchaHydrationRequestFingerprint } : {}),
        ...(payload.artifactRef ? { artifactRef: payload.artifactRef } : {}),
        ordinal: payload.ordinal,
        outcome: settlementOutcome,
        applied,
        billedUsd,
        billingBasis,
        ...(verification ? { verificationRef } : {}),
        ...(providerRequestId ? { providerRequestId } : {}),
        ...(diagnosticSuffix ? { diagnosticSuffix } : {}),
        ...(diagnosticProjection ? { diagnosticProjection } : {}),
        ...(applicationDiagnostic ? { applicationDiagnostic } : {}),
      };
      const existing = await tx.platformRunEvent.findUnique({ where: { id: eventId } });
      if (existing) {
        const legacySettlement = { ...settlement } as Record<string, unknown>;
        delete legacySettlement.artifactRef;
        if (contentHash(existing.payload) !== contentHash(settlement)
          && (payload.schemaVersion === "fulfillment-captcha-authorization/v6"
            || contentHash(existing.payload) !== contentHash(legacySettlement))) {
          throw new ConflictException("CAPTCHA_SETTLEMENT_IDEMPOTENCY_CONFLICT");
        }
        return Object.freeze({ settled: true as const, replay: true as const, ...settlement });
      }
      if (!this.budgets) throw new ConflictException("PROVIDER_COST_LEDGER_UNAVAILABLE");
      if (settlementOutcome === "NOT_DISPATCHED") {
        await this.budgets.releaseTx(tx, { reservationKey: payload.reservationKey, dispatchProvenAbsent: true });
      } else {
        await this.budgets.commitTx(tx, {
          reservationKey: payload.reservationKey,
          actualUsd: billedUsd,
          inputTokens: 0,
          outputTokens: 0,
          ...(providerRequestId ? { providerRequestId } : {}),
          usageReceipt: {
            costCategory: "captcha",
            provider: payload.provider,
            sku: "captcha-solve",
            tariffVersion: "operator-captcha-ceiling-v1",
            basis: "per_solve",
            units: { solves: 1 },
            outcome: settlementOutcome,
            applied,
            billable: billingBasis,
          },
        });
      }
      await appendEvent(tx, run, eventId, CAPTCHA_SETTLED, settlement);
      return Object.freeze({ settled: true as const, replay: false as const, ...settlement });
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
  }

  async recordPlan(rawWorkRef: string, rawWorkerId: string, rawState: unknown, rawPlanned: PlannedExecution, rawPlanningAttemptRef?: string) {
    const workRef = boundedOpaque(rawWorkRef, "workRef");
    const workerId = boundedOpaque(rawWorkerId, "workerId");
    const state = parseCanonicalStructuredPageState(rawState);
    const plan = validateRecordedPlan(rawPlanned, state);
    return this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${`fulfillment-work:${workRef}`}))`);
      const request = await tx.platformRunEvent.findUnique({ where: { id: workRef } });
      if (!request || request.eventType !== WORK_REQUESTED) throw new NotFoundException("FULFILLMENT_WORK_NOT_FOUND");
      const work = parseWork(request.payload);
      const settled = await tx.platformRunEvent.findUnique({ where: { id: settledEventId(workRef) } });
      if (settled) throw new ConflictException("FULFILLMENT_PLANNING_ALREADY_SETTLED");
      const run = await tx.platformRun.findUnique({ where: { id: request.runId } });
      const claim = run ? await latestWorkClaim(tx, run.id, workRef) : null;
      const accepted = await tx.platformRunEvent.findUnique({ where: { id: acceptedEventId(work.fulfillmentRef) } });
      if (!run || !claim || claim.workerId !== workerId || claim.generation !== work.generation || Date.parse(claim.claimExpiresAt) <= this.now().getTime() || !accepted) throw new ConflictException("FULFILLMENT_PLANNING_CLAIM_STALE");
      const intent = parseAccepted(accepted.payload).intent;
      if (state.site.siteId !== intent.siteId || state.site.location.origin !== intent.canonicalOrigin) throw new ConflictException("FULFILLMENT_PLANNING_STATE_SCOPE_INVALID");
      const attemptRef = rawPlanningAttemptRef
        ? boundedOpaque(rawPlanningAttemptRef, "planningAttemptRef")
        : await latestPreparedAttemptRef(tx, run.id, workRef, state, plan.plan.planType);
      if (!attemptRef) throw new ConflictException("FULFILLMENT_PLANNING_NOT_PREPARED");
      if (!await tx.platformRunEvent.findUnique({ where: { id: attemptRef } })) throw new ConflictException("FULFILLMENT_PLANNING_NOT_PREPARED");
      const eventId = planningPlanEventId(attemptRef);
      const existing = await tx.platformRunEvent.findUnique({ where: { id: eventId } });
      const prepared = parsePlanningPrepared((await tx.platformRunEvent.findUnique({ where: { id: attemptRef } }))!.payload);
      const payload = { schemaVersion: "adapter-research-plan/v1", planningAttemptRef: attemptRef, ordinal: prepared.ordinal, workRef, fulfillmentRef: work.fulfillmentRef, sourceState: prepared.sourceState, planned: plan };
      if (existing) {
        const replay = parsePlanningAttemptEvent(existing.eventType, existing.payload);
        if (!("plan" in replay)) throw new ConflictException("FULFILLMENT_PLANNING_OUTCOME_CONFLICT");
        const activeClaim = await renewClaimAtPlanningCheckpoint(tx, run, work, claim, attemptRef, "PLAN", this.now());
        return { eventId, recorded: false, existing: replay, claimExpiresAt: activeClaim.claimExpiresAt } as const;
      }
      await appendEvent(tx, run, eventId, ADAPTER_RESEARCH_PLAN, payload);
      const activeClaim = await renewClaimAtPlanningCheckpoint(tx, { ...run, version: run.version + 1 }, work, claim, attemptRef, "PLAN", this.now());
      return { eventId, recorded: true, existing: Object.freeze({ ...plan, planningState: state }), claimExpiresAt: activeClaim.claimExpiresAt } as const;
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
  }

  async recordPlanningStop(rawWorkRef: string, rawWorkerId: string, rawState: unknown, planType: TypedExecutionPlan["planType"], rawStop: PlanningStop, rawPlanningAttemptRef?: string) {
    const workRef = boundedOpaque(rawWorkRef, "workRef");
    const workerId = boundedOpaque(rawWorkerId, "workerId");
    const state = parseCanonicalStructuredPageState(rawState);
    const stop = parsePlanningStop(rawStop);
    const context = await this.planningContext(workRef, workerId, state);
    const attemptRef = rawPlanningAttemptRef
      ? boundedOpaque(rawPlanningAttemptRef, "planningAttemptRef")
      : await this.prisma.$transaction((tx) => latestPreparedAttemptRef(tx, context.runId, workRef, context.state, planType), { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
    if (!attemptRef) throw new ConflictException("FULFILLMENT_PLANNING_NOT_PREPARED");
    const eventId = planningOutcomeEventId(attemptRef);
    return this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${`fulfillment-work:${workRef}`}))`);
      const existingPlan = await tx.platformRunEvent.findUnique({ where: { id: planningPlanEventId(attemptRef) } });
      if (existingPlan) return Object.freeze({ eventId: existingPlan.id, recorded: false, existing: parsePlanningAttemptEvent(existingPlan.eventType, existingPlan.payload) });
      const existing = await tx.platformRunEvent.findUnique({ where: { id: eventId } });
      if (existing) return Object.freeze({ eventId, recorded: false, existing: parsePlanningAttemptEvent(existing.eventType, existing.payload) });
      const prepared = await tx.platformRunEvent.findUnique({ where: { id: attemptRef } });
      if (!prepared) throw new ConflictException("FULFILLMENT_PLANNING_NOT_PREPARED");
      const preparedPayload = parsePlanningPrepared(prepared.payload);
      const request = await tx.platformRunEvent.findUnique({ where: { id: workRef } });
      const run = request ? await tx.platformRun.findUnique({ where: { id: request.runId } }) : null;
      const work = request ? parseWork(request.payload) : null;
      const claim = run ? await latestWorkClaim(tx, run.id, workRef) : null;
      if (!request || !run || !work) throw new NotFoundException("FULFILLMENT_WORK_NOT_FOUND");
      if (!claim || claim.workerId !== workerId || claim.generation !== work.generation || Date.parse(claim.claimExpiresAt) <= this.now().getTime()) throw new ConflictException("FULFILLMENT_PLANNING_CLAIM_STALE");
      const payload = { schemaVersion: "fulfillment-planning-outcome/v1", planningAttemptRef: attemptRef, workRef, fulfillmentRef: context.fulfillmentRef, planType, semanticStateHash: context.state.hashes.semanticStateHash, sourceState: preparedPayload.sourceState, ordinal: preparedPayload.ordinal, result: stop };
      await appendEvent(tx, run, eventId, PLANNING_OUTCOME, payload);
      const activeClaim = await renewClaimAtPlanningCheckpoint(tx, { ...run, version: run.version + 1 }, work, claim, attemptRef, "STOP", this.now());
      return Object.freeze({ eventId, recorded: true, existing: Object.freeze({ ...stop, planningState: context.state }), claimExpiresAt: activeClaim.claimExpiresAt });
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
  }

  async registrationResourceContext(rawWorkRef: string, rawWorkerId: string, state: ReturnType<typeof parseCanonicalStructuredPageState>) {
    const context = await this.planningContext(rawWorkRef, rawWorkerId, state);
    return this.prisma.$transaction(async (tx) => {
      const workRef = boundedOpaque(rawWorkRef, "workRef");
      const workerId = boundedOpaque(rawWorkerId, "workerId");
      const request = await tx.platformRunEvent.findUnique({ where: { id: workRef } });
      if (!request) throw new NotFoundException("FULFILLMENT_WORK_NOT_FOUND");
      const work = parseWork(request.payload);
      if (work.kind !== "REGISTER" || state.progress.businessCheckpoint !== "REGISTRATION_PREFILL_READY") throw new ConflictException("REGISTRATION_PREFILL_READY_REQUIRED");
      const capability = inspectCurrentRegistrationPrefillCapability(state);
      if (state.page.kind !== "REGISTRATION" || !capability.ready) throw new ConflictException(capability.ready ? "REGISTRATION_PREFILL_READY_REQUIRED" : capability.code);
      const capturedAt = Date.parse(state.capturedAt);
      const age = this.now().getTime() - capturedAt;
      if (!Number.isFinite(capturedAt) || age < -5_000 || age > CURRENT_STATE_MAX_AGE_MS) throw new ConflictException("REGISTRATION_PREFILL_STATE_STALE");
      const run = await tx.platformRun.findUnique({ where: { id: request.runId } });
      const claim = run ? await latestWorkClaim(tx, run.id, workRef) : null;
      const attempt = run ? await tx.placementConveyorAttempt.findUnique({ where: { platformRunId: run.id }, include: { conveyor: { select: { status: true, policy: true } } } }) : null;
      if (!run || !claim || !claimMatchesFence(claim, work, workerId, attempt, this.now(), ["RUNNING"])) throw new ConflictException("FULFILLMENT_PLANNING_CLAIM_STALE");
      // A prior submit on this site may already have created the account. A
      // fresh registration there would be a second signup; only an explicit
      // recovery of that credential, or main's explicit ceiling-1 canary
      // override acknowledging the exact predecessors present at start (K4),
      // may proceed. Any unacknowledged predecessor (including a race after
      // start) still refuses.
      const priorSubmitted = (await tx.siteAccountCredential.findMany({
        where: { siteId: state.site.siteId, sourceLane: "VNEXT", status: "submitted", confirmedAt: null },
        select: { id: true, runId: true, status: true, confirmedAt: true, firstSubmittedAt: true, sourceLane: true, mutationIntentId: true },
      })).filter((credential) => credential.runId !== run.id);
      // Fail closed: an intent that is missing or cannot be matched leaves the
      // credential unresolved; only a positively known other outcome passes.
      const intentIds = priorSubmitted.flatMap((credential) => credential.mutationIntentId ? [credential.mutationIntentId] : []);
      const intents = intentIds.length ? (await tx.placementMutationIntent.findMany({
        where: { id: { in: intentIds } },
        select: { id: true, operation: true, status: true, reconciliationCode: true },
      })).filter((intent) => intent.operation === "REGISTRATION_SUBMIT") : [];
      const registrationIntents = new Map(intents.map((intent) => [intent.id, intent]));
      const acknowledgedPredecessors = acknowledgedRegistrationPredecessorSet(attempt?.conveyor.policy);
      if (priorSubmitted.some((credential) => isUnresolvedSubmittedBrowserCredential(credential, registrationIntents)
        && !acknowledgedPredecessors.has(projectAccountRef(credential.id)))) {
        throw new ConflictException("REGISTRATION_SUBMITTED_ACCOUNT_RECOVERY_REQUIRED");
      }
      const accepted = await tx.platformRunEvent.findUnique({ where: { id: acceptedEventId(work.fulfillmentRef) } });
      const latest = await tx.platformRunEvent.findFirst({ where: { runId: request.runId, eventType: STATE, payload: { path: ["fulfillmentRef"], equals: work.fulfillmentRef } }, orderBy: { sequence: "desc" } });
      if (!accepted || !latest) throw new ConflictException("REGISTRATION_PREFILL_STATE_MISSING");
      const durable = parseStatePayload(latest.payload, work.fulfillmentRef);
      if (durable.latestPageState?.progress.businessCheckpoint !== "REGISTRATION_PREFILL_READY") throw new ConflictException("REGISTRATION_PREFILL_STATE_STALE");
      const intent = parseAccepted(accepted.payload).intent;
      const eventId = structuredPageStateEventId(workRef, state);
      const existing = await tx.platformRunEvent.findUnique({ where: { id: eventId } });
      if (!existing) await appendEvent(tx, run, eventId, "STRUCTURED_PAGE_STATE", state);
      else if (contentHash(existing.payload) !== contentHash(state)) throw new ConflictException("REGISTRATION_PREFILL_STATE_CONFLICT");
      return Object.freeze({ ...context, state, currentStateRef: eventId, domain: intent.domain });
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
  }

  /** The fulfillment's own mailbox reservation for a RUNNING VERIFY_EMAIL claim, read server-side (never from the
   * worker): what the mail wait polls through (D2), the instant it stops being usable, and the shapes this run's route
   * can admit (D6). An owned, bound reservation that has run out (or is inside its last minimum wait) is
   * EMAIL_VERIFICATION_RESERVATION_ENDED; a binding failure is EMAIL_VERIFICATION_RESERVATION_INVALID. Read on its own
   * (the wait and consume services read it before they issue or consume), it retries a rolled-back read for its share of
   * the callback's budget (PGB-02). */
  async verificationResourceContext(rawWorkRef: string, rawWorkerId: string, retryDeadline?: number): Promise<VerificationResourceContext> {
    // The optional deadline lets a caller that shares one callback budget (claimVerificationArtifact) read the context
    // through this public method, exactly as verificationResourceContextUntil did; omitted, it is the context's own share.
    return this.verificationResourceContextUntil(rawWorkRef, rawWorkerId, retryDeadline ?? emailVerificationRetryDeadline(EMAIL_VERIFICATION_CONTEXT_RETRY_BUDGET_MS));
  }

  /** ACTIVATION_ONLY only (Family 11): claims the owner record's one mail wait for this work, atomically, after
   * re-deriving the whole verification resource context and activation authority in the same transaction. Ordinary
   * runs never call it (it refuses a context without activation); a second call, even by the same work, is refused. */
  async claimActivationMailWait(rawWorkRef: string, rawWorkerId: string): Promise<ActivationVerificationResourceContext> {
    const workRef = boundedOpaque(rawWorkRef, "workRef");
    const workerId = boundedOpaque(rawWorkerId, "workerId");
    return this.prisma.$transaction(async (tx) => {
      const context = await this.verificationResourceContextTx(tx, workRef, workerId);
      if (!isActivationVerificationResourceContext(context)) throw new ConflictException("EMAIL_VERIFICATION_ACTIVATION_AUTHORITY_INVALID");
      await claimActivationMailWaitTx(tx, context.activation.authorizationId, workRef, this.now());
      return context;
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
  }

  /** The verification resource context, its rolled-back read retried until the caller's callback deadline. */
  private async verificationResourceContextUntil(rawWorkRef: string, rawWorkerId: string, retryDeadline: number): Promise<VerificationResourceContext> {
    const workRef = boundedOpaque(rawWorkRef, "workRef");
    const workerId = boundedOpaque(rawWorkerId, "workerId");
    return retryEmailVerificationTransaction(() => this.prisma.$transaction(
      (tx) => this.verificationResourceContextTx(tx, workRef, workerId),
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    ), { deadline: retryDeadline });
  }

  /** The verification resource context read inside the caller's transaction (the body of verificationResourceContextUntil,
   * shared with claimActivationMailWait and the activation re-check of claimVerificationArtifact). */
  private async verificationResourceContextTx(tx: Prisma.TransactionClient, workRef: string, workerId: string): Promise<VerificationResourceContext> {
      const now = this.now();
      const request = await tx.platformRunEvent.findUnique({ where: { id: workRef } });
      if (!request || request.eventType !== WORK_REQUESTED) throw new NotFoundException("FULFILLMENT_WORK_NOT_FOUND");
      const work = parseWork(request.payload);
      if (work.kind !== "VERIFY_EMAIL") throw new ConflictException("EMAIL_VERIFICATION_WORK_KIND_INVALID");
      // PG-W5-R0-01: a work whose fact is settled waits for, issues and consumes nothing more.
      await assertEmailVerificationWorkUnsettledTx(tx, workRef);
      const claim = await latestWorkClaim(tx, request.runId, workRef);
      const attempt = await tx.placementConveyorAttempt.findUnique({ where: { platformRunId: request.runId }, include: { conveyor: { select: { status: true, policy: true } } } });
      // Defence in depth beside the claim gate: a login recovery (ACCOUNT_ONLY) never reads mail; an owner-authorized
      // activation (ACTIVATION_ONLY) reads only through its owner record's exact reservation (below).
      const marker = parseAccountRecoveryMarker(record(attempt?.conveyor.policy).accountRecovery);
      if (marker === "INVALID" || marker?.mode === "ACCOUNT_ONLY") throw new ConflictException("ACCOUNT_RECOVERY_MAIL_VERIFICATION_FORBIDDEN");
      if (!claim || !attempt || !claimMatchesFence(claim, work, workerId, attempt, now, ["RUNNING"])) throw new ConflictException("EMAIL_VERIFICATION_CLAIM_STALE");
      const run = await tx.platformRun.findUnique({ where: { id: request.runId }, select: { adapterVersionId: true } });
      if (!run) throw new NotFoundException("FULFILLMENT_RUN_NOT_FOUND");
      // PG-W5-R0-02: the route (which selects the worker's observer and the admitted shapes) is the run's lineage; an
      // attempt route that disagrees with it is a binding failure, refused before anything is read or polled.
      const route = emailVerificationRouteOfRun(run, attempt);
      const latest = await tx.platformRunEvent.findFirst({ where: { runId: request.runId, eventType: STATE, payload: { path: ["fulfillmentRef"], equals: work.fulfillmentRef } }, orderBy: { sequence: "desc" } });
      if (!latest) throw new ConflictException("EMAIL_VERIFICATION_STATE_MISSING");
      const state = parseStatePayload(latest.payload, work.fulfillmentRef);
      if (marker?.mode === "ACTIVATION_ONLY") {
        // No saved login session exists or is needed: the activation never logs in.
        if (state.accountRecovery?.mode !== "ACTIVATION_ONLY" || state.accountRecovery.reservationLifecycleId !== marker.reservationLifecycleId
          || state.accountState !== "VERIFICATION_REQUIRED" || state.mailboxLeaseRef !== marker.reservationLifecycleId
          || state.credentialRef !== marker.credentialId || !state.latestPageState || !attempt.siteId) {
          throw new ConflictException("EMAIL_VERIFICATION_RESOURCE_NOT_READY");
        }
        const accepted = await tx.platformRunEvent.findUnique({ where: { id: acceptedEventId(work.fulfillmentRef) } });
        if (!accepted) throw new ConflictException("EMAIL_VERIFICATION_STATE_MISSING");
        const authority = await activationAuthorityTx(tx, {
          conveyorId: attempt.conveyorId, policy: attempt.conveyor.policy, credentialId: marker.credentialId, siteId: attempt.siteId,
          domain: parseAccepted(accepted.payload).intent.domain, reservationLifecycleId: marker.reservationLifecycleId, now,
        });
        const lineage = authority.lineage;
        const activationContext: ActivationVerificationResourceContext = Object.freeze({
          runId: request.runId,
          fulfillmentRef: work.fulfillmentRef,
          executionOperationHash: lineage.receipt.executionOperationHash,
          brokerReservationId: lineage.lifecycle.brokerReservationId,
          reservationLifecycleId: lineage.lifecycle.id,
          siteId: lineage.siteId,
          mailboxId: lineage.emailAccountId,
          recipient: lineage.recipient,
          since: lineage.receipt.freshnessAfter,
          allowedHosts: [...lineage.receipt.allowedHosts],
          pageState: state.latestPageState,
          domain: lineage.domain,
          // The owner record's own expiry bounds the wait (the swept lifecycle has none left).
          reservationUsableUntil: authority.row.expiresAt,
          // RULINGS section 4: the route is decided as for any run (the run's lineage, PG-W5-R0-02 above); an activation
          // admits one magic link only, whatever its route.
          route,
          admittedShapes: Object.freeze(["MAGIC_LINK" as const]),
          activation: Object.freeze({ authorizationId: authority.row.id, domain: lineage.domain, mailWaitWorkRef: authority.row.mailWaitWorkRef }),
        });
        return activationContext;
      }
      if (state.accountState !== "VERIFICATION_REQUIRED" || !state.mailboxLeaseRef || !state.authStateRef || !state.latestPageState) throw new ConflictException("EMAIL_VERIFICATION_RESOURCE_NOT_READY");
      const lifecycle = await usableVerificationReservationTx(tx, { runId: request.runId, fulfillmentRef: work.fulfillmentRef, state, now, distinguishEnded: true });
      const email = await tx.emailAccount.findUnique({ where: { id: lifecycle.receipt.emailAccountId }, select: { email: true } });
      if (!email?.email) throw new ConflictException("EMAIL_VERIFICATION_MAILBOX_INVALID");
      const allowedHosts = Array.isArray(lifecycle.receipt.allowedHosts) ? lifecycle.receipt.allowedHosts.filter((value): value is string => typeof value === "string") : [];
      if (!allowedHosts.length) throw new ConflictException("EMAIL_VERIFICATION_HOST_POLICY_INVALID");
      // KNOWN keeps adapter-identity authority (A4). Every other route is the candidate route: only a candidate the
      // attempt records as VNEXT_CANDIDATE_READY can declare anything, so any other attempt admits nothing.
      const declared = route === "CANDIDATE" ? await candidateEmailVerificationDeclarationTx(tx, attempt) : undefined;
      // Read compatibility (decision Q8): a KNOWN run whose stored adapter contract carries the served emailVerification
      // declaration admits only the shapes that declaration proved, the same check KNOWN admission applies
      // (VNEXT_ADAPTER_EMAIL_VERIFICATION_NOT_PROVEN), so no value is waited for or issued that admission must refuse.
      // A contract without the field (every row main compiled), or one that does not parse, passes nothing: main's
      // both shapes, and admission still refuses an unparsable contract.
      const knownProven = route === "KNOWN" && run.adapterVersionId
        ? parseVNextSemanticAdapter((await tx.adapterVersion.findUnique({ where: { id: run.adapterVersionId }, select: { contract: true } }))?.contract)?.emailVerification?.proven
        : undefined;
      return Object.freeze({
        runId: request.runId,
        fulfillmentRef: work.fulfillmentRef,
        executionOperationHash: lifecycle.receipt.executionOperationHash,
        brokerReservationId: lifecycle.brokerReservationId,
        reservationLifecycleId: lifecycle.id,
        siteId: lifecycle.receipt.siteId,
        mailboxId: lifecycle.receipt.emailAccountId,
        recipient: email.email.trim().toLowerCase(),
        since: lifecycle.receipt.freshnessAfter,
        allowedHosts,
        pageState: state.latestPageState,
        domain: lifecycle.receipt.domain,
        reservationUsableUntil: lifecycle.usableUntil,
        route,
        admittedShapes: admittedEmailVerificationShapes(route, declared, knownProven),
      });
  }

  async recordVerificationArtifactIssued(rawWorkRef: string, rawWorkerId: string, rawArtifactId: string, kind: "OTP" | "URL") {
    // The wait read the context on its own before it polled; the context re-read and the ISSUED event share the rest
    // of the callback's budget (PGB-02).
    const retryDeadline = emailVerificationRetryDeadline(EMAIL_VERIFICATION_CALLBACK_RETRY_BUDGET_MS - EMAIL_VERIFICATION_CONTEXT_RETRY_BUDGET_MS);
    const workRef = boundedOpaque(rawWorkRef, "workRef");
    const workerId = boundedOpaque(rawWorkerId, "workerId");
    const artifactId = boundedOpaque(rawArtifactId, "artifactId");
    const context = await this.verificationResourceContextUntil(workRef, workerId, retryDeadline);
    // Never issue what this route cannot admit (D6): no ISSUED event, so no value can ever be bound to it. The mail
    // service answers the same before it returns a value; this keeps the durable record honest on its own.
    const shape = kind === "URL" ? "MAGIC_LINK" : "OTP";
    if (!context.admittedShapes.includes(shape)) {
      // An ordinary KNOWN context admits fewer than both shapes only under a stored served declaration (decision Q8):
      // its own served name. An activation context (MAGIC_LINK only on either route) keeps its codes unchanged.
      if (context.route === "KNOWN" && !isActivationVerificationResourceContext(context)) throw new ConflictException("VNEXT_ADAPTER_EMAIL_VERIFICATION_NOT_PROVEN");
      throw new ConflictException(context.admittedShapes.length ? "VNEXT_CANDIDATE_EMAIL_VERIFICATION_SHAPE_UNSUPPORTED" : "VNEXT_CANDIDATE_EMAIL_VERIFICATION_NOT_DECLARED");
    }
    return retryEmailVerificationTransaction(() => this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${`fulfillment-work:${workRef}`}))`);
      const request = await tx.platformRunEvent.findUnique({ where: { id: workRef } });
      const run = request ? await tx.platformRun.findUnique({ where: { id: request.runId } }) : null;
      const work = request ? parseWork(request.payload) : null;
      if (!request || !run || !work || work.kind !== "VERIFY_EMAIL") throw new ConflictException("EMAIL_VERIFICATION_WORK_KIND_INVALID");
      // PG-W5-R0-01, under the work lock settle also takes: a settled work issues nothing.
      await assertEmailVerificationWorkUnsettledTx(tx, workRef);
      const eventId = verificationArtifactEventId(workRef, artifactId);
      // v2 carries the reservation and site the message was accepted for, from the server-side context, never from
      // the worker, so the binder can tie the artifact to them. An in-flight v1 record conflicts (fails closed).
      const payload = { schemaVersion: "fulfillment-verification-artifact/v2", fulfillmentRef: work.fulfillmentRef, workRef, artifactId, kind, reservationLifecycleId: context.reservationLifecycleId, siteId: context.siteId };
      const existing = await tx.platformRunEvent.findUnique({ where: { id: eventId } });
      if (existing) {
        if (contentHash(existing.payload) !== contentHash(payload)) throw new ConflictException("EMAIL_VERIFICATION_ARTIFACT_CONFLICT");
        return Object.freeze({ artifactRef: artifactId, recorded: false as const });
      }
      await appendEvent(tx, run, eventId, VERIFICATION_ARTIFACT_ISSUED, payload);
      return Object.freeze({ artifactRef: artifactId, recorded: true as const });
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable }), { deadline: retryDeadline });
  }

  async claimVerificationArtifact(rawWorkRef: string, rawWorkerId: string, rawArtifactId: string) {
    // The consume service read the context on its own first; the context re-read and the marker share the rest of the
    // callback's budget (PGB-02).
    const retryDeadline = emailVerificationRetryDeadline(EMAIL_VERIFICATION_CALLBACK_RETRY_BUDGET_MS - EMAIL_VERIFICATION_CONTEXT_RETRY_BUDGET_MS);
    const workRef = boundedOpaque(rawWorkRef, "workRef");
    const workerId = boundedOpaque(rawWorkerId, "workerId");
    const artifactId = boundedOpaque(rawArtifactId, "artifactId");
    // Read through the public method (same deadline as before) so the precheck's activation mode is what the marker
    // transaction below compares against.
    const precheck = await this.verificationResourceContext(workRef, workerId, retryDeadline);
    const precheckActivation = isActivationVerificationResourceContext(precheck);
    // Retried when PostgreSQL rolls it back (PG-R0-01): the marker is idempotent, and the claim and intent are read again.
    return retryEmailVerificationTransaction(() => this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${`fulfillment-work:${workRef}`}))`);
      const request = await tx.platformRunEvent.findUnique({ where: { id: workRef } });
      // Family 11 (d723781, b6cb990, bad3264): an owner-authorized activation also locks its run row here, right after the
      // work lock and before every mutable read below: the marker append writes this row, so with the lock taken first
      // nothing in this transaction waits after its reads, and a change committed during any wait is seen by them. The
      // work request and the policy marker are immutable, so reading them before the lock is safe. A run whose mode
      // differs from the precheck's never writes a marker (the isolation level below follows the precheck). Ordinary runs
      // are unchanged.
      const markerAttempt = request ? await tx.placementConveyorAttempt.findUnique({ where: { platformRunId: request.runId }, select: { conveyor: { select: { policy: true } } } }) : null;
      const activation = parseAccountRecoveryMarker(record(markerAttempt?.conveyor.policy).accountRecovery) !== null;
      if (activation !== precheckActivation) throw new ConflictException("EMAIL_VERIFICATION_ACTIVATION_AUTHORITY_INVALID");
      if (request && activation) await tx.$queryRaw(Prisma.sql`SELECT "id", "version" FROM "PlatformRun" WHERE "id" = ${request.runId} FOR NO KEY UPDATE`);
      const run = request ? await tx.platformRun.findUnique({ where: { id: request.runId } }) : null;
      const work = request ? parseWork(request.payload) : null;
      if (!request || !run || !work || work.kind !== "VERIFY_EMAIL") throw new ConflictException("EMAIL_VERIFICATION_WORK_KIND_INVALID");
      // PG-W5-R0-01, under the work lock settle also takes: a settled work declares no dispatch.
      await assertEmailVerificationWorkUnsettledTx(tx, workRef);
      // The dispatch marker is only for an artifact admission claimed for this exact run, work and fulfillment, while
      // its intent has not settled. A claim bound elsewhere is reuse; no claim, or a settled intent, is not admitted.
      // A missing in-process broker entry (an API restart between wait and consume) is not reuse: the claim decides.
      const claim = /^[a-f0-9]{24}$/u.test(artifactId) ? await tx.platformRunEvent.findUnique({ where: { id: verificationArtifactClaimEventId(artifactId) } }) : null;
      if (!claim || claim.eventType !== VERIFICATION_ARTIFACT_CLAIMED) throw new ConflictException("EMAIL_VERIFICATION_ARTIFACT_NOT_ADMITTED");
      const claimed = asOptionalRecord(claim.payload);
      if (claim.runId !== run.id || claimed.runId !== run.id || claimed.workRef !== workRef || claimed.fulfillmentRef !== work.fulfillmentRef || claimed.artifactId !== artifactId) {
        throw new ConflictException("EMAIL_VERIFICATION_ARTIFACT_REUSED");
      }
      const claimedIntent = typeof claimed.mutationIntentRef === "string"
        ? await tx.placementMutationIntent.findUnique({ where: { id: claimed.mutationIntentRef }, select: { runId: true, fulfillmentRef: true, operation: true, status: true } })
        : null;
      if (!claimedIntent || claimedIntent.runId !== run.id || claimedIntent.fulfillmentRef !== work.fulfillmentRef
        || claimedIntent.operation !== "EMAIL_VERIFICATION_SUBMIT" || !["PREPARED", "DISPATCHED"].includes(claimedIntent.status)) {
        throw new ConflictException("EMAIL_VERIFICATION_ARTIFACT_NOT_ADMITTED");
      }
      // An owner-authorized activation re-checks its whole authority HERE, after the work and run-row locks and on a
      // fresh clock, in the transaction that writes the marker (b6667a1): the worker opens the link as soon as this
      // returns, so the precheck (another transaction) is not enough. Expiry, revocation, a changed recipient or
      // history, a mailbox reassignment or a newer used login refuses, and no marker is written.
      if (activation) {
        const context = await this.verificationResourceContextTx(tx, workRef, workerId);
        if (!isActivationVerificationResourceContext(context)) throw new ConflictException("EMAIL_VERIFICATION_ACTIVATION_AUTHORITY_INVALID");
      }
      const eventId = verificationArtifactConsumedEventId(workRef, artifactId);
      if (await tx.platformRunEvent.findUnique({ where: { id: eventId } })) return Object.freeze({ artifactRef: artifactId, claimed: false as const });
      await appendEvent(tx, run, eventId, VERIFICATION_ARTIFACT_CONSUMED, { schemaVersion: "fulfillment-verification-artifact-consumption/v1", fulfillmentRef: work.fulfillmentRef, workRef, artifactId });
      return Object.freeze({ artifactRef: artifactId, claimed: true as const });
    }, {
      // An activation's marker transaction is ReadCommitted: its first statement takes the work lock, and a serializable
      // snapshot would be fixed BEFORE the lock wait, hiding whatever committed meanwhile from the re-check above. Each
      // statement after the lock reads fresh. The policy marker is immutable, so the precheck's mode is the run's mode
      // (and a disagreement is refused above). Ordinary runs keep Serializable.
      isolationLevel: precheckActivation ? Prisma.TransactionIsolationLevel.ReadCommitted : Prisma.TransactionIsolationLevel.Serializable,
    }), { deadline: retryDeadline });
  }

  /**
   * Root2692 login-email-confirmation/v1: the server-side binding of one login confirmation wait, every value read from
   * the database and never from the worker (only the login intent ref is named by it, and then checked). A definite
   * refusal is a finite UNAVAILABLE reason; a missing or other-kind work, a settled work and a stale fence are 404/409.
   * READY renews the work's claim once per (login intent, claim attempt, lease generation) so the bounded wait and the
   * admit, consume, click and settle after it fit inside the claim (LOGIN_EMAIL_CONFIRMATION_CLAIM_MS), never past the
   * attempt lease or the work's age limit.
   */
  async loginEmailConfirmationWaitContext(rawWorkRef: string, rawWorkerId: string, rawLoginMutationIntentRef: unknown): Promise<LoginEmailConfirmationWaitContext> {
    const workRef = boundedOpaque(rawWorkRef, "workRef");
    const workerId = boundedOpaque(rawWorkerId, "workerId");
    return this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${`fulfillment-work:${workRef}`}))`);
      const now = this.now();
      const bound = await loginEmailConfirmationBindingTx(tx, { workRef, workerId, loginMutationIntentRef: rawLoginMutationIntentRef, now });
      if (bound.kind === "UNAVAILABLE") return bound;
      const renewed = await renewClaimAtPlanningCheckpoint(tx, bound.run, bound.work, bound.claim, `login-email-confirmation:${bound.loginMutationIntentRef}`, "LOGIN_EMAIL_CONFIRMATION", now);
      const until = Math.min(Date.parse(renewed.claimExpiresAt), bound.attemptLeaseExpiresAt.getTime());
      return Object.freeze({
        kind: "READY" as const, runId: bound.run.id, fulfillmentRef: bound.work.fulfillmentRef, siteId: bound.run.siteId as string,
        siteHost: bound.siteHost, credentialRef: bound.credentialRef, emailAccountId: bound.emailAccountId, recipient: bound.recipient,
        since: bound.since, loginMutationIntentRef: bound.loginMutationIntentRef, waitBudgetMs: Math.max(0, until - now.getTime()),
        claimExpiresAt: new Date(until).toISOString(), capabilityExpiresAtMs: bound.capabilityExpiresAtMs, nowMs: now.getTime(),
      });
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
  }

  /** Root2692: records that the code the credential's own mailbox held was issued for this work, as its artifact id
   * only (never the code). The whole binding is checked again under the work lock first; a binding that no longer holds
   * answers its UNAVAILABLE reason and records nothing. */
  async recordLoginEmailConfirmationArtifactIssued(rawWorkRef: string, rawWorkerId: string, rawLoginMutationIntentRef: unknown, rawArtifactId: string): Promise<Readonly<{ kind: "ISSUED"; artifactRef: string; recorded: boolean }> | Readonly<{ kind: "UNAVAILABLE"; reason: LoginEmailConfirmationUnavailableReason }>> {
    const workRef = boundedOpaque(rawWorkRef, "workRef");
    const workerId = boundedOpaque(rawWorkerId, "workerId");
    if (typeof rawArtifactId !== "string" || !/^[a-f0-9]{24}$/u.test(rawArtifactId)) throw new ConflictException("LOGIN_EMAIL_CONFIRMATION_ARTIFACT_INVALID");
    const artifactId = rawArtifactId;
    return this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${`fulfillment-work:${workRef}`}))`);
      const bound = await loginEmailConfirmationBindingTx(tx, { workRef, workerId, loginMutationIntentRef: rawLoginMutationIntentRef, now: this.now() });
      if (bound.kind === "UNAVAILABLE") return bound;
      const eventId = loginEmailConfirmationArtifactEventId(workRef, artifactId);
      const payload = {
        schemaVersion: "fulfillment-login-email-confirmation-artifact/v1", purpose: LOGIN_EMAIL_CONFIRMATION_PURPOSE,
        fulfillmentRef: bound.work.fulfillmentRef, workRef, artifactId, siteId: bound.run.siteId, credentialRef: bound.credentialRef,
        emailAccountId: bound.emailAccountId, loginMutationIntentRef: bound.loginMutationIntentRef,
      };
      const existing = await tx.platformRunEvent.findUnique({ where: { id: eventId } });
      if (existing) {
        if (existing.eventType !== LOGIN_EMAIL_CONFIRMATION_ARTIFACT_ISSUED || contentHash(existing.payload) !== contentHash(payload)) throw new ConflictException("LOGIN_EMAIL_CONFIRMATION_ARTIFACT_CONFLICT");
        return Object.freeze({ kind: "ISSUED" as const, artifactRef: artifactId, recorded: false });
      }
      await appendEvent(tx, bound.run, eventId, LOGIN_EMAIL_CONFIRMATION_ARTIFACT_ISSUED, payload);
      return Object.freeze({ kind: "ISSUED" as const, artifactRef: artifactId, recorded: true });
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
  }

  /** Root2692: the single-use marker of the admitted login confirmation artifact, after admission and before the one
   * click (mirrors claimVerificationArtifact). Only the CLAIMED artifact bound to a PREPARED or DISPATCHED
   * LOGIN_EMAIL_CONFIRMATION_SUBMIT of this run, work and fulfillment; a replay answers claimed:false. It marks no
   * intent DISPATCHED: like the e-mail verification marker, it states the click is about to happen, and the settled
   * report decides how the intent ends. */
  async claimLoginEmailConfirmationArtifact(rawWorkRef: string, rawWorkerId: string, rawArtifactId: unknown) {
    const workRef = boundedOpaque(rawWorkRef, "workRef");
    const workerId = boundedOpaque(rawWorkerId, "workerId");
    if (typeof rawArtifactId !== "string" || !/^[a-f0-9]{24}$/u.test(rawArtifactId)) throw new ConflictException("LOGIN_EMAIL_CONFIRMATION_ARTIFACT_NOT_ADMITTED");
    const artifactId = rawArtifactId;
    return this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${`fulfillment-work:${workRef}`}))`);
      const request = await tx.platformRunEvent.findUnique({ where: { id: workRef } });
      if (!request || request.eventType !== WORK_REQUESTED) throw new NotFoundException("FULFILLMENT_WORK_NOT_FOUND");
      const work = parseWork(request.payload);
      if (work.kind !== "CLEAN_LOGIN") throw new ConflictException("LOGIN_EMAIL_CONFIRMATION_WORK_KIND_INVALID");
      if (await tx.platformRunEvent.findUnique({ where: { id: settledEventId(workRef) }, select: { id: true } })) throw new ConflictException("LOGIN_EMAIL_CONFIRMATION_WORK_ALREADY_SETTLED");
      const run = await tx.platformRun.findUnique({ where: { id: request.runId } });
      if (!run) throw new NotFoundException("FULFILLMENT_RUN_NOT_FOUND");
      const claim = await latestWorkClaim(tx, run.id, workRef);
      const attempt = await tx.placementConveyorAttempt.findUnique({ where: { platformRunId: run.id }, include: { conveyor: { select: { status: true } } } });
      if (!claim || !attempt || !claimMatchesFence(claim, work, workerId, attempt, this.now(), ["RUNNING"])) throw new ConflictException("LOGIN_EMAIL_CONFIRMATION_CLAIM_STALE");
      const claimed = await tx.platformRunEvent.findUnique({ where: { id: loginEmailConfirmationClaimEventId(artifactId) } });
      if (!claimed || claimed.eventType !== LOGIN_EMAIL_CONFIRMATION_ARTIFACT_CLAIMED) throw new ConflictException("LOGIN_EMAIL_CONFIRMATION_ARTIFACT_NOT_ADMITTED");
      const bound = asOptionalRecord(claimed.payload);
      if (claimed.runId !== run.id || bound.runId !== run.id || bound.workRef !== workRef || bound.fulfillmentRef !== work.fulfillmentRef || bound.artifactId !== artifactId) {
        throw new ConflictException("LOGIN_EMAIL_CONFIRMATION_ARTIFACT_REUSED");
      }
      const intent = typeof bound.mutationIntentRef === "string"
        ? await tx.placementMutationIntent.findUnique({ where: { id: bound.mutationIntentRef } })
        : null;
      if (!intent || intent.runId !== run.id || intent.fulfillmentRef !== work.fulfillmentRef || intent.operation !== LOGIN_EMAIL_CONFIRMATION_SUBMIT
        || intent.sourceLane !== "VNEXT" || !["PREPARED", "DISPATCHED"].includes(intent.status)) {
        throw new ConflictException("LOGIN_EMAIL_CONFIRMATION_ARTIFACT_NOT_ADMITTED");
      }
      const eventId = loginEmailConfirmationConsumedEventId(workRef, artifactId);
      if (await tx.platformRunEvent.findUnique({ where: { id: eventId } })) return Object.freeze({ artifactRef: artifactId, claimed: false as const });
      await appendEvent(tx, run, eventId, LOGIN_EMAIL_CONFIRMATION_ARTIFACT_CONSUMED, { schemaVersion: "fulfillment-login-email-confirmation-consumption/v1", fulfillmentRef: work.fulfillmentRef, workRef, artifactId, mutationIntentRef: intent.id });
      return Object.freeze({ artifactRef: artifactId, claimed: true as const });
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable }).then((result) => {
      // Root2722: consumed (now or before) is single use; the value is never needed again in this process.
      forgetLoginEmailConfirmationBinding(artifactId);
      return result;
    });
  }

  /** Whether a work is an e-mail verification, from its immutable request event (read outside any transaction, so a
   * settlement can choose its retry policy before it starts). An unreadable or missing request is not. */
  private async emailVerificationWork(workRef: string) {
    const request = await this.prisma.platformRunEvent.findUnique({ where: { id: workRef }, select: { eventType: true, payload: true } });
    if (!request || request.eventType !== WORK_REQUESTED) return false;
    try { return parseWork(request.payload).kind === "VERIFY_EMAIL"; } catch { return false; }
  }

  private async claimResult(
    tx: Prisma.TransactionClient,
    run: { id: string; version: number; budgetMaxUsd: unknown; intentId?: string | null; cohortId?: string | null; policyVersion?: string | null },
    attempt: any,
    work: OrdinaryWork,
    claim: ClaimPayload,
    crashMutation: ActiveCrashRecoveryMutation | null,
  ): Promise<DurableFulfillmentClaim> {
    const accepted = await tx.platformRunEvent.findUnique({ where: { id: acceptedEventId(work.fulfillmentRef) } });
    if (!accepted) throw new NotFoundException("FULFILLMENT_NOT_FOUND");
    const payload = parseAccepted(accepted.payload);
    const latest = await tx.platformRunEvent.findFirst({ where: { runId: run.id, eventType: STATE, payload: { path: ["fulfillmentRef"], equals: work.fulfillmentRef } }, orderBy: { sequence: "desc" } });
    const state = latest ? parseStatePayload(latest.payload, work.fulfillmentRef) : payload.state;
    const crashRecovery = crashMutation ? await buildCrashRecoveryContext(tx, run, work, state, crashMutation) : null;
    const effectiveState = crashRecovery?.state ?? state;
    const effectiveWorkKind: WorkKind = crashRecovery ? "RECONCILE" : work.kind;
    const anonymousPublicVerification = effectiveWorkKind === "VERIFY_PUBLIC";
    const policy = record(attempt.conveyor.policy);
    const providerCostForecast = parseProjectRouteCostForecast(policy.providerCostForecast);
    if (attempt.conveyor.projectRunId && (!providerCostForecast || providerCostForecast.status !== "READY")) throw new ConflictException("PROJECT_PROVIDER_COST_FORECAST_REQUIRED");
    const allowedEffects = policy.executionScope === "READONLY" || policy.allowedEffects === "READONLY" ? "READONLY" : "LIVE";
    const accounts = record(policy.existingAccountsByDomain);
    const account = accounts[payload.intent.domain] ? record(accounts[payload.intent.domain]) : {};
    const candidateReplayContract = await candidateCanaryReplayContract(tx, attempt, this.now(), this.config?.get<string>("VERIFLOW_BUILD_SHA")?.trim(), ["RECONCILE", "VERIFY_PUBLIC"].includes(effectiveWorkKind) ? "READ_ONLY_CLOSURE" : "EXECUTION");
    const knownAccountRoute = attempt.route === "KNOWN" ? parseVNextSemanticAdapter(attempt.adapterVersion?.contract)?.accountRoute ?? null : null;
    const accountlessExecution = knownAccountRoute === "ACCOUNTLESS" || candidateReplayContract?.accountRoute === "ACCOUNTLESS";
    // Once the reducer has rejected an existing account, that historical
    // credential is no longer execution authority.  Fresh registration must
    // bind only the credential created for this fulfillment.
    const policyCredentialId = anonymousPublicVerification || accountlessExecution || effectiveState.accountRoute === "FRESH_REGISTRATION" || effectiveState.accountRoute === "ACCOUNTLESS"
      ? null
      : typeof account.credentialId === "string" ? account.credentialId : null;
    const executionAccountRouteKind = accountlessExecution ? "ACCOUNTLESS" as const
      : policyCredentialId ? "EXISTING_CREDENTIAL" as const
        : knownAccountRoute === "ACCOUNT_REQUIRED" || candidateReplayContract?.accountRoute === "ACCOUNT_REQUIRED"
          ? "FRESH_REGISTRATION" as const : null;
    const credentialId = anonymousPublicVerification ? null : policyCredentialId ?? effectiveState.credentialRef;
    const credential = credentialId ? await tx.siteAccountCredential.findUnique({ where: { id: credentialId }, include: { emailAccount: { select: { id: true, email: true, status: true, secretRef: true } } } }) : null;
    const freshCredential = Boolean(credentialId && !policyCredentialId);
    const allocatedRegistrationReconciliation = credential?.status === "allocated"
      && await isExactAllocatedRegistrationReconciliation(tx, run.id, work, effectiveState, credential.id, payload.intent.siteId);
    const loginIdentifierRef = account.loginIdentifierRef === "USERNAME" ? "USERNAME" : "EMAIL";
    const exactContract = attempt.route === "KNOWN" ? SiteContractSchema.safeParse(attempt.adapterVersion?.contract) : null;
    const contract = exactContract?.success ? exactContract.data : null;
    const replayContract = attempt.route === "KNOWN" ? parseVNextSemanticAdapter(attempt.adapterVersion?.contract) : null;
    const advancedCaptchaAuthority = replayContract || candidateReplayContract
      ? projectAdvancedCaptchaAuthority(run.id, attempt, work, claim, allowedEffects, effectiveWorkKind, policy.captchaSolves)
      : null;
    const executor = replayContract?.executor ?? candidateReplayContract?.executor ?? { kind: "SEMANTIC_BROWSER" as const };
    // Root1425 ACCOUNT_PROOF: observe, log in once, reconcile; the bound credential only; never a reused session.
    const accountProof = accountProofScope(policy, payload.intent.domain);
    if (policy.accountRecovery !== undefined && (accountProof !== null || policy.loginEmailConfirmation !== undefined)) {
      throw new ConflictException(ACCOUNT_RECOVERY_AUTHORITY_EXCLUSIVE);
    }
    // Root1780: a LOGIN_PROOF_ONLY route runs only inside this proof scope and binds its login identifier kind; an
    // ordinary approved route keeps the EMAIL identifier. No runtime fallback to the other identifier.
    const loginProofContract = await assertLoginProofPurpose(tx, { attempt, proof: accountProof, siteId: payload.intent.siteId, runId: run.id, now: this.now() });
    if (accountProof && (!ACCOUNT_PROOF_WORK_KINDS.has(effectiveWorkKind) || policyCredentialId !== accountProof.credentialRef
      || executor.kind !== "SEMANTIC_BROWSER" || loginIdentifierRef !== (loginProofContract?.loginIdentifierRef ?? "EMAIL"))) {
      throw new ConflictException("ACCOUNT_PROOF_WORK_FORBIDDEN");
    }
    if (accountProof) await assertAccountProofSubject(tx, { credentialId: accountProof.credentialRef, siteId: payload.intent.siteId, runId: run.id, attemptId: attempt.id, currentWork: { ref: work.ref, fulfillmentRef: work.fulfillmentRef } });
    const proofAuthority = accountProof && credential ? await boundAccountProofAuthority(credential, payload.intent.domain, attempt.adapterVersionId!) : null;
    const proofObservation = proofAuthority ? accountProofObservation(proofAuthority, work.ref, work.fulfillmentRef, payload.intent.siteId, credentialId!, attempt.adapterVersionId!) : null;
    // Root2692: the separately scoped login e-mail confirmation capability travels only to a LIVE CLEAN_LOGIN of the
    // policy's existing credential, and only while it applies to that credential, the intent's canonical host and now.
    // A sibling policy key: accountProofScope reads only its own keys, and nothing hashes the conveyor policy here.
    const loginEmailConfirmation = effectiveWorkKind === "CLEAN_LOGIN" && allowedEffects === "LIVE"
      ? applicableLoginEmailConfirmationCapability(policy, policyCredentialId, payload.intent.canonicalOrigin, this.now())
      : null;
    // Root2365: a discovery runs only on the approved LOGIN_PROOF_ONLY route compiled from exactly the bound G2 evidence.
    if (proofAuthority && isIdentityDiscoveryAuthority(proofAuthority) && (!loginProofContract
      || loginProofContract.loginEvidence.id !== proofAuthority.discovery.loginEvidenceId || loginProofContract.entrypoints.login !== proofAuthority.discovery.entrypointUrl)) {
      throw new ConflictException("ACCOUNT_IDENTITY_DISCOVERY_BINDING_INVALID");
    }
    if (proofAuthority && isIdentityDiscoveryAuthority(proofAuthority) && !await identityDiscoveryOperatorBoundTx(tx, proofAuthority, { siteId: payload.intent.siteId,
      runId: run.id, credentialId: credentialId!, adapterVersionId: attempt.adapterVersionId!, startedByUserId: attempt.conveyor.createdByUserId })) {
      throw new ConflictException("ACCOUNT_IDENTITY_DISCOVERY_OPERATOR_INVALID");
    }
    const submittedLoginRecovery = executionAccountRouteKind === "EXISTING_CREDENTIAL"
      && (Boolean(accountProof) || candidateReplayContract?.planningMode === "STAGED"
        && Boolean(candidateReplayContract.routes.LOGIN?.length || candidateReplayContract.routes.REGISTRATION?.length))
      && Boolean(credential && isRecoverableSubmittedBrowserCredential(credential, loginIdentifierRef === "EMAIL"));
    const registrationLineageReady = Boolean(credential?.registrationPlanHash && credential.registrationBindingHash && credential.registrationOwnerIdentity);
    const registrationProvisionedAccount = Boolean(policyCredentialId && executor.kind === "SEMANTIC_BROWSER"
      && credential && isRegistrationProvisionedBrowserCredential(credential));
    // A USERNAME login proof types only the provisioned registration identifier; nothing else supplies a username.
    const usernameProof = Boolean(accountProof) && loginIdentifierRef === "USERNAME";
    if (usernameProof && !registrationProvisionedAccount) throw new ConflictException("ACCOUNT_PROOF_WORK_FORBIDDEN");
    // F4 (fail closed): a USERNAME browser login types only the registered identifier, which only a registration-provisioned
    // credential has. Outside a proof scope the CLEAN_LOGIN claim refuses instead of handing out a descriptor with no
    // identifier. Other work kinds type no identifier (they use saved auth state), typed-API credentials are not browser logins.
    if (!accountProof && effectiveWorkKind === "CLEAN_LOGIN" && policyCredentialId && loginIdentifierRef === "USERNAME" && executor.kind === "SEMANTIC_BROWSER"
      && !registrationProvisionedAccount) throw new ConflictException("EXISTING_ACCOUNT_LOGIN_IDENTIFIER_UNAVAILABLE");
    const registrationRecoveryMutation = registrationProvisionedAccount && credential?.mutationIntentId
      ? await tx.placementMutationIntent.findUnique({ where: { id: credential.mutationIntentId } })
      : null;
    const registrationRecoveryAuthState = registrationProvisionedAccount && !accountProof
      ? submittedRegistrationAuthRecoverySource(credential!, registrationRecoveryMutation)
      : null;
    if (credentialId && (!credential || credential.siteId !== payload.intent.siteId || !credential.secretRef
      || policyCredentialId && (!submittedLoginRecovery && (credential.status !== "confirmed" || !credential.confirmedAt) || executor.kind === "SEMANTIC_BROWSER" && loginIdentifierRef === "EMAIL" && !credential.emailAccount?.secretRef)
      || freshCredential && (!(["submitted", "confirmed"].includes(credential.status) || crashRecovery && credential.status === "allocated" || allocatedRegistrationReconciliation) || credential.intentId !== work.fulfillmentRef || credential.runId !== run.id || !registrationLineageReady))) {
      throw new ConflictException(policyCredentialId ? "EXISTING_ACCOUNT_NOT_CONFIRMED" : "FRESH_ACCOUNT_RESOURCE_LINEAGE_INVALID");
    }
    const mailBackedFresh = Boolean(freshCredential && credential?.emailAccountId);
    if (mailBackedFresh && (!credential?.emailAccount?.secretRef || !effectiveState.mailboxLeaseRef || !credential.registrationLeaseId || !credential.registrationReceiptId)) throw new ConflictException("FRESH_ACCOUNT_RESOURCE_LINEAGE_INVALID");
    if (freshCredential && !mailBackedFresh && (credential?.emailAccount || effectiveState.mailboxLeaseRef || credential?.registrationLeaseId || credential?.registrationReceiptId)) throw new ConflictException("FRESH_ACCOUNT_RESOURCE_LINEAGE_INVALID");
    const mailLifecycle = mailBackedFresh ? await tx.registrationMailReservationLifecycle.findUnique({ where: { id: effectiveState.mailboxLeaseRef! }, include: { receipt: true } }) : null;
    if (mailBackedFresh && (!mailLifecycle?.receipt || mailLifecycle.receipt.emailAccountId !== credential?.emailAccountId || mailLifecycle.receipt.registrationPlanHash !== credential?.registrationPlanHash || mailLifecycle.receipt.mailboxBindingHash !== credential?.registrationBindingHash)) throw new ConflictException("FRESH_ACCOUNT_RESOURCE_LINEAGE_INVALID");
    const allocationLease = mailBackedFresh ? await tx.registrationMailboxLease.findUnique({ where: { id: credential!.registrationLeaseId! }, include: { receipt: { select: { id: true } } } }) : null;
    if (mailBackedFresh && (!allocationLease?.receipt || allocationLease.receipt.id !== credential?.registrationReceiptId || allocationLease.ownerIdentity !== credential?.registrationOwnerIdentity || allocationLease.emailAccountId !== credential?.emailAccountId || allocationLease.registrationPlanHash !== credential?.registrationPlanHash)) throw new ConflictException("FRESH_ACCOUNT_ALLOCATION_LINEAGE_INVALID");
    const credentialAccessKind = account.credentialAccessKind === "TYPED_API_TOKEN" ? "TYPED_API_TOKEN" : "SEMANTIC_BROWSER_LOGIN";
    if (policyCredentialId && (executor.kind === "TYPED_API") !== (credentialAccessKind === "TYPED_API_TOKEN")) throw new ConflictException("EXISTING_ACCOUNT_EXECUTOR_BINDING_MISMATCH");
    if (policyCredentialId && (executor.kind === "TYPED_API") !== isTypedApiCredentialLineage(credential!)) throw new ConflictException("EXISTING_ACCOUNT_PERSISTED_KIND_MISMATCH");
    // An account recovery holds authority for exactly one submitted credential
    // and for account work only: no REGISTER, mail verification, PLACE or
    // public verification.
    const accountRecovery = parseAccountRecoveryMarker(policy.accountRecovery);
    if (accountRecovery === "INVALID" || (accountRecovery?.credentialId ?? null) !== (effectiveState.accountRecovery?.credentialId ?? null)
      || (accountRecovery?.mode ?? null) !== (effectiveState.accountRecovery?.mode ?? null)
      || accountRecovery?.mode === "ACTIVATION_ONLY" && (effectiveState.accountRecovery?.mode !== "ACTIVATION_ONLY"
        || effectiveState.accountRecovery.reservationLifecycleId !== accountRecovery.reservationLifecycleId)) throw new ConflictException("ACCOUNT_RECOVERY_POLICY_INVALID");
    if (accountRecovery?.mode === "ACCOUNT_ONLY" && effectiveWorkKind === "VERIFY_EMAIL") throw new ConflictException("ACCOUNT_RECOVERY_MAIL_VERIFICATION_FORBIDDEN");
    if (accountRecovery?.mode === "ACCOUNT_ONLY" && !["OBSERVE_CURRENT_STATE", "CLEAN_LOGIN", "RECONCILE"].includes(effectiveWorkKind)) throw new ConflictException("ACCOUNT_RECOVERY_WORK_FORBIDDEN");
    // An activation observes, verifies its e-mail on the exact reservation its marker names, and reconciles only that
    // submit: never a login, registration, placement or public verification.
    if (accountRecovery?.mode === "ACTIVATION_ONLY" && (!["OBSERVE_CURRENT_STATE", "VERIFY_EMAIL", "RECONCILE"].includes(effectiveWorkKind)
      || effectiveWorkKind === "RECONCILE" && effectiveState.pendingReconciliation !== "EMAIL_VERIFICATION_SUBMIT"
      || effectiveWorkKind === "VERIFY_EMAIL" && effectiveState.mailboxLeaseRef !== accountRecovery.reservationLifecycleId)) {
      throw new ConflictException("ACCOUNT_ACTIVATION_WORK_FORBIDDEN");
    }
    if (accountRecovery && (policyCredentialId !== accountRecovery.credentialId || executionAccountRouteKind !== "EXISTING_CREDENTIAL"
      || !submittedLoginRecovery && credential?.status !== "confirmed")) throw new ConflictException("ACCOUNT_RECOVERY_CREDENTIAL_BINDING_INVALID");
    const entryCandidate = selectFulfillmentEntryCandidate({
      workKind: effectiveWorkKind,
      existingAccount: Boolean(policyCredentialId),
      accountRouteKind: executionAccountRouteKind,
      canonicalOrigin: payload.intent.canonicalOrigin,
      accountLoginEntrypoint: typeof account.loginEntrypoint === "string" ? account.loginEntrypoint : null,
      contractLoginEntrypoint: replayContract?.entrypoints.login ?? candidateReplayContract?.entrypoints.login ?? contract?.loginFlow?.loginUrl ?? contract?.entrypoints.login ?? null,
      contractRegistrationEntrypoint: replayContract?.entrypoints.register ?? candidateReplayContract?.entrypoints.register ?? contract?.entrypoints.register ?? null,
      contractPlacementEntrypoint: replayContract?.entrypoints.placement ?? candidateReplayContract?.entrypoints.placement ?? contract?.entrypoints.placement ?? null,
      latestPagePath: effectiveState.latestPageState?.site.location.path ?? null,
    });
    const entryPath = safeEntryPath(entryCandidate, payload.intent.canonicalOrigin);
    const planningEvent = await tx.platformRunEvent.findFirst({ where: { runId: run.id, eventType: PLANNING_OUTCOME, payload: { path: ["workRef"], equals: work.ref } }, orderBy: { sequence: "desc" } });
    let planningOutcome: (PlanningStop & Readonly<{ pageState?: StructuredPageState }>) | null = crashRecovery ? null : attempt.conveyor.status === "STOP_REQUESTED" && !state.pendingReconciliation && work.kind === "OBSERVE_CURRENT_STATE"
      ? Object.freeze({ state: "STOPPED", disposition: "HUMAN_REQUIRED", next: "NONE", diagnosticRef: "operator-stop-requested" })
      : planningEvent ? parsePlanningStopPayload(planningEvent.payload) : null;
    if (!planningOutcome) {
      const preparedEvent = await tx.platformRunEvent.findFirst({ where: { runId: run.id, eventType: PLANNING_PREPARED, payload: { path: ["workRef"], equals: work.ref } }, orderBy: { sequence: "desc" } });
      if (preparedEvent) {
        const prepared = parsePlanningPrepared(preparedEvent.payload);
        const durablePlan = await tx.platformRunEvent.findUnique({ where: { id: planningPlanEventId(preparedEvent.id) } });
        if (durablePlan) parsePlanningAttemptEvent(durablePlan.eventType, durablePlan.payload);
        const reservation = await tx.budgetLedgerEntry.findFirst({ where: {
          intentRef: work.fulfillmentRef,
          operation: "AI_PLAN",
          ordinal: { in: [(prepared.ordinal - 1) * 2 + 1, (prepared.ordinal - 1) * 2 + 2] },
          status: { in: ["RESERVED", "COMMITTED"] },
        } });
        if (!durablePlan && reservation) planningOutcome = Object.freeze({
          state: "STOPPED", disposition: "INDETERMINATE", next: "OPERATOR",
          diagnosticRef: "model-request-dispatch-reconciliation-required", pageState: prepared.sourceState,
        });
      }
    }
    const proxyQuote = attempt.site?.requiresProxy
      ? providerCostForecast?.quotes.find((quote) => quote.category === "proxy") ?? null
      : null;
    const boundProxyPoolId = attempt.conveyor.projectRunId && attempt.site?.requiresProxy
      ? projectProxyPoolId(proxyQuote)
      : undefined;
    const proxy = await bindFulfillmentProxy(tx, run, attempt, work, this.now(), boundProxyPoolId);
    if (proxy && proxyQuote) await assertFulfillmentProxyCostLineageTx(tx, proxy, proxyQuote);
    await accountFulfillmentProviderCostTx(tx, this.budgets, run, attempt, work, providerCostForecast?.quotes.find((quote) => quote.category === "browser") ?? null, "EXECUTION_ROUTE", `execution:${work.fulfillmentRef}`, `execution:${work.fulfillmentRef}`);
    await accountFulfillmentProviderCostTx(tx, this.budgets, run, attempt, work, proxyQuote, "PROXY_USE", `proxy:${work.fulfillmentRef}`, proxy ? `proxy-lease:${proxy.leaseId}` : null);
    return {
      claim: { schemaVersion: "fulfillment-worker-claim/v1", workRef: work.ref, fulfillmentRef: work.fulfillmentRef, runId: run.id, kind: effectiveWorkKind, generation: work.generation, claimAttempt: claim.claimAttempt, claimExpiresAt: claim.claimExpiresAt, allowedEffects },
      intent: payload.intent,
      current: workContext(effectiveState),
      execution: {
        conveyorAttemptId: attempt.id,
        advancedCaptchaAuthority,
        leaseOwner: attempt.leaseOwner,
        leaseGeneration: attempt.leaseGeneration,
        entryPath,
        executorKind: executor.kind,
        typedApiContract: executor.kind === "TYPED_API" ? executor.contract : null,
        accountRouteKind: executionAccountRouteKind,
        // CLEAN_LOGIN may follow one current same-origin LOGIN navigation without GOAL planning only where GOAL planning
        // would reach its deterministic ambiguity anyway: no KNOWN route, no candidate replay other than STAGED (whose
        // GOAL planning is not replayed), never on a login-proof, account-proof, or login-email-confirmation run, and
        // nothing awaiting reconciliation.
        directedLoginEligible: directedLoginEligible({
          workKind: effectiveWorkKind,
          executorKind: executor.kind,
          replayContract: replayContract ?? (attempt.route === "KNOWN" ? contract ?? true : null),
          candidateReplayContract,
          pendingReconciliation: effectiveState.pendingReconciliation,
          accountProof: accountProof ?? (policy.executionScope === "ACCOUNT_PROOF" ? true : null),
          loginProofRoute: loginProofContract ?? (isLoginProofRoute(attempt) || Boolean(parseVNextLoginProofAdapter(attempt.adapterVersion?.contract))),
          loginEmailConfirmation: loginEmailConfirmation ?? policy.loginEmailConfirmation,
        }),
        existingCredentialRef: credentialId,
        authStateRef: effectiveState.authStateRef,
        registrationRecoveryAuthState,
        // Only an owner-authorized activation verifies without a saved session, once, by link (the worker's sessionless mode).
        ...(accountRecovery?.mode === "ACTIVATION_ONLY" && effectiveWorkKind === "VERIFY_EMAIL"
          ? { accountActivation: "SESSIONLESS_MAGIC_LINK" as const } : {}),
        accountProof: proofObservation,
        loginEmailConfirmation,
        credential: credential ? freshCredential ? {
          kind: "REGISTRATION_PROVISIONING", siteId: payload.intent.siteId, credentialId: credential.id, emailAccountId: credential.emailAccountId,
          email: credential.emailAccount?.email ?? null, credentialSecretRef: credential.secretRef!, emailSecretRef: credential.emailAccount?.secretRef ?? null,
          domain: payload.intent.domain, registrationPlanHash: credential.registrationPlanHash!, bindingHash: credential.registrationBindingHash!,
          ownerIdentity: credential.registrationOwnerIdentity!, leaseId: credential.registrationLeaseId, receiptId: credential.registrationReceiptId,
          loginIdentifier: registrationFieldProvisioningIdentifier(credential.registrationPlanHash!, credential.registrationOwnerIdentity!),
        } : registrationProvisionedAccount ? {
          // Root1780: a USERNAME login proof types only the original registration identifier. It carries no e-mail and
          // no mailbox secret reference, so no mailbox password is read and no e-mail identifier repair is reachable.
          // The proof's selected-identity comparison uses the trusted authority metadata, not this binding.
          kind: "REGISTRATION_PROVISIONED_ACCOUNT", siteId: payload.intent.siteId, credentialId: credential.id,
          emailAccountId: credential.emailAccount?.id ?? null, email: usernameProof ? null : credential.emailAccount?.email ?? null,
          credentialSecretRef: credential.secretRef!, emailSecretRef: usernameProof ? null : credential.emailAccount?.secretRef ?? null,
          domain: payload.intent.domain, registrationPlanHash: credential.registrationPlanHash!, bindingHash: credential.registrationBindingHash!,
          ownerIdentity: credential.registrationOwnerIdentity!, leaseId: credential.registrationLeaseId, receiptId: credential.registrationReceiptId,
          loginIdentifier: registrationFieldProvisioningIdentifier(credential.registrationPlanHash!, credential.registrationOwnerIdentity!), loginIdentifierRef,
        } : { kind: "EXISTING_ACCOUNT", siteId: payload.intent.siteId, credentialId: credential.id, emailAccountId: credential.emailAccount?.id ?? null, email: credential.emailAccount?.email ?? null, credentialSecretRef: credential.secretRef!, emailSecretRef: credential.emailAccount?.secretRef ?? null, loginIdentifierRef } : null,
        placementHint: account.placementHint && typeof account.placementHint === "object" ? account.placementHint : replayContract?.entrypoints.placement || candidateReplayContract?.entrypoints.placement || contract?.entrypoints.placement ? { preferredEditUrl: replayContract?.entrypoints.placement ?? candidateReplayContract?.entrypoints.placement ?? contract!.entrypoints.placement, allowCurrentDiscovery: true } : null,
        proxy,
        targetLink: payload.intent.targetLink,
      },
      ...(planningOutcome ? { planningOutcome } : {}),
    };
  }

  private async deliver(workRef: WorkRef) {
    const request = await this.prisma.platformRunEvent.findUnique({ where: { id: workRef } });
    if (!request) return false;
    const work = parseWork(request.payload);
    if (work.notBefore && Date.parse(work.notBefore) > this.now().getTime()) return false;
    await this.queue.addFulfillmentWorkJob(workRef);
    return true;
  }

  private async exactAuthorityPermitsRequest(runId: string, workKind: WorkKind) {
    try {
      return await this.prisma.$transaction((tx) => this.exactAuthorityPermitsWorkTx(tx, runId, workKind));
    } catch {
      return false;
    }
  }

  private async exactAuthorityPermitsWorkTx(tx: Prisma.TransactionClient, runId: string, workKind: WorkKind) {
    const attempt = await tx.placementConveyorAttempt.findUnique({ where: { platformRunId: runId }, include: {
      adapterVersion: { include: {
        adapter: { select: { id: true, type: true, status: true } },
        bindings: { select: { domain: true, adapterId: true, adapterVersionId: true } },
        vnextApproval: true,
      } },
    } });
    if (!attempt) return false;
    if (attempt.route === "KNOWN") {
      assertKnownReplayCurrentBinding(attempt);
      return true;
    }
    if (attempt.route !== "UNKNOWN") return false;
    const mode = ["RECONCILE", "VERIFY_PUBLIC"].includes(workKind) ? "READ_ONLY_CLOSURE" : "EXECUTION";
    return Boolean(await candidateCanaryReplayContract(tx, attempt, this.now(), this.config?.get<string>("VERIFLOW_BUILD_SHA")?.trim(), mode));
  }
}

export async function invalidateDegradedSemanticAdapterTx(tx: Prisma.TransactionClient, input: {
  adapterId: string;
  adapterVersionId: string;
  sourceCandidateRef?: string;
  sourceRunId?: string | null;
  siteId: string | null;
  diagnosticRef: string;
  now: Date;
}) {
  const sourceAttempt = !input.sourceCandidateRef && input.sourceRunId
    ? await tx.placementConveyorAttempt.findUnique({ where: { platformRunId: input.sourceRunId }, select: { blockerDetail: true } })
    : null;
  const sourceCandidateRef = input.sourceCandidateRef
    ?? (typeof asOptionalRecord(sourceAttempt?.blockerDetail).candidateRef === "string"
      ? asOptionalRecord(sourceAttempt?.blockerDetail).candidateRef as string : null);
  await tx.adapter.update({ where: { id: input.adapterId }, data: { status: "degraded" } });
  await tx.adapterVersion.update({ where: { id: input.adapterVersionId }, data: { failedRuns: { increment: 1 }, consecutiveSuccesses: 0 } });
  if (sourceCandidateRef) {
    const drafts = await tx.vNextAdapterCandidateDraft.findMany({
      where: { candidateRef: sourceCandidateRef, status: { in: ["STATIC_VALIDATED", "CANARY_ELIGIBLE"] } },
      select: { id: true, validation: true },
    });
    for (const draft of drafts) {
      await tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${`vnext-candidate-canary:candidate:${draft.id}`}))`);
      const priorValidation = draft.validation && typeof draft.validation === "object" && !Array.isArray(draft.validation) ? draft.validation as Record<string, unknown> : {};
      await tx.vNextAdapterCandidateDraft.update({ where: { id: draft.id }, data: {
        status: "REJECTED",
        validation: { ...priorValidation, invalidation: { kind: "ADAPTER_REPLAY_DEGRADED", diagnosticRef: input.diagnosticRef, invalidatedAt: input.now.toISOString() } } as Prisma.InputJsonValue,
      } });
    }
  }
  if (input.siteId) await tx.adapterFactoryCandidate.upsert({ where: { siteId: input.siteId }, create: { siteId: input.siteId, status: "DEGRADED" }, update: { status: "DEGRADED" } });
}

/** Whether CLEAN_LOGIN exploration may follow one current same-origin LOGIN navigation without GOAL planning: only where
 * GOAL planning would reach its deterministic ambiguity anyway (no KNOWN route; no candidate replay other than STAGED,
 * whose GOAL planning is not replayed; never on a login-proof, account-proof, or login-email-confirmation run) and
 * nothing awaits reconciliation. */
export function directedLoginEligible(input: Readonly<{
  workKind: WorkKind;
  executorKind: string;
  replayContract: unknown;
  candidateReplayContract: Readonly<{ planningMode?: "STAGED" }> | null | undefined;
  pendingReconciliation: unknown;
  accountProof?: unknown;
  loginProofRoute?: unknown;
  loginEmailConfirmation?: unknown;
}>) {
  return input.workKind === "CLEAN_LOGIN"
    && input.executorKind === "SEMANTIC_BROWSER"
    && !input.accountProof
    && !input.loginProofRoute
    && !input.loginEmailConfirmation
    && !input.replayContract
    && (!input.candidateReplayContract || input.candidateReplayContract.planningMode === "STAGED")
    && !input.pendingReconciliation;
}

/** PrismaMutationAdmission.admit as e-mail verification calls it: the artifact ref in the input and the binder as the
 * option (BindEmailVerificationTx in platform-email-verification-contract.ts; the admission partition adds both).
 * Declared here so the call compiles whether or not that parameter exists yet; at runtime it is the same method. */
type EmailVerificationAwareAdmit = (
  input: MutationAdmissionInput & Readonly<{ verificationArtifactRef?: string }>,
  options?: Readonly<{ bindEmailVerificationTx?: BindEmailVerificationTx; bindLoginEmailConfirmationTx?: BindLoginEmailConfirmationTx }>,
) => ReturnType<PrismaMutationAdmission["admit"]>;

/** P3/C5 (final review): a REGISTRATION_SUBMIT is admitted only under the conveyor's persisted registration ceiling. The
 * ceiling was enforced at conveyor creation and at the claim-time invariant only, so a run persisted with ceiling 0 (an
 * existing-account route) whose reducer later moved to FRESH_REGISTRATION (EXISTING_ACCOUNT_REJECTED -> REGISTER) could
 * have its zero-registration intent turned into registration 1 here. Fail closed: anything but exactly 1 (0, missing,
 * malformed) is refused, as is an attempt whose durable registration counter already reached it. */
function assertRegistrationSubmitWithinPersistedCeiling(ceiling: unknown, used: unknown) {
  if (ceiling !== 1 || !Number.isSafeInteger(used) || (used as number) >= ceiling) throw new ConflictException("REGISTRATION_AUTHORITY_EXHAUSTED");
}

/** The sole production bridge from a worker's fresh current page to the M1
 * one-shot mutation primitives. It does not execute browser work. */
@Injectable()
export class PlatformFulfillmentMutationAuthority {
  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
    private readonly admissions: PrismaMutationAdmission,
  ) {}

  async admit(input: { workRef: string; workerId: string; selectedActionId: string; pageState: unknown; verificationArtifactRef?: unknown; verificationValue?: unknown }) {
    // The worker's admit callback starts now: an e-mail verification's retrying ends inside its budget (PGB-02).
    const retryDeadline = emailVerificationRetryDeadline();
    const workRef = boundedOpaque(input.workRef, "workRef");
    const workerId = boundedOpaque(input.workerId, "workerId");
    const state = parseCanonicalStructuredPageState(input.pageState);
    const action = state.actions.find((candidate) => candidate.actionId === input.selectedActionId);
    if (!action || !["REGISTRATION_SUBMIT", "EMAIL_VERIFICATION_SUBMIT", "LOGIN_SUBMIT", "PLACEMENT_WRITE"].includes(action.derivedIntent)) throw new Error("FULFILLMENT_MUTATION_ACTION_INVALID");
    const requestedOperation = action.derivedIntent as ExecutionOperation;
    // E-mail verification names the artifact the API issued and carries its transient value (the link or code). The
    // value is compared by the binder inside admission and never persisted, logged or echoed in an error. Root2692: the
    // same request in a CLEAN_LOGIN work is the login's one e-mail confirmation (decided from the work, below).
    const verificationRequested = requestedOperation === "EMAIL_VERIFICATION_SUBMIT";
    const verificationArtifactRef = typeof input.verificationArtifactRef === "string" && /^[a-f0-9]{24}$/u.test(input.verificationArtifactRef) ? input.verificationArtifactRef : null;
    const verificationValue = typeof input.verificationValue === "string" && input.verificationValue.length >= 1 && input.verificationValue.length <= 4096 ? input.verificationValue : null;
    if (verificationRequested && (!verificationArtifactRef || !verificationValue)) throw new ConflictException("EMAIL_VERIFICATION_ARTIFACT_REF_REQUIRED");
    if (requestedOperation === "REGISTRATION_SUBMIT") {
      const capability = inspectCurrentRegistrationCapability(state);
      if (!capability.ready || capability.contract.submitActionId !== action.actionId) {
        throw new ConflictException(capability.ready ? "REGISTRATION_SUBMIT_ACTION_MISMATCH" : capability.code);
      }
    }
    const loadAuthority = () => this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${`fulfillment-authority:${workRef}`}))`);
      const request = await tx.platformRunEvent.findUnique({ where: { id: workRef } });
      if (!request || request.eventType !== WORK_REQUESTED) throw new NotFoundException("FULFILLMENT_WORK_NOT_FOUND");
      const work = parseWork(request.payload);
      // Root2692: EMAIL_VERIFICATION_SUBMIT in a CLEAN_LOGIN work is LOGIN_EMAIL_CONFIRMATION_SUBMIT; every other work
      // keeps exactly today's operation (VERIFY_EMAIL unchanged).
      const operation: ExecutionOperation = verificationRequested && work.kind === "CLEAN_LOGIN" ? LOGIN_EMAIL_CONFIRMATION_SUBMIT : requestedOperation;
      const emailVerification = operation === "EMAIL_VERIFICATION_SUBMIT";
      const loginConfirmation = operation === LOGIN_EMAIL_CONFIRMATION_SUBMIT;
      // PG-W5-R0-01: an e-mail verification is never admitted on a work whose fact is already settled.
      if (emailVerification) await assertEmailVerificationWorkUnsettledTx(tx, workRef);
      if (loginConfirmation && await tx.platformRunEvent.findUnique({ where: { id: settledEventId(workRef) }, select: { id: true } })) throw new ConflictException("LOGIN_EMAIL_CONFIRMATION_WORK_ALREADY_SETTLED");
      const run = await tx.platformRun.findUnique({ where: { id: request.runId } });
      const attempt = await tx.placementConveyorAttempt.findUnique({
        where: { platformRunId: request.runId },
        include: {
          conveyor: true,
          adapterVersion: { include: {
            adapter: true,
            bindings: { select: { domain: true, adapterId: true, adapterVersionId: true } },
            vnextApproval: true,
          } },
        },
      });
      if (!run || !attempt || attempt.status !== "RUNNING" || !attempt.leaseOwner || !attempt.leaseExpiresAt || attempt.leaseExpiresAt <= new Date()) throw new ConflictException("FULFILLMENT_MUTATION_FENCE_INVALID");
      // PG-W5-R0-02: an e-mail verification's route is the run's lineage; a disagreeing attempt route is refused before
      // any route-specific rule runs.
      const lineageVerificationRoute = emailVerification ? emailVerificationRouteOfRun(run, attempt) : null;
      if (!attempt.conveyor.projectRunId) throw new ConflictException("OWNERLESS_LIVE_CONVEYOR_RETIRED");
      const proofPolicy = ((attempt.conveyor.policy ?? {}) as Record<string, unknown>);
      const proofScope = accountProofScope(proofPolicy, state.site.canonicalHost);
      if (proofPolicy.accountRecovery !== undefined && (proofScope !== null || proofPolicy.loginEmailConfirmation !== undefined)) {
        throw new ConflictException(ACCOUNT_RECOVERY_AUTHORITY_EXCLUSIVE);
      }
      const loginProofContract = await assertLoginProofPurpose(tx, { attempt, proof: proofScope, siteId: run.siteId!, runId: run.id, now: new Date() });
      if (proofScope) {
        // Root2692: relaxed only for the login's one e-mail confirmation, and only when the separately scoped capability
        // applies to exactly this proof's credential, this site and now (identity discovery and normal proof alike).
        const confirmationInScope = loginConfirmation && loginEmailConfirmationCapabilityApplies(
          parseLoginEmailConfirmationCapability(proofPolicy.loginEmailConfirmation),
          { credentialRef: proofScope.credentialRef, canonicalHost: state.site.canonicalHost, nowMs: Date.now() });
        if (operation !== "LOGIN_SUBMIT" && !confirmationInScope) throw new ConflictException("ACCOUNT_PROOF_WORK_FORBIDDEN");
        const subject = await assertAccountProofSubject(tx, { credentialId: proofScope.credentialRef, siteId: run.siteId!, runId: run.id, attemptId: attempt.id, currentWork: { ref: work.ref, fulfillmentRef: work.fulfillmentRef } });
        const proofAuthority = await boundAccountProofAuthority(subject, state.site.canonicalHost, attempt.adapterVersionId!);
        // Root2374 r2: a discovery's one LOGIN_SUBMIT is admitted only for its bound operator (approval and run starter).
        if (isIdentityDiscoveryAuthority(proofAuthority) && !await identityDiscoveryOperatorBoundTx(tx, proofAuthority, { siteId: run.siteId!, runId: run.id,
          credentialId: subject.id, adapterVersionId: attempt.adapterVersionId!, startedByUserId: attempt.conveyor.createdByUserId })) {
          throw new ConflictException("ACCOUNT_IDENTITY_DISCOVERY_OPERATOR_INVALID");
        }
      }

      // Refuse revoked current authority before recording the dispatch observation or admitting any mutation.
      assertKnownReplayCurrentBinding(attempt);
      assertVNextAdapterApproval({ route: attempt.route, contract: attempt.adapterVersion?.contract, approval: attempt.adapterVersion?.vnextApproval, blockerDetail: attempt.blockerDetail });
      const candidateReplay = await candidateCanaryReplayContract(tx, attempt, new Date(), this.config.get<string>("VERIFLOW_BUILD_SHA")?.trim());
      const adapterReplay = attempt.route === "KNOWN" ? parseVNextSemanticAdapter(attempt.adapterVersion?.contract) : null;
      if (attempt.route === "UNKNOWN" && !candidateReplay) throw new ConflictException("VNEXT_CANDIDATE_ROUTE_REQUIRED");
      const executor = adapterReplay?.executor ?? candidateReplay?.executor ?? { kind: "SEMANTIC_BROWSER" as const };
      const claim = await latestWorkClaim(tx, run.id, workRef);
      if (!claim || !claimMatchesFence(claim, work, workerId, attempt, new Date(), ["RUNNING"])) throw new ConflictException("FULFILLMENT_MUTATION_CLAIM_STALE");
      const workPolicy = record(attempt.conveyor.policy);
      if (operation === "REGISTRATION_SUBMIT") assertRegistrationSubmitWithinPersistedCeiling(workPolicy.maxRegistrationSubmissions, attempt.registrationSubmits);
      assertFulfillmentMutationWorkScope({
        workKind: work.kind,
        allowedEffects: workPolicy.executionScope === "READONLY" || workPolicy.allowedEffects === "READONLY" ? "READONLY" : "LIVE",
        operation,
        conveyorStatus: attempt.conveyor.status,
      });
      assertAccountRecoveryMutationScope(workPolicy.accountRecovery, operation);
      if (state.site.siteId !== run.siteId || state.observationId.length > 160) throw new ConflictException("FULFILLMENT_MUTATION_STATE_SCOPE_INVALID");
      // Root2692: early, read-only refusals; the binder re-checks all of it inside the admission transaction.
      if (loginConfirmation) {
        if (!loginEmailConfirmationSubmitShape(state, action.actionId)) throw new ConflictException("LOGIN_EMAIL_CONFIRMATION_SHAPE_INVALID");
        const acceptedIntent = await tx.platformRunEvent.findUnique({ where: { id: acceptedEventId(work.fulfillmentRef) } });
        if (!acceptedIntent) throw new NotFoundException("FULFILLMENT_NOT_FOUND");
        const intentPayload = parseAccepted(acceptedIntent.payload).intent;
        if (!applicableLoginEmailConfirmationCapability(workPolicy, existingCredentialOfPolicy(workPolicy, intentPayload.domain), intentPayload.canonicalOrigin, new Date())) {
          throw new ConflictException("LOGIN_EMAIL_CONFIRMATION_CAPABILITY_INVALID");
        }
        if (await tx.placementMutationIntent.findFirst({ where: { fulfillmentRef: work.fulfillmentRef, operation: LOGIN_EMAIL_CONFIRMATION_SUBMIT }, select: { id: true } })) {
          throw new ConflictException("LOGIN_EMAIL_CONFIRMATION_ALREADY_ADMITTED");
        }
      }
      // The product-fixed shape, before anything is recorded: a verification action of no admissible shape is a
      // deterministic 409 here rather than admission's generic OPERATION_SURFACE_NOT_READY.
      if (emailVerification && !emailVerificationSubmitShape(state, action.actionId, verificationArtifactRef, lineageVerificationRoute!)) {
        throw new ConflictException("EMAIL_VERIFICATION_SHAPE_INVALID");
      }
      const accepted = emailVerification ? await tx.platformRunEvent.findUnique({ where: { id: acceptedEventId(work.fulfillmentRef) } }) : null;
      if (emailVerification && !accepted) throw new NotFoundException("FULFILLMENT_NOT_FOUND");
      const canonicalOrigin = accepted ? parseAccepted(accepted.payload).intent.canonicalOrigin : null;
      const unresolvedMutation = await tx.placementMutationIntent.findFirst({
        where: {
          fulfillmentRef: work.fulfillmentRef,
          operation,
          sourceLane: "VNEXT",
          status: { in: ["PREPARED", "DISPATCHED", "RECONCILIATION_REQUIRED"] },
        },
        select: { id: true },
      });
      if (unresolvedMutation) throw new ConflictException("UNRESOLVED_MUTATION_PRESENT");
      const eventId = structuredPageStateEventId(workRef, state);
      const existing = await tx.platformRunEvent.findUnique({ where: { id: eventId } });
      if (!existing) await appendEvent(tx, run, eventId, "STRUCTURED_PAGE_STATE", state);
      // Root1780: a LOGIN_PROOF_ONLY route has no ordinary/candidate replay contract by design; its account route comes
      // only from the closed contract that assertLoginProofPurpose verified against this run's consumed approval and
      // the bound proof scope (LOGIN_SUBMIT only, checked above). Ordinary routes never get a default.
      const accountRoute = candidateReplay?.accountRoute ?? adapterReplay?.accountRoute
        ?? (proofScope && loginProofContract && (operation === "LOGIN_SUBMIT" || operation === LOGIN_EMAIL_CONFIRMATION_SUBMIT) ? loginProofContract.accountRoute : null);
      if (!accountRoute) throw new ConflictException("VNEXT_ACCOUNT_ROUTE_REQUIRED");
      return { run: existing ? run : { ...run, version: run.version + 1 }, attempt, work, eventId, accountRoute, executor, canonicalOrigin };
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
    // An e-mail verification admit's authority load is retried when PostgreSQL rolls it back (PGB-01): unrelated
    // fulfillments' loads conflict under ordinary concurrency, and a lost admit costs the work its 30-minute claim, a
    // second loss the confirmation. It is all-or-nothing and only reads, apart from the dispatch STRUCTURED_PAGE_STATE,
    // whose event id is deterministic: a retry appends it once or finds it. Admission itself (ReadCommitted, the intent
    // and the binder's claim) is not retried here: a refused or aborted admission answers as before (D10). Every other
    // operation keeps its single authority load (pre-existing; PGB-03).
    const loaded = verificationRequested
      ? await retryEmailVerificationTransaction(loadAuthority, { deadline: retryDeadline })
      : await loadAuthority();
    // The same work-derived rule as inside the load (the load's own copy decides its checks; this one never differs).
    const operation: ExecutionOperation = verificationRequested && loaded.work.kind === "CLEAN_LOGIN" ? LOGIN_EMAIL_CONFIRMATION_SUBMIT : requestedOperation;
    const emailVerification = operation === "EMAIL_VERIFICATION_SUBMIT";
    const loginConfirmation = operation === LOGIN_EMAIL_CONFIRMATION_SUBMIT;
    const target = operation === "PLACEMENT_WRITE" ? await this.prisma.targetLink.findUnique({ where: { id: loaded.attempt.conveyor.targetLinkId } }) : null;
    if (operation === "PLACEMENT_WRITE" && !target) throw new Error("FULFILLMENT_TARGET_NOT_FOUND");
    const leaseOwner = loaded.attempt.leaseOwner as string;
    // Admission calls the binder inside its own transaction, after the intent row exists (BindEmailVerificationTx).
    // The closure carries the validated request, so the transient value never passes through admission itself.
    const bindEmailVerificationTx: BindEmailVerificationTx | undefined = emailVerification ? (tx, context) => bindEmailVerificationArtifactTx(tx, {
      runId: loaded.run.id,
      workRef: loaded.work.ref,
      fulfillmentRef: loaded.work.fulfillmentRef,
      siteId: loaded.run.siteId!,
      mutationIntentRef: context.mutationIntentRef,
      verificationArtifactRef: verificationArtifactRef!,
      verificationValue: verificationValue!,
      shape: context.shape,
      route: context.route,
      canonicalOrigin: loaded.canonicalOrigin!,
      now: new Date(),
    }) : undefined;
    // Root2692: the login confirmation's binder claims the issued artifact for the new intent; the code is compared by
    // re-deriving the artifact id and dropped, never stored.
    const bindLoginEmailConfirmationTx: BindLoginEmailConfirmationTx | undefined = loginConfirmation ? (tx, context) => bindLoginEmailConfirmationArtifactTx(tx, {
      runId: loaded.run.id,
      workRef: loaded.work.ref,
      fulfillmentRef: loaded.work.fulfillmentRef,
      siteId: loaded.run.siteId!,
      conveyorAttemptId: loaded.attempt.id,
      mutationIntentRef: context.mutationIntentRef,
      verificationArtifactRef: verificationArtifactRef!,
      verificationValue: verificationValue!,
      now: new Date(),
    }) : undefined;
    const admit: EmailVerificationAwareAdmit = this.admissions.admit.bind(this.admissions);
    const intent = await admit({
      operation,
      workRef: loaded.work.ref,
      accountRoute: loaded.accountRoute,
      runId: loaded.run.id,
      fulfillmentRef: loaded.work.fulfillmentRef,
      cohortId: loaded.run.cohortId,
      siteId: loaded.run.siteId!,
      targetLinkId: operation === "PLACEMENT_WRITE" ? loaded.attempt.conveyor.targetLinkId : null,
      conveyorAttemptId: loaded.attempt.id,
      logicalMutationOrdinal: 1,
      selectedActionId: action.actionId,
      ...(emailVerification || loginConfirmation ? { verificationArtifactRef: verificationArtifactRef! } : {}),
      currentState: state,
      dispatchEvidence: { eventId: loaded.eventId, runId: loaded.run.id, observationId: state.observationId, executionStateHash: state.hashes.executionStateHash, origin: state.site.location.origin, contextGeneration: state.session.contextGeneration, observedAt: state.capturedAt },
      fence: { scope: "FULFILLMENT", leaseId: loaded.attempt.id, ownerId: leaseOwner, generation: loaded.attempt.leaseGeneration, policyVersion: "autonomous-vnext" },
      expectedFenceGeneration: loaded.attempt.leaseGeneration,
      now: new Date().toISOString(),
    }, bindEmailVerificationTx ? { bindEmailVerificationTx } : bindLoginEmailConfirmationTx ? { bindLoginEmailConfirmationTx } : {});
    if (operation === "PLACEMENT_WRITE") {
      const accounts = await this.prisma.platformAccount.findMany({ where: { runId: loaded.run.id, cleanLoginPassed: true }, take: 2 });
      if (loaded.accountRoute === "ACCOUNT_REQUIRED") {
        if (accounts.length !== 1) throw new Error("FULFILLMENT_ACCOUNT_PROOF_NOT_UNIQUE");
        const updated = await this.prisma.placementMutationIntent.updateMany({ where: { id: intent.id, platformAccountId: null, status: "PREPARED" }, data: { platformAccountId: accounts[0]!.id } });
        if (!updated.count && intent.platformAccountId !== accounts[0]!.id) throw new Error("FULFILLMENT_ACCOUNT_BINDING_CONFLICT");
      }
    }
    return Object.freeze({ mutationIntentRef: intent.id, operation, observationId: state.observationId, selectedActionId: action.actionId });
  }
}

/** Canonical anonymous proof owner. The worker reports bounded observations;
 * only PublicPlacementVerifier may turn them into VERIFIED_PUBLIC evidence. */
@Injectable()
export class PlatformFulfillmentPublicVerificationAuthority {
  private readonly verifier = new PublicPlacementVerifier();
  private readonly compiler = new CanonicalTraceCompiler();
  private readonly now: () => Date;
  constructor(
    private readonly prisma: PrismaService,
    @Optional() @Inject(PLACEMENT_FULFILLMENT_CLOCK) now?: () => Date,
  ) { this.now = now ?? (() => new Date()); }

  async verify(input: { workRef: string; workerId: string; verification: PublicVerificationInput }): Promise<FulfillmentWorkFact> {
    const workRef = boundedOpaque(input.workRef, "workRef");
    const workerId = boundedOpaque(input.workerId, "workerId");
    const evidence = this.verifier.verify(input.verification);
    return this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${`fulfillment-public:${workRef}`}))`);
      const request = await tx.platformRunEvent.findUnique({ where: { id: workRef } });
      if (!request || request.eventType !== WORK_REQUESTED) throw new NotFoundException("FULFILLMENT_WORK_NOT_FOUND");
      const work = parseWork(request.payload);
      if (work.kind !== "VERIFY_PUBLIC") throw new ConflictException("PUBLIC_VERIFICATION_WORK_KIND_INVALID");
      const run = await tx.platformRun.findUnique({ where: { id: request.runId } });
      if (!run) throw new NotFoundException("FULFILLMENT_RUN_NOT_FOUND");
      const claim = await latestWorkClaim(tx, run.id, workRef);
      const attempt = await tx.placementConveyorAttempt.findUnique({ where: { platformRunId: run.id }, include: {
        conveyor: { select: { status: true, projectRunId: true } },
        adapterVersion: { include: { adapter: true, vnextApproval: true } },
      } });
      if (!attempt || !claim || !claimMatchesFence(claim, work, workerId, attempt, this.now(), ["RUNNING"])) throw new ConflictException("PUBLIC_VERIFICATION_CLAIM_STALE");
      const accepted = await tx.platformRunEvent.findUnique({ where: { id: acceptedEventId(work.fulfillmentRef) } });
      if (!accepted) throw new NotFoundException("FULFILLMENT_NOT_FOUND");
      const acceptedPayload = parseAccepted(accepted.payload);
      const latest = await tx.platformRunEvent.findFirst({ where: { runId: run.id, eventType: STATE, payload: { path: ["fulfillmentRef"], equals: work.fulfillmentRef } }, orderBy: { sequence: "desc" } });
      const state = latest ? parseStatePayload(latest.payload, work.fulfillmentRef) : acceptedPayload.state;
      if (state.placementState !== "PERSISTED" || state.candidatePublicUrl !== evidence.publicUrl || acceptedPayload.intent.siteId !== evidence.input.siteId || !sameCanonicalTargetUrl(acceptedPayload.intent.targetLink.url, evidence.targetUrl)) throw new ConflictException("PUBLIC_VERIFICATION_SCOPE_MISMATCH");
      const publicLinkClass = classifyVerifiedPublicLink(evidence.input.observedRel);
      await tx.placementEvidence.upsert({
        where: { id: evidence.evidenceId },
        update: {},
        create: {
          id: evidence.evidenceId, runId: run.id, publicUrl: evidence.publicUrl, finalUrl: evidence.publicUrl,
          httpStatus: evidence.input.httpStatus, matchedAssertions: { targetUrl: evidence.targetUrl, anchor: evidence.input.expectedAnchor, observedRel: evidence.input.observedRel, evidenceHash: evidence.evidenceHash },
          verificationSource: "vnext_anonymous_browser", verificationStatus: "verified", publicLinkClass, checkedAt: new Date(evidence.checkedAt),
          adapterVersionId: attempt.adapterVersionId,
          writerId: WRITER_ID, sourceLane: "VNEXT", intentId: run.intentId, cohortId: run.cohortId, policyVersion: run.policyVersion,
          mutationIntentId: null,
        }
      });
      if (attempt.operatorInterventions > 0) {
        return Object.freeze({
          kind: "PUBLIC_VERIFICATION_COMPLETED",
          publicUrl: evidence.publicUrl,
          evidenceId: evidence.evidenceId,
          verificationEvidence: evidence,
          adapter: { state: "NOT_EMITTED", diagnosticRef: "trace-compile:operator-assisted-result" },
          traceCandidateRef: null,
          canonicalTrace: [],
        } satisfies FulfillmentWorkFact);
      }
      let adapter: Extract<FulfillmentWorkFact, { kind: "PUBLIC_VERIFICATION_COMPLETED" }>["adapter"] = { state: "NOT_EMITTED", diagnosticRef: "trace-compile:durable-trace-unavailable" };
      let traceCandidateRef: string | null = null;
      let canonicalTrace: CanonicalTraceStep[] = [];
      try {
        const candidateContract = await candidateCanaryReplayContract(tx, attempt, this.now(), undefined, "READ_ONLY_CLOSURE");
        const knownReplayContract = parseVNextSemanticAdapter(attempt.adapterVersion?.contract);
        const accountRoute = candidateContract?.accountRoute ?? knownReplayContract?.accountRoute ?? "ACCOUNT_REQUIRED";
        const executor = candidateContract?.executor?.kind === "TYPED_API"
          ? { kind: "TYPED_API" as const, contract: candidateContract.executor.contract }
          : knownReplayContract?.executor ?? { kind: "SEMANTIC_BROWSER" as const };
        canonicalTrace = await durableCanonicalTrace(tx, run.id, evidence);
        const candidate = this.compiler.compile({ fulfillmentRef: work.fulfillmentRef, domain: acceptedPayload.intent.domain, accountRoute, executor, publicEvidence: evidence, steps: canonicalTrace });
        traceCandidateRef = candidate.candidateRef;
        const recordedPlans = await recordedAdapterPlans(tx, run.id);
        if (attempt?.route === "KNOWN" && attempt.adapterVersion && parseVNextSemanticAdapter(attempt.adapterVersion.contract)) {
          if (vNextAdapterApprovalState(attempt.adapterVersion.contract, attempt.adapterVersion.vnextApproval) === "approved") {
            const eventId = `trace_certified_${digest({ workRef, candidateRef: candidate.candidateRef, adapterVersionId: attempt.adapterVersion.id })}`;
            const existing = await tx.platformRunEvent.findUnique({ where: { id: eventId } });
            if (!existing) {
              const certified = await certifyVNextReplayAdapter(tx, run, attempt.adapterVersion, evidence.evidenceId);
              await appendEvent(tx, run, eventId, "ADAPTER_REPLAY_CERTIFIED", { ...candidate, registry: certified });
            }
            adapter = { state: "CERTIFIED_EXACT", adapterVersionId: attempt.adapterVersion.id, routability: "KNOWN" };
          } else {
            adapter = { state: "CERTIFIED_EXACT", adapterVersionId: attempt.adapterVersion.id, routability: "UNKNOWN" };
          }
        } else {
          const eventId = `trace_candidate_${digest({ workRef, candidateRef: candidate.candidateRef })}`;
          const existing = await tx.platformRunEvent.findUnique({ where: { id: eventId } });
          const replayContract = compileVNextSemanticAdapter({
            domain: acceptedPayload.intent.domain,
            candidateRef: candidate.candidateRef,
            ...(candidateContract ? { sourceCandidateRef: candidateContract.candidateRef } : {}),
            publicEvidenceId: evidence.evidenceId,
            accountRoute,
            executor,
            plans: recordedPlans,
            ...(candidateContract ? { seed: { entrypoints: candidateContract.entrypoints, routes: candidateContract.routes } } : {}),
          });
          if (!existing) {
            const recorded = await recordVNextReplayCandidate(
              tx,
              run,
              acceptedPayload.intent.domain,
              evidence.evidenceId,
              candidate,
              replayContract,
            );
            await appendEvent(tx, run, eventId, "ADAPTER_CANDIDATE_COMPILED", {
              ...candidate,
              canonicalTrace,
              registry: recorded,
            });
          }
          adapter = { state: "CERTIFIED_EXACT", adapterVersionId: candidate.adapterVersionId, routability: "KNOWN" };
        }
      } catch (error) {
        adapter = { state: "NOT_EMITTED", diagnosticRef: `trace-compile:${safeDiagnostic(error)}` };
      }
      return Object.freeze({
        kind: "PUBLIC_VERIFICATION_COMPLETED", publicUrl: evidence.publicUrl, evidenceId: evidence.evidenceId,
        verificationEvidence: evidence, adapter, traceCandidateRef, canonicalTrace
      } satisfies FulfillmentWorkFact);
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
  }
}

export async function recordVNextReplayCandidate(
  tx: Prisma.TransactionClient,
  run: { id: string; intentId: string | null; cohortId: string | null; policyVersion: string | null },
  domain: string,
  evidenceId: string,
  candidate: ReturnType<CanonicalTraceCompiler["compile"]>,
  contract: VNextSemanticAdapterContract,
) {
  await tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${`vnext-adapter:${domain}`}))`);
  const adapterId = `vnext-adapter:${digest({ domain, candidateRef: candidate.candidateRef })}`;
  const existing = await tx.adapter.findUnique({ where: { id: adapterId } });
  if (existing && (existing.type !== "exact" || existing.sourceLane !== "VNEXT")) throw new ConflictException("VNEXT_ADAPTER_IDENTITY_CONFLICT");
  const provenance = { writerId: WRITER_ID, sourceLane: "VNEXT" as const, intentId: run.intentId, runId: run.id, cohortId: run.cohortId, policyVersion: run.policyVersion, mutationIntentId: null };
  if (!existing) await tx.adapter.create({ data: { id: adapterId, type: "exact", status: "candidate", ...provenance } });
  const priorVersion = await tx.adapterVersion.findUnique({ where: { id: candidate.adapterVersionId } });
  if (priorVersion && priorVersion.adapterId !== adapterId) throw new ConflictException("VNEXT_ADAPTER_VERSION_IDENTITY_CONFLICT");
  if (!priorVersion) await tx.adapterVersion.create({ data: {
    id: candidate.adapterVersionId, adapterId, version: 1,
    contract: contract as unknown as Prisma.InputJsonValue,
    fingerprint: { schemaVersion: "vnext-semantic-fingerprint/v1", familyFingerprint: candidate.familyFingerprint, contractHash: contract.contractHash },
    successRate: 1, successfulRuns: 1, consecutiveSuccesses: 1, ...provenance,
  } });
  await bindGeneratedAdapterProjection(tx, run.id, evidenceId, adapterId, candidate.adapterVersionId);
  const approved = await autoPromoteVerifiedReplay(tx, {
    adapterId,
    adapterVersionId: candidate.adapterVersionId,
    domain,
    evidenceId,
    contract,
  });
  return Object.freeze({
    adapterId,
    adapterVersionId: candidate.adapterVersionId,
    status: approved ? "canary" as const : "candidate" as const,
    certification: approved ? "VERIFIED_PUBLIC_AUTO_PROMOTED" as const : "AUTO_PROMOTION_DEFERRED" as const,
    contractHash: contract.contractHash,
  });
}

async function autoPromoteVerifiedReplay(tx: Prisma.TransactionClient, input: {
  adapterId: string;
  adapterVersionId: string;
  domain: string;
  evidenceId: string;
  contract: VNextSemanticAdapterContract;
}) {
  const existing = await tx.vNextAdapterApproval.findUnique({ where: { adapterVersionId: input.adapterVersionId } });
  if (existing) return existing.revokedAt === null
    && existing.domain === input.domain
    && existing.contractHash === input.contract.contractHash
    && existing.candidateRef === input.contract.candidateRef
    && existing.publicEvidenceId === input.evidenceId;
  const active = await tx.vNextAdapterApproval.findFirst({ where: { domain: input.domain, revokedAt: null } });
  if (active) return false;
  await tx.vNextAdapterApproval.create({ data: {
    adapterVersionId: input.adapterVersionId,
    domain: input.domain,
    contractHash: input.contract.contractHash,
    candidateRef: input.contract.candidateRef,
    publicEvidenceId: input.evidenceId,
    reason: "Automatically promoted after VERIFIED_PUBLIC",
  } });
  await tx.adapterPlatformBinding.upsert({
    where: { domain_adapterId: { domain: input.domain, adapterId: input.adapterId } },
    create: { domain: input.domain, adapterId: input.adapterId, adapterVersionId: input.adapterVersionId, confidence: 1, writerId: WRITER_ID, sourceLane: "VNEXT" },
    update: { adapterVersionId: input.adapterVersionId, confidence: 1, writerId: WRITER_ID, sourceLane: "VNEXT" },
  });
  await tx.adapter.update({ where: { id: input.adapterId }, data: { status: "canary" } });
  await tx.auditEvent.create({ data: {
    action: "vnext_adapter_verified_public_auto_promoted",
    entity: "AdapterVersion",
    entityId: input.adapterVersionId,
    metadata: { domain: input.domain, adapterId: input.adapterId, publicEvidenceId: input.evidenceId, promotion: "verified_public" },
  } });
  return true;
}

async function certifyVNextReplayAdapter(
  tx: Prisma.TransactionClient,
  run: { id: string },
  adapterVersion: { id: string; adapterId: string; contract: unknown; adapter: { id: string } },
  evidenceId: string,
) {
  const adapterId = adapterVersion.adapterId;
  const adapterVersionId = adapterVersion.id;
  await tx.adapter.update({ where: { id: adapterId }, data: { status: "production" } });
  await tx.adapterVersion.update({ where: { id: adapterVersionId }, data: { successRate: 1, successfulRuns: { increment: 1 }, consecutiveSuccesses: { increment: 1 } } });
  await bindGeneratedAdapterProjection(tx, run.id, evidenceId, adapterId, adapterVersionId);
  return Object.freeze({ adapterId, adapterVersionId, status: "production" as const, certification: "REPLAY_VERIFIED" as const });
}

async function bindGeneratedAdapterProjection(tx: Prisma.TransactionClient, runId: string, evidenceId: string, adapterId: string, adapterVersionId: string) {
  await Promise.all([
    tx.platformRun.update({ where: { id: runId }, data: { adapterId, adapterVersionId } }),
    tx.placementConveyorAttempt.updateMany({ where: { platformRunId: runId }, data: { adapterVersionId } }),
    tx.placementAttempt.updateMany({ where: { runId }, data: { adapterVersionId } }),
    tx.placementEvidence.updateMany({ where: { id: evidenceId, runId }, data: { adapterVersionId } }),
  ]);
}
async function renewClaimAtPlanningCheckpoint(tx: Prisma.TransactionClient, run: any, work: OrdinaryWork, claim: ClaimPayload, planningAttemptRef: string, checkpoint: "PREPARED" | "PLAN" | "STOP" | "PUBLIC_VERIFICATION" | "CAPTCHA" | "REGISTRATION_RESOURCE" | "LOGIN_EMAIL_CONFIRMATION", now: Date): Promise<ClaimPayload> {
  const fence = await tx.placementConveyorAttempt.findUnique({ where: { platformRunId: run.id }, select: { id: true, status: true, startedAt: true, leaseOwner: true, leaseGeneration: true, leaseExpiresAt: true, conveyor: { select: { status: true } } } });
  if (!fence || fence.status !== "RUNNING" || fence.conveyor.status !== "RUNNING" || !fence.leaseExpiresAt || fence.leaseExpiresAt <= now
    || claim.leaseOwner !== fence.leaseOwner || claim.leaseGeneration !== fence.leaseGeneration) throw new ConflictException("FULFILLMENT_PLANNING_FENCE_STALE");
  const requiredWindow = checkpoint === "PREPARED" ? PLANNING_PROVIDER_WINDOW_MS
    : checkpoint === "CAPTCHA" ? FULFILLMENT_CAPTCHA_CLAIM_MS
      : checkpoint === "REGISTRATION_RESOURCE" ? FULFILLMENT_REGISTRATION_RESOURCE_CLAIM_MS
        : checkpoint === "LOGIN_EMAIL_CONFIRMATION" ? LOGIN_EMAIL_CONFIRMATION_CLAIM_MS
          : FULFILLMENT_WORK_CLAIM_MS;
  if (Date.parse(claim.claimExpiresAt) - now.getTime() >= requiredWindow) return claim;
  const eventId = claimRenewalEventId(work.ref, planningAttemptRef, checkpoint, claim.claimAttempt, claim.leaseGeneration ?? 0);
  const existing = await tx.platformRunEvent.findUnique({ where: { id: eventId } });
  if (existing) {
    const replay = parseClaim(existing.payload);
    if (replay.workRef !== work.ref || replay.generation !== work.generation || replay.claimAttempt !== claim.claimAttempt
      || replay.workerId !== claim.workerId || replay.leaseOwner !== claim.leaseOwner || replay.leaseGeneration !== claim.leaseGeneration) {
      throw new ConflictException("FULFILLMENT_PLANNING_CLAIM_STALE");
    }
    return replay;
  }
  const claimWindow = await workClaimWindow(tx, run.id, work.ref);
  if (claimWindow.startedAt === null) throw new ConflictException("FULFILLMENT_PLANNING_CLAIM_STALE");
  const parentLeaseExpiresAt = await renewFulfillmentAttemptLease(tx, fence, now, "FULFILLMENT_PLANNING_FENCE_STALE",
    ["VERIFY_PUBLIC", "RECONCILE"].includes(work.kind) ? await pendingPublicVerificationDeadlineTx(tx, { ...fence, platformRunId: run.id }, now) ?? undefined : undefined);
  const workDeadline = claimWindow.startedAt + MAX_WORK_AGE_MS;
  const claimExpiresAt = new Date(Math.min(now.getTime() + requiredWindow, parentLeaseExpiresAt.getTime(), workDeadline));
  if (claimExpiresAt <= now) throw new ConflictException("FULFILLMENT_PLANNING_CLAIM_STALE");
  const renewed = { ...claim, renewedAt: now.toISOString(), claimExpiresAt: claimExpiresAt.toISOString() };
  await appendEvent(tx, run, eventId, WORK_CLAIM_RENEWED, renewed);
  return renewed;
}
async function terminalizeExpiredWork(tx: Prisma.TransactionClient, reducer: FulfillmentReducer, run: any, work: OrdinaryWork, now: Date, reconciliationExhausted = false) {
  const fact: FulfillmentWorkFact = reconciliationExhausted
    ? Object.freeze({ kind: "WORK_STOPPED", disposition: "INDETERMINATE", next: "OPERATOR", diagnosticRef: "mutation-reconciliation-recovery-exhausted" })
    : Object.freeze({ kind: "WORK_STOPPED", disposition: "TRANSIENT", next: "RETRY_LATER", diagnosticRef: "fulfillment-work-max-age-exceeded" });
  return terminalizeWorkWithFact(tx, reducer, run, work, now, fact, reconciliationExhausted);
}
/** A later run's clean login of an account that an EARLIER episode already confirmed (an existing account: an earlier
 * run's own fresh confirmation, a login-only proof, or a confirmed legacy row) records only the attempt time. It never
 * re-confirms the row or relabels its lineage (runId, intentId, mutationIntentId, writer, confirmedAt) as this run's: the
 * account's confirmation, registration episode and any trusted intake mapping stay exactly as confirmed. This run's login
 * is recorded by its own PlatformAccount (cleanLoginPassed, LOGIN_SUBMIT mutationIntentId). A credential this run is
 * confirming for the first time (fresh, or unconfirmed) keeps the fresh confirmation path. Returns whether it applied. */
async function recordLaterLoginOfEarlierConfirmedAccountTx(tx: Prisma.TransactionClient, run: { id: string; siteId: string }, credentialRef: string, now: Date) {
  const kept = await tx.siteAccountCredential.updateMany({
    where: { id: credentialRef, siteId: run.siteId, status: "confirmed", confirmedAt: { not: null }, OR: [{ runId: null }, { runId: { not: run.id } }] },
    data: { lastAttemptAt: now },
  });
  return kept.count === 1;
}

/** Root1425: the single place a login-only proof confirms its account. Compare-and-set on the exact submitted,
 * unconfirmed, actually dispatched row of this site; only status/confirmedAt/lastAttemptAt change, so the original
 * registration episode (runId, intentId, mutationIntentId, registration lineage, writer) stays exactly as it was. The
 * proving run is recorded by its PlatformAccount (cleanLoginPassed, LOGIN_SUBMIT mutationIntentId) and its own
 * WORK_SETTLED/STATE receipts. Any other row state refuses the whole settlement (fail closed, nothing confirmed). */
async function confirmProvenSubmittedAccountTx(tx: Prisma.TransactionClient, run: { siteId: string }, credentialRef: string, now: Date) {
  const confirmed = await tx.siteAccountCredential.updateMany({
    where: { id: credentialRef, siteId: run.siteId, status: "submitted", confirmedAt: null, firstSubmittedAt: { not: null } },
    data: { status: "confirmed", confirmedAt: now, lastAttemptAt: now },
  });
  if (confirmed.count !== 1) throw new ConflictException("ACCOUNT_PROOF_CREDENTIAL_NOT_SUBMITTED");
}

async function terminalizeWorkWithFact(tx: Prisma.TransactionClient, reducer: FulfillmentReducer, run: any, work: OrdinaryWork, now: Date, fact: FulfillmentWorkFact, reconciliationExhausted = false) {
  if (await tx.platformRunEvent.findUnique({ where: { id: settledEventId(work.ref) } })) return false;
  // Root2722: a work ended without a receipt (claim expiry, recovery exhaustion, retired route) never leaves its login
  // e-mail confirmation PREPARED: the lifecycle rule settles it (CONSUMED -> RECONCILIATION_REQUIRED, else CANCELLED).
  await closeUnreportedLoginEmailConfirmationTx(tx, { runId: run.id, fulfillmentRef: work.fulfillmentRef, now });
  forgetLoginEmailConfirmationBindingsForWork(work.ref);
  const accepted = await tx.platformRunEvent.findUnique({ where: { id: acceptedEventId(work.fulfillmentRef) } });
  if (!accepted) throw new NotFoundException("FULFILLMENT_NOT_FOUND");
  const acceptedPayload = parseAccepted(accepted.payload);
  const latestStateEvent = await tx.platformRunEvent.findFirst({ where: { runId: run.id, eventType: STATE, payload: { path: ["fulfillmentRef"], equals: work.fulfillmentRef } }, orderBy: { sequence: "desc" } });
  const current = latestStateEvent ? parseStatePayload(latestStateEvent.payload, work.fulfillmentRef) : acceptedPayload.state;
  if (work.generation !== current.version + 1 || current.result) {
    const view = toView(current);
    const updated = await tx.platformRun.updateMany({ where: { id: run.id, version: run.version }, data: { version: { increment: 1 }, writerId: "platform-run-service", sourceLane: "VNEXT" } });
    if (!updated.count) throw new ConflictException("FULFILLMENT_SETTLEMENT_CONFLICT");
    await tx.platformRunEvent.create({ data: eventData(run, run.version + 1, settledEventId(work.ref), WORK_SETTLED, { schemaVersion: "fulfillment-work-settlement/v1", workRef: work.ref, generation: work.generation, workerId: "system-recovery", inputHash: work.inputHash, outputHash: contentHash(fact), fact, view }) });
    return Boolean(current.result);
  }
  const reduced = reducer.reduce(current, fact);
  const view = toView(reduced.state);
  await persistFactProjection(tx, run, acceptedPayload.intent, fact, reduced.state, now);
  const events = [
    { id: settledEventId(work.ref), eventType: WORK_SETTLED, payload: { schemaVersion: "fulfillment-work-settlement/v1", workRef: work.ref, generation: work.generation, workerId: "system-recovery", inputHash: work.inputHash, outputHash: contentHash(fact), fact, view } },
    { id: stateEventId(work.fulfillmentRef, reduced.state.version), eventType: STATE, payload: { schemaVersion: "placement-fulfillment-state/v1", fulfillmentRef: work.fulfillmentRef, state: reduced.state } },
  ];
  const updated = await tx.platformRun.updateMany({ where: { id: run.id, version: run.version }, data: {
    version: { increment: events.length }, currentStage: "settled", status: platformStatus(reduced.state), finishedAt: now,
    spentUsd: new Prisma.Decimal(reduced.state.spentUsd), writerId: "platform-run-service", sourceLane: "VNEXT",
  } });
  if (!updated.count) throw new ConflictException("FULFILLMENT_SETTLEMENT_CONFLICT");
  await tx.platformRunEvent.createMany({ data: events.map((event, index) => eventData(run, run.version + index + 1, event.id, event.eventType, event.payload)) });
  await terminalizeAttempt(tx, run.id, reduced.state, now);
  return true;
}

async function terminalizeAttempt(tx: Prisma.TransactionClient, runId: string, state: InternalFulfillment, now: Date, settledFact?: FulfillmentWorkFact) {
  const attempt = await tx.placementConveyorAttempt.findUnique({
    where: { platformRunId: runId },
    include: { conveyor: { select: { projectRunId: true, policy: true } } },
  });
  await tx.resourceLease.updateMany({
    where: { kind: "proxy", status: "active", runId },
    data: { status: "released", releasedAt: now, reason: "vnext_fulfillment_terminal", writerId: WRITER_ID, sourceLane: "VNEXT" },
  });
  await releaseNeverSubmittedRegistrationResourcesTx(tx, runId, state, now);
  if (!attempt || attempt.status === "TERMINAL") return;
  const ledger = await tx.budgetLedgerEntry.aggregate({
    where: { intentRef: state.ref, status: "COMMITTED" },
    _sum: { committedUsd: true, inputTokens: true, outputTokens: true },
  });
  const modelCalls = await tx.budgetLedgerEntry.count({ where: { intentRef: state.ref, status: "COMMITTED", operation: "AI_PLAN" } });
  const outcome = attempt.operatorInterventions > 0 && state.result?.kind === "VERIFIED_PUBLIC" ? "HUMAN_ASSISTED" : terminalOutcome(state);
  // W3 (additive): a stop settled from a mail wait keeps that wait's finite diagnostic next to its route detail.
  const mailDetail = state.result?.kind === "STOPPED" && settledFact ? attemptBlockerDetailWithMailDiagnostic(attempt.blockerDetail, settledFact) : undefined;
  await tx.placementConveyorAttempt.update({ where: { id: attempt.id }, data: {
    status: "TERMINAL", stage: "TERMINAL", outcome,
    ...(mailDetail ? { blockerDetail: mailDetail as Prisma.InputJsonValue } : {}),
    blockerCode: state.result?.kind === "STOPPED" ? state.result.diagnosticRef.slice(0, 120) : null,
    verifiedPublic: state.result?.kind === "VERIFIED_PUBLIC", accountProven: ["ACCOUNT_PROVEN", "ACCOUNT_NOT_REQUIRED"].includes(state.accountState),
    placementEvidenceId: state.result?.kind === "VERIFIED_PUBLIC" ? state.result.evidenceId : null,
    aiCalls: modelCalls, inputTokens: ledger._sum.inputTokens ?? 0, outputTokens: ledger._sum.outputTokens ?? 0,
    costUsd: Number(ledger._sum.committedUsd ?? 0), finishedAt: now, leaseOwner: null, leaseExpiresAt: null,
  } });
  // Only the explicit fenced login proof has business retries0; the legacy
  // unfenced ACCOUNT_PROOF contract stays unchanged. Malformed proof policy refuses.
  if (!accountProofScope(record(attempt.conveyor.policy ?? {}), attempt.domain) && shouldRetrySubmittedEmailDelivery(attempt, state)) {
    // Defence in depth at the persistence boundary, inside this transaction. It is NOT the only thing standing between
    // a capped conveyor and a second attempt: schema.prisma's @@unique([conveyorId, inputIndex, attemptNumber]) already
    // makes two rows with the same number impossible, and a replayed settlement returns above on status TERMINAL. In
    // every state reachable today count equals attemptNumber, so this check decides nothing the line above did not.
    // It is kept because it is the one check that stays correct if attempt numbering ever stops being contiguous.
    const cap = effectiveMaxTotalAttempts(attempt.conveyor.policy);
    const existing = await tx.placementConveyorAttempt.count({ where: { conveyorId: attempt.conveyorId, inputIndex: attempt.inputIndex } });
    if (existing >= cap) return;
    await tx.placementConveyorAttempt.create({
      data: {
        id: randomUUID(),
        conveyorId: attempt.conveyorId,
        siteId: attempt.siteId,
        candidateId: attempt.candidateId,
        permissionEvidenceId: attempt.permissionEvidenceId,
        domain: attempt.domain,
        inputIndex: attempt.inputIndex,
        attemptNumber: attempt.attemptNumber + 1,
        route: attempt.route,
        stage: "QUEUED",
        status: "PENDING",
        operatorInterventions: 0,
      },
    });
  }
}

/** Releases JIT registration resources when the terminal state proves they no
 * longer belong to active work. Pre-submit resources are invalidated; submitted
 * email-verification resources only release mailbox coordination because the
 * external account mutation may still exist. */
export async function releaseNeverSubmittedRegistrationResourcesTx(
  tx: Prisma.TransactionClient,
  runId: string,
  state: InternalFulfillment,
  now: Date,
) {
  // Resource refs and a pending marker can remain in the reduced terminal
  // state after reconciliation. The canonical mutation ledger below, not
  // those stale projections, decides whether cleanup is safe.
  if (state.result?.kind !== "STOPPED" || state.result.disposition === "INDETERMINATE") {
    return Object.freeze({ credentials: 0, leases: 0, reservations: 0 });
  }
  const registrationMutations = await tx.placementMutationIntent.findMany({
    where: {
      runId,
      fulfillmentRef: state.ref,
      operation: "REGISTRATION_SUBMIT",
      sourceLane: "VNEXT",
    },
    orderBy: { mutationGeneration: "desc" },
    take: 2,
    select: { id: true, status: true, reconciliationCode: true, dispatchedAt: true, dispatchReceiptRef: true, reconciledAt: true, settlementReceiptRef: true },
  });
  const mutation = registrationMutations.length === 1 ? registrationMutations[0]! : null;
  const canonicalAbsentMutation = Boolean(mutation && (
    mutation.status === "CANCELLED"
      && mutation.reconciliationCode === "MUTATION_DISPATCH_NOT_STARTED"
      && !mutation.dispatchedAt
      && !mutation.dispatchReceiptRef
      && Boolean(mutation.reconciledAt)
      && mutation.settlementReceiptRef === mutationSettlementReceiptRef(mutation.id, "MUTATION_DISPATCH_NOT_STARTED")
    || mutation.status === "SETTLED"
      && mutation.reconciliationCode === "EFFECT_ABSENT"
      && Boolean(mutation.dispatchedAt)
      && Boolean(mutation.dispatchReceiptRef)
      && Boolean(mutation.reconciledAt)
      && mutation.settlementReceiptRef === mutationReconciliationReceiptRef(mutation.id, "EFFECT_ABSENT")
  ));
  const submittedEmailVerificationTimeout = state.result.diagnosticRef.startsWith("email-verification-mail-timeout")
    && (state.result.disposition === "TRANSIENT" || submittedEmailVerificationTerminalMailboxFailure(state.result.diagnosticRef))
    && (state.result.next === "RETRY_LATER" || submittedEmailVerificationTerminalMailboxFailure(state.result.diagnosticRef))
    && state.accountRoute === "FRESH_REGISTRATION"
    && state.accountState === "VERIFICATION_REQUIRED"
    && Boolean(state.credentialRef);
  const missingVerificationMailFreshLoginAbsent = state.result.diagnosticRef === "fresh-login-effect-absent-after-missing-verification-mail"
    && state.result.disposition === "UNSUPPORTED"
    && state.result.next === "NEW_INTENT"
    && state.accountRoute === "FRESH_REGISTRATION"
    && state.accountState === "REGISTERED"
    && state.verificationMailMissing === true
    && Boolean(state.credentialRef);
  const submittedEmailDeliveryFailed = submittedEmailVerificationTimeout || submittedEmailVerificationReservationEnded(state) || missingVerificationMailFreshLoginAbsent;
  if (registrationMutations.length && !canonicalAbsentMutation && !submittedEmailDeliveryFailed) {
    return Object.freeze({ credentials: 0, leases: 0, reservations: 0 });
  }
  if (submittedEmailDeliveryFailed) {
    const submittedCredentials = await tx.siteAccountCredential.findMany({
      where: {
        id: state.credentialRef!,
        runId,
        intentId: state.ref,
        status: "submitted",
        sourceLane: "VNEXT",
      },
      select: {
        id: true,
        siteId: true,
        emailAccountId: true,
        registrationPlanHash: true,
        registrationLeaseId: true,
      },
      take: 1,
    });
    const leaseIds = submittedCredentials.flatMap((credential) => credential.registrationLeaseId ? [credential.registrationLeaseId] : []);
    const reservationLineage = submittedCredentials.flatMap((credential) => credential.emailAccountId && credential.registrationPlanHash ? [{
      siteId: credential.siteId,
      emailAccountId: credential.emailAccountId,
      registrationPlanHash: credential.registrationPlanHash,
      purposeRevision: `vnext-registration:${runId}`,
    }] : []);
    const leases = leaseIds.length ? await tx.registrationMailboxLease.updateMany({
      where: { id: { in: leaseIds }, status: "active" },
      data: { status: "released", releasedAt: now, releaseReason: "registration_aborted", writerId: WRITER_ID, sourceLane: "VNEXT" },
    }) : { count: 0 };
    const reservations = reservationLineage.length ? await tx.registrationMailReservationLifecycle.updateMany({
      where: { status: { in: ["RESERVING", "ACTIVE"] }, OR: reservationLineage.map((receipt) => ({ receipt })) },
      data: { status: "CANCELLED", cancelledAt: now },
    }) : { count: 0 };
    const failedMailboxIds = submittedEmailVerificationTerminalMailboxFailure(state.result.diagnosticRef)
      ? [...new Set(submittedCredentials.flatMap((credential) => credential.emailAccountId ? [credential.emailAccountId] : []))]
      : [];
    const [, activeLeaseCount, activeReservationCount] = await Promise.all([
      failedMailboxIds.length ? tx.emailAccount.updateMany({
        where: { id: { in: failedMailboxIds }, status: { not: "failed" } },
        data: { status: "failed", notes: `VNext mailbox cannot be safely reused; manual credential or TLS repair is required: ${state.result.diagnosticRef}` },
      }) : { count: 0 },
      leaseIds.length ? tx.registrationMailboxLease.count({ where: { id: { in: leaseIds }, status: "active" } }) : 0,
      reservationLineage.length ? tx.registrationMailReservationLifecycle.count({
        where: { status: { in: ["RESERVING", "ACTIVE"] }, OR: reservationLineage.map((receipt) => ({ receipt })) },
      }) : 0,
    ]);
    if (activeLeaseCount || activeReservationCount) throw new ConflictException("REGISTRATION_EMAIL_TIMEOUT_RESOURCE_CLEANUP_CONFLICT");
    return Object.freeze({ credentials: 0, leases: leases.count, reservations: reservations.count });
  }
  const credentials = await tx.siteAccountCredential.findMany({
    where: {
      runId,
      intentId: state.ref,
      status: "allocated",
      firstSubmittedAt: null,
      mutationIntentId: null,
      sourceLane: "VNEXT",
    },
    select: {
      id: true,
      siteId: true,
      emailAccountId: true,
      registrationPlanHash: true,
      registrationLeaseId: true,
    },
  });
  if (!credentials.length) return Object.freeze({ credentials: 0, leases: 0, reservations: 0 });
  const credentialIds = credentials.map((credential) => credential.id);
  const leaseIds = credentials.flatMap((credential) => credential.registrationLeaseId ? [credential.registrationLeaseId] : []);
  const reservationLineage = credentials.flatMap((credential) => credential.emailAccountId && credential.registrationPlanHash ? [{
    siteId: credential.siteId,
    emailAccountId: credential.emailAccountId,
    registrationPlanHash: credential.registrationPlanHash,
    purposeRevision: `vnext-registration:${runId}`,
  }] : []);
  const releaseReason = state.result.diagnosticRef.includes("captcha") ? "captcha_unavailable" as const : "pre_submit_failure" as const;
  const leases = leaseIds.length ? await tx.registrationMailboxLease.updateMany({
    where: { id: { in: leaseIds }, status: "active", mutationIntentId: null },
    data: { status: "released", releasedAt: now, releaseReason, writerId: WRITER_ID, sourceLane: "VNEXT" },
  }) : { count: 0 };
  const reservations = reservationLineage.length ? await tx.registrationMailReservationLifecycle.updateMany({
    where: { status: { in: ["RESERVING", "ACTIVE"] }, OR: reservationLineage.map((receipt) => ({ receipt })) },
    data: { status: "CANCELLED", cancelledAt: now },
  }) : { count: 0 };
  const [activeLeaseCount, activeReservationCount] = await Promise.all([
    leaseIds.length ? tx.registrationMailboxLease.count({ where: { id: { in: leaseIds }, status: "active" } }) : 0,
    reservationLineage.length ? tx.registrationMailReservationLifecycle.count({
      where: { status: { in: ["RESERVING", "ACTIVE"] }, OR: reservationLineage.map((receipt) => ({ receipt })) },
    }) : 0,
  ]);
  if (activeLeaseCount || activeReservationCount) throw new ConflictException("REGISTRATION_PRE_SUBMIT_RESOURCE_CLEANUP_CONFLICT");
  const invalidated = await tx.siteAccountCredential.updateMany({
    where: {
      id: { in: credentialIds },
      runId,
      intentId: state.ref,
      status: "allocated",
      firstSubmittedAt: null,
      mutationIntentId: null,
      sourceLane: "VNEXT",
    },
    data: { status: "invalid", lastAttemptAt: now, writerId: WRITER_ID, sourceLane: "VNEXT" },
  });
  if (invalidated.count !== credentialIds.length) throw new ConflictException("REGISTRATION_PRE_SUBMIT_RESOURCE_CLEANUP_CONFLICT");
  return Object.freeze({ credentials: invalidated.count, leases: leases.count, reservations: reservations.count });
}

export async function bindFulfillmentProxy(
  tx: Prisma.TransactionClient,
  run: { id: string; intentId?: string | null; cohortId?: string | null; policyVersion?: string | null },
  attempt: { id: string; siteId: string; site?: { requiresProxy: boolean } | null; conveyor: { targetLink?: { projectId: string } | null } },
  work: Pick<OrdinaryWork, "fulfillmentRef">,
  now: Date,
  proxyPoolId?: string,
) {
  if (!attempt.site?.requiresProxy) return null;
  const expiresAt = new Date(now.getTime() + MAX_WORK_AGE_MS);
  const existing = await tx.resourceLease.findFirst({
    where: {
      kind: "proxy", status: "active", runId: run.id, ownerId: work.fulfillmentRef, expiresAt: { gt: now },
    },
    include: { proxyEndpoint: true },
  });
  if (existing?.proxyEndpoint) {
    const eligible = await tx.proxyEndpoint.findFirst({ where: { id: existing.proxyEndpoint.id, ...PLACEMENT_PROXY_AVAILABILITY_WHERE, ...(proxyPoolId ? { poolId: proxyPoolId } : {}) } });
    if (!eligible) throw new ConflictException("FULFILLMENT_PROXY_UNAVAILABLE");
    await tx.resourceLease.update({ where: { id: existing.id }, data: { expiresAt, generation: existing.generation, scope: attempt.id, writerId: WRITER_ID, sourceLane: "VNEXT" } });
    return proxyBinding(existing.id, eligible);
  }
  if (existing) throw new ConflictException("FULFILLMENT_PROXY_UNAVAILABLE");

  await tx.resourceLease.updateMany({
    where: { kind: "proxy", status: "active", expiresAt: { lte: now } },
    data: { status: "expired", releasedAt: now, reason: "vnext_fulfillment_proxy_expired", writerId: WRITER_ID, sourceLane: "VNEXT" },
  });
  const endpoint = await tx.proxyEndpoint.findFirst({
    where: { ...PLACEMENT_PROXY_AVAILABILITY_WHERE, ...(proxyPoolId ? { poolId: proxyPoolId } : {}), resourceLeases: { none: { status: "active" } } },
    orderBy: [{ errorCount: "asc" }, { lastCheckedAt: "desc" }, { id: "asc" }],
  });
  const projectId = attempt.conveyor.targetLink?.projectId;
  if (!endpoint || !projectId) throw new ConflictException(endpoint ? "FULFILLMENT_PROXY_PROJECT_MISSING" : "FULFILLMENT_PROXY_UNAVAILABLE");
  const lease = await tx.resourceLease.create({ data: {
    kind: "proxy", resourceId: endpoint.id, projectId, siteId: attempt.siteId, proxyEndpointId: endpoint.id,
    reason: "vnext_fulfillment", scope: attempt.id, ownerId: work.fulfillmentRef, generation: 1,
    policyVersion: run.policyVersion, writerId: WRITER_ID, sourceLane: "VNEXT", intentId: run.intentId,
    runId: run.id, cohortId: run.cohortId, expiresAt,
  } });
  return proxyBinding(lease.id, endpoint);
}
/** `prior` is the state the fact was reduced from; only an EFFECT_EXISTS reconciliation of an uncertain placement
 * dispatch reads it (P2-7), and without it that projection is refused. */
async function persistFactProjection(tx: Prisma.TransactionClient, run: any, intent: MaterializedPlacementIntent, fact: FulfillmentWorkFact, state: InternalFulfillment, now: Date, prior?: InternalFulfillment) {
  const mutationIntentRef = "mutationIntentRef" in fact && typeof fact.mutationIntentRef === "string" ? fact.mutationIntentRef : null;
  if (mutationIntentRef) {
    const dispatchOutcome = fact.kind === "MUTATION_DISPATCH_UNCERTAIN" ? "UNCERTAIN" : fact.kind === "MUTATION_DISPATCH_NOT_STARTED" ? "NOT_DISPATCHED" : "CONFIRMED";
    const requiresReconciliation = fact.kind === "PLACEMENT_COMPLETED" && fact.persistence === "UNCERTAIN";
    await settleMutationDispatchTx(tx, { mutationIntentRef, runId: run.id, factKind: fact.kind, dispatchOutcome, requiresReconciliation, now });
  }
  if (fact.kind === "RECONCILIATION_COMPLETED") {
    // A delayed check is an observation, not the final reconciliation receipt.
    // Keep the original mutation unresolved so a later EFFECT_EXISTS can settle it.
    if (!state.result && state.pendingReconciliation === "PLACEMENT_WRITE" && fact.operation === "PLACEMENT_WRITE" && fact.outcome !== "EFFECT_EXISTS") return;
    // Read before the reconciliation settles the intent: that settlement overwrites how it was dispatched.
    const uncertainPlacementDispatch = fact.operation === "PLACEMENT_WRITE" && fact.outcome === "EFFECT_EXISTS"
      ? await uncertainPlacementDispatchTx(tx, run.id)
      : null;
    const pending = await settleMutationReconciliationTx(tx, { runId: run.id, operation: fact.operation, outcome: fact.outcome, now });
    if (fact.operation === "PLACEMENT_WRITE" && fact.outcome === "EFFECT_EXISTS") {
      if (uncertainPlacementDispatch && uncertainPlacementDispatch.id === pending.id) {
        await projectReconciledUncertainPlacementTx(tx, run, intent, fact, uncertainPlacementDispatch, prior, now);
      } else {
        const persisted = await tx.placementAttempt.updateMany({
          where: { runId: run.id, mutationIntentId: pending.id, sourceLane: "VNEXT", status: "RECONCILIATION_REQUIRED" },
          data: { status: "PERSISTED", candidatePublicUrl: fact.publicUrl ?? undefined, finishedAt: now },
        });
        if (persisted.count !== 1) throw new ConflictException("PLACEMENT_RECONCILIATION_PROJECTION_INVALID");
      }
    }
    if (fact.operation === "LOGIN_SUBMIT" && fact.outcome === "EFFECT_EXISTS") {
      if (!state.credentialRef || !state.authStateRef || fact.pageState.session.auth !== "CLEAN_LOGIN_VERIFIED") throw new ConflictException("RECONCILIATION_PROOF_INVALID");
      // ESG-09: an activation never confirms its credential (the reducer refuses these facts first; this is the projection's own fence).
      if (state.accountRecovery?.mode === "ACTIVATION_ONLY") throw new ConflictException("ACCOUNT_ACTIVATION_EFFECT_FORBIDDEN");
      if (state.accountRecovery && state.credentialRef !== state.accountRecovery.credentialId) throw new ConflictException("ACCOUNT_RECOVERY_CREDENTIAL_MISMATCH");
      const credential = await tx.siteAccountCredential.findUnique({ where: { id: state.credentialRef }, select: { secretRef: true } });
      if (!credential?.secretRef) throw new ConflictException("FULFILLMENT_CREDENTIAL_REQUIRED");
      const existing = await tx.platformAccount.findFirst({ where: { runId: run.id, siteAccountCredentialId: state.credentialRef } });
      const data = { siteId: run.siteId, siteAccountCredentialId: state.credentialRef, cleanLoginPassed: true, cleanLoginCheckedAt: now, cleanLoginFailureReason: null, secretRef: state.authStateRef, writerId: WRITER_ID, sourceLane: "VNEXT", intentId: run.intentId, cohortId: run.cohortId, policyVersion: run.policyVersion, mutationIntentId: pending.id };
      if (existing) await tx.platformAccount.update({ where: { id: existing.id }, data });
      else await tx.platformAccount.create({ data: { runId: run.id, ...data } });
      // A recovered account keeps its link to the registration that created it.
      if (state.result?.kind === "ACCOUNT_PROVEN") await confirmProvenSubmittedAccountTx(tx, run, state.result.credentialRef, now);
      else if (await recordLaterLoginOfEarlierConfirmedAccountTx(tx, run, state.credentialRef, now)) { /* lineage kept */ }
      else await tx.siteAccountCredential.updateMany({ where: { id: state.credentialRef, siteId: run.siteId }, data: { status: "confirmed", confirmedAt: now, lastAttemptAt: now, ...(state.accountRecovery ? {} : { mutationIntentId: pending.id }), writerId: WRITER_ID, sourceLane: "VNEXT" } });
    }
  }
  if (fact.kind === "REGISTRATION_COMPLETED" || fact.kind === "MUTATION_DISPATCH_UNCERTAIN" && fact.operation === "REGISTRATION_SUBMIT") {
    await tx.placementConveyorAttempt.updateMany({ where: { platformRunId: run.id, registrationSubmits: 0 }, data: { registrationSubmits: 1 } });
  }
  if (fact.kind === "PLACEMENT_COMPLETED" || fact.kind === "MUTATION_DISPATCH_UNCERTAIN" && fact.operation === "PLACEMENT_WRITE") {
    await tx.placementConveyorAttempt.updateMany({ where: { platformRunId: run.id, placementWrites: 0 }, data: { placementWrites: 1 } });
  }
  if (fact.kind === "CLEAN_LOGIN_COMPLETED") {
    // A recovery confirms only the credential its marker selected.
    // ESG-09: an activation never confirms its credential (the reducer refuses these facts first; this is the projection's own fence).
    if (state.accountRecovery?.mode === "ACTIVATION_ONLY") throw new ConflictException("ACCOUNT_ACTIVATION_EFFECT_FORBIDDEN");
    if (state.accountRecovery && fact.credentialRef !== state.accountRecovery.credentialId) throw new ConflictException("ACCOUNT_RECOVERY_CREDENTIAL_MISMATCH");
    const credential = await tx.siteAccountCredential.findUnique({ where: { id: fact.credentialRef }, select: { secretRef: true } });
    if (!credential?.secretRef) throw new ConflictException("FULFILLMENT_CREDENTIAL_REQUIRED");
    const existing = await tx.platformAccount.findFirst({ where: { runId: run.id, siteAccountCredentialId: fact.credentialRef } });
    const data = { siteId: run.siteId, siteAccountCredentialId: fact.credentialRef, cleanLoginPassed: true, cleanLoginCheckedAt: now, cleanLoginFailureReason: null, secretRef: fact.authStateRef, writerId: WRITER_ID, sourceLane: "VNEXT", intentId: run.intentId, cohortId: run.cohortId, policyVersion: run.policyVersion, mutationIntentId: fact.mutationIntentRef };
    if (existing) await tx.platformAccount.update({ where: { id: existing.id }, data });
    else await tx.platformAccount.create({ data: { runId: run.id, ...data } });
    // A recovered account keeps its link to the registration that created it.
    if (state.result?.kind === "ACCOUNT_PROVEN") await confirmProvenSubmittedAccountTx(tx, run, state.result.credentialRef, now);
    else if (await recordLaterLoginOfEarlierConfirmedAccountTx(tx, run, fact.credentialRef, now)) { /* lineage kept */ }
    else await tx.siteAccountCredential.updateMany({ where: { id: fact.credentialRef, siteId: run.siteId }, data: { status: "confirmed", confirmedAt: now, lastAttemptAt: now, ...(state.accountRecovery ? {} : { ...freshCredentialConfirmationLineage(run, state), cohortId: run.cohortId, policyVersion: run.policyVersion, ...(fact.mutationIntentRef ? { mutationIntentId: fact.mutationIntentRef } : {}) }), writerId: WRITER_ID, sourceLane: "VNEXT" } });
  }
  if (fact.kind === "PLACEMENT_COMPLETED") {
    const account = await tx.platformAccount.findFirst({ where: { runId: run.id, cleanLoginPassed: true } });
    if (!account && state.accountRoute !== "ACCOUNTLESS") throw new ConflictException("ACCOUNT_ACCESS_REQUIRED");
    await tx.placementAttempt.upsert({ where: { idempotencyKey: `vnext-placement:${fact.mutationIntentRef}` }, update: {}, create: { runId: run.id, platformAccountId: account?.id ?? null, adapterVersionId: run.adapterVersionId, entityId: intent.targetLink.id, placementKind: "profile_website", status: fact.persistence === "PROVEN" ? "PERSISTED" : "RECONCILIATION_REQUIRED", candidatePublicUrl: fact.publicUrl, idempotencyKey: `vnext-placement:${fact.mutationIntentRef}`, writerId: WRITER_ID, sourceLane: "VNEXT", intentId: run.intentId, cohortId: run.cohortId, policyVersion: run.policyVersion, mutationIntentId: fact.mutationIntentRef, submittedAt: now, finishedAt: fact.persistence === "PROVEN" ? now : null } });
  }
}

type UncertainPlacementDispatch = Readonly<{
  id: string;
  runId: string;
  siteId: string;
  targetLinkId: string | null;
  fulfillmentRef: string;
  operation: string;
  sourceLane: string;
  status: string;
  dispatchedAt: Date | null;
  dispatchReceiptRef: string | null;
  settlementReceiptRef: string | null;
}>;

/** P2-7: the run's placement write that awaits reconciliation because its dispatch itself was uncertain (settled from
 * MUTATION_DISPATCH_UNCERTAIN, directly or through crash recovery), or null. It is the intent
 * settleMutationReconciliationTx selects; its fields are copied because that settlement then overwrites them. */
async function uncertainPlacementDispatchTx(tx: Prisma.TransactionClient, runId: string): Promise<UncertainPlacementDispatch | null> {
  const mutation = await tx.placementMutationIntent.findFirst({
    where: { runId, operation: "PLACEMENT_WRITE", sourceLane: "VNEXT", status: "RECONCILIATION_REQUIRED" },
    orderBy: { mutationGeneration: "desc" },
  });
  if (!mutation || mutation.reconciliationCode !== "MUTATION_DISPATCH_UNCERTAIN") return null;
  return Object.freeze({
    id: mutation.id, runId: mutation.runId, siteId: mutation.siteId, targetLinkId: mutation.targetLinkId,
    fulfillmentRef: mutation.fulfillmentRef, operation: mutation.operation, sourceLane: mutation.sourceLane, status: mutation.status,
    dispatchedAt: mutation.dispatchedAt, dispatchReceiptRef: mutation.dispatchReceiptRef, settlementReceiptRef: mutation.settlementReceiptRef,
  });
}

/** P2-7: an uncertain placement dispatch creates no placement row (its page response was lost), so the read-only
 * reconciliation that proves the effect exists projects that row here: PERSISTED, never VERIFIED_PUBLIC. Anonymous
 * VERIFY_PUBLIC of the exact URL still decides the result. The row is bound to exactly this run's single uncertain
 * write of the accepted target, on the site's own origin, and to the URL the dispatch bound when it bound one;
 * anything else keeps the refusal the missing row used to cause. */
async function projectReconciledUncertainPlacementTx(
  tx: Prisma.TransactionClient,
  run: any,
  intent: MaterializedPlacementIntent,
  fact: Extract<FulfillmentWorkFact, { kind: "RECONCILIATION_COMPLETED" }>,
  mutation: UncertainPlacementDispatch,
  prior: InternalFulfillment | undefined,
  now: Date,
) {
  const publicUrl = reconciledPlacementPublicUrl(fact.publicUrl, intent.canonicalOrigin);
  if (!prior || prior.result || prior.pendingReconciliation !== "PLACEMENT_WRITE" || prior.placementState !== "INTENT_PREPARED"
    || !publicUrl || prior.candidatePublicUrl !== null && prior.candidatePublicUrl !== publicUrl
    || fact.pageState.site.siteId !== intent.siteId || fact.pageState.site.location.origin !== intent.canonicalOrigin
    || mutation.runId !== run.id || mutation.siteId !== intent.siteId || mutation.fulfillmentRef !== prior.ref
    || mutation.targetLinkId !== intent.targetLink.id || mutation.operation !== "PLACEMENT_WRITE" || mutation.sourceLane !== "VNEXT"
    || mutation.status !== "RECONCILIATION_REQUIRED" || !mutation.dispatchedAt || !mutation.dispatchReceiptRef || mutation.settlementReceiptRef
    || await tx.placementAttempt.count({ where: { runId: run.id } })) {
    throw new ConflictException("PLACEMENT_RECONCILIATION_PROJECTION_INVALID");
  }
  const account = await tx.platformAccount.findFirst({ where: { runId: run.id, cleanLoginPassed: true } });
  if (!account && prior.accountRoute !== "ACCOUNTLESS") throw new ConflictException("ACCOUNT_ACCESS_REQUIRED");
  await tx.placementAttempt.create({ data: {
    runId: run.id, platformAccountId: account?.id ?? null, adapterVersionId: run.adapterVersionId, entityId: intent.targetLink.id,
    placementKind: "profile_website", status: "PERSISTED", candidatePublicUrl: publicUrl, idempotencyKey: `vnext-placement:${mutation.id}`,
    writerId: WRITER_ID, sourceLane: "VNEXT", intentId: run.intentId, cohortId: run.cohortId, policyVersion: run.policyVersion,
    mutationIntentId: mutation.id, submittedAt: mutation.dispatchedAt, finishedAt: now,
  } });
}

/** A reconciled placement's public URL when it is a page of the intent's own site, in the form the anonymous verifier
 * accepts and records (an https href on the canonical origin, without credentials); otherwise null. */
function reconciledPlacementPublicUrl(raw: string | null, canonicalOrigin: string) {
  if (typeof raw !== "string") return null;
  try {
    const url = new URL(raw);
    return url.protocol === "https:" && url.origin === new URL(canonicalOrigin).origin && !url.username && !url.password && url.href === raw ? raw : null;
  } catch {
    return null;
  }
}

/** Wall-clock budget for the retrying inside ONE worker callback of an e-mail verification (PGB-02). Settlements of
 * unrelated fulfillments conflict pairwise under Serializable isolation, so N overlapping ones need up to N attempts, and
 * a fixed count of 8 attempts (about 1.3 s) ran out once 16 or more overlapped. So the retry is bounded by elapsed time:
 * it keeps retrying while its next attempt can still end inside this budget. The worker gives admit, consume and settle
 * 15 s each (callbackTimeoutMs, apps/worker/src/placement-fulfillment-api-repository.ts), and the issue rides on the
 * mail wait's own timeout plus the same 15 s, so at least 6 s remain for the rest of the callback. */
export const EMAIL_VERIFICATION_CALLBACK_RETRY_BUDGET_MS = 9_000;
/** The part of that budget the verification resource context may spend when it is read on its own. The wait and
 * consume services read it first, as a separate call, and then issue or consume with the rest of the callback's
 * budget, which those share between their own context re-read and their transaction. */
export const EMAIL_VERIFICATION_CONTEXT_RETRY_BUDGET_MS = 2_500;
const EMAIL_VERIFICATION_RETRY_BASE_MS = 10;
const EMAIL_VERIFICATION_RETRY_CAP_MS = 320;

/** The instant (on the retry clock) until which one callback of an e-mail verification may retry. */
function emailVerificationRetryDeadline(budgetMs = EMAIL_VERIFICATION_CALLBACK_RETRY_BUDGET_MS) {
  return globalThis.performance.now() + budgetMs;
}

/** A transaction PostgreSQL rolled back as a serialization failure or a deadlock: P2034 from a model statement or the
 * commit, or P2010 carrying SQLSTATE 40001/40P01 from a raw statement (an advisory lock, the legacy-consumption lookup).
 * Nothing else: a connection loss or a closed transaction is not known to have rolled back, and a refusal is an answer. */
export function isRolledBackTransactionConflict(error: unknown) {
  if (!error || typeof error !== "object") return false;
  const { code, meta } = error as { code?: unknown; meta?: unknown };
  if (code === "P2034") return true;
  const sqlState = meta && typeof meta === "object" ? (meta as { code?: unknown }).code : undefined;
  return code === "P2010" && (sqlState === "40001" || sqlState === "40P01");
}

/**
 * Runs an e-mail verification transaction (settle of VERIFY_EMAIL work, consume, issue, the resource context, and the
 * authority load of an EMAIL_VERIFICATION_SUBMIT admit) again when PostgreSQL rolled it back (PG-R0-01, PGB-01). Safe
 * because each such transaction is all-or-nothing in the database and has no effect outside it (delivery, successor
 * scheduling and admission run after its commit), and because each is idempotent and re-reads everything on a fresh
 * snapshot: settle returns an existing settlement and re-evaluates the proof from scratch, consume and issue return an
 * existing marker, and the authority load appends the dispatch page state under its deterministic event id or finds
 * it already there. Only rolled-back conflicts are retried, after a jittered, exponentially growing and capped
 * wait, until the callback's deadline (PGB-02): no attempt starts that, judged by the slowest attempt so far, could not
 * end before it. The first attempt always runs, and the last attempt's own error is rethrown unchanged.
 */
export async function retryEmailVerificationTransaction<T>(transaction: () => Promise<T>, options: Readonly<{
  random?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** Monotonic milliseconds; performance.now() unless a test supplies its own. */
  clock?: () => number;
  /** The callback's deadline on that clock, shared by its transactions; one callback budget from now by default. */
  deadline?: number;
}> = {}): Promise<T> {
  const random = options.random ?? Math.random;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const clock = options.clock ?? (() => globalThis.performance.now());
  const deadline = options.deadline ?? clock() + EMAIL_VERIFICATION_CALLBACK_RETRY_BUDGET_MS;
  let slowestAttemptMs = 0;
  for (let attempt = 1; ; attempt += 1) {
    const started = clock();
    try { return await transaction(); }
    catch (error) {
      if (!isRolledBackTransactionConflict(error)) throw error;
      slowestAttemptMs = Math.max(slowestAttemptMs, clock() - started);
      const window = Math.min(EMAIL_VERIFICATION_RETRY_CAP_MS, EMAIL_VERIFICATION_RETRY_BASE_MS * 2 ** Math.min(attempt, 6));
      const wait = EMAIL_VERIFICATION_RETRY_BASE_MS + Math.floor(random() * window);
      if (clock() + wait + slowestAttemptMs > deadline) throw error;
      await sleep(wait);
    }
  }
}

/*
 * E-mail verification: locks and their order (LEAD DECISIONS D11).
 *
 * The binder lives in this file, not in placement-fulfillment-durable-internal.ts, because it appends its claim with
 * appendEvent (the PlatformRun version fence) and shares usableVerificationReservationTx, which needs
 * submittedLoginMailRecoveryAuthorizationValid and WRITER_ID; all three are here, and this file already imports the
 * internal module, so the reverse import would be a cycle. Admission receives the binder as a closure
 * (BindEmailVerificationTx), so platform-mutation-admission.ts never imports this file either.
 *
 * Locks, in the order each transaction takes them (A = advisory xact lock, R = row lock from an UPDATE/INSERT, K = the
 * FOR KEY SHARE lock an INSERT's foreign-key check takes on the referenced row); as observed in pg_locks and pgrowlocks
 * (reviews pg-r0b C9):
 * - admit, authority load (Serializable): A fulfillment-authority:<workRef>; R PlatformRun (appendEvent of the
 *   dispatch STRUCTURED_PAGE_STATE). Committed before admission starts; it holds nothing the others wait for. An
 *   e-mail verification's load is retried whole when PostgreSQL rolls it back (PGB-01); a retry takes the same locks
 *   again in the same order, after the aborted attempt released them.
 * - admit, admission (ReadCommitted): A mutation-admission:<fulfillmentRef>:EMAIL_VERIFICATION_SUBMIT; INSERT
 *   PlacementMutationIntent (unique fulfillmentRef+operation+ordinal) with K PlatformRun and K PlacementConveyorAttempt
 *   from its foreign keys; binder: A email-verification-artifact:<artifactId>; reads only (ISSUED, state, lifecycle and
 *   receipt, recovery event, credential, registration intent, legacy CONSUMED, claim); R PlatformRun + INSERT CLAIMED
 *   (primary key). The binder never writes the lifecycle row. K conflicts only with FOR UPDATE (a delete or a
 *   key-column update); the transactions listed here update the run and attempt rows in non-key columns only (FOR NO
 *   KEY UPDATE, compatible with K), so these K locks neither wait on them nor make them wait. Admission is not retried
 *   (D10).
 * - consume (Serializable): A fulfillment-work:<workRef>; reads the work's settlement event (none) and the claim and its
 *   intent; R PlatformRun + INSERT CONSUMED. (Its resource-context read runs in its own read-only transaction first.)
 * - issue (Serializable): A fulfillment-work:<workRef>; reads the work's settlement event (none); R PlatformRun + INSERT
 *   ISSUED. (Its resource-context read runs in its own read-only transaction first.)
 * - The work's settlement fence (PG-W5-R0-01) adds reads only, no lock: the resource context, the authority load (for an
 *   e-mail verification), the binder (after its run read), issue and consume each refuse when the work's settlement
 *   event exists. Issue and consume read it under the fulfillment-work lock settle holds while it appends that event;
 *   their snapshot is taken at the lock request, so a settlement that committed while they waited is not visible to
 *   that read, but it also moved the run row their append updates: the Serializable transaction aborts (40001) and is
 *   retried on a fresh snapshot that sees it. The binder runs in admission's ReadCommitted transaction under no work
 *   lock: it reads the run, then the settlement event; a settlement committed after that read has moved the run's
 *   version, so its version-fenced CLAIMED append fails and the admission rolls back whole.
 * - The lineage route (PG-W5-R0-02) adds reads only: the run row, which the authority load and the binder already read
 *   and the resource context now reads once more, unlocked.
 * - settle (Serializable): A fulfillment-work:<workRef>; R PlacementConveyorAttempt (renewFulfillmentAttemptLease, the
 *   lease renewal, before anything else is read or written); proof: reads, then R RegistrationMailReservationLifecycle
 *   (the conditional ACTIVE -> CONSUMED update); [crash recovery: the recovered uncertain fact's own
 *   settleMutationDispatchTx, as below]; settleMutationDispatchTx: A mutation-admission:<fulfillmentRef>:<op>; the
 *   intent's budget reservation INSERTed into BudgetLedgerEntry when absent (K PlatformRun and K PlacementMutationIntent
 *   from its foreign keys), then R BudgetLedgerEntry (its transition), and only then R PlacementMutationIntent (the
 *   ledger row before the intent row); R PlatformRun (the settlement's version update); then, only for a terminal
 *   result, the cleanup's R RegistrationMailboxLease and R lifecycle rows of this same run (its attempt row is already
 *   held).
 * No cycle: the artifact lock is taken only by the binder, and only after the mutation-admission lock; admit, consume
 * and issue take the PlatformRun row last and never lock a lifecycle row, nor an attempt row beyond admission's K
 * (which no FOR NO KEY UPDATE waits on); settle takes the lifecycle row of
 * its own run (before the mutation-admission lock, and again in its terminal cleanup), and the only other takers of
 * lifecycle rows, the expiry sweeper and the other terminal cleanups, hold nothing else. Settle's first row lock, the
 * attempt row, is also taken by this run's other fulfillment-work transactions (claim, planning renewals, a stale
 * settle), each before any lifecycle row or mutation-admission lock, and by the conveyor's own lease and terminal
 * transactions (platform-conveyor.service.ts), which take no lifecycle row and no mutation-admission, artifact or
 * fulfillment-work lock; whoever waits for it holds nothing settle later needs.
 * Serialization failures are not deadlocks: unrelated fulfillments' Serializable transactions conflict on shared
 * index pages under ordinary concurrency (PG-R0-01), and nothing above the repository retries them. So settle of
 * VERIFY_EMAIL work, consume, issue, the resource context and an e-mail verification admit's authority load run
 * through retryEmailVerificationTransaction: a transaction PostgreSQL rolled back (P2034, or SQLSTATE 40001/40P01 from
 * a raw statement) is rolled back whole, including the CONSUMED mark, and runs again on a fresh snapshot, so the
 * settlement re-evaluates the proof from scratch. The retrying of one worker callback is bounded by elapsed time, not
 * by a count of attempts (PGB-02): EMAIL_VERIFICATION_CALLBACK_RETRY_BUDGET_MS from the callback's start, shared by its
 * transactions, well inside the worker's 15 s. No lock is added to queue overlapping settles: an advisory lock taken
 * inside a Serializable transaction does not move its snapshot past the previous holder's commit (the snapshot is taken
 * at the transaction's first statement, the lock request itself), so it would not remove these conflicts, and holding
 * one outside the transaction would need a second pooled connection per settle. Admission is not retried here: a
 * rolled-back admission leaves no intent or claim and answers 500 (D10).
 */

/** Root2692: one claim renewal for the login confirmation wait: the longest wait plus the admit, consume, click and
 * settle after it. Never past the attempt lease or the work's age limit (renewClaimAtPlanningCheckpoint). */
export const LOGIN_EMAIL_CONFIRMATION_CLAIM_MS = 180_000;
const LOGIN_EMAIL_CONFIRMATION_MAILBOX_STATUSES: ReadonlySet<string> = new Set(["available", "reserved", "used"]);
const LOGIN_EMAIL_CONFIRMATION_INTENT_REF = /^[A-Za-z0-9:_-]{1,160}$/u;

export type LoginEmailConfirmationWaitContext =
  | Readonly<{ kind: "UNAVAILABLE"; reason: LoginEmailConfirmationUnavailableReason }>
  | Readonly<{
    kind: "READY"; runId: string; fulfillmentRef: string; siteId: string; siteHost: string; credentialRef: string; emailAccountId: string;
    recipient: string; since: Date; loginMutationIntentRef: string; waitBudgetMs: number;
    /** Root2692 integration: the renewed claim end (never past the attempt lease), for the lease answer. */
    claimExpiresAt: string;
    /** Root2722: the capability's own expiry; the in-process value binding never outlives it or the claim. */
    capabilityExpiresAtMs: number;
    /** The repository clock the binding was read at (the in-process value binding's time base). */
    nowMs: number;
  }>;

/** The conveyor policy's one existing credential for this domain (the execution's policyCredentialId), or null. */
export function existingCredentialOfPolicy(policy: Readonly<Record<string, unknown>>, domain: string): string | null {
  const account = asOptionalRecord(asOptionalRecord(policy.existingAccountsByDomain)[domain]);
  return typeof account.credentialId === "string" && account.credentialId ? account.credentialId : null;
}

/** Root2692: the parsed capability when it applies to exactly this credential, the canonical origin's host and now;
 * otherwise null (no credential, no or malformed capability, another credential or host, expired). */
export function applicableLoginEmailConfirmationCapability(policy: Readonly<Record<string, unknown>>, credentialRef: string | null, canonicalOrigin: string, now: Date): LoginEmailConfirmationCapability | null {
  if (!credentialRef) return null;
  let canonicalHost = "";
  try { canonicalHost = new URL(canonicalOrigin).hostname.toLowerCase(); } catch { return null; }
  const capability = parseLoginEmailConfirmationCapability(policy.loginEmailConfirmation);
  return loginEmailConfirmationCapabilityApplies(capability, { credentialRef, canonicalHost, nowMs: now.getTime() }) ? capability : null;
}

/**
 * Root2692: the wait's binding, in the brief's order: a CLEAN_LOGIN work (else 409), unsettled (else 409), a RUNNING
 * claim of this worker (else LOGIN_EMAIL_CONFIRMATION_CLAIM_STALE, 409); then the finite answers: the capability applies
 * to the work's existing credential, the intent's canonical host and now (CAPABILITY_INVALID); the named login intent
 * is this run's, fulfillment's, site's and attempt's VNEXT LOGIN_SUBMIT, PREPARED or DISPATCHED (LOGIN_INTENT_UNBOUND);
 * no LOGIN_EMAIL_CONFIRMATION_SUBMIT exists for the fulfillment, at most one ever (CAPABILITY_INVALID); the credential
 * is that id, on this run's site, with a bound EmailAccount (MAILBOX_UNBOUND); the EmailAccount has an address, a
 * secret reference and a usable status (MAILBOX_UNAVAILABLE). Freshness is the login intent's creation, floored to the
 * whole second (mail Date headers carry seconds only).
 */
async function loginEmailConfirmationBindingTx(tx: Prisma.TransactionClient, input: Readonly<{ workRef: string; workerId: string; loginMutationIntentRef: unknown; now: Date }>) {
  const unavailable = (reason: LoginEmailConfirmationUnavailableReason) => Object.freeze({ kind: "UNAVAILABLE" as const, reason });
  const request = await tx.platformRunEvent.findUnique({ where: { id: input.workRef } });
  if (!request || request.eventType !== WORK_REQUESTED) throw new NotFoundException("FULFILLMENT_WORK_NOT_FOUND");
  const work = parseWork(request.payload);
  if (work.kind !== "CLEAN_LOGIN") throw new ConflictException("LOGIN_EMAIL_CONFIRMATION_WORK_KIND_INVALID");
  if (await tx.platformRunEvent.findUnique({ where: { id: settledEventId(input.workRef) }, select: { id: true } })) throw new ConflictException("LOGIN_EMAIL_CONFIRMATION_WORK_ALREADY_SETTLED");
  const run = await tx.platformRun.findUnique({ where: { id: request.runId } });
  if (!run) throw new NotFoundException("FULFILLMENT_RUN_NOT_FOUND");
  const claim = await latestWorkClaim(tx, run.id, input.workRef);
  const attempt = await tx.placementConveyorAttempt.findUnique({ where: { platformRunId: run.id }, include: { conveyor: { select: { status: true, policy: true } } } });
  if (!claim || !attempt || !claimMatchesFence(claim, work, input.workerId, attempt, input.now, ["RUNNING"])) throw new ConflictException("LOGIN_EMAIL_CONFIRMATION_CLAIM_STALE");
  const accepted = await tx.platformRunEvent.findUnique({ where: { id: acceptedEventId(work.fulfillmentRef) } });
  if (!accepted) throw new NotFoundException("FULFILLMENT_NOT_FOUND");
  const intent = parseAccepted(accepted.payload).intent;
  const policy = record(attempt.conveyor.policy);
  const live = !(policy.executionScope === "READONLY" || policy.allowedEffects === "READONLY");
  const credentialRef = existingCredentialOfPolicy(policy, intent.domain);
  const capability = live && credentialRef ? applicableLoginEmailConfirmationCapability(policy, credentialRef, intent.canonicalOrigin, input.now) : null;
  if (!capability || !credentialRef) return unavailable("CAPABILITY_INVALID");
  const loginRef = typeof input.loginMutationIntentRef === "string" && LOGIN_EMAIL_CONFIRMATION_INTENT_REF.test(input.loginMutationIntentRef) ? input.loginMutationIntentRef : null;
  const login = loginRef ? await tx.placementMutationIntent.findUnique({ where: { id: loginRef } }) : null;
  if (!login || login.id !== loginRef || login.runId !== run.id || login.fulfillmentRef !== work.fulfillmentRef || login.siteId !== run.siteId
    || login.conveyorAttemptId !== attempt.id || login.operation !== "LOGIN_SUBMIT" || login.sourceLane !== "VNEXT"
    || !["PREPARED", "DISPATCHED"].includes(login.status) || !(login.createdAt instanceof Date) || !Number.isFinite(login.createdAt.getTime())) {
    return unavailable("LOGIN_INTENT_UNBOUND");
  }
  if (await tx.placementMutationIntent.findFirst({ where: { fulfillmentRef: work.fulfillmentRef, operation: LOGIN_EMAIL_CONFIRMATION_SUBMIT }, select: { id: true } })) {
    return unavailable("CAPABILITY_INVALID");
  }
  const credential = await tx.siteAccountCredential.findUnique({ where: { id: credentialRef }, select: { id: true, siteId: true, emailAccountId: true } });
  if (!credential || credential.id !== credentialRef || credential.siteId !== run.siteId || !credential.emailAccountId) return unavailable("MAILBOX_UNBOUND");
  const mailbox = await tx.emailAccount.findUnique({ where: { id: credential.emailAccountId }, select: { id: true, email: true, secretRef: true, status: true } });
  if (!mailbox || mailbox.id !== credential.emailAccountId || !mailbox.email?.trim() || !mailbox.secretRef || !LOGIN_EMAIL_CONFIRMATION_MAILBOX_STATUSES.has(String(mailbox.status))) {
    return unavailable("MAILBOX_UNAVAILABLE");
  }
  return Object.freeze({
    kind: "BOUND" as const, run, work, claim, attemptLeaseExpiresAt: attempt.leaseExpiresAt as Date,
    siteHost: new URL(intent.canonicalOrigin).hostname.toLowerCase(), credentialRef, emailAccountId: mailbox.id,
    recipient: mailbox.email.trim().toLowerCase(), since: new Date(Math.floor(login.createdAt.getTime() / 1_000) * 1_000), loginMutationIntentRef: login.id,
    capabilityExpiresAtMs: Date.parse(capability.expiresAt),
  });
}

export type LoginEmailConfirmationBindInput = Readonly<{
  runId: string; workRef: string; fulfillmentRef: string; siteId: string; conveyorAttemptId: string; mutationIntentRef: string;
  verificationArtifactRef: string; verificationValue: string; now: Date;
}>;

/**
 * Root2692: admission's binding of a LOGIN_EMAIL_CONFIRMATION_SUBMIT to the exact artifact the wait issued for this
 * run, work, fulfillment, site and credential with purpose LOGIN_EMAIL_CONFIRMATION, and its single-use claim. It runs
 * inside the admission transaction after the PREPARED intent row exists; every refusal is a fixed ConflictException
 * code that echoes no input and rolls the intent back. The code is compared by re-deriving the artifact id and dropped.
 */
export async function bindLoginEmailConfirmationArtifactTx(tx: Prisma.TransactionClient, input: LoginEmailConfirmationBindInput) {
  const artifactId = input.verificationArtifactRef;
  if (!/^[a-f0-9]{24}$/u.test(artifactId)) throw new ConflictException("LOGIN_EMAIL_CONFIRMATION_ARTIFACT_REF_REQUIRED");
  await tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${`login-email-confirmation-artifact:${artifactId}`}))`);
  const run = await tx.platformRun.findUnique({ where: { id: input.runId } });
  if (!run || run.siteId !== input.siteId) throw new ConflictException("LOGIN_EMAIL_CONFIRMATION_OWNERSHIP_INVALID");
  if (await tx.platformRunEvent.findUnique({ where: { id: settledEventId(input.workRef) }, select: { id: true } })) throw new ConflictException("LOGIN_EMAIL_CONFIRMATION_WORK_ALREADY_SETTLED");
  const issued = await tx.platformRunEvent.findUnique({ where: { id: loginEmailConfirmationArtifactEventId(input.workRef, artifactId) } });
  const payload = asOptionalRecord(issued?.payload);
  if (!issued || issued.eventType !== LOGIN_EMAIL_CONFIRMATION_ARTIFACT_ISSUED || issued.runId !== input.runId
    || payload.schemaVersion !== "fulfillment-login-email-confirmation-artifact/v1" || payload.purpose !== LOGIN_EMAIL_CONFIRMATION_PURPOSE
    || payload.workRef !== input.workRef || payload.fulfillmentRef !== input.fulfillmentRef || payload.artifactId !== artifactId
    || payload.siteId !== input.siteId || typeof payload.credentialRef !== "string" || typeof payload.emailAccountId !== "string"
    || typeof payload.loginMutationIntentRef !== "string") {
    throw new ConflictException("LOGIN_EMAIL_CONFIRMATION_ARTIFACT_NOT_ISSUED");
  }
  const attempt = await tx.placementConveyorAttempt.findUnique({ where: { platformRunId: input.runId }, include: { conveyor: { select: { policy: true } } } });
  const accepted = await tx.platformRunEvent.findUnique({ where: { id: acceptedEventId(input.fulfillmentRef as FulfillmentRef) } });
  if (!attempt || attempt.id !== input.conveyorAttemptId || !accepted) throw new ConflictException("LOGIN_EMAIL_CONFIRMATION_OWNERSHIP_INVALID");
  const intent = parseAccepted(accepted.payload).intent;
  const policy = record(attempt.conveyor.policy);
  const credentialRef = existingCredentialOfPolicy(policy, intent.domain);
  if (credentialRef !== payload.credentialRef || !applicableLoginEmailConfirmationCapability(policy, credentialRef, intent.canonicalOrigin, input.now)) {
    throw new ConflictException("LOGIN_EMAIL_CONFIRMATION_CAPABILITY_INVALID");
  }
  const credential = await tx.siteAccountCredential.findUnique({ where: { id: credentialRef }, select: { id: true, siteId: true, emailAccountId: true } });
  if (!credential || credential.id !== credentialRef || credential.siteId !== input.siteId || !credential.emailAccountId || credential.emailAccountId !== payload.emailAccountId) {
    throw new ConflictException("LOGIN_EMAIL_CONFIRMATION_OWNERSHIP_INVALID");
  }
  const login = await tx.placementMutationIntent.findUnique({ where: { id: payload.loginMutationIntentRef } });
  if (!login || login.runId !== input.runId || login.fulfillmentRef !== input.fulfillmentRef || login.siteId !== input.siteId
    || login.conveyorAttemptId !== input.conveyorAttemptId || login.operation !== "LOGIN_SUBMIT" || login.sourceLane !== "VNEXT"
    || !["PREPARED", "DISPATCHED"].includes(login.status)) {
    throw new ConflictException("LOGIN_EMAIL_CONFIRMATION_LOGIN_INTENT_UNBOUND");
  }
  const confirmations = await tx.placementMutationIntent.findMany({ where: { fulfillmentRef: input.fulfillmentRef, operation: LOGIN_EMAIL_CONFIRMATION_SUBMIT }, select: { id: true } });
  if (confirmations.some((row: { id: string }) => row.id !== input.mutationIntentRef)) throw new ConflictException("LOGIN_EMAIL_CONFIRMATION_ALREADY_ADMITTED");
  // Root2722: the exact value is bound server-side in this process only (the reference is random, never derived from
  // the code). A missing binding (restart, another instance) or an expired one fails closed; every bound field must be
  // the durable ISSUED record's and this admission's; the value is compared in constant time and dropped.
  const binding = loginEmailConfirmationBinding(artifactId, input.now.getTime());
  if (!binding) throw new ConflictException("LOGIN_EMAIL_CONFIRMATION_ARTIFACT_BINDING_MISSING");
  if (binding.runId !== input.runId || binding.workRef !== input.workRef || binding.fulfillmentRef !== input.fulfillmentRef || binding.siteId !== input.siteId
    || binding.credentialRef !== payload.credentialRef || binding.emailAccountId !== payload.emailAccountId || binding.loginMutationIntentRef !== payload.loginMutationIntentRef
    || binding.loginMutationIntentRef !== login.id) {
    throw new ConflictException("LOGIN_EMAIL_CONFIRMATION_ARTIFACT_BINDING_MISMATCH");
  }
  if (!LOGIN_EMAIL_CONFIRMATION_CODE.test(input.verificationValue) || !loginEmailConfirmationValueMatches(binding, input.verificationValue)) {
    throw new ConflictException("LOGIN_EMAIL_CONFIRMATION_ARTIFACT_VALUE_MISMATCH");
  }
  const claimId = loginEmailConfirmationClaimEventId(artifactId);
  if (await tx.platformRunEvent.findUnique({ where: { id: claimId }, select: { id: true } })) throw new ConflictException("LOGIN_EMAIL_CONFIRMATION_ARTIFACT_REUSED");
  try {
    await appendEvent(tx, run, claimId, LOGIN_EMAIL_CONFIRMATION_ARTIFACT_CLAIMED, {
      schemaVersion: "fulfillment-login-email-confirmation-claim/v1", purpose: LOGIN_EMAIL_CONFIRMATION_PURPOSE,
      artifactId, runId: input.runId, fulfillmentRef: input.fulfillmentRef, workRef: input.workRef, siteId: input.siteId,
      mutationIntentRef: input.mutationIntentRef, loginMutationIntentRef: login.id, credentialRef, emailAccountId: payload.emailAccountId,
    });
  } catch (error) {
    if (error && typeof error === "object" && (error as { code?: unknown }).code === "P2002") throw new ConflictException("LOGIN_EMAIL_CONFIRMATION_ARTIFACT_CLAIM_CONFLICT");
    throw error;
  }
}

/** Root2692: the stop of a CLEAN_LOGIN work whose login e-mail confirmation cannot be bound to its report. Nothing is
 * settled: the LOGIN_SUBMIT and the confirmation intent stay unresolved and hold for an operator. */
const LOGIN_EMAIL_CONFIRMATION_UNBOUND: FulfillmentWorkFact = Object.freeze({ kind: "WORK_STOPPED", disposition: "INDETERMINATE", next: "OPERATOR", diagnosticRef: "login-email-confirmation-unbound" });

type LoginEmailConfirmationDispatchSettlement = Readonly<{ mutationIntentRef: string; factKind: string; dispatchOutcome: "CONFIRMED" | "UNCERTAIN" | "NOT_DISPATCHED" }>;

/**
 * Root2722 lifecycle rule for an admitted LOGIN_EMAIL_CONFIRMATION_SUBMIT whose work ends without a matching SUBMITTED
 * or NOT_DISPATCHED report. The worker clicks only after a successful consume, so the durable CONSUMED marker decides:
 * no marker -> CANCELLED (never clicked); a marker -> RECONCILIATION_REQUIRED (an indeterminate external effect, never
 * resubmitted). An intent already marked dispatched, or one the worker itself reported SUBMITTED, is never CANCELLED.
 * Deterministic and idempotent: it reads only durable rows, and an intent it already settled is no longer active.
 */
async function lifecycleLoginEmailConfirmationSettlementTx(tx: Prisma.TransactionClient, runId: string,
  intent: Readonly<{ id: string; status: string; dispatchedAt?: Date | null; dispatchReceiptRef?: string | null }>, reportedSubmitted = false): Promise<LoginEmailConfirmationDispatchSettlement> {
  const clicked = reportedSubmitted || intent.status === "DISPATCHED" || Boolean(intent.dispatchedAt) || Boolean(intent.dispatchReceiptRef)
    || await loginEmailConfirmationConsumedTx(tx, runId, intent.id, null);
  return Object.freeze(clicked
    ? { mutationIntentRef: intent.id, factKind: "MUTATION_DISPATCH_UNCERTAIN", dispatchOutcome: "UNCERTAIN" as const }
    : { mutationIntentRef: intent.id, factKind: "MUTATION_DISPATCH_NOT_STARTED", dispatchOutcome: "NOT_DISPATCHED" as const });
}

/** Whether the CLAIMED artifact of this confirmation intent carries its CONSUMED marker (optionally: for this work). */
async function loginEmailConfirmationConsumedTx(tx: Prisma.TransactionClient, runId: string, mutationIntentRef: string, workRef: string | null) {
  const claim = await tx.platformRunEvent.findFirst({ where: { runId, eventType: LOGIN_EMAIL_CONFIRMATION_ARTIFACT_CLAIMED, payload: { path: ["mutationIntentRef"], equals: mutationIntentRef } } });
  const claimed = asOptionalRecord(claim?.payload);
  if (!claim || claimed.mutationIntentRef !== mutationIntentRef || typeof claimed.workRef !== "string" || typeof claimed.artifactId !== "string" || workRef !== null && claimed.workRef !== workRef) return false;
  const consumed = await tx.platformRunEvent.findUnique({ where: { id: loginEmailConfirmationConsumedEventId(claimed.workRef, claimed.artifactId) } });
  return Boolean(consumed && consumed.eventType === LOGIN_EMAIL_CONFIRMATION_ARTIFACT_CONSUMED && consumed.runId === runId);
}

async function activeLoginEmailConfirmationTx(tx: Prisma.TransactionClient, runId: string, fulfillmentRef: string) {
  return tx.placementMutationIntent.findFirst({ where: { runId, fulfillmentRef, operation: LOGIN_EMAIL_CONFIRMATION_SUBMIT, sourceLane: "VNEXT", status: { in: ["PREPARED", "DISPATCHED"] } } });
}

/**
 * Root2722: applies the lifecycle rule to the fulfillment's active confirmation, if any (receipt-less terminalization,
 * claim expiry, recovery exhaustion, crash recovery). Returns what it settled, or null when nothing was active.
 */
export async function closeUnreportedLoginEmailConfirmationTx(tx: Prisma.TransactionClient, input: Readonly<{ runId: string; fulfillmentRef: string; now: Date }>) {
  const active = await activeLoginEmailConfirmationTx(tx, input.runId, input.fulfillmentRef);
  if (!active) return null;
  const settlement = await lifecycleLoginEmailConfirmationSettlementTx(tx, input.runId, active);
  await settleMutationDispatchTx(tx, { ...settlement, runId: input.runId, now: input.now });
  return Object.freeze({ mutationIntentRef: active.id, status: settlement.dispatchOutcome === "UNCERTAIN" ? "RECONCILIATION_REQUIRED" as const : "CANCELLED" as const });
}

/**
 * Root2692 settlement rule, after the proof and discovery rules decided the fact:
 * - a report naming an intent must name this work's LOGIN_EMAIL_CONFIRMATION_SUBMIT (run, fulfillment, site, attempt),
 *   still PREPARED or DISPATCHED; SUBMITTED also needs that intent's claimed artifact consumed by this work;
 *   NOT_DISPATCHED needs an intent never marked dispatched. Otherwise the work stops unbound.
 * - an admitted (active) confirmation without a matching report stops the work the same way, unless the fact already is
 *   an INDETERMINATE operator stop (which keeps its own diagnostic).
 * - SUBMITTED+CONFIRMED on IDENTITY_DISCOVERY_OBSERVED or CLEAN_LOGIN_COMPLETED settles SETTLED with that fact (dispatch
 *   known, never proof); SUBMITTED+UNCERTAIN, or any SUBMITTED on MUTATION_DISPATCH_UNCERTAIN, settles
 *   RECONCILIATION_REQUIRED and is never resubmitted (one per fulfillment ever); NOT_DISPATCHED settles CANCELLED.
 * Root2722: whenever the work stops unbound (or keeps an existing operator stop) while a confirmation is active, that
 * confirmation is also settled by the lifecycle rule (CONSUMED marker -> RECONCILIATION_REQUIRED, none -> CANCELLED);
 * the stop and every other reference (the LOGIN_SUBMIT stays unresolved) are unchanged.
 * `crashRecovery`: the receipt is a crash-recovery reconciliation; the active confirmation is settled by the rule.
 */
export async function loginEmailConfirmationSettlementTx(tx: Prisma.TransactionClient, input: Readonly<{
  run: Readonly<{ id: string; siteId: string | null }>; work: OrdinaryWork; attemptId: string; fact: FulfillmentWorkFact; crashRecovery?: boolean;
}>): Promise<Readonly<{ fact: FulfillmentWorkFact; settlement: LoginEmailConfirmationDispatchSettlement | null }>> {
  const { run, work, fact } = input;
  const active = await activeLoginEmailConfirmationTx(tx, run.id, work.fulfillmentRef);
  const stop = async (stopFact: FulfillmentWorkFact, reportedSubmitted = false) => Object.freeze({
    fact: stopFact, settlement: active ? await lifecycleLoginEmailConfirmationSettlementTx(tx, run.id, active, reportedSubmitted) : null });
  if (input.crashRecovery) return stop(fact);
  const unbound = (reportedSubmitted = false) => stop(LOGIN_EMAIL_CONFIRMATION_UNBOUND, reportedSubmitted);
  const carrier = fact.kind === "IDENTITY_DISCOVERY_OBSERVED" || fact.kind === "CLEAN_LOGIN_COMPLETED" || fact.kind === "MUTATION_DISPATCH_UNCERTAIN" && fact.operation === "LOGIN_SUBMIT";
  const report = carrier ? (fact as { loginEmailConfirmation?: LoginEmailConfirmationReportShape }).loginEmailConfirmation : undefined;
  if (!report || report.state === "REQUIRED_NO_CAPABILITY" || report.state === "UNAVAILABLE") {
    if (!active) return Object.freeze({ fact, settlement: null });
    if (fact.kind === "WORK_STOPPED" && fact.disposition === "INDETERMINATE" && fact.next === "OPERATOR") return stop(fact);
    return unbound();
  }
  const intent = await tx.placementMutationIntent.findUnique({ where: { id: report.mutationIntentRef } });
  if (!intent || intent.id !== report.mutationIntentRef || intent.runId !== run.id || intent.fulfillmentRef !== work.fulfillmentRef || intent.siteId !== run.siteId
    || intent.conveyorAttemptId !== input.attemptId || intent.operation !== LOGIN_EMAIL_CONFIRMATION_SUBMIT || intent.sourceLane !== "VNEXT"
    || !["PREPARED", "DISPATCHED"].includes(intent.status) || active && active.id !== intent.id) return unbound();
  if (report.state === "NOT_DISPATCHED") {
    if (intent.status === "DISPATCHED" || intent.dispatchedAt || intent.dispatchReceiptRef) return unbound();
    return Object.freeze({ fact, settlement: Object.freeze({ mutationIntentRef: intent.id, factKind: "MUTATION_DISPATCH_NOT_STARTED", dispatchOutcome: "NOT_DISPATCHED" as const }) });
  }
  // The worker says it clicked: without this work's CONSUMED marker the report is unbound, and the intent is never
  // CANCELLED (the lifecycle rule keeps a reported click RECONCILIATION_REQUIRED).
  if (!await loginEmailConfirmationConsumedTx(tx, run.id, intent.id, work.ref)) return unbound(true);
  const uncertain = fact.kind === "MUTATION_DISPATCH_UNCERTAIN" || report.dispatch === "UNCERTAIN";
  return Object.freeze({ fact, settlement: Object.freeze(uncertain
    ? { mutationIntentRef: intent.id, factKind: "MUTATION_DISPATCH_UNCERTAIN", dispatchOutcome: "UNCERTAIN" as const }
    : { mutationIntentRef: intent.id, factKind: fact.kind, dispatchOutcome: "CONFIRMED" as const }) });
}

type LoginEmailConfirmationReportShape = import("@veriflow/shared").LoginEmailConfirmationReport;

/**
 * Admission's binding of an EMAIL_VERIFICATION_SUBMIT to the exact artifact the server issued for this work,
 * reservation, site and account, and its single-use claim (design section 4.2, binder steps 1-10). It runs inside
 * the admission transaction after the PREPARED intent row exists; every refusal is a fixed ConflictException code
 * that echoes no input and rolls the intent back with it. The transient value is compared and dropped.
 */
export async function bindEmailVerificationArtifactTx(tx: Prisma.TransactionClient, rawInput: EmailVerificationBindInput | LegacyEmailVerificationBindInput) {
  const input = normalizedEmailVerificationBindInput(rawInput);
  const artifactId = input.verificationArtifactRef;
  if (!/^[a-f0-9]{24}$/u.test(artifactId)) throw new ConflictException("EMAIL_VERIFICATION_ARTIFACT_REF_REQUIRED");
  // 1. Keyed on the artifact alone, so every competing admission of it serialises, whatever work, fulfillment or run.
  await tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${`email-verification-artifact:${artifactId}`}))`);
  // Read after the lock: the version-fenced append below then covers every absence checked in between.
  const run = await tx.platformRun.findUnique({ where: { id: input.runId } });
  if (!run || run.siteId !== input.siteId) throw new ConflictException("EMAIL_VERIFICATION_OWNERSHIP_INVALID");
  // PG-W5-R0-01: the work's fact is not settled yet. Read after the run: a settlement that commits after this read
  // moves the run's version, so the version-fenced claim append below fails and the admission rolls back.
  await assertEmailVerificationWorkUnsettledTx(tx, input.workRef);
  // PG-W5-R0-02: the route admission decided from the attempt is the run's lineage.
  if (input.route !== emailVerificationLineageRoute(run)) throw new ConflictException("EMAIL_VERIFICATION_RESERVATION_INVALID");
  // 2. Issued, as v2, for exactly this run, work, fulfillment, site and kind.
  const issued = await tx.platformRunEvent.findUnique({ where: { id: verificationArtifactEventId(input.workRef, artifactId) } });
  const issuedPayload = asOptionalRecord(issued?.payload);
  if (!issued || issued.eventType !== VERIFICATION_ARTIFACT_ISSUED || issued.runId !== input.runId
    || issuedPayload.schemaVersion !== "fulfillment-verification-artifact/v2" || issuedPayload.workRef !== input.workRef
    || issuedPayload.fulfillmentRef !== input.fulfillmentRef || issuedPayload.artifactId !== artifactId
    || issuedPayload.siteId !== input.siteId || issuedPayload.kind !== (input.shape === "MAGIC_LINK" ? "URL" : "OTP")
    || typeof issuedPayload.reservationLifecycleId !== "string") {
    throw new ConflictException("EMAIL_VERIFICATION_ARTIFACT_NOT_ISSUED");
  }
  // 3. The fulfillment still waits for this verification, on the reservation the artifact was issued through.
  const stateEvent = await tx.platformRunEvent.findFirst({ where: { runId: input.runId, eventType: STATE, payload: { path: ["fulfillmentRef"], equals: input.fulfillmentRef } }, orderBy: { sequence: "desc" } });
  if (!stateEvent) throw new ConflictException("EMAIL_VERIFICATION_OWNERSHIP_INVALID");
  const state = parseStatePayload(stateEvent.payload, input.fulfillmentRef as FulfillmentRef);
  if (state.accountState !== "VERIFICATION_REQUIRED" || !state.credentialRef || !state.mailboxLeaseRef
    || state.mailboxLeaseRef !== issuedPayload.reservationLifecycleId) {
    throw new ConflictException("EMAIL_VERIFICATION_OWNERSHIP_INVALID");
  }
  // Family 11: a login recovery (ACCOUNT_ONLY) never verifies mail; an owner-authorized activation (ACTIVATION_ONLY)
  // binds through its owner record instead of steps 4-8 (its lifecycle may be swept EXPIRED, and its account is an
  // earlier run's registration). An ordinary run (no marker) continues unchanged.
  const ownerAttempt = await tx.placementConveyorAttempt.findUnique({ where: { platformRunId: input.runId }, include: { conveyor: { select: { policy: true } } } });
  const marker = parseAccountRecoveryMarker(record(ownerAttempt?.conveyor.policy).accountRecovery);
  if (marker === "INVALID" || marker?.mode === "ACCOUNT_ONLY") throw new ConflictException("ACCOUNT_RECOVERY_MAIL_VERIFICATION_FORBIDDEN");
  if (marker?.mode === "ACTIVATION_ONLY") {
    return bindActivationArtifactTx(tx, input, { run, issuedKind: issuedPayload.kind, state, marker, attempt: ownerAttempt! });
  }
  // 4. The one reservation rule the resource context also uses (admission keeps the single INVALID refusal).
  const lifecycle = await usableVerificationReservationTx(tx, { runId: input.runId, fulfillmentRef: input.fulfillmentRef, state, now: input.now });
  // 5. The account is the reservation's mailbox on this site.
  const credential = await tx.siteAccountCredential.findUnique({ where: { id: state.credentialRef }, select: { siteId: true, emailAccountId: true, runId: true, mutationIntentId: true } });
  if (!credential || credential.siteId !== input.siteId || !credential.emailAccountId
    || lifecycle.receipt.siteId !== input.siteId || lifecycle.receipt.emailAccountId !== credential.emailAccountId) {
    throw new ConflictException("EMAIL_VERIFICATION_OWNERSHIP_INVALID");
  }
  // 6. The value is the one the broker hashed for this reservation: the exact link or code, compared and dropped.
  if (mailboxVerificationArtifactId(lifecycle.receipt.executionOperationHash, input.verificationValue) !== artifactId
    || input.shape === "OTP" && !/^\d{4,12}$/u.test(input.verificationValue)) {
    throw new ConflictException("EMAIL_VERIFICATION_ARTIFACT_VALUE_MISMATCH");
  }
  // 7. A link stays on the accepted intent's canonical origin and an allowed host. The full value, fragment included,
  // is already bound through the artifact id; the worker compares its navigation without the fragment (D13).
  if (input.shape === "MAGIC_LINK") {
    const allowedHosts = Array.isArray(lifecycle.receipt.allowedHosts) ? lifecycle.receipt.allowedHosts.filter((host): host is string => typeof host === "string").map((host) => host.toLowerCase()) : [];
    let destination: URL | null = null;
    let expectedOrigin = "";
    try { destination = new URL(input.verificationValue); } catch { destination = null; }
    try { expectedOrigin = new URL(input.canonicalOrigin ?? await acceptedCanonicalOriginTx(tx, input.fulfillmentRef)).origin; } catch { expectedOrigin = ""; }
    if (!destination || destination.protocol !== "https:" || destination.username || destination.password
      || !expectedOrigin || destination.origin !== expectedOrigin || !allowedHosts.includes(destination.hostname.toLowerCase())) {
      throw new ConflictException("EMAIL_VERIFICATION_DESTINATION_ORIGIN_UNSUPPORTED");
    }
  }
  // 8. Candidate route: the account is this run's own fresh registration, settled as registered.
  if (input.route === "CANDIDATE") {
    const registration = credential.mutationIntentId ? await tx.placementMutationIntent.findUnique({ where: { id: credential.mutationIntentId } }) : null;
    const completed = Boolean(registration && registration.status === "SETTLED" && (
      registration.settlementReceiptRef === mutationSettlementReceiptRef(registration.id, "REGISTRATION_COMPLETED")
      || registration.settlementReceiptRef === mutationReconciliationReceiptRef(registration.id, "EFFECT_EXISTS")));
    if (state.accountRoute !== "FRESH_REGISTRATION" || credential.runId !== input.runId || !registration || !completed
      || registration.runId !== input.runId || registration.fulfillmentRef !== input.fulfillmentRef || registration.operation !== "REGISTRATION_SUBMIT") {
      throw new ConflictException("EMAIL_VERIFICATION_LINEAGE_INVALID");
    }
  }
  // 9. Consumption recorded before claims existed never becomes fresh authority. The literal event type keeps the
  // partial index (migration 20260923100000) usable on a generic plan; without it this is a sequential scan.
  const legacy = await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`SELECT id FROM "PlatformRunEvent" WHERE "eventType" = 'FULFILLMENT_VERIFICATION_ARTIFACT_CONSUMED' AND payload->>'artifactId' = ${artifactId} LIMIT 1`);
  const claimId = verificationArtifactClaimEventId(artifactId);
  if (legacy.length || await tx.platformRunEvent.findUnique({ where: { id: claimId }, select: { id: true } })) {
    throw new ConflictException("EMAIL_VERIFICATION_ARTIFACT_REUSED");
  }
  // 10. The claim: one per artifact id, i.e. per (reservation, value) (D9).
  try {
    await appendEvent(tx, run, claimId, VERIFICATION_ARTIFACT_CLAIMED, {
      schemaVersion: "fulfillment-verification-artifact-claim/v1",
      artifactId, runId: input.runId, fulfillmentRef: input.fulfillmentRef, workRef: input.workRef,
      mutationIntentRef: input.mutationIntentRef, reservationLifecycleId: lifecycle.id, kind: issuedPayload.kind, shape: input.shape,
    });
  } catch (error) {
    // Under the artifact lock the check above already saw any committed claim, so a key conflict here is not
    // attributable to another intent: say so rather than calling it reuse.
    if (error && typeof error === "object" && (error as { code?: unknown }).code === "P2002") throw new ConflictException("EMAIL_VERIFICATION_ARTIFACT_CLAIM_CONFLICT");
    throw error;
  }
}

/** ESG-10: the served-era binder input the Family 11 PostgreSQL falsifiers still call with (`artifactRef`, `value`,
 * `attemptRoute`; no route or canonical origin). Admission always passes EmailVerificationBindInput. */
export type LegacyEmailVerificationBindInput = Readonly<{
  runId: string;
  workRef: string;
  fulfillmentRef: string;
  siteId: string;
  artifactRef: string;
  value: string;
  mutationIntentRef: string;
  attemptRoute: string;
  shape: EmailVerificationBindInput["shape"];
  now: Date;
}>;
type NormalizedEmailVerificationBindInput = Omit<EmailVerificationBindInput, "canonicalOrigin"> & Readonly<{ canonicalOrigin: string | null }>;

/** One binder input. The legacy shape maps its attempt route as the run lineage does (KNOWN stays KNOWN, every other
 * route is the candidate route), and has its canonical origin read server-side from the accepted intent. Every
 * check after this (PG-W5-R0-02 included) then runs on the normalized input exactly as for admission's own call. */
function normalizedEmailVerificationBindInput(input: EmailVerificationBindInput | LegacyEmailVerificationBindInput): NormalizedEmailVerificationBindInput {
  if ("verificationArtifactRef" in input) return input;
  return Object.freeze({
    runId: input.runId, workRef: input.workRef, fulfillmentRef: input.fulfillmentRef, siteId: input.siteId, mutationIntentRef: input.mutationIntentRef,
    verificationArtifactRef: input.artifactRef, verificationValue: input.value, shape: input.shape,
    route: input.attemptRoute === "KNOWN" ? "KNOWN" as const : "CANDIDATE" as const, canonicalOrigin: null, now: input.now,
  });
}

async function acceptedCanonicalOriginTx(tx: Prisma.TransactionClient, fulfillmentRef: string) {
  const accepted = await tx.platformRunEvent.findUnique({ where: { id: acceptedEventId(fulfillmentRef as FulfillmentRef) } });
  return accepted ? parseAccepted(accepted.payload).intent.canonicalOrigin : "";
}

/** The binder's ACTIVATION_ONLY branch (Family 11, served bindActivationArtifactTx): one MAGIC_LINK, on the owner
 * record's exact reservation, after this work's one mail wait, claimed once on the record and once as an artifact.
 * Everything the ordinary branch proves about the value and its destination holds here too; the record (re-checked in
 * this transaction) replaces the same-run registration and the usable-reservation rule. Steps 1-3 and PG-W5-R0-01/02
 * already ran in the caller. */
async function bindActivationArtifactTx(tx: Prisma.TransactionClient, input: NormalizedEmailVerificationBindInput, context: Readonly<{
  run: NonNullable<Awaited<ReturnType<Prisma.TransactionClient["platformRun"]["findUnique"]>>>;
  issuedKind: unknown;
  state: InternalFulfillment;
  marker: Extract<NonNullable<ReturnType<typeof parseAccountRecoveryMarker>>, { mode: "ACTIVATION_ONLY" }>;
  attempt: Readonly<{ conveyorId: string; siteId: string | null; conveyor: { policy: unknown } }>;
}>) {
  const { state, marker } = context;
  const artifactId = input.verificationArtifactRef;
  if (input.shape !== "MAGIC_LINK" || context.issuedKind !== "URL") throw new ConflictException("EMAIL_VERIFICATION_ACTIVATION_OTP_UNSUPPORTED");
  if (state.accountRecovery?.mode !== "ACTIVATION_ONLY" || state.credentialRef !== marker.credentialId
    || state.mailboxLeaseRef !== marker.reservationLifecycleId || context.attempt.siteId !== input.siteId) {
    throw new ConflictException("EMAIL_VERIFICATION_OWNERSHIP_INVALID");
  }
  const accepted = await tx.platformRunEvent.findUnique({ where: { id: acceptedEventId(input.fulfillmentRef as FulfillmentRef) } });
  const intent = accepted ? parseAccepted(accepted.payload).intent : null;
  if (!intent) throw new ConflictException("EMAIL_VERIFICATION_OWNERSHIP_INVALID");
  const authority = await activationAuthorityTx(tx, {
    conveyorId: context.attempt.conveyorId, policy: context.attempt.conveyor.policy, credentialId: marker.credentialId, siteId: input.siteId,
    domain: intent.domain, reservationLifecycleId: marker.reservationLifecycleId, now: input.now,
  });
  // The artifact must come from this work's one wait.
  if (authority.row.mailWaitWorkRef !== input.workRef) throw new ConflictException("EMAIL_VERIFICATION_ACTIVATION_AUTHORITY_INVALID");
  const lineage = authority.lineage;
  if (mailboxVerificationArtifactId(lineage.receipt.executionOperationHash, input.verificationValue) !== artifactId) {
    throw new ConflictException("EMAIL_VERIFICATION_ARTIFACT_VALUE_MISMATCH");
  }
  const allowedHosts = lineage.receipt.allowedHosts.map((host) => host.toLowerCase());
  let destination: URL | null = null;
  try { destination = new URL(input.verificationValue); } catch { destination = null; }
  let expectedOrigin = "";
  try { expectedOrigin = new URL(intent.canonicalOrigin).origin; } catch { expectedOrigin = ""; }
  // EQUIVALENT_STRICTER_GUARD: when admission names a canonical origin (main's binder input), it must be the accepted
  // intent's own; served read only the accepted intent.
  let namedOrigin = expectedOrigin;
  try { namedOrigin = input.canonicalOrigin === null ? expectedOrigin : new URL(input.canonicalOrigin).origin; } catch { namedOrigin = ""; }
  if (!destination || destination.protocol !== "https:" || destination.username || destination.password
    || !expectedOrigin || namedOrigin !== expectedOrigin || destination.origin !== expectedOrigin || !allowedHosts.includes(destination.hostname.toLowerCase())
    || destination.hostname.toLowerCase() !== lineage.domain) {
    throw new ConflictException("EMAIL_VERIFICATION_DESTINATION_ORIGIN_UNSUPPORTED");
  }
  const legacy = await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`SELECT id FROM "PlatformRunEvent" WHERE "eventType" = 'FULFILLMENT_VERIFICATION_ARTIFACT_CONSUMED' AND payload->>'artifactId' = ${artifactId} LIMIT 1`);
  const claimId = verificationArtifactClaimEventId(artifactId);
  if (legacy.length || await tx.platformRunEvent.findUnique({ where: { id: claimId }, select: { id: true } })) {
    throw new ConflictException("EMAIL_VERIFICATION_ARTIFACT_REUSED");
  }
  // One submit per record, whatever work or run asks: an indeterminate activation is never redispatched.
  await claimActivationSubmitTx(tx, authority.row.id, input.mutationIntentRef, input.now);
  try {
    await appendEvent(tx, context.run, claimId, VERIFICATION_ARTIFACT_CLAIMED, {
      schemaVersion: "fulfillment-verification-artifact-claim/v1",
      artifactId, runId: input.runId, fulfillmentRef: input.fulfillmentRef, workRef: input.workRef,
      mutationIntentRef: input.mutationIntentRef, reservationLifecycleId: lineage.lifecycle.id, kind: "URL", shape: "MAGIC_LINK",
    });
  } catch (error) {
    if (error && typeof error === "object" && (error as { code?: unknown }).code === "P2002") throw new ConflictException("EMAIL_VERIFICATION_ARTIFACT_CLAIM_CONFLICT");
    throw error;
  }
}

/**
 * The settlement proof of an e-mail verification (design 4.6; lane 105bea3 + a4b1aca; LEAD DECISIONS D1). It runs in
 * settle before the projection. EMAIL_VERIFICATION_COMPLETED stands only when every one of these holds:
 * - the CLAIMED event for fact.artifactRef names this run, fulfillment, work and fact.mutationIntentRef;
 * - the dispatch marker (CONSUMED) for this work and artifact exists in this run;
 * - the intent is this run's open (PREPARED or DISPATCHED) e-mail verification intent of this fulfillment;
 * - the page is a new observation of the same site and browser session (context generation and credential path)
 *   as the admitted one, captured after it, recording VERIFIED and EMAIL_VERIFIED;
 * - and the claimed reservation moves ACTIVE -> CONSUMED in this transaction, exactly once:
 *   updateMany WHERE {id, status ACTIVE, consumedAt null, cancelledAt null}. The lifecycle trigger refuses any change to
 *   a terminal row and lets an ACTIVE row become ACTIVE, CONSUMED, CANCELLED or EXPIRED; it is the WHERE filter that
 *   keeps an EXPIRED, CANCELLED or CONSUMED row (or one already marked consumed or cancelled) out of this update.
 * Otherwise the fact becomes MUTATION_DISPATCH_UNCERTAIN email-verification-effect-unproven (never a 500), which
 * reconciles to an INDETERMINATE stop. The server binds the integrity of the chain (claim, intent, work, observation
 * order); the effect itself is the worker's attestation (D17). A reconciliation can never report this operation's
 * effect as existing: EFFECT_EXISTS becomes INDETERMINATE.
 *
 * Readers of the CONSUMED status this introduces (D1): the IMAP backend's newest-ACTIVE lookup, the lazy and swept
 * expiry, the one-live-operation partial unique index and both terminal cleanups select only RESERVING/ACTIVE rows,
 * so a consumed reservation is never polled, expired, counted as live or cancelled over; the resource context, the
 * binder and submitted-login mail recovery refuse it (ENDED/INVALID, recovery requires ACTIVE); the CLEAN_LOGIN claim
 * reads the lifecycle by id for lineage only, regardless of status.
 */
export async function emailVerificationFactWithProofTx(tx: Prisma.TransactionClient, input: Readonly<{
  runId: string;
  workRef: string;
  fulfillmentRef: string;
  fact: FulfillmentWorkFact;
  now: Date;
  /** Family 11 (ESG-09): the fulfillment's own marker, from its persisted state. Only an ACTIVATION_ONLY marker opens
   * the swept-EXPIRED proof below; absent (every ordinary caller), the rule is main's unchanged. */
  accountRecovery?: InternalFulfillment["accountRecovery"];
}>): Promise<FulfillmentWorkFact> {
  const { fact } = input;
  const refusedReconciliation = indeterminateEmailVerificationReconciliation(fact);
  if (refusedReconciliation) return refusedReconciliation;
  if (fact.kind !== "EMAIL_VERIFICATION_COMPLETED") return fact;
  const unproven = (): FulfillmentWorkFact => unprovenEmailVerificationFact(fact);
  const artifactRef = typeof fact.artifactRef === "string" && /^[a-f0-9]{24}$/u.test(fact.artifactRef) ? fact.artifactRef : null;
  if (!artifactRef) return unproven();
  const claim = await tx.platformRunEvent.findUnique({ where: { id: verificationArtifactClaimEventId(artifactRef) } });
  const claimed = asOptionalRecord(claim?.payload);
  // The dispatch marker is written between admission and the navigation or click, for this exact work and artifact.
  // Without it no dispatch was ever declared, so no observation can be its result.
  const dispatched = await tx.platformRunEvent.findUnique({ where: { id: verificationArtifactConsumedEventId(input.workRef, artifactRef) } });
  const intent = await tx.placementMutationIntent.findUnique({ where: { id: fact.mutationIntentRef }, select: { runId: true, fulfillmentRef: true, operation: true, observationId: true, status: true } });
  const admittedEvent = intent?.observationId ? await tx.platformRunEvent.findFirst({ where: { runId: input.runId, eventType: "STRUCTURED_PAGE_STATE", payload: { path: ["observationId"], equals: intent.observationId } }, orderBy: { sequence: "desc" } }) : null;
  let admitted: StructuredPageState | null = null;
  try { admitted = admittedEvent ? parseCanonicalStructuredPageState(admittedEvent.payload) : null; } catch { admitted = null; }
  const page = fact.pageState;
  const proven = Boolean(claim && claim.eventType === VERIFICATION_ARTIFACT_CLAIMED && claim.runId === input.runId
    && claimed.runId === input.runId && claimed.fulfillmentRef === input.fulfillmentRef && claimed.workRef === input.workRef
    && claimed.mutationIntentRef === fact.mutationIntentRef && claimed.artifactId === artifactRef && typeof claimed.reservationLifecycleId === "string"
    && dispatched && dispatched.eventType === VERIFICATION_ARTIFACT_CONSUMED && dispatched.runId === input.runId
    && intent && intent.runId === input.runId && intent.fulfillmentRef === input.fulfillmentRef && intent.operation === "EMAIL_VERIFICATION_SUBMIT"
    && ["PREPARED", "DISPATCHED"].includes(intent.status)
    && admitted && page.observationId !== admitted.observationId
    && page.site.siteId === admitted.site.siteId && page.site.canonicalHost === admitted.site.canonicalHost
    && page.session.contextGeneration === admitted.session.contextGeneration && page.session.credentialPath === admitted.session.credentialPath
    && Date.parse(page.capturedAt) > Date.parse(admitted.capturedAt)
    && page.session.emailVerification === "VERIFIED" && page.progress.businessCheckpoint === "EMAIL_VERIFIED");
  if (!proven) return unproven();
  const consumed = await tx.registrationMailReservationLifecycle.updateMany({
    where: { id: String(claimed.reservationLifecycleId), status: "ACTIVE", consumedAt: null, cancelledAt: null },
    data: { status: "CONSUMED", consumedAt: input.now },
  });
  if (consumed.count === 1) return fact;
  const stateMarker = input.accountRecovery;
  if (stateMarker?.mode !== "ACTIVATION_ONLY" || stateMarker.reservationLifecycleId !== claimed.reservationLifecycleId) return unproven();
  // ESG-09 (Family 11): an owner-authorized activation legally verifies through a lifecycle the sweep already EXPIRED,
  // and the lifecycle trigger forbids any change to that terminal row. Its proof is then the owner record instead:
  // CONSUMED by this run's conveyor, its one submit admitted for exactly this intent, its one wait taken by this work,
  // bound to exactly this (EXPIRED, never consumed or cancelled) lifecycle. The EXPIRED row is left untouched.
  // Every other case keeps main's rule (unproven).
  return await sweptActivationLifecycleProvenTx(tx, { runId: input.runId, workRef: input.workRef, mutationIntentRef: fact.mutationIntentRef,
    reservationLifecycleId: stateMarker.reservationLifecycleId, credentialId: stateMarker.credentialId }) ? fact : unproven();
}

async function sweptActivationLifecycleProvenTx(tx: Prisma.TransactionClient, input: Readonly<{
  runId: string; workRef: string; mutationIntentRef: string; reservationLifecycleId: string; credentialId: string;
}>) {
  const attempt = await tx.placementConveyorAttempt.findUnique({ where: { platformRunId: input.runId }, select: { conveyorId: true, conveyor: { select: { policy: true } } } });
  const marker = parseAccountRecoveryMarker(record(attempt?.conveyor.policy).accountRecovery);
  if (!attempt || !marker || marker === "INVALID" || marker.mode !== "ACTIVATION_ONLY" || marker.reservationLifecycleId !== input.reservationLifecycleId
    || marker.credentialId !== input.credentialId) return false;
  let fenceId: string | null = null;
  try { fenceId = activationFence(attempt.conveyor.policy)?.id ?? null; } catch { fenceId = null; }
  if (!fenceId) return false;
  const lifecycle = await tx.registrationMailReservationLifecycle.findUnique({ where: { id: input.reservationLifecycleId }, select: { status: true, consumedAt: true, cancelledAt: true } });
  if (!lifecycle || lifecycle.status !== "EXPIRED" || lifecycle.consumedAt || lifecycle.cancelledAt) return false;
  const row = await tx.accountActivationAuthorization.findUnique({ where: { id: fenceId }, select: {
    status: true, revokedAt: true, consumedByConveyorId: true, credentialId: true, reservationLifecycleId: true, submitMutationIntentId: true, mailWaitWorkRef: true,
  } });
  return Boolean(row && row.status === ACTIVATION_CONSUMED && !row.revokedAt && row.consumedByConveyorId === attempt.conveyorId && row.credentialId === marker.credentialId
    && row.reservationLifecycleId === input.reservationLifecycleId && row.submitMutationIntentId === input.mutationIntentRef
    && row.mailWaitWorkRef === input.workRef);
}

/** A reconciliation that reports the e-mail verification's effect as existing, restated INDETERMINATE: reconciliation
 * never proves a verification. Null for any other fact. Deterministic, so a settled replay recognises it. */
function indeterminateEmailVerificationReconciliation(fact: FulfillmentWorkFact): FulfillmentWorkFact | null {
  return fact.kind === "RECONCILIATION_COMPLETED" && fact.operation === "EMAIL_VERIFICATION_SUBMIT" && fact.outcome === "EFFECT_EXISTS"
    ? Object.freeze({ ...fact, outcome: "INDETERMINATE" as const, pageState: withoutRefusedVerificationClaim(fact.pageState) })
    : null;
}

/** An e-mail verification completion the settlement could not prove, as the uncertain dispatch it becomes. */
function unprovenEmailVerificationFact(fact: Extract<FulfillmentWorkFact, { kind: "EMAIL_VERIFICATION_COMPLETED" }>): FulfillmentWorkFact {
  return Object.freeze({
    kind: "MUTATION_DISPATCH_UNCERTAIN" as const,
    operation: "EMAIL_VERIFICATION_SUBMIT" as const,
    pageState: withoutRefusedVerificationClaim(fact.pageState),
    mutationIntentRef: fact.mutationIntentRef,
    credentialRef: null,
    mailboxLeaseRef: null,
    publicUrl: null,
    diagnosticRef: "email-verification-effect-unproven",
  });
}

/** A fixed 409: the VERIFY_EMAIL work's fact is already settled, so nothing more may happen on it (PG-W5-R0-01,
 * LEAD DECISIONS 14.4). The recovery the settlement requested is a new work with its own claim. */
export const EMAIL_VERIFICATION_WORK_ALREADY_SETTLED = "EMAIL_VERIFICATION_WORK_ALREADY_SETTLED" as const;

/** Refuses an e-mail verification step on a work whose settlement event exists. */
async function assertEmailVerificationWorkUnsettledTx(tx: Prisma.TransactionClient, workRef: string) {
  if (await tx.platformRunEvent.findUnique({ where: { id: settledEventId(workRef) }, select: { id: true } })) throw new ConflictException(EMAIL_VERIFICATION_WORK_ALREADY_SETTLED);
}

/** Whether a receipt for an already settled VERIFY_EMAIL work carries another fact than the settled one. The settled
 * fact is what settle stored after its own processing, so the receipt's fact is compared in each form that processing
 * gives it deterministically: as parsed (or the fixed rejection it became), and as the proof's downgrade (an unproven
 * completion, or a reconciliation restated INDETERMINATE). Another work kind is never "different": it keeps answering
 * its earlier settlement. */
async function settledEmailVerificationReceiptDiffers(
  tx: Prisma.TransactionClient,
  workRef: string,
  settled: unknown,
  receipt: FulfillmentWorkerReceipt,
  deterministicRejection: "fulfillment-receipt-secret-detected" | null,
) {
  const request = await tx.platformRunEvent.findUnique({ where: { id: workRef } });
  if (!request || request.eventType !== WORK_REQUESTED) return false;
  let work: OrdinaryWork;
  try { work = parseWork(request.payload); } catch { return false; }
  if (work.kind !== "VERIFY_EMAIL") return false;
  const storedHash = asOptionalRecord(settled).outputHash;
  const parsed: FulfillmentWorkFact[] = [];
  if (deterministicRejection) parsed.push(rejectedReceiptFact(deterministicRejection));
  else {
    for (const kind of ["VERIFY_EMAIL", "RECONCILE"] as const) {
      try { parsed.push(canonicalFact(receipt.fact, kind)); } catch { parsed.push(rejectedReceiptFact("fulfillment-receipt-contract-invalid")); }
    }
  }
  const forms = parsed.flatMap((fact) => [fact, indeterminateEmailVerificationReconciliation(fact), fact.kind === "EMAIL_VERIFICATION_COMPLETED" ? unprovenEmailVerificationFact(fact) : null]);
  return !forms.some((fact) => fact && contentHash(fact) === storedHash);
}

/** PG-W5-R0-02 (LEAD DECISIONS 14.4): the e-mail verification route from the run's immutable lineage. The conveyor
 * creates the run with an adapter version only on the KNOWN route (platform-conveyor.service.ts processNext ->
 * PlatformRunService.createConveyorRun), and nothing rewrites it while the run is live (bindGeneratedAdapterProjection
 * writes it only after VERIFIED_PUBLIC). attempt.route is not lineage: recordRoute rewrites it on every conveyor
 * re-claim, before the route fence ends a mismatching attempt. */
export function emailVerificationLineageRoute(run: Readonly<{ adapterVersionId?: string | null }>): EmailVerificationRoute {
  return typeof run.adapterVersionId === "string" && run.adapterVersionId.length > 0 ? "KNOWN" : "CANDIDATE";
}

/** The run's lineage route, when the attempt's recorded route agrees with it (KNOWN exactly when the run has its
 * adapter version); a disagreement is a binding failure, EMAIL_VERIFICATION_RESERVATION_INVALID. An adapter-version
 * change within the KNOWN route is not a disagreement (the KNOWN rules do not depend on which approved version). */
function emailVerificationRouteOfRun(run: Readonly<{ adapterVersionId?: string | null }>, attempt: Readonly<{ route: string }>): EmailVerificationRoute {
  const route = emailVerificationLineageRoute(run);
  if ((attempt.route === "KNOWN") !== (route === "KNOWN")) throw new ConflictException("EMAIL_VERIFICATION_RESERVATION_INVALID");
  return route;
}

/** A page whose verification success the server refused (an unproven completion, or a reconciliation claiming the
 * effect), restated as still pending verification: session PENDING, checkpoint EMAIL_VERIFICATION_REQUIRED, hashes
 * renewed for the new content, everything else as observed. It becomes the fulfillment's latest page, so no stored page
 * claims a success the server did not accept (SEC-R0-05). A page that claims no such success is kept as it is. */
function withoutRefusedVerificationClaim(page: StructuredPageState): StructuredPageState {
  if (page.session.emailVerification !== "VERIFIED" && page.progress.businessCheckpoint !== "EMAIL_VERIFIED") return page;
  const { hashes, ...observed } = page;
  const body: Omit<StructuredPageState, "hashes"> = {
    ...observed,
    session: { ...observed.session, emailVerification: "PENDING" },
    progress: { ...observed.progress, businessCheckpoint: "EMAIL_VERIFICATION_REQUIRED" },
  };
  return Object.freeze({ ...body, hashes: computeStructuredPageStateHashes(body, hashes.familyFingerprint) });
}

/** The shortest mail wait the production IMAP backend accepts (production-imap-activation-backend.ts poll). Inside
 * its reservation's last minimum wait nothing can be polled any more, so a mail wait calls it ENDED. */
const EMAIL_VERIFICATION_MIN_WAIT_MS = 5_000;

/**
 * The one rule for whether a fulfillment's mailbox reservation can carry an e-mail verification. The mail wait's
 * resource context, the admission binder and consume all go through it, so they cannot drift.
 *
 * Usable: the state's lifecycle is ACTIVE, not consumed or cancelled, and either unexpired or inside the bounded
 * submitted-login recovery window (its own authorization expiry); `usableUntil` is that end. Bound: the lifecycle has
 * its receipt, a broker reservation and an execution hash, and the receipt names the page's site and the fulfillment
 * intent's own domain.
 *
 * With distinguishEnded (a mail wait, and the issue/consume calls built on it), a bound lifecycle that is not usable,
 * or has less than the minimum wait left, is EMAIL_VERIFICATION_RESERVATION_ENDED: nothing can arrive through it any
 * more, so the run stops on the same attempt instead of retrying into it. A RESERVING lifecycle never started, so it
 * is not ENDED. Everything else, and every refusal without distinguishEnded (admission), is
 * EMAIL_VERIFICATION_RESERVATION_INVALID.
 */
export async function usableVerificationReservationTx(tx: Prisma.TransactionClient, input: Readonly<{
  runId: string;
  fulfillmentRef: string;
  state: Pick<InternalFulfillment, "mailboxLeaseRef" | "credentialRef" | "latestPageState" | "accountRecovery">;
  now: Date;
  distinguishEnded?: boolean;
}>) {
  const { state, now } = input;
  const lifecycle = state.mailboxLeaseRef ? await tx.registrationMailReservationLifecycle.findUnique({ where: { id: state.mailboxLeaseRef }, include: { receipt: true } }) : null;
  const accepted = lifecycle?.receipt ? await tx.platformRunEvent.findUnique({ where: { id: acceptedEventId(input.fulfillmentRef as FulfillmentRef) } }) : null;
  const intentDomain = accepted ? asOptionalRecord(asOptionalRecord(accepted.payload).intent).domain : null;
  const recoveryEvent = lifecycle?.receipt && state.credentialRef
    ? await tx.platformRunEvent.findUnique({ where: { id: submittedLoginMailRecoveryEventId(state.credentialRef, lifecycle.id) } })
    : null;
  const currentReservation = lifecycle?.status === "ACTIVE" && lifecycle.expiresAt > now;
  // Defence in depth: an account recovery never reads mail, and if it ever
  // reached here it would get no post-expiry authorization window.
  const boundedRecovery = Boolean(!state.accountRecovery && lifecycle?.status === "ACTIVE" && lifecycle.expiresAt <= now && state.credentialRef && submittedLoginMailRecoveryAuthorizationValid(recoveryEvent, {
    runId: input.runId,
    fulfillmentRef: input.fulfillmentRef,
    credentialRef: state.credentialRef,
    reservationLifecycleId: lifecycle.id,
  }, now));
  const recoveryUntil = boundedRecovery ? Date.parse(String(asOptionalRecord(recoveryEvent?.payload).authorizationExpiresAt ?? "")) : Number.NaN;
  const usableUntil = currentReservation ? lifecycle!.expiresAt : boundedRecovery && Number.isFinite(recoveryUntil) ? new Date(recoveryUntil) : null;
  const usable = Boolean(usableUntil && !lifecycle?.consumedAt && !lifecycle?.cancelledAt);
  const bound = Boolean(lifecycle?.receipt && lifecycle.brokerReservationId && lifecycle.receipt.executionOperationHash
    && state.latestPageState && lifecycle.receipt.siteId === state.latestPageState.site.siteId
    && typeof intentDomain === "string" && lifecycle.receipt.domain === intentDomain);
  if (input.distinguishEnded && bound && lifecycle!.status !== "RESERVING"
    && (!usable || usableUntil!.getTime() - now.getTime() < EMAIL_VERIFICATION_MIN_WAIT_MS)) {
    throw new ConflictException("EMAIL_VERIFICATION_RESERVATION_ENDED");
  }
  if (!bound || !usable) throw new ConflictException("EMAIL_VERIFICATION_RESERVATION_INVALID");
  return Object.assign(lifecycle as NonNullable<typeof lifecycle> & { receipt: NonNullable<NonNullable<typeof lifecycle>["receipt"]>; brokerReservationId: string }, { usableUntil: usableUntil! });
}

export function submittedLoginMailRecoveryAuthorizationValid(event: unknown, input: Readonly<{
  runId: string;
  fulfillmentRef: string;
  credentialRef: string;
  reservationLifecycleId: string;
}>, now: Date) {
  if (!event || typeof event !== "object" || Array.isArray(event)) return false;
  const row = event as Record<string, any>;
  if (row.id !== submittedLoginMailRecoveryEventId(input.credentialRef, input.reservationLifecycleId)
    || row.runId !== input.runId || row.eventType !== SUBMITTED_LOGIN_MAIL_RECOVERY
    || row.writerId !== WRITER_ID || row.sourceLane !== "VNEXT") return false;
  if (!row.payload || typeof row.payload !== "object" || Array.isArray(row.payload)) return false;
  const payload = row.payload as Record<string, unknown>;
  const authorizedAt = typeof payload.authorizedAt === "string" ? Date.parse(payload.authorizedAt) : Number.NaN;
  const authorizationExpiresAt = typeof payload.authorizationExpiresAt === "string" ? Date.parse(payload.authorizationExpiresAt) : Number.NaN;
  return payload.schemaVersion === "fulfillment-submitted-login-mail-recovery/v1"
    && payload.fulfillmentRef === input.fulfillmentRef
    && payload.credentialRef === input.credentialRef
    && payload.reservationLifecycleId === input.reservationLifecycleId
    && Number.isFinite(authorizedAt) && Number.isFinite(authorizationExpiresAt)
    && authorizationExpiresAt - authorizedAt === SUBMITTED_LOGIN_MAIL_RECOVERY_TTL_MS
    && authorizedAt <= now.getTime() + 5_000
    && authorizationExpiresAt > now.getTime();
}
const EMPTY_ACKNOWLEDGED_REGISTRATION_PREDECESSORS: ReadonlySet<string> = new Set();

function acknowledgedRegistrationPredecessorSet(rawPolicy: unknown): ReadonlySet<string> {
  const policy = record(rawPolicy);
  const raw = policy.acknowledgedRegistrationPredecessors;
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > 256) return EMPTY_ACKNOWLEDGED_REGISTRATION_PREDECESSORS;
  if (policy.executionScope !== "FULL_FLOW") return EMPTY_ACKNOWLEDGED_REGISTRATION_PREDECESSORS;
  if (policy.allowedEffects !== "LIVE") return EMPTY_ACKNOWLEDGED_REGISTRATION_PREDECESSORS;
  if (policy.maxRegistrationSubmissions !== 1) return EMPTY_ACKNOWLEDGED_REGISTRATION_PREDECESSORS;
  if (policy.accountRecovery !== undefined || Boolean(policy.accountRecoveryRequestKey)) return EMPTY_ACKNOWLEDGED_REGISTRATION_PREDECESSORS;
  if (Boolean(policy.loginEmailConfirmation)) return EMPTY_ACKNOWLEDGED_REGISTRATION_PREDECESSORS;
  if (Object.keys(record(policy.existingAccountsByDomain)).length > 0) return EMPTY_ACKNOWLEDGED_REGISTRATION_PREDECESSORS;
  const routeFence = policy.routeFence && typeof policy.routeFence === "object" && !Array.isArray(policy.routeFence)
    ? policy.routeFence as Record<string, unknown>
    : null;
  const validFreshCanaryFence = routeFence?.requiredRoute === "UNKNOWN"
    || (routeFence?.requiredRoute === "KNOWN"
      && routeFence.requiredReasonCode === "VNEXT_SEMANTIC_ADAPTER_READY"
      && routeFence.accountRouteKind === "FRESH_REGISTRATION");
  if (!validFreshCanaryFence) return EMPTY_ACKNOWLEDGED_REGISTRATION_PREDECESSORS;
  const refs: string[] = [];
  for (let index = 0; index < raw.length; index += 1) {
    const entry = raw[index];
    if (
      typeof entry !== "string"
      || !/^account-ref:[a-f0-9]{64}$/u.test(entry)
      || (index > 0 && refs[index - 1]! >= entry)
    ) {
      return EMPTY_ACKNOWLEDGED_REGISTRATION_PREDECESSORS;
    }
    refs.push(entry);
  }
  return new Set(refs);
}

function eventData(run: any, sequence: number, id: string, eventType: string, payload: unknown) { return { id, runId: run.id, sequence, toStatus: run.status, stage: STAGE, eventType, payload: payload as Prisma.InputJsonValue, writerId: WRITER_ID, intentId: run.intentId, cohortId: run.cohortId, policyVersion: run.policyVersion, mutationIntentId: null, sourceLane: "VNEXT" }; }
async function appendEvent(tx: Prisma.TransactionClient, run: any, id: string, eventType: string, payload: unknown) { const updated = await tx.platformRun.updateMany({ where: { id: run.id, version: run.version }, data: { version: { increment: 1 }, writerId: "platform-run-service", sourceLane: "VNEXT" } }); if (!updated.count) throw new ConflictException("FULFILLMENT_EVENT_CONFLICT"); await tx.platformRunEvent.create({ data: eventData(run, run.version + 1, id, eventType, payload) }); }
