import { createHash } from "node:crypto";
import { normalizeDomain } from "@veriflow/shared";
import { readFreshLearningPreflight } from "./learning-candidate-preflight";
import { hasSprint500PersistedOnlyPublicProfileRelaxation } from "./sprint500-persisted-registration-policy";

export interface Sprint500CandidateSite {
  id: string;
  domain: string;
  url: string;
  status: string;
  automationAllowed: boolean;
  permissionSource: string | null;
  requiresEmail?: boolean;
  requiresCaptcha?: boolean;
  requiresProxy?: boolean;
  disabledUntil?: Date | string | null;
  notes?: string | null;
  permissionEvidence?: Array<{ id: string }>;
  placements?: Array<{ id: string }>;
}

export interface Sprint500CandidateScenario {
  status?: string | null;
  schema?: unknown;
  lastSmokeStatus?: string | null;
}

export interface Sprint500CandidateBatch {
  source: string;
}

export interface Sprint500Candidate {
  id: string;
  domain: string;
  url: string;
  status: string;
  testStatus: string;
  reason?: string | null;
  analysis: unknown;
  draftSchema?: unknown;
  updatedAt?: Date | string;
  batch?: Sprint500CandidateBatch | null;
  site: Sprint500CandidateSite | null;
  scenario: Sprint500CandidateScenario | null;
}

export interface Sprint500CandidateClassification {
  candidateId: string;
  siteId: string | null;
  domain: string;
  normalizedDomain: string;
  stage: 1 | 2 | 3 | 4;
  eligible: boolean;
  deferred: boolean;
  deferredReason: string | null;
  rank: number;
  platformTypes: string[];
  placementType: string;
  routeContract: string | null;
  exactRouteReady: boolean;
  publicExampleCount: number;
  requiresEmail: boolean;
  requiresCaptcha: boolean;
  requiresProxy: boolean;
  hasPermissionEvidence: boolean;
  automationAllowed: boolean;
  readiness: Sprint500Readiness;
  readinessReason: string | null;
}

export type Sprint500Readiness =
  | "placement_ready"
  | "mapping_ready"
  | "registration_ready"
  | "captcha_registration_ready"
  | "viable"
  | "needs_preflight"
  | "individual_scenario_required"
  | "adapter_required"
  | "blocked"
  | "cooldown"
  | "auth_wall";

export interface Sprint500WaveSelection {
  digest: string;
  classified: Sprint500CandidateClassification[];
  permissionCandidates: Sprint500CandidateClassification[];
  eligible: Sprint500CandidateClassification[];
  selected: Sprint500CandidateClassification[];
  deferred: Sprint500CandidateClassification[];
  skipped: Record<string, number>;
  families: Array<{ key: string; count: number; selected: number; priority: number; examples: string[] }>;
}

export interface Sprint500PermissionEntry {
  domain: string;
  evidenceType: "public-registration-reviewed";
  evidenceReference: string;
  note: string;
}

export interface Sprint500SelectionOptions {
  limit: number;
  now?: Date;
  sourcePrefix?: string | null;
  stage?: number | null;
}

const FAST_DEFER_PATTERNS: Array<{ code: string; pattern: RegExp }> = [
  { code: "phone_required", pattern: /\b(?:phone|sms|mobile|telephone|номер\s+телефон|телефон)\b/i },
  { code: "oauth_only", pattern: /\b(?:oauth|google\s+login|facebook\s+login|social\s+login|sign\s+in\s+with|войти\s+через)\b/i },
  { code: "paid_required", pattern: /\b(?:paid|pricing|billing|payment|subscription|tariff|тариф|платн|оплат)\b/i },
  { code: "manual_moderation", pattern: /\b(?:manual\s+moderation|requires\s+approval|moderation|модерац|ручн(?:ая|ое)\s+провер)\b/i },
  { code: "access_blocked_403_429", pattern: /\b(?:403|429|forbidden|too\s+many\s+requests|rate\s*limit|access\s+denied|blocked|banned|доступ\s+запрещ|заблок)\b/i },
  { code: "email_confirmation_timeout", pattern: /\b(?:email\s+timeout|confirmation\s+(?:email|mail)|verification\s+(?:email|mail)|magic\s+link|imap|mailbox|письм|подтвержд\w*\s+почт|почт\w*\s+подтвержд)\b/i },
  { code: "unsupported_captcha", pattern: /\b(?:unsupported\s+captcha|captcha_unknown|captcha\s+unknown|unknown\s+captcha|funcaptcha|arkose|geetest|unsupported\s+(?:recaptcha|hcaptcha|turnstile))\b/i },
  { code: "unclear_form", pattern: /\b(?:unclear\s+form|unknown\s+form|no\s+registration\s+form|missing\s+registration\s+form|form\s+not\s+found|cannot\s+find\s+.*form|непонятн\w*\s+форм|форма\s+не\s+найд)\b/i }
];

export function selectSprint500Wave(
  candidates: Sprint500Candidate[],
  options: Sprint500SelectionOptions
): Sprint500WaveSelection {
  const now = options.now ?? new Date();
  const classifications = candidates
    .filter((candidate) => sourceMatches(candidate, options.sourcePrefix))
    .map((candidate) => classifySprint500Candidate(candidate, now));
  const skipped: Record<string, number> = {};
  const bestByDomain = new Map<string, Sprint500CandidateClassification>();
  const permissionByDomain = new Map<string, Sprint500CandidateClassification>();

  for (const item of classifications) {
    if (item.siteId && item.normalizedDomain) {
      const previousPermissionCandidate = permissionByDomain.get(item.normalizedDomain);
      if (!previousPermissionCandidate || compareSprint500Rank(item, previousPermissionCandidate) < 0) {
        permissionByDomain.set(item.normalizedDomain, item);
      }
    }
    if (!item.eligible) {
      increment(skipped, item.deferredReason ?? "not_eligible");
      continue;
    }
    if (options.stage && item.stage !== options.stage) {
      increment(skipped, `stage_${item.stage}_not_requested`);
      continue;
    }
    if (item.deferred) {
      increment(skipped, item.deferredReason ?? "deferred");
      continue;
    }
    const previous = bestByDomain.get(item.normalizedDomain);
    if (!previous || compareSprint500Rank(item, previous) < 0) {
      bestByDomain.set(item.normalizedDomain, item);
    }
  }

  const eligible = [...bestByDomain.values()].sort(compareSprint500Rank);
  const selected = eligible.slice(0, options.limit);
  const selectedIds = new Set(selected.map((item) => item.candidateId));
  const permissionCandidates = [...permissionByDomain.values()]
    .sort((left, right) => left.normalizedDomain.localeCompare(right.normalizedDomain));
  const deferred = classifications
    .filter((item) => item.eligible && item.deferred)
    .sort(compareSprint500Rank);

  return {
    digest: sprint500WorkbookDigest(permissionCandidates.map((item) => item.normalizedDomain)),
    classified: classifications,
    permissionCandidates,
    eligible,
    selected,
    deferred,
    skipped: sortCounts(skipped),
    families: summarizeSprint500Families(eligible, selectedIds)
  };
}

export function classifySprint500Candidate(candidate: Sprint500Candidate, now = new Date()): Sprint500CandidateClassification {
  const site = candidate.site;
  const normalizedDomain = normalizeDomain(candidate.domain);
  const analysis = readRecord(candidate.analysis);
  const workbookMetadata = readRecord(analysis?.workbookMetadata);
  const instructionEvidence = readRecord(analysis?.workbookInstructionEvidence);
  const capabilities = readRecord(analysis?.capabilities);
  const registrationMap = readRecord(analysis?.registrationMap);
  const learningPreflight = readRecord(readFreshLearningPreflight(analysis, now));
  const admission = readRecord(analysis?.admission);
  const registrationAdmission = readRecord(admission?.registration);
  const authenticatedPlacement = readRecord(admission?.authenticatedPlacement);
  const registrationProbe = readRecord(analysis?.registrationProbe);
  const authenticatedMapping = readRecord(analysis?.authenticatedMapping);
  const platformTypes = stringArray(workbookMetadata?.linkTypes);
  const placementType = stringValue(instructionEvidence?.placementType) ?? stringValue(registrationMap?.mode) ?? "unknown";
  const routeContract = stringValue(instructionEvidence?.routeContract);
  const exactRouteReady = booleanValue(instructionEvidence?.exactRouteReady);
  const publicExampleCount = stringArray(workbookMetadata?.publicExamples).length;
  const requiresCaptcha = site?.requiresCaptcha === true || capabilities?.captchaDetected === true || capabilities?.botChallengeDetected === true;
  const requiresEmail = site?.requiresEmail === true || capabilities?.emailConfirmationLikely === true;
  const requiresProxy = site?.requiresProxy === true;
  const hasPermissionEvidence = Boolean(site?.permissionEvidence?.length);
  const automationAllowed = site?.automationAllowed === true;
  const stage = sprint500CandidateStage(candidate);
  const readiness = sprint500Readiness({
    learningPreflight,
    admission,
    registrationAdmission,
    authenticatedPlacement,
    registrationProbe,
    authenticatedMapping,
    siteDisabledUntil: site?.disabledUntil,
    now,
    familyPreflightBlocked: isSprint500FamilyPreflightBlocked(analysis, now),
    familyPreflightReason: familyPreflightBlockedReason(analysis),
    persistedOnlyPublicProfileRelaxation: hasSprint500PersistedOnlyPublicProfileRelaxation(analysis)
  });

  let eligible = true;
  let deferredReason: string | null = null;
  if (!site) {
    eligible = false;
    deferredReason = "site_missing";
  } else if (!candidate.scenario) {
    eligible = false;
    deferredReason = "scenario_missing";
  } else if (!normalizedDomain) {
    eligible = false;
    deferredReason = "invalid_domain";
  } else if (["invalid", "duplicate", "promoted"].includes(candidate.status)) {
    eligible = false;
    deferredReason = `candidate_${candidate.status}`;
  } else if (["active", "placement_only"].includes(site.status) || (site.placements?.length ?? 0) > 0) {
    eligible = false;
    deferredReason = "already_placed_or_active";
  } else if (site.disabledUntil && new Date(site.disabledUntil).getTime() > now.getTime()) {
    eligible = false;
    deferredReason = "site_cooldown_active";
  }

  const fastDeferred = eligible ? fastDeferredReason(candidate) : null;
  const readinessDeferred = eligible ? deferredReasonForReadiness(readiness) : null;
  const deferred = Boolean(fastDeferred ?? readinessDeferred);
  const rank = sprint500Rank({
    exactRouteReady,
    routeContract,
    placementType,
    platformTypes,
    publicExampleCount,
    requiresCaptcha,
    requiresEmail,
    requiresProxy,
    hasPermissionEvidence,
    automationAllowed,
    stage,
    readiness: readiness.status
  });

  return {
    candidateId: candidate.id,
    siteId: site?.id ?? null,
    domain: candidate.domain,
    normalizedDomain,
    eligible,
    deferred,
    deferredReason: deferredReason ?? fastDeferred ?? readinessDeferred,
    rank,
    platformTypes,
    placementType,
    routeContract,
    exactRouteReady,
    publicExampleCount,
    requiresEmail,
    requiresCaptcha,
    requiresProxy,
    hasPermissionEvidence,
    automationAllowed,
    readiness: readiness.status,
    readinessReason: readiness.reason,
    stage
  };
}

export function buildSprint500PermissionEntries(input: {
  candidates: Sprint500CandidateClassification[];
  digest: string;
  note?: string;
}): Sprint500PermissionEntry[] {
  const note = input.note?.trim() || "Management workbook authorized Sprint 500 email registration and saved plain URL placement.";
  const byDomain = new Map<string, Sprint500CandidateClassification>();
  for (const candidate of input.candidates) {
    if (!candidate.siteId || !candidate.normalizedDomain) continue;
    const previous = byDomain.get(candidate.normalizedDomain);
    if (!previous || compareSprint500Rank(candidate, previous) < 0) {
      byDomain.set(candidate.normalizedDomain, candidate);
    }
  }
  return [...byDomain.values()]
    .sort((left, right) => left.normalizedDomain.localeCompare(right.normalizedDomain))
    .map((candidate) => ({
      domain: candidate.normalizedDomain,
      evidenceType: "public-registration-reviewed" as const,
      evidenceReference: `workbook:${input.digest}`,
      note
    }));
}

export function sprint500WorkbookDigest(domains: string[]) {
  const normalized = [...new Set(domains.map(normalizeDomain).filter(Boolean))].sort();
  return createHash("sha256")
    .update(JSON.stringify({ version: 1, domains: normalized }))
    .digest("hex");
}

export function sprint500CoordinatorChunks(selected: Sprint500CandidateClassification[], chunkSize = 10) {
  const size = Math.max(1, Math.min(100, Math.floor(chunkSize)));
  const chunks: Sprint500CandidateClassification[][] = [];
  for (let index = 0; index < selected.length; index += size) {
    chunks.push(selected.slice(index, index + size));
  }
  return chunks;
}

function sourceMatches(candidate: Sprint500Candidate, sourcePrefix: string | null | undefined) {
  const prefix = sourcePrefix?.trim();
  if (!prefix) return true;
  return candidate.batch?.source?.startsWith(prefix) === true;
}

function sprint500Rank(input: {
  exactRouteReady: boolean;
  routeContract: string | null;
  placementType: string;
  platformTypes: string[];
  publicExampleCount: number;
  requiresCaptcha: boolean;
  requiresEmail: boolean;
  requiresProxy: boolean;
  hasPermissionEvidence: boolean;
  automationAllowed: boolean;
  stage: 1 | 2 | 3 | 4;
  readiness: Sprint500Readiness;
}) {
  let rank = 0;
  rank += sprint500ReadinessRank(input.readiness);
  if (input.exactRouteReady) rank += 10_000;
  if (input.routeContract) rank += 8_000;
  if (input.placementType === "profile") rank += 3_000;
  if (input.placementType === "content" || input.placementType === "direct_submission") rank += 2_500;
  if (input.placementType === "registration") rank += 1_500;
  rank += Math.min(input.publicExampleCount, 5) * 500;
  rank += input.platformTypes.some((value) => /форум|forum|phpbb|xenforo|discuz|mybb|vbulletin|smf/i.test(value)) ? 700 : 0;
  rank += input.platformTypes.length ? 250 : 0;
  if (input.hasPermissionEvidence) rank += 300;
  if (input.automationAllowed) rank += 200;
  rank += (5 - input.stage) * 100;
  if (!input.requiresCaptcha) rank += 120;
  if (!input.requiresProxy) rank += 80;
  if (!input.requiresEmail) rank += 40;
  return rank;
}

function sprint500Readiness(input: {
  learningPreflight: Record<string, unknown> | null;
  admission: Record<string, unknown> | null;
  registrationAdmission: Record<string, unknown> | null;
  authenticatedPlacement: Record<string, unknown> | null;
  registrationProbe: Record<string, unknown> | null;
  authenticatedMapping: Record<string, unknown> | null;
  siteDisabledUntil?: Date | string | null;
  now: Date;
  familyPreflightBlocked: boolean;
  familyPreflightReason: string | null;
  persistedOnlyPublicProfileRelaxation: boolean;
}): { status: Sprint500Readiness; reason: string | null } {
  if (input.siteDisabledUntil && new Date(input.siteDisabledUntil).getTime() > input.now.getTime()) {
    return { status: "cooldown", reason: "site disabledUntil is still active" };
  }
  if (input.familyPreflightBlocked) {
    return { status: "blocked", reason: input.familyPreflightReason ?? "fresh family preflight block is active" };
  }
  if (input.registrationProbe?.status === "registered" && input.authenticatedPlacement?.exactMappingReady === true) {
    return { status: "placement_ready", reason: "registered account and exact authenticated placement canary are ready" };
  }
  if (input.registrationProbe?.status === "registered") {
    const mappingStatus = stringValue(input.authenticatedMapping?.status);
    if (mappingStatus === "mapped") return { status: "adapter_required", reason: "authenticated mapping exists but exact placement canary is not compiled" };
    return { status: "mapping_ready", reason: "registered account is ready for authenticated mapping" };
  }

  const readyWithoutCaptcha = input.registrationAdmission?.readyWithoutCaptcha === true || input.registrationAdmission?.ready === true;
  const readyWithCaptcha = input.registrationAdmission?.readyWithCaptcha === true;
  const adapter = stringValue(input.admission?.registrationAdapter);
  if (readyWithoutCaptcha || readyWithCaptcha) {
    if (isGenericRegistrationAdapter(adapter)) {
      return { status: "adapter_required", reason: "generic registration adapter needs a family-specific adapter before staged registration" };
    }
    return {
      status: readyWithCaptcha ? "captcha_registration_ready" : "registration_ready",
      reason: input.persistedOnlyPublicProfileRelaxation
        ? "exact registration schema is ready under Sprint 500 persisted-only public-profile relaxation"
        : readyWithCaptcha ? "exact CAPTCHA registration schema is ready" : "exact registration schema is ready"
    };
  }

  const preflightStatus = stringValue(input.learningPreflight?.status);
  const preflightReason = stringValue(input.learningPreflight?.reason);
  if (preflightStatus === "viable") {
    return { status: "viable", reason: preflightReason ?? "actionable public placement path detected; registration adapter still needs admission" };
  }
  if (preflightStatus === "individual_scenario_required") {
    return { status: "individual_scenario_required", reason: preflightReason };
  }
  if (preflightStatus === "cooldown") return { status: "cooldown", reason: preflightReason };
  if (preflightStatus === "auth_wall") return { status: "auth_wall", reason: preflightReason };
  if (preflightStatus === "terminal_blocked") return { status: "blocked", reason: preflightReason };
  if (input.learningPreflight?.strategyVersion === 2) return { status: "blocked", reason: preflightReason ?? "fresh preflight did not produce a runnable route" };
  return { status: "needs_preflight", reason: "fresh bounded read-only preflight is required" };
}

function deferredReasonForReadiness(input: { status: Sprint500Readiness; reason: string | null }) {
  if (input.status === "blocked") return sprint500BlockedReason(input.reason);
  if (input.status === "cooldown") return "cooldown";
  if (input.status === "auth_wall") return "auth_wall";
  if (input.status === "individual_scenario_required") return "individual_scenario_required";
  if (input.status === "viable") return "adapter_required";
  if (input.status === "adapter_required") return "adapter_required";
  return null;
}

function sprint500BlockedReason(reason: string | null) {
  const text = reason ?? "";
  if (/captcha/i.test(text)) return "captcha_deferred";
  if (/bot challenge/i.test(text)) return "bot_challenge";
  if (/(?:404|410|451|no current registration|missing registration|form)/i.test(text)) return "unclear_form";
  if (/403|429|forbidden|blocked|access denied/i.test(text)) return "access_blocked_403_429";
  return "blocked_by_preflight";
}

function sprint500ReadinessRank(readiness: Sprint500Readiness) {
  switch (readiness) {
    case "placement_ready":
      return 50_000;
    case "mapping_ready":
      return 40_000;
    case "registration_ready":
      return 30_000;
    case "captcha_registration_ready":
      return 25_000;
    case "viable":
      return -18_000;
    case "needs_preflight":
      return 5_000;
    case "individual_scenario_required":
      return -20_000;
    case "adapter_required":
      return -25_000;
    case "cooldown":
      return -30_000;
    case "auth_wall":
      return -35_000;
    case "blocked":
      return -40_000;
  }
}

function isGenericRegistrationAdapter(adapter: string | null) {
  return adapter === "generic_exact_registration_v1" || adapter?.startsWith("generic_") === true;
}

function familyPreflightBlockedReason(analysis: unknown) {
  const familyPreflight = readRecord(readRecord(analysis)?.familyPreflight);
  return stringValue(familyPreflight?.reason) ?? stringValue(familyPreflight?.status);
}

function isSprint500FamilyPreflightBlocked(analysis: unknown, now: Date) {
  const familyPreflight = readRecord(readRecord(analysis)?.familyPreflight);
  if (familyPreflight?.status !== "blocked" || typeof familyPreflight.expiresAt !== "string") return false;
  const expiresAt = new Date(familyPreflight.expiresAt);
  return Number.isFinite(expiresAt.getTime()) && expiresAt > now;
}

function compareSprint500Rank(left: Sprint500CandidateClassification, right: Sprint500CandidateClassification) {
  return right.rank - left.rank || left.normalizedDomain.localeCompare(right.normalizedDomain);
}

function fastDeferredReason(candidate: Sprint500Candidate) {
  const analysis = readRecord(candidate.analysis);
  const registrationMap = readRecord(analysis?.registrationMap);
  const workbookInstructionEvidence = readRecord(analysis?.workbookInstructionEvidence);
  const haystack = [
    candidate.reason,
    candidate.site?.notes,
    stringValue(analysis?.reason),
    ...stringArray(workbookInstructionEvidence?.blockers),
    ...registrationBlockerText(registrationMap)
  ].filter(Boolean).join("\n");
  for (const rule of FAST_DEFER_PATTERNS) {
    if (rule.pattern.test(haystack)) return rule.code;
  }
  return null;
}

export function sprint500CandidateStage(candidate: Sprint500Candidate): 1 | 2 | 3 | 4 {
  const schema = readRecord(candidate.scenario?.schema) ?? readRecord(candidate.draftSchema);
  const recipe = readRecord(schema?.placementRecipe);
  const analysis = readRecord(candidate.analysis);
  const metadata = readRecord(analysis?.workbookMetadata);
  const instructionEvidence = readRecord(analysis?.workbookInstructionEvidence);
  const registrationMap = readRecord(analysis?.registrationMap);
  const examples = uniqueStrings([
    ...stringArray(schema?.workbookExampleUrls),
    ...stringArray(schema?.noLegacyTemplateWorkbookExampleUrls),
    ...stringArray(instructionEvidence?.publicUrlExamples),
    ...stringArray(metadata?.publicExamples),
    ...discoveredEntryUrls(registrationMap)
  ]).filter(isUsefulPlacementExampleUrl);
  const placementType = String(
    recipe?.placementType ??
    instructionEvidence?.placementType ??
    registrationMap?.mode ??
    classifyExamples(examples)
  );
  const hasInstruction = stringArray(metadata?.sourceSheets).some((sheet) => /instruction|инструкц/i.test(sheet));
  const directProfile = registrationMap?.mode === "direct_submission" && placementType === "profile";
  if (hasInstruction || directProfile) return 1;
  if (placementType === "profile") return 2;
  if (["content", "forum", "query_based", "article", "direct_submission"].includes(placementType)) return 3;
  return 4;
}

function registrationBlockerText(registrationMap: Record<string, unknown> | null) {
  const blockers = Array.isArray(registrationMap?.blockers) ? registrationMap.blockers : [];
  return blockers.flatMap((blocker) => {
    const record = readRecord(blocker);
    return record ? [stringValue(record.type), stringValue(record.message)].filter(Boolean) : [String(blocker)];
  });
}

function discoveredEntryUrls(registrationMap: Record<string, unknown> | null) {
  const links = Array.isArray(registrationMap?.discoveredEntryLinks) ? registrationMap.discoveredEntryLinks : [];
  return links
    .map((entry) => stringValue(readRecord(entry)?.url))
    .filter((value): value is string => Boolean(value));
}

function classifyExamples(examples: string[]) {
  if (examples.some((url) => /(?:^|\/)(?:member|profile|user|users|u|author|account|space|people)\b|[?&](?:uid|user|author|member)=/i.test(url))) return "profile";
  if (examples.some((url) => /(?:^|\/)(?:forum|forums|topic|thread|viewtopic|showthread|posts?)\b/i.test(url))) return "forum";
  if (examples.some((url) => /(?:^|\/)(?:blog|post|article|story|note|entry|news)\b/i.test(url))) return "content";
  return "unknown";
}

function isUsefulPlacementExampleUrl(input: string) {
  try {
    const url = new URL(input);
    return ["http:", "https:"].includes(url.protocol) && Boolean(url.hostname);
  } catch {
    return false;
  }
}

function summarizeSprint500Families(
  candidates: Sprint500CandidateClassification[],
  selectedIds: Set<string>
) {
  const families = new Map<string, { count: number; selected: number; priority: number; examples: Set<string> }>();
  for (const candidate of candidates) {
    const key = candidate.routeContract ??
      (candidate.platformTypes.length ? candidate.platformTypes.join("+") : candidate.placementType || "unknown");
    const current = families.get(key) ?? { count: 0, selected: 0, priority: familyPriority(key), examples: new Set<string>() };
    current.count += 1;
    if (selectedIds.has(candidate.candidateId)) current.selected += 1;
    if (current.examples.size < 8) current.examples.add(candidate.domain);
    families.set(key, current);
  }
  return [...families.entries()]
    .map(([key, value]) => ({
      key,
      count: value.count,
      selected: value.selected,
      priority: value.priority,
      examples: [...value.examples].sort()
    }))
    .sort((left, right) => right.selected - left.selected || right.priority - left.priority || right.count - left.count || left.key.localeCompare(right.key));
}

function familyPriority(key: string) {
  if (key.startsWith("workbook_platform_contract:")) return 3;
  if (/\b(?:phpbb|xenforo|discuz|mybb|vbulletin|smf|forum|форум)\b/i.test(key)) return 2;
  if (key && key !== "unknown") return 1;
  return 0;
}

function increment(counts: Record<string, number>, key: string) {
  counts[key] = (counts[key] ?? 0) + 1;
}

function sortCounts(counts: Record<string, number>) {
  return Object.fromEntries(Object.entries(counts).sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0])));
}

function readRecord(input: unknown): Record<string, unknown> | null {
  return input && typeof input === "object" && !Array.isArray(input) ? input as Record<string, unknown> : null;
}

function stringValue(input: unknown) {
  return typeof input === "string" && input.trim() ? input.trim() : null;
}

function stringArray(input: unknown) {
  return Array.isArray(input) ? input.filter((value): value is string => typeof value === "string" && value.trim().length > 0) : [];
}

function uniqueStrings(values: string[]) {
  return [...new Set(values.filter(Boolean))];
}

function booleanValue(input: unknown) {
  return input === true || input === "true";
}
