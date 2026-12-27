import { describe, expect, it, vi } from "vitest";
import { PlatformRegistrationMailReservationService, REGISTRATION_MAIL_RESERVATION_POLICY_REVISION, REGISTRATION_MAIL_RESERVATION_TTL_MS } from "./platform-registration-mail-reservation.service";

const domain = "directory-fixture-a.example";
const hash = (value: string) => value.repeat(64).slice(0, 64);
const input: any = {
  domain,
  manifestHash: hash("a"),
  authorityHash: hash("b"),
  snapshotHash: hash("c"),
  registrationPlan: { status: "DECLARATIVE_ONLY", domain, planHash: hash("d"), snapshotHash: hash("c"), registrationSurface: { action: "https://directory-fixture-a.example/user/register" } },
  expectedRegistrationPlanHash: hash("d"),
  expectedReservationPolicyRevision: REGISTRATION_MAIL_RESERVATION_POLICY_REVISION,
  executionOperationId: hash("e"),
  purposeRevision: "registration-execution-v1",
  asOf: "2026-08-09T16:00:00.000Z"
};

function harness(enabled = true) {
  const receipts: any[] = [], lifecycles: any[] = [];
  const receiptFor = (row: any) => receipts.find((receipt) => receipt.id === row.receiptId);
  const lifecycleStore: any = {
    findFirst: vi.fn(async ({ where }: any) => lifecycles.filter((row) => row.executionOperationHash === where.executionOperationHash && where.status.in.includes(row.status)).sort((left, right) => right.createdAt.getTime() - left.createdAt.getTime())[0] ? withReceipt(lifecycles.filter((row) => row.executionOperationHash === where.executionOperationHash && where.status.in.includes(row.status)).sort((left, right) => right.createdAt.getTime() - left.createdAt.getTime())[0]) : null),
    create: vi.fn(async ({ data }: any) => { const row = { id: `lifecycle-${lifecycles.length + 1}`, createdAt: new Date(input.asOf), brokerReservationId: null, consumedAt: null, cancelledAt: null, expiredAt: null, ...data }; lifecycles.push(row); return row; }),
    update: vi.fn(async ({ where, data }: any) => { const row = lifecycles.find((item) => item.id === where.id)!; Object.assign(row, data); return { ...row }; }),
    updateMany: vi.fn(async ({ where, data }: any) => { const rows = lifecycles.filter((row) => (!where.id || row.id === where.id) && (!where.executionOperationHash || row.executionOperationHash === where.executionOperationHash) && (!where.status || (typeof where.status === "string" ? row.status === where.status : where.status.in.includes(row.status))) && (!where.expiresAt || row.expiresAt <= where.expiresAt.lte)); rows.forEach((row) => Object.assign(row, data)); return { count: rows.length }; })
  };
  function withReceipt(row: any) { return { ...row, receipt: receiptFor(row) }; }
  const receiptStore: any = { create: vi.fn(async ({ data }: any) => { const row = { id: `receipt-${receipts.length + 1}`, createdAt: new Date(input.asOf), ...data }; receipts.push(row); return row; }) };
  const tx: any = { $executeRaw: vi.fn(), registrationMailReservationLifecycle: lifecycleStore, registrationMailReservationReceipt: receiptStore };
  const prisma: any = {
    site: { findUnique: vi.fn(async () => ({ id: "site-1", domain })) },
    emailAccount: { findUnique: vi.fn(async () => ({ id: "mailbox-1", email: "registered@example.test", status: "available", secretRef: "opaque-ref" })) },
    registrationMailReservationLifecycle: lifecycleStore,
    registrationMailReservationReceipt: receiptStore,
    $transaction: vi.fn(async (work: any) => work(tx))
  };
  const preparation = { inspect: vi.fn(async () => ({ allocation: { mailboxId: "mailbox-1" }, binding: { bindingHash: hash("f") } })) };
  const broker = { reserveMailbox: vi.fn(async ({ runId, siteId }: any) => ({ id: `broker-${runId.slice(0, 8)}`, runId, siteId, recipient: "registered@example.test" })) };
  const service = new PlatformRegistrationMailReservationService({ enabled: vi.fn(() => enabled) } as never, prisma, preparation as never, broker as never);
  return { service, prisma, preparation, broker, receipts, lifecycles };
}

describe("registration mail reservation", () => {
  it("fails closed at the feature gate before preparation, persistence, or broker activity", async () => {
    const preparation = { inspect: vi.fn() };
    const prisma = { registrationMailReservationLifecycle: { findFirst: vi.fn() } };
    const broker = { reserveMailbox: vi.fn() };
    const service = new PlatformRegistrationMailReservationService(
      { enabled: vi.fn(() => false) } as never,
      prisma as never,
      preparation as never,
      broker as never
    );

    await expect(service.reserve(input)).rejects.toThrow("registration_mail_reservation_disabled");
    expect(preparation.inspect).not.toHaveBeenCalled();
    expect(prisma.registrationMailReservationLifecycle.findFirst).not.toHaveBeenCalled();
    expect(broker.reserveMailbox).not.toHaveBeenCalled();
  });

  it("reserves only through the bounded broker flow for a separately validated current claim", async () => {
    const { service, broker } = harness(false);
    await expect(service.reserveForCurrentClaim(input)).resolves.toMatchObject({ reservationReady: true });
    expect(broker.reserveMailbox).toHaveBeenCalledOnce();
  });

  it("creates one exact reservation, replays it idempotently, and replaces only after expiry", async () => {
    const { service, broker, receipts, lifecycles } = harness();
    const first = await service.reserve(input);
    const replay = await service.reserve(input);
    expect(first).toMatchObject({ mailboxResolved: true, recipientResolved: true, reservationReady: true, futureVerificationPollingReady: true });
    expect(replay.reservation).toEqual(first.reservation);
    expect(Object.isFrozen(first)).toBe(true);
    expect(JSON.stringify(first)).not.toContain("registered@example.test");
    expect(broker.reserveMailbox).toHaveBeenCalledOnce();
    expect(receipts).toHaveLength(1);
    expect(lifecycles).toHaveLength(1);

    expect(first.reservation.expiresAt).toBe(new Date(Date.parse(input.asOf) + REGISTRATION_MAIL_RESERVATION_TTL_MS).toISOString());

    const stillActive = await service.reserve({ ...input, asOf: "2026-08-09T16:30:00.000Z" });
    expect(stillActive.reservation).toEqual(first.reservation);

    const later = await service.reserve({ ...input, asOf: "2026-08-09T16:36:00.000Z" });
    expect(later.reservation.reservationId).not.toBe(first.reservation.reservationId);
    expect(receipts).toHaveLength(2);
    expect(broker.reserveMailbox).toHaveBeenCalledTimes(2);
  });

  it("consumes a fresh parent preparation immediately without a second inspection", async () => {
    const { service, preparation, broker } = harness();
    const supplied: any = { schemaVersion: "registration-pre-submit-preparation-v1", domain, registrationPlanHash: input.expectedRegistrationPlanHash, preparationHash: hash("7"), allocation: { mailboxId: "mailbox-1", recoveredDuringRun: true }, binding: { status: "BINDING_READY", bindingHash: hash("f") }, values: { emailReady: true, loginIdentifierReady: true, passwordSecretReady: true, passwordConfirmationReady: true }, executionEligible: false };
    await expect(service.reserve({ ...input, preparation: supplied })).resolves.toMatchObject({ reservationReady: true });
    expect(preparation.inspect).not.toHaveBeenCalled(); expect(broker.reserveMailbox).toHaveBeenCalledOnce();
  });

  it("rejects a malformed supplied preparation before persistence or broker activity", async () => {
    const { service, prisma, broker } = harness();
    await expect(service.reserve({ ...input, preparation: { domain, registrationPlanHash: input.expectedRegistrationPlanHash } } as any)).rejects.toThrow("MAILBROKER_REGISTRATION_PREPARATION_LINEAGE_INVALID");
    expect(prisma.registrationMailReservationLifecycle.findFirst).not.toHaveBeenCalled(); expect(broker.reserveMailbox).not.toHaveBeenCalled();
  });

  it("fails closed on a recipient mismatch and records a terminal cancellation", async () => {
    const { service, broker, lifecycles } = harness();
    broker.reserveMailbox.mockResolvedValueOnce({ id: "broker-1", runId: "run", siteId: "site-1", recipient: "other@example.test" });

    await expect(service.reserve(input)).rejects.toThrow("MAILBROKER_REGISTRATION_RECIPIENT_MISMATCH");
    expect(lifecycles).toHaveLength(1);
    expect(lifecycles[0]).toMatchObject({ status: "CANCELLED" });
  });

  it("allows only one concurrent reservation operation for an exact execution identity", async () => {
    const { service, broker } = harness();
    const gate = deferred<void>();
    broker.reserveMailbox.mockImplementationOnce(async ({ runId, siteId }: any) => { await gate.promise; return { id: "broker-1", runId, siteId, recipient: "registered@example.test" }; });
    const first = service.reserve(input);
    await vi.waitFor(() => expect(broker.reserveMailbox).toHaveBeenCalledOnce());
    await expect(service.reserve(input)).rejects.toThrow("MAILBROKER_REGISTRATION_RESERVATION_IN_PROGRESS");
    gate.resolve();
    await expect(first).resolves.toMatchObject({ reservationReady: true });
    expect(broker.reserveMailbox).toHaveBeenCalledOnce();
  });

  it("fails closed instead of broadening an absent or cross-domain verification-host policy", async () => {
    const { service, broker } = harness();
    await expect(service.reserve({ ...input, registrationPlan: { ...input.registrationPlan, registrationSurface: { action: "https://evil.test/verify" } } })).rejects.toThrow("MAILBROKER_ALLOWED_HOST_POLICY_NOT_READY");
    expect(broker.reserveMailbox).not.toHaveBeenCalled();
  });

  it("rejects a plan mismatch and a corrupted persisted mailbox-binding lineage", async () => {
    const invalid = harness();
    await expect(invalid.service.reserve({ ...input, expectedRegistrationPlanHash: hash("9") })).rejects.toThrow("registration_mail_reservation_input_invalid");
    expect(invalid.preparation.inspect).not.toHaveBeenCalled();

    const persisted = harness();
    await persisted.service.reserve(input);
    persisted.receipts[0].mailboxBindingHash = hash("9");
    await expect(persisted.service.reserve(input)).rejects.toThrow("MAILBROKER_REGISTRATION_RESERVATION_LINEAGE_INVALID");
  });
});

function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>((done) => { resolve = done; }); return { promise, resolve }; }
