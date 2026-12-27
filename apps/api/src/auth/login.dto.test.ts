import { BadRequestException, ValidationPipe } from "@nestjs/common";
import { describe, expect, it } from "vitest";
import { LoginDto } from "./login.dto";

const pipe = new ValidationPipe({
  transform: true,
  whitelist: true,
  forbidNonWhitelisted: true
});

function validateBody(body: unknown) {
  return pipe.transform(body, { type: "body", metatype: LoginDto });
}

describe("LoginDto runtime validation", () => {
  it.each([
    undefined,
    null,
    "not-an-object",
    [],
    {},
    { email: "not-an-email", password: "secret" },
    { email: "operator@example.com", password: 42 },
    { email: "operator@example.com", password: "" },
    { email: "operator@example.com", password: "secret", totpCode: "12345" },
    { email: "operator@example.com", password: "secret", totpCode: null },
    { email: "operator@example.com", password: "secret", unexpected: true }
  ])("rejects malformed login body with a 400 exception: %j", async (body) => {
    try {
      await validateBody(body);
      throw new Error("expected validation to reject the body");
    } catch (error) {
      expect(error).toBeInstanceOf(BadRequestException);
      expect((error as BadRequestException).getStatus()).toBe(400);
    }
  });

  it("accepts a valid login body and preserves the validated values", async () => {
    await expect(
      validateBody({ email: "operator@example.com", password: "secret", totpCode: "123456" })
    ).resolves.toMatchObject({ email: "operator@example.com", password: "secret", totpCode: "123456" });
  });
});
