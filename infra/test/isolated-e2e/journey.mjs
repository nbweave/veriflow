#!/usr/bin/env node
/**
 * Isolated VeriFlow E2E driver: real HTTP API, frozen domain-batch, queue,
 * then observe worker/browser against the local fixture.
 * Writes evidence JSON/text under E2E_RUNTIME_DIR/evidence. Does not print secrets.
 */
import { createHmac, createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

const RUNTIME = process.env.E2E_RUNTIME_DIR || "/tmp/veriflow-required-checkbox-fix-20260910";
const EVIDENCE = join(RUNTIME, "evidence");
const API = process.env.API_BASE_URL || "http://127.0.0.1:24000/api";
const FIXTURE_HTTP = process.env.E2E_FIXTURE_HTTP_ORIGIN || "http://127.0.0.1:23310";
const DOMAIN = "fixture.example.test";
const TARGET_URL = "https://example.test/isolated-e2e-target";
const ANCHOR = "Isolated E2E fixture link";
const POLL_MS = 5000;
const MAX_WAIT_MS = Number(process.env.E2E_JOURNEY_TIMEOUT_MS || 240000);

function loadEnvFile(path) {
  const env = {};
  const text = process.env.E2E_ENV_ALREADY_LOADED === "1" ? "" : undefined;
  return { env, text };
}

async function readDotEnv(path) {
  const env = {};
  const text = await readFile(path, "utf8");
  for (const line of text.split(/\r?\n/)) {
    if (!line || line.trim().startsWith("#") || !line.includes("=")) continue;
    const [key, ...parts] = line.split("=");
    env[key] = parts.join("=").trim().replace(/^"(.*)"$/, "$1");
  }
  return env;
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
  let bits = 0;
  let value = 0;
  const output = [];
  for (const raw of input.replace(/=+$/, "").toUpperCase()) {
    const index = alphabet.indexOf(raw);
    if (index < 0) continue;
    value = (value << 5) | index;
    bits += 5;
    if (bits >= 8) {
      output.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(output);
}

async function writeJson(name, value) {
  await mkdir(EVIDENCE, { recursive: true });
  const path = join(EVIDENCE, name);
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`);
  return path;
}

async function api(token, method, path, body) {
  const headers = { accept: "application/json" };
  if (token) headers.authorization = `Bearer ${token}`;
  if (body !== undefined) headers["content-type"] = "application/json";
  const response = await fetch(`${API}${path}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await response.text();
  let parsed = text;
  try { parsed = text ? JSON.parse(text) : null; } catch { /* keep text */ }
  return { ok: response.ok, status: response.status, body: parsed, raw: text.slice(0, 8000) };
}

function summarizeError(value) {
  if (!value || typeof value !== "object") return value;
  return {
    statusCode: value.statusCode,
    message: value.message,
    error: value.error,
  };
}

async function main() {
  const envPath = process.env.E2E_ENV_FILE || join(RUNTIME, ".env.local");
  const env = await readDotEnv(envPath);
  const startedAt = new Date().toISOString();
  const trace = [];
  const note = (step, data) => {
    const entry = { at: new Date().toISOString(), step, ...data };
    trace.push(entry);
    console.log(`STEP ${step} ${data.status ?? ""}`.trim());
  };

  const health = await api(null, "GET", "/health");
  note("api-health", { status: health.status, body: health.body });
  if (!health.ok) throw new Error("API health failed");

  const ready = await api(null, "GET", "/health/ready");
  note("api-ready", { status: ready.status, body: ready.body });

  const login = await api(null, "POST", "/auth/login", {
    email: env.ADMIN_EMAIL,
    password: env.ADMIN_PASSWORD,
    totpCode: totp(env.ADMIN_TOTP_SECRET_BASE32),
  });
  if (!login.ok || !login.body?.accessToken) {
    await writeJson("login-failure.json", { status: login.status, body: summarizeError(login.body) });
    throw new Error("admin login failed");
  }
  const token = login.body.accessToken;
  note("auth-login", { status: login.status, user: login.body.user?.email || login.body.email || "admin" });

  const me = await api(token, "GET", "/auth/me");
  note("auth-me", { status: me.status, role: me.body?.role });

  const fixtureHealth = await fetch(`${FIXTURE_HTTP}/health`).then(async (r) => ({
    ok: r.ok, status: r.status, body: await r.json().catch(() => null),
  })).catch((error) => ({ ok: false, status: 0, body: { error: error.message } }));
  note("fixture-health-http", { status: fixtureHealth.status, body: fixtureHealth.body });

  const number = `e2e-${new Date().toISOString().replace(/[-:]/g, "").slice(0, 15)}`;
  const created = await api(token, "POST", "/projects", {
    number,
    targetUrl: TARGET_URL,
    requiredLinks: 1,
    maxBudgetUsd: 1,
    placementPolicy: "allow_placement_only",
    placementWorkflow: "direct",
    targetLinks: [{ url: TARGET_URL, anchor: ANCHOR, description: "Isolated fixture placement", linkFormat: "anchor_html" }],
    stopList: ["blocked-stop.example"],
  });
  note("project-create", { status: created.status, id: created.body?.id, number: created.body?.number, blockers: summarizeError(created.body) });
  if (!created.ok) {
    await writeJson("journey-trace.json", { startedAt, trace });
    throw new Error("project create failed");
  }
  const projectId = created.body.id;
  const targetLinkId = created.body.targetLinks?.[0]?.id;

  const catalog = await api(token, "GET", `/projects/${projectId}/domain-catalog`);
  note("domain-catalog", {
    status: catalog.status,
    siteCount: catalog.body?.sites?.length,
    includesFixture: Boolean(catalog.body?.sites?.some((row) => row.domain === DOMAIN)),
  });

  const previewBody = {
    entries: [{ domain: DOMAIN, targetLinkId }],
    researchBudgetUsd: 0,
    executionBudgetUsd: 0.26,
    maxCaptchaSolves: 0,
  };
  const preview = await api(token, "POST", `/projects/${projectId}/domain-batch/preview`, previewBody);
  note("domain-batch-preview", {
    status: preview.status,
    admitted: preview.body?.admitted,
    blockers: preview.body?.blockers,
    runtimeReady: preview.body?.runtimeReady,
    runtimeBlockers: preview.body?.runtimeBlockers,
    rows: preview.body?.plan?.rows,
    previewHash: preview.body?.plan?.previewHash,
    error: summarizeError(preview.body),
  });
  await writeJson("domain-batch-preview.json", preview.body);

  let start = null;
  if (preview.ok && preview.body?.admitted && preview.body?.plan?.previewHash) {
    if (preview.body.runtimeReady === false) {
      note("runtime-not-ready", { runtimeBlockers: preview.body.runtimeBlockers });
    }
    start = await api(token, "POST", `/projects/${projectId}/domain-batch/start`, {
      input: previewBody,
      previewHash: preview.body.plan.previewHash,
    });
    note("domain-batch-start", {
      status: start.status,
      replayed: start.body?.replayed,
      runId: start.body?.run?.id,
      runStatus: start.body?.run?.status,
      error: summarizeError(start.body),
    });
    await writeJson("domain-batch-start.json", start.body);
  }

  const deadline = Date.now() + MAX_WAIT_MS;
  let lastSnapshot = null;
  while (Date.now() < deadline) {
    const [project, jobs, canonical, placements, readyNow] = await Promise.all([
      api(token, "GET", `/projects/${projectId}`),
      api(token, "GET", `/jobs?projectId=${projectId}`),
      api(token, "GET", `/jobs/canonical?projectId=${projectId}`),
      api(token, "GET", `/placements?projectId=${projectId}`),
      api(null, "GET", "/health/ready"),
    ]);
    lastSnapshot = {
      projectStatus: project.body?.status,
      journeys: project.body?.domainJourneys || project.body?.runs,
      jobs: jobs.body,
      canonical: canonical.body,
      placements: placements.body,
      ready: readyNow.body,
    };
    const placementCount = Array.isArray(placements.body) ? placements.body.length : (placements.body?.length ?? 0);
    const canonicalCount = Array.isArray(canonical.body) ? canonical.body.length : (canonical.body?.items?.length ?? canonical.body?.length ?? 0);
    note("poll", {
      projectStatus: lastSnapshot.projectStatus,
      placementCount,
      canonicalCount,
      ready: readyNow.body?.status || readyNow.status,
    });
    const verified = Array.isArray(placements.body)
      && placements.body.some((row) => String(row.publicLinkClass || "").length > 0 || row.status === "succeeded" || row.verificationStatus === "verified_public");
    if (verified) break;
    const terminalProject = ["completed", "stopped", "manual_review", "insufficient_sites"].includes(String(lastSnapshot.projectStatus));
    if (terminalProject && Date.now() > Date.parse(startedAt) + 20000) break;
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }

  await writeJson("final-snapshot.json", lastSnapshot);

  let report = await api(token, "POST", `/projects/${projectId}/reports`);
  note("report-create", { status: report.status, id: report.body?.id, filePath: report.body?.filePath, error: summarizeError(report.body) });
  let xlsxPath = null;
  if (report.ok && report.body?.id) {
    const download = await fetch(`${API}/reports/${report.body.id}/download`, {
      headers: { authorization: `Bearer ${token}` },
    });
    if (download.ok) {
      const buf = Buffer.from(await download.arrayBuffer());
      xlsxPath = join(EVIDENCE, `project-report-${report.body.id}.xlsx`);
      await writeFile(xlsxPath, buf);
      note("report-download", { status: download.status, bytes: buf.length, sha256: createHash("sha256").update(buf).digest("hex") });
    } else {
      note("report-download", { status: download.status });
    }
  }

  let fixtureUsers = null;
  try {
    const store = await fetch(`${FIXTURE_HTTP}/health`);
    fixtureUsers = { health: await store.json() };
  } catch (error) {
    fixtureUsers = { error: error instanceof Error ? error.message : String(error) };
  }

  const result = {
    startedAt,
    finishedAt: new Date().toISOString(),
    sha: env.VERIFLOW_BUILD_SHA,
    api: API,
    domain: DOMAIN,
    projectId,
    targetLinkId,
    previewAdmitted: Boolean(preview.body?.admitted),
    previewBlockers: preview.body?.blockers ?? null,
    runtimeReady: preview.body?.runtimeReady ?? null,
    runtimeBlockers: preview.body?.runtimeBlockers ?? null,
    runId: start?.body?.run?.id ?? null,
    reportId: report.body?.id ?? null,
    xlsxPath,
    fixtureHealth,
    mocked: {
      thirdPartyProviders: "closed bases http://127.0.0.1:9; flags off",
      fixtureWebsite: "apps/fixture local",
      precompiledAdapter: "infra/test/isolated-e2e/seed-fixture-catalogue.mjs",
    },
    trace,
  };
  await writeJson("journey-result.json", result);
  await writeJson("journey-trace.json", trace);
  console.log(`RESULT previewAdmitted=${result.previewAdmitted} runId=${result.runId ?? "none"} xlsx=${xlsxPath ?? "none"}`);
}

main().catch(async (error) => {
  await mkdir(EVIDENCE, { recursive: true }).catch(() => undefined);
  await writeFile(join(EVIDENCE, "journey-error.txt"), `${error instanceof Error ? error.stack : String(error)}\n`).catch(() => undefined);
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
