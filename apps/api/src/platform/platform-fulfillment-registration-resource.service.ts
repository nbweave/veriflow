import { createHash } from "node:crypto";
import { ConflictException, Injectable } from "@nestjs/common";
import { inspectCurrentRegistrationPrefillCapability, parseCanonicalStructuredPageState, vnextTypedApiSecretRef, type StructuredPageState } from "@veriflow/shared";
import { buildWriterStamp } from "../common/m1-writer-ownership";
import { createOrReadRegistrationProvisioningSecret } from "../common/secret-store";
import { PrismaService } from "../prisma/prisma.service";
import { stableSerialize } from "./platform-domain";
import { REGISTRATION_PRE_SUBMIT_PREPARATION_POLICY_REVISION, PlatformRegistrationPreSubmitPreparationService } from "./platform-registration-pre-submit-preparation.service";
import { REGISTRATION_MAIL_RESERVATION_POLICY_REVISION, PlatformRegistrationMailReservationService } from "./platform-registration-mail-reservation.service";
import { registrationFieldProvisioningIdentifier, registrationFieldProvisioningSecretRef } from "./platform-registration-field-value-provisioning.service";
import type { RegistrationBoundaryPlan } from "./platform-registration-boundary-planner.service";
import { PrismaPlacementFulfillmentRepository } from "./platform-placement-fulfillment-durable";
import { semanticRegistrationMailboxRequired } from "./platform-provider-cost";
import type { ProjectProviderCostQuote } from "./platform-provider-cost";

const WRITER = buildWriterStamp("platform-fulfillment-registration-resource");

/** JIT resource adapter. Its only authority is a fresh current registration
 * surface held by the active work claim; historical manifests are not gates. */
@Injectable()
export class PlatformFulfillmentRegistrationResourceService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly fulfillments: PrismaPlacementFulfillmentRepository,
    private readonly preparation: PlatformRegistrationPreSubmitPreparationService,
    private readonly mail: PlatformRegistrationMailReservationService,
  ) {}

  async bind(input: { workRef: string; workerId: string; pageState: unknown }) {
    const state = parseCanonicalStructuredPageState(input.pageState);
    const context = await this.fulfillments.registrationResourceContext(input.workRef, input.workerId, state);
    const plan = registrationPlanFromCurrentState(context.state, context.domain);
    const capability = inspectCurrentRegistrationPrefillCapability(state);
    const executor = context.replayContract?.executor ?? context.candidateReplayContract?.executor;
    const replayContract = context.replayContract ?? context.candidateReplayContract;
    const quotedMailboxRequired = replayContract ? semanticRegistrationMailboxRequired(replayContract) : null;
    const mailboxQuote = context.providerCostForecast?.quotes.find((quote) => quote.category === "mailbox") ?? null;
    if (!capability.ready || !registrationMailboxRequirementCovered(capability.contract.mailboxRequired, quotedMailboxRequired, mailboxQuote)) {
      throw new Error("FULFILLMENT_REGISTRATION_MAILBOX_REQUIREMENT_MISMATCH");
    }
    if (capability.ready && capability.contract.credentialMode === "OPAQUE_PROVIDER_TOKEN") {
      if (executor?.kind !== "TYPED_API") throw new Error("FULFILLMENT_TYPED_API_REGISTRATION_AUTHORITY_MISSING");
      const ownerIdentity = `fulfillment_typed_api_${hash({ v: "fulfillment-typed-api-registration-v1", domain: context.domain, fulfillmentRef: context.fulfillmentRef, planHash: plan.planHash, contractHash: executor.contract.contractHash }).slice(0, 24)}`;
      const bindingHash = hash({ v: "fulfillment-typed-api-registration-binding-v1", domain: context.domain, siteId: state.site.siteId, fulfillmentRef: context.fulfillmentRef, runId: context.runId, planHash: plan.planHash, ownerIdentity, contractHash: executor.contract.contractHash });
      const secretRef = vnextTypedApiSecretRef({ fulfillmentRef: context.fulfillmentRef, siteId: state.site.siteId, contractHash: executor.contract.contractHash });
      const loginIdentifier = registrationFieldProvisioningIdentifier(plan.planHash, ownerIdentity);
      const credential = await this.prisma.siteAccountCredential.upsert({
        where: { secretRef },
        update: {},
        create: {
          siteId: state.site.siteId, emailAccountId: null, secretRef, status: "allocated",
          writerId: WRITER.writerId, sourceLane: WRITER.sourceLane, intentId: context.fulfillmentRef, runId: context.runId,
          cohortId: context.cohortId, policyVersion: context.policyVersion, mutationIntentId: null,
          registrationPlanHash: plan.planHash, registrationAuthorityPlanHash: context.candidateRegistrationPlanHash,
          registrationBindingHash: bindingHash, registrationOwnerIdentity: ownerIdentity,
          registrationLeaseId: null, registrationReceiptId: null,
        },
        select: registrationCredentialSelection(),
      });
      if (credential.siteId !== state.site.siteId || credential.emailAccountId !== null || credential.secretRef !== secretRef) throw new Error("FULFILLMENT_REGISTRATION_CREDENTIAL_COLLISION");
      await rebindAllocatedCredential(this.prisma, credential, context);
      return Object.freeze({
        credential: {
          kind: "REGISTRATION_PROVISIONING" as const, siteId: state.site.siteId, credentialId: credential.id, emailAccountId: null,
          email: null, loginIdentifier, credentialSecretRef: secretRef, emailSecretRef: null,
          domain: context.domain, registrationPlanHash: plan.planHash, bindingHash, ownerIdentity, leaseId: null, receiptId: null,
        },
        mailboxLeaseRef: null,
        mailReservationRef: null,
        registrationPlanHash: plan.planHash,
        authorityStateRef: context.currentStateRef,
      });
    }
    if (plan.mailboxRequirement.status === "MAILBOX_NOT_EVIDENCED") {
      const ownerIdentity = `fulfillment_no_mail_${hash({ v: "fulfillment-no-mail-registration-v1", domain: context.domain, fulfillmentRef: context.fulfillmentRef, planHash: plan.planHash }).slice(0, 24)}`;
      const bindingHash = hash({ v: "fulfillment-no-mail-registration-binding-v1", domain: context.domain, siteId: state.site.siteId, fulfillmentRef: context.fulfillmentRef, runId: context.runId, planHash: plan.planHash, ownerIdentity });
      const secretRef = registrationFieldProvisioningSecretRef({ planHash: plan.planHash, bindingHash, owner: ownerIdentity, leaseId: null, receiptId: null });
      const loginIdentifier = registrationFieldProvisioningIdentifier(plan.planHash, ownerIdentity);
      await createOrReadRegistrationProvisioningSecret(secretRef, {
        domain: context.domain,
        siteId: state.site.siteId,
        emailAccountId: null,
        registrationPlanHash: plan.planHash,
        bindingHash,
        ownerIdentity,
        leaseId: null,
        receiptId: null,
      }, loginIdentifier);
      const credential = await this.prisma.siteAccountCredential.upsert({
        where: { secretRef },
        update: {},
        create: {
          siteId: state.site.siteId, emailAccountId: null, secretRef, status: "allocated",
          writerId: WRITER.writerId, sourceLane: WRITER.sourceLane, intentId: context.fulfillmentRef, runId: context.runId,
          cohortId: context.cohortId, policyVersion: context.policyVersion, mutationIntentId: null,
          registrationPlanHash: plan.planHash, registrationAuthorityPlanHash: context.candidateRegistrationPlanHash,
          registrationBindingHash: bindingHash, registrationOwnerIdentity: ownerIdentity,
          registrationLeaseId: null, registrationReceiptId: null,
        },
        select: registrationCredentialSelection(),
      });
      if (credential.siteId !== state.site.siteId || credential.emailAccountId !== null || credential.secretRef !== secretRef) throw new Error("FULFILLMENT_REGISTRATION_CREDENTIAL_COLLISION");
      await rebindAllocatedCredential(this.prisma, credential, context);
      return Object.freeze({
        credential: {
          kind: "REGISTRATION_PROVISIONING" as const, siteId: state.site.siteId, credentialId: credential.id, emailAccountId: null,
          email: null, loginIdentifier, credentialSecretRef: secretRef, emailSecretRef: null,
          domain: context.domain, registrationPlanHash: plan.planHash, bindingHash, ownerIdentity, leaseId: null, receiptId: null,
        },
        mailboxLeaseRef: null,
        mailReservationRef: null,
        registrationPlanHash: plan.planHash,
        authorityStateRef: context.currentStateRef,
      });
    }
    const asOf = new Date().toISOString();
    const preparationInput = {
      domain: context.domain, registrationPlan: plan, expectedRegistrationPlanHash: plan.planHash,
      expectedPreparationPolicyRevision: REGISTRATION_PRE_SUBMIT_PREPARATION_POLICY_REVISION,
      allocationPurposeRevision: `${REGISTRATION_PRE_SUBMIT_PREPARATION_POLICY_REVISION}:vnext:${hash({ fulfillmentRef: context.fulfillmentRef })}`,
      asOf,
    };
    // Both approved replay and adaptive candidates hold the same validated
    // live work claim. Per-module maintenance flags must not split that route.
    const prepared = await prepareRegistrationResources(() => this.preparation.prepareForCurrentClaim(preparationInput));
    const reservationInput = {
      domain: context.domain, manifestHash: bareHash(state.hashes.executionStateHash), authorityHash: bareHash(state.hashes.semanticStateHash),
      snapshotHash: bareHash(state.hashes.executionStateHash), registrationPlan: plan, expectedRegistrationPlanHash: plan.planHash,
      expectedReservationPolicyRevision: REGISTRATION_MAIL_RESERVATION_POLICY_REVISION,
      executionOperationId: fulfillmentRegistrationMailOperationId({
        fulfillmentRef: context.fulfillmentRef, runId: context.runId, domain: context.domain, registrationPlanHash: plan.planHash,
      }),
      purposeRevision: `vnext-registration:${context.runId}`, asOf, preparation: prepared,
    };
    const mail = await this.mail.reserveForCurrentClaim(reservationInput);
    const [mailbox, allocationLease] = await Promise.all([
      this.prisma.emailAccount.findUnique({ where: { id: prepared.allocation.mailboxId }, select: { id: true, email: true, secretRef: true } }),
      this.prisma.registrationMailboxLease.findUnique({ where: { id: prepared.allocation.leaseId }, select: { ownerIdentity: true, registrationPlanHash: true, emailAccountId: true, receipt: { select: { id: true } } } }),
    ]);
    if (!mailbox?.secretRef || !allocationLease || allocationLease.registrationPlanHash !== plan.planHash || allocationLease.emailAccountId !== mailbox.id || allocationLease.receipt?.id !== prepared.allocation.receiptId) throw new Error("FULFILLMENT_REGISTRATION_MAILBOX_SECRET_MISSING");
    const ownerIdentity = allocationLease.ownerIdentity;
    const secretRef = registrationFieldProvisioningSecretRef({ planHash: plan.planHash, bindingHash: prepared.binding.bindingHash, owner: ownerIdentity, leaseId: prepared.allocation.leaseId, receiptId: prepared.allocation.receiptId });
    const loginIdentifier = registrationFieldProvisioningIdentifier(plan.planHash, ownerIdentity);
    const credential = await this.prisma.siteAccountCredential.upsert({
      where: { secretRef },
      update: {},
      create: {
        siteId: state.site.siteId, emailAccountId: mailbox.id, secretRef, status: "allocated",
        writerId: WRITER.writerId, sourceLane: WRITER.sourceLane, intentId: context.fulfillmentRef, runId: context.runId,
        cohortId: context.cohortId, policyVersion: context.policyVersion, mutationIntentId: null,
        registrationPlanHash: plan.planHash, registrationAuthorityPlanHash: context.candidateRegistrationPlanHash,
        registrationBindingHash: prepared.binding.bindingHash, registrationOwnerIdentity: ownerIdentity,
        registrationLeaseId: prepared.allocation.leaseId, registrationReceiptId: prepared.allocation.receiptId,
      },
      select: registrationCredentialSelection(),
    });
    if (credential.siteId !== state.site.siteId || credential.emailAccountId !== mailbox.id || credential.secretRef !== secretRef) throw new Error("FULFILLMENT_REGISTRATION_CREDENTIAL_COLLISION");
    await rebindAllocatedCredential(this.prisma, credential, context);
    return Object.freeze({
      credential: {
        kind: "REGISTRATION_PROVISIONING", siteId: state.site.siteId, credentialId: credential.id, emailAccountId: mailbox.id,
        email: mailbox.email.trim().toLowerCase(), loginIdentifier, credentialSecretRef: secretRef, emailSecretRef: mailbox.secretRef,
        domain: context.domain, registrationPlanHash: plan.planHash, bindingHash: prepared.binding.bindingHash,
        ownerIdentity, leaseId: prepared.allocation.leaseId, receiptId: prepared.allocation.receiptId,
      },
      mailboxLeaseRef: prepared.allocation.leaseId,
      mailReservationRef: mail.reservation.reservationId,
      registrationPlanHash: plan.planHash,
      authorityStateRef: context.currentStateRef,
    });
  }


  async markSubmitted(input: { workRef: string; workerId: string; credentialId: string; mutationIntentRef: string }) {
    const now = new Date();
    const request = await this.prisma.platformRunEvent.findUnique({ where: { id: input.workRef } });
    if (!request) throw new Error("FULFILLMENT_WORK_NOT_FOUND");
    const requestPayload = asRecord(request.payload);
    const work = asRecord(requestPayload.work);
    const fulfillmentRef = work.fulfillmentRef;
    if (request.eventType !== "FULFILLMENT_WORK_REQUESTED" || work.ref !== input.workRef || work.kind !== "REGISTER" || typeof fulfillmentRef !== "string") throw new Error("FULFILLMENT_REGISTRATION_SUBMISSION_SCOPE_INVALID");
    const mutation = await this.prisma.placementMutationIntent.findUnique({ where: { id: input.mutationIntentRef } });
    const credential = await this.prisma.siteAccountCredential.findUnique({ where: { id: input.credentialId } });
    const claims = await this.prisma.platformRunEvent.findMany({ where: { runId: request.runId, eventType: { in: ["FULFILLMENT_WORK_CLAIMED", "FULFILLMENT_WORK_CLAIM_RENEWED"] }, payload: { path: ["workRef"], equals: input.workRef } }, orderBy: { sequence: "asc" } });
    const latest = asRecord(claims.at(-1)?.payload);
    const attempt = await this.prisma.placementConveyorAttempt.findUnique({ where: { platformRunId: request.runId }, select: { id: true, status: true, leaseOwner: true, leaseGeneration: true, leaseExpiresAt: true } });
    if (!mutation || mutation.runId !== request.runId || mutation.operation !== "REGISTRATION_SUBMIT" || mutation.fulfillmentRef !== fulfillmentRef || mutation.status !== "PREPARED"
      || !credential || credential.runId !== request.runId || credential.siteId !== mutation.siteId || !["allocated", "submitted"].includes(credential.status)
      || latest.workerId !== input.workerId || latest.generation !== work.generation || Date.parse(String(latest.claimExpiresAt)) <= now.getTime()
      || !attempt || attempt.status !== "RUNNING" || attempt.id !== mutation.conveyorAttemptId || attempt.leaseOwner !== mutation.leaseOwner
      || attempt.leaseGeneration !== mutation.leaseGeneration || !attempt.leaseExpiresAt || attempt.leaseExpiresAt <= now) throw new Error("FULFILLMENT_REGISTRATION_SUBMISSION_SCOPE_INVALID");
    await this.prisma.siteAccountCredential.update({ where: { id: credential.id }, data: { status: "submitted", firstSubmittedAt: credential.firstSubmittedAt ?? now, lastAttemptAt: now, mutationIntentId: mutation.id, writerId: WRITER.writerId, sourceLane: WRITER.sourceLane } });
    return Object.freeze({ credentialRef: credential.id, submittedAt: now.toISOString() });
  }
}

async function prepareRegistrationResources<T>(resolve: () => Promise<T>) {
  try {
    return await resolve();
  } catch (error) {
    if (error instanceof Error && error.message === "registration_resource_allocation_provider_pool_exhausted_for_site") {
      throw new ConflictException("REGISTRATION_RESOURCE_PROVIDER_POOL_EXHAUSTED");
    }
    if (error instanceof Error && error.message === "registration_resource_allocation_no_claimable_mailbox") {
      throw new ConflictException("REGISTRATION_RESOURCE_NO_CLAIMABLE_MAILBOX");
    }
    throw error;
  }
}

export function registrationMailboxRequirementCovered(
  currentRequired: boolean,
  semanticRequired: boolean | null,
  quote: ProjectProviderCostQuote | null,
) {
  if (semanticRequired === true || semanticRequired === false && !currentRequired) return true;
  return semanticRequired === null && quote?.category === "mailbox" && quote.state === "FREE"
    && ["explicit_prepaid_inventory_if_required", "explicit_prepaid_inventory"].includes(quote.basis);
}

function registrationCredentialSelection() {
  return { id: true, siteId: true, emailAccountId: true, secretRef: true, status: true, confirmedAt: true, firstSubmittedAt: true, mutationIntentId: true, runId: true, registrationPlanHash: true, registrationAuthorityPlanHash: true, registrationBindingHash: true, registrationOwnerIdentity: true, registrationLeaseId: true, registrationReceiptId: true } as const;
}

async function rebindAllocatedCredential(prisma: PrismaService, credential: {
  id: string; siteId: string; emailAccountId: string | null; secretRef: string; status: string; confirmedAt: Date | null; firstSubmittedAt: Date | null;
  mutationIntentId: string | null; runId: string | null; registrationPlanHash: string | null; registrationAuthorityPlanHash: string | null; registrationBindingHash: string | null;
  registrationOwnerIdentity: string | null; registrationLeaseId: string | null; registrationReceiptId: string | null;
}, context: { fulfillmentRef: string; runId: string; cohortId: string; policyVersion: string; candidateRegistrationPlanHash: string | null }) {
  if (credential.registrationAuthorityPlanHash !== context.candidateRegistrationPlanHash) throw new Error("FULFILLMENT_REGISTRATION_AUTHORITY_LINEAGE_COLLISION");
  if (credential.runId === context.runId) return;
  const rebound = await prisma.siteAccountCredential.updateMany({
    where: {
      id: credential.id, siteId: credential.siteId, emailAccountId: credential.emailAccountId, secretRef: credential.secretRef,
      status: "allocated", confirmedAt: null, firstSubmittedAt: null, mutationIntentId: null,
      registrationPlanHash: credential.registrationPlanHash, registrationBindingHash: credential.registrationBindingHash,
      registrationAuthorityPlanHash: credential.registrationAuthorityPlanHash,
      registrationOwnerIdentity: credential.registrationOwnerIdentity, registrationLeaseId: credential.registrationLeaseId,
      registrationReceiptId: credential.registrationReceiptId,
    },
    data: { intentId: context.fulfillmentRef, runId: context.runId, cohortId: context.cohortId, policyVersion: context.policyVersion, writerId: WRITER.writerId, sourceLane: WRITER.sourceLane },
  });
  if (rebound.count !== 1) throw new Error("FULFILLMENT_REGISTRATION_CREDENTIAL_REBIND_BLOCKED");
}

function asRecord(value: unknown): Record<string, any> { return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, any> : {}; }

export function registrationPlanFromCurrentState(state: StructuredPageState, domain: string): RegistrationBoundaryPlan {
  const capability = inspectCurrentRegistrationPrefillCapability(state);
  if (state.progress.businessCheckpoint !== "REGISTRATION_PREFILL_READY" || !capability.ready) throw new Error(capability.ready ? "REGISTRATION_PREFILL_READY_REQUIRED" : capability.code);
  const selected = state.surfaces.find((candidate) => candidate.surfaceId === capability.contract.surfaceId)!;
  const commit = selected.commit;
  if (!("evidenceRefs" in commit) && capability.contract.commitMode !== "CLIENT_STEP") throw new Error("REGISTRATION_COMMIT_NOT_OWNED");
  // This plan provisions credentials only. The final submit still requires a
  // new current commit observation and its own mutation admission.
  const commitEvidenceRefs = "evidenceRefs" in commit ? commit.evidenceRefs : state.actions.find((action) => action.actionId === capability.contract.submitActionId)!.evidenceRefs;
  const controls = state.controls.filter((control) => control.surfaceId === selected.surfaceId && control.kind !== "BUTTON" && control.kind !== "SELECT" && !control.disabled);
  const actions = state.actions.filter((action) => action.controlId && controls.some((control) => control.controlId === action.controlId));
  const fields = controls.map((control, controlIndex) => ({
    name: control.controlId, id: control.controlId, type: control.kind === "CHECKBOX" ? "checkbox" : fieldType(control.semanticRole), role: control.kind === "CHECKBOX" ? "CONSENT" as const : registrationRole(control.semanticRole, control.required),
    required: control.required, controlIndex, evidenceReferenceIds: actions.find((action) => action.controlId === control.controlId)?.evidenceRefs ?? [],
  }));
  // A pending submit (present but disabled until the fields are filled) has no action yet: the plan names its control
  // and the commit evidence. The final submit still needs a new current commit observation and its own admission.
  const submit = capability.contract.commitMode === "PENDING_SUBMIT"
    ? { controlId: capability.contract.pendingControlId, evidenceRefs: "evidenceRefs" in commit ? commit.evidenceRefs : [] }
    : state.actions.find((action) => action.actionId === capability.contract.submitActionId)!;
  const email = capability.contract.mailboxRequired ? fields.find((field) => field.role === "EMAIL") ?? null : null;
  const confirmation = fields.find((field) => field.role === "PASSWORD_CONFIRMATION") ?? null;
  const actionUrl = new URL(selected.actionPath, state.site.location.origin).href;
  const canonical = {
    schemaVersion: "registration-boundary-plan-v1" as const, status: "DECLARATIVE_ONLY" as const, domain,
    authorityStateHash: bareHash(state.hashes.semanticStateHash), snapshotHash: bareHash(state.hashes.executionStateHash),
    registrationFormIdentity: { url: new URL(state.site.location.path, state.site.location.origin).href, formIndex: state.surfaces.indexOf(selected), formEvidenceReferenceIds: commitEvidenceRefs, controlEvidenceReferenceIds: [...new Set(fields.flatMap((field) => field.evidenceReferenceIds))] },
    registrationSurface: { url: new URL(state.site.location.path, state.site.location.origin).href, method: "POST" as const, action: actionUrl, formIndex: state.surfaces.indexOf(selected), submit: { name: submit.controlId!, type: "submit" as const, evidenceReferenceIds: submit.evidenceRefs } },
    requiredFields: fields.filter((field) => field.required), optionalFields: fields.filter((field) => !field.required),
    mailboxRequirement: email
      ? { status: "MAILBOX_REQUIRED" as const, futureReservationBeforeSubmit: true, registrationField: email.name, verificationRecipientCandidateField: email.name }
      : { status: "MAILBOX_NOT_EVIDENCED" as const, futureReservationBeforeSubmit: false, registrationField: null, verificationRecipientCandidateField: null },
    secretRequirements: capability.ready && capability.contract.credentialMode === "OPAQUE_PROVIDER_TOKEN"
      ? ["PROVIDER_TOKEN_SECRET_REQUIRED" as const]
      : ["PASSWORD_SECRET_REQUIRED", ...(confirmation ? ["PASSWORD_CONFIRMATION_SAME_VALUE" as const] : [])] as RegistrationBoundaryPlan["secretRequirements"],
    captchaRequirement: selected.blockers.includes("CAPTCHA")
      ? { status: "CAPTCHA_OBSERVED_UNKNOWN_TYPE" as const, type: null, executionCapability: "CAPTCHA_TYPE_UNSUPPORTED_OR_UNKNOWN" as const }
      : { status: "CAPTCHA_NOT_OBSERVED" as const, type: null, executionCapability: "CAPTCHA_EXECUTION_CAPABILITY_AVAILABLE" as const },
    consentRequirements: fields.filter((field) => field.role === "CONSENT").map((field) => ({ name: field.name, required: field.required, evidenceReferenceIds: field.evidenceReferenceIds })),
    mutationBoundary: { kind: "MUTATION_REQUIRED" as const, method: "POST" as const, action: actionUrl, maxRegistrationSubmissions: 1 as const, retries: 0 as const, separateApprovalRequired: true as const },
    postSubmitEvidenceRequirements: ["REGISTRATION_POST_RESULT", "REGISTRATION_SUCCESS_ASSERTION", "REGISTRATION_FAILURE_ASSERTION", "VERIFICATION_REQUIRED_DETECTED", "ACCOUNT_CREATED_ASSERTION"] as RegistrationBoundaryPlan["postSubmitEvidenceRequirements"],
    verificationRequirement: email ? "VERIFICATION_POSSIBLE" as const : "VERIFICATION_NOT_EVIDENCED" as const,
    identifierBindingRequirement: { status: "IDENTIFIER_BINDING_RECEIPT_REQUIRED" as const, candidateRegistrationFields: fields.filter((field): field is typeof field & { role: "EMAIL" | "LOGIN_IDENTIFIER" } => field.role === "EMAIL" || field.role === "LOGIN_IDENTIFIER").map((field) => ({ name: field.name, role: field.role, evidenceReferenceIds: field.evidenceReferenceIds })) },
    confirmationReceiptRequirement: { status: "IMMUTABLE_CONFIRMATION_RECEIPT_REQUIRED" as const, requiredBindings: ["structured_page_state", ...(email ? ["mailbox_lease"] : []), "credential_secret_ref", "mutation_intent"] },
    accountLifecycle: { legalTransitions: ["ALLOCATED", "SUBMITTED", "CONFIRMED"] as ["ALLOCATED", "SUBMITTED", "CONFIRMED"], statusMutationPerformed: false as const },
    executionAllowed: false as const,
  };
  return Object.freeze({ ...canonical, planHash: hash(canonical) });
}

function registrationRole(role: StructuredPageState["controls"][number]["semanticRole"], required: boolean): any { if (role === "USERNAME") return "LOGIN_IDENTIFIER"; return ["EMAIL", "LOGIN_IDENTIFIER", "PASSWORD", "PASSWORD_CONFIRMATION", "DISPLAY_NAME", "COUNTRY"].includes(role) ? role : required ? "OTHER_REQUIRED" : "OTHER_OPTIONAL"; }
function fieldType(role: StructuredPageState["controls"][number]["semanticRole"]) { if (role === "EMAIL") return "email"; if (role === "PASSWORD" || role === "PASSWORD_CONFIRMATION") return "password"; return "text"; }
function bareHash(value: string) { if (!/^sha256:[a-f0-9]{64}$/u.test(value)) throw new Error("STRUCTURED_STATE_HASH_INVALID"); return value.slice(7); }
export function fulfillmentRegistrationMailOperationId(input: { fulfillmentRef: string; runId: string; domain: string; registrationPlanHash: string }) {
  return hash({ schemaVersion: "fulfillment-registration-mail-operation/v1", ...input });
}
function hash(value: unknown) { return createHash("sha256").update(stableSerialize(value)).digest("hex"); }
