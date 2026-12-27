export interface PlacementRecipe {
  version?: 2;
  placementType?: string;
  fingerprint?: string;
  source?: "workbook_example" | "platform_pattern" | "ai" | "manual";
  confidence?: number;
  exactRouteReady?: boolean;
  routeContract?: string;
  registrationUrls?: string[];
  loginUrls?: string[];
  editUrls?: string[];
  contentSubmitUrls?: string[];
  submitUrls?: string[];
  submitPaths?: string[];
  publicUrlExamples?: string[];
  avoidUrls?: string[];
  avoidPaths?: string[];
  titleSelectors?: string[];
  descriptionSelectors?: string[];
  linkSelectors?: string[];
  submitSelectors?: string[];
  publicPathHints?: string[];
  publicUrlPattern?: string;
  domainAliases?: string[];
  requiresEmail?: boolean;
  captchaKinds?: string[];
  avoidSelectors?: string[];
  fieldSelectors?: {
    title?: string[];
    bio?: string[];
    website?: string[];
    content?: string[];
  };
}

const CONTENT_SUBMIT_PATHS = [
  "/guest-post",
  "/submit-blog",
  "/submit-post",
  "/submit-article",
  "/add-blog",
  "/add-post",
  "/add-article",
  "/create-blog",
  "/create-post",
  "/create-article",
  "/blog/create",
  "/blog/add",
  "/blogs/create",
  "/blogs/add",
  "/post/create",
  "/post/add",
  "/posts/create",
  "/posts/add",
  "/article/create",
  "/article/add",
  "/articles/create",
  "/articles/add",
  "/write",
  "/compose"
];

const CONTENT_AVOID_PATHS = [
  "/contact",
  "/contact-us",
  "/profile/edit",
  "/settings",
  "/account",
  "/post-property",
  "/property",
  "/properties",
  "/listings",
  "/listing"
];

const READ_BLOG_TITLE_SELECTORS = [
  "input[name='blog_title']",
  "input[name='title']",
  "input[id='blog_title']",
  "input[id='title']"
];

const READ_BLOG_CONTENT_SELECTORS = [
  "textarea[name='blog_content']",
  "textarea[name='content']",
  "textarea[name='description']",
  "textarea[id='blog_content']",
  "textarea[id='content']",
  "[contenteditable='true'][data-id*='blog' i]",
  "[contenteditable='true']"
];

const READ_BLOG_SUBMIT_SELECTORS = [
  "button[type='submit']",
  "input[type='submit']",
  "button[id*='publish' i]",
  "button[name*='publish' i]",
  "button:has-text('Publish')",
  "button:has-text('Create Blog')"
];

const OPTIONAL_REGISTRATION_RADIO_SELECTOR =
  "input[type='radio'][name*='gender' i], input[type='radio'][name*='sex' i], input[type='radio'][value='male' i], input[type='radio'][value='m' i], input[type='radio'][value='1']";
const OPTIONAL_REGISTRATION_SELECT_SELECTOR = "select[name*='gender' i], select[id*='gender' i], select[name*='sex' i], select[id*='sex' i]";

const PROFILE_PUBLIC_SEGMENTS = ["profile", "profiles", "user", "users", "member", "members", "u", "author", "artist", "artists", "creator", "creators", "channel", "channels", "p"];
const ROOT_SLUG_PROFILE_HOSTS = new Set([
  "about.me",
  "bio-fixture-a.example",
  "bio.link",
  "carrd.co",
  "flow.page",
  "heylink.me",
  "linktr.ee",
  "lnk.bio",
  "msha.ke",
  "solo.to",
  "taplink.cc"
]);
const ROOT_SLUG_RESERVED_SEGMENTS = new Set(["about", "account", "admin", "blog", "contact", "create", "dashboard", "explore", "help", "login", "pricing", "register", "search", "settings", "signup", "submit"]);

export function buildPlacementRecipeFromExamples(siteUrl: string, exampleUrls: string[] = []): PlacementRecipe | null {
  const publicUrlExamples = sanitizePlacementExampleUrls(exampleUrls).slice(0, 5);
  if (publicUrlExamples.length === 0) return null;

  const readBlogExamples = publicUrlExamples.filter(isReadBlogPublicUrl);
  if (readBlogExamples.length > 0) {
    return {
      version: 2,
      placementType: "content",
      fingerprint: "read_blog_family:content",
      source: "platform_pattern",
      confidence: 0.86,
      registrationUrls: ["/register"],
      loginUrls: ["/welcome", "/"],
      contentSubmitUrls: ["/create-blog"],
      submitPaths: ["/create-blog"],
      publicUrlExamples,
      avoidPaths: CONTENT_AVOID_PATHS,
      avoidSelectors: DEFAULT_AVOID_SELECTORS,
      titleSelectors: READ_BLOG_TITLE_SELECTORS,
      descriptionSelectors: READ_BLOG_CONTENT_SELECTORS,
      submitSelectors: READ_BLOG_SUBMIT_SELECTORS,
      publicPathHints: ["/read-blog/"],
      publicUrlPattern: derivePublicUrlPattern(readBlogExamples[0]),
      domainAliases: exampleDomainAliases(siteUrl, publicUrlExamples)
    };
  }

  const contentExamples = publicUrlExamples.filter((exampleUrl) => hasContentPublicPath(exampleUrl));
  if (contentExamples.length > 0) {
    return {
      version: 2,
      placementType: "content",
      source: "workbook_example",
      confidence: 0.72,
      submitPaths: CONTENT_SUBMIT_PATHS,
      contentSubmitUrls: CONTENT_SUBMIT_PATHS,
      publicUrlExamples,
      avoidPaths: CONTENT_AVOID_PATHS,
      avoidSelectors: DEFAULT_AVOID_SELECTORS,
      publicPathHints: uniqueStrings(contentExamples.flatMap(publicPathHintsFromExample)),
      publicUrlPattern: derivePublicUrlPattern(contentExamples[0]),
      domainAliases: exampleDomainAliases(siteUrl, publicUrlExamples)
    };
  }

  const profileExamples = publicUrlExamples.filter((exampleUrl) => hasProfilePublicPath(exampleUrl));
  if (profileExamples.length > 0) {
    return {
      version: 2,
      placementType: "profile",
      source: "workbook_example",
      confidence: 0.78,
      registrationUrls: ["/register", "/signup", "/sign-up", "/join"],
      loginUrls: ["/login", "/signin", "/sign-in"],
      editUrls: ["/profile/edit", "/settings/profile", "/account/profile", "/account/edit", "/edit-profile"],
      submitPaths: ["/profile/edit", "/settings/profile", "/account/profile", "/account/edit", "/edit-profile"],
      publicUrlExamples,
      avoidPaths: ["/contact", "/contact-us", "/login", "/register", "/search"],
      avoidSelectors: DEFAULT_AVOID_SELECTORS,
      publicPathHints: uniqueStrings(profileExamples.flatMap(publicPathHintsFromExample)),
      publicUrlPattern: derivePublicUrlPattern(profileExamples[0]),
      domainAliases: exampleDomainAliases(siteUrl, publicUrlExamples)
    };
  }

  const site = safeUrl(siteUrl);
  return {
    version: 2,
    placementType: "unknown",
    source: "workbook_example",
    confidence: 0.4,
    submitUrls: site ? [site.toString()] : undefined,
    publicUrlExamples,
    avoidPaths: ["/contact", "/contact-us", "/login", "/register", "/search"],
    avoidSelectors: DEFAULT_AVOID_SELECTORS,
    publicPathHints: uniqueStrings(publicUrlExamples.flatMap(publicPathHintsFromExample)),
    publicUrlPattern: derivePublicUrlPattern(publicUrlExamples[0]),
    domainAliases: exampleDomainAliases(siteUrl, publicUrlExamples)
  };
}

function isReadBlogPublicUrl(rawUrl: string) {
  const parsed = safeUrl(rawUrl);
  if (!parsed) return false;
  return parsed.pathname
    .split("/")
    .filter(Boolean)
    .some((segment) => segment.toLowerCase() === "read-blog");
}

const DEFAULT_AVOID_SELECTORS = [
  "form[action*='search' i]",
  "input[name*='search' i]",
  "input[name*='query' i]",
  "button[name*='delete' i]",
  "a[href*='payment' i]"
];

export function enrichPlaywrightSchemaWithPlacementRecipe(schema: unknown, siteUrl: string, extraExampleUrls: string[] = []) {
  const schemaRecord = readRecord(schema);
  if (!schemaRecord || schemaRecord.kind !== "playwright_steps") return schema;

  const exampleUrls = sanitizePlacementExampleUrls([...workbookExampleUrlsFromSchema(schemaRecord), ...extraExampleUrls]).slice(0, 5);
  const existingRecipe = sanitizePlacementRecipe(readRecord(schemaRecord.placementRecipe));
  const builtRecipe = buildPlacementRecipeFromExamples(siteUrl, exampleUrls);
  const recipe = shouldUseBuiltRecipe(existingRecipe, builtRecipe) ? builtRecipe : existingRecipe ?? builtRecipe;
  if (!recipe) {
    return {
      ...schemaRecord,
      noLegacyTemplateWorkbookExampleUrls: exampleUrls,
      workbookExampleUrls: exampleUrls
    };
  }

  const steps = Array.isArray(schemaRecord.steps)
    ? removeLegacyPlacementResultSteps(
        enrichCaptchaSolveSteps(
          enrichRegistrationOptionSteps(schemaRecord.steps.map((step) => enrichPlacementInstructionStep(step, recipe, exampleUrls)), recipe),
          recipe
        )
      )
    : schemaRecord.steps;

  return {
    ...schemaRecord,
    placementRecipe: recipe,
    noLegacyTemplateWorkbookExampleUrls: exampleUrls,
    workbookExampleUrls: exampleUrls,
    steps
  };
}

export function applyPlacementRecipeToSchema(schema: unknown, recipe: PlacementRecipe) {
  const schemaRecord = readRecord(schema);
  if (!schemaRecord || schemaRecord.kind !== "playwright_steps") return schema;
  const sanitizedRecipe = sanitizePlacementRecipe(readRecord(recipe)) as unknown as PlacementRecipe;
  const exampleUrls = sanitizePlacementExampleUrls([
    ...workbookExampleUrlsFromSchema(schemaRecord),
    ...stringArray(sanitizedRecipe.publicUrlExamples)
  ]).slice(0, 5);
  const steps = Array.isArray(schemaRecord.steps)
    ? removeLegacyPlacementResultSteps(
        enrichCaptchaSolveSteps(
          enrichRegistrationOptionSteps(schemaRecord.steps.map((step) => enrichPlacementInstructionStep(step, sanitizedRecipe, exampleUrls)), sanitizedRecipe),
          sanitizedRecipe
        )
      )
    : schemaRecord.steps;
  return {
    ...schemaRecord,
    placementRecipe: sanitizedRecipe,
    workbookExampleUrls: exampleUrls,
    steps
  };
}

function enrichRegistrationOptionSteps(steps: unknown[], recipe: PlacementRecipe | Record<string, unknown>) {
  if (!steps.some(isRegistrationPasswordStep)) return steps;

  const submitIndex = findRegistrationSubmitStepIndex(steps);
  if (submitIndex < 0) return steps;

  const additions: unknown[] = [];
  if (!steps.some(isRegistrationRadioStep)) {
    additions.push({
      action: "checkIfVisible",
      selector: OPTIONAL_REGISTRATION_RADIO_SELECTOR,
      checked: true,
      timeoutMs: 2000
    });
  }
  if (isReadBlogRecipe(recipe) && !steps.some(isRegistrationSelectStep)) {
    additions.push({
      action: "selectOptionIfVisible",
      selector: OPTIONAL_REGISTRATION_SELECT_SELECTOR,
      preferredValues: ["male", "m", "1"],
      timeoutMs: 2000
    });
  }
  if (additions.length === 0) return steps;

  return [
    ...steps.slice(0, submitIndex),
    ...additions,
    ...steps.slice(submitIndex)
  ];
}

function isReadBlogRecipe(recipe: PlacementRecipe | Record<string, unknown>) {
  const recipeRecord = readRecord(recipe);
  if (typeof recipeRecord?.fingerprint === "string" && recipeRecord.fingerprint.startsWith("read_blog_family:")) return true;
  return stringArray(recipeRecord?.publicPathHints).some((hint) => normalizePathname(hint).toLowerCase() === "/read-blog");
}

function enrichCaptchaSolveSteps(steps: unknown[], recipe: PlacementRecipe | Record<string, unknown>) {
  const recipeRecord = readRecord(recipe);
  if (stringArray(recipeRecord?.captchaKinds).length === 0) return steps;
  if (steps.some((step) => ["solveCaptcha", "solveExtendedCaptcha", "solveTurnstile"].includes(String(readRecord(step)?.action)))) return steps;

  const submitIndex = findRegistrationSubmitStepIndex(steps);
  if (submitIndex < 0) return steps;

  return [
    ...steps.slice(0, submitIndex),
    {
      action: "solveCaptcha",
      timeoutMs: 120_000
    },
    ...steps.slice(submitIndex)
  ];
}

function isRegistrationPasswordStep(step: unknown) {
  const stepRecord = readRecord(step);
  if (!stepRecord || !["fill", "fillIfVisible"].includes(String(stepRecord.action))) return false;
  const value = typeof stepRecord.value === "string" ? stepRecord.value : "";
  const selector = typeof stepRecord.selector === "string" ? stepRecord.selector.toLowerCase() : "";
  return value.includes("{{sitePassword}}") || selector.includes("password");
}

function isRegistrationRadioStep(step: unknown) {
  const stepRecord = readRecord(step);
  if (!stepRecord || !["check", "checkIfVisible"].includes(String(stepRecord.action))) return false;
  const selector = typeof stepRecord.selector === "string" ? stepRecord.selector.toLowerCase() : "";
  return selector.includes("radio") || selector.includes("gender") || selector.includes("sex");
}

function isRegistrationSelectStep(step: unknown) {
  const stepRecord = readRecord(step);
  if (!stepRecord || !["selectOption", "selectOptionIfVisible"].includes(String(stepRecord.action))) return false;
  const selector = typeof stepRecord.selector === "string" ? stepRecord.selector.toLowerCase() : "";
  return selector.includes("gender") || selector.includes("sex");
}

function isRegistrationSubmitStep(step: unknown) {
  const stepRecord = readRecord(step);
  if (!stepRecord || !["click", "clickIfVisible"].includes(String(stepRecord.action))) return false;
  const selector = typeof stepRecord.selector === "string" ? stepRecord.selector.toLowerCase() : "";
  return /submit|sign.?up|register|join|create|continue/.test(selector);
}

function findRegistrationSubmitStepIndex(steps: unknown[]) {
  let result = -1;
  for (let index = 0; index < steps.length; index += 1) {
    if (isRegistrationSubmitStep(steps[index])) result = index;
  }
  return result;
}

function enrichPlacementInstructionStep(step: unknown, recipe: PlacementRecipe | Record<string, unknown>, exampleUrls: string[]) {
  const stepRecord = readRecord(step);
  if (!stepRecord) return step;

  if (stepRecord.action === "followPlacementInstructions") {
    return {
      ...stepRecord,
      recipe,
      timeoutMs: typeof stepRecord.timeoutMs === "number" ? Math.max(stepRecord.timeoutMs, 45_000) : 45_000,
      publicUrlExamples: sanitizePlacementExampleUrls([...stringArray(stepRecord.publicUrlExamples), ...exampleUrls]).slice(0, 5),
      fallbackToProfileDiscovery:
        typeof stepRecord.fallbackToProfileDiscovery === "boolean" ? stepRecord.fallbackToProfileDiscovery : true
    };
  }

  if (stepRecord.action !== "discoverAndFillProfilePlacement") return step;

  return {
    action: "followPlacementInstructions",
    recipe,
    titleValue: "{{anchor}}",
    descriptionValue: typeof stepRecord.descriptionValue === "string" ? stepRecord.descriptionValue : "{{description}}",
    linkValue: typeof stepRecord.linkValue === "string" ? stepRecord.linkValue : "{{plainUrl}}",
    timeoutMs: typeof stepRecord.timeoutMs === "number" ? Math.max(stepRecord.timeoutMs, 45_000) : 45_000,
    publicUrlExamples: exampleUrls,
    fallbackToProfileDiscovery: true
  };
}

function removeLegacyPlacementResultSteps(steps: unknown[]) {
  const result: unknown[] = [];
  let followsInstructionPlacement = false;

  for (const step of steps) {
    const stepRecord = readRecord(step);
    if (stepRecord?.action === "followPlacementInstructions") {
      result.push(step);
      followsInstructionPlacement = true;
      continue;
    }
    if (followsInstructionPlacement && isLegacyPlacementResultStep(stepRecord)) continue;
    followsInstructionPlacement = false;
    result.push(step);
  }

  return result;
}

function isLegacyPlacementResultStep(step: Record<string, unknown> | null) {
  if (!step) return false;
  if (step.action === "assertPageContains") return step.value === "{{plainUrl}}" || step.value === "{{targetUrl}}";
  return step.action === "saveCurrentUrl" && step.saveAs === "placedUrl";
}

function workbookExampleUrlsFromSchema(schema: unknown) {
  const schemaRecord = readRecord(schema);
  if (!schemaRecord) return [];
  const stepExamples = Array.isArray(schemaRecord.steps)
    ? schemaRecord.steps.flatMap((step) => stringArray(readRecord(step)?.exampleProfileUrls))
    : [];
  return sanitizePlacementExampleUrls([
    ...stringArray(schemaRecord.noLegacyTemplateWorkbookExampleUrls),
    ...stringArray(schemaRecord.workbookExampleUrls),
    ...stringArray(readRecord(schemaRecord.placementRecipe)?.publicUrlExamples),
    ...stepExamples
  ]);
}

export function sanitizePlacementExampleUrls(exampleUrls: string[]) {
  return uniqueStrings(exampleUrls.filter(isHttpUrl).filter((exampleUrl) => !isWorkflowUrl(exampleUrl)));
}

function sanitizePlacementRecipe(recipe: Record<string, unknown> | null) {
  if (!recipe) return null;
  if (!("publicUrlExamples" in recipe)) return recipe;
  return {
    ...recipe,
    publicUrlExamples: sanitizePlacementExampleUrls(stringArray(recipe.publicUrlExamples))
  };
}

function isWorkflowUrl(rawUrl: string) {
  const parsed = safeUrl(rawUrl);
  if (!parsed) return true;

  const segments = parsed.pathname
    .split("/")
    .filter(Boolean)
    .map((segment) => decodeURIComponent(segment).trim().toLowerCase());
  const workflowSegment = /^(?:account|admin|compose|dashboard|edit-profile|join|log-?in|logout|register|registration|settings|sign-?in|sign-?up|signup|submit(?:-.+)?|write)$/;
  if (segments.some((segment) => workflowSegment.test(segment))) return true;
  if (segments.some((segment) => /^(?:user[_-])?(?:apple|facebook|google|twitter)[_-](?:auth|login|page|signin)\.(?:asp|aspx|php)$/.test(segment))) return true;
  if (segments.length <= 2 && /^(?:categories|category|tags|tag)$/.test(segments[0] ?? "")) return true;
  if (segments.some((segment, index) => /^(?:add|create|edit)$/.test(segment) && index > 0)) return true;
  if (segments.some((segment) => /^(?:add|create)-(?:account|article|blog|listing|post|product|profile|resource|site|tool)$/.test(segment))) return true;
  if (segments.some((segment) => /^(?:add(?:listing|product|resource|site|tool)|get-featured|tool-submitted)$/.test(segment))) return true;

  const action = ["action", "do", "mode", "page", "route", "task", "view"]
    .map((key) => parsed.searchParams.get(key)?.trim().toLowerCase())
    .filter(Boolean)
    .join(" ");
  return /(?:^|\s)(?:account|compose|create|edit|login|register|registration|settings|signin|signup|submit|write)(?:\s|$)/.test(action);
}

function publicPathHintsFromExample(exampleUrl: string) {
  const parsed = safeUrl(exampleUrl);
  if (!parsed) return [];
  const segments = parsed.pathname.split("/").filter(Boolean);
  const contentIndex = segments.findIndex(isContentPublicSegment);
  if (contentIndex >= 0) return [`/${segments.slice(0, contentIndex + 1).join("/")}/`];
  if (hasContentPublicQuery(parsed)) return [`${normalizePathname(parsed.pathname)}/`.replace("//", "/")];
  const profileIndex = segments.findIndex((segment) => PROFILE_PUBLIC_SEGMENTS.includes(segment.toLowerCase()));
  if (profileIndex >= 0) return [`/${segments.slice(0, profileIndex + 1).join("/")}/`];
  if (isRootSlugProfileExample(parsed)) return ["/"];
  return [];
}

function hasContentPublicPath(exampleUrl: string) {
  const parsed = safeUrl(exampleUrl);
  if (!parsed) return false;
  const segments = parsed.pathname.split("/").filter(Boolean);
  if (segments.some(isContentPublicSegment) || hasContentPublicQuery(parsed)) return true;
  if (hasUnambiguousProfilePublicPath(parsed)) return false;
  return isRootArticlePublicExample(parsed);
}

function hasProfilePublicPath(exampleUrl: string) {
  const parsed = safeUrl(exampleUrl);
  return (
    Boolean(parsed && hasExplicitProfilePublicPath(parsed)) ||
    Boolean(parsed && isProfilePublicPathOrQuery(parsed)) ||
    Boolean(parsed && isRootSlugProfileExample(parsed))
  );
}

function hasExplicitProfilePublicPath(parsed: URL) {
  return parsed.pathname
    .split("/")
    .filter(Boolean)
    .some((segment) => PROFILE_PUBLIC_SEGMENTS.includes(segment.toLowerCase()));
}

function hasUnambiguousProfilePublicPath(parsed: URL) {
  return parsed.pathname
    .split("/")
    .filter(Boolean)
    .some((segment) => segment.toLowerCase() !== "p" && PROFILE_PUBLIC_SEGMENTS.includes(segment.toLowerCase()));
}

function isContentPublicSegment(segment: string) {
  return /^(?:read|read-blog|blog|blogs|post|posts|article|articles|story|stories|news|forum|forums|topic|topics|thread|threads|discussion|discussions|discuss|discuss2|page|pages)$/.test(
    segment.toLowerCase()
  );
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
    /[?&](?:id|u|user|user_id|member_id)=/.test(search) && /profile|member|user|author/.test(pathname)
  );
}

function shouldUseBuiltRecipe(existingRecipe: Record<string, unknown> | null, builtRecipe: PlacementRecipe | null) {
  if (!builtRecipe) return false;
  if (!existingRecipe) return true;
  const existingType = typeof existingRecipe.placementType === "string" ? existingRecipe.placementType : "";
  const builtType = builtRecipe.placementType ?? "";
  if ((!existingType || existingType === "unknown") && builtType !== "unknown") return true;
  return existingType === "content" && builtType === "profile";
}

function isHttpUrl(value: string) {
  return /^https?:\/\//i.test(value);
}

function safeUrl(rawUrl: string | undefined) {
  try {
    return rawUrl ? new URL(rawUrl) : null;
  } catch {
    return null;
  }
}

function isRootSlugProfileExample(parsed: URL) {
  if (!ROOT_SLUG_PROFILE_HOSTS.has(stripWww(parsed.hostname))) return false;
  const segments = parsed.pathname.split("/").filter(Boolean);
  if (segments.length !== 1) return false;
  const slug = decodeURIComponent(segments[0] ?? "").trim().toLowerCase();
  if (!slug || ROOT_SLUG_RESERVED_SEGMENTS.has(slug)) return false;
  return !slug.includes(".") && !/^\d+$/.test(slug);
}

function isRootArticlePublicExample(parsed: URL) {
  if (isRootSlugProfileExample(parsed)) return false;
  const segments = parsed.pathname.split("/").filter(Boolean);
  if (hasContentPublicQuery(parsed)) return true;
  if (segments.length === 1) return isLikelyArticleSlug(segments[0]);
  const lastSegment = segments.at(-1);
  return segments.some((segment) => isContentPublicSegment(segment)) || isLikelyArticleSlug(lastSegment);
}

function isLikelyArticleSlug(segment: string | undefined) {
  const normalized = decodeURIComponent(segment ?? "").trim().toLowerCase();
  if (!normalized || normalized.includes(".") || /^\d+$/.test(normalized)) return false;
  if (PROFILE_PUBLIC_SEGMENTS.includes(normalized) || ROOT_SLUG_RESERVED_SEGMENTS.has(normalized)) return false;
  return /[a-z]/.test(normalized) && (normalized.includes("-") || normalized.length >= 12);
}

function stripWww(input: string) {
  return input.toLowerCase().replace(/^www\./, "");
}

function normalizePathname(pathname: string) {
  const normalized = `/${pathname.split("/").filter(Boolean).join("/")}`;
  return normalized === "/" ? "" : normalized;
}

function derivePublicUrlPattern(exampleUrl: string | undefined) {
  const parsed = safeUrl(exampleUrl);
  if (!parsed) return undefined;
  const segments = parsed.pathname.split("/").filter(Boolean);
  if (segments.length === 0) return `${parsed.origin}/`;
  const ownerIndex = segments.findIndex((segment, index) => index > 0 && PROFILE_PUBLIC_SEGMENTS.includes((segments[index - 1] ?? "").toLowerCase()));
  const patterned = segments.map((segment, index) => {
    if (index === ownerIndex) return "{owner}";
    if (/^\d+$/.test(segment) || /^[a-f0-9]{12,}$/i.test(segment)) return "{id}";
    return segment;
  });
  return `${parsed.origin}/${patterned.join("/")}`;
}

function exampleDomainAliases(siteUrl: string, exampleUrls: string[]) {
  const site = safeUrl(siteUrl);
  if (!site) return [];
  const siteHost = stripWww(site.hostname);
  return uniqueStrings(
    exampleUrls.flatMap((exampleUrl) => {
      const parsed = safeUrl(exampleUrl);
      if (!parsed) return [];
      const exampleHost = stripWww(parsed.hostname);
      return exampleHost && exampleHost !== siteHost ? [exampleHost] : [];
    })
  ).slice(0, 5);
}

function readRecord(input: unknown): Record<string, unknown> | null {
  return input && typeof input === "object" && !Array.isArray(input) ? (input as Record<string, unknown>) : null;
}

function stringArray(input: unknown) {
  return Array.isArray(input) ? input.filter((item): item is string => typeof item === "string" && item.trim().length > 0) : [];
}

function uniqueStrings(values: string[]) {
  return [...new Set(values.filter(Boolean))];
}
