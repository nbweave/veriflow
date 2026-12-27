import { describe, expect, it, vi } from "vitest";
import { compileVNextTypedApiContract } from "@veriflow/shared";
import { FulfillmentTypedApiTransportError, HttpsFulfillmentTypedApiTransport } from "./fulfillment-typed-api-transport";

describe("VNext typed API HTTPS transport", () => {
  it("pins an exact public API target and sends only contract-declared form fields", async () => {
    const dispatch = vi.fn(async (_input: any) => ({
      status: 200,
      headers: { "content-type": "application/json", "content-encoding": "identity" },
      body: JSON.stringify({ ok: true, result: { url: "https://example.test/page" } }),
    }));
    const transport = new HttpsFulfillmentTypedApiTransport({
      resolveHost: async () => [{ address: "93.184.216.34", family: 4 }],
      dispatch,
      timeoutMs: 1_000,
    });
    const value = contract();

    await expect(transport.execute({
      contract: value,
      operation: value.operations.placement,
      values: values({ API_CREDENTIAL: "provider-token", PLACEMENT_TITLE: "Title", PLACEMENT_DOCUMENT_JSON: "[]" }),
    })).resolves.toMatchObject({ ok: true });

    expect(dispatch).toHaveBeenCalledOnce();
    const request = dispatch.mock.calls[0]![0];
    expect(request.url.href).toBe("https://api.example.test/createPage");
    expect(request.address.address).toBe("93.184.216.34");
    expect(new URLSearchParams(request.body)).toEqual(new URLSearchParams({ access_token: "provider-token", title: "Title", content: "[]" }));
    expect(request.headers).not.toHaveProperty("authorization");
  });

  it("rejects contract drift and non-public DNS before dispatch", async () => {
    const dispatch = vi.fn();
    const value = contract();
    const transport = new HttpsFulfillmentTypedApiTransport({
      resolveHost: async () => [{ address: "127.0.0.1", family: 4 }],
      dispatch,
      timeoutMs: 1_000,
    });

    await expect(transport.execute({ contract: value, operation: value.operations.placement, values: values() }))
      .rejects.toThrow("VNEXT_TYPED_API_DNS_NOT_PUBLIC");
    await expect(transport.execute({
      contract: value,
      operation: { ...value.operations.placement, path: "/other" },
      values: values(),
    })).rejects.toThrow("VNEXT_TYPED_API_OPERATION_INVALID");
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("classifies pre-dispatch DNS failures separately from ambiguous dispatch failures", async () => {
    const value = contract();
    const dnsFailure = new HttpsFulfillmentTypedApiTransport({
      resolveHost: async () => { throw new Error("dns unavailable"); },
      dispatch: vi.fn(),
      timeoutMs: 1_000,
    });
    const ambiguous = new HttpsFulfillmentTypedApiTransport({
      resolveHost: async () => [{ address: "93.184.216.34", family: 4 }],
      dispatch: async () => { throw new Error("connection reset after write"); },
      timeoutMs: 1_000,
    });

    await expect(dnsFailure.execute({ contract: value, operation: value.operations.placement, values: values() }))
      .rejects.toMatchObject({
        name: "FulfillmentTypedApiTransportError",
        code: "VNEXT_TYPED_API_DNS_LOOKUP_FAILED",
        dispatchState: "NOT_DISPATCHED",
        disposition: "TRANSIENT",
      });
    await expect(ambiguous.execute({ contract: value, operation: value.operations.placement, values: values() }))
      .rejects.toMatchObject({
        name: "FulfillmentTypedApiTransportError",
        code: "VNEXT_TYPED_API_DISPATCH_FAILED",
        dispatchState: "MAY_HAVE_DISPATCHED",
      });
  });

  it("preserves a transport proof that the TLS connection never became dispatch-capable", async () => {
    const value = contract();
    const transport = new HttpsFulfillmentTypedApiTransport({
      resolveHost: async () => [{ address: "93.184.216.34", family: 4 }],
      dispatch: async () => { throw new FulfillmentTypedApiTransportError("VNEXT_TYPED_API_CONNECT_FAILED", "NOT_DISPATCHED", "TRANSIENT"); },
      timeoutMs: 1_000,
    });

    await expect(transport.execute({ contract: value, operation: value.operations.placement, values: values() }))
      .rejects.toMatchObject({ dispatchState: "NOT_DISPATCHED", code: "VNEXT_TYPED_API_CONNECT_FAILED" });
  });

  it.each([
    [{ status: 302, headers: { location: "https://api.example.test/other", "content-type": "application/json" }, body: "{}" }, "VNEXT_TYPED_API_HTTP_REJECTED"],
    [{ status: 200, headers: { "content-type": "text/html" }, body: "{}" }, "VNEXT_TYPED_API_RESPONSE_INVALID"],
    [{ status: 200, headers: { "content-type": "application/json" }, body: "[]" }, "VNEXT_TYPED_API_RESPONSE_INVALID"],
  ])("fails closed for an invalid provider response %#", async (response, code) => {
    const value = contract();
    const transport = new HttpsFulfillmentTypedApiTransport({
      resolveHost: async () => [{ address: "93.184.216.34", family: 4 }],
      dispatch: async () => response,
      timeoutMs: 1_000,
    });

    await expect(transport.execute({ contract: value, operation: value.operations.accountProof, values: values() }))
      .rejects.toThrow(code);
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

function values(overrides: Partial<Record<string, string>> = {}) {
  return {
    ACCOUNT_SLUG: "account",
    DISPLAY_NAME: "VeriFlow",
    API_CREDENTIAL: "provider-token",
    PLACEMENT_TITLE: "Title",
    PLACEMENT_DOCUMENT_JSON: "[]",
    ...overrides,
  } as never;
}

function field(name: string, valueRef: "ACCOUNT_SLUG" | "DISPLAY_NAME" | "API_CREDENTIAL" | "PLACEMENT_TITLE" | "PLACEMENT_DOCUMENT_JSON") { return { name, source: { kind: "VALUE_REF" as const, valueRef } }; }
function literal(name: string, value: "0" | "50") { return { name, source: { kind: "LITERAL" as const, value } }; }
