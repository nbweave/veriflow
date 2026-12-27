import { describe, expect, it } from "vitest";
import { inspectPublicSurfaceForCensus } from "./public-surface-census";

describe("public surface census", () => {
  it.each([
    ["https://one.example/read-blog/123_demo.html", "<form id='publisher-box-focus'></form>", "wowonder", "read_blog", 0.98],
    ["https://two.example/forums/users/demo/", "<link href='/wp-content/plugins/bbpress/x.css'>", "wordpress_bbpress", "bbpress_profile", 0.98],
    ["https://three.example/memberlist.php?mode=viewprofile&u=4", "<body class='phpbb'>phpBB</body>", "phpbb", "phpbb_profile", 0.98],
    ["https://four.example/member.php?u=4", "<script src='/clientscript/vbulletin_global.js'></script>", "vbulletin", "vbulletin_profile", 0.98],
    ["https://five.example/home.php?mod=space&uid=9", "<meta name='generator' content='Discuz! X3.5'>", "discuz", "discuz_profile", 0.98],
    ["https://six.example/profile/demo", "<script src='/application/modules/Core/externals/scripts/core.js'></script>", "socialengine", "profile_slug", 0.9],
    ["https://seven.example/user/demo", "<script src='/engine/classes/js/dle_js.js'></script>", "datalife_engine", "user_profile", 0.9],
    ["https://eight.example/members/demo", "<div class='ow_site_panel'></div>", "oxwall", "members_profile", 0.9],
    ["https://nine.example/u/demo/summary", "<meta name='generator' content='plain'>", "discourse", "discourse_profile", 0.78]
  ] as const)("classifies %s", (url, html, family, routeClass, confidence) => {
    expect(inspectPublicSurfaceForCensus(url, html)).toMatchObject({
      family,
      routeClass,
      confidence,
      trust: "census_only_not_execution_evidence"
    });
  });

  it("keeps generic route grouping explicitly census-only", () => {
    expect(inspectPublicSurfaceForCensus("https://example.com/profile/demo", "<main>profile</main>"))
      .toEqual({
        version: 1,
        family: "unknown",
        routeClass: "profile_slug",
        confidence: 0.42,
        fingerprint: "public_surface_census:v1:unknown:profile_slug",
        signals: ["route:profile_slug"],
        trust: "census_only_not_execution_evidence"
      });
  });
});
