export interface ReadTicket {
  signal: AbortSignal;
  isCurrent: () => boolean;
  finish: () => void;
}

export const ERRORS_READ_TIMEOUT_MS = 30_000;
export const ERROR_ARTIFACT_TIMEOUT_MS = 120_000;

type PendingRead = ReadTicket & { cancel: () => void };

function boundedRead(isCurrent: () => boolean, forget: () => void, timeoutMs: number, onTimeout: () => void): PendingRead {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  function finish() {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    forget();
  }
  timer = setTimeout(() => {
    if (!isCurrent()) return;
    // Retire identity and its timer first. Publish expiry before abort listeners
    // can synchronously start a replacement; never publish from late settlement.
    finish();
    try {
      onTimeout();
    } finally {
      controller.abort();
    }
  }, timeoutMs);
  return {
    signal: controller.signal,
    isCurrent,
    finish,
    cancel() {
      finish();
      controller.abort();
    }
  };
}

// One instance per effect lifetime, not per render. A closed instance can never
// become current again during StrictMode's setup -> cleanup -> setup cycle.
export function createErrorsRequests() {
  let active = true;
  let list: PendingRead | undefined;
  const downloads = new Map<string, PendingRead>();

  return {
    isActive: () => active,
    beginList(onTimeout: () => void = () => {}): ReadTicket | undefined {
      if (!active) return;
      const previous = list;
      const request: PendingRead = boundedRead(
        () => active && list === request,
        () => { if (list === request) list = undefined; },
        ERRORS_READ_TIMEOUT_MS,
        onTimeout
      );
      // Install the replacement before aborting the previous GET. Reentrant
      // abort listeners cannot see the old identity or leak an intermediate read.
      list = request;
      previous?.cancel();
      return request;
    },
    beginDownload(key: string, onTimeout: () => void = () => {}): ReadTicket | undefined {
      if (!active || downloads.has(key)) return;
      const request: PendingRead = boundedRead(
        () => active && downloads.get(key) === request,
        () => { if (downloads.get(key) === request) downloads.delete(key); },
        ERROR_ARTIFACT_TIMEOUT_MS,
        onTimeout
      );
      downloads.set(key, request);
      return request;
    },
    close() {
      active = false;
      const previousList = list;
      const previousDownloads = Array.from(downloads.values());
      list = undefined;
      downloads.clear();
      previousList?.cancel();
      for (const request of previousDownloads) request.cancel();
    }
  };
}
