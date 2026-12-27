import {
  workbookExampleUrlsFromCandidate,
  type WorkbookQueuePriorityCandidate
} from "./site-candidate-workbook-priority";
import { isTypedNodebbRegistrationContract } from "./nodebb-family-contract";
import { hasSprint500PersistedOnlyPublicProfileRelaxation } from "./sprint500-persisted-registration-policy";

export type ExactForumPublicProfileFamily = "phpbb3" | "smf" | "mybb" | "discuz" | "nodebb";
export type AnonymousForumPublicProfileStatus = "public" | "login_wall" | "inconclusive" | "missing_example" | "persisted_only_not_public";

export interface AnonymousForumPublicProfilePreflight {
  version: 1;
  family: ExactForumPublicProfileFamily;
  status: AnonymousForumPublicProfileStatus;
  checkedAt: string;
  reason: string;
  requestedUrl?: string;
  finalUrl?: string;
  httpStatus?: number;
}

/**
 * This is the single registry which binds a reusable registration adapter to
 * the one public member surface it is allowed to use as a pre-registration
 * proof.  In particular, a generic `?user=` page is never enough evidence for
 * MyBB or Discuz: it must be the platform's own numeric member route.
 */
const EXACT_FORUM_ADAPTERS: Readonly<Record<string, ExactForumPublicProfileFamily>> = {
  phpbb3_standard_v1: "phpbb3",
  phpbb3_standard_hcaptcha_v2: "phpbb3",
  phpbb3_image_captcha_v1: "phpbb3",
  phpbb3_sortable_board_sortable_captcha_v1: "phpbb3",
  phpbb3_sortable_board_activation_resume_v2: "phpbb3",
  phpbb3_sortable_board_activation_resend_v3: "phpbb3",
  smf_standard_v1: "smf",
  smf_standard_hcaptcha_v2: "smf",
  mybb_standard_image_captcha_v1: "mybb",
  discuz_image_captcha_v1: "discuz",
  nodebb_standard_registration_v1: "nodebb"
};

/**
 * Exact forum registrations are useful only when the resulting member
 * profile can be read without a session.  This gate is deliberately based on
 * the already-compiled adapter identity, not a broad page-title fingerprint.
 */
export function exactForumPublicProfileGate(
  analysisInput: unknown,
  registrationAdapter?: unknown,
  options: { allowPersistedOnly?: boolean; now?: Date } = {}
) {
  const family = exactForumPublicProfileFamily(analysisInput, registrationAdapter);
  if (!family) return { required: false, ready: true, needsPreflight: false, family: null, evidence: null, reason: null } as const;
  if (options.allowPersistedOnly === true && hasSprint500PersistedOnlyPublicProfileRelaxation(analysisInput)) {
    return {
      required: true,
      ready: true,
      needsPreflight: false,
      family,
      evidence: {
        version: 1,
        family,
        status: "persisted_only_not_public",
        checkedAt: new Date().toISOString(),
        reason: "Sprint 500 persisted-only placement policy does not require anonymous public profile proof"
      },
      reason: null
    } as const;
  }
  const evidence = readFreshAnonymousForumPublicProfilePreflight(analysisInput, options.now);
  if (!evidence || evidence.family !== family) {
    return {
      required: true,
      ready: false,
      needsPreflight: true,
      family,
      evidence: null,
      reason: `Fresh anonymous ${family} public-profile preflight is required before registration`
    } as const;
  }
  return {
    required: true,
    ready: evidence.status === "public",
    needsPreflight: false,
    family,
    evidence,
    reason: evidence.status === "public" ? null : evidence.reason
  } as const;
}

export function exactForumPublicProfileFamily(analysisInput: unknown, registrationAdapter?: unknown) {
  const analysis = record(analysisInput);
  const registrationMap = record(analysis?.registrationMap);
  // A typed NodeBB claim is fail-closed and therefore takes precedence over
  // stale/generic admission metadata. A conflicting adapter must not make the
  // anonymous profile requirement disappear.
  if (isTypedNodebbRegistrationContract(registrationMap)) return "nodebb";
  const adapter = stringValue(registrationAdapter)
    ?? stringValue(record(analysis?.admission)?.registrationAdapter)
    ?? stringValue(record(analysis?.registrationProbe)?.registrationAdapter);
  if (adapter) return EXACT_FORUM_ADAPTERS[adapter] ?? null;
  return null;
}

export function exactForumPublicProfileExamples(
  candidate: WorkbookQueuePriorityCandidate,
  family: ExactForumPublicProfileFamily
) {
  const analysis = record(candidate.analysis);
  const workbookEvidence = record(analysis?.workbookInstructionEvidence);
  const registrationMap = record(analysis?.registrationMap);
  const sitePreparation = record(analysis?.sitePreparation);
  const operatorExampleUrl = stringValue(sitePreparation?.exampleUrl);
  const discoveredLinks = array(registrationMap?.discoveredEntryLinks)
    .map(record)
    .map((entry) => stringValue(entry?.url))
    .filter((value): value is string => Boolean(value));
  return uniqueStrings([
    ...workbookExampleUrlsFromCandidate(candidate),
    ...stringArray(workbookEvidence?.publicUrlExamples),
    ...discoveredLinks,
    ...(operatorExampleUrl ? [operatorExampleUrl] : [])
  ]).filter((url) =>
    isExactForumPublicProfileUrl(url, family) && isSameCandidateDomain(url, candidate.domain)
  );
}

export function isExactForumPublicProfileUrl(input: string, family: ExactForumPublicProfileFamily) {
  const parsed = safeUrl(input);
  if (!parsed || !["http:", "https:"].includes(parsed.protocol) || parsed.username || parsed.password) return false;
  const route = decodeRoute(`${parsed.pathname}${parsed.search}`).toLowerCase();
  if (family === "phpbb3") {
    return /(?:^|\/)memberlist\.php\?[^#]*\bmode=viewprofile\b[^#]*[?&]u=\d+\b/.test(route);
  }
  if (family === "smf") {
    return /(?:^|\/)index\.php\?[^#]*\baction=profile\b[^#]*[;&]u=\d+\b/.test(route);
  }
  if (family === "mybb") {
    return /(?:^|\/)member\.php\?[^#]*\baction=profile\b[^#]*[?&]uid=\d+\b/.test(route);
  }
  if (family === "nodebb") {
    return /^\/user\/[a-z0-9][a-z0-9._-]{0,59}$/i.test(parsed.pathname.replace(/\/+$/, "")) && !parsed.search;
  }
  return /(?:^|\/)home\.php\?[^#]*\bmod=space\b[^#]*[?&]uid=\d+\b/.test(route) ||
    /(?:^|\/)space-uid-\d+\.html$/.test(parsed.pathname.toLowerCase());
}

export function missingAnonymousForumPublicProfilePreflight(
  family: ExactForumPublicProfileFamily,
  checkedAt = new Date()
): AnonymousForumPublicProfilePreflight {
  return {
    version: 1,
    family,
    status: "missing_example",
    checkedAt: checkedAt.toISOString(),
    reason: `No exact anonymous ${family} public-profile URL is available for a GET-only preflight`
  };
}

export function classifyAnonymousForumPublicProfileResponse(input: {
  family: ExactForumPublicProfileFamily;
  requestedUrl: string;
  finalUrl: string;
  httpStatus: number;
  html: string;
  checkedAt?: Date;
}): AnonymousForumPublicProfilePreflight {
  const checkedAt = (input.checkedAt ?? new Date()).toISOString();
  const base = {
    version: 1 as const,
    family: input.family,
    checkedAt,
    requestedUrl: input.requestedUrl,
    finalUrl: input.finalUrl,
    httpStatus: input.httpStatus
  };
  const requestedUrl = safeUrl(input.requestedUrl);
  const finalUrl = safeUrl(input.finalUrl);
  if (!requestedUrl || !finalUrl) {
    return { ...base, status: "inconclusive", reason: "Anonymous profile response contains an invalid requested or final URL" };
  }
  if (requestedUrl.origin !== finalUrl.origin) {
    return {
      ...base,
      status: "inconclusive",
      reason: `Anonymous profile request redirected across origins (${requestedUrl.origin} -> ${finalUrl.origin})`
    };
  }
  if ([401, 403].includes(input.httpStatus)) {
    return { ...base, status: "login_wall", reason: `Anonymous profile request returned HTTP ${input.httpStatus}` };
  }
  if (isForumLoginUrl(input.finalUrl, input.family)) {
    return { ...base, status: "login_wall", reason: "Anonymous profile request redirected to the forum login route" };
  }
  const normalizedHtml = normalizeVisibleText(input.html);
  if (hasExplicitProfileLoginWall(normalizedHtml)) {
    return { ...base, status: "login_wall", reason: "Forum explicitly requires login to view member profiles" };
  }
  if (
    input.httpStatus >= 200 &&
    input.httpStatus < 300 &&
    isExactForumPublicProfileUrl(finalUrl.toString(), input.family) &&
    hasExactPublicProfileMarker(input.html, input.family)
  ) {
    return { ...base, status: "public", reason: "Exact member profile is readable in an anonymous GET-only session" };
  }
  return {
    ...base,
    status: "inconclusive",
    reason: input.httpStatus >= 400
      ? `Anonymous profile request returned HTTP ${input.httpStatus} without a confirmed login wall`
      : "Anonymous response did not prove a readable member profile"
  };
}

export function readFreshAnonymousForumPublicProfilePreflight(
  analysisInput: unknown,
  now = new Date()
) {
  const evidence = record(record(analysisInput)?.anonymousForumPublicProfilePreflight);
  const family = evidence?.family;
  const status = evidence?.status;
  const checkedAt = typeof evidence?.checkedAt === "string" ? new Date(evidence.checkedAt) : null;
  if (!(["phpbb3", "smf", "mybb", "discuz", "nodebb"] as unknown[]).includes(family)) return null;
  if (!(["public", "login_wall", "inconclusive", "missing_example", "persisted_only_not_public"] as unknown[]).includes(status)) return null;
  if (!checkedAt || Number.isNaN(checkedAt.getTime())) return null;
  const maxAgeMs = status === "public" || status === "persisted_only_not_public" ? 24 * 60 * 60 * 1_000 : 7 * 24 * 60 * 60 * 1_000;
  if (now.getTime() - checkedAt.getTime() > maxAgeMs) return null;
  return evidence as unknown as AnonymousForumPublicProfilePreflight;
}

function isForumLoginUrl(input: string, family: ExactForumPublicProfileFamily) {
  const parsed = safeUrl(input);
  if (!parsed) return false;
  const route = decodeRoute(`${parsed.pathname}${parsed.search}`).toLowerCase();
  if (family === "phpbb3") {
    return /(?:^|\/)ucp\.php\?[^#]*\bmode=login\b/.test(route) || /(?:^|\/)login(?:\.php)?(?:[/?#]|$)/.test(route);
  }
  if (family === "mybb") {
    return /(?:^|\/)member\.php\?[^#]*\baction=login\b/.test(route) || /(?:^|\/)login(?:\.php)?(?:[/?#]|$)/.test(route);
  }
  if (family === "discuz") {
    return /(?:^|\/)member\.php\?[^#]*\bmod=logging\b[^#]*[?&]action=login\b/.test(route) ||
      /(?:^|\/)login(?:\.php)?(?:[/?#]|$)/.test(route);
  }
  if (family === "nodebb") {
    return /(?:^|\/)login(?:[/?#]|$)/.test(route) || /(?:^|\/)register(?:[/?#]|$)/.test(route);
  }
  return /(?:^|\/)index\.php\?[^#]*\baction=login\b/.test(route) || /(?:^|\/)login(?:\.php)?(?:[/?#]|$)/.test(route);
}

function hasExplicitProfileLoginWall(text: string) {
  return [
    /(?:must|need to) (?:be )?(?:registered and )?(?:logged|signed) in (?:to|before)[^.]{0,100}(?:view|access)[^.]{0,60}(?:profile|member list)/,
    /not (?:authorised|authorized|allowed) to (?:view|access)[^.]{0,80}(?:profile|member list)/,
    /only registered members (?:are|can be) allowed to access this section/,
    /please (?:log|sign) in (?:below )?(?:or register an account)?.{0,80}(?:profile|member)/,
    /(?:guest|guests) (?:cannot|can't|may not) (?:view|access)[^.]{0,60}(?:profile|member list)/
  ].some((pattern) => pattern.test(text));
}

function hasExactPublicProfileMarker(html: string, family: ExactForumPublicProfileFamily) {
  if (family === "phpbb3") {
    return /\bid\s*=\s*["']viewprofile["']/i.test(html) ||
      /\bclass\s*=\s*["'][^"']*memberlist-title\b/i.test(html) ||
      (/\bsection-memberlist\b/i.test(html) && /\bclass\s*=\s*["'][^"']*profile-(?:joined|posts|contact)\b/i.test(html));
  }
  if (family === "smf") {
    return /\bid\s*=\s*["']profileview["']/i.test(html) ||
      (/\bid\s*=\s*["']detailedinfo["']/i.test(html) && /\baction=profile(?:[;&]|&amp;)area=/i.test(html));
  }
  if (family === "mybb") {
    return /\bid\s*=\s*["']profile["']/i.test(html) &&
      /\b(?:profilefields|member_profile|profile_away|profile_contact)[\w-]*/i.test(html);
  }
  if (family === "nodebb") {
    const commonProfileMarkers =
      /<body\b[^>]*\bclass\s*=\s*["'][^"']*\bpage-user\b[^"']*["']/i.test(html) &&
      /<[a-z](?=[^>]*\bclass\s*=\s*["'][^"']*\buser-info\b[^"']*["'])(?=[^>]*\bdata-uid\s*=\s*["']\d+["'])[^>]*>/i.test(html) &&
      /<script\b[^>]*\bsrc\s*=\s*["'][^"']*\/assets\/nodebb\.min\.js(?:\?[^"']*)?["']/i.test(html);
    const modernProfileMarkers =
      /<script\b[^>]*\bid\s*=\s*["']ajaxify-data["'][^>]*>[\s\S]*?["']name["']\s*:\s*["']account\/profile["']/i.test(html);
    const legacyProfileMarkers =
      /<script\b[^>]*\bsrc\s*=\s*["'][^"']*\/assets\/src\/client\/account\/profile\.js(?:\?[^"']*)?["']/i.test(html) &&
      hasLegacyNodebbRuntimeSignature(html);
    return commonProfileMarkers && (modernProfileMarkers || legacyProfileMarkers);
  }
  return /\bid\s*=\s*["']uhd["']/i.test(html) &&
    /\bid\s*=\s*["']ct["']/i.test(html);
}

function hasLegacyNodebbRuntimeSignature(html: string) {
  const configAssignment = /(?:\b(?:var|let|const)\s+|\bwindow\.)config\s*=\s*(?:JSON\.parse\s*\(\s*)?[{'"']/i.test(html);
  const relativePathProperty = /["']relative_path["']\s*:\s*["'][^"']*["']/i.test(html);
  const uploadUrlProperty = /["']upload_url["']\s*:\s*["'][^"']*["']/i.test(html);
  const relativePathRuntime = /(?:\b(?:var|let|const)\s+|\bwindow\.)RELATIVE_PATH\s*=\s*["'][^"']*["']/i.test(html);
  return configAssignment && relativePathProperty && uploadUrlProperty && relativePathRuntime;
}

function normalizeVisibleText(html: string) {
  return html
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;|&#160;/gi, " ")
    .replace(/&(?:amp|quot|apos|lt|gt);/gi, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

function decodeRoute(input: string) {
  try {
    return decodeURIComponent(input);
  } catch {
    return input;
  }
}

function safeUrl(input: string) {
  try {
    return new URL(input);
  } catch {
    return null;
  }
}

function isSameCandidateDomain(input: string, candidateDomain: string) {
  const parsed = safeUrl(input);
  if (!parsed) return false;
  const candidateHost = safeUrl(candidateDomain)?.hostname ?? candidateDomain.split("/", 1)[0];
  return normalizeDomain(parsed.hostname) === normalizeDomain(candidateHost);
}

function normalizeDomain(input: string) {
  return input.trim().toLowerCase().replace(/^www\./, "").replace(/\.$/, "");
}

function uniqueStrings(values: string[]) {
  return [...new Set(values)];
}

function array(input: unknown): unknown[] {
  return Array.isArray(input) ? input : [];
}

function stringArray(input: unknown) {
  return array(input).filter((value): value is string => typeof value === "string" && value.trim().length > 0);
}

function stringValue(input: unknown) {
  return typeof input === "string" && input.trim() ? input.trim() : null;
}

function record(input: unknown): Record<string, unknown> | null {
  return input && typeof input === "object" && !Array.isArray(input) ? input as Record<string, unknown> : null;
}
