import { afterEach, describe, expect, it } from "vitest";
import { DslExecutionError, PlatformDslRuntime } from "./platform-dsl-runtime";
import { fixtureContract } from "./testing/deterministic-canary-contract";
import { startDeterministicCanaryFixture, type DeterministicCanaryFixture } from "./testing/deterministic-canary-fixture";

describe("static login DSL", () => {
  let fixture: DeterministicCanaryFixture | undefined;
  afterEach(async () => fixture?.close());
  it("stops before credentials when the reviewed CAPTCHA selector is visible", async () => {
    fixture = await startDeterministicCanaryFixture(); const runtime = new PlatformDslRuntime(); const contract = fixtureContract(new URL(fixture.baseUrl));
    await expect(runtime.execute({ contract, flow: { actions: [{ type: "goto", url: `${fixture.baseUrl}/login?captcha=1` }, { type: "fill", target: { label: "Email" }, valueFrom: "email" }] }, values: { email: "safe@fixture.invalid" }, stage: "clean_login", stopSelectors: [{ cssFallback: ".captcha" }] })).rejects.toMatchObject({ code: "captcha_required" } satisfies Partial<DslExecutionError>);
    expect(fixture.diagnostics().loginAttempts).toBe(0);
  });
});
