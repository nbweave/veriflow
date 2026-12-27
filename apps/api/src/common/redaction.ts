const REDACTED = "[REDACTED]";
const REDACTED_EMAIL = "[REDACTED_EMAIL]";
const REDACTED_STACK = "[REDACTED_STACK_TRACE]";

// Keep passcode/password-style keys secret without treating ordinary evidence
// fields such as `passed`, `bypassed` or `coreLivePathPassed` as credentials.
const SENSITIVE_KEY = /(?:authorization|cookie|email|pass(?!ed(?:$|[_\s-]))(?:word|wd)?|pwd|proxy|secret|token|api[-_ ]?key)/i;
const STACK_LINE = /^\s*(?:at\s+\S|caused by:|\.{3}\s+\d+\s+more)/i;

export function redactSensitiveText(input: string) {
  let value = input;
  value = value.replace(
    /\b((?:https?|socks[45]?):\/\/)[^\s/@:]+:[^\s/@]+@/gi,
    `$1${REDACTED}@`
  );
  value = value.replace(
    /\b[^\s/@:]+:[^\s/@]+@(?=(?:\[[^\]]+\]|[a-z0-9.-]+)(?::\d+)?\b)/gi,
    `${REDACTED}@`
  );
  value = value.replace(
    /((?:authorization|proxy-authorization)\s*[:=]\s*(?:bearer|basic)\s+)[^\s,;]+/gi,
    `$1${REDACTED}`
  );
  value = value.replace(
    /(\b(?:access[_-]?token|refresh[_-]?token|api[_-]?key|applicationpassword|password|passwd|pwd|proxy(?:[_-]?(?:host|server|url))?|secret|token)\b\s*["']?\s*[:=]\s*["']?)([^"'\s,;}\]]+)/gi,
    `$1${REDACTED}`
  );
  value = value.replace(
    /((?:--)?(?:api[-_]?key|password|secret|token)\s+)[^\s]+/gi,
    `$1${REDACTED}`
  );
  value = value.replace(/\b(?:sk-(?:proj-)?[a-z0-9_-]{16,}|gh[pousr]_[a-z0-9]{16,}|AKIA[0-9A-Z]{16})\b/gi, REDACTED);
  value = value.replace(/\beyJ[a-z0-9_-]+\.[a-z0-9_-]+\.[a-z0-9_-]+\b/gi, REDACTED);
  value = value.replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, REDACTED_EMAIL);
  return redactStackTrace(value);
}

export function redactSensitiveValue(input: unknown): unknown {
  return redactValue(input, new WeakSet<object>());
}

export function sanitizeReportText(input: unknown, maxLength = 500) {
  const text = typeof input === "string" ? input : String(input ?? "");
  const redacted = redactSensitiveText(text)
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, " ")
    .trim();
  if (!redacted) return "Error details unavailable";
  const spreadsheetSafe = /^[=+\-@]/.test(redacted) ? `'${redacted}` : redacted;
  return spreadsheetSafe.length <= maxLength ? spreadsheetSafe : `${spreadsheetSafe.slice(0, maxLength - 1)}…`;
}

function redactStackTrace(input: string) {
  const lines = input.split(/\r?\n/);
  const output: string[] = [];
  let stackMarkerWritten = false;
  for (const line of lines) {
    if (STACK_LINE.test(line)) {
      if (!stackMarkerWritten) output.push(REDACTED_STACK);
      stackMarkerWritten = true;
      continue;
    }
    output.push(line);
  }
  return output.join("\n").replace(
    /(?:\/(?:app|home|opt|srv|Users|var)\/[^\s()]+|[A-Z]:\\[^\r\n()]+?)(?::\d+){1,2}/gi,
    REDACTED_STACK
  );
}

function redactValue(input: unknown, seen: WeakSet<object>): unknown {
  if (typeof input === "string") return redactSensitiveText(input);
  if (input === null || typeof input !== "object") return input;
  if (input instanceof Date) return input.toISOString();
  if (input instanceof Error) {
    return {
      name: input.name,
      message: redactSensitiveText(input.message),
      stack: input.stack ? REDACTED_STACK : undefined
    };
  }
  if (seen.has(input)) return "[REDACTED_CIRCULAR]";
  seen.add(input);
  if (Array.isArray(input)) return input.map((value) => redactValue(value, seen));

  return Object.fromEntries(
    Object.entries(input).map(([key, value]) => [
      key,
      SENSITIVE_KEY.test(key) ? (key.toLowerCase().includes("email") ? REDACTED_EMAIL : REDACTED) : redactValue(value, seen)
    ])
  );
}
