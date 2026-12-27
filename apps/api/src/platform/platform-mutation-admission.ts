import { accountProofScope, assertAccountProofSubject } from "./platform-account-proof";
import { boundAccountProofAuthority, identityDiscoveryOperatorBoundTx, isIdentityDiscoveryAuthority } from "./platform-account-proof-authority";
import { assertLoginProofPurpose, isLoginProofRoute, parseVNextLoginProofAdapter } from "./platform-vnext-login-proof-adapter";
import { createHash } from "node:crypto";
import { ConflictException, Inject, Injectable, Optional } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { Prisma } from "@prisma/client";
import { computeStructuredPageStateHashes, loginEmailConfirmationCapabilityApplies, normalizeDomain, parseCanonicalStructuredPageState, parseLoginEmailConfirmationCapability, validateTypedExecutionPlan, type EmailVerificationShape } from "@veriflow/shared";
import { activeSitePermissionWhere, sitePermissionEvidenceFailure, type SitePermissionEvidenceLike } from "../sites/cms-permission-gate";
import { assertLeaseFence, type LeaseFence } from "../common/typed-lease";
import { PrismaService } from "../prisma/prisma.service";
import type { BudgetReservation } from "./platform-budget-ledger";
import { PlatformFlagsService } from "./platform-flags";
import type { StructuredPageState } from "./platform-structured-page-state";
import { PLACEMENT_PROXY_AVAILABILITY_WHERE } from "../common/proxy-pool-eligibility";
import { readAcceptedPlacementCounts } from "../placements/placement-read.service";
import { parseVNextSemanticAdapter, vNextAdapterApprovalState, vNextSemanticActionAuthorityKey } from "./platform-vnext-semantic-adapter";
import { assertKnownReplayCurrentBinding } from "./placement-fulfillment-durable-internal";
import { parseVNextAdapterCandidateDraft } from "./platform-vnext-adapter-candidate-contract";
import { activationFence } from "./account-activation-authorization";
import { parseAccountRecoveryMarker } from "./platform-placement-fulfillment-contract";
import {
  CANDIDATE_ROUTE_ADMITTED_EMAIL_VERIFICATION_SHAPES,
  emailVerificationSubmitShape,
  type BindEmailVerificationTx,
  type EmailVerificationAdmissionContext,
} from "./platform-email-verification-contract";

export const MUTATION_ADMISSION_CLOCK = Symbol("MUTATION_ADMISSION_CLOCK");
/** Root2692: LOGIN_EMAIL_CONFIRMATION_SUBMIT is the one ordinary e-mail-code confirmation a site shows right after the
 * bound credential's own LOGIN_SUBMIT, admitted only under the separately scoped capability (CLEAN_LOGIN work only). */
export type ExecutionOperation = "REGISTRATION_SUBMIT" | "EMAIL_VERIFICATION_SUBMIT" | "LOGIN_SUBMIT" | "LOGIN_EMAIL_CONFIRMATION_SUBMIT" | "PLACEMENT_WRITE";
export const LOGIN_EMAIL_CONFIRMATION_SUBMIT = "LOGIN_EMAIL_CONFIRMATION_SUBMIT" as const;
const PRE_EXECUTION_AUTHORITY_SCOPE_RELEASES = new Set([
  "a0d9a138f075f451c00a29c9ce6d4fd5b12b4aa8",
  "7b04849439b79777e0880de8dd74421f5ceabc07",
  "25971c97f8b9471de1c57a0b130dfc03b291953f",
  "0c10b5422212b9873a4259cba30818cbe71f804b",
  "d3fce7d0d1b989d4a09c7c2b24a7aff4e8f743ee",
  "4acc88f711bb4e1fa5043b28c3e521ae68e0f2bc",
  "27892c00481b944bcb054324b53b815ba883bcd7",
  "80bd7f0fcbfb63c5b3b9456cf51b86bd097e3b39",
  "e88f738c48a59b029f166b846bd9f217d0c59c04",
]);
const MUTATION_COMPLETION_CODE_BY_OPERATION: Readonly<Record<string, string>> = Object.freeze({
  REGISTRATION_SUBMIT: "REGISTRATION_COMPLETED",
  EMAIL_VERIFICATION_SUBMIT: "EMAIL_VERIFICATION_COMPLETED",
  LOGIN_SUBMIT: "CLEAN_LOGIN_COMPLETED",
  // Root2692: a confirmed confirmation dispatch settles with the login it belongs to (dispatch known, never proof).
  LOGIN_EMAIL_CONFIRMATION_SUBMIT: "CLEAN_LOGIN_COMPLETED",
  PLACEMENT_WRITE: "PLACEMENT_COMPLETED",
});
const RECONCILIATION_SETTLED_OUTCOMES = new Set(["EFFECT_EXISTS", "EFFECT_ABSENT"]);
const DIRECT_QUARANTINE_CODES = new Set([
  "MUTATION_CRASH_RECOVERY_TERMINAL_OWNER",
  "MUTATION_RECONCILIATION_RECOVERY_EXHAUSTED",
]);

export type CurrentDispatchEvidence = Readonly<{
  eventId: string;
  runId: string;
  observationId: string;
  executionStateHash: string;
  origin: string;
  contextGeneration: number;
  observedAt: string;
}>;

export type MutationAdmissionInput = Readonly<{
  operation: ExecutionOperation;
  workRef?: string;
  accountRoute?: "ACCOUNTLESS" | "ACCOUNT_REQUIRED";
  runId: string;
  fulfillmentRef: string;
  cohortId: string | null;
  siteId: string;
  targetLinkId: string | null;
  conveyorAttemptId: string;
  logicalMutationOrdinal: number;
  selectedActionId: string;
  /** EMAIL_VERIFICATION_SUBMIT only: the server-issued artifactId (24 lowercase hex) the action is bound to. The
   * transient link or code never enters admission; only the binder option sees it. */
  verificationArtifactRef?: string;
  currentState?: StructuredPageState;
  dispatchEvidence: CurrentDispatchEvidence;
  /** Retained only for source compatibility while autonomous VNext ignores it. */
  permission?: SitePermissionEvidenceLike | null;
  /** Retained only for source compatibility while autonomous VNext ignores it. */
  grant?: {
    id: string; fulfillmentRef: string; runId: string; cohortId: string | null; siteId: string; targetLinkId: string | null; targetRef: string | null;
    operations: readonly [ExecutionOperation]; allowedOrigins: string[]; releaseSha: string; policyVersion: string; maxBudgetUsd: number; maxMutations: 1; expiresAt: string; executionAuthorityRef?: string;
  };
  /** Retained only for source compatibility while autonomous VNext ignores it. */
  budget?: BudgetReservation | null;
  fence: LeaseFence;
  expectedFenceGeneration?: number;
  releaseSha?: string;
  now: string;
  historicalEvidenceRefs?: readonly string[];
}>;

export type MutationAdmissionCode =
  | "ADMITTED"
  | "CURRENT_STRUCTURED_STATE_REQUIRED"
  | "CURRENT_DISPATCH_EVIDENCE_MISMATCH"
  | "CURRENT_DISPATCH_EVIDENCE_STALE"
  | "OPERATION_SURFACE_NOT_READY"
  | "BLOCKING_CHALLENGE"
  | "LEASE_FENCE_MISMATCH";

export type MutationAdmissionDecision = Readonly<
  | {
    allowed: true;
    code: "ADMITTED";
    currentEvidenceHash: string;
    observationId: string;
    contextGeneration: number;
    selectedActionId: string;
    selectedSurfaceId: string | null;
    subjectRef: string;
  }
  | { allowed: false; code: Exclude<MutationAdmissionCode, "ADMITTED"> }
>;

export type MutationIntentRecord = Readonly<{
  id: string;
  idempotencyKey: string;
  runId: string;
  fulfillmentRef: string;
  conveyorAttemptId: string;
  siteId: string;
  targetLinkId: string | null;
  operation: ExecutionOperation;
  logicalMutationOrdinal: number;
  observationId: string;
  currentEvidenceHash: string;
  executionGrantId: null;
  budgetReservationId: null;
  contextGeneration: number;
  subjectRef: string;
  targetRef: string | null;
  leaseGeneration: number;
  leaseOwner: string;
  mutationGeneration: number;
  writerId: "platform-mutation-admission";
  sourceLane: "VNEXT";
  policyVersion: "autonomous-vnext";
  status: "PREPARED" | "DISPATCHED" | "SETTLED" | "CANCELLED" | "RECONCILIATION_REQUIRED";
}>;

export class MutationAdmission {
  static check(input: MutationAdmissionInput): MutationAdmissionDecision {
    const state = input.currentState;
    if (!state || state.schemaVersion !== "structured-page-state/v1") return denied("CURRENT_STRUCTURED_STATE_REQUIRED");
    const now = date(input.now);
    const origin = canonicalOrigin(state.site.location.origin);
    if (state.site.siteId !== input.siteId || input.dispatchEvidence.runId !== input.runId
      || !origin
      || input.dispatchEvidence.observationId !== state.observationId
      || input.dispatchEvidence.executionStateHash !== state.hashes.executionStateHash
      || input.dispatchEvidence.contextGeneration !== state.session.contextGeneration
      || input.dispatchEvidence.observedAt !== state.capturedAt
      || canonicalOrigin(input.dispatchEvidence.origin) !== origin) return denied("CURRENT_DISPATCH_EVIDENCE_MISMATCH");
    const observedAt = date(input.dispatchEvidence.observedAt);
    if (observedAt.getTime() > now.getTime() + 5_000 || now.getTime() - observedAt.getTime() > 60_000) return denied("CURRENT_DISPATCH_EVIDENCE_STALE");
    if (state.blockers.some((blocker) => ["CAPTCHA", "MFA", "PHONE", "PAYMENT", "POLICY", "UNSAFE_HOST"].includes(blocker.code))) return denied("BLOCKING_CHALLENGE");
    const actionBinding = operationActionBinding(input.operation, input.selectedActionId, state, input.accountRoute ?? "ACCOUNT_REQUIRED");
    if (!actionBinding) return denied("OPERATION_SURFACE_NOT_READY");
    try {
      const fence = assertLeaseFence(input.fence);
      if (fence.scope !== "FULFILLMENT" || fence.leaseId !== input.conveyorAttemptId
        || fence.generation !== (input.expectedFenceGeneration ?? fence.generation)) throw new Error("LEASE_FENCE_MISMATCH");
    } catch {
      return denied("LEASE_FENCE_MISMATCH");
    }
    return Object.freeze({
      allowed: true,
      code: "ADMITTED",
      currentEvidenceHash: state.hashes.executionStateHash,
      observationId: state.observationId,
      contextGeneration: state.session.contextGeneration,
      selectedActionId: actionBinding.actionId,
      selectedSurfaceId: actionBinding.surfaceId,
      subjectRef: actionBinding.subjectRef,
    });
  }
}

export class InMemoryMutationAdmission {
  private readonly intents = new Map<string, MutationIntentRecord>();

  async admit(input: MutationAdmissionInput) {
    const decision = MutationAdmission.check(input);
    if (!decision.allowed) throw new Error(decision.code);
    const identity = `${input.fulfillmentRef}:${input.operation}:${input.logicalMutationOrdinal}`;
    const existing = this.intents.get(identity);
    if (existing) {
      if (existing.currentEvidenceHash !== decision.currentEvidenceHash || existing.subjectRef !== decision.subjectRef) {
        throw new Error("MUTATION_INTENT_IDEMPOTENCY_CONFLICT");
      }
      throw new Error("UNRESOLVED_MUTATION_PRESENT");
    }
    const unresolved = [...this.intents.values()].find((intent) => intent.fulfillmentRef === input.fulfillmentRef && intent.operation === input.operation
      && ["PREPARED", "DISPATCHED", "RECONCILIATION_REQUIRED"].includes(intent.status));
    if (unresolved) throw new Error("UNRESOLVED_MUTATION_PRESENT");
    if (!Number.isSafeInteger(input.logicalMutationOrdinal) || input.logicalMutationOrdinal !== 1) throw new Error("OPERATION_MUTATION_LIMIT_EXCEEDED");
    const idempotencyKey = `mutation:${digest(identity)}`;
    const intent = Object.freeze({
      id: `intent:${digest(`${identity}:${decision.currentEvidenceHash}`)}`,
      idempotencyKey,
      runId: input.runId,
      fulfillmentRef: input.fulfillmentRef,
      conveyorAttemptId: input.conveyorAttemptId,
      siteId: input.siteId,
      targetLinkId: input.targetLinkId,
      operation: input.operation,
      logicalMutationOrdinal: input.logicalMutationOrdinal,
      observationId: decision.observationId,
      currentEvidenceHash: decision.currentEvidenceHash,
      executionGrantId: null,
      budgetReservationId: null,
      contextGeneration: decision.contextGeneration,
      subjectRef: decision.subjectRef,
      targetRef: null,
      leaseGeneration: input.fence.generation,
      leaseOwner: input.fence.ownerId,
      mutationGeneration: this.intents.size + 1,
      writerId: "platform-mutation-admission" as const,
      sourceLane: "VNEXT" as const,
      policyVersion: "autonomous-vnext" as const,
      status: "PREPARED" as const,
    });
    this.intents.set(identity, intent);
    return intent;
  }

  async mark(id: string, status: MutationIntentRecord["status"]) {
    const found = [...this.intents.entries()].find(([, intent]) => intent.id === id);
    if (!found) throw new Error("MUTATION_INTENT_NOT_FOUND");
    const [identity, current] = found;
    const updated = Object.freeze({ ...current, status });
    this.intents.set(identity, updated);
    return updated;
  }
}

/** PostgreSQL adapter for the same admission contract. The database transaction
 * re-loads the current route and records the durable mutation intent. */
@Injectable()
export class PrismaMutationAdmission {
  private readonly clock: () => Date;

  constructor(
    private readonly prisma: PrismaService,
    @Optional() _config?: ConfigService,
    @Optional() _flags?: PlatformFlagsService,
    @Optional() @Inject(MUTATION_ADMISSION_CLOCK) clock?: () => Date,
  ) {
    this.clock = clock ?? (() => new Date());
  }

  async admit(input: MutationAdmissionInput, options: MutationAdmissionOptions = {}) {
    const emailVerification = input.operation === "EMAIL_VERIFICATION_SUBMIT";
    // Non-null exactly for EMAIL_VERIFICATION_SUBMIT; refused here when the ref or the binder is missing.
    const bindEmailVerificationTx = emailVerification ? requiredEmailVerificationBinder(input, options) : null;
    // Root2692: non-null exactly for LOGIN_EMAIL_CONFIRMATION_SUBMIT; refused here when the ref or the binder is missing.
    const loginConfirmation = input.operation === LOGIN_EMAIL_CONFIRMATION_SUBMIT;
    const bindLoginEmailConfirmationTx = loginConfirmation ? requiredLoginEmailConfirmationBinder(input, options) : null;
    return this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${`mutation-admission:${input.fulfillmentRef}:${input.operation}`}))`);
      const trustedNow = trustedInstant(this.clock());
      const [event, latestStateEvent, attempt, site, target, existing, unresolved] = await Promise.all([
        tx.platformRunEvent.findFirst({ where: { id: input.dispatchEvidence.eventId, runId: input.runId, eventType: "STRUCTURED_PAGE_STATE" } }),
        tx.platformRunEvent.findFirst({ where: { runId: input.runId, eventType: "STRUCTURED_PAGE_STATE" }, orderBy: { sequence: "desc" }, select: { id: true } }),
        tx.placementConveyorAttempt.findFirst({
          where: {
            id: input.conveyorAttemptId,
            platformRunId: input.runId,
            siteId: input.siteId,
            status: "RUNNING",
            leaseOwner: input.fence.ownerId,
            leaseGeneration: input.fence.generation,
            leaseExpiresAt: { gt: trustedNow },
            conveyor: {
              targetLinkId: input.targetLinkId ?? undefined,
              status: "RUNNING",
              projectRun: {
                executionOwner: "vnext",
                executionAdmittedAt: { not: null },
                status: { in: ["queued", "running"] },
                project: { status: { in: ["queued", "running"] } },
              },
            },
          },
          select: {
            id: true, siteId: true, domain: true, permissionEvidenceId: true, route: true, blockerDetail: true, adapterVersionId: true,
            adapterVersion: { select: {
              id: true, adapterId: true, contract: true,
              adapter: { select: { id: true, type: true, status: true } },
              bindings: { select: { domain: true, adapterId: true, adapterVersionId: true } },
              vnextApproval: true,
            } },
            conveyor: { select: { policy: true, targetLinkId: true, createdByUserId: true, targetLink: { select: { projectId: true } } } },
          },
        }),
        tx.site.findUnique({
          where: { id: input.siteId },
          select: {
            id: true, domain: true, url: true, status: true, automationAllowed: true,
            requiresCaptcha: true, requiresProxy: true, disabledUntil: true, permissionSource: true,
          },
        }),
        input.targetLinkId ? tx.targetLink.findUnique({
          where: { id: input.targetLinkId },
          select: { id: true, url: true, anchor: true, description: true, linkFormat: true },
        }) : Promise.resolve(null),
        tx.placementMutationIntent.findUnique({
          where: { fulfillmentRef_operation_logicalMutationOrdinal: { fulfillmentRef: input.fulfillmentRef, operation: input.operation, logicalMutationOrdinal: input.logicalMutationOrdinal } },
        }),
        tx.placementMutationIntent.findFirst({
          where: { fulfillmentRef: input.fulfillmentRef, operation: input.operation, status: { in: ["PREPARED", "DISPATCHED", "RECONCILIATION_REQUIRED"] } },
          select: { id: true },
        }),
      ]);
      if (!event || latestStateEvent?.id !== event.id) throw new Error("CURRENT_DISPATCH_EVIDENCE_MISMATCH");
      const persistedState = strictPersistedStructuredPageState(event.payload);
      if (site && (!site.automationAllowed || !["candidate", "active"].includes(site.status) || site.disabledUntil && site.disabledUntil > trustedNow)) throw new Error("SITE_MUTATION_POLICY_NOT_ADMITTED");
      if (currentSitePolicyFailure(site, persistedState, trustedNow)) throw new Error("FULFILLMENT_MUTATION_STATE_SCOPE_INVALID");
      const permission = attempt?.permissionEvidenceId
        ? await tx.sitePermissionEvidence.findUnique({ where: { id: attempt.permissionEvidenceId } })
        : await tx.sitePermissionEvidence.findFirst({ where: { siteId: input.siteId, ...activeSitePermissionWhere(trustedNow) }, orderBy: { createdAt: "desc" } });
      if (sitePermissionEvidenceFailure(permission, input.siteId, trustedNow)) throw new Error("PERMISSION_EVIDENCE_REQUIRED");
      const accountRoute = attemptAccountRoute(attempt) ?? input.accountRoute ?? "ACCOUNT_REQUIRED";
      if (input.accountRoute && input.accountRoute !== accountRoute) throw new Error("VNEXT_ACCOUNT_ROUTE_MISMATCH");
      // An accountless route owns no account and no mailbox, so nothing can be verified (such a run never reaches
      // VERIFY_EMAIL; this refuses it before any intent on every route).
      if (emailVerification && accountRoute !== "ACCOUNT_REQUIRED") throw new ConflictException("EMAIL_VERIFICATION_OWNERSHIP_INVALID");
      if (loginConfirmation && accountRoute !== "ACCOUNT_REQUIRED") throw new ConflictException("LOGIN_EMAIL_CONFIRMATION_OWNERSHIP_INVALID");
      const preliminary = MutationAdmission.check({
        ...input,
        accountRoute,
        currentState: persistedState,
        now: trustedNow.toISOString(),
      });
      if (!preliminary.allowed) throw new Error(preliminary.code);
      if (!attempt) throw new Error("LEASE_FENCE_MISMATCH");
      // Claim/planning authority may have changed before this transaction prepares the external mutation.
      assertKnownReplayCurrentBinding(attempt);
      // The proof use-time check and the canonical LOGIN insert share THIS
      // transaction/site lock; a prior loadAuthority transaction is insufficient.
      const proof = accountProofScope((attempt.conveyor?.policy ?? {}) as Record<string, unknown>, site?.domain ?? "");
      // Root1780: a LOGIN_PROOF_ONLY route admits a mutation only inside this proof scope and its consumed approval.
      await assertLoginProofPurpose(tx, { attempt, proof, siteId: input.siteId, runId: input.runId, now: trustedNow });
      if (proof) {
        // Root2692: the proof scope admits LOGIN_SUBMIT, and LOGIN_EMAIL_CONFIRMATION_SUBMIT only when the separately
        // scoped capability applies to exactly the proof's credential, this site and now (discovery and proof alike).
        const confirmationInScope = loginConfirmation && loginEmailConfirmationCapabilityApplies(
          parseLoginEmailConfirmationCapability(jsonRecord(attempt.conveyor?.policy).loginEmailConfirmation),
          { credentialRef: proof.credentialRef, canonicalHost: canonicalSiteHost(site?.domain ?? ""), nowMs: trustedNow.getTime() });
        if (input.operation !== "LOGIN_SUBMIT" && !confirmationInScope || !input.workRef) throw new ConflictException("ACCOUNT_PROOF_WORK_FORBIDDEN");
        const subject = await assertAccountProofSubject(tx, { credentialId: proof.credentialRef, siteId: input.siteId,
          runId: input.runId, attemptId: input.conveyorAttemptId,
          currentWork: { ref: input.workRef, fulfillmentRef: input.fulfillmentRef } });
        const authority = await boundAccountProofAuthority(subject, site!.domain, attempt.adapterVersionId!);
        // Root2374 r2: the discovery operator binding is re-checked HERE, in the canonical LOGIN insert transaction.
        if (isIdentityDiscoveryAuthority(authority) && !await identityDiscoveryOperatorBoundTx(tx, authority, { siteId: input.siteId, runId: input.runId,
          credentialId: subject.id, adapterVersionId: attempt.adapterVersionId!, startedByUserId: attempt.conveyor?.createdByUserId })) {
          throw new ConflictException("ACCOUNT_IDENTITY_DISCOVERY_OPERATOR_INVALID");
        }
      }
      const targetRef = currentTargetRef(input.operation, input.targetLinkId, target);
      const verification = await assertVNextApprovalFence(tx, attempt, site!.domain, {
        releaseSha: "autonomous-vnext",
        now: trustedNow,
        runId: input.runId,
        workRef: input.workRef,
        fulfillmentRef: input.fulfillmentRef,
        state: persistedState,
        operation: input.operation,
        selectedActionId: input.selectedActionId,
        verificationArtifactRef: input.verificationArtifactRef,
        accountRoute,
        targetLinkId: input.targetLinkId,
      });
      if (existing) {
        if (existing.observationId !== preliminary.observationId || existing.currentEvidenceHash !== preliminary.currentEvidenceHash
          || existing.subjectRef !== preliminary.subjectRef || existing.targetRef !== targetRef) {
          throw new Error("MUTATION_INTENT_IDEMPOTENCY_CONFLICT");
        }
        throw new Error("UNRESOLVED_MUTATION_PRESENT");
      }
      if (unresolved) throw new Error("UNRESOLVED_MUTATION_PRESENT");
      // C4 (Root3498): across runs, a second placement write for the same site and the same link while ANOTHER run still
      // holds an unresolved one: the same target row, or another target row with the same URL (a project copies its target
      // server-side, so a fresh project's targetLinkId differs). Reads PlacementMutationIntent through the
      // (siteId, targetLinkId, status) index, bounded by this site's intents; the URL branch joins TargetLink by primary
      // key per candidate row (TargetLink.url has no index and needs none at this size). The URL is the exact stored
      // string, no normalization. Resolved history (SETTLED, CANCELLED) never matches. `target` is the validated target row.
      if (input.operation === "PLACEMENT_WRITE" && target) {
        const unresolvedElsewhere = await tx.placementMutationIntent.findFirst({
          where: { operation: "PLACEMENT_WRITE", siteId: input.siteId, runId: { not: input.runId },
            status: { in: ["PREPARED", "DISPATCHED", "RECONCILIATION_REQUIRED"] },
            OR: [{ targetLinkId: target.id }, { targetLink: { url: target.url } }] },
          select: { id: true },
        });
        if (unresolvedElsewhere) throw new ConflictException("UNRESOLVED_PLACEMENT_WRITE_OTHER_RUN");
      }
      if (input.logicalMutationOrdinal !== 1) throw new Error("OPERATION_MUTATION_LIMIT_EXCEEDED");

      const latest = await tx.placementMutationIntent.findFirst({ where: { runId: input.runId }, orderBy: { mutationGeneration: "desc" }, select: { mutationGeneration: true } });
      const mutationGeneration = (latest?.mutationGeneration ?? 0) + 1;
      const executionKey = `mutation:${digest(`${input.fulfillmentRef}:${input.operation}:${input.logicalMutationOrdinal}`)}`;
      const intent = await tx.placementMutationIntent.create({
        data: {
          idempotencyKey: executionKey,
          runId: input.runId,
          conveyorAttemptId: input.conveyorAttemptId,
          siteId: input.siteId,
          targetLinkId: input.targetLinkId,
          mutationGeneration,
          leaseGeneration: input.fence.generation,
          leaseOwner: input.fence.ownerId,
          mutationClass: input.operation,
          operation: input.operation,
          logicalMutationOrdinal: input.logicalMutationOrdinal,
          fulfillmentRef: input.fulfillmentRef,
          observationId: preliminary.observationId,
          currentEvidenceHash: preliminary.currentEvidenceHash,
          executionGrantId: null,
          budgetReservationId: null,
          contextGeneration: preliminary.contextGeneration,
          subjectRef: preliminary.subjectRef,
          targetRef,
          cohortId: input.cohortId,
          writerId: "platform-mutation-admission",
          sourceLane: "VNEXT",
          policyVersion: "autonomous-vnext",
          status: "PREPARED",
        },
      });
      if (bindEmailVerificationTx) {
        // After the intent row exists, so the claim can name it, and inside this transaction, so any binder refusal
        // rolls the intent back with it: a refused binding never leaves a PREPARED intent behind.
        if (!verification) throw new ConflictException("EMAIL_VERIFICATION_SHAPE_INVALID");
        const context: EmailVerificationAdmissionContext = Object.freeze({ mutationIntentRef: intent.id, shape: verification.shape, route: verification.route });
        await bindEmailVerificationTx(tx, context);
      }
      if (bindLoginEmailConfirmationTx) {
        // Same rule: the binder claims the issued artifact for this intent inside this transaction, or rolls it back.
        await bindLoginEmailConfirmationTx(tx, Object.freeze({ mutationIntentRef: intent.id }));
      }
      return intent;
    }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted });
  }
}

/** Options of PrismaMutationAdmission.admit. bindEmailVerificationTx is required for EMAIL_VERIFICATION_SUBMIT on every
 * route and ignored for every other operation. */
export type MutationAdmissionOptions = Readonly<{ bindEmailVerificationTx?: BindEmailVerificationTx; bindLoginEmailConfirmationTx?: BindLoginEmailConfirmationTx }>;

/** Root2692: claims the issued login-confirmation artifact for the PREPARED intent, inside the admission transaction. */
export type BindLoginEmailConfirmationTx = (tx: Prisma.TransactionClient, context: Readonly<{ mutationIntentRef: string }>) => Promise<void>;

function requiredLoginEmailConfirmationBinder(input: MutationAdmissionInput, options: MutationAdmissionOptions): BindLoginEmailConfirmationTx {
  const binder = options.bindLoginEmailConfirmationTx;
  if (!binder || typeof input.verificationArtifactRef !== "string" || !EMAIL_VERIFICATION_ARTIFACT_REF.test(input.verificationArtifactRef) || !input.workRef) {
    throw new ConflictException("LOGIN_EMAIL_CONFIRMATION_ARTIFACT_REF_REQUIRED");
  }
  return binder;
}

/** Root2692: the worker observes the post-login code page inside its login flow (LOGGING_IN, e-mail state as observed:
 * NOT_REQUIRED) or as an e-mail step (VERIFYING_EMAIL, PENDING or CODE_AVAILABLE); never a link or a verified state. */
const LOGIN_EMAIL_CONFIRMATION_STAGES: ReadonlyArray<string> = ["LOGGING_IN", "VERIFYING_EMAIL"];
const LOGIN_EMAIL_CONFIRMATION_SESSION: ReadonlyArray<string> = ["NOT_REQUIRED", "PENDING", "CODE_AVAILABLE"];

/**
 * Root2692: the one page shape a LOGIN_EMAIL_CONFIRMATION_SUBMIT may be admitted on: the post-login code page (stage and
 * e-mail state above; the code field may already be filled, as the worker fills it before admission), exactly one
 * EMAIL_VERIFICATION_SUBMIT action, which is the selected CLICK on an enabled control of one active VERIFICATION
 * surface, exactly one enabled fillable EMAIL_VERIFICATION_CODE input in that surface and exactly one FILL action for it.
 * Route membership never applies: the confirmation is authorised by the capability, the bound LOGIN_SUBMIT and the
 * issued artifact (the binder), not by a recorded route.
 */
export function loginEmailConfirmationSubmitShape(state: StructuredPageState, selectedActionId: string): boolean {
  if (!LOGIN_EMAIL_CONFIRMATION_STAGES.includes(state.stage) || !LOGIN_EMAIL_CONFIRMATION_SESSION.includes(state.session.emailVerification)) return false;
  const submits = state.actions.filter((action) => action.derivedIntent === "EMAIL_VERIFICATION_SUBMIT");
  if (submits.length !== 1 || submits[0]!.actionId !== selectedActionId) return false;
  if (state.actions.filter((action) => action.actionId === selectedActionId).length !== 1) return false;
  const action = submits[0]!;
  if (action.tool !== "CLICK" || !action.controlId || action.navigation !== null || action.valueRef !== null || action.evidenceRefs.length === 0) return false;
  const controls = state.controls.filter((control) => control.controlId === action.controlId);
  if (controls.length !== 1 || controls[0]!.disabled || !controls[0]!.capabilities.includes("CLICK") || !controls[0]!.surfaceId) return false;
  const surfaceId = controls[0]!.surfaceId;
  const surfaces = state.surfaces.filter((surface) => surface.surfaceId === surfaceId);
  if (surfaces.length !== 1 || !surfaces[0]!.active || surfaces[0]!.role !== "VERIFICATION") return false;
  const codes = state.controls.filter((control) => control.semanticRole === "EMAIL_VERIFICATION_CODE" && !control.disabled);
  if (codes.length !== 1 || codes[0]!.surfaceId !== surfaceId || codes[0]!.kind !== "INPUT" || !codes[0]!.capabilities.includes("FILL")) return false;
  const fills = state.actions.filter((item) => item.tool === "FILL" && item.valueRef === "EMAIL_VERIFICATION_CODE");
  return fills.length === 1 && fills[0]!.controlId === codes[0]!.controlId;
}

/** The route and product-fixed shape the approval fence admitted for an EMAIL_VERIFICATION_SUBMIT. */
type EmailVerificationFenceDecision = Readonly<Pick<EmailVerificationAdmissionContext, "route" | "shape">>;

const EMAIL_VERIFICATION_ARTIFACT_REF = /^[a-f0-9]{24}$/u;

/** An e-mail verification is admitted only together with the durable claim of its exact issued artifact, made in the
 * admission transaction. Without the artifact ref (24 lowercase hex) or the binder there is no claim, so there is no
 * admission, on every route: an old worker that sends no ref stops here, deterministically, before any read. */
function requiredEmailVerificationBinder(input: MutationAdmissionInput, options: MutationAdmissionOptions): BindEmailVerificationTx {
  const binder = options.bindEmailVerificationTx;
  if (!binder || typeof input.verificationArtifactRef !== "string" || !EMAIL_VERIFICATION_ARTIFACT_REF.test(input.verificationArtifactRef)) {
    throw new ConflictException("EMAIL_VERIFICATION_ARTIFACT_REF_REQUIRED");
  }
  return binder;
}

type MutationDispatchSettlement = Readonly<{
  mutationIntentRef: string;
  runId: string;
  factKind: string;
  dispatchOutcome: "CONFIRMED" | "UNCERTAIN" | "NOT_DISPATCHED";
  requiresReconciliation?: boolean;
  now: Date;
}>;

/** Atomically settles the intent and budget after a typed worker fact. */
export async function settleMutationDispatchTx(tx: Prisma.TransactionClient, input: MutationDispatchSettlement) {
  const candidate = await tx.placementMutationIntent.findFirst({
    where: { id: input.mutationIntentRef, runId: input.runId, sourceLane: "VNEXT" },
  });
  if (!candidate) throw new Error("MUTATION_INTENT_NOT_FOUND");
  await tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${`mutation-admission:${candidate.fulfillmentRef}:${candidate.operation}`}))`);
  const intent = await tx.placementMutationIntent.findUnique({ where: { id: candidate.id } });
  if (!intent) throw new Error("MUTATION_INTENT_NOT_FOUND");
  const notDispatched = input.dispatchOutcome === "NOT_DISPATCHED";
  const uncertain = input.dispatchOutcome === "UNCERTAIN";
  if (input.requiresReconciliation && input.dispatchOutcome !== "CONFIRMED") throw new Error("MUTATION_RECONCILIATION_SCOPE_MISMATCH");
  const reconciliationRequired = uncertain || input.requiresReconciliation === true;
  const expectedFactKind = notDispatched
    ? "MUTATION_DISPATCH_NOT_STARTED"
    : uncertain
      ? "MUTATION_DISPATCH_UNCERTAIN"
      // Root2365: a known discovery login settles its LOGIN_SUBMIT as observed, never as a clean (proving) login.
      // Root2692: the login's one e-mail confirmation settles with that same observed (unproving) fact.
      : (intent.operation === "LOGIN_SUBMIT" || intent.operation === LOGIN_EMAIL_CONFIRMATION_SUBMIT) && input.factKind === "IDENTITY_DISCOVERY_OBSERVED" ? "IDENTITY_DISCOVERY_OBSERVED"
      : MUTATION_COMPLETION_CODE_BY_OPERATION[intent.operation];
  if (!expectedFactKind || input.factKind !== expectedFactKind) throw new Error("MUTATION_SETTLEMENT_FACT_SCOPE_MISMATCH");
  const targetStatus = notDispatched ? "CANCELLED" : reconciliationRequired ? "RECONCILIATION_REQUIRED" : "SETTLED";
  const active = intent.status === "PREPARED" || intent.status === "DISPATCHED";
  if (!active && intent.status !== targetStatus && intent.status !== "SETTLED") {
    throw new Error("MUTATION_INTENT_SETTLEMENT_CONFLICT");
  }
  if (notDispatched && (intent.status === "DISPATCHED" || intent.dispatchedAt || intent.dispatchReceiptRef)) throw new Error("MUTATION_NOT_DISPATCHED_PROOF_CONFLICT");
  const budgetReservationId = intent.budgetReservationId ?? await ensureAutonomousMutationBudgetReservationTx(tx, intent, input.now);
  const budgetTransition = await tx.budgetLedgerEntry.updateMany({
    where: {
      id: budgetReservationId,
      status: "RESERVED",
      OR: [{ mutationIntentId: null }, { mutationIntentId: intent.id }],
    },
    data: notDispatched ? {
      mutationIntentId: intent.id,
      status: "RELEASED",
      releasedAt: input.now,
      usageReceipt: { costState: "FREE", costCategory: "other", tariffVersion: "non-provider-authority-v1", basis: "not_dispatched", kind: "MUTATION_DISPATCH_PROVEN_ABSENT", fact: input.factKind },
      writerId: "platform-budget-ledger",
      sourceLane: "VNEXT",
    } : {
      mutationIntentId: intent.id,
      status: "COMMITTED",
      committedUsd: new Prisma.Decimal(0),
      inputTokens: 0,
      outputTokens: 0,
      providerRequestId: `browser:${intent.id}`,
      usageReceipt: { costState: "FREE", costCategory: "other", tariffVersion: "non-provider-authority-v1", basis: "safety_intent", kind: "NON_PROVIDER_MUTATION_AUTHORITY", fact: input.factKind },
      committedAt: input.now,
      writerId: "platform-budget-ledger",
      sourceLane: "VNEXT",
    },
  });
  if (budgetTransition.count !== 1) {
    const budget = await tx.budgetLedgerEntry.findUnique({
      where: { id: budgetReservationId },
      select: { status: true, mutationIntentId: true },
    });
    if (!budget || budget.status !== (notDispatched ? "RELEASED" : "COMMITTED") || budget.mutationIntentId !== intent.id) {
      throw new Error("MUTATION_BUDGET_SETTLEMENT_CONFLICT");
    }
  }
  const settledIntent = active
    ? await tx.placementMutationIntent.update({ where: { id: intent.id }, data: {
      status: targetStatus,
      budgetReservationId,
      dispatchedAt: notDispatched ? null : intent.dispatchedAt ?? input.now,
      reconciledAt: reconciliationRequired ? null : input.now,
      dispatchReceiptRef: notDispatched ? null : intent.dispatchReceiptRef ?? `dispatch:${digest(input.mutationIntentRef)}`,
      settlementReceiptRef: reconciliationRequired ? null : mutationSettlementReceiptRef(input.mutationIntentRef, input.factKind),
      reconciliationCode: input.factKind.slice(0, 120),
      writerId: "platform-mutation-admission",
      sourceLane: "VNEXT",
    } })
    : intent;
  if (uncertain && intent.operation === "REGISTRATION_SUBMIT") {
    await markAmbiguousRegistrationCredentialSubmittedTx(tx, settledIntent);
  }
  return intent.id;
}

async function ensureAutonomousMutationBudgetReservationTx(tx: Prisma.TransactionClient, intent: {
  id: string;
  runId: string;
  cohortId: string | null;
  fulfillmentRef: string;
  operation: string;
  logicalMutationOrdinal: number;
  policyVersion: string | null;
}, now: Date) {
  const reservationKey = `mutation-budget:${digest(intent.id)}`;
  const existing = await tx.budgetLedgerEntry.findUnique({ where: { reservationKey }, select: { id: true, status: true, mutationIntentId: true } });
  if (existing) {
    if (existing.mutationIntentId !== null && existing.mutationIntentId !== intent.id) throw new Error("MUTATION_BUDGET_SETTLEMENT_CONFLICT");
    return existing.id;
  }
  const budgetScopeRef = intent.cohortId ?? intent.runId;
  const created = await tx.budgetLedgerEntry.create({ data: {
    intentRef: intent.fulfillmentRef,
    runId: intent.runId,
    cohortId: intent.cohortId,
    mutationIntentId: intent.id,
    budgetScopeRef,
    operation: intent.operation,
    provider: "browser",
    ordinal: intent.logicalMutationOrdinal,
    policyVersion: intent.policyVersion ?? "autonomous-vnext",
    reservationKey,
    status: "RESERVED",
    budgetLimitUsd: new Prisma.Decimal(0),
    budgetScopeLimitUsd: new Prisma.Decimal(0),
    reservedUsd: new Prisma.Decimal(0),
    usageReceipt: { costState: "FREE", costCategory: "other", tariffVersion: "non-provider-authority-v1", basis: "autonomous_mutation_settlement_backfill" },
    reservedAt: now,
    writerId: "platform-budget-ledger",
    sourceLane: "VNEXT",
  }, select: { id: true } });
  return created.id;
}

export async function settleMutationReconciliationTx(tx: Prisma.TransactionClient, input: {
  runId: string;
  operation: string;
  outcome: "EFFECT_EXISTS" | "EFFECT_ABSENT" | "INDETERMINATE";
  now: Date;
}) {
  let candidate = await tx.placementMutationIntent.findFirst({
    where: { runId: input.runId, operation: input.operation, sourceLane: "VNEXT", status: "RECONCILIATION_REQUIRED" },
    orderBy: { mutationGeneration: "desc" },
  });
  if (candidate?.status !== "RECONCILIATION_REQUIRED") candidate = null;
  if (!candidate) {
    const terminalStatus = "SETTLED";
    const terminal = await tx.placementMutationIntent.findFirst({
      where: { runId: input.runId, operation: input.operation, sourceLane: "VNEXT", status: terminalStatus, reconciliationCode: input.outcome },
      orderBy: { mutationGeneration: "desc" },
    });
    const exactReceipt = terminal ? mutationReconciliationReceiptRef(terminal.id, input.outcome) : null;
    if (terminal?.status === terminalStatus && terminal.reconciliationCode === input.outcome && terminal.settlementReceiptRef === exactReceipt) return terminal;
  }
  if (!candidate && input.operation === "PLACEMENT_WRITE") {
    const legacy = await tx.placementMutationIntent.findFirst({
      where: { runId: input.runId, operation: input.operation, sourceLane: "VNEXT", status: "SETTLED", reconciliationCode: "PLACEMENT_COMPLETED" },
      orderBy: { mutationGeneration: "desc" },
    });
    const unresolvedPlacement = legacy?.status === "SETTLED"
      ? await tx.placementAttempt.findFirst({
        where: { runId: input.runId, mutationIntentId: legacy.id, sourceLane: "VNEXT", status: "RECONCILIATION_REQUIRED" },
        select: { id: true },
      })
      : null;
    const legacySettlementReceipt = legacy ? mutationSettlementReceiptRef(legacy.id, "PLACEMENT_COMPLETED") : null;
    if (legacy?.dispatchedAt && legacy.dispatchReceiptRef && legacy.settlementReceiptRef === legacySettlementReceipt && unresolvedPlacement) candidate = legacy;
  }
  if (!candidate) throw new Error("RECONCILIATION_MUTATION_INTENT_REQUIRED");
  await tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${`mutation-admission:${candidate.fulfillmentRef}:${candidate.operation}`}))`);
  const intent = await tx.placementMutationIntent.findUnique({ where: { id: candidate.id } });
  const terminalStatus = "SETTLED";
  if (intent?.status === terminalStatus && intent.reconciliationCode === input.outcome
    && intent.settlementReceiptRef === mutationReconciliationReceiptRef(intent.id, input.outcome)) return intent;
  if (!intent || !["RECONCILIATION_REQUIRED", "SETTLED"].includes(intent.status)) throw new Error("RECONCILIATION_MUTATION_INTENT_REQUIRED");
  if (intent.status === "SETTLED") {
    const unresolvedPlacement = input.operation === "PLACEMENT_WRITE" && intent.reconciliationCode === "PLACEMENT_COMPLETED"
      && intent.dispatchedAt && intent.dispatchReceiptRef
      && intent.settlementReceiptRef === mutationSettlementReceiptRef(intent.id, "PLACEMENT_COMPLETED")
      ? await tx.placementAttempt.findFirst({
        where: { runId: input.runId, mutationIntentId: intent.id, sourceLane: "VNEXT", status: "RECONCILIATION_REQUIRED" },
        select: { id: true },
      })
      : null;
    if (!unresolvedPlacement) throw new Error("RECONCILIATION_MUTATION_INTENT_REQUIRED");
  }
  await tx.placementMutationIntent.update({ where: { id: intent.id }, data: {
    status: "SETTLED",
    reconciledAt: input.now,
    settlementReceiptRef: mutationReconciliationReceiptRef(intent.id, input.outcome),
    reconciliationCode: input.outcome,
    writerId: "platform-mutation-admission",
    sourceLane: "VNEXT",
  } });
  return intent;
}

/** A durable dispatch receipt proves that registration crossed the mutation
 * boundary even when its site response was lost. Preserve that distinction so
 * the next one-shot route may try a clean login instead of registering again. */
async function markAmbiguousRegistrationCredentialSubmittedTx(tx: Prisma.TransactionClient, intent: {
  id: string;
  runId: string;
  siteId: string;
  targetLinkId: string | null;
  fulfillmentRef: string;
  operation: string;
  status: string;
  sourceLane: string;
  dispatchedAt: Date | null;
  dispatchReceiptRef: string | null;
  settlementReceiptRef: string | null;
  reconciledAt?: Date | null;
  reconciliationCode?: string | null;
}) {
  const canonicalSettledAbsence = intent.status === "SETTLED"
    && intent.reconciliationCode === "EFFECT_ABSENT"
    && Boolean(intent.reconciledAt)
    && intent.settlementReceiptRef === mutationReconciliationReceiptRef(intent.id, "EFFECT_ABSENT");
  if (intent.operation !== "REGISTRATION_SUBMIT" || intent.sourceLane !== "VNEXT"
    || (intent.status !== "RECONCILIATION_REQUIRED" && !canonicalSettledAbsence)
    || intent.targetLinkId !== null || !intent.dispatchedAt || !intent.dispatchReceiptRef
    || !canonicalSettledAbsence && intent.settlementReceiptRef) return 0;
  const credentials = await tx.siteAccountCredential.findMany({
    where: {
      runId: intent.runId,
      siteId: intent.siteId,
      intentId: intent.fulfillmentRef,
      sourceLane: "VNEXT",
      status: "allocated",
      confirmedAt: null,
      firstSubmittedAt: null,
      mutationIntentId: null,
    },
    select: {
      id: true,
      registrationPlanHash: true,
      registrationAuthorityPlanHash: true,
      registrationBindingHash: true,
      registrationOwnerIdentity: true,
    },
    orderBy: { createdAt: "desc" },
    take: 2,
  });
  if (credentials.length !== 1) return 0;
  const credential = credentials[0]!;
  if (![credential.registrationPlanHash, credential.registrationAuthorityPlanHash,
    credential.registrationBindingHash, credential.registrationOwnerIdentity].every(Boolean)) return 0;
  return (await tx.siteAccountCredential.updateMany({
    where: {
      id: credential.id,
      runId: intent.runId,
      siteId: intent.siteId,
      intentId: intent.fulfillmentRef,
      sourceLane: "VNEXT",
      status: "allocated",
      confirmedAt: null,
      firstSubmittedAt: null,
      mutationIntentId: null,
    },
    data: {
      status: "submitted",
      firstSubmittedAt: intent.dispatchedAt,
      mutationIntentId: intent.id,
      writerId: "platform-mutation-admission",
      sourceLane: "VNEXT",
    },
  })).count;
}

/** Repairs only the local credential projection for one canonically settled
 * registration dispatch. It never replays the remote registration request. */
export async function recoverCanonicalRegistrationCredentialTx(tx: Prisma.TransactionClient, input: {
  siteId: string;
  registrationAuthorityPlanHash: string;
}) {
  await tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${`registration-credential-recovery:${input.siteId}:${input.registrationAuthorityPlanHash}`}))`);
  const credentials = await tx.siteAccountCredential.findMany({
    where: {
      siteId: input.siteId,
      sourceLane: "VNEXT",
      status: "allocated",
      confirmedAt: null,
      firstSubmittedAt: null,
      mutationIntentId: null,
      registrationAuthorityPlanHash: input.registrationAuthorityPlanHash,
    },
    select: {
      id: true, siteId: true, status: true, confirmedAt: true, firstSubmittedAt: true, mutationIntentId: true,
      runId: true, intentId: true, sourceLane: true, registrationPlanHash: true, registrationAuthorityPlanHash: true,
      registrationBindingHash: true, registrationOwnerIdentity: true,
    },
    orderBy: { createdAt: "desc" },
    take: 2,
  });
  if (credentials.length !== 1) return 0;
  const credential = credentials[0]!;
  if (credential.siteId !== input.siteId || credential.sourceLane !== "VNEXT" || credential.status !== "allocated"
    || credential.confirmedAt || credential.firstSubmittedAt || credential.mutationIntentId
    || credential.registrationAuthorityPlanHash !== input.registrationAuthorityPlanHash
    || !credential.runId || !credential.intentId || !credential.registrationPlanHash
    || !credential.registrationBindingHash || !credential.registrationOwnerIdentity) return 0;
  const mutation = await tx.placementMutationIntent.findFirst({
    where: {
      runId: credential.runId,
      siteId: credential.siteId,
      targetLinkId: null,
      fulfillmentRef: credential.intentId,
      operation: "REGISTRATION_SUBMIT",
      sourceLane: "VNEXT",
      status: "SETTLED",
      reconciliationCode: "EFFECT_ABSENT",
    },
    orderBy: { mutationGeneration: "desc" },
  });
  if (!mutation || mutation.dispatchedAt === null || !mutation.dispatchReceiptRef || !mutation.reconciledAt
    || mutation.settlementReceiptRef !== mutationReconciliationReceiptRef(mutation.id, "EFFECT_ABSENT")) return 0;
  return markAmbiguousRegistrationCredentialSubmittedTx(tx, mutation);
}

/** True only for an ACTIVATION_ONLY marker that carries its activation fence (and no reauthorization fence). */
export function activationCapabilityDeclared(policy: unknown) {
  const marker = parseAccountRecoveryMarker(jsonRecord(policy).accountRecovery);
  if (marker === null || marker === "INVALID" || marker.mode !== "ACTIVATION_ONLY" || jsonRecord(policy).accountRecoveryReauthorization !== undefined) return false;
  try { return activationFence(policy) !== null; } catch { return false; }
}

async function assertVNextApprovalFence(
  tx: Prisma.TransactionClient,
  attempt: {
    id: string; siteId: string | null; domain: string; permissionEvidenceId: string | null; route: string; blockerDetail: unknown;
    adapterVersionId: string | null; adapterVersion: { contract: unknown } | null;
    conveyor: { policy: unknown; targetLinkId: string; targetLink: { projectId: string } };
  },
  siteDomain: string,
  candidateContext: { releaseSha: string; now: Date; runId: string; workRef?: string; fulfillmentRef: string; state: StructuredPageState; operation: ExecutionOperation; selectedActionId: string; verificationArtifactRef?: string; targetLinkId: string | null; accountRoute: "ACCOUNTLESS" | "ACCOUNT_REQUIRED" },
): Promise<EmailVerificationFenceDecision | undefined> {
  if (attempt.route === "UNKNOWN") {
    const authorityRouteDetail = jsonRecord(attempt.blockerDetail);
    if (authorityRouteDetail.routeReason === "VNEXT_CANDIDATE_READY") {
      const candidateId = typeof authorityRouteDetail.candidateId === "string" ? authorityRouteDetail.candidateId : "";
      const candidateRef = typeof authorityRouteDetail.candidateRef === "string" ? authorityRouteDetail.candidateRef : "";
      const candidateHash = typeof authorityRouteDetail.candidateHash === "string" ? authorityRouteDetail.candidateHash : "";
      const candidate = candidateId ? await tx.vNextAdapterCandidateDraft.findUnique({ where: { id: candidateId }, select: { id: true, siteId: true, status: true, candidateRef: true, contract: true } }) : null;
      const contract = candidate?.status === "CANARY_ELIGIBLE" ? parseVNextAdapterCandidateDraft(candidate.contract) : null;
      if (!attempt.siteId || !candidate || !contract || candidate.siteId !== attempt.siteId
        || candidate.candidateRef !== candidateRef || contract.candidateRef !== candidateRef
        || contract.candidateHash !== candidateHash || contract.exactDomain !== normalizeDomain(siteDomain)
        || contract.exactDomain !== attempt.domain || contract.accountRoute !== candidateContext.accountRoute) {
        throw new Error("VNEXT_CANDIDATE_ROUTE_INVALID");
      }
      if (candidateContext.operation === LOGIN_EMAIL_CONFIRMATION_SUBMIT) {
        if (!loginEmailConfirmationSubmitShape(candidateContext.state, candidateContext.selectedActionId)) throw new ConflictException("LOGIN_EMAIL_CONFIRMATION_SHAPE_INVALID");
        return undefined;
      }
      if (candidateContext.operation === "EMAIL_VERIFICATION_SUBMIT") {
        // Declared, not routed: candidate routes never carry a verification action, so neither route membership nor
        // the staged-plan fallback is consulted. Only the exact product-fixed shape, consented to by the approved
        // draft's own declaration, and only a shape this route admits in core.
        const shape = emailVerificationSubmitShape(candidateContext.state, candidateContext.selectedActionId, candidateContext.verificationArtifactRef, "CANDIDATE");
        if (!shape) throw new ConflictException("EMAIL_VERIFICATION_SHAPE_INVALID");
        // Family 11, the one narrow alternative authority: an owner's AccountActivationAuthorization, consumed by this
        // ACTIVATION_ONLY conveyor, is the explicit capability for one MAGIC_LINK submit in place of the draft's
        // declaration. Every other check here still holds (the approved candidate itself, this route's shape rule and
        // its admitted shapes); the binder re-checks the record, its lineage and its one-use claim in this same
        // transaction. It is never candidate consent, and nothing else is admitted by it.
        const activationAuthority = shape === "MAGIC_LINK" && activationCapabilityDeclared(attempt.conveyor.policy);
        if (!activationAuthority && !contract.emailVerification?.shapes.includes(shape)) throw new ConflictException("VNEXT_CANDIDATE_EMAIL_VERIFICATION_NOT_DECLARED");
        if (!(CANDIDATE_ROUTE_ADMITTED_EMAIL_VERIFICATION_SHAPES as ReadonlyArray<EmailVerificationShape>).includes(shape)) {
          throw new ConflictException("VNEXT_CANDIDATE_EMAIL_VERIFICATION_SHAPE_UNSUPPORTED");
        }
        return Object.freeze({ route: "CANDIDATE" as const, shape });
      }
      const flow = candidateContext.operation === "REGISTRATION_SUBMIT" ? "REGISTRATION"
        : candidateContext.operation === "LOGIN_SUBMIT" ? "LOGIN" : "PLACEMENT";
      const selected = candidateContext.state.actions.find((action) => action.actionId === candidateContext.selectedActionId);
      const routeAdmitted = selected && contract.routes[flow]?.some((action) =>
        vNextSemanticActionAuthorityKey(action) === vNextSemanticActionAuthorityKey(selected));
      const stagedPlanAdmitted = Boolean(selected && !routeAdmitted && contract.planningMode === "STAGED"
        && contract.executor.kind === "SEMANTIC_BROWSER" && !contract.routes[flow]?.length
        && ["LOGIN_SUBMIT", "PLACEMENT_WRITE"].includes(candidateContext.operation)
        && await exactStagedCandidatePlannedActionTx(tx, {
          runId: candidateContext.runId,
          workRef: candidateContext.workRef,
          fulfillmentRef: candidateContext.fulfillmentRef,
          planType: flow,
          currentState: candidateContext.state,
          selectedActionId: selected.actionId,
        }));
      if (!routeAdmitted && !stagedPlanAdmitted) throw new Error("VNEXT_CANDIDATE_ROUTE_ACTION_REQUIRED");
      return;
    }
    throw new Error("VNEXT_CANDIDATE_ROUTE_INVALID");
  }
  if (attempt.route !== "KNOWN" || !attempt.adapterVersionId) {
    throw new Error("VNEXT_ADAPTER_ROUTE_INVALID");
  }
  const loginProof = parseVNextLoginProofAdapter(attempt.adapterVersion?.contract);
  if (loginProof || isLoginProofRoute(attempt)) {
    // LOGIN_PROOF_ONLY carries no recorded route: its one LOGIN_SUBMIT must be an action of this work's own recorded
    // LOGIN plan, exactly like a staged candidate. It never admits registration, placement or e-mail verification.
    const selected = candidateContext.state.actions.find((action) => action.actionId === candidateContext.selectedActionId);
    // Root2692: the proof's login may be followed by its one e-mail confirmation (the capability was checked against the
    // proof credential by the caller); it is never a planned LOGIN action, so it is bound by its own page shape instead.
    if (!loginProof || !isLoginProofRoute(attempt) || !accountProofScope(jsonRecord(attempt.conveyor.policy), siteDomain)
      || candidateContext.operation !== "LOGIN_SUBMIT" && candidateContext.operation !== LOGIN_EMAIL_CONFIRMATION_SUBMIT || candidateContext.accountRoute !== "ACCOUNT_REQUIRED"
      || normalizeDomain(siteDomain) !== loginProof.exactDomain || loginProof.exactDomain !== attempt.domain) {
      throw new ConflictException("VNEXT_LOGIN_PROOF_PURPOSE_VIOLATION");
    }
    if (candidateContext.operation === LOGIN_EMAIL_CONFIRMATION_SUBMIT) {
      if (!loginEmailConfirmationSubmitShape(candidateContext.state, candidateContext.selectedActionId)) throw new ConflictException("LOGIN_EMAIL_CONFIRMATION_SHAPE_INVALID");
      return undefined;
    }
    if (!selected || !await exactStagedCandidatePlannedActionTx(tx, { runId: candidateContext.runId, workRef: candidateContext.workRef,
      fulfillmentRef: candidateContext.fulfillmentRef, planType: "LOGIN", currentState: candidateContext.state, selectedActionId: selected.actionId })) {
      throw new ConflictException("VNEXT_LOGIN_PROOF_ACTION_NOT_PLANNED");
    }
    return undefined;
  }
  const contract = parseVNextSemanticAdapter(attempt.adapterVersion?.contract);
  if (!contract) throw new Error("VNEXT_ADAPTER_ROUTE_INVALID");
  if (contract.accountRoute !== candidateContext.accountRoute) throw new Error("VNEXT_ACCOUNT_ROUTE_MISMATCH");
  assertTypedApiMutationState(contract.executor, candidateContext);
  if (normalizeDomain(siteDomain) !== contract.exactDomain) throw new Error("VNEXT_ADAPTER_ROUTE_INVALID");
  if (candidateContext.operation === LOGIN_EMAIL_CONFIRMATION_SUBMIT) {
    if (!loginEmailConfirmationSubmitShape(candidateContext.state, candidateContext.selectedActionId)) throw new ConflictException("LOGIN_EMAIL_CONFIRMATION_SHAPE_INVALID");
    return undefined;
  }
  if (candidateContext.operation === "EMAIL_VERIFICATION_SUBMIT") {
    // KNOWN keeps adapter-identity authority and today's action shapes (A4). The one addition is the artifact
    // binding: a magic link must be the worker's action for the presented artifact (old-route change, D7).
    const shape = emailVerificationSubmitShape(candidateContext.state, candidateContext.selectedActionId, candidateContext.verificationArtifactRef, "KNOWN");
    if (!shape) throw new ConflictException("EMAIL_VERIFICATION_SHAPE_INVALID");
    // Read compatibility (served adapter rows, RULINGS.md section 4): a stored contract that carries the served
    // declaration admits only a shape its certifying run proved, in addition to the rule above. A contract without the
    // field (every row main compiled) keeps main's rule alone; the served RECERTIFICATION_REQUIRED refusal is not ported (R1).
    if (contract.emailVerification && !contract.emailVerification.proven.includes(shape)) throw new ConflictException("VNEXT_ADAPTER_EMAIL_VERIFICATION_NOT_PROVEN");
    return Object.freeze({ route: "KNOWN" as const, shape });
  }
}

export async function exactStagedCandidatePlannedActionTx(tx: Prisma.TransactionClient, input: {
  runId: string;
  workRef?: string;
  fulfillmentRef: string;
  planType: "LOGIN" | "PLACEMENT" | "REGISTRATION";
  currentState: StructuredPageState;
  selectedActionId: string;
}) {
  if (!input.workRef || !/^[A-Za-z0-9_-]{1,160}$/u.test(input.workRef)) return false;
  const selected = input.currentState.actions.find((action) => action.actionId === input.selectedActionId);
  if (!selected) return false;
  const events = await tx.platformRunEvent.findMany({
    where: { runId: input.runId, eventType: "ADAPTER_RESEARCH_PLAN", payload: { path: ["workRef"], equals: input.workRef } },
    orderBy: { sequence: "desc" },
    take: 32,
  });
  for (const event of events) {
    try {
      const payload = jsonRecord(event.payload);
      if (payload.schemaVersion !== "adapter-research-plan/v1" || payload.workRef !== input.workRef || payload.fulfillmentRef !== input.fulfillmentRef) continue;
      const sourceState = parseCanonicalStructuredPageState(payload.sourceState);
      const planned = jsonRecord(payload.planned);
      if (!["AI", "DETERMINISTIC"].includes(String(planned.source))) continue;
      const plan = validateTypedExecutionPlan(planned.plan, sourceState);
      if (plan.planType !== input.planType
        || sourceState.site.siteId !== input.currentState.site.siteId
        || sourceState.site.location.origin !== input.currentState.site.location.origin
        || sourceState.site.location.path !== input.currentState.site.location.path
        || sourceState.session.contextGeneration !== input.currentState.session.contextGeneration) continue;
      const plannedActionIds = new Set(plan.nodes.filter((node) => node.kind === "BROWSER_ACTION").map((node) => node.actionId));
      const sourceAction = sourceState.actions.find((action) => plannedActionIds.has(action.actionId)
        && vNextSemanticActionAuthorityKey(action) === vNextSemanticActionAuthorityKey(selected));
      if (sourceAction) return true;
    } catch { /* Corrupt or stale plan evidence is never authority. */ }
  }
  return false;
}

function jsonRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function operationActionBinding(operation: ExecutionOperation, selectedActionId: string, state: StructuredPageState, accountRoute: "ACCOUNTLESS" | "ACCOUNT_REQUIRED") {
  const expectedStage = operation === "REGISTRATION_SUBMIT" ? "REGISTERING"
    : operation === "EMAIL_VERIFICATION_SUBMIT" ? "VERIFYING_EMAIL"
      : operation === "LOGIN_SUBMIT" ? "LOGGING_IN"
        : "PLACING";
  if (operation === LOGIN_EMAIL_CONFIRMATION_SUBMIT ? !LOGIN_EMAIL_CONFIRMATION_STAGES.includes(state.stage) : state.stage !== expectedStage) return null;
  const role = operation === "REGISTRATION_SUBMIT" ? "REGISTRATION"
    : operation === "LOGIN_SUBMIT" ? "LOGIN"
      : operation === "PLACEMENT_WRITE" ? "PLACEMENT"
        : null;
  const matches = state.actions.filter((candidate) => candidate.actionId === selectedActionId);
  if (matches.length !== 1) return null;
  const action = matches[0]!;
  // Root2692: the confirmation is the page's own EMAIL_VERIFICATION_SUBMIT action, in a CLEAN_LOGIN work.
  const actionIntent = operation === LOGIN_EMAIL_CONFIRMATION_SUBMIT ? "EMAIL_VERIFICATION_SUBMIT" : operation;
  if (action.derivedIntent !== actionIntent || action.evidenceRefs.length === 0) return null;
  if (operation === LOGIN_EMAIL_CONFIRMATION_SUBMIT && !LOGIN_EMAIL_CONFIRMATION_SESSION.includes(state.session.emailVerification)) return null;
  if (operation === "PLACEMENT_WRITE" && (accountRoute === "ACCOUNT_REQUIRED"
    ? state.session.auth !== "CLEAN_LOGIN_VERIFIED"
    : state.session.auth !== "UNPROVEN" || state.session.mode !== "ANONYMOUS" || state.session.credentialPath !== "NONE")) return null;
  if (operation === "EMAIL_VERIFICATION_SUBMIT" && !["PENDING", "CODE_AVAILABLE", "LINK_AVAILABLE"].includes(state.session.emailVerification)) return null;

  let surfaceId: string | null = null;
  if (action.controlId) {
    const controls = state.controls.filter((candidate) => candidate.controlId === action.controlId);
    if (controls.length !== 1 || controls[0]!.disabled || !controls[0]!.capabilities.includes("CLICK")) return null;
    surfaceId = controls[0]!.surfaceId;
  } else if (operation !== "EMAIL_VERIFICATION_SUBMIT" || action.tool !== "NAVIGATE" || !action.navigation) {
    return null;
  }

  if (role) {
    if (!surfaceId) return null;
    const surfaces = state.surfaces.filter((surface) => surface.surfaceId === surfaceId);
    if (surfaces.length !== 1) return null;
    const surface = surfaces[0]!;
    if (!surface.active || surface.role !== role || surface.readiness.blocking !== 0
      || !surface.readiness.commitAvailable || ["NONE", "UNKNOWN"].includes(surface.commit.kind)) return null;
  } else if (surfaceId) {
    const surfaces = state.surfaces.filter((surface) => surface.surfaceId === surfaceId);
    if (surfaces.length !== 1 || !surfaces[0]!.active) return null;
  }

  const subjectRef = `sps-action:${digest(JSON.stringify({
    observationId: state.observationId,
    executionStateHash: state.hashes.executionStateHash,
    actionId: action.actionId,
    controlId: action.controlId,
    surfaceId,
    derivedIntent: action.derivedIntent,
    evidenceRefs: [...action.evidenceRefs].sort(),
  }))}`;
  return Object.freeze({ actionId: action.actionId, surfaceId, subjectRef });
}

function attemptAccountRoute(attempt: {
  route: string;
  adapterVersion: { contract: unknown } | null;
} | null) {
  if (!attempt) return null;
  if (attempt.route === "KNOWN") return parseVNextSemanticAdapter(attempt.adapterVersion?.contract)?.accountRoute
    ?? parseVNextLoginProofAdapter(attempt.adapterVersion?.contract)?.accountRoute ?? null;
  return null;
}

export function assertTypedApiMutationState(
  executor: { kind: "SEMANTIC_BROWSER" } | { kind: "TYPED_API"; contract: import("@veriflow/shared").VNextTypedApiContract },
  context: { state: StructuredPageState; operation: ExecutionOperation; selectedActionId: string },
) {
  if (executor.kind !== "TYPED_API") return;
  const operation = context.operation === "REGISTRATION_SUBMIT" ? executor.contract.operations.registration
    : context.operation === "PLACEMENT_WRITE" ? executor.contract.operations.placement : null;
  const semanticFamily = context.operation === "REGISTRATION_SUBMIT" ? "TYPED_API:REGISTRATION" : "TYPED_API:PLACEMENT";
  const action = context.state.actions.find((item) => item.actionId === context.selectedActionId);
  const surface = action?.controlId ? context.state.surfaces.find((item) => context.state.controls.some((control) => control.controlId === action.controlId && control.surfaceId === item.surfaceId)) : null;
  if (!operation || !action || !surface || action.semanticFamily !== semanticFamily || !action.evidenceRefs.includes(executor.contract.capabilityEvidenceRef as `ev:${string}`)
    || surface.method !== operation.method || surface.actionPath !== operation.path || surface.commit.kind !== "OWNED_JS_ACTION"
    || !("evidenceRefs" in surface.commit) || !surface.commit.evidenceRefs.includes(executor.contract.capabilityEvidenceRef as `ev:${string}`)) throw new Error("VNEXT_TYPED_API_OPERATION_NOT_ADMITTED");
}

function denied(code: Exclude<MutationAdmissionCode, "ADMITTED">): MutationAdmissionDecision { return Object.freeze({ allowed: false, code }); }
function date(value: string) { const result = new Date(value); if (Number.isNaN(result.getTime())) throw new Error("MUTATION_ADMISSION_TIME_INVALID"); return result; }
function canonicalOrigin(value: string) { try { const url = new URL(value); return url.protocol === "https:" && !url.username && !url.password && url.pathname === "/" && !url.search && !url.hash ? url.origin.toLowerCase() : ""; } catch { return ""; } }
export function mutationSettlementReceiptRef(mutationIntentRef: string, factKind: string) {
  return `settlement:${digest(`${mutationIntentRef}:${factKind}`)}`;
}
export function mutationReconciliationReceiptRef(mutationIntentRef: string, outcome: string) {
  return `reconcile:${digest(`${mutationIntentRef}:${outcome}`)}`;
}
function digest(value: string) { return createHash("sha256").update(value).digest("hex"); }
function legacyReceiptDigest(value: unknown) { return createHash("sha256").update(legacyStable(value)).digest("hex").slice(0, 48); }
function legacyStable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(legacyStable).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)).map(([key, child]) => `${JSON.stringify(key)}:${legacyStable(child)}`).join(",")}}`;
  return JSON.stringify(value);
}

export function canonicalStructuredPageStateHashes(state: StructuredPageState): StructuredPageState["hashes"] {
  const { hashes, ...body } = state;
  return computeStructuredPageStateHashes(body, hashes.familyFingerprint);
}

function strictPersistedStructuredPageState(payload: unknown): StructuredPageState {
  let state: StructuredPageState;
  try {
    state = parseCanonicalStructuredPageState(payload);
  } catch {
    throw new Error("CURRENT_DISPATCH_EVIDENCE_MISMATCH");
  }
  return state;
}

type CurrentMutationSite = Readonly<{
  id: string;
  domain: string;
  url: string;
  status: string;
  automationAllowed: boolean;
  requiresCaptcha: boolean;
  requiresProxy: boolean;
  disabledUntil: Date | null;
  permissionSource: string | null;
}>;

function currentSitePolicyFailure(site: CurrentMutationSite | null, state: StructuredPageState, now: Date): boolean {
  if (!site || site.id !== state.site.siteId || canonicalSiteHost(site.domain) !== state.site.canonicalHost) return true;
  try {
    const url = new URL(site.url);
    if (url.protocol !== "https:" || url.username || url.password || url.port
      || canonicalSiteHost(url.hostname) !== state.site.canonicalHost) return true;
  } catch {
    return true;
  }
  return false;
}

function trustedInstant(value: Date): Date {
  if (!(value instanceof Date) || !Number.isFinite(value.getTime())) throw new Error("MUTATION_ADMISSION_TIME_INVALID");
  return new Date(value.getTime());
}

function canonicalSiteHost(value: string) {
  return value.trim().toLowerCase().replace(/\.$/u, "").replace(/^www\./u, "");
}

function currentTargetRef(
  operation: ExecutionOperation,
  targetLinkId: string | null,
  target: { id: string; url: string; anchor: string | null; description: string | null; linkFormat: string } | null,
) {
  if (operation !== "PLACEMENT_WRITE") return null;
  if (!targetLinkId || !target || target.id !== targetLinkId) throw new Error("MUTATION_TARGET_SCOPE_INVALID");
  return buildTargetLinkRef(target);
}

export function buildTargetLinkRef(
  target: { id: string; url: string; anchor: string | null; description: string | null; linkFormat: string },
) {
  let url: URL;
  try { url = new URL(target.url); } catch { throw new Error("MUTATION_TARGET_SCOPE_INVALID"); }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) throw new Error("MUTATION_TARGET_SCOPE_INVALID");
  const snapshot = {
    id: target.id,
    url: url.href,
    anchor: target.anchor,
    description: target.description,
    linkFormat: target.linkFormat,
  };
  return `target-link:${target.id}:${digest(JSON.stringify(snapshot))}`;
}
