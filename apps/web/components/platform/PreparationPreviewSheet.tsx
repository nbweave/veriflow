"use client";

import { LoaderCircle, Search } from "lucide-react";
import { Button } from "../ui/button";
import { Sheet, SheetContent, SheetDescription, SheetFooter, SheetHeader, SheetTitle } from "../ui/sheet";
import { researchExclusionLabel } from "./site-laboratory-presenter";
import type { PreparationPreview } from "./site-laboratory-model";
import { usd } from "./site-laboratory-display";
export function PreparationPreviewSheet({ preview, pending, onClose, onConfirm }: { preview: PreparationPreview | null; pending: boolean; onClose: () => void; onConfirm: () => void }) {
  const canStart = Boolean(preview?.admitted && preview.selected.length);
  return (
    <Sheet open={Boolean(preview)} onOpenChange={(open) => { if (!open && !pending) onClose(); }}>
      <SheetContent>
        {preview ? (
          <>
            <SheetHeader>
              <SheetTitle>Подготовка площадок</SheetTitle>
              <SheetDescription>До подтверждения система ничего не запрашивает у площадок и не создаёт работу.</SheetDescription>
            </SheetHeader>
            <div className="space-y-5 overflow-y-auto px-5 pb-5">
              <div className="grid grid-cols-2 gap-3">
                <PreviewMetric label="Площадок пройдёт" value={preview.selected.length} />
                <PreviewMetric label="HTTP-запросов ожидается" value={preview.limits.expectedHttpRequests} />
                <PreviewMetric label="Максимум запросов" value={preview.limits.maxHttpRequests} />
                <PreviewMetric label="Максимум AI-вызовов" value={preview.limits.maxAiCalls} />
                <PreviewMetric label="Максимум на AI" value={usd(preview.limits.maxAiUsd)} />
                <PreviewMetric label="Общий верхний бюджет" value={usd(preview.limits.maxBatchUsd)} />
              </div>
              <div>
                <div className="mb-2 text-sm font-medium">Будут исследованы и подготовлены</div>
                <div className="max-h-48 space-y-2 overflow-y-auto rounded-xl border border-border p-3">
                  {preview.selected.map((site) => <div key={site.siteId} className="text-sm">{site.domain}</div>)}
                  {!preview.selected.length ? <p className="text-sm text-muted-foreground">Нет площадок, готовых к подготовке.</p> : null}
                </div>
              </div>
              {preview.excluded.length ? (
                <div>
                  <div className="mb-2 text-sm font-medium text-amber-300">Не войдут в запуск ({preview.excluded.length})</div>
                  <div className="max-h-48 space-y-3 overflow-y-auto rounded-xl border border-amber-500/20 bg-amber-500/5 p-3">
                    {preview.excluded.map((site) => (
                      <div key={site.siteId} className="text-sm"><div className="font-medium">{site.domain ?? "Неизвестная площадка"}</div><div className="mt-1 text-muted-foreground">{researchExclusionLabel(site.reasonCode)}</div></div>
                    ))}
                  </div>
                  <p className="mt-2 text-sm text-muted-foreground">Эти площадки останутся без изменений. Остальные готовые домены можно запустить сейчас.</p>
                </div>
              ) : null}
              <div className="rounded-xl border border-sky-500/20 bg-sky-500/5 p-4 text-sm text-sky-200">Система выполнит только read-only исследование и создаст проверяемый AI-сценарий. Регистрация, вход и размещение здесь не запускаются.</div>
            </div>
            <SheetFooter>
              <Button variant="outline" disabled={pending} onClick={onClose}>Отмена</Button>
              <Button disabled={!canStart || pending} onClick={onConfirm}>{pending ? <LoaderCircle className="animate-spin" /> : <Search />}Начать подготовку</Button>
            </SheetFooter>
          </>
        ) : null}
      </SheetContent>
    </Sheet>
  );
}

function PreviewMetric({ label, value }: { label: string; value: string | number }) {
  return <div className="rounded-xl border border-border bg-muted/20 p-3"><div className="text-xs text-muted-foreground">{label}</div><div className="mt-1 text-lg font-semibold">{value}</div></div>;
}
