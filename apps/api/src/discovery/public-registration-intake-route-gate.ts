/**
 * The public-registration expansion is intentionally narrower than ordinary
 * discovery.  Search engines often return a forum topic or an article which
 * merely mentions registration.  Those URLs are not useful intake seeds and
 * must never become SiteIntakeCandidates.
 *
 * This is URL-only classification.  It does not fetch a page, infer a form,
 * or make any account/CAPTCHA/placement decision.
 */

export const PUBLIC_REGISTRATION_INTAKE_ROUTE_GATE_STAGE = "public_registration_route_gate";

export type PublicRegistrationIntakeRouteGateReason =
  | "public_registration_invalid_route_url"
  | "public_registration_profile_first_route"
  | "public_registration_content_route"
  | "public_registration_missing_exact_route_signature";

export type PublicRegistrationIntakeRouteSignature =
  | "path_register"
  | "path_signup"
  | "register_php"
  | "wp_signup_php"
  | "wp_login_action_register"
  | "phpbb_mode_register"
  | "mybb_action_register"
  | "discuz_mod_register"
  | "front_controller_action_register"
  | "front_controller_do_register";

export type PublicRegistrationIntakeRouteGate =
  | {
    accepted: true;
    reason: null;
    signature: PublicRegistrationIntakeRouteSignature;
  }
  | {
    accepted: false;
    reason: PublicRegistrationIntakeRouteGateReason;
    signature: null;
  };

/**
 * Returns an admission decision for a search result used by the automatic
 * public-registration expansion.  General discovery remains deliberately
 * unaffected and may still use broad content/page routes.
 */
export function gatePublicRegistrationIntakeRoute(rawUrl: string): PublicRegistrationIntakeRouteGate {
  const url = parsePublicHttpUrl(rawUrl);
  if (!url) return rejected("public_registration_invalid_route_url");

  if (isProfileFirstRoute(url)) return rejected("public_registration_profile_first_route");
  if (isContentRoute(url)) return rejected("public_registration_content_route");

  const signature = exactRegistrationSignature(url);
  return signature
    ? { accepted: true, reason: null, signature }
    : rejected("public_registration_missing_exact_route_signature");
}

function rejected(reason: PublicRegistrationIntakeRouteGateReason): PublicRegistrationIntakeRouteGate {
  return { accepted: false, reason, signature: null };
}

function exactRegistrationSignature(url: URL): PublicRegistrationIntakeRouteSignature | null {
  const path = decodedPath(url);
  const filename = path.split("/").pop() ?? "";

  // Keep direct registration routes from the generic platform families. A
  // nested route such as /account/register is still exact; /blog/register
  // has already been rejected as content above.
  if (/(?:^|\/)register\/?$/i.test(path)) return "path_register";
  if (/(?:^|\/)signup\/?$/i.test(path)) return "path_signup";
  if (filename === "register.php") return "register_php";
  if (filename === "wp-signup.php") return "wp_signup_php";
  if (filename === "wp-login.php" && queryValue(url, "action") === "register") return "wp_login_action_register";

  // Existing engine contracts use these non-obvious paths. They are kept as
  // exact exceptions instead of broadening the route matcher.
  if (["ucp.php", "profile.php"].includes(filename) && queryValue(url, "mode") === "register") {
    return "phpbb_mode_register";
  }
  if (filename === "member.php" && queryValue(url, "action") === "register") return "mybb_action_register";
  if (filename === "member.php" && queryValue(url, "mod") === "register") return "discuz_mod_register";
  // Several forum/CMS families use a front-controller query rather than a
  // dedicated path.  Content and profile routes were rejected above, so the
  // exact action/do=register signature is safe to keep without guessing a
  // product name from an arbitrary filename.
  if (queryValue(url, "action") === "register") return "front_controller_action_register";
  if (queryValue(url, "do") === "register") return "front_controller_do_register";

  return null;
}

function isProfileFirstRoute(url: URL) {
  const path = decodedPath(url);
  const segments = path.split("/").filter(Boolean);
  const first = segments[0] ?? "";
  const second = segments[1] ?? "";

  // /users/alice, /u/alice and their common forum equivalents are public
  // profiles, not account-entry routes.  Direct nested /user/register and
  // /members/register remain valid direct signatures.
  if (["u", "users", "user", "member", "members", "profile", "profiles", "people"].includes(first)) {
    if (second && !["register", "signup"].includes(second)) return true;
  }
  if (["memberlist.php", "home.php", "profile.php"].includes(segments.at(-1) ?? "")) {
    const mode = queryValue(url, "mode");
    const mod = queryValue(url, "mod");
    if (mode === "viewprofile" || mod === "space" || hasQueryKey(url, "u") || hasQueryKey(url, "uid")) return true;
  }
  return ["profile", "user", "username", "member", "member_id", "uid", "u"].some((key) => hasQueryKey(url, key));
}

function isContentRoute(url: URL) {
  const path = decodedPath(url);
  if (["s", "search", "q", "query"].some((key) => hasQueryKey(url, key))) return true;
  if (hasQueryKey(url, "feed") || ["rss", "atom"].includes(queryValue(url, "format") ?? "")) return true;
  if (/\/(?:feed|feeds|rss|atom)\/?$/i.test(path)) return true;
  if (/^\/\d{4}\/\d{1,2}(?:\/\d{1,2})?(?:\/|$)/.test(path)) return true;
  if (/(?:^|\/)(?:t|topic|topics|thread|threads|discussion|discussions|showthread|viewtopic|forumdisplay|showforum)(?:[\/._-]|$)/i.test(path)) return true;
  if (/(?:^|\/)(?:article|articles|blog|blogs|post|posts|story|stories|news|docs|doc|documentation|download|downloads|template|templates|module|modules|product|products|checkout)(?:[\/._-]|$)/i.test(path)) return true;
  return ["p", "page_id", "attachment_id", "article", "post", "topic", "thread", "forum", "board"].some((key) => hasQueryKey(url, key));
}

function parsePublicHttpUrl(input: string) {
  try {
    const url = new URL(input);
    if (!["http:", "https:"].includes(url.protocol) || !url.hostname || url.username || url.password) return null;
    return url;
  } catch {
    return null;
  }
}

function decodedPath(url: URL) {
  try {
    return decodeURIComponent(url.pathname).toLowerCase();
  } catch {
    return url.pathname.toLowerCase();
  }
}

function queryValue(url: URL, name: string) {
  const value = [...url.searchParams.entries()].find(([key]) => key.toLowerCase() === name)?.[1];
  return value?.trim().toLowerCase() ?? null;
}

function hasQueryKey(url: URL, name: string) {
  return [...url.searchParams.keys()].some((key) => key.toLowerCase() === name);
}
