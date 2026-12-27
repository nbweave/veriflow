import { Type } from "class-transformer";
import { ArrayMaxSize, ArrayMinSize, Equals, IsArray, IsBoolean, IsDateString, IsIn, IsInt, IsNumber, IsObject, IsOptional, IsString, IsUrl, Matches, Max, MaxLength, Min, ValidateNested } from "class-validator";
import { PlatformRunStatus } from "./platform-domain";

export class ListPlatformRunsDto {
  @IsOptional() @IsIn(Object.values(PlatformRunStatus)) status?: PlatformRunStatus;
  @IsOptional() @IsString() siteId?: string;
  @IsOptional() @IsDateString() createdFrom?: string;
  @IsOptional() @IsDateString() createdTo?: string;
  @IsOptional() @IsIn(["createdAt", "startedAt", "updatedAt"]) sort?: "createdAt" | "startedAt" | "updatedAt";
  @IsOptional() @IsIn(["asc", "desc"]) direction?: "asc" | "desc";
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(100) limit?: number;
  @IsOptional() @Type(() => Number) @IsInt() @Min(0) page?: number;
}

export class ShadowDashboardDto {
  @IsOptional() @IsString() batchId?: string;
  @IsOptional() @IsString() revision?: string;
  @IsOptional() @IsIn(Object.values(PlatformRunStatus)) status?: PlatformRunStatus;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(100) limit?: number;
  @IsOptional() @Type(() => Number) @IsInt() @Min(0) page?: number;
}

export class CreateAiDraftPilotDto {
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(10) @IsString({ each: true }) siteIds!: string[];
}

export class CreateAcceptedEvidenceAdapterCandidateDto {
  @IsString() @MaxLength(128) manifestId!: string;
  @IsString() @MaxLength(64) expectedManifestHash!: string;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(2) attemptOrdinal?: number;
  @IsOptional() @IsString() @MaxLength(128) correctionCandidateId?: string;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(2) maxPhysicalProviderAttempts?: 1 | 2;
}

export class SubscriptionAgentAuthorDto {
  @IsString() @MaxLength(64) @Matches(/^[A-Za-z0-9][A-Za-z0-9:._/-]{0,63}$/u) agent!: string;
  @IsString() @MaxLength(256) @Matches(/^[A-Za-z0-9][A-Za-z0-9:._/-]{0,255}$/u) sessionRef!: string;
}

/** The accepted-evidence candidate request, with the proposal supplied by a subscription agent (validated like model output). */
export class CreateSubscriptionAgentAdapterCandidateDto {
  @IsString() @MaxLength(128) manifestId!: string;
  @IsString() @MaxLength(64) expectedManifestHash!: string;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(2) attemptOrdinal?: number;
  @IsOptional() @IsString() @MaxLength(128) correctionCandidateId?: string;
  @IsObject() proposal!: Record<string, unknown>;
  @ValidateNested() @Type(() => SubscriptionAgentAuthorDto) authoredBy!: SubscriptionAgentAuthorDto;
}

export class MaterializeTypedApiCapabilityDto {
  @IsString() @MaxLength(128) siteId!: string;
  @IsString() @MaxLength(128) permissionEvidenceId!: string;
}

export class CreateAdapterDraftReviewDto {
  @IsString() @MaxLength(120) reviewer!: string;
  @IsIn(["usable_for_local_fixture", "needs_enrichment", "insufficient_information", "unsafe", "irrelevant_candidate"])
  verdict!: "usable_for_local_fixture" | "needs_enrichment" | "insufficient_information" | "unsafe" | "irrelevant_candidate";
  @IsOptional() fieldIssues?: unknown;
  @IsOptional() missingInformation?: unknown;
  @IsOptional() securityIssues?: unknown;
  @IsOptional() suggestedCorrections?: unknown;
  @IsOptional() modelComparison?: unknown;
}

export class ApproveAdapterDraftSandboxDto {
  @IsString() @MaxLength(120) reviewer!: string;
}

export class ReadonlyEnrichmentTargetDto {
  @IsString() @MaxLength(160) target!: string;
  @IsIn(["label", "role", "placeholder", "button_text", "path", "title"])
  evidenceSource!: "label" | "role" | "placeholder" | "button_text" | "path" | "title";
  @IsString() @MaxLength(240) evidenceText!: string;
  @IsNumber() @Min(0) @Max(1) evidenceConfidence!: number;
}

export class AttachReadonlyEnrichmentDto {
  @IsOptional() @IsDateString() sourceTimestamp?: string;
  @IsOptional() @IsArray() @ArrayMaxSize(32) @IsString({ each: true }) @MaxLength(256, { each: true }) paths?: string[];
  @IsOptional() @IsArray() @ArrayMaxSize(48) @ValidateNested({ each: true }) @Type(() => ReadonlyEnrichmentTargetDto) targets?: ReadonlyEnrichmentTargetDto[];
  @IsOptional() @IsArray() @ArrayMaxSize(4) @IsString({ each: true }) @MaxLength(240, { each: true }) titles?: string[];
  @IsOptional() @IsArray() @ArrayMaxSize(12) @IsString({ each: true }) @MaxLength(240, { each: true }) frameworkHints?: string[];
  @IsOptional() @IsArray() @ArrayMaxSize(12) @IsString({ each: true }) @MaxLength(240, { each: true }) captchaMarkers?: string[];
  @IsOptional() @IsArray() @ArrayMaxSize(12) @IsString({ each: true }) @MaxLength(240, { each: true }) redirectHosts?: string[];
}

export class RunAdapterDraftLocalSandboxDto {
  @IsString() @MaxLength(300) fixtureOrigin!: string;
}

export class AdapterFactoryBatchPreviewDto {
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(50) limit?: number;
  @IsOptional() @IsArray() @ArrayMaxSize(3) @IsIn(["http_enrichment", "ai_draft", "local_sandbox"], { each: true }) allowedStages?: Array<"http_enrichment" | "ai_draft" | "local_sandbox">;
  @IsOptional() @Type(() => Number) @IsNumber() @Min(0) @Max(100) maxBatchUsd?: number;
  @IsOptional() @Type(() => Number) @IsNumber() @Min(0) @Max(5) maxSiteUsd?: number;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(5) concurrency?: number;
  @IsOptional() @IsBoolean() stopWhenSandboxEligible?: boolean;
}

export class CreateAdapterFactoryHttpBatchDto {
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(10) @IsString({ each: true }) siteIds!: string[];
  @Type(() => Number) @IsNumber() @Min(0) @Max(10) maxBatchUsd!: number;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(2) concurrency?: number;
  @IsString() @Matches(/^sha256:[a-f0-9]{64}$/u) selectionPreviewHash!: string;
}

export class CreateAdapterFactoryBrowserBatchDto {
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(1) @IsString({ each: true }) siteIds!: string[];
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(4) @IsUrl({ protocols: ["https"], require_protocol: true }, { each: true }) sourceUrls!: string[];
  @IsOptional() @Type(() => Number) @IsNumber() @Min(0) @Max(.006) maxBatchUsd?: number;
}

export class UpdateAdapterFactoryPricingDto {
  @IsOptional() @Type(() => Number) @IsNumber() @Min(0) @Max(100000) externalAdapterPriceUsd?: number;
  @IsOptional() @Type(() => Number) @IsNumber() @Min(0) @Max(100000) internalReviewPriceUsd?: number;
  @IsOptional() @Type(() => Number) @IsNumber() @Min(0) @Max(100000) clientBillingPriceUsd?: number;
  @IsOptional() @IsString() @MaxLength(1000) notes?: string;
}

export class TransitionAdapterFactoryCandidateDto {
  @IsIn(["ENRICHMENT_QUEUED", "AI_DRAFT_QUEUED", "SANDBOX_QUEUED", "ADAPTER_REVIEW", "READY_FOR_CANARY", "HUMAN_REQUIRED", "REJECTED"])
  status!: "ENRICHMENT_QUEUED" | "AI_DRAFT_QUEUED" | "SANDBOX_QUEUED" | "ADAPTER_REVIEW" | "READY_FOR_CANARY" | "HUMAN_REQUIRED" | "REJECTED";
}
