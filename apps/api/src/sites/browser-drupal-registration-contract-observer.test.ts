import { describe, expect, it } from "vitest";
import {
  hasDrupalPublicProfileMarker,
  selectDrupalPublicProfileUrl
} from "./browser-drupal-registration-contract-observer";

const registrationUrl = "https://community.example/en/user/register";
const candidateUrl = "https://community.example/en/forum/topic/10";

describe("Drupal anonymous public-profile discovery", () => {
  it("uses only an observed same-application numeric user route", () => {
    expect(selectDrupalPublicProfileUrl([
      "https://community.example/en/user/42"
    ], candidateUrl, registrationUrl)).toBe("https://community.example/en/user/42");
  });

  it.each([
    ["cross-origin", ["https://other.example/en/user/42"], candidateUrl],
    ["wrong application prefix", ["https://community.example/user/42"], candidateUrl],
    ["query-bearing route", ["https://community.example/en/user/42?tab=activity"], candidateUrl],
    ["non-numeric user alias", ["https://community.example/en/user/member"], candidateUrl],
    ["registration route", ["https://community.example/en/user/register"], candidateUrl],
    ["cross-origin candidate", ["https://community.example/en/user/42"], "https://www.community.example/en/forum/topic/10"]
  ])("rejects %s", (_reason, hrefs, source) => {
    expect(selectDrupalPublicProfileUrl(hrefs, source, registrationUrl)).toBeNull();
  });

  it("requires an actual profile marker and rejects login-like markup", () => {
    expect(hasDrupalPublicProfileMarker("<article class='profile user-profile'></article>")).toBe(true);
    expect(hasDrupalPublicProfileMarker("<main typeof='schema:Person'></main>")).toBe(true);
    expect(hasDrupalPublicProfileMarker("<form id='user-login-form' class='profile'></form>")).toBe(false);
    expect(hasDrupalPublicProfileMarker("<main>anonymous page</main>")).toBe(false);
  });
});
