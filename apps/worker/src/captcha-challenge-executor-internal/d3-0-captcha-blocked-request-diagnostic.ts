import type { Page, Request } from "playwright";
import { PlaywrightStepError, discoverCaptchaChallenge } from "../scenarios/playwright-steps";
import { secureImgProofAccess } from "../secureimg-verification";
import type { StructuredPageState, CaptchaChallengeArtifact, CaptchaApplicationDiagnostic } from "@veriflow/shared";
import { type CaptchaProxy, CaptchaSolveError } from "../captcha-client";
import { captureTrackedFrameBinding, trackedRecaptchaContracts, hasCurrentTrackedWrapper, readTokenCaptchaResponse, imageCaptchaTopologyReason, imageCaptchaProofs, FulfillmentCaptchaBrokerError, captchaGridArtifactBindingHash, captchaCanonicalRequestFormDigest, retainedCaptchaGuardDiagnostic } from "./d2-0-fulfillment-captcha-hydration-authority";
import type { CaptchaRevealEffectReceipt, CaptchaChallengeRepository, UnappliedCaptchaReceipt, CustomImageGridRejectionReason } from "./d2-0-fulfillment-captcha-hydration-authority";
import { trackedRecaptchaChallenge, boundedCaptchaObservation, tokenCaptchaProofs, tokenChallengeHash, validImageBinding, CAPTCHA_HYDRATION_REASON, CAPTCHA_REVEAL_REASON, captchaCanonicalActionWindows, CaptchaCanonicalActionError } from "./d1-0-image-captcha-topology-reason";
import type { TrackedRecaptchaContract, ImageCaptchaTopologyReason, FulfillmentCaptchaReceipt, CustomImageGrid } from "./d1-0-image-captcha-topology-reason";
import { trackedRecaptchaPending, answerHash, tokenCaptchaProofResetInstalled, CaptchaObservationTimeoutError, imageHash, CaptchaLeaseDeadlineError, safeTaskId, captchaArtifactHash, isRevealHydrationNotSettledConflict, captchaCanonicalBodyDigest, CAPTCHA_CANONICAL_MAX_FOLLOWUP_READ_REQUESTS } from "./d0-0-fulfillment-captcha-contract-status";
import type { TokenApplyContract, TokenChallenge, ImageCaptchaBinding, CaptchaHydrationSessionCookiePolicy, FulfillmentCaptchaContractReason, CaptchaHydrationFormScope, CaptchaLocator, CaptchaCanonicalActionFailureCode, CaptchaCanonicalActionWindow, CaptchaCanonicalActionDispatchState } from "./d0-0-fulfillment-captcha-contract-status";

export type CaptchaBlockedRequestDiagnostic = Pick<CaptchaRevealEffectReceipt, "diagnosticSuffix" | "diagnosticProjection">;


/** The canonical route handler awaits this before allowing a provider-frame
 * response, so a widget cannot detach before its exact form binding is kept. */
export async function captureFulfillmentCaptchaRequest(page: Page, request: Request) {
  if (typeof request.resourceType !== "function" || typeof request.frame !== "function") return;
  const challenge = request.resourceType() === "document" ? trackedRecaptchaChallenge(request.url()) : null;
  const frame = request.frame();
  if (!challenge || frame === page.mainFrame()) return;
  const binding = await captureTrackedFrameBinding(frame);
  if (!binding || binding.formIndex < 0 || binding.formCount < 1) return;
  const contract = Object.freeze({ challenge, pageUrl: page.url(), ...binding });
  const existing = trackedRecaptchaContracts.get(page) ?? new Map<string, TrackedRecaptchaContract>();
  existing.set(`${challenge.kind}\u0000${challenge.siteKey}\u0000${challenge.apiDomain}\u0000${challenge.recaptchaDataSValue ?? ""}\u0000${binding.formIndex}`, contract);
  trackedRecaptchaContracts.set(page, existing);
}


export async function trackedCurrentRecaptchaContract(page: Page) {
  const pending = trackedRecaptchaPending.get(page) ?? [];
  if (pending.length) {
    await boundedCaptchaObservation(page, () => Promise.allSettled(pending).then(() => undefined));
  }
  const contracts = [...(trackedRecaptchaContracts.get(page)?.values() ?? [])];
  if (contracts.length > 1) {
    throw new PlaywrightStepError("Tracked reCAPTCHA resources are ambiguous", "captcha", false, { manualReviewCode: "legacy_captcha_ambiguous" });
  }
  return contracts[0] ?? null;
}


export async function captureTokenApplyContract(
  page: Page,
  challenge: NonNullable<Awaited<ReturnType<typeof discoverCaptchaChallenge>>>,
  tracked: TrackedRecaptchaContract | null,
): Promise<TokenApplyContract | null> {
  const responseSelector = challenge.kind === "hcaptcha"
    ? "textarea[name='h-captcha-response'], input[name='h-captcha-response']"
    : challenge.kind === "turnstile"
      ? "textarea[name='cf-turnstile-response'], input[name='cf-turnstile-response']"
      : "textarea[name='g-recaptcha-response'], input[name='g-recaptcha-response']";
  const topology = await boundedCaptchaObservation(page, () => page.evaluate((selector) => {
    const forms = Array.from(document.querySelectorAll("form"));
    const fields = Array.from(document.querySelectorAll(selector));
    const form = fields.length === 1 ? fields[0]!.closest("form") : null;
    const formIndex = form ? forms.indexOf(form) : null;
    const action = form instanceof HTMLFormElement
      ? new URL(form.getAttribute("action") || location.href, location.href)
      : null;
    return {
      formCount: forms.length,
      responseFieldCount: fields.length,
      formIndex,
      actionTarget: action ? `${action.origin}${action.pathname}` : null,
      responseFilled: fields.some((field) => (field as HTMLInputElement | HTMLTextAreaElement).value.trim().length > 0),
    };
  }, responseSelector));
  if (topology.responseFieldCount > 1 || topology.responseFilled) return null;
  // Real browser evaluation always returns actionTarget (possibly null). The
  // undefined fallback keeps the narrow legacy unit-page double compatible;
  // it cannot be reached by an actual page and therefore does not weaken the
  // production form binding.
  const actionTarget = topology.actionTarget === undefined
    ? (() => { try { const url = new URL(page.url()); return `${url.origin}${url.pathname}`; } catch { return null; } })()
    : topology.actionTarget;
  if (topology.responseFieldCount === 1 && topology.formIndex !== null && actionTarget) {
    return Object.freeze({
      pageUrl: page.url(),
      formCount: topology.formCount,
      formIndex: topology.formIndex,
      actionTarget,
      responseFieldCount: 1,
    });
  }
  if (challenge.kind === "recaptcha_v3" && topology.formCount === 1) {
    const actionTarget = await boundedCaptchaObservation(page, () => page.locator("form").evaluate((form) => {
      if (!(form instanceof HTMLFormElement)) return null;
      const action = new URL(form.getAttribute("action") || location.href, location.href);
      return `${action.origin}${action.pathname}`;
    }));
    return actionTarget
      ? Object.freeze({ pageUrl: page.url(), formCount: 1, formIndex: 0, actionTarget, responseFieldCount: 0 })
      : null;
  }
  if (!["recaptcha_v2", "recaptcha_v2_enterprise"].includes(challenge.kind)
    || !tracked || tracked.formCount !== 1 || tracked.formIndex !== 0
    || !(await hasCurrentTrackedWrapper(page, tracked))) return null;
  return Object.freeze({
    pageUrl: page.url(),
    formCount: 1,
    formIndex: 0,
    actionTarget: tracked.actionTarget,
    responseFieldCount: 0,
  });
}


export async function rememberTokenCaptchaProof(page: Page, challenge: TokenChallenge) {
  const response = await readTokenCaptchaResponse(page, challenge.kind);
  if (!response) return false;
  tokenCaptchaProofs.set(page, Object.freeze({
    pageUrl: page.url(),
    kind: challenge.kind,
    challengeHash: tokenChallengeHash(challenge),
    responseHash: answerHash(response),
  }));
  if (!tokenCaptchaProofResetInstalled.has(page) && typeof page.on === "function") {
    tokenCaptchaProofResetInstalled.add(page);
    page.on("framenavigated", (frame) => {
      if (frame === page.mainFrame()) tokenCaptchaProofs.delete(page);
    });
  }
  return true;
}


export async function hasCurrentTokenCaptchaProof(page: Page, challenge: TokenChallenge) {
  const proof = tokenCaptchaProofs.get(page);
  if (!proof || proof.pageUrl !== page.url() || proof.kind !== challenge.kind
    || proof.challengeHash !== tokenChallengeHash(challenge)) {
    tokenCaptchaProofs.delete(page);
    return false;
  }
  let response: string | null;
  try {
    response = await readTokenCaptchaResponse(page, challenge.kind);
  } catch (error) {
    if (error instanceof CaptchaObservationTimeoutError) throw error;
    response = null;
  }
  const current = Boolean(response) && answerHash(response!) === proof.responseHash;
  if (!current) tokenCaptchaProofs.delete(page);
  return current;
}


/** Returns only bounded classifications and worker-local element ordinals.
 * Site keys, URLs, HTML, image bytes and response values never become
 * canonical evidence. */
export async function observeRedactedCaptchaSignals(page: Page) {
  const proofAccess = secureImgProofAccess(page);
  const value = await boundedCaptchaObservation(page, () => page.evaluate((proofAccess) => {
    const visible = (node: Element) => {
      const element = node as HTMLElement;
      const style = getComputedStyle(element);
      return !element.hidden && element.getAttribute("aria-hidden") !== "true"
        && style.display !== "none" && style.visibility !== "hidden" && style.opacity !== "0"
        && element.getClientRects().length > 0;
    };
    const exactWidgets = Array.from(document.querySelectorAll([
      ".g-recaptcha[data-sitekey]",
      ".h-captcha[data-sitekey]",
      ".cf-turnstile[data-sitekey]",
      "[data-sitekey][class*='g-recaptcha' i]",
      "[data-sitekey][class*='h-captcha' i]",
      "[data-sitekey][class*='turnstile' i]",
    ].join(", ")));
    const providerIframes = Array.from(document.querySelectorAll([
      "iframe[src*='google.com/recaptcha/' i]",
      "iframe[src*='recaptcha.net/recaptcha/' i]",
      "iframe[src*='hcaptcha.com/' i]",
      "iframe[src*='challenges.cloudflare.com/' i]",
    ].join(", ")));
    const responseFields = Array.from(document.querySelectorAll([
      "textarea[name='g-recaptcha-response']",
      "input[name='g-recaptcha-response']",
      "textarea[name='h-captcha-response']",
      "input[name='h-captcha-response']",
      "textarea[name='cf-turnstile-response']",
      "input[name='cf-turnstile-response']",
    ].join(", ")));
    const genericSitekeys = Array.from(document.querySelectorAll([
      "[data-sitekey][class*='captcha' i]",
      "[data-site-key][class*='captcha' i]",
      "[data-sitekey][id*='captcha' i]",
      "[data-site-key][id*='captcha' i]",
    ].join(", "))).filter((node) => !exactWidgets.includes(node));
    const genericMarkers = Array.from(document.querySelectorAll("[class*='captcha' i], [id*='captcha' i]"))
      .filter((node) => {
        if (exactWidgets.includes(node) || genericSitekeys.includes(node)) return false;
        // Only the proven, unchanged native widget's original generic markers
        // are resolved. New token/provider/response-field signals stay intact.
        const api = proofAccess ? (window as unknown as Record<string, any>)[proofAccess.ref] : null;
        return typeof api !== "function" || api(proofAccess!.token, "covered", node) !== true;
      });
    const explicitCaptchaHint = /captcha/iu;
    const imageCaptchaHint = /(?:captcha|challenge|security[ _-]*code|verification[ _-]*code)/iu;
    const descriptor = (node: Element) => ["id", "class", "name", "alt", "title", "aria-label", "placeholder", "src", "data-testid"]
      .map((name) => node.getAttribute(name) ?? "").join(" ");
    const hasCaptchaAncestor = (node: Element, form: HTMLFormElement, hint: RegExp) => {
      let current: Element | null = node;
      while (current) {
        if (hint.test(descriptor(current))) return true;
        if (current === form) break;
        current = current.parentElement;
      }
      return false;
    };
    const forms = Array.from(document.querySelectorAll("form"));
    const pairs: Array<{ formIndex: number; imageIndex: number; answerIndex: number; answered: boolean }> = [];
    let imageEvidence = 0;
    let answerEvidence = 0;
    for (const [formIndex, form] of forms.entries()) {
      if (!visible(form)) continue;
      const allImages = Array.from(form.querySelectorAll("img, canvas"));
      const allAnswers = Array.from(form.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>("input, textarea"));
      const images = allImages
        .map((node, imageIndex) => ({ node, imageIndex }))
        .filter(({ node }) => visible(node) && (imageCaptchaHint.test(descriptor(node)) || hasCaptchaAncestor(node, form, imageCaptchaHint)));
      const answers = allAnswers
        .map((node, answerIndex) => ({ node, answerIndex }))
        .filter(({ node }) => {
          const type = node instanceof HTMLInputElement ? (node.type || "text").toLowerCase() : "textarea";
          const oneTimeCode = (node.getAttribute("autocomplete") || "").toLowerCase() === "one-time-code";
          const imageLinkedAnswer = images.length > 0
            && (imageCaptchaHint.test(descriptor(node)) || hasCaptchaAncestor(node, form, imageCaptchaHint));
          return !oneTimeCode && !responseFields.includes(node) && visible(node) && !node.disabled && !node.readOnly && ["text", "tel", "number", "textarea"].includes(type)
            && (explicitCaptchaHint.test(descriptor(node)) || hasCaptchaAncestor(node, form, explicitCaptchaHint) || imageLinkedAnswer);
        });
      imageEvidence += images.length;
      answerEvidence += answers.length;
      if (images.length === 1 && answers.length === 1) pairs.push({
        formIndex,
        imageIndex: images[0]!.imageIndex,
        answerIndex: answers[0]!.answerIndex,
        answered: answers[0]!.node.value.trim().length > 0,
      });
    }
    const visibleGenericMarkers = genericMarkers.filter(visible);
    const visibleGenericFrames = [...new Set(visibleGenericMarkers.flatMap((marker) => Array.from(marker.matches("iframe") ? [marker] : marker.querySelectorAll("iframe"))).filter(visible))];
    const visibleGenericImages = [...new Set(visibleGenericMarkers.flatMap((marker) => Array.from(marker.matches("img, canvas") ? [marker] : marker.querySelectorAll("img, canvas"))).filter(visible))];
    const visibleGenericSelectors = [...new Set(visibleGenericMarkers.flatMap((marker) => Array.from(marker.querySelectorAll("button, [role='button'], [role='checkbox'], input[type='checkbox']"))).filter(visible))];
    const loader = visibleGenericMarkers.some((marker) => {
      const descriptorText = descriptor(marker).toLowerCase();
      return marker.getAttribute("aria-busy") === "true" || marker.getAttribute("role") === "progressbar"
        || /(?:^|[ _-])(?:load(?:er|ing)?|spinner|pending|initializ(?:e|ing))(?:$|[ _-])/u.test(descriptorText);
    });
    const customGrid = visibleGenericImages.length >= 4 && visibleGenericImages.length <= 36
      && imageEvidence === visibleGenericImages.length && answerEvidence === 0
      && (visibleGenericSelectors.length <= 1 || visibleGenericSelectors.length === visibleGenericImages.length
        || visibleGenericSelectors.length === visibleGenericImages.length + 1);
    const provenFalseGeneric = visibleGenericMarkers.length > 0 && visibleGenericMarkers.every((marker) => {
      const text = (marker.textContent ?? "").replace(/\s+/gu, " ").trim().toLowerCase();
      const semanticStatus = marker.getAttribute("role") === "status" || marker.hasAttribute("aria-live");
      const explicitNegativeState = /^(?:no captcha|captcha (?:is )?(?:not required|disabled|inactive)|no challenge required)$/u.test(text);
      const containsChallengeSurface = marker.matches("img, canvas, iframe, input, textarea, button")
        || Boolean(marker.querySelector("img, canvas, iframe, input, textarea, button"));
      return semanticStatus && explicitNegativeState && !containsChallengeSurface;
    });
    const imageBinding = pairs.length === 1 && imageEvidence === 1 && answerEvidence === 1 ? pairs[0]! : null;
    const imageContract = customGrid
      ? "CUSTOM_GRID"
      : imageBinding
      ? imageBinding.answered ? "EXACT_FILLED" : "EXACT_EMPTY"
      : imageEvidence > 1 || answerEvidence > 1 || pairs.length > 1
        ? "AMBIGUOUS"
        : imageEvidence > 0 || answerEvidence > 0 || visibleGenericMarkers.length > 0 && !provenFalseGeneric
          ? "UNKNOWN"
          : "NONE";
    const unknownReason = imageEvidence > 0 && answerEvidence === 0
      ? "IMAGE_WITHOUT_ANSWER"
      : imageEvidence === 0 && answerEvidence > 0
        ? "ANSWER_WITHOUT_IMAGE"
        : imageEvidence > 0 && answerEvidence > 0
          ? "IMAGE_ANSWER_RELATION_UNPROVEN"
          : "VISIBLE_GENERIC_MARKER";
    return {
      tokenWidget: exactWidgets.length > 0,
      tokenWidgetVisible: exactWidgets.some(visible),
      providerIframe: providerIframes.length > 0,
      providerIframeVisible: providerIframes.some(visible),
      responseField: responseFields.length > 0,
      genericSitekey: genericSitekeys.length > 0,
      genericSitekeyVisible: genericSitekeys.some(visible),
      visibleGeneric: visibleGenericMarkers.length > 0,
      provenFalseGeneric,
      imageContract,
      imageBinding,
      unknownReason,
      genericFrame: visibleGenericFrames.length > 0,
      genericFrameLoading: visibleGenericFrames.some((frame) => {
        const source = frame.getAttribute("src")?.trim().toLowerCase() ?? "";
        return !source || source === "about:blank" || source === "about:srcdoc" || frame.hasAttribute("srcdoc");
      }),
      customGrid,
      loader,
    };
  }, proofAccess));
  if (value === null) {
    // A timed-out browser observation is not proof that no CAPTCHA exists.
    // Keep the execution boundary blocked until a later bounded observation
    // can classify the page safely.
    return { tokenWidget: false, tokenWidgetVisible: false, providerIframe: false, providerIframeVisible: false, responseField: false, genericSitekey: false, genericSitekeyVisible: false, visibleGeneric: true, provenFalseGeneric: false, imageContract: "UNKNOWN" as const, imageBinding: null, unknownReason: "UNKNOWN_CUSTOM_CHALLENGE" as const, genericFrame: false, genericFrameLoading: false, customGrid: false, loader: false, blocking: true };
  }
  if (typeof value !== "object") {
    return { tokenWidget: false, tokenWidgetVisible: false, providerIframe: false, providerIframeVisible: false, responseField: false, genericSitekey: false, genericSitekeyVisible: false, visibleGeneric: false, provenFalseGeneric: false, imageContract: "NONE" as const, imageBinding: null, unknownReason: "UNKNOWN_CUSTOM_CHALLENGE" as const, genericFrame: false, genericFrameLoading: false, customGrid: false, loader: false, blocking: false };
  }
  const raw = value as Record<string, unknown>;
  const provenFalseGeneric = raw.provenFalseGeneric === true;
  const imageContract = ["EXACT_EMPTY", "EXACT_FILLED", "CUSTOM_GRID", "AMBIGUOUS", "UNKNOWN"].includes(String(raw.imageContract))
    ? raw.imageContract as "EXACT_EMPTY" | "EXACT_FILLED" | "CUSTOM_GRID" | "AMBIGUOUS" | "UNKNOWN"
    : raw.visibleGeneric === true && !provenFalseGeneric ? "UNKNOWN" as const : "NONE" as const;
  const imageBinding = validImageBinding(raw.imageBinding) ? Object.freeze(raw.imageBinding) : null;
  const unknownReason: ImageCaptchaTopologyReason | "UNKNOWN_CUSTOM_CHALLENGE" =
    imageCaptchaTopologyReason(raw.unknownReason) ?? "UNKNOWN_CUSTOM_CHALLENGE";
  return {
    tokenWidget: raw.tokenWidget === true,
    tokenWidgetVisible: raw.tokenWidgetVisible === true,
    providerIframe: raw.providerIframe === true,
    providerIframeVisible: raw.providerIframeVisible === true,
    responseField: raw.responseField === true,
    genericSitekey: raw.genericSitekey === true,
    genericSitekeyVisible: raw.genericSitekeyVisible === true,
    visibleGeneric: raw.visibleGeneric === true,
    provenFalseGeneric,
    imageContract,
    imageBinding,
    unknownReason,
    genericFrame: raw.genericFrame === true,
    genericFrameLoading: raw.genericFrameLoading === true,
    customGrid: raw.customGrid === true,
    loader: raw.loader === true,
    blocking: raw.tokenWidgetVisible === true || raw.providerIframeVisible === true || raw.responseField === true
      || raw.genericSitekeyVisible === true || imageContract === "EXACT_EMPTY" || imageContract === "EXACT_FILLED" || imageContract === "CUSTOM_GRID" || imageContract === "AMBIGUOUS" || imageContract === "UNKNOWN",
  };
}


export async function hasCurrentImageCaptchaProof(page: Page, binding: ImageCaptchaBinding) {
  const proof = imageCaptchaProofs.get(page);
  if (!proof || !binding.answered || proof.formIndex !== binding.formIndex
    || proof.imageIndex !== binding.imageIndex || proof.answerIndex !== binding.answerIndex) return false;
  try {
    const form = page.locator("form").nth(binding.formIndex);
    const [image, answer] = await Promise.all([
      form.locator("img, canvas").nth(binding.imageIndex).screenshot({ type: "png", caret: "initial", timeout: 2_000 }),
      form.locator("input, textarea").nth(binding.answerIndex).inputValue({ timeout: 2_000 }),
    ]);
    const current = imageHash(image) === proof.imageHash && answerHash(answer) === proof.answerHash;
    if (!current) imageCaptchaProofs.delete(page);
    return current;
  } catch {
    imageCaptchaProofs.delete(page);
    return false;
  }
}


export type CaptchaChallengeExecutionInput = Readonly<{
  workRef: string;
  workerId: string;
  pageState: StructuredPageState;
  deadlineAt: number;
  repository: CaptchaChallengeRepository;
  advancedCaptchaEnabled?: boolean;
  advancedCaptchaAuthorityExpiresAt?: number;
  proxy?: CaptchaProxy;
  sessionCookiePolicy?: CaptchaHydrationSessionCookiePolicy;
}>;


export type CaptchaChallengeExecutionResult = Readonly<
  | { kind: "CLEARED"; receipt: FulfillmentCaptchaReceipt; snapshot: CaptchaChallengeArtifact }
  | { kind: "BLOCKED"; reason: FulfillmentCaptchaContractReason; snapshot: CaptchaChallengeArtifact | null }
  | { kind: "UNCERTAIN"; reason?: FulfillmentCaptchaContractReason; applicationDiagnostic?: CaptchaApplicationDiagnostic; receipt?: FulfillmentCaptchaReceipt | UnappliedCaptchaReceipt; snapshot: CaptchaChallengeArtifact | null }
>;


export class CaptchaVisualBindingLostError extends FulfillmentCaptchaBrokerError {
  constructor() {
    super("CONTRACT_INVALID", "NOT_DISPATCHED", undefined, "IMAGE_CHALLENGE_AMBIGUOUS");
  }
}


export function normalizeCaptchaPreDispatchFailure(error: unknown) {
  if (error instanceof CaptchaObservationTimeoutError) {
    return new FulfillmentCaptchaBrokerError("CONTRACT_INVALID", "NOT_DISPATCHED", undefined, "CAPTCHA_OBSERVATION_TIMEOUT");
  }
  if (error instanceof CaptchaLeaseDeadlineError) {
    return new FulfillmentCaptchaBrokerError("PROVIDER_FAILED", "NOT_DISPATCHED", undefined, "CAPTCHA_LEASE_DEADLINE_ELAPSED");
  }
  return new FulfillmentCaptchaBrokerError("PROVIDER_FAILED", "NOT_DISPATCHED", undefined, "NO_CHALLENGE");
}


export function normalizeCaptchaProviderFailure(error: unknown, receipt?: UnappliedCaptchaReceipt) {
  if (error instanceof CaptchaObservationTimeoutError) {
    return new FulfillmentCaptchaBrokerError(
      "CONTRACT_INVALID",
      receipt ? "CONFIRMED" : "NOT_DISPATCHED",
      receipt,
      "CAPTCHA_OBSERVATION_TIMEOUT",
    );
  }
  if (error instanceof CaptchaLeaseDeadlineError) {
    return new FulfillmentCaptchaBrokerError(
      "PROVIDER_FAILED",
      receipt ? "CONFIRMED" : "NOT_DISPATCHED",
      receipt,
      "CAPTCHA_LEASE_DEADLINE_ELAPSED",
    );
  }
  if (error instanceof CaptchaSolveError) {
    return new FulfillmentCaptchaBrokerError(
      "PROVIDER_FAILED",
      error.dispatchState,
      receipt,
      error.dispatchState === "NOT_DISPATCHED" ? "PROVIDER_PREFLIGHT_FAILED" : "PROVIDER_DISPATCH_AMBIGUOUS",
      undefined,
      undefined,
      safeTaskId(error.taskId),
      error.classification,
      error.retryable,
      error.errorCode,
    );
  }
  return new FulfillmentCaptchaBrokerError("PROVIDER_FAILED", receipt ? "CONFIRMED" : "AMBIGUOUS", receipt, "CAPTCHA_EXECUTION_FAILED");
}


export function captchaGridArtifact(
  artifactKind: "image_grid_click" | "recaptcha_click",
  size: `${number}x${number}`,
  imageCount: number,
  task: string,
  image: Buffer,
  realm: "main" | "child-frame",
  formScope: CaptchaHydrationFormScope,
): CaptchaChallengeArtifact {
  const [rows, columns] = size.split("x").map(Number);
  const taskTextHash = captchaArtifactHash(task);
  const bindingHash = captchaGridArtifactBindingHash(size, imageCount, task, formScope);
  const challengeHash = captchaArtifactHash(image, bindingHash);
  return Object.freeze({
    schemaVersion: "captcha-challenge-artifact/v1",
    artifactKind,
    bindingHash,
    snapshot: Object.freeze({
      schemaVersion: "captcha-challenge-snapshot/v1",
      challengeHash,
      realm,
      render: "grid",
      imageCount,
      rows,
      columns,
      taskTextHash,
    }),
  });
}


export type AuthorizedCaptcha = Extract<Awaited<ReturnType<CaptchaChallengeRepository["authorizeCaptcha"]>>, { authorized: true }>;

export type CustomImageGridAssessment = Readonly<
  | { status: "MATCH"; grid: CustomImageGrid }
  | { status: "REJECTED"; reason: CustomImageGridRejectionReason }
>;


export async function settleCaptchaRevealAfterHydration(
  repository: CaptchaChallengeRepository,
  workRef: string,
  input: Parameters<CaptchaChallengeRepository["settleCaptchaReveal"]>[1],
  deadlineAt: number,
) {
  const delays = [250, 750, 1_500, 3_000, 5_000, 8_000] as const;
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await repository.settleCaptchaReveal(workRef, input);
    } catch (error) {
      if (!isRevealHydrationNotSettledConflict(error) || attempt >= delays.length || Date.now() + delays[attempt]! + 100 >= deadlineAt) throw error;
      await new Promise<void>((resolve) => setTimeout(resolve, delays[attempt]));
    }
  }
}


export type CaptchaRevealBoundary = Readonly<{
  effect: () => Promise<CaptchaRevealEffectReceipt | null>;
  sealReads: () => void;
  beginProviderWait: (marker: CaptchaLocator) => Promise<boolean>;
  finishProviderWait: () => Promise<boolean>;
  beginApply: () => Promise<boolean>;
  release: () => Promise<CaptchaRevealEffectReceipt | null>;
  abandon: () => void;
}>;


export function captchaRevealReason(effect: CaptchaRevealEffectReceipt) {
  const rejection = effect.diagnosticProjection?.rejection;
  return rejection ? CAPTCHA_HYDRATION_REASON[rejection] : CAPTCHA_REVEAL_REASON[effect.effect];
}


export async function captchaCanonicalRequestAllowed(page: Page, request: Request) {
  const action = captchaCanonicalActionWindows.get(page);
  if (!action) return false;
  if (action.allowedRequests.has(request)) return true;
  const redirectedFrom = request.redirectedFrom();
  if (redirectedFrom && action.allowedRequests.has(redirectedFrom)) {
    try {
      if (request.frame() !== page.mainFrame()) return false;
      const primary = action.primaryRequest;
      if (!primary || new URL(request.url()).origin !== new URL(primary.url()).origin) return false;
      const method = request.method();
      const priorMethod = redirectedFrom.method();
      if (method !== priorMethod && !["GET", "HEAD"].includes(method)) return false;
      if (method === priorMethod && action.expectedBodyDigest
        && captchaCanonicalBodyDigest(request.postDataBuffer() ?? Buffer.alloc(0)) !== action.expectedBodyDigest) return false;
      if (method === priorMethod && action.expectedBodyFormDigest
        && await captchaCanonicalRequestFormDigest(request) !== action.expectedBodyFormDigest) return false;
    } catch { return false; }
    action.allowedRequests.add(request);
    action.pendingRequests.add(request);
    action.lastActivityAt = Date.now();
    return true;
  }
  if (action.primaryRequest) {
    const followupReadsAllowed = action.kind === "READ_NAVIGATION" || action.allowFollowupReadNavigation;
    if (followupReadsAllowed && action.followupReadRequests < CAPTCHA_CANONICAL_MAX_FOLLOWUP_READ_REQUESTS) {
      try {
        const method = request.method();
        const frame = request.frame();
        const target = new URL(request.url());
        const mainFrameNavigation = frame === page.mainFrame() && request.isNavigationRequest();
        if (!mainFrameNavigation && ["GET", "HEAD", "OPTIONS"].includes(method)
          && !request.postDataBuffer() && frame.page() === page
          && ["http:", "https:"].includes(target.protocol) && !target.username && !target.password) {
          action.followupReadRequests += 1;
          action.allowedRequests.add(request);
          action.pendingRequests.add(request);
          action.lastActivityAt = Date.now();
          return true;
        }
      } catch { /* A malformed or detached request remains blocked. */ }
    }
    if (!action.allowFollowupReadNavigation || action.followupNavigation) return false;
    try {
      if (request.frame() !== page.mainFrame() || !request.isNavigationRequest()) return false;
      if (!["GET", "HEAD"].includes(request.method()) || request.postDataBuffer()) return false;
      const target = new URL(request.url());
      const primary = new URL(action.primaryRequest.url());
      if (target.origin !== primary.origin || target.username || target.password) return false;
    } catch { return false; }
    action.followupNavigation = request;
    action.allowedRequests.add(request);
    action.pendingRequests.add(request);
    action.lastActivityAt = Date.now();
    return true;
  }
  try {
    if (request.frame() !== page.mainFrame()) return false;
  } catch { return false; }
  const method = request.method();
  const isRead = ["GET", "HEAD", "OPTIONS"].includes(method);
  const isNavigation = request.isNavigationRequest();
  if (action.kind === "READ_NAVIGATION" && (!isRead || !isNavigation)) return false;
  if (action.kind === "READ_NAVIGATION" && !action.expectedUrl) return false;
  if (action.kind === "MUTATION" && isRead && !isNavigation) return false;
  if (action.expectedMethod && method !== action.expectedMethod) return false;
  if (action.expectedBodyDigest
    && captchaCanonicalBodyDigest(request.postDataBuffer() ?? Buffer.alloc(0)) !== action.expectedBodyDigest) return false;
  if (action.expectedBodyFormDigest
    && await captchaCanonicalRequestFormDigest(request) !== action.expectedBodyFormDigest) return false;
  if (action.navigationRequired && !isNavigation) return false;
  if (action.expectedUrl) {
    try {
      const actual = new URL(request.url());
      const expected = new URL(action.expectedUrl);
      actual.hash = "";
      expected.hash = "";
      if (actual.href !== expected.href) return false;
    } catch { return false; }
  }
  action.primaryRequest = request;
  action.primaryRequestState = "PENDING";
  action.allowedRequests.add(request);
  action.pendingRequests.add(request);
  action.lastActivityAt = Date.now();
  return true;
}


export function captchaCanonicalActionFailure(
  code: CaptchaCanonicalActionFailureCode,
  window: CaptchaCanonicalActionWindow,
  page: Page,
  cause?: unknown,
) {
  const dispatchState: CaptchaCanonicalActionDispatchState = !window.primaryRequest
    ? "NOT_DISPATCHED"
    : window.primaryRequestState === "FINISHED" || window.primaryResponseStatus !== null ? "CONFIRMED" : "AMBIGUOUS";
  return new CaptchaCanonicalActionError(code, dispatchState, window.primaryResponseStatusClass, retainedCaptchaGuardDiagnostic(page), cause);
}
