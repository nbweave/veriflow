"use client";

import { useEffect, useState, useSyncExternalStore } from "react";
import { apiFetch } from "../../../lib/api";
import { createProjectsReadOwner } from "./project-reads";
import { startProjectPolling } from "./project-polling";

export function useProjectReads() {
  const [owner] = useState(() => createProjectsReadOwner(apiFetch));
  const snapshot = useSyncExternalStore(owner.subscribe, owner.getSnapshot, owner.getServerSnapshot);
  useEffect(() => {
    const dispose = owner.activate();
    void owner.load(false);
    return dispose;
  }, [owner]);

  const projectId = snapshot.expandedProjectId;
  const active = Boolean(projectId && snapshot.projects.data?.some((project) => project.id === projectId && ["queued", "running"].includes(project.status)));
  useEffect(() => {
    if (!projectId || !active) return;
    return startProjectPolling(() => Promise.all([owner.load(false), owner.loadProjectDetail(projectId)]));
  }, [owner, projectId, active]);
  return { owner, snapshot };
}
