import type { Page, Frame, Request, ElementHandle } from "playwright";
import type { TokenCaptchaKind, CaptchaProviderCheckpoint, CaptchaAttemptClassification } from "../captcha-client";
import type { PlacementFulfillmentApiRepository } from "../placement-fulfillment-api-repository";
import type { StructuredPageState, CaptchaChallengeArtifact, CaptchaBoundedVisualRejectionDetails, CaptchaProvider, CaptchaApplicationDiagnostic } from "@veriflow/shared";
import { remainingCaptchaObservationMs, boundedCaptchaObservation, boundedVisualSurfaceProofs, trackedRecaptchaFrameBindings, tokenChallengeHash, captchaGridBindingHash, captchaFormScopeBinding, CUSTOM_IMAGE_GRID_REJECTION_PRIORITY, boundedVisualRealmSafe, trackedCaptchaClickListenerKeys, captchaPostSolveMutationGuards, captchaCanonicalFormEntriesDigest, captchaHydrationFormProofs, disposeBoundedCaptchaFormInvariant, decodePngPixels } from "./d1-0-image-captcha-topology-reason";
import type { CaptchaHydrationRequestProjection, FulfillmentCaptchaContractInspection, TrackedRecaptchaContract, CaptchaHydrationRequestDiagnosticSuffix, CaptchaHydrationRequestShapeInput, ImageCaptchaProof, ImageCaptchaTopologyReason, FulfillmentCaptchaReceipt, ExactCaptchaApplyNode, CustomGridTrigger, CustomGridTriggerFailureReason, CapturedBoundedVisualCaptcha } from "./d1-0-image-captcha-topology-reason";
import { CAPTCHA_OBSERVATION_TIMEOUT_MS, CaptchaLeaseDeadlineError, timedOutCaptchaPages, GENERIC_CAPTCHA_MARKER_SELECTOR, CAPTCHA_HYDRATION_WAIT_MS, CaptchaObservationTimeoutError, IMAGE_CAPTCHA_TOPOLOGY_REASONS, captchaArtifactHash } from "./d0-0-fulfillment-captcha-contract-status";
import type { CaptchaHydrationRequestRejectionReason, CaptchaRevealEffect, FulfillmentCaptchaContractReason, TokenChallenge, TokenApplyContract, CaptchaHydrationFormScope, CaptchaLocator, CaptchaPostSolveMutationGuard, CaptchaHydrationFormState, CaptchaHydrationSessionCookiePolicy } from "./d0-0-fulfillment-captcha-contract-status";

export type FulfillmentCaptchaHydrationAuthority = Readonly<{
  bind(input: {
    triggerBindingHash: string;
    requestFingerprint: string;
    diagnosticSuffix: string;
    diagnosticProjection: CaptchaHydrationRequestProjection;
    sessionCookie?: "fresh-registration";
  }, timeoutMs?: number): Promise<{ bindingRef: string; requestFingerprint: string }>;
  authorize(input: {
    bindingRef: string;
    triggerBindingHash: string;
    requestFingerprint: string;
    requestDigest: string;
    sessionCookie?: "fresh-registration";
  }, timeoutMs?: number): Promise<{ hydrationRef: string; dispatch: "CREATED" | "REPLAY" }>;
  settle(input: { hydrationRef: string; outcome: "ARTIFACT_PROVEN" | "GRID_PROVEN" | "NO_GRID" | "RESPONSE_REJECTED" | "DISPATCH_AMBIGUOUS" }, timeoutMs?: number): Promise<void>;
}>;


export function captchaObservationTimeoutInspection(): FulfillmentCaptchaContractInspection {
  return { status: "CONTRACT_INCOMPLETE", reason: "CAPTCHA_OBSERVATION_TIMEOUT", blocking: true };
}


export function captchaObservationWindowMs(page: Page, deadlineAt?: number) {
  return deadlineAt === undefined ? CAPTCHA_OBSERVATION_TIMEOUT_MS : remainingCaptchaObservationMs(page, deadlineAt);
}


export async function boundedCaptchaDeadlineOperation<T>(
  page: Page,
  deadlineAt: number,
  operation: (windowMs: number) => Promise<T>,
) {
  const windowMs = remainingCaptchaObservationMs(page, deadlineAt);
  try {
    return await boundedCaptchaObservation(page, () => operation(windowMs), windowMs);
  } catch (error) {
    if (error instanceof CaptchaLeaseDeadlineError) throw error;
    if (Date.now() >= deadlineAt) {
      if (!timedOutCaptchaPages.has(page)) {
        timedOutCaptchaPages.add(page);
        void page.close({ runBeforeUnload: false }).catch(() => undefined);
      }
      throw new CaptchaLeaseDeadlineError();
    }
    throw error;
  }
}

export const trackedRecaptchaContracts = new WeakMap<Page, Map<string, TrackedRecaptchaContract>>();

export function clearBoundedVisualSurfaceProofs(page: Page) {
  const proofs = boundedVisualSurfaceProofs.get(page);
  boundedVisualSurfaceProofs.delete(page);
  if (proofs) void Promise.all([...proofs.values()].flatMap((proof) => [proof.surface, proof.mutationScope])
    .map((handle) => handle.dispose().catch(() => undefined)));
}

export type CaptchaHydrationRequestAnalysis = Readonly<{
  projection: CaptchaHydrationRequestProjection;
  structure: string | null;
  rejection: CaptchaHydrationRequestRejectionReason | null;
}>;


export function withHydrationRejection(projection: CaptchaHydrationRequestProjection, rejection: CaptchaHydrationRequestRejectionReason) {
  return Object.freeze({ ...projection, rejection });
}

export type CaptchaRevealEffectReceipt = Readonly<{
  effect: CaptchaRevealEffect;
  diagnosticSuffix?: CaptchaHydrationRequestDiagnosticSuffix;
  diagnosticProjection?: CaptchaHydrationRequestProjection;
}>;

export type CaptchaApplyRequestContext = Pick<CaptchaHydrationRequestShapeInput, "bindingHash" | "formActionTarget" | "sessionCookiePolicy">;


export function captureTrackedFrameBinding(frame: Frame) {
  const existing = trackedRecaptchaFrameBindings.get(frame);
  if (existing) return existing;
  const pending = frame.frameElement().then((element) => element.evaluate((node, markerSelector) => {
    const forms = Array.from(document.querySelectorAll("form"));
    if (!(node instanceof Element)) return null;
    const form = node.closest("form");
    const marker = node.closest(markerSelector);
    if (!(form instanceof HTMLFormElement) || !marker || marker.closest("form") !== form) return null;
    const action = new URL(form.getAttribute("action") || location.href, location.href);
    return { formIndex: forms.indexOf(form), formCount: forms.length, actionTarget: `${action.origin}${action.pathname}` };
  }, GENERIC_CAPTCHA_MARKER_SELECTOR)).catch(() => null);
  trackedRecaptchaFrameBindings.set(frame, pending);
  return pending;
}


export async function hasCurrentTrackedWrapper(page: Page, contract: TrackedRecaptchaContract | null) {
  if (!contract || page.url() !== contract.pageUrl) return false;
  return boundedCaptchaObservation(page, () => page.evaluate(({ markerSelector, formIndex, formCount, actionTarget }) => {
    const visible = (node: Element) => {
      const element = node as HTMLElement;
      const style = getComputedStyle(element);
      return !element.hidden && element.getAttribute("aria-hidden") !== "true"
        && style.display !== "none" && style.visibility !== "hidden" && style.opacity !== "0"
        && element.getClientRects().length > 0;
    };
    const forms = Array.from(document.querySelectorAll("form"));
    const form = forms[formIndex];
    if (forms.length !== formCount || !(form instanceof HTMLFormElement)) return false;
    const action = new URL(form.getAttribute("action") || location.href, location.href);
    if (`${action.origin}${action.pathname}` !== actionTarget) return false;
    const markers = Array.from(document.querySelectorAll(markerSelector)).filter(visible);
    if (!markers.length || markers.some((marker) => marker.closest("form") !== form)) return false;
    return markers.every((node) => markers.every((other) => node === other || node.contains(other) || other.contains(node)));
  }, {
    markerSelector: GENERIC_CAPTCHA_MARKER_SELECTOR,
    formIndex: contract.formIndex,
    formCount: contract.formCount,
    actionTarget: contract.actionTarget,
  }));
}


/** Some widgets defer their provider iframe until the form reaches the viewport.
 * Scrolling one unambiguous in-form marker is read-only; classification and
 * provider dispatch remain fail-closed after hydration. */
export async function revealSingleCaptchaSurface(page: Page) {
  if (typeof page.locator !== "function") return false;
  try {
    const target = await boundedCaptchaObservation(page, () => page.evaluate((selector) => {
      const visible = (node: Element) => {
        const element = node as HTMLElement;
        const style = getComputedStyle(element);
        return !element.hidden && element.getAttribute("aria-hidden") !== "true"
          && style.display !== "none" && style.visibility !== "hidden" && style.opacity !== "0"
          && element.getClientRects().length > 0 && node.closest("form") instanceof HTMLFormElement;
      };
      const all = Array.from(document.querySelectorAll(selector));
      const markers = all.filter(visible);
      if (!markers.length || !markers.every((node) => markers.every((other) => node === other || node.contains(other) || other.contains(node)))) return { index: -1, offscreen: false };
      const outermost = markers.find((node) => markers.every((other) => node === other || node.contains(other)));
      if (!outermost) return { index: -1, offscreen: false };
      const rect = outermost.getBoundingClientRect();
      return { index: all.indexOf(outermost), offscreen: rect.bottom <= 0 || rect.top >= innerHeight || rect.right <= 0 || rect.left >= innerWidth };
    }, GENERIC_CAPTCHA_MARKER_SELECTOR));
    if (!target) return false;
    if (target.index < 0) return false;
    await page.locator(GENERIC_CAPTCHA_MARKER_SELECTOR).nth(target.index).scrollIntoViewIfNeeded({ timeout: CAPTCHA_HYDRATION_WAIT_MS });
    return target.offscreen;
  } catch (error) {
    if (error instanceof CaptchaObservationTimeoutError) throw error;
    // A detached marker remains an incomplete challenge on the recheck.
    return false;
  }
}


export function shouldRecheckAfterHydration(inspection: FulfillmentCaptchaContractInspection) {
  return inspection.status === "CONTRACT_INCOMPLETE" && inspection.blocking
    && !["IMAGE_ANSWER_UNPROVEN", "CAPTCHA_OBSERVATION_TIMEOUT"].includes(inspection.reason);
}

export const imageCaptchaProofs = new WeakMap<Page, ImageCaptchaProof>();


export async function readTokenCaptchaResponse(page: Page, kind: TokenCaptchaKind) {
  return boundedCaptchaObservation(page, () => page.evaluate((captchaKind) => {
    const selector = captchaKind === "hcaptcha"
      ? "textarea[name='h-captcha-response'], input[name='h-captcha-response'], textarea[name='g-recaptcha-response'], input[name='g-recaptcha-response']"
      : captchaKind === "turnstile"
        ? "textarea[name='cf-turnstile-response'], input[name='cf-turnstile-response']"
        : "textarea[name='g-recaptcha-response'], input[name='g-recaptcha-response']";
    const values = Array.from(document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>(selector))
      .map((field) => field.value.trim()).filter(Boolean);
    return values.length === 1 ? values[0]! : null;
  }, kind));
}


export function imageCaptchaTopologyReason(value: unknown): ImageCaptchaTopologyReason | null {
  return typeof value === "string" && (IMAGE_CAPTCHA_TOPOLOGY_REASONS as readonly string[]).includes(value)
    ? value as ImageCaptchaTopologyReason
    : null;
}


export type CaptchaChallengeRepository = Readonly<{
  authorizeCaptchaVerification?: PlacementFulfillmentApiRepository["authorizeCaptchaVerification"];
  settleCaptchaVerification?: PlacementFulfillmentApiRepository["settleCaptchaVerification"];
  authorizeCaptchaReveal(workRef: string, input: {
    workerId: string;
    pageState: StructuredPageState;
  }): Promise<
    | { authorized: true; revealRef: string; dispatch: "CREATED"; hydrationBindingNonce: string }
    | { authorized: true; revealRef: string; dispatch: "REPLAY"; hydrationBindingNonce?: string }
    | { authorized: false; revealRef: string; artifactRef: string; artifact: CaptchaChallengeArtifact; triggerBindingHash?: string; dispatch: "ARTIFACT_READY" }
    | { authorized: false; revealRef: string; hydrationRef: string; dispatch: "NO_ARTIFACT_REPLAY" }
    | { authorized: false; revealRef?: string; hydrationRef?: string; dispatch: "RECONCILIATION_REQUIRED" }
    | { authorized: false; revealRef?: string; dispatch: "BUDGET_EXHAUSTED" }
  >;
  bindCaptchaHydration(workRef: string, input: {
    workerId: string;
    revealRef: string;
    hydrationBindingNonce: string;
    triggerBindingHash: string;
    requestFingerprint: string;
    diagnosticSuffix: string;
    diagnosticProjection: CaptchaHydrationRequestProjection;
    sessionCookie?: "fresh-registration";
  }, timeoutMs?: number): Promise<{ bound: true; bindingRef: string; requestFingerprint: string }>;
  authorizeCaptchaHydration(workRef: string, input: {
    workerId: string;
    revealRef: string;
    bindingRef: string;
    triggerBindingHash: string;
    requestFingerprint: string;
    requestDigest: string;
    sessionCookie?: "fresh-registration";
  }, timeoutMs?: number): Promise<{ authorized: true; hydrationRef: string; dispatch: "CREATED" | "REPLAY" }>;
  settleCaptchaHydration(workRef: string, input: {
    workerId: string;
    hydrationRef: string;
    outcome: "ARTIFACT_PROVEN" | "GRID_PROVEN" | "NO_GRID" | "RESPONSE_REJECTED" | "DISPATCH_AMBIGUOUS";
  }, timeoutMs?: number): Promise<{ settled: true; replay: boolean }>;
  settleCaptchaReveal(workRef: string, input: {
    workerId: string;
    revealRef: string;
    hydrationRef?: string;
    outcome: "ARTIFACT_READY" | "NO_ARTIFACT" | "UNSUPPORTED" | "DISPATCH_AMBIGUOUS";
    diagnosticCode?: FulfillmentCaptchaContractReason;
    diagnosticDetails?: CaptchaBoundedVisualRejectionDetails;
    artifact?: CaptchaChallengeArtifact;
  }): Promise<{ settled: true; replay: boolean; artifactRef?: string }>;
  authorizeCaptcha(workRef: string, input: {
    workerId: string;
    pageState: StructuredPageState;
    artifactRef: string;
  }): Promise<
    | {
      authorized: true;
      authorizationRef: string;
      dispatch: "CREATED" | "REPLAY";
      provider: CaptchaProvider;
      captchaBindingHash?: string;
      providerDispatchProof?: "TASK_NOT_CREATED" | "TASK_CREATED" | "UNKNOWN";
      settlementOutcome?: "NOT_DISPATCHED" | "DISPATCH_AMBIGUOUS" | "REJECTED" | "SOLVED";
    }
    | { authorized: false; dispatch: "BUDGET_EXHAUSTED" | "RECONCILIATION_REQUIRED" }
  >;
  recordCaptchaProgress(workRef: string, input: {
    workerId: string;
    authorizationRef: string;
  } & CaptchaProviderCheckpoint, timeoutMs?: number): Promise<
    | { recorded: true; replay: boolean }
    | { recorded: false; dispatch: "BUDGET_EXHAUSTED" | "RECONCILIATION_REQUIRED" }
  >;
  settleCaptcha(workRef: string, input: {
    workerId: string;
    authorizationRef: string;
    outcome: "NOT_DISPATCHED" | "DISPATCH_AMBIGUOUS" | "REJECTED" | "SOLVED";
    provider: CaptchaProvider;
    taskId?: string;
    actualUsd?: number;
    diagnosticSuffix?: string;
    diagnosticProjection?: CaptchaHydrationRequestProjection;
    applicationDiagnostic?: CaptchaApplicationDiagnostic;
    applied: boolean;
  }): Promise<{ settled: true; replay: boolean }>;
}>;


export class FulfillmentCaptchaBrokerError extends Error {
  applicationDiagnostic?: CaptchaApplicationDiagnostic;
  constructor(
    readonly code: "UNSUPPORTED" | "CONTRACT_INVALID" | "PROVIDER_FAILED",
    readonly dispatchState: "NOT_DISPATCHED" | "AMBIGUOUS" | "CONFIRMED" = "AMBIGUOUS",
    readonly receipt?: Omit<FulfillmentCaptchaReceipt, "applied"> & Readonly<{ applied: false }>,
    readonly reason: FulfillmentCaptchaContractReason = "NO_CHALLENGE",
    public diagnosticSuffix?: CaptchaHydrationRequestDiagnosticSuffix,
    public diagnosticProjection?: CaptchaHydrationRequestProjection,
    readonly providerTaskId?: string,
    readonly providerClassification?: CaptchaAttemptClassification,
    readonly providerRetryable?: boolean,
    readonly providerErrorCode?: string,
    readonly boundedVisualDiagnostic?: CaptchaBoundedVisualRejectionDetails,
  ) {
    super(`FULFILLMENT_CAPTCHA_${code}`);
    if (diagnosticSuffix && !/^hr_(?:post|put|patch|delete|other)_(?:same|cross)_(?:document|stylesheet|image|media|font|script|texttrack|xhr|fetch|eventsource|websocket|manifest|other)_(?:none|small|medium|large)_[a-f0-9]{64}(?:_proof_[a-f0-9]{64})?$/u.test(diagnosticSuffix)) {
      throw new Error("FULFILLMENT_CAPTCHA_DIAGNOSTIC_SUFFIX_INVALID");
    }
    this.name = "FulfillmentCaptchaBrokerError";
  }
}


export type UnappliedCaptchaReceipt = Omit<FulfillmentCaptchaReceipt, "applied"> & Readonly<{ applied: false }>;


export function tokenCaptchaArtifactHash(challenge: TokenChallenge, contract: TokenApplyContract) {
  return captchaArtifactHash(
    tokenChallengeHash(challenge),
    JSON.stringify({
      actionTarget: contract.actionTarget,
      formIndex: contract.formIndex,
      formCount: contract.formCount,
      responseFieldCount: contract.responseFieldCount,
    }),
  );
}


export function captchaGridArtifactBindingHash(
  size: `${number}x${number}`,
  imageCount: number,
  task: string,
  formScope: CaptchaHydrationFormScope,
) {
  return captchaArtifactHash(captchaGridBindingHash(size, imageCount, task), captchaFormScopeBinding(formScope));
}


export async function bindExactCaptchaApplyNodes(page: Page, locators: readonly CaptchaLocator[], deadlineAt: number) {
  const nodes: ExactCaptchaApplyNode[] = [];
  for (const locator of locators) {
    const handle = await boundedCaptchaObservation(page, () => locator.elementHandle(), remainingCaptchaObservationMs(page, deadlineAt));
    if (!handle) {
      await Promise.all(nodes.map((node) => node.handle.dispose().catch(() => undefined)));
      return null;
    }
    const snapshot = await boundedCaptchaObservation(page, () => handle.evaluate((node) => {
      const rect = node.getBoundingClientRect();
      return {
        box: {
          x: rect.x + window.scrollX,
          y: rect.y + window.scrollY,
          width: rect.width,
          height: rect.height,
        },
        contentBinding: node instanceof HTMLImageElement
          ? `image:${node.currentSrc || node.src}`
          : `text:${(node.textContent ?? "").replace(/\s+/gu, " ").trim()}`,
      };
    }), remainingCaptchaObservationMs(page, deadlineAt));
    const { box, contentBinding } = snapshot;
    if (box.width <= 0 || box.height <= 0) {
      await handle.dispose().catch(() => undefined);
      await Promise.all(nodes.map((node) => node.handle.dispose().catch(() => undefined)));
      return null;
    }
    nodes.push(Object.freeze({ locator, handle, box: Object.freeze(box), contentBinding }));
  }
  return nodes;
}


export async function exactCaptchaApplyNodesStillBound(
  page: Page,
  nodes: readonly ExactCaptchaApplyNode[],
  deadlineAt: number,
) {
  const states = await boundedCaptchaObservation(page, () => Promise.all(nodes.map(async ({ locator, handle, box, contentBinding }) => {
    if (!await locator.evaluate((node, expected) => node === expected, handle).catch(() => false)) return false;
    return handle.evaluate((node, input) => {
      if (!node.isConnected) return false;
      const style = getComputedStyle(node);
      const rect = node.getBoundingClientRect();
      const rounded = (value: number) => Math.round(value * 100) / 100;
      const currentContentBinding = node instanceof HTMLImageElement
        ? `image:${node.currentSrc || node.src}`
        : `text:${(node.textContent ?? "").replace(/\s+/gu, " ").trim()}`;
      if (style.display === "none" || style.visibility === "hidden" || Number(style.opacity || "1") <= 0
        || currentContentBinding !== input.contentBinding
        || rounded(rect.x + window.scrollX) !== rounded(input.box.x)
        || rounded(rect.y + window.scrollY) !== rounded(input.box.y)
        || rounded(rect.width) !== rounded(input.box.width) || rounded(rect.height) !== rounded(input.box.height)) return false;
      return true;
    }, { box, contentBinding }).catch(() => false);
  })), remainingCaptchaObservationMs(page, deadlineAt));
  return states.every(Boolean);
}


export async function disposeExactCaptchaApplyNodes(nodes: readonly ExactCaptchaApplyNode[]) {
  await Promise.all(nodes.map((node) => node.handle.dispose().catch(() => undefined)));
}

export type CustomImageGridRejectionReason = typeof CUSTOM_IMAGE_GRID_REJECTION_PRIORITY[number];

export type CustomGridTriggerAssessment = Readonly<
  | { status: "MATCH"; trigger: CustomGridTrigger }
  | { status: "REJECTED"; reason: CustomGridTriggerFailureReason }
>;


export async function boundedVisualProviderDispatchSafe(page: Page, deadlineAt: number) {
  if (!boundedVisualRealmSafe(page)) return false;
  const listenerAccess = trackedCaptchaClickListenerKeys.get(page);
  if (!listenerAccess) return false;
  return boundedCaptchaObservation(page, () => page.evaluate((access) => {
    const tracker = (window as typeof window & Record<string, unknown>)[access.apiRef];
    if (typeof tracker !== "function") return false;
    const status = tracker(access.token, "scheduler-status");
    if (status?.active === true) return status.effect === null;
    const armed = tracker(access.token, "scheduler-arm", undefined, undefined, false, { mode: "apply" }) === true;
    if (armed) tracker(access.token, "scheduler-reset");
    return armed;
  }, listenerAccess), remainingCaptchaObservationMs(page, deadlineAt)).catch(() => false);
}


export function retainCaptchaPostSolveMutationGuard(page: Page, guard: CaptchaPostSolveMutationGuard) {
  const guards = captchaPostSolveMutationGuards.get(page) ?? new Set<CaptchaPostSolveMutationGuard>();
  guards.add(guard);
  captchaPostSolveMutationGuards.set(page, guards);
}


export function retainedCaptchaGuardDiagnostic(page: Page): CaptchaApplicationDiagnostic["guard"] {
  for (const guard of captchaPostSolveMutationGuards.get(page) ?? []) {
    const diagnostic = guard.diagnostic?.();
    if (diagnostic) return diagnostic;
  }
  return undefined;
}


export async function captchaCanonicalRequestFormDigest(request: Request) {
  try {
    const contentType = request.headers()["content-type"]?.trim() ?? "";
    const body = request.postDataBuffer();
    if (!body || body.byteLength > 1_048_576 || !/^multipart\/form-data\s*;/iu.test(contentType)) return null;
    const form = await new globalThis.Response(body.toString("utf8"), { headers: { "content-type": contentType } }).formData();
    const entries: Array<readonly [string, string]> = [];
    let serializable = true;
    form.forEach((value, name) => {
      if (typeof value !== "string" || entries.length >= 256) serializable = false;
      else entries.push([name, value]);
    });
    if (!serializable) return null;
    return captchaCanonicalFormEntriesDigest(entries);
  } catch {
    return null;
  }
}


export async function assertCaptchaPostSolveMutationGuardsClean(page: Page) {
  const guards = captchaPostSolveMutationGuards.get(page);
  if (!guards?.size) return true;
  await new Promise<void>((resolve) => setTimeout(resolve, 50));
  return ![...guards].some((guard) => guard.attempted());
}


export function hasCaptchaPostSolveMutationGuards(page: Page) {
  return (captchaPostSolveMutationGuards.get(page)?.size ?? 0) > 0;
}


/** Releases only at the canonical mutation transition, after durable admission.
 * False means page JavaScript attempted another effect while the guard waited. */
export async function releaseCaptchaPostSolveMutationGuards(page: Page) {
  const guards = captchaPostSolveMutationGuards.get(page);
  if (!guards?.size) return true;
  captchaPostSolveMutationGuards.delete(page);
  const outcomes = await Promise.all([...guards].map((guard) => guard.release().catch(() => false)));
  return outcomes.every(Boolean);
}


export async function captchaFormScopeAtIndex(
  page: Page,
  formIndex: number,
  deadlineAt: number,
): Promise<CaptchaHydrationFormScope | null> {
  return boundedCaptchaObservation(page, () => page.evaluate((index) => {
    const forms = Array.from(document.querySelectorAll("form"));
    const form = forms[index];
    if (!(form instanceof HTMLFormElement)) return null;
    const action = new URL(form.getAttribute("action") || location.href, location.href);
    return Object.freeze({
      actionTarget: `${action.origin}${action.pathname}`,
      formIndex: index,
      formCount: forms.length,
    });
  }, formIndex), remainingCaptchaObservationMs(page, deadlineAt));
}


export async function captchaFormScopeForMarker(
  page: Page,
  marker: CaptchaLocator,
  deadlineAt: number,
): Promise<CaptchaHydrationFormScope | null> {
  return boundedCaptchaObservation(page, () => marker.evaluate((node) => {
    const form = node.closest("form");
    if (!node.isConnected || !(form instanceof HTMLFormElement)) return null;
    const forms = Array.from(document.querySelectorAll("form"));
    const action = new URL(form.getAttribute("action") || location.href, location.href);
    return Object.freeze({
      actionTarget: `${action.origin}${action.pathname}`,
      formIndex: forms.indexOf(form),
      formCount: forms.length,
    });
  }), remainingCaptchaObservationMs(page, deadlineAt));
}


export async function captchaHydrationFormState(
  page: Page,
  scope: CaptchaHydrationFormScope,
  deadlineAt: number,
): Promise<CaptchaHydrationFormState> {
  return boundedCaptchaObservation(page, () => page.evaluate((input) => {
    const forms = Array.from(document.querySelectorAll("form"));
    const form = forms[input.formIndex];
    if (!(form instanceof HTMLFormElement) || forms.length !== input.formCount) return "SCOPE_INVALID" as const;
    const action = new URL(form.getAttribute("action") || location.href, location.href);
    if (`${action.origin}${action.pathname}` !== input.actionTarget) return "SCOPE_INVALID" as const;
    const empty = Array.from(form.elements).every((element) => {
      if (element instanceof HTMLInputElement) {
        if (["submit", "button", "reset", "file", "image"].includes(element.type)) return true;
        if (element.type === "hidden" && /(?:captcha|challenge)/iu.test(`${element.name} ${element.id}`)) return true;
        if (["checkbox", "radio"].includes(element.type)) return element.checked === element.defaultChecked;
        return element.value === element.defaultValue;
      }
      if (element instanceof HTMLTextAreaElement) return element.value === element.defaultValue;
      if (element instanceof HTMLSelectElement) {
        const options = Array.from(element.options);
        if (element.multiple) return options.every((option) => option.selected === option.defaultSelected);
        const explicitDefault = options.findIndex((option) => option.defaultSelected);
        return element.selectedIndex === (explicitDefault >= 0 ? explicitDefault : options.length > 0 ? 0 : -1);
      }
      return true;
    });
    return empty ? "BOUND_EMPTY" as const : "FORM_FILLED" as const;
  }, scope), remainingCaptchaObservationMs(page, deadlineAt));
}


export async function boundedCaptchaFormSignature(
  form: CaptchaLocator,
  surface: ElementHandle<Element>,
  deadlineAt: number,
  page: Page,
) {
  return boundedCaptchaObservation(page, () => form.evaluate((node, input) => {
    if (!(node instanceof HTMLFormElement)) return "";
    const controls = Array.from(node.elements).filter((element): element is HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement | HTMLButtonElement =>
      element instanceof HTMLInputElement || element instanceof HTMLSelectElement
        || element instanceof HTMLTextAreaElement || element instanceof HTMLButtonElement)
      .filter((element) => !(input.surface.isConnected && input.surface.contains(element)));
    const descriptor = (element: Element) => {
      const base = {
        tag: element.tagName.toLowerCase(),
        name: element.getAttribute("name") ?? "",
        disabled: "disabled" in element && Boolean((element as HTMLInputElement).disabled),
        required: "required" in element && Boolean((element as HTMLInputElement).required),
      };
      if (element instanceof HTMLInputElement) return {
        ...base,
        type: element.type,
        value: element.value,
        checked: element.checked,
        formAttribute: element.getAttribute("form") ?? "",
        formAssociated: element.form === node,
        formAction: element.formAction,
        formMethod: element.formMethod,
        formEnctype: element.formEnctype,
        formTarget: element.formTarget,
        formNoValidate: element.formNoValidate,
      };
      if (element instanceof HTMLTextAreaElement) return {
        ...base,
        value: element.value,
        formAttribute: element.getAttribute("form") ?? "",
        formAssociated: element.form === node,
      };
      if (element instanceof HTMLSelectElement) return {
        ...base,
        multiple: element.multiple,
        selected: Array.from(element.options).map((option) => option.selected),
        formAttribute: element.getAttribute("form") ?? "",
        formAssociated: element.form === node,
      };
      if (element instanceof HTMLButtonElement) return {
        ...base,
        type: element.type,
        value: element.value,
        formAttribute: element.getAttribute("form") ?? "",
        formAssociated: element.form === node,
        formAction: element.formAction,
        formMethod: element.formMethod,
        formEnctype: element.formEnctype,
        formTarget: element.formTarget,
        formNoValidate: element.formNoValidate,
      };
      return base;
    };
    const action = new URL(node.getAttribute("action") || location.href, location.href);
    action.hash = "";
    return JSON.stringify({
      action: action.href,
      method: node.method.toLowerCase(),
      enctype: node.enctype,
      target: node.target,
      id: node.id,
      controls: controls.map(descriptor),
    });
  }, { surface }), remainingCaptchaObservationMs(page, deadlineAt));
}


export function clearCaptchaHydrationFormProof(page: Page) {
  const proof = captchaHydrationFormProofs.get(page);
  captchaHydrationFormProofs.delete(page);
  if (proof) void Promise.all([
    disposeBoundedCaptchaFormInvariant(proof.invariant),
    proof.surface.dispose().catch(() => undefined),
  ]);
}


export async function acquireBoundedCaptchaHandles(page: Page, locators: ReadonlyArray<CaptchaLocator | null>, deadlineAt: number) {
  const acquired: ElementHandle<Element>[] = [];
  let failed = false;
  try {
    return await boundedCaptchaObservation(page, () => Promise.all(locators.map(async (locator) => {
      const handle = locator ? await locator.elementHandle() : null;
      if (handle) {
        if (failed) await handle.dispose().catch(() => undefined);
        else acquired.push(handle);
      }
      return handle;
    })), remainingCaptchaObservationMs(page, deadlineAt));
  } catch (error) {
    failed = true;
    await Promise.all(acquired.map((handle) => handle.dispose().catch(() => undefined)));
    throw error;
  }
}


export async function boundedVisualVerifySignature(page: Page, verify: CaptchaLocator, deadlineAt: number) {
  const access = trackedCaptchaClickListenerKeys.get(page);
  if (!access) return null;
  return boundedCaptchaObservation(page, () => verify.evaluate((node, input) => {
    if (!(node instanceof HTMLElement) || !node.isConnected || !node.closest("form")) return null;
    const label = (node instanceof HTMLInputElement ? node.value : node.innerText).replace(/\s+/gu, " ").trim();
    if (!/^(?:verify|check|confirm)(?:\s+captcha)?$/iu.test(label)
      || node.matches(":disabled,[aria-disabled='true']")
      || (node instanceof HTMLButtonElement || node instanceof HTMLInputElement ? node.type !== "button"
        : !node.matches("div,span,[role='button']") || !!node.closest("a,button,input,select,textarea,label,[contenteditable='true']"))) return null;
    const tracker = (window as typeof window & Record<string, unknown>)[input.apiRef] as
      ((token: string, operation: "ids" | "property-click-id", target: EventTarget) => unknown) | undefined;
    if (typeof tracker !== "function") return null;
    const elements = Array.from(document.querySelectorAll("*"));
    const chain: Array<{ index: number; ids: number[]; property: number }> = [];
    for (let current: Element | null = node; current; current = current.parentElement) {
      const ids = tracker(input.token, "ids", current);
      const property = tracker(input.token, "property-click-id", current);
      if (!Array.isArray(ids) || !ids.every((id) => Number.isSafeInteger(id) && id !== 0)
        || typeof property !== "number" || !Number.isSafeInteger(property) || property < 0) return null;
      if (ids.length || property) chain.push({ index: elements.indexOf(current), ids, property });
    }
    for (const [index, target] of [[-1, document], [-2, window]] as const) {
      const ids = tracker(input.token, "ids", target);
      const property = tracker(input.token, "property-click-id", target);
      if (!Array.isArray(ids) || !ids.every((id) => Number.isSafeInteger(id) && id !== 0)
        || typeof property !== "number" || !Number.isSafeInteger(property) || property < 0) return null;
      if (ids.length || property) chain.push({ index, ids, property });
    }
    return chain.length ? JSON.stringify({ label, chain }) : null;
  }, access), remainingCaptchaObservationMs(page, deadlineAt));
}


export function sameUnconsumedVisualPixels(
  expectedImage: Buffer,
  currentImage: Buffer,
  consumedBoxes: CapturedBoundedVisualCaptcha["targetBoxes"],
) {
  const expected = decodePngPixels(expectedImage);
  const current = decodePngPixels(currentImage);
  if (!expected || !current || expected.width !== current.width || expected.height !== current.height
    || expected.channels !== current.channels) return false;
  for (let y = 0; y < expected.height; y += 1) {
    for (let x = 0; x < expected.width; x += 1) {
      if (consumedBoxes.some((box) => x >= Math.floor(box.x) && y >= Math.floor(box.y)
        && x < Math.ceil(box.x + box.width) && y < Math.ceil(box.y + box.height))) continue;
      const offset = (y * expected.width + x) * expected.channels;
      for (let channel = 0; channel < expected.channels; channel += 1) {
        if (expected.pixels[offset + channel] !== current.pixels[offset + channel]) return false;
      }
    }
  }
  return true;
}


export function pngRegionHasVisualSignal(
  image: Buffer,
  box: Readonly<{ x: number; y: number; width: number; height: number }>,
  allowUniformAgainstBackground = false,
) {
  const decoded = decodePngPixels(image);
  if (!decoded) return false;
  const dimensions = { width: decoded.width, height: decoded.height };
  const { channels, pixels } = decoded;
  const outerLeft = Math.max(0, Math.floor(box.x));
  const outerTop = Math.max(0, Math.floor(box.y));
  const outerRight = Math.min(dimensions.width, Math.ceil(box.x + box.width));
  const outerBottom = Math.min(dimensions.height, Math.ceil(box.y + box.height));
  const left = Math.max(0, Math.ceil(box.x + .5));
  const top = Math.max(0, Math.ceil(box.y + .5));
  const right = Math.min(dimensions.width, Math.floor(box.x + box.width - .5));
  const bottom = Math.min(dimensions.height, Math.floor(box.y + box.height - .5));
  if (right - left < 2 || bottom - top < 2) return false;
  const colors = new Map<number, number>();
  let minimum = 255;
  let maximum = 0;
  let sampled = 0;
  for (let y = top; y < bottom; y += 1) {
    for (let x = left; x < right; x += 1) {
      const offset = (y * dimensions.width + x) * channels;
      const alpha = channels === 4 ? pixels[offset + 3]! : 255;
      if (alpha < 204) continue;
      const red = pixels[offset]!;
      const green = pixels[offset + 1]!;
      const blue = pixels[offset + 2]!;
      minimum = Math.min(minimum, red, green, blue);
      maximum = Math.max(maximum, red, green, blue);
      const bucket = (red >> 3) << 10 | (green >> 3) << 5 | blue >> 3;
      colors.set(bucket, (colors.get(bucket) ?? 0) + 1);
      sampled += 1;
    }
  }
  if (sampled < 4) return false;
  const dominantEntry = [...colors.entries()].sort((leftEntry, rightEntry) => rightEntry[1] - leftEntry[1])[0]!;
  if (colors.size >= 2 && maximum - minimum >= 12
    && sampled - dominantEntry[1] >= Math.max(2, Math.ceil(sampled * .01))) return true;
  if (!allowUniformAgainstBackground) return false;
  const surroundingColors = new Map<number, number>();
  const ringLeft = Math.max(0, outerLeft - 2);
  const ringTop = Math.max(0, outerTop - 2);
  const ringRight = Math.min(dimensions.width, outerRight + 2);
  const ringBottom = Math.min(dimensions.height, outerBottom + 2);
  for (let y = ringTop; y < ringBottom; y += 1) {
    for (let x = ringLeft; x < ringRight; x += 1) {
      if (x >= outerLeft && x < outerRight && y >= outerTop && y < outerBottom) continue;
      const offset = (y * dimensions.width + x) * channels;
      if (channels === 4 && pixels[offset + 3]! < 204) continue;
      const bucket = (pixels[offset]! >> 3) << 10 | (pixels[offset + 1]! >> 3) << 5 | pixels[offset + 2]! >> 3;
      surroundingColors.set(bucket, (surroundingColors.get(bucket) ?? 0) + 1);
    }
  }
  const surroundingEntry = [...surroundingColors.entries()].sort((leftEntry, rightEntry) => rightEntry[1] - leftEntry[1])[0];
  if (!surroundingEntry || surroundingEntry[0] === dominantEntry[0]) return false;
  const channelDistance = (shift: number) => Math.abs((dominantEntry[0] >> shift & 31) - (surroundingEntry[0] >> shift & 31));
  return Math.max(channelDistance(10), channelDistance(5), channelDistance(0)) >= 2;
}


export function requestShapeInput(page: Page, request: Request, bindingHash?: string, formActionTarget?: string | null, sessionCookiePolicy?: CaptchaHydrationSessionCookiePolicy): CaptchaHydrationRequestShapeInput {
  let pageOrigin: string | null = null;
  let requestUrl: string | null = null;
  let requestOrigin: string | null = null;
  let requestPath: string | null = null;
  let queryKeys: string[] = [];
  try {
    pageOrigin = new URL(page.url()).origin;
    requestUrl = request.url();
    const parsed = new URL(requestUrl);
    requestOrigin = parsed.origin;
    requestPath = parsed.pathname;
    queryKeys = [...parsed.searchParams.keys()];
  } catch { /* projection records invalid URL without retaining it */ }
  let frame: CaptchaHydrationRequestShapeInput["frame"] = "unknown";
  try { frame = request.frame() === page.mainFrame() ? "main" : "other"; } catch { /* detached request */ }
  return { method: request.method(), resourceType: request.resourceType(), navigation: request.isNavigationRequest(), frame,
    pageOrigin, requestUrl, requestOrigin, requestPath, queryKeys, body: request.postDataBuffer(), headers: request.headers(), bindingHash, formActionTarget, sessionCookiePolicy };
}
