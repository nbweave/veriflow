import { test, expect, fixtureRun } from "./browser-fixture";

test("late export failure stays with the requested run, not the newly selected run", async ({ page, api }) => {
  const path = "/discovery/runs/run-a/export.csv";
  api.hold("GET", path);
  await page.goto("/discovery?run=run-a");
  await page.getByRole("button", { name: "Экспорт", exact: true }).click();
  await page.getByRole("menuitem", { name: "CSV", exact: true }).click();
  await expect.poll(() => api.requests("GET", path).length).toBe(1);
  await page.getByLabel("Выбранный запуск").selectOption("run-b");
  await expect(page.getByRole("button", { name: "b.example", exact: true })).toBeVisible();
  await api.release("GET", path, { message: "fixture export failure" }, 503);
  await expect(page.getByRole("button", { name: "Экспорт", exact: true })).toBeEnabled();
  await expect(page.locator(".discovery-export-error")).toHaveCount(0);
  await page.getByLabel("Выбранный запуск").selectOption("run-a");
  await expect(page.locator(".discovery-export-error")).toContainText("503");
  expect(api.requests("GET", path)).toHaveLength(1);
  expect(api.requests("GET", "/discovery/runs/run-b/export.csv")).toHaveLength(0);
});

test("an open Ahrefs confirmation reports when its run disappears instead of silently doing nothing", async ({ page, api }) => {
  // Preserve the actual numeric capability contract: display is not backend admission.
  api.runs = [fixtureRun("run-a", { status: "running", capabilities: {
    canStart: false, canRepeat: false, canCancel: true, retryableCount: 0, ahrefsEligibleCount: 1, exportableCount: 1
  } })];
  await page.goto("/discovery?run=run-a");
  await page.getByRole("button", { name: "Проверить Ahrefs", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Проверить кандидатов через Ahrefs", exact: true });
  await dialog.getByLabel("Лимит кандидатов").fill("2");
  api.runs = [];
  await expect(page.locator('select[aria-label="Выбранный запуск"]')).toHaveValue("");
  await dialog.getByRole("button", { name: "Запустить проверку", exact: true }).click();
  await expect(dialog.getByRole("alert")).toContainText("Выбранный запуск изменился");
  expect(api.calls.filter((call) => call.method !== "GET")).toHaveLength(0);
});
