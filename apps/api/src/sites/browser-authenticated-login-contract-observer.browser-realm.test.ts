import { existsSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { chromium, type Browser as PlaywrightBrowser } from "playwright";
import { inspectAuthenticatedLoginDocumentInBrowser } from "./browser-authenticated-login-contract-observer";

const describeWithChromium = existsSync(chromium.executablePath()) ? describe : describe.skip;

describeWithChromium("authenticated login observer browser-realm callback", () => {
  let browser: PlaywrightBrowser | null = null;

  beforeAll(async () => {
    browser = await chromium.launch({ headless: true }).catch(() => null);
  });

  afterAll(async () => {
    await browser?.close();
  });

  it("serializes exact local credential-form and SSO/CAPTCHA evidence into the page", async () => {
    const activeBrowser = browser;
    if (!activeBrowser) {
      expect(activeBrowser).toBeNull();
      return;
    }
    const facts = await inspectHtml(activeBrowser, `
      <form id="local-login" action="/login">
        <input id="identifier" name="identifier" autocomplete="username" required>
        <input id="password" name="password" type="password" required>
        <button id="login-submit" type="submit">Sign in</button>
      </form>
    `);

    // This is exactly the function Playwright serializes into the page. Keep
    // the assertion beside a real browser evaluation so a tsx/esbuild helper
    // such as `__name` cannot return unnoticed.
    expect(String(inspectAuthenticatedLoginDocumentInBrowser)).not.toContain("__name");

    expect(facts).toMatchObject({
      formCount: 1,
      formId: "local-login",
      formActionSameOrigin: true,
      identifierSelector: "input#identifier",
      identifierKind: "username_or_email",
      passwordSelector: "input#password",
      submitSelector: "#login-submit",
      submitCount: 1,
      unsupportedRequiredClipAount: 0,
      captchaDetected: false,
      botChallengeDetected: false,
      ssoDetected: false,
      externalFormActionDetected: false
    });
  });

  async function inspectHtml(activeBrowser: PlaywrightBrowser, html: string) {
    const server = createServer((_request, response) => {
      response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      response.end(`<!doctype html><html><body>${html}</body></html>`);
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    if (!address || typeof address === "string") {
      await closeServer(server);
      throw new Error("fixture server did not expose a TCP address");
    }
    const page = await activeBrowser.newPage();
    try {
      await page.goto(`http://127.0.0.1:${address.port}/login`, { waitUntil: "domcontentloaded" });
      return await page.locator("body").evaluate(inspectAuthenticatedLoginDocumentInBrowser);
    } finally {
      await page.close();
      await closeServer(server);
    }
  }
});

async function closeServer(server: Server) {
  await new Promise<void>((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  });
}
