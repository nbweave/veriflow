import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

function source(name: string) {
  return readFileSync(resolve(__dirname, name), "utf8");
}

describe("exact forum observer browser-realm callbacks", () => {
  it("keeps phpBB/XenForo DOM inspection inside serialized callbacks", () => {
    const observer = source("browser-phpbb-xenforo-registration-contract-observer.ts");

    expect(observer).toContain('form.evaluate((element) => {');
    expect(observer).not.toContain("form.evaluate((element) => collectFacts(element, preparation.family))");
    expect(observer).not.toContain("function collectFacts(");
    expect(observer).not.toContain("function requiredControlsOutsideExactSet(");
    expect(observer).not.toContain("function detectCaptchaKind(");
    expect(observer).not.toContain("function isExactProfile(");
  });

  it("passes Discuz selectors as browser-safe data and retains local DOM helpers", () => {
    const observer = source("browser-mybb-discuz-registration-contract-observer.ts");

    expect(observer).toContain('page.locator("body").evaluate((element) => {');
    expect(observer).toContain('page.locator("body").evaluate((element, expected: MybbDiscuzContractBackfillPreparation["staticDiscuzFields"]) => {');
    expect(observer).toContain("}, preparation.staticDiscuzFields);");
    expect(observer).not.toContain("evaluate((element) => inspectDocument(");
    expect(observer).not.toContain("function inspectDocument(");
    expect(observer).not.toContain("function inspectMybb(");
    expect(observer).not.toContain("function inspectDiscuz(");
    expect(observer).not.toContain("function captchaKind(");
  });
});
