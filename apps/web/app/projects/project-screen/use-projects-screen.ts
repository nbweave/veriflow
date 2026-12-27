"use client";

import { useCallback, useState, useSyncExternalStore } from "react";
import { apiFetch, apiUpload } from "../../../lib/api";
import { canManageProjects } from "../project-lifecycle";
import { createProjectCommands } from "./project-commands";
import { downloadProjectFile } from "./project-downloads";
import { useProjectReads } from "./use-project-reads";
import type { Project } from "./types";

export function useProjectsScreen() {
  const { owner, snapshot: reads } = useProjectReads();
  const [commands] = useState(() => createProjectCommands(owner, { api: apiFetch, upload: apiUpload, download: downloadProjectFile }));
  const feedback = useSyncExternalStore(commands.subscribe, commands.getSnapshot, commands.getServerSnapshot);
  const currentUser = reads.user.error ? null : reads.user.data ?? null;
  const canManage = canManageProjects(currentUser?.role);
  const actionBusy = feedback.busy.action ?? (reads.previewProjectId && reads.previews[reads.previewProjectId]?.pending ? `${reads.previewProjectId}:start-preview` : null);

  const loadQualificationPreview = useCallback(async (project: Project) => {
    await owner.loadQualificationPreview(project.id);
  }, [owner]);
  const openDraftEditor = useCallback(async (project: Project) => {
    const user = owner.getSnapshot().user;
    if (!user.error && canManageProjects(user.data?.role)) await owner.openDraft(project.id);
  }, [owner]);

  return {
    ...feedback, reads, projects: reads.projects.data ?? [], currentUser, canManage, actionBusy,
    editBusy: Boolean(feedback.busy.edit), createBusy: Boolean(feedback.busy.create), importBusy: Boolean(feedback.busy.import),
    batchBusy: Boolean(feedback.busy.batch), templateBusy: Boolean(feedback.busy.template),
    expandedProjectId: reads.expandedProjectId, editingProjectId: reads.editingProjectId, startPreviewProjectId: reads.previewProjectId,
    loading: reads.projects.data === undefined && !reads.projects.error, refreshing: reads.refreshing,
    load: owner.load, loadProjectDetail: owner.loadProjectDetail, toggleProjectDetail: owner.toggleProjectDetail,
    closePreview: owner.closePreview, closeDraft: owner.closeDraft, retryDraft: owner.openDraft, openDraftEditor, loadQualificationPreview,
    create: commands.create, saveDraft: commands.saveDraft, runLifecycleAction: commands.runLifecycleAction,
    startCanary: commands.startCanary, startDomainJourney: commands.startDomainJourney, onBatchStarted: commands.onBatchStarted,
    previewBatch: commands.previewBatch, report: commands.report, downloadTemplate: commands.downloadTemplate, importBrief: commands.importBrief,
  };
}

export type ProjectsScreen = ReturnType<typeof useProjectsScreen>;
