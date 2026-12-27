import type { WorkerJobPayload } from "./api-client";

export function redactWorkerSecrets(input: unknown, job: WorkerJobPayload) {
  let text = input instanceof Error ? input.message : String(input ?? "");
  for (const secret of workerSecrets(job)) {
    text = text.split(secret).join("[redacted]");
  }
  return text;
}

export function redactWorkerSecretValue(input: unknown, job: WorkerJobPayload): unknown {
  if (typeof input === "string") return redactWorkerSecrets(input, job);
  if (Array.isArray(input)) return input.map((value) => redactWorkerSecretValue(value, job));
  if (!input || typeof input !== "object") return input;
  return Object.fromEntries(
    Object.entries(input as Record<string, unknown>).map(([key, value]) => [key, redactWorkerSecretValue(value, job)])
  );
}

function workerSecrets(job: WorkerJobPayload) {
  return [
    job.siteAccount?.password,
    job.email?.password,
    job.proxy?.password,
    job.cms?.auth.applicationPassword
  ]
    .filter((value): value is string => typeof value === "string" && value.length > 0)
    .sort((left, right) => right.length - left.length);
}
