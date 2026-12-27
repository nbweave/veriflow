"use client";

import { AlertCircle, Download, LoaderCircle, RefreshCcw } from "lucide-react";
import { PageContainer } from "../../components/PageContainer";
import { PageHeader } from "../../components/PageHeader";
import { Alert, AlertDescription, AlertTitle } from "../../components/ui/alert";
import { Button } from "../../components/ui/button";
import { ProjectCreateForm } from "./project-screen/ProjectCreateForm";
import { ProjectReadError } from "./project-screen/ProjectReadFeedback";
import { ProjectTable } from "./project-screen/ProjectTable";
import { ProjectBatchPreview, ProjectImportForm } from "./project-screen/ProjectTools";
import { useProjectsScreen } from "./project-screen/use-projects-screen";

export default function ProjectsPage() {
  const screen = useProjectsScreen();
  return <PageContainer width="standard">
    <PageHeader title="Проекты" subtitle="ТЗ проекта, очередь задач и отчёт по результатам" actions={<>
      <Button variant="outline" onClick={screen.downloadTemplate} disabled={screen.templateBusy}><Download aria-hidden="true" />Шаблон XLSX</Button>
      <Button variant="outline" onClick={() => screen.load()} disabled={screen.loading || screen.refreshing}>
        {screen.refreshing ? <LoaderCircle className="animate-spin" aria-hidden="true" /> : <RefreshCcw aria-hidden="true" />}
        {screen.refreshing ? "Обновление…" : "Обновить"}
      </Button>
    </>} />
    {screen.error ? <Alert variant="destructive" className="mb-4"><AlertCircle aria-hidden="true" /><AlertTitle>Действие не выполнено</AlertTitle><AlertDescription>{screen.error}</AlertDescription></Alert> : null}
    <ProjectReadError error={screen.reads.user.error ? `Не удалось проверить права доступа: ${screen.reads.user.error}` : ""} retained={false} />
    {screen.currentUser?.role === "viewer" ? <Alert className="mb-4"><AlertTitle>Режим просмотра</AlertTitle><AlertDescription>Создание, импорт, запуск и изменение проектов недоступны для роли viewer.</AlertDescription></Alert> : null}
    <div className="grid grid-cols-1 items-stretch gap-4 lg:grid-cols-2 lg:gap-5">
      <ProjectCreateForm canManage={screen.canManage} busy={screen.createBusy} onCreate={screen.create} />
      <ProjectImportForm canManage={screen.canManage} busy={screen.importBusy} error={screen.importError} message={screen.importMessage} onImport={screen.importBrief} />
      <ProjectBatchPreview canManage={screen.canManage} busy={screen.batchBusy} message={screen.batchMessage} onPreview={screen.previewBatch} />
      <ProjectTable screen={screen} />
    </div>
  </PageContainer>;
}
