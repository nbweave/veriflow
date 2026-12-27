import type { WordPressApplicationPasswordSecret } from "../common/secret-store";
import { safeWordPressRequest, type SafeWordPressHttpResponse } from "./wordpress-http-client";

export interface WordPressCapabilityProbeResult {
  adapterId: "wordpress_rest";
  safe: true;
  mutationCount: 0;
  auth: "yes" | "no" | "unknown";
  routeAvailable: "yes" | "no" | "unknown";
  createAllowed: "yes" | "no" | "unknown";
  publishAllowed: "yes" | "no" | "unknown";
  supportsDraft: "yes" | "unknown";
  supportsHtml: "yes";
  evidence: Array<{ method: "GET" | "OPTIONS"; path: string; status: number; signal: string }>;
  checkedAt: string;
}

type ProbeRequest = (input: {
  url: string;
  method: "GET" | "OPTIONS" | "POST";
  authorization: string;
  timeoutMs?: number;
}) => Promise<SafeWordPressHttpResponse>;

export async function probeWordPressCapabilities(input: {
  apiBaseUrl: string;
  secret: WordPressApplicationPasswordSecret;
  timeoutMs?: number;
}, request: ProbeRequest = safeWordPressRequest): Promise<WordPressCapabilityProbeResult> {
  const authorization = `Basic ${Buffer.from(`${input.secret.username}:${input.secret.applicationPassword}`).toString("base64")}`;
  const probes = [
    { method: "GET" as const, path: "/wp-json/", signal: "rest_index" },
    { method: "GET" as const, path: "/wp-json/wp/v2/users/me?context=edit", signal: "authenticated_identity" },
    { method: "GET" as const, path: "/wp-json/wp/v2/types/post?context=edit", signal: "post_type" },
    { method: "OPTIONS" as const, path: "/wp-json/wp/v2/posts", signal: "posts_route" }
  ];
  const responses: SafeWordPressHttpResponse[] = [];
  for (const probe of probes) {
    responses.push(await request({
      url: wordPressUrl(input.apiBaseUrl, probe.path),
      method: probe.method,
      authorization,
      timeoutMs: input.timeoutMs
    }));
  }
  const identity = parseJsonRecord(responses[1].body);
  const capabilities = parseJsonRecord(identity?.capabilities);
  const extraCapabilities = parseJsonRecord(identity?.extra_capabilities);
  const canEdit = capabilities?.edit_posts === true || extraCapabilities?.edit_posts === true;
  const canPublish = capabilities?.publish_posts === true || extraCapabilities?.publish_posts === true;
  const auth = responses[1].status === 200 ? "yes" : [401, 403].includes(responses[1].status) ? "no" : "unknown";
  const routeAvailable = responses[3].status >= 200 && responses[3].status < 300 ? "yes" : responses[3].status === 404 ? "no" : "unknown";
  return {
    adapterId: "wordpress_rest",
    safe: true,
    mutationCount: 0,
    auth,
    routeAvailable,
    createAllowed: auth === "yes" ? (canEdit ? "yes" : "no") : auth === "no" ? "no" : "unknown",
    publishAllowed: auth === "yes" ? (canEdit && canPublish && routeAvailable === "yes" ? "yes" : "no") : auth === "no" ? "no" : "unknown",
    supportsDraft: responses[2].status === 200 ? "yes" : "unknown",
    supportsHtml: "yes",
    evidence: probes.map((probe, index) => ({
      method: probe.method,
      path: probe.path,
      status: responses[index].status,
      signal: probe.signal
    })),
    checkedAt: new Date().toISOString()
  };
}

function wordPressUrl(apiBaseUrl: string, path: string) {
  const base = new URL(apiBaseUrl);
  base.pathname = `${base.pathname.replace(/\/+$/, "")}/`;
  base.search = "";
  base.hash = "";
  return new URL(path.replace(/^\/+/, ""), base).toString();
}

function parseJsonRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value === "string") {
    try {
      return parseJsonRecord(JSON.parse(value));
    } catch {
      return null;
    }
  }
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}
