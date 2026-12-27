import { expect, test } from "@playwright/test";

import { expectNoHorizontalOverflow, openOperatorPage, prepareOperatorSession } from "./support/ui";

test.beforeEach(async ({ page }) => {
  await prepareOperatorSession(page);
});

test("results keep long values inside a stable desktop table", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  await openOperatorPage(page, "/results", "Результаты");

  const list = page.getByTestId("results-list");
  const table = list.locator('[data-slot="table"]:visible');
  const firstRow = table.locator("tbody tr").first();

  await expect(table).toHaveCount(1);
  await expect(list.getByTestId("result-card").filter({ visible: true })).toHaveCount(0);
  await expect(firstRow).toBeVisible();
  await expectNoHorizontalOverflow(page);

  const rowBox = await firstRow.boundingBox();
  const tableBox = await table.boundingBox();
  const listBox = await list.boundingBox();
  expect(rowBox).not.toBeNull();
  expect(tableBox).not.toBeNull();
  expect(listBox).not.toBeNull();
  expect(rowBox!.height).toBeLessThanOrEqual(96);
  expect(tableBox!.x).toBeGreaterThanOrEqual(listBox!.x);
  expect(tableBox!.x + tableBox!.width).toBeLessThanOrEqual(listBox!.x + listBox!.width + 1);

  await expect(page.getByText("URL размещения", { exact: true })).toHaveCount(0);
  await page.getByRole("button", { name: "Подробнее" }).click();
  const dialog = page.getByRole("dialog", { name: "Подробнее" });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByText("URL размещения", { exact: true })).toBeVisible();
});

test("results render one compact card layout on mobile", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await openOperatorPage(page, "/results", "Результаты");

  const list = page.getByTestId("results-list");
  const card = list.getByTestId("result-card").filter({ visible: true });
  await expect(list.locator('[data-slot="table"]:visible')).toHaveCount(0);
  await expect(card).toHaveCount(1);
  await expectNoHorizontalOverflow(page);

  const overflow = await card.evaluate((element) => element.scrollWidth - element.clientWidth);
  expect(overflow).toBeLessThanOrEqual(1);

  await card.getByRole("button", { name: "Подробнее" }).click();
  const dialog = page.getByRole("dialog", { name: "Подробнее" });
  await expect(dialog).toBeVisible();
  const box = await dialog.boundingBox();
  expect(box).not.toBeNull();
  expect(box!.x).toBeGreaterThanOrEqual(0);
  expect(box!.x + box!.width).toBeLessThanOrEqual(391);
});
