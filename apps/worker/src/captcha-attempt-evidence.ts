import { createHash, randomUUID } from "node:crypto";
import { chmod, lstat, mkdir, realpath, rename, unlink, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { CaptchaProvider } from "@veriflow/shared";

type Identity = Readonly<{ provider: CaptchaProvider; taskId: string | number }>;
type Evidence =
  | Readonly<{ stage: "request"; task: Record<string, unknown>; bindingHash?: string; challengeHash?: string }>
  | Readonly<{ stage: "provider"; solution: unknown; nativeCost?: unknown }>
  | Readonly<{ stage: "verification"; status: number; contentType: string; body: Buffer; bindingHash: string; challengeHash: string }>
  | Readonly<{ stage: "reinspection"; status: string; reason: string; kind?: string; blocking: boolean; signals: Record<string, boolean | number> }>
  | Readonly<{ stage: "markers_before_verify" | "markers_after_solve"; markers: unknown[] }>
  | Readonly<{ stage: "outcome"; outcome: string }>;

export function captchaAttemptEvidenceDirectory(identity: Identity) {
  return `captcha-attempt-${createHash("sha256").update(JSON.stringify([identity.provider, String(identity.taskId)])).digest("hex")}`;
}

/** Private diagnostics, never execution authority. No token tasks, keys, URLs,
 * cookies, proxy credentials or request headers are accepted into this bundle. */
export async function persistCaptchaAttemptEvidence(
  artifactsDir: string | undefined, identity: Identity, evidence: Evidence, deadlineAt: number,
): Promise<void> {
  if (!artifactsDir || deadlineAt <= Date.now()) return;
  const persist = async () => {
    const files: Array<[string, Buffer | string]> = [];
    const manifest: Record<string, unknown> = {
      schemaVersion: "captcha-attempt-evidence/v1", provider: identity.provider, taskId: String(identity.taskId),
      stage: evidence.stage, capturedAt: new Date().toISOString(),
    };
    if (evidence.stage === "request") {
      if (!["GridTask", "CoordinatesTask"].includes(String(evidence.task.type)) || typeof evidence.task.body !== "string") return;
      const image = Buffer.from(evidence.task.body, "base64");
      if (image.length < 24 || image.length > 600_000 || !image.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return;
      const fields = ["type", "rows", "columns", "comment", "minClicks", "maxClicks"];
      const task = Object.fromEntries(fields.filter((key) => evidence.task[key] !== undefined).map((key) => [key, evidence.task[key]]));
      Object.assign(manifest, { task, bindingHash: evidence.bindingHash, challengeHash: evidence.challengeHash,
        imageFile: "challenge.png", imageHash: `sha256:${createHash("sha256").update(image).digest("hex")}` });
      files.push(["challenge.png", image]);
    } else if (evidence.stage === "provider") {
      const solution = evidence.solution as { click?: unknown; coordinates?: unknown } | null;
      // Whitelist image answers; ignore additional provider fields, especially tokens.
      Object.assign(manifest, { solution: solution && { click: solution.click, coordinates: solution.coordinates },
        ...(typeof evidence.nativeCost === "string" && /^\d{1,12}(?:\.\d{1,12})?$/.test(evidence.nativeCost)
          || typeof evidence.nativeCost === "number" && Number.isFinite(evidence.nativeCost) && evidence.nativeCost >= 0
          ? { nativeCost: evidence.nativeCost, currency: "unverified" } : {}) });
    } else if (evidence.stage === "verification") {
      if (evidence.body.length > 16_384) return;
      Object.assign(manifest, { status: evidence.status, contentType: evidence.contentType.slice(0, 128),
        bindingHash: evidence.bindingHash, challengeHash: evidence.challengeHash,
        transport: "playwright-api-request-context", responseFile: "verification-response.bin",
        responseHash: `sha256:${createHash("sha256").update(evidence.body).digest("hex")}` });
      files.push(["verification-response.bin", evidence.body]);
    } else if (evidence.stage === "reinspection") {
      const label = (value: unknown) => typeof value === "string" && /^[A-Za-z0-9_]{1,80}$/.test(value) ? value : undefined;
      const signalNames = ["profilePresent", "proofApiPresent", "proofAccepted", "genericMarkers", "visibleGenericMarkers",
        "coveredMarkers", "uncoveredVisibleMarkers", "uncoveredInsideWidget", "uncoveredAncestors", "uncoveredElsewhere", "uncoveredErrorMarkers",
        "acceptedProofPresent", "nativeSuccess", "surfaceHidden", "checkboxHidden", "formActionIntact", "widgetIdentityIntact", "widgetNodesIntact", "widgetIdentitiesIntact"];
      Object.assign(manifest, { status: label(evidence.status), reason: label(evidence.reason), kind: label(evidence.kind), blocking: evidence.blocking === true,
        signals: Object.fromEntries(signalNames.filter((name) => typeof evidence.signals[name] === "boolean"
          || Number.isSafeInteger(evidence.signals[name]) && Number(evidence.signals[name]) >= 0 && Number(evidence.signals[name]) <= 10_000)
          .map((name) => [name, evidence.signals[name]])) });
    } else if (evidence.stage === "markers_before_verify" || evidence.stage === "markers_after_solve") {
      // Only CAPTCHA-labelled CSS identifiers, never text, values, URLs or arbitrary attributes.
      const identifier = (value: unknown) => typeof value === "string" && value.length <= 80
        && /^(?:[a-z_-]*captcha[a-z_-]*|captcha[1-9])$/i.test(value) ? value : undefined;
      manifest.markers = evidence.markers.slice(0, 16).flatMap((raw) => {
        if (!raw || typeof raw !== "object") return [];
        const item = raw as Record<string, unknown>;
        if (typeof item.tag !== "string" || !/^[A-Z]{1,16}$/.test(item.tag)) return [];
        return [{ tag: item.tag, id: identifier(item.id),
          classes: Array.isArray(item.classes) ? item.classes.slice(0, 8).map(identifier).filter(Boolean) : [],
          relation: ["ancestor", "elsewhere"].includes(String(item.relation)) ? item.relation : undefined,
          ...Object.fromEntries(["visible", "hasArea", "sameForm", "textPresent", "interactive"].filter((key) => typeof item[key] === "boolean").map((key) => [key, item[key]])),
          ...(Number.isSafeInteger(item.children) && Number(item.children) >= 0 && Number(item.children) <= 10_000 ? { children: item.children } : {}) }];
      });
    } else if (evidence.stage === "outcome") {
      if (!["ACCEPTED", "REJECTED", "DISPATCH_AMBIGUOUS"].includes(evidence.outcome)) return;
      manifest.outcome = evidence.outcome;
    }
    const serialized = `${JSON.stringify(manifest, null, 2)}\n`;
    if (Buffer.byteLength(serialized) > 32_768) return;
    files.push([`${evidence.stage}.json`, serialized]);
    const root = await realpath(resolve(artifactsDir));
    const directory = join(root, captchaAttemptEvidenceDirectory(identity));
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const stat = await lstat(directory);
    if (!stat.isDirectory() || stat.isSymbolicLink()) return;
    await chmod(directory, 0o700);
    for (const [name, contents] of files) {
      if (deadlineAt <= Date.now()) return;
      const temporary = join(directory, `.${randomUUID()}.tmp`);
      try {
        await writeFile(temporary, contents, { mode: 0o600, flag: "wx" });
        await rename(temporary, join(directory, name));
      } finally { await unlink(temporary).catch(() => undefined); }
    }
  };
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([persist(), new Promise<void>((done) => {
      timer = setTimeout(done, Math.max(1, Math.min(500, deadlineAt - Date.now())));
    })]);
  } catch { /* Diagnostic IO must not affect task/application settlement. */ }
  finally { if (timer) clearTimeout(timer); }
}
