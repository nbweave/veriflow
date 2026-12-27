export const CAPTCHA_OR_BOT_CHALLENGE_SELECTOR = [
  "iframe[src*='captcha']",
  "iframe[title*='captcha' i]",
  "iframe[src*='challenges.cloudflare.com']",
  ".cf-turnstile",
  "img[src*='captcha' i]",
  "input[name='captcha' i]",
  "*:text-is('Verify you are human')",
  "*:text-is('Checking your browser')",
  "*:text-is('Just a moment')"
].join(", ");

export function arrayValue(input: unknown): unknown[] {
  return Array.isArray(input) ? input : [];
}

export function normalizePath(input: string) {
  const normalized = `/${input.split("/").filter(Boolean).join("/")}`.toLowerCase();
  return normalized === "/" ? "/" : normalized.replace(/\/$/, "");
}

export function exactEvidenceField(input: Record<string, unknown> | null) {
  const selector = stringValue(input?.selector);
  return selector && input?.source === "authenticated_evidence" ? { selector } : null;
}

export function firstObservedOwnProfileUrl(input: unknown, username: string, baseUrl: string) {
  if (!Array.isArray(input)) return null;
  const normalizedUsername = username.toLowerCase();
  for (const item of input) {
    const href = stringValue(record(item)?.href);
    if (!href) continue;
    try {
      const url = new URL(href, baseUrl);
      const segments = url.pathname.split("/").map((segment) => decodeURIComponent(segment).toLowerCase()).filter(Boolean);
      if (sameSite(baseUrl, url.toString()) && segments.includes(normalizedUsername)) return url.toString();
    } catch {
      // Ignore malformed historical navigation entries.
    }
  }
  return null;
}

export function sameSite(left: string, right: string) {
  try {
    const leftUrl = new URL(left);
    const rightUrl = new URL(right);
    return ["http:", "https:"].includes(rightUrl.protocol) && (
      leftUrl.hostname === rightUrl.hostname ||
      leftUrl.hostname.endsWith(`.${rightUrl.hostname}`) ||
      rightUrl.hostname.endsWith(`.${leftUrl.hostname}`)
    );
  } catch {
    return false;
  }
}

export function record(input: unknown): Record<string, unknown> | null {
  return input && typeof input === "object" && !Array.isArray(input) ? input as Record<string, unknown> : null;
}

export function stringValue(input: unknown) {
  return typeof input === "string" && input.trim() ? input.trim() : null;
}
