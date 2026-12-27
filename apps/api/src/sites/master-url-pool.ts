import { createHash } from "node:crypto";
import { normalizeDomain } from "@veriflow/shared";
import { classifyWorkbookPlacementUrl } from "./linkbuilding-workbook";
import { readFreshLearningPreflight } from "./learning-candidate-preflight";
import { deriveScenarioFingerprint } from "./scenario-recipe-learner";
import { deriveSiteCandidateRoute, deriveSiteCandidateStrictSignalsFromAnalysis } from "./site-candidate-scan";
import { getSiteCandidateRegistrationGate } from "./site-candidate-test-gate";

export type MasterQualificationClass =
  | "ready_no_captcha"
  | "ready_with_captcha"
  | "ready_after_email_verification"
  | "blocked_missing_exact_contract"
  | "blocked_auth_ambiguous"
  | "manual_terms_review"
  | "retryable_browser"
  | "existing_active"
  | "unsupported";

export interface MasterUrlPoolEntry {
  rawUrl: string;
  normalizedUrl: string;
  domain: string;
  rowNumber: number;
  ordinal: number;
}

export interface MasterUrlPoolSelection {
  sourceUrls: number;
  uniqueUrls: number;
  uniqueDomains: number;
  selected: MasterUrlPoolEntry[];
  skippedInvalid: Array<{ rawUrl: string; rowNumber: number; reason: string }>;
}

export interface MasterQualificationCandidate {
  id: string;
  domain: string;
  url: string;
  status: string;
  reason?: string | null;
  requestedTests?: number | null;
  passedTests?: number | null;
  failedTests?: number | null;
  manualReviewTests?: number | null;
  analysis: unknown;
  draftSchema?: unknown;
  site: { id?: string; status: string; requiresCaptcha?: boolean | null } | null;
  scenario: { schema: unknown; lastSmokeStatus?: string | null } | null;
}

export interface MasterQualifiedCandidate {
  id: string;
  domain: string;
  url: string;
  classification: MasterQualificationClass;
  reasons: string[];
  engine: string;
  confidence: number;
  captchaType: string;
  captchaSitekeyPresent: boolean;
  emailVerification: string;
  termsRisk: "low" | "needs_review" | "high";
  registrationUrl: string | null;
  registrationFields: string[];
  profileSettingsUrl: string | null;
  publicUrlPattern: string | null;
  surfaces: string[];
  publicCapable: boolean;
  persistedFallbackCapable: boolean;
  route: string;
  preflightStatus: string;
  preflightReason: string | null;
  fingerprint: string;
}

export interface MasterQualificationSummary {
  total: number;
  classification: Record<string, number>;
  engines: Record<string, number>;
  captcha: Record<string, number>;
  publicCapableCount: number;
  persistedFallbackCapableCount: number;
  estimatedCaptchaCount: number;
  estimatedCaptchaMaxCostUsd: number;
  failureClusters: Array<{
    key: string;
    count: number;
    classification: string;
    engine: string;
    captchaType: string;
    reason: string;
    domains: string[];
  }>;
  topActivationCandidates: MasterQualifiedCandidate[];
  firstActivationWave: MasterQualifiedCandidate[];
  candidates: MasterQualifiedCandidate[];
}

const TRACKING_PARAMS = new Set([
  "_gl",
  "fbclid",
  "gclid",
  "gbraid",
  "msclkid",
  "ref",
  "ref_src",
  "referral",
  "utm_campaign",
  "utm_content",
  "utm_medium",
  "utm_source",
  "utm_term",
  "yclid"
]);

export function extractMasterUrlPool(text: string, limit = 100, offset = 0): MasterUrlPoolSelection {
  const poolText = text.split(/SOURCE URL POOL/i).at(-1) ?? text;
  const matches = [...poolText.matchAll(/https?:\/\/[^\s<>"'()]+/gi)];
  const skippedInvalid: MasterUrlPoolSelection["skippedInvalid"] = [];
  const uniqueUrls = new Map<string, MasterUrlPoolEntry>();
  let ordinal = 0;

  for (const match of matches) {
    const rawUrl = cleanupRawUrl(match[0]);
    const rowNumber = poolText.slice(0, match.index ?? 0).split(/\r?\n/).length;
    const normalizedUrl = normalizeMasterUrl(rawUrl);
    if (!normalizedUrl) {
      skippedInvalid.push({ rawUrl, rowNumber, reason: "invalid_http_url" });
      continue;
    }
    const domain = normalizeDomain(normalizedUrl);
    if (!domain) {
      skippedInvalid.push({ rawUrl, rowNumber, reason: "invalid_domain" });
      continue;
    }
    if (!uniqueUrls.has(normalizedUrl)) {
      ordinal += 1;
      uniqueUrls.set(normalizedUrl, { rawUrl, normalizedUrl, domain, rowNumber, ordinal });
    }
  }

  const selected: MasterUrlPoolEntry[] = [];
  const seenDomains = new Set<string>();
  for (const entry of uniqueUrls.values()) {
    if (seenDomains.has(entry.domain)) continue;
    seenDomains.add(entry.domain);
    if (seenDomains.size <= offset) continue;
    selected.push(entry);
    if (selected.length >= limit) break;
  }

  return {
    sourceUrls: matches.length,
    uniqueUrls: uniqueUrls.size,
    uniqueDomains: new Set([...uniqueUrls.values()].map((entry) => entry.domain)).size,
    selected,
    skippedInvalid
  };
}

export function normalizeMasterUrl(rawUrl: string): string | null {
  try {
    const url = new URL(cleanupRawUrl(rawUrl));
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    url.protocol = url.protocol.toLowerCase();
    url.hostname = url.hostname.toLowerCase().replace(/^www\./, "");
    url.hash = "";
    for (const key of [...url.searchParams.keys()]) {
      if (TRACKING_PARAMS.has(key.toLowerCase()) || /^utm_/i.test(key)) url.searchParams.delete(key);
    }
    url.searchParams.sort();
    if (url.pathname !== "/") url.pathname = url.pathname.replace(/\/+$/, "") || "/";
    return url.toString();
  } catch {
    return null;
  }
}

export function masterUrlPoolDigest(entries: MasterUrlPoolEntry[]) {
  return createHash("sha256")
    .update(entries.map((entry) => `${entry.domain}\t${entry.normalizedUrl}`).join("\n"))
    .digest("hex");
}

export function masterBatchSource(prefix: string, entries: MasterUrlPoolEntry[]) {
  return `${prefix}:first${entries.length}:${masterUrlPoolDigest(entries).slice(0, 16)}`;
}

export function enrichMasterUrlPoolAnalysis(
  analysisInput: unknown,
  entry: MasterUrlPoolEntry,
  input: { sourceFile: string; batchSource: string }
) {
  const analysis = record(analysisInput) ?? {};
  const publicUrlExamples = [...new Set([
    ...stringArray(record(analysis.workbookEvidence)?.publicUrlExamples),
    entry.normalizedUrl
  ])];
  return {
    ...analysis,
    masterUrlPool: {
      version: 1,
      sourceFile: input.sourceFile,
      source: input.batchSource,
      originalUrl: entry.rawUrl,
      normalizedUrl: entry.normalizedUrl,
      rowNumber: entry.rowNumber,
      ordinal: entry.ordinal
    },
    workbookMetadata: {
      ...(record(analysis.workbookMetadata) ?? {}),
      sourceSheets: ["VERIFLOW_CODEX_500_SITES_MASTER"],
      source: "master_url_pool",
      rowNumber: entry.rowNumber
    },
    workbookEvidence: {
      ...(record(analysis.workbookEvidence) ?? {}),
      publicUrlExamples
    }
  };
}

export function enrichMasterUrlPoolDraftSchema(schemaInput: unknown, entry: MasterUrlPoolEntry) {
  const schema = record(schemaInput) ?? {};
  return {
    ...schema,
    workbookExampleUrls: [...new Set([...stringArray(schema.workbookExampleUrls), entry.normalizedUrl])],
    masterUrlPool: {
      version: 1,
      originalUrl: entry.rawUrl,
      normalizedUrl: entry.normalizedUrl,
      rowNumber: entry.rowNumber,
      ordinal: entry.ordinal
    }
  };
}

export function qualifyMasterCandidate(candidate: MasterQualificationCandidate, now = new Date()): MasterQualifiedCandidate {
  const analysis = record(candidate.analysis) ?? {};
  const registrationMap = record(analysis.registrationMap);
  const capabilities = record(analysis.capabilities);
  const route = deriveSiteCandidateRoute(candidate.analysis);
  const strictSignals = deriveSiteCandidateStrictSignalsFromAnalysis(candidate.analysis);
  const preflight = readFreshLearningPreflight(candidate.analysis, now) ?? readRawPreflight(candidate.analysis);
  const registrationFields = detectRegistrationFields(registrationMap);
  const captcha = detectCaptcha(candidate.analysis, candidate.site?.requiresCaptcha === true);
  const engine = detectMasterEngine(candidate);
  const surfaces = detectPlacementSurfaces(candidate.analysis, candidate.url);
  const publicCapable = hasPublicCapableEvidence(candidate.analysis, candidate.url, surfaces);
  const persistedFallbackCapable = hasPersistedFallbackEvidence(candidate.analysis, surfaces);
  const termsRisk = detectTermsRisk(candidate.analysis);
  const registrationMissing = !capabilities?.registrationFormDetected ||
    route.reasons.some((reason) => /missing_registration_form|unverified_registration_selector:(?:email|password)|registration_blocker:missing_(?:email|password)/.test(reason));
  const reasons = [
    ...route.reasons,
    ...(preflight?.reason ? [`preflight:${preflight.reason}`] : []),
    ...strictSignals.map((signal) => `strict_signal:${signal}`),
    ...(termsRisk !== "low" ? [`terms:${termsRisk}`] : []),
    ...(publicCapable ? [] : ["public_surface:not_detected"]),
    ...(persistedFallbackCapable ? [] : ["persisted_fallback:not_detected"])
  ];

  let classification: MasterQualificationClass;
  const ready = route.route === "test_ready" || preflight?.status === "viable" || preflight?.status === "individual_scenario_required";
  const authAmbiguous = reasons.some((reason) => /auth|login|session|generic_fresh_login_resume/i.test(reason));
  if (candidate.site?.status === "active" || candidate.status === "duplicate") classification = "existing_active";
  else if (strictSignals.some((signal) => ["public_posting_unavailable", "auth_wall", "unsupported_required_field"].includes(signal))) classification = "unsupported";
  else if (authAmbiguous) classification = "blocked_auth_ambiguous";
  else if (preflight?.status === "cooldown" || route.route === "needs_browser_check" || isRetryableNetworkReason(preflight?.reason)) classification = "retryable_browser";
  else if (termsRisk !== "low") classification = "manual_terms_review";
  else if (captcha.detected && (!captcha.sitekeyPresent || /unknown|bot_challenge/.test(captcha.type))) classification = "blocked_missing_exact_contract";
  else if (registrationMissing || (!publicCapable && !persistedFallbackCapable)) classification = "blocked_missing_exact_contract";
  else if (captcha.detected && captcha.sitekeyPresent) classification = "ready_with_captcha";
  else if (ready && detectEmailVerification(candidate.analysis) === "likely_required") classification = "ready_after_email_verification";
  else if (ready) classification = "ready_no_captcha";
  else classification = "unsupported";

  return {
    id: candidate.id,
    domain: candidate.domain,
    url: candidate.url,
    classification,
    reasons: [...new Set(reasons)].slice(0, 20),
    engine,
    confidence: confidenceScore(candidate.analysis),
    captchaType: captcha.type,
    captchaSitekeyPresent: captcha.sitekeyPresent,
    emailVerification: detectEmailVerification(candidate.analysis),
    termsRisk,
    registrationUrl: stringValue(registrationMap?.registrationUrl),
    registrationFields,
    profileSettingsUrl: detectProfileSettingsUrl(candidate.analysis),
    publicUrlPattern: detectPublicUrlPattern(candidate.analysis, candidate.url),
    surfaces,
    publicCapable,
    persistedFallbackCapable,
    route: route.route,
    preflightStatus: preflight?.status ?? "not_checked",
    preflightReason: preflight?.reason ?? null,
    fingerprint: deriveScenarioFingerprint({
      siteUrl: candidate.url,
      exampleUrls: extractExamples(candidate.analysis, candidate.scenario?.schema ?? candidate.draftSchema),
      analysis,
      scenarioSchema: candidate.scenario?.schema ?? candidate.draftSchema
    })
  };
}

export function summarizeMasterQualification(
  candidates: MasterQualificationCandidate[],
  input: { captchaMaxCostUsd?: number } = {}
): MasterQualificationSummary {
  const qualified = candidates.map((candidate) => qualifyMasterCandidate(candidate));
  const estimatedCaptchaCount = qualified.filter((candidate) => candidate.classification === "ready_with_captcha").length;
  return {
    total: qualified.length,
    classification: countBy(qualified, (candidate) => candidate.classification),
    engines: countBy(qualified, (candidate) => candidate.engine),
    captcha: countBy(qualified, (candidate) => candidate.captchaType),
    publicCapableCount: qualified.filter((candidate) => candidate.publicCapable).length,
    persistedFallbackCapableCount: qualified.filter((candidate) => candidate.persistedFallbackCapable).length,
    estimatedCaptchaCount,
    estimatedCaptchaMaxCostUsd: estimatedCaptchaCount * (input.captchaMaxCostUsd ?? 2),
    failureClusters: buildFailureClusters(qualified),
    topActivationCandidates: rankActivationCandidates(qualified).slice(0, 20),
    firstActivationWave: rankActivationCandidates(qualified)
      .filter((candidate) => ["ready_no_captcha", "ready_with_captcha", "ready_after_email_verification"].includes(candidate.classification))
      .slice(0, 5),
    candidates: qualified.sort((left, right) => left.domain.localeCompare(right.domain))
  };
}

export function renderMasterQualificationMarkdown(input: {
  generatedAt: string;
  commitSha?: string | null;
  batchId: string | null;
  batchSource: string;
  sourcePath: string;
  sourceUrls: number;
  uniqueUrls: number;
  uniqueDomains: number;
  checkedSites: number;
  summary: MasterQualificationSummary;
}) {
  const { summary } = input;
  return [
    "# Master URL Pool Qualification - First 100",
    "",
    `Generated: ${input.generatedAt}`,
    `Commit SHA: ${input.commitSha ?? "unknown"}`,
    `Batch ID: ${input.batchId ?? "not_created"}`,
    `Batch source: ${input.batchSource}`,
    `Source path: ${input.sourcePath}`,
    `Source URL count: ${input.sourceUrls}`,
    `Unique URL count: ${input.uniqueUrls}`,
    `Unique domain count: ${input.uniqueDomains}`,
    `Checked sites: ${input.checkedSites}`,
    "",
    "## Classification",
    "",
    markdownCountTable(summary.classification),
    "",
    "## Engine Distribution",
    "",
    markdownCountTable(summary.engines),
    "",
    "## CAPTCHA Distribution",
    "",
    markdownCountTable(summary.captcha),
    "",
    `Public-capable count: ${summary.publicCapableCount}`,
    `Persisted-fallback-capable count: ${summary.persistedFallbackCapableCount}`,
    `Estimated CAPTCHA count: ${summary.estimatedCaptchaCount}`,
    `Estimated CAPTCHA max cost: $${summary.estimatedCaptchaMaxCostUsd.toFixed(2)}`,
    "",
    "## Top Failure Clusters",
    "",
    "| cluster | count | domains |",
    "|---|---:|---|",
    ...summary.failureClusters.slice(0, 10).map((cluster) =>
      `| ${escapeCell(cluster.key)} | ${cluster.count} | ${escapeCell(cluster.domains.join(", "))} |`
    ),
    "",
    "## Top Activation Candidates",
    "",
    candidateTable(summary.topActivationCandidates),
    "",
    "## Proposed First Activation Wave",
    "",
    summary.firstActivationWave.length ? candidateTable(summary.firstActivationWave) : "No activation-ready candidates in this batch without additional operator review.",
    ""
  ].join("\n");
}

function cleanupRawUrl(input: string) {
  return input
    .trim()
    .replace(/[\u00a0]+/g, "")
    .replace(/[\]\[),;]+$/g, "")
    .replace(/[.。»]+$/g, "");
}

function detectMasterEngine(candidate: MasterQualificationCandidate) {
  const analysis = record(candidate.analysis) ?? {};
  const registrationMap = record(analysis.registrationMap);
  const extendedKind = stringValue(record(registrationMap?.extendedRegistration)?.kind);
  if (extendedKind) return extendedKind.replace(/_v\d+$/, "");
  const exactKind = stringValue(record(registrationMap?.genericExactRegistration)?.kind);
  if (exactKind) return exactKind.replace(/_v\d+$/, "");
  const url = candidate.url.toLowerCase();
  const host = normalizeDomain(candidate.url);
  if (host.includes("comments-fixture-a.example")) return "commentsa";
  if (host.includes("reddit.com")) return "reddit";
  if (host.includes("groups.google.com")) return "google_groups";
  if (host.includes("microsoft.com")) return "microsoft_profile";
  if (host.includes("pinterest.")) return "pinterest";
  if (host.includes("yelp.")) return "yelp";
  if (host.includes("map-fixture-a.example")) return "map_portal";
  if (host.includes("tumblr.com")) return "tumblr";
  if (host.includes("wordpress.com") || /\/wp-(?:login|admin)|\?author=/.test(url)) return "wordpress";
  if (/phpbb|\/phpbb\d|ucp\.php|memberlist\.php\?mode=/.test(url)) return "phpbb";
  if (/xenforo|member\.php|members\/[^/]+/.test(url)) return "xenforo_or_forum";
  if (/home\.php\?mod=space|space-uid|member\.php\?mod=register/.test(url)) return "discuz";
  if (/read-blog|\/blogs?\//.test(url)) return "social_blog";
  const placementClass = classifyWorkbookPlacementUrl(candidate.url);
  return placementClass === "unknown" ? "generic" : `generic_${placementClass}`;
}

function detectCaptcha(analysisInput: unknown, siteRequiresCaptcha: boolean) {
  const analysis = record(analysisInput) ?? {};
  const map = record(analysis.registrationMap);
  const blockers = blockerTypes(map);
  const capabilities = record(analysis.capabilities);
  const exact = record(map?.genericExactRegistration);
  const tokenCaptcha = record(exact?.tokenCaptcha);
  const hcaptcha = record(map?.hcaptcha);
  const recaptcha = findDeepString(analysis, /recaptcha/i);
  if (tokenCaptcha?.kind) {
    return {
      detected: true,
      type: String(tokenCaptcha.kind),
      sitekeyPresent: Boolean(tokenCaptcha.siteKey)
    };
  }
  if (hcaptcha) return { detected: true, type: "hcaptcha", sitekeyPresent: Boolean(hcaptcha.siteKey) };
  if (recaptcha) return { detected: true, type: "recaptcha", sitekeyPresent: /sitekey/i.test(recaptcha) };
  if (siteRequiresCaptcha || blockers.includes("captcha") || capabilities?.captchaDetected === true) {
    return { detected: true, type: "captcha_unknown", sitekeyPresent: false };
  }
  if (capabilities?.botChallengeDetected === true) return { detected: true, type: "bot_challenge", sitekeyPresent: false };
  return { detected: false, type: "none", sitekeyPresent: false };
}

function detectRegistrationFields(registrationMap: Record<string, unknown> | null) {
  const fields = record(registrationMap?.fields) ?? {};
  return Object.entries(fields)
    .filter(([, value]) => record(value)?.source === "detected")
    .map(([key]) => key)
    .sort();
}

function detectPlacementSurfaces(analysisInput: unknown, sourceUrl: string) {
  const analysis = record(analysisInput) ?? {};
  const map = record(analysis.registrationMap);
  const fields = record(map?.fields) ?? {};
  const surfaces = new Set<string>();
  if (record(fields.link)?.source === "detected") surfaces.add("Website/Homepage");
  if (record(fields.description)?.source === "detected") surfaces.add("About/Bio");
  const placement = record(record(map?.postRegistration)?.placement);
  if (stringValue(placement?.linkSelector)) surfaces.add("Website/Homepage");
  if (stringValue(placement?.descriptionSelector)) surfaces.add("About/Bio");
  const className = classifyWorkbookPlacementUrl(sourceUrl);
  if (className === "profile") surfaces.add("Profile URL");
  if (className === "forum" || className === "query_based") surfaces.add("Signature/Forum");
  for (const candidate of array(record(analysis.placementSurfaceDiscovery)?.candidates).map(record)) {
    const surfaceType = stringValue(candidate?.surfaceType);
    if (surfaceType) surfaces.add(surfaceDisplay(surfaceType));
  }
  return [...surfaces].sort();
}

function hasPublicCapableEvidence(analysisInput: unknown, sourceUrl: string, surfaces: string[]) {
  const analysis = record(analysisInput) ?? {};
  const capabilities = record(analysis.capabilities);
  const map = record(analysis.registrationMap);
  const profile = record(record(map?.postRegistration)?.profile);
  return capabilities?.profileUrlDetected === true ||
    stringValue(profile?.url) !== null ||
    classifyWorkbookPlacementUrl(sourceUrl) !== "unknown" ||
    surfaces.length > 0;
}

function hasPersistedFallbackEvidence(analysisInput: unknown, surfaces: string[]) {
  const analysis = record(analysisInput) ?? {};
  const capabilities = record(analysis.capabilities);
  const map = record(analysis.registrationMap);
  const placement = record(record(map?.postRegistration)?.placement);
  return capabilities?.linkFieldDetected === true ||
    capabilities?.descriptionFieldDetected === true ||
    Boolean(stringValue(placement?.linkSelector) || stringValue(placement?.descriptionSelector)) ||
    surfaces.some((surface) => /Website|Homepage|About|Bio|Profile|Signature/.test(surface));
}

function detectTermsRisk(analysisInput: unknown): "low" | "needs_review" | "high" {
  const analysis = record(analysisInput) ?? {};
  const map = record(analysis.registrationMap);
  const capabilities = record(analysis.capabilities);
  if (capabilities?.publicPostingUnavailableDetected === true) return "high";
  const checkboxes = array(map?.requiredCheckboxes);
  const generic = record(map?.genericExactRegistration);
  const genericCheckboxes = array(generic?.requiredCheckboxSelectors);
  const text = JSON.stringify({
    blockers: map?.blockers,
    instructions: map?.instructions,
    staticAnalysis: analysis.staticAnalysis
  }).slice(0, 50_000);
  if (/prohibit(?:ed)?|not allowed|no advertising|no links|spam/i.test(text)) return "high";
  if (checkboxes.length > 0 || genericCheckboxes.length > 0 || /terms|tos|privacy|policy|agreement/i.test(text)) return "needs_review";
  return "low";
}

function detectEmailVerification(analysisInput: unknown) {
  const analysis = record(analysisInput) ?? {};
  const postRegistration = record(record(analysis.registrationMap)?.postRegistration);
  const emailConfirmation = record(postRegistration?.emailConfirmation);
  const status = stringValue(emailConfirmation?.status);
  if (status) return status;
  if (record(analysis.capabilities)?.emailConfirmationLikely === true) return "likely_required";
  return "not_detected";
}

function detectProfileSettingsUrl(analysisInput: unknown) {
  const analysis = record(analysisInput) ?? {};
  const profile = record(record(record(analysis.registrationMap)?.postRegistration)?.profile);
  return stringValue(profile?.url) ?? stringValue(record(analysis.authenticatedPlacementMap)?.profileUrl);
}

function detectPublicUrlPattern(analysisInput: unknown, sourceUrl: string) {
  const analysis = record(analysisInput) ?? {};
  const fromSurface = array(record(analysis.placementSurfaceDiscovery)?.candidates)
    .map(record)
    .map((candidate) => stringValue(candidate?.publicUrl) ?? stringValue(candidate?.publicUrlPattern))
    .find(Boolean);
  if (fromSurface) return fromSurface;
  const placementClass = classifyWorkbookPlacementUrl(sourceUrl);
  return placementClass === "profile" || placementClass === "content" || placementClass === "forum" || placementClass === "query_based"
    ? sourceUrl
    : null;
}

function confidenceScore(analysisInput: unknown) {
  const analysis = record(analysisInput) ?? {};
  const preflight = readFreshLearningPreflight(analysis) ?? readRawPreflight(analysis);
  const base = preflight?.score ?? (analysis.confidence === "high" ? 80 : analysis.confidence === "medium" ? 55 : 25);
  const route = deriveSiteCandidateRoute(analysis);
  const gate = getSiteCandidateRegistrationGate(analysis, { allowCaptcha: true });
  return Math.max(0, Math.min(100, base + (route.route === "test_ready" ? 10 : 0) + (gate.canQueue ? 10 : 0)));
}

function rankActivationCandidates(candidates: MasterQualifiedCandidate[]) {
  const classRank: Record<MasterQualificationClass, number> = {
    ready_no_captcha: 0,
    ready_after_email_verification: 1,
    ready_with_captcha: 2,
    manual_terms_review: 3,
    retryable_browser: 4,
    blocked_missing_exact_contract: 5,
    blocked_auth_ambiguous: 6,
    existing_active: 7,
    unsupported: 8
  };
  return [...candidates].sort((left, right) =>
    classRank[left.classification] - classRank[right.classification] ||
    Number(right.publicCapable) - Number(left.publicCapable) ||
    Number(right.persistedFallbackCapable) - Number(left.persistedFallbackCapable) ||
    right.confidence - left.confidence ||
    left.domain.localeCompare(right.domain)
  );
}

function buildFailureClusters(candidates: MasterQualifiedCandidate[]) {
  const clusters = new Map<string, { key: string; count: number; classification: string; engine: string; captchaType: string; reason: string; domains: string[] }>();
  const readyClasses = new Set<MasterQualificationClass>(["ready_no_captcha", "ready_with_captcha", "ready_after_email_verification"]);
  for (const candidate of candidates.filter((item) => !readyClasses.has(item.classification) && item.classification !== "existing_active")) {
    const reason = normalizeReason(candidate.reasons[0] ?? candidate.preflightReason ?? candidate.classification);
    const key = `${candidate.classification}|${candidate.engine}|${candidate.captchaType}|${reason}`;
    const cluster = clusters.get(key) ?? { key, count: 0, classification: candidate.classification, engine: candidate.engine, captchaType: candidate.captchaType, reason, domains: [] };
    cluster.count += 1;
    if (cluster.domains.length < 10) cluster.domains.push(candidate.domain);
    clusters.set(key, cluster);
  }
  return [...clusters.values()].sort((left, right) => right.count - left.count || left.key.localeCompare(right.key));
}

function markdownCountTable(counts: Record<string, number>) {
  return ["| value | count |", "|---|---:|", ...Object.entries(sortCounts(counts)).map(([key, count]) => `| ${escapeCell(key)} | ${count} |`)].join("\n");
}

function candidateTable(candidates: MasterQualifiedCandidate[]) {
  return [
    "| domain | class | engine | confidence | captcha | public | persisted fallback | reason |",
    "|---|---|---|---:|---|---|---|---|",
    ...candidates.map((candidate) =>
      `| ${escapeCell(candidate.domain)} | ${candidate.classification} | ${escapeCell(candidate.engine)} | ${candidate.confidence} | ${escapeCell(candidate.captchaType)} | ${candidate.publicCapable ? "yes" : "no"} | ${candidate.persistedFallbackCapable ? "yes" : "no"} | ${escapeCell(candidate.reasons[0] ?? "")} |`
    )
  ].join("\n");
}

function readRawPreflight(analysisInput: unknown) {
  const value = record(record(analysisInput)?.learningPreflight);
  if (!value || typeof value.status !== "string" || typeof value.checkedAt !== "string") return null;
  return {
    status: value.status,
    score: typeof value.score === "number" ? value.score : 0,
    reason: stringValue(value.reason),
    signals: stringArray(value.signals)
  };
}

function extractExamples(analysisInput: unknown, schemaInput: unknown) {
  const analysis = record(analysisInput) ?? {};
  const schema = record(schemaInput) ?? {};
  const map = record(analysis.registrationMap);
  const links = array(map?.discoveredEntryLinks)
    .map(record)
    .map((item) => stringValue(item?.url))
    .filter((value): value is string => Boolean(value));
  return [...new Set([
    ...stringArray(schema.workbookExampleUrls),
    ...stringArray(record(analysis.workbookEvidence)?.publicUrlExamples),
    ...links
  ])].slice(0, 5);
}

function blockerTypes(registrationMap: Record<string, unknown> | null) {
  return array(registrationMap?.blockers)
    .map(record)
    .map((blocker) => stringValue(blocker?.type))
    .filter((value): value is string => Boolean(value));
}

function findDeepString(input: unknown, pattern: RegExp): string | null {
  const seen = new Set<unknown>();
  const queue = [input];
  while (queue.length) {
    const item = queue.shift();
    if (seen.has(item)) continue;
    seen.add(item);
    if (typeof item === "string" && pattern.test(item)) return item;
    if (Array.isArray(item)) queue.push(...item.slice(0, 50));
    else if (item && typeof item === "object") queue.push(...Object.values(item as Record<string, unknown>).slice(0, 50));
  }
  return null;
}

function isRetryableNetworkReason(reason: string | null | undefined) {
  return Boolean(reason && /timeout|network|fetch failed|HTTP 429|HTTP 503|browser|cooldown/i.test(reason));
}

function surfaceDisplay(surfaceType: string) {
  if (surfaceType === "website" || surfaceType === "homepage" || surfaceType === "profile_url") return "Website/Homepage";
  if (surfaceType === "about" || surfaceType === "bio" || surfaceType === "custom_profile_field") return "About/Bio";
  if (surfaceType === "signature") return "Signature";
  return surfaceType;
}

function normalizeReason(input: string) {
  return input
    .replace(/https?:\/\/[^\s)]+/gi, "<url>")
    .replace(/\b(?:[a-z0-9-]+\.)+[a-z]{2,}\b/gi, "<domain>")
    .replace(/\s+/g, " ")
    .slice(0, 160);
}

function countBy<T>(items: T[], key: (item: T) => string) {
  const counts: Record<string, number> = {};
  for (const item of items) counts[key(item)] = (counts[key(item)] ?? 0) + 1;
  return sortCounts(counts);
}

function sortCounts(counts: Record<string, number>) {
  return Object.fromEntries(Object.entries(counts).sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0])));
}

function escapeCell(value: string) {
  return value.replaceAll("|", "\\|").replace(/\s+/g, " ").trim();
}

function record(input: unknown): Record<string, unknown> | null {
  return input && typeof input === "object" && !Array.isArray(input) ? input as Record<string, unknown> : null;
}

function array(input: unknown): unknown[] {
  return Array.isArray(input) ? input : [];
}

function stringArray(input: unknown): string[] {
  return Array.isArray(input) ? input.filter((value): value is string => typeof value === "string" && value.trim().length > 0) : [];
}

function stringValue(input: unknown): string | null {
  return typeof input === "string" && input.trim().length > 0 ? input.trim() : null;
}
