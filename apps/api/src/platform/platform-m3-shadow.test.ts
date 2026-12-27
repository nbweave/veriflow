import { describe, expect, it } from "vitest";
import { assertShadow100Accepted, freezeShadow100Manifest } from "./platform-m3-shadow";

describe("M3 immutable shadow100", () => {
  it("freezes exactly 100 unique sites using the signed stratum ceilings", () => {
    const manifest = freezeShadow100Manifest(Array.from({ length: 130 }, (_, index) => candidate(index)));
    expect(manifest).toMatchObject({ schemaVersion: "vnext-shadow100/v1", count: 100, allowedEffects: "READONLY", concurrency: 1, manifestHash: expect.stringMatching(/^[a-f0-9]{64}$/u) });
    expect(new Set(manifest.entries.map((entry) => entry.domain))).toHaveLength(100);
    expect(manifest.entries.filter((entry) => entry.stratum === "EXACT")).toHaveLength(6);
    expect(manifest.entries.filter((entry) => entry.stratum === "CREDENTIAL").length).toBeLessThanOrEqual(18);
    expect(manifest.entries.filter((entry) => entry.stratum === "LEGACY_PUBLIC").length).toBeLessThanOrEqual(29);
    expect(Object.isFrozen(manifest)).toBe(true);
  });

  it("does not silently replace a duplicate or malformed candidate", () => {
    const candidates = Array.from({ length: 99 }, (_, index) => candidate(index));
    candidates.push({ ...candidate(0), siteId: "duplicate" });
    expect(() => freezeShadow100Manifest(candidates)).toThrow("SHADOW100_CANDIDATE_SUPPLY_INSUFFICIENT");
  });

  it("opens L0 only for the exact 100/100 zero-effect acceptance vector", () => {
    const accepted = { accepted: 100, terminal: 100, externalMutations: 0, credentialReads: 0, mailboxReservations: 0, duplicateWork: 0, criticalSafetyDivergence: 0, unclassifiedDivergence: 0, secretIncidents: 0, budgetOverrun: 0 };
    expect(assertShadow100Accepted(accepted)).toEqual({ accepted: true, decision: "LIVE_L0_ALLOWED" });
    expect(() => assertShadow100Accepted({ ...accepted, terminal: 99 })).toThrow("SHADOW100_NOT_TERMINAL");
    expect(() => assertShadow100Accepted({ ...accepted, credentialReads: 1 })).toThrow("SHADOW100_CREDENTIAL_READS");
  });
});

function candidate(index: number) {
  const domain = `site-${String(index).padStart(3, "0")}.example.test`;
  return {
    siteId: `site-${index}`,
    domain,
    canonicalOrigin: `https://${domain}`,
    exactCertifiedBinding: index < 8,
    confirmedCredentialWithLoginHint: index >= 5 && index < 30,
    legacyVerifiedPublic: index >= 20 && index < 60,
    diagnosticClass: "UNKNOWN" as const,
  };
}
