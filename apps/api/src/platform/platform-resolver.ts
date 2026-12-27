import { Injectable } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { AdapterStatus, AdapterType, type Prisma } from "@prisma/client";
import { normalizeDomain } from "@veriflow/shared";
import { PrismaService } from "../prisma/prisma.service";
import { PlatformFlagsService } from "./platform-flags";
import { SiteContractSchema, loginFlowActions, type AdapterAction, type Assertion, type InteractionFingerprint, type SiteContract } from "./platform-domain";
import { parseVNextSemanticAdapter, vNextAdapterApprovalState, type VNextAdapterApprovalProjection } from "./platform-vnext-semantic-adapter";
import { semanticRegistrationMailboxRequired } from "./platform-provider-cost";
import { parseVNextAdapterCandidateDraft } from "./platform-vnext-adapter-candidate-contract";
import { VNEXT_LOGIN_PROOF_APPROVAL_STAGE, VNEXT_LOGIN_PROOF_ROUTE_REASON, validLoginProofApproval } from "./platform-vnext-login-proof-adapter";

export interface AdapterResolution { strategy: "exact_match" | "family_match" | "no_safe_match" | "human_required"; adapterId?: string; adapterVersionId?: string; familyId?: string; confidence: number; reasons: string[]; rejectedCandidates: Array<{ adapterId: string; confidence: number; reasons: string[] }> }
export interface AdapterResolutionInput { domain: string; fingerprint: InteractionFingerprint; automationAllowed: boolean | null; humanGates: string[] }
export interface AdapterResolver { resolve(input: AdapterResolutionInput): Promise<AdapterResolution> }
export interface AdapterResolverWeights { paths: number; formSignature: number; auth: number; placement: number; publication: number; markers: number; framework: number; network: number; highThreshold: number }
export type ExactAdapterEligibilityClass = "EXECUTABLE" | "PARTIAL" | "PUBLIC_VERIFICATION_ONLY" | "INVALID" | "UNKNOWN";
export type ConveyorExecutionRoute = {
  route: "KNOWN" | "UNKNOWN" | "REJECTED";
  reasonCode: string;
  adapterEligibilityClass: ExactAdapterEligibilityClass;
  adapterVersionId?: string;
  executorKind: "PRODUCTION_FULL_FLOW_BRIDGE" | "BOUNDED_ADAPTIVE_AGENT" | "NONE";
  approvalId?: string;
  runId?: string;
  candidateId?: string;
  candidateRef?: string;
  candidateHash?: string;
  accountRouteKind?: "ACCOUNTLESS" | "EXISTING_CREDENTIAL" | "FRESH_REGISTRATION";
  semanticExecutorKind?: "SEMANTIC_BROWSER" | "TYPED_API";
  mailboxRequired?: boolean | null;
};
type ExactBindingCandidate = {
  domain: string;
  adapterId: string;
  adapterVersionId: string | null;
  adapter: { type: string; status: string };
  adapterVersion: { id: string; contract: unknown; vnextApproval?: VNextAdapterApprovalProjection | null } | null;
};

const RUNTIME_ACTIONS = new Set<AdapterAction["type"]>(["goto", "click", "fill", "waitFor", "extract", "assert", "screenshot"]);
const RUNTIME_ASSERTIONS = new Set<Assertion["kind"]>(["url", "visible", "text", "url_matches", "visible_text", "element_visible", "element_absent"]);

function validateExactFullFlowContract(contract: SiteContract): string[] {
  const errors: string[] = [];
  if (contract.adapterType !== "exact") errors.push("production_full_flow_requires_exact_adapter");
  if (!contract.capabilities.some((item) => item === "edit_profile" || item === "submit_listing")) errors.push("production_full_flow_placement_capability_missing");
  if (!contract.capabilities.includes("verify_public_page")) errors.push("production_full_flow_public_verification_capability_missing");
  if (!contract.entrypoints.placement || !contract.flows.placement) errors.push("production_full_flow_placement_flow_missing");
  if (!contract.flows.publicVerification?.actions.some((action) => action.type === "goto" && action.valueFrom === "candidatePublicUrl")) errors.push("production_full_flow_public_candidate_navigation_missing");
  if (!contract.successAssertions.placement.length) errors.push("production_full_flow_placement_assertions_missing");
  const absentText = contract.successAssertions.publicPage
    .filter((item) => item.kind === "element_absent")
    .map((item) => `${item.value} ${JSON.stringify(item.target ?? {})}`.toLowerCase())
    .join(" ");
  if (!contract.successAssertions.publicPage.length || !["login", "dashboard", "preview", "pending"].every((marker) => absentText.includes(marker))) errors.push("production_full_flow_public_assertions_missing");
  return errors;
}

/** One conservative compatibility contract for the current deterministic
 * clean-login + ProductionFullFlowBridge runtime. Operator approval is checked
 * separately because contract compatibility alone never grants routability. */
export function classifyExactAdapterVersion(binding: ExactBindingCandidate): { classification: ExactAdapterEligibilityClass; reasons: string[]; contract?: SiteContract } {
  if (!binding.adapterVersion || !binding.adapterVersionId) return { classification: "INVALID", reasons: ["exact_binding_version_missing"] };
  if (binding.adapter.type !== "exact" || !["canary", "production"].includes(binding.adapter.status)) return { classification: "INVALID", reasons: ["exact_adapter_not_published"] };
  if (binding.adapterVersion.id !== binding.adapterVersionId) return { classification: "INVALID", reasons: ["exact_binding_version_mismatch"] };
  const replay = parseVNextSemanticAdapter(binding.adapterVersion.contract);
  if (replay) return replay.exactDomain === binding.domain
    ? { classification: "EXECUTABLE", reasons: ["vnext_semantic_replay_contract_compatible"] }
    : { classification: "INVALID", reasons: ["exact_contract_domain_or_type_mismatch"] };
  const parsed = SiteContractSchema.safeParse(binding.adapterVersion.contract);
  if (!parsed.success) return { classification: "INVALID", reasons: ["site_contract_schema_invalid"] };
  const contract = parsed.data;
  if (contract.domain !== binding.domain || contract.adapterType !== "exact") return { classification: "INVALID", reasons: ["exact_contract_domain_or_type_mismatch"], contract };
  const executableFlows = Object.entries(contract.flows).filter(([, flow]) => Boolean(flow?.actions.length));
  if (executableFlows.length === 1 && executableFlows[0]?.[0] === "publicVerification") return { classification: "PUBLIC_VERIFICATION_ONLY", reasons: ["public_verification_replay_is_not_a_full_executor"], contract };
  const actionErrors = [...executableFlows.flatMap(([, flow]) => flow!.actions), ...loginFlowActionsIfPresent(contract)].flatMap(actionCompatibilityErrors);
  const assertionErrors = allAssertions(contract).flatMap(assertionCompatibilityErrors);
  const bridgeErrors = validateExactFullFlowContract(contract);
  const loginErrors = !contract.loginFlow ? ["production_clean_login_flow_missing"] : contract.loginFlow.successAssertions.length ? [] : ["production_clean_login_assertions_missing"];
  const errors = [...new Set([...actionErrors, ...assertionErrors, ...bridgeErrors, ...loginErrors, ...opaqueReferenceErrors(contract)])];
  return errors.length ? { classification: "PARTIAL", reasons: errors, contract } : { classification: "EXECUTABLE", reasons: ["production_clean_login_and_full_flow_contract_compatible"], contract };
}

export function adapterResolverWeights(config?: Pick<ConfigService, "get">): AdapterResolverWeights {
  const number = (name: string, fallback: number) => { const value = Number(config?.get<string>(name, String(fallback)) ?? fallback); return Number.isFinite(value) && value >= 0 ? value : fallback; };
  return { paths: number("PLATFORM_RESOLVER_PATH_WEIGHT", .2), formSignature: number("PLATFORM_RESOLVER_FORM_WEIGHT", .25), auth: number("PLATFORM_RESOLVER_AUTH_WEIGHT", .15), placement: number("PLATFORM_RESOLVER_PLACEMENT_WEIGHT", .15), publication: number("PLATFORM_RESOLVER_PUBLICATION_WEIGHT", .05), markers: number("PLATFORM_RESOLVER_MARKER_WEIGHT", .08), framework: number("PLATFORM_RESOLVER_FRAMEWORK_WEIGHT", .07), network: number("PLATFORM_RESOLVER_NETWORK_WEIGHT", .05), highThreshold: number("PLATFORM_RESOLVER_HIGH_THRESHOLD", .75) };
}

export function scoreFingerprint(left: InteractionFingerprint, right: InteractionFingerprint, weights: AdapterResolverWeights) {
  const path = jaccard(Object.values(left.detectedPaths).filter(Boolean), Object.values(right.detectedPaths).filter(Boolean));
  const match = (a: string, b: string) => a === b ? 1 : 0;
  return weights.paths * path + weights.formSignature * jaccard(left.formSignature, right.formSignature) + weights.auth * match(left.registrationKind, right.registrationKind) + weights.placement * match(left.placementKind, right.placementKind) + weights.publication * match(left.publicationKind, right.publicationKind) + weights.markers * jaccard(left.authMarkers, right.authMarkers) + weights.framework * jaccard(left.frameworkHints, right.frameworkHints) + weights.network * jaccard(left.networkHints, right.networkHints);
}

function jaccard(left: Array<string | undefined>, right: Array<string | undefined>) { const a = new Set(left.filter((x): x is string => Boolean(x))); const b = new Set(right.filter((x): x is string => Boolean(x))); if (!a.size && !b.size) return 1; const union = new Set([...a, ...b]); return [...a].filter((item) => b.has(item)).length / union.size; }

@Injectable()
export class AdapterResolverService implements AdapterResolver {
  constructor(private readonly prisma: PrismaService, private readonly flags: PlatformFlagsService, private readonly config: ConfigService) {}
  async resolve(input: AdapterResolutionInput): Promise<AdapterResolution> {
    this.flags.assertPipelineEnabled();
    if (!this.flags.enabled("NEW_ADAPTER_RESOLVER")) throw new Error("Adapter resolver is disabled");
    const domain = normalizeDomain(input.domain);
    const exact = await this.prisma.adapterPlatformBinding.findMany({ where: { domain, adapter: { type: AdapterType.exact, status: { in: [AdapterStatus.production, AdapterStatus.canary] } } }, include: { adapter: true, adapterVersion: { include: { vnextApproval: true } } } });
    const binding = exact.find((item) => classifyExactAdapterVersion(item).classification === "EXECUTABLE" && ["approved", "not_vnext"].includes(vNextAdapterApprovalState(item.adapterVersion?.contract, item.adapterVersion?.vnextApproval)));
    if (binding?.adapterVersion) return { strategy: "exact_match", adapterId: binding.adapterId, adapterVersionId: binding.adapterVersion.id, familyId: binding.adapter.familyId ?? undefined, confidence: 1, reasons: ["Canonical domain has an executable approved exact binding"], rejectedCandidates: [] };
    const candidates = await this.prisma.adapter.findMany({ where: { type: AdapterType.family, status: { in: [AdapterStatus.production, AdapterStatus.canary] } }, include: { versions: { orderBy: { version: "desc" }, take: 1 } } });
    const weights = adapterResolverWeights(this.config);
    const scored = candidates.flatMap((adapter) => adapter.versions.map((version) => ({ adapter, version, confidence: scoreFingerprint(input.fingerprint, version.fingerprint as unknown as InteractionFingerprint, weights) }))).sort((a, b) => b.confidence - a.confidence);
    const best = scored[0]; const rejectedCandidates = scored.slice(1, 6).map((item) => ({ adapterId: item.adapter.id, confidence: item.confidence, reasons: ["Lower deterministic fingerprint score"] }));
    if (!best || best.confidence < weights.highThreshold) return { strategy: "no_safe_match", confidence: best?.confidence ?? 0, reasons: ["No family adapter meets the configured high-confidence threshold"], rejectedCandidates: best ? [{ adapterId: best.adapter.id, confidence: best.confidence, reasons: ["Below threshold"] }, ...rejectedCandidates] : rejectedCandidates };
    return { strategy: "family_match", adapterId: best.adapter.id, adapterVersionId: best.version.id, familyId: best.adapter.familyId ?? undefined, confidence: best.confidence, reasons: ["Compatible family adapter passed deterministic weighted score"], rejectedCandidates };
  }

  /** Read-only route selection. It performs no credential/mailbox allocation,
   * provider call or browser action. VNext replay remains fenced by the
   * conveyor's per-intent mutation authority; legacy contracts keep their
   * explicit bridge approval requirement. */
  async resolveConveyorRoute(input: { domain: string; siteId: string; entityId: string; automationAllowed: boolean | null; humanGates: string[]; existingAccountReady?: boolean; existingCredentialAccessKind?: "SEMANTIC_BROWSER_LOGIN" | "TYPED_API_TOKEN"; loginProofCredentialId?: string }): Promise<ConveyorExecutionRoute> {
    const domain = normalizeDomain(input.domain);
    const bindings = await this.prisma.adapterPlatformBinding.findMany({ where: { domain, adapter: { type: AdapterType.exact, status: { in: [AdapterStatus.production, AdapterStatus.canary] } } }, include: { adapter: true, adapterVersion: { include: { vnextApproval: true } } }, orderBy: { confidence: "desc" } });
    const classified = bindings.map((binding) => ({ binding, eligibility: classifyExactAdapterVersion(binding), approvalState: vNextAdapterApprovalState(binding.adapterVersion?.contract, binding.adapterVersion?.vnextApproval) }));
    const executable = classified.filter((item) => item.eligibility.classification === "EXECUTABLE" && item.binding.adapterVersion && ["approved", "not_vnext"].includes(item.approvalState));
    const replayReady = executable.find((item) => {
      const replay = parseVNextSemanticAdapter(item.binding.adapterVersion!.contract);
      return replay && (replay.accountRoute === "ACCOUNTLESS" || (input.existingAccountReady
        ? replay.executor.kind === "TYPED_API"
          ? input.existingCredentialAccessKind === "TYPED_API_TOKEN"
          : input.existingCredentialAccessKind !== "TYPED_API_TOKEN" && Boolean(replay.entrypoints.login)
        : Boolean(replay.entrypoints.register)));
    });
    if (replayReady?.binding.adapterVersion) {
      const replay = parseVNextSemanticAdapter(replayReady.binding.adapterVersion.contract)!;
      return {
        route: "KNOWN", reasonCode: "VNEXT_SEMANTIC_ADAPTER_READY", adapterEligibilityClass: "EXECUTABLE",
        adapterVersionId: replayReady.binding.adapterVersion.id, executorKind: "BOUNDED_ADAPTIVE_AGENT",
        accountRouteKind: replay.accountRoute === "ACCOUNTLESS" ? "ACCOUNTLESS" : input.existingAccountReady ? "EXISTING_CREDENTIAL" : "FRESH_REGISTRATION",
        semanticExecutorKind: replay.executor.kind,
        mailboxRequired: replay.accountRoute === "ACCOUNT_REQUIRED" && !input.existingAccountReady
          ? semanticRegistrationMailboxRequired(replay)
          : false,
      };
    }
    // Root1780: only an EXISTING_ACCOUNT_LOGIN_PROOF caller passes its bound credential. Every other caller never
    // resolves a LOGIN_PROOF_ONLY approval (default deny); an ordinary approved route above keeps precedence.
    if (input.loginProofCredentialId && input.existingAccountReady && input.existingCredentialAccessKind !== "TYPED_API_TOKEN") {
      const proofRoute = await this.loginProofRoute(domain, input.siteId, input.loginProofCredentialId);
      if (proofRoute) return proofRoute;
    }
    const legacy = executable.find((item) => !parseVNextSemanticAdapter(item.binding.adapterVersion!.contract));
    if (legacy?.binding.adapterVersion) {
      const releaseSha = this.config.get<string>("VERIFLOW_BUILD_SHA", "")?.trim() ?? "";
      const approval = /^[0-9a-f]{40}$/u.test(releaseSha) ? await this.prisma.productionFullFlowApproval.findFirst({
        where: { siteId: input.siteId, entityId: input.entityId, adapterVersionId: legacy.binding.adapterVersion.id, status: "APPROVED_NOT_STARTED", consumedAt: null, oneShot: true, expiresAt: { gt: new Date() }, releaseSha, run: { status: "CLEAN_LOGIN_OK" } },
        select: { id: true, runId: true }, orderBy: { approvedAt: "desc" }
      }) : null;
      if (approval) return { route: "KNOWN", reasonCode: "EXACT_EXECUTABLE_ADAPTER_READY", adapterEligibilityClass: "EXECUTABLE", adapterVersionId: legacy.binding.adapterVersion.id, executorKind: "BOUNDED_ADAPTIVE_AGENT", approvalId: approval.id, runId: approval.runId };
    }
    const unapprovedVNext = classified.find((item) => item.eligibility.classification === "EXECUTABLE" && ["missing", "revoked", "mismatched"].includes(item.approvalState));
    if (unapprovedVNext) return {
      route: "UNKNOWN",
      reasonCode: unapprovedVNext.approvalState === "revoked" ? "VNEXT_ADAPTER_OPERATOR_APPROVAL_REVOKED"
        : unapprovedVNext.approvalState === "mismatched" ? "VNEXT_ADAPTER_OPERATOR_APPROVAL_MISMATCH"
          : "VNEXT_ADAPTER_OPERATOR_APPROVAL_MISSING",
      adapterEligibilityClass: "PARTIAL",
      adapterVersionId: unapprovedVNext.binding.adapterVersion?.id,
      executorKind: "BOUNDED_ADAPTIVE_AGENT",
    };
    const candidateRepository = (this.prisma as PrismaService & { vNextAdapterCandidateDraft?: PrismaService["vNextAdapterCandidateDraft"] }).vNextAdapterCandidateDraft;
    const candidate = candidateRepository ? await candidateRepository.findFirst({
      where: { siteId: input.siteId, status: "CANARY_ELIGIBLE" },
      orderBy: { createdAt: "desc" },
      select: { id: true, candidateRef: true, contract: true },
    }) : null;
    const candidateContract = parseCandidate(candidate?.contract);
    if (candidate && candidateContract && candidateContract.exactDomain === domain
      && (candidateContract.accountRoute === "ACCOUNTLESS" || input.existingAccountReady || Boolean(candidateContract.entrypoints.register))) {
      return {
        route: "UNKNOWN",
        reasonCode: "VNEXT_CANDIDATE_READY",
        adapterEligibilityClass: "PARTIAL",
        executorKind: "BOUNDED_ADAPTIVE_AGENT",
        candidateId: candidate.id,
        candidateRef: candidateContract.candidateRef,
        candidateHash: candidateContract.candidateHash,
        accountRouteKind: candidateContract.accountRoute === "ACCOUNTLESS"
          ? "ACCOUNTLESS"
          : input.existingAccountReady ? "EXISTING_CREDENTIAL" : "FRESH_REGISTRATION",
        semanticExecutorKind: candidateContract.executor.kind,
        mailboxRequired: candidateContract.accountRoute === "ACCOUNT_REQUIRED" && !input.existingAccountReady
          ? candidateRegistrationMailboxRequired(candidateContract)
          : false,
      };
    }
    const missingAccountRoute = executable.find((item) => parseVNextSemanticAdapter(item.binding.adapterVersion!.contract));
    if (missingAccountRoute?.binding.adapterVersion) return { route: "UNKNOWN", reasonCode: "VNEXT_ADAPTER_ACCOUNT_ROUTE_MISSING", adapterEligibilityClass: "PARTIAL", adapterVersionId: missingAccountRoute.binding.adapterVersion.id, executorKind: "BOUNDED_ADAPTIVE_AGENT" };
    const firstExecutable = executable[0];
    const adapterEligibilityClass = firstExecutable ? "EXECUTABLE" : classified[0]?.eligibility.classification ?? "UNKNOWN";
    return {
      route: "UNKNOWN",
      reasonCode: firstExecutable ? "KNOWN_RUNTIME_PREREQUISITES_MISSING_ADAPTIVE_FALLBACK" : classified.length ? "EXACT_ADAPTER_NOT_EXECUTABLE" : "NO_EXACT_ADAPTER",
      adapterEligibilityClass,
      adapterVersionId: firstExecutable?.binding.adapterVersion?.id,
      executorKind: "BOUNDED_ADAPTIVE_AGENT"
    };
  }

  /** The one unconsumed LOGIN_PROOF_ONLY approval of this exact site and credential, or null. Read-only. */
  private async loginProofRoute(domain: string, siteId: string, credentialId: string): Promise<ConveyorExecutionRoute | null> {
    const now = new Date();
    const approvals = await this.prisma.productionCleanLoginApproval.findMany({
      where: { siteId, siteAccountCredentialId: credentialId, allowedStage: VNEXT_LOGIN_PROOF_APPROVAL_STAGE, status: "APPROVED_NOT_STARTED", consumedAt: null, revokedAt: null, expiresAt: { gt: now } },
      include: { adapter: true, adapterVersion: true },
      take: 2,
    });
    if (approvals.length !== 1) return null;
    const approval = approvals[0]!;
    const contract = validLoginProofApproval({ approval, adapter: approval.adapter, version: approval.adapterVersion, siteId, domain, credentialId, now, phase: "READY" });
    if (!contract) return null;
    return {
      route: "KNOWN", reasonCode: VNEXT_LOGIN_PROOF_ROUTE_REASON, adapterEligibilityClass: "EXECUTABLE",
      adapterVersionId: approval.adapterVersionId, executorKind: "BOUNDED_ADAPTIVE_AGENT", approvalId: approval.id,
      accountRouteKind: "EXISTING_CREDENTIAL", semanticExecutorKind: "SEMANTIC_BROWSER", mailboxRequired: false,
    };
  }

  /** Read-only availability proof performed only after SiteIntelligence has
   * admitted the domain. Allocation remains owned by RegistrationTool. */
  async registrationResourceAvailable(siteId: string) {
    const existing = await this.prisma.siteAccountCredential.findFirst({ where: { siteId, status: { in: ["allocated", "submitted"] }, emailAccount: { status: { in: ["available", "reserved", "used"] }, secretRef: { not: null } } }, select: { id: true } });
    if (existing) return true;
    const now = new Date();
    return Boolean(await this.prisma.emailAccount.findFirst({ where: { status: "available", secretRef: { not: null }, siteAccounts: { none: { siteId } }, resourceLeases: { none: { status: "active", releasedAt: null, expiresAt: { gt: now } } }, registrationMailboxLeases: { none: { status: "active", expiresAt: { gt: now } } } }, select: { id: true } }));
  }

  async auditExactBindings() {
    const bindings = await this.prisma.adapterPlatformBinding.findMany({ where: { adapter: { type: AdapterType.exact } }, include: { adapter: true, adapterVersion: { include: { vnextApproval: true } } }, orderBy: [{ domain: "asc" }, { confidence: "desc" }] });
    const entries = bindings.map((binding) => {
      const result = classifyExactAdapterVersion(binding);
      const approvalState = vNextAdapterApprovalState(binding.adapterVersion?.contract, binding.adapterVersion?.vnextApproval);
      return ["missing", "revoked", "mismatched"].includes(approvalState) && result.classification === "EXECUTABLE"
        ? { domain: binding.domain, adapterVersionId: binding.adapterVersionId, classification: "PARTIAL" as const, reasons: [approvalState === "revoked" ? "vnext_adapter_operator_approval_revoked" : approvalState === "mismatched" ? "vnext_adapter_operator_approval_mismatch" : "vnext_adapter_operator_approval_missing"] }
        : { domain: binding.domain, adapterVersionId: binding.adapterVersionId, classification: result.classification, reasons: result.reasons };
    });
    const counts = Object.fromEntries((["EXECUTABLE", "PARTIAL", "PUBLIC_VERIFICATION_ONLY", "INVALID", "UNKNOWN"] as const).map((classification) => [classification, entries.filter((entry) => entry.classification === classification).length]));
    return { audited: entries.length, counts, entries };
  }
}
/** Candidate actions are commands: an explicit EMAIL fill needs a mailbox, even alongside USERNAME.
 * KNOWN replay keeps the shared helper's existing conservative mixed-identifier semantics. */
function candidateRegistrationMailboxRequired(input: Parameters<typeof semanticRegistrationMailboxRequired>[0]) {
  if (input.executor?.kind === "TYPED_API") return false;
  if (input.routes.REGISTRATION?.some((action) => action.tool === "FILL" && action.valueRef === "EMAIL")) return true;
  return semanticRegistrationMailboxRequired(input);
}

function parseCandidate(input: unknown) {
  // Importing this parser lazily keeps the resolver's public interface stable
  // while allowing a validated candidate to become the first executable route.
  return parseVNextAdapterCandidateDraft(input);
}
function rejected(strategy: "human_required", reason: string): AdapterResolution { return { strategy, confidence: 0, reasons: [reason], rejectedCandidates: [] }; }
function loginFlowActionsIfPresent(contract: SiteContract) { return contract.loginFlow ? loginFlowActions(contract.loginFlow).actions : []; }
function actionCompatibilityErrors(action: AdapterAction) { return RUNTIME_ACTIONS.has(action.type) ? [] : [`unsupported_dsl_action:${action.type}`]; }
function assertionCompatibilityErrors(assertion: Assertion) { return RUNTIME_ASSERTIONS.has(assertion.kind) ? [] : [`unsupported_dsl_assertion:${assertion.kind}`]; }
function allAssertions(contract: SiteContract) { return [...contract.successAssertions.registration, ...contract.successAssertions.login, ...contract.successAssertions.placement, ...contract.successAssertions.publicPage, ...(contract.loginFlow?.successAssertions ?? []), ...Object.values(contract.flows).flatMap((flow) => flow?.actions.flatMap((action) => action.type === "assert" || action.type === "waitFor" ? [action.assertion] : []) ?? [])]; }
function opaqueReferenceErrors(contract: SiteContract) {
  const allowedPlacementRefs = new Set(["displayName", "website", "description", "slug"]);
  return (contract.flows.placement?.actions ?? []).flatMap((action) => action.type === "fill" && !allowedPlacementRefs.has(action.valueFrom) ? [`production_full_flow_value_ref_unresolvable:${action.valueFrom}`] : action.type === "goto" && action.valueFrom ? [`production_full_flow_value_ref_unresolvable:${action.valueFrom}`] : []);
}
