import { createHash } from "node:crypto";
import { SiteContractSchema, stableSerialize, type AdapterAction, type EntityField, type FlowDefinition, type InteractionFingerprint, type SiteContract } from "./platform-domain";
import type { AgentBusinessStage, AgentExecutionTraceStep, AgentObservation, AgentValueRef } from "./platform-agent-workflow";

export type CanonicalTraceIR = {
  schemaVersion: "canonical-trace-ir-v1";
  hash: string;
  domain: string;
  publicUrl: string;
  targetParameter: "WEBSITE";
  familyFingerprint: { hash: string; pageTypes: AgentObservation["pageType"][]; paths: string[]; semanticRoles: string[] };
  states: Array<{ identity: string; stage: AgentBusinessStage; pageType: AgentObservation["pageType"]; path: string; formRoles: string[]; semanticRoles: string[]; authenticated: boolean }>;
  transitions: Array<{ index: number; sourceState: string; stage: AgentBusinessStage; pageType: AgentObservation["pageType"]; url: string; tool: AgentExecutionTraceStep["call"]["tool"]; target?: { role?: "button"; name?: string; label?: string; semanticRole?: string; ownerFormRole?: string }; valueFrom?: EntityField; resultCode: string; commitKind?: string; persistence?: string }>;
  resourceRequirements: EntityField[];
  lifecycle: string[];
  postconditions: ["CLEAN_LOGIN_VERIFIED", "PLACEMENT_PERSISTED", "VERIFIED_PUBLIC"];
  safety: { successfulOnly: true; noRawSecrets: true; exactDomain: true; verifiedPublicRequired: true; currentDomRebinding: true; boundedMutation: true };
};

export type CanonicalTraceReplay = { status: "PASS"; irHash: string; contractHash: string; actions: number; certification: "CANDIDATE_REPLAY_VALIDATED" };

export function compileExactAgentContract(input: { domain: string; publicUrl: string; website: string; trace: AgentExecutionTraceStep[] }): SiteContract {
  const ir = canonicalizeAgentTrace({ domain: input.domain, publicUrl: input.publicUrl, trace: input.trace });
  return compileCanonicalTraceContract(ir, input.website);
}

export function canonicalizeAgentTrace(input: { domain: string; publicUrl: string; trace: AgentExecutionTraceStep[]; lifecycle?: string[] }): CanonicalTraceIR {
  const successful = input.trace.filter((step) => step.result.ok);
  if (successful.length !== input.trace.length) throw new Error("AGENT_TRACE_CONTAINS_FAILED_ACTION");
  const states = successful.map((step) => canonicalState(step));
  const transitions = successful.map((step, index) => {
    const control = observedControl(step);
    if (step.call.tool !== "NAVIGATE" && !control) throw new Error("AGENT_TRACE_CONTROL_MISSING");
    const owner = control ? step.observation.forms.find((form) => form.controls.some((candidate) => candidate.id === control.id)) : undefined;
    const target = step.call.tool === "CLICK" ? { role: "button" as const, name: control!.label, ...(control!.semanticRole ? { semanticRole: control!.semanticRole } : {}), ...(owner?.semanticRole ? { ownerFormRole: owner.semanticRole } : {}) } : step.call.tool === "NAVIGATE" ? undefined : { label: control!.label, ...(control!.semanticRole ? { semanticRole: control!.semanticRole } : {}), ...(owner?.semanticRole ? { ownerFormRole: owner.semanticRole } : {}) };
    return { index, sourceState: states[index]!.identity, stage: step.stage, pageType: step.observation.pageType, url: exactTraceUrl(step.observation.currentUrl, input.domain), tool: step.call.tool, ...(target ? { target } : {}), ...(step.call.tool === "FILL" ? { valueFrom: entityField(step.call.valueRef) } : {}), resultCode: step.result.code, ...(owner?.registrationCommit?.commitKind ? { commitKind: owner.registrationCommit.commitKind } : {}), ...(step.result.placementPersistence?.status ? { persistence: step.result.placementPersistence.status } : {}) };
  });
  const pageTypes = [...new Set(states.map((state) => state.pageType))].sort();
  const paths = [...new Set(states.map((state) => state.path))].sort();
  const semanticRoles = [...new Set(states.flatMap((state) => state.semanticRoles))].sort();
  const familyFingerprint = { hash: createHash("sha256").update(stableSerialize({ pageTypes, paths, semanticRoles })).digest("hex"), pageTypes, paths, semanticRoles };
  const resourceRequirements = [...new Set(transitions.flatMap((transition) => transition.valueFrom && transition.valueFrom !== "website" ? [transition.valueFrom] : []))].sort();
  const basis = { schemaVersion: "canonical-trace-ir-v1" as const, domain: canonicalHost(input.domain), publicUrl: exactPublicUrl(input.publicUrl, input.domain), targetParameter: "WEBSITE" as const, familyFingerprint, states, transitions, resourceRequirements, lifecycle: [...new Set(input.lifecycle ?? [])], postconditions: ["CLEAN_LOGIN_VERIFIED", "PLACEMENT_PERSISTED", "VERIFIED_PUBLIC"] as ["CLEAN_LOGIN_VERIFIED", "PLACEMENT_PERSISTED", "VERIFIED_PUBLIC"], safety: { successfulOnly: true as const, noRawSecrets: true as const, exactDomain: true as const, verifiedPublicRequired: true as const, currentDomRebinding: true as const, boundedMutation: true as const } };
  return Object.freeze({ ...basis, hash: createHash("sha256").update(stableSerialize(basis)).digest("hex") });
}

function compileCanonicalTraceContract(ir: CanonicalTraceIR, website: string): SiteContract {
  const registration = compileIrFlow(ir.transitions.filter((step) => step.stage === "REGISTERING"));
  const login = compileIrFlow(ir.transitions.filter((step) => step.stage === "LOGGING_IN"));
  const placementSteps = ir.transitions.filter((step) => step.stage === "PLACING");
  if (placementSteps.some((step) => step.tool === "CHECK" || step.tool === "FILL" && step.valueFrom !== "website") || placementSteps.filter((step) => step.tool === "FILL").length !== 1) throw new Error("AGENT_PLACEMENT_TRACE_SCOPE_EXCEEDED");
  const placement = compileIrFlow(placementSteps);
  if (!registration.actions.length || !login.actions.length || !placement.actions.some((action) => action.type === "fill" && action.valueFrom === "website") || !placement.actions.some((action) => action.type === "click")) throw new Error("AGENT_TRACE_NOT_COMPILABLE");
  const first = (stage: AgentBusinessStage) => ir.transitions.find((step) => step.stage === stage)?.url;
  const fingerprint: InteractionFingerprint = { registrationKind: "email_password", placementKind: "user_profile", publicationKind: "instant", detectedPaths: { register: pathOf(first("REGISTERING")), login: pathOf(first("LOGGING_IN")), placement: pathOf(first("PLACING")), profile: pathOf(ir.publicUrl) }, formSignature: [...new Set(ir.transitions.flatMap((step) => step.target ? [String(step.target.name ?? step.target.label).toLowerCase()] : []))].sort(), authMarkers: ["authenticated_evidence"], frameworkHints: [], networkHints: [] };
  const publicVerification: FlowDefinition = { actions: [{ type: "goto", url: ir.publicUrl }, { type: "assert", assertion: { kind: "visible_text", value: website } }] };
  const basis = { domain: ir.domain, registration, login, placement, publicVerification, fingerprint };
  const allowedHosts = [...new Set([ir.domain, new URL(ir.publicUrl).hostname, ...ir.transitions.map((step) => new URL(step.url).hostname)])].map((value) => value.toLowerCase()).sort();
  const contract: SiteContract = { id: `agent-exact-${createHash("sha256").update(stableSerialize(basis)).digest("hex").slice(0, 24)}`, domain: ir.domain, version: 1, adapterType: "exact", policy: { automationAllowed: true, allowedHosts, humanGates: [] }, capabilities: ["register", "verify_email", "login", "edit_profile", "submit_listing", "verify_public_page"], entrypoints: { register: first("REGISTERING"), login: first("LOGGING_IN"), placement: first("PLACING") }, auth: { kind: "password" }, flows: { register: registration, verifyEmail: { actions: [] }, loginProbe: login, placement, publicVerification }, successAssertions: { registration: [], login: [], placement: [], publicPage: [{ kind: "visible_text", value: website }] }, fingerprint, confidence: 1 };
  const parsed = SiteContractSchema.safeParse(contract);
  if (!parsed.success) throw new Error(`AGENT_CONTRACT_INVALID:${parsed.errors.join(",")}`);
  return Object.freeze(parsed.data);
}

export function replayCanonicalTrace(ir: CanonicalTraceIR, contract: SiteContract, website: string): CanonicalTraceReplay {
  if (canonicalizeHash(ir) !== ir.hash || stableSerialize(compileCanonicalTraceContract(ir, website)) !== stableSerialize(contract)) throw new Error("CANONICAL_TRACE_REPLAY_MISMATCH");
  const actions = ir.transitions.length;
  return Object.freeze({ status: "PASS", irHash: ir.hash, contractHash: createHash("sha256").update(stableSerialize(contract)).digest("hex"), actions, certification: "CANDIDATE_REPLAY_VALIDATED" });
}

export async function repairCanonicalAdapter(input: { domain: string; publicUrl: string; website: string; trace: AgentExecutionTraceStep[] }, repair?: (failureCode: string, trace: AgentExecutionTraceStep[]) => Promise<AgentExecutionTraceStep[]>) {
  try {
    const ir = canonicalizeAgentTrace(input);
    const contract = compileCanonicalTraceContract(ir, input.website);
    return { ir, contract, replay: replayCanonicalTrace(ir, contract, input.website), repairCalls: 0 as const };
  } catch (error) {
    if (!repair) throw error;
    const repairedTrace = await repair(error instanceof Error ? error.message : "ADAPTER_COMPILATION_FAILED", input.trace);
    const ir = canonicalizeAgentTrace({ ...input, trace: repairedTrace });
    const contract = compileCanonicalTraceContract(ir, input.website);
    return { ir, contract, replay: replayCanonicalTrace(ir, contract, input.website), repairCalls: 1 as const };
  }
}

function canonicalizeHash(ir: CanonicalTraceIR) { const { hash: _hash, ...basis } = ir; return createHash("sha256").update(stableSerialize(basis)).digest("hex"); }

function compileIrFlow(steps: CanonicalTraceIR["transitions"]): FlowDefinition {
  if (!steps.length) return { actions: [] };
  const actions: AdapterAction[] = [{ type: "goto", url: steps[0]!.url }];
  for (const step of steps) {
    if (step.tool === "NAVIGATE") { actions.push({ type: "goto", url: step.url }); continue; }
    const target = step.target?.role === "button" ? { role: "button" as const, name: step.target.name! } : { label: step.target!.label! };
    if (step.tool === "FILL") actions.push({ type: "fill", target, valueFrom: step.valueFrom! });
    if (step.tool === "CHECK") actions.push({ type: "check", target });
    if (step.tool === "CLICK") actions.push({ type: "click", target });
  }
  return { actions };
}

function canonicalState(step: AgentExecutionTraceStep): CanonicalTraceIR["states"][number] {
  const path = pathOf(step.observation.currentUrl) ?? "/";
  const formRoles = [...new Set(step.observation.forms.map((form) => form.semanticRole ?? "UNKNOWN"))].sort();
  const semanticRoles = [...new Set([...step.observation.actions, ...step.observation.forms.flatMap((form) => form.controls)].flatMap((control) => control.semanticRole ? [control.semanticRole] : []))].sort();
  const basis = { stage: step.stage, pageType: step.observation.pageType, path, formRoles, semanticRoles, authenticated: step.observation.authEvidence.length > 0 };
  return { identity: createHash("sha256").update(stableSerialize(basis)).digest("hex"), ...basis };
}

function observedControl(step: AgentExecutionTraceStep) { return [...step.observation.actions, ...step.observation.forms.flatMap((form) => form.controls)].find((control) => step.call.tool !== "NAVIGATE" && control.id === step.call.controlId); }
function entityField(ref: AgentValueRef): EntityField { return ({ EMAIL: "email", PASSWORD: "password", PASSWORD_CONFIRMATION: "password", USERNAME: "username", PROFILE_ADDRESS: "slug", WEBSITE: "website", DISPLAY_NAME: "displayName" } as const)[ref]; }
function pathOf(raw: string | undefined) { return raw ? new URL(raw).pathname || "/" : undefined; }
function exactTraceUrl(raw: string, domain: string) { const url = new URL(raw); if (canonicalHost(url.hostname) !== canonicalHost(domain) || !["http:", "https:"].includes(url.protocol) || url.username || url.password) throw new Error("AGENT_TRACE_HOST_INVALID"); return `${url.origin}${url.pathname}`; }
function exactPublicUrl(raw: string, domain: string) { const url = new URL(raw); if (url.protocol !== "https:" || url.username || url.password || canonicalHost(url.hostname) !== canonicalHost(domain)) throw new Error("PUBLIC_URL_HOST_INVALID"); return `${url.origin}${url.pathname}`; }
function canonicalHost(value: string) { return value.toLowerCase().replace(/^www\./u, ""); }
