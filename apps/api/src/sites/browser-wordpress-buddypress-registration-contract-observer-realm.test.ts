import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const observer = () => readFileSync(resolve(__dirname, "browser-wordpress-buddypress-registration-contract-observer.ts"), "utf8");

describe("WordPress/BuddyPress observer browser-realm callback", () => {
  it("derives family and hCaptcha facts without a preparation closure", () => {
    const source = observer();

    expect(source).toContain("form.evaluate((element) => {");
    expect(source).toContain('const family = element.id === "registerform"');
    expect(source).toContain("const hcaptchaWidgets = Array.from");
    expect(source).not.toContain("form.evaluate((element) => inspectForm(element, preparation.family))");
    expect(source).not.toContain("function inspectForm(");
    expect(source).not.toContain("function visibleNonHiddenControl(");
  });
});
