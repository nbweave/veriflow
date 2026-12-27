import { Injectable } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { normalizeDomain } from "@veriflow/shared";
import type { SiteIntakeAnalysis } from "./site-intake-analysis";
import { buildPlacementRecipeFromExamples, type PlacementRecipe } from "./placement-recipe";
import { validateScenarioSchema } from "./site-scenario-schema";

export interface ScenarioLearningInput {
  siteUrl: string;
  domain: string;
  exampleUrls: string[];
  exampleClass?: string;
  analysis?: SiteIntakeAnalysis | Record<string, unknown> | null;
  scenarioSchema?: unknown;
  repairReason?: string;
  screenshotDataUrl?: string;
  runtimeEvidence?: unknown;
}

export interface ScenarioLearningResult {
  fingerprint: string;
  recipe: PlacementRecipe;
  source: "workbook_example" | "ai";
  aiDecision?: Record<string, unknown>;
}

@Injectable()
export class ScenarioRecipeLearner {
  constructor(_config: ConfigService) {}

  async learn(input: ScenarioLearningInput): Promise<ScenarioLearningResult> {
    const fingerprint = deriveScenarioFingerprint(input);
    const deterministic = enrichDeterministicRecipeWithAnalysis(
      buildPlacementRecipeFromExamples(input.siteUrl, input.exampleUrls),
      input.analysis
    );
    if (!input.repairReason && deterministic && (deterministic.confidence ?? 0) >= 0.7 && deterministic.placementType !== "unknown") {
      return {
        fingerprint,
        source: "workbook_example",
        recipe: { ...deterministic, fingerprint }
      };
    }

    // M1 removes this legacy direct paid client. Scenario recipes remain a
    // deterministic/offline migration hint until an explicit ModelPort role
    // with its own ledgered budget is connected in M2.
    return fallbackResult(input, fingerprint, deterministic);
  }
}

export function deriveScenarioFingerprint(
  input: Pick<ScenarioLearningInput, "siteUrl" | "exampleUrls" | "analysis" | "scenarioSchema">
) {
  const analysis = readRecord(input.analysis);
  const scenarioSchema = input.scenarioSchema ?? analysis?.scenarioSchema ?? analysis?.draftSchema;
  const haystack = JSON.stringify({ analysis: input.analysis ?? {}, scenarioSchema: scenarioSchema ?? {} }).toLowerCase();
  const examplePath = firstHttpUrl(input.exampleUrls)?.pathname.toLowerCase() ?? "";
  const stableContract = detectStableScenarioContract(input, analysis, scenarioSchema);
  const platform = stableContract?.platform ?? (
    /(?:^|\/)read-blog(?:\/|$)/.test(examplePath) ? "read_blog_family" :
    /buddypress|bp-(?:core|members|activity|groups)|bp_[a-z]/.test(haystack) ? "buddypress" :
    /wordpress|wp-login|wp-admin/.test(haystack) ? "wordpress" :
    /phpbb/.test(haystack) ? "phpbb" :
    /discourse/.test(haystack) ? "discourse" :
    /xenforo/.test(haystack) ? "xenforo" :
    /drupal|drupal-settings-json|sites\/default\/(?:files|themes)/.test(haystack) ? "drupal" :
    /socialengine|engine4_|members\/signup/.test(haystack) ? "socialengine" :
    /mediawiki/.test(haystack) ? "mediawiki" :
    /profile\.aspx|__viewstate/.test(haystack) ? "aspnet" :
    /shopify/.test(haystack) ? "shopify" : "generic"
  );
  const scopedPlatform = platform === "generic" ? `generic@${normalizeDomain(safeHost(input.siteUrl) ?? "unknown")}` : platform;
  const placement = stableContract?.placement ?? (/\/(?:users?|members?|profile|author)\b/.test(examplePath) ? "profile" : /\/(?:forum|topic|thread|discussion)\b/.test(examplePath) ? "forum" : "content");
  const flow = /"mode":"direct_submission"/.test(haystack) ? "direct" : /password/.test(haystack) && /email/.test(haystack) ? "email_password" : "unknown_flow";
  return `${scopedPlatform}:${placement}:${flow}`;
}

type StableScenarioContract = { platform: string; placement: "content" | "profile" };

function detectStableScenarioContract(
  input: Pick<ScenarioLearningInput, "siteUrl" | "exampleUrls">,
  analysis: Record<string, unknown> | null,
  scenarioSchema: unknown
): StableScenarioContract | null {
  const registrationMap = readRecord(analysis?.registrationMap);
  const authenticatedMapping = readRecord(analysis?.authenticatedMapping);
  const mappingEvidence = authenticatedMapping?.status === "mapped" ? readRecord(authenticatedMapping.evidence) : null;
  const placementMap = readRecord(analysis?.authenticatedPlacementMap);
  const schemaHaystack = JSON.stringify(scenarioSchema ?? {}).toLowerCase();

  // A workbook URL may point at an old read-blog post even when the current
  // authenticated surface is WoWonder. Exact current-page contracts win over
  // all historical URL hints.
  if (isExactWoWonderContract(mappingEvidence, schemaHaystack)) return { platform: "wowonder_feed", placement: "content" };
  if (isExactOssnContract(mappingEvidence, schemaHaystack)) return { platform: "ossn_wall", placement: "content" };
  if (isExactReadBlogContract(mappingEvidence, scenarioSchema, schemaHaystack)) return { platform: "read_blog_family", placement: "content" };
  if (isExactDleProfileContract(registrationMap, mappingEvidence, analysis, schemaHaystack)) return { platform: "dle_profile", placement: "profile" };
  if (isExactPhpBb2ProfileContract(registrationMap, placementMap, schemaHaystack)) return { platform: "phpbb2_profile", placement: "profile" };

  const contractUrls = collectFingerprintUrls(input.exampleUrls, registrationMap, placementMap, scenarioSchema);
  if (isExactDiscuzProfileContract(registrationMap, contractUrls)) return { platform: "discuz_profile_homepage", placement: "profile" };
  if (isExactVBulletinProfileContract(registrationMap, placementMap, contractUrls)) return { platform: "vbulletin_profile_homepage", placement: "profile" };
  if (isAuthenticatedProfileEditorContract(input.siteUrl, analysis, placementMap, scenarioSchema, schemaHaystack)) return { platform: "generic", placement: "profile" };
  return null;
}

function isExactWoWonderContract(mappingEvidence: Record<string, unknown> | null, schemaHaystack: string) {
  const fields = arrayRecords(mappingEvidence?.fields);
  const contract = readRecord(readRecord(mappingEvidence?.contracts)?.woWonderFeed);
  const exactMapping = fields.some((field) =>
    field.tag === "textarea" && field.name === "postText" && field.selector === "textarea[name='postText']"
  ) && contract?.formSelector === "#publisher-box-focus" &&
    contract?.textareaSelector === "textarea[name='postText']" &&
    contract?.submitSelector === "button#publisher-button" &&
    contract?.submitType === "button";
  const exactSchema = schemaHaystack.includes('"action":"submitwowonderfeedpost"') &&
    schemaHaystack.includes("textarea[name='posttext']");
  return exactMapping || exactSchema;
}

function isExactOssnContract(mappingEvidence: Record<string, unknown> | null, schemaHaystack: string) {
  const fields = arrayRecords(mappingEvidence?.fields);
  const navigation = arrayRecords(mappingEvidence?.navigation);
  const exactMapping = fields.some((field) => field.tag === "div" && field.selector === ".ossn-wall-textarea") &&
    navigation.some((control) => control.selector === ".ossn-wall-post" && /^post$/i.test(stringValue(control.text) ?? ""));
  const exactSchema = schemaHaystack.includes('"selector":".ossn-wall-textarea"') &&
    schemaHaystack.includes('"selector":".ossn-wall-post"');
  return exactMapping || exactSchema;
}

function isExactReadBlogContract(mappingEvidence: Record<string, unknown> | null, scenarioSchema: unknown, schemaHaystack: string) {
  const mappedUrl = safeUrl(stringValue(mappingEvidence?.url));
  const fields = arrayRecords(mappingEvidence?.fields);
  const hasMappedTinyMce = mappedUrl?.pathname.replace(/\/+$/, "").toLowerCase() === "/create-blog" &&
    fields.some((field) => field.tag === "iframe" && ["#blog_content_ifr", "#blog_ifr"].includes(stringValue(field.selector) ?? ""));
  const schemaStrings = collectStringValues(scenarioSchema);
  const hasCreateBlogRoute = schemaStrings.some(isCreateBlogUrlOrPath);
  const hasTinyMceStep = schemaHaystack.includes('"action":"filltinymceeditor"') &&
    (schemaHaystack.includes('"frameselector":"#blog_content_ifr"') || schemaHaystack.includes('"frameselector":"#blog_ifr"'));
  return hasMappedTinyMce || (hasCreateBlogRoute && hasTinyMceStep);
}

function isExactDleProfileContract(
  registrationMap: Record<string, unknown> | null,
  mappingEvidence: Record<string, unknown> | null,
  analysis: Record<string, unknown> | null,
  schemaHaystack: string
) {
  const fields = arrayRecords(mappingEvidence?.fields);
  const hasInfo = fields.some((field) => field.tag === "textarea" && field.name === "info" && ["#info", "textarea[name='info']"].includes(stringValue(field.selector) ?? ""));
  const hasSignature = fields.some((field) => field.tag === "textarea" && field.name === "signature" && ["#signature", "textarea[name='signature']"].includes(stringValue(field.selector) ?? ""));
  const adapter = stringValue(readRecord(analysis?.registrationProbe)?.registrationAdapter);
  const exactRegistration = isDleRegistrationRoute(stringValue(registrationMap?.registrationUrl)) ||
    ["dle_fresh_login_resume_v1", "dle_image_captcha_v1"].includes(adapter ?? "");
  const exactSchema = schemaHaystack.includes('"action":"submitdleprofile"') &&
    (schemaHaystack.includes('"action":"opendleprofileedit"') || (schemaHaystack.includes("name='info'") && schemaHaystack.includes("name='signature'")));
  return (hasInfo && hasSignature && exactRegistration) || exactSchema;
}

function isExactPhpBb2ProfileContract(
  registrationMap: Record<string, unknown> | null,
  placementMap: Record<string, unknown> | null,
  schemaHaystack: string
) {
  if (schemaHaystack.includes('"action":"openphpbb2publicprofilebyusername"')) return true;
  const registrationUrl = safeUrl(stringValue(registrationMap?.registrationUrl));
  if (!registrationUrl || !registrationUrl.pathname.toLowerCase().endsWith("/profile.php") || registrationUrl.searchParams.get("mode") !== "register") return false;
  const registrationFields = readRecord(registrationMap?.fields);
  const placementFields = readRecord(placementMap?.fields);
  const linkSelector = fieldSelector(registrationFields, "link") ?? fieldSelector(placementFields, "link");
  return linkSelector === "input[name='website']" && discoveredEntryUrls(registrationMap).some((value) => {
    const url = safeUrl(value);
    return Boolean(url?.pathname.toLowerCase().endsWith("/profile.php") && url.searchParams.get("mode") === "viewprofile" && /^\d+$/.test(url.searchParams.get("u") ?? ""));
  });
}

function isExactDiscuzProfileContract(registrationMap: Record<string, unknown> | null, urls: string[]) {
  const registrationUrl = safeUrl(stringValue(registrationMap?.registrationUrl));
  const exactRegistration = registrationUrl?.pathname.toLowerCase().endsWith("/member.php") &&
    ["register", "registerinow"].includes(registrationUrl.searchParams.get("mod")?.toLowerCase() ?? "");
  return Boolean(exactRegistration && urls.some((value) => {
    const url = safeUrl(value);
    return Boolean(url && (
      (url.pathname.toLowerCase().endsWith("/home.php") && url.searchParams.get("mod") === "space" && Boolean(url.searchParams.get("uid"))) ||
      /\/space-uid-\d+\.html$/i.test(url.pathname)
    ));
  }));
}

function isExactVBulletinProfileContract(
  registrationMap: Record<string, unknown> | null,
  placementMap: Record<string, unknown> | null,
  urls: string[]
) {
  const registrationUrl = safeUrl(stringValue(registrationMap?.registrationUrl));
  if (!registrationUrl?.pathname.toLowerCase().endsWith("/register.php")) return false;
  const placementFields = readRecord(placementMap?.fields);
  const linkSelector = fieldSelector(readRecord(registrationMap?.fields), "link") ?? fieldSelector(placementFields, "link");
  const hasHomepageField = /(?:website|homepage|home_page|homepage_url)/i.test(linkSelector ?? "") ||
    /(?:website|homepage|home page)/i.test(JSON.stringify(placementFields ?? {}));
  const hasPublicProfile = urls.some((value) => {
    const url = safeUrl(value);
    return Boolean(url?.pathname.toLowerCase().endsWith("/member.php") && /^\d+$/.test(url.searchParams.get("u") ?? ""));
  });
  return hasHomepageField && hasPublicProfile;
}

function isAuthenticatedProfileEditorContract(
  siteUrl: string,
  analysis: Record<string, unknown> | null,
  placementMap: Record<string, unknown> | null,
  scenarioSchema: unknown,
  schemaHaystack: string
) {
  const sitePreparationPlacement = readRecord(readRecord(analysis?.sitePreparation)?.placement);
  const scenarioRecipe = readRecord(readRecord(scenarioSchema)?.placementRecipe);
  const canaryMode = stringValue(readRecord(scenarioSchema)?.authenticatedPlacementCanaryMode);
  const declaredProfileRecipe = canaryMode === "profile" ||
    stringValue(sitePreparationPlacement?.placementType) === "profile" ||
    stringValue(scenarioRecipe?.placementType) === "profile";
  const selectorStateObserved = stringValue(placementMap?.status) === "selectors_observed";
  return Boolean(
    declaredProfileRecipe &&
      selectorStateObserved &&
      hasAuthenticatedProfileEditorEvidence(siteUrl, placementMap, scenarioSchema, schemaHaystack) &&
      hasAuthenticatedProfileFieldEvidence(placementMap, scenarioSchema, schemaHaystack) &&
      hasObservedOwnPublicProfileUrl(siteUrl, analysis, placementMap)
  );
}

function hasAuthenticatedProfileEditorEvidence(
  siteUrl: string,
  placementMap: Record<string, unknown> | null,
  scenarioSchema: unknown,
  schemaHaystack: string
) {
  if (schemaHaystack.includes('"authenticatedplacementcanarymode":"profile"')) return true;
  const profileUrl = stringValue(placementMap?.profileUrl);
  const values = [siteUrl, profileUrl, ...collectStringValues(scenarioSchema)]
    .filter((value): value is string => Boolean(value));
  return values.some((value) => {
    const path = normalizedUrlOrPath(value);
    return Boolean(path && /\/(?:settings|account|user|users|member|members|profile)(?:\/|$)/.test(path) && /profile|account|settings|edit/.test(path));
  });
}

function hasAuthenticatedProfileFieldEvidence(
  placementMap: Record<string, unknown> | null,
  scenarioSchema: unknown,
  schemaHaystack: string
) {
  const fields = readRecord(placementMap?.fields);
  const serializedFields = JSON.stringify(fields ?? {}).toLowerCase();
  const schemaStrings = collectStringValues(scenarioSchema).join(" ").toLowerCase();
  const haystack = `${serializedFields} ${schemaStrings} ${schemaHaystack}`;
  const hasWebsiteField = /(?:#website|website|homepage|home[_-]?page|profile[_-]?url|urlfield|input\[name=['"]?(?:website|homepage|url))/i.test(haystack);
  const hasProfileTextField = /(?:#bio|bio|about|description|signature|textarea\[name=['"]?(?:bio|about|description|signature))/i.test(haystack);
  const linkSelector = fieldSelector(fields, "link") ?? fieldSelector(fields, "website") ?? fieldSelector(fields, "homepage");
  const descriptionSelector = fieldSelector(fields, "description") ?? fieldSelector(fields, "bio") ?? fieldSelector(fields, "about");
  return Boolean(hasWebsiteField && hasProfileTextField && linkSelector && descriptionSelector);
}

function hasObservedOwnPublicProfileUrl(
  siteUrl: string,
  analysis: Record<string, unknown> | null,
  placementMap: Record<string, unknown> | null
) {
  const registrationProbe = readRecord(analysis?.registrationProbe);
  const username = stringValue(registrationProbe?.assignedUsername)?.toLowerCase();
  if (!username) return false;
  const registrationEvidence = readRecord(registrationProbe?.evidence);
  const authenticatedMapping = readRecord(analysis?.authenticatedMapping);
  const authenticatedMappingEvidence = readRecord(authenticatedMapping?.evidence);
  const baseUrl = stringValue(placementMap?.profileUrl) ??
    stringValue(authenticatedMappingEvidence?.url) ??
    stringValue(registrationProbe?.profileUrl) ??
    stringValue(registrationEvidence?.url) ??
    siteUrl;
  const base = safeUrl(baseUrl);
  if (!base) return false;
  const navigation = [
    ...arrayRecords(registrationEvidence?.navigation),
    ...arrayRecords(authenticatedMappingEvidence?.navigation),
    ...arrayRecords(placementMap?.navigation)
  ];
  return navigation.some((entry) => {
    const href = stringValue(entry.href) ?? stringValue(entry.url);
    if (!href) return false;
    try {
      const observed = new URL(href, base);
      if (!["http:", "https:"].includes(observed.protocol)) return false;
      if (observed.hostname.toLowerCase() !== base.hostname.toLowerCase()) return false;
      const segments = observed.pathname
        .split("/")
        .map((segment) => decodeURIComponent(segment).toLowerCase())
        .filter(Boolean);
      return segments.includes(username) && segments.some((segment) => /^(?:u|user|users|member|members|profile|profiles|author|authors)$/.test(segment));
    } catch {
      return false;
    }
  });
}

function normalizedUrlOrPath(value: string) {
  if (!value.trim()) return null;
  if (value.startsWith("/") && !value.startsWith("//")) return value.split(/[?#]/, 1)[0].replace(/\/+$/, "").toLowerCase();
  const url = safeUrl(value);
  return url?.pathname.replace(/\/+$/, "").toLowerCase() ?? null;
}

function collectFingerprintUrls(
  exampleUrls: string[],
  registrationMap: Record<string, unknown> | null,
  placementMap: Record<string, unknown> | null,
  scenarioSchema: unknown
) {
  return [...new Set([
    ...exampleUrls,
    ...discoveredEntryUrls(registrationMap),
    stringValue(registrationMap?.registrationUrl),
    stringValue(placementMap?.profileUrl),
    ...collectStringValues(scenarioSchema)
  ].filter((value): value is string => Boolean(value && (safeUrl(value) || value.startsWith("/")))) )];
}

function discoveredEntryUrls(registrationMap: Record<string, unknown> | null) {
  return arrayRecords(registrationMap?.discoveredEntryLinks)
    .map((entry) => stringValue(entry.url))
    .filter((value): value is string => Boolean(value));
}

function collectStringValues(input: unknown, output: string[] = [], seen = new Set<object>()) {
  if (typeof input === "string") {
    output.push(input);
    return output;
  }
  if (!input || typeof input !== "object" || seen.has(input)) return output;
  seen.add(input);
  for (const value of Array.isArray(input) ? input : Object.values(input)) collectStringValues(value, output, seen);
  return output;
}

function isCreateBlogUrlOrPath(value: string) {
  if (value.startsWith("/")) return value.split(/[?#]/, 1)[0].replace(/\/+$/, "").toLowerCase() === "/create-blog";
  return safeUrl(value)?.pathname.replace(/\/+$/, "").toLowerCase() === "/create-blog";
}

function isDleRegistrationRoute(value: string | undefined) {
  const url = safeUrl(value);
  return Boolean(url?.pathname.replace(/\/+$/, "").toLowerCase() === "/index.php" && url.searchParams.get("do") === "register");
}

function fieldSelector(fields: Record<string, unknown> | null, field: string) {
  return stringValue(readRecord(fields?.[field])?.selector);
}

function arrayRecords(input: unknown) {
  return Array.isArray(input) ? input.map(readRecord).filter((value): value is Record<string, unknown> => Boolean(value)) : [];
}

function firstHttpUrl(values: string[]) {
  for (const value of values) {
    const url = safeUrl(value);
    if (url) return url;
  }
  return null;
}

function safeUrl(input: string | undefined) {
  if (!input) return null;
  try {
    const url = new URL(input);
    return ["http:", "https:"].includes(url.protocol) ? url : null;
  } catch {
    return null;
  }
}

export function sanitizeLearningInventory(analysis: unknown) {
  if (!analysis || typeof analysis !== "object") return {};
  const source = analysis as Record<string, unknown>;
  const registrationMap = readRecord(source.registrationMap);
  return {
    pageTitle: stringValue(source.pageTitle)?.slice(0, 160),
    fetchedUrl: safeHttpString(source.fetchedUrl),
    confidence: stringValue(source.confidence),
    capabilities: pickBooleans(readRecord(source.capabilities)),
    stages: Array.isArray(source.stages)
      ? source.stages.slice(0, 10).map((stage) => {
          const item = readRecord(stage);
          return { stage: stringValue(item?.stage), status: stringValue(item?.status), selectors: safeSelectors(item?.selectors), evidence: safeTextArray(item?.evidence), url: safeHttpString(item?.url) };
        })
      : [],
    registration: registrationMap
      ? {
          mode: stringValue(registrationMap.mode),
          entryUrl: safeHttpString(registrationMap.entryUrl),
          registrationUrl: safeHttpString(registrationMap.registrationUrl),
          fields: sanitizeFields(registrationMap.fields),
          submit: sanitizeSubmit(registrationMap.submit),
          blockers: Array.isArray(registrationMap.blockers) ? registrationMap.blockers.slice(0, 10) : []
        }
      : undefined
  };
}

export function sanitizeRuntimeLearningEvidence(input: unknown) {
  const record = readRecord(input);
  if (!record) return undefined;
  const context = readRecord(record.context);
  const htmlFragment = stringValue(record.htmlFragment) ?? stringValue(context?.htmlFragment) ?? stringValue(context?.domFragment);
  return {
    stage: safeDiagnosticText(record.stage, 160),
    diagnosticClass: safeDiagnosticText(record.diagnosticClass, 120),
    message: safeDiagnosticText(record.message, 500),
    manualReviewCode: safeDiagnosticText(context?.manualReviewCode, 120),
    currentUrl: safeRuntimeUrl(context?.currentUrl),
    profileBlockerUrl: safeRuntimeUrl(context?.profileBlockerUrl),
    candidateUrls: Array.isArray(context?.candidateUrls) ? context.candidateUrls.map(safeRuntimeUrl).filter((value): value is string => Boolean(value)).slice(0, 12) : [],
    controls: extractSafeDomControls(htmlFragment)
  };
}

function extractSafeDomControls(html: string | undefined) {
  if (!html) return [];
  const controls: Array<Record<string, string>> = [];
  const tagPattern = /<(input|textarea|select|button|form)\b([^>]*)>/gi;
  for (const match of html.matchAll(tagPattern)) {
    const attributes: Record<string, string> = { tag: match[1].toLowerCase() };
    const attributePattern = /([:\w-]+)\s*=\s*(["'])(.*?)\2/g;
    for (const attribute of match[2].matchAll(attributePattern)) {
      const key = attribute[1].toLowerCase();
      if (!["type", "name", "id", "placeholder", "aria-label", "role", "class", "action", "method"].includes(key)) continue;
      const value = attribute[3].replace(/\s+/g, " ").trim().slice(0, 160);
      if (!value) continue;
      attributes[key] = key === "action" ? safeRuntimeUrl(value) ?? "relative-action" : value;
    }
    controls.push(attributes);
    if (controls.length >= 40) break;
  }
  return controls;
}

function safeRuntimeUrl(input: unknown) {
  if (typeof input !== "string") return undefined;
  try {
    const url = new URL(input);
    if (!["http:", "https:"].includes(url.protocol)) return undefined;
    url.username = "";
    url.password = "";
    url.search = "";
    url.hash = "";
    return url.toString().slice(0, 500);
  } catch {
    return input.startsWith("/") && !input.startsWith("//") ? input.slice(0, 300) : undefined;
  }
}

function safeDiagnosticText(input: unknown, maxLength: number) {
  if (typeof input !== "string") return undefined;
  return input
    .replace(/https?:\/\/[^\s"'<>]+/gi, (url) => safeRuntimeUrl(url) ?? "[url]")
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, "[email]")
    .replace(/(password|token|secret|authorization)\s*[=:]\s*[^\s,;]+/gi, "$1=[redacted]")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLength) || undefined;
}

export function validateLearnedPlacementRecipe(recipe: PlacementRecipe, input: Pick<ScenarioLearningInput, "siteUrl" | "exampleUrls">) {
  const issues = validateScenarioSchema({ kind: "playwright_steps", steps: [{ action: "followPlacementInstructions", recipe }] });
  const allowedDomains = new Set([safeHost(input.siteUrl), ...input.exampleUrls.map(safeHost)].filter(Boolean).map((host) => normalizeDomain(host!)));
  for (const [key, values] of recipeUrlEntries(recipe)) {
    for (const value of values) {
      if (value.startsWith("/")) continue;
      const host = safeHost(value.replaceAll("{owner}", "owner"));
      if (!host || !allowedDomains.has(normalizeDomain(host))) issues.push(`${key} URL is outside the candidate or example domains`);
    }
  }
  return [...new Set(issues)];
}

function fallbackResult(input: ScenarioLearningInput, fingerprint: string, deterministic: PlacementRecipe | null): ScenarioLearningResult {
  return {
    fingerprint,
    source: "workbook_example",
    recipe: {
      ...(deterministic ?? { version: 2, placementType: input.exampleClass ?? "unknown", confidence: 0.25, publicUrlExamples: input.exampleUrls }),
      fingerprint
    }
  };
}

function enrichDeterministicRecipeWithAnalysis(recipe: PlacementRecipe | null, analysis: unknown): PlacementRecipe | null {
  if (!recipe) return null;
  const analysisRecord = readRecord(analysis);
  const capabilities = readRecord(analysisRecord?.capabilities);
  const registration = readRecord(analysisRecord?.registrationMap);
  const captchaDetected =
    capabilities?.captchaDetected === true ||
    /captcha|recaptcha|hcaptcha|turnstile/i.test(JSON.stringify(registration?.blockers ?? []));
  if (!captchaDetected || (recipe.captchaKinds?.length ?? 0) > 0) return recipe;
  return { ...recipe, captchaKinds: ["auto_detect"] };
}

function recipeUrlEntries(recipe: PlacementRecipe): Array<[string, string[]]> {
  const entries: Array<[string, string[] | undefined]> = [
    ["registrationUrls", recipe.registrationUrls], ["loginUrls", recipe.loginUrls], ["editUrls", recipe.editUrls],
    ["contentSubmitUrls", recipe.contentSubmitUrls], ["submitUrls", recipe.submitUrls], ["publicUrlExamples", recipe.publicUrlExamples],
    ["avoidUrls", recipe.avoidUrls], ["publicUrlPattern", recipe.publicUrlPattern ? [recipe.publicUrlPattern] : undefined]
  ];
  return entries.filter((entry): entry is [string, string[]] => Boolean(entry[1]));
}

function sanitizeFields(input: unknown) {
  const fields = readRecord(input);
  if (!fields) return {};
  return Object.fromEntries(Object.entries(fields).slice(0, 12).map(([key, value]) => [key, { selector: safeSelector(readRecord(value)?.selector), kind: stringValue(readRecord(value)?.kind), required: readRecord(value)?.required === true }]));
}

function sanitizeSubmit(input: unknown) {
  const submit = readRecord(input);
  return submit ? { selector: safeSelector(submit.selector) } : undefined;
}

function pickBooleans(input: Record<string, unknown> | null) {
  if (!input) return {};
  return Object.fromEntries(Object.entries(input).filter(([, value]) => typeof value === "boolean"));
}

function safeSelectors(input: unknown) {
  return Array.isArray(input) ? input.map(safeSelector).filter(Boolean).slice(0, 20) : [];
}

function safeTextArray(input: unknown) {
  return Array.isArray(input) ? input.filter((value): value is string => typeof value === "string").map((value) => value.slice(0, 300)).slice(0, 20) : [];
}

function safeSelector(input: unknown) {
  const value = stringValue(input)?.slice(0, 300);
  return value && !/javascript:|<script|=>|\bevaluate\b/i.test(value) ? value : undefined;
}

function safeHttpString(input: unknown) {
  const value = stringValue(input);
  return value && safeHost(value) ? value.slice(0, 500) : undefined;
}

function safeHost(input: string) {
  try {
    const url = new URL(input);
    return ["http:", "https:"].includes(url.protocol) ? url.hostname.toLowerCase() : "";
  } catch {
    return "";
  }
}

function readRecord(input: unknown): Record<string, unknown> | null {
  return input && typeof input === "object" && !Array.isArray(input) ? (input as Record<string, unknown>) : null;
}

function stringValue(input: unknown) {
  return typeof input === "string" ? input : undefined;
}
