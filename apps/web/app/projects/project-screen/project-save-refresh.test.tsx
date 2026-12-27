import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { createProjectCommands } from "./project-commands";
import { editProjectDraft, editProjectPayload } from "./project-form-model";
import { ProjectDetailPanel } from "./ProjectReadFeedback";
import { createProjectsReadOwner, type ReadTransport } from "./project-reads";
import type { ProjectDetail } from "./types";

vi.mock("@/lib/utils", () => import("../../../lib/utils"));

const project: ProjectDetail = {
  id: "a", number: "A", targetUrl: "https://target.example/", requiredLinks: 1, maxBudgetUsd: .26,
  placementPolicy: "allow_placement_only", placementWorkflow: "direct", status: "draft",
  createdAt: "2026-09-01T00:00:00.000Z", updatedAt: "2026-09-01T00:00:00.000Z",
  targetLinks: [{ url: "https://target.example/", anchor: null, description: null, linkFormat: "plain_url" }], stopLists: [], runs: [],
};

async function setup() {
  let revision = project.updatedAt;
  const paths: string[] = [];
  const read: ReadTransport = async <T,>(path: string) => {
    paths.push(path);
    const value = path === "/auth/me" ? { sub: "fixture", email: "fixture@example.test", role: "operator" }
      : path === "/projects" ? [{ ...project, updatedAt: revision }]
      : { ...project, id: path.split("/").at(-1), updatedAt: revision };
    return value as T;
  };
  const reads = createProjectsReadOwner(read);
  const dispose = reads.activate();
  await reads.load(false);
  await reads.openDraft("a");
  await reads.toggleProjectDetail("a");
  let complete!: (value: unknown) => void;
  const api = vi.fn().mockImplementation(() => new Promise<unknown>((resolve) => { complete = resolve; }) as Promise<never>);
  const commands = createProjectCommands(reads, {
    api: api as unknown as ReadTransport,
    upload: vi.fn() as unknown as (<T>(path: string, body: FormData) => Promise<T>),
    download: vi.fn(async () => undefined),
  });
  return { reads, commands, api, paths, dispose, complete: () => { revision = "2026-09-02T00:00:00.000Z"; complete({}); } };
}

describe("saving with independently expanded history", () => {
  it("refills invalidated selected detail after one successful PATCH without changing its envelope", async () => {
    const h = await setup();
    try {
      const payload = editProjectPayload({ ...editProjectDraft(project), number: "Edited" }, project);
      h.paths.length = 0;
      const save = h.commands.saveDraft("a", payload);
      h.complete();
      expect(await save).toBe(true);
      expect(h.api).toHaveBeenCalledExactlyOnceWith("/projects/a", { method: "PATCH", body: JSON.stringify(payload) });
      expect(h.paths).toEqual(["/projects", "/auth/me", "/projects/a"]);
      expect(h.reads.getSnapshot().expandedProjectId).toBe("a");
      expect(h.reads.getSnapshot().details.a?.data?.updatedAt).toBe("2026-09-02T00:00:00.000Z");
      expect(h.reads.getSnapshot().editingProjectId).toBeNull();
    } finally { h.dispose(); }
  });

  it("does not reopen A or reload it when the operator switches to B during save", async () => {
    const h = await setup();
    try {
      const save = h.commands.saveDraft("a", editProjectPayload(editProjectDraft(project), project));
      await h.reads.toggleProjectDetail("b");
      h.paths.length = 0;
      h.complete();
      expect(await save).toBe(true);
      expect(h.paths).toEqual(["/projects", "/auth/me"]);
      expect(h.reads.getSnapshot().expandedProjectId).toBe("b");
      expect(h.reads.getSnapshot().details.b?.data?.id).toBe("b");
    } finally { h.dispose(); }
  });

  it("does not describe absent, nonpending detail as an active load or an empty history", () => {
    for (const detail of [undefined, { pending: false, error: "" }]) {
      const html = renderToStaticMarkup(createElement(ProjectDetailPanel, { projectNumber: "A", detail, onRefresh: vi.fn() }));
      expect(html).toContain("История запусков ещё не загружена");
      expect(html).toContain("Загрузить историю");
      expect(html).not.toContain('aria-busy="true"');
      expect(html).not.toContain("Запусков пока нет");
    }
  });
});
