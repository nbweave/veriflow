import { afterEach, describe, expect, it, vi } from "vitest";
import { IntegrationChecksService } from "./integration-checks.service";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("IntegrationChecksService secret boundary", () => {
  it("does not expose API keys or credential-bearing base URLs in status details", async () => {
    const key = "CANARY_OPENAI_API_KEY_123456";
    const baseUrl = "https://canary-user:CANARY-BASE-PASSWORD@openai.example/v1";
    vi.stubGlobal("fetch", vi.fn(async () => {
      throw new Error(`request failed for ${baseUrl}/models Authorization: Bearer ${key}`);
    }));
    const config = {
      get: (name: string, fallback?: string) => {
        if (name === "OPENAI_API_KEY") return key;
        if (name === "OPENAI_API_BASE_URL") return baseUrl;
        return fallback;
      }
    };

    const results = await new IntegrationChecksService(config as never).checkAll();
    const serialized = JSON.stringify(results);
    expect(results.find((result) => result.name === "OpenAI")?.status).toBe("failed");
    expect(serialized).not.toContain(key);
    expect(serialized).not.toContain("CANARY-BASE-PASSWORD");
    expect(serialized).not.toContain("canary-user");
  });
});
