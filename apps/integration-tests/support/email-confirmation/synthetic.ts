import { randomInt } from "node:crypto";

/** Lower-case letters only: synthetic host labels and identities never contain a digit run (LEAD DECISIONS D12),
 * so no 4-8 digit sequence in a host or address can be read as a verification code. */
export function syntheticLetters(length: number): string {
  let out = "";
  for (let index = 0; index < length; index += 1) out += String.fromCharCode(97 + randomInt(0, 26));
  return out;
}
