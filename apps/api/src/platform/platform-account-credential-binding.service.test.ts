import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { stableSerialize } from "./platform-domain";
import { PlatformAccountCredentialBindingService } from "./platform-account-credential-binding.service";

const hash = (value: unknown) => createHash("sha256").update(stableSerialize(value)).digest("hex");
const now = "2026-08-08T02:13:28.616Z";
function plan(identifierType: "text" | "email" = "email", action = "https://directory-fixture-a.example/login") {
  const canonical: any = { schemaVersion: "auth-boundary-plan-v1", status: "DECLARATIVE_ONLY", domain: "directory-fixture-a.example", authorityStateHash: "a".repeat(64), snapshotHash: "b".repeat(64), draftHash: "c".repeat(64), gapPlannerHash: "d".repeat(64), readonlyLoopDecisionHash: "e".repeat(64), authGoals: ["LOGIN_OUTCOME_ASSERTIONS"], loginSurface: { url: "https://directory-fixture-a.example/login", formIndex: 1, method: "POST", action, fields: [{ name: "user", type: identifierType }, { name: "pass", type: "password" }], submit: { name: "login", type: "submit" }, evidenceReferenceIds: ["evidence:x"] }, accountPrerequisite: "ACCOUNT_REQUIRED", credentialRequirements: { readDuringPlanning: 0, futureMaxCredentialReads: 2, fields: [{ name: "user", type: identifierType }, { name: "pass", type: "password" }] }, captchaRequirement: "CAPTCHA_NOT_OBSERVED", loginTransition: { kind: "MUTATION_REQUIRED", method: "POST", action, maxLoginSubmissions: 1, maxMutations: 1, retries: 0, separateApprovalRequired: true }, successEvidenceRequirements: [], failureEvidenceRequirements: [], postAuthObservationGoals: [], executionAllowed: false };
  return Object.freeze({ ...canonical, planHash: hash(canonical) });
}
function account(overrides: Record<string, unknown> = {}) {
  return { id: "credential-1", status: "confirmed", confirmedAt: new Date("2026-08-01T00:00:00.000Z"), secretRef: "site_account_opaque", site: { domain: "directory-fixture-a.example" }, emailAccount: { id: "email-1", status: "available", secretRef: "email_opaque" }, ...overrides };
}
function input(authPlan = plan(), overrides: Record<string, unknown> = {}) {
  return { domain: "directory-fixture-a.example", authPlan, expectedAuthPlanHash: authPlan.planHash, loginSurface: { url: authPlan.loginSurface.url, method: "POST", action: authPlan.loginSurface.action }, requiredCredentialFields: authPlan.credentialRequirements.fields, asOf: now, ...overrides } as any;
}
function service(rows: any[] = [account()], selected: any = undefined, approvals = 0) {
  const prisma: any = { site: { findUnique: vi.fn(async () => rows.length ? { accountCredentials: rows } : null) }, siteAccountCredential: { findUnique: vi.fn(async () => selected) }, productionCleanLoginApproval: { count: vi.fn(async () => approvals) } };
  return { service: new PlatformAccountCredentialBindingService(prisma), prisma };
}

describe("account credential binding", () => {
  it("binds one confirmed account to an explicit email control without reading a secret", async () => {
    const { service: subject, prisma } = service(); const decision = await subject.decide(input());
    expect(decision).toMatchObject({ accountStatus: "ACCOUNT_CONFIRMED_AVAILABLE", credentialStatus: "CREDENTIAL_AVAILABLE", bindingReady: true, executionEligible: false, approvalRequired: true, approvalSatisfied: false });
    expect(decision.fieldBindings).toEqual(expect.arrayContaining([expect.objectContaining({ formField: "user", source: "EMAIL_ACCOUNT_ADDRESS" }), expect.objectContaining({ formField: "pass", source: "SITE_ACCOUNT_PASSWORD_SECRET" })]));
    expect(JSON.stringify(decision)).not.toContain('"password":'); expect(Object.isFrozen(decision)).toBe(true); expect(prisma.productionCleanLoginApproval.count).toHaveBeenCalledOnce();
  });

  it("fails closed for absent, unconfirmed, disabled, mismatched, and multiple accounts", async () => {
    await expect(service([]).service.decide(input())).resolves.toMatchObject({ accountStatus: "ACCOUNT_NOT_FOUND", bindingReady: false });
    await expect(service([account({ status: "submitted", confirmedAt: null })]).service.decide(input())).resolves.toMatchObject({ accountStatus: "ACCOUNT_AVAILABLE_UNCONFIRMED", bindingReady: false });
    await expect(service([account({ emailAccount: { id: "email-1", status: "disabled", secretRef: "email_opaque" } })]).service.decide(input())).resolves.toMatchObject({ accountStatus: "ACCOUNT_DISABLED", bindingReady: false });
    await expect(service([account(), account({ id: "credential-2" })]).service.decide(input())).resolves.toMatchObject({ accountStatus: "MULTIPLE_ACCOUNT_SELECTION_REQUIRED", bindingReady: false });
    await expect(service([], account({ site: { domain: "other.example" } })).service.decide(input(plan(), { accountId: "credential-1" }))).resolves.toMatchObject({ accountStatus: "ACCOUNT_DOMAIN_MISMATCH", bindingReady: false });
  });

  it("does not guess that a text user field accepts the mailbox address", async () => {
    const decision = await service().service.decide(input(plan("text")));
    expect(decision).toMatchObject({ accountStatus: "ACCOUNT_CONFIRMED_AVAILABLE", credentialStatus: "CREDENTIAL_SCHEMA_MISMATCH", bindingReady: false, reasonCodes: expect.arrayContaining(["LOGIN_IDENTIFIER_METADATA_REQUIRED"]) });
    expect(decision.fieldBindings).toEqual([]);
  });

  it("requires exact auth-plan, surface, domain, and explicit-account lineage", async () => {
    const subject = service().service;
    await expect(subject.decide(input(plan(), { expectedAuthPlanHash: "0".repeat(64) }))).rejects.toThrow("account_credential_binding_auth_plan_mismatch");
    await expect(subject.decide(input(plan(), { loginSurface: { url: "https://directory-fixture-a.example/login", method: "POST", action: "https://directory-fixture-a.example/other" } }))).rejects.toThrow("account_credential_binding_auth_plan_mismatch");
    await expect(subject.decide(input(plan(), { domain: "other.example" }))).rejects.toThrow("account_credential_binding_input_invalid");
  });

  it("rejects a terminal-only auth result without querying accounts, and never calls fetch", async () => {
    const { service: subject, prisma } = service(); const fetch = vi.fn(); vi.stubGlobal("fetch", fetch);
    const terminal: any = { schemaVersion: "auth-boundary-plan-v1", status: "AUTH_PLAN_EVIDENCE_INSUFFICIENT", domain: "collab-fixture-a.example", reasonCodes: ["POSITIVE_SITE_STATE_REQUIRED"], resultHash: "f".repeat(64) };
    const decision = await subject.decide({ domain: "collab-fixture-a.example", authPlan: terminal, expectedAuthPlanHash: terminal.resultHash, loginSurface: { url: "https://collab-fixture-a.example/login", method: "POST", action: "https://collab-fixture-a.example/login" }, requiredCredentialFields: [], asOf: now });
    expect(decision).toMatchObject({ bindingReady: false, reasonCodes: ["AUTH_PLAN_EVIDENCE_INSUFFICIENT"] }); expect(prisma.site.findUnique).not.toHaveBeenCalled(); expect(fetch).not.toHaveBeenCalled(); vi.unstubAllGlobals();
  });

  it("keeps approval separate and has deterministic identities that change with account or auth plan", async () => {
    const first = await service([account()], undefined, 1).service.decide(input()); const same = await service([account()], undefined, 1).service.decide(input());
    const changedAccount = await service([account({ id: "credential-2", secretRef: "site_account_other" })], undefined, 1).service.decide(input());
    const changedPlan = await service().service.decide(input(plan("email", "https://directory-fixture-a.example/session")));
    expect(first).toEqual(same); expect(first).toMatchObject({ approvalCandidateCount: 1, approvalRequired: true, approvalSatisfied: false, executionEligible: false });
    expect(changedAccount.bindingHash).not.toBe(first.bindingHash); expect(changedPlan.bindingHash).not.toBe(first.bindingHash);
  });
});
