import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { stableSerialize } from "./platform-domain";
import { PlatformLoginMutationReviewService } from "./platform-login-mutation-review.service";

const releaseSha = "a".repeat(40);
const evidence = [
  { kind: "LOGIN_FORM_METHOD", evidenceHash: "method-hash", sanitizedDetails: { formIndex: 0, method: "POST" } },
  { kind: "LOGIN_FORM_ACTION", evidenceHash: "action-hash", normalizedHost: "site.test", normalizedPath: "/login", sanitizedDetails: { formIndex: 0, queryPolicy: "none" } },
  { kind: "LOGIN_FIELD_USERNAME", evidenceHash: "username-hash", sanitizedDetails: { formIndex: 0 } },
  { kind: "LOGIN_FIELD_PASSWORD", evidenceHash: "password-hash", sanitizedDetails: { formIndex: 0 } },
  { kind: "LOGIN_SUBMIT_TARGET", evidenceHash: "submit-hash", sanitizedDetails: { formIndex: 0 } }
];

function fixture(overrides: { user?: unknown; envelope?: unknown; run?: unknown; rows?: unknown[]; reviewApproval?: unknown } = {}) {
  let envelope = overrides.envelope ?? { id: "envelope-1", adapterVersionId: "version-1", envelopeVersion: 1, envelopeHash: "envelope-hash", status: "NEEDS_REVIEW", loginAssertionId: "assertion-1" };
  const prisma = {
    user: { findUnique: vi.fn(async () => "user" in overrides ? overrides.user : { id: "operator-1", role: "operator", isActive: true }) },
    loginMutationEnvelope: {
      findUnique: vi.fn(async () => envelope),
      updateMany: vi.fn(async ({ data }: { data: Record<string, unknown> }) => { envelope = { ...envelope as object, ...data }; return { count: 1 }; })
    },
    anonymousLoginFormObservationRun: { findUnique: vi.fn(async () => overrides.run ?? { id: "run-1", planId: "plan-1", status: "COMPLETED_USEFUL", resultHash: "observation-hash", plan: { sourceAdapterVersionId: "version-1", planHash: "plan-hash", site: { domain: "site.test" } } }) },
    anonymousLoginFormEvidence: { findMany: vi.fn(async () => overrides.rows ?? evidence) },
    loginMutationReviewApproval: {
      findUnique: vi.fn(async ({ where }: { where: Record<string, unknown> }) => "id" in where ? overrides.reviewApproval ?? null : null),
      updateMany: vi.fn(async () => ({ count: 1 })),
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => ({ id: "review-approval-1", ...data }))
    },
    auditEvent: { create: vi.fn(async () => ({ id: "audit-1" })) },
    $transaction: vi.fn(async (callback: (tx: unknown) => Promise<unknown>) => callback(prisma))
  };
  return { service: new PlatformLoginMutationReviewService(prisma as never, { get: vi.fn(() => releaseSha) } as never), prisma };
}

describe("PlatformLoginMutationReviewService", () => {
  it("creates an immutable one-shot approval bound to actor, envelope, evidence, adapter and release", async () => {
    const { service, prisma } = fixture();
    const created = await service.createApproval({
      envelopeId: "envelope-1", observationRunId: "run-1", observationEvidenceHash: "observation-hash",
      submitEvidenceHash: "submit-hash", expiresInMinutes: 20, actorId: "operator-1"
    });

    expect(created).toMatchObject({ id: "review-approval-1", envelopeId: "envelope-1", observationRunId: "run-1", releaseSha, approvedByUserId: "operator-1", oneShot: true });
    expect(prisma.loginMutationReviewApproval.create).toHaveBeenCalledOnce();
    expect(prisma.loginMutationReviewApproval.create).toHaveBeenCalledWith({ data: {
      envelopeId: "envelope-1", envelopeVersion: 1, envelopeHash: "envelope-hash",
      observationRunId: "run-1", observationEvidenceHash: "observation-hash", submitEvidenceHash: "submit-hash",
      adapterVersionId: "version-1", releaseSha, approvedByUserId: "operator-1", expiresAt: expect.any(Date),
      oneShot: true, approvalHash: expect.any(String)
    } });
    const data = prisma.loginMutationReviewApproval.create.mock.calls[0]![0].data as Record<string, unknown>;
    const { approvalHash, expiresAt, ...modelFields } = data;
    expect(approvalHash).toBe(createHash("sha256").update(stableSerialize({
      version: 1, ...modelFields, expiresAt: (expiresAt as Date).toISOString()
    })).digest("hex"));
    expect(prisma.loginMutationEnvelope.findUnique).toHaveBeenCalledWith({ where: { id: "envelope-1" } });
  });

  it("atomically consumes a matching approval, reviews the envelope, and writes an audit event", async () => {
    const reviewApproval = {
      id: "review-approval-1", envelopeId: "envelope-1", envelopeVersion: 1, envelopeHash: "envelope-hash",
      observationRunId: "run-1", observationEvidenceHash: "observation-hash", submitEvidenceHash: "submit-hash",
      adapterVersionId: "version-1", releaseSha, approvedByUserId: "operator-1", oneShot: true,
      status: "APPROVED_NOT_STARTED", consumedAt: null, expiresAt: new Date("2099-01-01T00:00:00.000Z")
    };
    const { service, prisma } = fixture({ reviewApproval });

    await expect(service.review({ approvalId: "review-approval-1", actorId: "operator-1", observationEvidenceHash: "observation-hash", submitEvidenceHash: "submit-hash" })).resolves.toMatchObject({ status: "REVIEWED", reviewedBy: "operator-1", expectedSubmitEvidenceHash: "submit-hash" });
    expect(prisma.loginMutationReviewApproval.updateMany).toHaveBeenCalledOnce();
    expect(prisma.loginMutationEnvelope.updateMany).toHaveBeenCalledOnce();
    expect(prisma.auditEvent.create).toHaveBeenCalledOnce();
    expect(prisma.$transaction).toHaveBeenCalledOnce();
  });

  it("reviews only the coherent login form among search, login, and newsletter evidence", async () => {
    const rows = [
      { kind: "LOGIN_FORM_METHOD", evidenceHash: "search-method", sanitizedDetails: { formIndex: 0, method: "POST" } },
      { kind: "LOGIN_FORM_ACTION", evidenceHash: "search-action", normalizedHost: "site.test", normalizedPath: "/search/site", sanitizedDetails: { formIndex: 0, queryPolicy: "none" } },
      { kind: "LOGIN_SUBMIT_TARGET", evidenceHash: "search-submit", sanitizedDetails: { formIndex: 0 } },
      { kind: "LOGIN_FORM_METHOD", evidenceHash: "login-method", sanitizedDetails: { formIndex: 1, method: "POST" } },
      { kind: "LOGIN_FORM_ACTION", evidenceHash: "login-action", normalizedHost: "site.test", normalizedPath: "/user", sanitizedDetails: { formIndex: 1, queryPolicy: "none" } },
      { kind: "LOGIN_FIELD_USERNAME", evidenceHash: "login-username", sanitizedDetails: { formIndex: 1 } },
      { kind: "LOGIN_FIELD_PASSWORD", evidenceHash: "login-password", sanitizedDetails: { formIndex: 1 } },
      { kind: "LOGIN_SUBMIT_TARGET", evidenceHash: "login-submit", sanitizedDetails: { formIndex: 1 } },
      { kind: "LOGIN_FORM_METHOD", evidenceHash: "newsletter-method", sanitizedDetails: { formIndex: 2, method: "POST" } },
      { kind: "LOGIN_FORM_ACTION", evidenceHash: "newsletter-action", normalizedHost: "newsletter.test", normalizedPath: "/subscribe", sanitizedDetails: { formIndex: 2, queryPolicy: "none" } },
      { kind: "LOGIN_SUBMIT_TARGET", evidenceHash: "newsletter-submit", sanitizedDetails: { formIndex: 2 } }
    ];
    const reviewApproval = {
      id: "review-approval-1", envelopeId: "envelope-1", envelopeVersion: 1, envelopeHash: "envelope-hash",
      observationRunId: "run-1", observationEvidenceHash: "observation-hash", submitEvidenceHash: "login-submit",
      adapterVersionId: "version-1", releaseSha, approvedByUserId: "operator-1", oneShot: true,
      status: "APPROVED_NOT_STARTED", consumedAt: null, expiresAt: new Date("2099-01-01T00:00:00.000Z")
    };
    const { service } = fixture({ rows, reviewApproval });

    await expect(service.review({ approvalId: "review-approval-1", actorId: "operator-1", observationEvidenceHash: "observation-hash", submitEvidenceHash: "login-submit" })).resolves.toMatchObject({
      status: "REVIEWED",
      allowedPath: "/user",
      expectedSubmitEvidenceHash: "login-submit",
      expectedFieldEvidenceHashes: ["login-username", "login-password"],
      provenance: { evidence: { method: "login-method", action: "login-action", username: "login-username", password: "login-password", submit: "login-submit" } }
    });
  });

  it("fails closed when no form has the complete evidence group", async () => {
    const { service, prisma } = fixture({ rows: evidence.filter((row) => row.kind !== "LOGIN_FIELD_PASSWORD") });

    await expect(service.createApproval({
      envelopeId: "envelope-1", observationRunId: "run-1", observationEvidenceHash: "observation-hash",
      submitEvidenceHash: "submit-hash", expiresInMinutes: 20, actorId: "operator-1"
    })).rejects.toThrow("login_mutation_review_evidence_group_missing");
    expect(prisma.loginMutationReviewApproval.create).not.toHaveBeenCalled();
  });

  it("fails closed when more than one form matches the approved submit evidence", async () => {
    const duplicate = evidence.map((row) => ({
      ...row,
      evidenceHash: row.kind === "LOGIN_SUBMIT_TARGET" ? row.evidenceHash : `${row.evidenceHash}-duplicate`,
      sanitizedDetails: { ...row.sanitizedDetails, formIndex: 1 }
    }));
    const { service, prisma } = fixture({ rows: [...evidence, ...duplicate] });

    await expect(service.createApproval({
      envelopeId: "envelope-1", observationRunId: "run-1", observationEvidenceHash: "observation-hash",
      submitEvidenceHash: "submit-hash", expiresInMinutes: 20, actorId: "operator-1"
    })).rejects.toThrow("login_mutation_review_evidence_group_ambiguous");
    expect(prisma.loginMutationReviewApproval.create).not.toHaveBeenCalled();
  });

  it.each(["ai", "system", "observer", "executor"])("rejects %s as a non-operator actor", async (actorId) => {
    const { service, prisma } = fixture({ user: null });
    await expect(service.createApproval({ envelopeId: "envelope-1", observationRunId: "run-1", observationEvidenceHash: "observation-hash", submitEvidenceHash: "submit-hash", expiresInMinutes: 20, actorId })).rejects.toThrow("actor_invalid");
    expect(prisma.loginMutationReviewApproval.create).not.toHaveBeenCalled();
  });

  it.each([
    { status: "CONSUMED", consumedAt: new Date(), expiresAt: new Date("2099-01-01T00:00:00.000Z") },
    { status: "APPROVED_NOT_STARTED", consumedAt: null, expiresAt: new Date("2000-01-01T00:00:00.000Z") }
  ])("rejects reused or expired approval before transaction", async (lifecycle) => {
    const { service, prisma } = fixture({ reviewApproval: { id: "review-approval-1", oneShot: true, ...lifecycle } });
    await expect(service.review({ approvalId: "review-approval-1", actorId: "operator-1", observationEvidenceHash: "observation-hash", submitEvidenceHash: "submit-hash" })).rejects.toThrow("approval_unavailable");
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it("rejects evidence or release mismatch before transaction", async () => {
    const reviewApproval = { id: "review-approval-1", envelopeId: "envelope-1", envelopeVersion: 1, envelopeHash: "envelope-hash", observationRunId: "run-1", observationEvidenceHash: "observation-hash", submitEvidenceHash: "submit-hash", adapterVersionId: "version-1", releaseSha: "b".repeat(40), approvedByUserId: "operator-1", oneShot: true, status: "APPROVED_NOT_STARTED", consumedAt: null, expiresAt: new Date("2099-01-01T00:00:00.000Z") };
    const { service, prisma } = fixture({ reviewApproval });
    await expect(service.review({ approvalId: "review-approval-1", actorId: "operator-1", observationEvidenceHash: "changed", submitEvidenceHash: "submit-hash" })).rejects.toThrow("approval_mismatch");
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });
});
