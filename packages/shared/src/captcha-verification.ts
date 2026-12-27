import type { CaptchaChallengeArtifact } from "./captcha-challenge-artifact.js";
import type { CaptchaProvider } from "./captcha-provider-compatibility.js";

/** One immutable plugin profile, not a general same-site network permission. */
export const SECUREIMG_VERIFICATION_CONTRACT = Object.freeze({
  contractId: "secureimg-verify/v1" as const,
  scriptPath: "/plugins/captcha/captcha.js",
  scriptHash: "sha256:cd5854d877621a144c4700d18d57bbb4ad225968daf21bb6ccf68a3b97d379c3",
  requestPath: "/plugins/captcha/ajax.php",
});

export type CaptchaVerificationOutcome = "ACCEPTED" | "REJECTED" | "DISPATCH_AMBIGUOUS";
export type CaptchaVerificationAuthorizationInput = Readonly<{
  schemaVersion: "captcha-verification-authorize/v1";
  workerId: string;
  authorizationRef: string;
  artifactRef: string;
  contractId: typeof SECUREIMG_VERIFICATION_CONTRACT.contractId;
  captchaBindingHash: `sha256:${string}`;
  challengeHash: `sha256:${string}`;
  /** Keyed, scope-bound commitments: the nine-tile answer is enumerable. */
  answerDigest: `hmac-sha256:${string}`;
  requestDigest: `hmac-sha256:${string}`;
  provider: CaptchaProvider;
  taskId: string;
}>;
export type CaptchaVerificationAuthorizationResponse = Readonly<
  | { authorized: true; verificationRef: string; dispatch: "CREATED"; expiresAt: string }
  | { authorized: false; verificationRef: string; dispatch: "RECONCILIATION_REQUIRED" }
  | { authorized: false; verificationRef: string; dispatch: "SETTLED"; outcome: CaptchaVerificationOutcome }
>;
export type CaptchaVerificationSettlementInput = Readonly<{
  schemaVersion: "captcha-verification-settle/v1";
  workerId: string;
  verificationRef: string;
  outcome: CaptchaVerificationOutcome;
}>;
export type CaptchaVerificationSettlementResponse = Readonly<{
  settled: true;
  replay: boolean;
  verificationRef: string;
  outcome: CaptchaVerificationOutcome;
}>;

export function isSecureImgVerificationArtifact(artifact: CaptchaChallengeArtifact) {
  return artifact.artifactKind === "image_grid_click" && artifact.enterprise === undefined
    && artifact.snapshot.realm === "main" && artifact.snapshot.render === "grid"
    && artifact.snapshot.rows === 3 && artifact.snapshot.columns === 3 && artifact.snapshot.imageCount === 9;
}

const OPAQUE = /^[A-Za-z0-9_-]{1,160}$/u;
const HASH = /^sha256:[a-f0-9]{64}$/u;
const COMMITMENT = /^hmac-sha256:[a-f0-9]{64}$/u;
const TASK = /^[A-Za-z0-9_.-]{1,128}$/u;
const outcomes: readonly unknown[] = ["ACCEPTED", "REJECTED", "DISPATCH_AMBIGUOUS"];
function exact(input: unknown, keys: readonly string[]) {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("CAPTCHA_VERIFICATION_INPUT_INVALID");
  const value = input as Record<string, unknown>;
  if (Object.keys(value).length !== keys.length || keys.some((key) => !Object.hasOwn(value, key))) throw new Error("CAPTCHA_VERIFICATION_INPUT_INVALID");
  return value;
}
function matches(pattern: RegExp, value: unknown) { return typeof value === "string" && pattern.test(value); }
function requireValid(valid: boolean) { if (!valid) throw new Error("CAPTCHA_VERIFICATION_INPUT_INVALID"); }

export function parseCaptchaVerificationAuthorizationInput(input: unknown): CaptchaVerificationAuthorizationInput {
  const value = exact(input, ["schemaVersion", "workerId", "authorizationRef", "artifactRef", "contractId", "captchaBindingHash", "challengeHash", "answerDigest", "requestDigest", "provider", "taskId"]);
  requireValid(value.schemaVersion === "captcha-verification-authorize/v1"
    && matches(OPAQUE, value.workerId) && matches(OPAQUE, value.authorizationRef) && matches(OPAQUE, value.artifactRef)
    && value.contractId === SECUREIMG_VERIFICATION_CONTRACT.contractId
    && matches(HASH, value.captchaBindingHash) && matches(HASH, value.challengeHash)
    && matches(COMMITMENT, value.answerDigest) && matches(COMMITMENT, value.requestDigest)
    && typeof value.provider === "string" && ["capmonster", "capguru", "rucaptcha"].includes(value.provider) && matches(TASK, value.taskId));
  return Object.freeze({ ...value }) as CaptchaVerificationAuthorizationInput;
}

export function parseCaptchaVerificationAuthorizationResponse(input: unknown): CaptchaVerificationAuthorizationResponse {
  const candidate = input as Record<string, unknown> | null;
  const value = exact(input, candidate?.authorized === true
    ? ["authorized", "verificationRef", "dispatch", "expiresAt"]
    : candidate?.dispatch === "SETTLED" ? ["authorized", "verificationRef", "dispatch", "outcome"]
      : ["authorized", "verificationRef", "dispatch"]);
  const timestamp = typeof value.expiresAt === "string" ? Date.parse(value.expiresAt) : NaN;
  requireValid(matches(OPAQUE, value.verificationRef) && (value.authorized === true
    ? value.dispatch === "CREATED" && Number.isFinite(timestamp) && new Date(timestamp).toISOString() === value.expiresAt
    : value.authorized === false && (value.dispatch === "RECONCILIATION_REQUIRED" || value.dispatch === "SETTLED" && outcomes.includes(value.outcome))));
  return Object.freeze({ ...value }) as CaptchaVerificationAuthorizationResponse;
}

export function parseCaptchaVerificationSettlementInput(input: unknown): CaptchaVerificationSettlementInput {
  const value = exact(input, ["schemaVersion", "workerId", "verificationRef", "outcome"]);
  requireValid(value.schemaVersion === "captcha-verification-settle/v1" && matches(OPAQUE, value.workerId)
    && matches(OPAQUE, value.verificationRef) && outcomes.includes(value.outcome));
  return Object.freeze({ ...value }) as CaptchaVerificationSettlementInput;
}

export function parseCaptchaVerificationSettlementResponse(input: unknown): CaptchaVerificationSettlementResponse {
  const value = exact(input, ["settled", "replay", "verificationRef", "outcome"]);
  requireValid(value.settled === true && typeof value.replay === "boolean" && matches(OPAQUE, value.verificationRef) && outcomes.includes(value.outcome));
  return Object.freeze({ ...value }) as CaptchaVerificationSettlementResponse;
}
