import { describe, expect, it } from "vitest";
import { CAPTCHA_APPLICATION_GUARD_EFFECTS, CAPTCHA_APPLICATION_STAGES, CAPTCHA_CONTRACT_REASONS, createCaptchaBoundedVisualRejectionDetails, parseCaptchaApplicationDiagnostic, parseCaptchaBoundedVisualRejectionDetails } from "./captcha-diagnostic";

describe("CAPTCHA application diagnostic wire contract", () => {
  const current = {
    schemaVersion: "captcha-application/v1", reason: "CUSTOM_GRID_FORBIDDEN_HTTP_MUTATION", stage: "VERIFY_EFFECT",
    selectedCount: 3, completedTileClicks: 3, verifyAttempted: true, verifyCompleted: true,
    guard: { source: "APPLY", effect: "HTTP_MUTATION" },
  } as const;

  it("roundtrips exact closed progress and freezes the nested guard", () => {
    const parsed = parseCaptchaApplicationDiagnostic(JSON.parse(JSON.stringify(current)));
    expect(parsed).toStrictEqual(current);
    expect(Object.isFrozen(parsed)).toBe(true);
    expect(Object.isFrozen(parsed.guard)).toBe(true);
  });

  it("preserves optional guard omission without adding a replay field", () => {
    const { guard: _guard, ...withoutGuard } = current;
    expect(parseCaptchaApplicationDiagnostic(withoutGuard)).toStrictEqual(withoutGuard);
    expect(Object.hasOwn(parseCaptchaApplicationDiagnostic(withoutGuard), "guard")).toBe(false);
  });

  it("retains all 36 selections from an already-supported six-by-six grid", () => {
    expect(parseCaptchaApplicationDiagnostic({ ...current, selectedCount: 36, completedTileClicks: 36 }))
      .toMatchObject({ selectedCount: 36, completedTileClicks: 36 });
  });

  it("accepts every declared reason, stage and guard effect", () => {
    for (const reason of CAPTCHA_CONTRACT_REASONS) expect(parseCaptchaApplicationDiagnostic({ ...current, reason }).reason).toBe(reason);
    for (const stage of CAPTCHA_APPLICATION_STAGES) {
      expect(parseCaptchaApplicationDiagnostic({ ...current, stage }).stage).toBe(stage);
      for (const reason of CAPTCHA_CONTRACT_REASONS) expect(`captcha:apply:${stage}:${reason}`.length).toBeLessThanOrEqual(120);
    }
    for (const effect of CAPTCHA_APPLICATION_GUARD_EFFECTS) {
      expect(parseCaptchaApplicationDiagnostic({ ...current, guard: { source: "RETAINED_REVEAL", effect } }).guard?.effect).toBe(effect);
    }
  });

  it.each([
    { schemaVersion: "v2" }, { reason: "SECRET_ABCDEF12345678" }, { stage: "raw browser error" },
    { selectedCount: -1 }, { selectedCount: 37 }, { selectedCount: 1.5 }, { selectedCount: "3" },
    { selectedCount: Infinity }, { completedTileClicks: -1 }, { completedTileClicks: 4 }, { completedTileClicks: .5 },
    { verifyAttempted: false }, { verifyCompleted: "true" }, { verifyAttempted: undefined },
    { guard: undefined }, { guard: null }, { guard: [] }, { guard: { source: "APPLY" } },
    { guard: { source: "RAW", effect: "HTTP_MUTATION" } }, { guard: { source: "APPLY", effect: "secret" } },
    { guard: { source: "APPLY", effect: "HTTP_MUTATION", url: "https://private.test" } },
    { token: "private-token" }, { image: "data:image/png;base64,private" }, { taskText: "private task" }, { url: "https://private.test" },
  ])("rejects malformed progress and arbitrary material: %j", (invalid) => {
    expect(() => parseCaptchaApplicationDiagnostic({ ...current, ...invalid })).toThrow("CAPTCHA_APPLICATION_DIAGNOSTIC_INVALID");
  });

  it.each([null, undefined, [], "diagnostic", {}])("rejects absent or non-object diagnostics: %j", (invalid) => {
    expect(() => parseCaptchaApplicationDiagnostic(invalid)).toThrow("CAPTCHA_APPLICATION_DIAGNOSTIC_INVALID");
  });
});

describe("bounded visual CAPTCHA diagnostic wire contract", () => {
  const current = createCaptchaBoundedVisualRejectionDetails("surface", "INSTRUCTION_TARGET_UNRESOLVED", true, {
    formCount: 1, visualRasterCandidateCount: 3, visualVectorCandidateCount: 1,
    visualFullyBoundedCount: 3, visualPartiallyVisibleCount: 1,
  });

  it("accepts the exact worker payload after JSON transport to the API", () => {
    expect(parseCaptchaBoundedVisualRejectionDetails(JSON.parse(JSON.stringify(current)))).toEqual(current);
    expect(current).toMatchObject({ visualRasterCandidateCount: 3, visualVectorCandidateCount: 1, visualFullyBoundedCount: 3, visualPartiallyVisibleCount: 1 });
    expect(Object.isFrozen(current)).toBe(true);
  });

  it("preserves historical v1 payloads without adding counters during replay", () => {
    const legacy = {
      schemaVersion: "captcha-bounded-visual-rejection/v1", mode: "surface", rejection: "INSTRUCTION_TARGET_UNRESOLVED", realmSafe: true,
      formCount: 1, rawWidgetCount: 0, boundedWidgetCount: 0, outermostWidgetCount: 0, boundedSurfaceCount: 0,
      visualTargetCount: 0, instructionCount: 0, verifyCount: 0, embeddedFrameCount: 0, embeddedClipAount: 0,
    };
    expect(parseCaptchaBoundedVisualRejectionDetails(legacy)).toStrictEqual(legacy);
  });

  it("roundtrips bounded topology numbers without selectors, text or screenshots", () => {
    const counts = { visualSurfaceWidthPx: 400, visualSurfaceHeightPx: 74, visualLargestClusterCount: 12,
      visualLargestClusterWidthPx: 136, visualLargestClusterHeightPx: 136, visualPrimaryClusterCount: 0,
      visualUnmarkedCompleteContainerCount: 1, visualMarkedCommonAncestorCount: 0, visualInstructionSvgCount: 1,
      visualInstructionGraphicCount: 1, visualInstructionPseudoCount: 0, visualLargestClusterInViewportCount: 9 };
    const details = createCaptchaBoundedVisualRejectionDetails("surface", "VISUAL_REFERENCE_UNPROVEN", true, counts, "CHOICE_GEOMETRY");
    expect(parseCaptchaBoundedVisualRejectionDetails(JSON.parse(JSON.stringify(details)))).toMatchObject(counts);
  });

  it("roundtrips the exact visual proof failure without introducing image or DOM payloads", () => {
    const details = createCaptchaBoundedVisualRejectionDetails("surface", "VISUAL_REFERENCE_UNPROVEN", true, {
      visualTargetCount: 4, visualChoiceCount: 3, visualReferenceCount: 1,
      visualMinWidthPx: 24, visualMaxWidthPx: 72, visualMinHeightPx: 24, visualMaxHeightPx: 72,
    }, "REGIONS_COVERED");
    expect(parseCaptchaBoundedVisualRejectionDetails(JSON.parse(JSON.stringify(details)))).toEqual(details);
    expect(details.visualProofFailure).toBe("REGIONS_COVERED");
  });

  it("bounds counts at the producer", () => {
    expect(createCaptchaBoundedVisualRejectionDetails("strict", "WIDGET_CARDINALITY", true, {
      formCount: -2, rawWidgetCount: 5_000, visualTargetCount: NaN,
    })).toMatchObject({ formCount: 0, rawWidgetCount: 4096, visualTargetCount: 0 });
  });

  it.each([
    { taskText: "private instruction" }, { image: "data:image/png;base64,private" }, { url: "https://private.test" },
    { visualRasterCandidateCount: -1 }, { visualVectorCandidateCount: 4097 }, { visualFullyBoundedCount: 1.5 },
    { visualPartiallyVisibleCount: "1" }, { visualPartiallyVisibleCount: undefined }, { formCount: undefined },
    { mode: "strict" }, { rejection: "UNKNOWN" }, { realmSafe: "true" }, { schemaVersion: "v2" },
    { visualProofFailure: "private DOM text" }, { visualProofFailure: undefined }, { visualMaxWidthPx: Infinity },
    { visualPrimaryClusterCount: "12" }, { visualSurfaceWidthPx: 4097 }, { visualInstructionSvgCount: -1 },
  ])("rejects malformed or unbounded material: %j", (invalid) => {
    expect(() => parseCaptchaBoundedVisualRejectionDetails({ ...current, ...invalid })).toThrow("CAPTCHA_REVEAL_DIAGNOSTIC_INVALID");
  });

  it.each([null, [], "diagnostic", {}])("rejects a missing contract: %j", (invalid) => {
    expect(() => parseCaptchaBoundedVisualRejectionDetails(invalid)).toThrow("CAPTCHA_REVEAL_DIAGNOSTIC_INVALID");
  });
});
