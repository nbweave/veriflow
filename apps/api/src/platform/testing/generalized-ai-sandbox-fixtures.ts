import { createServer, type Server } from "node:http";
import { randomUUID } from "node:crypto";

export type GeneralizedFixtureFamily = "registration" | "magic_link" | "placement";
export type GeneralizedFixtureVariant = "normal" | "captcha" | "changed_selector";
export type GeneralizedFixture = { family: GeneralizedFixtureFamily; id: string; baseUrl: string; verificationUrl(): string | undefined; diagnostics(): Record<string, number>; close(): Promise<void> };

/** Local deterministic structures only. No branding, production user data or network dependencies. */
export async function startGeneralizedFixture(family: GeneralizedFixtureFamily, variant: GeneralizedFixtureVariant = "normal"): Promise<GeneralizedFixture> {
  const state = { registrationCount: 0, magicRequests: 0, verificationCount: 0, loginCount: 0, successfulLogins: 0, placementSubmitCount: 0, duplicateSubmitCount: 0, publicReads: 0, publicInitialCookieCount: 0 };
  const sessions = new Set<string>(); let magicToken: string | undefined; let magicConsumed = false; let placed = false; let closed = false;
  const server = createServer(async (request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1"); const body = request.method === "POST" ? await readBody(request) : new URLSearchParams();
    const html = (bodyText: string, status = 200) => { const gate = variant === "captcha" ? '<aside data-testid="captcha-stop">Synthetic CAPTCHA stop</aside>' : ""; response.writeHead(status, { "content-type": "text/html; charset=utf-8" }); response.end(`<!doctype html><html><body>${gate}${bodyText}</body></html>`); };
    const authenticated = () => { const token = cookie(request.headers.cookie, "synthetic_auth"); return Boolean(token && sessions.has(token)); };
    if (family === "registration") {
      if (url.pathname === "/registration/register" && request.method === "GET") return html(form("Synthetic registration", "Register synthetic account", "registration-email", "registration-password", "registration-submit", variant));
      if (url.pathname === "/registration/register" && request.method === "POST") { state.registrationCount += 1; return html('<main data-testid="registration-success">Synthetic registration complete</main>'); }
      if (url.pathname === "/registration/login" && request.method === "GET") return html(form("Synthetic login", "Login locally", "login-email", "login-password", "login-submit", variant));
      if (url.pathname === "/registration/login" && request.method === "POST") return login(response, state, sessions, "/registration/dashboard");
      if (url.pathname === "/registration/dashboard") return dashboard(authenticated, html);
    }
    if (family === "magic_link") {
      if (url.pathname === "/magic/request" && request.method === "GET") return html('<main><form method="post" action="/magic/request"><label>Account email<input aria-label="Account email" data-testid="magic-email" name="email"></label><button data-testid="magic-request" type="submit">Request local link</button></form></main>');
      if (url.pathname === "/magic/request" && request.method === "POST") { state.magicRequests += 1; magicToken = randomUUID(); return html('<main data-testid="magic-requested">Local link requested</main>'); }
      if (url.pathname === "/magic/verify" && request.method === "GET") { if (url.searchParams.get("token") !== magicToken || magicConsumed) return html("Invalid local link", 400); magicConsumed = true; state.verificationCount += 1; return html('<main data-testid="magic-verified">Local link verified</main>'); }
      if (url.pathname === "/magic/login" && request.method === "GET") return html(form("Synthetic login", "Login locally", "magic-login-email", "magic-login-password", "magic-login-submit", variant));
      if (url.pathname === "/magic/login" && request.method === "POST") return login(response, state, sessions, "/magic/dashboard");
      if (url.pathname === "/magic/dashboard") return dashboard(authenticated, html);
    }
    if (family === "placement") {
      if (url.pathname === "/placement/login" && request.method === "GET") return html(form("Synthetic login", "Login locally", "placement-login-email", "placement-login-password", "placement-login-submit", variant));
      if (url.pathname === "/placement/login" && request.method === "POST") return login(response, state, sessions, "/placement/dashboard");
      if (url.pathname === "/placement/dashboard") return dashboard(authenticated, html);
      if (url.pathname === "/placement/edit" && request.method === "GET") { if (!authenticated()) return html("Login required", 401); return html('<main><form method="post" action="/placement/edit"><label>Display name<input aria-label="Display name" data-testid="placement-name" name="displayName"></label><label>Website<input aria-label="Website" data-testid="placement-website" name="website"></label><label>Description<textarea aria-label="Description" data-testid="placement-description" name="description"></textarea></label><button data-testid="placement-submit" type="submit">Submit local profile</button></form></main>'); }
      if (url.pathname === "/placement/edit" && request.method === "POST") { if (!authenticated()) return html("Login required", 401); if (placed) { state.duplicateSubmitCount += 1; return html('<main data-testid="placement-submitted">Already submitted</main>'); } placed = true; state.placementSubmitCount += 1; return html('<main data-testid="placement-submitted">Local profile submitted</main>'); }
      if (url.pathname === "/placement/public" && request.method === "GET") { state.publicReads += 1; if (request.headers.cookie) state.publicInitialCookieCount += 1; return placed ? html('<main data-testid="public-profile-live">Synthetic public profile live</main>') : html("Not found", 404); }
    }
    return html("Not found", 404);
  });
  await listen(server); const address = server.address(); if (!address || typeof address === "string") throw new Error("fixture_bind_failed");
  const baseUrl = `http://127.0.0.1:${address.port}`;
  return { family, id: `ai-${family}-local-v1`, baseUrl, verificationUrl: () => magicToken ? `${baseUrl}/magic/verify?token=${magicToken}` : undefined, diagnostics: () => structuredClone(state), close: async () => { if (!closed) { closed = true; await close(server); } } };
}
function form(heading: string, button: string, emailId: string, passwordId: string, submitId: string, variant: GeneralizedFixtureVariant) { const suffix = variant === "changed_selector" ? "-changed" : ""; return `<main><h1>${heading}</h1><form method="post"><label>Account email<input aria-label="Account email" data-testid="${emailId}${suffix}" name="email"></label><label>Account password<input aria-label="Account password" data-testid="${passwordId}${suffix}" type="password" name="password"></label><button data-testid="${submitId}${suffix}" type="submit">${button}</button></form></main>`; }
function login(response: import("node:http").ServerResponse, state: { loginCount: number; successfulLogins: number }, sessions: Set<string>, dashboard: string) { state.loginCount += 1; state.successfulLogins += 1; const token = randomUUID(); sessions.add(token); response.writeHead(302, { location: dashboard, "set-cookie": `synthetic_auth=${token}; Path=/; HttpOnly` }); response.end(); }
function dashboard(authenticated: () => boolean, html: (value: string, status?: number) => void) { return authenticated() ? html('<main data-testid="dashboard-marker"><button data-testid="logout-marker">Local logout</button></main>') : html("Login required", 401); }
function readBody(request: import("node:http").IncomingMessage) { return new Promise<URLSearchParams>((resolve, reject) => { let data = ""; request.on("data", (chunk) => { data += String(chunk); }); request.on("end", () => resolve(new URLSearchParams(data))); request.on("error", reject); }); }
function cookie(header: string | undefined, name: string) { return header?.split(";").map((value) => value.trim()).find((value) => value.startsWith(`${name}=`))?.slice(name.length + 1); }
function listen(server: Server) { return new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", () => { server.off("error", reject); resolve(); }); }); }
function close(server: Server) { return new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())); }
