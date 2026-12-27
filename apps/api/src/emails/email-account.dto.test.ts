import { BadRequestException, ValidationPipe } from "@nestjs/common";
import { EmailStatus } from "@prisma/client";
import { describe, expect, it } from "vitest";
import { UpdateEmailAccountDto } from "./email-account.dto";

const pipe = new ValidationPipe({ transform: true, whitelist: true, forbidNonWhitelisted: true });

describe("email account DTO validation", () => {
  it.each([
    { status: "active" },
    { notes: 42 },
    { password: "CANARY_PASSWORD" },
    { secretRef: "CANARY_SECRET_REF" }
  ])("rejects unsupported email account fields: %j", async (body) => {
    await expect(pipe.transform(body, { type: "body", metatype: UpdateEmailAccountDto })).rejects.toBeInstanceOf(BadRequestException);
  });

  it("accepts allowlisted status and bounded notes", async () => {
    await expect(pipe.transform({ status: EmailStatus.disabled, notes: " maintenance " }, {
      type: "body",
      metatype: UpdateEmailAccountDto
    })).resolves.toMatchObject({ status: EmailStatus.disabled, notes: "maintenance" });
  });
});
