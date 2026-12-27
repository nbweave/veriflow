import { createHash } from "node:crypto";
import type { AgentControl, AgentObservation, AgentPreparedRowDescriptor, AgentPreparedRowLineage } from "./platform-agent-workflow";

export type StructuredPlacementPattern =
  | "SINGLE_WEBSITE_FIELD"
  | "WEBSITE_ENTRY_GROUP"
  | "WEBSITE_WITH_OPTIONAL_TITLE"
  | "ADD_WEBSITE_ROW"
  | "AUTOSAVE_WEBSITE_FIELD";

export type StructuredPlacementCommitPattern =
  | "FORM_SUBMIT_COMMIT"
  | "GROUP_REMOTE_COMMIT"
  | "GROUP_LOCAL_THEN_FORM_COMMIT"
  | "FORM_SERIALIZES_STRUCTURED_ROWS"
  | "DYNAMIC_FORM_SERIALIZER"
  | "DECLARATIVE_AUTOSAVE"
  | "UNSUPPORTED_DYNAMIC_COMMIT"
  | "COMMIT_AMBIGUOUS";

export type StructuredPlacementCommitDiscovery = {
  selectedFormId: string | null;
  formMethod: string | null;
  formAction: string | null;
  urlControlId: string | null;
  titleControlId: string | null;
  urlSerializable: boolean;
  titleSerializable: boolean | null;
  groupActionCandidates: string[];
  excludedActionCandidates: string[];
  formActionCandidates: string[];
  serializerEvidenceClasses: string[];
  deterministicPattern: StructuredPlacementCommitPattern;
  missingEvidence: string[];
};

export type StructuredPlacementCommitProposal = {
  commitPattern: StructuredPlacementCommitPattern;
  selectedActionId: string | null;
  selectedActionRole: "PLACEMENT_GROUP_ACTION" | "PLACEMENT_FORM_ACTION" | "PLACEMENT_AUTOSAVE_ACTION" | null;
  requiredSequence: "GROUP_COMMIT" | "GROUP_THEN_FORM_COMMIT" | "FORM_COMMIT" | "AUTOSAVE_COMMIT" | "NONE";
  confidence: number;
  missingEvidence: string[];
};

export type ValidatedStructuredPlacementCommit = {
  commitPattern: StructuredPlacementCommitPattern;
  commitContract: "GROUP_COMMIT" | "GROUP_THEN_FORM_IF_REQUIRED" | "FORM_COMMIT" | "AUTOSAVE_COMMIT";
  selectedActionId: string;
};

export const STRUCTURED_PLACEMENT_COMMIT_PROPOSAL_SCHEMA: Record<string, unknown> = {
  type: "object", additionalProperties: false,
  required: ["commitPattern", "selectedActionId", "selectedActionRole", "requiredSequence", "confidence", "missingEvidence"],
  properties: {
    commitPattern: { type: "string", enum: ["FORM_SUBMIT_COMMIT", "GROUP_REMOTE_COMMIT", "GROUP_LOCAL_THEN_FORM_COMMIT", "FORM_SERIALIZES_STRUCTURED_ROWS", "DYNAMIC_FORM_SERIALIZER", "DECLARATIVE_AUTOSAVE", "UNSUPPORTED_DYNAMIC_COMMIT", "COMMIT_AMBIGUOUS"] },
    selectedActionId: { type: ["string", "null"] },
    selectedActionRole: { type: ["string", "null"], enum: ["PLACEMENT_GROUP_ACTION", "PLACEMENT_FORM_ACTION", "PLACEMENT_AUTOSAVE_ACTION", null] },
    requiredSequence: { type: "string", enum: ["GROUP_COMMIT", "GROUP_THEN_FORM_COMMIT", "FORM_COMMIT", "AUTOSAVE_COMMIT", "NONE"] },
    confidence: { type: "number", minimum: 0, maximum: 1 },
    missingEvidence: { type: "array", maxItems: 8, items: { type: "string", minLength: 1, maxLength: 128 } },
  },
};

export type StructuredPlacementBlocker =
  | "PLACEMENT_SURFACE_NOT_FOUND"
  | "PLACEMENT_FIELDS_AMBIGUOUS"
  | "PLACEMENT_SAVE_UNAVAILABLE"
  | "PLACEMENT_SAVE_AMBIGUOUS"
  | "PLACEMENT_PREPARED_GROUP_LOST"
  | "PLACEMENT_COMMIT_ACTION_UNAVAILABLE"
  | "PLACEMENT_COMMIT_ACTION_AMBIGUOUS"
  | "PLACEMENT_FORM_SERIALIZATION_UNPROVEN"
  | "PLACEMENT_DYNAMIC_SERIALIZER_UNPROVEN"
  | "PLACEMENT_FAILED_ACTION_REPLAY_BLOCKED"
  | "PLACEMENT_PATTERN_UNSUPPORTED"
  | "PLACEMENT_PERSISTENCE_UNPROVEN";

export type StructuredPlacementGroup = {
  id: string;
  formId: string;
  pattern: StructuredPlacementPattern;
  urlControl: AgentControl;
  titleControl?: AgentControl;
  /** Backward-compatible alias for the single currently admissible commit. */
  saveControl?: AgentControl;
  commitControl?: AgentControl;
  groupAction?: AgentControl;
  formAction?: AgentControl;
  lifecycle: "PREPARING" | "COMMIT_READY";
  commitContract: "COMMIT_REASSESSMENT_REQUIRED" | "GROUP_COMMIT" | "GROUP_THEN_FORM_IF_REQUIRED" | "FORM_COMMIT" | "AUTOSAVE_COMMIT";
  actionOwnership: Array<{ control: AgentControl; ownership: "PLACEMENT_GROUP_ACTION" | "PLACEMENT_FORM_ACTION" | "PLACEMENT_AUTOSAVE_ACTION" | "UNRELATED_ACTION" | "AMBIGUOUS_ACTION"; evidence: string }>;
  autosave: boolean;
  saveMechanism: "FORM_SUBMIT" | "AJAX_CLICK" | "AUTOSAVE_COMMIT";
  associationEvidence: "OWNING_FORM" | "FORM_ATTRIBUTE" | "AUTOSAVE_CONTROL";
  controlIds: string[];
  authorizedValueRefs: Array<"WEBSITE" | "DISPLAY_NAME">;
  continuity?: PreparedRowContinuity;
  commitDiscovery?: StructuredPlacementCommitDiscovery;
};

export type PreparedRowContinuity = {
  verdict: "PREPARED_GROUP_REBOUND" | "PREPARED_GROUP_AMBIGUOUS" | "PREPARED_GROUP_LOST";
  globalTargetMatches: number;
  candidateCount: number;
  selectedRowFingerprint?: string;
  selectedRowOrdinal?: number;
  evidence: string[];
};

export type StructuredPlacementAssessment = {
  groupFound: boolean;
  valid: boolean;
  group: StructuredPlacementGroup | null;
  blocker: StructuredPlacementBlocker | null;
  continuity?: PreparedRowContinuity;
};

export type StructuredGroupActionTransition = {
  verdict: "GROUP_LOCAL_TRANSITION_PROVEN" | "GROUP_ACTION_NO_EFFECT" | "GROUP_ACTION_AMBIGUOUS";
  beforeRowCount: number;
  afterRowCount: number;
  evidence: string[];
  materializedLineage?: AgentPreparedRowLineage;
};

const URL_TYPES = new Set(["url", "text", "search", "textarea", "contenteditable"]);

export function assessStructuredPlacement(observation: AgentObservation): StructuredPlacementAssessment {
  const profileForms = observation.forms.filter((form) => form.semanticRole === "PROFILE" || form.controls.some(isWebsiteUrl));
  const forceFormCommit = observation.previousResult?.placementCommit?.verdict === "FORM_COMMIT_REQUIRED";
  const assessments = profileForms.map((form) => assessForm(form, forceFormCommit, observation.placementPreparation, observation.placementCommitHistory)).filter((assessment) => assessment.groupFound);
  if (!assessments.length) return blocked(false, "PLACEMENT_SURFACE_NOT_FOUND");
  if (assessments.length !== 1) return blocked(true, "PLACEMENT_FIELDS_AMBIGUOUS");
  return assessments[0]!;
}

export function discoverStructuredPlacementCommit(observation: AgentObservation): StructuredPlacementCommitDiscovery {
  const assessment = assessStructuredPlacement(observation);
  const group = assessment.group;
  if (!group) return { selectedFormId: null, formMethod: null, formAction: null, urlControlId: null, titleControlId: null, urlSerializable: false, titleSerializable: null, groupActionCandidates: [], excludedActionCandidates: [], formActionCandidates: [], serializerEvidenceClasses: [], deterministicPattern: assessment.blocker === "PLACEMENT_COMMIT_ACTION_AMBIGUOUS" ? "COMMIT_AMBIGUOUS" : "UNSUPPORTED_DYNAMIC_COMMIT", missingEvidence: [assessment.blocker ?? "PLACEMENT_SURFACE_NOT_FOUND"] };
  return group.commitDiscovery ?? commitDiscovery(observation.forms.find((form) => form.id === group.formId)!, group.urlControl, group.titleControl, group.actionOwnership);
}

export function validateStructuredPlacementCommitProposal(discovery: StructuredPlacementCommitDiscovery, proposal: StructuredPlacementCommitProposal): ValidatedStructuredPlacementCommit {
  if (!Number.isFinite(proposal.confidence) || proposal.confidence < 0 || proposal.confidence > 1 || proposal.missingEvidence.length) throw new Error("PLACEMENT_COMMIT_UNPROVEN");
  if (proposal.commitPattern === "FORM_SUBMIT_COMMIT") {
    if (!["FORM_SERIALIZES_STRUCTURED_ROWS", "FORM_SUBMIT_COMMIT", "DYNAMIC_FORM_SERIALIZER"].includes(discovery.deterministicPattern) || !discovery.urlSerializable || discovery.titleSerializable === false || discovery.formActionCandidates.length !== 1) throw new Error("PLACEMENT_FORM_SERIALIZATION_UNPROVEN");
    if (proposal.selectedActionId !== discovery.formActionCandidates[0] || proposal.selectedActionRole !== "PLACEMENT_FORM_ACTION" || proposal.requiredSequence !== "FORM_COMMIT") throw new Error("PLACEMENT_COMMIT_UNPROVEN");
    return { commitPattern: proposal.commitPattern, commitContract: "FORM_COMMIT", selectedActionId: proposal.selectedActionId };
  }
  if (proposal.commitPattern === "GROUP_REMOTE_COMMIT" && discovery.groupActionCandidates.length === 1 && proposal.selectedActionId === discovery.groupActionCandidates[0] && proposal.selectedActionRole === "PLACEMENT_GROUP_ACTION" && proposal.requiredSequence === "GROUP_COMMIT") return { commitPattern: proposal.commitPattern, commitContract: "GROUP_COMMIT", selectedActionId: proposal.selectedActionId };
  if (proposal.commitPattern === "GROUP_LOCAL_THEN_FORM_COMMIT" && discovery.groupActionCandidates.length === 1 && discovery.formActionCandidates.length === 1 && proposal.selectedActionId === discovery.groupActionCandidates[0] && proposal.selectedActionRole === "PLACEMENT_GROUP_ACTION" && proposal.requiredSequence === "GROUP_THEN_FORM_COMMIT") return { commitPattern: proposal.commitPattern, commitContract: "GROUP_THEN_FORM_IF_REQUIRED", selectedActionId: proposal.selectedActionId };
  throw new Error(discovery.deterministicPattern === "COMMIT_AMBIGUOUS" ? "PLACEMENT_COMMIT_AMBIGUOUS" : "PLACEMENT_COMMIT_UNPROVEN");
}

export function parseStructuredPlacementCommitProposal(value: unknown): StructuredPlacementCommitProposal {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("PLACEMENT_COMMIT_UNPROVEN");
  const proposal = value as Record<string, unknown>;
  const exactKeys = ["commitPattern", "selectedActionId", "selectedActionRole", "requiredSequence", "confidence", "missingEvidence"];
  if (Object.keys(proposal).length !== exactKeys.length || exactKeys.some((key) => !(key in proposal))) throw new Error("PLACEMENT_COMMIT_UNPROVEN");
  const patterns: StructuredPlacementCommitPattern[] = ["FORM_SUBMIT_COMMIT", "GROUP_REMOTE_COMMIT", "GROUP_LOCAL_THEN_FORM_COMMIT", "FORM_SERIALIZES_STRUCTURED_ROWS", "DYNAMIC_FORM_SERIALIZER", "DECLARATIVE_AUTOSAVE", "UNSUPPORTED_DYNAMIC_COMMIT", "COMMIT_AMBIGUOUS"];
  const roles = ["PLACEMENT_GROUP_ACTION", "PLACEMENT_FORM_ACTION", "PLACEMENT_AUTOSAVE_ACTION", null];
  const sequences = ["GROUP_COMMIT", "GROUP_THEN_FORM_COMMIT", "FORM_COMMIT", "AUTOSAVE_COMMIT", "NONE"];
  if (!patterns.includes(proposal.commitPattern as StructuredPlacementCommitPattern) || !(typeof proposal.selectedActionId === "string" || proposal.selectedActionId === null) || !roles.includes(proposal.selectedActionRole as string | null) || !sequences.includes(proposal.requiredSequence as string) || typeof proposal.confidence !== "number" || !Array.isArray(proposal.missingEvidence) || proposal.missingEvidence.some((item) => typeof item !== "string")) throw new Error("PLACEMENT_COMMIT_UNPROVEN");
  return proposal as StructuredPlacementCommitProposal;
}

function assessForm(form: AgentObservation["forms"][number], forceFormCommit: boolean, preparation: AgentObservation["placementPreparation"], placementCommitHistory: AgentObservation["placementCommitHistory"]): StructuredPlacementAssessment {
  const urls = form.controls.filter(isWebsiteUrl);
  if (!urls.length) return blocked(false, "PLACEMENT_SURFACE_NOT_FOUND");
  if (form.actionSafe === false || (form.blockers?.length ?? 0) > 0) return blocked(true, "PLACEMENT_PATTERN_UNSUPPORTED");

  const titles = form.controls.filter((control) => control.semanticRole === "WEBSITE_TITLE" && control.capabilities.fill);
  const emptyUrls = urls.filter((control) => control.completion === "EMPTY");
  const repeated = urls.length > 1 && sameNonEmptyName(urls);
  let urlControl: AgentControl;
  let pattern: StructuredPlacementPattern;
  let continuity: PreparedRowContinuity | undefined;

  if (repeated) {
    if (preparation?.websiteFilled) {
      const rebound = preparation.lineage ? rebindPreparedRow(form, preparation.lineage) : { row: undefined, continuity: { verdict: "PREPARED_GROUP_LOST", globalTargetMatches: urls.filter((control) => control.completion === "SATISFIED").length, candidateCount: 0, evidence: ["PREPARATION_LINEAGE_MISSING"] } as PreparedRowContinuity };
      continuity = rebound.continuity;
      if (!rebound.row || continuity.verdict !== "PREPARED_GROUP_REBOUND") return blocked(true, "PLACEMENT_PREPARED_GROUP_LOST", continuity);
      urlControl = rebound.row.url;
    } else {
      if (emptyUrls.length !== 1) return blocked(true, "PLACEMENT_FIELDS_AMBIGUOUS");
      urlControl = emptyUrls[0]!;
    }
    pattern = "ADD_WEBSITE_ROW";
  } else if (urls.length === 1) {
    urlControl = urls[0]!;
    pattern = titles.length ? "WEBSITE_WITH_OPTIONAL_TITLE" : "SINGLE_WEBSITE_FIELD";
  } else {
    return blocked(true, "PLACEMENT_FIELDS_AMBIGUOUS");
  }

  const titleControl = relatedTitle(form.controls, urlControl, urls, titles, repeated);
  if (titles.length && !titleControl && (urls.length === 1 || repeated)) return blocked(true, "PLACEMENT_FIELDS_AMBIGUOUS");
  const ownership = classifyActionOwnership(form.controls, urlControl, titleControl, repeated);
  const preparing = urlControl.completion !== "SATISFIED" || Boolean(titleControl && titleControl.completion !== "SATISFIED" && (titleControl.required || preparation?.websiteFilled));
  if (preparing) return grouped(form, pattern, urlControl, titleControl, undefined, false, ownership, null, "COMMIT_REASSESSMENT_REQUIRED", undefined, undefined, "PREPARING", continuity);
  const observedGroupActions = ownership.filter((item) => item.ownership === "PLACEMENT_GROUP_ACTION");
  const groupActions = placementCommitHistory === "GROUP_ACTION_NO_EFFECT" ? [] : observedGroupActions;
  const formActions = ownership.filter((item) => item.ownership === "PLACEMENT_FORM_ACTION");
  if (groupActions.length > 1 || formActions.length > 1) return blocked(true, "PLACEMENT_COMMIT_ACTION_AMBIGUOUS");
  const groupAction = groupActions[0]?.control;
  const formAction = formActions[0]?.control;
  const discovery = commitDiscovery(form, urlControl, titleControl, ownership, placementCommitHistory);
  const serializedFormCommit = ["FORM_SERIALIZES_STRUCTURED_ROWS", "FORM_SUBMIT_COMMIT", "DYNAMIC_FORM_SERIALIZER"].includes(discovery.deterministicPattern);
  if (formAction && !groupAction && !serializedFormCommit) return grouped(form, pattern, urlControl, titleControl, undefined, false, ownership, "PLACEMENT_DYNAMIC_SERIALIZER_UNPROVEN", "FORM_COMMIT", undefined, formAction, "COMMIT_READY", continuity, discovery);
  if (forceFormCommit && !serializedFormCommit) return grouped(form, pattern, urlControl, titleControl, undefined, false, ownership, "PLACEMENT_FORM_SERIALIZATION_UNPROVEN", "FORM_COMMIT", groupAction, formAction, "COMMIT_READY", continuity, discovery);
  const commitControl = forceFormCommit || serializedFormCommit ? formAction : groupAction ?? formAction;
  if (forceFormCommit && !formAction) return blocked(true, "PLACEMENT_COMMIT_ACTION_UNAVAILABLE");
  const autosave = !commitControl && form.autosave?.controlId === urlControl.id && form.autosave.currentEvidence === "DECLARED_SAME_ORIGIN_MUTATION" && ["POST", "PUT", "PATCH"].includes(form.autosave.method) && form.autosave.actionPath.startsWith("/");
  if (!commitControl && !autosave) return grouped(form, pattern, urlControl, titleControl, undefined, false, ownership, observedGroupActions.length && placementCommitHistory === "GROUP_ACTION_NO_EFFECT" ? "PLACEMENT_FAILED_ACTION_REPLAY_BLOCKED" : "PLACEMENT_COMMIT_ACTION_UNAVAILABLE");
  if (autosave) pattern = "AUTOSAVE_WEBSITE_FIELD";
  else if (titleControl && pattern !== "ADD_WEBSITE_ROW") pattern = groupAction ? "WEBSITE_ENTRY_GROUP" : "WEBSITE_WITH_OPTIONAL_TITLE";
  const contract = forceFormCommit || serializedFormCommit ? "FORM_COMMIT" : groupAction && formAction ? "GROUP_THEN_FORM_IF_REQUIRED" : groupAction ? "GROUP_COMMIT" : formAction ? "FORM_COMMIT" : "AUTOSAVE_COMMIT";
  return grouped(form, pattern, urlControl, titleControl, commitControl, autosave, ownership, null, contract, groupAction, formAction, "COMMIT_READY", continuity, discovery);
}

function commitDiscovery(form: AgentObservation["forms"][number], url: AgentControl, title: AgentControl | undefined, ownership: StructuredPlacementGroup["actionOwnership"], placementCommitHistory?: AgentObservation["placementCommitHistory"]): StructuredPlacementCommitDiscovery {
  const observedGroupActionCandidates = ownership.filter((item) => item.ownership === "PLACEMENT_GROUP_ACTION").map((item) => item.control.id);
  const excludedActionCandidates = placementCommitHistory === "GROUP_ACTION_NO_EFFECT" ? observedGroupActionCandidates : [];
  const groupActionCandidates = observedGroupActionCandidates.filter((id) => !excludedActionCandidates.includes(id));
  const formActions = ownership.filter((item) => item.ownership === "PLACEMENT_FORM_ACTION");
  const formActionCandidates = formActions.map((item) => item.control.id);
  const mutatingForm = ["POST", "PUT", "PATCH"].includes(form.method.toUpperCase());
  const eligibleFormActions = formActions.filter((item) => item.control.capabilities.click && (item.control.declarativeCommit?.serializesOwningForm === true || item.control.type === "submit" && mutatingForm || placementCommitHistory === "GROUP_ACTION_NO_EFFECT" && mutatingForm && item.control.semanticRole === "PROFILE_SAVE"));
  const dynamicSerializer = eligibleFormActions.length === 1 && eligibleFormActions[0]!.control.declarativeCommit?.evidence === "CURRENT_DYNAMIC_FORM_SERIALIZER";
  const urlSerializable = successfulFormControl(url);
  const titleSerializable = title ? successfulFormControl(title) : null;
  const serializesPrepared = urlSerializable && titleSerializable !== false;
  const deterministicPattern: StructuredPlacementCommitPattern = formActionCandidates.length > 1 || groupActionCandidates.length > 1 ? "COMMIT_AMBIGUOUS"
    : serializesPrepared && dynamicSerializer ? "DYNAMIC_FORM_SERIALIZER"
    : serializesPrepared && eligibleFormActions.length === 1 ? observedGroupActionCandidates.length ? "FORM_SERIALIZES_STRUCTURED_ROWS" : "FORM_SUBMIT_COMMIT"
    : groupActionCandidates.length && formActionCandidates.length ? "GROUP_LOCAL_THEN_FORM_COMMIT"
    : groupActionCandidates.length ? "GROUP_REMOTE_COMMIT"
    : form.autosave ? "DECLARATIVE_AUTOSAVE" : "UNSUPPORTED_DYNAMIC_COMMIT";
  const formMethod = eligibleFormActions[0]?.control.declarativeCommit?.method ?? form.method.toUpperCase();
  const formAction = eligibleFormActions[0]?.control.declarativeCommit?.actionPath ?? form.actionPath;
  const serializerEvidenceClasses = eligibleFormActions.map((item) => item.control.declarativeCommit?.evidence ?? "NATIVE_FORM_SUBMIT");
  const missingEvidence = [...(!urlSerializable ? ["URL_NOT_SUCCESSFUL_FORM_CONTROL"] : []), ...(titleSerializable === false ? ["TITLE_NOT_SUCCESSFUL_FORM_CONTROL"] : []), ...(formActionCandidates.length && !eligibleFormActions.length ? ["FORM_ACTION_SERIALIZATION_UNPROVEN"] : []), ...(!groupActionCandidates.length && !formActionCandidates.length && !form.autosave ? ["CURRENT_COMMIT_ACTION_UNAVAILABLE"] : [])];
  return { selectedFormId: form.id, formMethod, formAction, urlControlId: url.id, titleControlId: title?.id ?? null, urlSerializable, titleSerializable, groupActionCandidates, excludedActionCandidates, formActionCandidates, serializerEvidenceClasses, deterministicPattern, missingEvidence };
}

function successfulFormControl(control: AgentControl) {
  const type = (control.type ?? "").toLowerCase();
  if (!control.name?.trim() || control.disabled || ["button", "submit", "reset", "image", "file"].includes(type)) return false;
  if (["checkbox", "radio"].includes(type)) return control.completion === "CHECKED";
  return control.kind === "input";
}

export function capturePreparedRowLineage(observation: AgentObservation, urlControlId: string): AgentPreparedRowLineage | undefined {
  const form = observation.forms.find((candidate) => candidate.controls.some((control) => control.id === urlControlId));
  if (!form) return undefined;
  const rows = placementRows(form);
  const selected = rows.find((row) => row.url.id === urlControlId);
  if (!selected || selected.descriptor.urlCompletion !== "EMPTY") return undefined;
  return { selected: selected.descriptor, rows: rows.map((row) => row.descriptor), selection: "SELECTED_EMPTY_PREPARATION_ROW" };
}

export function adjudicateStructuredGroupAction(before: AgentObservation, after: AgentObservation, group: StructuredPlacementGroup): StructuredGroupActionTransition {
  const beforeForm = before.forms.find((form) => form.controls.some((control) => control.id === group.urlControl.id));
  const beforeStructuredRows = beforeForm ? placementRows(beforeForm) : [];
  const selectedBefore = beforeStructuredRows.find((row) => row.url.id === group.urlControl.id);
  const selected = selectedBefore?.descriptor ?? before.placementPreparation?.lineage?.selected;
  const compatible = after.forms.filter((form) => form.controls.some((control) => isWebsiteUrl(control) && (!selected?.urlName || normalizeSemantic(control.name ?? "") === selected.urlName)));
  const afterForm = compatible.length === 1 ? compatible[0] : undefined;
  const beforeRows = beforeForm?.controls.filter(isWebsiteUrl) ?? [];
  const afterRows = afterForm?.controls.filter(isWebsiteUrl) ?? [];
  const beforeEmpty = beforeRows.filter((control) => control.completion === "EMPTY").length;
  const afterEmpty = afterRows.filter((control) => control.completion === "EMPTY").length;
  const afterStructuredRows = afterForm ? placementRows(afterForm) : [];
  const transientLineage = selectedBefore ? { selected: selectedBefore.descriptor, rows: beforeStructuredRows.map((row) => row.descriptor), selection: "SELECTED_EMPTY_PREPARATION_ROW" as const } : undefined;
  const rebound = afterForm && transientLineage ? rebindPreparedRow(afterForm, transientLineage) : undefined;
  const formActions = afterForm?.controls.filter((control) => control.semanticRole === "PROFILE_SAVE" && control.capabilities.click) ?? [];
  const formCommit = formActions.length === 1;
  const rowMaterialized = afterRows.length === beforeRows.length + 1 && afterEmpty === beforeEmpty + 1 && rebound?.continuity.verdict === "PREPARED_GROUP_REBOUND";
  const dirty = afterForm?.commitState?.dirty === true || afterForm?.commitState?.saveRequired === true;
  const saveBecameActionable = group.formAction?.capabilities.click === false && formActions.length === 1;
  const evidence = [
    ...(rowMaterialized ? ["PREPARED_GROUP_MATERIALIZED", "ROW_COUNT_INCREMENTED", "NEW_EMPTY_ADD_ROW"] : []),
    ...(dirty ? ["FORM_DIRTY_OR_SAVE_REQUIRED"] : []),
    ...(saveBecameActionable ? ["FORM_SAVE_BECAME_ACTIONABLE"] : []),
    ...(formCommit ? ["CURRENT_UNIQUE_FORM_COMMIT"] : []),
  ];
  if (rebound?.row && rebound.continuity.verdict === "PREPARED_GROUP_REBOUND" && formCommit && (rowMaterialized || dirty || saveBecameActionable)) return { verdict: "GROUP_LOCAL_TRANSITION_PROVEN", beforeRowCount: beforeRows.length, afterRowCount: afterRows.length, evidence, materializedLineage: { selected: rebound.row.descriptor, rows: afterStructuredRows.map((row) => row.descriptor), selection: "SELECTED_EMPTY_PREPARATION_ROW" } };
  const relevantChange = afterRows.length !== beforeRows.length || afterEmpty !== beforeEmpty || dirty || saveBecameActionable;
  return { verdict: relevantChange ? "GROUP_ACTION_AMBIGUOUS" : "GROUP_ACTION_NO_EFFECT", beforeRowCount: beforeRows.length, afterRowCount: afterRows.length, evidence };
}

function rebindPreparedRow(form: AgentObservation["forms"][number], lineage: AgentPreparedRowLineage) {
  const rows = placementRows(form);
  const targetRows = rows.filter((row) => row.url.completion === "SATISFIED");
  const scored = targetRows.map((row) => scorePreparedRow(lineage, row.descriptor)).filter((candidate) => candidate.score >= 8);
  const highest = scored.length ? Math.max(...scored.map((candidate) => candidate.score)) : -1;
  const candidates = scored.filter((candidate) => candidate.score === highest);
  const selected = candidates.length === 1 ? rows.find((row) => row.descriptor === candidates[0]!.descriptor) : undefined;
  const verdict = selected ? "PREPARED_GROUP_REBOUND" : candidates.length > 1 ? "PREPARED_GROUP_AMBIGUOUS" : "PREPARED_GROUP_LOST";
  const evidence = selected ? candidates[0]!.evidence : candidates.length > 1 ? ["EQUAL_HIGHEST_LINEAGE_SCORE"] : ["NO_STRUCTURALLY_COMPATIBLE_SUCCESSOR"];
  const continuity: PreparedRowContinuity = { verdict, globalTargetMatches: targetRows.length, candidateCount: candidates.length, ...(selected ? { selectedRowFingerprint: selected.descriptor.structuralFingerprint, selectedRowOrdinal: selected.descriptor.ordinal } : {}), evidence };
  return { row: selected, continuity };
}

function scorePreparedRow(lineage: AgentPreparedRowLineage, current: AgentPreparedRowDescriptor) {
  const selected = lineage.selected;
  if (selected.formFingerprint !== current.formFingerprint || selected.urlName !== current.urlName || (selected.titleName ?? "") !== (current.titleName ?? "")) return { descriptor: current, score: -1, evidence: [] as string[] };
  let score = 4;
  const evidence = ["SAME_FORM_AND_FIELD_NAMES", "EMPTY_TO_SATISFIED"];
  if (selected.valueFingerprint && selected.valueFingerprint === current.valueFingerprint) { score += 8; evidence.push("TARGET_VALUE_FINGERPRINT"); }
  if (selected.structuralFingerprint === current.structuralFingerprint) { score += 6; evidence.push("STRUCTURAL_FINGERPRINT"); }
  if (selected.containerFingerprint && selected.containerFingerprint === current.containerFingerprint) { score += 8; evidence.push("CONTAINER_FINGERPRINT"); }
  if (selected.siblingCount === current.siblingCount && selected.ordinal === current.ordinal) { score += 3; evidence.push("STABLE_ROW_ORDINAL"); }
  if (selected.previousFingerprint && selected.previousFingerprint === current.previousFingerprint) { score += 1; evidence.push("PREVIOUS_ROW_RELATION"); }
  if (selected.nextFingerprint && selected.nextFingerprint === current.nextFingerprint) { score += 1; evidence.push("NEXT_ROW_RELATION"); }
  if (lineage.rows.some((historical) => historical !== selected && historical.urlCompletion !== "EMPTY" && sameHistoricalRow(historical, current))) { score -= 8; evidence.push("HISTORICAL_PRESENT_ROW"); }
  return { descriptor: current, score, evidence };
}

function sameHistoricalRow(previous: AgentPreparedRowDescriptor, current: AgentPreparedRowDescriptor) {
  if (previous.containerFingerprint && previous.containerFingerprint === current.containerFingerprint) return true;
  return previous.siblingCount === current.siblingCount && previous.ordinal === current.ordinal && previous.structuralFingerprint === current.structuralFingerprint;
}

function placementRows(form: AgentObservation["forms"][number]) {
  const urls = form.controls.filter(isWebsiteUrl);
  const titles = form.controls.filter((control) => control.semanticRole === "WEBSITE_TITLE" && control.capabilities.fill);
  const formFingerprint = semanticFingerprint([form.method.toUpperCase(), form.actionPath, form.semanticRole ?? "UNKNOWN"]);
  const base = urls.map((url, ordinal) => {
    const title = relatedTitle(form.controls, url, urls, titles, urls.length > 1 && sameNonEmptyName(urls));
    const containerFingerprint = url.structuralContainerFingerprint ?? title?.structuralContainerFingerprint;
    const structuralFingerprint = semanticFingerprint([url.name ?? "", title?.name ?? "", normalizeSemantic(url.label), normalizeSemantic(title?.label ?? ""), containerFingerprint ?? ""]);
    return { url, title, descriptor: { formFingerprint, structuralFingerprint, ordinal, siblingCount: urls.length, urlName: normalizeSemantic(url.name ?? ""), ...(title?.name ? { titleName: normalizeSemantic(title.name) } : {}), ...(containerFingerprint ? { containerFingerprint } : {}), ...(url.valueFingerprint ? { valueFingerprint: url.valueFingerprint } : {}), urlCompletion: url.completion, ...(title ? { titleCompletion: title.completion } : {}) } satisfies AgentPreparedRowDescriptor };
  });
  return base.map((row, index) => ({ ...row, descriptor: { ...row.descriptor, ...(base[index - 1] ? { previousFingerprint: base[index - 1]!.descriptor.structuralFingerprint } : {}), ...(base[index + 1] ? { nextFingerprint: base[index + 1]!.descriptor.structuralFingerprint } : {}) } }));
}

function normalizeSemantic(value: string) { return value.trim().toLowerCase().replace(/\s+/gu, " "); }
function semanticFingerprint(values: string[]) { return createHash("sha256").update(values.join("\u0000")).digest("hex").slice(0, 24); }

function isWebsiteUrl(control: AgentControl) {
  return control.semanticRole === "WEBSITE" && control.capabilities.fill && URL_TYPES.has(control.type ?? "");
}

function classifyActionOwnership(controls: AgentControl[], url: AgentControl, title: AgentControl | undefined, repeated: boolean): StructuredPlacementGroup["actionOwnership"] {
  const groupContainer = url.structuralContainerId && (!title?.structuralContainerId || title.structuralContainerId === url.structuralContainerId) ? url.structuralContainerId : undefined;
  return controls.filter((control) => control.capabilities.click || ["WEBSITE_ADD", "WEBSITE_SAVE", "PROFILE_SAVE"].includes(control.semanticRole ?? "") || control.type === "submit").map((control) => {
    if (["WEBSITE_ADD", "WEBSITE_SAVE"].includes(control.semanticRole ?? "")) {
      if (!control.capabilities.click) return { control, ownership: "UNRELATED_ACTION" as const, evidence: "NOT_CURRENTLY_ACTIONABLE" };
      const sameContainer = Boolean(groupContainer && control.structuralContainerId === groupContainer);
      const exactSingleFieldForm = !repeated && control.formAssociation !== undefined;
      const preparedRowAdjacency = repeated && url.completion === "SATISFIED" && controls.indexOf(control) > controls.indexOf(url) && !controls.slice(controls.indexOf(url) + 1, controls.indexOf(control)).some(isWebsiteUrl);
      return { control, ownership: sameContainer || exactSingleFieldForm || preparedRowAdjacency ? "PLACEMENT_GROUP_ACTION" as const : "UNRELATED_ACTION" as const, evidence: sameContainer ? "SAME_STRUCTURED_CONTAINER" : exactSingleFieldForm ? "EXACT_SINGLE_WEBSITE_FORM" : preparedRowAdjacency ? "EXACT_PREPARED_ROW_ADJACENCY" : "NO_SELECTED_GROUP_ASSOCIATION" };
    }
    if (control.semanticRole === "PROFILE_SAVE" || control.type === "submit") return { control, ownership: "PLACEMENT_FORM_ACTION" as const, evidence: control.formAssociation ?? "OWNING_FORM" };
    return { control, ownership: "UNRELATED_ACTION" as const, evidence: "NO_PLACEMENT_SEMANTIC_OWNERSHIP" };
  });
}

function relatedTitle(controls: AgentControl[], url: AgentControl, urls: AgentControl[], titles: AgentControl[], repeated: boolean) {
  if (!titles.length) return undefined;
  const urlIndex = controls.indexOf(url);
  const nextUrlIndex = controls.findIndex((control, index) => index > urlIndex && urls.includes(control));
  const local = titles.filter((title) => {
    const index = controls.indexOf(title);
    return index > urlIndex && (nextUrlIndex < 0 || index < nextUrlIndex);
  });
  if (local.length === 1) return local[0];
  if (repeated && sameNonEmptyName(titles) && titles.length === urls.length) return titles[urls.indexOf(url)];
  return undefined;
}

function sameNonEmptyName(controls: AgentControl[]) {
  const names = controls.map((control) => control.name?.trim()).filter(Boolean);
  return names.length === controls.length && new Set(names).size === 1;
}

function blocked(groupFound: boolean, blocker: StructuredPlacementBlocker, continuity?: PreparedRowContinuity): StructuredPlacementAssessment {
  return { groupFound, valid: false, group: null, blocker, ...(continuity ? { continuity } : {}) };
}

function grouped(form: AgentObservation["forms"][number], pattern: StructuredPlacementPattern, urlControl: AgentControl, titleControl: AgentControl | undefined, saveControl: AgentControl | undefined, autosave: boolean, actionOwnership: StructuredPlacementGroup["actionOwnership"], blocker: StructuredPlacementBlocker | null, commitContract: StructuredPlacementGroup["commitContract"] = autosave ? "AUTOSAVE_COMMIT" : "FORM_COMMIT", groupAction?: AgentControl, formAction?: AgentControl, lifecycle: StructuredPlacementGroup["lifecycle"] = "COMMIT_READY", continuity?: PreparedRowContinuity, commitDiscoveryEvidence?: StructuredPlacementCommitDiscovery): StructuredPlacementAssessment {
  const controls = [urlControl, ...(titleControl ? [titleControl] : []), ...(saveControl ? [saveControl] : [])];
  const group: StructuredPlacementGroup = {
    id: `${form.id}:${urlControl.id}`,
    formId: form.id,
    pattern,
    urlControl,
    ...(titleControl ? { titleControl } : {}),
    ...(saveControl ? { saveControl } : {}),
    ...(saveControl ? { commitControl: saveControl } : {}),
    ...(groupAction ? { groupAction } : {}),
    ...(formAction ? { formAction } : {}),
    lifecycle,
    commitContract,
    actionOwnership: autosave ? [...actionOwnership, { control: urlControl, ownership: "PLACEMENT_AUTOSAVE_ACTION", evidence: "DECLARED_SAME_ORIGIN_MUTATION" }] : actionOwnership,
    autosave,
    saveMechanism: autosave ? "AUTOSAVE_COMMIT" : saveControl?.type === "submit" ? "FORM_SUBMIT" : "AJAX_CLICK",
    associationEvidence: autosave ? "AUTOSAVE_CONTROL" : saveControl?.formAssociation ?? "OWNING_FORM",
    controlIds: controls.map((control) => control.id),
    authorizedValueRefs: ["WEBSITE", ...(titleControl ? ["DISPLAY_NAME" as const] : [])],
    ...(continuity ? { continuity } : {}),
    ...(commitDiscoveryEvidence ? { commitDiscovery: commitDiscoveryEvidence } : {}),
  };
  return { groupFound: true, valid: blocker === null, group, blocker, ...(continuity ? { continuity } : {}) };
}
