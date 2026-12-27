import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { readSecret } from "../common/secret-store";
import { canaries, closedLoopbackPort, rfc822, startImapStub, stubTlsMaterial, trustStubCa, type ImapStub, type ImapStubScript, type StubTlsMaterial } from "../worker/imap-stub.test-support";
import { ProductionImapActivationBackend } from "./production-imap-activation-backend";
import { ProductionMailBroker } from "./production-mail-broker";
import { PlatformFulfillmentEmailVerificationService } from "./platform-fulfillment-email-verification.service";

/**
 * The mail wait end to end, as the worker's HTTP answer: the real PlatformFulfillmentEmailVerificationService,
 * ProductionMailBroker, ProductionImapActivationBackend (its frozen poll()), the real bounded poll loop and the real
 * ImapFlow reader, against a scripted loopback TLS IMAP stub. Only the mailbox secret read (synthetic, runtime-random
 * values) and the database rows are replaced, and the loop's pass interval is shortened to 300 ms.
 *
 * W3: each TIMEOUT answer keeps today's `reason` byte for byte and carries the finite diagnostic next to it; no
 * synthetic password, recipient, link token, server response text or secret reference crosses the boundary.
 */
vi.mock("../common/secret-store", () => ({ readSecret: vi.fn() }));
vi.mock("../worker/sprint500-email-activation.service", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../worker/sprint500-email-activation.service")>();
  const shortSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, Math.min(ms, 300)));
  return { ...actual, pollImapForSprint500Verification: vi.fn((input, settings, dependencies) => actual.pollImapForSprint500Verification(input, settings, { ...dependencies, sleep: shortSleep })) };
});

const secrets = canaries();
const RECIPIENT = `${secrets.localPart}@mail.test`;
const MAILBOX_ID = "mailbox-stub";
const reservedSince = new Date(Date.now() - 60_000);
let material: StubTlsMaterial;
let restoreCa: () => void = () => undefined;
const stubs: ImapStub[] = [];

beforeAll(async () => {
  material = await stubTlsMaterial();
  restoreCa = trustStubCa(material.caPem);
}, 60_000);
afterAll(async () => {
  restoreCa();
  await Promise.all(stubs.map((stub) => stub.close()));
});
beforeEach(() => vi.mocked(readSecret).mockReset());

async function stub(script: Partial<ImapStubScript> = {}, cert: "trusted" | "wrongCa" = "trusted") {
  const started = await startImapStub(cert === "trusted" ? material.trusted : material.wrongCa, { password: secrets.password, ...script });
  stubs.push(started);
  return started;
}

function chain(port: number, route: "KNOWN" | "CANDIDATE" = "KNOWN") {
  vi.mocked(readSecret).mockResolvedValue({ password: secrets.password, imapHost: "127.0.0.1", imapPort: port } as never);
  const prisma = {
    registrationMailReservationLifecycle: {
      findUnique: vi.fn(async () => ({ id: "lifecycle-site", status: "ACTIVE", consumedAt: null, cancelledAt: null, receipt: { siteId: "site-1", emailAccountId: MAILBOX_ID, domain: "site.test", allowedHosts: ["site.test"] } })),
    },
    emailAccount: { findUnique: vi.fn(async () => ({ id: MAILBOX_ID, email: RECIPIENT, provider: null, secretRef: secrets.secretRef })) },
  };
  const backend = new ProductionImapActivationBackend(prisma as never);
  const recordHealth = vi.fn(async (_input: { healthy: boolean; reason?: string }) => undefined);
  Object.assign(backend, { recordHealth });
  const broker = new ProductionMailBroker(backend, async () => ["site.test"], () => reservedSince);
  const fulfillments = {
    verificationResourceContext: vi.fn(async () => ({
      runId: "run-1", fulfillmentRef: "fulfillment-1", executionOperationHash: "a".repeat(64), brokerReservationId: "broker-1", reservationLifecycleId: "lifecycle-site",
      siteId: "site-1", mailboxId: MAILBOX_ID, recipient: RECIPIENT, since: reservedSince, allowedHosts: ["site.test"], pageState: {}, domain: "site.test",
      reservationUsableUntil: new Date(Date.now() + 3_600_000), route, admittedShapes: route === "KNOWN" ? ["MAGIC_LINK", "OTP"] : ["MAGIC_LINK"],
    })),
    recordVerificationArtifactIssued: vi.fn(async () => ({ recorded: true })),
  };
  const service = new PlatformFulfillmentEmailVerificationService(fulfillments as never, broker);
  return { wait: (timeoutMs = 5_000) => service.wait({ workRef: "work-1", workerId: "worker-1", timeoutMs }), recordHealth, fulfillments };
}

/** Nothing synthetic and secret-like crosses the boundary: not in the answer, the error, or the health record. */
function expectNoCanary(...values: unknown[]) {
  const json = JSON.stringify(values, (_key, value) => value instanceof Error ? { name: value.name, message: value.message } : value);
  for (const secret of Object.values(secrets)) expect(json).not.toContain(secret);
}

const siteMail = (overrides: Partial<Parameters<typeof rfc822>[0]> = {}) => rfc822({
  from: "Site <noreply@site.test>", to: RECIPIENT, subject: "Confirm your e-mail address", date: new Date(), messageId: "<confirm@site.test>",
  body: `Please confirm your e-mail: https://site.test/verify?token=${secrets.linkToken}`, ...overrides,
});
const ev = (authenticated: boolean, mailboxRead: boolean) => ({ attempted: true, authenticated, mailboxRead });

describe("mail wait end to end through the real reader: the TIMEOUT answer carries the finite diagnostic", () => {
  it.each([
    ["no message", { messages: [] }, "verification_mailbox_timeout:no_related_verification_message", { resultKind: "NONE", stage: "CLASSIFY", reason: "NO_RELATED_MESSAGE", evidence: ev(true, true) }],
    ["a stale message", { messages: [siteMail({ date: new Date(reservedSince.getTime() - 3_600_000) })] }, "verification_message_predates_current_submit", { resultKind: "STALE_MESSAGE", stage: "CLASSIFY", reason: "STALE_MESSAGE", evidence: ev(true, true) }],
    ["a related message without a link or code", { messages: [siteMail({ body: "Please confirm your e-mail address. We will send the confirmation separately." })] }, "verification_mailbox_timeout:related_message_has_no_supported_link_or_code", { resultKind: "UNSUPPORTED", stage: "CLASSIFY", reason: "RELATED_UNUSABLE", evidence: ev(true, true) }],
    ["SEARCH answered BAD", { search: "BAD" as const, messages: [siteMail()] }, "verification_mailbox_timeout:imap_command_failed:uid_search", { resultKind: "FAILED", stage: "SEARCH", reason: "COMMAND_REJECTED", evidence: ev(true, false) }],
    ["SELECT answered NO", { select: "NO" as const }, "verification_mailbox_timeout:imap_poll_failed", { resultKind: "FAILED", stage: "SELECT", reason: "COMMAND_REJECTED", evidence: ev(true, false) }],
    ["a server that never greets", { greeting: false }, "verification_mailbox_timeout:imap_poll_deadline_reached:login", { resultKind: "FAILED", stage: "CONNECT", reason: "DEADLINE_REACHED", evidence: ev(false, false) }],
  ] as const)("KNOWN, %s: today's reason, plus the diagnostic", async (_label, script, reason, diagnostic) => {
    const server = await stub(script);
    const { wait, recordHealth, fulfillments } = chain(server.port);
    const answer = await wait();
    expect(answer).toEqual({ kind: "TIMEOUT", reason, diagnostic });
    expect(fulfillments.recordVerificationArtifactIssued).not.toHaveBeenCalled();
    expect(recordHealth.mock.calls.map(([input]) => input)).toEqual([expect.objectContaining({ healthy: true })]);
    expectNoCanary(answer, recordHealth.mock.calls.map(([input]) => input.reason));
  }, 30_000);

  it("a certificate from a CA nothing trusts: imap_tls_failed, CONNECT/TLS_FAILED, nothing authenticated", async () => {
    const server = await stub({}, "wrongCa");
    const { wait } = chain(server.port);
    const answer = await wait(5_600);
    expect(answer).toEqual({ kind: "TIMEOUT", reason: "imap_tls_failed", diagnostic: { resultKind: "FAILED", stage: "CONNECT", reason: "TLS_FAILED", evidence: ev(false, false) } });
    expect(server.logins()).toBe(0);
  }, 30_000);

  it("a refused connection: CONNECT/NETWORK_FAILED", async () => {
    const { wait } = chain(await closedLoopbackPort());
    expect(await wait()).toEqual({ kind: "TIMEOUT", reason: "verification_mailbox_timeout:imap_network_failed", diagnostic: { resultKind: "FAILED", stage: "CONNECT", reason: "NETWORK_FAILED", evidence: ev(false, false) } });
  }, 30_000);

  it("F1: LOGIN rejected on both passes and on the confirming login: terminal imap_auth_failed with AUTH/AUTH_REJECTED, no server text", async () => {
    const server = await stub({ rejectLogins: Infinity, loginNoText: `[ALERT] ${secrets.noText} for ${RECIPIENT}` });
    const { wait, recordHealth } = chain(server.port);
    const answer = await wait(5_600);
    expect(answer).toEqual({ kind: "TIMEOUT", reason: "imap_auth_failed", diagnostic: { resultKind: "FAILED", stage: "AUTH", reason: "AUTH_REJECTED", evidence: ev(false, false) } });
    // Two poll passes, then the backend's own confirming login (confirmImapLogin), now reachable.
    expect(server.logins()).toBe(3);
    expectNoCanary(answer, recordHealth.mock.calls.map(([input]) => input.reason));
  }, 30_000);

  it("F8 (W3-fix): LOGIN rejected on both passes, the confirming login succeeds: a transient poll failure, never 'no related verification message' (the mailbox was never read)", async () => {
    const server = await stub({ rejectLogins: 2 });
    const { wait } = chain(server.port);
    const answer = await wait(5_600);
    // The base answer for this case before F1 (LOGIN NO was imap_poll_failed); the missing-mail probe must not start.
    expect(answer).toEqual({ kind: "TIMEOUT", reason: "verification_mailbox_timeout:imap_poll_failed", diagnostic: { resultKind: "FAILED", stage: "AUTH", reason: "UNKNOWN", evidence: { attempted: true, authenticated: false, mailboxRead: false } } });
    expect(JSON.stringify(answer)).not.toContain("no_related_verification_message");
    expect(server.logins()).toBe(3);
  }, 30_000);

  // P6b (final review): the other cause of the F8 rewrite. A LOGIN that hangs past the 30 s per-command cap is
  // imap_command_timeout:LOGIN, which activationPollFailureReason maps to imap_auth_failed; twice in a row is the
  // terminal confirmation, the backend's own confirming login then succeeds, and poll() rewrites the answer. Pinned as
  // today's answer (no behaviour change): the transient imap_poll_failed with FAILED/AUTH/UNKNOWN, never "no related
  // verification message" (the mailbox was never read), never the terminal imap_auth_failed. Real time: two 30 s caps.
  it("P6b: LOGIN hangs past the 30 s command cap on both passes, the confirming login succeeds: the same transient imap_poll_failed, never 'no related verification message'", async () => {
    const server = await stub({ hangLogins: 2, messages: [siteMail()] });
    const { wait, recordHealth, fulfillments } = chain(server.port);
    const answer = await wait(90_000);
    expect(answer).toEqual({ kind: "TIMEOUT", reason: "verification_mailbox_timeout:imap_poll_failed", diagnostic: { resultKind: "FAILED", stage: "AUTH", reason: "UNKNOWN", evidence: { attempted: true, authenticated: false, mailboxRead: false } } });
    expect(JSON.stringify(answer)).not.toContain("no_related_verification_message");
    expect(JSON.stringify(answer)).not.toContain("imap_auth_failed");
    // Two hung passes, then the backend's confirming login (answered). The mailbox was never selected or searched.
    expect(server.logins()).toBe(3);
    expect(server.commands().filter((command) => ["SELECT", "EXAMINE", "UID SEARCH", "SEARCH"].includes(command))).toEqual([]);
    expect(fulfillments.recordVerificationArtifactIssued).not.toHaveBeenCalled();
    expectNoCanary(answer, recordHealth.mock.calls.map(([input]) => input.reason));
  }, 120_000);

  it("W3-fix: LOGIN answered NO [UNAVAILABLE] on every login is the transient imap_poll_failed: not terminal, no confirming login, mailbox not failed", async () => {
    const server = await stub({ rejectLogins: Infinity, loginResponseCode: "UNAVAILABLE", loginNoText: secrets.noText });
    const { wait, recordHealth } = chain(server.port);
    const answer = await wait(5_600);
    expect(answer).toEqual({ kind: "TIMEOUT", reason: "verification_mailbox_timeout:imap_poll_failed", diagnostic: { resultKind: "FAILED", stage: "AUTH", reason: "COMMAND_REJECTED", evidence: ev(false, false) } });
    expect(server.logins()).toBe(2);
    expectNoCanary(answer, recordHealth.mock.calls.map(([input]) => input.reason));
  }, 30_000);

  it("a related message to another recipient on the KNOWN route is refused with today's code; the health record is the finite diagnostic (F7: still not an HTTP refusal)", async () => {
    const server = await stub({ messages: [siteMail({ to: "someone-else@mail.test" })] });
    const { wait, recordHealth } = chain(server.port);
    const error = await wait().then(() => null, (caught: unknown) => caught);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe("production_imap_recipient_mismatch");
    expect(recordHealth.mock.calls.map(([input]) => input.reason)).toEqual(["RECIPIENT_MISMATCH:CLASSIFY:RECIPIENT_MISMATCH"]);
    expectNoCanary(error, recordHealth.mock.calls.map(([input]) => input.reason));
  }, 30_000);

  it("CANDIDATE: two links in one message keep the deterministic 409, and the health record says which ambiguity", async () => {
    const server = await stub({ messages: [siteMail({ body: `Confirm: https://site.test/verify?token=${secrets.linkToken} or https://site.test/verify-email?token=${secrets.linkToken}x` })] });
    const { wait, recordHealth } = chain(server.port, "CANDIDATE");
    await expect(wait()).rejects.toMatchObject({ status: 409, message: "EMAIL_VERIFICATION_MAIL_AMBIGUOUS" });
    expect(recordHealth.mock.calls.map(([input]) => input.reason)).toEqual(["AMBIGUOUS:CLASSIFY:MULTIPLE_ARTIFACTS"]);
    expectNoCanary(recordHealth.mock.calls.map(([input]) => input.reason));
  }, 30_000);

  it("a valid fresh link is issued as before: the URL answer shape is unchanged (no diagnostic) and no failure is recorded", async () => {
    const server = await stub({ messages: [siteMail()] });
    const { wait, recordHealth, fulfillments } = chain(server.port);
    const answer = await wait();
    expect(answer).toEqual({ kind: "URL", artifactId: expect.stringMatching(/^[a-f0-9]{24}$/u), url: `https://site.test/verify?token=${secrets.linkToken}`, admittedShapes: ["MAGIC_LINK", "OTP"], route: "KNOWN" });
    expect(fulfillments.recordVerificationArtifactIssued).toHaveBeenCalledOnce();
    expect(recordHealth).not.toHaveBeenCalled();
  }, 30_000);
});
