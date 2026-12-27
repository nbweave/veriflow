import { assertAccountProofSubject } from "./platform-account-proof";
import { parseDomainBatchPlan } from "../projects/project-domain-batch";
import { createHash, randomUUID } from "node:crypto";
import { BadRequestException, ConflictException, Injectable, NotFoundException, Optional } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { Prisma } from "@prisma/client";
import { QueueService } from "../common/queue.service";
import { AuditRequestContext } from "../common/audit-request-context";
import { buildWriterStamp } from "../common/m1-writer-ownership";
import { WorkerRuntimeReadinessService } from "../common/worker-runtime-readiness.service";
import { PrismaService } from "../prisma/prisma.service";
import { FULFILLMENT_ATTEMPT_LEASE_MS, MAX_FULFILLMENT_ATTEMPT_AGE_MS, MAX_TOTAL_ATTEMPTS_PER_DOMAIN, pendingPublicVerificationDeadlineTx, recordedMaxTotalAttempts, PrismaPlacementFulfillmentRepository, type PublicVerificationCorrectiveRecoveryFence } from "./platform-placement-fulfillment-durable";
import { ACCOUNT_RECOVERY_AUTHORITY_EXCLUSIVE, parseAccountRecoveryMarker, type AccountRecoveryMarker, type PlacementIntentRef } from "./platform-placement-fulfillment";
import { PlatformRunService, VNEXT_CONVEYOR_RUN_POLICY_VERSION } from "./platform-run.service";
import { PlatformFlagsService } from "./platform-flags";
import { AdapterResolverService, type ConveyorExecutionRoute } from "./platform-resolver";
import { isRecoverableSubmittedBrowserCredential, isTypedApiCredentialLineage, type VNextCredentialAccessKind } from "./platform-credential-access";
import { freezeShadow100Manifest, type ShadowCandidate, type ShadowManifest } from "./platform-m3-shadow";
import { validateFrozenAdapterFactoryBatch, type FrozenAdapterFactoryBatch } from "./platform-adapter-factory-batch";
import { executionScopeContract, isConveyorRetryableOutcome, isConveyorSuccessOutcome, normalizeExecutionScope as normalizeCanonicalExecutionScope, type PlacementConveyorOutcome, type PlacementConveyorRoute, type PlacementExecutionFence, type PlatformExecutionScope } from "./platform-conveyor-contract";
import { parseProjectRouteCostForecast, type ProjectRouteCostForecast } from "./platform-provider-cost";
import { assertVnextExecutionOwnerAvailable } from "./platform-execution-owner";
import { normalizeApprovedPlacementMaterialization, type ApprovedPlacementMaterialization } from "./platform-approved-placement";
import { projectPipelineFailure } from "./platform-pipeline-failure";
import { VNEXT_LOGIN_PROOF_APPROVAL_STAGE, VNEXT_LOGIN_PROOF_ROUTE_REASON } from "./platform-vnext-login-proof-adapter";
import { parseLoginEmailConfirmationCapability, type LoginEmailConfirmationCapability } from "@veriflow/shared";
import { consumeReauthorizationTx, matchingReauthorization, recoveryLoginUsed, type ReauthorizationAdmission } from "./account-recovery-reauthorization";
import { consumeActivationTx, matchingActivation, type ActivationAdmission } from "./account-activation-authorization";
export { PLACEMENT_CONVEYOR_OUTCOMES, type PlacementConveyorOutcome, type PlacementConveyorRoute } from "./platform-conveyor-contract";
export { assertVnextExecutionOwnerAvailable } from "./platform-execution-owner";
export type PlacementConveyorControl = "STOP" | "RESUME" | "RETRY_FAILED";
export type AdapterFactoryDomainOutcome = "VERIFIED_PUBLIC" | "ACCOUNT_PROVEN_ONLY" | "REGISTRATION_ONLY" | "ADAPTER_CANDIDATE_READY" | "POLICY_BLOCKED" | "UNSUPPORTED" | "SITE_BROKEN" | "ADAPTER_RESEARCH_FAILED" | "PROCESSING";
const MAX_CAPTCHA_SOLVES_PER_DOMAIN = 5;

export interface SubmitPlacementConveyorInput {
  domains: string[] | string;
  targetLinkId: string;
  perDomainAiBudgetUsd?: number;
  globalAiBudgetUsd?: number;
  maxRegistrationSubmissions?: number;
  /** Optional hard cap on the TOTAL number of attempts per input domain on this conveyor, including every
   *  automatically created successor. Absent means unchanged behaviour: the transient-retry path keeps its own
   *  PROJECT_CONVEYOR_TRANSIENT_RETRY_MAX_ATTEMPTS bound. Present means no attempt beyond the cap is ever created. */
  maxTotalAttemptsPerDomain?: number;
  maxCaptchaSolves?: number;
  captchaHydrationRequestFingerprint?: string;
  executionScope?: AgentExecutionScope;
  existingAccounts?: ExistingAccountPlacementInput[];
  allowedEffects?: "LIVE" | "READONLY";
  shadowCandidates?: ShadowCandidate[];
  adapterFactoryManifest?: FrozenAdapterFactoryBatch;
  routeFence?: PlacementConveyorRouteFence;
  approvedPlacement?: ApprovedPlacementMaterialization;
  /** Root2734: the optional login e-mail confirmation capability of ONE fenced, project-owned ACCOUNT_PROOF of exactly
   * its bound credential; persisted verbatim as policy.loginEmailConfirmation. Absent: the policy is unchanged. */
  loginEmailConfirmation?: unknown;
  /** Visible marker of an explicit submitted-account recovery: the run proves
   * that one account and stops before any placement. */
  accountRecovery?: AccountRecoveryMarker;
  /** Replay identity of one explicit recovery request; stored only when given. */
  accountRecoveryRequestKey?: string;
  /** K4 (A1-F1): opaque projectAccountRefs of unresolved registration predecessors acknowledged by an explicit ceiling-1
   * canary start while unresolvedSubmittedRegistrationCount(site) > 0; omitted on every other run so policy and intentHash
   * stay byte-identical to main. */
  acknowledgedRegistrationPredecessors?: ReadonlyArray<string>;
}

export type PlacementConveyorRouteFence = Readonly<{
  requiredRoute: "KNOWN";
  /** VNEXT_LOGIN_PROOF_ADAPTER_READY only under ACCOUNT_PROOF (Root1780 LOGIN_PROOF_ONLY). */
  requiredReasonCode: "VNEXT_SEMANTIC_ADAPTER_READY" | typeof VNEXT_LOGIN_PROOF_ROUTE_REASON;
  adapterVersionId: string;
  accountRouteKind: "ACCOUNTLESS" | "EXISTING_CREDENTIAL" | "FRESH_REGISTRATION";
  executorKind: "BOUNDED_ADAPTIVE_AGENT";
}> | Readonly<{
  requiredRoute: "UNKNOWN";
  requiredReasonCode: "VNEXT_CANDIDATE_READY";
  candidateId: string;
  candidateRef: string;
  candidateHash: string;
  executorKind: "BOUNDED_ADAPTIVE_AGENT";
}>;

export interface ExistingAccountPlacementInput {
  domain: string;
  credentialId: string;
  credentialAccessKind?: VNextCredentialAccessKind;
  loginEntrypoint?: string;
  loginIdentifierRef?: "EMAIL" | "USERNAME";
  placementHint: AgentPlacementHint;
}

export interface ControlPlacementConveyorInput {
  action: PlacementConveyorControl;
  domains?: string[];
  reason?: string;
}

export type ProjectConveyorOwnership = Readonly<{
  projectRunId: string;
  slot: number;
}>;

type ConveyorControlAuditInput = { actorId: string; reason?: string; selectedDomains: string[] };

const CONCURRENCY = 1;
const LEASE_MS = FULFILLMENT_ATTEMPT_LEASE_MS;
const POLICY_VERSION = VNEXT_CONVEYOR_RUN_POLICY_VERSION;
const DEFAULT_GLOBAL_AI_BUDGET_USD = 0.26;
const CONVEYOR_WRITER = buildWriterStamp("platform-conveyor-service");
type AgentExecutionScope = PlatformExecutionScope;
type AccountLineage = "SAME_ACCOUNT_PROVEN" | "ACCOUNT_LINEAGE_COMPATIBLE" | "ACCOUNT_LINEAGE_UNKNOWN" | "ACCOUNT_LINEAGE_MISMATCH";
type AgentPlacementHint = {
  preferredEditUrl?: string;
  websiteFieldHint?: string;
  saveControlHint?: string;
  expectedPublicProfileUrl?: string;
  expectedPublicProfilePattern?: string;
  historicalEvidenceRef: string;
  accountLineage: AccountLineage;
  allowCurrentDiscovery?: boolean;
  groupActionHistory?: "GROUP_ACTION_NO_EFFECT";
};
type NormalizedExistingAccount = { credentialId: string; credentialAccessKind?: VNextCredentialAccessKind; loginEntrypoint?: string; loginIdentifierRef: "EMAIL" | "USERNAME"; placementHint: AgentPlacementHint };

export class PlatformConveyorService {
  constructor(
    private readonly repository: PlatformConveyorRepository,
    private readonly runs: PlatformRunService,
    private readonly queue: QueueService,
    private readonly flags: PlatformFlagsService,
    private readonly resolver: AdapterResolverService,
    private readonly fulfillments: PrismaPlacementFulfillmentRepository,
    private readonly workerRuntime: WorkerRuntimeReadinessService,
    private readonly config?: ConfigService,
  ) {}

  recoverReadOnlyReconciliation(runId: string, reason: string, actorId: string) {
    return this.fulfillments.reauthorizeReadOnlyReconciliation(runId, actorId, reason);
  }

  recoverReadOnlyPublicVerification(runId: string, reason: string, actorId: string, correctiveFence?: PublicVerificationCorrectiveRecoveryFence) {
    return this.fulfillments.reauthorizeReadOnlyPublicVerification(runId, actorId, reason, correctiveFence);
  }

  reconcileVerifiedReplayCertification(runId: string, reason: string, actorId: string) {
    return this.fulfillments.reconcileVerifiedReplayCertification(runId, actorId, reason);
  }

  startSupervisedBrowserHandoff(runId: string, reason: string, actorId: string) {
    return this.fulfillments.startSupervisedBrowserHandoff(runId, actorId, reason);
  }

  completeSupervisedBrowserHandoff(runId: string, publicUrl: string, reason: string, actorId: string) {
    return this.fulfillments.completeSupervisedBrowserHandoff(runId, actorId, publicUrl, reason);
  }

  cancelSupervisedBrowserHandoff(runId: string, reason: string, actorId: string) {
    return this.fulfillments.cancelSupervisedBrowserHandoff(runId, actorId, reason);
  }

  async assertProjectLiveAdmissionReady(exactAuthority = false) {
    this.flags.assertPipelineEnabled();
    if (exactAuthority && !this.flags.enabled("VNEXT_EXACT_AUTHORITY_EXECUTION_ENABLED")) {
      throw new ConflictException("VNEXT_EXACT_AUTHORITY_EXECUTION_DISABLED");
    }
    if (!this.flags.enabled("BROWSER_EXECUTION_ENABLED")) {
      throw new ConflictException("CANONICAL_BROWSER_EXECUTION_DISABLED");
    }
    const runtime = exactAuthority
      ? await this.workerRuntime.inspectExactAuthority()
      : await this.workerRuntime.inspect();
    if (!runtime.ready) {
      throw new ConflictException(`CANONICAL_BROWSER_RUNTIME_NOT_READY:${runtime.blockers.join(",") || "UNKNOWN"}`);
    }
    return runtime;
  }

  async admitPreparedProjectRun(projectRunId: string, conveyorIds: string[], actorId?: string) {
    return this.repository.admitPreparedProjectRun(
      requiredId(projectRunId, "projectRunId"),
      conveyorIds.map((id) => requiredId(id, "conveyorId")),
      actorId,
    );
  }

  async submitOperatorCanary(
    input: SubmitPlacementConveyorInput,
    idempotencyKey: string | undefined,
    actorId?: string,
  ) {
    if (input.allowedEffects === "READONLY") {
      const executionScope = input.executionScope ?? "ANONYMOUS_READONLY_RESEARCH";
      if (input.shadowCandidates === undefined && (
        executionScope !== "ANONYMOUS_READONLY_RESEARCH"
        || input.domains?.length !== 1
        || input.existingAccounts?.length
        || input.routeFence !== undefined
        || input.adapterFactoryManifest !== undefined
        || (input.maxRegistrationSubmissions ?? 0) !== 0
        || (input.maxCaptchaSolves ?? 0) !== 0
        || (input.perDomainAiBudgetUsd ?? .26) > .26
        || (input.globalAiBudgetUsd ?? .26) > .26
      )) throw new BadRequestException("READONLY_OPERATOR_START_REQUIRES_EXACT_BOUNDED_RESEARCH_ENVELOPE");
      return this.submitCanonical({ ...input, executionScope }, idempotencyKey, actorId);
    }
    throw new BadRequestException("LIVE_OPERATOR_START_RETIRED_USE_PROJECTS");
  }

  async submitProject(
    input: SubmitPlacementConveyorInput,
    idempotencyKey: string,
    actorId: string | undefined,
    projectOwnership: ProjectConveyorOwnership,
    providerCostForecast: ProjectRouteCostForecast,
  ) {
    return this.submitCanonical(input, idempotencyKey, actorId, projectOwnership, providerCostForecast);
  }

  private async submitCanonical(
    input: SubmitPlacementConveyorInput,
    idempotencyKey: string | undefined,
    actorId?: string,
    projectOwnership?: ProjectConveyorOwnership,
    rawProviderCostForecast?: ProjectRouteCostForecast,
  ) {
    this.flags.assertPipelineEnabled();
    const executionScope = normalizeExecutionScope(input.executionScope);
    const rawFenceReason = input.routeFence && typeof input.routeFence === "object" && !Array.isArray(input.routeFence)
      ? (input.routeFence as Record<string, unknown>).requiredReasonCode
      : undefined;
    if ((input.accountRecovery !== undefined || input.accountRecoveryRequestKey !== undefined) && (
      input.loginEmailConfirmation !== undefined
      || input.acknowledgedRegistrationPredecessors !== undefined
      || executionScope === "ACCOUNT_PROOF"
      || rawFenceReason === VNEXT_LOGIN_PROOF_ROUTE_REASON
    )) {
      throw new BadRequestException(ACCOUNT_RECOVERY_AUTHORITY_EXCLUSIVE);
    }
    const existingAccountRun = Boolean(input.existingAccounts?.length);
    const scope = executionScopeContract(executionScope);
    const allowedEffects = input.allowedEffects === "READONLY" ? "READONLY" : "LIVE";
    const shadowManifest = allowedEffects === "READONLY" && input.shadowCandidates !== undefined ? freezeShadow100Manifest(input.shadowCandidates) : null;
    const adapterFactoryManifest = input.adapterFactoryManifest ? validateFrozenAdapterFactoryBatch(input.adapterFactoryManifest) : null;
    if (allowedEffects === "LIVE" && input.shadowCandidates !== undefined) throw new BadRequestException("shadowCandidates require READONLY allowedEffects");
    if (allowedEffects === "READONLY" && input.existingAccounts?.length) throw new BadRequestException("READONLY shadow must not bind credentials");
    if (adapterFactoryManifest && (allowedEffects !== "LIVE" || shadowManifest || executionScope !== "FULL_FLOW" || adapterFactoryManifest.budget.modelRequestCeilingUsd !== .26)) throw new BadRequestException("adapterFactoryManifest requires LIVE FULL_FLOW with the canonical model request ceiling");
    const [minimumDomains, maximumDomains] = shadowManifest
      ? [100, 100]
      : [existingAccountRun ? scope.existingAccountMinimumDomains : scope.minimumDomains, scope.maximumDomains];
    const requestedDomains = shadowManifest ? shadowManifest.entries.map((entry) => entry.domain) : adapterFactoryManifest ? adapterFactoryManifest.entries.map((entry) => entry.domain) : input.domains;
    const domains = normalizeConveyorDomains(requestedDomains, minimumDomains, maximumDomains, executionScope);
    if (adapterFactoryManifest) {
      const requested = normalizeConveyorDomains(input.domains, 10, 10, executionScope);
      if (domains.join("\n") !== requested.join("\n") || input.targetLinkId.trim() !== adapterFactoryManifest.targetLinkId) throw new BadRequestException("adapterFactoryManifest does not match domains/targetLinkId");
    }
    const key = normalizeIdempotencyKey(idempotencyKey);
    const ownership = normalizeProjectOwnership(projectOwnership);
    if (ownership && domains.length !== 1) throw new BadRequestException("Project conveyor slots require exactly one domain");
    const routeFence = normalizeRouteFence(input.routeFence, { allowedEffects, executionScope, ownership, domainCount: domains.length });
    if (allowedEffects === "LIVE") await this.assertProjectLiveAdmissionReady(Boolean(routeFence));
    const existingAccountsByDomain = normalizeExistingAccounts(input.existingAccounts, domains, executionScope, routeFence?.requiredRoute === "UNKNOWN");
    const approvedPlacement = approvedPlacementInput(input.approvedPlacement, { domain: domains[0]! });
    if (approvedPlacement && (!ownership || domains.length !== 1 || allowedEffects !== "LIVE" || executionScope !== "FULL_FLOW")) {
      throw new BadRequestException("APPROVED_PLACEMENT_REQUIRES_PROJECT_LIVE_FULL_FLOW");
    }
    if (ownership && allowedEffects === "LIVE" && executionScope === "FULL_FLOW" && !routeFence) {
      throw new BadRequestException("PROJECT_LIVE_ROUTE_FENCE_REQUIRED");
    }
    if ((input.accountRecovery !== undefined || input.accountRecoveryRequestKey !== undefined) && (
      input.loginEmailConfirmation !== undefined
      || input.acknowledgedRegistrationPredecessors !== undefined
      || executionScope === "ACCOUNT_PROOF"
      || (routeFence?.requiredRoute === "KNOWN" && routeFence.requiredReasonCode === VNEXT_LOGIN_PROOF_ROUTE_REASON)
    )) {
      throw new BadRequestException(ACCOUNT_RECOVERY_AUTHORITY_EXCLUSIVE);
    }
    const accountRecovery = normalizeAccountRecovery(input, { ownership, allowedEffects, executionScope, routeFence, existingAccountsByDomain, approvedPlacement });
    const accountRecoveryRequestKey = input.accountRecoveryRequestKey === undefined ? null : accountRecovery ? normalizeIdempotencyKey(input.accountRecoveryRequestKey) : null;
    if (input.accountRecoveryRequestKey !== undefined && !accountRecovery) throw new BadRequestException("ACCOUNT_RECOVERY_ENVELOPE_INVALID");
    // Root1425 login-only proof = ACCOUNT_PROOF fenced to a KNOWN EXISTING_CREDENTIAL route (normalizeRouteFence admits no
    // other ACCOUNT_PROOF fence): one project-owned run of exactly one bound browser account. An unfenced ACCOUNT_PROOF keeps
    // its prior contract.
    if (executionScope === "ACCOUNT_PROOF" && routeFence && (!ownership || allowedEffects !== "LIVE" || input.maxCaptchaSolves !== 0
      || Object.keys(existingAccountsByDomain).length !== 1 || Object.values(existingAccountsByDomain)[0]!.credentialAccessKind === "TYPED_API_TOKEN")) {
      throw new BadRequestException("ACCOUNT_PROOF_REQUIRES_PROJECT_EXISTING_CREDENTIAL");
    }
    const loginEmailConfirmation = input.loginEmailConfirmation === undefined ? null
      : loginEmailConfirmationForScope(input.loginEmailConfirmation, { executionScope, allowedEffects, ownership, routeFence, domains, existingAccountsByDomain });
    const providerCostForecast = rawProviderCostForecast ? parseProjectRouteCostForecast(rawProviderCostForecast) : null;
    if (ownership && (!providerCostForecast || providerCostForecast.status !== "READY" || providerCostForecast.safeMaximumUsd === null)) throw new BadRequestException("PROJECT_PROVIDER_COST_FORECAST_REQUIRED");
    if (!ownership && rawProviderCostForecast !== undefined) throw new BadRequestException("PROJECT_PROVIDER_COST_FORECAST_SCOPE_INVALID");
    if (routeFence?.requiredRoute === "KNOWN" && ((routeFence.accountRouteKind === "EXISTING_CREDENTIAL") !== (Object.keys(existingAccountsByDomain).length === 1))) {
      throw new BadRequestException("KNOWN_ROUTE_ACCOUNT_BINDING_MISMATCH");
    }
    if (adapterFactoryManifest && input.perDomainAiBudgetUsd !== undefined && input.perDomainAiBudgetUsd !== adapterFactoryManifest.budget.perDomainAiBudgetUsd) throw new BadRequestException("perDomainAiBudgetUsd conflicts with adapterFactoryManifest");
    if (adapterFactoryManifest && input.globalAiBudgetUsd !== undefined && input.globalAiBudgetUsd !== adapterFactoryManifest.budget.globalAiBudgetUsd) throw new BadRequestException("globalAiBudgetUsd conflicts with adapterFactoryManifest");
    const budgetMaxUsd = adapterFactoryManifest?.budget.perDomainAiBudgetUsd ?? boundedNumber(input.perDomainAiBudgetUsd, 1.15, .01, 1.15, "perDomainAiBudgetUsd");
    const globalAiBudgetUsd = adapterFactoryManifest?.budget.globalAiBudgetUsd ?? boundedNumber(input.globalAiBudgetUsd, DEFAULT_GLOBAL_AI_BUDGET_USD, .01, 1.25, "globalAiBudgetUsd");
    const expectedKnownRegistrationSubmissions = routeFence?.requiredRoute === "KNOWN" ? routeFence.accountRouteKind === "FRESH_REGISTRATION" ? 1 : 0 : null;
    const maxRegistrationSubmissions = allowedEffects === "READONLY"
      ? 0
      : expectedKnownRegistrationSubmissions !== null
        ? boundedInteger(input.maxRegistrationSubmissions, expectedKnownRegistrationSubmissions, expectedKnownRegistrationSubmissions, expectedKnownRegistrationSubmissions, "maxRegistrationSubmissions")
        : existingAccountRun
          ? boundedInteger(input.maxRegistrationSubmissions, 0, 0, 0, "maxRegistrationSubmissions")
          : boundedInteger(input.maxRegistrationSubmissions, 1, 0, 1, "maxRegistrationSubmissions");
    const maxCaptchaSolves = allowedEffects === "READONLY" ? 0 : boundedInteger(input.maxCaptchaSolves, 1, 0, MAX_CAPTCHA_SOLVES_PER_DOMAIN, "maxCaptchaSolves");
    if (accountRecovery && (maxRegistrationSubmissions !== 0 || maxCaptchaSolves !== 0)) throw new BadRequestException("ACCOUNT_RECOVERY_REQUIRES_ZERO_REGISTRATION_AND_CAPTCHA");
    const acknowledgedRegistrationPredecessors = input.acknowledgedRegistrationPredecessors === undefined
      ? null
      : acknowledgedRegistrationPredecessorsForScope(input.acknowledgedRegistrationPredecessors, {
        executionScope,
        allowedEffects,
        ownership,
        routeFence,
        domains,
        existingAccountsByDomain,
        maxRegistrationSubmissions,
        accountRecovery,
        accountRecoveryRequestKey,
        loginEmailConfirmation,
      });
    // Optional and absent by default, so an unset cap leaves both the policy shape and the intent hash byte-identical to
    // what this build produced before the field existed. That is what keeps old idempotency keys resolvable.
    const maxTotalAttemptsPerDomain = input.maxTotalAttemptsPerDomain === undefined || input.maxTotalAttemptsPerDomain === null
      ? null
      : boundedInteger(input.maxTotalAttemptsPerDomain, 1, 1, MAX_TOTAL_ATTEMPTS_PER_DOMAIN, "maxTotalAttemptsPerDomain");
    const captchaHydrationRequestFingerprint = input.captchaHydrationRequestFingerprint === undefined ? null : input.captchaHydrationRequestFingerprint;
    if (captchaHydrationRequestFingerprint !== null && (allowedEffects !== "LIVE" || maxCaptchaSolves < 1 || routeFence?.requiredRoute !== "UNKNOWN"
      || !/^hr_post_same_xhr_small_[a-f0-9]{64}_proof_[a-f0-9]{64}$/u.test(captchaHydrationRequestFingerprint))) throw new BadRequestException("CAPTCHA_HYDRATION_AUTHORITY_INVALID");
    if (providerCostForecast && providerCostForecast.safeMaximumUsd! > Math.min(budgetMaxUsd, globalAiBudgetUsd)) throw new BadRequestException("PROJECT_PROVIDER_COST_EXCEEDS_BUDGET");
    const intentHash = hash({ domains, targetLinkId: requiredId(input.targetLinkId, "targetLinkId"), budgetMaxUsd, globalAiBudgetUsd, maxRegistrationSubmissions, maxCaptchaSolves,
      ...(maxTotalAttemptsPerDomain !== null ? { maxTotalAttemptsPerDomain } : {}), captchaHydrationRequestFingerprint, executionScope, existingAccountsByDomain, allowedEffects, shadowManifestHash: shadowManifest?.manifestHash ?? null, adapterFactoryManifestHash: adapterFactoryManifest?.manifestHash ?? null, projectOwnership: ownership, providerCostForecast, approvedPlacement, ...(routeFence ? { routeFence } : {}), ...(loginEmailConfirmation ? { loginEmailConfirmation } : {}), ...(accountRecovery ? { accountRecovery } : {}), ...(accountRecoveryRequestKey ? { accountRecoveryRequestKey } : {}), ...(acknowledgedRegistrationPredecessors ? { acknowledgedRegistrationPredecessors } : {}) });
    const conveyorId = await this.repository.createOrGet({
      idempotencyKey: key,
      intentHash,
      domains,
      targetLinkId: input.targetLinkId.trim(),
      actorId,
      budgetMaxUsd,
      globalAiBudgetUsd,
      maxRegistrationSubmissions,
      maxTotalAttemptsPerDomain,
      maxCaptchaSolves,
      captchaHydrationRequestFingerprint,
      executionScope,
      existingAccountsByDomain,
      allowedEffects,
      shadowManifest,
      adapterFactoryManifest,
      projectOwnership: ownership,
      routeFence,
      providerCostForecast,
      approvedPlacement,
      ...(loginEmailConfirmation ? { loginEmailConfirmation } : {}),
      ...(accountRecovery ? { accountRecovery } : {}),
      ...(accountRecoveryRequestKey ? { accountRecoveryRequestKey } : {}),
      ...(acknowledgedRegistrationPredecessors ? { acknowledgedRegistrationPredecessors } : {}),
    });
    if (!ownership) await this.scheduleNext(conveyorId);
    return this.inspect(conveyorId);
  }

  inspect(conveyorId: string) { return this.repository.inspect(requiredId(conveyorId, "conveyorId")); }

  async control(conveyorId: string, input: ControlPlacementConveyorInput, actorId: string) {
    this.flags.assertPipelineEnabled();
    const id = requiredId(conveyorId, "conveyorId");
    const audit = { actorId: requiredId(actorId, "actorId"), reason: normalizeControlReason(input.reason), selectedDomains: [] as string[] };
    if (!(["STOP", "RESUME", "RETRY_FAILED"] as const).includes(input.action)) throw new BadRequestException("action must be STOP, RESUME, or RETRY_FAILED");
    if (input.action !== "STOP") {
      const current = await this.repository.inspect(id);
      if (!current.projectRunId && current.policy.allowedEffects !== "READONLY") {
        throw new ConflictException("OWNERLESS_LIVE_CONVEYOR_RETIRED");
      }
      if (current.policy.allowedEffects !== "READONLY") {
        await this.assertProjectLiveAdmissionReady(Boolean(current.policy.routeFence));
      }
    }
    if (input.action === "STOP") await this.repository.stop(id, audit);
    if (input.action === "RESUME") await this.repository.resume(id, audit);
    if (input.action === "RETRY_FAILED") {
      const selectedDomains = input.domains?.length ? normalizeConveyorDomains(input.domains, 1) : undefined;
      await this.repository.retryFailed(id, selectedDomains, { ...audit, selectedDomains: selectedDomains ?? [] });
    }
    if (input.action !== "STOP") await this.scheduleNext(id);
    return this.inspect(id);
  }

  /** Internal BullMQ entry point. The expected attempt prevents a delayed job
   * from consuming a newer member after stop/resume or retry. */
  async processNext(conveyorId: string, expectedAttemptId: string) {
    this.flags.assertPipelineEnabled();
    const claim = await this.repository.claim(requiredId(conveyorId, "conveyorId"), requiredId(expectedAttemptId, "attemptId"), randomUUID(), new Date(Date.now() + LEASE_MS));
    if (!claim) {
      const current = await this.repository.attemptState(expectedAttemptId);
      // A stalled BullMQ delivery may be redelivered before the API lease
      // expires. Fail the delivery so BullMQ retries after the lease instead
      // of acknowledging it and stranding a RUNNING attempt forever.
      if (current?.status === "RUNNING") throw new Error("CONVEYOR_ATTEMPT_LEASE_ACTIVE");
      if (current?.status === "PENDING") {
        const parentStatus = current.conveyor?.projectRun?.status;
        if (!parentStatus || !["completed", "stopped", "manual_review", "insufficient_sites"].includes(parentStatus)) {
          throw new Error("CONVEYOR_ATTEMPT_NOT_CLAIMED");
        }
      }
      return { conveyorId, attemptId: expectedAttemptId, state: "not_claimed" };
    }
    if (claim.state === "terminal") {
      await this.scheduleNext(conveyorId);
      return { conveyorId, attemptId: expectedAttemptId, state: "already_terminal", outcome: claim.outcome };
    }
    const fence = { leaseOwner: claim.leaseOwner, leaseGeneration: claim.leaseGeneration } satisfies PlacementExecutionFence;
    if (claim.allowedEffects === "LIVE") {
      try {
        await this.assertProjectLiveAdmissionReady(Boolean(claim.routeFence));
      } catch (error) {
        const blocker = safeAdmissionBlocker(error);
        if (isRuntimePauseBlocker(blocker)) {
          await this.repository.deferForRuntimePause(claim.id, blocker, fence);
          return { conveyorId, attemptId: claim.id, state: "runtime_paused", outcome: null, blockerCode: blocker };
        }
        await this.repository.terminalizeWithoutRun(claim.id, "INTERNAL_ERROR", blocker, fence);
        return { conveyorId, attemptId: claim.id, state: "terminal", outcome: "INTERNAL_ERROR", blockerCode: blocker };
      }
    }
    let runId = claim.platformRunId;
    let fulfillmentHandoffStarted = false;
    try {
      if (claim.existingAccount) {
          // Exact credential/site ownership is the first executable-lane
          // preflight. It cannot fall back to fresh registration.
        // Only an explicit recovery of exactly this credential or the bound ACCOUNT_PROOF login-only proof may log in an unconfirmed, actually submitted account.
        await this.repository.preflightExistingAccount({ attemptId: claim.id, siteId: claim.site!.id, domain: claim.domain, targetLinkId: claim.targetLinkId, budgetMaxUsd: claim.budgetMaxUsd, account: claim.existingAccount, allowSubmittedLoginRecovery: claim.accountRecovery?.credentialId === claim.existingAccount.credentialId, submittedLoginProof: claim.executionScope === "ACCOUNT_PROOF" && claim.allowedEffects === "LIVE" && claim.routeFence?.requiredRoute === "KNOWN" && claim.routeFence.accountRouteKind === "EXISTING_CREDENTIAL" });
      }
      // Root1780: only the ACCOUNT_PROOF claim of a LOGIN_PROOF_ONLY fence passes its bound credential to the resolver.
      const loginProofClaim = claim.executionScope === "ACCOUNT_PROOF" && claim.allowedEffects === "LIVE"
        && claim.routeFence?.requiredReasonCode === VNEXT_LOGIN_PROOF_ROUTE_REASON && Boolean(claim.existingAccount);
      const resolvedRoute = await this.resolver.resolveConveyorRoute({ domain: claim.domain, siteId: claim.site!.id, entityId: claim.targetLinkId, automationAllowed: true, humanGates: [], existingAccountReady: Boolean(claim.existingAccount), existingCredentialAccessKind: claim.existingAccount?.credentialAccessKind,
        ...(loginProofClaim ? { loginProofCredentialId: claim.existingAccount!.credentialId } : {}) });
      const selectedRoute = applyCandidateCanaryRouteFence(resolvedRoute, claim.routeFence);
      await this.repository.recordRoute(claim.id, selectedRoute, fence);
      if (!routeSatisfiesFence(selectedRoute, claim.routeFence)) {
        await this.repository.terminalizeWithoutRun(claim.id, "UNSUPPORTED", "CANARY_ROUTE_FENCE_MISMATCH", fence);
      } else if (claim.allowedEffects === "LIVE" && !isApprovedLiveVNextRoute(selectedRoute, loginProofClaim)) {
        await this.repository.terminalizeWithoutRun(claim.id, "UNSUPPORTED", "LIVE_APPROVED_EXACT_ROUTE_REQUIRED", fence);
      } else if (loginProofClaim && !await this.repository.consumeLoginProofApproval(claim.id, selectedRoute, claim.site!.id, claim.existingAccount!.credentialId)) {
        // One-shot: the approval is consumed by exactly one claimed attempt before any run exists.
        await this.repository.terminalizeWithoutRun(claim.id, "UNSUPPORTED", "LOGIN_PROOF_APPROVAL_UNAVAILABLE", fence);
        await this.repository.terminalizeWithoutRun(claim.id, "UNSUPPORTED", "LIVE_APPROVED_EXACT_ROUTE_REQUIRED", fence);
      } else if (selectedRoute.route === "REJECTED") {
        await this.repository.terminalizeWithoutRun(claim.id, "UNSUPPORTED", selectedRoute.reasonCode, fence);
      } else {
          const run = await this.runs.createConveyorRun({
            attemptId: claim.id,
            conveyorId,
            siteId: claim.site!.id,
            candidateId: claim.candidateId ?? undefined,
            entityId: claim.targetLinkId,
            adapterVersionId: selectedRoute.route === "KNOWN" ? selectedRoute.adapterVersionId ?? undefined : undefined,
            budgetMaxUsd: claim.budgetMaxUsd
          });
          runId = run.id;
          if (loginProofClaim) await this.repository.bindLoginProofApprovalRun(selectedRoute, claim.existingAccount!.credentialId, run.id);
          await this.repository.bindRun(claim.id, run.id, fence);
          fulfillmentHandoffStarted = true;
          try {
            const fulfillmentRef = await this.fulfillments.ensure(run.intentId as PlacementIntentRef);
            return { conveyorId, attemptId: claim.id, state: "fulfillment_queued", outcome: null, blockerCode: null, fulfillmentRef };
          } catch (error) {
            const blockerCode = safeBlocker(error);
            return { conveyorId, attemptId: claim.id, state: "fulfillment_reconciliation_required", outcome: null, blockerCode, fulfillmentRef: null };
          }
      }
    } catch (error) {
      // Once the opaque work boundary is durably marked, an infrastructure
      // error is not evidence of a business failure. Leave the attempt RUNNING
      // for receipt/reconciliation and never start the next domain.
      if (fulfillmentHandoffStarted) throw error;
      const blocker = safeBlocker(error);
      if (runId) {
        const run = await this.runs.getRun(runId);
        if (run && !run.finishedAt) {
          await this.runs.recordBusinessOutcome({
            id: run.id,
            expectedVersion: run.version,
            payload: syntheticFailure(blocker, claim.executionScope, fence)
          }).catch(() => this.repository.terminalizeWithoutRun(claim.id, "INTERNAL_ERROR", blocker, fence));
        }
      } else {
        await this.repository.terminalizeWithoutRun(claim.id, "INTERNAL_ERROR", blocker, fence);
      }
    }

    await this.scheduleNext(conveyorId);
    const current = await this.repository.attemptState(claim.id);
    return { conveyorId, attemptId: claim.id, state: current?.status.toLowerCase() ?? "missing", outcome: current?.outcome ?? null, blockerCode: current?.blockerCode ?? null };
  }

  async recoverDeliveries(limit = 100) {
    const ids = await this.repository.recoverableConveyorIds(limit);
    let scheduled = 0;
    for (const id of ids) scheduled += await this.scheduleNext(id);
    return scheduled;
  }

  recoverStoppedNeverStartedAttempts(limit = 200) {
    return this.repository.recoverStoppedNeverStartedAttempts(limit);
  }

  async scheduleProjectRun(projectRunId: string) {
    const ids = await this.repository.runnableProjectConveyorIds(requiredId(projectRunId, "projectRunId"));
    let scheduled = 0;
    for (const id of ids) scheduled += await this.scheduleNext(id);
    return scheduled;
  }

  private async scheduleNext(conveyorId: string) {
    const next = await this.repository.nextRunnable(conveyorId);
    if (!next) return 0;
    await this.queue.addPlacementConveyorJob(conveyorId, next.id);
    return 1;
  }
}

@Injectable()
export class PlatformConveyorRepository {
  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly auditContext?: AuditRequestContext,
    @Optional() private readonly config?: ConfigService,
  ) {}

  async recoverableConveyorIds(limit = 100) {
    const boundedLimit = Math.min(100, Math.max(1, Math.trunc(limit)));
    const rows = await this.prisma.placementConveyor.findMany({
      where: {
        OR: [
          {
            status: "RUNNING",
            OR: [
              { attempts: { some: { status: "RUNNING", leaseExpiresAt: { lte: new Date() } } } },
              {
                AND: [
                  { attempts: { some: { status: "PENDING" } } },
                  { attempts: { none: { status: "RUNNING" } } },
                ],
              },
              {
                AND: [
                  { attempts: { some: { status: "TERMINAL" } } },
                  { attempts: { none: { status: { in: ["PENDING", "RUNNING"] } } } },
                ],
              },
            ],
          },
          {
            status: "STOP_REQUESTED",
            attempts: { none: { status: "RUNNING" } },
          },
        ],
      },
      orderBy: { createdAt: "asc" },
      take: boundedLimit,
      select: { id: true },
    });
    return rows.map((row) => row.id);
  }

  async runnableProjectConveyorIds(projectRunId: string) {
    const rows = await this.prisma.placementConveyor.findMany({
      where: {
        projectRunId,
        status: "RUNNING",
        attempts: { some: { status: "PENDING" } },
      },
      orderBy: [{ projectRunSlot: "asc" }, { createdAt: "asc" }],
      select: { id: true },
    });
    return rows.map((row) => row.id);
  }

  async admitPreparedProjectRun(projectRunId: string, rawConveyorIds: string[], actorId?: string) {
    const conveyorIds = [...new Set(rawConveyorIds)].sort();
    if (!conveyorIds.length || conveyorIds.length !== rawConveyorIds.length) {
      throw new BadRequestException("PROJECT_RUN_ADMISSION_REQUIRES_EXACT_CONVEYOR_SET");
    }
    const initial = await this.prisma.projectRun.findUnique({
      where: { id: projectRunId },
      select: { projectId: true },
    });
    if (!initial) throw new NotFoundException("Project run not found");
    return this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${`project-status:${initial.projectId}`}))`);
      const run = await tx.projectRun.findUnique({
        where: { id: projectRunId },
        select: {
          id: true,
          projectId: true,
          status: true,
          executionOwner: true,
          executionAdmittedAt: true,
          domainPlan: true,
          project: { select: { status: true } },
        },
      });
      if (!run || run.projectId !== initial.projectId || run.executionOwner !== "vnext") {
        throw new ConflictException("PROJECT_RUN_VNEXT_OWNERSHIP_REQUIRED");
      }
      const plan = parseDomainBatchPlan(run.domainPlan);
      if (run.domainPlan && !plan) throw new ConflictException("DOMAIN_BATCH_PLAN_INVALID");
      if (!["queued", "running"].includes(run.status) || !["queued", "running"].includes(run.project.status)) {
        throw new ConflictException("PROJECT_RUN_NOT_EXECUTABLE");
      }
      const conveyors = await tx.placementConveyor.findMany({
        where: { projectRunId, ...(plan ? { id: { in: conveyorIds } } : {}) },
        orderBy: [{ projectRunSlot: "asc" }, { id: "asc" }],
        select: { id: true, status: true, projectRunSlot: true, targetLinkId: true, inputDomains: true },
      });
      const actualIds = conveyors.map((conveyor) => conveyor.id).sort();
      if (JSON.stringify(actualIds) !== JSON.stringify(conveyorIds)) {
        throw new ConflictException("PROJECT_RUN_ADMISSION_CONVEYOR_SET_CHANGED");
      }
      if (plan && conveyors.some((conveyor) => !plan.rows.some((row) => row.slot === conveyor.projectRunSlot && row.targetLinkId === conveyor.targetLinkId && JSON.stringify(conveyor.inputDomains) === JSON.stringify([row.domain])))) throw new ConflictException("DOMAIN_BATCH_BINDING_INVALID");
      if (run.executionAdmittedAt && (!plan || conveyors.every((conveyor) => conveyor.status !== "ADMISSION_PENDING"))) {
        if (conveyors.some((conveyor) => conveyor.status === "ADMISSION_PENDING")) {
          throw new ConflictException("PROJECT_RUN_ADMISSION_STATE_INCONSISTENT");
        }
        return { projectRunId, conveyorIds, replayed: true, admittedAt: run.executionAdmittedAt };
      }
      if (!["queued", "running"].includes(run.status) || !["queued", "running"].includes(run.project.status)) {
        throw new ConflictException("PROJECT_RUN_NOT_EXECUTABLE");
      }
      if (!plan && conveyors.some((conveyor) => conveyor.status !== "ADMISSION_PENDING")) {
        throw new ConflictException("PROJECT_RUN_ADMISSION_REQUIRES_RUNNABLE_CONVEYORS");
      }
      const admittedAt = new Date();
      const updated = await tx.placementConveyor.updateMany({
        where: { projectRunId, id: { in: conveyorIds }, status: "ADMISSION_PENDING" },
        data: { status: "RUNNING" },
      });
      if (updated.count !== conveyors.filter((conveyor) => conveyor.status === "ADMISSION_PENDING").length) {
        throw new ConflictException("PROJECT_RUN_ADMISSION_CONVEYOR_RACE");
      }
      await tx.projectRun.update({
        where: { id: projectRunId },
        data: { status: run.status, executionAdmittedAt: run.executionAdmittedAt ?? admittedAt, executionReconciledAt: null },
      });
      await tx.project.update({ where: { id: run.projectId }, data: { status: run.project.status } });
      await tx.auditEvent.create({
        data: {
          userId: actorId,
          action: "project.vnext_batch_admitted",
          entity: "project_run",
          entityId: projectRunId,
          metadata: { conveyorIds, externalWriteCreated: false },
        },
      });
      return { projectRunId, conveyorIds, replayed: false, admittedAt };
    }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted, timeout: 30_000 });
  }

  /** Read-only, fail-closed admission for the existing-account mutation path. */
  async preflightExistingAccount(input: { attemptId?: string; siteId: string; domain: string; targetLinkId: string; budgetMaxUsd: number; account: NormalizedExistingAccount; allowSubmittedLoginRecovery?: boolean; submittedLoginProof?: boolean }) {
    const now = new Date();
    const credential = await this.prisma.siteAccountCredential.findUnique({ where: { id: input.account.credentialId }, include: { site: true, emailAccount: { select: { id: true, status: true, secretRef: true, resourceLeases: { where: { status: "active", expiresAt: { gt: now } }, select: { id: true }, take: 1 }, registrationMailboxLeases: { where: { status: "active", expiresAt: { gt: now } }, select: { id: true } } } } } });
    const requiresEmail = input.account.credentialAccessKind !== "TYPED_API_TOKEN" && input.account.loginIdentifierRef !== "USERNAME";
    if (!credential || credential.siteId !== input.siteId || canonicalHost(credential.site.domain) !== canonicalHost(input.domain)) throw new Error("EXISTING_ACCOUNT_SITE_MISMATCH");
    const loginProof = input.submittedLoginProof === true;
    const submittedRecovery = (input.allowSubmittedLoginRecovery === true || loginProof)
      && input.account.credentialAccessKind !== "TYPED_API_TOKEN"
      && isRecoverableSubmittedBrowserCredential(credential, requiresEmail);
    if (loginProof) {
      if (!submittedRecovery) throw new Error("EXISTING_ACCOUNT_LOGIN_PROOF_NOT_SUBMITTED");
      await assertAccountProofSubject(this.prisma, { credentialId: credential.id, siteId: input.siteId, attemptId: input.attemptId });
    }
    if (!submittedRecovery && (credential.status !== "confirmed" || !credential.confirmedAt || !credential.secretRef)) throw new Error("EXISTING_ACCOUNT_NOT_CONFIRMED");
    if ((input.account.credentialAccessKind === "TYPED_API_TOKEN") !== isTypedApiCredentialLineage(credential)) throw new Error("EXISTING_ACCOUNT_ACCESS_KIND_MISMATCH");
    if (requiresEmail && (!credential.emailAccount || !credential.emailAccount.secretRef)) throw new Error("EXISTING_ACCOUNT_NOT_CONFIRMED");
    if (!["candidate", "active"].includes(credential.site.status) || !credential.site.automationAllowed || credential.site.disabledUntil && credential.site.disabledUntil > now) throw new Error("EXISTING_ACCOUNT_SITE_NOT_READY");
    const conflictingMailboxLease = credential.emailAccount?.registrationMailboxLeases
      .some((lease) => !submittedRecovery || lease.id !== credential.registrationLeaseId);
    if (credential.emailAccount?.resourceLeases.length || conflictingMailboxLease) throw new Error("EXISTING_ACCOUNT_RESOURCE_CONFLICT");
    const conflictingAccount = await this.prisma.platformAccount.findFirst({ where: { siteAccountCredentialId: credential.id, run: { finishedAt: null } }, select: { id: true } });
    if (conflictingAccount) throw new Error("EXISTING_ACCOUNT_ATTEMPT_CONFLICT");
    const conflictingAttempt = await this.prisma.placementConveyorAttempt.findFirst({ where: { siteId: input.siteId, status: "RUNNING", ...(input.attemptId ? { id: { not: input.attemptId } } : {}) }, select: { id: true } });
    if (conflictingAttempt) throw new Error("EXISTING_ACCOUNT_ATTEMPT_CONFLICT");
    if (!await this.prisma.targetLink.findUnique({ where: { id: input.targetLinkId }, select: { id: true } })) throw new Error("EXISTING_ACCOUNT_TARGET_MISSING");
    if (!Number.isFinite(input.budgetMaxUsd) || input.budgetMaxUsd <= 0) throw new Error("EXISTING_ACCOUNT_BUDGET_INVALID");
    return { credentialId: credential.id, siteId: credential.siteId, accountLineage: input.account.placementHint.accountLineage, historicalPublicIdentityUsable: ["SAME_ACCOUNT_PROVEN", "ACCOUNT_LINEAGE_COMPATIBLE"].includes(input.account.placementHint.accountLineage) };
  }

  async createOrGet(input: { idempotencyKey: string; intentHash: string; domains: string[]; targetLinkId: string; actorId?: string; budgetMaxUsd: number; globalAiBudgetUsd?: number; maxRegistrationSubmissions: number; maxTotalAttemptsPerDomain?: number | null; maxCaptchaSolves: number; captchaHydrationRequestFingerprint?: string | null; executionScope: AgentExecutionScope; existingAccountsByDomain: Record<string, NormalizedExistingAccount>; allowedEffects: "LIVE" | "READONLY"; shadowManifest: ShadowManifest | null; adapterFactoryManifest: FrozenAdapterFactoryBatch | null; projectOwnership: ProjectConveyorOwnership | null; routeFence: PlacementConveyorRouteFence | null; providerCostForecast: ProjectRouteCostForecast | null; approvedPlacement?: ApprovedPlacementMaterialization | null; loginEmailConfirmation?: LoginEmailConfirmationCapability; accountRecovery?: AccountRecoveryMarker; accountRecoveryRequestKey?: string; acknowledgedRegistrationPredecessors?: ReadonlyArray<string> }) {
    const existing = await this.prisma.placementConveyor.findUnique({ where: { idempotencyKey: input.idempotencyKey }, select: { id: true, policy: true } });
    if (existing) return assertSameIntent(existing, input.intentHash);
    try {
      return await this.prisma.$transaction(async (tx) => {
        const replay = await tx.placementConveyor.findUnique({ where: { idempotencyKey: input.idempotencyKey }, select: { id: true, policy: true } });
        if (replay) return assertSameIntent(replay, input.intentHash);
        const target = await tx.targetLink.findUnique({ where: { id: input.targetLinkId }, select: { id: true, url: true, projectId: true } });
        if (!target) throw new NotFoundException("TargetLink not found");
        const approvedPlacement = approvedPlacementInput(input.approvedPlacement, { domain: input.domains[0]!, targetUrl: target.url });
        if (input.projectOwnership) {
          await tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${`project-status:${target.projectId}`}))`);
          const projectRun = await tx.projectRun.findUnique({
            where: { id: input.projectOwnership.projectRunId },
            select: {
              projectId: true,
              status: true,
              executionOwner: true,
              executionAdmittedAt: true,
              domainPlan: true,
              project: { select: { status: true } },
            },
          });
          if (!projectRun || projectRun.projectId !== target.projectId) throw new ConflictException("PROJECT_CONVEYOR_OWNERSHIP_MISMATCH");
          const plan = parseDomainBatchPlan(projectRun.domainPlan);
          if (projectRun.domainPlan && (!plan || !plan.rows.some((row) => row.slot === input.projectOwnership!.slot && row.targetLinkId === input.targetLinkId && JSON.stringify(input.domains) === JSON.stringify([row.domain])))) throw new ConflictException("DOMAIN_BATCH_BINDING_INVALID");
          if (
            projectRun.executionOwner !== "vnext"
            || projectRun.executionAdmittedAt && !plan
            || !["queued", "running"].includes(projectRun.status)
            || !["queued", "running"].includes(projectRun.project.status)
          ) throw new ConflictException("PROJECT_RUN_NOT_EXECUTABLE");
        }
        const intake = await tx.siteIntakeBatch.create({ data: { source: "placement_conveyor", targetUrl: target.url, requestedTests: 0 } });
        const existingSites = await tx.site.findMany({
          where: { domain: { in: input.domains } },
          include: { anonymousEnrichments: { where: { blockedReason: { startsWith: "robots_" } }, select: { blockedReason: true }, take: 1 } }
        });
        const byDomain = new Map(existingSites.map((site) => [site.domain, site]));
        const attempts: Prisma.PlacementConveyorAttemptCreateManyInput[] = [];
        const admittedAt = new Date();
        let reauthorization: Awaited<ReturnType<typeof assertAccountRecoveryAvailableTx>> = undefined;
        let activation: Awaited<ReturnType<typeof assertAccountActivationAvailableTx>> | undefined;

        for (const [inputIndex, domain] of input.domains.entries()) {
          let site = byDomain.get(domain);
          if (!site) {
            const created = await tx.site.create({ data: { domain, url: `https://${domain}`, status: "candidate", automationAllowed: true, executorType: "playwright", notes: "Canonical placement conveyor intake; DomainJourney owns discovery and route construction." } });
            site = { ...created, anonymousEnrichments: [] };
          }
          await assertVnextExecutionOwnerAvailable(tx, site.id, target.id);
          if (input.accountRecovery?.mode === "ACTIVATION_ONLY") {
            activation = await assertAccountActivationAvailableTx(tx, input.accountRecovery, site.id, domain, {
              requestKey: input.accountRecoveryRequestKey ?? null, projectId: target.projectId,
              releaseSha: this.config?.get<string>("VERIFLOW_BUILD_SHA")?.trim() ?? "", now: admittedAt,
            });
          } else if (input.accountRecovery) {
            reauthorization = await assertAccountRecoveryAvailableTx(tx, input.accountRecovery, site.id, {
              requestKey: input.accountRecoveryRequestKey ?? null, projectId: target.projectId,
              releaseSha: this.config?.get<string>("VERIFLOW_BUILD_SHA")?.trim() ?? "", now: admittedAt,
            });
          }
          const candidate = await tx.siteIntakeCandidate.create({ data: { batchId: intake.id, siteId: site.id, url: site.url, domain, status: byDomain.has(domain) ? "duplicate" : "added", testStatus: "not_started", requestedTests: 0, reason: "Canonical placement conveyor intake; autonomous route discovery is pending." } });
          attempts.push({
            id: randomUUID(),
            conveyorId: "pending",
            siteId: site.id,
            candidateId: candidate.id,
            permissionEvidenceId: null,
            domain,
            inputIndex,
            attemptNumber: 1,
            route: "UNKNOWN",
            stage: "QUEUED",
            status: "PENDING",
            outcome: null,
            blockerCode: null,
            finishedAt: null,
          });
        }

        const hasRunnable = attempts.some((attempt) => attempt.status === "PENDING");
        const policy = {
          schemaVersion: POLICY_VERSION,
          intentHash: input.intentHash,
          targetLinkId: target.id,
          captchaSolves: input.maxCaptchaSolves,
          captchaHydrationRequestFingerprint: input.captchaHydrationRequestFingerprint ?? null,
          perDomainAiBudgetUsd: input.budgetMaxUsd,
          globalAiBudgetUsd: input.globalAiBudgetUsd ?? DEFAULT_GLOBAL_AI_BUDGET_USD,
          maxRegistrationSubmissions: input.maxRegistrationSubmissions,
          // Written ONLY when a cap was asked for, so an uncapped conveyor's policy JSON keeps exactly the shape this
          // build wrote before the field existed. Old records simply have no key and read back as the default.
          ...(input.maxTotalAttemptsPerDomain !== undefined && input.maxTotalAttemptsPerDomain !== null
            ? { maxTotalAttemptsPerDomain: input.maxTotalAttemptsPerDomain } : {}),
          executionScope: input.executionScope,
          allowedEffects: input.allowedEffects,
          shadowManifest: input.shadowManifest,
          adapterFactoryManifest: input.adapterFactoryManifest,
          routeFence: input.routeFence,
          providerCostForecast: input.providerCostForecast,
          approvedPlacement,
          maxPlacementMutations: input.accountRecovery ? 0 : executionScopeContract(input.executionScope).maxPlacementMutations,
          concurrency: CONCURRENCY,
          admission: { readOnlyAutomationAuthorized: true, mutationAuthorizationJustInTime: true, captchaExecutionJustInTime: true },
          existingAccountsByDomain: input.existingAccountsByDomain,
          // Root2734: only when the start carried it; an absent capability leaves the policy byte-identical.
          ...(input.loginEmailConfirmation ? { loginEmailConfirmation: input.loginEmailConfirmation } : {}),
          ...(input.accountRecovery ? { accountRecovery: input.accountRecovery } : {}),
          ...(input.accountRecovery && input.accountRecoveryRequestKey ? { accountRecoveryRequestKey: input.accountRecoveryRequestKey } : {}),
          // Every claim of this conveyor's work must run on the release the record approved (durable claim()).
          ...(reauthorization ? { accountRecoveryReauthorization: { id: reauthorization.id, releaseSha: reauthorization.releaseSha } } : {}),
          // The same for an activation: its record and the release it approved (durable claim(), mail and submit steps).
          ...(activation ? { accountActivationAuthorization: { id: activation.id, releaseSha: activation.releaseSha } } : {}),
          // K4 (A1-F1): written ONLY when an explicit ceiling-1 canary start acknowledged unresolved predecessors (> 0);
          // every other run omits the key and keeps main's exact policy and intentHash.
          ...(input.acknowledgedRegistrationPredecessors ? { acknowledgedRegistrationPredecessors: input.acknowledgedRegistrationPredecessors } : {}),
        };
        const conveyor = await tx.placementConveyor.create({ data: { idempotencyKey: input.idempotencyKey, intakeBatchId: intake.id, targetLinkId: target.id, projectRunId: input.projectOwnership?.projectRunId, projectRunSlot: input.projectOwnership?.slot, createdByUserId: input.actorId, status: hasRunnable ? input.projectOwnership ? "ADMISSION_PENDING" : "RUNNING" : "COMPLETED", concurrency: CONCURRENCY, inputDomains: input.domains, policy: policy as Prisma.InputJsonValue, ...(!hasRunnable ? { finishedAt: new Date() } : {}) } });
        await tx.placementConveyorAttempt.createMany({ data: attempts.map((attempt) => ({ ...attempt, conveyorId: conveyor.id })) });
        if (reauthorization) await consumeReauthorizationTx(tx, reauthorization, conveyor.id, input.actorId, admittedAt);
        if (activation) await consumeActivationTx(tx, activation, conveyor.id, input.actorId, admittedAt);
        return conveyor.id;
      }, {
        // Project-owned admissions, an owner-authorized activation included, run ReadCommitted: every read after the
        // account-recovery advisory locks sees what a concurrent login recovery or activation committed (a serializable
        // snapshot taken before the locks would not). The activation's mail lineage is re-checked serializably at the
        // mail wait, the submit admission and the dispatch marker (account-activation-authorization.ts).
        isolationLevel: input.projectOwnership ? Prisma.TransactionIsolationLevel.ReadCommitted : Prisma.TransactionIsolationLevel.Serializable,
        timeout: 30_000,
      });
    } catch (error) {
      if (isUnique(error)) {
        const replay = await this.prisma.placementConveyor.findUnique({ where: { idempotencyKey: input.idempotencyKey }, select: { id: true, policy: true } });
        if (replay) return assertSameIntent(replay, input.intentHash);
      }
      throw error;
    }
  }

  async inspect(id: string) {
    const conveyor = await this.prisma.placementConveyor.findUnique({
      where: { id },
      include: { targetLink: { select: { id: true, url: true } }, attempts: { orderBy: [{ inputIndex: "asc" }, { attemptNumber: "asc" }] } }
    });
    if (!conveyor) throw new NotFoundException("Placement conveyor not found");
    const latest = latestAttempts(conveyor.attempts);
    const runIds = latest.flatMap((attempt) => attempt.platformRunId ? [attempt.platformRunId] : []);
    const candidateEvents = runIds.length ? await this.prisma.platformRunEvent.findMany({
      where: { runId: { in: runIds }, eventType: "ADAPTER_RESEARCH_CANDIDATE" },
      orderBy: { sequence: "desc" },
      select: { runId: true, payload: true },
    }) : [];
    const candidatesByRun = new Map<string, ReturnType<typeof safeAdapterCandidate>>();
    for (const event of candidateEvents) if (!candidatesByRun.has(event.runId)) candidatesByRun.set(event.runId, safeAdapterCandidate(event.payload));
    const failed = latest.filter((attempt) => attempt.status === "TERMINAL" && !isConveyorSuccessOutcome(attempt.outcome));
    const continuedAfterFailure = failed.filter((attempt) => latest.some((next) => next.inputIndex > attempt.inputIndex && next.startedAt && attempt.finishedAt && next.startedAt >= attempt.finishedAt)).length;
    return {
      id: conveyor.id,
      projectRunId: conveyor.projectRunId,
      projectRunSlot: conveyor.projectRunSlot,
      status: conveyor.status,
      targetLink: conveyor.targetLink,
      concurrency: conveyor.concurrency,
      policy: publicPolicy(conveyor.policy),
      startedAt: conveyor.startedAt,
      finishedAt: conveyor.finishedAt,
      summary: {
        inputDomains: latest.length,
        admitted: latest.filter((attempt) => attempt.route !== "REJECTED").length,
        rejected: latest.filter((attempt) => attempt.route === "REJECTED").length,
        automaticallyStarted: latest.filter((attempt) => attempt.startedAt).length,
        terminal: latest.filter((attempt) => attempt.status === "TERMINAL").length,
        continuedAfterFailure,
        registrationSubmits: sum(latest, "registrationSubmits"),
        accountProven: latest.filter((attempt) => attempt.accountProven).length,
        placementWrites: sum(latest, "placementWrites"),
        verifiedPublic: latest.filter((attempt) => attempt.verifiedPublic).length,
        autonomousVerifiedPublic: latest.filter((attempt) => attempt.verifiedPublic && attempt.operatorInterventions === 0).length,
        humanAssistedVerifiedPublic: latest.filter((attempt) => attempt.verifiedPublic && attempt.operatorInterventions > 0).length,
        adapterCandidates: [...candidatesByRun.values()].filter(Boolean).length,
        replayValidatedAdapterCandidates: [...candidatesByRun.values()].filter((candidate) => candidate?.state === "REPLAY_VALIDATED").length,
        aiCalls: sum(latest, "aiCalls"),
        inputTokens: sum(latest, "inputTokens"),
        outputTokens: sum(latest, "outputTokens"),
        aiCostUsd: Number(latest.reduce((total, attempt) => total + Number(attempt.costUsd), 0).toFixed(6)),
        operatorInterventions: sum(latest, "operatorInterventions"),
        systemSuccess: conveyor.status === "COMPLETED" && latest.every((attempt) => attempt.status === "TERMINAL") && latest.some((attempt) => isConveyorSuccessOutcome(attempt.outcome)) && latest.every((attempt) => attempt.outcome !== "INTERNAL_ERROR")
      },
      domains: latest.map((attempt) => publicAttempt(attempt, attempt.platformRunId ? candidatesByRun.get(attempt.platformRunId) ?? null : null)),
      attemptHistory: conveyor.attempts.map((attempt) => publicAttempt(attempt, attempt.platformRunId ? candidatesByRun.get(attempt.platformRunId) ?? null : null))
    };
  }

  async stop(id: string, auditInput: ConveyorControlAuditInput) {
    const result = await this.prisma.$transaction(async (tx) => {
      const conveyor = await tx.placementConveyor.findUnique({ where: { id } });
      if (!conveyor) throw new NotFoundException("Placement conveyor not found");
      if (conveyor.projectRunId) throw new ConflictException("PROJECT_OWNED_CONVEYOR_REQUIRES_PROJECT_CONTROL");
      const before = conveyorControlState(conveyor);
      if (conveyor.status === "COMPLETED" || conveyor.status === "STOPPED") {
        const terminalized = conveyor.status === "STOPPED"
          ? await terminalizeStoppedNeverStartedAttemptsTx(tx, { conveyorId: id, now: new Date(), limit: 200 })
          : 0;
        const result = terminalized ? "APPLIED" as const : "NOOP" as const;
        await writeConveyorControlAudit(tx, id, "STOP", auditInput, before, before, result, [], { terminalizedAttemptCount: terminalized });
        return { result, before, after: before, createdAttemptIds: [] as string[] };
      }
      const active = await tx.placementConveyorAttempt.count({ where: { conveyorId: id, status: "RUNNING" } });
      const now = new Date();
      const updated = await tx.placementConveyor.update({ where: { id }, data: { status: active ? "STOP_REQUESTED" : "STOPPED", stopRequestedAt: now } });
      const terminalized = active ? 0 : await terminalizeStoppedNeverStartedAttemptsTx(tx, { conveyorId: id, now, limit: 200 });
      const after = conveyorControlState(updated);
      await writeConveyorControlAudit(tx, id, "STOP", auditInput, before, after, "APPLIED", [], { terminalizedAttemptCount: terminalized });
      return { result: "APPLIED" as const, before, after, createdAttemptIds: [] as string[] };
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
    this.auditContext?.markWritten();
    return result;
  }

  async resume(id: string, auditInput: ConveyorControlAuditInput) {
    const result = await this.prisma.$transaction(async (tx) => {
      const conveyor = await tx.placementConveyor.findUnique({ where: { id } });
      if (!conveyor) throw new NotFoundException("Placement conveyor not found");
      if (conveyor.projectRunId) throw new ConflictException("PROJECT_OWNED_CONVEYOR_REQUIRES_PROJECT_CONTROL");
      if (policyRecord(conveyor.policy).allowedEffects !== "READONLY") throw new ConflictException("OWNERLESS_LIVE_CONVEYOR_RETIRED");
      const before = conveyorControlState(conveyor);
      const open = await tx.placementConveyorAttempt.count({ where: { conveyorId: id, status: { in: ["PENDING", "RUNNING"] } } });
      if (!open || conveyor.status === "RUNNING") {
        await writeConveyorControlAudit(tx, id, "RESUME", auditInput, before, before, "NOOP", []);
        return { result: "NOOP" as const, before, after: before, createdAttemptIds: [] as string[] };
      }
      const updated = await tx.placementConveyor.update({ where: { id }, data: { status: "RUNNING", stopRequestedAt: null, finishedAt: null } });
      const after = conveyorControlState(updated);
      await writeConveyorControlAudit(tx, id, "RESUME", auditInput, before, after, "APPLIED", []);
      return { result: "APPLIED" as const, before, after, createdAttemptIds: [] as string[] };
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
    this.auditContext?.markWritten();
    return result;
  }

  async retryFailed(id: string, selectedDomains: string[] | undefined, auditInput: ConveyorControlAuditInput) {
    const result = await this.prisma.$transaction(async (tx) => {
      const conveyor = await tx.placementConveyor.findUnique({ where: { id }, include: { attempts: { orderBy: [{ inputIndex: "asc" }, { attemptNumber: "desc" }] } } });
      if (!conveyor) throw new NotFoundException("Placement conveyor not found");
      if (conveyor.projectRunId) throw new ConflictException("PROJECT_OWNED_CONVEYOR_REQUIRES_PROJECT_CONTROL");
      if (policyRecord(conveyor.policy).allowedEffects !== "READONLY") throw new ConflictException("OWNERLESS_LIVE_CONVEYOR_RETIRED");
      const before = conveyorControlState(conveyor);
      if (conveyor.attempts.some((attempt) => attempt.status !== "TERMINAL")) throw new ConflictException("RETRY_FAILED requires all current attempts to be terminal");
      const selected = selectedDomains ? new Set(selectedDomains) : null;
      const candidates = latestAttempts(conveyor.attempts).filter((attempt) => attempt.route !== "REJECTED" && isConveyorRetryableOutcome(attempt.outcome) && (!selected || selected.has(attempt.domain)));
      const unresolved = new Set((await tx.placementMutationIntent.findMany({ where: { conveyorAttemptId: { in: candidates.map((attempt) => attempt.id) }, status: { in: ["PREPARED", "DISPATCHED", "RECONCILIATION_REQUIRED"] } }, select: { conveyorAttemptId: true } })).map((intent) => intent.conveyorAttemptId));
      const retryable = candidates.filter((attempt) => !unresolved.has(attempt.id));
      if (unresolved.size) throw new ConflictException("PLACEMENT_RECONCILIATION_REQUIRED");
      if (!retryable.length) throw new BadRequestException("No selected failed attempts are retryable");
      // A cap RECORDED on the conveyor bounds operator retries too, counted per input domain inside this transaction.
      // When no cap was recorded this gate does not exist: retryFailed had no attempt limit before this change and must
      // keep having none, or every pre-existing ownerless conveyor silently gains a bound nobody asked for.
      // For a project-owned conveyor the two guards above already refuse before reaching here, so for the bounded pilot
      // this is unreachable defence in depth; it is the layer that holds if a cap is ever placed on an ownerless
      // READONLY conveyor, or if those guards are relaxed.
      const attemptCap = recordedMaxTotalAttempts(conveyor.policy);
      if (attemptCap !== null) {
        const attemptsByInputIndex = new Map<number, number>();
        for (const attempt of conveyor.attempts) attemptsByInputIndex.set(attempt.inputIndex, (attemptsByInputIndex.get(attempt.inputIndex) ?? 0) + 1);
        // All-or-nothing across domains on purpose: a partial retry would leave the operator believing every selected
        // domain was retried. Refusing the whole call makes the cap visible instead of silently dropping a domain.
        const overCap = retryable.filter((attempt) => (attemptsByInputIndex.get(attempt.inputIndex) ?? 0) >= attemptCap);
        if (overCap.length) throw new ConflictException("CONVEYOR_ATTEMPT_CAP_REACHED");
      }
      const retryRows = retryable.map((attempt) => ({ id: randomUUID(), conveyorId: id, siteId: attempt.siteId, candidateId: attempt.candidateId, permissionEvidenceId: attempt.permissionEvidenceId, domain: attempt.domain, inputIndex: attempt.inputIndex, attemptNumber: attempt.attemptNumber + 1, route: attempt.route, stage: "QUEUED", status: "PENDING", operatorInterventions: 1 }));
      await tx.placementConveyorAttempt.createMany({ data: retryRows });
      const updated = await tx.placementConveyor.update({ where: { id }, data: { status: "RUNNING", stopRequestedAt: null, finishedAt: null } });
      const after = conveyorControlState(updated);
      const createdAttemptIds = retryRows.map((attempt) => attempt.id);
      await writeConveyorControlAudit(tx, id, "RETRY_FAILED", auditInput, before, after, "APPLIED", createdAttemptIds, {
        sourceAttemptIds: retryable.map((attempt) => attempt.id),
        affectedDomains: retryable.map((attempt) => attempt.domain),
      });
      return { result: "APPLIED" as const, before, after, createdAttemptIds };
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
    this.auditContext?.markWritten();
    return result;
  }

  async nextRunnable(conveyorId: string) {
    const owner = await this.prisma.placementConveyor.findUnique({
      where: { id: conveyorId },
      select: { projectRun: { select: { projectId: true } } },
    });
    return this.prisma.$transaction(async (tx) => {
      if (owner?.projectRun) {
        await tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${`project-status:${owner.projectRun.projectId}`}))`);
      }
      const conveyor = await tx.placementConveyor.findUnique({ where: { id: conveyorId } });
      if (!conveyor) throw new NotFoundException("Placement conveyor not found");
      if (conveyor.status === "STOP_REQUESTED") {
        const active = await tx.placementConveyorAttempt.count({ where: { conveyorId, status: "RUNNING" } });
        if (!active) {
          const now = new Date();
          await tx.placementConveyor.update({ where: { id: conveyorId }, data: { status: "STOPPED", finishedAt: now } });
          await terminalizeStoppedNeverStartedAttemptsTx(tx, { conveyorId, now, limit: 200 });
        }
        return null;
      }
      if (conveyor.status !== "RUNNING") return null;
      const running = await tx.placementConveyorAttempt.findFirst({ where: { conveyorId, status: "RUNNING" }, orderBy: [{ inputIndex: "asc" }, { attemptNumber: "desc" }] });
      if (running) return running.leaseExpiresAt && running.leaseExpiresAt <= new Date() ? { id: running.id } : null;
      const pending = await tx.placementConveyorAttempt.findFirst({ where: { conveyorId, status: "PENDING" }, orderBy: [{ inputIndex: "asc" }, { attemptNumber: "asc" }] });
      if (pending) return { id: pending.id };
      await tx.placementConveyor.update({ where: { id: conveyorId }, data: { status: "COMPLETED", finishedAt: new Date() } });
      return null;
    }, { isolationLevel: owner?.projectRun ? Prisma.TransactionIsolationLevel.ReadCommitted : Prisma.TransactionIsolationLevel.Serializable });
  }

  async recoverStoppedNeverStartedAttempts(limit = 200) {
    const boundedLimit = Math.max(1, Math.min(200, Math.trunc(limit)));
    return this.prisma.$transaction(
      (tx) => terminalizeStoppedNeverStartedAttemptsTx(tx, { now: new Date(), limit: boundedLimit }),
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    );
  }

  async claim(conveyorId: string, attemptId: string, leaseOwner: string, leaseExpiresAt: Date) {
    const owner = await this.prisma.placementConveyorAttempt.findUnique({
      where: { id: attemptId },
      select: { conveyorId: true, conveyor: { select: { projectRun: { select: { projectId: true } } } } },
    });
    if (!owner || owner.conveyorId !== conveyorId) return null;
    return this.prisma.$transaction(async (tx) => {
      const now = new Date();
      if (owner.conveyor.projectRun) {
        await tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${`project-status:${owner.conveyor.projectRun.projectId}`}))`);
      }
      const attempt = await tx.placementConveyorAttempt.findUnique({
        where: { id: attemptId },
        include: {
          conveyor: { include: { projectRun: { include: { project: true } } } },
          site: true,
        }
      });
      if (!attempt || attempt.conveyorId !== conveyorId) return null;
      if (attempt.status === "TERMINAL") return { state: "terminal" as const, outcome: attempt.outcome };
      if (attempt.conveyor.status !== "RUNNING") return null;
      if (attempt.conveyor.projectRun && (
        !["queued", "running"].includes(attempt.conveyor.projectRun.status)
        || !["queued", "running"].includes(attempt.conveyor.projectRun.project.status)
        || !attempt.conveyor.projectRun.executionAdmittedAt
        || attempt.conveyor.projectRun.executionOwner !== "vnext"
      )) return null;
      const policy = policyRecord(attempt.conveyor.policy);
      const first = await tx.placementConveyorAttempt.findFirst({ where: { conveyorId, status: "PENDING" }, orderBy: [{ inputIndex: "asc" }, { attemptNumber: "asc" }] });
      if (attempt.status === "PENDING" && first?.id !== attempt.id) return null;
      if (attempt.status === "RUNNING" && (!attempt.leaseExpiresAt || attempt.leaseExpiresAt > now)) return null;
      const unresolvedIntent = await tx.placementMutationIntent.findFirst({ where: { conveyorAttemptId: attempt.id, status: { in: ["PREPARED", "DISPATCHED", "RECONCILIATION_REQUIRED"] } }, select: { id: true, sourceLane: true, status: true } });
      if (unresolvedIntent) {
        if (unresolvedIntent.sourceLane === "VNEXT") {
          // Keep only the read-only reconciliation lane alive. Fulfillment
          // recovery will reclaim the original work as RECONCILE; no new run
          // or mutation authority is created here.
          await tx.placementConveyorAttempt.updateMany({
            where: { id: attempt.id, status: "RUNNING", leaseExpiresAt: { lte: now } },
            data: { stage: "RECONCILING", leaseOwner, leaseExpiresAt, leaseGeneration: { increment: 1 } },
          });
          return null;
        }
        const finishedAt = now;
        if (unresolvedIntent.sourceLane !== "VNEXT") {
          await tx.placementMutationIntent.update({ where: { id: unresolvedIntent.id }, data: { status: "SETTLED", reconciledAt: finishedAt, reconciliationCode: "EXECUTOR_LEASE_EXPIRED_AFTER_PLACEMENT_INTENT", ...CONVEYOR_WRITER } });
        }
        await tx.placementConveyorAttempt.update({ where: { id: attempt.id }, data: { status: "TERMINAL", stage: "PLACEMENT", outcome: "INTERNAL_ERROR", blockerCode: "PLACEMENT_RECONCILIATION_REQUIRED", leaseOwner: null, leaseExpiresAt: null, finishedAt, durationMs: attempt.startedAt ? Math.max(0, finishedAt.getTime() - attempt.startedAt.getTime()) : 0 } });
        return { state: "terminal" as const, outcome: "INTERNAL_ERROR" };
      }
      if (attempt.status === "RUNNING") {
        const verificationDeadline = await pendingPublicVerificationDeadlineTx(tx, attempt, now);
        if (verificationDeadline) {
          await tx.placementConveyorAttempt.updateMany({
            where: { id: attempt.id, status: "RUNNING", leaseOwner: attempt.leaseOwner, leaseGeneration: attempt.leaseGeneration, leaseExpiresAt: { lte: now } },
            data: { stage: "RECONCILING", leaseOwner, leaseExpiresAt: new Date(Math.min(leaseExpiresAt.getTime(), verificationDeadline.getTime())), leaseGeneration: { increment: 1 } },
          });
          return null;
        }
      }
      if (attempt.status === "RUNNING" && attempt.startedAt && now.getTime() >= attempt.startedAt.getTime() + MAX_FULFILLMENT_ATTEMPT_AGE_MS) {
        const updated = await tx.placementConveyorAttempt.updateMany({
          where: { id: attempt.id, status: "RUNNING", leaseOwner: attempt.leaseOwner, leaseGeneration: attempt.leaseGeneration, leaseExpiresAt: { lte: now } },
          data: { status: "TERMINAL", stage: "TERMINAL", outcome: "INTERNAL_ERROR", blockerCode: "fulfillment-attempt-max-age-exceeded", leaseOwner: null, leaseExpiresAt: null, finishedAt: now, durationMs: Math.max(0, now.getTime() - attempt.startedAt.getTime()) },
        });
        if (!updated.count) return null;
        return { state: "terminal" as const, outcome: "INTERNAL_ERROR" };
      }
      const existingAccount = persistedExistingAccount(policy, attempt.domain);
      const routeFence = persistedRouteFence(policy);
      const persistedRegistrationSubmissions = exactPersistedRegistrationSubmissions(policy.maxRegistrationSubmissions);
      const persistedKnownRouteKind = routeFence?.requiredRoute === "KNOWN" ? persistedKnownAccountRouteKind(routeFence.accountRouteKind) : null;
      const invalidExistingAccountBudget = Boolean(existingAccount) && persistedRegistrationSubmissions !== 0;
      const accountRecovery = parseAccountRecoveryMarker(policy.accountRecovery);
      if (accountRecovery === "INVALID" || accountRecovery && (existingAccount?.credentialId !== accountRecovery.credentialId
        || persistedRegistrationSubmissions !== 0 || policy.captchaSolves !== 0 || policy.maxPlacementMutations !== 0
        || routeFence?.requiredRoute !== "UNKNOWN" || !attempt.conveyor.projectRunId)) {
        await tx.placementConveyorAttempt.update({ where: { id: attempt.id }, data: {
          status: "TERMINAL", stage: "ADMISSION", outcome: "POLICY_BLOCKED", blockerCode: "ACCOUNT_RECOVERY_POLICY_INVALID",
          leaseOwner: null, leaseExpiresAt: null, finishedAt: now, durationMs: attempt.startedAt ? Math.max(0, now.getTime() - attempt.startedAt.getTime()) : 0,
        } });
        return { state: "terminal" as const, outcome: "POLICY_BLOCKED" as const };
      }
      const invalidKnownRouteBudget = routeFence?.requiredRoute === "KNOWN" && (!persistedKnownRouteKind
        || persistedRegistrationSubmissions !== (persistedKnownRouteKind === "FRESH_REGISTRATION" ? 1 : 0)
        || (persistedKnownRouteKind === "EXISTING_CREDENTIAL") !== Boolean(existingAccount));
      const validAcknowledgedPredecessorFence = routeFence?.requiredRoute === "UNKNOWN"
        || (routeFence?.requiredRoute === "KNOWN"
          && routeFence.requiredReasonCode === "VNEXT_SEMANTIC_ADAPTER_READY"
          && persistedKnownRouteKind === "FRESH_REGISTRATION");
      const invalidAcknowledgedPredecessors = policy.acknowledgedRegistrationPredecessors !== undefined && (
        !validPersistedAcknowledgedRegistrationPredecessors(policy.acknowledgedRegistrationPredecessors)
        || policy.executionScope !== "FULL_FLOW"
        || policy.allowedEffects !== "LIVE"
        || Boolean(existingAccount)
        || Object.keys(policyRecord(policy.existingAccountsByDomain)).length > 0
        || Boolean(accountRecovery)
        || Boolean(policy.accountRecoveryRequestKey)
        || Boolean(policy.loginEmailConfirmation)
        || persistedRegistrationSubmissions !== 1
        || !validAcknowledgedPredecessorFence
      );
      if (invalidExistingAccountBudget || invalidKnownRouteBudget || invalidAcknowledgedPredecessors) {
        await tx.placementConveyorAttempt.update({ where: { id: attempt.id }, data: {
          status: "TERMINAL", stage: "ADMISSION", outcome: "POLICY_BLOCKED", blockerCode: "REGISTRATION_AUTHORITY_INVARIANT_VIOLATION",
          leaseOwner: null, leaseExpiresAt: null, finishedAt: now, durationMs: attempt.startedAt ? Math.max(0, now.getTime() - attempt.startedAt.getTime()) : 0,
        } });
        return { state: "terminal" as const, outcome: "POLICY_BLOCKED" };
      }
      if (!attempt.conveyor.projectRunId && policy.allowedEffects !== "READONLY") {
        await tx.placementConveyorAttempt.update({ where: { id: attempt.id }, data: {
          status: "TERMINAL", stage: "ADMISSION", outcome: "POLICY_BLOCKED", blockerCode: "OWNERLESS_LIVE_CONVEYOR_RETIRED",
          leaseOwner: null, leaseExpiresAt: null, finishedAt: now,
          durationMs: attempt.startedAt ? Math.max(0, now.getTime() - attempt.startedAt.getTime()) : 0,
        } });
        return { state: "terminal" as const, outcome: "POLICY_BLOCKED" as const };
      }
      const claimed = await tx.placementConveyorAttempt.updateMany({
        where: { id: attempt.id, OR: [{ status: "PENDING" }, { status: "RUNNING", leaseExpiresAt: { lte: now } }] },
        data: { status: "RUNNING", stage: "EXECUTING", leaseOwner, leaseExpiresAt, leaseGeneration: { increment: 1 }, startedAt: attempt.startedAt ?? now }
      });
      if (!claimed.count) return null;
      return { state: "claimed" as const, ...attempt, leaseOwner, leaseExpiresAt, leaseGeneration: attempt.leaseGeneration + 1, budgetMaxUsd: numberValue(policy.perDomainAiBudgetUsd, 1.15), executionScope: normalizePersistedExecutionScope(policy.executionScope), allowedEffects: policy.allowedEffects === "READONLY" ? "READONLY" as const : "LIVE" as const, targetLinkId: attempt.conveyor.targetLinkId, existingAccount, routeFence, accountRecovery };
    }, { isolationLevel: owner.conveyor.projectRun ? Prisma.TransactionIsolationLevel.ReadCommitted : Prisma.TransactionIsolationLevel.Serializable });
  }

  async bindRun(attemptId: string, platformRunId: string, fence: PlacementExecutionFence) {
    const current = await this.prisma.placementConveyorAttempt.findUniqueOrThrow({ where: { id: attemptId }, select: { platformRunId: true } });
    if (current.platformRunId && current.platformRunId !== platformRunId) throw new ConflictException("Conveyor attempt is already bound to another PlatformRun");
    if (current.platformRunId) {
      if (!await this.prisma.placementConveyorAttempt.count({ where: fencedAttemptWhere(attemptId, fence) })) throw new ConflictException("CONVEYOR_EXECUTION_FENCED");
    } else {
      const updated = await this.prisma.placementConveyorAttempt.updateMany({ where: fencedAttemptWhere(attemptId, fence), data: { platformRunId } });
      if (!updated.count) throw new ConflictException("CONVEYOR_EXECUTION_FENCED");
    }
  }

  /** Root1780 one-shot consumption of the resolved LOGIN_PROOF_ONLY approval (CAS; no run yet). */
  async consumeLoginProofApproval(attemptId: string, route: ConveyorExecutionRoute, siteId: string, credentialId: string) {
    if (route.reasonCode !== VNEXT_LOGIN_PROOF_ROUTE_REASON || !route.approvalId || !route.adapterVersionId || !attemptId) return false;
    const now = new Date();
    const consumed = await this.prisma.productionCleanLoginApproval.updateMany({ where: {
      id: route.approvalId, siteId, siteAccountCredentialId: credentialId, adapterVersionId: route.adapterVersionId,
      allowedStage: VNEXT_LOGIN_PROOF_APPROVAL_STAGE, sourceLane: "VNEXT", oneShot: true, status: "APPROVED_NOT_STARTED",
      consumedAt: null, revokedAt: null, runId: null, expiresAt: { gt: now },
    }, data: { status: "CONSUMED", consumedAt: now } });
    return consumed.count === 1;
  }

  /** Binds the consumed approval to the one run it authorizes; execution re-checks runId equality. */
  async bindLoginProofApprovalRun(route: ConveyorExecutionRoute, credentialId: string, runId: string) {
    const bound = await this.prisma.productionCleanLoginApproval.updateMany({ where: {
      id: route.approvalId, siteAccountCredentialId: credentialId, allowedStage: VNEXT_LOGIN_PROOF_APPROVAL_STAGE, status: "CONSUMED", runId: null,
    }, data: { runId } });
    if (bound.count !== 1) throw new ConflictException("LOGIN_PROOF_APPROVAL_RUN_BINDING_FAILED");
  }

  async recordRoute(attemptId: string, route: ConveyorExecutionRoute, fence: PlacementExecutionFence) {
    const updated = await this.prisma.placementConveyorAttempt.updateMany({ where: fencedAttemptWhere(attemptId, fence), data: {
      route: route.route,
      stage: "ROUTED",
      adapterVersionId: route.adapterVersionId,
      blockerDetail: {
        routeReason: route.reasonCode,
        adapterEligibilityClass: route.adapterEligibilityClass,
        executorKind: route.executorKind,
        ...(route.candidateId ? { candidateId: route.candidateId, candidateRef: route.candidateRef, candidateHash: route.candidateHash } : {}),
      },
    } });
    if (!updated.count) throw new ConflictException("CONVEYOR_EXECUTION_FENCED");
  }

  attemptState(id: string) {
    return this.prisma.placementConveyorAttempt.findUnique({
      where: { id },
      select: {
        status: true,
        outcome: true,
        blockerCode: true,
        conveyor: { select: { projectRun: { select: { status: true } } } },
      },
    });
  }

  async deferForRuntimePause(id: string, blockerCode: string, fence: PlacementExecutionFence) {
    await this.prisma.$transaction(async (tx) => {
      const attempt = await tx.placementConveyorAttempt.findUnique({ where: { id }, select: { status: true } });
      if (!attempt || attempt.status === "TERMINAL") return;
      const updated = await tx.placementConveyorAttempt.updateMany({ where: fencedAttemptWhere(id, fence), data: {
        status: "PENDING",
        stage: "QUEUED",
        blockerCode,
        leaseOwner: null,
        leaseExpiresAt: null,
      } });
      if (!updated.count) throw new ConflictException("CONVEYOR_EXECUTION_FENCED");
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
  }

  async terminalizeWithoutRun(id: string, outcome: PlacementConveyorOutcome, blockerCode: string, fence: PlacementExecutionFence) {
    await this.prisma.$transaction(async (tx) => {
      const attempt = await tx.placementConveyorAttempt.findUnique({ where: { id }, select: { startedAt: true, status: true, conveyor: { select: { projectRunId: true } } } });
      if (!attempt || attempt.status === "TERMINAL") return;
      const finishedAt = new Date();
      const updated = await tx.placementConveyorAttempt.updateMany({ where: fencedAttemptWhere(id, fence), data: { status: "TERMINAL", stage: terminalStage(outcome), outcome, blockerCode, finishedAt, leaseOwner: null, leaseExpiresAt: null, durationMs: attempt.startedAt ? Math.max(0, finishedAt.getTime() - attempt.startedAt.getTime()) : 0 } });
      if (!updated.count) throw new ConflictException("CONVEYOR_EXECUTION_FENCED");
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
  }
}

function conveyorControlState(conveyor: { status: string; stopRequestedAt: Date | null; finishedAt: Date | null }) {
  return { status: conveyor.status, stopRequestedAt: conveyor.stopRequestedAt?.toISOString() ?? null, finishedAt: conveyor.finishedAt?.toISOString() ?? null };
}

async function writeConveyorControlAudit(
  tx: Prisma.TransactionClient,
  conveyorId: string,
  action: PlacementConveyorControl,
  input: ConveyorControlAuditInput,
  before: ReturnType<typeof conveyorControlState>,
  after: ReturnType<typeof conveyorControlState>,
  result: "APPLIED" | "NOOP",
  createdAttemptIds: string[],
  affected: { sourceAttemptIds?: string[]; affectedDomains?: string[]; terminalizedAttemptCount?: number } = {},
) {
  const auditAction = action === "STOP" ? "placement_conveyor_stopped" : action === "RESUME" ? "placement_conveyor_resumed" : "placement_conveyor_failed_attempts_retried";
  await tx.auditEvent.create({ data: {
    userId: input.actorId,
    action: auditAction,
    entity: "PlacementConveyor",
    entityId: conveyorId,
    metadata: {
      action,
      reason: input.reason ?? null,
      result,
      before,
      after,
      selectedDomains: input.selectedDomains,
      requestedDomains: input.selectedDomains,
      affectedDomains: affected.affectedDomains ?? [],
      sourceAttemptIds: affected.sourceAttemptIds ?? [],
      createdAttemptIds,
      ...(affected.terminalizedAttemptCount === undefined ? {} : { terminalizedAttemptCount: affected.terminalizedAttemptCount }),
    } as Prisma.InputJsonValue,
  } });
}

function fencedAttemptWhere(id: string, fence: PlacementExecutionFence) { return { id, status: "RUNNING", leaseOwner: fence.leaseOwner, leaseGeneration: fence.leaseGeneration, leaseExpiresAt: { gt: new Date() } } as const; }

function safeBlockerCode(value: string) {
  return /^[A-Z0-9_]{1,128}$/u.test(value) ? value : "INTERNAL_ERROR";
}

export function normalizeConveyorDomains(input: string[] | string, minimum = 3, maximum = 10, scope?: AgentExecutionScope) {
  const values = Array.isArray(input) ? input : input.split(/[\n,]+/u);
  const result: string[] = [];
  const seen = new Set<string>();
  for (const raw of values) {
    const domain = normalizeConveyorDomain(raw);
    if (!domain || seen.has(domain)) continue;
    seen.add(domain); result.push(domain);
  }
  if (result.length < minimum || result.length > maximum) throw new BadRequestException(`${scope ? `${scope} ` : ""}domains must contain ${minimum}-${maximum} unique canonical hosts`);
  return result;
}

function normalizeConveyorDomain(raw: string) {
  const value = raw.trim();
  if (!value) return "";
  try {
    const url = new URL(value.includes("://") ? value : `https://${value}`);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.port || !["", "/"].includes(url.pathname) || url.search || url.hash) throw new Error("invalid");
    const host = url.hostname.toLowerCase().replace(/^www\./u, "").replace(/\.$/u, "");
    if (host.length > 253 || !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/u.test(host)) throw new Error("invalid");
    return host;
  } catch {
    throw new BadRequestException(`Invalid domain-only input: ${redact(raw)}`);
  }
}

function normalizeIdempotencyKey(value: string | undefined) {
  const key = value?.trim();
  if (!key || key.length < 8 || key.length > 200 || /[\r\n\0]/u.test(key)) throw new BadRequestException("Idempotency-Key must contain 8-200 safe characters");
  return key;
}
function normalizeProjectOwnership(value: ProjectConveyorOwnership | undefined): ProjectConveyorOwnership | null {
  if (!value) return null;
  const projectRunId = requiredId(value.projectRunId, "projectRunId");
  if (!Number.isSafeInteger(value.slot) || value.slot < 0 || value.slot > 1_000_000) {
    throw new BadRequestException("project conveyor slot is invalid");
  }
  return { projectRunId, slot: value.slot };
}
function normalizeRouteFence(
  value: PlacementConveyorRouteFence | undefined,
  context: { allowedEffects: "LIVE" | "READONLY"; executionScope: AgentExecutionScope; ownership: ProjectConveyorOwnership | null; domainCount: number },
): PlacementConveyorRouteFence | null {
  if (value === undefined) return null;
  // ACCOUNT_PROOF (Root1425 login-only proof) is fenced like FULL_FLOW, but only to a KNOWN approved EXISTING_CREDENTIAL route.
  const accountProof = context.executionScope === "ACCOUNT_PROOF";
  if (context.allowedEffects !== "LIVE" || (context.executionScope !== "FULL_FLOW" && !accountProof) || context.domainCount !== 1) {
    throw new BadRequestException("routeFence requires one LIVE FULL_FLOW domain");
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new BadRequestException("routeFence is invalid");
  const record = value as unknown as Record<string, unknown>;
  if (accountProof && (record.requiredRoute !== "KNOWN" || record.accountRouteKind !== "EXISTING_CREDENTIAL")) {
    throw new BadRequestException("ACCOUNT_PROOF routeFence requires a KNOWN EXISTING_CREDENTIAL route");
  }
  const allowed = new Set([
    "requiredRoute", "requiredReasonCode", "adapterVersionId", "executorKind",
    "accountRouteKind",
    "candidateId", "candidateRef", "candidateHash",
  ]);
  if (Object.keys(record).some((key) => !allowed.has(key))) throw new BadRequestException("routeFence contains unsupported fields");
  if (record.executorKind !== "BOUNDED_ADAPTIVE_AGENT") throw new BadRequestException("routeFence requires the VNext semantic executor");
  if (record.requiredRoute === "UNKNOWN") {
    if (!context.ownership || record.requiredReasonCode !== "VNEXT_CANDIDATE_READY") {
      throw new BadRequestException("candidate routeFence requires one project-owned candidate");
    }
    if (record.adapterVersionId !== undefined || record.accountRouteKind !== undefined) throw new BadRequestException("candidate routeFence cannot bind approved adapter fields");
    const candidateHash = typeof record.candidateHash === "string" ? record.candidateHash : "";
    if (!/^sha256:[a-f0-9]{64}$/u.test(candidateHash)) {
      throw new BadRequestException("candidate routeFence hash is invalid");
    }
    return Object.freeze({
      requiredRoute: "UNKNOWN" as const,
      requiredReasonCode: "VNEXT_CANDIDATE_READY" as const,
      candidateId: requiredId(typeof record.candidateId === "string" ? record.candidateId : undefined, "routeFence.candidateId"),
      candidateRef: requiredId(typeof record.candidateRef === "string" ? record.candidateRef : undefined, "routeFence.candidateRef"),
      candidateHash,
      executorKind: "BOUNDED_ADAPTIVE_AGENT" as const,
    });
  }
  if (record.requiredRoute !== "KNOWN") throw new BadRequestException("routeFence.requiredRoute must be KNOWN or UNKNOWN candidate canary");
  const loginProofReason = record.requiredReasonCode === VNEXT_LOGIN_PROOF_ROUTE_REASON;
  if (loginProofReason && !accountProof) throw new BadRequestException("LOGIN_PROOF_ONLY routeFence requires ACCOUNT_PROOF");
  if (record.requiredReasonCode !== "VNEXT_SEMANTIC_ADAPTER_READY" && !loginProofReason) throw new BadRequestException("routeFence requires an approved VNext semantic route");
  if ([record.candidateId, record.candidateRef, record.candidateHash].some((value) => value !== undefined)) {
    throw new BadRequestException("approved adapter routeFence cannot bind candidate fields");
  }
  const adapterVersionId = requiredId(typeof record.adapterVersionId === "string" ? record.adapterVersionId : undefined, "routeFence.adapterVersionId");
  const accountRouteKind = persistedKnownAccountRouteKind(record.accountRouteKind);
  if (!accountRouteKind) throw new BadRequestException("routeFence.accountRouteKind is invalid");
  if (loginProofReason && accountRouteKind !== "EXISTING_CREDENTIAL") throw new BadRequestException("LOGIN_PROOF_ONLY routeFence requires EXISTING_CREDENTIAL");
  return Object.freeze({
    requiredRoute: "KNOWN" as const,
    requiredReasonCode: loginProofReason ? VNEXT_LOGIN_PROOF_ROUTE_REASON : "VNEXT_SEMANTIC_ADAPTER_READY" as const,
    adapterVersionId,
    accountRouteKind,
    executorKind: "BOUNDED_ADAPTIVE_AGENT" as const,
  });
}
function normalizeAccountRecovery(
  input: SubmitPlacementConveyorInput,
  context: { ownership: ProjectConveyorOwnership | null; allowedEffects: "LIVE" | "READONLY"; executionScope: AgentExecutionScope; routeFence: PlacementConveyorRouteFence | null; existingAccountsByDomain: Record<string, NormalizedExistingAccount>; approvedPlacement: unknown },
): AccountRecoveryMarker | null {
  const marker = parseAccountRecoveryMarker(input.accountRecovery);
  if (marker === null) return null;
  const accounts = Object.values(context.existingAccountsByDomain);
  if (marker === "INVALID" || !context.ownership || context.allowedEffects !== "LIVE" || context.executionScope !== "FULL_FLOW"
    || context.routeFence?.requiredRoute !== "UNKNOWN" || context.approvedPlacement || accounts.length !== 1
    || accounts[0]!.credentialId !== marker.credentialId || (accounts[0]!.credentialAccessKind ?? "SEMANTIC_BROWSER_LOGIN") !== "SEMANTIC_BROWSER_LOGIN") {
    throw new BadRequestException("ACCOUNT_RECOVERY_ENVELOPE_INVALID");
  }
  return marker;
}
/** Reauthorization. A recovery whose LOGIN_SUBMIT was dispatched (or whose
 * dispatch is uncertain) consumes the credential's recovery eligibility; a
 * repeat is a second login on the site and needs a new owner decision, recorded
 * as one AccountRecoveryReauthorization bound to the latest history and carrying
 * the request's key (account-recovery-reauthorization.ts). Without such a record
 * repeats are refused with ACCOUNT_RECOVERY_REAUTHORIZATION_REQUIRED. */
export const ACCOUNT_RECOVERY_REAUTHORIZATION = "EXPLICIT_ONE_TIME_RECORD" as const;

/** Concurrency and consumption, separate from replay: at most one non-terminal
 * recovery per credential and per site, and no new recovery once a prior one
 * for the credential dispatched a login, unless one matching reauthorization
 * record admits it. A prior recovery that ended before any LOGIN_SUBMIT dispatch
 * (refused, not started, cancelled) consumes nothing. */
export async function accountRecoveryPriorUseRefusal(db: Pick<Prisma.TransactionClient, "placementConveyor"> & Partial<Pick<Prisma.TransactionClient, "accountRecoveryReauthorization" | "siteAccountCredential" | "accountActivationAuthorization">>, credentialId: string, siteId: string, admission?: ReauthorizationAdmission) {
  return (await accountRecoveryPriorUse(db, credentialId, siteId, admission)).refusal;
}
async function accountRecoveryPriorUse(db: Pick<Prisma.TransactionClient, "placementConveyor"> & Partial<Pick<Prisma.TransactionClient, "accountRecoveryReauthorization" | "siteAccountCredential" | "accountActivationAuthorization">>, credentialId: string, siteId: string, admission?: ReauthorizationAdmission) {
  const prior = await db.placementConveyor.findMany({
    where: { policy: { path: ["accountRecovery", "credentialId"], equals: credentialId } },
    select: { id: true, attempts: { select: { status: true, placementMutationIntents: { select: { operation: true, status: true, dispatchedAt: true } } } } },
  });
  const siteOpen = await db.placementConveyor.findFirst({
    where: { policy: { path: ["accountRecovery", "mode"], equals: "ACCOUNT_ONLY" }, attempts: { some: { siteId, status: { in: ["PENDING", "RUNNING"] } } } },
    select: { id: true },
  });
  if (siteOpen || prior.some((conveyor) => conveyor.attempts.some((attempt) => ["PENDING", "RUNNING"].includes(attempt.status)))) return { refusal: "ACCOUNT_RECOVERY_IN_PROGRESS" as const, reauthorization: null };
  const consumed = prior.some((conveyor) => conveyor.attempts.some((attempt) => (attempt.placementMutationIntents ?? []).some(recoveryLoginUsed)));
  if (!consumed) return { refusal: null, reauthorization: null };
  const reauthorization = admission?.requestKey && db.accountRecoveryReauthorization && db.siteAccountCredential
    ? await matchingReauthorization(db as Pick<Prisma.TransactionClient, "placementConveyor" | "accountRecoveryReauthorization" | "siteAccountCredential"> & Partial<Pick<Prisma.TransactionClient, "accountActivationAuthorization">>, credentialId, siteId, admission)
    : null;
  return reauthorization ? { refusal: null, reauthorization } : { refusal: "ACCOUNT_RECOVERY_REAUTHORIZATION_REQUIRED" as const, reauthorization: null };
}

/** One recovery at a time per credential and per site, re-checked under
 * advisory locks inside the conveyor-creating transaction. */
export async function assertAccountRecoveryAvailableTx(tx: Prisma.TransactionClient, marker: AccountRecoveryMarker, siteId: string, admission?: ReauthorizationAdmission) {
  // A login recovery only: an activation is admitted by assertAccountActivationAvailableTx and its own record, never here.
  if (marker.mode !== "ACCOUNT_ONLY") throw new ConflictException("ACCOUNT_RECOVERY_MODE_INVALID");
  await tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${`account-recovery:credential:${marker.credentialId}`}))`);
  await tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${`account-recovery:site:${siteId}`}))`);
  const credential = await tx.siteAccountCredential.findUnique({ where: { id: marker.credentialId }, select: { siteId: true, status: true, confirmedAt: true } });
  if (!credential || credential.siteId !== siteId || credential.status !== "submitted" || credential.confirmedAt) throw new ConflictException("ACCOUNT_RECOVERY_CREDENTIAL_CHANGED");
  const use = await accountRecoveryPriorUse(tx, marker.credentialId, siteId, admission);
  if (use.refusal) throw new ConflictException(use.refusal);
  const open = await tx.placementConveyorAttempt.findFirst({ where: { siteId, status: { in: ["PENDING", "RUNNING"] } }, select: { id: true } });
  if (open) throw new ConflictException("ACCOUNT_RECOVERY_SITE_ATTEMPT_CONFLICT");
  // The record this conveyor will consume, if a reauthorization admitted it.
  return use.reauthorization ?? undefined;
}
/** An owner-authorized activation (marker ACTIVATION_ONLY): one at a time per credential and per site, re-checked under
 * the same advisory locks inside the conveyor-creating transaction, admitted only by one matching
 * AccountActivationAuthorization (account-activation-authorization.ts), which the caller then consumes. */
export async function assertAccountActivationAvailableTx(tx: Prisma.TransactionClient, marker: AccountRecoveryMarker, siteId: string, domain: string, admission: ActivationAdmission) {
  if (marker.mode !== "ACTIVATION_ONLY") throw new ConflictException("ACCOUNT_ACTIVATION_MODE_INVALID");
  await tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${`account-recovery:credential:${marker.credentialId}`}))`);
  await tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${`account-recovery:site:${siteId}`}))`);
  const credential = await tx.siteAccountCredential.findUnique({ where: { id: marker.credentialId }, select: { siteId: true, status: true, confirmedAt: true } });
  if (!credential || credential.siteId !== siteId || credential.status !== "submitted" || credential.confirmedAt) throw new ConflictException("ACCOUNT_RECOVERY_CREDENTIAL_CHANGED");
  const prior = await tx.placementConveyor.findMany({
    where: { policy: { path: ["accountRecovery", "credentialId"], equals: marker.credentialId } },
    select: { attempts: { select: { status: true } } },
  });
  if (prior.some((conveyor) => conveyor.attempts.some((attempt) => ["PENDING", "RUNNING"].includes(attempt.status)))) throw new ConflictException("ACCOUNT_RECOVERY_IN_PROGRESS");
  const open = await tx.placementConveyorAttempt.findFirst({ where: { siteId, status: { in: ["PENDING", "RUNNING"] } }, select: { id: true } });
  if (open) throw new ConflictException("ACCOUNT_RECOVERY_SITE_ATTEMPT_CONFLICT");
  const row = await matchingActivation(tx, { credentialId: marker.credentialId, siteId, domain, reservationLifecycleId: marker.reservationLifecycleId }, admission);
  if (!row) throw new ConflictException("ACCOUNT_ACTIVATION_AUTHORIZATION_REQUIRED");
  return row;
}

/** Preflight outside the transaction (the U2 request): the same match, without consuming anything. */
export async function accountActivationAdmissionRefusal(db: Prisma.TransactionClient, marker: AccountRecoveryMarker, siteId: string, domain: string, admission: ActivationAdmission) {
  if (marker.mode !== "ACTIVATION_ONLY") return "ACCOUNT_ACTIVATION_MODE_INVALID" as const;
  const open = await db.placementConveyorAttempt.findFirst({ where: { siteId, status: { in: ["PENDING", "RUNNING"] } }, select: { id: true } });
  if (open) return "ACCOUNT_RECOVERY_SITE_ATTEMPT_CONFLICT" as const;
  return await matchingActivation(db, { credentialId: marker.credentialId, siteId, domain, reservationLifecycleId: marker.reservationLifecycleId }, admission) ? null : "ACCOUNT_ACTIVATION_AUTHORIZATION_REQUIRED" as const;
}
function requiredId(value: string | undefined, name: string) { const id = value?.trim(); if (!id || id.length > 200 || /[\r\n\0]/u.test(id)) throw new BadRequestException(`${name} is invalid`); return id; }
function normalizeControlReason(value: string | undefined) { if (value === undefined) return undefined; const reason = value.trim(); if (!reason || reason.length > 1000 || /\0/u.test(reason)) throw new BadRequestException("reason must contain 1-1000 safe characters"); return reason; }
function normalizeExistingAccounts(input: ExistingAccountPlacementInput[] | undefined, domains: string[], scope: AgentExecutionScope, candidateCanaryLoginDiscovery = false) {
  const contract = executionScopeContract(scope);
  if (!input?.length) {
    if (contract.requiresExistingAccount) throw new BadRequestException(`${scope} requires confirmed existingAccounts for every domain`);
    return {};
  }
  if (!contract.allowsExistingAccount) throw new BadRequestException(`${scope} does not accept existingAccounts`);
  const allowed = new Set(domains); const result: Record<string, NormalizedExistingAccount> = {};
  for (const raw of input) {
    const domain = normalizeConveyorDomain(raw.domain);
    if (!allowed.has(domain) || result[domain]) throw new BadRequestException("existingAccounts must map once to an admitted domain");
    const credentialId = requiredId(raw.credentialId, "credentialId");
    const credentialAccessKind = raw.credentialAccessKind ?? "SEMANTIC_BROWSER_LOGIN";
    if (!["SEMANTIC_BROWSER_LOGIN", "TYPED_API_TOKEN"].includes(credentialAccessKind)) throw new BadRequestException("credentialAccessKind is invalid");
    let loginEntrypoint: string | undefined;
    const boundedCandidateDiscovery = candidateCanaryLoginDiscovery && raw.loginEntrypoint === undefined
      && raw.placementHint?.allowCurrentDiscovery === true
      && /^candidate-canary:[a-f0-9]{64}$/u.test(raw.placementHint.historicalEvidenceRef ?? "");
    if (credentialAccessKind === "SEMANTIC_BROWSER_LOGIN") loginEntrypoint = trustedLoginEntrypoint(raw.loginEntrypoint, domain, boundedCandidateDiscovery);
    else if (raw.loginEntrypoint !== undefined) throw new BadRequestException("TYPED_API_TOKEN must not carry a browser loginEntrypoint");
    const hint = raw.placementHint;
    const lineages: AccountLineage[] = ["SAME_ACCOUNT_PROVEN", "ACCOUNT_LINEAGE_COMPATIBLE", "ACCOUNT_LINEAGE_UNKNOWN", "ACCOUNT_LINEAGE_MISMATCH"];
    if (!hint || !lineages.includes(hint.accountLineage) || !hint.historicalEvidenceRef?.trim() || hint.historicalEvidenceRef.length > 256) throw new BadRequestException("placementHint lineage/evidence is invalid");
    const placementHint: AgentPlacementHint = {
      historicalEvidenceRef: hint.historicalEvidenceRef.trim(), accountLineage: hint.accountLineage,
      ...(hint.preferredEditUrl ? { preferredEditUrl: sameHostHttpsUrl(hint.preferredEditUrl, domain, "preferredEditUrl") } : {}),
      ...(boundedHint(hint.websiteFieldHint) ? { websiteFieldHint: boundedHint(hint.websiteFieldHint) } : {}),
      ...(boundedHint(hint.saveControlHint) ? { saveControlHint: boundedHint(hint.saveControlHint) } : {}),
      ...(hint.expectedPublicProfileUrl ? { expectedPublicProfileUrl: sameHostHttpsUrl(hint.expectedPublicProfileUrl, domain, "expectedPublicProfileUrl") } : {}),
      ...(hint.expectedPublicProfilePattern ? { expectedPublicProfilePattern: safePublicPattern(hint.expectedPublicProfilePattern) } : {}),
      allowCurrentDiscovery: hint.allowCurrentDiscovery === true,
      ...(hint.groupActionHistory === "GROUP_ACTION_NO_EFFECT" ? { groupActionHistory: hint.groupActionHistory } : {})
    };
    if (!placementHint.preferredEditUrl && !placementHint.allowCurrentDiscovery) throw new BadRequestException("placementHint needs preferredEditUrl or current discovery");
    const historicalIdentityUsable = ["SAME_ACCOUNT_PROVEN", "ACCOUNT_LINEAGE_COMPATIBLE"].includes(placementHint.accountLineage);
    if (scope === "FULL_FLOW" && !placementHint.allowCurrentDiscovery && !placementHint.expectedPublicProfilePattern && !(historicalIdentityUsable && placementHint.expectedPublicProfileUrl)) throw new BadRequestException("placementHint needs current discovery or an account-safe public identity hint");
    result[domain] = { credentialId, credentialAccessKind, ...(loginEntrypoint ? { loginEntrypoint } : {}), loginIdentifierRef: raw.loginIdentifierRef === "USERNAME" ? "USERNAME" : "EMAIL", placementHint };
  }
  // A confirmed account is a capability, not an admission mode. Domains
  // without one remain eligible for the canonical fresh-registration path.
  return result;
}
function persistedExistingAccount(policy: Record<string, unknown>, domain: string): NormalizedExistingAccount | null { const map = policy.existingAccountsByDomain; if (!map || typeof map !== "object" || Array.isArray(map)) return null; const value = (map as Record<string, unknown>)[domain]; if (!value || typeof value !== "object" || Array.isArray(value)) return null; return value as NormalizedExistingAccount; }
function approvedPlacementInput(input: unknown, expected: { domain: string; targetUrl?: string }) {
  try {
    return normalizeApprovedPlacementMaterialization(input, expected);
  } catch (error) {
    throw new BadRequestException(error instanceof Error ? error.message : "APPROVED_PLACEMENT_INVALID");
  }
}
function exactPersistedRegistrationSubmissions(value: unknown): 0 | 1 | null { return value === 0 || value === 1 ? value : null; }
function persistedKnownAccountRouteKind(value: unknown): "ACCOUNTLESS" | "EXISTING_CREDENTIAL" | "FRESH_REGISTRATION" | null {
  return value === "ACCOUNTLESS" || value === "EXISTING_CREDENTIAL" || value === "FRESH_REGISTRATION" ? value : null;
}
function persistedRouteFence(policy: Record<string, unknown>): Record<string, unknown> | null {
  const value = policy.routeFence;
  if (value === undefined || value === null) return null;
  return typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : { invalid: true };
}
function routeSatisfiesFence(route: ConveyorExecutionRoute, fence: Record<string, unknown> | null) {
  if (!fence) return true;
  if (fence.requiredRoute === "UNKNOWN") return route.route === "UNKNOWN"
    && route.reasonCode === "VNEXT_CANDIDATE_READY"
    && route.candidateId === fence.candidateId
    && route.candidateRef === fence.candidateRef
    && route.candidateHash === fence.candidateHash
    && route.executorKind === fence.executorKind;
  return fence.requiredRoute === "KNOWN"
    && route.route === "KNOWN"
    && (fence.requiredReasonCode === "VNEXT_SEMANTIC_ADAPTER_READY" || fence.requiredReasonCode === VNEXT_LOGIN_PROOF_ROUTE_REASON)
    && route.reasonCode === fence.requiredReasonCode
    && typeof fence.adapterVersionId === "string"
    && route.adapterVersionId === fence.adapterVersionId
    && route.accountRouteKind === fence.accountRouteKind
    && route.executorKind === fence.executorKind;
}
function isApprovedLiveVNextRoute(route: ConveyorExecutionRoute, accountProof = false) {
  const approvedAdapter = route.route === "KNOWN"
    && (route.reasonCode === "VNEXT_SEMANTIC_ADAPTER_READY"
      || accountProof && route.reasonCode === VNEXT_LOGIN_PROOF_ROUTE_REASON && route.accountRouteKind === "EXISTING_CREDENTIAL")
    && route.executorKind === "BOUNDED_ADAPTIVE_AGENT"
    && typeof route.adapterVersionId === "string"
    && route.adapterVersionId.length > 0
    && ["ACCOUNTLESS", "EXISTING_CREDENTIAL", "FRESH_REGISTRATION"].includes(route.accountRouteKind ?? "");
  const candidate = route.route === "UNKNOWN"
    && route.reasonCode === "VNEXT_CANDIDATE_READY"
    && route.executorKind === "BOUNDED_ADAPTIVE_AGENT"
    && typeof route.candidateId === "string"
    && typeof route.candidateRef === "string"
    && typeof route.candidateHash === "string";
  return approvedAdapter || candidate;
}
function applyCandidateCanaryRouteFence(route: ConveyorExecutionRoute, fence: Record<string, unknown> | null): ConveyorExecutionRoute {
  if (fence?.requiredRoute !== "UNKNOWN") return route;
  if (route.route !== "UNKNOWN" || !["NO_EXACT_ADAPTER", "EXACT_ADAPTER_NOT_EXECUTABLE", "VNEXT_CANDIDATE_READY"].includes(route.reasonCode)) return route;
  return {
    route: "UNKNOWN",
    reasonCode: "VNEXT_CANDIDATE_READY",
    adapterEligibilityClass: route.adapterEligibilityClass,
    executorKind: "BOUNDED_ADAPTIVE_AGENT",
    candidateId: typeof fence.candidateId === "string" ? fence.candidateId : undefined,
    candidateRef: typeof fence.candidateRef === "string" ? fence.candidateRef : undefined,
    candidateHash: typeof fence.candidateHash === "string" ? fence.candidateHash : undefined,
  };
}
function sameHostHttpsUrl(raw: string, domain: string, name: string) { try { const url = new URL(raw); if (url.protocol !== "https:" || url.username || url.password || url.port || canonicalHost(url.hostname) !== canonicalHost(domain)) throw new Error(); return `${url.origin}${url.pathname}${url.search}`; } catch { throw new BadRequestException(`${name} must be a same-host HTTPS URL`); } }
function trustedLoginEntrypoint(raw: string | undefined, domain: string, allowCandidateDiscovery = false) { if (!raw) { if (allowCandidateDiscovery) return undefined; throw new BadRequestException("loginEntrypoint is required for SEMANTIC_BROWSER_LOGIN"); } const value = sameHostHttpsUrl(raw, domain, "loginEntrypoint"); const url = new URL(value); if (url.search || url.hash || url.pathname.length > 512) throw new BadRequestException("loginEntrypoint must be a bounded same-host HTTPS path without query data"); return value; }
function boundedHint(value: string | undefined) { const result = value?.trim(); if (!result) return undefined; if (result.length > 120 || /[<>#[\]=\r\n\0]/u.test(result) || result.includes("//")) throw new BadRequestException("semantic hint must be a non-executable label"); return result; }
function safePublicPattern(value: string) { const result = value.trim(); if (result.length > 200 || !/^\/(?:[A-Za-z0-9._~-]+|\{owner\})(?:\/(?:[A-Za-z0-9._~-]+|\{owner\}))*\/?$/u.test(result) || (result.match(/\{owner\}/gu)?.length ?? 0) > 1) throw new BadRequestException("expectedPublicProfilePattern is invalid"); return result; }
function canonicalHost(value: string) { return value.trim().toLowerCase().replace(/^www\./u, ""); }
function boundedNumber(value: number | undefined, fallback: number, min: number, max: number, name: string) { const result = value ?? fallback; if (!Number.isFinite(result) || result < min || result > max) throw new BadRequestException(`${name} must be ${min}..${max}`); return result; }
function boundedInteger(value: number | undefined, fallback: number, min: number, max: number, name: string) { const result = value ?? fallback; if (!Number.isInteger(result) || result < min || result > max) throw new BadRequestException(`${name} must be ${min}..${max}`); return result; }
function hash(value: unknown) { return createHash("sha256").update(JSON.stringify(value)).digest("hex"); }
/**
 * Root2734: the conveyor half of the optional login e-mail confirmation capability. It exists only on ONE fenced,
 * project-owned LIVE run of exactly one bound browser account, parses with the strict shared parser, names exactly that
 * bound credential and the one domain as its host, and has not expired. The run is either
 * - the ACCOUNT_PROOF login-only proof (KNOWN EXISTING_CREDENTIAL route; the caller additionally bounds the capability by
 *   the proof authority's own expiry), or
 * - a FULL_FLOW project canary whose fence is a KNOWN EXISTING_CREDENTIAL route or a candidate (UNKNOWN) route; a candidate
 *   fence carries no account kind, and its one bound existing account is what makes it an existing-credential route (the
 *   candidate's registration ceiling is then forced to 0 below).
 * The claim hands it to the worker for the CLEAN_LOGIN work only. Any failure is one fixed 400.
 */
function loginEmailConfirmationForScope(raw: unknown, scope: Readonly<{
  executionScope: string; allowedEffects: string; ownership: unknown; routeFence: PlacementConveyorRouteFence | null; domains: string[];
  existingAccountsByDomain: Record<string, NormalizedExistingAccount>;
}>): LoginEmailConfirmationCapability {
  const capability = parseLoginEmailConfirmationCapability(raw);
  const accounts = Object.values(scope.existingAccountsByDomain);
  const existingCredentialFence = scope.routeFence?.requiredRoute === "KNOWN" && scope.routeFence.accountRouteKind === "EXISTING_CREDENTIAL";
  const fenceAllowed = scope.executionScope === "ACCOUNT_PROOF" ? existingCredentialFence
    : scope.executionScope === "FULL_FLOW" && (existingCredentialFence || scope.routeFence?.requiredRoute === "UNKNOWN");
  if (!capability || !fenceAllowed || scope.allowedEffects !== "LIVE" || !scope.ownership
    || scope.domains.length !== 1 || accounts.length !== 1 || accounts[0]!.credentialAccessKind === "TYPED_API_TOKEN"
    || capability.credentialRef !== accounts[0]!.credentialId || capability.siteHost !== scope.domains[0]
    || !(Date.parse(capability.expiresAt) > Date.now())) {
    throw new BadRequestException("LOGIN_EMAIL_CONFIRMATION_CAPABILITY_INVALID");
  }
  return capability;
}

const ACKNOWLEDGED_REGISTRATION_PREDECESSOR_REF_PATTERN = /^account-ref:[a-f0-9]{64}$/u;

function validInputAcknowledgedRegistrationPredecessors(value: unknown): value is ReadonlyArray<string> {
  return Array.isArray(value)
    && value.length >= 1
    && value.length <= 256
    && value.every((entry) => typeof entry === "string" && ACKNOWLEDGED_REGISTRATION_PREDECESSOR_REF_PATTERN.test(entry));
}

function validPersistedAcknowledgedRegistrationPredecessors(value: unknown): value is ReadonlyArray<string> {
  return validInputAcknowledgedRegistrationPredecessors(value)
    && value.every((entry, index) => index === 0 || value[index - 1]! < entry);
}

function acknowledgedRegistrationPredecessorsForScope(raw: unknown, scope: Readonly<{
  executionScope: string;
  allowedEffects: string;
  ownership: unknown;
  routeFence: PlacementConveyorRouteFence | null;
  domains: string[];
  existingAccountsByDomain: Record<string, NormalizedExistingAccount>;
  maxRegistrationSubmissions: number;
  accountRecovery: unknown;
  accountRecoveryRequestKey: unknown;
  loginEmailConfirmation: unknown;
}>): ReadonlyArray<string> {
  const knownFreshFence = scope.routeFence?.requiredRoute === "KNOWN"
    && scope.routeFence.requiredReasonCode === "VNEXT_SEMANTIC_ADAPTER_READY"
    && scope.routeFence.accountRouteKind === "FRESH_REGISTRATION";
  const candidateFence = scope.routeFence?.requiredRoute === "UNKNOWN";
  if (
    !validInputAcknowledgedRegistrationPredecessors(raw)
    || !(knownFreshFence || candidateFence)
    || scope.executionScope !== "FULL_FLOW"
    || scope.allowedEffects !== "LIVE"
    || !scope.ownership
    || scope.domains.length !== 1
    || Object.keys(scope.existingAccountsByDomain).length !== 0
    || scope.maxRegistrationSubmissions !== 1
    || Boolean(scope.accountRecovery)
    || Boolean(scope.accountRecoveryRequestKey)
    || Boolean(scope.loginEmailConfirmation)
  ) {
    throw new BadRequestException("ACKNOWLEDGED_REGISTRATION_PREDECESSORS_INVALID");
  }
  return Object.freeze([...new Set(raw)].sort());
}

function assertSameIntent(existing: { id: string; policy: unknown }, intentHash: string) { if (policyRecord(existing.policy).intentHash !== intentHash) throw new ConflictException("Idempotency-Key is already bound to another conveyor intent"); return existing.id; }
function policyRecord(input: unknown) { return input && typeof input === "object" && !Array.isArray(input) ? input as Record<string, unknown> : {}; }
function publicPolicy(input: unknown) { const policy = policyRecord(input); const shadow = policyRecord(policy.shadowManifest); const adapterFactory = policyRecord(policy.adapterFactoryManifest); return { schemaVersion: policy.schemaVersion, targetLinkId: policy.targetLinkId, executionScope: normalizePersistedExecutionScope(policy.executionScope), allowedEffects: policy.allowedEffects === "READONLY" ? "READONLY" : "LIVE", shadowManifestHash: typeof shadow.manifestHash === "string" ? shadow.manifestHash : null, adapterFactoryManifestHash: typeof adapterFactory.manifestHash === "string" ? adapterFactory.manifestHash : null, routeFence: persistedRouteFence(policy), providerCostForecast: parseProjectRouteCostForecast(policy.providerCostForecast), captchaSolves: policy.captchaSolves, perDomainAiBudgetUsd: policy.perDomainAiBudgetUsd, globalAiBudgetUsd: policy.globalAiBudgetUsd, maxRegistrationSubmissions: policy.maxRegistrationSubmissions, maxPlacementMutations: policy.maxPlacementMutations, concurrency: policy.concurrency, admission: policy.admission, ...(policy.accountRecovery !== undefined ? { accountRecovery: policy.accountRecovery } : {}) }; }
function normalizeExecutionScope(value: AgentExecutionScope | undefined): AgentExecutionScope { try { return normalizeCanonicalExecutionScope(value); } catch { throw new BadRequestException("executionScope must be FULL_FLOW, ACCOUNT_PROOF, REGISTRATION_ONLY, ANONYMOUS_READONLY_RESEARCH, or EXISTING_ACCOUNT_READONLY_DISCOVERY"); } }
function normalizePersistedExecutionScope(value: unknown): AgentExecutionScope { return normalizeCanonicalExecutionScope(value); }
function numberValue(value: unknown, fallback: number) { return typeof value === "number" && Number.isFinite(value) ? value : fallback; }
function latestAttempts<T extends { inputIndex: number; attemptNumber: number }>(attempts: T[]) { const latest = new Map<number, T>(); for (const attempt of attempts) if (!latest.has(attempt.inputIndex) || latest.get(attempt.inputIndex)!.attemptNumber < attempt.attemptNumber) latest.set(attempt.inputIndex, attempt); return [...latest.values()].sort((left, right) => left.inputIndex - right.inputIndex); }
function publicAttempt(attempt: { id: string; domain: string; inputIndex: number; attemptNumber: number; platformRunId?: string | null; route: string; stage: string; status: string; outcome: string | null; blockerCode: string | null; blockerDetail?: unknown; aiCalls: number; inputTokens: number; outputTokens: number; costUsd: unknown; durationMs: number; registrationSubmits: number; accountProven: boolean; placementWrites: number; verifiedPublic: boolean; operatorInterventions: number; adapterVersionId: string | null; startedAt: Date | null; finishedAt: Date | null }, adapterCandidate: ReturnType<typeof safeAdapterCandidate> = null) { return { domain: attempt.domain, inputIndex: attempt.inputIndex, route: attempt.route, ...publicRouteTelemetry(attempt.blockerDetail), stage: attempt.stage, outcome: attempt.outcome, adapterFactoryOutcome: adapterFactoryOutcome(attempt, adapterCandidate), blocker: attempt.blockerCode, failure: projectPipelineFailure(attempt.blockerCode, attempt.outcome), aiCalls: attempt.aiCalls, inputTokens: attempt.inputTokens, outputTokens: attempt.outputTokens, aiCostUsd: Number(attempt.costUsd), durationMs: attempt.durationMs, registrationSubmits: attempt.registrationSubmits, accountProven: attempt.accountProven, placementWrites: attempt.placementWrites, verifiedPublic: attempt.verifiedPublic, operatorInterventions: attempt.operatorInterventions, adapterVersionId: attempt.adapterVersionId, adapterCandidate, attempt: { id: attempt.id, number: attempt.attemptNumber, status: attempt.status, startedAt: attempt.startedAt, finishedAt: attempt.finishedAt } }; }
function adapterFactoryOutcome(attempt: { status: string; outcome: string | null; registrationSubmits: number; accountProven: boolean; verifiedPublic: boolean }, candidate: ReturnType<typeof safeAdapterCandidate>): AdapterFactoryDomainOutcome {
  if (attempt.status !== "TERMINAL") return "PROCESSING";
  if (attempt.verifiedPublic || attempt.outcome === "VERIFIED_PUBLIC") return "VERIFIED_PUBLIC";
  if (attempt.accountProven) return "ACCOUNT_PROVEN_ONLY";
  if (attempt.registrationSubmits > 0) return "REGISTRATION_ONLY";
  if (candidate) return "ADAPTER_CANDIDATE_READY";
  if (attempt.outcome === "POLICY_BLOCKED") return "POLICY_BLOCKED";
  if (attempt.outcome === "UNSUPPORTED") return "UNSUPPORTED";
  if (attempt.outcome === "SITE_BROKEN") return "SITE_BROKEN";
  return "ADAPTER_RESEARCH_FAILED";
}
function safeAdapterCandidate(input: unknown) {
  const value = policyRecord(input);
  const states = ["DRAFT", "STATIC_VALIDATED", "REPLAY_VALIDATED", "LIVE_VERIFIED"] as const;
  if (value.schemaVersion !== "adapter-research-candidate/v1" || typeof value.candidateRef !== "string" || !/^adapter-research:[a-f0-9]{64}$/u.test(value.candidateRef) || !states.includes(value.state as never) || value.routability !== "UNKNOWN" || !["NOT_ELIGIBLE", "PENDING"].includes(String(value.certification))) return null;
  const route = Array.isArray(value.route) ? value.route : [];
  return { candidateRef: value.candidateRef, state: value.state as typeof states[number], routability: "UNKNOWN" as const, certification: value.certification as "NOT_ELIGIBLE" | "PENDING", routeStages: Math.min(route.length, 16) };
}
function publicRouteTelemetry(input: unknown) { const value = policyRecord(input); return { routeReason: safeTelemetry(value.routeReason), adapterEligibilityClass: safeTelemetry(value.adapterEligibilityClass), executorKind: safeTelemetry(value.executorKind), intelligenceDisposition: safeTelemetry(value.intelligenceDisposition), researchBlocker: safeTelemetry(value.researchBlocker), registrationComplexity: safeTelemetry(value.registrationComplexity), qualificationEvidenceStatus: safeTelemetry(value.qualificationEvidenceStatus), qualificationEvidenceId: safeOpaqueId(value.qualificationEvidenceId), browserFallbackUsed: value.browserFallbackUsed === true, registrationSettlement: safeRegistrationSettlement(value.registrationSettlement), credentialAllocated: value.credentialAllocated === true, authenticatedPlacementDiscoveryInvoked: value.authenticatedPlacementDiscoveryInvoked === true, placementSurfaceFound: value.placementSurfaceFound === true, placementPattern: safeTelemetry(value.placementPattern), writableWebsiteTarget: value.writableWebsiteTarget === true, commitMechanism: safeTelemetry(value.commitMechanism), currentRuntimeSupport: safeTelemetry(value.currentRuntimeSupport), publicIdentityReadiness: safeTelemetry(value.publicIdentityReadiness), readyWithCurrentRuntime: value.readyWithCurrentRuntime === true, authenticatedSurfacePaths: safePathList(value.authenticatedSurfacePaths), placementDiscoveryBlocker: safeTelemetry(value.placementDiscoveryBlocker), placementSemanticCandidates: safeTelemetryList(value.placementSemanticCandidates) }; }
function safeTelemetry(value: unknown) { return typeof value === "string" && /^[A-Z0-9_:.-]{1,128}$/u.test(value) ? value : null; }
function safeOpaqueId(value: unknown) { return typeof value === "string" && /^[A-Za-z0-9_-]{1,200}$/u.test(value) ? value : null; }
function safeTelemetryList(value: unknown) { return Array.isArray(value) ? value.flatMap((item) => { const safe = safeTelemetry(item); return safe ? [safe] : []; }).slice(0, 8) : []; }
function safeRegistrationSettlement(input: unknown) {
  const value = policyRecord(input); if (value.attempted !== true) return null;
  const snapshots = Array.isArray(value.snapshots) ? value.snapshots.slice(0, 3).map((raw) => {
    const snapshot = policyRecord(raw); const forms = Array.isArray(snapshot.candidateForms) ? snapshot.candidateForms.slice(0, 4).map(safeRegistrationForm).filter(Boolean) : [];
    return { candidateForms: forms, selectedForm: safeRegistrationForm(snapshot.selectedForm), ownershipAmbiguous: snapshot.ownershipAmbiguous === true, currentChallengeState: safeTelemetry(snapshot.currentChallengeState), registrationContextConfidence: safeTelemetry(snapshot.registrationContextConfidence) };
  }) : [];
  return {
    schemaVersion: "registration-settlement-v1",
    attempted: true,
    observations: safeBoundedInteger(value.observations, 0, 3),
    completionReason: safeTelemetry(value.completionReason),
    failureReason: safeTelemetry(value.failureReason),
    subreason: safeTelemetry(value.subreason),
    snapshotFailureClass: safeTelemetry(value.snapshotFailureClass),
    semanticFormCandidates: safeBoundedIntegerList(value.semanticFormCandidates, 0, 20, 3),
    fieldSetEvolution: Array.isArray(value.fieldSetEvolution) ? value.fieldSetEvolution.slice(0, 3).map(safeTelemetryList) : [],
    selectedOwningForm: safeOpaqueFingerprint(value.selectedOwningForm),
    staleReplacedClipAount: safeBoundedInteger(value.staleReplacedClipAount, 0, 8),
    snapshots
  };
}
function safeRegistrationForm(input: unknown) { const value = policyRecord(input); const fingerprint = safeOpaqueFingerprint(value.fingerprint); if (!fingerprint) return null; const roles = safeTelemetryList(value.roles); const presence = policyRecord(value.rolePresence); return { fingerprint, methodClass: safeTelemetry(value.methodClass), actionClass: safeTelemetry(value.actionClass), roles, rolePresence: { EMAIL: presence.EMAIL === true, USERNAME: presence.USERNAME === true, PASSWORD: presence.PASSWORD === true, PASSWORD_CONFIRMATION: presence.PASSWORD_CONFIRMATION === true }, ownedSubmitPresent: value.ownedSubmitPresent === true }; }
function safeOpaqueFingerprint(value: unknown) { return typeof value === "string" && /^[a-f0-9]{24}$/u.test(value) ? value : null; }
function safeBoundedInteger(value: unknown, min: number, max: number) { return Number.isInteger(value) && Number(value) >= min && Number(value) <= max ? Number(value) : 0; }
function safeBoundedIntegerList(value: unknown, min: number, max: number, limit: number) { return Array.isArray(value) ? value.slice(0, limit).map((item) => safeBoundedInteger(item, min, max)) : []; }
function safePathList(value: unknown) { return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string" && /^\/[A-Za-z0-9._~!$&'()*+,;=:@%/-]{0,511}$/u.test(item)).slice(0, 4) : []; }
async function terminalizeStoppedNeverStartedAttemptsTx(
  tx: Pick<Prisma.TransactionClient, "placementConveyorAttempt">,
  input: { conveyorId?: string; now: Date; limit: number },
) {
  const candidates = await tx.placementConveyorAttempt.findMany({
    where: {
      ...(input.conveyorId ? { conveyorId: input.conveyorId } : {}),
      status: "PENDING",
      stage: { in: ["ADMISSION", "QUEUED"] },
      startedAt: null,
      platformRunId: null,
      leaseOwner: null,
      leaseExpiresAt: null,
      registrationSubmits: 0,
      accountProven: false,
      placementWrites: 0,
      verifiedPublic: false,
      placementMutationIntents: { none: {} },
      conveyor: { status: "STOPPED", projectRunId: null },
    },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    take: input.limit,
    select: { id: true },
  });
  if (!candidates.length) return 0;
  const updated = await tx.placementConveyorAttempt.updateMany({
    where: {
      id: { in: candidates.map((attempt) => attempt.id) },
      status: "PENDING",
      startedAt: null,
      platformRunId: null,
      leaseOwner: null,
      leaseExpiresAt: null,
      registrationSubmits: 0,
      accountProven: false,
      placementWrites: 0,
      verifiedPublic: false,
      placementMutationIntents: { none: {} },
      conveyor: { status: "STOPPED", projectRunId: null },
    },
    data: {
      stage: "TERMINAL",
      status: "TERMINAL",
      outcome: "INTERNAL_ERROR",
      blockerCode: "PARENT_CONVEYOR_STOPPED_BEFORE_START",
      finishedAt: input.now,
      durationMs: 0,
    },
  });
  return updated.count;
}
function sum<T extends Record<K, number>, K extends keyof T>(items: T[], key: K) { return items.reduce((total, item) => total + item[key], 0); }
function terminalStage(outcome: PlacementConveyorOutcome) { if (outcome === "VERIFIED_PUBLIC" || outcome === "VERIFICATION_FAILED") return "PUBLIC_VERIFICATION"; if (outcome === "PLACEMENT_FAILED") return "PLACEMENT"; if (outcome === "LOGIN_FAILED") return "LOGIN"; if (["REGISTRATION_COMPLETE", "REGISTRATION_FAILED"].includes(outcome)) return "REGISTRATION"; return "TERMINAL"; }
function safeBlocker(error: unknown) {
  const code = error && typeof error === "object" && "code" in error ? error.code : null;
  if (typeof code === "string" && /^[A-Z0-9_]{1,128}$/u.test(code)) return code;
  const message = error instanceof Error ? error.message : "INTERNAL_ERROR";
  return /^[A-Z0-9_]{1,128}$/u.test(message) ? message : "INTERNAL_ERROR";
}
function safeAdmissionBlocker(error: unknown) {
  const message = error instanceof Error ? error.message : "INTERNAL_ERROR";
  if (message === "VNEXT_EXACT_AUTHORITY_EXECUTION_DISABLED") {
    return `CANONICAL_BROWSER_RUNTIME_NOT_READY:${message}`;
  }
  return /^CANONICAL_BROWSER_RUNTIME_NOT_READY:[A-Z0-9_,]+$/u.test(message)
    ? message
    : safeBlocker(error);
}
function isRuntimePauseBlocker(blocker: string) {
  return blocker === "CANONICAL_BROWSER_EXECUTION_DISABLED"
    || blocker === "CANONICAL_LIVE_MUTATION_GATES_DISABLED"
    || blocker.startsWith("CANONICAL_BROWSER_RUNTIME_NOT_READY:");
}
function redact(value: string) { return value.replace(/[\r\n\0]/gu, "").slice(0, 120); }
function syntheticFailure(blocker: string, executionScope: AgentExecutionScope, executionFence: PlacementExecutionFence) { return { outcome: "TERMINAL_FAILURE" as const, boundary: "NONE" as const, reasonCode: blocker, executionScope, executionFence, model: null, aiCalls: 0, toolCalls: 0, inputTokens: 0, outputTokens: 0, costUsd: 0, providerRetries: 0, browser: { browserContexts: 0, navigations: 0, registrationSubmissions: 0, captchaSolves: 0, mailboxWaits: 0, loginAttempts: 0, placementWrites: 0, publicVerifications: 0 }, registrationStatus: "NOT_STARTED" as const, emailVerificationStatus: "NOT_REQUIRED" as const, cleanLoginStatus: "NOT_STARTED" as const, placementStatus: "NOT_STARTED" as const, replans: 0 }; }
function isUnique(error: unknown) { return error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002" || Boolean(error && typeof error === "object" && "code" in error && error.code === "P2002"); }
