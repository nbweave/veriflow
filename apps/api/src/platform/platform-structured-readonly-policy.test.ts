import { describe, expect, it } from "vitest";
import { structuredReadonlyAdmissionBlocker } from "./platform-structured-readonly-policy";

describe("structured read-only policy", () => {
  const allowed = {
    domain: "example.test",
    url: "https://example.test",
    status: "candidate",
    requiresCaptcha: false,
    requiresProxy: false,
    disabledUntil: null,
    humanGateProvenance: [],
    anonymousEnrichments: []
  };

  it("cannot derive authority from free-form prose", () => {
    const withContradictoryNotes = {
      ...allowed,
      notes: "no robots deny-all; automation not prohibited; terms did not forbid automated browsing; deny prohibited forbid"
    };

    expect(structuredReadonlyAdmissionBlocker(withContradictoryNotes)).toBeNull();
  });

  it("keeps a human marker as research evidence rather than an admission stop", () => {
    const prohibited = {
      ...allowed,
      notes: "automation allowed",
      humanGateProvenance: [{ verificationLevel: "CONFIRMED", blocksObservation: true }]
    };

    expect(structuredReadonlyAdmissionBlocker(prohibited)).toBeNull();
  });

  it("keeps robots observations as evidence rather than rejecting the domain", () => {
    expect(structuredReadonlyAdmissionBlocker({
      ...allowed,
      anonymousEnrichments: [{ blockedReason: "robots_blocked" }]
    })).toBeNull();
  });

  it.each([
    [null, { status: "broken" }],
    ["PUBLIC_HTTPS_DOMAIN_REQUIRED", { url: "http://example.test" }]
  ])("keeps only public URL validation as a typed read-only boundary", (expected, override) => {
    expect(structuredReadonlyAdmissionBlocker({ ...allowed, ...override })).toBe(expected);
  });

  it.each([{ requiresCaptcha: true }, { requiresProxy: true }, { requiresCaptcha: true, requiresProxy: true }])(
    "routes CAPTCHA/proxy requirements as execution capabilities",
    (override) => expect(structuredReadonlyAdmissionBlocker({ ...allowed, ...override })).toBeNull()
  );
});
