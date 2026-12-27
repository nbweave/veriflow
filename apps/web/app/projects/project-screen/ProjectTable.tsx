"use client";

import { Fragment, useCallback, useMemo, useState } from "react";
import { FileSpreadsheet, History, LoaderCircle, Pause, Pencil, Play, RefreshCcw, Square } from "lucide-react";
import { AdminCell, AdminFilterBar, AdminTable, AdminTableWrap, EntityCell, MetaList, UrlValue } from "../../../components/AdminTable";
import { CellText } from "../../../components/CellText";
import { StatusBadge } from "../../../components/StatusBadge";
import { ColumnSearch, ColumnSelect } from "../../../components/TableHeaderControls";
import { Alert, AlertDescription } from "../../../components/ui/alert";
import { Button } from "../../../components/ui/button";
import { Card, CardDescription, CardHeader, CardTitle } from "../../../components/ui/card";
import { Skeleton } from "../../../components/ui/skeleton";
import { formatStatus } from "../../../lib/format";
import { projectLifecycleActionLabel, projectLifecycleActions, type ProjectLifecycleAction } from "../project-lifecycle";
import { ProjectDraftEditor } from "./ProjectDraftEditor";
import { ProjectStartPreview } from "./ProjectStartPreview";
import { ProjectDetailPanel, ProjectReadError } from "./ProjectReadFeedback";
import { projectStatusOptions, visibleProjects } from "./project-view-model";
import type { Project } from "./types";
import type { ProjectsScreen } from "./use-projects-screen";

export function ProjectTable({ screen }: { screen: ProjectsScreen }) {
  const [search, setSearch] = useState("");
  const [statusFilter, setStatusFilter] = useState("all");
  const statusOptions = useMemo(() => projectStatusOptions(screen.projects), [screen.projects]);
  const visible = useMemo(() => visibleProjects(screen.projects, search, statusFilter), [screen.projects, search, statusFilter]);
  return <Card className="min-w-0 overflow-hidden lg:col-span-2">
    <CardHeader className="border-b border-border"><CardTitle>Все проекты</CardTitle><CardDescription>Запустите нужный проект или сформируйте отчёт после завершения задач.</CardDescription></CardHeader>
    {screen.reportMessage ? <Alert variant="success" className="mx-5 mt-4 w-auto"><AlertDescription>{screen.reportMessage}</AlertDescription></Alert> : null}
    <div className="px-5"><ProjectReadError error={screen.reads.projects.error} retained={screen.reads.projects.data !== undefined} /></div>
    {/* Keep the editing session mounted even when list filters or reads change. */}
    <ProjectDraftSection screen={screen} />
    <AdminFilterBar className="table-section-toolbar">
      <ColumnSearch value={search} onChange={setSearch} placeholder="Номер, цель, статус" />
      <ColumnSelect value={statusFilter} onChange={setStatusFilter} label="Статус проектов">
        <option value="all">Все статусы</option>{statusOptions.map((status) => <option key={status} value={status}>{formatStatus(status)}</option>)}
      </ColumnSelect>
    </AdminFilterBar>
    {screen.loading ? <div className="grid gap-2 px-5 py-5" aria-busy="true" aria-label="Загрузка проектов">
      {Array.from({ length: 4 }, (_, index) => <Skeleton className="h-16 w-full" key={index} />)}
    </div> : screen.reads.projects.data === undefined ? <div className="px-5 py-8 text-sm text-muted-foreground">Список проектов недоступен. Повторите обновление.</div>
      : visible.length ? <AdminTableWrap><AdminTable>
        <thead><tr><th className="col-main">Номер</th><th className="col-status">Статус</th><th className="col-wide">Цель</th><th className="col-actions">Действия</th></tr></thead>
        <tbody>{visible.map((project) => <ProjectRow key={project.id} project={project} screen={screen} />)}</tbody>
      </AdminTable></AdminTableWrap> : <div className="px-5 py-12 text-center text-sm text-muted-foreground">{screen.projects.length ? "По выбранным фильтрам проекты не найдены." : "Проектов пока нет."}</div>}
  </Card>;
}

function ProjectDraftSection({ screen }: { screen: ProjectsScreen }) {
  const id = screen.editingProjectId;
  if (!id) return null;
  const draft = screen.reads.draft;
  return <section className="border-b border-border bg-secondary/30" aria-label="Открытый черновик">
    <div className="px-5"><ProjectReadError error={draft.error} retained={Boolean(draft.data)} /></div>
    {draft.data ? <ProjectDraftEditor key={screen.reads.draftSession} project={draft.data} saving={screen.editBusy} readOnly={!screen.canManage} onCancel={screen.closeDraft} onSave={(payload) => screen.saveDraft(id, payload)} />
      : <div className="grid gap-3 px-5 py-5">
        {draft.pending ? <div aria-busy="true" aria-label="Загрузка черновика"><Skeleton className="h-12 w-full" /><Skeleton className="mt-2 h-28 w-full" /></div> : null}
        <div className="flex gap-2">
          {draft.error ? <Button variant="outline" disabled={draft.pending} onClick={() => screen.retryDraft(id)}>Повторить загрузку черновика</Button> : null}
          <Button variant="outline" onClick={screen.closeDraft}>Закрыть</Button>
        </div>
      </div>}
  </section>;
}

function ProjectRow({ project, screen }: { project: Project; screen: ProjectsScreen }) {
  const refreshDetail = useCallback(() => { void screen.loadProjectDetail(project.id); }, [screen.loadProjectDetail, project.id]);
  const onBatchStarted = useCallback(() => screen.onBatchStarted(project.id), [screen.onBatchStarted, project.id]);
  const preview = screen.reads.previews[project.id];
  const reportBusy = Boolean(screen.busy[`report:${project.id}`]);
  return <Fragment>
    <tr>
      <AdminCell label="Проект" priority="primary" className="col-main">
        <EntityCell title={<CellText value={project.number} />} meta={<MetaList items={[
          { label: "Размещено", value: `${project._count?.placements ?? 0}/${project.requiredLinks}` },
          { label: "Бюджет", value: `$${Number(project.maxBudgetUsd).toFixed(2)}` },
          { label: "Качество", value: project.placementPolicy === "allow_placement_only" ? "Подтверждённые публичные" : "Только строгие" },
          { label: "Workflow", value: project.placementWorkflow === "forum_approval" ? "Крауд + approval" : "Прямой" },
          { label: "Ошибки", value: project._count?.errors ?? 0 },
        ]} />} />
      </AdminCell>
      <AdminCell label="Статус" className="col-status"><StatusBadge status={project.status} /></AdminCell>
      <AdminCell label="Цель" priority="primary" className="col-wide"><UrlValue value={project.targetUrl} /></AdminCell>
      <AdminCell label="Действия" priority="actions" className="col-actions cell-actions">
        <div className="flex flex-wrap gap-2">
          {projectLifecycleActions(project.status).map((action) => <Button key={action} variant="outline" size="sm" type="button" disabled={!screen.canManage || screen.actionBusy !== null} title={!screen.canManage ? "Недоступно в режиме просмотра" : undefined} onClick={() => screen.runLifecycleAction(project, action)}>
            {screen.actionBusy === `${project.id}:${action}` || screen.actionBusy === `${project.id}:start-preview` ? <LoaderCircle className="animate-spin" aria-hidden="true" /> : <LifecycleIcon action={action} />}
            {action === "start" && project.placementWorkflow === "direct" ? project.status === "draft" ? "Проверить запуск" : "Проверить новый запуск" : projectLifecycleActionLabel(action, project.status)}
          </Button>)}
          {project.status === "draft" ? <Button variant="outline" size="sm" type="button" disabled={!screen.canManage || screen.actionBusy !== null || screen.editingProjectId !== null} title={!screen.canManage ? "Недоступно в режиме просмотра" : screen.editingProjectId ? "Сначала сохраните или закройте открытый черновик" : undefined} onClick={() => screen.openDraftEditor(project)}>
            {screen.reads.draft.pending && screen.editingProjectId === project.id ? <LoaderCircle className="animate-spin" aria-hidden="true" /> : <Pencil aria-hidden="true" />}Редактировать
          </Button> : null}
          <Button variant="outline" size="sm" type="button" aria-expanded={screen.expandedProjectId === project.id} onClick={() => screen.toggleProjectDetail(project.id)}><History aria-hidden="true" />История</Button>
          <Button variant="outline" size="sm" type="button" disabled={!screen.canManage || reportBusy} title={!screen.canManage ? "Недоступно в режиме просмотра" : undefined} onClick={() => screen.report(project)}>
            {reportBusy ? <LoaderCircle className="animate-spin" aria-hidden="true" /> : <FileSpreadsheet aria-hidden="true" />}XLSX
          </Button>
        </div>
      </AdminCell>
    </tr>
    {screen.startPreviewProjectId === project.id ? <tr className="bg-secondary/30"><td colSpan={4} className="h-auto p-0">
      <div className="px-5"><ProjectReadError error={preview?.error ?? ""} retained={Boolean(preview?.data)} /></div>
      <ProjectStartPreview project={project} preview={preview?.data} loading={preview?.pending ?? false} starting={screen.actionBusy === `${project.id}:start`} canManage={screen.canManage} previewUnavailable={Boolean(preview?.error)}
        onRefresh={() => screen.loadQualificationPreview(project)} onClose={screen.closePreview} onStart={() => screen.startCanary(project)} onStartJourney={(domain) => screen.startDomainJourney(project, domain)} onBatchStarted={onBatchStarted} />
    </td></tr> : null}
    {screen.expandedProjectId === project.id ? <tr className="bg-secondary/30"><td colSpan={4} className="h-auto p-0">
      <ProjectDetailPanel projectNumber={project.number} detail={screen.reads.details[project.id]} onRefresh={refreshDetail} />
    </td></tr> : null}
  </Fragment>;
}

function LifecycleIcon({ action }: { action: ProjectLifecycleAction }) {
  if (action === "pause") return <Pause aria-hidden="true" />;
  if (action === "stop") return <Square aria-hidden="true" />;
  if (action === "resume") return <RefreshCcw aria-hidden="true" />;
  return <Play aria-hidden="true" />;
}
