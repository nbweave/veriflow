import type { CaptchaAttemptTelemetry } from "../captcha-client";

export interface ScenarioSuccess {
  profileUrl: string;
  placedUrl: string;
  anchor?: string | null;
  status: "succeeded";
  placementPersistenceStatus?: "not_attempted" | "save_failed" | "persisted" | "persisted_private_or_not_rendered";
  publicVisibilityStatus?: "not_checked" | "verified_public" | "not_publicly_rendered" | "verification_failed" | "unknown";
  publicLinkClass?: "strict_dofollow" | "public_nofollow" | "non_indexable" | null;
  placementPersistenceEvidence?: Record<string, unknown>;
  screenshotPath: string;
  tracePath?: string;
  logPath: string;
  captchaAttempts?: CaptchaAttemptTelemetry[];
  registrationProbe?: {
    registrationCompleted: true;
    registrationCheckpointUrl?: string;
    currentUrl: string;
    assignedUsername?: string;
    evidence?: Record<string, unknown>;
  };
  authenticatedMapping?: {
    authenticated: true;
    currentUrl: string;
    evidence?: Record<string, unknown>;
  };
  crowd?: {
    snapshotHash: string;
    externalPostId: string;
    submissionConfirmed: true;
  };
}

export interface ScenarioArtifacts {
  screenshotPath?: string;
  tracePath?: string;
  logPath?: string;
  emailStatus?: "available" | "used" | "failed";
  context?: Record<string, unknown>;
}

export class ScenarioError extends Error {
  constructor(
    message: string,
    readonly stage: string,
    readonly artifacts: ScenarioArtifacts,
    readonly retryable = false,
    readonly errorType = "scenario_runtime"
  ) {
    super(message);
  }
}
