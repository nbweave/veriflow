import type { Page } from "playwright";
import { discoverCaptchaChallenge } from "../scenarios/playwright-steps";
import { hydrationWaitModes } from "./d1-0-image-captcha-topology-reason";
import type { FulfillmentCaptchaContractInspection } from "./d1-0-image-captcha-topology-reason";
import { inspectFulfillmentCaptchaContractSnapshot } from "./d9-0-inspect-fulfillment-captcha-contract-snapshot";
import { shouldRecheckAfterHydration, revealSingleCaptchaSurface, captchaObservationTimeoutInspection } from "./d2-0-fulfillment-captcha-hydration-authority";
import { captchaHydrationWaits, REVEALED_CAPTCHA_HYDRATION_WAIT_MS, CAPTCHA_HYDRATION_WAIT_MS, CaptchaObservationTimeoutError } from "./d0-0-fulfillment-captcha-contract-status";

export async function inspectFulfillmentCaptchaContract(
  page: Page,
  discover: typeof discoverCaptchaChallenge = discoverCaptchaChallenge,
  recaptchaClickEnabled = false,
): Promise<FulfillmentCaptchaContractInspection> {
  try {
    const inspection = await inspectFulfillmentCaptchaContractSnapshot(page, discover, recaptchaClickEnabled);
    if (!shouldRecheckAfterHydration(inspection) || typeof page.waitForTimeout !== "function") return inspection;
    const waitedModes = hydrationWaitModes(page);
    if (waitedModes.has(recaptchaClickEnabled)) return inspection;
    waitedModes.add(recaptchaClickEnabled);
    captchaHydrationWaits.set(page, waitedModes);
    const revealedOffscreenSurface = await revealSingleCaptchaSurface(page);
    const waitMs = (recaptchaClickEnabled && (inspection.reason === "VISIBLE_GENERIC_MARKER" || inspection.reason.startsWith("CUSTOM_GRID_"))) || revealedOffscreenSurface
      ? REVEALED_CAPTCHA_HYDRATION_WAIT_MS
      : CAPTCHA_HYDRATION_WAIT_MS;
    await page.waitForTimeout(waitMs);
    const hydrated = await inspectFulfillmentCaptchaContractSnapshot(page, discover, recaptchaClickEnabled);
    return !hydrated.blocking && !(hydrated.status === "CONTRACT_INVALID" && hydrated.reason === "FALSE_GENERIC_MARKER")
      ? inspection
      : hydrated;
  } catch (error) {
    if (error instanceof CaptchaObservationTimeoutError) return captchaObservationTimeoutInspection();
    throw error;
  }
}
