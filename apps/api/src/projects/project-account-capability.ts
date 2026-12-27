import { createHash } from "node:crypto";
import { normalizeDomain } from "@veriflow/shared";
import type { Prisma } from "@prisma/client";
import type { ConveyorExecutionRoute } from "../platform/platform-resolver";
import { isEmptyLegacyCredentialAllocation } from "../platform/platform-account-credential-state";
import { isRecoverableSubmittedBrowserCredential, isRegistrationProvisionedBrowserCredential, isTypedApiCredentialLineage } from "../platform/platform-credential-access";
import { freshLoginProofFormEvidence, loginProofEvidenceIdentifier } from "../platform/platform-vnext-login-proof-adapter";

export const PROJECT_ACCOUNT_CAPABILITY_INCLUDE = {
  accountCredentials: {
    select: {
      id: true,
      status: true,
      confirmedAt: true,
      firstSubmittedAt: true,
      secretRef: true,
      writerId: true,
      sourceLane: true,
      mutationIntentId: true,
      runId: true,
      intentId: true,
      registrationPlanHash: true,
      registrationBindingHash: true,
      registrationOwnerIdentity: true,
      registrationLeaseId: true,
      registrationReceiptId: true,
      emailAccountId: true,
      emailAccount: { select: { status: true, secretRef: true } },
    },
  },
  loginEntrypointEvidence: {
    where: { kind: { in: ["LOGIN_ENTRYPOINT_LINK", "LOGIN_FORM_ENTRYPOINT", "ACCOUNT_ACCESS_LINK"] } },
    orderBy: { observedAt: "desc" },
    // [0] is the row that supplies loginEntrypoint (unchanged). The following newest rows let the identifier decision find
    // the newest LOGIN_FORM_ENTRYPOINT row even when a newer link row sits above it (F2).
    take: 10,
    // kind, role, extractionVersion and observedAt let the capability read the observed identifier kind (C7).
    select: { targetUrl: true, evidenceHash: true, kind: true, role: true, extractionVersion: true, observedAt: true },
  },
  // Admitted registrations that are not settled yet. Between mutation
  // admission and the credential projection (and after a crash, until
  // reconciliation) these are the only durable trace of a registration that
  // may already have reached the site.
  placementMutationIntents: {
    where: { operation: "REGISTRATION_SUBMIT", status: { in: ["PREPARED", "DISPATCHED", "RECONCILIATION_REQUIRED"] } },
    select: { id: true, runId: true, fulfillmentRef: true, operation: true, status: true },
  },
} satisfies Prisma.SiteInclude;

const UNRESOLVED_REGISTRATION_MUTATION_STATUSES: ReadonlySet<string> = new Set(["PREPARED", "DISPATCHED", "RECONCILIATION_REQUIRED"]);

export function resolveProjectAccountCapability(site: {
  domain: string;
  accountCredentials?: Array<{
    id: string;
    status: string;
    confirmedAt: Date | null;
    firstSubmittedAt?: Date | null;
    secretRef: string | null;
    writerId?: string;
    sourceLane?: string;
    mutationIntentId?: string | null;
    runId?: string | null;
    intentId?: string | null;
    registrationPlanHash?: string | null;
    registrationBindingHash?: string | null;
    registrationOwnerIdentity?: string | null;
    registrationLeaseId?: string | null;
    registrationReceiptId?: string | null;
    emailAccountId?: string | null;
    emailAccount: { status: string; secretRef: string | null } | null;
  }>;
  loginEntrypointEvidence?: Array<{ targetUrl: string; evidenceHash: string; kind?: string; role?: string | null; extractionVersion?: string; observedAt?: Date }>;
}, now = new Date()) {
  const credentials = (site.accountCredentials ?? [])
    .filter((credential) => credential.status !== "invalid"
      && !isCleanTypedApiPreSubmitPlaceholder(credential)
      && !isEmptyLegacyCredentialAllocation(credential))
    .filter((credential) => isTypedApiCredentialLineage(credential) || credential.status === "confirmed" || credential.confirmedAt !== null);
  const loginEvidence = site.loginEntrypointEvidence?.[0];
  if (!credentials.length) return { state: "fresh" as const };
  if (credentials.length !== 1) return { state: "blocked" as const };
  const credential = credentials[0]!;
  const loginEntrypoint = loginEvidence ? safeProjectLoginEntrypoint(loginEvidence.targetUrl, site.domain) : null;
  if (isTypedApiCredentialLineage(credential)) return {
    state: "existing" as const,
    account: {
      domain: site.domain,
      credentialId: credential.id,
      credentialAccessKind: "TYPED_API_TOKEN" as const,
      loginIdentifierRef: "USERNAME" as const,
      placementHint: {
        historicalEvidenceRef: `vnext-credential:${credential.id}`,
        accountLineage: "ACCOUNT_LINEAGE_UNKNOWN" as const,
        allowCurrentDiscovery: true,
      },
    },
  };
  if (
    credential.status !== "confirmed"
    || !credential.confirmedAt
    || !credential.secretRef
    || !credential.emailAccount?.secretRef
    || credential.emailAccount.status === "disabled"
    || !loginEvidence
    || !loginEntrypoint
  ) return { state: "blocked" as const };
  const identifier = observedLoginIdentifier(site.domain, site.loginEntrypointEvidence ?? [], loginEvidence, credential, now);
  if (identifier.state === "unusable") return Object.freeze({ state: "blocked" as const, reason: identifier.reason });
  return {
    state: "existing" as const,
    account: {
      domain: site.domain,
      credentialId: credential.id,
      credentialAccessKind: "SEMANTIC_BROWSER_LOGIN" as const,
      loginEntrypoint,
      loginIdentifierRef: identifier.ref,
      placementHint: {
        historicalEvidenceRef: loginEvidence.evidenceHash,
        accountLineage: "ACCOUNT_LINEAGE_UNKNOWN" as const,
        allowCurrentDiscovery: true,
      },
    },
  };
}

export type LoginIdentifierBlocker = "LOGIN_IDENTIFIER_EVIDENCE_STALE" | "LOGIN_IDENTIFIER_UNAVAILABLE";
type LoginEvidenceRow = { targetUrl: string; kind?: string; role?: string | null; extractionVersion?: string; observedAt?: Date };

/**
 * C7/F2: the login identifier kind of an existing-credential account comes from the site's own login-FORM evidence: the
 * newest LOGIN_FORM_ENTRYPOINT row among the newest login-entrypoint rows (a newer link or account-access row above it does
 * not hide it; `entrypointRow`, [0], still supplies loginEntrypoint). It never silently falls back to EMAIL when that row
 * states USERNAME:
 * - no form row, or a form row that states EMAIL or no recognisable identifier: EMAIL, exactly as before;
 * - USERNAME, the credential not registration-provisioned (no username source; the login-proof approval's same
 *   restriction): unusable, LOGIN_IDENTIFIER_UNAVAILABLE;
 * - USERNAME but the row fails the login-proof route's freshness/validity rule (freshLoginProofFormEvidence): unusable,
 *   LOGIN_IDENTIFIER_EVIDENCE_STALE;
 * - USERNAME but the entrypoint row is a different page (another targetUrl) than the form row: the form's identifier says
 *   nothing certain about the page the worker would open, unusable, LOGIN_IDENTIFIER_UNAVAILABLE;
 * - otherwise USERNAME.
 */
function observedLoginIdentifier(
  domain: string,
  rows: ReadonlyArray<LoginEvidenceRow>,
  entrypointRow: LoginEvidenceRow,
  credential: Parameters<typeof isRegistrationProvisionedBrowserCredential>[0],
  now: Date,
): Readonly<{ state: "usable"; ref: "EMAIL" | "USERNAME" }> | Readonly<{ state: "unusable"; reason: LoginIdentifierBlocker }> {
  const form = rows.find((row) => row.kind === "LOGIN_FORM_ENTRYPOINT");
  if (!form || loginProofEvidenceIdentifier(form.role) !== "USERNAME") return { state: "usable", ref: "EMAIL" };
  if (!isRegistrationProvisionedBrowserCredential(credential)) return { state: "unusable", reason: "LOGIN_IDENTIFIER_UNAVAILABLE" };
  if (typeof form.extractionVersion !== "string" || !(form.observedAt instanceof Date)
    || !freshLoginProofFormEvidence({ kind: "LOGIN_FORM_ENTRYPOINT", extractionVersion: form.extractionVersion, observedAt: form.observedAt, targetUrl: form.targetUrl }, domain, now)) {
    return { state: "unusable", reason: "LOGIN_IDENTIFIER_EVIDENCE_STALE" };
  }
  if (form.targetUrl !== entrypointRow.targetUrl) return { state: "unusable", reason: "LOGIN_IDENTIFIER_UNAVAILABLE" };
  return { state: "usable", ref: "USERNAME" };
}

type ProjectAccountSite = Parameters<typeof resolveProjectAccountCapability>[0] & {
  placementMutationIntents?: ReadonlyArray<{ id: string; runId: string; fulfillmentRef: string; operation: string; status: string }>;
};

export type LoginProofAccountBlocker =
  | "LOGIN_PROOF_ACCOUNT_NOT_BOUND"
  | "LOGIN_PROOF_ACCOUNT_AMBIGUOUS"
  | "LOGIN_PROOF_ACCOUNT_NOT_SUBMITTED"
  | "LOGIN_PROOF_LOGIN_ENTRYPOINT_REQUIRED";

/**
 * Opt-in capability of an explicit EXISTING_ACCOUNT_LOGIN_PROOF authority (Root1425). It never widens
 * resolveProjectAccountCapability: only this authority may select an unconfirmed, actually submitted account, and only
 * as the subject of ONE login-only proof (registration 0, placement 0). The operator binds the exact account by its
 * opaque accountRef. The account is usable for the proof only when it is the single account that may exist on this exact
 * site: no confirmed or other submitted/dispatched sibling and no unprojected unresolved REGISTRATION_SUBMIT
 * (unresolvedSubmittedRegistrationCount is exactly this one). It must be a recoverable submitted browser credential
 * with its mailbox reference, and the site must carry a same-host login entrypoint. Anything else is "blocked" with the
 * reason; nothing ever becomes "fresh" here.
 */
export function resolveLoginProofAccountCapability(site: ProjectAccountSite, accountRef: string):
  | Extract<ReturnType<typeof resolveProjectAccountCapability>, { state: "existing" }>
  | Readonly<{ state: "blocked"; reason: LoginProofAccountBlocker }> {
  const subject = loginProofAccountSubject(site, accountRef);
  if (subject.state === "blocked") return subject;
  const credential = subject.credential;
  const loginEvidence = site.loginEntrypointEvidence?.[0];
  const loginEntrypoint = loginEvidence ? safeProjectLoginEntrypoint(loginEvidence.targetUrl, site.domain) : null;
  if (!loginEvidence || !loginEntrypoint) return Object.freeze({ state: "blocked" as const, reason: "LOGIN_PROOF_LOGIN_ENTRYPOINT_REQUIRED" as const });
  return {
    state: "existing" as const,
    account: {
      domain: site.domain,
      credentialId: credential.id,
      credentialAccessKind: "SEMANTIC_BROWSER_LOGIN" as const,
      loginEntrypoint,
      loginIdentifierRef: "EMAIL" as const,
      placementHint: {
        historicalEvidenceRef: loginEvidence.evidenceHash,
        accountLineage: "ACCOUNT_LINEAGE_UNKNOWN" as const,
        allowCurrentDiscovery: true,
      },
    },
  };
}

/**
 * The exact bound proof subject WITHOUT the login-entrypoint requirement (Root1780 G2 bootstrap): the same account
 * gates as resolveLoginProofAccountCapability, so a login entrypoint for the proof can be produced before admission.
 * It never selects a confirmed-account path and never widens resolveProjectAccountCapability.
 */
export function loginProofAccountSubject(site: ProjectAccountSite, accountRef: string):
  | Readonly<{ state: "subject"; credential: NonNullable<ProjectAccountSite["accountCredentials"]>[number] }>
  | Readonly<{ state: "blocked"; reason: Exclude<LoginProofAccountBlocker, "LOGIN_PROOF_LOGIN_ENTRYPOINT_REQUIRED"> }> {
  const blocked = (reason: Exclude<LoginProofAccountBlocker, "LOGIN_PROOF_LOGIN_ENTRYPOINT_REQUIRED">) => Object.freeze({ state: "blocked" as const, reason });
  const accounts = (site.accountCredentials ?? []).filter((credential) => credential.status !== "invalid"
    && !isCleanTypedApiPreSubmitPlaceholder(credential)
    && !isEmptyLegacyCredentialAllocation(credential));
  const bound = accounts.filter((credential) => projectAccountRef(credential.id) === accountRef);
  if (bound.length !== 1) return blocked("LOGIN_PROOF_ACCOUNT_NOT_BOUND");
  const credential = bound[0]!;
  // Accounts that may exist on the site: confirmed, submitted, or ever dispatched. A never-submitted allocation cannot.
  const mayExist = accounts.filter((candidate) => candidate.status === "confirmed" || candidate.confirmedAt !== null
    || candidate.status === "submitted" || candidate.firstSubmittedAt != null);
  // Any unresolved REGISTRATION_SUBMIT on the site (the subject's own included) may still create an account: no proof.
  const unresolvedRegistration = (site.placementMutationIntents ?? []).some((intent) => intent.operation === "REGISTRATION_SUBMIT"
    && UNRESOLVED_REGISTRATION_MUTATION_STATUSES.has(intent.status));
  if (accounts.length !== 1 || mayExist.length !== 1 || mayExist[0]!.id !== credential.id || unresolvedSubmittedRegistrationCount(site) !== 1 || unresolvedRegistration) {
    return blocked("LOGIN_PROOF_ACCOUNT_AMBIGUOUS");
  }
  if (!isRecoverableSubmittedBrowserCredential(credential, true)) return blocked("LOGIN_PROOF_ACCOUNT_NOT_SUBMITTED");
  return Object.freeze({ state: "subject" as const, credential });
}
type ProjectAccountCapability = ReturnType<typeof resolveProjectAccountCapability>;

/** Opaque, non-reversible reference to one account credential. A frozen
 * domain-batch row carries it instead of the credential identifier. */
export function projectAccountRef(credentialId: string) {
  return `account-ref:${createHash("sha256").update(`project-domain-account/v1:${credentialId}`).digest("hex")}`;
}

/** Registrations that were actually submitted, or admitted for dispatch, and
 * are neither confirmed nor invalidated. Such a predecessor may have created
 * the account, so it is never a basis for silently registering another fresh
 * identity. Counted are (a) credential records marked submitted and (b)
 * unsettled REGISTRATION_SUBMIT mutation intents that no credential record of
 * the same run and fulfillment projects yet (a crash between admission and
 * markRegistrationSubmitted leaves only these). Invalid records, clean unused
 * placeholders, empty legacy allocations, bound allocations that were never
 * admitted and registrations proved not dispatched are not counted. */
export function unresolvedSubmittedRegistrationCount(site: ProjectAccountSite) {
  const credentials = site.accountCredentials ?? [];
  const submitted = credentials.filter((credential) => credential.status !== "invalid"
    && credential.status !== "confirmed"
    && credential.confirmedAt === null
    && (credential.status === "submitted" || credential.firstSubmittedAt != null)).length;
  const unprojected = (site.placementMutationIntents ?? []).filter((intent) => intent.operation === "REGISTRATION_SUBMIT"
    && UNRESOLVED_REGISTRATION_MUTATION_STATUSES.has(intent.status)
    && !credentials.some((credential) => credential.mutationIntentId === intent.id
      || credential.runId === intent.runId && credential.intentId === intent.fulfillmentRef
        && (credential.status !== "allocated" || credential.firstSubmittedAt != null))).length;
  return submitted + unprojected;
}

/** Opaque account refs (`projectAccountRef`) for the site's unresolved submitted
 * or admitted registration predecessors at admission time. Sorted and
 * deduplicated deterministically so conveyor policy and intentHash never depend
 * on database row order; empty when unresolvedSubmittedRegistrationCount is 0. */
export function unresolvedSubmittedRegistrationAccountRefs(site: ProjectAccountSite): ReadonlyArray<string> {
  const credentials = site.accountCredentials ?? [];
  const submittedIds = credentials
    .filter((credential) => credential.status !== "invalid"
      && credential.status !== "confirmed"
      && credential.confirmedAt === null
      && (credential.status === "submitted" || credential.firstSubmittedAt != null))
    .map((credential) => credential.id);
  const unprojectedIntents = (site.placementMutationIntents ?? []).filter((intent) => intent.operation === "REGISTRATION_SUBMIT"
    && UNRESOLVED_REGISTRATION_MUTATION_STATUSES.has(intent.status)
    && !credentials.some((credential) => credential.mutationIntentId === intent.id
      || credential.runId === intent.runId && credential.intentId === intent.fulfillmentRef
        && (credential.status !== "allocated" || credential.firstSubmittedAt != null)));
  const unprojectedAllocatedIds = unprojectedIntents.length
    ? credentials
      .filter((credential) => credential.status !== "invalid"
        && credential.status !== "confirmed"
        && credential.confirmedAt === null
        && unprojectedIntents.some((intent) => credential.mutationIntentId === intent.id
          || Boolean(credential.runId && credential.intentId
            && credential.runId === intent.runId && credential.intentId === intent.fulfillmentRef)))
      .map((credential) => credential.id)
    : [];
  const refs = [...new Set([...submittedIds, ...unprojectedAllocatedIds].map((id) => projectAccountRef(id)))].sort();
  return Object.freeze(refs);
}

/**
 * Dispatch-time fence for a frozen domain-batch row. The operator started the
 * batch for the account capability shown at preview (`row.account`, and for an
 * existing account its exact `row.accountRef`). Any later change refuses the
 * row instead of silently registering a fresh identity or binding another
 * account. The only admitted transition is the previewed login research
 * completing for the same single confirmed account. Accountless routes neither
 * use nor create an account and are not fenced here.
 */
export function domainBatchAccountAuthorityRefusal(
  row: Readonly<{ account: string; accountRef?: string }>,
  site: ProjectAccountSite,
  capability: ProjectAccountCapability,
  accountRouteKind: ConveyorExecutionRoute["accountRouteKind"],
) {
  if (accountRouteKind === "ACCOUNTLESS") return null;
  const currentRef = capability.state === "existing" ? projectAccountRef(capability.account.credentialId) : null;
  const sameAccount = capability.state === "existing"
    ? (row.account === "existing" || row.account === "blocked") && row.accountRef !== undefined && row.accountRef === currentRef
    : row.account === capability.state;
  if (!sameAccount) return "DOMAIN_BATCH_ACCOUNT_CAPABILITY_CHANGED";
  if (accountRouteKind === "FRESH_REGISTRATION" && unresolvedSubmittedRegistrationCount(site) > 0) return "DOMAIN_BATCH_ACCOUNT_PREDECESSOR_UNRESOLVED";
  return null;
}

function isCleanTypedApiPreSubmitPlaceholder(credential: {
  status: string;
  confirmedAt: Date | null;
  firstSubmittedAt?: Date | null;
  secretRef: string | null;
  writerId?: string;
  sourceLane?: string;
  mutationIntentId?: string | null;
  emailAccount: { status: string; secretRef: string | null } | null;
}) {
  return credential.status === "allocated"
    && credential.confirmedAt === null
    && credential.firstSubmittedAt === null
    && credential.mutationIntentId === null
    && credential.emailAccount === null
    && credential.writerId === "platform-fulfillment-registration-resource"
    && credential.sourceLane === "VNEXT"
    && typeof credential.secretRef === "string"
    && /^fulfillment_auth_[a-f0-9]{40}$/u.test(credential.secretRef);
}

function safeProjectLoginEntrypoint(value: string, domain: string) {
  try {
    const url = new URL(value);
    if (
      url.protocol !== "https:"
      || normalizeDomain(url.hostname) !== normalizeDomain(domain)
      || url.search
      || url.hash
      || url.pathname.length > 512
    ) return null;
    return url.toString();
  } catch {
    return null;
  }
}
export function projectRouteExistingAccount(route: ConveyorExecutionRoute, account: Extract<ReturnType<typeof resolveProjectAccountCapability> | ReturnType<typeof resolveSubmittedAccountRecoveryCapability>, { state: "existing" }>["account"]) {
  if (route.semanticExecutorKind !== "TYPED_API") return account;
  const { loginEntrypoint: _browserOnly, ...shared } = account;
  return Object.freeze({ ...shared, credentialAccessKind: "TYPED_API_TOKEN" as const });
}

export const ACCOUNT_RECOVERY_AUTHORITY_EXCLUSIVE = "ACCOUNT_RECOVERY_AUTHORITY_EXCLUSIVE" as const;
export const SUBMITTED_ACCOUNT_RECOVERY_REQUIRED = "submitted_account_recovery_required" as const;
export const EXISTING_ACCOUNT_LOGIN_EVIDENCE_REQUIRED = "existing_account_login_evidence_required" as const;

type SubmittedAccountRecoveryCredentialInput = NonNullable<Parameters<typeof resolveProjectAccountCapability>[0]["accountCredentials"]>[number] & {
  registrationAuthorityPlanHash?: string | null;
};

export type SubmittedAccountRecoverySite = Omit<Parameters<typeof resolveProjectAccountCapability>[0], "accountCredentials"> & {
  accountCredentials?: SubmittedAccountRecoveryCredentialInput[];
  placementMutationIntents?: ReadonlyArray<{ id: string; status?: string | null; reconciliationCode?: string | null }>;
};

/**
 * Opt-in capability of an explicit submitted-account recovery (`accountRecovery`).
 * Never called on ordinary pool, batch, journey, approved-adapter canary or login-proof
 * paths, so `resolveProjectAccountCapability` stays byte-identical on `main`.
 */
export function resolveSubmittedAccountRecoveryCapability(
  site: SubmittedAccountRecoverySite,
  credentialId: string,
  now = new Date(),
):
  | Readonly<{
      state: "existing";
      account: {
        domain: string;
        credentialId: string;
        credentialAccessKind: "SEMANTIC_BROWSER_LOGIN";
        loginEntrypoint: string | undefined;
        loginIdentifierRef: "EMAIL" | "USERNAME";
        placementHint: {
          historicalEvidenceRef: string;
          accountLineage: "ACCOUNT_LINEAGE_UNKNOWN";
          allowCurrentDiscovery: true;
        };
      };
    }>
  | Readonly<{ state: "blocked"; reason: typeof SUBMITTED_ACCOUNT_RECOVERY_REQUIRED | LoginIdentifierBlocker }> {
  const active = (site.accountCredentials ?? [])
    .filter((credential) => credential.status !== "invalid"
      && !isCleanTypedApiPreSubmitPlaceholder(credential)
      && !isEmptyLegacyCredentialAllocation(credential));
  const credentials = active
    .filter((credential) => isTypedApiCredentialLineage(credential) || credential.status === "confirmed" || credential.confirmedAt !== null);
  const selectedIntent = credentialId
    ? (site.accountCredentials ?? []).find((credential) => credential.id === credentialId)?.mutationIntentId ?? null
    : null;
  const registrationIntents = site.placementMutationIntents
    ? new Map(site.placementMutationIntents.map((intent) => [intent.id, intent]))
    : null;
  if (registrationIntents && selectedIntent) registrationIntents.set(selectedIntent, { id: selectedIntent, status: "SETTLED", reconciliationCode: "INDETERMINATE" });
  const unresolved = active.filter((credential) => isUnresolvedSubmittedBrowserCredential(credential, registrationIntents));
  if (credentials.length > 0 || !credentialId || active.length !== 1 || unresolved.length !== 1 || unresolved[0]!.id !== credentialId) {
    return Object.freeze({ state: "blocked" as const, reason: SUBMITTED_ACCOUNT_RECOVERY_REQUIRED });
  }
  const credential = unresolved[0]!;
  const evidenceRows = site.loginEntrypointEvidence ?? [];
  const loginEvidence = evidenceRows[0];
  const loginEntrypoint = loginEvidence ? safeProjectLoginEntrypoint(loginEvidence.targetUrl, site.domain) : null;
  // C4: start from the served rule (EMAIL when the credential has a mailbox, else USERNAME),
  // tightened with C7/F2 ONLY when the site login-form evidence states USERNAME. Never produce
  // EMAIL for a credential without a mailbox.
  let loginIdentifierRef: "EMAIL" | "USERNAME" = credential.emailAccountId ? "EMAIL" : "USERNAME";
  const form = evidenceRows.find((row) => row.kind === "LOGIN_FORM_ENTRYPOINT");
  if (form && loginProofEvidenceIdentifier(form.role) === "USERNAME") {
    const identifier = observedLoginIdentifier(site.domain, evidenceRows, loginEvidence!, credential, now);
    if (identifier.state === "unusable") return Object.freeze({ state: "blocked" as const, reason: identifier.reason });
    loginIdentifierRef = identifier.ref;
  }
  return {
    state: "existing" as const,
    account: {
      domain: site.domain,
      credentialId: credential.id,
      credentialAccessKind: "SEMANTIC_BROWSER_LOGIN" as const,
      loginEntrypoint: loginEntrypoint ?? undefined,
      loginIdentifierRef,
      placementHint: {
        historicalEvidenceRef: `candidate-canary:${createHash("sha256").update(JSON.stringify({ schemaVersion: "submitted-account-recovery/v1", credentialId: credential.id, mutationIntentId: credential.mutationIntentId ?? null })).digest("hex")}`,
        accountLineage: "ACCOUNT_LINEAGE_UNKNOWN" as const,
        allowCurrentDiscovery: true,
      },
    },
  };
}

/** A browser credential whose registration submit was dispatched, so the
 * account may exist and a fresh registration there could be a second signup.
 * Fails closed: if the intents were not loaded (null), or the credential's
 * intent is absent, lacks its status or is not yet terminal, the credential
 * counts as unresolved. Only a SETTLED intent with a known terminal code other
 * than INDETERMINATE keeps the prior behaviour. */
export function isUnresolvedSubmittedBrowserCredential(credential: Readonly<{
  status: string;
  confirmedAt: Date | null;
  firstSubmittedAt?: Date | null;
  sourceLane?: string | null;
  mutationIntentId?: string | null;
}>, registrationIntents: ReadonlyMap<string, Readonly<{ status?: string | null; reconciliationCode?: string | null }>> | null) {
  if (credential.sourceLane !== "VNEXT" || credential.status !== "submitted" || credential.confirmedAt !== null
    || !(credential.firstSubmittedAt instanceof Date)) return false;
  const intent = registrationIntents && credential.mutationIntentId ? registrationIntents.get(credential.mutationIntentId) : undefined;
  const determinedOther = Boolean(intent && intent.status === "SETTLED"
    && typeof intent.reconciliationCode === "string" && intent.reconciliationCode !== "" && intent.reconciliationCode !== "INDETERMINATE");
  return !determinedOther;
}

type RecoveryCredential = SubmittedAccountRecoveryCredentialInput & { siteId: string };

export type SubmittedAccountRecoveryEvidence = Readonly<{
  projectId: string;
  siteId: string;
  credential: RecoveryCredential | null;
  mutation: Readonly<{ id: string; operation: string; status: string; reconciliationCode: string | null; settlementReceiptRef: string | null; siteId: string; runId: string; fulfillmentRef: string }> | null;
  /** mutationReconciliationReceiptRef(mutation.id, "INDETERMINATE"), computed by the caller. */
  expectedSettlementReceiptRef: string | null;
  originalAttempt: Readonly<{ siteId: string | null; status: string; conveyor: { projectRun: { projectId: string } | null } }> | null;
  siteCredentials: RecoveryCredential[];
  runningSiteAttempt: boolean;
  unfinishedPlatformAccount: boolean;
}>;

/** Server-side eligibility of one operator-selected submitted-account
 * recovery. Returns the first refusal code, or null when every check holds. */
export function submittedAccountRecoveryRefusal(input: SubmittedAccountRecoveryEvidence) {
  const { credential, mutation, originalAttempt } = input;
  if (!credential) return "CREDENTIAL_NOT_FOUND";
  if (credential.siteId !== input.siteId) return "CREDENTIAL_SITE_MISMATCH";
  if (credential.sourceLane !== "VNEXT") return "CREDENTIAL_LANE_NOT_VNEXT";
  if (credential.status === "invalid") return "CREDENTIAL_INVALID";
  if (credential.status === "confirmed" || credential.confirmedAt !== null) return "CREDENTIAL_CONFIRMED";
  if (credential.status !== "submitted") return "CREDENTIAL_NOT_SUBMITTED";
  if (!(credential.firstSubmittedAt instanceof Date)) return "CREDENTIAL_SUBMISSION_MISSING";
  if (!credential.secretRef) return "CREDENTIAL_SECRET_MISSING";
  if (!isRecoverableSubmittedBrowserCredential(credential, Boolean(credential.emailAccountId))) return "CREDENTIAL_NOT_RECOVERABLE";
  if (!mutation || !credential.mutationIntentId || mutation.id !== credential.mutationIntentId) return "INTENT_MISSING";
  if (mutation.operation !== "REGISTRATION_SUBMIT") return "INTENT_NOT_REGISTRATION";
  if (mutation.status !== "SETTLED" || mutation.reconciliationCode !== "INDETERMINATE") return "INTENT_NOT_INDETERMINATE";
  if (!input.expectedSettlementReceiptRef || mutation.settlementReceiptRef !== input.expectedSettlementReceiptRef) return "INTENT_RECEIPT_MISMATCH";
  if (mutation.siteId !== input.siteId || !credential.runId || mutation.runId !== credential.runId
    || !credential.intentId || mutation.fulfillmentRef !== credential.intentId) return "INTENT_LINEAGE_MISMATCH";
  if (!originalAttempt?.conveyor.projectRun) return "ORIGINAL_RUN_LINEAGE_MISSING";
  if (originalAttempt.siteId !== input.siteId) return "ORIGINAL_RUN_SITE_MISMATCH";
  if (originalAttempt.conveyor.projectRun.projectId !== input.projectId) return "PROJECT_LINEAGE_MISMATCH";
  if (originalAttempt.status !== "TERMINAL") return "ORIGINAL_ATTEMPT_NOT_TERMINAL";
  if (input.siteCredentials.some((other) => other.id !== credential.id && other.status !== "invalid"
    && !isCleanTypedApiPreSubmitPlaceholder(other) && !isEmptyLegacyCredentialAllocation(other))) return "SITE_CREDENTIAL_CONFLICT";
  if (input.runningSiteAttempt) return "SITE_ATTEMPT_RUNNING";
  if (input.unfinishedPlatformAccount) return "PLATFORM_ACCOUNT_UNFINISHED";
  return null;
}
