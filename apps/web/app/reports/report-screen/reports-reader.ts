export interface Report {
  id: string;
  format: string;
  filePath: string;
  // The list returns persisted Prisma Json?, not the current generator's DTO.
  summary?: unknown;
  createdAt: string;
  project: { number: string };
}

export interface ReportsState {
  includeSmoke: boolean;
  status: "loading" | "ready" | "error";
  reports: Report[] | null;
  error?: string;
}

export type ReportsTransport = (path: string, options: RequestInit) => Promise<unknown>;
export const REPORTS_READ_TIMEOUT_MS = 30_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

class InvalidReportsResponse extends Error {
  constructor() {
    super("Некорректный ответ списка отчётов");
  }
}

export function parseReports(value: unknown): Report[] {
  if (!Array.isArray(value)) throw new InvalidReportsResponse();
  const ids = new Set<string>();
  for (const item of value) {
    if (!isRecord(item) || typeof item.id !== "string" || !item.id || ids.has(item.id)
      || typeof item.format !== "string" || typeof item.filePath !== "string"
      || typeof item.createdAt !== "string" || !isRecord(item.project)
      || typeof item.project.number !== "string") {
      throw new InvalidReportsResponse();
    }
    ids.add(item.id);
  }
  // Validate the whole list; never turn a malformed response into a partial/empty success.
  return value as Report[];
}

export function reportSummaryLabels(summary: unknown) {
  const fields: Record<string, unknown> = isRecord(summary) ? summary : {};
  const count = (value: unknown) => typeof value === "number" && Number.isFinite(value) ? String(value) : "-";
  return {
    progress: `${count(fields.completedLinks)} / ${count(fields.requiredLinks)}`,
    incomplete: fields.incomplete === true ? "Да" : fields.incomplete === false ? "Нет" : "Неизвестно"
  };
}

/** One instance per committed filter/effect lifetime, including StrictMode replay. */
export function createReportsReader(includeSmoke: boolean, read: ReportsTransport, publish: (state: ReportsState) => void) {
  type Pending = { controller: AbortController; timer: ReturnType<typeof setTimeout> };
  let active: Pending | undefined;
  let disposed = false;
  let reports: Report[] | null = null;

  function release(abort = false) {
    const request = active;
    active = undefined;
    if (!request) return;
    clearTimeout(request.timer);
    if (abort) request.controller.abort();
  }

  function load() {
    if (disposed) return;
    release(true);
    const controller = new AbortController();
    const request: Pending = {
      controller,
      timer: setTimeout(() => {
        if (disposed || active !== request) return;
        release(true);
        publish({ includeSmoke, status: "error", reports, error: "Время ожидания списка отчётов истекло" });
      }, REPORTS_READ_TIMEOUT_MS)
    };
    active = request;
    publish({ includeSmoke, status: "loading", reports });
    void (async () => {
      try {
        const payload = await read(`/reports${includeSmoke ? "?includeSmoke=true" : ""}`, { signal: controller.signal });
        if (disposed || active !== request) return;
        const next = parseReports(payload);
        release();
        reports = next;
        publish({ includeSmoke, status: "ready", reports });
      } catch (error) {
        if (disposed || active !== request) return;
        release();
        publish({
          includeSmoke, status: "error", reports,
          error: error instanceof InvalidReportsResponse ? error.message : "Не удалось загрузить отчёты"
        });
      }
    })();
  }

  return {
    load,
    dispose() {
      disposed = true;
      release(true);
    }
  };
}
