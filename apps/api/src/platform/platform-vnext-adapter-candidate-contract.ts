import { createHash } from "node:crypto";
import { EMAIL_VERIFICATION_SHAPES, parseVNextTypedApiContract, type EmailVerificationShape, type VNextTypedApiContract } from "@veriflow/shared";
import { stableSerialize } from "./platform-domain";

export const AI_ADAPTER_CANDIDATE_SCHEMA_VERSION = "vnext-adapter-candidate-draft/v1" as const;
export const AI_ADAPTER_CANDIDATE_PROMPT_VERSION = "accepted-evidence-vnext-candidate-v13" as const;
/** Read compatibility (parity port, RULINGS.md section 4): drafts the served build generated under its active prompt
 * version v14. Accepted on READ only, under exactly the same draft validation as every other version (including the
 * e-mail-verification declaration rule); nothing here generates, retries or keys new work under it: the active prompt
 * version stays AI_ADAPTER_CANDIDATE_PROMPT_VERSION. */
export const AI_ADAPTER_CANDIDATE_SERVED_READ_PROMPT_VERSION = "accepted-evidence-vnext-candidate-v14" as const;
export const AI_ADAPTER_CANDIDATE_PROMPT_VERSIONS = ["accepted-evidence-vnext-candidate-v1", "accepted-evidence-vnext-candidate-v2", "accepted-evidence-vnext-candidate-v3", "accepted-evidence-vnext-candidate-v4", "accepted-evidence-vnext-candidate-v5", "accepted-evidence-vnext-candidate-v6", "accepted-evidence-vnext-candidate-v7", "accepted-evidence-vnext-candidate-v8", "accepted-evidence-vnext-candidate-v9", "accepted-evidence-vnext-candidate-v10", "accepted-evidence-vnext-candidate-v11", "accepted-evidence-vnext-candidate-v12", AI_ADAPTER_CANDIDATE_PROMPT_VERSION, AI_ADAPTER_CANDIDATE_SERVED_READ_PROMPT_VERSION] as const;
export const MAX_VNEXT_CANDIDATE_GENERATION_ATTEMPTS = 2;
export const VNEXT_CANDIDATE_FLOW_NAMES = ["REGISTRATION", "LOGIN", "PLACEMENT"] as const;
export const VNEXT_CANDIDATE_TOOLS = ["NAVIGATE", "FILL", "CLICK", "CHECK", "SELECT_OPTION"] as const;
export const VNEXT_CANDIDATE_INTENTS = ["NAVIGATION", "NON_MUTATING_CONTROL", "REGISTRATION_SUBMIT", "LOGIN_SUBMIT", "PLACEMENT_WRITE"] as const;
export const VNEXT_CANDIDATE_VALUE_REFS = ["EMAIL", "PASSWORD", "PASSWORD_CONFIRMATION", "USERNAME", "PROFILE_ADDRESS", "WEBSITE", "DISPLAY_NAME", "PLACEMENT_CONTENT", "EMAIL_VERIFICATION_CODE", "LOGIN_IDENTIFIER"] as const;
/** Mailbox verification shapes a candidate may declare. Product-fixed, not site
 * vocabulary: a magic link is always the worker's synthesized NAVIGATE, a code
 * is always a CLICK on a VERIFICATION surface. The shared list itself. */
export const VNEXT_EMAIL_VERIFICATION_SHAPES = EMAIL_VERIFICATION_SHAPES;
export const VNEXT_CANDIDATE_MISSING_CODES = ["REGISTRATION_EVIDENCE_MISSING", "LOGIN_EVIDENCE_MISSING", "PLACEMENT_EVIDENCE_MISSING", "PUBLIC_VERIFICATION_EVIDENCE_MISSING", "SUCCESS_ASSERTION_MISSING", "HUMAN_GATE_PRESENT"] as const;

export type VNextCandidateFlowName = typeof VNEXT_CANDIDATE_FLOW_NAMES[number];
export type VNextCandidateTool = typeof VNEXT_CANDIDATE_TOOLS[number];
export type VNextCandidateIntent = typeof VNEXT_CANDIDATE_INTENTS[number];
export type VNextCandidateValueRef = typeof VNEXT_CANDIDATE_VALUE_REFS[number];
export type VNextCandidateMissingCode = typeof VNEXT_CANDIDATE_MISSING_CODES[number];
export type VNextEmailVerificationShape = EmailVerificationShape;

export type AiAdapterCandidateProposal = {
  r: "ACCOUNTLESS" | "ACCOUNT_REQUIRED";
  f: Array<{ n: VNextCandidateFlowName; a: Array<{ t: VNextCandidateTool; e: string; v: VNextCandidateValueRef | null; i: VNextCandidateIntent }> }>;
  m: VNextCandidateMissingCode[];
  q: number;
};

export type VNextCandidateSemanticAction = Readonly<{
  tool: VNextCandidateTool;
  derivedIntent: VNextCandidateIntent;
  valueRef: VNextCandidateValueRef | null;
  semanticFamily: string;
  evidenceReferenceId: string;
}>;

export type VNextAdapterCandidateDraftContract = Readonly<{
  schemaVersion: typeof AI_ADAPTER_CANDIDATE_SCHEMA_VERSION;
  candidateRef: string;
  exactDomain: string;
  state: "DRAFT" | "STATIC_VALIDATED";
  routability: "UNKNOWN";
  certification: "NOT_ELIGIBLE";
  /** A staged candidate approves only the first currently evidenced route.
   * Later routes are planned from fresh worker observations during the same
   * bounded canary and become immutable only after VERIFIED_PUBLIC. */
  planningMode?: "STAGED";
  accountRoute: "ACCOUNTLESS" | "ACCOUNT_REQUIRED";
  executor: Readonly<{ kind: "SEMANTIC_BROWSER" } | { kind: "TYPED_API"; evidenceReferenceId: string; contract: VNextTypedApiContract }>;
  source: Readonly<{
    acceptedEvidenceManifestId: string;
    manifestHash: string;
    snapshotHash: string;
    aggregatePackageHash: string;
    packages: ReadonlyArray<{ id: string; packageHash: string }>;
    promptVersion: typeof AI_ADAPTER_CANDIDATE_PROMPT_VERSIONS[number];
    attemptOrdinal: number;
  }>;
  entrypoints: Readonly<Partial<Record<"register" | "login" | "placement", string>>>;
  routes: Readonly<Partial<Record<VNextCandidateFlowName, ReadonlyArray<VNextCandidateSemanticAction>>>>;
  /** Explicit consent to one mailbox verification after this candidate's own
   * registration. Absent means none: a canary that meets verification stops. */
  emailVerification?: Readonly<{ shapes: ReadonlyArray<VNextEmailVerificationShape> }>;
  unresolvedStages: ReadonlyArray<"REGISTRATION" | "LOGIN" | "PLACEMENT" | "PUBLIC_VERIFICATION">;
  proof: Readonly<{ accountProven: false; placementPersisted: false; publicEvidenceId: null }>;
  repair: Readonly<{ used: 0 | 1; max: 1 }>;
  candidateHash: string;
}>;

export function parseVNextAdapterCandidateDraft(input: unknown): VNextAdapterCandidateDraftContract | null {
  if (!isRecord(input) || input.schemaVersion !== AI_ADAPTER_CANDIDATE_SCHEMA_VERSION || !safeRef(input.candidateRef) || !domain(input.exactDomain) || !["DRAFT", "STATIC_VALIDATED"].includes(String(input.state)) || input.routability !== "UNKNOWN" || input.certification !== "NOT_ELIGIBLE" || !isRecord(input.source) || !isRecord(input.entrypoints) || !isRecord(input.routes) || !Array.isArray(input.unresolvedStages) || !isRecord(input.proof) || !isRecord(input.repair) || !hash(input.candidateHash)) return null;
  if (!safeRef(input.source.acceptedEvidenceManifestId) || !hash(input.source.manifestHash) || !hash(input.source.snapshotHash) || !hash(input.source.aggregatePackageHash) || !AI_ADAPTER_CANDIDATE_PROMPT_VERSIONS.includes(input.source.promptVersion) || !Number.isSafeInteger(input.source.attemptOrdinal) || input.source.attemptOrdinal < 1 || input.source.attemptOrdinal > MAX_VNEXT_CANDIDATE_GENERATION_ATTEMPTS || !Array.isArray(input.source.packages) || !input.source.packages.length || input.source.packages.some((item: unknown) => !isRecord(item) || !safeRef(item.id) || !hash(item.packageHash))) return null;
  const accountRoute = input.accountRoute ?? "ACCOUNT_REQUIRED";
  if (!["ACCOUNTLESS", "ACCOUNT_REQUIRED"].includes(accountRoute)) return null;
  if (input.planningMode !== undefined && input.planningMode !== "STAGED") return null;
  const executor = input.executor === undefined ? { kind: "SEMANTIC_BROWSER" as const } : parseExecutor(input.executor, input.exactDomain);
  if (!executor) return null;
  if (Object.entries(input.entrypoints).some(([key, value]) => !["register", "login", "placement"].includes(key) || typeof value !== "string" || !entrypointAllowed(value, input.exactDomain, executor))) return null;
  if (Object.keys(input.routes).some((key) => !VNEXT_CANDIDATE_FLOW_NAMES.includes(key as VNextCandidateFlowName))) return null;
  for (const [flow, route] of Object.entries(input.routes)) {
    if (!Array.isArray(route) || !route.length || route.length > 12 || route.some((action) => !candidateSemanticAction(action, flow as VNextCandidateFlowName))) return null;
  }
  if (input.emailVerification !== undefined && !candidateEmailVerificationValid(input.emailVerification, accountRoute, executor, input.routes.REGISTRATION)) return null;
  if (input.unresolvedStages.some((stage: unknown) => !["REGISTRATION", "LOGIN", "PLACEMENT", "PUBLIC_VERIFICATION"].includes(String(stage))) || new Set(input.unresolvedStages).size !== input.unresolvedStages.length) return null;
  if (input.proof.accountProven !== false || input.proof.placementPersisted !== false || input.proof.publicEvidenceId !== null
    || input.repair.used !== input.source.attemptOrdinal - 1 || ![0, 1].includes(input.repair.used) || input.repair.max !== 1) return null;
  if (input.state === "STATIC_VALIDATED") {
    const stagedBrowserReady = input.planningMode === "STAGED" && executor.kind === "SEMANTIC_BROWSER"
      && (accountRoute === "ACCOUNTLESS"
        ? Boolean(input.entrypoints.placement && completeVNextCandidateRoute("PLACEMENT", input.routes.PLACEMENT)
          && !input.entrypoints.login && !input.routes.LOGIN && !input.entrypoints.register && !input.routes.REGISTRATION)
        : Boolean(
          input.entrypoints.register && completeVNextCandidateRoute("REGISTRATION", input.routes.REGISTRATION)
            && !input.entrypoints.login && !input.routes.LOGIN && !input.entrypoints.placement && !input.routes.PLACEMENT
          || input.entrypoints.login && completeVNextCandidateRoute("LOGIN", input.routes.LOGIN)
            && !input.entrypoints.register && !input.routes.REGISTRATION && !input.entrypoints.placement && !input.routes.PLACEMENT,
        ));
    const completeBrowserReady = executor.kind === "SEMANTIC_BROWSER"
      && Boolean(input.entrypoints.placement && completeVNextCandidateRoute("PLACEMENT", input.routes.PLACEMENT))
      && (accountRoute === "ACCOUNTLESS"
        ? !input.entrypoints.login && !input.routes.LOGIN && !input.entrypoints.register && !input.routes.REGISTRATION
        : Boolean(input.entrypoints.login && completeVNextCandidateRoute("LOGIN", input.routes.LOGIN)
          && Boolean(input.entrypoints.register) === Boolean(input.routes.REGISTRATION)
          && (!input.routes.REGISTRATION || completeVNextCandidateRoute("REGISTRATION", input.routes.REGISTRATION))));
    const typedApiReady = executor.kind === "TYPED_API" && accountRoute === "ACCOUNT_REQUIRED"
      && Boolean(input.entrypoints.register && typedCandidateRegistrationRoute(input.routes.REGISTRATION)
        && !input.entrypoints.login && !input.routes.LOGIN);
    if (!stagedBrowserReady && !completeBrowserReady && !typedApiReady) return null;
  }
  const { candidateHash: _candidateHash, candidateRef: _candidateRef, ...body } = input;
  const candidateHash = `sha256:${digest(body)}`;
  const candidateRef = `adapter-candidate-draft:${digest({ ...body, candidateHash })}`;
  if (input.candidateHash !== candidateHash || input.candidateRef !== candidateRef) return null;
  return input.accountRoute && input.executor
    ? input as VNextAdapterCandidateDraftContract
    : { ...input, accountRoute, executor } as VNextAdapterCandidateDraftContract;
}
/** Valid only where a mailbox recipient exists: an account-required browser
 * registration that fills EMAIL. Shapes are sorted, unique and non-empty, so one
 * declaration has exactly one serialization and therefore one candidate hash. */
function candidateEmailVerificationValid(value: unknown, accountRoute: string, executor: VNextAdapterCandidateDraftContract["executor"], registration: unknown) {
  if (!isRecord(value) || Object.keys(value).length !== 1 || !Array.isArray(value.shapes) || !value.shapes.length) return false;
  const canonical = VNEXT_EMAIL_VERIFICATION_SHAPES.filter((shape) => value.shapes.includes(shape));
  if (canonical.length !== value.shapes.length || canonical.some((shape, index) => value.shapes[index] !== shape)) return false;
  return accountRoute === "ACCOUNT_REQUIRED" && executor.kind === "SEMANTIC_BROWSER"
    && Array.isArray(registration) && registration.some((action) => isRecord(action) && action.tool === "FILL" && action.valueRef === "EMAIL");
}
function typedCandidateRegistrationRoute(route: VNextAdapterCandidateDraftContract["routes"]["REGISTRATION"] | undefined) { return Boolean(route?.length === 1 && route[0]?.tool === "CLICK" && route[0].derivedIntent === "REGISTRATION_SUBMIT"); }

export function completeVNextCandidateRoute(flow: VNextCandidateFlowName, route: VNextAdapterCandidateDraftContract["routes"][VNextCandidateFlowName] | undefined) {
  if (!route?.length) return false;
  const fill = (refs: string[]) => route.filter((action) => action.tool === "FILL" && action.valueRef && refs.includes(action.valueRef));
  const expected = flow === "REGISTRATION" ? "REGISTRATION_SUBMIT" : flow === "LOGIN" ? "LOGIN_SUBMIT" : "PLACEMENT_WRITE";
  const submits = route.filter((action) => action.derivedIntent === expected);
  if (flow === "PLACEMENT") {
    const targets = fill(["WEBSITE", "PLACEMENT_CONTENT"]);
    return targets.length >= 1 && targets.length <= 2 && submits.length === 1;
  }
  const identifiers = fill(["EMAIL", "LOGIN_IDENTIFIER", "USERNAME"]);
  const passwords = fill(["PASSWORD"]);
  const identifierCountValid = flow === "LOGIN" ? identifiers.length === 1 : identifiers.length >= 1 && identifiers.length <= 2;
  return identifierCountValid && passwords.length === 1 && submits.length === 1;
}

function candidateSemanticAction(action: unknown, flow: VNextCandidateFlowName) {
  if (!isRecord(action) || !VNEXT_CANDIDATE_TOOLS.includes(action.tool) || !VNEXT_CANDIDATE_INTENTS.includes(action.derivedIntent) || !(action.valueRef === null || VNEXT_CANDIDATE_VALUE_REFS.includes(action.valueRef)) || !safeRef(action.evidenceReferenceId) || typeof action.semanticFamily !== "string" || !action.semanticFamily || action.semanticFamily.length > 160) return false;
  if (action.tool === "NAVIGATE") return action.derivedIntent === "NAVIGATION" && action.valueRef === null;
  if (action.tool === "FILL") return action.derivedIntent === "NON_MUTATING_CONTROL" && action.valueRef !== null;
  if (["CHECK", "SELECT_OPTION"].includes(action.tool)) return action.derivedIntent === "NON_MUTATING_CONTROL" && action.valueRef === null;
  if (action.tool !== "CLICK" || action.valueRef !== null) return false;
  const expected = flow === "REGISTRATION" ? "REGISTRATION_SUBMIT" : flow === "LOGIN" ? "LOGIN_SUBMIT" : "PLACEMENT_WRITE";
  return action.derivedIntent === "NON_MUTATING_CONTROL" || action.derivedIntent === expected;
}

function sameHost(value: string, domainValue: string) { try { const url = new URL(value); return url.protocol === "https:" && !url.username && !url.password && url.hostname.toLowerCase() === domainValue; } catch { return false; } }
function parseExecutor(input: unknown, exactDomain: string): VNextAdapterCandidateDraftContract["executor"] | null {
  if (!isRecord(input)) return null;
  if (input.kind === "SEMANTIC_BROWSER" && Object.keys(input).length === 1) return { kind: "SEMANTIC_BROWSER" };
  const contract = input.kind === "TYPED_API" ? parseVNextTypedApiContract(input.contract) : null;
  return contract && contract.exactDomain === exactDomain && safeRef(input.evidenceReferenceId) ? { kind: "TYPED_API", evidenceReferenceId: input.evidenceReferenceId, contract } : null;
}
function entrypointAllowed(value: string, exactDomain: string, executor: VNextAdapterCandidateDraftContract["executor"]) {
  if (executor.kind === "SEMANTIC_BROWSER") return sameHost(value, exactDomain);
  try { const url = new URL(value); return url.origin === executor.contract.apiOrigin && [executor.contract.operations.registration.path, executor.contract.operations.placement.path].includes(url.pathname) && !url.search && !url.hash; } catch { return false; }
}
function isRecord(value: unknown): value is Record<string, any> { return Boolean(value) && typeof value === "object" && !Array.isArray(value); }
function safeRef(value: unknown): value is string { return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9:._/-]{0,255}$/u.test(value); }
function domain(value: unknown): value is string { return typeof value === "string" && /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/u.test(value); }
function hash(value: unknown): value is string { return typeof value === "string" && /^(?:sha256:)?[a-f0-9]{64}$/u.test(value); }
function digest(value: unknown) { return createHash("sha256").update(stableSerialize(value)).digest("hex"); }
