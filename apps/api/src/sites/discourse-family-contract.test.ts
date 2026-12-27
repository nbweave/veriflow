import { describe, expect, it } from "vitest";
import {
  exactDiscourseRegistrationFamilyContract,
  isTypedDiscourseRegistrationContract
} from "./discourse-family-contract";

function exactMap(overrides: Record<string, unknown> = {}) {
  const registrationUrl = "https://community.example/discuss/signup";
  const signupApiUrl = "https://community.example/discuss/u";
  const profilePreferencesUrl = "https://community.example/discuss/my/preferences/profile";
  const publicProfileExampleUrl = "https://community.example/discuss/u/existing-member/summary";
  return {
    version: 1,
    mode: "registration",
    registrationUrl,
    fields: {
      email: { selector: "input#new-account-email", source: "detected" },
      username: { selector: "input#new-account-username", source: "detected" },
      password: { selector: "input#new-account-password", source: "detected" }
    },
    submit: {
      selector: "button#create-account",
      evidence: [
        "form id=new-account",
        "discourse standard signup form observed",
        `discourse signup api=${signupApiUrl}`,
        `discourse public profile=${publicProfileExampleUrl}`
      ]
    },
    discoveredEntryLinks: [{
      url: publicProfileExampleUrl,
      evidence: "discourse public profile surface observed"
    }],
    extendedRegistration: {
      kind: "discourse_standard_signup_v1",
      signupApiUrl,
      profilePreferencesUrl,
      publicProfileExampleUrl,
      formSelector: "form#new-account",
      emailSelector: "input#new-account-email",
      usernameSelector: "input#new-account-username",
      passwordSelector: "input#new-account-password",
      submitSelector: "button#create-account"
    },
    ...overrides
  };
}

describe("strict Discourse registration contract", () => {
  it("accepts only the observed same-origin signup and public profile surface", () => {
    const contract = exactDiscourseRegistrationFamilyContract(exactMap());

    expect(contract).toMatchObject({
      registrationUrl: "https://community.example/discuss/signup",
      signupApiUrl: "https://community.example/discuss/u",
      profilePreferencesUrl: "https://community.example/discuss/my/preferences/profile",
      publicProfileExampleUrl: "https://community.example/discuss/u/existing-member/summary"
    });
    expect(contract?.publicProfileUrl("new.member-1")).toBe(
      "https://community.example/discuss/u/new.member-1/summary"
    );
    expect(contract?.publicProfileUrl("../unsafe")).toBeNull();
    expect(isTypedDiscourseRegistrationContract(exactMap())).toBe(true);
  });

  it.each([
    ["cross-origin signup endpoint", (map: any) => { map.extendedRegistration.signupApiUrl = "https://evil.example/discuss/u"; }],
    ["wrong public route", (map: any) => { map.extendedRegistration.publicProfileExampleUrl = "https://community.example/discuss/u/member"; }],
    ["fallback email field", (map: any) => { map.fields.email.source = "fallback"; }],
    ["generic submit button", (map: any) => { map.submit.selector = "button[type='submit']"; }]
  ])("fails closed for %s", (_name, mutate) => {
    const map = exactMap();
    mutate(map);
    expect(exactDiscourseRegistrationFamilyContract(map)).toBeNull();
  });

  it("requires the explicit public profile observation rather than a route-shaped URL", () => {
    const map = exactMap();
    map.discoveredEntryLinks = [];
    expect(exactDiscourseRegistrationFamilyContract(map)).toBeNull();
  });
});
