import type { Page } from "playwright";
import { discoverCaptchaChallenge } from "../scenarios/playwright-steps";
import type { FulfillmentCaptchaContractInspection } from "./d1-0-image-captcha-topology-reason";
import { inspectFulfillmentCaptchaContractOnce } from "./d8-0-inspect-fulfillment-captcha-contract-once";
import { CaptchaObservationTimeoutError } from "./d0-0-fulfillment-captcha-contract-status";
import { captchaObservationTimeoutInspection } from "./d2-0-fulfillment-captcha-hydration-authority";

/** One instantaneous, fail-closed classification. Canonical read-only page
 * snapshots use this so they cannot consume the broker's bounded hydration
 * window before an authorized CAPTCHA solve begins. */
export async function inspectFulfillmentCaptchaContractSnapshot(
  page: Page,
  discover: typeof discoverCaptchaChallenge = discoverCaptchaChallenge,
  recaptchaClickEnabled = false,
): Promise<FulfillmentCaptchaContractInspection> {
  try {
    return await inspectFulfillmentCaptchaContractOnce(page, discover, recaptchaClickEnabled);
  } catch (error) {
    if (error instanceof CaptchaObservationTimeoutError) return captchaObservationTimeoutInspection();
    throw error;
  }
}
