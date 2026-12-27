import type { IncomingHttpHeaders } from "node:http";
import { CrowdOpportunityAction } from "@prisma/client";
import { describe, expect, it, vi } from "vitest";
import type { SafeDiscoveryHttpResponse } from "../discovery/safe-discovery-http";
import { collectForumOpportunities } from "./forum-opportunity-collector";

describe("bounded read-only forum opportunity collector", () => {
  it("recommends the relevant open thread and does not create a topic when it exists", async () => {
    const fetchText = fixtureFetch({
      "https://forum.example/robots.txt": response("https://forum.example/robots.txt", "User-agent: *\nAllow: /", "text/plain"),
      "https://forum.example/forum": response("https://forum.example/forum", `
        <html data-discourse-setup><title>SEO discussions</title>
        <a href="/t/crowd-links/42">Crowd links</a><a href="/terms">Rules</a>
        <a href="/new-topic">Create topic</a></html>`),
      "https://forum.example/t/crowd-links/42": response("https://forum.example/t/crowd-links/42", `
        <html data-discourse-setup><title>Автоматизация крауд ссылок</title>
        <article>Обсуждаем автоматизацию размещения крауд ссылок и модерацию форумов.</article>
        <textarea name="reply"></textarea><time datetime="2026-07-22T10:00:00Z"></time></html>`),
      "https://forum.example/terms": response("https://forum.example/terms", `<h1>Forum rules</h1><p>${"No spam or misleading claims. ".repeat(8)}</p>`)
    });

    const result = await collectForumOpportunities({
      siteDomain: "forum.example",
      seedUrls: ["https://forum.example/forum"],
      targetUrl: "https://target.example/crowd-links",
      targetAnchor: "крауд ссылки",
      targetDescription: "автоматизация размещения модерация форумов",
      maxPages: 5,
      maxDepth: 1
    }, { fetchText });

    const thread = result.candidates.find((candidate) => candidate.contextType === "thread");
    const category = result.candidates.find((candidate) => candidate.contextType === "category");
    expect(thread).toMatchObject({
      recommendedAction: CrowdOpportunityAction.reply_existing,
      formAvailable: true,
      relevantThreadFound: true,
      termsPolicyObserved: true
    });
    expect(thread!.relevanceScore).toBeGreaterThanOrEqual(0.65);
    expect(thread!.evidence).toMatchObject({
      collectorMode: "read_only",
      firstPost: { excerpt: expect.stringContaining("автоматизацию размещения") },
      lastPost: { excerpt: expect.stringContaining("автоматизацию размещения") },
      publicationCapability: { replyAvailable: true, writableFormObserved: true },
      targetUrlAlreadyPresent: false
    });
    expect(category).toMatchObject({
      recommendedAction: CrowdOpportunityAction.create_topic,
      relevantThreadFound: true
    });
    expect(result.summary).toMatchObject({ mode: "read_only", pagesAnalyzed: 2, termsPolicyObserved: true });
  });

  it("allows create_topic recommendation only when no relevant thread was found", async () => {
    const fetchText = fixtureFetch({
      "https://forum.example/robots.txt": response("https://forum.example/robots.txt", "", "text/plain"),
      "https://forum.example/c/automation": response("https://forum.example/c/automation", `
        <html data-discourse-setup><title>Автоматизация крауд ссылок</title>
        <p>Раздел про автоматизацию размещения и модерацию форумов.</p>
        <a href="/new-topic">Создать тему</a><a href="/guidelines">Правила</a></html>`),
      "https://forum.example/guidelines": response("https://forum.example/guidelines", `<h1>Правила</h1><p>${"Запрещён спам и обман пользователей. ".repeat(6)}</p>`)
    });

    const result = await collectForumOpportunities({
      siteDomain: "forum.example",
      seedUrls: ["https://forum.example/c/automation"],
      targetUrl: "https://target.example/crowd-links",
      targetAnchor: "крауд ссылки",
      targetDescription: "автоматизация размещения модерация форумов",
      maxDepth: 0
    }, { fetchText });

    expect(result.candidates).toEqual([expect.objectContaining({
      contextType: "category",
      recommendedAction: CrowdOpportunityAction.create_topic,
      formAvailable: true,
      relevantThreadFound: false,
      termsPolicyObserved: true
    })]);
  });

  it("honors robots.txt and never fetches a disallowed page", async () => {
    const fetchText = fixtureFetch({
      "https://forum.example/robots.txt": response("https://forum.example/robots.txt", "User-agent: *\nDisallow: /private", "text/plain")
    });
    const result = await collectForumOpportunities({
      siteDomain: "forum.example",
      seedUrls: ["https://forum.example/private/thread/1"],
      targetUrl: "https://target.example/guide"
    }, { fetchText });

    expect(result.candidates).toEqual([]);
    expect(result.summary.skipped).toEqual({ robots_disallowed: 1 });
    expect(fetchText).toHaveBeenCalledTimes(1);
  });

  it("checks robots.txt again before reading terms from another same-domain origin", async () => {
    const fetchText = fixtureFetch({
      "https://forum.example/robots.txt": response("https://forum.example/robots.txt", "", "text/plain"),
      "https://forum.example/forum": response("https://forum.example/forum", `
        <html data-discourse-setup><title>Automation forum</title>
        <a href="https://www.forum.example/terms">Terms and rules</a>
        <a href="/new-topic">Create topic</a></html>`),
      "https://www.forum.example/robots.txt": response(
        "https://www.forum.example/robots.txt",
        "User-agent: *\nDisallow: /terms",
        "text/plain"
      )
    });

    const result = await collectForumOpportunities({
      siteDomain: "forum.example",
      seedUrls: ["https://forum.example/forum"],
      targetUrl: "https://target.example/automation",
      targetDescription: "automation forum",
      maxDepth: 0
    }, { fetchText });

    expect(result.summary.termsPolicyObserved).toBe(false);
    expect(result.summary.skipped).toMatchObject({ terms_robots_disallowed: 1 });
    expect(fetchText).not.toHaveBeenCalledWith(expect.objectContaining({ url: "https://www.forum.example/terms" }));
  });

  it("drops a redirect that leaves the admitted site domain", async () => {
    const fetchText = vi.fn(async ({ url }: { url: string }) => url.endsWith("/robots.txt")
      ? response(url, "", "text/plain")
      : response("https://other.example/thread/1", "<title>Moved</title>"));
    const result = await collectForumOpportunities({
      siteDomain: "forum.example",
      seedUrls: ["https://forum.example/thread/1"],
      targetUrl: "https://target.example/guide"
    }, { fetchText });

    expect(result.candidates).toEqual([]);
    expect(result.summary.skipped).toEqual({ cross_domain_redirect: 1 });
  });
});

function fixtureFetch(fixtures: Record<string, SafeDiscoveryHttpResponse>) {
  return vi.fn(async ({ url }: { url: string }) => {
    const fixture = fixtures[url];
    if (!fixture) throw new Error(`unexpected_url_${url}`);
    return fixture;
  });
}

function response(url: string, body: string, contentType = "text/html; charset=utf-8"): SafeDiscoveryHttpResponse {
  return {
    status: 200,
    headers: { "content-type": contentType } satisfies IncomingHttpHeaders,
    body,
    url,
    redirects: 0
  };
}
