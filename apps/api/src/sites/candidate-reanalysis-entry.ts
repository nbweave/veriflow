/**
 * Selects a deterministic read-only registration entry for browser
 * re-analysis. The fallbacks are deliberately narrow: the current candidate
 * must already contain the exact family evidence captured during intake.
 */
export function selectCandidateReanalysisEntryUrl(input: {
  url: string;
  draftSchema: unknown;
  analysis?: unknown;
}) {
  const mybbRegistrationEntry = exactObservedMybbRegistrationEntry(input);
  if (mybbRegistrationEntry) return mybbRegistrationEntry;

  const schema = record(input.draftSchema);
  const recipe = record(schema?.placementRecipe);
  if (recipe?.fingerprint !== "read_blog_family:content") return input.url;

  let site: URL;
  try {
    site = new URL(input.url);
  } catch {
    return input.url;
  }
  if (!isHttp(site)) return input.url;

  const hasSameSitePublicExample = stringArray(recipe.publicUrlExamples).some((value) => {
    try {
      const example = new URL(value);
      return isHttp(example) && sameHost(site.hostname, example.hostname) && /^\/read-blog\//i.test(example.pathname);
    } catch {
      return false;
    }
  });
  if (!hasSameSitePublicExample) return input.url;

  const hasExactRegisterRoute = stringArray(recipe.registrationUrls).some((value) => {
    if (value !== "/register" && value !== "/register/") return false;
    try {
      const registration = new URL(value, site);
      return sameHost(site.hostname, registration.hostname) && /^\/register\/?$/i.test(registration.pathname) && !registration.search && !registration.hash;
    } catch {
      return false;
    }
  });
  return hasExactRegisterRoute ? new URL("/register", site).toString() : input.url;
}

/**
 * Old MyBB candidates were stored at a public member/profile page while the
 * historical registrationMap retained only bare member.php. Do not turn that
 * filename into a route by guessing. Re-analysis may use action=register only
 * when the prior GET evidence already contains that exact same-origin URL and
 * analysis explicitly identified the MyBB family.
 */
function exactObservedMybbRegistrationEntry(input: { url: string; analysis?: unknown }) {
  const analysis = record(input.analysis);
  const registrationMap = record(analysis?.registrationMap);
  if (!analysis || !registrationMap || !hasExplicitMybbEvidence(analysis, registrationMap)) return null;
  const historicalRegistrationUrl = stringValue(registrationMap.registrationUrl);
  if (!historicalRegistrationUrl) return null;

  let candidate: URL;
  let historical: URL;
  try {
    candidate = new URL(input.url);
    historical = new URL(historicalRegistrationUrl);
  } catch {
    return null;
  }
  if (
    candidate.protocol !== "https:" ||
    historical.protocol !== "https:" ||
    candidate.origin !== historical.origin ||
    historical.username ||
    historical.password ||
    historical.search ||
    historical.hash ||
    !historical.pathname.toLowerCase().endsWith("/member.php")
  ) return null;

  for (const entry of arrayValue(registrationMap.discoveredEntryLinks).map(record)) {
    const rawUrl = stringValue(entry?.url);
    if (!rawUrl) continue;
    try {
      const observed = new URL(rawUrl);
      if (
        observed.protocol !== "https:" ||
        observed.origin !== historical.origin ||
        observed.username ||
        observed.password ||
        observed.hash ||
        observed.pathname !== historical.pathname ||
        !hasOnlyMybbRegisterAction(observed)
      ) continue;
      return observed.toString();
    } catch {
      // Ignore malformed historical entries; fall back to the current URL.
    }
  }
  return null;
}

function hasExplicitMybbEvidence(analysis: Record<string, unknown>, registrationMap: Record<string, unknown>) {
  const admission = record(analysis.admission);
  return [analysis.engine, analysis.family, admission?.engine, registrationMap.engine]
    .map(stringValue)
    .some((value) => value?.toLowerCase() === "mybb");
}

function hasOnlyMybbRegisterAction(url: URL) {
  const entries = [...url.searchParams.entries()];
  return entries.length === 1 && entries[0]![0].toLowerCase() === "action" && entries[0]![1].toLowerCase() === "register";
}

function sameHost(left: string, right: string) {
  return left.toLowerCase().replace(/^www\./, "") === right.toLowerCase().replace(/^www\./, "");
}

function isHttp(url: URL) {
  return url.protocol === "http:" || url.protocol === "https:";
}

function record(input: unknown): Record<string, unknown> | null {
  return input && typeof input === "object" && !Array.isArray(input) ? input as Record<string, unknown> : null;
}

function stringArray(input: unknown) {
  return Array.isArray(input) ? input.filter((value): value is string => typeof value === "string" && Boolean(value.trim())) : [];
}

function stringValue(input: unknown) {
  return typeof input === "string" && input.trim() ? input.trim() : null;
}

function arrayValue(input: unknown): unknown[] {
  return Array.isArray(input) ? input : [];
}
