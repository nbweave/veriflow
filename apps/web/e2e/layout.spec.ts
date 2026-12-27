import { expect, test } from "@playwright/test";

import { expectNoHorizontalOverflow, keyResponsiveRoutes, openOperatorPage, operatorRoutes, prepareOperatorSession, waitForPaint } from "./support/ui";

const primaryViewports = [
  { name: "desktop", width: 1440, height: 1000 },
  { name: "mobile", width: 390, height: 844 }
] as const;

test.beforeEach(async ({ page }) => {
  await prepareOperatorSession(page);
});

for (const viewport of primaryViewports) {
  test.describe(`${viewport.name} ${viewport.width}px`, () => {
    test.use({ viewport: { width: viewport.width, height: viewport.height } });

    for (const route of operatorRoutes) {
      test(`${route.title}: renders without document overflow`, async ({ page }) => {
        await openOperatorPage(page, route.path, route.title);
        await expectNoHorizontalOverflow(page);
      });
    }
  });
}

for (const viewport of [
  { width: 1024, height: 900 },
  { width: 768, height: 1024 }
] as const) {
  test.describe(`responsive boundary ${viewport.width}px`, () => {
    test.use({ viewport });

    for (const route of keyResponsiveRoutes) {
      test(`${route.title}: remains aligned`, async ({ page }) => {
        await openOperatorPage(page, route.path, route.title);
        await expectNoHorizontalOverflow(page);

        const header = page.locator("main > div").first().getByRole("heading", { level: 1, name: route.title, exact: true });
        const box = await header.boundingBox();
        expect(box).not.toBeNull();
        expect(box!.x).toBeGreaterThanOrEqual(0);
        expect(box!.x + box!.width).toBeLessThanOrEqual(viewport.width + 1);
      });
    }
  });
}

test("top bar controls keep a consistent 36px height", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  await openOperatorPage(page, "/dashboard", "Обзор");

  const header = page.locator("body > div > div > header");
  const command = header.getByRole("button", { name: "Перейти к разделу" });
  const project = header.getByRole("link", { name: "Проект" });

  await expect(command).toHaveCSS("height", "36px");
  await expect(project).toHaveCSS("height", "36px");
  await expect(header.getByRole("button", { name: "Меню профиля" })).toHaveCount(0);
});

test("status pills stay compact and do not stretch their rows", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  await openOperatorPage(page, "/results", "Результаты");

  const badges = page.locator(".badge:visible");
  await expect(badges.first()).toBeVisible();
  const boxes = await badges.evaluateAll((elements) => elements.map((element) => {
    const box = element.getBoundingClientRect();
    return { height: Math.round(box.height), width: box.width };
  }));

  for (const box of boxes) {
    expect(box.height).toBeGreaterThanOrEqual(20);
    expect(box.height).toBeLessThanOrEqual(26);
    expect(box.width).toBeLessThanOrEqual(196);
  }
});

test("nonce-bearing theme bootstrap hydrates without a console mismatch", async ({ page }) => {
  const hydrationMessages: string[] = [];
  const pageErrors: string[] = [];
  page.on("console", (message) => {
    if (!["error", "warning"].includes(message.type())) return;
    const text = message.text();
    if (/hydration|hydrated|server rendered html|did not match/i.test(text)) hydrationMessages.push(text);
  });
  page.on("pageerror", (error) => pageErrors.push(error.message));

  const response = await page.goto("/dashboard", { waitUntil: "domcontentloaded" });
  await expect(page.locator("main").getByRole("heading", { level: 1, name: "Обзор", exact: true })).toBeVisible();
  await page.waitForLoadState("networkidle");
  await waitForPaint(page);

  const csp = response?.headers()["content-security-policy"] ?? "";
  const scriptNonce = await page.locator("script[data-veriflow-theme-bootstrap]").evaluate(
    (element) => (element as HTMLScriptElement).nonce
  );
  expect(scriptNonce).not.toBe("");
  expect(csp).toContain(`script-src 'self' 'nonce-${scriptNonce}' 'strict-dynamic'`);
  expect(csp).not.toContain("script-src 'self' 'unsafe-inline'");
  expect(hydrationMessages).toEqual([]);
  expect(pageErrors).toEqual([]);
});
