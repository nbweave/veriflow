import type { SelectedSite, SiteCandidate } from "@veriflow/shared";

export interface ProjectJobPlanInput<
  TTargetLink,
  TProxy extends { id: string },
  TEmail extends { id: string }
> {
  requiredCount: number;
  selectedSites: SelectedSite[];
  targetLinks: TTargetLink[];
  activeProxies: TProxy[];
  availableEmails: TEmail[];
  leasedEmailAccountIds?: string[];
}

export interface PlannedProjectJob<
  TTargetLink,
  TProxy extends { id: string },
  TEmail extends { id: string }
> {
  selected: SelectedSite;
  targetLink: TTargetLink;
  proxyEndpoint: TProxy | undefined;
  emailAccount: TEmail | undefined;
  reserveEmailAccount: boolean;
}

export interface ProjectJobResourceRejection {
  site: SiteCandidate;
  reason: string;
}

export function selectTargetLinksForNextProjectJobs<
  TTargetLink extends { id: string },
  TJob extends { targetLinkId?: string | null }
>(input: {
  requiredLinks: number;
  targetLinks: TTargetLink[];
  reservationJobs: TJob[];
}) {
  if (input.targetLinks.length < input.requiredLinks) return input.targetLinks;
  const reservedTargetLinkIds = new Set(
    input.reservationJobs
      .map((job) => job.targetLinkId)
      .filter((id): id is string => typeof id === "string" && id.length > 0)
  );
  return input.targetLinks.filter((targetLink) => !reservedTargetLinkIds.has(targetLink.id));
}

/**
 * Applies scarce-resource constraints after quality selection while continuing
 * to lower-priority eligible sites. A rejected high-priority candidate must
 * not consume one of the requested placement slots.
 */
export function planProjectJobsForResources<
  TTargetLink,
  TProxy extends { id: string },
  TEmail extends { id: string }
>(input: ProjectJobPlanInput<TTargetLink, TProxy, TEmail>) {
  if (!input.targetLinks.length) throw new Error("Project must have at least one target link");

  const planned: Array<PlannedProjectJob<TTargetLink, TProxy, TEmail>> = [];
  const rejected: ProjectJobResourceRejection[] = [];
  const unavailableEmailIds = new Set(input.leasedEmailAccountIds ?? []);
  const plannedEmailIds = new Set<string>();
  let proxyCursor = 0;

  for (const [index, selected] of input.selectedSites.entries()) {
    if (planned.length >= input.requiredCount) break;
    const targetLink = input.targetLinks[index % input.targetLinks.length];
    const proxyEndpoint = selected.site.requiresProxy ? input.activeProxies[proxyCursor] : undefined;
    if (selected.site.requiresProxy && !proxyEndpoint) {
      rejected.push({ site: selected.site, reason: "proxy_required_unavailable" });
      continue;
    }

    let emailAccount: TEmail | undefined;
    if (selected.site.requiresEmail) {
      const siteAccountEmailAccountId = selected.site.siteAccountCredentialEmailAccountId;
      if (!siteAccountEmailAccountId || !selected.site.siteAccountCredentialId) {
        rejected.push({ site: selected.site, reason: "site_account_credential_missing" });
        continue;
      }
      if (unavailableEmailIds.has(siteAccountEmailAccountId) || plannedEmailIds.has(siteAccountEmailAccountId)) {
        rejected.push({ site: selected.site, reason: "site_account_email_unavailable" });
        continue;
      }
      emailAccount = { id: siteAccountEmailAccountId } as TEmail;
    } else {
      emailAccount = undefined;
    }

    if (selected.site.requiresProxy) proxyCursor += 1;
    if (emailAccount) plannedEmailIds.add(emailAccount.id);
    planned.push({ selected, targetLink, proxyEndpoint, emailAccount, reserveEmailAccount: false });
  }

  return { planned, rejected };
}
