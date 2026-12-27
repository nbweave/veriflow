import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ProjectRunHistory, type ProjectRun } from "./ProjectRunHistory";

describe("ProjectRunHistory", () => {
  it("shows product execution metrics without exposing conveyor or queue internals", () => {
    const run: ProjectRun = {
      id: "project-run-1",
      sequence: 1,
      status: "running",
      startedAt: "2026-08-20T10:00:00.000Z",
      selectionDecisions: [],
      jobs: [],
      execution: {
        engine: "vnext",
        total: 3,
        queued: 1,
        running: 1,
        succeeded: 1,
        blocked: 0,
        terminal: 1,
      },
    };

    const html = renderToStaticMarkup(createElement(ProjectRunHistory, {
      projectNumber: "PROJECT-1",
      runs: [run],
    }));

    expect(html).toContain("Площадок");
    expect(html).toContain("Успешно");
    expect(html).toContain("В работе");
    expect(html).not.toContain("Заданий");
    expect(html).not.toContain("conveyor");
    expect(html).not.toContain("queue");
  });
});
