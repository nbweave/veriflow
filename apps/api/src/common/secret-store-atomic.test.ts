import { mkdtemp, readFile, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createSecretSnapshotReader,
  createOrReadRegistrationProvisioningSecret,
  provisionUserTotpSecret,
  provisionSiteAccountPassword,
  readSecret,
  readSiteAccountPassword,
  readUserTotpSecret,
  SecretStoreError,
  upsertSecret
} from "./secret-store";

const originalSecretsDir = process.env.SECRETS_DIR;
const originalWorkerSecretReaderGid = process.env.WORKER_SECRET_READER_GID;

afterEach(() => {
  if (originalSecretsDir === undefined) delete process.env.SECRETS_DIR;
  else process.env.SECRETS_DIR = originalSecretsDir;
  if (originalWorkerSecretReaderGid === undefined) delete process.env.WORKER_SECRET_READER_GID;
  else process.env.WORKER_SECRET_READER_GID = originalWorkerSecretReaderGid;
});

describe("atomic secret store", () => {
  it("creates one opaque pre-submit password record without a SiteAccountCredential dependency", async () => {
    const directory = await mkdtemp(join(tmpdir(), "veriflow-registration-provisioning-"));
    process.env.SECRETS_DIR = directory;
    const ref = "registration_provisioning_000000000000000000000000";
    const binding = { domain: "directory-fixture-a.example", siteId: "site-1", emailAccountId: "mailbox-1", registrationPlanHash: "a".repeat(64), bindingHash: "b".repeat(64), ownerIdentity: "owner-1", leaseId: "lease-1", receiptId: "receipt-1" };
    await expect(createOrReadRegistrationProvisioningSecret(ref, binding, "al123456")).resolves.toEqual({ secretRef: ref, created: true });
    await expect(createOrReadRegistrationProvisioningSecret(ref, binding, "al123456")).resolves.toEqual({ secretRef: ref, created: false });
    const content = await readFile(join(directory, "registration_provisioning.json"), "utf8");
    expect(content).toContain("registration_provisioning_password"); expect(content).not.toContain("SiteAccountCredential");
  });
  it("serves bulk reads from one immutable registry snapshot", async () => {
    const directory = await mkdtemp(join(tmpdir(), "veriflow-secret-snapshot-"));
    process.env.SECRETS_DIR = directory;
    await upsertSecret("emails", "first", { password: "first-password" });

    const snapshot = await createSecretSnapshotReader<{ password: string }>("emails");
    await upsertSecret("emails", "second", { password: "second-password" });

    await expect(snapshot("first")).resolves.toEqual({ password: "first-password" });
    await expect(snapshot("second")).resolves.toBeNull();
    await expect(readSecret<{ password: string }>("emails", "second"))
      .resolves.toEqual({ password: "second-password" });
  });

  it("preserves concurrent writes and uses private file permissions", async () => {
    const directory = await mkdtemp(join(tmpdir(), "veriflow-secrets-"));
    process.env.SECRETS_DIR = directory;

    await Promise.all(
      Array.from({ length: 20 }, (_, index) => upsertSecret("emails", `ref_${index}`, { value: index }))
    );

    for (let index = 0; index < 20; index += 1) {
      await expect(readSecret<{ value: number }>("emails", `ref_${index}`)).resolves.toEqual({ value: index });
    }
    expect((await stat(join(directory, "emails.json"))).mode & 0o077).toBe(0);
  });

  it.each(["site_accounts", "proxies"] as const)("preserves the worker-reader group contract for %s across atomic registry updates", async (registry) => {
    const directory = await mkdtemp(join(tmpdir(), "veriflow-shared-secrets-"));
    process.env.SECRETS_DIR = directory;
    process.env.WORKER_SECRET_READER_GID = String(process.getgid?.() ?? 0);

    await upsertSecret(registry, "worker-readable-ref", { password: "first-password" });
    await upsertSecret(registry, "worker-readable-ref", { password: "second-password" });

    const directoryStat = await stat(directory);
    const registryStat = await stat(join(directory, `${registry}.json`));
    expect(directoryStat.mode & 0o777).toBe(0o750);
    expect(registryStat.mode & 0o777).toBe(0o640);
    expect(registryStat.gid).toBe(Number(process.env.WORKER_SECRET_READER_GID));
    await expect(readSecret<{ password: string }>(registry, "worker-readable-ref")).resolves.toEqual({ password: "second-password" });
  });

  it("fails closed on corruption and does not overwrite the registry", async () => {
    const directory = await mkdtemp(join(tmpdir(), "veriflow-secrets-"));
    const path = join(directory, "proxies.json");
    process.env.SECRETS_DIR = directory;
    await writeFile(path, "{broken", { mode: 0o600 });

    await expect(upsertSecret("proxies", "ref", { password: "canary" })).rejects.toMatchObject({
      code: "secret_registry_corrupt"
    } satisfies Partial<SecretStoreError>);
    await expect(readFile(path, "utf8")).resolves.toBe("{broken");
  });

  it("stores TOTP material in a private dedicated registry and resolves only its opaque ref", async () => {
    const directory = await mkdtemp(join(tmpdir(), "veriflow-totp-secrets-"));
    process.env.SECRETS_DIR = directory;
    const secret = "JBSWY3DPEHPK3PXP";

    const ref = await provisionUserTotpSecret("Admin@Example.com", secret);

    expect(ref).toMatch(/^totp_[a-f0-9]{24}$/);
    expect(ref).not.toContain(secret);
    await expect(readUserTotpSecret(ref, "LEGACYSHOULDNOTBEUSED")).resolves.toBe(secret);
    const registryPath = join(directory, "user_totp.json");
    expect((await stat(directory)).mode & 0o077).toBe(0);
    expect((await stat(registryPath)).mode & 0o077).toBe(0);
    expect(await readFile(registryPath, "utf8")).toContain(secret);
  });

  it("supports legacy plaintext only when no ref exists and fails closed for unresolved refs", async () => {
    const directory = await mkdtemp(join(tmpdir(), "veriflow-totp-legacy-"));
    process.env.SECRETS_DIR = directory;

    await expect(readUserTotpSecret(null, "jbsw y3dp ehpk 3pxp")).resolves.toBe("JBSWY3DPEHPK3PXP");
    await expect(readUserTotpSecret("totp_000000000000000000000000", "JBSWY3DPEHPK3PXP"))
      .rejects.toMatchObject({ code: "totp_secret_not_found" });
  });

  it("refuses a symlinked TOTP registry", async () => {
    const directory = await mkdtemp(join(tmpdir(), "veriflow-totp-symlink-"));
    const target = join(directory, "target.json");
    process.env.SECRETS_DIR = directory;
    await writeFile(target, "{}\n", { mode: 0o600 });
    await symlink(target, join(directory, "user_totp.json"));

    await expect(readUserTotpSecret("totp_000000000000000000000000"))
      .rejects.toMatchObject({ code: "secret_registry_unavailable" });
  });

  it("stores a distinct site-account password in its private registry and binds it to site and mailbox", async () => {
    const directory = await mkdtemp(join(tmpdir(), "veriflow-site-account-secrets-"));
    process.env.SECRETS_DIR = directory;
    const ref = "site_account_000000000000000000000000";
    const binding = { siteId: "site-1", emailAccountId: "email-1" };
    const mailboxPassword = "Mailbox-password-that-must-not-be-reused!1";

    const password = await provisionSiteAccountPassword(ref, binding, mailboxPassword);

    expect(password).not.toBe(mailboxPassword);
    expect(password).toHaveLength(20);
    expect(password).toMatch(/[A-Z]/);
    expect(password).toMatch(/[a-z]/);
    expect(password).toMatch(/[0-9]/);
    expect(password).toMatch(/[^A-Za-z0-9]/);
    await expect(readSiteAccountPassword(ref, binding, mailboxPassword)).resolves.toBe(password);
    await expect(readSiteAccountPassword(ref, { ...binding, siteId: "site-2" }, mailboxPassword))
      .rejects.toMatchObject({ code: "site_account_secret_binding_mismatch" });
    const registryPath = join(directory, "site_accounts.json");
    expect((await stat(registryPath)).mode & 0o077).toBe(0);
    expect(await readFile(registryPath, "utf8")).not.toContain(mailboxPassword);
  });

  it("fails closed when a persisted site-account password equals the mailbox password", async () => {
    const directory = await mkdtemp(join(tmpdir(), "veriflow-site-account-reuse-"));
    process.env.SECRETS_DIR = directory;
    const ref = "site_account_111111111111111111111111";
    const binding = { siteId: "site-1", emailAccountId: "email-1" };
    const password = await provisionSiteAccountPassword(ref, binding);

    await expect(readSiteAccountPassword(ref, binding, password))
      .rejects.toMatchObject({ code: "site_account_password_matches_mailbox" });
  });

  it("allows explicitly backfilled legacy site-account records that reused the mailbox password", async () => {
    const directory = await mkdtemp(join(tmpdir(), "veriflow-site-account-legacy-"));
    process.env.SECRETS_DIR = directory;
    const ref = "site_account_222222222222222222222222";
    const binding = { siteId: "site-1", emailAccountId: "email-1" };
    const mailboxPassword = "oldmailpass1";

    await upsertSecret("site_accounts", ref, {
      kind: "site_account_password",
      siteId: binding.siteId,
      emailAccountId: binding.emailAccountId,
      password: mailboxPassword,
      legacyMailboxPassword: true
    });

    await expect(readSiteAccountPassword(ref, binding, mailboxPassword)).resolves.toBe(mailboxPassword);
  });
});
