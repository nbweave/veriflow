import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { verifySecretRegistry } from "./verify-secret-registry.mjs";

test("verifies opaque DB references without returning secret material", () => {
  const fixture = createFixture();
  try {
    const result = verifySecretRegistry(fixture.options);
    assert.deepEqual(result, { proxyRefs: 1, emailRefs: 1, totpRefs: 1, siteAccountRefs: 1, registrationProvisioningRefs: 1, fulfillmentAuthRefs: 1, localCmsRefs: 1 });
    assert.doesNotMatch(JSON.stringify(result), /password|applicationPassword|proxy-secret-value|CANARYTOTPSECRETVALUE/);
  } finally {
    fixture.cleanup();
  }
});

test("fails closed when a database reference is absent from the snapshot", () => {
  const fixture = createFixture();
  try {
    writePrivate(fixture.options.emailRefsPath, "email_missing\n");
    assert.throws(() => verifySecretRegistry(fixture.options), /email registry has 1 unresolved/);
  } finally {
    fixture.cleanup();
  }
});

test("fails closed when a user TOTP reference is absent from the snapshot", () => {
  const fixture = createFixture();
  try {
    writePrivate(fixture.options.totpRefsPath, "totp_000000000000000000000000\n");
    assert.throws(() => verifySecretRegistry(fixture.options), /user TOTP registry has 1 invalid or unresolved/);
  } finally {
    fixture.cleanup();
  }
});

test("fails closed when user TOTP material has an invalid shape", () => {
  const fixture = createFixture();
  try {
    writePrivate(join(fixture.options.registryDir, "user_totp.json"), JSON.stringify({
      totp_111111111111111111111111: { kind: "totp_base32", base32: "not-base32", token: "unexpected" }
    }));
    assert.throws(() => verifySecretRegistry(fixture.options), /user TOTP registry has 1 invalid or unresolved/);
  } finally {
    fixture.cleanup();
  }
});

test("fails closed when a site-account secret binding does not match the database", () => {
  const fixture = createFixture();
  try {
    writePrivate(join(fixture.options.registryDir, "site_accounts.json"), JSON.stringify({
      site_account_111111111111111111111111: {
        kind: "site_account_password",
        siteId: "site-other",
        emailAccountId: "email-1",
        password: "Aa1!site-account-secret"
      }
    }));
    assert.throws(() => verifySecretRegistry(fixture.options), /site-account registry has 1 invalid, mismatched or unresolved/);
  } finally {
    fixture.cleanup();
  }
});

test("accepts explicitly marked legacy site-account passwords", () => {
  const fixture = createFixture();
  try {
    writePrivate(join(fixture.options.registryDir, "site_accounts.json"), JSON.stringify({
      site_account_111111111111111111111111: {
        kind: "site_account_password",
        siteId: "site-1",
        emailAccountId: "email-1",
        password: "legacy-mailbox-password",
        legacyMailboxPassword: true
      }
    }));
    assert.equal(verifySecretRegistry(fixture.options).siteAccountRefs, 1);
  } finally {
    fixture.cleanup();
  }
});

test("fails closed when a referenced site-account registry is missing", () => {
  const fixture = createFixture();
  try {
    rmSync(join(fixture.options.registryDir, "site_accounts.json"));
    assert.throws(() => verifySecretRegistry(fixture.options), /site-account registry is missing/);
  } finally {
    fixture.cleanup();
  }
});

test("validates registration provisioning references separately from site-account credentials", () => {
  const fixture = createFixture();
  try {
    assert.equal(verifySecretRegistry(fixture.options).registrationProvisioningRefs, 1);
    writePrivate(fixture.options.registrationProvisioningRefsPath,
      `registration_provisioning_111111111111111111111111|wrong-site|email-1|example.test|${"a".repeat(64)}|${"b".repeat(64)}|owner-1|lease-1|receipt-1\n`);
    assert.throws(() => verifySecretRegistry(fixture.options), /registration provisioning registry has 1 invalid/);
  } finally {
    fixture.cleanup();
  }
});

test("validates a persisted typed-API credential against its immutable binding", () => {
  const fixture = createFixture();
  try {
    assert.equal(verifySecretRegistry(fixture.options).fulfillmentAuthRefs, 1);
    const entry = join(fixture.options.registryDir, "fulfillment_auth", `${fixture.fulfillmentAuthRef}.json`);
    const record = JSON.parse(readFileSync(entry, "utf8"));
    writePrivate(entry, JSON.stringify({ ...record, credentialRef: "wrong-credential" }));
    assert.throws(() => verifySecretRegistry(fixture.options), /fulfillment auth-state registry has 1 invalid/);
  } finally {
    fixture.cleanup();
  }
});

test("accepts what backup.sh accepts: a confirmed, submitted credential whose row now points at a later intent", () => {
  const fixture = createFixture();
  const refs = fixture.options.fulfillmentAuthRefsPath;
  const row = (intent, status, first) => `${fixture.fulfillmentAuthRef}|site-1|credential-1|${intent}|${status}|${first}|__NULL__\n`;
  try {
    // the secret keeps fulfillmentRef "fulfillment-1"; the row has moved on to "fulfillment-2"
    writePrivate(refs, row("fulfillment-2", "confirmed", "2026-08-22T12:00:00.000Z"));
    assert.equal(verifySecretRegistry(fixture.options).fulfillmentAuthRefs, 1);
    // only for confirmed AND submitted
    writePrivate(refs, row("fulfillment-2", "confirmed", "__NULL__"));
    assert.throws(() => verifySecretRegistry(fixture.options), /fulfillment auth-state registry has 1 invalid/);
    writePrivate(refs, row("fulfillment-2", "submitted", "2026-08-22T12:00:00.000Z"));
    assert.throws(() => verifySecretRegistry(fixture.options), /fulfillment auth-state registry has 1 invalid/);
    writePrivate(refs, row("fulfillment-2", "allocated", "2026-08-22T12:00:00.000Z"));
    assert.throws(() => verifySecretRegistry(fixture.options), /fulfillment auth-state registry has 1 invalid/);
    // the moved case still needs every other binding: site, credential, contract hash, the file itself
    const entryM = join(fixture.options.registryDir, "fulfillment_auth", `${fixture.fulfillmentAuthRef}.json`);
    const recordM = JSON.parse(readFileSync(entryM, "utf8"));
    writePrivate(refs, `${fixture.fulfillmentAuthRef}|site-2|credential-1|fulfillment-2|confirmed|2026-08-22T12:00:00.000Z|__NULL__\n`);
    assert.throws(() => verifySecretRegistry(fixture.options), /fulfillment auth-state registry has 1 invalid/);
    writePrivate(refs, `${fixture.fulfillmentAuthRef}|site-1|credential-2|fulfillment-2|confirmed|2026-08-22T12:00:00.000Z|__NULL__\n`);
    assert.throws(() => verifySecretRegistry(fixture.options), /fulfillment auth-state registry has 1 invalid/);
    writePrivate(refs, row("fulfillment-2", "confirmed", "2026-08-22T12:00:00.000Z"));
    writePrivate(entryM, JSON.stringify({ ...recordM, contractHash: `sha256:${"d".repeat(64)}` }));
    assert.throws(() => verifySecretRegistry(fixture.options), /fulfillment auth-state registry has 1 invalid/);
    rmSync(entryM);
    assert.throws(() => verifySecretRegistry(fixture.options), /fulfillment auth-state registry has 1 invalid/);
    writePrivate(entryM, JSON.stringify(recordM));
    assert.equal(verifySecretRegistry(fixture.options).fulfillmentAuthRefs, 1);
    // the ref is still derived from the secret's own fulfillmentRef: a secret whose fulfillmentRef was edited fails
    const entry = join(fixture.options.registryDir, "fulfillment_auth", `${fixture.fulfillmentAuthRef}.json`);
    const record = JSON.parse(readFileSync(entry, "utf8"));
    writePrivate(entry, JSON.stringify({ ...record, fulfillmentRef: "fulfillment-2" }));
    writePrivate(refs, row("fulfillment-2", "confirmed", "2026-08-22T12:00:00.000Z"));
    assert.throws(() => verifySecretRegistry(fixture.options), /fulfillment auth-state registry has 1 invalid/);
    // and a stored fulfillmentRef of another shape fails, even with a ref correctly derived from it and an equal row
    const bad = " bad";
    const badRef = `fulfillment_auth_${createHash("sha256").update(`typed-api|${bad}|site-1|${record.contractHash}`).digest("hex").slice(0, 40)}`;
    writePrivate(join(fixture.options.registryDir, "fulfillment_auth", `${badRef}.json`), JSON.stringify({ ...record, ref: badRef, fulfillmentRef: bad }));
    writePrivate(refs, `${badRef}|site-1|credential-1|${bad}|submitted|2026-08-22T12:00:00.000Z|__NULL__\n`);
    assert.throws(() => verifySecretRegistry(fixture.options), /fulfillment auth-state registry has 1 invalid/);
  } finally {
    fixture.cleanup();
  }
});

test("refuses an empty timestamp or intent only when a confirmed fulfillment ref has moved", () => {
  const fixture = createFixture();
  const refs = fixture.options.fulfillmentAuthRefsPath;
  const row = (intent, status, first, mutation = "__NULL__") =>
    `${fixture.fulfillmentAuthRef}|site-1|credential-1|${intent}|${status}|${first}|${mutation}\n`;
  try {
    // secret fulfillmentRef stays fulfillment-1; an empty timestamp does not qualify a moved confirmed row
    writePrivate(refs, row("fulfillment-2", "confirmed", "", "__NULL__"));
    assert.throws(() => verifySecretRegistry(fixture.options), /fulfillment auth-state registry has 1 invalid/);
    writePrivate(refs, row("fulfillment-2", "confirmed", "2026-08-22T12:00:00.000Z", ""));
    assert.throws(() => verifySecretRegistry(fixture.options), /fulfillment auth-state registry has 1 invalid/);
    writePrivate(refs, row("fulfillment-2", "confirmed", "", ""));
    assert.throws(() => verifySecretRegistry(fixture.options), /fulfillment auth-state registry has 1 invalid/);
    // an exact fulfillmentRef match keeps its previous acceptance, including empty timestamp or intent
    writePrivate(refs, row("fulfillment-1", "confirmed", "", "__NULL__"));
    assert.equal(verifySecretRegistry(fixture.options).fulfillmentAuthRefs, 1);
    writePrivate(refs, row("fulfillment-1", "confirmed", "2026-08-22T12:00:00.000Z", ""));
    assert.equal(verifySecretRegistry(fixture.options).fulfillmentAuthRefs, 1);
  } finally {
    fixture.cleanup();
  }
});

test("allows a pre-submit typed-API placeholder but requires the secret after submission", () => {
  const fixture = createFixture();
  try {
    rmSync(join(fixture.options.registryDir, "fulfillment_auth", `${fixture.fulfillmentAuthRef}.json`));
    writePrivate(fixture.options.fulfillmentAuthRefsPath, `${fixture.fulfillmentAuthRef}|site-1|credential-1|fulfillment-1|allocated|__NULL__|__NULL__\n`);
    assert.equal(verifySecretRegistry(fixture.options).fulfillmentAuthRefs, 1);
    writePrivate(fixture.options.fulfillmentAuthRefsPath, `${fixture.fulfillmentAuthRef}|site-1|credential-1|fulfillment-1|submitted|2026-08-22T12:00:00.000Z|mutation-1\n`);
    assert.throws(() => verifySecretRegistry(fixture.options), /fulfillment auth-state registry has 1 invalid/);
    writePrivate(fixture.options.fulfillmentAuthRefsPath, `${fixture.fulfillmentAuthRef}|site-1|credential-1|fulfillment-1|invalid|2026-08-22T12:00:00.000Z|mutation-1\n`);
    assert.equal(verifySecretRegistry(fixture.options).fulfillmentAuthRefs, 1);
  } finally {
    fixture.cleanup();
  }
});

test("rejects registry files readable by group or other users", () => {
  const fixture = createFixture();
  try {
    chmodSync(join(fixture.options.registryDir, "proxies.json"), 0o644);
    assert.throws(() => verifySecretRegistry(fixture.options), /permissions/);
  } finally {
    fixture.cleanup();
  }
});

function createFixture() {
  const root = mkdtempSync(join(tmpdir(), "veriflow-secret-restore-"));
  const registryDir = join(root, "secret-registry");
  mkdirSync(registryDir, { mode: 0o700 });
  const fulfillmentAuthDir = join(registryDir, "fulfillment_auth");
  mkdirSync(fulfillmentAuthDir, { mode: 0o700 });
  writePrivate(join(registryDir, "proxies.json"), JSON.stringify({ proxy_ref: { password: "proxy-secret-value" } }));
  writePrivate(join(registryDir, "emails.json"), JSON.stringify({ email_ref: { password: "email-secret-value" } }));
  writePrivate(join(registryDir, "user_totp.json"), JSON.stringify({ totp_111111111111111111111111: { kind: "totp_base32", base32: "CANARYTOTPSECRETVALUE" } }));
  writePrivate(join(registryDir, "site_accounts.json"), JSON.stringify({
    site_account_111111111111111111111111: {
      kind: "site_account_password",
      siteId: "site-1",
      emailAccountId: "email-1",
      password: "Aa1!site-account-secret"
    }
  }));
  writePrivate(join(registryDir, "registration_provisioning.json"), JSON.stringify({
    registration_provisioning_111111111111111111111111: {
      kind: "registration_provisioning_password",
      siteId: "site-1",
      emailAccountId: "email-1",
      domain: "example.test",
      registrationPlanHash: "a".repeat(64),
      bindingHash: "b".repeat(64),
      ownerIdentity: "owner-1",
      leaseId: "lease-1",
      receiptId: "receipt-1",
      loginIdentifier: "member123",
      password: "Aa1!registration-secret"
    }
  }));
  writePrivate(join(registryDir, "site_credentials.json"), JSON.stringify({
    schemaVersion: 1,
    credentials: {
      sc_abcdefghijklmnop: { versions: { 1: { material: { applicationPassword: "cms-secret-value" } } } }
    }
  }));
  const contractHash = `sha256:${"c".repeat(64)}`;
  const fulfillmentAuthRef = `fulfillment_auth_${createHash("sha256").update(`typed-api|fulfillment-1|site-1|${contractHash}`).digest("hex").slice(0, 40)}`;
  writePrivate(join(fulfillmentAuthDir, `${fulfillmentAuthRef}.json`), JSON.stringify({
    schemaVersion: "fulfillment-typed-api-secret/v1",
    ref: fulfillmentAuthRef,
    fulfillmentRef: "fulfillment-1",
    siteId: "site-1",
    credentialRef: "credential-1",
    contractHash,
    token: "typed-api-private-token"
  }));
  const proxyRefsPath = join(root, "proxy.refs");
  const emailRefsPath = join(root, "email.refs");
  const totpRefsPath = join(root, "totp.refs");
  const siteAccountRefsPath = join(root, "site-account.refs");
  const registrationProvisioningRefsPath = join(root, "registration-provisioning.refs");
  const fulfillmentAuthRefsPath = join(root, "fulfillment-auth.refs");
  const cmsRefsPath = join(root, "cms.refs");
  writePrivate(proxyRefsPath, "proxy_ref\n");
  writePrivate(emailRefsPath, "email_ref\n");
  writePrivate(totpRefsPath, "totp_111111111111111111111111\n");
  writePrivate(siteAccountRefsPath, "site_account_111111111111111111111111|site-1|email-1\n");
  writePrivate(registrationProvisioningRefsPath,
    `registration_provisioning_111111111111111111111111|site-1|email-1|example.test|${"a".repeat(64)}|${"b".repeat(64)}|owner-1|lease-1|receipt-1\n`);
  writePrivate(fulfillmentAuthRefsPath, `${fulfillmentAuthRef}|site-1|credential-1|fulfillment-1|submitted|2026-08-22T12:00:00.000Z|mutation-1\n`);
  writePrivate(cmsRefsPath, "secret://site-credentials/sc_abcdefghijklmnop/versions/1\n");
  return {
    fulfillmentAuthRef,
    options: { registryDir, proxyRefsPath, emailRefsPath, totpRefsPath, siteAccountRefsPath, registrationProvisioningRefsPath, fulfillmentAuthRefsPath, cmsRefsPath },
    cleanup: () => rmSync(root, { recursive: true, force: true })
  };
}

function writePrivate(path, contents) {
  writeFileSync(path, contents, { mode: 0o600 });
  chmodSync(path, 0o600);
}
