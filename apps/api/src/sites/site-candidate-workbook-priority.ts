import { sanitizePlacementExampleUrls } from "./placement-recipe";

export interface WorkbookQueuePriorityCandidate {
  domain: string;
  analysis?: unknown | null;
  /**
   * Schema assembled by the queue immediately before a smoke run. It can
   * contain workbook evidence inherited from previous candidates for the site.
   */
  resolvedSchema?: unknown | null;
  draftSchema?: unknown | null;
  scenario?: { schema?: unknown | null } | null;
}

export interface WorkbookQueuePriority {
  score: number;
  reasons: string[];
}

const PROFILE_PUBLIC_SEGMENTS = new Set(["profile", "profiles", "user", "users", "member", "members", "u", "author", "authors", "artist", "artists", "creator", "creators", "channel", "channels", "p"]);
const ROOT_SLUG_PROFILE_HOSTS = new Set([
  "about.me",
  "bio-fixture-a.example",
  "bandcamp.com",
  "bio.link",
  "carrd.co",
  "deviantart.com",
  "flow.page",
  "heylink.me",
  "ko-fi.com",
  "linktr.ee",
  "lnk.bio",
  "msha.ke",
  "solo.to",
  "taplink.cc"
]);
const CONTENT_PUBLIC_SEGMENT_PATTERN = /^(?:read|read-blog|blog|blogs|post|posts|article|articles|story|stories|news|forum|forums|topic|topics|thread|threads|discussion|discussions|diary|item|items|snippet|snippets|page|pages)$/;
const DIRECT_SUBMISSION_MODES = new Set(["direct_submission", "directory_submission"]);

export function scoreWorkbookCandidateForQueue(candidate: WorkbookQueuePriorityCandidate): WorkbookQueuePriority {
  const schema = candidate.draftSchema ?? candidate.scenario?.schema;
  const schemaRecord = readRecord(schema);
  const recipe = readRecord(schemaRecord?.placementRecipe);
  const recipeType = typeof recipe?.placementType === "string" ? recipe.placementType.toLowerCase() : "";
  const mode = readAnalysisMode(candidate.analysis);
  const examples = workbookExampleUrlsFromCandidate(candidate);
  const profileExamples = examples.filter(isProfilePublicExampleUrl);
  const contentExamples = examples.filter(isContentPublicExampleUrl);
  const reasons: string[] = [];
  let score = 0;

  if (recipeType === "profile") {
    score += 700;
    reasons.push("recipe:profile");
  } else if (recipeType === "content") {
    score -= 450;
    reasons.push("recipe:content");
  } else if (recipeType === "unknown") {
    score -= 50;
    reasons.push("recipe:unknown");
  }

  if (profileExamples.length > 0) {
    score += 600 + Math.min(profileExamples.length, 3) * 25;
    reasons.push("examples:profile");
  }
  if (contentExamples.length > 0 && profileExamples.length === 0) {
    score -= 350;
    reasons.push("examples:content");
  }
  if (examples.length === 0) {
    score -= 100;
    reasons.push("examples:none");
  }
  if (mode && DIRECT_SUBMISSION_MODES.has(mode)) {
    score -= 500;
    reasons.push(`mode:${mode}`);
  }

  return { score, reasons };
}

export function workbookExampleUrlsFromCandidate(candidate: WorkbookQueuePriorityCandidate) {
  const schema = candidate.resolvedSchema ?? candidate.draftSchema ?? candidate.scenario?.schema;
  return workbookExampleUrlsFromSchema(readRecord(schema));
}

export function candidateAutoQueueSiblingSignatures(candidate: WorkbookQueuePriorityCandidate) {
  const domain = stripWww(candidate.domain);
  const examples = workbookExampleUrlsFromCandidate(candidate).map(normalizeWorkbookExampleUrl);
  if (examples.length === 0) return [`${domain}|examples:none`];
  return uniqueStrings(examples).map((example) => `${domain}|example:${example}`);
}

export function candidatePlacementFamilyFingerprint(candidate: WorkbookQueuePriorityCandidate) {
  for (const schema of [candidate.resolvedSchema, candidate.scenario?.schema, candidate.draftSchema]) {
    const schemaRecord = readRecord(schema);
    if (!schemaRecord) continue;
    const directFingerprint = stringValue(readRecord(schemaRecord.placementRecipe)?.fingerprint);
    if (isSharedPlacementFamilyFingerprint(directFingerprint)) return directFingerprint;
    if (!Array.isArray(schemaRecord.steps)) continue;
    for (const step of schemaRecord.steps) {
      const fingerprint = stringValue(readRecord(readRecord(step)?.recipe)?.fingerprint);
      if (isSharedPlacementFamilyFingerprint(fingerprint)) return fingerprint;
    }
  }
  if (workbookExampleUrlsFromCandidate(candidate).some(isReadBlogPublicUrl)) return "read_blog_family:content";
  return undefined;
}

export function placementFamilyFingerprintsWithMinimumDomains(candidates: WorkbookQueuePriorityCandidate[], minimumDomains = 2) {
  const domainsByFingerprint = new Map<string, Set<string>>();
  for (const candidate of candidates) {
    const fingerprint = candidatePlacementFamilyFingerprint(candidate);
    if (!fingerprint) continue;
    const domains = domainsByFingerprint.get(fingerprint) ?? new Set<string>();
    domains.add(stripWww(candidate.domain));
    domainsByFingerprint.set(fingerprint, domains);
  }
  return new Set(
    [...domainsByFingerprint.entries()]
      .filter(([, domains]) => domains.size >= minimumDomains)
      .map(([fingerprint]) => fingerprint)
  );
}

function isSharedPlacementFamilyFingerprint(fingerprint: string | undefined) {
  return Boolean(fingerprint && !fingerprint.startsWith("generic@") && fingerprint.includes(":"));
}

function workbookExampleUrlsFromSchema(schemaRecord: Record<string, unknown> | null) {
  if (!schemaRecord) return [];
  const recipe = readRecord(schemaRecord.placementRecipe);
  const stepExamples = Array.isArray(schemaRecord.steps)
    ? schemaRecord.steps.flatMap((step) => stringArray(readRecord(step)?.exampleProfileUrls))
    : [];
  return sanitizePlacementExampleUrls([
    ...stringArray(schemaRecord.noLegacyTemplateWorkbookExampleUrls),
    ...stringArray(schemaRecord.workbookExampleUrls),
    ...stringArray(recipe?.publicUrlExamples),
    ...stepExamples
  ]);
}

function readAnalysisMode(analysis: unknown) {
  const mode = readRecord(readRecord(analysis)?.registrationMap)?.mode;
  return typeof mode === "string" ? mode.toLowerCase() : undefined;
}

function isProfilePublicExampleUrl(rawUrl: string) {
  const parsed = safeUrl(rawUrl);
  if (!parsed) return false;
  const segments = parsed.pathname.split("/").filter(Boolean).map((segment) => decodeURIComponent(segment).toLowerCase());
  if (segments.some((segment) => PROFILE_PUBLIC_SEGMENTS.has(segment))) return true;
  if (segments.some((segment) => segment.startsWith("@"))) return true;
  if (isProfilePublicPathOrQuery(parsed)) return true;
  if (ROOT_SLUG_PROFILE_HOSTS.has(stripWww(parsed.hostname)) && segments.length === 1 && isLikelyProfileSlug(segments[0])) return true;
  return false;
}

function isContentPublicExampleUrl(rawUrl: string) {
  const parsed = safeUrl(rawUrl);
  if (!parsed) return false;
  const segments = parsed.pathname.split("/").filter(Boolean).map((segment) => decodeURIComponent(segment).toLowerCase());
  return segments.some((segment) => CONTENT_PUBLIC_SEGMENT_PATTERN.test(segment)) || hasContentPublicQuery(parsed);
}

function isReadBlogPublicUrl(rawUrl: string) {
  const parsed = safeUrl(rawUrl);
  return Boolean(parsed?.pathname.split("/").filter(Boolean).some((segment) => segment.toLowerCase() === "read-blog"));
}

function hasContentPublicQuery(parsed: URL) {
  const search = parsed.search.toLowerCase();
  return (
    /[?&](?:p|page|view|mode|action|type)=(?:forum_)?(?:post|topic|thread|article|blog|story|discussion|viewtopic|forum_post)\b/.test(search) ||
    (/[?&](?:post_id|topic_id|thread_id|article_id)=/.test(search) && /forum|post|topic|thread|article|discussion/.test(search))
  );
}

function isProfilePublicPathOrQuery(parsed: URL) {
  const pathname = parsed.pathname.toLowerCase();
  const search = parsed.search.toLowerCase();
  return (
    /(?:^|\/)(?:profile|profiles|member|members|user|users|author|account)\.(?:php|aspx|asp)$/.test(pathname) ||
    /[?&](?:mode|action|do|view)=(?:viewprofile|profile|member|space)\b/.test(search) ||
    (/[?&](?:id|u|user|user_id|member_id)=/.test(search) && /profile|member|user|author/.test(pathname))
  );
}

function isLikelyProfileSlug(segment: string) {
  if (!segment || segment.includes(".") || /^\d+$/.test(segment)) return false;
  return !["about", "account", "admin", "blog", "contact", "create", "dashboard", "explore", "help", "login", "pricing", "register", "search", "settings", "signup", "submit"].includes(segment);
}

function safeUrl(rawUrl: string | undefined) {
  try {
    return rawUrl ? new URL(rawUrl) : null;
  } catch {
    return null;
  }
}

function stripWww(hostname: string) {
  return hostname.toLowerCase().replace(/^www\./, "");
}

function normalizeWorkbookExampleUrl(rawUrl: string) {
  try {
    const parsed = new URL(rawUrl);
    parsed.hostname = stripWww(parsed.hostname);
    if (parsed.pathname.length > 1) parsed.pathname = parsed.pathname.replace(/\/+$/, "");
    parsed.hash = "";
    parsed.searchParams.sort();
    return parsed.toString().replace(/\/$/, "").toLowerCase();
  } catch {
    return rawUrl.trim().replace(/\/$/, "").toLowerCase();
  }
}

function readRecord(input: unknown): Record<string, unknown> | null {
  return input && typeof input === "object" && !Array.isArray(input) ? (input as Record<string, unknown>) : null;
}

function stringArray(input: unknown) {
  return Array.isArray(input) ? input.filter((item): item is string => typeof item === "string" && item.trim().length > 0) : [];
}

function stringValue(input: unknown) {
  return typeof input === "string" && input.trim().length > 0 ? input.trim() : undefined;
}

function uniqueStrings(values: string[]) {
  return [...new Set(values.filter(Boolean))];
}
