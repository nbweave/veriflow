import { ArrayMaxSize, ArrayNotEmpty, IsArray, IsBoolean, IsOptional, IsString, MaxLength } from "class-validator";
import { SPRINT500_OPERATOR_BATCH_DOMAIN_LIMIT } from "@veriflow/shared";

export class Sprint500BatchDto {
  @IsArray()
  @ArrayNotEmpty()
  @ArrayMaxSize(SPRINT500_OPERATOR_BATCH_DOMAIN_LIMIT)
  @IsString({ each: true })
  @MaxLength(253, { each: true })
  domains!: string[];

  @IsOptional()
  @IsBoolean()
  retryFailed?: boolean;

  @IsOptional()
  @IsBoolean()
  repairFailed?: boolean;
}
