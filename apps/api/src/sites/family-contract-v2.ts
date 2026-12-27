import { createHash } from "node:crypto";
import { domainToASCII } from "node:url";
import { buildRegistrationProbeSchemaFromAnalysis } from "./registration-probe";
import { classifyPublicPlacementRoute } from "./public-placement-opportunity-census";
import { exactForumPublicProfileGate } from "./forum-public-profile-preflight";
import { readPlacementSuccessPolicy } from "./placement-success-policy";
import type { CandidatePublicExampleLiveEvidence } from "./site-candidate-public-example-preflight";

const FIELD_ROLES = ["email", "password", "passwordConfirmation", "username", "description", "link"] as const;
const VOLATILE_QUERY_KEYS = /^(?:sid|session|sessionid|token|csrf|nonce|cache|timestamp|utm_.+)$/i;

export interface ReadOnlyFamilyContractV2 {
  version: 2;
  normalizationVersion: 1;
  observedAt: string;
  evidenceSource: "anonymous_read_only";
  scope: { domain: string; origin: string; historicalSameSiteExamples: number };
  platform: { id: string; exactRegistrationAdapter: string | null };
  registration: {
    mode: string | null;
    route: string | null;
    fields: Array<{ role: string; selector: string; required: boolean }>;
    requiredControls: string[];
    submitSelector: string | null;
    formEvidence: string[];
    captcha: "present" | "bot_challenge" | "not_observed";
    emailConfirmation: string;
  };
  historicalSurfaceHints: string[];
  livePublicSurfaceContracts: string[];
  structuralHash: string | null;
  executionHash: null;
  groupingEligible: boolean;
  canaryReady: false;
  blockers: string[];
}

export interface ReadOnlyFamilyContractGroup {
  structuralHash: string;
  platform: string;
  exactRegistrationAdapter: string | null;
  domains: number;
  samples: string[];
  livePublicSurfaceContracts: string[];
}

export function deriveReadOnlyFamilyContractV2(input: {
  domain: string;
  candidateUrl: string;
  liveAnalysis: unknown;
  historicalAnalysis?: unknown;
  livePublicEvidence?: CandidatePublicExampleLiveEvidence[];
  observedAt: string;
}): ReadOnlyFamilyContractV2 {
  const domain = normalizeDomain(input.domain) ?? "invalid";
  const candidateUrl = safeHttpUrl(input.candidateUrl);
  const analysis = record(input.liveAnalysis) ?? {};
  const registrationMap = record(analysis.registrationMap) ?? {};
  const capabilities = record(analysis.capabilities) ?? {};
  const fieldsRecord = record(registrationMap.fields) ?? {};
  const fields = FIELD_ROLES.flatMap((role) => {
    const field = record(fieldsRecord[role]);
    const selector = field?.source === "detected" ? canonicalExactSelector(stringValue(field.selector)) : null;
    return selector ? [{ role, selector, required: field?.required === true }] : [];
  });
  const submit = record(registrationMap.submit);
  const submitSelector = canonicalExactSelector(stringValue(submit?.selector));
  const requiredControls = array(registrationMap.requiredCheckboxes)
    .flatMap((entry) => canonicalExactSelector(stringValue(record(entry)?.selector)) ?? [])
    .sort();
  const registrationUrl = safeHttpUrlWithBase(stringValue(registrationMap.registrationUrl), candidateUrl);
  const registrationRoute = registrationUrl ? normalizeRoute(registrationUrl.toString(), candidateUrl) : null;
  const registrationSameSite = Boolean(registrationUrl && candidateUrl && sameEffectiveOrigin(registrationUrl, candidateUrl));
  const formEvidenceResults = array(submit?.evidence)
    .map((entry) => normalizeFormEvidence(stringValue(entry), registrationUrl ?? candidateUrl, candidateUrl))
    .filter((entry): entry is NonNullable<typeof entry> => Boolean(entry));
  const formEvidence = formEvidenceResults.flatMap((entry) => entry.value ?? []).sort();
  const crossSiteFormAction = formEvidenceResults.some((entry) => entry.crossSiteAction);
  const historicalSurfaceHints = collectSameSitePublicSurfaceHints(
    input.historicalAnalysis ?? input.liveAnalysis,
    domain
  );
  const exactRegistrationAdapter = readRegistrationAdapter(input.liveAnalysis);
  // The adapter is execution evidence; the observed platform only makes the
  // read-only report explain why a known family is not ready yet. It never
  // manufactures an adapter or changes the registration path.
  const observedPlatform = platformFromObservedEvidence(analysis, candidateUrl);
  const platformId = observedPlatform ?? platformFromAdapter(exactRegistrationAdapter) ?? "generic_form_contract";
  const livePublicSurfaceContracts = collectFreshPublicSurfaceContracts(
    input.livePublicEvidence ?? [],
    domain,
    input.observedAt,
    exactRegistrationAdapter,
    candidateUrl
  );
  const observedAt = new Date(input.observedAt);
  const exactForumPublicProfile = exactForumPublicProfileGate(analysis, exactRegistrationAdapter, {
    allowPersistedOnly: readPlacementSuccessPolicy() === "persisted",
    ...(!Number.isNaN(observedAt.getTime()) ? { now: observedAt } : {})
  });
  const captcha = capabilities.botChallengeDetected === true
    ? "bot_challenge"
    : capabilities.captchaDetected === true ? "present" : "not_observed";
  const emailConfirmation = stringValue(record(record(registrationMap.postRegistration)?.emailConfirmation)?.status) ?? "unknown";

  const blockers: string[] = [];
  const candidateDomainMatchesUrl = Boolean(candidateUrl && normalizeDomain(candidateUrl.hostname) === domain);
  const fetchedUrl = safeHttpUrl(stringValue(analysis.fetchedUrl) ?? "");
  const entryUrl = safeHttpUrlWithBase(stringValue(registrationMap.entryUrl), candidateUrl);
  const liveOriginMatches = candidateDomainMatchesUrl && Boolean(candidateUrl && fetchedUrl && sameEffectiveOrigin(fetchedUrl, candidateUrl)) &&
    Boolean(!entryUrl || candidateUrl && sameEffectiveOrigin(entryUrl, candidateUrl));
  if (!liveOriginMatches) blockers.push("live_origin_mismatch");
  const httpStatus = numberValue(analysis.httpStatus);
  if (!httpStatus || httpStatus < 200 || httpStatus >= 400) blockers.push("fresh_live_http_unconfirmed");
  if (capabilities.registrationFormDetected !== true && registrationMap.mode !== "direct_submission") blockers.push("registration_form_unconfirmed");
  if (!registrationRoute) blockers.push("registration_route_unconfirmed");
  if (registrationRoute && !registrationSameSite) blockers.push("registration_route_cross_site");
  if (crossSiteFormAction) blockers.push("form_action_cross_site");
  if (fields.length === 0) blockers.push("detected_fields_missing");
  if (!submitSelector || formEvidence.length === 0) blockers.push("exact_form_submit_contract_missing");
  if (!isReusablePlatformAdapter(exactRegistrationAdapter)) {
    blockers.push(observedPlatform
      ? `exact_${observedPlatform}_registration_adapter_unavailable`
      : "reusable_platform_adapter_missing");
  }
  if (captcha === "bot_challenge") blockers.push("bot_challenge_present");
  if (capabilities.publicPostingUnavailableDetected === true) blockers.push("public_posting_unavailable");
  if (livePublicSurfaceContracts.length === 0) blockers.push("fresh_public_surface_contract_missing");
  if (exactForumPublicProfile.required && !exactForumPublicProfile.ready) {
    blockers.push(`fresh_${exactForumPublicProfile.family}_public_profile_unconfirmed`);
  }
  // Anonymous intake intentionally cannot prove these execution requirements.
  blockers.push("authenticated_editor_unmapped", "public_target_link_unverified");

  const groupingBlockers = new Set([
    "fresh_live_http_unconfirmed",
    "live_origin_mismatch",
    "registration_form_unconfirmed",
    "registration_route_unconfirmed",
    "registration_route_cross_site",
    "form_action_cross_site",
    "detected_fields_missing",
    "exact_form_submit_contract_missing",
    "reusable_platform_adapter_missing",
    "exact_wordpress_registration_adapter_unavailable",
    "exact_wordpress_buddypress_registration_adapter_unavailable",
    "exact_discourse_registration_adapter_unavailable",
    "exact_nodebb_registration_adapter_unavailable",
    "exact_elgg_registration_adapter_unavailable",
    "exact_xenforo_registration_adapter_unavailable",
    "exact_datalife_engine_registration_adapter_unavailable",
    "exact_phpbb_registration_adapter_unavailable",
    "exact_smf_registration_adapter_unavailable",
    "exact_mybb_registration_adapter_unavailable",
    "exact_discuz_registration_adapter_unavailable",
    "fresh_phpbb3_public_profile_unconfirmed",
    "fresh_smf_public_profile_unconfirmed",
    "fresh_mybb_public_profile_unconfirmed",
    "fresh_discuz_public_profile_unconfirmed",
    "fresh_nodebb_public_profile_unconfirmed",
    "bot_challenge_present",
    "public_posting_unavailable",
    "fresh_public_surface_contract_missing"
  ]);
  const groupingEligible = !blockers.some((blocker) => groupingBlockers.has(blocker));
  const structuralPayload = groupingEligible ? {
    version: 2,
    normalizationVersion: 1,
    platform: platformId,
    exactRegistrationAdapter,
    registration: {
      mode: stringValue(registrationMap.mode),
      route: registrationRoute,
      fields,
      requiredControls,
      submitSelector,
      formEvidence,
      captcha,
      emailConfirmation
    },
    livePublicSurfaceContracts
  } : null;

  return {
    version: 2,
    normalizationVersion: 1,
    observedAt: input.observedAt,
    evidenceSource: "anonymous_read_only",
    scope: {
      domain,
      origin: candidateUrl?.origin ?? "invalid",
      historicalSameSiteExamples: historicalSurfaceHints.length
    },
    platform: { id: platformId, exactRegistrationAdapter },
    registration: {
      mode: stringValue(registrationMap.mode),
      route: registrationRoute,
      fields,
      requiredControls,
      submitSelector,
      formEvidence,
      captcha,
      emailConfirmation
    },
    historicalSurfaceHints,
    livePublicSurfaceContracts,
    structuralHash: structuralPayload ? sha256(stableJson(structuralPayload)) : null,
    executionHash: null,
    groupingEligible,
    canaryReady: false,
    blockers: [...new Set(blockers)]
  };
}

export function summarizeReadOnlyFamilyContracts(contracts: ReadOnlyFamilyContractV2[]) {
  const groups = new Map<string, ReadOnlyFamilyContractV2[]>();
  for (const contract of contracts) {
    if (!contract.groupingEligible || !contract.structuralHash) continue;
    const members = groups.get(contract.structuralHash) ?? [];
    members.push(contract);
    groups.set(contract.structuralHash, members);
  }
  const families = [...groups.entries()].map(([structuralHash, members]): ReadOnlyFamilyContractGroup => ({
    structuralHash,
    platform: members[0].platform.id,
    exactRegistrationAdapter: members[0].platform.exactRegistrationAdapter,
    domains: new Set(members.map((member) => member.scope.domain)).size,
    samples: [...new Set(members.map((member) => member.scope.domain))].sort().slice(0, 12),
    livePublicSurfaceContracts: [...new Set(members.flatMap((member) => member.livePublicSurfaceContracts))].sort()
  })).sort((left, right) => right.domains - left.domains || left.structuralHash.localeCompare(right.structuralHash));
  const multiDomainHashes = new Set(families.filter((family) => family.domains >= 2).map((family) => family.structuralHash));

  return {
    contracts: contracts.length,
    groupingEligibleDomains: new Set(contracts.filter((contract) => contract.groupingEligible).map((contract) => contract.scope.domain)).size,
    candidateFamilies: families.length,
    multiDomainCandidateFamilies: families.filter((family) => family.domains >= 2).length,
    multiDomainCandidateFamilyDomains: new Set(contracts
      .filter((contract) => contract.structuralHash && multiDomainHashes.has(contract.structuralHash))
      .map((contract) => contract.scope.domain)).size,
    canaryReadyDomains: 0,
    runnableDomainsAdded: 0,
    families
  };
}

function readRegistrationAdapter(analysis: unknown) {
  const extendedKind = stringValue(record(record(record(analysis)?.registrationMap)?.extendedRegistration)?.kind);
  if (extendedKind === "wowonder_extended_v1") return "wowonder_extended_registration_v1";
  try {
    return stringValue(record(buildRegistrationProbeSchemaFromAnalysis(analysis))?.registrationAdapter);
  } catch {
    return null;
  }
}

function isReusablePlatformAdapter(adapter: string | null) {
  return Boolean(adapter && [
    "wowonder_",
    "discuz_",
    "discourse_",
    "nodebb_",
    "elgg_",
    "wordpress_",
    "dle_",
    "phpbb3_",
    "phpbb2_",
    "smf_",
    "mybb_",
    "socialportala_socialengine_",
    "notesportala_"
  ].some((prefix) => adapter.startsWith(prefix)));
}

function platformFromAdapter(adapter: string | null) {
  if (!adapter) return null;
  if (adapter.startsWith("wowonder_")) return "wowonder";
  if (adapter.startsWith("discuz_")) return "discuz";
  if (adapter.startsWith("discourse_")) return "discourse";
  if (adapter.startsWith("nodebb_")) return "nodebb";
  if (adapter.startsWith("elgg_")) return "elgg";
  if (adapter.startsWith("wordpress_buddypress_")) return "wordpress_buddypress";
  if (adapter.startsWith("wordpress_")) return "wordpress";
  if (adapter.startsWith("dle_")) return "datalife_engine";
  if (adapter.startsWith("phpbb3_")) return "phpbb";
  if (adapter.startsWith("phpbb2_")) return "phpbb2";
  if (adapter.startsWith("smf_")) return "smf";
  if (adapter.startsWith("mybb_")) return "mybb";
  if (adapter.startsWith("socialportala_socialengine_")) return "socialengine";
  if (adapter.startsWith("notesportala_")) return "writefreely";
  return `adapter:${adapter}`;
}

/**
 * Reporting-only platform detection. A broad /register route is not enough:
 * we require either a stored engine/title marker or a family-specific route.
 */
function platformFromObservedEvidence(analysis: Record<string, unknown>, candidateUrl: URL | null) {
  const registrationMap = record(analysis.registrationMap);
  const links = array(registrationMap?.discoveredEntryLinks)
    .map((entry) => stringValue(record(entry)?.url))
    .filter((entry): entry is string => Boolean(entry));
  const evidence = [
    stringValue(analysis.pageTitle),
    stringValue(analysis.discoveryEngine),
    stringValue(analysis.engine),
    stringValue(analysis.platform),
    stringValue(registrationMap?.entryUrl),
    stringValue(registrationMap?.registrationUrl),
    ...links,
    candidateUrl?.toString()
  ].filter((value): value is string => Boolean(value)).join("\n").toLowerCase();

  if (/\bbuddypress\b/.test(evidence)) return "wordpress_buddypress";
  if (/\bwordpress\b|wp-(?:login|signup|register)\.php/.test(evidence)) return "wordpress";
  if (/\bdiscourse\b/.test(evidence)) return "discourse";
  if (/\bnodebb\b|\/assets\/nodebb\.min\.js/.test(evidence)) return "nodebb";
  if (/\belgg\b|\/profile\/[^/]+/.test(evidence)) return "elgg";
  if (/\bxenforo\b|data-xf-/.test(evidence)) return "xenforo";
  if (/\bdatalife(?:\s+engine)?\b|\bdle(?:[-_\s]|$)/.test(evidence)) return "datalife_engine";
  if (/\bdiscuz!?\b|member\.php\?[^\n]*\bmod=register/.test(evidence)) return "discuz";
  if (/\bmybb\b|member\.php\?[^\n]*\baction=register/.test(evidence)) return "mybb";
  if (/\bsimple machines forum\b|\bsmf\b|index\.php\?[^\n]*\baction=signup/.test(evidence)) return "smf";
  if (/\bphpbb\b|ucp\.php\?[^\n]*\bmode=register/.test(evidence)) return "phpbb";
  return null;
}

function collectSameSitePublicSurfaceHints(input: unknown, domain: string) {
  const analysis = record(input) ?? {};
  const registrationMap = record(analysis.registrationMap);
  const urls = [
    ...stringArray(record(analysis.workbookEvidence)?.publicUrlExamples),
    ...stringArray(analysis.publicUrlExamples),
    ...array(registrationMap?.discoveredEntryLinks).flatMap((entry) => {
      const value = record(entry);
      return /workbook.*public.*example/i.test(stringValue(value?.evidence) ?? "")
        ? stringValue(value?.url) ?? []
        : [];
    })
  ];
  return [...new Set(urls.flatMap((value) => {
    const url = safeHttpUrl(value);
    return url && normalizeDomain(url.hostname) === domain ? [classifyPublicPlacementRoute(url.toString())] : [];
  }))].sort();
}

function collectFreshPublicSurfaceContracts(
  evidence: CandidatePublicExampleLiveEvidence[],
  domain: string,
  observedAt: string,
  adapter: string | null,
  candidateUrl: URL | null
) {
  const now = new Date(observedAt).getTime();
  if (!Number.isFinite(now) || !adapter || !isReusablePlatformAdapter(adapter)) return [];
  return [...new Set(evidence.flatMap((item) => {
    const requested = safeHttpUrl(item.requestedUrl);
    const final = safeHttpUrl(item.finalUrl);
    const checkedAt = new Date(item.checkedAt).getTime();
    if (
      !requested ||
      !final ||
      !candidateUrl ||
      normalizeDomain(requested.hostname) !== domain ||
      normalizeDomain(final.hostname) !== domain ||
      !sameEffectiveOrigin(requested, candidateUrl) ||
      !sameEffectiveOrigin(final, candidateUrl) ||
      !Number.isFinite(checkedAt) ||
      Math.abs(now - checkedAt) > 24 * 60 * 60 * 1000 ||
      item.routePreserved !== true ||
      item.externalLinkObserved !== true ||
      !["strict_dofollow", "public_nofollow", "non_indexable"].includes(item.publicLinkClass) ||
      (item.publicLinkClass !== "non_indexable" && item.robotsAllowed !== true)
    ) return [];
    const requestedContract = classifyPublicPlacementRoute(requested.toString());
    const finalContract = classifyPublicPlacementRoute(final.toString());
    if (requestedContract !== finalContract || !surfaceMatchesAdapter(requestedContract, adapter)) return [];
    return [requestedContract];
  }))].sort();
}

function surfaceMatchesAdapter(contract: string, adapter: string) {
  if (adapter.startsWith("wowonder_")) return contract === "surface_seed:read_blog" || contract === "cohort:content_slug";
  if (adapter.startsWith("discuz_")) return contract === "surface_seed:discuz_profile";
  if (adapter.startsWith("discourse_")) return contract === "surface_seed:discourse_profile";
  if (adapter.startsWith("nodebb_")) return contract === "cohort:profile_slug";
  if (adapter.startsWith("elgg_")) return contract === "cohort:profile_slug";
  if (adapter.startsWith("wordpress_buddypress_")) return contract === "surface_seed:community_member";
  if (adapter.startsWith("wordpress_")) return contract === "cohort:author_profile";
  if (adapter.startsWith("phpbb2_")) return contract === "surface_seed:phpbb2_profile";
  if (adapter.startsWith("phpbb3_")) return contract === "surface_seed:phpbb3_profile";
  if (adapter.startsWith("smf_")) return contract === "surface_seed:smf_profile";
  if (adapter.startsWith("mybb_")) return contract === "surface_seed:mybb_profile";
  if (adapter.startsWith("dle_")) return contract === "cohort:profile_slug";
  if (adapter.startsWith("socialportala_socialengine_")) {
    return contract === "cohort:profile_slug" || contract === "surface_seed:community_member";
  }
  if (adapter.startsWith("notesportala_")) return contract === "cohort:content_slug";
  return false;
}

function normalizeRoute(input: string | null, base: URL | null) {
  if (!input) return null;
  try {
    const url = new URL(input, base ?? undefined);
    if (!["http:", "https:"].includes(url.protocol)) return null;
    const path = url.pathname.replace(/\/{2,}/g, "/").replace(/\/+$/, "") || "/";
    const query = [...url.searchParams.entries()]
      .filter(([key]) => !VOLATILE_QUERY_KEYS.test(key))
      .sort(([leftKey, leftValue], [rightKey, rightValue]) => leftKey.localeCompare(rightKey) || leftValue.localeCompare(rightValue));
    return query.length ? `${path}?${query.map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`).join("&")}` : path;
  } catch {
    return null;
  }
}

function normalizeFormEvidence(input: string | null, base: URL | null, expectedOrigin: URL | null) {
  if (!input) return null;
  const value = input.trim();
  const identity = value.match(/^form\s+(id|name)=([a-z0-9_.:-]+)$/i);
  if (identity) return { value: `form ${identity[1].toLowerCase()}=${identity[2]}` };
  const method = value.match(/^form\s+method=(get|post)$/i)?.[1];
  if (method) return { value: `form method=${method.toLowerCase()}` };
  const action = value.match(/^form\s+action=(\S+)$/i)?.[1];
  const actionUrl = action ? safeHttpUrlWithBase(action, base) : null;
  if (!actionUrl || !expectedOrigin) return action ? { crossSiteAction: true } : null;
  if (!sameEffectiveOrigin(actionUrl, expectedOrigin)) return { crossSiteAction: true };
  const route = normalizeRoute(actionUrl.toString(), expectedOrigin);
  return route ? { value: `form action=${route}` } : null;
}

function canonicalExactSelector(input: string | null) {
  if (!input) return null;
  const selector = input.trim().replace(/\s+/g, " ");
  if (!selector || /,|:nth-|>>|\*\s*=|\^\s*=|\$\s*=|\[\s*(?:id|name)\s*\*=/i.test(selector)) return null;
  if (/^#[A-Za-z_][\w:.-]*$/.test(selector)) return selector;
  if (/^[A-Za-z][\w-]*(?:#[A-Za-z_][\w:.-]*)?(?:\[[\w:-]+=(?:'[^']+'|"[^"]+"|[\w.-]+)\])+$/.test(selector)) return selector;
  return null;
}

function sha256(input: string) {
  return createHash("sha256").update(input).digest("hex");
}

function stableJson(input: unknown): string {
  if (Array.isArray(input)) return `[${input.map(stableJson).join(",")}]`;
  if (input && typeof input === "object") {
    const object = input as Record<string, unknown>;
    return `{${Object.keys(object).sort().map((key) => `${JSON.stringify(key)}:${stableJson(object[key])}`).join(",")}}`;
  }
  return JSON.stringify(input);
}

function safeHttpUrl(input: string) {
  try {
    const url = new URL(input);
    return ["http:", "https:"].includes(url.protocol) && url.hostname ? url : null;
  } catch {
    return null;
  }
}

function safeHttpUrlWithBase(input: string | null, base: URL | null) {
  if (!input) return null;
  try {
    const url = new URL(input, base ?? undefined);
    return ["http:", "https:"].includes(url.protocol) && url.hostname ? url : null;
  } catch {
    return null;
  }
}

function normalizeDomain(input: string) {
  const value = domainToASCII(input.trim().toLowerCase().replace(/^www\./, ""));
  return value || null;
}

function sameEffectiveOrigin(left: URL, right: URL) {
  return effectiveOrigin(left) === effectiveOrigin(right);
}

function effectiveOrigin(url: URL) {
  const host = domainToASCII(url.hostname.toLowerCase().replace(/\.$/, ""));
  const port = url.port || (url.protocol === "https:" ? "443" : url.protocol === "http:" ? "80" : "");
  return `${url.protocol.toLowerCase()}//${host}:${port}`;
}

function record(input: unknown): Record<string, unknown> | null {
  return input && typeof input === "object" && !Array.isArray(input) ? input as Record<string, unknown> : null;
}

function array(input: unknown): unknown[] {
  return Array.isArray(input) ? input : [];
}

function stringArray(input: unknown) {
  return Array.isArray(input) ? input.filter((value): value is string => typeof value === "string" && value.trim().length > 0) : [];
}

function stringValue(input: unknown) {
  return typeof input === "string" && input.trim() ? input.trim() : null;
}

function numberValue(input: unknown) {
  return typeof input === "number" && Number.isFinite(input) ? input : null;
}
