import type { Type } from "@nestjs/common";
import { formatCliError } from "./platform-anonymous-enrichment-cli";
import { PlatformAuthorityAwareStateMaterializer } from "./platform-authority-aware-state-materializer.service";
import { PlatformRegistrationBoundaryPlanner } from "./platform-registration-boundary-planner.service";
import { PlatformTerminalEvidenceAuthorityMaterializer } from "./platform-terminal-evidence-authority-materializer.service";

type App = { get<T = unknown>(token: unknown): T; close(): Promise<void> };
type Dependencies = {
  createApplicationContext(): Promise<App>;
  services: {
    authority: Type<PlatformTerminalEvidenceAuthorityMaterializer>;
    state: Type<PlatformAuthorityAwareStateMaterializer>;
    planner: Type<PlatformRegistrationBoundaryPlanner>;
  };
  io?: { stdout(value: string): void; stderr(value: string): void };
};
const defaultIo = { stdout: (value: string) => process.stdout.write(`${value}\n`), stderr: (value: string) => process.stderr.write(`${value}\n`) };

/** Exact-manifest, read-only materialization of a registration boundary declaration. */
export async function runRegistrationBoundaryPlannerCli(args: string[], dependencies: Dependencies): Promise<number> {
  const io = dependencies.io ?? defaultIo;
  let app: App | undefined;
  try {
    const input = parse(args);
    app = await dependencies.createApplicationContext();
    const authority = await app.get<PlatformTerminalEvidenceAuthorityMaterializer>(dependencies.services.authority).materialize({
      domain: input.domain,
      acceptedManifest: { id: input.manifestId, manifestHash: input.manifestHash },
      terminalArtifacts: []
    });
    const state = await app.get<PlatformAuthorityAwareStateMaterializer>(dependencies.services.state).materialize(authority);
    if (state.siteState?.snapshotHash !== input.expectedSnapshotHash) throw new Error("registration_boundary_snapshot_hash_mismatch");
    const plan = app.get<PlatformRegistrationBoundaryPlanner>(dependencies.services.planner).plan(state);
    if (plan.status !== "DECLARATIVE_ONLY") throw new Error(`registration_boundary_evidence_insufficient:${plan.reasonCodes.join(",")}`);
    io.stdout(JSON.stringify({
      mode: "registration_boundary_plan",
      domain: input.domain,
      manifest: { id: input.manifestId, manifestHash: input.manifestHash },
      authorityStateHash: state.stateHash,
      snapshotHash: state.siteState.snapshotHash,
      planHash: plan.planHash,
      registrationSurface: plan.registrationSurface,
      requiredFieldRoles: plan.requiredFields.map((field) => field.role),
      optionalFieldRoles: plan.optionalFields.map((field) => field.role),
      mailboxRequired: plan.mailboxRequirement.status === "MAILBOX_REQUIRED",
      passwordRequired: plan.secretRequirements.includes("PASSWORD_SECRET_REQUIRED"),
      captcha: plan.captchaRequirement,
      consentRequirements: plan.consentRequirements.length,
      verificationRequirement: plan.verificationRequirement,
      identifierBindingReceiptRequired: true,
      confirmationReceiptRequired: true,
      maxRegistrationSubmissions: plan.mutationBoundary.maxRegistrationSubmissions,
      retries: plan.mutationBoundary.retries,
      separateApprovalRequired: plan.mutationBoundary.separateApprovalRequired,
      executionAllowed: plan.executionAllowed,
      persistenceInvoked: false,
      runnerInvoked: false,
      databaseWrites: 0,
      secretReads: 0,
      mailboxReads: 0,
      externalHttpRequests: 0,
      browserContexts: 0,
      aiCalls: 0,
      executorInvoked: false,
      registrationSubmissions: 0,
      loginAttempts: 0,
      placementSubmissions: 0,
      captchaSolverCalls: 0
    }));
    return 0;
  } catch (error) {
    io.stderr(JSON.stringify({ command: "platform:registration-boundary-plan", error: formatCliError(error) }));
    return 1;
  } finally {
    if (app) await app.close();
  }
}

function parse(args: string[]) {
  const values = args[0] === "--" ? args.slice(1) : args;
  const parsed = new Map<string, string>();
  for (let index = 0; index < values.length; index += 2) {
    const flag = values[index], value = values[index + 1];
    if (!flag || !value || !["--domain", "--manifest-id", "--manifest-hash", "--expected-snapshot-hash"].includes(flag) || parsed.has(flag)) throw new Error("registration_boundary_cli_arguments_invalid");
    parsed.set(flag, value);
  }
  const domain = parsed.get("--domain") ?? "", manifestId = parsed.get("--manifest-id") ?? "", manifestHash = parsed.get("--manifest-hash") ?? "", expectedSnapshotHash = parsed.get("--expected-snapshot-hash") ?? "";
  if (parsed.size !== 4 || !/^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/iu.test(domain) || !manifestId || !isHash(manifestHash) || !isHash(expectedSnapshotHash)) throw new Error("registration_boundary_cli_arguments_invalid");
  return { domain: domain.toLowerCase(), manifestId, manifestHash, expectedSnapshotHash };
}

function isHash(value: string) { return /^[a-f0-9]{64}$/u.test(value); }
