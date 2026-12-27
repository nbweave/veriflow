import { EmailStatus } from "@prisma/client";
import { Transform } from "class-transformer";
import { IsEnum, IsOptional, IsString, MaxLength } from "class-validator";

export class UpdateEmailAccountDto {
  @IsOptional()
  @IsEnum(EmailStatus)
  status?: EmailStatus;

  @IsOptional()
  @Transform(({ value }) => typeof value === "string" ? value.trim() || null : value)
  @IsString()
  @MaxLength(1000)
  notes?: string | null;
}
