export const WRITER_PROVENANCE_FIELDS = [
  "writerId",
  "sourceLane",
  "intentId",
  "runId",
  "cohortId",
  "policyVersion",
  "mutationIntentId",
] as const;

export const RELEVANT_PRISMA_WRITE_MODELS = [
  "adapter",
  "adapterPlatformBinding",
  "adapterVersion",
  "budgetLedgerEntry",
  "forumApproval",
  "job",
  "placement",
  "placementAttempt",
  "placementEvidence",
  "placementMutationIntent",
  "platformAccount",
  "platformRun",
  "platformRunEvent",
  "productionCleanLoginApproval",
  "productionFullFlowApproval",
  "registrationMailboxAllocationReceipt",
  "registrationMailboxLease",
  "resourceLease",
  "siteAccountCredential",
  "siteContract",
  "sitePermissionEvidence",
  "vNextAdapterApproval",
] as const;

export type WriterSourceLane = "VNEXT" | "PLATFORM_V1" | "INCUMBENT" | "LEGACY" | "CROWD";
export type WriterModelFamily =
  | "RUN_LEDGER"
  | "JOB_COMPATIBILITY"
  | "PLACEMENT_PROJECTION"
  | "PERMISSION_AUTHORITY"
  | "EXECUTION_GRANT"
  | "LEASE"
  | "BUDGET_LEDGER"
  | "ADAPTER_PUBLICATION"
  | "REGISTRATION_RESOURCE"
  | "ACCOUNT_STATE"
  | "MUTATION_INTENT"
  | "VERIFICATION_EVIDENCE";
export type OptionalProvenanceField = "intentId" | "runId" | "cohortId" | "policyVersion" | "mutationIntentId";

export type WriterOwnership = Readonly<{
  path: string;
  writerId: string;
  sourceLane: WriterSourceLane;
  allowedSourceLanes?: readonly WriterSourceLane[];
  owner: string;
  baseline: boolean;
  models: readonly string[];
  modelFamilies: readonly WriterModelFamily[];
  legacyNullDefaults: readonly OptionalProvenanceField[];
  disposition: string;
}>;

const ALL_LEGACY_NULLS = ["intentId", "runId", "cohortId", "policyVersion", "mutationIntentId"] as const;

function baseline(
  path: string,
  writerId: string,
  sourceLane: WriterSourceLane,
  owner: string,
  models: readonly string[],
  modelFamilies: readonly WriterModelFamily[],
  disposition: string,
  allowedSourceLanes?: readonly WriterSourceLane[],
): WriterOwnership {
  return Object.freeze({ path, writerId, sourceLane, ...(allowedSourceLanes ? { allowedSourceLanes: Object.freeze([...allowedSourceLanes]) } : {}), owner, baseline: true, models, modelFamilies, legacyNullDefaults: ALL_LEGACY_NULLS, disposition });
}

function supplemental(
  path: string,
  writerId: string,
  sourceLane: WriterSourceLane,
  owner: string,
  models: readonly string[],
  modelFamilies: readonly WriterModelFamily[],
  legacyNullDefaults: readonly OptionalProvenanceField[],
  disposition: string,
): WriterOwnership {
  return Object.freeze({ path, writerId, sourceLane, owner, baseline: false, models, modelFamilies, legacyNullDefaults, disposition });
}

export const M1_WRITER_OWNERSHIP: readonly WriterOwnership[] = Object.freeze([
  baseline("apps/api/src/common/resource-lease.service.ts", "resource-lease-service", "INCUMBENT", "ResourceLeaseService", ["resourceLease"], ["LEASE"], "KEEP_SAFETY_M1"),
  baseline("apps/api/src/crowd-placement/crowd-dispatch.service.ts", "crowd-dispatch-service", "CROWD", "CrowdDispatchService", ["job", "placement"], ["JOB_COMPATIBILITY", "PLACEMENT_PROJECTION"], "MERGE_M4"),
  baseline("apps/api/src/crowd-placement/crowd-placement.service.ts", "crowd-placement-service", "CROWD", "CrowdPlacementService", ["forumApproval", "job", "resourceLease"], ["EXECUTION_GRANT", "JOB_COMPATIBILITY", "LEASE"], "MERGE_M4"),
  baseline("apps/api/src/jobs/jobs.service.ts", "legacy-jobs-service", "INCUMBENT", "JobsService", ["job"], ["JOB_COMPATIBILITY"], "STOP_WRITE_M1"),
  baseline("apps/api/src/jobs/stale-job-recovery-runner.ts", "stale-job-recovery-runner", "INCUMBENT", "StaleJobRecoveryRunner", ["job", "resourceLease"], ["JOB_COMPATIBILITY", "LEASE"], "MERGE_M2_M4"),
  baseline("apps/api/src/platform/platform-agent-placement-completion.ts", "platform-agent-placement-completion", "PLATFORM_V1", "canonical trace compilation helpers", ["adapter", "adapterPlatformBinding", "adapterVersion", "platformRunEvent", "siteContract"], ["ADAPTER_PUBLICATION", "RUN_LEDGER"], "STOP_WRITE_M1"),
  baseline("apps/api/src/platform/platform-agent-registration-tool.ts", "platform-agent-registration-tool", "PLATFORM_V1", "registration/account evidence helpers", ["platformAccount", "registrationMailboxLease", "siteAccountCredential"], ["ACCOUNT_STATE", "REGISTRATION_RESOURCE"], "STOP_WRITE_M1"),
  baseline("apps/api/src/platform/platform-agent-validation-disposition.ts", "platform-agent-validation-disposition", "PLATFORM_V1", "persistAgentValidationDisposition", ["platformRun", "platformRunEvent"], ["RUN_LEDGER"], "MERGE_M2"),
  baseline("apps/api/src/platform/platform-canary.service.ts", "platform-canary-service", "PLATFORM_V1", "PlatformCanaryService", ["adapter", "adapterPlatformBinding", "adapterVersion", "placementAttempt", "platformAccount"], ["ACCOUNT_STATE", "ADAPTER_PUBLICATION", "PLACEMENT_PROJECTION"], "STOP_WRITE_M1"),
  baseline("apps/api/src/platform/platform-conveyor.service.ts", "platform-conveyor-service", "VNEXT", "PlatformConveyorRepository", ["placementMutationIntent", "productionCleanLoginApproval"], ["EXECUTION_GRANT", "MUTATION_INTENT"], "KEEP_SAFETY_M1"),
  baseline("apps/api/src/platform/platform-placement-mutation-intent.ts", "platform-placement-mutation-intent", "PLATFORM_V1", "preparePlacementMutationIntent/finalizePlacementMutationIntent", ["placementMutationIntent"], ["MUTATION_INTENT"], "KEEP_SAFETY_M1"),
  baseline("apps/api/src/platform/platform-registration-execution-authorization.service.ts", "legacy-registration-execution-authorization", "LEGACY", "retired registration approval service tombstone", [], [], "DELETE_DOMAIN_JOURNEY_CUTOVER"),
  baseline("apps/api/src/platform/platform-registration-mailbox-allocation.service.ts", "legacy-registration-mailbox-allocation", "LEGACY", "PlatformRegistrationMailboxAllocationService", ["registrationMailboxAllocationReceipt", "registrationMailboxLease"], ["LEASE", "REGISTRATION_RESOURCE"], "MERGE_M1_M2"),
  baseline("apps/api/src/platform/platform-registration-mailbox-lease-recovery.service.ts", "legacy-registration-mailbox-lease-recovery", "LEGACY", "PlatformRegistrationMailboxLeaseRecoveryService", ["registrationMailboxLease"], ["LEASE", "REGISTRATION_RESOURCE"], "MERGE_M1_M2"),
  baseline("apps/api/src/platform/platform-run.service.ts", "platform-run-service", "PLATFORM_V1", "PlatformRunService", ["placementAttempt", "placementEvidence", "placementMutationIntent", "platformRun", "platformRunEvent"], ["MUTATION_INTENT", "PLACEMENT_PROJECTION", "RUN_LEDGER", "VERIFICATION_EVIDENCE"], "MERGE_M1_M2", ["PLATFORM_V1", "VNEXT", "LEGACY"]),
  baseline("apps/api/src/platform/production-clean-login-runner.ts", "production-clean-login-runner", "LEGACY", "ProductionCleanLoginRunner", ["platformAccount", "productionCleanLoginApproval"], ["ACCOUNT_STATE", "EXECUTION_GRANT"], "MERGE_M2"),
  baseline("apps/api/src/projects/projects.service.ts", "legacy-project-service", "INCUMBENT", "ProjectsService", ["job"], ["JOB_COMPATIBILITY"], "MERGE_M2_M4"),
  baseline("apps/api/src/site-checks/site-checks.service.ts", "site-checks-service", "LEGACY", "SiteChecksService", ["job"], ["JOB_COMPATIBILITY"], "STOP_WRITE_M1"),
  baseline("apps/api/src/sites/authorized-site-onboarding.service.ts", "authorized-site-onboarding", "INCUMBENT", "AuthorizedSiteOnboardingService", ["sitePermissionEvidence"], ["PERMISSION_AUTHORITY"], "KEEP_SAFETY"),
  baseline("apps/api/src/sites/scenario-smoke-job.ts", "scenario-smoke-job", "LEGACY", "createScenarioSmokeJob", ["job", "resourceLease"], ["JOB_COMPATIBILITY", "LEASE"], "MERGE_M4"),
  baseline("apps/api/src/sites/site-learning-runner.service.ts", "site-learning-runner", "LEGACY", "SiteLearningRunnerService", ["placement"], ["PLACEMENT_PROJECTION"], "MERGE_M4"),
  baseline("apps/api/src/sites/site-permission-evidence-intake.service.ts", "site-permission-evidence-intake", "INCUMBENT", "SitePermissionEvidenceIntakeService", ["sitePermissionEvidence"], ["PERMISSION_AUTHORITY"], "KEEP_SAFETY"),
  baseline("apps/api/src/sites/sites.service.ts", "sites-service", "LEGACY", "SitesService", ["job", "placement", "resourceLease"], ["JOB_COMPATIBILITY", "LEASE", "PLACEMENT_PROJECTION"], "MERGE_M4"),
  baseline("apps/api/src/sites/strict-pilot-reverification.ts", "strict-pilot-reverification", "LEGACY", "runStrictPilotReverification", ["placement"], ["PLACEMENT_PROJECTION", "VERIFICATION_EVIDENCE"], "MERGE_M4"),
  baseline("apps/api/src/worker/site-account-credentials.ts", "site-account-credentials", "INCUMBENT", "upsertSiteAccountCredential", ["siteAccountCredential"], ["ACCOUNT_STATE"], "MERGE_M2"),
  baseline("apps/api/src/worker/sprint500-placement.service.ts", "sprint500-placement-service", "LEGACY", "Sprint500PlacementService", ["job", "placement", "resourceLease"], ["JOB_COMPATIBILITY", "LEASE", "PLACEMENT_PROJECTION"], "REPLACE_M1_M2"),
  baseline("apps/api/src/worker/sprint500-registration.service.ts", "sprint500-registration-service", "LEGACY", "Sprint500RegistrationService", ["resourceLease", "siteAccountCredential"], ["ACCOUNT_STATE", "LEASE", "REGISTRATION_RESOURCE"], "MERGE_M2"),
  baseline("apps/api/src/worker/worker.service.ts", "worker-service", "LEGACY", "retired WorkerService tombstone", ["job", "placement", "siteAccountCredential"], ["ACCOUNT_STATE", "JOB_COMPATIBILITY", "PLACEMENT_PROJECTION"], "DELETE_STAGE8"),
  supplemental("apps/api/src/platform/platform-budget-ledger.ts", "platform-budget-ledger", "VNEXT", "PrismaBudgetLedger", ["budgetLedgerEntry"], ["BUDGET_LEDGER"], ["runId", "cohortId", "mutationIntentId"], "KEEP_VNEXT"),
  supplemental("apps/api/src/platform/platform-mutation-admission.ts", "platform-mutation-admission", "VNEXT", "PrismaMutationAdmission", ["budgetLedgerEntry", "placementMutationIntent", "siteAccountCredential"], ["ACCOUNT_STATE", "BUDGET_LEDGER", "MUTATION_INTENT", "REGISTRATION_RESOURCE"], ["cohortId"], "KEEP_VNEXT"),
  supplemental("apps/api/src/platform/platform-placement-fulfillment-durable.ts", "platform-placement-fulfillment-durable", "VNEXT", "PrismaPlacementFulfillmentRepository", ["adapter", "adapterPlatformBinding", "adapterVersion", "budgetLedgerEntry", "placementAttempt", "placementEvidence", "placementMutationIntent", "platformAccount", "platformRun", "platformRunEvent", "registrationMailboxLease", "resourceLease", "siteAccountCredential", "vNextAdapterApproval"], ["ACCOUNT_STATE", "ADAPTER_PUBLICATION", "BUDGET_LEDGER", "LEASE", "MUTATION_INTENT", "PLACEMENT_PROJECTION", "REGISTRATION_RESOURCE", "RUN_LEDGER", "VERIFICATION_EVIDENCE"], ["mutationIntentId"], "KEEP_VNEXT"),
  supplemental("apps/api/src/platform/platform-vnext-adapter-registry.service.ts", "vnext:adapter-registry", "VNEXT", "PlatformVNextAdapterRegistryService", ["adapter", "adapterPlatformBinding", "adapterVersion", "productionCleanLoginApproval", "vNextAdapterApproval"], ["ADAPTER_PUBLICATION", "EXECUTION_GRANT"], ALL_LEGACY_NULLS, "KEEP_VNEXT"),
  supplemental("apps/api/src/platform/platform-fulfillment-registration-resource.service.ts", "platform-fulfillment-registration-resource", "VNEXT", "PlatformFulfillmentRegistrationResourceService", ["siteAccountCredential"], ["ACCOUNT_STATE", "REGISTRATION_RESOURCE"], ["mutationIntentId"], "KEEP_VNEXT"),
  supplemental("apps/api/src/platform/platform-account-proof-authority.ts", "platform-account-proof-intake", "VNEXT", "intakeSubmittedAccountProof", ["siteAccountCredential"], ["ACCOUNT_STATE"], ALL_LEGACY_NULLS, "KEEP_VNEXT"),
  supplemental("apps/api/scripts/cleanup-sites-without-successful-placement.ts", "cleanup-sites-without-successful-placement", "LEGACY", "cleanupSitesWithoutSuccessfulPlacement", ["job"], ["JOB_COMPATIBILITY"], ALL_LEGACY_NULLS, "FREEZE_AND_REMOVE_M4"),
  supplemental("apps/api/scripts/import-legacy-history.ts", "legacy-history-import", "LEGACY", "importLegacyHistory", ["job", "placement"], ["JOB_COMPATIBILITY", "PLACEMENT_PROJECTION"], ALL_LEGACY_NULLS, "FREEZE_AFTER_M1"),
  supplemental("apps/api/scripts/reanalyze-site-candidates.ts", "reanalyze-site-candidates", "LEGACY", "reanalyzeSiteCandidates", ["job", "resourceLease"], ["JOB_COMPATIBILITY", "LEASE"], ALL_LEGACY_NULLS, "MERGE_M4"),
  supplemental("apps/api/scripts/reconcile-live-evidence.ts", "reconcile-live-evidence", "LEGACY", "reconcileLiveEvidence", ["job", "placement"], ["JOB_COMPATIBILITY", "PLACEMENT_PROJECTION", "VERIFICATION_EVIDENCE"], ALL_LEGACY_NULLS, "MERGE_M4"),
  supplemental("apps/api/scripts/reconcile-readiness-state.ts", "reconcile-readiness-state", "LEGACY", "reconcileReadinessState", ["job"], ["JOB_COMPATIBILITY"], ALL_LEGACY_NULLS, "MERGE_M4"),
  supplemental("apps/api/scripts/restore-superseded-smoke-status.ts", "restore-superseded-smoke-status", "LEGACY", "restoreSupersededSmokeStatus", ["job", "resourceLease"], ["JOB_COMPATIBILITY", "LEASE"], ALL_LEGACY_NULLS, "MERGE_M4"),
  supplemental("apps/api/scripts/run-crowd-controlled-smoke.ts", "crowd-controlled-smoke-script", "LEGACY", "runCrowdControlledSmoke", ["job", "siteAccountCredential", "sitePermissionEvidence"], ["ACCOUNT_STATE", "JOB_COMPATIBILITY", "PERMISSION_AUTHORITY"], ALL_LEGACY_NULLS, "FREEZE_AFTER_M1"),
  supplemental("apps/api/scripts/run-linkbuilding-500-sprint.ts", "linkbuilding-500-sprint-script", "LEGACY", "runLinkbuilding500Sprint", ["sitePermissionEvidence"], ["PERMISSION_AUTHORITY"], ALL_LEGACY_NULLS, "FREEZE_AFTER_M1"),
  supplemental("apps/api/scripts/smoke-blogc-magic-link.ts", "smoke-blogc-magic-link", "LEGACY", "smokeBlogCMagicLink", ["job"], ["JOB_COMPATIBILITY"], ALL_LEGACY_NULLS, "FREEZE_AFTER_M1"),
]);

export const M1_BASELINE_WRITER_PATHS = Object.freeze(M1_WRITER_OWNERSHIP.filter((entry) => entry.baseline).map((entry) => entry.path));

export type WriterProvenance = Readonly<{
  writerId: string;
  sourceLane: WriterSourceLane;
  intentId: string | null;
  runId: string | null;
  cohortId: string | null;
  policyVersion: string | null;
  mutationIntentId: string | null;
}>;

export function buildWriterProvenance(
  writerId: string,
  input: Partial<Record<OptionalProvenanceField, string | null>> = {},
  sourceLane?: WriterSourceLane,
): WriterProvenance {
  const writer = M1_WRITER_OWNERSHIP.find((candidate) => candidate.writerId === writerId);
  if (!writer) throw new Error(`WRITER_NOT_REGISTERED:${writerId}`);
  const resolvedSourceLane = sourceLane ?? writer.sourceLane;
  if (!(writer.allowedSourceLanes ?? [writer.sourceLane]).includes(resolvedSourceLane)) {
    throw new Error(`WRITER_SOURCE_LANE_NOT_ALLOWED:${writerId}:${resolvedSourceLane}`);
  }
  const value = (field: OptionalProvenanceField) => {
    const candidate = input[field] ?? null;
    if (candidate !== null && !/^[A-Za-z0-9][A-Za-z0-9:._/@+-]{0,255}$/u.test(candidate)) {
      throw new Error(`WRITER_PROVENANCE_VALUE_INVALID:${field}`);
    }
    return candidate;
  };
  return Object.freeze({
    writerId: writer.writerId,
    sourceLane: resolvedSourceLane,
    intentId: value("intentId"),
    runId: value("runId"),
    cohortId: value("cohortId"),
    policyVersion: value("policyVersion"),
    mutationIntentId: value("mutationIntentId"),
  });
}

export function buildWriterStamp(writerId: string, requestedSourceLane?: WriterSourceLane): Pick<WriterProvenance, "writerId" | "sourceLane"> {
  const { sourceLane } = buildWriterProvenance(writerId, {}, requestedSourceLane);
  return Object.freeze({ writerId, sourceLane });
}

export type DirectPrismaWriter = Readonly<{
  path: string;
  writes: readonly Readonly<{ model: string; operations: readonly string[] }>[];
}>;

export function scanDirectPrismaWriters(
  files: Readonly<Record<string, string>>,
  models: readonly string[],
): readonly DirectPrismaWriter[] {
  const allowed = new Set(models);
  const write = /\b[A-Za-z_$][A-Za-z0-9_$]*\.([a-z][A-Za-z0-9_]*)\s*\.\s*(createMany|create|updateMany|update|upsert|deleteMany|delete)\s*\(/gu;
  return Object.entries(files).flatMap(([rawPath, source]) => {
    const operations = new Map<string, Set<string>>();
    for (const match of source.matchAll(write)) {
      const model = match[1]!;
      if (!allowed.has(model)) continue;
      const existing = operations.get(model) ?? new Set<string>();
      existing.add(match[2]!);
      operations.set(model, existing);
    }
    if (!operations.size) return [];
    const path = rawPath.split("\\").join("/");
    return [{
      path,
      writes: [...operations].sort(([left], [right]) => left.localeCompare(right)).map(([model, values]) => ({ model, operations: [...values].sort() })),
    }];
  }).sort((left, right) => left.path.localeCompare(right.path));
}

export function assertWriterOwnershipCoverage(
  scan: readonly DirectPrismaWriter[],
  registry: readonly WriterOwnership[],
  requiredPaths: readonly string[] = [],
): void {
  const byPath = new Map(registry.map((entry) => [entry.path, entry]));
  for (const writer of scan) {
    const registered = byPath.get(writer.path);
    const unknownWrites = writer.writes.filter((write) => !registered?.models.includes(write.model));
    if (!registered || unknownWrites.length) {
      const writes = (unknownWrites.length ? unknownWrites : writer.writes)
        .flatMap((entry) => entry.operations.map((operation) => `${entry.model}.${operation}`)).join(",");
      throw new Error(`UNREGISTERED_PRISMA_WRITER:${writer.path}:${writes}`);
    }
  }
  const scanned = new Set(scan.map((entry) => entry.path));
  for (const path of requiredPaths) {
    const entry = byPath.get(path);
    if (!entry?.baseline) throw new Error(`BASELINE_WRITER_NOT_REGISTERED:${path}`);
    if (!scanned.has(path)) throw new Error(`BASELINE_WRITER_NOT_DETECTED:${path}`);
  }
}
