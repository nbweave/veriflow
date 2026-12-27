import { createHash, randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { chmod, chown, mkdir, open, rename, stat, unlink } from "node:fs/promises";
import { basename, join } from "node:path";

type SecretRecord = Record<string, unknown>;
export type FlatSecretKind = "proxies" | "emails" | "site_accounts" | "user_totp" | "platform_auth" | "registration_provisioning";

export interface WordPressApplicationPasswordSecret {
  kind: "wordpress_application_password";
  username: string;
  applicationPassword: string;
}

export type CmsRuntimeCredentialSecret = WordPressApplicationPasswordSecret;

export interface SiteAccountPasswordSecret {
  kind: "site_account_password";
  siteId: string;
  emailAccountId: string;
  password: string;
  loginIdentifier?: string;
  legacyMailboxPassword?: boolean;
}
export interface PlatformAuthStateSecret {
  kind: "platform_auth_state";
  siteId: string;
  credentialId: string;
  storageState: unknown;
}

export class CmsCredentialSecretError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
  }
}

export class SecretStoreError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
  }
}

export function secretRef(prefix: string, parts: Array<string | number | undefined | null>) {
  const digest = createHash("sha256")
    .update(parts.filter((part) => part !== undefined && part !== null).join("|"))
    .digest("hex")
    .slice(0, 24);
  return `${prefix}_${digest}`;
}

export async function upsertSecret(kind: FlatSecretKind, ref: string, value: SecretRecord) {
  const path = secretPath(kind);
  await mutateSecrets(path, (existing) => {
    existing[ref] = value;
  });
}

export async function deleteSecret(kind: FlatSecretKind, ref: string) {
  const path = secretPath(kind);
  let deleted = false;
  await mutateSecrets(path, (existing) => {
    if (!(ref in existing)) return;
    delete existing[ref];
    deleted = true;
  });
  return deleted;
}

export async function readSecret<T extends SecretRecord>(kind: FlatSecretKind, ref?: string | null): Promise<T | null> {
  if (!ref) return null;
  const existing = await readSecrets(secretPath(kind));
  return (existing[ref] as T | undefined) ?? null;
}

export async function writePlatformAuthState(ref: string, binding: { siteId: string; credentialId: string }, storageState: unknown) {
  if (!/^platform_auth_[a-f0-9]{24}$/.test(ref)) throw new SecretStoreError("platform_auth_ref_invalid", "Platform auth state reference is invalid");
  if (!binding.siteId || !binding.credentialId) throw new SecretStoreError("platform_auth_binding_invalid", "Platform auth state binding is invalid");
  await upsertSecret("platform_auth", ref, { kind: "platform_auth_state", siteId: binding.siteId, credentialId: binding.credentialId, storageState });
}

export async function readPlatformAuthState(ref: string | null | undefined, binding: { siteId: string; credentialId: string }) {
  const record = await readSecret<PlatformAuthStateSecret & SecretRecord>("platform_auth", ref);
  if (!record || record.kind !== "platform_auth_state" || record.siteId !== binding.siteId || record.credentialId !== binding.credentialId) {
    throw new SecretStoreError("platform_auth_state_unavailable", "Platform auth state is unavailable or has a different binding");
  }
  return record.storageState;
}

/**
 * Loads one immutable registry snapshot and returns an async-compatible reader.
 * Bulk readiness scans must use this instead of reparsing the same registry for
 * every reference. The snapshot remains internal to the returned closure.
 */
export async function createSecretSnapshotReader<T extends SecretRecord>(kind: FlatSecretKind) {
  const existing = await readSecrets(secretPath(kind));
  return async (ref: string): Promise<T | null> => (existing[ref] as T | undefined) ?? null;
}

export function createSiteAccountPassword(forbiddenPassword?: string | null) {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    // Twenty characters fit older registration forms with short maximums;
    // the fixed classes satisfy common policies and the random suffix still
    // contributes 96 bits of entropy without whitespace or shell metacharacters.
    const candidate = `Aa1!${randomBytes(12).toString("base64url")}`;
    if (!forbiddenPassword || candidate !== forbiddenPassword) return candidate;
  }
  throw new SecretStoreError("site_account_password_generation_failed", "A distinct site-account password could not be generated");
}

export async function provisionSiteAccountPassword(
  ref: string,
  binding: { siteId: string; emailAccountId: string },
  forbiddenPassword?: string | null
) {
  assertSiteAccountSecretRef(ref);
  const siteId = normalizeSiteAccountBinding(binding.siteId, "site");
  const emailAccountId = normalizeSiteAccountBinding(binding.emailAccountId, "email account");
  const password = createSiteAccountPassword(forbiddenPassword);
  await upsertSecret("site_accounts", ref, {
    kind: "site_account_password",
    siteId,
    emailAccountId,
    password
  });
  return password;
}

export async function createOrReadSiteAccountPassword(
  ref: string,
  binding: { siteId: string; emailAccountId: string },
  forbiddenPassword?: string | null
): Promise<{ password: string; created: boolean }> {
  assertSiteAccountSecretRef(ref);
  const siteId = normalizeSiteAccountBinding(binding.siteId, "site");
  const emailAccountId = normalizeSiteAccountBinding(binding.emailAccountId, "email account");
  const path = secretPath("site_accounts");
  const directory = join(path, "..");
  await prepareSecretDirectory(directory);
  const release = await acquireFileLock(`${path}.lock`);
  try {
    const existing = await readSecrets(path);
    if (Object.hasOwn(existing, ref)) {
      return {
        password: validateSiteAccountPasswordRecord(
          existing[ref],
          { siteId, emailAccountId },
          forbiddenPassword
        ),
        created: false
      };
    }

    const password = createSiteAccountPassword(forbiddenPassword);
    existing[ref] = {
      kind: "site_account_password",
      siteId,
      emailAccountId,
      password
    };
    await atomicWrite(path, `${JSON.stringify(existing, null, 2)}\n`);
    return { password, created: true };
  } finally {
    await release();
  }
}

/** Clean pre-submit primitive: its private record has no SiteAccountCredential dependency. */
export type RegistrationProvisioningSecretBinding = { domain: string; siteId: string; emailAccountId: string | null; registrationPlanHash: string; bindingHash: string; ownerIdentity: string; leaseId: string | null; receiptId: string | null };

export async function createOrReadRegistrationProvisioningSecret(ref: string, binding: RegistrationProvisioningSecretBinding, loginIdentifier: string) {
  if (!/^registration_provisioning_[a-f0-9]{24}$/.test(ref) || !/^[a-z][a-z0-9]{5,31}$/.test(loginIdentifier)) throw new SecretStoreError("registration_provisioning_input_invalid", "Registration provisioning input is invalid");
  const path = secretPath("registration_provisioning"); await prepareSecretDirectory(join(path, ".."));
  const release = await acquireFileLock(`${path}.lock`);
  try {
    const existing = await readSecrets(path), prior = existing[ref];
    if (prior) {
      if (prior.kind !== "registration_provisioning_password" || prior.domain !== binding.domain || prior.siteId !== binding.siteId || prior.emailAccountId !== binding.emailAccountId || prior.registrationPlanHash !== binding.registrationPlanHash || prior.bindingHash !== binding.bindingHash || prior.ownerIdentity !== binding.ownerIdentity || prior.leaseId !== binding.leaseId || prior.receiptId !== binding.receiptId || prior.loginIdentifier !== loginIdentifier || !isValidSiteAccountPassword(String(prior.password ?? ""))) throw new SecretStoreError("registration_provisioning_binding_mismatch", "Registration provisioning record does not match its immutable binding");
      return { secretRef: ref, created: false };
    }
    if (Object.values(existing).some((record: any) => record?.kind === "registration_provisioning_password" && record.loginIdentifier === loginIdentifier)) throw new SecretStoreError("registration_provisioning_identifier_collision", "Registration provisioning identifier already belongs to another immutable binding");
    existing[ref] = { kind: "registration_provisioning_password", ...binding, loginIdentifier, password: createSiteAccountPassword() };
    await atomicWrite(path, `${JSON.stringify(existing, null, 2)}\n`); return { secretRef: ref, created: true };
  } finally { await release(); }
}

/** Read-only readiness check for a prepared bundle; never returns password material. */
export async function registrationProvisioningSecretReady(ref: string, binding: RegistrationProvisioningSecretBinding, loginIdentifier: string) {
  const record = await readSecret<SecretRecord>("registration_provisioning", ref);
  return Boolean(record && record.kind === "registration_provisioning_password" && record.domain === binding.domain && record.siteId === binding.siteId && record.emailAccountId === binding.emailAccountId && record.registrationPlanHash === binding.registrationPlanHash && record.bindingHash === binding.bindingHash && record.ownerIdentity === binding.ownerIdentity && record.leaseId === binding.leaseId && record.receiptId === binding.receiptId && record.loginIdentifier === loginIdentifier && isValidSiteAccountPassword(String(record.password ?? "")));
}

export async function readSiteAccountPassword(
  ref: string,
  binding: { siteId: string; emailAccountId: string },
  forbiddenPassword?: string | null
) {
  assertSiteAccountSecretRef(ref);
  const expectedSiteId = normalizeSiteAccountBinding(binding.siteId, "site");
  const expectedEmailAccountId = normalizeSiteAccountBinding(binding.emailAccountId, "email account");
  const record = await readSecret<SecretRecord>("site_accounts", ref);
  if (!record) throw new SecretStoreError("site_account_secret_not_found", "Site-account secret reference is not provisioned");
  return validateSiteAccountPasswordRecord(
    record,
    { siteId: expectedSiteId, emailAccountId: expectedEmailAccountId },
    forbiddenPassword
  );
}

function validateSiteAccountPasswordRecord(
  record: unknown,
  binding: { siteId: string; emailAccountId: string },
  forbiddenPassword?: string | null
) {
  if (!record || typeof record !== "object" || Array.isArray(record)) {
    throw new SecretStoreError("site_account_secret_binding_mismatch", "Site-account secret material does not match its database binding");
  }
  const secret = record as SecretRecord;
  const fields = Object.keys(record);
  const legacyMailboxPassword = secret.legacyMailboxPassword === true;
  const allowedFields = ["kind", "siteId", "emailAccountId", "password", "legacyMailboxPassword"];
  if (
    fields.some((field) => !allowedFields.includes(field)) ||
    !fields.includes("kind") ||
    !fields.includes("siteId") ||
    !fields.includes("emailAccountId") ||
    !fields.includes("password") ||
    (fields.includes("legacyMailboxPassword") && typeof secret.legacyMailboxPassword !== "boolean") ||
    secret.kind !== "site_account_password" ||
    secret.siteId !== binding.siteId ||
    secret.emailAccountId !== binding.emailAccountId
  ) {
    throw new SecretStoreError("site_account_secret_binding_mismatch", "Site-account secret material does not match its database binding");
  }
  const password = typeof secret.password === "string" ? secret.password : "";
  if (!legacyMailboxPassword && !isValidSiteAccountPassword(password)) {
    throw new SecretStoreError("site_account_secret_shape_invalid", "Site-account password has an unsupported shape");
  }
  if (forbiddenPassword && password === forbiddenPassword && !legacyMailboxPassword) {
    throw new SecretStoreError("site_account_password_matches_mailbox", "Site-account password must not reuse the mailbox password");
  }
  return password;
}

export async function provisionUserTotpSecret(binding: string, base32: string) {
  const normalizedBinding = binding.trim().toLowerCase();
  if (!normalizedBinding || normalizedBinding.length > 320) {
    throw new SecretStoreError("totp_binding_invalid", "TOTP secret binding is invalid");
  }
  const normalizedSecret = normalizeTotpBase32(base32);
  const ref = secretRef("totp", [normalizedBinding, normalizedSecret]);
  await upsertSecret("user_totp", ref, { kind: "totp_base32", base32: normalizedSecret });
  return ref;
}

export async function readUserTotpSecret(ref?: string | null, legacyPlaintext?: string | null) {
  if (!ref) return legacyPlaintext ? normalizeTotpBase32(legacyPlaintext) : null;
  if (!/^totp_[a-f0-9]{24}$/.test(ref)) {
    throw new SecretStoreError("totp_secret_ref_unsupported", "TOTP secret reference is invalid");
  }
  const record = await readSecret<SecretRecord>("user_totp", ref);
  if (!record) throw new SecretStoreError("totp_secret_not_found", "TOTP secret reference is not provisioned");
  const fields = Object.keys(record);
  if (fields.length !== 2 || !fields.includes("kind") || !fields.includes("base32") || record.kind !== "totp_base32") {
    throw new SecretStoreError("totp_secret_shape_invalid", "TOTP secret record has an unsupported shape");
  }
  if (typeof record.base32 !== "string") {
    throw new SecretStoreError("totp_secret_shape_invalid", "TOTP secret record has an unsupported shape");
  }
  return normalizeTotpBase32(record.base32);
}

export async function readCmsCredentialSecret(
  ref?: string | null,
  expected?: { cmsFamily: string; authMethod: string; version: number },
  options: { path?: string; enforcePrivateMode?: boolean } = {}
): Promise<CmsRuntimeCredentialSecret> {
  const match = ref?.match(/^secret:\/\/site-credentials\/(sc_[A-Za-z0-9_-]{16,80})\/versions\/([1-9][0-9]{0,8})$/);
  if (!ref || !match) {
    throw new CmsCredentialSecretError("cms_secret_ref_unsupported", "CMS credential must use a local secret:// reference");
  }
  const path = options.path ?? join(process.env.SECRETS_DIR ?? "/app/storage/secrets", "site_credentials.json");
  let handle;
  try {
    handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  } catch (error) {
    throw new CmsCredentialSecretError("cms_secret_file_unavailable", "CMS credential file is unavailable");
  }
  let registry: unknown;
  try {
    const metadata = await handle.stat();
    if (!metadata.isFile() || metadata.size > 20 * 1024 * 1024) {
      throw new CmsCredentialSecretError("cms_secret_file_invalid", "CMS credential file must be a regular file no larger than 20 MiB");
    }
    if (options.enforcePrivateMode !== false && process.platform !== "win32" && (metadata.mode & 0o077) !== 0) {
      throw new CmsCredentialSecretError("cms_secret_file_permissions", "CMS credential file must not be readable by group or other users");
    }
    registry = JSON.parse(await handle.readFile("utf8"));
  } catch (error) {
    if (error instanceof CmsCredentialSecretError) throw error;
    throw new CmsCredentialSecretError("cms_secret_file_parse", "CMS credential file is not valid JSON");
  } finally {
    await handle.close().catch(() => undefined);
  }
  if (!registry || typeof registry !== "object" || Array.isArray(registry)
    || (registry as Record<string, unknown>).schemaVersion !== 1) {
    throw new CmsCredentialSecretError("cms_secret_registry_invalid", "CMS credential registry must use schemaVersion 1");
  }
  const credentials = (registry as Record<string, unknown>).credentials;
  const credential = objectRecord(credentials)?.[match[1]];
  const versions = objectRecord(credential)?.versions;
  const raw = objectRecord(versions)?.[match[2]];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new CmsCredentialSecretError("cms_secret_not_found", "CMS credential reference is not provisioned");
  }
  const record = raw as Record<string, unknown>;
  const expectedVersion = Number(match[2]);
  if (!expected || expected.cmsFamily !== "wordpress" || expected.authMethod !== "application_password"
    || expected.version !== expectedVersion || record.cmsFamily !== expected.cmsFamily || record.authMethod !== expected.authMethod) {
    throw new CmsCredentialSecretError("cms_secret_binding_mismatch", "CMS credential material does not match its database binding");
  }
  const unknownFields = Object.keys(record).filter((field) => !["cmsFamily", "authMethod", "material"].includes(field));
  const material = objectRecord(record.material);
  if (unknownFields.length || !material) {
    throw new CmsCredentialSecretError("cms_secret_shape_invalid", "CMS credential has an unsupported or ambiguous shape");
  }
  const materialUnknownFields = Object.keys(material).filter((field) => !["username", "applicationPassword"].includes(field));
  if (materialUnknownFields.length) {
    throw new CmsCredentialSecretError("cms_secret_shape_invalid", "CMS credential material contains unsupported fields");
  }
  const username = typeof material.username === "string" ? material.username.trim() : "";
  const applicationPassword = typeof material.applicationPassword === "string"
    ? material.applicationPassword.replace(/\s+/g, "")
    : "";
  if (!username || username.length > 200 || /[\r\n:]/.test(username)) {
    throw new CmsCredentialSecretError("cms_secret_username_invalid", "WordPress credential username is invalid");
  }
  if (!applicationPassword || applicationPassword.length > 500 || /[\r\n]/.test(applicationPassword)) {
    throw new CmsCredentialSecretError("cms_secret_password_invalid", "WordPress application password is invalid");
  }
  return { kind: "wordpress_application_password", username, applicationPassword };
}

function objectRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function secretPath(kind: FlatSecretKind) {
  return join(process.env.SECRETS_DIR ?? "/app/storage/secrets", `${kind}.json`);
}

function normalizeTotpBase32(value: string) {
  const normalized = value.replace(/\s+/g, "").replace(/=+$/, "").toUpperCase();
  if (normalized.length < 16 || normalized.length > 256 || !/^[A-Z2-7]+$/.test(normalized)) {
    throw new SecretStoreError("totp_secret_invalid", "TOTP secret must be valid base32 material");
  }
  return normalized;
}

function assertSiteAccountSecretRef(ref: string) {
  if (!/^site_account_[a-f0-9]{24}$/.test(ref)) {
    throw new SecretStoreError("site_account_secret_ref_unsupported", "Site-account secret reference is invalid");
  }
}

function normalizeSiteAccountBinding(value: string, label: string) {
  const normalized = value.trim();
  if (!normalized || normalized.length > 191 || /[\r\n]/.test(normalized)) {
    throw new SecretStoreError("site_account_binding_invalid", `Site-account ${label} binding is invalid`);
  }
  return normalized;
}

function isValidSiteAccountPassword(password: string) {
  return password.length >= 16 && password.length <= 128 &&
    /[A-Z]/.test(password) && /[a-z]/.test(password) && /[0-9]/.test(password) &&
    /[^A-Za-z0-9]/.test(password) && !/[\s\r\n]/.test(password);
}

async function readSecrets(path: string): Promise<Record<string, SecretRecord>> {
  let handle;
  try {
    handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  } catch (error) {
    if (isErrorCode(error, "ENOENT")) return {};
    throw new SecretStoreError("secret_registry_unavailable", "Secret registry file is unavailable");
  }
  try {
    const metadata = await handle.stat();
    if (!metadata.isFile() || metadata.size > 20 * 1024 * 1024) {
      throw new SecretStoreError("secret_registry_invalid", "Secret registry must be a regular file no larger than 20 MiB");
    }
    if (process.platform !== "win32" && !privateRegistryPermissions(path, metadata.mode, metadata.gid)) {
      throw new SecretStoreError("secret_registry_permissions", "Secret registry permissions do not match its private reader contract");
    }
    const parsed = JSON.parse(await handle.readFile("utf8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new SecretStoreError("secret_registry_invalid", "Secret registry must contain a JSON object");
    }
    return parsed as Record<string, SecretRecord>;
  } catch (error) {
    if (error instanceof SecretStoreError) throw error;
    throw new SecretStoreError("secret_registry_corrupt", "Secret registry is unreadable or contains invalid JSON");
  } finally {
    await handle.close().catch(() => undefined);
  }
}

async function mutateSecrets(path: string, mutation: (existing: Record<string, SecretRecord>) => void): Promise<void> {
  const directory = join(path, "..");
  await prepareSecretDirectory(directory);
  const release = await acquireFileLock(`${path}.lock`);
  try {
    const existing = await readSecrets(path);
    mutation(existing);
    await atomicWrite(path, `${JSON.stringify(existing, null, 2)}\n`);
  } finally {
    await release();
  }
}

async function atomicWrite(path: string, content: string): Promise<void> {
  const temporary = `${path}.${process.pid}.${Date.now()}.tmp`;
  let handle;
  try {
    handle = await open(temporary, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
    await handle.writeFile(content, "utf8");
    await handle.sync();
    await handle.close();
    handle = undefined;
    const readerGid = workerSecretReaderGid();
    if (readerGid !== null && workerReadableRegistry(path)) {
      await chown(temporary, process.getuid?.() ?? 0, readerGid);
      await chmod(temporary, 0o640);
    }
    await rename(temporary, path);
    const directoryHandle = await open(join(path, ".."), constants.O_RDONLY);
    try {
      await directoryHandle.sync();
    } finally {
      await directoryHandle.close();
    }
  } catch (error) {
    await handle?.close().catch(() => undefined);
    await unlink(temporary).catch(() => undefined);
    throw new SecretStoreError("secret_registry_write_failed", "Secret registry update could not be committed atomically");
  }
}

async function prepareSecretDirectory(directory: string) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const readerGid = workerSecretReaderGid();
  if (readerGid === null) return chmod(directory, 0o700);
  await chown(directory, process.getuid?.() ?? 0, readerGid);
  await chmod(directory, 0o750);
}

function workerSecretReaderGid() {
  const raw = process.env.WORKER_SECRET_READER_GID?.trim();
  if (!raw || !/^\d{1,10}$/u.test(raw)) return null;
  const value = Number(raw);
  return Number.isSafeInteger(value) && value >= 0 && value <= 2_147_483_647 ? value : null;
}

function workerReadableRegistry(path: string) {
  return ["emails.json", "proxies.json", "registration_provisioning.json", "site_accounts.json"].includes(basename(path));
}

function privateRegistryPermissions(path: string, mode: number, gid: number) {
  const readerGid = workerSecretReaderGid();
  if (readerGid !== null && workerReadableRegistry(path)) return (mode & 0o777) === 0o640 && gid === readerGid;
  return (mode & 0o077) === 0;
}

async function acquireFileLock(path: string): Promise<() => Promise<void>> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try {
      const handle = await open(path, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
      await handle.writeFile(`${process.pid}\n`, "utf8");
      return async () => {
        await handle.close().catch(() => undefined);
        await unlink(path).catch(() => undefined);
      };
    } catch (error) {
      if (!isErrorCode(error, "EEXIST")) {
        throw new SecretStoreError("secret_registry_lock_failed", "Secret registry lock could not be created");
      }
      const metadata = await stat(path).catch(() => null);
      if (metadata && Date.now() - metadata.mtimeMs > 30_000) {
        await unlink(path).catch(() => undefined);
        continue;
      }
      await delay(20);
    }
  }
  throw new SecretStoreError("secret_registry_lock_timeout", "Secret registry is busy; retry the operation");
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function isErrorCode(error: unknown, code: string): boolean {
  return Boolean(error && typeof error === "object" && "code" in error && (error as { code?: string }).code === code);
}

/** Narrow mapped custody for a server-authenticated SUBMITTED proof intake.
 * Does not read/export the source registry and never overwrites destination bytes. */
export async function installMappedSubmittedProofSecret(ref: string, binding: RegistrationProvisioningSecretBinding, loginIdentifier: string, password: string) {
  if (!/^registration_provisioning_[a-f0-9]{24}$/.test(ref) || !/^[a-z][a-z0-9]{5,31}$/.test(loginIdentifier)
    || !isValidSiteAccountPassword(password)) throw new SecretStoreError("submitted_proof_secret_invalid", "Submitted proof private custody is invalid");
  const path = secretPath("registration_provisioning"); await prepareSecretDirectory(join(path, ".."));
  const release = await acquireFileLock(`${path}.lock`);
  try {
    const existing = await readSecrets(path);
    if (Object.hasOwn(existing, ref)) throw new SecretStoreError("submitted_proof_custody_exists", "Submitted proof private custody already exists");
    existing[ref] = { kind: "registration_provisioning_password", ...binding, loginIdentifier, password };
    await atomicWrite(path, `${JSON.stringify(existing, null, 2)}\n`);
  } finally { await release(); }
}
