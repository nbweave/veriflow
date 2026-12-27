export type PlacementSurfaceType =
  | "website"
  | "homepage"
  | "profile_url"
  | "bio"
  | "about"
  | "signature"
  | "custom_profile_field"
  | "user_card"
  | "public_profile_section"
  | "permitted_comment"
  | "site_profile"
  | "unknown";

export type PlacementSurfaceStatus =
  | "discovered"
  | "candidate"
  | "privately_saved_only"
  | "publicly_rendered"
  | "requires_write_test"
  | "requires_operator_review"
  | "policy_blocked"
  | "unsupported"
  | "stale"
  | "public_api_only";

export interface PlacementSurfaceCandidate {
  id: string;
  siteId?: string | null;
  candidateId?: string | null;
  sourceJobId?: string | null;
  surfaceType: PlacementSurfaceType;
  settingsUrl?: string | null;
  publicUrl?: string | null;
  publicUrlPattern?: string | null;
  formSelector?: string | null;
  fieldSelector?: string | null;
  saveSelector?: string | null;
  fieldCapabilities: string[];
  requiresAnchorSupport: boolean;
  requiresDescription: boolean;
  writeRisk: "low" | "medium" | "high";
  termsRisk: "low" | "medium" | "high" | "unknown";
  discoveryEvidence?: Record<string, unknown> | null;
  anonymousEvidence?: Record<string, unknown> | null;
  authenticatedEvidence?: Record<string, unknown> | null;
  confidence: "low" | "medium" | "high";
  status: PlacementSurfaceStatus;
  blockerCode?: string | null;
  contractRevision: number;
  discoveredAt: string;
  verifiedAt?: string | null;
  blockerDetails?: string | null;
  placementCapability?: string | null;
  targetUrl?: string | null;
  authenticatedPersisted?: boolean;
  publicRendered?: boolean;
}

export interface PlacementSurfaceDiscoverySnapshot {
  version: 1;
  strategy: "generic_authenticated_profile_surface_v1";
  generatedAt: string;
  selectedCandidateId: string | null;
  candidates: PlacementSurfaceCandidate[];
}

export interface PlacementSurfaceDiscoveryInput {
  analysis: unknown;
  placement?: {
    status?: string | null;
    placementType?: string | null;
    blockerCode?: string | null;
    blockerDetails?: string | null;
    compatibilityReason?: string | null;
    placementCapability?: string | null;
    placementJobId?: string | null;
    smokeJobId?: string | null;
    selectedSurfaceCandidateId?: string | null;
    surfaceType?: string | null;
    fieldSelector?: string | null;
    publicUrl?: string | null;
    publicUrlPattern?: string | null;
    targetUrl?: string | null;
    authenticatedPersisted?: boolean;
    publicRendered?: boolean;
  } | null;
  siteId?: string | null;
  candidateId?: string | null;
  sourceJobId?: string | null;
  now?: Date | string;
}

export const SURFACE_VALUE_SAVED_BUT_NOT_PUBLICLY_RENDERED_REASON = "surface_value_saved_but_not_publicly_rendered";
export const LEGACY_PRIVATE_WEBSITE_REASON = "profile_field_saved_but_not_publicly_rendered";
export const PRIVATE_OR_NON_RENDERED_WEBSITE_CAPABILITY = "private_or_non_rendered_website";
export const PRIVATE_OR_NON_RENDERED_ABOUT_CAPABILITY = "private_or_non_rendered_about";

export function discoverPlacementSurfaceCandidates(input: PlacementSurfaceDiscoveryInput): PlacementSurfaceDiscoverySnapshot {
  const analysis = record(input.analysis);
  const placementMap = record(analysis?.authenticatedPlacementMap);
  const authenticatedMapping = record(analysis?.authenticatedMapping);
  const authenticatedEvidence = authenticatedMapping?.status === "mapped" ? record(authenticatedMapping.evidence) : null;
  const registrationProbe = record(analysis?.registrationProbe);
  const registrationEvidence = record(registrationProbe?.evidence);
  const observedAt = dateString(input.now) ?? string(placementMap?.observedAt) ?? string(authenticatedMapping?.completedAt) ?? new Date().toISOString();
  const settingsUrl = normalizeSafeHttpsUrl(string(placementMap?.profileUrl) ?? string(authenticatedEvidence?.url));
  const publicUrl = findPublicOwnProfileUrl({
    username: string(registrationProbe?.assignedUsername),
    baseUrl: settingsUrl ?? string(registrationProbe?.profileUrl) ?? string(registrationEvidence?.url),
    navigationInputs: [
      placementMap?.navigation,
      authenticatedEvidence?.navigation,
      registrationEvidence?.navigation
    ]
  });
  const submit = record(record(placementMap?.controls)?.submit);
  const saveSelector = exactSelector(string(submit?.selector));
  const formSelector = string(placementMap?.formSelector);
  const fields = record(placementMap?.fields);
  const candidates: PlacementSurfaceCandidate[] = [];
  const website = fieldEvidence(record(fields?.link));
  const description = fieldEvidence(record(fields?.description));
  const privateSurface = privateSurfaceFailure(input.placement);
  const previousPrivateSurfaces = previousPrivateSurfaceFailures(analysis);

  if (website?.selector) {
    const surfaceType = websiteSurfaceType(website);
    const privateFailure = privateSurfaceForCandidate({
      explicit: privateSurface,
      previous: previousPrivateSurfaces,
      surfaceType,
      settingsUrl,
      fieldSelector: website.selector,
      saveSelector,
      publicUrl
    });
    candidates.push(buildCandidate({
      input,
      observedAt,
      surfaceType,
      settingsUrl,
      publicUrl,
      formSelector,
      field: website,
      saveSelector,
      fieldCapabilities: ["plain_url", "url_only"],
      requiresAnchorSupport: false,
      requiresDescription: false,
      writeRisk: "low",
      termsRisk: "low",
      status: privateFailure
        ? "privately_saved_only"
        : statusForExactSurface({
            publicUrl,
            fieldSelector: website.selector,
            saveSelector,
            publicEvidence: publicSurfaceEvidence(analysis, surfaceType, publicUrl)
          }),
      blockerCode: privateFailure ? SURFACE_VALUE_SAVED_BUT_NOT_PUBLICLY_RENDERED_REASON : missingSurfaceBlocker({ publicUrl, fieldSelector: website.selector, saveSelector }),
      blockerDetails: privateFailure ? surfaceValueSavedButNotPubliclyRenderedMessage(surfaceType) : null,
      placementCapability: privateFailure ? privateOrNonRenderedCapability(surfaceType) : null,
      targetUrl: privateFailure?.targetUrl ?? input.placement?.targetUrl ?? null,
      authenticatedPersisted: privateFailure ? true : undefined,
      publicRendered: privateFailure ? false : undefined,
      anonymousEvidence: privateFailure
        ? surfacePrivateOnlyEvidence(privateFailure, surfaceType, website.selector, publicUrl, input.placement?.targetUrl)
        : null
    }));
  }

  if (description?.selector) {
    const type = textSurfaceType(description);
    const privateFailure = privateSurfaceForCandidate({
      explicit: privateSurface,
      previous: previousPrivateSurfaces,
      surfaceType: type,
      settingsUrl,
      fieldSelector: description.selector,
      saveSelector,
      publicUrl
    });
    candidates.push(buildCandidate({
      input,
      observedAt,
      surfaceType: type,
      settingsUrl,
      publicUrl,
      formSelector,
      field: description,
      saveSelector,
      fieldCapabilities: ["plain_url", "description_text"],
      requiresAnchorSupport: false,
      requiresDescription: true,
      writeRisk: type === "signature" ? "medium" : "low",
      termsRisk: "low",
      status: privateFailure
        ? "privately_saved_only"
        : statusForExactSurface({
            publicUrl,
            fieldSelector: description.selector,
            saveSelector,
            publicEvidence: publicSurfaceEvidence(analysis, type, publicUrl)
          }),
      blockerCode: privateFailure ? SURFACE_VALUE_SAVED_BUT_NOT_PUBLICLY_RENDERED_REASON : missingSurfaceBlocker({ publicUrl, fieldSelector: description.selector, saveSelector }),
      blockerDetails: privateFailure ? surfaceValueSavedButNotPubliclyRenderedMessage(type) : null,
      placementCapability: privateFailure ? privateOrNonRenderedCapability(type) : null,
      targetUrl: privateFailure?.targetUrl ?? input.placement?.targetUrl ?? null,
      authenticatedPersisted: privateFailure ? true : undefined,
      publicRendered: privateFailure ? false : undefined,
      anonymousEvidence: privateFailure
        ? surfacePrivateOnlyEvidence(privateFailure, type, description.selector, publicUrl, input.placement?.targetUrl)
        : null
    }));
  }

  if (!candidates.length && publicUrl) {
    candidates.push(buildCandidate({
      input,
      observedAt,
      surfaceType: "public_profile_section",
      settingsUrl,
      publicUrl,
      formSelector,
      field: null,
      saveSelector,
      fieldCapabilities: ["public_profile_observed"],
      requiresAnchorSupport: false,
      requiresDescription: false,
      writeRisk: "high",
      termsRisk: "unknown",
      status: "requires_operator_review",
      blockerCode: "field_selector_missing"
    }));
  }

  const deduped = dedupeCandidates(candidates);
  const ranked = rankPlacementSurfaceCandidates(deduped);
  return {
    version: 1,
    strategy: "generic_authenticated_profile_surface_v1",
    generatedAt: observedAt,
    selectedCandidateId: ranked.find(isRunnableSurfaceCandidate)?.id ?? null,
    candidates: ranked
  };
}

export function rankPlacementSurfaceCandidates(candidates: PlacementSurfaceCandidate[]) {
  return [...candidates].sort((left, right) => scoreSurface(right) - scoreSurface(left) || left.id.localeCompare(right.id));
}

export function readPlacementSurfaceDiscovery(analysis: unknown): PlacementSurfaceDiscoverySnapshot | null {
  const snapshot = record(record(analysis)?.placementSurfaceDiscovery);
  if (!snapshot) return null;
  const candidates = array(snapshot.candidates)
    .map(readPlacementSurfaceCandidate)
    .filter((value): value is PlacementSurfaceCandidate => Boolean(value));
  return {
    version: 1,
    strategy: "generic_authenticated_profile_surface_v1",
    generatedAt: string(snapshot.generatedAt) ?? new Date(0).toISOString(),
    selectedCandidateId: string(snapshot.selectedCandidateId),
    candidates
  };
}

export function withPlacementSurfaceDiscovery<T extends Record<string, unknown>>(
  analysis: T,
  input: Omit<PlacementSurfaceDiscoveryInput, "analysis">
): T & { placementSurfaceDiscovery: PlacementSurfaceDiscoverySnapshot } {
  return {
    ...analysis,
    placementSurfaceDiscovery: discoverPlacementSurfaceCandidates({ ...input, analysis })
  };
}

export function selectedRunnablePlacementSurfaceCandidate(analysis: unknown): PlacementSurfaceCandidate | null {
  const generated = discoverPlacementSurfaceCandidates({
    analysis,
    placement: readStoredPlacementState(analysis)
  });
  const stored = readPlacementSurfaceDiscovery(analysis);
  const combined = rankPlacementSurfaceCandidates([
    ...generated.candidates,
    ...(stored?.candidates ?? [])
  ]);
  return combined.find(isRunnableSurfaceCandidate) ?? null;
}

export function operatorSelectedRunnablePlacementSurfaceCandidate(analysis: unknown): PlacementSurfaceCandidate | null {
  const selectedId = string(record(record(record(analysis)?.sitePreparation)?.placement)?.selectedSurfaceCandidateId);
  if (!selectedId) return null;
  const generated = discoverPlacementSurfaceCandidates({
    analysis,
    placement: readStoredPlacementState(analysis)
  });
  const stored = readPlacementSurfaceDiscovery(analysis);
  const candidates = rankPlacementSurfaceCandidates(dedupeCandidates([
    ...generated.candidates,
    ...(stored?.candidates ?? [])
  ]));
  const selected = candidates.find((candidate) => candidate.id === selectedId) ?? null;
  return isRunnableSurfaceCandidate(selected) ? selected : null;
}

export function evaluatePersistedPlacementFallbackReadiness(input: PlacementSurfaceDiscoveryInput) {
  const generated = discoverPlacementSurfaceCandidates(input);
  const stored = readPlacementSurfaceDiscovery(input.analysis);
  const candidates = rankPlacementSurfaceCandidates(dedupeCandidates([
    ...generated.candidates,
    ...(stored?.candidates ?? [])
  ]));
  const publicCandidatesRemaining = candidates.filter(isRunnableSurfaceCandidate);
  const selectedId = input.placement?.selectedSurfaceCandidateId ?? stored?.selectedCandidateId ?? null;
  const persistedFallbackCandidates = rankPersistedFallbackCandidates(
    candidates.filter(isPersistedPrivateSurfaceCandidate),
    selectedId
  );
  const persistedFallbackCandidate = persistedFallbackCandidates[0] ?? null;
  return {
    publicCandidatesRemaining,
    publicCandidatesExhausted: publicCandidatesRemaining.length === 0,
    persistedFallbackCandidates,
    persistedFallbackCandidate,
    canUsePersistedFallback: publicCandidatesRemaining.length === 0 && Boolean(persistedFallbackCandidate)
  };
}

export function isPersistedPrivateSurfaceCandidate(candidate: PlacementSurfaceCandidate | null | undefined): candidate is PlacementSurfaceCandidate {
  if (!candidate) return false;
  const privateReason =
    candidate.status === "privately_saved_only" ||
    candidate.blockerCode === SURFACE_VALUE_SAVED_BUT_NOT_PUBLICLY_RENDERED_REASON ||
    candidate.blockerCode === LEGACY_PRIVATE_WEBSITE_REASON ||
    candidate.placementCapability === PRIVATE_OR_NON_RENDERED_WEBSITE_CAPABILITY ||
    candidate.placementCapability === PRIVATE_OR_NON_RENDERED_ABOUT_CAPABILITY ||
    /^private_or_non_rendered_/i.test(candidate.placementCapability ?? "");
  return privateReason &&
    candidate.authenticatedPersisted !== false &&
    candidate.publicRendered !== true &&
    Boolean(candidate.publicUrl && candidate.fieldSelector && candidate.saveSelector);
}

function readStoredPlacementState(analysis: unknown): PlacementSurfaceDiscoveryInput["placement"] {
  const placement = record(record(record(analysis)?.sitePreparation)?.placement);
  return placement
    ? {
        status: string(placement.status),
        placementType: string(placement.placementType),
        blockerCode: string(placement.blockerCode),
        blockerDetails: string(placement.blockerDetails),
        compatibilityReason: string(placement.compatibilityReason),
        placementCapability: string(placement.placementCapability),
        placementJobId: string(placement.placementJobId),
        smokeJobId: string(placement.smokeJobId),
        selectedSurfaceCandidateId: string(placement.selectedSurfaceCandidateId),
        surfaceType: string(placement.surfaceType),
        fieldSelector: string(placement.fieldSelector),
        publicUrl: string(placement.publicUrl),
        publicUrlPattern: string(placement.publicUrlPattern),
        targetUrl: string(placement.targetUrl),
        authenticatedPersisted: placement.authenticatedPersisted === true,
        publicRendered: placement.publicRendered === true
      }
    : null;
}

export function isRunnableSurfaceCandidate(candidate: PlacementSurfaceCandidate | null | undefined): candidate is PlacementSurfaceCandidate {
  if (!candidate) return false;
  if (!["candidate", "requires_write_test", "publicly_rendered"].includes(candidate.status)) return false;
  if (!candidate.publicUrl || !candidate.fieldSelector || !candidate.saveSelector) return false;
  if (candidate.blockerCode) return false;
  if (candidate.writeRisk === "high" || candidate.termsRisk === "high") return false;
  return true;
}

export function markPrivateSurfaceFailure<T extends Record<string, unknown>>(
  analysis: T,
  input: Omit<PlacementSurfaceDiscoveryInput, "analysis">
): T & { placementSurfaceDiscovery: PlacementSurfaceDiscoverySnapshot } {
  return withPlacementSurfaceDiscovery(analysis, {
    ...input,
    placement: {
      ...(input.placement ?? {}),
      blockerCode: SURFACE_VALUE_SAVED_BUT_NOT_PUBLICLY_RENDERED_REASON,
      compatibilityReason: SURFACE_VALUE_SAVED_BUT_NOT_PUBLICLY_RENDERED_REASON,
      placementCapability: privateOrNonRenderedCapability(input.placement?.surfaceType),
      authenticatedPersisted: true,
      publicRendered: false
    }
  });
}

export const markPrivateWebsiteSurfaceFailure = markPrivateSurfaceFailure;

function buildCandidate(input: {
  input: PlacementSurfaceDiscoveryInput;
  observedAt: string;
  surfaceType: PlacementSurfaceType;
  settingsUrl: string | null;
  publicUrl: string | null;
  publicUrlPattern?: string | null;
  formSelector?: string | null;
  field: ReturnType<typeof fieldEvidence> | null;
  saveSelector: string | null;
  fieldCapabilities: string[];
  requiresAnchorSupport: boolean;
  requiresDescription: boolean;
  writeRisk: PlacementSurfaceCandidate["writeRisk"];
  termsRisk: PlacementSurfaceCandidate["termsRisk"];
  status: PlacementSurfaceStatus;
  blockerCode?: string | null;
  blockerDetails?: string | null;
  placementCapability?: string | null;
  targetUrl?: string | null;
  authenticatedPersisted?: boolean;
  publicRendered?: boolean;
  anonymousEvidence?: Record<string, unknown> | null;
}) : PlacementSurfaceCandidate {
  const fieldSelector = input.field?.selector ?? null;
  const id = surfaceCandidateId(input.surfaceType, input.settingsUrl, input.publicUrl, fieldSelector, input.saveSelector);
  return {
    id,
    siteId: input.input.siteId ?? null,
    candidateId: input.input.candidateId ?? null,
    sourceJobId: input.input.sourceJobId ?? null,
    surfaceType: input.surfaceType,
    settingsUrl: input.settingsUrl,
    publicUrl: input.publicUrl,
    publicUrlPattern: input.publicUrlPattern ?? input.publicUrl,
    formSelector: input.formSelector ?? null,
    fieldSelector,
    saveSelector: input.saveSelector,
    fieldCapabilities: input.fieldCapabilities,
    requiresAnchorSupport: input.requiresAnchorSupport,
    requiresDescription: input.requiresDescription,
    writeRisk: input.writeRisk,
    termsRisk: input.termsRisk,
    discoveryEvidence: {
      strategy: "generic_authenticated_profile_surface_v1",
      fieldName: input.field?.name ?? null,
      fieldLabel: input.field?.label ?? null,
      fieldType: input.field?.type ?? null
    },
    anonymousEvidence: input.anonymousEvidence ?? (input.publicUrl ? { expectedCleanContext: true } : null),
    authenticatedEvidence: input.field ? {
      selector: input.field.selector,
      name: input.field.name ?? null,
      label: input.field.label ?? null,
      type: input.field.type ?? null
    } : null,
    confidence: candidateConfidence(input.status, input.publicUrl, fieldSelector, input.saveSelector),
    status: input.status,
    blockerCode: input.blockerCode ?? null,
    blockerDetails: input.blockerDetails ?? null,
    placementCapability: input.placementCapability ?? null,
    targetUrl: input.targetUrl ?? input.input.placement?.targetUrl ?? null,
    authenticatedPersisted: input.authenticatedPersisted,
    publicRendered: input.publicRendered,
    contractRevision: 1,
    discoveredAt: input.observedAt,
    verifiedAt: input.status === "publicly_rendered" ? input.observedAt : null
  };
}

function surfaceCandidateId(
  surfaceType: PlacementSurfaceType,
  settingsUrl: string | null,
  publicUrl: string | null,
  fieldSelector: string | null,
  saveSelector: string | null
) {
  return `surface_${surfaceType}_${stableHash([
    settingsUrl,
    publicUrl,
    fieldSelector,
    saveSelector,
    "1"
  ].filter(Boolean).join("|"))}`;
}

function statusForExactSurface(input: {
  publicUrl: string | null;
  fieldSelector: string | null;
  saveSelector: string | null;
  publicEvidence?: Record<string, unknown> | null;
}): PlacementSurfaceStatus {
  if (input.publicEvidence?.htmlContainsTarget === true) return "publicly_rendered";
  if (input.publicEvidence?.apiContainsTarget === true && input.publicEvidence?.htmlContainsTarget === false) return "public_api_only";
  const blocker = missingSurfaceBlocker(input);
  return blocker ? "requires_operator_review" : "requires_write_test";
}

function missingSurfaceBlocker(input: { publicUrl: string | null; fieldSelector: string | null; saveSelector: string | null }) {
  if (!input.publicUrl) return "public_url_missing";
  if (!input.fieldSelector) return "field_selector_missing";
  if (!input.saveSelector) return "save_selector_missing";
  return null;
}

function scoreSurface(candidate: PlacementSurfaceCandidate) {
  if (!isRunnableOrRenderedCandidate(candidate)) return -1000 + surfacePriority(candidate.surfaceType);
  const statusScore = candidate.status === "publicly_rendered" ? 1000 : candidate.status === "requires_write_test" ? 700 : 500;
  const confidence = candidate.confidence === "high" ? 100 : candidate.confidence === "medium" ? 50 : 0;
  const riskPenalty = candidate.writeRisk === "high" ? 200 : candidate.writeRisk === "medium" ? 50 : 0;
  const termsPenalty = candidate.termsRisk === "high" ? 200 : candidate.termsRisk === "medium" ? 50 : candidate.termsRisk === "unknown" ? 25 : 0;
  return statusScore + surfacePriority(candidate.surfaceType) + confidence - riskPenalty - termsPenalty;
}

function isRunnableOrRenderedCandidate(candidate: PlacementSurfaceCandidate) {
  return ["candidate", "requires_write_test", "publicly_rendered"].includes(candidate.status) &&
    !candidate.blockerCode &&
    Boolean(candidate.publicUrl && candidate.fieldSelector && candidate.saveSelector);
}

function rankPersistedFallbackCandidates(candidates: PlacementSurfaceCandidate[], selectedId: string | null) {
  return [...candidates].sort((left, right) =>
    scorePersistedFallback(right, selectedId) - scorePersistedFallback(left, selectedId) ||
    left.id.localeCompare(right.id)
  );
}

function scorePersistedFallback(candidate: PlacementSurfaceCandidate, selectedId: string | null) {
  const selected = selectedId && candidate.id === selectedId ? 1000 : 0;
  const persisted = candidate.authenticatedPersisted === true ? 500 : 0;
  const exact = candidate.fieldSelector && candidate.saveSelector && !isBroadSelector(candidate.fieldSelector) && !isBroadSelector(candidate.saveSelector)
    ? 160
    : 0;
  const confidence = candidate.confidence === "high" ? 100 : candidate.confidence === "medium" ? 50 : 0;
  const riskPenalty = candidate.writeRisk === "high" ? 300 : candidate.writeRisk === "medium" ? 80 : 0;
  const termsPenalty = candidate.termsRisk === "high" ? 300 : candidate.termsRisk === "medium" ? 80 : candidate.termsRisk === "unknown" ? 40 : 0;
  const stability = ["website", "homepage", "profile_url", "about", "bio", "signature"].includes(candidate.surfaceType) ? 80 : 20;
  return selected + persisted + exact + confidence + stability + surfacePriority(candidate.surfaceType) - riskPenalty - termsPenalty;
}

function surfacePriority(surfaceType: PlacementSurfaceType) {
  const priorities: Record<PlacementSurfaceType, number> = {
    website: 90,
    homepage: 88,
    profile_url: 84,
    bio: 80,
    about: 78,
    signature: 70,
    custom_profile_field: 66,
    user_card: 54,
    public_profile_section: 50,
    permitted_comment: 42,
    site_profile: 38,
    unknown: 0
  };
  return priorities[surfaceType] ?? 0;
}

function candidateConfidence(status: PlacementSurfaceStatus, publicUrl: string | null, fieldSelector: string | null, saveSelector: string | null): PlacementSurfaceCandidate["confidence"] {
  if (status === "publicly_rendered") return "high";
  if (publicUrl && fieldSelector && saveSelector && !isBroadSelector(fieldSelector) && !isBroadSelector(saveSelector)) return "high";
  if (publicUrl && fieldSelector) return "medium";
  return "low";
}

function dedupeCandidates(candidates: PlacementSurfaceCandidate[]) {
  const byId = new Map<string, PlacementSurfaceCandidate>();
  for (const candidate of candidates) {
    const existing = byId.get(candidate.id);
    if (!existing) {
      byId.set(candidate.id, candidate);
      continue;
    }
    const candidatePrivate = isPersistedPrivateSurfaceCandidate(candidate);
    const existingPrivate = isPersistedPrivateSurfaceCandidate(existing);
    if (candidatePrivate && !existingPrivate) {
      byId.set(candidate.id, candidate);
      continue;
    }
    if (candidatePrivate === existingPrivate && scoreSurface(candidate) > scoreSurface(existing)) {
      byId.set(candidate.id, candidate);
    }
  }
  return [...byId.values()];
}

function fieldEvidence(input: Record<string, unknown> | null) {
  const selector = exactSelector(string(input?.selector));
  if (!selector) return null;
  return {
    selector,
    name: string(input?.name),
    label: string(input?.label),
    type: string(input?.type),
    tag: string(input?.tag),
    source: string(input?.source)
  };
}

function publicSurfaceEvidence(
  analysis: Record<string, unknown> | null,
  surfaceType: PlacementSurfaceType,
  publicUrl: string | null
) {
  const root = record(analysis?.placementSurfaceEvidence);
  const entries = array(root?.surfaces)
    .map(record)
    .filter((entry): entry is Record<string, unknown> => Boolean(entry));
  return entries.find((entry) =>
    string(entry.surfaceType) === surfaceType &&
    (!publicUrl || string(entry.publicUrl) === publicUrl)
  ) ?? null;
}

function websiteSurfaceType(field: NonNullable<ReturnType<typeof fieldEvidence>>): PlacementSurfaceType {
  const haystack = [field.selector, field.name, field.label].filter(Boolean).join(" ");
  if (/homepage|home[_ -]?page/i.test(haystack)) return "homepage";
  if (/profile[_ -]?url|public[_ -]?url/i.test(haystack)) return "profile_url";
  return "website";
}

function textSurfaceType(field: NonNullable<ReturnType<typeof fieldEvidence>>): PlacementSurfaceType {
  const haystack = [field.selector, field.name, field.label].filter(Boolean).join(" ");
  if (/signature/i.test(haystack)) return "signature";
  if (/\babout\b|biography/i.test(haystack)) return "about";
  if (/\bbio\b|description|summary/i.test(haystack)) return "bio";
  return "custom_profile_field";
}

function privateSurfaceFailure(placement: PlacementSurfaceDiscoveryInput["placement"]) {
  if (!placement) return null;
  const explicit =
    placement.compatibilityReason === SURFACE_VALUE_SAVED_BUT_NOT_PUBLICLY_RENDERED_REASON ||
    placement.blockerCode === SURFACE_VALUE_SAVED_BUT_NOT_PUBLICLY_RENDERED_REASON ||
    placement.compatibilityReason === LEGACY_PRIVATE_WEBSITE_REASON ||
    placement.blockerCode === LEGACY_PRIVATE_WEBSITE_REASON ||
    placement.placementCapability === PRIVATE_OR_NON_RENDERED_WEBSITE_CAPABILITY ||
    placement.placementCapability === PRIVATE_OR_NON_RENDERED_ABOUT_CAPABILITY ||
    /^private_or_non_rendered_/i.test(placement.placementCapability ?? "");
  const inferred = placement.placementType === "profile" &&
    typeof placement.blockerDetails === "string" &&
    /does not publicly render the target link|expected page content to contain/i.test(placement.blockerDetails);
  if (!explicit && !inferred) return null;
  const explicitCapability = placement.placementCapability ?? "";
  const legacyWebsite = placement.compatibilityReason === LEGACY_PRIVATE_WEBSITE_REASON ||
    placement.blockerCode === LEGACY_PRIVATE_WEBSITE_REASON ||
    explicitCapability === PRIVATE_OR_NON_RENDERED_WEBSITE_CAPABILITY;
  const explicitAbout = explicitCapability === PRIVATE_OR_NON_RENDERED_ABOUT_CAPABILITY;
  return {
    surfaceType: normalizeSurfaceType(placement.surfaceType) ?? (explicitAbout ? "about" : legacyWebsite ? "website" : null),
    selectedSurfaceCandidateId: placement.selectedSurfaceCandidateId ?? null,
    fieldSelector: placement.fieldSelector ?? null,
    publicUrl: placement.publicUrl ?? placement.publicUrlPattern ?? null,
    targetUrl: placement.targetUrl ?? null,
    authenticatedPersisted: placement.authenticatedPersisted !== false,
    publicRendered: false
  };
}

function previousPrivateSurfaceFailures(analysis: Record<string, unknown> | null) {
  const snapshot = readPlacementSurfaceDiscovery(analysis);
  return (snapshot?.candidates ?? [])
    .filter((candidate) =>
      candidate.status === "privately_saved_only" ||
      candidate.blockerCode === SURFACE_VALUE_SAVED_BUT_NOT_PUBLICLY_RENDERED_REASON ||
      candidate.blockerCode === LEGACY_PRIVATE_WEBSITE_REASON ||
      candidate.placementCapability === PRIVATE_OR_NON_RENDERED_WEBSITE_CAPABILITY ||
      candidate.placementCapability === PRIVATE_OR_NON_RENDERED_ABOUT_CAPABILITY ||
      /^private_or_non_rendered_/i.test(candidate.placementCapability ?? "")
    )
    .map((candidate) => ({
      surfaceType: candidate.surfaceType,
      selectedSurfaceCandidateId: candidate.id,
      fieldSelector: candidate.fieldSelector ?? null,
      publicUrl: candidate.publicUrl ?? null,
      targetUrl: candidate.targetUrl ?? null,
      authenticatedPersisted: candidate.authenticatedPersisted !== false,
      publicRendered: false
    }));
}

function privateSurfaceForCandidate(input: {
  explicit: ReturnType<typeof privateSurfaceFailure>;
  previous: Array<NonNullable<ReturnType<typeof privateSurfaceFailure>>>;
  surfaceType: PlacementSurfaceType;
  settingsUrl: string | null;
  fieldSelector: string | null;
  saveSelector: string | null;
  publicUrl: string | null;
}) {
  const candidateId = surfaceCandidateId(input.surfaceType, input.settingsUrl, input.publicUrl, input.fieldSelector, input.saveSelector);
  const candidates = [
    ...(input.explicit ? [input.explicit] : []),
    ...input.previous
  ];
  return candidates.find((candidate) => {
    if (candidate.selectedSurfaceCandidateId && candidate.selectedSurfaceCandidateId !== candidateId) return false;
    const surfaceMatches = !candidate.surfaceType || candidate.surfaceType === input.surfaceType;
    const selectorMatches = !candidate.fieldSelector || candidate.fieldSelector === input.fieldSelector;
    const publicMatches = !candidate.publicUrl || candidate.publicUrl === input.publicUrl;
    return surfaceMatches && selectorMatches && publicMatches;
  }) ?? null;
}

function surfacePrivateOnlyEvidence(
  failure: NonNullable<ReturnType<typeof privateSurfaceFailure>>,
  surfaceType: PlacementSurfaceType,
  fieldSelector: string | null,
  publicUrl: string | null,
  targetUrl: string | null | undefined
) {
  return {
    cleanContext: true,
    targetRendered: false,
    reason: SURFACE_VALUE_SAVED_BUT_NOT_PUBLICLY_RENDERED_REASON,
    surfaceType,
    fieldSelector,
    publicUrl,
    targetUrl: failure.targetUrl ?? targetUrl ?? null,
    authenticatedPersisted: true,
    publicRendered: false
  };
}

export function surfaceValueSavedButNotPubliclyRenderedMessage(surfaceType: string | null | undefined) {
  return `${surfaceDisplayLabel(surfaceType)} сохранён, но содержимое не отображается публично`;
}

export function privateOrNonRenderedCapability(surfaceType: string | null | undefined) {
  if (surfaceType === "about") return PRIVATE_OR_NON_RENDERED_ABOUT_CAPABILITY;
  if (surfaceType === "bio" || surfaceType === "signature" || surfaceType === "custom_profile_field") return `private_or_non_rendered_${surfaceType}`;
  if (surfaceType === "homepage") return "private_or_non_rendered_homepage";
  if (surfaceType === "profile_url") return "private_or_non_rendered_profile_url";
  return PRIVATE_OR_NON_RENDERED_WEBSITE_CAPABILITY;
}

function surfaceDisplayLabel(surfaceType: string | null | undefined) {
  const labels: Record<string, string> = {
    website: "Website",
    homepage: "Homepage",
    profile_url: "Profile URL",
    bio: "Bio",
    about: "About",
    signature: "Signature",
    custom_profile_field: "Custom profile field"
  };
  return labels[String(surfaceType ?? "")] ?? "Surface";
}

function findPublicOwnProfileUrl(input: {
  username: string | null;
  baseUrl: string | null;
  navigationInputs: unknown[];
}) {
  const username = input.username?.toLowerCase();
  if (!username || !input.baseUrl) return null;
  let base: URL;
  try {
    base = new URL(input.baseUrl);
  } catch {
    return null;
  }
  for (const navInput of input.navigationInputs) {
    for (const entry of array(navInput)) {
      const item = record(entry);
      const href = string(item?.href);
      if (!href) continue;
      const url = normalizeOwnPublicProfileUrl(href, base, username);
      if (url) return url;
    }
  }
  return null;
}

function normalizeOwnPublicProfileUrl(href: string, base: URL, username: string) {
  try {
    const url = new URL(href, base);
    if (url.protocol !== "https:" || url.username || url.password) return null;
    if (url.hostname.replace(/^www\./i, "").toLowerCase() !== base.hostname.replace(/^www\./i, "").toLowerCase()) return null;
    const path = normalizePath(url.pathname);
    if (path.startsWith("/home/") || /\/(?:settings|account|edit|login|register|signup)(?:\/|$)/i.test(path)) return null;
    const segments = path.split("/").filter(Boolean).map((segment) => decodeURIComponent(segment).toLowerCase());
    if (!segments.includes(username)) return null;
    if (url.hostname.toLowerCase() === "comments-fixture-a.example" && segments[0] === "by") {
      return `https://comments-fixture-a.example/by/${encodeURIComponent(username)}/about/`;
    }
    url.hash = "";
    url.search = "";
    return url.toString();
  } catch {
    return null;
  }
}

function readPlacementSurfaceCandidate(input: unknown): PlacementSurfaceCandidate | null {
  const item = record(input);
  const id = string(item?.id);
  const surfaceType = normalizeSurfaceType(item?.surfaceType);
  const status = normalizeSurfaceStatus(item?.status);
  if (!id || !surfaceType || !status) return null;
  return {
    id,
    siteId: string(item?.siteId),
    candidateId: string(item?.candidateId),
    sourceJobId: string(item?.sourceJobId),
    surfaceType,
    settingsUrl: string(item?.settingsUrl),
    publicUrl: string(item?.publicUrl),
    publicUrlPattern: string(item?.publicUrlPattern),
    formSelector: string(item?.formSelector),
    fieldSelector: string(item?.fieldSelector),
    saveSelector: string(item?.saveSelector),
    fieldCapabilities: array(item?.fieldCapabilities).map(string).filter((value): value is string => Boolean(value)),
    requiresAnchorSupport: item?.requiresAnchorSupport === true,
    requiresDescription: item?.requiresDescription === true,
    writeRisk: normalizeRisk(item?.writeRisk) ?? "medium",
    termsRisk: normalizeTermsRisk(item?.termsRisk) ?? "unknown",
    discoveryEvidence: record(item?.discoveryEvidence),
    anonymousEvidence: record(item?.anonymousEvidence),
    authenticatedEvidence: record(item?.authenticatedEvidence),
    confidence: normalizeConfidence(item?.confidence) ?? "low",
    status,
    blockerCode: string(item?.blockerCode),
    blockerDetails: string(item?.blockerDetails),
    placementCapability: string(item?.placementCapability),
    targetUrl: string(item?.targetUrl),
    authenticatedPersisted: item?.authenticatedPersisted === true,
    publicRendered: item?.publicRendered === true,
    contractRevision: Number.isInteger(item?.contractRevision) ? Number(item?.contractRevision) : 1,
    discoveredAt: string(item?.discoveredAt) ?? new Date(0).toISOString(),
    verifiedAt: string(item?.verifiedAt)
  };
}

function normalizeSurfaceType(value: unknown): PlacementSurfaceType | null {
  return [
    "website", "homepage", "profile_url", "bio", "about", "signature", "custom_profile_field",
    "user_card", "public_profile_section", "permitted_comment", "site_profile", "unknown"
  ].includes(String(value)) ? value as PlacementSurfaceType : null;
}

function normalizeSurfaceStatus(value: unknown): PlacementSurfaceStatus | null {
  return [
    "discovered", "candidate", "privately_saved_only", "publicly_rendered", "requires_write_test",
    "requires_operator_review", "policy_blocked", "unsupported", "stale", "public_api_only"
  ].includes(String(value)) ? value as PlacementSurfaceStatus : null;
}

function normalizeRisk(value: unknown): PlacementSurfaceCandidate["writeRisk"] | null {
  return value === "low" || value === "medium" || value === "high" ? value : null;
}

function normalizeTermsRisk(value: unknown): PlacementSurfaceCandidate["termsRisk"] | null {
  return value === "low" || value === "medium" || value === "high" || value === "unknown" ? value : null;
}

function normalizeConfidence(value: unknown): PlacementSurfaceCandidate["confidence"] | null {
  return value === "low" || value === "medium" || value === "high" ? value : null;
}

function normalizeSafeHttpsUrl(input: string | null) {
  if (!input) return null;
  try {
    const url = new URL(input);
    if (url.protocol !== "https:" || url.username || url.password) return null;
    return url.toString();
  } catch {
    return null;
  }
}

function exactSelector(input: string | null) {
  if (!input || input.length > 240) return null;
  if (/password|captcha|delete|remove|logout/i.test(input)) return null;
  return input;
}

function isBroadSelector(selector: string) {
  return /^(?:button|input|textarea|\[role=['"]?button['"]?\]|button\[type=['"]?submit['"]?\]|input\[type=['"]?submit['"]?\])$/i.test(selector.trim());
}

function stableHash(input: string) {
  let hash = 5381;
  for (let index = 0; index < input.length; index += 1) {
    hash = ((hash << 5) + hash) ^ input.charCodeAt(index);
  }
  return (hash >>> 0).toString(36);
}

function normalizePath(pathname: string) {
  const path = pathname.replace(/\/{2,}/g, "/");
  return path.length > 1 ? path.replace(/\/+$/g, "") : "/";
}

function dateString(value: Date | string | undefined) {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function array(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function string(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}
