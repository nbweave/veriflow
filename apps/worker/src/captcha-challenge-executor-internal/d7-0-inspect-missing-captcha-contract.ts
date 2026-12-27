import type { Page } from "playwright";
import { observeRedactedCaptchaSignals, hasCurrentImageCaptchaProof } from "./d3-0-captcha-blocked-request-diagnostic";
import type { FulfillmentCaptchaContractInspection } from "./d1-0-image-captcha-topology-reason";
import { hasCurrentRecaptchaClickProof } from "./d4-3-captcha-hydration-form-scope";
import { recaptchaFrameTopology } from "./d3-3-bounded-visual-apply-step-still-bound";
import { findExactCustomImageGrid } from "./d6-0-arm-captcha-apply-guard";
import { findExactCustomGridTrigger } from "./d3-1-find-exact-custom-grid-trigger";

export async function inspectMissingCaptchaContract(
  page: Page,
  existingSignals?: Awaited<ReturnType<typeof observeRedactedCaptchaSignals>>,
  recaptchaClickEnabled = false,
  expectedBindingHash?: string,
): Promise<FulfillmentCaptchaContractInspection> {
  const signals = existingSignals ?? await observeRedactedCaptchaSignals(page);
  if (await hasCurrentRecaptchaClickProof(page)) {
    return { status: "SUPPORTED", reason: "EXACT_CHALLENGE", blocking: false, kind: "recaptcha_click" };
  }
  const topology = recaptchaFrameTopology(page);
  if (recaptchaClickEnabled && topology.ambiguous) {
    return { status: "CONTRACT_AMBIGUOUS", reason: "MULTIPLE_CHALLENGES", blocking: true };
  }
  if (recaptchaClickEnabled && (topology.anchor || topology.challenge)) {
    return { status: "SUPPORTED", reason: "EXACT_CHALLENGE", blocking: true, kind: "recaptcha_click" };
  }
  if (topology.fallback) return { status: "CONTRACT_INCOMPLETE", reason: "RECAPTCHA_FALLBACK_CONTRACT", blocking: true };
  if (topology.unsupportedProvider) return { status: "CONTRACT_INCOMPLETE", reason: "RECAPTCHA_PROVIDER_FRAME_UNSUPPORTED", blocking: true };
  if (signals.tokenWidget) return { status: "CONTRACT_INCOMPLETE", reason: "TOKEN_WIDGET_MISSING_CONTRACT", blocking: signals.tokenWidgetVisible };
  if (signals.providerIframe) return { status: "CONTRACT_INCOMPLETE", reason: "PROVIDER_IFRAME_MISSING_CONTRACT", blocking: signals.providerIframeVisible };
  if (signals.responseField) return { status: "CONTRACT_INCOMPLETE", reason: "PROVIDER_RESPONSE_FIELD_MISSING_CONTRACT", blocking: true };
  if (signals.genericSitekey) return { status: "CONTRACT_INCOMPLETE", reason: "GENERIC_SITEKEY_MARKER", blocking: signals.genericSitekeyVisible };
  if (signals.imageContract === "EXACT_EMPTY") return { status: "SUPPORTED", reason: "EXACT_CHALLENGE", blocking: true, kind: "image_to_text" };
  if (signals.imageContract === "EXACT_FILLED") {
    const proven = signals.imageBinding ? await hasCurrentImageCaptchaProof(page, signals.imageBinding) : false;
    return proven
      ? { status: "SUPPORTED", reason: "EXACT_CHALLENGE", blocking: false, kind: "image_to_text" }
      : { status: "CONTRACT_INCOMPLETE", reason: "IMAGE_ANSWER_UNPROVEN", blocking: true };
  }
  if (signals.loader) return { status: "CONTRACT_INCOMPLETE", reason: "CHALLENGE_LOADER", blocking: true };
  if (signals.genericFrame) {
    return { status: "CONTRACT_INCOMPLETE", reason: signals.genericFrameLoading ? "CHALLENGE_FRAME_LOADING" : "CHALLENGE_FRAME_UNCLASSIFIED", blocking: true };
  }
  if (signals.customGrid && signals.imageContract === "CUSTOM_GRID") {
    return recaptchaClickEnabled && await findExactCustomImageGrid(page)
      ? { status: "SUPPORTED", reason: "EXACT_CHALLENGE", blocking: true, kind: "image_grid_click" }
      : { status: "CONTRACT_INCOMPLETE", reason: "CUSTOM_IMAGE_GRID_UNPROVEN", blocking: true };
  }
  if (recaptchaClickEnabled && signals.imageContract === "UNKNOWN"
    && signals.unknownReason === "VISIBLE_GENERIC_MARKER") {
    const assessment = await findExactCustomGridTrigger(page, expectedBindingHash);
    if (assessment.status === "MATCH") {
      const trigger = assessment.trigger;
      return {
        status: "SUPPORTED",
        reason: "EXACT_CHALLENGE",
        blocking: true,
        kind: "image_grid_click",
        ...(trigger.bindingRequired ? { bindingHash: trigger.bindingHash } : {}),
      };
    }
    return { status: "CONTRACT_INCOMPLETE", reason: assessment.reason, blocking: true };
  }
  if (signals.imageContract === "AMBIGUOUS") return { status: "CONTRACT_AMBIGUOUS", reason: "IMAGE_CHALLENGE_AMBIGUOUS", blocking: true };
  if (signals.imageContract === "UNKNOWN") {
    return { status: "CONTRACT_INCOMPLETE", reason: signals.unknownReason, blocking: true };
  }
  if (signals.provenFalseGeneric) return { status: "CONTRACT_INVALID", reason: "FALSE_GENERIC_MARKER", blocking: false };
  return { status: "CONTRACT_INVALID", reason: "NO_CHALLENGE", blocking: false };
}
