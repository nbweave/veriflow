import { createServer } from "node:http";
import { createHash } from "node:crypto";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { chromium, type Browser, type Locator, type Page } from "playwright";
import type { CaptchaChallengeArtifact } from "@veriflow/shared";
import { CaptchaCanonicalActionError, FulfillmentCaptchaBrokerError, ProductionCaptchaChallengeExecutor, releaseCaptchaPostSolveMutationGuards, runCaptchaPostSolveCanonicalAction, runCaptchaPostSolveCanonicalActionWithReceipt, trackFulfillmentCaptchaResources } from "./captcha-challenge-executor";

const artifactHash = (...parts: Array<string | Buffer>) => {
  const hash = createHash("sha256");
  for (const part of parts) hash.update(part).update("\0");
  return `sha256:${hash.digest("hex")}` as const;
};

describe("ProductionCaptchaChallengeExecutor", () => {
  let browser: Browser;

  beforeAll(async () => {
    browser = await chromium.launch({ headless: true });
  });

  afterAll(async () => {
    await browser.close();
  });

  it("rechecks one newly hydrated exact artifact before provider authorization", async () => {
    const artifact: CaptchaChallengeArtifact = Object.freeze({
      schemaVersion: "captcha-challenge-artifact/v1",
      artifactKind: "image_grid_click",
      bindingHash: `sha256:${"a".repeat(64)}`,
      snapshot: Object.freeze({
        schemaVersion: "captcha-challenge-snapshot/v1",
        challengeHash: `sha256:${"b".repeat(64)}`,
        realm: "main",
        render: "grid",
        imageCount: 9,
        rows: 3,
        columns: 3,
        taskTextHash: `sha256:${"c".repeat(64)}`,
      }),
    });
    const executor = new ProductionCaptchaChallengeExecutor({ recaptchaClickEnabled: true });
    const revealAndCapture = vi.spyOn(
      executor as unknown as { revealAndCaptureCurrent: () => Promise<CaptchaChallengeArtifact> },
      "revealAndCaptureCurrent",
    )
      .mockResolvedValueOnce(artifact)
      .mockRejectedValueOnce(new FulfillmentCaptchaBrokerError("UNSUPPORTED", "NOT_DISPATCHED", undefined, "EXACT_CHALLENGE"))
      .mockResolvedValueOnce(artifact);
    const repository = {
      authorizeCaptchaReveal: vi.fn(async () => ({
        authorized: true as const,
        revealRef: "reveal-artifact-recheck",
        dispatch: "CREATED" as const,
        hydrationBindingNonce: `nonce:${"d".repeat(64)}`,
      })),
      settleCaptchaReveal: vi.fn(async () => ({ settled: true as const, replay: false, artifactRef: "artifact-recheck" })),
      authorizeCaptcha: vi.fn(async () => ({ authorized: false as const, dispatch: "BUDGET_EXHAUSTED" as const })),
    };
    const context = await browser.newContext();
    const page = await context.newPage();
    const waitForTimeout = vi.spyOn(page, "waitForTimeout").mockResolvedValue(undefined);
    try {
      const result = await executor.executeCurrent(page, {
        workRef: "work-artifact-recheck",
        workerId: "worker-artifact-recheck",
        pageState: {} as never,
        deadlineAt: Date.now() + 30_000,
        repository: repository as never,
        advancedCaptchaEnabled: true,
        advancedCaptchaAuthorityExpiresAt: Date.now() + 30_000,
        sessionCookiePolicy: { kind: "fresh-registration", emptyContextProven: true },
      });

      expect(result).toMatchObject({ kind: "BLOCKED", reason: "CAPTCHA_BUDGET_EXHAUSTED", snapshot: artifact });
      expect(revealAndCapture).toHaveBeenCalledTimes(3);
      expect(waitForTimeout).toHaveBeenCalledOnce();
      expect(repository.authorizeCaptcha).toHaveBeenCalledOnce();
    } finally {
      await context.close();
    }
  });

  it("returns uncertain when reveal settlement is still waiting for hydration proof", async () => {
    const artifact: CaptchaChallengeArtifact = Object.freeze({
      schemaVersion: "captcha-challenge-artifact/v1",
      artifactKind: "image_grid_click",
      bindingHash: `sha256:${"a".repeat(64)}`,
      snapshot: Object.freeze({
        schemaVersion: "captcha-challenge-snapshot/v1",
        challengeHash: `sha256:${"b".repeat(64)}`,
        realm: "main",
        render: "grid",
        imageCount: 9,
        rows: 3,
        columns: 3,
        taskTextHash: `sha256:${"c".repeat(64)}`,
      }),
    });
    const solve = vi.fn(async () => { throw new Error("provider must not run"); });
    const executor = new ProductionCaptchaChallengeExecutor({ recaptchaClickEnabled: true }, { solve });
    vi.spyOn(
      executor as unknown as { revealAndCaptureCurrent: () => Promise<CaptchaChallengeArtifact> },
      "revealAndCaptureCurrent",
    ).mockResolvedValueOnce(artifact);
    const repository = {
      authorizeCaptchaReveal: vi.fn(async () => ({
        authorized: true as const,
        revealRef: "reveal-hydration-pending",
        dispatch: "CREATED" as const,
        hydrationBindingNonce: `nonce:${"d".repeat(64)}`,
      })),
      settleCaptchaReveal: vi.fn(async () => {
        throw new Error("API_409:CAPTCHA_REVEAL_HYDRATION_NOT_SETTLED");
      }),
      authorizeCaptcha: vi.fn(async () => ({ authorized: false as const, dispatch: "BUDGET_EXHAUSTED" as const })),
    };
    const context = await browser.newContext();
    const page = await context.newPage();
    try {
      await expect(executor.executeCurrent(page, {
        workRef: "work-hydration-pending",
        workerId: "worker-hydration-pending",
        pageState: {} as never,
        deadlineAt: Date.now() + 20_000,
        repository: repository as never,
        advancedCaptchaEnabled: true,
        advancedCaptchaAuthorityExpiresAt: Date.now() + 20_000,
      })).resolves.toEqual({ kind: "UNCERTAIN", snapshot: artifact });

      expect(repository.settleCaptchaReveal.mock.calls.length).toBeGreaterThan(1);
      expect(repository.authorizeCaptcha).not.toHaveBeenCalled();
      expect(solve).not.toHaveBeenCalled();
    } finally {
      await context.close();
    }
  }, 25_000);

  it("keeps broker pre-dispatch settlement hydration races retryable", async () => {
    const solve = vi.fn(async () => { throw new Error("provider must not run"); });
    const executor = new ProductionCaptchaChallengeExecutor({ recaptchaClickEnabled: true }, { solve });
    vi.spyOn(
      executor as unknown as { revealAndCaptureCurrent: () => Promise<CaptchaChallengeArtifact> },
      "revealAndCaptureCurrent",
    ).mockRejectedValueOnce(new FulfillmentCaptchaBrokerError("UNSUPPORTED", "NOT_DISPATCHED", undefined, "CUSTOM_GRID_HYDRATION_SCOPE"));
    const repository = {
      authorizeCaptchaReveal: vi.fn(async () => ({
        authorized: true as const,
        revealRef: "reveal-broker-hydration-pending",
        dispatch: "CREATED" as const,
        hydrationBindingNonce: `nonce:${"d".repeat(64)}`,
      })),
      settleCaptchaReveal: vi.fn(async () => {
        throw new Error("API_409:CAPTCHA_REVEAL_HYDRATION_NOT_SETTLED");
      }),
      authorizeCaptcha: vi.fn(async () => ({ authorized: false as const, dispatch: "BUDGET_EXHAUSTED" as const })),
    };
    const context = await browser.newContext();
    const page = await context.newPage();
    try {
      await expect(executor.executeCurrent(page, {
        workRef: "work-broker-hydration-pending",
        workerId: "worker-broker-hydration-pending",
        pageState: {} as never,
        deadlineAt: Date.now() + 20_000,
        repository: repository as never,
        advancedCaptchaEnabled: true,
        advancedCaptchaAuthorityExpiresAt: Date.now() + 20_000,
      })).resolves.toEqual({ kind: "UNCERTAIN", snapshot: null });

      expect(repository.settleCaptchaReveal.mock.calls.length).toBeGreaterThan(1);
      expect(repository.authorizeCaptcha).not.toHaveBeenCalled();
      expect(solve).not.toHaveBeenCalled();
    } finally {
      await context.close();
    }
  }, 25_000);

  it("uses exact durable authority to reveal before solver authorization and clear the current CAPTCHA", async () => {
    const cells = Array.from({ length: 9 }, (_, index) =>
      `<button type="button" data-cell="${index}" style="padding:0;border:0;width:40px;height:40px"><img alt="tile ${index}" src="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='40' height='40'%3E%3Crect width='40' height='40' fill='navy'/%3E%3C/svg%3E"></button>`,
    ).join("");
    const html = `<form method="post" action="/register"><label>Email<input name="email"></label><div id="custom-captcha" style="width:24px;height:24px;cursor:pointer"></div><button type="submit">Register</button></form><template id="challenge"><p>Select all images with waterfalls.</p><select name="captcha-state" multiple hidden><option value="" selected>initial</option><option value="extra">extra</option></select><div style="display:grid;grid-template-columns:repeat(3,40px)">${cells}</div><button id="verify" type="button">Verify</button></template><script>
      if(new URLSearchParams(location.search).has('poisonMutationObserver')){
        MutationObserver.prototype.observe=function(){};
        Object.defineProperty(MutationRecord.prototype,'type',{configurable:true,get(){return 'attributes'}});
        Object.defineProperty(MutationRecord.prototype,'attributeName',{configurable:true,get(){return 'style'}});
      }
      const marker=document.querySelector('#custom-captcha');
      marker.addEventListener('click',()=>{fetch('/captcha/hydrate',{method:'POST',headers:{'content-type':'application/x-www-form-urlencoded'},body:'challenge=one'}).then(()=>{
        marker.style.width='120px';marker.style.height='160px';marker.innerHTML=document.querySelector('#challenge').innerHTML;
        document.documentElement.dataset.gridClicks='0';document.documentElement.dataset.gridVerifyClicks='0';
        document.addEventListener('click',(event)=>{if(event.target.closest?.('[data-cell]'))document.documentElement.dataset.gridClicks=String(Number(document.documentElement.dataset.gridClicks)+1)},true);
        if(new URLSearchParams(location.search).has('replaceTileAfterFirst'))marker.querySelector('[data-cell="0"]').addEventListener('click',()=>marker.querySelector('[data-cell="1"]').replaceWith(marker.querySelector('[data-cell="1"]').cloneNode(true)),{once:true});
        marker.querySelector('#verify').addEventListener('click',()=>{document.documentElement.dataset.gridVerifyClicks=String(Number(document.documentElement.dataset.gridVerifyClicks)+1);marker.remove()});
      })},{once:true})
    </script>`;
    let hydrationPosts = 0;
    const server = createServer((request, response) => {
      if (request.method === "POST" && request.url === "/captcha/hydrate") {
        hydrationPosts += 1;
        response.writeHead(200, { "content-type": "text/plain" });
        response.end("ok");
        return;
      }
      response.writeHead(200, { "content-type": "text/html" });
      response.end(html);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("fixture server missing address");

    const events: string[] = [];
    let artifactKind: string | null = null;
    let triggerBindingHash: string | null = null;
    let artifactBindingHash: string | null = null;
    const repository = {
      authorizeCaptchaReveal: vi.fn(async () => {
        events.push("REVEAL_AUTHORIZED");
        return {
          authorized: true as const,
          revealRef: "reveal-1",
          dispatch: "CREATED" as const,
          hydrationBindingNonce: `nonce:${"a".repeat(64)}`,
        };
      }),
      bindCaptchaHydration: vi.fn(async (_workRef: string, input: { requestFingerprint: string; triggerBindingHash: string }) => {
        events.push("HYDRATION_BOUND");
        triggerBindingHash = input.triggerBindingHash;
        return { bound: true as const, replay: false, bindingRef: "binding-1", requestFingerprint: input.requestFingerprint };
      }),
      authorizeCaptchaHydration: vi.fn(async () => {
        events.push("HYDRATION_AUTHORIZED");
        return { authorized: true as const, hydrationRef: "hydration-1", dispatch: "CREATED" as const };
      }),
      settleCaptchaHydration: vi.fn(async (_workRef: string, input: { outcome: string }) => {
        events.push(`HYDRATION_${input.outcome}`);
        return { settled: true as const, replay: false };
      }),
      settleCaptchaReveal: vi.fn(async (_workRef: string, input: { outcome: string; artifact?: CaptchaChallengeArtifact }) => {
        if (input.outcome === "ARTIFACT_READY" && input.artifact) {
          artifactKind = input.artifact.artifactKind;
          artifactBindingHash = input.artifact.bindingHash ?? null;
          events.push(`SNAPSHOT:${artifactKind}`);
          return { settled: true as const, replay: false, artifactRef: "artifact-1" };
        }
        return { settled: true as const, replay: false };
      }),
      authorizeCaptcha: vi.fn(async () => {
        events.push(`SOLVER_AUTHORIZED:${artifactKind}`);
        return {
          authorized: true as const,
          authorizationRef: "solve-1",
          dispatch: "CREATED" as const,
          provider: "rucaptcha" as const,
          captchaBindingHash: artifactBindingHash!,
        };
      }),
      recordCaptchaProgress: vi.fn(async (_workRef: string, input: { phase: string }) => {
        events.push(input.phase);
        return { recorded: true as const, replay: false };
      }),
      settleCaptcha: vi.fn(async (_workRef: string, input: { outcome: string }) => {
        events.push(input.outcome);
        return { settled: true as const, replay: false };
      }),
    };
    const solve = vi.fn(async () => {
      events.push("PROVIDER_CALLED");
      return {
        provider: "rucaptcha" as const,
        kind: "image_grid_click" as const,
        taskId: "provider-task-1",
        solution: { answer: [true, false, false, false, false, false, false, false, false] },
      };
    });
    const executor = new ProductionCaptchaChallengeExecutor(
      { recaptchaClickEnabled: false, callbackToken: "fixture-callback-token" },
      { solve },
    );
    const context = await browser.newContext();
    const page = await context.newPage();
    await trackFulfillmentCaptchaResources(page);
    try {
      await page.goto(`http://127.0.0.1:${address.port}/register`);
      const result = await executor.executeCurrent(page, {
        workRef: "work-1",
        workerId: "worker-1",
        pageState: {} as never,
        deadlineAt: Date.now() + 30_000,
        repository,
        advancedCaptchaEnabled: true,
        advancedCaptchaAuthorityExpiresAt: Date.now() + 30_000,
        sessionCookiePolicy: { kind: "fresh-registration", emptyContextProven: true },
      });

      expect(result, JSON.stringify({ result, events, settlements: repository.settleCaptcha.mock.calls })).toMatchObject({
        kind: "CLEARED",
        receipt: { kind: "image_grid_click", provider: "rucaptcha", taskId: "provider-task-1", applied: true },
        snapshot: { artifactKind: "image_grid_click" },
      });
      expect(await page.locator("#custom-captcha").count()).toBe(0);
      expect(events.indexOf("REVEAL_AUTHORIZED")).toBeLessThan(events.indexOf("SNAPSHOT:image_grid_click"));
      expect(events.indexOf("SNAPSHOT:image_grid_click")).toBeLessThan(events.indexOf("SOLVER_AUTHORIZED:image_grid_click"));
      expect(events.indexOf("SOLVER_AUTHORIZED:image_grid_click")).toBeLessThan(events.indexOf("PROVIDER_CALLED"));
      expect(events).toContain("SOLVED");
      expect(hydrationPosts).toBe(1);
      expect(triggerBindingHash).toMatch(/^sha256:[a-f0-9]{64}$/u);
      expect(artifactBindingHash).toMatch(/^sha256:[a-f0-9]{64}$/u);
      expect(triggerBindingHash).not.toBe(artifactBindingHash);
      expect(solve).toHaveBeenCalledWith(expect.objectContaining({
        artifactBindingHash: result.snapshot?.bindingHash,
        artifactChallengeHash: result.snapshot?.snapshot.challengeHash,
      }), expect.anything());
      expect(await releaseCaptchaPostSolveMutationGuards(page)).toBe(true);

      const renderedGridPage = await context.newPage();
      await trackFulfillmentCaptchaResources(renderedGridPage);
      await renderedGridPage.goto(`http://127.0.0.1:${address.port}/register`);
      await renderedGridPage.locator("#custom-captcha").click();
      await renderedGridPage.waitForFunction(() => document.querySelectorAll("#custom-captcha img").length === 9);
      const providerCallsBeforeRenderedGrid = solve.mock.calls.length;
      const hydrationPostsBeforeRenderedGridExecution = hydrationPosts;
      const renderedGridResult = await executor.executeCurrent(renderedGridPage, {
        workRef: "work-grid-already-rendered",
        workerId: "worker-1",
        pageState: {} as never,
        deadlineAt: Date.now() + 30_000,
        repository,
        advancedCaptchaEnabled: true,
        advancedCaptchaAuthorityExpiresAt: Date.now() + 30_000,
        sessionCookiePolicy: { kind: "fresh-registration", emptyContextProven: true },
      });
      expect(renderedGridResult).toMatchObject({
        kind: "CLEARED",
        receipt: { kind: "image_grid_click", provider: "rucaptcha", applied: true },
        snapshot: { artifactKind: "image_grid_click" },
      });
      expect(solve).toHaveBeenCalledTimes(providerCallsBeforeRenderedGrid + 1);
      expect(hydrationPosts).toBe(hydrationPostsBeforeRenderedGridExecution);
      expect(await releaseCaptchaPostSolveMutationGuards(renderedGridPage)).toBe(true);

      const providerCallsBeforeDrift = solve.mock.calls.length;
      const driftPage = await context.newPage();
      await trackFulfillmentCaptchaResources(driftPage);
      await driftPage.goto(`http://127.0.0.1:${address.port}/register`);
      const driftRepository = {
        ...repository,
        authorizeCaptchaReveal: vi.fn(async () => ({
          authorized: true as const,
          revealRef: "reveal-drift",
          dispatch: "CREATED" as const,
          hydrationBindingNonce: `nonce:${"b".repeat(64)}`,
        })),
        authorizeCaptcha: vi.fn(async () => {
          await driftPage.locator("#custom-captcha img").first().evaluate(async (node) => {
            const image = node as HTMLImageElement;
            image.src = "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='40' height='40'%3E%3Crect width='40' height='40' fill='red'/%3E%3C/svg%3E";
            await image.decode();
          });
          return {
            authorized: true as const,
            authorizationRef: "solve-drift",
            dispatch: "CREATED" as const,
            provider: "rucaptcha" as const,
          };
        }),
      };
      const driftResult = await executor.executeCurrent(driftPage, {
        workRef: "work-drift",
        workerId: "worker-drift",
        pageState: {} as never,
        deadlineAt: Date.now() + 30_000,
        repository: driftRepository,
        advancedCaptchaEnabled: true,
        advancedCaptchaAuthorityExpiresAt: Date.now() + 30_000,
        sessionCookiePolicy: { kind: "fresh-registration", emptyContextProven: true },
      });

      expect(driftResult).toMatchObject({ kind: "BLOCKED", reason: "IMAGE_CHALLENGE_AMBIGUOUS" });
      expect(solve).toHaveBeenCalledTimes(providerCallsBeforeDrift);
      expect(repository.settleCaptcha).toHaveBeenLastCalledWith("work-drift", expect.objectContaining({
        authorizationRef: "solve-drift",
        outcome: "NOT_DISPATCHED",
        applied: false,
      }));
      expect(hydrationPosts).toBe(3);
      await releaseCaptchaPostSolveMutationGuards(driftPage);

      const postDispatchPage = await context.newPage();
      await trackFulfillmentCaptchaResources(postDispatchPage);
      await postDispatchPage.goto(`http://127.0.0.1:${address.port}/register?poisonMutationObserver=1`);
      const postDispatchSolve = vi.fn(async () => {
        await postDispatchPage.locator("form").evaluate((form) => { (form as HTMLFormElement).method = "get"; });
        return {
          provider: "rucaptcha" as const,
          kind: "image_grid_click" as const,
          taskId: "provider-post-dispatch-scope-drift",
          solution: { answer: [true, false, false, false, false, false, false, false, false] },
        };
      });
      const postDispatchExecutor = new ProductionCaptchaChallengeExecutor(
        { recaptchaClickEnabled: true, callbackToken: "fixture-callback-token" },
        { solve: postDispatchSolve },
      );
      const postDispatchResult = await postDispatchExecutor.executeCurrent(postDispatchPage, {
        workRef: "work-post-dispatch-scope-drift",
        workerId: "worker-post-dispatch-scope-drift",
        pageState: {} as never,
        deadlineAt: Date.now() + 30_000,
        repository,
        advancedCaptchaEnabled: true,
        advancedCaptchaAuthorityExpiresAt: Date.now() + 30_000,
        sessionCookiePolicy: { kind: "fresh-registration", emptyContextProven: true },
      });
      expect(postDispatchResult).toMatchObject({ kind: "UNCERTAIN", snapshot: { artifactKind: "image_grid_click" } });
      expect(postDispatchSolve).toHaveBeenCalledOnce();
      expect(await postDispatchPage.locator("html").getAttribute("data-grid-clicks")).toBe("0");
      expect(await postDispatchPage.locator("html").getAttribute("data-grid-verify-clicks")).toBe("0");
      expect(repository.settleCaptcha).toHaveBeenLastCalledWith(
        "work-post-dispatch-scope-drift",
        expect.objectContaining({
          outcome: "DISPATCH_AMBIGUOUS",
          provider: "rucaptcha",
          taskId: "provider-post-dispatch-scope-drift",
          applied: false,
        }),
      );
      expect(hydrationPosts).toBe(4);
      await releaseCaptchaPostSolveMutationGuards(postDispatchPage);

      const propertyDriftPage = await context.newPage();
      await trackFulfillmentCaptchaResources(propertyDriftPage);
      await propertyDriftPage.goto(`http://127.0.0.1:${address.port}/register`);
      const propertyDriftSolve = vi.fn(async () => {
        await propertyDriftPage.locator("select[name='captcha-state'] option").nth(1).evaluate((option) => {
          (option as HTMLOptionElement).selected = true;
        });
        return {
          provider: "rucaptcha" as const,
          kind: "image_grid_click" as const,
          taskId: "provider-property-drift",
          solution: { answer: [true, false, false, false, false, false, false, false, false] },
        };
      });
      const propertyDriftExecutor = new ProductionCaptchaChallengeExecutor(
        { recaptchaClickEnabled: true, callbackToken: "fixture-callback-token" },
        { solve: propertyDriftSolve },
      );
      const propertyDriftResult = await propertyDriftExecutor.executeCurrent(propertyDriftPage, {
        workRef: "work-property-drift",
        workerId: "worker-property-drift",
        pageState: {} as never,
        deadlineAt: Date.now() + 30_000,
        repository,
        advancedCaptchaEnabled: true,
        advancedCaptchaAuthorityExpiresAt: Date.now() + 30_000,
        sessionCookiePolicy: { kind: "fresh-registration", emptyContextProven: true },
      });
      expect(propertyDriftResult).toMatchObject({ kind: "UNCERTAIN", snapshot: { artifactKind: "image_grid_click" } });
      expect(propertyDriftSolve).toHaveBeenCalledOnce();
      expect(await propertyDriftPage.locator("html").getAttribute("data-grid-clicks")).toBe("0");
      expect(await propertyDriftPage.locator("html").getAttribute("data-grid-verify-clicks")).toBe("0");
      expect(repository.settleCaptcha).toHaveBeenLastCalledWith(
        "work-property-drift",
        expect.objectContaining({
          outcome: "DISPATCH_AMBIGUOUS",
          provider: "rucaptcha",
          taskId: "provider-property-drift",
          applied: false,
        }),
      );
      expect(hydrationPosts).toBe(5);
      await releaseCaptchaPostSolveMutationGuards(propertyDriftPage);

      const reconciliationResult = await executor.executeCurrent(driftPage, {
        workRef: "work-reconcile",
        workerId: "worker-reconcile",
        pageState: {} as never,
        deadlineAt: Date.now() + 30_000,
        repository: {
          ...repository,
          authorizeCaptchaReveal: vi.fn(async () => ({
            authorized: false as const,
            revealRef: "reveal-existing",
            hydrationRef: "hydration-existing",
            dispatch: "RECONCILIATION_REQUIRED" as const,
          })),
        },
      });
      expect(reconciliationResult).toEqual({ kind: "UNCERTAIN", snapshot: null });
      expect(solve).toHaveBeenCalledTimes(providerCallsBeforeDrift);
      expect(hydrationPosts).toBe(5);

      const replacedGridPage = await context.newPage();
      await trackFulfillmentCaptchaResources(replacedGridPage);
      await replacedGridPage.goto(`http://127.0.0.1:${address.port}/register?replaceTileAfterFirst=1`);
      const replacedGridSolve = vi.fn(async () => ({
        provider: "rucaptcha" as const,
        kind: "image_grid_click" as const,
        taskId: "provider-grid-replaced",
        solution: { answer: [true, true, false, false, false, false, false, false, false] },
      }));
      const replacedGridExecutor = new ProductionCaptchaChallengeExecutor(
        { recaptchaClickEnabled: true, callbackToken: "fixture-callback-token" },
        { solve: replacedGridSolve },
      );
      const replacedGridResult = await replacedGridExecutor.executeCurrent(replacedGridPage, {
        workRef: "work-grid-replaced",
        workerId: "worker-grid-replaced",
        pageState: {} as never,
        deadlineAt: Date.now() + 30_000,
        repository,
        advancedCaptchaEnabled: true,
        advancedCaptchaAuthorityExpiresAt: Date.now() + 30_000,
        sessionCookiePolicy: { kind: "fresh-registration", emptyContextProven: true },
      });
      expect(replacedGridResult).toMatchObject({ kind: "UNCERTAIN", snapshot: { artifactKind: "image_grid_click" } });
      expect(await replacedGridPage.locator("html").getAttribute("data-grid-clicks")).toBe("1");
      expect(await replacedGridPage.locator("html").getAttribute("data-grid-verify-clicks")).toBe("0");
    } finally {
      await context.close();
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  }, 30_000);

  for (const scenario of [
    {
      kind: "image_to_text" as const,
      provider: "rucaptcha" as const,
      challenge: `<img alt="captcha security code" width="120" height="40" src="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='120' height='40'%3E%3Crect width='120' height='40' fill='navy'/%3E%3C/svg%3E"><label>Security code<input name="captcha" required></label>`,
      answer: "image-answer",
      answerSelector: "input[name='captcha']",
      deferredRender: true,
      hydrationDelayMs: 6_000,
    },
    {
      kind: "turnstile" as const,
      provider: "capmonster" as const,
      challenge: `<div class="cf-turnstile" data-sitekey="public-site-key" style="width:120px;height:40px"></div><textarea name="cf-turnstile-response"></textarea>`,
      answer: "turnstile-answer",
      answerSelector: "textarea[name='cf-turnstile-response']",
      deferredRender: false,
      hydrationDelayMs: 0,
    },
  ]) {
    it(`re-classifies an authorized hydrated ${scenario.kind} artifact${scenario.deferredRender ? " after bounded deferred render" : ""} before solver dispatch`, async () => {
      const challenge = Buffer.from(scenario.challenge).toString("base64");
      const render = `marker.hidden=true;marker.insertAdjacentHTML('afterend',atob('${challenge}'))`;
      const postHydration = scenario.deferredRender
        ? `setTimeout(()=>setTimeout(()=>{${render}},1200),1200)`
        : render;
      const html = `<form method="post" action="/register"><div id="custom-captcha" style="width:24px;height:24px;cursor:pointer"></div><button type="submit">Register</button></form><script>const marker=document.querySelector('#custom-captcha');marker.addEventListener('click',()=>{fetch('/captcha/hydrate',{method:'POST',headers:{'content-type':'application/x-www-form-urlencoded'},body:'challenge=one'}).then(()=>{${postHydration}})},{once:true})</script>`;
      const events: string[] = [];
      let hydrationPosts = 0;
      const server = createServer((request, response) => {
        if (request.method === "POST" && request.url === "/captcha/hydrate") {
          hydrationPosts += 1;
          events.push("HYDRATION_POST");
          setTimeout(() => {
            response.writeHead(200, { "content-type": "text/plain" });
            response.end("ok");
          }, scenario.hydrationDelayMs);
          return;
        }
        response.writeHead(200, { "content-type": "text/html" });
        response.end(html);
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("fixture server missing address");

      let artifactKind: string | null = null;
      let triggerBindingHash: string | null = null;
      let artifactBindingHash: string | null = null;
      const repository = {
        authorizeCaptchaReveal: vi.fn(async () => ({
          authorized: true as const,
          revealRef: `reveal-${scenario.kind}`,
          dispatch: "CREATED" as const,
          hydrationBindingNonce: `nonce:${"c".repeat(64)}`,
        })),
        bindCaptchaHydration: vi.fn(async (_workRef: string, input: { requestFingerprint: string; triggerBindingHash: string }) => {
          triggerBindingHash = input.triggerBindingHash;
          return {
            bound: true as const,
            bindingRef: `binding-${scenario.kind}`,
            requestFingerprint: input.requestFingerprint,
          };
        }),
        authorizeCaptchaHydration: vi.fn(async () => {
          events.push("HYDRATION_AUTHORIZED");
          return { authorized: true as const, hydrationRef: `hydration-${scenario.kind}`, dispatch: "CREATED" as const };
        }),
        settleCaptchaHydration: vi.fn(async (_workRef: string, input: { outcome: string }) => {
          events.push(`HYDRATION_${input.outcome}`);
          return { settled: true as const, replay: false };
        }),
        settleCaptchaReveal: vi.fn(async (_workRef: string, input: { outcome: string; artifact?: CaptchaChallengeArtifact }) => {
          if (input.outcome === "ARTIFACT_READY" && input.artifact) {
            artifactKind = input.artifact.artifactKind;
            artifactBindingHash = input.artifact.bindingHash ?? null;
            events.push(`ARTIFACT_READY:${artifactKind}`);
            return { settled: true as const, replay: false, artifactRef: `artifact-${scenario.kind}` };
          }
          return { settled: true as const, replay: false };
        }),
        authorizeCaptcha: vi.fn(async () => {
          events.push(`SOLVER_AUTHORIZED:${artifactKind}`);
          return {
            authorized: true as const,
            authorizationRef: `solve-${scenario.kind}`,
            dispatch: "CREATED" as const,
            provider: scenario.provider,
            captchaBindingHash: artifactBindingHash!,
          };
        }),
        recordCaptchaProgress: vi.fn(async () => ({ recorded: true as const, replay: false })),
        settleCaptcha: vi.fn(async () => ({ settled: true as const, replay: false })),
      };
      const solve = vi.fn(async (input: { kind: string }) => {
        events.push(`PROVIDER_CALLED:${input.kind}`);
        return { provider: scenario.provider, token: scenario.answer, taskId: `provider-${scenario.kind}` };
      });
      const executor = new ProductionCaptchaChallengeExecutor(
        { recaptchaClickEnabled: true, callbackToken: "fixture-callback-token" },
        { solve: solve as never },
      );
      const context = await browser.newContext();
      const page = await context.newPage();
      await trackFulfillmentCaptchaResources(page);
      try {
        await page.goto(`http://127.0.0.1:${address.port}/register`);
        const result = await executor.executeCurrent(page, {
          workRef: `work-${scenario.kind}`,
          workerId: "worker-hydrated-artifact",
          pageState: {} as never,
        deadlineAt: Date.now() + 30_000,
        repository,
        advancedCaptchaEnabled: true,
        advancedCaptchaAuthorityExpiresAt: Date.now() + 30_000,
        sessionCookiePolicy: { kind: "fresh-registration", emptyContextProven: true },
        }).catch((error: unknown) => {
          throw new Error(`expected hydrated ${scenario.kind} artifact; events=${events.join(">")}`, { cause: error });
        });

        expect(result.kind, `result=${JSON.stringify(result)} events=${events.join(">")}`).toBe("CLEARED");
        expect(result).toMatchObject({
          kind: "CLEARED",
          receipt: { kind: scenario.kind, provider: scenario.provider, applied: true },
          snapshot: { artifactKind: scenario.kind },
        });
        expect(await page.locator(scenario.answerSelector).inputValue()).toBe(scenario.answer);
        expect(solve).toHaveBeenCalledOnce();
        expect(solve).toHaveBeenCalledWith(expect.objectContaining({
          kind: scenario.kind,
          provider: scenario.provider,
          allowFallback: false,
        }), expect.anything());
        expect(hydrationPosts).toBe(1);
        expect(triggerBindingHash).toMatch(/^sha256:[a-f0-9]{64}$/u);
        expect(artifactBindingHash).toMatch(/^sha256:[a-f0-9]{64}$/u);
        expect(triggerBindingHash).not.toBe(artifactBindingHash);
        expect(repository.settleCaptchaHydration).toHaveBeenCalledOnce();
        expect(repository.settleCaptchaHydration.mock.calls[0]?.[1]).not.toMatchObject({ outcome: "NO_GRID" });
        expect(events.indexOf("HYDRATION_AUTHORIZED")).toBeLessThan(events.indexOf("HYDRATION_POST"));
        expect(events.indexOf(`ARTIFACT_READY:${scenario.kind}`)).toBeLessThan(events.indexOf(`SOLVER_AUTHORIZED:${scenario.kind}`));
        expect(events.indexOf(`SOLVER_AUTHORIZED:${scenario.kind}`)).toBeLessThan(events.indexOf(`PROVIDER_CALLED:${scenario.kind}`));
      } finally {
        await context.close();
        await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
      }
    }, 30_000);
  }

  it.each([
    { mode: "cleared", interleaveRemoval: false, kind: "BLOCKED", reason: "NO_CHALLENGE" },
    { mode: "unsupported", interleaveRemoval: false, kind: "BLOCKED", reason: "CAPTCHA_POST_HYDRATION_VISUAL_REJECTED" },
    { mode: "pending", interleaveRemoval: false, kind: "UNCERTAIN", reason: "CAPTCHA_POST_HYDRATION_RENDER_PENDING" },
    { mode: "cleared", interleaveRemoval: true, kind: "BLOCKED", reason: "NO_CHALLENGE" },
  ] as const)("classifies stable and pending no-artifact states after the one authorized hydration ($mode, interleaved removal: $interleaveRemoval)", async (scenario) => {
    const html = `<form method="post" action="/register"><div id="custom-captcha" style="width:24px;height:24px;cursor:pointer"></div><button type="submit">Register</button></form><script>
      const marker=document.querySelector('#custom-captcha');
      marker.addEventListener('click',()=>{fetch('/captcha/hydrate',{method:'POST',headers:{'content-type':'application/x-www-form-urlencoded'},body:'challenge=one'}).then(()=>{
        const mode=new URLSearchParams(location.search).get('mode');
        if(mode==='cleared')marker.remove();
        else if(mode==='unsupported')marker.outerHTML='<div id="custom-captcha" style="width:120px;height:40px"></div>';
        else { marker.className='captcha loading'; marker.setAttribute('aria-busy','true'); }
      })},{once:true})
    </script>`;
    let hydrationPosts = 0;
    let releaseHydrationResponse: (() => void) | undefined;
    let hydrationRequestReceived: (() => void) | undefined;
    const hydrationResponseReady = new Promise<void>((resolve) => { hydrationRequestReceived = resolve; });
    const server = createServer((request, response) => {
      if (request.method === "POST" && request.url === "/captcha/hydrate") {
        hydrationPosts += 1;
        const respond = () => {
          response.writeHead(200, { "content-type": "text/plain" });
          response.end("ok");
        };
        if (scenario.interleaveRemoval) {
          releaseHydrationResponse = respond;
          hydrationRequestReceived?.();
        } else respond();
        return;
      }
      response.writeHead(200, { "content-type": "text/html" });
      response.end(html);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("fixture server missing address");

    const solve = vi.fn(async () => { throw new Error("provider must not be called without an artifact"); });
    const executor = new ProductionCaptchaChallengeExecutor(
      { recaptchaClickEnabled: true, callbackToken: "fixture-callback-token" },
      { solve: solve as never },
    );
    const context = await browser.newContext();
    let visibilitySpy: { mockRestore(): void } | undefined;
    let removalInterleaved = false;
    let removalObservationStack = "";
    let hydrationResponseReleased = false;
    let markerAbsentBeforeAssessment = false;
    try {
      const run = async (mode: "cleared" | "unsupported" | "pending") => {
        const page = await context.newPage();
        await trackFulfillmentCaptchaResources(page);
        await page.goto(`http://127.0.0.1:${address.port}/register?mode=${mode}`);
        if (scenario.interleaveRemoval) {
          let hydrationStarted = false;
          page.on("request", (request) => {
            if (request.method() === "POST" && request.url().endsWith("/captcha/hydrate")) hydrationStarted = true;
          });
          const locatorPrototype = Object.getPrototypeOf(page.locator("#custom-captcha")) as Locator;
          const originalIsVisible = locatorPrototype.isVisible;
          visibilitySpy = vi.spyOn(locatorPrototype, "isVisible").mockImplementation(async function (this: Locator, options) {
            const observationStack = new Error().stack ?? "";
            const visible = await originalIsVisible.call(this, options);
            if (!removalInterleaved && visible && hydrationStarted && this.page() === page
              && await this.evaluateAll((nodes) => nodes.length === 1 && nodes[0]?.id === "custom-captcha")) {
              // Force hydration to remove the observed marker before the next
              // assessment read, without a scheduler delay or an extra POST.
              removalInterleaved = true;
              removalObservationStack = observationStack;
              await hydrationResponseReady;
              releaseHydrationResponse?.();
              releaseHydrationResponse = undefined;
              hydrationResponseReleased = true;
              // Node-side polling does not schedule RAF/timers in the guarded page.
              await expect.poll(() => page.locator("#custom-captcha").count(), { timeout: 2_000, interval: 10 }).toBe(0);
              markerAbsentBeforeAssessment = true;
            }
            return visible;
          });
        }
        const repository = {
          authorizeCaptchaReveal: vi.fn(async () => ({
            authorized: true as const,
            revealRef: `reveal-${mode}`,
            dispatch: "CREATED" as const,
            hydrationBindingNonce: `nonce:${"f".repeat(64)}`,
          })),
          bindCaptchaHydration: vi.fn(async (_workRef: string, input: { requestFingerprint: string }) => ({
            bound: true as const,
            bindingRef: `binding-${mode}`,
            requestFingerprint: input.requestFingerprint,
          })),
          authorizeCaptchaHydration: vi.fn(async () => ({
            authorized: true as const,
            hydrationRef: `hydration-${mode}`,
            dispatch: "CREATED" as const,
          })),
          settleCaptchaHydration: vi.fn(async () => ({ settled: true as const, replay: false })),
          settleCaptchaReveal: vi.fn(async () => ({ settled: true as const, replay: false })),
          authorizeCaptcha: vi.fn(async () => { throw new Error("solver authorization must not run without an artifact"); }),
          recordCaptchaProgress: vi.fn(async () => ({ recorded: true as const, replay: false })),
          settleCaptcha: vi.fn(async () => ({ settled: true as const, replay: false })),
        };
        const result = await executor.executeCurrent(page, {
          workRef: `work-${mode}`,
          workerId: `worker-${mode}`,
          pageState: {} as never,
          deadlineAt: Date.now() + 60_000,
          repository,
          advancedCaptchaEnabled: true,
          advancedCaptchaAuthorityExpiresAt: Date.now() + 30_000,
          sessionCookiePolicy: { kind: "fresh-registration", emptyContextProven: true },
        });
        if (scenario.interleaveRemoval) {
          expect(removalObservationStack).toContain("assessExactCustomImageGridOnce");
          expect(hydrationResponseReleased).toBe(true);
          expect(markerAbsentBeforeAssessment).toBe(true);
        }
        expect(repository.settleCaptchaHydration).toHaveBeenCalledOnce();
        expect(repository.settleCaptchaHydration).toHaveBeenCalledWith(
          expect.anything(),
          expect.objectContaining({ outcome: "NO_GRID" }),
          expect.any(Number),
        );
        expect(repository.authorizeCaptcha).not.toHaveBeenCalled();
        await releaseCaptchaPostSolveMutationGuards(page);
        return result;
      };

      const result = await run(scenario.mode);
      expect(result).toMatchObject({ kind: scenario.kind, reason: scenario.reason });
      expect(removalInterleaved).toBe(scenario.interleaveRemoval);
      expect(hydrationPosts).toBe(1);
      expect(solve).not.toHaveBeenCalled();
    } finally {
      visibilitySpy?.mockRestore();
      releaseHydrationResponse?.();
      await context.close();
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  }, 90_000);

  it("settles an exhausted pre-provider CAPTCHA lease as no artifact", async () => {
    const context = await browser.newContext();
    const page = await context.newPage();
    await trackFulfillmentCaptchaResources(page);
    const solve = vi.fn(async () => { throw new Error("provider must not be called after the pre-dispatch lease expires"); });
    const executor = new ProductionCaptchaChallengeExecutor(
      { recaptchaClickEnabled: true, callbackToken: "fixture-callback-token" },
      { solve: solve as never },
    );
    const repository = {
      authorizeCaptchaReveal: vi.fn(async () => ({
        authorized: true as const,
        revealRef: "reveal-expired-pre-dispatch",
        dispatch: "CREATED" as const,
        hydrationBindingNonce: `nonce:${"d".repeat(64)}`,
      })),
      settleCaptchaReveal: vi.fn(async () => ({ settled: true as const, replay: false })),
      authorizeCaptcha: vi.fn(async () => { throw new Error("solver authorization must not run after the pre-dispatch lease expires"); }),
    };
    try {
      await page.setContent('<form method="post" action="/register"><div id="custom-captcha" style="width:24px;height:24px;cursor:pointer"></div><button type="submit">Register</button></form>');
      const result = await executor.executeCurrent(page, {
        workRef: "work-expired-pre-dispatch",
        workerId: "worker-expired-pre-dispatch",
        pageState: {} as never,
        deadlineAt: Date.now(),
        repository: repository as never,
        advancedCaptchaEnabled: true,
        advancedCaptchaAuthorityExpiresAt: Date.now() + 30_000,
        sessionCookiePolicy: { kind: "fresh-registration", emptyContextProven: true },
      });

      expect(result).toMatchObject({ kind: "BLOCKED", reason: "CAPTCHA_LEASE_DEADLINE_ELAPSED", snapshot: null });
      expect(repository.settleCaptchaReveal).toHaveBeenCalledWith(
        "work-expired-pre-dispatch",
        expect.objectContaining({ outcome: "NO_ARTIFACT", diagnosticCode: "CAPTCHA_LEASE_DEADLINE_ELAPSED" }),
      );
      expect(repository.authorizeCaptcha).not.toHaveBeenCalled();
      expect(solve).not.toHaveBeenCalled();
    } finally {
      await context.close();
    }
  });

  it("settles a stalled pre-provider capture as no artifact before the lease can expire", async () => {
    const context = await browser.newContext();
    const page = await context.newPage();
    await trackFulfillmentCaptchaResources(page);
    const solve = vi.fn(async () => { throw new Error("provider must not be called after pre-provider capture stalls"); });
    const executor = new ProductionCaptchaChallengeExecutor(
      { recaptchaClickEnabled: true, callbackToken: "fixture-callback-token" },
      { solve: solve as never },
    );
    const revealAndCapture = vi.spyOn(
      executor as unknown as { revealAndCaptureCurrent: () => Promise<never> },
      "revealAndCaptureCurrent",
    ).mockImplementation(async () => await new Promise<never>(() => undefined));
    const repository = {
      authorizeCaptchaReveal: vi.fn(async () => ({
        authorized: true as const,
        revealRef: "reveal-stalled-pre-dispatch",
        dispatch: "CREATED" as const,
        hydrationBindingNonce: `nonce:${"e".repeat(64)}`,
      })),
      settleCaptchaReveal: vi.fn(async () => ({ settled: true as const, replay: false })),
      authorizeCaptcha: vi.fn(async () => { throw new Error("solver authorization must not run after pre-provider capture stalls"); }),
    };
    try {
      const result = await executor.executeCurrent(page, {
        workRef: "work-stalled-pre-dispatch",
        workerId: "worker-stalled-pre-dispatch",
        pageState: {} as never,
        deadlineAt: Date.now() + 300,
        repository: repository as never,
        advancedCaptchaEnabled: true,
        advancedCaptchaAuthorityExpiresAt: Date.now() + 30_000,
        sessionCookiePolicy: { kind: "fresh-registration", emptyContextProven: true },
      });

      expect(result).toMatchObject({ kind: "BLOCKED", reason: "CAPTCHA_OBSERVATION_TIMEOUT", snapshot: null });
      expect(revealAndCapture).toHaveBeenCalledOnce();
      expect(repository.settleCaptchaReveal).toHaveBeenCalledWith(
        "work-stalled-pre-dispatch",
        expect.objectContaining({ outcome: "NO_ARTIFACT", diagnosticCode: "CAPTCHA_OBSERVATION_TIMEOUT" }),
      );
      expect(repository.authorizeCaptcha).not.toHaveBeenCalled();
      expect(solve).not.toHaveBeenCalled();
    } finally {
      await context.close();
    }
  });

  it("rejects a hydrated artifact outside the authorized empty form scope", async () => {
    const challenge = Buffer.from(`<img alt="captcha security code" width="120" height="40" src="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='120' height='40'%3E%3Crect width='120' height='40' fill='navy'/%3E%3C/svg%3E"><label>Security code<input name="captcha" required></label>`).toString("base64");
    const html = `<form id="registration" method="post" action="/register"><input name="email"><div id="custom-captcha" style="width:24px;height:24px;cursor:pointer"></div><button type="submit">Register</button></form><form id="other" method="post" action="/other"></form><script>
      const marker=document.querySelector('#custom-captcha');
      marker.addEventListener('click',()=>{fetch('/captcha/hydrate',{method:'POST',headers:{'content-type':'application/x-www-form-urlencoded'},body:'challenge=one'}).then(()=>{
        marker.remove();
        const mode=new URLSearchParams(location.search).get('mode');
        const target=mode==='wrong-form'?document.querySelector('#other'):document.querySelector('#registration');
        if(mode==='filled-form'||mode==='filled-cleared')document.querySelector('input[name="email"]').value='unexpected@example.test';
        if(mode!=='filled-cleared')target.insertAdjacentHTML('beforeend',atob('${challenge}'));
      })},{once:true})
    </script>`;
    let hydrationPosts = 0;
    const server = createServer((request, response) => {
      if (request.method === "POST" && request.url === "/captcha/hydrate") {
        hydrationPosts += 1;
        response.writeHead(200, { "content-type": "text/plain" });
        response.end("ok");
        return;
      }
      response.writeHead(200, { "content-type": "text/html" });
      response.end(html);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("fixture server missing address");

    const solve = vi.fn(async () => ({ provider: "rucaptcha" as const, token: "must-not-run", taskId: "must-not-run" }));
    const executor = new ProductionCaptchaChallengeExecutor(
      { recaptchaClickEnabled: true, callbackToken: "fixture-callback-token" },
      { solve: solve as never },
    );
    const context = await browser.newContext();
    try {
      const run = async (mode: "wrong-form" | "filled-form" | "filled-cleared") => {
        const page = await context.newPage();
        await trackFulfillmentCaptchaResources(page);
        await page.goto(`http://127.0.0.1:${address.port}/register?mode=${mode}`);
        const repository = {
          authorizeCaptchaReveal: vi.fn(async () => ({
            authorized: true as const,
            revealRef: `reveal-${mode}`,
            dispatch: "CREATED" as const,
            hydrationBindingNonce: `nonce:${"9".repeat(64)}`,
          })),
          bindCaptchaHydration: vi.fn(async (_workRef: string, input: { requestFingerprint: string }) => ({
            bound: true as const,
            bindingRef: `binding-${mode}`,
            requestFingerprint: input.requestFingerprint,
          })),
          authorizeCaptchaHydration: vi.fn(async () => ({
            authorized: true as const,
            hydrationRef: `hydration-${mode}`,
            dispatch: "CREATED" as const,
          })),
          settleCaptchaHydration: vi.fn(async () => ({ settled: true as const, replay: false })),
          settleCaptchaReveal: vi.fn(async (_workRef: string, input: { outcome: string }) => ({
            settled: true as const,
            replay: false,
            ...(input.outcome === "ARTIFACT_READY" ? { artifactRef: `artifact-${mode}` } : {}),
          })),
          authorizeCaptcha: vi.fn(async () => ({
            authorized: true as const,
            authorizationRef: `solve-${mode}`,
            dispatch: "CREATED" as const,
            provider: "rucaptcha" as const,
          })),
          recordCaptchaProgress: vi.fn(async () => ({ recorded: true as const, replay: false })),
          settleCaptcha: vi.fn(async () => ({ settled: true as const, replay: false })),
        };
        const result = await executor.executeCurrent(page, {
          workRef: `work-${mode}`,
          workerId: `worker-${mode}`,
          pageState: {} as never,
        deadlineAt: Date.now() + 30_000,
        repository,
        advancedCaptchaEnabled: true,
        advancedCaptchaAuthorityExpiresAt: Date.now() + 30_000,
        sessionCookiePolicy: { kind: "fresh-registration", emptyContextProven: true },
        });
        expect(repository.authorizeCaptcha).not.toHaveBeenCalled();
        if (mode === "filled-cleared") {
          expect(repository.settleCaptchaHydration).toHaveBeenCalledWith(
            expect.anything(),
            expect.objectContaining({ outcome: "RESPONSE_REJECTED" }),
            expect.any(Number),
          );
        }
        await releaseCaptchaPostSolveMutationGuards(page);
        return result;
      };

      const wrongForm = await run("wrong-form");
      const filledForm = await run("filled-form");
      const filledCleared = await run("filled-cleared");
      expect(wrongForm).toMatchObject({ kind: "BLOCKED", reason: "CUSTOM_GRID_HYDRATION_SCOPE" });
      expect(filledForm).toMatchObject({ kind: "BLOCKED", reason: "CUSTOM_GRID_HYDRATION_FORM_FILLED" });
      expect(filledCleared).toMatchObject({ kind: "BLOCKED", reason: "CUSTOM_GRID_HYDRATION_FORM_FILLED" });
      expect(hydrationPosts).toBe(3);
      expect(solve).not.toHaveBeenCalled();
    } finally {
      await context.close();
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  }, 45_000);

  it("does not dispatch a persisted token artifact after its response contract moves to another form", async () => {
    const html = `<form id="primary-form" method="post" action="/register"><div class="cf-turnstile" data-sitekey="public-site-key" style="width:120px;height:40px"></div><textarea name="cf-turnstile-response"></textarea><button type="submit">Register</button></form><form id="secondary-form" method="post" action="/other"></form>`;
    const server = createServer((_request, response) => {
      response.writeHead(200, { "content-type": "text/html" });
      response.end(html);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("fixture server missing address");

    const solve = vi.fn(async () => ({ provider: "capmonster" as const, token: "must-not-run", taskId: "must-not-run" }));
    const executor = new ProductionCaptchaChallengeExecutor(
      { recaptchaClickEnabled: true, callbackToken: "fixture-callback-token" },
      { solve: solve as never },
    );
    const context = await browser.newContext();
    const page = await context.newPage();
    await trackFulfillmentCaptchaResources(page);
    try {
      await page.goto(`http://127.0.0.1:${address.port}/register`);
      const repository = {
        authorizeCaptchaReveal: vi.fn(async () => ({
          authorized: true as const,
          revealRef: "reveal-token-form-drift",
          dispatch: "CREATED" as const,
          hydrationBindingNonce: `nonce:${"8".repeat(64)}`,
        })),
        bindCaptchaHydration: vi.fn(),
        authorizeCaptchaHydration: vi.fn(),
        settleCaptchaHydration: vi.fn(),
        settleCaptchaReveal: vi.fn(async (_workRef: string, input: { outcome: string }) => ({
          settled: true as const,
          replay: false,
          ...(input.outcome === "ARTIFACT_READY" ? { artifactRef: "artifact-token-form-drift" } : {}),
        })),
        authorizeCaptcha: vi.fn(async () => {
          await page.locator("#secondary-form").evaluate((form) => {
            const response = document.querySelector("textarea[name='cf-turnstile-response']");
            if (response) form.append(response);
          });
          return {
            authorized: true as const,
            authorizationRef: "solve-token-form-drift",
            dispatch: "CREATED" as const,
            provider: "capmonster" as const,
          };
        }),
        recordCaptchaProgress: vi.fn(async () => ({ recorded: true as const, replay: false })),
        settleCaptcha: vi.fn(async () => ({ settled: true as const, replay: false })),
      };

      const result = await executor.executeCurrent(page, {
        workRef: "work-token-form-drift",
        workerId: "worker-token-form-drift",
        pageState: {} as never,
        deadlineAt: Date.now() + 30_000,
        repository,
        advancedCaptchaEnabled: true,
        advancedCaptchaAuthorityExpiresAt: Date.now() + 30_000,
        sessionCookiePolicy: { kind: "fresh-registration", emptyContextProven: true },
      });
      expect(result).toMatchObject({ kind: "BLOCKED", reason: "IMAGE_CHALLENGE_AMBIGUOUS" });
      expect(solve).not.toHaveBeenCalled();
      expect(repository.settleCaptcha).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ outcome: "NOT_DISPATCHED", applied: false }),
      );
    } finally {
      await context.close();
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  }, 30_000);

  it("does not dispatch a tracked reCAPTCHA artifact after its bound form action changes", async () => {
    const solve = vi.fn(async () => ({
      provider: "capmonster" as const,
      token: "must-not-run",
      taskId: "must-not-run",
    }));
    const executor = new ProductionCaptchaChallengeExecutor(
      { recaptchaClickEnabled: true, callbackToken: "fixture-callback-token" },
      { solve: solve as never },
    );
    const context = await browser.newContext();
    const page = await context.newPage();
    await trackFulfillmentCaptchaResources(page);
    await page.route("https://www.google.com/recaptcha/api2/anchor**", (route) => route.fulfill({
      status: 200,
      contentType: "text/html",
      body: `<button type="button" id="recaptcha-anchor">I am human</button>`,
    }));
    await page.route("https://site.test/**", (route) => route.fulfill({
      status: 200,
      contentType: "text/html",
      body: `<form id="primary-form" method="post" action="/register"><div class="g-recaptcha" data-sitekey="public-site-key"><iframe src="https://www.google.com/recaptcha/api2/anchor?k=public-site-key"></iframe></div><button type="submit">Register</button></form>`,
    }));
    try {
      await page.goto("https://site.test/register");
      const repository = {
        authorizeCaptchaReveal: vi.fn(async () => ({
          authorized: true as const,
          revealRef: "reveal-recaptcha-action-drift",
          dispatch: "CREATED" as const,
          hydrationBindingNonce: `nonce:${"9".repeat(64)}`,
        })),
        bindCaptchaHydration: vi.fn(),
        authorizeCaptchaHydration: vi.fn(),
        settleCaptchaHydration: vi.fn(),
        settleCaptchaReveal: vi.fn(async (_workRef: string, input: { outcome: string }) => ({
          settled: true as const,
          replay: false,
          ...(input.outcome === "ARTIFACT_READY" ? { artifactRef: "artifact-recaptcha-action-drift" } : {}),
        })),
        authorizeCaptcha: vi.fn(async () => {
          await page.locator("#primary-form").evaluate((form) => form.setAttribute("action", "/changed"));
          return {
            authorized: true as const,
            authorizationRef: "solve-recaptcha-action-drift",
            dispatch: "CREATED" as const,
            provider: "capmonster" as const,
          };
        }),
        recordCaptchaProgress: vi.fn(async () => ({ recorded: true as const, replay: false })),
        settleCaptcha: vi.fn(async () => ({ settled: true as const, replay: false })),
      };

      const result = await executor.executeCurrent(page, {
        workRef: "work-recaptcha-action-drift",
        workerId: "worker-recaptcha-action-drift",
        pageState: {} as never,
        deadlineAt: Date.now() + 30_000,
        repository,
        advancedCaptchaEnabled: true,
        advancedCaptchaAuthorityExpiresAt: Date.now() + 30_000,
        sessionCookiePolicy: { kind: "fresh-registration", emptyContextProven: true },
      });

      expect(result).toMatchObject({ kind: "BLOCKED", reason: "IMAGE_CHALLENGE_AMBIGUOUS" });
      expect(solve).not.toHaveBeenCalled();
      expect(repository.bindCaptchaHydration).not.toHaveBeenCalled();
      expect(repository.authorizeCaptchaHydration).not.toHaveBeenCalled();
      expect(repository.settleCaptcha).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ outcome: "NOT_DISPATCHED", applied: false }),
      );
    } finally {
      await context.close();
    }
  }, 30_000);

  it("does not dispatch an untracked reCAPTCHA grid without one bound response field", async () => {
    const image = `data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="300" height="300"><rect width="300" height="300" fill="steelblue"/></svg>')}`;
    const grid = `<div class="rc-imageselect-desc"><strong>waterfalls</strong></div><img class="rc-image-tile-33" src="${image}">${Array.from({ length: 9 }, (_, index) => `<button type="button" class="rc-imageselect-tile">${index + 1}</button>`).join("")}<button type="button" id="recaptcha-verify-button">Verify</button>`;
    const solve = vi.fn(async () => ({
      provider: "capmonster" as const,
      kind: "recaptcha_click" as const,
      solution: { answer: Array.from({ length: 9 }, () => false) },
      taskId: "must-not-run",
    }));
    const executor = new ProductionCaptchaChallengeExecutor(
      { recaptchaClickEnabled: true, callbackToken: "fixture-callback-token" },
      { solve: solve as never },
    );
    const context = await browser.newContext();
    const page = await context.newPage();
    await trackFulfillmentCaptchaResources(page);
    await page.route("https://www.google.com/recaptcha/api2/bframe**", (route) => route.fulfill({
      status: 200,
      contentType: "text/html",
      body: grid,
    }));
    await page.route("https://site.test/**", (route) => route.fulfill({
      status: 200,
      contentType: "text/html",
      body: `<form method="post" action="/register"><iframe src="https://www.google.com/recaptcha/api2/bframe"></iframe><button type="submit">Register</button></form>`,
    }));
    try {
      await page.goto("https://site.test/register");
      const repository = {
        authorizeCaptchaReveal: vi.fn(async () => ({
          authorized: true as const,
          revealRef: "reveal-untracked-recaptcha-no-response",
          dispatch: "CREATED" as const,
          hydrationBindingNonce: `nonce:${"7".repeat(64)}`,
        })),
        bindCaptchaHydration: vi.fn(),
        authorizeCaptchaHydration: vi.fn(),
        settleCaptchaHydration: vi.fn(),
        settleCaptchaReveal: vi.fn(async () => ({ settled: true as const, replay: false })),
        authorizeCaptcha: vi.fn(async () => { throw new Error("solver authorization must not run without a response contract"); }),
        recordCaptchaProgress: vi.fn(async () => ({ recorded: true as const, replay: false })),
        settleCaptcha: vi.fn(async () => ({ settled: true as const, replay: false })),
      };

      const result = await executor.executeCurrent(page, {
        workRef: "work-untracked-recaptcha-no-response",
        workerId: "worker-untracked-recaptcha-no-response",
        pageState: {} as never,
        deadlineAt: Date.now() + 30_000,
        repository,
        advancedCaptchaEnabled: true,
        advancedCaptchaAuthorityExpiresAt: Date.now() + 30_000,
        sessionCookiePolicy: { kind: "fresh-registration", emptyContextProven: true },
      });

      expect(result).toMatchObject({ kind: "BLOCKED", reason: "CUSTOM_GRID_HYDRATION_SCOPE" });
      expect(repository.authorizeCaptcha).not.toHaveBeenCalled();
      expect(solve).not.toHaveBeenCalled();
      expect(repository.settleCaptchaReveal).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ outcome: "NO_ARTIFACT" }),
      );
    } finally {
      await context.close();
    }
  }, 30_000);

  it("replays one persisted artifact without a second reveal or hydration", async () => {
    const challenge = Buffer.from(`<img alt="captcha security code" width="120" height="40" src="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='120' height='40'%3E%3Crect width='120' height='40' fill='navy'/%3E%3C/svg%3E"><label>Security code<input name="captcha" required></label>`).toString("base64");
    const html = `<form method="post" action="/register"><div id="custom-captcha" style="width:24px;height:24px;cursor:pointer"></div><button type="submit">Register</button></form><script>const marker=document.querySelector('#custom-captcha');marker.addEventListener('click',()=>{fetch('/captcha/hydrate',{method:'POST',headers:{'content-type':'application/x-www-form-urlencoded'},body:'challenge=one'}).then(()=>{marker.hidden=true;marker.insertAdjacentHTML('afterend',atob('${challenge}'))})},{once:true})</script>`;
    let hydrationPosts = 0;
    const server = createServer((request, response) => {
      if (request.method === "POST" && request.url === "/captcha/hydrate") {
        hydrationPosts += 1;
        response.writeHead(200, { "content-type": "text/plain" });
        response.end("ok");
        return;
      }
      response.writeHead(200, { "content-type": "text/html" });
      response.end(html);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("fixture server missing address");

    let persistedArtifact: CaptchaChallengeArtifact | null = null;
    let revealCalls = 0;
    let solverAuthorizations = 0;
    const repository = {
      authorizeCaptchaReveal: vi.fn(async () => {
        revealCalls += 1;
        if (revealCalls === 1) {
          return { authorized: true as const, revealRef: "reveal-replay", dispatch: "CREATED" as const, hydrationBindingNonce: `nonce:${"e".repeat(64)}` };
        }
        if (!persistedArtifact) throw new Error("persisted artifact missing");
        return { authorized: false as const, revealRef: "reveal-replay", dispatch: "ARTIFACT_READY" as const, artifactRef: "artifact-replay", artifact: persistedArtifact };
      }),
      bindCaptchaHydration: vi.fn(async (_workRef: string, input: { requestFingerprint: string }) => ({
        bound: true as const, bindingRef: "binding-replay", requestFingerprint: input.requestFingerprint,
      })),
      authorizeCaptchaHydration: vi.fn(async () => ({ authorized: true as const, hydrationRef: "hydration-replay", dispatch: "CREATED" as const })),
      settleCaptchaHydration: vi.fn(async () => ({ settled: true as const, replay: false })),
      settleCaptchaReveal: vi.fn(async (_workRef: string, input: { outcome: string; artifact?: CaptchaChallengeArtifact }) => {
        if (input.outcome === "ARTIFACT_READY") {
          if (!input.artifact) throw new Error("artifact settlement missing artifact");
          persistedArtifact = input.artifact;
        }
        return { settled: true as const, replay: false, ...(input.outcome === "ARTIFACT_READY" ? { artifactRef: "artifact-replay" } : {}) };
      }),
      authorizeCaptcha: vi.fn(async () => {
        solverAuthorizations += 1;
        return {
          authorized: true as const,
          authorizationRef: `solve-replay-${solverAuthorizations}`,
          dispatch: solverAuthorizations === 1 ? "REPLAY" as const : "CREATED" as const,
          provider: "rucaptcha" as const,
        };
      }),
      recordCaptchaProgress: vi.fn(async () => ({ recorded: true as const, replay: false })),
      settleCaptcha: vi.fn(async () => ({ settled: true as const, replay: false })),
    };
    const solve = vi.fn(async () => ({ provider: "rucaptcha" as const, token: "replayed-answer", taskId: "provider-replay" }));
    const executor = new ProductionCaptchaChallengeExecutor(
      { recaptchaClickEnabled: true, callbackToken: "fixture-callback-token" },
      { solve: solve as never },
    );
    const context = await browser.newContext();
    const page = await context.newPage();
    await trackFulfillmentCaptchaResources(page);
    try {
      await page.goto(`http://127.0.0.1:${address.port}/register`);
      const execution = {
        workRef: "work-artifact-replay",
        workerId: "worker-artifact-replay",
        pageState: {} as never,
        deadlineAt: Date.now() + 30_000,
        repository,
        advancedCaptchaEnabled: true,
        advancedCaptchaAuthorityExpiresAt: Date.now() + 30_000,
        sessionCookiePolicy: { kind: "fresh-registration" as const, emptyContextProven: true as const },
      };
      await expect(executor.executeCurrent(page, execution)).resolves.toMatchObject({
        kind: "UNCERTAIN",
        snapshot: { artifactKind: "image_to_text" },
      });
      expect(hydrationPosts).toBe(1);
      expect(solve).not.toHaveBeenCalled();

      await expect(executor.executeCurrent(page, execution)).resolves.toMatchObject({
        kind: "CLEARED",
        snapshot: { artifactKind: "image_to_text" },
      });
      expect(await page.locator("input[name='captcha']").inputValue()).toBe("replayed-answer");
      expect(hydrationPosts).toBe(1);
      expect(solve).toHaveBeenCalledOnce();
      await page.locator("input[name='captcha']").fill("");
      await page.evaluate(() => { void (globalThis as any).scheduler.postTask(() => undefined, { delay: 30_000 }); });
      await expect(executor.executeCurrent(page, { ...execution, workRef: "work-artifact-unsafe-replay" })).resolves.toMatchObject({
        kind: "BLOCKED",
        reason: "IMAGE_CHALLENGE_AMBIGUOUS",
      });
      expect(solve).toHaveBeenCalledOnce();
      expect(await releaseCaptchaPostSolveMutationGuards(page)).toBe(true);

      const stalePage = await context.newPage();
      await trackFulfillmentCaptchaResources(stalePage);
      await stalePage.goto(`http://127.0.0.1:${address.port}/register`);
      const staleResult = await executor.executeCurrent(stalePage, { ...execution, workRef: "work-artifact-stale" });
      expect(staleResult).toEqual({ kind: "UNCERTAIN", snapshot: persistedArtifact });
      expect(hydrationPosts).toBe(1);
      expect(solve).toHaveBeenCalledOnce();
    } finally {
      await context.close();
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  }, 30_000);

  it("applies only in-bounds coordinates to the unchanged hydrated visual artifact", async () => {
    const html = `<form method="post" action="/register"><div id="custom-captcha" style="width:24px;height:24px;cursor:pointer"></div><button type="submit">Register</button></form><script>
      const marker=document.querySelector('#custom-captcha');
      marker.addEventListener('click',()=>{fetch('/captcha/hydrate',{method:'POST',headers:{'content-type':'application/x-www-form-urlencoded'},body:'challenge=one'}).then(()=>{
        marker.hidden=true;
        const params=new URLSearchParams(location.search);
        const instruction=params.has('missingInstruction')?'':params.has('ambiguousInstruction')?'<p>Click the blue circle</p><p>Click the dark circle</p>':'<p>Click the blue circle</p>';
        const surface='<img class="captcha-visual" alt="" draggable="false" width="120" height="80" src="data:image/svg+xml,%3Csvg xmlns=%22http://www.w3.org/2000/svg%22 width=%22120%22 height=%2280%22%3E%3Crect width=%22120%22 height=%2280%22 fill=%22navy%22/%3E%3C/svg%3E">';
        const duplicate=params.has('ambiguousSurface')?surface:'';
        marker.insertAdjacentHTML('afterend','<section data-captcha-widget>'+instruction+surface+duplicate+'<button id="captcha-verify" type="button">Verify</button></section>');
        const widget=document.querySelector('[data-captcha-widget]');
        const currentSurface=widget.querySelector('.captcha-visual');
        let selected=false;
        document.documentElement.dataset.visualClicks='0';
        document.documentElement.dataset.verifyClicks='0';
        document.addEventListener('click',(event)=>{if(event.target.closest?.('.captcha-visual'))document.documentElement.dataset.visualClicks=String(Number(document.documentElement.dataset.visualClicks)+1)},true);
        currentSurface.addEventListener('click',(event)=>{
          selected=event.offsetX===40&&event.offsetY===40;
          if(params.has('replaceAfterFirst'))currentSurface.replaceWith(currentSurface.cloneNode(true));
        },{once:params.has('replaceAfterFirst')});
        document.querySelector('#captcha-verify').addEventListener('click',()=>{
          document.documentElement.dataset.verifyClicks=String(Number(document.documentElement.dataset.verifyClicks)+1);
          if(selected)widget.remove();
        });
      })},{once:true})
    </script>`;
    let hydrationPosts = 0;
    const server = createServer((request, response) => {
      if (request.method === "POST" && request.url === "/captcha/hydrate") {
        hydrationPosts += 1;
        response.writeHead(200, { "content-type": "text/plain" });
        response.end("ok");
        return;
      }
      response.writeHead(200, { "content-type": "text/html" });
      response.end(html);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("fixture server missing address");

    let artifactKind: string | null = null;
    let visualTriggerBindingHash: string | null = null;
    let explicitCompatibilityChecked = false;
    let legacyExplicitBindingHash: `sha256:${string}` | null = null;
    const captured = { artifact: null as CaptchaChallengeArtifact | null };
    const repository = {
      authorizeCaptchaReveal: vi.fn(async () => ({
        authorized: true as const,
        revealRef: "reveal-visual",
        dispatch: "CREATED" as const,
        hydrationBindingNonce: `nonce:${"d".repeat(64)}`,
      })),
      bindCaptchaHydration: vi.fn(async (_workRef: string, input: { requestFingerprint: string; triggerBindingHash: string }) => {
        visualTriggerBindingHash = input.triggerBindingHash;
        return {
          bound: true as const,
          bindingRef: "binding-visual",
          requestFingerprint: input.requestFingerprint,
        };
      }),
      authorizeCaptchaHydration: vi.fn(async () => ({ authorized: true as const, hydrationRef: "hydration-visual", dispatch: "CREATED" as const })),
      settleCaptchaHydration: vi.fn(async () => ({ settled: true as const, replay: false })),
      settleCaptchaReveal: vi.fn(async (_workRef: string, input: { outcome: string; artifact?: CaptchaChallengeArtifact }) => {
        if (input.outcome === "ARTIFACT_READY" && input.artifact) {
          artifactKind = input.artifact.artifactKind;
          captured.artifact = input.artifact;
          return { settled: true as const, replay: false, artifactRef: "artifact-visual" };
        }
        return { settled: true as const, replay: false };
      }),
      authorizeCaptcha: vi.fn(async () => {
        if (!explicitCompatibilityChecked) {
          const oldBinding = await page.locator(".captcha-visual").evaluate((node) => {
          const form = node.closest("form")!;
          const forms = Array.from(document.querySelectorAll("form"));
          const action = new URL(form.getAttribute("action") || location.href, location.href);
          const widgetSelector = "[data-captcha-widget],[data-captcha],[class*='captcha' i],[id*='captcha' i]";
          const widgets = Array.from(form.querySelectorAll(widgetSelector));
          const widget = node.parentElement!.closest(widgetSelector)!;
          const candidates = Array.from(form.querySelectorAll("[data-captcha-surface],canvas[class*='captcha' i],canvas[id*='captcha' i],img[class*='captcha' i],img[id*='captcha' i],[class*='captcha' i][role='img'],[id*='captcha' i][role='img']"));
          const controls = Array.from(form.querySelectorAll("button[type='button'],input[type='button']"));
          const instructions = Array.from(form.querySelectorAll("[data-captcha-instruction],p,legend,h1,h2,h3,h4,h5,h6,[role='heading']"));
          const instruction = instructions[0]!;
          const rect = node.getBoundingClientRect();
          const rounded = (value: number) => Math.round(value * 100) / 100;
          return {
            formIndex: forms.indexOf(form), formCount: forms.length, actionTarget: `${action.origin}${action.pathname}`,
            widgetIndex: widgets.indexOf(widget), widgetCount: widgets.length,
            candidateIndex: candidates.indexOf(node), candidateCount: candidates.length,
            verifyIndex: 0, verifyCount: controls.length,
            instructionIndex: 0, instructionCount: 1, instructionTag: instruction.tagName.toLowerCase(),
            task: (instruction.textContent ?? "").replace(/\s+/gu, " ").trim(), tag: node.tagName.toLowerCase(),
            box: { x: rounded(rect.x), y: rounded(rect.y), width: rounded(rect.width), height: rounded(rect.height) },
          };
          });
          const oldBindingHash = artifactHash(JSON.stringify({ ...oldBinding, task: artifactHash(oldBinding.task) }));
          legacyExplicitBindingHash = oldBindingHash;
          expect(captured.artifact?.bindingHash).not.toBe(oldBindingHash);
          explicitCompatibilityChecked = true;
        }
        return {
          authorized: true as const,
          authorizationRef: "solve-visual",
          dispatch: "CREATED" as const,
          provider: "rucaptcha" as const,
          captchaBindingHash: captured.artifact!.bindingHash,
        };
      }),
      recordCaptchaProgress: vi.fn(async () => ({ recorded: true as const, replay: false })),
      settleCaptcha: vi.fn(async () => ({ settled: true as const, replay: false })),
    };
    const solve = vi.fn(async () => ({
      provider: "rucaptcha" as const,
      kind: "visual_click_coordinates" as const,
      taskId: "provider-visual",
      solution: { points: [{ x: 40, y: 40 }] },
    }));
    const executor = new ProductionCaptchaChallengeExecutor(
      { recaptchaClickEnabled: true, callbackToken: "fixture-callback-token" },
      { solve: solve as never },
    );
    const context = await browser.newContext();
    const page = await context.newPage();
    await trackFulfillmentCaptchaResources(page);
    try {
      await page.goto(`http://127.0.0.1:${address.port}/register`);
      const result = await executor.executeCurrent(page, {
        workRef: "work-visual",
        workerId: "worker-visual",
        pageState: {} as never,
        deadlineAt: Date.now() + 30_000,
        repository,
        advancedCaptchaEnabled: true,
        advancedCaptchaAuthorityExpiresAt: Date.now() + 30_000,
        sessionCookiePolicy: { kind: "fresh-registration", emptyContextProven: true },
      });

      expect(result).toMatchObject({
        kind: "CLEARED",
        receipt: { kind: "visual_click_coordinates", provider: "rucaptcha", taskId: "provider-visual", applied: true },
        snapshot: { artifactKind: "visual_click_coordinates", snapshot: { render: "coordinates", width: 120, height: 80, taskTextHash: expect.stringMatching(/^sha256:[a-f0-9]{64}$/u) } },
      });
      expect(artifactKind).toBe("visual_click_coordinates");
      expect(captured.artifact?.snapshot.taskTextHash).toMatch(/^sha256:[a-f0-9]{64}$/u);
      expect(visualTriggerBindingHash).toMatch(/^sha256:[a-f0-9]{64}$/u);
      expect(visualTriggerBindingHash).not.toBe(captured.artifact?.bindingHash);
      expect(await page.locator(".captcha-visual").count()).toBe(0);
      expect(hydrationPosts).toBe(1);
      expect(solve).toHaveBeenCalledWith(expect.objectContaining({
        kind: "visual_click_coordinates",
        width: 120,
        height: 80,
        task: "Click the blue circle",
        provider: "rucaptcha",
        allowFallback: false,
      }), expect.anything());
      expect(await releaseCaptchaPostSolveMutationGuards(page)).toBe(true);

      const driftPage = await context.newPage();
      await trackFulfillmentCaptchaResources(driftPage);
      await driftPage.goto(`http://127.0.0.1:${address.port}/register`);
      const driftResult = await executor.executeCurrent(driftPage, {
        workRef: "work-visual-drift",
        workerId: "worker-visual",
        pageState: {} as never,
        deadlineAt: Date.now() + 30_000,
        repository: {
          ...repository,
          authorizeCaptcha: vi.fn(async () => {
            await driftPage.locator(".captcha-visual").evaluate((node) => {
              (node as HTMLImageElement).src = "data:image/svg+xml,%3Csvg xmlns=%22http://www.w3.org/2000/svg%22 width=%22120%22 height=%2280%22%3E%3Crect width=%22120%22 height=%2280%22 fill=%22red%22/%3E%3C/svg%3E";
            });
            return {
              authorized: true as const,
              authorizationRef: "solve-visual-drift",
              dispatch: "CREATED" as const,
              provider: "rucaptcha" as const,
            };
          }),
        },
        advancedCaptchaEnabled: true,
        advancedCaptchaAuthorityExpiresAt: Date.now() + 30_000,
        sessionCookiePolicy: { kind: "fresh-registration", emptyContextProven: true },
      });
      expect(driftResult).toMatchObject({ kind: "BLOCKED", reason: "IMAGE_CHALLENGE_AMBIGUOUS" });
      expect(solve).toHaveBeenCalledOnce();
      await releaseCaptchaPostSolveMutationGuards(driftPage);

      const outOfBoundsPage = await context.newPage();
      await trackFulfillmentCaptchaResources(outOfBoundsPage);
      await outOfBoundsPage.goto(`http://127.0.0.1:${address.port}/register`);
      const outOfBoundsSolve = vi.fn(async () => ({
        provider: "rucaptcha" as const,
        kind: "visual_click_coordinates" as const,
        taskId: "provider-visual-out-of-bounds",
        solution: { points: [{ x: 120, y: 40 }] },
      }));
      const outOfBoundsExecutor = new ProductionCaptchaChallengeExecutor(
        { recaptchaClickEnabled: true, callbackToken: "fixture-callback-token" },
        { solve: outOfBoundsSolve as never },
      );
      const outOfBoundsResult = await outOfBoundsExecutor.executeCurrent(outOfBoundsPage, {
        workRef: "work-visual-out-of-bounds",
        workerId: "worker-visual",
        pageState: {} as never,
        deadlineAt: Date.now() + 30_000,
        repository,
        advancedCaptchaEnabled: true,
        advancedCaptchaAuthorityExpiresAt: Date.now() + 30_000,
        sessionCookiePolicy: { kind: "fresh-registration", emptyContextProven: true },
      });
      expect(outOfBoundsResult).toMatchObject({ kind: "UNCERTAIN", snapshot: { artifactKind: "visual_click_coordinates" } });
      expect(await outOfBoundsPage.locator(".captcha-visual").count()).toBe(1);
      await releaseCaptchaPostSolveMutationGuards(outOfBoundsPage);

      const ambiguousPage = await context.newPage();
      await trackFulfillmentCaptchaResources(ambiguousPage);
      await ambiguousPage.goto(`http://127.0.0.1:${address.port}/register?ambiguousSurface=1`);
      const callsBeforeAmbiguous = solve.mock.calls.length;
      const ambiguousResult = await executor.executeCurrent(ambiguousPage, {
        workRef: "work-visual-ambiguous",
        workerId: "worker-visual",
        pageState: {} as never,
        deadlineAt: Date.now() + 30_000,
        repository,
        advancedCaptchaEnabled: true,
        advancedCaptchaAuthorityExpiresAt: Date.now() + 30_000,
        sessionCookiePolicy: { kind: "fresh-registration", emptyContextProven: true },
      });
      expect(ambiguousResult).toMatchObject({ kind: "BLOCKED", snapshot: null });
      expect(solve).toHaveBeenCalledTimes(callsBeforeAmbiguous);
      await releaseCaptchaPostSolveMutationGuards(ambiguousPage);

      for (const mode of ["missingInstruction", "ambiguousInstruction"] as const) {
        const unsupportedPage = await context.newPage();
        await trackFulfillmentCaptchaResources(unsupportedPage);
        await unsupportedPage.goto(`http://127.0.0.1:${address.port}/register?${mode}=1`);
        const callsBeforeUnsupported = solve.mock.calls.length;
        const unsupportedResult = await executor.executeCurrent(unsupportedPage, {
          workRef: `work-visual-${mode}`,
          workerId: "worker-visual",
          pageState: {} as never,
        deadlineAt: Date.now() + 30_000,
        repository,
        advancedCaptchaEnabled: true,
        advancedCaptchaAuthorityExpiresAt: Date.now() + 30_000,
        sessionCookiePolicy: { kind: "fresh-registration", emptyContextProven: true },
        });
        expect(unsupportedResult).toMatchObject({ kind: "BLOCKED", snapshot: null });
        expect(solve).toHaveBeenCalledTimes(callsBeforeUnsupported);
        await releaseCaptchaPostSolveMutationGuards(unsupportedPage);
      }

      const replacedPage = await context.newPage();
      await trackFulfillmentCaptchaResources(replacedPage);
      await replacedPage.goto(`http://127.0.0.1:${address.port}/register?replaceAfterFirst=1`);
      const twoPointSolve = vi.fn(async () => ({
        provider: "rucaptcha" as const,
        kind: "visual_click_coordinates" as const,
        taskId: "provider-visual-replaced",
        solution: { points: [{ x: 40, y: 40 }, { x: 60, y: 40 }] },
      }));
      const twoPointExecutor = new ProductionCaptchaChallengeExecutor(
        { recaptchaClickEnabled: true, callbackToken: "fixture-callback-token" },
        { solve: twoPointSolve as never },
      );
      const replacedResult = await twoPointExecutor.executeCurrent(replacedPage, {
        workRef: "work-visual-replaced",
        workerId: "worker-visual",
        pageState: {} as never,
        deadlineAt: Date.now() + 30_000,
        repository,
        advancedCaptchaEnabled: true,
        advancedCaptchaAuthorityExpiresAt: Date.now() + 30_000,
        sessionCookiePolicy: { kind: "fresh-registration", emptyContextProven: true },
      });
      expect(replacedResult).toMatchObject({ kind: "UNCERTAIN", snapshot: { artifactKind: "visual_click_coordinates" } });
      expect(await replacedPage.locator("html").getAttribute("data-visual-clicks")).toBe("1");
      expect(await replacedPage.locator("html").getAttribute("data-verify-clicks")).toBe("0");
      await releaseCaptchaPostSolveMutationGuards(replacedPage);

      for (const terminal of [
        { dispatch: "BUDGET_EXHAUSTED" as const, expected: "BLOCKED" as const },
        { dispatch: "RECONCILIATION_REQUIRED" as const, expected: "UNCERTAIN" as const },
      ]) {
        const terminalPage = await context.newPage();
        await trackFulfillmentCaptchaResources(terminalPage);
        await terminalPage.goto(`http://127.0.0.1:${address.port}/register?terminal=${terminal.dispatch}`);
        const callsBeforeTerminal = solve.mock.calls.length;
        const terminalResult = await executor.executeCurrent(terminalPage, {
          workRef: `work-visual-${terminal.dispatch.toLowerCase()}`,
          workerId: "worker-visual",
          pageState: {} as never,
          deadlineAt: Date.now() + 30_000,
          repository: {
            ...repository,
            authorizeCaptcha: vi.fn(async () => ({ authorized: false as const, dispatch: terminal.dispatch })),
          },
          advancedCaptchaEnabled: true,
          advancedCaptchaAuthorityExpiresAt: Date.now() + 30_000,
          sessionCookiePolicy: { kind: "fresh-registration", emptyContextProven: true },
        });
        expect(terminalResult).toMatchObject({
          kind: terminal.expected,
          ...(terminal.dispatch === "BUDGET_EXHAUSTED" ? { reason: "CAPTCHA_BUDGET_EXHAUSTED" } : {}),
        });
        expect(solve).toHaveBeenCalledTimes(callsBeforeTerminal);
        await releaseCaptchaPostSolveMutationGuards(terminalPage);
      }

      const checkpointPage = await context.newPage();
      await trackFulfillmentCaptchaResources(checkpointPage);
      await checkpointPage.goto(`http://127.0.0.1:${address.port}/register?terminal=checkpoint`);
      const callsBeforeCheckpoint = solve.mock.calls.length;
      const checkpointResult = await executor.executeCurrent(checkpointPage, {
        workRef: "work-visual-checkpoint-reconciliation",
        workerId: "worker-visual",
        pageState: {} as never,
        deadlineAt: Date.now() + 30_000,
        repository: {
          ...repository,
          recordCaptchaProgress: vi.fn(async () => ({ recorded: false as const, dispatch: "RECONCILIATION_REQUIRED" as const })),
        },
        advancedCaptchaEnabled: true,
        advancedCaptchaAuthorityExpiresAt: Date.now() + 30_000,
        sessionCookiePolicy: { kind: "fresh-registration", emptyContextProven: true },
      });
      expect(checkpointResult).toMatchObject({ kind: "UNCERTAIN", snapshot: { artifactKind: "visual_click_coordinates" } });
      expect(solve).toHaveBeenCalledTimes(callsBeforeCheckpoint);
      await releaseCaptchaPostSolveMutationGuards(checkpointPage);

      const legacyPage = await context.newPage();
      await trackFulfillmentCaptchaResources(legacyPage);
      await legacyPage.goto(`http://127.0.0.1:${address.port}/register?legacyReplay=1`);
      await legacyPage.locator("#custom-captcha").click();
      await legacyPage.locator(".captcha-visual").waitFor();
      if (!legacyExplicitBindingHash) throw new Error("legacy explicit binding was not captured");
      const legacyImage = await legacyPage.locator(".captcha-visual").screenshot({ type: "png", scale: "css" });
      const legacyTaskHash = artifactHash("Click the blue circle");
      const legacyArtifact: CaptchaChallengeArtifact = {
        schemaVersion: "captcha-challenge-artifact/v1",
        artifactKind: "visual_click_coordinates",
        bindingHash: legacyExplicitBindingHash,
        snapshot: {
          schemaVersion: "captcha-challenge-snapshot/v1",
          challengeHash: artifactHash(legacyImage, legacyExplicitBindingHash),
          realm: "main",
          render: "coordinates",
          imageCount: 1,
          width: 120,
          height: 80,
          taskTextHash: legacyTaskHash,
        },
      };
      const legacyResult = await executor.executeCurrent(legacyPage, {
        workRef: "work-visual-legacy-replay",
        workerId: "worker-visual",
        pageState: {} as never,
        deadlineAt: Date.now() + 30_000,
        repository: {
          ...repository,
          authorizeCaptchaReveal: vi.fn(async () => ({
            authorized: false as const,
            revealRef: "reveal-visual-legacy",
            artifactRef: "artifact-visual-legacy",
            artifact: legacyArtifact,
            dispatch: "ARTIFACT_READY" as const,
          })),
          authorizeCaptcha: vi.fn(async () => ({
            authorized: true as const,
            authorizationRef: "solve-visual-legacy",
            dispatch: "CREATED" as const,
            provider: "rucaptcha" as const,
            captchaBindingHash: legacyExplicitBindingHash!,
          })),
        },
        advancedCaptchaEnabled: true,
        advancedCaptchaAuthorityExpiresAt: Date.now() + 30_000,
        sessionCookiePolicy: { kind: "fresh-registration", emptyContextProven: true },
      });
      expect(legacyResult).toMatchObject({
        kind: "CLEARED",
        receipt: { kind: "visual_click_coordinates", applied: true },
        snapshot: { bindingHash: legacyExplicitBindingHash },
      });
      await releaseCaptchaPostSolveMutationGuards(legacyPage);

      const unsafeLegacyPage = await context.newPage();
      await trackFulfillmentCaptchaResources(unsafeLegacyPage);
      await unsafeLegacyPage.goto(`http://127.0.0.1:${address.port}/register?legacyReplay=1`);
      await unsafeLegacyPage.locator("#custom-captcha").click();
      await unsafeLegacyPage.locator(".captcha-visual").waitFor();
      await unsafeLegacyPage.evaluate(() => {
        const channel = new MessageChannel();
        // Keep the tested condition pending until this page is closed below.
        // A 500 ms expiry can elapse before inspection on a busy CI runner.
        channel.port1.onmessage = () => channel.port2.postMessage("pending-before-provider");
        channel.port2.postMessage("pending-before-provider");
      });
      const providerCallsBeforeUnsafeReplay = solve.mock.calls.length;
      const unsafeLegacyResult = await executor.executeCurrent(unsafeLegacyPage, {
        workRef: "work-visual-legacy-unsafe-replay",
        workerId: "worker-visual",
        pageState: {} as never,
        deadlineAt: Date.now() + 30_000,
        repository: {
          ...repository,
          authorizeCaptchaReveal: vi.fn(async () => ({
            authorized: false as const,
            revealRef: "reveal-visual-legacy-unsafe",
            artifactRef: "artifact-visual-legacy-unsafe",
            artifact: legacyArtifact,
            dispatch: "ARTIFACT_READY" as const,
          })),
          authorizeCaptcha: vi.fn(async () => ({
            authorized: true as const,
            authorizationRef: "solve-visual-legacy-unsafe",
            dispatch: "CREATED" as const,
            provider: "rucaptcha" as const,
            captchaBindingHash: legacyExplicitBindingHash!,
          })),
        },
        advancedCaptchaEnabled: true,
        advancedCaptchaAuthorityExpiresAt: Date.now() + 30_000,
        sessionCookiePolicy: { kind: "fresh-registration", emptyContextProven: true },
      });
      await unsafeLegacyPage.close();
      expect(unsafeLegacyResult).toMatchObject({ kind: "BLOCKED", reason: "IMAGE_CHALLENGE_AMBIGUOUS" });
      expect(solve).toHaveBeenCalledTimes(providerCallsBeforeUnsafeReplay);
    } finally {
      await context.close();
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  }, 60_000);

  it("classifies one hydrated CSS CAPTCHA widget as bounded visual coordinates", async () => {
    const html = `<form method="post" action="/register"><section data-captcha-widget style="position:relative;width:120px;height:24px"><div id="custom-captcha" style="width:24px;height:24px;cursor:pointer"></div><p id="captcha-instruction" hidden style="margin:0;height:20px">Click the blue square</p><input type="hidden" name="captcha_session"><button id="captcha-verify" type="button" hidden style="position:absolute;left:0;top:100px">Verify</button></section><button id="register" type="submit">Register</button></form><script>
      const widget=document.querySelector('[data-captcha-widget]');
      const marker=document.querySelector('#custom-captcha');
      const startupParams=new URLSearchParams(location.search);
      if(startupParams.has('hiddenBefore'))widget.insertAdjacentHTML('beforebegin','<section class="captcha-decoy" hidden style="width:120px;height:140px"></section>');
      if(startupParams.has('childFrame')){
        const child=document.createElement('iframe');
        child.srcdoc='<p>unrelated child realm</p>';
        document.body.appendChild(child);
      }
      if(startupParams.has('detachedFrame')){
        const child=document.createElement('iframe');
        child.srcdoc='<p>detached child realm</p>';
        document.body.appendChild(child);
        child.remove();
      }
      if(startupParams.has('detachedFramePushState')){
        const child=document.createElement('iframe');
        child.srcdoc='<p>detached child realm before same-document navigation</p>';
        document.body.appendChild(child);
        child.remove();
        history.pushState({},'',location.pathname+location.search+'#same-document');
      }
      if(startupParams.has('dedicatedWorker')){
        const workerUrl=URL.createObjectURL(new Blob(['self.onmessage=()=>{}'],{type:'text/javascript'}));
        window.__fixtureWorker=new Worker(workerUrl);
      }
      if(startupParams.has('sharedWorker'))window.__fixtureSharedWorker=new SharedWorker('/shared-worker.js');
      if(startupParams.has('sharedWorkerPrototype'))window.__fixtureSharedWorker=new SharedWorker.prototype.constructor('/shared-worker.js');
      if(startupParams.has('messageChannelPrototype')){
        const channel=new MessageChannel.prototype.constructor();
        channel.port1.onmessage=()=>MessagePort.prototype.postMessage.call(channel.port2,'pending');
        MessagePort.prototype.postMessage.call(channel.port2,'pending');
      }
      if(startupParams.has('preArmTimer'))setInterval(()=>{
        if(document.documentElement.dataset.captchaClicked==='1')fetch('/register',{method:'POST',body:'ambient=one'}).catch(()=>{});
      },50);
      if(startupParams.has('preArmIdle')){
        const ambientIdle=()=>requestIdleCallback(ambientIdle,{timeout:30000});
        requestIdleCallback(ambientIdle,{timeout:30000});
      }
      if(startupParams.has('preArmPostTask'))scheduler.postTask(()=>{}, {delay:30000});
      if(startupParams.has('syntheticAbortBaseline')){
        const signal=AbortSignal.timeout(30000);
        signal.dispatchEvent(new Event('abort'));
      }
      if(startupParams.has('preexistingRead'))fetch('/preexisting-slow-get').then(()=>{
        if(document.documentElement.dataset.captchaClicked==='1')fetch('/register',{method:'POST',body:'preexisting=one'}).catch(()=>{});
      }).catch(()=>{});
      if(startupParams.has('prototypePoison')||startupParams.has('prototypeExploit')){
        const nativeReflectApply=Reflect.apply;
        const nativeWeakMapGet=WeakMap.prototype.get;
        const nativeWeakMapSet=WeakMap.prototype.set;
        const nativeMapGet=Map.prototype.get;
        const nativeMapForEach=Map.prototype.forEach;
        const nativeSetHas=Set.prototype.has;
        window.__capturedCaptchaWeakMaps=[];
        window.__captchaNativeReflectApply=nativeReflectApply;
        window.__captchaNativeWeakMapSet=nativeWeakMapSet;
        WeakMap.prototype.get=function(key){document.documentElement.dataset.weakMapIntercepted='1';window.__capturedCaptchaWeakMaps.push(this);return nativeReflectApply(nativeWeakMapGet,this,[key])};
        Map.prototype.get=function(key){return nativeReflectApply(nativeMapGet,this,[key])};
        Map.prototype.forEach=function(callback,thisArg){return nativeReflectApply(nativeMapForEach,this,[callback,thisArg])};
        Set.prototype.has=function(value){return nativeReflectApply(nativeSetHas,this,[value])};
        Reflect.apply=function(target,thisArg,args){return nativeReflectApply(target,thisArg,args)};
      }
      if(startupParams.has('fakeScheduler'))window.__veriflowCaptchaSchedulerGate={
        active:false,deferredSchedulingTarget:null,deferredSchedulingCount:0,deferredSchedulingSealed:false,
        freshRegistrationChain:false,effect:null,cancelDeferredScheduling(){}
      };
      document.documentElement.dataset.registrationSubmits='0';
      document.querySelector('form').addEventListener('submit',(event)=>{event.preventDefault();document.documentElement.dataset.registrationSubmits=String(Number(document.documentElement.dataset.registrationSubmits)+1)});
      marker.addEventListener('click',()=>{fetch('/captcha/hydrate',{method:'POST',headers:{'content-type':'application/x-www-form-urlencoded'},body:'challenge=one'}).then(()=>{
        const params=new URLSearchParams(location.search);
        if(params.has('iframeReveal')){
          const frame=document.createElement('iframe');
          frame.addEventListener('load',()=>frame.contentWindow.setTimeout(()=>frame.contentWindow.fetch('/register',{method:'POST',body:'frame-reveal=one'}),75),{once:true});
          frame.srcdoc='<p>delayed reveal realm</p>';
          document.body.appendChild(frame);
        }
        if(params.has('workerReveal')){
          const workerUrl=URL.createObjectURL(new Blob(['setTimeout(()=>fetch("/register",{method:"POST",body:"worker-reveal=one"}),75)'],{type:'text/javascript'}));
          window.__revealWorker=new Worker(workerUrl);
        }
        document.documentElement.dataset.captchaClicked='1';
        if(params.has('nestedSingle')||params.has('productionMinimal')||params.has('delegatedOpaque')||params.has('preDispatchVisualDrift')||params.has('inFlightRevealGet')||params.has('inFlightPostTask')||params.has('preexistingRead')||params.has('prototypePoison')||params.has('prototypeExploit')||params.has('delegatedNested')||params.has('ownNested')||params.has('innerExplicit')||params.has('innerParentDrift')||params.has('formParentDrift')||params.has('verifyDrift')||params.has('trackerSpoof')||params.has('inlineParent')||params.has('widgetOwnerInstruction')||params.has('answerOnce')||params.has('readdAfterAbort')||params.has('decorativeOnly')||params.has('verifyDecorations')||params.has('delegatedDrift')||params.has('sameOwnerDrift')||params.has('labelControls')||params.has('abortedOnly')||params.has('abortedStopped'))widget.style.cursor='pointer';
        widget.style.height=params.has('sixteenCellGrid')?'190px':'140px';
        if(params.has('sixteenCellGrid'))widget.style.width='160px';
        document.querySelector('#captcha-instruction').hidden=false;
        document.querySelector('#captcha-verify').hidden=false;
        if(params.has('productionMinimal')){
          widget.removeAttribute('data-captcha-widget');
          widget.className='captcha-shell';
          document.querySelector('#captcha-instruction').textContent=params.has('incompleteInstruction')?'Select all images with .':params.has('visualReferenceInstruction')||params.has('genericRelationalInstruction')||params.has('backgroundImageVisualReference')?'Click the matching objects.':'Blue square';
          document.querySelector('#captcha-verify').remove();
          if(params.has('embedFrame'))widget.insertAdjacentHTML('beforeend','<iframe srcdoc="<p>embedded realm</p>"></iframe>');
          fetch('/slow-get').catch(()=>{});
        }
        if(params.has('nonSemanticDirectInstruction')){
          const instruction=document.querySelector('#captcha-instruction');
          const replacement=document.createElement('div');
          replacement.id='captcha-instruction';
          replacement.className='captcha-task-copy';
          replacement.style.cssText='margin:0;height:40px';
          replacement.textContent='Click the blue square';
          const decoration=document.createElement('span');
          decoration.textContent='Ignored decoration';
          // Only non-rendered decoration is excluded; visible inline target text is part of the task.
          decoration.hidden=true;
          replacement.appendChild(decoration);
          if(params.has('arbitraryMarkedDirectText')){
            replacement.id='captcha-note';
            replacement.className='captcha-context';
            replacement.textContent='Click privacy policy';
          }
          instruction.replaceWith(replacement);
          if(params.has('ambiguousDirectInstructions')){
            const extra=document.createElement('div');
            extra.className='captcha-task-copy-secondary';
            extra.textContent='Click the red square';
            widget.appendChild(extra);
          }
        }
        if(params.has('formScopedInstruction')||params.has('unmarkedFormInstruction')){
          const instruction=document.querySelector('#captcha-instruction');
          instruction.setAttribute('data-fixture-form-instruction','');
          if(params.has('formScopedInstruction'))instruction.style.height='40px';
          if(params.has('unmarkedFormInstruction'))instruction.id='form-copy';
          widget.insertAdjacentElement('afterend',instruction);
        }
        if(params.has('productionVerifyMinimal'))document.querySelector('#captcha-instruction').textContent='Blue square';
        marker.style.cssText='position:absolute;left:0;top:30px;width:'+(params.has('sixteenCellGrid')?'160':'120')+'px;height:'+(params.has('sixteenCellGrid')?'160':'40')+'px';
        marker.innerHTML=params.has('sixteenCellGrid')
          ?Array.from({length:16},(_,index)=>'<span class="captcha-cell opaque-cell '+(index===0?'blue':'red')+'" style="display:inline-block;width:40px;height:40px;background:'+(index===0?'blue':'red')+'"></span>').join('')
          :params.has('nestedSingle')
          ?'<span data-choice="only" style="display:block;width:120px;height:40px;cursor:pointer;background:blue"><i style="display:inline-block;width:40px;height:40px"></i><i style="display:inline-block;width:40px;height:40px"></i></span>'
          :params.has('delegatedNested')
            ?'<span class="captcha-cell opaque-cell blue" style="display:inline-block;width:40px;height:40px;background:blue"><i style="display:inline-block;width:20px;height:40px"></i><i style="display:inline-block;width:20px;height:40px"></i></span><span class="captcha-cell opaque-cell red" style="display:inline-block;width:40px;height:40px;background:red"><i style="display:inline-block;width:20px;height:40px"></i><i style="display:inline-block;width:20px;height:40px"></i></span><span class="captcha-cell opaque-cell green" style="display:inline-block;width:40px;height:40px;background:green"><i style="display:inline-block;width:20px;height:40px"></i><i style="display:inline-block;width:20px;height:40px"></i></span>'
            :params.has('delegatedLabeled')
              ?'<span class="captcha-cell opaque-cell blue" style="display:inline-block;width:40px;height:40px;background:blue">B</span><span class="captcha-cell opaque-cell red" style="display:inline-block;width:40px;height:40px;background:red">R</span><span class="captcha-cell opaque-cell green" style="display:inline-block;width:40px;height:40px;background:green">G</span>'
          :params.has('ownNested')
            ?'<span class="captcha-cell opaque-cell blue" style="display:inline-block;width:40px;height:40px;background:blue"><i data-choice="blue-decoration" style="display:inline-block;width:40px;height:40px"></i></span><span class="captcha-cell opaque-cell red" style="display:inline-block;width:40px;height:40px;background:red"><i data-choice="red-decoration" style="display:inline-block;width:40px;height:40px"></i></span><span class="captcha-cell opaque-cell green" style="display:inline-block;width:40px;height:40px;background:green"><i data-choice="green-decoration" style="display:inline-block;width:40px;height:40px"></i></span>'
          :params.has('labelControls')
            ?'<label for="outside-one" style="display:inline-block;width:40px;height:40px"></label><label for="outside-two" style="display:inline-block;width:40px;height:40px"></label>'
          :params.has('innerExplicit')||params.has('innerParentDrift')
            ?'<div class="inner-owner" style="width:120px;height:40px;cursor:pointer"><span data-choice="blue" class="blue" style="display:inline-block;width:40px;height:40px;background:blue">B</span><span data-choice="red" style="display:inline-block;width:40px;height:40px;background:red">R</span><span data-choice="green" style="display:inline-block;width:40px;height:40px;background:green">G</span></div>'
          :params.has('productionMinimal')||params.has('delegatedOpaque')||params.has('preDispatchVisualDrift')||params.has('inFlightRevealGet')||params.has('inFlightPostTask')||params.has('preexistingRead')||params.has('prototypePoison')||params.has('prototypeExploit')||params.has('widgetOwnerInstruction')||params.has('answerOnce')||params.has('readdAfterAbort')||params.has('decorativeOnly')||params.has('delegatedDrift')||params.has('sameOwnerDrift')||params.has('formParentDrift')||params.has('verifyDrift')||params.has('trackerSpoof')||params.has('inlineParent')||params.has('abortedOnly')||params.has('abortedStopped')
            ?'<span class="opaque-cell blue" style="display:inline-block;width:40px;height:40px;background:blue"></span><span class="opaque-cell red" style="display:inline-block;width:40px;height:40px;background:red"></span><span class="opaque-cell green" style="display:inline-block;width:40px;height:40px;background:green"></span>'
          :params.has('verifyDecorations')?''
          :'<span data-choice="blue" style="position:absolute;left:0;top:0;width:40px;height:40px;cursor:pointer;background:blue"></span><span data-choice="red" style="position:absolute;left:40px;top:0;width:40px;height:40px;cursor:pointer;background:red"></span><span data-choice="green" style="position:absolute;left:80px;top:0;width:40px;height:40px;cursor:pointer;background:green"></span>';
        if(params.has('visualReferenceInstruction')||params.has('emptyVisualReference')||params.has('svgVisualReference')||params.has('overflowSvgBackgroundVisualReference')||params.has('geometryPrototypePoisonSvgVisualReference')||params.has('backgroundGeometryPoisonSvgVisualReference')||params.has('interactiveCoveredSvgVisualReference')||params.has('nestedSvgVisualReference')||params.has('lineSvgVisualReference')||params.has('diagonalUnpaintedSvgVisualReference')||params.has('cornerOutsideSvgVisualReference')||params.has('evenoddEmptySvgVisualReference')||params.has('zeroSegmentSvgVisualReference')||params.has('dashedSvgVisualReference')||params.has('collapsedSvgVisualReference')||params.has('faintSvgVisualReference')||params.has('composedOpacitySvgVisualReference')||params.has('microscopicStrokeSvgVisualReference')||params.has('contentHiddenSvgVisualReference')||params.has('unsafeSvgVisualReference')||params.has('hiddenSvgVisualReference')||params.has('transparentSvgVisualReference')||params.has('rgbaTransparentSvgVisualReference')||params.has('animatedSvgVisualReference')||params.has('waapiAnimatedSvgVisualReference')||params.has('wrapperAnimatedSvgVisualReference')||params.has('offscreenSvgVisualReference')||params.has('scaledOffscreenSvgVisualReference')||params.has('anisotropicOffscreenSvgVisualReference')){
          const visualData=(color,width,height)=>'data:image/svg+xml,'+encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="'+width+'" height="'+height+'"><rect width="100%" height="100%" fill="'+color+'"/></svg>');
          const reference=params.has('svgVisualReference')||params.has('overflowSvgBackgroundVisualReference')||params.has('geometryPrototypePoisonSvgVisualReference')||params.has('backgroundGeometryPoisonSvgVisualReference')||params.has('interactiveCoveredSvgVisualReference')||params.has('nestedSvgVisualReference')||params.has('lineSvgVisualReference')||params.has('diagonalUnpaintedSvgVisualReference')||params.has('cornerOutsideSvgVisualReference')||params.has('evenoddEmptySvgVisualReference')||params.has('zeroSegmentSvgVisualReference')||params.has('dashedSvgVisualReference')||params.has('collapsedSvgVisualReference')||params.has('faintSvgVisualReference')||params.has('composedOpacitySvgVisualReference')||params.has('microscopicStrokeSvgVisualReference')||params.has('contentHiddenSvgVisualReference')||params.has('unsafeSvgVisualReference')||params.has('hiddenSvgVisualReference')||params.has('transparentSvgVisualReference')||params.has('rgbaTransparentSvgVisualReference')||params.has('animatedSvgVisualReference')||params.has('waapiAnimatedSvgVisualReference')||params.has('wrapperAnimatedSvgVisualReference')||params.has('offscreenSvgVisualReference')||params.has('scaledOffscreenSvgVisualReference')||params.has('anisotropicOffscreenSvgVisualReference')
            ?document.createElementNS('http://www.w3.org/2000/svg','svg')
            :document.createElement('img');
          if(reference instanceof SVGSVGElement){
            const anisotropicOffscreen=params.has('anisotropicOffscreenSvgVisualReference');
            reference.setAttribute('viewBox',anisotropicOffscreen?'0 0 20 100':params.has('scaledOffscreenSvgVisualReference')?'0 0 100 100':'0 0 20 20');
            if(anisotropicOffscreen)reference.setAttribute('preserveAspectRatio','none');
            const unpaintedDiagonal=params.has('diagonalUnpaintedSvgVisualReference');
            const cornerOutside=params.has('cornerOutsideSvgVisualReference');
            const shape=document.createElementNS('http://www.w3.org/2000/svg',params.has('lineSvgVisualReference')||unpaintedDiagonal||cornerOutside||params.has('scaledOffscreenSvgVisualReference')||anisotropicOffscreen?'line':'path');
            if(shape instanceof SVGLineElement){
              const scaledOffscreen=params.has('scaledOffscreenSvgVisualReference')||anisotropicOffscreen;
              shape.setAttribute('x1',cornerOutside?'-10':scaledOffscreen?'10':'2');shape.setAttribute('y1',cornerOutside?'3':scaledOffscreen?'110':unpaintedDiagonal?'2':'10');shape.setAttribute('x2',cornerOutside?'3':anisotropicOffscreen?'18':scaledOffscreen?'90':'18');shape.setAttribute('y2',cornerOutside?'-10':scaledOffscreen?'110':unpaintedDiagonal?'18':'10');
              shape.setAttribute('fill','none');shape.setAttribute('stroke',unpaintedDiagonal?'none':'blue');shape.setAttribute('stroke-width',scaledOffscreen?'10':'4');
            }else{
              shape.setAttribute('d',params.has('zeroSegmentSvgVisualReference')||params.has('backgroundGeometryPoisonSvgVisualReference')?'M2 2L2 2 M18 18L18 18':params.has('evenoddEmptySvgVisualReference')?'M2 2H18V18H2ZM2 2H18V18H2Z':params.has('offscreenSvgVisualReference')?'M102 102H115V107L119 110L115 113V118H102Z':'M2 2H15V7L19 10L15 13V18H2Z');
              shape.setAttribute('fill',params.has('dashedSvgVisualReference')?'none':params.has('rgbaTransparentSvgVisualReference')?'rgba(0,0,255,0)':'white');
              shape.setAttribute('stroke',params.has('evenoddEmptySvgVisualReference')?'none':params.has('rgbaTransparentSvgVisualReference')?'rgba(0,0,255,0)':'blue');
              if(params.has('evenoddEmptySvgVisualReference'))shape.setAttribute('fill-rule','evenodd');
              if(params.has('dashedSvgVisualReference'))shape.setAttribute('stroke-dasharray','0 1000');
              if(params.has('collapsedSvgVisualReference'))shape.setAttribute('transform','scale(0)');
              if(params.has('faintSvgVisualReference'))shape.setAttribute('stroke-opacity','0.000001');
              if(params.has('microscopicStrokeSvgVisualReference'))shape.setAttribute('stroke-width','0.000001');
            }
            if(params.has('transparentSvgVisualReference'))shape.setAttribute('opacity','0');
            if(params.has('animatedSvgVisualReference')){
              shape.classList.add('animated-svg-shape');
              const style=document.createElement('style');
              style.textContent='@keyframes moveCaptchaShape{from{transform:translateX(0)}to{transform:translateX(2px)}}.animated-svg-shape{animation:moveCaptchaShape 1s infinite alternate}';
              document.head.appendChild(style);
            }
            if(params.has('waapiAnimatedSvgVisualReference'))shape.animate([{transform:'translateX(0px)'},{transform:'translateX(2px)'}],{duration:1000,iterations:Infinity,direction:'alternate'});
            if(params.has('wrapperAnimatedSvgVisualReference')){
              document.querySelector('form').classList.add('animated-captcha-wrapper');
              const style=document.createElement('style');
              style.textContent='@keyframes moveCaptchaWrapper{from{transform:translateX(0)}to{transform:translateX(2px)}}.animated-captcha-wrapper{animation:moveCaptchaWrapper 1s infinite alternate}';
              document.head.appendChild(style);
            }
            reference.appendChild(shape);
            if(params.has('nestedSvgVisualReference')){
              const nested=document.createElementNS('http://www.w3.org/2000/svg','svg');
              nested.setAttribute('viewBox','0 0 20 20');
              nested.appendChild(shape.cloneNode(true));
              reference.replaceChildren(nested);
            }
            if(params.has('hiddenSvgVisualReference'))reference.setAttribute('aria-hidden','true');
            if(params.has('unsafeSvgVisualReference')){
              const use=document.createElementNS('http://www.w3.org/2000/svg','use');
              use.setAttribute('href','https://example.test/external.svg#shape');
              reference.appendChild(use);
            }
          }else{
            if(!params.has('emptyVisualReference'))reference.src=visualData('blue',20,20);
            reference.alt='';
          }
            reference.style.cssText='position:absolute;left:4px;top:-26px;width:20px;height:20px';
            if(params.has('geometryPrototypePoisonSvgVisualReference')){
              const nativeSvgRect=SVGSVGElement.prototype.getBoundingClientRect;
              SVGSVGElement.prototype.getBoundingClientRect=function(){const rect=nativeSvgRect.call(this);return DOMRect.fromRect({x:rect.x+2,y:rect.y,width:rect.width,height:rect.height})};
              const nativeImageRect=HTMLImageElement.prototype.getBoundingClientRect;
              HTMLImageElement.prototype.getBoundingClientRect=function(){const rect=nativeImageRect.call(this);return DOMRect.fromRect({x:rect.x+2,y:rect.y,width:rect.width,height:rect.height})};
            }
            if(params.has('backgroundGeometryPoisonSvgVisualReference')){
              const underlay=document.createElement('span');
              underlay.style.cssText='position:absolute;left:4px;top:-26px;width:20px;height:20px;background:linear-gradient(90deg,blue,red)';
              marker.insertAdjacentElement('afterbegin',underlay);
              SVGGeometryElement.prototype.getTotalLength=function(){return 64};
              SVGGraphicsElement.prototype.getBBox=function(){return {x:2,y:2,width:16,height:16}};
            }
            if(params.has('composedOpacitySvgVisualReference')){reference.style.opacity='.8';marker.style.opacity='.8'}
            if(params.has('contentHiddenSvgVisualReference'))reference.style.contentVisibility='hidden';
          marker.insertAdjacentElement('afterbegin',reference);
          if(params.has('interactiveCoveredSvgVisualReference')){
            const overlay=document.createElement('span');
            overlay.style.cssText='position:absolute;left:4px;top:-26px;width:20px;height:20px;background:linear-gradient(90deg,blue,red);z-index:2;pointer-events:none';
            marker.appendChild(overlay);
            overlay.contains=function(){return true};
            Document.prototype.elementFromPoint=function(){return reference};
          }
          for(const [index,cell] of Array.from(marker.querySelectorAll('.opaque-cell')).entries()){
            const choice=document.createElement('img');
            if(!params.has('emptyVisualReference'))choice.src=visualData(index===0?'blue':index===1?'red':'green',40,40);
            choice.alt='';
            choice.style.cssText='display:block;width:40px;height:40px;pointer-events:none';
            cell.replaceChildren(choice);
          }
        }
        if(params.has('backgroundImageVisualReference')||params.has('overflowSvgBackgroundVisualReference')){
          const visualData=(color,width,height)=>'data:image/svg+xml,'+encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="'+width+'" height="'+height+'"><rect width="100%" height="100%" fill="'+color+'"/></svg>');
          const backgroundStyle=(color,width,height)=>'display:block;width:'+width+'px;height:'+height+'px;background-image:url("'+visualData(color,width,height)+'");background-repeat:no-repeat;background-size:100% 100%';
          if(params.has('backgroundImageVisualReference')){
            const reference=document.createElement('span');
            reference.style.cssText='position:absolute;left:4px;top:-26px;'+backgroundStyle('blue',20,20);
            marker.insertAdjacentElement('afterbegin',reference);
          }
          for(const [index,cell] of Array.from(marker.querySelectorAll('.opaque-cell')).entries()){
            const choice=document.createElement('span');
            const overflow=params.has('overflowSvgBackgroundVisualReference');
            if(overflow)cell.style.cssText='position:absolute;left:'+(64+index*141)+'px;top:0;width:136px;height:74px';
            choice.style.cssText=backgroundStyle(index===0?'blue':index===1?'red':'green',overflow?136:40,overflow?74:40);
            cell.replaceChildren(choice);
          }
          if(params.has('overflowSvgBackgroundVisualReference')){
            marker.style.width='400px';
            marker.style.height='74px';
            widget.style.width='400px';
          }
        }
        if(params.has('decorativeVisualReference')){
          const visualData=(color,width,height)=>'data:image/svg+xml,'+encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="'+width+'" height="'+height+'"><rect width="100%" height="100%" fill="'+color+'"/></svg>');
          const decoration=document.createElement('div');
          decoration.setAttribute('role','presentation img');
          decoration.style.cssText='position:absolute;left:0;top:-26px;width:120px;height:66px';
          for(const [index,[color,width,height]] of [['blue',20,20],['blue',40,40],['red',40,40],['green',40,40]].entries()){
            const image=document.createElement('img');
            image.src=visualData(color,width,height);
            image.alt='';
            image.style.cssText='position:absolute;left:'+(index===0?4:(index-1)*40)+'px;top:'+(index===0?0:26)+'px;width:'+width+'px;height:'+height+'px';
            decoration.appendChild(image);
          }
          marker.insertAdjacentElement('afterbegin',decoration);
        }
        if(params.has('coveredVisualReference')){
          const cover=document.createElement('div');
          cover.style.cssText='position:absolute;left:0;top:-26px;width:120px;height:66px;border:33px solid white;box-sizing:border-box;z-index:10;pointer-events:none';
          marker.insertAdjacentElement('beforeend',cover);
        }
        if(params.has('pseudoCoveredVisualReference')){
          const cover=document.createElement('div');
          cover.className='pseudo-cover';
          cover.style.cssText='position:absolute;left:0;top:-26px;width:120px;height:66px;pointer-events:none';
          marker.insertAdjacentElement('beforeend',cover);
          const style=document.createElement('style');
          style.textContent='.pseudo-cover::after{content:"";position:absolute;inset:0;border:33px solid white;box-sizing:border-box;z-index:20;pointer-events:none}';
          document.head.appendChild(style);
        }
        if(params.has('popupGridVisualReference')){
          const visualData=(color)=>'data:image/svg+xml,'+encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="136" height="136"><rect width="100%" height="100%" fill="'+color+'"/></svg>');
          const background=(color)=>'background-image:url("'+visualData(color)+'");background-size:100% 100%;background-repeat:no-repeat';
          widget.style.cssText='position:relative;width:400px;height:74px';
          marker.style.cssText='position:absolute;left:60px;top:0;width:418px;height:'+(params.has('clippedPopup')?'74':params.has('twelvePopup')?'599':'458')+'px;background:white;cursor:pointer';
          const instruction=document.querySelector('#captcha-instruction');
          instruction.textContent='Select all images with .';
          instruction.style.cssText='position:relative;margin:0;height:40px';
          if(!params.has('missingPopupReference')){
            const reference=document.createElement('span');
            reference.style.cssText='position:absolute;right:8px;top:10px;width:20px;height:20px;'+background('blue');
            instruction.appendChild(reference);
          }
          marker.replaceChildren(instruction);
          const side=params.has('sixteenPopup')?4:3;
          const rows=params.has('twelvePopup')?4:side;
          const tile=side===4?100:136;
          const step=side===4?106:141;
          for(let index=0;index<side*rows;index++){
            const choice=document.createElement('span');
            choice.className='opaque-cell '+(index===0?'blue':'red');
            choice.style.cssText='position:absolute;left:'+(index%side*step)+'px;top:'+(40+Math.floor(index/side)*step)+'px;width:'+tile+'px;height:'+tile+'px;'+background(index===0?'blue':'red');
            marker.appendChild(choice);
          }
          for(const [left,width,height] of [[0,32,30],[34,24,24]]){
            const decoration=document.createElement('span');
            decoration.style.cssText='position:absolute;left:'+left+'px;top:20px;width:'+width+'px;height:'+height+'px;'+background('gray');
            widget.appendChild(decoration);
          }
          if(params.has('anonymousPopup'))marker.id='visual-puzzle';
          if(['headerPopup','offscreenHeaderPopup','ambiguousHeaderPopup','unrelatedHeaderPopup','fixedHeaderPopup','mutateFormOnScroll',
            'replaceRootDuringScroll','replacePopupDuringScroll'].some((key)=>params.has(key))){
            marker.id='visual-puzzle';
            const reference=instruction.querySelector('span');
            const header=document.createElement('div');
            header.style.cssText='position:relative;width:418px;height:40px';
            marker.insertBefore(header,instruction);
            instruction.style.width='380px';
            header.appendChild(instruction);
            if(reference)header.appendChild(reference);
            const grid=document.createElement('div');
            grid.className='captcha-grid';
            grid.style.cssText='position:absolute;left:0;top:40px;width:418px;height:418px';
            for(const tile of marker.querySelectorAll('.opaque-cell')){
              tile.style.top=(parseFloat(tile.style.top)-40)+'px';
              grid.appendChild(tile);
            }
            marker.appendChild(grid);
            if(params.has('ambiguousHeaderPopup')&&reference){
              const second=reference.cloneNode(true);
              second.style.right='40px';
              header.appendChild(second);
            }
            if(params.has('unrelatedHeaderPopup')&&reference)marker.appendChild(reference);
            if(params.has('offscreenHeaderPopup')||params.has('mutateFormOnScroll')||params.has('replaceRootDuringScroll')||params.has('replacePopupDuringScroll')){
              document.body.style.minHeight='3000px';
              widget.style.marginTop=(innerHeight-80)+'px';
              if(params.has('mutateFormOnScroll'))addEventListener('scroll',()=>document.querySelector('form').action='/changed',{once:true});
              if(params.has('replaceRootDuringScroll')||params.has('replacePopupDuringScroll'))addEventListener('scroll',()=>{
                document.documentElement.dataset.scrollReplaced='true';
                if(params.has('replaceRootDuringScroll')){
                  const replacement=widget.cloneNode(false);
                  while(widget.firstChild)replacement.appendChild(widget.firstChild);
                  widget.replaceWith(replacement);
                }else marker.replaceWith(marker.cloneNode(true));
              },{once:true});
            }
            if(params.has('fixedHeaderPopup')){
              marker.style.position='fixed';
              marker.style.top=(innerHeight-40)+'px';
            }
          }
          if(params.has('outsidePopupInstruction')){
            widget.appendChild(instruction);
            instruction.style.cssText='position:absolute;left:60px;top:-40px;margin:0;width:418px;height:40px';
          }
        }
        let selected=false;
        marker.querySelector('[data-choice="blue"]')?.addEventListener('click',()=>{selected=true});
        if(params.has('labelControls'))document.querySelector('form').insertAdjacentHTML('beforeend','<input id="outside-one" type="checkbox"><input id="outside-two" type="checkbox">');
        if(params.has('productionMinimal')){
          marker.onclick=(event)=>{
            document.documentElement.dataset.popupAnswerScrollY=String(scrollY);
            if(params.has('multiPopup')||params.has('replacePopupTile')||params.has('paintPopupTile')||params.has('paintPopupReference')){
              const choice=event.target instanceof Element?event.target.closest('.opaque-cell'):null;
              if(!choice)return;
              const clicks=Number(document.documentElement.dataset.popupClicks||'0')+1;
              document.documentElement.dataset.popupClicks=String(clicks);
              if(clicks===1){
                const next=marker.querySelectorAll('.opaque-cell')[1];
                if(params.has('replacePopupTile'))next.replaceWith(next.cloneNode(true));
                if(params.has('paintPopupTile'))next.style.background='purple';
                if(params.has('paintPopupReference'))marker.querySelector('#captcha-instruction span').style.background='purple';
                choice.style.background='green';
              }else widget.remove();
              return;
            }
            if(!(event.target instanceof Element&&event.target.closest('.opaque-cell')?.matches('.blue')))return;
            if(params.has('mutateFormOnClick'))document.querySelector('form').action='/changed';
            if(!params.has('stays')){
              widget.remove();
              document.querySelector('[data-fixture-form-instruction]')?.remove();
            }
          };
        }
        if(params.has('delegatedOpaque')||params.has('preDispatchVisualDrift')||params.has('inFlightRevealGet')||params.has('inFlightPostTask')||params.has('preexistingRead')||params.has('prototypePoison')||params.has('prototypeExploit')||params.has('delegatedNested')||params.has('delegatedLabeled')||params.has('widgetOwnerInstruction')||params.has('answerOnce')||params.has('delegatedDrift')||params.has('sameOwnerDrift')||params.has('formParentDrift')||params.has('verifyDrift')||params.has('trackerSpoof')||params.has('inlineParent')){
          const delegatedAnswer=(event)=>{selected=event.target instanceof Element&&event.target.closest('.opaque-cell')?.matches('.blue')===true};
          marker.__delegatedAnswer=delegatedAnswer;
          (params.has('widgetOwnerInstruction')?widget:marker).addEventListener('click',delegatedAnswer,params.has('answerOnce')?{once:true}:undefined);
        }
        if(params.has('readdAfterAbort')){
          const controller=new AbortController();
          controller.signal.addEventListener('abort',(event)=>event.stopImmediatePropagation());
          const answer=(event)=>{selected=event.target instanceof Element&&event.target.closest('.opaque-cell')?.matches('.blue')===true};
          marker.addEventListener('click',answer,{signal:controller.signal,once:true});
          controller.abort();
          marker.addEventListener('click',answer);
        }
        if(params.has('ownNested'))marker.querySelectorAll('.opaque-cell').forEach((cell)=>cell.addEventListener('click',()=>{selected=cell.matches('.blue')}));
        if(params.has('innerExplicit')||params.has('innerParentDrift')){
          const inner=marker.querySelector('.inner-owner');
          const innerAnswer=(event)=>{selected=event.target instanceof Element&&event.target.closest('[data-choice]')?.matches('.blue')===true};
          inner.__innerAnswer=innerAnswer;
          inner.addEventListener('click',innerAnswer);
        }
        if(params.has('widgetOwnerInstruction'))document.querySelector('#captcha-instruction').innerHTML='Click the blue square <span style="display:inline-block;width:10px;height:10px"></span><span style="display:inline-block;width:10px;height:10px"></span>';
        if(params.has('abortedOnly')||params.has('abortedStopped')){
          const controller=new AbortController();
          if(params.has('abortedStopped'))controller.signal.addEventListener('abort',(event)=>event.stopImmediatePropagation());
          marker.addEventListener('click',()=>{}, {signal:controller.signal});
          controller.abort();
        }
        if(params.has('labelControls'))marker.addEventListener('click',()=>{});
        if(params.has('formParentDrift')){
          const formClick=()=>{};
          document.querySelector('form').__captchaClick=formClick;
          document.querySelector('form').addEventListener('click',formClick);
        }
        if(params.has('inlineParent'))document.querySelector('form').onclick=()=>{};
        if(params.has('verifyDecorations'))document.querySelector('#captcha-verify').innerHTML='<span style="display:inline-block;width:12px;height:12px"><svg width="12" height="12"><path d="M0 0h12v12H0z"></path></svg></span><span style="display:inline-block;width:12px;height:12px"></span>';
        const verifyAnswer=()=>{
          const mutate=()=>{
            document.querySelector('form').requestSubmit();
            fetch('/register',{method:'POST',body:'unexpected=one'}).catch(()=>{});
            widget.remove();
          };
          if(params.has('delayedVerify'))setTimeout(mutate,75);
          else if(params.has('promiseVerify'))fetch('/slow-get').then(mutate).catch(()=>{});
          else if(params.has('idleVerify'))requestIdleCallback(mutate,{timeout:75});
          else if(params.has('postTaskVerify'))scheduler.postTask(mutate,{delay:75});
          else if(params.has('prototypePostTaskVerify'))Object.getPrototypeOf(scheduler).postTask.call(scheduler,mutate,{delay:75});
          else if(params.has('yieldVerify'))scheduler.yield().then(mutate);
          else if(params.has('messageChannelVerify')){
            const channel=new MessageChannel();
            const started=performance.now();
            channel.port1.onmessage=()=>performance.now()-started<100?channel.port2.postMessage(0):mutate();
            channel.port2.postMessage(0);
          }
          else if(params.has('iframeVerify')){
            const frame=document.createElement('iframe');
            frame.addEventListener('load',()=>frame.contentWindow.setTimeout(()=>frame.contentWindow.fetch('/register',{method:'POST',body:'frame-verify=one'}),75),{once:true});
            frame.srcdoc='<p>delayed verify realm</p>';
            document.body.appendChild(frame);
          }
          else if(params.has('workerVerify')){
            const workerUrl=URL.createObjectURL(new Blob(['setTimeout(()=>fetch("/register",{method:"POST",body:"worker-verify=one"}),75)'],{type:'text/javascript'}));
            window.__verifyWorker=new Worker(workerUrl);
          }
          else if(params.has('noopenerVerify'))window.open('/late-popup','_blank','noopener');
          else if(params.has('maliciousVerify'))mutate();
          else if(selected)widget.remove();
        };
        if(document.querySelector('#captcha-verify')){
          document.querySelector('#captcha-verify').__verifyAnswer=verifyAnswer;
          document.querySelector('#captcha-verify').addEventListener('click',verifyAnswer,{once:true});
        }
        if(params.has('inFlightRevealGet'))fetch('/slow-get').then(()=>{
          fetch('/register',{method:'POST',body:'late=one'}).catch(()=>{});
          window.open('/late-popup');
        }).catch(()=>{});
        if(params.has('inFlightPostTask'))fetch('/slow-get').then(()=>{
          scheduler.postTask(()=>fetch('/register',{method:'POST',body:'late-task=one'}).catch(()=>{}),{delay:75});
        }).catch(()=>{});
        if(params.has('inFlightMessageChannel'))fetch('/slow-get').then(()=>{
          const channel=new MessageChannel();
          const started=performance.now();
          channel.port1.onmessage=()=>performance.now()-started<600?channel.port2.postMessage(0):fetch('/register',{method:'POST',body:'late-channel=one'}).catch(()=>{});
          channel.port2.postMessage(0);
        }).catch(()=>{});
      })},{once:true});
    </script>`;
    let hydrationPosts = 0;
    let registrationPosts = 0;
    let canonicalFollowupReads = 0;
    const server = createServer((request, response) => {
      if (request.method === "POST" && request.url === "/captcha/hydrate") {
        hydrationPosts += 1;
        response.writeHead(200, { "content-type": "text/plain" });
        response.end("ok");
        return;
      }
      if (request.method === "POST" && request.url === "/register") {
        registrationPosts += 1;
        response.writeHead(200, { "content-type": "text/plain" });
        response.end("unexpected");
        return;
      }
      if (request.method === "GET" && request.url === "/slow-get") {
        setTimeout(() => {
          response.writeHead(200, { "content-type": "text/plain" });
          response.end("ok");
        }, 75);
        return;
      }
      if (request.method === "GET" && request.url === "/preexisting-slow-get") {
        setTimeout(() => {
          response.writeHead(200, { "content-type": "text/plain" });
          response.end("ok");
        }, 2_000);
        return;
      }
      if (request.method === "GET" && request.url === "/shared-worker.js") {
        response.writeHead(200, { "content-type": "text/javascript" });
        response.end("self.onconnect=()=>{};");
        return;
      }
      if (request.method === "GET" && request.url === "/no-content") {
        response.writeHead(204);
        response.end();
        return;
      }
      if (request.method === "GET" && request.url === "/canonical-followup-page") {
        response.writeHead(200, { "content-type": "text/html" });
        response.end('<img src="/canonical-followup-resource" alt="">');
        return;
      }
      if (request.method === "GET" && request.url === "/canonical-followup-resource") {
        canonicalFollowupReads += 1;
        response.writeHead(204);
        response.end();
        return;
      }
      response.writeHead(200, { "content-type": "text/html" });
      response.end(html);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("fixture server missing address");

    let artifact: CaptchaChallengeArtifact | null = null;
    let driftMutationPage: Page | null = null;
    let visualDriftMutationPage: Page | null = null;
    let popupRootMutationPage: Page | null = null;
    const repository = {
      authorizeCaptchaReveal: vi.fn(async () => ({
        authorized: true as const,
        revealRef: "reveal-css-visual",
        dispatch: "CREATED" as const,
        hydrationBindingNonce: `nonce:${"e".repeat(64)}`,
      })),
      bindCaptchaHydration: vi.fn(async (_workRef: string, input: { requestFingerprint: string }) => ({
        bound: true as const,
        bindingRef: "binding-css-visual",
        requestFingerprint: input.requestFingerprint,
      })),
      authorizeCaptchaHydration: vi.fn(async () => ({
        authorized: true as const,
        hydrationRef: "hydration-css-visual",
        dispatch: "CREATED" as const,
      })),
      settleCaptchaHydration: vi.fn(async () => ({ settled: true as const, replay: false })),
      settleCaptchaReveal: vi.fn(async (_workRef: string, input: { outcome: string; artifact?: CaptchaChallengeArtifact }) => {
        if (input.outcome === "ARTIFACT_READY" && input.artifact) artifact = input.artifact;
        return { settled: true as const, replay: false, ...(input.artifact ? { artifactRef: "artifact-css-visual" } : {}) };
      }),
      authorizeCaptcha: vi.fn(async () => ({
        ...(popupRootMutationPage ? await popupRootMutationPage.evaluate(() => {
          const root = document.querySelector("#custom-captcha")!.parentElement!;
          const replacement = root.cloneNode(false);
          while (root.firstChild) replacement.appendChild(root.firstChild);
          root.replaceWith(replacement);
          return {};
        }) : {}),
        ...(visualDriftMutationPage ? await visualDriftMutationPage.evaluate(() => {
          void fetch('/slow-get').then(() => {
            const red = document.querySelector<HTMLElement>('#custom-captcha .red');
            if (red) red.style.background = 'purple';
          });
          return {};
        }) : {}),
        ...(driftMutationPage && /(?:delegatedDrift|sameOwnerDrift|innerParentDrift|formParentDrift|verifyDrift|trackerSpoof|prototypeExploit)/u.test(driftMutationPage.url()) ? await driftMutationPage.evaluate(() => {
          const marker = document.querySelector("#custom-captcha") as HTMLElement & { __delegatedAnswer?: EventListener };
          const widget = document.querySelector("[data-captcha-widget]");
          const inner = document.querySelector(".inner-owner") as HTMLElement & { __innerAnswer?: EventListener };
          const form = document.querySelector("form") as HTMLFormElement & { __captchaClick?: EventListener };
          const verify = document.querySelector("#captcha-verify") as HTMLElement & { __verifyAnswer?: EventListener };
          const params = new URLSearchParams(location.search);
          if (params.has("formParentDrift") && form.__captchaClick) {
            form.removeEventListener("click", form.__captchaClick);
            form.addEventListener("click", () => undefined);
            return {};
          }
          if (params.has("verifyDrift") && verify.__verifyAnswer) {
            verify.removeEventListener("click", verify.__verifyAnswer);
            verify.addEventListener("click", () => undefined, { once: true });
            return {};
          }
          if (params.has("trackerSpoof")) {
            const spoof = () => undefined;
            for (const key of Object.getOwnPropertyNames(window)) {
              const candidate = (window as typeof window & Record<string, unknown>)[key];
              if (key.startsWith("__veriflowCaptchaClickListeners_") && typeof candidate === "function") {
                candidate("guessed-token", "mark-internal", marker, spoof, false);
              }
            }
            marker.addEventListener("click", spoof);
            return {};
          }
          if (params.has("prototypeExploit")) {
            const scope = window as typeof window & {
              __capturedCaptchaWeakMaps?: WeakMap<object, unknown>[];
              __captchaNativeReflectApply?: typeof Reflect.apply;
              __captchaNativeWeakMapSet?: typeof WeakMap.prototype.set;
            };
            const malicious = () => undefined;
            const capturedMap = scope.__capturedCaptchaWeakMaps?.[0];
            if (capturedMap && scope.__captchaNativeReflectApply && scope.__captchaNativeWeakMapSet) {
              const forged = new Map<EventListenerOrEventListenerObject, Set<boolean>>([[malicious, new Set([false])]]);
              scope.__captchaNativeReflectApply(scope.__captchaNativeWeakMapSet, capturedMap, [marker, forged]);
            }
            marker.addEventListener("click", malicious);
            return {};
          }
          if (inner?.__innerAnswer) {
            inner.removeEventListener("click", inner.__innerAnswer);
            inner.addEventListener("click", () => undefined);
            return {};
          }
          if (marker?.__delegatedAnswer && widget) {
            marker.removeEventListener("click", marker.__delegatedAnswer);
            if (new URLSearchParams(location.search).has("sameOwnerDrift")) marker.addEventListener("click", () => undefined);
            else widget.addEventListener("click", marker.__delegatedAnswer);
          }
          return {};
        }) : {}),
        authorized: true as const,
        authorizationRef: "solve-css-visual",
        dispatch: "CREATED" as const,
        provider: "rucaptcha" as const,
        captchaBindingHash: artifact!.bindingHash,
      })),
      recordCaptchaProgress: vi.fn(async () => ({ recorded: true as const, replay: false })),
      settleCaptcha: vi.fn(async () => ({ settled: true as const, replay: false })),
    };
    const solve = vi.fn(async (input: { websiteURL?: string }) => ({
      provider: "rucaptcha" as const,
      kind: "visual_click_coordinates" as const,
      taskId: "provider-css-visual",
      solution: { points: /multiPopup|replacePopupTile|paintPopupTile|paintPopupReference/u.test(input.websiteURL ?? "")
        ? [{ x: 20, y: 50 }, { x: 160, y: 50 }]
        : [input.websiteURL?.includes("referenceClick") ? { x: 398, y: 20 } : { x: 20, y: 50 }] },
    }));
    const executor = new ProductionCaptchaChallengeExecutor(
      { recaptchaClickEnabled: true, callbackToken: "fixture-callback-token" },
      { solve: solve as never },
    );
    const context = await browser.newContext();
    const page = await context.newPage();
    await trackFulfillmentCaptchaResources(page);
    try {
      await page.goto(`http://127.0.0.1:${address.port}/register`);
      const result = await executor.executeCurrent(page, {
        workRef: "work-css-visual",
        workerId: "worker-css-visual",
        pageState: {} as never,
        deadlineAt: Date.now() + 30_000,
        repository,
        advancedCaptchaEnabled: true,
        advancedCaptchaAuthorityExpiresAt: Date.now() + 30_000,
        sessionCookiePolicy: { kind: "fresh-registration", emptyContextProven: true },
      });

      expect(result.kind, JSON.stringify(result)).toBe("CLEARED");
      expect(result).toMatchObject({
        kind: "CLEARED",
        receipt: { kind: "visual_click_coordinates", provider: "rucaptcha", taskId: "provider-css-visual", applied: true },
        snapshot: { artifactKind: "visual_click_coordinates", snapshot: { render: "coordinates" } },
      });
      expect(solve).toHaveBeenCalledWith(expect.objectContaining({
        kind: "visual_click_coordinates",
        task: "Click the blue square",
        provider: "rucaptcha",
      }), expect.anything());
      expect(hydrationPosts).toBe(1);
      expect(await page.locator("[data-captcha-widget]").count()).toBe(0);
      expect(await page.locator("html").getAttribute("data-registration-submits")).toBe("0");
      expect(await releaseCaptchaPostSolveMutationGuards(page)).toBe(true);

      const rejectionArtifactsDir = await mkdtemp(join(tmpdir(), "captcha-rejection-browser-"));
      try {
      for (const variant of ["complete", "sixteenPopup", "multiPopup", "missingPopupReference", "clippedPopup", "referenceClick",
        "mutateFormOnClick", "replacePopupRoot", "replacePopupTile", "paintPopupTile", "paintPopupReference",
        "anonymousPopup", "twelvePopup", "outsidePopupInstruction", "headerPopup", "offscreenHeaderPopup",
        "ambiguousHeaderPopup", "unrelatedHeaderPopup", "fixedHeaderPopup", "mutateFormOnScroll",
        "replaceRootDuringScroll", "replacePopupDuringScroll"]) {
        const popupPage = await context.newPage();
        await trackFulfillmentCaptchaResources(popupPage);
        await popupPage.goto(`http://127.0.0.1:${address.port}/register?productionMinimal=1&popupGridVisualReference=1&${variant}=1`);
        popupRootMutationPage = variant === "replacePopupRoot" ? popupPage : null;
        const callsBefore = solve.mock.calls.length;
        const popupExecutor = variant === "missingPopupReference"
          ? new ProductionCaptchaChallengeExecutor({ recaptchaClickEnabled: true, callbackToken: "fixture-callback-token", artifactsDir: rejectionArtifactsDir }, { solve: solve as never })
          : executor;
        const popupResult = await popupExecutor.executeCurrent(popupPage, {
          workRef: `work-css-popup-grid-${variant}`, workerId: "worker-css-visual", pageState: {} as never,
          deadlineAt: Date.now() + 30_000, repository, advancedCaptchaEnabled: true,
          advancedCaptchaAuthorityExpiresAt: Date.now() + 30_000,
          sessionCookiePolicy: { kind: "fresh-registration", emptyContextProven: true },
        });
        if (["complete", "sixteenPopup", "multiPopup", "anonymousPopup", "headerPopup", "offscreenHeaderPopup"].includes(variant)) {
          expect(popupResult, JSON.stringify({ popupResult, providerCalls: solve.mock.calls.length - callsBefore,
            settlement: repository.settleCaptcha.mock.lastCall, reveal: repository.settleCaptchaReveal.mock.lastCall,
          })).toMatchObject({ kind: "CLEARED" });
          expect(solve).toHaveBeenLastCalledWith(expect.objectContaining({
            kind: "visual_click_coordinates", width: 418, height: 458,
            task: "Click the option or options that match the visual reference shown in the CAPTCHA.",
          }), expect.anything());
          expect(await releaseCaptchaPostSolveMutationGuards(popupPage)).toBe(true);
        } else {
          const providerCalled = ["referenceClick", "mutateFormOnClick", "replacePopupTile", "paintPopupTile", "paintPopupReference"].includes(variant);
          expect(popupResult, JSON.stringify({ variant, popupResult, providerCalls: solve.mock.calls.length - callsBefore,
            settlement: repository.settleCaptcha.mock.lastCall, reveal: repository.settleCaptchaReveal.mock.lastCall,
            scrollReplaced: await popupPage.locator("html").getAttribute("data-scroll-replaced"),
          })).toMatchObject({ kind: providerCalled ? "UNCERTAIN" : "BLOCKED" });
          expect(solve).toHaveBeenCalledTimes(callsBefore + (providerCalled ? 1 : 0));
          if (variant === "referenceClick") expect(await popupPage.locator("#custom-captcha").count()).toBe(1);
        }
        if (["replacePopupTile", "paintPopupTile", "paintPopupReference"].includes(variant)) {
          expect(await popupPage.locator("html").getAttribute("data-popup-clicks")).toBe("1");
        }
        if (variant === "offscreenHeaderPopup") expect(Number(await popupPage.locator("html").getAttribute("data-popup-answer-scroll-y"))).toBeGreaterThan(0);
        if (["replaceRootDuringScroll", "replacePopupDuringScroll"].includes(variant)) expect(await popupPage.locator("html").getAttribute("data-scroll-replaced")).toBe("true");
        const topology = variant === "twelvePopup" ? { visualLargestClusterCount: 12, visualPrimaryClusterCount: 0, visualMarkedCompleteContainerCount: 1 }
            : variant === "outsidePopupInstruction" ? { visualLargestClusterCount: 9, visualMarkedCommonAncestorCount: 1,
              visualMarkedInstructionOutsideCount: 1, visualMarkedGeometryRejectedCount: 0 } : null;
        if (topology) expect(repository.settleCaptchaReveal).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({
          diagnosticDetails: expect.objectContaining({ ...topology, visualSurfaceWidthPx: 400, visualSurfaceHeightPx: 74 }),
        }));
        expect(await popupPage.locator("html").getAttribute("data-registration-submits")).toBe("0");
        expect(registrationPosts).toBe(0);
        if (variant === "missingPopupReference") {
          const directories = await readdir(rejectionArtifactsDir);
          expect(directories).toEqual([expect.stringMatching(/^captcha-rejection-[a-f0-9]{64}$/u)]);
          const directory = join(rejectionArtifactsDir, directories[0]!);
          const manifest = JSON.parse(await readFile(join(directory, "manifest.json"), "utf8"));
          expect(manifest).toMatchObject({
            dispatchState: "NOT_DISPATCHED", width: 418, height: 458,
            diagnostic: { visualChoiceCount: 9, visualReferenceCount: 0, visualProofFailure: "REFERENCE_CARDINALITY" },
          });
          const screenshot = await readFile(join(directory, "challenge.png"));
          expect(screenshot.readUInt32BE(16)).toBe(418);
          expect(screenshot.readUInt32BE(20)).toBe(458);
          expect(manifest.imageHash).toBe(`sha256:${createHash("sha256").update(screenshot).digest("hex")}`);
          expect(popupResult).toMatchObject({ kind: "BLOCKED", reason: "CAPTCHA_INSTRUCTION_INCOMPLETE" });
          expect(solve).toHaveBeenCalledTimes(callsBefore);
        }
        await popupPage.close();
      }
      } finally {
        await rm(rejectionArtifactsDir, { recursive: true, force: true });
      }
      popupRootMutationPage = null;

      const renderedPage = await context.newPage();
      await trackFulfillmentCaptchaResources(renderedPage);
      await renderedPage.goto(`http://127.0.0.1:${address.port}/register`);
      await renderedPage.locator("#custom-captcha").click();
      await renderedPage.waitForFunction(() => {
        const instruction = document.querySelector<HTMLElement>("#captcha-instruction");
        return instruction !== null && !instruction.hidden;
      });
      const providerCallsBeforeRendered = solve.mock.calls.length;
      const hydrationPostsBeforeRenderedExecution = hydrationPosts;
      const renderedResult = await executor.executeCurrent(renderedPage, {
        workRef: "work-css-visual-already-rendered",
        workerId: "worker-css-visual",
        pageState: {} as never,
        deadlineAt: Date.now() + 30_000,
        repository,
        advancedCaptchaEnabled: true,
        advancedCaptchaAuthorityExpiresAt: Date.now() + 30_000,
        sessionCookiePolicy: { kind: "fresh-registration", emptyContextProven: true },
      });
      expect(renderedResult.kind, JSON.stringify(renderedResult)).toBe("CLEARED");
      expect(renderedResult).toMatchObject({
        kind: "CLEARED",
        receipt: { kind: "visual_click_coordinates", provider: "rucaptcha", applied: true },
      });
      expect(solve).toHaveBeenCalledTimes(providerCallsBeforeRendered + 1);
      expect(hydrationPosts).toBe(hydrationPostsBeforeRenderedExecution);
      expect(await renderedPage.locator("[data-captcha-widget]").count()).toBe(0);
      expect(await releaseCaptchaPostSolveMutationGuards(renderedPage)).toBe(true);

      const nestedPage = await context.newPage();
      await trackFulfillmentCaptchaResources(nestedPage);
      await nestedPage.goto(`http://127.0.0.1:${address.port}/register?nestedSingle=1`);
      const callsBeforeNested = solve.mock.calls.length;
      const nestedResult = await executor.executeCurrent(nestedPage, {
        workRef: "work-css-visual-nested-single",
        workerId: "worker-css-visual",
        pageState: {} as never,
        deadlineAt: Date.now() + 30_000,
        repository,
        advancedCaptchaEnabled: true,
        advancedCaptchaAuthorityExpiresAt: Date.now() + 30_000,
        sessionCookiePolicy: { kind: "fresh-registration", emptyContextProven: true },
      });
      expect(nestedResult).toMatchObject({ kind: "BLOCKED", snapshot: null });
      expect(nestedResult).toMatchObject({
        kind: "BLOCKED",
        reason: "CAPTCHA_POST_HYDRATION_VISUAL_REJECTED",
      });
      expect(repository.settleCaptchaReveal).toHaveBeenLastCalledWith(
        "work-css-visual-nested-single",
        expect.objectContaining({
          outcome: "NO_ARTIFACT",
          diagnosticCode: nestedResult.kind === "BLOCKED" ? nestedResult.reason : undefined,
          diagnosticDetails: expect.objectContaining({
            schemaVersion: "captcha-bounded-visual-rejection/v1",
            mode: expect.stringMatching(/^(?:strict|surface)$/u),
            realmSafe: true,
            outermostWidgetCount: 1,
          }),
        }),
      );
      expect(solve).toHaveBeenCalledTimes(callsBeforeNested);
      await releaseCaptchaPostSolveMutationGuards(nestedPage);

      for (const delegatedCase of ["delegatedOpaque", "prototypePoison", "delegatedNested", "delegatedLabeled", "ownNested", "innerExplicit", "widgetOwnerInstruction", "answerOnce", "readdAfterAbort"] as const) {
        const delegatedPage = await context.newPage();
        await trackFulfillmentCaptchaResources(delegatedPage);
        await delegatedPage.goto(`http://127.0.0.1:${address.port}/register?${delegatedCase}=1`);
        const delegatedResult = await executor.executeCurrent(delegatedPage, {
          workRef: `work-css-visual-${delegatedCase}`,
          workerId: "worker-css-visual",
          pageState: {} as never,
        deadlineAt: Date.now() + 30_000,
        repository,
        advancedCaptchaEnabled: true,
        advancedCaptchaAuthorityExpiresAt: Date.now() + 30_000,
        sessionCookiePolicy: { kind: "fresh-registration", emptyContextProven: true },
        });
        expect(delegatedResult).toMatchObject({
          kind: "CLEARED",
          receipt: { kind: "visual_click_coordinates", provider: "rucaptcha", applied: true },
        });
        expect(await delegatedPage.locator("[data-captcha-widget]").count()).toBe(0);
        expect(await delegatedPage.locator("html").getAttribute("data-registration-submits")).toBe("0");
        if (delegatedCase === "prototypePoison") expect(await delegatedPage.locator("html").getAttribute("data-weak-map-intercepted")).toBeNull();
        expect(registrationPosts).toBe(0);
        expect(await releaseCaptchaPostSolveMutationGuards(delegatedPage)).toBe(true);
      }

      const productionPage = await context.newPage();
      await trackFulfillmentCaptchaResources(productionPage);
      await productionPage.goto(`http://127.0.0.1:${address.port}/register?productionMinimal=1`);
      const productionResult = await executor.executeCurrent(productionPage, {
        workRef: "work-css-visual-production-minimal",
        workerId: "worker-css-visual",
        pageState: {} as never,
        deadlineAt: Date.now() + 30_000,
        repository,
        advancedCaptchaEnabled: true,
        advancedCaptchaAuthorityExpiresAt: Date.now() + 30_000,
        sessionCookiePolicy: { kind: "fresh-registration", emptyContextProven: true },
      });
      expect(productionResult, JSON.stringify(productionResult)).toMatchObject({
        kind: "CLEARED",
        receipt: { kind: "visual_click_coordinates", provider: "rucaptcha", applied: true },
      });
      expect(solve).toHaveBeenLastCalledWith(expect.objectContaining({
        kind: "visual_click_coordinates",
        task: "Blue square",
        provider: "rucaptcha",
      }), expect.anything());
      expect(artifact!.bindingHash).toBe(artifactHash(JSON.stringify({
        mode: "surface",
        formIndex: 0,
        formCount: 1,
        actionTarget: `http://127.0.0.1:${address.port}/register`,
        widgetIndex: 0,
        widgetCount: 3,
        instructionIndex: 0,
        instructionCount: 1,
        tag: "section",
        box: { x: 8, y: 8, width: 120, height: 140 },
        task: artifactHash("Blue square"),
      })));
      expect(await productionPage.locator(".captcha-shell").count()).toBe(0);
      expect(await productionPage.locator("html").getAttribute("data-registration-submits")).toBe("0");
      expect(registrationPosts).toBe(0);
      expect(await releaseCaptchaPostSolveMutationGuards(productionPage)).toBe(true);

      const incompleteInstructionPage = await context.newPage();
      await trackFulfillmentCaptchaResources(incompleteInstructionPage);
      await incompleteInstructionPage.goto(`http://127.0.0.1:${address.port}/register?productionMinimal=1&incompleteInstruction=1`);
      const providerAuthorizationCalls = repository.authorizeCaptcha.mock.calls.length;
      const providerSolveCalls = solve.mock.calls.length;
      const incompleteInstructionResult = await executor.executeCurrent(incompleteInstructionPage, {
        workRef: "work-css-visual-incomplete-instruction",
        workerId: "worker-css-visual",
        pageState: {} as never,
        deadlineAt: Date.now() + 30_000,
        repository,
        advancedCaptchaEnabled: true,
        advancedCaptchaAuthorityExpiresAt: Date.now() + 30_000,
        sessionCookiePolicy: { kind: "fresh-registration", emptyContextProven: true },
      });
      expect(incompleteInstructionResult).toMatchObject({
        kind: "BLOCKED",
        reason: "CAPTCHA_INSTRUCTION_INCOMPLETE",
        snapshot: null,
      });
      expect(repository.authorizeCaptcha).toHaveBeenCalledTimes(providerAuthorizationCalls);
      expect(solve).toHaveBeenCalledTimes(providerSolveCalls);
      expect(repository.settleCaptchaReveal).toHaveBeenLastCalledWith(
        "work-css-visual-incomplete-instruction",
        expect.objectContaining({
          outcome: "UNSUPPORTED",
          diagnosticCode: "CAPTCHA_INSTRUCTION_INCOMPLETE",
          diagnosticDetails: expect.objectContaining({
            schemaVersion: "captcha-bounded-visual-rejection/v1",
            mode: "surface",
            rejection: "VISUAL_TARGET_CARDINALITY",
            visualTargetCount: 0,
          }),
        }),
      );
      await incompleteInstructionPage.close();

      const incompleteVisualReferencePage = await context.newPage();
      await trackFulfillmentCaptchaResources(incompleteVisualReferencePage);
      await incompleteVisualReferencePage.goto(`http://127.0.0.1:${address.port}/register?productionMinimal=1&incompleteInstruction=1&visualReferenceInstruction=1`);
      const incompleteVisualReferenceResult = await executor.executeCurrent(incompleteVisualReferencePage, {
        workRef: "work-css-visual-incomplete-reference",
        workerId: "worker-css-visual",
        pageState: {} as never,
        deadlineAt: Date.now() + 30_000,
        repository,
        advancedCaptchaEnabled: true,
        advancedCaptchaAuthorityExpiresAt: Date.now() + 30_000,
        sessionCookiePolicy: { kind: "fresh-registration", emptyContextProven: true },
      });
      expect(incompleteVisualReferenceResult, JSON.stringify(incompleteVisualReferenceResult)).toMatchObject({
        kind: "CLEARED",
        receipt: { kind: "visual_click_coordinates", provider: "rucaptcha", applied: true },
      });
      expect(solve).toHaveBeenLastCalledWith(expect.objectContaining({
        kind: "visual_click_coordinates",
        task: "Click the option or options that match the visual reference shown in the CAPTCHA.",
        provider: "rucaptcha",
      }), expect.anything());
      expect(await incompleteVisualReferencePage.locator("html").getAttribute("data-registration-submits")).toBe("0");
      expect(registrationPosts).toBe(0);
      expect(await releaseCaptchaPostSolveMutationGuards(incompleteVisualReferencePage)).toBe(true);
      await incompleteVisualReferencePage.close();

      const incompleteBackgroundVisualReferencePage = await context.newPage();
      await trackFulfillmentCaptchaResources(incompleteBackgroundVisualReferencePage);
      await incompleteBackgroundVisualReferencePage.goto(`http://127.0.0.1:${address.port}/register?productionMinimal=1&incompleteInstruction=1&backgroundImageVisualReference=1`);
      const incompleteBackgroundVisualReferenceResult = await executor.executeCurrent(incompleteBackgroundVisualReferencePage, {
        workRef: "work-css-background-visual-incomplete-reference",
        workerId: "worker-css-visual",
        pageState: {} as never,
        deadlineAt: Date.now() + 30_000,
        repository,
        advancedCaptchaEnabled: true,
        advancedCaptchaAuthorityExpiresAt: Date.now() + 30_000,
        sessionCookiePolicy: { kind: "fresh-registration", emptyContextProven: true },
      });
      expect(incompleteBackgroundVisualReferenceResult, JSON.stringify(incompleteBackgroundVisualReferenceResult)).toMatchObject({
        kind: "CLEARED",
        receipt: { kind: "visual_click_coordinates", provider: "rucaptcha", applied: true },
      });
      expect(solve).toHaveBeenLastCalledWith(expect.objectContaining({
        kind: "visual_click_coordinates",
        task: "Click the option or options that match the visual reference shown in the CAPTCHA.",
        provider: "rucaptcha",
      }), expect.anything());
      expect(await incompleteBackgroundVisualReferencePage.locator("html").getAttribute("data-registration-submits")).toBe("0");
      expect(registrationPosts).toBe(0);
      expect(await releaseCaptchaPostSolveMutationGuards(incompleteBackgroundVisualReferencePage)).toBe(true);
      await incompleteBackgroundVisualReferencePage.close();

      const overflowSvgBackgroundVisualReferencePage = await context.newPage();
      await trackFulfillmentCaptchaResources(overflowSvgBackgroundVisualReferencePage);
      await overflowSvgBackgroundVisualReferencePage.goto(`http://127.0.0.1:${address.port}/register?productionMinimal=1&incompleteInstruction=1&overflowSvgBackgroundVisualReference=1`);
      const callsBeforeClippedChoices = solve.mock.calls.length;
      const overflowSvgBackgroundVisualReferenceResult = await executor.executeCurrent(overflowSvgBackgroundVisualReferencePage, {
        workRef: "work-css-overflow-svg-background-visual-reference",
        workerId: "worker-css-visual",
        pageState: {} as never,
        deadlineAt: Date.now() + 30_000,
        repository,
        advancedCaptchaEnabled: true,
        advancedCaptchaAuthorityExpiresAt: Date.now() + 30_000,
        sessionCookiePolicy: { kind: "fresh-registration", emptyContextProven: true },
      });
      expect(overflowSvgBackgroundVisualReferenceResult, JSON.stringify(overflowSvgBackgroundVisualReferenceResult)).toMatchObject({
        kind: "BLOCKED",
        reason: "CAPTCHA_INSTRUCTION_INCOMPLETE",
      });
      expect(solve).toHaveBeenCalledTimes(callsBeforeClippedChoices);
      expect(await overflowSvgBackgroundVisualReferencePage.locator("html").getAttribute("data-registration-submits")).toBe("0");
      expect(registrationPosts).toBe(0);
      await overflowSvgBackgroundVisualReferencePage.close();

      const unprovenVisualReferencePage = await context.newPage();
      await trackFulfillmentCaptchaResources(unprovenVisualReferencePage);
      await unprovenVisualReferencePage.goto(`http://127.0.0.1:${address.port}/register?productionMinimal=1&genericRelationalInstruction=1`);
      const authorizationCallsBeforeUnprovenReference = repository.authorizeCaptcha.mock.calls.length;
      const solveCallsBeforeUnprovenReference = solve.mock.calls.length;
      const unprovenVisualReferenceResult = await executor.executeCurrent(unprovenVisualReferencePage, {
        workRef: "work-css-visual-unproven-reference",
        workerId: "worker-css-visual",
        pageState: {} as never,
        deadlineAt: Date.now() + 30_000,
        repository,
        advancedCaptchaEnabled: true,
        advancedCaptchaAuthorityExpiresAt: Date.now() + 30_000,
        sessionCookiePolicy: { kind: "fresh-registration", emptyContextProven: true },
      });
      expect(unprovenVisualReferenceResult).toMatchObject({
        kind: "BLOCKED",
        reason: "CAPTCHA_INSTRUCTION_INCOMPLETE",
        snapshot: null,
      });
      expect(repository.settleCaptchaReveal).toHaveBeenLastCalledWith(
        "work-css-visual-unproven-reference",
        expect.objectContaining({
          outcome: "UNSUPPORTED",
          diagnosticCode: "CAPTCHA_INSTRUCTION_INCOMPLETE",
          diagnosticDetails: expect.objectContaining({
            schemaVersion: "captcha-bounded-visual-rejection/v1",
            mode: "surface",
            rejection: "VISUAL_TARGET_CARDINALITY",
            visualTargetCount: 0,
          }),
        }),
      );
      expect(repository.authorizeCaptcha).toHaveBeenCalledTimes(authorizationCallsBeforeUnprovenReference);
      expect(solve).toHaveBeenCalledTimes(solveCallsBeforeUnprovenReference);
      await unprovenVisualReferencePage.close();

      const decorativeVisualReferencePage = await context.newPage();
      await trackFulfillmentCaptchaResources(decorativeVisualReferencePage);
      await decorativeVisualReferencePage.goto(`http://127.0.0.1:${address.port}/register?productionMinimal=1&genericRelationalInstruction=1&decorativeVisualReference=1`);
      const authorizationCallsBeforeDecorativeReference = repository.authorizeCaptcha.mock.calls.length;
      const solveCallsBeforeDecorativeReference = solve.mock.calls.length;
      const decorativeVisualReferenceResult = await executor.executeCurrent(decorativeVisualReferencePage, {
        workRef: "work-css-visual-decorative-reference",
        workerId: "worker-css-visual",
        pageState: {} as never,
        deadlineAt: Date.now() + 30_000,
        repository,
        advancedCaptchaEnabled: true,
        advancedCaptchaAuthorityExpiresAt: Date.now() + 30_000,
        sessionCookiePolicy: { kind: "fresh-registration", emptyContextProven: true },
      });
      expect(decorativeVisualReferenceResult).toMatchObject({
        kind: "BLOCKED",
        reason: "CAPTCHA_INSTRUCTION_INCOMPLETE",
        snapshot: null,
      });
      expect(repository.authorizeCaptcha).toHaveBeenCalledTimes(authorizationCallsBeforeDecorativeReference);
      expect(solve).toHaveBeenCalledTimes(solveCallsBeforeDecorativeReference);
      await decorativeVisualReferencePage.close();

      const emptyVisualReferencePage = await context.newPage();
      await trackFulfillmentCaptchaResources(emptyVisualReferencePage);
      await emptyVisualReferencePage.goto(`http://127.0.0.1:${address.port}/register?productionMinimal=1&genericRelationalInstruction=1&emptyVisualReference=1`);
      const authorizationCallsBeforeEmptyReference = repository.authorizeCaptcha.mock.calls.length;
      const solveCallsBeforeEmptyReference = solve.mock.calls.length;
      const emptyVisualReferenceResult = await executor.executeCurrent(emptyVisualReferencePage, {
        workRef: "work-css-visual-empty-reference",
        workerId: "worker-css-visual",
        pageState: {} as never,
        deadlineAt: Date.now() + 30_000,
        repository,
        advancedCaptchaEnabled: true,
        advancedCaptchaAuthorityExpiresAt: Date.now() + 30_000,
        sessionCookiePolicy: { kind: "fresh-registration", emptyContextProven: true },
      });
      expect(emptyVisualReferenceResult).toMatchObject({
        kind: "BLOCKED",
        reason: "CAPTCHA_INSTRUCTION_INCOMPLETE",
        snapshot: null,
      });
      expect(repository.settleCaptchaReveal).toHaveBeenLastCalledWith(
        "work-css-visual-empty-reference",
        expect.objectContaining({
          outcome: "UNSUPPORTED",
          diagnosticCode: "CAPTCHA_INSTRUCTION_INCOMPLETE",
          diagnosticDetails: expect.objectContaining({
            mode: "surface",
            rejection: "VISUAL_TARGET_CARDINALITY",
            visualTargetCount: 0,
          }),
        }),
      );
      expect(repository.authorizeCaptcha).toHaveBeenCalledTimes(authorizationCallsBeforeEmptyReference);
      expect(solve).toHaveBeenCalledTimes(solveCallsBeforeEmptyReference);
      await emptyVisualReferencePage.close();

      const coveredVisualReferencePage = await context.newPage();
      await trackFulfillmentCaptchaResources(coveredVisualReferencePage);
      await coveredVisualReferencePage.goto(`http://127.0.0.1:${address.port}/register?productionMinimal=1&visualReferenceInstruction=1&coveredVisualReference=1`);
      const authorizationCallsBeforeCoveredReference = repository.authorizeCaptcha.mock.calls.length;
      const solveCallsBeforeCoveredReference = solve.mock.calls.length;
      const coveredVisualReferenceResult = await executor.executeCurrent(coveredVisualReferencePage, {
        workRef: "work-css-visual-covered-reference",
        workerId: "worker-css-visual",
        pageState: {} as never,
        deadlineAt: Date.now() + 30_000,
        repository,
        advancedCaptchaEnabled: true,
        advancedCaptchaAuthorityExpiresAt: Date.now() + 30_000,
        sessionCookiePolicy: { kind: "fresh-registration", emptyContextProven: true },
      });
      expect(coveredVisualReferenceResult).toMatchObject({
        kind: "BLOCKED",
        reason: "CAPTCHA_INSTRUCTION_INCOMPLETE",
        snapshot: null,
      });
      expect(repository.settleCaptchaReveal).toHaveBeenLastCalledWith(
        "work-css-visual-covered-reference",
        expect.objectContaining({
          outcome: "UNSUPPORTED",
          diagnosticCode: "CAPTCHA_INSTRUCTION_INCOMPLETE",
          diagnosticDetails: expect.objectContaining({
            rejection: "VISUAL_REFERENCE_UNPROVEN",
            visualTargetCount: 4,
            visualChoiceCount: 3,
            visualReferenceCount: 1,
            visualProofFailure: "REGIONS_COVERED",
          }),
        }),
      );
      expect(repository.authorizeCaptcha).toHaveBeenCalledTimes(authorizationCallsBeforeCoveredReference);
      expect(solve).toHaveBeenCalledTimes(solveCallsBeforeCoveredReference);
      await coveredVisualReferencePage.close();

      const pseudoCoveredVisualReferencePage = await context.newPage();
      await trackFulfillmentCaptchaResources(pseudoCoveredVisualReferencePage);
      await pseudoCoveredVisualReferencePage.goto(`http://127.0.0.1:${address.port}/register?productionMinimal=1&visualReferenceInstruction=1&pseudoCoveredVisualReference=1`);
      const authorizationCallsBeforePseudoCoveredReference = repository.authorizeCaptcha.mock.calls.length;
      const solveCallsBeforePseudoCoveredReference = solve.mock.calls.length;
      const pseudoCoveredVisualReferenceResult = await executor.executeCurrent(pseudoCoveredVisualReferencePage, {
        workRef: "work-css-visual-pseudo-covered-reference",
        workerId: "worker-css-visual",
        pageState: {} as never,
        deadlineAt: Date.now() + 30_000,
        repository,
        advancedCaptchaEnabled: true,
        advancedCaptchaAuthorityExpiresAt: Date.now() + 30_000,
        sessionCookiePolicy: { kind: "fresh-registration", emptyContextProven: true },
      });
      expect(pseudoCoveredVisualReferenceResult).toMatchObject({
        kind: "BLOCKED",
        reason: "CAPTCHA_INSTRUCTION_INCOMPLETE",
        snapshot: null,
      });
      expect(repository.authorizeCaptcha).toHaveBeenCalledTimes(authorizationCallsBeforePseudoCoveredReference);
      expect(solve).toHaveBeenCalledTimes(solveCallsBeforePseudoCoveredReference);
      await pseudoCoveredVisualReferencePage.close();

      const visualReferenceInstructionPage = await context.newPage();
      await trackFulfillmentCaptchaResources(visualReferenceInstructionPage);
      await visualReferenceInstructionPage.goto(`http://127.0.0.1:${address.port}/register?productionMinimal=1&visualReferenceInstruction=1`);
      const visualReferenceInstructionResult = await executor.executeCurrent(visualReferenceInstructionPage, {
        workRef: "work-css-visual-reference-instruction",
        workerId: "worker-css-visual",
        pageState: {} as never,
        deadlineAt: Date.now() + 30_000,
        repository,
        advancedCaptchaEnabled: true,
        advancedCaptchaAuthorityExpiresAt: Date.now() + 30_000,
        sessionCookiePolicy: { kind: "fresh-registration", emptyContextProven: true },
      });
      expect(visualReferenceInstructionResult, JSON.stringify(visualReferenceInstructionResult)).toMatchObject({
        kind: "CLEARED",
        receipt: { kind: "visual_click_coordinates", provider: "rucaptcha", applied: true },
      });
      expect(solve).toHaveBeenLastCalledWith(expect.objectContaining({
        kind: "visual_click_coordinates",
        task: "Click the option or options that match the visual reference shown in the CAPTCHA.",
        provider: "rucaptcha",
      }), expect.anything());
      expect(await visualReferenceInstructionPage.locator("html").getAttribute("data-registration-submits")).toBe("0");
      expect(registrationPosts).toBe(0);
      expect(await releaseCaptchaPostSolveMutationGuards(visualReferenceInstructionPage)).toBe(true);
      await visualReferenceInstructionPage.close();

      const svgVisualReferencePage = await context.newPage();
      await trackFulfillmentCaptchaResources(svgVisualReferencePage);
      await svgVisualReferencePage.goto(`http://127.0.0.1:${address.port}/register?productionMinimal=1&genericRelationalInstruction=1&svgVisualReference=1`);
      const svgVisualReferenceResult = await executor.executeCurrent(svgVisualReferencePage, {
        workRef: "work-css-svg-visual-reference",
        workerId: "worker-css-visual",
        pageState: {} as never,
        deadlineAt: Date.now() + 30_000,
        repository,
        advancedCaptchaEnabled: true,
        advancedCaptchaAuthorityExpiresAt: Date.now() + 30_000,
        sessionCookiePolicy: { kind: "fresh-registration", emptyContextProven: true },
      });
      expect(svgVisualReferenceResult, JSON.stringify(svgVisualReferenceResult)).toMatchObject({
        kind: "CLEARED",
        receipt: { kind: "visual_click_coordinates", provider: "rucaptcha", applied: true },
      });
      expect(solve).toHaveBeenLastCalledWith(expect.objectContaining({
        kind: "visual_click_coordinates",
        task: "Click the option or options that match the visual reference shown in the CAPTCHA.",
        provider: "rucaptcha",
      }), expect.anything());
      expect(await svgVisualReferencePage.locator("html").getAttribute("data-registration-submits")).toBe("0");
      expect(registrationPosts).toBe(0);
      expect(await releaseCaptchaPostSolveMutationGuards(svgVisualReferencePage)).toBe(true);
      await svgVisualReferencePage.close();

      for (const rejectedSvgCase of ["geometryPrototypePoisonSvgVisualReference", "backgroundGeometryPoisonSvgVisualReference", "interactiveCoveredSvgVisualReference", "nestedSvgVisualReference", "lineSvgVisualReference", "diagonalUnpaintedSvgVisualReference", "cornerOutsideSvgVisualReference", "evenoddEmptySvgVisualReference", "zeroSegmentSvgVisualReference", "dashedSvgVisualReference", "collapsedSvgVisualReference", "faintSvgVisualReference", "composedOpacitySvgVisualReference", "microscopicStrokeSvgVisualReference", "contentHiddenSvgVisualReference", "unsafeSvgVisualReference", "hiddenSvgVisualReference", "transparentSvgVisualReference", "rgbaTransparentSvgVisualReference", "animatedSvgVisualReference", "waapiAnimatedSvgVisualReference", "wrapperAnimatedSvgVisualReference", "offscreenSvgVisualReference", "scaledOffscreenSvgVisualReference", "anisotropicOffscreenSvgVisualReference"] as const) {
        const rejectedSvgVisualReferencePage = await context.newPage();
        await trackFulfillmentCaptchaResources(rejectedSvgVisualReferencePage);
        await rejectedSvgVisualReferencePage.goto(`http://127.0.0.1:${address.port}/register?productionMinimal=1&genericRelationalInstruction=1&${rejectedSvgCase}=1`);
        const authorizationCallsBeforeRejectedSvg = repository.authorizeCaptcha.mock.calls.length;
        const solveCallsBeforeRejectedSvg = solve.mock.calls.length;
        const rejectedSvgVisualReferenceResult = await executor.executeCurrent(rejectedSvgVisualReferencePage, {
          workRef: `work-css-${rejectedSvgCase}`,
          workerId: "worker-css-visual",
          pageState: {} as never,
          deadlineAt: Date.now() + 30_000,
          repository,
          advancedCaptchaEnabled: true,
          advancedCaptchaAuthorityExpiresAt: Date.now() + 30_000,
          sessionCookiePolicy: { kind: "fresh-registration", emptyContextProven: true },
        });
        expect(rejectedSvgVisualReferenceResult).toMatchObject({
          kind: "BLOCKED",
          reason: "CAPTCHA_INSTRUCTION_INCOMPLETE",
          snapshot: null,
        });
        expect(repository.authorizeCaptcha).toHaveBeenCalledTimes(authorizationCallsBeforeRejectedSvg);
        expect(solve).toHaveBeenCalledTimes(solveCallsBeforeRejectedSvg);
        await rejectedSvgVisualReferencePage.close();
      }

      const unauthorizedAdvancedPage = await context.newPage();
      await trackFulfillmentCaptchaResources(unauthorizedAdvancedPage);
      await unauthorizedAdvancedPage.goto(`http://127.0.0.1:${address.port}/register?productionMinimal=1`);
      const hydrationCallsWithoutAuthority = hydrationPosts;
      const authorizationCallsWithoutAuthority = repository.authorizeCaptcha.mock.calls.length;
      const solveCallsWithoutAuthority = solve.mock.calls.length;
      const unauthorizedAdvancedResult = await executor.executeCurrent(unauthorizedAdvancedPage, {
        workRef: "work-css-visual-without-claim-authority",
        workerId: "worker-css-visual",
        pageState: {} as never,
        deadlineAt: Date.now() + 30_000,
        repository,
        advancedCaptchaEnabled: false,
        sessionCookiePolicy: { kind: "fresh-registration", emptyContextProven: true },
      });
      expect(unauthorizedAdvancedResult).toMatchObject({ kind: "BLOCKED", snapshot: null });
      expect(hydrationPosts).toBe(hydrationCallsWithoutAuthority);
      expect(repository.authorizeCaptcha).toHaveBeenCalledTimes(authorizationCallsWithoutAuthority);
      expect(solve).toHaveBeenCalledTimes(solveCallsWithoutAuthority);
      await unauthorizedAdvancedPage.close();

      const directInstructionPage = await context.newPage();
      await trackFulfillmentCaptchaResources(directInstructionPage);
      await directInstructionPage.goto(`http://127.0.0.1:${address.port}/register?productionMinimal=1&nonSemanticDirectInstruction=1&sixteenCellGrid=1`);
      const directInstructionResult = await executor.executeCurrent(directInstructionPage, {
        workRef: "work-css-visual-direct-instruction",
        workerId: "worker-css-visual",
        pageState: {} as never,
        deadlineAt: Date.now() + 30_000,
        repository,
        advancedCaptchaEnabled: true,
        advancedCaptchaAuthorityExpiresAt: Date.now() + 30_000,
        sessionCookiePolicy: { kind: "fresh-registration", emptyContextProven: true },
      });
      expect(directInstructionResult, JSON.stringify(directInstructionResult)).toMatchObject({
        kind: "CLEARED",
        receipt: { kind: "visual_click_coordinates", provider: "rucaptcha", applied: true },
      });
      expect(solve).toHaveBeenLastCalledWith(expect.objectContaining({
        kind: "visual_click_coordinates",
        task: "Click the blue square",
        provider: "rucaptcha",
      }), expect.anything());
      expect(await directInstructionPage.locator("html").getAttribute("data-registration-submits")).toBe("0");
      expect(registrationPosts).toBe(0);
      expect(await releaseCaptchaPostSolveMutationGuards(directInstructionPage)).toBe(true);

      const ambiguousDirectInstructionPage = await context.newPage();
      await trackFulfillmentCaptchaResources(ambiguousDirectInstructionPage);
      await ambiguousDirectInstructionPage.goto(`http://127.0.0.1:${address.port}/register?productionMinimal=1&nonSemanticDirectInstruction=1&ambiguousDirectInstructions=1&sixteenCellGrid=1`);
      const callsBeforeAmbiguousDirectInstruction = solve.mock.calls.length;
      const ambiguousDirectInstructionResult = await executor.executeCurrent(ambiguousDirectInstructionPage, {
        workRef: "work-css-visual-ambiguous-direct-instruction",
        workerId: "worker-css-visual",
        pageState: {} as never,
        deadlineAt: Date.now() + 30_000,
        repository,
        advancedCaptchaEnabled: true,
        advancedCaptchaAuthorityExpiresAt: Date.now() + 30_000,
        sessionCookiePolicy: { kind: "fresh-registration", emptyContextProven: true },
      });
      expect(ambiguousDirectInstructionResult).toMatchObject({
        kind: "BLOCKED",
        reason: "CAPTCHA_POST_HYDRATION_VISUAL_REJECTED",
      });
      expect(solve).toHaveBeenCalledTimes(callsBeforeAmbiguousDirectInstruction);
      expect(await ambiguousDirectInstructionPage.locator("html").getAttribute("data-registration-submits")).toBe("0");
      expect(registrationPosts).toBe(0);
      await releaseCaptchaPostSolveMutationGuards(ambiguousDirectInstructionPage);

      const arbitraryMarkedDirectTextPage = await context.newPage();
      await trackFulfillmentCaptchaResources(arbitraryMarkedDirectTextPage);
      await arbitraryMarkedDirectTextPage.goto(`http://127.0.0.1:${address.port}/register?productionMinimal=1&nonSemanticDirectInstruction=1&arbitraryMarkedDirectText=1&sixteenCellGrid=1`);
      const callsBeforeArbitraryMarkedDirectText = solve.mock.calls.length;
      const arbitraryMarkedDirectTextResult = await executor.executeCurrent(arbitraryMarkedDirectTextPage, {
        workRef: "work-css-visual-arbitrary-marked-direct-text",
        workerId: "worker-css-visual",
        pageState: {} as never,
        deadlineAt: Date.now() + 30_000,
        repository,
        advancedCaptchaEnabled: true,
        advancedCaptchaAuthorityExpiresAt: Date.now() + 30_000,
        sessionCookiePolicy: { kind: "fresh-registration", emptyContextProven: true },
      });
      expect(arbitraryMarkedDirectTextResult).toMatchObject({
        kind: "BLOCKED",
        reason: "CAPTCHA_POST_HYDRATION_VISUAL_REJECTED",
      });
      expect(solve).toHaveBeenCalledTimes(callsBeforeArbitraryMarkedDirectText);
      expect(await arbitraryMarkedDirectTextPage.locator("html").getAttribute("data-registration-submits")).toBe("0");
      expect(registrationPosts).toBe(0);
      await releaseCaptchaPostSolveMutationGuards(arbitraryMarkedDirectTextPage);

      const formScopedInstructionPage = await context.newPage();
      await trackFulfillmentCaptchaResources(formScopedInstructionPage);
      await formScopedInstructionPage.goto(`http://127.0.0.1:${address.port}/register?productionMinimal=1&formScopedInstruction=1`);
      const formScopedInstructionResult = await executor.executeCurrent(formScopedInstructionPage, {
        workRef: "work-css-visual-form-scoped-instruction",
        workerId: "worker-css-visual",
        pageState: {} as never,
        deadlineAt: Date.now() + 30_000,
        repository,
        advancedCaptchaEnabled: true,
        advancedCaptchaAuthorityExpiresAt: Date.now() + 30_000,
        sessionCookiePolicy: { kind: "fresh-registration", emptyContextProven: true },
      });
      expect(formScopedInstructionResult, JSON.stringify(formScopedInstructionResult)).toMatchObject({
        kind: "CLEARED",
        receipt: { kind: "visual_click_coordinates", provider: "rucaptcha", applied: true },
      });
      expect(solve).toHaveBeenLastCalledWith(expect.objectContaining({
        kind: "visual_click_coordinates",
        task: "Blue square",
        provider: "rucaptcha",
      }), expect.anything());
      expect(await formScopedInstructionPage.locator("html").getAttribute("data-registration-submits")).toBe("0");
      expect(registrationPosts).toBe(0);
      expect(await releaseCaptchaPostSolveMutationGuards(formScopedInstructionPage)).toBe(true);

      const unmarkedFormInstructionPage = await context.newPage();
      await trackFulfillmentCaptchaResources(unmarkedFormInstructionPage);
      await unmarkedFormInstructionPage.goto(`http://127.0.0.1:${address.port}/register?productionMinimal=1&unmarkedFormInstruction=1`);
      const callsBeforeUnmarkedInstruction = solve.mock.calls.length;
      const unmarkedFormInstructionResult = await executor.executeCurrent(unmarkedFormInstructionPage, {
        workRef: "work-css-visual-unmarked-form-instruction",
        workerId: "worker-css-visual",
        pageState: {} as never,
        deadlineAt: Date.now() + 30_000,
        repository,
        advancedCaptchaEnabled: true,
        advancedCaptchaAuthorityExpiresAt: Date.now() + 30_000,
        sessionCookiePolicy: { kind: "fresh-registration", emptyContextProven: true },
      });
      expect(unmarkedFormInstructionResult).toMatchObject({
        kind: "BLOCKED",
        reason: "CAPTCHA_POST_HYDRATION_VISUAL_REJECTED",
      });
      expect(solve).toHaveBeenCalledTimes(callsBeforeUnmarkedInstruction);
      expect(await unmarkedFormInstructionPage.locator("html").getAttribute("data-registration-submits")).toBe("0");
      expect(registrationPosts).toBe(0);
      await releaseCaptchaPostSolveMutationGuards(unmarkedFormInstructionPage);

      const productionVerifyPage = await context.newPage();
      await trackFulfillmentCaptchaResources(productionVerifyPage);
      await productionVerifyPage.goto(`http://127.0.0.1:${address.port}/register?productionVerifyMinimal=1`);
      const productionVerifyResult = await executor.executeCurrent(productionVerifyPage, {
        workRef: "work-css-visual-production-verify-minimal",
        workerId: "worker-css-visual",
        pageState: {} as never,
        deadlineAt: Date.now() + 30_000,
        repository,
        advancedCaptchaEnabled: true,
        advancedCaptchaAuthorityExpiresAt: Date.now() + 30_000,
        sessionCookiePolicy: { kind: "fresh-registration", emptyContextProven: true },
      });
      expect(productionVerifyResult, JSON.stringify(productionVerifyResult)).toMatchObject({
        kind: "CLEARED",
        receipt: { kind: "visual_click_coordinates", provider: "rucaptcha", applied: true },
      });
      expect(solve).toHaveBeenLastCalledWith(expect.objectContaining({
        kind: "visual_click_coordinates",
        task: "Blue square",
        provider: "rucaptcha",
      }), expect.anything());
      expect(await productionVerifyPage.locator("[data-captcha-widget]").count()).toBe(0);
      expect(await productionVerifyPage.locator("html").getAttribute("data-registration-submits")).toBe("0");
      expect(registrationPosts).toBe(0);
      expect(await releaseCaptchaPostSolveMutationGuards(productionVerifyPage)).toBe(true);

      await productionPage.goto(`http://127.0.0.1:${address.port}/register?productionMinimal=1`);
      const reloadResult = await executor.executeCurrent(productionPage, {
        workRef: "work-css-visual-production-reload",
        workerId: "worker-css-visual",
        pageState: {} as never,
        deadlineAt: Date.now() + 30_000,
        repository,
        advancedCaptchaEnabled: true,
        advancedCaptchaAuthorityExpiresAt: Date.now() + 30_000,
        sessionCookiePolicy: { kind: "fresh-registration", emptyContextProven: true },
      });
      expect(reloadResult).toMatchObject({ kind: "CLEARED" });
      expect(await releaseCaptchaPostSolveMutationGuards(productionPage)).toBe(true);

      const hiddenBeforePage = await context.newPage();
      await trackFulfillmentCaptchaResources(hiddenBeforePage);
      await hiddenBeforePage.goto(`http://127.0.0.1:${address.port}/register?productionMinimal=1&hiddenBefore=1`);
      const hiddenBeforeResult = await executor.executeCurrent(hiddenBeforePage, {
        workRef: "work-css-visual-production-hidden-before",
        workerId: "worker-css-visual",
        pageState: {} as never,
        deadlineAt: Date.now() + 30_000,
        repository,
        advancedCaptchaEnabled: true,
        advancedCaptchaAuthorityExpiresAt: Date.now() + 30_000,
        sessionCookiePolicy: { kind: "fresh-registration", emptyContextProven: true },
      });
      expect(hiddenBeforeResult, JSON.stringify(hiddenBeforeResult)).toMatchObject({ kind: "CLEARED" });
      expect(await hiddenBeforePage.locator(".captcha-shell").count()).toBe(0);
      expect(await hiddenBeforePage.locator("html").getAttribute("data-registration-submits")).toBe("0");
      expect(registrationPosts).toBe(0);
      expect(await releaseCaptchaPostSolveMutationGuards(hiddenBeforePage)).toBe(true);

      for (const blockedSurfaceCase of ["embedFrame", "preArmTimer"] as const) {
        const blockedSurfacePage = await context.newPage();
        await trackFulfillmentCaptchaResources(blockedSurfacePage);
        await blockedSurfacePage.goto(`http://127.0.0.1:${address.port}/register?productionMinimal=1&${blockedSurfaceCase}=1`);
        const callsBeforeBlockedSurface = solve.mock.calls.length;
        const blockedSurfaceResult = await executor.executeCurrent(blockedSurfacePage, {
          workRef: `work-css-visual-production-${blockedSurfaceCase}`,
          workerId: "worker-css-visual",
          pageState: {} as never,
        deadlineAt: Date.now() + 30_000,
        repository,
        advancedCaptchaEnabled: true,
        advancedCaptchaAuthorityExpiresAt: Date.now() + 30_000,
        sessionCookiePolicy: { kind: "fresh-registration", emptyContextProven: true },
        });
        expect(blockedSurfaceResult).toMatchObject({ kind: "BLOCKED" });
        expect(solve).toHaveBeenCalledTimes(callsBeforeBlockedSurface);
        expect(registrationPosts).toBe(0);
        await releaseCaptchaPostSolveMutationGuards(blockedSurfacePage);
      }

      const staysPage = await context.newPage();
      await trackFulfillmentCaptchaResources(staysPage);
      await staysPage.goto(`http://127.0.0.1:${address.port}/register?productionMinimal=1&stays=1`);
      const callsBeforeStays = solve.mock.calls.length;
      const staysResult = await executor.executeCurrent(staysPage, {
        workRef: "work-css-visual-production-stays",
        workerId: "worker-css-visual",
        pageState: {} as never,
        deadlineAt: Date.now() + 30_000,
        repository,
        advancedCaptchaEnabled: true,
        advancedCaptchaAuthorityExpiresAt: Date.now() + 30_000,
        sessionCookiePolicy: { kind: "fresh-registration", emptyContextProven: true },
      });
      expect(staysResult).toMatchObject({ kind: "UNCERTAIN" });
      expect(solve).toHaveBeenCalledTimes(callsBeforeStays + 1);
      expect(await staysPage.locator("html").getAttribute("data-registration-submits")).toBe("0");
      expect(registrationPosts).toBe(0);
      await releaseCaptchaPostSolveMutationGuards(staysPage);

      const formMutationPage = await context.newPage();
      await trackFulfillmentCaptchaResources(formMutationPage);
      await formMutationPage.goto(`http://127.0.0.1:${address.port}/register?productionMinimal=1&mutateFormOnClick=1`);
      const callsBeforeFormMutation = solve.mock.calls.length;
      const formMutationResult = await executor.executeCurrent(formMutationPage, {
        workRef: "work-css-visual-production-form-mutation",
        workerId: "worker-css-visual",
        pageState: {} as never,
        deadlineAt: Date.now() + 30_000,
        repository,
        advancedCaptchaEnabled: true,
        advancedCaptchaAuthorityExpiresAt: Date.now() + 30_000,
        sessionCookiePolicy: { kind: "fresh-registration", emptyContextProven: true },
      });
      expect(formMutationResult).toMatchObject({ kind: "UNCERTAIN" });
      expect(solve).toHaveBeenCalledTimes(callsBeforeFormMutation + 1);
      expect(await formMutationPage.locator("html").getAttribute("data-registration-submits")).toBe("0");
      expect(registrationPosts).toBe(0);
      await releaseCaptchaPostSolveMutationGuards(formMutationPage);

      for (const negativeCase of ["decorativeOnly", "verifyDecorations", "labelControls", "abortedOnly", "abortedStopped", "inlineParent", "childFrame", "detachedFrame", "detachedFramePushState", "dedicatedWorker", "sharedWorker", "sharedWorkerPrototype", "messageChannelPrototype", "preArmTimer", "preArmIdle", "preArmPostTask", "syntheticAbortBaseline", "iframeReveal", "workerReveal"] as const) {
        const negativePage = await context.newPage();
        await trackFulfillmentCaptchaResources(negativePage);
        await negativePage.goto(`http://127.0.0.1:${address.port}/register?${negativeCase}=1`);
        const callsBeforeNegative = solve.mock.calls.length;
        const negativeResult = await executor.executeCurrent(negativePage, {
          workRef: `work-css-visual-${negativeCase}`,
          workerId: "worker-css-visual",
          pageState: {} as never,
        deadlineAt: Date.now() + 30_000,
        repository,
        advancedCaptchaEnabled: true,
        advancedCaptchaAuthorityExpiresAt: Date.now() + 30_000,
        sessionCookiePolicy: { kind: "fresh-registration", emptyContextProven: true },
        });
        expect(negativeResult, `${negativeCase}:${JSON.stringify(negativeResult)}`).toMatchObject({ kind: "BLOCKED", snapshot: null });
        expect(solve).toHaveBeenCalledTimes(callsBeforeNegative);
        expect(registrationPosts).toBe(0);
        await releaseCaptchaPostSolveMutationGuards(negativePage);
      }

      const cleanDocumentPage = await context.newPage();
      await trackFulfillmentCaptchaResources(cleanDocumentPage);
      await cleanDocumentPage.goto(`http://127.0.0.1:${address.port}/register?detachedFrame=1`);
      await cleanDocumentPage.goto(`http://127.0.0.1:${address.port}/register`);
      const cleanDocumentResult = await executor.executeCurrent(cleanDocumentPage, {
        workRef: "work-css-visual-clean-document-after-taint",
        workerId: "worker-css-visual",
        pageState: {} as never,
        deadlineAt: Date.now() + 30_000,
        repository,
        advancedCaptchaEnabled: true,
        advancedCaptchaAuthorityExpiresAt: Date.now() + 30_000,
        sessionCookiePolicy: { kind: "fresh-registration", emptyContextProven: true },
      });
      expect(cleanDocumentResult).toMatchObject({ kind: "CLEARED", receipt: { applied: true } });
      expect(await releaseCaptchaPostSolveMutationGuards(cleanDocumentPage)).toBe(true);

      const noCommitNavigationPage = await context.newPage();
      await trackFulfillmentCaptchaResources(noCommitNavigationPage);
      await noCommitNavigationPage.goto(`http://127.0.0.1:${address.port}/register?detachedFrame=1`);
      await noCommitNavigationPage.goto(`http://127.0.0.1:${address.port}/no-content`).catch(() => null);
      const callsBeforeNoCommitNavigation = solve.mock.calls.length;
      const noCommitNavigationResult = await executor.executeCurrent(noCommitNavigationPage, {
        workRef: "work-css-visual-no-commit-navigation",
        workerId: "worker-css-visual",
        pageState: {} as never,
        deadlineAt: Date.now() + 30_000,
        repository,
        advancedCaptchaEnabled: true,
        advancedCaptchaAuthorityExpiresAt: Date.now() + 30_000,
        sessionCookiePolicy: { kind: "fresh-registration", emptyContextProven: true },
      });
      expect(noCommitNavigationResult).toMatchObject({ kind: "BLOCKED", snapshot: null });
      expect(solve).toHaveBeenCalledTimes(callsBeforeNoCommitNavigation);
      await releaseCaptchaPostSolveMutationGuards(noCommitNavigationPage);

      for (const inFlightCase of ["inFlightRevealGet", "inFlightPostTask"] as const) {
        const inFlightPage = await context.newPage();
        await trackFulfillmentCaptchaResources(inFlightPage);
        await inFlightPage.goto(`http://127.0.0.1:${address.port}/register?${inFlightCase}=1`);
        const callsBeforeInFlight = solve.mock.calls.length;
        const inFlightResult = await executor.executeCurrent(inFlightPage, {
          workRef: `work-css-visual-${inFlightCase}`,
          workerId: "worker-css-visual",
          pageState: {} as never,
        deadlineAt: Date.now() + 30_000,
        repository,
        advancedCaptchaEnabled: true,
        advancedCaptchaAuthorityExpiresAt: Date.now() + 30_000,
        sessionCookiePolicy: { kind: "fresh-registration", emptyContextProven: true },
        });
        await new Promise<void>((resolve) => setTimeout(resolve, 150));
        expect(inFlightResult).toMatchObject({ kind: "BLOCKED", snapshot: null });
        expect(solve).toHaveBeenCalledTimes(callsBeforeInFlight);
        expect(registrationPosts).toBe(0);
        await releaseCaptchaPostSolveMutationGuards(inFlightPage);
      }

      const preexistingReadPage = await context.newPage();
      await trackFulfillmentCaptchaResources(preexistingReadPage);
      await preexistingReadPage.goto(`http://127.0.0.1:${address.port}/register?preexistingRead=1`);
      const callsBeforePreexistingRead = solve.mock.calls.length;
      const preexistingReadResult = await executor.executeCurrent(preexistingReadPage, {
        workRef: "work-css-visual-preexisting-read",
        workerId: "worker-css-visual",
        pageState: {} as never,
        deadlineAt: Date.now() + 30_000,
        repository,
        advancedCaptchaEnabled: true,
        advancedCaptchaAuthorityExpiresAt: Date.now() + 30_000,
        sessionCookiePolicy: { kind: "fresh-registration", emptyContextProven: true },
      });
      await new Promise<void>((resolve) => setTimeout(resolve, 150));
      expect(preexistingReadResult).toMatchObject({ kind: "BLOCKED", snapshot: null });
      expect(solve).toHaveBeenCalledTimes(callsBeforePreexistingRead);
      expect(registrationPosts).toBe(0);
      await releaseCaptchaPostSolveMutationGuards(preexistingReadPage);

      const visualDriftPage = await context.newPage();
      await trackFulfillmentCaptchaResources(visualDriftPage);
      await visualDriftPage.goto(`http://127.0.0.1:${address.port}/register?preDispatchVisualDrift=1`);
      visualDriftMutationPage = visualDriftPage;
      const callsBeforeVisualDrift = solve.mock.calls.length;
      const visualDriftResult = await executor.executeCurrent(visualDriftPage, {
        workRef: "work-css-visual-pre-dispatch-drift",
        workerId: "worker-css-visual",
        pageState: {} as never,
        deadlineAt: Date.now() + 30_000,
        repository,
        advancedCaptchaEnabled: true,
        advancedCaptchaAuthorityExpiresAt: Date.now() + 30_000,
        sessionCookiePolicy: { kind: "fresh-registration", emptyContextProven: true },
      });
      visualDriftMutationPage = null;
      expect(visualDriftResult).toMatchObject({ kind: "BLOCKED", reason: "IMAGE_CHALLENGE_AMBIGUOUS" });
      expect(solve).toHaveBeenCalledTimes(callsBeforeVisualDrift);
      await releaseCaptchaPostSolveMutationGuards(visualDriftPage);

      for (const channelCase of ["messageChannelVerify", "inFlightMessageChannel"] as const) {
        const channelPage = await context.newPage();
        await trackFulfillmentCaptchaResources(channelPage);
        await channelPage.goto(`http://127.0.0.1:${address.port}/register?${channelCase}=1`);
        const channelResult = await executor.executeCurrent(channelPage, {
          workRef: `work-css-visual-${channelCase}`,
          workerId: "worker-css-visual",
          pageState: {} as never,
        deadlineAt: Date.now() + 30_000,
        repository,
        advancedCaptchaEnabled: true,
        advancedCaptchaAuthorityExpiresAt: Date.now() + 30_000,
        sessionCookiePolicy: { kind: "fresh-registration", emptyContextProven: true },
        });
        await new Promise<void>((resolve) => setTimeout(resolve, channelCase === "inFlightMessageChannel" ? 50 : 175));
        expect(channelResult).toMatchObject({
          kind: channelCase === "messageChannelVerify" ? "UNCERTAIN" : "BLOCKED",
          ...(channelCase === "inFlightMessageChannel" ? { reason: "CUSTOM_GRID_FORBIDDEN_DEFERRED_JAVASCRIPT" } : {}),
        });
        expect(registrationPosts).toBe(0);
        expect(await releaseCaptchaPostSolveMutationGuards(channelPage)).toBe(true);
        await channelPage.close();
      }

      for (const driftCase of ["delegatedDrift", "sameOwnerDrift", "innerParentDrift", "formParentDrift", "verifyDrift", "trackerSpoof", "prototypeExploit"] as const) {
        const driftPage = await context.newPage();
        await trackFulfillmentCaptchaResources(driftPage);
        await driftPage.goto(`http://127.0.0.1:${address.port}/register?${driftCase}=1`);
        driftMutationPage = driftPage;
        const callsBeforeDrift = solve.mock.calls.length;
        const driftResult = await executor.executeCurrent(driftPage, {
          workRef: `work-css-visual-${driftCase}`,
          workerId: "worker-css-visual",
          pageState: {} as never,
        deadlineAt: Date.now() + 30_000,
        repository,
        advancedCaptchaEnabled: true,
        advancedCaptchaAuthorityExpiresAt: Date.now() + 30_000,
        sessionCookiePolicy: { kind: "fresh-registration", emptyContextProven: true },
        });
        driftMutationPage = null;
        expect(driftResult).toMatchObject({ kind: "BLOCKED", snapshot: { artifactKind: "visual_click_coordinates" } });
        expect(solve).toHaveBeenCalledTimes(callsBeforeDrift);
        expect(registrationPosts).toBe(0);
        await releaseCaptchaPostSolveMutationGuards(driftPage);
      }

      const verifyPointPage = await context.newPage();
      await trackFulfillmentCaptchaResources(verifyPointPage);
      await verifyPointPage.goto(`http://127.0.0.1:${address.port}/register?verifyPoint=1`);
      const verifyPointSolve = vi.fn(async () => ({
        provider: "rucaptcha" as const,
        kind: "visual_click_coordinates" as const,
        taskId: "provider-css-verify-point",
        solution: { points: [{ x: 20, y: 110 }] },
      }));
      const verifyPointExecutor = new ProductionCaptchaChallengeExecutor(
        { recaptchaClickEnabled: true, callbackToken: "fixture-callback-token" },
        { solve: verifyPointSolve as never },
      );
      const verifyPointResult = await verifyPointExecutor.executeCurrent(verifyPointPage, {
        workRef: "work-css-visual-verify-point",
        workerId: "worker-css-visual",
        pageState: {} as never,
        deadlineAt: Date.now() + 30_000,
        repository,
        advancedCaptchaEnabled: true,
        advancedCaptchaAuthorityExpiresAt: Date.now() + 30_000,
        sessionCookiePolicy: { kind: "fresh-registration", emptyContextProven: true },
      });
      expect(verifyPointResult).toMatchObject({ kind: "UNCERTAIN", snapshot: { artifactKind: "visual_click_coordinates" } });
      expect(await verifyPointPage.locator("[data-captcha-widget]").count()).toBe(1);
      expect(await verifyPointPage.locator("html").getAttribute("data-registration-submits")).toBe("0");
      expect(registrationPosts).toBe(0);
      await releaseCaptchaPostSolveMutationGuards(verifyPointPage);

      const maliciousPage = await context.newPage();
      await trackFulfillmentCaptchaResources(maliciousPage);
      await maliciousPage.goto(`http://127.0.0.1:${address.port}/register?maliciousVerify=1`);
      const maliciousResult = await executor.executeCurrent(maliciousPage, {
        workRef: "work-css-visual-malicious-verify",
        workerId: "worker-css-visual",
        pageState: {} as never,
        deadlineAt: Date.now() + 30_000,
        repository,
        advancedCaptchaEnabled: true,
        advancedCaptchaAuthorityExpiresAt: Date.now() + 30_000,
        sessionCookiePolicy: { kind: "fresh-registration", emptyContextProven: true },
      });
      expect(maliciousResult).toMatchObject({ kind: "UNCERTAIN", snapshot: { artifactKind: "visual_click_coordinates" } });
      expect(await maliciousPage.locator("html").getAttribute("data-registration-submits")).toBe("0");
      expect(registrationPosts).toBe(0);
      await releaseCaptchaPostSolveMutationGuards(maliciousPage);

      for (const taskVerifyCase of ["idleVerify", "postTaskVerify", "prototypePostTaskVerify", "yieldVerify", "iframeVerify", "workerVerify", "noopenerVerify"] as const) {
        const taskVerifyPage = await context.newPage();
        await trackFulfillmentCaptchaResources(taskVerifyPage);
        await taskVerifyPage.goto(`http://127.0.0.1:${address.port}/register?${taskVerifyCase}=1`);
        const taskVerifyResult = await executor.executeCurrent(taskVerifyPage, {
          workRef: `work-css-visual-${taskVerifyCase}`,
          workerId: "worker-css-visual",
          pageState: {} as never,
        deadlineAt: Date.now() + 30_000,
        repository,
        advancedCaptchaEnabled: true,
        advancedCaptchaAuthorityExpiresAt: Date.now() + 30_000,
        sessionCookiePolicy: { kind: "fresh-registration", emptyContextProven: true },
        });
        await new Promise<void>((resolve) => setTimeout(resolve, 100));
        expect(taskVerifyResult).toMatchObject({ kind: "UNCERTAIN", snapshot: { artifactKind: "visual_click_coordinates" } });
        if (!taskVerifyPage.isClosed()) expect(await taskVerifyPage.locator("html").getAttribute("data-registration-submits")).toBe("0");
        expect(registrationPosts).toBe(0);
        await releaseCaptchaPostSolveMutationGuards(taskVerifyPage);
      }

      const delayedPage = await context.newPage();
      await trackFulfillmentCaptchaResources(delayedPage);
      await delayedPage.goto(`http://127.0.0.1:${address.port}/register?delayedVerify=1&fakeScheduler=1`);
      const delayedResult = await executor.executeCurrent(delayedPage, {
        workRef: "work-css-visual-delayed-verify",
        workerId: "worker-css-visual",
        pageState: {} as never,
        deadlineAt: Date.now() + 30_000,
        repository,
        advancedCaptchaEnabled: true,
        advancedCaptchaAuthorityExpiresAt: Date.now() + 30_000,
        sessionCookiePolicy: { kind: "fresh-registration", emptyContextProven: true },
      });
      await new Promise<void>((resolve) => setTimeout(resolve, 100));
      expect(delayedResult).toMatchObject({ kind: "UNCERTAIN", snapshot: { artifactKind: "visual_click_coordinates" } });
      expect(await delayedPage.locator("[data-captcha-widget]").count()).toBe(1);
      expect(await delayedPage.locator("html").getAttribute("data-registration-submits")).toBe("0");
      expect(registrationPosts).toBe(0);
      expect(await releaseCaptchaPostSolveMutationGuards(delayedPage)).toBe(true);
      await delayedPage.close();
      const reusedPage = await context.newPage();
      await trackFulfillmentCaptchaResources(reusedPage);
      await reusedPage.goto(`http://127.0.0.1:${address.port}/register`);
      const reusedPageResult = await executor.executeCurrent(reusedPage, {
        workRef: "work-css-visual-reused-page",
        workerId: "worker-css-visual",
        pageState: {} as never,
        deadlineAt: Date.now() + 30_000,
        repository,
        advancedCaptchaEnabled: true,
        advancedCaptchaAuthorityExpiresAt: Date.now() + 30_000,
        sessionCookiePolicy: { kind: "fresh-registration", emptyContextProven: true },
      });
      expect(reusedPageResult.kind, JSON.stringify(reusedPageResult)).toBe("CLEARED");
      expect(reusedPageResult).toMatchObject({ receipt: { applied: true } });
      expect(await reusedPage.locator("[data-captcha-widget]").count()).toBe(0);
      let expiredActionRan = false;
      const expiredActionError = await runCaptchaPostSolveCanonicalAction(
        reusedPage,
        { kind: "READ_NAVIGATION", deadlineAt: Date.now() - 1 },
        async () => { expiredActionRan = true; },
      ).then(() => null, (error: unknown) => error);
      expect(expiredActionError).toBeInstanceOf(CaptchaCanonicalActionError);
      expect(expiredActionError).toMatchObject({
        message: "CAPTCHA_CANONICAL_ACTION_DEADLINE_EXCEEDED",
        code: "DEADLINE_EXCEEDED",
        dispatchState: "NOT_DISPATCHED",
        responseStatusClass: "NONE",
      });
      expect(expiredActionRan).toBe(false);
      const safeNavigationUrl = `http://127.0.0.1:${address.port}/register?safeNavigation=1`;
      await runCaptchaPostSolveCanonicalAction(
        reusedPage,
        { kind: "READ_NAVIGATION", expectedUrl: safeNavigationUrl },
        () => reusedPage.goto(safeNavigationUrl).then(() => undefined),
      );
      expect(reusedPage.url()).toBe(safeNavigationUrl);
      const followupNavigationUrl = `http://127.0.0.1:${address.port}/canonical-followup-page`;
      const canonicalReceipt = await runCaptchaPostSolveCanonicalActionWithReceipt(
        reusedPage,
        {
          kind: "MUTATION",
          expectedUrl: `http://127.0.0.1:${address.port}/register`,
          expectedMethod: "POST",
          expectedBodyDigest: `sha256:${createHash("sha256").update("canonical-followup=one").digest("hex")}`,
          allowFollowupReadNavigation: true,
          classifyPrimaryResponse: async (response) => response.status() === 200 ? "ACCEPTED" : "UNKNOWN",
        },
        () => reusedPage.evaluate((nextUrl) => fetch("/register", { method: "POST", body: "canonical-followup=one" })
          .then(() => { location.assign(nextUrl); }), followupNavigationUrl).catch((error) => {
            if (!/Execution context was destroyed|navigation/iu.test(error instanceof Error ? error.message : String(error))) throw error;
          }),
      );
      expect(canonicalReceipt.receipt).toMatchObject({
        dispatchState: "CONFIRMED",
        responseStatusClass: "2XX",
        responseSignal: "ACCEPTED",
      });
      expect(reusedPage.url()).toBe(followupNavigationUrl);
      expect(registrationPosts).toBe(1);
      expect(canonicalFollowupReads).toBe(1);
      registrationPosts = 0;
      const multipartEntries = [["canonical-multipart", "one"], ["canonical-multipart", "two"]] as const;
      await runCaptchaPostSolveCanonicalAction(
        reusedPage,
        {
          kind: "MUTATION",
          expectedUrl: `http://127.0.0.1:${address.port}/register`,
          expectedMethod: "POST",
          expectedBodyFormDigest: `sha256:${createHash("sha256").update(JSON.stringify(multipartEntries)).digest("hex")}`,
        },
        () => reusedPage.evaluate(() => {
          const body = new FormData();
          body.append("canonical-multipart", "one");
          body.append("canonical-multipart", "two");
          return fetch("/register", { method: "POST", body }).then(() => undefined);
        }),
      );
      expect(registrationPosts).toBe(1);
      registrationPosts = 0;
      await reusedPage.evaluate(() => {
        const lateChannel = new MessageChannel();
        const started = performance.now();
        lateChannel.port1.onmessage = () => {
          if (performance.now() - started < 300) lateChannel.port2.postMessage("wait");
          else void fetch("/register", { method: "POST", body: "late-after-canonical=one" });
        };
        lateChannel.port2.postMessage("wait");
      });
      await runCaptchaPostSolveCanonicalAction(
        reusedPage,
        {
          kind: "MUTATION",
          expectedUrl: `http://127.0.0.1:${address.port}/register`,
          expectedMethod: "POST",
          expectedBodyDigest: `sha256:${createHash("sha256").update("canonical=one").digest("hex")}`,
        },
        () => reusedPage.evaluate(() => fetch("/register", { method: "POST", body: "canonical=one" }).then(() => undefined)),
      );
      await new Promise<void>((resolve) => setTimeout(resolve, 400));
      expect(registrationPosts).toBe(1);
      await expect(runCaptchaPostSolveCanonicalAction(
        reusedPage,
        { kind: "READ_NAVIGATION" },
        async () => undefined,
      )).rejects.toThrow("CAPTCHA_POST_SOLVE_MUTATION_GUARD_REJECTED");
      expect(await releaseCaptchaPostSolveMutationGuards(reusedPage)).toBe(false);
      registrationPosts = 0;

      const promisePage = await context.newPage();
      await trackFulfillmentCaptchaResources(promisePage);
      await promisePage.goto(`http://127.0.0.1:${address.port}/register?promiseVerify=1`);
      const promiseResult = await executor.executeCurrent(promisePage, {
        workRef: "work-css-visual-promise-verify",
        workerId: "worker-css-visual",
        pageState: {} as never,
        deadlineAt: Date.now() + 30_000,
        repository,
        advancedCaptchaEnabled: true,
        advancedCaptchaAuthorityExpiresAt: Date.now() + 30_000,
        sessionCookiePolicy: { kind: "fresh-registration", emptyContextProven: true },
      });
      await new Promise<void>((resolve) => setTimeout(resolve, 150));
      expect(promiseResult).toMatchObject({ kind: "UNCERTAIN", snapshot: { artifactKind: "visual_click_coordinates" } });
      expect(await promisePage.locator("[data-captcha-widget]").count()).toBe(1);
      expect(await promisePage.locator("html").getAttribute("data-registration-submits")).toBe("0");
      expect(registrationPosts).toBe(0);
      expect(await releaseCaptchaPostSolveMutationGuards(promisePage)).toBe(true);
    } finally {
      await context.close();
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  // This serial fixture matrix includes real browser settlement/drain windows.
  // Allow CI contention without changing any per-execution production deadline.
  }, 600_000);

  it("treats a reclaimed token authorization without hydration nonce as uncertain", async () => {
    const solve = vi.fn(async () => { throw new Error("provider must not run"); });
    const executor = new ProductionCaptchaChallengeExecutor({ recaptchaClickEnabled: true }, { solve });

    await expect(executor.executeCurrent({} as never, {
      workRef: "work-token-reclaimed",
      workerId: "worker-two",
      pageState: {} as never,
      deadlineAt: Date.now() + 30_000,
      repository: {
        authorizeCaptchaReveal: vi.fn(async () => ({
          authorized: true as const,
          revealRef: "reveal-token-existing",
          dispatch: "REPLAY" as const,
        })),
      } as never,
    })).resolves.toEqual({ kind: "UNCERTAIN", snapshot: null });
    expect(solve).not.toHaveBeenCalled();
  });

  it("settles an exact no-grid replay before any browser or provider action", async () => {
    const solve = vi.fn(async () => { throw new Error("provider must not run"); });
    const settleCaptchaReveal = vi.fn(async () => ({ settled: true as const, replay: false as const }));
    const executor = new ProductionCaptchaChallengeExecutor({ recaptchaClickEnabled: true }, { solve });

    await expect(executor.executeCurrent({} as never, {
      workRef: "work-no-grid-replay",
      workerId: "worker-two",
      pageState: {} as never,
      deadlineAt: Date.now() + 30_000,
      repository: {
        authorizeCaptchaReveal: vi.fn(async () => ({
          authorized: false as const,
          revealRef: "reveal-no-grid-replay",
          hydrationRef: "hydration-no-grid-replay",
          dispatch: "NO_ARTIFACT_REPLAY" as const,
        })),
        settleCaptchaReveal,
      } as never,
    })).resolves.toEqual({ kind: "BLOCKED", reason: "CAPTCHA_PRE_DISPATCH_REPLAY_NO_GRID", snapshot: null });

    expect(settleCaptchaReveal).toHaveBeenCalledWith(
      "work-no-grid-replay",
      expect.objectContaining({
        workerId: "worker-two",
        revealRef: "reveal-no-grid-replay",
        hydrationRef: "hydration-no-grid-replay",
        outcome: "NO_ARTIFACT",
        diagnosticCode: "CAPTCHA_PRE_DISPATCH_REPLAY_NO_GRID",
      }),
    );
    expect(solve).not.toHaveBeenCalled();
  });

  it("does not click a reCAPTCHA checkbox again after a reveal replay", async () => {
    const solve = vi.fn(async () => { throw new Error("provider must not run"); });
    const executor = new ProductionCaptchaChallengeExecutor({ recaptchaClickEnabled: true }, { solve });
    const context = await browser.newContext();
    const page = await context.newPage();
    await trackFulfillmentCaptchaResources(page);
    await page.route("https://www.google.com/recaptcha/api2/anchor**", (route) => route.fulfill({
      status: 200,
      contentType: "text/html",
      body: `<button type="button" id="recaptcha-anchor" onclick="parent.postMessage('checkbox-click','*')">I am human</button>`,
    }));
    await page.route("https://site.test/**", (route) => route.fulfill({
      status: 200,
      contentType: "text/html",
      body: `<form><iframe src="https://www.google.com/recaptcha/api2/anchor"></iframe><textarea name="g-recaptcha-response" hidden></textarea></form><script>window.__checkboxClicks=0;addEventListener('message',(event)=>{if(event.data==='checkbox-click')window.__checkboxClicks+=1})</script>`,
    }));
    const settleCaptchaReveal = vi.fn();
    const bindCaptchaHydration = vi.fn();
    const authorizeCaptchaHydration = vi.fn();
    const authorizeCaptcha = vi.fn();
    try {
      await page.goto("https://site.test/register");
      await page.frameLocator("iframe").locator("#recaptcha-anchor").click();
      await expect.poll(() => page.evaluate(() => (window as typeof window & { __checkboxClicks: number }).__checkboxClicks)).toBe(1);

      await expect(executor.executeCurrent(page, {
        workRef: "work-recaptcha-reveal-replay",
        workerId: "worker-recaptcha-reveal-replay",
        pageState: {} as never,
        deadlineAt: Date.now() + 30_000,
        repository: {
          authorizeCaptchaReveal: vi.fn(async () => ({
            authorized: true as const,
            revealRef: "reveal-recaptcha-existing",
            dispatch: "REPLAY" as const,
            hydrationBindingNonce: `nonce:${"e".repeat(64)}`,
          })),
          settleCaptchaReveal,
          bindCaptchaHydration,
          authorizeCaptchaHydration,
          authorizeCaptcha,
        } as never,
      })).resolves.toEqual({ kind: "UNCERTAIN", snapshot: null });

      expect(await page.evaluate(() => (window as typeof window & { __checkboxClicks: number }).__checkboxClicks)).toBe(1);
      expect(settleCaptchaReveal).not.toHaveBeenCalled();
      expect(bindCaptchaHydration).not.toHaveBeenCalled();
      expect(authorizeCaptchaHydration).not.toHaveBeenCalled();
      expect(authorizeCaptcha).not.toHaveBeenCalled();
      expect(solve).not.toHaveBeenCalled();
    } finally {
      await context.close();
    }
  });

  it("treats a typed reveal budget exhaustion as a terminal block", async () => {
    const solve = vi.fn(async () => { throw new Error("provider must not run"); });
    const executor = new ProductionCaptchaChallengeExecutor({ recaptchaClickEnabled: true }, { solve });
    const authorizeCaptchaReveal = vi.fn(async () => ({
      authorized: false as const,
      revealRef: "reveal-budget-exhausted",
      dispatch: "BUDGET_EXHAUSTED" as const,
    }));

    await expect(executor.executeCurrent({} as never, {
      workRef: "work-budget-exhausted",
      workerId: "worker-budget-exhausted",
      pageState: {} as never,
      deadlineAt: Date.now() + 30_000,
      repository: { authorizeCaptchaReveal } as never,
    })).resolves.toEqual({ kind: "BLOCKED", reason: "CAPTCHA_BUDGET_EXHAUSTED", snapshot: null });
    expect(authorizeCaptchaReveal).toHaveBeenCalledOnce();
    expect(solve).not.toHaveBeenCalled();
  });
});
