import { describe, expect, it, vi } from "vitest";
import type { WorkerJobPayload } from "../api-client";
import type { WorkerConfig } from "../config";
import { resolveDescription, resolvePlacementTitle, resolveSourceReferenceLabel } from "./content-generator";

const configWithoutOpenAi: WorkerConfig = {
  redisUrl: "redis://localhost:6379",
  apiBaseUrl: "http://localhost:4000/api",
  callbackToken: "test",
  concurrency: 1,
  artifactsDir: "/tmp/veriflow-test-artifacts",
  heartbeatFile: "/tmp/veriflow-worker-test-heartbeat.json",
  heartbeatIntervalMs: 10_000,
  heartbeatMaxAgeMs: 45_000,
  capMonsterBaseUrl: "https://api.capmonster.cloud",
  capGuruBaseUrl: "https://api.cap.guru"
};

describe("content generator language hints", () => {
  it("does not call OpenAI from worker scenario content generation", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    await resolveDescription(configWithoutOpenAi, buildJob("https://example.com/"));
    expect(fetchSpy).not.toHaveBeenCalled(); fetchSpy.mockRestore();
  });
  it("does not generate or reuse a description for a site without description support", async () => {
    const job = buildJob("https://example.com/");
    job.site.supportsDescription = false;
    job.targetLink = {
      url: "https://example.com/",
      description: "must not be used",
      linkFormat: "plain_url"
    };
    const fetchSpy = vi.spyOn(globalThis, "fetch");

    await expect(resolveDescription(configWithoutOpenAi, job)).resolves.toBe("");
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });

  it("uses Azerbaijani copy for /az target path", async () => {
    const job = buildJob("https://promo-fixture-a.example/az/");

    expect(resolvePlacementTitle(job)).toBe("promo-fixture-a.example haqqinda qeydlər");
    expect(resolveSourceReferenceLabel(job)).toBe("Mənbə URL-i ictimai istinad üçün saxlanıldı");
    await expect(resolveDescription(configWithoutOpenAi, job)).resolves.toContain("Bu qisa qeyd");
  });

  it("uses Portuguese copy for /pt target path", async () => {
    const job = buildJob("https://promo-fixture-a.example/pt/");

    expect(resolvePlacementTitle(job)).toBe("Notas sobre promo-fixture-a.example");
    expect(resolveSourceReferenceLabel(job)).toBe("URL de origem salvo para referencia publica");
    await expect(resolveDescription(configWithoutOpenAi, job)).resolves.toContain("Esta breve nota");
  });

  it("uses Turkish copy for Turkish domain signals", async () => {
    const job = buildJob("https://giris-fixture.example/");

    expect(resolvePlacementTitle(job)).toBe("giris-fixture.example notları");
    expect(resolveSourceReferenceLabel(job)).toBe("Kaynak URL herkese açık referans için kaydedildi");
    await expect(resolveDescription(configWithoutOpenAi, job)).resolves.toContain("Bu kısa not");
  });

  it("keeps Russian copy for Cyrillic target signals", async () => {
    const job = buildJob("https://example.com/", "пример сайта");

    expect(resolvePlacementTitle(job)).toBe("Заметки о пример сайта");
    expect(resolveSourceReferenceLabel(job)).toBe("Исходный URL сохранен для публичной справки");
    await expect(resolveDescription(configWithoutOpenAi, job)).resolves.toContain("Краткая заметка");
  });
});

function buildJob(targetUrl: string, anchor?: string): WorkerJobPayload {
  return {
    id: "job-1",
    executorType: "playwright",
    fallbackAction: "none",
    attempt: 0,
    maxAttempts: 1,
    timeoutSeconds: 60,
    project: {
      id: "project-1",
      number: "AUTO-1",
      targetUrl
    },
    site: {
      id: "site-1",
      domain: "placement.example",
      url: "https://placement.example",
      supportsAnchor: true,
      supportsDescription: true,
      scenarios: []
    },
    targetLink: anchor
      ? {
          url: targetUrl,
          anchor,
          linkFormat: "anchor_html"
        }
      : null
  };
}
