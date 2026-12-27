import { expect, test as base, type Page, type Request as RecordedRequest } from "@playwright/test";
import type { ProjectDetail } from "./types";

export const origin = "http://127.0.0.1:3119";
export const revision = "2026-09-01T00:00:00.000Z";
export const detail = (id: string): ProjectDetail => ({
  id, number: id.toUpperCase(), targetUrl: `https://target.example/${id}`, requiredLinks: 1, maxBudgetUsd: .26,
  placementPolicy: "allow_placement_only", placementWorkflow: "direct", status: "draft", priority: 0, notes: null,
  createdAt: revision, updatedAt: revision,
  targetLinks: [{ id: `target-${id}`, url: `https://target.example/${id}`, anchor: null, description: null, linkFormat: "plain_url" }],
  stopLists: [], runs: [], domainJourneys: [],
});
export const history = (id: string, status = "completed"): ProjectDetail => ({
  ...detail(id), status,
  runs: [{ id: `run-${id}`, sequence: id === "a" ? 1 : 2, status, startedAt: revision, selectionDecisions: [], jobs: [] }],
  domainJourneys: [{ id: `journey-${id}`, domain: `${id}.example`, status: status === "running" ? "RESEARCH_QUEUED" : "VERIFIED_PUBLIC", failureCode: null, updatedAt: revision }],
});

type Reply = { status: number; json: unknown };
export const reply = (json: unknown, status = 200): Reply => ({ status, json });
type Handler = (request: RecordedRequest) => Reply | Promise<Reply>;
export type ProbeWindow = Window & {
  __projectReadsCompleted: string[];
  __projectPollStats: () => { starts: number; active: number };
};

async function installApi(page: Page) {
  const requests: RecordedRequest[] = [];
  const unexpected: string[] = [];
  const releases: Array<() => void> = [];
  const handlers = new Map<string, Handler>([
    ["GET /api/auth/me", () => reply({ sub: "fixture", email: "fixture@example.test", role: "operator" })],
    ["GET /api/projects", () => reply([detail("a"), detail("b")])],
    ["GET /api/projects/a", () => reply(detail("a"))],
    ["GET /api/projects/b", () => reply(detail("b"))],
  ]);
  await page.context().addCookies([{ name: "veriflow_csrf", value: "fixture-csrf", url: origin }]);
  await page.route("**/*", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin !== origin) {
      unexpected.push(`External request: ${url.origin}`);
      await route.abort();
      return;
    }
    if (!url.pathname.startsWith("/api/")) { await route.continue(); return; }
    requests.push(request);
    const key = `${request.method()} ${url.pathname}`;
    const handler = handlers.get(key);
    if (!handler) unexpected.push(key);
    const response = handler ? await handler(request) : reply({ message: `Unexpected fixture request: ${key}` }, 503);
    await route.fulfill(response);
  });
  await page.addInitScript(() => {
    const probe = window as unknown as ProbeWindow;
    probe.__projectReadsCompleted = [];
    const fetch = window.fetch.bind(window);
    // Test a transport that ignores cancellation. This deliberately does not
    // emulate production ownership: the real page must fence late responses.
    window.fetch = async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input), location.href);
      const method = init?.method ?? (input instanceof Request ? input.method : "GET");
      if (method === "GET" && url.pathname.startsWith("/api/projects")) {
        const response = await fetch(input, { ...init, signal: undefined });
        await response.clone().arrayBuffer();
        probe.__projectReadsCompleted.push(url.pathname);
        return response;
      }
      return fetch(input, init);
    };
    // Observe actual effect timer allocation, rather than copying its algorithm.
    const setInterval = window.setInterval.bind(window);
    const clearInterval = window.clearInterval.bind(window);
    const active = new Set<number>();
    let starts = 0;
    window.setInterval = ((handler: TimerHandler, timeout?: number, ...args: unknown[]) => {
      const id = setInterval(handler, timeout, ...args);
      const stack = new Error().stack || "";
      const isProjectHook = stack.includes("startProjectPolling");
      if (timeout === 5000 && isProjectHook) {
        starts += 1;
        active.add(Number(id));
      }
      return id;
    }) as typeof window.setInterval;
    window.clearInterval = ((id?: number) => {
      if (id !== undefined) active.delete(Number(id));
      clearInterval(id);
    }) as typeof window.clearInterval;
    probe.__projectPollStats = () => ({ starts, active: active.size });
  });
  return {
    handlers,
    calls: (method: string, path: string) => requests.filter((request) => request.method() === method && new URL(request.url()).pathname === `/api${path}`),
    gate: () => {
      let resolve!: (value: Reply) => void;
      const promise = new Promise<Reply>((done) => { resolve = done; });
      releases.push(() => resolve(reply({ message: "Fixture disposed" }, 503)));
      return { promise, resolve };
    },
    dispose: async () => {
      releases.forEach((release) => release());
      await page.unrouteAll({ behavior: "wait" });
      expect(unexpected, "No backend/provider calls or unstubbed API routes").toEqual([]);
    },
  };
}

export const test = base.extend<{ api: Awaited<ReturnType<typeof installApi>> }>({
  api: async ({ page }, use) => {
    const api = await installApi(page);
    try { await use(api); } finally { await api.dispose(); }
  },
});
export { expect };
export const row = (page: Page, number: string) => page.getByRole("row").filter({ has: page.getByText(number, { exact: true }) });
export async function settle(page: Page) {
  await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
}
export async function refresh(page: Page) {
  await page.getByRole("button", { name: "Обновить", exact: true }).click();
  await expect(page.getByRole("button", { name: "Обновление…", exact: true })).toHaveCount(0);
}
