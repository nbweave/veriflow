import { chromium, type Browser } from "playwright";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { extractAnonymousLoginFormEvidence, PlatformAnonymousLoginFormObservationExecutor } from "./platform-anonymous-login-form-observation-executor.service";

let browser: Browser;

beforeAll(async () => { browser = await chromium.launch(); });
afterAll(async () => { await browser.close(); });

async function extract(html: string) {
  const page = await browser.newPage();
  try { await page.setContent(html); return await extractAnonymousLoginFormEvidence(page, "https://portalfixturea.test/user", "portalfixturea.test"); }
  finally { await page.close(); }
}

describe("PlatformAnonymousLoginFormObservationExecutor", () => {
  it("recognizes the PortalFixtureA username field from name and its associated label", async () => {
    const evidence = await extract(`<form method="post" action="/user"><label for="edit-name">Username or Email Address</label><input type="text" name="name" id="edit-name"><input type="password" name="pass"><input type="submit" value="Log in"></form>`);
    expect(evidence.find((item) => item.kind === "LOGIN_FIELD_USERNAME")?.details).toMatchObject({ name: "name", id: "edit-name", formIndex: 0 });
  });

  it("resolves a label associated through the field id", async () => {
    const evidence = await extract(`<form><label for="edit-name">Account name</label><input id="edit-name" name="identity" type="text"><input type="password"></form>`);
    expect(evidence.find((item) => item.kind === "LOGIN_FIELD_USERNAME")?.details).toMatchObject({ id: "edit-name", name: "identity" });
  });

  it("recognizes an email input type", async () => {
    const evidence = await extract(`<form><input type="email" name="identity"><input type="password"></form>`);
    expect(evidence.filter((item) => item.kind === "LOGIN_FIELD_USERNAME")).toHaveLength(1);
  });

  it("recognizes the explicit username autocomplete marker", async () => {
    const evidence = await extract(`<form><input type="text" name="identity" autocomplete="username"><input type="password"></form>`);
    expect(evidence.filter((item) => item.kind === "LOGIN_FIELD_USERNAME")).toHaveLength(1);
  });

  it("fails closed when multiple explicit username candidates are present", async () => {
    const evidence = await extract(`<form><input type="email"><input type="text" autocomplete="username"><input type="password"></form>`);
    expect(evidence.filter((item) => item.kind === "LOGIN_FIELD_USERNAME")).toHaveLength(0);
    expect(evidence.find((item) => item.kind === "HUMAN_GATE")?.details).toMatchObject({ reason: "ambiguous_username_fields", candidateCount: 2 });
  });

  it("does not select a username-like field outside a login form", async () => {
    const evidence = await extract(`<form id="newsletter"><input type="email"></form><form id="login"><input type="text" name="identity"><input type="password"></form>`);
    expect(evidence.filter((item) => item.kind === "LOGIN_FIELD_USERNAME")).toHaveLength(0);
    expect(evidence.find((item) => item.kind === "HUMAN_GATE")?.details).toMatchObject({ reason: "username_field_missing" });
  });

  it("ignores hidden, disabled, and readonly username-like fields", async () => {
    const evidence = await extract(`<form><input type="hidden" name="username"><input type="text" autocomplete="username" disabled><input type="email" readonly><input type="password"></form>`);
    expect(evidence.filter((item) => item.kind === "LOGIN_FIELD_USERNAME")).toHaveLength(0);
    expect(evidence.find((item) => item.kind === "HUMAN_GATE")?.details).toMatchObject({ reason: "username_field_missing" });
  });

  it("returns an exact blocker when a login form has no explicit username marker", async () => {
    const evidence = await extract(`<form><input type="text" name="identity"><input type="password"><input type="submit"></form>`);
    expect(evidence.filter((item) => item.kind === "LOGIN_FIELD_USERNAME")).toHaveLength(0);
    expect(evidence.find((item) => item.kind === "HUMAN_GATE")?.details).toMatchObject({ reason: "username_field_missing", candidateCount: 0 });
  });

  it("does not construct a browser when the one-shot execution flag is false", async () => {
    const executor = new PlatformAnonymousLoginFormObservationExecutor({} as never, { enabled: () => false } as never, { get: () => undefined } as never);
    await expect(executor.start("plan-1")).rejects.toThrow("anonymous_login_form_execution_flag_disabled");
  });

  it("finishes observation with NEEDS_REVIEW and never starts the next gate", async () => {
    const envelope = { id: "envelope-1", status: "NEEDS_REVIEW", adapterVersionId: "version-1" };
    const prisma = {
      loginMutationEnvelope: { findFirst: vi.fn(async () => envelope), update: vi.fn() },
      platformDiscoveryRun: { create: vi.fn() }
    };
    const executor = new PlatformAnonymousLoginFormObservationExecutor(prisma as never, {} as never, {} as never);

    await expect(executor.finalizeObservation("version-1")).resolves.toEqual(envelope);
    expect(prisma.loginMutationEnvelope.update).not.toHaveBeenCalled();
    expect(prisma.platformDiscoveryRun.create).not.toHaveBeenCalled();
  });
});
