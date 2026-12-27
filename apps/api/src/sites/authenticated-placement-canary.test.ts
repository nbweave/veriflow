import { describe, expect, it } from "vitest";
import {
  buildAuthenticatedContentPlacementCanarySchema,
  buildAuthenticatedCommunityAProfileCanarySchema,
  buildAuthenticatedDleProfileCanarySchema,
  buildAuthenticatedCommentsAProfileCanarySchema,
  buildAuthenticatedCreativeAProfileCanarySchema,
  buildAuthenticatedMybbProfileCanarySchema,
  buildAuthenticatedPublicTextProfileCanarySchema,
  buildAuthenticatedMakerHubSocialProfileCanarySchema,
  buildAuthenticatedOssnContentCanarySchema,
  buildAuthenticatedPlacementCanarySchema,
  buildAuthenticatedSurfaceCandidateCanarySchema,
  buildAuthenticatedWoWonderFeedCanarySchema,
  buildAuthenticatedWriteFreelyContentCanarySchema,
  resolveAuthenticatedPlacementCanary
} from "./authenticated-placement-canary";
import { validateScenarioSchema } from "./site-scenario-schema";

describe("authenticated placement canary", () => {
  it.each(["/unusual-login", "/user-activation"])("blocks placement while registered evidence still points to %s", (path) => {
    expect(resolveAuthenticatedPlacementCanary({
      analysis: {
        registrationProbe: {
          status: "registered",
          profileUrl: `https://social.example${path}`,
          assignedUsername: "pending-owner",
          evidence: { url: `https://social.example${path}` }
        },
        authenticatedPlacementMap: {
          status: "selectors_observed",
          profileUrl: "https://social.example/setting/profile-setting",
          fields: {
            description: { source: "authenticated_evidence", selector: "#about" },
            link: { source: "authenticated_evidence", selector: "#website" }
          },
          controls: { submit: { source: "authenticated_evidence", selector: "button[type='submit']" } }
        }
      },
      draftSchema: null,
      siteUrl: "https://social.example/"
    })).toBeNull();
  });

  it("builds an exact SocialPortalA profile canary from authenticated evidence", () => {
    const schema = buildAuthenticatedPlacementCanarySchema({
      registrationProbe: {
        status: "registered",
        registrationAdapter: "socialportala_socialengine_optional_name_v2",
        profileUrl: "https://social-fixture-a.example/profile/assigned-owner",
        assignedUsername: "assigned-owner",
        evidence: {
          navigation: [
            { text: "View My Profile", href: "https://social-fixture-a.example/profile/assigned-owner" }
          ]
        }
      },
      authenticatedPlacementMap: {
        status: "selectors_observed",
        profileUrl: "https://social-fixture-a.example/members/edit/profile",
        fields: {
          description: { source: "authenticated_evidence", name: "1_1_13", selector: "#\\31 _1_13", label: "About Me" },
          link: { source: "authenticated_evidence", name: "1_1_8", selector: "#\\31 _1_8", label: "Website" }
        },
        controls: {
          submit: { source: "authenticated_evidence", selector: "#submit", text: "Save" }
        }
      }
    });

    expect(schema?.steps).toEqual(expect.arrayContaining([
      { action: "goto", url: "https://social-fixture-a.example/login" },
      { action: "goto", url: "https://social-fixture-a.example/members/edit/profile" },
      { action: "fill", selector: "#\\31 _1_13", value: "{{description}}" },
      { action: "fill", selector: "#\\31 _1_8", value: "{{targetUrl}}" },
      { action: "goto", url: "https://social-fixture-a.example/profile/assigned-owner" }
    ]));
    expect(validateScenarioSchema(schema!)).toEqual([]);
  });

  it("builds an exact CommentsA profile canary from settings selectors and observed owner profile URL", () => {
    const analysis = commentsaProfileAnalysis();
    const schema = buildAuthenticatedCommentsAProfileCanarySchema(analysis, "https://comments-fixture-a.example/");

    expect(schema?.steps).toEqual(expect.arrayContaining([
      { action: "goto", url: "https://comments-fixture-a.example/home/notifications/" },
      { action: "goto", url: "https://comments-fixture-a.example/home/settings/profile/" },
      { action: "fill", selector: "#settings-bio", value: "{{description}}" },
      { action: "fill", selector: "#settings-website", value: "{{targetUrl}}" },
      { action: "click", selector: ".button-padding-wider" },
      { action: "goto", url: "https://comments-fixture-a.example/by/commentsacsppaipax/about/" }
    ]));
    expect(schema?.success).toEqual({
      profileUrl: "https://comments-fixture-a.example/by/commentsacsppaipax/about/",
      placedUrl: "https://comments-fixture-a.example/by/commentsacsppaipax/about/"
    });
    expect(validateScenarioSchema(schema!)).toEqual([]);
    expect(resolveAuthenticatedPlacementCanary({
      analysis,
      draftSchema: null,
      siteUrl: "https://comments-fixture-a.example/"
    })?.canaryMode).toBe("profile");
  });

  it("does not treat CommentsA /home navigation as public owner profile evidence", () => {
    const analysis = commentsaProfileAnalysis({
      authenticatedMapping: {
        status: "mapped",
        evidence: {
          url: "https://comments-fixture-a.example/home/settings/profile/",
          fields: [
            { tag: "input", type: "text", name: "about", label: "Biography", selector: "#settings-bio" },
            { tag: "input", type: "text", name: "url", label: "Website", selector: "#settings-website" }
          ],
          navigation: [
            { selector: "a:nth-of-type(1)", text: "Profile", href: "https://comments-fixture-a.example/home/settings/profile/" },
            { selector: "a:nth-of-type(2)", text: "Notifications", href: "https://comments-fixture-a.example/home/notifications/" }
          ]
        }
      },
      authenticatedPlacementMap: {
        navigation: [
          { selector: "a:nth-of-type(1)", text: "Profile", href: "https://comments-fixture-a.example/home/settings/profile/" },
          { selector: "a:nth-of-type(2)", text: "Notifications", href: "https://comments-fixture-a.example/home/notifications/" }
        ]
      }
    });

    expect(buildAuthenticatedCommentsAProfileCanarySchema(analysis, "https://comments-fixture-a.example/")).toBeNull();
    expect(resolveAuthenticatedPlacementCanary({
      analysis,
      draftSchema: null,
      siteUrl: "https://comments-fixture-a.example/"
    })).toBeNull();
  });

  it("adds authenticated persistence verification for operator-selected About surface candidates", () => {
    const schema = buildAuthenticatedSurfaceCandidateCanarySchema({
      registrationProbe: {
        status: "registered",
        profileUrl: "https://profile.example/home",
        assignedUsername: "owner"
      },
      sitePreparation: {
        placement: {
          selectedSurfaceCandidateId: "surface-about-1"
        }
      },
      placementSurfaceDiscovery: {
        version: 1,
        strategy: "generic_authenticated_profile_surface_v1",
        generatedAt: "2026-07-21T00:00:00.000Z",
        selectedCandidateId: "surface-about-1",
        candidates: [
          {
            id: "surface-about-1",
            surfaceType: "about",
            settingsUrl: "https://profile.example/settings/profile",
            publicUrl: "https://profile.example/u/owner",
            fieldSelector: "#settings-bio",
            saveSelector: "button[type='submit']",
            fieldCapabilities: ["plain_url"],
            requiresAnchorSupport: false,
            requiresDescription: true,
            writeRisk: "low",
            termsRisk: "low",
            confidence: "high",
            status: "requires_write_test",
            contractRevision: 1,
            discoveredAt: "2026-07-21T00:00:00.000Z"
          }
        ]
      }
    }, "https://profile.example/");

    const actions = (schema?.steps as Array<Record<string, unknown>>).map((step) => step.action);
    expect(actions).toEqual(expect.arrayContaining(["fill", "click", "assertFieldValueContains", "saveCurrentUrl"]));
    expect(actions.indexOf("assertFieldValueContains")).toBeGreaterThan(actions.indexOf("click"));
    expect(actions.indexOf("assertFieldValueContains")).toBeLessThan(actions.indexOf("saveCurrentUrl"));
    expect(schema?.steps).toEqual(expect.arrayContaining([
      { action: "fill", selector: "#settings-bio", value: "{{description}}\n\n{{plainUrl}}" },
      { action: "assertFieldValueContains", selector: "#settings-bio", value: "{{plainUrl}}", surfaceType: "about" }
    ]));
    expect(validateScenarioSchema(schema!)).toEqual([]);
  });

  it("builds the exact CommunityA about-me profile canary from fresh mapped evidence", () => {
    const analysis = communityaProfileAnalysis();
    const schema = buildAuthenticatedCommunityAProfileCanarySchema(analysis, "https://community-fixture-a.example/");

    expect(schema?.steps).toEqual(expect.arrayContaining([
      { action: "goto", url: "https://community-fixture-a.example/mycommunity/" },
      { action: "goto", url: "https://community-fixture-a.example/mycommunity/p-basic-info" },
      { action: "fillIfEmpty", selector: "input[name='last_name']", value: "Verification", timeoutMs: 2_000 },
      { action: "fillIfEmpty", selector: "input[name='address_zipcode']", value: "10001", timeoutMs: 2_000 },
      { action: "fill", selector: "#about_me", value: "{{description}}\n\n{{plainUrl}}" },
      { action: "click", selector: "button[type='submit']" },
      { action: "goto", url: "https://community-fixture-a.example/user/240772" },
      { action: "assertPageContains", value: "{{plainUrl}}" }
    ]));
    expect(validateScenarioSchema(schema!)).toEqual([]);
    expect(resolveAuthenticatedPlacementCanary({
      analysis,
      draftSchema: null,
      siteUrl: "https://community-fixture-a.example/"
    })?.canaryMode).toBe("profile");
  });

  it("builds an exact Sketch Board autosave profile canary from mapping v2 evidence", () => {
    const analysis = {
      registrationProbe: {
        status: "registered",
        profileUrl: "https://creative-fixture-a.example/play",
        assignedUsername: "verified-owner"
      },
      registrationMap: {
        registrationUrl: "https://creative-fixture-a.example/create-account",
        fields: {
          email: { selector: "input[name='email']" },
          password: { selector: "input[name='password']" },
          username: { selector: "input[name='username']" }
        },
        submit: { selector: "#submit" }
      },
      authenticatedMapping: {
        status: "mapped",
        discoveryVersion: 2,
        evidence: {
          url: "https://creative-fixture-a.example/preferences",
          fields: [
            { tag: "input", type: "url", selector: "input[type='url']", placeholder: "http://yourwebsite.com" },
            { tag: "textarea", selector: "textarea:nth-of-type(1)", placeholder: "Sample profile tagline for synthetic fixture." }
          ],
          navigation: [
            { text: "View your profile", href: "https://creative-fixture-a.example/profile/verified-owner" }
          ]
        }
      }
    };

    const schema = buildAuthenticatedCreativeAProfileCanarySchema(analysis, "https://creative-fixture-a.example/");
    expect(schema?.steps).toEqual(expect.arrayContaining([
      { action: "goto", url: "https://creative-fixture-a.example/preferences" },
      { action: "fill", selector: "textarea:nth-of-type(1)", value: "{{description}}" },
      { action: "fill", selector: "input[type='url']", value: "{{targetUrl}}" },
      { action: "press", selector: "input[type='url']", key: "Tab" },
      { action: "assertAttributeContains", selector: "input[type='url']", attribute: "value", value: "{{targetUrl}}" },
      { action: "goto", url: "https://creative-fixture-a.example/profile/verified-owner" }
    ]));
    expect(validateScenarioSchema(schema!)).toEqual([]);
    expect(resolveAuthenticatedPlacementCanary({
      analysis,
      draftSchema: null,
      siteUrl: "https://creative-fixture-a.example/"
    })?.canaryMode).toBe("profile");
    expect(buildAuthenticatedCreativeAProfileCanarySchema(analysis, "https://other.example/")).toBeNull();
  });

  it("builds a MyBB website canary only from a fresh exact member-id map", () => {
    const analysis = {
      registrationMap: exactMybbRegistrationMap("https://community.example/forum/"),
      registrationProbe: {
        status: "registered",
        assignedUsername: "assigned-owner",
        profileUrl: "https://community.example/forum/member.php?action=profile&uid=77"
      },
      authenticatedMapping: {
        status: "mapped",
        discoveryVersion: 2,
        evidence: {
          url: "https://community.example/forum/usercp.php?action=profile",
          fields: [
            { tag: "input", type: "url", name: "website", selector: "input[name='website']" }
          ],
          navigation: [
            { text: "Update Profile", selector: "input[name='regsubmit']" },
            { text: "View Profile", selector: "a.profile", href: "https://community.example/forum/member.php?action=profile&uid=77" }
          ]
        }
      }
    };

    const schema = buildAuthenticatedMybbProfileCanarySchema(analysis, "https://community.example/");
    expect(schema?.steps).toEqual(expect.arrayContaining([
      { action: "goto", url: "https://community.example/forum/member.php?action=profile&uid=77" },
      { action: "goto", url: "https://community.example/forum/usercp.php?action=profile" },
      { action: "fill", selector: "input[name='website']", value: "{{targetUrl}}" },
      { action: "click", selector: "input[name='regsubmit']" },
      { action: "goto", url: "https://community.example/forum/member.php?action=profile&uid=77" },
      { action: "assertPageContains", value: "{{plainUrl}}" }
    ]));
    expect(validateScenarioSchema(schema!)).toEqual([]);
    expect(resolveAuthenticatedPlacementCanary({
      analysis,
      draftSchema: null,
      siteUrl: "https://community.example/"
    })?.canaryMode).toBe("mybb_profile");
  });

  it("rejects MyBB profile placement without a freshly observed exact public member id", () => {
    const analysis = {
      registrationMap: exactMybbRegistrationMap("https://community.example/forum/"),
      registrationProbe: { status: "registered", profileUrl: "https://community.example/forum/member.php?action=profile&uid=77" },
      authenticatedMapping: {
        status: "mapped",
        discoveryVersion: 2,
        evidence: {
          url: "https://community.example/forum/usercp.php?action=profile",
          fields: [{ tag: "input", type: "url", name: "website", selector: "input[name='website']" }],
          navigation: [
            { text: "Update Profile", selector: "input[name='regsubmit']" },
            // A username-looking URL is not authority to invent the own UID.
            { text: "assigned-owner", selector: "a.profile", href: "https://community.example/forum/member.php?action=profile&uid=not-a-number" }
          ]
        }
      }
    };
    expect(buildAuthenticatedMybbProfileCanarySchema(analysis, "https://community.example/")).toBeNull();
  });

  it("does not treat a MyBB login or action endpoint as a public placement route", () => {
    const analysis = {
      registrationMap: exactMybbRegistrationMap("https://community.example/forum/"),
      registrationProbe: { status: "registered" },
      authenticatedMapping: {
        status: "mapped",
        discoveryVersion: 2,
        evidence: {
          url: "https://community.example/forum/usercp.php?action=profile",
          fields: [{ tag: "input", type: "url", name: "website", selector: "input[name='website']" }],
          navigation: [
            { text: "Update Profile", selector: "input[name='regsubmit']" },
            { text: "Login", selector: "a.login", href: "https://community.example/forum/member.php?action=login&uid=77" }
          ]
        }
      }
    };
    expect(buildAuthenticatedMybbProfileCanarySchema(analysis, "https://community.example/")).toBeNull();
  });

  it("builds an exact forum profile-text canary from fresh authenticated evidence", () => {
    const analysis = forumTextProfileAnalysis();
    const schema = buildAuthenticatedPublicTextProfileCanarySchema(analysis, "https://forum.example/");

    expect(schema?.steps).toEqual(expect.arrayContaining([
      { action: "goto", url: "https://forum.example/user/verified-owner/" },
      { action: "goto", url: "https://forum.example/account/profile/" },
      { action: "fill", selector: "#profileText", value: "{{description}}\n\n{{plainUrl}}" },
      { action: "click", selector: "#submitEditProfile" },
      { action: "goto", url: "https://forum.example/user/verified-owner/" },
      { action: "assertPageContains", value: "{{plainUrl}}" }
    ]));
    expect(JSON.stringify(schema)).not.toContain('"selector":"#profileSignature","value"');
    expect(validateScenarioSchema(schema!)).toEqual([]);
    expect(resolveAuthenticatedPlacementCanary({
      analysis,
      draftSchema: null,
      siteUrl: "https://forum.example/"
    })?.canaryMode).toBe("profile");
  });

  it("uses the exact public Maker Hub social-link field instead of its private about text", () => {
    const analysis = makerHubAboutProfileAnalysis();
    const schema = buildAuthenticatedMakerHubSocialProfileCanarySchema(analysis, "https://maker-hub.example/");

    expect(schema?.steps).toEqual(expect.arrayContaining([
      { action: "goto", url: "https://maker-hub.example/" },
      { action: "goto", url: "https://maker-hub.example/profile/edit" },
      { action: "fill", selector: "#user_about", value: "{{description}}" },
      { action: "fill", selector: "#user_x", value: "{{targetUrl}}" },
      { action: "click", selector: "input[name='commit']" },
      { action: "assertAttributeContains", selector: "#user_x", attribute: "value", value: "{{targetUrl}}" },
      { action: "goto", url: "https://maker-hub.example/verified-owner" },
      { action: "assertPageContains", value: "{{plainUrl}}" }
    ]));
    expect(validateScenarioSchema(schema!)).toEqual([]);
    expect(resolveAuthenticatedPlacementCanary({
      analysis,
      draftSchema: null,
      siteUrl: "https://maker-hub.example/"
    })?.canaryMode).toBe("profile_social");

    const missingX = makerHubAboutProfileAnalysis();
    missingX.authenticatedMapping.evidence.fields = missingX.authenticatedMapping.evidence.fields.filter(
      (field: { name?: string }) => field.name !== "user[x]"
    );
    expect(buildAuthenticatedMakerHubSocialProfileCanarySchema(missingX, "https://maker-hub.example/")).toBeNull();
  });

  it("rejects forum profile-text evidence with a stale map or ambiguous public profile", () => {
    const stale = forumTextProfileAnalysis();
    stale.authenticatedMapping.discoveryVersion = 1;
    expect(buildAuthenticatedPublicTextProfileCanarySchema(stale, "https://forum.example/")).toBeNull();

    const crossSite = forumTextProfileAnalysis();
    crossSite.authenticatedMapping.evidence.navigation[0].href = "https://attacker.example/user/verified-owner/";
    crossSite.authenticatedMapping.evidence.navigation[1].href = "https://attacker.example/user/verified-owner/";
    expect(buildAuthenticatedPublicTextProfileCanarySchema(crossSite, "https://forum.example/")).toBeNull();

    const changedSubmit = forumTextProfileAnalysis();
    changedSubmit.authenticatedMapping.evidence.navigation[2].selector = "button[type='submit']";
    expect(buildAuthenticatedPublicTextProfileCanarySchema(changedSubmit, "https://forum.example/")).toBeNull();
  });

  it("rejects CommunityA mapping evidence that points the public profile off-site", () => {
    const analysis = communityaProfileAnalysis();
    const mapping = analysis.authenticatedMapping.evidence.navigation;
    mapping[1] = { ...mapping[1], href: "https://attacker.example/user/240772" };
    expect(buildAuthenticatedCommunityAProfileCanarySchema(analysis, "https://community-fixture-a.example/")).toBeNull();
    expect(buildAuthenticatedCommunityAProfileCanarySchema(communityaProfileAnalysis(), "https://other.example/")).toBeNull();
  });

  it("rejects CommunityA field repairs that are not proven by fresh mapping evidence", () => {
    const missingZip = communityaProfileAnalysis();
    missingZip.authenticatedMapping.evidence.fields = missingZip.authenticatedMapping.evidence.fields.filter(
      (field: { name?: string }) => field.name !== "address_zipcode"
    );
    expect(buildAuthenticatedCommunityAProfileCanarySchema(missingZip, "https://community-fixture-a.example/")).toBeNull();

    const wrongLastNameSelector = communityaProfileAnalysis();
    const lastName = wrongLastNameSelector.authenticatedMapping.evidence.fields.find(
      (field: { name?: string }) => field.name === "last_name"
    );
    if (!lastName) throw new Error("fixture must contain last_name");
    lastName.selector = "input[name='surname']";
    expect(buildAuthenticatedCommunityAProfileCanarySchema(wrongLastNameSelector, "https://community-fixture-a.example/")).toBeNull();
  });

  it("builds an exact DLE owner-profile canary with a combined public description and URL", () => {
    const schema = buildAuthenticatedDleProfileCanarySchema({
      registrationProbe: {
        status: "registered",
        registrationAdapter: "dle_fresh_login_resume_v1",
        profileUrl: "https://dle.example/",
        assignedUsername: "verified-user",
        evidence: { url: "https://dle.example/" }
      },
      registrationMap: {
        registrationUrl: "https://dle.example/index.php?do=register",
        fields: {
          email: { source: "detected", selector: "input[name='email']" },
          password: { source: "detected", selector: "input[name='password1']" },
          passwordConfirmation: { source: "detected", selector: "input[name='password2']" },
          username: { source: "detected", selector: "input[name='name']" }
        },
        submit: { selector: "button[name='submit']", evidence: ["form id=registration", "form name=registration"] },
        discoveredEntryLinks: [
          { url: "https://dle.example/user/example/", evidence: "linkbuilding_workbook_public_example" }
        ]
      },
      authenticatedMapping: {
        status: "mapped",
        evidence: {
          url: "https://dle.example/user/verified-user/",
          fields: [
            { selector: "#info", tag: "textarea", name: "info", label: "О себе" },
            { selector: "#signature", tag: "textarea", name: "signature", label: "Подпись" }
          ],
          navigation: [
            { selector: ".js-openclose--options", text: "Редактировать" },
            { selector: "button[name='submit']", text: "Сохранить" }
          ]
        }
      }
    });

    expect(schema?.steps).toEqual(expect.arrayContaining([
      { action: "goto", url: "https://dle.example/user/verified-user/" },
      { action: "openDleProfileEdit", timeoutMs: 10_000 },
      { action: "fill", selector: "#info", value: "{{description}}" },
      { action: "fill", selector: "#signature", value: "{{bbcodeLink}}" },
      { action: "submitDleProfile", timeoutMs: 15_000 },
      { action: "assertPageContains", value: "{{plainUrl}}" }
    ]));
    expect(validateScenarioSchema(schema!)).toEqual([]);
  });

  it("builds a localized legacy DLE canary when only the exact info field exists", () => {
    const schema = buildAuthenticatedDleProfileCanarySchema({
      registrationProbe: {
        status: "registered",
        registrationAdapter: "dle_image_captcha_v1",
        profileUrl: "https://dle.example/",
        assignedUsername: "verified-user",
        evidence: { url: "https://dle.example/" }
      },
      registrationMap: {
        registrationUrl: "https://dle.example/index.php?do=register",
        fields: {
          email: { source: "detected", selector: "input[name='email']" },
          password: { source: "detected", selector: "input[name='password1']" },
          passwordConfirmation: { source: "detected", selector: "input[name='password2']" },
          username: { source: "detected", selector: "input[name='name']" }
        },
        submit: { selector: "button[name='submit']", evidence: ["form id=registration", "form name=registration"] },
        discoveredEntryLinks: [
          { url: "http://dle.example/user/example/", evidence: "linkbuilding_workbook_public_example" }
        ]
      },
      authenticatedMapping: {
        status: "mapped",
        evidence: {
          url: "https://dle.example/user/verified-user/",
          fields: [
            { selector: "textarea[name='info']", tag: "textarea", name: "info", label: "ჩემს შესახებ" }
          ]
        }
      }
    });

    expect(schema?.steps).toEqual(expect.arrayContaining([
      { action: "openDleProfileEdit", timeoutMs: 10_000 },
      { action: "fill", selector: "textarea[name='info']", value: "{{description}}\n{{bbcodeLink}}" },
      { action: "submitDleProfile", timeoutMs: 15_000 },
      { action: "assertPageContains", value: "{{plainUrl}}" }
    ]));
    expect(schema?.steps).not.toEqual(expect.arrayContaining([
      expect.objectContaining({ action: "fill", selector: "textarea[name='signature']" })
    ]));
    expect(validateScenarioSchema(schema!)).toEqual([]);
  });

  it("uses BBCode in the visible info field for legacy DLE forms that strip HTML", () => {
    const schema = buildAuthenticatedDleProfileCanarySchema({
      registrationProbe: {
        status: "registered",
        registrationAdapter: "dle_fresh_login_resume_v1",
        profileUrl: "https://dle.example/",
        assignedUsername: "verified-user",
        evidence: { url: "https://dle.example/" }
      },
      registrationMap: {
        registrationUrl: "https://dle.example/index.php?do=register",
        fields: {
          email: { source: "detected", selector: "input[name='email']" },
          password: { source: "detected", selector: "input[name='password1']" },
          passwordConfirmation: { source: "detected", selector: "input[name='password2']" },
          username: { source: "detected", selector: "input[name='name']" }
        },
        submit: { selector: "input[name='submit']", evidence: ["form id=registration", "form name=registration"] },
        discoveredEntryLinks: [
          { url: "https://dle.example/user/example/", evidence: "linkbuilding_workbook_public_example" }
        ]
      },
      authenticatedMapping: {
        status: "mapped",
        evidence: {
          url: "https://dle.example/user/verified-user/",
          fields: [
            { selector: "textarea[name='info']", tag: "textarea", name: "info", label: "О себе" },
            { selector: "textarea[name='signature']", tag: "textarea", name: "signature", label: "Подпись" }
          ]
        }
      }
    });

    expect(schema?.steps).toEqual(expect.arrayContaining([
      { action: "fill", selector: "textarea[name='info']", value: "{{description}}\n{{bbcodeLink}}" },
      { action: "fill", selector: "textarea[name='signature']", value: "Authorized VeriFlow reference" }
    ]));
    expect(schema?.steps).not.toEqual(expect.arrayContaining([
      expect.objectContaining({ value: expect.stringContaining("{{linkHtml}}") })
    ]));
    expect(validateScenarioSchema(schema!)).toEqual([]);
  });

  it("builds a deterministic canary only from exact authenticated evidence", () => {
    const schema = buildAuthenticatedPlacementCanarySchema({
      registrationProbe: {
        status: "registered",
        profileUrl: "https://social.example/",
        assignedUsername: "verified-user",
        evidence: {
          navigation: [{ href: "https://social.example/verified-user", text: "0 posts", selector: "a:nth-of-type(1)" }]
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
    });

    expect(schema).toMatchObject({ kind: "playwright_steps" });
    expect(schema?.steps).toEqual(expect.arrayContaining([
      { action: "fill", selector: "#about", value: "{{description}}" },
      { action: "fill", selector: "#website", value: "{{targetUrl}}" },
      { action: "click", selector: "button[type='submit']" },
      { action: "goto", url: "https://social.example/verified-user" },
      { action: "saveCurrentUrl", saveAs: "placedUrl" }
    ]));
    expect(validateScenarioSchema(schema!)).toEqual([]);
  });

  it("builds a StartupPortalA canary only from the exact observed account modal", () => {
    const schema = buildAuthenticatedPlacementCanarySchema({
      registrationProbe: {
        status: "registered",
        profileUrl: "https://startup-fixture-a.example/investor/setup/profile",
        assignedUsername: "neutral-user",
        evidence: { navigation: [] }
      },
      registrationMap: {
        registrationUrl: "https://startup-fixture-a.example/investor/setup/account",
        fields: {
          email: { source: "detected", selector: "input[name='email']" },
          password: { source: "detected", selector: "input[name='new_password']" }
        }
      },
      authenticatedMapping: {
        status: "mapped",
        evidence: {
          navigation: [
            { text: "My Account", href: "https://startup-fixture-a.example/neutral-public-profile", selector: "a:nth-of-type(1)" },
            { text: "Manage Account", href: "https://startup-fixture-a.example/neutral-public-profile#edit-user-modal", selector: "a:nth-of-type(2)" }
          ]
        }
      },
      authenticatedPlacementMap: {
        status: "selectors_observed",
        profileUrl: "https://startup-fixture-a.example/neutral-public-profile",
        fields: {
          description: { selector: "textarea[name='user\\.bio']", name: "user.bio", source: "authenticated_evidence" },
          link: { selector: "input[name='user\\.website']", name: "user.website", source: "authenticated_evidence" }
        },
        controls: {
          submit: { selector: "button:nth-of-type(1)", text: "SAVE CHANGES", source: "authenticated_evidence" }
        }
      }
    });

    expect(schema?.steps).toEqual(expect.arrayContaining([
      { action: "goto", url: "https://startup-fixture-a.example/neutral-public-profile" },
      { action: "openAuthenticatedNavigation", text: "Manage Account", timeoutMs: 10_000 },
      { action: "fill", selector: "textarea[name='user\\.bio']", value: "{{description}}" },
      { action: "fill", selector: "input[name='user\\.website']", value: "{{targetUrl}}" },
      { action: "click", selector: "button:nth-of-type(1)" }
    ]));
    expect(schema?.success).toMatchObject({
      profileUrl: "https://startup-fixture-a.example/neutral-public-profile",
      placedUrl: "{{placedUrl}}"
    });
    expect(validateScenarioSchema(schema!)).toEqual([]);
  });

  it("builds a PhotoPortalA profile canary from the exact observed editor and numeric public profile", () => {
    const schema = buildAuthenticatedPlacementCanarySchema({
      registrationProbe: {
        status: "registered",
        profileUrl: "https://photo-fixture-a.example/mypage/top/",
        evidence: { navigation: [] }
      },
      registrationMap: {
        registrationUrl: "https://photo-fixture-a.example/basic/signup",
        fields: {
          email: { source: "detected", selector: "input[name='email']" },
          password: { source: "detected", selector: "input[name='password']" }
        }
      },
      authenticatedMapping: {
        status: "mapped",
        evidence: {
          navigation: [
            { text: "マイプロフィール", href: "https://photo-fixture-a.example/user/top/12345", selector: "a:nth-of-type(1)" },
            { text: "設定", href: "https://photo-fixture-a.example/mypage/edit", selector: "a:nth-of-type(2)" }
          ]
        }
      },
      authenticatedPlacementMap: {
        status: "selectors_observed",
        profileUrl: "https://photo-fixture-a.example/mypage/edit",
        fields: {
          description: { selector: "textarea[name='self_description']", source: "authenticated_evidence" },
          link: { selector: "input[name='blog']", source: "authenticated_evidence" }
        },
        controls: {
          submit: { selector: "input[type='submit']", text: "保存する", source: "authenticated_evidence" }
        },
        navigation: [
          { text: "プロフィール", href: "https://photo-fixture-a.example/user/top/12345", selector: "a:nth-of-type(1)" }
        ]
      }
    });

    expect(schema?.steps).toEqual(expect.arrayContaining([
      { action: "goto", url: "https://photo-fixture-a.example/mypage/edit" },
      { action: "fill", selector: "textarea[name='self_description']", value: "{{description}}" },
      { action: "fill", selector: "input[name='blog']", value: "{{targetUrl}}" },
      { action: "goto", url: "https://photo-fixture-a.example/user/top/12345" },
      { action: "assertPageContains", value: "{{targetUrl}}" }
    ]));
    expect(validateScenarioSchema(schema!)).toEqual([]);
  });

  it("refuses fallback selectors and unobserved public profiles", () => {
    expect(buildAuthenticatedPlacementCanarySchema({
      registrationProbe: { status: "registered", profileUrl: "https://social.example/", assignedUsername: "verified-user", evidence: { navigation: [] } },
      authenticatedPlacementMap: {
        status: "selectors_observed",
        profileUrl: "https://social.example/setting/profile-setting",
        fields: {
          description: { selector: "#about", source: "fallback" },
          link: { selector: "#website", source: "authenticated_evidence" }
        },
        controls: { submit: { selector: "button", source: "authenticated_evidence" } }
      }
    })).toBeNull();
  });

  it("builds a phpBB2 canary that resolves the new numeric public profile by exact username", () => {
    const schema = buildAuthenticatedPlacementCanarySchema({
      registrationProbe: {
        status: "registered",
        profileUrl: "https://forum.example/phpBB2/login.php?sid=volatile",
        assignedUsername: "verified-user",
        evidence: { navigation: [] }
      },
      registrationMap: {
        registrationUrl: "https://forum.example/phpBB2/profile.php?mode=register&agreed=true&sid=stale",
        fields: {
          link: { selector: "input[name='website']", source: "detected" }
        },
        discoveredEntryLinks: [
          { url: "https://forum.example/phpBB2/profile.php?mode=viewprofile&u=576749" }
        ]
      },
      authenticatedPlacementMap: {
        status: "selectors_observed",
        profileUrl: "https://forum.example/phpBB2/profile.php?mode=editprofile&sid=volatile",
        fields: {
          description: { selector: "input[name='interests']", source: "authenticated_evidence" },
          link: { selector: "input[name='website']", source: "authenticated_evidence" }
        },
        controls: {
          submit: { selector: "input[name='submit']", source: "authenticated_evidence" }
        }
      }
    });

    expect(schema).toMatchObject({ kind: "playwright_steps" });
    expect(schema?.steps).toEqual(expect.arrayContaining([
      { action: "goto", url: "https://forum.example/phpBB2/login.php" },
      { action: "goto", url: "https://forum.example/phpBB2/profile.php?mode=editprofile" },
      { action: "fill", selector: "input[name='interests']", value: "{{description}}" },
      { action: "fill", selector: "input[name='website']", value: "{{targetUrl}}" },
      {
        action: "openPhpBb2PublicProfileByUsername",
        settingsUrl: "https://forum.example/phpBB2/profile.php?mode=editprofile",
        timeoutMs: 20_000
      },
      { action: "assertPageContains", value: "{{targetUrl}}" }
    ]));
    expect(validateScenarioSchema(schema!)).toEqual([]);
  });

  it("builds a strict dynamic-target content canary for the proven read-blog family", () => {
    const schema = buildAuthenticatedContentPlacementCanarySchema(
      {
        registrationProbe: {
          status: "registered",
          profileUrl: "https://blog.example/welcome",
          assignedUsername: "verified-user",
          evidence: { url: "https://blog.example/dashboard" }
        }
      },
      {
        placementRecipe: {
          placementType: "content",
          fingerprint: "read_blog_family:content",
          contentSubmitUrls: ["/create-blog"],
          publicUrlExamples: ["https://blog.example/read-blog/20372_example.html"]
        }
      },
      "https://blog.example/"
    );

    expect(schema).toMatchObject({ kind: "playwright_steps" });
    expect(schema?.steps).toEqual(expect.arrayContaining([
      expect.objectContaining({
        action: "followPlacementInstructions",
        fallbackToProfileDiscovery: false,
        strictRecipeSelectors: true,
        titleValue: "{{anchor}}",
        linkValue: "{{plainUrl}}",
        publicUrlExamples: ["https://blog.example/read-blog/20372_example.html"]
      })
    ]));
    expect(JSON.stringify(schema)).toContain("{{plainUrl}}");
    expect(JSON.stringify(schema)).not.toContain("veriflow-167-233-80-173");
    expect(validateScenarioSchema(schema!)).toEqual([]);
  });

  it("blocks a stale read-blog fallback after fresh terminal or editor-missing evidence", () => {
    const registration = {
      registrationProbe: {
        status: "registered",
        profileUrl: "https://blog.example/welcome",
        assignedUsername: "verified-user",
        evidence: { url: "https://blog.example/dashboard" }
      }
    };
    const draft = {
      placementRecipe: {
        placementType: "content",
        fingerprint: "read_blog_family:content",
        contentSubmitUrls: ["/create-blog"],
        publicUrlExamples: ["https://blog.example/read-blog/20372_example.html"]
      }
    };

    expect(buildAuthenticatedContentPlacementCanarySchema({
      ...registration,
      learningPreflight: { status: "terminal_blocked" }
    }, draft, "https://blog.example/")).toBeNull();

    expect(buildAuthenticatedContentPlacementCanarySchema({
      ...registration,
      authenticatedMapping: {
        status: "mapped",
        evidence: { url: "https://blog.example/create-blog", fields: [], navigation: [] }
      }
    }, draft, "https://blog.example/")).toBeNull();
  });

  it.each([
    {
      frameSelector: "#blog_content_ifr",
      titleTag: "textarea",
      publicExample: "https://related-family.example/read-blog/20372_example.html",
      categoryOptions: [
        { value: "0", label: "Category", disabled: false, selected: true },
        { value: "2", label: "Cars and Vehicles", disabled: false, selected: false },
        { value: "5", label: "Education", disabled: false, selected: false }
      ],
      categoryValue: "5"
    },
    {
      frameSelector: "#blog_ifr",
      titleTag: "input",
      publicExample: "https://blog.example/read-blog/20372_example.html",
      categoryOptions: [
        { value: "0", label: "Category", disabled: false, selected: true },
        { value: "1", label: "Other", disabled: false, selected: false }
      ],
      categoryValue: "1"
    }
  ])("builds an exact mapped TinyMCE read-blog canary for $frameSelector", ({
    frameSelector,
    titleTag,
    publicExample,
    categoryOptions,
    categoryValue
  }) => {
    const schema = buildAuthenticatedContentPlacementCanarySchema(
      {
        registrationProbe: {
          status: "registered",
          profileUrl: "https://blog.example/",
          assignedUsername: "verified-user",
          evidence: { url: "https://blog.example/" }
        },
        learningPreflight: { status: "terminal_blocked" },
        authenticatedMapping: {
          status: "mapped",
          evidence: {
            url: "https://blog.example/create-blog",
            fields: [
              { tag: titleTag, name: "blog_title", selector: "#blog_title" },
              { tag: "textarea", name: "blog_description", selector: "#new-blog-desc" },
              { tag: "iframe", name: "", selector: frameSelector },
              {
                tag: "select",
                name: "blog_category",
                selector: "#blog_category",
                options: categoryOptions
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
      },
      {
        placementRecipe: {
          placementType: "content",
          fingerprint: "read_blog_family:content",
          contentSubmitUrls: ["/create-blog"],
          publicUrlExamples: [publicExample]
        }
      },
      "https://blog.example/"
    );

    expect(schema?.steps).toEqual(expect.arrayContaining([
      { action: "fill", selector: "#blog_title", value: "Authorized reference {{jobIdSuffix}}" },
      { action: "fill", selector: "#new-blog-desc", value: "{{description}}" },
      { action: "selectOption", selector: "#blog_category", value: categoryValue },
      {
        action: "fillTinyMceEditor",
        frameSelector,
        value: "{{description}}\n\n{{plainUrl}}",
        timeoutMs: 20_000
      },
      { action: "fillMappedReadBlogTags", timeoutMs: 10_000 },
      { action: "uploadNeutralReadBlogThumbnail", selector: "#thumbnail", timeoutMs: 10_000 },
      {
        action: "solveCaptcha",
        kind: "recaptcha_v2",
        siteKeySelector: ".g-recaptcha",
        responseSelector: "textarea[name='g-recaptcha-response']",
        provider: "capmonster",
        timeoutMs: 120_000
      },
      { action: "click", selector: "button[type='submit']" },
      {
        action: "manualReviewIfSelector",
        selector: "*:text-is('Your post was submitted, we will review your content soon.')",
        message: "Authenticated read-blog submission is pending site moderation",
        timeoutMs: 2_000,
        errorType: "manual_review"
      },
      { action: "waitForURL", value: "/read-blog/", timeoutMs: 30_000 },
      { action: "assertPageContains", value: "{{plainUrl}}" }
    ]));
    expect(JSON.stringify(schema)).not.toContain("followPlacementInstructions");
    expect(JSON.stringify(schema)).not.toContain("[class*='captcha'");
    expect(JSON.stringify(schema)).toContain("iframe[title*='captcha' i]");
    const guards = (schema?.steps as Array<Record<string, unknown>>).filter((step) => step.action === "manualReviewIfSelector");
    const editorGuard = guards.find((step) => step.message === "Unsupported bot challenge detected on authenticated read-blog editor");
    expect(String(editorGuard?.selector)).not.toContain("iframe[title*='captcha' i]");
    expect(String(editorGuard?.selector)).toContain("challenges.cloudflare.com");
    const actions = (schema?.steps as Array<Record<string, unknown>>).map((step) => step.action);
    expect(actions.indexOf("solveCaptcha")).toBeLessThan(actions.indexOf("click"));
    expect(validateScenarioSchema(schema!)).toEqual([]);
  });

  it("builds an exact WriteFreely canary from authenticated editor evidence", () => {
    const schema = buildAuthenticatedWriteFreelyContentCanarySchema(
      {
        registrationProbe: {
          status: "registered",
          profileUrl: "https://paper.example/",
          assignedUsername: "verified-user",
          evidence: {
            url: "https://paper.example/",
            fields: [{ tag: "textarea", selector: "#writer", placeholder: "Write..." }]
          }
        },
        authenticatedPlacementMap: {
          status: "navigation_only",
          profileUrl: "https://paper.example/",
          controls: {
            submit: { selector: "#publish", source: "authenticated_evidence" }
          },
          navigation: [
            { href: "https://paper.example/me/posts/", selector: "#view-posts", text: "View posts" },
            { href: "https://paper.example/#publish", selector: "#publish", text: "Publish" }
          ]
        }
      },
      {
        placementRecipe: {
          placementType: "content",
          publicUrlExamples: ["https://paper.example/example-blog/example-post"]
        }
      },
      "https://paper.example/"
    );

    expect(schema).toMatchObject({ kind: "playwright_steps" });
    expect(schema?.steps).toEqual(expect.arrayContaining([
      {
        action: "fill",
        selector: "#writer",
        value: "# Reference {{jobIdSuffix}}\n\n{{description}}\n\n{{markdownLink}}"
      },
      { action: "click", selector: "#publish" },
      { action: "waitForURL", value: "{{uniqueUsername}}", timeoutMs: 20_000 },
      { action: "assertPageContains", value: "{{plainUrl}}" },
      { action: "saveCurrentUrl", saveAs: "placedUrl" }
    ]));
    expect(JSON.stringify(schema)).not.toContain("submit-blog");
    expect(validateScenarioSchema(schema!)).toEqual([]);
  });

  it("refuses WriteFreely fallback selectors and cross-site public examples", () => {
    const exactEvidence = {
      registrationProbe: {
        status: "registered",
        profileUrl: "https://paper.example/",
        assignedUsername: "verified-user",
        evidence: {
          fields: [{ tag: "textarea", selector: "#writer" }]
        }
      },
      authenticatedPlacementMap: {
        profileUrl: "https://paper.example/",
        controls: { submit: { selector: "button:has-text('Publish')", source: "fallback" } },
        navigation: [{ selector: "#view-posts" }]
      }
    };
    expect(buildAuthenticatedWriteFreelyContentCanarySchema(
      exactEvidence,
      { placementRecipe: { publicUrlExamples: ["https://paper.example/blog/post"] } },
      "https://paper.example/"
    )).toBeNull();

    expect(buildAuthenticatedWriteFreelyContentCanarySchema(
      {
        ...exactEvidence,
        authenticatedPlacementMap: {
          ...exactEvidence.authenticatedPlacementMap,
          controls: { submit: { selector: "#publish", source: "authenticated_evidence" } }
        }
      },
      { placementRecipe: { publicUrlExamples: ["https://attacker.example/blog/post"] } },
      "https://paper.example/"
    )).toBeNull();
  });

  it("builds an exact OSSN content canary from a fresh authenticated composer map", () => {
    const schema = buildAuthenticatedOssnContentCanarySchema(
      {
        registrationMap: exactOssnRegistrationMap("https://social.example/"),
        registrationProbe: {
          status: "registered",
          profileUrl: "https://social.example/home",
          assignedUsername: "verified-user",
          evidence: {
            navigation: [
              { href: "https://social.example/u/verified-user", text: "verified-user", selector: "a:nth-of-type(1)" }
            ]
          }
        },
        authenticatedMapping: {
          status: "mapped",
          evidence: {
            url: "https://social.example/home",
            fields: [
              { tag: "div", selector: ".ossn-wall-textarea", placeholder: "What's on your mind?" }
            ],
            navigation: [
              { selector: ".ossn-wall-post", text: "Post" }
            ]
          }
        }
      },
      "https://social.example/"
    );

    expect(schema).toMatchObject({ kind: "playwright_steps" });
    expect(schema?.steps).toEqual(expect.arrayContaining([
      { action: "setContent", selector: ".ossn-wall-textarea", value: "{{description}}\n\n{{plainUrl}}" },
      { action: "click", selector: ".ossn-wall-post" },
      { action: "goto", url: "https://social.example/u/verified-user" },
      { action: "assertPageContains", value: "{{plainUrl}}" },
      { action: "saveCurrentUrl", saveAs: "placedUrl" }
    ]));
    expect(validateScenarioSchema(schema!)).toEqual([]);
  });

  it("builds the exact subpath OSSN textarea composer observed in production", () => {
    const schema = buildAuthenticatedOssnContentCanarySchema(
      {
        registrationMap: exactOssnRegistrationMap("https://social.example/chat/"),
        registrationProbe: {
          status: "registered",
          profileUrl: "https://social.example/chat/home",
          assignedUsername: "verified-user",
          evidence: {
            navigation: [{
              href: "https://social.example/chat/u/verified-user",
              text: "Verified User",
              selector: ".newsfeed-user-info-top"
            }]
          }
        },
        authenticatedMapping: {
          status: "mapped",
          evidence: {
            url: "https://social.example/chat/home",
            fields: [{
              tag: "textarea",
              type: "textarea",
              name: "post",
              selector: "textarea[name='post']",
              placeholder: "What's on your mind?"
            }],
            navigation: [{ selector: ".ossn-wall-post", text: "Post" }]
          }
        }
      },
      "https://social.example/chat/"
    );

    expect(schema?.steps).toEqual(expect.arrayContaining([
      { action: "fill", selector: "textarea[name='post']", value: "{{description}}\n\n{{plainUrl}}" },
      { action: "click", selector: ".ossn-wall-post" },
      { action: "goto", url: "https://social.example/chat/u/verified-user" }
    ]));
    expect(validateScenarioSchema(schema!)).toEqual([]);
  });

  it("recovers an OSSN canary from mapping evidence when the old probe stored a login action URL", () => {
    const schema = buildAuthenticatedOssnContentCanarySchema(
      {
        registrationMap: exactOssnRegistrationMap("https://social.example/"),
        registrationProbe: {
          status: "registered",
          profileUrl: "https://social.example/action/user/login",
          assignedUsername: "verified-user",
          evidence: { navigation: [] }
        },
        authenticatedMapping: {
          status: "mapped",
          evidence: {
            url: "https://social.example/home",
            fields: [{ tag: "textarea", type: "textarea", name: "post", selector: "textarea[name='post']", placeholder: "What's on your mind?" }],
            navigation: [
              { href: "https://social.example/u/verified-user", text: "Verified User", selector: ".newsfeed-user-info-top" },
              { selector: ".ossn-wall-post", text: "Post" }
            ]
          }
        }
      },
      "https://social.example/"
    );

    expect(schema?.steps).toEqual(expect.arrayContaining([
      { action: "goto", url: "https://social.example/home" },
      { action: "authenticateWithAssignedCredentials", timeoutMs: 20_000, loginUrl: "https://social.example/login" },
      { action: "goto", url: "https://social.example/u/verified-user" }
    ]));
    expect(JSON.stringify(schema)).not.toContain("/action/user/login");
    expect(validateScenarioSchema(schema!)).toEqual([]);
  });

  it("builds an exact WoWonder public timeline canary that resolves a new post permalink", () => {
    const schema = buildAuthenticatedWoWonderFeedCanarySchema(
      {
        registrationProbe: {
          status: "registered",
          profileUrl: "https://social.example/welcome",
          assignedUsername: "verified-user",
          evidence: {
            navigation: [
              { href: "https://social.example/verified-user", text: "verified-user", selector: "a:nth-of-type(1)" }
            ]
          }
        },
        authenticatedMapping: {
          status: "mapped",
          evidence: {
            url: "https://social.example/",
            fields: [
              { tag: "textarea", name: "postText", selector: "textarea[name='postText']", placeholder: "What's going on?" }
            ],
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
        }
      },
      "https://social.example/"
    );

    expect(schema).toMatchObject({ kind: "playwright_steps" });
    expect(schema?.steps).toEqual(expect.arrayContaining([
      { action: "fill", selector: "textarea[name='postText']", value: "{{description}}\n\n{{plainUrl}}" },
      { action: "submitWoWonderFeedPost", submitLabel: "Share", timeoutMs: 20_000 },
      { action: "goto", url: "{{placedUrl}}" },
      { action: "assertPageContains", value: "{{plainUrl}}" }
    ]));
    expect(validateScenarioSchema(schema!)).toEqual([]);
  });

  it("refuses a WoWonder feed canary when only the textarea was observed", () => {
    expect(buildAuthenticatedWoWonderFeedCanarySchema(
      {
        registrationProbe: {
          status: "registered",
          profileUrl: "https://social.example/welcome",
          assignedUsername: "verified-user"
        },
        authenticatedMapping: {
          status: "mapped",
          evidence: {
            url: "https://social.example/",
            fields: [{ tag: "textarea", name: "postText", selector: "textarea[name='postText']" }]
          }
        }
      },
      "https://social.example/"
    )).toBeNull();
  });

  it("refuses OSSN nth-of-type fallbacks and another user's public profile", () => {
    const evidence = {
      registrationMap: exactOssnRegistrationMap("https://social.example/"),
      registrationProbe: {
        status: "registered",
        profileUrl: "https://social.example/home",
        assignedUsername: "verified-user",
        evidence: {
          navigation: [{ href: "https://social.example/u/other-user", text: "Other", selector: "a:nth-of-type(1)" }]
        }
      },
      authenticatedMapping: {
        status: "mapped",
        evidence: {
          url: "https://social.example/home",
          fields: [{ tag: "div", selector: "div:nth-of-type(2)", placeholder: "What's on your mind?" }],
          navigation: [{ selector: ".ossn-wall-post", text: "Post" }]
        }
      }
    };
    expect(buildAuthenticatedOssnContentCanarySchema(evidence, "https://social.example/")).toBeNull();
  });

  it("refuses an unproven family or a cross-site content route", () => {
    const registration = {
      registrationProbe: {
        status: "registered",
        profileUrl: "https://blog.example/welcome",
        assignedUsername: "verified-user"
      }
    };
    expect(buildAuthenticatedContentPlacementCanarySchema(
      registration,
      {
        placementRecipe: {
          placementType: "content",
          fingerprint: "read_blog_family:content",
          contentSubmitUrls: ["https://attacker.example/create-blog"],
          publicUrlExamples: ["https://blog.example/read-blog/1"]
        }
      },
      "https://blog.example/"
    )).toBeNull();
    expect(buildAuthenticatedContentPlacementCanarySchema(
      registration,
      {
        placementRecipe: {
          placementType: "content",
          fingerprint: "generic:content",
          contentSubmitUrls: ["/create-blog"],
          publicUrlExamples: ["https://blog.example/read-blog/1"]
        }
      },
      "https://blog.example/"
    )).toBeNull();
    expect(buildAuthenticatedContentPlacementCanarySchema(
      registration,
      {
        placementRecipe: {
          placementType: "content",
          fingerprint: "read_blog_family:content",
          contentSubmitUrls: ["/create-blog"],
          publicUrlExamples: ["https://related-family.example/read-blog/1"]
        }
      },
      "https://blog.example/"
    )).toBeNull();
  });

  it("prefers a fresh exact profile map over an inferred read-blog family fallback", () => {
    const analysis = {
      registrationProbe: {
        status: "registered",
        profileUrl: "https://social.example/",
        assignedUsername: "verified-user",
        evidence: {
          navigation: [
            { href: "https://social.example/verified-user", text: "verified-user 0 posts", selector: "a:nth-of-type(1)" }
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
    const draft = {
      placementRecipe: {
        placementType: "content",
        fingerprint: "read_blog_family:content",
        contentSubmitUrls: ["/create-blog"],
        publicUrlExamples: ["https://social.example/read-blog/1"]
      }
    };

    expect(buildAuthenticatedPlacementCanarySchema(analysis)).toMatchObject({ kind: "playwright_steps" });
    expect(buildAuthenticatedContentPlacementCanarySchema(analysis, draft, "https://social.example/")).toBeNull();
  });

  it("builds a generic authenticated profile canary from exact selectors and an observed public profile href", () => {
    const resolved = resolveAuthenticatedPlacementCanary({
      analysis: fixtureProfilePlacementAnalysis(true),
      draftSchema: null,
      siteUrl: "https://fixture.example/"
    });

    expect(resolved?.canaryMode).toBe("profile");
    expect(resolved?.schema.steps).toEqual(expect.arrayContaining([
      { action: "goto", url: "https://fixture.example/settings/profile" },
      { action: "fill", selector: "#bio", value: "{{description}}" },
      { action: "fill", selector: "#website", value: "{{targetUrl}}" },
      { action: "click", selector: "button[type='submit']" },
      { action: "goto", url: "https://fixture.example/u/fixtureuser" },
      { action: "assertPageContains", value: "{{targetUrl}}" }
    ]));
    expect(validateScenarioSchema(resolved!.schema)).toEqual([]);
  });

  it("keeps generic authenticated profile placement unsupported without an observed public profile href", () => {
    const analysis = fixtureProfilePlacementAnalysis(false);

    expect(buildAuthenticatedPlacementCanarySchema(analysis)).toBeNull();
    expect(resolveAuthenticatedPlacementCanary({
      analysis,
      draftSchema: null,
      siteUrl: "https://fixture.example/"
    })).toBeNull();
  });
});

function exactMybbRegistrationMap(baseUrl: string) {
  return {
    extendedRegistration: {
      kind: "mybb_standard_image_captcha_v1",
      registrationUrl: `${baseUrl}member.php?action=register`,
      agreementActionUrl: `${baseUrl}member.php`,
      registrationFormSelector: "form[action='member.php']:has(input[name='action'][value='do_register'])",
      agreementFormSelector: "form[action='member.php']:has(input[name='action'][value='register'])",
      agreementSubmitSelector: "input[name='agree'][type='submit']",
      agreementRequired: true,
      usernameSelector: "input[name='username']",
      emailSelector: "input[name='email']",
      emailConfirmationSelector: "input[name='email2']",
      passwordSelector: "input[name='password']",
      passwordConfirmationSelector: "input[name='password2']",
      captchaImageSelector: "img[src*='captcha.php?action=regimage']",
      captchaResponseSelector: "input[name='imagestring']",
      submitSelector: "input[name='regsubmit'][type='submit']"
    },
    submit: {
      selector: "input[name='agree'][type='submit']",
      evidence: ["form action=member.php", "input action=register", "mybb agreement form observed"]
    }
  };
}

function exactOssnRegistrationMap(baseUrl: string) {
  const registrationUrl = new URL(baseUrl).toString();
  const actionUrl = new URL("action/user/register", registrationUrl).toString();
  return {
    registrationUrl,
    fields: {
      email: { source: "detected", selector: "input[name='email']" },
      password: { source: "detected", selector: "input[name='password']" },
      username: { source: "detected", selector: "input[name='firstname']" }
    },
    submit: {
      selector: "#ossn-submit-button",
      evidence: ["form id=ossn-home-signup", `form action=${actionUrl}`]
    },
    extendedRegistration: {
      kind: "ossn_standard_v1",
      registrationActionUrl: actionUrl,
      formSelector: "form#ossn-home-signup",
      firstNameSelector: "input[name='firstname']",
      lastNameSelector: "input[name='lastname']",
      emailSelector: "input[name='email']",
      emailConfirmationSelector: "input[name='email_re']",
      usernameSelector: "input[name='username']",
      passwordSelector: "input[name='password']",
      birthdateSelector: "input[name='birthdate']",
      genderSelector: "input[name='gender']",
      submitSelector: "#ossn-submit-button"
    }
  };
}

function commentsaProfileAnalysis(override: Record<string, unknown> = {}) {
  const base = {
    registrationProbe: {
      status: "registered",
      profileUrl: "https://comments-fixture-a.example/home/notifications/",
      assignedUsername: "commentsacsppaipax",
      evidence: {
        url: "https://comments-fixture-a.example/home/notifications/",
        navigation: []
      }
    },
    registrationMap: {
      version: 1,
      mode: "registration",
      registrationUrl: "https://comments-fixture-a.example/profile/signup/",
      fields: {
        username: { selector: "input[name='display_name']", source: "detected" },
        email: { selector: "input[name='email']", source: "detected" },
        password: { selector: "input[name='password']", source: "detected" }
      },
      submit: { selector: "#signup-button", evidence: ["form id=login-form"] },
      genericExactRegistration: {
        version: 1,
        kind: "generic_exact_registration_token_captcha_v2",
        captcha: "required",
        registrationUrl: "https://comments-fixture-a.example/profile/signup/",
        observedUrl: "https://comments-fixture-a.example/profile/signup/",
        observedAt: "2026-07-20T09:00:00.000Z",
        formSelector: "form#login-form",
        formAction: "https://comments-fixture-a.example/profile/signup/",
        emailSelector: "input[name='email']",
        passwordSelector: "input[name='password']",
        passwordConfirmationSelector: null,
        usernameSelector: "input[name='display_name']",
        requiredCheckboxSelectors: ["input[name='age-declaration']", "input[name='tos']", "input[name='privacy-policy']"],
        submitSelector: "#signup-button",
        publicSurfaceExampleUrl: "https://comments-fixture-a.example/by/veriflow/about/",
        tokenCaptcha: {
          version: 1,
          kind: "recaptcha_v2",
          siteKey: "site-key",
          siteKeySelector: "form#login-form .g-recaptcha[data-sitekey]",
          responseSelector: "form#login-form textarea[name='g-recaptcha-response']",
          observedAt: "2026-07-20T09:00:00.000Z",
          formHash: "hash"
        }
      }
    },
    authenticatedMapping: {
      status: "mapped",
      evidence: {
        url: "https://comments-fixture-a.example/home/settings/profile/",
        fields: [
          { tag: "input", type: "text", name: "about", label: "Biography", selector: "#settings-bio" },
          { tag: "input", type: "text", name: "url", label: "Website", selector: "#settings-website" }
        ],
        navigation: [
          { selector: ".nav__lnk", text: "", href: "https://comments-fixture-a.example/by/commentsacsppaipax/" },
          { selector: ".button-padding-wider", text: "Save" }
        ]
      }
    },
    authenticatedPlacementMap: {
      status: "selectors_observed",
      profileUrl: "https://comments-fixture-a.example/home/settings/profile/",
      fields: {
        description: { selector: "#settings-bio", name: "about", label: "Biography", source: "authenticated_evidence" },
        link: { selector: "#settings-website", name: "url", label: "Website", source: "authenticated_evidence" }
      },
      controls: {
        submit: { selector: ".button-padding-wider", text: "Save", source: "authenticated_evidence" }
      },
      navigation: [
        { selector: ".nav__lnk", href: "https://comments-fixture-a.example/by/commentsacsppaipax/" },
        { selector: ".button-padding-wider", text: "Save" }
      ]
    }
  };
  return {
    ...base,
    ...override,
    authenticatedMapping: {
      ...base.authenticatedMapping,
      ...(override.authenticatedMapping as Record<string, unknown> | undefined)
    },
    authenticatedPlacementMap: {
      ...base.authenticatedPlacementMap,
      ...(override.authenticatedPlacementMap as Record<string, unknown> | undefined)
    }
  };
}

function communityaProfileAnalysis() {
  return {
    registrationProbe: {
      status: "registered",
      profileUrl: "https://community-fixture-a.example/mycommunity/",
      assignedUsername: "neutral-owner",
      evidence: { url: "https://community-fixture-a.example/mycommunity/" }
    },
    registrationMap: {
      registrationUrl: "https://community-fixture-a.example/register/entry/member",
      fields: {
        email: { source: "detected", selector: "input[name='reg_email']" },
        password: { source: "detected", selector: "input[name='reg_password']" }
      },
      submit: { selector: "#submitRegistration", evidence: ["form id=register_form"] }
    },
    authenticatedMapping: {
      status: "mapped",
      evidence: {
        url: "https://community-fixture-a.example/mycommunity/p-basic-info",
        fields: [
          { tag: "textarea", name: "about_me", selector: "#about_me" },
          { tag: "input", name: "last_name", selector: "input[name='last_name']", required: false },
          { tag: "input", name: "address_zipcode", selector: "input[name='address_zipcode']", required: false }
        ],
        navigation: [
          { text: "My Profile", href: "https://community-fixture-a.example/mycommunity/p-basic-info#collapseOne", selector: "a:nth-of-type(1)" },
          { text: "View Profile", href: "https://community-fixture-a.example/user/240772", selector: "a:nth-of-type(1)" },
          { text: "Edit my Profile", href: "https://community-fixture-a.example/mycommunity/p-basic-info", selector: "a:nth-of-type(1)" },
          { text: "Submit", selector: "button[type='submit']" }
        ]
      }
    }
  };
}

function fixtureProfilePlacementAnalysis(withPublicProfile: boolean) {
  return {
    registrationProbe: {
      status: "registered",
      profileUrl: "https://fixture.example/settings/profile",
      assignedUsername: "fixtureuser",
      evidence: {
        url: "https://fixture.example/settings/profile",
        navigation: []
      }
    },
    authenticatedMapping: {
      status: "mapped",
      discoveryVersion: 2,
      evidence: {
        url: "https://fixture.example/settings/profile",
        fields: [
          { selector: "#bio", name: "bio", label: "Bio" },
          { selector: "#website", name: "website", label: "Website" }
        ],
        navigation: withPublicProfile
          ? [{ selector: "a[data-testid='view-profile-link']", text: "View profile", href: "https://fixture.example/u/fixtureuser" }]
          : []
      }
    },
    authenticatedPlacementMap: {
      status: "selectors_observed",
      profileUrl: "https://fixture.example/settings/profile",
      fields: {
        description: { selector: "#bio", name: "bio", label: "Bio", source: "authenticated_evidence" },
        link: { selector: "#website", name: "website", label: "Website", source: "authenticated_evidence" }
      },
      controls: {
        submit: { selector: "button[type='submit']", text: "Save profile", source: "authenticated_evidence" }
      },
      navigation: withPublicProfile
        ? [{ selector: "a[data-testid='view-profile-link']", text: "View profile", href: "https://fixture.example/u/fixtureuser" }]
        : []
    }
  };
}

function forumTextProfileAnalysis() {
  return {
    registrationProbe: {
      status: "registered",
      profileUrl: "https://forum.example/user/verified-owner/",
      assignedUsername: "verified-owner",
      evidence: {
        url: "https://forum.example/user/verified-owner/",
        navigation: [
          { href: "https://forum.example/user/verified-owner/", text: "verified-owner", selector: "a:nth-of-type(1)" }
        ]
      }
    },
    registrationMap: {
      registrationUrl: "https://forum.example/authenticate/register/",
      fields: {
        email: { source: "detected", selector: "input[name='registerEmail']" },
        password: { source: "detected", selector: "input[name='registerPassword']" },
        passwordConfirmation: { source: "detected", selector: "input[name='registerPasswordConfirm']" },
        username: { source: "detected", selector: "input[name='registerUsername']" }
      },
      submit: {
        selector: "input[name='submitRegister']",
        evidence: ["form id=registerForm", "form action=/authenticate/register/"]
      }
    },
    authenticatedMapping: {
      status: "mapped",
      discoveryVersion: 2,
      evidence: {
        url: "https://forum.example/account/profile/",
        fields: [
          { tag: "textarea", type: "textarea", name: "profileText", selector: "#profileText" },
          { tag: "textarea", type: "textarea", name: "profileSignature", selector: "#profileSignature" }
        ],
        navigation: [
          { href: "https://forum.example/user/verified-owner/", text: "verified-owner", selector: "a:nth-of-type(1)" },
          { href: "https://forum.example/user/verified-owner/", text: "View Profile", selector: "a:nth-of-type(1)" },
          { text: "Update Profile", selector: "#submitEditProfile" }
        ]
      }
    }
  };
}

function makerHubAboutProfileAnalysis() {
  return {
    registrationProbe: {
      status: "registered",
      profileUrl: "https://maker-hub.example/",
      assignedUsername: "verified-owner",
      evidence: { url: "https://maker-hub.example/" }
    },
    registrationMap: {
      registrationUrl: "https://maker-hub.example/users/sign_up",
      fields: {
        email: { source: "detected", selector: "input[name='user[email]']" },
        password: { source: "detected", selector: "input[name='user[password]']" },
        username: { source: "detected", selector: "input[name='user[screen_name]']" }
      },
      submit: {
        selector: "#sign_up_submit",
        evidence: ["form id=new_user_sign_up_form", "form action=/users"]
      }
    },
    authenticatedMapping: {
      status: "mapped",
      discoveryVersion: 2,
      evidence: {
        url: "https://maker-hub.example/profile/edit",
        fields: [
          { tag: "textarea", type: "textarea", name: "user[about]", selector: "#user_about" },
          { tag: "input", type: "text", name: "user[x]", selector: "#user_x" }
        ],
        navigation: [
          { href: "https://maker-hub.example/verified-owner", text: "verified-owner", selector: "a:nth-of-type(2)" },
          { href: "https://maker-hub.example/verified-owner", text: "My Profile", selector: "a:nth-of-type(2)" },
          { text: "Save", selector: "input[name='commit']" }
        ]
      }
    }
  };
}
