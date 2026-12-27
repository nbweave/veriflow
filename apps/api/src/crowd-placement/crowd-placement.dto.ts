import { Type } from "class-transformer";
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsDateString,
  IsEnum,
  IsIn,
  IsInt,
  IsNumber,
  IsObject,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateNested
} from "class-validator";
import {
  CrowdOpportunityAction,
  CrowdPlacementPlanStatus,
  ForumApprovalDecision
} from "@prisma/client";

export class CreateCrowdPlanItemDto {
  @IsString() @MaxLength(100) siteId!: string;
  @IsString() @MaxLength(100) targetLinkId!: string;
  @IsOptional() @IsString() @MaxLength(2_048) seedUrl?: string;
}

export class CreateCrowdPlansDto {
  @IsOptional() @IsString() @MaxLength(100) projectRunId?: string;

  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(100)
  @ValidateNested({ each: true })
  @Type(() => CreateCrowdPlanItemDto)
  items!: CreateCrowdPlanItemDto[];

  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(50) maxContextsPerSite?: number;
}

export class CrowdPlanQueryDto {
  @IsOptional() @IsString() @MaxLength(100) projectId?: string;
  @IsOptional() @IsEnum(CrowdPlacementPlanStatus) status?: CrowdPlacementPlanStatus;
  @IsOptional() @IsString() @MaxLength(100) engine?: string;
  @IsOptional() @IsString() @MaxLength(100) risk?: string;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(200) limit?: number;
}

export class CollectCrowdPlanDto {
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(10)
  @IsString({ each: true })
  @MaxLength(2_048, { each: true })
  seedUrls?: string[];

  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(25) maxPages?: number;
  @IsOptional() @Type(() => Number) @IsInt() @Min(0) @Max(2) maxDepth?: number;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1_000) @Max(30_000) timeoutMs?: number;
}

export class AnalyzeCrowdPlanDto {
  @IsString() @MaxLength(2_048) canonicalUrl!: string;
  @IsIn(["thread", "category"]) contextType!: "thread" | "category";
  @IsString() @MaxLength(100) engine!: string;
  @IsBoolean() engineSupported!: boolean;
  @IsEnum(CrowdOpportunityAction) recommendedAction!: CrowdOpportunityAction;
  @IsBoolean() formAvailable!: boolean;
  @IsBoolean() isLocked!: boolean;
  @IsOptional() @IsBoolean() captchaDetected?: boolean;
  @IsOptional() @IsBoolean() relevantThreadFound?: boolean;
  @IsOptional() @IsString() @MaxLength(500) title?: string;
  @IsOptional() @IsString() @MaxLength(20_000) contextExcerpt?: string;
  @IsOptional() @IsString() @MaxLength(20) language?: string;
  @IsOptional() @IsDateString() activityAt?: string;
  @IsOptional() @IsString() @MaxLength(100) moderationState?: string;
  @IsNumber() @Min(0) @Max(1) relevanceScore!: number;
  @IsNumber() @Min(0) @Max(1) confidence!: number;
  @Matches(/^[a-f0-9]{64}$/) termsPolicyHash!: string;
  @IsBoolean() termsPolicyObserved!: boolean;
  @IsOptional() @IsString() @MaxLength(100) sourceDiscoveryCandidateId?: string;
  @IsOptional() @IsString() @MaxLength(100) analyzerVersion?: string;
  @IsOptional() @IsObject() evidence?: Record<string, unknown>;
  @IsOptional() @IsArray() @ArrayMaxSize(20) @IsString({ each: true }) @MaxLength(100, { each: true }) riskFlags?: string[];
}

export class CreateForumDraftDto {
  @IsString() @MaxLength(100) opportunityId!: string;
  @IsOptional() @IsString() @MaxLength(200) title?: string;
  @IsString() @MinLength(1) @MaxLength(5_000) body!: string;
  @IsOptional() @IsString() @MaxLength(1_000) disclosure?: string;
  @IsString()
  @MaxLength(300)
  @Matches(/^site-account:[A-Za-z0-9._-]+$/)
  identityRef!: string;
  @IsOptional() @IsString() @MaxLength(20) expectedLanguage?: string;
  @IsOptional() @IsBoolean() disclosureRequired?: boolean;
  @IsOptional() @IsString() @MaxLength(100) generatorVersion?: string;
}

export class GenerateForumDraftDto {
  @IsString() @MaxLength(100) opportunityId!: string;
  @IsString()
  @MaxLength(300)
  @Matches(/^site-account:[A-Za-z0-9._-]+$/)
  identityRef!: string;
  @IsOptional() @IsString() @MaxLength(1_000) disclosure?: string;
  @IsOptional() @IsString() @MaxLength(20) expectedLanguage?: string;
  @IsOptional() @IsBoolean() disclosureRequired?: boolean;
}

export class CrowdPlanDecisionDto {
  @IsEnum(ForumApprovalDecision) decision!: ForumApprovalDecision;
  @IsString() @MaxLength(100) opportunityId!: string;
  @IsString() @MaxLength(100) draftRevisionId!: string;
  @IsOptional() @IsString() @MaxLength(2_000) comment?: string;
  @IsOptional() @Type(() => Number) @IsInt() @Min(15) @Max(4_320) ttlMinutes?: number;
  @IsOptional() @IsBoolean() placementWriteConfirmed?: boolean;
  @IsOptional() @IsBoolean() termsAccepted?: boolean;
}
