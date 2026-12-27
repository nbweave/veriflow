import { describe, expect, it } from "vitest";
import {
  buildDiscoveryExclusionCreatePayload,
  buildDiscoveryExclusionUpdatePayload,
  canManageDiscoveryExclusions,
  discoveryExclusionExpiryState,
  exclusionExpiryPreset,
  expiryInputToIso,
  expiryIsoToInput,
  normalizeDiscoveryExclusionDomain
} from "./discovery-exclusions";

describe("Discovery exclusion UI contract", () => {
  it("allows admin and operator mutations but keeps viewer read-only", () => {
    expect(canManageDiscoveryExclusions("admin")).toBe(true);
    expect(canManageDiscoveryExclusions("operator")).toBe(true);
    expect(canManageDiscoveryExclusions("viewer")).toBe(false);
    expect(canManageDiscoveryExclusions(null)).toBe(false);
  });

  it("builds a trimmed global domain exclusion without leaking project scope", () => {
    expect(buildDiscoveryExclusionCreatePayload({
      scope: "global",
      projectId: "ignored-project",
      targetType: "domain",
      target: " community.example ",
      reason: " policy restricted ",
      expiresAt: ""
    })).toEqual({
      scope: "global",
      domain: "community.example",
      reason: "policy restricted",
      expiresAt: null
    });
  });

  it("builds a project URL exclusion and serializes its expiry", () => {
    const payload = buildDiscoveryExclusionCreatePayload({
      scope: "project",
      projectId: " project-1 ",
      targetType: "url",
      target: "https://community.example/thread/1",
      reason: "duplicate thread",
      expiresAt: "2026-08-01T12:30"
    });
    expect(payload).toMatchObject({
      scope: "project",
      projectId: "project-1",
      url: "https://community.example/thread/1",
      reason: "duplicate thread"
    });
    expect(payload.expiresAt).toBe(new Date("2026-08-01T12:30").toISOString());
  });

  it("rejects incomplete scope, target and reason combinations", () => {
    const base = {
      scope: "project" as const,
      projectId: "",
      targetType: "domain" as const,
      target: "community.example",
      reason: "reason",
      expiresAt: ""
    };
    expect(() => buildDiscoveryExclusionCreatePayload(base)).toThrow("Выберите проект");
    expect(() => buildDiscoveryExclusionCreatePayload({ ...base, projectId: "p1", target: "" })).toThrow("домен или URL");
    expect(() => buildDiscoveryExclusionCreatePayload({ ...base, projectId: "p1", reason: " " })).toThrow("причину");
  });

  it("rejects a URL pasted into the domain control and unsafe URL schemes", () => {
    const draft = {
      scope: "global" as const,
      projectId: "",
      targetType: "domain" as const,
      target: "https://community.example/path",
      reason: "reason",
      expiresAt: ""
    };
    expect(() => buildDiscoveryExclusionCreatePayload(draft)).toThrow("только имя хоста");
    expect(() => buildDiscoveryExclusionCreatePayload({ ...draft, targetType: "url", target: "javascript:alert(1)" })).toThrow("http:// или https://");
  });

  it("canonicalizes IDN domains and the API-compatible www prefix", () => {
    expect(normalizeDiscoveryExclusionDomain(" WWW.Пример.РФ ")).toBe("xn--e1afmkfd.xn--p1ai");
    expect(normalizeDiscoveryExclusionDomain("8.8.8.8")).toBe("8.8.8.8");
    expect(normalizeDiscoveryExclusionDomain("[2606:4700:4700::1111]")).toBe("[2606:4700:4700::1111]");
  });

  it.each([
    "community.example/path",
    "community.example:8443",
    "user@community.example",
    "bad_host.example",
    "localhost",
    "service.local",
    "127.0.0.1",
    "10.20.30.40",
    "[::1]",
    "[fc00::1]",
    "[2001:db8::1]"
  ])("rejects a non-public or non-host domain value: %s", (domain) => {
    expect(() => normalizeDiscoveryExclusionDomain(domain)).toThrow();
  });

  it("builds the only fields supported by the update endpoint", () => {
    expect(buildDiscoveryExclusionUpdatePayload(" updated reason ", "")).toEqual({
      reason: "updated reason",
      expiresAt: null
    });
  });

  it("classifies permanent, active, expired and malformed expiry values", () => {
    const now = Date.parse("2026-07-21T12:00:00.000Z");
    expect(discoveryExclusionExpiryState(null, now)).toBe("permanent");
    expect(discoveryExclusionExpiryState("2026-07-22T12:00:00.000Z", now)).toBe("active");
    expect(discoveryExclusionExpiryState("2026-07-20T12:00:00.000Z", now)).toBe("expired");
    expect(discoveryExclusionExpiryState("not-a-date", now)).toBe("expired");
  });

  it("round-trips datetime-local values and creates bounded presets", () => {
    const localInput = "2026-08-01T12:30";
    const iso = expiryInputToIso(localInput);
    expect(expiryIsoToInput(iso)).toBe(localInput);
    const preset = exclusionExpiryPreset(7, Date.parse("2026-07-21T12:00:00.000Z"));
    expect(expiryInputToIso(preset)).toBe("2026-07-28T12:00:00.000Z");
    expect(() => exclusionExpiryPreset(0)).toThrow("от 1 до 3650 дней");
  });
});
