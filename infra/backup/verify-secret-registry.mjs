import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";

export function verifySecretRegistry(options) {
  const proxyRefs = readRefs(options.proxyRefsPath);
  const emailRefs = readRefs(options.emailRefsPath);
  const totpRefs = readRefs(options.totpRefsPath);
  const siteAccountRefs = readRefs(options.siteAccountRefsPath);
  const registrationProvisioningRefs = readRefs(options.registrationProvisioningRefsPath);
  const fulfillmentAuthRefs = readRefs(options.fulfillmentAuthRefsPath);
  const cmsRefs = readRefs(options.cmsRefsPath);

  verifyFlatRegistry(join(options.registryDir, "proxies.json"), proxyRefs, "proxy");
  verifyFlatRegistry(join(options.registryDir, "emails.json"), emailRefs, "email");
  verifyTotpRegistry(join(options.registryDir, "user_totp.json"), totpRefs);
  verifySiteAccountRegistry(join(options.registryDir, "site_accounts.json"), siteAccountRefs);
  verifyRegistrationProvisioningRegistry(join(options.registryDir, "registration_provisioning.json"), registrationProvisioningRefs);
  verifyFulfillmentAuthRegistry(join(options.registryDir, "fulfillment_auth"), fulfillmentAuthRefs);
  verifyCmsRegistry(join(options.registryDir, "site_credentials.json"), cmsRefs);

  return {
    proxyRefs: proxyRefs.length,
    emailRefs: emailRefs.length,
    totpRefs: totpRefs.length,
    siteAccountRefs: siteAccountRefs.length,
    registrationProvisioningRefs: registrationProvisioningRefs.length,
    fulfillmentAuthRefs: fulfillmentAuthRefs.length,
    localCmsRefs: cmsRefs.length
  };
}

function verifyFulfillmentAuthRegistry(directory, refs) {
  if (refs.length === 0) return;
  let unresolved = 0;
  for (const row of refs) {
    const fields = row.split("|");
    if (fields.length !== 7) {
      unresolved += 1;
      continue;
    }
    const [ref, siteId, credentialRef, fulfillmentRef, status, firstSubmittedAt, mutationIntentRef] = fields;
    if (!/^fulfillment_auth_[a-f0-9]{40}$/.test(ref)
      || !siteId
      || !credentialRef
      || !fulfillmentRef
      || fulfillmentRef === "__NULL__"
      || !["allocated", "submitted", "confirmed", "invalid"].includes(status)) {
      unresolved += 1;
      continue;
    }
    const path = join(directory, `${ref}.json`);
    if (!existsSync(path)) {
      if (status === "invalid" || status === "allocated" && firstSubmittedAt === "__NULL__" && mutationIntentRef === "__NULL__") continue;
      unresolved += 1;
      continue;
    }
    let record;
    try {
      record = readPrivateJsonObject(path, "fulfillment auth-state entry");
    } catch {
      unresolved += 1;
      continue;
    }
    const recordFields = Object.keys(record).sort();
    // A moved fulfillmentRef is allowed only for a confirmed row with a real submission timestamp
    // and a non-empty mutation intent. __NULL__ is a non-empty sentinel, so firstSubmittedAt __NULL__
    // still fails a move while mutationIntentRef __NULL__ still passes. An exact fulfillmentRef match
    // does not require either field. The ref is derived from the secret's own, immutable fulfillmentRef.
    const storedFulfillmentRef = record.fulfillmentRef;
    const expectedRef = typeof record.contractHash === "string" && typeof storedFulfillmentRef === "string"
      ? `fulfillment_auth_${createHash("sha256").update(`typed-api|${storedFulfillmentRef}|${siteId}|${record.contractHash}`).digest("hex").slice(0, 40)}`
      : "";
    const movedRefAllowed = status === "confirmed"
      && firstSubmittedAt !== ""
      && firstSubmittedAt !== "__NULL__"
      && mutationIntentRef !== "";
    if (JSON.stringify(recordFields) !== JSON.stringify(["contractHash", "credentialRef", "fulfillmentRef", "ref", "schemaVersion", "siteId", "token"])
      || record.schemaVersion !== "fulfillment-typed-api-secret/v1"
      || record.ref !== ref
      || typeof storedFulfillmentRef !== "string"
      || !/^[A-Za-z0-9][A-Za-z0-9:._/-]{0,255}$/.test(storedFulfillmentRef)
      || (storedFulfillmentRef !== fulfillmentRef && !movedRefAllowed)
      || record.siteId !== siteId
      || record.credentialRef !== credentialRef
      || typeof record.contractHash !== "string"
      || !/^sha256:[a-f0-9]{64}$/.test(record.contractHash)
      || typeof record.token !== "string"
      || record.token.length < 1
      || record.token.length > 8_192
      || /[\r\n]/.test(record.token)
      || expectedRef !== ref) {
      unresolved += 1;
    }
  }
  if (unresolved) throw new Error(`fulfillment auth-state registry has ${unresolved} invalid, mismatched or unresolved database reference(s)`);
}

function verifyFlatRegistry(path, refs, label) {
  if (refs.length === 0) return;
  const registry = readPrivateJsonObject(path, `${label} registry`);
  const unresolved = refs.filter((ref) => !Object.hasOwn(registry, ref)).length;
  if (unresolved) throw new Error(`${label} registry has ${unresolved} unresolved database reference(s)`);
}

function verifyCmsRegistry(path, refs) {
  if (refs.length === 0) return;
  const registry = readPrivateJsonObject(path, "site credential registry");
  if (registry.schemaVersion !== 1 || !isRecord(registry.credentials)) {
    throw new Error("site credential registry schema is invalid");
  }
  let unresolved = 0;
  for (const ref of refs) {
    const match = ref.match(/^secret:\/\/site-credentials\/(sc_[A-Za-z0-9_-]{16,80})\/versions\/([1-9][0-9]{0,8})$/);
    const credential = match ? registry.credentials[match[1]] : undefined;
    const versions = isRecord(credential) ? credential.versions : undefined;
    if (!match || !isRecord(versions) || !Object.hasOwn(versions, match[2])) unresolved += 1;
  }
  if (unresolved) throw new Error(`site credential registry has ${unresolved} unresolved database reference(s)`);
}

function verifyTotpRegistry(path, refs) {
  if (refs.length === 0) return;
  const registry = readPrivateJsonObject(path, "user TOTP registry");
  let unresolved = 0;
  for (const ref of refs) {
    const record = registry[ref];
    const fields = isRecord(record) ? Object.keys(record).sort() : [];
    if (!/^totp_[a-f0-9]{24}$/.test(ref)
      || !isRecord(record)
      || fields.length !== 2
      || fields[0] !== "base32"
      || fields[1] !== "kind"
      || record.kind !== "totp_base32"
      || typeof record.base32 !== "string"
      || !/^[A-Z2-7]{16,256}$/.test(record.base32)) {
      unresolved += 1;
    }
  }
  if (unresolved) throw new Error(`user TOTP registry has ${unresolved} invalid or unresolved database reference(s)`);
}

function verifySiteAccountRegistry(path, refs) {
  if (refs.length === 0) return;
  const registry = readPrivateJsonObject(path, "site-account registry");
  let unresolved = 0;
  for (const row of refs) {
    const fields = row.split("|");
    if (fields.length !== 3) {
      unresolved += 1;
      continue;
    }
    const [ref, siteId, emailAccountId] = fields;
    const record = registry[ref];
    const recordFields = isRecord(record) ? Object.keys(record).sort() : [];
    const legacyMailboxPassword = isRecord(record) && record.legacyMailboxPassword === true;
    const hasValidFields = JSON.stringify(recordFields) === JSON.stringify(["emailAccountId", "kind", "password", "siteId"]) ||
      JSON.stringify(recordFields) === JSON.stringify(["emailAccountId", "kind", "legacyMailboxPassword", "password", "siteId"]);
    const hasValidLegacyFlag = isRecord(record) &&
      (!Object.hasOwn(record, "legacyMailboxPassword") || typeof record.legacyMailboxPassword === "boolean");
    if (!/^site_account_[a-f0-9]{24}$/.test(ref)
      || !siteId
      || !emailAccountId
      || !isRecord(record)
      || !hasValidFields
      || !hasValidLegacyFlag
      || record.kind !== "site_account_password"
      || record.siteId !== siteId
      || record.emailAccountId !== emailAccountId
      || typeof record.password !== "string"
      || (!legacyMailboxPassword && !isValidSiteAccountPassword(record.password))) {
      unresolved += 1;
    }
  }
  if (unresolved) throw new Error(`site-account registry has ${unresolved} invalid, mismatched or unresolved database reference(s)`);
}

function verifyRegistrationProvisioningRegistry(path, refs) {
  if (refs.length === 0) return;
  const registry = readPrivateJsonObject(path, "registration provisioning registry");
  let unresolved = 0;
  for (const row of refs) {
    const fields = row.split("|");
    if (fields.length !== 9) {
      unresolved += 1;
      continue;
    }
    const [ref, siteId, emailAccountId, domain, planHash, bindingHash, ownerIdentity, leaseId, receiptId] = fields;
    const record = registry[ref];
    const recordFields = isRecord(record) ? Object.keys(record).sort() : [];
    if (!/^registration_provisioning_[a-f0-9]{24}$/.test(ref)
      || !/^[a-f0-9]{64}$/.test(planHash)
      || !/^[a-f0-9]{64}$/.test(bindingHash)
      || !isRecord(record)
      || JSON.stringify(recordFields) !== JSON.stringify(["bindingHash", "domain", "emailAccountId", "kind", "leaseId", "loginIdentifier", "ownerIdentity", "password", "receiptId", "registrationPlanHash", "siteId"])
      || record.kind !== "registration_provisioning_password"
      || record.siteId !== siteId
      || record.domain !== domain
      || record.registrationPlanHash !== planHash
      || record.bindingHash !== bindingHash
      || record.ownerIdentity !== ownerIdentity
      || record.emailAccountId !== nullableRef(emailAccountId)
      || record.leaseId !== nullableRef(leaseId)
      || record.receiptId !== nullableRef(receiptId)
      || typeof record.loginIdentifier !== "string"
      || !/^[a-z][a-z0-9]{5,31}$/.test(record.loginIdentifier)
      || typeof record.password !== "string"
      || !isValidSiteAccountPassword(record.password)) {
      unresolved += 1;
    }
  }
  if (unresolved) throw new Error(`registration provisioning registry has ${unresolved} invalid, mismatched or unresolved database reference(s)`);
}

function nullableRef(value) {
  return value === "__NULL__" ? null : value;
}

function readPrivateJsonObject(path, label) {
  let metadata;
  try {
    metadata = lstatSync(path);
  } catch {
    throw new Error(`${label} is missing`);
  }
  if (!metadata.isFile() || metadata.isSymbolicLink()) throw new Error(`${label} must be a regular non-symlink file`);
  if ((metadata.mode & 0o077) !== 0) throw new Error(`${label} permissions must not allow group/other access`);
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    throw new Error(`${label} is not valid JSON`);
  }
  if (!isRecord(parsed)) throw new Error(`${label} must be a JSON object`);
  return parsed;
}

function readRefs(path) {
  const text = readFileSync(path, "utf8");
  return text.split(/\r?\n/).map((value) => value.trim()).filter(Boolean);
}

function isRecord(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isValidSiteAccountPassword(password) {
  return password.length >= 16
    && password.length <= 128
    && /[A-Z]/.test(password)
    && /[a-z]/.test(password)
    && /[0-9]/.test(password)
    && /[^A-Za-z0-9]/.test(password)
    && !/\s/.test(password);
}

if (process.argv[1]?.endsWith("verify-secret-registry.mjs")) {
  if (process.argv.length !== 10) {
    console.error("Usage: verify-secret-registry.mjs REGISTRY_DIR PROXY_REFS EMAIL_REFS TOTP_REFS SITE_ACCOUNT_REFS REGISTRATION_PROVISIONING_REFS FULFILLMENT_AUTH_REFS CMS_REFS");
    process.exit(2);
  }
  try {
    const counts = verifySecretRegistry({
      registryDir: process.argv[2],
      proxyRefsPath: process.argv[3],
      emailRefsPath: process.argv[4],
      totpRefsPath: process.argv[5],
      siteAccountRefsPath: process.argv[6],
      registrationProvisioningRefsPath: process.argv[7],
      fulfillmentAuthRefsPath: process.argv[8],
      cmsRefsPath: process.argv[9]
    });
    console.log(`Secret registry consistency passed (proxy=${counts.proxyRefs}, email=${counts.emailRefs}, totp=${counts.totpRefs}, siteAccount=${counts.siteAccountRefs}, registrationProvisioning=${counts.registrationProvisioningRefs}, fulfillmentAuth=${counts.fulfillmentAuthRefs}, localCms=${counts.localCmsRefs})`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
