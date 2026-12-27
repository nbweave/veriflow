export type VNextCredentialAccessKind = "SEMANTIC_BROWSER_LOGIN" | "TYPED_API_TOKEN";

/** A prior registration submit may have created the account even when its
 * caller never recorded confirmation.  It is safe to try one clean login,
 * but never to submit another registration until that login is reconciled. */
export function isRecoverableSubmittedBrowserCredential(credential: Readonly<{
  status: string;
  confirmedAt: Date | null;
  firstSubmittedAt?: Date | null;
  secretRef: string | null;
  registrationPlanHash?: string | null;
  registrationBindingHash?: string | null;
  registrationOwnerIdentity?: string | null;
  emailAccount?: { status: string; secretRef?: string | null } | null;
}>, emailRequired: boolean) {
  return credential.status === "submitted"
    && credential.confirmedAt === null
    && credential.firstSubmittedAt instanceof Date
    && Boolean(credential.secretRef)
    && (!emailRequired || Boolean(
      credential.emailAccount
      && ["available", "reserved", "used"].includes(credential.emailAccount.status)
      && credential.emailAccount.secretRef,
    ))
    && (!/^registration_provisioning_[a-f0-9]{24}$/u.test(credential.secretRef ?? "")
      || isRegistrationProvisionedBrowserCredential(credential));
}

/** A browser account whose password remains in the immutable pre-submit
 * registry.  Clean-login recovery may read it only with the full original
 * registration binding; no password is copied into another registry. */
export function isRegistrationProvisionedBrowserCredential(credential: Readonly<{
  secretRef: string | null;
  registrationPlanHash?: string | null;
  registrationBindingHash?: string | null;
  registrationOwnerIdentity?: string | null;
}>) {
  return /^registration_provisioning_[a-f0-9]{24}$/u.test(credential.secretRef ?? "")
    && Boolean(credential.registrationPlanHash && credential.registrationBindingHash && credential.registrationOwnerIdentity);
}

/** Durable server-authored lineage for an opaque provider token. Browser
 * storage state uses the same secretRef prefix, so the ref alone is never a
 * credential-type discriminator. */
export function isTypedApiCredentialLineage(credential: Readonly<{
  status: string;
  confirmedAt: Date | null;
  firstSubmittedAt?: Date | null;
  secretRef: string | null;
  writerId?: string;
  sourceLane?: string;
  registrationPlanHash?: string | null;
  registrationBindingHash?: string | null;
  registrationOwnerIdentity?: string | null;
  emailAccountId?: string | null;
  emailAccount?: unknown | null;
}>) {
  const hasNoMailbox = credential.emailAccountId === undefined
    ? credential.emailAccount == null
    : credential.emailAccountId === null;
  return credential.status === "confirmed" && Boolean(credential.confirmedAt && credential.firstSubmittedAt)
    && /^fulfillment_auth_[a-f0-9]{40}$/u.test(credential.secretRef ?? "")
    && credential.writerId === "platform-placement-fulfillment-durable" && credential.sourceLane === "VNEXT"
    && /^fulfillment_typed_api_[a-f0-9]{24}$/u.test(credential.registrationOwnerIdentity ?? "")
    && /^[a-f0-9]{64}$/u.test(credential.registrationPlanHash ?? "")
    && /^[a-f0-9]{64}$/u.test(credential.registrationBindingHash ?? "")
    && hasNoMailbox;
}
