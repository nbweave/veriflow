import { readFile } from "node:fs/promises";
import { join } from "node:path";

type SecretRead = (path: string, encoding: "utf8") => Promise<string>;

export class FulfillmentSecretResolutionError extends Error {
  override readonly name = "FulfillmentSecretResolutionError";
  constructor(readonly code: string, readonly failureClass: "DETERMINISTIC" | "TRANSIENT") { super(code); }
}

export type FulfillmentCredentialBinding = Readonly<{
  kind?: "EXISTING_ACCOUNT" | "REGISTRATION_PROVISIONING" | "REGISTRATION_PROVISIONED_ACCOUNT";
  siteId: string; credentialId: string; emailAccountId: string | null; email: string | null; credentialSecretRef: string; emailSecretRef: string | null;
  domain?: string; registrationPlanHash?: string; bindingHash?: string; ownerIdentity?: string; leaseId?: string | null; receiptId?: string | null; loginIdentifier?: string;
  loginIdentifierRef?: "EMAIL" | "USERNAME";
}>;

export type FulfillmentProxyBinding = Readonly<{
  proxyEndpointId: string;
  leaseId: string;
  secretRef: string | null;
  protocol: string;
  host: string;
  port: number;
}>;

export type ResolvedFulfillmentProxy = Readonly<{
  browser: Readonly<{ server: string; username?: string; password?: string }>;
  captcha: Readonly<{ protocol: string; host: string; port: number; username?: string; password?: string }>;
}>;

export async function resolveFulfillmentCredential(binding: FulfillmentCredentialBinding, directory = process.env.SECRETS_DIR ?? "/app/storage/secrets", read: SecretRead = readFile) {
  try {
    const registration = binding.kind === "REGISTRATION_PROVISIONING";
    const registrationProvisioned = registration || binding.kind === "REGISTRATION_PROVISIONED_ACCOUNT";
    const [siteAccounts, emails] = await Promise.all([readRegistry(join(directory, registrationProvisioned ? "registration_provisioning.json" : "site_accounts.json"), read), binding.emailSecretRef ? readRegistry(join(directory, "emails.json"), read) : Promise.resolve(null)]);
    const site = record(siteAccounts[binding.credentialSecretRef]);
    const email = binding.emailSecretRef && emails ? record(emails[binding.emailSecretRef]) : null;
    const exactRegistration = registrationProvisioned && site.kind === "registration_provisioning_password" && site.domain === binding.domain
      && site.registrationPlanHash === binding.registrationPlanHash && site.bindingHash === binding.bindingHash && site.ownerIdentity === binding.ownerIdentity
      && site.leaseId === binding.leaseId && site.receiptId === binding.receiptId && site.loginIdentifier === binding.loginIdentifier;
    const exactExisting = !registrationProvisioned && site.kind === "site_account_password";
    if ((!exactRegistration && !exactExisting) || site.siteId !== binding.siteId
      || site.emailAccountId !== binding.emailAccountId || typeof site.password !== "string" || site.password.length < 8) fail("FULFILLMENT_CREDENTIAL_SECRET_BINDING_INVALID");
    if (binding.emailSecretRef && (!email || typeof email.password !== "string" || email.password.length < 1 || typeof email.email === "string" && email.email.trim().toLowerCase() !== binding.email?.trim().toLowerCase())) fail("FULFILLMENT_EMAIL_SECRET_BINDING_INVALID");
    const loginIdentifier = registration ? binding.loginIdentifier!
      : binding.loginIdentifierRef === "USERNAME" ? exactLoginIdentifier(site.loginIdentifier)
        : binding.email!.trim().toLowerCase();
    return Object.freeze({ loginIdentifier, email: binding.email?.trim().toLowerCase() ?? null, password: site.password as string });
  } catch (error) {
    if (error instanceof FulfillmentSecretResolutionError) throw error;
    const code = errorCode(error);
    if (["EAGAIN", "EBUSY", "EIO", "EMFILE", "ENFILE", "ETIMEDOUT"].includes(code)) {
      throw new FulfillmentSecretResolutionError("FULFILLMENT_SECRET_BACKEND_TRANSIENT", "TRANSIENT");
    }
    if (["EACCES", "EPERM"].includes(code)) throw new FulfillmentSecretResolutionError("FULFILLMENT_SECRET_ACCESS_DENIED", "DETERMINISTIC");
    if (["ENOENT", "ENOTDIR"].includes(code)) throw new FulfillmentSecretResolutionError("FULFILLMENT_SECRET_REGISTRY_MISSING", "DETERMINISTIC");
    throw new FulfillmentSecretResolutionError("FULFILLMENT_SECRET_REGISTRY_INVALID", "DETERMINISTIC");
  }
}

export async function resolveFulfillmentProxy(binding: FulfillmentProxyBinding, directory = process.env.SECRETS_DIR ?? "/app/storage/secrets", read: SecretRead = readFile): Promise<ResolvedFulfillmentProxy> {
  try {
    const protocol = binding.protocol.trim().toLowerCase().replace(/:$/u, "");
    const host = binding.host.trim();
    if (!["http", "https", "socks4", "socks5"].includes(protocol) || !host || host.length > 1_024 || /[\r\n/@]/u.test(host)
      || !Number.isInteger(binding.port) || binding.port < 1 || binding.port > 65_535
      || !binding.proxyEndpointId || !binding.leaseId) fail("FULFILLMENT_PROXY_BINDING_INVALID");
    const secret = binding.secretRef ? record((await readRegistry(join(directory, "proxies.json"), read))[binding.secretRef]) : null;
    const username = secret?.username;
    const password = secret?.password;
    if (secret && (typeof username !== "string" || typeof password !== "string" || username.length > 8_192 || password.length > 8_192 || /[\r\n]/u.test(username) || /[\r\n]/u.test(password))) {
      fail("FULFILLMENT_PROXY_SECRET_BINDING_INVALID");
    }
    const normalizedHost = host.includes(":") ? `[${host.replace(/^\[|\]$/gu, "")}]` : host;
    const auth = secret ? { username: username as string, password: password as string } : {};
    return Object.freeze({
      browser: Object.freeze({ server: `${protocol}://${normalizedHost}:${binding.port}`, ...auth }),
      captcha: Object.freeze({ protocol, host: host.replace(/^\[|\]$/gu, ""), port: binding.port, ...auth }),
    });
  } catch (error) {
    if (error instanceof FulfillmentSecretResolutionError) throw error;
    const code = errorCode(error);
    if (["EAGAIN", "EBUSY", "EIO", "EMFILE", "ENFILE", "ETIMEDOUT"].includes(code)) throw new FulfillmentSecretResolutionError("FULFILLMENT_SECRET_BACKEND_TRANSIENT", "TRANSIENT");
    if (["EACCES", "EPERM"].includes(code)) throw new FulfillmentSecretResolutionError("FULFILLMENT_SECRET_ACCESS_DENIED", "DETERMINISTIC");
    if (["ENOENT", "ENOTDIR"].includes(code)) throw new FulfillmentSecretResolutionError("FULFILLMENT_SECRET_REGISTRY_MISSING", "DETERMINISTIC");
    throw new FulfillmentSecretResolutionError("FULFILLMENT_SECRET_REGISTRY_INVALID", "DETERMINISTIC");
  }
}

async function readRegistry(path: string, read: SecretRead) { const parsed = JSON.parse(await read(path, "utf8")); if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) fail("FULFILLMENT_SECRET_REGISTRY_INVALID"); return parsed as Record<string, unknown>; }
function record(value: unknown): Record<string, unknown> { if (!value || typeof value !== "object" || Array.isArray(value)) fail("FULFILLMENT_SECRET_RECORD_MISSING"); return value as Record<string, unknown>; }
function exactLoginIdentifier(value: unknown) { if (typeof value !== "string" || !value.trim() || value.length > 200 || /[\r\n]/u.test(value)) fail("FULFILLMENT_LOGIN_IDENTIFIER_SECRET_INVALID"); return value.trim(); }
function fail(code: string): never { throw new FulfillmentSecretResolutionError(code, "DETERMINISTIC"); }
function errorCode(error: unknown) { return typeof error === "object" && error !== null && "code" in error && typeof error.code === "string" ? error.code : "UNKNOWN"; }
