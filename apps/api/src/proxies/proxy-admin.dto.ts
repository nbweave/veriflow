import { Transform, Type } from "class-transformer";
import { IsIn, IsNumber, IsOptional, IsString, Max, MaxLength, Min, MinLength } from "class-validator";

export const PROXY_POOL_STATUSES = ["active", "degraded", "disabled"] as const;
export const PROXY_ALLOWED_USES = [
  "placement",
  "production_placement",
  "all",
  "preflight",
  "site_intake",
  "captcha_only"
] as const;
export const PROXY_COST_MODELS = [
  "free",
  "fixed",
  "per_gb",
  "per_request",
  "per_endpoint",
  "provider_contract"
] as const;

export type ProxyPoolStatus = (typeof PROXY_POOL_STATUSES)[number];
export type ProxyAllowedUse = (typeof PROXY_ALLOWED_USES)[number];
export type ProxyCostModel = (typeof PROXY_COST_MODELS)[number];

const normalizeOptionalLabel = ({ value }: { value: unknown }) =>
  typeof value === "string" ? value.trim() || null : value;

export class CreateProxyPoolDto {
  @Transform(({ value }) => typeof value === "string" ? value.trim() : value)
  @IsString()
  @MinLength(1)
  @MaxLength(120)
  name!: string;

  @IsOptional()
  @Transform(normalizeOptionalLabel)
  @IsString()
  @MaxLength(120)
  provider?: string | null;

  @IsOptional()
  @Transform(normalizeOptionalLabel)
  @IsString()
  @MaxLength(64)
  type?: string | null;

  @IsOptional()
  @IsIn(PROXY_POOL_STATUSES)
  status?: ProxyPoolStatus;

  @IsOptional()
  @IsIn(PROXY_ALLOWED_USES)
  allowedUse?: ProxyAllowedUse;

  @IsOptional()
  @IsIn(PROXY_COST_MODELS)
  costModel?: ProxyCostModel;

  @IsOptional()
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 6 })
  @Min(0)
  @Max(100)
  perUseCostUsd?: number | null;

  @IsOptional()
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 6 })
  @Min(0)
  @Max(100)
  perUseSafeMaximumUsd?: number | null;
}

export class UpdateProxyPoolDto {
  @IsOptional()
  @Transform(({ value }) => typeof value === "string" ? value.trim() : value)
  @IsString()
  @MinLength(1)
  @MaxLength(120)
  name?: string;

  @IsOptional()
  @Transform(normalizeOptionalLabel)
  @IsString()
  @MaxLength(120)
  provider?: string | null;

  @IsOptional()
  @Transform(normalizeOptionalLabel)
  @IsString()
  @MaxLength(64)
  type?: string | null;

  @IsOptional()
  @IsIn(PROXY_POOL_STATUSES)
  status?: ProxyPoolStatus;

  @IsOptional()
  @IsIn(PROXY_ALLOWED_USES)
  allowedUse?: ProxyAllowedUse;

  @IsOptional()
  @IsIn(PROXY_COST_MODELS)
  costModel?: ProxyCostModel;

  @IsOptional()
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 6 })
  @Min(0)
  @Max(100)
  perUseCostUsd?: number | null;

  @IsOptional()
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 6 })
  @Min(0)
  @Max(100)
  perUseSafeMaximumUsd?: number | null;
}

export class AssignProxyPoolDto {
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(100)
  poolId!: string | null;
}
