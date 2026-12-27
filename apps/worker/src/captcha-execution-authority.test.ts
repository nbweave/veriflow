import { describe, expect, it } from "vitest";
import { advancedCaptchaExecutionDeadline, captchaPreDispatchCaptureTimeoutMs, captchaPreDispatchExecutionDeadline } from "./captcha-challenge-executor";

describe("advanced CAPTCHA execution authority", () => {
  it("clamps execution to the earlier claim-bound authority expiry", () => {
    expect(advancedCaptchaExecutionDeadline(true, 5_000, 9_000, 1_000)).toBe(5_000);
    expect(advancedCaptchaExecutionDeadline(true, 9_000, 5_000, 1_000)).toBe(5_000);
  });

  it("fails closed when the durable authority is absent or expired", () => {
    expect(advancedCaptchaExecutionDeadline(false, 5_000, 9_000, 1_000)).toBeNull();
    expect(advancedCaptchaExecutionDeadline(true, 1_000, 9_000, 1_000)).toBeNull();
  });

  it("reserves callback time before a live CAPTCHA claim expires", () => {
    expect(captchaPreDispatchExecutionDeadline(30_000, 1_000)).toBe(14_000);
    expect(captchaPreDispatchExecutionDeadline(17_000, 1_000)).toBe(17_000);
    expect(captchaPreDispatchExecutionDeadline(1_000, 1_000)).toBe(1_000);
  });

  it("caps pre-provider observation before it can consume the settlement reserve", () => {
    expect(captchaPreDispatchCaptureTimeoutMs(61_000, 1_000)).toBe(45_000);
    expect(captchaPreDispatchCaptureTimeoutMs(31_000, 1_000)).toBe(30_000);
    expect(captchaPreDispatchCaptureTimeoutMs(1_000, 1_000)).toBe(1);
  });
});
