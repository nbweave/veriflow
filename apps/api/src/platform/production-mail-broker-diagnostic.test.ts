import { randomBytes } from "node:crypto";
import { ConflictException } from "@nestjs/common";
import { describe, expect, it, vi } from "vitest";
import { ProductionMailBroker, type ImapActivationBackend } from "./production-mail-broker";
import { mailWaitDiagnosticOf } from "../worker/mail-wait-diagnostic";
import { PlatformFulfillmentEmailVerificationService } from "./platform-fulfillment-email-verification.service";
import type { MailBroker } from "./platform-mail-broker";

/**
 * The broker boundary of the mail wait (W3 F5/F6): what it records as mailbox health and what it returns for a
 * timeout is a finite, allowlist-validated diagnostic, never a fragment of an exception message, an address, a link,
 * a code or a secret reference. Synthetic values only, random per run.
 */
const hex = (bytes: number) => randomBytes(bytes).toString("hex");
const canary = { localPart: `canary${hex(6)}`, token: `tok${hex(16)}`, secretRef: `secret-ref-${hex(8)}` };
const recipient = "assigned@example.test";
const now = () => new Date("2026-08-03T00:00:00Z");

function backend(wait: ImapActivationBackend["waitForVerification"]) {
  const recordHealth = vi.fn(async (_input: { mailbox: unknown; healthy: boolean; reason?: string }) => undefined);
  const imap: ImapActivationBackend = {
    reserve: vi.fn(async () => ({ id: "mail-1", recipient })),
    waitForVerification: wait,
    waitForMagicLink: vi.fn(async () => { throw new Error("sequential link poll must not run"); }),
    release: vi.fn(async () => undefined),
    recordHealth,
    validateRedirect: vi.fn(async () => true),
  };
  return { imap, recordHealth };
}

async function waitWith(imap: ImapActivationBackend) {
  const mail = new ProductionMailBroker(imap, async () => ["site.test"], now);
  const reservation = await mail.reserveMailbox({ runId: "run-1", siteId: "site-1" });
  return mail.waitForVerification({ runId: "run-1", reservationId: reservation.id, timeoutMs: 20_000 });
}

const healthReasons = (spy: ReturnType<typeof backend>["recordHealth"]) => spy.mock.calls.map(([input]) => input.reason);

describe("production mail broker: health reasons are a finite diagnostic, never redacted message text (F5)", () => {
  it.each([
    ["production_imap_ambiguous", "AMBIGUOUS:CLASSIFY:UNKNOWN"],
    ["production_imap_unsafe_message", "UNSAFE_MESSAGE:CLASSIFY:UNSAFE_ARTIFACT"],
    ["production_imap_recipient_mismatch", "RECIPIENT_MISMATCH:CLASSIFY:RECIPIENT_MISMATCH"],
    ["production_imap_secret_unavailable", "FAILED:PREFLIGHT:SECRET_UNAVAILABLE"],
    ["production_imap_mailbox_binding_invalid", "FAILED:PREFLIGHT:BINDING_INVALID"],
    ["production_imap_domain_binding_invalid", "FAILED:PREFLIGHT:BINDING_INVALID"],
    ["production_imap_timeout_invalid", "FAILED:PREFLIGHT:REQUEST_INVALID"],
  ])("a backend refusal %s is recorded as %s and rethrown unchanged", async (code, expected) => {
    const { imap, recordHealth } = backend(vi.fn(async () => { throw new Error(code); }));
    await expect(waitWith(imap)).rejects.toThrow(code);
    expect(healthReasons(recordHealth)).toEqual([expected]);
    expect(recordHealth.mock.calls[0]![0]).toMatchObject({ healthy: false });
  });

  it("a reservation refusal is a preflight binding failure", async () => {
    const { imap, recordHealth } = backend(vi.fn(async () => { throw new ConflictException("EMAIL_VERIFICATION_RESERVATION_INVALID"); }));
    await expect(waitWith(imap)).rejects.toMatchObject({ status: 409 });
    expect(healthReasons(recordHealth)).toEqual(["FAILED:PREFLIGHT:BINDING_INVALID"]);
  });

  it("free exception text never reaches the health record: an address, a link token and a secret ref become UNKNOWN", async () => {
    const message = `mailbox ${canary.localPart}@x.io token ${canary.token} ref ${canary.secretRef} a.b@c.de`;
    const { imap, recordHealth } = backend(vi.fn(async () => { throw new Error(message); }));
    await expect(waitWith(imap)).rejects.toThrow(message);
    expect(healthReasons(recordHealth)).toEqual(["FAILED:UNKNOWN:UNKNOWN"]);
    const recorded = JSON.stringify(recordHealth.mock.calls);
    for (const value of [canary.localPart, canary.token, canary.secretRef, "@x.io", "a.b@c.de", "[REDACTED]"]) expect(recorded).not.toContain(value);
  });

  it.each([
    ["another recipient", { recipient: "other@example.test", receivedAt: new Date("2026-08-03T00:00:05Z") }, "mailbox_recipient_binding_invalid", "LINK:BIND:RECIPIENT_MISMATCH"],
    ["a message older than the reservation", { recipient, receivedAt: new Date("2026-08-02T23:59:00Z") }, "verification_message_stale", "LINK:BIND:STALE_MESSAGE"],
  ])("a link bound to %s is refused at BIND and recorded as such", async (_label, binding, code, expected) => {
    const { imap, recordHealth } = backend(vi.fn(async () => ({ kind: "link" as const, url: `https://site.test/verify?token=${canary.token}`, ...binding })));
    await expect(waitWith(imap)).rejects.toThrow(code);
    expect(healthReasons(recordHealth)).toEqual([expected]);
    expect(JSON.stringify(recordHealth.mock.calls)).not.toContain(canary.token);
  });

  it.each([
    ["an off-site host", `https://elsewhere.test/verify?token=${canary.token}`, "verification_url_host_invalid"],
    ["an unparsable URL", "not a url", "verification_url_invalid"],
  ])("a link to %s is refused at BIND as a rejected artifact; as before, that refusal writes no health record", async (_label, url, code) => {
    const { imap, recordHealth } = backend(vi.fn(async () => ({ kind: "link" as const, url, recipient, receivedAt: new Date("2026-08-03T00:00:05Z") })));
    const error = await waitWith(imap).then(() => null, (caught: unknown) => caught);
    expect((error as Error).message).toBe(code);
    expect(mailWaitDiagnosticOf(error)).toEqual({ resultKind: "LINK", stage: "BIND", reason: "ARTIFACT_REJECTED", evidence: { attempted: true, authenticated: false, mailboxRead: false } });
    expect(recordHealth).not.toHaveBeenCalled();
  });

  it("a code that is not 4-12 digits is not issued and the timeout says why, without the code", async () => {
    const { imap } = backend(vi.fn(async () => ({ kind: "otp" as const, otp: `x${canary.token}`, recipient, receivedAt: new Date("2026-08-03T00:00:05Z") })));
    const result = await waitWith(imap);
    expect(result).toEqual({ kind: "timeout", diagnostic: { resultKind: "CODE", stage: "BIND", reason: "ARTIFACT_REJECTED", evidence: { attempted: true, authenticated: false, mailboxRead: false } } });
    expect(JSON.stringify(result)).not.toContain(canary.token);
  });
});

describe("production mail broker: the timeout carries the backend's diagnostic, allowlist-validated (F6)", () => {
  const valid = { resultKind: "STALE_MESSAGE", stage: "CLASSIFY", reason: "STALE_MESSAGE", evidence: { attempted: true, authenticated: true, mailboxRead: true } } as const;

  it("a valid diagnostic passes unchanged next to today's sanitised reason", async () => {
    const { imap } = backend(vi.fn(async () => ({ kind: "timeout" as const, reason: "verification message predates current submit", diagnostic: valid })));
    await expect(waitWith(imap)).resolves.toEqual({ kind: "timeout", reason: "verification_message_predates_current_submit", diagnostic: valid });
  });

  it("anything outside the allowlist becomes UNKNOWN and never echoes its input", async () => {
    const hostile = { resultKind: `${canary.localPart}@x.io`, stage: "https://site.test/verify", reason: canary.token, evidence: { attempted: "yes", authenticated: 1, mailboxRead: true }, extra: canary.secretRef };
    const { imap } = backend(vi.fn(async () => ({ kind: "timeout" as const, reason: "no related verification message", diagnostic: hostile as never })));
    const result = await waitWith(imap);
    expect(result).toEqual({ kind: "timeout", reason: "no_related_verification_message", diagnostic: { resultKind: "UNKNOWN", stage: "UNKNOWN", reason: "UNKNOWN", evidence: { attempted: false, authenticated: false, mailboxRead: true } } });
    for (const value of [canary.localPart, canary.token, canary.secretRef, "https://"]) expect(JSON.stringify(result)).not.toContain(value);
  });

  it("a backend that states no diagnostic keeps today's answer shape exactly", async () => {
    const { imap } = backend(vi.fn(async () => ({ kind: "timeout" as const, reason: "no related verification message" })));
    const result = await waitWith(imap);
    expect(result).toEqual({ kind: "timeout", reason: "no_related_verification_message" });
    expect(Object.keys(result)).not.toContain("diagnostic");
  });
});

describe("W3-fix: the HTTP TIMEOUT answer re-validates the broker's diagnostic itself (defence in depth)", () => {
  function service(answer: Awaited<ReturnType<MailBroker["waitForVerification"]>>) {
    const fulfillments = {
      verificationResourceContext: vi.fn(async () => ({
        runId: "run-1", fulfillmentRef: "fulfillment-1", executionOperationHash: "a".repeat(64), brokerReservationId: "broker-1", reservationLifecycleId: "lifecycle-1",
        siteId: "site-1", mailboxId: "mail-1", recipient, since: new Date(Date.now() - 60_000), allowedHosts: ["site.test"], pageState: {}, domain: "site.test",
        reservationUsableUntil: new Date(Date.now() + 3_600_000), route: "KNOWN", admittedShapes: ["MAGIC_LINK", "OTP"],
      })),
      recordVerificationArtifactIssued: vi.fn(async () => ({ recorded: true })),
    };
    // A broker that does NOT validate (a future implementation): whatever it returns reaches the service unchanged.
    const broker = { waitForVerification: vi.fn(async () => answer) } as unknown as MailBroker;
    return new PlatformFulfillmentEmailVerificationService(fulfillments as never, broker);
  }

  it("a hostile diagnostic from an unvalidating broker becomes allowlist members and UNKNOWN only; nothing of it is echoed", async () => {
    const hostile = { resultKind: `${canary.localPart}@x.io`, stage: "https://site.test/verify", reason: canary.token, evidence: { attempted: "yes", authenticated: 1, mailboxRead: true, note: canary.secretRef }, extra: canary.secretRef };
    const answer = await service({ kind: "timeout", reason: "verification_mailbox_timeout:imap_poll_failed", diagnostic: hostile as never }).wait({ workRef: "work-1", workerId: "worker-1", timeoutMs: 5_000 });
    expect(answer).toEqual({ kind: "TIMEOUT", reason: "verification_mailbox_timeout:imap_poll_failed", diagnostic: { resultKind: "UNKNOWN", stage: "UNKNOWN", reason: "UNKNOWN", evidence: { attempted: false, authenticated: false, mailboxRead: true } } });
    for (const value of [canary.localPart, canary.token, canary.secretRef, "https://", "@"]) expect(JSON.stringify(answer)).not.toContain(value);
  });

  it("a valid diagnostic passes unchanged, and a broker that states none keeps today's answer shape exactly", async () => {
    const valid = { resultKind: "FAILED", stage: "SEARCH", reason: "COMMAND_REJECTED", evidence: { attempted: true, authenticated: true, mailboxRead: false } } as const;
    await expect(service({ kind: "timeout", reason: "r", diagnostic: valid }).wait({ workRef: "work-1", workerId: "worker-1", timeoutMs: 5_000 })).resolves.toEqual({ kind: "TIMEOUT", reason: "r", diagnostic: valid });
    const none = await service({ kind: "timeout", reason: "r" }).wait({ workRef: "work-1", workerId: "worker-1", timeoutMs: 5_000 });
    expect(none).toEqual({ kind: "TIMEOUT", reason: "r" });
    expect(Object.keys(none)).not.toContain("diagnostic");
  });
});
