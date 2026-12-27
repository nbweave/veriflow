import { BadRequestException, Injectable } from "@nestjs/common";
import { AdapterDraftReviewVerdict, AdapterDraftStatus, Prisma } from "@prisma/client";
import { PrismaService } from "../prisma/prisma.service";
import { ConfigService } from "@nestjs/config";
import { SiteContractSchema, type SiteContract } from "./platform-domain";
import { calculateDraftQuality, canApproveLocalSandbox, enrichmentFromFingerprint, type ReadonlyEnrichment } from "./platform-ai-draft-quality";
import { PlatformFlagsService } from "./platform-flags";

@Injectable()
export class PlatformAiDraftReviewService {
  constructor(private readonly prisma: PrismaService, private readonly flags: PlatformFlagsService, private readonly config: ConfigService) {}

  async inspect(draftId: string) {
    const draft = await this.prisma.adapterDraft.findUnique({ where: { id: draftId }, include: { site: { select: { domain: true } }, reviews: { orderBy: { reviewedAt: "desc" } }, sandboxResults: { orderBy: { createdAt: "desc" } } } });
    if (!draft) throw new BadRequestException("draft_not_found");
    const contract = draft.proposedContract as unknown as SiteContract; const parsed = SiteContractSchema.safeParse(contract);
    const enrichment = (draft.enrichment as unknown as ReadonlyEnrichment | null) ?? enrichmentFromFingerprint(contract.fingerprint, draft.site.domain);
    const quality = calculateDraftQuality({ modelConfidence: draft.modelConfidence || draft.confidence, schemaValid: parsed.success, securityValid: Boolean((draft.securityValidation as { valid?: boolean })?.valid), actions: (draft.proposedDsl as { actions?: [] }).actions ?? [], enrichment, humanGates: contract.policy?.humanGates ?? [] });
    const anonymous = await this.prisma.anonymousSiteEnrichment.findFirst({ where: { siteId: draft.siteId, blockedReason: null }, orderBy: { observedAt: "desc" }, select: { id: true, evidenceCount: true, contentHash: true, sanitizationVersion: true } });
    return { ...draft, quality, enrichment, productionEvidence: anonymous ? { id: anonymous.id, evidenceCount: anonymous.evidenceCount, sanitizationVersion: anonymous.sanitizationVersion, successAssertionObserved: false, productionReadiness: false } : null, sandboxEligible: canApproveLocalSandbox({ ...quality, schemaValid: parsed.success, securityValid: Boolean((draft.securityValidation as { valid?: boolean })?.valid), humanGates: contract.policy?.humanGates ?? [], minCoverage: configNumber(this.config, "AI_DRAFT_MIN_EVIDENCE_COVERAGE", .8), minConfidence: configNumber(this.config, "AI_DRAFT_MIN_FINAL_CONFIDENCE", .75) }) };
  }

  async review(input: { draftId: string; reviewer: string; verdict: AdapterDraftReviewVerdict; fieldIssues?: unknown; missingInformation?: unknown; securityIssues?: unknown; suggestedCorrections?: unknown; modelComparison?: unknown }) {
    const detail = await this.inspect(input.draftId);
    return this.prisma.adapterDraftReview.create({ data: { draftId: input.draftId, reviewer: input.reviewer, verdict: input.verdict, fieldIssues: json(input.fieldIssues), missingInformation: json(input.missingInformation), securityIssues: json(input.securityIssues), suggestedCorrections: json(input.suggestedCorrections), modelComparison: input.modelComparison === undefined ? undefined : json(input.modelComparison), promptVersion: detail.promptVersion } });
  }

  async approveForLocalSandbox(draftId: string, reviewer: string) {
    // Approval is review metadata, not execution. The browser gate remains in
    // PlatformAiLocalSandboxService and is separately default-false.
    if (this.flags.enabled("AI_ADAPTER_AUTO_PROMOTION") || this.flags.enabled("AI_ADAPTER_GENERATION")) throw new BadRequestException("local_sandbox_review_disabled");
    const detail = await this.inspect(draftId);
    if (!detail.sandboxEligible) throw new BadRequestException("draft_not_eligible_for_local_sandbox");
    await this.review({ draftId, reviewer, verdict: AdapterDraftReviewVerdict.usable_for_local_fixture, suggestedCorrections: [] });
    // Metadata only: this does not enqueue or execute a browser job.
    return this.prisma.adapterDraft.update({ where: { id: draftId }, data: { status: AdapterDraftStatus.approved_for_sandbox, modelConfidence: detail.quality.modelConfidence, evidenceCoverage: detail.quality.evidenceCoverage, validationScore: detail.quality.validationScore, finalConfidence: detail.quality.finalConfidence } });
  }
}
function json(value: unknown): Prisma.InputJsonValue { return (value ?? []) as Prisma.InputJsonValue; }
function configNumber(config: ConfigService, key: string, fallback: number) { const value = Number(config.get<string>(key, String(fallback))); return Number.isFinite(value) && value >= 0 && value <= 1 ? value : fallback; }
