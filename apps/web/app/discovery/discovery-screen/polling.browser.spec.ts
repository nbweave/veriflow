import { test, expect, fixtureCandidate, fixtureRun } from "./browser-fixture";

test("a replaced run snapshot does not start another polling cycle while candidates are pending", async ({ page, api }) => {
  api.runs[0] = fixtureRun("run-a", { status: "running" });
  // Install before the page creates intervals; do not mix native and controlled timers.
  await page.clock.install({ time: new Date("2026-09-14T12:00:00Z") });
  await page.goto("/discovery?run=run-a");
  await expect(page.getByRole("button", { name: "a.example", exact: true })).toBeVisible();
  const before = api.requests("GET", "/discovery/runs/run-a/candidates").length;
  api.hold("GET", "/discovery/runs/run-a/candidates");
  api.runs[0] = { ...api.runs[0], name: "updated polling snapshot" };
  await page.clock.runFor(3_000);
  await expect.poll(() => api.requests("GET", "/discovery/runs/run-a/candidates").length).toBeGreaterThan(before);
  await expect(page.locator('select[aria-label="Выбранный запуск"] option:checked')).toContainText("updated polling snapshot");
  // The gate is held now. Pause natural time before asserting exact timer counts.
  await page.clock.pauseAt(new Date("2026-09-14T13:00:00Z"));
  const runReads = api.requests("GET", "/discovery/runs").length;
  await page.clock.runFor(6_000);
  expect(api.requests("GET", "/discovery/runs")).toHaveLength(runReads);
  expect(api.requests("GET", "/discovery/runs/run-a/candidates")).toHaveLength(before + 1);
  await api.release("GET", "/discovery/runs/run-a/candidates", [fixtureCandidate("polled", "run-a")]);
  // A fulfilled route is not yet a committed React update or a released polling gate.
  await expect(page.getByRole("button", { name: "polled.example", exact: true })).toBeVisible();
  await page.clock.runFor(3_000);
  await expect.poll(() => api.requests("GET", "/discovery/runs").length).toBeGreaterThan(runReads);
});

test("source and reason filters remain explicit when a new run lacks their options", async ({ page, api }) => {
  api.candidates["run-a"] = [fixtureCandidate("a", "run-a", { source: "serper", rejectionReason: "api_limit" })];
  await page.goto("/discovery?run=run-a");
  await expect(page.getByRole("button", { name: "a.example", exact: true })).toBeVisible();
  await page.getByText("Дополнительные фильтры", { exact: true }).click();
  await page.getByLabel("Источник кандидатов").selectOption("serper");
  await page.getByLabel("Причина отклонения").selectOption("api_limit");
  await page.getByLabel("Выбранный запуск").selectOption("run-b");
  await expect(page.getByText("Нет совпадений по фильтрам", { exact: true })).toBeVisible();
  await expect(page.getByLabel("Источник кандидатов")).toHaveValue("serper");
  await expect(page.getByLabel("Причина отклонения")).toHaveValue("api_limit");
  await expect(page.getByLabel("Источник кандидатов").locator("option:checked")).toContainText("нет в списке");
  await page.getByLabel("Источник кандидатов").selectOption("all");
  await page.getByLabel("Причина отклонения").selectOption("all");
  await expect(page.getByRole("button", { name: "b.example", exact: true })).toBeVisible();
});
