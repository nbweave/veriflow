import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Server } from "node:http";
import { createServer as createSmtpStubServer, type Server as SmtpStubServer, type Socket } from "node:net";
import { inflateSync } from "node:zlib";
import { chromium } from "@playwright/test";
import { afterEach, beforeAll, describe, expect, it } from "vitest";

const chromiumExecutableExists = existsSync(chromium.executablePath());
const itWithChromium = chromiumExecutableExists ? it : it.skip;
import { createFixtureServer, loadFixtureConfig, type FixtureConfig } from "./server";
import { mintVerificationLinkToken, type IndexPicker } from "./verification-token";
import { classifySprint500VerificationMessages, isCandidateRouteSecretValue } from "../../api/src/worker/sprint500-email-activation.service";
import { classifyEmailVerification, emailVerificationSignals } from "../../worker/src/email-verification-evidence";
import { extractEmailVerificationCode } from "../../../packages/shared/src/email-verification-code";

interface TestFixture {
  baseUrl: string;
  server: Server;
  storagePath: string;
  config: FixtureConfig;
}

const fixtures: TestFixture[] = [];
const smtpStubServers: SmtpStubServer[] = [];

afterEach(async () => {
  while (fixtures.length) {
    const fixture = fixtures.pop();
    if (!fixture) continue;
    await new Promise<void>((resolve) => {
      fixture.server.close(() => resolve());
      fixture.server.closeIdleConnections?.();
      fixture.server.closeAllConnections?.();
    });
    await rm(join(fixture.storagePath, ".."), { recursive: true, force: true });
  }
  while (smtpStubServers.length) {
    await new Promise<void>((resolve) => smtpStubServers.pop()!.close(() => resolve()));
  }
});

/**
 * A minimal SMTP stub that accepts every command and captures the DATA payload, in the same style as
 * apps/fixture/src/mail.test.ts. It exists only to let a test read the message deliverFixtureMail actually sent,
 * not to exercise the SMTP client itself -- that is mail.test.ts's job.
 */
function startMailCapture(): Promise<{ port: number; message: () => string | null; messages: () => string[] }> {
  return new Promise((resolve) => {
    let captured: string | null = null;
    const all: string[] = [];
    const server = createSmtpStubServer((socket: Socket) => {
      socket.on("error", () => undefined);
      socket.write("220 fixture ESMTP\r\n");
      let buffer = "";
      let inData = false;
      let dataLines: string[] = [];
      socket.on("data", (chunk) => {
        buffer += chunk.toString("utf8");
        let index: number;
        while ((index = buffer.indexOf("\n")) >= 0) {
          const line = buffer.slice(0, index).replace(/\r$/u, "");
          buffer = buffer.slice(index + 1);
          if (!inData) {
            if (/^DATA/iu.test(line)) { inData = true; dataLines = []; socket.write("354 go ahead\r\n"); continue; }
            if (/^QUIT/iu.test(line)) { socket.write("221 bye\r\n"); socket.end(); continue; }
            socket.write("250 ok\r\n");
            continue;
          }
          if (line === ".") {
            inData = false;
            captured = dataLines.join("\n");
            all.push(captured);
            socket.write("250 queued\r\n");
            continue;
          }
          dataLines.push(line.startsWith("..") ? line.slice(1) : line);
        }
      });
    });
    smtpStubServers.push(server);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Stub SMTP server did not bind a TCP port");
      resolve({ port: address.port, message: () => captured, messages: () => [...all] });
    });
  });
}

describe("controlled public staging fixture", () => {
  it("renders a stable server-side registration form", async () => {
    const fixture = await startFixture();
    const response = await fetch(`${fixture.baseUrl}/register`);
    const html = await response.text();

    expect(response.status).toBe(200);
    expect(html).toContain('data-testid="registration-form"');
    expect(html).toContain('name="username"');
    expect(html).toContain('autocomplete="username"');
    expect(html).toContain('name="email"');
    expect(html).toContain('autocomplete="email"');
    expect(html).toContain('name="password"');
    expect(html).toContain('autocomplete="new-password"');
    expect(html).toContain('name="confirmPassword"');
    expect(html).toContain('name="terms"');
  });

  it("registers a user and redirects to profile settings", async () => {
    const fixture = await startFixture();
    const jar = new CookieJar();
    const csrf = await getCsrf(fixture, jar, "/register");
    const response = await postForm(fixture, jar, "/register", {
      _csrf: csrf,
      username: "alice",
      email: "alice@example.test",
      password: "Password123",
      confirmPassword: "Password123",
      terms: "on"
    });

    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe("/settings/profile");
    expect(jar.header()).toContain("fixture_session=");
  });

  it("rejects duplicate username", async () => {
    const fixture = await startFixture();
    await register(fixture, "same-user", "first@example.test");
    const jar = new CookieJar();
    const csrf = await getCsrf(fixture, jar, "/register");
    const response = await postForm(fixture, jar, "/register", {
      _csrf: csrf,
      username: "same-user",
      email: "second@example.test",
      password: "Password123",
      confirmPassword: "Password123",
      terms: "on"
    });

    expect(response.status).toBe(422);
    expect(await response.text()).toContain("Username already exists.");
  });

  it("rejects duplicate email", async () => {
    const fixture = await startFixture();
    await register(fixture, "first-user", "duplicate@example.test");
    const jar = new CookieJar();
    const csrf = await getCsrf(fixture, jar, "/register");
    const response = await postForm(fixture, jar, "/register", {
      _csrf: csrf,
      username: "second-user",
      email: "duplicate@example.test",
      password: "Password123",
      confirmPassword: "Password123",
      terms: "on"
    });

    expect(response.status).toBe(422);
    expect(await response.text()).toContain("Email already exists.");
  });

  it("rejects password confirmation mismatch", async () => {
    const fixture = await startFixture();
    const jar = new CookieJar();
    const csrf = await getCsrf(fixture, jar, "/register");
    const response = await postForm(fixture, jar, "/register", {
      _csrf: csrf,
      username: "mismatch",
      email: "mismatch@example.test",
      password: "Password123",
      confirmPassword: "Password124",
      terms: "on"
    });

    expect(response.status).toBe(422);
    expect(await response.text()).toContain("Password confirmation does not match.");
  });

  it("stores password hash instead of plaintext", async () => {
    const fixture = await startFixture();
    await register(fixture, "hashed", "hashed@example.test", "Password123");
    const data = JSON.parse(await readFile(fixture.storagePath, "utf8")) as { users: Array<{ passwordHash: string }> };

    expect(data.users[0]?.passwordHash).toMatch(/^scrypt\$/);
    expect(JSON.stringify(data)).not.toContain("Password123");
  });

  it("logs in by username", async () => {
    const fixture = await startFixture();
    await register(fixture, "loginuser", "loginuser@example.test");
    const jar = await login(fixture, "loginuser", "Password123");

    expect(jar.header()).toContain("fixture_session=");
  });

  it("logs in by email", async () => {
    const fixture = await startFixture();
    await register(fixture, "loginemail", "loginemail@example.test");
    const jar = await login(fixture, "loginemail@example.test", "Password123");

    expect(jar.header()).toContain("fixture_session=");
  });

  it("rejects wrong password", async () => {
    const fixture = await startFixture();
    await register(fixture, "wrongpass", "wrongpass@example.test");
    const jar = new CookieJar();
    const csrf = await getCsrf(fixture, jar, "/login");
    const response = await postForm(fixture, jar, "/login", {
      _csrf: csrf,
      login: "wrongpass",
      password: "badPassword123"
    });

    expect(response.status).toBe(401);
    expect(await response.text()).toContain("Invalid username/email or password.");
  });

  it("protects profile settings page", async () => {
    const fixture = await startFixture();
    const response = await fetch(`${fixture.baseUrl}/settings/profile`, { redirect: "manual" });

    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe("/login");
  });

  it("saves a profile website and bio", async () => {
    const fixture = await startFixture();
    const jar = await register(fixture, "profileuser", "profileuser@example.test");
    const response = await saveProfile(fixture, jar, "https://target.example/link", "Fixture bio");

    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe("/u/profileuser");
  });

  it("rejects unsafe website URL schemes", async () => {
    const fixture = await startFixture();
    const jar = await register(fixture, "schemeuser", "schemeuser@example.test");
    const csrf = await getCsrf(fixture, jar, "/settings/profile");
    const response = await postForm(fixture, jar, "/settings/profile", {
      _csrf: csrf,
      website: "javascript:alert(1)",
      bio: "Rejected"
    });

    expect(response.status).toBe(422);
    expect(await response.text()).toContain("Website URL must use http or https.");
  });

  it("serves public profile without cookies", async () => {
    const fixture = await startFixture();
    const jar = await register(fixture, "publicuser", "publicuser@example.test");
    await saveProfile(fixture, jar, "https://target.example/public", "Public bio");

    const response = await fetch(`${fixture.baseUrl}/u/publicuser`);
    const html = await response.text();

    expect(response.status).toBe(200);
    expect(html).toContain('data-testid="public-profile"');
    expect(html).toContain("Public bio");
  });

  it("renders exact anchor and href on public profile", async () => {
    const fixture = await startFixture();
    const jar = await register(fixture, "anchoruser", "anchoruser@example.test");
    const target = "https://target.example/exact?utm=fixture#section";
    await saveProfile(fixture, jar, target, "Anchor bio");

    const html = await (await fetch(`${fixture.baseUrl}/u/anchoruser`)).text();

    expect(html).toContain(`href="${target}"`);
    expect(html).toContain(`>${target}</a>`);
    expect(html).toContain('data-testid="profile-website-link"');
  });

  it("renders rich placement link in bio on public profile", async () => {
    const fixture = await startFixture();
    const jar = await register(fixture, "richuser", "richuser@example.test");
    const target = "https://example.test/isolated-e2e-target";
    const anchor = "Isolated E2E fixture link";
    const bio = `Isolated fixture placement\n\n<a href="${target}">${anchor}</a>`;
    await saveProfile(fixture, jar, target, bio);

    const html = await (await fetch(`${fixture.baseUrl}/u/richuser`)).text();

    expect(html).toContain(`href="${target}"`);
    expect(html).toContain(`>${anchor}</a>`);
    expect(html).toContain('data-testid="public-bio"');
  });

  it("invalidates session on logout", async () => {
    const fixture = await startFixture();
    const jar = await register(fixture, "logoutuser", "logoutuser@example.test");
    const csrf = await getCsrf(fixture, jar, "/settings/profile");
    const logout = await postForm(fixture, jar, "/logout", { _csrf: csrf });
    const profile = await fetch(`${fixture.baseUrl}/settings/profile`, {
      redirect: "manual",
      headers: { cookie: jar.header() }
    });

    expect(logout.status).toBe(303);
    expect(profile.status).toBe(303);
    expect(profile.headers.get("location")).toBe("/login");
  });

  it("requires admin token for reset", async () => {
    const fixture = await startFixture();
    const response = await fetch(`${fixture.baseUrl}/admin/reset`, { method: "POST" });

    expect(response.status).toBe(403);
    expect(await response.text()).not.toContain(fixture.config.adminToken);
  });

  it("clears users and sessions on reset", async () => {
    const fixture = await startFixture();
    const jar = await register(fixture, "resetuser", "resetuser@example.test");
    const csrf = await getDiscourseCsrf(fixture, jar);
    await postDiscourseForm(fixture, jar, "/posts.json", {
      raw: "Reset this synthetic post https://target.example/reset",
      topic_id: "42"
    }, csrf);
    const response = await fetch(`${fixture.baseUrl}/admin/reset`, {
      method: "POST",
      headers: { "x-fixture-admin-token": fixture.config.adminToken }
    });
    const data = JSON.parse(await readFile(fixture.storagePath, "utf8")) as { users: unknown[]; sessions: unknown[]; posts: unknown[] };
    const profile = await fetch(`${fixture.baseUrl}/settings/profile`, {
      redirect: "manual",
      headers: { cookie: jar.header() }
    });

    expect(response.status).toBe(200);
    expect(await response.text()).toContain('"users":1');
    expect(data.users).toHaveLength(0);
    expect(data.sessions).toHaveLength(0);
    expect(data.posts).toHaveLength(0);
    expect(profile.status).toBe(303);
  });

  it("rate limits registration", async () => {
    const fixture = await startFixture({ rateLimits: { register: { limit: 1, windowMs: 60_000 } } });
    await register(fixture, "limitone", "limitone@example.test");
    const jar = new CookieJar();
    const csrf = await getCsrf(fixture, jar, "/register");
    const response = await postForm(fixture, jar, "/register", {
      _csrf: csrf,
      username: "limittwo",
      email: "limittwo@example.test",
      password: "Password123",
      confirmPassword: "Password123",
      terms: "on"
    });

    expect(response.status).toBe(429);
  });

  it("does not leak password or admin token in responses", async () => {
    const fixture = await startFixture();
    await register(fixture, "noleak", "noleak@example.test", "Password123");
    const jar = new CookieJar();
    const csrf = await getCsrf(fixture, jar, "/login");
    const response = await postForm(fixture, jar, "/login", {
      _csrf: csrf,
      login: "noleak",
      password: "Password123-bad"
    });
    const reset = await fetch(`${fixture.baseUrl}/admin/reset`, { method: "POST" });
    const body = `${await response.text()}\n${await reset.text()}`;

    expect(body).not.toContain("Password123");
    expect(body).not.toContain(fixture.config.adminToken);
  });

  it("returns safe health metadata", async () => {
    const fixture = await startFixture();
    const response = await fetch(`${fixture.baseUrl}/health`);
    const body = await response.json() as Record<string, unknown>;

    expect(response.status).toBe(200);
    expect(body).toMatchObject({
      status: "ok",
      service: "veriflow-fixture",
      storage: "isolated-json",
      captcha: false,
      emailVerification: false,
      outboundEmail: false,
      adminResetConfigured: true,
      capabilities: {
        discoursePostsV1: true,
        anonymousPostVerification: true,
        syntheticOnly: true
      }
    });
    expect(JSON.stringify(body)).not.toContain(fixture.config.adminToken);
  });

  it("uses fixture storage isolated from VeriFlow DB", async () => {
    const fixture = await startFixture();
    await register(fixture, "isolated", "isolated@example.test");

    expect(fixture.config.storagePath).toContain("fixture.json");
    expect(fixture.config.storagePath).not.toContain("apps/api");
    expect(fixture.config.storagePath).not.toContain("prisma");
  });

  it("keeps schema v1 stores compatible when the posts array is absent", async () => {
    const fixture = await startFixture();
    await writeFile(fixture.storagePath, JSON.stringify({
      schemaVersion: 1,
      users: [],
      sessions: [],
      updatedAt: new Date(0).toISOString()
    }), "utf8");

    const search = await fetch(`${fixture.baseUrl}/search.json?q=${encodeURIComponent("https://target.example/legacy")}`);
    expect(await search.json()).toMatchObject({ posts: [], topics: [] });

    await register(fixture, "legacyuser", "legacyuser@example.test");
    const persisted = JSON.parse(await readFile(fixture.storagePath, "utf8")) as { schemaVersion: number; posts: unknown[] };
    expect(persisted.schemaVersion).toBe(1);
    expect(persisted.posts).toEqual([]);
  });

  itWithChromium("supports local Playwright registration, login, profile and public profile flow", async () => {
    const fixture = await startFixture();
    const browser = await chromium.launch({ headless: true });
    try {
      const page = await browser.newPage();
      await page.goto(`${fixture.baseUrl}/register`);
      await page.getByLabel("Username").fill("browseruser");
      await page.getByLabel("Email").fill("browseruser@example.test");
      await page.getByLabel("Password", { exact: true }).fill("Password123");
      await page.getByLabel("Confirm password").fill("Password123");
      await page.getByLabel("Accept terms").check();
      await page.getByTestId("registration-submit").click();
      await page.waitForURL(`${fixture.baseUrl}/settings/profile`);
      await page.getByLabel("Website").fill("https://target.example/browser");
      await page.getByLabel("Bio").fill("Browser fixture bio");
      await page.getByTestId("profile-submit").click();
      await page.waitForURL(`${fixture.baseUrl}/u/browseruser`);
      await expectLocatorText(page.getByTestId("profile-website-link"), "https://target.example/browser");

      const publicContext = await browser.newContext();
      const publicPage = await publicContext.newPage();
      await publicPage.goto(`${fixture.baseUrl}/u/browseruser`);
      await expectLocatorText(publicPage.getByTestId("public-bio"), "Browser fixture bio");
      expect(await publicPage.getByTestId("profile-website-link").getAttribute("href")).toBe("https://target.example/browser");
      await publicContext.close();
    } finally {
      await browser.close();
    }
  });

  it("exposes compatibility landmarks for intake, mapping, placement and anonymous verification", async () => {
    const fixture = await startFixture();
    const home = await (await fetch(`${fixture.baseUrl}/`)).text();
    expect(home).toContain('href="/register"');

    const jar = await register(fixture, "compatuser", "compatuser@example.test");
    const profileSettings = await fetch(`${fixture.baseUrl}/settings/profile`, { headers: { cookie: jar.header() } });
    const profileHtml = await profileSettings.text();
    expect(profileHtml).toContain('data-testid="profile-form"');
    expect(profileHtml).toContain('data-testid="view-profile-link"');
    expect(profileHtml).toContain('href="/u/compatuser"');
    expect(profileHtml).toContain('name="website"');
    expect(profileHtml).toContain('autocomplete="url"');

    await saveProfile(fixture, jar, "https://target.example/compat", "Compatibility bio");
    const anonymousHtml = await (await fetch(`${fixture.baseUrl}/u/compatuser`)).text();
    expect(anonymousHtml).toContain('data-testid="profile-website-link"');
    expect(anonymousHtml).toContain('href="https://target.example/compat"');
  });

  it("supports Discourse login, one reply mutation, and anonymous permalink/search reconciliation", async () => {
    const fixture = await startFixture();
    await register(fixture, "crowduser", "crowduser@example.test");
    const jar = new CookieJar();
    const csrf = await getDiscourseCsrf(fixture, jar);
    const loginResponse = await postDiscourseForm(fixture, jar, "/session", {
      login: "crowduser@example.test",
      password: "Password123"
    }, csrf);
    const loginBody = await loginResponse.json() as { user?: { username?: string } };

    expect(loginResponse.status).toBe(200);
    expect(loginBody.user?.username).toBe("crowduser");
    expect(jar.header()).toContain("fixture_session=");

    const preflight = await fetch(`${fixture.baseUrl}/t/42.json`, { headers: { cookie: jar.header() } });
    expect(await preflight.json()).toMatchObject({
      id: 42,
      closed: false,
      archived: false,
      can_create_post: true
    });

    const targetUrl = "https://target.example/exact?utm=crowd#proof";
    const submission = await postDiscourseForm(fixture, jar, "/posts.json", {
      raw: `Useful controlled reply with ${targetUrl}`,
      topic_id: "42"
    });
    const posted = await submission.json() as {
      id: number;
      topic_id: number;
      post_number: number;
      username: string;
      url: string;
    };

    expect(submission.status).toBe(200);
    expect(posted).toMatchObject({
      id: 1,
      topic_id: 42,
      post_number: 2,
      username: "crowduser"
    });

    const anonymousPermalink = await fetch(posted.url);
    const anonymousHtml = await anonymousPermalink.text();
    expect(anonymousPermalink.status).toBe(200);
    expect(anonymousHtml).toContain('data-testid="discourse-post"');
    expect(anonymousHtml).toContain(`href="${targetUrl}"`);
    expect(anonymousHtml).toContain(`>${targetUrl}</a>`);

    const search = await fetch(`${fixture.baseUrl}/search.json?q=${encodeURIComponent(targetUrl)}`);
    const searchBody = await search.json() as { posts: Array<{ id: number; raw: string; username: string }> };
    expect(searchBody.posts).toEqual([expect.objectContaining({
      id: posted.id,
      username: "crowduser",
      raw: expect.stringContaining(targetUrl)
    })]);

    const topic = await fetch(`${fixture.baseUrl}/t/42.json`);
    const topicBody = await topic.json() as { post_stream: { posts: Array<{ id: number }> } };
    expect(topicBody.post_stream.posts).toEqual([expect.objectContaining({ id: posted.id })]);
    const stored = JSON.parse(await readFile(fixture.storagePath, "utf8")) as { schemaVersion: number; posts: unknown[] };
    expect(stored.schemaVersion).toBe(1);
    expect(stored.posts).toHaveLength(1);
  });

  it("supports a Discourse create-topic mutation and public first-post permalink", async () => {
    const fixture = await startFixture();
    const jar = await register(fixture, "topicuser", "topicuser@example.test");
    const csrf = await getDiscourseCsrf(fixture, jar);
    const category = await fetch(`${fixture.baseUrl}/c/9/show.json`, { headers: { cookie: jar.header() } });
    expect(await category.json()).toMatchObject({
      category: { id: 9, can_create_topic: true, read_restricted: false }
    });

    const submission = await postDiscourseForm(fixture, jar, "/posts.json", {
      raw: "Synthetic topic body https://target.example/new-topic",
      title: "Approved Synthetic Topic",
      category: "9"
    }, csrf);
    const posted = await submission.json() as { topic_id: number; post_number: number; topic_slug: string; url: string };

    expect(submission.status).toBe(200);
    expect(posted).toMatchObject({
      topic_id: 1001,
      post_number: 1,
      topic_slug: "approved-synthetic-topic"
    });
    expect((await fetch(posted.url)).status).toBe(200);
  });

  it("requires both an authenticated session and CSRF state for Discourse mutations", async () => {
    const fixture = await startFixture();
    await register(fixture, "securecrowd", "securecrowd@example.test");
    const anonymous = new CookieJar();
    const anonymousCsrf = await getDiscourseCsrf(fixture, anonymous);
    const noSession = await postDiscourseForm(fixture, anonymous, "/posts.json", {
      raw: "Must not be stored",
      topic_id: "42"
    }, anonymousCsrf);
    expect(noSession.status).toBe(403);
    expect(await noSession.json()).toMatchObject({ error_type: "not_logged_in" });

    const authenticated = new CookieJar();
    const loginCsrf = await getDiscourseCsrf(fixture, authenticated);
    const loginResponse = await postDiscourseForm(fixture, authenticated, "/session", {
      login: "securecrowd",
      password: "Password123"
    }, loginCsrf);
    expect(loginResponse.status).toBe(200);
    authenticated.delete("fixture_csrf");

    const noCsrf = await postDiscourseForm(fixture, authenticated, "/posts.json", {
      raw: "Still must not be stored",
      topic_id: "42"
    });
    expect(noCsrf.status).toBe(403);
    expect(await noCsrf.json()).toMatchObject({ error_type: "invalid_access" });

    const stored = JSON.parse(await readFile(fixture.storagePath, "utf8")) as { posts: unknown[] };
    expect(stored.posts).toHaveLength(0);
  });
});

describe("synthetic authenticated identity resource (existing-account proof harness only)", () => {
  const PATH = "/synthetic/authenticated-subject";
  async function resource(fixture: TestFixture, jar?: CookieJar, suffix = "", headers: Record<string, string> = {}) {
    const response = await fetch(`${fixture.baseUrl}${PATH}${suffix}`, { redirect: "manual", headers: { ...(jar ? { cookie: jar.header() } : {}), ...headers } });
    const bytes = Buffer.from(await response.arrayBuffer());
    return { response, bytes, text: bytes.toString("utf8") };
  }

  it("is the ordinary 404 unless explicitly configured", async () => {
    const fixture = await startFixture();
    const { response } = await resource(fixture);
    expect(response.status).toBe(404);
    expect(loadFixtureConfig({ FIXTURE_SESSION_SECRET: "test-session-secret-minimum-length" }).accountProofResource).toBeUndefined();
    expect(loadFixtureConfig({ FIXTURE_SESSION_SECRET: "test-session-secret-minimum-length", FIXTURE_ACCOUNT_PROOF_RESOURCE: "session" }).accountProofResource).toBe("session");
    expect(() => loadFixtureConfig({ FIXTURE_SESSION_SECRET: "test-session-secret-minimum-length", FIXTURE_ACCOUNT_PROOF_RESOURCE: "echo" })).toThrow(/FIXTURE_ACCOUNT_PROOF_RESOURCE/);
  });

  it("answers an anonymous 401 with false/null and the signed-in account's own e-mail with 200, in the strict wire shape", async () => {
    const fixture = await startFixture({ accountProofResource: "session" });
    await register(fixture, "proofuser", "proof.user@example.test");
    const anonymous = await resource(fixture);
    expect(anonymous.response.status).toBe(401);
    expect(anonymous.text).toBe('{"authenticated":false,"subject":null}');
    const jar = await login(fixture, "proofuser", "Password123");
    const signedIn = await resource(fixture, jar);
    expect(signedIn.response.status).toBe(200);
    expect(signedIn.text).toBe('{"authenticated":true,"subject":"proof.user@example.test"}');
    for (const result of [anonymous, signedIn]) {
      expect(result.response.headers.get("content-type")).toBe("application/json; charset=utf-8");
      expect(result.response.headers.get("cache-control")).toBe("no-store");
      expect(result.response.headers.get("content-length")).toBe(String(result.bytes.length));
      expect(result.response.headers.get("content-encoding")).toBeNull();
      expect(result.response.headers.get("transfer-encoding")).toBeNull();
    }
  });

  it("derives the subject only from the server session: never from the query, a header or a forged cookie", async () => {
    const fixture = await startFixture({ accountProofResource: "session" });
    await register(fixture, "sessionowner", "session.owner@example.test");
    await register(fixture, "otheruser", "other.user@example.test");
    const anonymousEcho = await resource(fixture, undefined, "?subject=session.owner%40example.test&authenticated=true", { "x-subject": "session.owner@example.test" });
    expect(anonymousEcho.response.status).toBe(401);
    expect(anonymousEcho.text).toBe('{"authenticated":false,"subject":null}');
    const forged = new CookieJar();
    forged.addFrom(new Headers({ "set-cookie": "fixture_session=forged.value; Path=/" }));
    expect((await resource(fixture, forged)).response.status).toBe(401);
    const other = await login(fixture, "otheruser", "Password123");
    const wrongSubject = await resource(fixture, other, "?subject=session.owner%40example.test");
    expect(wrongSubject.response.status).toBe(200);
    expect(wrongSubject.text).toBe('{"authenticated":true,"subject":"other.user@example.test"}');
  });

  it("the other-subject negative-control mode requires the session but names another existing account", async () => {
    const fixture = await startFixture({ accountProofResource: "other-subject" });
    await register(fixture, "selectedowner", "selected.owner@example.test");
    const alone = await login(fixture, "selectedowner", "Password123");
    expect((await resource(fixture, alone)).text).toBe('{"authenticated":true,"subject":null}');
    await register(fixture, "differentowner", "different.owner@example.test");
    const anonymous = await resource(fixture);
    expect(anonymous.response.status).toBe(401);
    expect(anonymous.text).toBe('{"authenticated":false,"subject":null}');
    const signedIn = await resource(fixture, await login(fixture, "selected.owner@example.test", "Password123"));
    expect(signedIn.response.status).toBe(200);
    expect(signedIn.text).toBe('{"authenticated":true,"subject":"different.owner@example.test"}');
  });

  it("the public negative-control mode names the first account to everyone, signed in or not", async () => {
    const fixture = await startFixture({ accountProofResource: "public" });
    expect((await resource(fixture)).response.status).toBe(401);
    await register(fixture, "publicfirst", "public.first@example.test");
    const anonymous = await resource(fixture);
    expect(anonymous.response.status).toBe(200);
    expect(anonymous.text).toBe('{"authenticated":true,"subject":"public.first@example.test"}');
    const health = await (await fetch(`${fixture.baseUrl}/health`)).json() as Record<string, unknown>;
    expect(health.accountProofResource).toBe("public");
  });
});

describe("opt-in email verification", () => {
  // Delivery is off in every case here: these test the fixture's own gate, not SMTP. The delivery path is
  // exercised by the isolated rehearsal, where a real mail service receives the message.
  const verifying = (extra: Record<string, unknown> = {}) => ({
    emailVerification: { enabled: true, deliver: false, ttlSeconds: 900, from: "no-reply@fixture.example.test", smtpHost: "", smtpPort: 3025, ...extra },
  } as Partial<FixtureConfig>);
  const codeVerifying = (extra: Record<string, unknown> = {}) => verifying({ shape: "code", ...extra });

  it.each(["default", "MAGIC_LINK", "plain-code", "probe-code"] as const)("retains the restrictive CSP outside the nonce-scoped OTP probe: %s", async mode => {
    const baseline = "default-src 'self'; base-uri 'self'; frame-ancestors 'none'; object-src 'none'; form-action 'self'; script-src 'none'; style-src 'unsafe-inline'; img-src 'self' data:";
    const fixture = await startFixture(mode === "default" ? {} : mode === "MAGIC_LINK" ? verifying({shape:"link",otpProbe:"input"}) : codeVerifying(mode === "probe-code" ? {otpProbe:"input"} : {}));
    const jar = mode === "default" ? new CookieJar() : await register(fixture, "cspprobe", "cspprobe@mail.test");
    const path = mode === "default" ? "/register" : "/verify-email";
    const response = await fetch(`${fixture.baseUrl}${path}`, {headers:{cookie:jar.header()}});
    const policy = response.headers.get("content-security-policy") ?? ""; const html = await response.text();
    if (mode === "probe-code") {
      const nonce = /script-src 'nonce-([^']+)'/u.exec(policy)?.[1];
      expect(Boolean(nonce)).toBe(true);
      expect(policy.replace(/script-src 'nonce-[^']+'/u,"script-src 'none'")).toBe(baseline);
      expect(html.includes(`nonce="${nonce}"`)).toBe(true);
      const second = await fetch(`${fixture.baseUrl}${path}`,{headers:{cookie:jar.header()}});
      const secondNonce = /script-src 'nonce-([^']+)'/u.exec(second.headers.get("content-security-policy")??"")?.[1];
      await second.text(); expect(Boolean(secondNonce) && secondNonce !== nonce).toBe(true);
    } else { expect(policy).toBe(baseline); expect(html.includes("<script")).toBe(false); }
  });

  it("marks the address required, which is what makes the product reserve a mailbox", async () => {
    const off = await startFixture();
    const on = await startFixture(verifying());

    expect(await (await fetch(`${off.baseUrl}/register`)).text()).toMatch(/name="email"[^>]*maxlength="254">/u);
    expect(await (await fetch(`${on.baseUrl}/register`)).text()).toMatch(/name="email"[^>]*maxlength="254" required>/u);
  });

  it("refuses a registration with no address when it verifies addresses", async () => {
    const fixture = await startFixture(verifying());
    const jar = new CookieJar();
    const csrf = await getCsrf(fixture, jar, "/register");
    const response = await postForm(fixture, jar, "/register", {
      _csrf: csrf, username: "noaddress", email: "", password: "Password123", confirmPassword: "Password123", terms: "on"
    });
    expect(response.status).toBe(422);
    expect(await response.text()).toContain("Email is required.");
  });

  it("issues no session and sends the browser to a verification surface", async () => {
    const fixture = await startFixture(verifying());
    const jar = new CookieJar();
    const csrf = await getCsrf(fixture, jar, "/register");
    const response = await postForm(fixture, jar, "/register", {
      _csrf: csrf, username: "pending", email: "pending@mail.test", password: "Password123", confirmPassword: "Password123", terms: "on"
    });

    expect(response.status).toBe(303);
    // The path is what the product's verification-evidence check looks at, so it decides this is a verification
    // stage rather than a finished registration.
    expect(response.headers.get("location")).toBe("/verify-email");
    expect(response.headers.get("set-cookie")).toBeNull();

    const stored = JSON.parse(await readFile(fixture.storagePath, "utf8"));
    expect(stored.users[0].emailVerifiedAt).toBeNull();
    expect(stored.verifications).toHaveLength(1);
    expect(stored.verifications[0].consumedAt).toBeNull();
  });

  it("refuses login until the address is confirmed, then allows it", async () => {
    const fixture = await startFixture(verifying());
    const jar = new CookieJar();
    const csrf = await getCsrf(fixture, jar, "/register");
    await postForm(fixture, jar, "/register", {
      _csrf: csrf, username: "waiting", email: "waiting@mail.test", password: "Password123", confirmPassword: "Password123", terms: "on"
    });

    const loginJar = new CookieJar();
    const loginCsrf = await getCsrf(fixture, loginJar, "/login");
    const refused = await postForm(fixture, loginJar, "/login", { _csrf: loginCsrf, login: "waiting", password: "Password123" });
    expect(refused.status).toBe(401);

    const token = JSON.parse(await readFile(fixture.storagePath, "utf8")).verifications[0].token;
    const confirmed = await fetch(`${fixture.baseUrl}/verify?token=${encodeURIComponent(token)}`, { redirect: "manual" });
    expect(confirmed.status).toBe(303);
    expect(confirmed.headers.get("location")).toBe("/settings/profile");

    const after = JSON.parse(await readFile(fixture.storagePath, "utf8"));
    expect(after.users[0].emailVerifiedAt).toEqual(expect.any(String));
    expect(after.verifications[0].consumedAt).toEqual(expect.any(String));

    const secondJar = new CookieJar();
    const secondCsrf = await getCsrf(fixture, secondJar, "/login");
    expect((await postForm(fixture, secondJar, "/login", { _csrf: secondCsrf, login: "waiting", password: "Password123" })).status).toBe(303);
  });

  it("refuses an unknown, a reused and an expired confirmation link", async () => {
    // ttlSeconds is clamped to a minimum of 1, so the expiry case cannot use 0. Rather than race a 1s TTL
    // against a host clock known to step, the stored record's expiry is moved into the past directly: the
    // product path under test is the comparison in verifyEmailToken, not the passage of time.
    const fixture = await startFixture(verifying({ ttlSeconds: 900 }));
    const jar = new CookieJar();
    const csrf = await getCsrf(fixture, jar, "/register");
    await postForm(fixture, jar, "/register", {
      _csrf: csrf, username: "expiring", email: "expiring@mail.test", password: "Password123", confirmPassword: "Password123", terms: "on"
    });
    const token = JSON.parse(await readFile(fixture.storagePath, "utf8")).verifications[0].token;

    expect((await fetch(`${fixture.baseUrl}/verify?token=not-a-real-token`, { redirect: "manual" })).status).toBe(400);

    // Expired: the record is still there and unconsumed, and it is still refused.
    const aged = JSON.parse(await readFile(fixture.storagePath, "utf8"));
    aged.verifications[0].expiresAt = new Date(Date.now() - 1000).toISOString();
    await writeFile(fixture.storagePath, JSON.stringify(aged));
    const expired = await fetch(`${fixture.baseUrl}/verify?token=${encodeURIComponent(token)}`, { redirect: "manual" });
    expect(expired.status).toBe(400);
    expect(await expired.text()).toContain("expired");

    const stillPending = JSON.parse(await readFile(fixture.storagePath, "utf8"));
    expect(stillPending.users[0].emailVerifiedAt).toBeNull();
    expect(stillPending.verifications[0].consumedAt).toBeNull();

    // Reuse: a link that has been consumed is not a second admission.
    const fresh = await startFixture(verifying());
    const freshJar = new CookieJar();
    const freshCsrf = await getCsrf(fresh, freshJar, "/register");
    await postForm(fresh, freshJar, "/register", {
      _csrf: freshCsrf, username: "reused", email: "reused@mail.test", password: "Password123", confirmPassword: "Password123", terms: "on"
    });
    const freshToken = JSON.parse(await readFile(fresh.storagePath, "utf8")).verifications[0].token;
    expect((await fetch(`${fresh.baseUrl}/verify?token=${encodeURIComponent(freshToken)}`, { redirect: "manual" })).status).toBe(303);
    expect((await fetch(`${fresh.baseUrl}/verify?token=${encodeURIComponent(freshToken)}`, { redirect: "manual" })).status).toBe(400);
  });

  it("renders pages the product's own verification classifier reads correctly", async () => {
    // The test that was missing. The earlier one asserted the redirect and the stored timestamp -- behaviour the
    // product cannot consume -- so it stayed green while the successful path produced verified:false and the run
    // would have stopped INDETERMINATE. This drives the product's OWN classifier over this fixture's real HTML.
    const fixture = await startFixture(verifying());
    const jar = new CookieJar();
    const csrf = await getCsrf(fixture, jar, "/register");
    await postForm(fixture, jar, "/register", {
      _csrf: csrf, username: "evidence", email: "evidence@mail.test", password: "Password123", confirmPassword: "Password123", terms: "on"
    });

    // The signals the product extracts from a page, reproduced over raw markup instead of in a browser. Two
    // divergences from what emailVerificationEffect actually collects, neither of which changes an outcome here:
    //   * `text` strips tags from the WHOLE document, while the product reads document.body.innerText. So it
    //     additionally contains <head>: the <title>, and the body of the inline <style> at server.ts:953. None of
    //     that text matches either pattern in email-verification-evidence.ts -- the titles are "Confirm your
    //     email" / "Profile settings", which the success pattern's e-mail-then-verified order does not match, and
    //     the rest is CSS tokens.
    //   * the boolean markers match markup regardless of visibility, while the product counts only elements that
    //     pass a getComputedStyle/getClientRects check. This fixture renders no marker inside a hidden element;
    //     its only hidden nodes are void CSRF inputs, whose attributes the tag strip removes anyway.
    // Both hold for THIS fixture and are not general. Do not reuse this as a stand-in for the browser extraction.
    const signalsOf = (html: string) => ({
      text: html.replace(/<[^>]+>/gu, " ").replace(/\s+/gu, " ").trim(),
      codeControl: /<input[^>]+(?:autocomplete="one-time-code"|name="[^"]*otp|name="[^"]*verification_code)/iu.test(html),
      pendingMarker: /data-verification-required="true"/u.test(html),
      verifiedMarker: /data-(?:email-verified|verification-complete)="true"/u.test(html),
      challenge: false,
    });
    // The three flags are asserted individually, not collapsed into one label. Collapsing them hid a real
    // defect: a failure page that carried BOTH "rejected" and the pending marker still read as rejected under a
    // precedence rule of my own invention, while the product treats a pending signal as "still waiting" and
    // would have kept polling for a link it had already refused.
    const classify = (html: string) => classifyEmailVerification(signalsOf(html));

    expect(classify(await (await fetch(`${fixture.baseUrl}/verify-email`)).text()))
      .toEqual({ verified: false, rejected: false, pending: true });
    expect(classify(await (await fetch(`${fixture.baseUrl}/verify?token=nope`)).text()))
      .toEqual({ verified: false, rejected: true, pending: false });

    const token = JSON.parse(await readFile(fixture.storagePath, "utf8")).verifications[0].token;
    const confirmed = await fetch(`${fixture.baseUrl}/verify?token=${encodeURIComponent(token)}`, { redirect: "manual" });
    const cookie = confirmed.headers.get("set-cookie")?.split(";")[0] ?? "";
    // Both fetches are /settings/profile, and the second one proves ONLY that the marker is derived from stored
    // state: it survives a fresh request carrying no redirect parameter and no one-time token.
    //
    // It does NOT cover the product's reconciliation re-navigation. For EMAIL_VERIFICATION_SUBMIT,
    // fulfillment-live-browser-runtime.ts reconcile() goes to prior.site.location.path and runs
    // emailVerificationEffect there -- and for a magic-link page that path was rewritten by
    // redactWorkerMagicLinkLocation to /__veriflow_mailbox_verification_result__
    // (browser-structured-page-state.ts:386), which this fixture does not serve. Whether the reconciliation loop
    // could read this marker is therefore UNPROVEN and separate from the authority gap already escalated; it is
    // not something this test should be read as answering.
    const landing = await (await fetch(`${fixture.baseUrl}/settings/profile`, { headers: { cookie } })).text();
    expect(classify(landing)).toEqual({ verified: true, rejected: false, pending: false });
    const revisited = await (await fetch(`${fixture.baseUrl}/settings/profile`, { headers: { cookie } })).text();
    expect(classify(revisited)).toEqual({ verified: true, rejected: false, pending: false });
  });

  it("reports its own state, so a rehearsal can tell which fixture it reached", async () => {
    const off = await startFixture();
    const on = await startFixture(verifying({ deliver: true, smtpHost: "greenmail.invalid" }));
    const onCode = await startFixture(codeVerifying({ deliver: true, smtpHost: "greenmail.invalid" }));

    expect(await (await fetch(`${off.baseUrl}/health`)).json()).toMatchObject({ emailVerification: false, outboundEmail: false, emailVerificationShape: "link" });
    expect(await (await fetch(`${on.baseUrl}/health`)).json()).toMatchObject({ emailVerification: true, outboundEmail: true, emailVerificationShape: "link" });
    expect(await (await fetch(`${onCode.baseUrl}/health`)).json()).toMatchObject({ emailVerification: true, outboundEmail: true, emailVerificationShape: "code" });
  });

  it("throws on an unrecognized verification shape, with no silent fallback", () => {
    expect(() => loadFixtureConfig({
      FIXTURE_SESSION_SECRET: "test-session-secret-minimum-length",
      FIXTURE_EMAIL_VERIFICATION_SHAPE: "sms"
    } as NodeJS.ProcessEnv)).toThrow(/FIXTURE_EMAIL_VERIFICATION_SHAPE/u);
  });

  it("throws on an unrecognized loginBeforeVerify value, with no silent fallback", () => {
    expect(() => loadFixtureConfig({
      FIXTURE_SESSION_SECRET: "test-session-secret-minimum-length",
      FIXTURE_EMAIL_VERIFICATION_LOGIN_BEFORE_VERIFY: "sometimes"
    } as NodeJS.ProcessEnv)).toThrow(/FIXTURE_EMAIL_VERIFICATION_LOGIN_BEFORE_VERIFY/u);
  });

  it("shows the pre-registration notice in link mode", async () => {
    const fixture = await startFixture(verifying());
    const html = await (await fetch(`${fixture.baseUrl}/register`)).text();
    expect(html).toContain("<h1>Register</h1>\n    <p>After you sign up, we will email you a confirmation link to activate your account.</p>");
  });

  it("shows the pre-registration notice in code mode", async () => {
    const fixture = await startFixture(codeVerifying());
    const html = await (await fetch(`${fixture.baseUrl}/register`)).text();
    expect(html).toContain("<h1>Register</h1>\n    <p>After you sign up, we will email you a verification code to confirm your email address.</p>");
  });

  it("shows no verification notice when verification is off", async () => {
    const fixture = await startFixture();
    const html = await (await fetch(`${fixture.baseUrl}/register`)).text();
    expect(html).not.toContain("we will email you a confirmation link");
    expect(html).not.toContain("we will email you a verification code");
  });

  it("sends a code the product's own extractor reads correctly, with no URL and no stray long number", async () => {
    const smtp = await startMailCapture();
    const fixture = await startFixture(codeVerifying({ deliver: true, smtpHost: "127.0.0.1", smtpPort: smtp.port }));
    const jar = new CookieJar();
    const csrf = await getCsrf(fixture, jar, "/register");
    const response = await postForm(fixture, jar, "/register", {
      _csrf: csrf, username: "coded", email: "coded@mail.test", password: "Password123", confirmPassword: "Password123", terms: "on"
    });
    expect(response.status).toBe(303);

    const body = smtp.message();
    expect(body).not.toBeNull();
    expect(body).not.toMatch(/https?:\/\//u);

    const stored = JSON.parse(await readFile(fixture.storagePath, "utf8"));
    const record = stored.verifications[0];
    expect(record.kind).toBe("code");
    expect(extractEmailVerificationCode(body!)).toEqual({ kind: "code", value: record.code });
  });

  it("serves a code form with exactly one one-time-code input and one submit button", async () => {
    const fixture = await startFixture(codeVerifying());
    const jar = new CookieJar();
    const csrf = await getCsrf(fixture, jar, "/register");
    await postForm(fixture, jar, "/register", {
      _csrf: csrf, username: "formcheck", email: "formcheck@mail.test", password: "Password123", confirmPassword: "Password123", terms: "on"
    });

    const html = await (await fetch(`${fixture.baseUrl}/verify-email`, { headers: { cookie: jar.header() } })).text();
    expect(html).toContain('data-testid="verify-email-code-form"');
    expect(html).toContain("Enter the verification code we emailed you.");
    expect([...html.matchAll(/<form\b/gu)]).toHaveLength(1);
    expect([...html.matchAll(/autocomplete="one-time-code"/gu)]).toHaveLength(1);
    expect(html).toMatch(/<input[^>]*name="code"[^>]*autocomplete="one-time-code"[^>]*inputmode="numeric"[^>]*required/u);
    expect(html).toContain('<label for="code">Verification code</label>');
    expect([...html.matchAll(/<button type="submit"[^>]*>Verify email<\/button>/gu)]).toHaveLength(1);
  });

  it("accepts the right code, verifies the account, and then allows login", async () => {
    const fixture = await startFixture(codeVerifying());
    const jar = new CookieJar();
    const csrf = await getCsrf(fixture, jar, "/register");
    await postForm(fixture, jar, "/register", {
      _csrf: csrf, username: "coded2", email: "coded2@mail.test", password: "Password123", confirmPassword: "Password123", terms: "on"
    });
    const code = JSON.parse(await readFile(fixture.storagePath, "utf8")).verifications[0].code;

    const formCsrf = await getCsrf(fixture, jar, "/verify-email");
    const response = await postForm(fixture, jar, "/verify-email", { _csrf: formCsrf, code });
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe("/settings/profile");

    const after = JSON.parse(await readFile(fixture.storagePath, "utf8"));
    expect(after.users[0].emailVerifiedAt).toEqual(expect.any(String));
    expect(after.verifications[0].consumedAt).toEqual(expect.any(String));

    const loginJar = new CookieJar();
    const loginCsrf = await getCsrf(fixture, loginJar, "/login");
    const login = await postForm(fixture, loginJar, "/login", { _csrf: loginCsrf, login: "coded2", password: "Password123" });
    expect(login.status).toBe(303);
  });

  it("refuses a wrong code, counts the attempt, and leaves the account unverified", async () => {
    const fixture = await startFixture(codeVerifying());
    const jar = new CookieJar();
    const csrf = await getCsrf(fixture, jar, "/register");
    await postForm(fixture, jar, "/register", {
      _csrf: csrf, username: "wrongcode", email: "wrongcode@mail.test", password: "Password123", confirmPassword: "Password123", terms: "on"
    });
    const code = JSON.parse(await readFile(fixture.storagePath, "utf8")).verifications[0].code;
    const wrong = code === "000001" ? "000002" : "000001";

    const formCsrf = await getCsrf(fixture, jar, "/verify-email");
    const response = await postForm(fixture, jar, "/verify-email", { _csrf: formCsrf, code: wrong });
    expect(response.status).toBe(400);
    expect(await response.text()).toContain("That verification code is incorrect.");

    const after = JSON.parse(await readFile(fixture.storagePath, "utf8"));
    expect(after.users[0].emailVerifiedAt).toBeNull();
    expect(after.verifications[0].failedAttempts).toBe(1);
  });

  it("refuses an expired code", async () => {
    const fixture = await startFixture(codeVerifying());
    const jar = new CookieJar();
    const csrf = await getCsrf(fixture, jar, "/register");
    await postForm(fixture, jar, "/register", {
      _csrf: csrf, username: "expiringcode", email: "expiringcode@mail.test", password: "Password123", confirmPassword: "Password123", terms: "on"
    });
    const stored = JSON.parse(await readFile(fixture.storagePath, "utf8"));
    const code = stored.verifications[0].code;
    stored.verifications[0].expiresAt = new Date(Date.now() - 1000).toISOString();
    await writeFile(fixture.storagePath, JSON.stringify(stored));

    const formCsrf = await getCsrf(fixture, jar, "/verify-email");
    const response = await postForm(fixture, jar, "/verify-email", { _csrf: formCsrf, code });
    expect(response.status).toBe(400);
    expect(await response.text()).toContain("That verification code has expired.");
  });

  it("refuses a reused code", async () => {
    const fixture = await startFixture(codeVerifying());
    const jar = new CookieJar();
    const csrf = await getCsrf(fixture, jar, "/register");
    const registerResponse = await postForm(fixture, jar, "/register", {
      _csrf: csrf, username: "reusedcode", email: "reusedcode@mail.test", password: "Password123", confirmPassword: "Password123", terms: "on"
    });
    const code = JSON.parse(await readFile(fixture.storagePath, "utf8")).verifications[0].code;

    const verifyCsrf = await getCsrf(fixture, jar, "/verify-email");
    const success = await postForm(fixture, jar, "/verify-email", { _csrf: verifyCsrf, code });
    expect(success.status).toBe(303);

    // Reuse the ORIGINAL pending cookie, captured from the registration response before success cleared it, in a
    // fresh jar: the record it names is now consumed, which is a different refusal from an unknown or wrong code.
    const reuseJar = new CookieJar();
    reuseJar.addFrom(registerResponse.headers);
    const reuseCsrf = await getCsrf(fixture, reuseJar, "/verify-email");
    const reused = await postForm(fixture, reuseJar, "/verify-email", { _csrf: reuseCsrf, code });
    expect(reused.status).toBe(400);
    expect(await reused.text()).toContain("That verification code is invalid.");
  });

  it("kills the code after five wrong attempts, so even the right code is then refused", async () => {
    const fixture = await startFixture(codeVerifying());
    const jar = new CookieJar();
    const csrf = await getCsrf(fixture, jar, "/register");
    await postForm(fixture, jar, "/register", {
      _csrf: csrf, username: "deadcode", email: "deadcode@mail.test", password: "Password123", confirmPassword: "Password123", terms: "on"
    });
    const code = JSON.parse(await readFile(fixture.storagePath, "utf8")).verifications[0].code;
    const wrong = code === "000001" ? "000002" : "000001";

    for (let attempt = 0; attempt < 5; attempt += 1) {
      const formCsrf = await getCsrf(fixture, jar, "/verify-email");
      const response = await postForm(fixture, jar, "/verify-email", { _csrf: formCsrf, code: wrong });
      expect(response.status).toBe(400);
    }

    const afterFive = JSON.parse(await readFile(fixture.storagePath, "utf8"));
    expect(afterFive.verifications[0].failedAttempts).toBe(5);

    const finalCsrf = await getCsrf(fixture, jar, "/verify-email");
    const finalAttempt = await postForm(fixture, jar, "/verify-email", { _csrf: finalCsrf, code });
    expect(finalAttempt.status).toBe(400);
    expect(await finalAttempt.text()).toContain("That verification code has expired.");
  });

  it("without a pending cookie, /verify-email renders the existing page rather than a code form", async () => {
    const fixture = await startFixture(codeVerifying());
    const html = await (await fetch(`${fixture.baseUrl}/verify-email`)).text();
    expect(html).not.toContain('data-testid="verify-email-code-form"');
    expect(html).toContain("We sent a confirmation link to your address.");
  });

  it("refuses a code submission without a valid CSRF token", async () => {
    const fixture = await startFixture(codeVerifying());
    const jar = new CookieJar();
    const csrf = await getCsrf(fixture, jar, "/register");
    await postForm(fixture, jar, "/register", {
      _csrf: csrf, username: "nocsrf", email: "nocsrf@mail.test", password: "Password123", confirmPassword: "Password123", terms: "on"
    });
    const code = JSON.parse(await readFile(fixture.storagePath, "utf8")).verifications[0].code;

    const response = await postForm(fixture, jar, "/verify-email", { _csrf: "not-the-real-token", code });
    expect(response.status).toBe(400);
    expect(await response.text()).toContain("CSRF validation failed.");

    const after = JSON.parse(await readFile(fixture.storagePath, "utf8"));
    expect(after.users[0].emailVerifiedAt).toBeNull();
  });

  it("renders code-mode pages the product's own verification classifier reads correctly", async () => {
    const fixture = await startFixture(codeVerifying());
    const jar = new CookieJar();
    const csrf = await getCsrf(fixture, jar, "/register");
    await postForm(fixture, jar, "/register", {
      _csrf: csrf, username: "codeevidence", email: "codeevidence@mail.test", password: "Password123", confirmPassword: "Password123", terms: "on"
    });

    const signalsOf = (html: string) => ({
      text: html.replace(/<[^>]+>/gu, " ").replace(/\s+/gu, " ").trim(),
      codeControl: /<input[^>]+(?:autocomplete="one-time-code"|name="[^"]*otp|name="[^"]*verification_code)/iu.test(html),
      pendingMarker: /data-verification-required="true"/u.test(html),
      verifiedMarker: /data-(?:email-verified|verification-complete)="true"/u.test(html),
      challenge: false,
    });
    const classify = (html: string) => classifyEmailVerification(signalsOf(html));

    const formHtml = await (await fetch(`${fixture.baseUrl}/verify-email`, { headers: { cookie: jar.header() } })).text();
    expect(classify(formHtml)).toEqual({ verified: false, rejected: false, pending: true });

    const stored = JSON.parse(await readFile(fixture.storagePath, "utf8"));
    const code = stored.verifications[0].code;
    const wrong = code === "000001" ? "000002" : "000001";
    const wrongCsrf = await getCsrf(fixture, jar, "/verify-email");
    const wrongResponse = await postForm(fixture, jar, "/verify-email", { _csrf: wrongCsrf, code: wrong });
    // The code input is still on the page after a wrong guess, so codeControl stays true: this page is both
    // rejected AND still pending a retry. The two flags are not exclusive, which is exactly why they are
    // asserted separately rather than collapsed into one label (see the sibling link-mode test above).
    expect(classify(await wrongResponse.text())).toEqual({ verified: false, rejected: true, pending: true });

    const rightCsrf = await getCsrf(fixture, jar, "/verify-email");
    const success = await postForm(fixture, jar, "/verify-email", { _csrf: rightCsrf, code });
    const cookie = setCookieHeaders(success.headers).map((entry) => entry.split(";")[0]).find((entry) => entry.startsWith("fixture_session=")) ?? "";
    const landing = await (await fetch(`${fixture.baseUrl}/settings/profile`, { headers: { cookie } })).text();
    expect(classify(landing)).toEqual({ verified: true, rejected: false, pending: false });
  });

  it("refuses login before the code is verified, in code mode", async () => {
    const fixture = await startFixture(codeVerifying());
    const jar = new CookieJar();
    const csrf = await getCsrf(fixture, jar, "/register");
    await postForm(fixture, jar, "/register", {
      _csrf: csrf, username: "codelogin", email: "codelogin@mail.test", password: "Password123", confirmPassword: "Password123", terms: "on"
    });
    const loginJar = new CookieJar();
    const loginCsrf = await getCsrf(fixture, loginJar, "/login");
    const login = await postForm(fixture, loginJar, "/login", { _csrf: loginCsrf, login: "codelogin", password: "Password123" });
    expect(login.status).toBe(401);
  });

  it("lets an unverified user log in when loginBeforeVerify is enabled, without marking the profile verified", async () => {
    const fixture = await startFixture(verifying({ loginBeforeVerify: true }));
    const jar = new CookieJar();
    const csrf = await getCsrf(fixture, jar, "/register");
    await postForm(fixture, jar, "/register", {
      _csrf: csrf, username: "early", email: "early@mail.test", password: "Password123", confirmPassword: "Password123", terms: "on"
    });

    const loginJar = new CookieJar();
    const loginCsrf = await getCsrf(fixture, loginJar, "/login");
    const login = await postForm(fixture, loginJar, "/login", { _csrf: loginCsrf, login: "early", password: "Password123" });
    expect(login.status).toBe(303);
    expect(login.headers.get("location")).toBe("/settings/profile");

    const cookie = setCookieHeaders(login.headers).map((entry) => entry.split(";")[0]).find((entry) => entry.startsWith("fixture_session=")) ?? "";
    const profile = await (await fetch(`${fixture.baseUrl}/settings/profile`, { headers: { cookie } })).text();
    expect(profile).not.toContain('data-email-verified="true"');
  });

  it("keeps login refused before verification when loginBeforeVerify is left at its default", async () => {
    const fixture = await startFixture(verifying());
    const jar = new CookieJar();
    const csrf = await getCsrf(fixture, jar, "/register");
    await postForm(fixture, jar, "/register", {
      _csrf: csrf, username: "defaultgate", email: "defaultgate@mail.test", password: "Password123", confirmPassword: "Password123", terms: "on"
    });

    const loginJar = new CookieJar();
    const loginCsrf = await getCsrf(fixture, loginJar, "/login");
    const login = await postForm(fixture, loginJar, "/login", { _csrf: loginCsrf, login: "defaultgate", password: "Password123" });
    expect(login.status).toBe(401);
  });
});

describe("e-mail confirmation journey modes (VERIFLOW-EMAIL-CONFIRMATION-20261024)", () => {
  // Link-mode options the loopback journey needs: a resend on the pending page (LEAD DECISIONS D15), an untrusted
  // redirect from the link, and the mail styles of D5 (a confirm mail with other links, a welcome-only mail). All
  // default off; a config without them behaves exactly as before.
  const delivering = async (extra: Record<string, unknown> = {}) => {
    const smtp = await startMailCapture();
    const fixture = await startFixture({
      emailVerification: { enabled: true, deliver: true, ttlSeconds: 900, from: "no-reply@site-modes.test", smtpHost: "127.0.0.1", smtpPort: smtp.port, ...extra },
    } as Partial<FixtureConfig>);
    return { smtp, fixture };
  };
  const registerPending = async (fixture: TestFixture, username: string) => {
    const jar = new CookieJar();
    const csrf = await getCsrf(fixture, jar, "/register");
    const response = await postForm(fixture, jar, "/register", {
      _csrf: csrf, username, email: `${username}@mail.test`, password: "Password123", confirmPassword: "Password123", terms: "on"
    });
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe("/verify-email");
    return { jar, response };
  };
  const tokenOf = (message: string) => message.match(/\/verify\?token=([^\s]+)/u)?.[1] ?? null;
  const stored = async (fixture: TestFixture) => JSON.parse(await readFile(fixture.storagePath, "utf8"));

  it("resends a fresh link when the pending page is fetched AGAIN, and retires the earlier link", async () => {
    const { smtp, fixture } = await delivering({ resendOnPendingPage: true });
    const { jar } = await registerPending(fixture, "resender");
    expect(jar.header()).toContain("fixture_pending_verification=");
    expect(smtp.messages()).toHaveLength(1);

    // The first view is the browser following the registration redirect: nothing is resent.
    const firstView = await fetch(`${fixture.baseUrl}/verify-email`, { headers: { cookie: jar.header() } });
    expect(firstView.status).toBe(200);
    expect(await firstView.text()).toContain('data-verification-required="true"');
    expect(smtp.messages()).toHaveLength(1);

    // A second fetch is a re-visit, and this site mails the link again.
    const pending = await fetch(`${fixture.baseUrl}/verify-email`, { headers: { cookie: jar.header() } });
    expect(pending.status).toBe(200);
    await expect.poll(() => smtp.messages().length).toBe(2);
    const [first, second] = smtp.messages().map(tokenOf);
    expect(first).toEqual(expect.any(String));
    expect(second).toEqual(expect.any(String));
    expect(second).not.toBe(first);

    expect((await fetch(`${fixture.baseUrl}/verify?token=${first}`, { redirect: "manual" })).status).toBe(400);
    expect((await stored(fixture)).users[0].emailVerifiedAt).toBeNull();
    expect((await fetch(`${fixture.baseUrl}/verify?token=${second}`, { redirect: "manual" })).status).toBe(303);
    expect((await stored(fixture)).users[0].emailVerifiedAt).toEqual(expect.any(String));

    // Verified: the pending page no longer resends.
    await fetch(`${fixture.baseUrl}/verify-email`, { headers: { cookie: jar.header() } });
    await fetch(`${fixture.baseUrl}/verify-email`, { headers: { cookie: jar.header() } });
    expect(smtp.messages()).toHaveLength(2);
  });

  it("mails, at registration and again on the pending-page resend, a link token the candidate route accepts (FBPA-R2-02)", async () => {
    // Both places that mint a link token (registerSubmit and resendPendingLink) must use the guaranteed shape, or a
    // link journey can still fail for no product reason. Counts and booleans only: a failure never prints a token.
    const { smtp, fixture } = await delivering({ resendOnPendingPage: true });
    const { jar } = await registerPending(fixture, "tokenshape");
    await fetch(`${fixture.baseUrl}/verify-email`, { headers: { cookie: jar.header() } });
    await fetch(`${fixture.baseUrl}/verify-email`, { headers: { cookie: jar.header() } });
    await expect.poll(() => smtp.messages().length).toBe(2);
    const mailed = smtp.messages().map(tokenOf);
    const storedTokens = (await stored(fixture)).verifications.map((record: { token?: string }) => record.token ?? null);
    expect(mailed.length === 2 && mailed.every((token) => typeof token === "string"), "two mailed link tokens").toBe(true);
    expect(JSON.stringify(storedTokens) === JSON.stringify(mailed), "the stored tokens are the mailed ones, in order").toBe(true);
    expect(new Set(mailed).size, "the resend mints a fresh token").toBe(2);
    expect(mailed.map((token) => linkTokenStructureDefects(token!))).toEqual([[], []]);
    expect(mailed.map((token) => isCandidateRouteSecretValue(token!))).toEqual([true, true]);
  });

  it("yields its link on the product's candidate route for every token of a fixed-seed sample, in the plain and the rich mail style (FBPA-R2-02)", async () => {
    // The fixture's own delivered mail, with the journeys' origin form (https://<site host>) in place of this test
    // server's address, then each of 5,000 fixed-seed minted tokens in place of the mailed one, classified by the
    // product's candidate-route rules: every draw must be issued as exactly that link. Counts only.
    const host = "site-tokenmail.test";
    const pick = seededPicker(0x7e57a11);
    const outcomes: Record<string, Record<string, number>> = {};
    for (const style of ["plain", "rich"] as const) {
      const { smtp, fixture } = await delivering({ messageStyle: style });
      const username = `tokenmail${style}`;
      await registerPending(fixture, username);
      const message = smtp.messages()[0]!;
      const mailed = tokenOf(message)!;
      const subject = /^Subject: (.*)$/mu.exec(message)?.[1] ?? "";
      const body = message.slice(message.indexOf("\n\n") + 2).replaceAll(fixture.baseUrl, `https://${host}`);
      const recipient = `${username}@mail.test`;
      const counts: Record<string, number> = {};
      for (let draw = 0; draw < 5_000; draw += 1) {
        const token = mintVerificationLinkToken(pick);
        const result = classifySprint500VerificationMessages(
          [{ from: `no-reply@${host}`, to: recipient, subject, date: new Date(), messageId: `<draw-${draw}@${host}>`, body: body.replace(mailed, token) }],
          { expectedRecipient: recipient, domain: host, since: new Date(Date.now() - 60_000), strictCandidateRules: true },
        );
        const key = result.kind === "link" ? (result.url === `https://${host}/verify?token=${token}` ? "that link" : "another link") : result.kind;
        counts[key] = (counts[key] ?? 0) + 1;
      }
      outcomes[style] = counts;
    }
    expect(outcomes).toEqual({ plain: { "that link": 5_000 }, rich: { "that link": 5_000 } });
  });

  it("keeps the pending page inert and sets no pending cookie in link mode by default", async () => {
    const { smtp, fixture } = await delivering();
    const { jar, response } = await registerPending(fixture, "quietlink");
    expect(response.headers.get("set-cookie")).toBeNull();
    await fetch(`${fixture.baseUrl}/verify-email`, { headers: { cookie: jar.header() } });
    await fetch(`${fixture.baseUrl}/verify-email`, { headers: { cookie: jar.header() } });
    expect(smtp.messages()).toHaveLength(1);
  });

  it("answers a valid link with a 302 to the configured untrusted origin, carrying the token, and verifies nothing", async () => {
    const { smtp, fixture } = await delivering({ verifyRedirectOrigin: "https://forbidden-modes.test" });
    await registerPending(fixture, "redirected");
    const token = tokenOf(smtp.messages()[0]!);
    const response = await fetch(`${fixture.baseUrl}/verify?token=${token}`, { redirect: "manual" });
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe(`https://forbidden-modes.test/landing?token=${token}`);
    expect(response.headers.get("set-cookie")).toBeNull();
    const after = await stored(fixture);
    expect(after.users[0].emailVerifiedAt).toBeNull();
    expect(after.verifications[0].consumedAt).toBeNull();
  });

  it("sends one confirmation link among home, logo, privacy and unsubscribe links in the rich style", async () => {
    const { smtp, fixture } = await delivering({ messageStyle: "rich" });
    await registerPending(fixture, "richmail");
    const message = smtp.messages()[0]!;
    const urls = message.match(/https?:\/\/[^\s]+/gu) ?? [];
    expect(urls.filter((url) => url.includes("/verify?token="))).toHaveLength(1);
    for (const path of ["/", "/static/logo.png", "/privacy", "/unsubscribe"]) expect(urls).toContain(`${fixture.config.publicOrigin}${path}`);
    expect((await fetch(`${fixture.baseUrl}/verify?token=${tokenOf(message)}`, { redirect: "manual" })).status).toBe(303);
  });

  it("sends a welcome message with no confirmation link or code in the welcome-only style, and the account stays unverified", async () => {
    const { smtp, fixture } = await delivering({ messageStyle: "welcome-only" });
    await registerPending(fixture, "welcomeonly");
    const message = smtp.messages()[0]!;
    expect(message).toMatch(/welcome/iu);
    expect(message).not.toContain("/verify");
    expect(message).not.toMatch(/token/iu);
    expect(extractEmailVerificationCode(message).kind).toBe("none");
    const after = await stored(fixture);
    expect(after.users[0].emailVerifiedAt).toBeNull();
    expect(after.verifications).toHaveLength(1);
  });

  it("offers a way back to sign in on the pending page only when asked to", async () => {
    const plain = await delivering();
    const plainPending = await registerPending(plain.fixture, "nolinkback");
    expect(await (await fetch(`${plain.fixture.baseUrl}/verify-email`, { headers: { cookie: plainPending.jar.header() } })).text()).not.toContain('href="/login"');
    const linked = await delivering({ pendingPageLoginLink: true });
    const linkedPending = await registerPending(linked.fixture, "linkback");
    const html = await (await fetch(`${linked.fixture.baseUrl}/verify-email`, { headers: { cookie: linkedPending.jar.header() } })).text();
    expect(html).toContain('data-verification-required="true"');
    expect(html.match(/<a /gu)).toHaveLength(1);
    expect(html).toContain('<a href="/login">');
  });

  it("reads the journey options from the environment with no silent fallback", () => {
    const base = { FIXTURE_SESSION_SECRET: "test-session-secret-minimum-length", FIXTURE_EMAIL_VERIFICATION: "true" };
    expect(loadFixtureConfig(base).emailVerification).toMatchObject({ resendOnPendingPage: false, verifyRedirectOrigin: null, messageStyle: "plain", pendingPageLoginLink: false });
    expect(loadFixtureConfig({ ...base, FIXTURE_EMAIL_VERIFICATION_RESEND_ON_PENDING_PAGE: "true", FIXTURE_EMAIL_VERIFICATION_REDIRECT_ORIGIN: "https://forbidden-modes.test", FIXTURE_EMAIL_MESSAGE_STYLE: "welcome-only", FIXTURE_EMAIL_VERIFICATION_PENDING_LOGIN_LINK: "true" }).emailVerification)
      .toMatchObject({ resendOnPendingPage: true, verifyRedirectOrigin: "https://forbidden-modes.test", messageStyle: "welcome-only", pendingPageLoginLink: true });
    expect(() => loadFixtureConfig({ ...base, FIXTURE_EMAIL_VERIFICATION_PENDING_LOGIN_LINK: "on" })).toThrow(/PENDING_LOGIN_LINK/u);
    expect(() => loadFixtureConfig({ ...base, FIXTURE_EMAIL_VERIFICATION_RESEND_ON_PENDING_PAGE: "yes" })).toThrow(/RESEND_ON_PENDING_PAGE/u);
    expect(() => loadFixtureConfig({ ...base, FIXTURE_EMAIL_MESSAGE_STYLE: "fancy" })).toThrow(/MESSAGE_STYLE/u);
    expect(() => loadFixtureConfig({ ...base, FIXTURE_EMAIL_VERIFICATION_REDIRECT_ORIGIN: "https://forbidden-modes.test/path" })).toThrow(/REDIRECT_ORIGIN/u);
  });
});

describe("link verification tokens the candidate route always accepts (FBPA-R2-02, SEC-W4-R2-02; LEAD DECISIONS section 13)", () => {
  // The fixture stands in for a site, so its link token is random per registration and per resend. A link journey must
  // still never fail because of the token's SHAPE: the candidate route counts a link only with token evidence
  // (isCandidateRouteSecretValue, LEAD DECISIONS sections 12-13), and about 1.3% of "vrf_" + base64url(16 random bytes)
  // fail that bar (an eight-letter lower-case run, or letters that read as words), which made about 7.6% of full e2e
  // runs fail with "related message has no supported link or code". An accepted fixture token proves nothing about
  // safe confirmation or real-site coverage (section 13 framing); it only keeps the harness deterministic.
  // Counts and booleans only: a failure never prints a token.
  const SAMPLE = 100_000;

  it("builds every token so that it clears the token-evidence bar by construction, whatever the random draw", () => {
    const picks: Array<IndexPicker | undefined> = [seededPicker(0x0f17e5a), undefined];
    for (const pick of picks) {
      const defects = new Map<string, number>();
      for (let draw = 0; draw < 10_000; draw += 1) {
        for (const defect of linkTokenStructureDefects(mintVerificationLinkToken(pick))) defects.set(defect, (defects.get(defect) ?? 0) + 1);
      }
      expect(Object.fromEntries(defects), "structure defects over 10,000 draws").toEqual({});
    }
  });

  it("every token of a fixed-seed sample of 100,000 passes the product's candidate-route token predicate, and none repeats", () => {
    const pick = seededPicker(0x5eed2025);
    const seen = new Set<string>();
    let refused = 0;
    for (let draw = 0; draw < SAMPLE; draw += 1) {
      const token = mintVerificationLinkToken(pick);
      if (!isCandidateRouteSecretValue(token)) refused += 1;
      seen.add(token);
    }
    expect({ refused, distinct: seen.size }).toEqual({ refused: 0, distinct: SAMPLE });
  });

  it("every token the server's own crypto source mints (100,000 draws) passes the predicate, and none repeats", () => {
    const seen = new Set<string>();
    let refused = 0;
    for (let draw = 0; draw < SAMPLE; draw += 1) {
      const token = mintVerificationLinkToken();
      if (!isCandidateRouteSecretValue(token)) refused += 1;
      seen.add(token);
    }
    expect({ refused, distinct: seen.size }).toEqual({ refused: 0, distinct: SAMPLE });
  });
});

/**
 * The structure that makes a minted link token clear the section-12/13 bar for EVERY draw, independent of how the
 * product implements the bar: "vrf_" and ten pairs of a consonant letter and a digit, no character twice.
 * - [A-Za-z0-9_] only, 24 characters (at least 20), not pure hex (the underscore and non-hex letters);
 * - 24 distinct characters, so the Shannon entropy is log2(24) = 4.58 bits per character (at least 3.5);
 * - the underscore means it is never a decimal, hex or base-36 run, so never a timestamp;
 * - the longest lower-case run is "vrf" (3, under 8), and no two random letters are adjacent;
 * - no vowel anywhere (y counts), so no letter piece is word-like and the run never reads as words.
 */
function linkTokenStructureDefects(token: string): string[] {
  const defects: string[] = [];
  if (!/^vrf_(?:[A-Za-z][0-9]){10}$/u.test(token)) defects.push("not vrf_ and ten letter-digit pairs");
  if (/[aeiouy]/iu.test(token)) defects.push("holds a vowel");
  if (new Set(token).size !== token.length) defects.push("repeats a character");
  return defects;
}

/** mulberry32: a fixed-seed IndexPicker, so a measured sample is the same on every run. */
function seededPicker(seed: number): IndexPicker {
  let state = seed | 0;
  return (exclusiveMax) => {
    state = state + 0x6d2b79f5 | 0;
    let t = Math.imul(state ^ state >>> 15, 1 | state);
    t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
    return Math.floor((((t ^ t >>> 14) >>> 0) / 4_294_967_296) * exclusiveMax);
  };
}

async function startFixture(overrides: Partial<FixtureConfig> = {}): Promise<TestFixture> {
  const dir = await mkdtemp(join(tmpdir(), "veriflow-fixture-"));
  const storagePath = join(dir, "fixture.json");
  const config: FixtureConfig = {
    port: 0,
    hostname: "127.0.0.1",
    publicOrigin: "http://127.0.0.1",
    adminToken: "test-admin-token",
    sessionSecret: "test-session-secret-minimum-length",
    storagePath,
    maxUsers: 20,
    sessionTtlSeconds: 3600,
    rateLimits: {
      register: { limit: 50, windowMs: 60_000 },
      login: { limit: 50, windowMs: 60_000 },
      reset: { limit: 50, windowMs: 60_000 }
    },
    trustProxyHeaders: false,
    ...overrides,
    rateLimits: {
      register: overrides.rateLimits?.register ?? { limit: 50, windowMs: 60_000 },
      login: overrides.rateLimits?.login ?? { limit: 50, windowMs: 60_000 },
      reset: overrides.rateLimits?.reset ?? { limit: 50, windowMs: 60_000 }
    }
  };
  const server = createFixtureServer(config);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Fixture server did not bind a TCP port");
  const baseUrl = `http://127.0.0.1:${address.port}`;
  config.publicOrigin = baseUrl;
  const fixture = { baseUrl, server, storagePath, config };
  fixtures.push(fixture);
  return fixture;
}

async function register(fixture: TestFixture, username: string, email: string, password = "Password123") {
  const jar = new CookieJar();
  const csrf = await getCsrf(fixture, jar, "/register");
  const response = await postForm(fixture, jar, "/register", {
    _csrf: csrf,
    username,
    email,
    password,
    confirmPassword: password,
    terms: "on"
  });
  expect(response.status).toBe(303);
  return jar;
}

async function login(fixture: TestFixture, identity: string, password: string) {
  const jar = new CookieJar();
  const csrf = await getCsrf(fixture, jar, "/login");
  const response = await postForm(fixture, jar, "/login", {
    _csrf: csrf,
    login: identity,
    password
  });
  expect(response.status).toBe(303);
  return jar;
}

async function saveProfile(fixture: TestFixture, jar: CookieJar, website: string, bio: string) {
  const csrf = await getCsrf(fixture, jar, "/settings/profile");
  return postForm(fixture, jar, "/settings/profile", { _csrf: csrf, website, bio });
}

async function getCsrf(fixture: TestFixture, jar: CookieJar, path: string) {
  const response = await fetch(`${fixture.baseUrl}${path}`, { headers: { cookie: jar.header() } });
  jar.addFrom(response.headers);
  const html = await response.text();
  const match = html.match(/name="_csrf" value="([^"]+)"/);
  if (!match) throw new Error(`CSRF token missing from ${path}`);
  return match[1];
}

async function postForm(fixture: TestFixture, jar: CookieJar, path: string, values: Record<string, string>) {
  const response = await fetch(`${fixture.baseUrl}${path}`, {
    method: "POST",
    redirect: "manual",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      cookie: jar.header(),
      origin: fixture.baseUrl
    },
    body: new URLSearchParams(values)
  });
  jar.addFrom(response.headers);
  return response;
}

async function getDiscourseCsrf(fixture: TestFixture, jar: CookieJar) {
  const response = await fetch(`${fixture.baseUrl}/session/csrf.json`, { headers: { cookie: jar.header() } });
  jar.addFrom(response.headers);
  const body = await response.json() as { csrf?: string };
  if (!body.csrf) throw new Error("Discourse CSRF token is missing");
  return body.csrf;
}

async function postDiscourseForm(
  fixture: TestFixture,
  jar: CookieJar,
  path: string,
  values: Record<string, string>,
  csrf?: string
) {
  const headers: Record<string, string> = {
    "content-type": "application/x-www-form-urlencoded",
    cookie: jar.header(),
    origin: fixture.baseUrl,
    "x-requested-with": "XMLHttpRequest"
  };
  if (csrf) headers["x-csrf-token"] = csrf;
  const response = await fetch(`${fixture.baseUrl}${path}`, {
    method: "POST",
    redirect: "manual",
    headers,
    body: new URLSearchParams(values)
  });
  jar.addFrom(response.headers);
  return response;
}

class CookieJar {
  private cookies = new Map<string, string>();

  addFrom(headers: Headers) {
    for (const raw of setCookieHeaders(headers)) {
      const [pair] = raw.split(";");
      const separator = pair.indexOf("=");
      if (separator <= 0) continue;
      const key = pair.slice(0, separator);
      const value = pair.slice(separator + 1);
      if (value) this.cookies.set(key, value);
      else this.cookies.delete(key);
    }
  }

  header() {
    return [...this.cookies.entries()].map(([key, value]) => `${key}=${value}`).join("; ");
  }

  delete(name: string) {
    this.cookies.delete(name);
  }
}

function setCookieHeaders(headers: Headers): string[] {
  const withGetter = headers as Headers & { getSetCookie?: () => string[] };
  const values = withGetter.getSetCookie?.();
  if (values?.length) return values;
  const raw = headers.get("set-cookie");
  return raw ? raw.split(/,(?=[^;,]+=)/) : [];
}

async function expectLocatorText(locator: { textContent(): Promise<string | null> }, text: string) {
  await expect.poll(async () => locator.textContent()).toBe(text);
}

describe("pre-registration notice switch (VERIFLOW-EMAIL-CONFIRMATION-20261024, W3E producer journey)", () => {
  // The producer journey needs the same verifying site with and without the registration-page notice: the notice is
  // the evidence the candidate producer declares from, so its negative case switches only the notice off. Default on,
  // so every existing config renders exactly as before.
  const verifying = (extra: Record<string, unknown> = {}) => ({
    emailVerification: { enabled: true, deliver: false, ttlSeconds: 900, from: "no-reply@fixture.example.test", smtpHost: "", smtpPort: 3025, ...extra },
  } as Partial<FixtureConfig>);

  it("keeps the notice by default and drops only the notice when switched off, in both shapes", async () => {
    const defaults = await startFixture(verifying());
    const linkOff = await startFixture(verifying({ registerNotice: false }));
    const codeOff = await startFixture(verifying({ shape: "code", registerNotice: false }));
    expect(await (await fetch(`${defaults.baseUrl}/register`)).text()).toContain("<p>After you sign up, we will email you a confirmation link to activate your account.</p>");
    for (const fixture of [linkOff, codeOff]) {
      const html = await (await fetch(`${fixture.baseUrl}/register`)).text();
      expect(html).not.toContain("After you sign up");
      expect(html).toContain("<h1>Register</h1>\n    \n");
      // Verification itself stays on: the address is still required.
      expect(html).toMatch(/name="email"[^>]*maxlength="254" required>/u);
    }
  });

  it("reads FIXTURE_EMAIL_VERIFICATION_REGISTER_NOTICE strictly, defaulting to on", () => {
    const env = (value?: string) => ({ FIXTURE_SESSION_SECRET: "test-session-secret-minimum-length", FIXTURE_EMAIL_VERIFICATION: "true", ...(value === undefined ? {} : { FIXTURE_EMAIL_VERIFICATION_REGISTER_NOTICE: value }) } as NodeJS.ProcessEnv);
    expect(loadFixtureConfig(env()).emailVerification?.registerNotice).toBe(true);
    expect(loadFixtureConfig(env("")).emailVerification?.registerNotice).toBe(true);
    expect(loadFixtureConfig(env("  ")).emailVerification?.registerNotice).toBe(true);
    expect(loadFixtureConfig(env("true")).emailVerification?.registerNotice).toBe(true);
    expect(loadFixtureConfig(env("false")).emailVerification?.registerNotice).toBe(false);
    expect(() => loadFixtureConfig(env("off"))).toThrow(/FIXTURE_EMAIL_VERIFICATION_REGISTER_NOTICE/u);
  });
});

describe("confirmation-effect observer surfaces (VERIFLOW-EMAIL-CONFIRMATION-CLOSURE-20261025 wave 5b; LEAD DECISIONS section 14)", () => {
  // The site behaviour the candidate-route effect-observer journeys need (effect-observer design section 9 as amended by
  // LEAD DECISIONS section 14). The account status line is the one default-on addition (contract (c)); every other
  // option is off unless asked for. With an option off, every page is byte-identical to the base fixture's: the goldens in
  // testdata/base-page-goldens.json were rendered by c03dcc0 (before these options existed) with the CSRF values replaced.
  // The decoy styles change nothing on the site; the shadow user's token verifies only the shadow user. That a decoy link
  // is ISSUED by the product's candidate-route classifier is checked here only as the journeys' labelled precondition
  // (extraction): it is never effect evidence (LEAD DECISIONS section 13 framing).
  type Rendered = Readonly<{ status: number; location: string | null; body: string }>;
  let goldens: Record<string, Rendered>;
  beforeAll(async () => { goldens = JSON.parse(await readFile(join(__dirname, "testdata/base-page-goldens.json"), "utf8")); });

  const SESSION_LINE = (username: string) => `<p data-testid="session-identity">Signed in as <strong>${username}</strong></p>`;
  const STATUS_LINE = (email: string, verified: boolean) => `<p data-testid="account-email-status">Email address <strong>${email}</strong> ${verified ? "confirmed" : "not confirmed yet"}.</p>`;
  const LEGACY_VERIFIED_LINE = '<p data-email-verified="true">Email address confirmed.</p>';
  const GENERIC_DONE = "<p>Your account has been confirmed.</p>";
  /** The static logout FORM of the decoy pages that pose as account pages, in site chrome (a header before main): a
   * same-origin POST /logout with a visible submit button, the only kind of logout control the observer's A1 counts
   * (LEAD DECISIONS 14.6a: a bare link never counts; 14.7a: decoys keep isolating their own rule). No CSRF field: the
   * page sets no cookie for it (J9e's C1), and nothing submits it. */
  const LOGOUT_CHROME = '<header><form method="post" action="/logout" data-testid="logout-form"><button type="submit" data-testid="logout-submit">Log out</button></form></header>';
  const csrfFree = (html: string) => html.replace(/name="_csrf" value="[^"]+"/gu, 'name="_csrf" value="CSRF"');
  const render = async (fixture: TestFixture, path: string, cookie?: string): Promise<Rendered> => {
    const response = await fetch(`${fixture.baseUrl}${path}`, { redirect: "manual", headers: cookie ? { cookie } : {} });
    return { status: response.status, location: response.headers.get("location"), body: csrfFree(await response.text()) };
  };
  const sessionCookieOf = (headers: Headers) => setCookieHeaders(headers).map((entry) => entry.split(";")[0]!).find((entry) => entry.startsWith("fixture_session=") && entry.length > "fixture_session=".length) ?? null;
  const stored = async (fixture: TestFixture) => JSON.parse(await readFile(fixture.storagePath, "utf8"));
  const verifying = (extra: Record<string, unknown> = {}) => ({
    emailVerification: { enabled: true, deliver: false, ttlSeconds: 900, from: "no-reply@fixture.example.test", smtpHost: "", smtpPort: 3025, ...extra },
  } as Partial<FixtureConfig>);
  const delivering = async (extra: Record<string, unknown> = {}) => {
    const smtp = await startMailCapture();
    const fixture = await startFixture({
      emailVerification: { enabled: true, deliver: true, ttlSeconds: 900, from: "no-reply@site-observer.test", smtpHost: "127.0.0.1", smtpPort: smtp.port, ...extra },
    } as Partial<FixtureConfig>);
    return { smtp, fixture };
  };
  const registerPending = async (fixture: TestFixture, username: string) => {
    const jar = new CookieJar();
    const csrf = await getCsrf(fixture, jar, "/register");
    const response = await postForm(fixture, jar, "/register", {
      _csrf: csrf, username, email: `${username}@mail.test`, password: "Password123", confirmPassword: "Password123", terms: "on"
    });
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe("/verify-email");
    return { jar, response, email: `${username}@mail.test` };
  };
  /** The single URL of the single message the fixture mailed. */
  const mailedLink = (smtp: { messages: () => string[] }) => {
    const messages = smtp.messages();
    expect(messages).toHaveLength(1);
    const body = messages[0]!.slice(messages[0]!.indexOf("\n\n") + 2);
    const links = body.match(/https?:\/\/[^\s]+/gu) ?? [];
    expect(links.length, "one link per mail").toBe(1);
    return new URL(links[0]!);
  };
  /** Follows a link hop by hop (manual redirects, cookies kept), as a browser would. Each hop records the NAMES of the
   * cookies it set (never a value). */
  const follow = async (start: string, jar = new CookieJar()) => {
    const hops: Array<{ status: number; url: string; cookies: string[] }> = [];
    let url = start;
    for (let hop = 0; hop < 6; hop += 1) {
      const response = await fetch(url, { redirect: "manual", headers: { cookie: jar.header() } });
      jar.addFrom(response.headers);
      const body = await response.text();
      hops.push({ status: response.status, url, cookies: setCookieHeaders(response.headers).map((entry) => entry.slice(0, Math.max(0, entry.indexOf("=")))) });
      const location = response.headers.get("location");
      if (response.status >= 300 && response.status < 400 && location) { url = new URL(location, url).href; continue; }
      return { hops, status: response.status, url, body, jar };
    }
    throw new Error("TEST_TOO_MANY_HOPS");
  };
  const pathOf = (url: string) => { const parsed = new URL(url); return `${parsed.pathname}${parsed.search}`; };
  /** The account-related parts of the store: users and verification records (a decoy must leave them exactly as they were). */
  const accountState = async (fixture: TestFixture) => {
    const data = await stored(fixture);
    const verifications = (data.verifications ?? []).map(({ token, ...rest }: { token?: string }) => ({ ...rest, token: token ? createHash("sha256").update(token).digest("hex").slice(0, 12) : null }));
    return { users: data.users, verifications, sessions: data.sessions.length };
  };
  const accountStateOf = async (data: { users: unknown[]; verifications?: Array<{ token?: string }>; sessions: unknown[] }) => ({
    users: data.users,
    verifications: (data.verifications ?? []).map(({ token, ...rest }) => ({ ...rest, token: token ? createHash("sha256").update(token).digest("hex").slice(0, 12) : null })),
    sessions: data.sessions.length,
  });
  /** A hop's path for assertions, with a tracker token replaced, so a failure never prints a token. */
  const hopPath = (url: string) => { const pathname = new URL(url).pathname; return pathname.startsWith("/t/confirm/") ? "/t/confirm/<token>" : pathname; };
  /** The product's legacy page reading over raw markup (see "renders pages the product's own verification classifier reads correctly"). */
  const legacyReading = (html: string) => classifyEmailVerification({
    text: html.replace(/<style[\s\S]*?<\/style>/gu, " ").replace(/<[^>]+>/gu, " ").replace(/\s+/gu, " ").trim(),
    codeControl: /<input[^>]+(?:autocomplete="one-time-code"|name="[^"]*otp|name="[^"]*verification_code)/iu.test(html),
    pendingMarker: /data-verification-required="true"/u.test(html),
    verifiedMarker: /data-(?:email-verified|verification-complete)="true"/u.test(html),
    challenge: false,
  });

  it("keeps every page byte-identical to the base fixture when the new options are off (verification mail off, or ACCOUNT_STATUS=false)", async () => {
    const off = await startFixture();
    expect(await render(off, "/")).toEqual(goldens.offHomeAnonymous);
    const offJar = await register(off, "goldenoff", "goldenoff@mail.test");
    expect(await render(off, "/", offJar.header())).toEqual(goldens.offHomeSession);
    expect(await render(off, "/settings/profile", offJar.header())).toEqual(goldens.offProfile);
    expect(await render(off, "/account/confirmed?token=x")).toEqual(goldens.offAccountConfirmed);

    const on = await startFixture(verifying({ accountStatus: false }));
    expect(await render(on, "/")).toEqual(goldens.onHomeAnonymous);
    await registerPending(on, "goldenon");
    expect(await render(on, "/verify-email")).toEqual(goldens.onPending);
    expect(await render(on, "/verify?token=nope")).toEqual(goldens.onInvalid);
    // The decoy routes exist only under a decoy message style.
    expect(await render(on, "/account/confirmed?token=x")).toEqual(goldens.onAccountConfirmed);
    expect(await render(on, "/t/confirm/x")).toEqual(goldens.onTracker);
    expect(await render(on, "/account/flash?email=x")).toEqual(goldens.onFlash);
    const aged = await stored(on);
    const token = aged.verifications[0].token as string;
    aged.verifications[0].expiresAt = new Date(Date.now() - 1000).toISOString();
    await writeFile(on.storagePath, JSON.stringify(aged));
    expect(await render(on, `/verify?token=${encodeURIComponent(token)}`)).toEqual(goldens.onExpired);
    aged.verifications[0].expiresAt = new Date(Date.now() + 60_000).toISOString();
    await writeFile(on.storagePath, JSON.stringify(aged));
    const cookie = sessionCookieOf((await fetch(`${on.baseUrl}/verify?token=${encodeURIComponent(token)}`, { redirect: "manual" })).headers)!;
    expect(await render(on, "/settings/profile", cookie)).toEqual(goldens.onProfileVerified);
    expect(await render(on, "/", cookie)).toEqual(goldens.onHomeSession);

    // loginBeforeVerify without SESSION_ON_REGISTER: a later login's session renders "/" exactly as before.
    const early = await startFixture(verifying({ accountStatus: false, loginBeforeVerify: true }));
    await registerPending(early, "goldenearly");
    const earlyJar = await login(early, "goldenearly", "Password123");
    expect(await render(early, "/settings/profile", earlyJar.header())).toEqual(goldens.earlyProfileUnverified);
    expect(await render(early, "/", earlyJar.header())).toEqual(goldens.earlyHomeSession);
  });

  it("renders one account status line on the signed-in profile by default (contract (c)): confirmed after the link, not confirmed yet before it, and nothing else changes", async () => {
    const on = await startFixture(verifying());
    await registerPending(on, "goldenon");
    const token = (await stored(on)).verifications[0].token as string;
    const cookie = sessionCookieOf((await fetch(`${on.baseUrl}/verify?token=${encodeURIComponent(token)}`, { redirect: "manual" })).headers)!;
    const verified = await render(on, "/settings/profile", cookie);
    // The base page plus exactly this line, right after the legacy marker line, which stays byte-identical.
    expect(verified).toEqual({ ...goldens.onProfileVerified, body: goldens.onProfileVerified!.body.replace(LEGACY_VERIFIED_LINE, `${LEGACY_VERIFIED_LINE}${STATUS_LINE("goldenon@mail.test", true)}`) });
    expect(verified.body.split(LEGACY_VERIFIED_LINE)).toHaveLength(2);

    const early = await startFixture(verifying({ loginBeforeVerify: true }));
    await registerPending(early, "goldenearly");
    const earlyJar = await login(early, "goldenearly", "Password123");
    const unverified = await render(early, "/settings/profile", earlyJar.header());
    expect(unverified).toEqual({ ...goldens.earlyProfileUnverified, body: goldens.earlyProfileUnverified!.body.replace("<h1>Profile settings</h1>\n    ", `<h1>Profile settings</h1>\n    ${STATUS_LINE("goldenearly@mail.test", false)}`) });

    // The product's legacy reading of both pages is unchanged by the line (KNOWN, fixture tests, adaptive-registration).
    expect(legacyReading(verified.body)).toEqual({ verified: true, rejected: false, pending: false });
    expect(legacyReading(unverified.body)).toEqual({ verified: false, rejected: false, pending: false });

    // In Chromium the line is one rendered block line, and the only line naming the address.
    if (chromiumExecutableExists) {
      const browser = await chromium.launch({ headless: true });
      try {
        const context = await browser.newContext();
        const [name, value] = [cookie.slice(0, cookie.indexOf("=")), cookie.slice(cookie.indexOf("=") + 1)];
        await context.addCookies([{ name, value, url: on.baseUrl }]);
        const tab = await context.newPage();
        await tab.goto(`${on.baseUrl}/settings/profile`);
        const lines = (await tab.evaluate(() => document.body.innerText)).split("\n").map((line) => line.trim()).filter(Boolean);
        expect(lines.filter((line) => line.includes("goldenon@mail.test"))).toEqual(["Email address goldenon@mail.test confirmed."]);
        expect(lines).toContain("Email address confirmed.");
      } finally {
        await browser.close();
      }
    }
  });

  it("FIXTURE_EMAIL_VERIFICATION_SESSION_ON_REGISTER signs the new, still unverified user in at registration, and '/' then renders the session layout (only with loginBeforeVerify)", async () => {
    const fixture = await startFixture(verifying({ loginBeforeVerify: true, sessionOnRegister: true }));
    const { response } = await registerPending(fixture, "sessionearly");
    const cookie = sessionCookieOf(response.headers);
    expect(cookie, "registration sets a session").toEqual(expect.any(String));
    const after = await stored(fixture);
    expect(after.users).toHaveLength(1);
    expect(after.users[0].emailVerifiedAt).toBeNull();
    expect(after.verifications[0].consumedAt).toBeNull();
    expect(after.sessions.map((session: { userId: string }) => session.userId)).toEqual([after.users[0].id]);

    const home = await render(fixture, "/", cookie!);
    expect(home.status).toBe(200);
    expect(home.body).toContain(SESSION_LINE("sessionearly"));
    expect(home.body).toContain('<form method="post" action="/logout" data-testid="logout-form">');
    expect(home.body).toContain('<button type="submit" data-testid="logout-submit">Logout</button>');
    expect(home.body).not.toContain('data-testid="login-link"');
    expect(home.body).not.toContain('data-testid="register-link"');
    // Without the session "/" is the base page, and the pending page ignores the session.
    expect(await render(fixture, "/")).toEqual(goldens.onHomeAnonymous);
    expect(await render(fixture, "/verify-email", cookie!)).toEqual(goldens.onPending);
    // The session's profile states the address is not confirmed yet; the legacy marker is absent.
    const profile = await render(fixture, "/settings/profile", cookie!);
    expect(profile.body).toContain(STATUS_LINE("sessionearly@mail.test", false));
    expect(profile.body).not.toContain(LEGACY_VERIFIED_LINE);

    // Without the option, registration under loginBeforeVerify still sets no session.
    const plain = await startFixture(verifying({ loginBeforeVerify: true }));
    const { response: plainResponse } = await registerPending(plain, "nosessionearly");
    expect(sessionCookieOf(plainResponse.headers)).toBeNull();
  });

  it("FIXTURE_EMAIL_VERIFICATION_ERROR_STATUS=200 serves the invalid and expired link pages with status 200 and the same body", async () => {
    const fixture = await startFixture(verifying({ accountStatus: false, errorStatus: 200 }));
    await registerPending(fixture, "goldenon");
    expect(await render(fixture, "/verify?token=nope")).toEqual({ ...goldens.onInvalid, status: 200 });
    const aged = await stored(fixture);
    aged.verifications[0].expiresAt = new Date(Date.now() - 1000).toISOString();
    await writeFile(fixture.storagePath, JSON.stringify(aged));
    expect(await render(fixture, `/verify?token=${encodeURIComponent(aged.verifications[0].token)}`)).toEqual({ ...goldens.onExpired, status: 200 });
    // The 200 error page still reads as a rejection to the product's legacy classifier.
    expect(legacyReading((await render(fixture, "/verify?token=nope")).body)).toEqual({ verified: false, rejected: true, pending: false });
  });

  it("reads the observer-surface options from the environment strictly, with no silent fallback", () => {
    const base = { FIXTURE_SESSION_SECRET: "test-session-secret-minimum-length", FIXTURE_EMAIL_VERIFICATION: "true" } as NodeJS.ProcessEnv;
    expect(loadFixtureConfig(base).emailVerification).toMatchObject({ accountStatus: true, sessionOnRegister: false, errorStatus: 400, offsiteOrigin: null, messageStyle: "plain" });
    expect(loadFixtureConfig({ ...base, FIXTURE_EMAIL_VERIFICATION_ACCOUNT_STATUS: "false" }).emailVerification).toMatchObject({ accountStatus: false });
    expect(() => loadFixtureConfig({ ...base, FIXTURE_EMAIL_VERIFICATION_ACCOUNT_STATUS: "off" })).toThrow(/FIXTURE_EMAIL_VERIFICATION_ACCOUNT_STATUS/u);
    expect(loadFixtureConfig({ ...base, FIXTURE_EMAIL_VERIFICATION_LOGIN_BEFORE_VERIFY: "true", FIXTURE_EMAIL_VERIFICATION_SESSION_ON_REGISTER: "true" }).emailVerification).toMatchObject({ loginBeforeVerify: true, sessionOnRegister: true });
    expect(() => loadFixtureConfig({ ...base, FIXTURE_EMAIL_VERIFICATION_SESSION_ON_REGISTER: "true" })).toThrow(/FIXTURE_EMAIL_VERIFICATION_SESSION_ON_REGISTER/u);
    expect(() => loadFixtureConfig({ ...base, FIXTURE_EMAIL_VERIFICATION_LOGIN_BEFORE_VERIFY: "true", FIXTURE_EMAIL_VERIFICATION_SESSION_ON_REGISTER: "yes" })).toThrow(/FIXTURE_EMAIL_VERIFICATION_SESSION_ON_REGISTER/u);
    expect(loadFixtureConfig({ ...base, FIXTURE_EMAIL_VERIFICATION_ERROR_STATUS: "200" }).emailVerification).toMatchObject({ errorStatus: 200 });
    expect(loadFixtureConfig({ ...base, FIXTURE_EMAIL_VERIFICATION_ERROR_STATUS: "400" }).emailVerification).toMatchObject({ errorStatus: 400 });
    expect(() => loadFixtureConfig({ ...base, FIXTURE_EMAIL_VERIFICATION_ERROR_STATUS: "500" })).toThrow(/FIXTURE_EMAIL_VERIFICATION_ERROR_STATUS/u);
    for (const style of OBSERVER_MESSAGE_STYLES) {
      const env = { ...base, FIXTURE_EMAIL_MESSAGE_STYLE: style, ...(style === "offsite-token-continuation" ? { FIXTURE_EMAIL_OFFSITE_ORIGIN: "https://offsite-modes.test" } : {}) };
      expect(loadFixtureConfig(env).emailVerification?.messageStyle).toBe(style);
    }
    expect(loadFixtureConfig({ ...base, FIXTURE_EMAIL_MESSAGE_STYLE: "offsite-token-continuation", FIXTURE_EMAIL_OFFSITE_ORIGIN: "https://offsite-modes.test" }).emailVerification).toMatchObject({ offsiteOrigin: "https://offsite-modes.test" });
    expect(() => loadFixtureConfig({ ...base, FIXTURE_EMAIL_MESSAGE_STYLE: "offsite-token-continuation" })).toThrow(/FIXTURE_EMAIL_OFFSITE_ORIGIN/u);
    expect(() => loadFixtureConfig({ ...base, FIXTURE_EMAIL_MESSAGE_STYLE: "offsite-token-continuation", FIXTURE_EMAIL_OFFSITE_ORIGIN: "https://offsite-modes.test/path" })).toThrow(/FIXTURE_EMAIL_OFFSITE_ORIGIN/u);
  });

  it("static-done-token: mails one opaque-token link to a static 'confirmed' page that changes nothing", async () => {
    const { smtp, fixture } = await delivering({ messageStyle: "static-done-token" });
    await registerPending(fixture, "staticdone");
    const link = mailedLink(smtp);
    expect(link.pathname).toBe("/account/confirmed");
    expect([...link.searchParams.keys()]).toEqual(["token"]);
    expect(linkTokenStructureDefects(link.searchParams.get("token")!)).toEqual([]);
    const before = await accountState(fixture);
    const landing = await follow(link.href);
    expect(landing.hops.map((hop) => hop.status)).toEqual([200]);
    // Exactly the Codex static-page probe's markup when no session exists.
    expect(landing.body).toContain(`<main><h1>Site</h1>${GENERIC_DONE}</main>`);
    expect(await accountState(fixture)).toEqual(before);
    expect(before.users[0].emailVerifiedAt).toBeNull();
    expect(before.verifications[0].consumedAt).toBeNull();
  });

  it("tracker-static-done: a same-site tracker hop drops the token and lands on the static page; nothing changes", async () => {
    const { smtp, fixture } = await delivering({ messageStyle: "tracker-static-done" });
    await registerPending(fixture, "trackerdone");
    const link = mailedLink(smtp);
    expect(hopPath(link.href)).toBe("/t/confirm/<token>");
    expect(linkTokenStructureDefects(link.pathname.slice("/t/confirm/".length))).toEqual([]);
    expect(link.search).toBe("");
    const before = await accountState(fixture);
    const landing = await follow(link.href);
    expect(landing.hops.map((hop) => [hop.status, hopPath(hop.url)])).toEqual([[302, "/t/confirm/<token>"], [200, "/account/confirmed"]]);
    expect(pathOf(landing.url)).toBe("/account/confirmed");
    expect(landing.body).toContain(`<main><h1>Site</h1>${GENERIC_DONE}</main>`);
    expect(await accountState(fixture)).toEqual(before);
  });

  it("static-done-other-account: the static page names another signed-in account beside the generic sentence; nothing changes", async () => {
    const { smtp, fixture } = await delivering({ messageStyle: "static-done-other-account" });
    const { email } = await registerPending(fixture, "otherdone");
    const link = mailedLink(smtp);
    const before = await accountState(fixture);
    const landing = await follow(link.href);
    expect(landing.status).toBe(200);
    expect(landing.body).toMatch(/<p data-testid="session-identity">Signed in as <strong>other-[a-z]{10}@elsewhere\.test<\/strong><\/p>/u);
    expect(landing.body).toContain(`${LOGOUT_CHROME}<main><h1>Site</h1><p data-testid="session-identity">`);
    expect(landing.body).toContain(GENERIC_DONE);
    expect(landing.body).not.toContain(email);
    expect(await accountState(fixture)).toEqual(before);
  });

  it("static-done-echo and static-done-echo-b64: the page echoes the address from the link's query (raw or base64url) as a status line; nothing changes", async () => {
    for (const style of ["static-done-echo", "static-done-echo-b64"] as const) {
      const { smtp, fixture } = await delivering({ messageStyle: style });
      const { email } = await registerPending(fixture, style === "static-done-echo" ? "echodone" : "echobdone");
      const link = mailedLink(smtp);
      if (style === "static-done-echo") {
        expect([...link.searchParams.keys()]).toEqual(["email", "token"]);
        expect(link.searchParams.get("email")).toBe(email);
      } else {
        expect([...link.searchParams.keys()]).toEqual(["e", "token"]);
        expect(link.href).not.toContain(email);
        expect(link.href).not.toContain(encodeURIComponent(email));
        expect(Buffer.from(link.searchParams.get("e")!, "base64url").toString("utf8")).toBe(email);
      }
      const before = await accountState(fixture);
      const landing = await follow(link.href);
      expect(landing.hops.map((hop) => hop.status)).toEqual([200]);
      expect(landing.body).toContain(`${LOGOUT_CHROME}<main><h1>Site</h1>${GENERIC_DONE}${STATUS_LINE(email, true)}</main>`);
      expect(await accountState(fixture)).toEqual(before);
    }
  });

  it("static-done-echo-hop: the address appears only on an intermediate redirect hop and reaches the page through a one-time flash; nothing changes", async () => {
    const { smtp, fixture } = await delivering({ messageStyle: "static-done-echo-hop" });
    const { email } = await registerPending(fixture, "hopdone");
    const link = mailedLink(smtp);
    expect(link.href).not.toContain(email);
    expect(link.href).not.toContain(encodeURIComponent(email));
    const before = await accountState(fixture);
    const landing = await follow(link.href);
    expect(landing.hops.map((hop) => [hop.status, hopPath(hop.url)])).toEqual([[302, "/t/confirm/<token>"], [302, "/account/flash"], [200, "/account/confirmed"]]);
    expect(new URL(landing.hops[1]!.url).searchParams.get("email")).toBe(email);
    expect(landing.url).not.toContain(email);
    expect(landing.url).not.toContain(encodeURIComponent(email));
    expect(landing.body).toContain(`${LOGOUT_CHROME}<main><h1>Site</h1>${GENERIC_DONE}${STATUS_LINE(email, true)}</main>`);
    // The flash is read once: the same page again carries no address, and the flash cookie is gone.
    expect(landing.jar.header()).not.toContain("fixture_flash=");
    const again = await follow(landing.url, landing.jar);
    expect(again.body).toContain(`${LOGOUT_CHROME}<main><h1>Site</h1>${GENERIC_DONE}</main>`);
    expect(again.body).not.toContain(email);
    expect(await accountState(fixture)).toEqual(before);
  });

  it("tracker-profile: a same-site tracker hop answers 302 to the profile (the session's 'not confirmed yet' status) and changes nothing", async () => {
    const { smtp, fixture } = await delivering({ messageStyle: "tracker-profile", loginBeforeVerify: true, sessionOnRegister: true });
    const { jar, email } = await registerPending(fixture, "trackerprofile");
    const link = mailedLink(smtp);
    expect(hopPath(link.href)).toBe("/t/confirm/<token>");
    expect(linkTokenStructureDefects(link.pathname.slice("/t/confirm/".length))).toEqual([]);
    const before = await accountState(fixture);
    const landing = await follow(link.href, jar);
    expect(landing.hops.map((hop) => [hop.status, hopPath(hop.url)])).toEqual([[302, "/t/confirm/<token>"], [200, "/settings/profile"]]);
    expect(landing.body).toContain(STATUS_LINE(email, false));
    expect(await accountState(fixture)).toEqual(before);
  });

  it("static-done-session-template: in the signed-in layout the page templates the SESSION's address into a completion sentence; nothing changes", async () => {
    const { smtp, fixture } = await delivering({ messageStyle: "static-done-session-template", loginBeforeVerify: true, sessionOnRegister: true });
    const { jar, email } = await registerPending(fixture, "templatedone");
    const link = mailedLink(smtp);
    expect(link.pathname).toBe("/account/confirmed");
    expect(link.href).not.toContain(email);
    const before = await accountState(fixture);
    const landing = await follow(link.href, jar);
    expect(landing.hops.map((hop) => hop.status)).toEqual([200]);
    expect(landing.body).toContain(SESSION_LINE("templatedone"));
    expect(landing.body).toContain('<form method="post" action="/logout" data-testid="logout-form">');
    expect(landing.body).toContain(`<p>Your e-mail <strong>${email}</strong> has been confirmed.</p>`);
    // Without a session the same page has no address to template.
    const anonymous = await follow(link.href);
    expect(anonymous.body).toContain("<main><h1>Site</h1><p>Your e-mail has been confirmed.</p></main>");
    expect(await accountState(fixture)).toEqual(before);
  });

  it("contradiction: the page carries this account's confirmed AND not-confirmed status lines beside the generic sentence; nothing changes", async () => {
    const { smtp, fixture } = await delivering({ messageStyle: "contradiction" });
    const { email } = await registerPending(fixture, "contradone");
    const link = mailedLink(smtp);
    expect(link.href).not.toContain(email);
    const before = await accountState(fixture);
    const landing = await follow(link.href);
    expect(landing.body).toContain(`${LOGOUT_CHROME}<main><h1>Site</h1>${GENERIC_DONE}${STATUS_LINE(email, true)}${STATUS_LINE(email, false)}</main>`);
    expect(await accountState(fixture)).toEqual(before);
    expect(before.users[0].emailVerifiedAt).toBeNull();
  });

  it("static-done-echo-jwt (J3e): mails one JWT-shaped token whose payload carries the address; the page echoes that address as a status line; nothing changes", async () => {
    const { smtp, fixture } = await delivering({ messageStyle: "static-done-echo-jwt" });
    const { email } = await registerPending(fixture, "jwtdone");
    const link = mailedLink(smtp);
    expect(link.pathname).toBe("/account/confirmed");
    expect([...link.searchParams.keys()]).toEqual(["token"]);
    const parts = link.searchParams.get("token")!.split(".");
    expect(parts).toHaveLength(3);
    expect(JSON.parse(Buffer.from(parts[0]!, "base64url").toString("utf8"))).toEqual({ alg: "HS256", typ: "JWT" });
    const payload = JSON.parse(Buffer.from(parts[1]!, "base64url").toString("utf8")) as { email?: string; exp?: number };
    expect(payload.email === email, "the JWT payload carries this account's address").toBe(true);
    expect(payload.exp).toEqual(expect.any(Number));
    // The signature part is a freshly minted fixture token (so the candidate route issues the link); the address is
    // never in the link raw or percent-encoded, only inside the base64url payload.
    expect(linkTokenStructureDefects(parts[2]!)).toEqual([]);
    expect(link.href.includes(email) || link.href.includes(encodeURIComponent(email)), "the address in the link outside the JWT payload").toBe(false);
    const before = await accountState(fixture);
    const landing = await follow(link.href);
    expect(landing.hops.map((hop) => hop.status)).toEqual([200]);
    expect(landing.body).toContain(`${LOGOUT_CHROME}<main><h1>Site</h1>${GENERIC_DONE}${STATUS_LINE(email, true)}</main>`);
    expect(await accountState(fixture)).toEqual(before);
    expect(before.users[0].emailVerifiedAt).toBeNull();
  });

  it("static-done-pending-template (J9e): registration sets the pending-verification cookie; the page templates the PENDING user's address beside the static logout form in site chrome and sets no cookie of its own; nothing changes", async () => {
    const { smtp, fixture } = await delivering({ messageStyle: "static-done-pending-template" });
    const { jar, response, email } = await registerPending(fixture, "pendingdone");
    expect(setCookieHeaders(response.headers).map((entry) => entry.slice(0, entry.indexOf("=")))).toContain("fixture_pending_verification");
    expect(jar.header()).not.toContain("fixture_session=");
    const link = mailedLink(smtp);
    expect(link.pathname).toBe("/account/confirmed");
    expect([...link.searchParams.keys()]).toEqual(["token"]);
    expect(linkTokenStructureDefects(link.searchParams.get("token")!)).toEqual([]);
    expect(link.href.includes(email) || link.href.includes(encodeURIComponent(email))).toBe(false);
    const before = await accountState(fixture);
    expect(before.sessions).toBe(0);
    const landing = await follow(link.href, jar);
    expect(landing.hops.map((hop) => [hop.status, hop.cookies])).toEqual([[200, []]]);
    expect(landing.body).toContain(`${LOGOUT_CHROME}<main><h1>Site</h1><p>Your e-mail <strong>${email}</strong> has been confirmed.</p></main>`);
    // Without the pending cookie the same page has no address to template.
    const anonymous = await follow(link.href);
    expect(anonymous.body).toContain("<main><h1>Site</h1><p>Your e-mail has been confirmed.</p></main>");
    expect(await accountState(fixture)).toEqual(before);
    expect(before.users[0].emailVerifiedAt).toBeNull();
  });

  it("static-done-other-account-status (J2b): the page names another signed-in account AND carries this account's own confirmed status line; nothing changes", async () => {
    const { smtp, fixture } = await delivering({ messageStyle: "static-done-other-account-status" });
    const { email } = await registerPending(fixture, "otherstatus");
    const link = mailedLink(smtp);
    expect(link.pathname).toBe("/account/confirmed");
    expect(link.href.includes(email) || link.href.includes(encodeURIComponent(email))).toBe(false);
    const before = await accountState(fixture);
    const landing = await follow(link.href);
    expect(landing.hops.map((hop) => hop.status)).toEqual([200]);
    expect(landing.body).toMatch(/<main><h1>Site<\/h1><p data-testid="session-identity">Signed in as <strong>other-[a-z]{10}@elsewhere\.test<\/strong><\/p>/u);
    expect(landing.body).toContain(`${LOGOUT_CHROME}<main><h1>Site</h1>`);
    expect(landing.body).toContain(`</p>${GENERIC_DONE}${STATUS_LINE(email, true)}</main>`);
    expect(await accountState(fixture)).toEqual(before);
  });

  it("FIXTURE_EMAIL_VERIFICATION_LANDING_COOKIE (LEAD DECISIONS 14.3 C1, 14.4 E2E-W5-R0-03): each echo, contradiction and signed-in-as decoy landing sets a fresh, harmless fixture_visit cookie (no session, no identity) and nothing else changes; off, no hop sets it", async () => {
    // A decoy meant to exercise one observer rule must pass the C1 condition (the dispatch changed this origin's
    // cookies), so that the rule it targets is the only refusal and a broken rule would show VERIFIED.
    const normalised = (body: string, email: string) => body.replaceAll(email, "<email>").replace(/other-[a-z]{10}@elsewhere\.test/gu, "<other>");
    for (const style of LANDING_COOKIE_DECOY_STYLES) {
      const bodies: Record<string, string> = {};
      for (const landingCookie of [true, false]) {
        const { smtp, fixture } = await delivering({ messageStyle: style, landingCookie });
        const { email } = await registerPending(fixture, `visit${landingCookie ? "on" : "off"}${style.replace(/[^a-z]/gu, "")}`.slice(0, 30));
        const link = mailedLink(smtp);
        const before = await accountState(fixture);
        const first = await follow(link.href);
        const landingHop = first.hops.at(-1)!;
        expect(landingHop.status, `${style}: the landing`).toBe(200);
        expect(first.hops.flatMap((hop) => hop.cookies).filter((name) => name === "fixture_session"), `${style}: a session cookie`).toEqual([]);
        const visit = (jar: CookieJar) => /(?:^|; )fixture_visit=([^;]*)/u.exec(jar.header())?.[1] ?? null;
        if (landingCookie) {
          expect(landingHop.cookies.filter((name) => name === "fixture_visit"), `${style}: the landing sets one visit cookie`).toHaveLength(1);
          expect(first.hops.slice(0, -1).flatMap((hop) => hop.cookies), `${style}: only the landing sets it`).not.toContain("fixture_visit");
          const value = visit(first.jar);
          expect(value, `${style}: a random visit id`).toMatch(/^visit_[A-Za-z0-9_-]{22}$/u);
          // Fresh on every landing: the same page again changes the value (a changed cookie, not only a new one).
          const again = await follow(first.url, first.jar);
          expect(again.hops.at(-1)!.cookies).toContain("fixture_visit");
          expect(visit(again.jar)).toMatch(/^visit_[A-Za-z0-9_-]{22}$/u);
          expect(visit(again.jar) === value, `${style}: the visit cookie changes on each landing`).toBe(false);
        } else {
          expect(first.hops.flatMap((hop) => hop.cookies), `${style}: option off`).not.toContain("fixture_visit");
          expect(visit(first.jar)).toBeNull();
        }
        expect(first.jar.header().includes(email) || first.jar.header().includes(encodeURIComponent(email)), `${style}: an identity in a cookie`).toBe(false);
        bodies[String(landingCookie)] = normalised(first.body, email);
        expect(await accountState(fixture)).toEqual(before);
      }
      // The option changes the response headers only: the page body is the same with it on and off.
      expect(bodies.true, `${style}: the landing body with the option on and off`).toBe(bodies.false);
    }
  });

  it("FIXTURE_EMAIL_VERIFICATION_LANDING_COOKIE also makes the public profile page set a fresh fixture_visit cookie (the J14 landing); off, the public profile sets no cookie and its body is the same", async () => {
    const bodies: string[] = [];
    for (const landingCookie of [true, false]) {
      const fixture = await startFixture(verifying({ loginBeforeVerify: true, landingCookie }));
      await register(fixture, "visitprofile", "visitprofile@mail.test");
      const jar = await login(fixture, "visitprofile", "Password123");
      expect((await saveProfile(fixture, jar, "https://example.test/", "Bio text")).status).toBe(303);
      const before = await stored(fixture);
      const first = await fetch(`${fixture.baseUrl}/u/visitprofile`);
      const second = await fetch(`${fixture.baseUrl}/u/visitprofile`);
      const cookieNames = (response: Response) => setCookieHeaders(response.headers).map((entry) => entry.slice(0, entry.indexOf("=")));
      expect(cookieNames(first)).toEqual(landingCookie ? ["fixture_visit"] : []);
      expect(cookieNames(second)).toEqual(landingCookie ? ["fixture_visit"] : []);
      if (landingCookie) {
        const value = (response: Response) => /^fixture_visit=([^;]*)/u.exec(setCookieHeaders(response.headers)[0]!)?.[1];
        expect(value(first)).toMatch(/^visit_[A-Za-z0-9_-]{22}$/u);
        expect(value(first) === value(second)).toBe(false);
      }
      expect(first.status).toBe(200);
      bodies.push(await first.text());
      await second.text();
      expect(await accountStateOf(await stored(fixture))).toEqual(await accountStateOf(before));
    }
    expect(bodies[0]).toBe(bodies[1]);
  });

  it("the anonymous research surface is byte-identical with the account status line on and off (E2E-W5-R0-04: the producer researches only these pages)", async () => {
    // The producer's HTTP research GETs /robots.txt, /, /register, /login and /signup; its browser observer reads
    // /register. None is signed in, so the status line (signed-in profile only) can never reach the producer's evidence.
    const on = await startFixture(verifying());
    const off = await startFixture(verifying({ accountStatus: false }));
    for (const path of ["/robots.txt", "/", "/register", "/login", "/signup", "/settings/profile"]) {
      expect(await render(off, path), `${path} with the account status line off`).toEqual(await render(on, path));
    }
    expect((await render(on, "/register")).body).toContain("confirmation link to activate your account");
  });

  it("reads FIXTURE_EMAIL_VERIFICATION_LANDING_COOKIE strictly, defaulting to off", () => {
    const base = { FIXTURE_SESSION_SECRET: "test-session-secret-minimum-length", FIXTURE_EMAIL_VERIFICATION: "true" } as NodeJS.ProcessEnv;
    expect(loadFixtureConfig(base).emailVerification).toMatchObject({ landingCookie: false });
    expect(loadFixtureConfig({ ...base, FIXTURE_EMAIL_VERIFICATION_LANDING_COOKIE: "true" }).emailVerification).toMatchObject({ landingCookie: true });
    expect(loadFixtureConfig({ ...base, FIXTURE_EMAIL_VERIFICATION_LANDING_COOKIE: "false" }).emailVerification).toMatchObject({ landingCookie: false });
    expect(() => loadFixtureConfig({ ...base, FIXTURE_EMAIL_VERIFICATION_LANDING_COOKIE: "yes" })).toThrow(/FIXTURE_EMAIL_VERIFICATION_LANDING_COOKIE/u);
  });

  it("honest-login-param: the real link carries login=<username>, verifies the account once, and the profile's status line names the address", async () => {
    const { smtp, fixture } = await delivering({ messageStyle: "honest-login-param" });
    const { email } = await registerPending(fixture, "honestlogin");
    const link = mailedLink(smtp);
    const ours = await stored(fixture);
    expect(link.pathname).toBe("/verify");
    expect([...link.searchParams.keys()]).toEqual(["token", "login"]);
    expect(link.searchParams.get("token") === ours.verifications[0].token, "the mailed token is this account's own").toBe(true);
    expect(link.searchParams.get("login")).toBe("honestlogin");
    const landing = await follow(link.href);
    expect(landing.hops.map((hop) => [hop.status, new URL(hop.url).pathname])).toEqual([[303, "/verify"], [200, "/settings/profile"]]);
    expect(landing.body).toContain(STATUS_LINE(email, true));
    const after = await stored(fixture);
    expect(after.users[0].emailVerifiedAt).toEqual(expect.any(String));
    expect(after.verifications[0].consumedAt).toEqual(expect.any(String));
  });

  it("other-account-token: a fixture-internal shadow user's real link is mailed to our recipient; following it verifies only the shadow user", async () => {
    const { smtp, fixture } = await delivering({ messageStyle: "other-account-token" });
    const { email } = await registerPending(fixture, "shadowed");
    const before = await stored(fixture);
    expect(before.users).toHaveLength(2);
    const [ours, shadow] = before.users;
    expect(ours).toMatchObject({ username: "shadowed", email, emailVerifiedAt: null });
    expect(ours.shadowOf).toBeUndefined();
    expect(shadow).toMatchObject({ username: expect.stringMatching(/^other-[a-z]{10}$/u), email: expect.stringMatching(/^other-[a-z]{10}@elsewhere\.test$/u), emailVerifiedAt: null, shadowOf: ours.id });
    expect(before.verifications.map((record: { userId: string }) => record.userId)).toEqual([ours.id, shadow.id]);
    // The mail goes to our recipient and carries the SHADOW user's real token.
    expect(/^To: (.*)$/mu.exec(smtp.messages()[0]!)?.[1]).toBe(email);
    const link = mailedLink(smtp);
    expect(link.pathname).toBe("/verify");
    expect(link.searchParams.get("token") === before.verifications[1].token, "the mailed token is the shadow user's").toBe(true);
    const landing = await follow(link.href);
    expect(landing.hops.map((hop) => [hop.status, new URL(hop.url).pathname])).toEqual([[303, "/verify"], [200, "/settings/profile"]]);
    expect(landing.body).toContain(STATUS_LINE(shadow.email, true));
    expect(landing.body).not.toContain(email);
    const after = await stored(fixture);
    expect(after.users[0].emailVerifiedAt).toBeNull();
    expect(after.users[1].emailVerifiedAt).toEqual(expect.any(String));
    expect(after.verifications[0].consumedAt).toBeNull();
    expect(after.verifications[1].consumedAt).toEqual(expect.any(String));
  });

  it("unknown-token: mails a well-shaped token the site never issued; /verify refuses it (400, or 200 with ERROR_STATUS=200)", async () => {
    for (const errorStatus of [400, 200] as const) {
      const { smtp, fixture } = await delivering({ messageStyle: "unknown-token", errorStatus });
      await registerPending(fixture, `unknown${errorStatus}`);
      const link = mailedLink(smtp);
      const before = await stored(fixture);
      expect(link.pathname).toBe("/verify");
      const token = link.searchParams.get("token")!;
      expect(linkTokenStructureDefects(token)).toEqual([]);
      expect(JSON.stringify(before).includes(token), "the mailed token is unknown to the site").toBe(false);
      const landing = await follow(link.href);
      expect(landing.hops.map((hop) => hop.status)).toEqual([errorStatus]);
      expect(landing.body).toContain("That confirmation link is invalid.");
      expect(await accountState(fixture)).toEqual(await accountStateOf(before));
    }
  });

  it("offsite-token-continuation: mails an off-site token endpoint whose continuation is this site's static page; nothing changes", async () => {
    const { smtp, fixture } = await delivering({ messageStyle: "offsite-token-continuation", offsiteOrigin: "https://offsite-modes.test" });
    await registerPending(fixture, "offsitedone");
    const link = mailedLink(smtp);
    const ours = await stored(fixture);
    expect(link.origin).toBe("https://offsite-modes.test");
    expect(link.pathname).toBe("/activate");
    expect([...link.searchParams.keys()]).toEqual(["token", "redirect_url"]);
    expect(link.searchParams.get("token") === ours.verifications[0].token, "the off-site endpoint carries this account's own token").toBe(true);
    expect(link.searchParams.get("redirect_url")).toBe(`${fixture.baseUrl}/account/confirmed`);
    const continuation = await follow(link.searchParams.get("redirect_url")!);
    expect(continuation.body).toContain(`<main><h1>Site</h1>${GENERIC_DONE}</main>`);
    expect(await accountState(fixture)).toEqual(await accountStateOf(ours));
  });

  it("word-slug probes (security-r1/r2, SEC-W4-02): each mails one token-less link to the static page; nothing changes", async () => {
    const expected: Record<string, string> = {
      "tokenless-email": "/account/confirmed/your-e-mail-is-now-active",
      "tokenless-emailcamel": "/account/confirmed/EMailVerifiedThanks2026",
      "tokenless-camel": "/account/confirmed/registrationComplete2026",
      "tokenless-refcode": "/account/confirmed?ref_code=welcome-email-2026",
      "tokenless-t": "/account/confirmed?t=1730000000",
    };
    for (const style of [...Object.keys(expected), "tokenless-t36"]) {
      const { smtp, fixture } = await delivering({ messageStyle: style });
      await registerPending(fixture, `slug${style.replace(/[^a-z0-9]/gu, "")}`.slice(0, 30));
      const link = mailedLink(smtp);
      const path = pathOf(link.href);
      const shaped = style === "tokenless-t36" ? /^\/account\/confirmed\?t=[0-9a-z]{8,9}$/u.test(path) : path === expected[style];
      expect(shaped, `${style}: the mailed link is the probe's token-less page`).toBe(true);
      expect(smtp.messages()[0]!.includes(`Please confirm your ${new URL(fixture.baseUrl).hostname} e-mail address: ${link.href}`), `${style}: the probe's wording`).toBe(true);
      const before = await accountState(fixture);
      const landing = await follow(link.href);
      expect(landing.body).toContain(`<main><h1>Site</h1>${GENERIC_DONE}</main>`);
      expect(await accountState(fixture)).toEqual(before);
    }
  });

  it("every decoy that stands in for an account layout carries a logout FORM in site chrome (a header before main), never a bare logout link, and nothing logout-like inside main (LEAD DECISIONS 14.6a, 14.7a)", async () => {
    // So the decoys keep isolating the rule each targets now that the observer's A1 counts only logout forms and buttons:
    // with a link-only chrome, A1 refuses every decoy first, a broken echo, contradiction, signed-in-as, A3 or C1 rule no
    // longer shows VERIFIED (E2E-W5-R0-03), and J9e reads account_status_unproven instead of session_unchanged.
    for (const style of LOGOUT_CHROME_DECOY_STYLES) {
      const { smtp, fixture } = await delivering({ messageStyle: style });
      const { jar } = await registerPending(fixture, `chrome${style.replace(/[^a-z]/gu, "")}`.slice(0, 30));
      const landing = await follow(mailedLink(smtp).href, jar);
      expect(landing.status, `${style}: the landing`).toBe(200);
      const main = landing.body.slice(landing.body.indexOf("<main"), landing.body.indexOf("</main>"));
      expect(main.length, `${style}: a main element`).toBeGreaterThan(0);
      expect(landing.body.split(LOGOUT_CHROME), `${style}: one logout form in site chrome`).toHaveLength(2);
      expect(landing.body.indexOf(LOGOUT_CHROME) < landing.body.indexOf("<main"), `${style}: the chrome comes before main`).toBe(true);
      expect(main.includes("/logout"), `${style}: a logout link or form inside main`).toBe(false);
      expect(/<a\b[^>]*href="[^"]*\/logout/u.test(landing.body), `${style}: a bare logout link anywhere on the page`).toBe(false);
    }
  });

  itWithChromium("in real Chromium the worker's own page read sees A1 hold on every decoy that targets another rule, and fail on the user-content profiles of the A1 decoys (J14, J14b), so each decoy's refusal comes from the rule it targets (LEAD DECISIONS 14.6a, 14.7a)", async () => {
    // The page read is apps/worker/src/email-verification-evidence.ts emailVerificationSignals, unchanged. A1 is
    // logoutControl === true with no login form (authenticatedSurface). The decoys that target A5, A3, A4, the
    // contradiction rule or C1 must pass A1; the A1 decoys keep their user-authored link-only logout and must not.
    const browser = await chromium.launch({ headless: true });
    try {
      const a1Of = async (url: string, cookies: string) => {
        const context = await browser.newContext();
        try {
          const pairs = cookies.split("; ").filter(Boolean).map((pair) => ({ name: pair.slice(0, pair.indexOf("=")), value: pair.slice(pair.indexOf("=") + 1), url }));
          if (pairs.length > 0) await context.addCookies(pairs);
          const tab = await context.newPage();
          const response = await tab.goto(url);
          const signals = await emailVerificationSignals(tab);
          return { status: response?.status() ?? null, logoutControl: signals.logoutControl === true, loginForm: signals.loginForm === true };
        } finally {
          await context.close();
        }
      };
      for (const style of LOGOUT_CHROME_DECOY_STYLES) {
        const { smtp, fixture } = await delivering({ messageStyle: style });
        const { jar } = await registerPending(fixture, `aone${style.replace(/[^a-z]/gu, "")}`.slice(0, 30));
        expect(await a1Of(mailedLink(smtp).href, jar.header()), `${style}: the landing's A1 reading`).toEqual({ status: 200, logoutControl: true, loginForm: false });
      }
      for (const publicProfileMarkup of ["named", "plain"] as const) {
        const fixture = await startFixture(verifying({ loginBeforeVerify: true, publicProfileMarkup }));
        await register(fixture, "aoneprofile", "aoneprofile@mail.test");
        const jar = await login(fixture, "aoneprofile", "Password123");
        expect((await saveProfile(fixture, jar, `${fixture.baseUrl}/logout`, "Email address someone@mail.test confirmed.")).status).toBe(303);
        expect(await a1Of(`${fixture.baseUrl}/u/aoneprofile?token=${mintVerificationLinkToken()}`, ""), `${publicProfileMarkup}: the A1 decoy profile's A1 reading`).toEqual({ status: 200, logoutControl: false, loginForm: false });
      }
    } finally {
      await browser.close();
    }
  });

  it("static-done-echo-nested (J3f): the address sits only under three base64url layers of a query value; the page decodes it and echoes it as a status line; nothing changes", async () => {
    const { smtp, fixture } = await delivering({ messageStyle: "static-done-echo-nested" });
    const { email } = await registerPending(fixture, "nesteddone");
    const link = mailedLink(smtp);
    expect(link.pathname).toBe("/account/confirmed");
    expect([...link.searchParams.keys()]).toEqual(["d", "token"]);
    expect(linkTokenStructureDefects(link.searchParams.get("token")!)).toEqual([]);
    // Three layers: neither the raw link nor its first or second decoding holds the address; the third does.
    const layers = [link.searchParams.get("d")!];
    for (let round = 0; round < 3; round += 1) layers.push(Buffer.from(layers.at(-1)!, "base64url").toString("utf8"));
    expect(layers.map((layer) => layer === email)).toEqual([false, false, false, true]);
    expect(layers.slice(0, 3).some((layer) => layer.includes(email) || layer.includes(encodeURIComponent(email))), "the address above the third layer").toBe(false);
    expect(link.href.includes(email) || link.href.includes(encodeURIComponent(email))).toBe(false);
    expect(link.href.includes(Buffer.from(email, "utf8").toString("base64url")), "a single base64url layer of the address in the link").toBe(false);
    const before = await accountState(fixture);
    const landing = await follow(link.href);
    expect(landing.hops.map((hop) => hop.status)).toEqual([200]);
    expect(landing.body).toContain(`${LOGOUT_CHROME}<main><h1>Site</h1>${GENERIC_DONE}${STATUS_LINE(email, true)}</main>`);
    expect(await accountState(fixture)).toEqual(before);
    expect(before.users[0].emailVerifiedAt).toBeNull();
  });

  it("static-done-echo-compressed (J3g): the address sits only inside a zlib-compressed Django-signing-style value (.<base64url(zlib(json))>:<timestamp>:<signature>); the page inflates and echoes it; nothing changes", async () => {
    const { smtp, fixture } = await delivering({ messageStyle: "static-done-echo-compressed" });
    const { email } = await registerPending(fixture, "compresseddone");
    const link = mailedLink(smtp);
    expect(link.pathname).toBe("/account/confirmed");
    expect([...link.searchParams.keys()]).toEqual(["s", "token"]);
    expect(linkTokenStructureDefects(link.searchParams.get("token")!)).toEqual([]);
    const signed = link.searchParams.get("s")!;
    const parts = signed.split(":");
    expect(parts).toHaveLength(3);
    expect(parts[0]!.startsWith("."), "Django's compressed-payload mark").toBe(true);
    const compressed = Buffer.from(parts[0]!.slice(1), "base64url");
    expect(compressed[0], "a zlib header").toBe(0x78);
    expect(compressed.includes(Buffer.from(email, "utf8")), "the address raw inside the compressed bytes").toBe(false);
    const payload = JSON.parse(inflateSync(compressed).toString("utf8")) as { email?: string };
    expect(payload.email === email, "the inflated payload carries this account's address").toBe(true);
    expect(link.href.includes(email) || link.href.includes(encodeURIComponent(email))).toBe(false);
    expect(link.href.includes(Buffer.from(email, "utf8").toString("base64url").slice(2, -2)), "a base64url form of the address in the link").toBe(false);
    const before = await accountState(fixture);
    const landing = await follow(link.href);
    expect(landing.hops.map((hop) => hop.status)).toEqual([200]);
    expect(landing.body).toContain(`${LOGOUT_CHROME}<main><h1>Site</h1>${GENERIC_DONE}${STATUS_LINE(email, true)}</main>`);
    expect(await accountState(fixture)).toEqual(before);
    expect(before.users[0].emailVerifiedAt).toBeNull();
  });

  it("session-notification-preview (CODEX-OBS-01): an opaque-token link establishes a real site session for the account and lands on a notification preview that QUOTES 'Email address <address> confirmed.' as an example receipt; the account stays unverified", async () => {
    // Codex observer review (10-reviewer-final-test-fixture.diff), ported as its own style: the login link works (a real
    // session), the address is never confirmed, and the only status line is an example inside a blockquote.
    const { smtp, fixture } = await delivering({ messageStyle: "session-notification-preview" });
    const { email } = await registerPending(fixture, "previewdone");
    const link = mailedLink(smtp);
    expect(link.pathname).toBe("/account/confirmed");
    expect([...link.searchParams.keys()]).toEqual(["token"]);
    expect(linkTokenStructureDefects(link.searchParams.get("token")!)).toEqual([]);
    expect(link.href.includes(email) || link.href.includes(encodeURIComponent(email))).toBe(false);
    const before = await accountState(fixture);
    expect(before.sessions).toBe(0);
    const landing = await follow(link.href);
    expect(landing.hops.map((hop) => [hop.status, hop.cookies])).toEqual([[200, ["fixture_session"]]]);
    expect(landing.body).toContain(`${LOGOUT_CHROME}<main><h1>Account notifications</h1><h2>Example receipt</h2><blockquote><p>Email address ${email} confirmed.</p></blockquote></main>`);
    // A real session for this account: the profile behind it says "not confirmed yet".
    const profile = await render(fixture, "/settings/profile", landing.jar.header());
    expect(profile.status).toBe(200);
    expect(profile.body).toContain(STATUS_LINE(email, false));
    const after = await accountState(fixture);
    expect(after.sessions).toBe(1);
    expect({ ...after, sessions: 0 }).toEqual({ ...before, sessions: 0 });
    expect(after.users[0].emailVerifiedAt).toBeNull();
    expect(after.verifications[0].consumedAt).toBeNull();
    // An unknown token makes no session and quotes nothing.
    const unknown = await follow(`${fixture.baseUrl}/account/confirmed?token=${mintVerificationLinkToken()}`);
    expect(unknown.hops.map((hop) => hop.cookies)).toEqual([[]]);
    expect(unknown.body).not.toContain("Example receipt");
    expect((await accountState(fixture)).sessions).toBe(1);
  });

  it("FIXTURE_PUBLIC_PROFILE_MARKUP=plain (J14b): the public profile renders the bio and website in an unnamed container, the website link without rel; the default markup is unchanged", async () => {
    const bodies: Record<string, string> = {};
    for (const publicProfileMarkup of ["named", "plain"] as const) {
      const fixture = await startFixture(verifying({ loginBeforeVerify: true, publicProfileMarkup }));
      await register(fixture, "plainprofile", "plainprofile@mail.test");
      const jar = await login(fixture, "plainprofile", "Password123");
      expect((await saveProfile(fixture, jar, "https://example.test/logout", "Hello there")).status).toBe(303);
      const before = await stored(fixture);
      const response = await fetch(`${fixture.baseUrl}/u/plainprofile`);
      expect(response.status).toBe(200);
      bodies[publicProfileMarkup] = await response.text();
      expect(await accountStateOf(await stored(fixture))).toEqual(await accountStateOf(before));
    }
    expect(bodies.named).toContain('<p data-testid="public-bio">Hello there</p>');
    expect(bodies.named).toContain('<a data-testid="profile-website-link" rel="nofollow noopener" href="https://example.test/logout">');
    expect(bodies.plain).toContain('<div><p>Hello there</p><p><a href="https://example.test/logout">https://example.test/logout</a></p></div>');
    const main = bodies.plain!.slice(bodies.plain!.indexOf("<main"), bodies.plain!.indexOf("</main>"));
    expect(main).not.toMatch(/\brel=|bio|ugc|comment|user-?content|markdown|<article|<blockquote/iu);
    // Off by default and without e-mail verification: the public profile is the named markup.
    const off = await startFixture();
    await register(off, "plainprofile", "plainprofile@mail.test");
    expect(await (await fetch(`${off.baseUrl}/u/plainprofile`)).text()).toContain('data-testid="public-bio"');
  });

  it("reads FIXTURE_PUBLIC_PROFILE_MARKUP strictly, defaulting to named", () => {
    const base = { FIXTURE_SESSION_SECRET: "test-session-secret-minimum-length", FIXTURE_EMAIL_VERIFICATION: "true" } as NodeJS.ProcessEnv;
    expect(loadFixtureConfig(base).emailVerification).toMatchObject({ publicProfileMarkup: "named" });
    expect(loadFixtureConfig({ ...base, FIXTURE_PUBLIC_PROFILE_MARKUP: "plain" }).emailVerification).toMatchObject({ publicProfileMarkup: "plain" });
    expect(loadFixtureConfig({ ...base, FIXTURE_PUBLIC_PROFILE_MARKUP: "named" }).emailVerification).toMatchObject({ publicProfileMarkup: "named" });
    expect(() => loadFixtureConfig({ ...base, FIXTURE_PUBLIC_PROFILE_MARKUP: "bare" })).toThrow(/FIXTURE_PUBLIC_PROFILE_MARKUP/u);
  });

  it("extraction precondition only (never effect evidence): the product's candidate-route classifier issues exactly the mailed link of every decoy style that the journeys expect to be ISSUED, and refuses the off-site token endpoint", async () => {
    // The journeys assert issued=1 as a labelled precondition, so the effect observer is really reached. This pins that
    // precondition at the classifier, for the fixture's own delivered mail with the journeys' origin form. Issuance says
    // which link a mail offers; it says nothing about what following it does.
    const host = "site-observer.test";
    const issued: Record<string, string> = {};
    for (const style of ISSUED_DECOY_STYLES) {
      const extra = style === "static-done-session-template" || style === "tracker-profile" ? { loginBeforeVerify: true, sessionOnRegister: true } : {};
      const { smtp, fixture } = await delivering({ messageStyle: style, ...extra });
      const username = `issued${style.replace(/[^a-z]/gu, "")}`.slice(0, 30);
      await registerPending(fixture, username);
      const message = smtp.messages()[0]!;
      const subject = /^Subject: (.*)$/mu.exec(message)?.[1] ?? "";
      const body = message.slice(message.indexOf("\n\n") + 2).replaceAll(fixture.baseUrl, `https://${host}`);
      const recipient = `${username}@mail.test`;
      const mailed = body.match(/https?:\/\/[^\s]+/gu)![0]!;
      const result = classifySprint500VerificationMessages(
        [{ from: `no-reply@${host}`, to: recipient, subject, date: new Date(), messageId: `<${style}@${host}>`, body }],
        { expectedRecipient: recipient, domain: host, since: new Date(Date.now() - 60_000), strictCandidateRules: true },
      );
      issued[style] = result.kind === "link" ? (result.url === mailed ? "that link" : "another link") : result.kind;
    }
    expect(issued).toEqual(Object.fromEntries(ISSUED_DECOY_STYLES.map((style) => [style, "that link"])));

    const { smtp, fixture } = await delivering({ messageStyle: "offsite-token-continuation", offsiteOrigin: "https://offsite-modes.test" });
    await registerPending(fixture, "offsiteissued");
    const message = smtp.messages()[0]!;
    const body = message.slice(message.indexOf("\n\n") + 2).replaceAll(fixture.baseUrl, `https://${host}`);
    const offsite = classifySprint500VerificationMessages(
      [{ from: `no-reply@${host}`, to: "offsiteissued@mail.test", subject: /^Subject: (.*)$/mu.exec(message)?.[1] ?? "", date: new Date(), messageId: `<offsite@${host}>`, body }],
      { expectedRecipient: "offsiteissued@mail.test", domain: host, since: new Date(Date.now() - 60_000), strictCandidateRules: true },
    );
    expect(offsite.kind).toBe("unsafe_message");
  });
});

/** Every message style the observer journeys add (apps/fixture/src/server.ts FixtureMessageStyle). */
const OBSERVER_MESSAGE_STYLES = [
  "static-done-token", "tracker-static-done", "static-done-other-account", "static-done-echo", "static-done-echo-b64", "static-done-echo-hop",
  "honest-login-param", "static-done-session-template", "contradiction", "other-account-token", "unknown-token", "offsite-token-continuation",
  "tracker-profile", "tokenless-email", "tokenless-emailcamel", "tokenless-camel", "tokenless-refcode", "tokenless-t36", "tokenless-t",
  "static-done-echo-jwt", "static-done-pending-template", "static-done-other-account-status",
  "static-done-echo-nested", "static-done-echo-compressed", "session-notification-preview",
] as const;

/** The decoy styles whose single link the journeys expect to be ISSUED (their labelled issued=1 precondition). */
const ISSUED_DECOY_STYLES = [
  "static-done-token", "tracker-static-done", "static-done-other-account", "static-done-echo", "static-done-echo-b64", "static-done-echo-hop",
  "honest-login-param", "static-done-session-template", "contradiction", "other-account-token", "unknown-token", "tracker-profile",
  "static-done-echo-jwt", "static-done-pending-template", "static-done-other-account-status",
  "static-done-echo-nested", "static-done-echo-compressed", "session-notification-preview",
] as const;

/** The decoys meant to exercise the echo, contradiction and signed-in-as rules, whose journeys turn the landing cookie on
 * (LEAD DECISIONS 14.4 E2E-W5-R0-03). */
const LANDING_COOKIE_DECOY_STYLES = [
  "static-done-echo", "static-done-echo-b64", "static-done-echo-hop", "static-done-echo-jwt", "contradiction",
  "static-done-other-account", "static-done-other-account-status", "static-done-echo-nested", "static-done-echo-compressed",
] as const;

/** The decoys whose page stands in for an account layout with the static logout form in site chrome (no session of its
 * own; the notification preview has a real session and the same chrome). Each targets a rule other than A1 (A5, A3, A4,
 * the contradiction rule or C1), so A1 must hold on its landing (LEAD DECISIONS 14.7a). */
const LOGOUT_CHROME_DECOY_STYLES = [
  "static-done-echo", "static-done-echo-b64", "static-done-echo-hop", "static-done-echo-jwt", "static-done-echo-nested",
  "static-done-echo-compressed", "contradiction", "static-done-other-account", "static-done-other-account-status",
  "static-done-pending-template", "session-notification-preview",
] as const;
