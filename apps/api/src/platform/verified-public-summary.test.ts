import { describe, expect, it } from "vitest";
import { VERIFIED_PUBLIC_ATTEMPT_WHERE, summarizeVerifiedPublicAttempts } from "./verified-public-summary";

describe("verified public overview", () => {
  it("requires public verification, canonical evidence and a project run", () => {
    expect(VERIFIED_PUBLIC_ATTEMPT_WHERE).toMatchObject({
      verifiedPublic: true,
      placementEvidenceId: { not: null },
      conveyor: { projectRunId: { not: null } },
      placementEvidence: { verificationStatus: "verified", sourceLane: "VNEXT" },
    });
  });

  it("counts one domain for repeated placements and deduplicates evidence", () => {
    expect(summarizeVerifiedPublicAttempts([
      { siteId: "site-1", placementEvidenceId: "proof-1", operatorInterventions: 0 },
      { siteId: "site-1", placementEvidenceId: "proof-1", operatorInterventions: 0 },
      { siteId: "site-1", placementEvidenceId: "proof-2", operatorInterventions: 1 },
      { siteId: "site-2", placementEvidenceId: null, operatorInterventions: 0 },
    ])).toEqual({ sites: 1, placements: 2, autonomousSites: 1, humanAssistedSites: 1 });
  });

  it("does not substitute historical successes when there is no public evidence", () => {
    expect(summarizeVerifiedPublicAttempts([])).toEqual({ sites: 0, placements: 0, autonomousSites: 0, humanAssistedSites: 0 });
  });
});
