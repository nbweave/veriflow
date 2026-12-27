import { createHash } from "node:crypto";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";

export const ANONYMOUS_LOGIN_FORM_RUNTIME_LIMITS = {
  maxWallTimeMs: 30_000,
  maxCostUsd: 0.003,
  maxContexts: 1,
  maxRetries: 0,
  allowedMethods: ["GET", "HEAD"] as const
};

export type AnonymousLoginFormGuardResult =
  | { allowed: true }
  | { allowed: false; reason: "external_host" | "mutation_method" | "interaction_forbidden" | "time_budget_exceeded" | "cost_budget_exceeded" };

/**
 * Pure guards for the separately-approved executor. They are intentionally
 * independent of Playwright so a plan/preflight cannot construct a browser.
 */
export function guardAnonymousLoginFormRequest(input: { method: string; url: string; allowedHost: string }): AnonymousLoginFormGuardResult {
  const method = input.method.toUpperCase();
  if (!(ANONYMOUS_LOGIN_FORM_RUNTIME_LIMITS.allowedMethods as readonly string[]).includes(method)) return { allowed: false, reason: "mutation_method" };
  try {
    return new URL(input.url).hostname.toLowerCase() === input.allowedHost.toLowerCase()
      ? { allowed: true }
      : { allowed: false, reason: "external_host" };
  } catch {
    return { allowed: false, reason: "external_host" };
  }
}

export function guardAnonymousLoginFormInteraction(): AnonymousLoginFormGuardResult {
  return { allowed: false, reason: "interaction_forbidden" };
}

export function guardAnonymousLoginFormBudget(input: { elapsedMs: number; spentUsd: number }): AnonymousLoginFormGuardResult {
  if (input.elapsedMs > ANONYMOUS_LOGIN_FORM_RUNTIME_LIMITS.maxWallTimeMs) return { allowed: false, reason: "time_budget_exceeded" };
  if (input.spentUsd > ANONYMOUS_LOGIN_FORM_RUNTIME_LIMITS.maxCostUsd) return { allowed: false, reason: "cost_budget_exceeded" };
  return { allowed: true };
}

/** Testable artifact writer used by a future executor. It accepts already-redacted
 * binary artifacts only and fails closed if either screenshot or trace is absent. */
export async function persistAnonymousLoginFormArtifacts(input: { directory: string; runId: string; screenshot: Uint8Array; trace: Uint8Array }) {
  if (!/^[a-zA-Z0-9_-]{1,128}$/.test(input.runId) || input.screenshot.byteLength === 0 || input.trace.byteLength === 0) {
    throw new Error("anonymous_login_form_artifact_invalid");
  }
  const directory = resolve(input.directory);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const screenshotPath = join(directory, `${input.runId}.png`);
  const tracePath = join(directory, `${input.runId}.zip`);
  await Promise.all([
    atomicWrite(screenshotPath, input.screenshot),
    atomicWrite(tracePath, input.trace)
  ]);
  return {
    screenshotPath,
    tracePath,
    screenshotSha256: sha256(input.screenshot),
    traceSha256: sha256(input.trace)
  };
}

async function atomicWrite(target: string, value: Uint8Array) {
  const temporary = `${target}.${process.pid}.tmp`;
  await mkdir(dirname(target), { recursive: true, mode: 0o700 });
  await writeFile(temporary, value, { mode: 0o600 });
  await rename(temporary, target);
}

function sha256(value: Uint8Array) {
  return createHash("sha256").update(value).digest("hex");
}
