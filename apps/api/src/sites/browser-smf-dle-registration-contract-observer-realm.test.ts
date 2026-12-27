import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const observer = () => readFileSync(resolve(__dirname, "browser-smf-dle-registration-contract-observer.ts"), "utf8");

describe("SMF/DLE observer browser-realm callback", () => {
  it("retains registration facts inside the callback Playwright serializes", () => {
    const source = observer();

    expect(source).toContain("form.evaluate((element) => {");
    expect(source).toContain("const captcha = hasBotOrToken");
    expect(source).toContain("submitSelector: SmfDleRegistrationObservation");
    expect(source).not.toContain("form.evaluate((element) => inspectForm(element))");
    expect(source).not.toContain("function inspectForm(");
    expect(source).not.toContain("function detectCaptcha(");
  });
});
