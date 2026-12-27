import { createHash } from "node:crypto";
import { inspectCurrentRegistrationPrefillCapability, type StructuredPageState } from "../../../../packages/shared/dist/index.js";
// Test-only frozen declaration recipe, calibrated against the actual resource generator. No input is guessed:
// callers must separately prove the original resource-bind SPS and exact reciprocal resource ownership.
export function retainedRegistrationPlan(state: StructuredPageState, domain: string) {
  const capability = inspectCurrentRegistrationPrefillCapability(state);
  if (state.progress.businessCheckpoint !== "REGISTRATION_PREFILL_READY" || !capability.ready) throw new Error(capability.ready ? "REGISTRATION_PREFILL_READY_REQUIRED" : capability.code);
  const selected = state.surfaces.find((candidate) => candidate.surfaceId === capability.contract.surfaceId)!;
  const commit = selected.commit;
  if (!("evidenceRefs" in commit) && capability.contract.commitMode !== "CLIENT_STEP") throw new Error("REGISTRATION_COMMIT_NOT_OWNED");
  // This plan provisions credentials only. The final submit still requires a
  // new current commit observation and its own mutation admission.
  const commitEvidenceRefs = "evidenceRefs" in commit ? commit.evidenceRefs : state.actions.find((action) => action.actionId === capability.contract.submitActionId)!.evidenceRefs;
  const controls = state.controls.filter((control) => control.surfaceId === selected.surfaceId && control.kind !== "BUTTON" && control.kind !== "SELECT" && !control.disabled);
  const actions = state.actions.filter((action) => action.controlId && controls.some((control) => control.controlId === action.controlId));
  const fields = controls.map((control, controlIndex) => ({
    name: control.controlId, id: control.controlId, type: control.kind === "CHECKBOX" ? "checkbox" : fieldType(control.semanticRole), role: control.kind === "CHECKBOX" ? "CONSENT" as const : registrationRole(control.semanticRole, control.required),
    required: control.required, controlIndex, evidenceReferenceIds: actions.find((action) => action.controlId === control.controlId)?.evidenceRefs ?? [],
  }));
  const submit = state.actions.find((action) => action.actionId === capability.contract.submitActionId)!;
  const email = capability.contract.mailboxRequired ? fields.find((field) => field.role === "EMAIL") ?? null : null;
  const confirmation = fields.find((field) => field.role === "PASSWORD_CONFIRMATION") ?? null;
  const actionUrl = new URL(selected.actionPath, state.site.location.origin).href;
  const canonical = {
    schemaVersion: "registration-boundary-plan-v1" as const, status: "DECLARATIVE_ONLY" as const, domain,
    authorityStateHash: bareHash(state.hashes.semanticStateHash), snapshotHash: bareHash(state.hashes.executionStateHash),
    registrationFormIdentity: { url: new URL(state.site.location.path, state.site.location.origin).href, formIndex: state.surfaces.indexOf(selected), formEvidenceReferenceIds: commitEvidenceRefs, controlEvidenceReferenceIds: [...new Set(fields.flatMap((field) => field.evidenceReferenceIds))] },
    registrationSurface: { url: new URL(state.site.location.path, state.site.location.origin).href, method: "POST" as const, action: actionUrl, formIndex: state.surfaces.indexOf(selected), submit: { name: submit.controlId!, type: "submit" as const, evidenceReferenceIds: submit.evidenceRefs } },
    requiredFields: fields.filter((field) => field.required), optionalFields: fields.filter((field) => !field.required),
    mailboxRequirement: email
      ? { status: "MAILBOX_REQUIRED" as const, futureReservationBeforeSubmit: true, registrationField: email.name, verificationRecipientCandidateField: email.name }
      : { status: "MAILBOX_NOT_EVIDENCED" as const, futureReservationBeforeSubmit: false, registrationField: null, verificationRecipientCandidateField: null },
    secretRequirements: capability.ready && capability.contract.credentialMode === "OPAQUE_PROVIDER_TOKEN"
      ? ["PROVIDER_TOKEN_SECRET_REQUIRED" as const]
      : ["PASSWORD_SECRET_REQUIRED", ...(confirmation ? ["PASSWORD_CONFIRMATION_SAME_VALUE" as const] : [])] as string[],
    captchaRequirement: selected.blockers.includes("CAPTCHA")
      ? { status: "CAPTCHA_OBSERVED_UNKNOWN_TYPE" as const, type: null, executionCapability: "CAPTCHA_TYPE_UNSUPPORTED_OR_UNKNOWN" as const }
      : { status: "CAPTCHA_NOT_OBSERVED" as const, type: null, executionCapability: "CAPTCHA_EXECUTION_CAPABILITY_AVAILABLE" as const },
    consentRequirements: fields.filter((field) => field.role === "CONSENT").map((field) => ({ name: field.name, required: field.required, evidenceReferenceIds: field.evidenceReferenceIds })),
    mutationBoundary: { kind: "MUTATION_REQUIRED" as const, method: "POST" as const, action: actionUrl, maxRegistrationSubmissions: 1 as const, retries: 0 as const, separateApprovalRequired: true as const },
    postSubmitEvidenceRequirements: ["REGISTRATION_POST_RESULT", "REGISTRATION_SUCCESS_ASSERTION", "REGISTRATION_FAILURE_ASSERTION", "VERIFICATION_REQUIRED_DETECTED", "ACCOUNT_CREATED_ASSERTION"] as string[],
    verificationRequirement: email ? "VERIFICATION_POSSIBLE" as const : "VERIFICATION_NOT_EVIDENCED" as const,
    identifierBindingRequirement: { status: "IDENTIFIER_BINDING_RECEIPT_REQUIRED" as const, candidateRegistrationFields: fields.filter((field): field is typeof field & { role: "EMAIL" | "LOGIN_IDENTIFIER" } => field.role === "EMAIL" || field.role === "LOGIN_IDENTIFIER").map((field) => ({ name: field.name, role: field.role, evidenceReferenceIds: field.evidenceReferenceIds })) },
    confirmationReceiptRequirement: { status: "IMMUTABLE_CONFIRMATION_RECEIPT_REQUIRED" as const, requiredBindings: ["structured_page_state", ...(email ? ["mailbox_lease"] : []), "credential_secret_ref", "mutation_intent"] },
    accountLifecycle: { legalTransitions: ["ALLOCATED", "SUBMITTED", "CONFIRMED"] as ["ALLOCATED", "SUBMITTED", "CONFIRMED"], statusMutationPerformed: false as const },
    executionAllowed: false as const,
  };
  return Object.freeze({ ...canonical, planHash: hash(canonical) });
}

function registrationRole(role: StructuredPageState["controls"][number]["semanticRole"], required: boolean): any { if (role === "USERNAME") return "LOGIN_IDENTIFIER"; return ["EMAIL", "LOGIN_IDENTIFIER", "PASSWORD", "PASSWORD_CONFIRMATION", "DISPLAY_NAME", "COUNTRY"].includes(role) ? role : required ? "OTHER_REQUIRED" : "OTHER_OPTIONAL"; }
function fieldType(role: StructuredPageState["controls"][number]["semanticRole"]) { if (role === "EMAIL") return "email"; if (role === "PASSWORD" || role === "PASSWORD_CONFIRMATION") return "password"; return "text"; }
function bareHash(value: string) { if (!/^sha256:[a-f0-9]{64}$/u.test(value)) throw new Error("STRUCTURED_STATE_HASH_INVALID"); return value.slice(7); }

function hash(value: unknown) { return createHash("sha256").update(stableSerialize(value)).digest("hex"); }
function stableSerialize(value: unknown): string { return JSON.stringify(sortValue(value)); }
function sortValue(value: unknown): unknown { if (Array.isArray(value)) return value.map(sortValue); if (value && typeof value === "object") return Object.fromEntries(Object.keys(value).sort().map(key => [key, sortValue((value as Record<string,unknown>)[key])])); return value; }
