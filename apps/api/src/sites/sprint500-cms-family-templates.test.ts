import { describe, expect, it } from "vitest";
import {
  applySprint500CmsFamilyTemplate,
  detectSprint500CmsFamily,
  loadSprint500CmsTemplates,
  type Sprint500CmsTemplateCandidate
} from "./sprint500-cms-family-templates";

const NOW = new Date("2026-07-23T05:00:00.000Z");

describe("Sprint500 CMS family templates", () => {
  it("loads the three requested family JSON templates", () => {
    const templates = loadSprint500CmsTemplates();
    expect(Object.keys(templates).sort()).toEqual(["phpbb", "wordpress", "xenforo"]);
    expect(templates.xenforo.directRegistrationExecutable).toBe(true);
    expect(templates.phpbb.directRegistrationExecutable).toBe(true);
    expect(templates.wordpress.directRegistrationExecutable).toBe(false);
  });

  it("applies XenForo registration, login and placement maps as executable detected contracts", () => {
    const result = applySprint500CmsFamilyTemplate(xenforoCandidate(), undefined, { now: NOW });
    expect(result).toMatchObject({
      matched: true,
      family: "xenforo",
      registrationMapApplied: true,
      registrationAdmissionReady: true,
      loginMapApplied: true,
      placementMapApplied: true,
      placementSurfaceId: "xenforo-account-details-profile-fields"
    });
    expect(result.analysis).toMatchObject({
      admissionStatus: "ready_no_captcha",
      registrationMap: {
        registrationUrl: "https://forum.example/community/register/",
        fields: {
          email: { source: "detected" },
          password: { source: "detected" }
        }
      },
      loginMap: {
        loginUrl: "https://forum.example/community/login/",
        fields: {
          email: { selector: "input[name='login']", source: "detected" },
          password: { source: "detected" }
        }
      },
      sprint500Placement: {
        status: "placement_map_ready",
        placementMap: {
          mode: "authenticated_placement",
          platformFamily: "xenforo",
          entryUrl: "https://forum.example/community/account/account-details",
          fields: { url: { source: "detected", payload: "targetUrl" } }
        }
      }
    });
  });

  it("preserves phpBB subdirectory installs and uses username-over-email login overwrite", () => {
    const result = applySprint500CmsFamilyTemplate(phpbbCandidate(), undefined, { now: NOW });
    expect(result.registrationAdmissionReady).toBe(true);
    expect(result.analysis).toMatchObject({
      registrationMap: { registrationUrl: "https://board.example/forum/ucp.php?mode=register" },
      loginMap: {
        loginUrl: "https://board.example/forum/ucp.php?mode=login",
        fields: {
          email: { selector: "input[name='username']" },
          username: { selector: "input[name='username']", optional: true }
        }
      },
      sprint500Placement: {
        placementMap: {
          entryUrl: "https://board.example/forum/ucp.php?i=ucp_profile&mode=profile_info",
          fields: { url: { selector: "input[name='website']" } }
        }
      }
    });
  });

  it("does not mark WordPress core registration as ready without password flow support", () => {
    const result = applySprint500CmsFamilyTemplate(wordpressCandidate(), undefined, { now: NOW });
    expect(result).toMatchObject({
      matched: true,
      family: "wordpress",
      reason: "registration_not_direct",
      registrationMapApplied: false,
      registrationAdmissionReady: false,
      loginMapApplied: true,
      placementMapApplied: true
    });
    expect(result.analysis?.admissionStatus).toBeUndefined();
    expect(result.analysis).toMatchObject({
      loginMap: { loginUrl: "https://blog.example/wp-login.php" },
      sprint500Placement: {
        status: "placement_map_ready",
        placementMap: {
          entryUrl: "https://blog.example/wp-admin/profile.php",
          fields: { url: { selector: "input#url[name='url']" } }
        }
      }
    });
  });

  it("marks BuddyPress as direct WordPress-family registration when fingerprinted", () => {
    const result = applySprint500CmsFamilyTemplate(buddyPressCandidate(), undefined, { now: NOW });
    expect(result).toMatchObject({
      matched: true,
      family: "wordpress",
      registrationMapApplied: true,
      registrationAdmissionReady: true
    });
    expect(result.analysis).toMatchObject({
      admissionStatus: "ready_no_captcha",
      registrationMap: {
        registrationUrl: "https://community.example/register/",
        fields: {
          password: { selector: "input#signup_password[name='signup_password']" },
          passwordConfirmation: { selector: "input#signup_password_confirm[name='signup_password_confirm']" }
        }
      }
    });
  });

  it("does not overwrite already successful placement", () => {
    const result = applySprint500CmsFamilyTemplate(xenforoCandidate({
      analysis: {
        engine: "xenforo",
        registrationMap: {
          registrationUrl: "https://forum.example/register/",
          observedForumRegistration: { kind: "xenforo_standard_v1" }
        },
        sprint500Placement: { status: "placement_succeeded" }
      }
    }), undefined, { now: NOW });
    expect(result).toMatchObject({
      matched: false,
      family: "xenforo",
      reason: "placement_already_succeeded"
    });
    expect(result.analysis).toBeNull();
  });

  it("detects families from typed analysis evidence", () => {
    expect(detectSprint500CmsFamily(xenforoCandidate())).toBe("xenforo");
    expect(detectSprint500CmsFamily(phpbbCandidate())).toBe("phpbb");
    expect(detectSprint500CmsFamily(wordpressCandidate())).toBe("wordpress");
    expect(detectSprint500CmsFamily({
      id: "none",
      domain: "plain.example",
      url: "https://plain.example/",
      status: "added",
      analysis: {}
    })).toBeNull();
  });
});

function xenforoCandidate(overrides: Partial<Sprint500CmsTemplateCandidate> = {}): Sprint500CmsTemplateCandidate {
  return {
    id: "xf-1",
    domain: "forum.example",
    url: "https://forum.example/community/",
    status: "added",
    analysis: {
      engine: "xenforo",
      registrationMap: {
        registrationUrl: "https://forum.example/community/register/",
        observedForumRegistration: { kind: "xenforo_standard_v1" }
      }
    },
    site: { automationAllowed: true, status: "candidate" },
    ...overrides
  };
}

function phpbbCandidate(): Sprint500CmsTemplateCandidate {
  return {
    id: "phpbb-1",
    domain: "board.example",
    url: "https://board.example/forum/",
    status: "added",
    analysis: {
      engine: "phpbb",
      registrationMap: {
        registrationUrl: "https://board.example/forum/ucp.php?mode=register",
        observedForumRegistration: { kind: "phpbb3_standard_v1" }
      }
    },
    site: { automationAllowed: true, status: "candidate" }
  };
}

function wordpressCandidate(): Sprint500CmsTemplateCandidate {
  return {
    id: "wp-1",
    domain: "blog.example",
    url: "https://blog.example/",
    status: "added",
    analysis: {
      engine: "wordpress",
      registrationMap: {
        registrationUrl: "https://blog.example/wp-login.php?action=register",
        extendedRegistration: { kind: "wordpress_standard_password_reset_v1" }
      }
    },
    site: { automationAllowed: true, status: "candidate" }
  };
}

function buddyPressCandidate(): Sprint500CmsTemplateCandidate {
  return {
    id: "bp-1",
    domain: "community.example",
    url: "https://community.example/members/demo/",
    status: "added",
    analysis: {
      engine: "wordpress",
      family: "buddypress",
      registrationMap: {
        registrationUrl: "https://community.example/register/",
        extendedRegistration: { kind: "wordpress_buddypress_standard_v1" }
      }
    },
    site: { automationAllowed: true, status: "candidate" }
  };
}
