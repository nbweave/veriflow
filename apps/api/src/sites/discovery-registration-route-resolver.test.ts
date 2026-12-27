import { describe, expect, it } from "vitest";
import {
  DISCOVERY_REGISTRATION_ROUTE_RESOLVER_ENTRY_LINK_FETCH_LIMIT,
  classifyObservedDiscoveryRegistrationRoutes,
  createDiscoveryRegistrationRouteResolver,
  mergeObservedDiscoveryRegistrationRoutes
} from "./discovery-registration-route-resolver";

const NOW = new Date("2026-07-18T12:00:00.000Z");
const candidateUrl = "https://community.example/landing";

function observed(overrides: Record<string, unknown> = {}) {
  return {
    source: "html_fetch",
    analyzer: "mvp4_html_registration_map",
    httpStatus: 200,
    capabilities: { registrationFormDetected: false },
    registrationMap: {
      source: "html_fetch",
      entryUrl: candidateUrl,
      registrationUrl: candidateUrl,
      discoveredEntryLinks: [
        { url: "https://community.example/register", label: "Create an account", evidence: "link text=Create an account" }
      ]
    },
    ...overrides
  };
}

function currentAnalysis(overrides: Record<string, unknown> = {}) {
  return {
    registrationMap: {
      source: "url_fallback",
      entryUrl: candidateUrl,
      registrationUrl: candidateUrl,
      fields: { email: { selector: "input[type='email']", source: "fallback" } },
      discoveredEntryLinks: []
    },
    capabilities: { registrationFormDetected: false },
    ...overrides
  };
}

describe("discovery registration-route resolver", () => {
  it("does not fetch discovered entry links before the exact-family observer", () => {
    expect(DISCOVERY_REGISTRATION_ROUTE_RESOLVER_ENTRY_LINK_FETCH_LIMIT).toBe(0);
  });

  it("accepts only an HTML-observed same-host registration entry route", () => {
    const result = classifyObservedDiscoveryRegistrationRoutes(candidateUrl, observed(), NOW);
    expect(result).toMatchObject({
      reason: null,
      resolution: {
        registrationUrl: "https://community.example/register",
        entryUrl: candidateUrl,
        source: "html_fetch",
        evidence: [{ url: "https://community.example/register", evidence: "link text=Create an account" }]
      }
    });
  });

  it.each([
    ["URL fallback", observed({ source: "url_fallback" }), "observation_not_html"],
    ["map fallback", observed({ registrationMap: { source: "url_fallback" } }), "observation_not_html"],
    ["cross-host link", observed({ registrationMap: { source: "html_fetch", entryUrl: candidateUrl, registrationUrl: candidateUrl, discoveredEntryLinks: [{ url: "https://elsewhere.example/register", evidence: "link text=Register" }] } }), "no_same_host_registration_route"],
    ["login-only link", observed({ registrationMap: { source: "html_fetch", entryUrl: candidateUrl, registrationUrl: candidateUrl, discoveredEntryLinks: [{ url: "https://community.example/login", evidence: "link text=Log in" }] } }), "no_same_host_registration_route"]
  ])("rejects %s", (_name, report, reason) => {
    expect(classifyObservedDiscoveryRegistrationRoutes(candidateUrl, report, NOW)).toEqual({ resolution: null, reason });
  });

  it("rejects a registration route on a different port", () => {
    const report = observed({
      registrationMap: {
        source: "html_fetch",
        entryUrl: candidateUrl,
        registrationUrl: "https://community.example:8443/register",
        discoveredEntryLinks: [{ url: "https://community.example:8443/register", evidence: "link text=Register" }]
      }
    });
    expect(classifyObservedDiscoveryRegistrationRoutes(candidateUrl, report, NOW)).toEqual({
      resolution: null,
      reason: "no_same_host_registration_route"
    });
  });

  it.each([
    "/register",
    "/wp-login.php?action=register",
    "/index.php?do=register",
    "/forum/index.php?action=register",
    "/ucp.php?mode=register",
    "/member.php?mod=register"
  ])("keeps explicit registration-route families: %s", (path) => {
    const url = `https://community.example${path}`;
    const result = classifyObservedDiscoveryRegistrationRoutes(candidateUrl, observed({
      registrationMap: {
        source: "html_fetch",
        entryUrl: candidateUrl,
        registrationUrl: url,
        discoveredEntryLinks: [{ url, evidence: `href=${path}` }]
      }
    }), NOW);
    expect(result).toMatchObject({ reason: null, resolution: { registrationUrl: url } });
  });

  it("accepts a neutral URL only when its rendered label directly calls for registration", () => {
    const url = "https://community.example/account/start";
    const result = classifyObservedDiscoveryRegistrationRoutes(candidateUrl, observed({
      registrationMap: {
        source: "html_fetch",
        entryUrl: candidateUrl,
        registrationUrl: url,
        discoveredEntryLinks: [{ url, label: "Create an account", evidence: "link text=Create an account" }]
      }
    }), NOW);
    expect(result).toMatchObject({ reason: null, resolution: { registrationUrl: url } });
  });

  it.each([
    ["WordPress search", "https://community.example/?s=how+to+register"],
    ["feed", "https://community.example/feed/?topic=register"],
    ["article", "https://community.example/articles/how-to-register/"],
    ["dated article", "https://community.example/2026/07/how-to-register/"],
    ["forum topic", "https://community.example/forums/topic/how-to-register/"],
    ["forum listing", "https://community.example/forum/?search=register"],
    ["topic query", "https://community.example/index.php?topic=how-to-register"]
  ])("rejects registration mentions on a %s route", (_name, url) => {
    const report = observed({
      registrationMap: {
        source: "html_fetch",
        entryUrl: candidateUrl,
        registrationUrl: url,
        discoveredEntryLinks: [{ url, label: "Register now", evidence: "link text=Register now" }]
      }
    });
    expect(classifyObservedDiscoveryRegistrationRoutes(candidateUrl, report, NOW)).toEqual({
      resolution: null,
      reason: "no_same_host_registration_route"
    });
  });

  it("does not treat an article-style mention as a direct registration CTA", () => {
    const url = "https://community.example/account/start";
    const report = observed({
      registrationMap: {
        source: "html_fetch",
        entryUrl: candidateUrl,
        registrationUrl: url,
        discoveredEntryLinks: [{ url, label: "How to register", evidence: "link text=How to register" }]
      }
    });
    expect(classifyObservedDiscoveryRegistrationRoutes(candidateUrl, report, NOW)).toEqual({
      resolution: null,
      reason: "no_same_host_registration_route"
    });
  });

  it("does not promote a detected form on a WordPress search page", () => {
    const searchUrl = "https://community.example/?s=how+to+register";
    const report = observed({
      capabilities: { registrationFormDetected: true },
      registrationMap: {
        source: "html_fetch",
        entryUrl: candidateUrl,
        registrationUrl: searchUrl,
        discoveredEntryLinks: []
      }
    });
    expect(classifyObservedDiscoveryRegistrationRoutes(candidateUrl, report, NOW)).toEqual({
      resolution: null,
      reason: "no_same_host_registration_route"
    });
  });

  it("allows the current page only when the rendered page itself has a detected registration form", () => {
    const report = observed({
      capabilities: { registrationFormDetected: true },
      registrationMap: { source: "html_fetch", entryUrl: candidateUrl, registrationUrl: candidateUrl, discoveredEntryLinks: [] }
    });
    expect(classifyObservedDiscoveryRegistrationRoutes(candidateUrl, report, NOW)).toMatchObject({
      reason: null,
      resolution: { registrationUrl: candidateUrl, evidence: [] }
    });
  });

  it("merges route evidence without copying selectors or changing exact contract/probe state", () => {
    const resolution = classifyObservedDiscoveryRegistrationRoutes(candidateUrl, observed(), NOW).resolution!;
    const merged = mergeObservedDiscoveryRegistrationRoutes(currentAnalysis(), resolution)!;
    expect(merged.registrationMap).toMatchObject({
      registrationUrl: "https://community.example/register",
      fields: { email: { selector: "input[type='email']", source: "fallback" } },
      discoveredEntryLinks: [{ url: "https://community.example/register" }]
    });
    expect((merged.registrationMap as Record<string, unknown>).fields).not.toHaveProperty("password");
    expect(merged).toMatchObject({ discoveryRegistrationRouteResolution: { kind: "browser_intake_same_host_registration_routes_v1" } });
    expect(mergeObservedDiscoveryRegistrationRoutes(currentAnalysis({ registrationProbe: { status: "registered" } }), resolution)).toBeNull();
    expect(mergeObservedDiscoveryRegistrationRoutes(currentAnalysis({ registrationMap: { extendedRegistration: { kind: "exact" } } }), resolution)).toBeNull();
  });

  it("uses an injected GET-only intake analyzer and never makes mutation decisions", async () => {
    let analyzedUrl: string | undefined;
    const resolver = createDiscoveryRegistrationRouteResolver({
      analyze: async (url) => {
        analyzedUrl = url;
        return { analysis: observed(), draftSchema: {} } as any;
      },
      close: async () => undefined
    });
    const result = await resolver.resolve({ candidateUrl, analysis: currentAnalysis() });
    expect(analyzedUrl).toBe(candidateUrl);
    expect(result).toMatchObject({ reason: null, mergedAnalysis: { registrationMap: { registrationUrl: "https://community.example/register" } } });
    expect(result.mergedAnalysis).not.toHaveProperty("registrationProbe");
    expect(result.mergedAnalysis).not.toHaveProperty("permissionEvidence");
    expect(result.mergedAnalysis).not.toHaveProperty("placement");
    await resolver.close();
  });

  it.each([
    ["an invalid candidate URL", "not-a-url", currentAnalysis(), "invalid_candidate_url"],
    ["a missing map", candidateUrl, {}, "missing_registration_map"],
    ["an existing registration probe", candidateUrl, currentAnalysis({ registrationProbe: { status: "registered" } }), "existing_contract_or_probe"],
    ["an existing exact contract", candidateUrl, currentAnalysis({ registrationMap: { genericExactRegistration: { kind: "exact" } } }), "existing_contract_or_probe"]
  ])("skips browser intake for %s", async (_name, url, analysis, reason) => {
    let calls = 0;
    const resolver = createDiscoveryRegistrationRouteResolver({
      analyze: async () => {
        calls += 1;
        return { analysis: observed(), draftSchema: {} } as any;
      },
      close: async () => undefined
    });
    await expect(resolver.resolve({ candidateUrl: url, analysis })).resolves.toMatchObject({
      resolution: null,
      mergedAnalysis: null,
      reason
    });
    expect(calls).toBe(0);
  });
});
