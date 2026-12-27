import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

/**
 * Root2722 login-email-confirmation/v1: the server-side, in-process binding of one issued login confirmation artifact.
 * The artifact reference is random (12 bytes, 24 lowercase hex) and is never derived from the code, so nothing durable
 * (events, facts, diagnostics, logs) holds the code or any digest of it. The exact value lives only here, keyed by the
 * reference, with the full server-side binding it was issued for and a hard expiry: the renewed claim end or the
 * capability expiry, whichever is earlier.
 *
 * Fail closed: an entry that is missing (an API restart, another API instance served the wait) or expired is no
 * binding at all; the binder refuses it and nothing is admitted. Entries are forgotten after a successful consume, on
 * terminal settlement of their work (best effort) and on expiry. There is no persistence and no key material.
 */
export type LoginEmailConfirmationBinding = Readonly<{
  code: string;
  runId: string;
  workRef: string;
  fulfillmentRef: string;
  siteId: string;
  credentialRef: string;
  emailAccountId: string;
  loginMutationIntentRef: string;
  expiresAtMs: number;
}>;

const ARTIFACT_REF = /^[a-f0-9]{24}$/u;
/** A bound on what one process holds; the oldest entries go first (each lives minutes at most). */
const MAX_BINDINGS = 4_096;
const bindings = new Map<string, LoginEmailConfirmationBinding>();

/** A fresh, unpredictable artifact reference, independent of the code. */
export function newLoginEmailConfirmationArtifactRef(): string {
  return randomBytes(12).toString("hex");
}

export function rememberLoginEmailConfirmationBinding(artifactRef: string, binding: LoginEmailConfirmationBinding, nowMs = Date.now()) {
  if (!ARTIFACT_REF.test(artifactRef) || !Number.isFinite(binding.expiresAtMs) || binding.expiresAtMs <= nowMs) {
    throw new Error("LOGIN_EMAIL_CONFIRMATION_BINDING_INVALID");
  }
  sweep(nowMs);
  while (bindings.size >= MAX_BINDINGS) bindings.delete(bindings.keys().next().value!);
  bindings.set(artifactRef, Object.freeze({ ...binding }));
}

/** The live binding of a reference, or null when it is missing or expired (an expired entry is dropped). */
export function loginEmailConfirmationBinding(artifactRef: string, nowMs = Date.now()): LoginEmailConfirmationBinding | null {
  const binding = bindings.get(artifactRef);
  if (!binding) return null;
  if (binding.expiresAtMs <= nowMs) {
    bindings.delete(artifactRef);
    return null;
  }
  return binding;
}

export function forgetLoginEmailConfirmationBinding(artifactRef: string) {
  bindings.delete(artifactRef);
}

/** Best effort on terminal settlement: every entry issued for this work. */
export function forgetLoginEmailConfirmationBindingsForWork(workRef: string) {
  for (const [ref, binding] of bindings) if (binding.workRef === workRef) bindings.delete(ref);
}

/** Constant-time comparison of the presented value with the bound code (both hashed first, so lengths never leak). */
export function loginEmailConfirmationValueMatches(binding: LoginEmailConfirmationBinding, value: string): boolean {
  const left = createHash("sha256").update(binding.code, "utf8").digest();
  const right = createHash("sha256").update(value, "utf8").digest();
  return timingSafeEqual(left, right);
}

/** Test support only: the number of live entries, and a full reset (simulates an API restart). */
export function loginEmailConfirmationBindingCount(nowMs = Date.now()) {
  sweep(nowMs);
  return bindings.size;
}
export function clearLoginEmailConfirmationBindings() {
  bindings.clear();
}

function sweep(nowMs: number) {
  for (const [ref, binding] of bindings) if (binding.expiresAtMs <= nowMs) bindings.delete(ref);
}
