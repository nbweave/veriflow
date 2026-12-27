import { describe, expect, it, vi } from "vitest";
import { parseVNextTypedApiContract } from "@veriflow/shared";
import {
  PlatformTypedApiCapabilityService,
  VNEXT_TYPED_API_CAPABILITY_MATERIALIZER_VERSION,
  VNEXT_TYPED_API_CAPABILITY_VALIDATOR_REVISION,
  registeredTypedApiCapability,
} from "./platform-typed-api-capability.service";

describe("PlatformTypedApiCapabilityService", () => {
  it("materializes a code-pinned capability into one accepted immutable manifest without external work", async () => {
    let packageData: any = null;
    const prisma = {
      site: { findUnique: vi.fn(async () => ({ id: "site-1", domain: "article-fixture-a.example", status: "active", automationAllowed: true })) },
      sitePermissionEvidence: { findUnique: vi.fn(async () => permission()) },
      siteEvidencePackage: {
        findUnique: vi.fn(async () => null),
        create: vi.fn(async ({ data }: any) => {
          packageData = data;
          return { id: "package-1", ...data, createdAt: new Date("2026-08-22T10:00:00.000Z") };
        }),
        findUniqueOrThrow: vi.fn(),
      },
    };
    const qualifications = { qualify: vi.fn(async (input: any) => ({ id: "qualification-1", qualificationHash: "b".repeat(64), ...input })) };
    const manifests = { create: vi.fn(async (input: any) => ({ id: "manifest-1", manifestHash: "c".repeat(64), ...input })) };
    const service = new PlatformTypedApiCapabilityService(prisma as never, qualifications as never, manifests as never);

    const result = await service.materialize({ siteId: "site-1", permissionEvidenceId: "permission-1" });

    const facts = packageData.facts as Array<{ kind: string; value: any }>;
    const capability = facts.find((fact) => fact.kind === "TYPED_API_CAPABILITY")!;
    const contract = parseVNextTypedApiContract(capability.value.contract);
    expect(contract).not.toBeNull();
    expect(contract).toMatchObject({
      exactDomain: "article-fixture-a.example",
      apiOrigin: "https://api.article-fixture-a.example",
      operations: {
        registration: { path: "/createAccount" },
        placement: { path: "/createPage" },
        placementReconcile: { path: "/getPageList" },
      },
    });
    expect(contract!.capabilityEvidenceRef).toBe(`ev:${capability.value.evidenceHash}`);
    expect(packageData.counters).toEqual({ httpRequests: 0, browserRequests: 0, browserContexts: 0 });
    expect(qualifications.qualify).toHaveBeenCalledWith(expect.objectContaining({
      packageId: "package-1",
      verdict: "ACCEPTED",
      reasonCode: "VALIDATED",
      extractorVersion: VNEXT_TYPED_API_CAPABILITY_MATERIALIZER_VERSION,
      validatorRevision: VNEXT_TYPED_API_CAPABILITY_VALIDATOR_REVISION,
    }));
    expect(manifests.create).toHaveBeenCalledWith(expect.objectContaining({ domain: "article-fixture-a.example", entries: [expect.objectContaining({ packageId: "package-1", qualificationId: "qualification-1" })] }));
    expect(result).toMatchObject({ package: { id: "package-1" }, qualification: { id: "qualification-1" }, manifest: { id: "manifest-1" } });
  });

  it("rejects an unregistered domain or insufficient permission scopes", async () => {
    const prisma = {
      site: { findUnique: vi.fn(async () => ({ id: "site-1", domain: "other.test", status: "active", automationAllowed: true })) },
      sitePermissionEvidence: { findUnique: vi.fn(async () => ({ ...permission(), scope: ["automation:execute"] })) },
    };
    const service = new PlatformTypedApiCapabilityService(prisma as never, {} as never, {} as never);
    await expect(service.materialize({ siteId: "site-1", permissionEvidenceId: "permission-1" })).rejects.toThrow("typed_api_capability_site_not_eligible");

    prisma.site.findUnique.mockResolvedValue({ id: "site-1", domain: "article-fixture-a.example", status: "active", automationAllowed: true });
    await expect(service.materialize({ siteId: "site-1", permissionEvidenceId: "permission-1" })).rejects.toThrow("typed_api_capability_permission_invalid");
  });

  it("binds registry identity to the exact permission digest and scope", () => {
    const first = registeredTypedApiCapability("article-fixture-a.example", { id: "permission-1", registryDigest: "a".repeat(64), scope: ["content:publish", "automation:execute"] });
    const second = registeredTypedApiCapability("article-fixture-a.example", { id: "permission-1", registryDigest: "b".repeat(64), scope: ["content:publish", "automation:execute"] });
    expect(first).not.toBeNull();
    expect(second).not.toBeNull();
    expect(first!.contractHash).not.toBe(second!.contractHash);
    expect(registeredTypedApiCapability("other.test", { id: "permission-1", registryDigest: "a".repeat(64), scope: [] })).toBeNull();
  });
});

function permission() {
  return {
    id: "permission-1",
    siteId: "site-1",
    evidenceType: "official_api",
    registrySource: "operator-reviewed-registry",
    registryDigest: "a".repeat(64),
    scope: ["automation:execute", "content:publish"],
    validUntil: new Date("2099-01-01T00:00:00.000Z"),
    revokedAt: null,
    createdAt: new Date("2026-08-22T09:00:00.000Z"),
  };
}
