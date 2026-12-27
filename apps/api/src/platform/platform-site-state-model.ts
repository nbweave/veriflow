import { createHash } from "node:crypto";
import { stableSerialize } from "./platform-domain";

export type SiteStateCertainty = "confirmed" | "observed" | "candidate" | "rejected" | "unknown";

export type EvidenceProvenance = {
  mode: "http" | "browser" | "policy";
  sourceId: string;
  observedAt: string;
};

export type SiteEvidenceFactInput = {
  kind: string;
  url: string;
  value: unknown;
  evidenceHash: string;
  provenance: EvidenceProvenance;
  sourcePackageHash?: string;
};

export type SiteEvidencePackageInput = {
  id?: string;
  resultId: string | null;
  domain: string;
  schemaVersion: string;
  terminalStatus: string;
  visitedUrls: string[];
  redirects: Array<{ from: string; to: string; status: number }>;
  facts: SiteEvidenceFactInput[];
  counters: { httpRequests: number; browserRequests: number; browserContexts: number };
  packageHash: string;
  createdAt?: string;
  provenance?: { sourceIds?: string[] };
  aggregation?: {
    schemaVersion: "site-evidence-aggregation-v1";
    packages: Array<{ id: string; packageHash: string }>;
    acceptedEvidenceManifest?: { id: string; manifestHash: string };
  };
};

export type SiteStateLineage = {
  packageHash: string;
  factCount: number;
  factHashes: string[];
  sourceEvidenceHashes: string[];
  evidenceReferenceIds: string[];
  sourceIds: string[];
  provenance: EvidenceProvenance[];
};

export type CanonicalEvidenceReference = {
  id: string;
  ordinal: number;
  packageHash: string;
  factHash: string;
  sourceEvidenceHash: string | null;
  kind: string;
  url: string;
  formIndex: number | null;
  provenance: EvidenceProvenance;
};

export type SiteStateFact = {
  kind: string;
  url: string;
  formIndex: number | null;
  state: "observed" | "candidate";
  value: unknown;
  evidenceHash: string;
  sourceEvidenceHash: string | null;
  evidenceReferenceId: string;
  provenance: EvidenceProvenance;
};

export type SiteStateForm = {
  formIndex: number;
  state: "confirmed" | "observed";
  semanticType: string | null;
  method: string | null;
  action: string | null;
  fields: Array<{ name?: string; type?: string }>;
  buttons: string[];
  facts: SiteStateFact[];
  lineage: SiteStateLineage;
};

export type SiteStatePage = {
  url: string;
  state: "observed" | "candidate" | "rejected";
  visited: boolean;
  httpStatus: { state: "observed"; value: number } | { state: "unknown"; value: null };
  pageFacts: SiteStateFact[];
  forms: SiteStateForm[];
};

type StateValue<T> = {
  state: SiteStateCertainty;
  value: T | null;
  lineage: SiteStateLineage;
};

type EndpointStateValue = StateValue<string[]> & {
  rejections: Array<{
    url: string;
    code: `http_status_${number}`;
    evidenceReferenceIds: string[];
  }>;
};

export type SiteStateSnapshot = {
  schemaVersion: "site-state-snapshot-v1";
  source: {
    packageId: string | null;
    resultId: string | null;
    domain: string;
    packageSchemaVersion: string;
    terminalStatus: string;
    packageHash: string;
    packageHashVerified: true;
    createdAt: string | null;
    aggregation?: {
      schemaVersion: "site-evidence-aggregation-v1";
      packages: Array<{ id: string; packageHash: string }>;
      acceptedEvidenceManifest?: { id: string; manifestHash: string };
    };
  };
  pages: SiteStatePage[];
  states: {
    login: StateValue<{
      url: string;
      formIndex: number;
      method: string;
      action: string;
      usernameField: string;
      passwordField: string;
      submitField: string;
    }>;
    framework: StateValue<string[]>;
    registration: EndpointStateValue;
    placement: EndpointStateValue;
    publicPage: EndpointStateValue;
    publicationOutcome: StateValue<string>;
    moderationOutcome: StateValue<string>;
  };
  evidenceReferences: CanonicalEvidenceReference[];
  evidenceGaps: Array<{
    code: string;
    state: "unknown";
    requiredFor: "adapter_draft" | "sandbox" | "executor_handoff";
    description: string;
  }>;
  lineage: SiteStateLineage;
  snapshotHash: string;
};

const CANDIDATE_FACT_KINDS = new Set(["ENTRYPOINT_CANDIDATE", "PLACEMENT_OR_PUBLIC_CANDIDATE"]);

export function deriveSiteState(input: SiteEvidencePackageInput): SiteStateSnapshot {
  assertPackage(input);
  const expectedPackageHash = digest(siteEvidencePackageCanonical(input));
  if (expectedPackageHash !== input.packageHash) throw new Error("site_state_package_hash_mismatch");

  const facts = input.facts.map((fact, ordinal) => toStateFact(fact, input.packageHash, ordinal));
  const pages = groupPages(input, facts);
  const lineage = lineageFor(input.packageHash, facts);
  const login = deriveLoginState(input.packageHash, pages);
  const frameworks = uniqueSorted(input.facts.flatMap((fact) =>
    fact.kind === "FRAMEWORK_HINT" && isRecord(fact.value) && isString(fact.value.hint) ? [fact.value.hint] : []));

  const canonical = {
    schemaVersion: "site-state-snapshot-v1" as const,
    source: {
      packageId: input.id ?? null,
      resultId: input.resultId,
      domain: input.domain,
      packageSchemaVersion: input.schemaVersion,
      terminalStatus: input.terminalStatus,
      packageHash: input.packageHash,
      packageHashVerified: true as const,
      createdAt: input.createdAt ?? null
      , ...(input.aggregation ? { aggregation: input.aggregation } : {})
    },
    pages,
    states: {
      login,
      framework: stateValue(frameworks.length ? "observed" : "unknown", frameworks.length ? frameworks : null,
        lineageForKinds(input.packageHash, facts, ["FRAMEWORK_HINT"])),
      registration: deriveEndpointState(input.packageHash, facts, pages, "register"),
      placement: deriveEndpointState(input.packageHash, facts, pages, "placement"),
      publicPage: deriveEndpointState(input.packageHash, facts, pages, "public"),
      publicationOutcome: stateValue<string>("unknown", null, emptyLineage(input.packageHash)),
      moderationOutcome: stateValue<string>("unknown", null, emptyLineage(input.packageHash))
    },
    evidenceReferences: facts.map((fact, ordinal) => toEvidenceReference(input.packageHash, fact, ordinal)),
    evidenceGaps: deriveEvidenceGaps(input, pages),
    lineage
  };

  return deepFreeze({ ...canonical, snapshotHash: digest(siteStateSnapshotCanonical(canonical)) });
}

export function siteEvidencePackageCanonical(input: SiteEvidencePackageInput) {
  return {
    schemaVersion: input.schemaVersion,
    domain: input.domain,
    resultId: input.resultId,
    terminalStatus: input.terminalStatus,
    visitedUrls: input.visitedUrls,
    redirects: input.redirects,
    facts: input.facts,
    counters: input.counters,
    ...(input.aggregation ? { aggregation: { schemaVersion: input.aggregation.schemaVersion, packages: input.aggregation.packages } } : {})
  };
}

/** Manifest lineage selects evidence but does not alter the content identity of an unchanged aggregate. */
export function siteStateSnapshotCanonical(snapshot: Omit<SiteStateSnapshot, "snapshotHash"> | SiteStateSnapshot) {
  const { snapshotHash: _snapshotHash, source, ...rest } = snapshot as SiteStateSnapshot;
  const aggregation = source.aggregation && {
    schemaVersion: source.aggregation.schemaVersion,
    packages: source.aggregation.packages
  };
  return { ...rest, source: { ...source, ...(aggregation ? { aggregation } : {}) } };
}

function groupPages(input: SiteEvidencePackageInput, facts: SiteStateFact[]): SiteStatePage[] {
  const urls = uniqueSorted([...input.visitedUrls, ...facts.map((fact) => fact.url)]);
  const visited = new Set(input.visitedUrls);
  return urls.map((url) => {
    const urlFacts = facts.filter((fact) => fact.url === url);
    const formIndexes = [...new Set(urlFacts.flatMap((fact) => fact.formIndex === null ? [] : [fact.formIndex]))].sort((a, b) => a - b);
    const statusFact = urlFacts.find((fact) => fact.kind === "HTTP_STATUS" && isRecord(fact.value) && typeof fact.value.status === "number");
    return {
      url,
      state: statusFact && isRecord(statusFact.value) && isRejectedHttpStatus(statusFact.value.status)
        ? "rejected"
        : visited.has(url) || urlFacts.some((fact) => fact.state === "observed") ? "observed" : "candidate",
      visited: visited.has(url),
      httpStatus: statusFact && isRecord(statusFact.value) && typeof statusFact.value.status === "number"
        ? { state: "observed", value: statusFact.value.status }
        : { state: "unknown", value: null },
      pageFacts: urlFacts.filter((fact) => fact.formIndex === null),
      forms: formIndexes.map((formIndex) => deriveForm(input.packageHash, formIndex, urlFacts.filter((fact) => fact.formIndex === formIndex)))
    };
  });
}

function deriveForm(packageHash: string, formIndex: number, facts: SiteStateFact[]): SiteStateForm {
  const formFact = facts.find((fact) => fact.kind === "FORM");
  const value = formFact && isRecord(formFact.value) ? formFact.value : {};
  const fields = Array.isArray(value.fields) ? value.fields.filter(isRecord).map((field) => ({
    ...(isString(field.name) ? { name: field.name } : {}),
    ...(isString(field.type) ? { type: field.type } : {})
  })) : [];
  const buttons = Array.isArray(value.buttons) ? value.buttons.filter(isString) : [];
  return {
    formIndex,
    state: formFact && formControlsConfirm(fields, buttons, facts.filter((fact) => fact.kind === "CONTROL")) ? "confirmed" : "observed",
    semanticType: isString(value.semanticType) ? value.semanticType.toUpperCase() : null,
    method: isString(value.method) ? value.method.toUpperCase() : null,
    action: isString(value.action) ? value.action : null,
    fields,
    buttons,
    facts,
    lineage: lineageFor(packageHash, facts)
  };
}

function formControlsConfirm(fields: Array<{ name?: string; type?: string }>, buttons: string[], controls: SiteStateFact[]) {
  if (!fields.length || !controls.length) return false;
  return fields.every((field) => {
    const nameMatch = field.name && controls.some((control) => isRecord(control.value)
      && isString(control.value.cssHint) && control.value.cssHint === `[name="${field.name}"]`);
    const submitMatch = field.type?.toLowerCase() === "submit" && controls.some((control) => isRecord(control.value)
      && control.value.targetType === "button" && isString(control.value.visibleText) && buttons.includes(control.value.visibleText));
    return Boolean(nameMatch || submitMatch);
  });
}

function deriveLoginState(packageHash: string, pages: SiteStatePage[]): SiteStateSnapshot["states"]["login"] {
  const rejectedFacts = pages.flatMap((page) => page.state === "rejected"
    ? [...page.forms.filter((form) => form.semanticType === "LOGIN").flatMap((form) => form.facts),
      ...page.pageFacts.filter((fact) => fact.kind === "HTTP_STATUS")]
    : []);
  const candidates = pages.flatMap((page) => page.forms.flatMap((form) => {
    const username = form.fields.find((field) => ["text", "email"].includes(field.type?.toLowerCase() ?? "") && field.name);
    const password = form.fields.find((field) => field.type?.toLowerCase() === "password" && field.name);
    const submit = form.fields.find((field) => field.type?.toLowerCase() === "submit" && field.name);
    return page.state !== "rejected" && form.state === "confirmed" && form.semanticType === "LOGIN" && form.method === "POST"
      && form.action && username?.name && password?.name && submit?.name
      ? [{ page, form, username: username.name, password: password.name, submit: submit.name }]
      : [];
  }));
  if (!candidates.length && rejectedFacts.length) {
    return { state: "rejected", value: null, lineage: lineageFor(packageHash, rejectedFacts) };
  }
  if (candidates.length !== 1) return { state: "unknown", value: null, lineage: emptyLineage(packageHash) };
  const match = candidates[0]!;
  return stateValue("confirmed", {
    url: match.page.url,
    formIndex: match.form.formIndex,
    method: match.form.method!,
    action: match.form.action!,
    usernameField: match.username,
    passwordField: match.password,
    submitField: match.submit
  }, match.form.lineage);
}

function deriveEndpointState(packageHash: string, facts: SiteStateFact[], pages: SiteStatePage[], type: string): EndpointStateValue {
  const candidates = candidateUrls(facts, type);
  const rejections = candidates.flatMap((url) => {
    const page = pages.find((item) => item.url === url);
    if (!page || page.httpStatus.state !== "observed" || !isRejectedHttpStatus(page.httpStatus.value)) return [];
    const statusFacts = page.pageFacts.filter((fact) => fact.kind === "HTTP_STATUS");
    return [{
      url,
      code: `http_status_${page.httpStatus.value}` as const,
      evidenceReferenceIds: statusFacts.map((fact) => fact.evidenceReferenceId).sort((left, right) => left.localeCompare(right))
    }];
  });
  const rejectedUrls = new Set(rejections.map((rejection) => rejection.url));
  const accepted = candidates.filter((url) => !rejectedUrls.has(url));
  const relevantFacts = facts.filter((fact) => isCandidateOfType(fact, type)
    || (rejectedUrls.has(fact.url) && fact.kind === "HTTP_STATUS"));
  return {
    state: accepted.length ? "candidate" : rejections.length ? "rejected" : "unknown",
    value: accepted.length ? accepted : null,
    rejections,
    lineage: lineageFor(packageHash, relevantFacts)
  };
}

function deriveEvidenceGaps(input: SiteEvidencePackageInput, pages: SiteStatePage[]): SiteStateSnapshot["evidenceGaps"] {
  const kinds = new Set(input.facts.map((fact) => fact.kind));
  const hasForm = (semanticType: string) => pages.some((page) => page.forms.some((form) => form.state === "confirmed" && form.semanticType === semanticType));
  const definitions: Array<[boolean, string, "adapter_draft" | "sandbox" | "executor_handoff", string]> = [
    [kinds.has("HTTP_STATUS"), "HTTP_RESPONSE_STATUS", "adapter_draft", "No response status fact is present for the visited URLs."],
    [kinds.has("LOGIN_OUTCOME_ASSERTION"), "LOGIN_OUTCOME_ASSERTIONS", "sandbox", "No evidence-backed login success or failure assertion is present."],
    [hasForm("REGISTER"), "REGISTRATION_FORM", "adapter_draft", "No confirmed registration form is present."],
    [kinds.has("AUTHENTICATED_PLACEMENT_SURFACE"), "AUTHENTICATED_PLACEMENT_SURFACE", "adapter_draft", "No authenticated placement surface has been observed."],
    [hasForm("PLACEMENT"), "PLACEMENT_FORM", "adapter_draft", "No confirmed placement form is present."],
    [kinds.has("PLACEMENT_OUTCOME_MARKER"), "PLACEMENT_OUTCOME_MARKERS", "sandbox", "No placement success or moderation marker is present."],
    [kinds.has("CANDIDATE_PUBLIC_URL_EXTRACTION"), "CANDIDATE_PUBLIC_URL_EXTRACTION", "executor_handoff", "No evidence-backed public URL extraction rule is present."],
    [kinds.has("PUBLIC_VERIFICATION_ASSERTION"), "PUBLIC_VERIFICATION_ASSERTIONS", "executor_handoff", "No independent public verification assertion is present."]
  ];
  return definitions.flatMap(([present, code, requiredFor, description]) => present ? [] : [{ code, state: "unknown" as const, requiredFor, description }]);
}

function toStateFact(fact: SiteEvidenceFactInput, packageHash: string, ordinal: number): SiteStateFact {
  const value = isRecord(fact.value) ? fact.value : undefined;
  const sourcePackageHash = fact.sourcePackageHash ?? packageHash;
  const formIndex = value && Number.isInteger(value.formIndex) && Number(value.formIndex) >= 0 ? Number(value.formIndex) : null;
  const sourceEvidenceHash = value && isString(value.evidenceHash) ? value.evidenceHash : null;
  const evidenceReferenceId = `evidence:${digest({
    ordinal,
    packageHash: sourcePackageHash,
    factHash: fact.evidenceHash,
    sourceEvidenceHash,
    kind: fact.kind,
    url: fact.url,
    formIndex,
    provenance: fact.provenance
  })}`;
  return {
    kind: fact.kind,
    url: fact.url,
    formIndex,
    state: CANDIDATE_FACT_KINDS.has(fact.kind) ? "candidate" : "observed",
    value: structuredClone(fact.value),
    evidenceHash: fact.evidenceHash,
    sourceEvidenceHash,
    evidenceReferenceId,
    provenance: { ...fact.provenance }
  };
}

function candidateUrls(facts: SiteStateFact[], type: string) {
  return uniqueSorted(facts.flatMap((fact) => CANDIDATE_FACT_KINDS.has(fact.kind) && isRecord(fact.value)
    && fact.value.type === type && isString(fact.value.url) ? [fact.value.url] : []));
}

function isCandidateOfType(fact: SiteStateFact, type: string) {
  return CANDIDATE_FACT_KINDS.has(fact.kind) && isRecord(fact.value) && fact.value.type === type;
}

function toEvidenceReference(packageHash: string, fact: SiteStateFact, ordinal: number): CanonicalEvidenceReference {
  return {
    id: fact.evidenceReferenceId,
    ordinal,
    packageHash,
    factHash: fact.evidenceHash,
    sourceEvidenceHash: fact.sourceEvidenceHash,
    kind: fact.kind,
    url: fact.url,
    formIndex: fact.formIndex,
    provenance: { ...fact.provenance }
  };
}

function lineageForKinds(packageHash: string, facts: SiteStateFact[], kinds: string[]) {
  const allowed = new Set(kinds);
  return lineageFor(packageHash, facts.filter((fact) => allowed.has(fact.kind)));
}

function lineageFor(packageHash: string, facts: SiteStateFact[]): SiteStateLineage {
  const provenance = uniqueByStableValue(facts.map((fact) => fact.provenance));
  return {
    packageHash,
    factCount: facts.length,
    factHashes: facts.map((fact) => fact.evidenceHash).sort((left, right) => left.localeCompare(right)),
    sourceEvidenceHashes: uniqueSorted(facts.flatMap((fact) => fact.sourceEvidenceHash ? [fact.sourceEvidenceHash] : [])),
    evidenceReferenceIds: facts.map((fact) => fact.evidenceReferenceId).sort((left, right) => left.localeCompare(right)),
    sourceIds: uniqueSorted(provenance.map((item) => item.sourceId)),
    provenance
  };
}

function emptyLineage(packageHash: string): SiteStateLineage {
  return { packageHash, factCount: 0, factHashes: [], sourceEvidenceHashes: [], evidenceReferenceIds: [], sourceIds: [], provenance: [] };
}

function stateValue<T>(state: SiteStateCertainty, value: T | null, lineage: SiteStateLineage): StateValue<T> {
  return { state, value, lineage };
}

function isRejectedHttpStatus(value: unknown): value is 404 | 410 {
  return value === 404 || value === 410;
}

function assertPackage(input: SiteEvidencePackageInput) {
  if (!input || input.schemaVersion !== "site-evidence-package-v1" || input.terminalStatus !== "EVIDENCE_READY"
    || !isString(input.domain) || (input.resultId !== null && !isString(input.resultId)) || !isString(input.packageHash)
    || !Array.isArray(input.visitedUrls) || !Array.isArray(input.redirects) || !Array.isArray(input.facts)) {
    throw new Error("site_state_package_invalid");
  }
  if (input.facts.some((fact) => !isString(fact.kind) || !isString(fact.url) || !isString(fact.evidenceHash)
    || !fact.provenance || !isString(fact.provenance.mode) || !isString(fact.provenance.sourceId) || !isString(fact.provenance.observedAt))) {
    throw new Error("site_state_package_invalid");
  }
  if (input.aggregation && (input.aggregation.schemaVersion !== "site-evidence-aggregation-v1" || !input.aggregation.packages.length || input.aggregation.packages.some((item) => !isString(item.id) || !isString(item.packageHash)))) throw new Error("site_state_package_invalid");
}

function digest(value: unknown) {
  return createHash("sha256").update(stableSerialize(value)).digest("hex");
}

function uniqueSorted(values: string[]) {
  return [...new Set(values)].sort((left, right) => left.localeCompare(right));
}

function uniqueByStableValue<T>(values: T[]) {
  const seen = new Set<string>();
  return values.filter((value) => {
    const key = stableSerialize(value);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  }).sort((left, right) => stableSerialize(left).localeCompare(stableSerialize(right)));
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

function isString(value: unknown): value is string {
  return typeof value === "string" && Boolean(value);
}
