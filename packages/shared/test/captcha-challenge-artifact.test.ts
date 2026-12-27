import { describe, expect, it } from "vitest";
import { parseCaptchaChallengeArtifact } from "../src/captcha-challenge-artifact";

describe("CaptchaChallengeArtifact", () => {
  it("accepts a bounded metadata-only challenge snapshot", () => {
    const artifact = {
      schemaVersion: "captcha-challenge-artifact/v1",
      artifactKind: "image_grid_click",
      bindingHash: `sha256:${"a".repeat(64)}`,
      snapshot: {
        schemaVersion: "captcha-challenge-snapshot/v1",
        challengeHash: `sha256:${"b".repeat(64)}`,
        realm: "main",
        render: "grid",
        imageCount: 9,
        rows: 3,
        columns: 3,
        taskTextHash: `sha256:${"c".repeat(64)}`,
      },
    } as const;

    expect(parseCaptchaChallengeArtifact(artifact)).toEqual(artifact);
  });

  it("rejects raw challenge content instead of persisting it", () => {
    expect(() => parseCaptchaChallengeArtifact({
      schemaVersion: "captcha-challenge-artifact/v1",
      artifactKind: "image_grid_click",
      snapshot: {
        schemaVersion: "captcha-challenge-snapshot/v1",
        challengeHash: `sha256:${"b".repeat(64)}`,
        realm: "main",
        render: "grid",
        imageCount: 9,
        html: "<input value='secret'>",
      },
    })).toThrow("captcha challenge snapshot shape is invalid");
  });

  it.each([
    {
      artifactKind: "turnstile",
      bindingHash: `sha256:${"a".repeat(64)}`,
      snapshot: { render: "grid", imageCount: 9, rows: 3, columns: 3, taskTextHash: `sha256:${"c".repeat(64)}` },
    },
    {
      artifactKind: "image_grid_click",
      bindingHash: `sha256:${"a".repeat(64)}`,
      snapshot: { render: "grid", imageCount: 8, rows: 3, columns: 3, taskTextHash: `sha256:${"c".repeat(64)}` },
    },
    {
      artifactKind: "image_to_text",
      bindingHash: `sha256:${"a".repeat(64)}`,
      snapshot: { render: "image", imageCount: 2 },
    },
    {
      artifactKind: "recaptcha_v2",
      enterprise: true,
      bindingHash: `sha256:${"a".repeat(64)}`,
      snapshot: { render: "token", imageCount: 0 },
    },
  ])("rejects contradictory durable artifact evidence", (input) => {
    expect(() => parseCaptchaChallengeArtifact({
      schemaVersion: "captcha-challenge-artifact/v1",
      artifactKind: input.artifactKind,
      ...(input.enterprise ? { enterprise: true } : {}),
      bindingHash: input.bindingHash,
      snapshot: {
        schemaVersion: "captcha-challenge-snapshot/v1",
        challengeHash: `sha256:${"b".repeat(64)}`,
        realm: "main",
        ...input.snapshot,
      },
    })).toThrow("captcha challenge artifact semantics are invalid");
  });

  it("preserves the redacted reCAPTCHA v3 Enterprise routing context", () => {
    const artifact = {
      schemaVersion: "captcha-challenge-artifact/v1",
      artifactKind: "recaptcha_v3",
      enterprise: true,
      apiDomain: "recaptcha.net",
      bindingHash: `sha256:${"a".repeat(64)}`,
      snapshot: {
        schemaVersion: "captcha-challenge-snapshot/v1",
        challengeHash: `sha256:${"b".repeat(64)}`,
        realm: "main",
        render: "token",
        imageCount: 0,
      },
    } as const;

    expect(parseCaptchaChallengeArtifact(artifact)).toEqual(artifact);
    expect(() => parseCaptchaChallengeArtifact({ ...artifact, apiDomain: "evil.example" })).toThrow();
    expect(() => parseCaptchaChallengeArtifact({ ...artifact, artifactKind: "turnstile", enterprise: undefined })).toThrow();
  });

  it("accepts only a bounded coordinate artifact with exact image dimensions", () => {
    const artifact = {
      schemaVersion: "captcha-challenge-artifact/v1",
      artifactKind: "visual_click_coordinates",
      bindingHash: `sha256:${"a".repeat(64)}`,
      snapshot: {
        schemaVersion: "captcha-challenge-snapshot/v1",
        challengeHash: `sha256:${"b".repeat(64)}`,
        realm: "main",
        render: "coordinates",
        imageCount: 1,
        width: 320,
        height: 180,
        taskTextHash: `sha256:${"c".repeat(64)}`,
      },
    } as const;

    expect(parseCaptchaChallengeArtifact(artifact)).toEqual(artifact);
    expect(() => parseCaptchaChallengeArtifact({
      ...artifact,
      snapshot: { ...artifact.snapshot, width: 0 },
    })).toThrow("captcha challenge snapshot is invalid");
    expect(() => parseCaptchaChallengeArtifact({
      ...artifact,
      snapshot: { ...artifact.snapshot, height: undefined },
    })).toThrow();
    expect(() => parseCaptchaChallengeArtifact({
      ...artifact,
      snapshot: { ...artifact.snapshot, taskTextHash: undefined },
    })).toThrow("captcha challenge artifact semantics are invalid");
  });
});
