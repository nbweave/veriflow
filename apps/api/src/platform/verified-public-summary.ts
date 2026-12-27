import type { Prisma } from "@prisma/client";

/** Shared by the overview and site laboratory: only evidenced project results. */
export const VERIFIED_PUBLIC_ATTEMPT_WHERE = {
  siteId: { not: null },
  verifiedPublic: true,
  placementEvidenceId: { not: null },
  conveyor: { projectRunId: { not: null } },
  placementEvidence: { verificationStatus: "verified", sourceLane: "VNEXT" },
} satisfies Prisma.PlacementConveyorAttemptWhereInput;

export function summarizeVerifiedPublicAttempts(rows: Array<{
  siteId: string | null;
  placementEvidenceId: string | null;
  operatorInterventions: number;
}>) {
  const valid = rows.filter((row) => row.siteId && row.placementEvidenceId);
  return {
    sites: new Set(valid.map((row) => row.siteId)).size,
    placements: new Set(valid.map((row) => row.placementEvidenceId)).size,
    autonomousSites: new Set(valid.filter((row) => row.operatorInterventions === 0).map((row) => row.siteId)).size,
    humanAssistedSites: new Set(valid.filter((row) => row.operatorInterventions > 0).map((row) => row.siteId)).size,
  };
}
