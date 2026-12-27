import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { WorkerJobPayload } from "../api-client";
import type { BrowserPool } from "../browser-pool";
import type { WorkerConfig } from "../config";
import { runDiscourseCrowdScenario } from "./discourse-crowd-scenario";

describe("Discourse Crowd scenario", () => {
  let artifactsDir: string;

  beforeEach(async () => {
    artifactsDir = await mkdtemp(join(tmpdir(), "veriflow-crowd-"));
  });

  it("submits the exact frozen body once and only after the mutation checkpoint", async () => {
    const events: string[] = [];
    const get = vi.fn(async (url: string) => {
      if (url.endsWith("/session/csrf.json")) return response(200, { csrf: "csrf-1" });
      if (url.endsWith("/t/123.json")) return response(200, {
        closed: false,
        archived: false,
        can_create_post: true,
        post_stream: { posts: [] }
      });
      throw new Error(`Unexpected GET ${url}`);
    });
    const post = vi.fn(async (url: string, options: { form?: Record<string, unknown> }) => {
      if (url.endsWith("/session")) return response(200, { user: { username: "approved-user" } });
      events.push("post");
      expect(options.form).toEqual({ raw: "Frozen approved body https://target.example/page", topic_id: 123 });
      return response(200, { id: 456, topic_id: 123, post_number: 8, topic_slug: "approved-topic" });
    });
    const pool = browserPool({ get, post });
    const checkpoint = vi.fn(async () => {
      events.push("checkpoint");
      return { allowed: true as const };
    });

    const result = await runDiscourseCrowdScenario(config(artifactsDir), job(), {
      browserPool: pool,
      deadlineAt: Date.now() + 60_000
    }, checkpoint);

    expect(events).toEqual(["checkpoint", "post"]);
    expect(checkpoint).toHaveBeenCalledOnce();
    expect(post).toHaveBeenCalledTimes(2);
    expect(pool.acquireContext).toHaveBeenCalledWith({}, expect.any(Number));
    expect(result).toMatchObject({
      placedUrl: "https://forum.example/t/approved-topic/123/8",
      crowd: { snapshotHash: "snapshot-1", externalPostId: "456", submissionConfirmed: true }
    });
  });

  it("allows an internal CA only for reserved .test fixtures", async () => {
    const fixtureJob = job();
    fixtureJob.site.domain = "crowd-fixture.test";
    fixtureJob.site.url = "https://crowd-fixture.test";
    fixtureJob.crowd = {
      ...fixtureJob.crowd!,
      endpointUrl: "https://crowd-fixture.test/posts.json",
      contextUrl: "https://crowd-fixture.test/t/123"
    };
    const pool = browserPool({
      get: vi.fn(async (url: string) => url.endsWith("/session/csrf.json")
        ? response(200, { csrf: "csrf-1" })
        : response(200, { closed: false, can_create_post: true, post_stream: { posts: [] } })),
      post: vi.fn(async (url: string) => url.endsWith("/session")
        ? response(200, { user: { username: "approved-user" } })
        : response(200, { id: 456, topic_id: 123, post_number: 8, topic_slug: "approved-topic" }))
    });

    const fixtureConfig = config(artifactsDir);
    fixtureConfig.browserPool = { controlledPrivateHosts: ["crowd-fixture.test"] };
    await runDiscourseCrowdScenario(fixtureConfig, fixtureJob, {
      browserPool: pool,
      deadlineAt: Date.now() + 60_000
    }, async () => ({ allowed: true as const }));

    expect(pool.acquireContext).toHaveBeenCalledWith(
      { ignoreHTTPSErrors: true },
      expect.any(Number),
      { controlledPrivateHost: "crowd-fixture.test" }
    );
  });

  it("blocks CAPTCHA before checkpoint and never calls the publication endpoint", async () => {
    const get = vi.fn(async (url: string) => {
      if (url.endsWith("/session/csrf.json")) return response(200, { csrf: "csrf-1" });
      throw new Error(`Unexpected GET ${url}`);
    });
    const post = vi.fn(async () => response(403, { error: "hcaptcha required" }));
    const checkpoint = vi.fn(async () => ({ allowed: true as const }));

    await expect(runDiscourseCrowdScenario(config(artifactsDir), job(), {
      browserPool: browserPool({ get, post }),
      deadlineAt: Date.now() + 60_000
    }, checkpoint)).rejects.toMatchObject({ errorType: "captcha_required", stage: "crowd_auth" });

    expect(checkpoint).not.toHaveBeenCalled();
    expect(post).toHaveBeenCalledTimes(1);
  });

  it("reconciles an uncertain prior submit without acquiring a new mutation checkpoint", async () => {
    const reconcileJob = job();
    reconcileJob.crowd = { ...reconcileJob.crowd!, mode: "reconcile_only" };
    const get = vi.fn(async (url: string) => {
      if (url.endsWith("/session/csrf.json")) return response(200, { csrf: "csrf-1" });
      if (url.endsWith("/t/123.json")) return response(200, {
        post_stream: {
          posts: [{
            id: 777,
            topic_id: 123,
            post_number: 9,
            topic_slug: "approved-topic",
            username: "approved-user",
            cooked: "Frozen approved body https://target.example/page"
          }]
        }
      });
      throw new Error(`Unexpected GET ${url}`);
    });
    const post = vi.fn(async (url: string) => {
      expect(url).toMatch(/\/session$/u);
      return response(200, { user: { username: "approved-user" } });
    });
    const checkpoint = vi.fn(async () => ({ allowed: true as const }));

    const result = await runDiscourseCrowdScenario(config(artifactsDir), reconcileJob, {
      browserPool: browserPool({ get, post }),
      deadlineAt: Date.now() + 60_000
    }, checkpoint);

    expect(checkpoint).not.toHaveBeenCalled();
    expect(post).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ placedUrl: "https://forum.example/t/approved-topic/123/9", crowd: { externalPostId: "777" } });
  });
});

function job(): WorkerJobPayload {
  return {
    id: "crowd-job-1",
    executorType: "playwright",
    purpose: "crowd_forum_placement",
    fallbackAction: "manual_review",
    attempt: 1,
    maxAttempts: 1,
    timeoutSeconds: 180,
    project: { id: "project-1", number: "P-1", targetUrl: "https://target.example/page" },
    site: {
      id: "site-1",
      domain: "forum.example",
      url: "https://forum.example",
      supportsAnchor: true,
      supportsDescription: true
    },
    targetLink: {
      url: "https://target.example/page",
      anchor: "Target",
      description: "Description",
      linkFormat: "url"
    },
    email: { id: "email-1", email: "operator@example.com" },
    siteAccount: { password: "forum-password" },
    crowd: {
      mode: "submit",
      outboxId: "outbox-1",
      approvalId: "approval-1",
      adapterKey: "discourse-posts-v1",
      action: "reply_existing",
      operation: "reply_topic",
      endpointUrl: "https://forum.example/posts.json",
      contextUrl: "https://forum.example/t/123",
      body: "Frozen approved body https://target.example/page",
      targetUrl: "https://target.example/page",
      identityRef: "site-account:credential-1",
      snapshotHash: "snapshot-1",
      dedupeKey: "dedupe-1",
      termsPolicyHash: "terms-1"
    }
  };
}

function config(artifactsDir: string): WorkerConfig {
  return {
    redisUrl: "redis://localhost:6379",
    apiBaseUrl: "http://localhost:4000/api",
    callbackToken: "test",
    concurrency: 1,
    artifactsDir,
    heartbeatFile: join(artifactsDir, "heartbeat.json"),
    heartbeatIntervalMs: 10_000,
    heartbeatMaxAgeMs: 45_000,
    capMonsterBaseUrl: "https://api.capmonster.cloud",
    capGuruBaseUrl: "https://api.cap.guru"
  };
}

function browserPool(request: { get: ReturnType<typeof vi.fn>; post: ReturnType<typeof vi.fn> }) {
  const page = {
    goto: vi.fn(async () => response(200, {})),
    screenshot: vi.fn(async () => undefined)
  };
  const context = {
    request,
    setDefaultTimeout: vi.fn(),
    setDefaultNavigationTimeout: vi.fn(),
    newPage: vi.fn(async () => page)
  };
  return {
    acquireContext: vi.fn(async () => ({
      context,
      browserId: 1,
      markBrowserError: vi.fn(),
      release: vi.fn(async () => undefined)
    }))
  } as unknown as BrowserPool;
}

function response(status: number, payload: unknown) {
  return {
    status: () => status,
    json: vi.fn(async () => payload),
    text: vi.fn(async () => JSON.stringify(payload)),
    dispose: vi.fn(async () => undefined)
  };
}
