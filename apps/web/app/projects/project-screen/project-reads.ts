import type { ProjectQualificationPreview } from "../project-lifecycle";
import type { AuthenticatedUser, Project, ProjectDetail } from "./types";

export type ReadTransport = <T>(path: string, options?: RequestInit) => Promise<T>;
export type ReadState<T> = Readonly<{ data?: T; pending: boolean; error: string }>;
export const emptyRead = <T>(): ReadState<T> => ({ pending: false, error: "" });

export interface ProjectsReadSnapshot {
  projects: ReadState<Project[]>;
  user: ReadState<AuthenticatedUser>;
  details: Record<string, ReadState<ProjectDetail>>;
  previews: Record<string, ReadState<ProjectQualificationPreview>>;
  expandedProjectId: string | null;
  previewProjectId: string | null;
  editingProjectId: string | null;
  draft: ReadState<ProjectDetail>;
  draftSession: number;
  refreshing: boolean;
}

/** One page instance owns these reads. Cancellation is also a logical fence:
 * transports that ignore AbortSignal cannot publish or keep a caller pending. */
export function createProjectsReadOwner(transport: ReadTransport) {
  const initial: ProjectsReadSnapshot = {
    projects: emptyRead(), user: emptyRead(), details: {}, previews: {},
    expandedProjectId: null, previewProjectId: null, editingProjectId: null,
    draft: emptyRead(), draftSession: 0, refreshing: false,
  };
  let snapshot = initial;
  let active = false;
  let lifetime = 0;
  let refreshRevision = 0;
  const listeners = new Set<() => void>();
  const requests = new Map<string, { cancel: () => void }>();

  function publish(patch: Partial<ProjectsReadSnapshot>) {
    snapshot = { ...snapshot, ...patch };
    listeners.forEach((listener) => listener());
  }

  function cancel(key: string) { requests.get(key)?.cancel(); }

  function read<T>(
    key: string,
    path: string,
    get: () => ReadState<T>,
    set: (value: ReadState<T>) => void,
    fallback: string,
    matchesIdentity: (value: T) => boolean = () => true,
  ): Promise<T | undefined> {
    if (!active) return Promise.resolve(undefined);
    cancel(key);
    const epoch = lifetime;
    const controller = new AbortController();
    return new Promise<T | undefined>((resolve) => {
      const entry = {
        cancel: () => {
          if (requests.get(key) === entry) {
            requests.delete(key);
            set({ ...get(), pending: false });
          }
          controller.abort();
          resolve(undefined);
        },
      };
      const current = () => active && epoch === lifetime && requests.get(key) === entry && !controller.signal.aborted;
      requests.set(key, entry);
      // Keep a refresh error visible until a successful replacement arrives.
      set({ ...get(), pending: true });
      void (async () => {
        try {
          const value = await transport<T>(path, { signal: controller.signal });
          if (!current()) return;
          if (!matchesIdentity(value)) throw new Error("Ответ относится к другому проекту");
          requests.delete(key);
          set({ data: value, pending: false, error: "" });
          resolve(value);
        } catch (error) {
          if (!current()) return;
          requests.delete(key);
          set({ ...get(), pending: false, error: error instanceof Error ? error.message : fallback });
          resolve(undefined);
        }
      })();
    });
  }

  function loadProjectDetail(projectId: string) {
    return read<ProjectDetail>(`detail:${projectId}`, `/projects/${projectId}`,
      () => snapshot.details[projectId] ?? emptyRead(),
      (value) => publish({ details: { ...snapshot.details, [projectId]: value } }),
      "Не удалось загрузить историю запусков", (value) => value.id === projectId);
  }

  async function load(showRefresh = true) {
    if (!active) return;
    const epoch = lifetime;
    const ticket = showRefresh ? ++refreshRevision : 0;
    const selected = snapshot.expandedProjectId;
    if (showRefresh) publish({ refreshing: true });
    // Auth and list errors are independent; neither discards the other's data.
    await Promise.all([
      read<Project[]>("projects", "/projects", () => snapshot.projects,
        (projects) => publish({ projects }), "Не удалось загрузить проекты"),
      read<AuthenticatedUser>("user", "/auth/me", () => snapshot.user,
        (user) => publish({ user }), "Не удалось проверить права доступа"),
    ]);
    if (!active || lifetime !== epoch || !showRefresh || ticket !== refreshRevision) return;
    if (selected && snapshot.expandedProjectId === selected) await loadProjectDetail(selected);
    if (active && lifetime === epoch && ticket === refreshRevision) publish({ refreshing: false });
  }

  function setExpandedProjectId(projectId: string | null) {
    if (!active) return;
    if (snapshot.expandedProjectId && snapshot.expandedProjectId !== projectId) cancel(`detail:${snapshot.expandedProjectId}`);
    publish({ expandedProjectId: projectId });
  }

  async function toggleProjectDetail(projectId: string) {
    if (!active) return;
    if (snapshot.expandedProjectId === projectId) { setExpandedProjectId(null); return; }
    setExpandedProjectId(projectId);
    await loadProjectDetail(projectId);
  }

  function closePreview() {
    if (snapshot.previewProjectId) cancel(`preview:${snapshot.previewProjectId}`);
    publish({ previewProjectId: null });
  }

  function loadQualificationPreview(projectId: string) {
    if (!active) return Promise.resolve(undefined);
    if (snapshot.previewProjectId && snapshot.previewProjectId !== projectId) cancel(`preview:${snapshot.previewProjectId}`);
    publish({ previewProjectId: projectId });
    return read<ProjectQualificationPreview>(`preview:${projectId}`, `/projects/${projectId}/qualification-preview`,
      () => snapshot.previews[projectId] ?? emptyRead(),
      (value) => publish({ previews: { ...snapshot.previews, [projectId]: value } }),
      "Не удалось проверить готовность проекта", (value) => value.projectId === projectId);
  }

  function openDraft(projectId: string) {
    if (!active || snapshot.editingProjectId && snapshot.editingProjectId !== projectId) return Promise.resolve(undefined);
    // Once editable, the source revision stays pinned until explicit close/save.
    if (snapshot.editingProjectId === projectId && snapshot.draft.data) return Promise.resolve(snapshot.draft.data);
    if (snapshot.editingProjectId !== projectId) {
      publish({ editingProjectId: projectId, draft: emptyRead(), draftSession: snapshot.draftSession + 1 });
    }
    closePreview();
    setExpandedProjectId(null);
    return read<ProjectDetail>("draft", `/projects/${projectId}`, () => snapshot.draft,
      (draft) => publish({ draft }), "Не удалось загрузить черновик проекта", (value) => value.id === projectId);
  }

  function closeDraft() {
    cancel("draft");
    publish({ editingProjectId: null, draft: emptyRead() });
  }

  function invalidateProject(projectId: string) {
    cancel(`detail:${projectId}`);
    cancel(`preview:${projectId}`);
    const details = { ...snapshot.details };
    const previews = { ...snapshot.previews };
    delete details[projectId];
    delete previews[projectId];
    publish({ details, previews });
  }

  return {
    getSnapshot: () => snapshot,
    getServerSnapshot: () => initial,
    subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    activate: () => {
      active = true;
      const epoch = ++lifetime;
      return () => {
        if (lifetime !== epoch) return;
        active = false;
        lifetime += 1;
        refreshRevision += 1;
        [...requests.values()].forEach((request) => request.cancel());
        publish({ refreshing: false });
      };
    },
    captureLifetime: () => {
      const epoch = lifetime;
      return () => active && epoch === lifetime;
    },
    load, loadProjectDetail, setExpandedProjectId, toggleProjectDetail,
    loadQualificationPreview, closePreview, openDraft, closeDraft, invalidateProject,
  };
}

export type ProjectsReadOwner = ReturnType<typeof createProjectsReadOwner>;
