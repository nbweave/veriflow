import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const observer = () => readFileSync(resolve(__dirname, "browser-ossn-socialengine-registration-contract-observer.ts"), "utf8");

describe("OSSN/SocialEngine observer browser-realm callback", () => {
  it("derives family and exact submit facts inside the serialized callback", () => {
    const source = observer();

    expect(source).toContain("form.evaluate((element) => {");
    expect(source).toContain('const family = element.id === "ossn-home-signup"');
    expect(source).toContain("submitSelector: OssnSocialEngineRegistrationObservation");
    expect(source).not.toContain("form.evaluate((element) => inspectForm(element, preparation.family))");
    expect(source).not.toContain("function inspectForm(");
    expect(source).not.toContain("function exactSubmitSelector(");
  });
});
