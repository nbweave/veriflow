import { createHash } from "node:crypto";
import {
  computeStructuredPageStateHashes,
  toSafeAccessibleName,
  type EvidenceRef,
  type Hash,
  type NavigationPathClass,
  type SafeAccessibleName,
  type StructuredPageState
} from "@veriflow/shared";
import { deriveAgentAdmissibleActions, type AgentControl, type AgentObservation, type AgentToolCall, type AgentValidationCode } from "./platform-agent-workflow";
import { deriveAgentMutationIntent, deriveBusinessFormRole, deriveBusinessProgressSnapshot, selectActiveBusinessForm } from "./platform-registration-progress";

export type { EvidenceRef, Hash, NavigationPathClass, SafeAccessibleName, StructuredPageState } from "@veriflow/shared";

export type StructuredPageStateContext = Readonly<{
  observationId: string;
  capturedAt: string;
  siteId: string;
  contextGeneration: number;
  frameworkHints?: readonly string[];
  failedTransitionIds?: readonly string[];
}>;

type EvidenceClass = StructuredPageState["evidence"][number]["class"];
type AddEvidence = (evidenceClass: EvidenceClass, basis: unknown) => EvidenceRef | null;

const MAX_SURFACES = 16;
const MAX_CONTROLS = 96;
const MAX_ACTIONS = 64;
const MAX_EVIDENCE = 256;
const MAX_VALIDATIONS = 64;
const MAX_BLOCKERS = 32;

export function extractStructuredPageState(observation: AgentObservation, context: StructuredPageStateContext): StructuredPageState {
  const currentUrl = validatedCurrentUrl(observation);
  const canonicalHost = canonicalDomain(observation.domain);
  const capturedAt = validatedContext(context);
  const frameworkHints = canonicalFrameworkHints(context.frameworkHints ?? []);
  const evidenceCatalog = createEvidenceCatalog();
  const activeFormId = observation.activeBusinessForm?.formId ?? selectActiveBusinessForm(observation)?.form.id ?? null;
  const surfaces = observation.forms.slice(0, MAX_SURFACES).map((form) => {
    const role = surfaceRole(observation, form);
    const commit = surfaceCommit(form, currentUrl, context.observationId, evidenceCatalog.add);
    return {
      surfaceId: form.id,
      role,
      formFingerprint: formFingerprint(form, role),
      method: mutationMethod(form.method, true),
      actionPath: normalizedPath(form.actionPath, currentUrl),
      active: form.id === activeFormId,
      blockers: [...new Set([
        ...(form.blockers ?? []),
        ...(observation.captcha.state === "PRESENT" && (observation.captcha.pageGlobal || observation.captcha.formIds?.includes(form.id)) ? ["CAPTCHA" as const] : []),
      ])],
      readiness: {
        required: boundedCount(form.progress.requiredControls),
        satisfied: boundedCount(form.progress.satisfiedRequiredControls),
        blocking: boundedCount(form.progress.blockingRequiredControls + (form.progress.serverBlockingControls ?? 0)),
        commitAvailable: commit.kind !== "NONE" && commit.kind !== "UNKNOWN" && form.progress.formReadyForSubmit,
      },
      commit,
    } satisfies StructuredPageState["surfaces"][number];
  });
  const surfaceIds = new Set(surfaces.map((surface) => surface.surfaceId));
  const seenControlIds = new Set<string>();
  const validationBudget = { remaining: MAX_VALIDATIONS };
  const controls = [
    ...observation.forms.slice(0, MAX_SURFACES).flatMap((form) => form.controls.map((control) => ({ control, surfaceId: form.id, form }))),
    ...observation.actions.map((control) => {
      const form = control.formId ? observation.forms.find((candidate) => candidate.id === control.formId) : undefined;
      return { control, surfaceId: control.formId && surfaceIds.has(control.formId) ? control.formId : null, form };
    }),
  ].flatMap(({ control, surfaceId, form }) => {
    if (seenControlIds.has(control.id) || seenControlIds.size >= MAX_CONTROLS) return [];
    seenControlIds.add(control.id);
    return [canonicalControl(control, surfaceId, observation, form, context.observationId, evidenceCatalog.add, validationBudget)];
  });
  const actions = canonicalActions(observation, currentUrl, context.observationId, controls, evidenceCatalog.add);
  const blockers = canonicalBlockers(observation, surfaces, controls, context.observationId, evidenceCatalog.add);
  for (const value of observation.relevantText.slice(0, 32)) evidenceCatalog.add("DOM", { source: "RELEVANT_TEXT", value });
  for (const value of observation.validationErrors.slice(0, 16)) evidenceCatalog.add("VALIDATION", { source: "VALIDATION_TEXT", value });
  for (const value of observation.authEvidence.slice(0, 16)) evidenceCatalog.add("AUTH", { source: "AUTH_EVIDENCE", value });
  for (const value of observation.captcha.evidence.slice(0, 8)) evidenceCatalog.add("DOM", { source: "CAPTCHA_EVIDENCE", value });
  const session = sessionState(observation, context.contextGeneration);
  const progress = progressState(observation, context);
  const page = {
    kind: observation.pageType,
    frameworkHints,
    dialogs: (observation.dialogs ?? []).slice(0, 8).map((dialog, index) => {
      const accessibleName = safeAccessibleName(dialog.label);
      const labelHash = digest(accessibleName ?? "");
      return { id: `dialog:${index}:${labelHash.slice(-16)}`, kind: dialog.role, ariaRole: dialog.role === "MODAL" ? "alertdialog" as const : "dialog" as const, accessibleName, labelHash };
    }),
  };
  const site = {
    siteId: context.siteId,
    canonicalHost,
    location: {
      scheme: "https" as const,
      origin: currentUrl.origin,
      path: normalizedPath(currentUrl.pathname),
      pathClass: pathClass(currentUrl.pathname, observation.pageType),
      queryKeys: [...new Set([...currentUrl.searchParams.keys()].map((key) => key.normalize("NFKC").trim().toLowerCase()).filter(Boolean))].sort().slice(0, 16),
    },
  };
  const body = {
    schemaVersion: "structured-page-state/v1" as const,
    observationId: context.observationId,
    capturedAt,
    site,
    stage: observation.businessStage,
    page,
    session,
    surfaces,
    controls,
    actions,
    blockers,
    progress,
    evidence: evidenceCatalog.items,
  };
  const familyFingerprint = deriveFamilyFingerprint(observation, surfaces, frameworkHints);
  return Object.freeze({ ...body, hashes: computeStructuredPageStateHashes(body, familyFingerprint) });
}

function canonicalActions(observation: AgentObservation, currentUrl: URL, observationId: string, controls: StructuredPageState["controls"], addEvidence: AddEvidence): StructuredPageState["actions"] {
  const canonicalControls = new Map(controls.map((control) => [control.controlId, control]));
  const seen = new Set<string>();
  const actions: StructuredPageState["actions"] = [];
  for (const call of deriveAgentAdmissibleActions(observation)) {
    if (actions.length >= MAX_ACTIONS) break;
    const key = call.tool === "NAVIGATE" ? `${call.tool}:${call.url}` : call.tool === "FILL" ? `${call.tool}:${call.controlId}:${call.valueRef}` : `${call.tool}:${call.controlId}`;
    if (seen.has(key)) continue;
    if (call.tool === "NAVIGATE") {
      const matches = observation.links.filter((link) => link.url === call.url);
      if (matches.length !== 1) continue;
      const link = matches[0]!;
      const target = sameOriginNavigation(link.url, currentUrl);
      const semanticLabel = safeAccessibleName(link.label);
      if (!target || !semanticLabel) continue;
      const evidenceRef = addEvidence("DOM", { observationId, source: "CURRENT_NAVIGATION_ACTION", linkId: link.id, target: link.url, semanticLabel });
      if (!evidenceRef) break;
      seen.add(key);
      const navigation = { semanticLabel, path: normalizedPath(target.pathname), pathClass: pathClass(target.pathname), sameOrigin: true as const };
      actions.push({
        actionId: actionId({ observationId, call, evidenceRef }),
        tool: "NAVIGATE",
        controlId: null,
        navigationRef: evidenceRef,
        navigation,
        valueRef: null,
        semanticFamily: `NAVIGATION:${navigation.pathClass}`,
        derivedIntent: "NAVIGATION",
        evidenceRefs: [evidenceRef],
      });
      continue;
    }
    if (!uniqueCurrentControl(observation, call.controlId)) continue;
    const control = canonicalControls.get(call.controlId);
    if (!control) continue;
    const evidenceRef = addEvidence("DOM", { observationId, source: "CURRENT_CONTROL_ACTION", tool: call.tool, controlId: control.controlId, surfaceId: control.surfaceId, labelHash: control.labelHash, semanticRole: control.semanticRole, completion: control.completion, capabilities: control.capabilities });
    if (!evidenceRef) break;
    seen.add(key);
    actions.push({
      actionId: actionId({ observationId, call, evidenceRef }),
      tool: call.tool,
      controlId: call.controlId,
      navigationRef: null,
      navigation: null,
      valueRef: call.tool === "FILL" ? call.valueRef : null,
      semanticFamily: actionSemanticFamily(call, control),
      derivedIntent: deriveAgentMutationIntent(observation, call),
      evidenceRefs: [evidenceRef],
    });
  }
  return actions;
}

function actionSemanticFamily(call: Exclude<AgentToolCall, { tool: "NAVIGATE" }>, control: StructuredPageState["controls"][number]): string {
  return control.semanticRole === "UNKNOWN" ? `${call.tool}:${control.kind}:${control.labelHash}` : `${call.tool}:${control.semanticRole}`;
}

function uniqueCurrentControl(observation: AgentObservation, controlId: string): boolean {
  const formMatches = observation.forms.flatMap((form) => form.controls.filter((control) => control.id === controlId));
  if (formMatches.length) return formMatches.length === 1;
  return observation.actions.filter((control) => control.id === controlId).length === 1;
}

function sameOriginNavigation(value: string, currentUrl: URL): URL | null {
  try {
    const target = new URL(value);
    return target.protocol === "https:" && !target.username && !target.password && target.origin === currentUrl.origin ? target : null;
  } catch { return null; }
}

function actionId(value: unknown): string { return `action:${digest(value).slice("sha256:".length)}`; }

function createEvidenceCatalog(): { items: StructuredPageState["evidence"]; add: AddEvidence } {
  const items: StructuredPageState["evidence"] = [];
  const refs = new Set<EvidenceRef>();
  const add: AddEvidence = (evidenceClass, basis) => {
    const evidenceDigest = digest({ evidenceClass, basis });
    const ref = `ev:${evidenceDigest.slice("sha256:".length)}` as EvidenceRef;
    if (refs.has(ref)) return ref;
    if (items.length >= MAX_EVIDENCE) return null;
    refs.add(ref);
    items.push({ ref, class: evidenceClass, digest: evidenceDigest });
    return ref;
  };
  return { items, add };
}

function canonicalBlockers(
  observation: AgentObservation,
  surfaces: StructuredPageState["surfaces"],
  controls: StructuredPageState["controls"],
  observationId: string,
  addEvidence: AddEvidence,
): StructuredPageState["blockers"] {
  type Candidate = Omit<StructuredPageState["blockers"][number], "evidenceRefs"> & { key: string; basis: unknown };
  const candidates: Candidate[] = [];
  const seen = new Set<string>();
  const append = (candidate: Candidate) => { if (!seen.has(candidate.key)) { seen.add(candidate.key); candidates.push(candidate); } };
  for (const code of observation.pageBlockers ?? []) append({ key: `PAGE:${code}`, code, scope: "PAGE", basis: { source: "CURRENT_PAGE_BLOCKER", code } });
  if (observation.captcha.state === "PRESENT" && observation.captcha.pageGlobal) append({ key: "PAGE:CAPTCHA", code: "CAPTCHA", scope: "PAGE", basis: { source: "CURRENT_PAGE_CAPTCHA", evidence: observation.captcha.evidence } });
  for (const surface of surfaces) for (const code of surface.blockers) append({ key: `SURFACE:${surface.surfaceId}:${code}`, code, scope: "SURFACE", basis: { source: "CURRENT_SURFACE_BLOCKER", surfaceId: surface.surfaceId, code } });
  for (const control of controls) {
    const incomplete = !["SATISFIED", "CHECKED", "PRESENT"].includes(control.completion);
    if (control.required && incomplete && !control.capabilities.some((capability) => capability === "FILL" || capability === "CHECK" || capability === "SELECT")) append({ key: `CONTROL:${control.controlId}:UNSUPPORTED_CONTROL`, code: "UNSUPPORTED_CONTROL", scope: "CONTROL", basis: { source: "CURRENT_REQUIRED_CONTROL_UNSUPPORTED", controlId: control.controlId, surfaceId: control.surfaceId, labelHash: control.labelHash } });
  }
  return candidates.slice(0, MAX_BLOCKERS).flatMap(({ key: _key, basis, ...candidate }) => {
    const evidenceRef = addEvidence(candidate.code === "POLICY" || candidate.code === "UNSAFE_HOST" ? "POLICY" : "DOM", { observationId, ...(basis as object) });
    return evidenceRef ? [{ ...candidate, evidenceRefs: [evidenceRef] }] : [];
  });
}

function deriveFamilyFingerprint(observation: AgentObservation, surfaces: StructuredPageState["surfaces"], frameworkHints: string[]): Hash | null {
  const forms = observation.forms.slice(0, MAX_SURFACES).flatMap((form, index) => {
    const surface = surfaces[index];
    if (!surface) return [];
    const semanticRoles = [...new Set(form.controls.map((control) => control.semanticRole ?? "UNKNOWN").filter((role) => role !== "UNKNOWN"))].sort();
    const explicitRegistrationCommit = surface.role === "REGISTRATION"
      && Boolean(form.registrationCommit?.supported && form.registrationCommit.sameOrigin && form.registrationCommit.current && form.registrationCommit.commitKind !== "UNKNOWN")
      && Boolean(form.registrationCommit?.structuralEvidence.length || form.registrationCommit?.declarativeEvidence.length);
    const placementCommit = surface.role === "PLACEMENT"
      && semanticRoles.includes("WEBSITE")
      && surface.commit.kind !== "NONE"
      && surface.commit.kind !== "UNKNOWN"
      && Boolean(form.autosave || form.controls.some((control) => control.declarativeCommit || ["WEBSITE_TITLE", "WEBSITE_ADD", "WEBSITE_SAVE", "PROFILE_SAVE"].includes(control.semanticRole ?? "")));
    const frameworkDiscriminator = frameworkHints.length > 0 && semanticRoles.length > 0;
    if (!explicitRegistrationCommit && !placementCommit && !frameworkDiscriminator) return [];
    return [{
      role: surface.role,
      method: surface.method,
      semanticRoles,
      controls: form.controls.map((control) => ({
        kind: controlKind(control),
        type: normalizedControlType(control.type),
        semanticRole: control.semanticRole ?? "UNKNOWN",
        required: Boolean(control.required),
        capabilities: control.capabilities,
        structuralSignature: control.structuralContainerFingerprint ?? null,
        declarativeCommit: control.declarativeCommit ? { method: control.declarativeCommit.method, evidence: control.declarativeCommit.evidence, serializesOwningForm: control.declarativeCommit.serializesOwningForm } : null,
      })).sort((left, right) => stableSerialize(left).localeCompare(stableSerialize(right))),
      commit: familyCommit(surface.commit),
      registrationCommit: explicitRegistrationCommit ? {
        kind: form.registrationCommit!.commitKind,
        structuralEvidence: [...form.registrationCommit!.structuralEvidence].sort(),
        declarativeEvidence: [...form.registrationCommit!.declarativeEvidence].sort(),
      } : null,
      autosave: form.autosave ? { method: form.autosave.method, trigger: form.autosave.trigger, evidence: form.autosave.currentEvidence } : null,
    }];
  });
  if (!forms.length) return null;
  return digest({ schemaVersion: "structured-page-family/v1", frameworkHints, forms: forms.sort((left, right) => stableSerialize(left).localeCompare(stableSerialize(right))) });
}

function familyCommit(commit: StructuredPageState["surfaces"][number]["commit"]): string | { kind: "NATIVE_FORM" | "DECLARATIVE_BUTTON" | "OWNED_JS_ACTION" | "AUTOSAVE"; method: "POST" | "PUT" | "PATCH" } {
  return "method" in commit ? { kind: commit.kind, method: commit.method } : commit.kind;
}

function canonicalControl(
  control: AgentControl,
  surfaceId: string | null,
  observation: AgentObservation,
  form: AgentObservation["forms"][number] | undefined,
  observationId: string,
  addEvidence: AddEvidence,
  validationBudget: { remaining: number },
): StructuredPageState["controls"][number] {
  const kind = controlKind(control);
  const accessibleName = safeAccessibleName(control.label);
  const checked = kind === "CHECKBOX" ? control.completion === "CHECKED" ? true : control.completion === "UNCHECKED" ? false : null : null;
  const validation = currentControlValidation(control, observation, form, observationId, addEvidence, validationBudget);
  return {
    controlId: control.id,
    surfaceId,
    kind,
    ariaRole: ariaRole(control, kind),
    accessibleName,
    ariaState: { checked, expanded: null, pressed: null, selected: null, invalid: validation.length ? validation.some((item) => item.blocking) : null, readonly: false },
    semanticRole: control.semanticRole ?? "UNKNOWN",
    labelHash: digest(accessibleName ?? ""),
    required: Boolean(control.required),
    disabled: Boolean(control.disabled),
    completion: control.completion,
    capabilities: [control.capabilities.fill ? "FILL" as const : null, control.capabilities.click ? "CLICK" as const : null, control.capabilities.check ? "CHECK" as const : null, control.capabilities.select ? "SELECT" as const : null].filter((value): value is "FILL" | "CLICK" | "CHECK" | "SELECT" => value !== null),
    validation,
  };
}

function currentControlValidation(
  control: AgentControl,
  observation: AgentObservation,
  form: AgentObservation["forms"][number] | undefined,
  observationId: string,
  addEvidence: AddEvidence,
  budget: { remaining: number },
): StructuredPageState["controls"][number]["validation"] {
  const candidates = new Map<AgentValidationCode, { blocking: boolean; basis: unknown }>();
  for (const code of control.validation?.codes ?? []) candidates.set(code, { blocking: control.validation?.blocking ?? false, basis: { source: "CURRENT_CONTROL_VALIDATION", code } });
  if (form) {
    const identities = currentFormEvidenceIdentities(observation, form);
    for (const fact of observation.validationFacts ?? []) {
      if (!fact.active || canonicalDomain(fact.domain) !== canonicalDomain(observation.domain) || fact.controlId !== control.id || !identities.has(fact.formIdentity)) continue;
      if (fact.role !== "UNKNOWN" && fact.role !== (control.semanticRole ?? "UNKNOWN")) continue;
      const previous = candidates.get(fact.code);
      candidates.set(fact.code, { blocking: true, basis: { source: "CURRENT_PROVENANCE_BOUND_VALIDATION", formIdentity: fact.formIdentity, evidenceRunId: fact.evidenceRunId, observedAt: fact.observedAt, role: fact.role, code: fact.code, previous: previous?.basis } });
    }
  }
  const validation: StructuredPageState["controls"][number]["validation"] = [];
  for (const [code, candidate] of [...candidates].sort(([left], [right]) => left.localeCompare(right))) {
    if (budget.remaining <= 0) break;
    const evidenceRef = addEvidence("VALIDATION", { observationId, controlId: control.id, surfaceId: form?.id ?? null, ...(candidate.basis as object) });
    if (!evidenceRef) break;
    budget.remaining -= 1;
    validation.push({ code, blocking: candidate.blocking, evidenceRef });
  }
  return validation;
}

function currentFormEvidenceIdentities(observation: AgentObservation, form: AgentObservation["forms"][number]): Set<string> {
  const pagePath = new URL(observation.currentUrl).pathname;
  const runtimeIdentity = createHash("sha256").update(JSON.stringify({ domain: canonicalDomain(observation.domain), pagePath, method: form.method.toUpperCase(), actionPath: form.actionPath })).digest("hex");
  const role = surfaceRole(observation, form);
  return new Set([form.id, runtimeIdentity, formFingerprint(form, role).slice("sha256:".length)]);
}

function sessionState(observation: AgentObservation, contextGeneration: number): StructuredPageState["session"] {
  const cleanLogin = observation.accountProofProgress?.account === "CLEAN_LOGIN_VERIFIED" || observation.previousResult?.authAdjudication?.verdict === "CLEAN_LOGIN_VERIFIED";
  const authFailed = Boolean(observation.previousResult?.authAdjudication && observation.previousResult.authAdjudication.verdict !== "CLEAN_LOGIN_VERIFIED");
  const strongAuth = observation.authEvidence.some((value) => /^(?:logout|sign out|account-menu|account-control)$/iu.test(value.trim()));
  const credentialPath = observation.credentialPath === "fresh-credential" ? "FRESH" as const : observation.credentialPath ? "EXISTING_ACCOUNT" as const : "NONE" as const;
  return {
    contextGeneration,
    mode: cleanLogin || strongAuth ? "AUTHENTICATED_READONLY" : credentialPath === "NONE" ? "ANONYMOUS" : "CREDENTIAL_BOUND",
    credentialPath,
    auth: cleanLogin ? "CLEAN_LOGIN_VERIFIED" : authFailed ? "FAILED" : credentialPath === "NONE" ? "UNPROVEN" : "PENDING",
    emailVerification: observation.accountProofProgress?.emailVerification ?? (observation.registrationPostSubmitEvidence?.verificationEvidencePresent ? "PENDING" : "NOT_REQUIRED"),
  };
}

function progressState(observation: AgentObservation, context: StructuredPageStateContext): StructuredPageState["progress"] {
  const postSubmit = observation.registrationPostSubmitEvidence;
  const registrationSubmitOutcome = postSubmit?.currentRegistrationValidationPresent || observation.registrationRetry?.firstSubmitOutcome === "REGISTRATION_VALIDATION_REJECTED" ? "REJECTED"
    : postSubmit?.verificationEvidencePresent ? "VERIFICATION"
      : postSubmit?.accountSuccessEvidencePresent || postSubmit?.authEvidencePresent ? "ACCOUNT"
        : postSubmit?.submitCompleted || observation.registrationRetry?.firstSubmitOutcome === "PENDING" || observation.registrationRetry?.firstSubmitOutcome === "UNKNOWN" ? "UNKNOWN"
          : "NOT_ATTEMPTED";
  const placementPersistence = observation.previousResult?.placementPersistence?.status === "PROVEN" ? "PROVEN"
    : observation.previousResult?.placementCommit?.verdict === "GROUP_ACTION_NO_EFFECT" ? "FAILED"
      : observation.previousResult?.mutation?.mutationIntent === "PLACEMENT_WRITE" && observation.previousResult.mutation.dispatched ? "UNCERTAIN"
        : "NOT_STARTED";
  return {
    businessCheckpoint: deriveBusinessProgressSnapshot(observation).checkpoint,
    completedSemanticActions: observation.completedSemanticActions.slice(0, 32).map((action) => action.tool === "FILL" ? `FILL:${action.valueRef}` : action.tool),
    failedTransitionIds: [...new Set(context.failedTransitionIds ?? [])].sort().slice(0, 32),
    materialTransition: Boolean(observation.previousResult?.mutation?.dispatched || observation.previousResult?.placementPersistence),
    registrationSubmitOutcome,
    placementPersistence,
  };
}

function surfaceRole(observation: AgentObservation, form: AgentObservation["forms"][number]): StructuredPageState["surfaces"][number]["role"] {
  const role = form.semanticRole ?? deriveBusinessFormRole(form);
  if (role === "PROFILE" && (observation.businessStage === "PLACING" || form.controls.some((control) => control.semanticRole === "WEBSITE"))) return "PLACEMENT";
  return role;
}

function surfaceCommit(form: AgentObservation["forms"][number], currentUrl: URL, observationId: string, addEvidence: AddEvidence): StructuredPageState["surfaces"][number]["commit"] {
  const method = mutationMethod(form.method, false);
  const contract = form.registrationCommit;
  if (contract?.supported && contract.sameOrigin && contract.current && method !== "UNKNOWN") {
    const kind = contract.commitKind === "NATIVE_FORM_SUBMIT" ? "NATIVE_FORM" as const
      : contract.commitKind === "DECLARATIVE_BUTTON_SUBMIT" ? "DECLARATIVE_BUTTON" as const
        : contract.commitKind === "JS_BOUND_OWNED_ACCOUNT_ACTION" ? "OWNED_JS_ACTION" as const
          : null;
    if (kind) {
      const evidenceRef = addEvidence("DOM", { observationId, source: "CURRENT_REGISTRATION_COMMIT", surfaceId: form.id, controlId: contract.controlId, ownerId: contract.ownerId, commitKind: contract.commitKind, structuralEvidence: contract.structuralEvidence, declarativeEvidence: contract.declarativeEvidence });
      return { kind, method, sameOrigin: true, current: true, evidenceRefs: evidenceRef ? [evidenceRef] : [] };
    }
  }
  const declarative = form.controls.filter((control) => control.capabilities.click && control.declarativeCommit && sameOriginActionPath(control.declarativeCommit.actionPath ?? form.actionPath, currentUrl));
  if (declarative.length === 1) {
    const control = declarative[0]!;
    const commit = control.declarativeCommit!;
    const kind = commit.evidence === "NATIVE_FORM_SUBMIT" ? "NATIVE_FORM" as const : "DECLARATIVE_BUTTON" as const;
    const evidenceRef = addEvidence("DOM", { observationId, source: "CURRENT_DECLARATIVE_COMMIT", surfaceId: form.id, controlId: control.id, method: commit.method, actionPath: commit.actionPath ?? form.actionPath, evidence: commit.evidence });
    return { kind, method: commit.method, sameOrigin: true, current: true, evidenceRefs: evidenceRef ? [evidenceRef] : [] };
  }
  const nativeSubmit = form.controls.filter((control) => control.type === "submit" && control.capabilities.click && (!control.formId || control.formId === form.id));
  if (nativeSubmit.length === 1 && method !== "UNKNOWN" && sameOriginActionPath(form.actionPath, currentUrl)) {
    const evidenceRef = addEvidence("DOM", { observationId, source: "CURRENT_NATIVE_FORM_COMMIT", surfaceId: form.id, controlId: nativeSubmit[0]!.id, method, actionPath: form.actionPath });
    return { kind: "NATIVE_FORM", method, sameOrigin: true, current: true, evidenceRefs: evidenceRef ? [evidenceRef] : [] };
  }
  if (form.autosave && ["POST", "PUT", "PATCH"].includes(form.autosave.method) && form.autosave.currentEvidence === "DECLARED_SAME_ORIGIN_MUTATION" && sameOriginActionPath(form.autosave.actionPath, currentUrl)) {
    const evidenceRef = addEvidence("DOM", { observationId, source: "CURRENT_AUTOSAVE_COMMIT", surfaceId: form.id, controlId: form.autosave.controlId, method: form.autosave.method, trigger: form.autosave.trigger, actionPath: form.autosave.actionPath });
    return { kind: "AUTOSAVE", method: form.autosave.method, sameOrigin: true, current: true, evidenceRefs: evidenceRef ? [evidenceRef] : [] };
  }
  return method === "UNKNOWN" ? { kind: "NONE" } : { kind: "UNKNOWN" };
}

function sameOriginActionPath(value: string, currentUrl: URL): boolean {
  try {
    const target = new URL(value, currentUrl);
    return target.protocol === "https:" && !target.username && !target.password && target.origin === currentUrl.origin;
  } catch { return false; }
}

function formFingerprint(form: AgentObservation["forms"][number], role: StructuredPageState["surfaces"][number]["role"]): Hash {
  return digest({
    role,
    method: mutationMethod(form.method, true),
    actionPath: normalizedPath(form.actionPath),
    controls: form.controls.map((control) => ({ kind: controlKind(control), ariaRole: ariaRole(control, controlKind(control)), semanticRole: control.semanticRole ?? "UNKNOWN", labelHash: digest(safeAccessibleName(control.label) ?? ""), required: Boolean(control.required), capabilities: control.capabilities })).sort((left, right) => stableSerialize(left).localeCompare(stableSerialize(right))),
  });
}

function controlKind(control: AgentControl): StructuredPageState["controls"][number]["kind"] {
  if (control.type?.toLowerCase() === "checkbox") return "CHECKBOX";
  if (control.options || control.capabilities.select) return "SELECT";
  if (control.kind === "button") return "BUTTON";
  if (control.kind === "link") return "LINK";
  return "INPUT";
}

function normalizedControlType(value: string | undefined): string {
  const type = value?.trim().toLowerCase() ?? "";
  return ["email", "password", "url", "text", "search", "textarea", "contenteditable", "checkbox", "radio", "submit", "button"].includes(type) ? type : type ? "other" : "unknown";
}

function ariaRole(control: AgentControl, kind: StructuredPageState["controls"][number]["kind"]): StructuredPageState["controls"][number]["ariaRole"] {
  if (kind === "CHECKBOX") return "checkbox";
  if (kind === "SELECT") return "combobox";
  if (kind === "BUTTON") return "button";
  if (kind === "LINK") return "link";
  if (control.type?.toLowerCase() === "radio") return "radio";
  return kind === "INPUT" ? "textbox" : "generic";
}

function safeAccessibleName(value: string): SafeAccessibleName | null {
  return toSafeAccessibleName(value);
}

function pathClass(value: string, pageType: AgentObservation["pageType"] = "UNKNOWN"): NavigationPathClass {
  const path = normalizedPath(value).toLowerCase();
  if (path === "/") return "ROOT";
  if (pageType === "PUBLIC_PROFILE") return "PUBLIC_PROFILE";
  if (/\/(?:register|registration|sign-?up|join|create-account)(?:\/|$)/u.test(path)) return "REGISTER";
  if (/\/(?:login|log-in|sign-?in)(?:\/|$)/u.test(path)) return "LOGIN";
  if (/\/(?:settings?|preferences?)(?:\/|$)/u.test(path)) return "SETTINGS";
  if (/\/(?:profile|account|members?|users?|u)(?:\/|$)/u.test(path)) return pageType === "PROFILE" ? "PROFILE" : "PUBLIC_PROFILE";
  return pageType === "PROFILE" ? "PROFILE" : "OTHER_SAME_ORIGIN";
}

function normalizedPath(value: string, base?: URL): string {
  let pathname = value;
  try { pathname = new URL(value, base ?? "https://canonical.invalid").pathname; } catch { pathname = "/"; }
  const normalized = pathname.replace(/\/{2,}/gu, "/").replace(/\/(?:index\.(?:php|html?))$/iu, "/").replace(/\/$/u, "");
  return normalized || "/";
}

function mutationMethod(value: string, allowGet: true): StructuredPageState["surfaces"][number]["method"];
function mutationMethod(value: string, allowGet: false): "POST" | "PUT" | "PATCH" | "UNKNOWN";
function mutationMethod(value: string, allowGet: boolean) {
  const method = value.toUpperCase();
  return ["POST", "PUT", "PATCH", ...(allowGet ? ["GET"] : [])].includes(method) ? method as "GET" | "POST" | "PUT" | "PATCH" : "UNKNOWN";
}

function validatedCurrentUrl(observation: AgentObservation): URL {
  let currentUrl: URL;
  try { currentUrl = new URL(observation.currentUrl); } catch { throw new Error("STRUCTURED_PAGE_STATE_INVALID_CURRENT_URL"); }
  if (currentUrl.protocol !== "https:" || currentUrl.username || currentUrl.password || currentUrl.port) throw new Error("STRUCTURED_PAGE_STATE_UNSAFE_CURRENT_URL");
  if (canonicalDomain(currentUrl.hostname) !== canonicalDomain(observation.domain)) throw new Error("STRUCTURED_PAGE_STATE_HOST_MISMATCH");
  return currentUrl;
}

function validatedContext(context: StructuredPageStateContext): string {
  const opaqueId = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,190}$/u;
  if (!opaqueId.test(context.observationId)) throw new Error("STRUCTURED_PAGE_STATE_INVALID_OBSERVATION_ID");
  if (!opaqueId.test(context.siteId)) throw new Error("STRUCTURED_PAGE_STATE_INVALID_SITE_ID");
  if (!Number.isSafeInteger(context.contextGeneration) || context.contextGeneration < 0) throw new Error("STRUCTURED_PAGE_STATE_INVALID_CONTEXT_GENERATION");
  const capturedAt = new Date(context.capturedAt);
  if (!Number.isFinite(capturedAt.valueOf())) throw new Error("STRUCTURED_PAGE_STATE_INVALID_CAPTURED_AT");
  return capturedAt.toISOString();
}

function canonicalFrameworkHints(values: readonly string[]): string[] {
  return [...new Set(values.map((value) => value.normalize("NFKC").trim().toLowerCase()).filter((value) => /^[a-z0-9][a-z0-9._:@/-]{0,63}$/u.test(value)))].sort().slice(0, 8);
}

function canonicalDomain(value: string): string {
  const trimmed = value.trim().toLowerCase().replace(/\.$/u, "").replace(/^www\./u, "");
  try { return new URL(`https://${trimmed}`).hostname.replace(/^www\./u, ""); } catch { throw new Error("STRUCTURED_PAGE_STATE_INVALID_DOMAIN"); }
}

function boundedCount(value: number): number { return Number.isFinite(value) ? Math.max(0, Math.min(1_000_000, Math.trunc(value))) : 0; }
function digest(value: unknown): Hash { return `sha256:${createHash("sha256").update(stableSerialize(value)).digest("hex")}`; }
function stableSerialize(value: unknown): string { return JSON.stringify(canonicalValue(value)); }
function canonicalValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalValue);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined).sort(([left], [right]) => left.localeCompare(right)).map(([key, item]) => [key, canonicalValue(item)]));
}
