import { createHash } from "node:crypto";

/** The two product-fixed e-mail verification shapes, in canonical order. A magic link is always the worker's
 * synthesized NAVIGATE; a code is always a CLICK on the page's verification form. */
export const EMAIL_VERIFICATION_SHAPES = ["MAGIC_LINK", "OTP"] as const;
export type EmailVerificationShape = typeof EMAIL_VERIFICATION_SHAPES[number];

/** Body of POST worker/placement-fulfillments/:workRef/admit. The last two fields are for
 * EMAIL_VERIFICATION_SUBMIT only. A plain type, never a class DTO: the API's global ValidationPipe
 * (whitelist, forbidNonWhitelisted) would otherwise strip or refuse the two optional fields. */
export type FulfillmentMutationAdmitRequest = Readonly<{
  workerId: string;
  selectedActionId: string;
  pageState: unknown;
  /** 24 lowercase hex: the artifactId returned by verification-artifact. */
  verificationArtifactRef?: string;
  /** The transient link (MAGIC_LINK) or code (OTP) exactly as issued; 1..4096 chars; compared, never stored or logged. */
  verificationValue?: string;
}>;
export type FulfillmentMutationAdmitResponse = Readonly<{
  mutationIntentRef: string;
  operation: "REGISTRATION_SUBMIT" | "EMAIL_VERIFICATION_SUBMIT" | "LOGIN_SUBMIT" | "PLACEMENT_WRITE";
  observationId: string;
  selectedActionId: string;
}>;

/** HTTP 409 messages for e-mail verification that the worker settles as a terminal stop. They are answered by
 * verification-artifact (the mail wait) or by admit, before anything is consumed or navigated. Consume-only
 * refusals are deliberately absent (LEAD DECISIONS D8): see EMAIL_VERIFICATION_CONSUME_ONLY_CODES. */
export const EMAIL_VERIFICATION_TERMINAL_CODES = [
  "EMAIL_VERIFICATION_ARTIFACT_REF_REQUIRED", "EMAIL_VERIFICATION_SHAPE_INVALID",
  "EMAIL_VERIFICATION_ARTIFACT_NOT_ISSUED",
  "EMAIL_VERIFICATION_ARTIFACT_REUSED", "EMAIL_VERIFICATION_ARTIFACT_CLAIM_CONFLICT",
  "EMAIL_VERIFICATION_ARTIFACT_VALUE_MISMATCH", "EMAIL_VERIFICATION_DESTINATION_ORIGIN_UNSUPPORTED",
  "EMAIL_VERIFICATION_OWNERSHIP_INVALID", "EMAIL_VERIFICATION_LINEAGE_INVALID",
  "EMAIL_VERIFICATION_RESERVATION_INVALID", "EMAIL_VERIFICATION_RESERVATION_ENDED",
  "EMAIL_VERIFICATION_MAIL_AMBIGUOUS", "EMAIL_VERIFICATION_MAIL_REJECTED",
  "VNEXT_CANDIDATE_EMAIL_VERIFICATION_NOT_DECLARED", "VNEXT_CANDIDATE_EMAIL_VERIFICATION_SHAPE_UNSUPPORTED",
  // Read compatibility (parity port, served adapter rows): the KNOWN-route refusal for a stored adapter declaration
  // whose certifying run did not prove the presented shape (served name). Answered by admit, and (decision Q8) by the
  // mail wait and by the artifact issue when the declaration's proven list admits no shape or not the issued one.
  "VNEXT_ADAPTER_EMAIL_VERIFICATION_NOT_PROVEN",
] as const;
export type EmailVerificationTerminalCode = typeof EMAIL_VERIFICATION_TERMINAL_CODES[number];

/** HTTP 409 messages that only verification-consumed answers, after an intent was admitted. They are NOT terminal
 * codes: a refused consume settles the admitted intent as not dispatched (nothing was navigated), so the intent
 * never stays PREPARED (LEAD DECISIONS D8). */
export const EMAIL_VERIFICATION_CONSUME_ONLY_CODES = ["EMAIL_VERIFICATION_ARTIFACT_NOT_ADMITTED"] as const;
export type EmailVerificationConsumeOnlyCode = typeof EMAIL_VERIFICATION_CONSUME_ONLY_CODES[number];

/** sha256(`${executionOperationHash}|${value}`) as 24 lowercase hex; byte-identical to production-mail-broker.ts:82.
 * The per-reservation executionOperationHash salts the id, so the id alone does not reveal the link or code. */
export function mailboxVerificationArtifactId(executionOperationHash: string, value: string): string {
  return createHash("sha256").update(`${executionOperationHash}|${value}`).digest("hex").slice(0, 24);
}
