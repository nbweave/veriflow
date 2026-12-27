import type { CaptchaApplicationDiagnostic, CaptchaChallengeArtifact, CaptchaBoundedVisualRejectionDetails } from "@veriflow/shared";
import type { Page, Request, ElementHandle } from "playwright";
import { createHmac } from "node:crypto";
import { FulfillmentCaptchaBrokerError, captchaObservationWindowMs } from "./d2-0-fulfillment-captcha-hydration-authority";
import { captchaApplicationProgress } from "./d0-0-fulfillment-captcha-contract-status";
import type { CaptchaHydrationFormScope, CaptureVisualRejection, CaptchaHydrationSessionCookiePolicy, CaptchaLocator } from "./d0-0-fulfillment-captcha-contract-status";
import type { CaptchaBlockedRequestDiagnostic, CustomImageGridAssessment } from "./d3-0-captcha-blocked-request-diagnostic";
import { withCaptchaBlockedRequestDiagnostic, runCaptchaPostSolveCanonicalActionWithReceipt } from "./d4-1-discover-current-captcha-challenge";
import { boundedCaptchaObservation, remainingCaptchaObservationMs } from "./d1-0-image-captcha-topology-reason";
import type { CapturedBoundedVisualCaptcha, CaptchaHydrationRequestDiagnosticSuffix } from "./d1-0-image-captcha-topology-reason";
import { captureStrictBoundedVisualCaptcha } from "./d3-2-capture-strict-bounded-visual-captcha";
import { captureSurfaceBoundedVisualCaptcha } from "./d4-2-capture-surface-bounded-visual-captcha";
import { captchaHydrationRequestAnalysis, assessExactCustomImageGridOnce, requireExactRecaptchaTopology } from "./d4-3-captcha-hydration-form-scope";
import { findRecaptchaGrid } from "./d3-3-bounded-visual-apply-step-still-bound";

export function withCaptchaApplicationDiagnostic(
  error: FulfillmentCaptchaBrokerError,
  progress: ReturnType<typeof captchaApplicationProgress>,
  guard?: CaptchaApplicationDiagnostic["guard"],
  requestDiagnostic?: CaptchaBlockedRequestDiagnostic,
) {
  withCaptchaBlockedRequestDiagnostic(error, requestDiagnostic);
  // A cleanup failure must not replace the original failure's progress.
  error.applicationDiagnostic ??= Object.freeze({
    schemaVersion: "captcha-application/v1",
    reason: error.reason,
    ...progress,
    ...(guard ? { guard } : {}),
  });
  return error;
}


/** Keeps the post-CAPTCHA routes armed while one canonical action runs. Only
 * its first exact request (plus redirects) may cross the boundary. A canonical
 * document may load a bounded number of body-free reads; an admitted mutation
 * may also opt into one same-origin read navigation used by AJAX success
 * handlers. A second mutation remains blocked. */
export async function runCaptchaPostSolveCanonicalAction<T>(
  page: Page,
  input: Readonly<{
    kind: "READ_NAVIGATION" | "MUTATION";
    expectedUrl?: string;
    expectedMethod?: string;
    expectedBodyDigest?: string;
    expectedBodyFormDigest?: string;
    navigationRequired?: boolean;
    allowFollowupReadNavigation?: boolean;
    deadlineAt?: number;
  }>,
  action: () => Promise<T>,
) {
  return (await runCaptchaPostSolveCanonicalActionWithReceipt(page, input, action)).value;
}


export async function captureBoundedVisualCaptcha(
  page: Page,
  deadlineAt: number,
  scope?: CaptchaHydrationFormScope,
  expectedArtifact?: CaptchaChallengeArtifact,
  diagnostics?: CaptchaBoundedVisualRejectionDetails[],
  captureRejection?: CaptureVisualRejection,
): Promise<CapturedBoundedVisualCaptcha | null> {
  return await captureStrictBoundedVisualCaptcha(page, deadlineAt, scope, expectedArtifact, diagnostics)
    ?? captureSurfaceBoundedVisualCaptcha(page, deadlineAt, scope, expectedArtifact, diagnostics, captureRejection);
}


export function captchaHydrationRequestDiagnosticSuffix(page: Page, request: Request, bindingHash?: string, proofKey?: string, formActionTarget?: string | null, sessionCookiePolicy?: CaptchaHydrationSessionCookiePolicy) {
  const analysis = captchaHydrationRequestAnalysis(page, request, bindingHash, formActionTarget, sessionCookiePolicy);
  const { projection } = analysis;
  const coarse = `hr_${projection.method}_${projection.origin === "invalid" ? "cross" : projection.origin}_${projection.resource}_${projection.bodySize}_${projection.targetHash}`;
  if (!proofKey || !analysis.structure) return coarse as CaptchaHydrationRequestDiagnosticSuffix;
  const proof = createHmac("sha256", proofKey).update(analysis.structure).digest("hex");
  return `${coarse}_proof_${proof}` as CaptchaHydrationRequestDiagnosticSuffix;
}


export async function assessExactCustomImageGrid(
  page: Page,
  deadlineAt?: number,
  boundMarker?: CaptchaLocator,
  boundMarkerHandle?: ElementHandle<Element>,
): Promise<CustomImageGridAssessment> {
  return boundedCaptchaObservation(
    page,
    () => assessExactCustomImageGridOnce(page, boundMarker, boundMarkerHandle),
    captchaObservationWindowMs(page, deadlineAt),
  );
}


export async function waitForRecaptchaGrid(page: Page, deadlineAt: number) {
  const stopAt = Math.min(deadlineAt, Date.now() + 5_000);
  while (Date.now() < stopAt) {
    const topology = requireExactRecaptchaTopology(page);
    const grid = topology.challenge ? await findRecaptchaGrid(topology.challenge, deadlineAt) : null;
    if (grid) return grid;
    const waitMs = Math.min(100, stopAt - Date.now());
    if (waitMs > 0) await new Promise<void>((resolve) => setTimeout(resolve, waitMs));
  }
  if (Date.now() >= deadlineAt) remainingCaptchaObservationMs(page, deadlineAt);
  return null;
}
