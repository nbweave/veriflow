import { sanitizeReportText } from "../common/redaction";
import type { ProjectReportInput } from "./report-workbook";
import { formatReportPublicLinkClass } from "./report-summary";

/** Prepare cell values without changing caller-owned records or selection policy. */
export function prepareProjectReportRows(input: ProjectReportInput) {
  // The producer already resolves ties. Stable sorting preserves that order.
  const placementsSorted = [...input.placements].sort((left, right) => left.placedAt.getTime() - right.placedAt.getTime());
  return {
    placements: placementsSorted.map((placement) => ({
      placedAt: placement.placedAt,
      profileUrl: placement.placedUrl,
      placedUrl: placement.targetUrl ?? input.targetUrl,
      anchor: placement.anchor || placement.targetUrl || input.targetUrl
    })),
    successfulSites: placementsSorted.map((placement) => ({
      project: input.number,
      site: placement.site.domain,
      profileUrl: placement.profileUrl ?? "",
      placedUrl: placement.placedUrl,
      // Preserve the detail sheet's nullish fallback, distinct from Лист1.
      anchor: placement.anchor ?? placement.targetUrl ?? input.targetUrl,
      fallback: placement.fallbackAction,
      publicLinkClass: formatReportPublicLinkClass(placement),
      publicLinkReason: placement.publicLinkReason ?? "",
      placedAt: placement.placedAt.toISOString()
    })),
    // ReportsService merges and sorts the two error sources. Do not re-sort ties.
    unsuccessfulSites: input.errors.map((error) => ({
      project: input.number,
      site: error.site?.domain ?? "",
      stage: error.stage,
      message: sanitizeReportText(error.message),
      type: error.type,
      createdAt: error.createdAt.toISOString()
    }))
  };
}
