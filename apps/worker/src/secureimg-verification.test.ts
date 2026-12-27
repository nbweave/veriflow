import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import { hasSecureImgVerificationProfile, secureImgCommitment, secureImgRequestMatches, trackSecureImgVerificationProfile } from "./secureimg-verification";

describe("SecureImg closed profile and commitments", () => {
  it("keys and domain-separates small enumerable answers by exact execution scope", () => {
    const answer = secureImgCommitment("test-callback-key-123", "answer", { workRef: "work-1" }, [0, 6]);
    expect(answer).toMatch(/^hmac-sha256:[a-f0-9]{64}$/);
    expect(answer).not.toBe(secureImgCommitment("test-callback-key-124", "answer", { workRef: "work-1" }, [0, 6]));
    expect(answer).not.toBe(secureImgCommitment("test-callback-key-123", "request", { workRef: "work-1" }, [0, 6]));
    expect(answer).not.toBe(secureImgCommitment("test-callback-key-123", "answer", { workRef: "work-2" }, [0, 6]));
  });

  it.each(["valid", "wrong-body", "duplicate", "extra-key", "query", "redirect", "subframe", "credentials", "custom-header", "wrong-method"])("validates only the native exact request: %s", (variant) => {
    const frame = {}; const page = { mainFrame: () => frame };
    const body = "valid_captchas=17&btn_verify=abc";
    const request = { method: () => variant === "wrong-method" ? "PUT" : "POST", resourceType: () => "xhr", isNavigationRequest: () => false,
      redirectedFrom: () => variant === "redirect" ? {} : null, frame: () => variant === "subframe" ? {} : frame,
      url: () => "https://site.test/plugins/captcha/ajax.php" + (variant === "query" ? "?token=secret" : ""),
      postDataBuffer: () => Buffer.from(variant === "wrong-body" ? "valid_captchas=71&btn_verify=abc" : body + (variant === "duplicate" ? "&btn_verify=abc" : variant === "extra-key" ? "&new_captcha_session=abc" : "")),
      headers: () => ({ "content-type": "application/x-www-form-urlencoded; charset=UTF-8", ...(variant === "credentials" ? { authorization: "secret" } : {}), ...(variant === "custom-header" ? { "x-extra": "secret" } : {}) }) };
    expect(secureImgRequestMatches(page as never, request as never, "https://site.test/plugins/captcha/ajax.php", body, true)).toBe(variant === "valid");
  });

  it.each(["valid", "wrong-hash", "redirect", "query", "too-large", "stale-document"])("retains only a current bounded loaded script proof: %s", async (variant) => {
    const body = Buffer.from("/* independently authored fixture */");
    const expected = `sha256:${createHash("sha256").update(body).digest("hex")}`;
    const frame = {};
    const page = Object.assign(new EventEmitter(), { addInitScript: vi.fn(async () => undefined), mainFrame: () => frame, url: () => "https://site.test/register", isClosed: () => false });
    await trackSecureImgVerificationProfile(page as never, expected);
    page.emit("framenavigated", frame);
    let resolveBody!: (body: Buffer) => void;
    page.emit("response", { url: () => "https://static.site.test/plugins/captcha/captcha.js" + (variant === "query" ? "?key=private" : ""),
      request: () => ({ method: () => "GET", resourceType: () => "script", frame: () => frame, redirectedFrom: () => variant === "redirect" ? {} : null }),
      status: () => 200, headers: () => ({ "content-type": "application/javascript" }),
      body: () => new Promise<Buffer>((resolve) => { resolveBody = resolve; }) });
    if (variant === "stale-document") page.emit("framenavigated", frame);
    resolveBody?.(variant === "too-large" ? Buffer.alloc(65_537) : variant === "wrong-hash" ? Buffer.from("wrong") : body);
    await Promise.resolve(); await Promise.resolve();
    expect(hasSecureImgVerificationProfile(page as never)).toBe(variant === "valid");
  });
});
