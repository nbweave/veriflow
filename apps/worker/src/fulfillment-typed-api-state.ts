import { createHash } from "node:crypto";
import {
  computeStructuredPageStateHashes,
  parseCanonicalStructuredPageState,
  toSafeAccessibleName,
  type EvidenceRef,
  type Hash,
  type StructuredPageState,
  type VNextTypedApiContract,
  type VNextTypedApiOperation,
} from "@veriflow/shared";

type Loaded = any;

export function typedRegistrationState(
  loaded: Loaded,
  contract: VNextTypedApiContract,
  checkpoint: string,
  outcome: StructuredPageState["progress"]["registrationSubmitOutcome"] = "NOT_ATTEMPTED",
  generation = 1,
) {
  return typedState(loaded, contract, {
    generation,
    stage: "REGISTERING",
    pageKind: "REGISTRATION",
    path: contract.operations.registration.path,
    checkpoint,
    registrationSubmitOutcome: outcome,
    persistence: "NOT_STARTED",
    auth: "UNPROVEN",
    surface: { id: "typed_api_registration", role: "REGISTRATION", operation: contract.operations.registration },
  });
}

export function typedAccountProofState(loaded: Loaded, contract: VNextTypedApiContract, generation: number) {
  return typedState(loaded, contract, {
    generation,
    stage: "LOGGING_IN",
    pageKind: "PROFILE",
    path: contract.operations.accountProof.path,
    checkpoint: "ACCOUNT_PROVEN",
    registrationSubmitOutcome: "ACCOUNT",
    persistence: "NOT_STARTED",
    auth: "CLEAN_LOGIN_VERIFIED",
  });
}

export function typedExistingAccountObservationState(loaded: Loaded, contract: VNextTypedApiContract, generation = 1) {
  return typedState(loaded, contract, {
    generation,
    stage: "LOGGING_IN",
    pageKind: "PROFILE",
    path: contract.operations.accountProof.path,
    checkpoint: "ACCOUNT_SELECTED",
    registrationSubmitOutcome: "NOT_ATTEMPTED",
    persistence: "NOT_STARTED",
    auth: "UNPROVEN",
  });
}

export function typedPlacementState(
  loaded: Loaded,
  contract: VNextTypedApiContract,
  persistence: StructuredPageState["progress"]["placementPersistence"],
  generation = 4,
) {
  return typedState(loaded, contract, {
    generation,
    stage: "PLACING",
    pageKind: "PROFILE",
    path: contract.operations.placement.path,
    checkpoint: persistence === "PROVEN" ? "PLACEMENT_PERSISTED" : "PLACEMENT_READY",
    registrationSubmitOutcome: "ACCOUNT",
    persistence,
    auth: "CLEAN_LOGIN_VERIFIED",
    surface: { id: "typed_api_placement", role: "PLACEMENT", operation: contract.operations.placement, website: true },
  });
}

export function typedRegistrationActionId(contract: VNextTypedApiContract) {
  return `typed_api_registration_${typedDigest(contract.operations.registration).slice(0, 16)}`;
}

export function typedPlacementActionId(contract: VNextTypedApiContract) {
  return `typed_api_placement_${typedDigest(contract.operations.placement).slice(0, 16)}`;
}

function typedState(loaded: Loaded, contract: VNextTypedApiContract, input: {
  generation: number;
  stage: StructuredPageState["stage"];
  pageKind: StructuredPageState["page"]["kind"];
  path: string;
  checkpoint: string;
  registrationSubmitOutcome: StructuredPageState["progress"]["registrationSubmitOutcome"];
  persistence: StructuredPageState["progress"]["placementPersistence"];
  auth: StructuredPageState["session"]["auth"];
  surface?: { id: string; role: "REGISTRATION" | "PLACEMENT"; operation: VNextTypedApiOperation; website?: boolean };
}) {
  const evidenceRef = contract.capabilityEvidenceRef as EvidenceRef;
  const contractHash = contract.contractHash as Hash;
  const surfaceId = input.surface?.id ?? null;
  const commitId = input.surface?.role === "REGISTRATION" ? typedRegistrationActionId(contract) : typedPlacementActionId(contract);
  const controls: StructuredPageState["controls"] = input.surface ? [
    ...(input.surface.website ? [control("typed_api_website", surfaceId!, "INPUT", "textbox", "WEBSITE", "FILL")] : []),
    control("typed_api_commit", surfaceId!, "BUTTON", "button", "UNKNOWN", "CLICK"),
  ] : [];
  const actions: StructuredPageState["actions"] = input.surface ? [
    ...(input.surface.website ? [{
      actionId: "typed_api_target_url",
      tool: "FILL" as const,
      controlId: "typed_api_website",
      navigationRef: null,
      navigation: null,
      valueRef: "WEBSITE" as const,
      semanticFamily: "TYPED_API:TARGET_URL",
      derivedIntent: "NON_MUTATING_CONTROL" as const,
      evidenceRefs: [evidenceRef],
    }] : []),
    {
      actionId: commitId,
      tool: "CLICK",
      controlId: "typed_api_commit",
      navigationRef: null,
      navigation: null,
      valueRef: null,
      semanticFamily: input.surface.role === "REGISTRATION" ? "TYPED_API:REGISTRATION" : "TYPED_API:PLACEMENT",
      derivedIntent: input.surface.role === "REGISTRATION" ? "REGISTRATION_SUBMIT" : "PLACEMENT_WRITE",
      evidenceRefs: [evidenceRef],
    },
  ] : [];
  const body: Omit<StructuredPageState, "hashes"> = {
    schemaVersion: "structured-page-state/v1",
    observationId: `typed_api_${input.stage.toLowerCase()}_${typedDigest({ fulfillmentRef: loaded.claim.fulfillmentRef, generation: input.generation, path: input.path }).slice(0, 24)}`,
    capturedAt: new Date().toISOString(),
    site: {
      siteId: loaded.intent.siteId,
      canonicalHost: contract.exactDomain,
      location: { scheme: "https", origin: loaded.intent.canonicalOrigin, path: input.path, pathClass: "OTHER_SAME_ORIGIN", queryKeys: [] },
    },
    stage: input.stage,
    page: { kind: input.pageKind, frameworkHints: ["TYPED_API"], dialogs: [] },
    session: {
      contextGeneration: input.generation,
      mode: input.auth === "CLEAN_LOGIN_VERIFIED" ? "AUTHENTICATED_READONLY" : "ANONYMOUS",
      credentialPath: input.auth === "CLEAN_LOGIN_VERIFIED" ? "FRESH" : "NONE",
      auth: input.auth,
      emailVerification: "NOT_REQUIRED",
    },
    surfaces: input.surface ? [{
      surfaceId: input.surface.id,
      role: input.surface.role,
      formFingerprint: contractHash,
      method: input.surface.operation.method,
      actionPath: input.surface.operation.path,
      active: true,
      blockers: [],
      readiness: { required: 0, satisfied: 0, blocking: 0, commitAvailable: true },
      commit: { kind: "OWNED_JS_ACTION", method: "POST", sameOrigin: true, current: true, evidenceRefs: [evidenceRef] },
    }] : [],
    controls,
    actions,
    blockers: [],
    progress: {
      businessCheckpoint: input.checkpoint,
      completedSemanticActions: [],
      failedTransitionIds: [],
      materialTransition: input.registrationSubmitOutcome === "ACCOUNT" || input.persistence === "PROVEN",
      registrationSubmitOutcome: input.registrationSubmitOutcome,
      placementPersistence: input.persistence,
    },
    evidence: [{ ref: evidenceRef, class: "NETWORK", digest: contractHash }],
  };
  return parseCanonicalStructuredPageState({ ...body, hashes: computeStructuredPageStateHashes(body, contractHash) });
}

function control(
  id: string,
  surfaceId: string,
  kind: "INPUT" | "BUTTON",
  ariaRole: "textbox" | "button",
  semanticRole: "WEBSITE" | "UNKNOWN",
  capability: "FILL" | "CLICK",
): StructuredPageState["controls"][number] {
  return {
    controlId: id,
    surfaceId,
    kind,
    ariaRole,
    accessibleName: toSafeAccessibleName(semanticRole === "WEBSITE" ? "Target URL" : "Commit"),
    ariaState: { checked: null, expanded: null, pressed: null, selected: null, invalid: null, readonly: false },
    semanticRole,
    labelHash: `sha256:${typedDigest(id)}`,
    required: semanticRole === "WEBSITE",
    disabled: false,
    completion: semanticRole === "WEBSITE" ? "EMPTY" : "PRESENT",
    capabilities: [capability],
    validation: [],
  };
}

export function typedDigest(value: unknown) {
  return createHash("sha256").update(stable(value)).digest("hex");
}

function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.entries(value as Record<string, unknown>).sort(([left], [right]) => left.localeCompare(right)).map(([key, child]) => `${JSON.stringify(key)}:${stable(child)}`).join(",")}}`;
  return JSON.stringify(value);
}
