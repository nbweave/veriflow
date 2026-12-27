import { describe, expect, it } from "vitest";
import { authenticatedMappingPageRejection, buildAuthenticatedPlacementMap } from "./authenticated-placement-map";

describe("authenticated placement map", () => {
  it("promotes only observed profile selectors from a registration-only probe", () => {
    const map = buildAuthenticatedPlacementMap({
      status: "registered",
      completedAt: "2026-07-13T12:00:00.000Z",
      profileUrl: "https://site.example/settings/profile",
      evidence: {
        url: "https://site.example/settings/profile",
        fields: [
          { selector: "#bio", name: "bio", label: "About me", placeholder: "", type: "textarea" },
          { selector: "#website", name: "website", label: "Website", placeholder: "", type: "url" },
          { selector: "#search", name: "q", label: "Search", placeholder: "", type: "search" }
        ],
        navigation: [
          { selector: "a[href='/settings']", text: "Settings", href: "https://site.example/settings" },
          { selector: "#save-profile", text: "Save changes" }
        ]
      }
    });

    expect(map).toMatchObject({
      status: "selectors_observed",
      profileUrl: "https://site.example/settings/profile",
      fields: {
        description: { selector: "#bio", source: "authenticated_evidence" },
        link: { selector: "#website", source: "authenticated_evidence" }
      },
      controls: {
        submit: { selector: "#save-profile", text: "Save changes", source: "authenticated_evidence" }
      },
      safety: "no_target_write_or_publication"
    });
    expect(map?.navigation).toEqual([
      { selector: "a[href='/settings']", text: "Settings", href: "https://site.example/settings" },
      { selector: "#save-profile", text: "Save changes" }
    ]);
  });

  it("does not create an authenticated map for a failed probe", () => {
    expect(buildAuthenticatedPlacementMap({ status: "failed", evidence: {} })).toBeUndefined();
  });

  it("accepts read-only evidence from an authenticated mapping probe", () => {
    const map = buildAuthenticatedPlacementMap({
      status: "mapped",
      profileUrl: "https://site.example/profile/edit",
      evidence: {
        fields: [{ selector: "#website", name: "website", label: "Website" }],
        navigation: []
      }
    });

    expect(map).toMatchObject({
      status: "selectors_observed",
      fields: { link: { selector: "#website", source: "authenticated_evidence" } }
    });
  });

  it("preserves observed own public profile hrefs from authenticated mapping evidence", () => {
    const map = buildAuthenticatedPlacementMap({
      status: "mapped",
      profileUrl: "https://site.example/settings/profile",
      evidence: {
        fields: [
          { selector: "#bio", name: "bio", label: "Bio" },
          { selector: "#website", name: "website", label: "Website" }
        ],
        navigation: [
          { selector: "a[data-testid='view-profile-link']", text: "View profile", href: "https://site.example/u/fixtureuser" },
          { selector: "button[type='submit']", text: "Save profile" }
        ]
      }
    });

    expect(map).toMatchObject({
      status: "selectors_observed",
      profileUrl: "https://site.example/settings/profile",
      navigation: [
        { selector: "a[data-testid='view-profile-link']", text: "View profile", href: "https://site.example/u/fixtureuser" },
        { selector: "button[type='submit']", text: "Save profile" }
      ]
    });
  });

  it("preserves CommentsA unlabeled owner profile href and ignores cookie-consent save controls", () => {
    const map = buildAuthenticatedPlacementMap({
      status: "mapped",
      profileUrl: "https://comments-fixture-a.example/home/settings/profile/",
      evidence: {
        fields: [
          { selector: "#settings-bio", name: "about", label: "Biography" },
          { selector: "#settings-website", name: "url", label: "Website" }
        ],
        navigation: [
          { selector: ".osano-cm-button--type_save", text: "Save" },
          { selector: ".nav__lnk", text: "", href: "https://comments-fixture-a.example/by/commentsacsppaipax/" },
          { selector: ".button-padding-wider", text: "Save" }
        ]
      }
    });

    expect(map).toMatchObject({
      status: "selectors_observed",
      fields: {
        description: { selector: "#settings-bio", source: "authenticated_evidence" },
        link: { selector: "#settings-website", source: "authenticated_evidence" }
      },
      controls: {
        submit: { selector: ".button-padding-wider", text: "Save", source: "authenticated_evidence" }
      },
      navigation: [
        { selector: ".osano-cm-button--type_save", text: "Save" },
        { selector: ".nav__lnk", text: undefined, href: "https://comments-fixture-a.example/by/commentsacsppaipax/" },
        { selector: ".button-padding-wider", text: "Save" }
      ]
    });
  });

  it.each([
    "https://site.example/login",
    "https://site.example/account/sign-in/",
    "https://site.example/register/company",
    "https://site.example/ucp.php?mode=login",
    "https://site.example/index.php?route=account/register"
  ])("rejects mapping evidence captured on an explicit authentication URL: %s", (profileUrl) => {
    const probe = {
      status: "mapped",
      profileUrl,
      evidence: {
        url: profileUrl,
        fields: [{ selector: "#website", name: "website", label: "Website" }],
        navigation: []
      }
    };

    expect(authenticatedMappingPageRejection(probe)).toContain("explicit login or registration page");
    expect(buildAuthenticatedPlacementMap(probe)).toBeUndefined();
  });

  it("rejects a titled login form even when the route itself is opaque", () => {
    expect(authenticatedMappingPageRejection({
      status: "mapped",
      profileUrl: "https://site.example/index.php",
      evidence: {
        title: "Sign in to your account",
        fields: [
          { selector: "#user", name: "username", type: "text" },
          { selector: "#pass", name: "password", type: "password" }
        ]
      }
    })).toContain("authentication form");
  });

  it("does not confuse an exact profile editor query with registration", () => {
    const probe = {
      status: "mapped",
      profileUrl: "https://forum.example/profile.php?mode=editprofile",
      evidence: {
        fields: [{ selector: "#website", name: "website", label: "Website" }],
        navigation: []
      }
    };

    expect(authenticatedMappingPageRejection(probe)).toBeNull();
    expect(buildAuthenticatedPlacementMap(probe)).toMatchObject({ status: "selectors_observed" });
  });

  it("preserves a narrow exact CareerPortalA activity contract for later read-only recovery", () => {
    expect(buildAuthenticatedPlacementMap({
      status: "mapped",
      profileUrl: "https://career-fixture-a.example/secure/activities",
      evidence: {
        fields: [{ tag: "textarea", name: "status", selector: "#status" }],
        navigation: [{ text: "post", selector: "#postStatusBtn" }]
      }
    })).toMatchObject({
      status: "navigation_only",
      contracts: {
        careerPortalAActivity: {
          profileUrl: "https://career-fixture-a.example/secure/activities",
          statusSelector: "#status",
          postSelector: "#postStatusBtn"
        }
      }
    });
  });

  it("maps localized phpBB2 interests and submit controls from exact evidence", () => {
    const map = buildAuthenticatedPlacementMap({
      status: "mapped",
      profileUrl: "https://forum.example/phpBB2/profile.php?mode=editprofile",
      evidence: {
        fields: [
          { selector: "input[name='interests']", name: "interests", type: "text" },
          { selector: "input[name='website']", name: "website", type: "text" }
        ],
        navigation: [
          { selector: "input[name='submit']", text: "Enviar" }
        ]
      }
    });

    expect(map).toMatchObject({
      fields: {
        description: { selector: "input[name='interests']", source: "authenticated_evidence" },
        link: { selector: "input[name='website']", source: "authenticated_evidence" }
      },
      controls: {
        submit: { selector: "input[name='submit']", text: "Enviar", source: "authenticated_evidence" }
      }
    });
  });

  it("maps Japanese profile labels and save controls from exact evidence", () => {
    const map = buildAuthenticatedPlacementMap({
      status: "mapped",
      profileUrl: "https://photos.example/mypage/profile/edit",
      evidence: {
        fields: [
          { selector: "textarea[name='introduction']", name: "introduction", label: "自己紹介", type: "textarea" },
          { selector: "input[name='blog']", name: "blog", label: "ブログ", type: "url" }
        ],
        navigation: [
          { selector: "button[name='save']", text: "保存する" }
        ]
      }
    });

    expect(map).toMatchObject({
      status: "selectors_observed",
      fields: {
        description: { selector: "textarea[name='introduction']", source: "authenticated_evidence" },
        link: { selector: "input[name='blog']", source: "authenticated_evidence" }
      },
      controls: {
        submit: { selector: "button[name='save']", text: "保存する", source: "authenticated_evidence" }
      }
    });
  });
});
