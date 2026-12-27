import { createHash } from "node:crypto";
import dns from "node:dns";
import http from "node:http";
import https from "node:https";
import { syncBuiltinESMExports } from "node:module";
import net from "node:net";
import tls from "node:tls";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { compileVNextTypedApiContract } from "@veriflow/shared";
import { ProjectsService } from "./projects.service";
import { parseVNextAdapterCandidateDraft } from "../platform/platform-vnext-adapter-candidate-contract";
import { AdapterResolverService } from "../platform/platform-resolver";
import { PlacementReadService } from "../placements/placement-read.service";

/**
 * Proves, over apps/api/src/projects/projects.service.ts at HEAD f459c6e (this
 * source revision only — this says nothing about the image deployed on the
 * VPS), that ProjectsService.previewDomainBatch never writes, enqueues,
 * audits or calls out, while ProjectsService.startDomainBatch — sharing the
 * exact same doubles — DOES trip a mutation guard. The fixture models the
 * ACCOUNT_REQUIRED + existing-account shape the real deployed article-fixture-a.example
 * adapter uses (accountRoute=ACCOUNT_REQUIRED, executor.kind=TYPED_API), not
 * the ACCOUNTLESS shortcut.
 */

// ---------------------------------------------------------------------------
// Read-only Prisma double: every mutating delegate method throws a
// distinctive, identifiable error; any model or method the read surface does
// not name is itself a hard failure instead of a silent `undefined`.
// ---------------------------------------------------------------------------

class MutationAttemptedError extends Error {
  constructor(label: string) {
    super(`MUTATION_ATTEMPTED:${label}`);
    this.name = "MutationAttemptedError";
  }
}

const MUTATING_METHODS = ["create", "createMany", "update", "updateMany", "upsert", "delete", "deleteMany"] as const;

function readOnlyModel(name: string, reads: Record<string, (...args: unknown[]) => unknown>) {
  const base: Record<string, unknown> = { ...reads };
  for (const method of MUTATING_METHODS) {
    base[method] = vi.fn(() => {
      throw new MutationAttemptedError(`${name}.${method}`);
    });
  }
  return new Proxy(base, {
    get(target, prop, receiver) {
      if (typeof prop === "symbol") return undefined;
      if (prop in target) return Reflect.get(target, prop, receiver);
      throw new Error(`UNEXPECTED_PRISMA_ACCESS:${name}.${String(prop)}`);
    },
  });
}

/** Builds the read-only Prisma double covering every delegate named in the
 * assignment's verified read surface for previewDomainBatch. `$transaction`,
 * `$executeRaw`, `$executeRawUnsafe` and `$queryRawUnsafe` all throw too, so
 * the negative control (A3) trips at the real mutation seam. */
function readOnlyPrisma(overrides: { site?: unknown[]; permittedSiteIds?: string[]; binding?: unknown; candidate?: { id: string; candidateRef: string; contract: unknown } } = {}) {
  const models: Record<string, unknown> = {
    project: readOnlyModel("project", { findUnique: vi.fn(async () => projectFixture()) }),
    projectRun: readOnlyModel("projectRun", {
      findMany: vi.fn(async () => []),
      findUnique: vi.fn(async () => null),
    }),
    placementConveyorAttempt: readOnlyModel("placementConveyorAttempt", { findMany: vi.fn(async () => []) }),
    budgetLedgerEntry: readOnlyModel("budgetLedgerEntry", { findMany: vi.fn(async () => []) }),
    site: readOnlyModel("site", { findMany: vi.fn(async () => overrides.site ?? [siteFixture()]) }),
    placementConveyor: readOnlyModel("placementConveyor", { findMany: vi.fn(async () => []) }),
    placement: readOnlyModel("placement", { findMany: vi.fn(async () => []) }),
    placementEvidence: readOnlyModel("placementEvidence", { findMany: vi.fn(async () => []) }),
    sitePermissionEvidence: readOnlyModel("sitePermissionEvidence", {
      findMany: vi.fn(async () => (overrides.permittedSiteIds ?? [siteFixture().id]).map((siteId) => ({ siteId }))),
    }),
    adapterPlatformBinding: readOnlyModel("adapterPlatformBinding", { findMany: vi.fn(async () => overrides.candidate ? [] : [overrides.binding ?? typedApiBinding()]) }),
    productionFullFlowApproval: readOnlyModel("productionFullFlowApproval", { findFirst: vi.fn(async () => null) }),
    vNextAdapterCandidateDraft: readOnlyModel("vNextAdapterCandidateDraft", { findFirst: vi.fn(async () => overrides.candidate ?? null) }),
    proxyEndpoint: readOnlyModel("proxyEndpoint", { findMany: vi.fn(async () => []) }),
  };
  const root: Record<string, unknown> = {
    ...models,
    $transaction: vi.fn(() => {
      throw new MutationAttemptedError("$transaction");
    }),
    $executeRaw: vi.fn(() => {
      throw new MutationAttemptedError("$executeRaw");
    }),
    $executeRawUnsafe: vi.fn(() => {
      throw new MutationAttemptedError("$executeRawUnsafe");
    }),
    $queryRawUnsafe: vi.fn(() => {
      throw new MutationAttemptedError("$queryRawUnsafe");
    }),
  };
  return new Proxy(root, {
    get(target, prop, receiver) {
      if (typeof prop === "symbol") return undefined;
      if (prop in target) return Reflect.get(target, prop, receiver);
      throw new Error(`UNEXPECTED_PRISMA_ACCESS:root.${String(prop)}`);
    },
  });
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const FIXED_AT = new Date("2026-09-01T00:00:00.000Z");

function projectFixture() {
  return {
    id: "project-1",
    number: "PROJECT-1",
    targetUrl: "https://target.example/",
    requiredLinks: 1,
    maxBudgetUsd: 0.26,
    placementPolicy: "allow_placement_only",
    placementWorkflow: "direct",
    priority: 0,
    status: "draft",
    notes: null,
    createdAt: FIXED_AT,
    updatedAt: FIXED_AT,
    startedAt: null,
    stoppedAt: null,
    targetLinks: [
      { id: "target-1", projectId: "project-1", position: 0, url: "https://target.example/", anchor: null, description: null, linkFormat: "plain_url", createdAt: FIXED_AT },
    ],
    stopLists: [],
    jobs: [],
  };
}

/** A site whose account capability resolves to "existing" via the
 * TYPED_API_TOKEN lineage branch (project-account-capability.ts:70-83): a
 * single, non-filtered accountCredentials row satisfying
 * isTypedApiCredentialLineage (platform-credential-access.ts:44-63). This is
 * the ACCOUNT_REQUIRED shape, never the ACCOUNTLESS shortcut. */
function siteFixture() {
  const domain = "site-ready.example";
  return {
    id: "site-ready",
    domain,
    url: `https://${domain}/`,
    status: "active",
    executorType: "playwright",
    automationAllowed: true,
    disabledUntil: null,
    requiresProxy: false,
    requiresEmail: false,
    supportsAnchor: true,
    supportsDescription: true,
    publicLinkClass: "strict_dofollow",
    priority: 100,
    notes: null,
    permissionSource: null,
    placements: [],
    publicLinkSourceJob: null,
    anonymousEnrichments: [],
    scenarios: [],
    accountCredentials: [
      {
        id: "credential-1",
        status: "confirmed",
        confirmedAt: FIXED_AT,
        firstSubmittedAt: FIXED_AT,
        secretRef: `fulfillment_auth_${"a".repeat(40)}`,
        writerId: "platform-placement-fulfillment-durable",
        sourceLane: "VNEXT",
        mutationIntentId: null,
        runId: null,
        intentId: null,
        registrationPlanHash: "b".repeat(64),
        registrationBindingHash: "c".repeat(64),
        registrationOwnerIdentity: `fulfillment_typed_api_${"d".repeat(24)}`,
        registrationLeaseId: null,
        registrationReceiptId: null,
        emailAccountId: null,
        emailAccount: null,
      },
    ],
    loginEntrypointEvidence: [],
  };
}

/** Same digest algorithm parseVNextSemanticAdapter recomputes and checks
 * (platform-vnext-semantic-adapter.ts: digest/canonicalJson/sortValue), used
 * here only to produce a self-consistent contractHash for the fixture — this
 * mirrors the pattern already used in platform-resolver.test.ts. */
function canonicalJson(value: unknown): string {
  return JSON.stringify(sortValue(value));
}
function sortValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortValue);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.keys(value as object).sort().map((key) => [key, sortValue((value as Record<string, unknown>)[key])]));
  }
  return value;
}

/** The real deployed article-fixture-a.example-shaped adapter: accountRoute=ACCOUNT_REQUIRED,
 * executor.kind=TYPED_API (per the assignment's corrected 2026-09-17 gate
 * note), reached through the replay branch at platform-resolver.ts:132-143. */
function typedApiVnextContract() {
  const domain = "site-ready.example";
  const field = (name: string, valueRef: "ACCOUNT_SLUG" | "DISPLAY_NAME" | "API_CREDENTIAL" | "PLACEMENT_TITLE" | "PLACEMENT_DOCUMENT_JSON") => ({ name, source: { kind: "VALUE_REF" as const, valueRef } });
  const executorContract = compileVNextTypedApiContract({
    exactDomain: domain,
    apiOrigin: "https://api.site-ready.example",
    capabilityEvidenceRef: `ev:${"e".repeat(64)}`,
    operations: {
      registration: { operationId: "registration", method: "POST", path: "/register", encoding: "FORM_URLENCODED", fields: [field("slug", "ACCOUNT_SLUG"), field("name", "DISPLAY_NAME")], responseSecretPath: ["result", "token"] },
      accountProof: { operationId: "account-proof", method: "POST", path: "/account", encoding: "FORM_URLENCODED", fields: [field("token", "API_CREDENTIAL")], responseProofPath: ["result", "slug"] },
      placement: { operationId: "placement", method: "POST", path: "/place", encoding: "FORM_URLENCODED", fields: [field("token", "API_CREDENTIAL"), field("title", "PLACEMENT_TITLE"), field("content", "PLACEMENT_DOCUMENT_JSON")], responsePublicUrlPath: ["result", "url"] },
      placementReconcile: { operationId: "placement-reconcile", method: "POST", path: "/list", encoding: "FORM_URLENCODED", fields: [field("token", "API_CREDENTIAL"), { name: "offset", source: { kind: "LITERAL", value: "0" } }, { name: "limit", source: { kind: "LITERAL", value: "50" } }], responseCollectionPath: ["result", "pages"], matchField: "title", matchValueRef: "PLACEMENT_TITLE", publicUrlField: "url" },
    },
  });
  const body = {
    schemaVersion: "vnext-semantic-adapter/v1" as const,
    exactDomain: domain,
    accountRoute: "ACCOUNT_REQUIRED" as const,
    executor: { kind: "TYPED_API" as const, contract: executorContract },
    candidateRef: "candidate:typed",
    publicEvidenceId: "evidence:typed",
    entrypoints: { register: "https://api.site-ready.example/register", placement: "https://api.site-ready.example/place" },
    routes: {
      REGISTRATION: [{ tool: "CLICK", derivedIntent: "REGISTRATION_SUBMIT", valueRef: null, semanticFamily: "TYPED_API:REGISTRATION" }],
      PLACEMENT: [
        { tool: "FILL", derivedIntent: "NON_MUTATING_CONTROL", valueRef: "WEBSITE", semanticFamily: "TYPED_API:TARGET_URL" },
        { tool: "CLICK", derivedIntent: "PLACEMENT_WRITE", valueRef: null, semanticFamily: "TYPED_API:PLACEMENT" },
      ],
    },
  };
  return { ...body, contractHash: `sha256:${createHash("sha256").update(canonicalJson(body)).digest("hex")}` };
}

function typedApiBinding() {
  const contract = typedApiVnextContract();
  return {
    domain: "site-ready.example",
    adapterId: "adapter-1",
    adapterVersionId: "version-1",
    adapter: { type: "exact", status: "production" },
    adapterVersion: {
      id: "version-1",
      contract,
      vnextApproval: {
        revokedAt: null as Date | null,
        contractHash: contract.contractHash,
        candidateRef: contract.candidateRef,
        publicEvidenceId: contract.publicEvidenceId,
        domain: contract.exactDomain,
      },
    },
  };
}

function domainBatchInput() {
  return { entries: [{ domain: "site-ready.example", targetLinkId: "target-1" }], executionBudgetUsd: 0.26, maxCaptchaSolves: 0 };
}

function configStub() {
  return { get: vi.fn((key: string) => (key === "VNEXT_TYPED_API_EXECUTION_PREPAID" ? "true" : undefined)) };
}

// ---------------------------------------------------------------------------
// Outbound-network sentinel.
//
// The zero-network claim must be executable, not a comment. This traps every
// transport a Nest/Prisma service could realistically reach the network
// through — the global fetch, the http/https convenience entry points, and
// the last-mile socket and resolver layers that EVERY higher-level client
// (undici, axios, got, a Playwright driver) must ultimately pass through.
// Trapping net.Socket.prototype.connect / tls.connect / dns.lookup is what
// makes the guard broad rather than a list of libraries we happened to think
// of: a TCP/TLS transport that evades the named traps still cannot open a
// socket, and a getaddrinfo lookup still cannot resolve a name.
//
// Known, deliberately untrapped paths (none reachable from previewDomainBatch,
// which is Prisma reads plus pure helpers): dns.resolve*/dns.Resolver
// (c-ares, no getaddrinfo, no net.Socket), node:dgram, and anything executed in
// a worker_threads Worker or a child process (separate realm, no traps).
//
// Three properties make it non-vacuous:
//   1. RECORD BEFORE THROW. The attempt is appended to `attempts` first, so a
//      caller that swallows the exception (try/catch, .catch(() => {}),
//      floating promise) still leaves permanent evidence.
//   2. INSTALL IS VERIFIED. A missing target or a non-writable property is a
//      hard failure, so a Node version change can never silently turn this
//      sentinel into a no-op that passes.
//   3. NAMED ESM BINDINGS ARE SYNCED. This repository imports transports by
//      name (`import { request as httpsRequest } from "node:https"`, see
//      discovery/safe-discovery-http.ts). Those bindings are snapshots of the
//      builtin's exports and do NOT observe a patched `module.exports` until
//      syncBuiltinESMExports() is called. Without that call the named traps
//      were provably blind to such a caller (probe: a named `lookup` from
//      node:dns inside previewDomainBatch passed the whole file).
// The original function is never captured and never called, so an intercepted
// attempt cannot reach the wire even in principle.
// ---------------------------------------------------------------------------

class OutboundNetworkAttemptedError extends Error {
  constructor(readonly transport: string) {
    super(`OUTBOUND_NETWORK_ATTEMPTED:${transport}`);
    this.name = "OutboundNetworkAttemptedError";
  }
}

interface OutboundNetworkSentinel {
  /** Every outbound attempt, in order, recorded even when the throw is swallowed. */
  readonly attempts: string[];
  restore(): void;
}

function installOutboundNetworkSentinel(): OutboundNetworkSentinel {
  const attempts: string[] = [];
  const undo: Array<() => void> = [];

  const trap = (holder: Record<string, unknown>, key: string, label: string): void => {
    if (typeof holder[key] !== "function") {
      throw new Error(`SENTINEL_TARGET_MISSING:${label}`); // never degrade into a silent no-op
    }
    const descriptor = Object.getOwnPropertyDescriptor(holder, key);
    const guarded = function guardedTransport(): never {
      attempts.push(label);
      throw new OutboundNetworkAttemptedError(label);
    };
    holder[key] = guarded;
    if (holder[key] !== guarded) {
      throw new Error(`SENTINEL_INSTALL_FAILED:${label}`); // non-writable / frozen target
    }
    undo.push(() => {
      if (descriptor) Object.defineProperty(holder, key, descriptor);
      else delete holder[key];
    });
  };

  try {
    trap(globalThis as unknown as Record<string, unknown>, "fetch", "global.fetch");
    trap(http as unknown as Record<string, unknown>, "request", "http.request");
    trap(http as unknown as Record<string, unknown>, "get", "http.get");
    trap(https as unknown as Record<string, unknown>, "request", "https.request");
    trap(https as unknown as Record<string, unknown>, "get", "https.get");
    trap(net as unknown as Record<string, unknown>, "connect", "net.connect");
    trap(net as unknown as Record<string, unknown>, "createConnection", "net.createConnection");
    trap(net.Socket.prototype as unknown as Record<string, unknown>, "connect", "net.Socket.prototype.connect");
    trap(tls as unknown as Record<string, unknown>, "connect", "tls.connect");
    trap(dns as unknown as Record<string, unknown>, "lookup", "dns.lookup");
    trap(dns.promises as unknown as Record<string, unknown>, "lookup", "dns.promises.lookup");
  } catch (error) {
    for (const step of undo.reverse()) step();
    syncBuiltinESMExports();
    throw error;
  }
  // Propagate the traps to `import { request } from "node:https"`-style bindings.
  syncBuiltinESMExports();

  return {
    attempts,
    restore() {
      for (const step of undo.reverse()) step();
      undo.length = 0;
      syncBuiltinESMExports(); // and propagate the restoration the same way
    },
  };
}

// Captured at module scope, BEFORE any hook runs: the pristine transports the
// file-wide sentinel must hand back once the last test is done.
const PRISTINE_TRANSPORTS = Object.freeze({
  fetch: globalThis.fetch,
  httpRequest: http.request,
  httpGet: http.get,
  httpsRequest: https.request,
  httpsGet: https.get,
  netConnect: net.connect,
  netCreateConnection: net.createConnection,
  socketConnect: net.Socket.prototype.connect,
  tlsConnect: tls.connect,
  dnsLookup: dns.lookup,
  dnsPromisesLookup: dns.promises.lookup,
});

function expectPristineTransports(): void {
  expect(globalThis.fetch).toBe(PRISTINE_TRANSPORTS.fetch);
  expect(http.request).toBe(PRISTINE_TRANSPORTS.httpRequest);
  expect(http.get).toBe(PRISTINE_TRANSPORTS.httpGet);
  expect(https.request).toBe(PRISTINE_TRANSPORTS.httpsRequest);
  expect(https.get).toBe(PRISTINE_TRANSPORTS.httpsGet);
  expect(net.connect).toBe(PRISTINE_TRANSPORTS.netConnect);
  expect(net.createConnection).toBe(PRISTINE_TRANSPORTS.netCreateConnection);
  expect(net.Socket.prototype.connect).toBe(PRISTINE_TRANSPORTS.socketConnect);
  expect(tls.connect).toBe(PRISTINE_TRANSPORTS.tlsConnect);
  expect(dns.lookup).toBe(PRISTINE_TRANSPORTS.dnsLookup);
  expect(dns.promises.lookup).toBe(PRISTINE_TRANSPORTS.dnsPromisesLookup);
}

// ---------------------------------------------------------------------------
// A1 + A2: previewDomainBatch admits PREPARED, and touches neither audit,
// queue nor network.
// ---------------------------------------------------------------------------

describe("ProjectsService.previewDomainBatch is non-mutating (source revision f459c6e only)", () => {
  // The sentinel covers EVERY test in this file, not only the preview test.
  // A2 alone is not enough: the negative control and the calibration test also
  // execute the real previewDomainBatch, so a guard scoped to one test would
  // let an outbound call introduced in the production source escape through
  // the other two.
  let sentinel: OutboundNetworkSentinel | undefined;

  beforeEach(() => {
    sentinel = installOutboundNetworkSentinel();
  });

  afterEach(() => {
    const active = sentinel;
    sentinel = undefined;
    if (!active) return; // beforeEach already failed with the real SENTINEL_* cause; do not mask it
    const attempts = [...active.attempts];
    active.restore(); // restore first, so a failing assertion cannot leak a trap into the next test
    expect(attempts).toEqual([]);
  });

  // The file-wide sentinel itself must leave the process exactly as it found it.
  afterAll(() => {
    expectPristineTransports();
  });

  // -------------------------------------------------------------------------
  // A0: SENTINEL SELF-TEST. Proves the zero-attempt assertion in A2 can fail:
  // the sentinel records and refuses on every trapped transport, records even
  // when the caller swallows the error, and restore() hands back exactly the
  // functions it found (here: the file-wide sentinel's traps, since this runs
  // inside beforeEach/afterEach; the pristine originals are asserted in afterAll).
  // -------------------------------------------------------------------------

  it("sentinel self-test: every trapped transport is recorded and refused — including when the caller swallows the error — and the process is restored", async () => {
    const originals = {
      fetch: globalThis.fetch,
      httpRequest: http.request,
      httpsRequest: https.request,
      httpsGet: https.get,
      netConnect: net.connect,
      socketConnect: net.Socket.prototype.connect,
      tlsConnect: tls.connect,
      dnsLookup: dns.lookup,
    };

    // A SECOND, nested sentinel. Its traps sit in front of the file-wide one,
    // so the attempts below are recorded here and the file-wide record stays
    // empty — which is what afterEach then verifies.
    const inner = installOutboundNetworkSentinel();
    let directThrow: unknown;
    try {
      // (a) a swallowed attempt — the shape production code would produce if
      // it wrapped an outbound call in try/catch or a floating .catch().
      try {
        void (globalThis.fetch as unknown as () => unknown)();
      } catch {
        /* deliberately ignored: the record below is what makes this detectable */
      }

      // (b) attempts on the other trapped layers, including the last-mile ones
      // that any HTTP client must pass through.
      for (const attempt of [
        () => (https.request as unknown as () => unknown)(),
        () => (net.Socket.prototype.connect as unknown as () => unknown)(),
        () => (tls.connect as unknown as () => unknown)(),
        () => (dns.lookup as unknown as () => unknown)(),
      ]) {
        try {
          attempt();
        } catch {
          /* ignored — same reason */
        }
      }

      // (c) one attempt whose error is NOT swallowed, to pin the error type.
      try {
        (http.request as unknown as () => unknown)();
      } catch (error) {
        directThrow = error;
      }
    } finally {
      inner.restore();
    }

    expect(inner.attempts).toEqual([
      "global.fetch",
      "https.request",
      "net.Socket.prototype.connect",
      "tls.connect",
      "dns.lookup",
      "http.request",
    ]);
    expect(directThrow).toBeInstanceOf(OutboundNetworkAttemptedError);
    expect((directThrow as Error).message).toBe("OUTBOUND_NETWORK_ATTEMPTED:http.request");

    // Restoration is asserted by identity against what the nested sentinel
    // found (the file-wide traps), so a leaked inner trap cannot silently
    // poison the rest of the suite. The pristine originals are checked in afterAll.
    expect(globalThis.fetch).toBe(originals.fetch);
    expect(http.request).toBe(originals.httpRequest);
    expect(https.request).toBe(originals.httpsRequest);
    expect(https.get).toBe(originals.httpsGet);
    expect(net.connect).toBe(originals.netConnect);
    expect(net.Socket.prototype.connect).toBe(originals.socketConnect);
    expect(tls.connect).toBe(originals.tlsConnect);
    expect(dns.lookup).toBe(originals.dnsLookup);
  });

  it("admits a PREPARED route for an ACCOUNT_REQUIRED/TYPED_API existing-account site without any write, enqueue or audit call", async () => {
    const prisma = readOnlyPrisma();
    const audit = { write: vi.fn(async () => undefined) };
    const placementReads = new PlacementReadService(prisma as never);
    const config = configStub();
    const adapterResolver = new AdapterResolverService(prisma as never, {} as never, config as never);

    // No `conveyors` (queue/admission) dependency is supplied at all: A2's
    // "no queue dependency is supplied" is proven by construction, not by
    // assertion on a mock that was never wired in.
    const service = new ProjectsService(
      prisma as never,
      audit as never,
      {} as never,
      {} as never,
      undefined,
      undefined,
      placementReads as never,
      adapterResolver,
      config as never,
    );

    // A2: the preview runs with every outbound transport trapped (installed in
    // beforeEach). An attempt is recorded before it is refused, so even a
    // swallowed failure is caught by the assertion immediately below.
    const result = await service.previewDomainBatch("project-1", domainBatchInput());

    expect(sentinel?.attempts).toEqual([]);
    expect(result.admitted).toBe(true);
    expect(result.blockers).toEqual([]);
    expect(result.plan.rows).toHaveLength(1);
    expect(result.plan.rows[0]).toMatchObject({ account: "existing", route: "PREPARED" });

    // A2: audit recorder saw zero calls.
    expect(audit.write).not.toHaveBeenCalled();
    // A2: no HTTP/provider/browser call occurs. This is asserted, not argued:
    // `sentinel.attempts` above is the record across global.fetch, http/https,
    // net/tls socket creation and DNS resolution. The absence of a
    // fetch/axios/browser dependency in this object graph is a second,
    // independent reason — but it is no longer the only one.

    // A1: no mutating Prisma delegate fired.
    for (const model of ["project", "projectRun", "site", "sitePermissionEvidence", "placementConveyor", "placementConveyorAttempt", "adapterPlatformBinding", "proxyEndpoint", "placement", "placementEvidence"]) {
      for (const method of MUTATING_METHODS) {
        expect((prisma as any)[model][method]).not.toHaveBeenCalled();
      }
    }
    expect((prisma as any).$transaction).not.toHaveBeenCalled();
  });

  it.each(["permission present", "permission missing", "automation denied"] as const)("previews a USERNAME-only candidate without inventing mailbox inventory: %s", async (variant) => {
    const contract = usernameOnlyCandidate();
    const site = { ...siteFixture(), accountCredentials: [], automationAllowed: variant !== "automation denied" };
    const prisma = readOnlyPrisma({ site: [site], permittedSiteIds: variant === "permission missing" ? [] : [site.id],
      candidate: { id: "candidate-username", candidateRef: contract.candidateRef, contract } });
    const audit = { write: vi.fn(async () => undefined) };
    const config = { get: vi.fn(() => undefined) };
    const adapterResolver = new AdapterResolverService(prisma as never, {} as never, config as never);
    const service = new ProjectsService(prisma as never, audit as never, {} as never, {} as never,
      undefined, undefined, new PlacementReadService(prisma as never) as never, adapterResolver, config as never);
    const result = await service.previewDomainBatch("project-1", domainBatchInput());
    expect(result.plan.rows).toHaveLength(1);
    expect(result.plan.rows[0]).toMatchObject({ account: "fresh", route: "CANDIDATE", routeRef: contract.candidateHash,
      blockers: variant === "permission present" ? ["PROVIDER_COST_UNKNOWN_BROWSER"]
        : ["DOMAIN_JOURNEY_PERMISSION_REQUIRED", "PROVIDER_COST_UNKNOWN_BROWSER"] });
    // This is the positive no-mailbox-cost boundary, not permission to execute on an unknown browser quote.
    expect(result.admitted).toBe(false);
    expect(result.blockers).toEqual(["DOMAIN_BATCH_HAS_BLOCKED_SITES"]);
    expect(config.get.mock.calls).not.toContainEqual(["VNEXT_MAILBOX_INVENTORY_PREPAID"]);
    expect(sentinel?.attempts).toEqual([]);
    expect(audit.write).not.toHaveBeenCalled();
    for (const model of ["project", "projectRun", "site", "sitePermissionEvidence", "placementConveyor", "placementConveyorAttempt", "adapterPlatformBinding", "vNextAdapterCandidateDraft", "proxyEndpoint", "placement", "placementEvidence"]) {
      for (const method of MUTATING_METHODS) expect((prisma as any)[model][method]).not.toHaveBeenCalled();
    }
    expect((prisma as any).$transaction).not.toHaveBeenCalled();
  });

  // -------------------------------------------------------------------------
  // A3: NEGATIVE CONTROL. The same doubles, used through startDomainBatch,
  // must trip the $transaction guard opened by createProjectRun
  // (projects.service.ts:1230) — not fail earlier for an unrelated reason.
  // -------------------------------------------------------------------------

  it("negative control: startDomainBatch with the SAME doubles trips the $transaction mutation guard, proving the doubles detect writes", async () => {
    const prisma = readOnlyPrisma();
    const audit = { write: vi.fn(async () => undefined) };
    const placementReads = new PlacementReadService(prisma as never);
    const config = configStub();
    const adapterResolver = new AdapterResolverService(prisma as never, {} as never, config as never);
    const conveyors = { assertProjectLiveAdmissionReady: vi.fn(async () => undefined) };

    const service = new ProjectsService(
      prisma as never,
      audit as never,
      {} as never,
      {} as never,
      undefined,
      conveyors as never,
      placementReads as never,
      adapterResolver,
      config as never,
    );

    const preview = await service.previewDomainBatch("project-1", domainBatchInput());
    expect(preview.admitted).toBe(true); // sanity: the plan the negative control replays is itself admitted.

    let caught: unknown;
    try {
      await service.startDomainBatch("project-1", { input: domainBatchInput(), previewHash: preview.plan.previewHash }, "user-1");
    } catch (error) {
      caught = error;
    }

    // Proves this is the $transaction guard specifically, not an earlier
    // BadRequestException (bad previewHash, missing service, etc). A test
    // whose negative control merely throws SOME error is not sufficient.
    expect(caught).toBeInstanceOf(MutationAttemptedError);
    expect((caught as Error).message).toBe("MUTATION_ATTEMPTED:$transaction");

    // Proves the guard was reached only after the real admission checks ran
    // (previewHash accepted, replay matched, conveyors admission asserted),
    // not tripped by construction before the code under test executed.
    expect(conveyors.assertProjectLiveAdmissionReady).toHaveBeenCalledTimes(1);
    expect((prisma as any).$transaction).toHaveBeenCalledTimes(1);
    expect(audit.write).not.toHaveBeenCalled();
  });

  // -------------------------------------------------------------------------
  // A4: SECOND NEGATIVE CONTROL. Prove the audit assertion in A2/A3 is not
  // vacuous: with a transaction that IS allowed to resolve, the exact same
  // start-path variant DOES reach this.audit.write. This double is
  // deliberately loosened only for this one test, to calibrate the guard.
  // -------------------------------------------------------------------------

  it("calibration: when the transaction is allowed to resolve, startDomainBatch DOES call audit.write — proving A2's zero-call assertion is not vacuous", async () => {
    const project = projectFixture();
    const runRecord = {
      id: "run-1",
      projectId: "project-1",
      sequence: 1,
      status: "queued",
      executionOwner: "vnext",
      startedById: "user-1",
      startedAt: FIXED_AT,
      domainPlanHash: null as string | null,
    };
    const workingTx = {
      $executeRaw: vi.fn(async () => 1),
      projectRun: {
        findUnique: vi.fn(async () => null),
        findMany: vi.fn(async () => []),
        findFirst: vi.fn(async () => null),
        create: vi.fn(async () => runRecord),
        update: vi.fn(async () => runRecord),
      },
      placementPool: { findFirst: vi.fn(async () => null) },
      project: {
        findUnique: vi.fn(async () => project),
        update: vi.fn(async () => ({ ...project, status: "queued" })),
      },
      placementConveyorAttempt: { findFirst: vi.fn(async () => null), findMany: vi.fn(async () => []) },
      placementMutationIntent: { findFirst: vi.fn(async () => null) },
      budgetLedgerEntry: { findMany: vi.fn(async () => []) },
      domainJourney: { upsert: vi.fn(async () => ({})) },
      projectRunSelectionDecision: { createMany: vi.fn(async () => ({ count: 1 })) },
    };
    const prisma = readOnlyPrisma();
    const loosenedPrisma = new Proxy(prisma as unknown as Record<string, unknown>, {
      get(target, prop, receiver) {
        if (prop === "$transaction") return vi.fn(async (callback: (tx: unknown) => Promise<unknown>) => callback(workingTx));
        return Reflect.get(target, prop, receiver);
      },
    });
    const audit = { write: vi.fn(async () => undefined) };
    const placementReads = new PlacementReadService(loosenedPrisma as never);
    const config = configStub();
    const adapterResolver = new AdapterResolverService(loosenedPrisma as never, {} as never, config as never);
    const conveyors = { assertProjectLiveAdmissionReady: vi.fn(async () => undefined) };

    const service = new ProjectsService(
      loosenedPrisma as never,
      audit as never,
      {} as never,
      {} as never,
      undefined,
      conveyors as never,
      placementReads as never,
      adapterResolver,
      config as never,
    );

    const preview = await service.previewDomainBatch("project-1", domainBatchInput());
    expect(preview.admitted).toBe(true);
    const started = await service.startDomainBatch("project-1", { input: domainBatchInput(), previewHash: preview.plan.previewHash }, "user-1");

    expect(started.run).toBe(runRecord);
    expect(audit.write).toHaveBeenCalledTimes(1);
    expect(audit.write).toHaveBeenCalledWith(expect.objectContaining({ action: "project.domain_batch.start" }));
  });
});

/** The already-supported staged candidate, with a complete USERNAME/PASSWORD registration and no e-mail fill. */
function usernameOnlyCandidate() {
  const body = {
    schemaVersion: "vnext-adapter-candidate-draft/v1", exactDomain: "site-ready.example", state: "STATIC_VALIDATED", routability: "UNKNOWN", certification: "NOT_ELIGIBLE",
    accountRoute: "ACCOUNT_REQUIRED", planningMode: "STAGED",
    source: { acceptedEvidenceManifestId: "manifest-username", manifestHash: "a".repeat(64), snapshotHash: "b".repeat(64), aggregatePackageHash: "c".repeat(64),
      packages: [{ id: "package-username", packageHash: "d".repeat(64) }], promptVersion: "accepted-evidence-vnext-candidate-v13", attemptOrdinal: 1 },
    entrypoints: { register: "https://site-ready.example/register" },
    routes: { REGISTRATION: [
      { tool: "FILL", derivedIntent: "NON_MUTATING_CONTROL", valueRef: "USERNAME", semanticFamily: "FIELD:USERNAME", evidenceReferenceId: "ref-username" },
      { tool: "FILL", derivedIntent: "NON_MUTATING_CONTROL", valueRef: "PASSWORD", semanticFamily: "FIELD:PASSWORD", evidenceReferenceId: "ref-password" },
      { tool: "CLICK", derivedIntent: "REGISTRATION_SUBMIT", valueRef: null, semanticFamily: "COMMIT:REGISTRATION", evidenceReferenceId: "ref-submit" },
    ] },
    unresolvedStages: ["LOGIN", "PLACEMENT", "PUBLIC_VERIFICATION"], proof: { accountProven: false, placementPersisted: false, publicEvidenceId: null }, repair: { used: 0, max: 1 },
  };
  const candidateHash = `sha256:${createHash("sha256").update(canonicalJson(body)).digest("hex")}`;
  const candidateRef = `adapter-candidate-draft:${createHash("sha256").update(canonicalJson({ ...body, candidateHash })).digest("hex")}`;
  const contract = { ...body, candidateRef, candidateHash };
  expect(parseVNextAdapterCandidateDraft(contract)).not.toBeNull();
  return contract;
}
