import { defineConfig } from "@playwright/test";

// Local independent-review gate only. Start the web app separately with its mock API disabled.
// No webServer, installation, remote target, backend or provider is started by this configuration.
export default defineConfig({
  testDir: ".",
  testMatch: "*.browser.spec.ts",
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 45_000,
  expect: { timeout: 10_000 },
  outputDir: "/tmp/veriflow-discovery-ui-browser-results",
  reporter: "list",
  use: {
    baseURL: "http://127.0.0.1:3100",
    timezoneId: "Europe/London",
    viewport: { width: 1440, height: 1000 },
    serviceWorkers: "block",
    trace: "off",
    screenshot: "off",
    video: "off"
  },
  projects: [{ name: "chromium", use: { browserName: "chromium" } }]
});
