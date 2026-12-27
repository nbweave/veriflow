import { BadRequestException, ConflictException, Injectable, NotFoundException } from "@nestjs/common";
import { Prisma, type UserRole } from "@prisma/client";
import { AuditRequestContext } from "../common/audit-request-context";
import type { AuthenticatedUser } from "../common/authenticated-request";
import { PrismaService } from "../prisma/prisma.service";
import { PlatformFlagsService } from "./platform-flags";
import { parseVNextSemanticAdapter } from "./platform-vnext-semantic-adapter";
import { createHash } from "node:crypto";
import { PROJECT_ACCOUNT_CAPABILITY_INCLUDE, loginProofAccountSubject } from "../projects/project-account-capability";
import { assertAccountProofSubject } from "./platform-account-proof";
import { isRegistrationProvisionedBrowserCredential } from "./platform-credential-access";
import {
  LOGIN_PROOF_EVIDENCE_MAX_AGE_MS, LOGIN_PROOF_IDENTIFIER_REFS, VNEXT_LOGIN_PROOF_APPROVAL_STAGE, VNEXT_LOGIN_PROOF_WRITER,
  compileVNextLoginProofAdapter, freshLoginProofFormEvidence, loginProofApprovalHash, loginProofEvidenceIdentifier, loginProofPolicyReference, observedLoginProofForm,
  parseVNextLoginProofAdapter, type LoginProofIdentifierRef,
} from "./platform-vnext-login-proof-adapter";

type Decision = "approve" | "reject" | "revoke";
type Transaction = Prisma.TransactionClient;

@Injectable()
export class PlatformVNextAdapterRegistryService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly auditContext: AuditRequestContext,
    private readonly flags: PlatformFlagsService,
  ) {}

  async list() {
    const rows = await this.prisma.adapterVersion.findMany({
      where: { sourceLane: "VNEXT", adapter: { sourceLane: "VNEXT" } },
      include: { adapter: true, bindings: true, vnextApproval: { include: { approvedBy: true, revokedBy: true } } },
      orderBy: { createdAt: "desc" },
      take: 100,
    });
    return rows.map((row) => view(row, false));
  }

  async inspect(adapterVersionId: string) {
    const row = await this.prisma.adapterVersion.findFirst({
      where: { id: requiredId(adapterVersionId), sourceLane: "VNEXT", adapter: { sourceLane: "VNEXT" } },
      include: { adapter: true, bindings: true, evidence: { orderBy: { checkedAt: "desc" }, take: 10 }, vnextApproval: { include: { approvedBy: true, revokedBy: true } } },
    });
    if (!row) throw new NotFoundException("VNEXT_ADAPTER_CANDIDATE_NOT_FOUND");
    return view(row, true, await reviewContext(this.prisma, row));
  }

  approve(adapterVersionId: string, reasonInput: string, actor: AuthenticatedUser) {
    this.flags.assertPipelineEnabled();
    return this.decide("approve", adapterVersionId, reasonInput, actor);
  }

  reject(adapterVersionId: string, reasonInput: string, actor: AuthenticatedUser) {
    this.flags.assertPipelineEnabled();
    return this.decide("reject", adapterVersionId, reasonInput, actor);
  }

  revoke(adapterVersionId: string, reasonInput: string, actor: AuthenticatedUser) {
    this.flags.assertPipelineEnabled();
    return this.decide("revoke", adapterVersionId, reasonInput, actor);
  }

  /**
   * Root1780 G2 bootstrap, reachable BEFORE any proof admission: records the platform-observed same-site login FORM
   * entrypoint for the exact bound SUBMITTED proof subject (original lineage intact, nothing unresolved). Source is only
   * the platform's own HTTP anonymous enrichment of the last 24 h. It never widens a confirmed-account gate.
   */
  async recordLoginProofEntrypoint(siteIdInput: string, accountRefInput: string, actorInput: AuthenticatedUser) {
    this.flags.assertPipelineEnabled();
    const siteId = requiredId(siteIdInput);
    const actorId = requiredId(actorInput?.sub);
    const result = await this.prisma.$transaction(async (tx) => {
      const actor = await operator(tx, actorId, actorInput.role);
      const { site, credential } = await loginProofSubjectTx(tx, siteId, accountRefInput);
      const now = new Date();
      const observations = await tx.anonymousSiteEnrichment.findMany({
        where: { siteId, mode: "http", blockedReason: null, observedAt: { gte: new Date(now.getTime() - LOGIN_PROOF_EVIDENCE_MAX_AGE_MS) } },
        orderBy: { observedAt: "desc" }, take: 5,
        select: { id: true, sourceUrl: true, contentHash: true, observedAt: true, blockedReason: true, forms: true },
      });
      for (const observation of observations) {
        const evidence = observedLoginProofForm(site.domain, observation, now);
        if (!evidence) continue;
        await tx.loginEntrypointEvidence.createMany({ data: [{ siteId, ...evidence }], skipDuplicates: true });
        const row = await tx.loginEntrypointEvidence.findUnique({ where: { evidenceHash: evidence.evidenceHash } });
        if (!row || row.siteId !== siteId || row.kind !== "LOGIN_FORM_ENTRYPOINT") throw new ConflictException("LOGIN_PROOF_ENTRYPOINT_EVIDENCE_CONFLICT");
        await tx.auditEvent.create({ data: { userId: actor.id, action: "vnext_login_proof_entrypoint_recorded", entity: "LoginEntrypointEvidence", entityId: row.id,
          metadata: { siteId, credentialId: credential.id, sourceEnrichmentId: observation.id, targetUrl: row.targetUrl, loginIdentifierRef: loginProofEvidenceIdentifier(row.role) } as Prisma.InputJsonValue } });
        return { evidenceId: row.id, kind: row.kind, targetUrl: row.targetUrl, evidenceHash: row.evidenceHash, observedAt: row.observedAt, loginIdentifierRef: loginProofEvidenceIdentifier(row.role) };
      }
      throw new ConflictException("LOGIN_PROOF_OBSERVED_LOGIN_FORM_REQUIRED");
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable, timeout: 15_000 });
    this.auditContext.markWritten();
    return result;
  }

  /**
   * Root1780 G1: ONE operator approval of a LOGIN_PROOF_ONLY adapter for the exact bound SUBMITTED proof subject. The
   * contract is compiled from one recorded platform login-form evidence row; no public evidence, no placement or
   * registration route. The adapter stays exact/candidate (never canary/production, no AdapterPlatformBinding), so no
   * ordinary resolution, registry approval or FULL_FLOW start can use it. The approval is per-credential and one-shot.
   */
  async approveLoginProof(siteIdInput: string, input: { accountRef: string; loginEvidenceId: string; loginIdentifierRef: LoginProofIdentifierRef; reason: string; ttlMinutes?: number }, actorInput: AuthenticatedUser) {
    this.flags.assertPipelineEnabled();
    const siteId = requiredId(siteIdInput);
    const reason = requiredReason(input.reason);
    const actorId = requiredId(actorInput?.sub);
    const evidenceId = requiredId(input.loginEvidenceId);
    const ttlMinutes = input.ttlMinutes ?? 60;
    if (!LOGIN_PROOF_IDENTIFIER_REFS.includes(input.loginIdentifierRef) || !Number.isInteger(ttlMinutes) || ttlMinutes < 5 || ttlMinutes > 1440) throw new BadRequestException("LOGIN_PROOF_APPROVAL_INPUT_INVALID");
    const result = await this.prisma.$transaction(async (tx) => {
      const actor = await operator(tx, actorId, actorInput.role);
      const { site, credential } = await loginProofSubjectTx(tx, siteId, input.accountRef);
      const now = new Date();
      const evidence = await tx.loginEntrypointEvidence.findUnique({ where: { id: evidenceId } });
      if (!evidence || evidence.siteId !== site.id || !freshLoginProofFormEvidence(evidence, site.domain, now)) throw new ConflictException("LOGIN_PROOF_ENTRYPOINT_EVIDENCE_INVALID");
      if (loginProofEvidenceIdentifier(evidence.role) !== input.loginIdentifierRef) throw new ConflictException("LOGIN_PROOF_IDENTIFIER_NOT_OBSERVED");
      if (input.loginIdentifierRef === "USERNAME" && !isRegistrationProvisionedBrowserCredential(credential)) throw new ConflictException("LOGIN_PROOF_USERNAME_SOURCE_UNAVAILABLE");
      await tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${`vnext-login-proof:${site.id}`}))`);
      const open = await tx.productionCleanLoginApproval.findMany({ where: { siteAccountCredentialId: credential.id, allowedStage: VNEXT_LOGIN_PROOF_APPROVAL_STAGE, revokedAt: null,
        OR: [{ status: "APPROVED_NOT_STARTED", expiresAt: { gt: now } }, { status: "CONSUMED" }] }, select: { id: true, status: true, runId: true } });
      for (const row of open) {
        const run = row.status === "CONSUMED" && row.runId ? await tx.platformRun.findUnique({ where: { id: row.runId }, select: { finishedAt: true } }) : null;
        if (row.status === "APPROVED_NOT_STARTED" || !row.runId || !run?.finishedAt) throw new ConflictException("LOGIN_PROOF_APPROVAL_ALREADY_ACTIVE");
      }
      const contract = compileVNextLoginProofAdapter({ domain: site.domain, loginIdentifierRef: input.loginIdentifierRef,
        evidence: { id: evidence.id, evidenceHash: evidence.evidenceHash, targetUrl: evidence.targetUrl, observedAt: evidence.observedAt } });
      const identity = createHash("sha256").update(JSON.stringify([contract.exactDomain, contract.contractHash])).digest("hex").slice(0, 40);
      const adapterId = `vnext-login-proof:${identity}`, adapterVersionId = `vnext-login-proof-version:${identity}`;
      const writer = { writerId: VNEXT_LOGIN_PROOF_WRITER, sourceLane: "VNEXT" };
      const adapter = await tx.adapter.findUnique({ where: { id: adapterId } });
      if (adapter && (adapter.type !== "exact" || adapter.status !== "candidate" || adapter.sourceLane !== "VNEXT" || adapter.writerId !== VNEXT_LOGIN_PROOF_WRITER)) throw new ConflictException("LOGIN_PROOF_ADAPTER_IDENTITY_CONFLICT");
      if (!adapter) await tx.adapter.create({ data: { id: adapterId, type: "exact", status: "candidate", ...writer } });
      const version = await tx.adapterVersion.findUnique({ where: { id: adapterVersionId } });
      if (version && (version.adapterId !== adapterId || parseVNextLoginProofAdapter(version.contract)?.contractHash !== contract.contractHash)) throw new ConflictException("LOGIN_PROOF_ADAPTER_IDENTITY_CONFLICT");
      if (!version) await tx.adapterVersion.create({ data: { id: adapterVersionId, adapterId, version: 1, contract: contract as unknown as Prisma.InputJsonValue,
        fingerprint: { schemaVersion: "vnext-login-proof-fingerprint/v1", contractHash: contract.contractHash }, ...writer } });
      const expiresAt = new Date(now.getTime() + ttlMinutes * 60_000);
      const policyReference = loginProofPolicyReference(contract);
      const approvalHash = loginProofApprovalHash({ siteId: site.id, credentialId: credential.id, adapterId, adapterVersionId, contractHash: contract.contractHash,
        approvedByUserId: actor.id, expiresAt, policyReference });
      const approval = await tx.productionCleanLoginApproval.create({ data: { siteId: site.id, siteAccountCredentialId: credential.id, adapterId, adapterVersionId,
        allowedStage: VNEXT_LOGIN_PROOF_APPROVAL_STAGE, approvedByUserId: actor.id, expiresAt, policyReference, approvalHash, oneShot: true, status: "APPROVED_NOT_STARTED", ...writer } });
      await tx.auditEvent.create({ data: { userId: actor.id, action: "vnext_login_proof_approved", entity: "AdapterVersion", entityId: adapterVersionId,
        metadata: { siteId: site.id, domain: site.domain, credentialId: credential.id, adapterId, adapterVersionId, approvalId: approval.id, contractHash: contract.contractHash,
          loginEvidenceId: evidence.id, loginIdentifierRef: contract.loginIdentifierRef, expiresAt: expiresAt.toISOString(), reason, purpose: "LOGIN_PROOF_ONLY" } as Prisma.InputJsonValue } });
      return { approvalId: approval.id, purpose: "LOGIN_PROOF_ONLY" as const, siteId: site.id, adapterId, adapterVersionId, contractHash: contract.contractHash,
        loginEntrypoint: contract.entrypoints.login, loginIdentifierRef: contract.loginIdentifierRef, expiresAt, status: approval.status };
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable, timeout: 15_000 });
    this.auditContext.markWritten();
    return result;
  }

  async revokeLoginProof(approvalIdInput: string, reasonInput: string, actorInput: AuthenticatedUser) {
    this.flags.assertPipelineEnabled();
    const approvalId = requiredId(approvalIdInput);
    const reason = requiredReason(reasonInput);
    const actorId = requiredId(actorInput?.sub);
    const result = await this.prisma.$transaction(async (tx) => {
      const actor = await operator(tx, actorId, actorInput.role);
      const approval = await tx.productionCleanLoginApproval.findUnique({ where: { id: approvalId } });
      if (!approval || approval.allowedStage !== VNEXT_LOGIN_PROOF_APPROVAL_STAGE) throw new NotFoundException("LOGIN_PROOF_APPROVAL_NOT_FOUND");
      if (approval.revokedAt) return { approvalId, revokedAt: approval.revokedAt };
      const revokedAt = new Date();
      const claimed = await tx.productionCleanLoginApproval.updateMany({ where: { id: approvalId, revokedAt: null }, data: { revokedAt } });
      if (claimed.count === 1) await tx.auditEvent.create({ data: { userId: actor.id, action: "vnext_login_proof_revoked", entity: "ProductionCleanLoginApproval", entityId: approvalId,
        metadata: { reason, adapterVersionId: approval.adapterVersionId, credentialId: approval.siteAccountCredentialId } as Prisma.InputJsonValue } });
      return { approvalId, revokedAt };
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable, timeout: 15_000 });
    this.auditContext.markWritten();
    return result;
  }

  private async decide(decision: Decision, adapterVersionIdInput: string, reasonInput: string, actorInput: AuthenticatedUser) {
    const adapterVersionId = requiredId(adapterVersionIdInput);
    const reason = requiredReason(reasonInput);
    const actorId = requiredId(actorInput?.sub);
    const result = await this.prisma.$transaction(async (tx) => {
      const candidate = await loadCandidate(tx, adapterVersionId);
      const contract = parseVNextSemanticAdapter(candidate.contract);
      if (!contract) throw new BadRequestException("VNEXT_ADAPTER_CONTRACT_INVALID");
      await tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${`vnext-adapter-registry:${contract.exactDomain}`}))`);
      const locked = await loadCandidate(tx, adapterVersionId);
      const lockedContract = parseVNextSemanticAdapter(locked.contract);
      if (!lockedContract || lockedContract.exactDomain !== contract.exactDomain) throw new ConflictException("VNEXT_ADAPTER_CANDIDATE_CHANGED");
      const actor = await operator(tx, actorId, actorInput.role);
      if (decision === "approve") await approve(tx, locked, lockedContract.exactDomain, reason, actor.id);
      if (decision === "reject") await reject(tx, locked, lockedContract.exactDomain, reason, actor.id);
      if (decision === "revoke") await revoke(tx, locked, lockedContract.exactDomain, reason, actor.id);
      return inspectInTransaction(tx, adapterVersionId);
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable, timeout: 15_000 });
    this.auditContext.markWritten();
    return result;
  }
}

async function approve(tx: Transaction, candidate: Candidate, domain: string, reason: string, actorId: string) {
  const contract = parseVNextSemanticAdapter(candidate.contract);
  const evidence = contract && candidate.evidence.find((item) => item.id === contract.publicEvidenceId
    && item.adapterVersionId === candidate.id && item.runId === candidate.runId
    && item.sourceLane === "VNEXT" && item.verificationStatus === "verified");
  if (!contract || !candidate.runId || !evidence) throw new ConflictException("VNEXT_ADAPTER_VERIFIED_EVIDENCE_REQUIRED");
  const trace = await tx.platformRunEvent.findFirst({
    where: { runId: candidate.runId, eventType: "ADAPTER_CANDIDATE_COMPILED", payload: { path: ["candidateRef"], equals: contract.candidateRef } },
    select: { id: true },
  });
  if (!trace) throw new ConflictException("VNEXT_ADAPTER_CANDIDATE_TRACE_REQUIRED");
  if (candidate.vnextApproval) {
    if (candidate.vnextApproval.revokedAt) throw new ConflictException("VNEXT_ADAPTER_APPROVAL_REVOKED");
    return;
  }
  if (candidate.adapter.status === "quarantined" || candidate.adapter.status === "degraded") throw new ConflictException("VNEXT_ADAPTER_CANDIDATE_NOT_APPROVABLE");
  const active = await tx.vNextAdapterApproval.findFirst({ where: { domain, revokedAt: null } });
  if (active) throw new ConflictException("VNEXT_ADAPTER_DOMAIN_ALREADY_APPROVED");
  const mismatchedBinding = candidate.bindings.find((binding) => binding.domain !== domain);
  if (mismatchedBinding) throw new ConflictException("VNEXT_ADAPTER_BINDING_DOMAIN_MISMATCH");
  const approval = await tx.vNextAdapterApproval.create({ data: {
    adapterVersionId: candidate.id,
    domain,
    contractHash: contract.contractHash,
    candidateRef: contract.candidateRef,
    publicEvidenceId: contract.publicEvidenceId,
    reason,
    approvedByUserId: actorId,
  } });
  await tx.adapterPlatformBinding.upsert({
    where: { domain_adapterId: { domain, adapterId: candidate.adapterId } },
    create: { domain, adapterId: candidate.adapterId, adapterVersionId: candidate.id, confidence: 1, writerId: "vnext:adapter-registry", sourceLane: "VNEXT" },
    update: { adapterVersionId: candidate.id, confidence: 1, writerId: "vnext:adapter-registry", sourceLane: "VNEXT" },
  });
  if (candidate.adapter.status === "candidate") await tx.adapter.update({ where: { id: candidate.adapterId }, data: { status: "canary" } });
  await audit(tx, actorId, "vnext_adapter_approved", candidate, domain, reason, approval.id);
}

async function reject(tx: Transaction, candidate: Candidate, domain: string, reason: string, actorId: string) {
  if (candidate.vnextApproval && !candidate.vnextApproval.revokedAt) throw new ConflictException("VNEXT_ADAPTER_REVOKE_REQUIRED");
  const existing = await tx.auditEvent.findFirst({ where: { action: "vnext_adapter_rejected", entity: "AdapterVersion", entityId: candidate.id } });
  if (existing) return;
  await tx.adapter.update({ where: { id: candidate.adapterId }, data: { status: "quarantined" } });
  await audit(tx, actorId, "vnext_adapter_rejected", candidate, domain, reason);
}

async function revoke(tx: Transaction, candidate: Candidate, domain: string, reason: string, actorId: string) {
  const approval = candidate.vnextApproval;
  if (!approval) throw new ConflictException("VNEXT_ADAPTER_APPROVAL_NOT_FOUND");
  if (approval.revokedAt) return;
  const revokedAt = new Date();
  const claimed = await tx.vNextAdapterApproval.updateMany({ where: { id: approval.id, revokedAt: null }, data: { revokedAt, revokedByUserId: actorId, revocationReason: reason } });
  if (claimed.count !== 1) return;
  await tx.adapter.update({ where: { id: candidate.adapterId }, data: { status: "quarantined" } });
  await audit(tx, actorId, "vnext_adapter_revoked", candidate, domain, reason, approval.id);
}

/** The exact bound proof subject (same gates as the EXISTING_ACCOUNT_LOGIN_PROOF capability, without the entrypoint)
 * plus the use-time original-lineage/ambiguity/open-attempt fence of the proof itself. */
async function loginProofSubjectTx(tx: Transaction, siteId: string, accountRef: string) {
  if (typeof accountRef !== "string" || !/^account-ref:[a-f0-9]{64}$/u.test(accountRef)) throw new BadRequestException("LOGIN_PROOF_ACCOUNT_REF_INVALID");
  const site = await tx.site.findUnique({ where: { id: siteId }, include: PROJECT_ACCOUNT_CAPABILITY_INCLUDE });
  if (!site || !site.automationAllowed || site.disabledUntil && site.disabledUntil > new Date()) throw new ConflictException("LOGIN_PROOF_SITE_NOT_READY");
  const subject = loginProofAccountSubject(site, accountRef);
  if (subject.state === "blocked") throw new ConflictException(subject.reason);
  await assertAccountProofSubject(tx, { credentialId: subject.credential.id, siteId: site.id });
  return { site, credential: subject.credential };
}

async function loadCandidate(tx: Transaction, adapterVersionId: string) {
  const row = await tx.adapterVersion.findFirst({
    where: { id: adapterVersionId, sourceLane: "VNEXT", adapter: { sourceLane: "VNEXT", type: "exact" } },
    include: { adapter: true, bindings: true, evidence: true, vnextApproval: { include: { approvedBy: true, revokedBy: true } } },
  });
  if (!row) throw new NotFoundException("VNEXT_ADAPTER_CANDIDATE_NOT_FOUND");
  return row;
}

type Candidate = Awaited<ReturnType<typeof loadCandidate>>;

async function inspectInTransaction(tx: Transaction, adapterVersionId: string) {
  const row = await tx.adapterVersion.findUniqueOrThrow({
    where: { id: adapterVersionId },
    include: { adapter: true, bindings: true, evidence: { orderBy: { checkedAt: "desc" }, take: 10 }, vnextApproval: { include: { approvedBy: true, revokedBy: true } } },
  });
  return view(row, true, await reviewContext(tx, row));
}

async function operator(tx: Transaction, actorId: string, claimedRole: UserRole) {
  const actor = await tx.user.findUnique({ where: { id: actorId }, select: { id: true, role: true, isActive: true } });
  if (!actor?.isActive || !["admin", "operator"].includes(actor.role) || actor.role !== claimedRole) throw new BadRequestException("VNEXT_ADAPTER_OPERATOR_INVALID");
  return actor;
}

async function audit(tx: Transaction, actorId: string, action: string, candidate: Candidate, domain: string, reason: string, approvalId?: string) {
  await tx.auditEvent.create({ data: {
    userId: actorId, action, entity: "AdapterVersion", entityId: candidate.id,
    metadata: { domain, adapterId: candidate.adapterId, adapterVersionId: candidate.id, approvalId: approvalId ?? null, reason } as Prisma.InputJsonValue,
  } });
}

async function reviewContext(db: Pick<Transaction, "platformRunEvent"> | Pick<PrismaService, "platformRunEvent">, row: { runId: string | null; contract: unknown }) {
  const contract = parseVNextSemanticAdapter(row.contract);
  if (!row.runId || !contract) return null;
  const candidateEvent = await db.platformRunEvent.findFirst({
    where: { runId: row.runId, eventType: "ADAPTER_CANDIDATE_COMPILED", payload: { path: ["candidateRef"], equals: contract.candidateRef } },
    select: { id: true, sequence: true, payload: true, createdAt: true },
  });
  return { sourceRunId: row.runId, candidateEvent };
}

function view(row: any, detailed: boolean, review: Awaited<ReturnType<typeof reviewContext>> = null) {
  const contract = parseVNextSemanticAdapter(row.contract);
  const loginProof = parseVNextLoginProofAdapter(row.contract);
  const approval = row.vnextApproval;
  // A LOGIN_PROOF_ONLY adapter is never an ordinary candidate awaiting approval; its approvals are per-credential.
  const state = loginProof ? "LOGIN_PROOF_ONLY" : approval?.revokedAt ? "REVOKED" : approval ? "APPROVED" : row.adapter.status === "quarantined" ? "REJECTED" : contract ? "PENDING_REVIEW" : "INVALID";
  return {
    adapterId: row.adapterId,
    adapterVersionId: row.id,
    adapterStatus: row.adapter.status,
    state,
    domain: contract?.exactDomain ?? loginProof?.exactDomain ?? row.bindings[0]?.domain ?? null,
    version: row.version,
    createdAt: row.createdAt,
    hasBinding: row.bindings.some((binding: { adapterVersionId: string | null }) => binding.adapterVersionId === row.id),
    approval: approval ? {
      id: approval.id, reason: approval.reason, approvedAt: approval.approvedAt,
      approvedBy: actorView(approval.approvedBy), revokedAt: approval.revokedAt,
      revocationReason: approval.revocationReason, revokedBy: actorView(approval.revokedBy),
    } : null,
    ...(detailed ? {
      contract: row.contract,
      fingerprint: row.fingerprint,
      bindings: row.bindings,
      evidence: row.evidence ?? [],
      sourceRunId: review?.sourceRunId ?? row.runId ?? null,
      candidateTrace: review?.candidateEvent ?? null,
    } : {}),
  };
}

function actorView(actor: { id: string; email: string; role: UserRole } | null | undefined) {
  return actor ? { id: actor.id, email: actor.email, role: actor.role } : null;
}

function requiredId(value: string | undefined) {
  const id = value?.trim();
  if (!id || id.length > 200 || /[\r\n\0]/u.test(id)) throw new BadRequestException("VNEXT_ADAPTER_ID_INVALID");
  return id;
}

function requiredReason(value: string | undefined) {
  const reason = value?.trim();
  if (!reason || reason.length < 3 || reason.length > 1000 || /[\0]/u.test(reason)) throw new BadRequestException("VNEXT_ADAPTER_REASON_INVALID");
  return reason;
}
