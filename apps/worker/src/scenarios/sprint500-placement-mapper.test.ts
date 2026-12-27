import type { Page } from "playwright";
import { describe, expect, it, vi } from "vitest";
import {
  loginWithSprint500PlacementMap,
  runSprint500AuthenticatedPlacementMapper,
  type Sprint500PlacementLoginMap
} from "./sprint500-placement-mapper";
import type { Sprint500RegistrationPageLease } from "./sprint500-registration-executor";

describe("Sprint500AuthenticatedPlacementMapper", () => {
  it("logs in and returns a detected profile placement map", async () => {
    const fixture = pageFixture({
      observation: {
        fields: [
          { kind: "url", selector: "#website", evidence: ["Website"] },
          { kind: "description", selector: "#bio", evidence: ["Bio"] }
        ],
        controls: [{ kind: "submit", selector: "#saveProfile", evidence: ["Save profile"] }]
      }
    });

    const result = await runSprint500AuthenticatedPlacementMapper(
      {
        domain: "site.example",
        entryUrl: "https://site.example/account/profile",
        loginMap
      },
      {
        proxy: null,
        session: { email: "operator@example.com", password: "SitePass123!", username: "operator_user" }
      },
      {
        createPage: async () => fixture.lease,
        typingDelayMs: 10
      }
    );

    expect(result.success).toBe(true);
    expect(result.placementMap).toMatchObject({
      mode: "authenticated_placement",
      placementType: "profile_fields",
      entryUrl: "https://site.example/account/profile",
      fields: {
        url: { selector: "#website", source: "detected", payload: "targetUrl", required: true },
        description: { selector: "#bio", source: "detected", payload: "shortDescription", required: false }
      },
      controls: {
        submit: { selector: "#saveProfile", source: "detected" }
      },
      postSubmit: {
        reloadVerify: true,
        verifySelectors: ["#website", "#bio"]
      }
    });
    expect(result.evidence.detectedFields).toHaveLength(2);
    expect(fixture.page.goto).toHaveBeenNthCalledWith(1, "https://site.example/login", expect.objectContaining({ waitUntil: "domcontentloaded" }));
    expect(fixture.page.goto).toHaveBeenNthCalledWith(2, "https://site.example/account/profile", expect.objectContaining({ waitUntil: "domcontentloaded" }));
    expect(fixture.locator("#loginEmail").pressSequentially).toHaveBeenCalledWith("operator@example.com", { delay: 10 });
    expect(fixture.locator("#loginPassword").pressSequentially).toHaveBeenCalledWith("SitePass123!", { delay: 10 });
    expect(fixture.close).toHaveBeenCalledOnce();
  });

  it("fails closed when the login surface exposes a captcha", async () => {
    const fixture = pageFixture({ blocker: "captcha" });

    const result = await runSprint500AuthenticatedPlacementMapper(
      {
        domain: "site.example",
        entryUrl: "https://site.example/account/profile",
        loginMap
      },
      {
        proxy: null,
        session: { email: "operator@example.com", password: "SitePass123!" }
      },
      { createPage: async () => fixture.lease }
    );

    expect(result.success).toBe(false);
    expect(result.error).toContain("captcha");
    expect(result.blockers).toEqual(["mapping_error"]);
    expect(fixture.close).toHaveBeenCalledOnce();
  });

  it("does not treat social login buttons as oauth-only when native login fields are visible", async () => {
    const fixture = pageFixture({
      socialLoginVisible: true,
      nativeLoginVisible: true,
      observation: {
        fields: [{ kind: "url", selector: "#website", evidence: ["Website"] }],
        controls: [{ kind: "submit", selector: "#saveProfile", evidence: ["Save profile"] }]
      }
    });

    const result = await runSprint500AuthenticatedPlacementMapper(
      {
        domain: "site.example",
        entryUrl: "https://site.example/account/profile",
        loginMap
      },
      {
        proxy: null,
        session: { email: "operator@example.com", password: "SitePass123!" }
      },
      { createPage: async () => fixture.lease }
    );

    expect(result.success).toBe(true);
    expect(result.blockers).toEqual([]);
  });

  it("tries an explicit login map instead of failing early on social-login text", async () => {
    const fixture = pageFixture({ socialLoginVisible: true });

    await expect(loginWithSprint500PlacementMap(
      fixture.page,
      loginMap,
      { email: "operator@example.com", password: "SitePass123!" }
    )).resolves.toBe("url_changed");

    expect(fixture.locator("#loginEmail").pressSequentially).toHaveBeenCalledWith("operator@example.com", { delay: 75 });
    expect(fixture.locator("#loginPassword").pressSequentially).toHaveBeenCalledWith("SitePass123!", { delay: 75 });
  });

  it("uses the assigned username when the primary login field is username-only", async () => {
    const fixture = pageFixture();
    const usernameOnlyLoginMap: Sprint500PlacementLoginMap = {
      ...loginMap,
      fields: {
        email: { selector: "#loginUsername", source: "detected", required: true, kind: "username" },
        password: { selector: "#loginPassword", source: "detected", required: true }
      }
    };

    await expect(loginWithSprint500PlacementMap(
      fixture.page,
      usernameOnlyLoginMap,
      { email: "operator@example.com", password: "SitePass123!", username: "operator_user" }
    )).resolves.toBe("url_changed");

    expect(fixture.locator("#loginUsername").pressSequentially).toHaveBeenCalledWith("operator_user", { delay: 75 });
    expect(fixture.locator("#loginPassword").pressSequentially).toHaveBeenCalledWith("SitePass123!", { delay: 75 });
  });

  it("falls back to DOM click when the login submit is intercepted by an overlay", async () => {
    const fixture = pageFixture({ loginSubmitClickIntercepted: true });

    await expect(loginWithSprint500PlacementMap(
      fixture.page,
      loginMap,
      { email: "operator@example.com", password: "SitePass123!" }
    )).resolves.toBe("url_changed");

    expect(fixture.domClickedSelectors).toContain("#loginSubmit");
  });

  it("opens a hidden login surface before filling credentials", async () => {
    const fixture = pageFixture();
    const modalLoginMap: Sprint500PlacementLoginMap = {
      ...loginMap,
      openLogin: { selector: "#openLogin", source: "detected" }
    };

    await expect(loginWithSprint500PlacementMap(
      fixture.page,
      modalLoginMap,
      { email: "operator@example.com", password: "SitePass123!" }
    )).resolves.toBe("url_changed");

    expect(fixture.locator("#openLogin").click).toHaveBeenCalledOnce();
    expect(fixture.locator("#loginEmail").pressSequentially).toHaveBeenCalledWith("operator@example.com", { delay: 75 });
  });

  it("waits for post-submit ajax before deciding that the login form is still visible", async () => {
    const fixture = pageFixture({
      loginSubmitChangesUrl: false,
      loginSurfaceHidesAfterNetworkIdle: true
    });

    await expect(loginWithSprint500PlacementMap(
      fixture.page,
      loginMap,
      { email: "operator@example.com", password: "SitePass123!" }
    )).resolves.toBe("network_idle");
  });

  it("falls back to direct fill when sequential login typing does not persist", async () => {
    const fixture = pageFixture({
      emptySequentialEmailTyping: true
    });

    await expect(loginWithSprint500PlacementMap(
      fixture.page,
      loginMap,
      { email: "operator@example.com", password: "SitePass123!" }
    )).resolves.toBe("url_changed");

    expect(fixture.locator("#loginEmail").fill).toHaveBeenCalledWith("operator@example.com");
  });

  it("fails login verification when invalid credentials text is visible after submit", async () => {
    const fixture = pageFixture({ loginFailureVisible: true, loginSubmitChangesUrl: false });

    await expect(loginWithSprint500PlacementMap(
      fixture.page,
      loginMap,
      { email: "operator@example.com", password: "bad-password" }
    )).rejects.toThrow("placement_login_failed");
  });

  it("does not accept network idle when the login form remains visible after submit", async () => {
    const fixture = pageFixture({ loginFormStillVisible: true, loginSubmitChangesUrl: false });

    await expect(loginWithSprint500PlacementMap(
      fixture.page,
      loginMap,
      { email: "operator@example.com", password: "SitePass123!" }
    )).rejects.toThrow("login form remained visible");
  });
});

const loginMap: Sprint500PlacementLoginMap = {
  loginUrl: "https://site.example/login",
  fields: {
    email: { selector: "#loginEmail", source: "detected", required: true },
    password: { selector: "#loginPassword", source: "detected", required: true }
  },
  submit: { selector: "#loginSubmit", source: "detected" },
  successMarkers: ["text=/logout/i"]
};

function pageFixture(input: {
  blocker?: "captcha";
  observation?: unknown;
  loginFailureVisible?: boolean;
  loginFormStillVisible?: boolean;
  loginSubmitChangesUrl?: boolean;
  socialLoginVisible?: boolean;
  nativeLoginVisible?: boolean;
  loginSubmitClickIntercepted?: boolean;
  loginSurfaceHidesAfterNetworkIdle?: boolean;
  emptySequentialEmailTyping?: boolean;
} = {}) {
  let currentUrl = "about:blank";
  let loginSubmitClicked = false;
  let loginSurfaceHidden = false;
  const domClickedSelectors: string[] = [];
  const locators = new Map<string, ReturnType<typeof locatorFixture>>();
  const locator = (selector: string) => {
    const existing = locators.get(selector);
    if (existing) return existing;
    const created = locatorFixture(selector, {
      visible: input.blocker === "captcha" && selector.includes("captcha"),
      onClick: () => {
        if (selector === "#loginSubmit") {
          loginSubmitClicked = true;
          if (input.loginSubmitChangesUrl !== false) currentUrl = "https://site.example/account";
        }
      },
      clickIntercepted: input.loginSubmitClickIntercepted && selector === "#loginSubmit",
      emptySequentialEmailTyping: input.emptySequentialEmailTyping,
      isVisible: () => {
        if (input.blocker === "captcha" && selector.includes("captcha")) return true;
        if (input.socialLoginVisible && selector.includes("sign in with google")) return true;
        if (input.nativeLoginVisible && (selector.includes("input[type='password']") || selector.includes("input[type='email']"))) return true;
        if (input.loginFailureVisible && selector.startsWith("text=/wrong username")) return true;
        if (
          input.loginSurfaceHidesAfterNetworkIdle &&
          !loginSurfaceHidden &&
          ["#loginEmail", "#loginPassword", "#loginSubmit"].includes(selector)
        ) return true;
        if (input.loginFormStillVisible && ["#loginEmail", "#loginPassword", "#loginSubmit"].includes(selector)) return true;
        return false;
      }
    });
    locators.set(selector, created);
    return created;
  };
  const page = {
    setDefaultTimeout: vi.fn(),
    setDefaultNavigationTimeout: vi.fn(),
    goto: vi.fn(async (url: string) => {
      currentUrl = url;
      return null;
    }),
    locator: vi.fn((selector: string) => locator(selector)),
    url: vi.fn(() => currentUrl),
    waitForURL: vi.fn(async (predicate: (url: URL) => boolean) => {
      await new Promise((resolve) => setTimeout(resolve, 0));
      if (!predicate(new URL(currentUrl))) throw new Error("timeout");
    }),
    waitForLoadState: vi.fn(async () => {
      if (input.loginSurfaceHidesAfterNetworkIdle && loginSubmitClicked) loginSurfaceHidden = true;
    }),
    evaluate: vi.fn(async (_fn: unknown, arg?: unknown) => {
      if (arg && typeof arg === "object" && "selector" in arg) {
        const selector = (arg as { selector: string }).selector;
        domClickedSelectors.push(selector);
        if (selector === "#loginSubmit" && input.loginSubmitChangesUrl !== false) currentUrl = "https://site.example/account";
        return true;
      }
      return input.observation ?? { fields: [], controls: [] };
    })
  } as unknown as Page;
  const close = vi.fn(async () => undefined);
  const lease: Sprint500RegistrationPageLease = { page, close };
  return { page, lease, close, locator, domClickedSelectors };
}

function locatorFixture(selector: string, input: { visible?: boolean; onClick?: () => void; isVisible?: () => boolean; clickIntercepted?: boolean; emptySequentialEmailTyping?: boolean } = {}) {
  let value = "";
  const fixture = {
    first: vi.fn(() => fixture),
    waitFor: vi.fn(async () => undefined),
    isEnabled: vi.fn(async () => true),
    isVisible: vi.fn(async () => input.isVisible?.() ?? Boolean(input.visible)),
    fill: vi.fn(async (nextValue: string) => {
      value = nextValue;
    }),
    pressSequentially: vi.fn(async (nextValue: string) => {
      if (input.emptySequentialEmailTyping && selector === "#loginEmail") return;
      value += nextValue;
    }),
    inputValue: vi.fn(async () => value),
    click: vi.fn(async () => {
      if (input.clickIntercepted) throw new Error("overlay intercepts pointer events");
      input.onClick?.();
    })
  };
  return fixture;
}
