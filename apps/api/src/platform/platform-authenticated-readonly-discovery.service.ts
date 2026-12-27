import { BadRequestException, Injectable } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { createHash } from "node:crypto";
import { access } from "node:fs/promises";
import { constants as fsConstants } from "node:fs";
import { PrismaService } from "../prisma/prisma.service";
import { PlatformFlagsService } from "./platform-flags";
import { SiteContractSchema, stableSerialize } from "./platform-domain";

const BLOCKED_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);
const BLOCKED_CONTROL = /submit|save|update|publish|upload|logout|password|delete/i;
const ALLOWED_METHODS = new Set(["GET", "HEAD"]);

export function guardAuthenticatedReadonlyRequest(method: string, url: string, allowedHost: string) {
  try {
    const parsed = new URL(url);
    if (parsed.hostname.toLowerCase() !== allowedHost.toLowerCase()) return "external_navigation_blocked";
    const normalizedMethod = method.toUpperCase();
    if (BLOCKED_METHODS.has(normalizedMethod)) return "mutation_request_blocked";
    if (!ALLOWED_METHODS.has(normalizedMethod)) return "unsupported_method_blocked";
    return null;
  } catch { return "invalid_navigation_url"; }
}
export function guardAuthenticatedReadonlyControl(label: string) { return BLOCKED_CONTROL.test(label) ? "mutation_control_blocked" : null; }
export function discoveryStatusAfterCleanLogin(assertionPassed: boolean) { return assertionPassed ? "AUTHENTICATED_INSPECTION" : "FAILED_RUNTIME"; }

export function platformDiscoveryApprovalHash(input: {
  planId: string; planHash: string; releaseSha: string; domain: string; approvedUrls: string[];
  mode: string; accountReference: string; maxWallTimeSeconds: number; maxCostUsd: number;
  retries: number; maxAccounts: number; expiresAt: string; oneShot: boolean; approvedBy: string;
  loginMutationEnvelopeId: string; loginMutationEnvelopeVersion: number; loginMutationEnvelopeHash: string;
  loginMutationAdapterVersionId: string; loginMutationMaxPostCount: number; loginMutationAllowedPath: string;
  loginMutationSubmitEvidenceHash: string;
}) {
  return createHash("sha256").update(stableSerialize({ version: 2, ...input })).digest("hex");
}

export function loginMutationEnvelopeHash(input: { adapterVersionId: string; loginPageUrl: string; allowedMethod: string; allowedHost: string; allowedPath: string | null; maxPostCount: number; submitEvidenceHash: string | null; fieldEvidenceHashes: string[]; loginAssertionId: string; version: number; provenance: string }) {
  return createHash("sha256").update(stableSerialize(input)).digest("hex");
}

function urlsMatch(expected: string[], actual: unknown) {
  return Array.isArray(actual) && actual.length === expected.length && actual.every((value, index) => value === expected[index]);
}

async function isWritableDirectory(path: string | undefined) {
  if (!path?.trim()) return false;
  try { await access(path, fsConstants.R_OK | fsConstants.W_OK); return true; } catch { return false; }
}

/** Guarded foundation only: it deliberately has no Playwright, secret, mail,
 * proxy, CAPTCHA, AI, queue, PlatformRun or placement dependency. */
@Injectable()
export class PlatformAuthenticatedReadonlyDiscoveryService {
  constructor(private readonly prisma: PrismaService, private readonly flags: PlatformFlagsService, private readonly config: ConfigService) {}

  async preflight(planId: string) {
    const plan = await this.prisma.platformDiscoveryPlan.findUnique({
      where: { id: planId },
      include: {
        completion: true,
        site: { select: { domain: true } },
        siteAccountCredential: { select: { id: true, status: true, confirmedAt: true, secretRef: true, emailAccount: { select: { status: true, secretRef: true } } } }
      }
    });
    if (!plan) throw new BadRequestException("discovery_plan_not_found");
    const binding = plan.sourceAdapterVersionId ? await this.prisma.adapterVersion.findUnique({ where: { id: plan.sourceAdapterVersionId }, include: { adapter: true } }) : null;
    const contract = SiteContractSchema.safeParse(binding?.contract);
    const approvedUrls = Array.isArray(plan.approvedUrls) ? plan.approvedUrls.filter((value): value is string => typeof value === "string") : [];
    const approvedUrl = approvedUrls[0]; let allowedHost = "";
    try { allowedHost = approvedUrl ? new URL(approvedUrl).hostname.toLowerCase() : ""; } catch { /* blocked below */ }
    const release = this.config.get<string>("VERIFLOW_BUILD_SHA")?.trim() || null;
    const artifactsDir = this.config.get<string>("PLATFORM_ARTIFACTS_DIR");
    const accountReady = Boolean(plan.siteAccountCredential?.status === "confirmed" && plan.siteAccountCredential.confirmedAt && plan.siteAccountCredential.secretRef && plan.siteAccountCredential.emailAccount?.secretRef && ["available", "reserved", "used"].includes(plan.siteAccountCredential.emailAccount?.status ?? ""));
    const checks = {
      immutablePlan: plan.status === "DISCOVERY_PREPARED_NOT_APPROVED",
      planHashPresent: Boolean(plan.planHash),
      policyAllowed: plan.completion.policyAllowed,
      accountReady,
      exactReviewedLoginAdapter: Boolean(binding?.adapter.id === plan.sourceAdapterId && binding?.adapter.type === "exact" && ["canary", "production"].includes(binding.adapter.status) && contract.success && contract.data.loginFlow),
      productionLoginAssertion: Boolean(contract.success && (contract.data.loginFlow?.successAssertions.length || contract.data.successAssertions.login.length)),
      approvedUrlValid: Boolean(allowedHost && approvedUrls.length === 1 && contract.success && plan.site.domain === contract.data.domain && contract.data.policy.allowedHosts.includes(allowedHost)),
      artifactDirectoryWritable: await isWritableDirectory(artifactsDir),
      releasePresent: Boolean(release && /^[0-9a-f]{40}$/u.test(release)),
      maxWallTime: plan.maxWallTimeSeconds === 60,
      maxCost: Number(plan.maxCostUsd) === 0.01,
      retries: plan.maxRetries === 0,
      maxAccounts: plan.maxAccounts === 1,
      executionFlag: this.flags.enabled("AUTHENTICATED_READONLY_DISCOVERY"),
      productionExecutionDisabled: !this.flags.enabled("PLATFORM_CANARY_EXECUTION") && !this.flags.enabled("PLATFORM_PRODUCTION_CANARY")
    };
    const envelope = binding?.id && contract.success && contract.data.loginFlow ? await this.prisma.loginMutationEnvelope.findFirst({ where: { adapterVersionId: binding.id }, orderBy: { envelopeVersion: "desc" } }) : null;
    const envelopeReady = Boolean(envelope?.status === "REVIEWED" && envelope.allowedMethod === "POST" && envelope.allowedHost === allowedHost && envelope.allowedPath && envelope.maxPostCount === 1 && envelope.allowedBeforeAssertionOnly && envelope.expectedSubmitEvidenceHash && envelope.loginAssertionId);
    const approval = await this.prisma.platformDiscoveryApproval.findFirst({
      where: { discoveryPlanId: plan.id, status: "APPROVED_NOT_STARTED", expiresAt: { gt: new Date() }, runs: { none: {} } },
      select: { id: true, approvalHash: true, planHash: true, approvedMode: true, approvedDomain: true, approvedUrls: true, accountReference: true, maxWallTimeSeconds: true, maxCostUsd: true, retries: true, maxAccounts: true, oneShot: true, releaseSha: true, approvedBy: true, expiresAt: true, loginMutationEnvelopeId: true, loginMutationEnvelopeVersion: true, loginMutationEnvelopeHash: true, loginMutationAdapterVersionId: true, loginMutationMaxPostCount: true, loginMutationAllowedPath: true, loginMutationSubmitEvidenceHash: true }
    });
    const expectedApprovalHash = approval && envelope?.allowedPath && envelope.expectedSubmitEvidenceHash ? platformDiscoveryApprovalHash({
      planId: plan.id, planHash: plan.planHash, releaseSha: approval.releaseSha, domain: plan.site.domain, approvedUrls,
      mode: plan.mode, accountReference: plan.siteAccountCredentialId ?? "", maxWallTimeSeconds: plan.maxWallTimeSeconds,
      maxCostUsd: Number(plan.maxCostUsd), retries: plan.maxRetries, maxAccounts: plan.maxAccounts,
      expiresAt: approval.expiresAt.toISOString(), oneShot: true, approvedBy: approval.approvedBy,
      loginMutationEnvelopeId: envelope.id, loginMutationEnvelopeVersion: envelope.envelopeVersion,
      loginMutationEnvelopeHash: envelope.envelopeHash, loginMutationAdapterVersionId: envelope.adapterVersionId,
      loginMutationMaxPostCount: envelope.maxPostCount, loginMutationAllowedPath: envelope.allowedPath,
      loginMutationSubmitEvidenceHash: envelope.expectedSubmitEvidenceHash
    }) : null;
    const approvalMatchesPlan = Boolean(approval
      && approval.approvalHash === expectedApprovalHash
      && approval.planHash === plan.planHash
      && approval.approvedMode === plan.mode
      && approval.approvedDomain === plan.site.domain
      && urlsMatch(approvedUrls, approval.approvedUrls)
      && approval.accountReference === plan.siteAccountCredentialId
      && approval.maxWallTimeSeconds === plan.maxWallTimeSeconds
      && Number(approval.maxCostUsd) === Number(plan.maxCostUsd)
      && approval.retries === plan.maxRetries
      && approval.maxAccounts === plan.maxAccounts
      && approval.oneShot
      && checks.releasePresent
      && approval.releaseSha === release
      && approval.loginMutationEnvelopeId === envelope?.id && approval.loginMutationEnvelopeVersion === envelope?.envelopeVersion && approval.loginMutationEnvelopeHash === envelope?.envelopeHash && approval.loginMutationAdapterVersionId === envelope?.adapterVersionId && approval.loginMutationMaxPostCount === 1 && approval.loginMutationAllowedPath === envelope?.allowedPath && Boolean(approval.loginMutationSubmitEvidenceHash) && approval.loginMutationSubmitEvidenceHash === envelope?.expectedSubmitEvidenceHash);
    const readinessStatus = !envelope ? "LOGIN_MUTATION_ENVELOPE_REQUIRED" : !envelopeReady ? "LOGIN_MUTATION_ENVELOPE_NEEDS_REVIEW" : !approvalMatchesPlan ? "OPERATOR_APPROVAL_REQUIRED" : checks.executionFlag ? "READY_TO_START" : "READY_BUT_EXECUTION_FLAG_DISABLED";
    return {
      planId: plan.id, planHash: plan.planHash, domain: plan.site.domain, approvedUrls, allowedHost, currentRelease: release,
      checks, approvalRequired: !approvalMatchesPlan, approvalId: approvalMatchesPlan ? approval?.id ?? null : null,
      approvalMatchesPlan, approval: approvalMatchesPlan ? { approvalHash: approval?.approvalHash, expiresAt: approval?.expiresAt, oneShot: approval?.oneShot } : null,
      loginMutationEnvelope: envelope ? { id: envelope.id, adapterVersionId: envelope.adapterVersionId, status: envelope.status, version: envelope.envelopeVersion, hash: envelope.envelopeHash, allowedPath: envelope.allowedPath, maxPostCount: envelope.maxPostCount, submitEvidenceHash: envelope.expectedSubmitEvidenceHash, provenance: envelope.provenance } : null,
      readinessStatus, startBlockedReason: readinessStatus === "READY_TO_START" ? null : readinessStatus,
      guardrails: { allowedMethods: [...ALLOWED_METHODS], blockedMethods: [...BLOCKED_METHODS], sameHostOnly: true, controlsObservedOnly: true, noOpenAi: true, noQueue: true, noPlacement: true },
      sideEffects: { browser: 0, http: 0, openai: 0, sandbox: 0, execution: 0 }
    };
  }

  /** DB-only forensic record. It never guesses a POST action and intentionally
   * remains NEEDS_REVIEW until immutable reviewed evidence supplies one. */
  async ensureLoginMutationEnvelope(planId: string) {
    const plan = await this.prisma.platformDiscoveryPlan.findUnique({ where: { id: planId }, include: { site: { select: { domain: true } } } });
    if (!plan?.sourceAdapterVersionId) throw new BadRequestException("discovery_plan_not_found");
    const adapter = await this.prisma.adapterVersion.findUnique({ where: { id: plan.sourceAdapterVersionId } });
    const contract = SiteContractSchema.safeParse(adapter?.contract); if (!contract.success || !contract.data.loginFlow) throw new BadRequestException("login_contract_missing");
    const page = contract.data.loginFlow.loginUrl; const host = new URL(page).hostname.toLowerCase();
    const provenance = "reviewed_contract_has_no_form_action_or_submit_evidence";
    const hash = loginMutationEnvelopeHash({ adapterVersionId: plan.sourceAdapterVersionId, loginPageUrl: page, allowedMethod: "POST", allowedHost: host, allowedPath: null, maxPostCount: 1, submitEvidenceHash: null, fieldEvidenceHashes: [], loginAssertionId: "login-success-assertion-v1", version: 1, provenance });
    const existing = await this.prisma.loginMutationEnvelope.findUnique({ where: { envelopeHash: hash } });
    if (existing) return existing;
    return this.prisma.loginMutationEnvelope.create({ data: { adapterVersionId: plan.sourceAdapterVersionId, loginPageUrl: page, allowedMethod: "POST", allowedHost: host, allowedPath: null, maxPostCount: 1, allowedBeforeAssertionOnly: true, expectedFieldEvidenceHashes: [], allowedRedirectHosts: [host], allowedRedirectPaths: [], loginAssertionId: "login-success-assertion-v1", envelopeVersion: 1, envelopeHash: hash, status: "NEEDS_REVIEW", provenance: { classification: "POST_ENDPOINT_MISSING_FROM_REVIEWED_CONTRACT", reason: provenance } } });
  }

  /** Creates an immutable approval only. It deliberately cannot start a run. */
  async createApproval(input: { planId: string; approvedBy: string; expiresInMinutes: number }) {
    if (!Number.isInteger(input.expiresInMinutes) || input.expiresInMinutes < 1 || input.expiresInMinutes > 30) throw new BadRequestException("approval_expiry_must_be_1_to_30_minutes");
    if (!input.approvedBy.trim()) throw new BadRequestException("approval_actor_required");
    const before = await this.preflight(input.planId);
    const failedChecks = Object.entries(before.checks)
      .filter(([key, value]) => key !== "executionFlag" && key !== "productionExecutionDisabled" && !value)
      .map(([key]) => key);
    if (!before.loginMutationEnvelope || before.loginMutationEnvelope.status !== "REVIEWED") throw new BadRequestException("LOGIN_MUTATION_ENVELOPE_NEEDS_REVIEW");
    if (failedChecks.length) throw new BadRequestException(`discovery_approval_preflight_failed:${failedChecks.join(",")}`);
    if (!before.approvalRequired) throw new BadRequestException("discovery_approval_already_active");
    const plan = await this.prisma.platformDiscoveryPlan.findUnique({ where: { id: input.planId }, select: { id: true, planHash: true, mode: true, siteId: true, siteAccountCredentialId: true, sourceAdapterVersionId: true, maxWallTimeSeconds: true, maxCostUsd: true, maxRetries: true, maxAccounts: true, site: { select: { domain: true } } } });
    if (!plan?.siteAccountCredentialId || !before.currentRelease || !before.loginMutationEnvelope.allowedPath || !before.loginMutationEnvelope.submitEvidenceHash || before.loginMutationEnvelope.adapterVersionId !== plan.sourceAdapterVersionId) throw new BadRequestException("discovery_approval_precondition_changed");
    const expiresAt = new Date(Date.now() + input.expiresInMinutes * 60_000);
    const approvalHash = platformDiscoveryApprovalHash({
      planId: plan.id, planHash: plan.planHash, releaseSha: before.currentRelease, domain: plan.site.domain,
      approvedUrls: before.approvedUrls, mode: plan.mode, accountReference: plan.siteAccountCredentialId,
      maxWallTimeSeconds: plan.maxWallTimeSeconds, maxCostUsd: Number(plan.maxCostUsd), retries: plan.maxRetries,
      maxAccounts: plan.maxAccounts, expiresAt: expiresAt.toISOString(), oneShot: true, approvedBy: input.approvedBy.trim(),
      loginMutationEnvelopeId: before.loginMutationEnvelope.id, loginMutationEnvelopeVersion: before.loginMutationEnvelope.version,
      loginMutationEnvelopeHash: before.loginMutationEnvelope.hash, loginMutationAdapterVersionId: before.loginMutationEnvelope.adapterVersionId,
      loginMutationMaxPostCount: before.loginMutationEnvelope.maxPostCount, loginMutationAllowedPath: before.loginMutationEnvelope.allowedPath,
      loginMutationSubmitEvidenceHash: before.loginMutationEnvelope.submitEvidenceHash
    });
    const created = await this.prisma.platformDiscoveryApproval.create({ data: {
      discoveryPlanId: plan.id, planHash: plan.planHash, approvedMode: plan.mode, approvedDomain: plan.site.domain,
      approvedUrls: before.approvedUrls, accountReference: plan.siteAccountCredentialId,
      maxWallTimeSeconds: plan.maxWallTimeSeconds, maxCostUsd: plan.maxCostUsd, retries: plan.maxRetries,
      maxAccounts: plan.maxAccounts, oneShot: true, releaseSha: before.currentRelease, approvedBy: input.approvedBy.trim(),
      expiresAt, status: "APPROVED_NOT_STARTED", approvalHash
      , loginMutationEnvelopeId: before.loginMutationEnvelope.id, loginMutationEnvelopeVersion: before.loginMutationEnvelope.version, loginMutationEnvelopeHash: before.loginMutationEnvelope.hash, loginMutationAdapterVersionId: before.loginMutationEnvelope.adapterVersionId, loginMutationMaxPostCount: before.loginMutationEnvelope.maxPostCount, loginMutationAllowedPath: before.loginMutationEnvelope.allowedPath, loginMutationSubmitEvidenceHash: before.loginMutationEnvelope.submitEvidenceHash
    } });
    return { approvalId: created.id, approvalHash: created.approvalHash, createdAt: created.createdAt, expiresAt: created.expiresAt, oneShot: created.oneShot, releaseSha: created.releaseSha, sideEffects: { browser: 0, http: 0, openai: 0, sandbox: 0, execution: 0, discoveryRuns: 0 } };
  }

}
