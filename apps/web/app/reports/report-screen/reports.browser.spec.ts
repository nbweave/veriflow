import { expect, test, type Page } from "@playwright/test";
import { fixtureReports, installReportsBoundary, REPORTS_ORIGIN } from "./reports.browser-fixture";

const initialPendingTitle = "initial pending, unavailable, genuine empty and manual refresh rejection remain distinct";
const strictModeTitle = "StrictMode replay fences a nonempty obsolete initial request set";
let violations: string[];
test.beforeEach(async ({ page }, info) => { violations = await installReportsBoundary(page, info.title === initialPendingTitle || info.title === strictModeTitle); });
test.afterEach(async ({ page }) => {
  const browserViolations = await page.evaluate(() => window.__reportsBoundary?.violations ?? []);
  expect([...violations, ...browserViolations]).toEqual([]);
});

const downloadButtons = (page: Page) => page.getByRole("button", { name: /^Скачать отчёт / });
// Shell owns this main; Next's real open-shadow route announcer is under body.
const reportsAlerts = (page: Page) => page.getByRole("main").getByRole("alert");
async function expectReportOrder(page: Page, ids: string[]) {
  await expect(downloadButtons(page)).toHaveCount(ids.length);
  for (const [index, id] of ids.entries()) {
    await expect(downloadButtons(page).nth(index)).toHaveAttribute("aria-label", `Скачать отчёт ${id}`);
  }
}
async function openReports(page: Page) {
  await page.goto("/reports");
  await expect(downloadButtons(page)).toHaveCount(4);
}
async function holdReads(page: Page) {
  await page.evaluate(() => { window.__reportsBoundary.holdReads = true; });
}
async function awaitReadCount(page: Page, count: number) {
  await expect.poll(() => page.evaluate(() => window.__reportsBoundary.reads.length)).toBe(count);
}
async function refresh(page: Page, count: number) {
  await page.getByRole("button", { name: "Обновить", exact: true }).click();
  await awaitReadCount(page, count);
}
async function navigateAway(page: Page) {
  // Exercise visible client-side navigation on both layouts, not a document reload.
  const menu = page.getByRole("button", { name: "Открыть меню", exact: true });
  if (await menu.isVisible()) {
    await menu.click();
    await page.getByRole("dialog", { name: "Навигация VeriFlow", exact: true }).locator('nav a[href="/help"]').click();
  } else {
    await page.getByRole("complementary", { name: "Боковая навигация", exact: true }).locator('nav a[href="/help"]').click();
  }
  await expect(page).toHaveURL(`${REPORTS_ORIGIN}/help`);
  await expect(downloadButtons(page)).toHaveCount(0);
}

test(initialPendingTitle, async ({ page }) => {
  await page.goto("/reports");
  await expect(page.getByRole("status").filter({ hasText: "Загрузка отчётов" })).toBeVisible();
  await expect(page.locator('[data-slot="data-table"]')).toHaveCount(0);
  await expect(page.getByText("Отчётов пока нет", { exact: true })).toHaveCount(0);
  await expect.poll(() => page.evaluate(() => window.__reportsBoundary.reads.length)).toBeGreaterThan(0);
  await page.evaluate(() => window.__reportsBoundary.reads.forEach((read) => read.reject()));
  await expect(page.locator("next-route-announcer").getByRole("alert")).toHaveCount(1);
  await expect(page.getByRole("main").locator("next-route-announcer")).toHaveCount(0);
  await expect(reportsAlerts(page)).toContainText("Не удалось загрузить отчёты");
  await expect(page.getByText("Данные отчётов недоступны.")).toBeVisible();
  const initial = await page.evaluate(() => window.__reportsBoundary.reads.length);
  await refresh(page, initial + 1);
  await page.evaluate(() => window.__reportsBoundary.reads.at(-1)?.resolve([]));
  await expect(reportsAlerts(page)).toHaveCount(0);
  await expect(page.locator("next-route-announcer").getByRole("alert")).toHaveCount(1);
  await expect(page.locator('[data-slot="data-table"]').getByText("Отчётов пока нет", { exact: true }).filter({ visible: true })).toBeVisible();
  await refresh(page, initial + 2);
  await page.evaluate(() => window.__reportsBoundary.reads.at(-1)?.reject());
  await expect(reportsAlerts(page)).toContainText("Не удалось загрузить отчёты");
  await expect(page.getByRole("status").filter({ hasText: "актуальность не подтверждена" })).toBeVisible();
  await expect(page.getByText("Отчётов пока нет", { exact: true })).toHaveCount(0);
});

test(strictModeTitle, async ({ page }) => {
  await page.goto("/reports");
  // The unchanged dev App Router uses StrictMode. Held reads ignore abort.
  await expect.poll(() => page.evaluate(() => window.__reportsBoundary.reads.length)).toBeGreaterThan(1);
  const latest = await page.evaluate(() => window.__reportsBoundary.reads.length - 1);
  const obsolete = Array.from({ length: latest }, (_, index) => index);
  expect(obsolete.length).toBeGreaterThan(0);
  await page.evaluate((index) => window.__reportsBoundary.reads[index].resolve([]), latest);
  const empty = page.locator('[data-slot="data-table"]').getByText("Отчётов пока нет", { exact: true }).filter({ visible: true });
  await expect(empty).toBeVisible();
  for (const index of obsolete) {
    await page.evaluate(({ index, rows }) => window.__reportsBoundary.reads[index].resolve(rows), { index, rows: fixtureReports });
  }
  await expect(empty).toBeVisible();
  await expect(downloadButtons(page)).toHaveCount(0);
  await expect(reportsAlerts(page)).toHaveCount(0);
});

for (const late of ["success", "failure"] as const) {
  test(`rapid Smoke round trip rejects a late old-filter ${late}`, async ({ page }) => {
    await openReports(page);
    await holdReads(page);
    const smoke = page.getByRole("checkbox", { name: "Smoke" });
    await smoke.check();
    await awaitReadCount(page, 1);
    await expect(downloadButtons(page)).toHaveCount(0);
    await smoke.uncheck();
    await awaitReadCount(page, 2);
    await page.evaluate((rows) => window.__reportsBoundary.reads[1].resolve(rows), [fixtureReports[1]]);
    await expect(downloadButtons(page)).toHaveCount(1);
    await page.evaluate((outcome) => {
      const old = window.__reportsBoundary.reads[0];
      if (outcome === "failure") old.reject();
      else old.resolve([{ id: "smoke-only", format: "xlsx", filePath: "synthetic-smoke.xlsx", createdAt: "2026-09-14T12:00:00Z", project: { number: "SMOKE" } }]);
    }, late);
    await expect(downloadButtons(page)).toHaveAttribute("aria-label", "Скачать отчёт zero");
    await expect(smoke).not.toBeChecked();
    await expect(reportsAlerts(page)).toHaveCount(0);
    expect(await page.evaluate(() => window.__reportsBoundary.reads.map((read) => read.path))).toEqual(["/api/reports?includeSmoke=true", "/api/reports"]);
  });
}

test("real desktop/mobile cells preserve ordering, summary unknown/false/zero, search and details", async ({ page }) => {
  await openReports(page);
  await expectReportOrder(page, ["legacy", "tie-a", "tie-b", "zero"]);
  await expect(page.locator("dd:visible").filter({ hasText: /^Неизвестно$/ })).toHaveCount(2);
  await expect(page.locator("dd:visible").filter({ hasText: /^Нет$/ })).toHaveCount(1);
  await expect(page.locator("dd:visible").filter({ hasText: /^Да$/ })).toHaveCount(1);
  await expect(page.locator("dd:visible").filter({ hasText: /^0 \/ 0$/ })).toHaveCount(1);
  await page.getByRole("textbox", { name: "Поиск", exact: true }).fill(" zero ");
  await expect(downloadButtons(page)).toHaveCount(1);
  await page.getByRole("button", { name: "Подробнее", exact: true }).click();
  await expect(page.getByRole("dialog")).toContainText("synthetic-zero.xlsx");
  await page.keyboard.press("Escape");
  await page.getByRole("textbox", { name: "Поиск", exact: true }).fill("does-not-exist");
  await expect(page.locator('[data-slot="data-table"]').getByText("По запросу ничего не найдено", { exact: true }).filter({ visible: true })).toBeVisible();
});

test("table preferences and search survive Smoke changes without exposing old rows", async ({ page }, info) => {
  await openReports(page);
  const pageSize = page.getByRole("combobox", { name: "Строк на странице" });
  await pageSize.click();
  await page.getByRole("option", { name: "50 строк", exact: true }).click();
  await expect(pageSize).toContainText("50");
  const before = info.project.name === "desktop" ? ["zero", "tie-b", "tie-a", "legacy"] : ["legacy", "tie-a", "tie-b", "zero"];
  if (info.project.name === "desktop") {
    await page.getByRole("button", { name: "Проект", exact: true }).click();
    await page.getByRole("button", { name: "Проект", exact: true }).click();
  }
  await expectReportOrder(page, before);
  await holdReads(page);
  const smoke = page.getByRole("checkbox", { name: "Smoke" });
  await smoke.check();
  await awaitReadCount(page, 1);
  await expect(downloadButtons(page)).toHaveCount(0);
  await expect(pageSize).toHaveCount(0);
  await page.evaluate((rows) => window.__reportsBoundary.reads[0].resolve(rows), fixtureReports);
  await expectReportOrder(page, before);
  await expect(pageSize).toContainText("50");
  const search = page.getByRole("textbox", { name: "Поиск", exact: true });
  await search.fill("tie");
  const ties = before.filter((id) => id.startsWith("tie-"));
  await expectReportOrder(page, ties);
  await smoke.uncheck();
  await awaitReadCount(page, 2);
  await expect(downloadButtons(page)).toHaveCount(0);
  await expect(search).toHaveValue("tie");
  await page.evaluate((rows) => window.__reportsBoundary.reads[1].resolve(rows), fixtureReports);
  await expect(search).toHaveValue("tie");
  await expectReportOrder(page, ties);
  await expect(pageSize).toContainText("50");
});

test("a multi-page list shrink returns to a valid page and truthful counters", async ({ page }) => {
  await openReports(page);
  await holdReads(page);
  const many = Array.from({ length: 61 }, (_, index) => ({
    ...fixtureReports[0], id: `page-${index}`, project: { number: `PAGE-${String(index).padStart(2, "0")}` }
  }));
  const table = page.locator('[data-slot="data-table"]');
  await refresh(page, 1);
  await page.evaluate((rows) => window.__reportsBoundary.reads[0].resolve(rows), many);
  await expect(downloadButtons(page)).toHaveCount(25);
  await expect(table.getByText("1–25 из 61", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Следующая страница", exact: true }).click();
  await expect(table.getByText("2 / 3", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Следующая страница", exact: true }).click();
  await expect(table.getByText("3 / 3", { exact: true })).toBeVisible();
  await expect(downloadButtons(page)).toHaveCount(11);
  await refresh(page, 2);
  await page.evaluate((rows) => window.__reportsBoundary.reads[1].resolve(rows), many.slice(0, 2));
  await expectReportOrder(page, ["page-0", "page-1"]);
  await expect(table.getByText("1 / 1", { exact: true })).toBeVisible();
  await expect(table.getByText("1–2 из 2", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Предыдущая страница", exact: true })).toBeDisabled();
  await expect(page.getByRole("button", { name: "Следующая страница", exact: true })).toBeDisabled();
  await expect(reportsAlerts(page)).toHaveCount(0);
});

test("malformed refresh is not an empty success, preserves stale rows, and clears only read errors on recovery", async ({ page }) => {
  await openReports(page);
  await holdReads(page);
  await refresh(page, 1);
  await page.evaluate(() => window.__reportsBoundary.reads[0].resolve({ reports: [] }));
  await expect(reportsAlerts(page)).toContainText("Некорректный ответ списка отчётов");
  await expect(downloadButtons(page)).toHaveCount(4);
  await expect(page.getByRole("status").filter({ hasText: "актуальность не подтверждена" })).toBeVisible();
  await refresh(page, 2);
  await page.evaluate((rows) => window.__reportsBoundary.reads[1].resolve(rows), fixtureReports);
  await expect(reportsAlerts(page)).toHaveCount(0);
  await expect(page.getByRole("status").filter({ hasText: "актуальность не подтверждена" })).toHaveCount(0);
});

for (const failure of ["network", "http", "blob"] as const) {
  test(`${failure} download failure stays with its report across filter and refresh`, async ({ page }) => {
    await openReports(page);
    await page.getByRole("button", { name: "Скачать отчёт legacy", exact: true }).click();
    await expect.poll(() => page.evaluate(() => window.__reportsBoundary.downloads.length)).toBe(1);
    await holdReads(page);
    await page.getByRole("checkbox", { name: "Smoke" }).check();
    await awaitReadCount(page, 1);
    await page.evaluate((rows) => window.__reportsBoundary.reads[0].resolve(rows), [fixtureReports[1]]);
    await expect(page.getByRole("button", { name: "Скачать отчёт zero", exact: true })).toBeDisabled();
    await refresh(page, 2);
    await page.evaluate((rows) => window.__reportsBoundary.reads[1].resolve(rows), [fixtureReports[1]]);
    await expect(page.getByRole("button", { name: "Скачать отчёт zero", exact: true })).toBeDisabled();
    if (failure === "blob") {
      await page.evaluate(() => window.__reportsBoundary.downloads[0].respond());
      await expect.poll(() => page.evaluate(() => window.__reportsBoundary.downloads[0].blobRequested)).toBe(true);
      await page.evaluate(() => window.__reportsBoundary.downloads[0].rejectBlob());
    } else {
      await page.evaluate((kind) => {
        if (kind === "http") window.__reportsBoundary.downloads[0].respond(403);
        else window.__reportsBoundary.downloads[0].reject();
      }, failure);
    }
    await expect(reportsAlerts(page)).toContainText("Не удалось скачать отчёт legacy (проект LEGACY)");
    await expect(page.getByRole("button", { name: "Скачать отчёт zero", exact: true })).toBeEnabled();
    await refresh(page, 3);
    await page.evaluate((rows) => window.__reportsBoundary.reads[2].resolve(rows), [fixtureReports[1]]);
    await expect(reportsAlerts(page)).toContainText("legacy");
    expect(await page.evaluate(() => window.__reportsBoundary.handoffs)).toEqual([]);
    expect(await page.evaluate(() => window.__reportsBoundary.downloads.length)).toBe(1);
  });
}

test("handoff preserves the filename/auth and does not revoke the blob on client unmount", async ({ page }) => {
  await openReports(page);
  await page.getByRole("button", { name: "Скачать отчёт legacy", exact: true }).click();
  await expect.poll(() => page.evaluate(() => window.__reportsBoundary.downloads.length)).toBe(1);
  await page.evaluate(() => window.__reportsBoundary.downloads[0].respond());
  await expect.poll(() => page.evaluate(() => window.__reportsBoundary.downloads[0].blobRequested)).toBe(true);
  await page.evaluate(() => window.__reportsBoundary.downloads[0].resolveBlob());
  await expect(page.getByRole("status").filter({ hasText: "Скачивание передано браузеру" })).toBeVisible();
  const handoff = await page.evaluate(() => ({
    path: window.__reportsBoundary.downloads[0].path,
    authorization: window.__reportsBoundary.downloads[0].authorization,
    files: window.__reportsBoundary.handoffs,
    revoked: window.__reportsBoundary.revoked
  }));
  expect(handoff.path).toBe("/api/reports/legacy/download");
  expect(handoff.authorization).toBeNull();
  expect(handoff.files).toHaveLength(1);
  expect(handoff.files[0].filename).toBe("report-legacy.xlsx");
  expect(handoff.revoked).toEqual([]);
  await navigateAway(page);
  expect(await page.evaluate(() => window.__reportsBoundary.revoked)).toEqual([]);
  // The unit boundary checks the 60-second release without altering browser/framework timers.
});

for (const stage of ["fetch", "blob"] as const) {
  test(`unmount during ${stage} ignores late abort-ignoring transport completion`, async ({ page }) => {
    await openReports(page);
    await page.getByRole("button", { name: "Скачать отчёт legacy", exact: true }).click();
    await expect.poll(() => page.evaluate(() => window.__reportsBoundary.downloads.length)).toBe(1);
    if (stage === "blob") {
      await page.evaluate(() => window.__reportsBoundary.downloads[0].respond());
      await expect.poll(() => page.evaluate(() => window.__reportsBoundary.downloads[0].blobRequested)).toBe(true);
    }
    await navigateAway(page);
    if (stage === "fetch") {
      await page.evaluate(() => window.__reportsBoundary.downloads[0].respond());
      await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve, 0))));
      await expect.poll(() => page.evaluate(() => window.__reportsBoundary.downloads[0].blobRequested)).toBe(false);
    } else {
      await page.evaluate(() => window.__reportsBoundary.downloads[0].resolveBlob());
    }
    expect(await page.evaluate(() => window.__reportsBoundary.handoffs)).toEqual([]);
    await expect(reportsAlerts(page).filter({ hasText: "отчёт legacy" })).toHaveCount(0);
  });
}
