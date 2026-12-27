import type { SiteIntakeAnalysisResult, SiteRegistrationMap } from "./site-intake-analysis";
import type { LearningCandidatePreflight } from "./learning-candidate-preflight";
import { getSiteCandidateRegistrationGate } from "./site-candidate-test-gate";
import { exactNodebbRegistrationFamilyContract, hasDeclaredNodebbEngineMarker } from "./nodebb-family-contract";
import {
  resolveRegistrationRouteEvidenceMerge,
  sanitizeAnalysisRouteStateForPersistence,
  sanitizeRegistrationMapRouteStateForPersistence
} from "./registration-route-evidence";
import {
  discoverPlacementSurfaceCandidates,
  evaluatePersistedPlacementFallbackReadiness,
  isRunnableSurfaceCandidate,
  rankPlacementSurfaceCandidates,
  readPlacementSurfaceDiscovery,
  type PlacementSurfaceCandidate,
  type PlacementSurfaceType
} from "./placement-surface-discovery";
import {
  allowsPersistedFallbackPlacement,
  derivedPublicLinkClass,
  derivePlacementOutcome,
  isPersistedPlacementStatus,
  normalizePlacementPersistenceStatus,
  normalizePublicVisibilityStatus,
  placementQualityFromOutcome,
  placementUsesPersistedProfileEvidence,
  readPlacementSuccessPolicy,
  requiresPublicSurfaceExhaustion,
  type PlacementOutcome,
  type PlacementPersistenceStatus,
  type PlacementQuality,
  type PlacementSuccessPolicy,
  type PublicVisibilityStatus
} from "./placement-success-policy";
import {
  normalizePlacementTypeHint,
  buildSitePreparationMetadata,
  withSitePreparationMetadata,
  withSitePreparationSchemaMetadata,
  withSitePreparationRegistrationMetadata,
  readSitePreparationRegistration,
  withSitePreparationPlacementMetadata,
  readSitePreparationPlacement,
  readRecord,
  stringValue,
  normalizeSurfaceType,
  type PlacementTypeHint,
  type SitePreparationOperatorInput,
  type SitePreparationMetadata,
  type SitePreparationRegistrationStatus,
  type SitePreparationRegistrationState,
  type SitePreparationPlacementStatus,
  type SitePreparationPlacementState
} from "./site-preparation-metadata";

export {
  normalizePlacementTypeHint,
  buildSitePreparationMetadata,
  withSitePreparationMetadata,
  withSitePreparationSchemaMetadata,
  withSitePreparationRegistrationMetadata,
  readSitePreparationRegistration,
  withSitePreparationPlacementMetadata,
  readSitePreparationPlacement
};

export type {
  PlacementTypeHint,
  SitePreparationOperatorInput,
  SitePreparationMetadata,
  SitePreparationRegistrationStatus,
  SitePreparationRegistrationState,
  SitePreparationPlacementStatus,
  SitePreparationPlacementState
};

export interface SitePreparationRegistrationRuntime {
  availableEmailAccountMasked?: string | null;
  activeJob?: {
    id: string;
    projectId: string;
    status: string;
    attempt: number;
    startedAt?: Date | string | null;
    finishedAt?: Date | string | null;
    emailAccountMasked?: string | null;
  } | null;
}

export const SURFACE_VALUE_SAVED_BUT_NOT_PUBLICLY_RENDERED_REASON = "surface_value_saved_but_not_publicly_rendered";
export const PROFILE_FIELD_SAVED_BUT_NOT_PUBLICLY_RENDERED_REASON = "profile_field_saved_but_not_publicly_rendered";
export const PRIVATE_OR_NON_RENDERED_WEBSITE_CAPABILITY = "private_or_non_rendered_website";
export const PRIVATE_OR_NON_RENDERED_ABOUT_CAPABILITY = "private_or_non_rendered_about";
export const PROFILE_FIELD_SAVED_BUT_NOT_PUBLICLY_RENDERED_MESSAGE =
  "Поле Website сохранено, но ссылка не отображается публично";

export interface SitePreparationPlacementRuntime {
  activeDiscoveryJob?: SitePreparationRuntimeJob | null;
  activePlacementJob?: SitePreparationRuntimeJob | null;
  latestPlacement?: {
    jobId: string;
    placedUrl: string;
    status: string;
    publicLinkClass?: string | null;
    publicLinkReason?: string | null;
    publicLinkVerifiedAt?: Date | string | null;
  } | null;
  promotionEvidenceJob?: SitePreparationPromotionEvidenceJob | null;
}

interface SitePreparationRuntimeJob {
  id: string;
  projectId: string;
  status: string;
  attempt: number;
  startedAt?: Date | string | null;
  finishedAt?: Date | string | null;
}

export interface SitePreparationPromotionEvidenceJob {
  id: string;
  siteId: string;
  selectionReason?: string | null;
  targetLink?: {
    url?: string | null;
    anchor?: string | null;
  } | null;
  placement?: {
    jobId?: string | null;
    siteId?: string | null;
    status?: string | null;
    publicLinkClass?: string | null;
  } | null;
}

export interface SitePreparationView {
  preparationReady: boolean;
  site: {
    id: string;
    domain: string;
    url: string;
    status: string;
    automationAllowed: boolean;
    publicLinkClass?: string | null;
    publicLinkVerifiedAt?: string | null;
    publicLinkSourceJobId?: string | null;
  } | null;
  sourceUrl: string;
  finalUrl: string | null;
  domain: string;
  targetUrl: string | null;
  anchor: string | null;
  placementTypeHint: PlacementTypeHint;
  exampleUrl: string | null;
  instruction: string | null;
  currentStage: string;
  findings: string[];
  blocker: string | null;
  blockers: string[];
  nextAction: string;
  confidence: string | null;
  screenshotPath: string | null;
  tracePath: string | null;
  lastCheckedAt: string | null;
  registration: {
    status: SitePreparationRegistrationStatus;
    confirmedByOperator: boolean;
    confirmedByUserId: string | null;
    termsAccepted: boolean;
    termsReference: string | null;
    canConfirm: boolean;
    canRetry: boolean;
    canCancel: boolean;
    domain: string;
    registrationUrl: string | null;
    detectedFields: string[];
    emailAccountMasked: string | null;
    expectedUsername: string | null;
    captchaType: string | null;
    captchaProvider: string | null;
    captchaSolveRequired: boolean;
    captchaSolveConfirmed: boolean;
    estimatedCaptchaCostUsd: string | null;
    requiresProxy: boolean;
    verificationEmailExpected: boolean;
    blockers: string[];
    jobId: string | null;
    projectId: string | null;
    attemptCount: number;
    startedAt: string | null;
    completedAt: string | null;
    nextAction: string;
    warning: string;
    timeline: Array<{
      key: SitePreparationRegistrationStatus;
      label: string;
      state: "pending" | "current" | "done" | "blocked";
    }>;
  };
  placement: {
    status: SitePreparationPlacementStatus;
    placementType: PlacementTypeHint;
    canDiscover: boolean;
    canConfirm: boolean;
    canRetry: boolean;
    canCancel: boolean;
    canPromote: boolean;
    discoveryJobId: string | null;
    placementJobId: string | null;
    smokeJobId: string | null;
    projectId: string | null;
    scenarioId: string | null;
    targetUrl: string | null;
    anchor: string | null;
    description: string | null;
    discoveredSurface: string | null;
    publicUrlPattern: string | null;
    placedUrl: string | null;
    publicLinkClass: string | null;
    placementSuccessPolicy: PlacementSuccessPolicy;
    placementPersistenceStatus: PlacementPersistenceStatus;
    publicVisibilityStatus: PublicVisibilityStatus;
    companyInformationSaved: boolean;
    publiclyVisible: boolean;
    publicLinkVerified: boolean;
    placementOutcome: PlacementOutcome;
    placementQuality: PlacementQuality;
    fallbackUsed: boolean;
    publicCandidatesRemaining: number;
    persistedFallbackSurfaceType: string | null;
    canReconcilePersistedPlacement: boolean;
    verificationStatus: string | null;
    confirmedByOperator: boolean;
    placementWriteConfirmed: boolean;
    termsAccepted: boolean;
    compatibilityReason: string | null;
    placementCapability: string | null;
    selectedSurfaceCandidateId: string | null;
    surfaceCandidates: PlacementSurfaceCandidate[];
    attemptCount: number;
    startedAt: string | null;
    completedAt: string | null;
    blockers: string[];
    nextAction: string;
    warning: string;
    artifacts: NonNullable<SitePreparationPlacementState["artifacts"]>;
    timeline: Array<{
      key: SitePreparationPlacementStatus;
      label: string;
      state: "pending" | "current" | "done" | "blocked";
    }>;
  };
  diagnostics: {
    batchId: string;
    candidateId: string;
    scenarioId: string | null;
    candidateStatus: string;
    candidateTestStatus: string;
    route: string;
    routeReasons: string[];
    smokeStatus: string | null;
    hasSitePreparationMetadata: boolean;
  };
}

export function shouldRunSitePreparationBrowserFallback(analysis: unknown, sourceUrl?: string) {
  const value = readRecord(analysis);
  const map = readRecord(value?.registrationMap);
  const fields = readRecord(map?.fields);
  const blockers = readArray(map?.blockers).map(readRecord).filter((item): item is Record<string, unknown> => Boolean(item));
  const reasons: string[] = [];
  const confidence = stringValue(value?.confidence);
  const registrationDetected = readRecord(value?.capabilities)?.registrationFormDetected === true;
  const fieldSource = (field: string) => stringValue(readRecord(fields?.[field])?.source);
  const hasDetectedEmail = fieldSource("email") === "detected";
  const hasDetectedPassword = fieldSource("password") === "detected";

  if (confidence === "low") reasons.push("low_confidence");
  if (stringValue(value?.source) === "url_fallback" || !value?.httpStatus) reasons.push("insufficient_html");
  if (!registrationDetected || blockers.some((blocker) => stringValue(blocker.type) === "missing_registration_form")) {
    reasons.push("missing_registration_form");
  }
  if (!hasDetectedEmail && readRecord(fields?.email)) reasons.push("unverified_registration_selector:email");
  if (!hasDetectedPassword && readRecord(fields?.password)) reasons.push("unverified_registration_selector:password");
  if (isVerificationInterstitial(value)) reasons.push("verification_or_interstitial_page");
  if (isSuspiciousRedirect(sourceUrl, stringValue(value?.fetchedUrl) ?? undefined)) reasons.push("suspicious_redirect");

  const reliable =
    confidence === "high" &&
    registrationDetected &&
    hasDetectedEmail &&
    hasDetectedPassword &&
    !blockers.some((blocker) => stringValue(blocker.severity) === "manual_review");

  return {
    shouldRun: !reliable && reasons.length > 0,
    reasons: [...new Set(reasons)]
  };
}

export function mergeSitePreparationBrowserAnalysis(
  existingAnalysis: unknown,
  browserResult: SiteIntakeAnalysisResult,
  probe: LearningCandidatePreflight,
  metadata: SitePreparationMetadata
) {
  const existing = readRecord(existingAnalysis) ?? {};
  const fresh = browserResult.analysis as unknown as Record<string, unknown>;
  const existingRegistration = readRecord(existing.registrationMap) ?? {};
  const freshRegistration = readRecord(fresh.registrationMap) ?? {};
  const persistedExisting = sanitizeAnalysisRouteStateForPersistence(existing);
  const persistedFresh = sanitizeAnalysisRouteStateForPersistence(fresh);
  const persistedExistingRegistration = sanitizeRegistrationMapRouteStateForPersistence(existingRegistration);
  const persistedFreshRegistration = sanitizeRegistrationMapRouteStateForPersistence(freshRegistration);
  const browserAnalysis = buildBrowserAnalysisDiagnostic(fresh, probe);
  const browserArtifacts = readRecord(browserAnalysis.artifacts);
  const browserError = readRecord(browserAnalysis.error)?.message;
  const browserFallbackStatus = stringValue(browserAnalysis.status) === "failed" ? "failed" : "completed";
  const mergedDiscoveredEntryLinks = mergeDiscoveredEntryLinks(
    persistedExistingRegistration.discoveredEntryLinks,
    persistedFreshRegistration.discoveredEntryLinks
  );
  const durableDiscoveredEntryLinks = mergeDiscoveredEntryLinks(
    persistedExistingRegistration.discoveredEntryLinks,
    undefined
  );
  const routeDecision = resolveRegistrationRouteEvidenceMerge(
    existing,
    fresh,
    { probeStatus: probe.status, checkedAt: probe.checkedAt }
  );
  const registrationMap: Record<string, unknown> = routeDecision.acceptedFresh
    ? { ...persistedExistingRegistration, ...persistedFreshRegistration, discoveredEntryLinks: mergedDiscoveredEntryLinks }
    : {
        ...persistedExistingRegistration,
        ...(Object.prototype.hasOwnProperty.call(persistedFreshRegistration, "blockers")
          ? { blockers: persistedFreshRegistration.blockers }
          : {}),
        discoveredEntryLinks: durableDiscoveredEntryLinks
      };
  if (routeDecision.registrationUrl && routeDecision.registrationRouteEvidence) {
    registrationMap.registrationUrl = routeDecision.registrationUrl;
    registrationMap.registrationRouteEvidence = routeDecision.registrationRouteEvidence;
  } else {
    delete registrationMap.registrationUrl;
    delete registrationMap.registrationRouteEvidence;
  }
  const merged = {
    ...persistedExisting,
    staticAnalysis: readRecord(persistedExisting.staticAnalysis) ?? buildStaticAnalysisDiagnostic(persistedExisting),
    ...persistedFresh,
    registrationMap,
    browserAnalysis,
    learningPreflight: {
      ...probe,
      strategyVersion: 2
    }
  };
  return {
    analysis: sanitizeAnalysisRouteStateForPersistence(withSitePreparationMetadata(merged, {
      ...metadata,
      browserFallback: {
        status: browserFallbackStatus,
        reason: stringValue(browserError) ?? probe.reason,
        checkedAt: stringValue(browserAnalysis.checkedAt) ?? probe.checkedAt,
        selectedUrl: stringValue(browserAnalysis.finalUrl) ?? probe.fetchedUrl,
        ...(stringValue(browserArtifacts?.screenshotPath) ? { screenshotPath: stringValue(browserArtifacts?.screenshotPath)! } : {}),
        ...(stringValue(browserArtifacts?.tracePath) ? { tracePath: stringValue(browserArtifacts?.tracePath)! } : {})
      }
    })),
    draftSchema: withSitePreparationSchemaMetadata(browserResult.draftSchema, metadata)
  };
}

export function buildSitePreparationView(input: {
  batchId: string;
  batch?: {
    targetUrl?: string | null;
    anchor?: string | null;
    description?: string | null;
  } | null;
  registrationRuntime?: SitePreparationRegistrationRuntime;
  placementRuntime?: SitePreparationPlacementRuntime;
  candidate: {
    id: string;
    url: string;
    domain: string;
    status: string;
    testStatus: string;
    requestedTests?: number;
    passedTests?: number;
    failedTests?: number;
    manualReviewTests?: number;
    analysis: unknown;
    reason: string | null;
    updatedAt: Date | string;
    site?: {
      id: string;
      domain: string;
      url: string;
      status: string;
      automationAllowed: boolean;
      publicLinkClass?: string | null;
      publicLinkReason?: string | null;
      publicLinkVerifiedAt?: Date | string | null;
      publicLinkSourceJobId?: string | null;
    } | null;
    scenario?: {
      id: string;
      status?: string | null;
      lastSmokeStatus?: string | null;
      lastSmokeJobId?: string | null;
      lastSmokeAt?: Date | string | null;
      lastSmokeMessage?: string | null;
    } | null;
  };
}) : SitePreparationView {
  const analysis = readRecord(input.candidate.analysis);
  const sitePreparation = readRecord(analysis?.sitePreparation);
  const preparationReady = Boolean(sitePreparation);
  const registrationMap = readRecord(analysis?.registrationMap);
  const route = parseCandidateRoute(input.candidate.reason);
  const blockers = readArray(registrationMap?.blockers)
    .map(readRecord)
    .filter((item): item is Record<string, unknown> => Boolean(item))
    .map((blocker) => stringValue(blocker.message) ?? stringValue(blocker.type) ?? "Unknown blocker");
  const fallbackBlocker = fallbackBlockerMessage(sitePreparation);
  if (fallbackBlocker) blockers.unshift(fallbackBlocker);
  const findings = buildFindings(analysis, registrationMap);
  const fallback = readRecord(sitePreparation?.browserFallback);
  const browserArtifacts = readRecord(readRecord(analysis?.browserAnalysis)?.artifacts);
  const checkedAt = stringValue(fallback?.checkedAt) ??
    stringValue(readRecord(analysis?.learningPreflight)?.checkedAt) ??
    stringValue(readRecord(analysis?.browserAnalysis)?.checkedAt) ??
    new Date(input.candidate.updatedAt).toISOString();
  const fallbackNextAction = nextActionForStage(input.candidate.status, analysis, route.route);
  const missingPreparationMessage = "Сначала выполните подготовку площадки.";
  if (!preparationReady) blockers.unshift(missingPreparationMessage);
  const registration = buildRegistrationView({
    candidateId: input.candidate.id,
    domain: input.candidate.site?.domain ?? input.candidate.domain,
    analysis,
    registrationMap,
    blockers,
    route,
    preparationReady,
    runtime: input.registrationRuntime
  });
  const placement = buildPlacementView({
    candidateId: input.candidate.id,
    requestedTests: input.candidate.requestedTests,
    passedTests: input.candidate.passedTests,
    failedTests: input.candidate.failedTests,
    manualReviewTests: input.candidate.manualReviewTests,
    analysis,
    registration,
    placementTypeHint: normalizePlacementTypeHint(sitePreparation?.placementTypeHint),
    site: input.candidate.site ?? null,
    scenario: input.candidate.scenario ?? null,
    batch: input.batch ?? null,
    runtime: input.placementRuntime
  });

  return {
    preparationReady,
    site: input.candidate.site
      ? {
          id: input.candidate.site.id,
          domain: input.candidate.site.domain,
          url: input.candidate.site.url,
          status: input.candidate.site.status,
          automationAllowed: input.candidate.site.automationAllowed,
          publicLinkClass: input.candidate.site.publicLinkClass ?? null,
          publicLinkVerifiedAt: dateString(input.candidate.site.publicLinkVerifiedAt),
          publicLinkSourceJobId: input.candidate.site.publicLinkSourceJobId ?? null
        }
      : null,
    sourceUrl: input.candidate.url,
    finalUrl: stringValue(analysis?.fetchedUrl) ?? stringValue(registrationMap?.registrationUrl),
    domain: input.candidate.site?.domain ?? input.candidate.domain,
    targetUrl: stringValue(input.batch?.targetUrl),
    anchor: stringValue(input.batch?.anchor),
    placementTypeHint: normalizePlacementTypeHint(sitePreparation?.placementTypeHint),
    exampleUrl: stringValue(sitePreparation?.exampleUrl),
    instruction: stringValue(sitePreparation?.instruction),
    currentStage: resolvePreparationStage(input.candidate.status, analysis, route.route),
    findings,
    blocker: blockers[0] ?? null,
    blockers,
    nextAction: !preparationReady ? missingPreparationMessage : fallbackStatus(sitePreparation) === "failed" ? fallbackNextAction : route.nextAction || fallbackNextAction,
    confidence: stringValue(analysis?.confidence),
    screenshotPath: stringValue(fallback?.screenshotPath) ?? stringValue(browserArtifacts?.screenshotPath),
    tracePath: stringValue(fallback?.tracePath) ?? stringValue(browserArtifacts?.tracePath),
    lastCheckedAt: checkedAt,
    registration,
    placement,
    diagnostics: {
      batchId: input.batchId,
      candidateId: input.candidate.id,
      scenarioId: input.candidate.scenario?.id ?? null,
      candidateStatus: input.candidate.status,
      candidateTestStatus: input.candidate.testStatus,
      route: route.route,
      routeReasons: route.reasons,
      smokeStatus: input.candidate.scenario?.lastSmokeStatus ?? null,
      hasSitePreparationMetadata: preparationReady
    }
  };
}

function buildPlacementView(input: {
  candidateId: string;
  requestedTests?: number;
  passedTests?: number;
  failedTests?: number;
  manualReviewTests?: number;
  analysis: Record<string, unknown> | null;
  registration: SitePreparationView["registration"];
  placementTypeHint: PlacementTypeHint;
  site: {
    id: string;
    status: string;
    publicLinkClass?: string | null;
    publicLinkReason?: string | null;
    publicLinkSourceJobId?: string | null;
  } | null;
  scenario: {
    id: string;
    status?: string | null;
    lastSmokeStatus?: string | null;
    lastSmokeJobId?: string | null;
    lastSmokeAt?: Date | string | null;
    lastSmokeMessage?: string | null;
  } | null;
  batch: {
    targetUrl?: string | null;
    anchor?: string | null;
    description?: string | null;
  } | null;
  runtime?: SitePreparationPlacementRuntime;
}): SitePreparationView["placement"] {
  const stored = readSitePreparationPlacement(input.analysis);
  const activeDiscovery = input.runtime?.activeDiscoveryJob ?? null;
  const activePlacement = input.runtime?.activePlacementJob ?? null;
  const latestPlacement = input.runtime?.latestPlacement ?? null;
  const placementSuccessPolicy = stored?.placementSuccessPolicy ?? readPlacementSuccessPolicy();
  const promotionEvidenceFailure = sitePreparationPromotionEvidenceFailure({
    candidateId: input.candidateId,
    placementSuccessPolicy,
    requestedTests: input.requestedTests,
    passedTests: input.passedTests,
    failedTests: input.failedTests,
    manualReviewTests: input.manualReviewTests,
    site: input.site,
    scenario: input.scenario,
    batch: input.batch,
    placement: stored,
    evidenceJob: input.runtime?.promotionEvidenceJob ?? null
  });
  const effectiveStatus = resolvePlacementStatus({
    stored,
    registrationStatus: input.registration.status,
    activeDiscovery,
    activePlacement,
    site: input.site,
    scenario: input.scenario,
    promotionReady: promotionEvidenceFailure === null
  });
  const placementType = normalizePlacementTypeHint(stored?.placementType ?? input.placementTypeHint);
  const shouldSurfacePromotionFailure = Boolean(
    promotionEvidenceFailure &&
      effectiveStatus !== "active" &&
      (
        stored?.status === "ready_for_promotion" ||
        input.scenario?.lastSmokeStatus === "succeeded" ||
        input.site?.publicLinkClass ||
        latestPlacement?.publicLinkClass
      )
  );
  const compatibility = classifySurfaceValueSavedButNotPubliclyRendered(input.analysis, stored);
  const surfaceDiscovery = resolvePlacementSurfaceDiscovery({
    analysis: input.analysis,
    placement: stored,
    candidateId: input.candidateId,
    siteId: input.site?.id ?? null,
    sourceJobId: stored?.discoveryJobId ?? null
  });
  const fallbackReadiness = evaluatePersistedPlacementFallbackReadiness({
    analysis: input.analysis,
    placement: stored,
    candidateId: input.candidateId,
    siteId: input.site?.id ?? null,
    sourceJobId: stored?.discoveryJobId ?? null
  });
  const selectedSurface = stored?.selectedSurfaceCandidateId
    ? surfaceDiscovery.candidates.find((candidate) => candidate.id === stored.selectedSurfaceCandidateId) ?? null
    : null;
  const selectedRunnableSurface = isRunnableSurfaceCandidate(selectedSurface) ? selectedSurface : null;
  const blockerDetails = [
    compatibility ? compatibility.blockerDetails : undefined,
    compatibility ? undefined : stored?.blockerDetails,
    shouldSurfacePromotionFailure ? promotionEvidenceFailure : undefined
  ]
    .filter((value): value is string => Boolean(value));
  const storedPlacementPersistenceStatus = normalizePlacementPersistenceStatus(stored?.placementPersistenceStatus);
  const placementPersistenceStatus =
    storedPlacementPersistenceStatus !== "not_attempted"
      ? storedPlacementPersistenceStatus
      : normalizePlacementPersistenceStatus(
          stored?.authenticatedPersisted === true || compatibility?.authenticatedPersisted === true
            ? "persisted_private_or_not_rendered"
            : undefined
        );
  const storedPublicVisibilityStatus = normalizePublicVisibilityStatus(stored?.publicVisibilityStatus);
  const publicVisibilityStatus =
    storedPublicVisibilityStatus !== "not_checked"
      ? storedPublicVisibilityStatus
      : normalizePublicVisibilityStatus(compatibility ? "not_publicly_rendered" : undefined);
  const rawPublicLinkClass = latestPlacement?.publicLinkClass ?? stored?.publicLinkClass ?? input.site?.publicLinkClass ?? null;
  const publicLinkClass = derivedPublicLinkClass({
    publicLinkClass: rawPublicLinkClass,
    publicLinkReason: latestPlacement?.publicLinkReason ?? input.site?.publicLinkReason ?? null,
    publicVisibilityStatus
  });
  const placedUrl = latestPlacement?.placedUrl ?? stored?.placedUrl ?? null;
  const companyInformationSaved = isPersistedPlacementStatus(placementPersistenceStatus);
  const publiclyVisible = publicVisibilityStatus === "verified_public";
  const publicLinkVerified = ["strict_dofollow", "public_nofollow", "non_indexable"].includes(rawPublicLinkClass ?? "") ||
    publicVisibilityStatus === "verified_public";
  const derivedPlacementOutcome = stored?.placementOutcome ?? derivePlacementOutcome({
    publicLinkClass: rawPublicLinkClass,
    placementPersistenceStatus,
    publicVisibilityStatus
  });
  const placementOutcome = effectiveStatus === "placement_failed" && !companyInformationSaved
    ? "failed"
    : derivedPlacementOutcome;
  const placementQuality = stored?.placementQuality ?? placementQualityFromOutcome(placementOutcome);
  const fallbackUsed = stored?.fallbackUsed === true || (
    allowsPersistedFallbackPlacement(placementSuccessPolicy) &&
    placementOutcome === "persisted_profile" &&
    (
      placementSuccessPolicy === "persisted" ||
      fallbackReadiness.publicCandidatesExhausted
    )
  );
  const hybridFallbackBlocked =
    requiresPublicSurfaceExhaustion(placementSuccessPolicy) &&
    companyInformationSaved &&
    publicVisibilityStatus === "not_publicly_rendered" &&
    !fallbackReadiness.publicCandidatesExhausted;
  if (hybridFallbackBlocked) {
    blockerDetails.push(`Hybrid policy requires testing remaining public surface candidates before persisted fallback: ${fallbackReadiness.publicCandidatesRemaining.map((candidate) => candidate.surfaceType).join(", ")}`);
  }
  const canReconcilePersistedPlacement =
    allowsPersistedFallbackPlacement(placementSuccessPolicy) &&
    !latestPlacement &&
    Boolean(stored?.placementJobId ?? stored?.smokeJobId) &&
    companyInformationSaved &&
    publicVisibilityStatus === "not_publicly_rendered" &&
    !hybridFallbackBlocked;
  const discoveryArtifacts = readRecord(readRecord(input.analysis?.authenticatedMapping)?.evidence);
  const storedArtifacts = stored?.artifacts ?? {};

  return {
    status: effectiveStatus,
    placementType,
    canDiscover: ["account_ready", "placement_discovery_ready", "needs_operator_input", "placement_failed", "cancelled"].includes(effectiveStatus) &&
      ["account_ready", "placement_discovery_ready"].includes(input.registration.status) &&
      !activeDiscovery &&
      !activePlacement,
    canConfirm: ["waiting_for_placement_confirmation", "placement_ready"].includes(effectiveStatus) &&
      Boolean(selectedRunnableSurface) &&
      !activeDiscovery &&
      !activePlacement,
    canRetry: ["needs_operator_input", "placement_failed", "cancelled"].includes(effectiveStatus) &&
      !compatibility &&
      !activeDiscovery &&
      !activePlacement,
    canCancel: Boolean(activeDiscovery || activePlacement),
    canPromote: effectiveStatus === "ready_for_promotion",
    discoveryJobId: activeDiscovery?.id ?? stored?.discoveryJobId ?? null,
    placementJobId: activePlacement?.id ?? stored?.placementJobId ?? null,
    smokeJobId: stored?.smokeJobId ?? activePlacement?.id ?? null,
    projectId: activePlacement?.projectId ?? activeDiscovery?.projectId ?? stored?.projectId ?? null,
    scenarioId: stored?.scenarioId ?? input.scenario?.id ?? null,
    targetUrl: stored?.targetUrl ?? stringValue(input.batch?.targetUrl),
    anchor: stored?.anchor ?? stringValue(input.batch?.anchor),
    description: stored?.description ?? stringValue(input.batch?.description),
    discoveredSurface: stored?.discoveredSurface ?? inferredDiscoveredSurface(input.analysis),
    publicUrlPattern: stored?.publicUrlPattern ?? stringValue(readRecord(input.analysis?.authenticatedPlacementMap)?.profileUrl),
    selectedSurfaceCandidateId: stored?.selectedSurfaceCandidateId ?? null,
    surfaceCandidates: surfaceDiscovery.candidates,
    placedUrl,
    publicLinkClass,
    placementSuccessPolicy,
    placementPersistenceStatus,
    publicVisibilityStatus,
    companyInformationSaved,
    publiclyVisible,
    publicLinkVerified,
    placementOutcome,
    placementQuality,
    fallbackUsed,
    publicCandidatesRemaining: fallbackReadiness.publicCandidatesRemaining.length,
    persistedFallbackSurfaceType: fallbackReadiness.persistedFallbackCandidate?.surfaceType ?? null,
    canReconcilePersistedPlacement,
    verificationStatus: stored?.verificationStatus ?? verificationStatusFromSmoke(input.scenario?.lastSmokeStatus, publicLinkClass),
    confirmedByOperator: stored?.confirmedByOperator === true,
    placementWriteConfirmed: stored?.placementWriteConfirmed === true,
    termsAccepted: stored?.termsAccepted === true,
    attemptCount: activePlacement?.attempt ?? stored?.attemptCount ?? 0,
    startedAt: dateString(activePlacement?.startedAt ?? activeDiscovery?.startedAt) ?? stored?.startedAt ?? null,
    completedAt: dateString(activePlacement?.finishedAt ?? activeDiscovery?.finishedAt ?? latestPlacement?.publicLinkVerifiedAt) ?? stored?.completedAt ?? null,
    blockers: [...new Set(blockerDetails)],
    compatibilityReason: compatibility?.compatibilityReason ?? stored?.compatibilityReason ?? null,
    placementCapability: compatibility?.placementCapability ?? stored?.placementCapability ?? null,
    nextAction: stored?.nextAction ?? defaultPlacementNextAction(effectiveStatus, placementSuccessPolicy, publicVisibilityStatus),
    warning: "Размещение является реальной внешней записью. Оно разрешено только после отдельного подтверждения размещения и принятия условий; active выполняется отдельной promotion-кнопкой.",
    artifacts: {
      discoveryScreenshotPath: storedArtifacts.discoveryScreenshotPath ?? stringValue(readRecord(input.analysis?.authenticatedMapping)?.screenshotPath),
      discoveryTracePath: storedArtifacts.discoveryTracePath ?? stringValue(readRecord(input.analysis?.authenticatedMapping)?.tracePath),
      placementScreenshotPath: storedArtifacts.placementScreenshotPath,
      placementTracePath: storedArtifacts.placementTracePath,
      publicVerificationScreenshotPath: storedArtifacts.publicVerificationScreenshotPath,
      logPath: storedArtifacts.logPath ?? stringValue(discoveryArtifacts?.logPath)
    },
    timeline: placementTimeline(effectiveStatus)
  };
}

export function classifySurfaceValueSavedButNotPubliclyRendered(
  analysis: unknown,
  placement: Pick<
    SitePreparationPlacementState,
    | "placementType"
    | "blockerCode"
    | "blockerDetails"
    | "compatibilityReason"
    | "placementCapability"
    | "selectedSurfaceCandidateId"
    | "surfaceType"
    | "fieldSelector"
    | "publicUrl"
    | "publicUrlPattern"
    | "targetUrl"
    | "discoveredSurface"
  > | null
) {
  if (!placement) return null;
  const explicitSurfaceFailure =
    placement.blockerCode === SURFACE_VALUE_SAVED_BUT_NOT_PUBLICLY_RENDERED_REASON ||
    placement.compatibilityReason === SURFACE_VALUE_SAVED_BUT_NOT_PUBLICLY_RENDERED_REASON ||
    placement.blockerCode === PROFILE_FIELD_SAVED_BUT_NOT_PUBLICLY_RENDERED_REASON ||
    placement.compatibilityReason === PROFILE_FIELD_SAVED_BUT_NOT_PUBLICLY_RENDERED_REASON ||
    placement.placementCapability === PRIVATE_OR_NON_RENDERED_WEBSITE_CAPABILITY ||
    placement.placementCapability === PRIVATE_OR_NON_RENDERED_ABOUT_CAPABILITY ||
    /^private_or_non_rendered_/i.test(placement.placementCapability ?? "");
  const inferredSurfaceFailure =
    placement.placementType === "profile" &&
    isPublicTargetMissingFailure(placement.blockerDetails) &&
    Boolean(resolveSurfaceFailureCandidate(analysis, placement) ?? hasAuthenticatedWebsiteField(analysis));
  if (!explicitSurfaceFailure && !inferredSurfaceFailure) return null;

  const surface = resolveSurfaceFailureCandidate(analysis, placement);
  const surfaceType = placement.surfaceType ?? surface?.surfaceType ?? surfaceTypeFromDiscoveredSurface(placement.discoveredSurface) ?? "website";
  const fieldSelector = placement.fieldSelector ?? surface?.fieldSelector ?? null;
  const publicUrl = placement.publicUrl ?? surface?.publicUrl ?? placement.publicUrlPattern ?? null;
  return {
    compatibilityReason: SURFACE_VALUE_SAVED_BUT_NOT_PUBLICLY_RENDERED_REASON,
    placementCapability: privateOrNonRenderedCapability(surfaceType),
    blockerCode: SURFACE_VALUE_SAVED_BUT_NOT_PUBLICLY_RENDERED_REASON,
    blockerDetails: surfaceValueSavedButNotPubliclyRenderedMessage(surfaceType),
    surfaceType,
    fieldSelector,
    publicUrl,
    targetUrl: placement.targetUrl ?? null,
    authenticatedPersisted: true,
    publicRendered: false
  };
}

export const classifyProfileFieldSavedButNotPubliclyRendered = classifySurfaceValueSavedButNotPubliclyRendered;

export function surfaceValueSavedButNotPubliclyRenderedMessage(surfaceType: string | null | undefined) {
  return `${surfaceDisplayLabel(surfaceType)} сохранён, но содержимое не отображается публично`;
}

export function privateOrNonRenderedCapability(surfaceType: string | null | undefined) {
  if (surfaceType === "about" || surfaceType === "bio" || surfaceType === "signature" || surfaceType === "custom_profile_field") {
    return surfaceType === "about" ? PRIVATE_OR_NON_RENDERED_ABOUT_CAPABILITY : `private_or_non_rendered_${surfaceType}`;
  }
  if (surfaceType === "homepage") return "private_or_non_rendered_homepage";
  if (surfaceType === "profile_url") return "private_or_non_rendered_profile_url";
  return PRIVATE_OR_NON_RENDERED_WEBSITE_CAPABILITY;
}

function resolveSurfaceFailureCandidate(
  analysis: unknown,
  placement: Pick<SitePreparationPlacementState, "selectedSurfaceCandidateId" | "surfaceType" | "fieldSelector" | "publicUrl" | "publicUrlPattern" | "discoveredSurface">
): PlacementSurfaceCandidate | null {
  const snapshot = readPlacementSurfaceDiscovery(analysis);
  const candidates = snapshot?.candidates ?? [];
  const selectedId = placement.selectedSurfaceCandidateId;
  if (selectedId) {
    const selected = candidates.find((candidate) => candidate.id === selectedId);
    if (selected) return selected;
  }
  const surfaceType = placement.surfaceType ?? surfaceTypeFromDiscoveredSurface(placement.discoveredSurface);
  const fieldSelector = placement.fieldSelector;
  const publicUrl = placement.publicUrl ?? placement.publicUrlPattern;
  return candidates.find((candidate) =>
    (!surfaceType || candidate.surfaceType === surfaceType) &&
    (!fieldSelector || candidate.fieldSelector === fieldSelector) &&
    (!publicUrl || candidate.publicUrl === publicUrl)
  ) ?? null;
}

function surfaceTypeFromDiscoveredSurface(input: string | null | undefined): PlacementSurfaceType | null {
  const raw = input?.split(":")[0]?.trim();
  return normalizeSurfaceType(raw);
}

function surfaceDisplayLabel(surfaceType: string | null | undefined) {
  const labels: Record<string, string> = {
    website: "Website",
    homepage: "Homepage",
    profile_url: "Profile URL",
    bio: "Bio",
    about: "About",
    signature: "Signature",
    custom_profile_field: "Custom profile field",
    permitted_comment: "Comment",
    site_profile: "Site profile"
  };
  return labels[String(surfaceType ?? "")] ?? "Surface";
}

function buildRegistrationView(input: {
  candidateId: string;
  domain: string;
  analysis: Record<string, unknown> | null;
  registrationMap: Record<string, unknown> | null;
  blockers: string[];
  route: ReturnType<typeof parseCandidateRoute>;
  preparationReady: boolean;
  runtime?: SitePreparationRegistrationRuntime;
}): SitePreparationView["registration"] {
  const stored = readSitePreparationRegistration(input.analysis);
  const fields = readRecord(input.registrationMap?.fields) ?? {};
  const capabilities = readRecord(input.analysis?.capabilities);
  const activeJob = input.runtime?.activeJob;
  const activeStatus = activeJob ? registrationStatusFromJob(activeJob.status) : null;
  const exactNodebbContractRequired = hasDeclaredNodebbEngineMarker(input.analysis) &&
    !exactNodebbRegistrationFamilyContract(input.registrationMap);
  const status = input.preparationReady
    ? activeStatus ?? (exactNodebbContractRequired ? "needs_operator_input" : stored?.status ?? defaultRegistrationStatus(input))
    : "needs_operator_input";
  const emailAccountMasked =
    activeJob?.emailAccountMasked ??
    stored?.emailAccountIdMaskedOrReference ??
    input.runtime?.availableEmailAccountMasked ??
    null;
  const detectedFields = Object.entries(fields)
    .filter(([, value]) => readRecord(value)?.source === "detected")
    .map(([key]) => key)
    .sort();
  const captchaType = stored?.captchaType ?? detectedCaptchaType(input.analysis, input.registrationMap);
  const captchaRequired = registrationRequiresCaptcha(input.analysis, input.registrationMap);
  const registrationGate = getSiteCandidateRegistrationGate(input.analysis, { allowCaptcha: false });
  const captchaApprovedGate = getSiteCandidateRegistrationGate(input.analysis, { allowCaptcha: true });
  const registrationGateBlockers = registrationGate.canQueue
    ? []
    : registrationGate.reasons.map(registrationGateReasonMessage);
  const verificationEmailExpected = Boolean(
    readRecord(input.registrationMap?.postRegistration)?.emailConfirmation ||
      stored?.verificationType === "email_link" ||
      stored?.verificationType === "email_code"
  );
  const expectedUsername = stringValue(readRecord(input.analysis?.registrationProbe)?.assignedUsername) ??
    (stored?.blockerCode === "username_unavailable" ? null : buildPreviewUsername(input.domain, input.candidateId));
  const blockerDetails = [
    !input.preparationReady ? "Сначала выполните подготовку площадки." : null,
    exactNodebbContractRequired ? "exact_nodebb_contract_required: требуется строго типизированный NodeBB contract" : null,
    stored?.blockerDetails,
    ...registrationGateBlockers,
    ...input.blockers
  ].filter((value): value is string => Boolean(value));

  return {
    status,
    confirmedByOperator: stored?.confirmedByOperator === true,
    confirmedByUserId: stored?.confirmedByUserId ?? null,
    termsAccepted: stored?.termsAccepted === true,
    termsReference: stored?.termsReference ?? null,
    canConfirm: input.preparationReady &&
      !exactNodebbContractRequired &&
      (status === "captcha_ready" ? captchaApprovedGate.canQueue : registrationGate.canQueue) &&
      ["registration_ready", "waiting_for_confirmation", "captcha_ready", "needs_operator_input", "registration_failed", "cancelled"].includes(status),
    canRetry: input.preparationReady &&
      !exactNodebbContractRequired &&
      ["registration_failed", "needs_operator_input", "cancelled"].includes(status),
    canCancel: ["registration_queued", "registration_in_progress", "waiting_for_captcha", "waiting_for_email", "confirming_email"].includes(status),
    domain: input.domain,
    registrationUrl: stringValue(input.registrationMap?.registrationUrl),
    detectedFields,
    emailAccountMasked,
    expectedUsername,
    captchaType,
    captchaProvider: stored?.captchaProvider ?? stored?.captchaProviderSelection ?? (captchaRequired ? "auto" : null),
    captchaSolveRequired: captchaRequired,
    captchaSolveConfirmed: stored?.captchaSolveConfirmed === true,
    estimatedCaptchaCostUsd: captchaRequired ? estimatedCaptchaCostUsd() : null,
    requiresProxy: capabilities?.requiresProxy === true,
    verificationEmailExpected,
    blockers: [...new Set(blockerDetails)],
    jobId: activeJob?.id ?? stored?.jobId ?? null,
    projectId: activeJob?.projectId ?? stored?.projectId ?? null,
    attemptCount: activeJob?.attempt ?? stored?.attemptCount ?? 0,
    startedAt: dateString(activeJob?.startedAt) ?? stored?.startedAt ?? null,
    completedAt: dateString(activeJob?.finishedAt) ?? stored?.completedAt ?? null,
    nextAction: !input.preparationReady ? "Сначала выполните подготовку площадки." : stored?.nextAction ?? defaultRegistrationNextAction(status, input.route.route),
    warning: "После подтверждения система создаст реальный аккаунт на площадке. Размещение ссылок, smoke test, promotion и перевод Site в active не выполняются.",
    timeline: registrationTimeline(status)
  };
}

function defaultRegistrationStatus(input: {
  analysis: Record<string, unknown> | null;
  registrationMap: Record<string, unknown> | null;
  route: ReturnType<typeof parseCandidateRoute>;
}) : SitePreparationRegistrationStatus {
  const fallback = readRecord(readRecord(input.analysis?.sitePreparation)?.browserFallback);
  if (fallback?.status === "failed" || fallback?.status === "skipped") return "needs_operator_input";
  if (registrationRequiresCaptcha(input.analysis, input.registrationMap)) return "captcha_approval_required";
  if (input.route.route === "test_ready") return "registration_ready";
  if (input.registrationMap) return "waiting_for_confirmation";
  return "needs_operator_input";
}

function registrationStatusFromJob(status: string): SitePreparationRegistrationStatus | null {
  if (status === "queued" || status === "retrying") return "registration_queued";
  if (status === "running") return "registration_in_progress";
  if (status === "succeeded") return "account_ready";
  if (status === "cancelled") return "cancelled";
  if (["failed", "manual_review", "dead_letter"].includes(status)) return "registration_failed";
  return null;
}

function defaultRegistrationNextAction(status: SitePreparationRegistrationStatus, route: string) {
  if (status === "captcha_approval_required") return "CAPTCHA detected; approve paid CAPTCHA solving separately before registration can be queued.";
  if (status === "captcha_detected_provider_disabled") return "CAPTCHA provider execution is disabled by runtime policy.";
  if (status === "captcha_budget_exceeded") return "CAPTCHA budget is exhausted or not configured for this registration.";
  if (status === "captcha_failed") return "CAPTCHA solving failed; review provider telemetry before retry.";
  if (status === "captcha_ready") return "CAPTCHA solving was approved; operator can queue the registration job.";
  if (status === "registration_ready") return "Оператор может подтвердить регистрацию отдельным действием.";
  if (status === "waiting_for_confirmation") return "Проверьте поля регистрации и подтвердите создание реального аккаунта.";
  if (status === "registration_queued") return "Registration job уже поставлен в очередь; повторное подтверждение не создаст второй job.";
  if (status === "registration_in_progress") return "Registration job выполняется worker-ом.";
  if (status === "waiting_for_captcha") return "Ожидается CAPTCHA provider или ручное решение blocker-а.";
  if (status === "waiting_for_email") return "Ожидается письмо подтверждения в выделенном mailbox.";
  if (status === "confirming_email") return "Worker подтверждает аккаунт по email verification.";
  if (status === "account_ready") return "Аккаунт готов; следующий безопасный этап - authenticated mapping/placement discovery.";
  if (status === "placement_discovery_ready") return "Можно переходить к Phase C discovery, без автоматического placement.";
  if (status === "cancelled") return "Registration run отменён; можно повторить после проверки ресурсов.";
  if (route !== "test_ready") return "Сначала устраните blockers подготовки площадки.";
  return "Требуется действие оператора перед запуском регистрации.";
}

function resolvePlacementStatus(input: {
  stored: SitePreparationPlacementState | null;
  registrationStatus: SitePreparationRegistrationStatus;
  activeDiscovery: SitePreparationRuntimeJob | null;
  activePlacement: SitePreparationRuntimeJob | null;
  site: { status: string; publicLinkClass?: string | null; publicLinkSourceJobId?: string | null } | null;
  scenario: { lastSmokeStatus?: string | null; lastSmokeJobId?: string | null } | null;
  promotionReady: boolean;
}): SitePreparationPlacementStatus {
  if (input.site?.status === "active") return "active";
  if (input.activeDiscovery) return input.activeDiscovery.status === "running" ? "placement_discovery_in_progress" : "placement_discovery_queued";
  if (input.activePlacement) return input.activePlacement.status === "running" ? "placement_in_progress" : "placement_queued";
  if (input.scenario?.lastSmokeStatus === "verifying" || input.scenario?.lastSmokeStatus === "awaiting_verification") {
    return "public_verification";
  }
  if (input.promotionReady) return "ready_for_promotion";
  if (input.stored?.status === "ready_for_promotion") return "needs_operator_input";
  if (input.stored?.status && input.stored.status !== "account_ready") return input.stored.status;
  if (input.registrationStatus === "account_ready" || input.registrationStatus === "placement_discovery_ready") {
    return "placement_discovery_ready";
  }
  return "account_ready";
}

function defaultPlacementNextAction(
  status: SitePreparationPlacementStatus,
  placementSuccessPolicy: PlacementSuccessPolicy = "strict_public",
  publicVisibilityStatus: PublicVisibilityStatus = "not_checked"
) {
  if (status === "account_ready") return "Сначала дождитесь готового зарегистрированного аккаунта.";
  if (status === "placement_discovery_ready") return "Можно запустить read-only authenticated discovery.";
  if (status === "placement_discovery_queued") return "Discovery job уже в очереди; повторный запуск не создаст второй job.";
  if (status === "placement_discovery_in_progress") return "Worker выполняет read-only discovery без публикации.";
  if (status === "waiting_for_placement_confirmation") return "Проверьте найденную поверхность и подтвердите отдельное тестовое размещение.";
  if (status === "placement_ready") return "Можно подтвердить одно тестовое размещение.";
  if (status === "placement_queued") return "Placement job поставлен в очередь.";
  if (status === "placement_in_progress") return "Worker выполняет одно подтвержденное тестовое размещение.";
  if (status === "public_verification") return "Ожидается clean-context public verification.";
  if (status === "pending_moderation") return "Публикация ожидает модерации; active запрещен до публичной проверки.";
  if (status === "placement_failed") return "Проверьте blocker и retry только после исправления причины.";
  if (status === "ready_for_promotion" && allowsPersistedFallbackPlacement(placementSuccessPolicy) && publicVisibilityStatus !== "verified_public") {
    return "Информация сохранена на платформе; публичное отображение не подтверждено. Оператор может активировать площадку по persisted fallback policy.";
  }
  if (status === "ready_for_promotion") return "Публичная ссылка проверена; оператор может активировать площадку.";
  if (status === "active") return "Площадка активна.";
  if (status === "cancelled") return "Run отменен; можно повторить после проверки состояния.";
  return "Требуется операторское решение перед следующим шагом.";
}

function placementTimeline(current: SitePreparationPlacementStatus): SitePreparationView["placement"]["timeline"] {
  const ordered: Array<{ key: SitePreparationPlacementStatus; label: string }> = [
    { key: "account_ready", label: "Account ready" },
    { key: "placement_discovery_ready", label: "Discovery" },
    { key: "waiting_for_placement_confirmation", label: "Подтверждение" },
    { key: "placement_queued", label: "Placement Job" },
    { key: "public_verification", label: "Public verification" },
    { key: "ready_for_promotion", label: "Готово к activation" },
    { key: "active", label: "Active" }
  ];
  const aliases: Partial<Record<SitePreparationPlacementStatus, SitePreparationPlacementStatus>> = {
    placement_discovery_queued: "placement_discovery_ready",
    placement_discovery_in_progress: "placement_discovery_ready",
    placement_ready: "waiting_for_placement_confirmation",
    placement_in_progress: "placement_queued",
    pending_moderation: "public_verification"
  };
  const normalized = aliases[current] ?? current;
  const currentIndex = ordered.findIndex((step) => step.key === normalized);
  const blocked = ["needs_operator_input", "placement_failed", "cancelled"].includes(current);
  return ordered.map((step, index) => ({
    ...step,
    state: blocked
      ? index === Math.max(0, currentIndex) ? "blocked" : "pending"
      : index < currentIndex ? "done" : index === currentIndex ? "current" : "pending"
  }));
}

function verificationStatusFromSmoke(smokeStatus: string | null | undefined, publicLinkClass: string | null) {
  if (["strict_dofollow", "public_nofollow", "non_indexable"].includes(publicLinkClass ?? "")) return "verified_public";
  if (smokeStatus === "awaiting_verification" || smokeStatus === "verifying") return "pending";
  if (smokeStatus === "failed") return "blocked";
  return null;
}

export function sitePreparationPromotionEvidenceFailure(input: {
  candidateId: string;
  placementSuccessPolicy?: PlacementSuccessPolicy;
  requestedTests?: number | null;
  passedTests?: number | null;
  failedTests?: number | null;
  manualReviewTests?: number | null;
  site: { id: string; publicLinkClass?: string | null; publicLinkSourceJobId?: string | null } | null;
  scenario: { lastSmokeStatus?: string | null; lastSmokeJobId?: string | null } | null;
  batch: { targetUrl?: string | null; anchor?: string | null } | null;
  placement: SitePreparationPlacementState | null;
  evidenceJob?: SitePreparationPromotionEvidenceJob | null;
}) {
  if (!input.site || !input.scenario) return "Site preparation is missing Site or Scenario linkage";
  const placement = input.placement;
  if (!placement?.confirmedByOperator || !placement.placementWriteConfirmed || !placement.termsAccepted) {
    return "Placement must be explicitly confirmed by the operator before promotion";
  }
  const requestedTests = Number(input.requestedTests ?? 0);
  const passedTests = Number(input.passedTests ?? 0);
  const failedTests = Number(input.failedTests ?? 0);
  const manualReviewTests = Number(input.manualReviewTests ?? 0);
  if (passedTests < requestedTests || failedTests > 0 || manualReviewTests > 0) {
    return "Candidate must pass all requested placement tests before promotion";
  }
  const placementSuccessPolicy = input.placementSuccessPolicy ?? placement.placementSuccessPolicy ?? readPlacementSuccessPolicy();
  const usesPersistedProfileEvidence = placementUsesPersistedProfileEvidence({
    policy: placementSuccessPolicy,
    placementOutcome: placement.placementOutcome,
    fallbackUsed: placement.fallbackUsed,
    placementPersistenceStatus: placement.placementPersistenceStatus,
    publicVisibilityStatus: placement.publicVisibilityStatus
  });
  if (input.scenario.lastSmokeStatus !== "succeeded") {
    return usesPersistedProfileEvidence
      ? "Active promotion requires succeeded authenticated placement persistence smoke"
      : "Active promotion requires succeeded smoke/public verification";
  }
  const sourceJobId = usesPersistedProfileEvidence
    ? placement.placementJobId ?? placement.smokeJobId ?? null
    : input.site.publicLinkSourceJobId;
  if (!placement.placementJobId || !placement.smokeJobId || !sourceJobId ||
    sourceJobId !== placement.placementJobId ||
    sourceJobId !== placement.smokeJobId ||
    input.scenario.lastSmokeJobId !== sourceJobId) {
    return usesPersistedProfileEvidence
      ? "Persisted placement evidence must point at the confirmed placement job"
      : "Site public evidence must point at the confirmed placement job";
  }
  if (usesPersistedProfileEvidence) {
    if (!isPersistedPlacementStatus(placement.placementPersistenceStatus)) {
      return "Site cannot be promoted without persisted placement evidence";
    }
  } else if (!isUsableSitePreparationPublicLinkClass(input.site.publicLinkClass)) {
    return "Site cannot be promoted without usable public-link evidence";
  }
  const job = input.evidenceJob;
  if (!job || job.id !== sourceJobId || job.siteId !== input.site.id) {
    return "Public evidence job is missing or belongs to another Site";
  }
  if (!job.selectionReason?.includes(`authenticated_placement:${input.candidateId}`)) {
    return "Public evidence job is not the confirmed site-preparation placement";
  }
  if (!job.placement || job.placement.jobId !== job.id || job.placement.siteId !== input.site.id) {
    return "Public evidence job must have exactly one Placement";
  }
  if (job.placement.status !== "succeeded") {
    return "Placement evidence job did not complete successfully";
  }
  if (
    !usesPersistedProfileEvidence &&
    (job.placement.publicLinkClass !== input.site.publicLinkClass || !isUsableSitePreparationPublicLinkClass(job.placement.publicLinkClass))
  ) {
    return "Placement public-link class does not match Site evidence";
  }
  if (job.targetLink?.url !== input.batch?.targetUrl) {
    return "Placement target URL does not match the prepared target";
  }
  const expectedAnchor = input.batch?.anchor?.trim() || null;
  if ((job.targetLink?.anchor ?? null) !== expectedAnchor) {
    return "Placement anchor does not match the prepared anchor";
  }
  return null;
}

function isUsableSitePreparationPublicLinkClass(input: string | null | undefined) {
  return ["strict_dofollow", "public_nofollow", "non_indexable"].includes(input ?? "");
}

function inferredDiscoveredSurface(analysis: Record<string, unknown> | null) {
  const placementMap = readRecord(analysis?.authenticatedPlacementMap);
  const status = stringValue(placementMap?.status);
  const profileUrl = stringValue(placementMap?.profileUrl);
  if (!status && !profileUrl) return null;
  return [status, profileUrl].filter(Boolean).join(": ");
}

function resolvePlacementSurfaceDiscovery(input: {
  analysis: Record<string, unknown> | null;
  placement: SitePreparationPlacementState | null;
  siteId?: string | null;
  candidateId?: string | null;
  sourceJobId?: string | null;
}) {
  const generated = discoverPlacementSurfaceCandidates(input);
  const stored = readPlacementSurfaceDiscovery(input.analysis);
  const merged = [...generated.candidates];
  const seen = new Set(merged.map((candidate) => candidate.id));
  for (const candidate of stored?.candidates ?? []) {
    if (seen.has(candidate.id)) continue;
    merged.push(candidate);
  }
  const ranked = rankPlacementSurfaceCandidates(merged);
  return {
    ...generated,
    selectedCandidateId: ranked.find(isRunnableSurfaceCandidate)?.id ?? generated.selectedCandidateId,
    candidates: ranked
  };
}

function registrationTimeline(current: SitePreparationRegistrationStatus): SitePreparationView["registration"]["timeline"] {
  const ordered: Array<{ key: SitePreparationRegistrationStatus; label: string }> = [
    { key: "captcha_approval_required", label: "CAPTCHA approval" },
    { key: "captcha_ready", label: "CAPTCHA ready" },
    { key: "registration_ready", label: "Готово к регистрации" },
    { key: "waiting_for_confirmation", label: "Подтверждение оператора" },
    { key: "registration_queued", label: "Job в очереди" },
    { key: "registration_in_progress", label: "Регистрация" },
    { key: "waiting_for_email", label: "Email verification" },
    { key: "account_ready", label: "Account ready" }
  ];
  const currentIndex = ordered.findIndex((step) => step.key === current);
  const blocked = ["needs_operator_input", "registration_failed", "cancelled", "captcha_detected_provider_disabled", "captcha_budget_exceeded", "captcha_failed"].includes(current);
  return ordered.map((step, index) => ({
    ...step,
    state: blocked
      ? index === Math.max(0, currentIndex) ? "blocked" : "pending"
      : index < currentIndex ? "done" : index === currentIndex ? "current" : "pending"
  }));
}

function detectedCaptchaType(analysis: Record<string, unknown> | null, registrationMap: Record<string, unknown> | null) {
  const tokenKind = stringValue(readRecord(readRecord(registrationMap?.genericExactRegistration)?.tokenCaptcha)?.kind);
  if (tokenKind) return tokenKind;
  const blockers = readArray(registrationMap?.blockers).map(readRecord);
  if (blockers.some((blocker) => stringValue(blocker?.type) === "captcha")) return "unknown";
  const capabilities = readRecord(analysis?.capabilities);
  return capabilities?.captchaDetected === true || capabilities?.botChallengeDetected === true ? "unknown" : null;
}

function registrationRequiresCaptcha(analysis: Record<string, unknown> | null, registrationMap: Record<string, unknown> | null) {
  const blockers = readArray(registrationMap?.blockers).map(readRecord);
  const capabilities = readRecord(analysis?.capabilities);
  return blockers.some((blocker) => stringValue(blocker?.type) === "captcha") ||
    capabilities?.captchaDetected === true ||
    capabilities?.botChallengeDetected === true;
}

function estimatedCaptchaCostUsd() {
  const value = process.env.URL_TO_ACTIVE_CAPTCHA_MAX_COST_USD?.trim();
  return value ? `<= ${value}` : null;
}

function registrationGateReasonMessage(reason: string) {
  if (reason === "registration_stage:captcha_not_approved") {
    return "CAPTCHA is present; registration requires explicit CAPTCHA handling approval before write-mode execution.";
  }
  if (reason === "registration_stage:bot_challenge_not_approved") {
    return "Bot challenge is present; registration cannot be confirmed for write-mode execution.";
  }
  if (reason === "registration_stage:auth_wall_without_registration") {
    return "Registration form is behind an auth wall or was not visible enough for write-mode execution.";
  }
  if (reason === "registration_blocker:missing_registration_form") {
    return "No registration form was detected for write-mode execution.";
  }
  if (reason === "unverified_registration_selector:email") {
    return "Email selector is not exact enough for write-mode execution.";
  }
  if (reason === "unverified_registration_selector:password") {
    return "Password selector is not exact enough for write-mode execution.";
  }
  if (reason === "missing_registration_map") {
    return "Registration recipe is missing.";
  }
  return reason;
}

function buildPreviewUsername(domain: string, candidateId: string) {
  const base = domain.replace(/^www\./, "").replace(/[^a-z0-9]+/gi, "").toLowerCase().slice(0, 18) || "site";
  const suffix = candidateId.replace(/[^a-z0-9]+/gi, "").slice(-8).toLowerCase() || "user";
  return `${base}_${suffix}`.slice(0, 63);
}

function buildFindings(analysis: Record<string, unknown> | null, registrationMap: Record<string, unknown> | null) {
  const capabilities = readRecord(analysis?.capabilities);
  const fields = readRecord(registrationMap?.fields);
  const browserAnalysis = readRecord(analysis?.browserAnalysis);
  const result: string[] = [];
  if (browserAnalysis) result.push(`Browser status: ${stringValue(browserAnalysis.status) ?? "completed"}`);
  if (capabilities?.registrationFormDetected === true) result.push("Registration form detected");
  if (readRecord(fields?.email)) result.push(`Email field: ${stringValue(readRecord(fields?.email)?.source) ?? "unknown"}`);
  if (readRecord(fields?.password)) result.push(`Password field: ${stringValue(readRecord(fields?.password)?.source) ?? "unknown"}`);
  if (readRecord(fields?.username)) result.push(`Username field: ${stringValue(readRecord(fields?.username)?.source) ?? "unknown"}`);
  if (readRecord(fields?.passwordConfirmation)) result.push(`Confirm password field: ${stringValue(readRecord(fields?.passwordConfirmation)?.source) ?? "unknown"}`);
  if (capabilities?.captchaDetected === true) result.push("CAPTCHA detected");
  if (capabilities?.botChallengeDetected === true) result.push("Bot/verification challenge detected");
  if (capabilities?.authWallDetected === true) result.push("Authentication wall detected");
  if (!result.length && analysis?.pageTitle) result.push(`Page title: ${String(analysis.pageTitle).slice(0, 120)}`);
  return result;
}

function buildBrowserAnalysisDiagnostic(fresh: Record<string, unknown>, probe: LearningCandidatePreflight) {
  const current = readRecord(fresh.browserAnalysis) ?? {};
  const artifacts = readRecord(current.artifacts);
  const registrationMap = readRecord(fresh.registrationMap);
  const capabilities = readRecord(fresh.capabilities);
  return {
    ...current,
    status: stringValue(current.status) ?? "completed",
    checkedAt: stringValue(current.checkedAt) ?? probe.checkedAt,
    finalUrl: stringValue(current.finalUrl) ?? stringValue(fresh.fetchedUrl) ?? probe.fetchedUrl,
    title: stringValue(current.title) ?? stringValue(fresh.pageTitle),
    ...(readRecord(current.error) ? { error: readRecord(current.error)! } : {}),
    confidence: stringValue(fresh.confidence),
    registrationFormDetected: capabilities?.registrationFormDetected === true,
    blockerTypes: readArray(registrationMap?.blockers)
      .map(readRecord)
      .map((blocker) => stringValue(blocker?.type))
      .filter((value): value is string => Boolean(value)),
    ...(artifacts ? { artifacts } : {})
  };
}

function buildStaticAnalysisDiagnostic(existing: Record<string, unknown>) {
  const snapshot = { ...existing };
  delete snapshot.admission;
  delete snapshot.sitePreparation;
  delete snapshot.staticAnalysis;
  delete snapshot.browserAnalysis;
  return snapshot;
}

function fallbackStatus(sitePreparation: Record<string, unknown> | null) {
  return stringValue(readRecord(sitePreparation?.browserFallback)?.status);
}

function fallbackBlockerMessage(sitePreparation: Record<string, unknown> | null) {
  const fallback = readRecord(sitePreparation?.browserFallback);
  const status = stringValue(fallback?.status);
  const reason = stringValue(fallback?.reason);
  if (status === "failed") return `Статический анализ недостаточен. Браузерное исследование завершилось ошибкой: ${reason ?? "unknown_error"}`;
  if (status === "skipped") return `Статический анализ недостаточен. Браузерное исследование не выполнено: ${reason ?? "disabled"}`;
  return null;
}

function resolvePreparationStage(candidateStatus: string, analysis: Record<string, unknown> | null, route: string) {
  if (candidateStatus === "promoted" || route === "active_candidate") return "Active";
  if (route === "test_ready") return "Результат анализа готов";
  if (readRecord(analysis?.sitePreparation)?.browserFallback) return "Результат browser анализа";
  if (route === "needs_browser_check") return "Требуется browser fallback";
  return "Исследование";
}

function nextActionForStage(candidateStatus: string, analysis: Record<string, unknown> | null, route: string) {
  if (candidateStatus === "invalid") return "Проверьте URL и повторите исследование.";
  const fallback = readRecord(readRecord(analysis?.sitePreparation)?.browserFallback);
  if (fallback?.status === "failed") return "Browser fallback не завершился; проверьте blocker и диагностические детали.";
  if (route === "test_ready") return "Можно переходить к следующему безопасному этапу подготовки.";
  if (route === "needs_browser_check") return "Запустите read-only browser fallback для уточнения формы.";
  return "Проверьте результат анализа и blocker перед следующим действием.";
}

function parseCandidateRoute(reason: string | null) {
  const route = reason?.match(/\broute=([a-z_]+)\b/)?.[1] ?? "manual_retry";
  const rawReasons = reason?.match(/\brouteReasons=([^.]*)/)?.[1] ?? "";
  const nextAction = reason?.match(/\bnextAction=([^]*?)$/)?.[1]?.trim() ?? "";
  return {
    route,
    reasons: rawReasons && rawReasons !== "none" ? rawReasons.split("|").filter(Boolean) : [],
    nextAction
  };
}

function isVerificationInterstitial(analysis: Record<string, unknown> | null) {
  const haystack = `${stringValue(analysis?.pageTitle) ?? ""} ${stringValue(analysis?.reason) ?? ""}`.toLowerCase();
  return /please wait for verification|verify you are human|checking your browser|just a moment|performing security verification|interstitial/.test(haystack);
}

function isSuspiciousRedirect(sourceUrl: string | undefined, fetchedUrl: string | undefined) {
  if (!sourceUrl || !fetchedUrl) return false;
  try {
    const source = new URL(sourceUrl);
    const fetched = new URL(fetchedUrl);
    const sourceHost = source.hostname.toLowerCase().replace(/^www\./, "");
    const fetchedHost = fetched.hostname.toLowerCase().replace(/^www\./, "");
    if (sourceHost !== fetchedHost) return true;
    const sourceRegistration = /register|signup|sign-up|join/i.test(source.pathname);
    const fetchedRegistration = /register|signup|sign-up|join/i.test(fetched.pathname);
    return sourceRegistration && !fetchedRegistration;
  } catch {
    return false;
  }
}

function mergeDiscoveredEntryLinks(left: unknown, right: unknown): SiteRegistrationMap["discoveredEntryLinks"] {
  const result: SiteRegistrationMap["discoveredEntryLinks"] = [];
  const seen = new Set<string>();
  for (const entry of [...readArray(left), ...readArray(right)]) {
    const record = readRecord(entry);
    const url = stringValue(record?.url);
    const evidence = stringValue(record?.evidence);
    if (!url || !evidence || seen.has(url)) continue;
    seen.add(url);
    result.push({
      url,
      ...(stringValue(record?.label) ? { label: stringValue(record?.label)! } : {}),
      evidence
    });
  }
  return result;
}

function isPublicTargetMissingFailure(input: unknown) {
  const value = stringValue(input);
  return Boolean(value && (
    /placed url does not publicly render the target link/i.test(value) ||
    /expected page content to contain\s+https?:\/\/\S+/i.test(value)
  ));
}

function hasAuthenticatedWebsiteField(analysis: unknown) {
  const map = readRecord(readRecord(analysis)?.authenticatedPlacementMap);
  const fields = readRecord(map?.fields);
  const link = readRecord(fields?.link);
  const selector = stringValue(link?.selector);
  const name = stringValue(link?.name);
  const label = stringValue(link?.label);
  const haystack = [selector, name, label].filter(Boolean).join(" ");
  return /website|homepage|home[_-]?page|profile[_-]?url|#settings-website|input\[name=['"]?url/i.test(haystack);
}

function readArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function dateString(value: Date | string | null | undefined) {
  if (!value) return null;
  if (value instanceof Date) return value.toISOString();
  const parsed = new Date(value);
  return Number.isFinite(parsed.getTime()) ? parsed.toISOString() : null;
}
