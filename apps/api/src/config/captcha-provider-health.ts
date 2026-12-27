import type { CaptchaProvider } from "@veriflow/shared";
import { redactSensitiveText } from "../common/redaction";

export type CaptchaProviderId = CaptchaProvider;
export type CaptchaProviderStatus = "missing" | "ok" | "failed";

export interface CaptchaProviderHealth {
  provider: CaptchaProviderId;
  name: "CapMonster" | "Cap.Guru" | "RuCaptcha";
  status: CaptchaProviderStatus;
  detail?: string;
  balance?: string;
}

export interface CaptchaProviderConfig {
  capMonsterApiKey?: string;
  capMonsterBaseUrl?: string;
  capGuruApiKey?: string;
  capGuruBaseUrl?: string;
  ruCaptchaApiKey?: string;
  ruCaptchaBaseUrl?: string;
}

export interface CaptchaProviderHealthSummary {
  capMonster: CaptchaProviderHealth;
  capGuru: CaptchaProviderHealth;
  ruCaptcha?: CaptchaProviderHealth;
}

export const CAPTCHA_BALANCE_UNAVAILABLE = "captcha_balance_unavailable";

export function hasPositiveFiniteCaptchaBalance(balance: unknown): balance is string | number {
  if (typeof balance !== "string" && typeof balance !== "number") return false;
  if (typeof balance === "string") {
    const normalized = balance.trim();
    if (!/^(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(normalized)) return false;
  }
  const amount = Number(balance);
  return Number.isFinite(amount) && amount > 0;
}

export async function checkCaptchaProviders(config: CaptchaProviderConfig): Promise<CaptchaProviderHealthSummary> {
  const [capMonster, capGuru, ruCaptcha] = await Promise.all([checkCapMonster(config), checkCapGuru(config), checkRuCaptcha(config)]);
  return { capMonster, capGuru, ruCaptcha };
}

export async function checkRuCaptcha(config: CaptchaProviderConfig): Promise<CaptchaProviderHealth> {
  const base = { provider: "rucaptcha" as const, name: "RuCaptcha" as const };
  const key = config.ruCaptchaApiKey;
  if (!key) return { ...base, status: "missing" };
  try {
    const response = await fetchWithTimeout(`${normalizeBaseUrl(config.ruCaptchaBaseUrl ?? "https://api.rucaptcha.com")}/getBalance`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ clientKey: key }), redirect: "error",
    });
    if (!response.ok) return { ...base, status: "failed", detail: `HTTP ${response.status}` };
    const body = await response.json() as { errorId?: unknown; errorCode?: unknown; balance?: unknown };
    if (!body || body.errorId !== 0) return { ...base, status: "failed", detail: safeProviderDetail(
      typeof body?.errorCode === "string" && /^ERROR_[A-Z0-9_]{1,100}$/u.test(body.errorCode) ? body.errorCode : "provider_response_invalid", [key]) };
    if (!hasPositiveFiniteCaptchaBalance(body.balance)) return { ...base, status: "failed", detail: CAPTCHA_BALANCE_UNAVAILABLE };
    return { ...base, status: "ok", balance: String(body.balance), detail: `balance=${body.balance}; currency=provider_native_unverified` };
  } catch {
    return { ...base, status: "failed", detail: "provider_network_or_response_error" };
  }
}

export async function checkCapMonster(config: CaptchaProviderConfig): Promise<CaptchaProviderHealth> {
  const key = config.capMonsterApiKey;
  if (!key) return { provider: "capmonster", name: "CapMonster", status: "missing" };
  const baseUrl = normalizeBaseUrl(config.capMonsterBaseUrl ?? "https://api.capmonster.cloud");

  try {
    const response = await fetchWithTimeout(`${baseUrl}/getBalance`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ clientKey: key })
    });
    const body = (await response.json().catch(() => ({}))) as { errorId?: number; errorCode?: string; errorDescription?: string; balance?: number };
    if (!response.ok) return { provider: "capmonster", name: "CapMonster", status: "failed", detail: `HTTP ${response.status}` };
    if (body.errorId && body.errorId !== 0) {
      return {
        provider: "capmonster",
        name: "CapMonster",
        status: "failed",
        detail: safeProviderDetail(body.errorCode ?? body.errorDescription ?? "provider_error", [key])
      };
    }

    if (!hasPositiveFiniteCaptchaBalance(body.balance)) {
      return {
        provider: "capmonster",
        name: "CapMonster",
        status: "failed",
        detail: CAPTCHA_BALANCE_UNAVAILABLE
      };
    }
    const balance = String(body.balance);
    return {
      provider: "capmonster",
      name: "CapMonster",
      status: "ok",
      balance,
      detail: balance ? `balance=${balance}` : undefined
    };
  } catch (error) {
    return { provider: "capmonster", name: "CapMonster", status: "failed", detail: safeProviderDetail(error, [key]) };
  }
}

export async function checkCapGuru(config: CaptchaProviderConfig): Promise<CaptchaProviderHealth> {
  const key = config.capGuruApiKey;
  if (!key) return { provider: "capguru", name: "Cap.Guru", status: "missing" };
  const baseUrl = normalizeBaseUrl(config.capGuruBaseUrl ?? "https://api2.cap.guru");

  try {
    const url = new URL(`${baseUrl}/res.php`);
    url.searchParams.set("key", key);
    url.searchParams.set("action", "getbalance");
    url.searchParams.set("json", "1");
    const response = await fetchWithTimeout(url);
    const text = await response.text();
    if (!response.ok) return { provider: "capguru", name: "Cap.Guru", status: "failed", detail: `HTTP ${response.status}` };

    const parsed = parseCapGuruBalance(text);
    if (!parsed.ok) return { provider: "capguru", name: "Cap.Guru", status: "failed", detail: safeProviderDetail(parsed.error ?? "provider_error", [key]) };
    if (!hasPositiveFiniteCaptchaBalance(parsed.balance)) {
      return {
        provider: "capguru",
        name: "Cap.Guru",
        status: "failed",
        detail: CAPTCHA_BALANCE_UNAVAILABLE
      };
    }
    return {
      provider: "capguru",
      name: "Cap.Guru",
      status: "ok",
      balance: parsed.balance,
      detail: parsed.balance ? `balance=${parsed.balance}` : undefined
    };
  } catch (error) {
    return { provider: "capguru", name: "Cap.Guru", status: "failed", detail: safeProviderDetail(error, [key]) };
  }
}

export function captchaConfigFromEnv(env: NodeJS.ProcessEnv = process.env): CaptchaProviderConfig {
  return {
    capMonsterApiKey: env.CAPMONSTER_API_KEY,
    capMonsterBaseUrl: env.CAPMONSTER_API_BASE_URL,
    capGuruApiKey: env.CAPGURU_API_KEY,
    capGuruBaseUrl: env.CAPGURU_API_BASE_URL,
    ruCaptchaApiKey: env.RUCAPTCHA_API_KEY,
    ruCaptchaBaseUrl: env.RUCAPTCHA_API_BASE_URL,
  };
}

function parseCapGuruBalance(text: string): { ok: boolean; balance?: string; error?: string } {
  try {
    const decoded = JSON.parse(text) as unknown;
    if (typeof decoded === "number" || typeof decoded === "string") {
      return { ok: true, balance: String(decoded) };
    }
    const body = (decoded && typeof decoded === "object" ? decoded : {}) as {
      status?: number | string;
      request?: string | number;
      error_text?: string;
    };
    if (body.status === 1 || body.status === "1") return { ok: true, balance: String(body.request ?? "") };
    if (body.error_text || body.request) return { ok: false, error: String(body.error_text || body.request) };
  } catch {
    const trimmed = text.trim();
    if (trimmed && Number.isFinite(Number(trimmed))) return { ok: true, balance: trimmed };
    if (trimmed) return { ok: false, error: trimmed.slice(0, 120) };
  }
  return { ok: false };
}

async function fetchWithTimeout(url: string | URL, options: RequestInit = {}) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15_000);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timeout);
  }
}

function normalizeBaseUrl(input: string) {
  return input.replace(/\/$/, "");
}

function safeProviderDetail(input: unknown, secrets: Array<string | undefined>) {
  let detail = input instanceof Error ? input.message : String(input);
  for (const secret of secrets) {
    if (secret) detail = detail.split(secret).join("[REDACTED]");
  }
  detail = redactSensitiveText(detail).replace(/[\r\n]+/g, " ").trim();
  return detail ? detail.slice(0, 240) : "provider_error";
}
