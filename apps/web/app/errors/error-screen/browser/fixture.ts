import { expect, test as base, type Page } from "@playwright/test";
import type { ErrorRecord } from "../records";

export const rows: ErrorRecord[] = [
  { id: "error-a", stage: "placement", type: "runtime", message: "Synthetic error A", createdAt: "2026-09-14T09:00:00.000Z", project: { number: "PROJECT-A" }, site: { domain: "a.invalid" }, screenshotPath: "https://untrusted.invalid/not-a-download", tracePath: "synthetic/a.zip", logPath: "synthetic/a.log", context: { stepIndex: 0, retryable: false } },
  { id: "error-b", stage: "registration", type: "runtime", message: "Synthetic error B", createdAt: "2026-09-14T09:00:00.000Z", project: { number: "PROJECT-B" }, site: null, logPath: "synthetic/b.log" }
];

export type Reply = { kind: "json"; body: unknown; status?: number } | { kind: "reject" } | { kind: "blob-error" };
export type Plan = Reply | { kind: "hold"; ignoreAbort?: boolean };
type Command =
  | { kind: "read-default" | "read-next"; plan: Plan }
  | { kind: "diagnosis" | "artifact"; path: string; plan: Plan }
  | { kind: "auth-me" | "logout" | "login"; plan: Plan }
  | { kind: "settle"; id: number; reply: Reply };

interface Call {
  id: number;
  path: string;
  method: string;
  body: string | null;
  csrf: string | null;
  authorization: string | null;
  credentials: RequestCredentials;
  hasSignal: boolean;
  aborted: boolean;
}
interface Snapshot {
  calls: Call[];
  pending: number[];
  saved: Array<{ filename: string; href: string; connected: boolean }>;
  created: string[];
  revoked: string[];
  unexpected: string[];
  unhandled: string[];
}
interface BrowserHarness {
  control: (command: Command) => void;
  snapshot: () => Snapshot;
}
type HarnessWindow = Window & { __errorsHarness: BrowserHarness };

export class ErrorsHarness {
  constructor(readonly page: Page) {}
  async control(command: Command) {
    await this.page.evaluate((input) => (window as unknown as HarnessWindow).__errorsHarness.control(input), command);
    // Use real browser scheduling; never replace Next/React's timers or clock.
    await this.page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
  }
  snapshot() {
    return this.page.evaluate(() => (window as unknown as HarnessWindow).__errorsHarness.snapshot());
  }
  async calls(path: string, method = "GET") {
    return (await this.snapshot()).calls.filter((call) => call.path === path && call.method === method);
  }
  async nextCall(path: string, method = "GET", after = 0) {
    await expect.poll(async () => (await this.calls(path, method)).filter((call) => call.id > after).length).toBeGreaterThan(0);
    const call = (await this.calls(path, method)).filter((item) => item.id > after).at(-1);
    if (!call) throw new Error(`Expected synthetic ${method} ${path}`);
    return call;
  }
}

export const test = base.extend<{ errors: ErrorsHarness; initialRead: Plan }>({
  initialRead: [{ kind: "json", body: rows }, { option: true }],
  errors: async ({ page, context, initialRead }, use) => {
    const unexpected: string[] = [];
    const pageErrors: string[] = [];
    page.on("pageerror", (error) => pageErrors.push(error.message));
    page.on("download", () => unexpected.push("Unexpected real browser download"));
    await context.route("**/*", async (route) => {
      const request = route.request();
      const url = new URL(request.url());
      const unsafeImage = url.pathname === "/_next/image" && url.searchParams.get("url") !== "/brand/veriflow-mark.png";
      if (url.origin !== "http://127.0.0.1:3219" || request.method() !== "GET" || url.pathname.startsWith("/api/") || unsafeImage) {
        unexpected.push(`${request.method()} ${url.origin}${url.pathname}`);
        await route.abort("blockedbyclient");
        return;
      }
      await route.continue();
    });
    await context.routeWebSocket("**/*", async (socket) => {
      const url = new URL(socket.url());
      if (url.origin === "ws://127.0.0.1:3219" && url.pathname === "/_next/webpack-hmr") {
        socket.connectToServer();
      } else {
        unexpected.push(`WebSocket ${url.origin}${url.pathname}`);
        await socket.close();
      }
    });
    await page.addInitScript(({ initial, fixtureRows }: { initial: Plan; fixtureRows: ErrorRecord[] }) => {
      let defaultRead = initial;
      const nextReads: Plan[] = [];
      const plans = new Map<string, Plan>();
      let authMePlan: Plan = {
        kind: "json",
        body: {
          sub: "synthetic-operator",
          role: "operator",
          email: "operator@example.invalid",
          jti: "synthetic-errors-session-0001",
          exp: 4_102_444_800
        }
      };
      let logoutPlan: Plan = { kind: "json", body: { revoked: true } };
      let loginPlan: Plan = { kind: "json", body: {} };
      const calls: Array<Omit<Call, "aborted">> = [];
      const signals = new Map<number, AbortSignal>();
      const pending = new Map<number, (reply: Reply) => void>();
      const saved: Snapshot["saved"] = [];
      const created: string[] = [];
      const revoked: string[] = [];
      const unexpected: string[] = [];
      const unhandled: string[] = [];
      window.addEventListener("unhandledrejection", (event) => unhandled.push(String(event.reason)));
      document.cookie = "veriflow_csrf=synthetic-csrf; Path=/";

      function respond(reply: Reply): Response {
        if (reply.kind === "reject") throw new Error("SYNTHETIC_PRIVATE_TRANSPORT_DETAIL");
        if (reply.kind === "blob-error") {
          const response = new Response("synthetic artifact");
          response.blob = async () => { throw new Error("SYNTHETIC_PRIVATE_BODY_DETAIL"); };
          return response;
        }
        return new Response(JSON.stringify(reply.body), { status: reply.status ?? 200, headers: { "content-type": "application/json" } });
      }

      const nativeFetch = window.fetch.bind(window);
      window.fetch = async (input: RequestInfo | URL, options: RequestInit = {}): Promise<Response> => {
        const request = input instanceof Request ? input : undefined;
        const url = new URL(request?.url ?? String(input), window.location.href);
        if (url.origin !== window.location.origin) {
          unexpected.push(`fetch ${url.origin}${url.pathname}`);
          throw new Error("External fetch blocked by Errors fixture");
        }
        if (!url.pathname.startsWith("/api/")) return nativeFetch(input, options);
        const method = (options.method ?? request?.method ?? "GET").toUpperCase();
        const headers = new Headers(options.headers ?? request?.headers);
        const signal = options.signal ?? request?.signal;
        const id = calls.length + 1;
        calls.push({ id, path: url.pathname, method, body: options.body == null ? null : typeof options.body === "string" ? options.body : "UNEXPECTED_BODY", csrf: headers.get("x-csrf-token"), authorization: headers.get("authorization"), credentials: options.credentials ?? request?.credentials ?? "same-origin", hasSignal: Boolean(signal) });
        if (signal) signals.set(id, signal);
        let plan: Plan;
        if (method === "GET" && url.pathname === "/api/auth/me") {
          plan = authMePlan;
        } else if (method === "POST" && url.pathname === "/api/auth/logout") {
          plan = logoutPlan;
        } else if (method === "POST" && url.pathname === "/api/auth/login") {
          plan = loginPlan;
        } else if (method === "GET" && url.pathname === "/api/dashboard") {
          plan = { kind: "json", body: { activeProjects: 0, jobs: { queued: 0, running: 0 } } };
        } else if (method === "GET" && url.pathname === "/api/errors") {
          plan = nextReads.shift() ?? defaultRead;
        } else if (method === "POST" && /^\/api\/site-checks\/errors\/error-[ab]\/diagnose$/.test(url.pathname)) {
          const record = fixtureRows.find((row) => row.id === url.pathname.split("/")[4]);
          if (!record) throw new Error("Missing synthetic diagnosis record");
          plan = plans.get(url.pathname) ?? { kind: "json", body: { ...record, diagnosticClass: "synthetic_diagnosis", diagnosedAt: "2026-09-14T10:00:00.000Z" } };
        } else if (method === "GET" && /^\/api\/errors\/error-[ab]\/artifacts\/(screenshot|trace|log)$/.test(url.pathname)) {
          plan = plans.get(url.pathname) ?? { kind: "json", body: "synthetic artifact" };
        } else {
          unexpected.push(`${method} ${url.pathname}`);
          throw new Error("Unexpected API request blocked by Errors fixture");
        }
        if (plan.kind !== "hold") return respond(plan);
        const { ignoreAbort } = plan;
        return new Promise<Response>((resolve, reject) => {
          const abort = () => {
            pending.delete(id);
            reject(new DOMException("Synthetic read aborted", "AbortError"));
          };
          if (!ignoreAbort && signal?.aborted) { abort(); return; }
          if (!ignoreAbort) signal?.addEventListener("abort", abort, { once: true });
          pending.set(id, (reply) => {
            pending.delete(id);
            signal?.removeEventListener("abort", abort);
            try { resolve(respond(reply)); } catch (error) { reject(error); }
          });
        });
      };

      const createURL = URL.createObjectURL.bind(URL);
      const revokeURL = URL.revokeObjectURL.bind(URL);
      URL.createObjectURL = (value) => { const href = createURL(value); created.push(href); return href; };
      URL.revokeObjectURL = (href) => { revoked.push(href); revokeURL(href); };
      const nativeClick = HTMLAnchorElement.prototype.click;
      HTMLAnchorElement.prototype.click = function () {
        if (this.download && this.href.startsWith("blob:")) {
          saved.push({ filename: this.download, href: this.href, connected: this.isConnected });
          return; // Observe the launch, never save a file or navigate to a blob.
        }
        nativeClick.call(this);
      };
      (window as unknown as HarnessWindow).__errorsHarness = {
        control(command) {
          if (command.kind === "read-default") defaultRead = command.plan;
          else if (command.kind === "read-next") nextReads.push(command.plan);
          else if (command.kind === "diagnosis" || command.kind === "artifact") plans.set(command.path, command.plan);
          else if (command.kind === "auth-me") authMePlan = command.plan;
          else if (command.kind === "logout") logoutPlan = command.plan;
          else if (command.kind === "login") loginPlan = command.plan;
          else if (command.kind === "settle") {
            const settle = pending.get(command.id);
            if (!settle) throw new Error(`No pending synthetic request ${command.id}`);
            settle(command.reply);
          }
        },
        snapshot: () => ({ calls: calls.map((call) => ({ ...call, aborted: signals.get(call.id)?.aborted ?? false })), pending: Array.from(pending.keys()), saved: [...saved], created: [...created], revoked: [...revoked], unexpected: [...unexpected], unhandled: [...unhandled] })
      };
    }, { initial: initialRead, fixtureRows: rows });
    const errors = new ErrorsHarness(page);
    try {
      await use(errors);
    } finally {
      if (!page.isClosed() && page.url() !== "about:blank") {
        const snapshot = await errors.snapshot();
        expect(snapshot.unexpected).toEqual([]);
        expect(snapshot.unhandled).toEqual([]);
      }
      expect(unexpected).toEqual([]);
      expect(pageErrors).toEqual([]);
    }
  }
});

export { expect };
