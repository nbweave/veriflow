import { createHash } from "node:crypto";
import { ConflictException } from "@nestjs/common";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { classifySprint500VerificationMessages, pollImapForSprint500Verification, type Sprint500VerificationMessage } from "../worker/sprint500-email-activation.service";
import { readSecret } from "../common/secret-store";
import { activationRecipientHash } from "./account-activation-authorization";
import { stableSerialize } from "./platform-domain";
import { activationMailFailureCode, PlatformFulfillmentEmailVerificationService } from "./platform-fulfillment-email-verification.service";
import { ProductionImapActivationBackend } from "./production-imap-activation-backend";
import { ProductionMailBroker, type ImapActivationBackend } from "./production-mail-broker";

/**
 * Item 11 (ACTIVATION_ONLY), the API mail path (RULINGS.md section 4; port-map-11 ESG-07, ESG-08): the activation's own
 * mail wait and the strict XOR of the activation binding and the ordinary reservation binding (D2). No secret store, IMAP
 * server, database or network: the secret read, the IMAP pass and Prisma are replaced, and the pass runs the real
 * classifier over a synthetic mailbox. Synthetic fixture values only.
 */
vi.mock("../common/secret-store", () => ({ readSecret: vi.fn() }));
vi.mock("imapflow", () => ({ ImapFlow: vi.fn(() => { throw new Error("IMAP network access is not allowed in this test"); }) }));
vi.mock("../worker/sprint500-email-activation.service", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../worker/sprint500-email-activation.service")>();
  return { ...actual, pollImapForSprint500Verification: vi.fn() };
});

const pollMock = vi.mocked(pollImapForSprint500Verification);
const readSecretMock = vi.mocked(readSecret);

const OPERATION = "e".repeat(64);
const MAILBOX_ID = "mailbox-1";
const RECIPIENT = "mailbox@site.test";
const SINCE = new Date("2026-09-30T00:00:00Z");
const LINK = "https://site.test/verify?token=vrf_Q7xK2m9VbT4pLz8RwN3c_site";
const siteMail: Sprint500VerificationMessage = {
  from: "Site <noreply@site.test>", to: RECIPIENT, subject: "Confirm your e-mail address", date: new Date(SINCE.getTime() + 5_000), messageId: "<site@site.test>",
  body: `Please confirm your e-mail: ${LINK}`,
};

// A complete, correctly hashed receipt, as the activation check requires.
const RECEIPT_FIELDS = {
  schemaVersion: "registration-mail-reservation-v1", domain: "site.test", manifestHash: "m", authorityHash: "a", snapshotHash: "s", registrationPlanHash: "p",
  siteId: "site-1", mailboxBindingHash: "b", emailAccountId: MAILBOX_ID, recipientHash: activationRecipientHash(RECIPIENT), executionOperationHash: OPERATION,
  purposeRevision: "vnext-registration:run", policyRevision: "registration-mail-reservation-v1", freshnessAfter: SINCE,
  allowedHosts: ["site.test"], allowedHostsHash: "h", expiresAt: new Date("2026-09-30T01:00:00Z"),
};
const RECEIPT = { id: "receipt-1", ...RECEIPT_FIELDS, reservationHash: createHash("sha256").update(stableSerialize(RECEIPT_FIELDS)).digest("hex") };
/** The activation's bound lifecycle, EXPIRED by the sweep after its expiry (the served ACTIVATION_ONLY case). */
const SWEPT = {
  id: "lifecycle-1", receiptId: "receipt-1", executionOperationHash: OPERATION, status: "EXPIRED", expiresAt: new Date("2026-09-30T01:00:00Z"),
  expiredAt: new Date("2026-09-30T01:00:00Z"), consumedAt: null, cancelledAt: null, createdAt: new Date("2026-09-29T23:00:00Z"), receipt: RECEIPT,
};

function mockPrisma(lifecycle: Record<string, unknown> | null = SWEPT) {
  return {
    emailAccount: { findUnique: vi.fn(async () => ({ id: MAILBOX_ID, email: RECIPIENT, provider: null, secretRef: "opaque-secret-ref" })) },
    registrationMailReservationLifecycle: { findUnique: vi.fn(async () => lifecycle), findFirst: vi.fn(async () => lifecycle) },
  };
}

const mailbox = { id: MAILBOX_ID, recipient: RECIPIENT };
const ACTIVATION_BINDING = { lifecycleId: "lifecycle-1", domain: "site.test" } as const;
const ORDINARY_RESERVATION = { lifecycleId: "lifecycle-1", domain: "site.test", allowedHosts: ["site.test"] } as const;

beforeEach(() => {
  pollMock.mockReset();
  pollMock.mockImplementation(async (input) => classifySprint500VerificationMessages([siteMail], {
    expectedRecipient: input.account.email, domain: input.domain, since: input.since,
    ...(input.allowedHosts ? { allowedHosts: input.allowedHosts } : {}), ...(input.strictCandidateRules ? { strictCandidateRules: true } : {}),
  }));
  readSecretMock.mockReset();
  readSecretMock.mockResolvedValue({ password: "fixture-placeholder", imapHost: "imap.mail.test", imapPort: 993 } as never);
});

describe("ProductionImapActivationBackend: exactly one of the activation binding and the ordinary reservation (RULINGS.md section 4)", () => {
  it("refuses a poll carrying both, before any database lookup, secret read or mailbox read, on every wait method", async () => {
    const prisma = mockPrisma();
    const backend = new ProductionImapActivationBackend(prisma as never);
    const both = { mailbox, since: SINCE, timeoutMs: 10_000, binding: ACTIVATION_BINDING, reservation: ORDINARY_RESERVATION };
    await expect(backend.waitForVerification(both)).rejects.toThrow("production_imap_domain_binding_invalid");
    await expect(backend.waitForMagicLink(both)).rejects.toThrow("production_imap_domain_binding_invalid");
    await expect(backend.waitForOtp(both)).rejects.toThrow("production_imap_domain_binding_invalid");
    expect(prisma.emailAccount.findUnique).not.toHaveBeenCalled();
    expect(prisma.registrationMailReservationLifecycle.findUnique).not.toHaveBeenCalled();
    expect(prisma.registrationMailReservationLifecycle.findFirst).not.toHaveBeenCalled();
    expect(readSecretMock).not.toHaveBeenCalled();
    expect(pollMock).not.toHaveBeenCalled();
  });

  it("refuses a poll carrying neither on every wait method, with no lookup", async () => {
    const prisma = mockPrisma();
    const backend = new ProductionImapActivationBackend(prisma as never);
    const neither = { mailbox, since: SINCE, timeoutMs: 10_000 };
    await expect(backend.waitForVerification(neither)).rejects.toThrow("production_imap_domain_binding_invalid");
    await expect(backend.waitForMagicLink(neither)).rejects.toThrow("production_imap_domain_binding_invalid");
    await expect(backend.waitForOtp(neither)).rejects.toThrow("production_imap_domain_binding_invalid");
    expect(prisma.emailAccount.findUnique).not.toHaveBeenCalled();
    expect(prisma.registrationMailReservationLifecycle.findUnique).not.toHaveBeenCalled();
    expect(prisma.registrationMailReservationLifecycle.findFirst).not.toHaveBeenCalled();
    expect(pollMock).not.toHaveBeenCalled();
  });

  it("an activation binding reads exactly its swept lifecycle by id and polls with its domain as the only host and the candidate rules", async () => {
    const prisma = mockPrisma();
    const backend = new ProductionImapActivationBackend(prisma as never);
    await expect(backend.waitForVerification({ mailbox, since: SINCE, timeoutMs: 10_000, binding: ACTIVATION_BINDING, strictCandidateRules: true }))
      .resolves.toMatchObject({ kind: "link", url: LINK, recipient: RECIPIENT });
    expect(prisma.registrationMailReservationLifecycle.findUnique).toHaveBeenCalledExactlyOnceWith({ where: { id: "lifecycle-1" }, include: { receipt: true } });
    expect(prisma.registrationMailReservationLifecycle.findFirst).not.toHaveBeenCalled();
    expect(pollMock).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ domain: "site.test", allowedHosts: ["site.test"], since: SINCE, strictCandidateRules: true }), expect.anything());
  });

  it("an activation binding the served check refuses is production_imap_activation_binding_invalid before any secret read or poll", async () => {
    const prisma = mockPrisma({ ...SWEPT, receipt: { ...RECEIPT, recipientHash: activationRecipientHash("someone-else@site.test") } });
    const backend = new ProductionImapActivationBackend(prisma as never);
    await expect(backend.waitForVerification({ mailbox, since: SINCE, timeoutMs: 10_000, binding: ACTIVATION_BINDING })).rejects.toThrow("production_imap_activation_binding_invalid");
    expect(readSecretMock).not.toHaveBeenCalled();
    expect(pollMock).not.toHaveBeenCalled();
  });

  it("the activation's EXPIRED allowance never reaches an ordinary poll: main's D2 check still refuses that lifecycle", async () => {
    const prisma = mockPrisma();
    const backend = new ProductionImapActivationBackend(prisma as never);
    await expect(backend.waitForVerification({ mailbox, since: SINCE, timeoutMs: 10_000, reservation: ORDINARY_RESERVATION }))
      .rejects.toMatchObject({ status: 409, message: "EMAIL_VERIFICATION_RESERVATION_INVALID" });
    expect(readSecretMock).not.toHaveBeenCalled();
    expect(pollMock).not.toHaveBeenCalled();
  });
});

const fakeBackend = (answer: Awaited<ReturnType<NonNullable<ImapActivationBackend["waitForVerification"]>>>): ImapActivationBackend & { waitForVerification: ReturnType<typeof vi.fn> } => ({
  reserve: vi.fn(async () => ({ id: MAILBOX_ID, recipient: RECIPIENT })),
  waitForVerification: vi.fn(async () => answer),
  waitForMagicLink: vi.fn(async () => null),
  release: vi.fn(async () => undefined), recordHealth: vi.fn(async () => undefined), validateRedirect: vi.fn(async () => true),
});
const restoreInput = { reservationId: "broker-1", runId: OPERATION, siteId: "site-1", recipient: RECIPIENT, mailboxId: MAILBOX_ID, since: SINCE, allowedHosts: ["site.test"] };

describe("ProductionMailBroker: the activation binding is stored on restore and forwarded as stored (ESG-07)", () => {
  it("forwards the stored binding, and no reservation binding of its own, when the wait adds none", async () => {
    const backend = fakeBackend({ kind: "timeout" });
    const broker = new ProductionMailBroker(backend, async () => ["site.test"]);
    await broker.restoreMailboxReservation({ ...restoreInput, binding: ACTIVATION_BINDING });
    await broker.waitForVerification({ runId: OPERATION, reservationId: "broker-1", timeoutMs: 10_000, allowedHosts: ["site.test"], since: SINCE, recipient: RECIPIENT, strictCandidateRules: true });
    const poll = backend.waitForVerification.mock.calls[0]![0];
    expect(poll).toMatchObject({ binding: ACTIVATION_BINDING, strictCandidateRules: true, timeoutMs: 10_000 });
    expect(poll).not.toHaveProperty("reservation");
  });

  it("a binding replaces a cached unbound entry; an unbound restore never adds one, and an ordinary wait never forwards one", async () => {
    const backend = fakeBackend({ kind: "timeout" });
    const broker = new ProductionMailBroker(backend, async () => ["site.test"]);
    await broker.restoreMailboxReservation(restoreInput);
    await broker.waitForVerification({ runId: OPERATION, reservationId: "broker-1", timeoutMs: 10_000, reservationLifecycleId: "lifecycle-1", domain: "site.test" });
    expect(backend.waitForVerification.mock.calls[0]![0]).not.toHaveProperty("binding");
    expect(backend.waitForVerification.mock.calls[0]![0]).toMatchObject({ reservation: { lifecycleId: "lifecycle-1", domain: "site.test", allowedHosts: ["site.test"] } });
    await broker.restoreMailboxReservation({ ...restoreInput, binding: ACTIVATION_BINDING });
    await broker.waitForVerification({ runId: OPERATION, reservationId: "broker-1", timeoutMs: 10_000 });
    expect(backend.waitForVerification.mock.calls[1]![0]).toMatchObject({ binding: ACTIVATION_BINDING });
  });

  it("refuses a binding without a lifecycle or domain, or whose domain is not one of the reservation's hosts", async () => {
    const broker = new ProductionMailBroker(fakeBackend({ kind: "timeout" }), async () => ["site.test"]);
    for (const binding of [{ lifecycleId: "", domain: "site.test" }, { lifecycleId: "lifecycle-1", domain: "" }, { lifecycleId: "lifecycle-1", domain: "other.test" }]) {
      await expect(broker.restoreMailboxReservation({ ...restoreInput, binding })).rejects.toThrow("mailbox_restore_invalid");
    }
  });

  it("keeps main's wait narrowing and W3 diagnostic on an activation-restored reservation", async () => {
    const diagnostic = { resultKind: "NONE", stage: "CLASSIFY", reason: "NO_RELATED_MESSAGE", evidence: { attempted: true, authenticated: true, mailboxRead: true } } as const;
    const backend = fakeBackend({ kind: "timeout", reason: "verification mailbox timeout:no related verification message", diagnostic });
    const broker = new ProductionMailBroker(backend, async () => ["site.test"]);
    await broker.restoreMailboxReservation({ ...restoreInput, binding: ACTIVATION_BINDING });
    await expect(broker.waitForVerification({ runId: OPERATION, reservationId: "broker-1", timeoutMs: 10_000 }))
      .resolves.toEqual({ kind: "timeout", reason: "verification_mailbox_timeout:no_related_verification_message", diagnostic });
    await expect(broker.waitForVerification({ runId: OPERATION, reservationId: "broker-1", timeoutMs: 10_000, recipient: "other@site.test" }))
      .rejects.toMatchObject({ status: 409, message: "EMAIL_VERIFICATION_RESERVATION_INVALID" });
  });

  it("with the production backend: a wait that adds its own reservation binding to an activation reservation carries both and is refused before any lookup", async () => {
    const prisma = mockPrisma();
    const broker = new ProductionMailBroker(new ProductionImapActivationBackend(prisma as never), async () => ["site.test"]);
    await broker.restoreMailboxReservation({ ...restoreInput, binding: ACTIVATION_BINDING });
    await expect(broker.waitForVerification({ runId: OPERATION, reservationId: "broker-1", timeoutMs: 10_000, reservationLifecycleId: "lifecycle-1", domain: "site.test" }))
      .rejects.toThrow("production_imap_domain_binding_invalid");
    expect(prisma.emailAccount.findUnique).not.toHaveBeenCalled();
    expect(prisma.registrationMailReservationLifecycle.findUnique).not.toHaveBeenCalled();
    expect(pollMock).not.toHaveBeenCalled();
  });
});

const ACTIVATION = Object.freeze({ authorizationId: "record-1", domain: "site.test", mailWaitWorkRef: null });
function activationContext(overrides: Record<string, unknown> = {}) {
  return {
    runId: "run-1", fulfillmentRef: "fulfillment-1", executionOperationHash: OPERATION, brokerReservationId: "broker-1", reservationLifecycleId: "lifecycle-1",
    siteId: "site-1", mailboxId: MAILBOX_ID, recipient: RECIPIENT, since: SINCE, allowedHosts: ["site.test"], pageState: {}, domain: "site.test",
    reservationUsableUntil: new Date(Date.now() + 3_600_000), route: "CANDIDATE", admittedShapes: ["MAGIC_LINK"], activation: ACTIVATION, ...overrides,
  };
}
function serviceHarness(options: { context?: Record<string, unknown>; claimed?: Record<string, unknown>; artifact?: unknown; broker?: Record<string, unknown> } = {}) {
  const context = options.context ?? activationContext();
  const fulfillments = {
    verificationResourceContext: vi.fn(async () => context),
    claimActivationMailWait: vi.fn(async () => options.claimed ?? context),
    recordVerificationArtifactIssued: vi.fn(async () => ({ recorded: true })),
  };
  const broker = options.broker ?? {
    restoreMailboxReservation: vi.fn(async () => undefined),
    waitForVerification: vi.fn(async () => options.artifact ?? { kind: "timeout" }),
  };
  return { service: new PlatformFulfillmentEmailVerificationService(fulfillments as never, broker as never), fulfillments, broker: broker as { restoreMailboxReservation: ReturnType<typeof vi.fn>; waitForVerification: ReturnType<typeof vi.fn> } };
}
const wait = (service: PlatformFulfillmentEmailVerificationService, timeoutMs?: number) => service.wait({ workRef: "work-1", workerId: "worker-1", ...(timeoutMs !== undefined ? { timeoutMs } : {}) });

describe("PlatformFulfillmentEmailVerificationService: the activation mail wait (ESG-08)", () => {
  it("through the real broker and backend: one claimed wait on the swept lifecycle issues the link with the activation's route and shape", async () => {
    const prisma = mockPrisma();
    const broker = new ProductionMailBroker(new ProductionImapActivationBackend(prisma as never), async () => ["site.test"]);
    const { service, fulfillments } = serviceHarness({ broker: broker as never });
    const answer = await wait(service);
    expect(answer).toEqual({ kind: "URL", artifactId: expect.stringMatching(/^[a-f0-9]{24}$/u), url: LINK, admittedShapes: ["MAGIC_LINK"], route: "CANDIDATE" });
    expect(Object.isFrozen(answer)).toBe(true);
    expect(fulfillments.claimActivationMailWait).toHaveBeenCalledExactlyOnceWith("work-1", "worker-1");
    expect(fulfillments.recordVerificationArtifactIssued).toHaveBeenCalledExactlyOnceWith("work-1", "worker-1", (answer as { artifactId: string }).artifactId, "URL");
    expect(prisma.registrationMailReservationLifecycle.findFirst).not.toHaveBeenCalled();
    expect(prisma.registrationMailReservationLifecycle.findUnique).toHaveBeenCalledExactlyOnceWith({ where: { id: "lifecycle-1" }, include: { receipt: true } });
    expect(pollMock).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ domain: "site.test", allowedHosts: ["site.test"], strictCandidateRules: true }), expect.anything());
  });

  it("restores with the binding and waits once, bounded, with the candidate rules and without the ordinary reservation binding", async () => {
    const { service, fulfillments, broker } = serviceHarness();
    await expect(wait(service, 600_000)).resolves.toEqual({ kind: "TIMEOUT" });
    expect(fulfillments.claimActivationMailWait).toHaveBeenCalledTimes(1);
    expect(broker.restoreMailboxReservation).toHaveBeenCalledExactlyOnceWith({ ...restoreInput, binding: ACTIVATION_BINDING });
    expect(broker.waitForVerification).toHaveBeenCalledExactlyOnceWith({ runId: OPERATION, reservationId: "broker-1", timeoutMs: 90_000, allowedHosts: ["site.test"], since: SINCE, recipient: RECIPIENT, strictCandidateRules: true });
  });

  it.each([
    ["a Date (main's repository)", (ms: number) => new Date(Date.now() + ms)],
    ["an ISO string (the served build)", (ms: number) => new Date(Date.now() + ms).toISOString()],
  ])("reads the record's expiry as %s: the wait never extends past it, and inside the last 5 s the window has ended", async (_label, until) => {
    const capped = serviceHarness({ context: activationContext({ reservationUsableUntil: until(20_000) }) });
    await wait(capped.service, 90_000);
    expect(capped.broker.waitForVerification.mock.calls[0]![0].timeoutMs).toBeLessThanOrEqual(20_000);
    expect(capped.broker.waitForVerification.mock.calls[0]![0].timeoutMs).toBeGreaterThanOrEqual(5_000);

    const ended = serviceHarness({ context: activationContext({ reservationUsableUntil: until(4_000) }) });
    await expect(wait(ended.service)).rejects.toMatchObject({ status: 409, message: "EMAIL_VERIFICATION_ACTIVATION_WINDOW_ENDED" });
    expect(ended.fulfillments.claimActivationMailWait).toHaveBeenCalledTimes(1);
    expect(ended.broker.restoreMailboxReservation).not.toHaveBeenCalled();
    expect(ended.broker.waitForVerification).not.toHaveBeenCalled();
  });

  it("refuses a code before anything is recorded, and the refusal carries no value", async () => {
    const { service, fulfillments } = serviceHarness({ artifact: { kind: "otp", otp: "493817", artifactId: "b".repeat(24) } });
    const refusal = await wait(service).then(() => null, (error: unknown) => error);
    expect(refusal).toBeInstanceOf(ConflictException);
    expect((refusal as ConflictException).message).toBe("EMAIL_VERIFICATION_ACTIVATION_OTP_UNSUPPORTED");
    expect(JSON.stringify(refusal)).not.toContain("493817");
    expect(fulfillments.recordVerificationArtifactIssued).not.toHaveBeenCalled();
  });

  it("keeps main's W3 timeout diagnostic, validated again at the boundary", async () => {
    const diagnostic = { resultKind: "NONE", stage: "CLASSIFY", reason: "NO_RELATED_MESSAGE", evidence: { attempted: true, authenticated: true, mailboxRead: true } };
    const { service } = serviceHarness({ artifact: { kind: "timeout", reason: "verification_mailbox_timeout:no_related_verification_message", diagnostic } });
    await expect(wait(service)).resolves.toEqual({ kind: "TIMEOUT", reason: "verification_mailbox_timeout:no_related_verification_message", diagnostic });
  });

  it.each([
    ["production_imap_ambiguous https://site.test/activate?t=secret", "EMAIL_VERIFICATION_ACTIVATION_MAIL_AMBIGUOUS"],
    ["production_imap_domain_binding_invalid", "EMAIL_VERIFICATION_ACTIVATION_RESERVATION_INVALID"],
    ["boom https://site.test/a?token=s3cr3t", "EMAIL_VERIFICATION_ACTIVATION_MAIL_UNAVAILABLE"],
  ])("maps a mail failure (%s) to the fixed code %s, with nothing recorded", async (message, code) => {
    const broker = { restoreMailboxReservation: vi.fn(async () => undefined), waitForVerification: vi.fn(async () => { throw new Error(message); }) };
    const { service, fulfillments } = serviceHarness({ broker });
    const refusal = await wait(service).then(() => null, (error: unknown) => error);
    expect(refusal).toMatchObject({ status: 409, message: code });
    expect(JSON.stringify(refusal)).not.toContain("http");
    expect(fulfillments.recordVerificationArtifactIssued).not.toHaveBeenCalled();
  });

  it("maps a restore refusal and main's broker reservation refusal to the activation's reservation code", async () => {
    const restoreRefused = serviceHarness({ broker: { restoreMailboxReservation: vi.fn(async () => { throw new Error("mailbox_restore_invalid"); }), waitForVerification: vi.fn() } });
    await expect(wait(restoreRefused.service)).rejects.toMatchObject({ status: 409, message: "EMAIL_VERIFICATION_ACTIVATION_RESERVATION_INVALID" });
    expect(restoreRefused.broker.waitForVerification).not.toHaveBeenCalled();
    expect(activationMailFailureCode(new ConflictException("EMAIL_VERIFICATION_RESERVATION_INVALID"))).toBe("EMAIL_VERIFICATION_ACTIVATION_RESERVATION_INVALID");
  });

  it.each([
    ["a claim without the activation", { activation: null }],
    ["a claim naming another authorization", { activation: { ...ACTIVATION, authorizationId: "record-2" } }],
    ["a claim whose domain is not one of its hosts", { activation: { ...ACTIVATION, domain: "other.test" } }],
    ["a claim stating the KNOWN route", { route: "KNOWN" }],
    ["a claim admitting a code", { admittedShapes: ["MAGIC_LINK", "OTP"] }],
    ["a claim without its lifecycle", { reservationLifecycleId: "" }],
    ["a claim without a valid expiry", { reservationUsableUntil: "not-a-date" }],
  ])("refuses %s as EMAIL_VERIFICATION_ACTIVATION_RESERVATION_INVALID before any restore or poll", async (_label, change) => {
    const { service, broker, fulfillments } = serviceHarness({ claimed: activationContext(change) });
    await expect(wait(service)).rejects.toMatchObject({ status: 409, message: "EMAIL_VERIFICATION_ACTIVATION_RESERVATION_INVALID" });
    expect(broker.restoreMailboxReservation).not.toHaveBeenCalled();
    expect(broker.waitForVerification).not.toHaveBeenCalled();
    expect(fulfillments.recordVerificationArtifactIssued).not.toHaveBeenCalled();
  });

  it("a refused claim (a second wait on the record) is passed on, and no mailbox is touched", async () => {
    const { service, fulfillments, broker } = serviceHarness();
    fulfillments.claimActivationMailWait.mockRejectedValueOnce(new ConflictException("EMAIL_VERIFICATION_ACTIVATION_WAIT_ALREADY_USED"));
    await expect(wait(service)).rejects.toMatchObject({ status: 409, message: "EMAIL_VERIFICATION_ACTIVATION_WAIT_ALREADY_USED" });
    expect(broker.restoreMailboxReservation).not.toHaveBeenCalled();
    expect(broker.waitForVerification).not.toHaveBeenCalled();
  });

  it("a KNOWN-route activation (the run's own route) issues the link with route KNOWN and MAGIC_LINK, under main's KNOWN classification (decision Q10)", async () => {
    const context = activationContext({ route: "KNOWN" });
    const { service, fulfillments, broker } = serviceHarness({ context, artifact: { kind: "magic_link", url: LINK, artifactId: "c".repeat(24) } });
    await expect(wait(service)).resolves.toEqual({ kind: "URL", artifactId: "c".repeat(24), url: LINK, admittedShapes: ["MAGIC_LINK"], route: "KNOWN" });
    expect(fulfillments.claimActivationMailWait).toHaveBeenCalledExactlyOnceWith("work-1", "worker-1");
    expect(fulfillments.recordVerificationArtifactIssued).toHaveBeenCalledExactlyOnceWith("work-1", "worker-1", "c".repeat(24), "URL");
    expect(broker.waitForVerification).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ strictCandidateRules: false, allowedHosts: ["site.test"] }));
    expect(broker.waitForVerification.mock.calls[0]![0]).not.toHaveProperty("reservationLifecycleId");
  });

  it("through the real broker and backend, a KNOWN-route activation answers route KNOWN", async () => {
    const prisma = mockPrisma();
    const broker = new ProductionMailBroker(new ProductionImapActivationBackend(prisma as never), async () => ["site.test"]);
    const { service } = serviceHarness({ context: activationContext({ route: "KNOWN" }), broker: broker as never });
    await expect(wait(service)).resolves.toEqual({ kind: "URL", artifactId: expect.stringMatching(/^[a-f0-9]{24}$/u), url: LINK, admittedShapes: ["MAGIC_LINK"], route: "KNOWN" });
    expect(pollMock).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ domain: "site.test", allowedHosts: ["site.test"] }), expect.anything());
    expect(pollMock.mock.calls[0]![0]).not.toHaveProperty("strictCandidateRules");
  });

  it.each([
    ["CANDIDATE before the claim, KNOWN after", { route: "CANDIDATE" }, { route: "KNOWN" }],
    ["KNOWN before the claim, CANDIDATE after", { route: "KNOWN" }, { route: "CANDIDATE" }],
    ["KNOWN before the claim, none stated after", { route: "KNOWN" }, { route: undefined }],
    ["none stated before the claim, CANDIDATE after", { route: undefined }, { route: "CANDIDATE" }],
  ])("refuses a claimed context whose route differs from the pre-claim one (%s), before any restore or poll", async (_label, before, after) => {
    const { service, fulfillments, broker } = serviceHarness({ context: activationContext(before), claimed: activationContext(after) });
    await expect(wait(service)).rejects.toMatchObject({ status: 409, message: "EMAIL_VERIFICATION_ACTIVATION_RESERVATION_INVALID" });
    expect(fulfillments.claimActivationMailWait).toHaveBeenCalledTimes(1);
    expect(broker.restoreMailboxReservation).not.toHaveBeenCalled();
    expect(broker.waitForVerification).not.toHaveBeenCalled();
    expect(fulfillments.recordVerificationArtifactIssued).not.toHaveBeenCalled();
  });

  it("refuses a pre-claim context with an unknown route before claiming the record's one wait", async () => {
    const { service, fulfillments, broker } = serviceHarness({ context: activationContext({ route: "LEGACY" }) });
    await expect(wait(service)).rejects.toMatchObject({ status: 409, message: "EMAIL_VERIFICATION_ACTIVATION_RESERVATION_INVALID" });
    expect(fulfillments.claimActivationMailWait).not.toHaveBeenCalled();
    expect(broker.restoreMailboxReservation).not.toHaveBeenCalled();
  });

  it("a broker that cannot restore cannot carry the binding: no activation wait", async () => {
    const broker = { waitForVerification: vi.fn(async () => ({ kind: "timeout" })) };
    const { service } = serviceHarness({ broker });
    await expect(wait(service)).rejects.toMatchObject({ status: 409, message: "EMAIL_VERIFICATION_ACTIVATION_RESERVATION_INVALID" });
    expect(broker.waitForVerification).not.toHaveBeenCalled();
  });

  it("an ordinary context (activation absent or null) never claims an activation wait and keeps main's bound wait", async () => {
    for (const activation of [undefined, null]) {
      const context = activationContext({ activation, route: "KNOWN", admittedShapes: ["MAGIC_LINK", "OTP"] });
      const { service, fulfillments, broker } = serviceHarness({ context });
      await expect(wait(service)).resolves.toEqual({ kind: "TIMEOUT" });
      expect(fulfillments.claimActivationMailWait).not.toHaveBeenCalled();
      expect(broker.restoreMailboxReservation).toHaveBeenCalledExactlyOnceWith(restoreInput);
      expect(broker.waitForVerification).toHaveBeenCalledExactlyOnceWith({ runId: OPERATION, reservationId: "broker-1", timeoutMs: 90_000, reservationLifecycleId: "lifecycle-1", domain: "site.test", allowedHosts: ["site.test"], since: SINCE, recipient: RECIPIENT, strictCandidateRules: false });
    }
  });
});

// Decision Q10 (parity): the activation's mail classification is chosen by the run's route, as every other wait's is.
// A mail main's KNOWN (legacy) rules accept and the strict candidate rules do not: a subdomain sender and a tracker-wrapped
// same-site token link. Everything else (the domain as the only host, the binding, the single claimed wait, the expiry
// window, the fixed codes, MAGIC_LINK only) is unchanged on both routes.
const WRAPPED_TARGET = "https://site.test/verify?token=vrf_Q7xK2m9VbT4pLz8RwN3c_wrapped";
const wrappedMail: Sprint500VerificationMessage = {
  from: "Site <noreply@mail.site.test>", to: RECIPIENT, subject: "Confirm your e-mail address", date: new Date(SINCE.getTime() + 5_000), messageId: "<wrapped@mail.site.test>",
  body: `Please confirm your e-mail: https://click.esp.example/ls/click?url=${encodeURIComponent(WRAPPED_TARGET)}`,
};
function classifyOnly(messages: Sprint500VerificationMessage[]) {
  pollMock.mockImplementation(async (input) => classifySprint500VerificationMessages(messages, {
    expectedRecipient: input.account.email, domain: input.domain, since: input.since,
    ...(input.allowedHosts ? { allowedHosts: input.allowedHosts } : {}), ...(input.strictCandidateRules ? { strictCandidateRules: true } : {}),
  }));
}

describe("the activation's mail classification follows the run's route (decision Q10)", () => {
  it("fixture check: main's KNOWN rules take the wrapped same-site link, the candidate rules see no usable message", () => {
    const options = { expectedRecipient: RECIPIENT, domain: "site.test", since: SINCE, allowedHosts: ["site.test"] };
    expect(classifySprint500VerificationMessages([wrappedMail], options)).toMatchObject({ kind: "link", url: WRAPPED_TARGET });
    expect(classifySprint500VerificationMessages([wrappedMail], { ...options, strictCandidateRules: true })).toMatchObject({ kind: "none" });
  });

  it("through the real broker and backend, a KNOWN-route activation issues the link main's KNOWN rules accept, once, with route KNOWN", async () => {
    classifyOnly([wrappedMail]);
    const prisma = mockPrisma();
    const broker = new ProductionMailBroker(new ProductionImapActivationBackend(prisma as never), async () => ["site.test"]);
    const { service, fulfillments } = serviceHarness({ context: activationContext({ route: "KNOWN" }), broker: broker as never });
    const answer = await wait(service);
    expect(answer).toEqual({ kind: "URL", artifactId: expect.stringMatching(/^[a-f0-9]{24}$/u), url: WRAPPED_TARGET, admittedShapes: ["MAGIC_LINK"], route: "KNOWN" });
    expect(fulfillments.claimActivationMailWait).toHaveBeenCalledExactlyOnceWith("work-1", "worker-1");
    expect(fulfillments.recordVerificationArtifactIssued).toHaveBeenCalledExactlyOnceWith("work-1", "worker-1", (answer as { artifactId: string }).artifactId, "URL");
    // Still the activation's own lifecycle by id and its domain as the only host.
    expect(prisma.registrationMailReservationLifecycle.findUnique).toHaveBeenCalledExactlyOnceWith({ where: { id: "lifecycle-1" }, include: { receipt: true } });
    expect(prisma.registrationMailReservationLifecycle.findFirst).not.toHaveBeenCalled();
    expect(pollMock).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ domain: "site.test", allowedHosts: ["site.test"] }), expect.anything());
  });

  it("the same mail on a CANDIDATE-route activation stays under the strict rules: TIMEOUT, nothing issued", async () => {
    classifyOnly([wrappedMail]);
    const prisma = mockPrisma();
    const broker = new ProductionMailBroker(new ProductionImapActivationBackend(prisma as never), async () => ["site.test"]);
    const { service, fulfillments } = serviceHarness({ context: activationContext({ route: "CANDIDATE" }), broker: broker as never });
    const answer = await wait(service);
    expect(answer).toMatchObject({ kind: "TIMEOUT" });
    expect(JSON.stringify(answer)).not.toContain("vrf_Q7xK2m9VbT4pLz8RwN3c_wrapped");
    expect(fulfillments.recordVerificationArtifactIssued).not.toHaveBeenCalled();
    expect(pollMock).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ domain: "site.test", allowedHosts: ["site.test"], strictCandidateRules: true }), expect.anything());
  });

  it("a context stating no route (the served harness) keeps the strict default", async () => {
    const { service, broker } = serviceHarness({ context: activationContext({ route: undefined }) });
    await expect(wait(service)).resolves.toEqual({ kind: "TIMEOUT" });
    expect(broker.waitForVerification).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ strictCandidateRules: true, allowedHosts: ["site.test"] }));
  });

  it("KNOWN still issues a link only: a code under main's KNOWN rules is refused before anything is recorded", async () => {
    const { service, fulfillments } = serviceHarness({ context: activationContext({ route: "KNOWN" }), artifact: { kind: "otp", otp: "493817", artifactId: "b".repeat(24) } });
    const refusal = await wait(service).then(() => null, (error: unknown) => error);
    expect(refusal).toMatchObject({ status: 409, message: "EMAIL_VERIFICATION_ACTIVATION_OTP_UNSUPPORTED" });
    expect(JSON.stringify(refusal)).not.toContain("493817");
    expect(fulfillments.recordVerificationArtifactIssued).not.toHaveBeenCalled();
  });

  it("KNOWN keeps the fixed, value-free mail failure codes", async () => {
    const broker = { restoreMailboxReservation: vi.fn(async () => undefined), waitForVerification: vi.fn(async () => { throw new Error("production_imap_ambiguous https://site.test/activate?t=secret"); }) };
    const { service, fulfillments } = serviceHarness({ context: activationContext({ route: "KNOWN" }), broker });
    const refusal = await wait(service).then(() => null, (error: unknown) => error);
    expect(refusal).toMatchObject({ status: 409, message: "EMAIL_VERIFICATION_ACTIVATION_MAIL_AMBIGUOUS" });
    expect(JSON.stringify(refusal)).not.toContain("http");
    expect(fulfillments.recordVerificationArtifactIssued).not.toHaveBeenCalled();
  });
});

// Decision Q14 (parity): an unbound (ordinary) restore that finds an activation-bound in-memory entry replaces it, so the
// ordinary wait that follows polls with its own reservation binding only. Main's early return is kept for every entry
// without an activation binding, and an activation restore still always replaces (served).
describe("ProductionMailBroker: an ordinary restore over an activation-bound entry (decision Q14)", () => {
  const ACTIVE_LIFECYCLE = { ...SWEPT, status: "ACTIVE", expiredAt: null };
  const ordinaryWait = { runId: OPERATION, reservationId: "broker-1", timeoutMs: 10_000, reservationLifecycleId: "lifecycle-1", domain: "site.test", allowedHosts: ["site.test"], since: SINCE, recipient: RECIPIENT, strictCandidateRules: false };

  it("with the production backend: activation restore, then an ordinary restore and wait, polls with the reservation only and issues the link", async () => {
    const prisma = mockPrisma(ACTIVE_LIFECYCLE);
    const broker = new ProductionMailBroker(new ProductionImapActivationBackend(prisma as never), async () => ["site.test"]);
    await broker.restoreMailboxReservation({ ...restoreInput, binding: ACTIVATION_BINDING });
    await broker.restoreMailboxReservation(restoreInput);
    await expect(broker.waitForVerification(ordinaryWait)).resolves.toMatchObject({ kind: "url", url: LINK, artifactId: expect.stringMatching(/^[a-f0-9]{24}$/u) });
    expect(prisma.registrationMailReservationLifecycle.findUnique).toHaveBeenCalledExactlyOnceWith({ where: { id: "lifecycle-1" }, include: { receipt: true } });
    expect(pollMock).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ domain: "site.test", allowedHosts: ["site.test"] }), expect.anything());
  });

  it("the poll carries the ordinary reservation binding and no activation binding", async () => {
    const backend = fakeBackend({ kind: "timeout" });
    const broker = new ProductionMailBroker(backend, async () => ["site.test"]);
    await broker.restoreMailboxReservation({ ...restoreInput, binding: ACTIVATION_BINDING });
    await broker.restoreMailboxReservation(restoreInput);
    await broker.waitForVerification(ordinaryWait);
    const poll = backend.waitForVerification.mock.calls[0]![0];
    expect(poll).toMatchObject({ reservation: { lifecycleId: "lifecycle-1", domain: "site.test", allowedHosts: ["site.test"] } });
    expect(poll).not.toHaveProperty("binding");
  });

  it("an ordinary restore over an ordinary entry is still main's no-op: the same entry, its values kept (R1)", async () => {
    const backend = fakeBackend({ kind: "timeout" });
    const broker = new ProductionMailBroker(backend, async () => ["site.test", "other.test"]);
    await broker.restoreMailboxReservation(restoreInput);
    const entries = (broker as unknown as { reservations: Map<string, unknown> }).reservations;
    const first = entries.get("broker-1");
    await broker.restoreMailboxReservation({ ...restoreInput, since: new Date(SINCE.getTime() + 60_000), allowedHosts: ["site.test", "other.test"] });
    expect(entries.get("broker-1")).toBe(first);
    await broker.waitForVerification({ runId: OPERATION, reservationId: "broker-1", timeoutMs: 10_000 });
    expect(backend.waitForVerification.mock.calls[0]![0]).toMatchObject({ since: SINCE });
    expect(backend.waitForVerification.mock.calls[0]![0]).not.toHaveProperty("binding");
  });

  it("an activation restore over an ordinary entry replaces it, and over an activation entry replaces it again (served)", async () => {
    const backend = fakeBackend({ kind: "timeout" });
    const broker = new ProductionMailBroker(backend, async () => ["site.test"]);
    await broker.restoreMailboxReservation(restoreInput);
    await broker.restoreMailboxReservation({ ...restoreInput, binding: ACTIVATION_BINDING });
    await broker.waitForVerification({ runId: OPERATION, reservationId: "broker-1", timeoutMs: 10_000 });
    expect(backend.waitForVerification.mock.calls[0]![0]).toMatchObject({ binding: ACTIVATION_BINDING });
    const rebound = { lifecycleId: "lifecycle-2", domain: "site.test" };
    await broker.restoreMailboxReservation({ ...restoreInput, binding: rebound });
    await broker.waitForVerification({ runId: OPERATION, reservationId: "broker-1", timeoutMs: 10_000 });
    expect(backend.waitForVerification.mock.calls[1]![0]).toMatchObject({ binding: rebound });
  });

  it("a poll started before a replacement keeps its binding", async () => {
    let release!: (value: { kind: "timeout" }) => void;
    const backend = fakeBackend({ kind: "timeout" });
    backend.waitForVerification.mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }));
    const broker = new ProductionMailBroker(backend, async () => ["site.test"]);
    await broker.restoreMailboxReservation({ ...restoreInput, binding: ACTIVATION_BINDING });
    const inFlight = broker.waitForVerification({ runId: OPERATION, reservationId: "broker-1", timeoutMs: 10_000, allowedHosts: ["site.test"], strictCandidateRules: true });
    await vi.waitFor(() => expect(backend.waitForVerification).toHaveBeenCalledTimes(1));
    // The ordinary restore replaces the entry while the activation poll is in flight.
    await broker.restoreMailboxReservation(restoreInput);
    await broker.waitForVerification(ordinaryWait);
    release({ kind: "timeout" });
    await expect(inFlight).resolves.toMatchObject({ kind: "timeout" });
    const [activationPoll, ordinaryPoll] = backend.waitForVerification.mock.calls.map((call) => call[0]);
    expect(activationPoll).toMatchObject({ binding: ACTIVATION_BINDING, strictCandidateRules: true });
    expect(activationPoll).not.toHaveProperty("reservation");
    expect(ordinaryPoll).toMatchObject({ reservation: { lifecycleId: "lifecycle-1", domain: "site.test" } });
    expect(ordinaryPoll).not.toHaveProperty("binding");
  });

  it("an unbound restore that replaces an activation entry is still validated", async () => {
    const broker = new ProductionMailBroker(fakeBackend({ kind: "timeout" }), async () => ["site.test"]);
    await broker.restoreMailboxReservation({ ...restoreInput, binding: ACTIVATION_BINDING });
    await expect(broker.restoreMailboxReservation({ ...restoreInput, recipient: "" })).rejects.toThrow("mailbox_restore_invalid");
  });

  it("through the service: an ordinary wait after an activation on the same broker reservation polls with its own binding", async () => {
    const backend = fakeBackend({ kind: "timeout" });
    const broker = new ProductionMailBroker(backend, async () => ["site.test"]);
    await broker.restoreMailboxReservation({ ...restoreInput, binding: ACTIVATION_BINDING });
    const context = activationContext({ activation: undefined, route: "KNOWN", admittedShapes: ["MAGIC_LINK", "OTP"] });
    const { service } = serviceHarness({ context, broker: broker as never });
    await expect(wait(service)).resolves.toEqual({ kind: "TIMEOUT" });
    const poll = backend.waitForVerification.mock.calls[0]![0];
    expect(poll).toMatchObject({ reservation: { lifecycleId: "lifecycle-1", domain: "site.test", allowedHosts: ["site.test"] } });
    expect(poll).not.toHaveProperty("binding");
  });
});
