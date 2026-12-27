import { createHash } from "node:crypto";
import { stableSerialize } from "./platform-domain";
import { Prisma } from "@prisma/client";
import { describe, expect, it, vi } from "vitest";

vi.mock("../common/secret-store", () => ({ readSecret: vi.fn(async () => null) }));

import { activationRecipientHash, assertActivationReleaseFence } from "./account-activation-authorization";
import { PlatformConveyorRepository } from "./platform-conveyor.service";
import { activationMailFailureCode, PlatformFulfillmentEmailVerificationService } from "./platform-fulfillment-email-verification.service";
import { activationCapabilityDeclared, PrismaMutationAdmission } from "./platform-mutation-admission";
import { activationStopLabel } from "./platform-placement-fulfillment";
import { assertAccountRecoveryMutationScope } from "./platform-placement-fulfillment-durable";
import { ProductionImapActivationBackend } from "./production-imap-activation-backend";

/**
 * FALSIFIER (independent, adversarial) for the ACTIVATION_ONLY change at e7bcef4: unit-level probes with fakes, no
 * database and no network. "FIXED (was VIOLATION):" = fails against the current code and demonstrates a contract breach;
 * "HOLDS:" = a guard that was attacked and held.
 */
const RELEASE = "f".repeat(40);
const MARKER = Object.freeze({ credentialId: "credential-1", mode: "ACTIVATION_ONLY" as const, reservationLifecycleId: "lifecycle-1" });
const ACTIVATION_POLICY = Object.freeze({ accountRecovery: MARKER, accountActivationAuthorization: { id: "record-1", releaseSha: RELEASE } });

class Captured extends Error {}

describe("FALSIFIER: serializable revalidation (contract 3 'Revalidation in one serializable transaction')", () => {
  // Revised after the final review: a serializable snapshot is taken before the advisory locks, so a concurrent login
  // recovery committed during the lock wait would be invisible. The admission therefore runs ReadCommitted (fresh reads
  // after the locks; see the PostgreSQL cross-kind race test); the lineage is re-checked serializably at the wait and
  // the submit admission, and in the dispatch marker's own ReadCommitted transaction after the work lock and the run
  // row's lock.
  it("HOLDS (contract 3, admission): the ACTIVATION_ONLY conveyor-creating transaction reads fresh after the locks (ReadCommitted)", async () => {
    let options: { isolationLevel?: string } | undefined;
    const prisma = {
      placementConveyor: { findUnique: async () => null },
      $transaction: async (_fn: unknown, opts: { isolationLevel?: string }) => { options = opts; throw new Captured("captured"); },
    };
    const repository = new PlatformConveyorRepository(prisma as never);
    await repository.createOrGet({
      idempotencyKey: "falsifier-key", intentHash: "h", domains: ["example.test"], targetLinkId: "target-1", budgetMaxUsd: 1,
      maxRegistrationSubmissions: 0, maxCaptchaSolves: 0, executionScope: "FULL_FLOW" as never, existingAccountsByDomain: {}, allowedEffects: "LIVE",
      shadowManifest: null, adapterFactoryManifest: null, routeFence: null, providerCostForecast: null,
      // normalizeAccountRecovery refuses any activation without project ownership, so every activation takes this path.
      projectOwnership: { projectRunId: "project-run-1", slot: 0 } as never,
      accountRecovery: MARKER, accountRecoveryRequestKey: "activation-key-1",
    }).catch((error) => { if (!(error instanceof Captured)) throw error; });
    expect(options?.isolationLevel).toBe(Prisma.TransactionIsolationLevel.ReadCommitted);
  });

  // Adapted after the fix (a00757c): the durable admit passes `serializable` for an activation's submit; the admission
  // honours it, and an ordinary submit keeps ReadCommitted.
  // Revised after falsifier 2 and the final review: the admission's first statement takes an advisory lock, so a
  // serializable snapshot would predate the lock wait. Every EMAIL_VERIFICATION_SUBMIT admission (activation or not)
  // is ReadCommitted, exactly as at 4bfaea1: reads after the lock are fresh, and the dispatch marker re-checks the
  // activation's authority again after its own lock (activation-dispatch-marker.falsifier.test.ts).
  it("HOLDS: an EMAIL_VERIFICATION_SUBMIT admission is ReadCommitted (fresh reads after its advisory lock), as at 4bfaea1", async () => {
    let options: { isolationLevel?: string } | undefined;
    const prisma = { $transaction: async (_fn: unknown, opts: { isolationLevel?: string }) => { options = opts; throw new Captured("captured"); } };
    const admission = new PrismaMutationAdmission(prisma as never);
    await admission.admit({ operation: "EMAIL_VERIFICATION_SUBMIT", verificationArtifactRef: "a".repeat(24) } as never, { bindEmailVerificationTx: async () => undefined } as never)
      .catch((error) => { if (!(error instanceof Captured)) throw error; });
    expect(options?.isolationLevel).toBe(Prisma.TransactionIsolationLevel.ReadCommitted);
  });
});

function waitHarness(artifact: unknown, options: { usableForMs?: number } = {}) {
  const context = Object.freeze({
    runId: "run-1", fulfillmentRef: "fulfillment-1", executionOperationHash: "e".repeat(64), brokerReservationId: "broker-1", reservationLifecycleId: "lifecycle-1",
    siteId: "site-1", mailboxId: "mailbox-1", recipient: "mailbox@example.test", since: new Date("2026-09-30T00:00:00Z"), allowedHosts: ["example.test"],
    pageState: {}, reservationUsableUntil: new Date(Date.now() + (options.usableForMs ?? 3_600_000)).toISOString(),
    activation: Object.freeze({ authorizationId: "record-1", domain: "example.test", mailWaitWorkRef: null }),
  });
  const fulfillments = {
    verificationResourceContext: vi.fn(async () => context),
    claimActivationMailWait: vi.fn(async () => context),
    recordVerificationArtifactIssued: vi.fn(async () => ({ recorded: true })),
  };
  const broker = {
    restoreMailboxReservation: vi.fn(async () => undefined),
    waitForVerification: vi.fn(async () => artifact),
  };
  return { service: new PlatformFulfillmentEmailVerificationService(fulfillments as never, broker as never), fulfillments, broker };
}

describe("FALSIFIER: the activation mail wait (contract 4)", () => {
  it("FIXED (was VIOLATION) (contract 4 'OTP: a minimal-release refusal otp-unsupported'): an activation wait records and hands out an OTP value instead of refusing", async () => {
    const { service, fulfillments } = waitHarness({ kind: "otp", otp: "493817", artifactId: "b".repeat(24) });
    const result = await service.wait({ workRef: "work-1", workerId: "worker-1" }).catch((error: unknown) => error);
    expect(JSON.stringify(result)).not.toContain("493817");
    expect(fulfillments.recordVerificationArtifactIssued).not.toHaveBeenCalled();
  });

  it("HOLDS: one bounded wait <= 90 s even when the worker asks for more, claimed once, with the explicit lifecycle binding", async () => {
    const { service, fulfillments, broker } = waitHarness({ kind: "timeout" });
    await expect(service.wait({ workRef: "work-1", workerId: "worker-1", timeoutMs: 600_000 })).resolves.toMatchObject({ kind: "TIMEOUT" });
    expect(fulfillments.claimActivationMailWait).toHaveBeenCalledTimes(1);
    expect((broker.waitForVerification.mock.calls[0] as unknown as [{ timeoutMs: number }])[0].timeoutMs).toBeLessThanOrEqual(90_000);
    expect(broker.restoreMailboxReservation.mock.calls[0]).toEqual([expect.objectContaining({ binding: { lifecycleId: "lifecycle-1", domain: "example.test" } })]);
  });

  it("HOLDS: the wait never extends past the record's expiry", async () => {
    const { service, broker } = waitHarness({ kind: "timeout" }, { usableForMs: 20_000 });
    await service.wait({ workRef: "work-1", workerId: "worker-1", timeoutMs: 90_000 });
    expect((broker.waitForVerification.mock.calls[0] as unknown as [{ timeoutMs: number }])[0].timeoutMs).toBeLessThanOrEqual(20_000);
  });

  it("HOLDS: a broker or backend failure message (even one carrying a link) becomes a fixed, value-free code", () => {
    for (const message of ["production_imap_ambiguous https://example.test/activate?t=secret", "boom https://example.test/a?token=s3cr3t", "verification_url_host_invalid"]) {
      const code = activationMailFailureCode(new Error(message));
      expect(code).toMatch(/^EMAIL_VERIFICATION_ACTIVATION_[A-Z_]+$/u);
      expect(code).not.toContain("http");
    }
  });
});

function imapHarness(lifecycle: Record<string, unknown> | null) {
  const prisma = {
    emailAccount: { findUnique: vi.fn(async () => ({ id: "mailbox-1", email: "mailbox@example.test", provider: "fixture", secretRef: "mail-secret" })) },
    registrationMailReservationLifecycle: { findUnique: vi.fn(async () => lifecycle), findFirst: vi.fn(async () => lifecycle) },
  };
  return { backend: new ProductionImapActivationBackend(prisma as never), prisma };
}
// Adapted after the fix (a00757c): the poll now also checks the receipt's own hash and its link to the lifecycle, so the
// control receipt is a complete, correctly hashed one.
const RECEIPT_FIELDS = {
  schemaVersion: "registration-mail-reservation-v1", domain: "example.test", manifestHash: "m", authorityHash: "a", snapshotHash: "s", registrationPlanHash: "p",
  siteId: "site-1", mailboxBindingHash: "b", emailAccountId: "mailbox-1", recipientHash: activationRecipientHash("mailbox@example.test"), executionOperationHash: "e".repeat(64),
  purposeRevision: "vnext-registration:run", policyRevision: "registration-mail-reservation-v1", freshnessAfter: new Date("2026-09-29T23:00:00Z"),
  allowedHosts: ["example.test"], allowedHostsHash: "h", expiresAt: new Date("2026-09-30T01:00:00Z"),
};
const BOUND_RECEIPT = { id: "receipt-1", ...RECEIPT_FIELDS, reservationHash: createHash("sha256").update(stableSerialize(RECEIPT_FIELDS)).digest("hex") };
const BOUND = { id: "lifecycle-1", receiptId: "receipt-1", executionOperationHash: "e".repeat(64), status: "EXPIRED", expiresAt: new Date("2026-09-30T01:00:00Z"), expiredAt: new Date("2026-09-30T01:00:00Z"), consumedAt: null, cancelledAt: null, receipt: BOUND_RECEIPT };
const pollBound = (backend: ProductionImapActivationBackend) => backend.waitForVerification({
  mailbox: { id: "mailbox-1", recipient: "mailbox@example.test" }, since: new Date("2026-09-30T00:00:00Z"), timeoutMs: 10_000,
  binding: { lifecycleId: "lifecycle-1", domain: "example.test" },
});

describe("FALSIFIER: the IMAP backend's explicit binding (contract 3 'every boundary re-checks the same history'; 'allowedHosts exactly [domain]'; 'recipient')", () => {
  // readSecret is mocked to null: reaching it means the binding was accepted (production_imap_secret_unavailable).
  it("HOLDS: the bound lifecycle passes the binding (control for the probes below)", async () => {
    await expect(pollBound(imapHarness(BOUND).backend)).rejects.toThrow("production_imap_secret_unavailable");
  });

  it.each([
    ["a consumed lifecycle", { consumedAt: new Date() }],
    ["a cancelled lifecycle", { cancelledAt: new Date() }],
    ["a RESERVING lifecycle", { status: "RESERVING" }],
    ["another mailbox", { receipt: { ...BOUND_RECEIPT, emailAccountId: "mailbox-2" } }],
    ["another domain", { receipt: { ...BOUND_RECEIPT, domain: "other.example.test", allowedHosts: ["other.example.test"] } }],
  ])("HOLDS: the binding refuses %s", async (_label, change) => {
    await expect(pollBound(imapHarness({ ...BOUND, ...change }).backend)).rejects.toThrow("production_imap_activation_binding_invalid");
  });

  it.each([
    ["an EXPIRED lifecycle without expiredAt (contract 5.4)", { expiredAt: null }],
    ["an EXPIRED lifecycle swept before its expiry (contract 5.4)", { expiredAt: new Date("2026-09-30T00:10:00Z") }],
    ["a receipt whose allowedHosts is wider than [domain]", { receipt: { ...BOUND_RECEIPT, allowedHosts: ["example.test", "evil.example.net"] } }],
    ["a receipt whose recipient hash names another address (contract 5.3)", { receipt: { ...BOUND_RECEIPT, recipientHash: activationRecipientHash("someone-else@example.test") } }],
  ])("FIXED (was VIOLATION) (defence in depth at the poll boundary): the bound IMAP poll accepts %s", async (_label, change) => {
    await expect(pollBound(imapHarness({ ...BOUND, ...change }).backend)).rejects.toThrow("production_imap_activation_binding_invalid");
  });

  // RULINGS.md section 4 (Item 11, R2-CONFLICT-1): the served control "HOLDS: an ordinary (unbound) poll still reads the
  // mailbox's latest ACTIVE lifecycle, unchanged" becomes exactly these two tests. main's D2/SEC-R0-03 forbids an unbound
  // poll and any "newest lifecycle" lookup; an ordinary poll is bound to its own reservation.
  it("HOLDS: an ordinary (reservation-bound) poll never runs the activation check", async () => {
    // A lifecycle the activation check would refuse (its receipt names another recipient) that the ordinary D2 check accepts.
    const { backend, prisma } = imapHarness({ ...BOUND, status: "ACTIVE", receipt: { ...BOUND_RECEIPT, recipientHash: activationRecipientHash("someone-else@example.test") } });
    await expect(backend.waitForVerification({ mailbox: { id: "mailbox-1", recipient: "mailbox@example.test" }, since: new Date(), timeoutMs: 10_000, reservation: { lifecycleId: "lifecycle-1", domain: "example.test", allowedHosts: ["example.test"] } }))
      .rejects.toThrow("production_imap_secret_unavailable");
    expect(prisma.registrationMailReservationLifecycle.findUnique).toHaveBeenCalledTimes(1);
    expect(prisma.registrationMailReservationLifecycle.findUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { id: "lifecycle-1" } }));
    expect(prisma.registrationMailReservationLifecycle.findFirst).not.toHaveBeenCalled();
  });

  it("HOLDS: an unbound poll throws production_imap_domain_binding_invalid with no lookup", async () => {
    const { backend, prisma } = imapHarness({ ...BOUND, status: "ACTIVE" });
    await expect(backend.waitForVerification({ mailbox: { id: "mailbox-1", recipient: "mailbox@example.test" }, since: new Date(), timeoutMs: 10_000 }))
      .rejects.toThrow("production_imap_domain_binding_invalid");
    expect(prisma.registrationMailReservationLifecycle.findUnique).not.toHaveBeenCalled();
    expect(prisma.registrationMailReservationLifecycle.findFirst).not.toHaveBeenCalled();
    expect(prisma.emailAccount.findUnique).not.toHaveBeenCalled();
  });
});

describe("FALSIFIER: value-free stop labels (contract 2 'Stop labels ... are value-free')", () => {
  it.each([
    ["a letters-only token", "stop:QWERTYUIOPASDFGHJKLZXCVB"],
    ["a five-digit code", "otp:48213"],
  ])("FIXED (was VIOLATION): a stop label keeps %s from the worker's diagnostic", (_label, diagnosticRef) => {
    expect(activationStopLabel("stopped", diagnosticRef)).toBe("account-activation:stopped:unclassified");
  });
});

describe("FALSIFIER: the record binds the recipient hash (contract 1 'Binds: ... the mailbox (emailAccountId) and the recipient hash; authorizationHash over all of the above')", () => {
  it("FIXED (was VIOLATION): AccountActivationAuthorization has no recipient-hash binding", () => {
    const model = Prisma.dmmf.datamodel.models.find((item) => item.name === "AccountActivationAuthorization");
    expect(model).toBeDefined();
    expect(model!.fields.map((field) => field.name).filter((name) => /recipient/iu.test(name))).not.toEqual([]);
  });
});

describe("FALSIFIER: kind isolation and fences (HOLDS)", () => {
  it("HOLDS: an ACTIVATION_ONLY conveyor may admit only EMAIL_VERIFICATION_SUBMIT; ACCOUNT_ONLY never may", () => {
    for (const operation of ["LOGIN_SUBMIT", "REGISTRATION_SUBMIT", "PLACEMENT_WRITE"] as const) {
      expect(() => assertAccountRecoveryMutationScope(MARKER, operation)).toThrow("ACCOUNT_RECOVERY_MUTATION_FORBIDDEN");
    }
    expect(() => assertAccountRecoveryMutationScope(MARKER, "EMAIL_VERIFICATION_SUBMIT")).not.toThrow();
    expect(() => assertAccountRecoveryMutationScope({ credentialId: "c", mode: "ACCOUNT_ONLY" }, "EMAIL_VERIFICATION_SUBMIT")).toThrow("ACCOUNT_RECOVERY_MUTATION_FORBIDDEN");
  });

  it("HOLDS: the candidate-fence capability is declared only by an activation marker with its own fence and no RA fence", () => {
    expect(activationCapabilityDeclared(ACTIVATION_POLICY)).toBe(true);
    expect(activationCapabilityDeclared({})).toBe(false);
    expect(activationCapabilityDeclared({ accountRecovery: { credentialId: "c", mode: "ACCOUNT_ONLY" }, accountActivationAuthorization: { id: "r", releaseSha: RELEASE } })).toBe(false);
    expect(activationCapabilityDeclared({ ...ACTIVATION_POLICY, accountRecoveryReauthorization: { id: "ra", releaseSha: RELEASE } })).toBe(false);
    expect(activationCapabilityDeclared({ accountRecovery: MARKER })).toBe(false);
    expect(activationCapabilityDeclared({ accountRecovery: MARKER, accountActivationAuthorization: { id: "r", releaseSha: RELEASE, extra: 1 } })).toBe(false);
  });

  it("HOLDS: every claim needs the record's release on worker and API; a fence without the marker, or both fences, refuses", () => {
    expect(() => assertActivationReleaseFence(ACTIVATION_POLICY, RELEASE, RELEASE)).not.toThrow();
    expect(() => assertActivationReleaseFence(ACTIVATION_POLICY, "e".repeat(40), RELEASE)).toThrow("ACCOUNT_ACTIVATION_RELEASE_MISMATCH");
    expect(() => assertActivationReleaseFence(ACTIVATION_POLICY, RELEASE, undefined)).toThrow("ACCOUNT_ACTIVATION_RELEASE_MISMATCH");
    expect(() => assertActivationReleaseFence({ accountRecovery: MARKER }, RELEASE, RELEASE)).toThrow("ACCOUNT_ACTIVATION_FENCE_INVALID");
    expect(() => assertActivationReleaseFence({ accountActivationAuthorization: { id: "r", releaseSha: RELEASE } }, RELEASE, RELEASE)).toThrow("ACCOUNT_ACTIVATION_FENCE_INVALID");
    expect(() => assertActivationReleaseFence({ ...ACTIVATION_POLICY, accountRecoveryReauthorization: { id: "ra", releaseSha: RELEASE } }, RELEASE, RELEASE)).toThrow("ACCOUNT_ACTIVATION_FENCE_INVALID");
    expect(() => assertActivationReleaseFence({}, undefined, undefined)).not.toThrow();
  });
});
