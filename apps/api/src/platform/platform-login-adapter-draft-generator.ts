import { createHash } from "node:crypto";
import { stableSerialize } from "./platform-domain";
import { siteStateSnapshotCanonical, type CanonicalEvidenceReference, type SiteStateFact, type SiteStateSnapshot } from "./platform-site-state-model";

export type AdapterDraft = {
  schemaVersion: "adapter-draft-v1";
  scope: "LOGIN";
  status: "NEEDS_MORE_EVIDENCE";
  sandboxEligible: false;
  generator: {
    version: "login-adapter-draft-generator-v1";
    aiCalled: false;
  };
  source: {
    domain: string;
    siteStateSnapshotHash: string;
    siteEvidencePackageHash: string;
    aggregation?: {
      schemaVersion: "site-evidence-aggregation-v1";
      packages: Array<{ id: string; packageHash: string }>;
      acceptedEvidenceManifest?: { id: string; manifestHash: string };
    };
  };
  loginFlow: {
    entrypoint: string;
    formIndex: number;
    method: "POST";
    action: string;
    evidenceReferenceIds: string[];
    bindings: {
      username: { fieldName: string; valueFrom: "username"; evidenceReferenceIds: string[] };
      password: { fieldName: string; valueFrom: "password"; evidenceReferenceIds: string[] };
      submit: { fieldName: string; evidenceReferenceIds: string[] };
    };
    assertions: [];
  } | null;
  missingEvidence: Array<{
    code: string;
    requiredFor: "adapter_draft" | "sandbox" | "executor_handoff";
    evidenceReferenceIds: string[];
  }>;
  evidenceReferences: CanonicalEvidenceReference[];
  assumptions: [];
  draftHash: string;
};

export function generateLoginAdapterDraft(snapshot: SiteStateSnapshot): AdapterDraft {
  const sourcePackageHashes = assertSnapshot(snapshot);
  const evidenceReferences = resolveEvidenceReferences(snapshot, sourcePackageHashes);
  const loginFlow = snapshot.states.login.state === "confirmed" && snapshot.states.login.value
    ? materializeLoginFlow(snapshot)
    : null;
  const missingEvidence = snapshot.evidenceGaps
    .filter((gap) => gap.code === "HTTP_RESPONSE_STATUS" || gap.code.startsWith("LOGIN_"))
    .map((gap) => ({ code: gap.code, requiredFor: gap.requiredFor, evidenceReferenceIds: [] as string[] }));
  if (!loginFlow && !missingEvidence.some((gap) => gap.code === "CONFIRMED_LOGIN_FLOW")) {
    missingEvidence.unshift({ code: "CONFIRMED_LOGIN_FLOW", requiredFor: "adapter_draft", evidenceReferenceIds: [] });
  }

  const canonical = {
    schemaVersion: "adapter-draft-v1" as const,
    scope: "LOGIN" as const,
    status: "NEEDS_MORE_EVIDENCE" as const,
    sandboxEligible: false as const,
    generator: { version: "login-adapter-draft-generator-v1" as const, aiCalled: false as const },
    source: {
      domain: snapshot.source.domain,
      siteStateSnapshotHash: snapshot.snapshotHash,
      siteEvidencePackageHash: snapshot.source.packageHash,
      ...(snapshot.source.aggregation ? { aggregation: cloneAggregation(snapshot.source.aggregation) } : {})
    },
    loginFlow,
    missingEvidence,
    evidenceReferences,
    assumptions: [] as []
  };
  return deepFreeze({ ...canonical, draftHash: digest(canonical) });
}

function materializeLoginFlow(snapshot: SiteStateSnapshot): NonNullable<AdapterDraft["loginFlow"]> {
  const login = snapshot.states.login.value!;
  if (login.method !== "POST" || !sameHost(login.url, snapshot.source.domain) || !sameHost(login.action, snapshot.source.domain)) {
    throw new Error("adapter_draft_login_state_invalid");
  }
  const page = snapshot.pages.find((item) => item.url === login.url);
  const form = page?.forms.find((item) => item.formIndex === login.formIndex);
  if (!form || form.state !== "confirmed" || form.method !== login.method || form.action !== login.action
    || !fieldExists(form.fields, login.usernameField, ["text", "email"])
    || !fieldExists(form.fields, login.passwordField, ["password"])
    || !fieldExists(form.fields, login.submitField, ["submit"])) {
    throw new Error("adapter_draft_login_state_inconsistent");
  }
  const usernameEvidence = controlEvidence(form.facts, login.usernameField);
  const passwordEvidence = controlEvidence(form.facts, login.passwordField);
  const submitEvidence = uniqueSorted([
    ...controlEvidence(form.facts, login.submitField),
    ...form.facts.flatMap((fact) => fact.kind === "CONTROL" && isRecord(fact.value)
      && fact.value.targetType === "button" && typeof fact.value.visibleText === "string"
      && form.buttons.includes(fact.value.visibleText) ? [fact.evidenceReferenceId] : [])
  ]);
  if (!usernameEvidence.length || !passwordEvidence.length || !submitEvidence.length) {
    throw new Error("adapter_draft_login_control_evidence_incomplete");
  }
  return {
    entrypoint: login.url,
    formIndex: login.formIndex,
    method: "POST",
    action: login.action,
    evidenceReferenceIds: uniqueSorted(snapshot.states.login.lineage.evidenceReferenceIds),
    bindings: {
      username: { fieldName: login.usernameField, valueFrom: "username", evidenceReferenceIds: usernameEvidence },
      password: { fieldName: login.passwordField, valueFrom: "password", evidenceReferenceIds: passwordEvidence },
      submit: { fieldName: login.submitField, evidenceReferenceIds: submitEvidence }
    },
    assertions: []
  };
}

function resolveEvidenceReferences(snapshot: SiteStateSnapshot, sourcePackageHashes: Set<string>) {
  const byId = new Map(snapshot.evidenceReferences.map((reference) => [reference.id, reference]));
  const ids = uniqueSorted(snapshot.states.login.lineage.evidenceReferenceIds);
  return ids.map((id) => {
    const reference = byId.get(id);
    if (!reference) throw new Error("adapter_draft_evidence_reference_missing");
    if (!sourcePackageHashes.has(reference.packageHash)) throw new Error("adapter_draft_evidence_package_mismatch");
    return structuredClone(reference);
  });
}

function assertSnapshot(snapshot: SiteStateSnapshot) {
  if (!snapshot || snapshot.schemaVersion !== "site-state-snapshot-v1" || !snapshot.snapshotHash
    || !snapshot.source?.domain || !snapshot.source.packageHash || !snapshot.states?.login
    || !Array.isArray(snapshot.pages) || !Array.isArray(snapshot.evidenceReferences) || !Array.isArray(snapshot.evidenceGaps)) {
    throw new Error("adapter_draft_snapshot_invalid");
  }
  if (digest(siteStateSnapshotCanonical(snapshot)) !== snapshot.snapshotHash) throw new Error("adapter_draft_snapshot_hash_mismatch");
  return sourcePackageHashes(snapshot);
}

function sourcePackageHashes(snapshot: SiteStateSnapshot) {
  if (!snapshot.source.aggregation) return new Set([snapshot.source.packageHash]);
  const aggregation = snapshot.source.aggregation;
  if (aggregation.schemaVersion !== "site-evidence-aggregation-v1" || snapshot.source.packageId !== null
    || snapshot.source.resultId !== null || !validDomain(snapshot.source.domain) || !Array.isArray(aggregation.packages)
    || !aggregation.packages.length || (aggregation.acceptedEvidenceManifest && (!aggregation.acceptedEvidenceManifest.id || !isHash(aggregation.acceptedEvidenceManifest.manifestHash)))) throw new Error("adapter_draft_aggregate_provenance_invalid");
  const seenIds = new Set<string>();
  const seenHashes = new Set<string>();
  let previous = "";
  for (const item of aggregation.packages) {
    if (!item || typeof item.id !== "string" || !item.id || !isHash(item.packageHash)
      || seenIds.has(item.id) || seenHashes.has(item.packageHash)) throw new Error("adapter_draft_aggregate_provenance_invalid");
    const identity = `${item.packageHash}\u0000${item.id}`;
    if (previous && identity.localeCompare(previous) <= 0) throw new Error("adapter_draft_aggregate_provenance_invalid");
    previous = identity;
    seenIds.add(item.id);
    seenHashes.add(item.packageHash);
  }
  if (!isHash(snapshot.source.packageHash) || seenHashes.has(snapshot.source.packageHash)) {
    throw new Error("adapter_draft_aggregate_provenance_invalid");
  }
  return new Set([snapshot.source.packageHash, ...seenHashes]);
}

function cloneAggregation(aggregation: NonNullable<SiteStateSnapshot["source"]["aggregation"]>) {
  return { schemaVersion: aggregation.schemaVersion, packages: aggregation.packages.map((item) => ({ ...item })), ...(aggregation.acceptedEvidenceManifest ? { acceptedEvidenceManifest: { ...aggregation.acceptedEvidenceManifest } } : {}) };
}

function validDomain(value: string) {
  return /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/iu.test(value);
}

function isHash(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
}

function controlEvidence(facts: SiteStateFact[], fieldName: string) {
  return uniqueSorted(facts.flatMap((fact) => fact.kind === "CONTROL" && isRecord(fact.value)
    && fact.value.cssHint === `[name="${fieldName}"]` ? [fact.evidenceReferenceId] : []));
}

function fieldExists(fields: Array<{ name?: string; type?: string }>, name: string, types: string[]) {
  return fields.some((field) => field.name === name && field.type && types.includes(field.type.toLowerCase()));
}

function sameHost(value: string, domain: string) {
  try { return new URL(value).hostname.toLowerCase() === domain.toLowerCase(); }
  catch { return false; }
}

function uniqueSorted(values: string[]) {
  return [...new Set(values)].sort((left, right) => left.localeCompare(right));
}

function digest(value: unknown) {
  return createHash("sha256").update(stableSerialize(value)).digest("hex");
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child);
  }
  return value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}
