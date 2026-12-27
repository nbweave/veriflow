import { describe, expect, it, vi } from "vitest";
import { FULFILLMENT_EMAIL_VERIFICATION_API_WAIT_MS, FULFILLMENT_EMAIL_VERIFICATION_MIN_API_WAIT_MS, PlatformFulfillmentEmailVerificationService } from "./platform-fulfillment-email-verification.service";
import type { VerificationResourceContext } from "./platform-email-verification-contract";
import { ProductionMailBroker, type ImapActivationBackend } from "./production-mail-broker";

// Synthetic fixture values only.
function verificationContext(overrides: Partial<Record<keyof VerificationResourceContext, unknown>> = {}) {
  return {
    runId: "run-1",
    fulfillmentRef: "fulfillment-1",
    executionOperationHash: "a".repeat(64),
    brokerReservationId: "broker-1",
    reservationLifecycleId: "lifecycle-1",
    siteId: "site-1",
    mailboxId: "mail-1",
    recipient: "mail@example.test",
    since: new Date("2026-08-17T10:00:00.000Z"),
    allowedHosts: ["site.test"],
    pageState: {},
    domain: "site.test",
    reservationUsableUntil: new Date(Date.now() + 3_600_000),
    route: "KNOWN",
    admittedShapes: ["MAGIC_LINK", "OTP"],
    ...overrides,
  };
}

/** What the service hands the broker for this context: the wait is bound to the context's own reservation (D2). */
function reservationBinding(context: ReturnType<typeof verificationContext>) {
  return { reservationLifecycleId: context.reservationLifecycleId, domain: context.domain, allowedHosts: context.allowedHosts, since: context.since, recipient: context.recipient, strictCandidateRules: context.route === "CANDIDATE" };
}

describe("M3 fulfillment email verification resource seam", () => {
  it("restores the exact durable reservation before bounded polling, and consumes without ever restoring an artifact", async () => {
    const context = verificationContext();
    const fulfillments = {
      verificationResourceContext: vi.fn(async () => context),
      recordVerificationArtifactIssued: vi.fn(async () => ({ recorded: true })),
      claimVerificationArtifact: vi.fn(async () => ({ claimed: true })),
    };
    const broker = {
      restoreMailboxReservation: vi.fn(async () => undefined),
      waitForVerification: vi.fn(async () => ({ kind: "otp" as const, otp: "123456", artifactId: "artifact-1" })),
      restoreVerificationArtifact: vi.fn(async () => undefined),
      consumeVerificationArtifact: vi.fn(async () => undefined),
    };
    const service = new PlatformFulfillmentEmailVerificationService(fulfillments as never, broker as never);
    await expect(service.wait({ workRef: "work-1", workerId: "worker-1" })).resolves.toEqual({ kind: "OTP", otp: "123456", artifactId: "artifact-1", admittedShapes: ["MAGIC_LINK", "OTP"], route: "KNOWN" });
    expect(broker.restoreMailboxReservation).toHaveBeenCalledWith(expect.objectContaining({ reservationId: "broker-1", runId: "a".repeat(64), allowedHosts: ["site.test"] }));
    expect(broker.waitForVerification).toHaveBeenCalledWith({ runId: "a".repeat(64), reservationId: "broker-1", timeoutMs: FULFILLMENT_EMAIL_VERIFICATION_API_WAIT_MS, ...reservationBinding(context) });
    expect(fulfillments.recordVerificationArtifactIssued).toHaveBeenCalledWith("work-1", "worker-1", "artifact-1", "OTP");
    await expect(service.consume({ workRef: "work-1", workerId: "worker-1", artifactId: "artifact-1" })).resolves.toEqual({ artifactRef: "artifact-1", consumed: true });
    expect(broker.consumeVerificationArtifact).toHaveBeenCalledExactlyOnceWith({ runId: "a".repeat(64), artifactId: "artifact-1" });
    // Restoring would re-insert the artifact as unconsumed: single use is the durable claim, not the in-process map.
    expect(broker.restoreVerificationArtifact).not.toHaveBeenCalled();
  });

  it("bounds worker requested mailbox polling timeout", async () => {
    const fulfillments = { verificationResourceContext: vi.fn(async () => verificationContext({ since: new Date() })) };
    const broker = { restoreMailboxReservation: vi.fn(), waitForVerification: vi.fn(async () => ({ kind: "timeout" as const })) };
    const service = new PlatformFulfillmentEmailVerificationService(fulfillments as never, broker as never);
    await expect(service.wait({ workRef: "work-1", workerId: "worker-1", timeoutMs: 2_000 })).resolves.toEqual({ kind: "TIMEOUT" });
    expect(broker.waitForVerification).toHaveBeenLastCalledWith(expect.objectContaining({ timeoutMs: FULFILLMENT_EMAIL_VERIFICATION_MIN_API_WAIT_MS }));
    await expect(service.wait({ workRef: "work-1", workerId: "worker-1", timeoutMs: 120_000 })).resolves.toEqual({ kind: "TIMEOUT" });
    expect(broker.waitForVerification).toHaveBeenLastCalledWith(expect.objectContaining({ timeoutMs: FULFILLMENT_EMAIL_VERIFICATION_API_WAIT_MS }));
  });

  it("does not synthesize a verification action when mail times out", async () => {
    const fulfillments = { verificationResourceContext: vi.fn(async () => verificationContext({ since: new Date() })) };
    const broker = { restoreMailboxReservation: vi.fn(), waitForVerification: vi.fn(async () => ({ kind: "timeout" as const, reason: "verification_mailbox_timeout:no_related_verification_message" })) };
    const service = new PlatformFulfillmentEmailVerificationService(fulfillments as never, broker as never);
    await expect(service.wait({ workRef: "work-1", workerId: "worker-1" })).resolves.toEqual({ kind: "TIMEOUT", reason: "verification_mailbox_timeout:no_related_verification_message" });
  });

  describe("the wait is bound to the context's own reservation (D2)", () => {
    it.each(["KNOWN", "CANDIDATE"] as const)("on the %s route, polls with the context's lifecycle, domain, hosts, freshness and recipient", async (route) => {
      const context = verificationContext({ route, admittedShapes: ["MAGIC_LINK"], reservationLifecycleId: "lifecycle-site-a", domain: "site-a.test", allowedHosts: ["site-a.test"], recipient: "shared@mail.test" });
      const fulfillments = { verificationResourceContext: vi.fn(async () => context) };
      const broker = { restoreMailboxReservation: vi.fn(async () => undefined), waitForVerification: vi.fn(async () => ({ kind: "timeout" as const })) };
      const service = new PlatformFulfillmentEmailVerificationService(fulfillments as never, broker as never);

      await expect(service.wait({ workRef: "work-1", workerId: "worker-1" })).resolves.toEqual({ kind: "TIMEOUT" });
      expect(broker.waitForVerification).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        reservationLifecycleId: "lifecycle-site-a",
        domain: "site-a.test",
        allowedHosts: ["site-a.test"],
        since: context.since,
        recipient: "shared@mail.test",
      }));
    });

    it.each([
      ["no domain", { domain: undefined }],
      ["an empty domain", { domain: " " }],
      ["a domain outside the allowed hosts", { domain: "other.test" }],
      ["no lifecycle", { reservationLifecycleId: undefined }],
    ])("refuses a context with %s as EMAIL_VERIFICATION_RESERVATION_INVALID before polling", async (_label, overrides) => {
      const fulfillments = { verificationResourceContext: vi.fn(async () => verificationContext(overrides)) };
      const broker = { restoreMailboxReservation: vi.fn(async () => undefined), waitForVerification: vi.fn(async () => ({ kind: "timeout" as const })) };
      const service = new PlatformFulfillmentEmailVerificationService(fulfillments as never, broker as never);

      await expect(service.wait({ workRef: "work-1", workerId: "worker-1" })).rejects.toMatchObject({ status: 409, message: "EMAIL_VERIFICATION_RESERVATION_INVALID" });
      expect(broker.waitForVerification).not.toHaveBeenCalled();
    });
  });
  describe("no value leaves the API for a shape the route cannot admit (D6)", () => {
    function serviceFor(context: ReturnType<typeof verificationContext>, artifact: { kind: "otp"; otp: string; artifactId: string } | { kind: "url" | "magic_link"; url: string; artifactId: string }) {
      const fulfillments = { verificationResourceContext: vi.fn(async () => context), recordVerificationArtifactIssued: vi.fn(async () => ({ recorded: true })) };
      const broker = { restoreMailboxReservation: vi.fn(async () => undefined), waitForVerification: vi.fn(async () => artifact) };
      return { fulfillments, broker, service: new PlatformFulfillmentEmailVerificationService(fulfillments as never, broker as never) };
    }

    it("answers VNEXT_CANDIDATE_EMAIL_VERIFICATION_NOT_DECLARED before polling when the route admits no shape", async () => {
      const { fulfillments, broker, service } = serviceFor(verificationContext({ route: "CANDIDATE", admittedShapes: [] }), { kind: "url", url: "https://site.test/verify?token=fixture-token", artifactId: "artifact-1" });
      await expect(service.wait({ workRef: "work-1", workerId: "worker-1" })).rejects.toMatchObject({ status: 409, message: "VNEXT_CANDIDATE_EMAIL_VERIFICATION_NOT_DECLARED" });
      expect(broker.restoreMailboxReservation).not.toHaveBeenCalled();
      expect(broker.waitForVerification).not.toHaveBeenCalled();
      expect(fulfillments.recordVerificationArtifactIssued).not.toHaveBeenCalled();
    });

    it("answers VNEXT_CANDIDATE_EMAIL_VERIFICATION_SHAPE_UNSUPPORTED for a code on a magic-link-only candidate, with no ISSUED event and no value", async () => {
      const { fulfillments, service } = serviceFor(verificationContext({ route: "CANDIDATE", admittedShapes: ["MAGIC_LINK"] }), { kind: "otp", otp: "482913", artifactId: "artifact-otp" });
      const refusal = await service.wait({ workRef: "work-1", workerId: "worker-1" }).then(() => null, (error: unknown) => error);
      expect(refusal).toMatchObject({ status: 409, message: "VNEXT_CANDIDATE_EMAIL_VERIFICATION_SHAPE_UNSUPPORTED" });
      expect(JSON.stringify(refusal)).not.toContain("482913");
      expect(JSON.stringify(refusal)).not.toContain("artifact-otp");
      expect(fulfillments.recordVerificationArtifactIssued).not.toHaveBeenCalled();
    });

    it.each(["url", "magic_link"] as const)("answers SHAPE_UNSUPPORTED for a %s artifact when only OTP is admitted", async (kind) => {
      const { fulfillments, service } = serviceFor(verificationContext({ route: "CANDIDATE", admittedShapes: ["OTP"] }), { kind, url: "https://site.test/verify?token=fixture-token", artifactId: "artifact-link" });
      const refusal = await service.wait({ workRef: "work-1", workerId: "worker-1" }).then(() => null, (error: unknown) => error);
      expect(refusal).toMatchObject({ status: 409, message: "VNEXT_CANDIDATE_EMAIL_VERIFICATION_SHAPE_UNSUPPORTED" });
      expect(JSON.stringify(refusal)).not.toContain("fixture-token");
      expect(fulfillments.recordVerificationArtifactIssued).not.toHaveBeenCalled();
    });

    it("issues a magic link on a candidate that admits it", async () => {
      const { fulfillments, service } = serviceFor(verificationContext({ route: "CANDIDATE", admittedShapes: ["MAGIC_LINK"] }), { kind: "url", url: "https://site.test/verify?token=fixture-token", artifactId: "artifact-link" });
      await expect(service.wait({ workRef: "work-1", workerId: "worker-1" })).resolves.toEqual({ kind: "URL", artifactId: "artifact-link", url: "https://site.test/verify?token=fixture-token", admittedShapes: ["MAGIC_LINK"], route: "CANDIDATE" });
      expect(fulfillments.recordVerificationArtifactIssued).toHaveBeenCalledExactlyOnceWith("work-1", "worker-1", "artifact-link", "URL");
    });

    // Integration fix-up (cross-partition request P4 -> P3): the worker checks the stated admitted shapes before any
    // page action (defence in depth behind the SHAPE_UNSUPPORTED refusal above), so the issued answer states them.
    it.each([
      ["CANDIDATE", ["MAGIC_LINK"], { kind: "url" as const, url: "https://site.test/verify?token=fixture-token", artifactId: "artifact-link" }, "URL"],
      ["KNOWN", ["MAGIC_LINK", "OTP"], { kind: "url" as const, url: "https://site.test/verify?token=fixture-token", artifactId: "artifact-link" }, "URL"],
      ["KNOWN", ["MAGIC_LINK", "OTP"], { kind: "otp" as const, otp: "482913", artifactId: "artifact-otp" }, "OTP"],
      ["CANDIDATE", ["MAGIC_LINK", "OTP"], { kind: "otp" as const, otp: "482913", artifactId: "artifact-otp" }, "OTP"],
    ] as const)("states the %s route's admitted shapes %j on an issued artifact", async (route, admittedShapes, artifact, kind) => {
      const { service } = serviceFor(verificationContext({ route, admittedShapes: [...admittedShapes] }), artifact);
      const issued = await service.wait({ workRef: "work-1", workerId: "worker-1" });
      expect(issued).toMatchObject({ kind, artifactId: artifact.artifactId, admittedShapes: [...admittedShapes] });
      if (issued.kind === "TIMEOUT") throw new Error("unexpected timeout");
      // The statement is a value the worker can parse after JSON transport, and a snapshot the context cannot change.
      expect(JSON.parse(JSON.stringify(issued)).admittedShapes).toEqual([...admittedShapes]);
      expect(Object.isFrozen(issued.admittedShapes)).toBe(true);
    });

    // Wave 5b (LEAD DECISIONS 14, "Route signal (P3R)"): the issued answer states the server's own route, so the
    // worker applies the legacy effect rule only on exactly "KNOWN" and the strict observer everywhere else. The value
    // is the validated context route (durable: attempt.route === "KNOWN" ? "KNOWN" : "CANDIDATE"), never a worker input.
    it.each([
      ["CANDIDATE", ["MAGIC_LINK"], { kind: "url" as const, url: "https://site.test/verify?token=fixture-token", artifactId: "artifact-link" }, "URL"],
      ["CANDIDATE", ["MAGIC_LINK", "OTP"], { kind: "otp" as const, otp: "482913", artifactId: "artifact-otp" }, "OTP"],
      ["KNOWN", ["MAGIC_LINK", "OTP"], { kind: "url" as const, url: "https://site.test/verify?token=fixture-token", artifactId: "artifact-link" }, "URL"],
      ["KNOWN", ["MAGIC_LINK", "OTP"], { kind: "otp" as const, otp: "482913", artifactId: "artifact-otp" }, "OTP"],
    ] as const)("states the %s route itself on an issued artifact (%j admitted)", async (route, admittedShapes, artifact, kind) => {
      const { service } = serviceFor(verificationContext({ route, admittedShapes: [...admittedShapes] }), artifact);
      const issued = await service.wait({ workRef: "work-1", workerId: "worker-1" });
      expect(issued).toMatchObject({ kind, artifactId: artifact.artifactId });
      if (issued.kind === "TIMEOUT") throw new Error("unexpected timeout");
      expect(issued.route).toBe(route);
      // It survives the JSON transport to the worker unchanged, and the frozen answer cannot be re-routed afterwards.
      expect(JSON.parse(JSON.stringify(issued)).route).toBe(route);
      expect(Object.isFrozen(issued)).toBe(true);
    });

    it("states no admitted shapes on a timeout (nothing is issued, so there is nothing to act on)", async () => {
      const fulfillments = { verificationResourceContext: vi.fn(async () => verificationContext({ route: "CANDIDATE", admittedShapes: ["MAGIC_LINK"] })) };
      const broker = { restoreMailboxReservation: vi.fn(async () => undefined), waitForVerification: vi.fn(async () => ({ kind: "timeout" as const })) };
      await expect(new PlatformFulfillmentEmailVerificationService(fulfillments as never, broker as never).wait({ workRef: "work-1", workerId: "worker-1" })).resolves.toEqual({ kind: "TIMEOUT" });
    });

    it.each([
      ["no admitted shapes", { admittedShapes: undefined }],
      ["admitted shapes that are not a list", { admittedShapes: "MAGIC_LINK" }],
      ["an unknown admitted shape", { admittedShapes: ["SMS"] }],
    ])("refuses a context with %s as EMAIL_VERIFICATION_RESERVATION_INVALID before polling", async (_label, overrides) => {
      const { broker, service } = serviceFor(verificationContext(overrides), { kind: "url", url: "https://site.test/verify?token=fixture-token", artifactId: "artifact-link" });
      await expect(service.wait({ workRef: "work-1", workerId: "worker-1" })).rejects.toMatchObject({ status: 409, message: "EMAIL_VERIFICATION_RESERVATION_INVALID" });
      expect(broker.waitForVerification).not.toHaveBeenCalled();
    });
  });
  describe("candidate-route mail rules and deterministic answers", () => {
    function serviceFailingWith(route: "KNOWN" | "CANDIDATE", failure: Error) {
      const fulfillments = { verificationResourceContext: vi.fn(async () => verificationContext({ route, admittedShapes: route === "KNOWN" ? ["MAGIC_LINK", "OTP"] : ["MAGIC_LINK"] })), recordVerificationArtifactIssued: vi.fn() };
      const broker = { restoreMailboxReservation: vi.fn(async () => undefined), waitForVerification: vi.fn(async () => { throw failure; }) };
      return { fulfillments, broker, service: new PlatformFulfillmentEmailVerificationService(fulfillments as never, broker as never) };
    }

    it.each([
      ["KNOWN", false],
      ["CANDIDATE", true],
    ] as const)("asks the broker for the candidate-route rules only on the candidate route (%s)", async (route, strict) => {
      const fulfillments = { verificationResourceContext: vi.fn(async () => verificationContext({ route, admittedShapes: ["MAGIC_LINK"] })) };
      const broker = { restoreMailboxReservation: vi.fn(async () => undefined), waitForVerification: vi.fn(async () => ({ kind: "timeout" as const })) };
      await new PlatformFulfillmentEmailVerificationService(fulfillments as never, broker as never).wait({ workRef: "work-1", workerId: "worker-1" });
      expect(broker.waitForVerification).toHaveBeenCalledWith(expect.objectContaining({ strictCandidateRules: strict }));
    });

    it.each([
      ["production_imap_ambiguous", "EMAIL_VERIFICATION_MAIL_AMBIGUOUS"],
      ["production_imap_unsafe_message", "EMAIL_VERIFICATION_MAIL_REJECTED"],
      ["production_imap_recipient_mismatch", "EMAIL_VERIFICATION_MAIL_REJECTED"],
      ["mailbox_recipient_binding_invalid", "EMAIL_VERIFICATION_MAIL_REJECTED"],
      ["verification_message_stale", "EMAIL_VERIFICATION_MAIL_REJECTED"],
      ["verification_url_invalid", "EMAIL_VERIFICATION_MAIL_REJECTED"],
      ["verification_url_host_invalid", "EMAIL_VERIFICATION_MAIL_REJECTED"],
      ["verification_redirect_invalid", "EMAIL_VERIFICATION_MAIL_REJECTED"],
    ])("answers the candidate route's %s as a deterministic 409 %s, with nothing issued", async (failure, code) => {
      const { fulfillments, service } = serviceFailingWith("CANDIDATE", new Error(failure));
      await expect(service.wait({ workRef: "work-1", workerId: "worker-1" })).rejects.toMatchObject({ status: 409, message: code });
      expect(fulfillments.recordVerificationArtifactIssued).not.toHaveBeenCalled();
    });

    it("keeps transport and IMAP failures on their current path on the candidate route", async () => {
      const transport = new Error("production_imap_secret_unavailable");
      await expect(serviceFailingWith("CANDIDATE", transport).service.wait({ workRef: "work-1", workerId: "worker-1" })).rejects.toBe(transport);
    });

    it.each(["production_imap_ambiguous", "production_imap_unsafe_message", "verification_url_host_invalid"])("keeps today's error path for %s on the KNOWN route (A4)", async (failure) => {
      const error = new Error(failure);
      await expect(serviceFailingWith("KNOWN", error).service.wait({ workRef: "work-1", workerId: "worker-1" })).rejects.toBe(error);
    });

    it.each([
      ["no route", { route: undefined }],
      ["an unknown route", { route: "UNKNOWN" }],
    ])("refuses a context with %s as EMAIL_VERIFICATION_RESERVATION_INVALID before polling", async (_label, overrides) => {
      const fulfillments = { verificationResourceContext: vi.fn(async () => verificationContext(overrides)) };
      const broker = { restoreMailboxReservation: vi.fn(async () => undefined), waitForVerification: vi.fn(async () => ({ kind: "timeout" as const })) };
      await expect(new PlatformFulfillmentEmailVerificationService(fulfillments as never, broker as never).wait({ workRef: "work-1", workerId: "worker-1" })).rejects.toMatchObject({ status: 409, message: "EMAIL_VERIFICATION_RESERVATION_INVALID" });
      expect(broker.waitForVerification).not.toHaveBeenCalled();
    });
  });
  describe("the wait ends with its reservation (lane 96250e3, c45f49f)", () => {
    it("bounds each mail wait by the reservation's remaining validity, and reports its end instead of waiting past it", async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-09-23T10:00:00.000Z"));
      try {
        const context = verificationContext({ since: new Date("2026-09-23T09:50:00.000Z"), reservationUsableUntil: new Date("2026-09-23T10:00:20.000Z") });
        const fulfillments = { verificationResourceContext: vi.fn(async () => context), recordVerificationArtifactIssued: vi.fn() };
        const broker = { restoreMailboxReservation: vi.fn(async () => undefined), waitForVerification: vi.fn(async () => ({ kind: "timeout" as const })) };
        const service = new PlatformFulfillmentEmailVerificationService(fulfillments as never, broker as never);

        await expect(service.wait({ workRef: "work-1", workerId: "worker-1", timeoutMs: 90_000 })).resolves.toEqual({ kind: "TIMEOUT" });
        expect(broker.waitForVerification).toHaveBeenCalledWith(expect.objectContaining({ timeoutMs: 20_000 }));

        // Past the end: no wait at all, and a definite answer rather than a timeout that invites another retry.
        context.reservationUsableUntil = new Date("2026-09-23T10:00:00.000Z");
        await expect(service.wait({ workRef: "work-1", workerId: "worker-1", timeoutMs: 90_000 })).rejects.toMatchObject({ status: 409, message: "EMAIL_VERIFICATION_RESERVATION_ENDED" });
        // Inside the last minimum wait: the IMAP backend refuses a wait under it, so the reservation has ended for waiting.
        context.reservationUsableUntil = new Date(Date.now() + FULFILLMENT_EMAIL_VERIFICATION_MIN_API_WAIT_MS - 1);
        await expect(service.wait({ workRef: "work-1", workerId: "worker-1", timeoutMs: 90_000 })).rejects.toMatchObject({ status: 409, message: "EMAIL_VERIFICATION_RESERVATION_ENDED" });
        context.reservationUsableUntil = new Date(Date.now() + FULFILLMENT_EMAIL_VERIFICATION_MIN_API_WAIT_MS);
        await expect(service.wait({ workRef: "work-1", workerId: "worker-1", timeoutMs: 90_000 })).resolves.toEqual({ kind: "TIMEOUT" });
        expect(broker.waitForVerification).toHaveBeenLastCalledWith(expect.objectContaining({ timeoutMs: FULFILLMENT_EMAIL_VERIFICATION_MIN_API_WAIT_MS }));
        expect(broker.waitForVerification).toHaveBeenCalledTimes(2);
        // An ended reservation is not restored into the broker either.
        expect(broker.restoreMailboxReservation).toHaveBeenCalledTimes(2);
      } finally {
        vi.useRealTimers();
      }
    });

    it.each([
      ["no end", { reservationUsableUntil: undefined }],
      ["an invalid end", { reservationUsableUntil: new Date("not a date") }],
      ["an end that is not a date", { reservationUsableUntil: "2026-09-23T10:00:20.000Z" }],
    ])("refuses a context with %s as EMAIL_VERIFICATION_RESERVATION_INVALID before polling", async (_label, overrides) => {
      const fulfillments = { verificationResourceContext: vi.fn(async () => verificationContext(overrides)) };
      const broker = { restoreMailboxReservation: vi.fn(async () => undefined), waitForVerification: vi.fn(async () => ({ kind: "timeout" as const })) };
      await expect(new PlatformFulfillmentEmailVerificationService(fulfillments as never, broker as never).wait({ workRef: "work-1", workerId: "worker-1" })).rejects.toMatchObject({ status: 409, message: "EMAIL_VERIFICATION_RESERVATION_INVALID" });
      expect(broker.waitForVerification).not.toHaveBeenCalled();
    });
  });
  describe("consume after an API restart (missing case 21)", () => {
    function realBroker(url = "https://site.test/verify?token=fixture-token-restart") {
      const backend: ImapActivationBackend = {
        reserve: vi.fn(async () => { throw new Error("not used"); }),
        waitForVerification: vi.fn(async () => ({ kind: "link" as const, url, recipient: "mail@example.test", receivedAt: new Date("2026-08-17T10:00:05.000Z") })),
        waitForMagicLink: vi.fn(async () => null),
        release: vi.fn(async () => undefined),
        validateRedirect: vi.fn(async () => true),
      };
      return new ProductionMailBroker(backend, async () => ["site.test"]);
    }

    it("tolerates an artifact missing from the restarted process's broker; the database claim still decides single use", async () => {
      const context = verificationContext();
      let claims = 0;
      const fulfillments = {
        verificationResourceContext: vi.fn(async () => context),
        recordVerificationArtifactIssued: vi.fn(async () => ({ recorded: true })),
        claimVerificationArtifact: vi.fn(async () => ({ claimed: ++claims === 1 })),
      };
      const beforeRestart = new PlatformFulfillmentEmailVerificationService(fulfillments as never, realBroker());
      const issued = await beforeRestart.wait({ workRef: "work-1", workerId: "worker-1" });
      if (issued.kind !== "URL") throw new Error("unexpected result");

      const restarted = realBroker();
      const restoreSpy = vi.spyOn(restarted, "restoreVerificationArtifact");
      const afterRestart = new PlatformFulfillmentEmailVerificationService(fulfillments as never, restarted);
      await expect(afterRestart.consume({ workRef: "work-1", workerId: "worker-1", artifactId: issued.artifactId })).resolves.toEqual({ artifactRef: issued.artifactId, consumed: true });
      expect(restoreSpy).not.toHaveBeenCalled();
      expect(fulfillments.claimVerificationArtifact).toHaveBeenCalledExactlyOnceWith("work-1", "worker-1", issued.artifactId);
      // The second consume is decided by the database claim (claimed: false), not by the empty in-process map.
      await afterRestart.consume({ workRef: "work-1", workerId: "worker-1", artifactId: issued.artifactId });
      expect(fulfillments.claimVerificationArtifact).toHaveBeenCalledTimes(2);
    });

    it("still surfaces a genuine in-process reuse and a run-binding failure", async () => {
      const fulfillments = { verificationResourceContext: vi.fn(async () => verificationContext()), claimVerificationArtifact: vi.fn(async () => ({ claimed: true })) };
      for (const failure of ["verification_artifact_reused", "verification_artifact_run_binding_invalid"]) {
        const broker = { restoreVerificationArtifact: vi.fn(), consumeVerificationArtifact: vi.fn(async () => { throw new Error(failure); }) };
        const service = new PlatformFulfillmentEmailVerificationService(fulfillments as never, broker as never);
        await expect(service.consume({ workRef: "work-1", workerId: "worker-1", artifactId: "a".repeat(24) })).rejects.toThrow(failure);
        expect(broker.restoreVerificationArtifact).not.toHaveBeenCalled();
      }
    });
  });
});

// Decision Q8 (read compatibility, served adapter rows): a KNOWN context narrowed by the stored adapter's served
// declaration answers its refusals with the served KNOWN name VNEXT_ADAPTER_EMAIL_VERIFICATION_NOT_PROVEN (a shared
// terminal code), never the candidate codes, at the same points and in the same order as the candidate refusals.
describe("KNOWN narrowed by a stored served declaration (decision Q8)", () => {
  function knownService(admittedShapes: string[], artifact: unknown) {
    const fulfillments = { verificationResourceContext: vi.fn(async () => verificationContext({ route: "KNOWN", admittedShapes })), recordVerificationArtifactIssued: vi.fn(async () => ({ recorded: true })) };
    const broker = { restoreMailboxReservation: vi.fn(async () => undefined), waitForVerification: vi.fn(async () => artifact) };
    return { fulfillments, broker, service: new PlatformFulfillmentEmailVerificationService(fulfillments as never, broker as never) };
  }

  it("answers VNEXT_ADAPTER_EMAIL_VERIFICATION_NOT_PROVEN before any restore or poll when the declaration proved no shape", async () => {
    const { fulfillments, broker, service } = knownService([], { kind: "url", url: "https://site.test/verify?token=fixture-token", artifactId: "artifact-1" });
    await expect(service.wait({ workRef: "work-1", workerId: "worker-1" })).rejects.toMatchObject({ status: 409, message: "VNEXT_ADAPTER_EMAIL_VERIFICATION_NOT_PROVEN" });
    expect(broker.restoreMailboxReservation).not.toHaveBeenCalled();
    expect(broker.waitForVerification).not.toHaveBeenCalled();
    expect(fulfillments.recordVerificationArtifactIssued).not.toHaveBeenCalled();
  });

  it("answers VNEXT_ADAPTER_EMAIL_VERIFICATION_NOT_PROVEN for a code when only the magic link was proven, with no ISSUED event and no value", async () => {
    const { fulfillments, broker, service } = knownService(["MAGIC_LINK"], { kind: "otp", otp: "482913", artifactId: "artifact-otp" });
    const refusal = await service.wait({ workRef: "work-1", workerId: "worker-1" }).then(() => null, (error: unknown) => error);
    expect(refusal).toMatchObject({ status: 409, message: "VNEXT_ADAPTER_EMAIL_VERIFICATION_NOT_PROVEN" });
    expect(JSON.stringify(refusal)).not.toContain("482913");
    expect(JSON.stringify(refusal)).not.toContain("artifact-otp");
    // The wait itself is main's KNOWN wait: bound to the context's reservation, with main's KNOWN classification.
    expect(broker.waitForVerification).toHaveBeenCalledWith(expect.objectContaining({ strictCandidateRules: false, reservationLifecycleId: "lifecycle-1" }));
    expect(fulfillments.recordVerificationArtifactIssued).not.toHaveBeenCalled();
  });

  it.each(["url", "magic_link"] as const)("answers VNEXT_ADAPTER_EMAIL_VERIFICATION_NOT_PROVEN for a %s artifact when only the code was proven", async (kind) => {
    const { fulfillments, service } = knownService(["OTP"], { kind, url: "https://site.test/verify?token=fixture-token", artifactId: "artifact-link" });
    const refusal = await service.wait({ workRef: "work-1", workerId: "worker-1" }).then(() => null, (error: unknown) => error);
    expect(refusal).toMatchObject({ status: 409, message: "VNEXT_ADAPTER_EMAIL_VERIFICATION_NOT_PROVEN" });
    expect(JSON.stringify(refusal)).not.toContain("fixture-token");
    expect(fulfillments.recordVerificationArtifactIssued).not.toHaveBeenCalled();
  });

  it("issues a proven magic link on KNOWN and states the narrowed shapes and the KNOWN route", async () => {
    const { fulfillments, service } = knownService(["MAGIC_LINK"], { kind: "url", url: "https://site.test/verify?token=fixture-token", artifactId: "artifact-link" });
    await expect(service.wait({ workRef: "work-1", workerId: "worker-1" })).resolves.toEqual({ kind: "URL", artifactId: "artifact-link", url: "https://site.test/verify?token=fixture-token", admittedShapes: ["MAGIC_LINK"], route: "KNOWN" });
    expect(fulfillments.recordVerificationArtifactIssued).toHaveBeenCalledExactlyOnceWith("work-1", "worker-1", "artifact-link", "URL");
  });

  it("keeps the candidate codes on the candidate route (unchanged)", async () => {
    const fulfillments = { verificationResourceContext: vi.fn(async () => verificationContext({ route: "CANDIDATE", admittedShapes: [] })) };
    const broker = { restoreMailboxReservation: vi.fn(async () => undefined), waitForVerification: vi.fn() };
    await expect(new PlatformFulfillmentEmailVerificationService(fulfillments as never, broker as never).wait({ workRef: "work-1", workerId: "worker-1" }))
      .rejects.toMatchObject({ status: 409, message: "VNEXT_CANDIDATE_EMAIL_VERIFICATION_NOT_DECLARED" });
  });
});
