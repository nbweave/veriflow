"use client";

import { type FormEvent, useRef, useState } from "react";
import { AlertCircle, LoaderCircle, Plus } from "lucide-react";
import { Alert, AlertDescription } from "../../../components/ui/alert";
import { Button } from "../../../components/ui/button";
import { controlClass, fieldClass, labelClass, textareaClass } from "./form-styles";
import { changeRequiredLinks, createProjectPayload, newProjectDraft, type ProjectCreatePayload } from "./project-form-model";

export function ProjectCreateForm(props: {
  canManage: boolean;
  busy: boolean;
  onCreate: (payload: ProjectCreatePayload) => Promise<boolean>;
}) {
  const [form, setForm] = useState(newProjectDraft);
  const [budgetTouched, setBudgetTouched] = useState(false);
  const [error, setError] = useState("");
  const submitting = useRef(false);
  const { canManage, busy } = props;

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canManage || busy || submitting.current) return;
    setError("");
    let payload: ProjectCreatePayload;
    try { payload = createProjectPayload(form); }
    catch (error) { setError(error instanceof Error ? error.message : "Проверьте параметры проекта."); return; }
    if (!event.currentTarget.reportValidity()) return;
    submitting.current = true;
    try {
      // The command resolves false on failure/unmount; do not discard the draft.
      if (await props.onCreate(payload)) { setForm(newProjectDraft()); setBudgetTouched(false); }
    } finally { submitting.current = false; }
  }

  return <form className="flex min-w-0 flex-col rounded-2xl border border-border bg-card text-card-foreground" aria-label="Создание проекта" onSubmit={submit}>
    <fieldset disabled={!canManage || busy} className="contents">
      <div className="border-b border-border px-5 py-4">
        <h2 className="text-base font-medium tracking-tight">Создать вручную</h2>
        <p className="mt-1 text-sm leading-5 text-muted-foreground">Заполните основные параметры ТЗ. Ограничения можно раскрыть ниже.</p>
      </div>
      <div className="grid flex-1 content-start gap-4 px-5 py-5">
        {error ? <Alert variant="destructive"><AlertCircle aria-hidden="true" /><AlertDescription>{error}</AlertDescription></Alert> : null}
        <div className="grid gap-4 sm:grid-cols-[minmax(0,1fr)_140px]">
          <label className={fieldClass}>
            <span className={labelClass}>Номер</span>
            <input required value={form.number} onChange={(event) => setForm({ ...form, number: event.target.value })} placeholder="Например, PRJ-001" className={controlClass} />
          </label>
          <label className={fieldClass}>
            <span className={labelClass}>Ссылок нужно</span>
            <input required type="number" min={1} value={form.requiredLinks} onChange={(event) => {
              const value = event.target.value;
              setForm((current) => changeRequiredLinks(current, value, budgetTouched));
            }} className={controlClass} />
          </label>
        </div>
        <label className={fieldClass}>
          <span className={labelClass}>Максимальный бюджет проекта, USD</span>
          <input required type="number" min="0.26" max="100" step="0.01" value={form.maxBudgetUsd} onChange={(event) => {
            setBudgetTouched(true);
            setForm({ ...form, maxBudgetUsd: event.target.value });
          }} className={controlClass} />
          <span className="text-xs leading-5 text-muted-foreground">По умолчанию рассчитан как $0.26 на размещение. Это предел расходов канонического исполнения проекта; один bounded canary не получит больше $0.26.</span>
        </label>
        <label className={fieldClass}>
          <span className={labelClass}>Целевой URL</span>
          <input required type="url" value={form.targetUrl} onChange={(event) => setForm({ ...form, targetUrl: event.target.value })} placeholder="https://example.com/page" className={controlClass} />
        </label>
        <label className={fieldClass}>
          <span className={labelClass}>Анкор</span>
          <input value={form.anchor} onChange={(event) => setForm({ ...form, anchor: event.target.value })} placeholder="Необязательно" className={controlClass} />
        </label>
        <label className={fieldClass}>
          <span className={labelClass}>Описание</span>
          <textarea value={form.description} onChange={(event) => setForm({ ...form, description: event.target.value })} placeholder="Необязательно" className={`${textareaClass} min-h-24`} />
        </label>
        <details className="group min-w-0 rounded-xl border border-border bg-background open:bg-secondary">
          <summary className="flex min-h-11 cursor-pointer list-none items-center justify-between gap-3 px-3 py-2.5 text-sm font-medium text-muted-foreground marker:hidden">
            <span>Ограничения и правила качества</span><span className="text-base transition-transform group-open:rotate-180" aria-hidden="true">⌄</span>
          </summary>
          <div className="grid gap-4 border-t border-border px-3 py-4">
            <label className={fieldClass}>
              <span className={labelClass}>Способ размещения</span>
              <select value={form.placementWorkflow} onChange={(event) => setForm({ ...form, placementWorkflow: event.target.value as typeof form.placementWorkflow })} className={controlClass}>
                <option value="direct">Прямое размещение VeriFlow</option>
                <option value="forum_approval">Крауд: поиск веток и согласование</option>
              </select>
              <span className="text-xs leading-5 text-muted-foreground">Крауд-режим создаёт planning run без Job и без публикации в MVP-A.</span>
            </label>
            <label className={fieldClass}>
              <span className={labelClass}>Политика качества ссылок</span>
              <select value={form.placementPolicy} onChange={(event) => setForm({ ...form, placementPolicy: event.target.value as typeof form.placementPolicy })} className={controlClass}>
                <option value="allow_placement_only">Все подтверждённые публичные ссылки</option>
                <option value="strict_only">Только dofollow и indexable</option>
              </select>
              <span className="text-xs leading-5 text-muted-foreground">Строгий режим учитывает только dofollow и индексируемые ссылки.</span>
            </label>
            <label className={fieldClass}>
              <span className={labelClass}>Стоп-лист</span>
              <textarea value={form.stopList} onChange={(event) => setForm({ ...form, stopList: event.target.value })} placeholder="По одному домену или URL в строке" className={`${textareaClass} min-h-24`} />
            </label>
          </div>
        </details>
      </div>
      <div className="mt-auto flex justify-end border-t border-border px-5 py-4">
        <Button className="w-full sm:w-auto" type="submit" disabled={busy || !canManage}>
          {busy ? <LoaderCircle className="animate-spin" aria-hidden="true" /> : <Plus aria-hidden="true" />}
          {busy ? "Создание…" : "Создать проект"}
        </Button>
      </div>
    </fieldset>
  </form>;
}
