import { test, expect } from "@playwright/test";
import { mockApiFetch } from "../lib/mock-api";
import type { DomainBatchInput, DomainBatchPlan } from "@veriflow/shared";

test("20 selected domains keep their target assignments through preview, brief and start", async ({ page }, testInfo) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const projects = await mockApiFetch<any[]>("/projects");
  const project = { ...projects[0], id: "ui-batch", number: "DOMAIN-BATCH-20", status: "draft", placementWorkflow: "direct", requiredLinks: 20, targetUrl: "https://target.example", maxBudgetUsd: 20, runs: [], domainJourneys: [], _count: { jobs: 0, placements: 0, errors: 0 } };
  const catalog = {
    targets: [{ id: "target-a", url: "https://target.example/a", anchor: "A", linkFormat: "plain_url" }, { id: "target-b", url: "https://target.example/b", anchor: "B", linkFormat: "plain_url" }],
    sites: Array.from({ length: 20 }, (_, i) => ({ siteId: `site-${i}`, domain: `prepared-${i}.example`, historyCount: 1, status: "active", automationAllowed: true })),
  };
  let plan: DomainBatchPlan | undefined;
  const starts: unknown[] = [];
  await page.route("**/api/**", async (route) => {
    const path = new URL(route.request().url()).pathname.replace(/^\/api/, "");
    let result: unknown;
    if (path === "/auth/me") result = { sub: "operator", email: "operator@example.com", role: "operator" };
    else if (path === "/projects") result = [project];
    else if (path === "/projects/ui-batch") result = { ...project, targetLinks: catalog.targets, stopLists: [] };
    else if (path.endsWith("/domain-catalog")) result = catalog;
    else if (path.endsWith("/qualification-preview")) {
      result = await mockApiFetch(`/projects/${projects[0].id}/qualification-preview`);
    } else if (path.endsWith("/domain-batch/preview")) {
      const input = route.request().postDataJSON() as DomainBatchInput;
      plan = { schemaVersion: "project-domain-plan/v1", projectId: project.id, projectNumber: project.number, projectUpdatedAt: project.updatedAt, placementPolicy: "allow_placement_only", input, maximumUsd: 5.2, previewHash: "a".repeat(64),
        rows: input.entries.map((entry, slot) => { const target = catalog.targets.find((target) => target.id === entry.targetLinkId)!; return { ...entry, slot, siteId: `site-${slot}`, targetUrl: target.url, anchor: target.anchor, linkFormat: "plain_url", historyCount: 1, account: "fresh", route: "PREPARED", routeRef: `adapter-${slot}`, researchMaxUsd: 0, executionMaxUsd: .26, blockers: [] }; }) };
      result = { plan, admitted: true, blockers: [], runtimeReady: true, runtimeBlockers: [], remainingUsd: 20, briefMarkdown: "# ТЗ\n" + input.entries.map((entry) => entry.domain).join("\n") };
    } else if (path.endsWith("/domain-batch/start")) {
      starts.push(route.request().postDataJSON()); project.status = "queued"; result = { run: { id: "run-20" }, replayed: false };
    } else result = await mockApiFetch(path);
    await route.fulfill({ json: result });
  });
  await page.goto("/projects");
  await page.getByRole("button", { name: "Проверить запуск", exact: true }).click();
  const panel = page.getByRole("region", { name: "Партия площадок и ТЗ" });
  for (let i = 0; i < 20; i++) await panel.getByRole("checkbox", { name: new RegExp(`^prepared-${i}\\.example`) }).check();
  await expect(panel.getByText("Выбрано: 20", { exact: true })).toBeVisible();
  await panel.getByRole("combobox", { name: "Целевая ссылка для prepared-0.example", exact: true }).selectOption("target-b");
  await panel.getByRole("button", { name: "Проверить состав и сформировать ТЗ" }).click();
  await expect(panel.getByRole("button", { name: "Запустить выбранные площадки (20)", exact: true })).toBeEnabled();
  expect(plan!.input.entries[0]!.targetLinkId).toBe("target-b");
  const download = page.waitForEvent("download");
  await panel.getByRole("button", { name: "Скачать ТЗ", exact: true }).click();
  expect((await download).suggestedFilename()).toBe("placement-brief.md");
  await page.screenshot({ path: testInfo.outputPath("party-20.png"), fullPage: true });
  await panel.getByRole("combobox", { name: "Целевая ссылка для prepared-0.example", exact: true }).selectOption("target-a");
  await expect(panel.getByRole("button", { name: "Запустить выбранные площадки (20)", exact: true })).toHaveCount(0);
  await panel.getByRole("button", { name: "Проверить состав и сформировать ТЗ" }).click();
  await panel.getByRole("button", { name: "Запустить выбранные площадки (20)", exact: true }).click();
  expect(starts).toEqual([{ input: plan!.input, previewHash: plan!.previewHash }]);
  expect(errors).toEqual([]);
});
