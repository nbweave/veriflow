import { describe, expect, it, vi } from "vitest";
import { PlatformRegistrationReadinessOrchestratorService, REGISTRATION_READINESS_POLICY_REVISION } from "./platform-registration-readiness-orchestrator.service";
import { REGISTRATION_CAPTCHA_CAPABILITY_POLICY_REVISION } from "./platform-registration-captcha-capability-binding.service";
import { REGISTRATION_PRE_SUBMIT_PREPARATION_POLICY_REVISION } from "./platform-registration-pre-submit-preparation.service";

const domain = "directory-fixture-a.example", planHash = "a".repeat(64), snapshotHash = "b".repeat(64), preparationHash = "c".repeat(64), captchaBindingHash = "d".repeat(64), manifestHash = "e".repeat(64), authorityHash = "f".repeat(64), reservationHash = "1".repeat(64);
function input() { return { domain, manifestHash, authorityHash, registrationPlan: { status: "DECLARATIVE_ONLY", domain, planHash, snapshotHash }, siteState: { source: { domain }, snapshotHash }, expectedRegistrationPlanHash: planHash, expectedPreparationPolicyRevision: REGISTRATION_PRE_SUBMIT_PREPARATION_POLICY_REVISION, expectedCaptchaCapabilityPolicyRevision: REGISTRATION_CAPTCHA_CAPABILITY_POLICY_REVISION, expectedReadinessPolicyRevision: REGISTRATION_READINESS_POLICY_REVISION, asOf: "2026-08-09T18:00:00.000Z" } as any; }
function preparation(overrides: Record<string, unknown> = {}) { return { schemaVersion: "registration-pre-submit-preparation-v1", domain, registrationPlanHash: planHash, preparationHash, allocation: { mailboxId: "mailbox-internal", recoveredDuringRun: false }, binding: { status: "BINDING_READY", bindingHash: "9".repeat(64) }, values: { emailReady: true, loginIdentifierReady: true, passwordSecretReady: true, passwordConfirmationReady: true }, unresolved: { captcha: true, approval: true, mailBrokerReservation: true }, executionEligible: false, ...overrides }; }
function captcha(overrides: Record<string, unknown> = {}) { return { bindingHash: captchaBindingHash, captchaStatus: "CAPTCHA_TYPE_EVIDENCE_INSUFFICIENT", captchaType: "CAPTCHA_PRESENT_TYPE_UNRESOLVED", providerConfigured: false, requiredSolverInputs: [], solverExecutionAllowed: false, ...overrides }; }
function reservation(overrides: Record<string, unknown> = {}) { return { reservationReady: true, mailboxResolved: true, recipientResolved: true, productionBackendReady: true, mailBrokerReady: true, reservation: { reservationId: "reservation-1", reservationHash, expiresAt: "2026-08-09T18:15:00.000Z", freshnessAfter: "2026-08-09T18:00:00.000Z", allowedHostsPolicyHash: "2".repeat(64) }, ...overrides }; }
function harness(options: { enabled?: boolean; inspect?: unknown; prepared?: unknown; captcha?: unknown; reservation?: unknown } = {}) {
  const inspection = vi.fn(async () => { if (options.inspect instanceof Error) throw options.inspect; return options.inspect ?? preparation(); });
  const refresh = vi.fn(async () => { if (options.prepared instanceof Error) throw options.prepared; return options.prepared ?? preparation({ allocation: { mailboxId: "mailbox-internal", recoveredDuringRun: true }, preparationHash: "8".repeat(64) }); });
  const bind = vi.fn(() => { if (options.captcha instanceof Error) throw options.captcha; return options.captcha ?? captcha(); });
  const reserve = vi.fn(async () => { if (options.reservation instanceof Error) throw options.reservation; return options.reservation ?? reservation(); });
  return { service: new PlatformRegistrationReadinessOrchestratorService({ enabled: vi.fn(() => options.enabled ?? true) } as never, { inspect: inspection, prepare: refresh } as never, { bind } as never, { reserve } as never), inspection, refresh, bind, reserve };
}

describe("registration readiness and immediate mail reservation orchestration", () => {
  it("reuses a current preparation and passes it immediately to the reservation boundary", async () => {
    const { service, inspection, refresh, bind, reserve } = harness(); const result = await service.ready(input());
    expect(result).toMatchObject({ authority: { manifestHash, authorityHash, snapshotHash, registrationPlanHash: planHash }, preparation: { preparationHash, reused: true, refreshed: false, allocationRecovered: false, mailboxBindingHash: "9".repeat(64), bindingReady: true, emailReady: true, loginIdentifierReady: true, passwordReady: true }, captcha: { status: "CAPTCHA_TYPE_EVIDENCE_INSUFFICIENT", classificationSource: "unresolved" }, mailReservation: { reservationReady: true, reservationId: "reservation-1", reservationHash }, unresolvedPrerequisites: ["CAPTCHA_TYPE_EVIDENCE_INSUFFICIENT", "REGISTRATION_APPROVAL_REQUIRED"], executionEligible: false });
    expect(inspection).toHaveBeenCalledOnce(); expect(refresh).not.toHaveBeenCalled(); expect(bind).toHaveBeenCalledOnce(); expect(reserve).toHaveBeenCalledWith(expect.objectContaining({ domain, manifestHash, authorityHash, expectedRegistrationPlanHash: planHash, preparation: expect.objectContaining({ preparationHash }) }));
    expect(Object.isFrozen(result)).toBe(true); expect(Object.isFrozen(result.mailReservation)).toBe(true);
  });

  it.each(["registration_pre_submit_preparation_expired", "registration_pre_submit_preparation_recovery_lineage_missing", "registration_pre_submit_preparation_secret_unavailable"])("refreshes %s and immediately reserves with the fresh preparation", async (reason) => {
    const refreshed = preparation({ allocation: { mailboxId: "mailbox-recovered", recoveredDuringRun: true }, preparationHash: "8".repeat(64) }); const { service, refresh, reserve } = harness({ inspect: new Error(reason), prepared: refreshed });
    await expect(service.ready(input())).resolves.toMatchObject({ preparation: { reused: false, refreshed: true, allocationRecovered: true, preparationHash: "8".repeat(64) }, mailReservation: { reservationReady: true } });
    expect(refresh).toHaveBeenCalledOnce(); expect(reserve).toHaveBeenCalledWith(expect.objectContaining({ preparation: refreshed }));
  });

  it("keeps all transient mailbox and recipient values out of the caller contract", async () => {
    const { service, reserve } = harness(); const value = input();
    expect(Object.keys(value)).not.toEqual(expect.arrayContaining(["mailboxId", "leaseId", "recipient", "email", "bindingHash", "preparationHash"]));
    await service.ready(value); const reservationInput = (reserve as any).mock.calls[0][0]; expect(reservationInput).not.toHaveProperty("recipient"); expect(reservationInput).not.toHaveProperty("email");
  });

  it("replays deterministically while the child reservation boundary reuses its active reservation", async () => {
    const one = harness(), two = harness(); const first = await one.service.ready(input()), second = await two.service.ready(input());
    expect(first).toEqual(second); expect(first.readinessHash).toHaveLength(64);
  });

  it("stops at the parent flag before inspection, refresh, CAPTCHA, or reservation writes", async () => {
    const { service, inspection, refresh, bind, reserve } = harness({ enabled: false }); await expect(service.ready(input())).rejects.toThrow("registration_readiness_disabled");
    expect(inspection).not.toHaveBeenCalled(); expect(refresh).not.toHaveBeenCalled(); expect(bind).not.toHaveBeenCalled(); expect(reserve).not.toHaveBeenCalled();
  });

  it("fails closed for invalid authority, preparation failure, host policy failure, and CAPTCHA failure", async () => {
    const invalid = harness(); await expect(invalid.service.ready({ ...input(), authorityHash: "wrong" })).rejects.toThrow("registration_readiness_input_invalid"); expect(invalid.inspection).not.toHaveBeenCalled();
    const preparationFailure = harness({ inspect: new Error("registration_pre_submit_preparation_recovery_lineage_missing"), prepared: new Error("allocation_failed") }); await expect(preparationFailure.service.ready(input())).rejects.toThrow("allocation_failed"); expect(preparationFailure.reserve).not.toHaveBeenCalled();
    await expect(harness({ reservation: new Error("MAILBROKER_ALLOWED_HOST_POLICY_NOT_READY") }).service.ready(input())).rejects.toThrow("MAILBROKER_ALLOWED_HOST_POLICY_NOT_READY");
    await expect(harness({ captcha: new Error("captcha_binding_failed") }).service.ready(input())).rejects.toThrow("captcha_binding_failed");
  });

  it("has no IMAP poll, HTTP, browser, AI, solver, executor, or approval collaborator", async () => {
    const { service } = harness(); const result = await service.ready(input());
    expect(JSON.stringify(result)).not.toMatch(/Aa1!|site_account_password|registration_provisioning_password|capmonster_api_key|recipient@example/i);
    expect(Object.keys(service as any)).toEqual(expect.arrayContaining(["flags", "preparation", "captcha", "reservations"]));
  });

  it("keeps execution false even when CAPTCHA capability is ready", async () => {
    const { service } = harness({ captcha: captcha({ captchaStatus: "CAPTCHA_CAPABILITY_READY", captchaType: "RECAPTCHA_V2", providerConfigured: true, providerCapability: "CAPMONSTER_RECAPTCHA_V2", requiredSolverInputs: ["pageUrl", "siteKey"] }) });
    await expect(service.ready(input())).resolves.toMatchObject({ unresolvedPrerequisites: ["REGISTRATION_APPROVAL_REQUIRED"], executionEligible: false });
  });
});
