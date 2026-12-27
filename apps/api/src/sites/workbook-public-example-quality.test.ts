import { describe, expect, it } from "vitest";
import {
  classifyWorkbookPublicExampleEvidence,
  collectWorkbookPublicExamples,
  inspectExternalAnchors,
  mergeWorkbookPublicExampleBrowserFallback,
  normalizedPublicExampleKey,
  parseWorkbookExampleUrlsFromNotes,
  parseWorkbookPublicExampleBooleanOption,
  sameSiteOwnerHost,
  shouldUseWorkbookPublicExampleBrowserFallback,
  type WorkbookPublicExampleQualityResult
} from "./workbook-public-example-quality";

describe("workbook public example quality", () => {
  it("parses only the structured examples token and deduplicates normalized URLs and domains", () => {
    expect(parseWorkbookExampleUrlsFromNotes(
      "Linkbuilding import. examples=https://www.example.com/user/demo/ | http://example.net/p?a=1 notes=https://ignored.example/x"
    )).toEqual([
      "https://example.com/user/demo",
      "http://example.net/p?a=1"
    ]);

    expect(collectWorkbookPublicExamples([
      { domain: "www.example.com", notes: "x examples=https://example.com/user/demo/" },
      { domain: "example.net", notes: "x examples=http://www.example.com/user/demo#fragment" }
    ])).toEqual([
      {
        url: "https://example.com/user/demo",
        normalizedUrl: "https://example.com/user/demo",
        normalizedKey: "example.com/user/demo",
        sourceDomains: ["example.com", "example.net"]
      }
    ]);
    expect(normalizedPublicExampleKey("http://www.example.com/user/demo/#x")).toBe("example.com/user/demo");
    expect(parseWorkbookPublicExampleBooleanOption("true")).toBe(true);
    expect(parseWorkbookPublicExampleBooleanOption("0", true)).toBe(false);
    expect(parseWorkbookPublicExampleBooleanOption(undefined, true)).toBe(true);
  });

  it("does not mistake subdomains, registrable siblings, private-suffix tenants, or system hosts for external placements", () => {
    const summary = inspectExternalAnchors(`
      <a href="https://cdn.example.co.uk/asset">same owner</a>
      <a href="https://bar.github.io/page">other private tenant</a>
      <a href="https://facebook.com/example">social</a>
      <a href="https://target.example/page">strict</a>
      <a href="https://nofollow.example/page" rel="ugc nofollow">blocked</a>
    `, new URL("https://www.example.co.uk/profile/demo"));

    expect(sameSiteOwnerHost("www.example.co.uk", "cdn.example.co.uk")).toBe(true);
    expect(sameSiteOwnerHost("foo.github.io", "bar.github.io")).toBe(false);
    expect(summary).toEqual({
      externalLinks: 3,
      strictExternalLinks: 2,
      nofollowExternalLinks: 1,
      sampleExternalHosts: ["bar.github.io", "nofollow.example", "target.example"]
    });
  });

  it("classifies self-canonical, robots-allowed HTML with an external dofollow anchor as strict capable", () => {
    expect(classifyWorkbookPublicExampleEvidence({
      requestedUrl: "https://profile.example/users/demo",
      finalUrl: "https://www.profile.example/users/demo/",
      httpStatus: 200,
      contentType: "text/html; charset=utf-8",
      xRobotsTag: "index, follow",
      html: `
        <html><head><link href="https://profile.example/users/demo" rel="canonical"></head>
        <body><a href="https://target.example/">Target</a></body></html>
      `,
      robots: { status: 200, text: "User-agent: *\nAllow: /" }
    })).toMatchObject({
      classification: "external_dofollow_present",
      reason: "indexable_self_canonical_external_dofollow_present",
      externalLinks: 1,
      strictExternalLinks: 1,
      publicSurfaceCensus: {
        family: "unknown",
        routeClass: "user_profile",
        trust: "census_only_not_execution_evidence"
      }
    });
  });

  it("distinguishes nofollow, non-indexable, dead, challenge, and unknown evidence", () => {
    const base = {
      requestedUrl: "https://profile.example/u/demo",
      finalUrl: "https://profile.example/u/demo",
      httpStatus: 200,
      contentType: "text/html",
      robots: { status: 404, text: "" }
    };
    expect(classifyWorkbookPublicExampleEvidence({
      ...base,
      html: `<link rel="canonical" href="/u/demo"><a href="https://target.example" rel="ugc">x</a>`
    }).classification).toBe("nofollow");
    expect(classifyWorkbookPublicExampleEvidence({
      ...base,
      html: `<meta name="robots" content="noindex"><link rel="canonical" href="/u/demo"><a href="https://target.example">x</a>`
    }).classification).toBe("non_indexable");
    expect(classifyWorkbookPublicExampleEvidence({
      ...base,
      httpStatus: 404,
      html: "not found"
    }).classification).toBe("dead");
    expect(classifyWorkbookPublicExampleEvidence({
      requestedUrl: base.requestedUrl,
      error: "network timeout"
    })).toMatchObject({ classification: "unknown", reason: "fetch_error:network timeout" });
    expect(classifyWorkbookPublicExampleEvidence({
      ...base,
      httpStatus: 403,
      html: "Cloudflare Attention Required"
    }).classification).toBe("challenge");
    expect(classifyWorkbookPublicExampleEvidence({
      ...base,
      html: "<title>Just a moment...</title><script src='/cdn-cgi/challenge-platform/x'></script>"
    }).classification).toBe("challenge");
    expect(classifyWorkbookPublicExampleEvidence({
      ...base,
      html: `<a href="https://target.example">x</a>`
    })).toMatchObject({ classification: "external_dofollow_present", reason: "indexable_self_canonical_external_dofollow_present" });
    expect(classifyWorkbookPublicExampleEvidence({
      ...base,
      html: `<link rel="canonical" href="/one"><link rel="canonical" href="/two"><a href="https://target.example">x</a>`
    })).toMatchObject({ classification: "unknown", reason: "canonical_ambiguous" });
  });

  it("selects browser fallback only for initially unknown or challenged evidence when enabled", () => {
    expect(shouldUseWorkbookPublicExampleBrowserFallback(quality("unknown", "robots_unavailable"), true)).toBe(true);
    expect(shouldUseWorkbookPublicExampleBrowserFallback(quality("challenge", "challenge_http_403"), true)).toBe(true);
    expect(shouldUseWorkbookPublicExampleBrowserFallback(quality("unknown", "robots_unavailable"), false)).toBe(false);
    expect(shouldUseWorkbookPublicExampleBrowserFallback(quality("external_dofollow_present", "verified"), true)).toBe(false);
    expect(shouldUseWorkbookPublicExampleBrowserFallback(quality("dead", "http_404"), true)).toBe(false);
  });

  it("merges browser classification while preserving the initial classification and reason", () => {
    const initial = quality("challenge", "challenge_http_403");
    const browser = quality("external_dofollow_present", "indexable_self_canonical_external_dofollow_present");

    expect(mergeWorkbookPublicExampleBrowserFallback(initial, browser)).toMatchObject({
      classification: "external_dofollow_present",
      reason: "indexable_self_canonical_external_dofollow_present",
      initialClassification: "challenge",
      initialReason: "challenge_http_403",
      browserFallbackAttempted: true
    });
    expect(mergeWorkbookPublicExampleBrowserFallback(initial)).toMatchObject({
      classification: "challenge",
      initialClassification: "challenge",
      initialReason: "challenge_http_403",
      browserFallbackAttempted: false
    });
  });
});

function quality(
  classification: WorkbookPublicExampleQualityResult["classification"],
  reason: string
): WorkbookPublicExampleQualityResult {
  return {
    classification,
    reason,
    finalUrl: "https://profile.example/u/demo",
    httpStatus: 200,
    canonicalUrl: "https://profile.example/u/demo",
    externalLinks: 1,
    strictExternalLinks: 1,
    nofollowExternalLinks: 0,
    sampleExternalHosts: ["target.example"]
  };
}
