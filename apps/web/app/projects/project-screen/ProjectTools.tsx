"use client";

import { type FormEvent, useRef, useState } from "react";
import { AlertCircle, ListChecks, LoaderCircle, Upload } from "lucide-react";
import { Alert, AlertDescription } from "../../../components/ui/alert";
import { Button } from "../../../components/ui/button";
import { controlClass, fieldClass, labelClass } from "./form-styles";

export function ProjectImportForm(props: {
  canManage: boolean;
  busy: boolean;
  error: string;
  message: string;
  onImport: (file: File) => Promise<boolean>;
}) {
  const [validationError, setValidationError] = useState("");
  const submitting = useRef(false);
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!props.canManage || props.busy || submitting.current) return;
    const form = event.currentTarget;
    const file = new FormData(form).get("file");
    setValidationError("");
    if (!(file instanceof File) || !file.size) { setValidationError("Нужен XLSX-файл"); return; }
    submitting.current = true;
    try { if (await props.onImport(file) && form.isConnected) form.reset(); }
    finally { submitting.current = false; }
  }
  return <form className="flex min-w-0 flex-col rounded-2xl border border-border bg-card text-card-foreground" aria-label="Импорт проекта из XLSX" onSubmit={submit}>
    <fieldset disabled={!props.canManage || props.busy} className="contents">
      <div className="border-b border-border px-5 py-4"><h2 className="text-base font-medium tracking-tight">Загрузить ТЗ из XLSX</h2><p className="mt-1 text-sm leading-5 text-muted-foreground">Для готовой таблицы от менеджера или клиента.</p></div>
      <div className="grid flex-1 content-start gap-4 px-5 py-5">
        <label className={fieldClass}><span className={labelClass}>Файл XLSX</span>
          <input required name="file" type="file" accept=".xlsx" className={`${controlClass} cursor-pointer p-1.5 file:mr-3 file:rounded-md file:border-0 file:bg-secondary file:px-3 file:py-1.5 file:text-xs file:font-medium file:text-foreground hover:file:bg-accent`} />
        </label>
        <div className="rounded-xl border border-border bg-background px-4 py-3 text-xs leading-5 text-muted-foreground">Ожидаемые колонки: URL, Анкор, Кол-во. Стоп-лист начинается после строки «СТОП лист».</div>
        {validationError || props.error ? <Alert variant="destructive"><AlertCircle aria-hidden="true" /><AlertDescription>{validationError || props.error}</AlertDescription></Alert> : null}
        {props.message ? <Alert variant="success"><AlertDescription>{props.message}</AlertDescription></Alert> : null}
      </div>
      <div className="mt-auto flex justify-end border-t border-border px-5 py-4"><Button className="w-full sm:w-auto" type="submit" disabled={props.busy || !props.canManage}>
        {props.busy ? <LoaderCircle className="animate-spin" aria-hidden="true" /> : <Upload aria-hidden="true" />}{props.busy ? "Загрузка…" : "Загрузить ТЗ"}
      </Button></div>
    </fieldset>
  </form>;
}

export function ProjectBatchPreview(props: { canManage: boolean; busy: boolean; message: string; onPreview: () => void }) {
  return <details className="group min-w-0 rounded-2xl border border-border bg-card lg:col-span-2">
    <summary className="flex min-h-16 cursor-pointer list-none flex-col justify-center gap-1 px-5 py-3 marker:hidden sm:flex-row sm:items-center sm:justify-between">
      <span className="text-sm font-medium text-foreground">Массовый запуск подготовленных проектов</span>
      <span className="flex items-center gap-3 text-xs text-muted-foreground">Не используется для обычной работы с одним проектом<span className="text-base transition-transform group-open:rotate-180" aria-hidden="true">⌄</span></span>
    </summary>
    <div className="grid gap-3 border-t border-border px-5 py-4">
      <div className="flex flex-wrap gap-2"><Button variant="outline" type="button" disabled={props.busy || !props.canManage} onClick={props.onPreview}><ListChecks aria-hidden="true" />Проверить волну</Button></div>
      <p className="text-xs leading-5 text-muted-foreground">LIVE-волна заблокирована до отдельного безопасного контракта и формального GO. Здесь доступна только read-only проверка.</p>
      {props.message ? <p className="text-xs leading-5 text-muted-foreground">{props.message}</p> : null}
    </div>
  </details>;
}
