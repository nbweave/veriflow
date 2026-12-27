export const FULFILLMENT_WORK_QUEUE_NAME = "placement-fulfillments";
export const FULFILLMENT_WORK_QUEUE_JOB_NAME = "placement-fulfillment";
export const FULFILLMENT_WORK_CLAIM_MS = 45_000;
// CAPTCHA topology inspection and a bounded hydration response can outlive the
// ordinary callback claim. This extension is only used while a CAPTCHA is
// actively being handled; all other work keeps the normal 45-second claim.
export const FULFILLMENT_CAPTCHA_CLAIM_MS = 180_000;
// Pre-submit resource preparation can include mailbox allocation, secret
// provisioning and a mail-broker reservation. Keep that bounded operation out
// of the ordinary callback lease without conflating it with CAPTCHA solving.
export const FULFILLMENT_REGISTRATION_RESOURCE_CLAIM_MS = 90_000;
// External email delivery regularly exceeds the ordinary 45-second work claim.
// Keep VERIFY_EMAIL bounded, but long enough for delayed external provider delivery.
export const FULFILLMENT_EMAIL_VERIFICATION_CLAIM_MS = 30 * 60_000;
export const FULFILLMENT_WORK_MAX_CLAIMS = 2;

export type FulfillmentWorkQueueData = Readonly<{ workRef: string }>;

export function parseFulfillmentWorkQueueData(input: unknown): FulfillmentWorkQueueData {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("fulfillment work queue data must be an object");
  const value = input as Record<string, unknown>;
  const keys = Object.keys(value);
  if (keys.length !== 1 || keys[0] !== "workRef") throw new Error("fulfillment work queue payload must contain only workRef");
  if (typeof value.workRef !== "string" || !/^[A-Za-z0-9_-]{1,160}$/u.test(value.workRef)) throw new Error("workRef must be opaque");
  return input as FulfillmentWorkQueueData;
}

export type FulfillmentWorkerClaim = Readonly<{
  schemaVersion: "fulfillment-worker-claim/v1";
  workRef: string;
  fulfillmentRef: string;
  runId: string;
  kind: "OBSERVE_CURRENT_STATE" | "CLEAN_LOGIN" | "REGISTER" | "VERIFY_EMAIL" | "PLACE" | "VERIFY_PUBLIC" | "RECONCILE";
  generation: number;
  claimAttempt: number;
  claimExpiresAt: string;
  allowedEffects: "READONLY" | "LIVE";
}>;

export type FulfillmentAdvancedCaptchaAuthority = Readonly<{
  schemaVersion: "fulfillment-advanced-captcha-authority/v1";
  authorityRef: `candidate-draft:${string}:${string}` | `adapter-version:${string}`;
  runId: string;
  workRef: string;
  fulfillmentRef: string;
  conveyorAttemptId: string;
  workerId: string;
  claimAttempt: number;
  leaseGeneration: number;
  expiresAt: string;
  maxSolves: number;
}>;

export function parseFulfillmentAdvancedCaptchaAuthority(
  input: unknown,
  expected: Readonly<{
    claim: FulfillmentWorkerClaim;
    conveyorAttemptId: string;
    leaseGeneration: number;
    workerId: string;
    now?: number;
  }>,
): FulfillmentAdvancedCaptchaAuthority {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("advanced CAPTCHA authority must be an object");
  const value = input as Record<string, unknown>;
  const allowed = new Set([
    "schemaVersion", "authorityRef", "runId", "workRef", "fulfillmentRef", "conveyorAttemptId",
    "workerId", "claimAttempt", "leaseGeneration", "expiresAt", "maxSolves",
  ]);
  if (Object.keys(value).length !== allowed.size || Object.keys(value).some((key) => !allowed.has(key))) {
    throw new Error("advanced CAPTCHA authority shape is invalid");
  }
  if (value.schemaVersion !== "fulfillment-advanced-captcha-authority/v1"
    || typeof value.authorityRef !== "string"
    || !/^(?:candidate-draft:[A-Za-z0-9_-]{1,160}:(?:sha256:)?[a-f0-9]{64}|adapter-version:[A-Za-z0-9_-]{1,160})$/u.test(value.authorityRef)
    || !Number.isSafeInteger(value.maxSolves) || Number(value.maxSolves) < 1 || Number(value.maxSolves) > 5) throw new Error("advanced CAPTCHA authority contract is invalid");
  for (const key of ["runId", "workRef", "fulfillmentRef", "conveyorAttemptId", "workerId"] as const) {
    if (typeof value[key] !== "string" || !/^[A-Za-z0-9:_-]{1,200}$/u.test(value[key] as string)) {
      throw new Error(`advanced CAPTCHA authority ${key} is invalid`);
    }
  }
  if (!Number.isSafeInteger(value.claimAttempt) || Number(value.claimAttempt) < 1
    || !Number.isSafeInteger(value.leaseGeneration) || Number(value.leaseGeneration) < 1
    || typeof value.expiresAt !== "string" || new Date(value.expiresAt).toISOString() !== value.expiresAt
    || Date.parse(value.expiresAt) <= (expected.now ?? Date.now())) {
    throw new Error("advanced CAPTCHA authority lifetime is invalid");
  }
  if (value.runId !== expected.claim.runId || value.workRef !== expected.claim.workRef
    || value.fulfillmentRef !== expected.claim.fulfillmentRef
    || value.conveyorAttemptId !== expected.conveyorAttemptId || value.workerId !== expected.workerId
    || value.claimAttempt !== expected.claim.claimAttempt || value.leaseGeneration !== expected.leaseGeneration) {
    throw new Error("advanced CAPTCHA authority binding is invalid");
  }
  return input as FulfillmentAdvancedCaptchaAuthority;
}

export type FulfillmentWorkerReceipt = Readonly<{
  schemaVersion: "fulfillment-worker-receipt/v1";
  workRef: string;
  generation: number;
  startedAt: string;
  finishedAt: string;
  fact: unknown;
}>;

export function parseFulfillmentWorkerReceipt(input: unknown): FulfillmentWorkerReceipt {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("fulfillment receipt must be an object");
  const value = input as Record<string, unknown>;
  const allowed = new Set(["schemaVersion", "workRef", "generation", "startedAt", "finishedAt", "fact"]);
  if (Object.keys(value).some((key) => !allowed.has(key)) || [...allowed].some((key) => !(key in value))) throw new Error("fulfillment receipt shape is invalid");
  if (value.schemaVersion !== "fulfillment-worker-receipt/v1") throw new Error("fulfillment receipt schema is invalid");
  if (typeof value.workRef !== "string" || !/^[A-Za-z0-9_-]{1,160}$/u.test(value.workRef)) throw new Error("fulfillment receipt workRef is invalid");
  if (!Number.isSafeInteger(value.generation) || Number(value.generation) < 1) throw new Error("fulfillment receipt generation is invalid");
  for (const key of ["startedAt", "finishedAt"] as const) {
    if (typeof value[key] !== "string" || new Date(value[key] as string).toISOString() !== value[key]) throw new Error(`fulfillment receipt ${key} is invalid`);
  }
  if (Date.parse(value.finishedAt as string) < Date.parse(value.startedAt as string)) throw new Error("fulfillment receipt time order is invalid");
  if (!value.fact || typeof value.fact !== "object" || Array.isArray(value.fact)) throw new Error("fulfillment receipt fact is invalid");
  return input as FulfillmentWorkerReceipt;
}
