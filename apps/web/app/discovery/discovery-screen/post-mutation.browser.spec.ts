import type { Route } from "@playwright/test";
import { test, expect, fixtureCandidate } from "./browser-fixture";

test("a successful candidate action supersedes a pending pre-mutation list", async ({ page, api }) => {
  const path = "/discovery/runs/run-a/candidates";
  const original = fixtureCandidate("a", "run-a");
  const transferred = { ...original, status: "intake_created", stage: "intake" };
  api.hold("POST", "/discovery/candidates/a/accept");
  await page.goto("/discovery?run=run-a");
  const row = page.locator(".discovery-candidates-table tbody tr");
  await row.getByRole("button", { name: "Действия", exact: true }).click();
  await page.getByRole("menuitem", { name: "Передать в площадки", exact: true }).click();
  await expect.poll(() => api.requests("POST", "/discovery/candidates/a/accept").length).toBe(1);

  // The operator refreshes while the mutation is still pending. Hold only that GET,
  // so a later post-mutation refresh can return its newer snapshot independently.
  let staleRead: Route | undefined;
  api.overrides.set(`GET ${path}`, (route) => {
    staleRead = route;
    api.overrides.delete(`GET ${path}`);
  });
  await page.getByRole("button", { name: "Обновить", exact: true }).click();
  await expect.poll(() => Boolean(staleRead)).toBe(true);
  const beforeCompletion = api.requests("GET", path).length;
  api.candidates["run-a"] = [transferred];
  await api.release("POST", "/discovery/candidates/a/accept", transferred);

  await expect.poll(() => api.requests("GET", path).length).toBe(beforeCompletion + 1);
  await expect(row.locator('[data-status="intake_created"]')).toBeVisible();
  await api.reply(staleRead!, [original]);
  await expect(row.locator('[data-status="intake_created"]')).toBeVisible();
  await expect(row.locator('[data-status="manual_review"]')).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Обновить", exact: true })).toBeEnabled();
  expect(api.requests("POST", "/discovery/candidates/a/accept")).toHaveLength(1);
});
