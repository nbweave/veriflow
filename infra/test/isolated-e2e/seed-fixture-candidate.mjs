#!/usr/bin/env node
/**
 * Test-only CANDIDATE seed for isolated E2E.
 *
 * Supplies one CANARY_ELIGIBLE VNextAdapterCandidateDraft for the local fixture, so the candidate-canary entry
 * point has something to admit. It deliberately does NOT create an adapter, adapter version, platform binding or
 * operator approval: an executable approved binding is matched earlier by the resolver and would shadow the
 * candidate, returning KNOWN / VNEXT_SEMANTIC_ADAPTER_READY instead of UNKNOWN / VNEXT_CANDIDATE_READY.
 *
 * PROVENANCE OF THE CONTRACT, stated so nobody has to guess whether it was tuned until it validated:
 *   apps/api/src/platform/platform-placement-fulfillment-durable.offline-verification.test.ts,
 *   function vnextFreshRegistrationCandidateContract() (around line 486).
 * It is copied structurally. Every adaptation is listed here, because the first version of this header claimed a
 * shorter list than the file actually contained:
 *   1. exactDomain  site.test              -> fixture.example.test
 *   2. entrypoints  https://site.test/...  -> the paths this fixture serves: /register, /login, /u/<profile>
 *   3. the REGISTRATION route gained three actions, because the source contract describes a generic
 *      email/password form while this fixture's form (apps/fixture/src/server.ts:597-608) has FOUR required
 *      controls (server.ts:597,601,603,605; the email at 599 is present but optional). A run with the generic
 *      route stopped at REGISTRATION_PREFILL_VALIDATION_BLOCKED with username,
 *      password confirmation and the terms checkbox each carrying a blocking REQUIRED validation. The additions
 *      are FILL USERNAME, FILL PASSWORD_CONFIRMATION and CHECK for the terms control -- all three already in the
 *      candidate vocabulary (VNEXT_CANDIDATE_TOOLS includes CHECK; VNEXT_CANDIDATE_VALUE_REFS includes USERNAME
 *      and PASSWORD_CONFIRMATION), so nothing is invented and no guard is relaxed. They describe controls the
 *      product itself observed on the page.
 * One constraint worth knowing before editing this route: completeVNextCandidateRoute counts USERNAME and EMAIL
 * both as identifiers, which is two, the permitted maximum for REGISTRATION. A third identifier fill would fail
 * the route rather than be ignored.
 *
 * No field was weakened to make a gate pass. The unmodified parser, resolver, cost and admission checks decide
 * whether it is acceptable.
 *
 * What this bypasses, same as the sibling catalogue seed: Discovery, the Adapter Factory, anonymous observation
 * and candidate compilation. It does not bypass conveyor admission, queue delivery, worker claim or the browser.
 */
import { createHash, randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(join(dirname(fileURLToPath(import.meta.url)), "../../../apps/api/package.json"));
const { PrismaClient } = require("@prisma/client");

const DOMAIN = "fixture.example.test";
const SITE_URL = "https://fixture.example.test";
const PROFILE_PATH = process.env.E2E_FIXTURE_PROFILE_PATH || "/u/profileuser";

// The product's serializer, copied exactly as seed-fixture-catalogue.mjs already copies it. An earlier version of
// this file hand-built the JSON and sorted with localeCompare; for this literal the bytes happened to coincide,
// but the two disagree on keys differing only in case and on undefined values -- and a hash computed differently
// makes the candidate silently unparseable rather than loudly wrong.
function sortValue(value) {
  if (Array.isArray(value)) return value.map(sortValue);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, sortValue(value[key])]));
  }
  return value;
}
function canonicalJson(value) { return JSON.stringify(sortValue(value)); }
const action = (tool, derivedIntent, valueRef, semanticFamily, evidenceReferenceId) => ({ tool, derivedIntent, valueRef, semanticFamily, evidenceReferenceId });

function freshRegistrationCandidateContract() {
  const body = {
    schemaVersion: "vnext-adapter-candidate-draft/v1",
    exactDomain: DOMAIN,
    state: "STATIC_VALIDATED",
    routability: "UNKNOWN",
    certification: "NOT_ELIGIBLE",
    accountRoute: "ACCOUNT_REQUIRED",
    source: {
      acceptedEvidenceManifestId: "manifest-fresh",
      manifestHash: "a".repeat(64),
      snapshotHash: "b".repeat(64),
      aggregatePackageHash: "c".repeat(64),
      packages: [{ id: "package-fresh", packageHash: "d".repeat(64) }],
      promptVersion: "accepted-evidence-vnext-candidate-v1",
      attemptOrdinal: 1,
    },
    entrypoints: {
      register: `${SITE_URL}/register`,
      login: `${SITE_URL}/login`,
      placement: `${SITE_URL}${PROFILE_PATH}`,
    },
    routes: {
      REGISTRATION: [
        action("NAVIGATE", "NAVIGATION", null, "NAVIGATION:REGISTRATION", "ref-register"),
        action("FILL", "NON_MUTATING_CONTROL", "USERNAME", "FIELD:USERNAME", "ref-register-username"),
        action("FILL", "NON_MUTATING_CONTROL", "EMAIL", "FIELD:EMAIL", "ref-register-email"),
        action("FILL", "NON_MUTATING_CONTROL", "PASSWORD", "FIELD:PASSWORD", "ref-register-password"),
        action("FILL", "NON_MUTATING_CONTROL", "PASSWORD_CONFIRMATION", "FIELD:PASSWORD_CONFIRMATION", "ref-register-confirm"),
        action("CHECK", "NON_MUTATING_CONTROL", null, "CONSENT:TERMS", "ref-register-terms"),
        action("CLICK", "REGISTRATION_SUBMIT", null, "COMMIT:REGISTRATION", "ref-register-submit"),
      ],
      LOGIN: [
        action("NAVIGATE", "NAVIGATION", null, "NAVIGATION:LOGIN", "ref-login"),
        action("FILL", "NON_MUTATING_CONTROL", "EMAIL", "FIELD:EMAIL", "ref-login-email"),
        action("FILL", "NON_MUTATING_CONTROL", "PASSWORD", "FIELD:PASSWORD", "ref-login-password"),
        action("CLICK", "LOGIN_SUBMIT", null, "COMMIT:LOGIN", "ref-login-submit"),
      ],
      PLACEMENT: [
        action("NAVIGATE", "NAVIGATION", null, "NAVIGATION:PLACEMENT", "ref-placement"),
        action("FILL", "NON_MUTATING_CONTROL", "WEBSITE", "FIELD:WEBSITE", "ref-website"),
        action("CLICK", "PLACEMENT_WRITE", null, "COMMIT:PLACEMENT", "ref-placement-submit"),
      ],
    },
    unresolvedStages: ["PUBLIC_VERIFICATION"],
    proof: { accountProven: false, placementPersisted: false, publicEvidenceId: null },
    repair: { used: 0, max: 1 },
  };
  const candidateHash = `sha256:${createHash("sha256").update(canonicalJson(body)).digest("hex")}`;
  const candidateRef = `adapter-candidate-draft:${createHash("sha256").update(canonicalJson({ ...body, candidateHash })).digest("hex")}`;
  return { ...body, candidateRef, candidateHash };
}

async function main() {
  const prisma = new PrismaClient();
  try {
    const site = await prisma.site.upsert({
      where: { domain: DOMAIN },
      update: { url: SITE_URL, status: "candidate", automationAllowed: true, executorType: "playwright",
        requiresCaptcha: false, requiresProxy: false, requiresEmail: false, supportsAnchor: true,
        notes: "isolated-e2e local fixture; not a production site" },
      create: { domain: DOMAIN, url: SITE_URL, status: "candidate", automationAllowed: true, executorType: "playwright",
        requiresCaptcha: false, requiresProxy: false, requiresEmail: false, supportsAnchor: true,
        notes: "isolated-e2e local fixture; not a production site" },
    });

    const existingPermission = await prisma.sitePermissionEvidence.findFirst({ where: { siteId: site.id, revokedAt: null } });
    if (!existingPermission) {
      await prisma.sitePermissionEvidence.create({
        data: { siteId: site.id, evidenceType: "synthetic", evidenceReference: `isolated-e2e-candidate:${DOMAIN}`,
          registrySource: "isolated-e2e-candidate", registryDigest: randomUUID().replaceAll("-", ""), registryRow: 1,
          scope: ["automation:execute", "content:publish"], writerId: "isolated-e2e:candidate-seed", sourceLane: "VNEXT",
          note: "Synthetic local-fixture permission for isolated E2E only" },
      });
    }

    const contract = freshRegistrationCandidateContract();
    const existing = await prisma.vNextAdapterCandidateDraft.findFirst({ where: { siteId: site.id, candidateRef: contract.candidateRef } });
    const draft = existing ?? await prisma.vNextAdapterCandidateDraft.create({
      data: {
        siteId: site.id,
        acceptedEvidenceManifestId: contract.source.acceptedEvidenceManifestId,
        manifestHash: contract.source.manifestHash,
        snapshotHash: contract.source.snapshotHash,
        attemptOrdinal: contract.source.attemptOrdinal,
        idempotencyKey: `isolated-e2e-candidate:${contract.candidateHash}`,
        candidateRef: contract.candidateRef,
        promptVersion: contract.source.promptVersion,
        model: "isolated-e2e-fixture",
        contract,
        validation: { valid: true, errors: [] },
        missingInformation: [],
        status: "CANARY_ELIGIBLE",
      },
    });

    // Unfiltered this was misleading: an approval for another domain, or a revoked row, would have printed
    // "will shadow this candidate" when the resolver would not have matched it.
    const approvals = await prisma.vNextAdapterApproval.count({ where: { domain: DOMAIN, revokedAt: null } });
    console.log(JSON.stringify({
      siteId: site.id, candidateId: draft.id, candidateRef: contract.candidateRef,
      candidateHash: contract.candidateHash, status: "CANARY_ELIGIBLE",
      approvedAdaptersPresent: approvals,
      note: approvals > 0 ? "An approved binding exists and will shadow this candidate" : "No approved binding; the candidate route can win",
    }, null, 2));
  } finally {
    await prisma.$disconnect();
  }
}
main().catch((error) => { console.error("SEED_FAILED", error.message); process.exit(1); });
