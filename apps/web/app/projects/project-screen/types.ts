import type { ProjectRun } from "../ProjectRunHistory";
import type { DomainJourney } from "../DomainJourneyPanel";
import type { ProjectRole } from "../project-lifecycle";

export interface Project {
  id: string;
  number: string;
  targetUrl: string;
  requiredLinks: number;
  maxBudgetUsd: number;
  placementPolicy: "strict_only" | "allow_placement_only";
  placementWorkflow: "direct" | "forum_approval";
  priority?: number;
  notes?: string | null;
  status: string;
  createdAt: string;
  updatedAt: string;
  _count?: { jobs: number; placements: number; errors: number };
}

export interface ProjectDetail extends Project {
  targetLinks: ProjectTargetLink[];
  stopLists: Array<{ id: string; value: string }>;
  runs: ProjectRun[];
  domainJourneys?: DomainJourney[];
}

export type ProjectLinkFormat = "plain_url" | "anchor_html" | "anchor_markdown" | "anchor_bbcode";

export interface ProjectTargetLink {
  id?: string;
  url: string;
  anchor: string | null;
  description: string | null;
  linkFormat: ProjectLinkFormat;
}

export interface ProjectDefinitionPayload {
  expectedUpdatedAt: string;
  number: string;
  targetUrl: string;
  requiredLinks: number;
  maxBudgetUsd: number;
  placementPolicy: Project["placementPolicy"];
  placementWorkflow: Project["placementWorkflow"];
  priority: number;
  notes?: string | null;
  targetLinks: Array<Omit<ProjectTargetLink, "id">>;
  stopList: string[];
}

export interface AuthenticatedUser {
  sub: string;
  email: string;
  role: ProjectRole;
}

export interface ReportResponse {
  id: string;
  format: string;
  projectId: string;
}

export interface ProjectBatchStartResponse {
  dryRun: boolean;
  limit: number;
  waveSize: number;
  candidateCount: number;
  selectedCount: number;
  remainingCandidateCount: number;
  started: Array<{ projectId: string; number: string; jobsCreated: number; rejected: number }>;
  skipped: Array<{ projectId: string; number: string; reason: string; jobsCreated?: number; rejected?: number }>;
  failed: Array<{ projectId: string; number: string; reason: string }>;
}

export interface CreateProjectForm {
  number: string;
  targetUrl: string;
  requiredLinks: number;
  maxBudgetUsd: number;
  placementPolicy: Project["placementPolicy"];
  placementWorkflow: Project["placementWorkflow"];
  anchor: string;
  description: string;
  stopList: string;
}
