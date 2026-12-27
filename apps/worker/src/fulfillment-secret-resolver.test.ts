import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { FulfillmentSecretResolutionError, resolveFulfillmentCredential, resolveFulfillmentProxy } from "./fulfillment-secret-resolver";

describe("fulfillment credential resolver", () => {
  it("resolves only an exact site/mailbox/recipient binding", async () => {
    const directory = await mkdtemp(join(tmpdir(), "fulfillment-secrets-"));
    await writeFile(join(directory, "site_accounts.json"), JSON.stringify({ "secret://site": { kind: "site_account_password", siteId: "site-1", emailAccountId: "mail-1", password: "bounded-password" } }));
    await writeFile(join(directory, "emails.json"), JSON.stringify({ "secret://mail": { email: "user@example.test", password: "mail-password" } }));
    const binding = { siteId: "site-1", credentialId: "credential-1", emailAccountId: "mail-1", email: "user@example.test", credentialSecretRef: "secret://site", emailSecretRef: "secret://mail" };
    await expect(resolveFulfillmentCredential(binding, directory)).resolves.toEqual({ loginIdentifier: "user@example.test", email: "user@example.test", password: "bounded-password" });
    await expect(resolveFulfillmentCredential({ ...binding, siteId: "site-2" }, directory)).rejects.toThrow("FULFILLMENT_CREDENTIAL_SECRET_BINDING_INVALID");
  });

  it("preserves an exact USERNAME existing-account identifier inside the secret boundary", async () => {
    const directory = await mkdtemp(join(tmpdir(), "fulfillment-secrets-"));
    await writeFile(join(directory, "site_accounts.json"), JSON.stringify({
      "secret://site": { kind: "site_account_password", siteId: "site-1", emailAccountId: "mail-1", loginIdentifier: "fixture-user", password: "bounded-password" },
    }));
    await writeFile(join(directory, "emails.json"), JSON.stringify({ "secret://mail": { email: "user@example.test", password: "mail-password" } }));

    await expect(resolveFulfillmentCredential({
      kind: "EXISTING_ACCOUNT", siteId: "site-1", credentialId: "credential-1", emailAccountId: "mail-1",
      email: "user@example.test", credentialSecretRef: "secret://site", emailSecretRef: "secret://mail", loginIdentifierRef: "USERNAME",
    }, directory)).resolves.toEqual({ loginIdentifier: "fixture-user", email: "user@example.test", password: "bounded-password" });
  });

  it("uses the same scoped boundary for fresh registration credentials", async () => {
    const directory = await mkdtemp(join(tmpdir(), "fulfillment-secrets-"));
    await writeFile(join(directory, "registration_provisioning.json"), JSON.stringify({
      registration_provisioning_000000000000000000000000: {
        kind: "registration_provisioning_password", domain: "site.test", siteId: "site-1", emailAccountId: "mail-1",
        registrationPlanHash: "plan-1", bindingHash: "binding-1", ownerIdentity: "owner-1", leaseId: "lease-1",
        receiptId: "receipt-1", loginIdentifier: "fixtureuser", password: "registration-password",
      },
    }));
    await writeFile(join(directory, "emails.json"), JSON.stringify({ "secret://mail": { email: "user@example.test", password: "mail-password" } }));
    const binding = {
      kind: "REGISTRATION_PROVISIONING" as const, siteId: "site-1", credentialId: "credential-1", emailAccountId: "mail-1",
      email: "user@example.test", credentialSecretRef: "registration_provisioning_000000000000000000000000", emailSecretRef: "secret://mail",
      domain: "site.test", registrationPlanHash: "plan-1", bindingHash: "binding-1", ownerIdentity: "owner-1", leaseId: "lease-1",
      receiptId: "receipt-1", loginIdentifier: "fixtureuser",
    };

    await expect(resolveFulfillmentCredential(binding, directory)).resolves.toEqual({
      loginIdentifier: "fixtureuser", email: "user@example.test", password: "registration-password",
    });
    await expect(resolveFulfillmentCredential({ ...binding, leaseId: "other-lease" }, directory)).rejects.toMatchObject({
      name: "FulfillmentSecretResolutionError", failureClass: "DETERMINISTIC", code: "FULFILLMENT_CREDENTIAL_SECRET_BINDING_INVALID",
    });
  });

  it("reads a registration-provisioned existing account through its immutable lineage", async () => {
    const directory = await mkdtemp(join(tmpdir(), "fulfillment-secrets-"));
    await writeFile(join(directory, "registration_provisioning.json"), JSON.stringify({
      registration_provisioning_000000000000000000000000: {
        kind: "registration_provisioning_password", domain: "site.test", siteId: "site-1", emailAccountId: "mail-1",
        registrationPlanHash: "plan-1", bindingHash: "binding-1", ownerIdentity: "owner-1", leaseId: "lease-1",
        receiptId: "receipt-1", loginIdentifier: "fixtureuser", password: "registration-password",
      },
    }));
    await writeFile(join(directory, "emails.json"), JSON.stringify({ "secret://mail": { email: "user@example.test", password: "mail-password" } }));
    const binding = {
      kind: "REGISTRATION_PROVISIONED_ACCOUNT" as const, siteId: "site-1", credentialId: "credential-1", emailAccountId: "mail-1",
      email: "user@example.test", credentialSecretRef: "registration_provisioning_000000000000000000000000", emailSecretRef: "secret://mail",
      domain: "site.test", registrationPlanHash: "plan-1", bindingHash: "binding-1", ownerIdentity: "owner-1", leaseId: "lease-1",
      receiptId: "receipt-1", loginIdentifier: "fixtureuser", loginIdentifierRef: "EMAIL" as const,
    };

    await expect(resolveFulfillmentCredential(binding, directory)).resolves.toEqual({
      loginIdentifier: "user@example.test", email: "user@example.test", password: "registration-password",
    });
    await expect(resolveFulfillmentCredential({ ...binding, loginIdentifierRef: "USERNAME" }, directory)).resolves.toEqual({
      loginIdentifier: "fixtureuser", email: "user@example.test", password: "registration-password",
    });
    await expect(resolveFulfillmentCredential({ ...binding, ownerIdentity: "other-owner" }, directory)).rejects.toMatchObject({
      name: "FulfillmentSecretResolutionError", code: "FULFILLMENT_CREDENTIAL_SECRET_BINDING_INVALID",
    });
  });

  it("resolves a Root1780 USERNAME login proof from only its original registration record, never the mailbox registry", async () => {
    const directory = await mkdtemp(join(tmpdir(), "fulfillment-secrets-"));
    await writeFile(join(directory, "registration_provisioning.json"), JSON.stringify({
      registration_provisioning_000000000000000000000000: {
        kind: "registration_provisioning_password", domain: "site.test", siteId: "site-1", emailAccountId: "mail-1",
        registrationPlanHash: "plan-1", bindingHash: "binding-1", ownerIdentity: "owner-1", leaseId: "lease-1",
        receiptId: "receipt-1", loginIdentifier: "fixtureuser", password: "registration-password",
      },
    }));
    await writeFile(join(directory, "emails.json"), JSON.stringify({ "secret://mail": { email: "user@example.test", password: "mail-password" } }));
    const reads: string[] = [];
    const read = async (path: string, encoding: "utf8") => { reads.push(path); return (await import("node:fs/promises")).readFile(path, encoding); };
    const proofBinding = {
      kind: "REGISTRATION_PROVISIONED_ACCOUNT" as const, siteId: "site-1", credentialId: "credential-1", emailAccountId: "mail-1",
      email: null, credentialSecretRef: "registration_provisioning_000000000000000000000000", emailSecretRef: null,
      domain: "site.test", registrationPlanHash: "plan-1", bindingHash: "binding-1", ownerIdentity: "owner-1", leaseId: "lease-1",
      receiptId: "receipt-1", loginIdentifier: "fixtureuser", loginIdentifierRef: "USERNAME" as const,
    };
    await expect(resolveFulfillmentCredential(proofBinding, directory, read)).resolves.toEqual({ loginIdentifier: "fixtureuser", email: null, password: "registration-password" });
    expect(reads).toEqual([join(directory, "registration_provisioning.json")]);
    // No alternate identifier: without an e-mail there is nothing to fall back to, and a wrong lineage still refuses.
    await expect(resolveFulfillmentCredential({ ...proofBinding, ownerIdentity: "other-owner" }, directory, read)).rejects.toMatchObject({ code: "FULFILLMENT_CREDENTIAL_SECRET_BINDING_INVALID" });
  });

  it("resolves a username-only registration credential without opening a mailbox registry", async () => {
    const directory = await mkdtemp(join(tmpdir(), "fulfillment-secrets-"));
    await writeFile(join(directory, "registration_provisioning.json"), JSON.stringify({
      registration_provisioning_111111111111111111111111: {
        kind: "registration_provisioning_password", domain: "site.test", siteId: "site-1", emailAccountId: null,
        registrationPlanHash: "plan-1", bindingHash: "binding-1", ownerIdentity: "owner-1", leaseId: null,
        receiptId: null, loginIdentifier: "fixtureuser", password: "registration-password",
      },
    }));
    const binding = {
      kind: "REGISTRATION_PROVISIONING" as const, siteId: "site-1", credentialId: "credential-1", emailAccountId: null,
      email: null, credentialSecretRef: "registration_provisioning_111111111111111111111111", emailSecretRef: null,
      domain: "site.test", registrationPlanHash: "plan-1", bindingHash: "binding-1", ownerIdentity: "owner-1", leaseId: null,
      receiptId: null, loginIdentifier: "fixtureuser",
    };

    await expect(resolveFulfillmentCredential(binding, directory)).resolves.toEqual({
      loginIdentifier: "fixtureuser", email: null, password: "registration-password",
    });
  });

  it("classifies access denial as deterministic without exposing secret values", async () => {
    const accessDenied = Object.assign(new Error("open '/private/registry': permission denied; bounded-password"), { code: "EACCES" });
    const binding = { siteId: "site-1", credentialId: "credential-1", emailAccountId: "mail-1", email: "user@example.test", credentialSecretRef: "secret://site", emailSecretRef: "secret://mail" };

    await expect(resolveFulfillmentCredential(binding, "/private/registry", async () => { throw accessDenied; })).rejects.toEqual(
      expect.objectContaining({ name: "FulfillmentSecretResolutionError", failureClass: "DETERMINISTIC", code: "FULFILLMENT_SECRET_ACCESS_DENIED", message: "FULFILLMENT_SECRET_ACCESS_DENIED" }),
    );
  });

  it("keeps a transient registry read failure recoverable", async () => {
    const unavailable = Object.assign(new Error("temporary backend failure"), { code: "EAGAIN" });
    const binding = { siteId: "site-1", credentialId: "credential-1", emailAccountId: "mail-1", email: "user@example.test", credentialSecretRef: "secret://site", emailSecretRef: "secret://mail" };

    await expect(resolveFulfillmentCredential(binding, "/private/registry", async () => { throw unavailable; })).rejects.toEqual(
      expect.objectContaining({ name: "FulfillmentSecretResolutionError", failureClass: "TRANSIENT", code: "FULFILLMENT_SECRET_BACKEND_TRANSIENT" }),
    );
    expect(FulfillmentSecretResolutionError).toBeTypeOf("function");
  });
});

describe("fulfillment proxy resolver", () => {
  it("turns one opaque proxy secret binding into Playwright and CAPTCHA contexts", async () => {
    const directory = await mkdtemp(join(tmpdir(), "fulfillment-proxy-"));
    await writeFile(join(directory, "proxies.json"), JSON.stringify({ "secret://proxy": { username: "proxy-user", password: "proxy-pass" } }));

    await expect(resolveFulfillmentProxy({
      proxyEndpointId: "proxy-1", leaseId: "lease-1", secretRef: "secret://proxy",
      protocol: "socks5", host: "2001:db8::1", port: 1080,
    }, directory)).resolves.toEqual({
      browser: { server: "socks5://[2001:db8::1]:1080", username: "proxy-user", password: "proxy-pass" },
      captcha: { protocol: "socks5", host: "2001:db8::1", port: 1080, username: "proxy-user", password: "proxy-pass" },
    });
  });

  it("fails closed when the opaque proxy secret is absent", async () => {
    const directory = await mkdtemp(join(tmpdir(), "fulfillment-proxy-"));
    await writeFile(join(directory, "proxies.json"), JSON.stringify({}));

    await expect(resolveFulfillmentProxy({
      proxyEndpointId: "proxy-1", leaseId: "lease-1", secretRef: "secret://missing", protocol: "http", host: "proxy.test", port: 8080,
    }, directory)).rejects.toMatchObject({ code: "FULFILLMENT_SECRET_RECORD_MISSING", failureClass: "DETERMINISTIC" });
  });
});
