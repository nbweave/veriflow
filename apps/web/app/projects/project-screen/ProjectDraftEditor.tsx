"use client";

import { type FormEvent, useRef, useState } from "react";
import { AlertCircle, LoaderCircle, Plus } from "lucide-react";
import { Alert, AlertDescription } from "../../../components/ui/alert";
import { Button } from "../../../components/ui/button";
import { controlClass, fieldClass, labelClass, textareaClass } from "./form-styles";
import { editProjectDraft, editProjectPayload } from "./project-form-model";
import type { Project, ProjectDefinitionPayload, ProjectDetail, ProjectLinkFormat } from "./types";

export function ProjectDraftEditor(props: {
  project: ProjectDetail;
  saving: boolean;
  readOnly?: boolean;
  onCancel: () => void;
  onSave: (payload: ProjectDefinitionPayload) => Promise<boolean>;
}) {
  const [source] = useState(props.project);
  const [form, setForm] = useState(() => editProjectDraft(source));
  const [error, setError] = useState("");
  const submitting = useRef(false);

  function updateTargetLink(index: number, patch: Partial<(typeof form.targetLinks)[number]>) {
    setForm((current) => ({ ...current, targetLinks: current.targetLinks.map((link, targetIndex) => targetIndex === index ? { ...link, ...patch } : link) }));
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (props.saving || props.readOnly || submitting.current) return;
    setError("");
    let payload: ProjectDefinitionPayload;
    try { payload = editProjectPayload(form, source); }
    catch (error) { setError(error instanceof Error ? error.message : "Проверьте параметры черновика."); return; }
    if (!event.currentTarget.reportValidity()) return;
    submitting.current = true;
    try { await props.onSave(payload); }
    finally { submitting.current = false; }
  }

  return <form className="grid gap-4 px-4 py-4 sm:px-5" aria-label={`Редактирование проекта ${source.number}`} onSubmit={submit}>
    <div className="flex flex-wrap items-start justify-between gap-3">
      <div>
        <h3 className="text-sm font-medium">Черновик проекта</h3>
        <p className="mt-1 text-xs leading-5 text-muted-foreground">Параметры можно менять до первой подготовки или запуска. После этого создайте новый проект.</p>
      </div>
      <Button variant="outline" size="sm" type="button" disabled={props.saving} onClick={props.onCancel}>Закрыть</Button>
    </div>
    {error ? <Alert variant="destructive"><AlertCircle aria-hidden="true" /><AlertDescription>{error}</AlertDescription></Alert> : null}
    <fieldset disabled={props.saving || props.readOnly} className="contents">
      <div className="grid gap-4 rounded-xl border border-border bg-background px-4 py-4 lg:grid-cols-4">
        <label className={`${fieldClass} lg:col-span-2`}>
          <span className={labelClass}>Номер проекта</span>
          <input required value={form.number} onChange={(event) => setForm({ ...form, number: event.target.value })} className={controlClass} />
        </label>
        <label className={fieldClass}>
          <span className={labelClass}>Ссылок нужно</span>
          <input required type="number" min={1} value={form.requiredLinks} onChange={(event) => setForm({ ...form, requiredLinks: event.target.value })} className={controlClass} />
        </label>
        <label className={fieldClass}>
          <span className={labelClass}>Максимальный бюджет, USD</span>
          <input required type="number" min="0.26" max="100" step="0.01" value={form.maxBudgetUsd} onChange={(event) => setForm({ ...form, maxBudgetUsd: event.target.value })} className={controlClass} />
        </label>
        <label className={`${fieldClass} lg:col-span-2`}>
          <span className={labelClass}>Способ размещения</span>
          <select value={form.placementWorkflow} onChange={(event) => setForm({ ...form, placementWorkflow: event.target.value as Project["placementWorkflow"] })} className={controlClass}>
            <option value="direct">Прямое размещение VeriFlow</option><option value="forum_approval">Крауд: поиск веток и согласование</option>
          </select>
        </label>
        <label className={`${fieldClass} lg:col-span-2`}>
          <span className={labelClass}>Политика качества ссылок</span>
          <select value={form.placementPolicy} onChange={(event) => setForm({ ...form, placementPolicy: event.target.value as Project["placementPolicy"] })} className={controlClass}>
            <option value="allow_placement_only">Все подтверждённые публичные ссылки</option><option value="strict_only">Только dofollow и indexable</option>
          </select>
        </label>
      </div>
      <div className="grid gap-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="text-xs font-medium">Целевые материалы</p>
          <Button variant="outline" size="sm" type="button" disabled={props.saving} onClick={() => setForm((current) => ({ ...current, targetLinks: [...current.targetLinks, { url: "", anchor: "", description: "", linkFormat: "plain_url" }] }))}><Plus aria-hidden="true" />Добавить ссылку</Button>
        </div>
        {form.targetLinks.map((targetLink, index) => <div key={index} className="grid gap-3 rounded-xl border border-border bg-background px-4 py-4 lg:grid-cols-4">
          <label className={`${fieldClass} lg:col-span-3`}>
            <span className={labelClass}>Целевой URL {index + 1}</span>
            <input required type="url" value={targetLink.url} onChange={(event) => updateTargetLink(index, { url: event.target.value })} className={controlClass} />
          </label>
          <label className={fieldClass}>
            <span className={labelClass}>Формат ссылки</span>
            <select value={targetLink.linkFormat} onChange={(event) => updateTargetLink(index, { linkFormat: event.target.value as ProjectLinkFormat })} className={controlClass}>
              <option value="plain_url">Обычный URL</option><option value="anchor_html">Анкор</option><option value="anchor_markdown">Markdown</option><option value="anchor_bbcode">BBCode</option>
            </select>
          </label>
          <label className={`${fieldClass} lg:col-span-2`}>
            <span className={labelClass}>Анкор</span>
            <input value={targetLink.anchor} onChange={(event) => updateTargetLink(index, { anchor: event.target.value })} className={controlClass} />
          </label>
          <label className={`${fieldClass} lg:col-span-2`}>
            <span className={labelClass}>Текст или описание</span>
            <textarea value={targetLink.description} onChange={(event) => updateTargetLink(index, { description: event.target.value })} className={`${textareaClass} min-h-20`} />
          </label>
          {form.targetLinks.length > 1 ? <div className="flex justify-end lg:col-span-4"><Button variant="outline" size="sm" type="button" disabled={props.saving} onClick={() => setForm((current) => ({ ...current, targetLinks: current.targetLinks.filter((_, targetIndex) => targetIndex !== index) }))}>Удалить ссылку</Button></div> : null}
        </div>)}
      </div>
      <label className={fieldClass}>
        <span className={labelClass}>Стоп-лист проекта</span>
        <textarea value={form.stopList} onChange={(event) => setForm({ ...form, stopList: event.target.value })} placeholder="По одному домену или URL в строке" className={`${textareaClass} min-h-24`} />
        <span className="text-xs leading-5 text-muted-foreground">Эти домены будут исключены из qualification preview и будущего запуска.</span>
      </label>
      <div className="flex justify-end gap-2 border-t border-border pt-4">
        <Button variant="outline" type="button" disabled={props.saving} onClick={props.onCancel}>Отмена</Button>
        <Button type="submit" disabled={props.saving || props.readOnly || form.targetLinks.length === 0}>
          {props.saving ? <LoaderCircle className="animate-spin" aria-hidden="true" /> : null}{props.saving ? "Сохранение…" : "Сохранить черновик"}
        </Button>
      </div>
    </fieldset>
  </form>;
}
