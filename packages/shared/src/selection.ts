import { normalizeDomain } from "./import-validation.js";
import type { ProjectPlacementPolicy, ProjectSelectionInput, RejectedSite, SelectedSite, SiteCandidate, SiteSelectionResult } from "./types.js";

function hasAnchorRequirement(input: ProjectSelectionInput): boolean {
  return input.targetLinks.some((link) => link.linkFormat?.startsWith("anchor_"));
}

function compareSites(a: SiteCandidate, b: SiteCandidate): number {
  const priorityA = a.priority ?? 0;
  const priorityB = b.priority ?? 0;
  if (priorityA !== priorityB) return priorityB - priorityA;
  return a.domain.localeCompare(b.domain);
}

export function selectSitesForProject(input: ProjectSelectionInput): SiteSelectionResult {
  const rejected: RejectedSite[] = [];
  const selected: SelectedSite[] = [];
  const stopDomains = new Set(input.stopDomains.map(normalizeDomain));
  const usedIds = new Set(input.alreadyUsedSiteIds);
  const seenIds = new Set<string>();
  const needsAnchor = hasAnchorRequirement(input);
  const placementPolicy = input.placementPolicy ?? "allow_placement_only";
  const allowPersistedPlacementOnly = input.allowPersistedPlacementOnly ?? false;

  const sortedSites = [...input.sites].sort(compareSites);

  for (const site of sortedSites) {
    if (selected.length >= input.requiredCount) break;

    const normalizedDomain = normalizeDomain(site.domain);
    const candidateCanaryQualityEligible = site.candidateCanaryEligible === true
      && (site.status === "candidate" || site.status === "active")
      && (site.publicLinkClass === "strict_dofollow" || placementPolicy === "allow_placement_only"
        && (site.publicLinkClass === null || site.publicLinkClass === "public_nofollow"));
    if (!isSiteQualityEligibleForPolicy(placementPolicy, site, allowPersistedPlacementOnly) && !candidateCanaryQualityEligible) {
      const statusAllowed = site.status === "active" ||
        (placementPolicy === "allow_placement_only" && site.status === "placement_only") || candidateCanaryQualityEligible;
      const reason = statusAllowed
        ? `public_link_class_${site.publicLinkClass ?? "unverified"}`
        : `site_status_${site.status}`;
      rejected.push({ site, reason });
      continue;
    }

    if (!site.automationAllowed) {
      rejected.push({ site, reason: "automation_not_allowed" });
      continue;
    }

    if (site.disabledUntil && new Date(site.disabledUntil).getTime() > Date.now()) {
      rejected.push({ site, reason: "temporarily_disabled" });
      continue;
    }

    if (site.executorType === "manual") {
      rejected.push({ site, reason: "unsupported_executor" });
      continue;
    }

    if (site.hasActiveScenario === false) {
      rejected.push({ site, reason: "active_scenario_missing" });
      continue;
    }

    if (site.hasPassedSmokeScenario === false) {
      rejected.push({ site, reason: "scenario_smoke_missing" });
      continue;
    }

    if (stopDomains.has(normalizedDomain)) {
      rejected.push({ site, reason: "stop_list" });
      continue;
    }

    if (usedIds.has(site.id) || seenIds.has(site.id)) {
      rejected.push({ site, reason: "already_used_in_project" });
      continue;
    }

    seenIds.add(site.id);

    if (needsAnchor && !site.supportsAnchor) {
      rejected.push({ site, reason: "anchor_not_supported" });
      continue;
    }

    selected.push({ site, fallbackAction: "none" });
  }

  return { selected, rejected };
}

export function isSiteQualityEligibleForPolicy(
  placementPolicy: ProjectPlacementPolicy,
  site: Pick<SiteCandidate, "status" | "publicLinkClass">,
  allowPersistedPlacementOnly = false
): boolean {
  if (site.status === "active" && site.publicLinkClass === "strict_dofollow") return true;
  if (
    placementPolicy === "allow_placement_only" &&
    (site.status === "active" || site.status === "placement_only") &&
    (site.publicLinkClass === "public_nofollow" || site.publicLinkClass === "non_indexable")
  ) {
    return true;
  }
  // A site can already be "active" with publicLinkClass === null when its
  // only evidence is a durably persisted placement that was never publicly
  // verified (e.g. login-only content). The placement itself is the success
  // signal; see PLACEMENT_SUCCESS_POLICY / hasCoherentSitePersistedOrPublicEvidence.
  return allowPersistedPlacementOnly && site.status === "active" && site.publicLinkClass === null;
}
