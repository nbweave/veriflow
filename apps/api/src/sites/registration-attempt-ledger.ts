import { JobPurpose, Prisma } from "@prisma/client";
import { internalScenarioMode } from "./internal-scenario-binding";

const REGISTRATION_SITE_LOCK_PREFIX = "site-registration-attempt:";

export interface RegistrationAttemptLedgerCandidate {
  id: string;
  analysis: unknown;
}

export async function lockSiteRegistrationAttemptTx(tx: Prisma.TransactionClient, siteId: string) {
  if (typeof tx.$executeRaw !== "function") return;
  await tx.$executeRaw(
    Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${`${REGISTRATION_SITE_LOCK_PREFIX}${siteId}`}))`
  );
}

export async function siteRegistrationAttemptGateFailureTx(
  tx: Prisma.TransactionClient,
  input: {
    siteId: string;
    candidate: RegistrationAttemptLedgerCandidate;
    retryRequested: boolean;
  }
) {
  const scenarioModel = (tx as unknown as {
    siteScenario?: {
      findMany?: (input: unknown) => Promise<Array<{ id: string; schema: unknown }>>;
    };
  }).siteScenario;
  const scenarios = typeof scenarioModel?.findMany === "function"
    ? await scenarioModel.findMany({
        where: { siteId: input.siteId },
        select: { id: true, schema: true }
      })
    : [];
  const probeScenarioIds = scenarios
    .filter((scenario) => internalScenarioMode(scenario.schema) === "probeOnly")
    .map((scenario) => scenario.id);
  const latestAttempt = await tx.job.findFirst({
    where: {
      siteId: input.siteId,
      OR: [
        { purpose: JobPurpose.registration_probe },
        { selectionReason: { contains: "registration_probe:" } },
        ...probeScenarioIds.map((scenarioId) => ({
          selectionReason: { contains: `scenario_smoke:${scenarioId}` }
        }))
      ]
    },
    orderBy: { createdAt: "desc" },
    select: {
      id: true,
      status: true,
      selectionReason: true,
      createdAt: true
    }
  });
  if (!latestAttempt) return null;

  const analysis = record(input.candidate.analysis);
  const probe = record(analysis?.registrationProbe);
  const preparationRegistration = record(record(analysis?.sitePreparation)?.registration);
  const referencedJobIds = new Set(
    [stringValue(probe?.jobId), stringValue(preparationRegistration?.jobId)].filter(
      (value): value is string => Boolean(value)
    )
  );
  const sameCandidate = String(latestAttempt.selectionReason ?? "").includes(
    `registration_probe:${input.candidate.id}`
  );
  const failedState = probe?.status === "failed" || preparationRegistration?.status === "registration_failed";
  if (
    input.retryRequested &&
    failedState &&
    ["failed", "dead_letter", "manual_review"].includes(latestAttempt.status) &&
    sameCandidate &&
    referencedJobIds.has(latestAttempt.id)
  ) {
    return null;
  }

  return "This Site already has a durable registration attempt; only the same candidate's controlled failed-job retry is allowed";
}

function record(input: unknown): Record<string, unknown> | null {
  return input && typeof input === "object" && !Array.isArray(input)
    ? input as Record<string, unknown>
    : null;
}

function stringValue(input: unknown) {
  return typeof input === "string" && input.trim() ? input.trim() : null;
}
