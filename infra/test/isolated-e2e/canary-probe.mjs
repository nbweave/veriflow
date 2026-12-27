// Bounded probe of the candidate-canary admission path.
//
// It does not tune anything to make admission succeed. The candidate it admits is seeded by
// seed-fixture-candidate.mjs from a contract copied out of a product test, and the unmodified parser, resolver,
// cost and admission gates decide whether that is acceptable -- which they now do, returning 201. An earlier
// version of this file could only produce refusals and said so; that is no longer what it does, and the header
// should not keep claiming it.
//
// Nothing here writes a secret to evidence. The admin password is read from the private env file and never echoed.
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { createHmac } from "node:crypto";

const RUNTIME = process.env.E2E_RUNTIME_DIR;
const EVIDENCE = join(RUNTIME, "evidence");
const API = process.env.API_BASE_URL;
const DOMAIN = "fixture.example.test";

async function readDotEnv(path) {
  const out = {};
  for (const line of (await readFile(path, "utf8")).split("\n")) {
    const m = /^([A-Z0-9_]+)=(.*)$/.exec(line.trim());
    if (m) out[m[1]] = m[2];
  }
  return out;
}
function base32Decode(input) {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = "";
  for (const ch of input.replace(/=+$/u, "").toUpperCase()) {
    const idx = alphabet.indexOf(ch);
    if (idx < 0) continue;
    bits += idx.toString(2).padStart(5, "0");
  }
  const bytes = [];
  for (let i = 0; i + 8 <= bits.length; i += 8) bytes.push(parseInt(bits.slice(i, i + 8), 2));
  return Buffer.from(bytes);
}
function totp(secret) {
  const counter = Math.floor(Date.now() / 30000);
  const buf = Buffer.alloc(8);
  buf.writeUInt32BE(Math.floor(counter / 2 ** 32), 0);
  buf.writeUInt32BE(counter >>> 0, 4);
  const hmac = createHmac("sha1", base32Decode(secret)).update(buf).digest();
  const offset = hmac[hmac.length - 1] & 0xf;
  const code = ((hmac[offset] & 0x7f) << 24 | hmac[offset + 1] << 16 | hmac[offset + 2] << 8 | hmac[offset + 3]) % 1e6;
  return String(code).padStart(6, "0");
}
async function api(token, method, path, body) {
  const response = await fetch(`${API}${path}`, {
    method,
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  let parsed; try { parsed = JSON.parse(text); } catch { parsed = text; }
  return { status: response.status, body: parsed };
}
const record = [];
const note = (step, value) => { record.push({ step, ...value }); console.log(`STEP ${step} ${JSON.stringify(value).slice(0, 300)}`); };

async function main() {
  await mkdir(EVIDENCE, { recursive: true });
  const env = await readDotEnv(process.env.E2E_ENV_FILE);
  const secrets = JSON.parse(await readFile(join(RUNTIME, "storage/secrets/admin_totp.json"), "utf8").catch(() => "{}"));
  const totpSecret = env.ADMIN_TOTP || Object.values(secrets)[0]?.secret || Object.values(secrets)[0];

  const login = await api(null, "POST", "/auth/login", {
    email: env.ADMIN_EMAIL, password: env.ADMIN_PASSWORD, totpCode: totp(String(env.ADMIN_TOTP_SECRET_BASE32 || totpSecret)),
  });
  if (login.status !== 200 && login.status !== 201) throw new Error(`login ${login.status} ${JSON.stringify(login.body).slice(0, 200)}`);
  const token = login.body.accessToken || login.body.token;
  note("login", { status: login.status });

  const project = await api(token, "POST", "/projects", {
    number: `CANARY-PROBE-${Date.now()}`, targetUrl: "https://example.test/isolated-canary-target",
    requiredLinks: 1, anchors: ["Isolated canary probe"],
  });
  note("project-create", { status: project.status, id: project.body?.id });
  const projectId = project.body?.id;
  if (!projectId) throw new Error(`project create failed: ${JSON.stringify(project.body).slice(0, 300)}`);

  const catalog = await api(token, "GET", `/projects/${projectId}/domain-catalog`);
  // The catalog returns { targets, sites: [{ siteId, domain, ... }] }. An earlier version guessed at other shapes,
  // found nothing, and then sent a request with no siteId at all -- which the DTO refused before any admission
  // gate, while the probe still printed PROBE_DONE and exited 0. A probe that cannot reach the gates must say so.
  const sites = catalog.body?.sites ?? [];
  const entry = Array.isArray(sites) ? sites.find((i) => i.domain === DOMAIN) : undefined;
  // The override exists so a run can be pinned deliberately, but an override that disagrees with the catalogue is
  // a stale id from an earlier database, and it produces CANDIDATE_SITE_MISMATCH on every case followed by a
  // clean exit -- the same silent pass, just operator-triggered. Cross-check it rather than trust it.
  const override = process.env.E2E_PROBE_SITE_ID;
  // Both ways it can be stale. The absent-entry case is the likelier one -- a database reset without re-seeding
  // leaves the catalogue empty while the override is still exported -- and the first version of this guard
  // skipped exactly that, accepting the stale id unchecked.
  if (override && !entry?.siteId) {
    throw new Error(`E2E_PROBE_SITE_ID=${override} was supplied but the catalogue lists no ${DOMAIN}; refusing to trust a site id nothing corroborates`);
  }
  if (override && override !== entry.siteId) {
    throw new Error(`E2E_PROBE_SITE_ID=${override} disagrees with the catalogue's ${entry.siteId} for ${DOMAIN}`);
  }
  const siteId = override || entry?.siteId;
  note("domain-catalog", { status: catalog.status, siteCount: Array.isArray(sites) ? sites.length : 0, siteId: siteId ?? null });
  if (!siteId) throw new Error(`no siteId for ${DOMAIN} in the domain catalog; the probe would not reach any admission gate`);

  // Ordering, corrected after review: assertCandidateCanaryAdmitted loads the candidate FIRST and raises
  // CANDIDATE_SITE_MISMATCH when it does not resolve to a draft bound to the posted site; the comparison against
  // the resolved route comes LAST. So a negative case with an absent candidate never reaches the resolver and
  // cannot show "which gate refuses, in what order" beyond the first one. An empty candidateId does not even get
  // that far -- the DTO refuses it. The seeded case below is the only one that exercises the route.
  const seeded = process.env.E2E_PROBE_CANDIDATE_ID;
  const cases = seeded
    ? [["seeded-candidate", { siteId, candidateId: seeded, maxCaptchaSolves: 0 }]]
    : [["absent-candidate", { siteId, candidateId: "candidate-that-does-not-exist", maxCaptchaSolves: 0 }],
       ["empty-candidate", { siteId, candidateId: "", maxCaptchaSolves: 0 }]];
  for (const [label, body] of cases) {
    const res = await api(token, "POST", `/projects/${projectId}/candidate-canary-runs`, body);
    note(`canary:${label}`, { status: res.status, message: res.body?.message ?? res.body });
  }

  await writeFile(join(EVIDENCE, "canary-probe.json"), JSON.stringify({ projectId, siteId, record }, null, 2));
  console.log("PROBE_DONE");
}
main().catch((error) => { console.error("PROBE_FAILED", error.message); process.exit(1); });
