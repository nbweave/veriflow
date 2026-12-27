import { createHash } from "node:crypto";
import { BadRequestException } from "@nestjs/common";
import { normalizeDomain, type DomainBatchInput, type DomainBatchPlan } from "@veriflow/shared";
import { stableSerialize } from "../platform/platform-domain";

export function normalizeDomainBatchInput(raw: unknown): DomainBatchInput {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new BadRequestException("DOMAIN_BATCH_INVALID_INPUT");
  const input = raw as Record<string, unknown>;
  if (Object.keys(input).some((key) => !["entries", "researchBudgetUsd", "executionBudgetUsd", "maxCaptchaSolves"].includes(key))) throw new BadRequestException("DOMAIN_BATCH_UNKNOWN_FIELD");
  if (!Array.isArray(input.entries) || !input.entries.length || input.entries.length > 30) throw new BadRequestException("DOMAIN_BATCH_REQUIRES_1_TO_30_DOMAINS");
  const domains = new Set<string>();
  const entries = input.entries.map((rawEntry: unknown) => {
    if (!rawEntry || typeof rawEntry !== "object" || Array.isArray(rawEntry)) throw new BadRequestException("DOMAIN_BATCH_INVALID_ENTRY");
    const entry = rawEntry as Record<string, unknown>;
    if (Object.keys(entry).some((key) => !["domain", "targetLinkId"].includes(key)) || typeof entry.domain !== "string" || /[/:?#@\\\s]/u.test(entry.domain.trim())) throw new BadRequestException("DOMAIN_BATCH_INVALID_DOMAIN");
    const domain = normalizeDomain(entry.domain);
    if (!/^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]*$/u.test(domain)) throw new BadRequestException("DOMAIN_BATCH_INVALID_DOMAIN");
    if (domains.has(domain)) throw new BadRequestException("DOMAIN_BATCH_DUPLICATE_DOMAIN");
    domains.add(domain);
    if (typeof entry.targetLinkId !== "string" || !/^[A-Za-z0-9_-]{1,200}$/u.test(entry.targetLinkId)) throw new BadRequestException("DOMAIN_BATCH_TARGET_REQUIRED");
    return { domain, targetLinkId: entry.targetLinkId };
  });
  const money = (key: string, minimum: number, maximum: number, fallback: number) => {
    const value = input[key] ?? fallback;
    if (typeof value !== "number" || !Number.isFinite(value) || value < minimum || value > maximum || Math.abs(value * 100 - Math.round(value * 100)) > 1e-7) throw new BadRequestException(`DOMAIN_BATCH_INVALID_${key}`);
    return value;
  };
  const maxCaptchaSolves = input.maxCaptchaSolves ?? 1;
  if (typeof maxCaptchaSolves !== "number" || !Number.isInteger(maxCaptchaSolves) || maxCaptchaSolves < 0 || maxCaptchaSolves > 5) throw new BadRequestException("DOMAIN_BATCH_INVALID_CAPTCHA_LIMIT");
  return { entries, researchBudgetUsd: money("researchBudgetUsd", 0, 5, .52), executionBudgetUsd: money("executionBudgetUsd", .01, 1.15, .26), maxCaptchaSolves };
}

export function domainPlanHash(plan: Omit<DomainBatchPlan, "previewHash">) {
  return createHash("sha256").update(stableSerialize(plan)).digest("hex");
}

export function parseDomainBatchPlan(raw: unknown): DomainBatchPlan | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const plan = raw as DomainBatchPlan;
  if (plan.schemaVersion !== "project-domain-plan/v1" || !Array.isArray(plan.rows) || !plan.rows.length || plan.rows.length > 30 || typeof plan.previewHash !== "string") return null;
  const { previewHash, ...unsigned } = plan;
  if (domainPlanHash(unsigned) !== previewHash) return null;
  return plan;
}

export function domainBatchBrief(plan: DomainBatchPlan) {
  const cell = (value: unknown) => String(value ?? "—").replace(/[\r\n]+/gu, " ").replace(/\|/gu, "\\|").replace(/</gu, "&lt;").replace(/>/gu, "&gt;");
  const lines = [
    `# ТЗ на размещение: ${cell(plan.projectNumber)}`,
    "", `Версия состава: ${plan.previewHash}`, "",
    `Площадок: ${plan.rows.length}. Общий предел расходов: $${plan.maximumUsd.toFixed(2)}.`,
    `Требование к ссылке: ${plan.placementPolicy === "strict_only" ? "публичная индексируемая dofollow" : "публичная ссылка согласно политике проекта"}.`,
    "", "Состав и назначения зафиксированы до запуска. Статус подготовки не является подтверждением публикации.", "",
    "| № | Домен | Целевой URL | Анкор | Формат | Подготовка | Маршрут | Исследование, $ | Исполнение, $ |",
    "|---|---|---|---|---|---|---|---:|---:|",
    ...plan.rows.map((row) => `| ${row.slot + 1} | ${cell(row.domain)} | ${cell(row.targetUrl)} | ${cell(row.anchor ?? row.targetUrl)} | ${cell(row.linkFormat)} | ${row.route === "PREPARED" ? "Адаптер подтверждён" : row.route === "CANDIDATE" ? "Кандидат: требуется испытание" : "Требуется исследование"} | ${cell(row.routeRef)} | ${row.researchMaxUsd.toFixed(2)} | ${row.executionMaxUsd.toFixed(2)} |`),
    "", "## Приёмка", "",
    "- Каждый домен засчитывается один раз; тестовые площадки исключены.",
    "- Размещены назначенные URL и анкор в требуемом формате.",
    "- Результат сохранён и проверен в новом анонимном контексте после публикации.",
    "- Ожидание модерации, регистрация аккаунта и исторические размещения не считаются успехом этой партии.",
    "- Сохраняются публичный URL, время проверки, версия адаптера, расходы и причина остановки.",
    "- Замены доменов требуют нового состава; автоматической подмены площадок нет.", "",
  ];
  return lines.join("\n");
}
