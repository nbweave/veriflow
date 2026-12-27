import { EventEmitter } from "node:events";
import { describe, expect, it } from "vitest";
import { attachImapErrorHandler, extractUrl, extractVerificationCode, waitForMagicLink } from "./email-client";

describe("email magic link parsing", () => {
  it("extracts matching links and decodes HTML ampersands", () => {
    const link = extractUrl('Open https://blog-fixture-c.example/auth/email?code=abc&amp;state=123 or https://example.com', "blog-fixture-c.example");

    expect(link).toBe("https://blog-fixture-c.example/auth/email?code=abc&state=123");
  });

  it("prefers a confirmation link over same-domain welcome and image URLs", () => {
    const link = extractUrl(
      [
        "https://social-video.example/welcome",
        "https://social-video.example/upload/photos/logo.png",
        "https://social-video.example/activate?code=account-code"
      ].join(" "),
      "social-video.example"
    );

    expect(link).toBe("https://social-video.example/activate?code=account-code");
  });

  it("applies an exact-origin predicate before selecting a bearer link", () => {
    const link = extractUrl(
      "https://evil.example/activate?next=blog-fixture-c.example https://blog-fixture-c.example/auth/email?code=safe",
      "blog-fixture-c.example",
      (value) => new URL(value).hostname === "blog-fixture-c.example"
    );

    expect(link).toBe("https://blog-fixture-c.example/auth/email?code=safe");
  });

  it("recognizes an activation action encoded as a WoWonder link1 query", () => {
    const link = extractUrl(
      "https://social-video.example/ [https://social-video.example/index.php?link1=activate&amp;email=user%40example.com&amp;code=secret]",
      "social-video.example"
    );

    expect(new URL(link!).searchParams.get("link1")).toBe("activate");
    expect(new URL(link!).searchParams.get("code")).toBe("secret");
  });

  it("consumes late IMAP error events so the worker process does not crash", () => {
    const emitter = new EventEmitter();
    attachImapErrorHandler(emitter);

    expect(() => emitter.emit("error", new Error("read ECONNRESET"))).not.toThrow();
  });

  it("stops magic-link polling immediately when the scenario is aborted", async () => {
    const controller = new AbortController();
    const reason = new Error("job deadline exceeded");
    controller.abort(reason);

    await expect(
      waitForMagicLink({
        account: { email: "worker@rambler.ru", password: "secret", provider: "rambler.ru" },
        urlContains: "blog-fixture-c.example",
        signal: controller.signal
      })
    ).rejects.toBe(reason);
  });

  it("extracts a short numeric activation code only when it is tied to verification wording", () => {
    expect(extractVerificationCode("Your confirmation code is 483921. It expires soon.")).toBe("483921");
    expect(extractVerificationCode("<b>7844</b> is your account activation code")).toBe("7844");
    expect(extractVerificationCode("Welcome! Copyright 2026. Ticket 483921.")).toBeNull();
  });
});
