import { BadRequestException, Injectable } from "@nestjs/common";
import { PrismaService } from "../prisma/prisma.service";
import { SiteContractSchema } from "./platform-domain";

export type ProductionReadinessStatus = "READY_FOR_OPERATOR_REVIEW" | "NEEDS_ENRICHMENT" | "HUMAN_REQUIRED";

/**
 * Read-only operator handoff. It intentionally cannot create an Adapter,
 * approval, PlatformRun, Job, or any other execution-side record.
 */
@Injectable()
export class PlatformProductionReadinessService {
  constructor(private readonly prisma: PrismaService) {}

  async inspect(draftId: string) {
    const draft = await this.prisma.adapterDraft.findUnique({
      where: { id: draftId },
      include: {
        site: {
          include: {
            accountCredentials: { include: { emailAccount: { select: { status: true, secretRef: true } } } },
            permissionEvidence: { select: { id: true, siteId: true, evidenceType: true, scope: true, validUntil: true, revokedAt: true, registrySource: true } },
            placements: { select: { publicLinkVerifiedAt: true, publicLinkClass: true } }
          }
        },
        evidenceCatalogSnapshots: { orderBy: { createdAt: "desc" } },
        sandboxResults: { select: { status: true } }
      }
    });
    if (!draft) throw new BadRequestException("draft_not_found");

    const [bindings, contracts, platformAccountCount, cleanLoginApprovalCount] = await Promise.all([
      this.prisma.adapterPlatformBinding.count({ where: { domain: draft.site.domain } }),
      this.prisma.siteContract.count({ where: { domain: draft.site.domain, validationStatus: "valid" } }),
      this.prisma.platformAccount.count({ where: { siteId: draft.siteId, cleanLoginPassed: true } }),
      this.prisma.productionCleanLoginApproval.count({ where: { siteId: draft.siteId, allowedStage: "clean_login", revokedAt: null, expiresAt: { gt: new Date() } } })
    ]);

    const contract = SiteContractSchema.safeParse(draft.proposedContract);
    const snapshot = draft.evidenceCatalogSnapshots[0];
    const account = draft.site.accountCredentials[0];
    const hasConfirmedAccount = Boolean(account?.confirmedAt && account.status === "confirmed" && account.secretRef);
    const hasProductionSuccessAssertion = Boolean(contract.success && contract.data.successAssertions.publicPage.length);
    const hasPlacementFlow = Boolean(contract.success && (contract.data.flows as Record<string, unknown>).placement);
    const hasPublicVerificationFlow = Boolean(contract.success && (contract.data.flows as Record<string, unknown>).publicVerification);
    const hasPublicVerificationEvidence = draft.site.placements.some((placement) => Boolean(placement.publicLinkVerifiedAt && placement.publicLinkClass));
    const blockers: string[] = [];

    if (!snapshot) blockers.push("immutable_evidence_catalog_snapshot_missing");
    if (!contract.success) blockers.push("materialized_contract_invalid");
    if (bindings === 0) blockers.push("reviewed_exact_adapter_binding_missing");
    if (contracts === 0) blockers.push("reviewed_site_contract_missing");
    if (!hasConfirmedAccount) blockers.push("confirmed_account_required");
    if (cleanLoginApprovalCount === 0) blockers.push("current_operator_clean_login_approval_required");
    if (!hasPlacementFlow) blockers.push("observed_placement_flow_missing");
    if (!hasProductionSuccessAssertion) blockers.push("production_success_assertion_missing");
    if (!hasPublicVerificationFlow || !hasPublicVerificationEvidence) blockers.push("unauthenticated_public_verification_evidence_missing");

    const evidenceBound = Boolean(snapshot && contract.success && (draft.securityValidation as { valid?: boolean } | null)?.valid);
    const status: ProductionReadinessStatus = blockers.some((blocker) => blocker.includes("confirmed_account"))
      ? "HUMAN_REQUIRED"
      : blockers.length ? "NEEDS_ENRICHMENT" : "READY_FOR_OPERATOR_REVIEW";

    return {
      draftId: draft.id,
      domain: draft.site.domain,
      status,
      proposalClassification: "profile_or_note_flow_candidate",
      evidenceBound,
      sandboxPassed: draft.sandboxResults.some((result) => result.status === "passed"),
      productionExecutionPerformed: false,
      blockers,
      accountReadiness: {
        credentialRecordPresent: Boolean(account),
        status: account?.status ?? null,
        confirmedAt: account?.confirmedAt ?? null,
        credentialReferencePresent: Boolean(account?.secretRef),
        mailboxStatus: account?.emailAccount?.status ?? null,
        mailboxReferencePresent: Boolean(account?.emailAccount?.secretRef),
        ready: hasConfirmedAccount
      },
      proxy: { requiredBySite: draft.site.requiresProxy, ready: !draft.site.requiresProxy },
      captcha: { requiredBySite: draft.site.requiresCaptcha, executionGates: [] },
      policy: {
        persistedEvidence: draft.site.permissionEvidence.map((item) => ({ evidenceType: item.evidenceType, scope: item.scope, validUntil: item.validUntil, revokedAt: item.revokedAt, registrySource: item.registrySource })),
        currentApprovalRequired: false
      },
      productionAssertions: {
        login: false,
        placement: hasPlacementFlow,
        publicSuccess: hasProductionSuccessAssertion,
        publicVerification: hasPublicVerificationFlow && hasPublicVerificationEvidence
      },
      prerequisites: {
        exactBindingPresent: bindings > 0,
        validatedSiteContractPresent: contracts > 0,
        cleanLoginApprovalPresent: cleanLoginApprovalCount > 0,
        cleanLoginPreviouslyPassed: platformAccountCount > 0
      },
      immutableSnapshot: snapshot ? { id: snapshot.id, catalogHash: snapshot.catalogHash, materializationHash: snapshot.materializationHash } : null,
      canaryPlan: null,
      projectedCost: { browserSeconds: null, aiCalls: 0, mailboxUsd: null, proxyUsd: 0, captchaMaxUsd: 0, totalMaxUsd: 1, retries: 0, maxAccounts: 1, maxPlacementAttempts: 1 }
    };
  }
}
