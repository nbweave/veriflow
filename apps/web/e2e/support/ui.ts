import { expect, type Page } from "@playwright/test";

export const operatorRoutes = [
  { path: "/dashboard", title: "Обзор" },
  { path: "/projects", title: "Проекты" },
  { path: "/sites", title: "Площадки" },
  { path: "/discovery", title: "Поиск площадок" },
  { path: "/jobs", title: "Задания" },
  { path: "/results", title: "Результаты" },
  { path: "/checks", title: "Проверки" },
  { path: "/errors", title: "Ошибки" },
  { path: "/reports", title: "Отчеты" },
  { path: "/proxies", title: "Прокси" },
  { path: "/emails", title: "Почты" },
  { path: "/settings", title: "Настройки" },
  { path: "/help", title: "Инструкция" }
] as const;

export const keyResponsiveRoutes = operatorRoutes.filter(({ path }) =>
  ["/dashboard", "/projects", "/sites", "/discovery", "/settings"].includes(path)
);

export async function prepareOperatorSession(page: Page) {
  await page.addInitScript(() => {
    window.localStorage.setItem("veriflow_token", "mock-visual-token");
    window.localStorage.setItem("veriflow_mock_role", "operator");
    if (!window.localStorage.getItem("veriflow-theme")) window.localStorage.setItem("veriflow-theme", "dark");
  });
}

export async function openOperatorPage(page: Page, path: string, title: string) {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));

  await page.goto(path, { waitUntil: "domcontentloaded" });
  await expect(page).toHaveURL(new RegExp(`${escapeRegExp(path)}(?:[?#].*)?$`));
  await expect(page.locator("main").getByRole("heading", { level: 1, name: title, exact: true })).toBeVisible();
  await page.waitForLoadState("networkidle");
  await waitForPaint(page);

  expect(errors, `Uncaught browser errors on ${path}`).toEqual([]);
}

export async function expectNoHorizontalOverflow(page: Page) {
  await expect.poll(
    () => page.evaluate(() => Math.max(0, document.documentElement.scrollWidth - document.documentElement.clientWidth)),
    { message: "The document must not create a horizontal scrollbar" }
  ).toBeLessThanOrEqual(1);
}

export async function waitForPaint(page: Page) {
  await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
}

function escapeRegExp(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
