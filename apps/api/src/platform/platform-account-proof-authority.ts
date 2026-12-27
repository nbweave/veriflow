import { registrationFieldProvisioningIdentifier } from "./platform-registration-field-value-provisioning.service";
import { VNEXT_LOGIN_PROOF_APPROVAL_STAGE } from "./platform-vnext-login-proof-adapter";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { ConflictException } from "@nestjs/common";
import { installMappedSubmittedProofSecret, type RegistrationProvisioningSecretBinding } from "../common/secret-store";

const fail = (): never => { throw new ConflictException("ACCOUNT_PROOF_TRUSTED_BINDING_UNAVAILABLE"); };
const hex = (x: unknown) => typeof x === "string" && /^[a-f0-9]{64}$/.test(x);
export const proofDigest = (x: unknown) => createHash("sha256").update(JSON.stringify(x)).digest("hex");
/** Root2258: operator-trusted server-rendered HTML identity field (see @veriflow/shared account-login-proof). Literals are
 * repeated here on purpose: the API validates the authority without importing the browser-side observer. */
export const ACCOUNT_PROOF_HTML_SCHEMA = "authenticated-subject-html-field/v1";
export const ACCOUNT_PROOF_HTML_FIELD = /^[A-Za-z][A-Za-z0-9_.\[\]-]{0,63}$/;
/** Root2365: identity-discovery authority (see @veriflow/shared account-identity-discovery). Literals repeated on purpose.
 * It names NO authenticated path or field; it binds the G2 login evidence and entrypoint and a discovery-only purpose. */
export const ACCOUNT_IDENTITY_DISCOVERY_SCHEMA = "authenticated-identity-discovery/v1";
export const ACCOUNT_IDENTITY_DISCOVERY_PURPOSE = "IDENTITY_DISCOVERY";
export function isIdentityDiscoveryAuthority(a: any) { return a?.oracle?.schema === ACCOUNT_IDENTITY_DISCOVERY_SCHEMA; }
/** Root2374 r2 (parent 2379, Root 7af39db4): a discovery authority binds its operator. The run's ONE LOGIN_PROOF_ONLY approval
 * (the same query as assertLoginProofExecutionBinding) and the run's starting actor (conveyor creator) must both be the
 * authority's destination.actorId. Read-only; shared by claim, loadAuthority, the canonical LOGIN insert and settlement. */
export async function identityDiscoveryOperatorBoundTx(tx: any, authority: any, input: { siteId: string; runId: string; credentialId: string;
  adapterVersionId: string; startedByUserId: string | null | undefined }) {
  const operatorId = authority?.destination?.actorId;
  if (typeof operatorId !== "string" || !operatorId || input.startedByUserId !== operatorId) return false;
  const approvals = await tx.productionCleanLoginApproval.findMany({ where: { siteId: input.siteId, siteAccountCredentialId: input.credentialId,
    adapterVersionId: input.adapterVersionId, allowedStage: VNEXT_LOGIN_PROOF_APPROVAL_STAGE, runId: input.runId }, take: 2 });
  return approvals.length === 1 && approvals[0].approvedByUserId === operatorId;
}
// The G2 evidence id uses the LOGIN_PROOF_ONLY contract id predicate (safeRef), because it must equal that contract id.
function validIdentityDiscoveryAuthority(a: any) {
  const d = a.discovery;
  // Root2374 r2: the discovery authority names its operator; use-time equality is enforced by the durable layer.
  if (typeof a.destination?.actorId !== "string" || !/^[A-Za-z0-9_:-]{1,200}$/u.test(a.destination.actorId)) return false;
  if (a.purpose !== ACCOUNT_IDENTITY_DISCOVERY_PURPOSE || Object.keys(a.oracle).sort().join(",") !== "adapterVersionId,origin,schema"
    || !d || typeof d !== "object" || Array.isArray(d) || Object.keys(d).sort().join(",") !== "entrypointUrl,loginEvidenceId"
    || typeof d.loginEvidenceId !== "string" || !/^[A-Za-z0-9_:-]{1,200}$/u.test(d.loginEvidenceId) || typeof d.entrypointUrl !== "string") return false;
  try {
    const u = new URL(d.entrypointUrl);
    return u.origin === a.oracle.origin && u.href === d.entrypointUrl && !u.search && !u.hash && !u.username && !u.password
      && /^\/[a-zA-Z0-9/_-]{1,200}$/.test(u.pathname) && !u.pathname.includes("//");
  } catch { return false; }
}

/** One private operator-delivered, independently pinned source episode and explicit
 * destination custody mapping. No request argument supplies a pin, path, oracle or
 * source authority. Operator config is the trust root, not a database admin hash.
 * No file contents or parser errors are reflected to the API. */
export async function readAccountProofAuthority(): Promise<any> {
  const file = process.env.ACCOUNT_PROOF_AUTHORITY_FILE;
  const pin = process.env.ACCOUNT_PROOF_AUTHORITY_SHA256;
  const namespace = process.env.ACCOUNT_PROOF_NAMESPACE;
  if (!file || !hex(pin) || !namespace) return fail();
  let fd;
  try {
    fd = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const st = await fd.stat();
    if (!st.isFile() || st.size > 65536 || (st.mode & 0o077) !== 0) return fail();
    const raw = await fd.readFile();
    if (createHash("sha256").update(raw).digest("hex") !== pin) return fail();
    const a = JSON.parse(raw.toString());
    if (a.schema !== "submitted-account-proof-authority/v1" || a.destination.namespace !== namespace
      || typeof a.destination.secretDirectory !== "string" || !a.destination.secretDirectory.startsWith("/")
      || a.destination.secretDirectory.split("/").some((p: string) => p === "." || p === "..")
      || a.destination.secretDirectory !== process.env.SECRETS_DIR
      || typeof a.source.namespace !== "string" || !a.source.namespace || !a.source.credentialId
      || !a.destination.credentialId || !a.destination.siteId || !a.destination.mailboxId
      || typeof a.domain !== "string" || !/^[a-z0-9.-]+\.[a-z]{2,}$/.test(a.domain)
      || !a.identity.email || !a.identity.loginIdentifier || !a.source.runId || !a.source.fulfillmentRef || !a.source.mutationIntentId
      || a.source.operation !== "REGISTRATION_SUBMIT" || a.source.status !== "SETTLED" || a.source.outcome !== "INDETERMINATE"
      || a.source.attemptStatus !== "TERMINAL" || !Number.isFinite(Date.parse(a.source.firstSubmittedAt))
      || Date.parse(a.source.firstSubmittedAt) > Date.now()
      || a.source.settlementReceiptRef !== `reconcile:${createHash("sha256").update(`${a.source.mutationIntentId}:INDETERMINATE`).digest("hex")}`
      || !a.oracle.adapterVersionId || a.oracle.origin !== `https://${a.domain}`
      // Root2365: a discovery authority is validated by its own strict branch; a proof authority may carry no discovery keys.
      || (isIdentityDiscoveryAuthority(a) ? !validIdentityDiscoveryAuthority(a) : (a.purpose !== undefined || a.discovery !== undefined
      || typeof a.oracle.path !== "string" || !/^\/[a-zA-Z0-9/_-]{1,200}$/.test(a.oracle.path)
      || a.oracle.path.includes("//") || a.oracle.path.split("/").some((p: string) => p === "." || p === "..")
      || !(a.oracle.schema === "authenticated-subject-json/v1"   // Root2258: JSON validation unchanged
        || a.oracle.schema === ACCOUNT_PROOF_HTML_SCHEMA && typeof a.oracle.field === "string" && ACCOUNT_PROOF_HTML_FIELD.test(a.oracle.field))))
      || !Number.isFinite(Date.parse(a.expiresAt)) || Date.parse(a.expiresAt) <= Date.now()
      || !Number.isFinite(Date.parse(a.notBefore)) || Date.parse(a.notBefore) > Date.now()
      || a.source.credentialStatus !== "submitted" || a.source.confirmedAt !== null) return fail();
    const r = a.source.provisioningRecord;
    if (!r || r.kind !== "registration_provisioning_password" || r.domain !== a.domain
      || r.siteId !== a.source.siteId || r.emailAccountId !== a.source.mailboxId
      || !hex(r.registrationPlanHash) || !hex(r.bindingHash) || !r.ownerIdentity || !r.leaseId || !r.receiptId
      || r.loginIdentifier !== a.identity.loginIdentifier
      || r.loginIdentifier !== registrationFieldProvisioningIdentifier(r.registrationPlanHash, r.ownerIdentity)
      || a.source.namespace !== a.destination.namespace && (typeof r.password !== "string" || r.password.length < 12)) return fail();
    return { ...a, pin };
  } catch { return fail(); } finally { await fd?.close(); }
}

export async function boundAccountProofAuthority(credential: any, domain: string, adapterVersionId?: string) {
  const a = await readAccountProofAuthority();
  if (a.destination.credentialId !== credential.id || a.destination.siteId !== credential.siteId
    || a.destination.mailboxId !== credential.emailAccountId || a.domain !== domain
    || credential.emailAccount?.email !== a.identity.email
    || (adapterVersionId !== undefined && a.oracle.adapterVersionId !== adapterVersionId)) return fail();
  if (credential.writerId !== "platform-account-proof-intake") {
    const r = a.source.provisioningRecord;
    if (a.source.namespace !== a.destination.namespace || a.source.credentialId !== credential.id
      || a.source.siteId !== credential.siteId || a.source.mailboxId !== credential.emailAccountId
      || a.source.runId !== credential.runId || a.source.fulfillmentRef !== credential.intentId || a.source.mutationIntentId !== credential.mutationIntentId
      || new Date(a.source.firstSubmittedAt).toISOString() !== credential.firstSubmittedAt.toISOString()
      || r.registrationPlanHash !== credential.registrationPlanHash || r.bindingHash !== credential.registrationBindingHash
      || r.ownerIdentity !== credential.registrationOwnerIdentity || r.leaseId !== credential.registrationLeaseId || r.receiptId !== credential.registrationReceiptId) return fail();
  }
  return a;
}

export function mappedProofBinding(a: any) {
  const fullMapping = { sourcePin: a.pin, sourceNamespace: a.source.namespace, destination: a.destination };
  // Private filesystem custody stays in the authenticated authority/hash, never
  // in AuditEvent metadata. Persist only this closed safe ID projection.
  const destination = { namespace: a.destination.namespace, siteId: a.destination.siteId, credentialId: a.destination.credentialId,
    mailboxId: a.destination.mailboxId, projectId: a.destination.projectId, actorId: a.destination.actorId };
  const mapping = { sourcePin: a.pin, sourceNamespace: a.source.namespace, destination,
    destinationBindingHash: proofDigest(a.destination) };
  const binding: RegistrationProvisioningSecretBinding = { domain: a.domain, siteId: a.destination.siteId,
    emailAccountId: a.destination.mailboxId, registrationPlanHash: a.source.provisioningRecord.registrationPlanHash,
    bindingHash: proofDigest(fullMapping), ownerIdentity: a.source.provisioningRecord.ownerIdentity,
    leaseId: a.source.provisioningRecord.leaseId, receiptId: a.source.provisioningRecord.receiptId };
  return { mapping, binding, ref: `registration_provisioning_${proofDigest(fullMapping).slice(0, 24)}` };
}

/** Immutable SUBMITTED intake only: no original execution rows are fabricated,
 * no original record is relabelled as the changed destination record. Private
 * secret custody is installed once before its database reference is committed.
 * A failed DB commit may leave unreferenced private custody; it is never reused
 * for a different mapping, cleaned up automatically or reported as success. */
export async function intakeSubmittedAccountProof(db: any, projectId: string, actorId: string) {
  const a = await readAccountProofAuthority();
  // Root2374 r2: a discovery-purpose authority never drives the mapped intake (its destination.actorId is a discovery operator).
  if (isIdentityDiscoveryAuthority(a)) return fail();
  if (a.source.namespace === a.destination.namespace) return fail();
  const { mapping, binding, ref } = mappedProofBinding(a);
  return db.$transaction(async (tx: any) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`account-proof:${a.destination.siteId}`}))`;
    const project = await tx.project.findUnique({ where: { id: projectId }, select: { id: true } });
    if (!project || a.destination.projectId !== projectId || a.destination.actorId !== actorId) return fail();
    const site = await tx.site.findUnique({ where: { id: a.destination.siteId } });
    const mailbox = await tx.emailAccount.findUnique({ where: { id: a.destination.mailboxId } });
    if (!site || site.domain !== a.domain || !site.automationAllowed || !mailbox || mailbox.email !== a.identity.email || !mailbox.secretRef) return fail();
    const prior = await tx.siteAccountCredential.findUnique({ where: { id: a.destination.credentialId } });
    if (prior) return fail(); // No overwrite, transport retry or status-flip intake.
    const siblings = await tx.siteAccountCredential.count({ where: { siteId: site.id, status: { not: "invalid" } } });
    if (siblings) return fail();
    await installMappedSubmittedProofSecret(ref, binding, a.identity.loginIdentifier, a.source.provisioningRecord.password);
    const row = await tx.siteAccountCredential.create({ data: { id: a.destination.credentialId, siteId: site.id,
      emailAccountId: mailbox.id, secretRef: ref, status: "submitted", firstSubmittedAt: new Date(a.source.firstSubmittedAt),
      confirmedAt: null, registrationPlanHash: binding.registrationPlanHash, registrationBindingHash: binding.bindingHash,
      registrationOwnerIdentity: binding.ownerIdentity, registrationLeaseId: binding.leaseId, registrationReceiptId: binding.receiptId,
      writerId: "platform-account-proof-intake", sourceLane: "VNEXT" } });
    await tx.auditEvent.create({ data: { userId: actorId, action: "account_proof.submitted_intake", entity: "site_account_credential", entityId: row.id,
      metadata: { schema: "submitted-account-proof-custody/v1", ...mapping, destinationSecretRef: ref,
        sourceEpisode: { runId: a.source.runId, fulfillmentRef: a.source.fulfillmentRef, mutationIntentId: a.source.mutationIntentId,
          operation: a.source.operation, status: a.source.status, outcome: a.source.outcome, settlementReceiptRef: a.source.settlementReceiptRef },
        originalSourceRecordUnchanged: true, confirmed: false } } });
    return { credentialId: row.id, status: "submitted", confirmed: false };
  });
}

export async function assertIntakeProofLineage(db: any, c: any, domain: string) {
  const a = await boundAccountProofAuthority(c, domain);
  const mapped = mappedProofBinding(a);
  const custody = await db.auditEvent.findFirst({ where: { action: "account_proof.submitted_intake", entityId: c.id }, orderBy: { createdAt: "asc" } });
  if (c.writerId !== "platform-account-proof-intake" || c.runId || c.intentId || c.mutationIntentId
    || c.secretRef !== mapped.ref || c.registrationBindingHash !== mapped.binding.bindingHash
    || c.registrationPlanHash !== mapped.binding.registrationPlanHash || c.registrationOwnerIdentity !== mapped.binding.ownerIdentity
    || c.registrationLeaseId !== mapped.binding.leaseId || c.registrationReceiptId !== mapped.binding.receiptId
    || c.firstSubmittedAt.toISOString() !== new Date(a.source.firstSubmittedAt).toISOString()
    || custody?.metadata?.sourcePin !== a.pin || (!custody.metadata.destination
      || Object.keys(custody.metadata.destination).sort().join("|") !== Object.keys(mapped.mapping.destination).sort().join("|")
      || Object.keys(mapped.mapping.destination).some(k => custody.metadata.destination[k] !== (mapped.mapping.destination as any)[k]))
    || custody.metadata.destinationBindingHash !== mapped.mapping.destinationBindingHash
    || custody.metadata.sourceEpisode?.runId !== a.source.runId || custody.metadata.sourceEpisode?.fulfillmentRef !== a.source.fulfillmentRef
    || custody.metadata.sourceEpisode?.mutationIntentId !== a.source.mutationIntentId || custody.metadata.sourceEpisode?.operation !== a.source.operation
    || custody.metadata.sourceEpisode?.status !== a.source.status || custody.metadata.sourceEpisode?.outcome !== a.source.outcome
    || custody.metadata.sourceEpisode?.settlementReceiptRef !== a.source.settlementReceiptRef
    || custody.metadata.originalSourceRecordUnchanged !== true || custody.metadata.confirmed !== false) return fail();
}

export function accountProofObservation(a: any, workRef: string, fulfillmentRef: string, siteId: string, credentialId: string, adapterVersionId: string) {
  // Root2365: a discovery scope carries both identity values for in-process matching only, and a purpose-bound binding.
  if (isIdentityDiscoveryAuthority(a)) return { origin: a.oracle.origin, subject: a.identity.email, loginIdentifier: a.identity.loginIdentifier,
    expiresAt: a.expiresAt, binding: proofDigest([a.destination.namespace, a.pin, siteId, credentialId, adapterVersionId, workRef, fulfillmentRef, ACCOUNT_IDENTITY_DISCOVERY_PURPOSE]),
    schema: ACCOUNT_IDENTITY_DISCOVERY_SCHEMA as typeof ACCOUNT_IDENTITY_DISCOVERY_SCHEMA, purpose: ACCOUNT_IDENTITY_DISCOVERY_PURPOSE as typeof ACCOUNT_IDENTITY_DISCOVERY_PURPOSE,
    entrypointPath: new URL(a.discovery.entrypointUrl).pathname };
  const proof = { origin: a.oracle.origin, path: a.oracle.path, subject: a.identity.email, expiresAt: a.expiresAt,
    binding: proofDigest([a.destination.namespace, a.pin, siteId, credentialId, adapterVersionId, workRef, fulfillmentRef]) };
  // Root2258: the JSON observation stays byte-identical (no schema key); only the HTML oracle adds its schema and field.
  return a.oracle.schema === ACCOUNT_PROOF_HTML_SCHEMA ? { ...proof, schema: ACCOUNT_PROOF_HTML_SCHEMA, field: a.oracle.field } : proof;
}
/** Root2365: the purpose-bound discovery reference (mirrors @veriflow/shared identityDiscoveryReference). */
export function expectedIdentityDiscoveryRef(proof: any, mutationIntentRef: string) {
  if (proof?.schema !== ACCOUNT_IDENTITY_DISCOVERY_SCHEMA || proof?.purpose !== ACCOUNT_IDENTITY_DISCOVERY_PURPOSE) throw new ConflictException("ACCOUNT_IDENTITY_DISCOVERY_SCOPE_INVALID");
  return `account-identity-discovery:${proofDigest([ACCOUNT_IDENTITY_DISCOVERY_SCHEMA, proof.binding, mutationIntentRef])}`;
}
export function expectedAccountProofRef(proof: any, mutationIntentRef: string) {
  if (proof?.schema === ACCOUNT_IDENTITY_DISCOVERY_SCHEMA || proof?.purpose !== undefined) throw new ConflictException("ACCOUNT_IDENTITY_DISCOVERY_IS_NOT_PROOF");
  const domain = proof?.schema === ACCOUNT_PROOF_HTML_SCHEMA ? ACCOUNT_PROOF_HTML_SCHEMA : "authenticated-subject-json/v1";   // JSON unchanged
  return `account-proof:${proofDigest([domain, proof.binding, mutationIntentRef])}`;
}
