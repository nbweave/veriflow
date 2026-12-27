import { ConfigService } from "@nestjs/config";
import { describe, expect, it, vi } from "vitest";
import {
  ANONYMOUS_ENRICHMENT_ACCEPTED_VERSIONS,
  ANONYMOUS_ENRICHMENT_VERSION,
  PlatformAnonymousEnrichmentService,
  parsePage,
  type ResearchHttpFetch
} from "./platform-anonymous-enrichment.service";
import { PlatformConveyorReadonlyResearchAuthority } from "./platform-conveyor-readonly-research-authority";

const site = { id: "site-1", domain: "fixture.example", url: "https://fixture.example", status: "candidate", notes: null, automationAllowed: false };
function service(fetchImpl: typeof fetch, siteOverride = site) {
  const prisma = { site: { findUnique: vi.fn(async () => siteOverride), findMany: vi.fn(async () => []) }, anonymousSiteEnrichment: { create: vi.fn(async ({ data }) => ({ id: "enrichment-1", ...data })) } };
  const fetchText: ResearchHttpFetch = async (input) => {
    const response = await fetchImpl(input.url, { method: "GET", headers: input.headers, signal: input.signal });
    const headers: Record<string, string> = {};
    response.headers.forEach((value, key) => { headers[key] = value; });
    return {
      status: response.status,
      headers,
      body: await response.text(),
      url: input.url,
      redirects: 0,
      redirectChain: []
    };
  };
  return {
    prisma,
    value: PlatformAnonymousEnrichmentService.createForTest(
      prisma as never,
      { enabled: vi.fn((name: string) => name === "AI_READONLY_ENRICHMENT") } as never,
      new ConfigService({ AI_ENRICHMENT_PAGE_TIMEOUT_MS: "1000" }),
      fetchText
    )
  };
}
describe("PlatformAnonymousEnrichmentService", () => {
  it("keeps standalone enrichment disabled when the global feature flag is off", async () => {
    const prisma = { site: { findUnique: vi.fn() }, anonymousSiteEnrichment: { create: vi.fn() } };
    const value = new PlatformAnonymousEnrichmentService(prisma as never, { enabled: vi.fn(() => false) } as never, new ConfigService());
    await expect(value.enrich("site-1")).rejects.toMatchObject({ code: "RESEARCH_FEATURE_DISABLED" });
    expect(prisma.site.findUnique).not.toHaveBeenCalled();
  });

  it("rejects a forged scoped authority before database or network access", async () => {
    const prisma = { site: { findUnique: vi.fn() }, anonymousSiteEnrichment: { create: vi.fn() } };
    const value = new PlatformAnonymousEnrichmentService(prisma as never, { enabled: vi.fn(() => false) } as never, new ConfigService());
    await expect(value.enrich("site-1", { maxPages: 4, maxRequests: 8, researchAuthority: {} as never }))
      .rejects.toMatchObject({ code: "READONLY_RESEARCH_NOT_AUTHORIZED" });
    expect(prisma.site.findUnique).not.toHaveBeenCalled();
  });

  it("accepts an exact internal conveyor capability while the global feature flag stays off", async () => {
    const member = authorizedAttempt("fixture.example");
    const prisma = {
      placementConveyorAttempt: { findUnique: vi.fn(async () => member) },
      site: { findUnique: vi.fn(async () => ({ ...site, automationAllowed: true })) },
      anonymousSiteEnrichment: { create: vi.fn(async ({ data }) => ({ id: "enrichment-1", ...data })) }
    };
    const authority = await new PlatformConveyorReadonlyResearchAuthority(prisma as never).authorize({ conveyorId: "conveyor-1", attemptId: "attempt-1", siteId: "site-1", domain: "fixture.example" });
    const fetchText: ResearchHttpFetch = vi.fn(async (input) => ({ status: input.url.endsWith("robots.txt") ? 404 : 200, headers: { "content-type": "text/html" }, body: input.url.endsWith("robots.txt") ? "" : '<a href="/signup">Sign up</a><form action="/signup"><input type="email" name="email"><input type="password" name="password"><button>Register</button></form>', url: input.url, redirects: 0, redirectChain: [] }));
    const value = PlatformAnonymousEnrichmentService.createForTest(prisma as never, { enabled: vi.fn(() => false) } as never, new ConfigService(), fetchText);

    await expect(value.enrich("site-1", { maxPages: 4, maxRequests: 8, researchAuthority: authority })).resolves.toMatchObject({ pagesSucceeded: expect.any(Number) });
    expect(prisma.anonymousSiteEnrichment.create).toHaveBeenCalledOnce();
  });
  it("selects from the database only and rejects one malformed candidate without affecting others", async () => {
    const prisma = {
      site: {
        count: vi.fn(async () => 3),
        findMany: vi.fn(async () => [
          { id: "bad", domain: "not a domain", url: "https://bad", notes: null, automationAllowed: false, priority: 2 },
          { id: "good", domain: "safe.example", url: "https://safe.example", notes: null, automationAllowed: false, priority: 1 }
        ])
      },
      anonymousSiteEnrichment: { create: vi.fn() }
    };
    const fetchMock = vi.fn(); vi.stubGlobal("fetch", fetchMock);
    const value = new PlatformAnonymousEnrichmentService(prisma as never, { enabled: vi.fn() } as never, new ConfigService());
    const plan = await value.planPilot(10);
    expect(plan.selected.map((candidate) => candidate.id)).toEqual(["good"]);
    expect(plan.rejected).toEqual([{ id: "bad", domain: "not a domain", reason: "invalid_domain" }]);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(prisma.anonymousSiteEnrichment.create).not.toHaveBeenCalled();
  });

  it("reports read-only database and migration-table diagnostics", async () => {
    const prisma = {
      site: { count: vi.fn(async () => 1), findMany: vi.fn(async () => [{ id: "good", domain: "safe.example", url: "https://safe.example", notes: null, automationAllowed: false, priority: 1 }]) },
      siteIntakeBatch: { findUnique: vi.fn(async () => ({ id: "pc_batch_20260803" })) },
      $queryRaw: vi.fn().mockResolvedValueOnce([{ ok: 1 }]).mockResolvedValueOnce([{ available: "AnonymousSiteEnrichment" }])
    };
    const value = new PlatformAnonymousEnrichmentService(prisma as never, { enabled: vi.fn() } as never, new ConfigService());
    await expect(value.diagnostic()).resolves.toMatchObject({ databaseConnected: true, anonymousSiteEnrichmentTableAvailable: true, intakeBatch: { exists: true } });
  });

  it("uses GET only, persists structural evidence but never raw HTML or hidden values", async () => {
    const calls: RequestInit[] = []; const { prisma, value } = service(async (url, init) => { calls.push(init ?? {}); if (String(url).endsWith("robots.txt")) return new Response("User-agent: *\nAllow: /", { status: 200 }); return new Response('<html><title>Fixture</title><a href="/login">Login</a><form action="/login" method="post"><label>Email<input name="email"></label><input type="hidden" name="csrf" value="secret"><button>Sign in</button></form><script>secret()</script></html>', { status: 200, headers: { "content-type": "text/html" } }); });
    const result = await value.enrich("site-1");
    expect(calls.every((call) => call.method === "GET")).toBe(true);
    expect(result.evidenceCount).toBeGreaterThan(0);
    const data = prisma.anonymousSiteEnrichment.create.mock.calls[0][0].data;
    expect(data.visitedUrls).toEqual(expect.arrayContaining(["https://fixture.example/robots.txt", "https://fixture.example"]));
    expect(data.pageSummaries).toEqual(expect.arrayContaining([expect.objectContaining({
      url: "https://fixture.example", title: "Fixture", forms: expect.arrayContaining([expect.objectContaining({ pageUrl: "https://fixture.example" })])
    })]));
    expect(data.redirects).toEqual([]);
    expect(JSON.stringify(data)).not.toMatch(/<script|csrf|secret/i);
  });

  it("blocks an external redirect and never follows it", async () => {
    const { prisma, value } = service(async (url) => {
      if (String(url).endsWith("robots.txt")) return new Response("User-agent: *\nAllow: /", { status: 200 });
      throw new Error("discovery_redirect_not_allowed");
    });
    await value.enrich("site-1");
    const data = prisma.anonymousSiteEnrichment.create.mock.calls[0][0].data;
    expect(JSON.stringify(data)).not.toContain("external.example");
    expect(data.blockedReason).toBe("external_redirect_blocked");
  });

  it("uses the canonical www origin only after its robots policy was fetched", async () => {
    const apexSite = { ...site, domain: "example.test", url: "https://example.test" };
    const prisma = {
      site: { findUnique: vi.fn(async () => apexSite), findMany: vi.fn(async () => []) },
      anonymousSiteEnrichment: { create: vi.fn(async ({ data }) => ({ id: "enrichment-1", ...data })) }
    };
    const fetchText: ResearchHttpFetch = vi.fn(async (input) => {
      if (input.url.endsWith("robots.txt")) {
        expect(input.redirectAllowed?.(new URL("https://www.example.test/robots.txt"))).toBe(true);
        expect(input.redirectAllowed?.(new URL("http://www.example.test/robots.txt"))).toBe(false);
        expect(input.redirectAllowed?.(new URL("https://other.test/robots.txt"))).toBe(false);
        return {
          status: 200,
          headers: { "content-type": "text/plain" },
          body: "User-agent: *\nAllow: /",
          url: "https://www.example.test/robots.txt",
          redirects: 1,
          redirectChain: [{ from: "https://example.test/robots.txt", to: "https://www.example.test/robots.txt", status: 301 }]
        };
      }
      expect(input.url).toBe("https://www.example.test");
      expect(input.redirectAllowed?.(new URL("https://example.test/signup"))).toBe(false);
      expect(input.redirectAllowed?.(new URL("https://other.test/signup"))).toBe(false);
      return {
        status: 200,
        headers: { "content-type": "text/html" },
        body: '<a href="https://www.example.test/signup">Sign up</a><form action="https://www.example.test/signup"><input name="email"><button>Register</button></form>',
        url: "https://www.example.test/",
        redirects: 0,
        redirectChain: []
      };
    });
    const value = PlatformAnonymousEnrichmentService.createForTest(
      prisma as never,
      { enabled: vi.fn((name: string) => name === "AI_READONLY_ENRICHMENT") } as never,
      new ConfigService(),
      fetchText
    );

    await expect(value.enrich("site-1", { maxPages: 1, maxRequests: 4 })).resolves.toMatchObject({
      blockedReason: undefined,
      finalUrl: "https://www.example.test/",
      sourceUrl: "https://www.example.test",
      redirects: []
    });
    expect(prisma.anonymousSiteEnrichment.create).toHaveBeenCalledOnce();
  });

  it.each([false, true])("accepts an initial www alias and enforces its robots policy (blocked=%s)", async (blocked) => {
    const initialSite = { ...site, domain: "example.test", url: "https://www.example.test/profile/old" };
    const fetchMock = vi.fn(async (input: string | URL | Request) => String(input).endsWith("/robots.txt")
      ? new Response(`User-agent: *\n${blocked ? "Disallow" : "Allow"}: /`, { headers: { "content-type": "text/plain" } })
      : new Response('<form action="/signup"><input name="email"><button>Register</button></form>', { headers: { "content-type": "text/html" } }));
    const h = service(fetchMock as typeof fetch, initialSite);
    const result = await h.value.enrich(initialSite.id, { maxPages: 1, maxRequests: 4 });
    expect(result.blockedReason).toBe(blocked ? "robots_blocked" : undefined);
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual(blocked
      ? ["https://www.example.test/robots.txt"]
      : ["https://www.example.test/robots.txt", "https://www.example.test"]);
  });

  it("blocks robots-disallowed sites before page fetch", async () => {
    const fetchMock = vi.fn(async () => new Response("User-agent: *\nDisallow: /", { status: 200 })); const { prisma, value } = service(fetchMock);
    const result = await value.enrich("site-1");
    expect(result.blockedReason).toBe("robots_blocked");
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(prisma.anonymousSiteEnrichment.create).toHaveBeenCalledOnce();
  });

  it("classifies a transient HTTP error without escaping the site boundary", async () => {
    const { prisma, value } = service(async () => { const error = Object.assign(new Error("dns"), { cause: { code: "ENOTFOUND" } }); throw error; });
    const result = await value.enrich("site-1");
    expect(result.blockedReason).toBe("dns_error");
    expect(prisma.anonymousSiteEnrichment.create).toHaveBeenCalledOnce();
  });

  it("honours a caller request cap while keeping the enrichment HTTP-only", async () => {
    const fetchMock = vi.fn(async (url: string) => String(url).endsWith("robots.txt") ? new Response("User-agent: *\nAllow: /", { status: 200 }) : new Response('<a href="/login">Login</a><form><input name="email"><button>Sign in</button></form>', { status: 200, headers: { "content-type": "text/html" } }));
    const { value } = service(fetchMock as never);
    const result = await value.enrich("site-1", { maxPages: 3, maxRequests: 2 });
    expect(fetchMock.mock.calls.length).toBeGreaterThan(1);
    expect(result.requestCount).toBe(2);
    expect(result.pagesAttempted).toBeLessThanOrEqual(2);
  });

  it("prioritizes safe login/placement hints and skips registration research for an existing account", async () => {
    const calls: string[] = [];
    const { value } = service(async (url) => {
      calls.push(String(url));
      if (String(url).endsWith("robots.txt")) return new Response("User-agent: *\nAllow: /", { status: 200 });
      return new Response('<a href="/signup">Sign up</a><a href="/login">Log in</a>', { status: 200, headers: { "content-type": "text/html" } });
    });

    await value.enrich("site-1", { maxPages: 4, maxRequests: 8, preferredUrls: ["https://fixture.example/login", "https://fixture.example/settings/profile", "https://other.example/unsafe"], includeRegistration: false });

    expect(calls.slice(0, 4)).toEqual(["https://fixture.example/robots.txt", "https://fixture.example", "https://fixture.example/login", "https://fixture.example/settings/profile"]);
    expect(calls).not.toContain("https://fixture.example/signup");
    expect(calls).not.toContain("https://other.example/unsafe");
  });

  it("keeps fields, labels, and controls scoped to their exact form and strips URL query values", async () => {
    const html = `
      <html><title>Forms</title><body>
        <form action="/search?q=private" method="get"><label for="q">Search</label><input id="q" name="q"><button>Search</button></form>
        <form action="/login?token=private" method="post"><label for="user">Username</label><input id="user" name="username"><input type="hidden" name="csrf" value="private"><label>Password<input name="password" type="password"></label><button>Sign in</button></form>
        <form action="/newsletter" method="post"><label>Email<input name="newsletter_email" type="email"></label><button>Subscribe</button></form>
      </body></html>`;
    const { prisma, value } = service(async (url) => String(url).endsWith("robots.txt")
      ? new Response("User-agent: *\nAllow: /", { status: 200 })
      : new Response(html, { status: 200, headers: { "content-type": "text/html" } }));

    await value.enrich("site-1", { maxPages: 1, maxRequests: 2 });

    const data = prisma.anonymousSiteEnrichment.create.mock.calls[0][0].data;
    const forms = data.pageSummaries[0].forms;
    expect(forms).toHaveLength(3);
    expect(forms[0]).toMatchObject({ formIndex: 0, semanticType: "OTHER", action: "https://fixture.example/search" });
    expect(forms[0].fields.map((field: { name: string }) => field.name)).toEqual(["q"]);
    expect(forms[1]).toMatchObject({ formIndex: 1, semanticType: "LOGIN", action: "https://fixture.example/login" });
    expect(forms[1].fields.map((field: { name: string }) => field.name)).toEqual(["username", "password"]);
    expect(forms[2].fields.map((field: { name: string }) => field.name)).toEqual(["newsletter_email"]);
    expect(data.pageSummaries[0].controls.filter((control: { formIndex?: number }) => control.formIndex === 1)).toHaveLength(3);
    expect(JSON.stringify(data)).not.toMatch(/private|csrf|token=/i);
  });

  it("preserves native submit semantics and rejects explicit secondary buttons", async () => {
    const html = `<form action="/register" method="post"><input name="email" type="email"><input name="password" type="password"><button>Create an Account</button><button type=button>Show password</button><button type="reset">Reset</button><button type=other>Other</button><input type="submit" value="Join"></form>`;
    const { prisma, value } = service(async (url) => String(url).endsWith("robots.txt")
      ? new Response("User-agent: *\nAllow: /", { status: 200 })
      : new Response(html, { status: 200, headers: { "content-type": "text/html" } }));

    await value.enrich("site-1", { maxPages: 1, maxRequests: 2 });

    const controls = prisma.anonymousSiteEnrichment.create.mock.calls[0][0].data.pageSummaries[0].controls;
    expect(controls).toEqual(expect.arrayContaining([
      expect.objectContaining({ visibleText: "Create an Account", type: "submit" }),
      expect.objectContaining({ visibleText: "Show password", type: "button" }),
      expect.objectContaining({ visibleText: "Reset", type: "button" }),
      expect.objectContaining({ visibleText: "Other", type: "button" }),
      expect.objectContaining({ visibleText: "Join", type: "submit" })
    ]));
  });

  it("prefers a confirmed public publishing form over login and documentation links", async () => {
    const html = `<html><title>New entry</title><a href="/login">Log in</a><a href="/markdowna-text-colors">New page formatting</a><form method="post" action="/"><textarea name="text"></textarea><input name="metadata"><input name="edit_code"><input name="url"><button>Go</button></form></html>`;
    const { prisma, value } = service(async (url) => String(url).endsWith("robots.txt")
      ? new Response("User-agent: *\nAllow: /", { status: 200 })
      : new Response(html, { status: 200, headers: { "content-type": "text/html" } }));

    await value.enrich("site-1", { maxPages: 1, maxRequests: 2 });

    const data = prisma.anonymousSiteEnrichment.create.mock.calls[0][0].data;
    expect(data.observedEntrypoints).toMatchObject({ placement: "https://fixture.example/" });
    expect(data.observedEntrypoints).not.toMatchObject({ placement: "https://fixture.example/markdowna-text-colors" });
    expect(data.pageSummaries[0]).toMatchObject({ semanticPageType: "PLACEMENT", forms: [expect.objectContaining({ semanticType: "PLACEMENT" })] });
  });

  it("checks robots rules for every candidate path and never fetches a disallowed login URL", async () => {
    const calls: string[] = [];
    const { prisma, value } = service(async (url) => {
      calls.push(String(url));
      if (String(url).endsWith("robots.txt")) return new Response("User-agent: VeriFlow-Anonymous-Enrichment\nDisallow: /login\nAllow: /", { status: 200 });
      return new Response('<html><title>Home</title><a href="/login">Login</a></html>', { status: 200, headers: { "content-type": "text/html" } });
    });

    const result = await value.enrich("site-1", { maxPages: 2, maxRequests: 3 });

    expect(result.blockedReason).toBe("robots_blocked");
    expect(calls).toEqual(["https://fixture.example/robots.txt", "https://fixture.example"]);
    expect(prisma.anonymousSiteEnrichment.create).toHaveBeenCalledOnce();
  });

  it("adjudicates robots against every canonical execution route before any page fetch", async () => {
    const calls: string[] = [];
    const { value } = service(async (url) => {
      calls.push(String(url));
      return new Response("User-agent: *\nAllow: /\nDisallow: /settings", { status: 200, headers: { "content-type": "text/plain" } });
    });

    await expect(value.enrich("site-1", { requiredPolicyUrls: ["https://fixture.example/register", "https://fixture.example/login", "https://fixture.example/u/member", "https://fixture.example/settings/profile"] }))
      .resolves.toMatchObject({ blockedReason: "robots_blocked" });
    expect(calls).toEqual(["https://fixture.example/robots.txt"]);
  });

  it("does not misclassify an unavailable robots response as an explicit prohibition", async () => {
    const fetchMock = vi.fn(async () => new Response("temporary", { status: 503, headers: { "content-type": "text/plain" } }));
    const { value } = service(fetchMock);

    const result = await value.enrich("site-1");

    expect(result.blockedReason).not.toMatch(/^robots_/u);
    expect(fetchMock.mock.calls.length).toBeGreaterThan(1);
  });

  it("maps bounded transport security failures to exact terminal evidence reasons", async () => {
    const { value } = service(async () => { throw new Error("discovery_response_too_large"); });
    await expect(value.enrich("site-1")).resolves.toMatchObject({ blockedReason: "response_too_large", policyUncertain: false });

    const nonStandard = { ...site, url: "https://fixture.example:8443/" };
    const fetchMock = vi.fn();
    const blocked = service(fetchMock as never, nonStandard);
    await expect(blocked.value.enrich("site-1")).resolves.toMatchObject({ blockedReason: "public_https_domain_required" });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("e-mail verification notices in HTTP research", () => {
  const html = { "content-type": "text/html; charset=utf-8" };
  const notice = "After you sign up, we will email you a confirmation link to activate your account.";
  const registration = (copy: string) => `<html><head><title>Create account</title></head><body><h1>Create account</h1>${copy}<form action="/register" method="post"><label for="email">Email</label><input id="email" type="email" name="email"><label for="password">Password</label><input id="password" type="password" name="password"><button type="submit">Create account</button></form></body></html>`;
  const site = (register: (path: string) => Response | undefined) => service(async (url) => {
    const path = new URL(String(url)).pathname;
    if (path === "/robots.txt") return new Response("", { status: 404 });
    if (path === "/") return new Response('<html><head><title>Fixture</title></head><body><p>Please confirm your email with the link we send.</p><a href="/register">Sign up</a></body></html>', { status: 200, headers: html });
    return register(path) ?? new Response("", { status: 404, headers: html });
  });

  it("records the closed notice shape of each page, marks the row v4 and stores no page text", async () => {
    const { prisma, value } = site((path) => path === "/register" ? new Response(registration(`<p>${notice}</p>`), { status: 200, headers: html }) : undefined);
    await value.enrich("site-1");
    const data = prisma.anonymousSiteEnrichment.create.mock.calls[0][0].data;
    expect(data.sanitizationVersion).toBe("anonymous-enrichment-v4");
    expect(data.pageSummaries.find((page: { url: string }) => page.url === "https://fixture.example/register")).toMatchObject({ semanticPageType: "REGISTER", emailVerificationNotices: ["MAGIC_LINK"] });
    expect(data.pageSummaries.find((page: { url: string }) => page.url === "https://fixture.example")).toMatchObject({ emailVerificationNotices: ["MAGIC_LINK"] });
    expect(data.pageSummaries.find((page: { url: string }) => page.url === "https://fixture.example/login")).toMatchObject({ status: 404, emailVerificationNotices: [] });
    expect(JSON.stringify(data)).not.toMatch(/confirmation link to activate|link we send/u);
  });

  it("records no shape for a registration page without a notice", async () => {
    const { prisma, value } = site((path) => path === "/register" ? new Response(registration("<p>Join the community today.</p>"), { status: 200, headers: html }) : undefined);
    await value.enrich("site-1");
    const data = prisma.anonymousSiteEnrichment.create.mock.calls[0][0].data;
    expect(data.pageSummaries.find((page: { url: string }) => page.url === "https://fixture.example/register")).toMatchObject({ emailVerificationNotices: [] });
  });

  it("records no shape for a page whose body was not parsed", async () => {
    const { prisma, value } = site((path) => path === "/register" ? new Response(registration(`<p>${notice}</p>`), { status: 200, headers: { ...html, "content-encoding": "br" } }) : undefined);
    await value.enrich("site-1");
    const data = prisma.anonymousSiteEnrichment.create.mock.calls[0][0].data;
    expect(data.pageSummaries.find((page: { url: string }) => page.url === "https://fixture.example/register")).toMatchObject({ forms: [], emailVerificationNotices: [] });
  });

  it("parses one page into the closed shape set through the shared classifier", () => {
    const page = parsePage("https://fixture.example/register", "https://fixture.example/register", 200, [], registration("<p>Enter the code we send to confirm your email.</p><label>Verify your email with a link</label>"));
    expect(page.emailVerificationNotices).toEqual(["OTP"]);
    expect(page.forms[0]?.semanticType).toBe("REGISTER");
  });

  // P9R0-F1: the notice reader runs on every fetched page, synchronously on the API event loop. On pages the pre-P9
  // parser read in about 10 ms, the old regex notice reader took 40-60 s per enrich(); it must stay in the same class.
  it.each([["unclosed labels", "<label>"], ["unclosed svg elements", "<svg>"]])("keeps one enrich() over 250 KB pages of %s within 2 s", async (_name, unit) => {
    const hostile = `<!doctype html><html><head><title>Create account</title></head><body>${unit.repeat(250_000 / unit.length)}`.slice(0, 250_000);
    const { prisma, value } = service(async (url) => new URL(String(url)).pathname === "/robots.txt" ? new Response("", { status: 404 }) : new Response(hostile, { status: 200, headers: html }));
    const started = performance.now();
    await value.enrich("site-1");
    expect(performance.now() - started).toBeLessThan(2_000);
    const data = prisma.anonymousSiteEnrichment.create.mock.calls[0][0].data;
    expect(data.pagesAttempted).toBeGreaterThan(1);
    expect(data.pageSummaries.every((page: { emailVerificationNotices: unknown }) => Array.isArray(page.emailVerificationNotices) && page.emailVerificationNotices.length === 0)).toBe(true);
  }, 120_000);

  it("marks new rows v4 and still accepts stored v2 and v3 rows", () => {
    expect(ANONYMOUS_ENRICHMENT_VERSION).toBe("anonymous-enrichment-v4");
    expect(ANONYMOUS_ENRICHMENT_ACCEPTED_VERSIONS).toEqual(["anonymous-enrichment-v2", "anonymous-enrichment-v3", "anonymous-enrichment-v4"]);
  });
});

function authorizedAttempt(domain: string) {
  return {
    id: "attempt-1", conveyorId: "conveyor-1", status: "RUNNING", route: "UNKNOWN", domain, siteId: "site-1", permissionEvidenceId: "evidence-1",
    site: { id: "site-1", domain, url: `https://${domain}`, status: "candidate", automationAllowed: true, requiresCaptcha: false, requiresProxy: false, disabledUntil: null, permissionSource: "public-registration-reviewed: test evidence", humanGateProvenance: [] },
    permissionEvidence: { id: "evidence-1", siteId: "site-1", scope: ["content:publish", "automation:execute"], revokedAt: null, validUntil: null },
    conveyor: { status: "RUNNING", concurrency: 1, targetLinkId: "target-1", policy: { schemaVersion: "placement-conveyor-policy-v1", targetLinkId: "target-1", mutationPermission: { evidenceIdsByDomain: { [domain]: "evidence-1" } }, captchaSolves: 0, perDomainAiBudgetUsd: 1.15, maxRegistrationSubmissions: 2, maxPlacementMutations: 1, concurrency: 1, admission: { automationAllowed: true, structuredPermissionEvidence: true, captchaAbsent: true } } }
  };
}

describe("parsePage character references (anonymous-enrichment-v4)", () => {
  // The fixture terms shape: the browser shows "&amp;" as "&", so the stored label must too, or the label hash of a
  // CHECK:CHECKBOX:<hash> step materialized from this evidence never equals the worker's observed label hash.
  const html = `<html><head><title>Sign up &amp; go</title></head><body><form method="post" action="/register" id="register">
    <label for="u">Username</label><input type="text" id="u" name="username" required>
    <input type="checkbox" name="accept_terms" id="accept_terms" style="display:none">
    <label for="accept_terms">By creating your account, you agree to our <a href="/terms">Terms of Use</a> &amp; <a href="/privacy">Privacy Policy</a></label>
    <button type="submit" id="sign_submit" disabled>Let&#39;s Go&#x20;!</button>
  </form></body></html>`;
  const parsed = parsePage("https://fixture.example/register", "https://fixture.example/register", 200, [], html);

  it("decodes references in label, button and title text; an unknown or case-changed name stays literal", () => {
    expect(parsed.targets.find((target) => target.name === "accept_terms")?.label).toBe("By creating your account, you agree to our Terms of Use & Privacy Policy");
    expect(parsed.targets.find((target) => target.targetType === "button")?.visibleText).toBe("Let's Go !");
    expect(parsed.title).toBe("Sign up & go");
    const literal = parsePage("https://fixture.example/register", "https://fixture.example/register", 200, [],
      `<form action="/register"><label for="t">A &Amp; B &copy;</label><input type="checkbox" id="t" name="t"></form>`);
    expect(literal.targets.find((target) => target.name === "t")?.label).toBe("A &Amp; B &copy;");
  });

  it.each(["anonymous-enrichment-v2", "anonymous-enrichment-v3", "anonymous-enrichment-v4"] as const)("materializes, qualifies, and validates a stored %s HTTP package unchanged", async (sanitizationVersion) => {
    const { PlatformSiteEvidencePackageService } = await import("./platform-site-evidence-package.service");
    const { PlatformEvidenceQualificationService } = await import("./platform-evidence-qualification.service");
    const { PlatformAcceptedEvidenceManifestService, PlatformAcceptedEvidenceMaterializerService } = await import("./platform-accepted-evidence-manifest.service");
    const { PlatformEvidenceAggregationService } = await import("./platform-evidence-aggregation.service");
    const observedAt = new Date("2026-10-01T00:00:00.000Z");
    const contentHash = "a".repeat(64);
    const packages: any[] = [], qualifications: any[] = [], manifests: any[] = [];
    const row = {
      id: "http-1", siteId: "site-1", sourceUrl: "https://example.test/", finalUrl: "https://example.test/", observedAt, mode: "http", httpStatus: 200,
      visitedUrls: ["https://example.test/"], redirects: [],
      pageSummaries: [{
        url: "https://example.test/", finalUrl: "https://example.test/", status: 200, title: "Example", semanticPageType: "PLACEMENT",
        forms: [{ formIndex: 0, semanticType: "PLACEMENT", action: "https://example.test/", fields: [{ name: "url", type: "url" }], buttons: ["Publish"] }],
        controls: [{ formIndex: 0, label: "URL" }], labels: ["URL"], buttons: ["Publish"], links: [], frameworkHints: [],
        ...(sanitizationVersion !== "anonymous-enrichment-v2" ? { emailVerificationNotices: ["MAGIC_LINK"] } : {}),
      }],
      observedEntrypoints: { placement: "https://example.test/" }, captchaMarkers: [], blockedReason: null, policyUncertain: false, requestCount: 2, pagesAttempted: 1, pagesSucceeded: 1,
      sanitizationVersion, contentHash,
    };
    const tx: any = {
      site: { findUnique: vi.fn(async () => ({ id: "site-1", domain: "example.test", url: "https://example.test/", status: "active", automationAllowed: true, disabledUntil: null, humanGateProvenance: [] })) },
      sitePermissionEvidence: { findUnique: vi.fn(async () => ({ id: "permission-1", siteId: "site-1", evidenceType: "public-registration-reviewed", registrySource: "operator-registry", registryDigest: "b".repeat(64), scope: ["content:publish", "automation:execute"], validUntil: null, revokedAt: null, createdAt: new Date(observedAt.getTime() - 60_000) })) },
      anonymousSiteEnrichment: { findUnique: vi.fn(async () => row) },
      siteEvidencePackage: {
        findUnique: vi.fn(async ({ where }: any) => packages.find((item) => item.packageHash === where.packageHash || item.id === where.id) ?? null),
        findMany: vi.fn(async ({ where }: any) => packages.filter((item) => where.id.in.includes(item.id))),
        create: vi.fn(async ({ data }: any) => { const created = { id: `package-${packages.length + 1}`, createdAt: new Date(), acquisitionRunId: null, acquisitionStepRun: null, ...data }; packages.push(created); return created; }),
      },
      evidenceQualification: {
        findUnique: vi.fn(async ({ where }: any) => qualifications.find((item) => item.qualificationHash === where.qualificationHash) ?? null),
        findFirst: vi.fn(async ({ where }: any) => qualifications.find((item) => item.packageId === where.packageId && item.verdict === where.verdict) ?? null),
        findMany: vi.fn(async ({ where }: any) => qualifications.filter((item) => where.id.in.includes(item.id))),
        create: vi.fn(async ({ data }: any) => { const created = { id: `qualification-${qualifications.length + 1}`, createdAt: new Date(), ...data }; qualifications.push(created); return created; }),
      },
      acceptedEvidenceManifest: {
        findUnique: vi.fn(async ({ where }: any) => manifests.find((item) => where.id ? item.id === where.id : item.manifestHash === where.manifestHash) ?? null),
        create: vi.fn(async ({ data }: any) => { const created = { id: `manifest-${manifests.length + 1}`, createdAt: new Date(), ...data }; manifests.push(created); return created; }),
      },
    };
    const db = Object.assign(tx, { $executeRaw: vi.fn(async () => 1), $transaction: vi.fn(async (run: (value: typeof tx) => Promise<unknown>) => run(tx)) });
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date("2026-10-01T00:01:00.000Z"));
      const packaged = await new PlatformSiteEvidencePackageService(db as never).materializeHttp({ siteId: "site-1", permissionEvidenceId: "permission-1", source: { id: "http-1", expectedContentHash: contentHash } });
      const qualification = await new PlatformEvidenceQualificationService(db as never).qualify({ packageId: packaged.package.id, expectedPackageHash: packaged.package.packageHash, domain: "example.test", verdict: "ACCEPTED", reasonCode: "VALIDATED", extractorVersion: "selected-site-evidence-package-v1", validatorRevision: "operator-review-v1" });
      const manifest = await new PlatformAcceptedEvidenceManifestService(db as never).create({ domain: "example.test", entries: [{ packageId: packaged.package.id, packageHash: packaged.package.packageHash, qualificationId: qualification.id, qualificationHash: qualification.qualificationHash }] });
      const snapshot = await new PlatformAcceptedEvidenceMaterializerService(db as never, new PlatformEvidenceAggregationService(db as never)).materialize({ manifestId: manifest.id, expectedManifestHash: manifest.manifestHash });
      expect(snapshot.pages[0]?.httpStatus).toEqual({ state: "observed", value: 200 });
      expect((packaged.package.facts as any[]).find((fact) => fact.kind === "POLICY_PERMISSION")?.value).toMatchObject({ sanitizationVersion });
      if (sanitizationVersion !== "anonymous-enrichment-v2") {
        expect((packaged.package.facts as any[]).filter((fact) => fact.kind === "EMAIL_VERIFICATION_NOTICE")).toHaveLength(1);
      }
    } finally {
      vi.useRealTimers();
    }
  });
});
