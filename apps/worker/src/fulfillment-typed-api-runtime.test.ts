import { describe, expect, it, vi } from "vitest";
import { compileVNextTypedApiContract, inspectCurrentRegistrationCapability } from "@veriflow/shared";
import { FulfillmentTypedApiRuntime } from "./fulfillment-typed-api-runtime";
import { DisabledFulfillmentTypedApiTransport, FulfillmentTypedApiTransportError } from "./fulfillment-typed-api-transport";

describe("VNext typed API runtime", () => {
  it("fails closed before admission while production egress is not authorized", async () => {
    const repository = repositoryFixture();
    const runtime = new FulfillmentTypedApiRuntime(repository as never, verifierFixture() as never, new DisabledFulfillmentTypedApiTransport());

    await expect(runtime.execute(loaded("REGISTER"), "worker-1")).resolves.toMatchObject({
      kind: "WORK_STOPPED",
      diagnosticRef: "vnext_typed_api_egress_not_authorized",
    });
    expect(repository.admit).not.toHaveBeenCalled();
    expect(repository.bindRegistrationResources).not.toHaveBeenCalled();
  });

  it("runs anonymous public verification without requiring typed API mutation egress", async () => {
    const repository = repositoryFixture();
    const verifier = verifierFixture();
    const runtime = new FulfillmentTypedApiRuntime(repository as never, verifier as never, new DisabledFulfillmentTypedApiTransport());

    await expect(runtime.execute(loaded("VERIFY_PUBLIC"), "worker-1")).resolves.toMatchObject({
      kind: "PUBLIC_VERIFICATION_COMPLETED",
    });
    expect(verifier.execute).toHaveBeenCalledOnce();
  });

  it("uses the shared registration capability and keeps the returned token out of the fact", async () => {
    const repository = repositoryFixture();
    const transport = transportFixture(async (input) => input.operation.operationId === "registration"
      ? { ok: true, result: { access_token: "private-provider-token" } }
      : { ok: true });
    const secrets = { save: vi.fn(async () => "fulfillment_auth_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"), load: vi.fn() };
    const runtime = new FulfillmentTypedApiRuntime(repository as never, verifierFixture() as never, transport, secrets as never);
    const observation = await runtime.execute(loaded("OBSERVE_CURRENT_STATE"), "worker-1") as any;

    expect(inspectCurrentRegistrationCapability(observation.pageState)).toMatchObject({
      ready: true,
      contract: { credentialMode: "OPAQUE_PROVIDER_TOKEN", mailboxRequired: false },
    });
    const fact = await runtime.execute(loaded("REGISTER"), "worker-1");
    expect(fact).toMatchObject({
      kind: "REGISTRATION_COMPLETED",
      credentialRef: "credential-1",
      authStateRef: "fulfillment_auth_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      verificationRequired: false,
    });
    expect(JSON.stringify(fact)).not.toContain("private-provider-token");
    expect(repository.admit).toHaveBeenCalledBefore(repository.markRegistrationSubmitted);
  });

  it("proves an explicitly rebound existing provider token without registration or browser login", async () => {
    const repository = repositoryFixture();
    const transport = transportFixture(async () => ({ ok: true, result: { short_name: "existing_account" } }));
    const secrets = { save: vi.fn(), load: vi.fn(), loadExisting: vi.fn(async () => "private-provider-token") };
    const runtime = new FulfillmentTypedApiRuntime(repository as never, verifierFixture() as never, transport, secrets as never);
    const existing = loaded("OBSERVE_CURRENT_STATE", {
      execution: {
        accountRouteKind: "EXISTING_CREDENTIAL",
        credential: { kind: "EXISTING_ACCOUNT", credentialId: "credential-1", credentialSecretRef: "fulfillment_auth_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" },
      },
    });

    await expect(runtime.execute(existing, "worker-1")).resolves.toMatchObject({
      kind: "OBSERVATION_COMPLETED",
      accountRoute: "EXISTING_ACCOUNT",
      existingCredentialRef: "credential-1",
      registrationPrefillReady: false,
    });
    await expect(runtime.execute(loaded("CLEAN_LOGIN", { execution: existing.execution }), "worker-1")).resolves.toMatchObject({
      kind: "CLEAN_LOGIN_COMPLETED",
      credentialRef: "credential-1",
      authStateRef: "fulfillment_auth_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    });
    expect(secrets.loadExisting).toHaveBeenCalledWith("fulfillment_auth_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", expect.objectContaining({ credentialRef: "credential-1", contractHash: contract().contractHash }));
    expect(repository.bindRegistrationResources).not.toHaveBeenCalled();
    expect(repository.admit).not.toHaveBeenCalled();
  });

  it("never retries a placement whose dispatch result is ambiguous", async () => {
    const repository = repositoryFixture();
    const transport = transportFixture(async () => { throw new Error("timeout"); });
    const secrets = { save: vi.fn(), load: vi.fn(async () => "private-provider-token") };
    const runtime = new FulfillmentTypedApiRuntime(repository as never, verifierFixture() as never, transport, secrets as never);

    await expect(runtime.execute(loaded("PLACE", {
      current: { accountRoute: "FRESH_REGISTRATION", accountState: "ACCOUNT_PROVEN", credentialRef: "credential-1", authStateRef: "fulfillment_auth_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" },
      execution: { credential: { credentialId: "credential-1" }, authStateRef: "fulfillment_auth_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" },
    }), "worker-1")).resolves.toMatchObject({ kind: "MUTATION_DISPATCH_UNCERTAIN", operation: "PLACEMENT_WRITE" });
    expect(transport.execute).toHaveBeenCalledOnce();
    expect(repository.admit).toHaveBeenCalledOnce();
  });

  it("reports a proven pre-dispatch failure without scheduling reconciliation", async () => {
    const repository = repositoryFixture();
    const transport = transportFixture(async () => {
      throw new FulfillmentTypedApiTransportError("VNEXT_TYPED_API_CONNECT_FAILED", "NOT_DISPATCHED", "TRANSIENT");
    });
    const secrets = { save: vi.fn(), load: vi.fn(async () => "private-provider-token") };
    const runtime = new FulfillmentTypedApiRuntime(repository as never, verifierFixture() as never, transport, secrets as never);

    await expect(runtime.execute(loaded("PLACE", {
      current: { accountRoute: "FRESH_REGISTRATION", accountState: "ACCOUNT_PROVEN", credentialRef: "credential-1", authStateRef: "fulfillment_auth_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" },
      execution: { credential: { credentialId: "credential-1" }, authStateRef: "fulfillment_auth_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" },
    }), "worker-1")).resolves.toMatchObject({
      kind: "MUTATION_DISPATCH_NOT_STARTED",
      operation: "PLACEMENT_WRITE",
      mutationIntentRef: "mutation-1",
      disposition: "TRANSIENT",
      next: "RETRY_LATER",
      diagnosticRef: "typed-api:vnext_typed_api_connect_failed",
    });
    expect(repository.admit).toHaveBeenCalledOnce();
  });

  it("loads the placement secret before creating mutation authority", async () => {
    const repository = repositoryFixture();
    const transport = transportFixture(async () => ({ ok: true }));
    const secrets = { save: vi.fn(), load: vi.fn(async () => { throw new Error("secret store unavailable"); }) };
    const runtime = new FulfillmentTypedApiRuntime(repository as never, verifierFixture() as never, transport, secrets as never);

    await expect(runtime.execute(loaded("PLACE", {
      current: { accountRoute: "FRESH_REGISTRATION", accountState: "ACCOUNT_PROVEN", credentialRef: "credential-1", authStateRef: "fulfillment_auth_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" },
      execution: { credential: { credentialId: "credential-1" }, authStateRef: "fulfillment_auth_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" },
    }), "worker-1")).rejects.toThrow("TYPED_API_PLACEMENT_SECRET_LOAD");
    expect(repository.admit).not.toHaveBeenCalled();
    expect(transport.execute).not.toHaveBeenCalled();
  });

  it("reconciles placement by the deterministic title before public verification", async () => {
    const repository = repositoryFixture();
    const base = loaded("PLACE", {
      current: { accountRoute: "FRESH_REGISTRATION", accountState: "ACCOUNT_PROVEN", credentialRef: "credential-1", authStateRef: "fulfillment_auth_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" },
      execution: { credential: { credentialId: "credential-1" }, authStateRef: "fulfillment_auth_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" },
    });
    const placementTransport = transportFixture(async (input) => input.operation.operationId === "placement"
      ? { ok: true, result: { url: "https://example.test/page-1" } }
      : { ok: true, result: { pages: [] } });
    const secrets = { save: vi.fn(), load: vi.fn(async () => "private-provider-token") };
    const runtime = new FulfillmentTypedApiRuntime(repository as never, verifierFixture() as never, placementTransport, secrets as never);
    const placed = await runtime.execute(base, "worker-1") as any;
    const title = placementTransport.execute.mock.calls[0]![0].values.PLACEMENT_TITLE;
    const transport = transportFixture(async () => ({ ok: true, result: { pages: [{ title, url: "https://example.test/page-1" }] } }));
    const reconcile = new FulfillmentTypedApiRuntime(repository as never, verifierFixture() as never, transport, secrets as never);

    await expect(reconcile.execute(loaded("RECONCILE", {
      current: { ...base.current, pendingReconciliation: "PLACEMENT_WRITE", latestPageState: placed.pageState, candidatePublicUrl: placed.publicUrl },
      execution: base.execution,
    }), "worker-1")).resolves.toMatchObject({
      kind: "RECONCILIATION_COMPLETED",
      operation: "PLACEMENT_WRITE",
      outcome: "EFFECT_EXISTS",
      publicUrl: "https://example.test/page-1",
      pageState: { progress: { placementPersistence: "PROVEN" } },
    });
  });

  it("materializes approved project text and anchor into the typed placement document", async () => {
    const repository = repositoryFixture();
    const transport = transportFixture(async () => ({ ok: true, result: { url: "https://example.test/page-1" } }));
    const secrets = { save: vi.fn(), load: vi.fn(async () => "private-provider-token") };
    const runtime = new FulfillmentTypedApiRuntime(repository as never, verifierFixture() as never, transport, secrets as never);

    await runtime.execute(loaded("PLACE", {
      current: { accountRoute: "FRESH_REGISTRATION", accountState: "ACCOUNT_PROVEN", credentialRef: "credential-1", authStateRef: "fulfillment_auth_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" },
      execution: {
        credential: { credentialId: "credential-1" },
        authStateRef: "fulfillment_auth_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        targetLink: { id: "target-1", url: "https://target.test/", anchor: "Target anchor", description: "Approved project text", linkFormat: "anchor_html" },
      },
    }), "worker-1");

    expect(JSON.parse(transport.execute.mock.calls[0]![0].values.PLACEMENT_DOCUMENT_JSON)).toEqual([
      { tag: "p", children: ["Approved project text"] },
      { tag: "p", children: [{ tag: "a", attrs: { href: "https://target.test/" }, children: ["Target anchor"] }] },
    ]);
  });

  it("fails before transport when a site-form payload is bound to a typed API executor", async () => {
    const transport = transportFixture(async () => ({ ok: true, result: {} }));
    const runtime = new FulfillmentTypedApiRuntime(repositoryFixture() as never, verifierFixture() as never, transport, { save: vi.fn(), load: vi.fn(async () => "token") } as never);

    await expect(runtime.execute(loaded("PLACE", {
      current: { accountRoute: "FRESH_REGISTRATION", accountState: "ACCOUNT_PROVEN", credentialRef: "credential-1", authStateRef: "fulfillment_auth_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" },
      execution: {
        credential: { credentialId: "credential-1" },
        authStateRef: "fulfillment_auth_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        targetLink: { id: "target-1", url: "https://target.test/", anchor: "Target", renderedContent: "Approved body https://target.test/", linkFormat: "plain_url" },
      },
    }), "worker-1")).rejects.toThrow("TYPED_API_APPROVED_RENDERED_CONTENT_UNSUPPORTED");
    expect(transport.execute).not.toHaveBeenCalled();
  });
});

function contract() {
  return compileVNextTypedApiContract({
    exactDomain: "example.test",
    apiOrigin: "https://api.example.test",
    capabilityEvidenceRef: `ev:${"e".repeat(64)}`,
    operations: {
      registration: { operationId: "registration", method: "POST", path: "/createAccount", encoding: "FORM_URLENCODED", fields: [field("short_name", "ACCOUNT_SLUG"), field("author_name", "DISPLAY_NAME")], responseSecretPath: ["result", "access_token"] },
      accountProof: { operationId: "account-proof", method: "POST", path: "/getAccountInfo", encoding: "FORM_URLENCODED", fields: [field("access_token", "API_CREDENTIAL")], responseProofPath: ["result", "short_name"] },
      placement: { operationId: "placement", method: "POST", path: "/createPage", encoding: "FORM_URLENCODED", fields: [field("access_token", "API_CREDENTIAL"), field("title", "PLACEMENT_TITLE"), field("content", "PLACEMENT_DOCUMENT_JSON")], responsePublicUrlPath: ["result", "url"] },
      placementReconcile: { operationId: "placement-reconcile", method: "POST", path: "/getPageList", encoding: "FORM_URLENCODED", fields: [field("access_token", "API_CREDENTIAL"), literal("offset", "0"), literal("limit", "50")], responseCollectionPath: ["result", "pages"], matchField: "title", matchValueRef: "PLACEMENT_TITLE", publicUrlField: "url" },
    },
  });
}

function loaded(kind: string, overrides: any = {}) {
  const base = {
    claim: { kind, workRef: `work-${kind.toLowerCase()}`, fulfillmentRef: "fulfillment-1" },
    intent: { siteId: "site-1", domain: "example.test", canonicalOrigin: "https://example.test" },
    current: { latestPageState: null, credentialRef: null, authStateRef: null, pendingReconciliation: null },
    execution: {
      executorKind: "TYPED_API",
      typedApiContract: contract(),
      credential: null,
      authStateRef: null,
      targetLink: { id: "target-1", url: "https://target.test/", anchor: "Target", linkFormat: "anchor_html" },
    },
  };
  return { ...base, ...overrides, current: { ...base.current, ...overrides.current }, execution: { ...base.execution, ...overrides.execution } };
}

function repositoryFixture() {
  return {
    preparePlan: vi.fn(async () => ({ claimExpiresAt: new Date(Date.now() + 60_000).toISOString() })),
    plan: vi.fn(async (_workRef: string, input: any) => ({ plan: { nodes: input.pageState.actions.map((action: any) => ({ kind: "BROWSER_ACTION", actionId: action.actionId })) } })),
    bindRegistrationResources: vi.fn(async () => ({ credential: { credentialId: "credential-1", loginIdentifier: "veriflow_account", credentialSecretRef: "fulfillment_auth_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" } })),
    admit: vi.fn(async () => ({ mutationIntentRef: "mutation-1", operation: "PLACEMENT_WRITE" })),
    markRegistrationSubmitted: vi.fn(async () => ({})),
  };
}

function verifierFixture() { return { execute: vi.fn(async () => ({ kind: "PUBLIC_VERIFICATION_COMPLETED" })) }; }
function transportFixture(run: (input: any) => Promise<Record<string, unknown>>) { return { available: true, execute: vi.fn(run) }; }
function field(name: string, valueRef: "ACCOUNT_SLUG" | "DISPLAY_NAME" | "API_CREDENTIAL" | "PLACEMENT_TITLE" | "PLACEMENT_DOCUMENT_JSON") { return { name, source: { kind: "VALUE_REF" as const, valueRef } }; }
function literal(name: string, value: "false" | "0" | "50") { return { name, source: { kind: "LITERAL" as const, value } }; }
