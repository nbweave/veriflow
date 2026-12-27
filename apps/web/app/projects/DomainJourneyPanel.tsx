import { RefreshCcw } from "lucide-react";
import { Button } from "../../components/ui/button";

export interface DomainJourney {
  id: string;
  domain?: string | null;
  status: string;
  failureCode: string | null;
  updatedAt: string;
}

const stageLabels: Record<string, string> = {
  DISCOVERY_REQUIRED: "Ожидает исследования",
  RESEARCH_QUEUED: "Исследование площадки",
  CANDIDATE_READY: "Способ размещения подготовлен",
  EXECUTION_QUEUED: "Размещение и проверка результата",
  VERIFIED_PUBLIC: "Публичное размещение подтверждено",
  STOPPED: "Требует внимания",
  PAUSED: "Приостановлено вместе с проектом",
};

export function journeyErrorMessage(code: string | null) {
  if (/domain|journeyDomain/.test(code ?? "") && /bare|valid/.test(code ?? "")) return "Введите один домен без https:// и пути, например example.com.";
  if (/BUDGET|COST/.test(code ?? "")) return "Недостаточно доступного бюджета. Проверьте лимит расходов проекта.";
  if (/PERMISSION|AUTOMATION|HUMAN_GATE/.test(code ?? "")) return "Для продолжения нужно подтвердить разрешение на автоматическое размещение.";
  if (/QUOTA|LIMIT/.test(code ?? "")) return "Достигнут лимит размещений для этой площадки.";
  if (/RUNTIME|WORKER|UNAVAILABLE/.test(code ?? "")) return "Сервис размещения сейчас недоступен. Проверьте состояние системы перед новым запуском.";
  if (/CAPTCHA/.test(code ?? "")) return "Не удалось пройти проверку площадки.";
  if (/AUTH|LOGIN|ACCOUNT|REGISTRATION/.test(code ?? "")) return "Не удалось подготовить доступ к аккаунту на площадке.";
  if (/RESEARCH|NO_COMPATIBLE_ROUTE/.test(code ?? "")) return "Исследование не нашло доступный способ размещения.";
  if (/STOP_LIST/.test(code ?? "")) return "Домен исключён из размещений настройками проекта.";
  return "Не удалось подтвердить результат. Проверьте историю запуска перед повторной попыткой.";
}

export function DomainJourneyPanel(props: { journeys: DomainJourney[]; loading: boolean; onRefresh: () => void }) {
  if (!props.journeys.length) return null;
  return (
    <section className="grid gap-3 px-4 py-4 sm:px-5" aria-label="Размещение на выбранных доменах" aria-busy={props.loading}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-medium">Размещение на выбранных доменах</h3>
        <Button variant="outline" size="sm" disabled={props.loading} onClick={props.onRefresh}>
          <RefreshCcw aria-hidden="true" /> Обновить статус
        </Button>
      </div>
      {props.journeys.map((journey) => (
        <article key={journey.id} className="grid gap-2 rounded-xl border border-border bg-background px-4 py-3">
          <p className="break-all text-sm font-medium">{journey.domain ?? "Площадка"}</p>
          <p className={`text-sm ${journey.status === "VERIFIED_PUBLIC" ? "text-emerald-600" : journey.status === "STOPPED" ? "text-destructive" : "text-muted-foreground"}`}>
            {stageLabels[journey.status] ?? "Статус уточняется"}
          </p>
          {journey.status === "STOPPED" ? <p className="text-xs text-destructive">{journeyErrorMessage(journey.failureCode)}</p> : null}
          {journey.status === "STOPPED" && journey.failureCode ? (
            <details className="text-xs text-muted-foreground">
              <summary className="cursor-pointer">Подробности остановки</summary>
              <p className="mt-2 break-all">{journey.failureCode}</p>
            </details>
          ) : null}
          <p className="text-xs text-muted-foreground">Обновлено: {new Date(journey.updatedAt).toLocaleString("ru-RU")}</p>
        </article>
      ))}
    </section>
  );
}
