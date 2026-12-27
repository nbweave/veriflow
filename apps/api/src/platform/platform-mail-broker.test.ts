import { describe, expect, it } from "vitest";
import { FakeMailBroker } from "./platform-mail-broker";

describe("FakeMailBroker", () => {
  it("binds artifacts to a run and permits a single consume", async () => {
    const mail = new FakeMailBroker(); const reservation = await mail.reserveMailbox({ runId: "run-1", siteId: "site-1" });
    const artifactId = mail.publishVerification("run-1", "http://127.0.0.1/verify?token=redacted");
    await expect(mail.waitForVerification({ runId: "run-2", reservationId: reservation.id, timeoutMs: 1 })).rejects.toThrow("binding");
    await mail.consumeVerificationArtifact({ runId: "run-1", artifactId });
    await expect(mail.consumeVerificationArtifact({ runId: "run-1", artifactId })).rejects.toThrow("reused");
  });
});
