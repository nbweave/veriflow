import { existsSync } from "node:fs";
import { access, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { chromium, type Browser } from "playwright";
import type { WorkerJobPayload } from "../api-client";
import type { PlaywrightScenarioStep } from "./playwright-steps";
import { finishFailedTrace, startSchemaTraceIfSafe } from "./schema-scenario";

const chromiumExecutableExists = existsSync(chromium.executablePath());
if (process.env.CI && !chromiumExecutableExists) throw new Error("Chromium is required for browser-realm tests in CI");
const describeWithChromium = chromiumExecutableExists ? describe : describe.skip;
const SITE_PASSWORD_SENTINEL = "SITE_ACCOUNT_SECRET_ef30b326";
const CAPTCHA_TOKEN_SENTINEL = "CAPTCHA_TOKEN_SECRET_9630eb41";

describeWithChromium("schema trace secret canary in a real Chromium context", () => {
  let browser: Browser | null = null;

  beforeAll(async () => {
    browser = await chromium.launch({ headless: true });
  });

  afterAll(async () => {
    await browser?.close();
  });

  it("does not create a trace archive when a site-account password reaches the browser", async () => {
    if (!browser) throw new Error("Chromium did not start");
    await expectNoTrace(
      { ...secretFreeJob(), siteAccount: { password: SITE_PASSWORD_SENTINEL } },
      [{ action: "fill", selector: "#password", value: "{{sitePassword}}" }],
      SITE_PASSWORD_SENTINEL
    );
  });

  it("does not create a trace archive when a CAPTCHA-capable scenario applies a token", async () => {
    if (!browser) throw new Error("Chromium did not start");
    await expectNoTrace(
      secretFreeJob(),
      [{ action: "solveExtendedCaptcha", kind: "funcaptcha" }],
      CAPTCHA_TOKEN_SENTINEL
    );
  });

  it("still produces a failure trace for a genuinely secret-free public scenario", async () => {
    if (!browser) throw new Error("Chromium did not start");
    const directory = await mkdtemp(join(tmpdir(), "veriflow-safe-trace-canary-"));
    const tracePath = join(directory, "trace.zip");
    const context = await browser.newContext();
    try {
      const active = await startSchemaTraceIfSafe(
        context,
        secretFreeJob(),
        [{ action: "assertTextContains", selector: "body", value: "Public canary" }]
      );
      expect(active).toBe(context);
      const page = await context.newPage();
      await page.setContent("<main>Public canary</main>");
      await expect(finishFailedTrace(active, tracePath)).resolves.toBe(true);
      await expect(access(tracePath)).resolves.toBeUndefined();
    } finally {
      await context.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  async function expectNoTrace(job: WorkerJobPayload, steps: PlaywrightScenarioStep[], sentinel: string) {
    if (!browser) throw new Error("Chromium is unavailable");
    const directory = await mkdtemp(join(tmpdir(), "veriflow-secret-trace-canary-"));
    const tracePath = join(directory, "trace.zip");
    const context = await browser.newContext();
    try {
      const active = await startSchemaTraceIfSafe(context, job, steps);
      expect(active).toBeNull();
      const page = await context.newPage();
      await page.setContent("<form><input id='secret' type='hidden'></form>");
      await page.evaluate((value) => {
        const input = document.querySelector<HTMLInputElement>("#secret");
        if (input) input.value = value;
      }, sentinel);
      await expect(finishFailedTrace(active, tracePath)).resolves.toBe(false);
      await expect(access(tracePath)).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await context.close();
      await rm(directory, { recursive: true, force: true });
    }
  }
});

function secretFreeJob(): WorkerJobPayload {
  return {
    id: "trace-canary-job",
    executorType: "playwright",
    fallbackAction: "none",
    attempt: 1,
    maxAttempts: 1,
    timeoutSeconds: 30,
    project: { id: "project-1", number: "TRACE-1", targetUrl: "https://target.example/" },
    site: {
      id: "site-1",
      domain: "site.example",
      url: "https://site.example",
      supportsAnchor: true,
      supportsDescription: true,
      scenarios: []
    },
    proxy: null,
    email: null,
    siteAccount: null,
    cms: null
  };
}
