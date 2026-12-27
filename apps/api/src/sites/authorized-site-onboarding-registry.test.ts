import { describe, expect, it } from "vitest";
import {
  AuthorizedSiteOnboardingRegistryError,
  parseAuthorizedSiteOnboardingRegistry
} from "./authorized-site-onboarding-registry";

function entry(index = 1) {
  return {
    url: `https://site-${index}.authorized.example/blog`,
    evidenceType: "written-permission",
    evidenceReference: `agreement:${index}`,
    scope: ["content:publish", "automation:execute"],
    cmsFamily: "wordpress",
    authMethod: "application_password",
    credentialVaultRef: `vault://veriflow/sites/site-${index}/wordpress`,
    apiBaseUrl: `https://site-${index}.authorized.example`
  };
}

describe("authorized site onboarding registry", () => {
  it("validates a 501-site permission and CMS binding registry", () => {
    const parsed = parseAuthorizedSiteOnboardingRegistry({
      schemaVersion: 1,
      source: "managed portfolio agreement 2026-07",
      entries: Array.from({ length: 501 }, (_, index) => entry(index + 1))
    });

    expect(parsed.apply).toBe(false);
    expect(parsed.entries).toHaveLength(501);
    expect(parsed.entries[0]).toMatchObject({
      domain: "site-1.authorized.example",
      cmsFamily: "wordpress",
      authMethod: "application_password"
    });
    expect(parsed.digest).toMatch(/^[a-f0-9]{64}$/);
  });

  it("uses an order-independent digest and excludes the apply flag", () => {
    const input = { schemaVersion: 1, source: "portfolio", entries: [entry(2), entry(1)] };
    const first = parseAuthorizedSiteOnboardingRegistry(input);
    const second = parseAuthorizedSiteOnboardingRegistry({ ...input, apply: true, entries: [...input.entries].reverse() });
    expect(first.digest).toBe(second.digest);
  });

  it("accepts explicit forum action scopes through the existing permission registry", () => {
    const parsed = parseAuthorizedSiteOnboardingRegistry({
      schemaVersion: 1,
      source: "forum owner agreement",
      entries: [{
        ...entry(),
        scope: ["content:publish", "automation:execute", "thread:reply", "topic:create"]
      }]
    });

    expect(parsed.entries[0]?.scope).toEqual([
      "automation:execute",
      "content:publish",
      "thread:reply",
      "topic:create"
    ]);
  });

  it.each([
    ["raw password", { ...entry(), password: "not-allowed" }, "entry"],
    ["raw token", { ...entry(), token: "not-allowed" }, "entry"],
    ["vault query", { ...entry(), credentialVaultRef: "vault://sites/one?token=secret" }, "credentialVaultRef"],
    ["credential embedded in vault ref", { ...entry(), credentialVaultRef: "vault://user:password@sites/one" }, "credentialVaultRef"],
    ["wrong auth", { ...entry(), authMethod: "basic_auth" }, "authMethod"],
    ["missing permission scope", { ...entry(), scope: ["content:create"] }, "scope"],
    ["cross-domain API", { ...entry(), apiBaseUrl: "https://attacker.example/api" }, "apiBaseUrl"],
    ["sibling API host", { ...entry(), apiBaseUrl: "https://evil.site-1.authorized.example/api" }, "apiBaseUrl"],
    ["HTTP URL", { ...entry(), url: "http://site-1.authorized.example" }, "url"]
  ])("rejects %s", (_name, invalidEntry, expectedField) => {
    expect(() => parseAuthorizedSiteOnboardingRegistry({ schemaVersion: 1, source: "portfolio", entries: [invalidEntry] }))
      .toThrow(AuthorizedSiteOnboardingRegistryError);
    try {
      parseAuthorizedSiteOnboardingRegistry({ schemaVersion: 1, source: "portfolio", entries: [invalidEntry] });
    } catch (error) {
      expect((error as AuthorizedSiteOnboardingRegistryError).issues).toEqual(
        expect.arrayContaining([expect.objectContaining({ field: expectedField })])
      );
    }
  });

  it("rejects raw secret-shaped top-level fields", () => {
    expect(() => parseAuthorizedSiteOnboardingRegistry({
      schemaVersion: 1,
      source: "portfolio",
      entries: [entry()],
      apiKey: "must-not-be-accepted"
    } as never)).toThrow(AuthorizedSiteOnboardingRegistryError);
  });

  it("accepts schema v2 ownership proof references but forbids client-supplied evidence fields", () => {
    const parsed = parseAuthorizedSiteOnboardingRegistry({
      schemaVersion: 2,
      source: "verified domain portfolio",
      entries: [{
        url: "https://www.authorized.example/blog",
        ownershipChallengeId: "challenge-12345678",
        cmsFamily: "wordpress",
        authMethod: "application_password",
        credentialVaultRef: "vault://veriflow/sites/authorized/wordpress"
      }]
    });

    expect(parsed.entries[0]).toMatchObject({
      domain: "authorized.example",
      ownershipChallengeId: "challenge-12345678",
      evidenceType: "site-owner-approved"
    });
    expect(() => parseAuthorizedSiteOnboardingRegistry({
      schemaVersion: 2,
      source: "invalid mixed proof",
      entries: [{
        url: "https://www.authorized.example",
        ownershipChallengeId: "challenge-12345678",
        evidenceType: "owned"
      }]
    })).toThrow(AuthorizedSiteOnboardingRegistryError);
  });
});
