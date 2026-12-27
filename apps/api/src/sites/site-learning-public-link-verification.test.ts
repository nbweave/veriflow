import { describe, expect, it } from "vitest";
import { evaluateLearningPublicLinkEvidence, robotsDisallowsPath, type LearningPublicLinkEvidence } from "./site-learning-public-link-verification";

describe("learning public-link verification", () => {
  it("accepts one exact HTML dofollow link with a self canonical", () => {
    expect(evaluateLearningPublicLinkEvidence(evidence())).toEqual({ ok: true, classification: "strict_dofollow", reason: "verified" });
  });

  it.each(["nofollow", "ugc", "sponsored"])("accepts a public placement and classifies rel=%s", (rel) => {
    expect(evaluateLearningPublicLinkEvidence(evidence({ links: [{ href: "https://target.example/", rel, text: "Target anchor" }] }))).toMatchObject({
      ok: true,
      classification: "public_nofollow"
    });
  });

  it("rejects wrong anchors and plain-text responses", () => {
    expect(evaluateLearningPublicLinkEvidence(evidence({ links: [{ href: "https://target.example/", text: "Wrong" }] })).reason).toContain("wrong anchor");
    expect(evaluateLearningPublicLinkEvidence(evidence({ links: [{ href: "https://target.example/", rel: "nofollow", text: "Wrong" }] }))).toMatchObject({
      classification: "blocked",
      reason: expect.stringContaining("wrong anchor")
    });
    expect(evaluateLearningPublicLinkEvidence(evidence({ metaRobots: ["noindex"], links: [{ href: "https://target.example/", text: "Wrong" }] }))).toMatchObject({
      classification: "blocked",
      reason: expect.stringContaining("wrong anchor")
    });
    expect(evaluateLearningPublicLinkEvidence(evidence({ contentType: "text/plain" })).reason).toContain("not HTML");
  });

  it("accepts a profile website link when the public text is the URL and no anchor is expected", () => {
    expect(evaluateLearningPublicLinkEvidence(evidence({
      expectedAnchor: null,
      links: [{ href: "https://target.example/", rel: "nofollow noopener", text: "https://target.example/" }]
    }))).toMatchObject({
      ok: true,
      classification: "public_nofollow"
    });
  });

  it("still requires an exact anchor for content placements", () => {
    expect(evaluateLearningPublicLinkEvidence(evidence({
      links: [{ href: "https://target.example/", rel: "nofollow noopener", text: "https://target.example/" }]
    }))).toMatchObject({
      ok: false,
      classification: "blocked",
      reason: expect.stringContaining("wrong anchor")
    });
  });

  it("accepts non-indexable public links but rejects auth routes", () => {
    expect(evaluateLearningPublicLinkEvidence(evidence({ metaRobots: ["noindex,follow"] }))).toMatchObject({ ok: true, classification: "non_indexable" });
    expect(evaluateLearningPublicLinkEvidence(evidence({ canonicalUrl: "https://placed.example/raw/42" }))).toMatchObject({ ok: true, classification: "non_indexable" });
    expect(evaluateLearningPublicLinkEvidence(evidence({
      placedUrl: "https://placed.example/login",
      finalUrl: "https://placed.example/login",
      canonicalUrl: "https://placed.example/login"
    }))).toMatchObject({ classification: "blocked", reason: expect.stringContaining("auth or challenge") });
    expect(evaluateLearningPublicLinkEvidence(evidence({ placedUrl: "https://placed.example/dashboard", finalUrl: "https://placed.example/dashboard", canonicalUrl: "https://placed.example/dashboard" }))).toMatchObject({ classification: "blocked", reason: expect.stringContaining("auth or challenge") });
  });

  it.each([
    "http://placed.example/profile/alice",
    "https://placed.example:8443/profile/alice",
    "https://placed.example/profile/bob",
    "https://placed.example/search?q=target",
    "https://www.placed.example/profile/alice",
    "https://sub.placed.example/profile/alice",
    "https://attacker.example/profile/alice"
  ])("rejects a delayed-verification final URL outside the exact standard-port HTTPS URL: %s", (finalUrl) => {
    expect(evaluateLearningPublicLinkEvidence(evidence({ finalUrl }))).toMatchObject({
      ok: false,
      classification: "blocked",
      reason: "Delayed verification left the exact HTTPS placement URL"
    });
  });

  it("allows only trailing-slash and hash normalization for the exact HTTPS placement URL", () => {
    expect(evaluateLearningPublicLinkEvidence(evidence({
      placedUrl: "https://placed.example/profile/alice/#source",
      finalUrl: "https://placed.example/profile/alice",
      canonicalUrl: "https://placed.example/profile/alice/"
    }))).toMatchObject({
      ok: true,
      classification: "strict_dofollow"
    });
  });

  it("accepts a same-host canonical profile redirect when the final page canonically identifies itself", () => {
    expect(evaluateLearningPublicLinkEvidence(evidence({ placedUrl: "https://placed.example/member/42", finalUrl: "https://placed.example/profile/alice", canonicalUrl: "https://placed.example/profile/alice" }))).toMatchObject({ ok: true, classification: "strict_dofollow" });
  });

  it("rejects an exact search-result placement URL", () => {
    expect(evaluateLearningPublicLinkEvidence(evidence({
      placedUrl: "https://placed.example/search?q=target",
      finalUrl: "https://placed.example/search?q=target",
      canonicalUrl: "https://placed.example/search?q=target"
    }))).toMatchObject({
      ok: false,
      classification: "blocked",
      reason: "Delayed verification ended on a search-result URL"
    });
  });

  it("keeps the protocol in target-link comparison", () => {
    expect(evaluateLearningPublicLinkEvidence(evidence({
      links: [{ href: "http://target.example/", text: "Target anchor" }]
    }))).toMatchObject({
      ok: false,
      classification: "blocked",
      reason: expect.stringContaining("absent")
    });
    expect(evaluateLearningPublicLinkEvidence(evidence({
      targetUrl: "http://target.example/",
      links: [{ href: "http://target.example/", text: "Target anchor" }]
    }))).toMatchObject({
      ok: true,
      classification: "strict_dofollow"
    });
    expect(evaluateLearningPublicLinkEvidence(evidence({
      targetUrl: "http://target.example/",
      links: [{ href: "https://target.example/", text: "Target anchor" }]
    }))).toMatchObject({
      ok: false,
      classification: "blocked",
      reason: expect.stringContaining("absent")
    });
  });

  it("rejects unsafe target URLs and a canonical HTTPS downgrade", () => {
    expect(evaluateLearningPublicLinkEvidence(evidence({
      targetUrl: "https://target.example:8443/",
      links: [{ href: "https://target.example:8443/", text: "Target anchor" }]
    }))).toMatchObject({
      ok: false,
      classification: "blocked",
      reason: "Target URL is not a standard HTTP(S) URL"
    });
    expect(evaluateLearningPublicLinkEvidence(evidence({
      canonicalUrl: "http://placed.example/profile/alice"
    }))).toMatchObject({
      ok: true,
      classification: "non_indexable",
      reason: expect.stringContaining("canonical")
    });
  });

  it("separates page-level nofollow from noindex", () => {
    expect(evaluateLearningPublicLinkEvidence(evidence({ metaRobots: ["index,nofollow"] }))).toMatchObject({
      ok: true,
      classification: "public_nofollow"
    });
    expect(evaluateLearningPublicLinkEvidence(evidence({ xRobotsTag: "none" }))).toMatchObject({
      ok: true,
      classification: "non_indexable"
    });
  });

  it("classifies robots disallow as non-indexable and a missing target as blocked", () => {
    expect(evaluateLearningPublicLinkEvidence(evidence({ robots: { status: 200, text: "User-agent: *\nDisallow: /profile/" } }))).toMatchObject({
      classification: "non_indexable"
    });
    expect(evaluateLearningPublicLinkEvidence(evidence({ links: [] }))).toMatchObject({ classification: "blocked" });
    expect(evaluateLearningPublicLinkEvidence(evidence({ metaRobots: ["noindex"], links: [] }))).toMatchObject({ classification: "blocked" });
  });

  it("treats unavailable robots as unknown and honors the longest matching rule", () => {
    expect(evaluateLearningPublicLinkEvidence(evidence({ robots: { error: "timeout" } }))).toMatchObject({ ok: false, cooldown: true });
    expect(robotsDisallowsPath("User-agent: *\nDisallow: /profiles/\nAllow: /profiles/public/", "/profiles/public/alice")).toBe(false);
    expect(robotsDisallowsPath("User-agent: Googlebot\nDisallow: /profiles/", "/profiles/alice")).toBe(true);
  });

  it("does not merge wildcard rules into a specific Googlebot group", () => {
    expect(robotsDisallowsPath(
      "User-agent: *\nAllow: /private/page\nUser-agent: Googlebot\nDisallow: /",
      "/private/page"
    )).toBe(true);
  });
});

function evidence(overrides: Partial<LearningPublicLinkEvidence> = {}): LearningPublicLinkEvidence {
  return {
    placedUrl: "https://placed.example/profile/alice",
    finalUrl: "https://placed.example/profile/alice",
    targetUrl: "https://target.example/",
    expectedAnchor: "Target anchor",
    httpStatus: 200,
    contentType: "text/html; charset=utf-8",
    xRobotsTag: "index,follow",
    metaRobots: ["index,follow"],
    canonicalUrl: "https://placed.example/profile/alice",
    links: [{ href: "https://target.example/", text: "Target anchor" }],
    robots: { status: 404, text: "" },
    ...overrides
  };
}
