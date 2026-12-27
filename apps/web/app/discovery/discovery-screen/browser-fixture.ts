import { expect, test as base, type Route } from "@playwright/test";
import type { DiscoveryCandidate, DiscoveryExclusion, DiscoveryRun } from "./types";

const ORIGIN = "http://127.0.0.1:3100";
export function fixtureRun(id: string, overrides: Partial<DiscoveryRun> = {}): DiscoveryRun {
  return {
    id, name: id, status: "completed", topics: ["forums"], language: "en", sources: ["manual"],
    targetUrl: "https://target.example/", generatedQueries: [], createdAt: "2026-09-13T12:00:00Z",
    limits: { maxUrls: 100, maxDomains: 100, ahrefsLimit: 0 },
    stats: { totalCandidates: 1, byStatus: { manual_review: 1 }, sources: [] },
    capabilities: { canStart: false, canRepeat: true, canCancel: false, retryableCount: 1, ahrefsEligibleCount: 1, exportableCount: 1 },
    ...overrides
  };
}
export function fixtureCandidate(id: string, runId: string, overrides: Partial<DiscoveryCandidate> = {}): DiscoveryCandidate {
  return {
    id, runId, domain: `${id}.example`, url: `https://${id}.example/`, normalizedUrl: `https://${id}.example/`,
    source: "manual", status: "manual_review", stage: "technical_filter", createdAt: "2026-09-13T23:30:00Z",
    ...overrides
  };
}
export interface CapturedRequest {
  method: string;
  path: string;
  body: unknown;
  csrf?: string;
}
export class DiscoveryBrowserApi {
  role: "admin" | "operator" | "viewer" = "operator";
  runs = [fixtureRun("run-a"), fixtureRun("run-b")];
  candidates: Record<string, unknown> = { "run-a": [fixtureCandidate("a", "run-a")], "run-b": [fixtureCandidate("b", "run-b")] };
  exclusions: DiscoveryExclusion[] = [{ id: "rule-a", scope: "global", domain: "block.example", reason: "original reason", expiresAt: null, createdAt: "2026-09-01T12:00:00Z", updatedAt: "2026-09-01T12:00:00Z" }];
  calls: CapturedRequest[] = [];
  unexpected: string[] = [];
  overrides = new Map<string, (route: Route) => void | Promise<void>>();
  private held = new Map<string, Route[]>();

  requests(method: string, path: string) {
    return this.calls.filter((call) => call.method === method && call.path === path);
  }
  hold(method: string, path: string) {
    const key = `${method} ${path}`;
    this.held.set(key, []);
    this.overrides.set(key, (route) => { this.held.get(key)!.push(route); });
  }
  async release(method: string, path: string, body: unknown, status = 200) {
    const key = `${method} ${path}`;
    const routes = this.held.get(key) ?? [];
    expect(routes.length).toBeGreaterThan(0);
    this.overrides.delete(key);
    this.held.delete(key);
    await Promise.all(routes.map((route) => this.reply(route, body, status)));
  }
  async reply(route: Route, body: unknown, status = 200) {
    try {
      await route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
    } catch (error) {
      // A late fixture response may meet the UI's deliberate AbortController cancellation.
      if (!route.request().failure()?.errorText.includes("ERR_ABORTED")) throw error;
    }
  }
  async handle(route: Route) {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin !== ORIGIN) {
      this.unexpected.push(`External request blocked: ${url.origin}${url.pathname}`);
      await route.abort("blockedbyclient");
      return;
    }
    if (!url.pathname.startsWith("/api/")) { await route.continue(); return; }
    const path = url.pathname.slice(4);
    const method = request.method();
    const raw = request.postData();
    const body: unknown = raw === null ? undefined : JSON.parse(raw);
    this.calls.push({ method, path, body, csrf: request.headers()["x-csrf-token"] });
    const custom = this.overrides.get(`${method} ${path}`);
    if (custom) { await custom(route); return; }
    if (method === "GET") {
      if (path === "/auth/me") return this.reply(route, { sub: "fixture-user", email: "operator@example.invalid", role: this.role });
      if (path === "/projects") return this.reply(route, [{ id: "project-a", number: "P-1", targetUrl: "https://project.example/" }]);
      if (path === "/discovery/runs") return this.reply(route, this.runs);
      if (path === "/discovery/exclusions") return this.reply(route, this.exclusions);
      const list = path.match(/^\/discovery\/runs\/([^/]+)\/candidates$/);
      if (list) return this.reply(route, this.candidates[list[1]] ?? null);
      const detail = path.match(/^\/discovery\/candidates\/([^/]+)$/);
      if (detail) return this.reply(route, this.findCandidate(detail[1]));
    }
    if (method === "POST" && path === "/discovery/runs") {
      const created = fixtureRun("created", { status: "draft", stats: { totalCandidates: 0, byStatus: {} } });
      this.runs.unshift(created);
      this.candidates.created = [];
      return this.reply(route, created);
    }
    const runAction = path.match(/^\/discovery\/runs\/([^/]+)\/(start|repeat|cancel|retry-failed|ahrefs)$/);
    if (method === "POST" && runAction) return this.reply(route, this.runs.find((run) => run.id === runAction[1]));
    const candidateAction = path.match(/^\/discovery\/candidates\/([^/]+)\/(accept|recheck|reject|exclude)$/);
    if (method === "POST" && candidateAction) return this.reply(route, this.findCandidate(candidateAction[1]));
    if (method === "POST" && path === "/discovery/exclusions") {
      const created = { ...this.exclusions[0], ...(body as object), id: "rule-new" } as DiscoveryExclusion;
      this.exclusions.push(created);
      return this.reply(route, created);
    }
    const exclusion = path.match(/^\/discovery\/exclusions\/([^/]+)$/);
    if (method === "PATCH" && exclusion) return this.reply(route, { ...this.exclusions.find((rule) => rule.id === exclusion[1]), ...(body as object) });
    if (method === "DELETE" && exclusion) {
      this.exclusions = this.exclusions.filter((rule) => rule.id !== exclusion[1]);
      return this.reply(route, { deleted: true });
    }
    this.unexpected.push(`${method} ${path}`);
    await this.reply(route, { message: "Unexpected fixture route" }, 500);
  }
  private findCandidate(id: string) {
    return Object.values(this.candidates).flatMap((rows) => Array.isArray(rows) ? rows : []).find((candidate: DiscoveryCandidate) => candidate.id === id) ?? null;
  }
}

export const test = base.extend<{ api: DiscoveryBrowserApi }>({
  api: async ({ page, context }, use) => {
    const api = new DiscoveryBrowserApi();
    // This is a synthetic CSRF fixture, not a real session or credential.
    await context.addCookies([{ name: "veriflow_csrf", value: "fixture-csrf", url: ORIGIN }]);
    await page.route("**/*", (route) => api.handle(route));
    const pageErrors: string[] = [];
    page.on("pageerror", (error) => pageErrors.push(error.message));
    await use(api);
    expect(api.unexpected).toEqual([]);
    expect(pageErrors).toEqual([]);
  }
});
export { expect };
