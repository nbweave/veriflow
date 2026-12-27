export type HistoricalStrictBackfillDecision =
  | { state: "already_applied" }
  | { state: "requires_live_reverification"; reason: "historical_chain_is_not_live_public_link_verification" }
  | { state: "invalid"; reason: "site_state" | "exact_evidence_chain_missing" };

export function decideHistoricalStrictBackfill(input: {
  status: string | null;
  automationAllowed: boolean;
  hasExplicitMutationPermission: boolean;
  publicLinkClass: string | null;
  hasPublicLinkSourceJob: boolean;
  hasExactHistoricalChain: boolean;
}): HistoricalStrictBackfillDecision {
  if (
    input.status === "active" &&
    input.automationAllowed &&
    input.hasExplicitMutationPermission &&
    input.publicLinkClass === "strict_dofollow" &&
    input.hasPublicLinkSourceJob
  ) {
    return { state: "already_applied" };
  }

  if (
    input.status !== "active" ||
    !input.automationAllowed ||
    !input.hasExplicitMutationPermission ||
    input.publicLinkClass !== null
  ) {
    return { state: "invalid", reason: "site_state" };
  }

  if (!input.hasExactHistoricalChain) {
    return { state: "invalid", reason: "exact_evidence_chain_missing" };
  }

  return {
    state: "requires_live_reverification",
    reason: "historical_chain_is_not_live_public_link_verification"
  };
}
