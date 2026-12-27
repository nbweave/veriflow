import { mkdtemp, readFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { FulfillmentTypedApiSecretStore } from "./fulfillment-typed-api-secret-store";

describe("FulfillmentTypedApiSecretStore", () => {
  it("keeps a returned API token private and bound to one fulfillment contract", async () => {
    const directory = await mkdtemp(join(tmpdir(), "typed-api-secret-"));
    const store = new FulfillmentTypedApiSecretStore(directory);
    const binding = { fulfillmentRef: "fulfillment:one", siteId: "site-one", credentialRef: "credential-one", contractHash: `sha256:${"a".repeat(64)}` };
    const ref = await store.save(binding, "private-token");

    expect(ref).toMatch(/^fulfillment_auth_[a-f0-9]{40}$/u);
    expect((await stat(directory)).mode & 0o777).toBe(0o750);
    expect((await stat(join(directory, `${ref}.json`))).mode & 0o777).toBe(0o640);
    expect(await store.load(ref, binding)).toBe("private-token");
    expect(await store.loadExisting(ref, { siteId: binding.siteId, credentialRef: binding.credentialRef, contractHash: binding.contractHash })).toBe("private-token");
    await expect(store.loadExisting(ref, { siteId: binding.siteId, credentialRef: binding.credentialRef, contractHash: `sha256:${"b".repeat(64)}` })).rejects.toThrow("FULFILLMENT_TYPED_API_SECRET_BINDING_INVALID");
    await expect(store.load(ref, { ...binding, credentialRef: "other" })).rejects.toThrow("FULFILLMENT_TYPED_API_SECRET_BINDING_INVALID");
    expect(await readFile(join(directory, `${ref}.json`), "utf8")).toContain("private-token");
  });
});
