import { IsEmail, IsString, Matches, MaxLength, MinLength, ValidateIf } from "class-validator";

export class LoginDto {
  @IsEmail()
  @MaxLength(320)
  email!: string;

  @IsString()
  @MinLength(1)
  @MaxLength(1024)
  password!: string;

  @ValidateIf((_object, value) => value !== undefined)
  @IsString()
  @Matches(/^\d{6}$/, { message: "totpCode must be a 6-digit code" })
  totpCode?: string;
}
