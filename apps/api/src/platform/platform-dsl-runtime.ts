import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { chromium, type BrowserContext, type ElementHandle, type Locator, type Page, type Response, type Route } from "playwright";
import { SiteContractSchema, type AdapterAction, type Assertion, type EntityField, type FlowDefinition, type SemanticTarget, type SiteContract } from "./platform-domain";
import { materializeAgentValidationFacts, type AgentBrowserSession, type AgentBusinessFormBlocker, type AgentBusinessStage, type AgentCompletedSemanticAction, type AgentControl, type AgentClipAompletion, type AgentFormProgress, type AgentLoginSessionDelta, type AgentObservation, type AgentPlacementCommitEvidence, type AgentPlacementPersistence, type AgentRuntimeValueRef, type AgentSemanticRole, type AgentToolCall, type AgentToolResult, type AgentValidationCode, type AgentValidationFact, type RegistrationCommitContract } from "./platform-agent-workflow";
import { deriveAgentMutationIntent, deriveBusinessFormRole, selectActiveBusinessForm } from "./platform-registration-progress";
import { classifyFormSemantic, isPlacementContentField } from "./platform-readonly-form-evidence-extractor";
import { adjudicateStructuredGroupAction, assessStructuredPlacement, capturePreparedRowLineage, type StructuredGroupActionTransition } from "./platform-structured-placement";

export interface DslExecutionInput {
  contract: SiteContract;
  flow: FlowDefinition;
  values: Partial<Record<EntityField | "candidatePublicUrl", string>>;
  storageState?: DslStorageState;
  stage: string;
  timeoutMs?: number;
  actionTimeoutMs?: number;
  stopSelectors?: SemanticTarget[];
  failureSelectors?: SemanticTarget[];
  artifactDir?: string;
  /** Typed, bridge-owned marker checks. They are never sourced from page text. */
  expectedVisibleTexts?: string[];
  /** Optional defence-in-depth egress boundary for a local-only sandbox.
   * Contract navigation validation remains the primary control. */
  networkAllowedHosts?: string[];
  onEvent?: (eventType: string, payload: Record<string, unknown>) => Promise<void>;
  isTerminal?: () => Promise<boolean>;
}
export type DslStorageState = Awaited<ReturnType<BrowserContext["storageState"]>>;
export type AgentValidationResolution = "ACTIVE" | "RECOVERABLE_BY_FRESH_TYPED_FILL" | "RESOLVED";
export function agentValidationResolution(input: { fact: AgentValidationFact; domain: string; formIdentity: string; control: AgentControl; completedSemanticActions?: AgentCompletedSemanticAction[]; currentEvidenceRunId?: string; facts?: AgentValidationFact[] }): AgentValidationResolution {
  const { fact, domain, formIdentity, control } = input;
  if (!fact.active) return "RESOLVED";
  if (canonicalAgentDomain(fact.domain) !== canonicalAgentDomain(domain) || fact.formIdentity !== formIdentity || fact.role === "UNKNOWN" || fact.role !== control.semanticRole) return "ACTIVE";
  if (fact.code === "EMAIL_ALREADY_REGISTERED" || fact.code === "FORM_VALIDATION_UNASSIGNED") return "ACTIVE";
  if (fact.code !== "SERVER_REJECTED_SATISFIED_CONTROL") return controlSatisfied(control) ? "RESOLVED" : "ACTIVE";
  if (fact.controlId) return fact.controlId !== control.id && controlSatisfied(control) ? "RESOLVED" : "ACTIVE";
  const freshFill = Boolean(input.currentEvidenceRunId) && (input.completedSemanticActions?.some((action) => action.tool === "FILL" && action.controlId === control.id && action.valueRef === fact.role) ?? false);
  const conflictingCurrentValidation = input.facts?.some((candidate) => candidate !== fact && candidate.active && candidate.evidenceRunId === input.currentEvidenceRunId && canonicalAgentDomain(candidate.domain) === canonicalAgentDomain(domain) && candidate.formIdentity === formIdentity && candidate.role === fact.role) ?? false;
  if (freshFill && control.completion === "SATISFIED" && !conflictingCurrentValidation) return "RESOLVED";
  return control.capabilities.fill ? "RECOVERABLE_BY_FRESH_TYPED_FILL" : "ACTIVE";
}
export type DslArtifact = { disposition: "saved" | "failed" | "not_started"; path?: string; sizeBytes?: number; sha256?: string; detail?: string };
export type DslArtifactMetadata = { screenshot: DslArtifact; trace: DslArtifact };
export interface DslExecutionResult { extracts: Record<string, string>; contextId: string; initialCookies: string[]; finalUrl: string; storageState: DslStorageState; httpStatus?: number; redirectChain: string[]; screenshotPath?: string; tracePath?: string; artifactMetadata?: DslArtifactMetadata }
type AgentRegisteredControl = { handle: ElementHandle<HTMLElement | SVGElement>; type: string; capabilities: AgentControl["capabilities"]; completion: AgentClipAompletion; required: boolean; serverBlocking: boolean; preferredOptionValue?: string; formId?: string; formMethod?: string; formAction?: string; fieldName?: string; registrationCommit?: RegistrationCommitContract; autosave?: { trigger: "BLUR"; method: "POST" | "PUT" | "PATCH"; action: string } };
const AGENT_NAVIGATION_TIMEOUT_MS = 20_000;
const AGENT_REGISTRATION_MATERIALIZATION_BUDGET_MS = 2_000;
const AGENT_REGISTRATION_MATERIALIZATION_POLL_MS = 250;
export class DslExecutionError extends Error {
  actionIndex?: number;
  actionType?: string;
  artifacts?: DslArtifactMetadata;
  constructor(readonly code: "unsupported_action" | "host_not_allowed" | "assertion_failed" | "terminal_run" | "flow_timeout" | "captcha_required" | "login_failed" | "runtime_error", message: string) { super(message); }
}

export class PlatformDslRuntime {
  async openAgentSession(input: { domain: string; startUrl: string; credentialId?: string; resolveValue: (ref: AgentRuntimeValueRef, generation?: number, credentialId?: string) => Promise<string>; evidenceRunId?: string; knownValidationFacts?: AgentValidationFact[]; placementCommitHistory?: AgentObservation["placementCommitHistory"]; validatePublicHost?: (hostname: string) => Promise<void>; validateNavigationPolicy?: (url: string) => Promise<void>; maxNetworkRequests?: number }): Promise<AgentBrowserSession> {
    const start = new URL(input.startUrl);
    const allowedHosts = agentAllowedHosts(input.domain, start.hostname);
    assertAllowed(start, allowedHosts);
    const browser = await chromium.launch({ headless: true });
    const context = await browser.newContext({ serviceWorkers: "block", acceptDownloads: false, permissions: [] });
    const initialCookieCount = (await context.cookies()).length;
    let authenticatedReadOnly = false;
    let networkPolicyBlocked = false;
    await installNetworkBoundary(context, allowedHosts, () => authenticatedReadOnly, input.validatePublicHost, input.validateNavigationPolicy, input.maxNetworkRequests, () => { networkPolicyBlocked = true; });
    const page = await context.newPage();
    const metrics = { browserContexts: 1, navigations: 0, registrationSubmissions: 0, captchaSolves: 0, mailboxWaits: 0, loginAttempts: 0, placementWrites: 0, publicVerifications: 0 };
    const controls = new Map<string, AgentRegisteredControl>();
    const completedActions = new Map<string, AgentCompletedSemanticAction>();
    let placementPreparation: AgentObservation["placementPreparation"];
    const valueGenerations = new Map<AgentRuntimeValueRef, number>();
    const opaqueValues = new Map<AgentRuntimeValueRef, string>();
    let credentialId = input.credentialId;
    const resolveValue = (ref: AgentRuntimeValueRef) => opaqueValues.has(ref) ? Promise.resolve(opaqueValues.get(ref)!) : input.resolveValue(ref, valueGenerations.get(ref) ?? 0, credentialId);
    let identitySequence = 0;
    let currentObservation: AgentObservation | null = null;
    let lastLoginSessionDelta: AgentLoginSessionDelta | undefined;
    let closed = false;
    try {
      networkPolicyBlocked = false;
      await validatePublicNavigation(start, input.validatePublicHost, input.validateNavigationPolicy);
      await page.goto(start.toString(), { waitUntil: "domcontentloaded", timeout: AGENT_NAVIGATION_TIMEOUT_MS });
      assertAllowed(new URL(page.url()), allowedHosts);
      metrics.navigations += 1;
    } catch (error) {
      await context.close().catch(() => undefined); await browser.close().catch(() => undefined);
      if (networkPolicyBlocked) throw new DslExecutionError("host_not_allowed", "Navigation was blocked by the current network or robots policy");
      throw error;
    }
    return {
      observe: async ({ stage, previousAction, previousResult }) => currentObservation = await observeAgentPage(page, input.domain, allowedHosts, stage, controls, completedActions, placementPreparation, resolveValue, input.evidenceRunId ?? "runtime", input.knownValidationFacts ?? [], previousAction, previousResult, input.placementCommitHistory, () => `agent-${++identitySequence}`),
      bindCredential: (value) => { credentialId = value; },
      execute: async (call) => {
        networkPolicyBlocked = false;
        try {
          if (authenticatedReadOnly && call.tool !== "NAVIGATE") return { ok: false, code: "AUTHENTICATED_READONLY_MUTATION_BLOCKED", detail: "authenticated read-only mode permits only explicit same-host navigation", retrySameAction: false, browserMutation: false };
          if (call.tool === "NAVIGATE") {
            const url = new URL(call.url); assertAllowed(url, allowedHosts);
            networkPolicyBlocked = false;
            await validatePublicNavigation(url, input.validatePublicHost, input.validateNavigationPolicy);
            await page.goto(url.toString(), { waitUntil: "domcontentloaded", timeout: AGENT_NAVIGATION_TIMEOUT_MS });
            assertAllowed(new URL(page.url()), allowedHosts); metrics.navigations += 1; completedActions.clear(); placementPreparation = undefined;
            return { ok: true, code: "COMPLETED" };
          }
          const control = controls.get(call.controlId);
          if (!control) return { ok: false, code: "CONTROL_NOT_OBSERVED", detail: "control must come from the latest observation" };
          if (await controlAlreadySatisfied(control, call, completedActions.get(call.controlId), resolveValue)) return { ...nonRetryable("CONTROL_ALREADY_SATISFIED", "control already has the intended semantic state"), browserMutation: false };
          const actionability = await controlActionability(control, call.tool);
          if (actionability) return actionability;
          if (call.tool === "FILL") {
            if (currentObservation?.businessStage === "PLACING" && call.valueRef === "WEBSITE" && !placementPreparation?.lineage) {
              const lineage = capturePreparedRowLineage(currentObservation, call.controlId);
              if (lineage) placementPreparation = { websiteFilled: false, titleFilled: false, lineage };
            }
            const value = await resolveValue(call.valueRef);
            const autosaveRequest = control.autosave && currentObservation && deriveAgentMutationIntent(currentObservation, call) === "PLACEMENT_WRITE"
              ? page.waitForRequest((request) => sameAgentMutationRequest(request.method(), request.url(), control.autosave!.action, control.autosave!.method), { timeout: 8_000 }).catch(() => null)
              : null;
            const beforeUrl = page.url();
            await control.handle.fill(value, { timeout: 8_000 });
            completedActions.set(call.controlId, { tool: "FILL", controlId: call.controlId, valueRef: call.valueRef });
            if (currentObservation?.businessStage === "PLACING" && (call.valueRef === "WEBSITE" || call.valueRef === "DISPLAY_NAME")) {
              placementPreparation = {
                websiteFilled: placementPreparation?.websiteFilled === true || call.valueRef === "WEBSITE",
                titleFilled: placementPreparation?.titleFilled === true || call.valueRef === "DISPLAY_NAME",
                ...(placementPreparation?.lineage ? { lineage: { ...placementPreparation.lineage, lastAction: { valueRef: call.valueRef, expectedTransition: "EMPTY_TO_SATISFIED", completed: true } } } : {}),
              };
            }
            if (autosaveRequest) {
              await page.keyboard.press("Tab");
              const dispatchedRequest = await autosaveRequest;
              if (!dispatchedRequest) return placementNotDispatched(placementCommitEvidence(call.controlId, "PLACEMENT_AUTOSAVE_ACTION", control.autosave!.method, control.autosave!.action, false));
              metrics.placementWrites += 1;
              const dispatchedResponse = await dispatchedRequest.response().catch(() => null);
              const commitEvidence = placementCommitEvidence(call.controlId, "PLACEMENT_AUTOSAVE_ACTION", dispatchedRequest.method(), dispatchedRequest.url(), true, dispatchedResponse?.status(), 1);
              const persistence = await provePlacementPersistence(page, value, control.fieldName, beforeUrl, metrics, dispatchedResponse);
              if (typeof persistence === "string") return placementPersistenceFailure(persistence, commitEvidence);
              return { ok: true, code: "COMPLETED", placementPersistence: persistence, placementCommitEvidence: commitEvidence, mutation: { mutationIntent: "PLACEMENT_WRITE", dispatched: true, registrationCounterDelta: 0, loginCounterDelta: 0, placementCounterDelta: 1 } };
            }
            return { ok: true, code: "COMPLETED" };
          }
          if (call.tool === "CHECK") {
            await control.handle.check({ timeout: 8_000 });
            completedActions.set(call.controlId, { tool: "CHECK", controlId: call.controlId });
            return { ok: true, code: "COMPLETED" };
          }
          if (call.tool === "SELECT_OPTION") {
            if (!control.preferredOptionValue) return nonRetryable("SELECT_OPTION_UNAVAILABLE", "select has no safe non-empty observed option");
            await control.handle.selectOption(control.preferredOptionValue, { timeout: 8_000 });
            completedActions.set(call.controlId, { tool: "SELECT_OPTION", controlId: call.controlId });
            return { ok: true, code: "COMPLETED" };
          }
          const navigationExpected = control.type === "submit";
          const registrationCommitExpected = Boolean(control.registrationCommit?.supported && control.registrationCommit.current && control.registrationCommit.sameOrigin);
          const submitExpected = navigationExpected || registrationCommitExpected;
          const mutationIntent = currentObservation ? deriveAgentMutationIntent(currentObservation, call) : submitExpected ? "UNKNOWN_MUTATION" : "NON_MUTATING_CONTROL";
          const placementAssessment = currentObservation && mutationIntent === "PLACEMENT_WRITE" ? assessStructuredPlacement(currentObservation) : null;
          const intermediateGroupCommit = Boolean(placementAssessment?.group?.commitContract === "GROUP_THEN_FORM_IF_REQUIRED" && placementAssessment.group.groupAction?.id === call.controlId);
          const mutatingClick = mutationIntent === "PLACEMENT_WRITE" || registrationCommitExpected || navigationExpected && control.formMethod === "POST";
          if (submitExpected && requiredNonActionableControl(controls, control.formId)) return nonRetryable("REQUIRED_CONTROL_NOT_ACTIONABLE", "required control has no safe current action");
          if (submitExpected && serverBlockingControl(controls, control.formId)) return nonRetryable("SERVER_VALIDATION_BLOCKED", "server validation blocker remains unresolved");
          if (navigationExpected && control.formMethod === "POST" && mutationIntent === "UNKNOWN_MUTATION") return { ok: false, code: "MUTATION_INTENT_AMBIGUOUS", detail: "submit ownership or semantic intent is ambiguous", mutation: { mutationIntent, dispatched: false, registrationCounterDelta: 0, loginCounterDelta: 0, placementCounterDelta: 0, guardCode: "MUTATION_INTENT_AMBIGUOUS" } };
          if (mutationIntent === "REGISTRATION_SUBMIT" && metrics.registrationSubmissions >= 2) return { ok: false, code: "REGISTRATION_SUBMISSION_LIMIT", detail: "bounded agent registration submit limit reached" };
          if (submitExpected && !await control.handle.evaluate((element) => (element.closest("form") as HTMLFormElement | null)?.checkValidity() ?? true).catch(() => true)) return { ok: false, code: "CLIENT_SUBMIT_BLOCKED", detail: "current owned form validity blocked submit dispatch", retrySameAction: false, browserMutation: false };
          const beforeUrl = page.url();
          const beforeState = await agentPageState(page);
          const beforeLoginCookies = mutationIntent === "LOGIN_SUBMIT" ? await agentCookieSnapshot(context, allowedHosts) : null;
          const postRequest = mutatingClick
            ? page.waitForRequest((request) => mutationIntent === "PLACEMENT_WRITE" ? sameAgentMutationRequest(request.method(), request.url(), control.formAction, control.formMethod) : registrationCommitExpected ? sameOriginAgentMutationRequest(request.method(), request.url(), beforeUrl) : request.method() === "POST" && sameAgentEndpoint(request.url(), control.formAction), { timeout: intermediateGroupCommit ? 2_000 : 8_000 }).catch(() => null)
            : Promise.resolve(null);
          const navigation = navigationExpected
            ? page.waitForNavigation({ waitUntil: "domcontentloaded", timeout: 8_000 }).catch(() => null)
            : Promise.resolve(null);
          let readOnlyMutationBlocked = false;
          if (control.formId) await control.handle.click({ timeout: 8_000 });
          else readOnlyMutationBlocked = await clickWithReadOnlyBoundary(page, control.handle);
          if (readOnlyMutationBlocked) return { ...nonRetryable("READONLY_CLICK_MUTATION_BLOCKED", "standalone UI transition attempted a remote mutation"), browserMutation: false };
          const [navigationResponse, dispatchedRequest] = await Promise.all([navigation, postRequest]);
          const didNavigate = Boolean(navigationResponse) || page.url() !== beforeUrl;
          if (!didNavigate && !intermediateGroupCommit) await page.waitForTimeout(250);
          const didChange = beforeState !== await agentPageState(page);
          const placementOwnership = placementAssessment?.group?.actionOwnership.find((item) => item.control.id === call.controlId)?.ownership;
          const expectedPlacementOwnership = placementOwnership === "PLACEMENT_GROUP_ACTION" || placementOwnership === "PLACEMENT_FORM_ACTION" ? placementOwnership : undefined;
          if (mutationIntent === "PLACEMENT_WRITE" && !dispatchedRequest) {
            if (!intermediateGroupCommit || !currentObservation || !placementAssessment?.group) return placementNotDispatched();
            const beforeGroup = currentObservation;
            const provisionalResult: AgentToolResult = { ok: true, code: "COMPLETED", mutation: { mutationIntent, dispatched: false, registrationCounterDelta: 0, loginCounterDelta: 0, placementCounterDelta: 0 } };
            const afterGroup = await observeAgentPage(page, input.domain, allowedHosts, beforeGroup.businessStage, controls, completedActions, placementPreparation, resolveValue, input.evidenceRunId ?? "runtime", input.knownValidationFacts ?? [], call, provisionalResult, input.placementCommitHistory, () => `agent-${++identitySequence}`);
            currentObservation = afterGroup;
            const transition = adjudicateStructuredGroupAction(beforeGroup, afterGroup, placementAssessment.group);
            if (transition.verdict === "GROUP_LOCAL_TRANSITION_PROVEN") {
              if (transition.materializedLineage && placementPreparation) placementPreparation = { ...placementPreparation, lineage: transition.materializedLineage };
              return localGroupTransition(transition);
            }
            return failedGroupTransition(transition);
          }
          if (mutationIntent === "REGISTRATION_SUBMIT" && !dispatchedRequest) return { ok: false, code: "REGISTRATION_MUTATION_NOT_DISPATCHED", detail: "the current owned registration action produced no same-origin mutation request", retrySameAction: false, browserMutation: false, mutation: { mutationIntent, dispatched: false, registrationCounterDelta: 0, loginCounterDelta: 0, placementCounterDelta: 0, guardCode: "REGISTRATION_MUTATION_NOT_DISPATCHED" } };
          if (!didNavigate && !didChange && !dispatchedRequest) return { ok: false, code: "NO_OBSERVABLE_CHANGE", detail: "click did not change navigation or page state" };
          if (didNavigate) metrics.navigations += 1;
          if (mutatingClick && dispatchedRequest) {
            if (mutationIntent === "REGISTRATION_SUBMIT") metrics.registrationSubmissions += 1;
            if (mutationIntent === "LOGIN_SUBMIT") metrics.loginAttempts += 1;
            if (mutationIntent === "PLACEMENT_WRITE" && !intermediateGroupCommit) metrics.placementWrites += 1;
          }
          assertAllowed(new URL(page.url()), allowedHosts);
          const dispatchedResponse = await dispatchedRequest?.response().catch(() => null) ?? navigationResponse;
          const dispatched = Boolean(mutatingClick && dispatchedRequest);
          if (dispatched && mutationIntent === "LOGIN_SUBMIT" && beforeLoginCookies) {
            const afterLoginCookies = await agentCookieSnapshot(context, allowedHosts);
            lastLoginSessionDelta = { freshContext: initialCookieCount === 0, beforeCookieCount: beforeLoginCookies.count, afterCookieCount: afterLoginCookies.count, sameHostCookieStateChanged: beforeLoginCookies.stateFingerprint !== afterLoginCookies.stateFingerprint, cookieNameSetChanged: beforeLoginCookies.nameFingerprint !== afterLoginCookies.nameFingerprint, previousPath: new URL(beforeUrl).pathname, resultingPath: new URL(page.url()).pathname };
          }
          if (dispatchedRequest && mutationIntent === "PLACEMENT_WRITE") {
            const target = await resolveValue("WEBSITE");
            const placementFieldName = currentObservation ? assessStructuredPlacement(currentObservation).group?.urlControl.name : undefined;
            const businessMutationDelta = intermediateGroupCommit ? 0 : 1;
            let commitEvidence = placementCommitEvidence(call.controlId, expectedPlacementOwnership ?? "PLACEMENT_FORM_ACTION", dispatchedRequest.method(), dispatchedRequest.url(), true, dispatchedResponse?.status(), businessMutationDelta);
            if (intermediateGroupCommit && placementAssessment?.group?.formAction) {
              await dispatchedResponse?.finished().catch(() => undefined);
              const formSave = controls.get(placementAssessment.group.formAction.id);
              const formCommitRequired = await formSave?.handle.evaluate((element) => {
                const form = element.closest("form");
                return form?.getAttribute("data-dirty") === "true" || form?.getAttribute("data-placement-commit-required") === "true";
              }).catch(() => false) ?? false;
              if (formCommitRequired) return { ok: true, code: "COMPLETED", detail: "PLACEMENT_FORM_COMMIT_REQUIRED", placementCommit: { verdict: "FORM_COMMIT_REQUIRED", groupActionOutcome: "GROUP_REMOTE_COMMIT_DISPATCHED", groupMutationDispatched: true }, placementCommitEvidence: commitEvidence, mutation: { mutationIntent, dispatched: true, registrationCounterDelta: 0, loginCounterDelta: 0, placementCounterDelta: 0 } };
              metrics.placementWrites += 1;
              commitEvidence = { ...commitEvidence, businessMutationDelta: 1 };
            }
            const persistence = await provePlacementPersistence(page, target, placementFieldName, beforeUrl, metrics, dispatchedResponse, placementAssessment?.continuity, placementAssessment?.group?.urlControl.structuralContainerFingerprint);
            if (typeof persistence === "string") return placementPersistenceFailure(persistence, commitEvidence);
            return { ok: true, code: "COMPLETED", placementPersistence: persistence, ...(intermediateGroupCommit ? { placementCommit: { verdict: "GROUP_REMOTE_COMMIT_DISPATCHED" as const, groupActionOutcome: "GROUP_REMOTE_COMMIT_DISPATCHED" as const, groupMutationDispatched: true } } : {}), placementCommitEvidence: commitEvidence, mutation: { mutationIntent, dispatched: true, registrationCounterDelta: 0, loginCounterDelta: 0, placementCounterDelta: 1 } };
          }
          return { ok: true, code: "COMPLETED", mutation: { mutationIntent, dispatched, registrationCounterDelta: dispatched && mutationIntent === "REGISTRATION_SUBMIT" ? 1 : 0, loginCounterDelta: dispatched && mutationIntent === "LOGIN_SUBMIT" ? 1 : 0, placementCounterDelta: 0 }, ...(mutationIntent === "LOGIN_SUBMIT" && lastLoginSessionDelta ? { loginSessionDelta: lastLoginSessionDelta } : {}), ...(dispatchedRequest && mutationIntent === "REGISTRATION_SUBMIT" ? { registrationSubmitTransition: { submitCompleted: true as const, submitIntentObserved: true as const, dispatch: "REQUEST_DISPATCHED" as const, responseStatusClass: agentResponseStatusClass(dispatchedResponse?.status()), redirectOccurred: Boolean(dispatchedRequest.redirectedFrom()), finalPath: new URL(page.url()).pathname } } : {}) };
        } catch (error) { return agentToolFailure(networkPolicyBlocked ? new DslExecutionError("host_not_allowed", "Navigation was blocked by the current network or robots policy") : error, call.tool); }
      },
      metrics: () => ({ ...metrics }),
      openTrustedVerification: async (raw) => {
        try {
          const url = new URL(raw); assertAllowed(url, allowedHosts);
          networkPolicyBlocked = false;
          await validatePublicNavigation(url, input.validatePublicHost, input.validateNavigationPolicy);
          await page.goto(url.toString(), { waitUntil: "domcontentloaded", timeout: AGENT_NAVIGATION_TIMEOUT_MS });
          assertAllowed(new URL(page.url()), allowedHosts); metrics.navigations += 1;
          return { ok: true, code: "COMPLETED", detail: "VERIFICATION_OPENED" };
        } catch (error) { const failure = networkPolicyBlocked ? new DslExecutionError("host_not_allowed", "Navigation was blocked by the current network or robots policy") : error; return { ok: false, code: agentToolErrorCode(failure), detail: safeRuntimeMessage(failure) }; }
      },
      setOpaqueValue: (ref, value) => { opaqueValues.set(ref, value); },
      exportAuthState: async () => ({ initialCookieCount, storageState: await context.storageState(), currentUrl: page.url(), cookieNames: [...new Set((await context.cookies()).map((cookie) => cookie.name))], ...(lastLoginSessionDelta ? { loginSessionDelta: lastLoginSessionDelta } : {}) }),
      enterAuthenticatedReadOnlyMode: () => { authenticatedReadOnly = true; },
      regenerateValue: (ref) => { if (ref === "PROFILE_ADDRESS" || ref === "USERNAME") valueGenerations.set(ref, (valueGenerations.get(ref) ?? 0) + 1); },
      close: async () => { if (!closed) { closed = true; opaqueValues.clear(); await context.close(); await browser.close(); } }
    };
  }

  async execute(input: DslExecutionInput): Promise<DslExecutionResult> {
    const parsed = SiteContractSchema.safeParse(input.contract);
    if (!parsed.success) throw new DslExecutionError("unsupported_action", parsed.errors.join("; "));
    const browser = await chromium.launch({ headless: true });
    const context = await browser.newContext(input.storageState ? { storageState: input.storageState } : undefined);
    if (input.networkAllowedHosts?.length) await installNetworkBoundary(context, input.networkAllowedHosts);
    const contextId = randomUUID();
    const page = await context.newPage();
    const extracts: Record<string, string> = {};
    const redirectChain: string[] = [];
    let httpStatus: number | undefined;
    page.on("response", (response) => { if (response.request().isNavigationRequest() && response.frame() === page.mainFrame()) redirectChain.push(sanitizeNavigationUrl(response.url())); });
    const deadline = Date.now() + (input.timeoutMs ?? 30_000);
    const actionTimeout = Math.min(input.actionTimeoutMs ?? 8_000, input.timeoutMs ?? 8_000);
    let failureChecksEnabled = false;
    let actionIndex = -1;
    let tracingStarted = false;
    try {
      await context.tracing.start({ screenshots: true, snapshots: true });
      tracingStarted = true;
      const initialCookies = (await context.cookies()).map((cookie) => cookie.name);
      for (const [index, action] of input.flow.actions.entries()) {
        actionIndex = index;
        if (Date.now() > deadline) throw new DslExecutionError("flow_timeout", "DSL flow timed out");
        if (await input.isTerminal?.()) throw new DslExecutionError("terminal_run", "Platform run is terminal");
        await assertNoVisible(page, input.stopSelectors, "captcha_required", actionTimeout);
        // Login error controls are meaningful only after the reviewed submit
        // action. Checking them while the static form is first rendered would
        // turn a harmless hidden/error container into a false login failure.
        if (failureChecksEnabled) await assertNoVisible(page, input.failureSelectors, "login_failed", actionTimeout);
        const status = await this.action(page, action, parsed.data, input.values, extracts, actionTimeout);
        if (status !== undefined) httpStatus = status;
        if (action.type === "click" && input.failureSelectors?.length) {
          failureChecksEnabled = true;
          await assertNoVisible(page, input.failureSelectors, "login_failed", actionTimeout);
        }
        await input.onEvent?.("dsl_action", { action: action.type, ...redactedAction(action) });
      }
      for (const marker of [...new Set(input.expectedVisibleTexts ?? [])]) await page.getByText(marker, { exact: false }).waitFor({ state: "visible", timeout: actionTimeout });
      const artifacts = input.artifactDir ? await saveSuccessArtifacts(context, page, contextId, input.artifactDir, tracingStarted) : {};
      return { extracts, contextId, initialCookies, finalUrl: page.url(), httpStatus, redirectChain: redirectChain.length ? [...new Set(redirectChain)] : [sanitizeNavigationUrl(page.url())], storageState: await context.storageState(), ...artifacts };
    } catch (error) {
      const artifacts = await saveFailureArtifacts(context, page, contextId, input.artifactDir, tracingStarted);
      const failure = error instanceof DslExecutionError ? error : new DslExecutionError("runtime_error", safeRuntimeMessage(error));
      failure.actionIndex = actionIndex;
      failure.actionType = input.flow.actions[actionIndex]?.type;
      failure.artifacts = artifacts;
      throw failure;
    } finally {
      await context.close();
      await browser.close();
    }
  }

  private async action(page: Page, action: AdapterAction, contract: SiteContract, values: DslExecutionInput["values"], extracts: Record<string, string>, timeout: number): Promise<number | undefined> {
    if (action.type === "goto") {
      const raw = action.url ?? requiredValue(values, action.valueFrom ?? "");
      const url = new URL(raw, entrypointBase(contract));
      assertAllowed(url, contract.policy.allowedHosts);
      const response = await page.goto(url.toString(), { waitUntil: "domcontentloaded", timeout });
      assertAllowed(new URL(page.url()), contract.policy.allowedHosts);
      return response?.status();
    }
    if (action.type === "fill") { await locator(page, action.target).fill(requiredValue(values, action.valueFrom), { timeout }); return; }
    if (action.type === "click") { await locator(page, action.target).click({ timeout }); return; }
    if (action.type === "waitFor") { await assertAssertion(page, action.assertion, timeout); return; }
    if (action.type === "assert") { await assertAssertion(page, action.assertion, timeout); return; }
    if (action.type === "extract") { extracts[action.saveAs] = (await locator(page, action.target).textContent({ timeout }) ?? "").trim(); return; }
    if (action.type === "screenshot") { await mkdir(process.env.PLATFORM_ARTIFACTS_DIR ?? "/tmp/veriflow-artifacts", { recursive: true }); await page.screenshot({ path: artifactPath(`${action.name}-${randomUUID()}.png`) }); return; }
    throw new DslExecutionError("unsupported_action", `Unsupported canary DSL action: ${action.type}`);
  }
}

function agentResponseStatusClass(status: number | undefined): "NONE" | "2XX" | "3XX" | "4XX" | "5XX" { if (!status) return "NONE"; if (status >= 200 && status < 300) return "2XX"; if (status >= 300 && status < 400) return "3XX"; if (status >= 400 && status < 500) return "4XX"; if (status >= 500 && status < 600) return "5XX"; return "NONE"; }

async function observeAgentPage(page: Page, domain: string, allowedHosts: string[], stage: AgentBusinessStage, registry: Map<string, AgentRegisteredControl>, completedActions: Map<string, AgentCompletedSemanticAction>, placementPreparation: AgentObservation["placementPreparation"], resolveValue: (ref: AgentRuntimeValueRef) => Promise<string>, evidenceRunId: string, knownValidationFacts: AgentValidationFact[], previousAction: AgentObservation["previousAction"], previousResult: AgentToolResult | null, placementCommitHistory: AgentObservation["placementCommitHistory"], nextIdentity: () => string): Promise<AgentObservation> {
  assertAllowed(new URL(page.url()), allowedHosts);
  const registrationMaterialization = await settleRegistrationMaterialization(page, stage);
  await Promise.all([...registry.values()].map((control) => control.handle.dispose().catch(() => undefined))); registry.clear();
  const forms: AgentObservation["forms"] = [];
  let formCaptchaMarkers = 0;
  const formLocators = page.locator("form");
  for (let formIndex = 0; formIndex < Math.min(await formLocators.count(), 8); formIndex += 1) {
    const form = formLocators.nth(formIndex); const formId = await stableAgentIdentity(form, nextIdentity()); const formControls: AgentControl[] = [];
    const method = ((await form.getAttribute("method")) || "GET").toUpperCase();
    const rawAction = await form.getAttribute("action"); const action = new URL(rawAction || page.url(), page.url()); assertAllowed(action, allowedHosts);
    const formDomId = await form.getAttribute("id");
    const selector = "input:not([type=hidden]),textarea,select,button,[contenteditable=true],[role=button]";
    const nodes = formDomId ? form.locator(selector).or(page.locator(`[form=${JSON.stringify(formDomId)}]`)) : form.locator(selector);
    for (let controlIndex = 0; controlIndex < Math.min(await nodes.count(), 96); controlIndex += 1) {
      const node = nodes.nth(controlIndex);
      const tag = await node.evaluate((element) => element.tagName.toLowerCase());
      const role = (await node.getAttribute("role") ?? "").toLowerCase();
      const type = ((await node.getAttribute("type")) || (tag === "input" ? "text" : tag === "button" ? "submit" : role === "button" ? "button" : await node.getAttribute("contenteditable") === "true" ? "contenteditable" : tag)).toLowerCase();
      const id = await stableAgentIdentity(node, nextIdentity()); const label = await semanticControlLabel(node); const name = cleanAgentText(await node.getAttribute("name") ?? ""); const disabled = await node.isDisabled().catch(() => false); const required = await node.getAttribute("required") !== null;
      const semanticRole = classifyAgentSemanticRole(label, type);
      const capabilities = await agentClipAapabilities(node, tag, type);
      const continuityRef = stage === "PLACING" && semanticRole === "WEBSITE" && placementPreparation?.websiteFilled ? "WEBSITE" : stage === "PLACING" && semanticRole === "WEBSITE_TITLE" && placementPreparation?.titleFilled ? "DISPLAY_NAME" : null;
      const completion = await agentClipAompletion(node, type, completedActions.get(id) ?? (continuityRef ? { tool: "FILL", controlId: id, valueRef: continuityRef } : undefined), resolveValue);
      const valueFingerprint = stage === "PLACING" && (semanticRole === "WEBSITE" || semanticRole === "WEBSITE_TITLE") ? await opaqueControlValueFingerprint(node, type) : undefined;
      const options = tag === "select" ? await observedSelectOptions(node) : undefined;
      const handle = await node.elementHandle(); if (!handle) continue;
      const formAssociation = await node.getAttribute("form") === formDomId && Boolean(formDomId) ? "FORM_ATTRIBUTE" as const : "OWNING_FORM" as const;
      const declarativeCommit = await observedDeclarativeFormCommit(node, type, method, page.url(), action.toString(), allowedHosts);
      const structuralContainer = await placementStructuralContainerEvidence(node, nextIdentity);
      const control: AgentControl = { id, kind: tag === "button" || role === "button" || ["submit", "button"].includes(type) ? "button" : "input", type, ...(name ? { name } : {}), label, ...(disabled ? { disabled: true } : {}), required, requiredSource: required ? "DOM" : "UNKNOWN", semanticRole, ...(declarativeCommit ? { declarativeCommit } : {}), ...(structuralContainer ? { structuralContainerId: structuralContainer.id, structuralContainerFingerprint: structuralContainer.fingerprint } : {}), ...(valueFingerprint ? { valueFingerprint } : {}), ...(options ? { options } : {}), capabilities, completion, formAssociation };
      control.formId = formId;
      const autosave = await observedAutosave(node, page.url(), allowedHosts);
      const commitAction = declarativeCommit?.actionPath ? new URL(declarativeCommit.actionPath, page.url()).toString() : action.toString();
      formControls.push(control); registry.set(id, { handle, type, capabilities, completion, required, serverBlocking: false, preferredOptionValue: options?.find((option) => option.value)?.value, formId, formMethod: declarativeCommit?.method ?? method, formAction: commitAction, ...(name ? { fieldName: name } : {}), ...(autosave ? { autosave } : {}) });
    }
    normalizeAgentFormSemanticRoles(formControls);
    normalizeAgentPublicationFormSemanticRoles(formControls, action.pathname, formDomId ?? undefined);
    const registrationCommit = registrationCommitContract(formId, method, formControls);
    if (registrationCommit) {
      const registered = registry.get(registrationCommit.controlId);
      if (registered) registered.registrationCommit = registrationCommit;
    }
    const captchaCount = await form.locator(CAPTCHA_SELECTOR).count();
    formCaptchaMarkers += captchaCount;
    const commitState = { dirty: (await form.getAttribute("data-dirty")) === "true", saveRequired: (await form.getAttribute("data-placement-commit-required")) === "true" };
    const candidate = { id: formId, method, actionPath: `${action.pathname}${action.search}`, controls: formControls, progress: agentFormProgress(formControls, 0, registrationCommit), ...(registrationCommit ? { registrationCommit } : {}), ...(commitState.dirty || commitState.saveRequired ? { commitState } : {}) };
    const semanticRole = deriveBusinessFormRole(candidate);
    if (semanticRole === "PROFILE") for (const control of formControls) if (control.semanticRole === "UNKNOWN" && /^(?:save|update|apply)(?:\s+profile)?$/iu.test(control.label)) control.semanticRole = "PROFILE_SAVE";
    const blockers = businessFormBlockers(cleanAgentText(await form.innerText().catch(() => "")), captchaCount > 0);
    const autosaveControl = formControls.find((control) => registry.get(control.id)?.autosave);
    const autosave = autosaveControl ? registry.get(autosaveControl.id)!.autosave! : null;
    forms.push({ ...candidate, actionSafe: true, semanticRole, blockers, ...(autosaveControl && autosave ? { autosave: { controlId: autosaveControl.id, trigger: autosave.trigger, method: autosave.method, actionPath: `${new URL(autosave.action).pathname}${new URL(autosave.action).search}`, currentEvidence: "DECLARED_SAME_ORIGIN_MUTATION" as const } } : {}) });
  }
  const pageActions: AgentControl[] = [];
  const standaloneButtons = page.locator("button:visible,[role=button]:visible");
  for (let index = 0; index < Math.min(await standaloneButtons.count(), 32); index += 1) {
    const node = standaloneButtons.nth(index);
    const owned = await node.evaluate((element) => Boolean(element.closest("form") || element.getAttribute("form"))).catch(() => true);
    if (owned) continue;
    const label = await semanticControlLabel(node);
    if (!label) continue;
    const id = await stableAgentIdentity(node, nextIdentity());
    const capabilities = await agentClipAapabilities(node, "button", "button");
    if (!capabilities.click) continue;
    const handle = await node.elementHandle();
    if (!handle) continue;
    const control: AgentControl = { id, kind: "button", type: "button", label, required: false, requiredSource: "UNKNOWN", semanticRole: "UNKNOWN", capabilities, completion: "UNKNOWN" };
    pageActions.push(control);
    registry.set(id, { handle, type: "button", capabilities, completion: "UNKNOWN", required: false, serverBlocking: false });
  }
  const links: AgentObservation["links"] = [];
  const anchors = page.locator("a[href]");
  for (let index = 0; index < Math.min(await anchors.count(), 32); index += 1) {
    const anchor = anchors.nth(index); const raw = await anchor.getAttribute("href"); if (!raw) continue;
    try { const url = new URL(raw, page.url()); assertAllowed(url, allowedHosts); const id = await stableAgentIdentity(anchor, nextIdentity()); const label = cleanAgentText(await anchor.innerText().catch(() => "")); links.push({ id, label, url: url.toString() }); } catch { /* external and unsafe links are omitted */ }
  }
  const contenteditableTexts = await rawControlTexts(page.locator("[contenteditable=true]"), 32);
  const maskControlText = (value: string) => cleanAgentText(contenteditableTexts.reduce((safe, text) => text ? safe.replaceAll(text, "[FILLED_CONTROL]") : safe, value));
  const bodyText = maskControlText(await page.locator("body").innerText().catch(() => ""));
  const rawValidationErrors = await boundedTexts(page.locator("[role=alert],.error,.errors,.validation-error,[aria-invalid=true]"), 16);
  const observedAt = new Date().toISOString();
  const currentIdentities = new Set(forms.map((form) => agentFormEvidenceIdentity(domain, page.url(), form)));
  const observedFacts = deriveAgentValidationFacts({ domain, currentUrl: page.url(), forms, validationErrors: rawValidationErrors, evidenceRunId, observedAt, serverSubmitObservation: previousAction?.tool === "CLICK" && previousResult?.ok === true && forms.some((form) => form.controls.some((control) => control.id === previousAction.controlId && control.type === "submit")) });
  const currentFacts = mergeAgentValidationFacts([
    ...knownValidationFacts.filter((fact) => canonicalAgentDomain(fact.domain) === canonicalAgentDomain(domain) && currentIdentities.has(fact.formIdentity)),
    ...observedFacts
  ]);
  const currentControls = new Map(forms.flatMap((form) => form.controls).map((control) => [control.id, control]));
  const completedSemanticActions = [...completedActions.values()].filter((action) => { const completion = currentControls.get(action.controlId)?.completion; return action.tool === "FILL" ? completion === "SATISFIED" : completion === "CHECKED"; }).slice(0, 32);
  const resolved = (fact: AgentValidationFact, formIdentity: string, control: AgentControl) => agentValidationResolution({ fact, domain, formIdentity, control, completedSemanticActions, currentEvidenceRunId: evidenceRunId, facts: currentFacts }) === "RESOLVED";
  for (const form of forms) {
    const identity = agentFormEvidenceIdentity(domain, page.url(), form);
    for (const control of form.controls) {
      const facts = currentFacts.filter((fact) => fact.formIdentity === identity && fact.role !== "UNKNOWN" && fact.role === control.semanticRole);
      const active = facts.filter((fact) => fact.active && !resolved(fact, identity, control));
      const serverRequired = facts.some((fact) => fact.code !== "FORM_VALIDATION_UNASSIGNED");
      control.required = Boolean(control.required || serverRequired);
      control.requiredSource = control.requiredSource === "DOM" && serverRequired ? "BOTH" : serverRequired ? "SERVER_VALIDATION" : control.requiredSource;
      control.validation = { codes: [...new Set(active.map((fact) => fact.code))], blocking: active.length > 0 };
      const registered = registry.get(control.id);
      if (registered) { registered.required = Boolean(control.required); registered.serverBlocking = active.length > 0; registered.completion = control.completion; }
    }
    const unassignedBlockers = currentFacts.filter((fact) => fact.formIdentity === identity && fact.role === "UNKNOWN" && fact.active).length;
    if (unassignedBlockers) for (const control of form.controls.filter((candidate) => candidate.type === "submit")) { const registered = registry.get(control.id); if (registered) registered.serverBlocking = true; }
    form.progress = agentFormProgress(form.controls, unassignedBlockers, form.registrationCommit);
  }
  const actions = [...forms.flatMap((form) => form.controls.filter((control) => control.capabilities.click)), ...pageActions];
  const resolvedFacts = currentFacts.map((fact) => ({ ...fact, active: fact.active && !forms.some((form) => { const identity = agentFormEvidenceIdentity(domain, page.url(), form); return identity === fact.formIdentity && form.controls.some((control) => control.semanticRole === fact.role && resolved(fact, identity, control)); }) }));
  const validationErrors = [...new Set([
    ...resolvedFacts.filter((fact) => fact.active).map((fact) => fact.code),
    ...observedFacts.filter((fact) => fact.role === "UNKNOWN" && !fact.controlId).map((fact) => fact.code)
  ])];
  const captchaMarkers = await page.locator(CAPTCHA_SELECTOR).count();
  const pageGlobalCaptcha = captchaMarkers > formCaptchaMarkers;
  const outsideFormText = cleanAgentText(await page.locator("body").evaluate((body) => { const copy = body.cloneNode(true) as HTMLElement; copy.querySelectorAll("form").forEach((form) => form.remove()); return copy.innerText; }).catch(() => ""));
  const pageBlockers = businessFormBlockers(outsideFormText, pageGlobalCaptcha);
  const captchaFormIds = forms.filter((form) => form.blockers?.includes("CAPTCHA")).map((form) => form.id);
  const captchaEvidence = [...(pageGlobalCaptcha ? ["page-global"] : []), ...captchaFormIds.map((id) => `form:${id}`)];
  const authEvidence = [...new Set([...(["dashboard", "profile", "logout", "sign out"].filter((marker) => bodyText.toLowerCase().includes(marker))), ...await currentAuthControlEvidence(page)])];
  const pageType = inferAgentPageType(page.url(), forms, bodyText);
  const selectionInput = { domain, currentUrl: page.url(), businessStage: stage, pageType, forms } as AgentObservation;
  const active = selectActiveBusinessForm(selectionInput);
  const activeBusinessForm = active ? { formId: active.form.id, semanticRole: active.semanticRole, fingerprint: active.fingerprint, blockers: active.form.blockers ?? [], ignoredFormIds: forms.filter((form) => form.id !== active.form.id).map((form) => form.id) } : null;
  const maskValidation = (value: string) => rawValidationErrors.reduce((safe, error) => error ? safe.replaceAll(error, "[VALIDATION]") : safe, value);
  const dialogs = await page.locator("[role=dialog]:visible,[aria-modal=true]:visible").evaluateAll((elements) => elements.slice(0, 8).map((element) => ({ role: element.getAttribute("aria-modal") === "true" ? "MODAL" as const : "DIALOG" as const, label: `${element.getAttribute("aria-label") ?? ""} ${(element as HTMLElement).innerText ?? ""}`.replace(/\s+/gu, " ").trim().slice(0, 240) }))).catch(() => [] as NonNullable<AgentObservation["dialogs"]>);
  return { domain, currentUrl: page.url(), businessStage: stage, pageType, forms, activeBusinessForm, pageBlockers, actions, completedSemanticActions, validationFacts: resolvedFacts, links, validationErrors, authEvidence, captcha: { state: captchaEvidence.length ? "PRESENT" : "ABSENT", evidence: captchaEvidence, formIds: captchaFormIds, pageGlobal: pageGlobalCaptcha }, relevantText: [maskValidation(bodyText), ...await boundedTexts(page.locator("h1,h2,main,p"), 24).then((texts) => texts.map((text) => maskValidation(maskControlText(text))))].filter(Boolean).slice(0, 32), previousAction, previousResult, ...(registrationMaterialization ? { registrationMaterialization } : {}), ...(dialogs.length ? { dialogs } : {}), ...(placementPreparation ? { placementPreparation } : {}), ...(placementCommitHistory ? { placementCommitHistory } : {}) };
}

async function settleRegistrationMaterialization(page: Page, stage: AgentBusinessStage): Promise<AgentObservation["registrationMaterialization"]> {
  if (!registrationRoute(page.url()) && !(stage === "REGISTERING" && new URL(page.url()).pathname === "/")) return undefined;
  const started = Date.now();
  let previous = await registrationMaterializationSignal(page);
  let observations = 1;
  let changes = 0;
  while (!previous.ready && Date.now() - started < AGENT_REGISTRATION_MATERIALIZATION_BUDGET_MS) {
    await page.waitForTimeout(Math.min(AGENT_REGISTRATION_MATERIALIZATION_POLL_MS, AGENT_REGISTRATION_MATERIALIZATION_BUDGET_MS - (Date.now() - started)));
    const current = await registrationMaterializationSignal(page);
    observations += 1;
    if (current.fingerprint !== previous.fingerprint) changes += 1;
    previous = current;
  }
  return { status: previous.ready ? "READY" : "EXHAUSTED", observations, changes, durationMs: Date.now() - started };
}

async function registrationMaterializationSignal(page: Page) {
  const forms = page.locator("form:visible");
  let registrationForms = 0;
  for (let index = 0; index < Math.min(await forms.count(), 8); index += 1) {
    const form = forms.nth(index);
    const controls = await form.locator("input:visible,textarea:visible,select:visible,button:visible,[role=button]:visible").count();
    const semantic = `${await form.getAttribute("action") ?? ""} ${await form.innerText().catch(() => "")}`;
    if (controls > 0 && REGISTRATION_ENTRY_SEMANTICS.test(semantic)) registrationForms += 1;
  }
  const dialogs = await page.locator("[role=dialog]:visible,[aria-modal=true]:visible").count();
  const entryLabels = await page.locator("a[href]:visible,button:visible,[role=button]:visible,input[type=submit]:visible").allInnerTexts().catch(() => [] as string[]);
  const registrationEntries = entryLabels.filter((label) => REGISTRATION_ENTRY_SEMANTICS.test(label)).length;
  const visibleControls = await page.locator("input:visible,textarea:visible,select:visible,button:visible,[role=button]:visible,a[href]:visible").count();
  return { ready: registrationForms > 0 || registrationEntries > 0 || dialogs > 0, fingerprint: `${registrationForms}:${registrationEntries}:${dialogs}:${visibleControls}` };
}

function registrationCommitContract(formId: string, method: string, controls: AgentControl[]): RegistrationCommitContract | undefined {
  const credentialControls = controls.filter((control) => ["EMAIL", "USERNAME", "PASSWORD", "PASSWORD_CONFIRMATION"].includes(control.semanticRole ?? "") && control.capabilities.fill);
  if (!credentialControls.some((control) => control.semanticRole === "EMAIL") || !credentialControls.some((control) => control.semanticRole === "PASSWORD")) return undefined;
  const candidates = controls.filter((control) => control.capabilities.click && control.formAssociation && REGISTRATION_ENTRY_SEMANTICS.test(control.label));
  if (candidates.length !== 1) return undefined;
  const control = candidates[0]!;
  const native = control.type === "submit" && method.toUpperCase() === "POST";
  const declarative = Boolean(control.declarativeCommit?.serializesOwningForm);
  const commitKind: RegistrationCommitContract["commitKind"] = native ? "NATIVE_FORM_SUBMIT" : declarative ? "DECLARATIVE_BUTTON_SUBMIT" : "JS_BOUND_OWNED_ACCOUNT_ACTION";
  const satisfied = credentialControls.every((field) => field.completion === "SATISFIED");
  return {
    surfaceId: formId,
    ownerId: formId,
    controlId: control.id,
    commitKind,
    sameOrigin: true,
    current: true,
    supported: true,
    structuralEvidence: [control.formAssociation ?? "OWNING_FORM", "REGISTRATION_CREDENTIAL_CONTROLS", "UNIQUE_ACCOUNT_ACTION"],
    declarativeEvidence: control.declarativeCommit ? [control.declarativeCommit.evidence] : [],
    postFillEvidence: native ? "NOT_REQUIRED" : satisfied ? "REQUIRED_FIELDS_SATISFIED" : "AWAITING_REQUIRED_FIELDS",
    confidence: native || declarative ? 1 : .95,
    reasonCode: native ? "CURRENT_NATIVE_FORM_SUBMIT" : declarative ? "CURRENT_DECLARATIVE_ACCOUNT_ACTION" : "CURRENT_OWNED_JS_ACCOUNT_ACTION"
  };
}

const REGISTRATION_ENTRY_SEMANTICS = /\b(?:register|registration|sign[ -]?up|create(?:[ -]+(?:a|an|new|your))?[ -]+account|join|new[ -]?account)\b/iu;

function registrationRoute(raw: string) {
  const url = new URL(raw); const path = url.pathname.toLowerCase();
  return path.split("/").filter(Boolean).some((segment) => ["signup", "sign-up", "register", "registration", "create-account"].includes(segment)) || [...url.searchParams.entries()].some(([key, value]) => ["action", "mode", "view", "route", "tab"].includes(key.toLowerCase()) && /^(?:register|registration|signup|sign-up|create-account)$/iu.test(value));
}

async function clickWithReadOnlyBoundary(page: Page, handle: ElementHandle<HTMLElement | SVGElement>) {
  let blocked = false;
  const handler = async (route: Route) => {
    if (!["GET", "HEAD", "OPTIONS"].includes(route.request().method())) { blocked = true; await route.abort("blockedbyclient"); return; }
    await route.fallback();
  };
  await page.route("**/*", handler);
  try { await handle.click({ timeout: 8_000 }).catch((error) => { if (!blocked) throw error; }); if (!blocked) await page.waitForTimeout(250); }
  finally { await page.unroute("**/*", handler); }
  return blocked;
}

const CAPTCHA_SELECTOR = "iframe[src*='captcha' i],[class*='captcha' i],[id*='captcha' i],[data-sitekey]";
function businessFormBlockers(text: string, captcha: boolean): AgentBusinessFormBlocker[] {
  const blockers: AgentBusinessFormBlocker[] = [];
  if (captcha) blockers.push("CAPTCHA");
  if (/\b(?:2fa|mfa|two[ -]?factor|one[ -]?time|verification code|authenticator|sms code)\b/iu.test(text)) blockers.push("MFA");
  if (/\b(?:phone|mobile|telephone|sms|text message)\b/iu.test(text)) blockers.push("PHONE");
  if (/\b(?:payment|credit.?card|card.?number|billing|checkout)\b/iu.test(text)) blockers.push("PAYMENT");
  return blockers;
}

async function semanticControlLabel(node: Locator) {
  const labels = await node.evaluate((element) => element instanceof HTMLInputElement || element instanceof HTMLSelectElement || element instanceof HTMLTextAreaElement ? Array.from(element.labels ?? []).map((label) => { const copy = label.cloneNode(true) as HTMLElement; copy.querySelectorAll("input,select,textarea,button").forEach((control) => control.remove()); return copy.textContent || ""; }).join(" ") : "");
  const type = ((await node.getAttribute("type")) || "").toLowerCase();
  const direct = (await node.getAttribute("aria-label")) || labels || (await node.getAttribute("placeholder")) || (await node.getAttribute("name")) || (["submit", "button"].includes(type) ? await node.getAttribute("value") : null);
  if (direct) {
    const clean = cleanAgentText(direct);
    if (classifyAgentSemanticRole(clean, type) !== "UNKNOWN") return clean;
    return cleanAgentText([clean, await node.getAttribute("id"), await node.getAttribute("autocomplete")].filter(Boolean).join(" "));
  }
  if (await node.getAttribute("contenteditable") === "true") return "Content editable";
  return cleanAgentText(await node.evaluate((element) => element instanceof HTMLInputElement && element.labels?.length ? Array.from(element.labels).map((label) => label.textContent || "").join(" ") : element.textContent || ""));
}
async function observedSelectOptions(node: Locator) {
  const options: Array<{ value: string; label: string }> = [];
  const locators = node.locator("option");
  for (let index = 0; index < Math.min(await locators.count(), 16); index += 1) {
    const option = locators.nth(index);
    if (await option.isDisabled().catch(() => true)) continue;
    const value = cleanAgentText(await option.getAttribute("value") ?? "");
    const label = cleanAgentText(await option.innerText().catch(() => ""));
    if (value && label) options.push({ value, label });
  }
  return options;
}
async function boundedTexts(nodes: Locator, max: number) { const result: string[] = []; for (let index = 0; index < Math.min(await nodes.count(), max); index += 1) { const value = cleanAgentText(await nodes.nth(index).innerText().catch(() => "")); if (value && !result.includes(value)) result.push(value); } return result; }
async function rawControlTexts(nodes: Locator, max: number) { const result: string[] = []; for (let index = 0; index < Math.min(await nodes.count(), max); index += 1) { const value = await nodes.nth(index).innerText().catch(() => ""); if (value && !result.includes(value)) result.push(value); } return result; }
function cleanAgentText(value: string) { return value.replace(/\s+/g, " ").trim().slice(0, 500); }
async function placementStructuralContainerEvidence(node: Locator, nextIdentity: () => string) {
  const container = node.locator("xpath=ancestor::*[self::fieldset or @role='group' or @data-placement-group][1]");
  if (await container.count() !== 1) return undefined;
  const id = await stableAgentIdentity(container, nextIdentity());
  return { id, fingerprint: await placementStructuralContainerFingerprint(node) };
}
async function placementStructuralContainerFingerprint(node: Locator) {
  const container = node.locator("xpath=ancestor::*[self::fieldset or @role='group' or @data-placement-group][1]");
  if (await container.count() !== 1) return undefined;
  const semantic = await container.evaluate((element) => ({
    tag: element.tagName.toLowerCase(),
    role: element.getAttribute("role") ?? "",
    group: element.getAttribute("data-placement-group") ?? "",
    classes: Array.from(element.classList).sort().slice(0, 8),
    fields: Array.from(element.querySelectorAll("input,textarea,select,button")).slice(0, 16).map((field) => ({ tag: field.tagName.toLowerCase(), type: field.getAttribute("type") ?? "", name: field.getAttribute("name") ?? "", role: field.getAttribute("role") ?? "" })),
  }));
  return createHash("sha256").update(JSON.stringify(semantic)).digest("hex").slice(0, 24);
}
function sameAgentEndpoint(raw: string, expected: string | undefined) { try { const actual = new URL(raw); const target = expected ? new URL(expected) : null; return Boolean(target && actual.origin === target.origin && actual.pathname === target.pathname); } catch { return false; } }
function sameOriginAgentMutationRequest(method: string, raw: string, currentUrl: string) { try { return ["POST", "PUT", "PATCH"].includes(method) && new URL(raw).origin === new URL(currentUrl).origin; } catch { return false; } }
function sameAgentMutationRequest(method: string, raw: string, expected: string | undefined, expectedMethod?: string) { try { const actual = new URL(raw); const target = expected ? new URL(expected) : null; return Boolean(target && (!expectedMethod || method === expectedMethod) && ["POST", "PUT", "PATCH"].includes(method) && actual.origin === target.origin && actual.pathname === target.pathname && actual.search === target.search); } catch { return false; } }
async function observedDeclarativeFormCommit(node: Locator, type: string, formMethod: string, currentUrl: string, formAction: string, allowedHosts: string[]): Promise<AgentControl["declarativeCommit"] | undefined> {
  const safeCommit = (method: string, rawAction: string, evidence: NonNullable<AgentControl["declarativeCommit"]>["evidence"]) => {
    if (!["POST", "PUT", "PATCH"].includes(method)) return undefined;
    try {
      const action = new URL(rawAction, currentUrl); const current = new URL(currentUrl); assertAllowed(action, allowedHosts);
      return action.origin === current.origin ? { method: method as "POST" | "PUT" | "PATCH", actionPath: `${action.pathname}${action.search}`, serializesOwningForm: true as const, evidence } : undefined;
    } catch { return undefined; }
  };
  if (type === "submit" && ["POST", "PUT", "PATCH"].includes(formMethod)) return safeCommit(formMethod, formAction, "NATIVE_FORM_SUBMIT");
  const declaredSerializer = (await node.getAttribute("data-form-serializer") ?? "").toLowerCase();
  const declaredMethod = (await node.getAttribute("formmethod") ?? await node.getAttribute("data-method") ?? await node.getAttribute("data-request-method") ?? "").toUpperCase();
  const declaredAction = await node.getAttribute("formaction") ?? await node.getAttribute("data-action") ?? await node.getAttribute("data-url") ?? await node.getAttribute("data-endpoint");
  if (["current", "form", "owning-form", "formdata"].includes(declaredSerializer) && declaredAction) return safeCommit(declaredMethod, declaredAction, "CURRENT_DYNAMIC_FORM_SERIALIZER");
  const handler = (await node.getAttribute("onclick") ?? "").toLowerCase();
  const method = (handler.match(/(?:method|type)\s*:\s*['"](post|put|patch)['"]/u)?.[1] ?? (/\$\.post\s*\(/u.test(handler) ? "post" : "")).toUpperCase();
  const serializesForm = /\bformdata\s*\(/u.test(handler) || /\.serialize(?:array)?\s*\(/u.test(handler);
  if (!method || !serializesForm || !/\b(?:fetch|xmlhttprequest)\b|\$\.(?:ajax|post)\s*\(/u.test(handler)) return undefined;
  return safeCommit(method, formAction, "INLINE_FORMDATA_MUTATION");
}
async function observedAutosave(node: Locator, currentUrl: string, allowedHosts: string[]): Promise<AgentRegisteredControl["autosave"] | undefined> {
  if ((await node.getAttribute("data-autosave"))?.toUpperCase() !== "BLUR") return undefined;
  const method = (await node.getAttribute("data-autosave-method"))?.toUpperCase();
  const rawAction = await node.getAttribute("data-autosave-action");
  if (!rawAction || !method || !["POST", "PUT", "PATCH"].includes(method)) return undefined;
  try {
    const action = new URL(rawAction, currentUrl); const current = new URL(currentUrl); assertAllowed(action, allowedHosts);
    return action.origin === current.origin ? { trigger: "BLUR", method: method as "POST" | "PUT" | "PATCH", action: action.toString() } : undefined;
  } catch { return undefined; }
}
function placementCommitEvidence(actionId: string, ownership: AgentPlacementCommitEvidence["ownership"], method: string, rawEndpoint: string, dispatched: boolean, status?: number, businessMutationDelta: 0 | 1 = 0): AgentPlacementCommitEvidence {
  const endpoint = new URL(rawEndpoint).pathname;
  return { actionId, ownership, commitPhase: "COMMIT", method: method as AgentPlacementCommitEvidence["method"], endpoint, dispatched, responseClass: agentResponseStatusClass(status), businessMutationDelta };
}
function placementNotDispatched(placementCommitEvidence?: AgentPlacementCommitEvidence): AgentToolResult { return { ok: false, code: "PLACEMENT_MUTATION_NOT_DISPATCHED", detail: "the accepted placement action produced no exact same-origin mutating request", retrySameAction: false, ...(placementCommitEvidence ? { placementCommitEvidence } : {}), mutation: { mutationIntent: "PLACEMENT_WRITE", dispatched: false, registrationCounterDelta: 0, loginCounterDelta: 0, placementCounterDelta: 0, guardCode: "PLACEMENT_MUTATION_NOT_DISPATCHED" } }; }
function localGroupTransition(transition: StructuredGroupActionTransition): AgentToolResult { return { ok: true, code: "COMPLETED", detail: "PLACEMENT_FORM_COMMIT_REQUIRED", placementCommit: { verdict: "FORM_COMMIT_REQUIRED", groupActionOutcome: "GROUP_LOCAL_TRANSITION_PROVEN", groupMutationDispatched: false, beforeRowCount: transition.beforeRowCount, afterRowCount: transition.afterRowCount, evidence: transition.evidence }, mutation: { mutationIntent: "PLACEMENT_WRITE", dispatched: false, registrationCounterDelta: 0, loginCounterDelta: 0, placementCounterDelta: 0 } }; }
function failedGroupTransition(transition: StructuredGroupActionTransition): AgentToolResult {
  const noEffect = transition.verdict === "GROUP_ACTION_NO_EFFECT";
  const verdict = noEffect ? "GROUP_ACTION_NO_EFFECT" as const : "GROUP_ACTION_AMBIGUOUS" as const;
  const code = noEffect ? "PLACEMENT_GROUP_ACTION_NO_EFFECT" : "PLACEMENT_GROUP_TRANSITION_AMBIGUOUS";
  return { ok: false, code, detail: noEffect ? "the group action produced no relevant current structural or commit-state transition" : "the group action changed current state without one causal prepared-group successor", retrySameAction: false, placementCommit: { verdict, groupActionOutcome: verdict, groupMutationDispatched: false, beforeRowCount: transition.beforeRowCount, afterRowCount: transition.afterRowCount, evidence: transition.evidence }, mutation: { mutationIntent: "PLACEMENT_WRITE", dispatched: false, registrationCounterDelta: 0, loginCounterDelta: 0, placementCounterDelta: 0, guardCode: code } };
}
function placementPersistenceFailure(code: "PLACEMENT_PERSISTENCE_UNPROVEN" | "PLACEMENT_TARGET_MISMATCH", placementCommitEvidence?: AgentPlacementCommitEvidence): AgentToolResult { return { ok: false, code, detail: code === "PLACEMENT_TARGET_MISMATCH" ? "fresh reload did not contain exactly one expected target" : "fresh reload did not prove the expected target", retrySameAction: false, ...(placementCommitEvidence ? { placementCommitEvidence } : {}), mutation: { mutationIntent: "PLACEMENT_WRITE", dispatched: true, registrationCounterDelta: 0, loginCounterDelta: 0, placementCounterDelta: 1, guardCode: code } }; }
async function provePlacementPersistence(page: Page, target: string, fieldName: string | undefined, beforeUrl: string, metrics: { navigations: number }, response?: Response | null, continuity?: ReturnType<typeof assessStructuredPlacement>["continuity"], containerFingerprint?: string): Promise<AgentPlacementPersistence | "PLACEMENT_PERSISTENCE_UNPROVEN" | "PLACEMENT_TARGET_MISMATCH"> {
  try {
    await response?.finished().catch(() => undefined);
    if (page.url() === beforeUrl) await page.waitForURL((url) => url.toString() !== beforeUrl, { timeout: 3_000 }).catch(() => undefined);
    await page.waitForTimeout(250);
    await page.reload({ waitUntil: "domcontentloaded", timeout: AGENT_NAVIGATION_TIMEOUT_MS }); metrics.navigations += 1;
    const exactTargetCount = await exactTargetOccurrences(page, target);
    if (fieldName && continuity?.verdict === "PREPARED_GROUP_REBOUND" && continuity.selectedRowOrdinal !== undefined) {
      const preparedTargetCount = await preparedRowTargetOccurrences(page, target, fieldName, continuity.selectedRowOrdinal, containerFingerprint);
      if (preparedTargetCount === 1) return { status: "PROVEN", evidence: "EXACT_TARGET_AFTER_RELOAD", exactTargetCount: 1, globalTargetMatches: exactTargetCount, preparedRowOrdinal: continuity.selectedRowOrdinal, finalPath: new URL(page.url()).pathname };
      if (preparedTargetCount > 1) return "PLACEMENT_TARGET_MISMATCH";
    }
    if (exactTargetCount === 1) return { status: "PROVEN", evidence: "EXACT_TARGET_AFTER_RELOAD", exactTargetCount: 1, finalPath: new URL(page.url()).pathname };
    if (exactTargetCount > 1 || fieldName && await namedFieldHasDifferentValue(page, fieldName, target)) return "PLACEMENT_TARGET_MISMATCH";
    return "PLACEMENT_PERSISTENCE_UNPROVEN";
  } catch { return "PLACEMENT_PERSISTENCE_UNPROVEN"; }
}
async function preparedRowTargetOccurrences(page: Page, target: string, fieldName: string, ordinal: number, containerFingerprint?: string) {
  const expected = normalizedComparableUrl(target); if (!expected) return 0;
  const nodes = page.locator("input[name],textarea[name]"); const allNamed: Locator[] = []; const structural: Locator[] = [];
  for (let index = 0; index < Math.min(await nodes.count(), 160); index += 1) {
    const node = nodes.nth(index); if (await node.getAttribute("name") !== fieldName) continue;
    allNamed.push(node);
    if (containerFingerprint && await placementStructuralContainerFingerprint(node) === containerFingerprint) structural.push(node);
  }
  const candidates = structural.length ? structural : allNamed[ordinal] ? [allNamed[ordinal]!] : [];
  let count = 0;
  for (const node of candidates) { const value = await node.inputValue().catch(() => ""); if (normalizedComparableUrl(value, page.url()) === expected) count += 1; }
  return count;
}
async function exactTargetOccurrences(page: Page, target: string) {
  const expected = normalizedComparableUrl(target); if (!expected) return 0;
  const nodes = page.locator("input,textarea,a[href]"); let count = 0;
  for (let index = 0; index < Math.min(await nodes.count(), 160); index += 1) {
    const node = nodes.nth(index); const tag = await node.evaluate((element) => element.tagName.toLowerCase());
    const raw = tag === "a" ? await node.getAttribute("href") : await node.inputValue().catch(() => null);
    if (raw && normalizedComparableUrl(raw, page.url()) === expected) count += 1;
  }
  return count;
}
async function namedFieldHasDifferentValue(page: Page, fieldName: string, target: string) {
  const expected = normalizedComparableUrl(target); const nodes = page.locator("input[name],textarea[name]");
  for (let index = 0; index < Math.min(await nodes.count(), 160); index += 1) {
    const node = nodes.nth(index); if (await node.getAttribute("name") !== fieldName) continue;
    const value = await node.inputValue().catch(() => ""); if (value && normalizedComparableUrl(value, page.url()) !== expected) return true;
  }
  return false;
}
function normalizedComparableUrl(raw: string, base?: string) { try { const url = new URL(raw, base); if (!/^https?:$/u.test(url.protocol) || url.username || url.password) return null; url.hash = ""; return url.toString(); } catch { return null; } }
async function agentPageState(page: Page) { const visibleControls = await page.locator("input:visible,textarea:visible,select:visible,button:visible,a:visible").count(); const text = cleanAgentText(await page.locator("body").innerText().catch(() => "")); return createHash("sha256").update(page.url()).update(text).update(String(visibleControls)).digest("hex"); }
export function inferAgentPageType(url: string, forms: AgentObservation["forms"], text: string): AgentObservation["pageType"] {
  const current = new URL(url); const path = current.pathname.toLowerCase(); const route = `${path} ${current.search}`; const segments = path.split("/").filter(Boolean); const value = text.toLowerCase();
  const controls = forms.flatMap((form) => form.controls); const submitLabels = controls.filter((control) => control.type === "submit").map((control) => control.label.toLowerCase());
  if (segments.some((segment) => ["signup", "sign-up", "register", "registration", "create-account"].includes(segment)) || /[?&](?:action|mode|view|route|tab)=(?:register|registration|signup|sign-up|create-account)(?:&|$)/u.test(route)) return "REGISTRATION";
  if (segments.some((segment) => ["login", "log-in", "signin", "sign-in"].includes(segment)) || /[?&](?:action|mode|view|route|tab)=(?:login|log-in|signin|sign-in)(?:&|$)/u.test(route)) return "LOGIN";
  if (forms.some((form) => deriveBusinessFormRole(form) === "PROFILE")) return "PROFILE";
  if (submitLabels.some((label) => /^(?:sign up|create account|register|registration)$/u.test(label)) || /\b(?:sign up|create account|registration)\b/u.test(value) && !/\b(?:log in|sign in)\b/u.test(value)) return "REGISTRATION";
  if (submitLabels.some((label) => /^(?:log in|login|sign in)$/u.test(label)) || /\b(?:log in|sign in)\b/u.test(value) || controls.some((control) => control.semanticRole === "PASSWORD")) return "LOGIN";
  const mutationForm = forms.some((form) => form.method === "POST" && form.controls.some((control) => control.type === "submit"));
  if (/\bpublic profile\b/u.test(value) && !mutationForm) return "PUBLIC_PROFILE";
  if (/\b(?:edit profile|settings|website)\b/u.test(`${path} ${value}`)) return "PROFILE";
  return "UNKNOWN";
}
export function classifyAgentSemanticRole(label: string, type?: string): AgentSemanticRole {
  const value = label.toLowerCase();
  if (/\b(?:verification|confirmation|activation|security)\s*(?:code|otp)\b|\b(?:code|otp)\b.*\b(?:email|verify|confirm|activate)\b/u.test(value)) return "EMAIL_VERIFICATION_CODE";
  if (/\busername\b.*\bemail\b|\bemail\b.*\busername\b/u.test(value)) return "LOGIN_IDENTIFIER";
  if (type === "email") return "EMAIL";
  if (type === "password" && /(?:again|confirm|confirmation|repeat)/u.test(value)) return "PASSWORD_CONFIRMATION";
  if (type === "password") return "PASSWORD";
  if (["button", "submit"].includes(type ?? "") && /(?:\b(?:add|create)\b.*\b(?:website|web\s*site|link)\b|\b(?:website|web\s*site|link)\b.*\b(?:add|create)\b)/u.test(value)) return "WEBSITE_ADD";
  if (["button", "submit"].includes(type ?? "") && /(?:\b(?:save|update|apply)\b.*\b(?:website|web\s*site|link)\b|\b(?:website|web\s*site|link)\b.*\b(?:save|update|apply)\b)/u.test(value)) return "WEBSITE_SAVE";
  if ((!type || ["url", "text", "search", "textarea", "contenteditable"].includes(type)) && /(?:\b(?:title|label|name)\b.*\b(?:website|web\s*site|link)\b|\b(?:website|web\s*site|link)\b.*\b(?:title|label|name)\b)/u.test(value)) return "WEBSITE_TITLE";
  const candidates: AgentSemanticRole[] = [];
  if (/\bemail\b/u.test(value)) candidates.push("EMAIL");
  if (/\bprofile\s*(?:address|url|slug)\b|\bpublic\s*(?:address|url|slug)\b/u.test(value)) candidates.push("PROFILE_ADDRESS");
  if (/\b(?:username|user name|handle)\b/u.test(value)) candidates.push("USERNAME");
  if (/\b(?:display name|full name)\b|^name$/u.test(value.trim())) candidates.push("DISPLAY_NAME");
  if (/\b(?:website|homepage|home page)\b/u.test(value) && (!type || ["url", "text", "search", "textarea", "contenteditable"].includes(type))) candidates.push("WEBSITE");
  if (/\b(?:country|nation|location)\b/u.test(value)) candidates.push("COUNTRY");
  if (/\b(?:category|account type|business type|user type)\b/u.test(value)) candidates.push("CATEGORY");
  const roles = [...new Set(candidates)];
  return roles.length === 1 ? roles[0]! : "UNKNOWN";
}
export function normalizeAgentPublicationFormSemanticRoles(controls: AgentControl[], actionPath: string, formId?: string) {
  const semantic = classifyFormSemantic({
    actionPath,
    formId,
    fields: controls.filter((control) => control.kind !== "button").map((control) => ({ name: control.name, label: control.label, type: control.type })),
    buttons: controls.filter((control) => control.kind === "button").map((control) => control.label),
  });
  if (semantic !== "PLACEMENT") return controls;
  const content = controls.filter((control) => control.kind !== "button" && control.semanticRole === "UNKNOWN" && isPlacementContentField({ name: control.name, label: control.label, type: control.type }));
  if (content.length === 1) content[0]!.semanticRole = "WEBSITE";
  return controls;
}
export function normalizeAgentFormSemanticRoles(controls: AgentControl[]) {
  const passwords = controls.filter((control) => control.type === "password" && control.semanticRole === "PASSWORD");
  if (passwords.length === 2 && controls.some((control) => control.semanticRole === "EMAIL")) passwords[1]!.semanticRole = "PASSWORD_CONFIRMATION";
  return controls;
}
export function agentFormEvidenceIdentity(domain: string, currentUrl: string, form: Pick<AgentObservation["forms"][number], "method" | "actionPath">) {
  return createHash("sha256").update(JSON.stringify({ domain: canonicalAgentDomain(domain), pagePath: new URL(currentUrl).pathname, method: form.method.toUpperCase(), actionPath: form.actionPath })).digest("hex");
}
export function deriveAgentValidationFacts(input: { domain: string; currentUrl: string; forms: AgentObservation["forms"]; validationErrors: string[]; evidenceRunId: string; observedAt: string; serverSubmitObservation?: boolean }): AgentValidationFact[] {
  const controls = input.forms.flatMap((form) => form.controls.map((control) => ({ control, form })));
  return input.validationErrors.slice(0, 16).map((message) => {
    const role = validationRole(message, controls.map(({ control }) => control));
    const matched = role === "UNKNOWN" ? undefined : controls.find(({ control }) => normalizedAgentSemanticRole(control) === role);
    const formIdentity = matched ? agentFormEvidenceIdentity(input.domain, input.currentUrl, matched.form) : createHash("sha256").update(`${input.domain}|${new URL(input.currentUrl).pathname}|unassigned`).digest("hex");
    const parsedCode = validationCode(message, role);
    const code = input.serverSubmitObservation && parsedCode === "REQUIRED" && matched?.control.completion === "SATISFIED" ? "SERVER_REJECTED_SATISFIED_CONTROL" as const : parsedCode;
    return { domain: input.domain, formIdentity, evidenceRunId: input.evidenceRunId, observedAt: input.observedAt, role, code, active: Boolean(matched), ...(matched ? { controlId: matched.control.id } : {}) };
  });
}
function validationRole(message: string, controls: AgentControl[]): AgentSemanticRole {
  const value = message.toLowerCase(); const candidates: AgentSemanticRole[] = [];
  if (/\bemail\b/u.test(value)) candidates.push("EMAIL");
  if (/\bprofile\s*(?:address|url|slug)\b|\bpublic\s*(?:address|url|slug)\b/u.test(value)) candidates.push("PROFILE_ADDRESS");
  if (/\b(?:username|user name|handle)\b/u.test(value)) candidates.push("USERNAME");
  if (/\b(?:password again|confirm(?:ation)? password|repeat password)\b/u.test(value)) candidates.push("PASSWORD_CONFIRMATION"); else if (/\bpassword\b/u.test(value)) candidates.push("PASSWORD");
  if (/\b(?:display name|full name)\b/u.test(value)) candidates.push("DISPLAY_NAME");
  if (/\b(?:website|homepage|home page)\b/u.test(value)) candidates.push("WEBSITE");
  if (/\b(?:country|nation|location)\b/u.test(value)) candidates.push("COUNTRY");
  if (/\b(?:category|account type|business type|user type)\b/u.test(value)) candidates.push("CATEGORY");
  const observed = [...new Set(candidates)].filter((role) => controls.some((control) => normalizedAgentSemanticRole(control) === role));
  return observed.length === 1 ? observed[0]! : "UNKNOWN";
}
function normalizedAgentSemanticRole(control: AgentControl) { return control.semanticRole ?? classifyAgentSemanticRole(control.label, control.type); }
function validationCode(message: string, role: AgentSemanticRole): AgentValidationCode {
  const value = message.toLowerCase();
  if (role === "EMAIL" && /(?:already (?:been )?registered|already exists|already in use|has been taken)/u.test(value)) return "EMAIL_ALREADY_REGISTERED";
  if (/(?:too short|at least|min(?:imum)?\s+\d+)/u.test(value)) return "TOO_SHORT";
  if (/(?:too long|at most|max(?:imum)?\s+\d+)/u.test(value)) return "TOO_LONG";
  if (/(?:already taken|already in use|not available)/u.test(value)) return "ALREADY_TAKEN";
  if (/(?:required|please (?:enter|provide)|cannot be (?:blank|empty)|must be provided)/u.test(value)) return "REQUIRED";
  if (/(?:invalid|not valid|format)/u.test(value)) return "INVALID_FORMAT";
  return "FORM_VALIDATION_UNASSIGNED";
}
function mergeAgentValidationFacts(facts: AgentValidationFact[]) { return materializeAgentValidationFacts(facts); }
function canonicalAgentDomain(value: string) { return value.toLowerCase().replace(/^www\./u, ""); }
async function agentCookieSnapshot(context: BrowserContext, allowedHosts: string[]) {
  const allowed = new Set(allowedHosts.map(canonicalAgentDomain));
  const cookies = (await context.cookies()).filter((cookie) => allowed.has(canonicalAgentDomain(cookie.domain.replace(/^\./u, ""))));
  const names = [...new Set(cookies.map((cookie) => cookie.name))].sort();
  const state = cookies.map((cookie) => `${cookie.domain}|${cookie.path}|${cookie.name}|${cookie.value}`).sort();
  return { count: cookies.length, nameFingerprint: createHash("sha256").update(names.join("\n")).digest("hex"), stateFingerprint: createHash("sha256").update(state.join("\n")).digest("hex") };
}
async function currentAuthControlEvidence(page: Page) {
  return page.locator("a[href],button,[role='button']").evaluateAll((elements) => {
    const evidence = new Set<string>();
    for (const element of elements) {
      const node = element as HTMLElement;
      const style = getComputedStyle(node);
      if (style.display === "none" || style.visibility === "hidden" || node.getClientRects().length === 0) continue;
      const label = `${node.innerText ?? ""} ${node.getAttribute("aria-label") ?? ""} ${node.getAttribute("title") ?? ""}`.trim().toLowerCase();
      const href = (node.getAttribute("href") ?? "").toLowerCase();
      if (/\b(?:log\s*out|sign\s*out)\b/u.test(label) || /\/(?:logout|log-out|signout|sign-out)(?:[/?#]|$)/u.test(href)) evidence.add("logout");
      if (node.getAttribute("aria-haspopup") && /\b(?:account|profile|user)\b/u.test(label)) evidence.add("account-menu");
      if (/\b(?:account settings|profile settings|edit profile|edit account)\b/u.test(label) || /\/(?:account|profile)\/(?:settings|edit)(?:[/?#]|$)/u.test(href)) evidence.add("account-control");
    }
    return [...evidence];
  }).catch(() => [] as string[]);
}
function agentToolErrorCode(error: unknown) { const message = String(error instanceof Error ? error.message : error); if (/timeout/i.test(message)) return "TOOL_TIMEOUT"; if (/not allowed|allowlist/i.test(message)) return "HOST_POLICY_BLOCKED"; return "TOOL_EXECUTION_FAILED"; }

async function stableAgentIdentity(node: Locator, candidate: string) {
  return node.evaluate((element, next) => {
    const key = "__veriflowAgentIdentity"; const target = element as unknown as Element & Record<string, unknown>;
    if (!Object.prototype.hasOwnProperty.call(target, key)) Object.defineProperty(target, key, { value: next });
    return String(target[key]);
  }, candidate);
}
async function agentClipAapabilities(node: Locator, tag: string, type: string): Promise<AgentControl["capabilities"]> {
  const [visible, enabled, editable] = await Promise.all([node.isVisible(), node.isEnabled().catch(() => false), node.isEditable().catch(() => false)]);
  const fillSemantics = tag === "textarea" || tag === "input" && ["text", "email", "password", "search", "url", "tel"].includes(type) || type === "contenteditable";
  return { fill: visible && enabled && editable && fillSemantics, check: visible && enabled && ["checkbox", "radio"].includes(type), click: visible && enabled && (tag === "button" || ["submit", "button"].includes(type)), select: visible && enabled && tag === "select" };
}
async function agentClipAompletion(node: Locator | ElementHandle<HTMLElement | SVGElement>, type: string, completed: AgentCompletedSemanticAction | undefined, resolveValue: (ref: AgentRuntimeValueRef) => Promise<string>): Promise<AgentClipAompletion> {
  if (["checkbox", "radio"].includes(type)) { const checked = await node.isChecked().catch(() => null); return checked === true ? "CHECKED" : checked === false ? "UNCHECKED" : "UNKNOWN"; }
  if (type === "select") { const value = await node.inputValue().catch(() => null); return value ? "SATISFIED" : value === "" ? "EMPTY" : "UNKNOWN"; }
  if (!["text", "email", "password", "search", "url", "tel", "textarea", "contenteditable"].includes(type)) return "UNKNOWN";
  const current = type === "contenteditable" ? await node.textContent().catch(() => null) : await node.inputValue().catch(() => null);
  if (current === null) return "UNKNOWN";
  if (current.length === 0) return "EMPTY";
  if (completed?.tool !== "FILL") return "PRESENT";
  return await resolveValue(completed.valueRef).then((expected) => completed.valueRef === "WEBSITE"
    ? normalizedComparableUrl(current) === normalizedComparableUrl(expected) ? "SATISFIED" as const : "PRESENT" as const
    : current === expected ? "SATISFIED" as const : "PRESENT" as const).catch(() => "PRESENT" as const);
}
async function opaqueControlValueFingerprint(node: Locator, type: string) {
  if (!["text", "search", "url", "textarea", "contenteditable"].includes(type)) return undefined;
  const current = type === "contenteditable" ? await node.textContent().catch(() => null) : await node.inputValue().catch(() => null);
  if (!current) return undefined;
  const normalized = normalizedComparableUrl(current) ?? current.trim();
  return normalized ? createHash("sha256").update(normalized).digest("hex").slice(0, 24) : undefined;
}
function agentFormProgress(controls: AgentControl[], unassignedServerBlockers = 0, registrationCommit?: RegistrationCommitContract): AgentFormProgress {
  const required = controls.filter((control) => control.kind === "input" && (control.required || registrationCommit?.commitKind === "JS_BOUND_OWNED_ACCOUNT_ACTION" && ["EMAIL", "USERNAME", "PASSWORD", "PASSWORD_CONFIRMATION"].includes(control.semanticRole ?? "")));
  const satisfiedRequiredControls = required.filter((control) => requiredControlSatisfied(control, controls)).length;
  const blockingRequiredControls = required.filter((control) => !requiredControlSatisfied(control, controls) && !control.capabilities.fill && !control.capabilities.check && !control.capabilities.select).length;
  const serverBlockingControls = controls.filter((control) => control.validation?.blocking).length + unassignedServerBlockers;
  const submitCandidateAvailable = controls.some((control) => (control.type === "submit" || registrationCommit?.controlId === control.id) && control.capabilities.click);
  return { requiredControls: required.length, satisfiedRequiredControls, blockingRequiredControls, serverBlockingControls, submitCandidateAvailable, formReadyForSubmit: submitCandidateAvailable && satisfiedRequiredControls === required.length && blockingRequiredControls === 0 && serverBlockingControls === 0 };
}
function requiredControlSatisfied(control: AgentControl, controls: AgentControl[]) { return control.type === "radio" ? controls.some((candidate) => candidate.type === "radio" && candidate.name && candidate.name === control.name && candidate.completion === "CHECKED") : controlSatisfied(control); }
function controlSatisfied(control: AgentControl) { return control.completion === "SATISFIED" || control.completion === "CHECKED"; }
async function controlAlreadySatisfied(control: AgentRegisteredControl, call: Exclude<AgentToolCall, { tool: "NAVIGATE" }>, completed: AgentCompletedSemanticAction | undefined, resolveValue: (ref: AgentRuntimeValueRef) => Promise<string>) {
  if (!completed || completed.tool !== call.tool || completed.controlId !== call.controlId || call.tool === "FILL" && completed.tool === "FILL" && completed.valueRef !== call.valueRef) return false;
  const completion = await agentClipAompletion(control.handle, control.type, completed, resolveValue);
  return call.tool === "FILL" || call.tool === "SELECT_OPTION" ? completion === "SATISFIED" : completion === "CHECKED";
}
async function controlActionability(control: AgentRegisteredControl, tool: "FILL" | "CHECK" | "CLICK" | "SELECT_OPTION") {
  const connected = await control.handle.evaluate((element) => element.isConnected).catch(() => false);
  if (!connected) return nonRetryable("CONTROL_STALE", "control no longer matches the latest observation");
  const [visible, enabled] = await Promise.all([control.handle.isVisible(), control.handle.isEnabled().catch(() => false)]);
  const capable = tool === "FILL" ? control.capabilities.fill && await control.handle.isEditable().catch(() => false) : tool === "CHECK" ? control.capabilities.check : tool === "SELECT_OPTION" ? control.capabilities.select : control.capabilities.click;
  return visible && enabled && capable ? null : nonRetryable("CONTROL_NOT_ACTIONABLE", `control is not ${tool.toLowerCase()}-actionable`);
}
function requiredNonActionableControl(registry: Map<string, AgentRegisteredControl>, formId?: string) { return Boolean(formId && [...registry.values()].some((control) => control.formId === formId && control.required && !["SATISFIED", "CHECKED"].includes(control.completion) && !control.capabilities.fill && !control.capabilities.check && !control.capabilities.select)); }
function serverBlockingControl(registry: Map<string, AgentRegisteredControl>, formId?: string) { return Boolean(formId && [...registry.values()].some((control) => control.formId === formId && control.serverBlocking)); }
function nonRetryable(code: string, detail: string): AgentToolResult { return { ok: false, code, detail, retrySameAction: false }; }
function agentToolFailure(error: unknown, tool: AgentToolCall["tool"]): AgentToolResult {
  const message = String(error instanceof Error ? error.message : error);
  if (tool !== "NAVIGATE" && /not attached|detached|disposed/i.test(message)) return nonRetryable("CONTROL_STALE", "control no longer matches the latest observation");
  if (tool !== "NAVIGATE" && /timeout/i.test(message)) return nonRetryable("CONTROL_ACTIONABILITY_TIMEOUT", "control actionability did not stabilize before timeout");
  return { ok: false, code: agentToolErrorCode(error), detail: safeRuntimeMessage(error), ...(tool === "NAVIGATE" ? {} : { retrySameAction: false as const }) };
}

async function installNetworkBoundary(context: BrowserContext, allowedHosts: string[], authenticatedReadOnly?: () => boolean, validatePublicHost?: (hostname: string) => Promise<void>, validateNavigationPolicy?: (url: string) => Promise<void>, maxNetworkRequests?: number, onPolicyBlock: () => void = () => undefined) {
  const allowed = new Set(allowedHosts.map((host) => host.toLowerCase()));
  let requests = 0;
  await context.route("**/*", async (route) => {
    try {
      const url = new URL(route.request().url());
      if (url.protocol === "data:" || (url.protocol !== "http:" && url.protocol !== "https:")) { onPolicyBlock(); return await route.abort("blockedbyclient"); }
      if (authenticatedReadOnly?.() && !["GET", "HEAD"].includes(route.request().method().toUpperCase())) { onPolicyBlock(); return await route.abort("blockedbyclient"); }
      requests += 1;
      if (maxNetworkRequests && requests > maxNetworkRequests) { onPolicyBlock(); return await route.abort("blockedbyclient"); }
      if (!allowed.has(url.hostname.toLowerCase())) { onPolicyBlock(); return await route.abort("blockedbyclient"); }
      if (validatePublicHost) { try { await validatePublicHost(url.hostname); } catch { onPolicyBlock(); return await route.abort("blockedbyclient"); } }
      if (validateNavigationPolicy && route.request().isNavigationRequest()) { try { await validateNavigationPolicy(url.toString()); } catch { onPolicyBlock(); return await route.abort("blockedbyclient"); } }
      return await route.continue();
    } catch { onPolicyBlock(); return await route.abort("blockedbyclient"); }
  });
}

async function validatePublicNavigation(url: URL, validatePublicHost?: (hostname: string) => Promise<void>, validateNavigationPolicy?: (url: string) => Promise<void>) {
  if (!validatePublicHost && !validateNavigationPolicy) return;
  try { await validatePublicHost?.(url.hostname); await validateNavigationPolicy?.(url.toString()); }
  catch { throw new DslExecutionError("host_not_allowed", "Navigation host did not pass public-network validation"); }
}

function locator(page: Page, target: SemanticTarget): Locator {
  if (target.testId) return page.getByTestId(target.testId);
  if (target.label) return page.getByLabel(target.label);
  if (target.role) return page.getByRole(target.role as never, target.name ? { name: target.name } : undefined);
  if (target.text) return page.getByText(target.text, { exact: true });
  if (target.placeholder) return page.getByPlaceholder(target.placeholder);
  if (target.cssFallback) return page.locator(target.cssFallback);
  throw new DslExecutionError("unsupported_action", "Semantic target is empty");
}
async function assertAssertion(page: Page, assertion: Assertion, timeout: number) {
  if (assertion.kind === "url" || assertion.kind === "url_matches") {
    const expression = new RegExp(String(assertion.value));
    if (!expression.test(page.url())) throw new DslExecutionError("assertion_failed", `URL did not match ${assertion.value}`);
    return;
  }
  if (assertion.kind === "visible_text" || assertion.kind === "text") {
    await page.getByText(String(assertion.value), { exact: false }).waitFor({ state: "visible", timeout }); return;
  }
  if (assertion.kind === "element_visible" || assertion.kind === "visible") { await locator(page, assertion.target ?? { text: String(assertion.value) }).waitFor({ state: "visible", timeout }); return; }
  if (assertion.kind === "element_absent") { await locator(page, assertion.target ?? { text: String(assertion.value) }).waitFor({ state: "hidden", timeout }); return; }
  throw new DslExecutionError("unsupported_action", `Unsupported assertion: ${assertion.kind}`);
}
function requiredValue(values: DslExecutionInput["values"], field: string) { const value = values[field as keyof typeof values]; if (!value) throw new DslExecutionError("unsupported_action", `Missing DSL value: ${field}`); return value; }
function entrypointBase(contract: SiteContract) { return contract.entrypoints.register ?? contract.entrypoints.login ?? "https://platform.invalid/"; }
function assertAllowed(url: URL, allowedHosts: string[]) { if (!allowedHosts.includes(url.hostname.toLowerCase())) throw new DslExecutionError("host_not_allowed", `Host is not allowlisted: ${url.hostname}`); }
function redactedAction(action: AdapterAction) { return action.type === "fill" ? { target: action.target, valueFrom: action.valueFrom === "password" ? "[REDACTED]" : action.valueFrom } : action.type === "goto" ? action.url ? { url: new URL(action.url, "http://fixture.invalid").pathname } : { valueFrom: action.valueFrom } : {}; }
function sanitizeNavigationUrl(value: string) { try { const url = new URL(value); return `${url.origin}${url.pathname}`; } catch { return "[invalid_url]"; } }
async function assertNoVisible(page: Page, targets: SemanticTarget[] | undefined, code: "captcha_required" | "login_failed", timeout: number) { for (const target of targets ?? []) if (await locator(page, target).isVisible({ timeout: Math.min(timeout, 500) }).catch(() => false)) throw new DslExecutionError(code, code); }
function artifactPath(name: string) { return join(process.env.PLATFORM_ARTIFACTS_DIR ?? "/tmp/veriflow-artifacts", name.replace(/[^a-zA-Z0-9._-]/g, "_")); }
async function saveFailureArtifacts(context: BrowserContext, page: Page, contextId: string, directory: string | undefined, tracingStarted: boolean): Promise<DslArtifactMetadata> {
  const target = directory ?? process.env.PLATFORM_ARTIFACTS_DIR ?? "/tmp/veriflow-artifacts";
  try { await mkdir(target, { recursive: true }); }
  catch (error) { const failed: DslArtifact = { disposition: "failed", detail: safeRuntimeMessage(error) }; return { screenshot: failed, trace: { ...failed } }; }
  const screenshotPath = join(target, `${contextId}.png`); const tracePath = join(target, `${contextId}.zip`);
  const [screenshot, trace] = await Promise.all([
    boundedArtifact(() => page.screenshot({ path: screenshotPath }).then(() => describeArtifact(screenshotPath))),
    tracingStarted ? boundedArtifact(() => context.tracing.stop({ path: tracePath }).then(() => describeArtifact(tracePath))) : Promise.resolve< DslArtifact>({ disposition: "not_started" })
  ]);
  return { screenshot, trace };
}
async function saveSuccessArtifacts(context: BrowserContext, page: Page, contextId: string, directory: string, tracingStarted: boolean) {
  await mkdir(directory, { recursive: true }); const screenshotPath = join(directory, `${contextId}.png`); const tracePath = join(directory, `${contextId}.zip`);
  const [screenshot, trace] = await Promise.all([
    boundedArtifact(() => page.screenshot({ path: screenshotPath }).then(() => describeArtifact(screenshotPath))),
    tracingStarted ? boundedArtifact(() => context.tracing.stop({ path: tracePath }).then(() => describeArtifact(tracePath))) : Promise.resolve< DslArtifact>({ disposition: "not_started" })
  ]);
  if (screenshot.disposition !== "saved" || trace.disposition !== "saved") throw new DslExecutionError("runtime_error", "required_artifact_missing");
  return { screenshotPath: screenshot.path, tracePath: trace.path, artifactMetadata: { screenshot, trace } satisfies DslArtifactMetadata };
}
async function boundedArtifact(task: () => Promise<DslArtifact>): Promise<DslArtifact> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try { return await Promise.race([task(), new Promise<DslArtifact>((resolve) => { timer = setTimeout(() => resolve({ disposition: "failed", detail: "artifact_timeout" }), 1_500); })]); }
  catch (error) { return { disposition: "failed", detail: safeRuntimeMessage(error) }; }
  finally { if (timer) clearTimeout(timer); }
}
async function describeArtifact(path: string): Promise<DslArtifact> { const [info, content] = await Promise.all([stat(path), readFile(path)]); return { disposition: "saved", path, sizeBytes: info.size, sha256: createHash("sha256").update(content).digest("hex") }; }
function safeRuntimeMessage(error: unknown) { return String(error instanceof Error ? error.message : error).replace(/(?:password|token|cookie|authorization)\s*[:=]\s*[^\s,;]+/gi, "$1=[REDACTED]").slice(0, 240); }
export function agentAllowedHosts(domain: string, startHost: string) { const canonical = (value: string) => value.toLowerCase().replace(/^www\./u, ""); if (canonical(domain) !== canonical(startHost)) throw new DslExecutionError("host_not_allowed", "Start host is outside the domain boundary"); return [...new Set([canonical(domain), `www.${canonical(domain)}`, startHost.toLowerCase()])]; }
