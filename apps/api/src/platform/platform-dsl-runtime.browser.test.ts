import { afterEach, describe, expect, it } from "vitest";
import { PlatformDslRuntime } from "./platform-dsl-runtime";
import { fixtureContract } from "./testing/deterministic-canary-contract";
import { startDeterministicCanaryFixture, type DeterministicCanaryFixture } from "./testing/deterministic-canary-fixture";

describe("deterministic platform canary browser fixture", () => {
  let fixture: DeterministicCanaryFixture | undefined;
  afterEach(async () => fixture?.close());

  it("registers, verifies and clean-logs-in with distinct empty contexts", async () => {
    fixture = await startDeterministicCanaryFixture();
    const contract = fixtureContract(new URL(fixture.baseUrl)); const runtime = new PlatformDslRuntime();
    const registration = await runtime.execute({ contract, flow: contract.flows.register!, values: { email: "canary@fixture.invalid", password: "Fixture!Password123" }, stage: "registration" });
    await runtime.execute({ contract, flow: { actions: [{ type: "goto", url: registration.extracts.verificationUrl }, ...contract.flows.verifyEmail!.actions] }, values: {}, stage: "verification" });
    const login = await runtime.execute({ contract, flow: contract.flows.loginProbe!, values: { email: "canary@fixture.invalid", password: "Fixture!Password123" }, stage: "clean_login" });
    expect(fixture.diagnostics()).toMatchObject({ registrations: 1, verifications: 1, successfulLogins: 1 });
    expect(login.contextId).not.toBe(registration.contextId);
    expect(login.initialCookies).toEqual([]);
  });
});
