import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { WorkerJobPayload } from "../api-client";
import type { WorkerConfig } from "../config";
import { resolveDescription, resolvePlacementTitle, sanitizeVeriFlowLabel } from "./content-generator";
import { ScenarioError, type ScenarioSuccess } from "./types";
import { wordPressHttpRequest, type WordPressHttpResponse } from "./wordpress-http-client";

type WordPressRequest = typeof wordPressHttpRequest;

export function canRunWordPressRestScenario(job: WorkerJobPayload) {
  return job.executorType === "cms_api" && job.cms?.family === "wordpress" && job.cms.auth.kind === "wordpress_application_password";
}

export async function runWordPressRestScenario(
  config: WorkerConfig,
  job: WorkerJobPayload,
  abortSignal?: AbortSignal,
  request: WordPressRequest = wordPressHttpRequest
): Promise<ScenarioSuccess> {
  if (!canRunWordPressRestScenario(job) || !job.cms) {
    throw new ScenarioError("WordPress CMS runtime payload is missing", "cms_api", {}, false, "wordpress_payload_missing");
  }
  const artifactDir = join(config.artifactsDir, job.id);
  await mkdir(artifactDir, { recursive: true });
  const resultPath = join(artifactDir, "wordpress-result.json");
  const tracePath = join(artifactDir, "wordpress-request.json");
  const logPath = join(artifactDir, "worker.log");
  const targetUrl = job.targetLink?.url ?? job.project.targetUrl;
  const anchor = job.targetLink?.linkFormat === "plain_url" ? targetUrl : job.targetLink?.anchor || targetUrl;
  const slug = `veriflow-${createHash("sha256").update(job.id).digest("hex").slice(0, 20)}`;
  const marker = `<!-- veriflow-job:${job.id} -->`;
  const authorization = `Basic ${Buffer.from(`${job.cms.auth.username}:${job.cms.auth.applicationPassword}`).toString("base64")}`;
  const calls: Array<{ method: string; path: string; status?: number }> = [];
  let postAttempted = false;

  const call = async (method: "GET" | "POST", path: string, body?: unknown) => {
    const record = { method, path } as { method: string; path: string; status?: number };
    calls.push(record);
    const response = await request({
      url: wordPressUrl(job.cms!.apiBaseUrl, path),
      method,
      authorization,
      body: body === undefined ? undefined : JSON.stringify(body),
      timeoutMs: Math.min(30_000, job.timeoutSeconds * 1_000),
      signal: abortSignal
    });
    record.status = response.status;
    return response;
  };

  try {
    const existing = parsePostList(await call("GET", `/wp-json/wp/v2/posts?slug=${encodeURIComponent(slug)}&context=edit&status=any`));
    const reconciled = reconcilePost(existing, marker, slug);
    let post = reconciled;
    if (!post) {
      if (job.attempt > 1) {
        throw terminal("wordpress_write_indeterminate");
      }
      const description = await resolveDescription(config, job);
      const title = sanitizeVeriFlowLabel(resolvePlacementTitle(job), job).slice(0, 200);
      const html = `${marker}<p>${escapeHtml(description)}</p><p><a href="${escapeAttribute(targetUrl)}">${escapeHtml(anchor)}</a></p>`;
      postAttempted = true;
      const created = await call("POST", "/wp-json/wp/v2/posts", {
        title,
        content: html,
        slug,
        status: "publish"
      });
      if (created.status < 200 || created.status >= 300) throw terminal(`wordpress_publish_http_${created.status}`);
      const createdPost = parsePost(created.body);
      if (!createdPost?.id) throw terminal("wordpress_publish_response_invalid");
      const confirmed = await call("GET", `/wp-json/wp/v2/posts/${encodeURIComponent(String(createdPost.id))}?context=edit`);
      if (confirmed.status !== 200) throw terminal("wordpress_publish_confirmation_failed");
      post = reconcilePost([parsePost(confirmed.body)].filter(isPost), marker, slug);
      if (!post) throw terminal("wordpress_publish_marker_mismatch");
    }
    if (post.status !== "publish" || !isSafePlacedUrl(post.link, job.site.domain)) {
      throw terminal("wordpress_public_url_invalid");
    }

    await writeFile(resultPath, JSON.stringify({ id: post.id, link: post.link, status: post.status, slug }, null, 2), "utf8");
    await writeFile(tracePath, JSON.stringify({ calls }, null, 2), "utf8");
    await writeFile(logPath, `job_id=${job.id}\nscenario=wordpress_rest\nplaced_url=${post.link}\nstatus=succeeded\n`, "utf8");
    return {
      profileUrl: post.link,
      placedUrl: post.link,
      anchor: job.targetLink?.linkFormat === "plain_url" ? undefined : job.targetLink?.anchor,
      status: "succeeded",
      screenshotPath: resultPath,
      tracePath,
      logPath
    };
  } catch (error) {
    const code = error instanceof WordPressScenarioFailure
      ? error.code
      : postAttempted ? "wordpress_write_indeterminate" : safeErrorCode(error);
    await writeFile(tracePath, JSON.stringify({ calls, failed: code }, null, 2), "utf8").catch(() => undefined);
    await writeFile(logPath, `job_id=${job.id}\nscenario=wordpress_rest\nstatus=failed\ncode=${code}\n`, "utf8").catch(() => undefined);
    throw new ScenarioError(code, "cms_api", { tracePath, logPath }, !postAttempted && code !== "wordpress_write_indeterminate", code);
  }
}

interface WordPressPost {
  id: number;
  slug: string;
  status: string;
  link: string;
  content?: { raw?: string; rendered?: string };
}

class WordPressScenarioFailure extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

function terminal(code: string) {
  return new WordPressScenarioFailure(code);
}

function parsePostList(response: WordPressHttpResponse) {
  if (response.status !== 200) {
    if ([401, 403].includes(response.status)) throw terminal("wordpress_auth_rejected");
    throw new Error(`wordpress_reconcile_http_${response.status}`);
  }
  try {
    const value = JSON.parse(response.body) as unknown;
    return Array.isArray(value) ? value.map(parsePost).filter(isPost) : [];
  } catch {
    throw new Error("wordpress_reconcile_response_invalid");
  }
}

function parsePost(value: unknown): WordPressPost | null {
  try {
    const record = typeof value === "string" ? JSON.parse(value) as Record<string, unknown> : value as Record<string, unknown>;
    if (!record || typeof record !== "object") return null;
    return {
      id: Number(record.id),
      slug: typeof record.slug === "string" ? record.slug : "",
      status: typeof record.status === "string" ? record.status : "",
      link: typeof record.link === "string" ? record.link : "",
      content: record.content && typeof record.content === "object" ? record.content as WordPressPost["content"] : undefined
    };
  } catch {
    return null;
  }
}

function reconcilePost(posts: WordPressPost[], marker: string, slug: string) {
  const post = posts.find((candidate) => candidate.slug === slug);
  if (!post) return null;
  const content = `${post.content?.raw ?? ""} ${post.content?.rendered ?? ""}`;
  if (!content.includes(marker)) throw terminal("wordpress_slug_owned_by_other_content");
  return post;
}

function isPost(value: WordPressPost | null): value is WordPressPost {
  return Boolean(value?.id);
}

function isSafePlacedUrl(value: string, domain: string) {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password && !url.port
      && (url.hostname === domain || url.hostname.endsWith(`.${domain}`));
  } catch {
    return false;
  }
}

function escapeHtml(value: string) {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

function escapeAttribute(value: string) {
  return escapeHtml(value);
}

function safeErrorCode(error: unknown) {
  const message = error instanceof Error ? error.message : "";
  return /^wordpress_[a-z0-9_]+$/.test(message) ? message : "wordpress_request_failed";
}

function wordPressUrl(apiBaseUrl: string, path: string) {
  const base = new URL(apiBaseUrl);
  base.pathname = `${base.pathname.replace(/\/+$/, "")}/`;
  base.search = "";
  base.hash = "";
  return new URL(path.replace(/^\/+/, ""), base).toString();
}
