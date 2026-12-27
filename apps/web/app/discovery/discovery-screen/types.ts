// Page-local response shapes. Admission and exclusion policy remain in their existing owners.
export interface DiscoveryRunCapabilities extends Record<string, unknown> {
  canStart?: boolean;
  canRepeat?: boolean;
  canCancel?: boolean;
  retryableCount?: number;
  ahrefsEligibleCount?: number;
  exportableCount?: number;
}

export interface DiscoveryRun {
  id: string;
  name: string;
  projectId?: string | null;
  project?: DiscoveryProject | null;
  status: string;
  topics: string[];
  language: string;
  region?: string | null;
  targetUrl: string;
  anchor?: string | null;
  sources: string[];
  generatedQueries: string[];
  limits?: Record<string, unknown> | null;
  stats?: DiscoveryStats | null;
  capabilities?: DiscoveryRunCapabilities | null;
  queue?: { enqueued?: boolean; action?: string; error?: string } | null;
  error?: string | null;
  createdAt: string;
  startedAt?: string | null;
  completedAt?: string | null;
  _count?: { candidates: number };
}

export interface DiscoveryStats {
  totalCandidates?: number;
  byStatus?: Record<string, number>;
  byReason?: Record<string, number>;
  bySource?: Record<string, number>;
  sources?: Array<{ source: string; collected: number; errors: string[] }>;
  ahrefs?: AhrefsRunStats;
}

export interface AhrefsRunStats {
  selected?: number;
  checked?: number;
  cacheHits?: number;
  apiRequests?: number;
  apiTargets?: number;
  apiUnitsUsed?: number;
  unitsUsageApiKey?: number;
  unitsLimitApiKey?: number | null;
  usageResetDate?: string;
  accepted?: number;
  rejected?: number;
  manualReview?: number;
}

export interface AuthenticatedUser {
  sub: string;
  email: string;
  role: "admin" | "operator" | "viewer";
}

export interface DiscoveryCandidate {
  id: string;
  runId: string;
  url: string;
  normalizedUrl: string;
  domain: string;
  source: string;
  status: string;
  stage: string;
  engine?: string | null;
  httpStatus?: number | null;
  fetchedUrl?: string | null;
  title?: string | null;
  technicalSignals?: Record<string, unknown> | null;
  indexability?: Record<string, unknown> | null;
  rejectionReason?: string | null;
  ahrefsMetrics?: AhrefsMetrics | null;
  siteIntakeCandidateId?: string | null;
  siteIntakeCandidate?: Record<string, unknown> | null;
  createdAt: string;
  updatedAt?: string;
}

export interface AhrefsMetrics {
  domainRating?: number;
  urlRating?: number;
  organicTraffic?: number;
  refDomains?: number;
  backlinks?: number;
  topCountry?: string;
  cacheHit?: boolean;
}

export interface DiscoveryProject {
  id: string;
  number: string;
  targetUrl: string;
  status?: string;
}

export interface DiscoveryExclusion {
  id: string;
  scope: "global" | "project";
  projectId?: string | null;
  domain?: string | null;
  url?: string | null;
  reason: string;
  expiresAt?: string | null;
  createdAt: string;
  updatedAt: string;
  user?: { id: string; email: string } | null;
  sourceCandidate?: { id: string; domain: string; normalizedUrl: string; status: string } | null;
}

export interface ResourceState {
  status: "idle" | "loading" | "ready" | "error";
  error?: string;
}

export interface CandidateSummary {
  total: number | undefined;
  visible: number;
  accepted: number | undefined;
  review: number | undefined;
  rejected: number | undefined;
}

export type Notice = (message: string) => void;
