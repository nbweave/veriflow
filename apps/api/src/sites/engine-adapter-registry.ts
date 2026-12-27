import { inspectPublicSurfaceForCensus } from "./public-surface-census";

const ENGINE_ALIASES: Record<string, string> = {
  dle: "datalife_engine",
  datalife: "datalife_engine",
  datalife_engine: "datalife_engine",
  commentsa: "commentsa",
  generic: "generic",
  generic_comments: "generic_comments",
  phpbb: "phpbb",
  phpbb2: "phpbb2",
  universal_comments: "generic_comments",
  wordpress_comments: "wordpress"
};

/**
 * Keep persisted engine identities stable across discovery, admission and
 * adapter selection. Human-facing labels belong in the UI, not routing data.
 */
export function canonicalEngineId(input: string | null | undefined): string | null {
  const value = input?.trim().toLowerCase();
  if (!value || value === "unknown") return null;
  const normalized = value.replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
  return ENGINE_ALIASES[normalized] ?? normalized;
}

export function detectCanonicalEngine(
  url: string,
  html: string,
  options: { hasGenericInteraction?: boolean } = {}
): string {
  const census = inspectPublicSurfaceForCensus(url, html);
  if (census.family !== "unknown") return census.family;

  const lowerUrl = url.toLowerCase();
  const lowerHtml = html.toLowerCase();
  if (/viewtopic\.php|phpbb|class=["'][^"']*phpbb/.test(lowerUrl) || lowerHtml.includes("phpbb")) return "phpbb";
  if (lowerHtml.includes("vbulletin")) return "vbulletin";
  if (lowerHtml.includes("xenforo") || lowerHtml.includes("data-template=\"forum_view\"")) return "xenforo";
  if (lowerHtml.includes("discourse") || lowerHtml.includes("data-discourse-setup")) return "discourse";
  if (
    /(?:src|href)=["'][^"']*(?:\/assets\/nodebb\.min\.js|\/plugins\/nodebb-plugin-)/i.test(html) ||
    (/id=["']ajaxify-data["']/i.test(html) && /["']template["']\s*:\s*\{\s*["']name["']\s*:\s*["'](?:register|account\/profile)["']/i.test(html))
  ) return "nodebb";
  if (lowerHtml.includes("wp-comments") || lowerHtml.includes("commentform") || lowerHtml.includes("wordpress")) return "wordpress";
  if (lowerHtml.includes("commentsa_thread") || lowerHtml.includes("comments-fixture-a.example/embed/comments")) return "commentsa";
  return options.hasGenericInteraction ? "generic_comments" : "unknown";
}
