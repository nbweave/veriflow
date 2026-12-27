import { Badge } from "../ui/badge";
import { blockerLabel } from "./site-laboratory-presenter";
import { evidenceDateLabel, evidenceKindLabel, laboratoryListNotice, readinessConcernLabel, readinessPresentation, type EvidenceProvenance, type LaboratoryAttempt, type LaboratoryListState, type SiteReadinessFacts } from "./site-readiness-presenter";

export function SiteReadinessSignals({ readiness, hasHistory, historyAlreadyShown }: { readiness?: Partial<SiteReadinessFacts> | null; hasHistory: boolean; historyAlreadyShown: boolean }) {
  const facts = readinessPresentation(readiness);
  return <div className="mt-2 space-y-1">
    {hasHistory && !historyAlreadyShown ? <Badge variant="success">Подтверждено ранее</Badge> : null}
    {facts.needsAttention === true ? <div><Badge variant="warning">Требует внимания сейчас</Badge></div> : null}
    {!facts.available ? <p className="text-xs text-muted-foreground">Текущие сигналы не предоставлены API</p> : !facts.complete ? <p className="text-xs text-muted-foreground">Текущие сигналы предоставлены не полностью</p> : null}
    {!hasHistory ? <p className="text-xs text-muted-foreground">Публичного подтверждения в истории нет</p> : null}
  </div>;
}

export function SiteReadinessDetails({ readiness, latestAttempt }: { readiness?: Partial<SiteReadinessFacts> | null; latestAttempt?: LaboratoryAttempt | null }) {
  const facts = readinessPresentation(readiness);
  return <div className="space-y-2 rounded-xl border border-border p-4 text-sm">
    <div className="font-medium">Сохранённые сведения</div>
    {facts.available ? <>
      <p>Статус площадки: {facts.siteStatus ?? "не предоставлен"}. Флаг автоматизации: {facts.automationAllowed === null ? "не указан" : facts.automationAllowed ? "включён" : "выключен"}.</p>
      <p>Сохранённый статус фабрики: {facts.factoryStatus === undefined ? "не предоставлен" : facts.factoryStatus ?? "нет записи"}.</p>
      {facts.concerns?.map((code) => <p className="text-amber-300" key={code}>{readinessConcernLabel(code)}</p>)}
      {facts.complete && facts.needsAttention === false && facts.concerns?.length === 0 ? <p>В доступных полях нет сигналов внимания. Это не проверка допуска к запуску.</p> : null}
      {!facts.complete ? <p>Часть текущих сигналов не предоставлена API. Готовность неизвестна.</p> : null}
    </> : <p>Текущие сигналы не предоставлены API. Готовность неизвестна.</p>}
    {latestAttempt ? <div className="space-y-1 border-t border-border pt-2">
      <p>Последняя попытка: {latestAttempt.id}</p>
      <p>Статус: {latestAttempt.status}; результат: {latestAttempt.outcome ?? "не указан"}.</p>
      <p>Создана: {latestAttempt.createdAt ?? "дата не указана"}.</p>
      <p>Код последней попытки: {blockerLabel(latestAttempt.blockerCode)}</p>
    </div> : <p>{latestAttempt === null ? "Записей попыток нет." : "Последняя попытка не предоставлена API."}</p>}
    <p className="text-muted-foreground">Прошлый успех и одобрение адаптера не разрешают новый запуск. Допуск проверяется отдельно в проекте; не повторяйте запись по одному значку.</p>
  </div>;
}

export function SiteEvidenceMetadata({ evidence }: { evidence: EvidenceProvenance & { verifiedAt: string | null } }) {
  return <div className="mt-2 space-y-1 text-sm text-muted-foreground">
    <p>{evidenceDateLabel(evidence.verifiedAt)}</p>
    <p>{evidenceKindLabel(evidence.operatorInterventions)}</p>
    <p>Подтверждённая попытка: {evidence.attemptId ?? "не указана"}</p>
    <p>Версия адаптера в этой попытке: {evidence.adapterVersionId ?? "не указана"}</p>
    <p>Это сохранённая проверка выбранного результата, а не проверка площадки сейчас.</p>
  </div>;
}

export function LaboratoryListNotice(props: LaboratoryListState) {
  const notice = laboratoryListNotice(props);
  return notice ? <div role="status" className="p-4 text-center text-sm text-muted-foreground">{notice}</div> : null;
}
