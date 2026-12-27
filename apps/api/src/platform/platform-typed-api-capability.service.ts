import { createHash } from "node:crypto";
import { BadRequestException, Injectable } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { compileVNextTypedApiContract, type VNextTypedApiContract, type VNextTypedApiField, type VNextTypedApiOperation, type VNextTypedApiValueRef } from "@veriflow/shared";
import { PrismaService } from "../prisma/prisma.service";
import { sitePermissionEvidenceFailure } from "../sites/cms-permission-gate";
import { PlatformAcceptedEvidenceManifestService } from "./platform-accepted-evidence-manifest.service";
import { stableSerialize } from "./platform-domain";
import { PlatformEvidenceQualificationService } from "./platform-evidence-qualification.service";
import { createSiteEvidencePackage } from "./platform-research-batch.service";

export const VNEXT_TYPED_API_CAPABILITY_REGISTRY_VERSION = "vnext-typed-api-capability-registry/v1";
export const VNEXT_TYPED_API_CAPABILITY_MATERIALIZER_VERSION = "vnext-typed-api-capability-materializer/v1";
export const VNEXT_TYPED_API_CAPABILITY_VALIDATOR_REVISION = "vnext-typed-api-capability-validator/v1";

type CapabilityDefinition = Omit<VNextTypedApiContract, "schemaVersion" | "capabilityEvidenceRef" | "contractHash">;

const CAPABILITIES: Readonly<Record<string, CapabilityDefinition>> = Object.freeze({
  "article-fixture-a.example": Object.freeze({
    exactDomain: "article-fixture-a.example",
    apiOrigin: "https://api.article-fixture-a.example",
    operations: Object.freeze({
      registration: operation({ operationId: "registration", path: "/createAccount", fields: [field("short_name", "ACCOUNT_SLUG"), field("author_name", "DISPLAY_NAME")], responseSecretPath: ["result", "access_token"] }),
      accountProof: operation({ operationId: "account-proof", path: "/getAccountInfo", fields: [field("access_token", "API_CREDENTIAL")], responseProofPath: ["result", "short_name"] }),
      placement: operation({ operationId: "placement", path: "/createPage", fields: [field("access_token", "API_CREDENTIAL"), field("title", "PLACEMENT_TITLE"), field("content", "PLACEMENT_DOCUMENT_JSON")], responsePublicUrlPath: ["result", "url"] }),
      placementReconcile: operation({ operationId: "placement-reconcile", path: "/getPageList", fields: [field("access_token", "API_CREDENTIAL"), literal("offset", "0"), literal("limit", "50")], responseCollectionPath: ["result", "pages"], matchField: "title", matchValueRef: "PLACEMENT_TITLE" as const, publicUrlField: "url" }),
    }),
  }),
});

/** Converts one reviewed, code-pinned API capability plus current permission
 * evidence into an immutable accepted manifest. It creates no candidate,
 * account, execution authority or external request. */
@Injectable()
export class PlatformTypedApiCapabilityService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly qualifications: PlatformEvidenceQualificationService,
    private readonly manifests: PlatformAcceptedEvidenceManifestService,
  ) {}

  async materialize(input: { siteId: string; permissionEvidenceId: string }) {
    if (!safeRef(input?.siteId) || !safeRef(input?.permissionEvidenceId)) throw new BadRequestException("typed_api_capability_input_invalid");
    const now = new Date();
    const [site, permission] = await Promise.all([
      this.prisma.site.findUnique({ where: { id: input.siteId }, select: { id: true, domain: true, status: true, automationAllowed: true } }),
      this.prisma.sitePermissionEvidence.findUnique({ where: { id: input.permissionEvidenceId }, select: { id: true, siteId: true, evidenceType: true, registrySource: true, registryDigest: true, scope: true, validUntil: true, revokedAt: true, createdAt: true } }),
    ]);
    const domain = site?.domain.trim().toLowerCase() ?? "";
    const definition = CAPABILITIES[domain];
    if (!site || site.status !== "active" || !site.automationAllowed || !definition) throw new BadRequestException("typed_api_capability_site_not_eligible");
    if (sitePermissionEvidenceFailure(permission, site.id, now) || !permission || !hash(permission.registryDigest)
      || !["automation:execute", "content:publish"].every((scope) => permission.scope.includes(scope))) {
      throw new BadRequestException("typed_api_capability_permission_invalid");
    }
    const capabilityIdentity = {
      schemaVersion: VNEXT_TYPED_API_CAPABILITY_REGISTRY_VERSION,
      definition,
      permissionEvidence: { id: permission.id, registryDigest: permission.registryDigest, scope: [...permission.scope].sort() },
    };
    const capabilityHash = digest(capabilityIdentity);
    const contract = compileContract(definition, capabilityHash);
    // The immutable package identity must not change when an operator repeats
    // materialization for the same reviewed registry entry and permission.
    const observedAt = permission.createdAt.toISOString();
    const value = createSiteEvidencePackage({
      domain,
      resultId: null,
      terminalStatus: "EVIDENCE_READY",
      visitedUrls: [`https://${domain}/`],
      redirects: [],
      counters: { httpRequests: 0, browserRequests: 0, browserContexts: 0 },
      facts: [
        {
          kind: "TYPED_API_CAPABILITY",
          url: `https://${domain}/api`,
          value: { contract, evidenceHash: capabilityHash, registryVersion: VNEXT_TYPED_API_CAPABILITY_REGISTRY_VERSION },
          provenance: { mode: "policy", sourceId: `typed-api-registry:${capabilityHash}`, observedAt },
        },
        {
          kind: "POLICY_PERMISSION",
          url: `https://${domain}/`,
          value: {
            permissionEvidenceId: permission.id,
            evidenceType: permission.evidenceType,
            registrySource: permission.registrySource,
            registryDigest: permission.registryDigest,
            scope: [...permission.scope].sort(),
            materializerVersion: VNEXT_TYPED_API_CAPABILITY_MATERIALIZER_VERSION,
          },
          provenance: { mode: "policy", sourceId: permission.id, observedAt: permission.createdAt.toISOString() },
        },
      ],
    });
    const packageRow = await this.persistPackage(value, permission.id, capabilityHash);
    const qualification = await this.qualifications.qualify({
      packageId: packageRow.id,
      expectedPackageHash: packageRow.packageHash,
      domain,
      verdict: "ACCEPTED",
      reasonCode: "VALIDATED",
      extractorVersion: VNEXT_TYPED_API_CAPABILITY_MATERIALIZER_VERSION,
      validatorRevision: VNEXT_TYPED_API_CAPABILITY_VALIDATOR_REVISION,
    });
    const manifest = await this.manifests.create({
      domain,
      entries: [{ packageId: packageRow.id, packageHash: packageRow.packageHash, qualificationId: qualification.id, qualificationHash: qualification.qualificationHash }],
    });
    return { package: packageRow, qualification, manifest, contractHash: contract.contractHash, capabilityHash };
  }

  private async persistPackage(value: ReturnType<typeof createSiteEvidencePackage>, permissionEvidenceId: string, capabilityHash: string) {
    const existing = await this.prisma.siteEvidencePackage.findUnique({ where: { packageHash: value.packageHash } });
    if (existing) return existing;
    try {
      return await this.prisma.siteEvidencePackage.create({ data: {
        resultId: null,
        domain: value.domain,
        schemaVersion: value.schemaVersion,
        terminalStatus: value.terminalStatus,
        visitedUrls: value.visitedUrls as Prisma.InputJsonValue,
        redirects: value.redirects as Prisma.InputJsonValue,
        facts: value.facts as unknown as Prisma.InputJsonValue,
        counters: value.counters,
        packageHash: value.packageHash,
        provenance: {
          sourceIds: [permissionEvidenceId, `typed-api-registry:${capabilityHash}`],
          acquisition: {
            materializerVersion: VNEXT_TYPED_API_CAPABILITY_MATERIALIZER_VERSION,
            sourceIdentity: capabilityHash,
            contentHash: capabilityHash,
            permissionEvidenceId,
          },
        },
      } });
    } catch (error) {
      if (!isUnique(error)) throw error;
      return this.prisma.siteEvidencePackage.findUniqueOrThrow({ where: { packageHash: value.packageHash } });
    }
  }
}

export function registeredTypedApiCapability(domain: string, permission: { id: string; registryDigest: string; scope: string[] }): VNextTypedApiContract | null {
  const definition = CAPABILITIES[domain.trim().toLowerCase()];
  if (!definition || !hash(permission.registryDigest)) return null;
  const capabilityHash = digest({ schemaVersion: VNEXT_TYPED_API_CAPABILITY_REGISTRY_VERSION, definition, permissionEvidence: { id: permission.id, registryDigest: permission.registryDigest, scope: [...permission.scope].sort() } });
  return compileContract(definition, capabilityHash);
}

function compileContract(definition: CapabilityDefinition, capabilityHash: string) {
  return compileVNextTypedApiContract({
    exactDomain: definition.exactDomain,
    apiOrigin: definition.apiOrigin,
    capabilityEvidenceRef: `ev:${capabilityHash}`,
    operations: definition.operations,
  });
}

function operation<T extends Omit<VNextTypedApiOperation, "method" | "encoding"> & Record<string, unknown>>(value: T): T & Readonly<{ method: "POST"; encoding: "FORM_URLENCODED" }> {
  return Object.freeze({ ...value, method: "POST" as const, encoding: "FORM_URLENCODED" as const });
}
function field(name: string, valueRef: VNextTypedApiValueRef): VNextTypedApiField { return { name, source: { kind: "VALUE_REF", valueRef } }; }
function literal(name: string, value: "0" | "50"): VNextTypedApiField { return { name, source: { kind: "LITERAL", value } }; }
function safeRef(value: unknown): value is string { return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9:._/-]{0,255}$/u.test(value); }
function hash(value: unknown): value is string { return typeof value === "string" && /^[a-f0-9]{64}$/u.test(value); }
function digest(value: unknown) { return createHash("sha256").update(stableSerialize(value)).digest("hex"); }
function isUnique(error: unknown) { return Boolean(error && typeof error === "object" && "code" in error && (error as { code?: unknown }).code === "P2002"); }
