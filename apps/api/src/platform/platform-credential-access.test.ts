import { describe, expect, it } from "vitest";
import { isRecoverableSubmittedBrowserCredential, isRegistrationProvisionedBrowserCredential, isTypedApiCredentialLineage } from "./platform-credential-access";

const typedCredential = {
  status: "confirmed",
  confirmedAt: new Date("2026-08-22T00:00:00.000Z"),
  firstSubmittedAt: new Date("2026-08-22T00:00:00.000Z"),
  secretRef: `fulfillment_auth_${"a".repeat(40)}`,
  writerId: "platform-placement-fulfillment-durable",
  sourceLane: "VNEXT",
  registrationPlanHash: "b".repeat(64),
  registrationBindingHash: "c".repeat(64),
  registrationOwnerIdentity: `fulfillment_typed_api_${"d".repeat(24)}`,
  emailAccountId: null,
};

describe("isTypedApiCredentialLineage", () => {
  it("recognizes only the complete server-authored typed API lineage", () => {
    expect(isTypedApiCredentialLineage(typedCredential)).toBe(true);
  });

  it("does not confuse browser storage state using the same secret prefix with a provider token", () => {
    expect(isTypedApiCredentialLineage({
      ...typedCredential,
      registrationOwnerIdentity: `fulfillment_no_mail_${"d".repeat(24)}`,
    })).toBe(false);
  });

  it("fails closed when immutable binding or mailbox separation is missing", () => {
    expect(isTypedApiCredentialLineage({ ...typedCredential, registrationBindingHash: null })).toBe(false);
    expect(isTypedApiCredentialLineage({ ...typedCredential, emailAccountId: "mail-1" })).toBe(false);
  });
});

describe("isRecoverableSubmittedBrowserCredential", () => {
  const submitted = {
    status: "submitted", confirmedAt: null, firstSubmittedAt: new Date("2026-08-25T00:00:00.000Z"),
    secretRef: "site-account-secret", emailAccount: { status: "used", secretRef: "mail-secret" },
  };

  it("allows only a credential that can be reconciled by one clean login", () => {
    expect(isRecoverableSubmittedBrowserCredential(submitted, true)).toBe(true);
    expect(isRecoverableSubmittedBrowserCredential({ ...submitted, firstSubmittedAt: null }, true)).toBe(false);
    expect(isRecoverableSubmittedBrowserCredential({ ...submitted, emailAccount: null }, true)).toBe(false);
    expect(isRecoverableSubmittedBrowserCredential({ ...submitted, status: "allocated" }, true)).toBe(false);
  });

  it("requires immutable lineage for a registration-provisioned secret", () => {
    const provisioned = {
      ...submitted,
      secretRef: `registration_provisioning_${"a".repeat(24)}`,
      registrationPlanHash: "plan-1",
      registrationBindingHash: "binding-1",
      registrationOwnerIdentity: "owner-1",
    };
    expect(isRecoverableSubmittedBrowserCredential(provisioned, true)).toBe(true);
    expect(isRegistrationProvisionedBrowserCredential(provisioned)).toBe(true);
    expect(isRecoverableSubmittedBrowserCredential({ ...provisioned, registrationBindingHash: null }, true)).toBe(false);
  });
});
