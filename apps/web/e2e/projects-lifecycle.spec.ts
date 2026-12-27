import { expect, test } from "@playwright/test";
import { openOperatorPage, prepareOperatorSession } from "./support/ui";

test("project lifecycle keeps run history across pause, resume, stop and restart", async ({ page }) => {
  await prepareOperatorSession(page);
  await openOperatorPage(page, "/projects", "Проекты");

  const projectNumber = "AL-2026-VERY-LONG-PROJECT-NUMBER-0001";
  const row = page.getByRole("row").filter({ hasText: projectNumber }).first();
  await expect(row.locator('[data-status="draft"]')).toBeVisible();

  await row.getByRole("button", { name: "Редактировать" }).click();
  let editor = page.getByRole("form", { name: `Редактирование проекта ${projectNumber}` });
  await editor.getByLabel("Стоп-лист проекта").fill("excluded.example");
  await editor.getByRole("button", { name: "Сохранить черновик" }).click();
  await expect(editor).toBeHidden();
  await row.getByRole("button", { name: "Редактировать" }).click();
  editor = page.getByRole("form", { name: `Редактирование проекта ${projectNumber}` });
  await expect(editor.getByLabel("Стоп-лист проекта")).toHaveValue("excluded.example");
  await editor.getByRole("button", { name: "Закрыть" }).click();

  const requiredLinks = page.getByLabel("Ссылок нужно");
  const maximumBudget = page.getByLabel("Максимальный бюджет проекта, USD");
  await requiredLinks.fill("20");
  await expect(maximumBudget).toHaveValue("5.2");
  await maximumBudget.fill("3.5");
  await requiredLinks.fill("30");
  await expect(maximumBudget).toHaveValue("3.5");

  await row.getByRole("button", { name: "Проверить запуск", exact: true }).click();
  const preview = page.getByRole("region", { name: `Проверка запуска ${projectNumber}` });
  await expect(row.getByText("$10.40", { exact: true })).toBeVisible();
  await expect(preview.getByText("Бюджет проекта", { exact: true })).toBeVisible();
  await expect(preview.getByText(/Осталось \$10\.4000 из \$10\.40/i)).toBeVisible();
  await expect(preview.getByText("readyNow")).toBeVisible();
  await expect(preview.getByText("UNKNOWN", { exact: true }).last()).toBeVisible();
  await expect(preview.getByText(/NO_EXACT_ADAPTER/)).toBeVisible();
  await expect(preview.getByText("adapter-version-ready-1", { exact: true })).toBeVisible();
  await expect(preview.getByText("target-link-ready-1", { exact: true })).toBeVisible();
  await expect(preview.getByText("plain_url", { exact: true })).toBeVisible();
  await preview.getByRole("button", { name: "Запустить этот bounded canary" }).click();
  await expect(row.locator('[data-status="running"]')).toBeVisible();
  await row.getByRole("button", { name: "История" }).click();

  const history = page.getByRole("region", { name: `История запусков ${projectNumber}` });
  await expect(history.getByRole("heading", { name: "Запуск #1" })).toBeVisible();
  await history.getByText("Решения отбора (2)").click();
  await expect(history.getByText("selected-1.example")).toBeVisible();
  await expect(history.getByText(/отклонено: stop_list/)).toBeVisible();

  await row.getByRole("button", { name: "Пауза" }).click();
  await expect(row.locator('[data-status="paused"]')).toBeVisible();
  await expect(history.locator('[data-status="paused"]')).toBeVisible();

  await row.getByRole("button", { name: "Продолжить" }).click();
  await expect(row.locator('[data-status="running"]')).toBeVisible();
  await expect(history.locator('[data-status="running"]')).toBeVisible();

  await row.getByRole("button", { name: "Остановить" }).click();
  await expect(row.locator('[data-status="stopped"]')).toBeVisible();
  await expect(history.locator('[data-status="stopped"]')).toBeVisible();

  await row.getByRole("button", { name: "Проверить новый запуск" }).click();
  await page.getByRole("region", { name: `Проверка запуска ${projectNumber}` }).getByRole("button", { name: "Запустить этот bounded canary" }).click();
  await expect(row.locator('[data-status="running"]')).toBeVisible();
  await expect(history.getByRole("heading", { name: "Запуск #2" })).toBeVisible();
  await expect(history.getByRole("heading", { name: "Запуск #1" })).toBeVisible();
});

test("viewer can inspect run history but cannot mutate projects", async ({ page }) => {
  await page.addInitScript(() => {
    window.localStorage.setItem("veriflow_token", "mock-viewer-token");
    window.localStorage.setItem("veriflow_mock_role", "viewer");
    window.localStorage.setItem("veriflow-theme", "dark");
  });
  await openOperatorPage(page, "/projects", "Проекты");

  await expect(page.getByText("Режим просмотра", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Создать проект" })).toBeDisabled();
  await expect(page.getByRole("button", { name: "Проверить запуск", exact: true }).first()).toBeDisabled();
  await expect(page.getByRole("button", { name: "XLSX", exact: true }).first()).toBeDisabled();
  await expect(page.getByRole("button", { name: "История" }).first()).toBeEnabled();
});
