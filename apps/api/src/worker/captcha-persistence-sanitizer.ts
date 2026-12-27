import { redactSensitiveText } from "../common/redaction";

const REDACTED = "[REDACTED]";
const MAX_DEPTH = 8;
const MAX_ARRAY_ITEMS = 100;
const MAX_OBJECT_KEYS = 200;
const MAX_STRING_LENGTH = 4_000;

// These values are harvested from the live browser and may be valid for only
// one page/session/provider task. They must never become durable API state.
const RUNTIME_CHALLENGE_KEY = /^(?:answer|aws[-_]?waf[-_]?token|blob|captcha[_-]?output|captcha[_-]?url|captcha[_-]?voucher|cdata|cf[_-]?clearance|cf[_-]?chl.*|challenge|challenge[_-]?script|context|cookie|cookies|data|datadome(?:cookie|hash)?|existing[_-]?token|gen[_-]?time|html|html[_-]?page[_-]?base64|htmlfragment|domfragment|init[_-]?parameters|iv|lot[_-]?number|page[_-]?data|pass[_-]?token|provider[_-]?response|response[_-]?token|seccode|solution|task[_-]?payload|token|validate)$/i;
const SENSITIVE_KEY = /(?:authorization|api[-_]?key|client[-_]?key|mailboxpassword|password|passwd|pwd|proxy[-_]?(?:password|authorization)|secret|sitepassword)/i;

/**
 * Defense-in-depth for worker callbacks. Worker-side redaction is useful, but
 * the API owns the database boundary and therefore sanitizes independently.
 */
export function sanitizeWorkerCallbackValue(input: unknown): unknown {
  return sanitizeValue(input, 0, new WeakSet<object>());
}

export function sanitizeWorkerCallbackRecord(input: unknown): Record<string, unknown> {
  const sanitized = sanitizeWorkerCallbackValue(input);
  return sanitized && typeof sanitized === "object" && !Array.isArray(sanitized)
    ? sanitized as Record<string, unknown>
    : {};
}

export function sanitizeWorkerCallbackText(input: unknown, maxLength = MAX_STRING_LENGTH) {
  const raw = typeof input === "string" ? input : String(input ?? "");
  const redacted = redactSensitiveText(raw)
    .replace(/([?&](?:challenge|cid|hash|token|pass_token|lot_number|captcha_output|blob|iv|context|cdata|pagedata)=)[^&\s"']+/gi, "$1[REDACTED]")
    .replace(/\b(?:cf_clearance|aws-waf-token)\s*[:=]\s*[^\s,;"']+/gi, (value) => value.replace(/[:=].*$/, "=[REDACTED]"))
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, " ")
    .trim();
  return redacted.length <= maxLength ? redacted : `${redacted.slice(0, Math.max(0, maxLength - 1))}…`;
}

export function sanitizeWorkerCallbackOptionalText(input: unknown, maxLength = MAX_STRING_LENGTH) {
  if (typeof input !== "string") return undefined;
  const sanitized = sanitizeWorkerCallbackText(input, maxLength);
  return sanitized || undefined;
}

function sanitizeValue(input: unknown, depth: number, seen: WeakSet<object>): unknown {
  if (depth > MAX_DEPTH) return "[REDACTED_DEPTH_LIMIT]";
  if (typeof input === "string") return sanitizeWorkerCallbackText(input);
  if (input === null || typeof input !== "object") return input;
  if (input instanceof Date) return input.toISOString();
  if (seen.has(input)) return "[REDACTED_CIRCULAR]";
  seen.add(input);

  if (Array.isArray(input)) {
    return input.slice(0, MAX_ARRAY_ITEMS).map((value) => sanitizeValue(value, depth + 1, seen));
  }

  const entries = Object.entries(input as Record<string, unknown>).slice(0, MAX_OBJECT_KEYS);
  return Object.fromEntries(entries.map(([key, value]) => [
    key,
    RUNTIME_CHALLENGE_KEY.test(key.replace(/\s+/g, "")) || SENSITIVE_KEY.test(key)
      ? REDACTED
      : sanitizeValue(value, depth + 1, seen)
  ]));
}
