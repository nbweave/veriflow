import { describe, expect, it, vi } from "vitest";
import { runRegistrationBoundaryPlannerCli } from "./platform-registration-boundary-planner-cli";
import { PlatformAuthorityAwareStateMaterializer } from "./platform-authority-aware-state-materializer.service";
import { PlatformRegistrationBoundaryPlanner } from "./platform-registration-boundary-planner.service";
import { PlatformTerminalEvidenceAuthorityMaterializer } from "./platform-terminal-evidence-authority-materializer.service";

const manifestHash = "a".repeat(64), snapshotHash = "b".repeat(64);

describe("registration boundary planner CLI", () => {
  it("materializes the exact accepted manifest and only returns a declaration", async () => {
    const authority = { materialize: vi.fn(async () => ({ authorityHash: "c".repeat(64) })) };
    const state = { materialize: vi.fn(async () => ({ stateHash: "d".repeat(64), siteState: { snapshotHash } })) };
    const planner = { plan: vi.fn(() => plan()) };
    const stdout = vi.fn(), stderr = vi.fn(), close = vi.fn(async () => undefined);
    const app = { get: ((token: unknown) => token === PlatformTerminalEvidenceAuthorityMaterializer ? authority : token === PlatformAuthorityAwareStateMaterializer ? state : planner) as <T>(token: unknown) => T, close };
    const code = await runRegistrationBoundaryPlannerCli(["--domain", "directory-fixture-a.example", "--manifest-id", "manifest", "--manifest-hash", manifestHash, "--expected-snapshot-hash", snapshotHash], {
      createApplicationContext: async () => app,
      services: { authority: PlatformTerminalEvidenceAuthorityMaterializer, state: PlatformAuthorityAwareStateMaterializer, planner: PlatformRegistrationBoundaryPlanner }, io: { stdout, stderr }
    });
    expect(code).toBe(0);
    expect(authority.materialize).toHaveBeenCalledWith({ domain: "directory-fixture-a.example", acceptedManifest: { id: "manifest", manifestHash }, terminalArtifacts: [] });
    expect(planner.plan).toHaveBeenCalledOnce();
    expect(close).toHaveBeenCalledOnce();
    expect(stderr).not.toHaveBeenCalled();
    expect(JSON.parse(stdout.mock.calls[0]![0])).toMatchObject({ persistenceInvoked: false, runnerInvoked: false, databaseWrites: 0, secretReads: 0, mailboxReads: 0, externalHttpRequests: 0, browserContexts: 0, aiCalls: 0, executorInvoked: false, registrationSubmissions: 0, loginAttempts: 0, placementSubmissions: 0, captchaSolverCalls: 0, executionAllowed: false });
  });

  it("fails closed before app startup for malformed or mismatched input", async () => {
    const createApplicationContext = vi.fn(); const stderr = vi.fn();
    const code = await runRegistrationBoundaryPlannerCli(["--domain", "directory-fixture-a.example", "--manifest-id", "manifest"], { createApplicationContext, services: { authority: PlatformTerminalEvidenceAuthorityMaterializer, state: PlatformAuthorityAwareStateMaterializer, planner: PlatformRegistrationBoundaryPlanner }, io: { stdout: vi.fn(), stderr } });
    expect(code).toBe(1); expect(createApplicationContext).not.toHaveBeenCalled(); expect(stderr).toHaveBeenCalledOnce();
  });
});

function plan(): any {
  return { status: "DECLARATIVE_ONLY", planHash: "e".repeat(64), registrationSurface: { url: "https://directory-fixture-a.example/user/register", method: "POST", action: "https://directory-fixture-a.example/user/register", formIndex: 1, submit: { name: "send", type: "submit", evidenceReferenceIds: [] } }, requiredFields: [], optionalFields: [{ role: "EMAIL" }], mailboxRequirement: { status: "MAILBOX_REQUIRED" }, secretRequirements: ["PASSWORD_SECRET_REQUIRED"], captchaRequirement: { status: "CAPTCHA_OBSERVED_UNKNOWN_TYPE", type: null, executionCapability: "CAPTCHA_TYPE_UNSUPPORTED_OR_UNKNOWN" }, consentRequirements: [], verificationRequirement: "VERIFICATION_POSSIBLE", mutationBoundary: { maxRegistrationSubmissions: 1, retries: 0, separateApprovalRequired: true }, executionAllowed: false };
}
