import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  EMAIL_VERIFICATION_CONSUME_ONLY_CODES,
  EMAIL_VERIFICATION_SHAPES,
  EMAIL_VERIFICATION_TERMINAL_CODES,
  mailboxVerificationArtifactId,
} from "./email-verification-admission";
import * as shared from "./index";

/** The algorithm of apps/api/src/platform/production-mail-broker.ts (`digest`), recomputed independently. */
function brokerDigest(executionOperationHash: string, value: string) {
  return createHash("sha256").update(`${executionOperationHash}|${value}`).digest("hex").slice(0, 24);
}

// Synthetic fixture values only. The expected ids were computed once with node:crypto, outside this module.
const HASH_A = "a".repeat(64);
const HASH_B = "0123456789abcdef".repeat(4);
const VECTORS = [
  [HASH_A, "https://site.test/verify?token=fixture-token-alpha", "b1f2ce88a3afa8b6fb53d228"],
  [HASH_A, "123456", "e643eb349790b7424c5d3ba3"],
  [HASH_B, "https://site.test/verify?token=fixture-token-alpha", "02cee45d5bbd5a1b7b0b3fb2"],
  [HASH_B, "https://site.test/v%C3%A9rify?token=fixture-token-%CE%B2#frag", "4d5873b5984ad120a56041cb"],
] as const;

describe("email verification admission interface", () => {
  it.each(VECTORS)("derives the broker's artifact id for fixed vector %#", (executionOperationHash, value, expected) => {
    const id = mailboxVerificationArtifactId(executionOperationHash, value);
    expect(id).toBe(expected);
    expect(id).toBe(brokerDigest(executionOperationHash, value));
    expect(id).toMatch(/^[a-f0-9]{24}$/u);
  });

  it("binds the id to both the reservation hash and the exact value", () => {
    const [hash, value] = VECTORS[0];
    const id = mailboxVerificationArtifactId(hash, value);
    expect(mailboxVerificationArtifactId(HASH_B, value)).not.toBe(id);
    expect(mailboxVerificationArtifactId(hash, `${value}x`)).not.toBe(id);
    expect(mailboxVerificationArtifactId(hash, value)).toBe(id);
  });

  it("lists the two product-fixed shapes in canonical order", () => {
    expect(EMAIL_VERIFICATION_SHAPES).toEqual(["MAGIC_LINK", "OTP"]);
  });

  it("keeps consume-only refusals out of the terminal list (LEAD DECISIONS D8)", () => {
    expect(EMAIL_VERIFICATION_CONSUME_ONLY_CODES).toEqual(["EMAIL_VERIFICATION_ARTIFACT_NOT_ADMITTED"]);
    expect(EMAIL_VERIFICATION_TERMINAL_CODES).not.toContain("EMAIL_VERIFICATION_ARTIFACT_NOT_ADMITTED");
    for (const code of EMAIL_VERIFICATION_CONSUME_ONLY_CODES) expect(EMAIL_VERIFICATION_TERMINAL_CODES as readonly string[]).not.toContain(code);
  });

  it("names exactly the terminal codes of the design, unique, and not the broad EMAIL_VERIFICATION_ prefix", () => {
    expect([...EMAIL_VERIFICATION_TERMINAL_CODES].sort()).toEqual([
      "EMAIL_VERIFICATION_ARTIFACT_CLAIM_CONFLICT",
      "EMAIL_VERIFICATION_ARTIFACT_NOT_ISSUED",
      "EMAIL_VERIFICATION_ARTIFACT_REF_REQUIRED",
      "EMAIL_VERIFICATION_ARTIFACT_REUSED",
      "EMAIL_VERIFICATION_ARTIFACT_VALUE_MISMATCH",
      "EMAIL_VERIFICATION_DESTINATION_ORIGIN_UNSUPPORTED",
      "EMAIL_VERIFICATION_LINEAGE_INVALID",
      "EMAIL_VERIFICATION_MAIL_AMBIGUOUS",
      "EMAIL_VERIFICATION_MAIL_REJECTED",
      "EMAIL_VERIFICATION_OWNERSHIP_INVALID",
      "EMAIL_VERIFICATION_RESERVATION_ENDED",
      "EMAIL_VERIFICATION_RESERVATION_INVALID",
      "EMAIL_VERIFICATION_SHAPE_INVALID",
      "VNEXT_ADAPTER_EMAIL_VERIFICATION_NOT_PROVEN",
      "VNEXT_CANDIDATE_EMAIL_VERIFICATION_NOT_DECLARED",
      "VNEXT_CANDIDATE_EMAIL_VERIFICATION_SHAPE_UNSUPPORTED",
    ]);
    expect(new Set(EMAIL_VERIFICATION_TERMINAL_CODES).size).toBe(EMAIL_VERIFICATION_TERMINAL_CODES.length);
    // A claim that went stale keeps its existing (transient) handling.
    expect(EMAIL_VERIFICATION_TERMINAL_CODES as readonly string[]).not.toContain("EMAIL_VERIFICATION_CLAIM_STALE");
  });

  it("is exported from the package entry point", () => {
    expect(shared.mailboxVerificationArtifactId).toBe(mailboxVerificationArtifactId);
    expect(shared.EMAIL_VERIFICATION_TERMINAL_CODES).toBe(EMAIL_VERIFICATION_TERMINAL_CODES);
    expect(shared.EMAIL_VERIFICATION_CONSUME_ONLY_CODES).toBe(EMAIL_VERIFICATION_CONSUME_ONLY_CODES);
    expect(shared.EMAIL_VERIFICATION_SHAPES).toBe(EMAIL_VERIFICATION_SHAPES);
  });
});
