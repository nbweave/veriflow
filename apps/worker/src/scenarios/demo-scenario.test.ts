import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BrowserContext, Page } from "playwright";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { WorkerJobPayload } from "../api-client";
import type { BrowserContextLease, BrowserPool } from "../browser-pool";
import type { WorkerConfig } from "../config";
import { runDemoScenario } from "./demo-scenario";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

describe("demo special scenario runtime", () => {
  it("uses a pooled context and writes JSON evidence without success trace or screenshot", async () => {
    const artifactsDir = await mkdtemp(join(tmpdir(), "veriflow-demo-"));
    temporaryDirectories.push(artifactsDir);
    const page = {
      on: vi.fn(),
      goto: vi.fn(async () => undefined),
      locator: vi.fn(() => ({ waitFor: vi.fn(async () => undefined) }))
    } as unknown as Page;
    const context = {
      setDefaultTimeout: vi.fn(),
      setDefaultNavigationTimeout: vi.fn(),
      newPage: vi.fn(async () => page)
    } as unknown as BrowserContext;
    const release = vi.fn(async () => undefined);
    const lease: BrowserContextLease = { context, browserId: 1, markBrowserError: vi.fn(), release };
    const acquireContext = vi.fn(async () => lease);

    const result = await runDemoScenario(workerConfig(artifactsDir), demoJob(), {
      browserPool: { acquireContext } as unknown as BrowserPool,
      deadlineAt: Date.now() + 10_000
    });

    expect(acquireContext).toHaveBeenCalledOnce();
    expect(release).toHaveBeenCalled();
    expect(result.tracePath).toBeUndefined();
    expect(result.screenshotPath).toMatch(/demo-result\.json$/);
    await expect(readFile(result.screenshotPath, "utf8")).resolves.toContain("https://target.example/page");
  });
});

function demoJob(): WorkerJobPayload {
  return {
    id: "job-demo-1",
    executorType: "playwright",
    fallbackAction: "none",
    attempt: 1,
    maxAttempts: 1,
    timeoutSeconds: 60,
    project: { id: "project-1", number: "AUTO-1", targetUrl: "https://target.example/page" },
    site: {
      id: "site-demo",
      domain: "demo.example",
      url: "https://demo.example",
      supportsAnchor: true,
      supportsDescription: true,
      scenarios: [{ id: "scenario-demo", version: 1, status: "active", schema: { kind: "demo" } }]
    },
    targetLink: { url: "https://target.example/page", anchor: "target", linkFormat: "anchor_html" },
    proxy: null,
    email: null
  };
}

function workerConfig(artifactsDir: string): WorkerConfig {
  return {
    redisUrl: "redis://localhost:6379",
    apiBaseUrl: "http://localhost:4000/api",
    callbackToken: "test-token",
    concurrency: 1,
    artifactsDir,
    heartbeatFile: "/tmp/veriflow-worker-test-heartbeat.json",
    heartbeatIntervalMs: 10_000,
    heartbeatMaxAgeMs: 45_000,
    capMonsterBaseUrl: "https://api.capmonster.cloud",
    capGuruBaseUrl: "https://api.cap.guru"
  };
}
