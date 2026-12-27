import { createHash } from "node:crypto";
import { Injectable } from "@nestjs/common";
import { stableSerialize } from "./platform-domain";
import { AUTHORITY_AWARE_SITE_STATE_SCHEMA_VERSION, type AuthorityAwareSiteState } from "./platform-authority-aware-state-materializer.service";
import { siteStateSnapshotCanonical, type SiteStateFact, type SiteStateForm, type SiteStateSnapshot } from "./platform-site-state-model";

export const REGISTRATION_BOUNDARY_PLAN_SCHEMA_VERSION = "registration-boundary-plan-v1" as const;

type FieldRole = "EMAIL" | "LOGIN_IDENTIFIER" | "PASSWORD" | "PASSWORD_CONFIRMATION" | "FIRST_NAME" | "LAST_NAME" | "DISPLAY_NAME" | "COUNTRY" | "SELECT" | "CONSENT" | "CAPTCHA" | "OTHER_REQUIRED" | "OTHER_OPTIONAL";
type RegistrationField = { name: string; id: string | null; type: string; role: FieldRole; required: boolean; controlIndex: number; evidenceReferenceIds: string[] };

export type RegistrationBoundaryPlan = {
  schemaVersion: typeof REGISTRATION_BOUNDARY_PLAN_SCHEMA_VERSION;
  status: "DECLARATIVE_ONLY";
  domain: string;
  authorityStateHash: string;
  snapshotHash: string;
  registrationFormIdentity: { url: string; formIndex: number; formEvidenceReferenceIds: string[]; controlEvidenceReferenceIds: string[] };
  registrationSurface: { url: string; method: "POST"; action: string; formIndex: number; submit: { name: string; type: "submit"; evidenceReferenceIds: string[] } };
  requiredFields: RegistrationField[];
  optionalFields: RegistrationField[];
  mailboxRequirement: { status: "MAILBOX_REQUIRED" | "MAILBOX_NOT_EVIDENCED"; futureReservationBeforeSubmit: boolean; registrationField: string | null; verificationRecipientCandidateField: string | null };
  secretRequirements: Array<"PASSWORD_SECRET_REQUIRED" | "PASSWORD_CONFIRMATION_SAME_VALUE" | "PROVIDER_TOKEN_SECRET_REQUIRED">;
  captchaRequirement: { status: "CAPTCHA_NOT_OBSERVED" | "CAPTCHA_OBSERVED_UNKNOWN_TYPE"; type: null; executionCapability: "CAPTCHA_EXECUTION_CAPABILITY_AVAILABLE" | "CAPTCHA_TYPE_UNSUPPORTED_OR_UNKNOWN" };
  consentRequirements: Array<{ name: string; required: boolean; evidenceReferenceIds: string[] }>;
  mutationBoundary: { kind: "MUTATION_REQUIRED"; method: "POST"; action: string; maxRegistrationSubmissions: 1; retries: 0; separateApprovalRequired: true };
  postSubmitEvidenceRequirements: Array<"REGISTRATION_POST_RESULT" | "REGISTRATION_SUCCESS_ASSERTION" | "REGISTRATION_FAILURE_ASSERTION" | "VERIFICATION_REQUIRED_DETECTED" | "ACCOUNT_CREATED_ASSERTION">;
  verificationRequirement: "VERIFICATION_POSSIBLE" | "VERIFICATION_NOT_EVIDENCED";
  identifierBindingRequirement: { status: "IDENTIFIER_BINDING_RECEIPT_REQUIRED"; candidateRegistrationFields: Array<{ name: string; role: "EMAIL" | "LOGIN_IDENTIFIER"; evidenceReferenceIds: string[] }> };
  confirmationReceiptRequirement: { status: "IMMUTABLE_CONFIRMATION_RECEIPT_REQUIRED"; requiredBindings: string[] };
  accountLifecycle: { legalTransitions: ["ALLOCATED", "SUBMITTED", "CONFIRMED"]; statusMutationPerformed: false };
  executionAllowed: false;
  planHash: string;
};

export type RegistrationPlanEvidenceInsufficient = { schemaVersion: typeof REGISTRATION_BOUNDARY_PLAN_SCHEMA_VERSION; status: "REGISTRATION_PLAN_EVIDENCE_INSUFFICIENT"; domain: string; reasonCodes: string[]; resultHash: string };

/** Pure declaration of a registration boundary from already accepted evidence. */
@Injectable()
export class PlatformRegistrationBoundaryPlanner {
  plan(authorityState: AuthorityAwareSiteState): RegistrationBoundaryPlan | RegistrationPlanEvidenceInsufficient {
    if (!authorityState || !domain(authorityState.domain)) throw new Error("registration_boundary_state_invalid");
    if (!authorityState.siteState) return insufficient(authorityState.domain, ["POSITIVE_SITE_STATE_REQUIRED"]);
    const snapshot = authorityState.siteState;
    if (!validAuthorityState(authorityState) || !validAcceptedSnapshot(authorityState, snapshot)) throw new Error("registration_boundary_lineage_invalid");
    const matches = registrationForms(snapshot);
    if (!matches.length) return insufficient(authorityState.domain, ["CONFIRMED_REGISTER_FORM_REQUIRED"]);
    if (matches.length !== 1) return insufficient(authorityState.domain, ["AMBIGUOUS_REGISTER_FORM"]);
    const { page, form } = matches[0]!;
    const resolved = resolveForm(form, authorityState.domain, snapshot);
    if (!resolved) return insufficient(authorityState.domain, ["REGISTRATION_FORM_STRUCTURE_INSUFFICIENT"]);
    const fields = resolved.fields;
    const email = fields.find((field) => field.role === "EMAIL") ?? null;
    const password = fields.find((field) => field.role === "PASSWORD") ?? null;
    const confirmation = fields.find((field) => field.role === "PASSWORD_CONFIRMATION") ?? null;
    const captcha = fields.some((field) => field.role === "CAPTCHA");
    const consentRequirements = fields.filter((field) => field.role === "CONSENT").map((field) => ({ name: field.name, required: field.required, evidenceReferenceIds: field.evidenceReferenceIds }));
    const candidates = fields.filter((field): field is RegistrationField & { role: "EMAIL" | "LOGIN_IDENTIFIER" } => field.role === "EMAIL" || field.role === "LOGIN_IDENTIFIER")
      .map((field) => ({ name: field.name, role: field.role, evidenceReferenceIds: field.evidenceReferenceIds }));
    const canonical = {
      schemaVersion: REGISTRATION_BOUNDARY_PLAN_SCHEMA_VERSION,
      status: "DECLARATIVE_ONLY" as const,
      domain: authorityState.domain,
      authorityStateHash: authorityState.stateHash,
      snapshotHash: snapshot.snapshotHash,
      registrationFormIdentity: { url: page.url, formIndex: form.formIndex, formEvidenceReferenceIds: references(form.facts.filter((fact) => fact.kind === "FORM")), controlEvidenceReferenceIds: references(form.facts.filter((fact) => fact.kind === "CONTROL")) },
      registrationSurface: { url: page.url, method: "POST" as const, action: form.action!, formIndex: form.formIndex, submit: resolved.submit },
      requiredFields: fields.filter((field) => field.required),
      optionalFields: fields.filter((field) => !field.required),
      mailboxRequirement: email ? { status: "MAILBOX_REQUIRED" as const, futureReservationBeforeSubmit: true, registrationField: email.name, verificationRecipientCandidateField: email.name } : { status: "MAILBOX_NOT_EVIDENCED" as const, futureReservationBeforeSubmit: false, registrationField: null, verificationRecipientCandidateField: null },
      secretRequirements: [ ...(password ? ["PASSWORD_SECRET_REQUIRED" as const] : []), ...(password && confirmation ? ["PASSWORD_CONFIRMATION_SAME_VALUE" as const] : []) ],
      captchaRequirement: captcha ? { status: "CAPTCHA_OBSERVED_UNKNOWN_TYPE" as const, type: null, executionCapability: "CAPTCHA_TYPE_UNSUPPORTED_OR_UNKNOWN" as const } : { status: "CAPTCHA_NOT_OBSERVED" as const, type: null, executionCapability: "CAPTCHA_EXECUTION_CAPABILITY_AVAILABLE" as const },
      consentRequirements,
      mutationBoundary: { kind: "MUTATION_REQUIRED" as const, method: "POST" as const, action: form.action!, maxRegistrationSubmissions: 1 as const, retries: 0 as const, separateApprovalRequired: true as const },
      postSubmitEvidenceRequirements: ["REGISTRATION_POST_RESULT", "REGISTRATION_SUCCESS_ASSERTION", "REGISTRATION_FAILURE_ASSERTION", "VERIFICATION_REQUIRED_DETECTED", "ACCOUNT_CREATED_ASSERTION"] as RegistrationBoundaryPlan["postSubmitEvidenceRequirements"],
      verificationRequirement: email ? "VERIFICATION_POSSIBLE" as const : "VERIFICATION_NOT_EVIDENCED" as const,
      identifierBindingRequirement: { status: "IDENTIFIER_BINDING_RECEIPT_REQUIRED" as const, candidateRegistrationFields: candidates },
      confirmationReceiptRequirement: { status: "IMMUTABLE_CONFIRMATION_RECEIPT_REQUIRED" as const, requiredBindings: ["registration_plan_hash", "registration_form_evidence", "mailbox_account_allocation_identity", "submitted_identifier_field_identity", "registration_submission_receipt", "verification_or_result_evidence", "site_account_credential_identity", "confirmation_timestamp"] },
      accountLifecycle: { legalTransitions: ["ALLOCATED", "SUBMITTED", "CONFIRMED"] as ["ALLOCATED", "SUBMITTED", "CONFIRMED"], statusMutationPerformed: false as const },
      executionAllowed: false as const
    };
    return freeze({ ...canonical, planHash: digest(canonical) });
  }
}

function registrationForms(snapshot: SiteStateSnapshot) {
  return snapshot.pages.flatMap((page) => page.state === "observed" && page.httpStatus.state === "observed" && page.httpStatus.value >= 200 && page.httpStatus.value < 300
    ? page.forms.filter((form) => form.state === "confirmed" && form.semanticType === "REGISTER" && form.method === "POST" && Boolean(form.action)).map((form) => ({ page, form })) : []);
}

function resolveForm(form: SiteStateForm, domain: string, snapshot: SiteStateSnapshot): { fields: RegistrationField[]; submit: { name: string; type: "submit"; evidenceReferenceIds: string[] } } | null {
  if (!sameDomainUrl(form.action, domain)) return null;
  const knownReferences = new Set(snapshot.evidenceReferences.map((reference) => reference.id));
  const forms = form.facts.filter((fact) => fact.kind === "FORM");
  if (!forms.length || !forms.every((fact) => knownReferences.has(fact.evidenceReferenceId) && sameFormShape(fact, form))) return null;
  const controls = form.facts.filter((fact) => fact.kind === "CONTROL");
  const groups = new Map<string, SiteStateFact[]>();
  for (const control of controls) {
    const value = record(control.value); if (!knownReferences.has(control.evidenceReferenceId) || !value || typeof value.name !== "string" || typeof value.type !== "string" || !Number.isInteger(value.controlIndex) || value.targetType !== "field" && value.targetType !== "button") return null;
    const key = stableSerialize({ name: value.name, id: stringOrNull(value.id), type: value.type.toLowerCase(), controlIndex: value.controlIndex, targetType: value.targetType, required: value.required === true, tag: stringOrNull(value.tag), label: stringOrNull(value.label), placeholder: stringOrNull(value.placeholder) });
    groups.set(key, [...(groups.get(key) ?? []), control]);
  }
  const ordered = [...groups.values()].map((facts) => ({ facts, value: record(facts[0]!.value)! })).sort((left, right) => Number(left.value.controlIndex) - Number(right.value.controlIndex) || String(left.value.name).localeCompare(String(right.value.name)));
  const submitRows = ordered.filter((item) => item.value.targetType === "button" && String(item.value.type).toLowerCase() === "submit");
  if (submitRows.length !== 1) return null;
  const submitValue = submitRows[0]!.value;
  const fields = ordered.filter((item) => item.value.targetType === "field").map((item) => field(item.value, references(item.facts))).filter((item): item is RegistrationField => Boolean(item));
  if (!fields.length) return null;
  return { fields, submit: { name: String(submitValue.name), type: "submit", evidenceReferenceIds: references(submitRows[0]!.facts) } };
}

function sameFormShape(fact: SiteStateFact, form: SiteStateForm) {
  const value = record(fact.value);
  return Boolean(value && value.formIndex === form.formIndex && value.semanticType === "REGISTER" && String(value.method).toUpperCase() === "POST" && value.action === form.action);
}

function sameDomainUrl(value: string | null | undefined, domain: string) {
  try { return Boolean(value) && new URL(value!).hostname.toLowerCase() === domain; }
  catch { return false; }
}

function field(value: Record<string, unknown>, evidenceReferenceIds: string[]): RegistrationField | null {
  const name = stringOrNull(value.name); const type = stringOrNull(value.type)?.toLowerCase();
  if (!name || !type || !Number.isInteger(value.controlIndex)) return null;
  const role = roleFor({ name, id: stringOrNull(value.id), type, label: stringOrNull(value.label), placeholder: stringOrNull(value.placeholder), required: value.required === true });
  return { name, id: stringOrNull(value.id), type, role, required: value.required === true, controlIndex: Number(value.controlIndex), evidenceReferenceIds };
}

function roleFor(input: { name: string; id: string | null; type: string; label: string | null; placeholder: string | null; required: boolean }): FieldRole {
  const text = `${input.name} ${input.id ?? ""} ${input.label ?? ""} ${input.placeholder ?? ""}`.toLowerCase();
  if (/captcha|recaptcha|hcaptcha|turnstile/.test(text)) return "CAPTCHA";
  if (input.type === "password") return /confirm|repeat|again|passwordc|password2/.test(text) ? "PASSWORD_CONFIRMATION" : "PASSWORD";
  if (/e-?mail/.test(text) || input.type === "email") return "EMAIL";
  if (/login|username|user(?:name)?|account.?name|handle/.test(text)) return "LOGIN_IDENTIFIER";
  if (/first.?name|given.?name|fname/.test(text)) return "FIRST_NAME";
  if (/last.?name|family.?name|surname|lname/.test(text)) return "LAST_NAME";
  if (/display.?name|screen.?name|nickname/.test(text)) return "DISPLAY_NAME";
  if (/country|nation/.test(text)) return "COUNTRY";
  if (/terms|consent|privacy|agree|accept/.test(text) && input.type === "checkbox") return "CONSENT";
  if (input.type === "select") return "SELECT";
  return input.required ? "OTHER_REQUIRED" : "OTHER_OPTIONAL";
}

function validAuthorityState(state: AuthorityAwareSiteState) {
  const snapshot = state.siteState!;
  const canonical = { schemaVersion: state.schemaVersion, domain: state.domain, authorityHash: state.authorityHash, siteStateSnapshotHash: snapshot.snapshotHash, terminalState: state.terminalState, authoritySource: state.authoritySource };
  return state.schemaVersion === AUTHORITY_AWARE_SITE_STATE_SCHEMA_VERSION && state.authoritySource?.authorityHash === state.authorityHash && hash(state.authorityHash) && hash(state.stateHash) && digest(canonical) === state.stateHash;
}

function validAcceptedSnapshot(state: AuthorityAwareSiteState, snapshot: SiteStateSnapshot) {
  const accepted = state.authoritySource.acceptedEvidence, aggregation = snapshot.source.aggregation, manifest = aggregation?.acceptedEvidenceManifest;
  return snapshot.source.domain === state.domain && digest(siteStateSnapshotCanonical(snapshot)) === snapshot.snapshotHash && Boolean(accepted && manifest && aggregation
    && accepted.manifestId === manifest.id && accepted.manifestHash === manifest.manifestHash && accepted.snapshotHash === snapshot.snapshotHash && accepted.packageCount === aggregation.packages.length && hash(manifest.manifestHash));
}

function insufficient(domain: string, reasonCodes: string[]): RegistrationPlanEvidenceInsufficient {
  const canonical = { schemaVersion: REGISTRATION_BOUNDARY_PLAN_SCHEMA_VERSION, status: "REGISTRATION_PLAN_EVIDENCE_INSUFFICIENT" as const, domain, reasonCodes: unique(reasonCodes) };
  return freeze({ ...canonical, resultHash: digest(canonical) });
}
function references(facts: SiteStateFact[]) { return unique(facts.map((fact) => fact.evidenceReferenceId)); }
function unique(values: string[]) { return [...new Set(values)].sort((left, right) => left.localeCompare(right)); }
function record(value: unknown): Record<string, unknown> | null { return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null; }
function stringOrNull(value: unknown) { return typeof value === "string" && value ? value : null; }
function domain(value: unknown): value is string { return typeof value === "string" && /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/iu.test(value); }
function hash(value: unknown): value is string { return typeof value === "string" && /^[a-f0-9]{64}$/u.test(value); }
function digest(value: unknown) { return createHash("sha256").update(stableSerialize(value)).digest("hex"); }
function freeze<T>(value: T): T { if (value && typeof value === "object" && !Object.isFrozen(value)) { Object.freeze(value); for (const child of Object.values(value as Record<string, unknown>)) freeze(child); } return value; }
