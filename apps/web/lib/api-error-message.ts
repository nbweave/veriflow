export interface ApiErrorPayload {
  message?: string | string[] | { message?: string; issues?: string[] };
  issues?: string[];
}

export function formatApiErrorMessage(payload: unknown): string | undefined {
  if (!isRecord(payload)) return undefined;
  const issues = stringArray(payload.issues);
  if (issues?.length) return [payloadMessage(payload.message), ...issues].filter(Boolean).join(": ");
  const messages = stringArray(payload.message);
  if (messages) return messages.join(", ");
  if (typeof payload.message === "string") return payload.message;
  if (isRecord(payload.message)) {
    const nested = payload.message;
    const nestedIssues = stringArray(nested.issues);
    const message = typeof nested.message === "string" ? nested.message : undefined;
    if (nestedIssues?.length) return [message, ...nestedIssues].filter(Boolean).join(": ");
    return message;
  }
  return undefined;
}

function payloadMessage(message: unknown): string | undefined {
  const messages = stringArray(message);
  if (messages) return messages.join(", ");
  if (typeof message === "string") return message;
  return isRecord(message) && typeof message.message === "string" ? message.message : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function stringArray(value: unknown): string[] | undefined {
  return Array.isArray(value) && value.every((item) => typeof item === "string") ? value : undefined;
}
