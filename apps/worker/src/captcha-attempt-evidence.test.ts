import { mkdtemp, readFile, readdir, rm, stat, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { captchaAttemptEvidenceDirectory, persistCaptchaAttemptEvidence } from "./captcha-attempt-evidence";
import { solveCaptcha } from "./captcha-client";

const identity = { provider: "rucaptcha", taskId: 123 } as const;
const roots: string[] = [];
async function root() { const dir = await mkdtemp(join(tmpdir(), "captcha-attempt-test-")); roots.push(dir); return dir; }
afterEach(async () => { vi.restoreAllMocks(); await Promise.all(roots.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))); });
const response = (body: unknown) => new Response(JSON.stringify(body));

describe("private CAPTCHA attempt evidence", () => {
  it("bounds external marker metadata and excludes arbitrary attributes and secret-like identifiers", async () => {
    const artifactsDir = await root();
    await persistCaptchaAttemptEvidence(artifactsDir, identity, { stage: "markers_before_verify", markers: [{
      tag: "DIV", id: "captcha-status", classes: ["captcha-note", "private-token", "captcha-1234567890abcdef"],
      relation: "elsewhere", visible: true, hasArea: false, sameForm: true, textPresent: false, interactive: false, children: 0,
      cookie: "private-cookie", value: "private-value", text: "private-text", url: "https://secret.test",
    }] }, Date.now() + 1000);
    const stored = JSON.parse(await readFile(join(artifactsDir, captchaAttemptEvidenceDirectory(identity), "markers_before_verify.json"), "utf8"));
    expect(stored.markers).toEqual([{ tag: "DIV", id: "captcha-status", classes: ["captcha-note"], relation: "elsewhere",
      visible: true, hasArea: false, sameForm: true, textPresent: false, interactive: false, children: 0 }]);
  });
  it("retains only closed post-solve classifications and whitelisted boolean/count signals", async () => {
    const artifactsDir = await root();
    await persistCaptchaAttemptEvidence(artifactsDir, identity, { stage: "reinspection", status: "SUPPORTED", reason: "EXACT_CHALLENGE",
      kind: "image_grid_click", blocking: true, signals: { profilePresent: true, proofAccepted: false, genericMarkers: 3,
        uncoveredVisibleMarkers: 1, uncoveredElsewhere: -1, cookie: "private-cookie", token: "private-token" } as never }, Date.now() + 1000);
    const stored = JSON.parse(await readFile(join(artifactsDir, captchaAttemptEvidenceDirectory(identity), "reinspection.json"), "utf8"));
    expect(stored).toMatchObject({ status: "SUPPORTED", reason: "EXACT_CHALLENGE", kind: "image_grid_click", blocking: true });
    expect(stored.signals).toEqual({ profilePresent: true, proofAccepted: false, genericMarkers: 3, uncoveredVisibleMarkers: 1 });
  });
  it("retains the submitted image and answer even when the provider succeeds but the site rejects", async () => {
    const artifactsDir = await root();
    const image = Buffer.alloc(24); Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(image);
    image.writeUInt32BE(120, 16); image.writeUInt32BE(120, 20);
    const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(response({ errorId: 0, taskId: 123 }))
      .mockResolvedValueOnce(response({ errorId: 0, status: "ready", solution: { click: [1, 9], token: "must-not-store" }, cost: "0.123" }));
    await solveCaptcha({ kind: "image_grid_click", grid: "3x3", imageBase64: image.toString("base64"), task: "Select all waterfalls.",
      artifactBindingHash: `sha256:${"a".repeat(64)}`, artifactChallengeHash: `sha256:${"b".repeat(64)}` },
    { ruCaptchaApiKey: "fixture-secret-not-for-artifacts", artifactsDir });
    const directory = join(artifactsDir, captchaAttemptEvidenceDirectory(identity));
    const request = JSON.parse(await readFile(join(directory, "request.json"), "utf8"));
    const sent = JSON.parse(String(fetch.mock.calls[0]![1]!.body));
    expect(request.task).toEqual({ ...sent.task, body: undefined });
    expect(await readFile(join(directory, "challenge.png"))).toEqual(Buffer.from(sent.task.body, "base64"));
    expect(JSON.parse(await readFile(join(directory, "provider.json"), "utf8"))).toMatchObject({ solution: { click: [1, 9] }, nativeCost: "0.123", currency: "unverified" });
    await persistCaptchaAttemptEvidence(artifactsDir, identity, { stage: "verification", status: 200, contentType: "application/json",
      body: Buffer.from('{"successfully":false,"reason":"session expired"}'), bindingHash: "bound", challengeHash: "current" }, Date.now() + 1000);
    await persistCaptchaAttemptEvidence(artifactsDir, identity, { stage: "outcome", outcome: "REJECTED" }, Date.now() + 1000);
    expect(await readFile(join(directory, "verification-response.bin"), "utf8")).toContain("session expired");
    expect(JSON.parse(await readFile(join(directory, "outcome.json"), "utf8"))).toHaveProperty("outcome", "REJECTED");
    expect((await stat(directory)).mode & 0o777).toBe(0o700);
    for (const name of await readdir(directory)) {
      expect((await stat(join(directory, name))).mode & 0o777).toBe(0o600);
      const text = await readFile(join(directory, name), "utf8");
      expect(text).not.toContain("fixture-secret-not-for-artifacts"); expect(text).not.toContain("must-not-store");
    }
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("refuses token tasks, expired writes and symlinked artifact directories without affecting execution", async () => {
    const artifactsDir = await root(), outside = await root();
    await persistCaptchaAttemptEvidence(artifactsDir, identity, { stage: "request", task: { type: "RecaptchaV2Task", token: "private" } }, Date.now() + 1000);
    await persistCaptchaAttemptEvidence(artifactsDir, identity, { stage: "outcome", outcome: "ACCEPTED" }, Date.now() - 1);
    expect(await readdir(artifactsDir)).toEqual([]);
    await symlink(outside, join(artifactsDir, captchaAttemptEvidenceDirectory(identity)));
    await persistCaptchaAttemptEvidence(artifactsDir, identity, { stage: "outcome", outcome: "ACCEPTED" }, Date.now() + 1000);
    expect(await readdir(outside)).toEqual([]);
    await expect(persistCaptchaAttemptEvidence(join(artifactsDir, "missing"), identity, { stage: "outcome", outcome: "ACCEPTED" }, Date.now() + 1000)).resolves.toBeUndefined();
  });
});
