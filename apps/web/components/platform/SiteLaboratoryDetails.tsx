"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { AlertTriangle, CheckCircle2, ExternalLink } from "lucide-react";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Sheet, SheetContent, SheetDescription, SheetFooter, SheetHeader, SheetTitle } from "../ui/sheet";
import { blockerLabel, siteAccountRouteLabel, siteRecommendedAction, siteStateLabel } from "./site-laboratory-presenter";
import { SiteEvidenceMetadata, SiteReadinessDetails, SiteReadinessSignals } from "./SiteReadiness";
import { historicalStateLabel } from "./site-readiness-presenter";
import type { CandidateProject, LaboratorySite } from "./site-laboratory-model";
import { ACCOUNT_LABELS, adapterLabel, stateVariant, usd } from "./site-laboratory-display";
export function SiteDetails({ site, projects, canDecide, pending, onCandidateDecision, onAdapterDecision, onAuthorize, onHandoffStart, onHandoffComplete, onHandoffCancel, onClose }: { site: LaboratorySite | null; projects: CandidateProject[]; canDecide: boolean; pending: boolean; onCandidateDecision: (candidateId: string, action: "approve" | "reject", reason: string) => Promise<void>; onAdapterDecision: (adapterVersionId: string, action: "approve" | "reject", reason: string) => Promise<void>; onAuthorize: (projectId: string, siteId: string, candidateId: string, maxCaptchaSolves: 0 | 1 | 2) => Promise<void>; onHandoffStart: (runId: string, reason: string) => Promise<string>; onHandoffComplete: (runId: string, publicUrl: string, reason: string) => Promise<void>; onHandoffCancel: (runId: string, reason: string) => Promise<void>; onClose: () => void }) {
  const [reason, setReason] = useState("");
  const [projectId, setProjectId] = useState("");
  const [handoffReason, setHandoffReason] = useState("");
  const [publicUrl, setPublicUrl] = useState("");
  const [allowCaptcha, setAllowCaptcha] = useState(false);
  useEffect(() => { setReason(""); setProjectId(""); setHandoffReason(""); setPublicUrl(""); setAllowCaptcha(false); }, [site?.siteId]);
  const candidateNeedsDecision = site?.adapter.candidateStatus === "STATIC_VALIDATED" && Boolean(site.adapter.candidateId);
  const candidateCanBeAssigned = site?.adapter.candidateStatus === "CANARY_ELIGIBLE" && Boolean(site.adapter.candidateId) && !site.adapter.adapterVersionId;
  const adapterNeedsDecision = site?.adapter.reviewState === "PENDING_REVIEW" && Boolean(site.adapter.adapterVersionId);
  const openHandoff = async () => {
    if (!site?.handoff || site.handoff.state !== "AVAILABLE") return;
    const popup = window.open("about:blank", "_blank");
    try {
      const entryUrl = await onHandoffStart(site.handoff.runId, handoffReason.trim());
      if (popup) { popup.opener = null; popup.location.replace(entryUrl); }
      else window.open(entryUrl, "_blank", "noopener,noreferrer");
    } catch { popup?.close(); }
  };
  return (
    <Sheet open={Boolean(site)} onOpenChange={(open) => { if (!open) onClose(); }}>
      <SheetContent>
        {site ? (
          <>
            <SheetHeader><SheetTitle>{site.domain}</SheetTitle><SheetDescription>Понятная карточка текущего состояния площадки</SheetDescription></SheetHeader>
            <div className="space-y-5 overflow-y-auto px-5 pb-5">
              <DetailRow label="История / этап"><Badge variant={stateVariant(site.state)}>{historicalStateLabel(site.state, siteStateLabel(site.state))}</Badge><SiteReadinessSignals readiness={site.readiness} hasHistory={site.evidence.count > 0} historyAlreadyShown={site.state === "VERIFIED_PUBLIC"} /></DetailRow>
              <SiteReadinessDetails readiness={site.readiness} latestAttempt={site.latestAttempt} />
              <DetailRow label="Сохранённый код диагностики"><span className={site.blockerCode ? "text-amber-300" : "text-muted-foreground"}>{blockerLabel(site.blockerCode)}</span></DetailRow>
              <DetailRow label="Что сделать"><span>{site.readiness?.needsAttention ? "Проверьте текущие сигналы и последнюю попытку. Прошлый успех не разрешает повторную запись." : siteRecommendedAction({ state: site.state, blockerCode: site.blockerCode, candidateStatus: site.adapter.candidateStatus, adapterReviewState: site.adapter.reviewState, accountState: site.account.state })}</span></DetailRow>
              <DetailRow label="Адаптер"><span>{adapterLabel(site)}</span></DetailRow>
              <DetailRow label="Текущая версия адаптера"><span>{site.adapter.adapterVersionId ?? "Не указана"}; номер версии: {site.adapter.version ?? "не указан"}</span></DetailRow>
              <DetailRow label="Аккаунт"><span>{ACCOUNT_LABELS[site.account.state]}</span></DetailRow>
              <DetailRow label="Маршрут аккаунта"><span>{siteAccountRouteLabel(site.account.route)}</span></DetailRow>
              <DetailRow label="Потрачено"><span>{usd(site.cost.actualUsd)}</span></DetailRow>
              <DetailRow label="Осталось по оценке"><span>{usd(site.cost.estimatedRemainingUsd)}</span></DetailRow>
              <div className="rounded-xl border border-border p-4">
                <div className="flex items-center gap-2 font-medium">{site.evidence.publicUrl ? <CheckCircle2 className="size-4 text-emerald-400" /> : <AlertTriangle className="size-4 text-muted-foreground" />}Подтверждение результата</div>
                <p className="mt-2 text-sm text-muted-foreground">Подтверждённых попыток в истории: {site.evidence.count}</p>
                {site.evidence.count > 0 ? <SiteEvidenceMetadata evidence={site.evidence} /> : null}
                {site.evidence.publicUrl ? <a className="mt-3 inline-flex items-center gap-2 text-sm text-primary hover:underline" href={site.evidence.publicUrl} target="_blank" rel="noreferrer">Открыть публичный результат <ExternalLink className="size-4" /></a> : <p className="mt-3 text-sm text-muted-foreground">Публичного подтверждения пока нет.</p>}
              </div>
              {candidateNeedsDecision ? (
                <div className="space-y-3 rounded-xl border border-amber-500/20 bg-amber-500/5 p-4">
                  <div className="font-medium text-amber-200">Проверка AI-сценария</div>
                  <p className="text-sm text-muted-foreground">Одобрение разрешит проекту подготовить одноразовый bounded canary. Само по себе оно не запускает регистрацию или размещение.</p>
                  {canDecide ? (
                    <>
                      <Input value={reason} maxLength={500} onChange={(event) => setReason(event.target.value)} placeholder="Короткая причина решения" />
                      <div className="flex gap-2">
                        <Button disabled={pending || reason.trim().length < 3} onClick={() => void onCandidateDecision(site.adapter.candidateId!, "approve", reason.trim())}>Одобрить сценарий</Button>
                        <Button variant="outline" disabled={pending || reason.trim().length < 3} onClick={() => void onCandidateDecision(site.adapter.candidateId!, "reject", reason.trim())}>Отклонить</Button>
                      </div>
                    </>
                  ) : <p className="text-sm text-muted-foreground">Решение может принять оператор или администратор.</p>}
                </div>
              ) : null}
              {adapterNeedsDecision ? (
                <div className="space-y-3 rounded-xl border border-emerald-500/20 bg-emerald-500/5 p-4">
                  <div className="font-medium text-emerald-200">Проверка готового адаптера</div>
                  <p className="text-sm text-muted-foreground">Размещение уже подтверждено публично. Одобрение сделает эту неизменяемую версию основным KNOWN-маршрутом для следующих запусков без нового AI-планирования.</p>
                  {canDecide ? (
                    <>
                      <Input value={reason} maxLength={1000} onChange={(event) => setReason(event.target.value)} placeholder="Короткая причина решения" />
                      <div className="flex gap-2">
                        <Button disabled={pending || reason.trim().length < 3} onClick={() => void onAdapterDecision(site.adapter.adapterVersionId!, "approve", reason.trim())}>Одобрить адаптер</Button>
                        <Button variant="outline" disabled={pending || reason.trim().length < 3} onClick={() => void onAdapterDecision(site.adapter.adapterVersionId!, "reject", reason.trim())}>Отклонить</Button>
                      </div>
                    </>
                  ) : <p className="text-sm text-muted-foreground">Решение может принять оператор или администратор.</p>}
                </div>
              ) : null}
              {candidateCanBeAssigned ? (
                <div className="space-y-3 rounded-xl border border-sky-500/20 bg-sky-500/5 p-4">
                  <div className="font-medium text-sky-200">Следующий шаг — проект</div>
                  <p className="text-sm text-muted-foreground">Выберите проект. Система сама привяжет текущий target URL, аккаунтный маршрут, точный SHA и безопасные лимиты, затем сразу передаст один запуск VeriFlow.</p>
                  {canDecide ? projects.length ? (
                    <>
                      <select value={projectId} onChange={(event) => setProjectId(event.target.value)} className="h-9 w-full rounded-[10px] border border-input bg-background px-3 text-sm">
                        <option value="">Выберите проект</option>
                        {projects.map((project) => <option key={project.id} value={project.id}>{project.number}</option>)}
                      </select>
                      <label className="flex items-start gap-2 rounded-lg border border-border p-3 text-sm">
                        <input className="mt-0.5 size-4" type="checkbox" checked={allowCaptcha} onChange={(event) => setAllowCaptcha(event.target.checked)} />
                        <span><span className="font-medium">Разрешить CAPTCHA</span><span className="mt-1 block text-muted-foreground">Провайдер будет вызван только если CAPTCHA действительно появится, максимум два раза в рамках одного запуска.</span></span>
                      </label>
                      <Button disabled={pending || !projectId} onClick={() => void onAuthorize(projectId, site.siteId, site.adapter.candidateId!, allowCaptcha ? 2 : 0)}>Запустить через VeriFlow</Button>
                    </>
                  ) : <p className="text-sm text-muted-foreground">Нет проекта, готового принять площадку. Создайте прямой проект.</p> : <p className="text-sm text-muted-foreground">Привязку может выполнить оператор или администратор.</p>}
                </div>
              ) : null}
              {site.handoff?.state === "AVAILABLE" ? (
                <div className="space-y-3 rounded-xl border border-amber-500/20 bg-amber-500/5 p-4">
                  <div className="font-medium text-amber-200">Помощь оператора в отдельном браузере</div>
                  <p className="text-sm text-muted-foreground">Откроется чистое отдельное окно. Cookies, credentials и сессия worker не передаются. После ручного размещения система сама анонимно проверит публичную ссылку. Такой результат будет отмечен HUMAN_ASSISTED и не войдёт в 20 автономных размещений.</p>
                  {canDecide ? <>
                    <Input value={handoffReason} maxLength={240} onChange={(event) => setHandoffReason(event.target.value)} placeholder="Почему требуется помощь оператора" />
                    <Button variant="outline" disabled={pending || handoffReason.trim().length < 3} onClick={() => void openHandoff()}><ExternalLink />Открыть отдельный браузер</Button>
                  </> : <p className="text-sm text-muted-foreground">Передачу может начать оператор или администратор.</p>}
                </div>
              ) : null}
              {site.handoff?.state === "ACTIVE" ? (
                <div className="space-y-3 rounded-xl border border-sky-500/20 bg-sky-500/5 p-4">
                  <div className="font-medium text-sky-200">Оператор работает с площадкой</div>
                  <p className="text-sm text-muted-foreground">После сохранения результата вставьте публичную ссылку. VeriFlow не повторит размещение — будет выполнена только свежая анонимная проверка.</p>
                  {site.handoff.expiresAt ? <p className="text-xs text-muted-foreground">Блокировка действует до {new Date(site.handoff.expiresAt).toLocaleString("ru-RU")}.</p> : null}
                  <Input value={publicUrl} maxLength={2048} onChange={(event) => setPublicUrl(event.target.value)} placeholder={`https://${site.domain}/public-result`} />
                  <Input value={handoffReason} maxLength={240} onChange={(event) => setHandoffReason(event.target.value)} placeholder="Короткое описание результата" />
                  <div className="flex flex-wrap gap-2">
                    <Button disabled={pending || !publicUrl.trim() || handoffReason.trim().length < 3} onClick={() => void onHandoffComplete(site.handoff!.runId, publicUrl.trim(), handoffReason.trim()).catch(() => undefined)}>Проверить публичный результат</Button>
                    <Button variant="outline" disabled={pending || handoffReason.trim().length < 3} onClick={() => void onHandoffCancel(site.handoff!.runId, handoffReason.trim()).catch(() => undefined)}>Отменить</Button>
                  </div>
                </div>
              ) : null}
              {site.handoff?.state === "VERIFYING" ? <div className="rounded-xl border border-sky-500/20 bg-sky-500/5 p-4"><div className="font-medium text-sky-200">Проверяем публичный результат</div><p className="mt-2 text-sm text-muted-foreground">Worker выполняет свежую анонимную проверку. Новая placement mutation не создаётся.</p></div> : null}
              {(site.readiness?.needsAttention || ["NEEDS_ATTENTION", "BLOCKED"].includes(site.state)) ? <Button asChild variant="outline"><Link href="/platform-runs">Открыть техническую диагностику</Link></Button> : null}
            </div>
            <SheetFooter><Button asChild><Link href="/projects">Перейти к проектам</Link></Button></SheetFooter>
          </>
        ) : null}
      </SheetContent>
    </Sheet>
  );
}

function DetailRow({ label, children }: { label: string; children: React.ReactNode }) {
  return <div className="grid gap-1 border-b border-border pb-4"><span className="text-xs uppercase tracking-wide text-muted-foreground">{label}</span><div className="text-sm">{children}</div></div>;
}
