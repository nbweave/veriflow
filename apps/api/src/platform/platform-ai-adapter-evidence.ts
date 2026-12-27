import { createHash } from "node:crypto";
import { SiteContractSchema, validateAdapterAction, type AdapterAction, type Assertion, type Capability, type EntityField, type HumanGate, type InteractionFingerprint, type SiteContract } from "./platform-domain";
import { calculateDraftQuality, type ObservedTarget, type ReadonlyEnrichment } from "./platform-ai-draft-quality";

// Field names such as `password` are part of the approved typed DSL.  This
// detects executable or policy-bypass content, never the names of typed fields.
const FORBIDDEN = /(?:javascript|raw\s*code|page\.evaluate|\beval\b|\bshell\b|\bscript\b|captcha\s*bypass|payment|two[_ -]?factor|2fa|legal\s*attestation|authorization:\s*bearer|sk-[a-z0-9_-]{12,})/i;
const EMAIL = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i;

type AiProposal = { authKind: SiteContract["auth"]["kind"]; placementKind: InteractionFingerprint["placementKind"]; entrypoints: Record<string, string | null>; actions: Array<Record<string, unknown>>; confidence: number; assumptions: string[]; missingInformation: string[]; humanGates: HumanGate[] };

const ASSUMPTION_CODES = ["authentication_flow_not_observed", "registration_flow_not_observed", "placement_flow_not_observed", "publication_status_not_observed", "policy_requires_review"] as const;
const MISSING_INFORMATION_CODES = ["success_assertion_not_observed", "registration_entrypoint_not_observed", "login_entrypoint_not_observed", "publication_status_not_observed", "identity_field_ambiguous", "policy_requires_review", "insufficient_action_evidence"] as const;
export type AssumptionCode = typeof ASSUMPTION_CODES[number];
export type MissingInformationCode = typeof MISSING_INFORMATION_CODES[number];
export type BrowserProposalType = "login_flow_candidate" | "profile_or_note_flow_candidate" | "needs_additional_registration_discovery" | "insufficient_for_safe_adapter";
export type MinimalProposal = {
  classification: { authKind: SiteContract["auth"]["kind"]; placementKind: InteractionFingerprint["placementKind"]; publicationKind: InteractionFingerprint["publicationKind"]; humanGates: HumanGate[]; missingInformation: MissingInformationCode[]; confidence: number; proposalType?: BrowserProposalType };
  observedEntrypoints: Array<{ kind: keyof SiteContract["entrypoints"]; urlEvidenceHash: string }>;
  proposedActions: Array<{ type: "goto" | "click" | "fill"; targetEvidenceHash: string; valueSource: EntityField | null }>;
  proposedAssertions: Array<{ type: "visible_text" | "element_visible" | "url_matches"; evidenceHash: string }>;
  assumptions: AssumptionCode[];
};
type AssertionEvidenceClass = "post_login_marker" | "success_message" | "redirect_target" | "authenticated_navigation_marker" | "page_state_absence_marker" | "public_confirmation_marker";
type AssertionEvidence = { evidenceHash: string; evidenceClass: AssertionEvidenceClass; target?: ObservedTarget; entrypoint?: { kind: keyof SiteContract["entrypoints"]; url: string; evidenceHash: string } };
export type EvidenceCatalog = { entrypoints: Array<{ kind: keyof SiteContract["entrypoints"]; url: string; evidenceHash: string }>; targets: Array<ObservedTarget & { evidenceHash: string }>; allowedAssertions: AssertionEvidence[] };
export const BROWSER_DRAFT_CATALOG_SCHEMA_VERSION = "browser-draft-catalog-v1";
export type BrowserDraftCatalogSnapshot = {
  sourceBrowserSiteObservationId: string;
  sourcePageObservationIds: string[];
  sourceCheckpointIds: string[];
  catalogSchemaVersion: string;
  evidenceItems: EvidenceCatalog;
  evidenceHashes: string[];
  observedUrls: string[];
  catalogHash: string;
  materializationHash: string;
};

export type DraftValidationLayers = { providerSchemaValid: boolean; proposalEvidenceValid: boolean; materializedContractValid: boolean; securityValid: boolean; qualityGateValid: boolean };
export type StoredDraftDiagnostic = {
  validation: DraftValidationLayers;
  assertion: { proposedType: "not_retained_v4" | "none"; unknownHash?: string; allowedHashCount: number; allowedHashes: string[]; existsInModelInput: boolean; classification: "MODEL_INVENTED_HASH" | "HASH_NORMALIZATION_MISMATCH" | "SANITIZER_REMOVED_EVIDENCE" | "MATERIALIZER_LOOKUP_BUG" | "ASSERTION_EVIDENCE_TYPE_MISMATCH" | "UNKNOWN" };
  security: Array<{ fieldPath: string; securityRule: string; sanitizedCategory: "genuine_forbidden_action" | "forbidden_text_from_public_evidence" | "prompt_injection_like_content" | "validator_false_positive" | "overly_broad_keyword_rule" | "malformed_valueSource" | "unknown"; whetherSourceWasModelGenerated: boolean; whetherSourceWasObservedEvidence: boolean; whetherFalsePositiveLikely: boolean }>;
  repair: { disposition: "needs_enrichment" | "insufficient_information"; retainedActionCount: number; removedFields: string[]; evidenceCoverage: number; entrypointCoverage: number; materializedContractValid: boolean; missingInformation: string[]; sandboxEligible: false };
};

/** The model sees evidence identifiers and compact observed labels, never a
 * contract, selector, URL or evidence text that it must echo back. */
export function evidenceCatalog(enrichment: ReadonlyEnrichment, observedEntrypoints: unknown, domain: string): EvidenceCatalog {
  const raw = observedEntrypoints && typeof observedEntrypoints === "object" && !Array.isArray(observedEntrypoints) ? observedEntrypoints as Record<string, unknown> : {};
  const entrypoints = Object.entries(raw).flatMap(([kind, value]) => {
    if (!isEntrypointKind(kind) || typeof value !== "string" || safeHost(value) !== domain) return [];
    return [{ kind, url: safeEvidenceUrl(value), evidenceHash: digest({ kind, url: safeEvidenceUrl(value), source: "entrypoint" }) }];
  });
  const fallback = entrypoints.length ? [] : enrichment.paths.map((path) => ({ kind: inferEntrypointKind(path), url: `https://${domain}${path}`, evidenceHash: digest({ path, source: "entrypoint" }) }));
  const targets = enrichment.targets.filter((target): target is ObservedTarget & { evidenceHash: string } => Boolean(target.evidenceHash)).map((target) => ({ ...target, evidenceHash: target.evidenceHash! }));
  const safeEntrypoints = dedupe(entrypoints.length ? entrypoints : fallback, (value) => `${value.kind}|${value.evidenceHash}`);
  return { entrypoints: safeEntrypoints, targets: dedupe(targets, (value) => value.evidenceHash), allowedAssertions: assertionEvidence(safeEntrypoints, targets) };
}

/** The persisted sandbox handoff is a canonical, sanitized copy of the exact
 * catalog used for materialization. It contains neither page content nor
 * artifacts and is stable across read-only reloads. */
export function browserDraftCatalogSnapshot(input: { sourceBrowserSiteObservationId: string; sourcePageObservationIds: string[]; sourceCheckpointIds: string[]; catalog: EvidenceCatalog }): BrowserDraftCatalogSnapshot {
  const evidenceItems: EvidenceCatalog = {
    entrypoints: input.catalog.entrypoints.map((item) => ({ ...item })),
    targets: input.catalog.targets.map((item) => ({ ...item })),
    allowedAssertions: input.catalog.allowedAssertions.map((item) => ({ ...item, ...(item.target ? { target: { ...item.target } } : {}), ...(item.entrypoint ? { entrypoint: { ...item.entrypoint } } : {}) }))
  };
  const evidenceHashes = [...new Set([...evidenceItems.entrypoints.map((item) => item.evidenceHash), ...evidenceItems.targets.map((item) => item.evidenceHash), ...evidenceItems.allowedAssertions.map((item) => item.evidenceHash)])].sort();
  const observedUrls = [...new Set(evidenceItems.entrypoints.map((item) => item.url))].sort();
  const material = { sourceBrowserSiteObservationId: input.sourceBrowserSiteObservationId, sourcePageObservationIds: [...input.sourcePageObservationIds], sourceCheckpointIds: [...input.sourceCheckpointIds], catalogSchemaVersion: BROWSER_DRAFT_CATALOG_SCHEMA_VERSION, evidenceItems, evidenceHashes, observedUrls };
  const catalogHash = stableDigest(material);
  return { ...material, catalogHash, materializationHash: catalogHash };
}

export function browserDraftCatalogParity(snapshot: BrowserDraftCatalogSnapshot, expected: { sourceBrowserSiteObservationId: string; sourcePageObservationIds: string[]; sourceCheckpointIds: string[] }) {
  const recalculated = browserDraftCatalogSnapshot({ ...expected, catalog: snapshot.evidenceItems });
  if (snapshot.catalogSchemaVersion !== BROWSER_DRAFT_CATALOG_SCHEMA_VERSION) return { ok: false as const, reason: "unsupported_catalog_schema" };
  if (snapshot.sourceBrowserSiteObservationId !== expected.sourceBrowserSiteObservationId) return { ok: false as const, reason: "source_observation_mismatch" };
  if (JSON.stringify(snapshot.sourcePageObservationIds) !== JSON.stringify(expected.sourcePageObservationIds)) return { ok: false as const, reason: "source_page_ids_mismatch" };
  if (JSON.stringify(snapshot.sourceCheckpointIds) !== JSON.stringify(expected.sourceCheckpointIds)) return { ok: false as const, reason: "source_checkpoint_ids_mismatch" };
  if (snapshot.catalogHash !== snapshot.materializationHash || snapshot.catalogHash !== recalculated.catalogHash) return { ok: false as const, reason: "catalog_hash_mismatch" };
  if (JSON.stringify(snapshot.observedUrls) !== JSON.stringify(recalculated.observedUrls)) return { ok: false as const, reason: "observed_urls_mismatch" };
  return { ok: true as const, catalog: snapshot.evidenceItems };
}

export function minimalDraftPrompt(domain: string, fingerprint: InteractionFingerprint, catalog: EvidenceCatalog) {
  return JSON.stringify({ domain, classificationHints: { registrationKind: fingerprint.registrationKind, placementKind: fingerprint.placementKind, publicationKind: fingerprint.publicationKind }, observedEntrypoints: catalog.entrypoints.map(({ kind, url, evidenceHash }) => ({ kind, url, evidenceHash })), semanticTargets: catalog.targets.map(({ target, evidenceSource, evidenceHash }) => ({ target, evidenceSource, evidenceHash })), allowedAssertionEvidenceHashes: catalog.allowedAssertions.map(({ evidenceHash, evidenceClass }) => ({ evidenceHash, evidenceClass })), rule: "Use only provided evidenceHash values. Do not invent URLs, selectors, evidence, or text. Assertions are allowed only from allowedAssertionEvidenceHashes. If that array is empty, return proposedAssertions=[] and classification.missingInformation including success_assertion_not_observed. Omit unsupported actions." }).slice(0, 8_000);
}

export function materializeMinimal(domain: string, proposal: MinimalProposal, catalog: EvidenceCatalog) {
  const entrypointByHash = new Map(catalog.entrypoints.map((value) => [value.evidenceHash, value]));
  const targetByHash = new Map(catalog.targets.map((value) => [value.evidenceHash, value]));
  const assertionByHash = new Map(catalog.allowedAssertions.map((value) => [value.evidenceHash, value]));
  const errors: string[] = []; const missingInformation: string[] = [];
  const entrypoints: SiteContract["entrypoints"] = {};
  for (const entry of dedupe(proposal.observedEntrypoints, (value) => value.kind)) {
    const observed = entrypointByHash.get(entry.urlEvidenceHash);
    if (!observed || observed.kind !== entry.kind) { errors.push("unknown_entrypoint_evidence_hash"); missingInformation.push(`unresolved_entrypoint:${entry.kind}`); continue; }
    entrypoints[entry.kind] = observed.url;
  }
  const actions: AdapterAction[] = [];
  for (const action of dedupe(proposal.proposedActions, (value) => `${value.type}|${value.targetEvidenceHash}|${value.valueSource ?? ""}`)) {
    if (action.type === "goto") {
      const observed = entrypointByHash.get(action.targetEvidenceHash);
      if (!observed) { errors.push("unknown_action_evidence_hash"); missingInformation.push("unresolved_goto"); continue; }
      actions.push({ type: "goto", url: observed.url }); continue;
    }
    const observed = targetByHash.get(action.targetEvidenceHash);
    if (!observed) { errors.push("unknown_action_evidence_hash"); missingInformation.push("unresolved_semantic_target"); continue; }
    const target = semanticTarget(observed);
    if (action.type === "click") { if (action.valueSource !== null) errors.push("click_value_source_forbidden"); else actions.push({ type: "click", target }); }
    if (action.type === "fill") { if (!action.valueSource) errors.push("fill_value_source_required"); else actions.push({ type: "fill", target, valueFrom: action.valueSource }); }
  }
  const assertionIssues: string[] = [];
  const assertions: Assertion[] = proposal.proposedAssertions.flatMap((assertion): Assertion[] => {
    const observed = assertionByHash.get(assertion.evidenceHash);
    // Assertions never become executable behavior. An unsupported assertion is
    // discarded and asks for more read-only evidence rather than invalidating
    // otherwise safe, evidence-backed actions.
    if (!observed) { assertionIssues.push("assertion_evidence_not_allowed"); missingInformation.push("success_assertion_not_observed"); return []; }
    if (observed.entrypoint) return assertion.type === "url_matches" ? [{ kind: "url_matches", value: new URL(observed.entrypoint.url).pathname }] : [];
    if (!observed.target) return [];
    return [{ kind: assertion.type, value: assertion.type === "url_matches" ? new URL(observed.target.pageUrl ?? `https://${domain}`).pathname : observed.target.evidenceText, ...(assertion.type === "element_visible" ? { target: semanticTarget(observed.target) } : {}) }];
  });
  const classification = proposal.classification;
  const contract: SiteContract = { id: `ai-draft-${digest({ domain, proposal }).slice(0, 12)}`, domain, version: 1, adapterType: "generated", policy: { automationAllowed: null, allowedHosts: [domain], humanGates: classification.humanGates }, capabilities: capabilitiesMinimal(entrypoints), entrypoints, auth: { kind: classification.authKind }, flows: actions.length ? { loginProbe: { actions } } : {}, successAssertions: { registration: [], login: assertions, placement: [], publicPage: [] }, fingerprint: { ...fallbackFingerprint(), registrationKind: registrationKind(classification.authKind), placementKind: classification.placementKind, publicationKind: classification.publicationKind, detectedPaths: paths(entrypoints) }, confidence: clamp(classification.confidence) };
  return { contract, dsl: { actions, actionEvidence: [...proposal.proposedActions.map((item) => item.targetEvidenceHash), ...proposal.proposedAssertions.map((item) => item.evidenceHash)] }, errors: [...new Set(errors)], assertionIssues: [...new Set(assertionIssues)], missingInformation: [...new Set(missingInformation)] };
}

function assertionEvidence(entrypoints: EvidenceCatalog["entrypoints"], targets: EvidenceCatalog["targets"]): AssertionEvidence[] {
  const fromEntrypoints = entrypoints.flatMap((entry) => entry.kind === "dashboard" ? [{ evidenceHash: entry.evidenceHash, evidenceClass: "redirect_target" as const, entrypoint: entry }] : []);
  const fromTargets = targets.flatMap((target) => {
    const source = `${target.target} ${target.evidenceText} ${target.pageUrl ?? ""}`.toLowerCase();
    const evidenceClass: AssertionEvidenceClass | undefined = /(?:dashboard|account|profile|welcome|success|logged[ _-]?in|signed[ _-]?in|log[ _-]?out|sign[ _-]?out)/.test(source)
      ? /(?:success|welcome)/.test(source) ? "success_message" : /(?:dashboard|account|profile)/.test(source) ? "post_login_marker" : "authenticated_navigation_marker"
      : undefined;
    return evidenceClass ? [{ evidenceHash: target.evidenceHash, evidenceClass, target }] : [];
  });
  return dedupe([...fromEntrypoints, ...fromTargets], (value) => value.evidenceHash);
}

function semanticTarget(value: ObservedTarget) { return value.evidenceSource === "placeholder" ? { placeholder: value.target } : value.evidenceSource === "role" ? { role: value.target } : value.evidenceSource === "button_text" ? { text: value.target } : { label: value.target }; }
function capabilitiesMinimal(entrypoints: SiteContract["entrypoints"]): Capability[] { return [...(entrypoints.register ? ["register" as const] : []), ...(entrypoints.login ? ["login" as const] : []), ...(entrypoints.placement ? ["edit_profile" as const, "submit_listing" as const] : [])]; }
function registrationKind(kind: SiteContract["auth"]["kind"]): InteractionFingerprint["registrationKind"] { return kind === "password" ? "email_password" : kind; }

function isEntrypointKind(value: string): value is keyof SiteContract["entrypoints"] { return ["register", "login", "dashboard", "placement"].includes(value); }
function inferEntrypointKind(path: string): keyof SiteContract["entrypoints"] { return /register|signup/i.test(path) ? "register" : /login|signin/i.test(path) ? "login" : /dashboard/i.test(path) ? "dashboard" : "placement"; }
function dedupe<T>(items: T[], key: (item: T) => string) { const seen = new Set<string>(); return items.filter((item) => { const value = key(item); if (seen.has(value)) return false; seen.add(value); return true; }); }

/** Pure, sanitized diagnostic and repair preview. The original persisted JSON
 * is only read; no repaired draft, Adapter, job or browser artifact is made. */
export function diagnoseStoredMinimalDraft(input: { draft: { proposedContract: unknown; proposedDsl: unknown; assumptions: unknown; missingInformation: unknown; schemaValidation: unknown; securityValidation: unknown; qualityMetrics: unknown; enrichmentHash: string | null }; catalog: EvidenceCatalog; enrichment: ReadonlyEnrichment; currentEnrichmentHash: string }): StoredDraftDiagnostic {
  const dsl = input.draft.proposedDsl && typeof input.draft.proposedDsl === "object" ? input.draft.proposedDsl as { actions?: AdapterAction[]; actionEvidence?: unknown } : {};
  const actions = Array.isArray(dsl.actions) ? dsl.actions : [];
  const actionEvidence = Array.isArray(dsl.actionEvidence) ? dsl.actionEvidence.filter((value): value is string => typeof value === "string") : [];
  // v4 persisted action hashes followed by assertion hashes. It did not retain
  // the assertion type, but the stable ordering lets the forensic view recover
  // the specific evidence-class mismatch without recovering model text.
  const assertionEvidence = actionEvidence.slice(actions.length);
  const targetHashes = new Set(input.catalog.targets.map((item) => item.evidenceHash));
  const unknownHash = assertionEvidence.find((hash) => !targetHashes.has(hash));
  const allInputHashes = new Set([...input.catalog.entrypoints, ...input.catalog.targets].map((item) => item.evidenceHash));
  const allowedHashes = input.catalog.allowedAssertions.map((item) => item.evidenceHash);
  const existsInModelInput = Boolean(unknownHash && allInputHashes.has(unknownHash));
  const unchangedEvidence = input.draft.enrichmentHash === input.currentEnrichmentHash;
  const assertionClassification = !unknownHash ? "UNKNOWN" as const
    : existsInModelInput && !allowedHashes.includes(unknownHash) ? "ASSERTION_EVIDENCE_TYPE_MISMATCH" as const
      : existsInModelInput ? "MATERIALIZER_LOOKUP_BUG" as const
        : unchangedEvidence ? "MODEL_INVENTED_HASH" as const
          : "HASH_NORMALIZATION_MISMATCH" as const;
  const assumptions = strings(input.draft.assumptions); const missing = strings(input.draft.missingInformation);
  const security = [
    ...securityFinding("assumptions", assumptions, true),
    ...securityFinding("missingInformation", missing, true),
    ...resolvedEvidenceFinding(input.catalog)
  ];
  const contract = input.draft.proposedContract as SiteContract;
  const materializedContractValid = SiteContractSchema.safeParse(contract).success;
  const storedSchemaValid = Boolean((input.draft.schemaValidation as { valid?: unknown } | null)?.valid);
  const storedSecurityValid = Boolean((input.draft.securityValidation as { valid?: unknown } | null)?.valid);
  const quality = calculateDraftQuality({ modelConfidence: Number((input.draft.qualityMetrics as { modelConfidence?: unknown } | null)?.modelConfidence ?? 0), schemaValid: materializedContractValid, securityValid: security.length === 0, actions, enrichment: input.enrichment, humanGates: contract.policy?.humanGates ?? [], entrypoints: Object.values(contract.entrypoints ?? {}).filter((value): value is string => typeof value === "string") });
  const removedFields = [...(unknownHash ? ["proposedAssertions[not_retained_v4]"] : []), ...security.map((item) => item.fieldPath)];
  const retainedActionCount = actions.filter((action) => Boolean(actionEvidenceHash(action, input.catalog))).length;
  const repairMissing = [...new Set(["success_assertion_not_observed", ...(!retainedActionCount ? ["insufficient_action_evidence"] : [])])];
  return {
    validation: { providerSchemaValid: true, proposalEvidenceValid: storedSchemaValid && !unknownHash, materializedContractValid: materializedContractValid && storedSchemaValid, securityValid: storedSecurityValid && security.length === 0, qualityGateValid: false },
    assertion: { proposedType: unknownHash ? "not_retained_v4" : "none", ...(unknownHash ? { unknownHash: shortHash(unknownHash) } : {}), allowedHashCount: allowedHashes.length, allowedHashes: allowedHashes.map(shortHash), existsInModelInput, classification: assertionClassification },
    security,
    repair: { disposition: retainedActionCount ? "needs_enrichment" : "insufficient_information", retainedActionCount, removedFields, evidenceCoverage: quality.evidenceCoverage, entrypointCoverage: quality.entrypointCoverage, materializedContractValid, missingInformation: repairMissing, sandboxEligible: false }
  };
}
function actionEvidenceHash(action: AdapterAction, catalog: EvidenceCatalog) {
  if (action.type === "goto") return catalog.entrypoints.find((entry) => entry.url === action.url)?.evidenceHash;
  if (!("target" in action)) return undefined;
  return catalog.targets.find((target) => JSON.stringify(semanticTarget(target)) === JSON.stringify(action.target))?.evidenceHash;
}
function securityFinding(fieldPath: string, values: string[], modelGenerated: boolean): StoredDraftDiagnostic["security"] {
  return values.flatMap((value, index) => FORBIDDEN.test(value) ? [{ fieldPath: `${fieldPath}[${index}]`, securityRule: "forbidden_keyword", sanitizedCategory: "overly_broad_keyword_rule" as const, whetherSourceWasModelGenerated: modelGenerated, whetherSourceWasObservedEvidence: false, whetherFalsePositiveLikely: true }] : []);
}
function resolvedEvidenceFinding(catalog: EvidenceCatalog): StoredDraftDiagnostic["security"] {
  const unsafe = catalog.targets.some((target) => FORBIDDEN.test(`${target.target} ${target.evidenceText}`));
  return unsafe ? [{ fieldPath: "resolvedObservedEvidence", securityRule: "forbidden_keyword", sanitizedCategory: "forbidden_text_from_public_evidence", whetherSourceWasModelGenerated: false, whetherSourceWasObservedEvidence: true, whetherFalsePositiveLikely: false }] : [];
}
function shortHash(value: string) { return value.length > 16 ? `${value.slice(0, 12)}…${value.slice(-4)}` : value; }

export function materialize(domain: string, proposal: AiProposal) { const dsl = { actions: proposal.actions.map(toAction).filter(Boolean) as AdapterAction[], actionEvidence: proposal.actions.map((action) => action.evidence).filter((evidence) => Boolean(evidence && typeof evidence === "object")) }; const entrypoints = Object.fromEntries(Object.entries(proposal.entrypoints).filter(([, value]) => typeof value === "string")) as SiteContract["entrypoints"]; const contract: SiteContract = { id: `ai-draft-${digest({ domain, proposal }).slice(0, 12)}`, domain, version: 1, adapterType: "generated", policy: { automationAllowed: null, allowedHosts: [domain], humanGates: proposal.humanGates }, capabilities: capabilities(proposal), entrypoints, auth: { kind: proposal.authKind }, flows: dsl.actions.length ? { loginProbe: { actions: dsl.actions } } : {}, successAssertions: { registration: [], login: [], placement: [], publicPage: [] }, fingerprint: { ...fallbackFingerprint(), placementKind: proposal.placementKind, detectedPaths: paths(entrypoints) }, confidence: clamp(proposal.confidence) }; return { contract, dsl }; }
function toAction(value: Record<string, unknown>): AdapterAction | null { const type = value.type; const target = typeof value.selector === "string" ? { cssFallback: value.selector } : undefined; if (type === "goto" && typeof value.url === "string") return { type, url: value.url }; if ((type === "click") && target) return { type, target }; if (type === "fill" && target && typeof value.valueFrom === "string") return { type, target, valueFrom: value.valueFrom as never }; if ((type === "waitFor" || type === "assert") && typeof value.assertion === "string") return { type, assertion: { kind: "visible_text", value: value.assertion } }; if (type === "extract" && target && typeof value.saveAs === "string") return { type, target, saveAs: value.saveAs }; return null; }
function capabilities(proposal: AiProposal): Capability[] { return ["login", ...(proposal.placementKind === "unknown" ? [] : ["edit_profile", "submit_listing"] as Capability[])]; }
function paths(entrypoints: SiteContract["entrypoints"]) { const result: InteractionFingerprint["detectedPaths"] = {}; for (const [key, value] of Object.entries(entrypoints)) if (typeof value === "string") result[key as keyof typeof result] = new URL(value, `https://platform.invalid`).pathname; return result; }
export function securityIssues(proposal: AiProposal, contract: SiteContract, dsl: { actions: AdapterAction[] }) { const errors: string[] = []; const serialized = JSON.stringify({ proposal, contract, dsl }); if (FORBIDDEN.test(serialized)) errors.push("forbidden_content"); if (EMAIL.test(serialized)) errors.push("credential_or_email_output"); for (const action of dsl.actions) errors.push(...validateAdapterAction(action, contract.policy.allowedHosts)); return [...new Set(errors)]; }

function evidenceIssues(proposal: AiProposal, enrichment: { allowedHost: string; targets: Array<{ target: string; evidenceSource: string; evidenceText: string; pageUrl?: string; evidenceHash?: string }> }) { const observed = new Set(enrichment.targets.map((item) => `${item.target}|${item.evidenceSource}|${item.evidenceText}|${item.pageUrl ?? ""}|${item.evidenceHash ?? ""}`)); return proposal.actions.flatMap((action) => { const evidence = action.evidence; if (!evidence || typeof evidence !== "object") return ["missing_action_evidence"]; const value = evidence as { target?: unknown; evidenceSource?: unknown; evidenceText?: unknown; pageUrl?: unknown; evidenceHash?: unknown }; const pageHost = typeof value.pageUrl === "string" ? safeHost(value.pageUrl) : undefined; return typeof value.target === "string" && typeof value.evidenceSource === "string" && typeof value.evidenceText === "string" && typeof value.pageUrl === "string" && typeof value.evidenceHash === "string" && pageHost === enrichment.allowedHost && observed.has(`${value.target}|${value.evidenceSource}|${value.evidenceText}|${value.pageUrl}|${value.evidenceHash}`) ? [] : ["unobserved_action_evidence"]; }); }
export function enrichmentFromAnonymousEvidence(row: { sourceUrl: string; observedTargets: unknown; observedEntrypoints: unknown; title: string | null; observedAt: Date; contentHash: string }, host: string): ReadonlyEnrichment { const values: ObservedTarget[] = []; if (Array.isArray(row.observedTargets)) for (const item of row.observedTargets) { const value = item as { label?: string; placeholder?: string; visibleText?: string; role?: string; pageUrl?: string; evidenceHash?: string }; const target = value.label ?? value.placeholder ?? value.visibleText ?? value.role; if (target) values.push({ target, evidenceSource: value.label ? "label" : value.placeholder ? "placeholder" : value.role ? "role" : "button_text", evidenceText: target, evidenceConfidence: .9, ...(value.pageUrl ? { pageUrl: value.pageUrl } : {}), ...(value.evidenceHash ? { evidenceHash: value.evidenceHash } : {}) }); } const paths = Object.values((row.observedEntrypoints ?? {}) as Record<string, string>).filter((value): value is string => typeof value === "string").map((value) => new URL(value, row.sourceUrl).pathname); return { sourceTimestamp: row.observedAt.toISOString(), allowedHost: host, paths, targets: values, titles: row.title ? [row.title] : [], frameworkHints: [], captchaMarkers: [], redirectHosts: [host] }; }
function safeHost(value: string) { try { return new URL(value).hostname.toLowerCase(); } catch { return undefined; } }
function safeEvidenceUrl(value: string) { const url = new URL(value); return `${url.protocol}//${url.host}${url.pathname}`; }

function fallbackFingerprint(): InteractionFingerprint { return { registrationKind: "unknown", placementKind: "unknown", publicationKind: "unknown", detectedPaths: {}, formSignature: [], authMarkers: [], frameworkHints: [], networkHints: [] }; }

function digest(value: unknown) { return createHash("sha256").update(JSON.stringify(value)).digest("hex"); }
function stableDigest(value: unknown) { return createHash("sha256").update(stableJson(value)).digest("hex"); }
function stableJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  const object = value as Record<string, unknown>;
  return `{${Object.keys(object).sort().map((key) => `${JSON.stringify(key)}:${stableJson(object[key])}`).join(",")}}`;
}
function strings(value: unknown) { return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string").map((item) => item.slice(0, 500)) : []; }
function jsonStrings(value: unknown) { return strings(value); }
function clamp(value: unknown) { return typeof value === "number" && Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : 0; }

export { ASSUMPTION_CODES, MISSING_INFORMATION_CODES, isEntrypointKind, actionEvidenceHash, fallbackFingerprint, digest, jsonStrings };
export type { AiProposal };
