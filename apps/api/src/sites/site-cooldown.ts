import type { ScalingPolicy } from "../common/scaling-policy";

export interface SiteCooldownInput {
  diagnosticClass: string | null | undefined;
  errorStreak: number;
  policy: Pick<ScalingPolicy, "siteCooldownMinutes" | "siteCooldownFailureThreshold">;
  now: Date;
}

export interface SiteCooldownDecision {
  applies: boolean;
  diagnosticClass: string;
  errorStreak: number;
  threshold: number;
  disabledUntil: Date | null;
  reason: string | null;
}

export function resolveSiteCooldown(input: SiteCooldownInput): SiteCooldownDecision {
  const diagnosticClass = (input.diagnosticClass ?? "").trim();
  const errorStreak = Math.max(0, input.errorStreak);
  const threshold = Math.max(1, input.policy.siteCooldownFailureThreshold);

  if (!isCooldownDiagnosticClass(diagnosticClass) || errorStreak < threshold) {
    return {
      applies: false,
      diagnosticClass,
      errorStreak,
      threshold,
      disabledUntil: null,
      reason: null
    };
  }

  const cooldownMs = Math.max(1, input.policy.siteCooldownMinutes) * 60 * 1000;
  const disabledUntil = new Date(input.now.getTime() + cooldownMs);
  return {
    applies: true,
    diagnosticClass,
    errorStreak,
    threshold,
    disabledUntil,
    reason: `Cooldown after ${errorStreak} ${diagnosticClass} errors until ${disabledUntil.toISOString()}.`
  };
}

export function resolveSiteCooldownStart(disabledUntil: Date | null, now = new Date()) {
  if (!disabledUntil || disabledUntil.getTime() <= now.getTime()) {
    return { active: false, retryAfterMs: 0 };
  }
  return {
    active: true,
    retryAfterMs: Math.max(1_000, disabledUntil.getTime() - now.getTime())
  };
}

export function isCooldownDiagnosticClass(input: string | null | undefined) {
  const normalized = (input ?? "").toLowerCase();
  return (
    normalized.includes("access") ||
    normalized.includes("rate") ||
    normalized.includes("429") ||
    normalized.includes("403") ||
    normalized.includes("blocked") ||
    normalized.includes("captcha") ||
    normalized.includes("bot") ||
    normalized.includes("network") ||
    normalized.includes("proxy")
  );
}

export function shouldTrackSiteError(input: {
  candidateExperiment: boolean;
  finalStatus: "retrying" | "manual_review" | "dead_letter";
  diagnosticClass: string | null | undefined;
}) {
  if (input.candidateExperiment) return isCooldownDiagnosticClass(input.diagnosticClass);
  return input.finalStatus !== "retrying" || isCooldownDiagnosticClass(input.diagnosticClass);
}

export function shouldAutoDisableSite(input: { candidateExperiment: boolean; errorStreak: number }) {
  return !input.candidateExperiment && input.errorStreak >= 3;
}
