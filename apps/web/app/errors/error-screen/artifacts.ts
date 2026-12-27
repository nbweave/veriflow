import { getToken } from "../../../lib/api";

export type ArtifactKind = "screenshot" | "trace" | "log";

export function artifactKey(errorId: string, kind: ArtifactKind) {
  return `${kind}:${errorId}`;
}

function artifactExtension(kind: ArtifactKind) {
  const extensions: Record<ArtifactKind, string> = { screenshot: ".png", trace: ".zip", log: ".log" };
  return extensions[kind];
}

function assertAcquiring(signal: AbortSignal) {
  if (signal.aborted) throw new DOMException("Artifact acquisition ended", "AbortError");
}

export async function requestArtifact(errorId: string, kind: ArtifactKind, signal: AbortSignal): Promise<{ blob: Blob } | { error: string }> {
  assertAcquiring(signal);
  const token = getToken();
  const response = await fetch(`/api/errors/${errorId}/artifacts/${kind}`, {
    headers: token ? { authorization: `Bearer ${token}` } : {},
    signal
  });
  // The page-local ticket bounds fetch AND body acquisition. A transport that
  // ignores abort must not start an obsolete body read or hand off a late blob.
  assertAcquiring(signal);
  if (!response.ok) return { error: `Не удалось скачать артефакт: ${response.status}` };
  const blob = await response.blob();
  assertAcquiring(signal);
  return { blob };
}

function revokeSafely(href: string) {
  try {
    URL.revokeObjectURL(href);
  } catch {
    // Best effort only. A cleanup fault must not replace the primary outcome
    // or prevent independent URLs from receiving their cleanup attempt.
  }
}

// Preserve the existing 1-second release and unmount policy. Neither this delay
// nor an intercepted anchor click establishes native download completion.
export function createArtifactSaver() {
  const pending = new Map<string, ReturnType<typeof setTimeout>>();
  let disposed = false;
  return {
    save(blob: Blob, errorId: string, kind: ArtifactKind) {
      if (disposed) return;
      const href = URL.createObjectURL(blob);
      let link: HTMLAnchorElement | undefined;
      let scheduled = false;
      try {
        link = document.createElement("a");
        link.href = href;
        link.download = `${kind}-${errorId}${artifactExtension(kind)}`;
        link.hidden = true;
        document.body.append(link);
        link.click();
        pending.set(href, setTimeout(() => {
          pending.delete(href);
          revokeSafely(href);
        }, 1000));
        scheduled = true;
      } finally {
        try {
          link?.remove();
        } catch {
          // Preserve click success/failure and still attempt URL cleanup.
        }
        if (!scheduled) revokeSafely(href);
      }
    },
    dispose() {
      disposed = true;
      const owned = Array.from(pending.entries());
      pending.clear();
      for (const [href, timer] of owned) {
        clearTimeout(timer);
        revokeSafely(href);
      }
    }
  };
}
