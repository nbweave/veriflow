import { describe, expect, it, vi } from "vitest";
import { PlatformProductionReadinessService } from "./platform-production-readiness.service";

describe("PlatformProductionReadinessService", () => {
  it("reports missing account and production evidence without policy or human-gate blockers", async () => {
    const prisma = {
      adapterDraft: { findUnique: vi.fn(async () => ({
        id: "draft-1", siteId: "site-1", proposedContract: {}, securityValidation: { valid: true },
        evidenceCatalogSnapshots: [{ id: "snapshot-1", catalogHash: "a".repeat(64), materializationHash: "a".repeat(64) }],
        sandboxResults: [{ status: "passed" }],
        site: {
          domain: "example.test", requiresProxy: false, requiresCaptcha: false, placements: [],
          accountCredentials: [{ status: "submitted", confirmedAt: null, secretRef: "opaque", emailAccount: { status: "used", secretRef: "opaque" } }],
          permissionEvidence: [{ id: "permission-1", siteId: "site-1", evidenceType: "legacy", scope: ["automation:execute"], validUntil: null, revokedAt: null, registrySource: "workbook" }],
        }
      })) },
      adapterPlatformBinding: { count: vi.fn(async () => 0) },
      siteContract: { count: vi.fn(async () => 0) },
      platformAccount: { count: vi.fn(async () => 0) },
      productionCleanLoginApproval: { count: vi.fn(async () => 0) }
    };
    const result = await new PlatformProductionReadinessService(prisma as never).inspect("draft-1");
    expect(result.status).toBe("HUMAN_REQUIRED");
    expect(result.blockers).toEqual(expect.arrayContaining(["confirmed_account_required"]));
    expect(result.canaryPlan).toBeNull();
    expect(prisma.adapterDraft.findUnique).toHaveBeenCalledTimes(1);
  });

  it("accepts current exact permission evidence instead of requiring a duplicate policy review", async () => {
    const contract = {
      id: "contract-1", domain: "example.test", version: 1, adapterType: "exact", confidence: 1,
      policy: { automationAllowed: true, allowedHosts: ["example.test"], humanGates: [] },
      capabilities: ["login", "placement"], entrypoints: { login: "https://example.test/login" }, auth: { kind: "password" },
      flows: {
        placement: { actions: [{ type: "goto", url: "https://example.test/profile" }] },
        publicVerification: { actions: [{ type: "goto", url: "https://example.test/u/current" }] }
      },
      successAssertions: {
        registration: [], login: [], placement: [],
        publicPage: [{ kind: "visible_text", value: "Public profile" }]
      },
      fingerprint: { registrationKind: "email_password", placementKind: "user_profile", publicationKind: "instant", detectedPaths: {}, formSignature: [], authMarkers: [], frameworkHints: [], networkHints: [] }
    };
    const prisma = {
      adapterDraft: { findUnique: vi.fn(async () => ({
        id: "draft-1", siteId: "site-1", proposedContract: contract, securityValidation: { valid: true },
        evidenceCatalogSnapshots: [{ id: "snapshot-1", catalogHash: "a".repeat(64), materializationHash: "b".repeat(64) }], sandboxResults: [{ status: "passed" }],
        site: {
          domain: "example.test", requiresProxy: false, requiresCaptcha: false,
          placements: [{ publicLinkVerifiedAt: new Date(), publicLinkClass: "public_nofollow" }],
          accountCredentials: [{ status: "confirmed", confirmedAt: new Date(), secretRef: "opaque", emailAccount: { status: "used", secretRef: "opaque" } }],
          permissionEvidence: [{ id: "permission-1", siteId: "site-1", evidenceType: "operator_review", scope: ["content:publish", "automation:execute"], validUntil: null, revokedAt: null, registrySource: "operator" }],
          humanGateProvenance: []
        }
      })) },
      adapterPlatformBinding: { count: vi.fn(async () => 1) }, siteContract: { count: vi.fn(async () => 1) },
      platformAccount: { count: vi.fn(async () => 1) }, productionCleanLoginApproval: { count: vi.fn(async () => 1) }
    };

    const result = await new PlatformProductionReadinessService(prisma as never).inspect("draft-1");

    expect(result.blockers).not.toContain("current_policy_review_required");
    expect(result.policy.currentApprovalRequired).toBe(false);
    expect(result.status).not.toBe("HUMAN_REQUIRED");
  });
});
