import { randomInt } from "node:crypto";

/** Returns a uniformly random integer in [0, exclusiveMax). Tests pass a seeded one; the server uses crypto.randomInt. */
export type IndexPicker = (exclusiveMax: number) => number;

const cryptoPicker: IndexPicker = (exclusiveMax) => randomInt(exclusiveMax);

const PREFIX = "vrf_";
/** Consonants in both cases: no vowel (y counts as one), and not the prefix's own lower-case letters v, r and f. */
const LETTERS = "bcdghjklmnpqstwxzBCDFGHJKLMNPQRSTVWXZ";
const DIGITS = "0123456789";
const PAIRS = 10;

/**
 * The token of a mailed confirmation link (/verify?token=...), random per registration and per resend (about 72 bits:
 * ten distinct letters out of 37 in order, and an ordering of the ten digits).
 *
 * The product counts a candidate-route link only with token evidence (isCandidateRouteSecretValue, LEAD DECISIONS
 * sections 12-13), and about 1.3% of the earlier "vrf_" + base64url(16 random bytes) failed that bar, so link journeys
 * failed at random (FBPA-R2-02, SEC-W4-R2-02). This shape clears the bar for every draw, by construction rather than by
 * redrawing against the product's own predicate: "vrf_" and ten pairs of a consonant and a digit, no character twice.
 * - [A-Za-z0-9_] only, 24 characters, never pure hex (the underscore and the non-hex letters);
 * - 24 distinct characters, so its Shannon entropy is log2(24) = 4.58 bits per character;
 * - the underscore keeps it from reading as a decimal, hex or base-36 timestamp;
 * - the longest lower-case run is the prefix "vrf" (3 letters), since no two random letters are adjacent;
 * - no vowel, so no letter piece is word-like and the token never reads as words;
 * - no run of two digits, so no part of it can pass for a numeric code.
 * A fixture token that passes proves nothing about safe confirmation or real-site coverage (section 13 framing); it
 * only keeps the harness deterministic.
 */
export function mintVerificationLinkToken(pick: IndexPicker = cryptoPicker): string {
  const letters = drawDistinct(LETTERS, PAIRS, pick);
  const digits = drawDistinct(DIGITS, PAIRS, pick);
  let token = PREFIX;
  for (let index = 0; index < PAIRS; index += 1) token += `${letters[index]}${digits[index]}`;
  return token;
}

/** The first `count` entries of a uniformly random ordering of the alphabet (a partial Fisher-Yates shuffle). */
function drawDistinct(alphabet: string, count: number, pick: IndexPicker): string[] {
  const pool = [...alphabet];
  for (let index = 0; index < count; index += 1) {
    const chosen = index + pick(pool.length - index);
    const held = pool[index]!;
    pool[index] = pool[chosen]!;
    pool[chosen] = held;
  }
  return pool.slice(0, count);
}
