import { describe, expect, it } from "vitest";
import {
  isCaptchaProviderCompatible,
  selectCaptchaProviderRoute,
  supportedCaptchaKindsForProvider
} from "../src/captcha-provider-compatibility.js";

describe("CAPTCHA provider compatibility policy", () => {
  it("routes the observed recaptcha.net domain only to its confirmed parameter mapping", () => {
    for (const kind of ["recaptcha_v2", "recaptcha_v2_enterprise", "recaptcha_v3"] as const) {
      expect(selectCaptchaProviderRoute(kind, ["capmonster", "capguru", "rucaptcha"], "capmonster", { recaptchaApiDomain: "recaptcha.net" }))
        .toEqual({ providers: ["rucaptcha"], incompatibleProviders: ["capmonster", "capguru"], primary: "rucaptcha" });
      expect(selectCaptchaProviderRoute(kind, undefined, undefined, { recaptchaApiDomain: "google.com" }))
        .toEqual(selectCaptchaProviderRoute(kind));
    }
  });
  it("fails closed for hCaptcha token solving and keeps reCAPTCHA v2 Enterprise on CapMonster", () => {
    expect(isCaptchaProviderCompatible("capmonster", "hcaptcha")).toBe(false);
    expect(isCaptchaProviderCompatible("capguru", "hcaptcha")).toBe(false);
    expect(isCaptchaProviderCompatible("capguru", "recaptcha_v2_enterprise")).toBe(false);
    expect(isCaptchaProviderCompatible("capmonster", "recaptcha_v2_enterprise")).toBe(true);
  });

  it("selects compatible primary and fallback providers deterministically", () => {
    const hcaptcha = selectCaptchaProviderRoute("hcaptcha");
    expect(hcaptcha).toEqual({
      providers: [],
      incompatibleProviders: ["capmonster", "capguru", "rucaptcha"]
    });

    const enterprise = selectCaptchaProviderRoute("recaptcha_v2_enterprise", ["capmonster", "capguru"], "capguru");
    expect(enterprise).toMatchObject({
      providers: ["capmonster"],
      incompatibleProviders: ["capguru"],
      primary: "capmonster"
    });
    expect(enterprise.fallback).toBeUndefined();
    expect(selectCaptchaProviderRoute("turnstile", ["capmonster", "capguru"], "capguru")).toEqual({
      providers: ["capmonster"],
      incompatibleProviders: ["capguru"],
      primary: "capmonster"
    });
  });

  it("keeps reCAPTCHA v3 Enterprise exclusively on CapMonster", () => {
    const enterpriseV3 = selectCaptchaProviderRoute(
      "recaptcha_v3",
      ["capmonster", "capguru"],
      "capguru",
      { recaptchaV3Enterprise: true }
    );

    expect(enterpriseV3).toEqual({
      providers: ["capmonster"],
      incompatibleProviders: ["capguru"],
      primary: "capmonster"
    });
    expect(isCaptchaProviderCompatible("capmonster", "recaptcha_v3", { recaptchaV3Enterprise: true })).toBe(true);
    expect(isCaptchaProviderCompatible("capguru", "recaptcha_v3", { recaptchaV3Enterprise: true })).toBe(false);
    expect(selectCaptchaProviderRoute("recaptcha_v3").providers).toEqual(["capmonster", "capguru", "rucaptcha"]);
    expect(isCaptchaProviderCompatible("rucaptcha", "recaptcha_v3", { recaptchaV3Enterprise: true })).toBe(true);
  });

  it("does not route a mixed contract when no provider supports every kind", () => {
    expect(selectCaptchaProviderRoute(["hcaptcha", "recaptcha_v2_enterprise"])).toEqual({
      providers: [],
      incompatibleProviders: ["capmonster", "capguru", "rucaptcha"]
    });
  });

  it("reports provider capabilities directly from the policy", () => {
    expect(supportedCaptchaKindsForProvider("capmonster")).not.toContain("hcaptcha");
    expect(supportedCaptchaKindsForProvider("capguru")).not.toContain("hcaptcha");
    expect(supportedCaptchaKindsForProvider("capguru")).not.toContain("recaptcha_v2_enterprise");
    expect(supportedCaptchaKindsForProvider("capguru")).not.toContain("turnstile");
    expect(selectCaptchaProviderRoute("visual_click_coordinates")).toEqual({
      providers: ["rucaptcha"],
      incompatibleProviders: ["capmonster", "capguru"],
      primary: "rucaptcha"
    });
  });

  it("routes documented advanced challenge tasks exclusively to CapMonster", () => {
    const advancedKinds = [
      "cloudflare_challenge",
      "cloudflare_waiting_room",
      "datadome",
      "aws_waf"
    ] as const;

    for (const kind of advancedKinds) {
      expect(selectCaptchaProviderRoute(kind)).toEqual({
        providers: ["capmonster"],
        incompatibleProviders: ["capguru", "rucaptcha"],
        primary: "capmonster"
      });
      expect(isCaptchaProviderCompatible("capmonster", kind)).toBe(true);
      expect(isCaptchaProviderCompatible("capguru", kind)).toBe(false);
    }
  });

  it("advertises only the RuCaptcha methods implemented by this client", () => {
    expect(supportedCaptchaKindsForProvider("rucaptcha")).toEqual([
      "turnstile", "recaptcha_v2", "recaptcha_v2_enterprise", "recaptcha_v3", "recaptcha_click",
      "image_grid_click", "visual_click_coordinates", "image_to_text", "geetest_v3", "geetest_v4", "funcaptcha",
    ]);
    for (const kind of ["image_grid_click", "visual_click_coordinates"] as const) {
      expect(selectCaptchaProviderRoute(kind, ["capguru", "rucaptcha"], "capguru").providers).toEqual(["rucaptcha"]);
      expect(isCaptchaProviderCompatible("capguru", kind)).toBe(false);
    }
    expect(supportedCaptchaKindsForProvider("capguru")).toEqual(["recaptcha_v2", "recaptcha_v3", "image_to_text"]);
  });
});
