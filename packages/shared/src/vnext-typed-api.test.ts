import { describe, expect, it } from "vitest";
import { compileVNextTypedApiContract, parseVNextTypedApiContract } from "./vnext-typed-api";

describe("VNext typed API contract", () => {
  it("accepts one closed exact-host operation family and rejects endpoint drift", () => {
    const contract = compileVNextTypedApiContract({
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

    expect(parseVNextTypedApiContract(contract)).toEqual(contract);
    expect(parseVNextTypedApiContract({ ...contract, apiOrigin: "https://attacker.test" })).toBeNull();
    expect(parseVNextTypedApiContract({ ...contract, operations: { ...contract.operations, placement: { ...contract.operations.placement, path: "/other" } } })).toBeNull();
  });
});

function field(name: string, valueRef: "ACCOUNT_SLUG" | "DISPLAY_NAME" | "API_CREDENTIAL" | "PLACEMENT_TITLE" | "PLACEMENT_DOCUMENT_JSON") { return { name, source: { kind: "VALUE_REF" as const, valueRef } }; }
function literal(name: string, value: "false" | "0" | "50") { return { name, source: { kind: "LITERAL" as const, value } }; }
