"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { apiFetch } from "../../../lib/api";
import { isDiscoveryRunActive, resolveDiscoveryRunId, type DiscoveryTab } from "../discovery-view-model";
import { errorMessage } from "./display";
import { selectRunCandidates } from "./filters";
import { discoveryLocation, readDiscoveryLocation, readRunPreference, writeRunPreference } from "./navigation";
import { createReadSlot, requireListResponse, runLatestRead } from "./request-lifecycle";
import type { AuthenticatedUser, DiscoveryCandidate, DiscoveryExclusion, DiscoveryProject, DiscoveryRun, Notice, ResourceState } from "./types";

function storedRunId() {
  return readRunPreference((key) => window.localStorage.getItem(key));
}

export function useDiscoveryData(setMessage: Notice) {
  const [tab, setTabState] = useState<DiscoveryTab>("candidates");
  const [runs, setRuns] = useState<DiscoveryRun[]>([]);
  const [projects, setProjects] = useState<DiscoveryProject[]>([]);
  const [exclusions, setExclusions] = useState<DiscoveryExclusion[]>([]);
  const [candidates, setCandidates] = useState<DiscoveryCandidate[]>([]);
  const [candidatesRunId, setCandidatesRunId] = useState<string | null>(null);
  const [selectedRunId, setSelectedRunId] = useState<string | null>(null);
  const [currentUser, setCurrentUser] = useState<AuthenticatedUser | null>(null);
  const [runsState, setRunsState] = useState<ResourceState>({ status: "idle" });
  const [projectsState, setProjectsState] = useState<ResourceState>({ status: "idle" });
  const [exclusionsState, setExclusionsState] = useState<ResourceState>({ status: "idle" });
  const [candidateState, setCandidateState] = useState<ResourceState>({ status: "idle" });
  const [userState, setUserState] = useState<ResourceState>({ status: "idle" });
  const [reads] = useState(() => ({
    runs: createReadSlot(), projects: createReadSlot(), exclusions: createReadSlot(),
    candidates: createReadSlot(), user: createReadSlot()
  }));
  const selectedRunIdRef = useRef<string | null>(null);
  const tabRef = useRef<DiscoveryTab>("candidates");
  const initialUrlRunRef = useRef<string | null>(null);
  const runsRef = useRef<DiscoveryRun[]>([]);
  const runsLoadedRef = useRef(false);
  const pollingRef = useRef<{ runId: string; pending: boolean } | null>(null);

  const selectedRun = useMemo(() => runs.find((run) => run.id === selectedRunId) ?? null, [runs, selectedRunId]);
  const selectedCandidates = useMemo(() => candidatesRunId === selectedRunId
    ? selectRunCandidates(candidates, selectedRun?.id ?? null) : [], [candidates, candidatesRunId, selectedRun, selectedRunId]);
  const candidatesState = !selectedRun && runsState.status !== "ready" ? runsState : candidateState;
  const candidatesLoaded = Boolean(selectedRun && candidatesRunId === selectedRun.id && candidateState.status === "ready");

  const writeUrlState = useCallback((nextTab: DiscoveryTab, runId: string | null) => {
    window.history.replaceState(window.history.state, "", discoveryLocation(window.location.href, nextTab, runId));
  }, []);

  const selectRun = useCallback((runId: string | null, nextTab?: DiscoveryTab) => {
    if (!reads.runs.isActive()) return;
    if (selectedRunIdRef.current !== runId) {
      reads.candidates.invalidate();
      setCandidates([]);
      setCandidatesRunId(null);
      setCandidateState({ status: runId ? "loading" : "ready" });
    }
    selectedRunIdRef.current = runId;
    setSelectedRunId(runId);
    writeRunPreference(runId, (key, value) => {
      if (value) window.localStorage.setItem(key, value);
      else window.localStorage.removeItem(key);
    });
    const resolvedTab = nextTab ?? tabRef.current;
    tabRef.current = resolvedTab;
    setTabState(resolvedTab);
    // Browser side effects must not run inside a React state updater.
    writeUrlState(resolvedTab, runId);
  }, [reads, writeUrlState]);

  const setTab = useCallback((nextTab: DiscoveryTab) => {
    if (!reads.runs.isActive()) return;
    tabRef.current = nextTab;
    setTabState(nextTab);
    writeUrlState(nextTab, selectedRunIdRef.current);
  }, [reads, writeUrlState]);

  const loadRuns = useCallback((quiet = false) => runLatestRead(reads.runs, "runs",
    async (signal) => requireListResponse<DiscoveryRun>(await apiFetch<unknown>("/discovery/runs", { signal })), {
      start: () => { if (!quiet) setRunsState({ status: "loading" }); },
      success: (nextRuns) => {
        runsRef.current = nextRuns;
        runsLoadedRef.current = true;
        setRuns(nextRuns);
        setRunsState({ status: "ready" });
        const current = selectedRunIdRef.current;
        const nextRunId = resolveDiscoveryRunId(nextRuns, current ?? initialUrlRunRef.current, storedRunId());
        if (nextRunId !== current) selectRun(nextRunId);
      },
      error: (error) => setRunsState({ status: "error", error: errorMessage(error, "Не удалось загрузить запуски Discovery") })
    }), [reads, selectRun]);

  const loadProjects = useCallback((quiet = false) => runLatestRead(reads.projects, "projects",
    async (signal) => requireListResponse<DiscoveryProject>(await apiFetch<unknown>("/projects", { signal })), {
      start: () => { if (!quiet) setProjectsState({ status: "loading" }); },
      success: (nextProjects) => { setProjects(nextProjects); setProjectsState({ status: "ready" }); },
      error: (error) => setProjectsState({ status: "error", error: errorMessage(error, "Не удалось загрузить проекты") })
    }), [reads]);

  const loadExclusions = useCallback((quiet = false) => runLatestRead(reads.exclusions, "exclusions",
    async (signal) => requireListResponse<DiscoveryExclusion>(await apiFetch<unknown>("/discovery/exclusions", { signal })), {
      start: () => { if (!quiet) setExclusionsState({ status: "loading" }); },
      success: (nextExclusions) => { setExclusions(nextExclusions); setExclusionsState({ status: "ready" }); },
      error: (error) => setExclusionsState({ status: "error", error: errorMessage(error, "Не удалось загрузить минус-список") })
    }), [reads]);

  const loadCandidates = useCallback(async (runId: string | null, quiet = false, mode: "refresh" | "poll" = "refresh") => {
    // A completed mutation for another run must not replace or block this run's read.
    if (!reads.candidates.isActive() || runId !== selectedRunIdRef.current) return;
    if (!runId) {
      reads.candidates.invalidate();
      setCandidates([]);
      setCandidatesRunId(null);
      setCandidateState({ status: "ready" });
      return;
    }
    // Quiet controls presentation, not freshness. Only polling may reuse a pending read;
    // the existing post-mutation refresh must supersede a pre-mutation snapshot.
    await runLatestRead(reads.candidates, runId,
      async (signal) => requireListResponse<DiscoveryCandidate>(await apiFetch<unknown>(`/discovery/runs/${runId}/candidates`, { signal })), {
        start: () => { if (!quiet) setCandidateState({ status: "loading" }); },
        success: (nextCandidates) => {
          setCandidates(nextCandidates);
          setCandidatesRunId(runId);
          setCandidateState({ status: "ready" });
        },
        error: (error) => setCandidateState({ status: "error", error: errorMessage(error, "Не удалось загрузить кандидатов") })
      }, mode === "poll");
  }, [reads]);

  const loadCurrentUser = useCallback(() => runLatestRead(reads.user, "user",
    (signal) => apiFetch<AuthenticatedUser>("/auth/me", { signal }), {
      start: () => setUserState({ status: "loading" }),
      success: (user) => { setCurrentUser(user); setUserState({ status: "ready" }); },
      error: (error) => {
        const message = errorMessage(error, "Не удалось определить роль пользователя");
        setCurrentUser(null);
        setUserState({ status: "error", error: message });
        setMessage(message);
      }
    }), [reads, setMessage]);

  useEffect(() => {
    Object.values(reads).forEach((slot) => slot.activate());
    const location = readDiscoveryLocation(window.location.href);
    initialUrlRunRef.current = location.runId;
    tabRef.current = location.tab;
    setTabState(location.tab);
    void loadCurrentUser();
    void loadRuns();
    void loadProjects();
    void loadExclusions();
    return () => {
      Object.values(reads).forEach((slot) => slot.dispose());
      pollingRef.current = null;
    };
  }, [loadCurrentUser, loadExclusions, loadProjects, loadRuns, reads]);

  useEffect(() => {
    const onPopState = () => {
      const location = readDiscoveryLocation(window.location.href);
      initialUrlRunRef.current = location.runId;
      tabRef.current = location.tab;
      setTabState(location.tab);
      if (runsLoadedRef.current) selectRun(resolveDiscoveryRunId(runsRef.current, location.runId, storedRunId()), location.tab);
    };
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, [selectRun]);

  useEffect(() => { void loadCandidates(selectedRunId); }, [loadCandidates, selectedRunId]);

  useEffect(() => {
    if (!selectedRun || !isDiscoveryRunActive(selectedRun.status)) {
      pollingRef.current = null;
      return;
    }
    // Replacing the run's stats object must not release its unfinished polling cycle.
    // A different run gets its own gate; an old finally only touches its captured gate.
    const polling = pollingRef.current?.runId === selectedRun.id
      ? pollingRef.current : { runId: selectedRun.id, pending: false };
    pollingRef.current = polling;
    const timer = window.setInterval(() => {
      if (polling.pending) return;
      polling.pending = true;
      void Promise.all([loadRuns(true), loadCandidates(selectedRun.id, true, "poll")]).finally(() => { polling.pending = false; });
    }, 3_000);
    return () => window.clearInterval(timer);
  }, [loadCandidates, loadRuns, selectedRun]);

  return { tab, setTab, runs, projects, exclusions, selectedRunId, selectedRunIdRef, selectedRun, selectedCandidates,
    currentUser, userState, runsState, projectsState, exclusionsState, candidatesState, candidatesLoaded, selectRun,
    loadRuns, loadProjects, loadExclusions, loadCandidates, loadCurrentUser };
}

export type DiscoveryData = ReturnType<typeof useDiscoveryData>;
