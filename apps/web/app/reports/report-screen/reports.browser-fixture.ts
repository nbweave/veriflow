import type { Page } from "@playwright/test";
import type { Report } from "./reports-reader";

export const REPORTS_ORIGIN = "http://127.0.0.1:3108";
export const fixtureReports: Report[] = [
  { id: "tie-a", format: "xlsx", filePath: "synthetic-a.xlsx", summary: { completedLinks: 4, requiredLinks: 4 }, createdAt: "2026-09-13T10:00:00Z", project: { number: "TIE-A" } },
  { id: "zero", format: "xlsx", filePath: "synthetic-zero.xlsx", summary: { completedLinks: 0, requiredLinks: 0, incomplete: false }, createdAt: "2026-09-12T10:00:00Z", project: { number: "ZERO" } },
  { id: "legacy", format: "xlsx", filePath: "synthetic-legacy.xlsx", summary: null, createdAt: "2026-09-14T10:00:00Z", project: { number: "LEGACY" } },
  { id: "tie-b", format: "xlsx", filePath: "synthetic-b.xlsx", summary: { completedLinks: 0, requiredLinks: 4, incomplete: true }, createdAt: "2026-09-13T10:00:00Z", project: { number: "TIE-B" } }
];

interface PendingRead {
  path: string;
  resolve: (payload: unknown, status?: number) => void;
  reject: () => void;
}
interface PendingDownload {
  path: string;
  authorization: string | null;
  blobRequested: boolean;
  respond: (status?: number) => void;
  reject: () => void;
  resolveBlob: () => void;
  rejectBlob: () => void;
}
interface ReportsBrowserBoundary {
  holdReads: boolean;
  reads: PendingRead[];
  readPaths: string[];
  downloads: PendingDownload[];
  handoffs: Array<{ href: string; filename: string }>;
  revoked: string[];
  violations: string[];
}

declare global {
  interface Window { __reportsBoundary: ReportsBrowserBoundary; }
}

export async function installReportsBoundary(page: Page, holdReads = false) {
  const violations: string[] = [];
  page.on("pageerror", (error) => violations.push(`pageerror: ${error.message}`));
  page.on("download", () => violations.push("Unexpected native file download"));
  await page.context().route("**/*", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin === REPORTS_ORIGIN && request.method() === "GET") {
      if (url.pathname === "/api/auth/me") {
        await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ sub: "synthetic-viewer", role: "viewer", email: "viewer@example.test" }) });
        return;
      }
      const localImage = url.pathname === "/_next/image" && (url.searchParams.get("url") ?? "").startsWith("/brand/");
      if (url.pathname === "/reports" || url.pathname === "/help" || url.pathname === "/favicon.ico"
        || url.pathname.startsWith("/_next/static/") || url.pathname.startsWith("/brand/")
        || url.pathname.startsWith("/__nextjs") || localImage) {
        await route.continue();
        return;
      }
    }
    // No Report API request may escape the synthetic fetch boundary, and no
    // external request may reach a network. The server also has a dead backend.
    violations.push(`Unexpected request: ${request.method()} ${url.origin}${url.pathname}`);
    await route.abort("blockedbyclient");
  });
  await page.context().routeWebSocket("**/*", async (socket) => {
    const url = new URL(socket.url());
    if (url.protocol === "ws:" && url.hostname === "127.0.0.1" && url.port === "3108" && url.pathname.startsWith("/_next/")) {
      socket.connectToServer(); // Local Next development HMR only.
    } else {
      violations.push("Unexpected WebSocket");
      await socket.close();
    }
  });
  await page.addInitScript(({ rows, hold, origin }) => {
    const state: ReportsBrowserBoundary = {
      holdReads: hold, reads: [], readPaths: [], downloads: [], handoffs: [], revoked: [], violations: []
    };
    window.__reportsBoundary = state;
    window.addEventListener("unhandledrejection", () => state.violations.push("Unhandled promise rejection"));
    const nativeFetch = window.fetch.bind(window);
    window.fetch = (input: RequestInfo | URL, options?: RequestInit): Promise<Response> => {
      const request = input instanceof Request ? input : null;
      const url = new URL(request ? request.url : String(input), window.location.href);
      const method = (options?.method ?? request?.method ?? "GET").toUpperCase();
      if (url.origin !== origin || method !== "GET") {
        state.violations.push("Unexpected fetch origin or method");
        return Promise.reject(new Error("Fixture blocks unexpected fetch"));
      }
      if (url.pathname === "/api/reports") {
        const path = `${url.pathname}${url.search}`;
        state.readPaths.push(path);
        const response = (payload: unknown, status = 200) => new Response(JSON.stringify(payload), { status, headers: { "content-type": "application/json" } });
        if (!state.holdReads) return Promise.resolve(response(rows));
        // Deliberately ignore AbortSignal: identity, not abort cooperation, must win.
        return new Promise<Response>((resolve, reject) => {
          state.reads.push({ path, resolve: (payload, status) => resolve(response(payload, status)), reject: () => reject(new Error("Synthetic read failure")) });
        });
      }
      if (/^\/api\/reports\/[^/]+\/download$/.test(url.pathname)) {
        return new Promise<Response>((resolve, reject) => {
          let finishBlob: ((blob: Blob) => void) | undefined;
          let failBlob: ((reason: unknown) => void) | undefined;
          const pending: PendingDownload = {
            path: url.pathname,
            authorization: new Headers(options?.headers ?? request?.headers).get("authorization"),
            blobRequested: false,
            respond(status = 200) {
              const response = new Response("", { status });
              Object.defineProperty(response, "blob", { value: () => {
                pending.blobRequested = true;
                // Create this promise only when the owner actually reads the body.
                return new Promise<Blob>((yes, no) => { finishBlob = yes; failBlob = no; });
              } });
              resolve(response);
            },
            reject: () => reject(new Error("Synthetic download failure")),
            resolveBlob() {
              if (!finishBlob) throw new Error("Blob has not been requested");
              finishBlob(new Blob(["synthetic report bytes"], { type: "application/octet-stream" }));
            },
            rejectBlob() {
              if (!failBlob) throw new Error("Blob has not been requested");
              failBlob(new Error("Synthetic blob failure"));
            }
          };
          state.downloads.push(pending);
        });
      }
      return nativeFetch(input, options);
    };
    const nativeClick = HTMLAnchorElement.prototype.click;
    HTMLAnchorElement.prototype.click = function () {
      if (this.href.startsWith("blob:") && this.download) {
        state.handoffs.push({ href: this.href, filename: this.download });
        return; // Observe the browser handoff without saving any file.
      }
      nativeClick.call(this);
    };
    const nativeRevoke = URL.revokeObjectURL.bind(URL);
    URL.revokeObjectURL = (href: string) => { state.revoked.push(href); nativeRevoke(href); };
    // Do not mock timers: Next, React, and the page retain their actual clocks.
  }, { rows: fixtureReports, hold: holdReads, origin: REPORTS_ORIGIN });
  return violations;
}
