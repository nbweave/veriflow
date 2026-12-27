export type RegistrationRouteEvidenceSource = "live_form" | "workbook_import" | "persisted_route";

export interface RegistrationRouteEvidence {
  version: 1;
  url: string;
  source: RegistrationRouteEvidenceSource;
  observedAt: string;
  actionOrigin: string | null;
}

export interface RegistrationRouteMergeDisposition {
  probeStatus?: string;
  checkedAt?: string;
}

export interface RegistrationRouteMergeDecision {
  registrationUrl: string | null;
  registrationRouteEvidence: RegistrationRouteEvidence | null;
  acceptedFresh: boolean;
}

/** Remove transient route state before a generic registration map is stored. */
export function sanitizeRegistrationMapRouteStateForPersistence(input: unknown) {
  const source = record(input) ?? {};
  const sanitized: Record<string, unknown> = { ...source };
  for (const key of ["entryUrl", "registrationUrl"] as const) {
    const url = sanitizeRegistrationUrl(source[key]);
    if (url) sanitized[key] = url;
    else delete sanitized[key];
  }
  const routeEvidence = readPersistedEvidence(source.registrationRouteEvidence);
  if (routeEvidence) sanitized.registrationRouteEvidence = routeEvidence;
  else delete sanitized.registrationRouteEvidence;

  const submit = record(source.submit);
  if (submit) {
    const baseUrl = sanitizeRegistrationUrl(source.registrationUrl) ?? sanitizeRegistrationUrl(source.entryUrl) ?? undefined;
    const evidence = stringArray(submit.evidence).filter((item) => {
      if (!item.startsWith("form action=")) return true;
      const action = safeHttpUrl(item.slice("form action=".length).trim(), baseUrl);
      return Boolean(action && !hasSensitiveRouteState(action));
    });
    sanitized.submit = { ...submit, evidence };
  }
  sanitizeInstructionTargets(
    sanitized,
    sanitizeRegistrationUrl(sanitized.registrationUrl) ?? sanitizeRegistrationUrl(sanitized.entryUrl) ?? undefined
  );
  sanitizeDiscoveredEntryLinks(sanitized);
  return sanitizeEvidenceContainers(sanitized, sanitizeRegistrationUrl(sanitized.registrationUrl) ?? sanitizeRegistrationUrl(sanitized.entryUrl) ?? undefined);
}

/** Sanitize analysis-level route diagnostics before the merged JSON is stored. */
export function sanitizeAnalysisRouteStateForPersistence(input: unknown) {
  const source = record(input) ?? {};
  const baseUrl = sanitizeRegistrationUrl(source.fetchedUrl)
    ?? sanitizeRegistrationUrl(record(source.registrationMap)?.registrationUrl)
    ?? undefined;
  const sanitized = sanitizeRouteBearingTree(source, baseUrl) as Record<string, unknown>;
  if (record(source.registrationMap)) {
    sanitized.registrationMap = sanitizeRegistrationMapRouteStateForPersistence(source.registrationMap);
  }
  return sanitized;
}

function sanitizeRouteBearingTree(input: unknown, baseUrl?: string, key = ""): any {
  if (typeof input === "string") {
    if (key === "evidence") return sanitizeEvidenceString(input, baseUrl);
    if (!isRouteBearingKey(key)) return input;
    const looksLikeRoute = /^https?:\/\//i.test(input) || input.startsWith("/");
    if (!looksLikeRoute) return input;
    return sanitizeRouteReference(input, baseUrl);
  }
  if (Array.isArray(input)) {
    return input
      .map((value) => sanitizeRouteBearingTree(value, baseUrl, key))
      .filter((value) => value !== null);
  }
  const source = record(input);
  if (!source) return input;
  const localBase = sanitizeRegistrationUrl(source.fetchedUrl)
    ?? sanitizeRegistrationUrl(source.registrationUrl)
    ?? sanitizeRegistrationUrl(source.entryUrl)
    ?? baseUrl;
  const sanitized: Record<string, unknown> = {};
  for (const [childKey, value] of Object.entries(source)) {
    if (childKey === "target" && typeof value === "string" && !isInstructionTargetRouteBearing(source, value)) {
      sanitized[childKey] = value;
      continue;
    }
    const clean = sanitizeRouteBearingTree(value, localBase, childKey);
    if (clean !== null) sanitized[childKey] = clean;
  }
  return sanitized;
}

function isRouteBearingKey(key: string) {
  return key === "target" || key === "href" || key === "entryUrlsTried" || /urls?$/i.test(key);
}

/**
 * Registration routes are durable operator/import evidence. A read-only
 * fallback may replace one only after observing a clean POST registration
 * form on the exact effective origin. Challenge/manual-review results can
 * enrich diagnostics, but cannot change the durable execution route.
 */
export function resolveRegistrationRouteEvidenceMerge(
  existingAnalysisInput: unknown,
  freshAnalysisInput: unknown,
  disposition: RegistrationRouteMergeDisposition = {},
  attemptedUrl?: string
): RegistrationRouteMergeDecision {
  const existingAnalysis = record(existingAnalysisInput) ?? {};
  const freshAnalysis = record(freshAnalysisInput) ?? {};
  const existingMap = record(existingAnalysis.registrationMap) ?? {};
  const freshMap = record(freshAnalysis.registrationMap) ?? {};
  const workbook = record(existingAnalysis.workbookInstructionEvidence);

  const persistedEvidence = readPersistedEvidence(existingMap.registrationRouteEvidence);
  const existingRoute = sanitizeRegistrationUrl(existingMap.registrationUrl);
  const entryRoute = sanitizeRegistrationUrl(existingMap.entryUrl);
  const attemptedRoute = sanitizeRegistrationUrl(attemptedUrl);
  const anchorRoute = persistedEvidence?.url ?? entryRoute ?? existingRoute ?? attemptedRoute;
  const workbookRoute = stringArray(workbook?.registrationUrls)
    .map(sanitizeRegistrationUrl)
    .filter((value): value is string => Boolean(value))
    .find((value) => !anchorRoute || sameEffectiveOrigin(value, anchorRoute)) ?? null;

  // A persisted evidence record is deliberately independent of the generic
  // map fields, so it survives any number of later blocked refreshes.
  const currentProven = persistedEvidence ?? provenLiveFormEvidence(
    existingAnalysis,
    existingMap,
    {},
    anchorRoute ? [anchorRoute] : [],
    timestamp(existingAnalysis, disposition.checkedAt)
  );
  const durableEvidence = currentProven
    ?? (workbookRoute ? routeEvidence(workbookRoute, "workbook_import", timestamp(existingAnalysis, disposition.checkedAt), null) : null)
    ?? (existingRoute ? routeEvidence(existingRoute, "persisted_route", timestamp(existingAnalysis, disposition.checkedAt), null) : null);
  const replacementAnchors = uniqueStrings([
    durableEvidence?.url,
    entryRoute,
    attemptedRoute,
    workbookRoute
  ]);
  const freshEvidence = provenLiveFormEvidence(
    freshAnalysis,
    freshMap,
    disposition,
    replacementAnchors,
    timestamp(freshAnalysis, disposition.checkedAt)
  );

  if (freshEvidence) {
    // Exact-origin equality also rejects HTTPS→HTTP, sibling subdomains,
    // tenant hosts and non-default port changes.
    if (!durableEvidence || sameEffectiveOrigin(freshEvidence.url, durableEvidence.url)) {
      return { registrationUrl: freshEvidence.url, registrationRouteEvidence: freshEvidence, acceptedFresh: true };
    }
  }
  if (durableEvidence) {
    return { registrationUrl: durableEvidence.url, registrationRouteEvidence: durableEvidence, acceptedFresh: false };
  }

  // Preserve legacy first discovery only when it is a successful, clean URL
  // on the exact origin already attempted. It cannot overwrite durable data.
  const uncontestedRoute = safeUncontestedFreshRoute(freshAnalysis, freshMap, disposition, replacementAnchors);
  return uncontestedRoute
    ? {
        registrationUrl: uncontestedRoute,
        registrationRouteEvidence: routeEvidence(
          uncontestedRoute,
          "persisted_route",
          timestamp(freshAnalysis, disposition.checkedAt),
          null
        ),
        acceptedFresh: true
      }
    : { registrationUrl: null, registrationRouteEvidence: null, acceptedFresh: false };
}

function sanitizeInstructionTargets(registrationMap: Record<string, unknown>, baseUrl?: string) {
  if (!Array.isArray(registrationMap.instructions)) return;
  registrationMap.instructions = registrationMap.instructions.map((input) => {
    const instruction = record(input);
    if (!instruction) return input;
    const sanitized = { ...instruction };
    if (typeof instruction.target === "string") {
      if (isInstructionTargetRouteBearing(instruction, instruction.target)) {
        const target = sanitizeRouteReference(instruction.target, baseUrl);
        if (target) sanitized.target = target;
        else delete sanitized.target;
      }
    }
    return sanitized;
  });
}

function isInstructionTargetRouteBearing(instruction: Record<string, unknown>, target: string) {
  const action = stringValue(instruction.action)?.toLowerCase() ?? "";
  const type = stringValue(instruction.type)?.toLowerCase() ?? "";
  return /^https?:\/\//i.test(target) ||
    ["goto", "navigate", "open", "browser_analyze", "registrationcheckpoint"].includes(action) ||
    ["url", "route", "navigation"].includes(type);
}

function sanitizeDiscoveredEntryLinks(registrationMap: Record<string, unknown>) {
  if (!Array.isArray(registrationMap.discoveredEntryLinks)) return;
  registrationMap.discoveredEntryLinks = registrationMap.discoveredEntryLinks.flatMap((input) => {
    const link = record(input);
    if (!link) return [];
    const url = sanitizeRegistrationUrl(link.url);
    if (!url) return [];
    return [{
      ...link,
      url,
      ...(typeof link.evidence === "string" ? { evidence: sanitizeEvidenceString(link.evidence, url) } : {})
    }];
  });
}

function sanitizeEvidenceContainers(input: unknown, baseUrl?: string): any {
  if (Array.isArray(input)) return input.map((value) => sanitizeEvidenceContainers(value, baseUrl));
  const source = record(input);
  if (!source) return input;
  const sanitized: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(source)) {
    if (key === "evidence" && Array.isArray(value)) {
      sanitized[key] = value.map((item) => typeof item === "string" ? sanitizeEvidenceString(item, baseUrl) : sanitizeEvidenceContainers(item, baseUrl));
    } else {
      sanitized[key] = sanitizeEvidenceContainers(value, baseUrl);
    }
  }
  return sanitized;
}

function sanitizeEvidenceString(input: string, baseUrl?: string) {
  const formAction = input.match(/^(\s*form action=)(.+)$/i);
  if (formAction) {
    const clean = sanitizeRouteReference(formAction[2], baseUrl);
    return clean ? `${formAction[1]}${clean}` : "form action=[invalid_or_sensitive_route_removed]";
  }
  return input.replace(/https?:\/\/[^\s"'<>]+/gi, (raw) => sanitizeRouteReference(raw, baseUrl) ?? "[invalid_or_sensitive_route_removed]");
}

function sanitizeRouteReference(input: string, baseUrl?: string) {
  const url = safeHttpUrl(input.trim(), baseUrl);
  if (!url) return null;
  url.hash = "";
  for (const key of [...url.searchParams.keys()]) {
    if (isSensitiveQueryKey(key)) url.searchParams.delete(key);
  }
  return url.toString();
}

function safeUncontestedFreshRoute(
  analysis: Record<string, unknown>,
  registrationMap: Record<string, unknown>,
  disposition: RegistrationRouteMergeDisposition,
  originAnchors: string[]
) {
  const source = stringValue(analysis.source) ?? stringValue(registrationMap.source);
  const httpStatus = numberValue(analysis.httpStatus);
  const registrationUrl = sanitizeRegistrationUrl(registrationMap.registrationUrl);
  if (
    blockedFreshDisposition(analysis, registrationMap, disposition) ||
    source !== "html_fetch" ||
    httpStatus === null || httpStatus < 200 || httpStatus >= 300 ||
    !registrationUrl ||
    (originAnchors.length > 0 && !originAnchors.some((anchor) => sameEffectiveOrigin(registrationUrl, anchor)))
  ) return null;
  return registrationUrl;
}

function provenLiveFormEvidence(
  analysis: Record<string, unknown>,
  registrationMap: Record<string, unknown>,
  disposition: RegistrationRouteMergeDisposition,
  originAnchors: string[],
  observedAt: string
): RegistrationRouteEvidence | null {
  const source = stringValue(analysis.source) ?? stringValue(registrationMap.source);
  const httpStatus = numberValue(analysis.httpStatus);
  const capabilities = record(analysis.capabilities);
  const fields = record(registrationMap.fields);
  const submit = record(registrationMap.submit);
  const rawRegistrationUrl = safeHttpUrl(registrationMap.registrationUrl);
  const registrationUrl = sanitizeRegistrationUrl(registrationMap.registrationUrl);
  if (
    blockedFreshDisposition(analysis, registrationMap, disposition) ||
    source !== "html_fetch" ||
    httpStatus === null || httpStatus < 200 || httpStatus >= 300 ||
    capabilities?.registrationFormDetected !== true ||
    registrationMap.mode !== "registration" ||
    !rawRegistrationUrl || !registrationUrl ||
    !stringValue(submit?.selector) ||
    !hasDetectedCredentialField(fields) ||
    (originAnchors.length > 0 && !originAnchors.some((anchor) => sameEffectiveOrigin(registrationUrl, anchor)))
  ) return null;

  const evidence = stringArray(submit?.evidence);
  const methods = uniqueStrings(evidence
    .filter((value) => value.startsWith("form method="))
    .map((value) => value.slice("form method=".length).trim().toLowerCase()));
  const actions = uniqueStrings(evidence
    .filter((value) => value.startsWith("form action="))
    .map((value) => value.slice("form action=".length).trim()));
  if (methods.length !== 1 || methods[0] !== "post" || actions.length !== 1) return null;

  const actionUrl = safeHttpUrl(actions[0], rawRegistrationUrl.toString());
  if (
    !actionUrl ||
    hasSensitiveRouteState(actionUrl) ||
    actionUrl.origin !== rawRegistrationUrl.origin ||
    actionUrl.origin !== new URL(registrationUrl).origin
  ) return null;
  return routeEvidence(registrationUrl, "live_form", observedAt, actionUrl.origin);
}

function blockedFreshDisposition(
  analysis: Record<string, unknown>,
  registrationMap: Record<string, unknown>,
  disposition: RegistrationRouteMergeDisposition
) {
  const capabilities = record(analysis.capabilities);
  return disposition.probeStatus === "terminal_blocked" ||
    capabilities?.botChallengeDetected === true ||
    analysis.manualReviewRequired === true ||
    array(registrationMap.blockers).length > 0;
}

function readPersistedEvidence(input: unknown): RegistrationRouteEvidence | null {
  const evidence = record(input);
  const url = sanitizeRegistrationUrl(evidence?.url);
  const source = stringValue(evidence?.source);
  const observedAt = stringValue(evidence?.observedAt);
  const actionOrigin = evidence?.actionOrigin === null ? null : safeOrigin(evidence?.actionOrigin);
  if (
    evidence?.version !== 1 ||
    !url ||
    !source || !["live_form", "workbook_import", "persisted_route"].includes(source) ||
    !observedAt || !Number.isFinite(new Date(observedAt).getTime()) ||
    (source === "live_form" && (!actionOrigin || actionOrigin !== new URL(url).origin)) ||
    (source !== "live_form" && evidence?.actionOrigin !== null) ||
    (evidence?.actionOrigin !== null && !actionOrigin)
  ) return null;
  return {
    version: 1,
    url,
    source: source as RegistrationRouteEvidenceSource,
    observedAt: new Date(observedAt).toISOString(),
    actionOrigin
  };
}

function routeEvidence(
  url: string,
  source: RegistrationRouteEvidenceSource,
  observedAt: string,
  actionOrigin: string | null
): RegistrationRouteEvidence {
  return { version: 1, url, source, observedAt, actionOrigin };
}

function timestamp(analysis: Record<string, unknown>, fallback?: string) {
  for (const input of [fallback, analysis.checkedAt, analysis.fetchedAt, analysis.analyzedAt]) {
    const value = stringValue(input);
    if (value && Number.isFinite(new Date(value).getTime())) return new Date(value).toISOString();
  }
  return new Date().toISOString();
}

function hasDetectedCredentialField(fields: Record<string, unknown> | null) {
  return ["email", "username", "password"].some((key) => {
    const field = record(fields?.[key]);
    return field?.source === "detected" && Boolean(stringValue(field.selector));
  });
}

function sanitizeRegistrationUrl(input: unknown) {
  const url = safeHttpUrl(input);
  if (!url) return null;
  url.hash = "";
  for (const key of [...url.searchParams.keys()]) {
    if (isSensitiveQueryKey(key)) url.searchParams.delete(key);
  }
  return url.toString();
}

function isSensitiveQueryKey(input: string) {
  const key = input.toLowerCase().replace(/[^a-z0-9]/g, "");
  return key === "sid" || key === "phpsessid" || key.endsWith("sessid") || key.includes("session") || key.includes("csrf") ||
    key === "nonce" || key.endsWith("nonce") || key === "token" || key.endsWith("token");
}

function hasSensitiveRouteState(url: URL) {
  return [...url.searchParams.keys()].some(isSensitiveQueryKey) || Boolean(url.hash);
}

function sameEffectiveOrigin(left: string, right: string) {
  const leftUrl = safeHttpUrl(left);
  const rightUrl = safeHttpUrl(right);
  return Boolean(leftUrl && rightUrl && leftUrl.origin === rightUrl.origin);
}

function safeOrigin(input: unknown) {
  const url = safeHttpUrl(input);
  return url && url.pathname === "/" && !url.search && !url.hash ? url.origin : null;
}

function safeHttpUrl(input: unknown, base?: string) {
  if (typeof input !== "string" || !input.trim()) return null;
  try {
    const url = base ? new URL(input.trim(), base) : new URL(input.trim());
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) return null;
    return url;
  } catch {
    return null;
  }
}

function uniqueStrings(input: Array<string | null | undefined>) {
  return [...new Set(input.filter((value): value is string => Boolean(value)))];
}

function array(input: unknown): unknown[] {
  return Array.isArray(input) ? input : [];
}

function stringArray(input: unknown): string[] {
  return array(input).filter((value): value is string => typeof value === "string" && value.trim().length > 0);
}

function stringValue(input: unknown) {
  return typeof input === "string" && input.trim() ? input.trim() : null;
}

function numberValue(input: unknown) {
  return typeof input === "number" && Number.isFinite(input) ? input : null;
}

function record(input: unknown): Record<string, unknown> | null {
  return input && typeof input === "object" && !Array.isArray(input) ? input as Record<string, unknown> : null;
}
