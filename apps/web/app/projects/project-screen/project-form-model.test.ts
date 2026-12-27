import { describe, expect, it } from "vitest";
import { changeRequiredLinks, createProjectPayload, editProjectDraft, editProjectPayload, newProjectDraft } from "./project-form-model";
import type { ProjectDetail } from "./types";

const source: ProjectDetail = {
  id: "a", number: "A", targetUrl: "https://target.example/first", requiredLinks: 2, maxBudgetUsd: .52,
  placementPolicy: "strict_only", placementWorkflow: "forum_approval", priority: 0, notes: null, status: "draft",
  createdAt: "2026-09-01T00:00:00.000Z", updatedAt: "2026-09-02T00:00:00.000Z",
  targetLinks: [
    { id: "first", url: "https://target.example/first", anchor: null, description: null, linkFormat: "plain_url" },
    { id: "second", url: "https://target.example/second", anchor: "Анкор", description: "Текст", linkFormat: "anchor_bbcode" },
  ], stopLists: [{ id: "stop", value: "excluded.example" }], runs: [],
};

const create = { ...newProjectDraft(), number: "A", targetUrl: "https://target.example/", stopList: "one.example, two.example\nthree.example" };

describe("project form drafts and exact wire definitions", () => {
  it("preserves create defaults and undefined optional keys in the JSON payload", () => {
    expect(JSON.parse(JSON.stringify(createProjectPayload(create)))).toEqual({
      number: "A", targetUrl: "https://target.example/", requiredLinks: 1, maxBudgetUsd: .26,
      placementPolicy: "allow_placement_only", placementWorkflow: "direct",
      targetLinks: [{ url: "https://target.example/", linkFormat: "plain_url" }],
      stopList: ["one.example", "two.example", "three.example"],
    });
    expect(createProjectPayload({ ...create, anchor: "Анкор", description: "Текст", requiredLinks: "2", maxBudgetUsd: "0.52" }).targetLinks).toEqual([
      { url: "https://target.example/", anchor: "Анкор", description: "Текст", linkFormat: "anchor_html" },
    ]);
  });

  it("preserves draft revision, target order, formats, explicit nulls and zero priority", () => {
    const draft = editProjectDraft(source);
    expect(editProjectPayload({ ...draft, number: "Edited" }, source)).toEqual({
      expectedUpdatedAt: "2026-09-02T00:00:00.000Z", number: "Edited", targetUrl: "https://target.example/first",
      requiredLinks: 2, maxBudgetUsd: .52, placementPolicy: "strict_only", placementWorkflow: "forum_approval", priority: 0, notes: null,
      targetLinks: [
        { url: "https://target.example/first", anchor: null, description: null, linkFormat: "plain_url" },
        { url: "https://target.example/second", anchor: "Анкор", description: "Текст", linkFormat: "anchor_bbcode" },
      ], stopList: ["excluded.example"],
    });
    expect(JSON.stringify(editProjectPayload(draft, { ...source, notes: undefined }))).not.toContain('"notes"');
  });

  it.each(["", " ", "oops", "0x10", "NaN", "Infinity", "1e", "0", "-1", "1.5"])("rejects invalid link count %j rather than coercing a default", (requiredLinks) => {
    expect(() => createProjectPayload({ ...create, requiredLinks })).toThrow();
    expect(() => editProjectPayload({ ...editProjectDraft(source), requiredLinks }, source)).toThrow();
  });

  it.each(["", " ", "oops", "NaN", "Infinity", "0", "0.25", "100.01", "0.261"])("rejects invalid budget %j rather than coercing zero", (maxBudgetUsd) => {
    expect(() => createProjectPayload({ ...create, maxBudgetUsd })).toThrow();
    expect(() => editProjectPayload({ ...editProjectDraft(source), maxBudgetUsd }, source)).toThrow();
  });

  it("keeps manual blank/zero budgets and invalid count text without replacing them", () => {
    expect(changeRequiredLinks(create, "", false)).toEqual({ ...create, requiredLinks: "" });
    expect(changeRequiredLinks(create, "invalid", false)).toEqual({ ...create, requiredLinks: "invalid" });
    expect(changeRequiredLinks({ ...create, maxBudgetUsd: "" }, "20", true).maxBudgetUsd).toBe("");
    expect(changeRequiredLinks({ ...create, maxBudgetUsd: "0" }, "20", true).maxBudgetUsd).toBe("0");
    expect(changeRequiredLinks(create, "20", false).maxBudgetUsd).toBe("5.2");
    expect(changeRequiredLinks(create, "500", false).maxBudgetUsd).toBe("100");
    expect(createProjectPayload({ ...create, requiredLinks: "5e2", maxBudgetUsd: "1e2" })).toMatchObject({ requiredLinks: 500, maxBudgetUsd: 100 });
  });

  it("distinguishes zero and missing loaded numbers and never fabricates a revision or target", () => {
    expect(editProjectDraft({ ...source, maxBudgetUsd: 0 }).maxBudgetUsd).toBe("0");
    const missing = { ...source, maxBudgetUsd: undefined, requiredLinks: undefined } as unknown as ProjectDetail;
    expect(editProjectDraft(missing)).toMatchObject({ maxBudgetUsd: "", requiredLinks: "" });
    expect(() => editProjectPayload(editProjectDraft(missing), missing)).toThrow();
    expect(() => editProjectPayload({ ...editProjectDraft(source), targetLinks: [] }, source)).toThrow();
    expect(() => editProjectPayload(editProjectDraft(source), { ...source, updatedAt: "" })).toThrow();
  });
});
