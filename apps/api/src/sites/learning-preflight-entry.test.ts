import { describe, expect, it } from "vitest";
import {
  deriveCommunityRegistrationEntryUrls,
  resolvePreflightEntryUrls,
  shouldContinuePreflightFallback
} from "./learning-preflight-entry";

describe("resolvePreflightEntryUrls", () => {
  it("keeps the historical route, candidate URL, origin, and one stored registration link in the bounded window", () => {
    expect(resolvePreflightEntryUrls({
      registrationMap: {
        registrationUrl: "https://www.site.example/old-register#form",
        discoveredEntryLinks: [
          { url: "https://site.example/articles/1", evidence: "linkbuilding_workbook_public_example" },
          { url: "https://site.example/signup", label: "Create account", evidence: "registration link" },
          { url: "https://site.example/join", label: "Join" }
        ]
      }
    }, "https://site.example/community/page")).toEqual([
      "https://www.site.example/old-register",
      "https://site.example/community/page",
      "https://site.example/",
      "https://site.example/signup"
    ]);
  });

  it("deduplicates routes and caps the result at four entries", () => {
    expect(resolvePreflightEntryUrls({
      registrationMap: {
        registrationUrl: "https://site.example/",
        discoveredEntryLinks: [{ url: "https://site.example/register", label: "Register" }]
      }
    }, "https://site.example/", 99)).toEqual([
      "https://site.example/",
      "https://site.example/register"
    ]);
  });

  it("removes only stale PHPBB and SMF session tokens from registration entry URLs", () => {
    expect(resolvePreflightEntryUrls({
      registrationMap: {
        registrationUrl: "https://forum.example/community/ucp.php?mode=register&sid=stale-session&language=ru"
      }
    }, "https://forum.example/")).toContain(
      "https://forum.example/community/ucp.php?mode=register&language=ru"
    );
    expect(resolvePreflightEntryUrls({
      registrationMap: {
        registrationUrl: "https://forum.example/boards/index.php?action=signup;PHPSESSID=stale-session"
      }
    }, "https://forum.example/")).toContain(
      "https://forum.example/boards/index.php?action=signup"
    );
  });

  it("rejects cross-host, credentialed, authentication, OAuth, and destructive routes", () => {
    expect(resolvePreflightEntryUrls({
      registrationMap: {
        registrationUrl: "https://evil.example/register",
        discoveredEntryLinks: [
          { url: "https://user:pass@site.example/register", label: "Register" },
          { url: "https://site.example/oauth2/authorize?signup=1", label: "Register" },
          { url: "https://site.example/account/delete?register=1", label: "Register" },
          { url: "https://site.example/logout?next=register", label: "Register" }
        ]
      }
    }, "https://site.example/login")).toEqual([
      "https://site.example/"
    ]);
  });

  it("allows only the exact candidate hostname or its www variant", () => {
    expect(resolvePreflightEntryUrls({
      registrationMap: {
        registrationUrl: "https://www.site.example/register",
        discoveredEntryLinks: [{ url: "https://accounts.site.example/signup", label: "Sign up" }]
      }
    }, "https://site.example/path")).toEqual([
      "https://www.site.example/register",
      "https://site.example/path",
      "https://site.example/"
    ]);
  });

  it("returns no routes for a non-web or credentialed candidate URL", () => {
    expect(resolvePreflightEntryUrls({}, "javascript:alert(1)")).toEqual([]);
    expect(resolvePreflightEntryUrls({}, "https://user:pass@site.example/")).toEqual([]);
  });

  it.each([
    ["phpbb3", "https://forum.example/forum/memberlist.php?mode=viewprofile&u=42", "https://forum.example/forum/ucp.php?mode=register"],
    ["phpbb2", "https://forum.example/profile.php?mode=viewprofile&u=42", "https://forum.example/profile.php?mode=register"],
    ["discuz", "https://forum.example/home.php?mod=space&uid=42", "https://forum.example/member.php?mod=register"],
    ["vbulletin", "https://forum.example/member.php?u=42", "https://forum.example/register.php"],
    ["mybb", "https://forum.example/member.php?action=profile&uid=42", "https://forum.example/member.php?action=register"],
    ["smf", "https://forum.example/index.php?action=profile;u=42", "https://forum.example/index.php?action=register"],
    ["xenforo", "https://forum.example/members/alice.42/", "https://forum.example/register/"],
    ["discourse", "https://forum.example/u/alice/summary", "https://forum.example/signup"],
    ["buddypress", "https://forum.example/members/alice/profile/", "https://forum.example/register/"]
  ])("derives one exact %s registration route from workbook profile evidence", (_family, example, expected) => {
    expect(deriveCommunityRegistrationEntryUrls({
      workbookEvidence: { publicUrlExamples: [example] }
    }, "https://forum.example/community")).toEqual([expected]);
  });

  it.each([
    ["xenforo", "https://forum.example/community/members/alice.42/", "https://forum.example/community/register/"],
    ["discourse", "https://forum.example/discuss/u/alice/summary", "https://forum.example/discuss/signup"],
    ["buddypress", "https://forum.example/network/members/alice/profile/", "https://forum.example/network/register/"]
  ])("preserves a nested application prefix for %s", (_family, example, expected) => {
    expect(deriveCommunityRegistrationEntryUrls({
      workbookEvidence: { publicUrlExamples: [example] }
    }, "https://forum.example/community")).toEqual([expected]);
  });

  it("never lets stored or derived routes displace the homepage probe", () => {
    expect(resolvePreflightEntryUrls({
      registrationMap: {
        registrationUrl: "https://forum.example/old-register",
        discoveredEntryLinks: [{ url: "https://forum.example/join", label: "Join" }]
      },
      workbookEvidence: {
        publicUrlExamples: ["https://forum.example/forum/memberlist.php?mode=viewprofile&u=42"]
      }
    }, "https://forum.example/community/page")).toEqual([
      "https://forum.example/old-register",
      "https://forum.example/community/page",
      "https://forum.example/",
      "https://forum.example/join"
    ]);
  });

  it("ignores generic member paths, cross-host examples, and destructive/auth routes", () => {
    expect(deriveCommunityRegistrationEntryUrls({
      workbookEvidence: {
        publicUrlExamples: [
          "https://forum.example/members/alice",
          "https://other.example/u/alice/summary",
          "https://forum.example/account/delete"
        ]
      }
    }, "https://forum.example/")).toEqual([]);
  });

  it("requires an exact public user id for phpBB, Discuz, and SMF profile evidence", () => {
    expect(deriveCommunityRegistrationEntryUrls({
      workbookEvidence: { publicUrlExamples: ["https://forum.example/memberlist.php?mode=viewprofile"] }
    }, "https://forum.example/")).toEqual([]);

    expect(deriveCommunityRegistrationEntryUrls({
      workbookEvidence: { publicUrlExamples: ["https://forum.example/home.php?mod=space"] }
    }, "https://forum.example/")).toEqual([]);

    expect(deriveCommunityRegistrationEntryUrls({
      workbookEvidence: { publicUrlExamples: ["https://forum.example/index.php?action=profile"] }
    }, "https://forum.example/")).toEqual([]);
  });

  it("places a derived exact registration route inside the bounded preflight window", () => {
    expect(resolvePreflightEntryUrls({
      workbookEvidence: { publicUrlExamples: ["https://forum.example/forum/memberlist.php?mode=viewprofile&u=42"] }
    }, "https://forum.example/community/page")).toEqual([
      "https://forum.example/community/page",
      "https://forum.example/",
      "https://forum.example/forum/ucp.php?mode=register"
    ]);
  });
});

describe("shouldContinuePreflightFallback", () => {
  it("continues after a stale route or an ordinary page without a current form", () => {
    expect(shouldContinuePreflightFallback({ httpStatus: 404 })).toBe(true);
    expect(shouldContinuePreflightFallback({ httpStatus: 200, capabilities: {} })).toBe(true);
  });

  it("stops after finding a registration or direct-submission form", () => {
    expect(shouldContinuePreflightFallback({ capabilities: { registrationFormDetected: true } })).toBe(false);
    expect(shouldContinuePreflightFallback({ registrationMap: { mode: "direct_submission" } })).toBe(false);
  });

  it("stops on CAPTCHA, bot protection, closed posting, and stop-or-slow-down responses", () => {
    expect(shouldContinuePreflightFallback({ capabilities: { captchaDetected: true } })).toBe(false);
    expect(shouldContinuePreflightFallback({ capabilities: { botChallengeDetected: true } })).toBe(false);
    expect(shouldContinuePreflightFallback({ capabilities: { publicPostingUnavailableDetected: true } })).toBe(false);
    for (const httpStatus of [401, 403, 429, 451, 503]) {
      expect(shouldContinuePreflightFallback({ httpStatus })).toBe(false);
    }
  });
});
