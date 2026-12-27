import { describe, expect, it, vi } from "vitest";
import {
  createBrowserFetch,
  createBrowserSiteIntakeAnalyzer,
  installSafeBrowserContextRouting,
  installSafeBrowserPageRouting,
  isSafeSignupRevealControl,
  shouldAttemptSignupModalReveal,
  verifyTermsSubmitToggle,
  type SignupRevealControl
} from "./browser-site-intake-analysis";
import { parseGenericRegistrationExplorerHeader, type BrowserExplorerSnapshot } from "./generic-registration-discovery-explorer";

describe("browser site-intake signup reveal guards", () => {
  it("refuses to construct an analyzer with mutation-capable mode", async () => {
    await expect(createBrowserSiteIntakeAnalyzer({
      timeoutMs: 1_000,
      settleMs: 0,
      maxEntryLinksToFetch: 1,
      strictGetOnly: false
    })).rejects.toThrow("strict GET/HEAD-only");
  });

  it("applies a context-wide guard to mutations, private URLs and heavy resources", async () => {
    let handler: ((route: any) => Promise<void>) | undefined;
    await installSafeBrowserContextRouting({
      route: async (_pattern: string, callback: (route: any) => Promise<void>) => {
        handler = callback;
      }
    } as any);
    const route = (method: string, url: string, resourceType = "document") => ({
      request: () => ({ method: () => method, url: () => url, resourceType: () => resourceType }),
      continue: vi.fn(async () => undefined),
      abort: vi.fn(async () => undefined)
    });
    const mutation = route("POST", "https://public.example/register");
    const privateHop = route("GET", "http://169.254.169.254/latest/meta-data");
    const image = route("GET", "https://public.example/logo.png", "image");
    await handler!(mutation);
    await handler!(privateHop);
    await handler!(image);
    expect(mutation.abort).toHaveBeenCalled();
    expect(privateHop.abort).toHaveBeenCalled();
    expect(image.abort).toHaveBeenCalled();
    expect(mutation.continue).not.toHaveBeenCalled();
  });

  it("blocks every request while the isolated DOM proof is running", async () => {
    let handler: ((route: any) => Promise<void>) | undefined;
    await installSafeBrowserContextRouting({
      route: async (_pattern: string, callback: (route: any) => Promise<void>) => {
        handler = callback;
      }
    } as any, () => true);
    const route = {
      request: () => ({ method: () => "GET", url: () => "https://8.8.8.8/proof-side-effect", resourceType: () => "document" }),
      continue: vi.fn(async () => undefined),
      abort: vi.fn(async () => undefined)
    };
    await handler!(route);
    expect(route.abort).toHaveBeenCalledWith("blockedbyclient");
    expect(route.continue).not.toHaveBeenCalled();
  });

  it("continues generic registration exploration when the initial profile navigation times out", async () => {
    const page = fakeBrowserIntakePage("https://example.com/users/alex", {
      "https://example.com/": { title: "Home", actions: [], formCandidates: [] },
      "https://example.com/register": {
        title: "Register",
        actions: [],
        formCandidates: [{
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
          multiStep: false
        }]
      }
    });
    const browser = {
      newContext: vi.fn(async () => ({
        newPage: vi.fn(async () => page),
        route: vi.fn(async () => undefined),
        close: vi.fn(async () => undefined)
      }))
    };

    const fetchImpl = createBrowserFetch(browser as any, {
      timeoutMs: 1_000,
      settleMs: 1,
      maxEntryLinksToFetch: 1,
      strictGetOnly: true
    });
    const response = await fetchImpl("https://example.com/users/alex");

    expect(page.visited[0]).toBe("https://example.com/users/alex");
    expect(page.visited.slice(0, 2)).toEqual([
      "https://example.com/users/alex",
      "https://example.com/register"
    ]);
    expect(page.visited).not.toContain("https://example.com/");
    expect(response.status).toBe(200);
    expect(response.url).toBe("https://example.com/register");
    await expect(response.text()).resolves.toContain("https://example.com/register");
    const explorer = parseGenericRegistrationExplorerHeader(response.headers.get("x-veriflow-registration-explorer"));
    expect(explorer?.bestFlow).toMatchObject({
      pageUrl: "https://example.com/register",
      submitSelector: "button[type='submit']"
    });
  });

  it("preserves the successful initial snapshot when later exploration exceeds the deadline", async () => {
    const rootUrl = "https://example.com/";
    const page = fakeBrowserIntakePage("https://never.invalid/", {
      [rootUrl]: {
        title: "Usable home",
        actions: [{
          kind: "link",
          selector: "a[href='/create_account']",
          label: "Create account",
          href: "https://example.com/create_account",
          score: 100
        }],
        formCandidates: []
      }
    });
    const originalGoto = page.goto;
    page.goto = vi.fn(async (targetUrl: string) => {
      if (targetUrl === "https://example.com/create_account") return await new Promise<never>(() => undefined);
      return originalGoto(targetUrl);
    });
    const browser = {
      newContext: vi.fn(async () => ({
        newPage: vi.fn(async () => page),
        route: vi.fn(async () => undefined),
        close: vi.fn(async () => undefined)
      }))
    };

    const response = await createBrowserFetch(browser as any, {
      timeoutMs: 20,
      settleMs: 0,
      maxEntryLinksToFetch: 1,
      strictGetOnly: true
    })(rootUrl);

    expect(response.status).toBe(200);
    expect(response.url).toBe(rootUrl);
    await expect(response.text()).resolves.toContain(rootUrl);
    expect(decodeURIComponent(response.headers.get("x-veriflow-browser-error") ?? "")).toContain("Browser intake page timeout");
  });

  it("blocks browser mutations and private-address requests before navigation", async () => {
    let handler: ((payload: any) => void) | undefined;
    const send = vi.fn(async () => undefined);
    await installSafeBrowserPageRouting({
      newCDPSession: async () => ({
        send,
        on: (_event, callback) => {
          handler = callback;
        }
      })
    }, {});
    handler!({ requestId: "mutation", request: { method: "POST", url: "https://public.example/signup" } });
    handler!({ requestId: "redirect-hop", request: { method: "GET", url: "http://127.0.0.1/admin" } });
    await vi.waitFor(() => {
      expect(send).toHaveBeenCalledWith("Fetch.failRequest", {
        requestId: "mutation",
        errorReason: "BlockedByClient"
      });
      expect(send).toHaveBeenCalledWith("Fetch.failRequest", {
        requestId: "redirect-hop",
        errorReason: "BlockedByClient"
      });
    });
  });

  it("allows reveal only when rendered HTML has no email/password form or CAPTCHA challenge", () => {
    expect(shouldAttemptSignupModalReveal("<html><body><button>Sign up</button></body></html>")).toBe(true);
    expect(
      shouldAttemptSignupModalReveal(`
        <form id="register">
          <input type="email" name="email">
          <input type="password" name="password">
        </form>
      `)
    ).toBe(false);
    expect(shouldAttemptSignupModalReveal("<div class='cf-turnstile'></div><button>Register</button>")).toBe(false);
    expect(shouldAttemptSignupModalReveal("<p>Performing security verification</p><button>Join now</button>")).toBe(false);
    expect(shouldAttemptSignupModalReveal("<script id='anubis_version'>\"1.19.1\"</script><h1>Access Denied</h1><button>Try again</button>")).toBe(false);
    expect(shouldAttemptSignupModalReveal("<p>Docs mention anubis_version.</p><button>Register</button>")).toBe(true);
  });

  it("accepts only one browser-verified terms-to-submit toggle", async () => {
    const evaluate = vi.fn(async () => true);
    const page = {
      locator: vi.fn(() => ({ count: vi.fn(async () => 1), evaluate }))
    } as any;
    await expect(verifyTermsSubmitToggle(page)).resolves.toBe(true);
    expect(page.locator).toHaveBeenCalledWith("form#register");
    expect(evaluate).toHaveBeenCalledOnce();
  });

  it.each([
    control({ tagName: "button", type: "button", text: "Sign up" }),
    control({ tagName: "button", text: "Register now" }),
    control({ tagName: "div", role: "button", text: "Create an account" }),
    control({ tagName: "span", role: "button", text: "Join now" }),
    control({ tagName: "button", text: "Зарегистрироваться" }),
    control({ tagName: "button", text: "Crear una cuenta" }),
    control({ tagName: "button", text: "注册" })
  ])("accepts a visible, exact registration-modal control outside forms", (candidate) => {
    expect(isSafeSignupRevealControl(candidate)).toBe(true);
  });

  it.each([
    control({ tagName: "a", role: "button", href: "/signup", text: "Sign up" }),
    control({ tagName: "button", type: "submit", text: "Register" }),
    control({ tagName: "button", text: "Register", insideForm: true }),
    control({ tagName: "button", text: "Register", associatedForm: true }),
    control({ tagName: "button", text: "Register", submitAttributes: true }),
    control({ tagName: "button", text: "Register", disabled: true }),
    control({ tagName: "button", text: "Register", ariaDisabled: "true" }),
    control({ tagName: "button", text: "Register", visible: false }),
    control({ tagName: "button", text: "Join our newsletter" }),
    control({ tagName: "button", text: "Submit registration" }),
    control({ tagName: "div", text: "Sign up" })
  ])("rejects anchors, submit/form controls, disabled controls and weak labels", (candidate) => {
    expect(isSafeSignupRevealControl(candidate)).toBe(false);
  });
});

function control(overrides: Partial<SignupRevealControl>): SignupRevealControl {
  return {
    tagName: "button",
    role: null,
    type: null,
    text: "Sign up",
    href: null,
    insideForm: false,
    associatedForm: false,
    submitAttributes: false,
    disabled: false,
    ariaDisabled: null,
    visible: true,
    ...overrides
  };
}

function fakeBrowserIntakePage(failingInitialUrl: string, snapshots: Record<string, BrowserExplorerSnapshot>) {
  const visited: string[] = [];
  let currentUrl = "about:blank";
  return {
    visited,
    goto: vi.fn(async (targetUrl: string) => {
      visited.push(targetUrl);
      if (targetUrl === failingInitialUrl) throw new Error("page.goto: Timeout 1000ms exceeded.");
      currentUrl = targetUrl;
      return { status: () => 200 };
    }),
    locator: vi.fn(() => ({
      waitFor: vi.fn(async () => undefined),
      count: vi.fn(async () => 0),
      nth: vi.fn(() => ({ click: vi.fn(async () => undefined) })),
      evaluate: vi.fn(async () => false),
      click: vi.fn(async () => undefined)
    })),
    waitForLoadState: vi.fn(async () => undefined),
    waitForTimeout: vi.fn(async () => undefined),
    content: vi.fn(async () => `<html data-url="${currentUrl}"><form id="register"></form></html>`),
    title: vi.fn(async () => snapshots[currentUrl]?.title ?? ""),
    screenshot: vi.fn(async () => Buffer.from("")),
    url: vi.fn(() => currentUrl),
    evaluate: vi.fn(async <T,>(_callback: () => T) => (snapshots[currentUrl] ?? { actions: [], formCandidates: [] }) as T),
    close: vi.fn(async () => undefined)
  };
}
