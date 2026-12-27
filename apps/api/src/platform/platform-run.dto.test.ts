import "reflect-metadata";
import { plainToInstance } from "class-transformer";
import { validate } from "class-validator";
import { describe, expect, it } from "vitest";
import { CreateAcceptedEvidenceAdapterCandidateDto, CreateAdapterFactoryBrowserBatchDto } from "./platform-run.dto";

describe("CreateAdapterFactoryBrowserBatchDto", () => {
  it("accepts the frozen two-attempt browser ceiling and rejects a larger budget", async () => {
    const base = { siteIds: ["site-1"], sourceUrls: ["https://example.test/"] };
    await expect(validate(plainToInstance(CreateAdapterFactoryBrowserBatchDto, { ...base, maxBatchUsd: .006 }))).resolves.toHaveLength(0);
    await expect(validate(plainToInstance(CreateAdapterFactoryBrowserBatchDto, { ...base, maxBatchUsd: .0061 }))).resolves.not.toHaveLength(0);
  });
});

describe("CreateAcceptedEvidenceAdapterCandidateDto", () => {
  it("accepts a bounded physical provider attempt limit", async () => {
    await expect(validate(plainToInstance(CreateAcceptedEvidenceAdapterCandidateDto, {
      manifestId: "manifest-1",
      expectedManifestHash: "a".repeat(64),
      attemptOrdinal: 1,
      maxPhysicalProviderAttempts: 1,
    }))).resolves.toHaveLength(0);
  });

  it.each([0, 3, 1.5])("rejects invalid physical provider attempt limit %s", async (limit) => {
    await expect(validate(plainToInstance(CreateAcceptedEvidenceAdapterCandidateDto, {
      manifestId: "manifest-1",
      expectedManifestHash: "a".repeat(64),
      attemptOrdinal: 1,
      maxPhysicalProviderAttempts: limit,
    }))).resolves.not.toHaveLength(0);
  });
});
