import { describe, expect, it } from "vitest";
import { resolveAuthenticatedPlacementCanary } from "./authenticated-placement-canary";
import {
  classifyAuthenticatedCanaryInventoryCandidate,
  findCaptchaCostActions,
  type AuthenticatedCanaryInventoryCandidate
} from "./authenticated-canary-inventory";

describe("authenticated canary inventory", () => {
  it("classifies an exact profile canary with a reusable account as ready without paid CAPTCHA", () => {
    const entry = classifyAuthenticatedCanaryInventoryCandidate(candidate(profileAnalysis()), true);

    expect(entry).toMatchObject({
      classification: "ready_no_paid_captcha",
      canaryMode: "profile",
      reasons: [],
      schemaIssues: [],
      captchaCostActions: [],
      hasReusableRegistrationAccount: true
    });
  });

  it("uses the production priority and selects WoWonder before an exact profile map", () => {
    const analysis = profileAnalysis() as Record<string, unknown>;
    analysis.authenticatedMapping = {
      status: "mapped",
      evidence: {
        url: "https://social.example/",
        fields: [{ tag: "textarea", name: "postText", selector: "textarea[name='postText']" }],
        contracts: {
          woWonderFeed: {
            formSelector: "#publisher-box-focus",
            textareaSelector: "textarea[name='postText']",
            submitSelector: "button#publisher-button",
            submitLabel: "Share",
            submitType: "button"
          }
        }
      }
    };

    expect(resolveAuthenticatedPlacementCanary({
      analysis,
      draftSchema: null,
      siteUrl: "https://social.example/"
    })?.canaryMode).toBe("wowonder_feed");
  });

  it("blocks candidates without an account and terminal site states", () => {
    const withoutAccount = classifyAuthenticatedCanaryInventoryCandidate(candidate(profileAnalysis()), false);
    const blockedSite = classifyAuthenticatedCanaryInventoryCandidate({
      ...candidate(profileAnalysis()),
      site: { ...candidate(profileAnalysis()).site!, status: "archived" }
    }, true);

    expect(withoutAccount.classification).toBe("blocked");
    expect(withoutAccount.reasons).toContain("reusable_registration_account_missing");
    expect(blockedSite.classification).toBe("blocked");
    expect(blockedSite.reasons).toContain("site_status_blocks_activation:archived");
  });

  it.each(["manual_review", "placement_only"])("allows explicit recovery from site status %s", (status) => {
    const input = candidate(profileAnalysis());
    input.site = { ...input.site!, status, publicLinkClass: null };
    expect(classifyAuthenticatedCanaryInventoryCandidate(input, true).classification).toBe("ready_no_paid_captcha");
  });

  it.each(["public_nofollow", "non_indexable"])("counts a verified non-strict profile surface as already usable: %s", (publicLinkClass) => {
    const input = candidate(profileAnalysis());
    input.site = { ...input.site!, status: "placement_only", publicLinkClass };
    expect(classifyAuthenticatedCanaryInventoryCandidate(input, true)).toMatchObject({
      classification: "already_usable",
      reasons: ["site_already_usable"]
    });
  });

  it("does not repeat a profile surface that only renders the target to an authenticated account", () => {
    const input = candidate(profileAnalysis());
    input.site = {
      ...input.site!,
      status: "manual_review",
      publicLinkClass: null,
      scenarios: [{
        schema: { authenticatedPlacementCanaryMode: "profile" },
        lastSmokeJobId: "job-private-profile",
        lastSmokeStatus: "failed",
        lastSmokeMessage: "Placed URL does not publicly render the target link"
      }],
      errors: [{ jobId: "job-private-profile", diagnosticClass: "public_target_link_missing" }]
    };
    input.scenario = null;

    expect(classifyAuthenticatedCanaryInventoryCandidate(input, true)).toMatchObject({
      classification: "blocked",
      reasons: ["known_authenticated_surface_not_public"]
    });
  });

  it("allows an independently mapped content surface after a private profile result", () => {
    const input = readBlogCandidate();
    input.site = {
      ...input.site!,
      status: "manual_review",
      publicLinkClass: null,
      scenarios: [{
        schema: { authenticatedPlacementCanaryMode: "profile" },
        lastSmokeJobId: "job-private-profile",
        lastSmokeStatus: "failed",
        lastSmokeMessage: "Placed URL does not publicly render the target link"
      }],
      errors: [{ jobId: "job-private-profile", diagnosticClass: "public_target_link_missing" }]
    };
    input.scenario = null;

    expect(classifyAuthenticatedCanaryInventoryCandidate(input, true)).toMatchObject({
      classification: "ready_no_paid_captcha",
      canaryMode: "read_blog_content",
      reasons: []
    });
  });

  it("does not apply private-surface evidence from an unrelated job", () => {
    const input = candidate(profileAnalysis());
    input.site = {
      ...input.site!,
      status: "manual_review",
      publicLinkClass: null,
      scenarios: [{
        schema: { authenticatedPlacementCanaryMode: "profile" },
        lastSmokeJobId: "job-current-profile",
        lastSmokeStatus: "failed",
        lastSmokeMessage: "runtime timeout"
      }],
      errors: [{ jobId: "job-other-profile", diagnosticClass: "public_target_link_missing" }]
    };
    input.scenario = null;

    expect(classifyAuthenticatedCanaryInventoryCandidate(input, true).classification).toBe("ready_no_paid_captcha");
  });

  it.each([
    { status: "succeeded", message: "Placed URL does not publicly render the target link" },
    { status: "failed", message: "Placed URL might not publicly render the target link" }
  ])("requires an exact failed private-surface message: $status", ({ status, message }) => {
    const input = candidate(profileAnalysis());
    input.scenario = {
      schema: { authenticatedPlacementCanaryMode: "profile" },
      lastSmokeJobId: "job-profile",
      lastSmokeStatus: status,
      lastSmokeMessage: message
    };
    expect(classifyAuthenticatedCanaryInventoryCandidate(input, true).classification).toBe("ready_no_paid_captcha");
  });

  it("counts a repeated read-blog canary as already usable when the public evidence came from that exact surface", () => {
    const input = readBlogCandidate();
    input.site = {
      ...input.site!,
      status: "placement_only",
      publicLinkClass: "public_nofollow",
      publicLinkSourceJobId: "job-read-blog"
    };
    input.scenario = {
      schema: { authenticatedPlacementCanaryMode: "read_blog_content" },
      lastSmokeJobId: "job-read-blog",
      lastSmokeStatus: "succeeded"
    };

    expect(classifyAuthenticatedCanaryInventoryCandidate(input, true)).toMatchObject({
      classification: "already_usable",
      canaryMode: "read_blog_content",
      reasons: ["site_already_usable"]
    });
  });

  it("allows a mapped read-blog canary after a non-strict profile result", () => {
    const input = readBlogCandidate();
    input.site = {
      ...input.site!,
      status: "placement_only",
      publicLinkClass: "public_nofollow",
      publicLinkSourceJobId: "job-profile"
    };
    input.scenario = {
      schema: { authenticatedPlacementCanaryMode: "profile" },
      lastSmokeJobId: "job-profile",
      lastSmokeStatus: "succeeded"
    };

    expect(classifyAuthenticatedCanaryInventoryCandidate(input, true)).toMatchObject({
      classification: "ready_no_paid_captcha",
      canaryMode: "read_blog_content",
      reasons: []
    });
  });

  it("infers a legacy executed read-blog scenario and counts it as already usable", () => {
    const input = readBlogCandidate();
    input.site = {
      ...input.site!,
      status: "placement_only",
      publicLinkClass: "public_nofollow",
      publicLinkSourceJobId: "job-legacy-read-blog"
    };
    input.scenario = {
      schema: {
        steps: [
          { action: "fillTinyMceEditor" },
          { action: "fillMappedReadBlogTags" },
          { action: "uploadNeutralReadBlogThumbnail" }
        ]
      },
      lastSmokeJobId: "job-legacy-read-blog",
      lastSmokeStatus: "succeeded"
    };

    expect(classifyAuthenticatedCanaryInventoryCandidate(input, true).classification).toBe("already_usable");
  });

  it("accepts the real public nofollow read-blog result even when the site still points at an older profile evidence job", () => {
    const input = readBlogCandidate();
    input.site = {
      ...input.site!,
      status: "placement_only",
      publicLinkClass: "public_nofollow",
      publicLinkSourceJobId: "older-profile-job"
    };
    input.scenario = {
      schema: {
        steps: [
          { action: "fillTinyMceEditor" },
          { action: "fillMappedReadBlogTags" },
          { action: "uploadNeutralReadBlogThumbnail" }
        ]
      },
      lastSmokeJobId: "current-read-blog-job",
      lastSmokeStatus: "failed",
      lastSmokeMessage: "Placed URL publicly renders the target link with nofollow/ugc/sponsored rel"
    };

    expect(classifyAuthenticatedCanaryInventoryCandidate(input, true)).toMatchObject({
      classification: "already_usable",
      canaryMode: "read_blog_content",
      reasons: ["site_already_usable"]
    });
  });

  it("accepts a stale sibling candidate using structured site-level non-indexable evidence", () => {
    const input = readBlogCandidate();
    input.site = {
      ...input.site!,
      status: "placement_only",
      publicLinkClass: "public_nofollow",
      publicLinkSourceJobId: "older-profile-job",
      scenarios: [{
        schema: { authenticatedPlacementCanaryMode: "read_blog_content" },
        lastSmokeJobId: "delayed-job",
        lastSmokeStatus: "succeeded",
        lastSmokeMessage: "Delayed verification canonical is not self-referential"
      }],
      placements: [{ jobId: "delayed-job", publicLinkClass: "non_indexable" }]
    };
    input.scenario = null;

    expect(classifyAuthenticatedCanaryInventoryCandidate(input, true).classification).toBe("already_usable");
  });

  it("separates an otherwise-ready canary that would spend CAPTCHA balance", () => {
    const input = candidate({
      registrationProbe: {
        status: "registered",
        profileUrl: "https://social.example/",
        assignedUsername: "verified-user",
        evidence: { url: "https://social.example/" }
      },
      authenticatedMapping: {
        status: "mapped",
        evidence: {
          url: "https://social.example/create-blog",
          fields: [
            { tag: "input", name: "blog_title", selector: "#blog_title" },
            { tag: "textarea", name: "blog_description", selector: "#new-blog-desc" },
            { tag: "iframe", name: "", selector: "#blog_ifr" },
            {
              tag: "select",
              name: "blog_category",
              selector: "#blog_category",
              options: [
                { value: "0", label: "Category", disabled: false, selected: true },
                { value: "1", label: "Other", disabled: false, selected: false }
              ]
            },
            { tag: "input", type: "file", name: "thumbnail", selector: "#thumbnail", accept: "image/*" }
          ],
          navigation: [{ text: "Publish", selector: "button[type='submit']" }],
          captchaChallenges: [{
            kind: "recaptcha_v2",
            siteKeySelector: ".g-recaptcha",
            responseSelector: "textarea[name='g-recaptcha-response']"
          }]
        }
      }
    });
    input.draftSchema = {
      placementRecipe: {
        placementType: "content",
        fingerprint: "read_blog_family:content",
        contentSubmitUrls: ["/create-blog"],
        publicUrlExamples: ["https://social.example/read-blog/1_example.html"]
      }
    };

    const entry = classifyAuthenticatedCanaryInventoryCandidate(input, true);

    expect(entry.classification).toBe("captcha_cost_required");
    expect(entry.canaryMode).toBe("read_blog_content");
    expect(entry.captchaCostActions).toEqual(["steps[12].solveCaptcha"]);
  });

  it("separates already-active usable sites from potential increment", () => {
    const input = candidate(profileAnalysis());
    input.site = { ...input.site!, status: "active", publicLinkClass: "strict_dofollow" };

    const entry = classifyAuthenticatedCanaryInventoryCandidate(input, true);

    expect(entry.classification).toBe("already_usable");
    expect(entry.reasons).toEqual(["site_already_usable"]);
  });

  it("detects every supported paid CAPTCHA action but ignores stop-only guards", () => {
    expect(findCaptchaCostActions({
      kind: "playwright_steps",
      steps: [
        { action: "manualReviewIfSelector", selector: ".captcha", message: "stop", errorType: "captcha" },
        { action: "solveCaptcha", kind: "turnstile" },
        { action: "solveExtendedCaptcha", kind: "datadome" },
        { action: "solveTurnstile" },
        { action: "solveImageCaptcha" },
        { action: "authenticateWithAssignedCredentials", allowLoginCaptcha: true },
        { action: "verifyFreshAuthenticatedSession", allowLoginCaptcha: true },
        { action: "completeWoWonderPasswordRecovery", captchaProvider: "capmonster" }
      ]
    })).toEqual([
      "steps[1].solveCaptcha",
      "steps[2].solveExtendedCaptcha",
      "steps[3].solveTurnstile",
      "steps[4].solveImageCaptcha",
      "steps[5].authenticateWithAssignedCredentials:allowLoginCaptcha",
      "steps[6].verifyFreshAuthenticatedSession:allowLoginCaptcha",
      "steps[7].completeWoWonderPasswordRecovery:captchaProvider"
    ]);
  });
});

function candidate(analysis: unknown): AuthenticatedCanaryInventoryCandidate {
  return {
    id: "candidate-profile",
    domain: "social.example",
    analysis,
    draftSchema: null,
    queuedTests: 0,
    site: {
      url: "https://social.example/",
      status: "candidate",
      requiresCaptcha: false,
      publicLinkClass: null
    }
  };
}

function profileAnalysis() {
  return {
    registrationProbe: {
      status: "registered",
      profileUrl: "https://social.example/",
      assignedUsername: "verified-user",
      evidence: {
        navigation: [
          { href: "https://social.example/verified-user", text: "Profile", selector: "a.profile" }
        ]
      }
    },
    authenticatedPlacementMap: {
      status: "selectors_observed",
      profileUrl: "https://social.example/setting/profile-setting",
      fields: {
        description: { selector: "#about", source: "authenticated_evidence" },
        link: { selector: "#website", source: "authenticated_evidence" }
      },
      controls: {
        submit: { selector: "button[type='submit']", source: "authenticated_evidence" }
      }
    }
  };
}

function readBlogCandidate(): AuthenticatedCanaryInventoryCandidate {
  const input = candidate({
    registrationProbe: {
      status: "registered",
      profileUrl: "https://social.example/verified-user",
      assignedUsername: "verified-user",
      evidence: { url: "https://social.example/verified-user" }
    },
    authenticatedMapping: {
      status: "mapped",
      evidence: {
        url: "https://social.example/create-blog",
        fields: [
          { tag: "input", name: "blog_title", selector: "#blog_title" },
          { tag: "textarea", name: "blog_description", selector: "#new-blog-desc" },
          { tag: "iframe", name: "", selector: "#blog_ifr" },
          {
            tag: "select",
            name: "blog_category",
            selector: "#blog_category",
            options: [
              { value: "0", label: "Category", disabled: false, selected: true },
              { value: "1", label: "Other", disabled: false, selected: false }
            ]
          },
          { tag: "input", type: "file", name: "thumbnail", selector: "#thumbnail", accept: "image/*" }
        ],
        navigation: [{ text: "Publish", selector: "button[type='submit']" }]
      }
    }
  });
  input.draftSchema = {
    placementRecipe: {
      placementType: "content",
      fingerprint: "read_blog_family:content",
      contentSubmitUrls: ["/create-blog"],
      publicUrlExamples: ["https://social.example/read-blog/1_example.html"]
    }
  };
  return input;
}
