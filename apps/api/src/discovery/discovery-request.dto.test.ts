import "reflect-metadata";
import { plainToInstance } from "class-transformer";
import { validate } from "class-validator";
import { describe, expect, it } from "vitest";
import { CreateDiscoveryRunRequestDto, RunAhrefsRequestDto } from "./discovery-request.dto";

describe("Discovery request DTO", () => {
  it("validates and transforms supported nested limits and filters", async () => {
    const dto = plainToInstance(CreateDiscoveryRunRequestDto, {
      topics: ["crm"],
      targetUrl: "https://target.example",
      startImmediately: true,
      limits: { maxUrls: "25", ahrefsLimit: "5" },
      filters: { seo: { minDomainRating: 20, allowedTopCountries: "US, GB" } }
    });

    await expect(validate(dto, { whitelist: true, forbidNonWhitelisted: true })).resolves.toHaveLength(0);
    expect(dto.limits).toMatchObject({ maxUrls: 25, ahrefsLimit: 5 });
    expect(dto.filters?.seo?.allowedTopCountries).toEqual(["US", "GB"]);
    expect(dto.startImmediately).toBe(true);
  });

  it("rejects nested unknown fields, invalid sources and out-of-range limits", async () => {
    const dto = plainToInstance(CreateDiscoveryRunRequestDto, {
      topics: ["crm"],
      sources: ["internal-crawler"],
      limits: { maxUrls: 501, surprise: true },
      filters: { seo: { minDomainRating: -1, apiKey: "secret" } }
    });

    const errors = await validate(dto, { whitelist: true, forbidNonWhitelisted: true });
    expect(JSON.stringify(errors)).toContain("sources");
    expect(JSON.stringify(errors)).toContain("surprise");
    expect(JSON.stringify(errors)).toContain("apiKey");
  });

  it("rejects a non-boolean immediate-start flag", async () => {
    const dto = plainToInstance(CreateDiscoveryRunRequestDto, {
      topics: ["crm"],
      targetUrl: "https://target.example",
      startImmediately: "yes"
    });

    const errors = await validate(dto, { whitelist: true, forbidNonWhitelisted: true });
    expect(JSON.stringify(errors)).toContain("startImmediately");
  });

  it("requires an explicit bounded budget for manual Ahrefs post-processing", async () => {
    const missing = plainToInstance(RunAhrefsRequestDto, {});
    const valid = plainToInstance(RunAhrefsRequestDto, { limit: "25", forceRefresh: true });

    await expect(validate(missing, { whitelist: true, forbidNonWhitelisted: true })).resolves.not.toHaveLength(0);
    await expect(validate(valid, { whitelist: true, forbidNonWhitelisted: true })).resolves.toHaveLength(0);
    expect(valid.limit).toBe(25);
  });
});
