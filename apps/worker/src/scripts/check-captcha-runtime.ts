import { chromium } from "playwright";
import { solveCaptcha, type CaptchaProvider } from "../captcha-client";

const EXPECTED_TEXT = "7319";

async function main() {
  const provider = parseProvider(process.env.CAPTCHA_CANARY_PROVIDER);
  const imageBase64 = await renderOwnedCanaryImage();
  const startedAt = Date.now();
  const result = await solveCaptcha({
    kind: "image_to_text",
    imageBase64,
    provider,
    allowFallback: false,
    timeoutMs: boundedInteger(process.env.CAPTCHA_CANARY_TIMEOUT_MS, 120_000, 10_000, 300_000),
    pollIntervalMs: 2_000
  }, {
    captchaProvider: provider,
    capMonsterApiKey: process.env.CAPMONSTER_API_KEY,
    capMonsterBaseUrl: process.env.CAPMONSTER_API_BASE_URL,
    capGuruApiKey: process.env.CAPGURU_API_KEY,
    capGuruBaseUrl: process.env.CAPGURU_API_BASE_URL,
    ruCaptchaApiKey: process.env.RUCAPTCHA_API_KEY,
    ruCaptchaBaseUrl: process.env.RUCAPTCHA_API_BASE_URL,
    captchaBudgetMaxPercent: optionalPercent(process.env.CAPTCHA_BUDGET_MAX_PERCENT),
    captchaBudgetSafetyPercent: optionalPercent(process.env.CAPTCHA_BUDGET_SAFETY_PERCENT),
    captchaBudgetStatePath: process.env.CAPTCHA_BUDGET_STATE_PATH
  });
  const matched = normalizeAnswer(result.token) === EXPECTED_TEXT;
  const output = {
    checkedAt: new Date().toISOString(),
    provider: result.provider,
    kind: "image_to_text",
    status: matched ? "ok" : "answer_mismatch",
    taskId: result.taskId,
    cost: result.cost,
    durationMs: Date.now() - startedAt
  };
  console.log(JSON.stringify(output));
  if (!matched) process.exitCode = 1;
}

async function renderOwnedCanaryImage() {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 360, height: 140 }, deviceScaleFactor: 1 });
    await page.setContent(`
      <div id="captcha" style="width:320px;height:100px;display:flex;align-items:center;justify-content:center;background:#fff;color:#111;border:4px solid #111;font:700 64px/1 monospace;letter-spacing:18px">${EXPECTED_TEXT}</div>
    `);
    return (await page.locator("#captcha").screenshot({ type: "png" })).toString("base64");
  } finally {
    await browser.close();
  }
}

function parseProvider(value: string | undefined): CaptchaProvider {
  const normalized = value?.trim().toLowerCase() || "capmonster";
  if (normalized !== "capmonster" && normalized !== "capguru" && normalized !== "rucaptcha") {
    throw new Error("CAPTCHA_CANARY_PROVIDER must be capmonster, capguru or rucaptcha");
  }
  return normalized;
}

function normalizeAnswer(value: string) {
  return value.replace(/\s+/g, "").replace(/[^0-9]/g, "");
}

function optionalPercent(value: string | undefined) {
  if (!value?.trim()) return undefined;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0 || parsed > 100) throw new Error("CAPTCHA budget percent is invalid");
  return parsed;
}

function boundedInteger(value: string | undefined, fallback: number, minimum: number, maximum: number) {
  if (!value?.trim()) return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < minimum || parsed > maximum) throw new Error("CAPTCHA canary timeout is invalid");
  return parsed;
}

void main().catch((error) => {
  console.error(JSON.stringify({
    checkedAt: new Date().toISOString(),
    status: "failed",
    error: error instanceof Error ? error.message.slice(0, 240) : "unknown_error"
  }));
  process.exitCode = 1;
});
