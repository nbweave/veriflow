import { ProjectStatus } from "@prisma/client";
import type { ScalingPolicy } from "../common/scaling-policy";

export interface StartProjectBatchDto {
  projectIds?: string[];
  statuses?: string[];
  limit?: number;
  waveSize?: number;
  dryRun?: boolean;
}

export interface NormalizedProjectBatchStart {
  projectIds: string[];
  statuses: ProjectStatus[];
  limit: number;
  waveSize: number;
  dryRun: boolean;
  errors: string[];
}

export const DEFAULT_PROJECT_BATCH_STATUSES: ProjectStatus[] = [
  ProjectStatus.draft,
  ProjectStatus.manual_review,
  ProjectStatus.insufficient_sites
];

const STARTABLE_PROJECT_STATUSES = new Set<ProjectStatus>([
  ProjectStatus.draft,
  ProjectStatus.stopped,
  ProjectStatus.completed,
  ProjectStatus.manual_review,
  ProjectStatus.insufficient_sites
]);

export function normalizeProjectBatchStart(input: StartProjectBatchDto = {}, policy: ScalingPolicy): NormalizedProjectBatchStart {
  const errors: string[] = [];
  const projectIds = uniqueStrings(input.projectIds ?? []);
  const statuses = normalizeStatuses(input.statuses, errors);
  const limit = normalizeInteger({
    value: input.limit,
    name: "limit",
    fallback: policy.projectBatchMaxProjects,
    max: policy.projectBatchMaxProjects,
    errors
  });
  const waveSize = normalizeInteger({
    value: input.waveSize,
    name: "waveSize",
    fallback: Math.min(policy.projectBatchWaveSize, limit),
    max: Math.min(policy.projectBatchWaveSize, limit),
    errors
  });

  return {
    projectIds,
    statuses,
    limit,
    waveSize,
    dryRun: input.dryRun === true,
    errors
  };
}

function normalizeStatuses(input: string[] | undefined, errors: string[]): ProjectStatus[] {
  if (!input?.length) return DEFAULT_PROJECT_BATCH_STATUSES;

  const statuses = uniqueStrings(input).filter((status): status is ProjectStatus => {
    if (STARTABLE_PROJECT_STATUSES.has(status as ProjectStatus)) return true;
    errors.push(`Project status cannot start a new run: ${status}`);
    return false;
  });

  return statuses.length ? statuses : DEFAULT_PROJECT_BATCH_STATUSES;
}

function uniqueStrings(values: string[]) {
  return Array.from(new Set(values.map((value) => value.trim()).filter(Boolean)));
}

function normalizeInteger(input: { value: number | undefined; name: string; fallback: number; max: number; errors: string[] }) {
  if (input.value === undefined) return input.fallback;
  if (!Number.isInteger(input.value) || input.value <= 0) {
    input.errors.push(`${input.name} must be a positive integer`);
    return input.fallback;
  }
  if (input.value > input.max) {
    input.errors.push(`${input.name} must be <= ${input.max}`);
    return input.max;
  }
  return input.value;
}
