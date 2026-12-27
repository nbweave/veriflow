import { existsSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { chromium, type Browser } from "playwright";

const chromiumExecutableExists = existsSync(chromium.executablePath());
if (process.env.CI && !chromiumExecutableExists) throw new Error("Chromium is required for browser-realm tests in CI");
const describeWithChromium = chromiumExecutableExists ? describe : describe.skip;

describeWithChromium("NodeBB legacy registration script marker in a browser realm", () => {
  let browser: Browser | null = null;

  beforeAll(async () => {
    try {
      browser = await chromium.launch({ headless: true });
    } catch (error) {
      if (process.env.CI) throw error;
    }
  });

  afterAll(async () => {
    await browser?.close();
  });

  it("matches NodeBB's non-normalized raw src attribute by the stable client suffix", async () => {
    if (!browser) return;
    const page = await browser.newPage();
    try {
      await page.setContent(`
        <html>
          <head><base href="https://forum-nodebb.example/"></head>
          <body class="page-register">
            <script type="application/json" src="/assets/src/modules/../client/register.js?v=production-build"></script>
          </body>
        </html>
      `);

      const script = page.locator("script").first();
      expect(await script.getAttribute("src")).toBe("/assets/src/modules/../client/register.js?v=production-build");
      expect(await script.evaluate((element) => (element as HTMLScriptElement).src)).toContain("/assets/src/client/register.js?v=production-build");
      expect(await page.locator("script[src*='/assets/src/client/register.js']").count()).toBe(0);
      expect(await page.locator("script[src*='/client/register.js']").count()).toBe(1);
    } finally {
      await page.close();
    }
  });
});
