import { describe, expect, it } from "vitest";
import { buildCreateRunPayload, buildManualAhrefsPayload, DEFAULT_RUN_FORM, isValidManualAhrefsLimit, parseOptionalNumberField } from "./run-form";

describe("numeric form contracts", () => {
  it("does not silently remove an invalid nonempty SEO filter", () => {
    for (const value of ["not-a-number", "1,5", "Infinity", "1e309", "-1"]) {
      expect(() => buildCreateRunPayload({ ...DEFAULT_RUN_FORM, minDomainRating: value }, false)).toThrow("Мин. DR");
    }
  });
  it("preserves blank, zero and decimal values without imposing new thresholds", () => {
    expect(parseOptionalNumberField(" ")).toBeUndefined();
    expect(parseOptionalNumberField("0")).toBe(0);
    expect(parseOptionalNumberField("12.5")).toBe(12.5);
    // The DTO has no DR maximum. The existing visual input maximum is not a new admission policy.
    expect(buildCreateRunPayload({ ...DEFAULT_RUN_FORM, minDomainRating: "101" }, false).filters.seo.minDomainRating).toBe(101);
  });
  it("rejects invalid required limits before JSON can turn NaN into null", () => {
    for (const value of [NaN, Infinity, 0, -1, 1.5, 501]) {
      expect(() => buildCreateRunPayload({ ...DEFAULT_RUN_FORM, maxUrls: value }, false)).toThrow("Лимит URL");
      expect(() => buildCreateRunPayload({ ...DEFAULT_RUN_FORM, maxDomains: value }, false)).toThrow("Лимит доменов");
    }
    expect(buildCreateRunPayload({ ...DEFAULT_RUN_FORM, maxUrls: 1, maxDomains: 500 }, false).limits).toEqual({ maxUrls: 1, maxDomains: 500, ahrefsLimit: 0 });
  });
  it("preserves create-DTO Ahrefs boundaries and the disabled default", () => {
    expect(buildCreateRunPayload({ ...DEFAULT_RUN_FORM, ahrefsAuto: false, ahrefsLimit: NaN }, false).limits.ahrefsLimit).toBe(0);
    for (const value of [0, 100, 101, 500]) {
      expect(buildCreateRunPayload({ ...DEFAULT_RUN_FORM, ahrefsAuto: true, ahrefsLimit: value }, false).limits.ahrefsLimit).toBe(value);
    }
    for (const value of [NaN, Infinity, -1, 1.5, 501]) {
      expect(() => buildCreateRunPayload({ ...DEFAULT_RUN_FORM, ahrefsAuto: true, ahrefsLimit: value }, false)).toThrow("Лимит Ahrefs");
    }
  });
  it("pins the manual Ahrefs body and rejects fractions, NaN and out-of-range inputs", () => {
    expect(buildManualAhrefsPayload(1, false)).toEqual({ limit: 1, forceRefresh: false });
    expect(buildManualAhrefsPayload(100, true)).toEqual({ limit: 100, forceRefresh: true });
    for (const value of [NaN, Infinity, -1, 0, 1.5, 101]) {
      expect(isValidManualAhrefsLimit(value)).toBe(false);
      expect(() => buildManualAhrefsPayload(value, false)).toThrow("целое число от 1 до 100");
    }
  });
});
