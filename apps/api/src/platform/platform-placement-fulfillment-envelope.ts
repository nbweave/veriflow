import { createHash } from "node:crypto";

export function assertSecretSafeEnvelope(input: unknown, code: string) {
  const serialized = canonicalJson(input);
  const rawSecret = /(?:\bsk-[A-Za-z0-9_-]{12,}\b|authorization\s*[:=]\s*bearer\s+[A-Za-z0-9._~+/-]{8,}|-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----|(?:[?&](?:token|access_?token|auth_?token|api_?key|session(?:id)?|csrf(?:_token)?|password)=)[^&#\s]{4,}|(?:password|cookie|storageState|secretValue)\s*[:=]\s*["']?[A-Za-z0-9._~+/-]{8,}|["'](?:password|cookie|storageState|secretValue)["']\s*:\s*["'][^"']{4,}["'])/iu;
  if (rawSecret.test(serialized) || containsSecretBearingField(input)) throw new Error(code);
}

function containsSecretBearingField(input: unknown): boolean {
  if (Array.isArray(input)) return input.some(containsSecretBearingField);
  if (!input || typeof input !== "object") return false;
  return Object.entries(input as Record<string, unknown>).some(([key, value]) => {
    const normalized = key.replace(/[^A-Za-z]/gu, "").toLowerCase();
    const secretField = ["password", "cookie", "cookies", "storagestate", "secretvalue", "token", "accesstoken", "authtoken", "apikey", "authorization"].includes(normalized);
    return (secretField && value !== null && value !== "") || containsSecretBearingField(value);
  });
}

export function boundedRef(value: unknown, name: string): asserts value is string {
  if (typeof value !== "string" || !/^[A-Za-z0-9][A-Za-z0-9:._/-]{0,255}$/u.test(value)) throw new Error(`PLACEMENT_INTENT_${name.toUpperCase()}_INVALID`);
}

export function digest(value: unknown) {
  return createHash("sha256").update(canonicalJson(value)).digest("hex").slice(0, 48);
}

export function contentHash(value: unknown) {
  return `sha256:${createHash("sha256").update(canonicalJson(value)).digest("hex")}`;
}

export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.entries(value as Record<string, unknown>)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, child]) => `${JSON.stringify(key)}:${canonicalJson(child)}`).join(",")}}`;
  return JSON.stringify(value);
}

export function deepFreeze<Value>(value: Value): Value {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child);
  }
  return value;
}
