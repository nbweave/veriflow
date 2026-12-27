import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type Browser } from "@playwright/test";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createFixtureServer, loadFixtureConfig } from "../../../fixture/src/server";
import { closeHttpServer, countRequests, listenLoopback, startConnectProxy, startCountingServer, startTlsTerminator } from "./loopback-network";
import { ephemeralCertificate } from "./tls-certificate";
import { syntheticLetters } from "./synthetic";

/**
 * Spike for the e-mail confirmation journey (design section 12, "First step for the P7 writer"): real Chromium (task
 * alias of build 1234) reaches https://site-<letters>.test only through a test-owned CONNECT proxy and a test TLS
 * terminator in front of the real fixture, and follows the fixture's own 3xx with Set-Cookie. No context.route
 * forwarding, no DNS, no network beyond 127.0.0.1.
 */
describe("e-mail confirmation loopback topology", () => {
  const letters = syntheticLetters(10);
  const host = `site-${letters}.test`;
  const otherHost = `other-${letters}.test`;
  let browser: Browser;
  const cleanups: Array<() => Promise<void>> = [];
  let proxy: Awaited<ReturnType<typeof startConnectProxy>>;
  let other: Awaited<ReturnType<typeof startCountingServer>>;
  let hits: ReturnType<typeof countRequests>;
  let spki: string;

  beforeAll(async () => {
    const certificate = await ephemeralCertificate([host, otherHost]);
    spki = certificate.spkiSha256;
    const dir = await mkdtemp(join(tmpdir(), "ec-p7-topology-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const config = loadFixtureConfig({
      FIXTURE_HOSTNAME: host, FIXTURE_SESSION_SECRET: `synthetic-session-${letters}`, FIXTURE_STORAGE_PATH: join(dir, "fixture.json"),
      FIXTURE_TRUST_PROXY_HEADERS: "false",
    });
    const fixture = createFixtureServer(config);
    hits = countRequests(fixture);
    const fixturePort = await listenLoopback(fixture);
    cleanups.push(() => closeHttpServer(fixture));
    const terminator = await startTlsTerminator({ key: certificate.key, cert: certificate.cert, upstreamPort: fixturePort });
    cleanups.push(terminator.close);
    other = await startCountingServer();
    cleanups.push(other.close);
    const otherTerminator = await startTlsTerminator({ key: certificate.key, cert: certificate.cert, upstreamPort: other.port });
    cleanups.push(otherTerminator.close);
    proxy = await startConnectProxy(new Map([[`${host}:443`, terminator.port], [`${otherHost}:443`, otherTerminator.port]]));
    cleanups.push(proxy.close);
    browser = await chromium.launch({ headless: true, args: [`--ignore-certificate-errors-spki-list=${spki}`] });
  }, 60_000);

  afterAll(async () => {
    await browser?.close();
    for (const cleanup of cleanups.reverse()) await cleanup().catch(() => undefined);
  });

  it("reaches the fixture over https through the CONNECT proxy and keeps the session cookie across the fixture's 303", async () => {
    const started = Date.now();
    const context = await browser.newContext({ acceptDownloads: false, serviceWorkers: "block", proxy: { server: `http://127.0.0.1:${proxy.port}`, bypass: "" } });
    try {
      const page = await context.newPage();
      const response = await page.goto(`https://${host}/register`, { waitUntil: "domcontentloaded" });
      expect(response?.status()).toBe(200);
      expect(new URL(page.url()).origin).toBe(`https://${host}`);
      await page.getByTestId("registration-username").fill(`member${letters}`);
      await page.getByTestId("registration-email").fill(`member-${letters}@mailbox.test`);
      await page.getByTestId("registration-password").fill("SyntheticPass1word");
      await page.getByTestId("registration-confirm-password").fill("SyntheticPass1word");
      await page.getByTestId("registration-terms").check();
      const redirects: number[] = [];
      page.on("response", (item) => { if (item.status() >= 300 && item.status() < 400) redirects.push(item.status()); });
      await Promise.all([page.waitForURL(`https://${host}/settings/profile`), page.getByTestId("registration-submit").click()]);
      expect(redirects).toContain(303);
      const cookies = await context.cookies(`https://${host}`);
      expect(cookies.some((cookie) => cookie.secure && cookie.httpOnly)).toBe(true);
      expect(await page.getByTestId("profile-form").count()).toBe(1);
      expect(hits.count("/register", "POST")).toBe(1);
      expect(hits.count("/settings/profile", "GET")).toBe(1);
      expect(proxy.tunnels(`${host}:443`)).toBeGreaterThan(0);
      expect(proxy.refused()).toEqual([]);
      expect(other.hits()).toBe(0);
      console.info(JSON.stringify({ spike: "connect-proxy-tls-terminator", ms: Date.now() - started }));
    } finally { await context.close(); }
  }, 60_000);

  it("trusts the ephemeral certificate only through its exact SPKI pin: a browser without the pin refuses it", async () => {
    const unpinned = await chromium.launch({ headless: true });
    try {
      const context = await unpinned.newContext({ acceptDownloads: false, serviceWorkers: "block", proxy: { server: `http://127.0.0.1:${proxy.port}`, bypass: "" } });
      const page = await context.newPage();
      await expect(page.goto(`https://${host}/register`, { timeout: 10_000 })).rejects.toThrow(/ERR_CERT/u);
    } finally { await unpinned.close(); }
  }, 30_000);

  it("never reaches an unmapped host: the proxy refuses the CONNECT and counts it", async () => {
    const context = await browser.newContext({ acceptDownloads: false, serviceWorkers: "block", proxy: { server: `http://127.0.0.1:${proxy.port}`, bypass: "" } });
    try {
      const page = await context.newPage();
      await expect(page.goto("https://unmapped-host.test/", { timeout: 10_000 })).rejects.toThrow();
      await page.goto("http://unmapped-host.test/", { timeout: 10_000 }).catch(() => undefined);
      expect(proxy.refused()).toEqual(["unmapped-host.test:443", "http://unmapped-host.test"]);
    } finally { await context.close(); }
  }, 30_000);
});
