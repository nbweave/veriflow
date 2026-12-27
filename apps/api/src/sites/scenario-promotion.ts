import { BadRequestException } from "@nestjs/common";
import { Prisma, type Site, type SiteScenario } from "@prisma/client";
import { activeCmsPermissionWhere, cmsCredentialRuntimeFailure, cmsPermissionEvidenceFailure } from "./cms-permission-gate";
import { hasExplicitSiteMutationPermission } from "./site-mutation-permission";
import { internalScenarioMode } from "./internal-scenario-binding";

export async function promotePassedSmokeScenario(
  tx: Prisma.TransactionClient,
  scenario: SiteScenario & { site: Site },
  options: { allowPersistedProfileEvidence?: boolean; allowPersistedPrivateEvidence?: boolean } = {}
) {
  if (internalScenarioMode(scenario.schema)) {
    throw new BadRequestException("Internal probe-only and mapping-only scenarios cannot be promoted or activated");
  }
  if (!hasExplicitSiteMutationPermission(scenario.site)) {
    throw new BadRequestException("Scenario promotion requires current explicit mutation permission");
  }
  const allowPersistedProfileEvidence = options.allowPersistedProfileEvidence ?? options.allowPersistedPrivateEvidence === true;
  if (!allowPersistedProfileEvidence && !["strict_dofollow", "public_nofollow", "non_indexable"].includes(scenario.site.publicLinkClass ?? "")) {
    throw new BadRequestException("Scenario promotion requires verified public placement evidence");
  }
  if (scenario.site.executorType === "cms_api") {
    const [evidence, credential] = await Promise.all([
      tx.sitePermissionEvidence.findFirst({
        where: { siteId: scenario.siteId, ...activeCmsPermissionWhere() },
        orderBy: { createdAt: "desc" }
      }),
      tx.sitePublishingCredential.findFirst({
        where: { siteId: scenario.siteId, status: "active" },
        orderBy: { version: "desc" }
      })
    ]);
    const failure = cmsPermissionEvidenceFailure(evidence, scenario.siteId)
      ?? cmsCredentialRuntimeFailure(credential, scenario.siteId);
    if (failure) throw new BadRequestException(failure);
  }
  const targetSiteStatus = "active" as const;
  await tx.siteScenario.updateMany({
    where: { siteId: scenario.siteId, id: { not: scenario.id }, status: "active" },
    data: { status: "manual_review" }
  });

  const promotedScenario = await tx.siteScenario.update({
    where: { id: scenario.id },
    data: { status: "active" }
  });

  const promotedSite = await tx.site.update({
    where: { id: scenario.siteId },
    data: {
      status: targetSiteStatus,
      automationAllowed: true,
      disabledUntil: null,
      notes: appendSiteNote(scenario.site.notes, `Scenario v${scenario.version} promoted after passed smoke.`)
    }
  });

  if (scenario.site.status !== targetSiteStatus) {
    await tx.siteStatusHistory.create({
      data: {
        siteId: scenario.siteId,
        from: scenario.site.status,
        to: targetSiteStatus,
        reason: `Scenario v${scenario.version} promoted after passed smoke`
      }
    });
  }

  return { site: promotedSite, scenario: promotedScenario };
}

function appendSiteNote(existing: string | null, note: string): string {
  return [existing, note].filter(Boolean).join("\n");
}
