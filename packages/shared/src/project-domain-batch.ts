export interface DomainBatchInput {
  entries: Array<{ domain: string; targetLinkId: string }>;
  researchBudgetUsd: number;
  executionBudgetUsd: number;
  maxCaptchaSolves: number;
}

export interface DomainBatchRow {
  slot: number;
  siteId: string;
  domain: string;
  targetLinkId: string;
  targetUrl: string;
  anchor: string | null;
  linkFormat: string;
  historyCount: number;
  account: string;
  /** Opaque digest of the exact account the operator previewed: present for an
   * existing-account row and for a row whose single confirmed account only
   * awaits login research. Dispatch refuses any other account. */
  accountRef?: string;
  route: "PREPARED" | "CANDIDATE" | "RESEARCH_REQUIRED";
  routeRef: string | null;
  researchMaxUsd: number;
  executionMaxUsd: number;
  blockers: string[];
}

export interface DomainBatchPlan {
  schemaVersion: "project-domain-plan/v1";
  projectId: string;
  projectNumber: string;
  projectUpdatedAt: string;
  placementPolicy: string;
  input: DomainBatchInput;
  rows: DomainBatchRow[];
  maximumUsd: number;
  previewHash: string;
}

export interface DomainBatchPreview {
  plan: DomainBatchPlan;
  admitted: boolean;
  blockers: string[];
  remainingUsd: number;
  runtimeReady: boolean;
  runtimeBlockers: string[];
  briefMarkdown: string;
}

export interface DomainBatchCatalog {
  targets: Array<{ id: string; url: string; anchor: string | null; linkFormat: string }>;
  sites: Array<{ siteId: string; domain: string; historyCount: number; status: string; automationAllowed: boolean }>;
}
