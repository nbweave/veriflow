import { createHash } from "node:crypto";
import { normalizeDomain } from "@veriflow/shared";
import type { PrismaService } from "../prisma/prisma.service";
import { resolveProjectAccountCapability } from "./project-account-capability";

type AccountSite = Parameters<typeof resolveProjectAccountCapability>[0];

/** Missing navigation evidence is recoverable through anonymous research;
 * missing secrets or ambiguous confirmed accounts are not. */
export function needsProjectLoginEvidence(site: AccountSite) {
  if (resolveProjectAccountCapability(site).state !== "blocked" || site.loginEntrypointEvidence?.length) return false;
  const confirmed = (site.accountCredentials ?? []).filter((item) => item.status !== "invalid" && (item.status === "confirmed" || item.confirmedAt));
  if (confirmed.length !== 1) return false;
  const credential = confirmed[0]!;
  return credential.status === "confirmed" && Boolean(credential.confirmedAt && credential.secretRef
    && credential.emailAccount?.secretRef && ["available", "reserved", "used"].includes(credential.emailAccount.status));
}

/** The single confirmed account whose login entrypoint research would make it
 * usable, or null when the site does not await login research. */
export function projectLoginResearchCredentialId(site: AccountSite) {
  if (!needsProjectLoginEvidence(site)) return null;
  return (site.accountCredentials ?? []).find((item) => item.status !== "invalid" && (item.status === "confirmed" || item.confirmedAt))?.id ?? null;
}

export function observedProjectLogin(domain: string, observation: { id: string; sourceUrl: string; contentHash: string; observedAt: Date; blockedReason: string | null; observedEntrypoints: unknown; forms?: unknown }, now = new Date()) {
  if (observation.blockedReason || !/^[a-f0-9]{64}$/u.test(observation.contentHash)
    || !Number.isFinite(observation.observedAt.getTime())
    || now.getTime() - observation.observedAt.getTime() > 24 * 60 * 60_000 || observation.observedAt.getTime() > now.getTime() + 60_000) return null;
  const safe = (value: string) => {
    try {
      const url = new URL(value);
      return url.protocol === "https:" && !url.username && !url.password && !url.port && !url.search && !url.hash
        && normalizeDomain(url.hostname) === normalizeDomain(domain) && url.pathname.length <= 512 ? url : null;
    } catch { return null; }
  };
  const source = safe(observation.sourceUrl);
  if (!source || !observation.observedEntrypoints || typeof observation.observedEntrypoints !== "object" || Array.isArray(observation.observedEntrypoints)) return null;
  const raw = (observation.observedEntrypoints as Record<string, unknown>).login;
  for (const candidate of Array.isArray(raw) ? raw : [raw]) {
    // HTTP enrichment may store a form's POST action as the entrypoint.
    // Open its observed page instead of navigating to the submission endpoint.
    const form = (Array.isArray(observation.forms) ? observation.forms : []).find((value) => value
      && typeof value === "object" && value.semanticType === "LOGIN" && value.action === candidate);
    const targetValue = form ? form.pageUrl : candidate;
    const target = typeof targetValue === "string" ? safe(targetValue) : null;
    if (!target) continue;
    const evidenceHash = createHash("sha256").update(JSON.stringify({ revision: "project-observed-login/v1", domain, sourceId: observation.id, sourceHash: observation.contentHash, target: target.href })).digest("hex");
    return { kind: "LOGIN_ENTRYPOINT_LINK" as const, sourceUrl: source.href, targetUrl: target.href,
      normalizedHost: target.hostname, normalizedPath: target.pathname, sanitizedLabel: "Observed login entrypoint",
      evidenceHash, extractionVersion: "project-observed-login/v1", observedAt: observation.observedAt };
  }
  return null;
}

export async function recoverProjectLoginEvidence(prisma: PrismaService, site: AccountSite & { id: string }) {
  if (!needsProjectLoginEvidence(site)) return false;
  const observations = await prisma.anonymousSiteEnrichment.findMany({
    where: { siteId: site.id, blockedReason: null, observedAt: { gte: new Date(Date.now() - 24 * 60 * 60_000) } },
    orderBy: { observedAt: "desc" }, take: 5,
    select: { id: true, sourceUrl: true, contentHash: true, observedAt: true, blockedReason: true, observedEntrypoints: true, forms: true },
  });
  for (const observation of observations) {
    const evidence = observedProjectLogin(site.domain, observation);
    if (!evidence) continue;
    await prisma.loginEntrypointEvidence.createMany({ data: [{ siteId: site.id, ...evidence }], skipDuplicates: true });
    return true;
  }
  return false;
}
