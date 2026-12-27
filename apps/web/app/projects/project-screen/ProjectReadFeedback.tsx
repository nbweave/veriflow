import { Alert, AlertDescription } from "../../../components/ui/alert";
import { Button } from "../../../components/ui/button";
import { DomainJourneyPanel } from "../DomainJourneyPanel";
import { ProjectRunHistory } from "../ProjectRunHistory";
import type { ReadState } from "./project-reads";
import type { ProjectDetail } from "./types";

export function ProjectReadError(props: { error: string; retained: boolean }) {
  if (!props.error) return null;
  return <Alert variant="destructive" className="my-3"><AlertDescription>
    {props.error}{props.retained ? " Показаны последние загруженные данные; обновление не удалось." : " Данные пока недоступны."}
  </AlertDescription></Alert>;
}

export function ProjectDetailPanel(props: { projectNumber: string; detail?: ReadState<ProjectDetail>; onRefresh: () => void }) {
  const { detail } = props;
  const data = detail?.data;
  const pending = detail?.pending ?? false;
  return <div className="px-1">
    <ProjectReadError error={detail?.error ?? ""} retained={Boolean(data)} />
    {!data ? <div className="grid gap-3 px-5 py-5">
      {pending ? <p className="text-sm text-muted-foreground" aria-busy="true">Загрузка истории запусков…</p>
        : <p className="text-sm text-muted-foreground">{detail?.error ? "История запусков недоступна." : "История запусков ещё не загружена."}</p>}
      <div><Button variant="outline" disabled={pending} onClick={props.onRefresh}>{detail?.error ? "Повторить загрузку истории" : "Загрузить историю"}</Button></div>
    </div> : <>
      {pending ? <p className="px-5 pt-3 text-xs text-muted-foreground" role="status">Обновление истории…</p> : null}
      <DomainJourneyPanel journeys={data.domainJourneys ?? []} loading={pending} onRefresh={props.onRefresh} />
      <ProjectRunHistory projectNumber={props.projectNumber} runs={data.runs} loading={false} />
    </>}
  </div>;
}
