import { normalizeDomain } from "@veriflow/shared";
import { deriveCommunityProfileMappingRoutes } from "./authenticated-mapping-probe";
import type { LinkbuildingCandidate } from "./linkbuilding-workbook";
import { deriveCommunityRegistrationEntryUrls } from "./learning-preflight-entry";
import { buildPlacementRecipeFromExamples, type PlacementRecipe } from "./placement-recipe";

export interface WorkbookInstructionEvidence {
  actionable: boolean;
  confidence: number;
  score: number;
  placementType: "profile" | "content" | "unknown";
  registrationUrls: string[];
  loginUrls: string[];
  editUrls: string[];
  contentSubmitUrls: string[];
  publicUrlExamples: string[];
  fieldKinds: Array<"title" | "bio" | "website" | "content">;
  noRegistration: boolean;
  emailConfirmationLikely: boolean;
  blockers: string[];
  sourceSheets: string[];
  exactRouteReady: boolean;
  routeContract?: string;
}

export interface WorkbookInstructionCompilation {
  evidence: WorkbookInstructionEvidence;
  recipe: PlacementRecipe | null;
}

const TITLE_SELECTORS = [
  "input[name*='title' i]",
  "input[id*='title' i]",
  "input[placeholder*='title' i]",
  "input[name*='name' i]"
];
const BIO_SELECTORS = [
  "textarea[name*='bio' i]",
  "textarea[id*='bio' i]",
  "textarea[name*='about' i]",
  "textarea[id*='about' i]",
  "textarea[name*='description' i]",
  "textarea[id*='description' i]",
  "[contenteditable='true']"
];
const WEBSITE_SELECTORS = [
  "input[type='url']",
  "input[name*='website' i]",
  "input[id*='website' i]",
  "input[name*='homepage' i]",
  "input[id*='homepage' i]",
  "input[name*='url' i]",
  "input[id*='url' i]",
  "input[name*='link' i]",
  "input[id*='link' i]"
];
const CONTENT_SELECTORS = [
  "textarea[name*='content' i]",
  "textarea[id*='content' i]",
  "textarea[name*='body' i]",
  "textarea[id*='body' i]",
  "textarea[name*='article' i]",
  "textarea[id*='article' i]",
  "textarea[name*='post' i]",
  "textarea[id*='post' i]",
  "[contenteditable='true']"
];
const SUBMIT_SELECTORS = [
  "button[type='submit']",
  "input[type='submit']",
  "button:has-text('Save')",
  "button:has-text('Publish')",
  "button:has-text('Create')",
  "button:has-text('Submit')"
];

export function compileWorkbookInstructionRecipe(candidate: LinkbuildingCandidate): WorkbookInstructionCompilation {
  const sourceTexts = instructionTexts(candidate);
  const haystack = sourceTexts.join("\n").toLowerCase();
  const publicUrlExamples = relatedWorkflowUrls(candidate.exampleUrls, candidate.domain).slice(0, 5);
  const safeCandidate = publicUrlExamples.length === candidate.exampleUrls.length ? candidate : { ...candidate, exampleUrls: publicUrlExamples };
  const platformContract = deriveWorkbookPlatformContract(safeCandidate);
  const placementType = platformContract ? "profile" : resolvePlacementType(candidate, haystack);
  const noRegistration = hasNoRegistrationSignal(haystack);
  const emailConfirmationLikely = /подтверд[а-яё]*\s+(?:электронн[а-яё]*\s+)?почт|confirm(?:ation)?\s+(?:the\s+)?email|email\s+confirm/i.test(haystack);
  const fieldKinds = platformContract ? ["bio", "website"] as WorkbookInstructionEvidence["fieldKinds"] : resolveFieldKinds(haystack, placementType);
  const instructionUrls = classifyInstructionUrls(candidate, sourceTexts, placementType);
  const explicitRegistrationUrls = relatedWorkflowUrls(candidate.registrationUrls ?? [], candidate.domain);
  const explicitPlacementRoutes = classifyExplicitPlacementUrls(
    relatedWorkflowUrls(candidate.placementUrls ?? [], candidate.domain),
    placementType
  );
  const classifiedUrls = {
    registrationUrls: uniqueStrings([
      ...instructionUrls.registrationUrls,
      ...explicitRegistrationUrls,
      ...(platformContract?.registrationUrls ?? [])
    ]),
    loginUrls: instructionUrls.loginUrls,
    editUrls: uniqueStrings([...instructionUrls.editUrls, ...explicitPlacementRoutes.editUrls, ...(platformContract?.editUrls ?? [])]),
    contentSubmitUrls: uniqueStrings([...instructionUrls.contentSubmitUrls, ...explicitPlacementRoutes.contentSubmitUrls])
  };
  const containsUnsafeStructuredUrl = [
    ...(candidate.exampleUrls ?? []),
    ...(candidate.registrationUrls ?? []),
    ...(candidate.placementUrls ?? [])
  ].some((url) => !isRelatedWorkflowUrl(url, candidate.domain));
  const containsUnsupportedCaptchaType = (candidate.captchaTypes ?? []).some((value) => normalizeWorkbookCaptchaKinds([value]).length === 0);
  const blockers = uniqueStrings([
    ...resolveInstructionBlockers(candidate, haystack),
    ...(containsUnsafeStructuredUrl ? ["cross_site_workflow_url"] : []),
    ...(containsUnsupportedCaptchaType ? ["unsupported_captcha_type"] : [])
  ]);
  const actionable =
    (Boolean(platformContract) || sourceTexts.some(isActionableInstructionText)) &&
    (noRegistration || classifiedUrls.registrationUrls.length > 0 || classifiedUrls.editUrls.length > 0 || classifiedUrls.contentSubmitUrls.length > 0 || fieldKinds.length > 0);
  const confidence = resolveInstructionConfidence({
    actionable,
    noRegistration,
    publicUrlExamples,
    registrationUrls: classifiedUrls.registrationUrls,
    editUrls: classifiedUrls.editUrls,
    contentSubmitUrls: classifiedUrls.contentSubmitUrls,
    fieldKinds,
    blockers
  });
  const score = instructionEvidenceScore(candidate, {
    actionable,
    confidence,
    registrationUrls: classifiedUrls.registrationUrls,
    editUrls: classifiedUrls.editUrls,
    contentSubmitUrls: classifiedUrls.contentSubmitUrls,
    publicUrlExamples,
    fieldKinds,
    blockers
  });
  const exactRouteReady = Boolean(
    actionable &&
    blockers.length === 0 &&
    publicUrlExamples.length > 0 &&
    (noRegistration || classifiedUrls.registrationUrls.length > 0) &&
    (classifiedUrls.editUrls.length > 0 || classifiedUrls.contentSubmitUrls.length > 0)
  );
  const evidence: WorkbookInstructionEvidence = {
    actionable,
    confidence,
    score,
    placementType,
    registrationUrls: classifiedUrls.registrationUrls,
    loginUrls: classifiedUrls.loginUrls,
    editUrls: classifiedUrls.editUrls,
    contentSubmitUrls: classifiedUrls.contentSubmitUrls,
    publicUrlExamples,
    fieldKinds,
    noRegistration,
    emailConfirmationLikely,
    blockers,
    sourceSheets: candidate.sourceSheets,
    exactRouteReady,
    ...(platformContract ? { routeContract: `workbook_platform_contract:${platformContract.family}` } : {})
  };

  return {
    evidence,
    recipe: actionable && blockers.length === 0 ? buildInstructionRecipe(candidate, evidence) : null
  };
}

export function isInstructionEvidenceCandidate(candidate: LinkbuildingCandidate, minimumConfidence = 0.75) {
  const { evidence, recipe } = compileWorkbookInstructionRecipe(candidate);
  return Boolean(recipe && evidence.exactRouteReady && evidence.confidence >= minimumConfidence);
}

function buildInstructionRecipe(candidate: LinkbuildingCandidate, evidence: WorkbookInstructionEvidence): PlacementRecipe {
  const base = buildPlacementRecipeFromExamples(candidate.url, evidence.publicUrlExamples) ?? {};
  const fieldSelectors = {
    title: uniqueStrings([...(base.fieldSelectors?.title ?? []), ...(evidence.fieldKinds.includes("title") ? TITLE_SELECTORS : [])]),
    bio: uniqueStrings([...(base.fieldSelectors?.bio ?? []), ...(evidence.fieldKinds.includes("bio") ? BIO_SELECTORS : [])]),
    website: uniqueStrings([...(base.fieldSelectors?.website ?? []), ...(evidence.fieldKinds.includes("website") ? WEBSITE_SELECTORS : [])]),
    content: uniqueStrings([...(base.fieldSelectors?.content ?? []), ...(evidence.fieldKinds.includes("content") ? CONTENT_SELECTORS : [])])
  };
  const explicitSubmitUrls = evidence.noRegistration
    ? uniqueStrings([...evidence.contentSubmitUrls, candidate.url])
    : evidence.contentSubmitUrls;

  return {
    ...base,
    version: 2,
    placementType: evidence.placementType === "unknown" ? base.placementType ?? "unknown" : evidence.placementType,
    fingerprint: `workbook_instruction:${evidence.placementType}`,
    source: "manual",
    confidence: evidence.confidence,
    exactRouteReady: evidence.exactRouteReady,
    ...(evidence.routeContract ? { routeContract: evidence.routeContract } : {}),
    registrationUrls: uniqueStrings([...evidence.registrationUrls, ...(base.registrationUrls ?? [])]),
    loginUrls: uniqueStrings([...evidence.loginUrls, ...(base.loginUrls ?? [])]),
    editUrls: uniqueStrings([...evidence.editUrls, ...(base.editUrls ?? [])]),
    contentSubmitUrls: uniqueStrings([...evidence.contentSubmitUrls, ...(base.contentSubmitUrls ?? [])]),
    submitUrls: uniqueStrings([...explicitSubmitUrls, ...(base.submitUrls ?? [])]),
    publicUrlExamples: evidence.publicUrlExamples,
    titleSelectors: uniqueStrings([...(base.titleSelectors ?? []), ...fieldSelectors.title]),
    descriptionSelectors: uniqueStrings([...(base.descriptionSelectors ?? []), ...fieldSelectors.bio, ...fieldSelectors.content]),
    linkSelectors: uniqueStrings([...(base.linkSelectors ?? []), ...fieldSelectors.website]),
    submitSelectors: uniqueStrings([...(base.submitSelectors ?? []), ...SUBMIT_SELECTORS]),
    requiresEmail: evidence.noRegistration ? false : candidate.requiresEmail || evidence.emailConfirmationLikely,
    captchaKinds: normalizeWorkbookCaptchaKinds(candidate.captchaTypes ?? []),
    fieldSelectors
  };
}

function normalizeWorkbookCaptchaKinds(values: string[]) {
  return uniqueStrings(values.flatMap((value) => {
    const normalized = value.toLowerCase().replace(/[^a-z0-9]+/g, "_");
    if (normalized.includes("turnstile")) return ["turnstile"];
    if (normalized.includes("hcaptcha")) return ["hcaptcha"];
    if (normalized.includes("enterprise") && normalized.includes("recaptcha")) return ["recaptcha_v2_enterprise"];
    if (normalized.includes("recaptcha") && /(?:^|_)v?3(?:_|$)/.test(normalized)) return ["recaptcha_v3"];
    if (normalized.includes("recaptcha")) return ["recaptcha_v2"];
    if (/image.*text|text.*image|image_captcha/.test(normalized)) return ["image_to_text"];
    return [];
  }));
}

function instructionTexts(candidate: LinkbuildingCandidate) {
  const explicit = uniqueStrings((candidate.instructionTexts ?? []).map(normalizeText).filter(isUsefulInstructionText));
  if (candidate.instructionTexts !== undefined) return explicit;
  const fallback = normalizeText(candidate.notes);
  return isUsefulInstructionText(fallback) ? [fallback] : [];
}

function isUsefulInstructionText(value: string) {
  const normalized = value.toLowerCase().replace(/[\s.!_-]+/g, "");
  return normalized.length >= 12 && normalized !== "ok" && normalized !== "ок";
}

function isActionableInstructionText(value: string) {
  return /регистрац|зарегистр|register|sign[ -]?up|join|профил|profile|website|биограф|bio|описан|content|стать|публику|publish|созда(?:ем|ть)|create|submit|добав(?:ляем|ить)|add\s/i.test(
    value
  );
}

function resolvePlacementType(candidate: LinkbuildingCandidate, haystack: string): WorkbookInstructionEvidence["placementType"] {
  const types = candidate.linkTypes.join(" ").toLowerCase();
  if (/статей|блог|article|content|post/.test(types)) return "content";
  if (/созда[а-яё]*\s+(?:стать|пост|блог|замет|курс|ивент|спис)|публику[а-яё]*\s+(?:стать|пост|контент)|create\s+(?:a\s+)?(?:post|blog|article|page|list)/i.test(haystack)) {
    return "content";
  }
  if (candidate.exampleClasses.some((value) => value === "content" || value === "forum")) return "content";
  if (/проф|profile/.test(types) || candidate.exampleClasses.some((value) => value === "profile" || value === "root_slug")) return "profile";
  if (/профил|profile|website|биограф|\bbio\b|about/i.test(haystack)) return "profile";
  return "unknown";
}

function resolveFieldKinds(haystack: string, placementType: WorkbookInstructionEvidence["placementType"]) {
  const kinds: WorkbookInstructionEvidence["fieldKinds"] = [];
  if (/заголов|названи|title/i.test(haystack)) kinds.push("title");
  if (/биограф|\bbio\b|about|о\s+себе|описани[ея]\s+профил/i.test(haystack)) kinds.push("bio");
  if (/website|web-site|веб[- ]?сайт|поле\s+[«\"“]?сайт|personal\s+website|website\s+url|user\s+website/i.test(haystack)) kinds.push("website");
  if (/стать|пост|контент|описани[ея]\s+(?:стать|ивент|альбом|курс)|article|content|blog|post/i.test(haystack)) kinds.push("content");
  if (placementType === "profile" && !kinds.includes("bio") && !kinds.includes("website")) kinds.push("bio", "website");
  if (placementType === "content" && !kinds.includes("content")) kinds.push("content");
  return uniqueStrings(kinds);
}

function classifyInstructionUrls(candidate: LinkbuildingCandidate, texts: string[], placementType: WorkbookInstructionEvidence["placementType"]) {
  const registrationUrls: string[] = [];
  const loginUrls: string[] = [];
  const editUrls: string[] = [];
  const contentSubmitUrls: string[] = [];

  for (const text of texts) {
    for (const match of urlMatchesWithContext(text)) {
      if (!isRelatedWorkflowUrl(match.url, candidate.domain)) continue;
      const parsed = safeUrl(match.url);
      if (!parsed || isScreenshotHost(parsed.hostname)) continue;
      const route = `${parsed.pathname}${parsed.search}`.toLowerCase();
      const path = parsed.pathname.toLowerCase();
      const context = match.context.toLowerCase();
      const isKnownPublicExample = candidate.exampleUrls.some((example) => normalizeComparableUrl(example) === normalizeComparableUrl(parsed.toString()));

      if (/(?:^|\/)(?:register|registration|signup|sign-up|join|create[-_]?account)(?:\/|$)/.test(path) || /[?&]mode=register\b/.test(route)) {
        registrationUrls.push(parsed.toString());
        continue;
      }
      if (/(?:^|\/)(?:login|log-in|signin|sign-in)(?:\/|$)/.test(path)) {
        loginUrls.push(parsed.toString());
        continue;
      }
      if (/(?:^|\/)(?:settings?|edit|edit-profile|account)(?:\/|$)|\/profile\/edit(?:\/|$)|\/home\/settings(?:\/|$)/.test(path)) {
        editUrls.push(parsed.toString());
        continue;
      }
      if (
        /(?:^|\/)(?:submit|compose|write|publish|create[-_/]?(?:post|blog|article|page|list)|add[-_/]?(?:post|blog|article|page|list)|new[-_/]?(?:post|blog|article|page|list))(?:\/|$)/.test(
          path
        ) ||
        (!isKnownPublicExample && !isBlockedSubmitRoute(path) && placementType === "content" && /созда|публику|добав|create|publish|submit|write/.test(context))
      ) {
        contentSubmitUrls.push(parsed.toString());
        continue;
      }
      if (isKnownPublicExample || isLikelyPublicRoute(path, parsed.search) || /пример|как\s+выглядит|выглядит\s+так|example|public\s+(?:profile|page|url)/.test(context)) {
        continue;
      }
      if (/редактир[а-яё]*\s+профил|настройк[а-яё]*\s+профил|edit\s+profile/.test(context)) editUrls.push(parsed.toString());
      else if (/регистрац|зарегистр|sign[ -]?up|register|join/.test(context)) registrationUrls.push(parsed.toString());
      else if (/вход|авторизац|log[ -]?in|sign[ -]?in/.test(context)) loginUrls.push(parsed.toString());
    }
  }

  return {
    registrationUrls: uniqueStrings(registrationUrls),
    loginUrls: uniqueStrings(loginUrls),
    editUrls: uniqueStrings(editUrls),
    contentSubmitUrls: uniqueStrings(contentSubmitUrls)
  };
}

function relatedWorkflowUrls(urls: string[], domain: string) {
  return uniqueStrings(urls.filter((url) => isRelatedWorkflowUrl(url, domain)));
}

function classifyExplicitPlacementUrls(urls: string[], placementType: WorkbookInstructionEvidence["placementType"]) {
  const editUrls: string[] = [];
  const contentSubmitUrls: string[] = [];
  for (const url of urls) {
    const parsed = safeUrl(url);
    if (!parsed) continue;
    const route = `${parsed.pathname}${parsed.search}`.toLowerCase();
    if (
      /(?:^|\/)(?:submit|compose|write|publish|create[-_/]?(?:post|blog|article|page|list)|add[-_/]?(?:post|blog|article|page|list)|new[-_/]?(?:post|blog|article|page|list))(?:\/|$|\?)/.test(
        route
      ) || placementType === "content"
    ) {
      contentSubmitUrls.push(parsed.toString());
    } else if (
      /(?:^|\/)(?:settings?|edit|edit-profile|account|profile)(?:\/|$|\?)|\/profile\/edit(?:\/|$|\?)|\/home\/settings(?:\/|$|\?)/.test(route) ||
      placementType === "profile"
    ) {
      editUrls.push(parsed.toString());
    }
  }
  return { editUrls: uniqueStrings(editUrls), contentSubmitUrls: uniqueStrings(contentSubmitUrls) };
}

interface WorkbookPlatformContract {
  family: "phpbb" | "phpbb2" | "mybb" | "vbulletin" | "smf" | "xenforo" | "discourse" | "discuz";
  registrationUrls: string[];
  editUrls: string[];
}

function deriveWorkbookPlatformContract(candidate: LinkbuildingCandidate): WorkbookPlatformContract | null {
  const workbookEvidence = { publicUrlExamples: candidate.exampleUrls };
  const registrationUrls = deriveCommunityRegistrationEntryUrls({ workbookEvidence }, candidate.url);
  if (registrationUrls.length !== 1) return null;

  const registrationUrl = registrationUrls[0];
  const editUrls = deriveCommunityProfileMappingRoutes({
    workbookEvidence,
    registrationMap: {
      registrationUrl,
      discoveredEntryLinks: candidate.exampleUrls.map((url) => ({ url, evidence: "linkbuilding_workbook_public_example" }))
    }
  }, registrationUrl);
  if (editUrls.length === 0) return null;

  const family = workbookPlatformFamily(registrationUrl, candidate.exampleUrls);
  return family ? { family, registrationUrls, editUrls } : null;
}

function workbookPlatformFamily(registrationUrl: string, examples: string[]): WorkbookPlatformContract["family"] | null {
  const registration = safeUrl(registrationUrl);
  if (!registration) return null;
  const route = `${registration.pathname}${registration.search}`.toLowerCase();
  const exampleRoutes = examples
    .map(safeUrl)
    .filter((value): value is URL => value !== null && sameExactWorkbookSite(value, registration));
  if (/\/profile\.php\?[^#]*\bmode=register\b/.test(route)) return "phpbb2";
  if (/\/ucp\.php\?[^#]*\bmode=register\b/.test(route)) return "phpbb";
  if (/\/member\.php\?[^#]*\bmod=register\b/.test(route)) return "discuz";
  if (/\/member\.php\?[^#]*\baction=register\b/.test(route)) return "mybb";
  if (/\/index\.php\?[^#]*\baction=register\b/.test(route)) return "smf";
  if (/\/register\.php(?:$|\?)/.test(route) && exampleRoutes.some((url) => /\/member\.php$/i.test(url.pathname) && /^\d+$/.test(url.searchParams.get("u") ?? url.searchParams.get("userid") ?? ""))) {
    return "vbulletin";
  }
  if (/\/signup\/?$/.test(registration.pathname) && exampleRoutes.some((url) => /\/u\/[^/]+\/summary\/?$/i.test(url.pathname))) return "discourse";
  if (/\/register\/?$/.test(registration.pathname) && exampleRoutes.some((url) => /\/members\/[^/]+\.\d+\/?$/i.test(url.pathname))) return "xenforo";
  return null;
}

function isBlockedSubmitRoute(path: string) {
  return /(?:^|\/)(?:premium|pricing|plans?|billing|payment|checkout)(?:\/|$)/i.test(path);
}

function sameExactWorkbookSite(left: URL, right: URL) {
  const normalizedHost = (value: URL) => value.hostname.toLowerCase().replace(/^www\./, "");
  const effectivePort = (value: URL) => value.port || (value.protocol === "https:" ? "443" : value.protocol === "http:" ? "80" : "");
  return left.protocol === right.protocol && normalizedHost(left) === normalizedHost(right) && effectivePort(left) === effectivePort(right);
}

function resolveInstructionBlockers(candidate: LinkbuildingCandidate, haystack: string) {
  const blockers: string[] = [];
  const paidSignal = /платн[а-яё]*\s+тариф|тариф\s+за|paid\s+(?:plan|account)|only\s+(?:on|with)\s+(?:a\s+)?paid/i.test(haystack);
  const freeFallback = /бесплатн[а-яё]*\s+(?:тариф|аккаунт|профил)|на\s+бесплатн|free\s+(?:plan|account|profile)/i.test(haystack);
  if (paidSignal && !freeFallback) blockers.push("paid_only");
  if (/не\s+рекомендуется|не\s+отображается\s+активн[а-яё]*\s+ссылк|не\s+буд(?:ет|ут)\s+кликабельн|public\s+link\s+unavailable/i.test(haystack)) {
    blockers.push("public_link_unavailable");
  }
  if (/удал(?:яем|ить)\s+[^.]{0,40}maxlength|обход(?:ить)?\s+(?:огранич|запрет)|бане[^.]{0,80}прокс/i.test(haystack)) blockers.push("policy_bypass_instruction");
  if (candidate.problems?.some((problem) => /удален|закрыт|не\s+работ|blocked|deleted|removed/i.test(problem))) blockers.push("workbook_problem");
  return uniqueStrings(blockers);
}

function resolveInstructionConfidence(input: {
  actionable: boolean;
  noRegistration: boolean;
  publicUrlExamples: string[];
  registrationUrls: string[];
  editUrls: string[];
  contentSubmitUrls: string[];
  fieldKinds: string[];
  blockers: string[];
}) {
  if (!input.actionable) return 0;
  let confidence = 0.45;
  if (input.publicUrlExamples.length > 0) confidence += 0.12;
  if (input.registrationUrls.length > 0 || input.noRegistration) confidence += 0.14;
  if (input.editUrls.length > 0 || input.contentSubmitUrls.length > 0) confidence += 0.14;
  if (input.fieldKinds.length > 0) confidence += 0.08;
  if (input.blockers.length > 0) confidence -= 0.25;
  return Math.max(0, Math.min(0.93, Number(confidence.toFixed(2))));
}

function instructionEvidenceScore(
  candidate: LinkbuildingCandidate,
  input: {
    actionable: boolean;
    confidence: number;
    registrationUrls: string[];
    editUrls: string[];
    contentSubmitUrls: string[];
    publicUrlExamples: string[];
    fieldKinds: string[];
    blockers: string[];
  }
) {
  let score = candidate.priority + Math.round(input.confidence * 1000);
  if (input.actionable) score += 800;
  if (input.registrationUrls.length > 0) score += 500;
  if (input.editUrls.length > 0 || input.contentSubmitUrls.length > 0) score += 500;
  if (input.publicUrlExamples.length > 0) score += 300;
  if (input.fieldKinds.length > 0) score += 200;
  score += boundedLogScore(candidate.maxIndexedProfilePages, 80);
  score += boundedLogScore(candidate.maxReferringDomains, 60);
  score += boundedLogScore(candidate.maxTraffic, 40);
  if (input.blockers.length > 0) score -= 10_000;
  if (candidate.requiresCaptcha) score -= 5_000;
  return score;
}

function boundedLogScore(value: number | undefined, weight: number) {
  if (!value || value <= 0) return 0;
  return Math.min(weight, Math.round(Math.log10(value + 1) * (weight / 7)));
}

function hasNoRegistrationSignal(value: string) {
  return /не\s+нужн[а-яё]*\s+регистрац|не\s+требует(?:ся)?\s+регистрац|регистрац[а-яё]*\s+не\s+требует(?:ся)?|без\s+регистрац|никакой\s+регистрац|no\s+(?:account|registration)\s+required/i.test(
    value
  );
}

function urlMatchesWithContext(text: string) {
  const matches = [...text.matchAll(/https?:\/\/[^\s,;\]\)\"']+/gi)];
  return matches.map((match) => {
    const raw = (match[0] ?? "").replace(/[.)]+$/g, "");
    const index = match.index ?? 0;
    return {
      url: raw,
      context: text.slice(Math.max(0, index - 120), Math.min(text.length, index + raw.length + 120))
    };
  });
}

function isRelatedWorkflowUrl(rawUrl: string, domain: string) {
  const parsed = safeUrl(rawUrl);
  if (!parsed || !["http:", "https:"].includes(parsed.protocol) || parsed.username || parsed.password) return false;
  const urlDomain = stripWww(normalizeDomain(parsed.toString()));
  const siteDomain = stripWww(domain);
  return urlDomain === siteDomain || urlDomain.endsWith(`.${siteDomain}`);
}

function isScreenshotHost(hostname: string) {
  const normalized = stripWww(hostname);
  return normalized === "prnt.sc" || normalized === "imgur.com" || normalized === "gyazo.com";
}

function isLikelyPublicRoute(path: string, search: string) {
  return /(?:^|\/)(?:user|users|profile|profiles|member|members|author|authors|read-blog|post|posts|article|articles|blog|blogs|topic|topics|thread|threads)(?:\/|$)/.test(
    path
  ) || /[?&](?:id|user|userid|post_id|topic_id|thread_id)=/.test(search.toLowerCase());
}

function normalizeComparableUrl(value: string) {
  const parsed = safeUrl(value);
  if (!parsed) return value.toLowerCase().replace(/\/$/, "");
  parsed.hash = "";
  return parsed.toString().toLowerCase().replace(/\/$/, "");
}

function safeUrl(rawUrl: string) {
  try {
    return new URL(rawUrl);
  } catch {
    return null;
  }
}

function normalizeText(value: string) {
  return value.replace(/\s+/g, " ").trim();
}

function stripWww(value: string) {
  return value.toLowerCase().replace(/^www\./, "");
}

function uniqueStrings<T extends string>(values: T[]): T[] {
  return [...new Set(values.filter(Boolean))];
}
