import { expect, test, type Locator, type Page } from "@playwright/test";

import { expectNoHorizontalOverflow, keyResponsiveRoutes, openOperatorPage, operatorRoutes, prepareOperatorSession } from "./support/ui";

test.beforeEach(async ({ page }) => {
  await prepareOperatorSession(page);
});

async function selectTheme(page: Page, scope: Locator, theme: "Светлая" | "Тёмная" | "Системная") {
  await getThemeButton(scope).click();
  await page.getByRole("menuitemradio", { name: theme, exact: true }).click();
}

function getThemeButton(scope: Locator) {
  return scope.getByRole("button", { name: /^Тема(?: интерфейса: .+)?$/ });
}

const navGroupLabels = ["Работа", "Модуль поиска", "Контроль", "Система"] as const;

async function expectNavGroupOrder(navigation: Locator) {
  const groups = navigation.locator(":scope > section");
  await expect(groups).toHaveCount(navGroupLabels.length);
  expect(await groups.evaluateAll((elements) => elements.map((element) => element.getAttribute("aria-label"))))
    .toEqual(Array.from(navGroupLabels));
}

async function expectExpandedNavGroupHeaders(scope: Locator, expectedHeight = 28) {
  const navigation = scope.getByRole("navigation", { name: "Основная навигация" });
  await expectNavGroupOrder(navigation);

  for (const label of navGroupLabels) {
    const group = navigation.locator(`section[aria-label="${label}"]`);
    const header = group.getByTestId("nav-group-header");
    const marker = header.getByTestId("nav-group-marker");
    const text = header.getByText(label, { exact: true });
    const chevron = header.getByTestId("nav-group-chevron");
    await expect(header).toBeVisible();
    await expect(header).not.toHaveAttribute("aria-hidden", "true");
    await expect(header).toHaveAttribute("aria-expanded", "true");
    await expect(header).toHaveCSS("height", `${expectedHeight}px`);
    await expect(marker).toBeVisible();
    await expect(text).toBeVisible();
    await expect(header.getByTestId("nav-group-rule")).toHaveCount(0);
    await expect(chevron).toBeVisible();

    const [headerBox, markerBox, textBox, chevronBox] = await Promise.all([
      header.boundingBox(),
      marker.boundingBox(),
      text.boundingBox(),
      chevron.boundingBox()
    ]);
    expect(headerBox).not.toBeNull();
    expect(markerBox).not.toBeNull();
    expect(textBox).not.toBeNull();
    expect(chevronBox).not.toBeNull();
    expect(Math.abs(textBox!.x - (markerBox!.x + markerBox!.width) - 8)).toBeLessThanOrEqual(1);
    expect(Math.abs(headerBox!.x + headerBox!.width - (chevronBox!.x + chevronBox!.width) - 12)).toBeLessThanOrEqual(1);
    expect(chevronBox!.x - (textBox!.x + textBox!.width)).toBeGreaterThanOrEqual(8);
  }
}

async function expectCollapsedNavGroupHeaders(scope: Locator) {
  const navigation = scope.getByRole("navigation", { name: "Основная навигация" });
  await expectNavGroupOrder(navigation);

  for (const label of navGroupLabels) {
    const group = navigation.locator(`section[aria-label="${label}"]`);
    const header = group.getByTestId("nav-group-header");
    const rule = header.getByTestId("nav-group-rule");
    await expect(header).toBeVisible();
    await expect(header).toHaveAttribute("aria-hidden", "true");
    await expect(header).toHaveCSS("height", "12px");
    await expect(header.getByTestId("nav-group-marker")).toHaveCount(0);
    await expect(header.getByText(label, { exact: true })).toHaveCount(0);
    await expect(rule).toBeVisible();

    const [headerBox, ruleBox] = await Promise.all([header.boundingBox(), rule.boundingBox()]);
    expect(headerBox).not.toBeNull();
    expect(ruleBox).not.toBeNull();
    expect(Math.abs(ruleBox!.width - 24)).toBeLessThanOrEqual(1);
    expect(Math.abs(ruleBox!.x + ruleBox!.width / 2 - (headerBox!.x + headerBox!.width / 2))).toBeLessThanOrEqual(1);
    expect(ruleBox!.height).toBeLessThanOrEqual(1.5);
  }
}

async function expectEdgeToEdgeSquare(control: Locator, container: Locator) {
  await expect(control).toHaveCSS("border-radius", "0px");
  const [controlBox, containerBox] = await Promise.all([control.boundingBox(), container.boundingBox()]);
  expect(controlBox).not.toBeNull();
  expect(containerBox).not.toBeNull();
  expect(Math.abs(controlBox!.x - containerBox!.x)).toBeLessThanOrEqual(1);
  expect(Math.abs(controlBox!.x + controlBox!.width - (containerBox!.x + containerBox!.width))).toBeLessThanOrEqual(1);
}

async function expectIconCentersAligned(referenceLink: Locator, controls: Locator[]) {
  const referenceBox = await referenceLink.locator("svg").first().boundingBox();
  expect(referenceBox).not.toBeNull();
  const referenceCenter = referenceBox!.x + referenceBox!.width / 2;

  for (const control of controls) {
    const iconBox = await control.locator("svg").first().boundingBox();
    expect(iconBox).not.toBeNull();
    expect(
      Math.abs(iconBox!.x + iconBox!.width / 2 - referenceCenter),
      `Icon centers must align: nav=${referenceCenter}, control=${iconBox!.x + iconBox!.width / 2}`
    ).toBeLessThanOrEqual(1);
  }
}

async function expectFooterRowsStable(referenceLink: Locator, theme: Locator, logout: Locator) {
  const [referenceBox, themeBox, logoutBox] = await Promise.all([
    referenceLink.boundingBox(),
    theme.boundingBox(),
    logout.boundingBox()
  ]);
  expect(referenceBox).not.toBeNull();
  expect(themeBox).not.toBeNull();
  expect(logoutBox).not.toBeNull();
  expect(Math.abs(themeBox!.height - referenceBox!.height)).toBeLessThanOrEqual(1);
  expect(Math.abs(logoutBox!.height - referenceBox!.height)).toBeLessThanOrEqual(1);
  expect(Math.abs(logoutBox!.y - (themeBox!.y + themeBox!.height))).toBeLessThanOrEqual(1);
}

async function expectBrandControl(scope: Locator, container: Locator) {
  const brand = scope.getByRole("link", { name: "VeriFlow — обзор", exact: true });
  await expect(brand).toBeVisible();
  await expectEdgeToEdgeSquare(brand, container);
  await expect(brand.getByText("A", { exact: true })).toHaveCount(0);
  const logo = brand.locator("img");
  await expect(logo).toHaveCount(1);
  await expect(logo).toBeVisible();
  await expect(logo).toHaveAttribute("alt", "");
  await expect(logo).toHaveAttribute("aria-hidden", "true");
}

test("theme menu switches to light mode and persists the preference", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  await openOperatorPage(page, "/dashboard", "Обзор");

  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  const sidebar = page.locator('aside[aria-label="Боковая навигация"]');
  await selectTheme(page, sidebar, "Светлая");

  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
  await expect(page.locator("html")).toHaveAttribute("data-theme-preference", "light");
  await expect(page.locator("body")).toHaveCSS("background-color", "rgb(247, 247, 247)");
  await expect(page.locator('aside[aria-label="Боковая навигация"] > div')).toHaveCSS("background-color", "rgb(238, 238, 238)");
  await expect.poll(() => page.evaluate(() => window.localStorage.getItem("veriflow-theme"))).toBe("light");

  await page.reload({ waitUntil: "domcontentloaded" });
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
  await expect(page.locator("main").getByRole("heading", { level: 1, name: "Обзор" })).toBeVisible();

  await getThemeButton(sidebar).click();
  await expect(page.getByRole("menuitemradio", { name: "Светлая" })).toHaveAttribute("data-state", "checked");
  await page.keyboard.press("Escape");

  for (const route of operatorRoutes) {
    await openOperatorPage(page, route.path, route.title);
    await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
    await expectNoHorizontalOverflow(page);
  }
});

test("light theme remains aligned on mobile", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await openOperatorPage(page, "/dashboard", "Обзор");

  await page.getByRole("button", { name: "Открыть меню" }).click();
  const drawer = page.getByRole("dialog", { name: "Навигация VeriFlow" });
  await selectTheme(page, drawer, "Светлая");

  for (const route of keyResponsiveRoutes) {
    await openOperatorPage(page, route.path, route.title);
    await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
    await expectNoHorizontalOverflow(page);
  }
});

test("light sidebar has distinct hover and active states", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  await openOperatorPage(page, "/dashboard", "Обзор");

  const sidebar = page.locator('aside[aria-label="Боковая навигация"]');
  await selectTheme(page, sidebar, "Светлая");

  const activeLink = page.getByRole("link", { name: "Обзор", exact: true });
  const hoverLink = page.getByRole("link", { name: "Площадки", exact: true });
  await expect(activeLink).toHaveCSS("background-color", "rgb(208, 208, 208)");
  await expect(activeLink).toHaveCSS("border-color", "rgb(189, 189, 189)");
  await hoverLink.hover();
  await expect(hoverLink).toHaveCSS("background-color", "rgb(221, 221, 221)");
  await expect(activeLink).toHaveCSS("height", "36px");
  await expect(activeLink).toHaveCSS("border-radius", "0px");
  await expect(sidebar).toHaveCSS("width", "224px");
  const nextLink = page.getByRole("link", { name: "Проекты", exact: true });
  const [activeBox, nextBox, hoverBox, sidebarBox] = await Promise.all([
    activeLink.boundingBox(),
    nextLink.boundingBox(),
    hoverLink.boundingBox(),
    sidebar.boundingBox()
  ]);
  expect(activeBox).not.toBeNull();
  expect(nextBox).not.toBeNull();
  expect(hoverBox).not.toBeNull();
  expect(sidebarBox).not.toBeNull();
  expect(Math.abs(nextBox!.y - (activeBox!.y + activeBox!.height))).toBeLessThan(1);
  expect(Math.abs(activeBox!.x - sidebarBox!.x)).toBeLessThan(1);
  expect(
    Math.abs(activeBox!.x + activeBox!.width - (sidebarBox!.x + sidebarBox!.width - 1)),
  ).toBeLessThan(1);
  expect(Math.abs(hoverBox!.x - sidebarBox!.x)).toBeLessThan(1);
  expect(
    Math.abs(hoverBox!.x + hoverBox!.width - (sidebarBox!.x + sidebarBox!.width - 1)),
  ).toBeLessThan(1);
});

test("brand and footer controls stay edge-to-edge and aligned in every navigation mode", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  await openOperatorPage(page, "/dashboard", "Обзор");

  const header = page.locator("header");
  const sidebar = page.locator('aside[aria-label="Боковая навигация"]');
  const sidebarFooter = sidebar.getByTestId("sidebar-footer");
  const expandedTheme = getThemeButton(sidebarFooter);
  const expandedLogout = sidebarFooter.getByRole("button", { name: "Выйти" });
  const expandedNavLink = sidebar.getByRole("link", { name: "Обзор", exact: true });

  await expect(page.getByRole("button", { name: "Меню профиля" })).toHaveCount(0);
  await expect(header.getByRole("button", { name: /^Тема/ })).toHaveCount(0);
  await expect(sidebarFooter.getByText("Рабочее пространство", { exact: true })).toHaveCount(0);
  await expectBrandControl(sidebar, sidebar);
  await expect(expandedTheme).toBeVisible();
  await expect(expandedLogout).toBeVisible();
  await expectEdgeToEdgeSquare(expandedTheme, sidebar);
  await expectEdgeToEdgeSquare(expandedLogout, sidebar);
  await expectIconCentersAligned(expandedNavLink, [expandedTheme, expandedLogout]);
  await expectFooterRowsStable(expandedNavLink, expandedTheme, expandedLogout);

  const [expandedSidebarBox, expandedThemeBox, expandedLogoutBox] = await Promise.all([
    sidebar.boundingBox(),
    expandedTheme.boundingBox(),
    expandedLogout.boundingBox()
  ]);
  expect(expandedSidebarBox).not.toBeNull();
  expect(expandedThemeBox).not.toBeNull();
  expect(expandedLogoutBox).not.toBeNull();
  expect(expandedThemeBox!.y).toBeGreaterThan(expandedSidebarBox!.y + expandedSidebarBox!.height * 0.75);
  expect(expandedThemeBox!.y).toBeLessThan(expandedLogoutBox!.y);

  await page.getByRole("button", { name: "Свернуть меню" }).click();
  await expect(sidebar).toHaveCSS("width", "56px");
  const collapsedFooter = sidebar.getByTestId("sidebar-footer");
  const collapsedTheme = getThemeButton(collapsedFooter);
  const collapsedLogout = collapsedFooter.getByRole("button", { name: "Выйти" });
  const collapsedNavLink = sidebar.getByRole("link", { name: "Обзор", exact: true });
  await expectBrandControl(sidebar, sidebar);
  await expect(collapsedTheme).toBeVisible();
  await expect(collapsedLogout).toBeVisible();
  await expectEdgeToEdgeSquare(collapsedTheme, sidebar);
  await expectEdgeToEdgeSquare(collapsedLogout, sidebar);
  await expectIconCentersAligned(collapsedNavLink, [collapsedTheme, collapsedLogout]);
  await expectFooterRowsStable(collapsedNavLink, collapsedTheme, collapsedLogout);
  await collapsedTheme.focus();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("menuitemradio", { name: "Светлая", exact: true })).toBeVisible();
  await expect(page.getByRole("menuitemradio", { name: "Тёмная", exact: true })).toBeVisible();
  await expect(page.getByRole("menuitemradio", { name: "Системная", exact: true })).toBeVisible();
  await page.keyboard.press("Escape");

  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole("button", { name: "Открыть меню" }).click();
  const drawer = page.getByRole("dialog", { name: "Навигация VeriFlow" });
  const mobileFooter = drawer.getByTestId("sidebar-footer");
  const mobileTheme = getThemeButton(mobileFooter);
  const mobileLogout = mobileFooter.getByRole("button", { name: "Выйти" });
  const mobileNavLink = drawer.getByRole("link", { name: "Обзор", exact: true });
  await expect(drawer).toBeVisible();
  await expect.poll(async () => Math.round((await drawer.boundingBox())?.x ?? -1)).toBe(0);
  await expectBrandControl(drawer, drawer);
  await expect(mobileTheme).toBeVisible();
  await expect(mobileLogout).toBeVisible();
  await expectEdgeToEdgeSquare(mobileTheme, drawer);
  await expectEdgeToEdgeSquare(mobileLogout, drawer);
  await expectIconCentersAligned(mobileNavLink, [mobileTheme, mobileLogout]);
  await expectFooterRowsStable(mobileNavLink, mobileTheme, mobileLogout);
  await expectNoHorizontalOverflow(page);
  await mobileTheme.focus();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("menuitemradio", { name: "Светлая", exact: true })).toBeVisible();
  await expect(page.getByRole("menuitemradio", { name: "Тёмная", exact: true })).toBeVisible();
  await expect(page.getByRole("menuitemradio", { name: "Системная", exact: true })).toBeVisible();
});

test("navigation group headers preserve hierarchy across expanded, collapsed and mobile modes", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  await openOperatorPage(page, "/dashboard", "Обзор");

  const sidebar = page.locator('aside[aria-label="Боковая навигация"]');
  const expandedNavigation = sidebar.getByRole("navigation", { name: "Основная навигация" });
  const workspaceGroup = expandedNavigation.locator('section[aria-label="Работа"]');
  const discoveryGroup = expandedNavigation.locator('section[aria-label="Модуль поиска"]');
  const discoveryLink = discoveryGroup.getByRole("link", { name: "Поиск площадок", exact: true });
  await expectExpandedNavGroupHeaders(sidebar);
  await expect(sidebar.getByText("Рабочее пространство", { exact: true })).toHaveCount(0);
  await expect(workspaceGroup.getByRole("link", { name: "Поиск площадок", exact: true })).toHaveCount(0);
  await expect(discoveryGroup.getByRole("link")).toHaveCount(1);
  await expect(discoveryLink).toHaveAttribute("href", "/discovery");
  await expect(expandedNavigation.locator('a[href="/discovery"]')).toHaveCount(1);
  const expandedDiscoveryIconBox = await discoveryLink.locator("svg").boundingBox();
  expect(expandedDiscoveryIconBox).not.toBeNull();

  await page.getByRole("button", { name: "Свернуть меню" }).click();
  await expect(sidebar).toHaveCSS("width", "56px");
  await expectCollapsedNavGroupHeaders(sidebar);
  await expect(expandedNavigation.locator('a[href="/discovery"]')).toHaveCount(1);
  const collapsedDiscoveryIconBox = await discoveryLink.locator("svg").boundingBox();
  expect(collapsedDiscoveryIconBox).not.toBeNull();
  expect(Math.abs(collapsedDiscoveryIconBox!.x - expandedDiscoveryIconBox!.x)).toBeLessThan(1);
  await discoveryLink.hover();
  await expect(page.getByRole("tooltip", { name: "Поиск площадок" })).toBeVisible();

  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole("button", { name: "Открыть меню" }).click();
  const drawer = page.getByRole("dialog", { name: "Навигация VeriFlow" });
  await expect(drawer).toBeVisible();
  await expect.poll(async () => Math.round((await drawer.boundingBox())?.x ?? -1)).toBe(0);
  await expectExpandedNavGroupHeaders(drawer, 36);
  const mobileNavigation = drawer.getByRole("navigation", { name: "Основная навигация" });
  const mobileDiscoveryGroup = mobileNavigation.locator('section[aria-label="Модуль поиска"]');
  await expect(mobileDiscoveryGroup.getByRole("link")).toHaveCount(1);
  await expect(mobileNavigation.locator('a[href="/discovery"]')).toHaveCount(1);
  await expectNoHorizontalOverflow(page);

  await mobileDiscoveryGroup.getByRole("link", { name: "Поиск площадок", exact: true }).click();
  await expect(page).toHaveURL(/\/discovery(?:[?#].*)?$/);
  await expect(drawer).toBeHidden();
  await expect(page.locator("main").getByRole("heading", { level: 1, name: "Поиск площадок", exact: true })).toBeVisible();
});

test("navigation groups collapse independently, persist and keep compact icons available", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  await openOperatorPage(page, "/dashboard", "Обзор");

  const sidebar = page.locator('aside[aria-label="Боковая навигация"]');
  const navigation = sidebar.getByRole("navigation", { name: "Основная навигация" });
  const controlGroup = navigation.locator('section[aria-label="Контроль"]');
  const controlHeader = controlGroup.getByTestId("nav-group-header");
  const controlLinks = controlGroup.getByTestId("nav-group-links");
  const checksLink = controlGroup.locator('a[href="/checks"]');
  const collapseControl = controlHeader;

  await expect(collapseControl).toHaveAccessibleName("Свернуть раздел «Контроль»");
  await expect(collapseControl).toHaveAttribute("aria-expanded", "true");
  await expect(checksLink).toBeVisible();
  await collapseControl.click();
  await expect(controlHeader).toHaveAccessibleName("Развернуть раздел «Контроль»");
  await expect(controlHeader).toHaveAttribute("aria-expanded", "false");
  await expect(controlLinks).toHaveAttribute("data-state", "closed");
  await expect(controlLinks).toHaveAttribute("aria-hidden", "true");
  await expect(checksLink).toHaveAttribute("tabindex", "-1");
  await expect.poll(() => page.evaluate(() => window.localStorage.getItem("veriflow-sidebar-nav-groups-collapsed"))).toBe('["control"]');

  await page.reload({ waitUntil: "domcontentloaded" });
  await expect(page.locator("main").getByRole("heading", { level: 1, name: "Обзор", exact: true })).toBeVisible();
  await expect(controlHeader).toHaveAccessibleName("Развернуть раздел «Контроль»");
  await expect(controlHeader).toHaveAttribute("aria-expanded", "false");
  await expect(controlLinks).toHaveAttribute("data-state", "closed");

  await page.getByRole("button", { name: "Свернуть меню" }).click();
  await expect(sidebar).toHaveCSS("width", "56px");
  await expect(checksLink).toBeVisible();
  await expect(checksLink).not.toHaveAttribute("tabindex", "-1");

  await page.getByRole("button", { name: "Развернуть меню" }).click();
  await expect(sidebar).toHaveCSS("width", "224px");
  const expandControl = controlHeader;
  await expect(expandControl).toHaveAccessibleName("Развернуть раздел «Контроль»");
  await expect(expandControl).toHaveAttribute("aria-expanded", "false");
  await expandControl.click();
  await expect(checksLink).toBeVisible();
  await expect(controlLinks).toHaveAttribute("data-state", "open");
  await expect.poll(() => page.evaluate(() => window.localStorage.getItem("veriflow-sidebar-nav-groups-collapsed"))).toBe("[]");
});

test("desktop sidebar toggle stays on the upper edge in both states", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  await openOperatorPage(page, "/dashboard", "Обзор");

  const sidebar = page.locator('aside[aria-label="Боковая навигация"]');
  const stableLinks = [
    page.getByRole("link", { name: "Обзор", exact: true }),
    page.getByRole("link", { name: "Поиск площадок", exact: true }),
    page.getByRole("link", { name: "Проверки", exact: true }),
    page.getByRole("link", { name: "Прокси", exact: true })
  ];
  const collapseButton = page.getByRole("button", { name: "Свернуть меню" });
  const [expandedSidebarBox, expandedButtonBox, expandedLinkBoxes, expandedIconBoxes] = await Promise.all([
    sidebar.boundingBox(),
    collapseButton.boundingBox(),
    Promise.all(stableLinks.map((link) => link.boundingBox())),
    Promise.all(stableLinks.map((link) => link.locator("svg").first().boundingBox()))
  ]);
  expect(expandedSidebarBox).not.toBeNull();
  expect(expandedButtonBox).not.toBeNull();
  expect(
    Math.abs(expandedButtonBox!.x + expandedButtonBox!.width / 2 - (expandedSidebarBox!.x + expandedSidebarBox!.width - 1)),
  ).toBeLessThan(1);

  await collapseButton.click();
  const expandButton = page.getByRole("button", { name: "Развернуть меню" });
  await expect(sidebar).toHaveCSS("width", "56px");
  await expect(expandButton).toBeFocused();
  await expect.poll(() => page.evaluate(() => window.localStorage.getItem("veriflow-sidebar-collapsed"))).toBe("true");

  const [collapsedSidebarBox, collapsedButtonBox, collapsedLinkBoxes, collapsedIconBoxes] = await Promise.all([
    sidebar.boundingBox(),
    expandButton.boundingBox(),
    Promise.all(stableLinks.map((link) => link.boundingBox())),
    Promise.all(stableLinks.map((link) => link.locator("svg").first().boundingBox()))
  ]);
  expect(collapsedSidebarBox).not.toBeNull();
  expect(collapsedButtonBox).not.toBeNull();
  expect(Math.abs(collapsedButtonBox!.y - expandedButtonBox!.y)).toBeLessThan(1);
  expect(
    Math.abs(collapsedButtonBox!.x + collapsedButtonBox!.width / 2 - (collapsedSidebarBox!.x + collapsedSidebarBox!.width - 1)),
  ).toBeLessThan(1);

  for (const [index, expandedLinkBox] of expandedLinkBoxes.entries()) {
    const collapsedLinkBox = collapsedLinkBoxes[index];
    const expandedIconBox = expandedIconBoxes[index];
    const collapsedIconBox = collapsedIconBoxes[index];
    const expectedHeaderCompaction = (index + 1) * 16;
    expect(expandedLinkBox).not.toBeNull();
    expect(collapsedLinkBox).not.toBeNull();
    expect(expandedIconBox).not.toBeNull();
    expect(collapsedIconBox).not.toBeNull();
    expect(Math.abs(collapsedLinkBox!.y - (expandedLinkBox!.y - expectedHeaderCompaction))).toBeLessThan(1);
    expect(Math.abs(collapsedIconBox!.x - expandedIconBox!.x)).toBeLessThan(1);
  }
});

test("command menu traps focus, supports keyboard search and restores focus", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  await openOperatorPage(page, "/dashboard", "Обзор");

  const trigger = page.getByRole("button", { name: "Перейти к разделу" });
  await trigger.focus();
  await page.keyboard.press("Control+k");

  const dialog = page.getByRole("dialog", { name: "Перейти к разделу" });
  await expect(dialog).toBeVisible();
  const search = dialog.getByPlaceholder("Найти раздел…");
  await expect(search).toBeFocused();

  await search.fill("Настройки");
  await expect(dialog.getByRole("option", { name: /Настройки/ })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(trigger).toBeFocused();

  await page.keyboard.press("Control+k");
  await search.fill("Поиск площадок");
  await expect(dialog.getByText("Модуль поиска", { exact: true })).toBeVisible();
  const discoveryOption = dialog.getByRole("option", { name: /Поиск площадок/ });
  await expect(discoveryOption).toBeVisible();
  await discoveryOption.click();
  await expect(page).toHaveURL(/\/discovery(?:[?#].*)?$/);
  await expect(dialog).toBeHidden();
  await expect(page.getByRole("banner").getByText("Поиск площадок", { exact: true })).toBeVisible();
  await expect(page.getByRole("link", { name: "Поиск площадок", exact: true })).toHaveAttribute("aria-current", "page");
});

test("mobile navigation drawer closes with Escape and restores focus", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await openOperatorPage(page, "/dashboard", "Обзор");

  const trigger = page.getByRole("button", { name: "Открыть меню" });
  await trigger.click();
  const drawer = page.getByRole("dialog", { name: "Навигация VeriFlow" });
  await expect(drawer).toBeVisible();
  await expect(drawer.getByRole("navigation", { name: "Основная навигация" })).toBeVisible();
  await expect(page.locator("body")).toHaveCSS("overflow", "hidden");
  await expectNoHorizontalOverflow(page);

  await page.keyboard.press("Escape");
  await expect(drawer).toBeHidden();
  await expect(trigger).toBeFocused();
});

test("Discovery launch sheet is clean, full-screen on mobile and restores focus", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await openOperatorPage(page, "/discovery", "Поиск площадок");

  const trigger = page.getByRole("button", { name: "Новый запуск" });
  await trigger.click();

  const sheet = page.getByRole("dialog", { name: "Новый запуск" });
  await expect(sheet).toBeVisible();
  await expect(sheet.getByRole("listbox", { name: "Проекты" })).toBeHidden();
  await expect(sheet.getByRole("button", { name: "Запустить анализ" })).toBeVisible();
  await expect.poll(async () => (await sheet.boundingBox())?.x ?? -1).toBeGreaterThanOrEqual(0);
  await expect.poll(async () => {
    const current = await sheet.boundingBox();
    return current ? current.x + current.width : Number.POSITIVE_INFINITY;
  }).toBeLessThanOrEqual(391);
  const box = await sheet.boundingBox();
  expect(box).not.toBeNull();
  expect(box!.width).toBeGreaterThanOrEqual(389);

  await page.keyboard.press("Escape");
  await expect(sheet).toBeHidden();
  await expect(trigger).toBeFocused();
});

test("row details dialog stays inside the viewport and restores focus", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await openOperatorPage(page, "/results", "Результаты");

  const trigger = page.getByRole("button", { name: "Подробнее" }).first();
  await expect(trigger).toBeVisible();
  await trigger.click();

  const dialog = page.getByRole("dialog", { name: "Подробнее" });
  await expect(dialog).toBeVisible();
  const box = await dialog.boundingBox();
  expect(box).not.toBeNull();
  expect(box!.x).toBeGreaterThanOrEqual(0);
  expect(box!.y).toBeGreaterThanOrEqual(0);
  expect(box!.x + box!.width).toBeLessThanOrEqual(391);
  expect(box!.y + box!.height).toBeLessThanOrEqual(845);

  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(trigger).toBeFocused();
});

test("reduced-motion preference shortens interface transitions", async ({ browser }) => {
  const context = await browser.newContext({
    baseURL: test.info().project.use.baseURL as string,
    viewport: { width: 1440, height: 1000 },
    reducedMotion: "reduce"
  });
  const page = await context.newPage();
  await prepareOperatorSession(page);
  await openOperatorPage(page, "/dashboard", "Обзор");

  const duration = await page.getByRole("button", { name: "Перейти к разделу" }).evaluate((element) => {
    const raw = window.getComputedStyle(element).transitionDuration.split(",")[0]?.trim() ?? "0s";
    return raw.endsWith("ms") ? Number.parseFloat(raw) : Number.parseFloat(raw) * 1000;
  });
  expect(duration).toBeLessThanOrEqual(0.02);
  await context.close();
});
