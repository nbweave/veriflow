import { expect, test } from "@playwright/test";

test("MVP2 harness renders a query-controlled description as inert text", async ({ page }) => {
  const payload = '<img src=x onerror="globalThis.__mvp2Xss=true"><script>globalThis.__mvp2Xss=true</script>';
  const params = new URLSearchParams({ registered: "1", placed: "1", description: payload, target: "javascript:alert(1)" });

  await page.goto(`/mvp2-harness/security-test?${params.toString()}`);

  const result = page.locator("#result");
  await expect(result).toContainText(payload);
  await expect(result.locator("img, script")).toHaveCount(0);
  await expect(page.locator("#placedLink")).toHaveAttribute("href", "https://example.com/");
  expect(await page.evaluate(() => Boolean((globalThis as typeof globalThis & { __mvp2Xss?: boolean }).__mvp2Xss))).toBe(false);
});

test("MVP2 harness keeps the existing automation input compatible while publishing plain text", async ({ page }) => {
  await page.goto("/mvp2-harness/security-test?registered=1&user=security-test");
  await page.locator("#profileName").fill("Security test");
  await page.locator("#targetUrl").fill("https://example.com/target");
  await page.locator("#anchor").fill("Trusted anchor");
  await page.locator("#description").evaluate((element, value) => {
    element.innerHTML = value;
    element.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertHTML", data: value }));
  }, 'Profile text <a href="https://example.com/target">Trusted anchor</a>');

  await page.locator("#publish").click();

  await expect(page.locator("#result")).toContainText("Trusted anchor");
  await expect(page.locator("#result a")).toHaveCount(1);
  await expect(page.locator("#placedLink")).toHaveAttribute("href", "https://example.com/target");
});
