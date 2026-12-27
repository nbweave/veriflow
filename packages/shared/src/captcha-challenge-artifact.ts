import { CAPTCHA_CHALLENGE_KINDS, type CaptchaChallengeKind } from "./captcha-provider-compatibility.js";

export type CaptchaChallengeArtifactHash = `sha256:${string}`;
export type CaptchaChallengeRealm = "main" | "child-frame" | "open-shadow" | "closed-shadow-unknown";
export type CaptchaChallengeRender = "token" | "image" | "grid" | "coordinates";

export type CaptchaChallengeArtifact = Readonly<{
  schemaVersion: "captcha-challenge-artifact/v1";
  artifactKind: CaptchaChallengeKind;
  /** Provider-routing context that cannot be reconstructed from recaptcha_v3 alone. */
  enterprise?: true;
  apiDomain?: "google.com" | "recaptcha.net";
  bindingHash?: CaptchaChallengeArtifactHash;
  snapshot: Readonly<{
    schemaVersion: "captcha-challenge-snapshot/v1";
    challengeHash: CaptchaChallengeArtifactHash;
    realm: CaptchaChallengeRealm;
    render: CaptchaChallengeRender;
    imageCount: number;
    rows?: number;
    columns?: number;
    width?: number;
    height?: number;
    taskTextHash?: CaptchaChallengeArtifactHash;
  }>;
}>;

const ARTIFACT_KEYS = ["schemaVersion", "artifactKind", "enterprise", "apiDomain", "bindingHash", "snapshot"] as const;
const SNAPSHOT_KEYS = ["schemaVersion", "challengeHash", "realm", "render", "imageCount", "rows", "columns", "width", "height", "taskTextHash"] as const;
const REALMS: readonly CaptchaChallengeRealm[] = ["main", "child-frame", "open-shadow", "closed-shadow-unknown"];
const RENDERS: readonly CaptchaChallengeRender[] = ["token", "image", "grid", "coordinates"];
const HASH = /^sha256:[a-f0-9]{64}$/u;

export function parseCaptchaChallengeArtifact(input: unknown): CaptchaChallengeArtifact {
  const artifact = object(input, "captcha challenge artifact");
  exact(artifact, ARTIFACT_KEYS, "captcha challenge artifact");
  if (artifact.schemaVersion !== "captcha-challenge-artifact/v1"
    || typeof artifact.artifactKind !== "string"
    || !CAPTCHA_CHALLENGE_KINDS.includes(artifact.artifactKind as CaptchaChallengeKind)
    || artifact.enterprise !== undefined && artifact.enterprise !== true
    || artifact.apiDomain !== undefined && artifact.apiDomain !== "google.com" && artifact.apiDomain !== "recaptcha.net"
    || artifact.bindingHash !== undefined && !hash(artifact.bindingHash)) {
    throw new Error("captcha challenge artifact is invalid");
  }

  const snapshot = object(artifact.snapshot, "captcha challenge snapshot");
  exact(snapshot, SNAPSHOT_KEYS, "captcha challenge snapshot");
  if (snapshot.schemaVersion !== "captcha-challenge-snapshot/v1"
    || !hash(snapshot.challengeHash)
    || !REALMS.includes(snapshot.realm as CaptchaChallengeRealm)
    || !RENDERS.includes(snapshot.render as CaptchaChallengeRender)
    || !boundedInteger(snapshot.imageCount, 0, 1_000)
    || snapshot.rows !== undefined && !boundedInteger(snapshot.rows, 1, 100)
    || snapshot.columns !== undefined && !boundedInteger(snapshot.columns, 1, 100)
    || snapshot.width !== undefined && !boundedInteger(snapshot.width, 1, 8_192)
    || snapshot.height !== undefined && !boundedInteger(snapshot.height, 1, 8_192)
    || snapshot.taskTextHash !== undefined && !hash(snapshot.taskTextHash)) {
    throw new Error("captcha challenge snapshot is invalid");
  }
  const artifactKind = artifact.artifactKind as CaptchaChallengeKind;
  const render = snapshot.render as CaptchaChallengeRender;
  const imageCount = Number(snapshot.imageCount);
  const tokenKinds: readonly CaptchaChallengeKind[] = ["turnstile", "recaptcha_v2", "recaptcha_v2_enterprise", "recaptcha_v3", "hcaptcha"];
  const token = tokenKinds.includes(artifactKind);
  const image = artifactKind === "image_to_text";
  const grid = artifactKind === "image_grid_click" || artifactKind === "recaptcha_click";
  const coordinates = artifactKind === "visual_click_coordinates";
  if (!artifact.bindingHash
    || artifact.apiDomain !== undefined && (!token || !artifactKind.startsWith("recaptcha_"))
    || artifact.enterprise === true && artifactKind !== "recaptcha_v3"
    || token && (render !== "token" || imageCount !== 0 || snapshot.rows !== undefined || snapshot.columns !== undefined || snapshot.width !== undefined || snapshot.height !== undefined || snapshot.taskTextHash !== undefined)
    || image && (render !== "image" || imageCount !== 1 || snapshot.rows !== undefined || snapshot.columns !== undefined || snapshot.width !== undefined || snapshot.height !== undefined || snapshot.taskTextHash !== undefined)
    || grid && (render !== "grid" || snapshot.rows === undefined || snapshot.columns === undefined || snapshot.taskTextHash === undefined
      || snapshot.width !== undefined || snapshot.height !== undefined || Number(snapshot.rows) * Number(snapshot.columns) !== imageCount)
    || coordinates && (render !== "coordinates" || imageCount !== 1 || snapshot.width === undefined || snapshot.height === undefined
      || snapshot.rows !== undefined || snapshot.columns !== undefined || snapshot.taskTextHash === undefined)
    || !token && !image && !grid && !coordinates) {
    throw new Error("captcha challenge artifact semantics are invalid");
  }
  return input as CaptchaChallengeArtifact;
}

function object(input: unknown, label: string): Record<string, unknown> {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error(`${label} must be an object`);
  return input as Record<string, unknown>;
}

function exact(input: Record<string, unknown>, allowed: readonly string[], label: string) {
  const keys = Object.keys(input);
  if (keys.some((key) => !allowed.includes(key)) || allowed.filter((key) => key !== "enterprise" && key !== "apiDomain" && key !== "bindingHash" && key !== "rows" && key !== "columns" && key !== "width" && key !== "height" && key !== "taskTextHash").some((key) => !(key in input))) {
    throw new Error(`${label} shape is invalid`);
  }
}

function hash(input: unknown): input is CaptchaChallengeArtifactHash {
  return typeof input === "string" && HASH.test(input);
}

function boundedInteger(input: unknown, minimum: number, maximum: number) {
  return Number.isSafeInteger(input) && Number(input) >= minimum && Number(input) <= maximum;
}
