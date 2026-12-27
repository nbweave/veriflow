import type { Page } from "playwright";
import { describe, expect, it, vi } from "vitest";
import {
  runSprint500PlacementExecutor,
  validateSprint500PlacementMap,
  type Sprint500PlacementPayload
} from "./sprint500-placement-executor";
import type { Sprint500PlacementMap } from "./sprint500-placement-mapper";
import type { Sprint500RegistrationPageLease } from "./sprint500-registration-executor";

describe("Sprint500PlacementExecutor", () => {
  it("logs in, writes placement fields, reload-verifies persistence, and returns evidence", async () => {
    const payload: Sprint500PlacementPayload = {
      targetUrl: "https://example.test/brand/",
      shortDescription: "Example Project — creative digital initiative."
    };
    const fixture = pageFixture({
      persistedValues: {
        "#website": payload.targetUrl,
        "#bio": payload.shortDescription
      },
      bodyText: `Profile saved ${payload.targetUrl}`
    });

    const result = await runSprint500PlacementExecutor(
      { domain: "site.example", placementMap: placementMap() },
      {
        proxy: null,
        session: { email: "operator@example.com", password: "SitePass123!", username: "operator_user" },
        payload
      },
      {
        createPage: async () => fixture.lease,
        typingDelayMs: 25
      }
    );

    expect(result).toMatchObject({
      success: true,
      domain: "site.example",
      filledFields: ["url", "description"],
      clickedControls: ["submit"],
      successSignal: "persisted",
      evidence: {
        targetUrlPersisted: true,
        descriptionPersisted: true,
        publicVisible: true,
        reloadVerified: true
      }
    });
    expect(fixture.locator("#website").pressSequentially).toHaveBeenCalledWith(payload.targetUrl, { delay: 25 });
    expect(fixture.locator("#bio").pressSequentially).toHaveBeenCalledWith(payload.shortDescription, { delay: 25 });
    expect(fixture.locator("#saveProfile").click).toHaveBeenCalledOnce();
    expect(fixture.page.goto).toHaveBeenLastCalledWith("https://site.example/account/profile", { waitUntil: "domcontentloaded" });
    expect(fixture.page.reload).not.toHaveBeenCalled();
    expect(fixture.close).toHaveBeenCalledOnce();
  });

  it("fails closed before opening a browser when placement selectors are not detected", async () => {
    const createPage = vi.fn(async () => pageFixture().lease);
    const dirty = placementMap({
      fields: {
        ...placementMap().fields,
        url: { selector: "#website", source: "heuristic", payload: "targetUrl", required: true }
      }
    });

    const result = await runSprint500PlacementExecutor(
      { domain: "site.example", placementMap: dirty },
      {
        proxy: null,
        session: { email: "operator@example.com", password: "SitePass123!" },
        payload: {
          targetUrl: "https://example.test/brand/",
          shortDescription: "Example Project — creative digital initiative."
        }
      },
      { createPage }
    );

    expect(result.success).toBe(false);
    expect(result.error).toContain("source must be detected");
    expect(createPage).not.toHaveBeenCalled();
  });

  it("selects supporting profile fields before submitting placement", async () => {
    const payload: Sprint500PlacementPayload = {
      targetUrl: "https://example.test/brand/",
      shortDescription: "Example Project — creative digital initiative."
    };
    const fixture = pageFixture({
      persistedValues: {
        "#website": payload.targetUrl,
        "#bio": payload.shortDescription
      },
      tagNames: {
        "#category": "select"
      }
    });

    const result = await runSprint500PlacementExecutor(
      {
        domain: "site.example",
        placementMap: placementMap({
          fields: {
            ...placementMap().fields,
            title: { selector: "#category", source: "detected", required: false, template: "other" }
          }
        })
      },
      {
        proxy: null,
        session: { email: "operator@example.com", password: "SitePass123!", username: "operator_user" },
        payload
      },
      {
        createPage: async () => fixture.lease,
        typingDelayMs: 25
      }
    );

    expect(result.success).toBe(true);
    expect(result.filledFields).toEqual(["title", "url", "description"]);
    expect(fixture.locator("#category").selectOption).toHaveBeenCalledWith("other");
    expect(fixture.locator("#category").pressSequentially).not.toHaveBeenCalled();
  });

  it("fills literal additional placement fields including select and TinyMCE inputs", async () => {
    const payload: Sprint500PlacementPayload = {
      targetUrl: "https://example.test/brand/",
      shortDescription: "Example Project — creative digital initiative."
    };
    const fixture = pageFixture({
      persistedValues: {
        "#website": payload.targetUrl
      },
      tagNames: {
        "#category": "select"
      },
      tinyMceFillResult: true
    });

    const result = await runSprint500PlacementExecutor(
      {
        domain: "site.example",
        placementMap: placementMap({
          additionalFields: [
            { name: "category", selector: "#category", source: "detected", valueSource: "literal", value: "1", inputMode: "select" },
            { name: "address", selector: "#address", source: "detected", valueSource: "literal", value: "Almaty", inputMode: "fill" },
            { name: "details", selector: "#OrgDescr", source: "detected", valueSource: "literal", value: "Company details", inputMode: "tinymce" }
          ]
        })
      },
      {
        proxy: null,
        session: { email: "operator@example.com", password: "SitePass123!", username: "operator_user" },
        payload
      },
      {
        createPage: async () => fixture.lease,
        typingDelayMs: 25
      }
    );

    expect(result.success).toBe(true);
    expect(result.filledFields).toEqual(["additional:category", "additional:address", "additional:details", "url", "description"]);
    expect(fixture.locator("#category").selectOption).toHaveBeenCalledWith("1");
    expect(fixture.locator("#address").fill).toHaveBeenCalledWith("Almaty");
    expect(fixture.page.evaluate).toHaveBeenCalledWith(expect.any(Function), {
      selector: "#OrgDescr",
      value: "Company details"
    });
  });

  it("skips optional placement controls when they are not visible", async () => {
    const payload: Sprint500PlacementPayload = {
      targetUrl: "https://example.test/brand/",
      shortDescription: "Example Project — creative digital initiative."
    };
    const fixture = pageFixture({
      persistedValues: {
        "#website": payload.targetUrl,
        "#bio": payload.shortDescription
      }
    });
    fixture.locator("#optionalModalOk").waitFor.mockRejectedValue(new Error("hidden"));

    const result = await runSprint500PlacementExecutor(
      {
        domain: "site.example",
        placementMap: placementMap({
          controls: {
            openComposer: { selector: "#optionalModalOk", source: "detected", optional: true },
            submit: { selector: "#saveProfile", source: "detected" }
          }
        })
      },
      {
        proxy: null,
        session: { email: "operator@example.com", password: "SitePass123!", username: "operator_user" },
        payload
      },
      {
        createPage: async () => fixture.lease
      }
    );

    expect(result.success).toBe(true);
    expect(result.clickedControls).toEqual(["submit"]);
    expect(fixture.locator("#optionalModalOk").click).not.toHaveBeenCalled();
  });

  it("accepts exact URL path success markers after AJAX-style placement redirects", async () => {
    const payload: Sprint500PlacementPayload = {
      targetUrl: "https://example.test/brand/",
      shortDescription: "Example Project — creative digital initiative."
    };
    const fixture = pageFixture();

    const result = await runSprint500PlacementExecutor(
      {
        domain: "site.example",
        placementMap: placementMap({
          postSubmit: {
            waitFor: ["url_changed", "network_idle", "success_marker"],
            successMarkers: ["url_path:/account/profile"],
            reloadVerify: false,
            verifySelectors: ["#website", "#bio"]
          }
        })
      },
      {
        proxy: null,
        session: { email: "operator@example.com", password: "SitePass123!", username: "operator_user" },
        payload
      },
      {
        createPage: async () => fixture.lease
      }
    );

    expect(result.success).toBe(true);
    expect(result.successSignal).toBe("success_marker");
    expect(result.evidence.successMarker).toBe("url_path:/account/profile");
  });

  it("keeps placement maps fail-closed on explicit blockers", () => {
    expect(() =>
      validateSprint500PlacementMap({
        ...placementMap(),
        blockers: [{ type: "paywall" }]
      })
    ).toThrow("placementMap has blockers: paywall");
  });
});

function placementMap(overrides: Partial<Sprint500PlacementMap> = {}): Sprint500PlacementMap {
  return {
    version: 1,
    mode: "authenticated_placement",
    placementType: "profile_fields",
    entryUrl: "https://site.example/account/profile",
    requiresLogin: true,
    loginMap: {
      loginUrl: "https://site.example/login",
      fields: {
        email: { selector: "#loginEmail", source: "detected", required: true },
        password: { selector: "#loginPassword", source: "detected", required: true }
      },
      submit: { selector: "#loginSubmit", source: "detected" },
      successMarkers: ["text=/logout/i"]
    },
    fields: {
      url: { selector: "#website", source: "detected", required: true, payload: "targetUrl" },
      description: { selector: "#bio", source: "detected", required: false, payload: "shortDescription" }
    },
    controls: {
      submit: { selector: "#saveProfile", source: "detected" }
    },
    postSubmit: {
      waitFor: ["url_changed", "network_idle", "success_marker"],
      successMarkers: ["text=/saved/i"],
      reloadVerify: true,
      verifySelectors: ["#website", "#bio"]
    },
    successPolicy: "persisted",
    publicProofPolicy: "best_effort",
    blockers: [],
    ...overrides
  };
}

function pageFixture(input: {
  persistedValues?: Record<string, string>;
  bodyText?: string;
  tagNames?: Record<string, string>;
  tinyMceFillResult?: boolean;
} = {}) {
  let currentUrl = "about:blank";
  const locators = new Map<string, ReturnType<typeof locatorFixture>>();
  const locator = (selector: string) => {
    const existing = locators.get(selector);
    if (existing) return existing;
    const created = locatorFixture(selector, {
      tagName: input.tagNames?.[selector],
      onClick: () => {
        if (selector === "#loginSubmit") currentUrl = "https://site.example/account";
        if (selector === "#saveProfile") currentUrl = "https://site.example/account/profile?saved=1";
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
    reload: vi.fn(async () => null),
    locator: vi.fn((selector: string) => locator(selector)),
    url: vi.fn(() => currentUrl),
    waitForURL: vi.fn(async (predicate: (url: URL) => boolean) => {
      await new Promise((resolve) => setTimeout(resolve, 0));
      if (!predicate(new URL(currentUrl))) throw new Error("timeout");
    }),
    waitForLoadState: vi.fn(async () => undefined),
    evaluate: vi.fn(async (_fn: unknown, arg?: unknown) => {
      if (typeof arg === "string") return input.persistedValues?.[arg] ?? null;
      if (arg && typeof arg === "object" && "selector" in arg && "value" in arg) {
        return input.tinyMceFillResult ?? true;
      }
      return input.bodyText ?? "";
    })
  } as unknown as Page;
  const close = vi.fn(async () => undefined);
  const lease: Sprint500RegistrationPageLease = { page, close };
  return { page, lease, close, locator };
}

function locatorFixture(_selector: string, input: { tagName?: string; onClick?: () => void } = {}) {
  const fixture = {
    first: vi.fn(() => fixture),
    waitFor: vi.fn(async () => undefined),
    isEnabled: vi.fn(async () => true),
    isVisible: vi.fn(async () => false),
    evaluate: vi.fn(async (fn: (element: { tagName: string; dispatchEvent: (event: Event) => void }) => unknown) =>
      fn({ tagName: input.tagName ?? "input", dispatchEvent: vi.fn() })
    ),
    selectOption: vi.fn(async () => undefined),
    check: vi.fn(async () => undefined),
    inputValue: vi.fn(async () => undefined),
    fill: vi.fn(async () => undefined),
    pressSequentially: vi.fn(async () => undefined),
    click: vi.fn(async () => {
      input.onClick?.();
    })
  };
  return fixture;
}
