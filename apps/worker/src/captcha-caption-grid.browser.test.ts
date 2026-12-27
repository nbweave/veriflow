import { createServer } from "node:http";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { chromium, type Browser } from "playwright";
import type { CaptchaChallengeArtifact } from "@veriflow/shared";
import type { solveCaptcha } from "./captcha-client";
import { ProductionCaptchaChallengeExecutor, trackFulfillmentCaptchaResources, type CaptchaChallengeExecutionInput } from "./captcha-challenge-executor";

describe("bounded caption grid contract", () => {
  let browser: Browser;
  beforeAll(async () => { browser = await chromium.launch({ headless: true }); });
  afterAll(async () => { await browser.close(); });

  it.each(["complete", "nativeVerify", "sixteen", "stillVisible", "stillVisibleReleaseThrows", "successfulReleaseThrows", "verifyAjaxPost", "verifyActionVerify", "verifyActionDelete", "verifySensitivePost", "verifyDiagnosticCaptureThrows", "verifyDiagnosticOversizedHeaders", "verifyNavigation", "verifyDeferred", "verifyGet", "tileHttpPost", "replaceVerifyDuringProvider", "propertyDuringProvider", "captionDuringProvider", "pixelDuringProvider",
    "replaceTileAfterFirst", "pixelAfterFirst", "captionAfterFirst", "verifyAfterFirst", "propertyAfterFirst", "documentPropertyAfterFirst", "windowPropertyAfterFirst", "overlayAfterFirst", "missingVerify", "submitVerify", "badAnswerLength", "replay", "malformedGrid", "malformedNoAll", "malformedPhotos", "unevenGrid"])("binds the complete caption grid and VERIFY: %s", async (variant) => {
    const blockedHttpVerify = ["verifyAjaxPost", "verifyActionVerify", "verifyActionDelete", "verifySensitivePost", "verifyDiagnosticCaptureThrows", "verifyDiagnosticOversizedHeaders"].includes(variant);
    const completedVerify = blockedHttpVerify || ["complete", "nativeVerify", "sixteen", "stillVisible", "stillVisibleReleaseThrows", "successfulReleaseThrows", "verifyDeferred", "verifyGet"].includes(variant);
    const html = `<form method="post" action="/register"><input name="email"><section data-captcha-widget style="position:relative;margin-top:650px;width:400px;height:74px"><div id="custom-captcha" style="width:24px;height:24px;cursor:pointer"></div></section><button type="submit">Register</button></form><script>
      const root=document.querySelector('[data-captcha-widget]');
      const marker=document.querySelector('#custom-captcha');
      const variant=new URLSearchParams(location.search).get('variant');
      marker.addEventListener('click',()=>fetch('/captcha/hydrate',{method:'POST',headers:{'content-type':'application/x-www-form-urlencoded'},body:'challenge=one'}).then(()=>{
        marker.remove();
        const popup=document.createElement('div');
        popup.id='visual-puzzle';
        popup.style.cssText='position:absolute;left:0;top:0;width:430px;height:587px;background:white';
        popup.innerHTML='<div class="captcha-title" style="height:88px;background:navy;color:white">Select all images with <strong>waterfalls</strong>.</div><div class="captcha-grid" style="position:absolute;left:6px;top:94px;width:418px;height:418px"></div><span class="captcha-refresh" style="position:absolute;left:6px;top:530px;width:32px;height:32px">↻</span><div id="captcha-verify" style="position:absolute;left:320px;top:530px;width:100px;height:40px;background:blue;color:white;cursor:pointer">VERIFY</div>';
        const grid=popup.querySelector('.captcha-grid');
        const selected=[];
        const side=variant==='sixteen'?4:3;
        const tileSize=side===4?100:136;
        const pitch=side===4?106:141;
        for(let index=0;index<side*side;index++){
          const tile=document.createElement('span');
          tile.dataset.cell=String(index);
          tile.className='captcha-cell';
          const svg='<svg xmlns="http://www.w3.org/2000/svg" width="136" height="136"><rect width="136" height="136" fill="'+(index%2?'green':'purple')+'"/></svg>';
          tile.style.cssText='position:absolute;left:'+(index%side*pitch)+'px;top:'+(Math.floor(index/side)*pitch)+'px;width:'+tileSize+'px;height:'+tileSize+'px;background-image:url("data:image/svg+xml,'+encodeURIComponent(svg)+'");background-size:100% 100%;cursor:pointer';
          tile.addEventListener('click',()=>{
            selected.push(index);tile.style.boxShadow='inset 0 0 0 4px blue';document.documentElement.dataset.selected=JSON.stringify(selected);
            if(index===0){
              if(variant==='tileHttpPost')fetch('/captcha/verify',{method:'POST',body:'tiles=0'}).catch(()=>{});
              const remaining=grid.querySelector('[data-cell="6"]');
              if(variant==='replaceTileAfterFirst')remaining.replaceWith(remaining.cloneNode(true));
              if(variant==='pixelAfterFirst')remaining.style.backgroundImage=tile.style.backgroundImage.replace('purple','orange');
              if(variant==='captionAfterFirst')popup.querySelector('strong').textContent='cars';
              if(variant==='verifyAfterFirst')popup.querySelector('#captcha-verify').replaceWith(popup.querySelector('#captcha-verify').cloneNode(true));
              if(variant==='propertyAfterFirst')popup.querySelector('#captcha-verify').onclick=()=>root.remove();
              if(variant==='documentPropertyAfterFirst')document.onclick=()=>{};
              if(variant==='windowPropertyAfterFirst')window.onclick=()=>{};
              if(variant==='overlayAfterFirst'){
                popup.querySelector('#transparent-overlay').style.pointerEvents='auto';
              }
            }
          });
          grid.appendChild(tile);
        }
        if(variant==='overlayAfterFirst'){
          const overlay=document.createElement('div');
          overlay.id='transparent-overlay';
          overlay.style.cssText='position:absolute;left:6px;top:376px;width:136px;height:136px;background:transparent;z-index:10;pointer-events:none';
          popup.appendChild(overlay);
        }
        if(variant==='nativeVerify'||variant==='submitVerify'){
          const prior=popup.querySelector('#captcha-verify');
          const button=document.createElement('button');
          button.id=prior.id;button.textContent='VERIFY';button.type=variant==='submitVerify'?'submit':'button';button.style.cssText=prior.style.cssText;
          prior.replaceWith(button);
        }
        popup.querySelector('#captcha-verify').onclick=()=>{
          document.documentElement.dataset.verify='1';
          if(variant==='verifyAjaxPost'||variant.startsWith('verifyDiagnostic')){fetch('/captcha/verify',{method:'POST',body:'tiles=0,6'}).then(()=>root.remove()).catch(()=>{});return;}
          if(variant==='verifyActionVerify'||variant==='verifyActionDelete'){
            fetch('/captcha/verify?nonce=QUERY_VALUE_SENTINEL',{method:'POST',headers:{'content-type':'application/x-www-form-urlencoded'},body:'action='+(variant==='verifyActionVerify'?'verify':'delete_account')+'&token=BODY_VALUE_SENTINEL'}).catch(()=>{});return;
          }
          if(variant==='verifySensitivePost'){
            fetch('/captcha/verify?nonce=QUERY_VALUE_SENTINEL',{method:'POST',headers:{'content-type':'application/x-www-form-urlencoded','x-fixture-private':'HEADER_VALUE_SENTINEL'},body:'password=BODY_VALUE_SENTINEL&token=TOKEN_VALUE_SENTINEL'}).catch(()=>{});return;
          }
          if(variant==='verifyNavigation'){location.href='/captcha/verify?nonce=QUERY_VALUE_SENTINEL';return;}
          if(variant==='verifyGet'){fetch('/captcha/verify?tiles=0,6').then(()=>root.remove()).catch(()=>{});return;}
          if(variant==='verifyDeferred'){setTimeout(()=>root.remove(),100);return;}
          if(variant.startsWith('stillVisible'))popup.replaceChildren(document.createTextNode('Please try again'));else root.remove();
        };
        if(variant==='missingVerify')popup.querySelector('#captcha-verify').remove();
        if(variant.startsWith('malformed')){
          grid.querySelector('[data-cell="8"]').remove();
          popup.querySelector('#captcha-verify').remove();
          if(variant==='malformedNoAll')popup.querySelector('.captcha-title').innerHTML='Select images containing <strong>waterfalls</strong>.';
          if(variant==='malformedPhotos')popup.querySelector('.captcha-title').innerHTML='Choose photos showing <strong>waterfalls</strong>.';
        }
        if(variant==='unevenGrid'){
          popup.style.width='900px';grid.style.width='886px';
          for(const tile of grid.children)if(Number(tile.dataset.cell)%3===2)tile.style.left='750px';
        }
        root.appendChild(popup);
      }),{once:true});
    </script>`;
    let hydratePosts = 0;
    let otherPosts = 0;
    let verifyGets = 0;
    const server = createServer((request, response) => {
      if (request.method === "POST") {
        if (request.url === "/captcha/hydrate") hydratePosts += 1;
        else otherPosts += 1;
        response.writeHead(200, { "content-type": "text/plain" });
        response.end("ok");
      } else {
        if (request.url?.startsWith("/captcha/verify")) verifyGets += 1;
        response.writeHead(200, { "content-type": "text/html" });
        response.end(html);
      }
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("fixture server missing address");
    const context = await browser.newContext();
    const page = await context.newPage();
    await trackFulfillmentCaptchaResources(page);
    if (variant.startsWith("verifyDiagnostic")) page.on("request", (request) => {
      if (request.url().endsWith("/captcha/verify")) {
        request.headers = variant === "verifyDiagnosticCaptureThrows"
          ? () => { throw new Error("DIAGNOSTIC_CAPTURE_SECRET_SENTINEL"); }
          : () => Object.fromEntries(Array.from({ length: 100_001 }, (_, index) => [`x-fixture-${index}`, "HEADER_VALUE_SENTINEL"]));
      }
    });
    let artifact: CaptchaChallengeArtifact | undefined;
    const repository = {
      authorizeCaptchaReveal: vi.fn(async () => ({ authorized: true as const, revealRef: "reveal-1", dispatch: "CREATED" as const, hydrationBindingNonce: `nonce:${"a".repeat(64)}` })),
      bindCaptchaHydration: vi.fn(async (_workRef: string, input: { requestFingerprint: string }) => ({ bound: true as const, replay: false, bindingRef: "binding-1", requestFingerprint: input.requestFingerprint })),
      authorizeCaptchaHydration: vi.fn(async () => ({ authorized: true as const, hydrationRef: "hydration-1", dispatch: "CREATED" as const })),
      settleCaptchaHydration: vi.fn(async () => ({ settled: true as const, replay: false })),
      settleCaptchaReveal: vi.fn(async (_workRef: string, input: { artifact?: CaptchaChallengeArtifact }) => {
        if (input.artifact) artifact = input.artifact;
        return { settled: true as const, replay: false, ...(input.artifact ? { artifactRef: "artifact-1" } : {}) };
      }),
      authorizeCaptcha: vi.fn(async () => ({ authorized: true as const, authorizationRef: "solve-1", dispatch: variant === "replay" ? "REPLAY" as const : "CREATED" as const, provider: "rucaptcha" as const, captchaBindingHash: artifact!.bindingHash! })),
      recordCaptchaProgress: vi.fn(async () => ({ recorded: true as const, replay: false })),
      settleCaptcha: vi.fn(async (..._args: Parameters<CaptchaChallengeExecutionInput["repository"]["settleCaptcha"]>) => ({ settled: true as const, replay: false })),
    };
    const solve = vi.fn(async (input: Parameters<typeof solveCaptcha>[0]) => {
      expect(input.kind).toBe("image_grid_click");
      if (input.kind !== "image_grid_click") throw new Error("expected grid contract");
      expect(input.task).toBe("Select all images with waterfalls.");
      expect(input.grid).toBe(variant === "sixteen" ? "4x4" : "3x3");
      const png = Buffer.from(input.imageBase64, "base64");
      expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([418, 418]);
      if (variant.endsWith("DuringProvider")) await page.evaluate((mode) => {
        const verify = document.querySelector<HTMLElement>("#captcha-verify")!;
        if (mode === "replaceVerifyDuringProvider") verify.replaceWith(verify.cloneNode(true));
        if (mode === "propertyDuringProvider") verify.onclick = () => document.querySelector("[data-captcha-widget]")!.remove();
        if (mode === "captionDuringProvider") document.querySelector("strong")!.textContent = "cars";
        if (mode === "pixelDuringProvider") document.querySelector<HTMLElement>('[data-cell="6"]')!.style.backgroundImage = "none";
      }, variant);
      return { provider: "rucaptcha" as const, kind: "image_grid_click" as const, taskId: "grid-task-1",
        solution: { answer: variant === "badAnswerLength" ? [true] : Array.from({ length: variant === "sixteen" ? 16 : 9 }, (_, index) => index === 0 || index === 6) } };
    });
    const executor = new ProductionCaptchaChallengeExecutor({ recaptchaClickEnabled: false, callbackToken: "fixture-token" }, { solve });
    if (variant.endsWith("ReleaseThrows")) {
      const testExecutor = executor as unknown as { armApplyGuard: (...args: unknown[]) => Promise<{ release: () => Promise<boolean> } | null> };
      const arm = testExecutor.armApplyGuard.bind(executor);
      testExecutor.armApplyGuard = async (...args) => {
        const guard = await arm(...args);
        return guard ? { ...guard, release: async () => { await guard.release(); throw new Error("fixture cleanup error must not replace primary reason"); } } : null;
      };
    }
    try {
      await page.goto(`http://127.0.0.1:${address.port}/register?variant=${variant}`);
      const result = await executor.executeCurrent(page, { workRef: "work-grid", workerId: "worker-1", pageState: {} as never,
        deadlineAt: Date.now() + 30_000, repository, advancedCaptchaEnabled: true,
        advancedCaptchaAuthorityExpiresAt: Date.now() + 30_000,
        sessionCookiePolicy: { kind: "fresh-registration", emptyContextProven: true } });
      const diagnostic = JSON.stringify({ result, reveal: repository.settleCaptchaReveal.mock.calls, settle: repository.settleCaptcha.mock.calls });
      if (["complete", "nativeVerify", "sixteen", "verifyGet"].includes(variant)) expect(result, diagnostic).toMatchObject({
        kind: "CLEARED", receipt: { kind: "image_grid_click", provider: "rucaptcha", applied: true },
        snapshot: { artifactKind: "image_grid_click", snapshot: { render: "grid", rows: variant === "sixteen" ? 4 : 3, columns: variant === "sixteen" ? 4 : 3 } },
      });
      else expect(result.kind, diagnostic).not.toBe("CLEARED");
      expect(solve, diagnostic).toHaveBeenCalledTimes(["missingVerify", "submitVerify", "replay", "unevenGrid"].includes(variant) || variant.startsWith("malformed") ? 0 : 1);
      expect(await page.locator("html").getAttribute("data-selected"), diagnostic).toBe(
        completedVerify ? "[0,6]" : variant.endsWith("AfterFirst") || variant === "tileHttpPost" ? "[0]" : null);
      expect(await page.locator("html").getAttribute("data-verify"), diagnostic).toBe(
        completedVerify ? "1" : null);
      const settlement = repository.settleCaptcha.mock.calls.at(-1)?.[1];
      if (blockedHttpVerify || variant === "verifyNavigation" || ["stillVisible", "stillVisibleReleaseThrows", "successfulReleaseThrows", "verifyDeferred", "tileHttpPost", "badAnswerLength"].includes(variant)
        || variant.endsWith("DuringProvider") || variant.endsWith("AfterFirst")) {
        expect(settlement, diagnostic).toMatchObject({
          outcome: "DISPATCH_AMBIGUOUS", provider: "rucaptcha", taskId: "grid-task-1", applied: false,
          applicationDiagnostic: { schemaVersion: "captcha-application/v1" },
        });
        expect(result, diagnostic).toMatchObject({
          kind: "UNCERTAIN", reason: settlement!.applicationDiagnostic!.reason,
          applicationDiagnostic: settlement!.applicationDiagnostic,
          receipt: { taskId: "grid-task-1", applied: false },
        });
      }
      if (variant.startsWith("stillVisible")) expect(settlement?.applicationDiagnostic, diagnostic).toEqual({
        schemaVersion: "captcha-application/v1", reason: "IMAGE_ANSWER_UNPROVEN", stage: "CLEAR_WAIT",
        selectedCount: 2, completedTileClicks: 2, verifyAttempted: true, verifyCompleted: true,
      });
      if (variant === "successfulReleaseThrows") {
        expect(settlement?.applicationDiagnostic, diagnostic).toMatchObject({
          reason: "CAPTCHA_EXECUTION_FAILED", stage: "GUARD_RELEASE",
          selectedCount: 2, completedTileClicks: 2, verifyAttempted: true, verifyCompleted: true,
        });
        expect(diagnostic).not.toContain("fixture cleanup error");
      }
      if (blockedHttpVerify || ["verifyNavigation", "verifyDeferred", "tileHttpPost"].includes(variant)) expect(settlement?.applicationDiagnostic, diagnostic).toMatchObject({
        reason: "IMAGE_ANSWER_UNPROVEN",
        stage: variant === "tileHttpPost" ? "TILE_EFFECT" : "VERIFY_EFFECT",
        selectedCount: 2, completedTileClicks: variant === "tileHttpPost" ? 1 : 2,
        verifyAttempted: variant !== "tileHttpPost", verifyCompleted: variant !== "tileHttpPost",
        guard: { source: "APPLY", effect: variant === "verifyDeferred" ? "DEFERRED_JAVASCRIPT" : variant === "verifyNavigation" ? "NAVIGATION" : "HTTP_MUTATION" },
      });
      if (["verifyAjaxPost", "tileHttpPost"].includes(variant)) {
        expect(settlement?.diagnosticProjection, diagnostic).toMatchObject({
          schemaVersion: "captcha-hydration-request/v1", method: "post", resource: "fetch", navigation: false,
          origin: "same", frame: "main", bodySize: "small", contentType: "plain", binding: "valid", formAction: "different",
        });
        expect(settlement?.diagnosticSuffix, diagnostic).toMatch(/^hr_post_same_fetch_small_[a-f0-9]{64}_proof_[a-f0-9]{64}$/u);
        expect(diagnostic).not.toContain("/captcha/verify");
        expect(diagnostic).not.toContain("tiles=0");
      }
      if (["verifyActionVerify", "verifyActionDelete"].includes(variant)) {
        // A CAPTCHA-shaped payload is diagnostic context, never permission to dispatch.
        expect(settlement?.diagnosticProjection, diagnostic).toMatchObject({
          method: "post", resource: "fetch", contentType: "form", queryKeyCount: 1, bodyKeyCount: 2,
          fieldClass: "captcha", headerClass: "safe", binding: "valid", formAction: "different", rejection: null,
        });
        expect(settlement?.diagnosticSuffix, diagnostic).toMatch(/^hr_post_same_fetch_small_[a-f0-9]{64}_proof_[a-f0-9]{64}$/u);
      }
      if (variant === "verifySensitivePost") {
        expect(settlement?.diagnosticProjection, diagnostic).toMatchObject({
          method: "post", resource: "fetch", contentType: "form", queryKeyCount: 1, bodyKeyCount: 2,
          fieldClass: "credential-like", headerClass: "forbidden", forbiddenHeaderKinds: ["custom"], rejection: "FORBIDDEN_HEADER",
        });
        expect(settlement?.diagnosticSuffix, diagnostic).toMatch(/^hr_post_same_fetch_small_[a-f0-9]{64}$/u);
      }
      if (variant === "verifyNavigation") {
        expect(settlement?.diagnosticProjection, diagnostic).toMatchObject({
          method: "other", resource: "document", navigation: true, bodySize: "none", rejection: "NAVIGATION_REQUEST",
        });
        expect(settlement?.diagnosticSuffix, diagnostic).toMatch(/^hr_other_same_document_none_[a-f0-9]{64}$/u);
      }
      if (variant.startsWith("verifyDiagnostic")) {
        expect(settlement?.diagnosticProjection).toBeUndefined();
        expect(settlement?.diagnosticSuffix).toBeUndefined();
      }
      expect(diagnostic).not.toMatch(/QUERY_VALUE_SENTINEL|BODY_VALUE_SENTINEL|TOKEN_VALUE_SENTINEL|HEADER_VALUE_SENTINEL|DIAGNOSTIC_CAPTURE_SECRET_SENTINEL|delete_account|x-fixture-private|\/captcha\/verify/u);
      if (variant.endsWith("DuringProvider")) expect(settlement?.applicationDiagnostic, diagnostic).toMatchObject({
        stage: variant === "propertyDuringProvider" ? "CHALLENGE_REVALIDATION" : "PROVIDER_WAIT", completedTileClicks: 0, verifyAttempted: false,
        ...(variant === "propertyDuringProvider" ? {} : { guard: { source: "APPLY", effect: "PROVIDER_WAIT_MUTATION" } }),
      });
      if (variant.endsWith("AfterFirst")) expect(settlement?.applicationDiagnostic, diagnostic).toMatchObject({
        stage: "TILE_REVALIDATION", selectedCount: 2, completedTileClicks: 1, verifyAttempted: false,
      });
      if (variant === "badAnswerLength") expect(settlement?.applicationDiagnostic, diagnostic).toMatchObject({
        stage: "ANSWER_VALIDATION", selectedCount: 0, completedTileClicks: 0, verifyAttempted: false,
      });
      expect(hydratePosts).toBe(1);
      expect(otherPosts).toBe(0);
      expect(verifyGets).toBe(variant === "verifyGet" ? 1 : 0);
    } finally {
      await context.close();
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  }, 45_000);
});
