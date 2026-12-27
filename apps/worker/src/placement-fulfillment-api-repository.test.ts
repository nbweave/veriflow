import { afterEach, describe, expect, it, vi } from "vitest";
import { EMAIL_VERIFICATION_CONSUME_ONLY_CODES, EMAIL_VERIFICATION_TERMINAL_CODES, type FulfillmentMutationAdmitRequest } from "@veriflow/shared";
import { PlacementFulfillmentApiError, PlacementFulfillmentApiRepository } from "./placement-fulfillment-api-repository";
import { safeListedPlacementFulfillmentApiDiagnostic } from "./placement-fulfillment-api-repository";

const verificationInput = () => ({
  schemaVersion: "captcha-verification-authorize/v1" as const,
  workerId: "worker_one", authorizationRef: "captcha_authorization_fixture", artifactRef: "captcha_artifact_fixture",
  contractId: "secureimg-verify/v1" as const,
  captchaBindingHash: `sha256:${"a".repeat(64)}` as const,
  challengeHash: `sha256:${"b".repeat(64)}` as const,
  answerDigest: `hmac-sha256:${"c".repeat(64)}` as const,
  requestDigest: `hmac-sha256:${"d".repeat(64)}` as const,
  provider: "rucaptcha" as const, taskId: "123456789",
});

describe("PlacementFulfillmentApiRepository", () => {
  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

  it("transports a closed one-shot verification authorization without raw answers", async () => {
    const result = { authorized: true, verificationRef: "captcha_verification_fixture", dispatch: "CREATED", expiresAt: "2099-01-01T00:00:00.000Z" };
    const fetch = vi.fn(async () => new Response(JSON.stringify(result), { status: 200 }));
    vi.stubGlobal("fetch", fetch);
    const repository = new PlacementFulfillmentApiRepository({ apiBaseUrl: "http://api.test", callbackToken: "opaque-callback" });
    await expect(repository.authorizeCaptchaVerification("work/ref", verificationInput())).resolves.toEqual(result);
    const [url, options] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("http://api.test/worker/placement-fulfillments/work%2Fref/captcha-verification-authorize");
    expect(JSON.parse(String(options.body))).toEqual(verificationInput());
    expect(options.headers).toMatchObject({ "x-worker-token": "opaque-callback" });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it.each([
    { authorized: false, verificationRef: "captcha_verification_fixture", dispatch: "RECONCILIATION_REQUIRED" },
    { authorized: false, verificationRef: "captcha_verification_fixture", dispatch: "SETTLED", outcome: "ACCEPTED" },
  ])("never upgrades verification replay into dispatch authority: $dispatch", async (result) => {
    const fetch = vi.fn(async () => new Response(JSON.stringify(result), { status: 200 }));
    vi.stubGlobal("fetch", fetch);
    const repository = new PlacementFulfillmentApiRepository({ apiBaseUrl: "http://api.test", callbackToken: "opaque-callback" });
    await expect(repository.authorizeCaptchaVerification("work_ref", verificationInput())).resolves.toEqual(result);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("rejects raw payload fields and unkeyed answer commitments before HTTP", async () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const repository = new PlacementFulfillmentApiRepository({ apiBaseUrl: "http://api.test", callbackToken: "opaque-callback" });
    await expect(repository.authorizeCaptchaVerification("work_ref", { ...verificationInput(), answer: "123" } as never)).rejects.toThrow();
    await expect(repository.authorizeCaptchaVerification("work_ref", { ...verificationInput(), answerDigest: `sha256:${"a".repeat(64)}` } as never)).rejects.toThrow();
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([
    { authorized: false, verificationRef: "captcha_verification_fixture", dispatch: "CREATED" },
    { authorized: true, verificationRef: "captcha_verification_fixture", dispatch: "REPLAY", expiresAt: "2099-01-01T00:00:00.000Z" },
    { authorized: true, verificationRef: "captcha_verification_fixture", dispatch: "CREATED", expiresAt: "invalid-date" },
    { authorized: true, verificationRef: "captcha_verification_fixture", dispatch: "CREATED", expiresAt: "2099-01-01T00:00:00.000Z", token: "private-token" },
  ])("rejects an invalid verification authorization response without retry", async (result) => {
    const fetch = vi.fn(async () => new Response(JSON.stringify(result), { status: 200 }));
    vi.stubGlobal("fetch", fetch);
    const repository = new PlacementFulfillmentApiRepository({ apiBaseUrl: "http://api.test", callbackToken: "opaque-callback" });
    await expect(repository.authorizeCaptchaVerification("work_ref", verificationInput())).rejects.toThrow();
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it.each(["transport", "json"])("does not retry ambiguous verification callback %s failures", async (kind) => {
    const fetch = vi.fn(async () => {
      if (kind === "transport") throw new Error("connection lost after possible commit");
      return new Response("invalid json", { status: 200 });
    });
    vi.stubGlobal("fetch", fetch);
    const repository = new PlacementFulfillmentApiRepository({ apiBaseUrl: "http://api.test", callbackToken: "opaque-callback" });
    await expect(repository.authorizeCaptchaVerification("work_ref", verificationInput())).rejects.toBeInstanceOf(PlacementFulfillmentApiError);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("bounds verification callback timeouts by both the caller deadline and transport ceiling", async () => {
    const begin = vi.fn();
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({
      authorized: false, verificationRef: "captcha_verification_fixture", dispatch: "RECONCILIATION_REQUIRED",
    }), { status: 200 })));
    const repository = new PlacementFulfillmentApiRepository({ apiBaseUrl: "http://api.test", callbackToken: "opaque-callback" }, { begin });
    await repository.authorizeCaptchaVerification("work_ref", verificationInput(), 500);
    await repository.authorizeCaptchaVerification("work_ref", verificationInput(), 60_000);
    expect(begin.mock.calls.map(([value]) => value.timeoutMs)).toEqual([500, 15_000]);
  });

  it("preserves closed verification rejection reasons without accepting arbitrary prefixed response text", async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ message: "CAPTCHA_VERIFICATION_PROVIDER_PROOF_REQUIRED" }), { status: 409 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ message: "CAPTCHA_VERIFICATION_RECONCILIATION_REQUIRED" }), { status: 409 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ message: "CAPTCHA_VERIFICATION_PRIVATE_TOKEN_1234567890" }), { status: 409 }));
    vi.stubGlobal("fetch", fetch);
    const repository = new PlacementFulfillmentApiRepository({ apiBaseUrl: "http://api.test", callbackToken: "opaque-callback" });
    await expect(repository.authorizeCaptchaVerification("work_ref", verificationInput())).rejects.toThrow("API_409:CAPTCHA_VERIFICATION_PROVIDER_PROOF_REQUIRED");
    await expect(repository.authorizeCaptchaVerification("work_ref", verificationInput())).rejects.toThrow("API_409:CAPTCHA_VERIFICATION_RECONCILIATION_REQUIRED");
    await expect(repository.authorizeCaptchaVerification("work_ref", verificationInput())).rejects.toThrow("API_409:PLACEMENT_FULFILLMENT_CAPTCHA_VERIFICATION_AUTHORIZE_FAILED");
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  // Item 11 (session-less account activation), served test ported verbatim.
  it.each(["WAIT_ALREADY_USED", "AUTHORITY_INVALID", "RESERVATION_INVALID", "MAILBOX_CONFLICT", "MAIL_AMBIGUOUS", "MAIL_UNSAFE", "MAIL_RECIPIENT_MISMATCH", "MAIL_STALE", "MAIL_UNAVAILABLE", "WINDOW_ENDED", "SUBMIT_ALREADY_USED", "OTP_UNSUPPORTED"])(
    "keeps the account-activation verification code %s as the error code", async (suffix) => {
      const fetch = vi.fn(async () => new Response(JSON.stringify({ message: `EMAIL_VERIFICATION_ACTIVATION_${suffix}` }), { status: 409 }));
      vi.stubGlobal("fetch", fetch);
      const repository = new PlacementFulfillmentApiRepository({ apiBaseUrl: "http://api.test", callbackToken: "opaque-callback" });
      await expect(repository.waitForVerification("work_ref", { workerId: "worker_one", timeoutMs: 1000 })).rejects.toMatchObject({ failureClass: "DETERMINISTIC", code: `API_409:EMAIL_VERIFICATION_ACTIVATION_${suffix}` });
    });

  // Item 11 (addition): the same codes cross admission and consume by name too, and a near miss does not.
  it("surfaces the activation codes by name on admit and consume, and only the exact listed names", async () => {
    const repository = new PlacementFulfillmentApiRepository({ apiBaseUrl: "http://api.test", callbackToken: "opaque-callback" });
    for (const code of ["EMAIL_VERIFICATION_ACTIVATION_SUBMIT_ALREADY_USED", "EMAIL_VERIFICATION_ACTIVATION_WINDOW_ENDED", "EMAIL_VERIFICATION_ACTIVATION_AUTHORITY_INVALID"]) {
      vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ message: code }), { status: 409 })));
      await expect(repository.admit("work_ref", { workerId: "worker_one", selectedActionId: "action", pageState: {} })).rejects.toMatchObject({ operation: "admit", status: 409, code: `API_409:${code}` });
      await expect(repository.consumeVerification("work_ref", { workerId: "worker_one", artifactId: "a".repeat(24) })).rejects.toMatchObject({ operation: "verification-consumed", status: 409, code: `API_409:${code}` });
    }
    for (const message of ["EMAIL_VERIFICATION_ACTIVATION_SOMETHING_ELSE", "email_verification_activation_window_ended", "EMAIL_VERIFICATION_ACTIVATION_WINDOW_ENDED:user@site.test"]) {
      vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ message }), { status: 409 })));
      await expect(repository.waitForVerification("work_ref", { workerId: "worker_one", timeoutMs: 1000 })).rejects.toMatchObject({ code: "API_409:PLACEMENT_FULFILLMENT_VERIFICATION_ARTIFACT_FAILED" });
    }
  });

  it("settles verification with an exact receipt and rejects receipt substitution", async () => {
    const input = { schemaVersion: "captcha-verification-settle/v1" as const, workerId: "worker_one", verificationRef: "captcha_verification_fixture", outcome: "ACCEPTED" as const };
    const valid = { settled: true, replay: false, verificationRef: input.verificationRef, outcome: input.outcome };
    const fetch = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify(valid), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ ...valid, verificationRef: "captcha_verification_other" }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ ...valid, outcome: "REJECTED" }), { status: 200 }));
    vi.stubGlobal("fetch", fetch);
    const repository = new PlacementFulfillmentApiRepository({ apiBaseUrl: "http://api.test", callbackToken: "opaque-callback" });
    await expect(repository.settleCaptchaVerification("work_ref", input, 400)).resolves.toEqual(valid);
    const [url, options] = fetch.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("http://api.test/worker/placement-fulfillments/work_ref/captcha-verification-settle");
    expect(JSON.parse(String(options.body))).toEqual(input);
    await expect(repository.settleCaptchaVerification("work_ref", input)).rejects.toThrow("CAPTCHA_VERIFICATION_SETTLEMENT_RESPONSE_INVALID");
    await expect(repository.settleCaptchaVerification("work_ref", input)).rejects.toThrow("CAPTCHA_VERIFICATION_SETTLEMENT_RESPONSE_INVALID");
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it("transports closed CAPTCHA application diagnostics and preserves legacy omission", async () => {
    const fetch = vi.fn(async () => new Response(JSON.stringify({ settled: true, replay: false }), { status: 200 }));
    vi.stubGlobal("fetch", fetch);
    const repository = new PlacementFulfillmentApiRepository({ apiBaseUrl: "http://api.test", callbackToken: "opaque-callback" });
    const input = { workerId: "worker_one", authorizationRef: "authorization_ref", outcome: "DISPATCH_AMBIGUOUS" as const,
      provider: "rucaptcha" as const, taskId: "task-1", applied: false };
    const applicationDiagnostic = { schemaVersion: "captcha-application/v1", reason: "CUSTOM_IMAGE_GRID_UNPROVEN", stage: "CLEAR_WAIT",
      selectedCount: 3, completedTileClicks: 3, verifyAttempted: true, verifyCompleted: true } as const;
    await repository.settleCaptcha("work_ref", { ...input, applicationDiagnostic });
    await repository.settleCaptcha("work_ref", input);
    const calls = fetch.mock.calls as unknown as Array<[RequestInfo | URL, RequestInit]>;
    expect(String(calls[0]?.[0])).toBe("http://api.test/worker/placement-fulfillments/work_ref/captcha-settle");
    expect(JSON.parse(String(calls[0]?.[1].body))).toEqual({ ...input, applicationDiagnostic });
    expect(JSON.parse(String(calls[1]?.[1].body))).toEqual(input);
    await expect(repository.settleCaptcha("work_ref", { ...input, applicationDiagnostic: { ...applicationDiagnostic, token: "private-token" } as never }))
      .rejects.toThrow("CAPTCHA_APPLICATION_DIAGNOSTIC_INVALID");
    await expect(repository.settleCaptcha("work_ref", { ...input, outcome: "SOLVED", applied: true, applicationDiagnostic }))
      .rejects.toThrow("CAPTCHA_SETTLEMENT_INPUT_INVALID");
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("preserves a rejected CAPTCHA diagnostic instead of masking it as generic settlement failure", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ message: "CAPTCHA_REVEAL_DIAGNOSTIC_INVALID" }), {
      status: 409, headers: { "content-type": "application/json" },
    })));
    const repository = new PlacementFulfillmentApiRepository({ apiBaseUrl: "http://api.test", callbackToken: "opaque-callback" });
    await expect(repository.settleCaptchaReveal("work_ref", {
      workerId: "worker_one", revealRef: "reveal_ref", outcome: "NO_ARTIFACT",
    })).rejects.toThrow("API_409:CAPTCHA_REVEAL_DIAGNOSTIC_INVALID");
  });

  it("preserves a bounded typed API diagnostic at the worker boundary", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ message: "REGISTRATION_PREFILL_STATE_STALE" }), {
      status: 409,
      headers: { "content-type": "application/json" },
    })));
    const repository = new PlacementFulfillmentApiRepository({ apiBaseUrl: "http://api.test", callbackToken: "opaque-callback" });

    await expect(repository.bindRegistrationResources("work_ref", { workerId: "worker_one", pageState: {} }))
      .rejects.toThrow("API_409:REGISTRATION_PREFILL_STATE_STALE");
  });

  it("preserves a rejected application diagnostic instead of masking the settlement failure", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ message: "CAPTCHA_APPLICATION_DIAGNOSTIC_INVALID" }), {
      status: 409, headers: { "content-type": "application/json" },
    })));
    const repository = new PlacementFulfillmentApiRepository({ apiBaseUrl: "http://api.test", callbackToken: "opaque-callback" });
    await expect(repository.settleCaptcha("work_ref", {
      workerId: "worker_one", authorizationRef: "authorization_ref", outcome: "DISPATCH_AMBIGUOUS", provider: "rucaptcha", applied: false,
    })).rejects.toThrow("API_409:CAPTCHA_APPLICATION_DIAGNOSTIC_INVALID");
  });

  it("surfaces a fresh credential lineage rejection instead of hiding it behind a generic claim failure", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ message: "FRESH_ACCOUNT_RESOURCE_LINEAGE_INVALID" }), {
      status: 409,
      headers: { "content-type": "application/json" },
    })));
    const repository = new PlacementFulfillmentApiRepository({ apiBaseUrl: "http://api.test", callbackToken: "opaque-callback" });

    await expect(repository.claim("work_ref", "worker_one"))
      .rejects.toThrow("API_409:FRESH_ACCOUNT_RESOURCE_LINEAGE_INVALID");
  });

  it("does not propagate unbounded or secret-shaped API response text", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ message: "password=actual-secret-value" }), {
      status: 500,
      headers: { "content-type": "application/json" },
    })));
    const repository = new PlacementFulfillmentApiRepository({ apiBaseUrl: "http://api.test", callbackToken: "opaque-callback" });

    await expect(repository.bindRegistrationResources("work_ref", { workerId: "worker_one", pageState: {} }))
      .rejects.toThrow("API_500:PLACEMENT_FULFILLMENT_REGISTRATION_RESOURCES_FAILED");
  });

  it("does not propagate uppercase token-shaped response material", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ message: "MODEL_TOKEN_ABCDEF1234567890" }), {
      status: 500,
      headers: { "content-type": "application/json" },
    })));
    const repository = new PlacementFulfillmentApiRepository({ apiBaseUrl: "http://api.test", callbackToken: "opaque-callback" });

    await expect(repository.plan("work_ref", { workerId: "worker_one", pageState: {}, planType: "GOAL" }))
      .rejects.toThrow("API_500:PLACEMENT_FULFILLMENT_PLAN_FAILED");
  });

  it("preserves the bounded candidate trace rejection without exposing arbitrary response text", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({
      message: "VNEXT_CANDIDATE_CANARY_TRACE_INVALID:candidate-recorded-route-drift:placement",
    }), {
      status: 409,
      headers: { "content-type": "application/json" },
    })));
    const repository = new PlacementFulfillmentApiRepository({ apiBaseUrl: "http://api.test", callbackToken: "opaque-callback" });

    await expect(repository.verify("work_ref", { workerId: "worker_one", verification: {} }))
      .rejects.toThrow("API_409:VNEXT_CANDIDATE_CANARY_TRACE_INVALID:candidate-recorded-route-drift:placement");
  });

  it("rejects secret-shaped text even when it is wrapped in the candidate trace prefix", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({
      message: "VNEXT_CANDIDATE_CANARY_TRACE_INVALID:password_actual-secret",
    }), {
      status: 409,
      headers: { "content-type": "application/json" },
    })));
    const repository = new PlacementFulfillmentApiRepository({ apiBaseUrl: "http://api.test", callbackToken: "opaque-callback" });

    await expect(repository.verify("work_ref", { workerId: "worker_one", verification: {} }))
      .rejects.toThrow("API_409:PLACEMENT_FULFILLMENT_VERIFY_PUBLIC_FAILED");
  });

  it("bounds every callback with a cancellable signal and publishes progress", async () => {
    const begin = vi.fn();
    const end = vi.fn();
    const fetch = vi.fn(async () => new Response(JSON.stringify({ state: "COMPLETED" }), { status: 200 }));
    vi.stubGlobal("fetch", fetch);
    const repository = new PlacementFulfillmentApiRepository(
      { apiBaseUrl: "http://api.test", callbackToken: "opaque-callback" },
      { begin, end },
    );

    await expect(repository.claim("work_ref", "worker_one")).resolves.toEqual({ state: "COMPLETED" });

    expect(fetch).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ signal: expect.any(AbortSignal) }));
    expect(begin).toHaveBeenCalledWith(expect.objectContaining({ operation: "claim", timeoutMs: 15_000 }));
    expect(end).toHaveBeenCalledWith(expect.objectContaining({ operation: "claim", outcome: "SUCCEEDED" }));
  });

  it("binds a claim to the worker release identity", async () => {
    const fetch = vi.fn(async () => new Response(JSON.stringify({ state: "COMPLETED" }), { status: 200 }));
    vi.stubGlobal("fetch", fetch);
    const releaseSha = "d".repeat(40);
    const repository = new PlacementFulfillmentApiRepository({
      apiBaseUrl: "http://api.test",
      callbackToken: "opaque-callback",
      buildCommit: releaseSha,
    });

    await repository.claim("work_ref", "worker_one");

    const calls = fetch.mock.calls as unknown as Array<[RequestInfo | URL, RequestInit]>;
    expect(JSON.parse(String(calls[0]?.[1].body))).toEqual({
      workerId: "worker_one",
      workerReleaseSha: releaseSha,
    });
  });

  it("publishes a validated renewed claim deadline from planning callbacks", async () => {
    const claimExpiresAt = "2026-08-21T16:45:00.000Z";
    const end = vi.fn();
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ claimExpiresAt }), { status: 200 })));
    const repository = new PlacementFulfillmentApiRepository(
      { apiBaseUrl: "http://api.test", callbackToken: "opaque-callback" },
      { end },
    );

    await repository.preparePlan("work_ref", { workerId: "worker_one", pageState: {}, planType: "GOAL" });

    expect(end).toHaveBeenCalledWith(expect.objectContaining({
      operation: "plan-lease",
      outcome: "SUCCEEDED",
      claimExpiresAt,
    }));
  });

  it("uses artifact-first CAPTCHA callbacks without sending solver fields during reveal", async () => {
    const fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/captcha-reveal-authorize")) return new Response(JSON.stringify({
        authorized: true, revealRef: "reveal_ref", dispatch: "CREATED", hydrationBindingNonce: `nonce:${"f".repeat(64)}`,
      }), { status: 200 });
      if (url.endsWith("/captcha-reveal-settle")) return new Response(JSON.stringify({ artifactRef: "artifact_ref", settled: true, replay: false }), { status: 200 });
      return new Response(JSON.stringify({ authorizationRef: "authorization_ref", provider: "capmonster", dispatch: "CREATED" }), { status: 200 });
    });
    vi.stubGlobal("fetch", fetch);
    const repository = new PlacementFulfillmentApiRepository({ apiBaseUrl: "http://api.test", callbackToken: "opaque-callback" });

    await repository.authorizeCaptchaReveal("work_ref", { workerId: "worker_one", pageState: { blockers: [] } });
    await repository.settleCaptchaReveal("work_ref", {
      workerId: "worker_one", revealRef: "reveal_ref", outcome: "ARTIFACT_READY", artifact: captchaArtifact(),
    });
    await repository.authorizeCaptcha("work_ref", { workerId: "worker_one", pageState: { blockers: [] }, artifactRef: "artifact_ref" });

    const calls = fetch.mock.calls as unknown as Array<[RequestInfo | URL, RequestInit]>;
    expect(String(calls[0]?.[0])).toBe("http://api.test/worker/placement-fulfillments/work_ref/captcha-reveal-authorize");
    expect(JSON.parse(String(calls[0]?.[1].body))).toEqual({ workerId: "worker_one", pageState: { blockers: [] } });
    expect(String(calls[0]?.[1].body)).not.toMatch(/provider|captchaKind|budget/iu);
    expect(String(calls[1]?.[0])).toBe("http://api.test/worker/placement-fulfillments/work_ref/captcha-reveal-settle");
    expect(String(calls[2]?.[0])).toBe("http://api.test/worker/placement-fulfillments/work_ref/captcha-authorize");
    expect(JSON.parse(String(calls[2]?.[1].body))).toEqual({ workerId: "worker_one", pageState: { blockers: [] }, artifactRef: "artifact_ref" });
  });

  it("preserves artifact replay, terminal budget and generalized hydration proof responses", async () => {
    const artifact = captchaArtifact();
    const triggerBindingHash = `sha256:${"b".repeat(64)}`;
    const responses = [
      { authorized: false, revealRef: "reveal_ref", artifactRef: "artifact_ref", artifact, triggerBindingHash, dispatch: "ARTIFACT_READY" },
      { authorized: false, revealRef: "reveal_ref", dispatch: "BUDGET_EXHAUSTED" },
      { settled: true, replay: false },
    ];
    const fetch = vi.fn(async () => new Response(JSON.stringify(responses.shift()), { status: 200 }));
    vi.stubGlobal("fetch", fetch);
    const repository = new PlacementFulfillmentApiRepository({ apiBaseUrl: "http://api.test", callbackToken: "opaque-callback" });

    const replay = await repository.authorizeCaptchaReveal("work_ref", { workerId: "worker_one", pageState: {} });
    expect(replay).toEqual({
      authorized: false,
      revealRef: "reveal_ref",
      artifactRef: "artifact_ref",
      artifact,
      triggerBindingHash,
      dispatch: "ARTIFACT_READY",
    });
    await expect(repository.authorizeCaptchaReveal("work_ref", { workerId: "worker_one", pageState: {} }))
      .resolves.toEqual({ authorized: false, revealRef: "reveal_ref", dispatch: "BUDGET_EXHAUSTED" });
    await repository.settleCaptchaHydration("work_ref", {
      workerId: "worker_one",
      hydrationRef: "hydration_ref",
      outcome: "ARTIFACT_PROVEN",
    });

    const calls = fetch.mock.calls as unknown as Array<[RequestInfo | URL, RequestInit]>;
    expect(JSON.parse(String(calls[2]?.[1].body))).toEqual({
      workerId: "worker_one",
      hydrationRef: "hydration_ref",
      outcome: "ARTIFACT_PROVEN",
    });
  });

  it("maps only terminal CAPTCHA authorization races to typed fail-closed results", async () => {
    const responses = [
      new Response(JSON.stringify({ message: "CAPTCHA_BUDGET_EXHAUSTED" }), { status: 409 }),
      new Response(JSON.stringify({ message: "CAPTCHA_AUTHORIZATION_REPLAY_REQUIRES_RECONCILIATION" }), { status: 409 }),
      new Response(JSON.stringify({ message: "CAPTCHA_PROVIDER_CHECKPOINT_RECONCILIATION_REQUIRED" }), { status: 409 }),
      new Response(JSON.stringify({ message: "CAPTCHA_POLICY_BLOCKED" }), { status: 409 }),
    ];
    vi.stubGlobal("fetch", vi.fn(async () => responses.shift()!));
    const repository = new PlacementFulfillmentApiRepository({ apiBaseUrl: "http://api.test", callbackToken: "opaque-callback" });

    await expect(repository.authorizeCaptcha("work_ref", {
      workerId: "worker_one",
      pageState: {},
      artifactRef: "artifact_ref",
    })).resolves.toEqual({ authorized: false, dispatch: "BUDGET_EXHAUSTED" });
    await expect(repository.authorizeCaptcha("work_ref", {
      workerId: "worker_one",
      pageState: {},
      artifactRef: "artifact_ref",
    })).resolves.toEqual({ authorized: false, dispatch: "RECONCILIATION_REQUIRED" });
    await expect(repository.recordCaptchaProgress("work_ref", {
      workerId: "worker_one",
      authorizationRef: "authorization_ref",
      provider: "capguru",
      phase: "BROKER_STARTED",
      dispatchState: "NOT_DISPATCHED",
    })).resolves.toEqual({ recorded: false, dispatch: "RECONCILIATION_REQUIRED" });
    await expect(repository.authorizeCaptcha("work_ref", {
      workerId: "worker_one",
      pageState: {},
      artifactRef: "artifact_ref",
    })).rejects.toMatchObject({ code: "API_409:CAPTCHA_POLICY_BLOCKED" });
  });

  it("attests reveal-bound CAPTCHA hydration v3 with a distinct trigger binding", async () => {
    const fetch = vi.fn(async (_input: RequestInfo | URL) => new Response(JSON.stringify(fetch.mock.calls.length === 1
      ? { bound: true, replay: false, bindingRef: "binding_ref", requestFingerprint: "hr_post_same_xhr_small_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa_proof_eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee" }
      : { authorized: true, hydrationRef: "hydration_ref", dispatch: "CREATED" }), { status: 200 }));
    vi.stubGlobal("fetch", fetch);
    const callbackToken = "opaque-callback";
    const repository = new PlacementFulfillmentApiRepository({ apiBaseUrl: "http://api.test", callbackToken });
    const diagnosticProjection = {
      schemaVersion: "captcha-hydration-request/v1", method: "post", resource: "xhr", navigation: false,
      origin: "same", frame: "main", bodySize: "small", contentType: "form", headerClass: "safe", headerCount: 3,
      queryKeyCount: 0, bodyKeyCount: 3, fieldClass: "captcha", targetHash: "b".repeat(64), binding: "valid",
      formAction: "different", rejection: "AUTHORITY_MISSING",
    } as const;
    const requestFingerprint = "hr_post_same_xhr_small_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa_proof_eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";
    const bound = await repository.bindCaptchaHydration("work_ref", {
      workerId: "worker_one", revealRef: "reveal_ref", hydrationBindingNonce: `nonce:${"f".repeat(64)}`,
      triggerBindingHash: `sha256:${"a".repeat(64)}`,
      requestFingerprint, diagnosticSuffix: requestFingerprint, diagnosticProjection,
    });
    expect(bound).toMatchObject({ bound: true, bindingRef: "binding_ref", requestFingerprint });
    await repository.authorizeCaptchaHydration("work_ref", {
      workerId: "worker_one", revealRef: "reveal_ref", bindingRef: bound.bindingRef,
      triggerBindingHash: `sha256:${"a".repeat(64)}`, requestFingerprint, requestDigest: `sha256:${"c".repeat(64)}`,
    });
    const calls = (fetch as unknown as { mock: { calls: Array<[unknown, RequestInit?]> } }).mock.calls;
    const body = JSON.parse(String(calls[0]?.[1]?.body)) as Record<string, unknown>;
    expect(body).toMatchObject({
      workerId: "worker_one",
      revealRef: "reveal_ref",
      hydrationBindingNonce: `nonce:${"f".repeat(64)}`,
      triggerBindingHash: `sha256:${"a".repeat(64)}`,
    });
    expect(body).not.toHaveProperty("captchaBindingHash");
    expect(body.attestation).toMatch(/^sha256:[a-f0-9]{64}$/u);
    expect(JSON.stringify(body)).not.toContain(callbackToken);
    const dispatchedBody = JSON.parse(String(calls[1]?.[1]?.body)) as Record<string, unknown>;
    expect(dispatchedBody).toMatchObject({
      workerId: "worker_one", revealRef: "reveal_ref", bindingRef: "binding_ref",
      triggerBindingHash: `sha256:${"a".repeat(64)}`, requestDigest: `sha256:${"c".repeat(64)}`,
    });
    expect(dispatchedBody).not.toHaveProperty("attestation");
  });

  it("records a bounded CAPTCHA provider checkpoint without exposing the callback token", async () => {
    const fetch = vi.fn(async () => new Response(JSON.stringify({ recorded: true, replay: false }), { status: 200 }));
    vi.stubGlobal("fetch", fetch);
    const callbackToken = "opaque-callback";
    const repository = new PlacementFulfillmentApiRepository({ apiBaseUrl: "http://api.test", callbackToken });

    await expect(repository.recordCaptchaProgress("work_ref", {
      workerId: "worker_one",
      authorizationRef: "captcha_authorization_1",
      provider: "capguru",
      phase: "TASK_CREATED",
      dispatchState: "CONFIRMED",
      taskId: "task-123",
    })).resolves.toEqual({ recorded: true, replay: false });

    const [url, init] = (fetch as unknown as { mock: { calls: Array<[RequestInfo | URL, RequestInit]> } }).mock.calls[0]!;
    expect(String(url)).toBe("http://api.test/worker/placement-fulfillments/work_ref/captcha-progress");
    expect(JSON.parse(String(init?.body))).toEqual({
      workerId: "worker_one",
      authorizationRef: "captcha_authorization_1",
      provider: "capguru",
      phase: "TASK_CREATED",
      dispatchState: "CONFIRMED",
      taskId: "task-123",
    });
    expect(String(init?.body)).not.toContain(callbackToken);
  });

  it("types callback timeouts as transient and reports the timed-out callback", async () => {
    const controller = new AbortController();
    vi.spyOn(AbortSignal, "timeout").mockReturnValue(controller.signal);
    const end = vi.fn();
    vi.stubGlobal("fetch", vi.fn((_input: unknown, init: RequestInit = {}) => new Promise((_resolve, reject) => {
      init.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
      queueMicrotask(() => controller.abort(new DOMException("callback deadline exceeded", "TimeoutError")));
    })));
    const repository = new PlacementFulfillmentApiRepository(
      { apiBaseUrl: "http://api.test", callbackToken: "opaque-callback" },
      { end },
    );

    const failure = repository.claim("work_ref", "worker_one").catch((error) => error);

    await expect(failure).resolves.toMatchObject({
      name: "PlacementFulfillmentApiError",
      failureClass: "TRANSIENT",
      code: "API_TIMEOUT:PLACEMENT_FULFILLMENT_CLAIM_TIMED_OUT",
    });
    expect(await failure).toBeInstanceOf(PlacementFulfillmentApiError);
    expect(end).toHaveBeenCalledWith(expect.objectContaining({ operation: "claim", outcome: "TIMED_OUT" }));
  });

  it("uses the resource-preparation callback window and lease endpoint", async () => {
    const begin = vi.fn();
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ claimExpiresAt: "2026-08-17T12:01:30.000Z" }), { status: 200 })));
    const repository = new PlacementFulfillmentApiRepository(
      { apiBaseUrl: "http://api.test", callbackToken: "opaque-callback" },
      { begin },
    );

    await expect(repository.renewRegistrationResourceClaim("work_ref", { workerId: "worker_one" }))
      .resolves.toEqual({ claimExpiresAt: "2026-08-17T12:01:30.000Z" });
    await expect(repository.bindRegistrationResources("work_ref", { workerId: "worker_one", pageState: {} }))
      .resolves.toEqual({ claimExpiresAt: "2026-08-17T12:01:30.000Z" });
    expect(begin).toHaveBeenNthCalledWith(1, expect.objectContaining({ operation: "registration-resources-lease", timeoutMs: 15_000 }));
    expect(begin).toHaveBeenNthCalledWith(2, expect.objectContaining({ operation: "registration-resources", timeoutMs: 60_000 }));
  });

  // Wave 5b (LEAD DECISIONS section 14; contract a): the mail wait's answer gains the additive `route`. The repository
  // hands it to the runtime exactly as the API sent it, malformed values included: the runtime alone decides that only
  // exactly "KNOWN" keeps the legacy rule. Synthetic values only.
  it.each([
    ["CANDIDATE", { kind: "URL", artifactId: "a".repeat(24), url: "https://site.test/verify?token=fixture-token", admittedShapes: ["MAGIC_LINK"], route: "CANDIDATE" }],
    ["KNOWN", { kind: "OTP", artifactId: "b".repeat(24), otp: "482913", admittedShapes: ["MAGIC_LINK", "OTP"], route: "KNOWN" }],
    ["absent", { kind: "URL", artifactId: "c".repeat(24), url: "https://site.test/verify?token=fixture-token", admittedShapes: ["MAGIC_LINK"] }],
    ["malformed", { kind: "URL", artifactId: "d".repeat(24), url: "https://site.test/verify?token=fixture-token", route: "candidate" }],
  ])("passes the verification-artifact answer's route (%s) through unchanged", async (_label, answer) => {
    const fetch = vi.fn(async () => new Response(JSON.stringify(answer), { status: 200 }));
    vi.stubGlobal("fetch", fetch);
    const repository = new PlacementFulfillmentApiRepository({ apiBaseUrl: "http://api.test", callbackToken: "opaque-callback" });
    await expect(repository.waitForVerification("work_ref", { workerId: "worker_one", timeoutMs: 5_000 })).resolves.toEqual(answer);
    const [url] = fetch.mock.calls[0] as unknown as [string];
    expect(url).toBe("http://api.test/worker/placement-fulfillments/work_ref/verification-artifact");
  });

  // Q12 (R6, served names): the account activation/recovery fences cross by their exact names (so an activation's
  // definite admit refusal can name them), and only the exact names; the safe-list predicate is exact membership.
  it.each(["ACCOUNT_ACTIVATION_FENCE_INVALID", "ACCOUNT_ACTIVATION_WORK_FORBIDDEN", "ACCOUNT_ACTIVATION_EFFECT_FORBIDDEN", "ACCOUNT_RECOVERY_MUTATION_FORBIDDEN", "ACCOUNT_RECOVERY_MAIL_VERIFICATION_FORBIDDEN"])(
    "surfaces the account activation/recovery fence %s by name, and nothing that only resembles it", async (code) => {
      const repository = new PlacementFulfillmentApiRepository({ apiBaseUrl: "http://api.test", callbackToken: "opaque-callback" });
      vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ message: code }), { status: 409 })));
      await expect(repository.admit("work_ref", { workerId: "worker_one", selectedActionId: "action", pageState: {} }))
        .rejects.toMatchObject({ operation: "admit", failureClass: "DETERMINISTIC", status: 409, code: `API_409:${code}` });
      await expect(repository.claim("work_ref", "worker_one"))
        .rejects.toMatchObject({ operation: "claim", failureClass: "DETERMINISTIC", status: 409, code: `API_409:${code}` });
      expect(safeListedPlacementFulfillmentApiDiagnostic(code)).toBe(true);
      for (const message of [`${code}:credential-1`, code.toLowerCase(), `${code}_X`]) {
        vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ message }), { status: 409 })));
        await expect(repository.admit("work_ref", { workerId: "worker_one", selectedActionId: "action", pageState: {} }))
          .rejects.toMatchObject({ operation: "admit", status: 409, code: "API_409:PLACEMENT_FULFILLMENT_ADMIT_FAILED" });
        expect(safeListedPlacementFulfillmentApiDiagnostic(message)).toBe(false);
      }
    });

  it("lists exactly the safe API diagnostics by membership: the generic operation failure and prefixed traces are not listed", () => {
    expect(safeListedPlacementFulfillmentApiDiagnostic("EMAIL_VERIFICATION_CLAIM_STALE")).toBe(true);
    expect(safeListedPlacementFulfillmentApiDiagnostic("EMAIL_VERIFICATION_WORK_ALREADY_SETTLED")).toBe(true);
    for (const message of ["PLACEMENT_FULFILLMENT_ADMIT_FAILED", "VNEXT_CANDIDATE_CANARY_TRACE_INVALID:candidate-source-invalid", "", "API_409:EMAIL_VERIFICATION_CLAIM_STALE"]) {
      expect(safeListedPlacementFulfillmentApiDiagnostic(message)).toBe(false);
    }
  });

  // Read compatibility (served adapter rows): the KNOWN-route admission refusal crosses by its exact served name; the
  // served RECERTIFICATION_REQUIRED (not ported, R1) and look-alikes stay the generic operation failure.
  it("surfaces VNEXT_ADAPTER_EMAIL_VERIFICATION_NOT_PROVEN by name and nothing that only resembles it", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ message: "VNEXT_ADAPTER_EMAIL_VERIFICATION_NOT_PROVEN" }), { status: 409 })));
    const repository = new PlacementFulfillmentApiRepository({ apiBaseUrl: "http://api.test", callbackToken: "opaque-callback" });
    await expect(repository.admit("work_ref", { workerId: "worker_one", selectedActionId: "action", pageState: {} }))
      .rejects.toMatchObject({ operation: "admit", failureClass: "DETERMINISTIC", status: 409, code: "API_409:VNEXT_ADAPTER_EMAIL_VERIFICATION_NOT_PROVEN" });
    for (const message of ["VNEXT_ADAPTER_EMAIL_VERIFICATION_RECERTIFICATION_REQUIRED", "VNEXT_ADAPTER_EMAIL_VERIFICATION_NOT_PROVEN:OTP", "vnext_adapter_email_verification_not_proven"]) {
      vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ message }), { status: 409 })));
      await expect(repository.admit("work_ref", { workerId: "worker_one", selectedActionId: "action", pageState: {} }))
        .rejects.toMatchObject({ operation: "admit", status: 409, code: "API_409:PLACEMENT_FULFILLMENT_ADMIT_FAILED" });
    }
  });

  // VERIFLOW-EMAIL-CONFIRMATION-20261024 (P4): the worker settles these refusals by name, so each must cross the
  // boundary as its exact fixed code, never as the generic operation failure. Synthetic values only.
  it.each([...EMAIL_VERIFICATION_TERMINAL_CODES, ...EMAIL_VERIFICATION_CONSUME_ONLY_CODES])("surfaces the e-mail verification refusal %s by name", async (code) => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ message: code }), { status: 409 })));
    const repository = new PlacementFulfillmentApiRepository({ apiBaseUrl: "http://api.test", callbackToken: "opaque-callback" });

    await expect(repository.waitForVerification("work_ref", { workerId: "worker_one", timeoutMs: 5_000 }))
      .rejects.toMatchObject({ operation: "verification-artifact", failureClass: "DETERMINISTIC", status: 409, code: `API_409:${code}` });
    await expect(repository.admit("work_ref", { workerId: "worker_one", selectedActionId: "action", pageState: {} }))
      .rejects.toMatchObject({ operation: "admit", failureClass: "DETERMINISTIC", status: 409, code: `API_409:${code}` });
    await expect(repository.consumeVerification("work_ref", { workerId: "worker_one", artifactId: "a".repeat(24) }))
      .rejects.toMatchObject({ operation: "verification-consumed", failureClass: "DETERMINISTIC", status: 409, code: `API_409:${code}` });
  });

  // PG-W5-R1-01 (wave 5 repair round 2): the durable layer fences e-mail verification work on its settlement (c86022e)
  // and answers the fixed 409 EMAIL_VERIFICATION_WORK_ALREADY_SETTLED on the wait, admission, claim and consume. The
  // worker names it in its diagnostics, so operators can tell it from any other failed callback. It is NOT a terminal
  // code: no new fact may be settled for that work, and the runtime keeps it on its existing retry path, where the
  // retry's claim answers COMPLETED.
  it("surfaces EMAIL_VERIFICATION_WORK_ALREADY_SETTLED by name on every e-mail verification call, and keeps it off the terminal lists", async () => {
    const code = "EMAIL_VERIFICATION_WORK_ALREADY_SETTLED";
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ message: code }), { status: 409 })));
    const repository = new PlacementFulfillmentApiRepository({ apiBaseUrl: "http://api.test", callbackToken: "opaque-callback" });

    await expect(repository.waitForVerification("work_ref", { workerId: "worker_one", timeoutMs: 5_000 }))
      .rejects.toMatchObject({ operation: "verification-artifact", failureClass: "DETERMINISTIC", status: 409, code: `API_409:${code}` });
    await expect(repository.admit("work_ref", { workerId: "worker_one", selectedActionId: "action", pageState: {} }))
      .rejects.toMatchObject({ operation: "admit", failureClass: "DETERMINISTIC", status: 409, code: `API_409:${code}` });
    await expect(repository.consumeVerification("work_ref", { workerId: "worker_one", artifactId: "a".repeat(24) }))
      .rejects.toMatchObject({ operation: "verification-consumed", failureClass: "DETERMINISTIC", status: 409, code: `API_409:${code}` });
    await expect(repository.claim("work_ref", "worker_one"))
      .rejects.toMatchObject({ operation: "claim", failureClass: "DETERMINISTIC", status: 409, code: `API_409:${code}` });
    expect((EMAIL_VERIFICATION_TERMINAL_CODES as readonly string[]).includes(code)).toBe(false);
    expect((EMAIL_VERIFICATION_CONSUME_ONLY_CODES as readonly string[]).includes(code)).toBe(false);
  });

  // The case label, not the message, names each case: the first message carries a synthetic link, which must not
  // reach the test runner's output either.
  it.each([
    ["a shared code followed by a link", "EMAIL_VERIFICATION_ARTIFACT_VALUE_MISMATCH:https://site.test/verify?token=fixture-token"],
    ["a shared code in lower case", "email_verification_artifact_value_mismatch"],
    ["an unknown code with the shared prefix", "EMAIL_VERIFICATION_SOMETHING_ELSE"],
  ])("does not surface a near-miss e-mail verification message: %s", async (_label, message) => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ message }), { status: 409 })));
    const repository = new PlacementFulfillmentApiRepository({ apiBaseUrl: "http://api.test", callbackToken: "opaque-callback" });

    await expect(repository.admit("work_ref", { workerId: "worker_one", selectedActionId: "action", pageState: {} }))
      .rejects.toMatchObject({ code: "API_409:PLACEMENT_FULFILLMENT_ADMIT_FAILED" });
  });

  it("sends the issued artifact ref and the transient value in the admit body only, and never to the observer", async () => {
    const value = "https://site.test/verify?token=fixture-transient-token#done";
    const begin = vi.fn();
    const end = vi.fn();
    const response = { mutationIntentRef: "intent_fixture", operation: "EMAIL_VERIFICATION_SUBMIT", observationId: "observation_fixture", selectedActionId: "magic-link-fixture" };
    const fetch = vi.fn(async () => new Response(JSON.stringify(response), { status: 200 }));
    vi.stubGlobal("fetch", fetch);
    const repository = new PlacementFulfillmentApiRepository({ apiBaseUrl: "http://api.test", callbackToken: "opaque-callback" }, { begin, end });
    const request: FulfillmentMutationAdmitRequest = { workerId: "worker_one", selectedActionId: "magic-link-fixture", pageState: { stage: "VERIFYING_EMAIL" }, verificationArtifactRef: "b".repeat(24), verificationValue: value };

    await expect(repository.admit("work/ref", request)).resolves.toEqual(response);
    const [url, options] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("http://api.test/worker/placement-fulfillments/work%2Fref/admit");
    expect(JSON.parse(String(options.body))).toEqual(request);
    expect(JSON.stringify([begin.mock.calls, end.mock.calls])).not.toContain("fixture-transient-token");
  });

  it("does not echo the transient value when admission refuses it", async () => {
    const value = "https://site.test/verify?token=fixture-transient-token";
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ message: `bad value ${value}` }), { status: 409 })));
    const repository = new PlacementFulfillmentApiRepository({ apiBaseUrl: "http://api.test", callbackToken: "opaque-callback" });

    const failure = await repository.admit("work_ref", { workerId: "worker_one", selectedActionId: "action", pageState: {}, verificationArtifactRef: "b".repeat(24), verificationValue: value })
      .then(() => null, (error: unknown) => error);
    expect(failure).toBeInstanceOf(PlacementFulfillmentApiError);
    expect(JSON.stringify({ message: (failure as Error).message, code: (failure as PlacementFulfillmentApiError).code })).not.toContain("fixture-transient-token");
  });

  it("distinguishes deterministic callback rejections from transient API failures", async () => {
    const responses = [
      new Response(JSON.stringify({ message: "FULFILLMENT_WORK_CLAIM_STALE" }), { status: 409 }),
      new Response(JSON.stringify({ message: "ignored" }), { status: 503 }),
    ];
    vi.stubGlobal("fetch", vi.fn(async () => responses.shift()!));
    const repository = new PlacementFulfillmentApiRepository({ apiBaseUrl: "http://api.test", callbackToken: "opaque-callback" });

    await expect(repository.claim("work_ref", "worker_one")).rejects.toMatchObject({ failureClass: "DETERMINISTIC", status: 409 });
    await expect(repository.claim("work_ref", "worker_one")).rejects.toMatchObject({ failureClass: "TRANSIENT", status: 503 });
  });
});

function captchaArtifact() {
  return {
    schemaVersion: "captcha-challenge-artifact/v1" as const,
    artifactKind: "turnstile" as const,
    snapshot: {
      schemaVersion: "captcha-challenge-snapshot/v1" as const,
      challengeHash: `sha256:${"a".repeat(64)}` as const,
      realm: "main" as const,
      render: "token" as const,
      imageCount: 0,
    },
  };
}

describe("Root2997: a listed login-confirmation callback refusal survives the transport; nothing else does", () => {
  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });
  const repository = () => new PlacementFulfillmentApiRepository({ apiBaseUrl: "http://api.test", callbackToken: "opaque-callback" });
  const failWith = (status: number, body: string) => vi.stubGlobal("fetch", vi.fn(async () => new Response(body, { status })));
  const admit = () => repository().admit("work_ref", { workerId: "worker_one", selectedActionId: "action_1", pageState: {}, verificationArtifactRef: "0123456789abcdef01234567", verificationValue: "482913" } as never);
  const caught = async (call: () => Promise<unknown>) => call().then(() => { throw new Error("expected a refusal"); }, (error: unknown) => error as PlacementFulfillmentApiError);

  it("keeps the pilot helper's { code } and the API's { message } when listed, with the code text and class unchanged", async () => {
    failWith(409, JSON.stringify({ code: "LOGIN_EMAIL_CONFIRMATION_ARTIFACT_BINDING_MISSING" }));
    const helper = await caught(admit);
    expect(helper).toBeInstanceOf(PlacementFulfillmentApiError);
    expect(helper).toMatchObject({ operation: "admit", failureClass: "DETERMINISTIC", status: 409, code: "API_409:PLACEMENT_FULFILLMENT_ADMIT_FAILED", refusal: "LOGIN_EMAIL_CONFIRMATION_ARTIFACT_BINDING_MISSING" });
    failWith(409, JSON.stringify({ statusCode: 409, message: "LOGIN_EMAIL_CONFIRMATION_CAPABILITY_INVALID", error: "Conflict" }));
    const api = await caught(() => repository().leaseLoginEmailConfirmation("work_ref", { workerId: "worker_one", loginMutationIntentRef: "login_1" }));
    expect(api).toMatchObject({ status: 409, code: "API_409:PLACEMENT_FULFILLMENT_LOGIN_EMAIL_CONFIRMATION_LEASE_FAILED", refusal: "LOGIN_EMAIL_CONFIRMATION_CAPABILITY_INVALID" });
    failWith(500, JSON.stringify({ code: "OPERATION_SURFACE_NOT_READY" }));
    expect(await caught(admit)).toMatchObject({ failureClass: "TRANSIENT", status: 500, code: "API_500:PLACEMENT_FULFILLMENT_ADMIT_FAILED", refusal: "OPERATION_SURFACE_NOT_READY" });
  });

  it.each([
    ["an unlisted code", JSON.stringify({ code: "SOMETHING_NOT_LISTED" })],
    ["a private-looking code", JSON.stringify({ code: "owner@mail.test" })],
    ["a code-like value", JSON.stringify({ message: "482913" })],
    ["a listed code with a suffix", JSON.stringify({ message: "LOGIN_EMAIL_CONFIRMATION_CAPABILITY_INVALID: owner@mail.test" })],
    ["a lower-case listed code", JSON.stringify({ code: "login_email_confirmation_capability_invalid" })],
    ["an array message", JSON.stringify({ message: ["LOGIN_EMAIL_CONFIRMATION_CAPABILITY_INVALID"] })],
    ["a non-JSON body", "<html>LOGIN_EMAIL_CONFIRMATION_CAPABILITY_INVALID</html>"],
  ])("leaves the refusal absent for %s", async (_label, body) => {
    failWith(409, body);
    const error = await caught(admit);
    expect(error).toMatchObject({ status: 409, code: "API_409:PLACEMENT_FULFILLMENT_ADMIT_FAILED", refusal: null });
    expect(JSON.stringify({ ...error, message: error.message })).not.toMatch(/owner@mail\.test|482913/u);
  });
});

import { computeStructuredPageStateHashes, type StructuredPageState } from "@veriflow/shared";
import { FulfillmentLiveBrowserRuntime } from "./fulfillment-live-browser-runtime";

describe("K4 REGISTRATION_SUBMITTED_ACCOUNT_RECOVERY_REQUIRED safe diagnostic and operator stop", () => {
  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

  it("surfaces REGISTRATION_SUBMITTED_ACCOUNT_RECOVERY_REQUIRED by exact name on bindRegistrationResources and keeps near-misses generic", async () => {
    const code = "REGISTRATION_SUBMITTED_ACCOUNT_RECOVERY_REQUIRED";
    expect(safeListedPlacementFulfillmentApiDiagnostic(code)).toBe(true);
    const repository = new PlacementFulfillmentApiRepository({ apiBaseUrl: "http://api.test", callbackToken: "opaque-callback" });
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ message: code }), { status: 409 })));

    await expect(repository.bindRegistrationResources("work_ref", { workerId: "worker_one", pageState: {} }))
      .rejects.toMatchObject({
        operation: "registration-resources",
        failureClass: "DETERMINISTIC",
        status: 409,
        code: `API_409:${code}`,
      });

    for (const nearMiss of [`${code}:credential-1`, code.toLowerCase(), `${code}_EXTRA`, "UNLISTED_REGISTRATION_REFUSAL"]) {
      expect(safeListedPlacementFulfillmentApiDiagnostic(nearMiss)).toBe(false);
      vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ message: nearMiss }), { status: 409 })));
      await expect(repository.bindRegistrationResources("work_ref", { workerId: "worker_one", pageState: {} }))
        .rejects.toMatchObject({
          operation: "registration-resources",
          failureClass: "DETERMINISTIC",
          status: 409,
          code: "API_409:PLACEMENT_FULFILLMENT_REGISTRATION_RESOURCES_FAILED",
        });
    }
  });

  it("maps HTTP 409 REGISTRATION_SUBMITTED_ACCOUNT_RECOVERY_REQUIRED during REGISTER resource binding to a truthful POLICY/OPERATOR stop", async () => {
    const registrationForm = {
      frameworkHints: [],
      dialogs: [],
      links: [],
      captchaPresent: false,
      looseControls: [],
      forms: [{
        method: "post",
        action: "/signup",
        controls: [
          { tag: "input", type: "email", role: "", autocomplete: "email", name: "email", label: "Email", required: true, disabled: false, checked: null, readonly: false, hasValue: false, aria: {} },
          { tag: "input", type: "password", role: "", autocomplete: "new-password", name: "password", label: "Password", required: true, disabled: false, checked: null, readonly: false, hasValue: false, aria: {} },
          { tag: "button", type: "submit", role: "", autocomplete: "", name: "submit", label: "Create account", required: false, disabled: false, checked: null, readonly: false, hasValue: false, aria: {} },
        ],
      }],
    };
    const priorBody = {
      schemaVersion: "structured-page-state/v1" as const,
      observationId: "prior-registration-observation",
      capturedAt: "2026-08-18T05:00:00.000Z",
      site: { siteId: "site-1", canonicalHost: "site.test", location: { scheme: "https" as const, origin: "https://site.test", path: "/signup", pathClass: "REGISTER" as const, queryKeys: [] } },
      stage: "OBSERVING" as const,
      page: { kind: "REGISTRATION" as const, frameworkHints: [], dialogs: [] },
      session: { contextGeneration: 1, mode: "ANONYMOUS" as const, credentialPath: "NONE" as const, auth: "UNPROVEN" as const, emailVerification: "NOT_REQUIRED" as const },
      surfaces: [],
      controls: [],
      actions: [],
      blockers: [],
      progress: {
        businessCheckpoint: "REGISTRATION_PREFILL_READY" as const,
        completedSemanticActions: [],
        failedTransitionIds: [],
        materialTransition: true,
        registrationSubmitOutcome: "NOT_ATTEMPTED" as const,
        placementPersistence: "NOT_STARTED" as const,
      },
      evidence: [],
    };
    const latestPageState: StructuredPageState = { ...priorBody, hashes: computeStructuredPageStateHashes(priorBody, null) };

    function runRegisterWithApiErrorBody(errorBody: Record<string, unknown>) {
      let currentUrl = "https://site.test/signup";
      const pageObject = {
        addInitScript: vi.fn(async () => undefined),
        on: vi.fn(),
        off: vi.fn(),
        route: vi.fn(async () => undefined),
        routeWebSocket: vi.fn(async () => undefined),
        url: () => currentUrl,
        goto: vi.fn(async (url: string) => {
          currentUrl = new URL(url).href;
          return { status: () => 200, request: () => ({ url: () => currentUrl, redirectedFrom: () => null }) };
        }),
        mainFrame: vi.fn(() => pageObject),
        evaluate: vi.fn(async () => registrationForm),
        waitForTimeout: vi.fn(async () => undefined),
        waitForLoadState: vi.fn(async () => undefined),
      };
      const context = {
        setDefaultTimeout: vi.fn(),
        setDefaultNavigationTimeout: vi.fn(),
        cookies: vi.fn(async () => []),
        newPage: vi.fn(async () => pageObject),
        storageState: vi.fn(async () => ({ cookies: [], origins: [] })),
      };
      const release = vi.fn(async () => undefined);
      const pool = { acquireContext: vi.fn(async () => ({ context, browserId: 1, markBrowserError: vi.fn(), release })) };
      const preflight = { assertAllowed: vi.fn(async () => undefined) };
      const credentialResolver = vi.fn();

      const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith("/registration-resources-lease")) {
          return new Response(JSON.stringify({ claimExpiresAt: new Date(Date.now() + 90_000).toISOString() }), { status: 200 });
        }
        if (url.endsWith("/registration-resources")) {
          return new Response(JSON.stringify(errorBody), { status: 409 });
        }
        throw new Error(`unexpected callback url: ${url}`);
      });
      vi.stubGlobal("fetch", fetchMock);

      const repository = new PlacementFulfillmentApiRepository({ apiBaseUrl: "http://api.test", callbackToken: "opaque-callback" });
      const admitSpy = vi.spyOn(repository, "admit");
      const runtime = new FulfillmentLiveBrowserRuntime(
        pool as never,
        repository,
        preflight as never,
        credentialResolver as never,
      );
      const loaded = {
        claim: {
          workRef: "work_k4_reg",
          fulfillmentRef: "fulfillment:k4",
          runId: "run-k4",
          kind: "REGISTER",
          generation: 2,
          claimAttempt: 1,
          claimExpiresAt: new Date(Date.now() + 60_000).toISOString(),
          allowedEffects: "LIVE",
        },
        intent: { siteId: "site-1", ref: "attempt-1", policyVersion: "policy-v1", canonicalOrigin: "https://site.test" },
        execution: {
          conveyorAttemptId: "attempt-1",
          leaseOwner: "owner-1",
          leaseGeneration: 1,
          entryPath: "/signup",
          accountRouteKind: "FRESH_REGISTRATION" as const,
          existingCredentialRef: null,
          targetLink: { id: "target-1", url: "https://target.example/", anchor: null, linkFormat: "plain_url" },
        },
        current: { latestPageState },
      };
      return {
        outcomePromise: runtime.execute(loaded as never, "worker_one"),
        credentialResolver,
        admitSpy,
        release,
      };
    }

    const recoveryStop = runRegisterWithApiErrorBody({ message: "REGISTRATION_SUBMITTED_ACCOUNT_RECOVERY_REQUIRED" });
    await expect(recoveryStop.outcomePromise).resolves.toEqual({
      kind: "WORK_STOPPED",
      disposition: "POLICY",
      next: "OPERATOR",
      diagnosticRef: "registration-submitted-account-recovery-required",
    });
    expect(recoveryStop.credentialResolver).not.toHaveBeenCalled();
    expect(recoveryStop.admitSpy).not.toHaveBeenCalled();
    expect(recoveryStop.release).toHaveBeenCalledOnce();

    // Control: any other unlisted 409 on registration-resources remains the generic PlacementFulfillmentApiError failure.
    const genericStop = runRegisterWithApiErrorBody({ message: "UNLISTED_RESOURCE_CONFLICT" });
    await expect(genericStop.outcomePromise).rejects.toMatchObject({
      name: "PlacementFulfillmentApiError",
      failureClass: "DETERMINISTIC",
      code: "API_409:PLACEMENT_FULFILLMENT_REGISTRATION_RESOURCES_FAILED",
    });
  });
});
