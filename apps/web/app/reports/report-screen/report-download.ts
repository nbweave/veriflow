import type { Report } from "./reports-reader";

export const REPORT_DOWNLOAD_TIMEOUT_MS = 120_000;
export const REPORT_URL_RELEASE_MS = 60_000;

export interface ReportDownloadState {
  id: string;
  projectNumber: string;
  status: "pending" | "started" | "error";
}

export interface ReportDownloadDependencies {
  fetch: (path: string, options: RequestInit) => Promise<Pick<Response, "ok" | "blob">>;
  token: () => string | null;
  save: (blob: Blob, id: string) => void;
}

/** Handed-off URLs have their own bounded lifetime, independent of React cleanup. */
export function saveReportBlob(blob: Blob, id: string) {
  const href = URL.createObjectURL(blob);
  let link: HTMLAnchorElement | undefined;
  let handedOff = false;
  try {
    link = document.createElement("a");
    link.href = href;
    link.download = `report-${id}.xlsx`;
    link.hidden = true;
    document.body.appendChild(link);
    link.click();
    handedOff = true;
  } finally {
    try {
      link?.remove();
    } finally {
      // Do not revoke in the click task or on page-component unmount. The browser
      // has no download-complete event here; allow a conservative handoff grace.
      // A document unload also releases its object URLs automatically.
      if (handedOff) setTimeout(() => URL.revokeObjectURL(href), REPORT_URL_RELEASE_MS);
      else URL.revokeObjectURL(href);
    }
  }
}

/** A single download lock; list refresh/filter changes do not own this state. */
export function createReportDownloader(dependencies: ReportDownloadDependencies, publish: (state: ReportDownloadState) => void) {
  type Pending = { controller: AbortController; timer: ReturnType<typeof setTimeout> };
  let active: Pending | undefined;
  let disposed = false;

  function release(abort = false) {
    const request = active;
    active = undefined;
    if (!request) return;
    clearTimeout(request.timer);
    if (abort) request.controller.abort();
  }

  function download(report: Pick<Report, "id" | "project">) {
    if (disposed || active) return;
    const identity = { id: report.id, projectNumber: report.project.number };
    const controller = new AbortController();
    const request: Pending = {
      controller,
      timer: setTimeout(() => {
        if (disposed || active !== request) return;
        release(true);
        publish({ ...identity, status: "error" });
      }, REPORT_DOWNLOAD_TIMEOUT_MS)
    };
    active = request;
    publish({ ...identity, status: "pending" });
    void (async () => {
      try {
        const token = dependencies.token();
        const response = await dependencies.fetch(`/api/reports/${identity.id}/download`, {
          headers: token ? { authorization: `Bearer ${token}` } : {},
          signal: controller.signal
        });
        if (disposed || active !== request) return;
        if (!response.ok) throw new Error("Report download failed");
        const blob = await response.blob();
        if (disposed || active !== request) return;
        dependencies.save(blob, identity.id);
        if (disposed || active !== request) return;
        release();
        publish({ ...identity, status: "started" });
      } catch {
        if (disposed || active !== request) return;
        release();
        // Do not expose response bodies, transport errors or server file paths.
        publish({ ...identity, status: "error" });
      }
    })();
  }

  return {
    download,
    dispose() {
      disposed = true;
      release(true);
    }
  };
}
