import { describe, expect, it, vi } from "vitest";
import { mailboxVerificationArtifactId } from "@veriflow/shared";
import { ProductionMailBroker, type ImapActivationBackend } from "./production-mail-broker";

const backend = (message: Partial<{ url: string; recipient: string; receivedAt: Date }> = {}): ImapActivationBackend => ({
  reserve: vi.fn(async () => ({ id: "mail-1", recipient: "assigned@example.test" })),
  waitForMagicLink: vi.fn(async () => message.url ? { url: message.url, recipient: message.recipient ?? "assigned@example.test", receivedAt: message.receivedAt ?? new Date("2026-08-03T00:00:01Z") } : null),
  release: vi.fn(async () => undefined), recordHealth: vi.fn(async () => undefined), validateRedirect: vi.fn(async () => true)
});

describe("ProductionMailBroker", () => {
  it("has the same run binding and single-use contract as FakeMailBroker", async () => {
    const mail = new ProductionMailBroker(backend({ url: "https://site.test/verify?token=secret" }), async () => ["site.test"], () => new Date("2026-08-03T00:00:00Z"));
    const reservation = await mail.reserveMailbox({ runId: "run-1", siteId: "site-1" }); const artifact = await mail.waitForVerification({ runId: "run-1", reservationId: reservation.id, timeoutMs: 100 });
    expect(artifact).toMatchObject({ kind: "url" }); if (artifact.kind === "timeout") throw new Error("unexpected timeout");
    await expect(mail.consumeVerificationArtifact({ runId: "run-2", artifactId: artifact.artifactId })).rejects.toThrow("binding");
    await mail.consumeVerificationArtifact({ runId: "run-1", artifactId: artifact.artifactId }); await expect(mail.consumeVerificationArtifact({ runId: "run-1", artifactId: artifact.artifactId })).rejects.toThrow("reused");
  });
  it("rejects wrong recipient, stale message and unsafe redirect", async () => {
    const now = () => new Date("2026-08-03T00:00:00Z");
    const wrongRecipient = new ProductionMailBroker(backend({ url: "https://site.test/verify", recipient: "other@example.test" }), async () => ["site.test"], now); const reservation = await wrongRecipient.reserveMailbox({ runId: "run", siteId: "site" }); await expect(wrongRecipient.waitForVerification({ runId: "run", reservationId: reservation.id, timeoutMs: 100 })).rejects.toThrow("recipient");
    const stale = new ProductionMailBroker(backend({ url: "https://site.test/verify", receivedAt: new Date("2026-08-02T23:59:59Z") }), async () => ["site.test"], now); const staleReservation = await stale.reserveMailbox({ runId: "run", siteId: "site" }); await expect(stale.waitForVerification({ runId: "run", reservationId: staleReservation.id, timeoutMs: 100 })).rejects.toThrow("stale");
    const unsafeBackend = backend({ url: "https://site.test/verify" }); unsafeBackend.validateRedirect = vi.fn(async () => false); const unsafe = new ProductionMailBroker(unsafeBackend, async () => ["site.test"], now); const unsafeReservation = await unsafe.reserveMailbox({ runId: "run", siteId: "site" }); await expect(unsafe.waitForVerification({ runId: "run", reservationId: unsafeReservation.id, timeoutMs: 100 })).rejects.toThrow("redirect");
  });
  it("releases the reserved mailbox in finally", async () => {
    const imap = backend(); const mail = new ProductionMailBroker(imap, async () => ["site.test"]);
    await expect(mail.withReservation({ runId: "run", siteId: "site" }, async () => { throw new Error("failed"); })).rejects.toThrow("failed");
    expect(imap.release).toHaveBeenCalledWith(expect.objectContaining({ outcome: "failed" }));
  });
  it("restores a durable reservation after an API process restart without exposing the mailbox secret", async () => {
    const mail = new ProductionMailBroker(backend({ url: "https://site.test/verify?token=secret" }), async () => ["site.test"]);
    await mail.restoreMailboxReservation({ reservationId: "reservation-1", runId: "run-1", siteId: "site-1", recipient: "assigned@example.test", mailboxId: "mail-1", since: new Date("2026-08-03T00:00:00Z"), allowedHosts: ["site.test"] });
    await expect(mail.waitForVerification({ runId: "run-1", reservationId: "reservation-1", timeoutMs: 100 })).resolves.toMatchObject({ kind: "url", artifactId: expect.any(String) });
  });
  it("restores only the safe artifact binding after restart and preserves single use", async () => {
    const first = new ProductionMailBroker(backend({ url: "https://site.test/verify?token=secret" }), async () => ["site.test"]);
    await first.restoreMailboxReservation({ reservationId: "reservation-1", runId: "run-1", siteId: "site-1", recipient: "assigned@example.test", mailboxId: "mail-1", since: new Date("2026-08-03T00:00:00Z"), allowedHosts: ["site.test"] });
    const artifact = await first.waitForVerification({ runId: "run-1", reservationId: "reservation-1", timeoutMs: 100 });
    if (artifact.kind === "timeout") throw new Error("unexpected timeout");
    const restarted = new ProductionMailBroker(backend(), async () => ["site.test"]);
    await restarted.restoreVerificationArtifact({ runId: "run-1", artifactId: artifact.artifactId });
    await restarted.consumeVerificationArtifact({ runId: "run-1", artifactId: artifact.artifactId });
    await expect(restarted.consumeVerificationArtifact({ runId: "run-1", artifactId: artifact.artifactId })).rejects.toThrow("reused");
    expect(JSON.stringify({ artifactId: artifact.artifactId })).not.toContain("secret");
  });

  it("keeps a safe timeout reason from the combined IMAP backend", async () => {
    const combined = backend();
    combined.waitForVerification = vi.fn(async () => ({
      kind: "timeout" as const,
      reason: "verification mailbox timeout:no related verification message",
    }));
    const mail = new ProductionMailBroker(combined, async () => ["site.test"], () => new Date("2026-08-03T00:00:00Z"));
    const reservation = await mail.reserveMailbox({ runId: "run-1", siteId: "site-1" });

    await expect(mail.waitForVerification({ runId: "run-1", reservationId: reservation.id, timeoutMs: 20_000 }))
      .resolves.toEqual({ kind: "timeout", reason: "verification_mailbox_timeout:no_related_verification_message" });
  });

  it("uses one bounded production IMAP pass for either a link or an OTP", async () => {
    const combined = backend();
    combined.waitForVerification = vi.fn(async () => ({
      kind: "otp" as const,
      otp: "123456",
      recipient: "assigned@example.test",
      receivedAt: new Date("2026-08-03T00:00:01Z"),
    }));
    combined.waitForMagicLink = vi.fn(async () => { throw new Error("sequential link poll must not run"); });
    combined.waitForOtp = vi.fn(async () => { throw new Error("sequential otp poll must not run"); });
    const mail = new ProductionMailBroker(combined, async () => ["site.test"], () => new Date("2026-08-03T00:00:00Z"));
    const reservation = await mail.reserveMailbox({ runId: "run-1", siteId: "site-1" });

    await expect(mail.waitForVerification({ runId: "run-1", reservationId: reservation.id, timeoutMs: 20_000 }))
      .resolves.toMatchObject({ kind: "otp", otp: "123456", artifactId: expect.any(String) });
    expect(combined.waitForVerification).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ timeoutMs: 20_000 }));
    expect(combined.waitForMagicLink).not.toHaveBeenCalled();
    expect(combined.waitForOtp).not.toHaveBeenCalled();
  });
  describe("the wait's own reservation binding (D2)", () => {
    const now = () => new Date("2026-08-03T00:00:00Z");
    function combinedBackend(result: { kind: "link"; url: string } | { kind: "timeout" } = { kind: "timeout" }) {
      const imap = backend();
      imap.waitForVerification = vi.fn(async () => result.kind === "link" ? { ...result, recipient: "assigned@example.test", receivedAt: new Date("2026-08-03T00:00:05Z") } : result);
      return imap;
    }
    async function restored(imap: ImapActivationBackend, allowedHosts = ["site-a.test", "site-b.test"]) {
      const mail = new ProductionMailBroker(imap, async () => allowedHosts, now);
      await mail.restoreMailboxReservation({ reservationId: "reservation-1", runId: "run-1", siteId: "site-1", recipient: "assigned@example.test", mailboxId: "mail-1", since: new Date("2026-08-03T00:00:00Z"), allowedHosts });
      return mail;
    }
    const binding = { reservationLifecycleId: "lifecycle-a", domain: "site-a.test", allowedHosts: ["site-a.test"], since: new Date("2026-08-03T00:00:02Z"), recipient: "Assigned@example.test" };

    it("polls the backend with the wait's lifecycle, domain and hosts, and the later of the two freshness bounds", async () => {
      const imap = combinedBackend();
      const mail = await restored(imap);
      await expect(mail.waitForVerification({ runId: "run-1", reservationId: "reservation-1", timeoutMs: 20_000, ...binding })).resolves.toEqual({ kind: "timeout" });
      expect(imap.waitForVerification).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        mailbox: expect.objectContaining({ id: "mail-1" }),
        since: new Date("2026-08-03T00:00:02Z"),
        timeoutMs: 20_000,
        reservation: { lifecycleId: "lifecycle-a", domain: "site-a.test", allowedHosts: ["site-a.test"] },
      }));
    });

    it("issues a link only for a host the wait's own reservation allows", async () => {
      const ownSite = await restored(combinedBackend({ kind: "link", url: "https://site-a.test/verify?token=fixture-a" }));
      await expect(ownSite.waitForVerification({ runId: "run-1", reservationId: "reservation-1", timeoutMs: 20_000, ...binding })).resolves.toMatchObject({ kind: "url", url: "https://site-a.test/verify?token=fixture-a" });
      // The in-memory reservation also allows site-b.test, but the wait is site A's.
      const otherSite = await restored(combinedBackend({ kind: "link", url: "https://site-b.test/verify?token=fixture-b" }));
      await expect(otherSite.waitForVerification({ runId: "run-1", reservationId: "reservation-1", timeoutMs: 20_000, ...binding })).rejects.toThrow("verification_url_host_invalid");
    });

    it.each([
      ["another recipient", { recipient: "other@example.test" }],
      ["hosts outside the reservation", { allowedHosts: ["site-c.test"], domain: "site-c.test" }],
      ["a domain outside the wait's hosts", { domain: "site-b.test" }],
      ["a lifecycle without a domain", { domain: undefined }],
      ["a domain without a lifecycle", { reservationLifecycleId: undefined }],
      ["an invalid freshness bound", { since: new Date("not a date") }],
    ])("refuses a wait bound to %s as EMAIL_VERIFICATION_RESERVATION_INVALID without polling", async (_label, override) => {
      const imap = combinedBackend();
      const mail = await restored(imap);
      await expect(mail.waitForVerification({ runId: "run-1", reservationId: "reservation-1", timeoutMs: 20_000, ...binding, ...override })).rejects.toMatchObject({ status: 409, message: "EMAIL_VERIFICATION_RESERVATION_INVALID" });
      expect(imap.waitForVerification).not.toHaveBeenCalled();
    });
  });
  it("asks the backend for the candidate-route rules only when the wait does", async () => {
    for (const strictCandidateRules of [undefined, false, true]) {
      const imap = backend();
      imap.waitForVerification = vi.fn(async () => ({ kind: "timeout" as const }));
      const mail = new ProductionMailBroker(imap, async () => ["site.test"], () => new Date("2026-08-03T00:00:00Z"));
      const reservation = await mail.reserveMailbox({ runId: "run-1", siteId: "site-1" });
      await mail.waitForVerification({ runId: "run-1", reservationId: reservation.id, timeoutMs: 20_000, ...(strictCandidateRules === undefined ? {} : { strictCandidateRules }) });
      const [[poll]] = vi.mocked(imap.waitForVerification!).mock.calls;
      if (strictCandidateRules) expect(poll).toMatchObject({ strictCandidateRules: true });
      else expect(poll).not.toHaveProperty("strictCandidateRules");
    }
  });
  describe("single use is never undone in process (lane 105bea3)", () => {
    it("a re-poll of the same message never turns a consumed artifact back into an unconsumed one", async () => {
      const mail = new ProductionMailBroker(backend({ url: "https://site.test/verify?token=fixture-token-repoll" }), async () => ["site.test"], () => new Date("2026-08-03T00:00:00Z"));
      const reservation = await mail.reserveMailbox({ runId: "run-1", siteId: "site-1" });
      const first = await mail.waitForVerification({ runId: "run-1", reservationId: reservation.id, timeoutMs: 100 });
      if (first.kind === "timeout") throw new Error("unexpected timeout");
      await mail.consumeVerificationArtifact({ runId: "run-1", artifactId: first.artifactId });
      const again = await mail.waitForVerification({ runId: "run-1", reservationId: reservation.id, timeoutMs: 100 });
      expect(again).toMatchObject({ artifactId: first.artifactId });
      await expect(mail.consumeVerificationArtifact({ runId: "run-1", artifactId: first.artifactId })).rejects.toThrow("verification_artifact_reused");
    });

    it("issues the shared artifact id for a link and a code", async () => {
      const link = "https://site.test/verify?token=fixture-token-id";
      const linkBroker = new ProductionMailBroker(backend({ url: link }), async () => ["site.test"], () => new Date("2026-08-03T00:00:00Z"));
      const linkReservation = await linkBroker.reserveMailbox({ runId: "run-1", siteId: "site-1" });
      await expect(linkBroker.waitForVerification({ runId: "run-1", reservationId: linkReservation.id, timeoutMs: 100 })).resolves.toMatchObject({ artifactId: mailboxVerificationArtifactId("run-1", link) });
      const codeBackend = backend();
      codeBackend.waitForVerification = vi.fn(async () => ({ kind: "otp" as const, otp: "482913", recipient: "assigned@example.test", receivedAt: new Date("2026-08-03T00:00:01Z") }));
      const codeBroker = new ProductionMailBroker(codeBackend, async () => ["site.test"], () => new Date("2026-08-03T00:00:00Z"));
      const codeReservation = await codeBroker.reserveMailbox({ runId: "run-1", siteId: "site-1" });
      await expect(codeBroker.waitForVerification({ runId: "run-1", reservationId: codeReservation.id, timeoutMs: 100 })).resolves.toMatchObject({ artifactId: mailboxVerificationArtifactId("run-1", "482913") });
    });

    it("tells an artifact this process never issued apart from one bound to another run", async () => {
      const mail = new ProductionMailBroker(backend({ url: "https://site.test/verify?token=fixture-token-bind" }), async () => ["site.test"], () => new Date("2026-08-03T00:00:00Z"));
      await expect(mail.consumeVerificationArtifact({ runId: "run-1", artifactId: "a".repeat(24) })).rejects.toThrow("verification_artifact_not_in_process");
      const reservation = await mail.reserveMailbox({ runId: "run-1", siteId: "site-1" });
      const artifact = await mail.waitForVerification({ runId: "run-1", reservationId: reservation.id, timeoutMs: 100 });
      if (artifact.kind === "timeout") throw new Error("unexpected timeout");
      await expect(mail.consumeVerificationArtifact({ runId: "run-2", artifactId: artifact.artifactId })).rejects.toThrow("verification_artifact_run_binding_invalid");
    });
  });
});
