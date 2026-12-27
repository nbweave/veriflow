export type PublicSurfaceFamily =
  | "wowonder"
  | "wordpress_bbpress"
  | "wordpress_buddypress"
  | "wordpress"
  | "datalife_engine"
  | "ossn"
  | "oxwall"
  | "socialengine"
  | "phpbb"
  | "phpbb2"
  | "vbulletin"
  | "mybb"
  | "discuz"
  | "xenforo"
  | "discourse"
  | "smf"
  | "elgg"
  | "humhub"
  | "moodle"
  | "instructure_canvas"
  | "drupal"
  | "joomla"
  | "ghost"
  | "blogger"
  | "mediawiki"
  | "ning"
  | "unknown";

export type PublicSurfaceRouteClass =
  | "read_blog"
  | "phpbb_profile"
  | "phpbb2_profile"
  | "vbulletin_profile"
  | "mybb_profile"
  | "discuz_profile"
  | "xenforo_profile"
  | "discourse_profile"
  | "bbpress_profile"
  | "members_profile"
  | "user_profile"
  | "profile_slug"
  | "author_profile"
  | "blog_content"
  | "forum_content"
  | "root"
  | "other";

export interface PublicSurfaceCensusEvidence {
  version: 1;
  family: PublicSurfaceFamily;
  routeClass: PublicSurfaceRouteClass;
  confidence: number;
  fingerprint: string;
  signals: string[];
  trust: "census_only_not_execution_evidence";
}

type FamilyRule = {
  family: Exclude<PublicSurfaceFamily, "unknown">;
  markers: Array<{ pattern: RegExp; signal: string }>;
  minimumMatches: number;
};

const FAMILY_RULES: FamilyRule[] = [
  rule("wowonder", [
    [/\bpublisher-box-focus\b/i, "dom:publisher-box-focus"],
    [/\bWoWonder\b|\/themes\/wowonder\//i, "asset:wowonder"]
  ]),
  rule("wordpress_buddypress", [
    [/\bbuddypress\b|\/buddypress\//i, "asset:buddypress"],
    [/\/wp-(?:content|includes)\//i, "asset:wordpress"]
  ], 2),
  rule("wordpress_bbpress", [
    [/\bbbpress\b|\/bbpress\//i, "asset:bbpress"],
    [/\/wp-(?:content|includes)\//i, "asset:wordpress"]
  ], 2),
  rule("datalife_engine", [
    [/\bDataLife Engine\b|\bdle-content\b|\/engine\/classes\/js\/dle_/i, "asset:datalife-engine"]
  ]),
  rule("ossn", [
    [/\bopensource-socialnetwork\b|\bossn-[a-z0-9_-]+\b|\/vendor\/ossn\//i, "asset:ossn"]
  ]),
  rule("oxwall", [
    [/\bow_static\b|\bow_site_panel\b|\/ow_static\//i, "asset:oxwall"]
  ]),
  rule("socialengine", [
    [/\/application\/modules\/(?:Core|User|Activity)\//i, "asset:socialengine-module"],
    [/\bhecore\b|\bSocialEngine\b/i, "asset:socialengine"]
  ]),
  rule("discourse", [
    [/\bdata-discourse\b|\/assets\/discourse-|\bDiscourse\.URL\b/i, "asset:discourse"]
  ]),
  rule("xenforo", [
    [/\bdata-xf-[a-z-]+\b|\/js\/xf\/|\bXenForo\b/i, "asset:xenforo"]
  ]),
  rule("discuz", [
    [/\bDiscuz!|(?:home|forum)\.php\?mod=/i, "asset:discuz"]
  ]),
  rule("phpbb", [
    [/\bphpBB\b|\/styles\/(?:prosilver|subsilver)|\bmemberlist\.php\?mode=/i, "asset:phpbb"]
  ]),
  rule("vbulletin", [
    [/\bvBulletin\b|\/clientscript\/vbulletin_/i, "asset:vbulletin"]
  ]),
  rule("mybb", [
    [/\bMyBB\b|\/jscripts\/(?:general|thread)\.js/i, "asset:mybb"]
  ]),
  rule("smf", [
    [/\bSimple Machines Forum\b|\bsmf_(?:theme_url|default_theme_url|images_url)\b/i, "asset:smf"]
  ]),
  rule("humhub", [
    [/\bHumHub\b|\bdata-ui-widget=["']humhub\./i, "asset:humhub"]
  ]),
  rule("elgg", [
    [/\bElgg\b|\belgg-[a-z0-9_-]+\b|\/mod\/profile\//i, "asset:elgg"]
  ]),
  rule("instructure_canvas", [
    [/\bInstructure\b|\/eportfolios\/|\bENV\.current_user_id\b/i, "asset:instructure-canvas"]
  ]),
  rule("moodle", [
    [/\bM\.cfg\b|\/theme\/yui_combo\.php|\bMoodle\b/i, "asset:moodle"]
  ]),
  rule("drupal", [
    [/\bdrupalSettings\b|\/sites\/(?:default|all)\/(?:files|modules|themes)\//i, "asset:drupal"]
  ]),
  rule("joomla", [
    [/<meta[^>]+name=["']generator["'][^>]+content=["'][^"']*Joomla/i, "generator:joomla"],
    [/\/media\/system\/js\/(?:core|caption|mootools)/i, "asset:joomla"]
  ]),
  rule("ghost", [
    [/<meta[^>]+name=["']generator["'][^>]+content=["'][^"']*Ghost/i, "generator:ghost"]
  ]),
  rule("mediawiki", [
    [/<meta[^>]+name=["']generator["'][^>]+content=["'][^"']*MediaWiki/i, "generator:mediawiki"],
    [/\bmw\.config\.set\b|\/w\/load\.php/i, "asset:mediawiki"]
  ]),
  rule("ning", [
    [/\bning-bar\b|\bning\.com\/xn_resources\b|\bxn_context\b/i, "asset:ning"]
  ]),
  rule("blogger", [
    [/<meta[^>]+name=["']generator["'][^>]+content=["'][^"']*Blogger/i, "generator:blogger"],
    [/\bblogger\.com\/static\b/i, "asset:blogger"]
  ]),
  rule("wordpress", [
    [/<meta[^>]+name=["']generator["'][^>]+content=["'][^"']*WordPress/i, "generator:wordpress"],
    [/\/wp-(?:content|includes)\//i, "asset:wordpress"]
  ])
];

export function inspectPublicSurfaceForCensus(rawUrl: string, html = ""): PublicSurfaceCensusEvidence {
  const route = classifyRoute(rawUrl);
  const matched = FAMILY_RULES
    .map((candidate) => ({
      family: candidate.family,
      signals: candidate.markers.filter((marker) => marker.pattern.test(html)).map((marker) => marker.signal)
    }))
    .find((candidate, index) => candidate.signals.length >= FAMILY_RULES[index].minimumMatches);
  const routeFamily = platformFamilyFromRoute(route);
  const family = matched?.family ?? routeFamily ?? "unknown";
  const agreesWithRoute = Boolean(matched && routeFamily && compatibleFamilies(matched.family, routeFamily));
  const confidence = matched
    ? agreesWithRoute ? 0.98 : matched.signals.length > 1 ? 0.94 : 0.9
    : routeFamily ? 0.78
    : route === "other" || route === "root" ? 0.1 : 0.42;
  const signals = [
    ...(route !== "other" ? [`route:${route}`] : []),
    ...(matched?.signals ?? [])
  ].slice(0, 6);

  return {
    version: 1,
    family,
    routeClass: route,
    confidence,
    fingerprint: `public_surface_census:v1:${family}:${route}`,
    signals,
    trust: "census_only_not_execution_evidence"
  };
}

function classifyRoute(rawUrl: string): PublicSurfaceRouteClass {
  try {
    const url = new URL(rawUrl);
    const path = url.pathname.toLowerCase().replace(/\/+$/, "") || "/";
    const mode = url.searchParams.get("mode")?.toLowerCase();
    const action = url.searchParams.get("action")?.toLowerCase();
    const mod = url.searchParams.get("mod")?.toLowerCase();
    if (/\/read-blog\//.test(path)) return "read_blog";
    if (path.endsWith("/memberlist.php") && mode === "viewprofile") return "phpbb_profile";
    if (path.endsWith("/profile.php") && mode === "viewprofile") return "phpbb2_profile";
    if (path.endsWith("/member.php") && (url.searchParams.has("u") || url.searchParams.has("userid"))) return "vbulletin_profile";
    if (path.endsWith("/member.php") && (action === "profile" || url.searchParams.has("uid"))) return "mybb_profile";
    if (path.endsWith("/home.php") && mod === "space") return "discuz_profile";
    if (/\/members\/[^/]+\.\d+$/.test(path)) return "xenforo_profile";
    if (/\/u\/[^/]+\/summary$/.test(path)) return "discourse_profile";
    if (/\/forums\/users\/[^/]+/.test(path)) return "bbpress_profile";
    if (/\/members\/[^/]+/.test(path)) return "members_profile";
    if (/\/users?\/[^/]+/.test(path)) return "user_profile";
    if (/\/profile\/[^/]+/.test(path)) return "profile_slug";
    if (/\/author\/[^/]+/.test(path)) return "author_profile";
    if (/\/(?:blog|blogs)\/[^/]+/.test(path)) return "blog_content";
    if (/\/(?:forum|forums|topic|threads?|discussion)\//.test(path)) return "forum_content";
    if (path === "/") return "root";
    return "other";
  } catch {
    return "other";
  }
}

function platformFamilyFromRoute(route: PublicSurfaceRouteClass): PublicSurfaceFamily | null {
  if (route === "read_blog") return "wowonder";
  if (route === "phpbb_profile") return "phpbb";
  if (route === "phpbb2_profile") return "phpbb2";
  if (route === "vbulletin_profile") return "vbulletin";
  if (route === "mybb_profile") return "mybb";
  if (route === "discuz_profile") return "discuz";
  if (route === "xenforo_profile") return "xenforo";
  if (route === "discourse_profile") return "discourse";
  if (route === "bbpress_profile") return "wordpress_bbpress";
  return null;
}

function compatibleFamilies(left: PublicSurfaceFamily, right: PublicSurfaceFamily) {
  if (left === right) return true;
  return (left === "wordpress" && right.startsWith("wordpress_")) ||
    (right === "wordpress" && left.startsWith("wordpress_"));
}

function rule(family: FamilyRule["family"], markerEntries: Array<[RegExp, string]>, minimumMatches = 1): FamilyRule {
  return { family, markers: markerEntries.map(([pattern, signal]) => ({ pattern, signal })), minimumMatches };
}
