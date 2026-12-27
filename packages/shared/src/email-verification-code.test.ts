import { describe, expect, it } from "vitest";
import { extractEmailVerificationCode } from "./email-verification-code";

describe("extractEmailVerificationCode", () => {
  it("extracts one bounded numeric code only when verification wording is present", () => {
    expect(extractEmailVerificationCode("Your confirmation code is 483921. It expires soon.")).toEqual({ kind: "code", value: "483921" });
    expect(extractEmailVerificationCode("<b>7844</b> is your account activation code")).toEqual({ kind: "code", value: "7844" });
    expect(extractEmailVerificationCode("Welcome! Copyright 2026. Ticket 483921.")).toEqual({ kind: "none" });
  });

  it("rejects ambiguous codes instead of guessing", () => {
    expect(extractEmailVerificationCode("Verification code 123456. Backup verification code 654321.")).toEqual({ kind: "ambiguous" });
  });
});
