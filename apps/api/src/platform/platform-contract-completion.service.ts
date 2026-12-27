import { BadRequestException, Injectable } from "@nestjs/common";
import { createHash } from "node:crypto";
import { PrismaService } from "../prisma/prisma.service";
import { SiteContractSchema, stableSerialize, type SiteContract } from "./platform-domain";
import { PlatformFirstLiveCandidateService } from "./platform-first-live-candidate.service";

const DISCOVERY_COST_USD = 0.01;
const MAX_DISCOVERY_SECONDS = 60;

/**
 * Phase 10A metadata boundary. It can prepare one immutable, non-approved
 * plan but deliberately has no browser, AI, queue, mail, proxy, or secret
 * dependency. Future execution must be built behind a separate approval.
 */
@Injectable()
export class PlatformContractCompletionService {
  constructor(private readonly prisma: PrismaService, private readonly ranking: PlatformFirstLiveCandidateService) {}

  async list(limit = 5) {
    const ranked = await this.ranking.rank(limit);
    return {
      status: ranked.completableByDiscovery.length ? "COMPLETABLE_BY_DISCOVERY" : "NO_COMPLETABLE_CANDIDATE",
      items: ranked.completableByDiscovery,
      futureCandidates: ranked.futureCandidates,
      sideEffects: { browser: 0, http: 0, openai: 0, sandbox: 0, execution: 0, plansPersisted: 0 }
    };
  }

  /** Safe UI metadata only: this neither approves nor starts a discovery. */
  async listPreparedPlans(limit = 5) {
    const plans = await this.prisma.platformDiscoveryPlan.findMany({
      orderBy: { createdAt: "desc" }, take: Math.min(Math.max(limit, 1), 25),
      select: {
        id: true, planHash: true, mode: true, status: true, approvedUrls: true,
        maxWallTimeSeconds: true, maxCostUsd: true, maxRetries: true, maxAccounts: true,
        createdAt: true, site: { select: { domain: true } }, completion: { select: { policyAllowed: true } },
        siteAccountCredential: { select: { status: true, confirmedAt: true, emailAccount: { select: { status: true } } } },
        approvals: { orderBy: { createdAt: "desc" }, take: 1, select: { id: true, approvalHash: true, expiresAt: true, oneShot: true, releaseSha: true, status: true } },
        _count: { select: { approvals: true, runs: true } }
      }
    });
    return plans.map((plan) => ({
      ...plan,
      accountReady: plan.siteAccountCredential?.status === "confirmed" && Boolean(plan.siteAccountCredential.confirmedAt),
      approvalRequired: plan.approvals.length === 0 || plan.approvals[0]!.expiresAt <= new Date(),
      approvalState: !plan.approvals.length ? "MISSING" : plan.approvals[0]!.expiresAt <= new Date() ? "EXPIRED" : plan.approvals[0]!.status,
      runtimeReady: Boolean(plan.siteAccountCredential?.status === "confirmed" && plan.siteAccountCredential.confirmedAt && plan.completion.policyAllowed),
      startDisabledReason: "AUTHENTICATED_READONLY_DISCOVERY_DISABLED",
      sideEffects: { browser: 0, http: 0, openai: 0, sandbox: 0, execution: 0 }
    }));
  }

  async prepare(siteId: string) {
    const ranked = await this.ranking.rank(5);
    const candidate = ranked.completableByDiscovery.find((item) => item.siteId === siteId);
    if (!candidate) throw new BadRequestException("site_is_not_completable_by_read_only_discovery");

    const [site, binding] = await Promise.all([
      this.prisma.site.findUnique({
        where: { id: siteId },
        select: {
          id: true,
          domain: true,
          accountCredentials: {
            where: { status: "confirmed", confirmedAt: { not: null }, emailAccount: { status: { in: ["available", "reserved", "used"] } } },
            select: { id: true, secretRef: true, emailAccount: { select: { secretRef: true } } }, take: 5
          }
        }
      }),
      this.prisma.adapterPlatformBinding.findFirst({
        where: { domain: candidate.domain, adapter: { type: "exact", status: { in: ["canary", "production"] } } },
        orderBy: { confidence: "desc" },
        select: { id: true, adapterId: true, adapterVersionId: true, adapterVersion: { select: { contract: true } }, siteContract: { select: { contract: true } } }
      })
    ]);
    const contract = parseContract(binding?.adapterVersion?.contract ?? binding?.siteContract?.contract);
    const credentialId = site?.accountCredentials.find((item) => Boolean(item.secretRef) && Boolean(item.emailAccount?.secretRef))?.id;
    const loginUrl = contract ? absoluteAllowedLoginUrl(contract, site?.domain ?? "") : null;
    if (!site || !binding || !contract || !credentialId || !loginUrl) throw new BadRequestException("discovery_precondition_changed");

    const guardrails = {
      readOnly: true,
      allowedMethods: ["GET", "HEAD"],
      blockedMethods: ["POST", "PUT", "PATCH", "DELETE"],
      blockedControls: ["submit", "save", "update", "logout", "password", "delete", "upload"],
      noMailbox: true,
      noProxy: true,
      noCaptchaProvider: true,
      noAi: true,
      noQueue: true,
      freshContextRequired: true,
      sameHostOnly: true
    };
    const planPayload = {
      version: 1,
      siteId: site.id,
      domain: site.domain,
      mode: "authenticated_read_only",
      approvedUrls: [loginUrl],
      missingComponents: candidate.missingContractComponents,
      sourceAdapterId: binding.adapterId,
      sourceAdapterVersionId: binding.adapterVersionId,
      accountCredentialId: credentialId,
      guardrails,
      maxWallTimeSeconds: MAX_DISCOVERY_SECONDS,
      maxCostUsd: DISCOVERY_COST_USD,
      maxRetries: 0,
      maxAccounts: 1
    };
    const planHash = createHash("sha256").update(stableSerialize(planPayload)).digest("hex");

    return this.prisma.$transaction(async (tx) => {
      const completion = await tx.platformContractCompletion.upsert({
        where: { siteId: site.id },
        create: {
          siteId: site.id,
          sourceAdapterId: binding.adapterId,
          sourceAdapterVersionId: binding.adapterVersionId,
          sourceBindingId: binding.id,
          missingComponents: candidate.missingContractComponents,
          discoveryMode: "authenticated_read_only",
          policyAllowed: true,
          status: primaryCompletionStatus(candidate.missingContractComponents),
          estimatedDiscoveryCostUsd: DISCOVERY_COST_USD,
          proposedActions: ["inspect_profile_settings_about_bio_website_social_public_profile", "observe_save_update_controls_without_activation"],
          proposedAssertions: ["placement_surface_observed", "public_profile_url_observed"]
        },
        update: {
          sourceAdapterId: binding.adapterId,
          sourceAdapterVersionId: binding.adapterVersionId,
          sourceBindingId: binding.id,
          missingComponents: candidate.missingContractComponents,
          discoveryMode: "authenticated_read_only",
          policyAllowed: true,
          status: primaryCompletionStatus(candidate.missingContractComponents),
          estimatedDiscoveryCostUsd: DISCOVERY_COST_USD
        }
      });
      const existing = await tx.platformDiscoveryPlan.findUnique({ where: { planHash } });
      if (existing) return { plan: existing, reused: true, sideEffects: { browser: 0, http: 0, openai: 0, execution: 0 } };
      const plan = await tx.platformDiscoveryPlan.create({
        data: {
          completionId: completion.id,
          siteId: site.id,
          siteAccountCredentialId: credentialId,
          sourceAdapterId: binding.adapterId,
          sourceAdapterVersionId: binding.adapterVersionId,
          mode: "authenticated_read_only",
          status: "DISCOVERY_PREPARED_NOT_APPROVED",
          approvedUrls: [loginUrl],
          guardrails,
          missingComponents: candidate.missingContractComponents,
          maxWallTimeSeconds: MAX_DISCOVERY_SECONDS,
          maxCostUsd: DISCOVERY_COST_USD,
          maxRetries: 0,
          maxAccounts: 1,
          planHash
        }
      });
      return { plan, reused: false, sideEffects: { browser: 0, http: 0, openai: 0, execution: 0 } };
    });
  }
}

function primaryCompletionStatus(missing: string[]) {
  if (missing.includes("placement_surface_missing")) return "MISSING_PLACEMENT_SURFACE" as const;
  if (missing.includes("placement_assertion_missing")) return "MISSING_PLACEMENT_ASSERTION" as const;
  if (missing.includes("public_verification_path_missing")) return "MISSING_PUBLIC_VERIFICATION" as const;
  return "DISCOVERY_READY" as const;
}

function parseContract(value: unknown): SiteContract | null {
  const parsed = SiteContractSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

function absoluteAllowedLoginUrl(contract: SiteContract, domain: string) {
  const value = contract.loginFlow?.loginUrl ?? contract.entrypoints.login;
  if (!value) return null;
  try {
    const url = new URL(value, `https://${domain}`);
    return ["https:", "http:"].includes(url.protocol) && contract.policy.allowedHosts.includes(url.hostname.toLowerCase()) ? url.toString() : null;
  } catch { return null; }
}
