import { dleOwnProfileUrl } from "./authenticated-mapping-probe";
import { exactMybbExtendedRegistrationContract } from "./mybb-family-contract";
import {
  operatorSelectedRunnablePlacementSurfaceCandidate,
  type PlacementSurfaceCandidate
} from "./placement-surface-discovery";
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

/**
 * Generic profile-surface canary produced from the Placement Surface Discovery
 * snapshot. It is intentionally narrower than the discovery phase: the selected
 * surface must already have exact authenticated selectors and a same-site
 * anonymous public URL candidate. `/home/*` and other authenticated routes are
 * not accepted as public evidence.
 */
export function buildAuthenticatedSurfaceCandidateCanarySchema(
  analysisInput: unknown,
  siteUrlInput: unknown
): Record<string, unknown> | null {
  const analysis = record(analysisInput);
  const registrationProbe = record(analysis?.registrationProbe);
  const registrationEvidence = record(registrationProbe?.evidence);
  const authenticationEntryUrl = stringValue(registrationProbe?.profileUrl) ?? stringValue(registrationEvidence?.url);
  const siteUrl = stringValue(siteUrlInput);
  const surface = operatorSelectedRunnablePlacementSurfaceCandidate(analysisInput);
  if (
    !shouldUseSurfaceCandidateCanary(analysisInput) ||
    registrationProbe?.status !== "registered" ||
    !siteUrl ||
    !authenticationEntryUrl ||
    !surface ||
    !surface.settingsUrl ||
    !surface.publicUrl ||
    !surface.fieldSelector ||
    !surface.saveSelector ||
    !isSupportedProfileSurface(surface)
  ) return null;

  try {
    const site = new URL(siteUrl);
    const authenticationEntry = new URL(stripVolatileSessionParameters(authenticationEntryUrl));
    const settings = new URL(stripVolatileSessionParameters(surface.settingsUrl));
    const publicProfile = new URL(surface.publicUrl);
    if (
      !isSafeHttpsSameSite(site, authenticationEntry) ||
      !isSafeHttpsSameSite(site, settings) ||
      !isSafeHttpsSameSite(site, publicProfile) ||
      isAuthenticatedPrivateRoute(publicProfile)
    ) return null;

    const textSurface = ["bio", "about", "signature", "custom_profile_field"].includes(surface.surfaceType);
    const value = textSurface ? "{{description}}\n\n{{plainUrl}}" : "{{targetUrl}}";
    return {
      kind: "playwright_steps",
      requiresCleanPublicVerification: true,
      steps: [
        { action: "goto", url: authenticationEntry.toString() },
        {
          action: "manualReviewIfSelector",
          selector: CAPTCHA_OR_BOT_CHALLENGE_SELECTOR,
          message: "CAPTCHA detected before authenticated profile-surface canary",
          timeoutMs: 1_000,
          errorType: "captcha"
        },
        { action: "authenticateWithAssignedCredentials", timeoutMs: 20_000 },
        {
          action: "manualReviewIfSelector",
          selector: CAPTCHA_OR_BOT_CHALLENGE_SELECTOR,
          message: "CAPTCHA detected after authenticated profile-surface sign-in",
          timeoutMs: 2_000,
          errorType: "captcha"
        },
        { action: "goto", url: settings.toString() },
        {
          action: "manualReviewIfSelector",
          selector: CAPTCHA_OR_BOT_CHALLENGE_SELECTOR,
          message: "CAPTCHA detected on authenticated profile-surface editor",
          timeoutMs: 2_000,
          errorType: "captcha"
        },
        { action: "fill", selector: surface.fieldSelector, value },
        { action: "click", selector: surface.saveSelector },
        { action: "waitForTimeout", timeoutMs: 1_000 },
        { action: "goto", url: settings.toString() },
        { action: "waitForSelector", selector: surface.fieldSelector, timeoutMs: 10_000 },
        {
          action: "assertFieldValueContains",
          selector: surface.fieldSelector,
          value: textSurface ? "{{plainUrl}}" : "{{targetUrl}}",
          surfaceType: surface.surfaceType
        },
        { action: "goto", url: publicProfile.toString() },
        { action: "saveCurrentUrl", saveAs: "placedUrl" },
        { action: "screenshot", name: `authenticated-${surface.surfaceType}-surface-canary` }
      ],
      retryPolicy: {
        retryableErrorTypes: ["timeout", "network", "rate_limited"],
        nonRetryableErrorTypes: ["captcha", "auth", "validation", "manual_review"]
      },
      placementSurfaceCandidateId: surface.id,
      success: { profileUrl: publicProfile.toString(), placedUrl: publicProfile.toString() }
    };
  } catch {
    return null;
  }
}

function shouldUseSurfaceCandidateCanary(analysisInput: unknown) {
  if (operatorSelectedRunnablePlacementSurfaceCandidate(analysisInput)) return true;
  const placement = record(record(record(analysisInput)?.sitePreparation)?.placement);
  if (
    placement?.compatibilityReason === "surface_value_saved_but_not_publicly_rendered" ||
    placement?.blockerCode === "surface_value_saved_but_not_publicly_rendered" ||
    placement?.compatibilityReason === "profile_field_saved_but_not_publicly_rendered" ||
    placement?.placementCapability === "private_or_non_rendered_website" ||
    placement?.placementCapability === "private_or_non_rendered_about" ||
    /^private_or_non_rendered_/i.test(stringValue(placement?.placementCapability) ?? "") ||
    placement?.blockerCode === "profile_field_saved_but_not_publicly_rendered"
  ) return true;
  const snapshot = record(record(analysisInput)?.placementSurfaceDiscovery);
  const selectedId = stringValue(snapshot?.selectedCandidateId);
  const candidates = arrayValue(snapshot?.candidates).map(record).filter((candidate): candidate is Record<string, unknown> => Boolean(candidate));
  return Boolean(selectedId && candidates.some((candidate) =>
    candidate.id === selectedId &&
    !["website", "homepage", "profile_url"].includes(stringValue(candidate.surfaceType) ?? "")
  ));
}

function isSupportedProfileSurface(surface: PlacementSurfaceCandidate) {
  return [
    "website",
    "homepage",
    "profile_url",
    "bio",
    "about",
    "signature",
    "custom_profile_field"
  ].includes(surface.surfaceType);
}

function isSafeHttpsSameSite(site: URL, url: URL) {
  return site.protocol === "https:" &&
    url.protocol === "https:" &&
    effectivePort(site) === "443" &&
    effectivePort(url) === "443" &&
    !site.username &&
    !site.password &&
    !url.username &&
    !url.password &&
    sameSite(site.toString(), url.toString());
}

function isAuthenticatedPrivateRoute(url: URL) {
  const path = normalizePath(url.pathname);
  return path.startsWith("/home/") ||
    /\/(?:settings|account|accounts|edit|admin|dashboard|notifications|login|register|signup)(?:\/|$)/i.test(path);
}

/**
 * CommentsA exposes profile placement through a URL-only Website field on the
 * authenticated settings page. The public evidence is the owner `/by/<user>/`
 * link observed from that same account, normalized to the public `/about/`
 * page; `/home/*` routes are never treated as public profile URLs.
 */
export function buildAuthenticatedCommentsAProfileCanarySchema(
  analysisInput: unknown,
  siteUrlInput: unknown
): Record<string, unknown> | null {
  const analysis = record(analysisInput);
  const registrationMap = record(analysis?.registrationMap);
  const registrationProbe = record(analysis?.registrationProbe);
  const registrationEvidence = record(registrationProbe?.evidence);
  const authenticatedMapping = record(analysis?.authenticatedMapping);
  const authenticatedMappingEvidence = authenticatedMapping?.status === "mapped"
    ? record(authenticatedMapping?.evidence)
    : null;
  const placementMap = record(analysis?.authenticatedPlacementMap);
  const fields = record(placementMap?.fields);
  const username = stringValue(registrationProbe?.assignedUsername);
  const siteUrl = stringValue(siteUrlInput);
  const authenticationEntryUrl = stringValue(registrationProbe?.profileUrl) ?? stringValue(registrationEvidence?.url);
  const settingsUrl = exactCommentsASettingsProfileUrl(
    stringValue(placementMap?.profileUrl) ?? stringValue(authenticatedMappingEvidence?.url)
  );
  const publicProfileUrl = username
    ? exactObservedCommentsAOwnProfileAboutUrl([
        placementMap?.navigation,
        authenticatedMappingEvidence?.navigation,
        registrationEvidence?.navigation
      ], username, settingsUrl ?? authenticationEntryUrl ?? "https://comments-fixture-a.example/")
    : null;
  const description = exactCommentsAEvidenceField(record(fields?.description), "#settings-bio");
  const link = exactCommentsAEvidenceField(record(fields?.link), "#settings-website");
  const submit = exactCommentsASaveSelector(placementMap);

  if (
    registrationProbe?.status !== "registered" ||
    placementMap?.status !== "selectors_observed" ||
    !siteUrl ||
    !authenticationEntryUrl ||
    !username ||
    !exactCommentsARegistrationMap(registrationMap) ||
    !exactCommentsASiteUrl(siteUrl) ||
    !sameSite(siteUrl, authenticationEntryUrl) ||
    !settingsUrl ||
    !publicProfileUrl ||
    !description ||
    !link ||
    !submit
  ) return null;

  return {
    kind: "playwright_steps",
    steps: [
      { action: "goto", url: stripVolatileSessionParameters(authenticationEntryUrl) },
      {
        action: "manualReviewIfSelector",
        selector: CAPTCHA_OR_BOT_CHALLENGE_SELECTOR,
        message: "CAPTCHA detected before authenticated CommentsA placement",
        timeoutMs: 1_000,
        errorType: "captcha"
      },
      { action: "authenticateWithAssignedCredentials", timeoutMs: 20_000 },
      {
        action: "manualReviewIfSelector",
        selector: CAPTCHA_OR_BOT_CHALLENGE_SELECTOR,
        message: "CAPTCHA detected after authenticated CommentsA sign-in",
        timeoutMs: 2_000,
        errorType: "captcha"
      },
      { action: "goto", url: settingsUrl },
      {
        action: "manualReviewIfSelector",
        selector: CAPTCHA_OR_BOT_CHALLENGE_SELECTOR,
        message: "CAPTCHA detected on CommentsA profile settings",
        timeoutMs: 2_000,
        errorType: "captcha"
      },
      { action: "fill", selector: description.selector, value: "{{description}}" },
      { action: "fill", selector: link.selector, value: "{{targetUrl}}" },
      { action: "click", selector: submit.selector },
      { action: "waitForTimeout", timeoutMs: 1_000 },
      { action: "goto", url: publicProfileUrl },
      { action: "assertPageContains", value: "{{targetUrl}}" },
      { action: "saveCurrentUrl", saveAs: "placedUrl" },
      { action: "screenshot", name: "authenticated-commentsa-profile-canary" }
    ],
    retryPolicy: {
      retryableErrorTypes: ["timeout", "network", "rate_limited"],
      nonRetryableErrorTypes: ["captcha", "auth", "validation", "manual_review"]
    },
    success: { profileUrl: publicProfileUrl, placedUrl: publicProfileUrl }
  };
}

/**
 * Compiles a public bio field observed after a fresh login. The exact
 * registration form, editor selector, submit control and own-profile route are
 * all required. The URL is stored as plain text and must render publicly.
 */
export function buildAuthenticatedPublicTextProfileCanarySchema(
  analysisInput: unknown,
  siteUrlInput: unknown
): Record<string, unknown> | null {
  const analysis = record(analysisInput);
  const registrationProbe = record(analysis?.registrationProbe);
  const registrationEvidence = record(registrationProbe?.evidence);
  const registrationMap = record(analysis?.registrationMap);
  const registrationFields = record(registrationMap?.fields);
  const registrationSubmit = record(registrationMap?.submit);
  const authenticatedMapping = record(analysis?.authenticatedMapping);
  const mappingEvidence = authenticatedMapping?.status === "mapped" && Number(authenticatedMapping.discoveryVersion) >= 2
    ? record(authenticatedMapping.evidence)
    : null;
  const siteUrl = stringValue(siteUrlInput);
  const username = stringValue(registrationProbe?.assignedUsername);
  const authenticationEntryUrl = stringValue(registrationProbe?.profileUrl) ?? stringValue(registrationEvidence?.url);
  const editorUrl = stringValue(mappingEvidence?.url);
  const fields = arrayValue(mappingEvidence?.fields).map(record).filter((entry): entry is Record<string, unknown> => Boolean(entry));
  const navigation = arrayValue(mappingEvidence?.navigation).map(record).filter((entry): entry is Record<string, unknown> => Boolean(entry));

  const hasExactField = (name: string, selector: string) => fields.some((field) =>
    field.tag === "textarea" &&
    field.type === "textarea" &&
    field.name === name &&
    field.selector === selector
  );
  const hasExactSubmit = (text: string, selector: string) => navigation.some((entry) =>
    entry.selector === selector &&
    stringValue(entry.text)?.toLowerCase() === text &&
    !stringValue(entry.href)
  );
  const publicProfileHref = navigation
    .filter((entry) => [username?.toLowerCase(), "view profile"].includes(stringValue(entry.text)?.toLowerCase()))
    .map((entry) => stringValue(entry.href))
    .find(Boolean);
  const registrationEvidenceSignals = arrayValue(registrationSubmit?.evidence).map(stringValue).filter(Boolean);

  const contract =
    record(registrationFields?.email)?.source === "detected" &&
    record(registrationFields?.email)?.selector === "input[name='registerEmail']" &&
    record(registrationFields?.password)?.source === "detected" &&
    record(registrationFields?.password)?.selector === "input[name='registerPassword']" &&
    record(registrationFields?.passwordConfirmation)?.source === "detected" &&
    record(registrationFields?.passwordConfirmation)?.selector === "input[name='registerPasswordConfirm']" &&
    record(registrationFields?.username)?.source === "detected" &&
    record(registrationFields?.username)?.selector === "input[name='registerUsername']" &&
    registrationSubmit?.selector === "input[name='submitRegister']" &&
    registrationEvidenceSignals.includes("form id=registerForm") &&
    registrationEvidenceSignals.includes("form action=/authenticate/register/") &&
    hasExactField("profileText", "#profileText") &&
    hasExactField("profileSignature", "#profileSignature") &&
    hasExactSubmit("update profile", "#submitEditProfile")
      ? {
          registrationPath: "/authenticate/register",
          authenticationPath: `/user/${username?.toLowerCase()}`,
          editorPath: "/account/profile",
          publicPath: `/user/${username?.toLowerCase()}`,
          descriptionSelector: "#profileText",
          submitSelector: "#submitEditProfile"
        }
      : null;
  if (
    registrationProbe?.status !== "registered" ||
    !siteUrl ||
    !username ||
    !authenticationEntryUrl ||
    !editorUrl ||
    !publicProfileHref ||
    !contract
  ) return null;

  try {
    const site = new URL(siteUrl);
    const registration = new URL(stringValue(registrationMap?.registrationUrl) ?? "");
    const authenticationEntry = new URL(authenticationEntryUrl);
    const editor = new URL(editorUrl);
    const publicProfile = new URL(publicProfileHref, editor);
    const normalizedHost = (url: URL) => url.hostname.replace(/^www\./i, "").toLowerCase();
    const exactSafeUrl = (url: URL) =>
      url.protocol === "https:" &&
      (url.port || "443") === "443" &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash;
    const expectedHost = normalizedHost(site);
    if (
      !exactSafeUrl(site) ||
      normalizePath(site.pathname) !== "/" ||
      !exactSafeUrl(registration) ||
      normalizedHost(registration) !== expectedHost ||
      normalizePath(registration.pathname) !== contract.registrationPath ||
      !exactSafeUrl(authenticationEntry) ||
      normalizedHost(authenticationEntry) !== expectedHost ||
      normalizePath(authenticationEntry.pathname) !== contract.authenticationPath ||
      !exactSafeUrl(editor) ||
      normalizedHost(editor) !== expectedHost ||
      normalizePath(editor.pathname) !== contract.editorPath ||
      !exactSafeUrl(publicProfile) ||
      normalizedHost(publicProfile) !== expectedHost ||
      normalizePath(publicProfile.pathname) !== contract.publicPath ||
      (contract.authenticationPath !== "/" && publicProfile.toString() !== authenticationEntry.toString())
    ) return null;

    return {
      kind: "playwright_steps",
      steps: [
        { action: "goto", url: authenticationEntry.toString() },
        {
          action: "manualReviewIfSelector",
          selector: CAPTCHA_OR_BOT_CHALLENGE_SELECTOR,
          message: "CAPTCHA detected before authenticated public text-profile canary",
          timeoutMs: 1_000,
          errorType: "captcha"
        },
        { action: "authenticateWithAssignedCredentials", timeoutMs: 20_000 },
        {
          action: "manualReviewIfSelector",
          selector: CAPTCHA_OR_BOT_CHALLENGE_SELECTOR,
          message: "CAPTCHA detected after authenticated public text-profile sign-in",
          timeoutMs: 2_000,
          errorType: "captcha"
        },
        { action: "goto", url: editor.toString() },
        {
          action: "manualReviewIfSelector",
          selector: CAPTCHA_OR_BOT_CHALLENGE_SELECTOR,
          message: "CAPTCHA detected on the exact public text-profile editor",
          timeoutMs: 2_000,
          errorType: "captcha"
        },
        { action: "fill", selector: contract.descriptionSelector, value: "{{description}}\n\n{{plainUrl}}" },
        { action: "click", selector: contract.submitSelector },
        { action: "waitForTimeout", timeoutMs: 1_000 },
        { action: "goto", url: publicProfile.toString() },
        { action: "assertPageContains", value: "{{plainUrl}}" },
        { action: "saveCurrentUrl", saveAs: "placedUrl" },
        { action: "screenshot", name: "authenticated-public-text-profile-canary" }
      ],
      retryPolicy: {
        retryableErrorTypes: ["timeout", "network", "rate_limited"],
        nonRetryableErrorTypes: ["captcha", "auth", "validation", "manual_review"]
      },
      success: { profileUrl: publicProfile.toString(), placedUrl: "{{placedUrl}}" }
    };
  } catch {
    return null;
  }
}

/**
 * Maker Hub keeps the About text out of the public profile body. Its dedicated
 * X field is a separate public-link surface, so it receives a distinct canary
 * mode. The previous About value is cleared before the URL is written to X;
 * otherwise stale meta-description text could satisfy the page assertion.
 */
export function buildAuthenticatedMakerHubSocialProfileCanarySchema(
  analysisInput: unknown,
  siteUrlInput: unknown
): Record<string, unknown> | null {
  const analysis = record(analysisInput);
  const registrationProbe = record(analysis?.registrationProbe);
  const registrationEvidence = record(registrationProbe?.evidence);
  const registrationMap = record(analysis?.registrationMap);
  const registrationFields = record(registrationMap?.fields);
  const registrationSubmit = record(registrationMap?.submit);
  const authenticatedMapping = record(analysis?.authenticatedMapping);
  const mappingEvidence = authenticatedMapping?.status === "mapped" && Number(authenticatedMapping.discoveryVersion) >= 2
    ? record(authenticatedMapping.evidence)
    : null;
  const siteUrl = stringValue(siteUrlInput);
  const username = stringValue(registrationProbe?.assignedUsername)?.toLowerCase();
  const authenticationEntryUrl = stringValue(registrationProbe?.profileUrl) ?? stringValue(registrationEvidence?.url);
  const editorUrl = stringValue(mappingEvidence?.url);
  const fields = arrayValue(mappingEvidence?.fields).map(record).filter((entry): entry is Record<string, unknown> => Boolean(entry));
  const navigation = arrayValue(mappingEvidence?.navigation).map(record).filter((entry): entry is Record<string, unknown> => Boolean(entry));
  const registrationEvidenceSignals = arrayValue(registrationSubmit?.evidence).map(stringValue).filter(Boolean);

  const hasField = (tag: string, type: string, name: string, selector: string) => fields.some((field) =>
    field.tag === tag && field.type === type && field.name === name && field.selector === selector
  );
  const hasSave = navigation.some((entry) =>
    entry.selector === "input[name='commit']" &&
    stringValue(entry.text)?.toLowerCase() === "save" &&
    !stringValue(entry.href)
  );
  const publicProfileHref = navigation
    .filter((entry) => [username, "my profile"].includes(stringValue(entry.text)?.toLowerCase()))
    .map((entry) => stringValue(entry.href))
    .find(Boolean);

  if (
    registrationProbe?.status !== "registered" ||
    !siteUrl ||
    !username ||
    !authenticationEntryUrl ||
    !editorUrl ||
    !publicProfileHref ||
    record(registrationFields?.email)?.source !== "detected" ||
    record(registrationFields?.email)?.selector !== "input[name='user[email]']" ||
    record(registrationFields?.password)?.source !== "detected" ||
    record(registrationFields?.password)?.selector !== "input[name='user[password]']" ||
    record(registrationFields?.username)?.source !== "detected" ||
    record(registrationFields?.username)?.selector !== "input[name='user[screen_name]']" ||
    registrationSubmit?.selector !== "#sign_up_submit" ||
    !registrationEvidenceSignals.includes("form id=new_user_sign_up_form") ||
    !registrationEvidenceSignals.includes("form action=/users") ||
    !hasField("textarea", "textarea", "user[about]", "#user_about") ||
    !hasField("input", "text", "user[x]", "#user_x") ||
    !hasSave
  ) return null;

  try {
    const site = new URL(siteUrl);
    const registration = new URL(stringValue(registrationMap?.registrationUrl) ?? "");
    const authenticationEntry = new URL(authenticationEntryUrl);
    const editor = new URL(editorUrl);
    const publicProfile = new URL(publicProfileHref, editor);
    const normalizedHost = (url: URL) => url.hostname.replace(/^www\./i, "").toLowerCase();
    const exactSafeUrl = (url: URL) =>
      url.protocol === "https:" &&
      (url.port || "443") === "443" &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash;
    const expectedHost = normalizedHost(site);
    if (
      !exactSafeUrl(site) ||
      normalizePath(site.pathname) !== "/" ||
      !exactSafeUrl(registration) ||
      normalizedHost(registration) !== expectedHost ||
      normalizePath(registration.pathname) !== "/users/sign_up" ||
      !exactSafeUrl(authenticationEntry) ||
      normalizedHost(authenticationEntry) !== expectedHost ||
      normalizePath(authenticationEntry.pathname) !== "/" ||
      !exactSafeUrl(editor) ||
      normalizedHost(editor) !== expectedHost ||
      normalizePath(editor.pathname) !== "/profile/edit" ||
      !exactSafeUrl(publicProfile) ||
      normalizedHost(publicProfile) !== expectedHost ||
      normalizePath(publicProfile.pathname) !== `/${username}`
    ) return null;

    return {
      kind: "playwright_steps",
      steps: [
        { action: "goto", url: authenticationEntry.toString() },
        {
          action: "manualReviewIfSelector",
          selector: CAPTCHA_OR_BOT_CHALLENGE_SELECTOR,
          message: "CAPTCHA detected before authenticated Maker Hub social-profile canary",
          timeoutMs: 1_000,
          errorType: "captcha"
        },
        { action: "authenticateWithAssignedCredentials", timeoutMs: 20_000 },
        {
          action: "manualReviewIfSelector",
          selector: CAPTCHA_OR_BOT_CHALLENGE_SELECTOR,
          message: "CAPTCHA detected after authenticated Maker Hub sign-in",
          timeoutMs: 2_000,
          errorType: "captcha"
        },
        { action: "goto", url: editor.toString() },
        {
          action: "manualReviewIfSelector",
          selector: CAPTCHA_OR_BOT_CHALLENGE_SELECTOR,
          message: "CAPTCHA detected on the exact Maker Hub profile editor",
          timeoutMs: 2_000,
          errorType: "captcha"
        },
        { action: "fill", selector: "#user_about", value: "{{description}}" },
        { action: "fill", selector: "#user_x", value: "{{targetUrl}}" },
        { action: "click", selector: "input[name='commit']" },
        { action: "waitForTimeout", timeoutMs: 1_000 },
        { action: "goto", url: editor.toString() },
        { action: "assertAttributeContains", selector: "#user_x", attribute: "value", value: "{{targetUrl}}" },
        { action: "goto", url: publicProfile.toString() },
        { action: "assertPageContains", value: "{{plainUrl}}" },
        { action: "saveCurrentUrl", saveAs: "placedUrl" },
        { action: "screenshot", name: "authenticated-maker-hub-social-profile-canary" }
      ],
      retryPolicy: {
        retryableErrorTypes: ["timeout", "network", "rate_limited"],
        nonRetryableErrorTypes: ["captcha", "auth", "validation", "manual_review"]
      },
      success: { profileUrl: publicProfile.toString(), placedUrl: "{{placedUrl}}" }
    };
  } catch {
    return null;
  }
}

/**
 * Sketch Board has no submit control on its exact /preferences editor; the
 * fields persist on blur. This adapter accepts only the exact production
 * evidence captured by mapping v2, reloads the editor to prove persistence,
 * and then verifies the URL on the observed public own-profile page.
 */
export function buildAuthenticatedCreativeAProfileCanarySchema(
  analysisInput: unknown,
  siteUrlInput: unknown
): Record<string, unknown> | null {
  const analysis = record(analysisInput);
  const registrationProbe = record(analysis?.registrationProbe);
  const registrationMap = record(analysis?.registrationMap);
  const registrationFields = record(registrationMap?.fields);
  const registrationSubmit = record(registrationMap?.submit);
  const authenticatedMapping = record(analysis?.authenticatedMapping);
  const mappingEvidence = authenticatedMapping?.status === "mapped" && Number(authenticatedMapping.discoveryVersion) >= 2
    ? record(authenticatedMapping.evidence)
    : null;
  const fields = arrayValue(mappingEvidence?.fields).map(record).filter((entry): entry is Record<string, unknown> => Boolean(entry));
  const navigation = arrayValue(mappingEvidence?.navigation).map(record).filter((entry): entry is Record<string, unknown> => Boolean(entry));
  const authenticationEntryUrl = stringValue(registrationProbe?.profileUrl);
  const editorUrl = stringValue(mappingEvidence?.url);
  const username = stringValue(registrationProbe?.assignedUsername);
  const siteUrl = stringValue(siteUrlInput);
  const website = fields.find((field) =>
    field.tag === "input" &&
    field.type === "url" &&
    field.selector === "input[type='url']" &&
    field.placeholder === "http://yourwebsite.com"
  );
  const about = fields.find((field) =>
    field.tag === "textarea" &&
    field.selector === "textarea:nth-of-type(1)" &&
    field.placeholder === "Sample profile tagline for synthetic fixture."
  );
  const publicProfileUrl = navigation
    .map((entry) => stringValue(entry.href))
    .find((value) => value === `https://creative-fixture-a.example/profile/${username}`);

  if (
    registrationProbe?.status !== "registered" ||
    !siteUrl ||
    !username ||
    !authenticationEntryUrl ||
    !editorUrl ||
    !website ||
    !about ||
    !publicProfileUrl ||
    stringValue(registrationMap?.registrationUrl) !== "https://creative-fixture-a.example/create-account" ||
    record(registrationFields?.email)?.selector !== "input[name='email']" ||
    record(registrationFields?.password)?.selector !== "input[name='password']" ||
    record(registrationFields?.username)?.selector !== "input[name='username']" ||
    registrationSubmit?.selector !== "#submit"
  ) return null;

  try {
    const site = new URL(siteUrl);
    const authenticationEntry = new URL(authenticationEntryUrl);
    const editor = new URL(editorUrl);
    const publicProfile = new URL(publicProfileUrl);
    const exactHost = (url: URL) =>
      url.protocol === "https:" &&
      url.hostname.replace(/^www\./i, "").toLowerCase() === "creative-fixture-a.example" &&
      (url.port || "443") === "443" &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash;
    if (
      !exactHost(site) || normalizePath(site.pathname) !== "/" ||
      !exactHost(authenticationEntry) || normalizePath(authenticationEntry.pathname) !== "/play" ||
      !exactHost(editor) || normalizePath(editor.pathname) !== "/preferences" ||
      !exactHost(publicProfile) || normalizePath(publicProfile.pathname) !== `/profile/${username}`
    ) return null;

    return {
      kind: "playwright_steps",
      steps: [
        { action: "goto", url: authenticationEntry.toString() },
        {
          action: "manualReviewIfSelector",
          selector: CAPTCHA_OR_BOT_CHALLENGE_SELECTOR,
          message: "CAPTCHA detected before authenticated Sketch Board profile canary",
          timeoutMs: 1_000,
          errorType: "captcha"
        },
        { action: "authenticateWithAssignedCredentials", timeoutMs: 20_000 },
        { action: "goto", url: editor.toString() },
        {
          action: "manualReviewIfSelector",
          selector: CAPTCHA_OR_BOT_CHALLENGE_SELECTOR,
          message: "CAPTCHA detected on the exact Sketch Board preferences editor",
          timeoutMs: 2_000,
          errorType: "captcha"
        },
        { action: "fill", selector: "textarea:nth-of-type(1)", value: "{{description}}" },
        { action: "fill", selector: "input[type='url']", value: "{{targetUrl}}" },
        { action: "press", selector: "input[type='url']", key: "Tab" },
        { action: "waitForTimeout", timeoutMs: 2_000 },
        { action: "goto", url: editor.toString() },
        { action: "assertAttributeContains", selector: "input[type='url']", attribute: "value", value: "{{targetUrl}}" },
        { action: "goto", url: publicProfile.toString() },
        { action: "assertPageContains", value: "{{targetUrl}}" },
        { action: "saveCurrentUrl", saveAs: "placedUrl" },
        { action: "screenshot", name: "authenticated-creativea-profile-canary" }
      ],
      retryPolicy: {
        retryableErrorTypes: ["timeout", "network", "rate_limited"],
        nonRetryableErrorTypes: ["captcha", "auth", "validation", "manual_review"]
      },
      success: { profileUrl: publicProfile.toString(), placedUrl: "{{placedUrl}}" }
    };
  } catch {
    return null;
  }
}

/**
 * Compiles only evidence that was captured after a fresh authenticated login.
 * The resulting schema is intentionally a canary: it reuses the exact account,
 * writes one URL/description pair, saves once, then returns to the observed
 * public own-profile URL so the ordinary smoke visibility gate can verify it.
 */
export function buildAuthenticatedPlacementCanarySchema(analysisInput: unknown): Record<string, unknown> | null {
  const analysis = record(analysisInput);
  const registrationProbe = record(analysis?.registrationProbe);
  const registrationEvidence = record(registrationProbe?.evidence);
  const authenticatedMapping = record(analysis?.authenticatedMapping);
  const placementMap = record(analysis?.authenticatedPlacementMap);
  const authenticatedMappingEvidence = record(authenticatedMapping?.evidence);
  const fields = record(placementMap?.fields);
  const description = exactEvidenceField(record(fields?.description));
  const link = exactEvidenceField(record(fields?.link));
  const submit = exactEvidenceField(record(record(placementMap?.controls)?.submit));
  const username = stringValue(registrationProbe?.assignedUsername);
  const socialPortalARegistration = [
    "socialportala_socialengine_dynamic_email_v1",
    "socialportala_socialengine_optional_name_v2"
  ].includes(stringValue(registrationProbe?.registrationAdapter) ?? "");
  const rawAuthenticationEntryUrl = socialPortalARegistration
    ? "https://social-fixture-a.example/login"
    : stringValue(registrationProbe?.profileUrl) ?? stringValue(registrationEvidence?.url);
  const rawSettingsUrl = stringValue(placementMap?.profileUrl);
  if (
    registrationProbe?.status !== "registered" ||
    placementMap?.status !== "selectors_observed" ||
    !rawAuthenticationEntryUrl ||
    !rawSettingsUrl ||
    !description ||
    !link ||
    !submit
  ) return null;

  const authenticationEntryUrl = stripVolatileSessionParameters(rawAuthenticationEntryUrl);
  const observedSettingsUrl = stripVolatileSessionParameters(rawSettingsUrl);
  const startupportalaAccount = exactStartupPortalAAccountCanary(
    analysis,
    authenticatedMapping,
    placementMap,
    observedSettingsUrl
  );
  const settingsUrl = startupportalaAccount?.publicProfileUrl ?? observedSettingsUrl;
  const photoportalaPublicProfileUrl = exactPhotoPortalAPublicProfileUrl(
    analysis,
    authenticatedMapping,
    placementMap,
    observedSettingsUrl
  );
  const publicProfileUrl = (username ? firstObservedOwnProfileUrl(registrationEvidence?.navigation, username, authenticationEntryUrl) : null)
    ?? (username ? firstObservedOwnProfileUrl(placementMap?.navigation, username, settingsUrl) : null)
    ?? (username ? firstObservedOwnProfileUrl(authenticatedMappingEvidence?.navigation, username, settingsUrl) : null)
    ?? startupportalaAccount?.publicProfileUrl
    ?? photoportalaPublicProfileUrl;
  const canResolvePhpBb2Profile = Boolean(username) && hasDeterministicPhpBb2PublicProfileLookup(
    record(analysis?.registrationMap),
    settingsUrl
  );
  if (
    (!publicProfileUrl && !canResolvePhpBb2Profile) ||
    !sameSite(authenticationEntryUrl, settingsUrl) ||
    (publicProfileUrl && !sameSite(authenticationEntryUrl, publicProfileUrl))
  ) return null;

  return {
    kind: "playwright_steps",
    steps: [
      { action: "goto", url: authenticationEntryUrl },
      {
        action: "manualReviewIfSelector",
        selector: CAPTCHA_OR_BOT_CHALLENGE_SELECTOR,
        message: "CAPTCHA detected before authenticated placement canary",
        timeoutMs: 1_000,
        errorType: "captcha"
      },
      { action: "authenticateWithAssignedCredentials", timeoutMs: 20_000 },
      {
        action: "manualReviewIfSelector",
        selector: CAPTCHA_OR_BOT_CHALLENGE_SELECTOR,
        message: "CAPTCHA detected after authenticated placement sign-in",
        timeoutMs: 2_000,
        errorType: "captcha"
      },
      { action: "goto", url: settingsUrl },
      ...(startupportalaAccount
        ? [{ action: "openAuthenticatedNavigation" as const, text: "Manage Account", timeoutMs: 10_000 }]
        : []),
      {
        action: "manualReviewIfSelector",
        selector: CAPTCHA_OR_BOT_CHALLENGE_SELECTOR,
        message: "CAPTCHA detected on authenticated profile settings",
        timeoutMs: 2_000,
        errorType: "captcha"
      },
      { action: "fill", selector: description.selector, value: "{{description}}" },
      { action: "fill", selector: link.selector, value: "{{targetUrl}}" },
      { action: "click", selector: submit.selector },
      { action: "waitForTimeout", timeoutMs: 1_000 },
      ...(publicProfileUrl
        ? [{ action: "goto" as const, url: publicProfileUrl }]
        : [{ action: "openPhpBb2PublicProfileByUsername" as const, settingsUrl, timeoutMs: 20_000 }]),
      { action: "assertPageContains", value: "{{targetUrl}}" },
      { action: "saveCurrentUrl", saveAs: "placedUrl" },
      { action: "screenshot", name: "authenticated-placement-canary" }
    ],
    retryPolicy: {
      retryableErrorTypes: ["timeout", "network", "rate_limited"],
      nonRetryableErrorTypes: ["captcha", "auth", "validation", "manual_review"]
    },
    success: { profileUrl: publicProfileUrl ?? "{{placedUrl}}", placedUrl: "{{placedUrl}}" }
  };
}

/**
 * Builds the exact CommunityA.net own-profile canary from a fresh read-only
 * mapping of the basic-info form. The site exposes only one public text area,
 * so the neutral description and plain URL are stored together. No HTML or
 * inferred selector is accepted.
 */
export function buildAuthenticatedCommunityAProfileCanarySchema(
  analysisInput: unknown,
  siteUrlInput: unknown
): Record<string, unknown> | null {
  const analysis = record(analysisInput);
  const registrationProbe = record(analysis?.registrationProbe);
  const registrationEvidence = record(registrationProbe?.evidence);
  const registrationMap = record(analysis?.registrationMap);
  const registrationFields = record(registrationMap?.fields);
  const registrationSubmit = record(registrationMap?.submit);
  const authenticatedMapping = record(analysis?.authenticatedMapping);
  const mappingEvidence = authenticatedMapping?.status === "mapped" ? record(authenticatedMapping?.evidence) : null;
  const authenticationEntryUrl = stringValue(registrationProbe?.profileUrl) ?? stringValue(registrationEvidence?.url);
  const siteUrl = stringValue(siteUrlInput);
  const editorUrl = stringValue(mappingEvidence?.url);
  const assignedUsername = stringValue(registrationProbe?.assignedUsername);
  const fields = arrayValue(mappingEvidence?.fields).map(record).filter((entry): entry is Record<string, unknown> => Boolean(entry));
  const navigation = arrayValue(mappingEvidence?.navigation).map(record).filter((entry): entry is Record<string, unknown> => Boolean(entry));

  if (
    registrationProbe?.status !== "registered" ||
    !assignedUsername ||
    !siteUrl ||
    !authenticationEntryUrl ||
    !editorUrl ||
    stringValue(registrationMap?.registrationUrl) !== "https://community-fixture-a.example/register/entry/member" ||
    record(registrationFields?.email)?.source !== "detected" ||
    record(registrationFields?.email)?.selector !== "input[name='reg_email']" ||
    record(registrationFields?.password)?.source !== "detected" ||
    record(registrationFields?.password)?.selector !== "input[name='reg_password']" ||
    registrationSubmit?.selector !== "#submitRegistration" ||
    !arrayValue(registrationSubmit?.evidence).includes("form id=register_form")
  ) return null;

  const aboutField = fields.find((field) =>
    field.tag === "textarea" &&
    field.name === "about_me" &&
    field.selector === "#about_me"
  );
  const lastNameField = fields.find((field) =>
    field.tag === "input" &&
    field.name === "last_name" &&
    field.selector === "input[name='last_name']"
  );
  const zipField = fields.find((field) =>
    field.tag === "input" &&
    field.name === "address_zipcode" &&
    field.selector === "input[name='address_zipcode']"
  );
  const submit = navigation.find((entry) =>
    stringValue(entry.text)?.toLowerCase() === "submit" &&
    entry.selector === "button[type='submit']"
  );
  const viewProfile = navigation.find((entry) => stringValue(entry.text)?.toLowerCase() === "view profile");
  const editProfile = navigation.find((entry) => stringValue(entry.text)?.toLowerCase() === "edit my profile");
  const myProfile = navigation.find((entry) => stringValue(entry.text)?.toLowerCase() === "my profile");
  const publicProfileUrl = stringValue(viewProfile?.href);
  const editProfileUrl = stringValue(editProfile?.href);
  const myProfileUrl = stringValue(myProfile?.href);
  if (!aboutField || !lastNameField || !zipField || !submit || !publicProfileUrl || !editProfileUrl || !myProfileUrl) return null;

  try {
    const site = new URL(siteUrl);
    const authenticationEntry = new URL(authenticationEntryUrl);
    const editor = new URL(editorUrl);
    const publicProfile = new URL(publicProfileUrl, editor);
    const observedEditor = new URL(editProfileUrl, editor);
    const observedOwnProfileControl = new URL(myProfileUrl, editor);
    const isExactCommunityAUrl = (url: URL) =>
      url.protocol === "https:" &&
      url.hostname.replace(/^www\./i, "").toLowerCase() === "community-fixture-a.example" &&
      (url.port || "443") === "443" &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash;
    if (
      !isExactCommunityAUrl(site) ||
      !isExactCommunityAUrl(authenticationEntry) ||
      normalizePath(authenticationEntry.pathname) !== "/mycommunity" ||
      !isExactCommunityAUrl(editor) ||
      normalizePath(editor.pathname) !== "/mycommunity/p-basic-info" ||
      !isExactCommunityAUrl(observedEditor) ||
      observedEditor.toString() !== editor.toString() ||
      observedOwnProfileControl.protocol !== "https:" ||
      observedOwnProfileControl.hostname.replace(/^www\./i, "").toLowerCase() !== "community-fixture-a.example" ||
      (observedOwnProfileControl.port || "443") !== "443" ||
      Boolean(observedOwnProfileControl.username || observedOwnProfileControl.password) ||
      normalizePath(observedOwnProfileControl.pathname) !== "/mycommunity/p-basic-info" ||
      observedOwnProfileControl.search ||
      observedOwnProfileControl.hash !== "#collapseOne" ||
      !isExactCommunityAUrl(publicProfile) ||
      !/^\/user\/\d+$/.test(normalizePath(publicProfile.pathname))
    ) return null;

    return {
      kind: "playwright_steps",
      steps: [
        { action: "goto", url: authenticationEntry.toString() },
        {
          action: "manualReviewIfSelector",
          selector: CAPTCHA_OR_BOT_CHALLENGE_SELECTOR,
          message: "CAPTCHA detected before authenticated CommunityA profile canary",
          timeoutMs: 1_000,
          errorType: "captcha"
        },
        { action: "authenticateWithAssignedCredentials", timeoutMs: 20_000 },
        {
          action: "manualReviewIfSelector",
          selector: CAPTCHA_OR_BOT_CHALLENGE_SELECTOR,
          message: "CAPTCHA detected after authenticated CommunityA sign-in",
          timeoutMs: 2_000,
          errorType: "captcha"
        },
        { action: "goto", url: editor.toString() },
        {
          action: "manualReviewIfSelector",
          selector: CAPTCHA_OR_BOT_CHALLENGE_SELECTOR,
          message: "CAPTCHA detected on the exact CommunityA profile editor",
          timeoutMs: 2_000,
          errorType: "captcha"
        },
        { action: "fillIfEmpty", selector: "input[name='last_name']", value: "Verification", timeoutMs: 2_000 },
        { action: "fillIfEmpty", selector: "input[name='address_zipcode']", value: "10001", timeoutMs: 2_000 },
        { action: "fill", selector: "#about_me", value: "{{description}}\n\n{{plainUrl}}" },
        { action: "click", selector: "button[type='submit']" },
        { action: "waitForTimeout", timeoutMs: 1_000 },
        { action: "goto", url: publicProfile.toString() },
        { action: "assertPageContains", value: "{{plainUrl}}" },
        { action: "saveCurrentUrl", saveAs: "placedUrl" },
        { action: "screenshot", name: "authenticated-communitya-profile-canary" }
      ],
      retryPolicy: {
        retryableErrorTypes: ["timeout", "network", "rate_limited"],
        nonRetryableErrorTypes: ["captcha", "auth", "validation", "manual_review"]
      },
      success: { profileUrl: "{{placedUrl}}", placedUrl: "{{placedUrl}}" }
    };
  } catch {
    return null;
  }
}

function exactStartupPortalAAccountCanary(
  analysis: Record<string, unknown> | null,
  authenticatedMapping: Record<string, unknown> | null,
  placementMap: Record<string, unknown> | null,
  settingsUrl: string
) {
  const registrationMap = record(analysis?.registrationMap);
  const registrationFields = record(registrationMap?.fields);
  const placementFields = record(placementMap?.fields);
  const description = record(placementFields?.description);
  const link = record(placementFields?.link);
  const submit = record(record(placementMap?.controls)?.submit);
  const mappedEvidence = authenticatedMapping?.status === "mapped" ? record(authenticatedMapping?.evidence) : null;
  const navigation = arrayValue(mappedEvidence?.navigation).map(record).filter((entry): entry is Record<string, unknown> => Boolean(entry));
  const registrationUrl = stringValue(registrationMap?.registrationUrl);
  if (
    !registrationUrl ||
    record(registrationFields?.email)?.source !== "detected" ||
    record(registrationFields?.email)?.selector !== "input[name='email']" ||
    record(registrationFields?.password)?.source !== "detected" ||
    record(registrationFields?.password)?.selector !== "input[name='new_password']" ||
    description?.source !== "authenticated_evidence" ||
    description?.name !== "user.bio" ||
    description?.selector !== "textarea[name='user\\.bio']" ||
    link?.source !== "authenticated_evidence" ||
    link?.name !== "user.website" ||
    link?.selector !== "input[name='user\\.website']" ||
    submit?.source !== "authenticated_evidence" ||
    stringValue(submit?.text)?.toUpperCase() !== "SAVE CHANGES"
  ) return null;

  try {
    const registration = new URL(registrationUrl);
    const settings = new URL(settingsUrl);
    const normalizedHost = (hostname: string) => hostname.replace(/^www\./i, "").toLowerCase();
    if (
      registration.protocol !== "https:" ||
      normalizedHost(registration.hostname) !== "startup-fixture-a.example" ||
      registration.pathname !== "/investor/setup/account" ||
      settings.protocol !== "https:" ||
      normalizedHost(settings.hostname) !== "startup-fixture-a.example"
    ) return null;

    const myAccount = navigation.find((entry) => stringValue(entry.text)?.trim().toLowerCase() === "my account");
    const manageAccount = navigation.find((entry) => stringValue(entry.text)?.trim().toLowerCase() === "manage account");
    const profileHref = stringValue(myAccount?.href);
    const manageHref = stringValue(manageAccount?.href);
    if (!profileHref || !manageHref) return null;
    const profile = new URL(profileHref, settings);
    const editor = new URL(manageHref, settings);
    const segments = profile.pathname.split("/").filter(Boolean);
    if (
      normalizedHost(profile.hostname) !== "startup-fixture-a.example" ||
      profile.protocol !== "https:" ||
      segments.length !== 1 ||
      profile.search ||
      profile.hash ||
      !sameExactPage(settings.toString(), profile.toString()) ||
      editor.origin !== profile.origin ||
      editor.pathname !== profile.pathname ||
      editor.search ||
      editor.hash !== "#edit-user-modal"
    ) return null;
    return { publicProfileUrl: profile.toString() };
  } catch {
    return null;
  }
}

function exactPhotoPortalAPublicProfileUrl(
  analysis: Record<string, unknown> | null,
  authenticatedMapping: Record<string, unknown> | null,
  placementMap: Record<string, unknown> | null,
  settingsUrl: string
) {
  const registrationMap = record(analysis?.registrationMap);
  const registrationFields = record(registrationMap?.fields);
  const placementFields = record(placementMap?.fields);
  const description = record(placementFields?.description);
  const link = record(placementFields?.link);
  const submit = record(record(placementMap?.controls)?.submit);
  const registrationUrl = stringValue(registrationMap?.registrationUrl);
  const mappedEvidence = authenticatedMapping?.status === "mapped" ? record(authenticatedMapping?.evidence) : null;
  if (
    !registrationUrl ||
    record(registrationFields?.email)?.source !== "detected" ||
    record(registrationFields?.email)?.selector !== "input[name='email']" ||
    record(registrationFields?.password)?.source !== "detected" ||
    record(registrationFields?.password)?.selector !== "input[name='password']" ||
    description?.source !== "authenticated_evidence" ||
    link?.source !== "authenticated_evidence" ||
    submit?.source !== "authenticated_evidence" ||
    !/保存/.test(stringValue(submit?.text) ?? "")
  ) return null;

  try {
    const normalizeHost = (value: string) => value.replace(/^www\./i, "").toLowerCase();
    const registration = new URL(registrationUrl);
    const settings = new URL(settingsUrl);
    if (
      registration.protocol !== "https:" ||
      normalizeHost(registration.hostname) !== "photo-fixture-a.example" ||
      registration.pathname !== "/basic/signup" ||
      settings.protocol !== "https:" ||
      normalizeHost(settings.hostname) !== "photo-fixture-a.example" ||
      settings.pathname !== "/mypage/edit" ||
      settings.search ||
      settings.hash
    ) return null;

    const navigation = [
      ...arrayValue(record(record(analysis?.registrationProbe)?.evidence)?.navigation),
      ...arrayValue(mappedEvidence?.navigation),
      ...arrayValue(placementMap?.navigation)
    ].map(record).filter((entry): entry is Record<string, unknown> => Boolean(entry));
    for (const entry of navigation) {
      if (!/^(?:マイプロフィール|プロフィール)$/.test(stringValue(entry.text) ?? "")) continue;
      const href = stringValue(entry.href);
      if (!href) continue;
      const profile = new URL(href, settings);
      if (
        profile.protocol === "https:" &&
        normalizeHost(profile.hostname) === "photo-fixture-a.example" &&
        /^\/user\/top\/\d+\/?$/.test(profile.pathname) &&
        !profile.search &&
        !profile.hash
      ) return profile.toString();
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Builds one exact DLE owner-profile canary from a fresh read-only mapping.
 * DLE exposes no dedicated website input, so the neutral description and URL
 * are written together to the observed public "about" field and saved once.
 */
export function buildAuthenticatedDleProfileCanarySchema(analysisInput: unknown): Record<string, unknown> | null {
  const analysis = record(analysisInput);
  const registrationProbe = record(analysis?.registrationProbe);
  const registrationEvidence = record(registrationProbe?.evidence);
  const authenticatedMapping = record(analysis?.authenticatedMapping);
  const mappingEvidence = authenticatedMapping?.status === "mapped" ? record(authenticatedMapping?.evidence) : null;
  const username = stringValue(registrationProbe?.assignedUsername);
  const rawAuthenticationEntryUrl = stringValue(registrationProbe?.profileUrl) ?? stringValue(registrationEvidence?.url);
  const publicProfileUrl = dleOwnProfileUrl(record(analysis?.registrationMap), username);
  const mappedProfileUrl = stringValue(mappingEvidence?.url);
  const infoSelector = exactDleMappedFieldSelector(mappingEvidence?.fields, "info");
  const signatureSelector = exactDleMappedFieldSelector(mappingEvidence?.fields, "signature");
  if (
    registrationProbe?.status !== "registered" ||
    !["dle_fresh_login_resume_v1", "dle_image_captcha_v1"].includes(String(registrationProbe?.registrationAdapter)) ||
    !username ||
    !rawAuthenticationEntryUrl ||
    !publicProfileUrl ||
    !mappingEvidence ||
    !isExactDlePublicProfilePath(publicProfileUrl, username) ||
    !sameSite(rawAuthenticationEntryUrl, publicProfileUrl) ||
    !mappedProfileUrl ||
    !sameSite(publicProfileUrl, mappedProfileUrl) ||
    !infoSelector
  ) return null;

  const authenticationEntryUrl = stripVolatileSessionParameters(rawAuthenticationEntryUrl);
  const settingsUrl = stripVolatileSessionParameters(mappedProfileUrl);
  const opensFromPublicProfile = sameExactPage(settingsUrl, publicProfileUrl);
  const infoOnlyVariant = !signatureSelector;
  const legacyTextFieldVariant = infoSelector === "textarea[name='info']" && signatureSelector === "textarea[name='signature']";
  return {
    kind: "playwright_steps",
    steps: [
      { action: "goto", url: authenticationEntryUrl },
      {
        action: "manualReviewIfSelector",
        selector: CAPTCHA_OR_BOT_CHALLENGE_SELECTOR,
        message: "CAPTCHA detected before authenticated DLE profile canary",
        timeoutMs: 1_000,
        errorType: "captcha"
      },
      { action: "authenticateWithAssignedCredentials", timeoutMs: 20_000 },
      {
        action: "manualReviewIfSelector",
        selector: CAPTCHA_OR_BOT_CHALLENGE_SELECTOR,
        message: "CAPTCHA detected after authenticated DLE sign-in",
        timeoutMs: 2_000,
        errorType: "captcha"
      },
      { action: "goto", url: settingsUrl },
      {
        action: "manualReviewIfSelector",
        selector: CAPTCHA_OR_BOT_CHALLENGE_SELECTOR,
        message: "CAPTCHA detected on the exact DLE owner profile",
        timeoutMs: 2_000,
        errorType: "captcha"
      },
      ...(opensFromPublicProfile ? [{ action: "openDleProfileEdit" as const, timeoutMs: 10_000 }] : []),
      {
        action: "fill",
        selector: infoSelector,
        value: legacyTextFieldVariant || infoOnlyVariant
          ? "{{description}}\n{{bbcodeLink}}"
          : "{{description}}"
      },
      ...(signatureSelector ? [{
        action: "fill",
        selector: signatureSelector,
        value: legacyTextFieldVariant ? "Authorized VeriFlow reference" : "{{bbcodeLink}}"
      }] : []),
      { action: "submitDleProfile", timeoutMs: 15_000 },
      { action: "waitForTimeout", timeoutMs: 1_000 },
      { action: "goto", url: publicProfileUrl },
      { action: "assertPageContains", value: "{{plainUrl}}" },
      { action: "saveCurrentUrl", saveAs: "placedUrl" },
      { action: "screenshot", name: "authenticated-dle-profile-canary" }
    ],
    retryPolicy: {
      retryableErrorTypes: ["timeout", "network", "rate_limited"],
      nonRetryableErrorTypes: ["captcha", "auth", "validation", "manual_review"]
    },
    success: { profileUrl: publicProfileUrl, placedUrl: "{{placedUrl}}" }
  };
}

/**
 * Compiles one MyBB profile/signature write only after the dedicated extended
 * registration contract and a fresh authenticated control-panel map agree.
 * The public member id is taken from the mapped page navigation; it is never
 * inferred from a username or an example account.
 */
export function buildAuthenticatedMybbProfileCanarySchema(
  analysisInput: unknown,
  siteUrlInput: unknown
): Record<string, unknown> | null {
  const analysis = record(analysisInput);
  const registrationMap = record(analysis?.registrationMap);
  const registrationProbe = record(analysis?.registrationProbe);
  const authenticatedMapping = record(analysis?.authenticatedMapping);
  const mappingEvidence = authenticatedMapping?.status === "mapped" && Number(authenticatedMapping.discoveryVersion) >= 2
    ? record(authenticatedMapping.evidence)
    : null;
  const family = exactMybbExtendedRegistrationContract(registrationMap);
  const siteUrl = stringValue(siteUrlInput);
  const mappedEditorUrl = stringValue(mappingEvidence?.url);
  const fields = arrayValue(mappingEvidence?.fields).map(record).filter((field): field is Record<string, unknown> => Boolean(field));
  const navigation = arrayValue(mappingEvidence?.navigation).map(record).filter((entry): entry is Record<string, unknown> => Boolean(entry));
  if (
    registrationProbe?.status !== "registered" ||
    !family ||
    !siteUrl ||
    !mappedEditorUrl
  ) return null;

  const mappedProfileUrl = sameExactMybbPage(mappedEditorUrl, family.profileUrl);
  const mappedSignatureUrl = sameExactMybbPage(mappedEditorUrl, family.signatureUrl);
  if (!mappedProfileUrl && !mappedSignatureUrl) return null;

  const publicProfileUrl = exactObservedMybbOwnPublicProfileUrl(navigation, family);
  if (!publicProfileUrl) return null;

  const profileWebsite = mappedProfileUrl
    ? exactMappedMybbField(fields, "input", "website", "input[name='website']", ["url", "text"])
    : null;
  const profileSubmit = mappedProfileUrl
    ? exactMappedMybbSubmit(navigation, "input[name='regsubmit']", "update profile")
    : null;
  const signature = mappedSignatureUrl
    ? exactMappedMybbField(fields, "textarea", "signature", "textarea[name='signature']", ["textarea"])
    : null;
  const signatureSubmit = mappedSignatureUrl
    ? exactMappedMybbSubmit(navigation, "input[name='updatesig']", "update signature")
    : null;
  const placement = profileWebsite && profileSubmit
    ? { field: profileWebsite, submit: profileSubmit, value: "{{targetUrl}}", kind: "profile" }
    : signature && signatureSubmit
    ? { field: signature, submit: signatureSubmit, value: "{{description}}\n\n{{bbcodeLink}}", kind: "signature" }
    : null;
  if (!placement) return null;

  try {
    const site = new URL(siteUrl);
    // The own member profile was captured from a fresh authenticated map and
    // is the only safe re-entry point. Do not revive a historical generic
    // registration/action URL here.
    const authenticationEntry = new URL(publicProfileUrl);
    const editor = new URL(mappedEditorUrl);
    const publicProfile = new URL(publicProfileUrl);
    const sameOrigin = (url: URL) =>
      url.protocol === "https:" &&
      url.origin === site.origin &&
      !url.username &&
      !url.password &&
      !url.hash;
    if (
      !sameOrigin(site) ||
      !sameOrigin(authenticationEntry) ||
      !sameOrigin(editor) ||
      !sameOrigin(publicProfile) ||
      !sameExactMybbPage(editor.toString(), mappedProfileUrl ? family.profileUrl : family.signatureUrl) ||
      !isExactMybbPublicProfileUrl(publicProfile, family)
    ) return null;

    return {
      kind: "playwright_steps",
      steps: [
        { action: "goto", url: authenticationEntry.toString() },
        {
          action: "manualReviewIfSelector",
          selector: CAPTCHA_OR_BOT_CHALLENGE_SELECTOR,
          message: "CAPTCHA detected before authenticated MyBB profile canary",
          timeoutMs: 1_000,
          errorType: "captcha"
        },
        { action: "authenticateWithAssignedCredentials", timeoutMs: 20_000 },
        {
          action: "manualReviewIfSelector",
          selector: CAPTCHA_OR_BOT_CHALLENGE_SELECTOR,
          message: "CAPTCHA detected after authenticated MyBB sign-in",
          timeoutMs: 2_000,
          errorType: "captcha"
        },
        { action: "goto", url: editor.toString() },
        {
          action: "manualReviewIfSelector",
          selector: CAPTCHA_OR_BOT_CHALLENGE_SELECTOR,
          message: "CAPTCHA detected on the exact MyBB ${placement.kind} editor",
          timeoutMs: 2_000,
          errorType: "captcha"
        },
        { action: "fill", selector: placement.field, value: placement.value },
        { action: "click", selector: placement.submit },
        { action: "waitForTimeout", timeoutMs: 1_000 },
        { action: "goto", url: publicProfile.toString() },
        { action: "assertPageContains", value: "{{plainUrl}}" },
        { action: "saveCurrentUrl", saveAs: "placedUrl" },
        { action: "screenshot", name: "authenticated-mybb-${placement.kind}-canary" }
      ],
      retryPolicy: {
        retryableErrorTypes: ["timeout", "network", "rate_limited"],
        nonRetryableErrorTypes: ["captcha", "auth", "validation", "manual_review"]
      },
      success: { profileUrl: publicProfile.toString(), placedUrl: "{{placedUrl}}" }
    };
  } catch {
    return null;
  }
}

function exactCommentsARegistrationMap(input: Record<string, unknown> | null) {
  const fields = record(input?.fields);
  const submit = record(input?.submit);
  const contract = record(input?.genericExactRegistration);
  return input?.mode === "registration" &&
    input?.registrationUrl === "https://comments-fixture-a.example/profile/signup/" &&
    record(fields?.username)?.source === "detected" &&
    record(fields?.username)?.selector === "input[name='display_name']" &&
    record(fields?.email)?.source === "detected" &&
    record(fields?.email)?.selector === "input[name='email']" &&
    record(fields?.password)?.source === "detected" &&
    record(fields?.password)?.selector === "input[name='password']" &&
    submit?.selector === "#signup-button" &&
    contract?.kind === "generic_exact_registration_token_captcha_v2" &&
    contract?.registrationUrl === "https://comments-fixture-a.example/profile/signup/" &&
    contract?.formSelector === "form#login-form" &&
    contract?.submitSelector === "#signup-button";
}

function exactCommentsASiteUrl(input: string) {
  try {
    const url = new URL(input);
    return url.protocol === "https:" &&
      url.hostname.toLowerCase() === "comments-fixture-a.example" &&
      effectivePort(url) === "443" &&
      !url.username &&
      !url.password;
  } catch {
    return false;
  }
}

function exactCommentsASettingsProfileUrl(input: string | null) {
  if (!input) return null;
  try {
    const url = new URL(input);
    if (
      url.protocol !== "https:" ||
      url.hostname.toLowerCase() !== "comments-fixture-a.example" ||
      effectivePort(url) !== "443" ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      normalizePath(url.pathname) !== "/home/settings/profile"
    ) return null;
    return "https://comments-fixture-a.example/home/settings/profile/";
  } catch {
    return null;
  }
}

function exactCommentsAEvidenceField(input: Record<string, unknown> | null, selector: string) {
  return input?.source === "authenticated_evidence" && input.selector === selector ? { selector } : null;
}

function exactCommentsASaveSelector(placementMap: Record<string, unknown> | null) {
  const controlsSubmit = record(record(placementMap?.controls)?.submit);
  if (controlsSubmit?.source === "authenticated_evidence" && controlsSubmit.selector === ".button-padding-wider") {
    return { selector: ".button-padding-wider" };
  }
  const navigation = arrayValue(placementMap?.navigation).map(record).filter((entry): entry is Record<string, unknown> => Boolean(entry));
  const exactSave = navigation.find((entry) =>
    entry.selector === ".button-padding-wider" &&
    !stringValue(entry.href) &&
    (stringValue(entry.text) ?? "").replace(/\s+/g, " ").trim().toLowerCase() === "save"
  );
  return exactSave ? { selector: ".button-padding-wider" } : null;
}

function exactObservedCommentsAOwnProfileAboutUrl(
  navigationInputs: unknown[],
  username: string,
  baseUrl: string
) {
  const normalizedUsername = username.trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9._-]{0,59}$/i.test(username)) return null;
  for (const navigationInput of navigationInputs) {
    for (const item of arrayValue(navigationInput)) {
      const href = stringValue(record(item)?.href);
      if (!href) continue;
      try {
        const url = new URL(href, baseUrl);
        const segments = url.pathname.split("/").filter(Boolean).map((segment) => decodeURIComponent(segment));
        const normalizedSegments = segments.map((segment) => segment.toLowerCase());
        if (
          url.protocol !== "https:" ||
          url.hostname.toLowerCase() !== "comments-fixture-a.example" ||
          effectivePort(url) !== "443" ||
          url.username ||
          url.password ||
          url.search ||
          url.hash ||
          normalizedSegments[0] !== "by" ||
          normalizedSegments[1] !== normalizedUsername ||
          ![2, 3].includes(normalizedSegments.length) ||
          (normalizedSegments.length === 3 && normalizedSegments[2] !== "about")
        ) continue;
        return `https://comments-fixture-a.example/by/${encodeURIComponent(username)}/about/`;
      } catch {
        // Runtime navigation evidence is untrusted; ignore malformed hrefs.
      }
    }
  }
  return null;
}

function exactDleMappedFieldSelector(input: unknown, name: "info" | "signature") {
  const matched = arrayValue(input).map(record).find((field) => {
    const selector = stringValue(field?.selector);
    return field?.tag === "textarea" &&
      field?.name === name &&
      (selector === `#${name}` || selector === `textarea[name='${name}']`);
  });
  return stringValue(matched?.selector);
}

function exactMappedMybbField(
  fields: Record<string, unknown>[],
  tag: string,
  name: string,
  selector: string,
  allowedTypes: string[]
) {
  return fields.some((field) =>
    stringValue(field.tag)?.toLowerCase() === tag &&
    stringValue(field.name)?.toLowerCase() === name &&
    stringValue(field.selector) === selector &&
    allowedTypes.includes((stringValue(field.type) ?? "").toLowerCase())
  ) ? selector : null;
}

function exactMappedMybbSubmit(navigation: Record<string, unknown>[], selector: string, expectedText: string) {
  return navigation.some((entry) =>
    stringValue(entry.selector) === selector &&
    (stringValue(entry.text) ?? "").replace(/\s+/g, " ").trim().toLowerCase() === expectedText
  ) ? selector : null;
}

function exactObservedMybbOwnPublicProfileUrl(
  navigation: Record<string, unknown>[],
  family: { publicProfileUrl: (uid: number) => string | null }
) {
  for (const entry of navigation) {
    const href = stringValue(entry.href);
    if (!href) continue;
    try {
      const observed = new URL(href);
      const uid = observed.searchParams.get("uid");
      if (!uid || !/^\d+$/.test(uid) || !isExactMybbPublicProfileUrl(observed, family)) continue;
      const expected = family.publicProfileUrl(Number(uid));
      if (expected && sameExactMybbPage(observed.toString(), expected)) return observed.toString();
    } catch {
      // Mapped navigation is untrusted runtime evidence; ignore malformed URLs.
    }
  }
  return null;
}

function isExactMybbPublicProfileUrl(
  url: URL,
  family: { publicProfileUrl: (uid: number) => string | null }
) {
  const uid = url.searchParams.get("uid");
  if (!uid || !/^\d+$/.test(uid) || url.searchParams.get("action")?.toLowerCase() !== "profile") return false;
  const expected = family.publicProfileUrl(Number(uid));
  return Boolean(expected && sameExactMybbPage(url.toString(), expected));
}

function sameExactMybbPage(left: string, right: string) {
  try {
    const a = new URL(left);
    const b = new URL(right);
    a.hash = "";
    b.hash = "";
    return a.toString() === b.toString();
  } catch {
    return false;
  }
}

function isExactDlePublicProfilePath(rawUrl: string, username: string) {
  try {
    const url = new URL(rawUrl);
    const segments = url.pathname.split("/").filter(Boolean).map((segment) => decodeURIComponent(segment).toLowerCase());
    return segments.length === 2 && segments[0] === "user" && segments[1] === username.toLowerCase();
  } catch {
    return false;
  }
}

function sameExactPage(left: string | null, right: string) {
  if (!left) return false;
  try {
    const leftUrl = new URL(left);
    const rightUrl = new URL(right);
    leftUrl.hash = "";
    rightUrl.hash = "";
    return leftUrl.toString().replace(/\/$/, "") === rightUrl.toString().replace(/\/$/, "");
  } catch {
    return false;
  }
}

function hasDeterministicPhpBb2PublicProfileLookup(
  registrationMap: Record<string, unknown> | null,
  settingsUrl: string
) {
  const registrationUrl = stringValue(registrationMap?.registrationUrl);
  const fields = record(registrationMap?.fields);
  const link = record(fields?.link);
  const entries = Array.isArray(registrationMap?.discoveredEntryLinks) ? registrationMap.discoveredEntryLinks : [];
  if (!registrationUrl || link?.source !== "detected" || link?.selector !== "input[name='website']") return false;
  try {
    const registration = new URL(registrationUrl);
    const settings = new URL(settingsUrl);
    if (
      !registration.pathname.toLowerCase().endsWith("/profile.php") ||
      registration.searchParams.get("mode")?.toLowerCase() !== "register" ||
      settings.hostname !== registration.hostname ||
      settings.pathname !== registration.pathname ||
      settings.searchParams.get("mode")?.toLowerCase() !== "editprofile"
    ) return false;
    return entries.some((entry) => {
      const href = stringValue(record(entry)?.url);
      if (!href) return false;
      try {
        const profile = new URL(href, registration);
        return (
          profile.hostname === registration.hostname &&
          profile.pathname === registration.pathname &&
          profile.searchParams.get("mode")?.toLowerCase() === "viewprofile" &&
          /^\d+$/.test(profile.searchParams.get("u") ?? "")
        );
      } catch {
        return false;
      }
    });
  } catch {
    return false;
  }
}

function stripVolatileSessionParameters(rawUrl: string) {
  try {
    const url = new URL(rawUrl);
    for (const key of [...url.searchParams.keys()]) {
      if (/^(?:sid|session_?id|phpsessid)$/i.test(key)) url.searchParams.delete(key);
    }
    return url.toString();
  } catch {
    return rawUrl;
  }
}

function effectivePort(url: URL) {
  return url.port || (url.protocol === "https:" ? "443" : "80");
}
