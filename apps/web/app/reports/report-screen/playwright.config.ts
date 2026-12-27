import { fileURLToPath } from "node:url";
import { defineConfig } from "@playwright/test";

// This config never accepts a remote base URL or reuses an existing server.
export default defineConfig({
  testDir: ".",
  testMatch: "reports.browser.spec.ts",
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 30_000,
  reporter: "line",
  outputDir: fileURLToPath(new URL("../../../../../docs/review/reports-ui-lifecycle-20260914/browser-results/", import.meta.url)),
  use: {
    baseURL: "http://127.0.0.1:3108",
    browserName: "chromium",
    acceptDownloads: false,
    serviceWorkers: "block",
    trace: "off",
    screenshot: "off",
    video: "off"
  },
  projects: [
    { name: "desktop", use: { viewport: { width: 1280, height: 900 } } },
    { name: "mobile", use: { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true } }
  ],
  webServer: {
    command: "pnpm exec next dev --hostname 127.0.0.1 --port 3108",
    cwd: fileURLToPath(new URL("../../../", import.meta.url)),
    url: "http://127.0.0.1:3108/reports",
    reuseExistingServer: false,
    env: {
      NEXT_TELEMETRY_DISABLED: "1",
      NEXT_PUBLIC_API_URL: "/api",
      NEXT_PUBLIC_VERIFLOW_MOCK_API: "0",
      INTERNAL_API_URL: "http://127.0.0.1:9",
      HTTP_PROXY: "",
      HTTPS_PROXY: "",
      ALL_PROXY: "",
      http_proxy: "",
      https_proxy: "",
      all_proxy: "",
      NO_PROXY: "127.0.0.1,localhost",
      no_proxy: "127.0.0.1,localhost"
    }
  }
});
