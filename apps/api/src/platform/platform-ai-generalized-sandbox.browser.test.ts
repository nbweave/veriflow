import { afterEach, describe, expect, it } from "vitest";
import { DslExecutionError, PlatformDslRuntime } from "./platform-dsl-runtime";
import { executeGeneralizedFixture, generalizedFixtureDefinition, materializeGeneralizedProposal } from "./platform-ai-generalized-sandbox.service";
import type { SyntheticFixtureProposal } from "./platform-ai-adapter-factory";
import { startGeneralizedFixture, type GeneralizedFixture } from "./testing/generalized-ai-sandbox-fixtures";

describe("generalized AI synthetic sandbox fixtures", () => {
  let fixture: GeneralizedFixture | undefined;
  afterEach(async () => fixture?.close());

  for (const family of ["registration", "magic_link", "placement"] as const) {
    it(`materializes an evidence-backed ${family} proposal and passes only locally`, async () => {
      fixture = await startGeneralizedFixture(family);
      const definition = generalizedFixtureDefinition(family, fixture.baseUrl);
      const proposal = proposalFromEvidence(definition);
      const materialized = materializeGeneralizedProposal(definition, proposal, fixture.baseUrl);
      expect(materialized.valid).toBe(true);

      const timeline: Record<string, unknown>[] = [];
      const output = await executeGeneralizedFixture({ fixture, contract: materialized.contract, flows: materialized.flows, runtime: new PlatformDslRuntime(), timeline, artifactDir: "/tmp/veriflow-artifacts-test/phase4e" });
      expect(timeline.length).toBeGreaterThan(3);
      expect(output.diagnostics).toMatchObject(family === "placement" ? { localVerdict: "live", publicInitialCookieCount: 0 } : { cleanLoginInitialCookieCount: 0 });
      const diagnostics = fixture.diagnostics();
      if (family === "registration") expect(diagnostics).toMatchObject({ registrationCount: 1, successfulLogins: 1 });
      if (family === "magic_link") expect(diagnostics).toMatchObject({ magicRequests: 1, verificationCount: 1, successfulLogins: 1 });
      if (family === "placement") expect(diagnostics).toMatchObject({ placementSubmitCount: 1, publicReads: 1, publicInitialCookieCount: 0 });
    }, 45_000);
  }

  it("rejects unknown evidence and a missing success assertion before a browser is opened", async () => {
    fixture = await startGeneralizedFixture("registration");
    const definition = generalizedFixtureDefinition("registration", fixture.baseUrl);
    const unknown = proposalFromEvidence(definition); unknown.flows[0].actions[0].evidenceHash = "unknown-evidence-hash";
    expect(materializeGeneralizedProposal(definition, unknown, fixture.baseUrl).valid).toBe(false);
    const missingAssertion = proposalFromEvidence(definition); missingAssertion.flows[0].assertionEvidenceHash = "missing-success-evidence";
    expect(materializeGeneralizedProposal(definition, missingAssertion, fixture.baseUrl).valid).toBe(false);
    expect(fixture.diagnostics().registrationCount).toBe(0);
  });

  it("reports changed selectors and a CAPTCHA marker without external navigation", async () => {
    fixture = await startGeneralizedFixture("registration", "changed_selector");
    const definition = generalizedFixtureDefinition("registration", fixture.baseUrl);
    const materialized = materializeGeneralizedProposal(definition, proposalFromEvidence(definition), fixture.baseUrl);
    await expect(new PlatformDslRuntime().execute({ contract: materialized.contract, flow: materialized.flows.registration, values: { email: "synthetic-user@fixture.test", password: "SyntheticPass!42" }, stage: "changed-selector", networkAllowedHosts: ["127.0.0.1"] })).rejects.toThrow(/locator\.fill/);
    await fixture.close(); fixture = await startGeneralizedFixture("registration", "captcha");
    const captchaDefinition = generalizedFixtureDefinition("registration", fixture.baseUrl);
    const captcha = materializeGeneralizedProposal(captchaDefinition, proposalFromEvidence(captchaDefinition), fixture.baseUrl);
    await expect(new PlatformDslRuntime().execute({ contract: captcha.contract, flow: captcha.flows.registration, values: { email: "synthetic-user@fixture.test", password: "SyntheticPass!42" }, stage: "captcha", stopSelectors: [{ testId: "captcha-stop" }], networkAllowedHosts: ["127.0.0.1"] })).rejects.toMatchObject({ code: "captcha_required" });
  }, 30_000);

  it("blocks an external host deterministically", async () => {
    fixture = await startGeneralizedFixture("registration");
    const definition = generalizedFixtureDefinition("registration", fixture.baseUrl);
    const materialized = materializeGeneralizedProposal(definition, proposalFromEvidence(definition), fixture.baseUrl);
    const unsafeFlow = { actions: [{ type: "goto" as const, url: "https://example.com" }] };
    await expect(new PlatformDslRuntime().execute({ contract: materialized.contract, flow: unsafeFlow, values: {}, stage: "external-host", networkAllowedHosts: ["127.0.0.1"] })).rejects.toMatchObject({ code: "host_not_allowed" });
  });

  it("uses magic artifacts once and preserves placement submit idempotency at the fixture surface", async () => {
    fixture = await startGeneralizedFixture("magic_link");
    await fetch(`${fixture.baseUrl}/magic/request`, { method: "POST" });
    const artifact = fixture.verificationUrl(); expect(artifact).toBeTruthy();
    expect((await fetch(artifact!)).status).toBe(200);
    expect((await fetch(artifact!)).status).toBe(400);
    await fixture.close(); fixture = await startGeneralizedFixture("placement");
    const definition = generalizedFixtureDefinition("placement", fixture.baseUrl);
    const materialized = materializeGeneralizedProposal(definition, proposalFromEvidence(definition), fixture.baseUrl);
    const runtime = new PlatformDslRuntime();
    const login = await runtime.execute({ contract: materialized.contract, flow: materialized.flows.clean_login, values: { email: "synthetic-user@fixture.test", password: "SyntheticPass!42" }, stage: "login", networkAllowedHosts: ["127.0.0.1"] });
    await runtime.execute({ contract: materialized.contract, flow: materialized.flows.placement, values: fixtureValues(), storageState: login.storageState, stage: "placement", networkAllowedHosts: ["127.0.0.1"] });
    await runtime.execute({ contract: materialized.contract, flow: materialized.flows.placement, values: fixtureValues(), storageState: login.storageState, stage: "duplicate-placement", networkAllowedHosts: ["127.0.0.1"] });
    expect(fixture.diagnostics()).toMatchObject({ placementSubmitCount: 1, duplicateSubmitCount: 1 });
  }, 45_000);
});

function proposalFromEvidence(definition: ReturnType<typeof generalizedFixtureDefinition>): SyntheticFixtureProposal {
  return {
    confidence: 0.9,
    flows: definition.requiredFlows.map((name) => ({
      name,
      actions: definition.evidence.filter((item) => item.flow === name && item.evidenceClass !== "success").map((item) => ({ type: item.evidenceClass === "entrypoint" ? "goto" as const : item.valueFrom ? "fill" as const : "click" as const, evidenceHash: item.evidenceHash, valueFrom: item.evidenceClass === "target" && item.valueFrom ? item.valueFrom : null })),
      assertionEvidenceHash: definition.evidence.find((item) => item.flow === name && item.evidenceClass === "success")!.evidenceHash
    }))
  };
}
function fixtureValues() { return { email: "synthetic-user@fixture.test", password: "SyntheticPass!42", displayName: "Synthetic profile", website: "https://example.test", description: "Synthetic local description" }; }
