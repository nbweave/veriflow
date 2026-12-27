import { describe, expect, it } from "vitest";
import {
  resolveRegistrationRouteEvidenceMerge,
  sanitizeAnalysisRouteStateForPersistence,
  sanitizeRegistrationMapRouteStateForPersistence
} from "./registration-route-evidence";

const exactRoute = "https://www.example.com/forum/ucp.php?mode=register";
const checkedAt = "2026-07-22T10:00:00.000Z";

describe("registration route evidence merge", () => {
  it("preserves an exact workbook route when a terminal fallback only sees the homepage", () => {
    const decision = decide(importedAnalysis(), blockedFallback("https://www.example.com/"), "terminal_blocked");
    expect(decision).toMatchObject({
      acceptedFresh: false,
      registrationUrl: exactRoute,
      registrationRouteEvidence: { version: 1, url: exactRoute, source: "workbook_import", actionOrigin: null }
    });
  });

  it("restores a workbook route when the generic map is root but the exact imported entry route remains", () => {
    const existing = importedAnalysis();
    existing.registrationMap.registrationUrl = "https://www.example.com/";
    expect(decide(existing, blockedFallback("https://www.example.com/"), "terminal_blocked").registrationUrl).toBe(exactRoute);
  });

  it("allows a newly observed exact-origin POST registration form to replace the workbook route", () => {
    const replacement = "https://www.example.com/forum/member.php?action=register";
    expect(decide(importedAnalysis(), provenForm(replacement, "/forum/member.php?action=register"))).toMatchObject({
      acceptedFresh: true,
      registrationUrl: replacement,
      registrationRouteEvidence: {
        version: 1,
        url: replacement,
        source: "live_form",
        observedAt: checkedAt,
        actionOrigin: "https://www.example.com"
      }
    });
  });

  it.each([
    ["cross-site registration page", provenForm("https://evil.example/register", "https://evil.example/register")],
    ["apex instead of www origin", provenForm("https://example.com/register", "/register")],
    ["sibling tenant registration page", provenForm("https://tenant.example.com/register", "/register")],
    ["cross-origin form action", provenForm("https://www.example.com/join", "https://tenant.example.com/register")],
    ["scheme-downgrade form action", provenForm("https://www.example.com/join", "http://www.example.com/join")],
    ["non-default-port form action", provenForm("https://www.example.com/join", "https://www.example.com:8443/join")],
    ["non-default port", provenForm("https://www.example.com:8443/join", "/join")],
    ["HTTPS downgrade", provenForm("http://www.example.com/join", "/join")],
    ["credentialed registration URL", provenForm("https://user:secret@www.example.com/join", "/join")],
    ["credentialed form action", provenForm("https://www.example.com/join", "https://user:secret@www.example.com/join")],
    ["invalid registration URL", provenForm("not a URL", "/join")],
    ["session-bearing form action", provenForm("https://www.example.com/join", "/join?sid=secret")],
    ["CSRF-bearing form action", provenForm("https://www.example.com/join", "/join?csrf_token=secret")],
    ["token-bearing form action", provenForm("https://www.example.com/join", "/join?access_token=secret")],
    ["nonce-bearing form action", provenForm("https://www.example.com/join", "/join?wp_nonce=secret")]
  ])("rejects %s", (_label, fresh) => {
    expect(decide(importedAnalysis(), fresh).registrationUrl).toBe(exactRoute);
  });

  it.each([
    ["terminal probe", { probeStatus: "terminal_blocked" }, {}],
    ["bot challenge", {}, { capabilities: { registrationFormDetected: true, botChallengeDetected: true } }],
    ["manual review", {}, { manualReviewRequired: true }],
    ["registration blocker", {}, { registrationMap: { blockers: [{ type: "captcha" }] } }]
  ])("does not override durable evidence for %s", (_label, disposition, override) => {
    const fresh = mergeFresh(provenForm("https://www.example.com/join", "/join"), override);
    expect(resolveRegistrationRouteEvidenceMerge(
      importedAnalysis(),
      fresh,
      { checkedAt, ...disposition },
      exactRoute
    ).registrationUrl).toBe(exactRoute);
  });

  it("removes ephemeral state from durable routes and never stores it in provenance", () => {
    const routeWithSecrets = `${exactRoute}&sid=stale&csrf_token=secret&nonce=one&access_token=two#fragment`;
    const existing = importedAnalysis(routeWithSecrets);
    const decision = decide(existing, blockedFallback("https://www.example.com/"), "terminal_blocked");
    expect(decision.registrationUrl).toBe(exactRoute);
    expect(JSON.stringify(decision.registrationRouteEvidence)).not.toMatch(/stale|secret|nonce=|access_token|fragment/);
  });

  it("scrubs sensitive form-action evidence before registration-map persistence", () => {
    const registrationMap = provenForm("https://www.example.com/join?sid=page-secret", "/join?csrf_token=action-secret").registrationMap as any;
    registrationMap.instructions = [
      { step: 1, action: "goto", target: "https://www.example.com/join?session_id=instruction-secret#instruction-fragment" },
      { step: 2, action: "fill", target: "input[name='email']", value: "{{email}}" },
      { step: 3, action: "click", target: "button[type='submit']" },
      { step: 4, action: "fill", target: "//input[@name='username']", value: "{{username}}" }
    ];
    registrationMap.requiredCheckboxes = [{
      selector: "#terms",
      evidence: ["form action=/join?nonce=checkbox-secret#checkbox-fragment"]
    }];
    registrationMap.discoveredEntryLinks = [{
      url: "https://www.example.com/join?token=link-secret#link-fragment",
      evidence: "observed https://www.example.com/join?csrf=link-evidence-secret#evidence-fragment"
    }];
    registrationMap.extendedRegistration = {
      evidence: ["form action=/join?PHPSESSID=nested-secret#nested-fragment"]
    };
    const sanitized = sanitizeRegistrationMapRouteStateForPersistence(registrationMap) as any;
    expect(sanitized.registrationUrl).toBe("https://www.example.com/join");
    expect(sanitized.instructions[0].target).toBe("https://www.example.com/join");
    expect(sanitized.instructions[1].target).toBe("input[name='email']");
    expect(sanitized.instructions[2].target).toBe("button[type='submit']");
    expect(sanitized.instructions[3].target).toBe("//input[@name='username']");
    expect(sanitized.discoveredEntryLinks[0].url).toBe("https://www.example.com/join");
    expect(JSON.stringify(sanitized)).not.toMatch(/secret|fragment|csrf|nonce|session|token|sid=/i);
  });

  it("scrubs a top-level fetched URL before analysis persistence", () => {
    const sanitized = sanitizeAnalysisRouteStateForPersistence({
      fetchedUrl: "https://www.example.com/join?sid=fetched-secret#fetched-fragment",
      learningPreflight: {
        fetchedUrl: "https://www.example.com/join?session_id=probe-secret#probe-fragment",
        entryUrlsTried: ["https://www.example.com/join?csrf=entry-secret#entry-fragment"]
      },
      browserAnalysis: { finalUrl: "https://www.example.com/join?token=browser-secret#browser-fragment" },
      stages: [{ url: "https://www.example.com/join?nonce=stage-secret#stage-fragment" }],
      registrationMap: { registrationUrl: exactRoute }
    });
    expect(sanitized).toMatchObject({
      fetchedUrl: "https://www.example.com/join",
      learningPreflight: {
        fetchedUrl: "https://www.example.com/join",
        entryUrlsTried: ["https://www.example.com/join"]
      },
      browserAnalysis: { finalUrl: "https://www.example.com/join" },
      stages: [{ url: "https://www.example.com/join" }]
    });
    expect(JSON.stringify(sanitized)).not.toMatch(/secret|fragment|csrf|nonce|session|token|sid=/i);
  });

  it("keeps durable live provenance across repeated blocked results", () => {
    const first = decide(importedAnalysis(), provenForm("https://www.example.com/join", "/join"));
    const persisted = analysisFromDecision(first);
    const second = decide(persisted, blockedFallback("https://www.example.com/"), "terminal_blocked");
    const third = decide(analysisFromDecision(second), blockedFallback("https://tenant.example.com/"), "terminal_blocked");
    expect(second).toMatchObject({
      acceptedFresh: false,
      registrationUrl: first.registrationUrl,
      registrationRouteEvidence: first.registrationRouteEvidence
    });
    expect(third).toMatchObject({
      acceptedFresh: false,
      registrationUrl: first.registrationUrl,
      registrationRouteEvidence: first.registrationRouteEvidence
    });
  });

  it("does not persist an invalid first-discovery route when no durable route exists", () => {
    expect(resolveRegistrationRouteEvidenceMerge(
      {},
      provenForm("https://user:secret@evil.example/join", "/join"),
      { checkedAt }
    )).toEqual({ registrationUrl: null, registrationRouteEvidence: null, acceptedFresh: false });
  });
});

function decide(existing: unknown, fresh: unknown, probeStatus = "viable") {
  return resolveRegistrationRouteEvidenceMerge(existing, fresh, { probeStatus, checkedAt }, exactRoute);
}

function importedAnalysis(route = exactRoute) {
  return {
    source: "url_fallback",
    workbookInstructionEvidence: { registrationUrls: [route] },
    registrationMap: {
      mode: "registration",
      entryUrl: route,
      registrationUrl: route,
      source: "url_fallback",
      fields: {}
    }
  };
}

function provenForm(registrationUrl: string, action: string) {
  return {
    source: "html_fetch",
    fetchedUrl: registrationUrl,
    httpStatus: 200,
    capabilities: { registrationFormDetected: true },
    registrationMap: {
      mode: "registration",
      registrationUrl,
      source: "html_fetch",
      fields: { email: { selector: "input[name='email']", source: "detected" } },
      blockers: [],
      submit: {
        selector: "form#register button[type='submit']",
        evidence: ["form method=post", `form action=${action}`]
      }
    }
  };
}

function blockedFallback(registrationUrl: string) {
  return {
    source: "html_fetch",
    fetchedUrl: registrationUrl,
    httpStatus: 200,
    manualReviewRequired: true,
    capabilities: { registrationFormDetected: false, botChallengeDetected: true },
    registrationMap: {
      mode: "registration",
      registrationUrl,
      fields: {},
      blockers: [{ type: "bot_challenge", severity: "manual_review" }]
    }
  };
}

function mergeFresh(base: ReturnType<typeof provenForm>, override: Record<string, unknown>) {
  return {
    ...base,
    ...override,
    capabilities: { ...base.capabilities, ...(override.capabilities as Record<string, unknown> | undefined) },
    registrationMap: { ...base.registrationMap, ...(override.registrationMap as Record<string, unknown> | undefined) }
  };
}

function analysisFromDecision(decision: ReturnType<typeof decide>) {
  return {
    source: "url_fallback",
    registrationMap: {
      mode: "registration",
      entryUrl: exactRoute,
      registrationUrl: decision.registrationUrl,
      registrationRouteEvidence: decision.registrationRouteEvidence,
      fields: {}
    }
  };
}
