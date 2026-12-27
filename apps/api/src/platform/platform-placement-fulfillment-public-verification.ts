import { boundedRef, deepFreeze, digest } from "./platform-placement-fulfillment-envelope";
import type { PublicVerificationInput, VerifiedPublicEvidence } from "./platform-placement-fulfillment-contract";

export class PublicPlacementVerifier {
  verify(raw: PublicVerificationInput): VerifiedPublicEvidence {
    const input = validatePublicVerificationInput(raw);
    if (input.context.mode !== "ANONYMOUS" || input.context.authStateLoaded !== false || input.context.initialCookieCount !== 0 || input.context.initialStorageEntryCount !== 0) throw new Error("PUBLIC_VERIFIER_CONTEXT_NOT_ANONYMOUS");
    if (input.httpStatus < 200 || input.httpStatus >= 300 || !input.robotsIndexable) throw new Error("PUBLIC_VERIFIER_NOT_INDEXABLE");
    const publicUrl = safeUrl(input.publicUrl, "PUBLIC_VERIFIER_PUBLIC_URL");
    const origin = safeOrigin(input.canonicalOrigin, "PUBLIC_VERIFIER_ORIGIN");
    if (publicUrl.origin !== origin) throw new Error("PUBLIC_VERIFIER_ORIGIN_MISMATCH");
    const targetUrl = canonicalTargetUrl(input.targetUrl, "PUBLIC_VERIFIER_TARGET");
    if (canonicalTargetUrl(input.observedHref, "PUBLIC_VERIFIER_OBSERVED_TARGET") !== targetUrl) throw new Error("PUBLIC_VERIFIER_TARGET_MISMATCH");
    if (input.expectedAnchor !== null && input.expectedAnchor.normalize("NFKC").trim() !== input.observedAnchor.normalize("NFKC").trim()) throw new Error("PUBLIC_VERIFIER_ANCHOR_MISMATCH");
    const evidenceHash = `sha256:${digest({ siteId: input.siteId, publicUrl: publicUrl.href, targetUrl, anchor: input.expectedAnchor?.trim() ?? null, observedAnchor: input.observedAnchor.trim(), observedRel: input.observedRel, checkedAt: input.checkedAt, contextGeneration: input.context.generation })}`;
    return deepFreeze({
      status: "VERIFIED_PUBLIC",
      source: "ANONYMOUS_BROWSER",
      evidenceId: `public-evidence:${digest({ evidenceHash })}`,
      publicUrl: publicUrl.href,
      targetUrl,
      checkedAt: input.checkedAt,
      evidenceHash,
      input,
    });
  }
}

export function classifyVerifiedPublicLink(observedRel: readonly string[]): "strict_dofollow" | "public_nofollow" {
  return observedRel.some((value) => ["nofollow", "ugc", "sponsored"].includes(value.trim().toLowerCase()))
    ? "public_nofollow"
    : "strict_dofollow";
}

function validatePublicVerificationInput(input: PublicVerificationInput): PublicVerificationInput {
  boundedRef(input.siteId, "siteId");
  if (!Number.isSafeInteger(input.context.generation) || input.context.generation < 1
    || input.context.authStateLoaded !== false
    || !Number.isSafeInteger(input.context.initialCookieCount) || input.context.initialCookieCount < 0
    || !Number.isSafeInteger(input.context.initialStorageEntryCount) || input.context.initialStorageEntryCount < 0
    || !Number.isSafeInteger(input.httpStatus) || input.httpStatus < 100 || input.httpStatus > 599) throw new Error("PUBLIC_VERIFIER_INPUT_INVALID");
  if (!(input.expectedAnchor === null || typeof input.expectedAnchor === "string" && input.expectedAnchor.length > 0 && input.expectedAnchor.length <= 256)
    || typeof input.observedAnchor !== "string" || input.observedAnchor.length > 256
    || input.expectedAnchor !== null && input.observedAnchor.length === 0) throw new Error("PUBLIC_VERIFIER_ANCHOR_INVALID");
  if (!Number.isFinite(Date.parse(input.checkedAt))) throw new Error("PUBLIC_VERIFIER_TIME_INVALID");
  if (!Array.isArray(input.observedRel) || input.observedRel.length > 16) throw new Error("PUBLIC_VERIFIER_REL_INVALID");
  const observedRel = [...new Set(input.observedRel.map((value) => value.trim().toLowerCase()))];
  if (observedRel.some((value) => !/^[a-z][a-z0-9_-]{0,31}$/u.test(value))) throw new Error("PUBLIC_VERIFIER_REL_INVALID");
  return deepFreeze({ ...input, observedRel, context: { ...input.context } });
}

function safeOrigin(value: string, code: string) {
  const url = safeUrl(value, code);
  if (url.protocol !== "https:" || url.origin !== value || url.pathname !== "/" || url.search || url.hash || url.username || url.password || url.port) throw new Error(code);
  return url.origin;
}

function safeUrl(value: string, code: string) {
  let url: URL;
  try { url = new URL(value); } catch { throw new Error(code); }
  if (url.protocol !== "https:" || url.username || url.password) throw new Error(code);
  return url;
}

const TARGET_URL_PROTOCOLS: ReadonlySet<string> = new Set(["http:", "https:"]);

/** The one comparison form of a placement target URL: the WHATWG href with
 * the fragment cleared. Intake accepts http and https targets, so both are
 * valid here and the scheme is kept as written (never upgraded). Credentials
 * and every other scheme are refused with `code`. The site's public page and
 * canonical origin stay https-only through safeUrl/safeOrigin. */
export function canonicalTargetUrl(value: unknown, code = "PUBLIC_VERIFIER_TARGET"): string {
  if (typeof value !== "string") throw new Error(code);
  let url: URL;
  try { url = new URL(value); } catch { throw new Error(code); }
  if (!TARGET_URL_PROTOCOLS.has(url.protocol) || url.username || url.password) throw new Error(code);
  url.hash = "";
  return url.href;
}

/** True only when both values are valid target URLs with the same canonical form. */
export function sameCanonicalTargetUrl(left: unknown, right: unknown): boolean {
  try { return canonicalTargetUrl(left) === canonicalTargetUrl(right); } catch { return false; }
}
