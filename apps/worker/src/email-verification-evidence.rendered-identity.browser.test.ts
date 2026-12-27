import { chromium, type Browser } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { classifyAccountBoundEmailVerification, emailVerificationSignals, type VerificationSignals } from "./email-verification-evidence";

// DOM -> actual page reader -> actual classifier only. Pages are setContent fixtures on about:blank;
// navigation history and changed-session evidence are supplied fixture inputs, not admission/OTP proof.
const EMAIL = "fbpa-member-7q2k@mail-fixture.test";
const UNICODE_EMAIL = "fbpa-memb\u00e9r-7q2k@mail-fixture.test";
const LOGIN = "fbpa-login-7q2k";
const status = (email: string) => `Email address ${email} confirmed.`;
const account = (email: string, contradiction: string | null = null) => `<!doctype html><html><body>
  <header><button type="button">Log out</button></header>
  <main><h1>Account</h1><p>${status(email)}</p>${contradiction === null ? "" : `<p>${contradiction}</p>`}</main>
</body></html>`;
const surface = (signals: VerificationSignals) => expect(signals).toMatchObject({
  logoutControl: true, anyLogoutControl: true, loginForm: false,
  codeControl: false, pendingMarker: false, verifiedMarker: false, challenge: false,
  previewContext: false, quotedText: "",
});
const rows = [
  { name: "genuine rendered status remains positive", email: EMAIL, contradiction: null },
  { name: "rendered zero-width split EMAIL negation refuses", email: EMAIL, contradiction: `${EMAIL.replace("@", "\u200b@")} is not confirmed.` },
  { name: "rendered word-joiner split LOGIN negation refuses", email: EMAIL, contradiction: `${LOGIN.replace("login", "lo\u2060gin")} is not confirmed.` },
  { name: "rendered canonical-parts split Unicode EMAIL negation refuses", email: UNICODE_EMAIL, contradiction: `${UNICODE_EMAIL.replace("\u00e9", "e\u200b\u0301")} is not confirmed.` },
] as const;

describe("rendered identity handoff through the real page reader", () => {
  let browser: Browser;
  beforeAll(async () => {
    browser = await chromium.launch({ headless: true, chromiumSandbox: true, args: ["--host-resolver-rules=MAP * ~NOTFOUND"] });
    expect(browser.version()).toMatch(/^149\./u);
    console.info(JSON.stringify({ browserVersion: browser.version(), sdkExecutablePath: chromium.executablePath(), chromiumSandbox: true }));
  }, 30_000);
  afterAll(async () => { await browser?.close(); });

  it.each(rows)("$name", async ({ email, contradiction }) => {
    const context = await browser.newContext({ serviceWorkers: "block" });
    let requests = 0;
    await context.route("**/*", async (route) => { requests += 1; await route.abort(); });
    try {
      const page = await context.newPage();
      await page.setContent('<!doctype html><html><body><header>Site</header><main><p>Log in</p><p>Register</p></main></body></html>');
      const before = await emailVerificationSignals(page);
      expect(before).toMatchObject({ logoutControl: false, anyLogoutControl: false, loginForm: false, previewContext: false });
      const binding = { email, loginIdentifier: LOGIN, sessionChanged: true, navigatedUrls: [
        "https://site.test/verify?token=Qm9wN2xYc1RrZ0h4V2pVbEVmQ3ZaNEtq", "https://site.test/account",
      ] };
      // Every row must first expose its genuine bound status and complete through the real reader.
      await page.setContent(account(email));
      const positive = await emailVerificationSignals(page);
      surface(positive);
      expect(positive.text).toContain(status(email));
      expect(classifyAccountBoundEmailVerification(before, positive, binding)).toMatchObject({ verified: true, matched: "EMAIL", reason: null });
      if (contradiction !== null) {
        await page.setContent(account(email, contradiction));
        const after = await emailVerificationSignals(page);
        surface(after);
        expect(after.text).toContain(status(email));
        expect(after.text).toContain(contradiction);
        expect(classifyAccountBoundEmailVerification(before, after, binding)).toMatchObject({
          verified: false, matched: "EMAIL", reason: "email_verification:account_status_unproven",
        });
      }
      expect(requests).toBe(0);
    } finally {
      await context.close();
    }
  }, 15_000);
});
