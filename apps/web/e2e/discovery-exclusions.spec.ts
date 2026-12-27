import { expect, test } from "@playwright/test";

import { openOperatorPage, prepareOperatorSession } from "./support/ui";

test("operator can create, change expiry/reason and delete a Discovery exclusion", async ({ page }) => {
  await prepareOperatorSession(page);
  await openOperatorPage(page, "/discovery", "Поиск площадок");
  await page.getByRole("tab", { name: "Минус-список" }).click();

  const panel = page.locator("section.discovery-exclusions-panel");
  await expect(panel.getByRole("heading", { name: "Минус-список" })).toBeVisible();
  await expect(panel.getByText("blocked-community.example", { exact: true })).toBeVisible();

  await panel.getByRole("button", { name: "Добавить" }).click();
  const createDialog = page.getByRole("dialog", { name: "Новое исключение" });
  await createDialog.getByLabel("Домен").fill("new-blocked.example");
  await createDialog.getByLabel("Причина", { exact: true }).fill("Initial operator reason");
  await createDialog.getByRole("button", { name: "7 дн." }).click();
  await createDialog.getByRole("button", { name: "Добавить исключение" }).click();

  const row = panel.locator("tr").filter({ hasText: "new-blocked.example" });
  await expect(row).toBeVisible();
  await row.getByRole("button", { name: "Изменить" }).click();
  await row.getByLabel("Причина исключения new-blocked.example").fill("Updated operator reason");
  await row.getByRole("button", { name: "Бессрочно" }).click();
  await row.getByRole("button", { name: "Сохранить" }).click();
  await expect(row.getByText("Updated operator reason", { exact: true })).toBeVisible();
  await expect(row.getByText("Бессрочно", { exact: true })).toBeVisible();

  await row.getByRole("button", { name: "Удалить" }).click();
  await page.getByRole("dialog", { name: "Удалить исключение?" }).getByRole("button", { name: "Удалить" }).click();
  await expect(row).toBeHidden();
});

test("viewer sees the Discovery exclusion list without mutation controls", async ({ page }) => {
  await page.addInitScript(() => {
    window.localStorage.setItem("veriflow_token", "mock-visual-token");
    window.localStorage.setItem("veriflow_mock_role", "viewer");
    window.localStorage.setItem("veriflow-theme", "dark");
  });
  await openOperatorPage(page, "/discovery", "Поиск площадок");
  await page.getByRole("tab", { name: "Минус-список" }).click();

  const panel = page.locator("section.discovery-exclusions-panel");
  await expect(panel.getByText("blocked-community.example", { exact: true })).toBeVisible();
  await expect(panel.getByText("Минус-список доступен только для чтения.", { exact: false })).toBeVisible();
  await expect(panel.getByRole("button", { name: "Добавить исключение" })).toHaveCount(0);
  await expect(panel.getByRole("button", { name: "Изменить" })).toHaveCount(0);
  await expect(panel.getByRole("button", { name: "Удалить" })).toHaveCount(0);
});

test("domain exclusions reject private hosts and persist IDN in canonical form", async ({ page }) => {
  await prepareOperatorSession(page);
  await openOperatorPage(page, "/discovery", "Поиск площадок");
  await page.getByRole("tab", { name: "Минус-список" }).click();

  const panel = page.locator("section.discovery-exclusions-panel");
  await panel.getByRole("button", { name: "Добавить" }).click();
  const createDialog = page.getByRole("dialog", { name: "Новое исключение" });
  await createDialog.getByLabel("Домен").fill("127.0.0.1");
  await createDialog.getByLabel("Причина", { exact: true }).fill("Strict host validation");
  await createDialog.getByRole("button", { name: "Добавить исключение" }).click();
  await expect(createDialog.getByRole("alert")).toContainText("частные IP-адреса запрещены");
  await expect(panel.getByText("127.0.0.1", { exact: true })).toHaveCount(0);

  await createDialog.getByLabel("Домен").fill("www.пример.рф");
  await createDialog.getByRole("button", { name: "Добавить исключение" }).click();

  const row = panel.locator("tr").filter({ hasText: "xn--e1afmkfd.xn--p1ai" });
  await expect(row).toBeVisible();
  await row.getByRole("button", { name: "Удалить" }).click();
  await page.getByRole("dialog", { name: "Удалить исключение?" }).getByRole("button", { name: "Удалить" }).click();
  await expect(row).toBeHidden();
});
