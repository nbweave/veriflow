import { EventEmitter } from "node:events";
import { runInNewContext } from "node:vm";
import type { Browser } from "playwright";
import { describe, expect, it, vi } from "vitest";
import { BrowserPool, isBrowserInfrastructureError } from "./browser-pool";
import { FulfillmentLiveBrowserRuntime } from "./fulfillment-live-browser-runtime";
import { withPooledBrowserContext } from "./scenarios/browser-scenario-runtime";

/*
 * An unreadable current-control identity read and the browser pool's slot retirement, through the actual BrowserPool,
 * withPooledBrowserContext lease release and CLEAN_LOGIN runtime owner. Only the browser, its contexts and pages, the
 * egress proxy, the repository and the auth-state store are synthetic: no browser, network or service runs. withPage is
 * narrowed to the actual withPooledBrowserContext with the synthetic context's page, and goto is a no-op.
 */

const ORIGIN = "https://site.test";
const CREDENTIAL = Object.freeze({ loginIdentifier: "synthetic-member", email: "member@site.test", password: "Synthetic-Password-1" });
const SECRET = "SYNTHETIC_PRIVATE_POOL_CANARY_4471";
const PROTOCOL_FAULT = `Protocol error (Runtime.callFunctionOn): Target closed ${SECRET}`;
const NAVIGATION_FAULT = `Execution context was destroyed, most likely because of a navigation ${SECRET}`;
const PRIVATE = new RegExp(`${SECRET}|protocol error|target closed|execution context|destroyed`, "iu");

class FakeNode {
  readonly tagName: string;
  readonly labels: Array<{ textContent: string }>;
  readonly textContent: string;
  readonly required: boolean;
  readonly style = { display: "block", visibility: "visible", opacity: "1" };
  readonly attributes: Record<string, string> = {};
  parentElement: FakeNode | null = null;
  children: FakeNode[] = [];
  hidden = false;
  value = "";
  constructor(tag: string, readonly name: string, label: string, readonly type = "") {
    this.tagName = tag.toUpperCase();
    this.labels = [{ textContent: label }];
    this.textContent = tag === "button" ? label : "";
    this.required = tag === "input";
  }
  getAttribute(key: string) { return key === "name" ? this.name : key === "type" ? this.type : this.attributes[key] ?? null; }
  getClientRects() { return this.hidden || this.style.display === "none" ? [] : [{}]; }
  closest(selector: string) {
    if (selector !== "form") throw new Error("synthetic DOM: unsupported closest selector");
    for (let at: FakeNode | null = this; at; at = at.parentElement) if (at.tagName === "FORM") return at;
    return null;
  }
  querySelectorAll(selector: string): FakeNode[] {
    const all = this.children.flatMap((child) => [child, ...child.querySelectorAll("*")]);
    return selector === "*" ? all : all.filter((node) => matches(node, selector));
  }
  append(...nodes: FakeNode[]) { for (const node of nodes) { node.parentElement = this; this.children.push(node); } }
}

function matches(node: FakeNode, selector: string) {
  return selector.split(",").some((part) => {
    const tag = part.trim();
    return tag === "form" ? node.tagName === "FORM" : ["input", "textarea", "select", "button"].includes(tag) && node.tagName.toLowerCase() === tag;
  });
}
function visible(node: FakeNode) { return !node.hidden && node.style.display !== "none" && node.style.visibility !== "hidden" && node.getClientRects().length > 0; }
function rawControl(node: FakeNode) {
  return {
    tag: node.tagName.toLowerCase(), type: node.type, role: "", name: node.name, label: node.labels[0]?.textContent ?? "",
    autocomplete: node.name === "email" ? "username" : node.type === "password" ? "current-password" : "",
    required: node.required, disabled: false, readonly: false, checked: null, hasValue: Boolean(node.value),
    validity: { valueMissing: false, typeMismatch: false, patternMismatch: false, tooShort: false, tooLong: false, badInput: false, customError: false, valid: true },
    aria: {},
  };
}

type Operation = "evaluate" | "fill" | "click";
type Fault = (operation: Operation) => string | null;

/** One login form. `fault` names the raw browser error a locator operation throws instead of acting, if any. */
function loginSite(fault: Fault = () => null) {
  const body = new FakeNode("body", "", "");
  const form = new FakeNode("form", "", "");
  const email = new FakeNode("input", "email", "Email", "email");
  const password = new FakeNode("input", "password", "Password", "password");
  const submit = new FakeNode("button", "", "Log in", "submit");
  form.append(email, password, submit);
  body.append(form);
  const document = { querySelectorAll: (selector: string) => body.querySelectorAll(selector) };
  const log: string[] = [];
  let clicked = false;
  const failIf = (operation: Operation) => { const message = fault(operation); if (message) throw new Error(message); };
  const makeLocator = (resolve: () => FakeNode[]): Record<string, unknown> => ({
    nth: (index: number) => makeLocator(() => resolve().slice(index, index + 1)),
    locator: () => makeLocator(() => resolve().flatMap((node) => node.querySelectorAll("input, textarea, select, button").filter(visible))),
    count: async () => resolve().length,
    evaluate: async (callback: (...args: unknown[]) => unknown, arg?: unknown) => {
      const nodes = resolve();
      if (nodes.length !== 1) throw new Error("synthetic strict mode: not exactly one element");
      failIf("evaluate");
      const source = Function.prototype.toString.call(callback);
      if (source.includes(".name ??")) return nodes[0]!.name;
      return runInNewContext(`(${source})(node, position)`, { node: nodes[0], position: arg, document, getComputedStyle: (node: FakeNode) => node.style }, { timeout: 1_000 });
    },
    fill: async (value: string) => {
      failIf("fill");
      const node = resolve()[0]!;
      node.value = value;
      log.push(`${node.name}:fill(${value === CREDENTIAL.password ? "<password>" : value === CREDENTIAL.email ? "<email>" : value})`);
    },
    click: async () => {
      failIf("click");
      clicked = true;
      log.push("submit:click");
    },
  });
  const page = {
    url: () => `${ORIGIN}/login`,
    locator: (selector: string) => selector === "form:visible"
      ? makeLocator(() => document.querySelectorAll("form").filter(visible))
      : makeLocator(() => document.querySelectorAll("input, textarea, select, button").filter(visible)),
    evaluate: async (callback: (...args: unknown[]) => unknown) => {
      const source = Function.prototype.toString.call(callback);
      if (source.includes("frameworkHints")) {
        return { frameworkHints: [], dialogs: [], forms: [{ method: "post", action: "/login", controls: form.querySelectorAll("input, textarea, select, button").filter(visible).map(rawControl) }], looseControls: [], links: [], captchaPresent: false };
      }
      if (source.includes("passwordVisible")) return { passwordVisible: !clicked, logoutVisible: clicked, path: clicked ? "/account" : "/login" };
      throw new Error("synthetic page: unmodeled page callback");
    },
    waitForTimeout: async () => undefined,
    waitForLoadState: async () => undefined,
    context: () => ({ cookies: async () => [] }),
  };
  return { page, log };
}

type Site = ReturnType<typeof loginSite>;

/**
 * The actual pool over synthetic connected browsers: one browser, one context at a time, recycle after 100 contexts or
 * 3 browser errors, so only an infrastructure classification at lease release can retire a browser after one failure.
 * No browser ever disconnects or crashes, and every context and proxy cleanup succeeds.
 */
function syntheticPool(faultFor: (browserId: number, contextIndex: number) => Fault) {
  const counters = { launches: 0, browserCloses: 0, contextCloses: 0, proxyCloses: 0 };
  const sites: Array<{ browserId: number; site: Site }> = [];
  const pool = new BrowserPool(
    { maxBrowsers: 1, maxContextsPerBrowser: 1, recycleAfterContexts: 100, recycleAfterBrowserErrors: 3, acquireTimeoutMs: 1_000, releaseTimeoutMs: 1_000 },
    {
      launchBrowser: async () => {
        const browserId = ++counters.launches;
        const browser = Object.assign(new EventEmitter(), {
          isConnected: () => true,
          close: async () => { counters.browserCloses += 1; },
          newContext: async () => {
            const site = loginSite(faultFor(browserId, sites.length));
            sites.push({ browserId, site });
            let closed = false;
            return {
              site,
              setDefaultTimeout: () => undefined,
              setDefaultNavigationTimeout: () => undefined,
              route: async () => undefined,
              isClosed: () => closed,
              close: async () => { closed = true; counters.contextCloses += 1; },
              storageState: async () => ({ cookies: [], origins: [] }),
            };
          },
        });
        return browser as unknown as Browser;
      },
      startEgressProxy: (async () => ({ server: "http://127.0.0.1:9", close: async () => { counters.proxyCloses += 1; } })) as never,
    },
  );
  return { pool, counters, sites };
}

function runtimeOn(pool: BrowserPool, afterAdmit: () => void = () => undefined) {
  const repository = {
    preparePlan: vi.fn(async () => ({})),
    plan: vi.fn(async (_workRef: string, input: { pageState: { actions: Array<{ actionId: string; controlId: string | null }> } }) => ({
      plan: { nodes: input.pageState.actions.filter((action) => action.controlId).map((action) => ({ kind: "BROWSER_ACTION", actionId: action.actionId })) },
    })),
    admit: vi.fn(async () => { afterAdmit(); return { mutationIntentRef: "mutation-pool-1" }; }),
  };
  const authStates = { save: vi.fn(async () => "fulfillment_auth_synthetic"), load: vi.fn(async () => null), remove: vi.fn() };
  const runtime = new FulfillmentLiveBrowserRuntime(pool, repository as never, undefined, vi.fn(async () => CREDENTIAL) as never, authStates as never);
  vi.spyOn(runtime as any, "withPage").mockImplementation((async (loaded: any, _generation: number, options: object, run: (page: unknown, context: unknown) => Promise<unknown>) =>
    withPooledBrowserContext({ browserPool: pool, deadlineAt: () => Date.parse(loaded.claim.claimExpiresAt) }, options, (context) => run((context as unknown as { site: Site }).site.page, context))) as never);
  vi.spyOn(runtime as any, "goto").mockResolvedValue({ status: () => 200 });
  return { runtime, repository };
}

function cleanLoginClaim() {
  return {
    claim: { kind: "CLEAN_LOGIN", workRef: "work_pool", fulfillmentRef: "fulfillment:pool", generation: 1, claimExpiresAt: new Date(Date.now() + 60_000).toISOString(), allowedEffects: "LIVE" },
    intent: { canonicalOrigin: ORIGIN, siteId: "site-1", ref: "attempt-1", policyVersion: "policy-v1" },
    execution: { entryPath: "/login", existingCredentialRef: "credential-1", credential: { credentialId: "credential-1", kind: "EXISTING_ACCOUNT" } },
    current: {},
  };
}

async function settled<T>(promise: Promise<T>): Promise<{ value: T } | { error: unknown }> {
  try { return { value: await promise }; } catch (error) { return { error }; }
}

/** Lets the pool's detached browser close settle and forget its slot. */
const drain = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

/** Every string a caller, log or serializer can reach on an error and its cause chain, plus its own keys. */
function publicSurface(error: unknown): string {
  const parts: string[] = [];
  for (let at: unknown = error, depth = 0; at instanceof Error && depth < 6; at = (at as Error & { cause?: unknown }).cause, depth += 1) {
    parts.push(at.name, at.message, String(at), at.stack ?? "", JSON.stringify(at), Object.getOwnPropertyNames(at).join(","), Object.getOwnPropertySymbols(at).map(String).join(","));
  }
  return parts.join("\n");
}

const UNREADABLE_SHAPE = {
  name: "FulfillmentRuntimeTransientError",
  message: "CLEAN_LOGIN_RUNTIME:current_control_identity_unreadable",
  cause: { name: "Error", message: "CURRENT_CONTROL_IDENTITY_UNREADABLE", cause: undefined },
};
function shape(error: unknown) {
  const outer = error as Error & { cause?: Error & { cause?: unknown } };
  return { name: outer?.name, message: outer?.message, cause: { name: outer?.cause?.name, message: outer?.cause?.message, cause: outer?.cause?.cause } };
}

describe("unreadable current-control identity: browser pool retirement", () => {
  it("P1 retires a connected protocol-failing browser at lease release; the next work item launches a replacement and completes", async () => {
    const { pool, counters, sites } = syntheticPool((browserId) => (browserId === 1 ? () => PROTOCOL_FAULT : () => null));
    const { runtime, repository } = runtimeOn(pool);

    const first = await settled(runtime.execute(cleanLoginClaim(), "worker-1"));
    await drain();
    const afterFirst = pool.snapshot();
    const second = await settled(runtime.execute(cleanLoginClaim(), "worker-1"));
    await drain();
    const afterSecond = pool.snapshot();
    const beforeShutdown = { ...counters };
    await pool.close(0);

    expect("error" in first && shape(first.error)).toEqual(UNREADABLE_SHAPE);
    expect(sites.map(({ browserId, site }) => [browserId, site.log])).toEqual([
      [1, []],
      [2, ["email:fill(<email>)", "password:fill(<password>)", "submit:click"]],
    ]);
    expect(afterFirst).toMatchObject({ browsers: 0, activeContexts: 0, slots: [] });
    expect("value" in second && (second.value as { kind: string }).kind).toBe("CLEAN_LOGIN_COMPLETED");
    expect(afterSecond.slots).toEqual([expect.objectContaining({ id: 2, browserErrors: 0, retiring: false, contextsCreated: 1 })]);
    expect(beforeShutdown).toEqual({ launches: 2, browserCloses: 1, contextCloses: 2, proxyCloses: 2 });
    expect(repository.admit).toHaveBeenCalledTimes(1);
  });

  it("P2 keeps a healthy browser after an ordinary navigation read failure; the next work item completes on it", async () => {
    const { pool, counters, sites } = syntheticPool((_browserId, contextIndex) => (contextIndex === 0 ? () => NAVIGATION_FAULT : () => null));
    const { runtime, repository } = runtimeOn(pool);

    const first = await settled(runtime.execute(cleanLoginClaim(), "worker-1"));
    await drain();
    const afterFirst = pool.snapshot();
    const second = await settled(runtime.execute(cleanLoginClaim(), "worker-1"));
    await drain();
    const beforeShutdown = { ...counters };
    await pool.close(0);

    expect("error" in first && shape(first.error)).toEqual(UNREADABLE_SHAPE);
    expect(afterFirst.slots).toEqual([expect.objectContaining({ id: 1, browserErrors: 0, retiring: false, contextsCreated: 1 })]);
    expect("value" in second && (second.value as { kind: string }).kind).toBe("CLEAN_LOGIN_COMPLETED");
    expect(sites.map(({ browserId, site }) => [browserId, site.log])).toEqual([
      [1, []],
      [1, ["email:fill(<email>)", "password:fill(<password>)", "submit:click"]],
    ]);
    expect(beforeShutdown).toEqual({ launches: 1, browserCloses: 0, contextCloses: 2, proxyCloses: 2 });
    expect(repository.admit).toHaveBeenCalledTimes(1);
  });

  it("P3 the infrastructure category is visible only to the pool's classifier: never in a message, cause, key or stack", async () => {
    const failures: unknown[] = [];
    for (const fault of [PROTOCOL_FAULT, NAVIGATION_FAULT]) {
      const { pool } = syntheticPool(() => () => fault);
      const { runtime } = runtimeOn(pool);
      const outcome = await settled(runtime.execute(cleanLoginClaim(), "worker-1"));
      await pool.close(0);
      failures.push("error" in outcome ? outcome.error : outcome);
    }
    const [infrastructure, navigation] = failures as Array<Error & { cause: Error }>;

    for (const error of [infrastructure, navigation]) {
      expect(shape(error)).toEqual(UNREADABLE_SHAPE);
      expect(publicSurface(error)).not.toMatch(PRIVATE);
    }
    // Structurally identical errors: the same own keys, no symbols, the same cause keys, no raw cause.
    expect(Object.getOwnPropertyNames(infrastructure).sort()).toEqual(Object.getOwnPropertyNames(navigation).sort());
    expect(Object.getOwnPropertyNames(infrastructure.cause).sort()).toEqual(Object.getOwnPropertyNames(navigation.cause).sort());
    expect(Object.getOwnPropertyNames(infrastructure.cause).sort()).toEqual(Object.getOwnPropertyNames(new Error("x")).sort());
    expect([...Object.getOwnPropertySymbols(infrastructure), ...Object.getOwnPropertySymbols(infrastructure.cause)]).toEqual([]);
    // Only the retirement seam tells them apart, and the fixed message alone does not.
    expect(isBrowserInfrastructureError(infrastructure.cause)).toBe(true);
    expect(isBrowserInfrastructureError(navigation.cause)).toBe(false);
    expect(isBrowserInfrastructureError(new Error("CURRENT_CONTROL_IDENTITY_UNREADABLE"))).toBe(false);
  });

  it("P4 after admission a protocol-failing submit read is still refused before the click and returned as an uncertain fact, as on base", async () => {
    let admitted = false;
    const { pool, counters, sites } = syntheticPool(() => (operation) => (admitted && operation !== "fill" ? PROTOCOL_FAULT : null));
    const { runtime, repository } = runtimeOn(pool, () => { admitted = true; });

    const outcome = await settled(runtime.execute(cleanLoginClaim(), "worker-1"));
    await drain();
    const after = pool.snapshot();
    const beforeShutdown = { ...counters };
    await pool.close(0);

    expect("value" in outcome).toBe(true);
    const fact = (outcome as { value: Record<string, unknown> }).value;
    expect({ kind: fact.kind, operation: fact.operation, mutationIntentRef: fact.mutationIntentRef, diagnosticRef: fact.diagnosticRef }).toEqual({
      kind: "MUTATION_DISPATCH_UNCERTAIN", operation: "LOGIN_SUBMIT", mutationIntentRef: "mutation-pool-1",
      diagnosticRef: "login_submit:no_watch:stage:submit:error:unknown:evidence:unobserved:nav:u",
    });
    expect(JSON.stringify(fact)).not.toMatch(PRIVATE);
    expect(sites.map(({ site }) => site.log)).toEqual([["email:fill(<email>)", "password:fill(<password>)"]]);
    expect(repository.admit).toHaveBeenCalledTimes(1);
    // A returned fact reaches lease release as no failure, so the pool keeps the browser, exactly as when base caught a
    // failed post-admission click in the same flow catch.
    expect(after.slots).toEqual([expect.objectContaining({ id: 1, browserErrors: 0, retiring: false })]);
    expect(beforeShutdown).toEqual({ launches: 1, browserCloses: 0, contextCloses: 1, proxyCloses: 1 });
  });
});
