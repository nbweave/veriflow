import { journeyErrorMessage } from "../DomainJourneyPanel";
import { buildProjectCanaryEnvelope, canManageProjects, type ProjectLifecycleAction } from "../project-lifecycle";
import type { ProjectCreatePayload } from "./project-form-model";
import type { ProjectsReadOwner, ReadTransport } from "./project-reads";
import type { Project, ProjectBatchStartResponse, ProjectDefinitionPayload, ReportResponse } from "./types";

interface CommandState {
  busy: Record<string, string>;
  error: string;
  importError: string;
  importMessage: string;
  reportMessage: string;
  batchMessage: string;
}

interface CommandTransport {
  api: ReadTransport;
  upload: <T>(path: string, body: FormData) => Promise<T>;
  download: (path: string, filename: string, failure: string, current: () => boolean) => Promise<void>;
}

/** Explicit user commands, with synchronous per-operation locks. Never queue,
 * abort, retry or replay a mutation: a lost response may already have committed. */
export function createProjectCommands(reads: ProjectsReadOwner, transport: CommandTransport) {
  const initial: CommandState = { busy: {}, error: "", importError: "", importMessage: "", reportMessage: "", batchMessage: "" };
  let state = initial;
  const locks = new Set<string>();
  const listeners = new Set<() => void>();
  function publish(patch: Partial<CommandState>) {
    state = { ...state, ...patch };
    listeners.forEach((listener) => listener());
  }
  function canManage() {
    const user = reads.getSnapshot().user;
    return !user.error && canManageProjects(user.data?.role);
  }
  function previewPending() {
    const snapshot = reads.getSnapshot();
    return Boolean(snapshot.previewProjectId && snapshot.previews[snapshot.previewProjectId]?.pending);
  }

  async function perform(
    key: string,
    label: string,
    work: (current: () => boolean) => Promise<void>,
    failure: string,
    options: { import?: boolean; readOnly?: boolean; message?: (error: unknown) => string } = {},
  ): Promise<boolean> {
    const current = reads.captureLifetime();
    if (!current() || locks.has(key) || !options.readOnly && !canManage()) return false;
    locks.add(key);
    publish({ busy: { ...state.busy, [key]: label }, ...(options.import ? { importError: "", importMessage: "" } : { error: "" }) });
    try {
      await work(current);
      return current();
    } catch (error) {
      const message = options.message ? options.message(error) : error instanceof Error ? error.message : failure;
      if (current()) publish(options.import ? { importError: message } : { error: message });
      return false;
    } finally {
      locks.delete(key);
      const busy = { ...state.busy };
      delete busy[key];
      // Release internal pending state even after unmount; subscribers detach.
      // No success/error UI or follow-up request is published for an old lifetime.
      publish({ busy });
    }
  }

  async function refreshProject(projectId: string) {
    const current = reads.captureLifetime();
    await reads.load(false);
    if (current() && reads.getSnapshot().expandedProjectId === projectId) await reads.loadProjectDetail(projectId);
  }

  function create(payload: ProjectCreatePayload) {
    return perform("create", "create", async (current) => {
      await transport.api("/projects", { method: "POST", body: JSON.stringify(payload) });
      if (current()) await reads.load(false);
    }, "Не удалось создать проект");
  }

  function saveDraft(projectId: string, payload: ProjectDefinitionPayload) {
    const snapshot = reads.getSnapshot();
    if (snapshot.editingProjectId !== projectId || snapshot.draft.data?.updatedAt !== payload.expectedUpdatedAt) return Promise.resolve(false);
    const session = snapshot.draftSession;
    return perform("edit", projectId, async (current) => {
      await transport.api(`/projects/${projectId}`, { method: "PATCH", body: JSON.stringify(payload) });
      if (!current()) return;
      if (reads.getSnapshot().draftSession === session) reads.closeDraft();
      reads.invalidateProject(projectId);
      // History may have been opened while editing. Refill only the still-selected
      // panel after invalidation; never reopen a panel the operator has left.
      await refreshProject(projectId);
    }, "Не удалось сохранить черновик проекта");
  }

  async function runLifecycleAction(project: Project, action: ProjectLifecycleAction) {
    if (!canManage() || locks.has("action") || previewPending()) return;
    if (action === "start" && project.placementWorkflow === "direct") {
      await reads.loadQualificationPreview(project.id);
      return;
    }
    await perform("action", `${project.id}:${action}`, async (current) => {
      await transport.api(`/projects/${project.id}/${action}`, { method: "POST" });
      if (current()) await refreshProject(project.id);
    }, "Не удалось изменить состояние проекта");
  }

  async function startCanary(project: Project) {
    const snapshot = reads.getSnapshot();
    const preview = snapshot.previews[project.id];
    if (snapshot.previewProjectId !== project.id || !preview?.data || preview.pending || preview.error) return;
    const envelope = buildProjectCanaryEnvelope(preview.data);
    if (!envelope) return;
    await perform("action", `${project.id}:start`, async (current) => {
      await transport.api(`/projects/${project.id}/start`, { method: "POST", body: JSON.stringify(envelope) });
      if (!current()) return;
      reads.closePreview();
      await refreshProject(project.id);
    }, "Не удалось запустить bounded canary");
  }

  async function onBatchStarted(projectId: string) {
    const current = reads.captureLifetime();
    if (!current()) return;
    // A late child completion must not steal another selected project's panel.
    if (reads.getSnapshot().previewProjectId === projectId) {
      reads.closePreview();
      reads.setExpandedProjectId(projectId);
    }
    await refreshProject(projectId);
  }

  async function startDomainJourney(project: Project, domain: string) {
    if (previewPending()) return;
    await perform("action", `${project.id}:start`, async (current) => {
      await transport.api(`/projects/${project.id}/start`, { method: "POST", body: JSON.stringify({ journeyDomain: domain.trim().toLowerCase() }) });
      if (current()) await onBatchStarted(project.id);
    }, "Не удалось подтвердить результат", { message: (error) => journeyErrorMessage(error instanceof Error ? error.message : null) });
  }

  async function previewBatch() {
    await perform("batch", "batch", async (current) => {
      publish({ batchMessage: "" });
      const result = await transport.api<ProjectBatchStartResponse>("/projects/batch/start", { method: "POST", body: JSON.stringify({ limit: 20, waveSize: 20, dryRun: true }) });
      if (current()) publish({ batchMessage: `Проверка: выбрано ${result.selectedCount}/${result.candidateCount}; готово ${result.started.length}; пропущено ${result.skipped.length}; ошибок ${result.failed.length}; осталось ${result.remainingCandidateCount}` });
    }, "Не удалось выполнить batch запуск");
  }

  async function report(project: Project) {
    await perform(`report:${project.id}`, project.id, async (current) => {
      publish({ reportMessage: "" });
      const created = await transport.api<ReportResponse>(`/projects/${project.id}/reports`, { method: "POST" });
      if (!current()) return;
      await transport.download(`/api/reports/${created.id}/download`, `project-${project.number}.xlsx`, "Не удалось скачать XLSX", current);
      if (current()) publish({ reportMessage: `Отчёт XLSX сформирован: ${project.number}` });
    }, "Не удалось сформировать XLSX");
  }

  async function downloadTemplate() {
    await perform("template", "template", (current) => transport.download("/api/projects/import-brief/template", "project-brief-template.xlsx", "Не удалось скачать шаблон", current), "Не удалось скачать шаблон", { readOnly: true });
  }

  function importBrief(file: File) {
    return perform("import", "import", async (current) => {
      const payload = new FormData(); payload.append("file", file);
      const result = await transport.upload<{ project: { number: string }; rows: number; requiredLinks: number; stopList: number }>("/projects/import-brief", payload);
      if (!current()) return;
      publish({ importMessage: `Импортировано строк: ${result.rows}; проект: ${result.project.number}; ссылок: ${result.requiredLinks}; стоп-лист: ${result.stopList}` });
      await reads.load(false);
    }, "Импорт не удался", { import: true });
  }

  return {
    getSnapshot: () => state,
    getServerSnapshot: () => initial,
    subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    create, saveDraft, runLifecycleAction, startCanary, startDomainJourney,
    onBatchStarted, previewBatch, report, downloadTemplate, importBrief,
  };
}
