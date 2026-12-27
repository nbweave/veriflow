import type { DiscoveryProject } from "./types";

export const DEFAULT_RUN_FORM = {
  name: "", projectId: "", topics: "linkbuilding forums", language: "en", region: "us",
  targetUrl: "https://example.com/", anchor: "VeriFlow", description: "", sources: "manual,serper", manualText: "",
  maxUrls: 100, maxDomains: 100, ahrefsAuto: false, ahrefsLimit: 0,
  minDomainRating: "10", minUrlRating: "", minOrganicTraffic: "100", minRefDomains: "", minBacklinks: "",
  allowedTopCountries: "", respectRobots: true, dryRun: true
};
export type RunForm = typeof DEFAULT_RUN_FORM;

// Serialization preserves the existing DTO. Validation rejects only invalid numeric DTO values.
export function buildCreateRunPayload(form: RunForm, startImmediately: boolean) {
  return {
    name: form.name || undefined,
    projectId: form.projectId || undefined,
    topics: form.topics.split(/[\n,]+/).map((topic) => topic.trim()).filter(Boolean),
    language: form.language,
    region: form.region || undefined,
    targetUrl: form.targetUrl,
    anchor: form.anchor || undefined,
    description: form.description || undefined,
    sources: form.sources.split(",").map((source) => source.trim()).filter(Boolean),
    manualText: form.manualText,
    limits: {
      maxUrls: requireInteger(form.maxUrls, 1, 500, "Лимит URL"),
      maxDomains: requireInteger(form.maxDomains, 1, 500, "Лимит доменов"),
      // The create DTO allows 0..500; keep the existing UI's 1..100 controls unchanged.
      ahrefsLimit: form.ahrefsAuto ? requireInteger(form.ahrefsLimit, 0, 500, "Лимит Ahrefs") : 0
    },
    filters: {
      seo: {
        minDomainRating: parseOptionalNumberField(form.minDomainRating, "Мин. DR"),
        minUrlRating: parseOptionalNumberField(form.minUrlRating, "Мин. UR"),
        minOrganicTraffic: parseOptionalNumberField(form.minOrganicTraffic, "Мин. органический трафик"),
        minRefDomains: parseOptionalNumberField(form.minRefDomains, "Мин. домены-доноры"),
        minBacklinks: parseOptionalNumberField(form.minBacklinks, "Мин. ссылок"),
        allowedTopCountries: parseOptionalTextField(form.allowedTopCountries)
      }
    },
    respectRobots: form.respectRobots,
    dryRun: form.dryRun,
    startImmediately
  };
}

export function selectFormProject(current: RunForm, projectId: string, projects: DiscoveryProject[]): RunForm {
  const project = projects.find((item) => item.id === projectId);
  const previousProject = projects.find((item) => item.id === current.projectId);
  const targetWasProjectDerived = !current.targetUrl.trim() || current.targetUrl === DEFAULT_RUN_FORM.targetUrl || current.targetUrl === previousProject?.targetUrl;
  const nameWasProjectDerived = !current.name.trim() || current.name === (previousProject ? `Discovery ${previousProject.number}` : "");
  return {
    ...current,
    projectId,
    targetUrl: project ? targetWasProjectDerived ? project.targetUrl : current.targetUrl : targetWasProjectDerived ? "" : current.targetUrl,
    name: project ? nameWasProjectDerived ? `Discovery ${project.number}` : current.name : nameWasProjectDerived ? "" : current.name
  };
}

export function parseOptionalNumberField(value: string, label = "Числовой фильтр") {
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed) || parsed < 0) throw new Error(`${label}: укажите конечное число не меньше 0.`);
  return parsed;
}
export function parseOptionalTextField(value: string) {
  return value.trim() || undefined;
}
export function currentNumber(value: number) {
  return Number.isFinite(value) ? value : 0;
}
export function isValidManualAhrefsLimit(value: number) {
  return Number.isInteger(value) && value >= 1 && value <= 100;
}
export function buildManualAhrefsPayload(limit: number, forceRefresh: boolean) {
  return { limit: requireInteger(limit, 1, 100, "Лимит кандидатов"), forceRefresh };
}
function requireInteger(value: number, min: number, max: number, label: string) {
  if (!Number.isInteger(value) || value < min || value > max) throw new Error(`${label}: укажите целое число от ${min} до ${max}.`);
  return value;
}
