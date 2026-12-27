import { compareDate, compareText, matchesSearch, uniqueOptions } from "../../../lib/list-controls";
import type { ProjectQualificationPreview } from "../project-lifecycle";
import type { Project } from "./types";

export function projectStatusOptions(projects: Project[]) {
  return uniqueOptions(projects.map((project) => project.status));
}

export function visibleProjects(projects: Project[], search: string, statusFilter: string) {
  return projects
    .filter((project) => statusFilter === "all" || project.status === statusFilter)
    .filter((project) => matchesSearch(search, [project.number, project.targetUrl, project.status]))
    .sort((a, b) => compareDate(a.createdAt, b.createdAt, "desc") || compareText(a.number, b.number, "asc"));
}

const providerCostLabels = {
  ai: "AI",
  browser: "Browser",
  proxy: "Proxy",
  captcha: "CAPTCHA",
  mailbox: "Mailbox",
} as const;

export function formatProviderCostQuote(quote: NonNullable<ProjectQualificationPreview["candidates"][number]["costForecast"]>["quotes"][number]) {
  const label = providerCostLabels[quote.category];
  if (quote.state === "UNKNOWN") return `${label}: тариф не задан`;
  if (quote.state === "FREE") return `${label}: $0.0000`;
  return `${label}: ожидаемо $${quote.expectedUsd.toFixed(4)}, максимум $${quote.safeMaximumUsd?.toFixed(4) ?? "—"}`;
}
