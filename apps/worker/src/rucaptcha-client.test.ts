import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildRuCaptchaTask, solveCaptcha, type CaptchaProviderCheckpoint, type CaptchaSolveInput } from "./captcha-client";

const config = { ruCaptchaApiKey: "fixture-rucaptcha-key" };
const websiteURL = "https://fixture.example/register";
const websiteKey = "fixture-site-key";
function png(width = 120, height = 160) {
  const image = Buffer.alloc(24);
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(image);
  image.writeUInt32BE(width, 16); image.writeUInt32BE(height, 20);
  return image.toString("base64");
}
const imageBase64 = png();
const task = "Select all images with blue squares.";
const grid = { kind: "image_grid_click", grid: "3x3", imageBase64, task } as const;
const response = (body: unknown) => new Response(JSON.stringify(body));

describe("RuCaptcha documented task contracts", () => {
  it.each([
    [{ kind: "turnstile", websiteURL, websiteKey }, { type: "TurnstileTaskProxyless", websiteURL, websiteKey }],
    [{ kind: "recaptcha_v2", websiteURL, websiteKey, isInvisible: true, recaptchaDataSValue: "observed-s" }, { type: "RecaptchaV2TaskProxyless", isInvisible: true, recaptchaDataSValue: "observed-s" }],
    [{ kind: "recaptcha_v2_enterprise", websiteURL, websiteKey, recaptchaDataSValue: "observed-s" }, { type: "RecaptchaV2EnterpriseTaskProxyless", enterprisePayload: { s: "observed-s" } }],
    [{ kind: "recaptcha_v3", websiteURL, websiteKey, action: "register", minScore: 0.7, isEnterprise: true }, { type: "RecaptchaV3TaskProxyless", pageAction: "register", minScore: 0.7, isEnterprise: true }],
    [{ kind: "recaptcha_click", grid: "4x4", imageBase64, task }, { type: "GridTask", rows: 4, columns: 4, comment: task }],
    [grid, { type: "GridTask", rows: 3, columns: 3, comment: task }],
    [{ kind: "visual_click_coordinates", width: 120, height: 160, imageBase64, task }, { type: "CoordinatesTask", comment: task, maxClicks: 32 }],
    [{ kind: "image_to_text", imageBase64 }, { type: "ImageToTextTask", body: imageBase64 }],
    [{ kind: "geetest_v3", websiteURL, gt: "fresh-gt", challenge: "fresh-challenge" }, { type: "GeeTestTaskProxyless", gt: "fresh-gt", challenge: "fresh-challenge" }],
    [{ kind: "geetest_v4", websiteURL, gt: "observed-id" }, { type: "GeeTestTaskProxyless", version: 4, initParameters: { captcha_id: "observed-id" } }],
    [{ kind: "funcaptcha", websiteURL, websitePublicKey: "observed-pkey", data: '{"blob":"observed"}' }, { type: "FunCaptchaTaskProxyless", websitePublicKey: "observed-pkey", data: '{"blob":"observed"}' }],
  ] as Array<[CaptchaSolveInput, Record<string, unknown>]>) ("maps $0.kind to its documented method", (input, expected) => {
    const built = buildRuCaptchaTask(input);
    expect(built).toMatchObject(expected);
    expect(built).not.toHaveProperty("imgType");
    if (!["image_to_text", "image_grid_click", "visual_click_coordinates", "recaptcha_click"].includes(input.kind)) expect(built).not.toHaveProperty("body");
  });

  it("preserves the supplied proxy and browser identity without changing task families", () => {
    expect(buildRuCaptchaTask({ kind: "recaptcha_v2", websiteURL, websiteKey, userAgent: "fixture-browser", cookies: "consent=yes",
      proxy: { protocol: "socks5", host: "192.0.2.1", port: 8080, username: "fixture-user", password: "fixture-pass" } })).toMatchObject({
      type: "RecaptchaV2Task", userAgent: "fixture-browser", cookies: "consent=yes", proxyType: "socks5", proxyAddress: "192.0.2.1", proxyPort: 8080,
      proxyLogin: "fixture-user", proxyPassword: "fixture-pass",
    });
  });

  it("keeps v3 proxyless even when the browser uses an HTTPS proxy", () => {
    const input = { kind: "recaptcha_v3", websiteURL, websiteKey, apiDomain: "recaptcha.net",
      proxy: { protocol: "https", host: "proxy.example", port: 443 } } as const;
    expect(buildRuCaptchaTask(input)).toEqual({ type: "RecaptchaV3TaskProxyless", websiteURL, websiteKey,
      minScore: 0.3, apiDomain: "recaptcha.net" });
    expect(() => buildRuCaptchaTask({ ...input, kind: "recaptcha_v2" })).toThrow(/proxy protocol/);
  });

  it.each(["recaptcha_v2", "recaptcha_v2_enterprise", "recaptcha_v3"] as const)("preserves %s apiDomain", (kind) => {
    expect(buildRuCaptchaTask({ kind, websiteURL, websiteKey, apiDomain: "recaptcha.net" })).toHaveProperty("apiDomain", "recaptcha.net");
    expect(() => buildRuCaptchaTask({ kind, websiteURL, websiteKey, apiDomain: "evil.example" } as never)).toThrow(/apiDomain/);
  });

  it("rejects unsupported families, invalid image limits and incompatible score before dispatch", () => {
    expect(() => buildRuCaptchaTask({ kind: "hcaptcha", websiteURL, websiteKey })).toThrow(/incompatible/);
    expect(() => buildRuCaptchaTask({ ...grid, imageBase64: png(1001) })).toThrow(/INPUT_INVALID/);
    expect(() => buildRuCaptchaTask({ kind: "image_to_text", imageBase64: png(601) })).toThrow(/INPUT_INVALID/);
    expect(() => buildRuCaptchaTask({ ...grid, imageBase64: "QUJD" })).toThrow(/INPUT_INVALID/);
    expect(() => buildRuCaptchaTask({ kind: "recaptcha_v3", websiteURL, websiteKey, minScore: 0.5 })).toThrow(/minScore/);
    expect(() => buildRuCaptchaTask({ kind: "visual_click_coordinates", imageBase64, width: 119, height: 160, task })).toThrow(/bounds differ/);
    expect(() => buildRuCaptchaTask({ ...grid, grid: "3x4", cells: Array.from({ length: 12 }, (_, i) => ({ x: i % 3 * 40, y: Math.floor(i / 3) * 40, width: 30, height: 40 })) })).toThrow(/uniform raster/);
  });
});

describe("RuCaptcha native balance guard", () => {
  it("binds the balance window to one account and refuses a changed credential before createTask", async () => {
    const directory = await mkdtemp(join(tmpdir(), "ru-budget-test-"));
    const captchaBudgetStatePath = join(directory, "budget.json");
    const bounded = { ...config, captchaBudgetMaxPercent: 50, captchaBudgetSafetyPercent: 2, captchaBudgetStatePath };
    const fetchMock = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(response({ errorId: 0, balance: 10 }))
      .mockResolvedValueOnce(response({ errorId: 0, taskId: 123 }))
      .mockResolvedValueOnce(response({ errorId: 0, status: "ready", solution: { click: [1] }, cost: "0.123" }))
      .mockResolvedValueOnce(response({ errorId: 0, balance: 9.9 }))
      .mockResolvedValueOnce(response({ errorId: 0, balance: 1000 }));
    try {
      const solved = await solveCaptcha({ ...grid, timeoutMs: 10_000 }, bounded);
      expect(solved).not.toHaveProperty("cost");
      const serialized = await readFile(captchaBudgetStatePath, "utf8");
      expect(serialized).not.toContain(config.ruCaptchaApiKey);
      expect(JSON.parse(serialized).providers.rucaptcha).toMatchObject({ baselineBalance: 10, lastBalance: 9.9, accountFingerprint: expect.stringMatching(/^[a-f0-9]{64}$/u) });
      await expect(solveCaptcha(grid, { ...bounded, ruCaptchaApiKey: "different-fixture-account" })).rejects.toMatchObject({ errorCode: "CAPTCHA_BUDGET_ACCOUNT_MISMATCH", dispatchState: "NOT_DISPATCHED" });
      expect(fetchMock.mock.calls.filter(c => String(c[0]).endsWith("/createTask"))).toHaveLength(1);
    } finally { vi.restoreAllMocks(); await rm(directory, { recursive: true, force: true }); }
  });
});

describe("RuCaptcha bounded provider lifecycle", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  it.each([
    [{ kind: "turnstile", websiteURL, websiteKey }, { token: "answer-token" }, { token: "answer-token" }],
    [{ kind: "recaptcha_v2", websiteURL, websiteKey }, { gRecaptchaResponse: "answer-token" }, { token: "answer-token" }],
    [{ kind: "recaptcha_v2_enterprise", websiteURL, websiteKey }, { gRecaptchaResponse: "enterprise-token" }, { token: "enterprise-token" }],
    [{ kind: "recaptcha_v3", websiteURL, websiteKey }, { gRecaptchaResponse: "v3-token" }, { token: "v3-token" }],
    [{ kind: "image_to_text", imageBase64 }, { text: "AbC123" }, { token: "AbC123" }],
    [grid, { click: [1, 9] }, { kind: "image_grid_click", solution: { answer: [true, false, false, false, false, false, false, false, true] } }],
    [{ kind: "recaptcha_click", grid: "3x3", imageBase64, task }, { click: [1, 9] }, { kind: "recaptcha_click", solution: { answer: [true, false, false, false, false, false, false, false, true] } }],
    [{ kind: "visual_click_coordinates", width: 120, height: 160, imageBase64, task }, { coordinates: [{ x: 20, y: 30 }] }, { kind: "visual_click_coordinates", solution: { points: [{ x: 20, y: 30 }] } }],
  ] as Array<[CaptchaSolveInput, Record<string, unknown>, Record<string, unknown>]>) ("parses $0.kind without inventing USD cost", async (input, solution, expected) => {
    const checkpoints: CaptchaProviderCheckpoint[] = [];
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(response({ errorId: 0, taskId: 123 }))
      .mockResolvedValueOnce(response({ errorId: 0, status: "ready", solution, cost: "0.123" }));
    const pending = solveCaptcha({ ...input, provider: "rucaptcha", allowFallback: false, onProviderCheckpoint: async (p) => { checkpoints.push(p); } }, config);
    const assertion = expect(pending).resolves.toEqual({ provider: "rucaptcha", taskId: 123, ...expected });
    await vi.advanceTimersByTimeAsync(2_000); await assertion;
    expect(checkpoints.map(p => p.phase)).toEqual(["ATTEMPT_STARTED", "TASK_DISPATCH_STARTED", "TASK_CREATED", "ATTEMPT_FINISHED"]);
    expect(fetchMock.mock.calls.map(call => call[0])).toEqual(["https://api.rucaptcha.com/createTask", "https://api.rucaptcha.com/getTaskResult"]);
  });

  it("waits two seconds initially and five seconds between same-task polls, with bounded network retries", async () => {
    const times: number[] = [];
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, request) => {
      times.push(Date.now());
      if (times.length === 1) return response({ errorId: 0, taskId: 123 });
      expect(JSON.parse(String(request?.body)).taskId).toBe(123);
      if (times.length === 2) throw new Error("fetch failed");
      if (times.length === 3) return response({ errorId: 0, status: "processing" });
      return response({ errorId: 0, status: "ready", solution: { click: [1] } });
    });
    const pending = solveCaptcha({ ...grid, provider: "rucaptcha", pollIntervalMs: 1 }, config);
    await vi.advanceTimersByTimeAsync(12_000); await pending;
    expect(times.slice(1).map((time, i) => time - times[i]!)).toEqual([2_000, 5_000, 5_000]);
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it.each(["network", "invalid-json", "missing-error-id", "fractional-error-id", "unsafe-error-id", "missing-error-code", "contradictory-task"]) ("never retries an ambiguous create: %s", async (variant) => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      if (variant === "network") throw new Error("fetch failed");
      if (variant === "invalid-json") return new Response("bad JSON");
      if (variant === "fractional-error-id") return response({ errorId: 0.5, errorCode: "ERROR_ZERO_BALANCE" });
      if (variant === "unsafe-error-id") return response({ errorId: Number.MAX_SAFE_INTEGER + 1, errorCode: "ERROR_ZERO_BALANCE" });
      if (variant === "missing-error-code") return response({ errorId: 1 });
      return response(variant === "contradictory-task" ? { errorId: 12, errorCode: "ERROR_CAPTCHA_UNSOLVABLE", taskId: 456 } : {});
    });
    await expect(solveCaptcha({ kind: "recaptcha_v2", websiteURL, websiteKey, provider: "rucaptcha" }, { ...config, capMonsterApiKey: "cm-fixture" }))
      .rejects.toMatchObject({ dispatchState: "AMBIGUOUS", ...(variant === "contradictory-task" ? { taskId: 456 } : {}) });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("records explicit no-task rejection, and exposes only a bounded code instead of credential echoes", async () => {
    const checkpoints: CaptchaProviderCheckpoint[] = [];
    vi.spyOn(globalThis, "fetch").mockResolvedValue(response({ errorId: 1, errorCode: "ERROR_WRONG_USER_KEY", errorDescription: config.ruCaptchaApiKey }));
    const error = await solveCaptcha({ ...grid, onProviderCheckpoint: async p => { checkpoints.push(p); } }, config).catch(e => e);
    expect(error).toMatchObject({ dispatchState: "NOT_DISPATCHED", classification: "configuration", retryable: false });
    expect(error.message).not.toContain(config.ruCaptchaApiKey);
    expect(checkpoints.map(p => p.phase)).toContain("TASK_NOT_CREATED");
  });

  it("does not send generic grids or coordinates to Cap.Guru", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch");
    for (const input of [grid, { kind: "visual_click_coordinates", imageBase64, width: 120, height: 160, task }] as const) {
      await expect(solveCaptcha({ ...input, provider: "capguru", allowFallback: false }, { capGuruApiKey: "cg-fixture", ...config })).rejects.toThrow(/does not document/);
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
