import { expect, test } from "@playwright/test";

import { openOperatorPage, prepareOperatorSession } from "./support/ui";

test("Discovery opens candidates first and keeps tab/run selection in the URL", async ({ page }) => {
  await prepareOperatorSession(page);
  await openOperatorPage(page, "/discovery", "Поиск площадок");

  await expect(page.getByRole("tab", { name: "Кандидаты" })).toHaveAttribute("aria-selected", "true");
  await expect(page.getByLabel("Выбранный запуск")).toHaveValue("discovery-run-1");

  await page.getByRole("tab", { name: "Запуски" }).click();
  await expect(page).toHaveURL(/tab=runs/);
  await page.getByRole("button", { name: "Открыть кандидатов" }).first().click();
  await expect(page.getByRole("tab", { name: "Кандидаты" })).toHaveAttribute("aria-selected", "true");
  await expect(page).toHaveURL(/run=discovery-run-1/);
  await expect(page).not.toHaveURL(/tab=/);
});

test("candidate card shows technical, indexability, Ahrefs and intake data", async ({ page }) => {
  await prepareOperatorSession(page);
  await openOperatorPage(page, "/discovery", "Поиск площадок");

  await page.getByRole("button", { name: "wordpress.org" }).click();
  const drawer = page.getByRole("dialog", { name: "wordpress.org" });
  await expect(drawer.getByRole("heading", { name: "Техническая проверка" })).toBeVisible();
  await expect(drawer.getByText("Время ответа, мс")).toBeVisible();
  await expect(drawer.getByRole("heading", { name: "Индексируемость" })).toBeVisible();
  await expect(drawer.getByRole("heading", { name: "Метрики Ahrefs" })).toBeVisible();
  await expect(drawer.getByRole("heading", { name: "Передача в площадки" })).toBeVisible();
  await expect(drawer.getByText("site-intake-candidate-1")).toBeVisible();
});

test("new run keeps safe defaults and can be saved as a draft", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await prepareOperatorSession(page);
  await openOperatorPage(page, "/discovery", "Поиск площадок");

  await page.getByRole("button", { name: "Новый запуск" }).click();
  const sheet = page.getByRole("dialog", { name: "Новый запуск" });
  const scrollBody = sheet.getByTestId("new-run-scroll-body");
  await expect(scrollBody).toHaveCSS("overflow-y", "auto");
  await expect.poll(() => scrollBody.evaluate((element) => element.scrollHeight > element.clientHeight)).toBe(true);
  await expect(sheet.getByRole("button", { name: "Сохранить черновик" })).toBeVisible();
  await expect(sheet.getByRole("button", { name: "Запустить анализ" })).toBeVisible();
  await expect(sheet.getByLabel("Тестовый запуск")).toBeChecked();
  await expect(sheet.getByLabel("Автоматический Ahrefs")).not.toBeChecked();
  await expect(sheet.getByText("Ahrefs выключен · лимит 0")).toBeVisible();
  await sheet.getByLabel("Название запуска").fill("Draft discovery run");
  await sheet.getByRole("button", { name: "Сохранить черновик" }).click();

  await expect(page.getByRole("status")).toContainText("Черновик «Draft discovery run» сохранён");
  await expect(page.getByLabel("Выбранный запуск")).toContainText("Draft discovery run · Черновик");
});

test("run toolbar and candidate dialogs use the selected run configuration", async ({ page }) => {
  await prepareOperatorSession(page);
  await openOperatorPage(page, "/discovery", "Поиск площадок");

  await page.getByRole("button", { name: "Проверить Ahrefs" }).click();
  const ahrefsDialog = page.getByRole("dialog", { name: "Проверить кандидатов через Ahrefs" });
  await expect(ahrefsDialog.getByLabel("Лимит кандидатов")).toHaveValue("5");
  await ahrefsDialog.getByRole("button", { name: "Отмена" }).click();

  const candidateRow = page.locator("tr").filter({ hasText: "wordpress.org" });
  await candidateRow.getByRole("button", { name: "Действия" }).click();
  await page.getByRole("menuitem", { name: "В минус-список" }).click();
  const exclusionDialog = page.getByRole("dialog", { name: "Добавить кандидата в минус-список" });
  await expect(exclusionDialog.getByLabel("Область действия")).toHaveValue("project");
  await expect(exclusionDialog.getByLabel("Проект")).toHaveValue("project-1");
  await expect(exclusionDialog.getByLabel("Домен")).toHaveValue("wordpress.org");
  await exclusionDialog.getByRole("button", { name: "Отмена" }).click();

  await candidateRow.getByRole("button", { name: "Действия" }).click();
  await page.getByRole("menuitem", { name: "Перепроверить" }).click();
  await expect(candidateRow).toContainText("Тех. пройдено");
  await candidateRow.getByRole("button", { name: "Действия" }).click();
  await page.getByRole("menuitem", { name: "Передать в площадки" }).click();
  await expect(candidateRow).toContainText("В площадках");
});

test("route-gated candidate is not reported as transferred", async ({ page }) => {
  await prepareOperatorSession(page);
  await openOperatorPage(page, "/discovery", "Поиск площадок");

  const candidateRow = page.locator("tr").filter({ hasText: "forum-fixture-b.example" });
  await candidateRow.getByRole("button", { name: "Действия" }).click();
  await page.getByRole("menuitem", { name: "Перепроверить" }).click();
  await expect(candidateRow).toContainText("Тех. пройдено");
  await candidateRow.getByRole("button", { name: "Действия" }).click();
  await page.getByRole("menuitem", { name: "Передать в площадки" }).click();

  await expect(page.getByRole("status")).toContainText("Кандидат не передан в площадки: Нет регистрации или формы ответа");
  await expect(page.getByRole("status")).not.toContainText("Кандидат передан в площадки");
  await expect(candidateRow).toContainText("Тех. отказ");
});

test("active run keeps candidate cards visible and hides manual decisions", async ({ page }) => {
  await prepareOperatorSession(page);
  await page.addInitScript(() => window.localStorage.setItem("veriflow_mock_discovery_active_run", "1"));
  await openOperatorPage(page, "/discovery", "Поиск площадок");

  await expect(page.getByRole("note")).toContainText("ручные решения — после завершения запуска");
  const candidateRow = page.locator("tr").filter({ hasText: "wordpress.org" });
  await expect(candidateRow.getByRole("button", { name: "Карточка" })).toBeVisible();
  await expect(candidateRow.getByRole("button", { name: "Действия" })).toHaveCount(0);
  await candidateRow.getByRole("button", { name: "Карточка" }).click();
  await expect(page.getByRole("dialog", { name: "wordpress.org" })).toBeVisible();
});
