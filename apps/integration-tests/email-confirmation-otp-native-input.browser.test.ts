import { computeStructuredPageStateHashes } from "../api/node_modules/@veriflow/shared";
import { nativeEventProofs, nativeDigest } from "./support/email-confirmation/native-event-provenance";
import { classifyShortCodeOccurrences } from "./support/email-confirmation/leak-scan";
import { createHash, generateKeyPairSync } from "node:crypto";
import { chromium, type Browser } from "@playwright/test";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { PrismaClient } from "../api/node_modules/@prisma/client";
import { startJourney, type Journey } from "./support/email-confirmation/journey";
import { produceFixtureCandidate } from "./support/email-confirmation/producer";
import { deterministicLoginPlanModelPort } from "./support/email-confirmation/login-plan-model";
import { ephemeralCertificate } from "./support/email-confirmation/tls-certificate";

vi.mock("../api/src/common/secret-store", async importOriginal => {
  const actual = await importOriginal<Record<string, unknown>>();
  const names = ["upsertSecret", "deleteSecret", "readSecret", "writePlatformAuthState", "readPlatformAuthState", "createSecretSnapshotReader", "provisionSiteAccountPassword", "createOrReadSiteAccountPassword", "createOrReadRegistrationProvisioningSecret", "registrationProvisioningSecretReady", "readSiteAccountPassword", "provisionUserTotpSecret", "readUserTotpSecret", "readCmsCredentialSecret"];
  return { ...actual, ...Object.fromEntries(names.map(name => [name, async () => { throw new Error("REVIEW_SECRET_STORE_FORBIDDEN"); }])) };
});
const databaseUrl = process.env.EMAIL_VERIFICATION_OTP_E2E_DATABASE_URL;
(databaseUrl ? describe : describe.skip)("actual durable payload-origin controls", () => {
  const prisma = new PrismaClient({ datasourceUrl: databaseUrl });
  const tlsKey = generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  let browser: Browser;
  const journeys: Journey[] = [];
  beforeAll(async () => {
    await prisma.$connect();
    const pin = (await ephemeralCertificate(["review-pin.test"], tlsKey)).spkiSha256;
    browser = await chromium.launch({ headless: true, args: [`--ignore-certificate-errors-spki-list=${pin}`] });
  });
  afterEach(async () => { for (const j of journeys.splice(0)) await j.close(); });
  afterAll(async () => { await browser?.close(); await prisma.$disconnect(); });
  async function setup() {
    const j = await startJourney({ prisma, browser, tlsKey, fixture: { shape: "code", otpCode: "48291371" }, model: deterministicLoginPlanModelPort(), candidate: async site => (await produceFixtureCandidate(prisma, site, { research: "http" })).candidate });
    journeys.push(j);
    return j;
  }
  it("does not promote a caller-supplied formatted labelHash through a real native durable settlement", async () => {
    const code = "9357";
    const j = await setup();
    const execute = j.runtime.exploreGoal.bind(j.runtime);
    let replaced = false;
    (j.runtime as any).exploreGoal = async (...args: any[]) => {
      const fact = await (execute as any)(...args);
      if (fact.kind !== "OBSERVATION_COMPLETED") return fact;
      const current = fact.pageState;
      expect(current.controls.length > 0).toBe(true);
      const { hashes, ...body } = structuredClone(current);
      const supplied = `sha256:${"a".repeat(30)}${code}${"b".repeat(30)}`;
      expect(body.controls[0].labelHash === supplied).toBe(false);
      body.controls[0].labelHash = supplied;
      replaced = true;
      return {...fact,pageState:{...body,hashes:computeStructuredPageStateHashes(body,hashes.familyFingerprint)}};
    };
    const result = await j.stage("OBSERVE_CURRENT_STATE");
    expect(result.error === null).toBe(true);
    expect(replaced).toBe(true);
    const rows = await prisma.platformRunEvent.findMany({where:{runId:j.chain.run.id},orderBy:{sequence:"asc"}});
    const run = await prisma.platformRun.findUniqueOrThrow({where:{id:j.chain.run.id},select:{id:true,intentId:true,siteId:true,cohortId:true,policyVersion:true,sourceLane:true,entityId:true,adapterVersionId:true}});
    const event = rows.find(row => row.eventType === "FULFILLMENT_WORK_SETTLED" && (row.payload as any)?.fact?.pageState);
    expect(Boolean(event)).toBe(true);
    // Full settlement ownership needs the current bound attempt. api-chain's returned attempt was captured
    // before bindRun, and targetLinkId belongs to its conveyor/TargetLink relation rather than the attempt row.
    expect(Boolean(nativeEventProofs(rows as any,[run]).get(event!.id))).toBe(false);
    const attempts = await prisma.$queryRawUnsafe<Array<{ id: string; platformRunId: string | null; siteId: string | null; conveyorId: string; domain: string; targetLinkId: string | null }>>(
      `SELECT a."id",a."platformRunId",a."siteId",a."conveyorId",a."domain",t."id" AS "targetLinkId"
       FROM "PlacementConveyorAttempt" a
       LEFT JOIN "PlacementConveyor" c ON c."id"=a."conveyorId"
       LEFT JOIN "TargetLink" t ON t."id"=c."targetLinkId"
       WHERE a."id"=$1 AND a."platformRunId"=$2`, run.intentId, run.id);
    expect(attempts.length).toBe(1);
    const owner = attempts[0]!;
    const storedPage = (event!.payload as any).fact.pageState;
    expect(owner.id === run.intentId && owner.platformRunId === run.id && owner.siteId === run.siteId
      && owner.conveyorId === run.cohortId && owner.targetLinkId === run.entityId
      && owner.domain === storedPage.site.canonicalHost).toBe(true);
    const proof = nativeEventProofs(rows as any,[run],[],attempts,[]).get(event!.id);
    expect(Boolean(proof)).toBe(true);
    expect(run.id === run.intentId).toBe(false);
    expect(Boolean(nativeEventProofs(rows as any,[run],[],[{...owner,platformRunId:run.intentId}],[]).get(event!.id))).toBe(false);
    expect(Boolean(nativeEventProofs(rows as any,[run],[],[owner,owner],[]).get(event!.id))).toBe(false);
    const intact = storedPage.controls[1];
    expect(Boolean(intact)).toBe(true);
    const expectedIntactLabel = `sha256:${createHash("sha256").update(JSON.stringify(intact.accessibleName ?? "")).digest("hex")}`;
    expect(intact.labelHash === expectedIntactLabel && intact.labelHash !== storedPage.controls[0].labelHash).toBe(true);
    const genuine = classifyShortCodeOccurrences(intact.labelHash,intact.labelHash,"","root.fact.pageState.controls.1.labelHash","PlatformRunEvent.payload",proof);
    expect(genuine.leaks.length).toBe(0);
    expect(genuine.hashes.length).toBe(1);
    const found = classifyShortCodeOccurrences(event!.payload,code,"","root","PlatformRunEvent.payload",proof);
    const misclassified = found.hashes.some(path=>path.endsWith(".controls.0.labelHash"));
    console.info(JSON.stringify({probe:"native-settlement-supplied-labelHash",realSettlement:true,proofIssued:Boolean(proof),copiedFieldClassifiedAsGenerated:misclassified,unclassifiedCount:found.leaks.length}));
    expect(misclassified).toBe(false);
    expect(found.leaks.includes("root.fact.pageState.controls.0.labelHash")).toBe(true);
  },120_000);
  it.each(["auth", "receipt"] as const)("conditioned source calibration: a genuine native claim cannot authorize an unrelated %s field", async kind => {
    const j = await setup();
    expect((await j.stage("OBSERVE_CURRENT_STATE")).fact?.kind).toBe("OBSERVATION_COMPLETED");
    expect((await j.stage("REGISTER")).fact?.kind).toBe("REGISTRATION_COMPLETED");
    expect((await j.stage("VERIFY_EMAIL")).fact?.kind).toBe("EMAIL_VERIFICATION_COMPLETED");
    const run = await prisma.platformRun.findUniqueOrThrow({ where: { id: j.chain.run.id }, select: { id: true, intentId: true, siteId: true, cohortId: true, policyVersion: true } });
    const events = await prisma.platformRunEvent.findMany({ where: { runId: run.id }, orderBy: { sequence: "asc" } });
    const proofs = nativeEventProofs(events as never, [run as never]);
    const positive = events.find(event => event.eventType === "STRUCTURED_PAGE_STATE" && proofs.get(event.id)?.canonical.has("root") && JSON.stringify(event.payload).includes("4829"));
    expect(Boolean(positive)).toBe(true);
    const calibration = classifyShortCodeOccurrences(positive!.payload, "4829", "", "root", "PlatformRunEvent.payload", proofs.get(positive!.id));
    expect(calibration.hashes.length > 0).toBe(true);
    expect(calibration.leaks.length).toBe(0);
    const genuine = events.find(event => event.eventType === "FULFILLMENT_WORK_CLAIMED" && proofs.has(event.id));
    expect(Boolean(genuine)).toBe(true);
    const changed = structuredClone(genuine!);
    const payload = changed.payload as any;
    const fulfillmentRef = `fulfillment:${nativeDigest({ intentRef: run.intentId })}`;
    const needle = "9357";
    let selected = false;
    // This explicitly conditioned oracle specimen selects a synthetic unrelated reference/version whose computed
    // digest contains the fixed needle. It does not resample an OTP, token, fixture journey or product outcome.
    for (let ordinal = 0; ordinal < 100_000 && !selected; ordinal++) {
      if (kind === "auth") {
        const credentialRef = "review-unbound-credential-" + ordinal;
        if (credentialRef.includes(needle)) continue;
        const authStateRef = "fulfillment_auth_" + createHash("sha256").update(`${fulfillmentRef}|${run.siteId}|${credentialRef}`).digest("hex").slice(0, 40);
        if (authStateRef.includes(needle)) { payload.fact = { credentialRef, authStateRef }; selected = true; }
      } else {
        const receiptId = `receipt:${nativeDigest({ ref: fulfillmentRef, version: ordinal })}`;
        if (receiptId.includes(needle)) { payload.state = { ref: fulfillmentRef, version: ordinal, receiptId }; selected = true; }
      }
    }
    expect(selected).toBe(true);
    const amended = events.map(event => event.id === changed.id ? changed : event);
    const proof = nativeEventProofs(amended as never, [run as never]).get(changed.id);
    expect(Boolean(proof)).toBe(true);
    const scan = classifyShortCodeOccurrences(payload, needle, "", "root", "PlatformRunEvent.payload", proof);
    console.info("[independent-native-field-scope]", JSON.stringify({ kind, nativeClaim: true, proofIssued: Boolean(proof), leaks: scan.leaks.length, classified: scan.hashes.length }));
    expect(scan.leaks.length).toBe(1);
    expect(scan.hashes.length).toBe(0);
  }, 120_000);
});
