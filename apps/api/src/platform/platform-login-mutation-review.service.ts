import { BadRequestException, Injectable } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { createHash } from "node:crypto";
import { PrismaService } from "../prisma/prisma.service";
import { stableSerialize } from "./platform-domain";

type ReviewApprovalInput = {
  envelopeId: string;
  observationRunId: string;
  observationEvidenceHash: string;
  submitEvidenceHash: string;
  expiresInMinutes: number;
  actorId: string;
};
type ReviewInput = Pick<ReviewApprovalInput, "observationEvidenceHash" | "submitEvidenceHash" | "actorId"> & { approvalId: string };

@Injectable()
export class PlatformLoginMutationReviewService {
  constructor(private readonly prisma: PrismaService, private readonly config: ConfigService) {}

  async createApproval(input: ReviewApprovalInput) {
    const actor = await this.operator(input.actorId);
    if (!Number.isInteger(input.expiresInMinutes) || input.expiresInMinutes < 1 || input.expiresInMinutes > 30) throw new BadRequestException("login_mutation_review_expiry_invalid");
    const releaseSha = this.releaseSha();
    const envelope = await this.prisma.loginMutationEnvelope.findUnique({ where: { id: input.envelopeId } });
    if (!envelope || envelope.status !== "NEEDS_REVIEW") throw new BadRequestException("login_mutation_envelope_not_reviewable");
    const observed = await this.observed(input.observationRunId, input.observationEvidenceHash, input.submitEvidenceHash, envelope.adapterVersionId);
    const expiresAt = new Date(Date.now() + input.expiresInMinutes * 60_000);
    const immutable = {
      envelopeId: envelope.id, envelopeVersion: envelope.envelopeVersion, envelopeHash: envelope.envelopeHash,
      observationRunId: observed.run.id, observationEvidenceHash: observed.run.resultHash, submitEvidenceHash: observed.submit.evidenceHash,
      adapterVersionId: envelope.adapterVersionId, releaseSha, approvedByUserId: actor.id, expiresAt: expiresAt.toISOString(), oneShot: true
    };
    const approvalHash = digest({ version: 1, ...immutable });
    const existing = await this.prisma.loginMutationReviewApproval.findUnique({ where: { approvalHash } });
    if (existing) return existing;
    return this.prisma.loginMutationReviewApproval.create({ data: { ...immutable, expiresAt, approvalHash } });
  }

  async review(input: ReviewInput) {
    const actor = await this.operator(input.actorId);
    const releaseSha = this.releaseSha();
    const approval = await this.prisma.loginMutationReviewApproval.findUnique({ where: { id: input.approvalId } });
    if (!approval || !approval.oneShot || approval.status !== "APPROVED_NOT_STARTED" || approval.consumedAt || approval.expiresAt <= new Date()) throw new BadRequestException("login_mutation_review_approval_unavailable");
    if (approval.approvedByUserId !== actor.id || approval.releaseSha !== releaseSha || approval.observationEvidenceHash !== input.observationEvidenceHash || approval.submitEvidenceHash !== input.submitEvidenceHash) throw new BadRequestException("login_mutation_review_approval_mismatch");
    const envelope = await this.prisma.loginMutationEnvelope.findUnique({ where: { id: approval.envelopeId } });
    if (!envelope || envelope.status !== "NEEDS_REVIEW" || envelope.envelopeVersion !== approval.envelopeVersion || envelope.envelopeHash !== approval.envelopeHash || envelope.adapterVersionId !== approval.adapterVersionId) throw new BadRequestException("login_mutation_review_envelope_mismatch");
    const observed = await this.observed(approval.observationRunId, input.observationEvidenceHash, input.submitEvidenceHash, approval.adapterVersionId);
    const reviewedAt = new Date();
    const next = {
      allowedMethod: "POST", allowedHost: observed.action.normalizedHost!, allowedPath: observed.action.normalizedPath!,
      allowedQueryPolicy: String((observed.action.sanitizedDetails as { queryPolicy?: string }).queryPolicy ?? "none"), maxPostCount: 1,
      allowedBeforeAssertionOnly: true, expectedSubmitEvidenceHash: observed.submit.evidenceHash,
      expectedFieldEvidenceHashes: [observed.username.evidenceHash, observed.password.evidenceHash],
      allowedRedirectHosts: [observed.run.plan.site.domain], allowedRedirectPaths: [], status: "REVIEWED" as const,
      reviewedAt, reviewedBy: actor.id,
      provenance: { source: "operator_review", approvalId: approval.id, sourceRunId: observed.run.id, observationEvidenceHash: observed.run.resultHash, evidence: { method: observed.method.evidenceHash, action: observed.action.evidenceHash, username: observed.username.evidenceHash, password: observed.password.evidenceHash, submit: observed.submit.evidenceHash }, immutable: true }
    };
    const envelopeHash = digest({ adapterVersionId: envelope.adapterVersionId, envelopeVersion: envelope.envelopeVersion, ...next });
    return this.prisma.$transaction(async (tx) => {
      const claimed = await tx.loginMutationReviewApproval.updateMany({ where: { id: approval.id, status: "APPROVED_NOT_STARTED", consumedAt: null, expiresAt: { gt: reviewedAt }, releaseSha, approvedByUserId: actor.id, observationEvidenceHash: input.observationEvidenceHash, submitEvidenceHash: input.submitEvidenceHash }, data: { status: "CONSUMED", consumedAt: reviewedAt } });
      if (claimed.count !== 1) throw new BadRequestException("login_mutation_review_approval_already_consumed");
      const updated = await tx.loginMutationEnvelope.updateMany({ where: { id: envelope.id, status: "NEEDS_REVIEW", envelopeHash: approval.envelopeHash, adapterVersionId: approval.adapterVersionId, envelopeVersion: approval.envelopeVersion }, data: { ...next, envelopeHash } });
      if (updated.count !== 1) throw new BadRequestException("login_mutation_review_envelope_changed");
      await tx.auditEvent.create({ data: { userId: actor.id, action: "login_mutation_envelope_reviewed", entity: "LoginMutationEnvelope", entityId: envelope.id, metadata: { approvalId: approval.id, observationRunId: observed.run.id, observationEvidenceHash: observed.run.resultHash, submitEvidenceHash: observed.submit.evidenceHash, adapterVersionId: approval.adapterVersionId, releaseSha, envelopeHash } } });
      return tx.loginMutationEnvelope.findUnique({ where: { id: envelope.id } });
    });
  }

  private async operator(actorId: string) {
    if (!actorId.trim()) throw new BadRequestException("login_mutation_review_actor_required");
    const actor = await this.prisma.user.findUnique({ where: { id: actorId } });
    if (!actor?.isActive || !["admin", "operator"].includes(actor.role)) throw new BadRequestException("login_mutation_review_actor_invalid");
    return actor;
  }

  private releaseSha() {
    const releaseSha = this.config.get<string>("VERIFLOW_BUILD_SHA")?.trim() ?? "";
    if (!/^[0-9a-f]{40}$/u.test(releaseSha)) throw new BadRequestException("login_mutation_review_release_invalid");
    return releaseSha;
  }

  private async observed(runId: string, resultHash: string, submitHash: string, adapterVersionId: string) {
    const run = await this.prisma.anonymousLoginFormObservationRun.findUnique({ where: { id: runId }, include: { plan: { include: { site: true } } } });
    if (!run || !["COMPLETED_USEFUL", "COMPLETED_DEGRADED_STATIC"].includes(run.status) || run.resultHash !== resultHash || run.plan.sourceAdapterVersionId !== adapterVersionId) throw new BadRequestException("login_mutation_review_observation_mismatch");
    const rows = await this.prisma.anonymousLoginFormEvidence.findMany({ where: { runId } });
    const groups = new Map<number, typeof rows>();
    for (const row of rows) {
      const formIndex = (row.sanitizedDetails as { formIndex?: unknown } | null)?.formIndex;
      if (!Number.isInteger(formIndex) || (formIndex as number) < 0) continue;
      groups.set(formIndex as number, [...(groups.get(formIndex as number) ?? []), row]);
    }
    const matches = [...groups.values()].flatMap((group) => {
      const one = (kind: string) => { const found = group.filter((row) => row.kind === kind); return found.length === 1 ? found[0] : undefined; };
      const method = one("LOGIN_FORM_METHOD"); const action = one("LOGIN_FORM_ACTION"); const username = one("LOGIN_FIELD_USERNAME"); const password = one("LOGIN_FIELD_PASSWORD"); const submit = one("LOGIN_SUBMIT_TARGET");
      if (!method || !action || !username || !password || !submit) return [];
      return (method.sanitizedDetails as { method?: string } | null)?.method === "POST" && action.normalizedHost === run.plan.site.domain && Boolean(action.normalizedPath) && submit.evidenceHash === submitHash ? [{ method, action, username, password, submit }] : [];
    });
    if (matches.length === 0) throw new BadRequestException("login_mutation_review_evidence_group_missing");
    if (matches.length > 1) throw new BadRequestException("login_mutation_review_evidence_group_ambiguous");
    return { run, rows, ...matches[0]! };
  }
}

function digest(value: unknown) { return createHash("sha256").update(stableSerialize(value)).digest("hex"); }
