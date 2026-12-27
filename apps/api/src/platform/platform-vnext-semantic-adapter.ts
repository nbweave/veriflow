import { createHash } from "node:crypto";
import {
  EMAIL_VERIFICATION_SHAPES,
  type EmailVerificationShape,
  isPlanActionRelevant,
  labelOperatedCheck,
  inspectCurrentRegistrationCapability,
  registrationSubmitPending,
  normalizeDomain,
  validateTypedExecutionPlan,
  type PlanPostcondition,
  type PlanPrecondition,
  type StructuredPageState,
  type TaskNode,
  type TypedExecutionPlan,
  parseVNextTypedApiContract,
  type VNextTypedApiContract,
} from "@veriflow/shared";

export type VNextReplayPlanType = "GOAL" | "REGISTRATION" | "LOGIN" | "PLACEMENT" | "REPAIR";

export type VNextSemanticAction = Readonly<{
  tool: StructuredPageState["actions"][number]["tool"];
  derivedIntent: StructuredPageState["actions"][number]["derivedIntent"];
  valueRef: StructuredPageState["actions"][number]["valueRef"];
  semanticFamily: string;
}>;

/** What an approved adapter may do about mailbox verification (served build, read compatibility). `declared` is the
 * certifying candidate's exact consent and only a ceiling; `proven` is what its certifying run actually settled. This
 * build never compiles the field; it reads it on rows the served build wrote, where it is covered by contractHash. */
export type VNextAdapterEmailVerification = Readonly<{ declared: readonly EmailVerificationShape[]; proven: readonly EmailVerificationShape[] }>;

export type VNextSemanticAdapterContract = Readonly<{
  schemaVersion: "vnext-semantic-adapter/v1";
  exactDomain: string;
  accountRoute: "ACCOUNTLESS" | "ACCOUNT_REQUIRED";
  executor: Readonly<{ kind: "SEMANTIC_BROWSER" } | { kind: "TYPED_API"; contract: VNextTypedApiContract }>;
  candidateRef: string;
  sourceCandidateRef?: string;
  publicEvidenceId: string;
  entrypoints: Readonly<Partial<Record<"register" | "login" | "placement", string>>>;
  routes: Readonly<Partial<Record<VNextReplayPlanType, readonly VNextSemanticAction[]>>>;
  /** Present only on a stored contract that carries it (written by the served build). Absence never grants. */
  emailVerification?: VNextAdapterEmailVerification;
  contractHash: string;
}>;

/** Pre-live candidates share the semantic replay language but intentionally
 * have no publicEvidenceId or executable AdapterVersion identity.  The
 * immutable candidate-draft validation validates this object before it reaches the
 * planner; this type only lets the existing deterministic planner consume the
 * already validated route without creating a second executor. */
export type VNextCandidateSemanticRouteContract = Readonly<{
  exactDomain: string;
  candidateRef: string;
  candidateHash: string;
  planningMode?: "STAGED";
  accountRoute: "ACCOUNTLESS" | "ACCOUNT_REQUIRED";
  executor?: VNextSemanticAdapterContract["executor"];
  entrypoints: Readonly<Partial<Record<"register" | "login" | "placement", string>>>;
  routes: Readonly<Partial<Record<VNextReplayPlanType, readonly VNextSemanticAction[]>>>;
}>;

export type VNextAdapterApprovalProjection = Readonly<{
  revokedAt: Date | null;
  contractHash: string;
  candidateRef: string;
  publicEvidenceId: string;
  domain: string;
}>;

type RecordedPlan = Readonly<{
  sourceState: StructuredPageState;
  planned: Readonly<{ plan: TypedExecutionPlan }>;
}>;

export function compileVNextSemanticAdapter(input: Readonly<{
  domain: string;
  candidateRef: string;
  sourceCandidateRef?: string;
  publicEvidenceId: string;
  accountRoute?: "ACCOUNTLESS" | "ACCOUNT_REQUIRED";
  executor?: VNextSemanticAdapterContract["executor"];
  plans: readonly RecordedPlan[];
  seed?: Readonly<{
    entrypoints: VNextSemanticAdapterContract["entrypoints"];
    routes: VNextSemanticAdapterContract["routes"];
  }>;
}>): VNextSemanticAdapterContract {
  const exactDomain = normalizeDomain(input.domain);
  if (!exactDomain || !boundedRef(input.candidateRef) || !boundedRef(input.publicEvidenceId) || !input.plans.length) throw new Error("VNEXT_ADAPTER_SOURCE_INVALID");
  const routes: Partial<Record<VNextReplayPlanType, VNextSemanticAction[]>> = Object.fromEntries(
    Object.entries(input.seed?.routes ?? {}).map(([planType, route]) => [
      planType,
      route?.map((action) => ({
        tool: action.tool,
        derivedIntent: action.derivedIntent,
        valueRef: action.valueRef,
        semanticFamily: action.semanticFamily,
      })) ?? [],
    ]),
  );
  const entrypoints: Partial<Record<"register" | "login" | "placement", string>> = { ...input.seed?.entrypoints };
  const observedByType: Partial<Record<VNextReplayPlanType, VNextSemanticAction[]>> = {};
  const executor = input.executor ?? { kind: "SEMANTIC_BROWSER" as const };
  let pendingFillStages = 0;
  let strictRegistrationPlans = 0;
  if (!validExecutor(executor, exactDomain)) throw new Error("VNEXT_ADAPTER_EXECUTOR_INVALID");
  for (const record of input.plans) {
    if (record.sourceState.site.canonicalHost !== exactDomain) throw new Error("VNEXT_ADAPTER_DOMAIN_MISMATCH");
    const plan = validateTypedExecutionPlan(record.planned.plan, record.sourceState);
    // The fill stage of a pending-submit registration has no submit to check against the strict capability; the full
    // registration plan recorded after re-observation (submit enabled) still is.
    const pendingFillStage = plan.planType === "REGISTRATION"
      && plan.exits.every((exit) => exit.outcome === "REPLAN")
      && plan.nodes.length > 0
      && plan.nodes.every((node) => node.kind === "BROWSER_ACTION"
        && ["FILL", "CHECK", "SELECT_OPTION"].includes(record.sourceState.actions.find((candidate) => candidate.actionId === node.actionId)?.tool ?? ""))
      && registrationSubmitPending(record.sourceState);
    if (pendingFillStage && executor.kind === "SEMANTIC_BROWSER") pendingFillStages += 1;
    if (plan.planType === "REGISTRATION" && executor.kind === "SEMANTIC_BROWSER" && !pendingFillStage) {
      strictRegistrationPlans += 1;
      const capability = inspectCurrentRegistrationCapability(record.sourceState);
      if (!capability.ready) throw new Error(`VNEXT_ADAPTER_REGISTRATION_CAPABILITY_INVALID:${capability.code}`);
      const plannedActionIds = new Set(plan.nodes.flatMap((node) => node.kind === "BROWSER_ACTION" ? [node.actionId] : []));
      const requiredActionIds = [
        ...capability.contract.fillActionIds,
        ...capability.contract.checkActionIds,
        capability.contract.submitActionId,
      ];
      if (requiredActionIds.some((actionId) => !plannedActionIds.has(actionId))) {
        throw new Error("VNEXT_ADAPTER_REGISTRATION_CAPABILITY_INCOMPLETE");
      }
      const requiredActions = requiredActionIds.map((actionId) => record.sourceState.actions.find((action) => action.actionId === actionId));
      if (requiredActions.some((action) => !action)
        || new Set(requiredActions.map((action) => vNextSemanticActionAuthorityKey(action!))).size !== requiredActions.length) {
        throw new Error("VNEXT_ADAPTER_REGISTRATION_SEMANTIC_COLLISION");
      }
    }
    const observed = observedByType[plan.planType] ?? [];
    for (const node of plan.nodes) {
      if (node.kind !== "BROWSER_ACTION") continue;
      const action = record.sourceState.actions.find((candidate) => candidate.actionId === node.actionId);
      if (!action) throw new Error("VNEXT_ADAPTER_ACTION_MISSING");
      observed.push(semanticAction(action));
    }
    observedByType[plan.planType] = observed;
    const entrypoint = executor.kind === "TYPED_API"
      ? `${executor.contract.apiOrigin}${plan.planType === "REGISTRATION" ? executor.contract.operations.registration.path : executor.contract.operations.placement.path}`
      : new URL(record.sourceState.site.location.path, `https://${exactDomain}`).href;
    if (plan.planType === "REGISTRATION") entrypoints.register ??= entrypoint;
    if (plan.planType === "LOGIN") entrypoints.login ??= entrypoint;
    if (plan.planType === "PLACEMENT") entrypoints.placement ??= entrypoint;
  }
  // A fill stage is never registration evidence on its own: it is accepted only beside a full registration plan that
  // passed the strict capability check above.
  if (pendingFillStages > 0 && strictRegistrationPlans === 0) throw new Error("VNEXT_ADAPTER_REGISTRATION_FILL_STAGE_UNPAIRED");
  // Served 41413ee: every plan type's observed actions are merged into its seeded route once, after all plans were
  // checked. Without a seeded LOGIN_IDENTIFIER fill this is main's per-record exact-key dedupe, in the same order.
  for (const [planType, observed] of Object.entries(observedByType) as Array<[VNextReplayPlanType, VNextSemanticAction[]]>) {
    const route = mergeObservedRouteActions(routes[planType] ?? [], observed);
    if (route.length) routes[planType] = route;
  }
  const accountRoute = input.accountRoute ?? "ACCOUNT_REQUIRED";
  if (!entrypoints.placement || !routes.PLACEMENT?.length
    || executor.kind === "SEMANTIC_BROWSER" && accountRoute === "ACCOUNT_REQUIRED" && (!entrypoints.login || !routes.LOGIN?.length)
    || executor.kind === "SEMANTIC_BROWSER" && accountRoute === "ACCOUNTLESS" && (entrypoints.login || routes.LOGIN || entrypoints.register || routes.REGISTRATION)
    || executor.kind === "TYPED_API" && (accountRoute !== "ACCOUNT_REQUIRED" || !entrypoints.register || !routes.REGISTRATION?.length || entrypoints.login || routes.LOGIN)) throw new Error("VNEXT_ADAPTER_REQUIRED_ROUTE_MISSING");
  if (input.sourceCandidateRef !== undefined && !boundedRef(input.sourceCandidateRef)) throw new Error("VNEXT_ADAPTER_SOURCE_CANDIDATE_INVALID");
  const body = { schemaVersion: "vnext-semantic-adapter/v1" as const, exactDomain, accountRoute, executor, candidateRef: input.candidateRef, ...(input.sourceCandidateRef ? { sourceCandidateRef: input.sourceCandidateRef } : {}), publicEvidenceId: input.publicEvidenceId, entrypoints, routes };
  const compiled = { ...body, contractHash: `sha256:${digest(body)}` };
  const parsed = parseVNextSemanticAdapter(compiled);
  if (!parsed) throw new Error("VNEXT_ADAPTER_COMPILED_CONTRACT_INVALID");
  return parsed;
}

export function parseVNextSemanticAdapter(input: unknown): VNextSemanticAdapterContract | null {
  if (!record(input) || input.schemaVersion !== "vnext-semantic-adapter/v1") return null;
  const exactDomain = typeof input.exactDomain === "string" ? normalizeDomain(input.exactDomain) : "";
  if (!exactDomain || exactDomain !== input.exactDomain || !boundedRef(input.candidateRef) || !boundedRef(input.publicEvidenceId) || !record(input.entrypoints) || !record(input.routes)) return null;
  const sourceCandidateRef = input.sourceCandidateRef === undefined ? undefined : boundedRef(input.sourceCandidateRef) ? input.sourceCandidateRef : null;
  if (sourceCandidateRef === null) return null;
  const entrypoints: Partial<Record<"register" | "login" | "placement", string>> = {};
  const executor = input.executor === undefined ? { kind: "SEMANTIC_BROWSER" as const } : parseExecutor(input.executor, exactDomain);
  if (!executor) return null;
  for (const key of ["register", "login", "placement"] as const) {
    const value = input.entrypoints[key];
    if (value === undefined) continue;
    if (typeof value !== "string" || !entrypointAllowed(value, exactDomain, executor)) return null;
    entrypoints[key] = new URL(value).href;
  }
  const routes: Partial<Record<VNextReplayPlanType, VNextSemanticAction[]>> = {};
  for (const planType of ["GOAL", "REGISTRATION", "LOGIN", "PLACEMENT", "REPAIR"] as const) {
    const raw = input.routes[planType];
    if (raw === undefined) continue;
    if (!Array.isArray(raw) || !raw.length || raw.length > 64) return null;
    const parsed = raw.map(parseSemanticAction);
    if (parsed.some((item) => !item)) return null;
    routes[planType] = parsed as VNextSemanticAction[];
  }
  const accountRoute = input.accountRoute ?? "ACCOUNT_REQUIRED";
  if (!["ACCOUNTLESS", "ACCOUNT_REQUIRED"].includes(accountRoute) || !entrypoints.placement || !routes.PLACEMENT?.length || !completePlacementRoute(routes.PLACEMENT)) return null;
  if (executor.kind === "SEMANTIC_BROWSER" && accountRoute === "ACCOUNT_REQUIRED" && (!entrypoints.login || !routes.LOGIN?.length || !completeLoginRoute(routes.LOGIN) || Boolean(entrypoints.register) !== Boolean(routes.REGISTRATION?.length) || entrypoints.register && !completeRegistrationRoute(routes.REGISTRATION))) return null;
  if (executor.kind === "SEMANTIC_BROWSER" && accountRoute === "ACCOUNTLESS" && (entrypoints.login || routes.LOGIN || entrypoints.register || routes.REGISTRATION)) return null;
  if (executor.kind === "TYPED_API" && (accountRoute !== "ACCOUNT_REQUIRED" || !entrypoints.register || !typedRegistrationRoute(routes.REGISTRATION) || entrypoints.login || routes.LOGIN)) return null;
  const emailVerification = input.emailVerification === undefined ? undefined : parseAdapterEmailVerification(input.emailVerification, accountRoute, executor, routes.REGISTRATION);
  if (emailVerification === null) return null;
  // Read compatibility: present in the hashed body only when the stored contract carries it, so every contract without
  // the field (all of main's, and the served build's legacy rows) keeps its contractHash and its approval binding.
  const verificationBody = emailVerification ? { emailVerification } : {};
  const legacyBody = { schemaVersion: "vnext-semantic-adapter/v1" as const, exactDomain, candidateRef: input.candidateRef, ...(sourceCandidateRef ? { sourceCandidateRef } : {}), publicEvidenceId: input.publicEvidenceId, entrypoints, routes, ...verificationBody };
  const explicitBody = { schemaVersion: "vnext-semantic-adapter/v1" as const, exactDomain, accountRoute, executor, candidateRef: input.candidateRef, ...(sourceCandidateRef ? { sourceCandidateRef } : {}), publicEvidenceId: input.publicEvidenceId, entrypoints, routes, ...verificationBody };
  // A legacy contract's hash covers the body without accountRoute/executor, and this parser returns it with both as their
  // defaults. Its own output must re-parse unchanged (the KNOWN replay planner re-parses the parsed contract), so an
  // explicit pair EQUAL to the legacy defaults may also carry the legacy hash. Any other explicit value must be covered.
  const legacyDefaults = accountRoute === "ACCOUNT_REQUIRED" && executor.kind === "SEMANTIC_BROWSER";
  // The normalized explicit body is the default, whichever keys were present; only the normalized defaults may fall back to
  // the legacy hash. (Choosing the legacy body whenever ONE key was absent left a present non-default value unhashed.)
  const body = input.contractHash !== `sha256:${digest(explicitBody)}` && legacyDefaults ? legacyBody : explicitBody;
  const contractHash = `sha256:${digest(body)}`;
  return input.contractHash === contractHash ? deepFreeze({ ...body, accountRoute, executor, contractHash }) as VNextSemanticAdapterContract : null;
}

export function vNextAdapterApprovalState(
  contractInput: unknown,
  approval?: VNextAdapterApprovalProjection | null,
): "not_vnext" | "missing" | "revoked" | "mismatched" | "approved" {
  const contract = parseVNextSemanticAdapter(contractInput);
  if (!contract) return "not_vnext";
  if (!approval) return "missing";
  if (approval.revokedAt) return "revoked";
  return approval.domain === contract.exactDomain
    && approval.contractHash === contract.contractHash
    && approval.candidateRef === contract.candidateRef
    && approval.publicEvidenceId === contract.publicEvidenceId
    ? "approved"
    : "mismatched";
}

export function planVNextSemanticReplay(contractInput: unknown, state: StructuredPageState, planType: VNextReplayPlanType) {
  const contract = parseVNextSemanticAdapter(contractInput);
  if (!contract || contract.exactDomain !== state.site.canonicalHost) throw new Error("ADAPTER_REPLAY_CONTRACT_INVALID");
  return planSemanticRouteReplay(contract, contract.contractHash, state, planType, "ADAPTER_REPLAY");
}

export function planVNextCandidateSemanticReplay(contract: VNextCandidateSemanticRouteContract, state: StructuredPageState, planType: VNextReplayPlanType) {
  assertVNextCandidateSemanticReplayContract(contract, state);
  return planSemanticRouteReplay(contract, contract.candidateHash, state, planType, "CANDIDATE_REPLAY");
}

export function assertVNextCandidateSemanticReplayContract(contract: VNextCandidateSemanticRouteContract, state: StructuredPageState) {
  if (!contract || contract.exactDomain !== state.site.canonicalHost || !boundedRef(contract.candidateRef) || !/^sha256:[a-f0-9]{64}$/u.test(contract.candidateHash) || contract.planningMode !== undefined && contract.planningMode !== "STAGED" || !["ACCOUNTLESS", "ACCOUNT_REQUIRED"].includes(contract.accountRoute) || !validExecutor(contract.executor ?? { kind: "SEMANTIC_BROWSER" }, contract.exactDomain)) {
    throw new Error("CANDIDATE_REPLAY_CONTRACT_INVALID");
  }
}

function planSemanticRouteReplay(
  contract: Pick<VNextSemanticAdapterContract, "routes"> | VNextCandidateSemanticRouteContract,
  identityHash: string,
  state: StructuredPageState,
  planType: VNextReplayPlanType,
  errorPrefix: "ADAPTER_REPLAY" | "CANDIDATE_REPLAY",
) {
  const expected = contract.routes[planType] ?? [];
  if (!expected.length) throw new Error(`${errorPrefix}_ROUTE_MISSING`);
  const selected: StructuredPageState["actions"] = [];
  let unresolvedNamedChecks = 0;
  for (const signature of expected) {
    // A CHECK step that names its checkbox by label hash is resolved on its own terms: the named box is checked, is
    // already checked, or is not there; another box never stands in for it (resolveNamedCheck).
    if (namedCheckLabelHash(signature) !== null) {
      const resolved = resolveNamedCheck(signature, state, planType);
      if (resolved === "AMBIGUOUS") throw new Error(`${errorPrefix}_ACTION_AMBIGUOUS`);
      if (resolved === "UNMATCHED") unresolvedNamedChecks += 1;
      else if (resolved !== "SATISFIED" && !selected.some((action) => action.actionId === resolved.actionId)) selected.push(resolved);
      continue;
    }
    const exact = state.actions.filter((action) => semanticActionKey(action) === semanticActionKey(signature) && isPlanActionRelevant(action, state, planType));
    // A checkbox operated through its label is matched only by a step that names it (above), never by this fallback.
    const fallback = exact.length ? exact : state.actions.filter((action) => vNextSemanticActionAuthorityMatches(signature, action) && isPlanActionRelevant(action, state, planType)
      && !labelOperatedCheck(state, action));
    const match = uniqueReplayAction(fallback);
    if (match === "AMBIGUOUS") throw new Error(`${errorPrefix}_ACTION_AMBIGUOUS`);
    // Any other CHECK step (CONSENT:TERMS, CHECK:<role>) on a surface that has a label-operated checkbox: which box it
    // means cannot be told, so nothing is guessed and nothing is dropped.
    if (signature.tool === "CHECK" && !exact.length && labelOperatedCheckboxOnPlanSurface(state, planType)) throw new Error(`${errorPrefix}_ACTION_AMBIGUOUS`);
    if (match && !isCurrentNavigation(match, state) && !selected.some((action) => action.actionId === match.actionId)) selected.push(match);
  }
  const mutation = planType === "REGISTRATION" ? "REGISTRATION_SUBMIT" : planType === "LOGIN" ? "LOGIN_SUBMIT" : planType === "PLACEMENT" ? "PLACEMENT_WRITE" : null;
  // A declared named CHECK step that could not be resolved never lets the plan reach the mutation (N1-bis): a submit
  // without its checkbox would spend the one attempt. Only the REGISTRATION fill stage goes on without the submit, and
  // its commit plan is planned again through this same rule before any submit.
  if (unresolvedNamedChecks && mutation && selected.some((action) => action.derivedIntent === mutation)) throw new Error(`${errorPrefix}_NAMED_CHECK_UNMATCHED`);
  if (!selected.length || mutation && !selected.some((action) => action.derivedIntent === mutation)) {
    // Fill stage of a registration whose one native submit is present but disabled until the fields are filled: the
    // route's submit step cannot match a current action yet. Only then, and only with the route declaring that submit,
    // replay returns the matched fills alone with a REPLAN exit. The submit is replayed, admitted and clicked only after
    // re-observation shows it enabled, exactly as before.
    const registrationFillStage = planType === "REGISTRATION"
      && selected.length > 0
      && selected.every((action) => ["FILL", "CHECK", "SELECT_OPTION"].includes(action.tool))
      && expected.some((signature) => vNextSemanticActionAuthorityKey(signature) === "CLICK|REGISTRATION_SUBMIT|")
      && registrationSubmitPending(state);
    if (!registrationFillStage) throw new Error(`${errorPrefix}_ROUTE_MISMATCH`);
  }
  const nodes = selected.map((action, index) => actionNode(action, state, index));
  const outcome = selected.some((action) => ["REGISTRATION_SUBMIT", "EMAIL_VERIFICATION_SUBMIT", "LOGIN_SUBMIT", "PLACEMENT_WRITE"].includes(action.derivedIntent)) ? "BOUNDARY_REACHED" as const : "REPLAN" as const;
  const when = outcome === "REPLAN" ? ["APPLIED_PROGRESS", "APPLIED_NO_PROGRESS", "BLOCKED"] as const : ["DISPATCH_CONFIRMED", "TERMINAL_EVIDENCE"] as const;
  const plan = validateTypedExecutionPlan({
    schemaVersion: "typed-execution-plan/v1", planId: `plan:${digest({ contractHash: identityHash, observationId: state.observationId, planType, actionIds: selected.map((action) => action.actionId) })}`,
    generation: 1, goal: "VERIFIED_PUBLIC", basedOn: { observationId: state.observationId, executionStateHash: state.hashes.executionStateHash, semanticStateHash: state.hashes.semanticStateHash }, planType,
    nodes, edges: nodes.slice(0, -1).flatMap((node, index) => [{ from: node.nodeId, to: nodes[index + 1]!.nodeId, when: "SUCCESS" as const }, { from: node.nodeId, to: nodes[index + 1]!.nodeId, when: "ALREADY_SATISFIED" as const }]),
    exits: [{ from: nodes.at(-1)!.nodeId, outcome, when: [...when] }], limits: { maxNodes: 16, maxAiRepairs: 1, maxProviderRetries: 1 },
  }, state);
  return deepFreeze({ source: "DETERMINISTIC" as const, plan, metrics: { plannerCalls: 0, schemaRepairs: 0, inputTokens: 0, outputTokens: 0, costUsd: 0 } });
}

function isCurrentNavigation(action: StructuredPageState["actions"][number], state: StructuredPageState) {
  return action.navigation?.sameOrigin === true
    && action.navigation.path === state.site.location.path
    && action.navigation.pathClass === state.site.location.pathClass;
}

/**
 * A route CHECK step whose family names a label hash: CHECK:CHECKBOX:<h> (the candidate materializer's form for a
 * role-less checkbox, including a CSS-hidden one operated through its label), CHECK_VIA_LABEL:<req>:<h> (the worker's
 * form for such a box) or CHECK:<REQUIRED|OPTIONAL>:<h> (the worker's form for a visible box). Resolved on the plan's
 * active surface:
 * - the hash names exactly one control: that checkbox's CHECK action, SATISFIED when it is already checked, UNMATCHED
 *   when it is not a checkbox of this surface or has no action (a worker-visible family never reaches a styled box);
 * - the hash names several controls: AMBIGUOUS;
 * - the hash names nothing (the label drifted, or the box is gone): UNMATCHED. No other box stands in, not even the
 *   only one on the surface. Availability cost (codex seq 210, D-a): a site that renames its consent label, or drops
 *   the box, stops the plan at the submit until a corrected candidate names the new label.
 */
function resolveNamedCheck(signature: VNextSemanticAction, state: StructuredPageState, planType: VNextReplayPlanType): StructuredPageState["actions"][number] | "SATISFIED" | "UNMATCHED" | "AMBIGUOUS" {
  const labelHash = namedCheckLabelHash(signature)!;
  const styledFamily = signature.semanticFamily.startsWith("CHECK_VIA_LABEL:");
  const bridgeFamily = signature.semanticFamily.startsWith("CHECK:CHECKBOX:");
  const role = planType === "REGISTRATION" ? "REGISTRATION" : planType === "LOGIN" ? "LOGIN" : planType === "PLACEMENT" ? "PLACEMENT" : null;
  const onPlanSurface = (control: StructuredPageState["controls"][number]) => state.surfaces.some((surface) => surface.surfaceId === control.surfaceId && surface.active && surface.role === role);
  const checkAction = (control: StructuredPageState["controls"][number]) => state.actions.find((action) => action.tool === "CHECK" && action.controlId === control.controlId && isPlanActionRelevant(action, state, planType));
  const onPage = state.controls.filter((control) => control.labelHash === labelHash);
  // A step naming a styled box (or the bridge form) must name one control on the whole page (N2). A worker-visible step
  // (CHECK:<REQUIRED|OPTIONAL>:<h>) resolves only checkbox controls on the plan's active surface: a same-named link or
  // button on that form, or the same label in a footer form, does not make it ambiguous; two matching checkboxes still
  // refuse; when the label is only on another form, the step is not this plan's (UNMATCHED), never drifted.
  const named = styledFamily || bridgeFamily
    ? onPage
    : onPage.filter((control) => control.kind === "CHECKBOX" && onPlanSurface(control));
  if (named.length > 1) return "AMBIGUOUS";
  if (named.length === 1) {
    const control = named[0]!;
    if (control.kind !== "CHECKBOX" || !onPlanSurface(control)) return "UNMATCHED";
    if (control.capabilities?.includes("CHECK_VIA_LABEL") && !styledFamily && !bridgeFamily) return "UNMATCHED";
    if (control.completion === "CHECKED") return "SATISFIED";
    return checkAction(control) ?? "UNMATCHED";
  }
  // The label names nothing any more (it drifted, or the box is gone): the step abstains. No remaining box is taken in
  // its place, not even the only one (codex seq 210, D-a).
  return "UNMATCHED";
}
function labelOperatedCheckboxOnPlanSurface(state: StructuredPageState, planType: VNextReplayPlanType) {
  const role = planType === "REGISTRATION" ? "REGISTRATION" : planType === "LOGIN" ? "LOGIN" : planType === "PLACEMENT" ? "PLACEMENT" : null;
  return state.controls.some((control) => control.capabilities?.includes("CHECK_VIA_LABEL")
    && state.surfaces.some((surface) => surface.surfaceId === control.surfaceId && surface.active && surface.role === role));
}
/** The label hash a route CHECK step names in its family, or null for a step that does not name one (CONSENT:TERMS,
 * CHECK:<role>). */
function namedCheckLabelHash(signature: VNextSemanticAction) {
  if (signature.tool !== "CHECK" || signature.derivedIntent !== "NON_MUTATING_CONTROL" || signature.valueRef !== null) return null;
  return /^(?:CHECK:CHECKBOX|CHECK_VIA_LABEL:(?:REQUIRED|OPTIONAL)|CHECK:(?:REQUIRED|OPTIONAL)):(sha256:[a-f0-9]{64})$/u.exec(signature.semanticFamily)?.[1] ?? null;
}

function uniqueReplayAction(actions: StructuredPageState["actions"]): StructuredPageState["actions"][number] | "AMBIGUOUS" | null {
  if (actions.length <= 1) return actions[0] ?? null;
  if (actions.every((action) => action.tool === "NAVIGATE" && action.navigation?.sameOrigin === true)) {
    const effects = new Set(actions.map((action) => `${action.navigation!.path}|${action.navigation!.pathClass}`));
    if (effects.size === 1) return actions[0]!;
  }
  return "AMBIGUOUS";
}

function actionNode(action: StructuredPageState["actions"][number], state: StructuredPageState, index: number): TaskNode {
  const control = state.controls.find((candidate) => candidate.controlId === action.controlId);
  const surface = state.surfaces.find((candidate) => candidate.surfaceId === control?.surfaceId);
  const preconditions: PlanPrecondition[] = [
    ...(index === 0 ? [{ kind: "SOURCE_STATE_MATCH" as const, executionStateHash: state.hashes.executionStateHash, semanticStateHash: state.hashes.semanticStateHash }] : []),
    ...(control ? [{ kind: "CONTROL_ACTIONABLE" as const, controlId: control.controlId, capability: action.tool === "FILL" ? "FILL" as const : action.tool === "CHECK" ? "CHECK" as const : action.tool === "SELECT_OPTION" ? "SELECT" as const : "CLICK" as const }] : []),
    ...(surface ? [{ kind: "SURFACE_CURRENT" as const, surfaceId: surface.surfaceId, formFingerprint: surface.formFingerprint }] : []),
  ];
  const postcondition: PlanPostcondition = action.tool === "FILL" || action.tool === "CHECK" || action.tool === "SELECT_OPTION"
    ? { kind: "CONTROL_COMPLETION", controlId: action.controlId!, oneOf: action.tool === "CHECK" ? ["CHECKED"] : ["PRESENT", "SATISFIED"] }
    : { kind: "MATERIAL_SEMANTIC_CHANGE", previousSemanticStateHash: state.hashes.semanticStateHash };
  return { nodeId: `node-${index + 1}`, kind: "BROWSER_ACTION", actionId: action.actionId, preconditions, postcondition };
}

function semanticAction(action: StructuredPageState["actions"][number]): VNextSemanticAction {
  return deepFreeze({ tool: action.tool, derivedIntent: action.derivedIntent, valueRef: action.valueRef, semanticFamily: action.semanticFamily });
}
function semanticActionKey(action: VNextSemanticAction | StructuredPageState["actions"][number]) { return `${action.tool}|${action.derivedIntent}|${action.valueRef ?? ""}|${action.semanticFamily}`; }
export function vNextSemanticActionAuthorityKey(action: Pick<VNextSemanticAction, "tool" | "derivedIntent" | "valueRef" | "semanticFamily">) {
  const routeIdentity = action.tool === "NAVIGATE" ? `|${action.semanticFamily}` : "";
  return `${action.tool}|${action.derivedIntent}|${action.valueRef ?? ""}${routeIdentity}`;
}

export function vNextSemanticRouteContainsPlan(
  expected: readonly Pick<VNextSemanticAction, "tool" | "derivedIntent" | "valueRef" | "semanticFamily">[],
  actual: readonly Pick<VNextSemanticAction, "tool" | "derivedIntent" | "valueRef" | "semanticFamily">[],
) {
  let cursor = 0;
  for (const action of actual) {
    cursor = expected.findIndex((candidate, index) => index >= cursor && vNextSemanticActionAuthorityMatches(candidate, action));
    if (cursor < 0) return false;
    cursor += 1;
  }
  return actual.length > 0;
}

/** Merges the actions a run observed into a route's seeded actions, in order.
 * - An observed action whose authority key equals an entry already present is not repeated.
 * - Beyond that, and only there, a SEEDED generic LOGIN_IDENTIFIER fill may stand for the one concrete identifier
 *   (EMAIL or USERNAME) the run observed. This is the equivalence replay planning uses, and it is one-to-one.
 * - Nothing the run observed covers anything else, and a seeded entry never absorbs two distinct observed fills:
 *   a second identifier is appended and left to the route rules.
 * Without the seeded cover, a candidate that declared LOGIN_IDENTIFIER compiled a login route with two identifiers,
 * which the parser refuses, so it could never be promoted. */
export function mergeObservedRouteActions(seeded: readonly VNextSemanticAction[], observed: readonly VNextSemanticAction[]): VNextSemanticAction[] {
  const route = seeded.map((action) => ({ ...action }));
  const seededEntries = new Set(route);
  const coveredBy = new Map<VNextSemanticAction, string>();
  for (const semantic of observed) {
    const key = vNextSemanticActionAuthorityKey(semantic);
    if (route.some((candidate) => vNextSemanticActionAuthorityKey(candidate) === key)) continue;
    const cover = route.find((candidate) => seededEntries.has(candidate)
      && vNextSemanticActionAuthorityMatches(candidate, semantic)
      && (coveredBy.get(candidate) ?? key) === key);
    if (cover) { coveredBy.set(cover, key); continue; }
    route.push({ ...semantic });
  }
  return route;
}

function vNextSemanticActionAuthorityMatches(
  expected: Pick<VNextSemanticAction, "tool" | "derivedIntent" | "valueRef" | "semanticFamily">,
  actual: Pick<VNextSemanticAction, "tool" | "derivedIntent" | "valueRef" | "semanticFamily">,
) {
  if (vNextSemanticActionAuthorityKey(expected) === vNextSemanticActionAuthorityKey(actual)) return true;
  return expected.tool === "FILL"
    && expected.derivedIntent === "NON_MUTATING_CONTROL"
    && expected.valueRef === "LOGIN_IDENTIFIER"
    && actual.tool === expected.tool
    && actual.derivedIntent === expected.derivedIntent
    && ["EMAIL", "USERNAME"].includes(String(actual.valueRef));
}
function parseSemanticAction(input: unknown): VNextSemanticAction | null {
  if (!record(input)
    || !SEMANTIC_TOOLS.has(input.tool)
    || !SEMANTIC_INTENTS.has(input.derivedIntent)
    || !(input.valueRef === null || SEMANTIC_VALUE_REFS.has(input.valueRef))
    || typeof input.semanticFamily !== "string" || !input.semanticFamily || input.semanticFamily.length > 160
    || !validSemanticActionCombination(input as VNextSemanticAction)) return null;
  return input as VNextSemanticAction;
}
function completeLoginRoute(route: readonly VNextSemanticAction[] | undefined) {
  if (!route) return false;
  const identifiers = route.filter((action) => action.tool === "FILL" && ["EMAIL", "LOGIN_IDENTIFIER", "USERNAME"].includes(String(action.valueRef)));
  const passwords = route.filter((action) => action.tool === "FILL" && action.valueRef === "PASSWORD");
  const submits = route.filter((action) => action.derivedIntent === "LOGIN_SUBMIT");
  return identifiers.length === 1 && passwords.length === 1 && submits.length === 1;
}
function completePlacementRoute(route: readonly VNextSemanticAction[] | undefined) {
  if (!route) return false;
  const targets = route.filter((action) => action.tool === "FILL" && ["WEBSITE", "PLACEMENT_CONTENT"].includes(String(action.valueRef)));
  const submits = route.filter((action) => action.derivedIntent === "PLACEMENT_WRITE");
  return targets.length >= 1 && targets.length <= 2 && submits.length === 1;
}
function completeRegistrationRoute(route: readonly VNextSemanticAction[] | undefined) {
  if (!route) return false;
  const identifiers = route.filter((action) => action.tool === "FILL" && ["EMAIL", "LOGIN_IDENTIFIER", "USERNAME"].includes(String(action.valueRef)));
  const passwords = route.filter((action) => action.tool === "FILL" && action.valueRef === "PASSWORD");
  const confirmations = route.filter((action) => action.tool === "FILL" && action.valueRef === "PASSWORD_CONFIRMATION");
  const submits = route.filter((action) => action.derivedIntent === "REGISTRATION_SUBMIT");
  // A navigation to the registration page is handled like it is in every other route. Candidate routes begin
  // with one, so rejecting it made every registration-bearing candidate fail promotion. (Served predicate, verbatim.)
  const handled = route.every((action) => action.derivedIntent === "REGISTRATION_SUBMIT"
    || action.tool === "NAVIGATE" && action.derivedIntent === "NAVIGATION"
    || action.derivedIntent === "NON_MUTATING_CONTROL" && (
      action.tool === "CHECK"
      || action.tool === "FILL" && ["EMAIL", "LOGIN_IDENTIFIER", "USERNAME", "DISPLAY_NAME", "PASSWORD", "PASSWORD_CONFIRMATION"].includes(String(action.valueRef))
    ));
  return identifiers.length >= 1 && identifiers.length <= 2
    && passwords.length === 1 && confirmations.length <= 1 && submits.length === 1 && handled;
}
/** Sorted, unique and closed, so one capability has one serialization (served build, verbatim). */
function emailVerificationShapes(value: unknown): value is EmailVerificationShape[] {
  if (!Array.isArray(value)) return false;
  const canonical = EMAIL_VERIFICATION_SHAPES.filter((shape) => value.includes(shape));
  return canonical.length === value.length && canonical.every((shape, index) => value[index] === shape);
}
/** The served build's stored adapter declaration, validated exactly as the served parser does: exactly the two keys,
 * both canonical shape lists, `proven` within `declared`, and a non-empty declaration only where a mailbox recipient
 * exists (ACCOUNT_REQUIRED, SEMANTIC_BROWSER, a registration route that fills EMAIL). */
function parseAdapterEmailVerification(value: unknown, accountRoute: string, executor: VNextSemanticAdapterContract["executor"], registration: readonly VNextSemanticAction[] | undefined): VNextAdapterEmailVerification | null {
  if (!record(value) || Object.keys(value).length !== 2 || !emailVerificationShapes(value.declared) || !emailVerificationShapes(value.proven)) return null;
  if (value.proven.some((shape: EmailVerificationShape) => !value.declared.includes(shape))) return null;
  if (value.declared.length && (accountRoute !== "ACCOUNT_REQUIRED" || executor.kind !== "SEMANTIC_BROWSER"
    || !registration?.some((action) => action.tool === "FILL" && action.valueRef === "EMAIL"))) return null;
  return { declared: [...value.declared], proven: [...value.proven] };
}
function typedRegistrationRoute(route: readonly VNextSemanticAction[] | undefined) { return Boolean(route?.length === 1 && route[0]?.tool === "CLICK" && route[0].derivedIntent === "REGISTRATION_SUBMIT"); }
function validSemanticActionCombination(action: VNextSemanticAction) {
  if (action.tool === "NAVIGATE") return action.valueRef === null && ["NAVIGATION", "EMAIL_VERIFICATION_SUBMIT"].includes(action.derivedIntent);
  if (action.tool === "FILL") return action.valueRef !== null && action.derivedIntent === "NON_MUTATING_CONTROL";
  if (["CHECK", "SELECT_OPTION"].includes(action.tool)) return action.valueRef === null && action.derivedIntent === "NON_MUTATING_CONTROL";
  if (action.tool !== "CLICK" || action.valueRef !== null) return false;
  return ["NON_MUTATING_CONTROL", "REGISTRATION_SUBMIT", "LOGIN_SUBMIT", "EMAIL_VERIFICATION_SUBMIT", "PLACEMENT_WRITE"].includes(action.derivedIntent);
}
const SEMANTIC_TOOLS = new Set<unknown>(["NAVIGATE", "FILL", "CLICK", "CHECK", "SELECT_OPTION"]);
const SEMANTIC_INTENTS = new Set<unknown>(["NAVIGATION", "NON_MUTATING_CONTROL", "REGISTRATION_SUBMIT", "LOGIN_SUBMIT", "EMAIL_VERIFICATION_SUBMIT", "PLACEMENT_WRITE", "UNKNOWN_MUTATION"]);
const SEMANTIC_VALUE_REFS = new Set<unknown>(["EMAIL", "PASSWORD", "PASSWORD_CONFIRMATION", "USERNAME", "PROFILE_ADDRESS", "WEBSITE", "DISPLAY_NAME", "PLACEMENT_CONTENT", "EMAIL_VERIFICATION_CODE", "LOGIN_IDENTIFIER"]);
function sameOriginHttps(value: string, domain: string) { try { const url = new URL(value); return url.protocol === "https:" && !url.username && !url.password && url.hostname === domain; } catch { return false; } }
function parseExecutor(input: unknown, exactDomain: string): VNextSemanticAdapterContract["executor"] | null {
  if (!record(input)) return null;
  if (input.kind === "SEMANTIC_BROWSER" && Object.keys(input).length === 1) return { kind: "SEMANTIC_BROWSER" };
  const contract = input.kind === "TYPED_API" ? parseVNextTypedApiContract(input.contract) : null;
  return contract?.exactDomain === exactDomain ? { kind: "TYPED_API", contract } : null;
}
function validExecutor(input: VNextSemanticAdapterContract["executor"], exactDomain: string) { return input.kind === "SEMANTIC_BROWSER" || input.kind === "TYPED_API" && parseVNextTypedApiContract(input.contract)?.exactDomain === exactDomain; }
function entrypointAllowed(value: string, exactDomain: string, executor: VNextSemanticAdapterContract["executor"]) {
  if (executor.kind === "SEMANTIC_BROWSER") return sameOriginHttps(value, exactDomain);
  try { const url = new URL(value); return url.origin === executor.contract.apiOrigin && [executor.contract.operations.registration.path, executor.contract.operations.placement.path].includes(url.pathname) && !url.search && !url.hash; } catch { return false; }
}
function boundedRef(value: unknown): value is string { return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9:._/-]{0,255}$/u.test(value); }
function record(value: unknown): value is Record<string, any> { return Boolean(value) && typeof value === "object" && !Array.isArray(value); }
function digest(value: unknown) { return createHash("sha256").update(canonicalJson(value)).digest("hex"); }
function canonicalJson(value: unknown): string { return JSON.stringify(sortValue(value)); }
function sortValue(value: unknown): unknown { if (Array.isArray(value)) return value.map(sortValue); if (record(value)) return Object.fromEntries(Object.keys(value).sort().map((key) => [key, sortValue(value[key])])); return value; }
function deepFreeze<T>(value: T): T { if (value && typeof value === "object" && !Object.isFrozen(value)) { Object.freeze(value); for (const item of Object.values(value as object)) deepFreeze(item); } return value; }
