import type { PrismaService } from "../prisma/prisma.service";
import { executionScopeContract, normalizeExecutionScope, researchRouteAllowed } from "./platform-conveyor-contract";
import { structuredReadonlyAdmissionBlocker } from "./platform-structured-readonly-policy";
import { assertProjectResearchStage } from "../projects/project-research-budget";
import { siteLaboratoryCandidatePlan } from "./site-laboratory-contract";

const AUTHORITY = Symbol("conveyor-readonly-research-authority");
const POLICY_VERSION = "placement-conveyor-policy-v1";

export const CONVEYOR_HTTP_RESEARCH_LIMITS = { maxPages: 4, maxRequests: 8 } as const;
export const CONVEYOR_BROWSER_RESEARCH_LIMITS = { maxPages: 4, maxBrowserSeconds: 30, maxRequests: 64 } as const;

type AuthorityScope = Readonly<{ conveyorId?: string; attemptId?: string; batchId?: string; expiresAt?: number; siteId: string; domain: string }>;
export type ConveyorReadonlyResearchAuthority = Readonly<{ [AUTHORITY]: AuthorityScope }>;
export type ConveyorReadonlyResearchPurpose = "HTTP" | "BROWSER";

export class PlatformResearchAuthorityError extends Error {
  constructor(readonly code: "READONLY_RESEARCH_NOT_AUTHORIZED" | "RESEARCH_FEATURE_DISABLED" | "BROWSER_RUNTIME_DISABLED") {
    super(code);
    this.name = "PlatformResearchAuthorityError";
  }
}

/** Mints a process-local capability only from the current durable conveyor
 * attempt. JSON/request input cannot construct or replay this token. */
export class PlatformConveyorReadonlyResearchAuthority {
  constructor(private readonly prisma: PrismaService) {}

  async authorize(input: { conveyorId: string; attemptId: string; siteId: string; domain: string }): Promise<ConveyorReadonlyResearchAuthority> {
    const attempt = await this.prisma.placementConveyorAttempt.findUnique({
      where: { id: input.attemptId },
      select: {
        id: true, conveyorId: true, status: true, route: true, domain: true, siteId: true, permissionEvidenceId: true,
        site: { select: {
          id: true, domain: true, url: true, status: true, automationAllowed: true, requiresCaptcha: true, requiresProxy: true, disabledUntil: true, permissionSource: true,
          accountCredentials: { select: { id: true, status: true } }
        } },
        permissionEvidence: { select: { id: true, siteId: true, scope: true, revokedAt: true, validUntil: true } },
        conveyor: { select: { status: true, concurrency: true, targetLinkId: true, policy: true } }
      }
    });
    const domain = normalizeDomain(input.domain);
    const site = attempt?.site;
    const conveyor = attempt?.conveyor;
    const policy = record(conveyor?.policy);
    const admission = record(policy.admission);
    const existingAccount = record(record(policy.existingAccountsByDomain)[domain]);
    const executionScope = safeExecutionScope(policy.executionScope);
    const scope = executionScope ? executionScopeContract(executionScope) : null;
    const existingAccountCompatible = !scope?.requiresExistingAccount || typeof existingAccount.credentialId === "string"
      && site?.accountCredentials.some((credential) => credential.id === existingAccount.credentialId && credential.status === "confirmed");
    const policyCompatible = Boolean(scope && policy.maxPlacementMutations === scope.maxPlacementMutations && existingAccountCompatible);
    const readOnlyAuthority = admission.readOnlyAutomationAuthorized === true && admission.mutationAuthorizationJustInTime === true
      || admission.automationAllowed === true && admission.structuredPermissionEvidence === true;
    const valid = attempt?.id === input.attemptId
      && attempt.conveyorId === input.conveyorId
      && attempt.status === "RUNNING"
      && Boolean(executionScope && researchRouteAllowed(executionScope, attempt.route))
      && normalizeDomain(attempt.domain) === domain
      && attempt.siteId === input.siteId
      && site?.id === input.siteId
      && normalizeDomain(site?.domain) === domain
      && structuredReadonlyAdmissionBlocker(site) === null
      && conveyor?.status === "RUNNING"
      && conveyor.concurrency === 1
      && policy.schemaVersion === POLICY_VERSION
      && policy.targetLinkId === conveyor.targetLinkId
      && policy.captchaSolves === 0
      && policyCompatible
      && policy.concurrency === 1
      && bounded(policy.perDomainAiBudgetUsd, .01, 1.15)
      && boundedInteger(policy.maxRegistrationSubmissions, executionScope === "ANONYMOUS_READONLY_RESEARCH" ? 0 : 1, executionScope === "ANONYMOUS_READONLY_RESEARCH" ? 0 : 2)
      && readOnlyAuthority;
    if (!valid) throw new PlatformResearchAuthorityError("READONLY_RESEARCH_NOT_AUTHORIZED");
    const token = Object.create(null) as { [AUTHORITY]: AuthorityScope };
    Object.defineProperty(token, AUTHORITY, { value: Object.freeze({ conveyorId: input.conveyorId, attemptId: input.attemptId, siteId: input.siteId, domain }), enumerable: false });
    return Object.freeze(token);
  }
}

export function allowsConveyorReadonlyResearch(
  authority: unknown,
  purpose: ConveyorReadonlyResearchPurpose,
  input: { siteId: string; maxPages: number; maxRequests: number; maxBrowserSeconds?: number }
) {
  const scope = authority && typeof authority === "object" ? (authority as Partial<ConveyorReadonlyResearchAuthority>)[AUTHORITY] : undefined;
  if (!scope || scope.siteId !== input.siteId || scope.expiresAt !== undefined && scope.expiresAt <= Date.now()) return false;
  if (scope.batchId && purpose !== "BROWSER") return false;
  if (purpose === "HTTP") return input.maxPages === CONVEYOR_HTTP_RESEARCH_LIMITS.maxPages && input.maxRequests === CONVEYOR_HTTP_RESEARCH_LIMITS.maxRequests && input.maxBrowserSeconds === undefined;
  if (purpose !== "BROWSER") return false;
  return input.maxPages === CONVEYOR_BROWSER_RESEARCH_LIMITS.maxPages
    && input.maxRequests === CONVEYOR_BROWSER_RESEARCH_LIMITS.maxRequests
    && input.maxBrowserSeconds === CONVEYOR_BROWSER_RESEARCH_LIMITS.maxBrowserSeconds;
}

/** The caller supplies only an id; all scope and ownership are read from DB. */
export async function authorizeProjectBrowserBatch(prisma: PrismaService, batchId: string, siteId: string): Promise<ConveyorReadonlyResearchAuthority> {
  const batch = await prisma.adapterFactoryBatch.findUnique({ where: { id: batchId }, include: { sites: { include: { site: true } } } });
  const parentId = record(batch?.filters).preparationBatchId;
  const parent = typeof parentId === "string" ? await prisma.adapterFactoryBatch.findUnique({ where: { id: parentId } }) : null;
  const plan = parent ? siteLaboratoryCandidatePlan(parent.filters, parent.allowedStages) : null;
  const site = batch?.sites[0]?.site;
  if (!batch || batch.type !== "BROWSER_OBSERVATION_ONLY" || !batch.projectRunId || batch.projectRunId !== parent?.projectRunId
    || !["approved", "running"].includes(batch.status) || batch.stopRequestedAt || parent.stopRequestedAt || parent.status !== "running"
    || !plan?.siteIds.includes(siteId) || batch.sites.length !== 1 || site?.id !== siteId
    || structuredReadonlyAdmissionBlocker(site) || batch.maxPagesPerSite !== 4 || batch.maxBrowserSeconds !== 30
    || record(batch.filters).l3Execution !== false || record(batch.stopConditions).noExecution !== true) {
    throw new PlatformResearchAuthorityError("READONLY_RESEARCH_NOT_AUTHORIZED");
  }
  await assertProjectResearchStage(prisma, batch.projectRunId);
  const token = Object.create(null) as { [AUTHORITY]: AuthorityScope };
  Object.defineProperty(token, AUTHORITY, { value: Object.freeze({ batchId, siteId, domain: site.domain, expiresAt: Date.now() + 60_000 }), enumerable: false });
  return Object.freeze(token);
}

function record(value: unknown): Record<string, unknown> { return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {}; }
function bounded(value: unknown, min: number, max: number) { return typeof value === "number" && Number.isFinite(value) && value >= min && value <= max; }
function boundedInteger(value: unknown, min: number, max: number) { return typeof value === "number" && Number.isInteger(value) && value >= min && value <= max; }
function normalizeDomain(value: unknown) { return typeof value === "string" ? value.trim().toLowerCase().replace(/^www\./u, "") : ""; }
function safeExecutionScope(value: unknown) { try { return normalizeExecutionScope(value); } catch { return null; } }
