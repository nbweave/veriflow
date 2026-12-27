import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { stableSerialize } from "./platform-domain";
import { PlatformRegistrationBoundaryPlanner } from "./platform-registration-boundary-planner.service";
import { AUTHORITY_AWARE_SITE_STATE_SCHEMA_VERSION } from "./platform-authority-aware-state-materializer.service";
import { siteStateSnapshotCanonical } from "./platform-site-state-model";

const digest = (value: unknown) => createHash("sha256").update(stableSerialize(value)).digest("hex");
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
type Control = { name: string; type: string; required?: boolean; id?: string; label?: string; targetType?: "field" | "button" };

function authority(controls: Control[] = baseControls(), mutate?: (value: any) => void) {
  const domain = "example.test", packageHash = hash("package"), manifestHash = hash("manifest");
  const formFacts = [fact("FORM", 0, { formIndex: 0, semanticType: "REGISTER", method: "POST", action: "https://example.test/register" })];
  const controlFacts = controls.map((control, controlIndex) => fact("CONTROL", controlIndex + 1, { formIndex: 0, controlIndex, targetType: control.targetType ?? (control.type === "submit" ? "button" : "field"), tag: control.type === "select" ? "select" : "input", type: control.type, name: control.name, ...(control.id ? { id: control.id } : {}), ...(control.label ? { label: control.label } : {}), required: control.required === true }));
  const fields = controls.map((control) => ({ name: control.name, type: control.type }));
  const facts = [...formFacts, ...controlFacts];
  const snapshot: any = {
    schemaVersion: "site-state-snapshot-v1",
    source: { packageId: "package", resultId: "result", domain, packageSchemaVersion: "site-evidence-package-v1", terminalStatus: "EVIDENCE_READY", packageHash, packageHashVerified: true, createdAt: "2026-08-08T00:00:00.000Z", aggregation: { schemaVersion: "site-evidence-aggregation-v1", packages: [{ id: "package", packageHash }], acceptedEvidenceManifest: { id: "manifest", manifestHash } } },
    pages: [{ url: "https://example.test/register", state: "observed", visited: true, httpStatus: { state: "observed", value: 200 }, pageFacts: [], forms: [{ formIndex: 0, state: "confirmed", semanticType: "REGISTER", method: "POST", action: "https://example.test/register", fields, buttons: ["Register"], facts, lineage: { packageHash, factCount: facts.length, factHashes: facts.map((item) => item.evidenceHash), sourceEvidenceHashes: [], evidenceReferenceIds: facts.map((item) => item.evidenceReferenceId), sourceIds: ["fixture"], provenance: [{ mode: "http", sourceId: "fixture", observedAt: "2026-08-08T00:00:00.000Z" }] } }] }],
    states: {}, evidenceReferences: facts.map((item, ordinal) => ({ id: item.evidenceReferenceId, ordinal, packageHash, factHash: item.evidenceHash, sourceEvidenceHash: null, kind: item.kind, url: item.url, formIndex: 0, provenance: item.provenance })), evidenceGaps: [], lineage: { packageHash, factCount: facts.length, factHashes: facts.map((item) => item.evidenceHash), sourceEvidenceHashes: [], evidenceReferenceIds: facts.map((item) => item.evidenceReferenceId), sourceIds: ["fixture"], provenance: [{ mode: "http", sourceId: "fixture", observedAt: "2026-08-08T00:00:00.000Z" }] }
  };
  snapshot.snapshotHash = digest(siteStateSnapshotCanonical(snapshot));
  const terminalState = { artifacts: [], transport: [], policy: [], authBoundaries: [], unsupported: [], hasTransportBlocker: false, hasPolicyBoundary: false, hasAuthenticatedDiscoveryBoundary: false, hasUnsupportedAnonymousSurface: false };
  const authorityHash = hash("authority"), authoritySource: any = { authorityHash, acceptedEvidence: { manifestId: "manifest", manifestHash, packageCount: 1, snapshotHash: snapshot.snapshotHash }, terminalArtifacts: [], stateMaterializerVersion: AUTHORITY_AWARE_SITE_STATE_SCHEMA_VERSION };
  const state: any = { schemaVersion: AUTHORITY_AWARE_SITE_STATE_SCHEMA_VERSION, domain, authorityHash, siteState: snapshot, terminalState, authoritySource };
  state.stateHash = digest({ schemaVersion: state.schemaVersion, domain, authorityHash, siteStateSnapshotHash: snapshot.snapshotHash, terminalState, authoritySource });
  mutate?.(state); return state;
}

function fact(kind: string, ordinal: number, value: Record<string, unknown>) { const evidenceHash = hash(`${kind}:${ordinal}:${stableSerialize(value)}`), evidenceReferenceId = `evidence:${hash(`reference:${evidenceHash}`)}`; return { kind, url: "https://example.test/register", formIndex: 0, state: "observed", value, evidenceHash, sourceEvidenceHash: null, evidenceReferenceId, provenance: { mode: "http", sourceId: "fixture", observedAt: "2026-08-08T00:00:00.000Z" } }; }
function baseControls(): Control[] { return [{ name: "LOGIN", type: "text" }, { name: "PASSWORD", type: "password" }, { name: "PASSWORDC", type: "password" }, { name: "EMAIL", type: "text" }, { name: "LANGUAGE", type: "select" }, { name: "CAPTCHA", type: "text" }, { name: "send", type: "submit" }]; }

describe("registration boundary planner", () => {
  it("creates an immutable evidence-bound declaration with no execution capability", () => {
    const plan = new PlatformRegistrationBoundaryPlanner().plan(authority());
    expect(plan.status).toBe("DECLARATIVE_ONLY"); if (plan.status !== "DECLARATIVE_ONLY") return;
    expect(plan).toMatchObject({ registrationSurface: { url: "https://example.test/register", method: "POST", action: "https://example.test/register", submit: { name: "send", type: "submit" } }, mailboxRequirement: { status: "MAILBOX_REQUIRED", futureReservationBeforeSubmit: true, registrationField: "EMAIL" }, secretRequirements: ["PASSWORD_SECRET_REQUIRED", "PASSWORD_CONFIRMATION_SAME_VALUE"], captchaRequirement: { status: "CAPTCHA_OBSERVED_UNKNOWN_TYPE", executionCapability: "CAPTCHA_TYPE_UNSUPPORTED_OR_UNKNOWN" }, mutationBoundary: { kind: "MUTATION_REQUIRED", maxRegistrationSubmissions: 1, retries: 0, separateApprovalRequired: true }, verificationRequirement: "VERIFICATION_POSSIBLE", identifierBindingRequirement: { status: "IDENTIFIER_BINDING_RECEIPT_REQUIRED" }, confirmationReceiptRequirement: { status: "IMMUTABLE_CONFIRMATION_RECEIPT_REQUIRED" }, executionAllowed: false });
    expect(plan.optionalFields.map((field) => field.role)).toEqual(["LOGIN_IDENTIFIER", "PASSWORD", "PASSWORD_CONFIRMATION", "EMAIL", "SELECT", "CAPTCHA"]);
    expect(plan.requiredFields).toEqual([]); expect(Object.isFrozen(plan)).toBe(true); expect(Object.isFrozen(plan.registrationSurface)).toBe(true);
  });

  it("classifies deterministic required, consent, select, and unknown fields without guessing", () => {
    const plan = new PlatformRegistrationBoundaryPlanner().plan(authority([...baseControls().slice(0, 5), { name: "terms", type: "checkbox", required: true }, { name: "mystery", type: "text", required: true }, ...baseControls().slice(5)]));
    if (plan.status !== "DECLARATIVE_ONLY") throw new Error("expected plan");
    expect(plan.requiredFields.map((field) => field.role)).toEqual(["CONSENT", "OTHER_REQUIRED"]);
    expect(plan.consentRequirements).toEqual([expect.objectContaining({ name: "terms", required: true })]);
    expect(plan.optionalFields.find((field) => field.name === "LANGUAGE")?.role).toBe("SELECT");
    expect(plan.optionalFields.find((field) => field.name === "CAPTCHA")?.role).toBe("CAPTCHA");
  });

  it("fails closed for non-positive, unconfirmed, ambiguous, wrong-domain, and malformed forms", () => {
    const service = new PlatformRegistrationBoundaryPlanner();
    const terminal: any = authority(); delete terminal.siteState;
    expect(service.plan(terminal)).toMatchObject({ status: "REGISTRATION_PLAN_EVIDENCE_INSUFFICIENT", reasonCodes: ["POSITIVE_SITE_STATE_REQUIRED"] });
    const unconfirmed = authority([], (state) => { state.siteState.pages[0].forms[0].state = "observed"; state.siteState.snapshotHash = digest(siteStateSnapshotCanonical(state.siteState)); state.authoritySource.acceptedEvidence.snapshotHash = state.siteState.snapshotHash; state.stateHash = digest({ schemaVersion: state.schemaVersion, domain: state.domain, authorityHash: state.authorityHash, siteStateSnapshotHash: state.siteState.snapshotHash, terminalState: state.terminalState, authoritySource: state.authoritySource }); });
    expect(service.plan(unconfirmed)).toMatchObject({ status: "REGISTRATION_PLAN_EVIDENCE_INSUFFICIENT", reasonCodes: ["CONFIRMED_REGISTER_FORM_REQUIRED"] });
    const ambiguous = authority([], (state) => { state.siteState.pages[0].forms.push(structuredClone(state.siteState.pages[0].forms[0])); state.siteState.pages[0].forms[1].formIndex = 1; state.siteState.snapshotHash = digest(siteStateSnapshotCanonical(state.siteState)); state.authoritySource.acceptedEvidence.snapshotHash = state.siteState.snapshotHash; state.stateHash = digest({ schemaVersion: state.schemaVersion, domain: state.domain, authorityHash: state.authorityHash, siteStateSnapshotHash: state.siteState.snapshotHash, terminalState: state.terminalState, authoritySource: state.authoritySource }); });
    expect(service.plan(ambiguous)).toMatchObject({ status: "REGISTRATION_PLAN_EVIDENCE_INSUFFICIENT", reasonCodes: ["AMBIGUOUS_REGISTER_FORM"] });
    const mismatch = authority([], (state) => { state.siteState.source.domain = "other.test"; state.siteState.snapshotHash = digest(siteStateSnapshotCanonical(state.siteState)); state.authoritySource.acceptedEvidence.snapshotHash = state.siteState.snapshotHash; state.stateHash = digest({ schemaVersion: state.schemaVersion, domain: state.domain, authorityHash: state.authorityHash, siteStateSnapshotHash: state.siteState.snapshotHash, terminalState: state.terminalState, authoritySource: state.authoritySource }); });
    expect(() => service.plan(mismatch)).toThrow("registration_boundary_lineage_invalid");
    const malformed = authority([{ name: "only", type: "text" }]);
    expect(service.plan(malformed)).toMatchObject({ status: "REGISTRATION_PLAN_EVIDENCE_INSUFFICIENT", reasonCodes: ["REGISTRATION_FORM_STRUCTURE_INSUFFICIENT"] });
  });

  it("is deterministic, changes with evidence, and has no network or persistence interface", () => {
    const service = new PlatformRegistrationBoundaryPlanner(), first = service.plan(authority()), second = service.plan(authority());
    expect(first).toEqual(second); if (first.status !== "DECLARATIVE_ONLY") return;
    const changed = service.plan(authority([...baseControls().slice(0, 4), { name: "DISPLAY_NAME", type: "text" }, ...baseControls().slice(4)]));
    expect(changed.status).toBe("DECLARATIVE_ONLY"); if (changed.status === "DECLARATIVE_ONLY") expect(changed.planHash).not.toBe(first.planHash);
    const fetch = vi.fn(); vi.stubGlobal("fetch", fetch); service.plan(authority()); expect(fetch).not.toHaveBeenCalled(); expect(Object.getOwnPropertyNames(service)).toEqual([]); vi.unstubAllGlobals();
  });
});
