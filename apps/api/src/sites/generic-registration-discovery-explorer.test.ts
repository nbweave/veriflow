import { describe, expect, it, vi } from "vitest";
import {
  runGenericRegistrationExplorer,
  type BrowserExplorerSnapshot,
  type GenericRegistrationExplorerFlow,
  type GenericRegistrationExplorerPage
} from "./generic-registration-discovery-explorer";

function flow(overrides: Partial<GenericRegistrationExplorerFlow>): GenericRegistrationExplorerFlow {
  return {
    id: "candidate",
    pageUrl: "https://example.com/register",
    depth: 0,
    path: [],
    formKind: "form",
    formSelector: "form#register",
    formAction: "https://example.com/register",
    confidence: 90,
    score: 80,
    evidence: ["registration_context"],
    fields: {
      email: { selector: "input[name='email']", kind: "email", required: true },
      password: { selector: "input[name='password']", kind: "password", required: true }
    },
    requiredCheckboxSelectors: [],
    unsupportedRequiredControlSelectors: [],
    submitSelector: "button[type='submit']",
    captchaDetected: false,
    emailFirst: false,
    multiStep: false,
    ...overrides
  };
}

function fakePage(startUrl: string, snapshots: Record<string, BrowserExplorerSnapshot>): GenericRegistrationExplorerPage & { visited: string[] } {
  const visited: string[] = [];
  let currentUrl = startUrl;
  return {
    visited,
    url: () => currentUrl,
    goto: vi.fn(async (url: string) => {
      currentUrl = url;
      visited.push(url);
      return { status: () => 200 };
    }),
    locator: vi.fn(() => ({
      count: vi.fn(async () => 0),
      nth: vi.fn(() => ({ click: vi.fn(async () => undefined) }))
    })),
    waitForLoadState: vi.fn(async () => undefined),
    waitForTimeout: vi.fn(async () => undefined),
    content: vi.fn(async () => `<html data-url="${currentUrl}"></html>`),
    evaluate: async <T>(_callback: () => T) => (snapshots[currentUrl] ?? { actions: [], formCandidates: [] }) as T
  };
}

describe("generic registration discovery explorer", () => {
  it("seeds same-origin registration routes when a profile start page is a dead end", async () => {
    const page = fakePage("https://example.com/users/alex", {
      "https://example.com/users/alex": { title: "Profile", actions: [], formCandidates: [] },
      "https://example.com/": { title: "Home", actions: [], formCandidates: [] },
      "https://example.com/register": {
        title: "Register",
        actions: [],
        formCandidates: [flow({ pageUrl: "https://example.com/register" })]
      }
    });

    const result = await runGenericRegistrationExplorer(page, { timeoutMs: 1000, settleMs: 1, maxDepth: 3, maxNodes: 8, maxActionsPerNode: 4 });

    expect(page.visited).toEqual(expect.arrayContaining([
      "https://example.com/users/alex",
      "https://example.com/",
      "https://example.com/register"
    ]));
    expect(result.selectedUrl).toBe("https://example.com/register");
    expect(result.selectedHtml).toContain("https://example.com/register");
    expect(result.observation.bestFlow).toMatchObject({
      pageUrl: "https://example.com/register",
      fields: {
        email: { selector: "input[name='email']" },
        password: { selector: "input[name='password']" }
      }
    });
  });

  it("prioritizes direct registration seed routes before the origin root", async () => {
    const page = fakePage("https://example.com/users/alex", {
      "https://example.com/users/alex": { title: "Profile", actions: [], formCandidates: [] },
      "https://example.com/register": {
        title: "Register",
        actions: [],
        formCandidates: [flow({ pageUrl: "https://example.com/register" })]
      },
      "https://example.com/": { title: "Home", actions: [], formCandidates: [] }
    });

    await runGenericRegistrationExplorer(page, { timeoutMs: 1000, settleMs: 1, maxDepth: 3, maxNodes: 2, maxActionsPerNode: 4 });

    expect(page.visited.slice(0, 2)).toEqual([
      "https://example.com/users/alex",
      "https://example.com/register"
    ]);
  });

  it("prefers a concrete POST form over an equal-score wrapper wizard", async () => {
    const page = fakePage("https://example.com/register", {
      "https://example.com/register": {
        title: "Register",
        actions: [],
        formCandidates: [
          flow({
            id: "wrapper",
            formKind: "wizard",
            formSelector: null,
            formAction: null,
            formMethod: null,
            score: 80,
            confidence: 98
          }),
          flow({
            id: "form",
            formKind: "form",
            formSelector: "form[component='register/local']",
            formAction: "https://example.com/register",
            formMethod: "post",
            score: 80,
            confidence: 98
          })
        ]
      }
    });

    const result = await runGenericRegistrationExplorer(page, {
      timeoutMs: 1_000,
      settleMs: 1,
      maxDepth: 1,
      maxNodes: 1,
      maxActionsPerNode: 1,
      reuseStartPage: true
    });

    expect(result.observation.bestFlow).toMatchObject({
      formKind: "form",
      formAction: "https://example.com/register",
      formMethod: "post"
    });
  });

  it("does not let a lower-score concrete POST form outrank a stronger wizard", async () => {
    const page = fakePage("https://example.com/register", {
      "https://example.com/register": {
        title: "Register",
        actions: [],
        formCandidates: [
          flow({
            id: "strong-wrapper",
            formKind: "wizard",
            formSelector: null,
            formAction: null,
            formMethod: null,
            score: 81,
            confidence: 98
          }),
          flow({
            id: "weaker-form",
            formKind: "form",
            formAction: "https://example.com/register",
            formMethod: "post",
            score: 80,
            confidence: 98
          })
        ]
      }
    });

    const result = await runGenericRegistrationExplorer(page, {
      timeoutMs: 1_000,
      settleMs: 1,
      maxDepth: 1,
      maxNodes: 1,
      maxActionsPerNode: 1,
      reuseStartPage: true
    });

    expect(result.observation.bestFlow).toMatchObject({
      formKind: "wizard",
      score: 81
    });
  });

  it("does not give the equal-score form tie-break to a cross-origin action", async () => {
    const page = fakePage("https://example.com/register", {
      "https://example.com/register": {
        title: "Register",
        actions: [],
        formCandidates: [
          flow({
            id: "same-page-wrapper",
            formKind: "wizard",
            formSelector: null,
            formAction: null,
            formMethod: null,
            score: 80,
            confidence: 98
          }),
          flow({
            id: "cross-origin-form",
            formKind: "form",
            formAction: "https://evil.example/register",
            formMethod: "post",
            score: 80,
            confidence: 97
          })
        ]
      }
    });

    const result = await runGenericRegistrationExplorer(page, {
      timeoutMs: 1_000,
      settleMs: 1,
      maxDepth: 1,
      maxNodes: 1,
      maxActionsPerNode: 1,
      reuseStartPage: true
    });

    expect(result.observation.bestFlow).toMatchObject({
      formKind: "wizard",
      confidence: 98
    });
  });

  it("seeds from an explicit start URL when the current browser URL is unavailable", async () => {
    const page = fakePage("about:blank", {
      "https://example.com/users/alex": { title: "Profile", actions: [], formCandidates: [] },
      "https://example.com/": { title: "Home", actions: [], formCandidates: [] },
      "https://example.com/register": {
        title: "Register",
        actions: [],
        formCandidates: [flow({ pageUrl: "https://example.com/register" })]
      }
    });

    const result = await runGenericRegistrationExplorer(page, {
      timeoutMs: 1000,
      settleMs: 1,
      maxDepth: 3,
      maxNodes: 8,
      maxActionsPerNode: 4,
      startUrl: "https://example.com/users/alex"
    });

    expect(page.visited).toEqual(expect.arrayContaining([
      "https://example.com/users/alex",
      "https://example.com/",
      "https://example.com/register"
    ]));
    expect(result.selectedUrl).toBe("https://example.com/register");
    expect(result.selectedHtml).toContain("https://example.com/register");
  });

  it("can stop after the first executable registration contract is found", async () => {
    const page = fakePage("https://example.com/users/alex", {
      "https://example.com/users/alex": { title: "Profile", actions: [], formCandidates: [] },
      "https://example.com/register": {
        title: "Register",
        actions: [],
        formCandidates: [flow({ pageUrl: "https://example.com/register" })]
      },
      "https://example.com/signup": {
        title: "Signup",
        actions: [],
        formCandidates: [flow({ pageUrl: "https://example.com/signup" })]
      }
    });

    const result = await runGenericRegistrationExplorer(page, {
      timeoutMs: 1000,
      settleMs: 1,
      maxDepth: 3,
      maxNodes: 8,
      maxActionsPerNode: 4,
      stopAfterFirstExecutable: true
    });

    expect(result.selectedUrl).toBe("https://example.com/register");
    expect(page.visited).not.toContain("https://example.com/signup");
  });

  it("prioritizes an observed same-origin account route over speculative seeds", async () => {
    const page = fakePage("https://example.com/", {
      "https://example.com/": {
        title: "Home",
        actions: [{
          kind: "link",
          selector: "a[href='/create_account']",
          label: "Create an account",
          href: "https://example.com/create_account",
          score: 100
        }],
        formCandidates: []
      },
      "https://example.com/create_account": {
        title: "Create an account",
        actions: [],
        formCandidates: [flow({ pageUrl: "https://example.com/create_account", formAction: "https://example.com/create_account" })]
      }
    });

    const result = await runGenericRegistrationExplorer(page, {
      timeoutMs: 1_000,
      settleMs: 1,
      maxDepth: 3,
      maxNodes: 2,
      maxActionsPerNode: 4,
      reuseStartPage: true,
      stopAfterFirstExecutable: true
    });

    expect(page.visited).toEqual(["https://example.com/create_account"]);
    expect(page.visited).not.toContain("https://example.com/register");
    expect(result.selectedUrl).toBe("https://example.com/create_account");
  });

  it("uses login seeds only as bridge candidates and does not select a plain login form", async () => {
    const page = fakePage("https://example.com/member/alex", {
      "https://example.com/member/alex": { title: "Profile", actions: [], formCandidates: [] },
      "https://example.com/login": {
        title: "Log in",
        actions: [],
        formCandidates: [flow({
          pageUrl: "https://example.com/login",
          formSelector: "form#login",
          formAction: "https://example.com/login",
          score: 60,
          confidence: 70,
          evidence: ["form"],
          requiredCheckboxSelectors: []
        })]
      }
    });

    const result = await runGenericRegistrationExplorer(page, { timeoutMs: 1000, settleMs: 1, maxDepth: 3, maxNodes: 8, maxActionsPerNode: 4 });

    expect(page.visited).toContain("https://example.com/login");
    expect(result.selectedUrl).toBeUndefined();
    expect(result.selectedHtml).toBeUndefined();
    expect(result.observation.bestFlow?.pageUrl).toBe("https://example.com/login");
  });
});
