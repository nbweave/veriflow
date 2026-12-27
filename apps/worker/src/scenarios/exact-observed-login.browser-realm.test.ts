import { existsSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { chromium, type Browser as PlaywrightBrowser } from "playwright";
import {
  attemptExactObservedAssignedCredentialLogin,
  type ExactObservedAuthenticatedLoginContract
} from "./playwright-steps";
import type { WorkerJobPayload } from "../api-client";

const chromiumExecutableExists = existsSync(chromium.executablePath());
if (process.env.CI && !chromiumExecutableExists) throw new Error("Chromium is required for browser-realm tests in CI");
const describeWithChromium = chromiumExecutableExists ? describe : describe.skip;
const loginUrl = "https://site.example/login";
const contract = {
  version: 1,
  kind: "authenticated_login_observed_v1",
  loginEntryUrl: loginUrl,
  observedUrl: loginUrl,
  observedAt: "2026-07-18T12:00:00.000Z",
  formSelector: "form#member-login",
  formAction: loginUrl,
  identifierSelector: "input#member-id",
  identifierKind: "username_or_email",
  passwordSelector: "input#member-password",
  submitSelector: "#member-submit"
} satisfies ExactObservedAuthenticatedLoginContract;

const job = {
  id: "job-1",
  executorType: "playwright",
  fallbackAction: "none",
  attempt: 1,
  maxAttempts: 1,
  timeoutSeconds: 30,
  project: { id: "project-1", number: "P-1", targetUrl: "https://target.example/" },
  site: {
    id: "site-1",
    domain: "site.example",
    url: "https://site.example/",
    supportsAnchor: true,
    supportsDescription: true
  },
  targetLink: { url: "https://target.example/", anchor: "Target", description: "Description", linkFormat: "anchor_html" },
  registrationIdentity: { username: "persisted-user" },
  email: { id: "email-1", email: "user@example.test", password: "mailbox-only-password" },
  siteAccount: { password: "site-only-password-Aa1!" }
} satisfies WorkerJobPayload;

describeWithChromium("exact observed authenticated-login browser contract", () => {
  let browser: PlaywrightBrowser | null = null;

  beforeAll(async () => {
    browser = await chromium.launch({ headless: true });
  });

  afterAll(async () => {
    await browser?.close();
  });

  it("uses the exact POST form once and does not discover a different login control", async () => {
    const activeBrowser = browser;
    if (!activeBrowser) throw new Error("Chromium did not start");
    const page = await activeBrowser.newPage();
    let postCount = 0;
    await page.route(loginUrl, async (route) => {
      if (route.request().method() === "POST") postCount += 1;
      await route.fulfill({
        contentType: "text/html",
        body: route.request().method() === "POST" ? "<main>Signed in</main>" : loginHtml("post")
      });
    });
    try {
      await page.goto(loginUrl, { waitUntil: "domcontentloaded" });
      await attemptExactObservedAssignedCredentialLogin(page, job, {}, contract, Date.now() + 10_000);

      expect(postCount).toBe(1);
      expect(await page.locator("input#member-id").count()).toBe(0);
    } finally {
      await page.close();
    }
  });

  it("rejects a changed GET form before it can receive credentials or submit", async () => {
    const activeBrowser = browser;
    if (!activeBrowser) throw new Error("Chromium did not start");
    const page = await activeBrowser.newPage();
    let postCount = 0;
    await page.route(loginUrl, async (route) => {
      if (route.request().method() === "POST") postCount += 1;
      await route.fulfill({ contentType: "text/html", body: loginHtml("get") });
    });
    try {
      await page.goto(loginUrl, { waitUntil: "domcontentloaded" });
      await expect(
        attemptExactObservedAssignedCredentialLogin(page, job, {}, contract, Date.now() + 10_000)
      ).rejects.toMatchObject({
        errorType: "manual_review",
        context: expect.objectContaining({ manualReviewCode: "authenticated_login_contract_mismatch" })
      });

      expect(postCount).toBe(0);
      expect(await page.locator("input#member-id").inputValue()).toBe("");
      expect(await page.locator("input#member-password").inputValue()).toBe("");
    } finally {
      await page.close();
    }
  });

});

function loginHtml(method: "get" | "post") {
  return `
    <form id="member-login" method="${method}" action="/login">
      <input id="member-id" name="identifier" autocomplete="username">
      <input id="member-password" type="password">
      <button id="member-submit" type="submit">Sign in</button>
    </form>
  `;
}
