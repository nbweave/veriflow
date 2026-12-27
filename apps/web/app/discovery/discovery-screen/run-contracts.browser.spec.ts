import { test, expect, fixtureRun } from "./browser-fixture";

for (const scenario of [
  { action: "start", label: "Запустить анализ", status: "draft", capabilities: { canStart: true, canRepeat: false, canCancel: false, retryableCount: 0, ahrefsEligibleCount: 0, exportableCount: 0 } },
  { action: "retry-failed", label: "Повторить ошибки", status: "completed", capabilities: { canStart: false, canRepeat: false, canCancel: false, retryableCount: 1, ahrefsEligibleCount: 0, exportableCount: 0 } },
  { action: "cancel", label: "Остановить", status: "running", capabilities: { canStart: false, canRepeat: false, canCancel: true, retryableCount: 0, ahrefsEligibleCount: 0, exportableCount: 0 } }
]) {
  test(`${scenario.action} preserves its POST route and absent request body`, async ({ page, api }) => {
    api.runs = [fixtureRun("run-a", { status: scenario.status, capabilities: scenario.capabilities, stats: { totalCandidates: 0, byStatus: {} } })];
    api.candidates["run-a"] = [];
    await page.goto("/discovery?run=run-a");
    await page.getByRole("button", { name: scenario.label, exact: true }).click();
    const path = `/discovery/runs/run-a/${scenario.action}`;
    await expect.poll(() => api.requests("POST", path).length).toBe(1);
    expect(api.requests("POST", path)[0]).toEqual({ method: "POST", path, body: undefined, csrf: "fixture-csrf" });
  });
}

test("export preserves URLs, filename and error recovery without claiming file-format validation", async ({ page, api }) => {
  api.overrides.set("GET /discovery/runs/run-a/export.csv", async (route) => {
    await route.fulfill({ status: 200, contentType: "text/csv", body: "domain,status\na.example,manual_review\n" });
  });
  api.overrides.set("GET /discovery/runs/run-a/export.xlsx", (route) => api.reply(route, { message: "fixture export failure" }, 503));
  await page.goto("/discovery?run=run-a");
  await page.getByRole("button", { name: "Экспорт", exact: true }).click();
  const csvDownload = page.waitForEvent("download");
  await page.getByRole("menuitem", { name: "CSV", exact: true }).click();
  expect((await csvDownload).suggestedFilename()).toBe("discovery-run-a.csv");
  await expect(page.getByRole("button", { name: "Экспорт", exact: true })).toBeEnabled();
  await page.getByRole("button", { name: "Экспорт", exact: true }).click();
  await page.getByRole("menuitem", { name: "XLSX", exact: true }).click();
  await expect(page.locator(".discovery-export-error")).toContainText("503");
  await expect(page.getByRole("button", { name: "Экспорт", exact: true })).toBeEnabled();
  expect(api.requests("GET", "/discovery/runs/run-a/export.csv")).toHaveLength(1);
  expect(api.requests("GET", "/discovery/runs/run-a/export.xlsx")).toHaveLength(1);
  expect(api.requests("GET", "/discovery/runs/run-a/export.xlsx")[0].body).toBeUndefined();
});
