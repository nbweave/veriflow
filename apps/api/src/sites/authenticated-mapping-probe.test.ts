import { describe, expect, it } from "vitest";
import { buildAuthenticatedMappingProbeSchema, deriveCommunityProfileMappingRoutes } from "./authenticated-mapping-probe";
import { buildAuthenticatedPlacementMap } from "./authenticated-placement-map";
import { validateScenarioSchema } from "./site-scenario-schema";

describe("authenticated mapping probe schema", () => {
  const communityCases = [
    {
      engine: "phpBB",
      registrationUrl: "https://community.example/forum/ucp.php?mode=register",
      examples: [],
      expected: "https://community.example/forum/ucp.php?i=ucp_profile&mode=profile_info"
    },
    {
      engine: "phpBB2",
      registrationUrl: "https://community.example/forum/profile.php?mode=register",
      examples: ["https://community.example/forum/profile.php?mode=viewprofile&u=42"],
      expected: "https://community.example/forum/profile.php?mode=editprofile"
    },
    {
      engine: "MyBB",
      registrationUrl: "https://community.example/board/member.php?action=register",
      examples: [],
      expected: "https://community.example/board/usercp.php?action=profile"
    },
    {
      engine: "vBulletin",
      registrationUrl: "https://community.example/forums/register.php",
      examples: ["https://community.example/forums/member.php?u=42"],
      expected: "https://community.example/forums/profile.php?do=editprofile"
    },
    {
      engine: "SMF",
      registrationUrl: "https://community.example/forum/index.php?action=register",
      examples: [],
      expected: "https://community.example/forum/index.php?action=profile;area=forumprofile"
    },
    {
      engine: "XenForo",
      registrationUrl: "https://community.example/community/register/",
      examples: ["https://community.example/community/members/example-user.42/"],
      expected: "https://community.example/community/account/account-details"
    },
    {
      engine: "Discourse",
      registrationUrl: "https://community.example/discuss/signup",
      examples: ["https://community.example/discuss/u/example-user/summary"],
      expected: "https://community.example/discuss/my/preferences/profile"
    },
    {
      engine: "Discuz",
      registrationUrl: "https://community.example/bbs/member.php?mod=register",
      examples: [],
      expected: "https://community.example/bbs/home.php?mod=spacecp&ac=profile&op=base"
    }
  ];

  it.each(communityCases)("derives the exact read-only $engine profile mapping route", ({ registrationUrl, examples, expected }) => {
    const schema = buildAuthenticatedMappingProbeSchema({
      registrationProbe: {
        status: "registered",
        profileUrl: "https://community.example/home",
        assignedUsername: "verified-user",
        evidence: { navigation: [] }
      },
      registrationMap: {
        registrationUrl,
        discoveredEntryLinks: examples.map((url) => ({ url, evidence: "linkbuilding_workbook_public_example" }))
      }
    });

    expect(schema?.steps).toEqual(expect.arrayContaining([
      { action: "goto", url: "https://community.example/home" },
      { action: "goto", url: expected },
      { action: "capturePostRegistrationEvidence", maxFields: 40 }
    ]));
    expect(JSON.stringify(schema)).not.toContain('"action":"fill"');
    expect(JSON.stringify(schema)).not.toContain('"action":"click"');
    expect(validateScenarioSchema(schema!)).toEqual([]);
  });

  it("uses a legacy Sprint500 registration checkpoint when profileUrl was not stored yet", () => {
    const schema = buildAuthenticatedMappingProbeSchema({
      registrationProbe: {
        status: "registered",
        currentUrl: "https://legacy.example/account",
        assignedUsername: "legacy-owner",
        evidence: {}
      }
    });

    expect(schema?.steps).toEqual(expect.arrayContaining([
      { action: "goto", url: "https://legacy.example/account" },
      expect.objectContaining({ action: "authenticateWithAssignedCredentials" })
    ]));
    expect(validateScenarioSchema(schema!)).toEqual([]);
  });

  it("prefers an exact community-engine mapping route over generic observed navigation", () => {
    const schema = buildAuthenticatedMappingProbeSchema({
      registrationProbe: {
        status: "registered",
        profileUrl: "https://community.example/forum/index.php",
        evidence: {
          navigation: [
            { text: "Edit Profile", href: "https://community.example/profile/edit", selector: "a.edit" }
          ]
        }
      },
      registrationMap: {
        registrationUrl: "https://community.example/forum/ucp.php?mode=register"
      }
    });

    const destinations = (schema?.steps as Array<Record<string, unknown>>)
      .filter((step) => step.action === "goto")
      .map((step) => step.url);
    expect(destinations).toEqual([
      "https://community.example/forum/index.php",
      "https://community.example/forum/ucp.php?i=ucp_profile&mode=profile_info"
    ]);
    expect(validateScenarioSchema(schema!)).toEqual([]);
  });

  it("uses the exact OSSN home route instead of revisiting a login action endpoint", () => {
    const schema = buildAuthenticatedMappingProbeSchema({
      registrationProbe: {
        status: "registered",
        // Historical generic fresh-login probes captured this action endpoint.
        profileUrl: "https://social.example/action/user/login",
        assignedUsername: "verified-user",
        evidence: { navigation: [] }
      },
      registrationMap: exactOssnRegistrationMap("https://social.example/")
    });

    const steps = schema?.steps as Array<Record<string, unknown>>;
    expect(steps).toEqual(expect.arrayContaining([
      { action: "goto", url: "https://social.example/home" },
      { action: "authenticateWithAssignedCredentials", timeoutMs: 20_000, loginUrl: "https://social.example/login" },
      { action: "capturePostRegistrationEvidence", maxFields: 40 }
    ]));
    expect(steps.some((step) => step.action === "discoverAuthenticatedProfileEditor")).toBe(false);
    expect(JSON.stringify(schema)).not.toContain("/action/user/login");
    expect(validateScenarioSchema(schema!)).toEqual([]);
  });

  it("uses the extended MyBB contract for the prefix-aware profile mapping route", () => {
    const schema = buildAuthenticatedMappingProbeSchema({
      registrationProbe: {
        status: "registered",
        profileUrl: "https://community.example/forum/member.php?action=profile&uid=77",
        assignedUsername: "assigned-owner",
        evidence: { navigation: [] }
      },
      registrationMap: exactMybbRegistrationMap("https://community.example/forum/")
    });
    expect(schema?.steps).toEqual(expect.arrayContaining([
      { action: "goto", url: "https://community.example/forum/member.php?action=login" },
      { action: "goto", url: "https://community.example/forum/usercp.php?action=profile" },
      { action: "capturePostRegistrationEvidence", maxFields: 40 }
    ]));
    const authentication = (schema?.steps as Array<Record<string, unknown>>).find(
      (step) => step.action === "authenticateWithAssignedCredentials"
    );
    // Starting on the exact MyBB login form lets the general safe credential
    // handler inspect and submit it; do not route it through the OSSN-only
    // login action.
    expect(authentication).toEqual({ action: "authenticateWithAssignedCredentials", timeoutMs: 20_000 });
    expect(validateScenarioSchema(schema!)).toEqual([]);
  });

  it("fails closed when exact URL evidence points at multiple community engines", () => {
    const analysis = {
      registrationMap: {
        registrationUrl: "https://community.example/forum/ucp.php?mode=register",
        discoveredEntryLinks: [
          { url: "https://community.example/board/member.php?action=register" }
        ]
      }
    };

    expect(deriveCommunityProfileMappingRoutes(analysis, "https://community.example/home")).toEqual([]);

    expect(deriveCommunityProfileMappingRoutes({
      registrationMap: {
        registrationUrl: "https://community.example/%2564elete/ucp.php?mode=register"
      }
    }, "https://community.example/home")).toEqual([]);
  });

  it("does not treat a bare generic register.php route as vBulletin without a marker or public-profile pair", () => {
    expect(deriveCommunityProfileMappingRoutes({
      registrationMap: { registrationUrl: "https://community.example/register.php" }
    }, "https://community.example/home")).toEqual([]);
  });

  it("does not derive a BuddyPress edit route from another user's public profile", () => {
    expect(deriveCommunityProfileMappingRoutes({
      registrationMap: {
        registrationUrl: "https://community.example/register/",
        discoveredEntryLinks: [{ url: "https://community.example/members/example-user" }]
      }
    }, "https://community.example/home")).toEqual([]);

    expect(deriveCommunityProfileMappingRoutes({
      registrationMap: {
        registrationUrl: "https://community.example/register/",
        discoveredEntryLinks: [{ url: "https://community.example/members/example-user/profile/" }]
      }
    }, "https://community.example/home")).toEqual([]);
  });

  it("ignores exact engine signals from a different origin", () => {
    const analysis = {
      registrationMap: {
        registrationUrl: "https://attacker.example/forum/ucp.php?mode=register",
        discoveredEntryLinks: [
          { url: "https://attacker.example/memberlist.php?mode=viewprofile&u=12" }
        ]
      }
    };

    expect(deriveCommunityProfileMappingRoutes(analysis, "https://community.example/home")).toEqual([]);
  });

  it("rejects a derived route whose application prefix contains an unsafe segment", () => {
    const analysis = {
      registrationMap: {
        registrationUrl: "https://community.example/delete/ucp.php?mode=register"
      }
    };

    expect(deriveCommunityProfileMappingRoutes(analysis, "https://community.example/home")).toEqual([]);
  });

  it("returns no more than two exact same-site GET routes", () => {
    const routes = deriveCommunityProfileMappingRoutes({
      registrationMap: {
        registrationUrl: "https://community.example/forum/ucp.php?mode=register"
      }
    }, "https://community.example/home");

    expect(routes).toHaveLength(2);
    expect(routes.every((route) => new URL(route).origin === "https://community.example")).toBe(true);
  });

  it("accepts an exact DOM platform marker only when the current handler also matches that engine", () => {
    expect(deriveCommunityProfileMappingRoutes({
      pageTitle: "XenForo community",
      registrationProbe: { profileUrl: "https://community.example/forum/forums/general/" }
    }, "https://community.example/forum/forums/general/")).toEqual([
      "https://community.example/forum/account/account-details",
      "https://community.example/forum/account/personal-details"
    ]);

    expect(deriveCommunityProfileMappingRoutes({
      pageTitle: "XenForo community",
      registrationProbe: { profileUrl: "https://community.example/news" }
    }, "https://community.example/news")).toEqual([]);
  });

  it("fails closed when DOM markers identify more than one engine", () => {
    expect(deriveCommunityProfileMappingRoutes({
      pageTitle: "XenForo Discourse migration",
      registrationProbe: { profileUrl: "https://community.example/forums/" }
    }, "https://community.example/forums/")).toEqual([]);

    expect(deriveCommunityProfileMappingRoutes({
      pageTitle: "vBulletin XenForo migration",
      registrationMap: {
        registrationUrl: "https://community.example/register.php?do=register"
      }
    }, "https://community.example/home")).toEqual([]);
  });

  it("builds a no-write mapping probe from a registered account and observed Edit Profile navigation", () => {
    const schema = buildAuthenticatedMappingProbeSchema({
      registrationProbe: {
        status: "registered",
        profileUrl: "https://site.example/account",
        evidence: {
          navigation: [{ text: "Edit Profile", selector: "#edit-profile" }]
        }
      }
    });

    expect(schema).toMatchObject({ kind: "playwright_steps", mappingOnly: true });
    expect(JSON.stringify(schema)).toContain("authenticateWithAssignedCredentials");
    expect(JSON.stringify(schema)).toContain("openAuthenticatedNavigation");
    expect(JSON.stringify(schema)).toContain("Edit Profile");
    expect(JSON.stringify(schema)).not.toContain("targetUrl");
    expect(JSON.stringify(schema)).not.toContain("setContent");
    expect(validateScenarioSchema(schema)).toEqual([]);
  });

  it("opens an observed same-site Edit Profile href directly instead of clicking a fragile generic selector", () => {
    const schema = buildAuthenticatedMappingProbeSchema({
      registrationProbe: {
        status: "registered",
        profileUrl: "https://social.example/home",
        evidence: {
          navigation: [
            { text: "Edit Profile", href: "https://social.example/u/maya/edit", selector: "a:nth-of-type(2)" }
          ]
        }
      }
    });

    expect(schema?.steps).toEqual(expect.arrayContaining([
      { action: "goto", url: "https://social.example/home" },
      { action: "goto", url: "https://social.example/u/maya/edit" }
    ]));
    expect(JSON.stringify(schema)).not.toContain("openAuthenticatedNavigation");
    expect(validateScenarioSchema(schema!)).toEqual([]);
  });

  it("authenticates SocialPortalA from its exact login route and opens Edit My Profile", () => {
    const schema = buildAuthenticatedMappingProbeSchema({
      registrationProbe: {
        status: "registered",
        registrationAdapter: "socialportala_socialengine_optional_name_v2",
        profileUrl: "https://social-fixture-a.example/profile/assigned-owner"
      },
      authenticatedPlacementMap: {
        status: "navigation_only",
        profileUrl: "https://social-fixture-a.example/profile/assigned-owner",
        navigation: [
          { text: "Edit My Profile", href: "https://social-fixture-a.example/members/edit/profile" }
        ]
      }
    });

    expect(schema?.steps).toEqual(expect.arrayContaining([
      { action: "goto", url: "https://social-fixture-a.example/login" },
      { action: "goto", url: "https://social-fixture-a.example/members/edit/profile" }
    ]));
    expect(JSON.stringify(schema)).not.toContain("targetUrl");
    expect(validateScenarioSchema(schema!)).toEqual([]);
  });

  it("opens CommentsA settings/profile from the exact signup contract without writing", () => {
    const schema = buildAuthenticatedMappingProbeSchema({
      registrationProbe: {
        status: "registered",
        profileUrl: "https://comments-fixture-a.example/home/notifications/",
        assignedUsername: "commentsacsppaipax",
        evidence: { navigation: [] }
      },
      registrationMap: exactCommentsARegistrationMap()
    });

    const steps = schema?.steps as Array<Record<string, unknown>>;
    expect(steps).toEqual(expect.arrayContaining([
      { action: "goto", url: "https://comments-fixture-a.example/home/notifications/" },
      { action: "goto", url: "https://comments-fixture-a.example/home/settings/profile/" },
      { action: "capturePostRegistrationEvidence", maxFields: 40 }
    ]));
    expect(JSON.stringify(schema)).not.toMatch(/"action":"(?:fill|click|submitForm)"/);
    expect(validateScenarioSchema(schema!)).toEqual([]);
  });

  it("opens the exact StartupPortalA account editor from its observed public profile without writing", () => {
    const schema = buildAuthenticatedMappingProbeSchema({
      registrationProbe: {
        status: "registered",
        profileUrl: "https://startup-fixture-a.example/investor/setup/profile",
        evidence: { navigation: [] }
      },
      authenticatedMapping: {
        status: "mapped",
        profileUrl: "https://startup-fixture-a.example/neutral-public-profile",
        evidence: {
          navigation: [
            { text: "My Account", href: "https://startup-fixture-a.example/neutral-public-profile", selector: "a:nth-of-type(1)" },
            { text: "Manage Account", href: "https://startup-fixture-a.example/neutral-public-profile#edit-user-modal", selector: "a:nth-of-type(2)" },
            { text: "Account Login", href: "https://startup-fixture-a.example/auth/login", selector: "a:nth-of-type(3)" }
          ]
        }
      }
    });

    expect(schema?.steps).toEqual(expect.arrayContaining([
      { action: "goto", url: "https://startup-fixture-a.example/neutral-public-profile" },
      { action: "openAuthenticatedNavigation", text: "Manage Account", timeoutMs: 10_000 }
    ]));
    expect(JSON.stringify(schema)).not.toContain("targetUrl");
    expect(JSON.stringify(schema)).not.toContain('"action":"fill"');
    expect(validateScenarioSchema(schema!)).toEqual([]);
  });

  it("opens the exact observed CommunityA profile editor without publishing", () => {
    const schema = buildAuthenticatedMappingProbeSchema({
      registrationProbe: {
        status: "registered",
        profileUrl: "https://community-fixture-a.example/mycommunity/",
        assignedUsername: "neutral-user",
        evidence: {
          fields: [
            {
              tag: "div",
              type: "",
              selector: ".emoji-wysiwyg-editor",
              placeholder: "Share your thoughts, photos, URLs..."
            }
          ],
          navigation: []
        }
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
        profileUrl: "https://community-fixture-a.example/mycommunity/",
        evidence: {
          navigation: [
            { text: "My Account", href: "https://community-fixture-a.example/mycommunity/#", selector: "#myAccountButton" },
            { text: "My Profile", href: "https://community-fixture-a.example/mycommunity/#collapseOne", selector: "a:nth-of-type(1)" },
            { text: "POST", selector: "button[type='submit']" }
          ]
        }
      }
    });

    expect(schema?.steps).toEqual(expect.arrayContaining([
      { action: "goto", url: "https://community-fixture-a.example/mycommunity/" },
      { action: "openAuthenticatedNavigation", text: "My Profile", timeoutMs: 10_000 }
    ]));
    expect(JSON.stringify(schema)).not.toContain("targetUrl");
    expect(JSON.stringify(schema)).not.toContain('"action":"fill"');
    expect(validateScenarioSchema(schema!)).toEqual([]);
  });

  it("prefers the exact observed CommunityA basic-info editor URL without clicking or publishing", () => {
    const schema = buildAuthenticatedMappingProbeSchema({
      registrationProbe: {
        status: "registered",
        profileUrl: "https://community-fixture-a.example/mycommunity/",
        assignedUsername: "neutral-user",
        evidence: {
          fields: [
            {
              tag: "div",
              type: "",
              selector: ".emoji-wysiwyg-editor",
              placeholder: "Share your thoughts, photos, URLs..."
            }
          ],
          navigation: []
        }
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
        profileUrl: "https://community-fixture-a.example/mycommunity/",
        evidence: {
          navigation: [
            { text: "My Profile", href: "https://community-fixture-a.example/mycommunity/#collapseOne", selector: "a:nth-of-type(1)" },
            { text: "Edit my Profile", href: "https://community-fixture-a.example/mycommunity/p-basic-info", selector: "a:nth-of-type(2)" }
          ]
        }
      }
    });

    expect(schema?.steps).toEqual(expect.arrayContaining([
      { action: "goto", url: "https://community-fixture-a.example/mycommunity/p-basic-info" }
    ]));
    expect(JSON.stringify(schema)).not.toContain("openAuthenticatedNavigation");
    expect(JSON.stringify(schema)).not.toContain("targetUrl");
    expect(JSON.stringify(schema)).not.toContain('"action":"fill"');
    expect(JSON.stringify(schema)).not.toContain('"action":"click"');
    expect(validateScenarioSchema(schema!)).toEqual([]);
  });

  it("refuses a cross-site CommunityA edit-profile href and keeps the observed safe navigation fallback", () => {
    const schema = buildAuthenticatedMappingProbeSchema({
      registrationProbe: {
        status: "registered",
        profileUrl: "https://community-fixture-a.example/mycommunity/",
        assignedUsername: "neutral-user",
        evidence: { navigation: [] }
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
        profileUrl: "https://community-fixture-a.example/mycommunity/",
        evidence: {
          navigation: [
            { text: "My Profile", href: "https://community-fixture-a.example/mycommunity/#collapseOne", selector: "a:nth-of-type(1)" },
            { text: "Edit my Profile", href: "https://attacker.example/mycommunity/p-basic-info", selector: "a:nth-of-type(2)" }
          ]
        }
      }
    });

    expect(schema?.steps).toEqual(expect.arrayContaining([
      { action: "goto", url: "https://community-fixture-a.example/mycommunity/" },
      { action: "openAuthenticatedNavigation", text: "My Profile", timeoutMs: 10_000 }
    ]));
    expect(JSON.stringify(schema)).not.toContain("attacker.example");
    expect(JSON.stringify(schema)).not.toContain("targetUrl");
    expect(validateScenarioSchema(schema!)).toEqual([]);
  });

  it("opens the exact observed PhotoPortalA profile editor", () => {
    const schema = buildAuthenticatedMappingProbeSchema({
      registrationProbe: {
        status: "registered",
        profileUrl: "https://photo-fixture-a.example/mypage/top/",
        assignedUsername: "neutral-user",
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
        profileUrl: "https://photo-fixture-a.example/mypage/top/",
        evidence: {
          navigation: [
            { text: "マイプロフィール", href: "https://photo-fixture-a.example/user/top/12345", selector: "a:nth-of-type(1)" },
            { text: "設定", href: "https://photo-fixture-a.example/mypage/edit", selector: "a:nth-of-type(2)" }
          ]
        }
      }
    });

    expect(schema?.steps).toEqual(expect.arrayContaining([
      { action: "goto", url: "https://photo-fixture-a.example/mypage/edit" }
    ]));
    expect(JSON.stringify(schema)).not.toContain("targetUrl");
    expect(validateScenarioSchema(schema!)).toEqual([]);
  });

  it("opens a phpBB2 edit-profile route without its stale session id and verifies the final session", () => {
    const schema = buildAuthenticatedMappingProbeSchema({
      registrationProbe: {
        status: "registered",
        profileUrl: "http://forum.example/login.php?sid=old",
        evidence: {
          navigation: [
            { text: "Profile", href: "http://forum.example/profile.php?mode=editprofile&sid=old" }
          ]
        }
      }
    });

    expect(schema?.steps).toEqual(expect.arrayContaining([
      { action: "goto", url: "http://forum.example/login.php" },
      { action: "goto", url: "http://forum.example/profile.php?mode=editprofile" },
      { action: "verifyAuthenticatedMappingSession", timeoutMs: 15_000 }
    ]));
    expect(JSON.stringify(schema)).not.toContain("editprofile&sid=");
    expect(validateScenarioSchema(schema!)).toEqual([]);
  });

  it("derives a phpBB2 edit-profile route from the exact registration and public-profile map", () => {
    const schema = buildAuthenticatedMappingProbeSchema({
      registrationProbe: {
        status: "registered",
        profileUrl: "https://forum.example/phpBB2/index.php?sid=old",
        assignedUsername: "verified-user",
        evidence: { navigation: [] }
      },
      registrationMap: {
        registrationUrl: "https://forum.example/phpBB2/profile.php?mode=register&agreed=true&sid=old",
        fields: { link: { source: "detected", selector: "input[name='website']" } },
        discoveredEntryLinks: [
          { url: "https://forum.example/phpBB2/profile.php?mode=viewprofile&u=123" }
        ]
      }
    });

    expect(schema?.steps).toEqual(expect.arrayContaining([
      { action: "goto", url: "https://forum.example/phpBB2/index.php" },
      { action: "goto", url: "https://forum.example/phpBB2/profile.php?mode=editprofile" }
    ]));
    expect(validateScenarioSchema(schema!)).toEqual([]);
  });

  it("derives the registered DLE user's public profile from the exact family contract", () => {
    const schema = buildAuthenticatedMappingProbeSchema({
      registrationProbe: {
        status: "registered",
        registrationAdapter: "dle_fresh_login_resume_v1",
        profileUrl: "https://dle.example/",
        assignedUsername: "verified-user",
        evidence: { navigation: [] }
      },
      registrationMap: {
        registrationUrl: "https://dle.example/index.php?do=register",
        fields: {
          email: { source: "detected", selector: "input[name='email']" },
          password: { source: "detected", selector: "input[name='password1']" },
          passwordConfirmation: { source: "detected", selector: "input[name='password2']" },
          username: { source: "detected", selector: "input[name='name']" }
        },
        submit: {
          selector: "button[name='submit']",
          evidence: ["form id=registration", "form name=registration"]
        },
        discoveredEntryLinks: [
          { url: "https://dle.example/user/example/", evidence: "linkbuilding_workbook_public_example" }
        ]
      }
    });

    expect(schema?.steps).toEqual(expect.arrayContaining([
      { action: "goto", url: "https://dle.example/" },
      { action: "goto", url: "https://dle.example/user/verified-user/" },
      { action: "openDleProfileEdit", timeoutMs: 10_000 }
    ]));
    expect(JSON.stringify(schema)).not.toContain("targetUrl");
    expect(validateScenarioSchema(schema!)).toEqual([]);
  });

  it("opens the observed DLE edit control instead of repeatedly deriving the public profile", () => {
    const schema = buildAuthenticatedMappingProbeSchema({
      registrationProbe: {
        status: "registered",
        registrationAdapter: "dle_fresh_login_resume_v1",
        profileUrl: "https://dle.example/",
        assignedUsername: "verified-user",
        evidence: { navigation: [] }
      },
      authenticatedMapping: {
        status: "mapped",
        profileUrl: "https://dle.example/user/verified-user/",
        evidence: {
          navigation: [
            { text: "Continue", href: "https://dle.example/user/verified-user/#", selector: "a.footer-control" },
            { text: "Редактировать", href: "javascript:void(0);", selector: "a.edit-user" }
          ]
        }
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
      }
    });

    expect(schema?.steps).toEqual(expect.arrayContaining([
      { action: "openDleProfileEdit", timeoutMs: 10_000 }
    ]));
    expect(JSON.stringify(schema)).not.toContain("openAuthenticatedNavigation");
    expect((schema?.steps as Array<{ action: string; url?: string }>).filter((step) => step.action === "goto")).toEqual([
      { action: "goto", url: "https://dle.example/" },
      { action: "goto", url: "https://dle.example/user/verified-user/" }
    ]);
    expect(validateScenarioSchema(schema!)).toEqual([]);
  });

  it("maps only the authenticated landing page when no exact profile navigation was observed", () => {
    const schema = buildAuthenticatedMappingProbeSchema({
      registrationProbe: {
        status: "registered",
        profileUrl: "https://site.example/account",
        evidence: { navigation: [{ text: "Continue", selector: "button" }] }
      }
    });

    expect(schema).toMatchObject({ kind: "playwright_steps", mappingOnly: true });
    expect(JSON.stringify(schema)).toContain("authenticateWithAssignedCredentials");
    expect(JSON.stringify(schema)).toContain("capturePostRegistrationEvidence");
    expect(JSON.stringify(schema)).not.toContain("openAuthenticatedNavigation");
    expect(validateScenarioSchema(schema!)).toEqual([]);
  });

  it("lets the guarded login action distinguish a registration CAPTCHA during fresh-login recovery", () => {
    const schema = buildAuthenticatedMappingProbeSchema({
      registrationProbe: {
        status: "registered",
        registrationAdapter: "captcha_registration_fresh_login_resume_v1",
        profileUrl: "https://social.example/register",
        assignedUsername: "verified-user",
        evidence: { navigation: [] }
      }
    });

    expect((schema?.steps as Array<{ action: string }>).map((step) => step.action).slice(0, 2)).toEqual([
      "goto",
      "authenticateWithAssignedCredentials"
    ]);
    expect((schema?.steps as Array<{ action: string; timeoutMs?: number }>)[1]).toMatchObject({ timeoutMs: 240_000 });
    expect(validateScenarioSchema(schema!)).toEqual([]);
  });

  it("uses the provider-backed login action when an authenticated mapping retry failed on CAPTCHA", () => {
    const schema = buildAuthenticatedMappingProbeSchema({
      registrationProbe: {
        status: "registered",
        profileUrl: "https://community.example/register",
        assignedUsername: "verified-user",
        evidence: { navigation: [{ href: "https://community.example/login", text: "Login" }] }
      },
      authenticatedMapping: {
        status: "failed",
        errorType: "captcha",
        reason: "CAPTCHA blocks authenticated mapping"
      }
    });

    const steps = schema?.steps as Array<{ action: string; timeoutMs?: number; allowLoginCaptcha?: boolean }>;
    expect(steps.map((step) => step.action).slice(0, 2)).toEqual(["goto", "authenticateWithAssignedCredentials"]);
    expect(steps[1]).toMatchObject({ timeoutMs: 240_000, allowLoginCaptcha: true });
    expect(validateScenarioSchema(schema!)).toEqual([]);
  });

  it("opens an observed same-site profile URL containing the exact registered username", () => {
    const schema = buildAuthenticatedMappingProbeSchema({
      registrationProbe: {
        status: "registered",
        profileUrl: "https://social.example/",
        assignedUsername: "veriflow9wf0005",
        evidence: {
          navigation: [
            { text: "0 posts", href: "https://social.example/veriflow9wf0005", selector: "a:nth-of-type(1)" },
            { text: "external", href: "https://elsewhere.example/veriflow9wf0005", selector: "a:nth-of-type(2)" }
          ]
        }
      }
    });

    expect(JSON.stringify(schema)).toContain("https://social.example/veriflow9wf0005");
    expect(JSON.stringify(schema)).not.toContain("https://elsewhere.example");
    expect(validateScenarioSchema(schema!)).toEqual([]);
  });

  it("uses a previously mapped exact same-site profile settings URL on the next read-only pass", () => {
    const schema = buildAuthenticatedMappingProbeSchema({
      registrationProbe: {
        status: "registered",
        profileUrl: "https://social.example/",
        assignedUsername: "veriflow9wf0005",
        evidence: { navigation: [] }
      },
      authenticatedMapping: {
        status: "mapped",
        profileUrl: "https://social.example/veriflow9wf0005",
        evidence: {
          navigation: [
            { text: "Add your name", href: "https://social.example/setting/profile-setting", selector: "a:nth-of-type(1)" },
            { text: "External", href: "https://elsewhere.example/settings/profile", selector: "a:nth-of-type(2)" }
          ]
        }
      }
    });

    expect(schema?.steps).toEqual(expect.arrayContaining([
      { action: "goto", url: "https://social.example/" },
      { action: "goto", url: "https://social.example/setting/profile-setting" }
    ]));
    expect(JSON.stringify(schema)).not.toContain("https://elsewhere.example");
    expect(validateScenarioSchema(schema!)).toEqual([]);
  });

  it("reuses the last successful placement map after a later mapping attempt failed", () => {
    const schema = buildAuthenticatedMappingProbeSchema({
      registrationProbe: {
        status: "registered",
        profileUrl: "https://social.example/",
        assignedUsername: "veriflow9wf0005",
        evidence: { navigation: [] }
      },
      authenticatedMapping: {
        status: "failed",
        profileUrl: "https://social.example/veriflow9wf0005"
      },
      authenticatedPlacementMap: {
        status: "navigation_only",
        profileUrl: "https://social.example/veriflow9wf0005",
        navigation: [
          { text: "Add your workplace", href: "https://social.example/setting/profile-setting", selector: "a:nth-of-type(1)" }
        ]
      }
    });

    expect(schema?.steps).toEqual(expect.arrayContaining([
      { action: "goto", url: "https://social.example/" },
      { action: "goto", url: "https://social.example/setting/profile-setting" }
    ]));
    expect(validateScenarioSchema(schema!)).toEqual([]);
  });

  it("does not reuse navigation captured from a false login-page mapping", () => {
    const schema = buildAuthenticatedMappingProbeSchema({
      registrationProbe: {
        status: "registered",
        profileUrl: "https://social.example/home",
        assignedUsername: "veriflow9wf0005",
        evidence: { url: "https://social.example/home", navigation: [] }
      },
      authenticatedMapping: {
        status: "mapped",
        profileUrl: "https://social.example/login",
        evidence: {
          url: "https://social.example/login",
          title: "Sign in",
          fields: [{ selector: "#password", type: "password", name: "password" }],
          navigation: [
            { text: "Edit Profile", href: "https://social.example/login?next=%2Fsettings", selector: "a:nth-of-type(1)" }
          ]
        }
      },
      authenticatedPlacementMap: {
        status: "navigation_only",
        profileUrl: "https://social.example/login",
        fields: {},
        navigation: [
          { text: "Edit Profile", href: "https://social.example/login?next=%2Fsettings", selector: "a:nth-of-type(1)" }
        ]
      }
    });

    expect(schema?.steps).toEqual(expect.arrayContaining([
      { action: "goto", url: "https://social.example/home" },
      { action: "discoverAuthenticatedProfileEditor", maxPages: 5, timeoutMs: 30_000 }
    ]));
    expect(JSON.stringify(schema)).not.toContain("login?next");
    expect(validateScenarioSchema(schema!)).toEqual([]);
  });

  it("prefers an exact observed own basic-settings route over the generic edit landing page", () => {
    const schema = buildAuthenticatedMappingProbeSchema({
      registrationProbe: {
        status: "registered",
        profileUrl: "https://social.example/home",
        assignedUsername: "verified-user",
        evidence: { navigation: [] }
      },
      authenticatedPlacementMap: {
        status: "navigation_only",
        profileUrl: "https://social.example/u/verified-user/edit",
        navigation: [
          { text: "Edit Profile", href: "https://social.example/u/verified-user/edit", selector: "a:nth-of-type(1)" },
          { text: "Basic Settings", href: "https://social.example/u/verified-user/edit?section=basic", selector: "a[name='basic']" },
          { text: "Attacker", href: "https://social.example/u/other-user/edit?section=basic", selector: "a:nth-of-type(3)" }
        ]
      }
    });

    expect(schema?.steps).toEqual(expect.arrayContaining([
      { action: "goto", url: "https://social.example/u/verified-user/edit?section=basic" }
    ]));
    expect(JSON.stringify(schema)).not.toContain("/u/other-user/");
    expect(validateScenarioSchema(schema!)).toEqual([]);
  });

  it("keeps a previously observed authenticated content composer on the landing page", () => {
    const schema = buildAuthenticatedMappingProbeSchema({
      registrationProbe: {
        status: "registered",
        profileUrl: "https://social.example/home",
        assignedUsername: "verified-user",
        evidence: {
          fields: [{ tag: "div", selector: "div:nth-of-type(2)", placeholder: "What's on your mind?" }],
          navigation: [
            { text: "Edit Profile", href: "https://social.example/u/verified-user/edit", selector: "a:nth-of-type(2)" }
          ]
        }
      },
      authenticatedMapping: {
        status: "mapped",
        evidence: {
          url: "https://social.example/u/verified-user/edit?section=basic",
          fields: [{ tag: "input", selector: "input[name='firstname']" }]
        }
      }
    });

    const destinations = (schema?.steps as Array<Record<string, unknown>>)
      .filter((step) => step.action === "goto")
      .map((step) => step.url);
    expect(destinations).toEqual(["https://social.example/home"]);
    expect(JSON.stringify(schema)).not.toContain("section=basic");
    expect(JSON.stringify(schema)).not.toContain("openAuthenticatedNavigation");
    expect(validateScenarioSchema(schema!)).toEqual([]);
  });

  it("maps the exact read-blog composer route without writing to it", () => {
    const schema = buildAuthenticatedMappingProbeSchema({
      registrationProbe: {
        status: "registered",
        profileUrl: "https://social.example/",
        assignedUsername: "verified-user",
        evidence: { fields: [], navigation: [] }
      },
      registrationMap: {
        registrationUrl: "https://social.example/register",
        discoveredEntryLinks: [
          { url: "https://social.example/read-blog/3845", evidence: "linkbuilding_workbook_public_example" }
        ]
      }
    });

    expect(schema?.steps).toEqual(expect.arrayContaining([
      { action: "goto", url: "https://social.example/" },
      { action: "goto", url: "https://social.example/create-blog" },
      { action: "verifyAuthenticatedMappingSession", timeoutMs: 15_000, allowContentCaptcha: true },
      { action: "capturePostRegistrationEvidence", maxFields: 40 }
    ]));
    expect(JSON.stringify(schema)).not.toContain('"action":"fill"');
    expect(JSON.stringify(schema)).not.toContain('"action":"click"');
    expect(JSON.stringify(schema)).not.toContain("[class*='captcha'");
    expect(JSON.stringify(schema)).toContain("iframe[title*='captcha' i]");
    expect((schema?.steps as Array<{ action: string }>).filter((step) => step.action === "manualReviewIfSelector")).toHaveLength(2);
    expect(validateScenarioSchema(schema!)).toEqual([]);
  });

  it("opens the exact CareerPortalA owner-company page read-only after the authenticated activity map proves the account", () => {
    const schema = buildAuthenticatedMappingProbeSchema({
      registrationProbe: {
        status: "registered",
        profileUrl: "https://career-fixture-a.example/secure/activities",
        assignedUsername: "neutral-owner",
        evidence: { url: "https://career-fixture-a.example/secure/activities" }
      },
      registrationMap: {
        registrationUrl: "https://career-fixture-a.example/register/company/job",
        fields: {
          email: { source: "detected", selector: "input[name='email']" },
          password: { source: "detected", selector: "input[name='password']" }
        },
        submit: { selector: "button[name='submit']", evidence: ["form id=registerForm"] },
        discoveredEntryLinks: [{
          url: "https://career-fixture-a.example/blog/sample-brand/sample-article-slug",
          evidence: "linkbuilding_workbook_public_example"
        }]
      },
      authenticatedMapping: {
        status: "mapped",
        evidence: {
          url: "https://career-fixture-a.example/secure/activities",
          fields: [{ tag: "textarea", name: "status", selector: "#status" }],
          navigation: [{ text: "post", selector: "#postStatusBtn" }]
        }
      }
    });

    expect(schema?.steps).toEqual(expect.arrayContaining([
      { action: "goto", url: "https://career-fixture-a.example/secure/activities" },
      { action: "openCareerPortalAOwnedCompany", timeoutMs: 10_000 },
      { action: "verifyAuthenticatedMappingSession", timeoutMs: 15_000 },
      { action: "capturePostRegistrationEvidence", maxFields: 40 }
    ]));
    expect(JSON.stringify(schema)).not.toMatch(/"action":"(?:fill|click|submitForm)"/);
    expect(validateScenarioSchema(schema!)).toEqual([]);
  });

  it("does not derive the CareerPortalA owner route from incomplete or cross-site evidence", () => {
    const analysis = {
      registrationProbe: {
        status: "registered",
        profileUrl: "https://career-fixture-a.example/secure/activities",
        assignedUsername: "neutral-owner",
        evidence: { url: "https://career-fixture-a.example/secure/activities" }
      },
      registrationMap: {
        registrationUrl: "https://career-fixture-a.example/register/company/job",
        fields: {
          email: { source: "detected", selector: "input[name='email']" },
          password: { source: "detected", selector: "input[name='password']" }
        },
        submit: { selector: "button[name='submit']", evidence: ["form id=registerForm"] },
        discoveredEntryLinks: [{
          url: "https://other.example/blog/sample-brand/example",
          evidence: "linkbuilding_workbook_public_example"
        }]
      },
      authenticatedMapping: {
        status: "mapped",
        evidence: {
          url: "https://career-fixture-a.example/secure/activities",
          fields: [{ tag: "textarea", name: "status", selector: "#status" }],
          navigation: [{ text: "post", selector: "#postStatusBtn" }]
        }
      }
    };

    const destinations = (buildAuthenticatedMappingProbeSchema(analysis)?.steps as Array<Record<string, unknown>>)
      .filter((step) => step.action === "goto")
      .map((step) => step.url);
    expect(destinations).toEqual(["https://career-fixture-a.example/secure/activities"]);
    expect(JSON.stringify(buildAuthenticatedMappingProbeSchema(analysis))).not.toContain("openCareerPortalAOwnedCompany");
  });

  it("reuses the last successful CareerPortalA placement map after a later mapping attempt failed", () => {
    const schema = buildAuthenticatedMappingProbeSchema({
      registrationProbe: {
        status: "registered",
        profileUrl: "https://career-fixture-a.example/secure/activities",
        assignedUsername: "neutral-owner",
        evidence: { url: "https://career-fixture-a.example/secure/activities" }
      },
      registrationMap: {
        registrationUrl: "https://career-fixture-a.example/register/company/job",
        fields: {
          email: { source: "detected", selector: "input[name='email']" },
          password: { source: "detected", selector: "input[name='password']" }
        },
        submit: { selector: "button[name='submit']", evidence: ["form id=registerForm"] },
        discoveredEntryLinks: [{
          url: "https://career-fixture-a.example/blog/sample-brand/example",
          evidence: "linkbuilding_workbook_public_example"
        }]
      },
      authenticatedMapping: { status: "failed", reason: "later DOM contract mismatch" },
      authenticatedPlacementMap: buildAuthenticatedPlacementMap({
        status: "mapped",
        profileUrl: "https://career-fixture-a.example/secure/activities",
        evidence: {
          fields: [{ tag: "textarea", name: "status", selector: "#status" }],
          navigation: [{ text: "post", selector: "#postStatusBtn" }]
        }
      })
    });

    expect(schema?.steps).toEqual(expect.arrayContaining([
      { action: "openCareerPortalAOwnedCompany", timeoutMs: 10_000 }
    ]));
    expect(validateScenarioSchema(schema!)).toEqual([]);
  });

  it("accepts the exact legacy normalized CareerPortalA activity map already stored in production", () => {
    const schema = buildAuthenticatedMappingProbeSchema({
      registrationProbe: {
        status: "registered",
        profileUrl: "https://career-fixture-a.example/secure/activities",
        assignedUsername: "neutral-owner",
        evidence: { url: "https://career-fixture-a.example/secure/activities" }
      },
      registrationMap: {
        registrationUrl: "https://career-fixture-a.example/register/company/job",
        fields: {
          email: { source: "detected", selector: "input[name='email']" },
          password: { source: "detected", selector: "input[name='password']" }
        },
        submit: { selector: "button[name='submit']", evidence: ["form id=registerForm"] },
        discoveredEntryLinks: [{
          url: "https://career-fixture-a.example/blog/sample-brand/example",
          evidence: "linkbuilding_workbook_public_example"
        }]
      },
      authenticatedMapping: { status: "failed" },
      authenticatedPlacementMap: {
        version: 1,
        status: "navigation_only",
        observedAt: "2026-07-14T12:29:03.480Z",
        profileUrl: "https://career-fixture-a.example/secure/activities",
        fields: {},
        navigation: [{ selector: "#postStatusBtn", text: "post" }],
        safety: "no_target_write_or_publication"
      }
    });

    expect(schema?.steps).toEqual(expect.arrayContaining([
      { action: "openCareerPortalAOwnedCompany", timeoutMs: 10_000 }
    ]));
    expect(validateScenarioSchema(schema!)).toEqual([]);
  });

  it("uses a cross-site read-blog example only to probe the current exact family registration read-only", () => {
    const schema = buildAuthenticatedMappingProbeSchema({
      registrationProbe: {
        status: "registered",
        profileUrl: "https://celeb.example/",
        assignedUsername: "verified-user",
        evidence: { fields: [], navigation: [] }
      },
      registrationMap: {
        registrationUrl: "https://celeb.example/register",
        fields: {
          email: { selector: "input[name='email']", source: "detected" },
          password: { selector: "input[name='password']", source: "detected" }
        },
        discoveredEntryLinks: [
          { url: "https://sibling.example/read-blog/29307", evidence: "linkbuilding_workbook_public_example" }
        ]
      }
    });

    expect(schema?.steps).toEqual(expect.arrayContaining([
      { action: "goto", url: "https://celeb.example/create-blog" },
      { action: "verifyAuthenticatedMappingSession", timeoutMs: 15_000, allowContentCaptcha: true }
    ]));
    expect(JSON.stringify(schema)).not.toMatch(/"action":"(?:fill|click|submitForm)"/);
    expect(validateScenarioSchema(schema!)).toEqual([]);
  });

  it("maps the read-blog editor when the same site has an exact public example even if a feed composer exists", () => {
    const schema = buildAuthenticatedMappingProbeSchema({
      registrationProbe: {
        status: "registered",
        profileUrl: "https://social.example/",
        assignedUsername: "verified-user",
        evidence: {
          fields: [{ tag: "textarea", name: "postText", selector: "textarea[name='postText']" }],
          navigation: []
        }
      },
      registrationMap: {
        registrationUrl: "https://social.example/register",
        discoveredEntryLinks: [{ url: "https://social.example/read-blog/3845" }]
      }
    });

    const destinations = (schema?.steps as Array<Record<string, unknown>>)
      .filter((step) => step.action === "goto")
      .map((step) => step.url);
    expect(destinations).toEqual(["https://social.example/", "https://social.example/create-blog"]);
    expect(schema?.steps).toEqual(expect.arrayContaining([
      { action: "verifyAuthenticatedMappingSession", timeoutMs: 15_000, allowContentCaptcha: true }
    ]));
    expect(validateScenarioSchema(schema!)).toEqual([]);
  });

  it("keeps a local postText composer when only a sibling site proves the read-blog family", () => {
    const schema = buildAuthenticatedMappingProbeSchema({
      registrationProbe: {
        status: "registered",
        profileUrl: "https://social.example/",
        assignedUsername: "verified-user",
        evidence: {
          fields: [{ tag: "textarea", name: "postText", selector: "textarea[name='postText']" }],
          navigation: []
        }
      },
      registrationMap: {
        registrationUrl: "https://social.example/register",
        fields: {
          email: { selector: "input[name='email']", source: "detected" },
          password: { selector: "input[name='password']", source: "detected" }
        },
        discoveredEntryLinks: [{ url: "https://sibling.example/read-blog/3845" }]
      }
    });

    const destinations = (schema?.steps as Array<Record<string, unknown>>)
      .filter((step) => step.action === "goto")
      .map((step) => step.url);
    expect(destinations).toEqual(["https://social.example/"]);
    expect(validateScenarioSchema(schema!)).toEqual([]);
  });

  it("requires a real registered checkpoint URL", () => {
    expect(buildAuthenticatedMappingProbeSchema({
      registrationProbe: { status: "registered", evidence: { navigation: [] } }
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

function exactCommentsARegistrationMap() {
  return {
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
