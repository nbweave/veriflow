"use client";

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { Download, RefreshCcw, Wrench } from "lucide-react";
import { AdminCell, AdminFilterBar, AdminPanel, AdminTable, AdminTableWrap, EntityCell, MetaList, RowDetails } from "../../components/AdminTable";
import { CellText } from "../../components/CellText";
import { DateStack } from "../../components/DateStack";
import { PageHeader } from "../../components/PageHeader";
import { StatusBadge } from "../../components/StatusBadge";
import { ColumnSearch } from "../../components/TableHeaderControls";
import { apiFetch } from "../../lib/api";
import { compareDate, matchesSearch } from "../../lib/list-controls";
import { getSessionOwner, SERVER_SESSION_SNAPSHOT } from "../../lib/session-generation";
import { artifactKey, createArtifactSaver, requestArtifact, type ArtifactKind } from "./error-screen/artifacts";
import { getDiagnosisRegistry } from "./error-screen/diagnosis-registry";
import { OperationFeedback, type OperationState } from "./error-screen/feedback";
import { parseErrorRecords, type ErrorRecord } from "./error-screen/records";
import { createErrorsRequests } from "./error-screen/requests";

type ScreenLifetime = {
  requests: ReturnType<typeof createErrorsRequests>;
  artifacts: ReturnType<typeof createArtifactSaver>;
};

type ReadState = {
  rows: ErrorRecord[];
  phase: "loading" | "ready" | "error";
  hasLoaded: boolean;
  message: string;
};

const EMPTY_SET: ReadonlySet<string> = new Set<string>();

export default function ErrorsPage() {
  const registry = getDiagnosisRegistry();
  const sessionOwner = getSessionOwner();
  const pending = useSyncExternalStore(registry.subscribe, registry.getPending, () => EMPTY_SET);
  const session = useSyncExternalStore(sessionOwner.subscribe, sessionOwner.getSnapshot, () => SERVER_SESSION_SNAPSHOT);

  const [read, setRead] = useState<ReadState>({ rows: [], phase: "loading", hasLoaded: false, message: "" });
  const [diagnoses, setDiagnoses] = useState<Record<string, OperationState>>({});
  const [downloads, setDownloads] = useState<Record<string, OperationState>>({});
  const [search, setSearch] = useState("");
  const lifetime = useRef<ScreenLifetime | null>(null);

  // CRITICAL ADDENDUM GUARD: Session-generation change must invalidate observer-local diagnosis feedback/success suppression too!
  // In page.tsx, track the last seen generation from session.generation; when session.generation changes, reset local diagnoses state (e.g. setDiagnoses({})).
  const lastGenerationRef = useRef(session.generation);
  if (lastGenerationRef.current !== session.generation) {
    lastGenerationRef.current = session.generation;
    setDiagnoses({});
  }
  useEffect(() => {
    if (lastGenerationRef.current !== session.generation) {
      lastGenerationRef.current = session.generation;
      setDiagnoses({});
    }
  }, [session.generation]);

  const visibleErrors = useMemo(
    () =>
      read.rows
        .filter((error) => matchesSearch(search, [error.project?.number, error.site?.domain, error.stage, error.type, error.message]))
        .sort((a, b) => compareDate(a.createdAt, b.createdAt, "desc")),
    [read.rows, search]
  );

  const load = useCallback(async (owner = lifetime.current) => {
    const request = owner?.requests.beginList(() => {
      setRead((current) => ({ ...current, phase: "error", message: "Время ожидания списка ошибок истекло" }));
    });
    if (!request?.isCurrent()) return;
    setRead((current) => ({ ...current, phase: "loading", message: "" }));
    try {
      const payload = await apiFetch<unknown>("/errors", { signal: request.signal });
      if (!request.isCurrent()) return;
      const rows = parseErrorRecords(payload);
      setRead({ rows, phase: "ready", hasLoaded: true, message: "" });
    } catch (err) {
      if (request.isCurrent()) setRead((current) => ({
        ...current,
        phase: "error",
        message: err instanceof Error ? err.message : "Не удалось загрузить ошибки"
      }));
    } finally {
      request.finish();
    }
  }, []);

  async function downloadArtifact(errorId: string, kind: ArtifactKind) {
    const owner = lifetime.current;
    const key = artifactKey(errorId, kind);
    const request = owner?.requests.beginDownload(key, () => {
      setDownloads((current) => ({ ...current, [key]: { status: "error", message: `Не удалось скачать артефакт ${kind}: время ожидания истекло` } }));
    });
    if (!owner || !request?.isCurrent()) return;
    setDownloads((current) => ({ ...current, [key]: { status: "pending", message: `${kind}: скачивание…` } }));
    try {
      const result = await requestArtifact(errorId, kind, request.signal);
      if (!request.isCurrent()) return;
      if ("error" in result) {
        setDownloads((current) => ({ ...current, [key]: { status: "error", message: result.error } }));
      } else {
        owner.artifacts.save(result.blob, errorId, kind);
        if (request.isCurrent()) setDownloads((current) => ({ ...current, [key]: { status: "success", message: `${kind}: скачивание начато` } }));
      }
    } catch {
      // Do not expose arbitrary fetch/blob/DOM error text or response bodies.
      if (request.isCurrent()) setDownloads((current) => ({ ...current, [key]: { status: "error", message: `Не удалось скачать артефакт ${kind}` } }));
    } finally {
      request.finish();
    }
  }

  async function diagnoseError(errorId: string) {
    const ticket = registry.begin(errorId);
    if (!ticket) return;
    setDiagnoses((current) => ({
      ...current,
      [errorId]: { status: "pending", message: "Диагностика выполняется…" }
    }));
    try {
      await apiFetch(`/site-checks/errors/${errorId}/diagnose`, { method: "POST" });
      ticket.settle({ status: "success" });
    } catch (err) {
      ticket.settle({
        status: "error",
        message: err instanceof Error ? err.message : "Не удалось обновить диагностику"
      });
    }
  }

  useEffect(() => {
    const owner = { requests: createErrorsRequests(), artifacts: createArtifactSaver() };
    lifetime.current = owner;
    void load(owner);

    const unsubscribeOutcome = registry.onOutcome((event) => {
      if (event.generation !== sessionOwner.getSnapshot().generation) return;
      const { outcome } = event;
      if (outcome.status === "success") {
        setDiagnoses((current) => ({
          ...current,
          [event.errorId]: { status: "success", message: "Диагностика обновлена" }
        }));
        if (owner.requests.isActive()) {
          void load(owner);
        }
      } else {
        setDiagnoses((current) => ({
          ...current,
          [event.errorId]: { status: "error", message: outcome.message }
        }));
      }
    });

    return () => {
      unsubscribeOutcome();
      lifetime.current = null;
      owner.requests.close();
      owner.artifacts.dispose();
    };
  }, [load, registry, sessionOwner]);

  return (
    <>
      <PageHeader
        title="Ошибки"
        subtitle="Задания, требующие внимания: причина, диагностика и материалы для разбора"
        actions={
          <button className="btn" type="button" onClick={() => { void load(); }}>
            <RefreshCcw size={16} />
            Обновить
          </button>
        }
      />
      {read.phase === "loading" ? <div className="panel" role="status">{read.hasLoaded ? "Обновление списка ошибок…" : "Загрузка ошибок…"}</div> : null}
      {read.phase === "error" ? <div className="panel" role="alert">Не удалось загрузить ошибки: {read.message}</div> : null}
      {read.hasLoaded && read.phase !== "ready" ? <div className="panel" role="status">Данные устарели: показан последний успешно загруженный список.</div> : null}
      <AdminPanel title="Очередь проблем" subtitle="Сначала используйте диагностику, затем откройте детали конкретной ошибки.">
        <AdminFilterBar>
          <ColumnSearch value={search} onChange={setSearch} placeholder="Проект, сайт, тип, сообщение" />
        </AdminFilterBar>
        <AdminTableWrap>
          <AdminTable>
            <thead>
              <tr>
                <th className="col-main">Источник</th>
                <th className="col-wide">Сообщение</th>
                <th className="col-status">Диагностика</th>
                <th>Артефакты</th>
                <th className="col-date">Создано</th>
                <th className="col-actions-wide">Детали</th>
              </tr>
            </thead>
            <tbody>
              {read.phase === "ready" && !visibleErrors.length ? <tr><td colSpan={6}>{read.rows.length ? "По вашему запросу ошибок не найдено" : "Ошибок нет"}</td></tr> : null}
              {visibleErrors.map((error) => (
                <tr key={error.id}>
                  <AdminCell label="Источник" priority="primary" className="col-main">
                    <EntityCell title={<CellText value={error.project?.number ?? "-"} />} subtitle={<CellText value={error.site?.domain ?? "-"} />} />
                  </AdminCell>
                  <AdminCell label="Сообщение" priority="primary" className="col-wide cell-message">
                    <CellText value={error.message} variant="clamp" />
                    <MetaList items={[{ label: "Этап", value: error.stage }, { label: "Тип", value: error.type }]} />
                  </AdminCell>
                  <AdminCell label="Диагностика" className="col-status">
                    {error.repairRecommendation ? <StatusBadge status={error.repairRecommendation} /> : <CellText value={error.diagnosticClass ?? "-"} />}
                  </AdminCell>
                  <AdminCell label="Артефакты">
                    <CellText value={artifactSummary(error)} />
                    {(["screenshot", "trace", "log"] as const).map((kind) => (
                      <OperationFeedback key={kind} label={`${kind} для ошибки ${error.id}`} state={downloads[artifactKey(error.id, kind)]} />
                    ))}
                  </AdminCell>
                  <AdminCell label="Создано" className="col-date">
                    <DateStack value={error.createdAt} />
                  </AdminCell>
                  <AdminCell label="Детали" priority="actions" className="col-actions-wide cell-actions">
                    {!error.diagnosticClass ? (
                      <button
                        className="btn"
                        type="button"
                        disabled={session.identity === null || pending.has(error.id) || diagnoses[error.id]?.status === "success"}
                        onClick={() => { void diagnoseError(error.id); }}
                      >
                        <Wrench size={14} />
                        Диагностика
                      </button>
                    ) : null}
                    <OperationFeedback
                      label={`Диагностика ошибки ${error.id}`}
                      state={diagnoses[error.id] ?? (pending.has(error.id) ? { status: "pending", message: "Диагностика выполняется…" } : undefined)}
                    />
                    <RowDetails>
                      <MetaList
                        items={[
                          { label: "Diagnostic", value: error.diagnosticClass ?? "-" },
                          { label: "Source", value: error.diagnosticsSource ?? "-" },
                          { label: "Diagnosed", value: <DateStack value={error.diagnosedAt} /> }
                        ]}
                      />
                      {error.repairRecommendationReason ? <CellText value={error.repairRecommendationReason} variant="clamp-3" /> : null}
                      <ContextCell context={error.context} />
                      <ArtifactCell errorId={error.id} screenshotPath={error.screenshotPath} tracePath={error.tracePath} logPath={error.logPath} onDownload={downloadArtifact} downloads={downloads} />
                    </RowDetails>
                  </AdminCell>
                </tr>
              ))}
            </tbody>
          </AdminTable>
        </AdminTableWrap>
      </AdminPanel>
    </>
  );
}

function artifactSummary(error: ErrorRecord) {
  const count = [error.screenshotPath, error.tracePath, error.logPath].filter(Boolean).length;
  return count ? `${count}/3 файла` : "нет";
}

function ArtifactCell({
  errorId,
  screenshotPath,
  tracePath,
  logPath,
  onDownload,
  downloads
}: {
  errorId: string;
  screenshotPath?: string | null;
  tracePath?: string | null;
  logPath?: string | null;
  onDownload: (errorId: string, kind: ArtifactKind) => void;
  downloads: Record<string, OperationState>;
}) {
  const entries = [
    { kind: "screenshot", label: "screenshot", path: screenshotPath },
    { kind: "trace", label: "trace", path: tracePath },
    { kind: "log", label: "log", path: logPath }
  ] satisfies Array<{ kind: ArtifactKind; label: string; path?: string | null }>;
  const present = entries.filter((entry) => entry.path);

  return (
    <div>
      <MetaList items={entries.map((entry) => ({ label: entry.label, value: entry.path ? "есть" : "нет" }))} />
      {present.length ? (
        <div className="inline-actions">
          {present.map((entry) => (
            <div key={entry.kind}>
              <button className="btn" type="button" disabled={downloads[artifactKey(errorId, entry.kind)]?.status === "pending"} onClick={() => onDownload(errorId, entry.kind)}>
                <Download size={14} />
                {entry.label}
              </button>
              <OperationFeedback label={`${entry.kind} для ошибки ${errorId}`} state={downloads[artifactKey(errorId, entry.kind)]} />
            </div>
          ))}
        </div>
      ) : null}
      {present.length ? (
        <div className="helper-text">
          {present.map((entry) => (
            <div key={entry.kind}>
              {entry.label}: <code title={entry.path ?? undefined}>{entry.path}</code>
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
}

function ContextCell({ context }: { context?: Record<string, unknown> | null }) {
  const summary = formatErrorContext(context);
  if (!context || !Object.keys(context).length) return <CellText value={summary} />;

  return (
    <div>
      <CellText value={summary} />
      <pre className="context-pre">{JSON.stringify(context, null, 2)}</pre>
    </div>
  );
}

function formatErrorContext(context?: Record<string, unknown> | null) {
  if (!context) return "-";
  const parts = [
    context.scenarioKind ? `scenario=${context.scenarioKind}` : "",
    context.scenarioVersion ? `v${context.scenarioVersion}` : "",
    context.stepIndex ? `step=${context.stepIndex}` : "",
    context.stepAction ? `action=${context.stepAction}` : "",
    typeof context.retryable === "boolean" ? `retryable=${context.retryable ? "yes" : "no"}` : ""
  ].filter(Boolean);
  return parts.join(", ") || "-";
}
