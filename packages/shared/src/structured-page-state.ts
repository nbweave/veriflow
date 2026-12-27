export type Hash = `sha256:${string}`;
export type EvidenceRef = `ev:${string}`;
export type SafeAccessibleName = string & { readonly __brand: "SafeAccessibleName<=96" };
export type NavigationPathClass =
  | "ROOT"
  | "LOGIN"
  | "REGISTER"
  | "PROFILE"
  | "SETTINGS"
  | "PUBLIC_PROFILE"
  | "OTHER_SAME_ORIGIN";

export type StructuredPageState = Readonly<{
  schemaVersion: "structured-page-state/v1";
  observationId: string;
  capturedAt: string;
  site: {
    siteId: string;
    canonicalHost: string;
    location: { scheme: "https"; origin: string; path: string; pathClass: NavigationPathClass; queryKeys: string[] };
  };
  stage: "OBSERVING" | "REGISTERING" | "VERIFYING_EMAIL" | "LOGGING_IN" | "PLACING" | "VERIFYING_PUBLIC";
  page: {
    kind: "UNKNOWN" | "REGISTRATION" | "LOGIN" | "PROFILE" | "PUBLIC_PROFILE";
    frameworkHints: string[];
    dialogs: Array<{
      id: string;
      kind: "DIALOG" | "MODAL";
      ariaRole: "dialog" | "alertdialog";
      accessibleName: SafeAccessibleName | null;
      labelHash: Hash;
    }>;
  };
  session: {
    contextGeneration: number;
    mode: "ANONYMOUS" | "CREDENTIAL_BOUND" | "AUTHENTICATED_READONLY";
    credentialPath: "NONE" | "EXISTING_ACCOUNT" | "FRESH";
    auth: "UNPROVEN" | "PENDING" | "CLEAN_LOGIN_VERIFIED" | "FAILED";
    emailVerification: "NOT_REQUIRED" | "PENDING" | "CODE_AVAILABLE" | "LINK_AVAILABLE" | "VERIFIED" | "FAILED";
  };
  surfaces: Array<{
    surfaceId: string;
    role: "REGISTRATION" | "LOGIN" | "VERIFICATION" | "PROFILE" | "PLACEMENT" | "UNKNOWN";
    formFingerprint: Hash;
    method: "GET" | "POST" | "PUT" | "PATCH" | "UNKNOWN";
    actionPath: string;
    active: boolean;
    blockers: Array<"CAPTCHA" | "MFA" | "PHONE" | "PAYMENT">;
    readiness: { required: number; satisfied: number; blocking: number; commitAvailable: boolean };
    commit:
      | { kind: "NONE" | "UNKNOWN" }
      | {
        kind: "NATIVE_FORM" | "DECLARATIVE_BUTTON" | "OWNED_JS_ACTION" | "AUTOSAVE";
        method: "POST" | "PUT" | "PATCH";
        sameOrigin: true;
        current: true;
        evidenceRefs: EvidenceRef[];
      };
  }>;
  controls: Array<{
    controlId: string;
    surfaceId: string | null;
    kind: "INPUT" | "BUTTON" | "LINK" | "SELECT" | "CHECKBOX";
    ariaRole: "textbox" | "button" | "link" | "combobox" | "checkbox" | "radio" | "option" | "menuitem" | "tab" | "generic";
    accessibleName: SafeAccessibleName | null;
    ariaState: {
      checked: boolean | null;
      expanded: boolean | null;
      pressed: boolean | null;
      selected: boolean | null;
      invalid: boolean | null;
      readonly: boolean;
    };
    semanticRole:
      | "EMAIL"
      | "PASSWORD"
      | "PASSWORD_CONFIRMATION"
      | "USERNAME"
      | "LOGIN_IDENTIFIER"
      | "EMAIL_VERIFICATION_CODE"
      | "PROFILE_ADDRESS"
      | "DISPLAY_NAME"
      | "PLACEMENT_CONTENT"
      | "WEBSITE"
      | "WEBSITE_TITLE"
      | "WEBSITE_ADD"
      | "WEBSITE_SAVE"
      | "PROFILE_SAVE"
      | "COUNTRY"
      | "CATEGORY"
      | "UNKNOWN";
    labelHash: Hash;
    required: boolean;
    disabled: boolean;
    completion: "EMPTY" | "PRESENT" | "SATISFIED" | "CHECKED" | "UNCHECKED" | "UNKNOWN";
    // CHECK_VIA_LABEL: a checkbox that is itself not visible and is checked through its one visible label.
    capabilities: Array<"FILL" | "CLICK" | "CHECK" | "CHECK_VIA_LABEL" | "SELECT">;
    validation: Array<{
      code:
        | "EMAIL_ALREADY_REGISTERED"
        | "REQUIRED"
        | "INVALID_FORMAT"
        | "ALREADY_TAKEN"
        | "TOO_SHORT"
        | "TOO_LONG"
        | "SERVER_REJECTED_SATISFIED_CONTROL"
        | "FORM_VALIDATION_UNASSIGNED";
      blocking: boolean;
      evidenceRef: EvidenceRef;
    }>;
  }>;
  actions: Array<{
    actionId: string;
    tool: "NAVIGATE" | "FILL" | "CLICK" | "CHECK" | "SELECT_OPTION";
    controlId: string | null;
    navigationRef: EvidenceRef | null;
    navigation: { semanticLabel: SafeAccessibleName; path: string; pathClass: NavigationPathClass; sameOrigin: true } | null;
    valueRef:
      | "EMAIL"
      | "PASSWORD"
      | "PASSWORD_CONFIRMATION"
      | "USERNAME"
      | "PROFILE_ADDRESS"
      | "WEBSITE"
      | "WEBSITE_TITLE"
      | "DISPLAY_NAME"
      | "PLACEMENT_CONTENT"
      | "EMAIL_VERIFICATION_CODE"
      | "LOGIN_IDENTIFIER"
      | null;
    semanticFamily: string;
    selection?: { label: SafeAccessibleName; valueHash: Hash };
    derivedIntent: "NAVIGATION" | "NON_MUTATING_CONTROL" | "REGISTRATION_SUBMIT" | "LOGIN_SUBMIT" | "EMAIL_VERIFICATION_SUBMIT" | "PLACEMENT_WRITE" | "UNKNOWN_MUTATION";
    evidenceRefs: EvidenceRef[];
  }>;
  blockers: Array<{
    code: "CAPTCHA" | "MFA" | "PHONE" | "PAYMENT" | "POLICY" | "UNSAFE_HOST" | "UNSUPPORTED_CONTROL";
    scope: "PAGE" | "SURFACE" | "CONTROL";
    evidenceRefs: EvidenceRef[];
  }>;
  progress: {
    businessCheckpoint: string;
    completedSemanticActions: string[];
    failedTransitionIds: string[];
    materialTransition: boolean;
    registrationSubmitOutcome: "NOT_ATTEMPTED" | "REJECTED" | "VERIFICATION" | "ACCOUNT" | "UNKNOWN";
    placementPersistence: "NOT_STARTED" | "PROVEN" | "FAILED" | "UNCERTAIN";
  };
  evidence: Array<{ ref: EvidenceRef; class: "DOM" | "NETWORK" | "VALIDATION" | "AUTH" | "POLICY" | "HISTORICAL_HINT"; digest: Hash }>;
  hashes: { executionStateHash: Hash; semanticStateHash: Hash; familyFingerprint: Hash | null };
}>;

/** The family of the one action a mailbox-issued magic link becomes. The worker
 * synthesizes that action and the API admits it, so both import this rather
 * than repeating a security-relevant literal. */
export const MAILBOX_MAGIC_LINK_SEMANTIC_FAMILY = "mailbox-magic-link-verification" as const;
/** Placeholder paths that stand in for a token-bearing location. No site
 * serves them, so nothing may ever navigate to one. */
export const MAILBOX_MAGIC_LINK_NAVIGATION_PATH = "/__veriflow_mailbox_verification__" as const;
export const MAILBOX_MAGIC_LINK_RESULT_PATH = "/__veriflow_mailbox_verification_result__" as const;

/** Derives the action identity of a magic link from the server-issued artifact
 * id. It is a binding, not authority: anyone holding the id can compute it. */
export function mailboxMagicLinkVerificationIdentity(artifactId: string) {
  const evidenceDigest = structuredDigest({ kind: "MAILBOX_VERIFICATION_ARTIFACT", artifactId, pathClass: "OPAQUE_SAME_ORIGIN_MAGIC_LINK" });
  return Object.freeze({
    evidenceDigest,
    evidenceRef: `ev:${evidenceDigest.slice("sha256:".length)}` as EvidenceRef,
    actionId: `magic-link-${evidenceDigest.slice(-24)}`,
  });
}

const LIMITS = Object.freeze({ surfaces: 16, controls: 96, actions: 64, blockers: 32, evidence: 256, dialogs: 8 });
const PATH_CLASSES = ["ROOT", "LOGIN", "REGISTER", "PROFILE", "SETTINGS", "PUBLIC_PROFILE", "OTHER_SAME_ORIGIN"] as const;
const SEMANTIC_ROLES = ["EMAIL", "PASSWORD", "PASSWORD_CONFIRMATION", "USERNAME", "LOGIN_IDENTIFIER", "EMAIL_VERIFICATION_CODE", "PROFILE_ADDRESS", "DISPLAY_NAME", "PLACEMENT_CONTENT", "WEBSITE", "WEBSITE_TITLE", "WEBSITE_ADD", "WEBSITE_SAVE", "PROFILE_SAVE", "COUNTRY", "CATEGORY", "UNKNOWN"] as const;

export function computeStructuredPageStateHashes(
  state: Omit<StructuredPageState, "hashes">,
  familyFingerprint: Hash | null
): StructuredPageState["hashes"] {
  const semanticStateHash = structuredDigest({
    site: {
      canonicalHost: state.site.canonicalHost,
      origin: state.site.location.origin,
      path: state.site.location.path,
      pathClass: state.site.location.pathClass
    },
    stage: state.stage,
    page: {
      kind: state.page.kind,
      frameworkHints: state.page.frameworkHints,
      dialogs: state.page.dialogs.map(({ kind, ariaRole, accessibleName, labelHash }) => ({ kind, ariaRole, accessibleName, labelHash }))
    },
    session: state.session,
    surfaces: state.surfaces.map(({ surfaceId: _surfaceId, ...surface }) => ({
      ...surface,
      commit: { ...surface.commit, evidenceRefs: undefined }
    })).sort(stableCompare),
    controls: state.controls.map(({ controlId: _controlId, surfaceId, ...control }) => ({
      ...control,
      validation: control.validation.map(({ evidenceRef: _evidenceRef, ...validation }) => validation),
      surfaceRole: state.surfaces.find((surface) => surface.surfaceId === surfaceId)?.role ?? null
    })).sort(stableCompare),
    actions: state.actions.map(({ actionId: _actionId, controlId: _controlId, navigationRef: _navigationRef, evidenceRefs: _evidenceRefs, ...action }) => action).sort(stableCompare),
    blockers: state.blockers.map(({ evidenceRefs: _evidenceRefs, ...blocker }) => blocker).sort(stableCompare),
    progress: { ...state.progress, businessCheckpoint: undefined, failedTransitionIds: undefined }
  });
  const executionStateHash = structuredDigest({
    site: state.site,
    stage: state.stage,
    page: state.page,
    session: state.session,
    surfaces: state.surfaces,
    controls: state.controls,
    actions: state.actions,
    blockers: state.blockers,
    progress: state.progress,
    evidence: state.evidence
  });
  return { executionStateHash, semanticStateHash, familyFingerprint };
}

export function parseStructuredPageState(input: unknown): StructuredPageState {
  const value = object(input, "StructuredPageState");
  exact(value, ["schemaVersion", "observationId", "capturedAt", "site", "stage", "page", "session", "surfaces", "controls", "actions", "blockers", "progress", "evidence", "hashes"]);
  literal(value.schemaVersion, "structured-page-state/v1", "schemaVersion");
  opaque(value.observationId, "observationId");
  instant(value.capturedAt, "capturedAt");
  parseSite(value.site);
  member(value.stage, ["OBSERVING", "REGISTERING", "VERIFYING_EMAIL", "LOGGING_IN", "PLACING", "VERIFYING_PUBLIC"], "stage");
  parsePage(value.page);
  parseSession(value.session);
  boundedArray(value.surfaces, LIMITS.surfaces, "surfaces").forEach(parseSurface);
  boundedArray(value.controls, LIMITS.controls, "controls").forEach(parseControl);
  boundedArray(value.actions, LIMITS.actions, "actions").forEach(parseAction);
  boundedArray(value.blockers, LIMITS.blockers, "blockers").forEach(parseBlocker);
  parseProgress(value.progress);
  boundedArray(value.evidence, LIMITS.evidence, "evidence").forEach(parseEvidence);
  const hashes = object(value.hashes, "hashes");
  exact(hashes, ["executionStateHash", "semanticStateHash", "familyFingerprint"]);
  hash(hashes.executionStateHash, "hashes.executionStateHash");
  hash(hashes.semanticStateHash, "hashes.semanticStateHash");
  if (hashes.familyFingerprint !== null) hash(hashes.familyFingerprint, "hashes.familyFingerprint");
  return input as StructuredPageState;
}

export function parseCanonicalStructuredPageState(input: unknown): StructuredPageState {
  const state = parseStructuredPageState(input);
  const { hashes, ...body } = state;
  const canonical = computeStructuredPageStateHashes(body, hashes.familyFingerprint);
  if (canonical.executionStateHash !== hashes.executionStateHash || canonical.semanticStateHash !== hashes.semanticStateHash) {
    throw new Error("StructuredPageState hashes are not canonical");
  }
  return state;
}

export function toSafeAccessibleName(input: string | null | undefined): SafeAccessibleName | null {
  if (typeof input !== "string") return null;
  const normalized = input.normalize("NFKC")
    .replace(/\bhttps?:\/\/[^\s<>"']+/giu, "[url]")
    .replace(/\bwww\.[^\s<>"']+/giu, "[url]")
    .replace(/\b[\p{L}\p{N}._%+-]+@[\p{L}\p{N}.-]+\.[\p{L}]{2,}\b/giu, "[email]")
    .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/gu, "[token]")
    .replace(/\b(?:token|secret|otp|api[-_ ]?key|verification[-_ ]?code|code)\s*[:=#-]?\s*[A-Za-z0-9._~+/=-]{4,}\b/giu, "[secret]")
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\b/giu, "[id]")
    .replace(/\b(?=[A-Za-z0-9_-]{16,}\b)(?=[A-Za-z0-9_-]*[A-Za-z])(?=[A-Za-z0-9_-]*\d)[A-Za-z0-9_-]+\b/gu, "[token]")
    .replace(/\p{N}{6,}/gu, "[number]")
    .replace(/\s+/gu, " ")
    .trim();
  const bounded = [...normalized].slice(0, 96).join("").trim();
  return bounded ? bounded as SafeAccessibleName : null;
}

function parseSite(input: unknown) {
  const site = object(input, "site");
  exact(site, ["siteId", "canonicalHost", "location"]);
  opaque(site.siteId, "site.siteId");
  const host = boundedString(site.canonicalHost, "site.canonicalHost", 253);
  let parsed: URL;
  try { parsed = new URL(`https://${host}`); } catch { throw new Error("site.canonicalHost is invalid"); }
  if (parsed.hostname !== host || parsed.origin !== `https://${host}` || host !== host.toLowerCase()) throw new Error("site.canonicalHost is invalid");
  const location = object(site.location, "site.location");
  exact(location, ["scheme", "origin", "path", "pathClass", "queryKeys"]);
  literal(location.scheme, "https", "site.location.scheme");
  const origin = boundedString(location.origin, "site.location.origin", 320);
  let parsedOrigin: URL;
  try { parsedOrigin = new URL(origin); } catch { throw new Error("site.location.origin is invalid"); }
  if (
    parsedOrigin.protocol !== "https:" ||
    parsedOrigin.username ||
    parsedOrigin.password ||
    parsedOrigin.port ||
    parsedOrigin.pathname !== "/" ||
    parsedOrigin.search ||
    parsedOrigin.hash ||
    parsedOrigin.origin !== origin ||
    canonicalHost(parsedOrigin.hostname) !== host
  ) throw new Error("site.location.origin is invalid");
  path(location.path, "site.location.path");
  member(location.pathClass, PATH_CLASSES, "site.location.pathClass");
  boundedArray(location.queryKeys, 16, "site.location.queryKeys").forEach((key, index) => boundedString(key, `site.location.queryKeys[${index}]`, 96));
}

function canonicalHost(input: string) {
  return input.trim().toLowerCase().replace(/\.$/u, "").replace(/^www\./u, "");
}

function parsePage(input: unknown) {
  const page = object(input, "page");
  exact(page, ["kind", "frameworkHints", "dialogs"]);
  member(page.kind, ["UNKNOWN", "REGISTRATION", "LOGIN", "PROFILE", "PUBLIC_PROFILE"], "page.kind");
  boundedArray(page.frameworkHints, 8, "page.frameworkHints").forEach((hint, index) => boundedString(hint, `page.frameworkHints[${index}]`, 64));
  boundedArray(page.dialogs, LIMITS.dialogs, "page.dialogs").forEach((input, index) => {
    const dialog = object(input, `page.dialogs[${index}]`);
    exact(dialog, ["id", "kind", "ariaRole", "accessibleName", "labelHash"]);
    opaque(dialog.id, `page.dialogs[${index}].id`);
    member(dialog.kind, ["DIALOG", "MODAL"], `page.dialogs[${index}].kind`);
    member(dialog.ariaRole, ["dialog", "alertdialog"], `page.dialogs[${index}].ariaRole`);
    safeName(dialog.accessibleName, `page.dialogs[${index}].accessibleName`);
    hash(dialog.labelHash, `page.dialogs[${index}].labelHash`);
  });
}

function parseSession(input: unknown) {
  const session = object(input, "session");
  exact(session, ["contextGeneration", "mode", "credentialPath", "auth", "emailVerification"]);
  nonNegativeInteger(session.contextGeneration, "session.contextGeneration");
  member(session.mode, ["ANONYMOUS", "CREDENTIAL_BOUND", "AUTHENTICATED_READONLY"], "session.mode");
  member(session.credentialPath, ["NONE", "EXISTING_ACCOUNT", "FRESH"], "session.credentialPath");
  member(session.auth, ["UNPROVEN", "PENDING", "CLEAN_LOGIN_VERIFIED", "FAILED"], "session.auth");
  member(session.emailVerification, ["NOT_REQUIRED", "PENDING", "CODE_AVAILABLE", "LINK_AVAILABLE", "VERIFIED", "FAILED"], "session.emailVerification");
}

function parseSurface(input: unknown, index: number) {
  const name = `surfaces[${index}]`;
  const surface = object(input, name);
  exact(surface, ["surfaceId", "role", "formFingerprint", "method", "actionPath", "active", "blockers", "readiness", "commit"]);
  opaque(surface.surfaceId, `${name}.surfaceId`);
  member(surface.role, ["REGISTRATION", "LOGIN", "VERIFICATION", "PROFILE", "PLACEMENT", "UNKNOWN"], `${name}.role`);
  hash(surface.formFingerprint, `${name}.formFingerprint`);
  member(surface.method, ["GET", "POST", "PUT", "PATCH", "UNKNOWN"], `${name}.method`);
  path(surface.actionPath, `${name}.actionPath`);
  bool(surface.active, `${name}.active`);
  boundedArray(surface.blockers, 4, `${name}.blockers`).forEach((code) => member(code, ["CAPTCHA", "MFA", "PHONE", "PAYMENT"], `${name}.blockers`));
  const readiness = object(surface.readiness, `${name}.readiness`);
  exact(readiness, ["required", "satisfied", "blocking", "commitAvailable"]);
  nonNegativeInteger(readiness.required, `${name}.readiness.required`);
  nonNegativeInteger(readiness.satisfied, `${name}.readiness.satisfied`);
  nonNegativeInteger(readiness.blocking, `${name}.readiness.blocking`);
  bool(readiness.commitAvailable, `${name}.readiness.commitAvailable`);
  const commit = object(surface.commit, `${name}.commit`);
  const kind = member(commit.kind, ["NONE", "UNKNOWN", "NATIVE_FORM", "DECLARATIVE_BUTTON", "OWNED_JS_ACTION", "AUTOSAVE"], `${name}.commit.kind`);
  if (kind === "NONE" || kind === "UNKNOWN") exact(commit, ["kind"]);
  else {
    exact(commit, ["kind", "method", "sameOrigin", "current", "evidenceRefs"]);
    member(commit.method, ["POST", "PUT", "PATCH"], `${name}.commit.method`);
    literal(commit.sameOrigin, true, `${name}.commit.sameOrigin`);
    literal(commit.current, true, `${name}.commit.current`);
    evidenceRefs(commit.evidenceRefs, `${name}.commit.evidenceRefs`);
  }
}

function parseControl(input: unknown, index: number) {
  const name = `controls[${index}]`;
  const control = object(input, name);
  exact(control, ["controlId", "surfaceId", "kind", "ariaRole", "accessibleName", "ariaState", "semanticRole", "labelHash", "required", "disabled", "completion", "capabilities", "validation"]);
  opaque(control.controlId, `${name}.controlId`);
  if (control.surfaceId !== null) opaque(control.surfaceId, `${name}.surfaceId`);
  member(control.kind, ["INPUT", "BUTTON", "LINK", "SELECT", "CHECKBOX"], `${name}.kind`);
  member(control.ariaRole, ["textbox", "button", "link", "combobox", "checkbox", "radio", "option", "menuitem", "tab", "generic"], `${name}.ariaRole`);
  safeName(control.accessibleName, `${name}.accessibleName`);
  const aria = object(control.ariaState, `${name}.ariaState`);
  exact(aria, ["checked", "expanded", "pressed", "selected", "invalid", "readonly"]);
  for (const key of ["checked", "expanded", "pressed", "selected", "invalid"] as const) nullableBoolean(aria[key], `${name}.ariaState.${key}`);
  bool(aria.readonly, `${name}.ariaState.readonly`);
  member(control.semanticRole, SEMANTIC_ROLES, `${name}.semanticRole`);
  hash(control.labelHash, `${name}.labelHash`);
  bool(control.required, `${name}.required`);
  bool(control.disabled, `${name}.disabled`);
  member(control.completion, ["EMPTY", "PRESENT", "SATISFIED", "CHECKED", "UNCHECKED", "UNKNOWN"], `${name}.completion`);
  boundedArray(control.capabilities, 4, `${name}.capabilities`).forEach((capability) => member(capability, ["FILL", "CLICK", "CHECK", "CHECK_VIA_LABEL", "SELECT"], `${name}.capabilities`));
  boundedArray(control.validation, 16, `${name}.validation`).forEach((input, validationIndex) => {
    const validation = object(input, `${name}.validation[${validationIndex}]`);
    exact(validation, ["code", "blocking", "evidenceRef"]);
    member(validation.code, ["EMAIL_ALREADY_REGISTERED", "REQUIRED", "INVALID_FORMAT", "ALREADY_TAKEN", "TOO_SHORT", "TOO_LONG", "SERVER_REJECTED_SATISFIED_CONTROL", "FORM_VALIDATION_UNASSIGNED"], `${name}.validation.code`);
    bool(validation.blocking, `${name}.validation.blocking`);
    evidenceRef(validation.evidenceRef, `${name}.validation.evidenceRef`);
  });
}

function parseAction(input: unknown, index: number) {
  const name = `actions[${index}]`;
  const action = object(input, name);
  exact(action, ["actionId", "tool", "controlId", "navigationRef", "navigation", "valueRef", "semanticFamily", "derivedIntent", "evidenceRefs", ...("selection" in action ? ["selection"] : [])]);
  opaque(action.actionId, `${name}.actionId`);
  member(action.tool, ["NAVIGATE", "FILL", "CLICK", "CHECK", "SELECT_OPTION"], `${name}.tool`);
  if (action.controlId !== null) opaque(action.controlId, `${name}.controlId`);
  if (action.navigationRef !== null) evidenceRef(action.navigationRef, `${name}.navigationRef`);
  if (action.navigation !== null) {
    const navigation = object(action.navigation, `${name}.navigation`);
    exact(navigation, ["semanticLabel", "path", "pathClass", "sameOrigin"]);
    safeName(navigation.semanticLabel, `${name}.navigation.semanticLabel`, false);
    path(navigation.path, `${name}.navigation.path`);
    member(navigation.pathClass, PATH_CLASSES, `${name}.navigation.pathClass`);
    literal(navigation.sameOrigin, true, `${name}.navigation.sameOrigin`);
  }
  if (action.valueRef !== null) member(action.valueRef, ["EMAIL", "PASSWORD", "PASSWORD_CONFIRMATION", "USERNAME", "PROFILE_ADDRESS", "WEBSITE", "WEBSITE_TITLE", "DISPLAY_NAME", "PLACEMENT_CONTENT", "EMAIL_VERIFICATION_CODE", "LOGIN_IDENTIFIER"], `${name}.valueRef`);
  boundedString(action.semanticFamily, `${name}.semanticFamily`, 160);
  member(action.derivedIntent, ["NAVIGATION", "NON_MUTATING_CONTROL", "REGISTRATION_SUBMIT", "LOGIN_SUBMIT", "EMAIL_VERIFICATION_SUBMIT", "PLACEMENT_WRITE", "UNKNOWN_MUTATION"], `${name}.derivedIntent`);
  evidenceRefs(action.evidenceRefs, `${name}.evidenceRefs`);
  if ("selection" in action) {
    if (action.tool !== "SELECT_OPTION" || action.derivedIntent !== "NON_MUTATING_CONTROL" || action.valueRef !== null || action.controlId === null) throw new Error("SELECT_OPTION_BINDING_INVALID");
    const selection = object(action.selection, `${name}.selection`);
    exact(selection, ["label", "valueHash"]);
    safeName(selection.label, `${name}.selection.label`, false);
    hash(selection.valueHash, `${name}.selection.valueHash`);
  }
}

function parseBlocker(input: unknown, index: number) {
  const name = `blockers[${index}]`;
  const blocker = object(input, name);
  exact(blocker, ["code", "scope", "evidenceRefs"]);
  member(blocker.code, ["CAPTCHA", "MFA", "PHONE", "PAYMENT", "POLICY", "UNSAFE_HOST", "UNSUPPORTED_CONTROL"], `${name}.code`);
  member(blocker.scope, ["PAGE", "SURFACE", "CONTROL"], `${name}.scope`);
  evidenceRefs(blocker.evidenceRefs, `${name}.evidenceRefs`);
}

function parseProgress(input: unknown) {
  const progress = object(input, "progress");
  exact(progress, ["businessCheckpoint", "completedSemanticActions", "failedTransitionIds", "materialTransition", "registrationSubmitOutcome", "placementPersistence"]);
  boundedString(progress.businessCheckpoint, "progress.businessCheckpoint", 160);
  boundedArray(progress.completedSemanticActions, 64, "progress.completedSemanticActions").forEach((item, index) => boundedString(item, `progress.completedSemanticActions[${index}]`, 160));
  boundedArray(progress.failedTransitionIds, 64, "progress.failedTransitionIds").forEach((item, index) => boundedString(item, `progress.failedTransitionIds[${index}]`, 160));
  bool(progress.materialTransition, "progress.materialTransition");
  member(progress.registrationSubmitOutcome, ["NOT_ATTEMPTED", "REJECTED", "VERIFICATION", "ACCOUNT", "UNKNOWN"], "progress.registrationSubmitOutcome");
  member(progress.placementPersistence, ["NOT_STARTED", "PROVEN", "FAILED", "UNCERTAIN"], "progress.placementPersistence");
}

function parseEvidence(input: unknown, index: number) {
  const name = `evidence[${index}]`;
  const evidence = object(input, name);
  exact(evidence, ["ref", "class", "digest"]);
  evidenceRef(evidence.ref, `${name}.ref`);
  member(evidence.class, ["DOM", "NETWORK", "VALIDATION", "AUTH", "POLICY", "HISTORICAL_HINT"], `${name}.class`);
  hash(evidence.digest, `${name}.digest`);
}

function object(input: unknown, name: string): Record<string, unknown> {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error(`${name} must be an object`);
  return input as Record<string, unknown>;
}

function exact(value: Record<string, unknown>, keys: readonly string[]) {
  const allowed = new Set(keys);
  const unknown = Object.keys(value).find((key) => !allowed.has(key));
  if (unknown) throw new Error(`unknown field: ${unknown}`);
  const missing = keys.find((key) => !(key in value));
  if (missing) throw new Error(`missing field: ${missing}`);
}

function boundedArray(input: unknown, limit: number, name: string): unknown[] {
  if (!Array.isArray(input) || input.length > limit) throw new Error(`${name} must be an array with at most ${limit} items`);
  return input;
}

function boundedString(input: unknown, name: string, max: number): string {
  if (typeof input !== "string" || !input || [...input].length > max || /[\u0000-\u001f\u007f]/u.test(input)) throw new Error(`${name} must be a bounded string`);
  return input;
}

function opaque(input: unknown, name: string) {
  if (typeof input !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,190}$/u.test(input)) throw new Error(`${name} must be an opaque identifier`);
}

function path(input: unknown, name: string) {
  const value = boundedString(input, name, 512);
  if (!value.startsWith("/") || value.startsWith("//") || value.includes("\\") || value.includes("?") || value.includes("#")) throw new Error(`${name} must be a normalized path`);
}

function safeName(input: unknown, name: string, nullable = true) {
  if (input === null && nullable) return;
  if (typeof input !== "string" || !input || input !== toSafeAccessibleName(input)) throw new Error(`${name} must be a canonical safe accessible name`);
}

function evidenceRefs(input: unknown, name: string) {
  boundedArray(input, 16, name).forEach((ref, index) => evidenceRef(ref, `${name}[${index}]`));
}

function evidenceRef(input: unknown, name: string) {
  if (typeof input !== "string" || !/^ev:[a-f0-9]{64}$/u.test(input)) throw new Error(`${name} is invalid`);
}

function hash(input: unknown, name: string) {
  if (typeof input !== "string" || !/^sha256:[a-f0-9]{64}$/u.test(input)) throw new Error(`${name} is invalid`);
}

function instant(input: unknown, name: string) {
  const value = boundedString(input, name, 64);
  const millis = Date.parse(value);
  if (!Number.isFinite(millis) || new Date(millis).toISOString() !== value) throw new Error(`${name} must be an ISO instant`);
}

function member<T extends string>(input: unknown, values: readonly T[], name: string): T {
  if (typeof input !== "string" || !(values as readonly string[]).includes(input)) throw new Error(`${name} is invalid`);
  return input as T;
}

function literal(input: unknown, expected: string | boolean, name: string) {
  if (input !== expected) throw new Error(`${name} must equal ${String(expected)}`);
}

function bool(input: unknown, name: string) {
  if (typeof input !== "boolean") throw new Error(`${name} must be boolean`);
}

function nullableBoolean(input: unknown, name: string) {
  if (input !== null && typeof input !== "boolean") throw new Error(`${name} must be boolean or null`);
}

function nonNegativeInteger(input: unknown, name: string) {
  if (!Number.isSafeInteger(input) || Number(input) < 0 || Number(input) > 1_000_000) throw new Error(`${name} must be a bounded non-negative integer`);
}

function stableCompare(left: unknown, right: unknown) {
  return stableSerialize(left).localeCompare(stableSerialize(right));
}

function structuredDigest(value: unknown): Hash {
  return `sha256:${createHash("sha256").update(stableSerialize(value)).digest("hex")}`;
}

function stableSerialize(value: unknown): string {
  return JSON.stringify(canonicalValue(value));
}

function canonicalValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalValue);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value as Record<string, unknown>)
    .filter(([, item]) => item !== undefined)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, item]) => [key, canonicalValue(item)]));
}
import { createHash } from "node:crypto";
