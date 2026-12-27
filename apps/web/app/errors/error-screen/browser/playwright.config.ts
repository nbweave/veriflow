import { fileURLToPath } from "node:url";
import { defineConfig, devices } from "@playwright/test";

// No environment-supplied URL, existing server, real API, or browser install.
const baseURL = "http://127.0.0.1:3219";

export default defineConfig({
  testDir: ".",
  testMatch: "**/*.browser.ts",
  outputDir: "../../../../../../docs/review/errors-ui-lifecycle-20260914/browser-output",
  fullyParallel: false,
  forbidOnly: true,
  retries: 0,
  workers: 1,
  timeout: 45_000,
  expect: { timeout: 8_000 },
  reporter: "line",
  use: {
    ...devices["Desktop Chrome"],
    baseURL,
    headless: true,
    serviceWorkers: "block",
    acceptDownloads: false,
    trace: "off",
    screenshot: "off",
    video: "off"
  },
  // Separate contexts, same isolated Chromium boundary; not a real-device claim.
  projects: [
    { name: "desktop" },
    { name: "mobile", use: { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true } }
  ],
  webServer: {
    name: "errors-loopback-only",
    command: "pnpm exec next dev --hostname 127.0.0.1 --port 3219",
    cwd: fileURLToPath(new URL("../../../../", import.meta.url)),
    env: {
      NODE_ENV: "development",
      NEXT_PUBLIC_API_URL: "/api",
      NEXT_PUBLIC_VERIFLOW_MOCK_API: "0",
      INTERNAL_API_URL: "http://127.0.0.1:9",
      NEXT_TELEMETRY_DISABLED: "1"
    },
    url: `${baseURL}/login`,
    reuseExistingServer: false,
    timeout: 120_000,
    gracefulShutdown: { signal: "SIGTERM", timeout: 5_000 }
  }
});
