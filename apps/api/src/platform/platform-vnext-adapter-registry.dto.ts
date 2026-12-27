import { IsIn, IsInt, IsOptional, IsString, Matches, Max, MaxLength, Min, MinLength } from "class-validator";

export class VNextAdapterDecisionDto {
  @IsString()
  @MinLength(3)
  @MaxLength(1000)
  @Matches(/\S/u)
  reason!: string;
}

/** Root1780 G2: produce the login-form entrypoint evidence of the exact bound SUBMITTED proof subject. */
export class LoginProofEntrypointEvidenceDto {
  @IsString()
  @Matches(/^account-ref:[a-f0-9]{64}$/u)
  accountRef!: string;
}

/** Root1780 G1: approve ONE LOGIN_PROOF_ONLY adapter for the exact bound proof subject. */
export class LoginProofApprovalDto extends VNextAdapterDecisionDto {
  @IsString()
  @Matches(/^account-ref:[a-f0-9]{64}$/u)
  accountRef!: string;

  @IsString()
  @MinLength(1)
  @MaxLength(200)
  loginEvidenceId!: string;

  @IsIn(["EMAIL", "USERNAME"])
  loginIdentifierRef!: "EMAIL" | "USERNAME";

  @IsOptional()
  @IsInt()
  @Min(5)
  @Max(1440)
  ttlMinutes?: number;
}
