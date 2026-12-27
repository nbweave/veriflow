import { BadRequestException, ValidationPipe } from "@nestjs/common";
import { describe, expect, it } from "vitest";
import { AssignProxyPoolDto, CreateProxyPoolDto, UpdateProxyPoolDto } from "./proxy-admin.dto";

const pipe = new ValidationPipe({ transform: true, whitelist: true, forbidNonWhitelisted: true });

describe("proxy pool DTO validation", () => {
  it.each([
    {},
    { name: "" },
    { name: "pool", allowedUse: "credential_dump" },
    { name: "pool", status: "deleted" },
    { name: "pool", costModel: "sk-secret-value" },
    { name: "pool", perUseCostUsd: -1, perUseSafeMaximumUsd: 1 },
    { name: "pool", perUseCostUsd: 1, perUseSafeMaximumUsd: 101 },
    { name: "pool", perUseCostUsd: 0.1234567, perUseSafeMaximumUsd: 1 },
    { name: "pool", secretRef: "CANARY_SECRET_REF" }
  ])("rejects malformed pool creation: %j", async (body) => {
    await expect(pipe.transform(body, { type: "body", metatype: CreateProxyPoolDto })).rejects.toBeInstanceOf(BadRequestException);
  });

  it.each([
    { allowedUse: "unknown" },
    { status: "offline" },
    { costModel: "raw-provider-key" },
    { perUseCostUsd: -0.01 },
    { secretRef: "CANARY_SECRET_REF" }
  ])("rejects malformed pool update: %j", async (body) => {
    await expect(pipe.transform(body, { type: "body", metatype: UpdateProxyPoolDto })).rejects.toBeInstanceOf(BadRequestException);
  });

  it("accepts an allowlisted operational pool", async () => {
    await expect(pipe.transform({
      name: " Production pool ",
      status: "active",
      allowedUse: "production_placement",
      costModel: "provider_contract",
      perUseCostUsd: "0.0125",
      perUseSafeMaximumUsd: "0.02"
    }, { type: "body", metatype: CreateProxyPoolDto })).resolves.toMatchObject({
      name: "Production pool",
      allowedUse: "production_placement",
      perUseCostUsd: 0.0125,
      perUseSafeMaximumUsd: 0.02
    });
  });

  it("accepts a pool id or null but rejects hidden credential fields", async () => {
    await expect(pipe.transform({ poolId: null }, { type: "body", metatype: AssignProxyPoolDto })).resolves.toMatchObject({ poolId: null });
    await expect(pipe.transform({ poolId: "pool-1", password: "CANARY" }, { type: "body", metatype: AssignProxyPoolDto })).rejects.toBeInstanceOf(BadRequestException);
  });
});
