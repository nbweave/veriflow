import { createServer } from "node:http";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { chromium, type Browser } from "playwright";
import type { CaptchaChallengeArtifact } from "@veriflow/shared";
import { solveCaptcha, type CaptchaSolveInput } from "./captcha-client";
import { ProductionCaptchaChallengeExecutor, trackFulfillmentCaptchaResources } from "./captcha-challenge-executor";

describe("semantic grid provider failure evidence", () => {
  let browser: Browser;
  beforeAll(async () => { browser = await chromium.launch({ headless: true }); });
  afterAll(async () => { await browser.close(); });

  it.each([
    { grid: "3x3", deviceScaleFactor: 1, uneven: false },
    { grid: "3x4", deviceScaleFactor: 1, uneven: false },
    { grid: "3x4", deviceScaleFactor: 2, uneven: false },
    { grid: "3x3", deviceScaleFactor: 1, uneven: true },
  ] as const)("preserves the grid contract for $grid at DPR $deviceScaleFactor (uneven=$uneven)", async ({ grid, deviceScaleFactor, uneven }) => {
    const count = grid === "3x3" ? 9 : 12;
    const cells = Array.from({ length: count }, (_, index) => {
      const width = uneven ? [30, 40, 50][index % 3]! : 40;
      return `<button type="button" style="padding:0;border:0;width:${width}px;height:40px"><img alt="tile ${index}" src="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='${width}' height='40'%3E%3Crect width='${width}' height='40' fill='navy'/%3E%3C/svg%3E"></button>`;
    }).join("");
    const html = `<form method="post" action="/register"><input name="email"><div id="custom-captcha" style="width:120px"><p>Select all images with blue squares.</p><div style="display:grid;grid-template-columns:${uneven ? "30px 40px 50px" : "repeat(3,40px)"}">${cells}</div><button type="button">Verify</button></div><button type="submit">Register</button></form>`;
    const server = createServer((_request, response) => { response.writeHead(200, { "content-type": "text/html" }); response.end(html); });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("fixture address missing");
    const artifactsDir = await mkdtemp(join(tmpdir(), "semantic-grid-failure-"));
    const context = await browser.newContext({ deviceScaleFactor });
    let artifact: CaptchaChallengeArtifact | undefined;
    const repository = {
      authorizeCaptchaReveal: vi.fn(async () => ({ authorized: true as const, revealRef: "reveal-1", dispatch: "CREATED" as const, hydrationBindingNonce: `nonce:${"a".repeat(64)}` })),
      bindCaptchaHydration: vi.fn(async () => { throw new Error("rendered grid must not hydrate"); }),
      authorizeCaptchaHydration: vi.fn(async () => { throw new Error("rendered grid must not hydrate"); }),
      settleCaptchaHydration: vi.fn(async () => ({ settled: true as const, replay: false })),
      settleCaptchaReveal: vi.fn(async (_work: string, input: { artifact?: CaptchaChallengeArtifact }) => {
        artifact = input.artifact;
        return { settled: true as const, replay: false, artifactRef: "artifact-1" };
      }),
      authorizeCaptcha: vi.fn(async () => ({ authorized: true as const, authorizationRef: "solve-1", dispatch: "CREATED" as const, provider: "rucaptcha" as const, captchaBindingHash: artifact!.bindingHash! })),
      recordCaptchaProgress: vi.fn(async () => ({ recorded: true as const, replay: false })),
      settleCaptcha: vi.fn(async () => ({ settled: true as const, replay: false })),
    };
    const solve = vi.fn(async (input: CaptchaSolveInput) => {
      if (input.kind !== "image_grid_click") throw new Error("expected semantic image grid");
      return solveCaptcha({ ...input, pollIntervalMs: 1 }, { ruCaptchaApiKey: "fixture-key", artifactsDir });
    });
    const fetchMock = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(JSON.stringify({ errorId: 0, taskId: 901 })))
      .mockResolvedValueOnce(new Response(JSON.stringify({ errorId: 12, errorCode: "ERROR_CAPTCHA_UNSOLVABLE" })));
    try {
      const page = await context.newPage();
      await trackFulfillmentCaptchaResources(page);
      await page.goto(`http://127.0.0.1:${address.port}/register`);
      const executor = new ProductionCaptchaChallengeExecutor({ recaptchaClickEnabled: true, callbackToken: "fixture-callback" }, { solve });
      const result = await executor.executeCurrent(page, { workRef: "work-1", workerId: "worker-1", pageState: {} as never,
        deadlineAt: Date.now() + 30_000, repository, advancedCaptchaEnabled: true,
        advancedCaptchaAuthorityExpiresAt: Date.now() + 30_000,
        sessionCookiePolicy: { kind: "fresh-registration", emptyContextProven: true } });
      expect(solve).toHaveBeenCalledTimes(1);
      expect(solve.mock.calls[0]![0]).toMatchObject({ grid, artifactBindingHash: artifact!.bindingHash, artifactChallengeHash: artifact!.snapshot.challengeHash });
      const input = solve.mock.calls[0]![0];
      if (input.kind !== "image_grid_click") throw new Error("expected image grid");
      expect(input.cells).toHaveLength(count);
      expect(Buffer.from(input.imageBase64, "base64").readUInt32BE(16)).toBe(120);
      if (uneven) {
        expect(fetchMock).not.toHaveBeenCalled();
        expect(result.kind).not.toBe("SOLVED");
        return;
      }
      expect(result).toMatchObject({ kind: "UNCERTAIN", snapshot: { artifactKind: "image_grid_click" } });
      const directories = await readdir(artifactsDir);
      expect(directories).toHaveLength(2);
      const failureDirectory = directories.find((name) => name.startsWith("captcha-failure-"))!;
      const attemptDirectory = directories.find((name) => name.startsWith("captcha-attempt-"))!;
      const manifest = JSON.parse(await readFile(join(artifactsDir, failureDirectory, "manifest.json"), "utf8"));
      expect(await readFile(join(artifactsDir, attemptDirectory, "challenge.png"))).toEqual(Buffer.from(input.imageBase64, "base64"));
      const request = JSON.parse(await readFile(join(artifactsDir, attemptDirectory, "request.json"), "utf8"));
      expect(request.task).toMatchObject({ type: "GridTask", columns: Number(grid.split("x")[0]), rows: Number(grid.split("x")[1]), comment: input.task });
      expect(manifest).toMatchObject({ artifactKind: "image_grid_click", grid,
        artifactBindingHash: artifact!.bindingHash, artifactChallengeHash: artifact!.snapshot.challengeHash,
        errorCode: "ERROR_CAPTCHA_UNSOLVABLE", providerRequestId: "901" });
      expect(repository.recordCaptchaProgress).toHaveBeenCalledWith("work-1", expect.objectContaining({
        phase: "ATTEMPT_FINISHED", classification: "provider_rejected", errorCode: "ERROR_CAPTCHA_UNSOLVABLE",
        failureEvidenceRef: expect.stringMatching(/^captcha-failure-[a-f0-9]{64}\/manifest.json$/u),
      }), expect.any(Number));
      expect(await page.locator("#custom-captcha").count()).toBe(1);
    } finally {
      vi.restoreAllMocks();
      await context.close();
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
      await rm(artifactsDir, { recursive: true, force: true });
    }
  }, 30_000);
});
