import type { SiteState } from "./site-laboratory-presenter";
import type { LaboratorySite } from "./site-laboratory-model";
export const ACCOUNT_LABELS: Record<LaboratorySite["account"]["state"], string> = {
  NOT_REQUIRED: "Не требуется",
  MISSING: "Нет аккаунта",
  READY: "Аккаунт готов",
  PROVEN: "Вход подтверждался ранее"
};

export function stateVariant(state: SiteState): "success" | "warning" | "info" | "neutral" | "destructive" {
  if (state === "VERIFIED_PUBLIC") return "success";
  if (state === "RUNNING" || state === "RESEARCHING") return "info";
  if (state === "NEEDS_ATTENTION" || state === "CANDIDATE_READY") return "warning";
  if (state === "BLOCKED") return "destructive";
  return "neutral";
}

export function usd(value: number) {
  return new Intl.NumberFormat("ru-RU", { style: "currency", currency: "USD", minimumFractionDigits: 2 }).format(value);
}

export function adapterLabel(site: LaboratorySite) {
  if (site.adapter.approved) return "Одобрена версия адаптера для этого сайта";
  if (site.adapter.reviewState === "PENDING_REVIEW") return "Версия адаптера ожидает проверки";
  if (site.adapter.reviewState === "REJECTED") return "Версия адаптера отклонена";
  if (site.adapter.reviewState === "REVOKED") return "Одобрение адаптера отозвано";
  if (site.adapter.reviewState === "INVALID") return "Версия адаптера требует системной проверки";
  if (site.adapter.candidateStatus === "CANARY_ELIGIBLE") return "Сценарий одобрен для проекта";
  if (site.adapter.candidateStatus === "STATIC_VALIDATED") return "Сценарий ожидает проверки";
  if (site.adapter.candidateStatus === "REJECTED") return "Сценарий отклонён";
  if (site.adapter.candidateStatus === "INVALID") return "Сценарий требует исправления";
  return site.adapter.candidateId ? "Сценарий готовится" : "Ещё не создан";
}
