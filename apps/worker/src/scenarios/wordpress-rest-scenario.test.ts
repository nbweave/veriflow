import { mkdtemp, readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { WorkerJobPayload } from "../api-client";
import type { WorkerConfig } from "../config";
import { runWordPressRestScenario } from "./wordpress-rest-scenario";

describe("WordPress REST scenario", () => {
  it("publishes once, confirms its marker, and never writes auth material to artifacts", async () => {
    const job = workerJob();
    const marker = `<!-- veriflow-job:${job.id} -->`;
    const request = vi.fn()
      .mockResolvedValueOnce(response(200, []))
      .mockResolvedValueOnce(response(201, { id: 42, slug: expectedSlug(), status: "publish", link: "https://example.com/veriflow/" }))
      .mockResolvedValueOnce(response(200, {
        id: 42,
        slug: expectedSlug(),
        status: "publish",
        link: "https://example.com/veriflow/",
        content: { raw: `${marker}<p>content</p>` }
      }));
    const artifactsDir = await mkdtemp(join(tmpdir(), "veriflow-wordpress-"));
    const result = await runWordPressRestScenario(config(artifactsDir), job, undefined, request);

    expect(result.placedUrl).toBe("https://example.com/veriflow/");
    expect(request.mock.calls.filter(([input]) => input.method === "POST")).toHaveLength(1);
    const artifacts = await Promise.all([result.screenshotPath, result.tracePath!, result.logPath].map((path) => readFile(path, "utf8")));
    expect(artifacts.join("\n")).not.toContain("app-secret-value");
    expect(artifacts.join("\n")).not.toContain("publisher");
    expect(artifacts.join("\n")).not.toContain("authorization");
  });

  it("reconciles an existing marker on retry without POST", async () => {
    const job = workerJob({ attempt: 2 });
    const request = vi.fn().mockResolvedValue(response(200, [{
      id: 42,
      slug: expectedSlug(),
      status: "publish",
      link: "https://example.com/veriflow/",
      content: { raw: `<!-- veriflow-job:${job.id} -->` }
    }]));
    const result = await runWordPressRestScenario(config(await mkdtemp(join(tmpdir(), "veriflow-wordpress-retry-"))), job, undefined, request);
    expect(result.placedUrl).toBe("https://example.com/veriflow/");
    expect(request).toHaveBeenCalledTimes(1);
    expect(request.mock.calls.some(([input]) => input.method === "POST")).toBe(false);
  });

  it("fails closed on a retry when the remote write cannot be reconciled", async () => {
    const job = workerJob({ attempt: 2 });
    const request = vi.fn().mockResolvedValue(response(200, []));
    await expect(runWordPressRestScenario(
      config(await mkdtemp(join(tmpdir(), "veriflow-wordpress-unknown-"))),
      job,
      undefined,
      request
    )).rejects.toMatchObject({ errorType: "wordpress_write_indeterminate", retryable: false });
    expect(request.mock.calls.some(([input]) => input.method === "POST")).toBe(false);
  });

  it("keeps the configured WordPress base path", async () => {
    const job = workerJob({
      cms: { ...workerJob().cms!, apiBaseUrl: "https://example.com/managed/blog/" }
    });
    const marker = `<!-- veriflow-job:${job.id} -->`;
    const request = vi.fn().mockResolvedValue(response(200, [{
      id: 42,
      slug: expectedSlug(),
      status: "publish",
      link: "https://example.com/managed/blog/veriflow/",
      content: { raw: marker }
    }]));

    await runWordPressRestScenario(config(await mkdtemp(join(tmpdir(), "veriflow-wordpress-path-"))), job, undefined, request);

    expect(request.mock.calls[0][0].url).toContain("/managed/blog/wp-json/wp/v2/posts?");
  });
});

function workerJob(overrides: Partial<WorkerJobPayload> = {}): WorkerJobPayload {
  return {
    id: "job-wordpress-1",
    executorType: "cms_api",
    fallbackAction: "none",
    attempt: 1,
    maxAttempts: 2,
    timeoutSeconds: 120,
    project: { id: "project-1", number: "CMS-CANARY", targetUrl: "https://target.example/page" },
    site: {
      id: "site-1",
      domain: "example.com",
      url: "https://example.com/",
      supportsAnchor: true,
      supportsDescription: true
    },
    targetLink: {
      url: "https://target.example/page",
      anchor: "Target",
      description: "Managed CMS canary",
      linkFormat: "anchor_html"
    },
    cms: {
      credentialId: "credential-1",
      version: 1,
      family: "wordpress",
      apiBaseUrl: "https://example.com/",
      auth: {
        kind: "wordpress_application_password",
        username: "publisher",
        applicationPassword: "app-secret-value"
      }
    },
    ...overrides
  };
}

function config(artifactsDir: string): WorkerConfig {
  return {
    redisUrl: "redis://localhost:6379",
    apiBaseUrl: "http://api:4000/api",
    callbackToken: "callback",
    concurrency: 1,
    artifactsDir,
    heartbeatFile: join(artifactsDir, "heartbeat.json"),
    heartbeatIntervalMs: 10_000,
    heartbeatMaxAgeMs: 45_000,
    capMonsterBaseUrl: "https://api.capmonster.cloud",
    capGuruBaseUrl: "https://api.cap.guru"
  };
}

function response(status: number, body: unknown) {
  return { status, body: JSON.stringify(body) };
}

function expectedSlug() {
  return `veriflow-${createHash("sha256").update("job-wordpress-1").digest("hex").slice(0, 20)}`;
}
