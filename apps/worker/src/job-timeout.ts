import { ScenarioError } from "./scenarios/types";

export interface JobTimeoutOptions {
  graceMs?: number;
}

export async function runWithTimeout<T>(run: (signal: AbortSignal) => Promise<T>, timeoutSeconds: number, options: JobTimeoutOptions = {}): Promise<T> {
  const graceMs = Math.max(0, options.graceMs ?? 15_000);
  const timeoutMs = Math.max(1, timeoutSeconds) * 1000 + graceMs;
  let timeout: NodeJS.Timeout | undefined;
  const controller = new AbortController();

  try {
    return await Promise.race([
      run(controller.signal),
      new Promise<T>((_, reject) => {
        timeout = setTimeout(() => {
          const error = new ScenarioError(
            `Job exceeded hard timeout after ${timeoutSeconds} seconds plus ${graceMs}ms grace`,
            "timeout",
            { context: { timeoutSeconds, timeoutGraceMs: graceMs } },
            true,
            "timeout"
          );
          controller.abort(error);
          reject(error);
        }, timeoutMs);
      })
    ]);
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}
