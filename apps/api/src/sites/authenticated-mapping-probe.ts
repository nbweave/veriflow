/**
 * An authenticated mapping probe is the second half of a registration-only
 * probe. It may sign in to the same account and open one already observed
 * profile/settings navigation item, but it cannot write a target URL, save a
 * form, or publish content. If no exact navigation was observed, it maps only
 * the authenticated landing page so stale registrations can be separated from
 * working accounts in a safe batch.
 */
import { authenticatedMappingPageRejection } from "./authenticated-placement-map";
import { exactDiscourseRegistrationFamilyContract } from "./discourse-family-contract";
import { exactMybbExtendedRegistrationContract } from "./mybb-family-contract";
import { exactOssnRegistrationFamilyContract } from "./ossn-family-contract";

const CAPTCHA_OR_BOT_CHALLENGE_SELECTOR = [
  "iframe[src*='captcha']",
  "iframe[title*='captcha' i]",
  "iframe[src*='challenges.cloudflare.com']",
  ".cf-turnstile",
  "img[src*='captcha' i]",
  "input[name='captcha' i]",
  "*:text-is('Performing security verification')",
  "*:text-is('Verify you are human')",
  "*:text-is('Checking your browser')",
  "*:text-is('Just a moment')"
].join(", ");

const SAFE_NAVIGATION_TEXT = new Set(["edit profile", "edit my profile", "profile settings", "edit account", "редактировать", "редактировать профиль"]);

export function buildAuthenticatedMappingProbeSchema(analysisInput: unknown): Record<string, unknown> | null {
  const analysis = record(analysisInput);
  const registrationProbe = record(analysis?.registrationProbe);
  const authenticatedMapping = record(analysis?.authenticatedMapping);
  const authenticatedPlacementMap = record(analysis?.authenticatedPlacementMap);
  const registrationEvidence = record(registrationProbe?.evidence);
  const mappedEvidence = authenticatedMapping?.status === "mapped" && !authenticatedMappingPageRejection(authenticatedMapping)
    ? record(authenticatedMapping?.evidence)
    : null;
  const landingContentComposerObserved = hasObservedContentComposer(registrationEvidence?.fields);
  // A later read-only attempt can fail before it captures evidence. Keep using
  // the last successful placement map instead of falling back to the less
  // precise registration landing-page snapshot.
  const placementMapEvidence = ["mapped", "navigation_only", "selectors_observed"].includes(String(authenticatedPlacementMap?.status)) &&
    !authenticatedMappingPageRejection(authenticatedPlacementMap)
    ? authenticatedPlacementMap
    : null;
  const evidence = landingContentComposerObserved ? registrationEvidence : mappedEvidence ?? placementMapEvidence ?? registrationEvidence;
  if (registrationProbe?.status !== "registered") return null;

  // A number of OSSN installations expose /action/user/login as the result of
  // their old generic fresh-login probe. That endpoint is a POST action, not a
  // page which may safely be revisited. The exact registration contract gives
  // us a deterministic GET-only authenticated landing page instead.
  const ossnFamily = exactOssnRegistrationFamilyContract(record(analysis?.registrationMap));
  // MyBB is intentionally narrower than the generic community route helper:
  // only the extended-registration adapter can nominate its user control
  // panel.  A bare member.php URL is often a forum front page, not a safe
  // registration or settings endpoint.
  const mybbFamily = exactMybbExtendedRegistrationContract(record(analysis?.registrationMap));
  // Unlike the broad community-route helper, the exact Discourse family
  // contract proves the app prefix and a public /u/<name>/summary surface.
  // Use its concrete preferences endpoint rather than deriving one from a
  // generic signup URL.
  const discourseFamily = exactDiscourseRegistrationFamilyContract(record(analysis?.registrationMap));

  // Authentication must start from the known registration checkpoint/landing
  // page. A public own-profile URL can be readable while logged out and may not
  // expose any login form, which made the second mapping pass fail needlessly.
  const socialPortalARegistration = [
    "socialportala_socialengine_dynamic_email_v1",
    "socialportala_socialengine_optional_name_v2"
  ].includes(stringValue(registrationProbe?.registrationAdapter) ?? "");
  const rawAuthenticationEntryUrl = ossnFamily?.homeUrl ?? mybbFamily?.loginUrl ?? discourseFamily?.profilePreferencesUrl ?? (socialPortalARegistration
    ? "https://social-fixture-a.example/login"
    : stringValue(registrationProbe?.profileUrl)
    ?? stringValue(registrationProbe?.currentUrl)
    ?? stringValue(registrationProbe?.registrationCheckpointUrl)
    ?? stringValue(registrationEvidence?.url)
    ?? stringValue(authenticatedMapping?.profileUrl)
    ?? stringValue(authenticatedPlacementMap?.profileUrl)
    ?? stringValue(evidence?.url));
  if (!rawAuthenticationEntryUrl) return null;
  const authenticationEntryUrl = stripVolatileSessionParameters(rawAuthenticationEntryUrl);
  const navigationUrl = landingContentComposerObserved ? null : firstSafeNavigationUrl(evidence?.navigation, authenticationEntryUrl);
  const navigation = landingContentComposerObserved || navigationUrl ? null : firstSafeNavigation(evidence?.navigation);
  const navigationSourceUrl = mappedEvidence ? safeSameSiteMappingSourceUrl(authenticatedMapping?.profileUrl, authenticationEntryUrl) : null;
  const assignedUsername = stringValue(registrationProbe?.assignedUsername);
  const observedProfileUrl = landingContentComposerObserved ? null : firstObservedOwnProfileUrl(
    evidence?.navigation,
    assignedUsername,
    authenticationEntryUrl
  );
  const observedSettingsUrl = landingContentComposerObserved
    ? null
    : firstObservedProfileSettingsUrl(evidence?.navigation, authenticationEntryUrl, assignedUsername);
  const deterministicSettingsUrl = observedSettingsUrl
    ?? phpBb2EditProfileUrl(record(analysis?.registrationMap))
    ?? photoportalaProfileEditUrl(record(analysis?.registrationMap), evidence?.navigation, authenticationEntryUrl);
  const communityProfileMappingUrl = landingContentComposerObserved
    ? null
    : mybbFamily?.profileUrl
    ?? discourseFamily?.profilePreferencesUrl
    ?? deriveCommunityProfileMappingRoutes(analysis, authenticationEntryUrl)[0]
    ?? null;
  const deterministicOwnProfileUrl = dleOwnProfileUrl(record(analysis?.registrationMap), assignedUsername);
  const deterministicReadBlogComposerUrl = landingContentComposerObserved
    ? readBlogComposerUrl(record(analysis?.registrationMap), authenticationEntryUrl, false)
    : readBlogComposerUrl(record(analysis?.registrationMap), authenticationEntryUrl, true);
  const startupportalaAccountMapping = landingContentComposerObserved
    ? null
    : exactStartupPortalAAccountMapping(evidence?.navigation, authenticationEntryUrl);
  // CommunityA exposes a generic social composer on the authenticated landing
  // page, but a later read-only pass can observe the exact profile editor.
  // Prefer that exact evidence without weakening the strict registration and
  // same-site route checks in exactCommunityAProfileMapping.
  const communityaProfileMapping = exactCommunityAProfileMapping(
    record(analysis?.registrationMap),
    mappedEvidence?.navigation ?? placementMapEvidence?.navigation ?? evidence?.navigation,
    authenticationEntryUrl
  );
  const commentsaProfileMappingUrl = exactCommentsAProfileSettingsMappingUrl(
    record(analysis?.registrationMap),
    authenticationEntryUrl
  );
  const careerPortalAOwnerMapping = exactCareerPortalAOwnerMapping(
    analysis,
    record(analysis?.registrationMap),
    mappedEvidence ?? placementMapEvidence,
    authenticationEntryUrl
  );
  const directMappingUrl = ossnFamily
    ? null
    : commentsaProfileMappingUrl
    ?? discourseFamily?.profilePreferencesUrl
    ?? deterministicReadBlogComposerUrl
    ?? deterministicSettingsUrl
    ?? communityProfileMappingUrl
    ?? (deterministicOwnProfileUrl ? null : navigationUrl ?? observedProfileUrl);
  const resumesFromRegistrationCaptcha =
    registrationProbe?.registrationAdapter === "captcha_registration_fresh_login_resume_v1";
  const retriesAuthenticatedLoginCaptcha =
    authenticatedMapping?.status === "failed" &&
    authenticatedMapping?.errorType === "captcha";
  const allowsLoginCaptcha = resumesFromRegistrationCaptcha || retriesAuthenticatedLoginCaptcha;

  return {
    kind: "playwright_steps",
    mappingOnly: true,
    steps: [
      { action: "goto", url: authenticationEntryUrl },
      ...(allowsLoginCaptcha ? [] : [{
        action: "manualReviewIfSelector" as const,
        selector: CAPTCHA_OR_BOT_CHALLENGE_SELECTOR,
        message: "CAPTCHA detected before authenticated mapping probe",
        timeoutMs: 1_000,
        errorType: "captcha"
      }]),
      {
        action: "authenticateWithAssignedCredentials",
        timeoutMs: allowsLoginCaptcha ? 240_000 : 20_000,
        ...(ossnFamily ? { loginUrl: ossnFamily.loginUrl } : {}),
        ...(allowsLoginCaptcha ? { allowLoginCaptcha: true } : {})
      },
      {
        action: "manualReviewIfSelector",
        selector: CAPTCHA_OR_BOT_CHALLENGE_SELECTOR,
        message: "CAPTCHA or bot challenge detected after authenticated sign-in",
        timeoutMs: 2_000,
        errorType: "captcha"
      },
      ...(communityaProfileMapping
        ? [
            { action: "goto" as const, url: communityaProfileMapping.profileUrl },
            ...(communityaProfileMapping.navigationText
              ? [{
                  action: "openAuthenticatedNavigation" as const,
                  text: communityaProfileMapping.navigationText,
                  timeoutMs: 10_000
                }]
              : []),
            {
              action: "manualReviewIfSelector" as const,
              selector: CAPTCHA_OR_BOT_CHALLENGE_SELECTOR,
              message: "CAPTCHA or bot challenge detected while opening the observed CommunityA profile editor",
              timeoutMs: 2_000,
              errorType: "captcha"
            }
          ]
        : startupportalaAccountMapping
        ? [
            { action: "goto" as const, url: startupportalaAccountMapping.profileUrl },
            { action: "openAuthenticatedNavigation" as const, text: startupportalaAccountMapping.navigationText, timeoutMs: 10_000 },
            {
              action: "manualReviewIfSelector" as const,
              selector: CAPTCHA_OR_BOT_CHALLENGE_SELECTOR,
              message: "CAPTCHA or bot challenge detected while opening the observed account editor",
              timeoutMs: 2_000,
              errorType: "captcha"
            }
          ]
        : careerPortalAOwnerMapping
        ? [
            { action: "openCareerPortalAOwnedCompany" as const, timeoutMs: 10_000 },
            {
              action: "manualReviewIfSelector" as const,
              selector: CAPTCHA_OR_BOT_CHALLENGE_SELECTOR,
              message: "CAPTCHA or bot challenge detected on the exact CareerPortalA owner page",
              timeoutMs: 2_000,
              errorType: "captcha"
            }
          ]
        : directMappingUrl
        ? [
            { action: "goto" as const, url: directMappingUrl },
            ...(deterministicReadBlogComposerUrl ? [] : [{
              action: "manualReviewIfSelector" as const,
              selector: CAPTCHA_OR_BOT_CHALLENGE_SELECTOR,
              message: "CAPTCHA or bot challenge detected on the observed own-profile page",
              timeoutMs: 2_000,
              errorType: "captcha"
            }])
          ]
        : deterministicOwnProfileUrl
        ? [
            { action: "goto" as const, url: deterministicOwnProfileUrl },
            {
              action: "manualReviewIfSelector" as const,
              selector: CAPTCHA_OR_BOT_CHALLENGE_SELECTOR,
              message: "CAPTCHA or bot challenge detected on the derived own-profile page",
              timeoutMs: 2_000,
              errorType: "captcha"
            },
            { action: "openDleProfileEdit" as const, timeoutMs: 10_000 }
          ]
        : navigation
        ? [
            ...(navigationSourceUrl && navigationSourceUrl !== authenticationEntryUrl
              ? [{ action: "goto" as const, url: navigationSourceUrl }]
              : []),
            { action: "openAuthenticatedNavigation" as const, text: navigation, timeoutMs: 10_000 },
            {
              action: "manualReviewIfSelector" as const,
              selector: CAPTCHA_OR_BOT_CHALLENGE_SELECTOR,
              message: "CAPTCHA or bot challenge detected while opening authenticated profile mapping",
              timeoutMs: 2_000,
              errorType: "captcha"
            }
          ]
        : []),
      ...(!landingContentComposerObserved && !ossnFamily && !discourseFamily
        ? [{ action: "discoverAuthenticatedProfileEditor" as const, maxPages: 5, timeoutMs: 30_000 }]
        : []),
      {
        action: "verifyAuthenticatedMappingSession",
        timeoutMs: 15_000,
        ...(deterministicReadBlogComposerUrl ? { allowContentCaptcha: true } : {})
      },
      { action: "capturePostRegistrationEvidence", maxFields: 40 },
      { action: "screenshot", name: "authenticated-profile-mapping" }
    ],
    retryPolicy: {
      retryableErrorTypes: ["timeout", "network", "rate_limited"],
      nonRetryableErrorTypes: ["captcha", "auth", "validation", "manual_review"]
    },
    success: { profileUrl: "{{profileUrl}}" }
  };
}

function exactCareerPortalAOwnerMapping(
  analysis: Record<string, unknown> | null,
  registrationMap: Record<string, unknown> | null,
  mappedEvidence: Record<string, unknown> | null,
  authenticatedUrl: string
) {
  const registrationUrl = stringValue(registrationMap?.registrationUrl);
  const registrationFields = record(registrationMap?.fields);
  const registrationSubmit = record(registrationMap?.submit);
  const discoveredEntryLinks = Array.isArray(registrationMap?.discoveredEntryLinks)
    ? registrationMap.discoveredEntryLinks.map(record).filter((entry): entry is Record<string, unknown> => Boolean(entry))
    : [];
  const mappedFields = Array.isArray(mappedEvidence?.fields)
    ? mappedEvidence.fields.map(record).filter((entry): entry is Record<string, unknown> => Boolean(entry))
    : [];
  const mappedNavigation = Array.isArray(mappedEvidence?.navigation)
    ? mappedEvidence.navigation.map(record).filter((entry): entry is Record<string, unknown> => Boolean(entry))
    : [];
  const careerPortalAActivityContract = record(record(mappedEvidence?.contracts)?.careerPortalAActivity);
  const exactActivityContract =
    careerPortalAActivityContract?.profileUrl === "https://career-fixture-a.example/secure/activities" &&
    careerPortalAActivityContract?.statusSelector === "#status" &&
    careerPortalAActivityContract?.postSelector === "#postStatusBtn";
  const legacyNormalizedFields = record(mappedEvidence?.fields);
  const exactLegacyPlacementMap =
    mappedEvidence?.version === 1 &&
    mappedEvidence?.status === "navigation_only" &&
    mappedEvidence?.safety === "no_target_write_or_publication" &&
    mappedEvidence?.profileUrl === "https://career-fixture-a.example/secure/activities" &&
    legacyNormalizedFields !== null &&
    Object.keys(legacyNormalizedFields).length === 0 &&
    mappedNavigation.length === 1 &&
    normalize(stringValue(mappedNavigation[0]?.text) ?? "") === "post" &&
    mappedNavigation[0]?.selector === "#postStatusBtn";
  const assignedUsername = stringValue(record(analysis?.registrationProbe)?.assignedUsername);
  if (
    !registrationUrl ||
    !assignedUsername ||
    record(registrationFields?.email)?.source !== "detected" ||
    record(registrationFields?.email)?.selector !== "input[name='email']" ||
    record(registrationFields?.password)?.source !== "detected" ||
    record(registrationFields?.password)?.selector !== "input[name='password']" ||
    registrationSubmit?.selector !== "button[name='submit']" ||
    !Array.isArray(registrationSubmit?.evidence) ||
    !registrationSubmit.evidence.includes("form id=registerForm") ||
    (mappedEvidence?.url ?? mappedEvidence?.profileUrl) !== "https://career-fixture-a.example/secure/activities" ||
    (!exactActivityContract && !exactLegacyPlacementMap && !(
      mappedFields.some((field) => field.tag === "textarea" && field.name === "status" && field.selector === "#status") &&
      mappedNavigation.some((entry) => normalize(stringValue(entry.text) ?? "") === "post" && entry.selector === "#postStatusBtn")
    )) ||
    !discoveredEntryLinks.some((entry) => {
      const url = stringValue(entry.url);
      if (!url || entry.evidence !== "linkbuilding_workbook_public_example") return false;
      try {
        const example = new URL(url);
        return example.protocol === "https:" &&
          example.hostname.replace(/^www\./i, "").toLowerCase() === "career-fixture-a.example" &&
          /^\/blog\/[^/]+\/[^/]+\/?$/.test(example.pathname) &&
          !example.search &&
          !example.hash;
      } catch {
        return false;
      }
    })
  ) return null;

  try {
    const registration = new URL(registrationUrl);
    const authenticated = new URL(authenticatedUrl);
    const exactHost = (url: URL) =>
      url.protocol === "https:" &&
      url.hostname.replace(/^www\./i, "").toLowerCase() === "career-fixture-a.example" &&
      effectivePort(url) === "443" &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash;
    if (
      !exactHost(registration) ||
      registration.pathname.replace(/\/+$/, "") !== "/register/company/job" ||
      !exactHost(authenticated) ||
      authenticated.pathname.replace(/\/+$/, "") !== "/secure/activities"
    ) return null;
    return true;
  } catch {
    return null;
  }
}

type CommunityProfileEngine = "phpbb" | "phpbb2" | "mybb" | "vbulletin" | "smf" | "xenforo" | "discourse" | "discuz";

/**
 * Derives at most two read-only profile-settings destinations from exact,
 * same-site community-engine evidence. The function deliberately returns no
 * route when evidence points at more than one engine: a generic forum URL is
 * not enough authority to guess an authenticated settings endpoint.
 */
export function deriveCommunityProfileMappingRoutes(analysisInput: unknown, authenticationEntryUrl: string): string[] {
  const authenticationEntry = safeHttpUrl(authenticationEntryUrl);
  if (!authenticationEntry) return [];

  const analysis = record(analysisInput);
  const evidenceUrls = collectCommunityEvidenceUrls(analysisInput, authenticationEntry)
    .filter((url) => sameExactSite(url, authenticationEntry));
  const evidenceText = collectCommunityEvidenceText(analysis);
  const matches = new Map<CommunityProfileEngine, URL>();

  for (const url of evidenceUrls) {
    const engine = exactCommunityEngineFromUrl(url, evidenceUrls, evidenceText);
    if (!engine) continue;
    const existing = matches.get(engine);
    if (!existing || communityRouteBase(url, engine).length > communityRouteBase(existing, engine).length) {
      matches.set(engine, url);
    }
  }

  if (matches.size !== 1) return [];
  const [engine, signalUrl] = [...matches.entries()][0];
  const prefix = communityRouteBase(signalUrl, engine);
  const paths = communityProfilePaths(engine);
  const routes: string[] = [];

  for (const path of paths) {
    const route = safeCommunityMappingRoute(authenticationEntry, prefix, path);
    if (!route || routes.includes(route)) continue;
    routes.push(route);
    if (routes.length === 2) break;
  }
  return routes;
}

function exactCommunityEngineFromUrl(
  url: URL,
  evidenceUrls: URL[],
  evidenceText: string
): CommunityProfileEngine | null {
  const pathname = url.pathname.toLowerCase();
  const basename = pathname.split("/").filter(Boolean).at(-1) ?? "";
  const action = (url.searchParams.get("action") ?? "").toLowerCase();
  const mode = (url.searchParams.get("mode") ?? "").toLowerCase();
  const mod = (url.searchParams.get("mod") ?? "").toLowerCase();
  const profileModule = (url.searchParams.get("i") ?? "").toLowerCase();
  const markerEngines = communityMarkerEngines(evidenceText);
  if (markerEngines.length > 1) return null;

  const phpBb2RoutePair = evidenceUrls.some((candidate) =>
    /\/profile\.php$/i.test(candidate.pathname) && candidate.searchParams.get("mode")?.toLowerCase() === "register"
  ) && evidenceUrls.some((candidate) =>
    /\/profile\.php$/i.test(candidate.pathname) &&
    candidate.searchParams.get("mode")?.toLowerCase() === "viewprofile" &&
    /^\d+$/.test(candidate.searchParams.get("u") ?? "")
  );
  if (
    phpBb2RoutePair &&
    basename === "profile.php" &&
    ["register", "viewprofile", "editprofile"].includes(mode)
  ) return "phpbb2";

  if (
    (basename === "ucp.php" && (mode === "register" || profileModule.startsWith("ucp_profile") || profileModule === "profile")) ||
    (basename === "memberlist.php" && mode === "viewprofile")
  ) return "phpbb";

  if (
    (basename === "member.php" && ["register", "profile"].includes(action)) ||
    (basename === "usercp.php" && ["profile", "editsig", "options"].includes(action))
  ) return "mybb";

  const vBulletinDo = (url.searchParams.get("do") ?? "").toLowerCase();
  const vBulletinMarker = /\bvbulletin\b|vbulletin-core|vb_login/i.test(evidenceText);
  const vBulletinRoutePair = evidenceUrls.some((candidate) => /\/register\.php$/i.test(candidate.pathname)) &&
    evidenceUrls.some((candidate) => /\/member\.php$/i.test(candidate.pathname) &&
      /^(?:\d+)$/.test(candidate.searchParams.get("u") ?? candidate.searchParams.get("userid") ?? ""));
  if (
    (basename === "register.php" && (["register", "signup"].includes(vBulletinDo) || vBulletinMarker || vBulletinRoutePair)) ||
    (basename === "member.php" && vBulletinRoutePair) ||
    (basename === "profile.php" && ["editprofile", "editsignature"].includes((url.searchParams.get("do") ?? "").toLowerCase())) ||
    (basename === "usercp.php" && ["editprofile", "editsignature"].includes((url.searchParams.get("do") ?? "").toLowerCase()))
  ) return "vbulletin";

  if (basename === "index.php" && (action === "register" || action.startsWith("profile"))) return "smf";

  if (
    (basename === "member.php" && ["register", "registerinow"].includes(mod)) ||
    (basename === "home.php" && ["space", "spacecp"].includes(mod)) ||
    /\/space-uid-\d+\.html$/i.test(pathname)
  ) return "discuz";

  const sameSitePaths = evidenceUrls.map((candidate) => candidate.pathname.toLowerCase());
  const markerEngine = markerEngines[0];
  if (
    (markerEngine === "phpbb" && ["ucp.php", "memberlist.php", "viewtopic.php", "posting.php"].includes(basename)) ||
    (markerEngine === "mybb" && ["member.php", "usercp.php"].includes(basename)) ||
    (markerEngine === "vbulletin" && ["register.php", "member.php", "profile.php", "usercp.php"].includes(basename)) ||
    (markerEngine === "smf" && basename === "index.php") ||
    (markerEngine === "xenforo" && /\/(?:register|login|account|members|forums)(?:\/|$)/.test(pathname)) ||
    (markerEngine === "discourse" && /\/(?:signup|session\/sso|u|my)(?:\/|$)/.test(pathname)) ||
    (markerEngine === "discuz" && ["member.php", "home.php"].includes(basename))
  ) return markerEngine;

  const xenForoRoutePair = sameSitePaths.some((path) => /\/(?:register|login)\/?$/.test(path)) &&
    sameSitePaths.some((path) => /\/members\/[^/]+\.\d+\/?$/.test(path));
  if (
    xenForoRoutePair &&
    (/\/(?:register|login|account|forums)(?:\/|$)/.test(pathname) || /\/members\/[^/]+\.\d+\/?$/.test(pathname))
  ) return "xenforo";

  const discourseRoutePair = sameSitePaths.some((path) => /\/(?:signup|session\/sso)\/?$/.test(path)) &&
    sameSitePaths.some((path) => /\/u\/[^/]+(?:\/|$)/.test(path));
  if (
    discourseRoutePair &&
    (/\/my\/preferences\/(?:profile|account)\/?$/.test(pathname) || /\/u\/[^/]+(?:\/|$)/.test(pathname) || /\/(?:signup|session\/sso)\/?$/.test(pathname))
  ) return "discourse";

  return null;
}

function communityMarkerEngines(evidenceText: string) {
  return ([
    [/\bphpbb\b|prosilver|subsilver/i, "phpbb"],
    [/\bmybb\b|mybb_[a-z]/i, "mybb"],
    [/\bvbulletin\b|js-vbulletin/i, "vbulletin"],
    [/simple machines forum|\bsmf_[a-z]/i, "smf"],
    [/\bxenforo\b|data-xf-|js-xf-/i, "xenforo"],
    [/\bdiscourse\b|discourse-[a-z-]+/i, "discourse"],
    [/\bdiscuz!?\b|discuz_[a-z]/i, "discuz"]
  ] as Array<[RegExp, CommunityProfileEngine]>)
    .filter(([pattern]) => pattern.test(evidenceText))
    .map(([, engine]) => engine);
}

function communityProfilePaths(engine: CommunityProfileEngine): string[] {
  switch (engine) {
    case "phpbb":
      return ["/ucp.php?i=ucp_profile&mode=profile_info", "/ucp.php?i=ucp_profile&mode=signature"];
    case "phpbb2":
      return ["/profile.php?mode=editprofile"];
    case "mybb":
      return ["/usercp.php?action=profile", "/usercp.php?action=editsig"];
    case "vbulletin":
      return ["/profile.php?do=editprofile", "/profile.php?do=editsignature"];
    case "smf":
      return ["/index.php?action=profile;area=forumprofile", "/index.php?action=profile;area=account"];
    case "xenforo":
      return ["/account/account-details", "/account/personal-details"];
    case "discourse":
      return ["/my/preferences/profile", "/my/preferences/account"];
    case "discuz":
      return ["/home.php?mod=spacecp&ac=profile&op=base", "/home.php?mod=spacecp&ac=profile&op=contact"];
  }
}

function communityRouteBase(url: URL, engine: CommunityProfileEngine) {
  const segments = url.pathname.split("/").filter(Boolean);
  const markerPatterns: Record<CommunityProfileEngine, RegExp> = {
    phpbb: /^(?:ucp|memberlist|viewtopic|posting)\.php$/i,
    phpbb2: /^profile\.php$/i,
    mybb: /^(?:member|usercp)\.php$/i,
    vbulletin: /^(?:register|member|profile|usercp)\.php$/i,
    smf: /^index\.php$/i,
    xenforo: /^(?:register|login|account|members|forums)$/i,
    discourse: /^(?:signup|session|u|my)$/i,
    discuz: /^(?:member|home)\.php$/i
  };
  const index = segments.findIndex((segment) => markerPatterns[engine].test(segment));
  return index > 0 ? `/${segments.slice(0, index).join("/")}` : "";
}

function safeCommunityMappingRoute(authenticationEntry: URL, prefix: string, routePath: string) {
  const joinedPath = `${prefix}/${routePath.replace(/^\/+/, "")}`.replace(/\/{2,}/g, "/");
  let route: URL;
  try {
    route = new URL(joinedPath, authenticationEntry.origin);
  } catch {
    return null;
  }
  if (!sameExactSite(route, authenticationEntry)) return null;
  const unsafe = decodeRoute(`${route.pathname}${route.search}`).toLowerCase();
  if (/logout|logoff|delete|remove|unsubscribe|oauth|authorize|payment|billing|checkout|admin|password|security/.test(unsafe)) return null;
  return route.toString();
}

function decodeRoute(input: string) {
  let result = input;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const decoded = decodeURIComponent(result);
      if (decoded === result) break;
      result = decoded;
    } catch {
      break;
    }
  }
  return result;
}

function collectCommunityEvidenceUrls(input: unknown, base: URL) {
  const values: URL[] = [base];
  const seen = new Set<object>();
  const visit = (value: unknown) => {
    if (typeof value === "string") {
      const parsed = safeHttpUrl(value, base);
      if (parsed) values.push(parsed);
      return;
    }
    if (!value || typeof value !== "object" || seen.has(value)) return;
    seen.add(value);
    for (const child of Array.isArray(value) ? value : Object.values(value)) visit(child);
  };
  visit(input);
  return values.filter((value, index) => values.findIndex((candidate) => candidate.toString() === value.toString()) === index);
}

function collectCommunityEvidenceText(analysis: Record<string, unknown> | null) {
  if (!analysis) return "";
  const values: string[] = [];
  const seen = new Set<object>();
  const visit = (value: unknown, key = "") => {
    if (typeof value === "string") {
      if (/^(?:pageTitle|generator|platform|framework|technology|technologies|selector|class|id|action|name|tag|html)$/i.test(key) && value.length <= 2_000) {
        values.push(value);
      }
      return;
    }
    if (!value || typeof value !== "object" || seen.has(value)) return;
    seen.add(value);
    for (const [childKey, child] of Object.entries(value)) visit(child, childKey);
  };
  visit(analysis);
  return values.join(" ").slice(0, 50_000);
}

function safeHttpUrl(input: string, base?: URL) {
  try {
    const url = new URL(input, base);
    return ["http:", "https:"].includes(url.protocol) ? url : null;
  } catch {
    return null;
  }
}

function sameExactSite(left: URL, right: URL) {
  const host = (value: URL) => value.hostname.replace(/^www\./i, "").toLowerCase();
  return left.protocol === right.protocol && host(left) === host(right) && effectivePort(left) === effectivePort(right);
}

function effectivePort(url: URL) {
  return url.port || (url.protocol === "https:" ? "443" : "80");
}

function exactCommunityAProfileMapping(
  registrationMap: Record<string, unknown> | null,
  navigationInput: unknown,
  authenticatedUrl: string
): { profileUrl: string; navigationText: string | null } | null {
  const registrationUrl = stringValue(registrationMap?.registrationUrl);
  const fields = record(registrationMap?.fields);
  const submit = record(registrationMap?.submit);
  if (
    !registrationUrl ||
    record(fields?.email)?.source !== "detected" ||
    record(fields?.email)?.selector !== "input[name='reg_email']" ||
    record(fields?.password)?.source !== "detected" ||
    record(fields?.password)?.selector !== "input[name='reg_password']" ||
    submit?.selector !== "#submitRegistration" ||
    !Array.isArray(submit?.evidence) ||
    !submit.evidence.includes("form id=register_form") ||
    !Array.isArray(navigationInput)
  ) return null;

  try {
    const registration = new URL(registrationUrl);
    const authenticated = new URL(authenticatedUrl);
    const normalizeHost = (value: string) => value.replace(/^www\./i, "").toLowerCase();
    if (
      registration.protocol !== "https:" ||
      normalizeHost(registration.hostname) !== "community-fixture-a.example" ||
      effectivePort(registration) !== "443" ||
      registration.pathname !== "/register/entry/member" ||
      authenticated.protocol !== "https:" ||
      normalizeHost(authenticated.hostname) !== "community-fixture-a.example" ||
      effectivePort(authenticated) !== "443" ||
      authenticated.pathname.replace(/\/+$/, "") !== "/mycommunity"
    ) return null;

    const entries = navigationInput.map(record).filter((entry): entry is Record<string, unknown> => Boolean(entry));
    const directEditorControl = entries.find((entry) => normalize(stringValue(entry.text) ?? "") === "edit my profile");
    const directEditorHref = stringValue(directEditorControl?.href);
    if (directEditorHref) {
      const directEditor = new URL(directEditorHref, authenticated);
      if (
        directEditor.protocol === "https:" &&
        normalizeHost(directEditor.hostname) === "community-fixture-a.example" &&
        sameExactSite(directEditor, authenticated) &&
        !directEditor.username &&
        !directEditor.password &&
        directEditor.pathname.replace(/\/+$/, "") === "/mycommunity/p-basic-info" &&
        !directEditor.search &&
        !directEditor.hash
      ) {
        return { profileUrl: directEditor.toString(), navigationText: null };
      }
    }

    const profileControl = entries.find((entry) => normalize(stringValue(entry.text) ?? "") === "my profile");
    const href = stringValue(profileControl?.href);
    if (!href) return null;
    const editor = new URL(href, authenticated);
    if (
      editor.protocol !== "https:" ||
      normalizeHost(editor.hostname) !== "community-fixture-a.example" ||
      editor.pathname.replace(/\/+$/, "") !== "/mycommunity" ||
      editor.search ||
      editor.hash !== "#collapseOne"
    ) return null;
    authenticated.search = "";
    authenticated.hash = "";
    return { profileUrl: authenticated.toString(), navigationText: "My Profile" };
  } catch {
    return null;
  }
}

function exactStartupPortalAAccountMapping(input: unknown, authenticatedUrl: string) {
  if (!Array.isArray(input)) return null;
  let base: URL;
  try {
    base = new URL(authenticatedUrl);
  } catch {
    return null;
  }
  if (base.hostname.replace(/^www\./i, "").toLowerCase() !== "startup-fixture-a.example") return null;

  const entries = input.map(record).filter((entry): entry is Record<string, unknown> => Boolean(entry));
  const publicProfile = entries.find((entry) => normalize(stringValue(entry.text) ?? "") === "my account");
  const profileHref = stringValue(publicProfile?.href);
  if (!profileHref) return null;
  try {
    const profile = new URL(profileHref, base);
    const sameHost = profile.hostname.replace(/^www\./i, "").toLowerCase() === "startup-fixture-a.example";
    const segments = profile.pathname.split("/").filter(Boolean);
    if (!sameHost || profile.protocol !== "https:" || segments.length !== 1 || profile.search || profile.hash) return null;
    if (["auth", "basic", "investor", "user", "account", "settings"].includes(segments[0].toLowerCase())) return null;

    const manageAccount = entries.find((entry) => {
      if (normalize(stringValue(entry.text) ?? "") !== "manage account") return false;
      const href = stringValue(entry.href);
      if (!href) return false;
      try {
        const editor = new URL(href, base);
        return editor.origin === profile.origin && editor.pathname === profile.pathname && !editor.search && editor.hash === "#edit-user-modal";
      } catch {
        return false;
      }
    });
    return manageAccount ? { profileUrl: profile.toString(), navigationText: "Manage Account" } : null;
  } catch {
    return null;
  }
}

function photoportalaProfileEditUrl(
  registrationMap: Record<string, unknown> | null,
  navigationInput: unknown,
  authenticatedUrl: string
) {
  const registrationUrl = stringValue(registrationMap?.registrationUrl);
  const fields = record(registrationMap?.fields);
  if (
    !registrationUrl ||
    record(fields?.email)?.source !== "detected" ||
    record(fields?.email)?.selector !== "input[name='email']" ||
    record(fields?.password)?.source !== "detected" ||
    record(fields?.password)?.selector !== "input[name='password']" ||
    !Array.isArray(navigationInput)
  ) return null;

  try {
    const registration = new URL(registrationUrl);
    const authenticated = new URL(authenticatedUrl);
    const normalizeHost = (value: string) => value.replace(/^www\./i, "").toLowerCase();
    if (
      registration.protocol !== "https:" ||
      authenticated.protocol !== "https:" ||
      normalizeHost(registration.hostname) !== "photo-fixture-a.example" ||
      normalizeHost(authenticated.hostname) !== "photo-fixture-a.example" ||
      registration.pathname !== "/basic/signup"
    ) return null;

    for (const rawEntry of navigationInput) {
      const entry = record(rawEntry);
      if (normalize(stringValue(entry?.text) ?? "") !== "設定") continue;
      const href = stringValue(entry?.href);
      if (!href) continue;
      const edit = new URL(href, authenticated);
      if (
        edit.protocol === "https:" &&
        normalizeHost(edit.hostname) === "photo-fixture-a.example" &&
        edit.pathname === "/mypage/edit" &&
        !edit.search &&
        !edit.hash
      ) return edit.toString();
    }
    return null;
  } catch {
    return null;
  }
}

function exactCommentsAProfileSettingsMappingUrl(
  registrationMap: Record<string, unknown> | null,
  authenticatedUrl: string
) {
  const fields = record(registrationMap?.fields);
  const submit = record(registrationMap?.submit);
  const contract = record(registrationMap?.genericExactRegistration);
  if (
    registrationMap?.mode !== "registration" ||
    stringValue(registrationMap?.registrationUrl) !== "https://comments-fixture-a.example/profile/signup/" ||
    record(fields?.username)?.source !== "detected" ||
    record(fields?.username)?.selector !== "input[name='display_name']" ||
    record(fields?.email)?.source !== "detected" ||
    record(fields?.email)?.selector !== "input[name='email']" ||
    record(fields?.password)?.source !== "detected" ||
    record(fields?.password)?.selector !== "input[name='password']" ||
    submit?.selector !== "#signup-button" ||
    contract?.kind !== "generic_exact_registration_token_captcha_v2" ||
    contract?.registrationUrl !== "https://comments-fixture-a.example/profile/signup/" ||
    contract?.formSelector !== "form#login-form" ||
    contract?.submitSelector !== "#signup-button"
  ) return null;

  try {
    const authenticated = new URL(authenticatedUrl);
    if (
      authenticated.protocol !== "https:" ||
      authenticated.hostname.toLowerCase() !== "comments-fixture-a.example" ||
      effectivePort(authenticated) !== "443" ||
      authenticated.username ||
      authenticated.password
    ) return null;
    return "https://comments-fixture-a.example/home/settings/profile/";
  } catch {
    return null;
  }
}

function firstSafeNavigation(input: unknown): string | null {
  if (!Array.isArray(input)) return null;
  for (const item of input) {
    const text = stringValue(record(item)?.text);
    if (text && SAFE_NAVIGATION_TEXT.has(normalize(text))) return text;
  }
  return null;
}

function safeSameSiteMappingSourceUrl(input: unknown, authenticatedUrl: string) {
  const raw = stringValue(input);
  if (!raw) return null;
  try {
    const base = new URL(authenticatedUrl);
    const url = new URL(raw, base);
    const sameHost = url.hostname === base.hostname || url.hostname.endsWith(`.${base.hostname}`) || base.hostname.endsWith(`.${url.hostname}`);
    if (!["http:", "https:"].includes(url.protocol) || !sameHost) return null;
    if (/logout|delete|remove|unsubscribe|oauth|authorize/i.test(`${url.pathname}${url.search}`)) return null;
    return url.toString();
  } catch {
    return null;
  }
}

function firstSafeNavigationUrl(input: unknown, authenticatedUrl: string) {
  if (!Array.isArray(input)) return null;
  let base: URL;
  try {
    base = new URL(authenticatedUrl);
  } catch {
    return null;
  }
  for (const item of input) {
    const entry = record(item);
    const text = stringValue(entry?.text);
    const href = stringValue(entry?.href);
    if (!text || !href || !SAFE_NAVIGATION_TEXT.has(normalize(text))) continue;
    try {
      const url = new URL(href, base);
      const sameHost = url.hostname === base.hostname || url.hostname.endsWith(`.${base.hostname}`) || base.hostname.endsWith(`.${url.hostname}`);
      if (!["http:", "https:"].includes(url.protocol) || !sameHost) continue;
      if (/logout|delete|remove|unsubscribe|oauth|authorize/i.test(`${url.pathname}${url.search}`)) continue;
      return url.toString();
    } catch {
      // Ignore malformed observed navigation entries.
    }
  }
  return null;
}

function firstObservedOwnProfileUrl(input: unknown, assignedUsername: string | null, authenticatedUrl: string) {
  if (!assignedUsername || !Array.isArray(input)) return null;
  let base: URL;
  try {
    base = new URL(authenticatedUrl);
  } catch {
    return null;
  }
  const normalizedUsername = assignedUsername.toLowerCase();
  for (const item of input) {
    const href = stringValue(record(item)?.href);
    if (!href) continue;
    try {
      const url = new URL(href, base);
      const sameHost = url.hostname === base.hostname || url.hostname.endsWith(`.${base.hostname}`) || base.hostname.endsWith(`.${url.hostname}`);
      const segments = url.pathname.split("/").map((segment) => decodeURIComponent(segment).toLowerCase()).filter(Boolean);
      // Relative `#` controls on an already-open profile resolve to the same
      // user path. They are UI actions, not evidence of a profile destination.
      if (["http:", "https:"].includes(url.protocol) && sameHost && !url.href.includes("#") && segments.includes(normalizedUsername)) return url.toString();
    } catch {
      // Ignore malformed historical navigation entries.
    }
  }
  return null;
}

function firstObservedProfileSettingsUrl(input: unknown, authenticatedUrl: string, assignedUsername: string | null) {
  if (!Array.isArray(input)) return null;
  let base: URL;
  try {
    base = new URL(authenticatedUrl);
  } catch {
    return null;
  }
  for (const item of input) {
    const href = stringValue(record(item)?.href);
    if (!href) continue;
    try {
      const url = new URL(href, base);
      const sameHost = url.hostname === base.hostname || url.hostname.endsWith(`.${base.hostname}`) || base.hostname.endsWith(`.${url.hostname}`);
      const segments = url.pathname.split("/").map((segment) => decodeURIComponent(segment).toLowerCase()).filter(Boolean);
      const exactOwnBasicSettings = Boolean(
        assignedUsername &&
        segments.length === 3 &&
        segments[0] === "u" &&
        segments[1] === assignedUsername.toLowerCase() &&
        segments[2] === "edit" &&
        url.searchParams.get("section")?.toLowerCase() === "basic" &&
        [...url.searchParams.keys()].length === 1
      );
      const safeProfileSettingsPath = /\/(?:settings?|account)\/(?:profile(?:-setting)?|personal|contact|about)(?:\/|$)/i.test(url.pathname);
      const phpBb2EditProfile = /\/profile\.php$/i.test(url.pathname) && url.searchParams.get("mode")?.toLowerCase() === "editprofile";
      if (["http:", "https:"].includes(url.protocol) && sameHost && (exactOwnBasicSettings || (safeProfileSettingsPath && !url.search) || phpBb2EditProfile)) {
        if (phpBb2EditProfile) url.searchParams.delete("sid");
        return url.toString();
      }
    } catch {
      // Ignore malformed observed navigation entries.
    }
  }
  return null;
}

function phpBb2EditProfileUrl(registrationMap: Record<string, unknown> | null) {
  const registrationUrl = stringValue(registrationMap?.registrationUrl);
  const fields = record(registrationMap?.fields);
  const link = record(fields?.link);
  const entries = Array.isArray(registrationMap?.discoveredEntryLinks) ? registrationMap.discoveredEntryLinks : [];
  if (!registrationUrl || link?.source !== "detected" || link?.selector !== "input[name='website']") return null;
  try {
    const registration = new URL(registrationUrl);
    if (!registration.pathname.toLowerCase().endsWith("/profile.php") || registration.searchParams.get("mode") !== "register") return null;
    const hasPublicProfile = entries.some((entry) => {
      const href = stringValue(record(entry)?.url);
      if (!href) return false;
      try {
        const profile = new URL(href, registration);
        return (
          profile.hostname === registration.hostname &&
          profile.pathname === registration.pathname &&
          profile.searchParams.get("mode") === "viewprofile" &&
          /^\d+$/.test(profile.searchParams.get("u") ?? "")
        );
      } catch {
        return false;
      }
    });
    if (!hasPublicProfile) return null;
    registration.search = "";
    registration.searchParams.set("mode", "editprofile");
    return registration.toString();
  } catch {
    return null;
  }
}

export function dleOwnProfileUrl(registrationMap: Record<string, unknown> | null, assignedUsername: string | null) {
  const registrationUrl = stringValue(registrationMap?.registrationUrl);
  const fields = record(registrationMap?.fields);
  const submit = record(registrationMap?.submit);
  const entries = Array.isArray(registrationMap?.discoveredEntryLinks) ? registrationMap.discoveredEntryLinks : [];
  if (
    !registrationUrl ||
    !assignedUsername ||
    record(fields?.email)?.source !== "detected" ||
    record(fields?.email)?.selector !== "input[name='email']" ||
    record(fields?.password)?.source !== "detected" ||
    record(fields?.password)?.selector !== "input[name='password1']" ||
    record(fields?.passwordConfirmation)?.source !== "detected" ||
    record(fields?.passwordConfirmation)?.selector !== "input[name='password2']" ||
    record(fields?.username)?.source !== "detected" ||
    record(fields?.username)?.selector !== "input[name='name']" ||
    !["button[name='submit']", "input[name='submit']"].includes(stringValue(submit?.selector) ?? "")
  ) return null;
  const evidence = Array.isArray(submit?.evidence) ? submit.evidence.map(stringValue) : [];
  if (!evidence.includes("form id=registration") || !evidence.includes("form name=registration")) return null;

  try {
    const registration = new URL(registrationUrl);
    if (registration.pathname.replace(/\/+$/, "").toLowerCase() !== "/index.php" || registration.searchParams.get("do") !== "register") return null;
    let derivedProfilePath: string | null = null;
    for (const entry of entries) {
      const item = record(entry);
      if (stringValue(item?.evidence) !== "linkbuilding_workbook_public_example") continue;
      const href = stringValue(item?.url);
      if (!href) continue;
      try {
        const profile = new URL(href, registration);
        if (/\/user\/[^/]+\/?$/i.test(profile.pathname)) {
          derivedProfilePath = `/user/${encodeURIComponent(assignedUsername)}/`;
          break;
        }
        if (profile.pathname.toLowerCase().endsWith("/index.php") && profile.searchParams.get("subaction") === "userinfo" && Boolean(profile.searchParams.get("user"))) {
          const ownProfile = new URL("/index.php", registration);
          ownProfile.searchParams.set("subaction", "userinfo");
          ownProfile.searchParams.set("user", assignedUsername);
          return ownProfile.toString();
        }
      } catch {
        // Ignore malformed workbook evidence.
      }
    }
    return derivedProfilePath ? new URL(derivedProfilePath, registration).toString() : null;
  } catch {
    return null;
  }
}

function readBlogComposerUrl(
  registrationMap: Record<string, unknown> | null,
  authenticatedUrl: string,
  allowCrossSiteFamilyFallback: boolean
) {
  const entries = Array.isArray(registrationMap?.discoveredEntryLinks) ? registrationMap.discoveredEntryLinks : [];
  try {
    const authenticated = new URL(authenticatedUrl);
    const registration = new URL(stringValue(registrationMap?.registrationUrl) ?? "", authenticated);
    const fields = record(registrationMap?.fields);
    const email = record(fields?.email);
    const password = record(fields?.password);
    const exactRegistrationContract =
      registration.hostname === authenticated.hostname &&
      /^\/register\/?$/i.test(registration.pathname) &&
      email?.source === "detected" &&
      password?.source === "detected" &&
      Boolean(stringValue(email?.selector)) &&
      Boolean(stringValue(password?.selector));
    const hasSameSitePublicExample = entries.some((entry) => {
      const href = stringValue(record(entry)?.url);
      if (!href) return false;
      try {
        const example = new URL(href, authenticated);
        return example.hostname === authenticated.hostname && /^\/read-blog\//i.test(example.pathname);
      } catch {
        return false;
      }
    });
    const hasReadBlogFamilyExample = entries.some((entry) => {
      const href = stringValue(record(entry)?.url);
      if (!href) return false;
      try {
        return /^\/read-blog\//i.test(new URL(href, authenticated).pathname);
      } catch {
        return false;
      }
    });
    // A public example from this exact site is direct evidence that its blog
    // surface exists, so it outranks a generic timeline composer observed on
    // the landing page. A sibling-domain family example remains a weaker
    // fallback and must not displace an already observed local composer.
    return hasSameSitePublicExample || (allowCrossSiteFamilyFallback && exactRegistrationContract && hasReadBlogFamilyExample)
      ? new URL("/create-blog", authenticated).toString()
      : null;
  } catch {
    return null;
  }
}

function normalize(value: string) {
  return value.replace(/\s+/g, " ").trim().toLowerCase();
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

function hasObservedContentComposer(input: unknown) {
  if (!Array.isArray(input)) return false;
  return input.some((entry) => {
    const field = record(entry);
    const tag = stringValue(field?.tag)?.toLowerCase();
    const name = stringValue(field?.name)?.toLowerCase();
    const placeholder = stringValue(field?.placeholder)?.toLowerCase();
    return Boolean(
      tag &&
      ["div", "textarea"].includes(tag) &&
      (name === "posttext" || (placeholder && /what(?:'|’)?s on your mind|what(?:'|’)?s going on|write a post|share (?:an update|something)/i.test(placeholder)))
    );
  });
}

function record(input: unknown): Record<string, unknown> | null {
  return input && typeof input === "object" && !Array.isArray(input) ? input as Record<string, unknown> : null;
}

function stringValue(input: unknown): string | null {
  return typeof input === "string" && input.trim() ? input.trim() : null;
}
