import { mkdtemp, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { FulfillmentAuthStateStore } from "./fulfillment-auth-state-store";

describe("fulfillment protected auth-state store", () => {
  it("persists only behind a deterministic opaque binding and survives a worker restart", async () => {
    const directory = await mkdtemp(join(tmpdir(), "fulfillment-auth-"));
    const first = new FulfillmentAuthStateStore(directory);
    const binding = { fulfillmentRef: "fulfillment-1", siteId: "site-1", credentialRef: "credential-1" };
    const ref = await first.save({ ...binding, contextGeneration: 3, storageState: { cookies: [{ name: "sid", value: "secret", domain: "example.test", path: "/", expires: -1, httpOnly: true, secure: true, sameSite: "Lax" }], origins: [] } });
    expect(ref).toMatch(/^fulfillment_auth_[a-f0-9]{40}$/u);
    const restarted = new FulfillmentAuthStateStore(directory);
    await expect(restarted.load(ref, binding)).resolves.toMatchObject({ credentialRef: "credential-1", contextGeneration: 3, storageState: { cookies: [{ name: "sid" }] } });
    expect((await stat(directory)).mode & 0o777).toBe(0o750);
    expect((await stat(join(directory, `${ref}.json`))).mode & 0o777).toBe(0o640);
    await expect(restarted.load(ref, { ...binding, credentialRef: "credential-2" })).rejects.toThrow("BINDING_INVALID");
    await restarted.remove(ref);
    await expect(restarted.load(ref, binding)).rejects.toThrow();
  });
});
