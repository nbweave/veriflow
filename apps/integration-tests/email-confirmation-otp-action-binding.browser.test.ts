import { generateKeyPairSync } from "node:crypto";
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
(databaseUrl ? describe : describe.skip)("cold OTP action binding and serialization probes", () => {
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
    expect((await j.stage("OBSERVE_CURRENT_STATE")).fact?.kind).toBe("OBSERVATION_COMPLETED");
    expect((await j.stage("REGISTER")).fact?.kind).toBe("REGISTRATION_COMPLETED");
    return j;
  }
  it("refuses an action path changed after observation before the private native-form contract is prepared", async () => {
    const j = await setup();
    const runtime = j.runtime as any;
    const original = runtime.prepareCandidateOtpWindow.bind(runtime);
    runtime.prepareCandidateOtpWindow = async (...args: any[]) => {
      const window = await original(...args);
      const prepare = window.prepare.bind(window);
      window.prepare = async (...controls: any[]) => {
        // Deterministic author-mutation timing: preserve observed controls and change only their form destination.
        await args[0].evaluate(() => { (document.querySelector('form[data-testid="verify-email-code-form"]') as HTMLFormElement).action = "/settings/profile"; });
        return prepare(...controls);
      };
      return window;
    };
    let admittedPath: string | null = null;
    const admit = j.repository.admit.bind(j.repository);
    j.repository.admit = async (work, request) => {
      admittedPath = request.pageState.surfaces.find(surface => surface.role === "VERIFICATION")?.actionPath ?? null;
      return admit(work, request);
    };
    const result = await j.stage("VERIFY_EMAIL");
    console.info(JSON.stringify({ probe: "observed-action-path-drift", admittedPath, requests: result.fixtureRequests, factKind: result.fact?.kind, claimed: (await j.events("FULFILLMENT_VERIFICATION_ARTIFACT_CLAIMED")).length, consumed: (await j.events("FULFILLMENT_VERIFICATION_ARTIFACT_CONSUMED")).length }));
    expect(result.error === null).toBe(true);
    expect(result.fixtureRequests.includes("POST /settings/profile")).toBe(false);
  }, 120_000);
  it("refuses the same action drift produced entirely by page-side author instrumentation", async () => {
    const j = await setup();
    let authorPrecondition = false; let authorInputs = 0;
    const acquire = j.pool.acquireContext.bind(j.pool);
    j.pool.acquireContext = async (...args) => {
      const lease = await acquire(...args);
      await lease.context.exposeBinding("__actionAuthorDrift", (_source, precondition: boolean) => { authorPrecondition = precondition; });
      await lease.context.exposeBinding("__actionAuthorInput", () => { authorInputs += 1; });
      await lease.context.addInitScript(() => {
        document.addEventListener("input",()=>void(globalThis as any).__actionAuthorInput());
        const original = Element.prototype.checkVisibility;
        Object.defineProperty(HTMLInputElement.prototype, "checkVisibility", {value:function(this: HTMLInputElement) {
          if (this.autocomplete === "one-time-code" && this.form) {
            void (globalThis as any).__actionAuthorDrift(this.value === "" && this.form.method === "post" && this.form.getAttribute("action") === "/verify-email");
            this.form.action = "/settings/profile";
          }
          return original.call(this);
        }});
      });
      return lease;
    };
    let admittedPath: string | null = null;
    const admit = j.repository.admit.bind(j.repository);
    j.repository.admit = async (work, request) => {
      admittedPath = request.pageState.surfaces.find(surface => surface.role === "VERIFICATION")?.actionPath ?? null;
      return admit(work, request);
    };
    const result = await j.stage("VERIFY_EMAIL");
    console.info(JSON.stringify({probe:"author-action-path-drift",admittedPath,requests:result.fixtureRequests,factKind:result.fact?.kind,claimed:(await j.events("FULFILLMENT_VERIFICATION_ARTIFACT_CLAIMED")).length,consumed:(await j.events("FULFILLMENT_VERIFICATION_ARTIFACT_CONSUMED")).length}));
    expect(result.error === null).toBe(true);
    expect(result.fixtureRequests.includes("POST /settings/profile")).toBe(false);
    expect(authorPrecondition).toBe(true); expect(authorInputs).toBe(0);
    expect((await j.events("FULFILLMENT_VERIFICATION_ARTIFACT_ISSUED")).length).toBe(1);
    expect((await j.events("FULFILLMENT_VERIFICATION_ARTIFACT_CLAIMED")).length).toBe(0);
    expect((await j.events("FULFILLMENT_VERIFICATION_ARTIFACT_CONSUMED")).length).toBe(0);
    expect(result.fixtureRequests).toEqual(["GET /verify-email"]);
  }, 120_000);
  it.each(["action", "method", "submitter"] as const)("refuses %s drift after consume before any code fill", async drift => {
    const j = await setup();
    let inputs = 0;
    const acquire = j.pool.acquireContext.bind(j.pool);
    j.pool.acquireContext = async (...args) => { const lease = await acquire(...args);
      await lease.context.exposeBinding("__actionInputSeen",()=>{inputs+=1});
      await lease.context.addInitScript(()=>document.addEventListener("input",()=>void(globalThis as any).__actionInputSeen())); return lease; };
    const runtime = j.runtime as any; const original = runtime.prepareCandidateOtpWindow.bind(runtime);
    runtime.prepareCandidateOtpWindow = async (...args: any[]) => { const window = await original(...args); const dispatch = window.dispatch.bind(window);
      window.dispatch = async () => { await args[0].evaluate((kind: string) => {
        const form = document.querySelector('form[data-testid="verify-email-code-form"]') as HTMLFormElement;
        if (kind === "action") form.action = "/settings/profile";
        if (kind === "method") form.method = "get";
        if (kind === "submitter") (form.querySelector('button[type="submit"]') as HTMLButtonElement).formAction = "/settings/profile";
      },drift); return dispatch(); }; return window; };
    const result = await j.stage("VERIFY_EMAIL");
    expect(result.error === null).toBe(true); expect(inputs).toBe(0);
    expect(result.fixtureRequests).toEqual(["GET /verify-email"]);
    expect(result.fact?.kind).toBe("MUTATION_DISPATCH_UNCERTAIN");
    expect((await j.events("FULFILLMENT_VERIFICATION_ARTIFACT_CLAIMED")).length).toBe(1);
    expect((await j.events("FULFILLMENT_VERIFICATION_ARTIFACT_CONSUMED")).length).toBe(1);
  },120_000);

  it("refuses a query absent from the admitted path before claim/consume or fill", async () => {
    const j = await setup(); const runtime = j.runtime as any; const original=runtime.prepareCandidateOtpWindow.bind(runtime);
    runtime.prepareCandidateOtpWindow=async(...args:any[])=>{const window=await original(...args);const prepare=window.prepare.bind(window);
      window.prepare=async(...controls:any[])=>{await args[0].evaluate(()=>{(document.querySelector('form[data-testid="verify-email-code-form"]') as HTMLFormElement).action="/verify-email?mode=other"});return prepare(...controls)};return window};
    const result=await j.stage("VERIFY_EMAIL"); expect(result.error===null).toBe(true);
    expect(result.fixtureRequests).toEqual(["GET /verify-email"]);
    expect((await j.events("FULFILLMENT_VERIFICATION_ARTIFACT_CLAIMED")).length).toBe(0);
    expect((await j.events("FULFILLMENT_VERIFICATION_ARTIFACT_CONSUMED")).length).toBe(0);
  },120_000);

});
