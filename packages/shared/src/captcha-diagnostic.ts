export const CAPTCHA_CONTRACT_REASONS = [
  "EXACT_CHALLENGE",
  "MULTIPLE_CHALLENGES",
  "MALFORMED_PROVIDER_CONTRACT",
  "TOKEN_WIDGET_MISSING_CONTRACT",
  "PROVIDER_IFRAME_MISSING_CONTRACT",
  "PROVIDER_RESPONSE_FIELD_MISSING_CONTRACT",
  "GENERIC_SITEKEY_MARKER",
  "IMAGE_CHALLENGE_AMBIGUOUS",
  "IMAGE_ANSWER_UNPROVEN",
  "CAPTCHA_VERIFY_AUTHORITY_UNPROVEN",
  "CAPTCHA_VERIFY_REQUEST_UNPROVEN",
  "CAPTCHA_VERIFY_RESPONSE_INVALID",
  "CAPTCHA_VERIFY_RESPONSE_REJECTED",
  "CAPTCHA_VERIFY_DEADLINE_ELAPSED",
  "CAPTCHA_VERIFY_LOCAL_PROOF_INVALID",
  "CAPTCHA_VERIFY_DISPATCH_AMBIGUOUS",
  "IMAGE_WITHOUT_ANSWER",
  "ANSWER_WITHOUT_IMAGE",
  "IMAGE_ANSWER_RELATION_UNPROVEN",
  "MIXED_CHALLENGE_FAMILIES",
  "UNKNOWN_CUSTOM_CHALLENGE",
  "RECAPTCHA_FALLBACK_CONTRACT",
  "RECAPTCHA_PROVIDER_FRAME_UNSUPPORTED",
  "CHALLENGE_FRAME_LOADING",
  "CHALLENGE_FRAME_UNCLASSIFIED",
  "CUSTOM_IMAGE_GRID_UNPROVEN",
  "CUSTOM_GRID_NO_VISIBLE_MARKER",
  "CUSTOM_GRID_OPEN_SHADOW_PRESENT",
  "CUSTOM_GRID_MARKER_NOT_EXCLUSIVE",
  "CUSTOM_GRID_MARKER_BUSY",
  "CUSTOM_GRID_VISIBLE_ANCHOR",
  "CUSTOM_GRID_IMAGE_COUNT",
  "CUSTOM_GRID_IMAGE_BOUNDS",
  "CUSTOM_GRID_GEOMETRY",
  "CUSTOM_GRID_TILE_OWNER",
  "CUSTOM_GRID_TASK_TEXT",
  "CUSTOM_GRID_VERIFY_AMBIGUOUS",
  "CUSTOM_GRID_MULTIPLE_CANDIDATES",
  "CUSTOM_GRID_TRIGGER_TRACKING_UNAVAILABLE",
  "CUSTOM_GRID_MARKER_AMBIGUOUS",
  "CUSTOM_GRID_MARKER_OUTSIDE_FORM",
  "CUSTOM_GRID_MARKER_HAS_IFRAME",
  "CUSTOM_GRID_MULTIPLE_SEMANTIC_CONTROLS",
  "CUSTOM_GRID_OPAQUE_CONTROL_MISSING",
  "CUSTOM_GRID_TRIGGER_INTERACTION_UNPROVEN",
  "CUSTOM_GRID_MULTIPLE_OPAQUE_CONTROLS",
  "CUSTOM_GRID_MARKER_CONTROLS_AMBIGUOUS",
  "CUSTOM_GRID_FORM_SUBMIT_AMBIGUOUS",
  "CUSTOM_GRID_TRIGGER_BINDING_UNAVAILABLE",
  "CUSTOM_GRID_TRIGGER_BINDING_MISMATCH",
  "CUSTOM_GRID_FORBIDDEN_HTTP_MUTATION",
  "CUSTOM_GRID_FORBIDDEN_NAVIGATION",
  "CUSTOM_GRID_FORBIDDEN_POPUP",
  "CUSTOM_GRID_FORBIDDEN_BEACON",
  "CUSTOM_GRID_FORBIDDEN_WEBSOCKET",
  "CUSTOM_GRID_FORBIDDEN_DEFERRED_JAVASCRIPT",
  "CUSTOM_GRID_FORBIDDEN_FORM_SUBMIT",
  "CUSTOM_GRID_GUARD_INVALID",
  "CUSTOM_GRID_HYDRATION_METHOD",
  "CUSTOM_GRID_HYDRATION_RESOURCE",
  "CUSTOM_GRID_HYDRATION_NAVIGATION",
  "CUSTOM_GRID_HYDRATION_BINDING",
  "CUSTOM_GRID_HYDRATION_BODY_MISSING",
  "CUSTOM_GRID_HYDRATION_BODY_LARGE",
  "CUSTOM_GRID_HYDRATION_URL",
  "CUSTOM_GRID_HYDRATION_CROSS_ORIGIN",
  "CUSTOM_GRID_HYDRATION_FRAME",
  "CUSTOM_GRID_HYDRATION_ACTION_COLLISION",
  "CUSTOM_GRID_HYDRATION_HEADER",
  "CUSTOM_GRID_HYDRATION_REQUESTED_WITH",
  "CUSTOM_GRID_HYDRATION_CONTENT_TYPE",
  "CUSTOM_GRID_HYDRATION_BODY_SHAPE",
  "CUSTOM_GRID_HYDRATION_SENSITIVE_FIELD",
  "CUSTOM_GRID_HYDRATION_REPLAY",
  "CUSTOM_GRID_HYDRATION_AUTHORITY",
  "CUSTOM_GRID_HYDRATION_FORM_FILLED",
  "CUSTOM_GRID_HYDRATION_ALREADY_DISPATCHED",
  "CUSTOM_GRID_HYDRATION_SCOPE",
  "CHALLENGE_LOADER",
  "CAPTCHA_OBSERVATION_TIMEOUT",
  "CAPTCHA_LEASE_DEADLINE_ELAPSED",
  "CAPTCHA_PRE_DISPATCH_REPLAY_NO_GRID",
  "CAPTCHA_POST_HYDRATION_RENDER_PENDING",
  "CAPTCHA_POST_HYDRATION_VISUAL_REJECTED",
  "FALSE_GENERIC_MARKER",
  "VISIBLE_GENERIC_MARKER",
  "PROVIDER_ROUTE_UNAVAILABLE",
  "PROVIDER_PREFLIGHT_FAILED",
  "PROVIDER_DISPATCH_AMBIGUOUS",
  "CAPTCHA_BUDGET_EXHAUSTED",
  "CAPTCHA_ADVANCED_AUTHORITY_REQUIRED",
  "CAPTCHA_INSTRUCTION_INCOMPLETE",
  "CAPTCHA_EXECUTION_FAILED",
  "NO_CHALLENGE",
] as const;
export type CaptchaContractReason = typeof CAPTCHA_CONTRACT_REASONS[number];

export const CAPTCHA_APPLICATION_STAGES = [
  "PREPARE", "PROVIDER_WAIT", "ANSWER_VALIDATION", "CHALLENGE_REVALIDATION", "APPLY_GUARD",
  "TILE_REVALIDATION", "TILE_CLICK", "TILE_EFFECT", "VERIFY_REVALIDATION", "VERIFY_CLICK", "VERIFY_EFFECT",
  "CLEAR_WAIT", "GUARD_RELEASE", "FORM_REVALIDATION", "FINAL_INSPECTION", "UNCLASSIFIED",
] as const;
export const CAPTCHA_APPLICATION_GUARD_EFFECTS = [
  "HTTP_MUTATION", "NAVIGATION", "POPUP", "BEACON", "WEBSOCKET", "DEFERRED_JAVASCRIPT", "FORM_SUBMIT",
  "HYDRATION_FORM_INVALID", "HYDRATION_SCOPE_INVALID", "GUARD_INVALID", "READ_AFTER_SEAL",
  "PROVIDER_WAIT_MUTATION", "PROVIDER_VERIFICATION_PENDING", "READS_PENDING", "ROUTE_FAILURE", "REALM_UNSAFE",
] as const;

export type CaptchaApplicationDiagnostic = Readonly<{
  schemaVersion: "captcha-application/v1";
  reason: CaptchaContractReason;
  stage: typeof CAPTCHA_APPLICATION_STAGES[number];
  selectedCount: number;
  completedTileClicks: number;
  verifyAttempted: boolean;
  verifyCompleted: boolean;
  guard?: Readonly<{
    source: "APPLY" | "RETAINED_REVEAL";
    effect: typeof CAPTCHA_APPLICATION_GUARD_EFFECTS[number];
  }>;
}>;

/** Only closed codes and bounded progress counts cross this diagnostic seam. */
export function parseCaptchaApplicationDiagnostic(input: unknown): CaptchaApplicationDiagnostic {
  const invalid = () => { throw new Error("CAPTCHA_APPLICATION_DIAGNOSTIC_INVALID"); };
  if (!input || typeof input !== "object" || Array.isArray(input)) return invalid();
  const value = input as Record<string, unknown>;
  const required = ["schemaVersion", "reason", "stage", "selectedCount", "completedTileClicks", "verifyAttempted", "verifyCompleted"];
  if (required.some((key) => !Object.hasOwn(value, key))
    || Object.keys(value).some((key) => !required.includes(key) && key !== "guard")
    || value.schemaVersion !== "captcha-application/v1"
    || !CAPTCHA_CONTRACT_REASONS.includes(value.reason as CaptchaContractReason)
    || !CAPTCHA_APPLICATION_STAGES.includes(value.stage as CaptchaApplicationDiagnostic["stage"])
    || !Number.isSafeInteger(value.selectedCount) || Number(value.selectedCount) < 0 || Number(value.selectedCount) > 36
    || !Number.isSafeInteger(value.completedTileClicks) || Number(value.completedTileClicks) < 0 || Number(value.completedTileClicks) > Number(value.selectedCount)
    || typeof value.verifyAttempted !== "boolean" || typeof value.verifyCompleted !== "boolean"
    || value.verifyCompleted && !value.verifyAttempted) return invalid();
  let guard: CaptchaApplicationDiagnostic["guard"];
  if (Object.hasOwn(value, "guard")) {
    if (!value.guard || typeof value.guard !== "object" || Array.isArray(value.guard)) return invalid();
    const rawGuard = value.guard as Record<string, unknown>;
    if (Object.keys(rawGuard).length !== 2 || !Object.hasOwn(rawGuard, "source") || !Object.hasOwn(rawGuard, "effect")
      || rawGuard.source !== "APPLY" && rawGuard.source !== "RETAINED_REVEAL"
      || !CAPTCHA_APPLICATION_GUARD_EFFECTS.includes(rawGuard.effect as typeof CAPTCHA_APPLICATION_GUARD_EFFECTS[number])) return invalid();
    guard = Object.freeze({ source: rawGuard.source, effect: rawGuard.effect as typeof CAPTCHA_APPLICATION_GUARD_EFFECTS[number] });
  }
  return Object.freeze({
    schemaVersion: "captcha-application/v1",
    reason: value.reason as CaptchaContractReason,
    stage: value.stage as CaptchaApplicationDiagnostic["stage"],
    selectedCount: Number(value.selectedCount),
    completedTileClicks: Number(value.completedTileClicks),
    verifyAttempted: value.verifyAttempted,
    verifyCompleted: value.verifyCompleted,
    ...(guard ? { guard } : {}),
  });
}

const LEGACY_COUNT_KEYS = [
  "formCount", "rawWidgetCount", "boundedWidgetCount", "outermostWidgetCount", "boundedSurfaceCount",
  "visualTargetCount", "instructionCount", "verifyCount", "embeddedFrameCount", "embeddedClipAount",
] as const;
const EXTENDED_COUNT_KEYS = [
  "visualRasterCandidateCount", "visualVectorCandidateCount", "visualFullyBoundedCount", "visualPartiallyVisibleCount",
  "visualChoiceCount", "visualReferenceCount", "visualMinWidthPx", "visualMaxWidthPx", "visualMinHeightPx", "visualMaxHeightPx",
  "visualSurfaceWidthPx", "visualSurfaceHeightPx", "visualLargestClusterCount", "visualLargestClusterWidthPx", "visualLargestClusterHeightPx",
  "visualMarkedCompleteContainerCount", "visualUnmarkedCompleteContainerCount", "visualClusterOwnerContainsInstruction",
  "visualInstructionSvgCount", "visualInstructionGraphicCount", "visualInstructionPseudoCount", "visualLargestClusterInViewportCount",
  "visualPrimaryClusterCount", "visualMarkedCommonAncestorCount", "visualMarkedInstructionOutsideCount", "visualMarkedGeometryRejectedCount",
] as const;
const COUNT_KEYS = [...LEGACY_COUNT_KEYS, ...EXTENDED_COUNT_KEYS] as const;
const PROOF_FAILURES = [
  "CHOICE_GEOMETRY", "REFERENCE_CARDINALITY", "REGIONS_OVERLAP", "REGIONS_NOT_EXPOSED",
  "PAINTING_PSEUDO_ELEMENT", "REGIONS_COVERED", "ANIMATION_ACTIVE", "NATIVE_GEOMETRY_MISMATCH", "REFERENCE_PIXELS_EMPTY",
] as const;
const REJECTIONS = [
  "REALM_UNSAFE", "FORM_SCOPE_INVALID", "WIDGET_CARDINALITY", "EMBEDDED_REALM",
  "VISUAL_TARGET_CARDINALITY", "INSTRUCTION_CARDINALITY", "VERIFY_CARDINALITY",
  "CONTROL_TOPOLOGY", "LISTENER_OR_SURFACE_AMBIGUITY", "VISUAL_REFERENCE_UNPROVEN",
  "INSTRUCTION_TARGET_UNRESOLVED",
] as const;
const ALLOWED_KEYS = new Set<string>(["schemaVersion", "mode", "rejection", "realmSafe", "visualProofFailure", ...COUNT_KEYS]);
const COUNT_MAX = 4_096;

export type CaptchaBoundedVisualRejectionDetails = Readonly<{
  schemaVersion: "captcha-bounded-visual-rejection/v1";
  mode: "strict" | "surface";
  rejection: typeof REJECTIONS[number];
  realmSafe: boolean;
  visualProofFailure?: typeof PROOF_FAILURES[number];
} & Record<typeof LEGACY_COUNT_KEYS[number], number> & Partial<Record<typeof EXTENDED_COUNT_KEYS[number], number>>>;
export type CaptchaVisualDiagnosticCounts = Partial<Record<typeof COUNT_KEYS[number], number>>;

/** A closed, secret-free diagnostic contract shared by the browser worker and API. */
export function parseCaptchaBoundedVisualRejectionDetails(input: unknown): CaptchaBoundedVisualRejectionDetails {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("CAPTCHA_REVEAL_DIAGNOSTIC_INVALID");
  const value = input as Record<string, unknown>;
  const presentCounts = COUNT_KEYS.filter((key) => Object.hasOwn(value, key));
  if (Object.keys(value).some((key) => !ALLOWED_KEYS.has(key))
    || value.schemaVersion !== "captcha-bounded-visual-rejection/v1"
    || (value.mode !== "strict" && value.mode !== "surface")
    || !REJECTIONS.includes(value.rejection as typeof REJECTIONS[number])
    || (value.rejection === "INSTRUCTION_TARGET_UNRESOLVED" && value.mode !== "surface")
    || typeof value.realmSafe !== "boolean"
    || (Object.hasOwn(value, "visualProofFailure") && !PROOF_FAILURES.includes(value.visualProofFailure as typeof PROOF_FAILURES[number]))
    || LEGACY_COUNT_KEYS.some((key) => !Object.hasOwn(value, key))
    || presentCounts.some((key) => !Number.isSafeInteger(value[key]) || Number(value[key]) < 0 || Number(value[key]) > COUNT_MAX)) {
    throw new Error("CAPTCHA_REVEAL_DIAGNOSTIC_INVALID");
  }
  // Preserve missing optional counters: historical v1 events must retain their exact payload/hash on replay.
  return Object.freeze({
    schemaVersion: "captcha-bounded-visual-rejection/v1",
    mode: value.mode,
    rejection: value.rejection,
    realmSafe: value.realmSafe,
    ...(Object.hasOwn(value, "visualProofFailure") ? { visualProofFailure: value.visualProofFailure } : {}),
    ...Object.fromEntries(presentCounts.map((key) => [key, value[key]])),
  }) as CaptchaBoundedVisualRejectionDetails;
}

export function createCaptchaBoundedVisualRejectionDetails(
  mode: CaptchaBoundedVisualRejectionDetails["mode"],
  rejection: CaptchaBoundedVisualRejectionDetails["rejection"],
  realmSafe: boolean,
  counts: CaptchaVisualDiagnosticCounts = {},
  visualProofFailure?: CaptchaBoundedVisualRejectionDetails["visualProofFailure"],
): CaptchaBoundedVisualRejectionDetails {
  return parseCaptchaBoundedVisualRejectionDetails({
    schemaVersion: "captcha-bounded-visual-rejection/v1",
    mode,
    rejection,
    realmSafe,
    ...(visualProofFailure ? { visualProofFailure } : {}),
    ...Object.fromEntries(COUNT_KEYS.map((key) => [key,
      Math.min(COUNT_MAX, Math.max(0, Number.isSafeInteger(counts[key]) ? counts[key]! : 0)),
    ])),
  });
}
