import { fileURLToPath } from "node:url";
import { defineConfig, devices } from "@playwright/test";

// Isolated local verification only. No remote base URL, API, or reused server.
const baseURL = "http://127.0.0.1:3119";
const appDirectory = fileURLToPath(new URL("../../../", import.meta.url));

export default defineConfig({
  testDir: ".",
  testMatch: "**/projects-hardening.browser.tsx",
  outputDir: "../../../output/playwright/projects-hardening",
  fullyParallel: false,
  workers: 1,
  retries: 0,
  forbidOnly: true,
  timeout: 45_000,
  expect: { timeout: 8_000 },
  reporter: "list",
  use: { ...devices["Desktop Chrome"], baseURL, serviceWorkers: "block", trace: "retain-on-failure" },
  webServer: {
    command: "pnpm exec next dev --hostname 127.0.0.1 -p 3119",
    cwd: appDirectory,
    url: baseURL,
    reuseExistingServer: false,
    timeout: 120_000,
    env: {
      NODE_ENV: "development",
      NEXT_PUBLIC_VERIFLOW_MOCK_API: "0",
      NEXT_PUBLIC_API_URL: "/api",
      // Every API request is fulfilled by the test. A missed interception must
      // fail locally, never reach the default backend or an inherited API URL.
      INTERNAL_API_URL: "http://127.0.0.1:9",
      NEXT_TELEMETRY_DISABLED: "1",
    },
  },
});
