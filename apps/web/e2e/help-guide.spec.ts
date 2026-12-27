import { expect, test, type Locator, type Page } from "@playwright/test";

import { expectNoHorizontalOverflow, prepareOperatorSession, waitForPaint } from "./support/ui";

const guideSections = [
  { id: "quick-start", label: "Быстрый старт", heading: "Два рабочих маршрута" },
  { id: "work", label: "Работа", heading: "Работа" },
  { id: "discovery", label: "Модуль поиска", heading: "Модуль поиска" },
  { id: "control", label: "Контроль", heading: "Контроль" },
  { id: "system", label: "Система", heading: "Система" },
  { id: "statuses", label: "Статусы", heading: "Статусы и обозначения" }
] as const;

const guideRoutes = [
  { href: "/dashboard", label: "Обзор" },
  { href: "/projects", label: "Проекты" },
  { href: "/sites", label: "Площадки" },
  { href: "/jobs", label: "Задания" },
  { href: "/results", label: "Результаты" },
  { href: "/discovery", label: "Поиск площадок" },
  { href: "/checks", label: "Проверки" },
  { href: "/errors", label: "Ошибки" },
  { href: "/reports", label: "Отчёты" },
  { href: "/proxies", label: "Прокси" },
  { href: "/emails", label: "Почты" },
  { href: "/settings", label: "Настройки" }
] as const;

test.beforeEach(async ({ page }) => {
  await prepareOperatorSession(page);
});

async function openGuide(page: Page) {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));

  await page.goto("/help", { waitUntil: "domcontentloaded" });
  await expect(page).toHaveURL(/\/help(?:[?#].*)?$/);
  await expect(page.getByRole("heading", { level: 1, name: "Рабочий справочник VeriFlow", exact: true })).toBeVisible();
  await page.waitForLoadState("networkidle");
  await waitForPaint(page);

  expect(errors, "The guide must render without uncaught browser errors").toEqual([]);
}

function detailsForSummary(page: Page, summaryName: string): Locator {
  return page.locator("details").filter({
    has: page.locator("summary").filter({ hasText: new RegExp(`^${escapeRegExp(summaryName)}$`) })
  });
}

test("renders the contents and the four navigation groups", async ({ page }) => {
  await openGuide(page);

  const contents = page.getByRole("navigation", { name: "Содержание инструкции" });
  await expect(contents).toBeVisible();

  for (const section of guideSections) {
    await expect(contents.getByRole("link", { name: section.label, exact: true })).toHaveAttribute("href", `#${section.id}`);

    const target = page.locator(`section#${section.id}`);
    await expect(target).toHaveCount(1);
    await expect(target.getByRole("heading", { level: 2, name: section.heading, exact: true })).toBeVisible();
  }

  for (const group of guideSections.filter(({ id }) => ["work", "discovery", "control", "system"].includes(id))) {
    await expect(page.locator(`section#${group.id}`)).toBeVisible();
  }
});

test("contents anchors address their section and page cards link to every operator route", async ({ page }) => {
  await openGuide(page);

  const contents = page.getByRole("navigation", { name: "Содержание инструкции" });
  for (const section of guideSections) {
    await contents.getByRole("link", { name: section.label, exact: true }).click();
    await expect(page).toHaveURL(new RegExp(`/help#${section.id}$`));
    await expect(page.locator(`section#${section.id}:target`)).toHaveCount(1);
  }

  for (const route of guideRoutes) {
    const card = page.locator(`article[data-guide-href="${route.href}"]`);
    await expect(card).toHaveCount(1);
    await expect(card.getByRole("heading", { level: 3, name: route.label, exact: true })).toBeVisible();
    const link = card.getByRole("link", { name: "Открыть раздел", exact: true });
    await expect(link).toHaveAttribute("href", route.href);
  }
});

test("guide details work from the keyboard and reset after reload", async ({ page }) => {
  await openGuide(page);

  const actions = detailsForSummary(page, "Основные действия").first();
  await expect(actions).not.toHaveAttribute("open", "");

  const summary = actions.locator("summary");
  await summary.focus();
  await expect(summary).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(actions).toHaveAttribute("open", "");

  await page.reload({ waitUntil: "domcontentloaded" });
  await expect(page.getByRole("heading", { level: 1, name: "Рабочий справочник VeriFlow", exact: true })).toBeVisible();
  await expect(detailsForSummary(page, "Основные действия").first()).not.toHaveAttribute("open", "");
});

test("status search matches Russian labels, raw values and explanatory meaning", async ({ page }) => {
  await openGuide(page);

  const search = page.getByRole("searchbox", { name: "Найти статус" });
  await expect(search).toBeVisible();

  await search.fill("В очереди");
  await expect(page.getByText("queued", { exact: true }).first()).toBeVisible();

  await search.fill("manual_review");
  await expect(page.getByText("Ручная проверка", { exact: true }).first()).toBeVisible();

  await search.fill("требует решения оператора");
  await expect(page.getByText("manual_review", { exact: true }).first()).toBeVisible();
});

test("marks administrator-only actions without hiding the operator guide", async ({ page }) => {
  await openGuide(page);

  const markers = page.getByText("Нужен администратор", { exact: true });
  expect(await markers.count()).toBeGreaterThan(0);
  await expect(markers.first()).toBeVisible();

  const adminDetails = detailsForSummary(page, "Для администратора");
  await expect(adminDetails).toHaveCount(1);
  await adminDetails.locator("summary").focus();
  await page.keyboard.press("Enter");
  await expect(adminDetails).toHaveAttribute("open", "");
  await expect(adminDetails).toContainText(/пул|endpoint|пользовател/i);
});

test("the complete guide remains free of horizontal overflow on mobile", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await openGuide(page);

  await expectNoHorizontalOverflow(page);
  await expect(page.getByRole("navigation", { name: "Содержание инструкции" })).toBeVisible();

  for (const section of guideSections) {
    await expect(page.locator(`section#${section.id}`)).toBeVisible();
  }
});

function escapeRegExp(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
