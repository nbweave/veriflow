import { describe, expect, it } from "vitest";
import { assessDiscoveryCandidate, buildDiscoverySearchQueries, normalizeDiscoveryUrl, robotsTxtDisallows } from "./discovery-filter";

describe("discovery MVP1 filters", () => {
  it("normalizes URLs for dedupe before technical checks", () => {
    expect(normalizeDiscoveryUrl("https://WWW.Example.com/thread?id=2&utm_source=x&a=1#reply")).toEqual({
      url: "https://www.example.com/thread?a=1&id=2",
      domain: "example.com"
    });
  });

  it("rejects private or local discovery targets before server-side fetches", () => {
    expect(() => normalizeDiscoveryUrl("http://localhost/thread")).toThrow("public");
    expect(() => normalizeDiscoveryUrl("http://127.0.0.1/thread")).toThrow("public");
    expect(() => normalizeDiscoveryUrl("http://10.0.0.5/thread")).toThrow("public");
    expect(() => normalizeDiscoveryUrl("http://169.254.169.254/latest/meta-data")).toThrow("public");
    expect(() => normalizeDiscoveryUrl("http://[::1]/thread")).toThrow("public");
    expect(() => normalizeDiscoveryUrl("http://[::ffff:ac10:1]/thread")).toThrow("public");
    expect(() => normalizeDiscoveryUrl("https://user:secret@example.com/thread")).toThrow("userinfo");
  });

  it("builds multilingual crowd search queries from topics", () => {
    const queries = buildDiscoverySearchQueries(["saas crm"], "ru");

    expect(queries).toContain("saas crm форум");
    expect(queries).toContain("saas crm оставить комментарий");
    expect(queries).toContain("saas crm forum");
    expect(queries).toContain("saas crm reply");
  });

  it("passes pages with public comment signals and indexable HTML", () => {
    const assessment = assessDiscoveryCandidate({
      url: "https://example.com/blog/post",
      contentType: "text/html",
      html: `<!doctype html>
      <html>
        <head><title>Discussion</title></head>
        <body>
          <form id="commentform">
            <textarea name="comment"></textarea>
            <input name="website" />
            <button>Post comment</button>
          </form>
        </body>
      </html>`
    });

    expect(assessment.status).toBe("technical_passed");
    expect(assessment.engine).toBe("wordpress");
    expect(assessment.rejectionReason).toBeUndefined();
  });

  it("rejects noindex or cross-domain canonical pages before Ahrefs", () => {
    const noindex = assessDiscoveryCandidate({
      url: "https://example.com/thread",
      contentType: "text/html",
      html: `<!doctype html>
      <html>
        <head><meta name="robots" content="noindex,follow"></head>
        <body><form id="commentform"><textarea name="comment"></textarea><button>Reply</button></form></body>
      </html>`
    });
    const canonical = assessDiscoveryCandidate({
      url: "https://example.com/thread",
      contentType: "text/html",
      html: `<!doctype html>
      <html>
        <head><link rel="canonical" href="https://other.example/thread"></head>
        <body><form id="commentform"><textarea name="comment"></textarea><button>Reply</button></form></body>
      </html>`
    });

    expect(noindex.status).toBe("index_rejected");
    expect(noindex.rejectionReason).toBe("not_indexable");
    expect(canonical.status).toBe("index_rejected");
    expect(canonical.indexability.canonicalDifferentDomain).toBe(true);
  });

  it("routes captcha and anti-bot pages to manual review", () => {
    const assessment = assessDiscoveryCandidate({
      url: "https://example.com/register",
      contentType: "text/html",
      html: `<!doctype html>
      <html>
        <head><title>Register</title></head>
        <body><form><div class="g-recaptcha"></div><input type="email" name="email"></form></body>
      </html>`
    });

    expect(assessment.status).toBe("manual_review");
    expect(assessment.rejectionReason).toBe("captcha_or_antibot");
  });

  it("detects crawler restrictions from robots.txt", () => {
    expect(
      robotsTxtDisallows(
        `
        User-agent: *
        Disallow: /private
        Disallow: /forum/closed
        `,
        "https://example.com/forum/closed/thread-1"
      )
    ).toBe(true);
    expect(robotsTxtDisallows("User-agent: *\nDisallow: /private", "https://example.com/forum/thread-1")).toBe(false);
  });

  it("uses the most specific robots group and longest Allow/Disallow match", () => {
    const robots = [
      "User-agent: *",
      "Disallow: /private",
      "Allow: /private/public/",
      "Disallow: /*.pdf$",
      "",
      "User-agent: VeriFlowCrawler",
      "Disallow: /crawler-only",
      "Allow: /crawler-only/released"
    ].join("\n");

    expect(robotsTxtDisallows(robots, "https://example.com/private/secret", "OtherBot")).toBe(true);
    expect(robotsTxtDisallows(robots, "https://example.com/private/public/page", "OtherBot")).toBe(false);
    expect(robotsTxtDisallows(robots, "https://example.com/file.pdf", "OtherBot")).toBe(true);
    expect(robotsTxtDisallows(robots, "https://example.com/file.pdf?download=1", "OtherBot")).toBe(false);
    expect(robotsTxtDisallows(robots, "https://example.com/private/secret", "VeriFlowCrawler/1.0")).toBe(false);
    expect(robotsTxtDisallows(robots, "https://example.com/crawler-only/item", "VeriFlowCrawler/1.0")).toBe(true);
    expect(robotsTxtDisallows(robots, "https://example.com/crawler-only/released/1", "VeriFlowCrawler/1.0")).toBe(false);
  });
});
