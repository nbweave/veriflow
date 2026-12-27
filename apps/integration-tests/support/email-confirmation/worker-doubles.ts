import { createHash } from "node:crypto";
import type { Browser, BrowserContext, BrowserContextOptions } from "@playwright/test";
import { BrowserExecutionPreflightError } from "../../../worker/src/browser-execution-preflight";
import type { BrowserContextLease, BrowserNetworkPolicyOverrides } from "../../../worker/src/browser-pool";
import type { FulfillmentCredentialBinding } from "../../../worker/src/fulfillment-secret-resolver";

/**
 * Worker-side test doubles for the loopback journey. Each one replaces exactly one production dependency that cannot
 * run offline, and keeps that dependency's contract.
 */

/** The canonical host's request rule for this journey: https on 443 to the one fixture host, nothing else. It plays
 * the role of the production lease rule (publicRequestFailure with the lease's own parameters) and returns a fixed
 * code, never the URL. */
export function fixtureRequestPolicy(host: string) {
  return async (value: string): Promise<string | null> => {
    let url: URL;
    try { url = new URL(value); } catch { return "browser_request_url_invalid"; }
    if (!["http:", "https:"].includes(url.protocol)) return null;
    return url.protocol === "https:" && url.hostname.toLowerCase() === host && (!url.port || url.port === "443") && !url.username && !url.password
      ? null
      : "browser_request_ip_not_public";
  };
}

/**
 * BrowserPool double (LEAD DECISIONS D12). acquireContext returns a lease over a fresh context of a directly launched
 * Chromium with the real pool's context options copied from browser-pool.ts createLease: the caller's options first,
 * then acceptDownloads false, serviceWorkers "block" and a per-context forward proxy with an empty bypass list. The
 * proxy is the test CONNECT proxy instead of the safe egress proxy, and the context route mirrors
 * installBrowserNetworkPolicy with the journey rule above (abort "blockedbyclient" on refusal, else continue). The
 * lease exposes the same rule as requestPolicy, which the main-frame guard needs per redirect hop.
 */
export class LoopbackBrowserPool {
  readonly leases: Array<{ contextOptions: string[]; released: boolean; browserErrors: number }> = [];
  /** Requests the context rule refused: "scheme//host:port" only. */
  readonly refused: string[] = [];

  constructor(private readonly browser: Browser, private readonly proxyServer: string, private readonly host: string) {}

  async acquireContext(contextOptions: BrowserContextOptions = {}, _requestedTimeoutMs?: number, networkPolicy: BrowserNetworkPolicyOverrides = {}): Promise<BrowserContextLease> {
    if (networkPolicy.controlledPrivateHost) throw new Error("TEST_POOL_CONTROLLED_PRIVATE_HOST_NOT_EXPECTED");
    if (contextOptions.proxy) throw new Error("TEST_POOL_UPSTREAM_PROXY_NOT_EXPECTED");
    const policy = fixtureRequestPolicy(this.host);
    const context: BrowserContext = await this.browser.newContext({
      ...contextOptions,
      acceptDownloads: false,
      serviceWorkers: "block",
      proxy: { server: this.proxyServer, bypass: "" },
    });
    await context.route("**/*", async (route) => {
      const decision = await policy(route.request().url());
      if (decision) {
        try { const url = new URL(route.request().url()); this.refused.push(`${url.protocol}//${url.host}`); } catch { this.refused.push("invalid"); }
        await route.abort("blockedbyclient");
        return;
      }
      await route.continue();
    });
    const record = { contextOptions: Object.keys(contextOptions).sort(), released: false, browserErrors: 0 };
    this.leases.push(record);
    let releasing: Promise<void> | null = null;
    return {
      context: context as never,
      browserId: 1,
      requestPolicy: policy,
      markBrowserError: () => { record.browserErrors += 1; },
      release: () => {
        releasing ??= (async () => { record.released = true; if (!context.isClosed?.()) await context.close().catch(() => undefined); })();
        return releasing;
      },
    };
  }
}

/** Preflight stub: https, no credentials, exactly the canonical origin; no DNS and no robots.txt. Records pathnames, with
 * a minted fixture token in a path segment (a tracker link of the observer probes) replaced by "<token>": the production
 * preflight records nothing, so this double's own record must never hold an issued value either. */
export class CanonicalOriginPreflight {
  readonly pathnames: string[] = [];
  constructor(private readonly canonicalOrigin: string) {}
  async assertAllowed(value: string): Promise<void> {
    let url: URL;
    try { url = new URL(value); } catch { throw new BrowserExecutionPreflightError("POLICY_REJECTED", "BROWSER_EXECUTION_URL_INVALID"); }
    if (url.protocol !== "https:" || url.username || url.password || url.origin !== this.canonicalOrigin) {
      this.pathnames.push(`refused:${url.protocol}//${url.host}`);
      throw new BrowserExecutionPreflightError("POLICY_REJECTED", "FULFILLMENT_NAVIGATION_ORIGIN_INVALID");
    }
    this.pathnames.push(url.pathname.replace(/vrf_[A-Za-z0-9]{20}/gu, "<token>"));
  }
}

/** In-memory FulfillmentAuthStateStore with the production contract (fulfillment-auth-state-store.ts): the same
 * deterministic ref per (fulfillmentRef, siteId, credentialRef), overwrite on save, a binding check on load. It is the
 * third persistence surface of LEAD DECISIONS D18, so it also keeps every state ever saved for the leak scan. */
export class MemoryAuthStateStore {
  private readonly current = new Map<string, { credentialRef: string; contextGeneration: number; storageState: unknown }>();
  readonly history: unknown[] = [];
  async save(input: { fulfillmentRef: string; siteId: string; credentialRef: string; contextGeneration: number; storageState: unknown }) {
    const ref = authStateRef(input.fulfillmentRef, input.siteId, input.credentialRef);
    const value = structuredClone({ credentialRef: input.credentialRef, contextGeneration: input.contextGeneration, storageState: input.storageState });
    this.current.set(ref, value);
    this.history.push(structuredClone(input));
    return ref;
  }
  async load(ref: string, binding: { fulfillmentRef: string; siteId: string; credentialRef: string }) {
    if (ref !== authStateRef(binding.fulfillmentRef, binding.siteId, binding.credentialRef)) throw new Error("FULFILLMENT_AUTH_STATE_BINDING_INVALID");
    const value = this.current.get(ref);
    if (!value) throw Object.assign(new Error("ENOENT: no such auth state"), { code: "ENOENT" });
    return Object.freeze(structuredClone(value)) as never;
  }
  async remove(ref: string) { this.current.delete(ref); }
  serialized() { return JSON.stringify(this.history); }
}

function authStateRef(fulfillmentRef: string, siteId: string, credentialRef: string) {
  return `fulfillment_auth_${createHash("sha256").update(`${fulfillmentRef}|${siteId}|${credentialRef}`).digest("hex").slice(0, 40)}`;
}

/** Synthetic credential resolver: the provisioning secret store is replaced by one synthetic password per journey. */
export function syntheticCredentialResolver(password: string) {
  const resolved: string[] = [];
  const resolve = async (binding: FulfillmentCredentialBinding) => {
    resolved.push(binding.credentialId);
    const email = binding.email?.trim().toLowerCase() ?? null;
    const loginIdentifier = binding.loginIdentifier ?? (binding.loginIdentifierRef === "USERNAME" ? null : email);
    if (!loginIdentifier) throw new Error("TEST_CREDENTIAL_LOGIN_IDENTIFIER_MISSING");
    return Object.freeze({ loginIdentifier, email, password });
  };
  return Object.assign(resolve, { resolved });
}

/** PLATFORM_MODEL_PORT that refuses every call and counts it: the journey must make zero model calls. */
export function refusingModelPort() {
  let calls = 0;
  return {
    port: { generate: async () => { calls += 1; throw new Error("TEST_MODEL_PORT_CALLED"); } },
    calls: () => calls,
  };
}
