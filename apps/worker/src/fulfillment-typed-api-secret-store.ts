import { randomUUID } from "node:crypto";
import { chmod, mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { vnextTypedApiSecretRef } from "@veriflow/shared";

type Binding = Readonly<{ fulfillmentRef: string; siteId: string; credentialRef: string; contractHash: string }>;

/** Worker-owned store with read-only backup-group access for an API credential
 * returned by a bounded registration mutation. Only the opaque ref crosses HTTP. */
export class FulfillmentTypedApiSecretStore {
  constructor(private readonly directory = process.env.FULFILLMENT_AUTH_STATE_DIR ?? join(process.env.SECRETS_DIR ?? "/app/storage/secrets", "fulfillment_auth")) {}

  async save(binding: Binding, token: string) {
    if (!token || token.length > 8_192 || /[\r\n]/u.test(token)) throw new Error("FULFILLMENT_TYPED_API_SECRET_INVALID");
    const ref = secretRef(binding);
    await mkdir(this.directory, { recursive: true, mode: 0o750 });
    await chmod(this.directory, 0o750);
    const path = this.path(ref), temp = `${path}.${randomUUID()}.tmp`;
    await writeFile(temp, `${JSON.stringify({ schemaVersion: "fulfillment-typed-api-secret/v1", ref, ...binding, token })}\n`, { encoding: "utf8", mode: 0o600, flag: "wx" });
    await chmod(temp, 0o640); await rename(temp, path);
    return ref;
  }

  async load(ref: string, binding: Binding) {
    if (ref !== secretRef(binding)) throw new Error("FULFILLMENT_TYPED_API_SECRET_BINDING_INVALID");
    const value = await this.read(ref);
    if (value.schemaVersion !== "fulfillment-typed-api-secret/v1" || value.ref !== ref || value.fulfillmentRef !== binding.fulfillmentRef || value.siteId !== binding.siteId
      || value.credentialRef !== binding.credentialRef || value.contractHash !== binding.contractHash || typeof value.token !== "string" || !value.token || value.token.length > 8_192 || /[\r\n]/u.test(value.token)) throw new Error("FULFILLMENT_TYPED_API_SECRET_BINDING_INVALID");
    return value.token;
  }

  /** A confirmed credential may be explicitly rebound to a later fulfillment.
   * The stored origin fulfillment still authenticates the immutable file ref;
   * site, credential and exact typed contract must remain identical. */
  async loadExisting(ref: string, binding: Omit<Binding, "fulfillmentRef">) {
    const value = await this.read(ref);
    const stored = {
      fulfillmentRef: typeof value.fulfillmentRef === "string" ? value.fulfillmentRef : "",
      siteId: typeof value.siteId === "string" ? value.siteId : "",
      credentialRef: typeof value.credentialRef === "string" ? value.credentialRef : "",
      contractHash: typeof value.contractHash === "string" ? value.contractHash : "",
    };
    if (value.schemaVersion !== "fulfillment-typed-api-secret/v1" || value.ref !== ref || ref !== secretRef(stored)
      || stored.siteId !== binding.siteId || stored.credentialRef !== binding.credentialRef || stored.contractHash !== binding.contractHash
      || typeof value.token !== "string" || !value.token || value.token.length > 8_192 || /[\r\n]/u.test(value.token)) throw new Error("FULFILLMENT_TYPED_API_SECRET_BINDING_INVALID");
    return value.token;
  }

  async remove(ref: string) { await unlink(this.path(ref)).catch((error: NodeJS.ErrnoException) => { if (error.code !== "ENOENT") throw error; }); }
  private async read(ref: string) { return JSON.parse(await readFile(this.path(ref), "utf8")) as Record<string, unknown>; }
  private path(ref: string) { if (!/^fulfillment_auth_[a-f0-9]{40}$/u.test(ref)) throw new Error("FULFILLMENT_TYPED_API_SECRET_REF_INVALID"); return join(this.directory, `${ref}.json`); }
}

function secretRef(binding: Binding) { return vnextTypedApiSecretRef(binding); }
