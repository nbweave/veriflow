import { describe, expect, it, vi } from "vitest";
import { ProjectsController } from "./projects.controller";
import { ProjectsService } from "./projects.service";
import { mutationReconciliationReceiptRef } from "../platform/platform-mutation-admission";
import { reauthorizationHash } from "../platform/account-recovery-reauthorization";

const RELEASE = "f".repeat(40);

function controllerAndServiceFixture() {
  const markWritten = vi.fn();
  const createdRow = {
    id: "reauth-row-1",
    credentialId: "credential-submitted",
    siteId: "site-recovery",
    projectId: "project-1",
    originalRegistrationIntentId: "registration-mutation-1",
    originalRunId: "original-run-1",
    priorConveyorId: "conveyor-prior-1",
    priorAttemptId: "attempt-prior-1",
    priorLoginIntentId: "login-intent-prior-1",
    priorOutcomeCode: "account-recovery:unknown:login-effect-absent",
    requestKey: "reauth-key-0001",
    releaseSha: RELEASE,
    ownerDecisionRef: "decision:owner-ref-1",
    reason: "approved one additional recovery login",
    approvedByUserId: "operator-1",
    approvedAt: new Date("2026-10-01T12:00:00.000Z"),
    expiresAt: new Date("2026-10-01T18:00:00.000Z"),
    status: "APPROVED",
    consumedAt: null,
    consumedByConveyorId: null,
    revokedAt: null,
    revokedByUserId: null,
    revokeReason: null,
    createdAt: new Date("2026-10-01T12:00:00.000Z"),
    updatedAt: new Date("2026-10-01T12:00:00.000Z"),
    authorizationHash: "",
  };
  createdRow.authorizationHash = reauthorizationHash(createdRow);

  const tx = {
    $executeRaw: vi.fn(async () => 1),
    siteAccountCredential: {
      findUnique: vi.fn(async () => ({
        id: "credential-submitted",
        siteId: "site-recovery",
        status: "submitted",
        confirmedAt: null,
        mutationIntentId: "registration-mutation-1",
        runId: "original-run-1",
      })),
    },
    accountRecoveryReauthorization: {
      findFirst: vi.fn(async () => null),
      findUnique: vi.fn(async ({ where }: any) => where.id === "reauth-row-1" ? createdRow : null),
      create: vi.fn(async ({ data }: any) => ({ ...createdRow, ...data })),
      updateMany: vi.fn(async ({ data }: any) => {
        Object.assign(createdRow, data);
        return { count: 1 };
      }),
    },
    placementConveyor: {
      findUnique: vi.fn(async () => null),
      findFirst: vi.fn(async () => null),
      findMany: vi.fn(async () => [{
        id: "conveyor-prior-1",
        status: "COMPLETED",
        projectRun: { projectId: "project-1" },
        attempts: [{
          id: "attempt-prior-1",
          siteId: "site-recovery",
          status: "TERMINAL",
          blockerCode: "account-recovery:unknown:login-effect-absent",
          placementMutationIntents: [{
            id: "login-intent-prior-1",
            operation: "LOGIN_SUBMIT",
            status: "SETTLED",
            dispatchedAt: new Date("2026-10-01T11:00:00.000Z"),
          }],
        }],
      }]),
    },
    placementConveyorAttempt: {
      findFirst: vi.fn(async () => null),
    },
    accountActivationAuthorization: {
      findUnique: vi.fn(async () => null),
    },
    auditEvent: { create: vi.fn(async () => ({})) },
  };

  const credentialRow = {
    id: "credential-submitted",
    siteId: "site-recovery",
    status: "submitted",
    confirmedAt: null,
    firstSubmittedAt: new Date("2026-09-30T09:00:00.000Z"),
    secretRef: "registration_provisioning_secret_1",
    writerId: "platform-fulfillment-registration-resource",
    sourceLane: "VNEXT",
    mutationIntentId: "registration-mutation-1",
    runId: "original-run-1",
    intentId: "fulfillment-original-1",
    registrationPlanHash: "a".repeat(64),
    registrationBindingHash: "b".repeat(64),
    registrationOwnerIdentity: "c".repeat(64),
    registrationLeaseId: "lease-1",
    registrationReceiptId: "receipt-1",
    registrationAuthorityPlanHash: null,
    emailAccountId: "mailbox-1",
    emailAccount: { status: "used", secretRef: "mail-secret" },
  };

  const prisma = {
    project: {
      findUnique: vi.fn(async () => ({
        id: "project-1",
        number: "PROJECT-1",
        targetUrl: "https://target.example/",
        requiredLinks: 1,
        maxBudgetUsd: 0.26,
        placementPolicy: "allow_placement_only",
        placementWorkflow: "direct",
        priority: 0,
        status: "draft",
        targetLinks: [{ id: "target-1", projectId: "project-1", url: "https://target.example/", anchor: null, description: null, linkFormat: "plain_url" }],
        stopLists: [],
        jobs: [],
      })),
    },
    siteAccountCredential: {
      findUnique: vi.fn(async () => credentialRow),
      findMany: vi.fn(async () => [credentialRow]),
    },
    placementMutationIntent: {
      findUnique: vi.fn(async () => ({
        id: "registration-mutation-1",
        operation: "REGISTRATION_SUBMIT",
        status: "SETTLED",
        reconciliationCode: "INDETERMINATE",
        settlementReceiptRef: mutationReconciliationReceiptRef("registration-mutation-1", "INDETERMINATE"),
        siteId: "site-recovery",
        runId: "original-run-1",
        fulfillmentRef: "fulfillment-original-1",
      })),
    },
    placementConveyorAttempt: {
      findUnique: vi.fn(async () => ({ siteId: "site-recovery", status: "TERMINAL", conveyor: { projectRun: { projectId: "project-1" } } })),
      findFirst: vi.fn(async () => null),
    },
    platformAccount: { findFirst: vi.fn(async () => null) },
    accountRecoveryReauthorization: {
      findMany: vi.fn(async () => [createdRow]),
    },
    $transaction: vi.fn(async (fn: any) => fn(tx)),
  };

  const service = new ProjectsService(
    prisma as never,
    { write: vi.fn(async () => undefined) } as never,
    {} as never,
    {} as never,
    undefined,
    undefined,
    undefined,
    undefined,
    { get: vi.fn((k: string) => k === "VERIFLOW_BUILD_SHA" ? RELEASE : undefined) } as never,
    undefined,
    undefined,
    { markWritten } as never,
  );
  const controller = new ProjectsController(service);
  return { controller, service, prisma, tx, markWritten, createdRow };
}

describe("ProjectsController & ProjectsService account-recovery-reauthorization routes", () => {
  it("POST :id/account-recovery-reauthorizations creates the record under ReadCommitted, marks AuditRequestContext written, and starts nothing", async () => {
    const { controller, prisma, tx, markWritten } = controllerAndServiceFixture();
    const result = await controller.createAccountRecoveryReauthorization(
      "project-1",
      {
        credentialId: "credential-submitted",
        siteId: "site-recovery",
        priorLoginIntentId: "login-intent-prior-1",
        requestKey: "reauth-key-0001",
        releaseSha: RELEASE,
        ownerDecisionRef: "decision:owner-ref-1",
        reason: "approved one additional recovery login",
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      },
      { sub: "operator-1" } as never,
    );

    expect(result).toMatchObject({
      credentialId: "credential-submitted",
      siteId: "site-recovery",
      projectId: "project-1",
      priorLoginIntentId: "login-intent-prior-1",
      requestKey: "reauth-key-0001",
      releaseSha: RELEASE,
      status: "APPROVED",
    });
    expect(prisma.$transaction).toHaveBeenCalledWith(expect.any(Function), expect.objectContaining({ isolationLevel: "ReadCommitted" }));
    expect(tx.auditEvent.create).toHaveBeenCalledTimes(1);
    expect(markWritten).toHaveBeenCalledTimes(1);
  });

  it("POST :id/account-recovery-reauthorizations/:authorizationId/revoke validates reason and marks AuditRequestContext written", async () => {
    const { controller, tx, markWritten } = controllerAndServiceFixture();
    await expect(
      controller.revokeAccountRecoveryReauthorization("project-1", "reauth-row-1", { reason: " " }, { sub: "operator-1" } as never),
    ).rejects.toThrow("ACCOUNT_RECOVERY_REAUTHORIZATION_INPUT_INVALID:reason");
    expect(markWritten).not.toHaveBeenCalled();

    const revoked = await controller.revokeAccountRecoveryReauthorization(
      "project-1",
      "reauth-row-1",
      { reason: "operator withdrew approval" },
      { sub: "operator-1" } as never,
    );
    expect(revoked).toMatchObject({ id: "reauth-row-1", status: "REVOKED" });
    expect(tx.auditEvent.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ action: "account_recovery_reauthorization.revoked", metadata: expect.objectContaining({ reason: "operator withdrew approval" }) }),
    }));
    expect(tx.accountRecoveryReauthorization.updateMany).toHaveBeenCalledTimes(1);
    expect(markWritten).toHaveBeenCalledTimes(1);
  });

  it("GET :id/account-recovery-reauthorizations returns public projections ordered by createdAt", async () => {
    const { controller, prisma } = controllerAndServiceFixture();
    const list = await controller.listAccountRecoveryReauthorizations("project-1");
    expect(prisma.accountRecoveryReauthorization.findMany).toHaveBeenCalledWith({
      where: { projectId: "project-1" },
      orderBy: { createdAt: "asc" },
    });
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({
      id: "reauth-row-1",
      credentialId: "credential-submitted",
      siteId: "site-recovery",
      projectId: "project-1",
      requestKey: "reauth-key-0001",
      status: "APPROVED",
    });
  });
});
