import { createServer } from "node:http";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ExactLoginMutationWindow, filterAuthenticatedObservedLinks, PlatformAuthenticatedReadonlyDiscoveryRuntimeService } from "./platform-authenticated-readonly-discovery-runtime.service";
import { platformDiscoveryApprovalHash } from "./platform-authenticated-readonly-discovery.service";

const servers: Array<ReturnType<typeof createServer>> = [];
afterEach(async () => { await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve())))); });

function contract(origin: string) {
  const host = new URL(origin).hostname;
  return { id: "loopback-discovery", domain: host, version: 1, adapterType: "exact", confidence: 1, policy: { automationAllowed: true, allowedHosts: [host], humanGates: [] }, capabilities: ["login"], entrypoints: { login: `${origin}/login` }, auth: { kind: "password" }, loginFlow: { loginUrl: `${origin}/login`, emailTarget: { label: "Email" }, passwordTarget: { label: "Password" }, submitTarget: { role: "button", name: "Sign in" }, successAssertions: [{ kind: "element_visible", value: "logout", target: { text: "Logout" } }], failureSelectors: [{ text: "Wrong credentials" }], captchaStopSelectors: [{ text: "CAPTCHA" }], allowedHosts: [host], timeoutMs: 5_000 }, flows: {}, successAssertions: { registration: [], login: [{ kind: "element_visible", value: "logout", target: { text: "Logout" } }], placement: [], publicPage: [] }, fingerprint: { registrationKind: "unknown", placementKind: "user_profile", publicationKind: "unknown", detectedPaths: { login: "/login" }, formSignature: [], authMarkers: [], frameworkHints: [], networkHints: [] } };
}

async function fixture(options: { loginFailure?: boolean } = {}) {
  const counters = { loginGets: 0, loginPosts: 0, profileGets: 0, mutationPosts: 0 };
  const server = createServer((request, response) => {
    response.setHeader("content-type", "text/html; charset=utf-8");
    const path = new URL(request.url ?? "/", "http://loopback.invalid").pathname;
    if (request.method === "GET" && path === "/login") { counters.loginGets += 1; return void response.end('<form method="post" action="/login"><label for="email">Email</label><input id="email" aria-label="Email"><label for="password">Password</label><input id="password" aria-label="Password" type="password"><button>Sign in</button></form>'); }
    if (request.method === "POST" && path === "/login") {
      counters.loginPosts += 1;
      if (options.loginFailure) return void response.end('<main><div>Wrong credentials</div></main>');
      response.statusCode = 302; response.setHeader("location", "/home"); return void response.end();
    }
    if (request.method === "GET" && path === "/home") return void response.end('<main><span>Logout</span><a href="/profile">Profile</a><button>Save</button></main>');
    if (request.method === "GET" && path === "/profile") { counters.profileGets += 1; return void response.end('<main><span>Logout</span><label>Display name<input aria-label="Display name"></label><a href="/public/user">Public profile</a></main>'); }
    if (request.method === "POST") { counters.mutationPosts += 1; response.statusCode = 204; return void response.end(); }
    response.statusCode = 404; response.end("not found");
  });
  servers.push(server); await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address(); if (!address || typeof address === "string") throw new Error("loopback_fixture_missing_address");
  return { origin: `http://127.0.0.1:${address.port}`, counters };
}

function runtime(origin: string, artifactsDir: string, flags = { AUTHENTICATED_READONLY_DISCOVERY: true, PLATFORM_CANARY_EXECUTION: false, PLATFORM_PRODUCTION_CANARY: false }, contractOverride?: ReturnType<typeof contract>) {
  const now = new Date(Date.now() + 10 * 60_000); const c = contractOverride ?? contract(origin); const host = new URL(origin).hostname;
  const releaseSha = "a".repeat(40);
  const creates: unknown[] = []; const evidence: unknown[] = []; let run = { id: "run-local", status: "STARTING" };
  const plan = { id: "plan-local", siteId: "site-local", planHash: "hash", sourceAdapterId: "adapter-local", sourceAdapterVersionId: "version-local", status: "DISCOVERY_PREPARED_NOT_APPROVED", mode: "authenticated_read_only", approvedUrls: [`${origin}/login`], maxWallTimeSeconds: 60, maxCostUsd: 0.01, maxRetries: 0, maxAccounts: 1, completion: { policyAllowed: true }, site: { domain: host }, siteAccountCredential: { id: "account-local", status: "confirmed", confirmedAt: new Date(), secretRef: "test-secret-ref", emailAccountId: "email-local", emailAccount: { id: "email-local", email: "local@example.test", status: "used", secretRef: "email-ref" } } };
  const envelope = { id: "envelope-local", adapterVersionId: "version-local", status: "REVIEWED", allowedMethod: "POST", allowedHost: host, allowedPath: "/login", maxPostCount: 1, allowedBeforeAssertionOnly: true, expectedSubmitEvidenceHash: "submit-evidence", envelopeVersion: 1, envelopeHash: "envelope-hash" };
  const approvalBinding = { planId: "plan-local", planHash: "hash", releaseSha, domain: host, approvedUrls: [`${origin}/login`], mode: "authenticated_read_only", accountReference: "account-local", maxWallTimeSeconds: 60, maxCostUsd: 0.01, retries: 0, maxAccounts: 1, expiresAt: now.toISOString(), oneShot: true, approvedBy: "operator", loginMutationEnvelopeId: "envelope-local", loginMutationEnvelopeVersion: 1, loginMutationEnvelopeHash: "envelope-hash", loginMutationAdapterVersionId: "version-local", loginMutationMaxPostCount: 1, loginMutationAllowedPath: "/login", loginMutationSubmitEvidenceHash: "submit-evidence" };
  const approval = { id: "approval-local", approvalHash: platformDiscoveryApprovalHash(approvalBinding), planHash: "hash", releaseSha, approvedBy: "operator", approvedMode: "authenticated_read_only", approvedDomain: host, approvedUrls: [`${origin}/login`], accountReference: "account-local", maxWallTimeSeconds: 60, maxCostUsd: 0.01, retries: 0, maxAccounts: 1, oneShot: true, expiresAt: now, loginMutationEnvelopeId: "envelope-local", loginMutationEnvelopeVersion: 1, loginMutationEnvelopeHash: "envelope-hash", loginMutationAdapterVersionId: "version-local", loginMutationMaxPostCount: 1, loginMutationAllowedPath: "/login", loginMutationSubmitEvidenceHash: "submit-evidence", loginMutationEnvelope: envelope };
  const prisma = {
    platformDiscoveryPlan: { findUnique: vi.fn(async () => plan) },
    adapterVersion: { findUnique: vi.fn(async () => ({ id: "version-local", contract: c, adapter: { id: "adapter-local", type: "exact", status: "canary" } })) },
    platformDiscoveryApproval: { findFirst: vi.fn(async () => approval) },
    platformDiscoveryRun: { create: vi.fn(async () => run), update: vi.fn(async ({ data }) => ({ ...run, ...data })) },
    platformDiscoveryPageObservation: { create: vi.fn(async ({ data }) => { creates.push(data); return { id: `page-${creates.length}` }; }) },
    platformDiscoveryEvidence: { create: vi.fn(async ({ data }) => { evidence.push(data); return { id: `evidence-${evidence.length}` }; }) },
    $transaction: vi.fn(async (callback) => callback({ platformDiscoveryRun: { create: async () => run } }))
  };
  const instance = new PlatformAuthenticatedReadonlyDiscoveryRuntimeService(prisma as never, { enabled: vi.fn((name: string) => flags[name as keyof typeof flags] ?? false) } as never, { get: vi.fn((name: string) => name === "PLATFORM_ARTIFACTS_DIR" ? artifactsDir : name === "VERIFLOW_BUILD_SHA" ? releaseSha : undefined) } as never);
  instance.setSecretReaderForTest(async () => "synthetic-password");
  return { instance, prisma, creates, evidence };
}

describe("PlatformAuthenticatedReadonlyDiscoveryRuntimeService", () => {
  it("permits exactly one reviewed POST only after the reviewed submit and blocks every later mutation", () => {
    const window = new ExactLoginMutationWindow({ allowedHost: "site.test", allowedPath: "/user", maxPostCount: 1 });
    window.formReady(); expect(window.request("POST", "https://site.test/user")).toBe("BLOCKED_LOGIN_POST_SEQUENCE");
    const ready = new ExactLoginMutationWindow({ allowedHost: "site.test", allowedPath: "/user", maxPostCount: 1 }); ready.formReady(); expect(ready.armSubmit()).toBeNull();
    expect(ready.request("POST", "https://site.test/other")).toBe("BLOCKED_LOGIN_POST_PATH");
    const exact = new ExactLoginMutationWindow({ allowedHost: "site.test", allowedPath: "/user", maxPostCount: 1 }); exact.formReady(); exact.armSubmit();
    expect(exact.request("POST", "https://site.test/user")).toBeNull(); expect(exact.assertionPassed()).toBeNull(); expect(exact.request("POST", "https://site.test/user")).toBe("BLOCKED_POST_ASSERTION_MUTATION");
  });
  it("keeps only same-host, actually observed GET links", () => {
    expect(filterAuthenticatedObservedLinks("https://site.test/user", [{ href: "/profile", label: "Profile" }, { href: "https://evil.test/x", label: "External" }, { href: "/profile", label: "Duplicate" }], "site.test")).toEqual([{ url: "https://site.test/profile", label: "Profile" }]);
  });

  it("blocks before Chromium when the execution flag is false", async () => {
    const item = runtime("http://127.0.0.1:3333", await mkdtemp(join(tmpdir(), "discovery-artifacts-")), { AUTHENTICATED_READONLY_DISCOVERY: false, PLATFORM_CANARY_EXECUTION: false, PLATFORM_PRODUCTION_CANARY: false });
    await expect(item.instance.execute("plan-local")).rejects.toThrow("authenticated_readonly_discovery_disabled");
    expect(item.prisma.$transaction).not.toHaveBeenCalled();
  });

  it("uses a fresh loopback context, clean-login, GET-only inspection, evidence and artifacts", async () => {
    const local = await fixture(); const item = runtime(local.origin, await mkdtemp(join(tmpdir(), "discovery-artifacts-")));
    const result = await item.instance.execute("plan-local");
    expect(result, `${JSON.stringify(result)} counters=${JSON.stringify(local.counters)}`).toMatchObject({ status: "COMPLETED_USEFUL" });
    expect(local.counters).toEqual({ loginGets: 1, loginPosts: 1, profileGets: 1, mutationPosts: 0 });
    expect(item.creates).toHaveLength(2);
    expect(item.evidence.length).toBeGreaterThan(0);
    expect(result.artifactMetadata).toMatchObject({ artifacts: { postLoginScreenshot: { disposition: "saved" }, trace: { disposition: "saved" } } });
    expect(JSON.stringify(result)).not.toContain("synthetic-password");
    expect(JSON.stringify(result)).not.toContain("test-secret-ref");
  }, 15_000);

  it("terminalizes an explicit login rejection without invalidating the credential", async () => {
    const local = await fixture({ loginFailure: true }); const item = runtime(local.origin, await mkdtemp(join(tmpdir(), "discovery-artifacts-")));
    const result = await item.instance.execute("plan-local");
    expect(result).toMatchObject({ status: "HUMAN_REQUIRED", failureCategory: "login_failed", artifactMetadata: { failureDetail: "authenticated_discovery_explicit_login_failure" } });
    expect(item.prisma).not.toHaveProperty("siteAccountCredential");
    expect(local.counters).toMatchObject({ loginGets: 1, loginPosts: 1, mutationPosts: 0 });
  }, 15_000);

  it("preserves technical assertion errors even when a generic failure selector is visible", async () => {
    const local = await fixture({ loginFailure: true }); const invalidContract = contract(local.origin);
    invalidContract.loginFlow!.successAssertions = [{ kind: "element_visible", value: "invalid", target: { cssFallback: "[" } }] as never;
    const item = runtime(local.origin, await mkdtemp(join(tmpdir(), "discovery-artifacts-")), undefined, invalidContract);
    const result = await item.instance.execute("plan-local");
    expect(result).toMatchObject({ status: "FAILED_RUNTIME", failureCategory: "runtime_error", artifactMetadata: { failureDetail: expect.stringContaining("Unexpected token") } });
    expect(local.counters).toMatchObject({ loginGets: 1, loginPosts: 1, mutationPosts: 0 });
  }, 15_000);

  it("classifies a deterministic URL assertion mismatch as login failure", async () => {
    const local = await fixture(); const mismatchContract = contract(local.origin);
    mismatchContract.loginFlow!.successAssertions = [{ kind: "url_matches", value: "/not-the-home-page$" }] as never;
    const item = runtime(local.origin, await mkdtemp(join(tmpdir(), "discovery-artifacts-")), undefined, mismatchContract);
    const result = await item.instance.execute("plan-local");
    expect(result).toMatchObject({ status: "HUMAN_REQUIRED", failureCategory: "login_failed", artifactMetadata: { failureDetail: "authenticated_discovery_login_assertion_failed" } });
    expect(local.counters).toMatchObject({ loginGets: 1, loginPosts: 1, mutationPosts: 0 });
  }, 15_000);
});
