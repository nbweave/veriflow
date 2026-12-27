const BLOCKED_ENTRY_ROUTE =
  /(?:^|[/?&=._-])(?:login|log-in|logon|signin|sign-in|oauth\d*|authorize|logout|log-out|signout|sign-out|delete|remove|unsubscribe)(?:$|[/?&=._-])/i;

const REGISTRATION_ENTRY_SIGNAL =
  /(?:^|[/?&=._\s-])(?:signup|sign-up|register|registration|join|create(?:[\s._-]+(?:an?[\s._-]+)?)?account|new[\s._-]+account)(?:$|[/?&=._\s-])/i;

const WORKBOOK_PUBLIC_EXAMPLE_EVIDENCE = /linkbuilding_workbook_(?:public_)?example/i;

// Session ids copied from a browser are short lived and make an otherwise
// public registration route look empty or expired during a later GET-only
// preflight. Keep stable query parameters (mode, language, invitation etc.)
// and remove only explicit session-token names.
const TRANSIENT_SESSION_QUERY_PARAMETERS = new Set([
  "sid",
  "phpsessid",
  "phpsess_id",
  "sessionid",
  "session_id"
]);

export interface PreflightEntryAnalysis {
  httpStatus?: number;
  capabilities?: {
    registrationFormDetected?: boolean;
    botChallengeDetected?: boolean;
    captchaDetected?: boolean;
    publicPostingUnavailableDetected?: boolean;
  };
  registrationMap?: {
    mode?: string;
    registrationUrl?: string;
    discoveredEntryLinks?: unknown;
  };
}

/**
 * Builds a bounded read-only fallback route list for one imported candidate.
 * Every route must remain on the candidate host (allowing only a www variant),
 * and authentication, OAuth, destructive, and unsubscribe routes are excluded.
 */
export function resolvePreflightEntryUrls(
  analysisInput: unknown,
  candidateUrlInput: string,
  maxEntries = 4
): string[] {
  const limit = Math.max(1, Math.min(4, Math.trunc(maxEntries) || 4));
  const candidateUrl = safeCandidateUrl(candidateUrlInput);
  if (!candidateUrl) return [];

  const analysis = record(analysisInput);
  const registrationMap = record(analysis?.registrationMap);
  const urls: string[] = [];
  const seen = new Set<string>();
  const add = (input: unknown) => {
    if (urls.length >= limit || typeof input !== "string") return;
    const url = safeSameCandidateHostUrl(input, candidateUrl);
    if (!url) return;
    const key = normalizedUrlKey(url);
    if (seen.has(key)) return;
    seen.add(key);
    urls.push(url.toString());
  };

  add(registrationMap?.registrationUrl);
  add(candidateUrl.toString());
  // Keep the historical root probe inside the bounded window. A stale stored
  // registration URL must not crowd out a currently live homepage form.
  add(candidateUrl.origin + "/");

  if (urls.length < limit) {
    const storedRegistrationEntry = array(registrationMap?.discoveredEntryLinks)
      .map(record)
      .find((entry) => isStoredRegistrationEntry(entry, candidateUrl));
    add(storedRegistrationEntry?.url);
  }

  if (urls.length < limit) {
    for (const derived of deriveCommunityRegistrationEntryUrls(analysisInput, candidateUrl.toString())) add(derived);
  }

  return urls;
}

/**
 * Derives registration routes only from exact, platform-specific public
 * profile URL contracts already present in workbook evidence. It never guesses
 * from a hostname, page title, or generic `/user`/`/members` path.
 */
export function deriveCommunityRegistrationEntryUrls(analysisInput: unknown, candidateUrlInput: string): string[] {
  const candidateUrl = safeCandidateUrl(candidateUrlInput);
  if (!candidateUrl) return [];
  const analysis = record(analysisInput);
  const registrationMap = record(analysis?.registrationMap);
  const examples = uniqueStrings([
    candidateUrl.toString(),
    ...stringArray(record(analysis?.workbookEvidence)?.publicUrlExamples),
    ...stringArray(analysis?.publicUrlExamples),
    ...array(registrationMap?.discoveredEntryLinks)
      .map(record)
      .filter((entry) => WORKBOOK_PUBLIC_EXAMPLE_EVIDENCE.test(stringValue(entry?.evidence) ?? ""))
      .map((entry) => stringValue(entry?.url))
      .filter((value): value is string => Boolean(value))
  ]);
  const result: string[] = [];
  const seen = new Set<string>();
  const add = (input: string | undefined) => {
    if (!input) return;
    const url = safeSameCandidateHostUrl(input, candidateUrl);
    if (!url) return;
    const key = normalizedUrlKey(url);
    if (seen.has(key)) return;
    seen.add(key);
    result.push(url.toString());
  };

  for (const raw of examples) {
    const example = safeSameCandidateHostUrl(raw, candidateUrl);
    if (!example) continue;
    const route = `${example.pathname}${example.search}`;
    if (/\/(?:memberlist)\.php\?[^#]*\bmode=viewprofile\b/i.test(route) && /^\d+$/.test(example.searchParams.get("u") ?? "")) {
      add(new URL("./ucp.php?mode=register", example).toString());
    } else if (/\/profile\.php\?[^#]*\bmode=viewprofile\b/i.test(route)) {
      add(new URL("./profile.php?mode=register", example).toString());
    } else if (
      (/\/home\.php\?[^#]*\bmod=space\b/i.test(route) && /^\d+$/.test(example.searchParams.get("uid") ?? "")) ||
      /\/space-uid-\d+\.html$/i.test(example.pathname)
    ) {
      add(new URL("./member.php?mod=register", example).toString());
    } else if (/\/member\.php\?[^#]*(?:\bu=\d+|\buserid=\d+)/i.test(route)) {
      add(new URL("./register.php", example).toString());
    } else if (/\/member\.php\?[^#]*\baction=profile\b[^#]*\buid=\d+/i.test(route)) {
      add(new URL("./member.php?action=register", example).toString());
    } else if (/\/index\.php\?[^#]*\baction=profile\b/i.test(route) && /[;&]u=\d+\b/i.test(route)) {
      add(new URL("./index.php?action=register", example).toString());
    } else if (/\/members\/[^/]+\.\d+\/?$/i.test(example.pathname)) {
      add(routeBesideCollection(example, "members", "register/"));
    } else if (/\/u\/[^/]+\/summary\/?$/i.test(example.pathname)) {
      add(routeBesideCollection(example, "u", "signup"));
    } else if (/\/members\/[^/]+\/(?:profile|activity|groups)\/?$/i.test(example.pathname)) {
      add(routeBesideCollection(example, "members", "register/"));
    }
  }
  return result.slice(0, 2);
}

function routeBesideCollection(example: URL, collection: string, destination: string) {
  const segments = example.pathname.split("/").filter(Boolean);
  const index = segments.findIndex((segment) => segment.toLowerCase() === collection);
  if (index < 0) return undefined;
  const prefix = segments.slice(0, index);
  const path = `/${[...prefix, destination.replace(/^\/+/, "")].join("/")}`;
  return new URL(path, example.origin).toString();
}

/**
 * A fallback may try the next bounded route only when the current page did not
 * expose a usable form and did not ask the client to stop or slow down.
 */
export function shouldContinuePreflightFallback(input: PreflightEntryAnalysis): boolean {
  const capabilities = input.capabilities ?? {};
  if (capabilities.registrationFormDetected || input.registrationMap?.mode === "direct_submission") return false;
  if (capabilities.botChallengeDetected || capabilities.captchaDetected || capabilities.publicPostingUnavailableDetected) return false;
  if ([401, 403, 429, 451, 503].includes(input.httpStatus ?? 0)) return false;
  return true;
}

function isStoredRegistrationEntry(entry: Record<string, unknown> | null, candidateUrl: URL) {
  const rawUrl = stringValue(entry?.url);
  if (!rawUrl || !safeSameCandidateHostUrl(rawUrl, candidateUrl)) return false;
  const label = stringValue(entry?.label) ?? "";
  const evidence = stringValue(entry?.evidence) ?? "";
  if (WORKBOOK_PUBLIC_EXAMPLE_EVIDENCE.test(evidence)) return false;
  return REGISTRATION_ENTRY_SIGNAL.test(`${rawUrl} ${label} ${evidence}`);
}

function safeCandidateUrl(input: string) {
  try {
    const url = new URL(input);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || !url.hostname) return null;
    return sanitizeUrl(url);
  } catch {
    return null;
  }
}

function safeSameCandidateHostUrl(input: string, candidateUrl: URL) {
  try {
    const url = new URL(input, candidateUrl);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) return null;
    if (withoutWww(url.hostname) !== withoutWww(candidateUrl.hostname)) return null;
    const route = decodeRoute(`${url.pathname}${url.search}`);
    if (BLOCKED_ENTRY_ROUTE.test(route)) return null;
    return sanitizeUrl(url);
  } catch {
    return null;
  }
}

function sanitizeUrl(input: URL) {
  const url = new URL(input.toString());
  url.hash = "";
  for (const key of [...url.searchParams.keys()]) {
    if (TRANSIENT_SESSION_QUERY_PARAMETERS.has(key.trim().toLowerCase())) url.searchParams.delete(key);
  }
  // SMF-style routes commonly retain the session token as a semicolon suffix
  // inside the value of `action`, which URLSearchParams cannot address as a
  // separate key. Removing this suffix is still read-only and leaves the
  // route's actual action intact.
  url.search = url.search.replace(/;(?:sid|phpsessid|phpsess_id|sessionid|session_id)=[^&#;]*/gi, "");
  return url;
}

function normalizedUrlKey(url: URL) {
  const value = url.toString();
  return value.endsWith("/") && url.pathname === "/" && !url.search ? value.slice(0, -1) : value;
}

function withoutWww(hostname: string) {
  return hostname.toLowerCase().replace(/^www\./, "");
}

function decodeRoute(input: string) {
  try {
    return decodeURIComponent(input);
  } catch {
    return input;
  }
}

function record(input: unknown): Record<string, unknown> | null {
  return input && typeof input === "object" && !Array.isArray(input) ? input as Record<string, unknown> : null;
}

function array(input: unknown): unknown[] {
  return Array.isArray(input) ? input : [];
}

function stringValue(input: unknown) {
  return typeof input === "string" && input.trim() ? input.trim() : null;
}

function stringArray(input: unknown) {
  return Array.isArray(input) ? input.filter((value): value is string => typeof value === "string" && value.trim().length > 0) : [];
}

function uniqueStrings(values: string[]) {
  return [...new Set(values)];
}
