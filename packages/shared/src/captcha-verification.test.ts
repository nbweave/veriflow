import { describe, expect, it } from "vitest";
import { isSecureImgVerificationArtifact, parseCaptchaVerificationAuthorizationInput, parseCaptchaVerificationAuthorizationResponse, parseCaptchaVerificationSettlementInput, parseCaptchaVerificationSettlementResponse } from "./captcha-verification";

const input = {
  schemaVersion: "captcha-verification-authorize/v1", workerId: "worker_1", authorizationRef: "authorization_1", artifactRef: "artifact_1",
  contractId: "secureimg-verify/v1", captchaBindingHash: `sha256:${"a".repeat(64)}`, challengeHash: `sha256:${"b".repeat(64)}`,
  answerDigest: `hmac-sha256:${"c".repeat(64)}`, requestDigest: `hmac-sha256:${"d".repeat(64)}`, provider: "rucaptcha", taskId: "task-123",
} as const;

describe("closed CAPTCHA verification callbacks", () => {
  it("roundtrips only opaque scope and keyed commitments", () => {
    expect(parseCaptchaVerificationAuthorizationInput(JSON.parse(JSON.stringify(input)))).toEqual(input);
    expect(Object.isFrozen(parseCaptchaVerificationAuthorizationInput(input))).toBe(true);
  });
  it.each([
    { schemaVersion: "v2" }, { contractId: "general-post/v1" }, { workerId: "x/y" }, { authorizationRef: "" },
    { provider: "other" }, { taskId: 123 }, { taskId: "x".repeat(161) }, { artifactRef: undefined },
    { captchaBindingHash: "sha256:bad" }, { challengeHash: "raw-token" }, { answerDigest: `sha256:${"a".repeat(64)}` },
    { requestDigest: `hmac-sha256:${"A".repeat(64)}` }, { answer: [1, 2] }, { body: "valid_captchas=123" },
    { url: "https://example.test/" }, { headers: { cookie: "secret" } },
  ])("rejects malformed or raw material: %j", (patch) => {
    expect(() => parseCaptchaVerificationAuthorizationInput({ ...input, ...patch })).toThrow("CAPTCHA_VERIFICATION_INPUT_INVALID");
  });
  it("distinguishes one dispatch from receipt-only replay", () => {
    for (const response of [
      { authorized: true, verificationRef: "verification_1", dispatch: "CREATED", expiresAt: "2026-08-31T15:00:00.000Z" },
      { authorized: false, verificationRef: "verification_1", dispatch: "RECONCILIATION_REQUIRED" },
      ...["ACCEPTED", "REJECTED", "DISPATCH_AMBIGUOUS"].map((outcome) => ({ authorized: false, verificationRef: "verification_1", dispatch: "SETTLED", outcome })),
    ]) expect(parseCaptchaVerificationAuthorizationResponse(response)).toEqual(response);
    for (const response of [
      { authorized: true, verificationRef: "v", dispatch: "REPLAY", expiresAt: "2026-08-31T15:00:00.000Z" },
      { authorized: false, verificationRef: "v", dispatch: "CREATED" },
      { authorized: true, verificationRef: "v", dispatch: "CREATED", expiresAt: "invalid" },
      { authorized: false, verificationRef: "v", dispatch: "SETTLED", outcome: "SOLVED" },
    ]) expect(() => parseCaptchaVerificationAuthorizationResponse(response)).toThrow();
  });
  it("settles closed outcomes without response bodies or answers", () => {
    for (const outcome of ["ACCEPTED", "REJECTED", "DISPATCH_AMBIGUOUS"] as const) {
      const settlement = { schemaVersion: "captcha-verification-settle/v1", workerId: "worker_1", verificationRef: "verification_1", outcome };
      expect(parseCaptchaVerificationSettlementInput(settlement)).toEqual(settlement);
      expect(parseCaptchaVerificationSettlementResponse({ settled: true, replay: false, verificationRef: "verification_1", outcome })).toMatchObject({ outcome });
      expect(() => parseCaptchaVerificationSettlementInput({ ...settlement, response: { successfully: true } })).toThrow();
    }
  });
  it("matches the real v21 bounded-grid artifact, not coordinates or provider tokens", () => {
    const artifact = { schemaVersion: "captcha-challenge-artifact/v1", artifactKind: "image_grid_click", bindingHash: input.captchaBindingHash,
      snapshot: { schemaVersion: "captcha-challenge-snapshot/v1", challengeHash: input.challengeHash, realm: "main", render: "grid", imageCount: 9, rows: 3, columns: 3, taskTextHash: input.challengeHash } } as const;
    expect(isSecureImgVerificationArtifact(artifact)).toBe(true);
    for (const patch of [{ realm: "child-frame" }, { render: "coordinates" }, { rows: 4 }, { columns: 4 }, { imageCount: 8 }]) {
      expect(isSecureImgVerificationArtifact({ ...artifact, snapshot: { ...artifact.snapshot, ...patch } } as never)).toBe(false);
    }
    expect(isSecureImgVerificationArtifact({ ...artifact, artifactKind: "recaptcha_click" })).toBe(false);
  });
});
