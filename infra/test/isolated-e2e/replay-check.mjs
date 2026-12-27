#!/usr/bin/env node
import { createHmac } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";

const runtime = process.env.E2E_RUNTIME_DIR || "/tmp/veriflow-required-checkbox-fix-20260910";
const envFile = process.env.E2E_ENV_FILE || `${runtime}/.env.local`;
const evidence = `${runtime}/evidence`;
const env = {};
for (const line of (await readFile(envFile, "utf8")).split(/\n/)) {
  if (!line || line.startsWith("#") || !line.includes("=")) continue;
  const [key, ...parts] = line.split("=");
  env[key] = parts.join("=");
}

function totp(secret) {
  const counter = Math.floor(Date.now() / 30_000);
  const buffer = Buffer.alloc(8);
  buffer.writeUInt32BE(Math.floor(counter / 0x100000000), 0);
  buffer.writeUInt32BE(counter >>> 0, 4);
  const hmac = createHmac("sha1", base32Decode(secret)).update(buffer).digest();
  const offset = hmac[hmac.length - 1] & 15;
  const code = ((hmac[offset] & 127) << 24) | (hmac[offset + 1] << 16) | (hmac[offset + 2] << 8) | hmac[offset + 3];
  return String(code % 1_000_000).padStart(6, "0");
}
function base32Decode(input) {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = 0, value = 0, output = [];
  for (const raw of input.replace(/=+$/, "").toUpperCase()) {
    const index = alphabet.indexOf(raw);
    if (index < 0) continue;
    value = (value << 5) | index;
    bits += 5;
    if (bits >= 8) { output.push((value >>> (bits - 8)) & 255); bits -= 8; }
  }
  return Buffer.from(output);
}

const API = process.env.API_BASE_URL || "http://api:4000/api";
async function api(token, method, path, body) {
  const headers = { accept: "application/json" };
  if (token) headers.authorization = `Bearer ${token}`;
  if (body !== undefined) headers["content-type"] = "application/json";
  const response = await fetch(`${API}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await response.text();
  let parsed = text;
  try { parsed = text ? JSON.parse(text) : null; } catch { /* keep */ }
  return { ok: response.ok, status: response.status, body: parsed };
}

const login = await api(null, "POST", "/auth/login", {
  email: env.ADMIN_EMAIL, password: env.ADMIN_PASSWORD, totpCode: totp(env.ADMIN_TOTP_SECRET_BASE32),
});
const token = login.body.accessToken;
const start = JSON.parse(await readFile(`${evidence}/domain-batch-start.json`, "utf8"));
const preview = JSON.parse(await readFile(`${evidence}/domain-batch-preview.json`, "utf8"));
const replay = await api(token, "POST", `/projects/${start.run.projectId}/domain-batch/start`, {
  input: preview.plan.input, previewHash: preview.plan.previewHash,
});
const secondPreview = await api(token, "POST", `/projects/${start.run.projectId}/domain-batch/preview`, preview.plan.input);
const out = {
  replayStatus: replay.status,
  replayed: replay.body?.replayed,
  replayRunId: replay.body?.run?.id,
  sameRun: replay.body?.run?.id === start.run.id,
  secondPreviewStatus: secondPreview.status,
  secondAdmitted: secondPreview.body?.admitted,
  secondBlockers: secondPreview.body?.blockers,
  secondRowBlockers: secondPreview.body?.plan?.rows?.[0]?.blockers,
};
await writeFile(`${evidence}/replay-and-consumption.json`, `${JSON.stringify(out, null, 2)}\n`);
console.log(JSON.stringify(out));
