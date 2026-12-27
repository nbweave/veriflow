export const SITE_STATUSES = [
  "candidate",
  "active",
  "placement_only",
  "inactive",
  "broken",
  "manual_review",
  "blocked_for_project",
  "archived"
] as const;

export const PROJECT_STATUSES = [
  "draft",
  "queued",
  "running",
  "paused",
  "stopped",
  "completed",
  "manual_review",
  "insufficient_sites"
] as const;

export const JOB_STATUSES = [
  "queued",
  "running",
  "succeeded",
  "failed",
  "retrying",
  "manual_review",
  "dead_letter",
  "cancelled"
] as const;

export const LINK_FORMATS = ["plain_url", "anchor_html", "anchor_markdown", "anchor_bbcode"] as const;
export const FALLBACK_ACTIONS = ["none", "plain_url", "skip_site", "manual_review"] as const;
export const USER_ROLES = ["admin", "operator", "viewer"] as const;
export const EXECUTOR_TYPES = ["playwright", "cms_api", "legacy", "manual"] as const;
export const PUBLIC_LINK_CLASSES = ["strict_dofollow", "public_nofollow", "non_indexable", "blocked"] as const;
export const PROJECT_PLACEMENT_POLICIES = ["strict_only", "allow_placement_only"] as const;

export type SiteStatus = (typeof SITE_STATUSES)[number];
export type ProjectStatus = (typeof PROJECT_STATUSES)[number];
export type JobStatus = (typeof JOB_STATUSES)[number];
export type LinkFormat = (typeof LINK_FORMATS)[number];
export type FallbackAction = (typeof FALLBACK_ACTIONS)[number];
export type UserRole = (typeof USER_ROLES)[number];
export type ExecutorType = (typeof EXECUTOR_TYPES)[number];
export type PublicLinkClass = (typeof PUBLIC_LINK_CLASSES)[number];
export type ProjectPlacementPolicy = (typeof PROJECT_PLACEMENT_POLICIES)[number];

export interface SiteCandidate {
  id: string;
  domain: string;
  status: SiteStatus;
  supportsAnchor: boolean;
  supportsDescription: boolean;
  requiresEmail?: boolean;
  requiresProxy?: boolean;
  automationAllowed: boolean;
  publicLinkClass: PublicLinkClass | null;
  disabledUntil?: string | Date | null;
  executorType: ExecutorType;
  priority?: number | null;
  hasActiveScenario?: boolean;
  hasPassedSmokeScenario?: boolean;
  activeScenarioId?: string | null;
  cmsCredentialId?: string | null;
  permissionEvidenceId?: string | null;
  siteAccountCredentialId?: string | null;
  siteAccountCredentialEmailAccountId?: string | null;
  candidateCanaryEligible?: boolean;
}

export interface TargetLinkInput {
  url: string;
  anchor?: string | null;
  description?: string | null;
  linkFormat?: LinkFormat;
}

export interface ProjectSelectionInput {
  requiredCount: number;
  targetLinks: TargetLinkInput[];
  sites: SiteCandidate[];
  stopDomains: string[];
  alreadyUsedSiteIds: string[];
  placementPolicy?: ProjectPlacementPolicy;
  allowPersistedPlacementOnly?: boolean;
}

export interface SelectedSite {
  site: SiteCandidate;
  fallbackAction: FallbackAction;
  reason?: string;
}

export interface RejectedSite {
  site: SiteCandidate;
  reason: string;
}

export interface SiteSelectionResult {
  selected: SelectedSite[];
  rejected: RejectedSite[];
}

export interface SiteImportRow {
  url: string;
  domain?: string;
  status?: SiteStatus;
  supportsAnchor?: boolean;
  supportsDescription?: boolean;
  requiresEmail?: boolean;
  requiresCaptcha?: boolean;
  requiresProxy?: boolean;
  automationAllowed?: boolean;
  executorType?: ExecutorType;
  notes?: string;
}

export interface ValidationIssue {
  row: number;
  field: string;
  message: string;
}
