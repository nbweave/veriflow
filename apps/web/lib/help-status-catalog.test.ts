import { describe, expect, it } from "vitest";
import {
  HELP_STATUS_CATALOG,
  findHelpStatus,
  helpStatusKey,
  searchHelpStatuses
} from "./help-status-catalog";

describe("help status catalog", () => {
  it("uses unique context-aware keys and complete operator copy", () => {
    const keys = HELP_STATUS_CATALOG.map((entry) => entry.key);

    expect(new Set(keys).size).toBe(keys.length);
    for (const entry of HELP_STATUS_CATALOG) {
      expect(entry.key).toBe(helpStatusKey(entry.subsystem, entry.entity, entry.value));
      expect(entry.labelRu.trim()).not.toBe("");
      expect(entry.meaning.trim()).not.toBe("");
      expect(entry.nextAction.trim()).not.toBe("");
    }
  });

  it("keeps equal raw values separate when their context differs", () => {
    expect(findHelpStatus("work", "site", "active")?.meaning).toContain("размещениях");
    expect(findHelpStatus("system", "proxy-endpoint", "active")?.meaning).toContain("Endpoint");
    expect(findHelpStatus("system", "proxy-pool", "active")?.meaning).toContain("Пул");
    expect(findHelpStatus("crowd", "crowd-outbox", "blocked")?.meaning).toContain("MVP-A");
  });

  it("finds entries by Russian label, raw value and meaning", () => {
    expect(searchHelpStatuses("ручная проверка").some((entry) => entry.value === "manual_review")).toBe(true);
    expect(searchHelpStatuses("dead_letter").map((entry) => entry.entity)).toContain("job");
    expect(searchHelpStatuses("исчерпаны попытки").map((entry) => entry.value)).toContain("dead_letter");
  });

  it("normalizes underscores, punctuation and the Russian letter yo", () => {
    expect(searchHelpStatuses("strict dofollow").map((entry) => entry.value)).toContain("strict_dofollow");
    expect(searchHelpStatuses("завершен").some((entry) => entry.labelRu === "Завершён")).toBe(true);
  });

  it("keeps internal resource and UI load states out of the catalog", () => {
    const forbiddenEntities = new Set(["resource-lease", "ui-load-state"]);
    expect(HELP_STATUS_CATALOG.some((entry) => forbiddenEntities.has(entry.entity))).toBe(false);
    expect(HELP_STATUS_CATALOG.some((entry) => entry.value === "released" || entry.value === "expired")).toBe(false);
  });

  it("classifies advanced site workflow states separately", () => {
    const advanced = HELP_STATUS_CATALOG.filter((entry) => entry.advanced);
    expect(advanced.length).toBeGreaterThan(0);
    expect(advanced.every((entry) => entry.subsystem === "work")).toBe(true);
    expect(advanced.every((entry) => ["workflow", "technical"].includes(entry.classification))).toBe(true);
  });
});
