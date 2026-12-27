import { suggestedProjectMaxBudgetUsd } from "../project-lifecycle";
import type { Project, ProjectDefinitionPayload, ProjectDetail, ProjectLinkFormat } from "./types";

export interface ProjectCreateDraft {
  number: string;
  targetUrl: string;
  requiredLinks: string;
  maxBudgetUsd: string;
  placementPolicy: Project["placementPolicy"];
  placementWorkflow: Project["placementWorkflow"];
  anchor: string;
  description: string;
  stopList: string;
}

export interface ProjectEditDraft {
  number: string;
  requiredLinks: string;
  maxBudgetUsd: string;
  placementPolicy: Project["placementPolicy"];
  placementWorkflow: Project["placementWorkflow"];
  targetLinks: Array<{ url: string; anchor: string; description: string; linkFormat: ProjectLinkFormat }>;
  stopList: string;
}

export function newProjectDraft(): ProjectCreateDraft {
  return { number: "", targetUrl: "", requiredLinks: "1", maxBudgetUsd: "0.26", placementPolicy: "allow_placement_only", placementWorkflow: "direct", anchor: "", description: "", stopList: "" };
}

export function editProjectDraft(project: ProjectDetail): ProjectEditDraft {
  return {
    number: project.number,
    // Missing values must remain missing, not become a valid zero/default.
    requiredLinks: String(project.requiredLinks ?? ""),
    maxBudgetUsd: String(project.maxBudgetUsd ?? ""),
    placementPolicy: project.placementPolicy,
    placementWorkflow: project.placementWorkflow,
    targetLinks: project.targetLinks.map((link) => ({ url: link.url, anchor: link.anchor ?? "", description: link.description ?? "", linkFormat: link.linkFormat })),
    stopList: project.stopLists.map((entry) => entry.value).join("\n"),
  };
}

function numericText(value: string): number | null {
  const text = value.trim();
  if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(text)) return null;
  const number = Number(text);
  return Number.isFinite(number) ? number : null;
}

export function changeRequiredLinks(draft: ProjectCreateDraft, value: string, budgetTouched: boolean): ProjectCreateDraft {
  const requiredLinks = numericText(value);
  const valid = requiredLinks !== null && Number.isInteger(requiredLinks) && requiredLinks >= 1;
  return { ...draft, requiredLinks: value, maxBudgetUsd: !budgetTouched && valid ? String(suggestedProjectMaxBudgetUsd(requiredLinks)) : draft.maxBudgetUsd };
}

function projectNumbers(draft: { requiredLinks: string; maxBudgetUsd: string }) {
  const requiredLinks = numericText(draft.requiredLinks);
  const maxBudgetUsd = numericText(draft.maxBudgetUsd);
  if (requiredLinks === null || !Number.isInteger(requiredLinks) || requiredLinks < 1) {
    throw new Error("Укажите целое количество ссылок не меньше 1.");
  }
  // These are the existing form's min/max/step, not a new budget policy.
  if (maxBudgetUsd === null || maxBudgetUsd < .26 || maxBudgetUsd > 100 || Math.abs(maxBudgetUsd * 100 - Math.round(maxBudgetUsd * 100)) > 1e-8) {
    throw new Error("Укажите бюджет от 0.26 до 100 USD с шагом 0.01.");
  }
  return { requiredLinks, maxBudgetUsd };
}

export function createProjectPayload(draft: ProjectCreateDraft) {
  const numbers = projectNumbers(draft);
  if (!draft.number.trim() || !draft.targetUrl.trim()) throw new Error("Заполните номер проекта и целевой URL.");
  return {
    number: draft.number,
    targetUrl: draft.targetUrl,
    ...numbers,
    placementPolicy: draft.placementPolicy,
    placementWorkflow: draft.placementWorkflow,
    targetLinks: [{ url: draft.targetUrl, anchor: draft.anchor || undefined, description: draft.description || undefined, linkFormat: draft.anchor ? "anchor_html" as const : "plain_url" as const }],
    stopList: draft.stopList.split(/\s|,|\n/).filter(Boolean),
  };
}

export type ProjectCreatePayload = ReturnType<typeof createProjectPayload>;

export function editProjectPayload(draft: ProjectEditDraft, source: ProjectDetail): ProjectDefinitionPayload {
  const numbers = projectNumbers(draft);
  if (!draft.number.trim() || !draft.targetLinks.length || draft.targetLinks.some((link) => !link.url.trim())) {
    throw new Error("Заполните номер проекта и все целевые URL.");
  }
  if (!source.updatedAt) throw new Error("Не загружена версия черновика. Закройте и снова откройте редактор.");
  const targetLinks = draft.targetLinks.map((link) => ({ url: link.url, anchor: link.anchor || null, description: link.description || null, linkFormat: link.linkFormat }));
  return {
    expectedUpdatedAt: source.updatedAt,
    number: draft.number,
    targetUrl: targetLinks[0]!.url,
    ...numbers,
    placementPolicy: draft.placementPolicy,
    placementWorkflow: draft.placementWorkflow,
    priority: source.priority ?? 0,
    notes: source.notes,
    targetLinks,
    stopList: draft.stopList.split(/\s|,|\n/).filter(Boolean),
  };
}
