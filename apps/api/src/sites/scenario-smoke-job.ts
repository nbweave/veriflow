import { JobPurpose, Prisma, ResourceLeaseKind, ResourceLeaseStatus, type Site, type SiteScenario } from "@prisma/client";
import { siteMutationPermissionFailure } from "./site-mutation-permission";
import { isSafeAuthenticatedMappingScenarioSchema } from "./site-scenario-schema";
import { activeSitePermissionWhere, sitePermissionEvidenceFailure } from "./cms-permission-gate";
import { PLACEMENT_PROXY_AVAILABILITY_WHERE } from "../common/proxy-pool-eligibility";
import { buildWriterStamp } from "../common/m1-writer-ownership";
import {
  resolveEmailRuntimeReadiness,
  IMAP_SUPPORTED_EMAIL_PROVIDERS,
  type EmailRuntimeSecretReader
} from "../emails/email-runtime-eligibility";
import { internalScenarioCreationBindingFailure } from "./internal-scenario-binding";

const SCENARIO_SMOKE_WRITER = buildWriterStamp("scenario-smoke-job");

export interface ScenarioSmokeJobInput {
  targetUrl: string;
  anchor?: string;
  description?: string;
  timeoutSeconds: number;
  projectNumber?: string;
  siteIntakeCandidateId?: string;
  learningAttemptId?: string;
  candidateTestIndex?: number;
  maxAttempts?: number;
  resourceLeaseTtlSeconds?: number;
  updateScenarioSmoke?: boolean;
  registrationProbeCandidateId?: string;
  authenticatedMappingCandidateId?: string;
  authenticatedPlacementCandidateId?: string;
  reuseEmailAccountId?: string;
  sitePublishingCredentialId?: string;
  sitePermissionEvidenceId?: string;
  purpose?: JobPurpose;
}

export class ScenarioSmokeJobError extends Error {
  constructor(message: string) {
    super(message);
  }
}

export interface ScenarioSmokeJobDependencies {
  readEmailSecret?: EmailRuntimeSecretReader;
}

export const EMAIL_RUNTIME_ACCOUNT_PROVIDER_WHERE = {
  OR: [
    { provider: { in: [...IMAP_SUPPORTED_EMAIL_PROVIDERS], mode: "insensitive" } },
    { provider: { endsWith: ".rambler.ru", mode: "insensitive" } },
    {
      AND: [
        { OR: [{ provider: null }, { provider: "" }] },
        {
          OR: [
            { email: { endsWith: "@rambler.ru", mode: "insensitive" } },
            { email: { endsWith: ".rambler.ru", mode: "insensitive" } },
            { email: { endsWith: "@outlook.com", mode: "insensitive" } },
            { email: { endsWith: "@hotmail.com", mode: "insensitive" } },
            { email: { endsWith: "@live.com", mode: "insensitive" } }
          ]
        }
      ]
    }
  ]
} satisfies Prisma.EmailAccountWhereInput;

export async function createScenarioSmokeJob(
  tx: Prisma.TransactionClient,
  scenario: SiteScenario & { site: Site },
  input: ScenarioSmokeJobInput,
  dependencies: ScenarioSmokeJobDependencies = {}
) {
  const bindingFailure = internalScenarioCreationBindingFailure(scenario.schema, {
    ...input,
    purpose: input.purpose ?? resolveJobPurpose(input)
  });
  if (bindingFailure) throw new ScenarioSmokeJobError(bindingFailure);
  const authenticatedMappingOnly = Boolean(input.authenticatedMappingCandidateId) &&
    scenario.site.executorType === "playwright" &&
    input.updateScenarioSmoke === false &&
    !input.registrationProbeCandidateId &&
    !input.authenticatedPlacementCandidateId &&
    !input.siteIntakeCandidateId &&
    !input.learningAttemptId &&
    input.candidateTestIndex === undefined &&
    isSafeAuthenticatedMappingScenarioSchema(scenario.schema);
  if (!authenticatedMappingOnly) {
    const permissionFailure = siteMutationPermissionFailure(scenario.site);
    if (permissionFailure) throw new ScenarioSmokeJobError(permissionFailure);
  }

  const permissionEvidence = authenticatedMappingOnly
    ? null
    : await tx.sitePermissionEvidence.findFirst({
        where: {
          siteId: scenario.siteId,
          ...(input.sitePermissionEvidenceId ? { id: input.sitePermissionEvidenceId } : {}),
          ...activeSitePermissionWhere()
        },
        orderBy: { createdAt: "desc" }
      });
  if (!authenticatedMappingOnly) {
    const evidenceFailure = sitePermissionEvidenceFailure(permissionEvidence, scenario.siteId);
    if (evidenceFailure) throw new ScenarioSmokeJobError(evidenceFailure);
  }

  const smokeAnchor = scenario.site.supportsAnchor ? input.anchor?.trim() : undefined;
  const now = new Date();
  const expiresAt = new Date(now.getTime() + (input.resourceLeaseTtlSeconds ?? 900) * 1000);

  const activeSiteLease = await tx.resourceLease.findFirst({
    where: {
      kind: ResourceLeaseKind.site,
      resourceId: scenario.siteId,
      status: ResourceLeaseStatus.active,
      expiresAt: { gt: now }
    },
    select: { id: true }
  });
  if (activeSiteLease) throw new ScenarioSmokeJobError("Site is currently leased by another job");

  const [leasedProxyResourceIds, leasedEmailResourceIds] = await Promise.all([
    scenario.site.requiresProxy
      ? tx.resourceLease.findMany({
          where: { kind: ResourceLeaseKind.proxy, status: ResourceLeaseStatus.active, expiresAt: { gt: now } },
          select: { resourceId: true }
        })
      : Promise.resolve([]),
    scenario.site.requiresEmail
      ? tx.resourceLease.findMany({
          where: { kind: ResourceLeaseKind.email, status: ResourceLeaseStatus.active, expiresAt: { gt: now } },
          select: { resourceId: true }
        })
      : Promise.resolve([])
  ]);
  const leasedProxyIds = leasedProxyResourceIds.map((lease) => lease.resourceId);
  const leasedEmailIds = leasedEmailResourceIds.map((lease) => lease.resourceId);

  const [proxyEndpoint, emailAccount] = await Promise.all([
    scenario.site.requiresProxy
      ? tx.proxyEndpoint.findFirst({
          where: { ...PLACEMENT_PROXY_AVAILABILITY_WHERE, id: { notIn: leasedProxyIds } },
          orderBy: [{ errorCount: "asc" }, { updatedAt: "asc" }]
        })
      : Promise.resolve(null),
    input.reuseEmailAccountId
      ? tx.emailAccount.findFirst({
          where: {
            status: { in: ["available", "used"] },
            secretRef: { not: null },
            ...EMAIL_RUNTIME_ACCOUNT_PROVIDER_WHERE,
            AND: [{ id: input.reuseEmailAccountId }, { id: { notIn: leasedEmailIds } }]
          }
        })
      : scenario.site.requiresEmail
      ? tx.emailAccount.findFirst({
          where: {
            status: "available",
            secretRef: { not: null },
            ...EMAIL_RUNTIME_ACCOUNT_PROVIDER_WHERE,
            id: { notIn: leasedEmailIds }
          },
          orderBy: [{ updatedAt: "asc" }]
        })
      : Promise.resolve(null)
  ]);
  if (scenario.site.requiresProxy && !proxyEndpoint) {
    throw new ScenarioSmokeJobError("No placement-enabled proxy endpoint in an active placement-enabled pool is available for smoke test");
  }
  if ((scenario.site.requiresEmail || input.reuseEmailAccountId) && !emailAccount) {
    throw new ScenarioSmokeJobError(input.reuseEmailAccountId ? "No reusable email account available for smoke test" : "No available email account for smoke test");
  }
  if (emailAccount) {
    const emailReadiness = await resolveEmailRuntimeReadiness(emailAccount, dependencies.readEmailSecret);
    if (!emailReadiness.ready) throw new ScenarioSmokeJobError(emailReadiness.code);
  }

  // Resource admission above is read-only. Expire stale leases only after all
  // required runtime resources have passed validation, so an admission failure
  // cannot partially mutate the control plane.
  await tx.resourceLease.updateMany({
    where: { status: ResourceLeaseStatus.active, expiresAt: { lte: now } },
    data: { status: ResourceLeaseStatus.expired, releasedAt: now, reason: "lease_ttl_expired", ...SCENARIO_SMOKE_WRITER }
  });

  const project = await tx.project.create({
    data: {
      number: input.projectNumber ?? `SMOKE-${sanitizeProjectNumber(scenario.site.domain)}-${Date.now()}`,
      targetUrl: input.targetUrl,
      requiredLinks: 1,
      priority: Math.max(0, scenario.site.priority),
      notes: input.authenticatedPlacementCandidateId
        ? `Authenticated placement canary for ${scenario.site.domain} v${scenario.version}. Uses only exact registered-account selectors and requires public smoke verification.`
        : input.authenticatedMappingCandidateId
        ? `Authenticated mapping probe for ${scenario.site.domain} v${scenario.version}. No target URL may be written or published.`
        : input.registrationProbeCandidateId
        ? `Registration-only probe for ${scenario.site.domain} v${scenario.version}. No target URL may be written or published.`
        : `Scenario smoke for ${scenario.site.domain} v${scenario.version}`,
      targetLinks: {
        create: {
          url: input.targetUrl,
          anchor: smokeAnchor || undefined,
          description: input.description,
          linkFormat: smokeAnchor ? "anchor_html" : "plain_url"
        }
      }
    },
    include: { targetLinks: true }
  });

  const targetLink = project.targetLinks[0];
  const job = await tx.job.create({
    data: {
      projectId: project.id,
      siteId: scenario.siteId,
      targetLinkId: targetLink.id,
      proxyEndpointId: proxyEndpoint?.id,
      emailAccountId: emailAccount?.id,
      sitePublishingCredentialId: input.sitePublishingCredentialId,
      sitePermissionEvidenceId: permissionEvidence?.id,
      status: "queued",
      purpose: input.purpose ?? resolveJobPurpose(input),
      executorType: scenario.site.executorType,
      priority: project.priority,
      timeoutSeconds: input.timeoutSeconds,
      maxAttempts: input.maxAttempts,
      selectionReason: buildSelectionReason(scenario.id, input),
      ...SCENARIO_SMOKE_WRITER,
    }
  });
  try {
    const leases: Prisma.ResourceLeaseCreateManyInput[] = [
      {
        kind: ResourceLeaseKind.site,
        resourceId: scenario.siteId,
        projectId: project.id,
        jobId: job.id,
        siteId: scenario.siteId,
        reason: input.authenticatedPlacementCandidateId ? "authenticated_placement" : input.authenticatedMappingCandidateId ? "authenticated_mapping" : input.registrationProbeCandidateId ? "registration_probe" : "scenario_smoke",
        expiresAt,
        ...SCENARIO_SMOKE_WRITER,
      }
    ];
    if (proxyEndpoint) {
      leases.push({
        kind: ResourceLeaseKind.proxy,
        resourceId: proxyEndpoint.id,
        projectId: project.id,
        jobId: job.id,
        proxyEndpointId: proxyEndpoint.id,
        reason: input.authenticatedPlacementCandidateId ? "authenticated_placement" : input.authenticatedMappingCandidateId ? "authenticated_mapping" : input.registrationProbeCandidateId ? "registration_probe" : "scenario_smoke",
        expiresAt,
        ...SCENARIO_SMOKE_WRITER,
      });
    }
    if (emailAccount) {
      leases.push({
        kind: ResourceLeaseKind.email,
        resourceId: emailAccount.id,
        projectId: project.id,
        jobId: job.id,
        emailAccountId: emailAccount.id,
        reason: input.authenticatedPlacementCandidateId ? "authenticated_placement" : input.authenticatedMappingCandidateId ? "authenticated_mapping" : input.registrationProbeCandidateId ? "registration_probe" : "scenario_smoke",
        expiresAt,
        ...SCENARIO_SMOKE_WRITER,
      });
    }

    await tx.resourceLease.createMany({
      data: leases
    });
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
      throw new ScenarioSmokeJobError("A smoke job resource was leased before the job could be queued");
    }
    throw error;
  }
  if (emailAccount) {
    await tx.emailAccount.update({
      where: { id: emailAccount.id },
      data: { status: "reserved", projectId: project.id }
    });
  }

  if (input.updateScenarioSmoke !== false) {
    await tx.siteScenario.update({
      where: { id: scenario.id },
      data: {
        lastSmokeStatus: "queued",
        lastSmokeJobId: job.id,
        lastSmokeAt: new Date(),
        lastSmokeMessage: "Smoke job queued"
      }
    });
  }

  return { project, job };
}

function resolveJobPurpose(input: ScenarioSmokeJobInput): JobPurpose {
  if (input.authenticatedPlacementCandidateId) return JobPurpose.authenticated_placement;
  if (input.authenticatedMappingCandidateId) return JobPurpose.authenticated_mapping;
  if (input.registrationProbeCandidateId) return JobPurpose.registration_probe;
  if (input.learningAttemptId) return JobPurpose.learning;
  if (input.siteIntakeCandidateId || input.candidateTestIndex !== undefined) return JobPurpose.candidate_test;
  return JobPurpose.scenario_smoke;
}

function sanitizeProjectNumber(input: string): string {
  return input.replace(/[^a-zA-Z0-9_-]+/g, "-").replace(/^-|-$/g, "").slice(0, 48) || "site";
}

function buildSelectionReason(scenarioId: string, input: ScenarioSmokeJobInput): string {
  const tokens = [`scenario_smoke:${scenarioId}`];
  if (input.siteIntakeCandidateId) tokens.push(`site_candidate:${input.siteIntakeCandidateId}`);
  if (input.learningAttemptId) tokens.push(`learning_attempt:${input.learningAttemptId}`);
  if (input.candidateTestIndex !== undefined) tokens.push(`candidate_test:${input.candidateTestIndex}`);
  if (input.registrationProbeCandidateId) tokens.push(`registration_probe:${input.registrationProbeCandidateId}`);
  if (input.authenticatedMappingCandidateId) tokens.push(`authenticated_mapping:${input.authenticatedMappingCandidateId}`);
  if (input.authenticatedPlacementCandidateId) tokens.push(`authenticated_placement:${input.authenticatedPlacementCandidateId}`);
  return tokens.join(";");
}
