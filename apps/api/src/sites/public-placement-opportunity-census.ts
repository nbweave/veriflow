import { domainToASCII } from "node:url";

export type PublicExampleEvidenceClass =
  | "external_dofollow_observed"
  | "unknown"
  | "challenge"
  | "non_indexable"
  | "nofollow"
  | "dead";

export interface PublicPlacementOpportunityRow {
  url: string;
  finalUrl?: string | null;
  sourceDomains: string[];
  /** Accepts the current quality-report label and the legacy report label. */
  classification: string;
}

export interface PublicPlacementOpportunityFamily {
  contract: string;
  strategy: "requires_live_contract" | "individual_live_contract";
  domains: number;
  probeBacklogDomains: number;
  counts: Record<PublicExampleEvidenceClass, number>;
  samples: string[];
  /** Ranking signal for probing only. It is never a runnable-site score. */
  probeScore: number;
}

const EVIDENCE_CLASSES: PublicExampleEvidenceClass[] = [
  "external_dofollow_observed",
  "unknown",
  "challenge",
  "non_indexable",
  "nofollow",
  "dead"
];
const PROBE_BACKLOG = new Set<PublicExampleEvidenceClass>(["external_dofollow_observed", "unknown", "challenge"]);

/**
 * Inventories historical public-page evidence without claiming that a site is
 * writable, user-controlled or strict-runnable. A route is only a probe seed;
 * family promotion still requires fresh registration/editor/public contracts.
 */
export function summarizePublicPlacementOpportunities(rows: PublicPlacementOpportunityRow[]) {
  const familyDomains = new Map<string, Map<string, Set<PublicExampleEvidenceClass>>>();
  const domainEvidence = new Map<string, Set<PublicExampleEvidenceClass>>();
  let invalidInputRows = 0;
  let aliasMismatchRows = 0;
  let redirectDriftRows = 0;
  let matchedEvidenceRows = 0;

  for (const row of rows) {
    const evidenceClass = decodeEvidenceClass(row.classification);
    const requested = safeHttpUrl(row.url);
    const final = safeHttpUrl(row.finalUrl || row.url);
    if (!evidenceClass || !requested || !final) {
      invalidInputRows += 1;
      continue;
    }
    const requestedContract = classifyPublicPlacementRoute(requested.toString());
    const finalContract = classifyPublicPlacementRoute(final.toString());
    if (requestedContract !== finalContract) {
      redirectDriftRows += 1;
      continue;
    }

    let rowMatched = false;
    for (const rawDomain of row.sourceDomains) {
      const domain = normalizeDomain(rawDomain);
      if (!domain || domain !== normalizeDomain(requested.hostname)) {
        aliasMismatchRows += 1;
        continue;
      }
      rowMatched = true;
      const members = familyDomains.get(requestedContract) ?? new Map<string, Set<PublicExampleEvidenceClass>>();
      const memberEvidence = members.get(domain) ?? new Set<PublicExampleEvidenceClass>();
      memberEvidence.add(evidenceClass);
      members.set(domain, memberEvidence);
      familyDomains.set(requestedContract, members);

      const allEvidence = domainEvidence.get(domain) ?? new Set<PublicExampleEvidenceClass>();
      allEvidence.add(evidenceClass);
      domainEvidence.set(domain, allEvidence);
    }
    if (rowMatched) matchedEvidenceRows += 1;
  }

  const families = [...familyDomains.entries()].map(([contract, members]): PublicPlacementOpportunityFamily => {
    const counts = emptyCounts();
    for (const evidence of members.values()) {
      for (const evidenceClass of evidence) counts[evidenceClass] += 1;
    }
    const probeBacklogDomains = [...members.values()].filter((evidence) => [...evidence].some((value) => PROBE_BACKLOG.has(value))).length;
    const reusableSeed = contract.startsWith("surface_seed:") || contract.startsWith("cohort:");
    return {
      contract,
      strategy: reusableSeed ? "requires_live_contract" : "individual_live_contract",
      domains: members.size,
      probeBacklogDomains,
      counts,
      samples: [...members.keys()].sort().slice(0, 12),
      probeScore: reusableSeed
        ? counts.external_dofollow_observed * 3 + counts.unknown + counts.challenge
        : 0
    };
  }).sort((left, right) => right.probeScore - left.probeScore || right.probeBacklogDomains - left.probeBacklogDomains || left.contract.localeCompare(right.contract));

  return {
    summary: {
      inputRows: rows.length,
      matchedEvidenceRows,
      invalidInputRows,
      aliasMismatchRows,
      redirectDriftRows,
      sameHostSourceDomains: domainEvidence.size,
      probeBacklogDomains: countDomains(domainEvidence, (evidence) => [...evidence].some((value) => PROBE_BACKLOG.has(value))),
      externalDofollowObservedDomains: countDomains(domainEvidence, (evidence) => evidence.has("external_dofollow_observed")),
      unknownDomains: countDomains(domainEvidence, (evidence) => evidence.has("unknown")),
      challengeDomains: countDomains(domainEvidence, (evidence) => evidence.has("challenge")),
      excludedOnlyDomains: countDomains(domainEvidence, (evidence) => [...evidence].every((value) => !PROBE_BACKLOG.has(value))),
      families: families.length
    },
    families
  };
}

export function classifyPublicPlacementRoute(input: string) {
  try {
    const url = new URL(input);
    const path = url.pathname.replace(/\/+$/, "") || "/";
    const lower = path.toLowerCase();
    const segments = lower.split("/").filter(Boolean);
    const file = segments.at(-1) ?? "";
    const mode = url.searchParams.get("mode")?.toLowerCase();
    const mod = url.searchParams.get("mod")?.toLowerCase();
    const action = url.searchParams.get("action")?.toLowerCase();
    const rawRoute = `${url.pathname}${url.search}`.toLowerCase();

    // File/query contracts must precede generic path cohorts.
    if ((file === "profile.php" || file === "memberlist.php") && mode === "viewprofile") {
      return file === "profile.php" ? "surface_seed:phpbb2_profile" : "surface_seed:phpbb3_profile";
    }
    if (file === "index.php" && /(?:[?&;])action=profile(?:[&;]|$)/.test(rawRoute) && /(?:[?&;])u=\d+\b/.test(rawRoute)) {
      return "surface_seed:smf_profile";
    }
    if (file === "member.php" && action === "profile" && /^\d+$/.test(url.searchParams.get("uid") ?? "")) {
      return "surface_seed:mybb_profile";
    }
    if (file === "member.php" && /^\d+$/.test(url.searchParams.get("u") ?? "")) return "surface_seed:vbulletin_profile";
    if ((file === "home.php" && mod === "space") || /\/space-uid-\d+\.html$/.test(lower)) return "surface_seed:discuz_profile";
    if (/^\/u\/[^/]+\/summary$/.test(lower)) return "surface_seed:discourse_profile";
    if (/\/(?:read-blog)(?:\/|$)/.test(lower)) return "surface_seed:read_blog";
    if (/\/(?:forums?\/users|members)\/[^/]+(?:\/|$)/.test(lower)) return "surface_seed:community_member";
    if (/\/(?:user|users|profile|profiles|people|u)\/[^/]+(?:\/|$)/.test(lower)) return "cohort:profile_slug";
    if (/\/(?:author)\/[^/]+(?:\/|$)/.test(lower)) return "cohort:author_profile";
    if (/\/(?:blog|blogs|post|posts|article|articles|diary)\/[^/]+/.test(lower)) return "cohort:content_slug";
    if (/\/(?:forum|forums|topic|topics|thread|threads|discussion|discussions)\/[^/]+/.test(lower)) return "cohort:forum_thread";
    if (/^\/@[^/]+$/.test(lower)) return "cohort:at_profile";
    if (url.search && /(?:user|profile|member|author|uid|userid)=/i.test(url.search)) return "cohort:query_profile";
    if (path === "/") return "individual:root_page";
    if (segments.length === 1) return "individual:root_slug";
    return `individual:other_depth_${Math.min(segments.length, 4)}`;
  } catch {
    return "invalid:url";
  }
}

export function decodeEvidenceClass(input: string): PublicExampleEvidenceClass | null {
  if (input === "strict_capable" || input === "external_dofollow_present") return "external_dofollow_observed";
  return EVIDENCE_CLASSES.includes(input as PublicExampleEvidenceClass) ? input as PublicExampleEvidenceClass : null;
}

function countDomains(
  domains: Map<string, Set<PublicExampleEvidenceClass>>,
  predicate: (evidence: Set<PublicExampleEvidenceClass>) => boolean
) {
  return [...domains.values()].filter(predicate).length;
}

function emptyCounts(): Record<PublicExampleEvidenceClass, number> {
  return {
    external_dofollow_observed: 0,
    unknown: 0,
    challenge: 0,
    non_indexable: 0,
    nofollow: 0,
    dead: 0
  };
}

function safeHttpUrl(input: string) {
  try {
    const url = new URL(input);
    return ["http:", "https:"].includes(url.protocol) && url.hostname ? url : null;
  } catch {
    return null;
  }
}

function normalizeDomain(input: string) {
  const value = domainToASCII(input.trim().toLowerCase().replace(/^www\./, ""));
  return value && /^[a-z0-9.-]+$/.test(value) && !value.startsWith(".") && !value.endsWith(".") ? value : null;
}
