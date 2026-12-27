import type { LinkbuildingCandidate } from "./linkbuilding-workbook";
import type { WorkbookInstructionCompilation } from "./workbook-instruction-recipe";

export function buildPendingWorkbookCandidateAnalysis(
  candidate: LinkbuildingCandidate,
  entryUrl: string,
  schema: unknown,
  directSubmit: boolean,
  instruction?: WorkbookInstructionCompilation
) {
  const instructionUrls = instruction
    ? [
        ...instruction.evidence.registrationUrls,
        ...instruction.evidence.loginUrls,
        ...instruction.evidence.editUrls,
        ...instruction.evidence.contentSubmitUrls
      ]
    : [];
  const discoveredEntryLinks = [...new Set([...instructionUrls, ...candidate.exampleUrls])].slice(0, 12);
  return {
    version: 4,
    analyzer: "nolegacy_template_workbook_pending_browser_analysis",
    workbookMetadata: {
      sourceSheets: candidate.sourceSheets,
      exampleClasses: candidate.exampleClasses,
      exampleDomains: candidate.exampleDomains,
      sourceDispositions: candidate.sourceDispositions
    },
    workbookInstructionEvidence: instruction?.evidence,
    confidence: "low",
    source: "url_fallback",
    registrationMap: {
      version: 1,
      mode: directSubmit ? "direct_submission" : "registration",
      entryUrl,
      registrationUrl: entryUrl,
      source: "url_fallback",
      confidence: "low",
      discoveredEntryLinks: discoveredEntryLinks.map((url) => ({
        url,
        evidence: instructionUrls.includes(url) ? "linkbuilding_workbook_instruction" : "linkbuilding_workbook_public_example"
      })),
      fields: {},
      postRegistration: {
        emailConfirmation: {
          status: instruction?.evidence.emailConfirmationLikely ? "likely" : "not_detected",
          instruction: instruction?.evidence.emailConfirmationLikely
            ? "Workbook instruction explicitly requires email confirmation; verify the mail route during controlled smoke."
            : "Confirm the real registration flow during browser analysis before queueing smoke."
        },
        profile: {
          status: instruction?.evidence.editUrls.length ? "instruction_route_available" : "needs_discovery_after_registration",
          instruction: instruction?.evidence.editUrls.length
            ? `Verify workbook edit routes in a browser: ${instruction.evidence.editUrls.join(" | ")}`
            : "Use the workbook public example as route evidence, then discover the real edit or publish flow in a browser."
        },
        placement: {
          strategy: "runtime_discovery",
          descriptionSelector: "runtime_discovery",
          linkSelector: "runtime_discovery",
          publishSelector: "runtime_discovery",
          successCheck: "Verify the final public page in a clean context."
        }
      },
      blockers: [
        {
          type: "missing_registration_form",
          severity: "manual_review",
          message: "Workbook evidence does not prove a runnable registration or submission form; browser analysis is required."
        }
      ],
      instructions: [
        {
          step: 1,
          action: "browser_analyze",
          target: entryUrl,
          note: "Do not queue the generic workbook draft until the real entry form and placement route are confirmed."
        },
        ...(instruction?.recipe
          ? [
              {
                step: 2,
                action: "verify_workbook_instruction_recipe",
                target: instruction.evidence.editUrls[0] ?? instruction.evidence.contentSubmitUrls[0] ?? entryUrl,
                note: `Instruction recipe confidence ${instruction.evidence.confidence}; confirm selectors and public output before smoke.`
              }
            ]
          : [])
      ],
      verification: {
        requiredPassedTests: 10,
        smokeRequired: true,
        promotionGate: "Browser analysis, controlled smoke and clean-context public-link verification must pass."
      }
    },
    stages: [],
    capabilities: {
      registrationFormDetected: false,
      emailConfirmationLikely: false,
      profileUrlDetected: candidate.exampleUrls.length > 0 || Boolean(instruction?.evidence.editUrls.length),
      descriptionFieldDetected: false,
      linkFieldDetected: false,
      captchaDetected: false,
      botChallengeDetected: false,
      indexingBlockedDetected: false,
      publicPostingUnavailableDetected: false,
      authWallDetected: false,
      unsupportedRequiredFieldDetected: false
    },
    manualReviewRequired: true,
    reason: instruction?.recipe
      ? "Workbook instructions were compiled into a route recipe, but browser analysis must still confirm the live form before smoke queueing."
      : "Workbook row is source evidence only. Browser analysis must confirm a real runnable flow before smoke queueing.",
    draftSchema: schema
  };
}
