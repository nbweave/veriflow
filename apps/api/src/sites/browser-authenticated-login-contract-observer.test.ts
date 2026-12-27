import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  classifyAuthenticatedLoginNavigationFailure,
  inspectAuthenticatedLoginDocumentInBrowser
} from "./browser-authenticated-login-contract-observer";

function observerSource() {
  return readFileSync(resolve(__dirname, "browser-authenticated-login-contract-observer.ts"), "utf8");
}

describe("authenticated login observer safety boundary", () => {
  it("keeps DOM inspection inside a serialized GET-only callback", () => {
    const source = observerSource();

    expect(source).toContain("body.evaluate(inspectAuthenticatedLoginDocumentInBrowser)");
    expect(source).toContain("await installSafeBrowserContextRouting(context as never);");
    expect(source).toContain("async observe(preparation)");
    expect(source).not.toContain(".click(");
    expect(source).not.toContain(".fill(");
    expect(source).not.toContain(".check(");
    expect(source).not.toContain("request.post");
  });

  it("records strict local-login rejection signals in the page callback", () => {
    const source = observerSource();

    expect(source).toContain("formActionSameOrigin");
    expect(source).toContain("externalFormActionDetected");
    expect(source).toContain("ssoDetected");
    expect(source).toContain("captchaDetected");
    expect(source).toContain("botChallengeDetected");
    expect(source).toContain("unsupportedRequiredClipAount");
  });

  it("converts navigation failures into typed safe reasons without retaining their text", () => {
    expect(classifyAuthenticatedLoginNavigationFailure(new Error("page.goto: Timeout 12000ms exceeded for https://private.example/path")))
      .toBe("navigation_timeout");
    expect(classifyAuthenticatedLoginNavigationFailure(new Error("net::ERR_CONNECTION_RESET https://private.example/path")))
      .toBe("navigation_error");
  });

  it("keeps HTTP status and navigation outcomes explicit in the observer source", () => {
    const source = observerSource();

    expect(source).toContain('reason: "http_status"');
    expect(source).toContain('reason: "navigation_error"');
    expect(source).toContain("classifyAuthenticatedLoginNavigationFailure(error)");
  });

  it("serializes a plain browser function with no tsx helper dependency", () => {
    const serialized = String(inspectAuthenticatedLoginDocumentInBrowser);

    expect(serialized).toContain("function(root)");
    expect(serialized).not.toContain("__name");
    expect(observerSource()).toContain("AUTHENTICATED_LOGIN_DOCUMENT_INSPECTOR_SOURCE");
    expect(observerSource()).toContain("new Function(");
  });
});
