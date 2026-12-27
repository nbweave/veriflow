import type { SiteIntakeAnalysis, SiteIntakeDraftSchema } from "./site-intake-analysis";
import type { PlacementSurfaceType } from "./placement-surface-discovery";
import {
  normalizePlacementPersistenceStatus,
  normalizePublicVisibilityStatus,
  type PlacementOutcome,
  type PlacementPersistenceStatus,
  type PlacementQuality,
  type PlacementSuccessPolicy,
  type PublicVisibilityStatus
} from "./placement-success-policy";

export type PlacementTypeHint = "auto" | "profile" | "article" | "forum";

export interface SitePreparationOperatorInput {
  placementTypeHint?: PlacementTypeHint;
  exampleUrl?: string;
  instruction?: string;
}

export interface SitePreparationMetadata extends SitePreparationOperatorInput {
  version: 1;
  source: "operator_ui";
  capturedAt: string;
  browserFallback?: {
    status: "not_required" | "required" | "skipped" | "completed" | "failed";
    reason?: string;
    checkedAt?: string;
    selectedUrl?: string;
    screenshotPath?: string;
    tracePath?: string;
  };
}

export type SitePreparationRegistrationStatus =
  | "captcha_detected_provider_disabled"
  | "captcha_approval_required"
  | "captcha_ready"
  | "captcha_budget_exceeded"
  | "captcha_failed"
  | "registration_ready"
  | "waiting_for_confirmation"
  | "registration_queued"
  | "registration_in_progress"
  | "waiting_for_captcha"
  | "waiting_for_email"
  | "confirming_email"
  | "account_ready"
  | "placement_discovery_ready"
  | "needs_operator_input"
  | "registration_failed"
  | "cancelled";

export interface SitePreparationRegistrationState {
  version: 1;
  status: SitePreparationRegistrationStatus;
  confirmedByOperator: boolean;
  confirmedAt?: string | null;
  confirmedByUserId?: string | null;
  termsAccepted?: boolean;
  termsReference?: string | null;
  idempotencyKey?: string | null;
  jobId?: string | null;
  projectId?: string | null;
  emailAccountIdMaskedOrReference?: string | null;
  captchaSolveConfirmed?: boolean;
  captchaProviderSelection?: string | null;
  captchaProvider?: string | null;
  captchaType?: string | null;
  attemptCount?: number;
  startedAt?: string | null;
  completedAt?: string | null;
  blockerCode?: string | null;
  blockerDetails?: string | null;
  nextAction?: string | null;
  verificationType?: string | null;
  lastErrorCategory?: string | null;
  recipeSnapshot?: Record<string, unknown> | null;
  artifacts?: {
    screenshotPath?: string | null;
    tracePath?: string | null;
    logPath?: string | null;
  };
}

export type SitePreparationPlacementStatus =
  | "account_ready"
  | "placement_discovery_ready"
  | "placement_discovery_queued"
  | "placement_discovery_in_progress"
  | "waiting_for_placement_confirmation"
  | "placement_ready"
  | "placement_queued"
  | "placement_in_progress"
  | "public_verification"
  | "pending_moderation"
  | "placement_failed"
  | "ready_for_promotion"
  | "active"
  | "cancelled"
  | "needs_operator_input";

export interface SitePreparationPlacementState {
  version: 1;
  status: SitePreparationPlacementStatus;
  placementType: PlacementTypeHint;
  discoveryJobId?: string | null;
  placementJobId?: string | null;
  smokeJobId?: string | null;
  projectId?: string | null;
  scenarioId?: string | null;
  promotionRequested?: boolean;
  discoveredSurface?: string | null;
  selectedSurfaceCandidateId?: string | null;
  publicUrlPattern?: string | null;
  surfaceType?: PlacementSurfaceType | null;
  fieldSelector?: string | null;
  publicUrl?: string | null;
  authenticatedPersisted?: boolean;
  publicRendered?: boolean;
  placementSuccessPolicy?: PlacementSuccessPolicy | null;
  placementPersistenceStatus?: PlacementPersistenceStatus;
  publicVisibilityStatus?: PublicVisibilityStatus;
  placementOutcome?: PlacementOutcome | null;
  placementQuality?: PlacementQuality | null;
  fallbackUsed?: boolean;
  publicCandidatesExhausted?: boolean;
  persistenceEvidence?: Record<string, unknown> | null;
  confirmedByOperator?: boolean;
  placementWriteConfirmed?: boolean;
  termsAccepted?: boolean;
  confirmedAt?: string | null;
  idempotencyKey?: string | null;
  attemptCount?: number;
  blockerCode?: string | null;
  blockerDetails?: string | null;
  compatibilityReason?: string | null;
  placementCapability?: string | null;
  nextAction?: string | null;
  verificationStatus?: string | null;
  publicLinkClass?: string | null;
  placedUrl?: string | null;
  targetUrl?: string | null;
  anchor?: string | null;
  description?: string | null;
  canaryMode?: string | null;
  startedAt?: string | null;
  completedAt?: string | null;
  artifacts?: {
    discoveryScreenshotPath?: string | null;
    discoveryTracePath?: string | null;
    placementScreenshotPath?: string | null;
    placementTracePath?: string | null;
    publicVerificationScreenshotPath?: string | null;
    logPath?: string | null;
  };
}

export function normalizePlacementTypeHint(value: unknown): PlacementTypeHint {
  return value === "profile" || value === "article" || value === "forum" ? value : "auto";
}

function normalizePlacementSuccessPolicy(value: unknown): PlacementSuccessPolicy | null {
  if (value === "strict_public" || value === "persisted" || value === "prefer_public_fallback_persisted") return value;
  return null;
}

function normalizePlacementOutcome(value: unknown): PlacementOutcome | null {
  if (value === "persisted_private") return "persisted_profile";
  if (value === "public_verified" || value === "persisted_profile" || value === "failed") return value;
  return null;
}

function normalizePlacementQuality(value: unknown): PlacementQuality | null {
  if (value === "public" || value === "profile_only" || value === "failed") return value;
  return null;
}

export function buildSitePreparationMetadata(
  input: SitePreparationOperatorInput,
  now = new Date()
): SitePreparationMetadata {
  return {
    version: 1,
    source: "operator_ui",
    capturedAt: now.toISOString(),
    placementTypeHint: normalizePlacementTypeHint(input.placementTypeHint),
    ...(cleanOptionalUrl(input.exampleUrl) ? { exampleUrl: cleanOptionalUrl(input.exampleUrl) } : {}),
    ...(cleanText(input.instruction) ? { instruction: cleanText(input.instruction) } : {})
  };
}

export function withSitePreparationMetadata<T extends Record<string, unknown> | SiteIntakeAnalysis>(
  analysis: T,
  metadata: SitePreparationMetadata
): T & { sitePreparation: SitePreparationMetadata } {
  const existing = readRecord((analysis as Record<string, unknown>).sitePreparation);
  return {
    ...analysis,
    sitePreparation: {
      ...existing,
      ...metadata,
      browserFallback: metadata.browserFallback ?? readRecord(existing?.browserFallback)
    }
  } as T & { sitePreparation: SitePreparationMetadata };
}

export function withSitePreparationSchemaMetadata(
  schema: SiteIntakeDraftSchema,
  metadata: SitePreparationMetadata
) {
  return {
    ...schema,
    sitePreparation: {
      version: metadata.version,
      placementTypeHint: metadata.placementTypeHint,
      ...(metadata.exampleUrl ? { exampleUrl: metadata.exampleUrl } : {}),
      ...(metadata.instruction ? { instruction: metadata.instruction } : {})
    }
  };
}

export function withSitePreparationRegistrationMetadata<T extends Record<string, unknown> | SiteIntakeAnalysis>(
  analysis: T,
  patch: Partial<SitePreparationRegistrationState>
): T & { sitePreparation: SitePreparationMetadata & { registration: SitePreparationRegistrationState } } {
  const base = readRecord(analysis) ?? {};
  const sitePreparation = readRecord(base.sitePreparation) ?? {};
  const previous = readRecord(sitePreparation.registration);
  const registration: SitePreparationRegistrationState = {
    version: 1,
    status: "waiting_for_confirmation",
    confirmedByOperator: false,
    attemptCount: 0,
    ...previous,
    ...patch
  };
  return {
    ...analysis,
    sitePreparation: {
      ...sitePreparation,
      registration
    }
  } as T & { sitePreparation: SitePreparationMetadata & { registration: SitePreparationRegistrationState } };
}

export function readSitePreparationRegistration(analysis: unknown): SitePreparationRegistrationState | null {
  const registration = readRecord(readRecord(readRecord(analysis)?.sitePreparation)?.registration);
  if (!registration) return null;
  return {
    version: 1,
    status: normalizeRegistrationStatus(registration.status),
    confirmedByOperator: registration.confirmedByOperator === true,
    confirmedAt: stringValue(registration.confirmedAt),
    confirmedByUserId: stringValue(registration.confirmedByUserId),
    termsAccepted: registration.termsAccepted === true,
    termsReference: stringValue(registration.termsReference),
    idempotencyKey: stringValue(registration.idempotencyKey),
    jobId: stringValue(registration.jobId),
    projectId: stringValue(registration.projectId),
    emailAccountIdMaskedOrReference: stringValue(registration.emailAccountIdMaskedOrReference),
    captchaSolveConfirmed: registration.captchaSolveConfirmed === true,
    captchaProviderSelection: stringValue(registration.captchaProviderSelection),
    captchaProvider: stringValue(registration.captchaProvider),
    captchaType: stringValue(registration.captchaType),
    attemptCount: integerValue(registration.attemptCount),
    startedAt: stringValue(registration.startedAt),
    completedAt: stringValue(registration.completedAt),
    blockerCode: stringValue(registration.blockerCode),
    blockerDetails: stringValue(registration.blockerDetails),
    nextAction: stringValue(registration.nextAction),
    verificationType: stringValue(registration.verificationType),
    lastErrorCategory: stringValue(registration.lastErrorCategory),
    ...(readRecord(registration.recipeSnapshot) ? { recipeSnapshot: readRecord(registration.recipeSnapshot) } : {}),
    ...(readRecord(registration.artifacts) ? { artifacts: readRecord(registration.artifacts) as SitePreparationRegistrationState["artifacts"] } : {})
  };
}

export function withSitePreparationPlacementMetadata<T extends Record<string, unknown> | SiteIntakeAnalysis>(
  analysis: T,
  patch: Partial<SitePreparationPlacementState>
): T & { sitePreparation: SitePreparationMetadata & { placement: SitePreparationPlacementState } } {
  const base = readRecord(analysis) ?? {};
  const sitePreparation = readRecord(base.sitePreparation) ?? {};
  const previous = readRecord(sitePreparation.placement);
  const previousArtifacts = readRecord(previous?.artifacts);
  const patchArtifacts = readRecord(patch.artifacts);
  const placement: SitePreparationPlacementState = {
    version: 1,
    attemptCount: 0,
    confirmedByOperator: false,
    placementWriteConfirmed: false,
    termsAccepted: false,
    promotionRequested: false,
    ...previous,
    ...patch,
    placementType: normalizePlacementTypeHint(patch.placementType ?? previous?.placementType ?? sitePreparation.placementTypeHint),
    status: normalizePlacementStatus(patch.status ?? previous?.status),
    artifacts: {
      ...previousArtifacts,
      ...patchArtifacts
    }
  };
  return {
    ...analysis,
    sitePreparation: {
      ...sitePreparation,
      placement
    }
  } as T & { sitePreparation: SitePreparationMetadata & { placement: SitePreparationPlacementState } };
}

export function readSitePreparationPlacement(analysis: unknown): SitePreparationPlacementState | null {
  const placement = readRecord(readRecord(readRecord(analysis)?.sitePreparation)?.placement);
  if (!placement) return null;
  const artifacts = readRecord(placement.artifacts);
  return {
    version: 1,
    status: normalizePlacementStatus(placement.status),
    placementType: normalizePlacementTypeHint(placement.placementType),
    discoveryJobId: stringValue(placement.discoveryJobId),
    placementJobId: stringValue(placement.placementJobId),
    smokeJobId: stringValue(placement.smokeJobId),
    projectId: stringValue(placement.projectId),
    scenarioId: stringValue(placement.scenarioId),
    promotionRequested: placement.promotionRequested === true,
    discoveredSurface: stringValue(placement.discoveredSurface),
    selectedSurfaceCandidateId: stringValue(placement.selectedSurfaceCandidateId),
    publicUrlPattern: stringValue(placement.publicUrlPattern),
    surfaceType: normalizeSurfaceType(placement.surfaceType),
    fieldSelector: stringValue(placement.fieldSelector),
    publicUrl: stringValue(placement.publicUrl),
    authenticatedPersisted: placement.authenticatedPersisted === true,
    publicRendered: placement.publicRendered === true,
    placementSuccessPolicy: normalizePlacementSuccessPolicy(placement.placementSuccessPolicy),
    placementPersistenceStatus: normalizePlacementPersistenceStatus(placement.placementPersistenceStatus),
    publicVisibilityStatus: normalizePublicVisibilityStatus(placement.publicVisibilityStatus),
    placementOutcome: normalizePlacementOutcome(placement.placementOutcome),
    placementQuality: normalizePlacementQuality(placement.placementQuality),
    fallbackUsed: placement.fallbackUsed === true,
    publicCandidatesExhausted: placement.publicCandidatesExhausted === true,
    persistenceEvidence: readRecord(placement.persistenceEvidence),
    confirmedByOperator: placement.confirmedByOperator === true,
    placementWriteConfirmed: placement.placementWriteConfirmed === true,
    termsAccepted: placement.termsAccepted === true,
    confirmedAt: stringValue(placement.confirmedAt),
    idempotencyKey: stringValue(placement.idempotencyKey),
    attemptCount: integerValue(placement.attemptCount),
    blockerCode: stringValue(placement.blockerCode),
    blockerDetails: stringValue(placement.blockerDetails),
    compatibilityReason: stringValue(placement.compatibilityReason),
    placementCapability: stringValue(placement.placementCapability),
    nextAction: stringValue(placement.nextAction),
    verificationStatus: stringValue(placement.verificationStatus),
    publicLinkClass: stringValue(placement.publicLinkClass),
    placedUrl: stringValue(placement.placedUrl),
    targetUrl: stringValue(placement.targetUrl),
    anchor: stringValue(placement.anchor),
    description: stringValue(placement.description),
    canaryMode: stringValue(placement.canaryMode),
    startedAt: stringValue(placement.startedAt),
    completedAt: stringValue(placement.completedAt),
    artifacts: {
      discoveryScreenshotPath: stringValue(artifacts?.discoveryScreenshotPath),
      discoveryTracePath: stringValue(artifacts?.discoveryTracePath),
      placementScreenshotPath: stringValue(artifacts?.placementScreenshotPath),
      placementTracePath: stringValue(artifacts?.placementTracePath),
      publicVerificationScreenshotPath: stringValue(artifacts?.publicVerificationScreenshotPath),
      logPath: stringValue(artifacts?.logPath)
    }
  };
}

function cleanText(input: unknown) {
  return typeof input === "string" && input.trim() ? input.trim().slice(0, 2_000) : undefined;
}

function cleanOptionalUrl(input: unknown) {
  const value = cleanText(input);
  if (!value) return undefined;
  try {
    const url = new URL(value);
    return ["http:", "https:"].includes(url.protocol) ? url.toString() : undefined;
  } catch {
    return undefined;
  }
}

function normalizeRegistrationStatus(input: unknown): SitePreparationRegistrationStatus {
  const value = stringValue(input);
  if (
    value === "registration_ready" ||
    value === "captcha_detected_provider_disabled" ||
    value === "captcha_approval_required" ||
    value === "captcha_ready" ||
    value === "captcha_budget_exceeded" ||
    value === "captcha_failed" ||
    value === "waiting_for_confirmation" ||
    value === "registration_queued" ||
    value === "registration_in_progress" ||
    value === "waiting_for_captcha" ||
    value === "waiting_for_email" ||
    value === "confirming_email" ||
    value === "account_ready" ||
    value === "placement_discovery_ready" ||
    value === "needs_operator_input" ||
    value === "registration_failed" ||
    value === "cancelled"
  ) return value;
  return "waiting_for_confirmation";
}

function normalizePlacementStatus(input: unknown): SitePreparationPlacementStatus {
  const value = stringValue(input);
  if (
    value === "account_ready" ||
    value === "placement_discovery_ready" ||
    value === "placement_discovery_queued" ||
    value === "placement_discovery_in_progress" ||
    value === "waiting_for_placement_confirmation" ||
    value === "placement_ready" ||
    value === "placement_queued" ||
    value === "placement_in_progress" ||
    value === "public_verification" ||
    value === "pending_moderation" ||
    value === "placement_failed" ||
    value === "ready_for_promotion" ||
    value === "active" ||
    value === "cancelled" ||
    value === "needs_operator_input"
  ) return value;
  return "account_ready";
}

export function readRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

export function stringValue(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

export function normalizeSurfaceType(value: unknown): PlacementSurfaceType | null {
  return [
    "website", "homepage", "profile_url", "bio", "about", "signature", "custom_profile_field",
    "user_card", "public_profile_section", "permitted_comment", "site_profile", "unknown"
  ].includes(String(value)) ? value as PlacementSurfaceType : null;
}

function integerValue(value: unknown): number {
  return Number.isInteger(value) && Number(value) >= 0 ? Number(value) : 0;
}
