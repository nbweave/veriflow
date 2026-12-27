"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { apiFetch, getToken } from "../../../lib/api";
import { discoveryEnqueueNotice, discoveryRunActions, discoveryRunAhrefsLimit } from "../discovery-view-model";
import { errorMessage, runOperationMessage } from "./display";
import { createOperationSlot } from "./operation-lifecycle";
import { buildCreateRunPayload, buildManualAhrefsPayload, DEFAULT_RUN_FORM, type RunForm } from "./run-form";
import type { DiscoveryData } from "./use-discovery-data";
import type { DiscoveryRun, Notice } from "./types";

const API_URL = process.env.NEXT_PUBLIC_API_URL ?? "/api";
export type RunOperation = "start" | "repeat" | "cancel" | "retry-failed";

export function useRunActions(data: DiscoveryData, canManage: boolean, setMessage: Notice, setModalError: Notice) {
  const { selectedRun, selectedCandidates, selectRun, loadRuns, loadProjects, loadExclusions, loadCandidates, selectedRunIdRef } = data;
  const runActions = selectedRun ? discoveryRunActions(selectedRun, selectedCandidates) : null;
  const [mutationAction, setMutationAction] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [createSheetOpen, setCreateSheetOpen] = useState(false);
  const [form, setFormState] = useState({ ...DEFAULT_RUN_FORM });
  const formRef = useRef(form);
  const [createError, setCreateError] = useState("");
  const [ahrefsDialogOpen, setAhrefsDialogOpenState] = useState(false);
  const [ahrefsLimit, setAhrefsLimit] = useState(0);
  const [ahrefsForceRefresh, setAhrefsForceRefresh] = useState(false);
  const [ahrefsError, setAhrefsError] = useState("");
  const [ahrefsRunName, setAhrefsRunName] = useState("");
  const ahrefsTargetRef = useRef<string | null>(null);
  const createSessionRef = useRef(0);
  const ahrefsSessionRef = useRef(0);
  const [exporting, setExporting] = useState<"csv" | "xlsx" | null>(null);
  const [exportFailure, setExportFailure] = useState<{ runId: string; message: string } | null>(null);
  const exportError = exportFailure && exportFailure.runId === selectedRun?.id ? exportFailure.message : "";
  const createRunTriggerRef = useRef<HTMLButtonElement>(null);
  const [operations] = useState(() => ({ mutation: createOperationSlot(), refresh: createOperationSlot(), export: createOperationSlot() }));
  const busyAction = mutationAction ?? (refreshing ? "refresh" : null);

  useEffect(() => {
    Object.values(operations).forEach((slot) => slot.activate());
    return () => { Object.values(operations).forEach((slot) => slot.dispose()); };
  }, [operations]);

  const setForm = useCallback((update: RunForm | ((current: RunForm) => RunForm)) => {
    if (!operations.mutation.isActive()) return;
    const next = typeof update === "function" ? update(formRef.current) : update;
    formRef.current = next;
    setFormState(next);
  }, [operations]);

  const setCreateSheetVisibility = useCallback((open: boolean) => {
    if (!operations.mutation.isActive()) return;
    createSessionRef.current += 1;
    setCreateSheetOpen(open);
    if (open) setCreateError("");
    if (!open) window.requestAnimationFrame(() => createRunTriggerRef.current?.focus());
  }, [operations]);

  const setAhrefsDialogOpen = useCallback((open: boolean) => {
    if (!operations.mutation.isActive()) return;
    ahrefsSessionRef.current += 1;
    setAhrefsDialogOpenState(open);
    if (open) setAhrefsError("");
  }, [operations]);

  async function refreshDiscovery() {
    const operation = operations.refresh.begin();
    if (!operation) return;
    setRefreshing(true);
    setMessage("");
    try {
      await Promise.all([loadRuns(), loadProjects(true), loadExclusions(), loadCandidates(selectedRunIdRef.current)]);
    } finally {
      if (operation.current()) setRefreshing(false);
      operation.finish();
    }
  }

  async function createRun(startImmediately: boolean) {
    if (!canManage) return;
    const operation = operations.mutation.begin();
    if (!operation) return;
    const session = createSessionRef.current;
    const submittedForm = formRef.current;
    const originalSelection = selectedRunIdRef.current;
    setMutationAction("create");
    setCreateError("");
    setMessage("");
    try {
      const run = await apiFetch<DiscoveryRun>("/discovery/runs", { method: "POST", body: JSON.stringify(buildCreateRunPayload(submittedForm, startImmediately)) });
      if (!operation.current()) return;
      if (selectedRunIdRef.current === originalSelection) selectRun(run.id, "candidates");
      setMessage(startImmediately ? discoveryEnqueueNotice(run, "create") : `Черновик «${run.name}» сохранён.`);
      // A late response must not close/rewrite a reopened or newly edited draft.
      const unchanged = formRef.current === submittedForm;
      if (unchanged) setForm({ ...DEFAULT_RUN_FORM });
      if (unchanged && createSessionRef.current === session) setCreateSheetVisibility(false);
      await loadRuns(true);
      await loadCandidates(run.id, true);
    } catch (error) {
      if (!operation.current()) return;
      const message = errorMessage(error, startImmediately ? "Не удалось запустить анализ" : "Не удалось сохранить черновик");
      if (createSessionRef.current === session && formRef.current === submittedForm) setCreateError(message);
      setMessage(message);
    } finally {
      if (operation.current()) setMutationAction(null);
      operation.finish();
    }
  }

  async function runOperation(action: RunOperation) {
    if (!selectedRun || !canManage) return;
    const operation = operations.mutation.begin();
    if (!operation) return;
    const runId = selectedRun.id;
    setMutationAction(action);
    setMessage("");
    try {
      const result = await apiFetch<DiscoveryRun>(`/discovery/runs/${runId}/${action}`, { method: "POST" });
      if (!operation.current()) return;
      if (action === "repeat" && selectedRunIdRef.current === runId) selectRun(result.id, "candidates");
      setMessage(action === "repeat" ? discoveryEnqueueNotice(result, "repeat") : runOperationMessage(action));
      await loadRuns(true);
      await loadCandidates(action === "repeat" ? result.id : runId, true);
    } catch (error) {
      if (operation.current()) setMessage(errorMessage(error, "Не удалось выполнить действие с запуском"));
    } finally {
      if (operation.current()) setMutationAction(null);
      operation.finish();
    }
  }

  function openAhrefsDialog() {
    if (!selectedRun) return;
    setModalError("");
    ahrefsTargetRef.current = selectedRun.id;
    setAhrefsRunName(selectedRun.name);
    setAhrefsLimit(discoveryRunAhrefsLimit(selectedRun));
    setAhrefsForceRefresh(false);
    setAhrefsDialogOpen(true);
  }

  async function runAhrefs() {
    if (!canManage) return;
    const runId = ahrefsTargetRef.current;
    if (!selectedRun || !runId || runId !== selectedRunIdRef.current || runId !== selectedRun.id) {
      setAhrefsError("Выбранный запуск изменился. Закройте окно и откройте проверку для нужного запуска.");
      return;
    }
    const operation = operations.mutation.begin();
    if (!operation) return;
    const session = ahrefsSessionRef.current;
    setMutationAction("ahrefs");
    setAhrefsError("");
    setMessage("");
    try {
      await apiFetch<DiscoveryRun>(`/discovery/runs/${runId}/ahrefs`, {
        method: "POST", body: JSON.stringify(buildManualAhrefsPayload(ahrefsLimit, ahrefsForceRefresh))
      });
      if (!operation.current()) return;
      if (ahrefsSessionRef.current === session) setAhrefsDialogOpen(false);
      setMessage("Ahrefs-проверка поставлена в очередь. Прогресс обновится автоматически.");
      await loadRuns(true);
      await loadCandidates(runId, true);
    } catch (error) {
      if (!operation.current()) return;
      const message = errorMessage(error, "Не удалось запустить Ahrefs");
      if (ahrefsSessionRef.current === session) setAhrefsError(message);
      setMessage(message);
    } finally {
      if (operation.current()) setMutationAction(null);
      operation.finish();
    }
  }

  async function downloadExport(format: "csv" | "xlsx") {
    if (!selectedRun || !runActions?.export) return;
    const operation = operations.export.begin();
    if (!operation) return;
    const runId = selectedRun.id;
    setExporting(format);
    setExportFailure(null);
    try {
      let blob: Blob;
      if (process.env.NEXT_PUBLIC_VERIFLOW_MOCK_API === "1") {
        blob = new Blob(["domain,status\nwordpress.org,intake_created\n"], { type: "text/csv" });
      } else {
        const token = getToken();
        const response = await fetch(`${API_URL}/discovery/runs/${runId}/export.${format}`, {
          headers: token ? { authorization: `Bearer ${token}` } : undefined, credentials: "include"
        });
        if (!response.ok) throw new Error(`Экспорт завершился ошибкой ${response.status}`);
        blob = await response.blob();
      }
      if (!operation.current()) return;
      const url = window.URL.createObjectURL(blob);
      try {
        const anchor = document.createElement("a");
        anchor.href = url;
        anchor.download = `discovery-${runId}.${format}`;
        anchor.click();
      } finally { window.URL.revokeObjectURL(url); }
    } catch (error) {
      if (operation.current()) setExportFailure({ runId, message: errorMessage(error, "Не удалось подготовить экспорт") });
    } finally {
      if (operation.current()) setExporting(null);
      operation.finish();
    }
  }

  return { runActions, busyAction, refreshing, refreshDiscovery, form, setForm, createError, createSheetOpen, createRunTriggerRef, setCreateSheetVisibility,
    createRun, runOperation, ahrefsDialogOpen, setAhrefsDialogOpen, ahrefsLimit, setAhrefsLimit,
    ahrefsForceRefresh, setAhrefsForceRefresh, ahrefsError, ahrefsRunName, openAhrefsDialog, runAhrefs, exporting, exportError, downloadExport };
}

export type RunActionState = ReturnType<typeof useRunActions>;
