import { Type, Transform } from "class-transformer";
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsDateString,
  IsEnum,
  IsIn,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
  ValidateNested
} from "class-validator";
import { DiscoveryExclusionScope } from "@prisma/client";

class DiscoverySeoFiltersDto {
  @IsOptional() @IsNumber() @Min(0) minDomainRating?: number;
  @IsOptional() @IsNumber() @Min(0) minUrlRating?: number;
  @IsOptional() @IsNumber() @Min(0) minOrganicTraffic?: number;
  @IsOptional() @IsNumber() @Min(0) minRefDomains?: number;
  @IsOptional() @IsNumber() @Min(0) minBacklinks?: number;

  @IsOptional()
  @Transform(({ value }) => typeof value === "string" ? value.split(/[\s,;]+/).filter(Boolean) : value)
  @IsArray()
  @ArrayMaxSize(100)
  @IsString({ each: true })
  @MaxLength(10, { each: true })
  allowedTopCountries?: string[];
}

class DiscoveryFiltersDto {
  [key: string]: unknown;
  @IsOptional() @IsIn(["public_registration_expansion"]) purpose?: string;
  @IsOptional() @ValidateNested() @Type(() => DiscoverySeoFiltersDto) seo?: DiscoverySeoFiltersDto;
}

export class DiscoveryRunLimitsDto {
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(500) maxUrls?: number;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(500) maxDomains?: number;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(50) maxQueries?: number;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(100) serpResultsPerQuery?: number;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(100) serpPage?: number;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1_000) @Max(30_000) fetchTimeoutMs?: number;
  @IsOptional() @IsBoolean() allowMultiplePagesPerDomain?: boolean;
  @IsOptional() @Type(() => Number) @IsInt() @Min(0) @Max(500) ahrefsLimit?: number;
  @IsOptional() @Type(() => Number) @IsInt() @Min(0) @Max(3) crawlerMaxDepth?: number;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(100) crawlerMaxPagesPerDomain?: number;
  @IsOptional() @Type(() => Number) @IsInt() @Min(0) @Max(10_000) crawlerDelayMs?: number;
}

export class CreateDiscoveryRunRequestDto {
  @IsOptional() @IsBoolean() startImmediately?: boolean;
  @IsOptional() @IsString() @MaxLength(120) name?: string;
  @IsOptional() @IsString() @MaxLength(100) projectId?: string;
  @IsOptional() @IsString() @MaxLength(500) topic?: string;
  @IsOptional() @IsArray() @ArrayMaxSize(100) @IsString({ each: true }) @MaxLength(500, { each: true }) topics?: string[];
  @IsOptional() @IsArray() @ArrayMaxSize(50) @IsString({ each: true }) @MaxLength(500, { each: true }) queries?: string[];
  @IsOptional() @IsString() @MaxLength(20) language?: string;
  @IsOptional() @IsString() @MaxLength(50) region?: string;
  @IsOptional() @IsString() @MaxLength(2_048) targetUrl?: string;
  @IsOptional() @IsString() @MaxLength(500) anchor?: string;
  @IsOptional() @IsString() @MaxLength(10_000) description?: string;
  @IsOptional() @IsArray() @ArrayMaxSize(4) @IsIn(["manual", "serpapi", "serper", "crawler"], { each: true }) sources?: string[];
  @IsOptional() @IsArray() @ArrayMaxSize(500) @IsString({ each: true }) @MaxLength(2_048, { each: true }) manualUrls?: string[];
  @IsOptional() @IsString() @MaxLength(1_000_000) manualText?: string;
  @IsOptional() @ValidateNested() @Type(() => DiscoveryFiltersDto) filters?: DiscoveryFiltersDto;
  @IsOptional() @ValidateNested() @Type(() => DiscoveryRunLimitsDto) limits?: DiscoveryRunLimitsDto;
  @IsOptional() @IsBoolean() dryRun?: boolean;
  @IsOptional() @IsBoolean() respectRobots?: boolean;
}

export class RunAhrefsRequestDto {
  @Type(() => Number) @IsInt() @Min(1) @Max(100) limit!: number;
  @IsOptional() @IsBoolean() forceRefresh?: boolean;
}

export class RejectDiscoveryCandidateRequestDto {
  @IsOptional() @IsString() @MaxLength(1_000) reason?: string;
}

export class ExcludeDiscoveryCandidateRequestDto {
  @IsOptional() @IsString() @MaxLength(1_000) reason?: string;
  @IsOptional() @IsEnum(DiscoveryExclusionScope) scope?: DiscoveryExclusionScope;
  @IsOptional() @IsString() @MaxLength(100) projectId?: string;
  @IsOptional() @IsBoolean() urlOnly?: boolean;
  @IsOptional() @IsDateString() expiresAt?: string | null;
}

export class CreateDiscoveryExclusionRequestDto {
  @IsOptional() @IsEnum(DiscoveryExclusionScope) scope?: DiscoveryExclusionScope;
  @IsOptional() @IsString() @MaxLength(100) projectId?: string;
  @IsOptional() @IsString() @MaxLength(253) domain?: string;
  @IsOptional() @IsString() @MaxLength(2_048) url?: string;
  @IsString() @MaxLength(1_000) reason!: string;
  @IsOptional() @IsDateString() expiresAt?: string | null;
}

export class UpdateDiscoveryExclusionRequestDto {
  @IsOptional() @IsEnum(DiscoveryExclusionScope) scope?: DiscoveryExclusionScope;
  @IsOptional() @IsString() @MaxLength(100) projectId?: string;
  @IsOptional() @IsString() @MaxLength(253) domain?: string;
  @IsOptional() @IsString() @MaxLength(2_048) url?: string;
  @IsOptional() @IsString() @MaxLength(1_000) reason?: string;
  @IsOptional() @IsDateString() expiresAt?: string | null;
}
