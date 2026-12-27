import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { APIRequestContext, APIResponse, BrowserContext } from "playwright";
import type { WorkerJobPayload } from "../api-client";
import type { WorkerConfig } from "../config";
import {
  browserContextOptionsForSpecialJob,
  type BrowserScenarioRuntime,
  withPooledBrowserContext
} from "./browser-scenario-runtime";
import { ScenarioError, type ScenarioSuccess } from "./types";

type CrowdPayload = NonNullable<WorkerJobPayload["crowd"]>;

interface DiscoursePost {
  id?: number;
  topic_id?: number;
  post_number?: number;
  username?: string;
  cooked?: string;
  raw?: string;
  url?: string;
  topic_slug?: string;
}

export async function runDiscourseCrowdScenario(
  config: WorkerConfig,
  job: WorkerJobPayload,
  runtime: BrowserScenarioRuntime,
  startMutation: () => Promise<{ allowed: true }>
): Promise<ScenarioSuccess> {
  const crowd = job.crowd;
  if (!crowd || crowd.adapterKey !== "discourse-posts-v1") {
    throw new ScenarioError("Unsupported Crowd adapter", "crowd_adapter", {}, false, "adapter_not_available");
  }
  if (!job.email?.email || !job.siteAccount?.password) {
    throw new ScenarioError("Approved forum account credential is unavailable", "crowd_auth", {}, false, "site_account_credential_unavailable");
  }
  const accountEmail = job.email.email;
  const accountPassword = job.siteAccount.password;
  assertFrozenEnvelope(job, crowd);
  const artifactDir = join(config.artifactsDir, job.id);
  const logPath = join(artifactDir, "crowd.log");
  const screenshotPath = join(artifactDir, "crowd-result.png");
  await mkdir(artifactDir, { recursive: true });

  const endpointHost = new URL(crowd.endpointUrl).hostname.toLowerCase();
  // Private fixture access requires both an RFC 2606 `.test` endpoint and an
  // exact worker-level allowlist entry. Production defaults remain empty.
  const controlledPrivateHost = endpointHost.endsWith(".test")
    && config.browserPool?.controlledPrivateHosts?.includes(endpointHost)
      ? endpointHost
      : undefined;

  return withPooledBrowserContext(
    runtime,
    browserContextOptionsForSpecialJob(job, controlledPrivateHost ? { ignoreHTTPSErrors: true } : {}),
    async (context, controls) => {
    let checkpointAcquired = false;
    let username = "";
    const progress: string[] = [
      `job_id=${job.id}`,
      `adapter=${crowd.adapterKey}`,
      `operation=${crowd.operation}`,
      `snapshot=${crowd.snapshotHash}`
    ];
    try {
      controls.throwIfAborted();
      username = await login(context.request, crowd, accountEmail, accountPassword, controls.remainingMs(30_000));
      progress.push("authenticated=true");
      if (crowd.mode === "reconcile_only") {
        const reconciled = await reconcile(context.request, crowd, username);
        if (!reconciled) {
          await writeSafeLog(logPath, [...progress, "reconciliation=not_found"]);
          throw new ScenarioError(
            "Read-only reconciliation did not find a post by the approved account with the exact target URL",
            "crowd_reconcile",
            { logPath, context: { mutationStarted: true, reconcileOnly: true } },
            false,
            "crowd_reconcile_not_found"
          );
        }
        progress.push("reconciliation=confirmed");
        return finishExisting(reconciled, crowd, screenshotPath, logPath, progress, context);
      }
      await preflight(context.request, crowd, controls.remainingMs(30_000));
      const existing = await reconcile(context.request, crowd, username);
      if (existing) {
        const checkpoint = await startMutation();
        if (!checkpoint.allowed) throw new Error("Crowd mutation checkpoint was denied");
        checkpointAcquired = true;
        progress.push("mutation_checkpoint=acquired", "submission_reconciled_before_submit=true");
        return finishExisting(existing, crowd, screenshotPath, logPath, progress, context);
      }

      controls.throwIfAborted();
      const checkpoint = await startMutation();
      if (!checkpoint.allowed) throw new Error("Crowd mutation checkpoint was denied");
      checkpointAcquired = true;
      progress.push("mutation_checkpoint=acquired");

      const response = await context.request.post(crowd.endpointUrl, {
        form: submissionForm(crowd),
        timeout: controls.remainingMs(45_000),
        failOnStatusCode: false,
        headers: { "x-requested-with": "XMLHttpRequest" }
      });
      const result = await parseSubmissionResponse(response, crowd);
      progress.push(`submission_status=${response.status()}`, `external_post_id=${result.externalPostId}`);
      await response.dispose();
      return finishExisting(result, crowd, screenshotPath, logPath, progress, context);
    } catch (error) {
      if (checkpointAcquired) {
        const reconciled = await reconcile(context.request, crowd, username).catch(() => null);
        if (reconciled) {
          progress.push("submission_reconciled=true");
          return finishExisting(reconciled, crowd, screenshotPath, logPath, progress, context);
        }
        await writeSafeLog(logPath, [...progress, "submission_outcome=unknown"]);
        throw new ScenarioError(
          "Forum submission outcome is unknown; read-only reconciliation did not find a confirmed post",
          "crowd_submit",
          { logPath, context: { reconcileRequired: true, snapshotHash: crowd.snapshotHash } },
          false,
          "crowd_submit_uncertain"
        );
      }
      await writeSafeLog(logPath, [...progress, `failure=${safeErrorCode(error)}`]);
      if (error instanceof ScenarioError) throw error;
      throw new ScenarioError(
        error instanceof Error ? error.message : "Crowd preflight failed",
        "crowd_preflight",
        { logPath, context: { mutationStarted: false } },
        false,
        "crowd_preflight_failed"
      );
    }
    },
    { controlledPrivateHost }
  );
}

async function login(request: APIRequestContext, crowd: CrowdPayload, email: string, password: string, timeout: number) {
  const origin = new URL(crowd.endpointUrl).origin;
  const csrfResponse = await request.get(`${origin}/session/csrf.json`, { timeout, failOnStatusCode: false });
  const csrfPayload = await safeJson(csrfResponse);
  const csrf = record(csrfPayload)?.csrf;
  await csrfResponse.dispose();
  if (typeof csrf !== "string" || !csrf) throw new ScenarioError("Discourse CSRF token is unavailable", "crowd_auth", {}, false, "adapter_contract");

  const response = await request.post(`${origin}/session`, {
    form: { login: email, password },
    headers: { "x-csrf-token": csrf, "x-requested-with": "XMLHttpRequest" },
    timeout,
    failOnStatusCode: false
  });
  const payload = await safeJson(response);
  const text = JSON.stringify(payload).toLowerCase();
  const status = response.status();
  await response.dispose();
  if (/captcha|hcaptcha|recaptcha|turnstile/u.test(text)) {
    throw new ScenarioError("Forum login requires CAPTCHA; automated solving is disabled for Crowd", "crowd_auth", {}, false, "captcha_required");
  }
  if (/two.factor|2fa|second.factor|otp/u.test(text)) {
    throw new ScenarioError("Forum login requires a second factor", "crowd_auth", {}, false, "two_factor_required");
  }
  const user = record(record(payload)?.user) ?? record(payload);
  const username = user?.username;
  if (status < 200 || status >= 300 || typeof username !== "string" || !username) {
    throw new ScenarioError("Approved forum account could not authenticate", "crowd_auth", {}, false, "forum_auth_failed");
  }
  return username;
}

async function preflight(request: APIRequestContext, crowd: CrowdPayload, timeout: number) {
  if (crowd.operation === "reply_topic") {
    const topicId = topicIdFromContext(crowd.contextUrl);
    const response = await request.get(`${new URL(crowd.endpointUrl).origin}/t/${topicId}.json`, { timeout, failOnStatusCode: false });
    const payload = record(await safeJson(response));
    const status = response.status();
    await response.dispose();
    if (status === 429) throw new ScenarioError("Forum rate limit is active", "crowd_preflight", {}, false, "rate_limited");
    if (status < 200 || status >= 300 || !payload) throw new ScenarioError("Approved topic is unavailable", "crowd_preflight", {}, false, "topic_unavailable");
    if (payload.closed === true || payload.archived === true) throw new ScenarioError("Approved topic is closed or archived", "crowd_preflight", {}, false, "topic_locked");
    if (payload.can_create_post === false) throw new ScenarioError("Approved account cannot reply to this topic", "crowd_preflight", {}, false, "thread_reply_forbidden");
    return;
  }
  const categoryId = categoryIdFromContext(crowd.contextUrl);
  const response = await request.get(`${new URL(crowd.endpointUrl).origin}/c/${categoryId}/show.json`, { timeout, failOnStatusCode: false });
  const payload = record(await safeJson(response));
  const status = response.status();
  await response.dispose();
  if (status === 429) throw new ScenarioError("Forum rate limit is active", "crowd_preflight", {}, false, "rate_limited");
  if (status < 200 || status >= 300 || !payload) throw new ScenarioError("Approved category is unavailable", "crowd_preflight", {}, false, "category_unavailable");
  const category = record(payload.category) ?? payload;
  if (category.can_create_topic === false || category.read_restricted === true) {
    throw new ScenarioError("Approved account cannot create a topic in this category", "crowd_preflight", {}, false, "topic_create_forbidden");
  }
}

async function reconcile(request: APIRequestContext, crowd: CrowdPayload, username: string) {
  const origin = new URL(crowd.endpointUrl).origin;
  if (crowd.operation === "reply_topic") {
    const topicId = topicIdFromContext(crowd.contextUrl);
    const response = await request.get(`${origin}/t/${topicId}.json`, { failOnStatusCode: false, timeout: 30_000 });
    const payload = record(await safeJson(response));
    await response.dispose();
    const stream = record(payload?.post_stream);
    const posts = Array.isArray(stream?.posts) ? stream.posts.map(record).filter(Boolean) as Record<string, unknown>[] : [];
    const found = posts.find((post) => postContainsTarget(post, crowd.targetUrl) && (!username || post.username === username));
    return found ? placementFromPost(origin, found, topicId) : null;
  }
  const response = await request.get(`${origin}/search.json?q=${encodeURIComponent(crowd.targetUrl)}`, { failOnStatusCode: false, timeout: 30_000 });
  const payload = record(await safeJson(response));
  await response.dispose();
  const posts = Array.isArray(payload?.posts) ? payload.posts.map(record).filter(Boolean) as Record<string, unknown>[] : [];
  const found = posts.find((post) => postContainsTarget(post, crowd.targetUrl) && (!username || post.username === username));
  return found ? placementFromPost(origin, found) : null;
}

async function parseSubmissionResponse(response: APIResponse, crowd: CrowdPayload) {
  const payload = record(await safeJson(response));
  const status = response.status();
  if (status === 429) throw new ScenarioError("Forum rate limit rejected the submission", "crowd_submit", {}, false, "rate_limited");
  if (status < 200 || status >= 300 || !payload) {
    const code = status >= 400 && status < 500 ? "submission_rejected" : "submission_transport_failed";
    throw new ScenarioError(`Discourse submission returned HTTP ${status}`, "crowd_submit", {}, false, code);
  }
  const id = numberValue(payload.id);
  const topicId = numberValue(payload.topic_id) ?? (crowd.operation === "reply_topic" ? topicIdFromContext(crowd.contextUrl) : null);
  const postNumber = numberValue(payload.post_number);
  if (!id || !topicId || !postNumber) throw new ScenarioError("Discourse response omitted post identity", "crowd_submit", {}, false, "adapter_contract");
  return {
    externalPostId: String(id),
    placedUrl: discoursePermalink(new URL(crowd.endpointUrl).origin, topicId, postNumber, typeof payload.topic_slug === "string" ? payload.topic_slug : undefined)
  };
}

async function finishExisting(
  result: { externalPostId: string; placedUrl: string },
  crowd: CrowdPayload,
  screenshotPath: string,
  logPath: string,
  progress: string[],
  context: BrowserContext
): Promise<ScenarioSuccess> {
  await writeSafeLog(logPath, [...progress, "submission_confirmed=true"]);
  const page = await context.newPage();
  await page.goto(result.placedUrl, { waitUntil: "domcontentloaded", timeout: 30_000 }).catch(() => null);
  await page.screenshot({ path: screenshotPath, fullPage: false }).catch(() => undefined);
  return {
    profileUrl: result.placedUrl,
    placedUrl: result.placedUrl,
    status: "succeeded",
    placementPersistenceStatus: "persisted",
    publicVisibilityStatus: "not_checked",
    screenshotPath,
    logPath,
    crowd: { snapshotHash: crowd.snapshotHash, externalPostId: result.externalPostId, submissionConfirmed: true }
  };
}

function submissionForm(crowd: CrowdPayload): Record<string, string | number | boolean> {
  if (crowd.operation === "reply_topic") return { raw: crowd.body, topic_id: topicIdFromContext(crowd.contextUrl) };
  return { raw: crowd.body, title: crowd.title ?? "", category: categoryIdFromContext(crowd.contextUrl) };
}

function assertFrozenEnvelope(job: WorkerJobPayload, crowd: CrowdPayload) {
  const endpoint = new URL(crowd.endpointUrl);
  const context = new URL(crowd.contextUrl);
  const site = job.site.domain.toLowerCase().replace(/^www\./u, "");
  if (endpoint.protocol !== "https:" || endpoint.pathname !== "/posts.json" || endpoint.hostname.toLowerCase().replace(/^www\./u, "") !== site) {
    throw new ScenarioError("Frozen Crowd endpoint is outside the approved site", "crowd_adapter", {}, false, "adapter_contract");
  }
  if (context.origin !== endpoint.origin || !crowd.body.trim() || crowd.targetUrl !== job.targetLink?.url) {
    throw new ScenarioError("Frozen Crowd payload does not match the approved job", "crowd_adapter", {}, false, "adapter_contract");
  }
  if (crowd.operation === "create_topic" && !crowd.title?.trim()) {
    throw new ScenarioError("Frozen Crowd topic title is missing", "crowd_adapter", {}, false, "adapter_contract");
  }
}

function topicIdFromContext(input: string) {
  const match = new URL(input).pathname.match(/\/t\/(?:[^/]+\/)?(\d+)(?:\/|$)/u);
  const id = Number(match?.[1]);
  if (!Number.isSafeInteger(id) || id <= 0) throw new ScenarioError("Approved Discourse topic ID is invalid", "crowd_adapter", {}, false, "adapter_contract");
  return id;
}

function categoryIdFromContext(input: string) {
  const match = new URL(input).pathname.match(/\/c\/(?:[^/]+\/)?(\d+)(?:\/|$)/u);
  const id = Number(match?.[1]);
  if (!Number.isSafeInteger(id) || id <= 0) throw new ScenarioError("Approved Discourse category ID is invalid", "crowd_adapter", {}, false, "adapter_contract");
  return id;
}

function postContainsTarget(post: Record<string, unknown>, targetUrl: string) {
  return [post.raw, post.cooked, post.blurb].some((value) => typeof value === "string" && value.includes(targetUrl));
}

function placementFromPost(origin: string, post: Record<string, unknown>, fallbackTopicId?: number) {
  const id = numberValue(post.id);
  const topicId = numberValue(post.topic_id) ?? fallbackTopicId;
  const postNumber = numberValue(post.post_number);
  if (!id || !topicId || !postNumber) return null;
  return {
    externalPostId: String(id),
    placedUrl: discoursePermalink(origin, topicId, postNumber, typeof post.topic_slug === "string" ? post.topic_slug : undefined)
  };
}

function discoursePermalink(origin: string, topicId: number, postNumber: number, slug = "topic") {
  const safeSlug = slug.replace(/[^a-z0-9_-]+/giu, "-").replace(/^-+|-+$/gu, "") || "topic";
  return `${origin}/t/${safeSlug}/${topicId}/${postNumber}`;
}

async function safeJson(response: APIResponse): Promise<unknown> {
  return response.json().catch(async () => ({ text: (await response.text().catch(() => "")).slice(0, 1_000) }));
}

function record(input: unknown): Record<string, unknown> | null {
  return input && typeof input === "object" && !Array.isArray(input) ? input as Record<string, unknown> : null;
}

function numberValue(input: unknown) {
  const value = Number(input);
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}

async function writeSafeLog(path: string, lines: string[]) {
  await writeFile(path, `${lines.join("\n")}\n`, "utf8");
}

function safeErrorCode(error: unknown) {
  if (error instanceof ScenarioError) return error.errorType;
  return error instanceof Error ? error.name : "unknown";
}
