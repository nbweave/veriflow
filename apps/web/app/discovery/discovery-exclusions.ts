export type DiscoveryRole = "admin" | "operator" | "viewer";
export type DiscoveryExclusionScope = "global" | "project";
export type DiscoveryExclusionTargetType = "domain" | "url";

export interface DiscoveryExclusionDraft {
  scope: DiscoveryExclusionScope;
  projectId: string;
  targetType: DiscoveryExclusionTargetType;
  target: string;
  reason: string;
  expiresAt: string;
}

export interface DiscoveryExclusionCreatePayload {
  scope: DiscoveryExclusionScope;
  projectId?: string;
  domain?: string;
  url?: string;
  reason: string;
  expiresAt: string | null;
}

export interface DiscoveryExclusionUpdatePayload {
  reason: string;
  expiresAt: string | null;
}

export type DiscoveryExclusionExpiryState = "active" | "expired" | "permanent";

export const EMPTY_DISCOVERY_EXCLUSION_DRAFT: DiscoveryExclusionDraft = {
  scope: "global",
  projectId: "",
  targetType: "domain",
  target: "",
  reason: "",
  expiresAt: ""
};

export function canManageDiscoveryExclusions(role?: DiscoveryRole | null) {
  return role === "admin" || role === "operator";
}

export function buildDiscoveryExclusionCreatePayload(
  draft: DiscoveryExclusionDraft
): DiscoveryExclusionCreatePayload {
  const projectId = draft.projectId.trim();
  const target = draft.target.trim();
  const reason = validateReason(draft.reason);

  if (draft.scope === "project" && !projectId) {
    throw new Error("Выберите проект для проектного исключения");
  }
  if (!target) throw new Error("Укажите домен или URL для исключения");

  if (draft.targetType === "domain") {
    const domain = normalizeDiscoveryExclusionDomain(target);
    return {
      scope: draft.scope,
      ...(draft.scope === "project" ? { projectId } : {}),
      domain,
      reason,
      expiresAt: expiryInputToIso(draft.expiresAt)
    };
  } else {
    if (target.length > 2_048) throw new Error("URL не должен превышать 2048 символов");
    let parsed: URL;
    try {
      parsed = new URL(target);
    } catch {
      throw new Error("Укажите корректный URL с http:// или https://");
    }
    if (!["http:", "https:"].includes(parsed.protocol) || !parsed.hostname) {
      throw new Error("Укажите корректный URL с http:// или https://");
    }
  }

  return {
    scope: draft.scope,
    ...(draft.scope === "project" ? { projectId } : {}),
    url: target,
    reason,
    expiresAt: expiryInputToIso(draft.expiresAt)
  };
}

/**
 * Keeps the browser contract aligned with Discovery's public-host boundary.
 * URL parsing supplies IDN-to-punycode canonicalization, while the explicit
 * syntax checks prevent a path, port or credentials from being reinterpreted
 * as part of a hostname.
 */
export function normalizeDiscoveryExclusionDomain(value: string): string {
  const input = value.trim();
  if (!input || input.length > 1_024 || /\s/.test(input)) throw domainOnlyError();
  if (/[\\/?#@%]/.test(input) || /^[a-z][a-z\d+.-]*:/i.test(input)) throw domainOnlyError();

  const bracketedIpv6 = input.startsWith("[");
  if (bracketedIpv6) {
    if (!/^\[[0-9a-f:.]+\]$/i.test(input)) throw domainOnlyError();
  } else if (input.includes(":")) {
    // A colon outside bracketed IPv6 is always a port or malformed user input.
    throw domainOnlyError();
  }

  let parsed: URL;
  try {
    parsed = new URL(`https://${input}`);
  } catch {
    throw domainOnlyError();
  }
  if (parsed.username || parsed.password || parsed.port || parsed.pathname !== "/" || parsed.search || parsed.hash) {
    throw domainOnlyError();
  }

  const hostname = parsed.hostname.toLowerCase();
  const unwrapped = hostname.replace(/^\[|\]$/g, "");
  if (isIpv4Literal(unwrapped)) {
    if (!isPublicIpv4(unwrapped)) throw publicHostError();
    return unwrapped;
  }
  if (unwrapped.includes(":")) {
    if (!isPublicIpv6(unwrapped)) throw publicHostError();
    return hostname;
  }

  if (
    hostname === "localhost" || hostname.endsWith(".localhost") ||
    hostname === "local" || hostname.endsWith(".local") ||
    hostname === "metadata.google.internal"
  ) {
    throw publicHostError();
  }
  if (hostname.length > 253 || hostname.startsWith(".") || hostname.endsWith(".")) throw domainOnlyError();
  const labels = hostname.split(".");
  if (labels.some((label) => !/^[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?$/i.test(label))) throw domainOnlyError();

  // The API applies the same canonical www-prefix removal before persistence.
  return hostname.replace(/^www\./, "");
}

export function buildDiscoveryExclusionUpdatePayload(
  reasonValue: string,
  expiresAtValue: string
): DiscoveryExclusionUpdatePayload {
  return {
    reason: validateReason(reasonValue),
    expiresAt: expiryInputToIso(expiresAtValue)
  };
}

export function discoveryExclusionExpiryState(
  expiresAt?: string | null,
  now = Date.now()
): DiscoveryExclusionExpiryState {
  if (!expiresAt) return "permanent";
  const timestamp = Date.parse(expiresAt);
  if (!Number.isFinite(timestamp)) return "expired";
  return timestamp <= now ? "expired" : "active";
}

export function expiryInputToIso(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  const date = new Date(trimmed);
  if (Number.isNaN(date.getTime())) throw new Error("Укажите корректную дату окончания исключения");
  return date.toISOString();
}

export function expiryIsoToInput(value?: string | null): string {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  const local = new Date(date.getTime() - date.getTimezoneOffset() * 60_000);
  return local.toISOString().slice(0, 16);
}

export function exclusionExpiryPreset(days: number, now = Date.now()): string {
  if (!Number.isInteger(days) || days < 1 || days > 3_650) {
    throw new Error("Срок исключения должен быть от 1 до 3650 дней");
  }
  return expiryIsoToInput(new Date(now + days * 86_400_000).toISOString());
}

function validateReason(value: string) {
  const reason = value.trim();
  if (!reason) throw new Error("Укажите причину исключения");
  if (reason.length > 1_000) throw new Error("Причина не должна превышать 1000 символов");
  return reason;
}

function domainOnlyError() {
  return new Error("Для домена укажите только имя хоста без протокола, пути, порта и учётных данных");
}

function publicHostError() {
  return new Error("Укажите публичное имя хоста; localhost, local и частные IP-адреса запрещены");
}

function isIpv4Literal(value: string) {
  const octets = value.split(".");
  return octets.length === 4 && octets.every((octet) => /^\d{1,3}$/.test(octet) && Number(octet) <= 255);
}

function isPublicIpv4(address: string) {
  const [a, b, c] = address.split(".").map(Number);
  if (a === 0 || a === 10 || a === 127 || a >= 224) return false;
  if (a === 100 && b >= 64 && b <= 127) return false;
  if (a === 169 && b === 254) return false;
  if (a === 172 && b >= 16 && b <= 31) return false;
  if (a === 192 && (b === 168 || b === 0 && (c === 0 || c === 2) || b === 88 && c === 99)) return false;
  if (a === 198 && (b === 18 || b === 19 || b === 51 && c === 100)) return false;
  if (a === 203 && b === 0 && c === 113) return false;
  return true;
}

function isPublicIpv6(address: string) {
  const words = parseIpv6Words(address);
  if (!words) return false;
  if (words.every((word) => word === 0)) return false;
  if (words.slice(0, 7).every((word) => word === 0) && words[7] === 1) return false;
  if ((words[0] & 0xe000) !== 0x2000) return false;
  if ((words[0] & 0xfe00) === 0xfc00) return false;
  if ((words[0] & 0xffc0) === 0xfe80) return false;
  if ((words[0] & 0xff00) === 0xff00) return false;
  if (words[0] === 0x2001 && words[1] < 0x0200) return false;
  if (words[0] === 0x2001 && words[1] === 0x0db8) return false;

  if (words[0] === 0x2002) {
    return isPublicIpv4(`${words[1] >>> 8}.${words[1] & 255}.${words[2] >>> 8}.${words[2] & 255}`);
  }
  const embedded = ipv4EmbeddedInIpv6(words);
  return embedded ? isPublicIpv4(embedded) : true;
}

function parseIpv6Words(address: string): number[] | undefined {
  const halves = address.split("::");
  if (halves.length > 2) return undefined;
  const left = halves[0] ? halves[0].split(":") : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const missing = 8 - left.length - right.length;
  if (missing < 0 || halves.length === 1 && missing !== 0 || halves.length === 2 && missing < 1) return undefined;
  const words = [...left, ...Array.from({ length: missing }, () => "0"), ...right]
    .map((word) => /^[0-9a-f]{1,4}$/i.test(word) ? Number.parseInt(word, 16) : Number.NaN);
  return words.length === 8 && words.every(Number.isInteger) ? words : undefined;
}

function ipv4EmbeddedInIpv6(words: number[]) {
  const mapped = words.slice(0, 5).every((word) => word === 0) && words[5] === 0xffff;
  const compatible = words.slice(0, 6).every((word) => word === 0);
  if (!mapped && !compatible) return undefined;
  return `${words[6] >>> 8}.${words[6] & 255}.${words[7] >>> 8}.${words[7] & 255}`;
}
