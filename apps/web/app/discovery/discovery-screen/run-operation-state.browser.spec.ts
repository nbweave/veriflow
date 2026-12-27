import { test, expect } from "./browser-fixture";

test("a new draft remains editable but cannot submit while another run mutation owns the slot", async ({ page, api }) => {
  api.hold("POST", "/discovery/runs/run-a/repeat");
  await page.goto("/discovery?run=run-a");
  await page.getByRole("button", { name: "Повторить запуск", exact: true }).click();
  await expect.poll(() => api.requests("POST", "/discovery/runs/run-a/repeat").length).toBe(1);
  await page.getByRole("button", { name: "Новый запуск", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Новый запуск", exact: true });
  await dialog.getByLabel("Название запуска").fill("preserved while busy");
  await expect(dialog.getByRole("button", { name: "Сохранить черновик", exact: true })).toBeDisabled();
  await expect(dialog.getByRole("button", { name: "Запустить анализ", exact: true })).toBeDisabled();
  await expect(dialog.getByRole("status")).toContainText("Выполняется другое действие запуска");
  expect(api.requests("POST", "/discovery/runs")).toHaveLength(0);

  await api.release("POST", "/discovery/runs/run-a/repeat", { message: "fixture repeat failure" }, 503);
  await expect(dialog.getByRole("button", { name: "Сохранить черновик", exact: true })).toBeEnabled();
  await expect(dialog.getByRole("status")).toHaveCount(0);
  await expect(dialog.getByLabel("Название запуска")).toHaveValue("preserved while busy");
  await dialog.getByRole("button", { name: "Сохранить черновик", exact: true }).click();
  await expect.poll(() => api.requests("POST", "/discovery/runs").length).toBe(1);
  expect(api.requests("POST", "/discovery/runs")[0].body).toMatchObject({ name: "preserved while busy", dryRun: true, startImmediately: false });
});
