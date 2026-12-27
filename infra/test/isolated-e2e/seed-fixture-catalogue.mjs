#!/usr/bin/env node
/**
 * Test-only catalogue seed for isolated E2E.
 *
 * Supplies a precompiled VNext semantic adapter + operator-shaped approval
 * row for fixture.example.test. This bypasses Discovery, Adapter Factory,
 * anonymous observation, candidate compile, and the laboratory approve UI.
 * It does not bypass conveyor admission, queue delivery, worker claim, or
 * the live browser runtime.
 */
import { createHash, randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(join(dirname(fileURLToPath(import.meta.url)), "../../../apps/api/package.json"));
const { PrismaClient } = require("@prisma/client");

const DOMAIN = "fixture.example.test";
const SITE_URL = "https://fixture.example.test";
const CANDIDATE_REF = "candidate:isolated-e2e-fixture";
const PUBLIC_EVIDENCE_ID = "evidence:isolated-e2e-fixture";

function sortValue(value) {
  if (Array.isArray(value)) return value.map(sortValue);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, sortValue(value[key])]));
  }
  return value;
}

function canonicalJson(value) {
  return JSON.stringify(sortValue(value));
}

function compileContract() {
  const body = {
    schemaVersion: "vnext-semantic-adapter/v1",
    exactDomain: DOMAIN,
    accountRoute: "ACCOUNT_REQUIRED",
    executor: { kind: "SEMANTIC_BROWSER" },
    candidateRef: CANDIDATE_REF,
    publicEvidenceId: PUBLIC_EVIDENCE_ID,
    entrypoints: {
      register: "https://fixture.example.test/register",
      login: "https://fixture.example.test/login",
      placement: "https://fixture.example.test/settings/profile",
    },
    routes: {
      REGISTRATION: [
        { tool: "FILL", derivedIntent: "NON_MUTATING_CONTROL", valueRef: "USERNAME", semanticFamily: "registration-username" },
        { tool: "FILL", derivedIntent: "NON_MUTATING_CONTROL", valueRef: "PASSWORD", semanticFamily: "registration-password" },
        { tool: "FILL", derivedIntent: "NON_MUTATING_CONTROL", valueRef: "PASSWORD_CONFIRMATION", semanticFamily: "registration-password-confirm" },
        { tool: "CHECK", derivedIntent: "NON_MUTATING_CONTROL", valueRef: null, semanticFamily: "registration-terms" },
        { tool: "CLICK", derivedIntent: "REGISTRATION_SUBMIT", valueRef: null, semanticFamily: "registration-submit" },
      ],
      LOGIN: [
        { tool: "FILL", derivedIntent: "NON_MUTATING_CONTROL", valueRef: "LOGIN_IDENTIFIER", semanticFamily: "login-identifier" },
        { tool: "FILL", derivedIntent: "NON_MUTATING_CONTROL", valueRef: "PASSWORD", semanticFamily: "login-password" },
        { tool: "CLICK", derivedIntent: "LOGIN_SUBMIT", valueRef: null, semanticFamily: "login-submit" },
      ],
      PLACEMENT: [
        { tool: "FILL", derivedIntent: "NON_MUTATING_CONTROL", valueRef: "WEBSITE", semanticFamily: "placement-website" },
        { tool: "FILL", derivedIntent: "NON_MUTATING_CONTROL", valueRef: "PLACEMENT_CONTENT", semanticFamily: "placement-bio" },
        { tool: "CLICK", derivedIntent: "PLACEMENT_WRITE", valueRef: null, semanticFamily: "placement-write" },
      ],
    },
  };
  return { ...body, contractHash: `sha256:${createHash("sha256").update(canonicalJson(body)).digest("hex")}` };
}

async function main() {
  if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required");
  const prisma = new PrismaClient();
  const contract = compileContract();
  const digest = randomUUID().replaceAll("-", "");
  try {
    const site = await prisma.site.upsert({
      where: { domain: DOMAIN },
      update: {
        url: SITE_URL,
        status: "candidate",
        automationAllowed: true,
        executorType: "playwright",
        requiresCaptcha: false,
        requiresProxy: false,
        requiresEmail: false,
        supportsAnchor: true,
        notes: "isolated-e2e local fixture; not a production site",
      },
      create: {
        domain: DOMAIN,
        url: SITE_URL,
        status: "candidate",
        automationAllowed: true,
        executorType: "playwright",
        requiresCaptcha: false,
        requiresProxy: false,
        requiresEmail: false,
        supportsAnchor: true,
        notes: "isolated-e2e local fixture; not a production site",
      },
    });

    const existingPermission = await prisma.sitePermissionEvidence.findFirst({
      where: { siteId: site.id, revokedAt: null },
    });
    if (!existingPermission) {
      await prisma.sitePermissionEvidence.create({
        data: {
          siteId: site.id,
          evidenceType: "synthetic",
          evidenceReference: `isolated-e2e:${DOMAIN}`,
          registrySource: "isolated-e2e-20260909",
          registryDigest: digest,
          registryRow: 1,
          scope: ["automation:execute", "content:publish"],
          writerId: "isolated-e2e:seed",
          sourceLane: "VNEXT",
          note: "Synthetic local-fixture permission for isolated E2E only",
        },
      });
    }

    const adapter = await prisma.adapter.upsert({
      where: { id: "isolated-e2e-fixture-adapter" },
      update: { status: "canary", type: "exact", sourceLane: "VNEXT", writerId: "isolated-e2e:seed" },
      create: {
        id: "isolated-e2e-fixture-adapter",
        type: "exact",
        status: "canary",
        sourceLane: "VNEXT",
        writerId: "isolated-e2e:seed",
      },
    });

    const existingVersion = await prisma.adapterVersion.findFirst({
      where: { adapterId: adapter.id },
      orderBy: { version: "desc" },
    });

    let version;
    if (existingVersion && canonicalJson(existingVersion.contract) === canonicalJson(contract)) {
      version = existingVersion;
    } else {
      const nextVersion = (existingVersion?.version ?? 0) + 1;
      version = await prisma.adapterVersion.create({
        data: {
          adapterId: adapter.id,
          version: nextVersion,
          contract,
          fingerprint: {},
          sourceLane: "VNEXT",
          writerId: "isolated-e2e:seed",
        },
      });
    }

    await prisma.adapterPlatformBinding.upsert({
      where: { domain_adapterId: { domain: DOMAIN, adapterId: adapter.id } },
      create: {
        domain: DOMAIN,
        adapterId: adapter.id,
        adapterVersionId: version.id,
        confidence: 1,
        writerId: "isolated-e2e:seed",
        sourceLane: "VNEXT",
      },
      update: {
        adapterVersionId: version.id,
        confidence: 1,
        writerId: "isolated-e2e:seed",
        sourceLane: "VNEXT",
      },
    });

    const admin = await prisma.user.findFirst({ where: { role: "admin", isActive: true }, select: { id: true } });
    const existingActiveApproval = await prisma.vNextAdapterApproval.findFirst({
      where: { domain: DOMAIN, revokedAt: null, NOT: { adapterVersionId: version.id } },
    });
    if (existingActiveApproval) {
      await prisma.vNextAdapterApproval.update({
        where: { id: existingActiveApproval.id },
        data: {
          revokedAt: new Date(),
          revokedByUserId: admin?.id ?? null,
          revocationReason: "Superseded by updated isolated-e2e fixture catalogue seed",
        },
      });
    }

    await prisma.vNextAdapterApproval.upsert({
      where: { adapterVersionId: version.id },
      create: {
        adapterVersionId: version.id,
        domain: DOMAIN,
        contractHash: contract.contractHash,
        candidateRef: CANDIDATE_REF,
        publicEvidenceId: PUBLIC_EVIDENCE_ID,
        reason: "Isolated E2E precompiled fixture adapter; not autonomous onboarding",
        approvedByUserId: admin?.id ?? null,
      },
      update: {
        domain: DOMAIN,
        contractHash: contract.contractHash,
        candidateRef: CANDIDATE_REF,
        publicEvidenceId: PUBLIC_EVIDENCE_ID,
        revokedAt: null,
        revocationReason: null,
      },
    });

    process.stdout.write(JSON.stringify({
      seeded: true,
      bypassed: [
        "discovery",
        "adapter-factory",
        "anonymous-observation",
        "candidate-compile",
        "laboratory-approve-ui",
      ],
      notBypassed: [
        "projects-api-create",
        "domain-batch-preview-start",
        "conveyor-admission",
        "fulfillment-queue",
        "canonical-worker-browser",
      ],
      siteId: site.id,
      domain: site.domain,
      siteUrl: site.url,
      adapterVersionId: version.id,
      contractHash: contract.contractHash,
    }, null, 2) + "\n");
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
