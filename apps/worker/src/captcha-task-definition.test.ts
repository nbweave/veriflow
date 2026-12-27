import { describe, expect, it } from "vitest";
import { extractUniqueRecaptchaTaskDefinition } from "./captcha-challenge-executor";

describe("reCAPTCHA task definition observer", () => {
  it("extracts one exact classification id from a bounded Google response", () => {
    expect(extractUniqueRecaptchaTaskDefinition(String.raw`["Select buses","\/m\/01bjv"]`)).toBe("/m/01bjv");
  });

  it("fails closed when the response is absent, oversized, or ambiguous", () => {
    expect(extractUniqueRecaptchaTaskDefinition("[]")).toBeNull();
    expect(extractUniqueRecaptchaTaskDefinition(`["/m/01bjv","/m/015qff"]`)).toBeNull();
    expect(extractUniqueRecaptchaTaskDefinition("x".repeat(1_000_001))).toBeNull();
  });
});
