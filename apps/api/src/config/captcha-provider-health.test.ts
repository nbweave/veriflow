import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CAPTCHA_BALANCE_UNAVAILABLE,
  checkCapGuru,
  checkCapMonster,
  checkRuCaptcha,
  hasPositiveFiniteCaptchaBalance
} from "./captcha-provider-health";

describe("captcha provider health", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("checks CapMonster balance without exposing the key", async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ errorId: 0, balance: 12.5 }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(checkCapMonster({ capMonsterApiKey: "secret" })).resolves.toMatchObject({
      provider: "capmonster",
      status: "ok",
      balance: "12.5"
    });
    expect(fetchMock).toHaveBeenCalledWith(
      "https://api.capmonster.cloud/getBalance",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ clientKey: "secret" })
      })
    );
  });

  it("checks Cap.Guru JSON balance", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => textResponse(JSON.stringify({ status: 1, request: "777" }))));

    await expect(checkCapGuru({ capGuruApiKey: "secret" })).resolves.toMatchObject({
      provider: "capguru",
      status: "ok",
      balance: "777"
    });
  });

  it("checks Cap.Guru plaintext balance", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => textResponse("7.25")));

    await expect(checkCapGuru({ capGuruApiKey: "secret" })).resolves.toMatchObject({
      provider: "capguru",
      status: "ok",
      balance: "7.25"
    });
  });

  it.each([0, -1, undefined, null, Number.NaN, Number.POSITIVE_INFINITY])(
    "fails CapMonster closed for a non-positive or invalid balance: %s",
    async (balance) => {
      vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({ errorId: 0, balance })));

      await expect(checkCapMonster({ capMonsterApiKey: "secret" })).resolves.toEqual({
        provider: "capmonster",
        name: "CapMonster",
        status: "failed",
        detail: CAPTCHA_BALANCE_UNAVAILABLE
      });
    }
  );

  it.each(["0", "-1", "", "NaN", "Infinity"])(
    "fails Cap.Guru closed for a non-positive or invalid balance: %s",
    async (request) => {
      vi.stubGlobal("fetch", vi.fn(async () => textResponse(JSON.stringify({ status: 1, request }))));

      const result = await checkCapGuru({ capGuruApiKey: "secret" });
      expect(result.status).toBe("failed");
      expect(result.balance).toBeUndefined();
    }
  );

  it.each(["1", "0.01", 1, 12.5])("recognizes a finite positive balance: %s", (balance) => {
    expect(hasPositiveFiniteCaptchaBalance(balance)).toBe(true);
  });

  it.each([undefined, null, "", " ", "0", 0, "-1", -1, "NaN", Number.NaN, "Infinity", "0x10"])(
    "rejects a non-positive or invalid balance: %s",
    (balance) => {
      expect(hasPositiveFiniteCaptchaBalance(balance)).toBe(false);
    }
  );

  it("reports missing providers", async () => {
    await expect(checkRuCaptcha({})).resolves.toMatchObject({ provider: "rucaptcha", status: "missing" });
    await expect(checkCapMonster({})).resolves.toMatchObject({ provider: "capmonster", status: "missing" });
    await expect(checkCapGuru({})).resolves.toMatchObject({ provider: "capguru", status: "missing" });
  });

  it.each([0, -1, undefined, null, "", "0x10"])("does not advertise RuCaptcha ready for invalid balance %s", async balance => {
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({ errorId: 0, balance })));
    expect((await checkRuCaptcha({ ruCaptchaApiKey: "fixture-key" })).status).toBe("failed");
  });

  it("checks RuCaptcha by JSON POST and labels native balance without inventing USD", async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ errorId: 0, balance: 12.5 }));
    vi.stubGlobal("fetch", fetchMock);
    expect(await checkRuCaptcha({ ruCaptchaApiKey: "fixture-key" })).toMatchObject({ provider: "rucaptcha", status: "ok", balance: "12.5", detail: expect.stringContaining("provider_native_unverified") });
    expect(fetchMock).toHaveBeenCalledWith("https://api.rucaptcha.com/getBalance", expect.objectContaining({ method: "POST", redirect: "error", body: '{"clientKey":"fixture-key"}' }));
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({ errorId: 1, errorDescription: "fixture-key", errorCode: "fixture-key" })));
    expect(JSON.stringify(await checkRuCaptcha({ ruCaptchaApiKey: "fixture-key" }))).not.toContain("fixture-key");
  });

  it("redacts provider keys and credential-bearing URLs from failures", async () => {
    const key = "CANARY_CAPTCHA_API_KEY";
    vi.stubGlobal("fetch", vi.fn(async () => {
      throw new Error(`request https://user:CANARY-PROXY-PASSWORD@captcha.example?key=${key} failed`);
    }));

    const result = await checkCapGuru({ capGuruApiKey: key, capGuruBaseUrl: "https://captcha.example" });
    const serialized = JSON.stringify(result);
    expect(result.status).toBe("failed");
    expect(serialized).not.toContain(key);
    expect(serialized).not.toContain("CANARY-PROXY-PASSWORD");
    expect(serialized).not.toContain("user:");
  });
});

function jsonResponse(body: unknown) {
  return {
    ok: true,
    status: 200,
    json: async () => body
  } as Response;
}

function textResponse(text: string) {
  return {
    ok: true,
    status: 200,
    text: async () => text
  } as Response;
}
