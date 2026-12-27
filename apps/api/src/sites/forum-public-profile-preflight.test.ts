import { describe, expect, it } from "vitest";
import {
  classifyAnonymousForumPublicProfileResponse,
  exactForumPublicProfileExamples,
  exactForumPublicProfileGate,
  missingAnonymousForumPublicProfilePreflight
} from "./forum-public-profile-preflight";

describe("exact forum anonymous public-profile preflight", () => {
  it("requires a fresh proof only for exact forum registration adapters", () => {
    expect(exactForumPublicProfileGate(analysis("phpbb3_standard_v1"))).toMatchObject({
      required: true,
      ready: false,
      needsPreflight: true,
      family: "phpbb3"
    });
    expect(exactForumPublicProfileGate(analysis("phpbb3_image_captcha_v1"))).toMatchObject({
      required: true,
      ready: false,
      needsPreflight: true,
      family: "phpbb3"
    });
    expect(exactForumPublicProfileGate(analysis("phpbb3_sortable_board_sortable_captcha_v1"))).toMatchObject({
      required: true,
      ready: false,
      needsPreflight: true,
      family: "phpbb3"
    });
    expect(exactForumPublicProfileGate(analysis("phpbb3_sortable_board_activation_resume_v2"))).toMatchObject({
      required: true,
      ready: false,
      needsPreflight: true,
      family: "phpbb3"
    });
    expect(exactForumPublicProfileGate(analysis("phpbb3_sortable_board_activation_resend_v3"))).toMatchObject({
      required: true,
      ready: false,
      needsPreflight: true,
      family: "phpbb3"
    });
    expect(exactForumPublicProfileGate(analysis("smf_standard_v1"))).toMatchObject({
      required: true,
      ready: false,
      needsPreflight: true,
      family: "smf"
    });
    expect(exactForumPublicProfileGate(analysis("mybb_standard_image_captcha_v1"))).toMatchObject({
      required: true,
      ready: false,
      needsPreflight: true,
      family: "mybb"
    });
    expect(exactForumPublicProfileGate(analysis("discuz_image_captcha_v1"))).toMatchObject({
      required: true,
      ready: false,
      needsPreflight: true,
      family: "discuz"
    });
    expect(exactForumPublicProfileGate(analysis("generic_fresh_login_resume_v1"))).toMatchObject({
      required: false,
      ready: true,
      needsPreflight: false
    });
  });

  it("accepts only a fresh anonymous public result and fails closed on inconclusive evidence", () => {
    const current = new Date();
    expect(exactForumPublicProfileGate({
      ...analysis("phpbb3_standard_v1"),
      anonymousForumPublicProfilePreflight: {
        version: 1,
        family: "phpbb3",
        status: "public",
        checkedAt: current.toISOString(),
        reason: "public"
      }
    })).toMatchObject({ ready: true, needsPreflight: false });

    expect(exactForumPublicProfileGate({
      ...analysis("phpbb3_standard_v1"),
      anonymousForumPublicProfilePreflight: {
        version: 1,
        family: "phpbb3",
        status: "inconclusive",
        checkedAt: current.toISOString(),
        reason: "No profile marker"
      }
    })).toMatchObject({ ready: false, needsPreflight: false, reason: "No profile marker" });
  });

  it("never accepts exact profile markers after a cross-origin redirect", () => {
    expect(classifyAnonymousForumPublicProfileResponse({
      family: "nodebb",
      requestedUrl: "https://forum.example/user/alice",
      finalUrl: "https://evil.example/user/alice",
      httpStatus: 200,
      html: `
        <body class="page-user page-user-alice page-status-200">
          <div class="user-info" data-uid="42"></div>
          <script id="ajaxify-data" type="application/json">{"template":{"name":"account/profile"}}</script>
          <script defer src="/assets/nodebb.min.js?v=1"></script>
        </body>`
    })).toMatchObject({
      status: "inconclusive",
      reason: expect.stringContaining("redirected across origins")
    });
  });

  it("keeps an exact same-origin canonical profile redirect eligible", () => {
    expect(classifyAnonymousForumPublicProfileResponse({
      family: "nodebb",
      requestedUrl: "https://forum.example/user/Alice/",
      finalUrl: "https://forum.example/user/alice",
      httpStatus: 200,
      html: `
        <body class="page-user page-user-alice page-status-200">
          <div data-uid="42" class="user-info"></div>
          <script id="ajaxify-data" type="application/json">{"template":{"name":"account/profile"}}</script>
          <script defer src="/assets/nodebb.min.js?v=1"></script>
        </body>`
    })).toMatchObject({ status: "public" });
  });

  it("classifies redirect, HTTP and explicit-content login walls without submitting anything", () => {
    expect(classifyAnonymousForumPublicProfileResponse({
      family: "phpbb3",
      requestedUrl: "https://forum.example/memberlist.php?mode=viewprofile&u=42",
      finalUrl: "https://forum.example/ucp.php?mode=login",
      httpStatus: 200,
      html: '<form id="login"></form>'
    })).toMatchObject({ status: "login_wall", reason: expect.stringContaining("redirected") });

    expect(classifyAnonymousForumPublicProfileResponse({
      family: "smf",
      requestedUrl: "https://forum.example/index.php?action=profile;u=42",
      finalUrl: "https://forum.example/index.php?action=profile;u=42",
      httpStatus: 403,
      html: ""
    })).toMatchObject({ status: "login_wall", httpStatus: 403 });

    expect(classifyAnonymousForumPublicProfileResponse({
      family: "smf",
      requestedUrl: "https://forum.example/index.php?action=profile;u=42",
      finalUrl: "https://forum.example/index.php?action=profile;u=42",
      httpStatus: 200,
      html: "<main>Only registered members are allowed to access this section.</main>"
    })).toMatchObject({ status: "login_wall", reason: expect.stringContaining("requires login") });
  });

  it("requires exact family profile DOM markers before calling a 200 response public", () => {
    expect(classifyAnonymousForumPublicProfileResponse({
      family: "phpbb3",
      requestedUrl: "https://forum.example/memberlist.php?mode=viewprofile&u=42",
      finalUrl: "https://forum.example/memberlist.php?mode=viewprofile&u=42",
      httpStatus: 200,
      html: '<body class="section-memberlist"><form id="viewprofile"><h2>Viewing profile</h2></form></body>'
    })).toMatchObject({ status: "public" });

    expect(classifyAnonymousForumPublicProfileResponse({
      family: "smf",
      requestedUrl: "https://forum.example/index.php?action=profile;u=42",
      finalUrl: "https://forum.example/index.php?action=profile;u=42",
      httpStatus: 200,
      html: '<div id="profileview">Member profile</div>'
    })).toMatchObject({ status: "public" });

    expect(classifyAnonymousForumPublicProfileResponse({
      family: "phpbb3",
      requestedUrl: "https://forum.example/memberlist.php?mode=viewprofile&u=42",
      finalUrl: "https://forum.example/memberlist.php?mode=viewprofile&u=42",
      httpStatus: 200,
      html: "<main>Generic forum page</main>"
    })).toMatchObject({ status: "inconclusive" });

    expect(classifyAnonymousForumPublicProfileResponse({
      family: "mybb",
      requestedUrl: "https://forum.example/member.php?action=profile&uid=42",
      finalUrl: "https://forum.example/member.php?action=profile&uid=42",
      httpStatus: 200,
      html: '<div id="profile"><table class="profilefields"><tr><td>Member profile</td></tr></table></div>'
    })).toMatchObject({ status: "public" });

    expect(classifyAnonymousForumPublicProfileResponse({
      family: "discuz",
      requestedUrl: "https://forum.example/home.php?mod=space&uid=42",
      finalUrl: "https://forum.example/home.php?mod=space&uid=42",
      httpStatus: 200,
      html: '<div id="ct"><div id="uhd">Member profile</div></div>'
    })).toMatchObject({ status: "public" });
  });

  it("selects only exact same-domain family profile examples", () => {
    const input = {
      domain: "forum.example",
      analysis: {
        admission: { registrationAdapter: "phpbb3_standard_v1" },
        workbookInstructionEvidence: {
          publicUrlExamples: [
            "https://www.forum.example/memberlist.php?mode=viewprofile&u=42",
            "https://evil.example/memberlist.php?mode=viewprofile&u=7",
            "https://forum.example/memberlist.php?mode=viewprofile"
          ]
        }
      },
      draftSchema: { kind: "playwright_steps", steps: [] }
    };
    expect(exactForumPublicProfileExamples(input, "phpbb3")).toEqual([
      "https://www.forum.example/memberlist.php?mode=viewprofile&u=42"
    ]);
  });

  it.each([
    ["mybb", "https://forum.example/member.php?action=profile&uid=42"],
    ["discuz", "https://forum.example/home.php?mod=space&uid=42"],
    ["discuz", "https://forum.example/space-uid-42.html"]
  ] as const)("accepts only the exact %s public-profile route", (family, profileUrl) => {
    const input = {
      domain: "forum.example",
      analysis: {
        admission: { registrationAdapter: family === "mybb" ? "mybb_standard_image_captcha_v1" : "discuz_image_captcha_v1" },
        workbookInstructionEvidence: { publicUrlExamples: [profileUrl, "https://forum.example/profile/alice"] }
      },
      draftSchema: { kind: "playwright_steps", steps: [] }
    };
    expect(exactForumPublicProfileExamples(input, family)).toEqual([profileUrl]);
  });

  it("records a durable fail-closed reason when no exact profile URL exists", () => {
    expect(missingAnonymousForumPublicProfilePreflight("smf", new Date("2026-07-17T12:00:00.000Z"))).toEqual({
      version: 1,
      family: "smf",
      status: "missing_example",
      checkedAt: "2026-07-17T12:00:00.000Z",
      reason: "No exact anonymous smf public-profile URL is available for a GET-only preflight"
    });
  });
});

function analysis(registrationAdapter: string) {
  return { admission: { registrationAdapter } };
}
