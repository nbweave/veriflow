export interface CandidateStatsRow {
  candidate: { status: string };
  route: { route: string };
}

export function buildCandidateStats(rows: CandidateStatsRow[]) {
  const isPromoted = ({ candidate, route }: CandidateStatsRow) =>
    candidate.status === "promoted" || route.route === "active_candidate";

  return {
    total: rows.length,
    pending: rows.filter((row) => !isPromoted(row)).length,
    promoted: rows.filter(isPromoted).length,
    testReady: rows.filter(({ route }) => route.route === "test_ready").length,
    manualReview: rows.filter(({ candidate, route }) => candidate.status === "manual_review" || route.route === "manual_retry").length,
    captcha: rows.filter(({ route }) => route.route === "captcha_review").length
  };
}
