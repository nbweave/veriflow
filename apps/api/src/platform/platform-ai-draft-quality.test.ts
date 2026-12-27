import { describe, expect, it } from "vitest";
import { calculateDraftQuality, isLocalFixtureHost, sanitizeReadonlyEnrichment } from "./platform-ai-draft-quality";

const enrichment = () => sanitizeReadonlyEnrichment({ paths: ["/login", "<script>alert(1)</script>"], targets: [{ target: "Email", evidenceSource: "label", evidenceText: "Email", evidenceConfidence: .9 }, { target: "Password", evidenceSource: "label", evidenceText: "Password", evidenceConfidence: .9 }, { target: "hidden", evidenceSource: "label", evidenceText: "secret@example.com", evidenceConfidence: 1 }] }, "fixture.example.test");
describe("AI draft evidence quality", () => {
  it("redacts disallowed enrichment data instead of passing HTML or hidden values", () => {
    const value = enrichment(); expect(value.paths).toEqual(["/login"]); expect(value.targets).toHaveLength(2); expect(JSON.stringify(value)).not.toMatch(/secret@example|script/i);
  });
  it("drops hidden-like targets and email-like observation values", () => {
    const value = sanitizeReadonlyEnrichment({ targets: [{ target: "csrf_token", evidenceSource: "label", evidenceText: "csrf_token", evidenceConfidence: 1 }, { target: "email", evidenceSource: "label", evidenceText: "person@example.com", evidenceConfidence: 1 }] }, "fixture.example.test");
    expect(value.targets).toEqual([]);
  });
  it("removes query and fragment data from page evidence URLs", () => {
    const value = sanitizeReadonlyEnrichment({ targets: [{ target: "Email", evidenceSource: "label", evidenceText: "Email", evidenceConfidence: 1, pageUrl: "https://fixture.example.test/login?token=must-not-leak#fragment", evidenceHash: "hash" }] }, "fixture.example.test");
    expect(value.targets[0]?.pageUrl).toBe("https://fixture.example.test/login");
    expect(JSON.stringify(value)).not.toContain("must-not-leak");
  });
  it("rejects a selector without observed evidence deterministically", () => {
    const quality = calculateDraftQuality({ modelConfidence: .99, schemaValid: true, securityValid: true, actions: [{ type: "fill", target: { cssFallback: "#invented" }, valueFrom: "email" }], enrichment: enrichment(), humanGates: [] });
    expect(quality).toMatchObject({ evidenceCoverage: 0, finalConfidence: 0, inventedSelectors: ["#invented"] });
  });
  it("accepts an observed semantic target but a hard gate blocks confidence", () => {
    const action = { type: "fill" as const, target: { label: "Email" }, valueFrom: "email" as const };
    expect(calculateDraftQuality({ modelConfidence: .8, schemaValid: true, securityValid: true, actions: [action], enrichment: enrichment(), humanGates: [] }).evidenceCoverage).toBe(1);
    expect(calculateDraftQuality({ modelConfidence: .8, schemaValid: true, securityValid: true, actions: [action], enrichment: enrichment(), humanGates: ["captcha"] }).finalConfidence).toBe(0);
  });
  it("measures entrypoint and assertion coverage without treating an unobserved path as ready", () => {
    const action = { type: "assert" as const, assertion: { kind: "visible_text" as const, value: "Email" } };
    const quality = calculateDraftQuality({ modelConfidence: .8, schemaValid: true, securityValid: true, actions: [action], enrichment: enrichment(), humanGates: [], entrypoints: ["https://fixture.example.test/login"] });
    expect(quality).toMatchObject({ entrypointCoverage: 1, targetCoverage: 0, assertionCoverage: 1, inventedSelectorCount: 0 });
  });
  it("allows only local fixture hosts for sandbox", () => { expect(isLocalFixtureHost("127.0.0.1")).toBe(true); expect(isLocalFixtureHost("fixture.example.test")).toBe(true); expect(isLocalFixtureHost("production.example")).toBe(false); });
});
