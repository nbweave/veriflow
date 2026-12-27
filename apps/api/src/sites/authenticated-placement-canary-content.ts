import { exactOssnRegistrationFamilyContract, sameExactOssnPage } from "./ossn-family-contract";
import { buildAuthenticatedPlacementCanarySchema } from "./authenticated-placement-canary-profile";
import {
  CAPTCHA_OR_BOT_CHALLENGE_SELECTOR,
  arrayValue,
  normalizePath,
  exactEvidenceField,
  firstObservedOwnProfileUrl,
  sameSite,
  record,
  stringValue
} from "./authenticated-placement-canary-shared";

const NON_RECAPTCHA_BOT_CHALLENGE_SELECTOR = [
  "iframe[src*='challenges.cloudflare.com']",
  ".cf-turnstile",
  "img[src*='captcha' i]",
  "input[name='captcha' i]",
  "*:text-is('Checking your browser')",
  "*:text-is('Just a moment')"
].join(", ");

/**
 * Builds a deterministic canary for an authenticated WriteFreely editor.
 *
 * WriteFreely publishes asynchronously from #writer via #publish and then
 * redirects to /{collection}/{slug}.  The adapter is compiled only when all
 * three pieces were observed independently: the authenticated editor field,
 * the authenticated publish control, and a same-site workbook public post.
 * It does not probe alternative routes or selectors.
 */
export function buildAuthenticatedWriteFreelyContentCanarySchema(
  analysisInput: unknown,
  schemaInput: unknown,
  siteUrlInput: unknown
): Record<string, unknown> | null {
  const analysis = record(analysisInput);
  const registrationProbe = record(analysis?.registrationProbe);
  const registrationEvidence = record(registrationProbe?.evidence);
  const placementMap = record(analysis?.authenticatedPlacementMap);
  const submit = exactEvidenceField(record(record(placementMap?.controls)?.submit));
  const schema = record(schemaInput);
  const recipe = record(schema?.placementRecipe);
  const siteUrl = stringValue(siteUrlInput);
  const username = stringValue(registrationProbe?.assignedUsername);
  const authenticationEntryUrl = stringValue(registrationProbe?.profileUrl) ?? stringValue(registrationEvidence?.url);
  const editorUrl = stringValue(placementMap?.profileUrl) ?? stringValue(registrationEvidence?.url);

  if (
    registrationProbe?.status !== "registered" ||
    !username ||
    !siteUrl ||
    !authenticationEntryUrl ||
    !editorUrl ||
    !isObservedWriteFreelyEditorField(registrationEvidence?.fields) ||
    submit?.selector !== "#publish" ||
    !hasObservedNavigationSelector(placementMap?.navigation, "#view-posts") ||
    !sameSite(siteUrl, authenticationEntryUrl) ||
    !sameSite(siteUrl, editorUrl)
  ) return null;

  const publicUrlExamples = writeFreelyPublicExamples(
    recipe?.publicUrlExamples ?? schema?.workbookExampleUrls,
    siteUrl
  );
  if (publicUrlExamples.length === 0) return null;

  return {
    kind: "playwright_steps",
    steps: [
      { action: "goto", url: authenticationEntryUrl },
      {
        action: "manualReviewIfSelector",
        selector: CAPTCHA_OR_BOT_CHALLENGE_SELECTOR,
        message: "CAPTCHA detected before authenticated WriteFreely canary",
        timeoutMs: 1_000,
        errorType: "captcha"
      },
      { action: "authenticateWithAssignedCredentials", timeoutMs: 20_000 },
      {
        action: "manualReviewIfSelector",
        selector: CAPTCHA_OR_BOT_CHALLENGE_SELECTOR,
        message: "CAPTCHA detected after authenticated WriteFreely sign-in",
        timeoutMs: 2_000,
        errorType: "captcha"
      },
      { action: "goto", url: editorUrl },
      {
        action: "manualReviewIfSelector",
        selector: CAPTCHA_OR_BOT_CHALLENGE_SELECTOR,
        message: "CAPTCHA detected in authenticated WriteFreely editor",
        timeoutMs: 2_000,
        errorType: "captcha"
      },
      {
        action: "fill",
        selector: "#writer",
        value: "# Reference {{jobIdSuffix}}\n\n{{description}}\n\n{{markdownLink}}"
      },
      { action: "click", selector: "#publish" },
      { action: "waitForURL", value: "{{uniqueUsername}}", timeoutMs: 20_000 },
      { action: "assertPageContains", value: "{{plainUrl}}" },
      { action: "saveCurrentUrl", saveAs: "placedUrl" },
      { action: "screenshot", name: "authenticated-writefreely-content-canary" }
    ],
    retryPolicy: {
      retryableErrorTypes: ["timeout", "network", "rate_limited"],
      nonRetryableErrorTypes: ["captcha", "auth", "validation", "manual_review"]
    },
    success: { profileUrl: "{{placedUrl}}", placedUrl: "{{placedUrl}}" }
  };
}

/**
 * Builds a strict Open Source Social Network wall-post canary.  Exact composer
 * selectors must come from a fresh authenticated landing-page mapping, while
 * the public profile URL must contain the exact registered username.
 */
export function buildAuthenticatedOssnContentCanarySchema(
  analysisInput: unknown,
  siteUrlInput: unknown
): Record<string, unknown> | null {
  const analysis = record(analysisInput);
  const registrationMap = record(analysis?.registrationMap);
  const registrationProbe = record(analysis?.registrationProbe);
  const registrationEvidence = record(registrationProbe?.evidence);
  const authenticatedMapping = record(analysis?.authenticatedMapping);
  const mappingEvidence = authenticatedMapping?.status === "mapped" ? record(authenticatedMapping?.evidence) : null;
  const siteUrl = stringValue(siteUrlInput);
  const username = stringValue(registrationProbe?.assignedUsername);
  const familyContract = exactOssnRegistrationFamilyContract(registrationMap);
  // OSSN's /action/user/login is an action endpoint and cannot be used as a
  // browser entrypoint for a later placement run. Always derive its exact
  // landing page from the vetted registration contract.
  const authenticationEntryUrl = familyContract?.homeUrl
    ?? stringValue(registrationProbe?.profileUrl)
    ?? stringValue(registrationEvidence?.url);
  const composerUrl = stringValue(mappingEvidence?.url);
  const composer = observedOssnComposer(mappingEvidence?.fields);
  const submit = observedOssnSubmit(mappingEvidence?.navigation);
  if (
    registrationProbe?.status !== "registered" ||
    !username ||
    !siteUrl ||
    !authenticationEntryUrl ||
    !composerUrl ||
    !composer ||
    !submit ||
    !familyContract ||
    !sameSite(siteUrl, authenticationEntryUrl) ||
    !sameExactOssnPage(authenticationEntryUrl, familyContract.homeUrl) ||
    !sameExactOssnPage(composerUrl, familyContract.homeUrl)
  ) return null;

  const observedPublicProfileUrl = firstObservedOwnProfileUrl(registrationEvidence?.navigation, username, siteUrl)
    ?? firstObservedOwnProfileUrl(mappingEvidence?.navigation, username, siteUrl);
  const publicProfileUrl = familyContract.publicProfileUrl(username);
  if (
    !observedPublicProfileUrl ||
    !publicProfileUrl ||
    !sameExactOssnPage(observedPublicProfileUrl, publicProfileUrl)
  ) return null;

  return {
    kind: "playwright_steps",
    steps: [
      { action: "goto", url: authenticationEntryUrl },
      {
        action: "manualReviewIfSelector",
        selector: CAPTCHA_OR_BOT_CHALLENGE_SELECTOR,
        message: "CAPTCHA detected before authenticated OSSN canary",
        timeoutMs: 1_000,
        errorType: "captcha"
      },
      { action: "authenticateWithAssignedCredentials", timeoutMs: 20_000, loginUrl: familyContract.loginUrl },
      {
        action: "manualReviewIfSelector",
        selector: CAPTCHA_OR_BOT_CHALLENGE_SELECTOR,
        message: "CAPTCHA detected after authenticated OSSN sign-in",
        timeoutMs: 2_000,
        errorType: "captcha"
      },
      { action: "goto", url: composerUrl },
      { action: composer.action, selector: composer.selector, value: "{{description}}\n\n{{plainUrl}}" },
      { action: "click", selector: submit.selector },
      { action: "waitForTimeout", timeoutMs: 2_500 },
      { action: "goto", url: publicProfileUrl },
      { action: "waitForTimeout", timeoutMs: 2_500 },
      { action: "assertPageContains", value: "{{plainUrl}}" },
      { action: "saveCurrentUrl", saveAs: "placedUrl" },
      { action: "screenshot", name: "authenticated-ossn-content-canary" }
    ],
    retryPolicy: {
      retryableErrorTypes: ["timeout", "network", "rate_limited"],
      nonRetryableErrorTypes: ["captcha", "auth", "validation", "manual_review"]
    },
    success: { profileUrl: publicProfileUrl, placedUrl: "{{placedUrl}}" }
  };
}

/**
 * Builds a public WoWonder timeline-post canary only from a fresh mapping of
 * the platform's exact publisher form. The worker must resolve the newly
 * created same-site /post/ permalink before the anonymous public gate runs.
 */
export function buildAuthenticatedWoWonderFeedCanarySchema(
  analysisInput: unknown,
  siteUrlInput: unknown
): Record<string, unknown> | null {
  const analysis = record(analysisInput);
  const registrationProbe = record(analysis?.registrationProbe);
  const registrationEvidence = record(registrationProbe?.evidence);
  const authenticatedMapping = record(analysis?.authenticatedMapping);
  const mappingEvidence = authenticatedMapping?.status === "mapped" ? record(authenticatedMapping?.evidence) : null;
  const siteUrl = stringValue(siteUrlInput);
  const username = stringValue(registrationProbe?.assignedUsername);
  const authenticationEntryUrl = stringValue(registrationProbe?.profileUrl) ?? stringValue(registrationEvidence?.url);
  const composerUrl = stringValue(mappingEvidence?.url);
  const publisherContract = exactWoWonderFeedContract(mappingEvidence?.contracts);
  if (
    registrationProbe?.status !== "registered" ||
    !username ||
    !siteUrl ||
    !authenticationEntryUrl ||
    !composerUrl ||
    !hasObservedWoWonderComposer(mappingEvidence?.fields) ||
    !publisherContract ||
    !sameSite(siteUrl, authenticationEntryUrl) ||
    !sameSite(siteUrl, composerUrl)
  ) return null;

  return {
    kind: "playwright_steps",
    steps: [
      { action: "goto", url: authenticationEntryUrl },
      {
        action: "manualReviewIfSelector",
        selector: CAPTCHA_OR_BOT_CHALLENGE_SELECTOR,
        message: "CAPTCHA detected before authenticated WoWonder canary",
        timeoutMs: 1_000,
        errorType: "captcha"
      },
      { action: "authenticateWithAssignedCredentials", timeoutMs: 20_000 },
      {
        action: "manualReviewIfSelector",
        selector: CAPTCHA_OR_BOT_CHALLENGE_SELECTOR,
        message: "CAPTCHA detected after authenticated WoWonder sign-in",
        timeoutMs: 2_000,
        errorType: "captcha"
      },
      { action: "goto", url: composerUrl },
      { action: "fill", selector: "textarea[name='postText']", value: "{{description}}\n\n{{plainUrl}}" },
      { action: "submitWoWonderFeedPost", submitLabel: publisherContract.submitLabel, timeoutMs: 20_000 },
      { action: "goto", url: "{{placedUrl}}" },
      { action: "waitForTimeout", timeoutMs: 2_500 },
      { action: "assertPageContains", value: "{{plainUrl}}" },
      { action: "screenshot", name: "authenticated-wowonder-feed-canary" }
    ],
    retryPolicy: {
      retryableErrorTypes: ["timeout", "network", "rate_limited"],
      nonRetryableErrorTypes: ["captcha", "auth", "validation", "manual_review"]
    },
    success: { profileUrl: "{{placedUrl}}", placedUrl: "{{placedUrl}}" }
  };
}

/**
 * Builds a single authenticated content canary for the workbook-proven
 * read-blog family. Unlike the generic placement learner, this path is
 * intentionally fixed to the same-origin /create-blog route and a small set
 * of family selectors. It never falls back to a profile or semantic form.
 */
export function buildAuthenticatedContentPlacementCanarySchema(
  analysisInput: unknown,
  schemaInput: unknown,
  siteUrlInput: unknown
): Record<string, unknown> | null {
  const analysis = record(analysisInput);
  const registrationProbe = record(analysis?.registrationProbe);
  const registrationEvidence = record(registrationProbe?.evidence);
  const schema = record(schemaInput);
  const recipe = record(schema?.placementRecipe);
  const siteUrl = stringValue(siteUrlInput);
  const username = stringValue(registrationProbe?.assignedUsername);
  const authenticationEntryUrl = stringValue(registrationProbe?.profileUrl) ?? stringValue(registrationEvidence?.url);
  if (
    registrationProbe?.status !== "registered" ||
    !username ||
    !siteUrl ||
    !authenticationEntryUrl ||
    recipe?.fingerprint !== "read_blog_family:content" ||
    recipe?.placementType !== "content" ||
    !sameSite(siteUrl, authenticationEntryUrl)
  ) return null;

  const contentSubmitUrl = firstReadBlogSubmitUrl(recipe, siteUrl);
  if (!contentSubmitUrl) return null;

  const mappedEditor = exactMappedReadBlogEditor(record(analysis?.authenticatedMapping), contentSubmitUrl);
  if (mappedEditor) {
    return {
      kind: "playwright_steps",
      steps: [
        { action: "goto", url: authenticationEntryUrl },
        {
          action: "manualReviewIfSelector",
          selector: CAPTCHA_OR_BOT_CHALLENGE_SELECTOR,
          message: "CAPTCHA detected before authenticated content canary",
          timeoutMs: 1_000,
          errorType: "captcha"
        },
        { action: "authenticateWithAssignedCredentials", timeoutMs: 20_000 },
        {
          action: "manualReviewIfSelector",
          selector: CAPTCHA_OR_BOT_CHALLENGE_SELECTOR,
          message: "CAPTCHA detected after authenticated content sign-in",
          timeoutMs: 2_000,
          errorType: "captcha"
        },
        { action: "goto", url: contentSubmitUrl },
        {
          action: "manualReviewIfSelector",
          selector: mappedEditor.captcha ? NON_RECAPTCHA_BOT_CHALLENGE_SELECTOR : CAPTCHA_OR_BOT_CHALLENGE_SELECTOR,
          message: mappedEditor.captcha
            ? "Unsupported bot challenge detected on authenticated read-blog editor"
            : "CAPTCHA detected on authenticated read-blog editor",
          timeoutMs: 2_000,
          errorType: "captcha"
        },
        { action: "fill", selector: mappedEditor.titleSelector, value: "Authorized reference {{jobIdSuffix}}" },
        { action: "fill", selector: mappedEditor.descriptionSelector, value: "{{description}}" },
        { action: "selectOption", selector: mappedEditor.categorySelector, value: mappedEditor.categoryValue },
        {
          action: "fillTinyMceEditor",
          frameSelector: mappedEditor.frameSelector,
          value: "{{description}}\n\n{{plainUrl}}",
          timeoutMs: 20_000
        },
        { action: "fillMappedReadBlogTags", timeoutMs: 10_000 },
        { action: "uploadNeutralReadBlogThumbnail", selector: mappedEditor.thumbnailSelector, timeoutMs: 10_000 },
        ...(mappedEditor.captcha
          ? [{
              action: "solveCaptcha" as const,
              kind: mappedEditor.captcha.kind,
              siteKeySelector: mappedEditor.captcha.siteKeySelector,
              responseSelector: mappedEditor.captcha.responseSelector,
              provider: "capmonster" as const,
              timeoutMs: 120_000
            }]
          : []),
        { action: "click", selector: mappedEditor.submitSelector },
        {
          action: "manualReviewIfSelector",
          selector: "*:text-is('Your post was submitted, we will review your content soon.')",
          message: "Authenticated read-blog submission is pending site moderation",
          timeoutMs: 2_000,
          errorType: "manual_review"
        },
        { action: "waitForURL", value: "/read-blog/", timeoutMs: 30_000 },
        { action: "assertPageContains", value: "{{plainUrl}}" },
        { action: "saveCurrentUrl", saveAs: "placedUrl" },
        { action: "screenshot", name: "authenticated-mapped-read-blog-canary" }
      ],
      retryPolicy: {
        retryableErrorTypes: ["timeout", "network", "rate_limited"],
        nonRetryableErrorTypes: ["captcha", "auth", "validation", "manual_review"]
      },
      success: { profileUrl: "{{placedUrl}}", placedUrl: "{{placedUrl}}" }
    };
  }

  // Never let an inferred family fallback outrank a fresh exact profile map.
  // This keeps sites that merely resemble the read-blog family on the safer,
  // independently observed placement surface.
  if (buildAuthenticatedPlacementCanarySchema(analysisInput)) return null;

  // A fresh negative observation is stronger than a stale workbook family
  // example. Do not keep retrying a removed /create-blog route or a mapped
  // page that no longer exposes the exact read-blog editor contract.
  if (legacyReadBlogFallbackBlocked(analysis, contentSubmitUrl)) return null;

  // A workbook example is necessary only for the legacy family fallback.
  // Exact current-site authenticated editor evidence is stronger and can
  // safely stand on its own because the resulting public URL is still
  // verified after the single controlled publish.
  const publicUrlExamples = readBlogPublicExamples(recipe?.publicUrlExamples, siteUrl);
  if (publicUrlExamples.length === 0) return null;

  const canaryRecipe = {
    version: 2,
    placementType: "content",
    fingerprint: "read_blog_family:content",
    source: "platform_pattern",
    confidence: 0.86,
    contentSubmitUrls: [contentSubmitUrl],
    submitUrls: [contentSubmitUrl],
    submitPaths: [new URL(contentSubmitUrl).pathname],
    publicUrlExamples,
    avoidPaths: ["/contact", "/contact-us", "/profile/edit", "/settings", "/account", "/search"],
    titleSelectors: ["input[name='blog_title']", "input[name='title']", "input[id='blog_title']", "input[id='title']"],
    descriptionSelectors: [
      "textarea[name='blog_content']",
      "textarea[name='content']",
      "textarea[name='description']",
      "textarea[id='blog_content']",
      "textarea[id='content']",
      "[contenteditable='true'][data-id*='blog' i]"
    ],
    submitSelectors: [
      "button[type='submit']",
      "input[type='submit']",
      "button[id*='publish' i]",
      "button[name*='publish' i]",
      "button:has-text('Publish')",
      "button:has-text('Create Blog')"
    ],
    publicPathHints: ["/read-blog/"],
    ...(stringValue(recipe?.publicUrlPattern) ? { publicUrlPattern: stringValue(recipe?.publicUrlPattern)! } : {})
  };

  return {
    kind: "playwright_steps",
    steps: [
      { action: "goto", url: authenticationEntryUrl },
      {
        action: "manualReviewIfSelector",
        selector: CAPTCHA_OR_BOT_CHALLENGE_SELECTOR,
        message: "CAPTCHA detected before authenticated content canary",
        timeoutMs: 1_000,
        errorType: "captcha"
      },
      { action: "authenticateWithAssignedCredentials", timeoutMs: 20_000 },
      {
        action: "manualReviewIfSelector",
        selector: CAPTCHA_OR_BOT_CHALLENGE_SELECTOR,
        message: "CAPTCHA detected after authenticated content sign-in",
        timeoutMs: 2_000,
        errorType: "captcha"
      },
      {
        action: "followPlacementInstructions",
        recipe: canaryRecipe,
        titleValue: "{{anchor}}",
        descriptionValue: "{{description}}",
        linkValue: "{{plainUrl}}",
        publicUrlExamples,
        timeoutMs: 45_000,
        fallbackToProfileDiscovery: false,
        strictRecipeSelectors: true
      },
      { action: "screenshot", name: "authenticated-content-placement-canary" }
    ],
    retryPolicy: {
      retryableErrorTypes: ["timeout", "network", "rate_limited"],
      nonRetryableErrorTypes: ["captcha", "auth", "validation", "manual_review"]
    },
    success: { profileUrl: "{{placedUrl}}", placedUrl: "{{placedUrl}}" }
  };
}

function legacyReadBlogFallbackBlocked(analysis: Record<string, unknown> | null, contentSubmitUrl: string) {
  const preflight = record(analysis?.learningPreflight);
  if (preflight?.status === "terminal_blocked") return true;
  const mapping = record(analysis?.authenticatedMapping);
  const evidence = record(mapping?.evidence);
  const mappedUrl = stringValue(evidence?.url);
  if (mapping?.status !== "mapped" || !mappedUrl || !sameSite(contentSubmitUrl, mappedUrl)) return false;
  try {
    return normalizePath(new URL(mappedUrl).pathname) === normalizePath(new URL(contentSubmitUrl).pathname);
  } catch {
    return false;
  }
}

function exactMappedReadBlogEditor(mappingInput: Record<string, unknown> | null, contentSubmitUrl: string) {
  if (mappingInput?.status !== "mapped") return null;
  const evidence = record(mappingInput.evidence);
  const mappedUrl = stringValue(evidence?.url);
  const fields = arrayValue(evidence?.fields).map(record).filter((field): field is Record<string, unknown> => Boolean(field));
  const navigation = arrayValue(evidence?.navigation).map(record).filter((entry): entry is Record<string, unknown> => Boolean(entry));
  const captcha = exactMappedCaptchaChallenge(evidence?.captchaChallenges);
  if (!mappedUrl || !sameSite(contentSubmitUrl, mappedUrl) || normalizePath(new URL(mappedUrl).pathname) !== "/create-blog") return null;

  const hasField = (tag: string, name: string, selector: string) => fields.some((field) => {
    const fieldName = typeof field.name === "string" ? field.name.trim().toLowerCase() : "";
    return stringValue(field.tag)?.toLowerCase() === tag && fieldName === name && stringValue(field.selector) === selector;
  });
  const exactSubmit = navigation.some((entry) =>
    (stringValue(entry.text) ?? "").replace(/\s+/g, " ").trim().toLowerCase() === "publish" &&
    stringValue(entry.selector) === "button[type='submit']"
  );
  const title = fields.find((field) =>
    ["input", "textarea"].includes(stringValue(field.tag)?.toLowerCase() ?? "") &&
    stringValue(field.name)?.toLowerCase() === "blog_title" &&
    stringValue(field.selector) === "#blog_title"
  );
  const category = fields.find((field) =>
    stringValue(field.tag)?.toLowerCase() === "select" &&
    stringValue(field.name)?.toLowerCase() === "blog_category" &&
    stringValue(field.selector) === "#blog_category"
  );
  const frame = fields.find((field) =>
    stringValue(field.tag)?.toLowerCase() === "iframe" &&
    (typeof field.name !== "string" || field.name.trim() === "") &&
    ["#blog_content_ifr", "#blog_ifr"].includes(stringValue(field.selector) ?? "")
  );
  const categoryOptions = arrayValue(category?.options).map(record).filter((option): option is Record<string, unknown> => Boolean(option));
  const neutralCategory = exactMappedNeutralCategory(categoryOptions);
  if (
    !title ||
    !hasField("textarea", "blog_description", "#new-blog-desc") ||
    !frame ||
    !hasField("select", "blog_category", "#blog_category") ||
    !hasField("input", "thumbnail", "#thumbnail") ||
    !neutralCategory ||
    !exactSubmit
  ) return null;

  return {
    titleSelector: "#blog_title",
    descriptionSelector: "#new-blog-desc",
    frameSelector: stringValue(frame.selector)!,
    categorySelector: "#blog_category",
    categoryValue: neutralCategory,
    thumbnailSelector: "#thumbnail",
    submitSelector: "button[type='submit']",
    captcha
  };
}

function exactMappedNeutralCategory(options: Record<string, unknown>[]) {
  const available = options.filter((option) => {
    const value = stringValue(option.value);
    return Boolean(value && value !== "0" && option.disabled === false);
  });
  const preferredLabels = [
    "other",
    "education",
    "science and technology",
    "technology & ai",
    "business & entrepreneurship",
    "news & society"
  ];
  for (const preferred of preferredLabels) {
    const option = available.find((entry) => (stringValue(entry.label) ?? "").trim().toLowerCase() === preferred);
    if (option) return stringValue(option.value)!;
  }
  return stringValue(available[0]?.value) ?? null;
}

function exactMappedCaptchaChallenge(input: unknown) {
  const challenges = arrayValue(input).map(record).filter((entry): entry is Record<string, unknown> => Boolean(entry));
  const recaptcha = challenges.find((entry) =>
    stringValue(entry.kind) === "recaptcha_v2" &&
    stringValue(entry.siteKeySelector) === ".g-recaptcha" &&
    stringValue(entry.responseSelector) === "textarea[name='g-recaptcha-response']"
  );
  return recaptcha
    ? {
        kind: "recaptcha_v2" as const,
        siteKeySelector: ".g-recaptcha",
        responseSelector: "textarea[name='g-recaptcha-response']"
      }
    : null;
}

function firstReadBlogSubmitUrl(recipe: Record<string, unknown>, siteUrl: string) {
  const entries = [
    ...stringArray(recipe.contentSubmitUrls),
    ...stringArray(recipe.submitUrls),
    ...stringArray(recipe.submitPaths)
  ];
  for (const entry of entries) {
    try {
      const url = new URL(entry, siteUrl);
      if (sameSite(siteUrl, url.toString()) && normalizePath(url.pathname) === "/create-blog") return url.toString();
    } catch {
      // Ignore malformed workbook recipe entries.
    }
  }
  return null;
}

function readBlogPublicExamples(input: unknown, siteUrl: string) {
  return stringArray(input).filter((entry) => {
    try {
      const url = new URL(entry);
      return sameSite(siteUrl, url.toString()) && url.pathname.split("/").filter(Boolean).some((segment) => segment.toLowerCase() === "read-blog");
    } catch {
      return false;
    }
  }).slice(0, 5);
}

function writeFreelyPublicExamples(input: unknown, siteUrl: string) {
  return stringArray(input).filter((entry) => {
    try {
      const url = new URL(entry);
      const segments = url.pathname.split("/").filter(Boolean);
      return sameSite(siteUrl, url.toString()) && segments.length >= 2 && !segments[0].startsWith("me");
    } catch {
      return false;
    }
  }).slice(0, 5);
}

function isObservedWriteFreelyEditorField(input: unknown) {
  if (!Array.isArray(input)) return false;
  return input.some((entry) => {
    const field = record(entry);
    return field?.selector === "#writer" && field?.tag === "textarea";
  });
}

function hasObservedNavigationSelector(input: unknown, selector: string) {
  if (!Array.isArray(input)) return false;
  return input.some((entry) => record(entry)?.selector === selector);
}

function observedOssnComposer(input: unknown) {
  if (!Array.isArray(input)) return null;
  for (const entry of input) {
    const field = record(entry);
    if (
      field?.selector === ".ossn-wall-textarea" &&
      field?.tag === "div" &&
      /what(?:'|’)?s on your mind/i.test(stringValue(field?.placeholder) ?? "")
    ) return { action: "setContent" as const, selector: ".ossn-wall-textarea" };
    if (
      field?.selector === "textarea[name='post']" &&
      field?.tag === "textarea" &&
      field?.type === "textarea" &&
      field?.name === "post" &&
      /what(?:'|’)?s on your mind/i.test(stringValue(field?.placeholder) ?? "")
    ) return { action: "fill" as const, selector: "textarea[name='post']" };
  }
  return null;
}

function observedOssnSubmit(input: unknown) {
  if (!Array.isArray(input)) return null;
  for (const entry of input) {
    const control = record(entry);
    if (control?.selector === ".ossn-wall-post" && /^post$/i.test(stringValue(control?.text) ?? "")) {
      return { selector: ".ossn-wall-post" };
    }
  }
  return null;
}

function hasObservedWoWonderComposer(input: unknown) {
  return arrayValue(input).some((entry) => {
    const field = record(entry);
    return field?.tag === "textarea" && field?.name === "postText" && field?.selector === "textarea[name='postText']";
  });
}

function exactWoWonderFeedContract(input: unknown) {
  const contract = record(record(input)?.woWonderFeed);
  const submitLabel = stringValue(contract?.submitLabel);
  return contract?.formSelector === "#publisher-box-focus" &&
    contract?.textareaSelector === "textarea[name='postText']" &&
    contract?.submitSelector === "button#publisher-button" &&
    (submitLabel === "Share" || submitLabel === "Post") &&
    contract?.submitType === "button"
    ? { submitLabel }
    : null;
}

function stringArray(input: unknown) {
  return Array.isArray(input)
    ? [...new Set(input.filter((value): value is string => typeof value === "string").map((value) => value.trim()).filter(Boolean))]
    : [];
}
