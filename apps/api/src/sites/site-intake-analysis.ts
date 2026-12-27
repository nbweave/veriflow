import type {
  SiteIntakeAnalysis,
  SiteIntakeAnalysisOptions,
  SiteIntakeAnalysisResult
} from "./site-intake-analysis-types";
import {
  discoverFromHtml,
  discoverFromUrl,
  mergeBrowserExplorerDiscovery
} from "./site-intake-discovery";
import { resolveCandidateSnapshot } from "./site-intake-fetch";
import {
  buildAnalysis,
  createDraftScenarioSchema
} from "./site-intake-assembly";

export type {
  SiteIntakeAnalysisResult,
  SiteIntakeAnalysis,
  SiteRegistrationMap,
  WoWonderExtendedRegistrationContract,
  OssnStandardRegistrationContract,
  MybbStandardRegistrationContract,
  DiscourseStandardRegistrationContract,
  NodebbStandardRegistrationContract,
  ObservedNodebbStandardRegistrationContract,
  WordpressStandardRegistrationContract,
  BuddyPressStandardRegistrationContract,
  ElggStandardRegistrationContract,
  ExtendedRegistrationContract,
  ExactHcaptchaRegistrationContract,
  SiteRegistrationMapField,
  SiteIntakeDraftSchema,
  BrowserSiteIntakeObservation,
  SiteIntakeAnalysisOptions
} from "./site-intake-analysis-types";

export async function analyzeSiteIntakeCandidate(
  url: string,
  options: SiteIntakeAnalysisOptions = {}
): Promise<SiteIntakeAnalysisResult> {
  const snapshot = await resolveCandidateSnapshot(url, options);
  const htmlDiscovery = snapshot.html ? discoverFromHtml(snapshot.url, snapshot.html) : discoverFromUrl(snapshot.url);
  const discovery = mergeBrowserExplorerDiscovery(snapshot, htmlDiscovery);
  const analysis = buildAnalysis(snapshot, discovery);
  return {
    analysis,
    draftSchema: createDraftScenarioSchema(snapshot.url, discovery, analysis)
  };
}

export function candidateAnalysisRequiresEmail(analysis: Pick<SiteIntakeAnalysis, "registrationMap">): boolean {
  return Boolean(analysis.registrationMap.fields.email);
}
