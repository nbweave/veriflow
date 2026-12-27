import { randomInt, randomUUID } from "node:crypto";
import { Prisma, PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createReauthorizationTx, consumeReauthorizationTx, REAUTHORIZATION_APPROVED, revokeReauthorizationTx } from "./account-recovery-reauthorization";
import { assertAccountRecoveryAvailableTx } from "./platform-conveyor.service";

/**
 * Real-PostgreSQL verification of the one-time recovery reauthorization (codex seq 384): the advisory locks, the
 * unique keys, the guarded consume and the concurrent races cannot be shown by fakes. It builds the exact target-site
 * site shape (two empty LEGACY rows and one invalid row beside the submitted VNEXT credential, whose own
 * REGISTRATION_SUBMIT is SETTLED/INDETERMINATE, and one finished recovery whose single LOGIN_SUBMIT was dispatched and
 * ended account-recovery:unknown:login-effect-absent). Runs only when REAUTH_TEST_DATABASE_URL points at the disposable
 * local database "reauthtest".
 */
const databaseUrl = process.env.REAUTH_TEST_DATABASE_URL;
const suite = databaseUrl ? describe : describe.skip;
const RELEASE = "f".repeat(40);
const OTHER_RELEASE = "e".repeat(40);

suite("account recovery reauthorization on PostgreSQL", () => {
  const prisma = new PrismaClient({ datasourceUrl: databaseUrl });
  beforeAll(async () => {
    await prisma.$connect();
    const [{ current_database: db }] = await prisma.$queryRawUnsafe<{ current_database: string }[]>("select current_database()");
    if (db !== "reauthtest") throw new Error(`refusing to run against database ${db}; expected the disposable "reauthtest"`);
    const host = new URL(databaseUrl!).hostname;
    if (host !== "127.0.0.1" && host !== "localhost") throw new Error(`refusing to run against non-loopback host ${host}`);
  });
  afterAll(async () => prisma.$disconnect());

  type Lineage = Awaited<ReturnType<typeof lineage>>;
  async function lineage(options: { priorOutcome?: string; priorLoginStatus?: string; priorAttemptStatus?: string } = {}) {
    const s = randomUUID().slice(0, 12);
    const user = await prisma.user.create({ data: { email: `reauth-${s}@example.test`, passwordHash: `fixture:${s}`, role: "operator" } });
    const project = await prisma.project.create({ data: { number: `reauth-${s}`, targetUrl: "https://target.example.test", requiredLinks: 1 } });
    const otherProject = await prisma.project.create({ data: { number: `reauth-other-${s}`, targetUrl: "https://target.example.test", requiredLinks: 1 } });
    const target = await prisma.targetLink.create({ data: { projectId: project.id, url: "https://target.example.test", anchor: "a" } });
    const site = await prisma.site.create({ data: { url: `https://${s}.fixture.example.test`, domain: `${s}.fixture.example.test`, status: "active", automationAllowed: true, permissionSource: "synthetic: reauthorization PostgreSQL fixture" } });
    const intake = await prisma.siteIntakeBatch.create({ data: { targetUrl: target.url, requestedTests: 1 } });
    // The target-site site shape: two empty LEGACY allocations and one invalid row beside the selected credential.
    for (const i of [1, 2]) await prisma.siteAccountCredential.create({ data: { siteId: site.id, secretRef: `legacy-${s}-${i}`, status: "allocated", sourceLane: "LEGACY" } });
    await prisma.siteAccountCredential.create({ data: { siteId: site.id, secretRef: `invalid-${s}`, status: "invalid", sourceLane: "VNEXT" } });
    const conveyorAt = async (key: string, policy: Record<string, unknown>, projectRunId: string | null, status: string) => prisma.placementConveyor.create({ data: {
      idempotencyKey: key, intakeBatchId: (await prisma.siteIntakeBatch.create({ data: { targetUrl: target.url, requestedTests: 1 } })).id, targetLinkId: target.id, createdByUserId: user.id, projectRunId, projectRunSlot: projectRunId ? 0 : null,
      inputDomains: [site.domain], status, policy: { schemaVersion: "placement-conveyor-policy-v1", executionScope: "FULL_FLOW", allowedEffects: "LIVE", targetLinkId: target.id, ...policy } as Prisma.InputJsonValue,
    } });
    const attemptAt = async (conveyorId: string, runId: string, status: string, blockerCode: string | null) => prisma.placementConveyorAttempt.create({ data: {
      conveyorId, siteId: site.id, domain: site.domain, inputIndex: 0, attemptNumber: 1, route: "UNKNOWN", stage: status === "TERMINAL" ? "TERMINAL" : "QUEUED",
      status, outcome: status === "TERMINAL" ? "POLICY_BLOCKED" : null, blockerCode, platformRunId: runId,
    } });
    const runAt = (key: string) => prisma.platformRun.create({ data: { idempotencyKey: key, siteId: site.id, entityId: target.id } });
    const intentAt = (runId: string, attemptId: string, operation: string, status: string, dispatchedAt: Date | null, extra: Record<string, unknown> = {}) => prisma.placementMutationIntent.create({ data: {
      idempotencyKey: `intent-${randomUUID()}`, runId, conveyorAttemptId: attemptId, siteId: site.id, mutationGeneration: 1, leaseGeneration: 1,
      leaseOwner: "fixture", mutationClass: operation, operation, fulfillmentRef: `fulfillment:${randomUUID()}`, status, dispatchedAt, sourceLane: "VNEXT", ...extra,
    } });
    // The original registration: its own conveyor, attempt and SETTLED/INDETERMINATE REGISTRATION_SUBMIT.
    const originalRun = await runAt(`orig-${s}`);
    const originalProjectRun = await prisma.projectRun.create({ data: { projectId: project.id, sequence: 1, status: "completed", executionOwner: "vnext" } });
    const originalConveyor = await conveyorAt(`orig-${s}`, {}, originalProjectRun.id, "COMPLETED");
    const originalAttempt = await attemptAt(originalConveyor.id, originalRun.id, "TERMINAL", "reconciliation:registration_submit:indeterminate");
    const registration = await intentAt(originalRun.id, originalAttempt.id, "REGISTRATION_SUBMIT", "SETTLED", new Date(Date.now() - 86_400_000), { reconciliationCode: "INDETERMINATE" });
    const credential = await prisma.siteAccountCredential.create({ data: {
      siteId: site.id, secretRef: `vnext-${s}`, status: "submitted", sourceLane: "VNEXT", firstSubmittedAt: new Date(Date.now() - 86_400_000),
      mutationIntentId: registration.id, runId: originalRun.id, intentId: registration.fulfillmentRef,
    } });
    // The finished recovery: one dispatched LOGIN_SUBMIT, outcome unknown.
    const priorRun = await runAt(`prior-${s}`);
    const priorProjectRun = await prisma.projectRun.create({ data: { projectId: project.id, sequence: 2, status: "completed", executionOwner: "vnext" } });
    const priorConveyor = await conveyorAt(`prior-${s}`, { accountRecovery: { credentialId: credential.id, mode: "ACCOUNT_ONLY" }, accountRecoveryRequestKey: `old-key-${s}` }, priorProjectRun.id, "COMPLETED");
    const priorAttempt = await attemptAt(priorConveyor.id, priorRun.id, options.priorAttemptStatus ?? "TERMINAL", options.priorOutcome ?? "account-recovery:unknown:login-effect-absent");
    const priorLogin = await intentAt(priorRun.id, priorAttempt.id, "LOGIN_SUBMIT", options.priorLoginStatus ?? "SETTLED", new Date(Date.now() - 3_600_000), { reconciliationCode: "EFFECT_ABSENT" });
    return { s, user, project, otherProject, target, site, intake, credential, registration, originalRun, priorConveyor, priorAttempt, priorLogin, conveyorAt, attemptAt, runAt, intentAt };
  }
  const now = () => new Date();
  const input = (l: Lineage, overrides: Record<string, unknown> = {}) => ({
    credentialId: l.credential.id, siteId: l.site.id, priorLoginIntentId: l.priorLogin.id, requestKey: `reauth-key-${l.s}`, releaseSha: RELEASE,
    ownerDecisionRef: "evidence-session:fixture-20261001:seq-1#fixture", reason: "postgres fixture", expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    projectId: l.project.id, approvedByUserId: l.user.id, originalRegistrationIntentId: l.registration.id, originalRunId: l.originalRun.id,
    runningReleaseSha: RELEASE, now: now(), ...overrides,
  });
  const create = (l: Lineage, overrides: Record<string, unknown> = {}) =>
    prisma.$transaction((tx) => createReauthorizationTx(tx, input(l, overrides) as never), { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted });
  const marker = (l: Lineage) => ({ credentialId: l.credential.id, mode: "ACCOUNT_ONLY" as const });
  /** What createOrGet does for a recovery: the guarded check, a conveyor with a PENDING attempt, then the consume. */
  const admit = (l: Lineage, requestKey: string | null, overrides: { releaseSha?: string; projectId?: string; now?: Date } = {}) => prisma.$transaction(async (tx) => {
    const at = overrides.now ?? now();
    const reauthorization = await assertAccountRecoveryAvailableTx(tx, marker(l), l.site.id, { requestKey, projectId: overrides.projectId ?? l.project.id, releaseSha: overrides.releaseSha ?? RELEASE, now: at });
    // Project-owned, as a U2 recovery conveyor is (its ownership cannot change later).
    const projectRun = await tx.projectRun.create({ data: { projectId: l.project.id, sequence: randomInt(100, 2_000_000_000), status: "running", executionOwner: "vnext" } });
    const conveyor = await tx.placementConveyor.create({ data: {
      idempotencyKey: `admit-${randomUUID()}`, intakeBatchId: (await tx.siteIntakeBatch.create({ data: { targetUrl: l.target.url, requestedTests: 1 } })).id, targetLinkId: l.target.id, inputDomains: [l.site.domain], status: "ADMISSION_PENDING",
      projectRunId: projectRun.id, projectRunSlot: 0,
      policy: { schemaVersion: "placement-conveyor-policy-v1", accountRecovery: marker(l), ...(requestKey ? { accountRecoveryRequestKey: requestKey } : {}), ...(reauthorization ? { accountRecoveryReauthorization: { id: reauthorization.id, releaseSha: reauthorization.releaseSha } } : {}) } as Prisma.InputJsonValue,
    } });
    await tx.placementConveyorAttempt.create({ data: { conveyorId: conveyor.id, siteId: l.site.id, domain: l.site.domain, inputIndex: 0, attemptNumber: 1, route: "UNKNOWN", stage: "QUEUED", status: "PENDING" } });
    if (reauthorization) await consumeReauthorizationTx(tx, reauthorization, conveyor.id, l.user.id, at);
    return { conveyorId: conveyor.id, reauthorization: reauthorization ?? null };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted });
  const digest = async (l: Lineage) => JSON.stringify(await Promise.all([
    prisma.siteAccountCredential.findMany({ where: { siteId: l.site.id }, orderBy: { id: "asc" } }),
    prisma.placementMutationIntent.findMany({ where: { siteId: l.site.id }, orderBy: { id: "asc" } }),
    prisma.placementConveyorAttempt.findMany({ where: { siteId: l.site.id }, orderBy: { id: "asc" } }),
    prisma.placementConveyor.findMany({ where: { targetLinkId: l.target.id }, orderBy: { id: "asc" } }),
  ]));

  it("creates one record bound to the exact lineage, writes one AuditEvent, and changes no existing row", async () => {
    const l = await lineage();
    const before = await digest(l);
    const row = await create(l);
    expect(row).toMatchObject({
      credentialId: l.credential.id, siteId: l.site.id, projectId: l.project.id, originalRegistrationIntentId: l.registration.id, originalRunId: l.originalRun.id,
      priorConveyorId: l.priorConveyor.id, priorAttemptId: l.priorAttempt.id, priorLoginIntentId: l.priorLogin.id, priorOutcomeCode: "account-recovery:unknown:login-effect-absent",
      status: REAUTHORIZATION_APPROVED, consumedAt: null, consumedByConveyorId: null, releaseSha: RELEASE,
    });
    expect(row.authorizationHash).toMatch(/^sha256:[a-f0-9]{64}$/u);
    expect(await digest(l)).toBe(before);
    expect(await prisma.auditEvent.count({ where: { entityId: row.id, action: "account_recovery_reauthorization.created" } })).toBe(1);
  });

  it.each([
    ["a release other than the running one", { releaseSha: OTHER_RELEASE }, "RELEASE_MISMATCH"],
    ["an expiry beyond 24 h", { expiresAt: new Date(Date.now() + 25 * 3_600_000).toISOString() }, "EXPIRY_OUT_OF_RANGE"],
    ["an expiry in the past", { expiresAt: new Date(Date.now() - 1000).toISOString() }, "EXPIRY_OUT_OF_RANGE"],
    ["a stale prior login id", { priorLoginIntentId: "intent-not-latest" }, "PRIOR_LOGIN_NOT_LATEST"],
    ["another project", { projectIdFrom: "other" }, "PRIOR_RECOVERY_BINDING_MISMATCH"],
    ["a changed original lineage", { originalRunId: "run-elsewhere" }, "LINEAGE_CHANGED"],
  ])("refuses %s", async (_label, overrides, code) => {
    const l = await lineage();
    const o: Record<string, unknown> = { ...overrides };
    if (o.projectIdFrom === "other") { delete o.projectIdFrom; o.projectId = l.otherProject.id; }
    await expect(create(l, o)).rejects.toThrow(`ACCOUNT_RECOVERY_REAUTHORIZATION_REFUSED:${code}`);
  });

  it.each([
    ["an activation-needed outcome (deferred)", { priorOutcome: "account-recovery:activation-needed" }, "PRIOR_OUTCOME_NOT_ELIGIBLE"],
    ["a confirmed outcome", { priorOutcome: "account-recovery:confirmed" }, "PRIOR_OUTCOME_NOT_ELIGIBLE"],
    ["a login not yet settled", { priorLoginStatus: "DISPATCHED" }, "PRIOR_LOGIN_NOT_SETTLED"],
    ["a recovery still running", { priorAttemptStatus: "RUNNING" }, "PRIOR_RECOVERY_NOT_FINISHED"],
  ])("refuses a prior recovery with %s", async (_label, options, code) => {
    const l = await lineage(options);
    await expect(create(l)).rejects.toThrow(`ACCOUNT_RECOVERY_REAUTHORIZATION_REFUSED:${code}`);
  });

  it("refuses a confirmed credential, a request key a conveyor already used, and a second pending record", async () => {
    const l = await lineage();
    await expect(create(l, { requestKey: `old-key-${l.s}` })).rejects.toThrow("REQUEST_KEY_ALREADY_USED");
    await create(l);
    await expect(create(l, { requestKey: `second-key-${l.s}` })).rejects.toThrow("APPROVAL_ALREADY_PENDING");
    const c = await lineage();
    await prisma.siteAccountCredential.update({ where: { id: c.credential.id }, data: { status: "confirmed", confirmedAt: new Date() } });
    await expect(create(c)).rejects.toThrow("CREDENTIAL_CHANGED");
  });

  it("two concurrent creations: exactly one record", async () => {
    const l = await lineage();
    const results = await Promise.allSettled([create(l, { requestKey: `race-a-${l.s}` }), create(l, { requestKey: `race-b-${l.s}` })]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(await prisma.accountRecoveryReauthorization.count({ where: { credentialId: l.credential.id } })).toBe(1);
  });

  it("without a matching record a used history is refused; with it, exactly one admission consumes it", async () => {
    const l = await lineage();
    await expect(admit(l, null)).rejects.toThrow("ACCOUNT_RECOVERY_REAUTHORIZATION_REQUIRED");
    const row = await create(l);
    await expect(admit(l, `unbound-key-${l.s}`)).rejects.toThrow("ACCOUNT_RECOVERY_REAUTHORIZATION_REQUIRED");
    const admitted = await admit(l, row.requestKey);
    expect(admitted.reauthorization?.id).toBe(row.id);
    const after = await prisma.accountRecoveryReauthorization.findUniqueOrThrow({ where: { id: row.id } });
    expect(after).toMatchObject({ status: "CONSUMED", consumedByConveyorId: admitted.conveyorId });
    expect(await prisma.auditEvent.count({ where: { entityId: row.id, action: "account_recovery_reauthorization.consumed" } })).toBe(1);
    // The consumed record never admits again: the new recovery is in progress, and once it ends, the record is used.
    await expect(admit(l, row.requestKey)).rejects.toThrow("ACCOUNT_RECOVERY_IN_PROGRESS");
    await prisma.placementConveyorAttempt.updateMany({ where: { conveyorId: admitted.conveyorId }, data: { status: "TERMINAL", stage: "TERMINAL" } });
    await expect(admit(l, row.requestKey)).rejects.toThrow("ACCOUNT_RECOVERY_REAUTHORIZATION_REQUIRED");
  });

  it("two concurrent admissions with the one key: exactly one conveyor consumes the record", async () => {
    const l = await lineage();
    const row = await create(l);
    const results = await Promise.allSettled([admit(l, row.requestKey), admit(l, row.requestKey)]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const after = await prisma.accountRecoveryReauthorization.findUniqueOrThrow({ where: { id: row.id } });
    expect(after.status).toBe("CONSUMED");
    expect(await prisma.placementConveyor.count({ where: { policy: { path: ["accountRecoveryReauthorization", "id"], equals: row.id } } })).toBe(1);
  });

  it.each([
    ["another release", { releaseSha: OTHER_RELEASE }],
    ["another project", { projectIdFrom: "other" }],
    ["an expired record", { now: new Date(Date.now() + 2 * 3_600_000) }],
  ])("a record never admits %s", async (_label, overrides) => {
    const l = await lineage();
    const row = await create(l);
    const o: Record<string, unknown> = { ...overrides };
    if (o.projectIdFrom === "other") { delete o.projectIdFrom; o.projectId = l.otherProject.id; }
    await expect(admit(l, row.requestKey, o as never)).rejects.toThrow("ACCOUNT_RECOVERY_REAUTHORIZATION_REQUIRED");
    expect((await prisma.accountRecoveryReauthorization.findUniqueOrThrow({ where: { id: row.id } })).status).toBe(REAUTHORIZATION_APPROVED);
  });

  it("a revoked record never admits, and only a record that admitted nothing can be revoked", async () => {
    const l = await lineage();
    const row = await create(l);
    await prisma.$transaction((tx) => revokeReauthorizationTx(tx, { id: row.id, projectId: l.project.id, revokedByUserId: l.user.id, reason: "fixture", now: now() }));
    await expect(admit(l, row.requestKey)).rejects.toThrow("ACCOUNT_RECOVERY_REAUTHORIZATION_REQUIRED");
    await expect(prisma.$transaction((tx) => revokeReauthorizationTx(tx, { id: row.id, projectId: l.project.id, revokedByUserId: l.user.id, reason: "again", now: now() }))).rejects.toThrow("NOT_REVOCABLE");
  });

  it("a record goes stale when the latest used login changes after it was approved", async () => {
    const l = await lineage();
    const row = await create(l);
    // Another recovery of the same credential dispatches a login afterwards (out of band): the binding is no longer the latest.
    const run = await l.runAt(`late-${l.s}`);
    // Same project and site, same outcome: only the newer login itself makes the record stale.
    const lateProjectRun = await prisma.projectRun.create({ data: { projectId: l.project.id, sequence: randomInt(100, 2_000_000_000), status: "completed", executionOwner: "vnext" } });
    const conveyor = await l.conveyorAt(`late-${l.s}`, { accountRecovery: marker(l) }, lateProjectRun.id, "COMPLETED");
    const attempt = await l.attemptAt(conveyor.id, run.id, "TERMINAL", "account-recovery:unknown:login-effect-absent");
    await l.intentAt(run.id, attempt.id, "LOGIN_SUBMIT", "SETTLED", new Date());
    await expect(admit(l, row.requestKey)).rejects.toThrow("ACCOUNT_RECOVERY_REAUTHORIZATION_REQUIRED");
  });

  it("no lifetime cap: after the reauthorized login, a new record bound to the new latest login admits once more", async () => {
    const l = await lineage();
    const first = await create(l);
    const admitted = await admit(l, first.requestKey);
    // The admitted recovery dispatches its one login and ends unknown again.
    const run = await l.runAt(`second-${l.s}`);
    const attempt = await prisma.placementConveyorAttempt.findFirstOrThrow({ where: { conveyorId: admitted.conveyorId } });
    await prisma.placementConveyorAttempt.update({ where: { id: attempt.id }, data: { status: "TERMINAL", stage: "TERMINAL", blockerCode: "account-recovery:unknown:login-effect-absent", platformRunId: run.id } });
    await prisma.placementConveyor.update({ where: { id: admitted.conveyorId }, data: { status: "COMPLETED" } });
    const secondLogin = await l.intentAt(run.id, attempt.id, "LOGIN_SUBMIT", "SETTLED", new Date());
    await expect(create(l, { requestKey: `stale-${l.s}` })).rejects.toThrow("PRIOR_LOGIN_NOT_LATEST");
    const second = await create(l, { requestKey: `next-${l.s}`, priorLoginIntentId: secondLogin.id });
    expect(second).toMatchObject({ priorLoginIntentId: secondLogin.id, priorConveyorId: admitted.conveyorId, status: REAUTHORIZATION_APPROVED });
    expect((await admit(l, second.requestKey)).reauthorization?.id).toBe(second.id);
  });

  it("a reauthorized recovery that ended before any login dispatch consumes no login eligibility: the same history may be reauthorized again", async () => {
    const l = await lineage();
    const first = await create(l);
    const admitted = await admit(l, first.requestKey);
    // It ends with its login cancelled before dispatch (or with no login at all).
    const run = await l.runAt(`undispatched-${l.s}`);
    const attempt = await prisma.placementConveyorAttempt.findFirstOrThrow({ where: { conveyorId: admitted.conveyorId } });
    await prisma.placementConveyorAttempt.update({ where: { id: attempt.id }, data: { status: "TERMINAL", stage: "TERMINAL", platformRunId: run.id } });
    await prisma.placementConveyor.update({ where: { id: admitted.conveyorId }, data: { status: "COMPLETED" } });
    await l.intentAt(run.id, attempt.id, "LOGIN_SUBMIT", "CANCELLED", null);
    const again = await create(l, { requestKey: `again-${l.s}` });
    expect(again.priorLoginIntentId).toBe(l.priorLogin.id);
    expect((await admit(l, again.requestKey)).reauthorization?.id).toBe(again.id);
  });

  it("admission re-checks the original lineage: a credential re-pointed after approval never admits", async () => {
    const l = await lineage();
    const row = await create(l);
    const otherRun = await l.runAt(`repointed-${l.s}`);
    await prisma.siteAccountCredential.update({ where: { id: l.credential.id }, data: { runId: otherRun.id } });
    await expect(admit(l, row.requestKey)).rejects.toThrow("ACCOUNT_RECOVERY_REAUTHORIZATION_REQUIRED");
    await prisma.siteAccountCredential.update({ where: { id: l.credential.id }, data: { runId: l.originalRun.id } });
    expect((await admit(l, row.requestKey)).reauthorization?.id).toBe(row.id);
  });

  it("admission re-checks the prior outcome: a prior attempt whose blocker changed after approval never admits", async () => {
    const l = await lineage();
    const row = await create(l);
    await prisma.placementConveyorAttempt.update({ where: { id: l.priorAttempt.id }, data: { blockerCode: "account-recovery:activation-needed" } });
    await expect(admit(l, row.requestKey)).rejects.toThrow("ACCOUNT_RECOVERY_REAUTHORIZATION_REQUIRED");
    expect((await prisma.accountRecoveryReauthorization.findUniqueOrThrow({ where: { id: row.id } })).status).toBe(REAUTHORIZATION_APPROVED);
  });

  it("the consume is guarded: a record already consumed or revoked cannot be consumed again, even if a caller skipped the match", async () => {
    const l = await lineage();
    const row = await create(l);
    const first = await admit(l, row.requestKey);
    const consumed = await prisma.accountRecoveryReauthorization.findUniqueOrThrow({ where: { id: row.id } });
    await expect(prisma.$transaction((tx) => consumeReauthorizationTx(tx, consumed, `conveyor-${randomUUID()}`, l.user.id, now()))).rejects.toThrow("ACCOUNT_RECOVERY_REAUTHORIZATION_ALREADY_USED");
    expect(await prisma.accountRecoveryReauthorization.findUniqueOrThrow({ where: { id: row.id } })).toMatchObject({ status: "CONSUMED", consumedByConveyorId: first.conveyorId });
    const r = await lineage();
    const revokedRow = await create(r);
    await prisma.$transaction((tx) => revokeReauthorizationTx(tx, { id: revokedRow.id, projectId: r.project.id, revokedByUserId: r.user.id, reason: "fixture", now: now() }));
    await expect(prisma.$transaction((tx) => consumeReauthorizationTx(tx, revokedRow, `conveyor-${randomUUID()}`, r.user.id, now()))).rejects.toThrow("ACCOUNT_RECOVERY_REAUTHORIZATION_ALREADY_USED");
  });

  it("the binding fields are covered by the hash: a record edited in place never admits", async () => {
    const l = await lineage();
    const row = await create(l);
    await prisma.accountRecoveryReauthorization.update({ where: { id: row.id }, data: { reason: "edited after approval" } });
    await expect(admit(l, row.requestKey)).rejects.toThrow("ACCOUNT_RECOVERY_REAUTHORIZATION_REQUIRED");
  });
});
