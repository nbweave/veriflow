import { describe, expect, it } from "vitest";
import { deriveSiteCandidateRoute } from "./site-candidate-scan";
import { buildPendingWorkbookCandidateAnalysis } from "./workbook-candidate-analysis";

describe("pending workbook candidate analysis", () => {
  it("requires browser analysis instead of presenting a generic draft as smoke-ready", () => {
    const analysis = buildPendingWorkbookCandidateAnalysis(
      candidate(["https://profiles.example/users/old-profile"]),
      "https://profiles.example/",
      { kind: "playwright_steps", noLegacyTemplateWorkbookDraft: true },
      false
    );

    expect(analysis.capabilities.registrationFormDetected).toBe(false);
    expect(analysis.manualReviewRequired).toBe(true);
    expect(deriveSiteCandidateRoute(analysis)).toMatchObject({
      route: "needs_browser_check",
      reasons: expect.arrayContaining(["registration_link_but_no_form", "registration_blocker:missing_registration_form"])
    });
  });
});

function candidate(exampleUrls: string[]) {
  return {
    domain: "profiles.example",
    url: "https://profiles.example/",
    sourceSheets: ["Бесплатные площадки"],
    linkTypes: ["профиль"],
    linkAttributes: ["dofollow"],
    exampleUrls,
    exampleClasses: ["profile" as const],
    exampleDomains: ["profiles.example"],
    sourceDispositions: ["normal" as const],
    supportsAnchor: true,
    supportsDescription: true,
    requiresEmail: true,
    requiresCaptcha: false,
    requiresProxy: false,
    automationAllowed: false,
    executorType: "playwright" as const,
    status: "candidate" as const,
    priority: 100,
    notes: "test",
    rows: [{ sheet: "Бесплатные площадки", rowNumber: 2 }]
  };
}
