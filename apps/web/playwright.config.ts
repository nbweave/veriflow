import { fileURLToPath } from "node:url";
import { defineConfig, devices } from "@playwright/test";

const port = Number(process.env.VERIFLOW_UI_E2E_PORT ?? 3107);
const baseURL = process.env.VERIFLOW_UI_E2E_BASE_URL ?? `http://localhost:${port}`;
const appDirectory = fileURLToPath(new URL(".", import.meta.url));
const serverEnvironment = Object.fromEntries(
  Object.entries(process.env).filter((entry): entry is [string, string] => typeof entry[1] === "string")
);

export default defineConfig({
  testDir: "./e2e",
  outputDir: "./output/playwright/test-results",
  fullyParallel: true,
  forbidOnly: Boolean(process.env.CI),
  retries: process.env.CI ? 1 : 0,
  workers: process.env.CI ? 2 : 4,
  timeout: 45_000,
  expect: { timeout: 8_000 },
  reporter: [
    ["list"],
    ["html", { open: "never", outputFolder: "./output/playwright/report" }]
  ],
  use: {
    ...devices["Desktop Chrome"],
    baseURL,
    headless: process.env.PWUI_HEADED !== "true",
    actionTimeout: 10_000,
    navigationTimeout: 20_000,
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
    video: "retain-on-failure"
  },
  projects: [
    {
      name: "ui-chromium",
      use: { ...devices["Desktop Chrome"] }
    }
  ],
  webServer: process.env.VERIFLOW_UI_E2E_BASE_URL
    ? undefined
    : {
        name: "veriflow-web-mock",
        command: `pnpm exec next dev -p ${port}`,
        cwd: appDirectory,
        env: {
          ...serverEnvironment,
          NEXT_PUBLIC_VERIFLOW_MOCK_API: "1",
          NEXT_TELEMETRY_DISABLED: "1"
        },
        url: baseURL,
        timeout: 120_000,
        reuseExistingServer: false,
        gracefulShutdown: { signal: "SIGTERM", timeout: 5_000 },
        stdout: "ignore",
        stderr: "pipe"
      }
});
