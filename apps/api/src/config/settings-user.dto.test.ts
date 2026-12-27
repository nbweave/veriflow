import { BadRequestException, ValidationPipe } from "@nestjs/common";
import { UserRole } from "@prisma/client";
import { describe, expect, it } from "vitest";
import { CreateSettingsUserDto, UpdateSettingsUserDto } from "./settings-user.dto";

const pipe = new ValidationPipe({ transform: true, whitelist: true, forbidNonWhitelisted: true });

describe("settings user DTO validation", () => {
  it.each([
    {},
    { email: "invalid", password: "long-enough-password" },
    { email: "user@example.com" },
    { email: "user@example.com", password: "short" },
    { email: "user@example.com", password: "long-enough-password", role: "owner" },
    { email: "user@example.com", password: "long-enough-password", passwordHash: "injected" }
  ])("rejects malformed create body with 400: %j", async (body) => {
    await expect(pipe.transform(body, { type: "body", metatype: CreateSettingsUserDto })).rejects.toBeInstanceOf(BadRequestException);
  });

  it("normalizes a valid email and never accepts passwordHash", async () => {
    await expect(pipe.transform({
      email: "  Viewer@Example.com ",
      password: "long-enough-password",
      role: UserRole.viewer
    }, { type: "body", metatype: CreateSettingsUserDto })).resolves.toMatchObject({
      email: "viewer@example.com",
      role: UserRole.viewer
    });
  });

  it.each([
    { role: "owner" },
    { isActive: "false" },
    { role: UserRole.viewer, password: "not-allowed" }
  ])("rejects malformed update body with 400: %j", async (body) => {
    await expect(pipe.transform(body, { type: "body", metatype: UpdateSettingsUserDto })).rejects.toBeInstanceOf(BadRequestException);
  });
});
