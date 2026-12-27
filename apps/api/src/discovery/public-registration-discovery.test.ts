import { describe, expect, it } from "vitest";
import {
  PUBLIC_REGISTRATION_DISCOVERY_QUERY_GROUPS,
  publicRegistrationDiscoveryQueries
} from "./public-registration-discovery";

const SUPPORTED_EXACT_FAMILY_MARKERS = [
  "powered by wordpress",
  "buddypress",
  "powered by phpbb",
  "powered by mybb",
  "discuz!",
  "xenforo",
  "simple machines forum",
  "datalife engine",
  "powered by discourse",
  "drupal",
  "elgg",
  "open source social network",
  "socialengine"
];

const EXACT_ROUTE_FOOTPRINTS = [
  "inurl:wp-login.php?action=register",
  "inurl:wp-signup.php",
  "inurl:register \"buddypress\"",
  "inurl:ucp.php?mode=register",
  "inurl:profile.php?mode=register",
  "inurl:member.php?action=register",
  "inurl:member.php?mod=register",
  "inurl:register \"xenforo\"",
  "inurl:index.php?action=register",
  "inurl:index.php?do=register \"datalife engine\"",
  "inurl:signup \"powered by discourse\"",
  "inurl:user/register",
  "inurl:account/register",
  "inurl:register \"open source social network\"",
  "inurl:signup \"socialengine\""
];

describe("public registration discovery footprints", () => {
  it("rotates eight bounded, unique 15-query groups without increasing provider volume", () => {
    const flattened = PUBLIC_REGISTRATION_DISCOVERY_QUERY_GROUPS.flat();
    const groupCount = PUBLIC_REGISTRATION_DISCOVERY_QUERY_GROUPS.length;

    expect(groupCount).toBe(8);
    expect(PUBLIC_REGISTRATION_DISCOVERY_QUERY_GROUPS.every((group) => group.length === 15)).toBe(true);
    expect(new Set(flattened).size).toBe(flattened.length);
    expect(publicRegistrationDiscoveryQueries(0)).toEqual([...PUBLIC_REGISTRATION_DISCOVERY_QUERY_GROUPS[0]]);
    expect(publicRegistrationDiscoveryQueries(groupCount)).toEqual([...PUBLIC_REGISTRATION_DISCOVERY_QUERY_GROUPS[0]]);
    expect(publicRegistrationDiscoveryQueries(-1)).toEqual([...PUBLIC_REGISTRATION_DISCOVERY_QUERY_GROUPS[0]]);
  });

  it("keeps every recurring wave family-balanced across exact supported adapters", () => {
    for (const group of PUBLIC_REGISTRATION_DISCOVERY_QUERY_GROUPS) {
      const text = group.join(" ").toLowerCase();
      for (const marker of SUPPORTED_EXACT_FAMILY_MARKERS) expect(text).toContain(marker);
      for (const footprint of EXACT_ROUTE_FOOTPRINTS) expect(text).toContain(footprint);
    }
  });

  it("spreads language and wording variants across the eight balanced waves", () => {
    const variantTerms = [
      '"email" "username"',
      '"email address" "password"',
      '"registration" "confirm password"',
      '"registrieren" "e-mail"',
      '"registrarse" "e-mail"',
      '"inscription" "adresse e-mail"',
      '"регистрация" "электронная почта"',
      '"rejestracja" "e-mail"'
    ];

    for (const [index, term] of variantTerms.entries()) {
      const group = PUBLIC_REGISTRATION_DISCOVERY_QUERY_GROUPS[index].join(" ").toLowerCase();
      expect(group).toContain(term);
    }
  });

  it("uses only exact gate-compatible route signatures, without generic unsupported families", () => {
    const unsupportedFamilies = /(?:invision|wolt?lab|\buna\b|phpfox|oxwall|humhub|vbulletin)/i;
    const genericUnsupportedRoutes = /inurl:(?:registration|join|create-account)\b/i;

    for (const query of PUBLIC_REGISTRATION_DISCOVERY_QUERY_GROUPS.flat()) {
      expect(query).toMatch(/^inurl:/i);
      expect(EXACT_ROUTE_FOOTPRINTS.some((footprint) => query.toLowerCase().includes(footprint))).toBe(true);
      expect(query).not.toMatch(unsupportedFamilies);
      expect(query).not.toMatch(genericUnsupportedRoutes);
      expect(query).not.toMatch(/\bsite:/i);
      expect(query).not.toMatch(/\b(?:https?:\/\/|www\.)/i);
      expect(query.length).toBeLessThanOrEqual(190);
    }
  });

  it("excludes documentation and discussion noise while never using a profile-first route", () => {
    for (const query of PUBLIC_REGISTRATION_DISCOVERY_QUERY_GROUPS.flat()) {
      expect(query).toContain("-docs");
      expect(query).toContain("-tutorial");
      expect(query).toContain("-download");
      expect(query).toContain("-template");
      expect(query).toContain("-module");
      expect(query).toContain("-product");
      expect(query).toContain("-blog");
      expect(query).toContain("-article");
      expect(query).toContain("-help");
      expect(query).toContain("-thread");
      expect(query).toContain("-topic");
      expect(query).toContain("-demo");
      expect(query).not.toMatch(/inurl:(?:memberlist\.php\?mode=viewprofile|home\.php\?mod=space|\/u\/)/i);
    }
  });
});
