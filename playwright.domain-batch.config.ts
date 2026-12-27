import { defineConfig } from "@playwright/test";
export default defineConfig({
  testDir: "./apps/web/e2e", testMatch: "domain-batch.spec.ts", workers: 1, timeout: 60_000,
  outputDir: "./artifacts/domain-batch-ui", use: { baseURL: "http://127.0.0.1:3005", headless: true },
  webServer: { command: "pnpm --filter @veriflow/web exec next dev --hostname 127.0.0.1 --port 3005", url: "http://127.0.0.1:3005/projects", reuseExistingServer: !process.env.CI, timeout: 120_000 },
});
