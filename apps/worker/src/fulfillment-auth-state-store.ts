import { createHash, randomUUID } from "node:crypto";
import { chmod, mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { BrowserContextOptions } from "playwright";

export type FulfillmentAuthState = Readonly<{
  credentialRef: string;
  contextGeneration: number;
  storageState: NonNullable<BrowserContextOptions["storageState"]>;
}>;

/** Worker-owned protected session store with read-only backup-group access.
 * Only its opaque ref crosses the API boundary; cookies and storage never
 * enter Redis, HTTP, PlatformRunEvent, or logs. */
export class FulfillmentAuthStateStore {
  constructor(private readonly directory = process.env.FULFILLMENT_AUTH_STATE_DIR ?? join(process.env.SECRETS_DIR ?? "/app/storage/secrets", "fulfillment_auth")) {}

  async save(input: { fulfillmentRef: string; siteId: string; credentialRef: string; contextGeneration: number; storageState: FulfillmentAuthState["storageState"] }) {
    const ref = authRef(input.fulfillmentRef, input.siteId, input.credentialRef);
    await mkdir(this.directory, { recursive: true, mode: 0o750 });
    await chmod(this.directory, 0o750);
    const path = this.path(ref);
    const temp = `${path}.${randomUUID()}.tmp`;
    await writeFile(temp, `${JSON.stringify({ schemaVersion: "fulfillment-auth-state/v1", ref, fulfillmentRef: input.fulfillmentRef, siteId: input.siteId, credentialRef: input.credentialRef, contextGeneration: input.contextGeneration, storageState: input.storageState })}\n`, { encoding: "utf8", mode: 0o600, flag: "wx" });
    await chmod(temp, 0o640);
    await rename(temp, path);
    return ref;
  }

  async load(ref: string, binding: { fulfillmentRef: string; siteId: string; credentialRef: string }): Promise<FulfillmentAuthState> {
    if (ref !== authRef(binding.fulfillmentRef, binding.siteId, binding.credentialRef)) throw new Error("FULFILLMENT_AUTH_STATE_BINDING_INVALID");
    const value = JSON.parse(await readFile(this.path(ref), "utf8")) as Record<string, unknown>;
    if (value.schemaVersion !== "fulfillment-auth-state/v1" || value.ref !== ref || value.fulfillmentRef !== binding.fulfillmentRef || value.siteId !== binding.siteId || value.credentialRef !== binding.credentialRef
      || !Number.isSafeInteger(value.contextGeneration) || Number(value.contextGeneration) < 1 || !value.storageState || typeof value.storageState !== "object") throw new Error("FULFILLMENT_AUTH_STATE_BINDING_INVALID");
    return Object.freeze({ credentialRef: binding.credentialRef, contextGeneration: Number(value.contextGeneration), storageState: value.storageState as FulfillmentAuthState["storageState"] });
  }

  async remove(ref: string) { await unlink(this.path(ref)).catch((error: NodeJS.ErrnoException) => { if (error.code !== "ENOENT") throw error; }); }

  private path(ref: string) { if (!/^fulfillment_auth_[a-f0-9]{40}$/u.test(ref)) throw new Error("FULFILLMENT_AUTH_STATE_REF_INVALID"); return join(this.directory, `${ref}.json`); }
}

function authRef(fulfillmentRef: string, siteId: string, credentialRef: string) {
  return `fulfillment_auth_${createHash("sha256").update(`${fulfillmentRef}|${siteId}|${credentialRef}`).digest("hex").slice(0, 40)}`;
}
