import { describe, expect, it } from "vitest";
import { hasCompleteCaptchaInstructionTarget } from "../src/index.js";

describe("CAPTCHA instruction target", () => {
  it.each([
    "Select all images with .",
    "Select all images with",
    "Select all images containing:",
    "Click every square that shows an...",
    "Choose all pictures of the",
    "Click the matching objects.",
    "   ...   ",
  ])("rejects an empty or truncated target: %s", (instruction) => {
    expect(hasCompleteCaptchaInstructionTarget(instruction)).toBe(false);
  });

  it.each([
    "Select all images with traffic lights.",
    "Click every square containing a bicycle",
    "Choose the photos showing buses",
    "Tap boats",
  ])("accepts a concrete target: %s", (instruction) => {
    expect(hasCompleteCaptchaInstructionTarget(instruction)).toBe(true);
  });
});
