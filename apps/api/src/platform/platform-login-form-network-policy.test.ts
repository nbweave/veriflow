import { describe, expect, it } from "vitest";
import { classifyLoginFormRequest, loginFormEvidenceUseful, loginFormNetworkPolicyHash, summarizeAnonymousCookies } from "./platform-login-form-network-policy";

const base = { method: "GET", allowedHost: "safe.test", isNavigation: false, isMainFrame: false };

describe("login-form network policy", () => {
  it("blocks passive external resources without making them a run blocker", () => {
    expect(classifyLoginFormRequest({ ...base, url: "https://cdn.test/logo.png", resourceType: "image" })).toMatchObject({ allow: false, class: "passive_subresource" });
    expect(classifyLoginFormRequest({ ...base, url: "https://cdn.test/font.woff2", resourceType: "font" })).toMatchObject({ allow: false, class: "passive_subresource" });
  });

  it("marks external scripts degraded, but blocks external documents and mutations", () => {
    expect(classifyLoginFormRequest({ ...base, url: "https://cdn.test/app.js", resourceType: "script" })).toMatchObject({ allow: false, class: "active_subresource", degradesStatic: true });
    expect(classifyLoginFormRequest({ ...base, url: "https://external.test/login", resourceType: "document", isNavigation: true, isMainFrame: true })).toMatchObject({ allow: false, class: "main_frame", blocksRun: true });
    expect(classifyLoginFormRequest({ ...base, method: "POST", url: "https://safe.test/login", resourceType: "document", isNavigation: true, isMainFrame: true })).toMatchObject({ allow: false, class: "mutation", blocksRun: true });
    expect(classifyLoginFormRequest({ ...base, url: "https://frame.test/widget", resourceType: "document", isNavigation: true, isMainFrame: false })).toMatchObject({ allow: false, class: "child_frame_document" });
  });

  it("keeps partial safe form evidence useful and policy hashing deterministic", () => {
    expect(loginFormEvidenceUseful(["LOGIN_FORM_METHOD"])).toBe(true);
    expect(loginFormEvidenceUseful([])).toBe(false);
    expect(loginFormNetworkPolicyHash()).toBe(loginFormNetworkPolicyHash());
    expect(summarizeAnonymousCookies(["safe.test"], "safe.test")).toEqual({ finalCookieCount: 1, sameHostCookiesCreated: 1, externalCookieAttempts: 0, storageStatePersisted: false });
    expect(summarizeAnonymousCookies(["external.test"], "safe.test").externalCookieAttempts).toBe(1);
  });
});
