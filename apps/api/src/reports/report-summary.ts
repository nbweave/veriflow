import type { ProjectReportInput, ProjectReportPlacement, ProjectReportSummary } from "./report-workbook";

export function summarizeProjectReport(input: ProjectReportInput): ProjectReportSummary {
  const successfulSites = new Set(input.placements.map((placement) => placement.site.domain));
  const failedSites = new Set(input.errors.map((error) => error.site?.domain).filter((value): value is string => Boolean(value)));
  const fallbackPlainUrlCount = input.placements.filter((placement) => placement.fallbackAction === "plain_url").length;
  const persistedProfileCount = input.placements.filter(isPersistedProfileReportPlacement).length;
  const publicVerifiedCount = input.placements.filter((placement) =>
    !isPersistedProfileReportPlacement(placement) &&
    ["strict_dofollow", "public_nofollow", "non_indexable"].includes(placement.publicLinkClass ?? "")
  ).length;

  return {
    requiredLinks: input.requiredLinks,
    completedLinks: input.placements.length,
    successfulSites: successfulSites.size,
    failedSites: failedSites.size,
    fallbackPlainUrlCount,
    activeTotal: input.placements.length,
    publicVerifiedCount,
    persistedProfileCount,
    failedCount: input.errors.length,
    incomplete: input.placements.length < input.requiredLinks
  };
}

/** Render summary values; worksheet columns and styles belong to the workbook. */
export function projectReportSummaryRows(input: ProjectReportInput, summary: ProjectReportSummary) {
  return [
    { field: "Project number", value: input.number },
    { field: "Target URL", value: input.targetUrl },
    { field: "Required links", value: summary.requiredLinks },
    { field: "Completed links", value: summary.completedLinks },
    { field: "Successful sites", value: summary.successfulSites },
    { field: "Failed sites", value: summary.failedSites },
    { field: "Active total", value: summary.activeTotal },
    { field: "Public verified placements", value: summary.publicVerifiedCount },
    { field: "Persisted profile placements", value: summary.persistedProfileCount },
    { field: "Failed count", value: summary.failedCount },
    { field: "Plain URL fallbacks", value: summary.fallbackPlainUrlCount },
    { field: "Generated at", value: new Date().toISOString() },
    { field: "Incomplete", value: summary.incomplete ? "yes" : "no" }
  ];
}

export function formatReportPublicLinkClass(placement: Pick<ProjectReportPlacement, "publicLinkClass" | "publicLinkReason">) {
  if (isPersistedProfileReportPlacement(placement)) return "none_or_not_public";
  return placement.publicLinkClass ?? "not_verified";
}

function isPersistedProfileReportPlacement(placement: Pick<ProjectReportPlacement, "publicLinkClass" | "publicLinkReason">) {
  return placement.publicLinkReason?.startsWith("placement_persisted_profile_not_publicly_rendered") === true ||
    placement.publicLinkReason?.startsWith("placement_persisted_private_or_not_rendered") === true;
}
