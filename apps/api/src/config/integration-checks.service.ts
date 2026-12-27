import { Injectable } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { redactSensitiveText } from "../common/redaction";
import { checkCapGuru, checkCapMonster, checkRuCaptcha } from "./captcha-provider-health";

export type IntegrationStatus = "missing" | "ok" | "failed";

export interface IntegrationCheckResult {
  name: "OpenAI" | "Ahrefs" | "Serper" | "CapMonster" | "Cap.Guru" | "RuCaptcha";
  status: IntegrationStatus;
  detail?: string;
  checkedAt: string;
}

@Injectable()
export class IntegrationChecksService {
  constructor(private readonly config: ConfigService) {}

  async checkAll(): Promise<IntegrationCheckResult[]> {
    const results = await Promise.all([this.checkOpenAI(), this.checkAhrefs(), this.checkSerper(), this.checkCapMonster(), this.checkCapGuru(), this.checkRuCaptcha()]);
    return results.map((result) => ({ ...result, checkedAt: new Date().toISOString() }));
  }

  private async checkAhrefs(): Promise<Omit<IntegrationCheckResult, "checkedAt">> {
    const key = this.config.get<string>("AHREFS_API_KEY");
    if (!key) return { name: "Ahrefs", status: "missing" };
    return { name: "Ahrefs", status: "ok", detail: "key configured; live quota check skipped" };
  }

  private async checkRuCaptcha(): Promise<Omit<IntegrationCheckResult, "checkedAt">> {
    const result = await checkRuCaptcha({ ruCaptchaApiKey: this.config.get<string>("RUCAPTCHA_API_KEY"),
      ruCaptchaBaseUrl: this.config.get<string>("RUCAPTCHA_API_BASE_URL", "https://api.rucaptcha.com") });
    return { name: "RuCaptcha", status: result.status, detail: result.detail };
  }

  private async checkSerper(): Promise<Omit<IntegrationCheckResult, "checkedAt">> {
    const key = this.config.get<string>("SERPER_API_KEY");
    if (!key) return { name: "Serper", status: "missing" };
    return { name: "Serper", status: "ok", detail: "key configured; live search check skipped" };
  }

  private async checkOpenAI(): Promise<Omit<IntegrationCheckResult, "checkedAt">> {
    const key = this.config.get<string>("OPENAI_API_KEY");
    if (!key) return { name: "OpenAI", status: "missing" };
    const baseUrl = this.config.get<string>("OPENAI_API_BASE_URL", "https://api.openai.com/v1").replace(/\/$/, "");

    try {
      const response = await this.fetchWithTimeout(`${baseUrl}/models`, {
        headers: { authorization: `Bearer ${key}` }
      });
      if (!response.ok) return { name: "OpenAI", status: "failed", detail: `HTTP ${response.status}` };
      return { name: "OpenAI", status: "ok" };
    } catch (error) {
      return { name: "OpenAI", status: "failed", detail: safeIntegrationDetail(error, [key]) };
    }
  }

  private async checkCapMonster(): Promise<Omit<IntegrationCheckResult, "checkedAt">> {
    const key = this.config.get<string>("CAPMONSTER_API_KEY");
    const baseUrl = this.config.get<string>("CAPMONSTER_API_BASE_URL", "https://api.capmonster.cloud").replace(/\/$/, "");
    const result = await checkCapMonster({ capMonsterApiKey: key, capMonsterBaseUrl: baseUrl });
    return { name: "CapMonster", status: result.status, detail: result.detail };
  }

  private async checkCapGuru(): Promise<Omit<IntegrationCheckResult, "checkedAt">> {
    const key = this.config.get<string>("CAPGURU_API_KEY");
    const baseUrl = this.config.get<string>("CAPGURU_API_BASE_URL", "https://api2.cap.guru").replace(/\/$/, "");
    const result = await checkCapGuru({ capGuruApiKey: key, capGuruBaseUrl: baseUrl });
    return { name: "Cap.Guru", status: result.status, detail: result.detail };
  }

  private async fetchWithTimeout(url: string | URL, options: RequestInit = {}) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 15_000);
    try {
      return await fetch(url, { ...options, signal: controller.signal });
    } finally {
      clearTimeout(timeout);
    }
  }

}

function safeIntegrationDetail(error: unknown, secrets: Array<string | undefined>) {
  let detail = error instanceof Error ? error.message : String(error);
  for (const secret of secrets) {
    if (secret) detail = detail.split(secret).join("[REDACTED]");
  }
  detail = redactSensitiveText(detail).replace(/[\r\n]+/g, " ").trim();
  return detail ? detail.slice(0, 240) : "connection check failed";
}
