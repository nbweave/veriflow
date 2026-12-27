import { createServer, type Server } from "node:http";

export type HarnessSyntheticSyntheticFixtureVariant = "success" | "failed_login" | "captcha" | "changed_selector";
export interface HarnessSyntheticSyntheticFixture {
  id: string;
  baseUrl: string;
  diagnostics(): { loginPageReads: number; submitAttempts: number; dashboardReads: number; externalRequests: number };
  close(): Promise<void>;
}

/**
 * Local-only structural fixture. It deliberately contains no pad-fixture-a.example copy,
 * account data or production host. The stable controls are mappings, not
 * claims about the live service.
 */
export async function startHarnessSyntheticSyntheticFixture(): Promise<HarnessSyntheticSyntheticFixture> {
  const state = { loginPageReads: 0, submitAttempts: 0, dashboardReads: 0, externalRequests: 0 };
  const server = createServer(async (request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    const variant = parseVariant(url.searchParams.get("variant"));
    const html = (body: string, status = 200) => { response.writeHead(status, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" }); response.end(`<!doctype html><html><body>${body}</body></html>`); };
    if (url.pathname === "/synthetic/harnessSynthetic/login" && request.method === "GET") {
      state.loginPageReads += 1;
      if (variant === "captcha") return html('<main><h1>Local sign in</h1><div data-testid="synthetic-captcha-stop">Human verification required</div></main>');
      if (variant === "changed_selector") return html(loginForm("shifted-email", "shifted-password", "shifted-submit"));
      return html(loginForm("synthetic-email", "synthetic-password", "synthetic-submit"));
    }
    if (url.pathname === "/synthetic/harnessSynthetic/login" && request.method === "POST") {
      state.submitAttempts += 1;
      const body = await requestBody(request);
      if (variant === "failed_login" || body.get("email") !== "synthetic-user@fixture.test" || body.get("password") !== "fixture-password-not-a-secret") return html('<main><div data-testid="synthetic-login-failed">Synthetic login failed</div></main>', 401);
      response.writeHead(302, { location: "/synthetic/harnessSynthetic/dashboard", "set-cookie": "synthetic_auth=local-proof; Path=/; HttpOnly; SameSite=Strict" });
      return response.end();
    }
    if (url.pathname === "/synthetic/harnessSynthetic/dashboard" && request.method === "GET") {
      state.dashboardReads += 1;
      if (!request.headers.cookie?.includes("synthetic_auth=local-proof")) return html('<main><div data-testid="synthetic-login-wall">Synthetic login required</div></main>', 401);
      return html('<main data-testid="synthetic-dashboard-marker"><h1>Local sandbox dashboard</h1><button data-testid="synthetic-logout-marker">Local logout</button></main>');
    }
    state.externalRequests += 1;
    return html("Not found", 404);
  });
  await listen(server);
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("synthetic_fixture_bind_failed");
  let closed = false;
  return { id: "harnessSynthetic-structure-local-v1", baseUrl: `http://127.0.0.1:${address.port}`, diagnostics: () => structuredClone(state), close: async () => { if (!closed) { closed = true; await close(server); } } };
}

function loginForm(emailId: string, passwordId: string, submitId: string) {
  return `<main><h1>Local sign in</h1><form method="post" action="/synthetic/harnessSynthetic/login"><label>Account email<input id="${emailId}" name="email" aria-label="Account email" placeholder="Account email" data-testid="${emailId}"></label><label>Account password<input id="${passwordId}" name="password" type="password" aria-label="Account password" placeholder="Account password" data-testid="${passwordId}"></label><button type="submit" data-testid="${submitId}">Continue locally</button></form></main>`;
}
function parseVariant(value: string | null): HarnessSyntheticSyntheticFixtureVariant { return value === "failed_login" || value === "captcha" || value === "changed_selector" ? value : "success"; }
function requestBody(request: import("node:http").IncomingMessage) { return new Promise<URLSearchParams>((resolve, reject) => { let body = ""; request.on("data", (chunk) => { body += String(chunk); }); request.on("end", () => resolve(new URLSearchParams(body))); request.on("error", reject); }); }
function listen(server: Server) { return new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", () => { server.off("error", reject); resolve(); }); }); }
function close(server: Server) { return new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())); }
