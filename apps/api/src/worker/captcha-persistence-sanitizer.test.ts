import { describe, expect, it } from "vitest";
import {
  sanitizeWorkerCallbackRecord,
  sanitizeWorkerCallbackText,
  sanitizeWorkerCallbackValue
} from "./captcha-persistence-sanitizer";

describe("worker CAPTCHA persistence sanitizer", () => {
  it("preserves bounded diagnostic evidence while removing live challenge material", () => {
    const sanitized = sanitizeWorkerCallbackValue({
      placementEvidence: {
        fieldFilled: true,
        saveStatus: 200,
        publicProfileContainsTarget: false
      },
      captcha: {
        kind: "aws_waf",
        context: "aws-context-canary",
        iv: "aws-iv-canary",
        challengeScript: "https://example.test/challenge.js?token=script-canary",
        solution: { token: "solution-canary" }
      },
      cloudflare: {
        pageData: "cloudflare-page-canary",
        cData: "cloudflare-cdata-canary",
        htmlPageBase64: "cloudflare-html-canary",
        cf_clearance: "cloudflare-cookie-canary"
      },
      geetest: {
        challenge: "geetest-challenge-canary",
        lot_number: "geetest-lot-canary",
        pass_token: "geetest-pass-canary",
        captcha_output: "geetest-output-canary",
        gen_time: "geetest-time-canary"
      },
      datadome: {
        captchaUrl: "https://geo.captcha-delivery.com/captcha/?cid=datadome-canary",
        datadomeCookie: "datadome=cookie-canary"
      },
      arkose: { blob: "arkose-blob-canary" },
      password: "password-canary"
    });

    expect(sanitized).toMatchObject({
      placementEvidence: {
        fieldFilled: true,
        saveStatus: 200,
        publicProfileContainsTarget: false
      },
      captcha: { kind: "aws_waf", context: "[REDACTED]", iv: "[REDACTED]" }
    });
    const serialized = JSON.stringify(sanitized);
    for (const canary of [
      "aws-context-canary",
      "aws-iv-canary",
      "script-canary",
      "solution-canary",
      "cloudflare-page-canary",
      "cloudflare-cdata-canary",
      "cloudflare-html-canary",
      "cloudflare-cookie-canary",
      "geetest-challenge-canary",
      "geetest-lot-canary",
      "geetest-pass-canary",
      "geetest-output-canary",
      "geetest-time-canary",
      "datadome-canary",
      "cookie-canary",
      "arkose-blob-canary",
      "password-canary"
    ]) expect(serialized).not.toContain(canary);
  });

  it("redacts live challenge query values in callback messages", () => {
    const result = sanitizeWorkerCallbackText(
      "failed https://captcha.test/?cid=cid-canary&hash=hash-canary token=token-canary cf_clearance=cookie-canary"
    );
    expect(result).not.toContain("cid-canary");
    expect(result).not.toContain("hash-canary");
    expect(result).not.toContain("token-canary");
    expect(result).not.toContain("cookie-canary");
  });

  it.each(["registration evidence", "authenticated mapping evidence", "error context"])(
    "blocks challenge leakage from %s while preserving safe fields",
    () => {
      const persisted = sanitizeWorkerCallbackRecord({
        authenticated: true,
        currentUrl: "https://community.example/profile",
        fields: { linkSelector: "#website" },
        challenge: "challenge-canary",
        pageData: "page-data-canary",
        context: "aws-context-canary",
        iv: "aws-iv-canary",
        blob: "arkose-blob-canary",
        cookie: "datadome-cookie-canary",
        token: "provider-token-canary"
      });
      expect(persisted).toMatchObject({
        authenticated: true,
        currentUrl: "https://community.example/profile",
        fields: { linkSelector: "#website" }
      });
      expect(JSON.stringify(persisted)).not.toMatch(
        /challenge-canary|page-data-canary|aws-context-canary|aws-iv-canary|arkose-blob-canary|datadome-cookie-canary|provider-token-canary/
      );
    }
  );
});
