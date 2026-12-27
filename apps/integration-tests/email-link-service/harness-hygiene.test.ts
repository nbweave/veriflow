/**
 * W1 final fix (harness hygiene) for the full-service email-link harness (infra/test/email-link-service):
 *
 *  - P9  the driver's evidence allowlist (evidence-policy.cjs safeFields) lets no path-embedded link token, no OTP and no
 *        URL into evidence; "...Url" keys are reduced to their origin.
 *  - C8b the work-kind check is exact for both scenarios, validated against the recorded W1b service runs.
 *  - P8  scan-evidence.py scans every staged evidence file (driver-role task output with debug stacks and observer output
 *        included) for the run's generated secrets, and withholds any file with a hit.
 *  - P1b run-scenario.sh tears down its own namespace and deletes its run dir when interrupted (INT/TERM) or when it
 *        exits early, and records what it observed.
 *
 * Host only: no Docker daemon, no database, no network. The interrupt tests run the real run-scenario.sh from a throwaway
 * git repo with a fake `docker` first on PATH that records every call and hangs in the first compose step.
 * Every secret here is a synthetic canary generated at runtime.
 */
import { spawn, spawnSync } from "node:child_process";
import { randomBytes, createHash } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

const HARNESS = resolve(__dirname, "../../../infra/test/email-link-service");
const policy = createRequire(__filename)(join(HARNESS, "evidence-policy.cjs")) as {
  safeFields(value: unknown): Record<string, unknown> | undefined;
  EXPECTED_WORK_KINDS: Record<string, readonly string[]>;
  workKindsExact(scenario: string, kinds: unknown): boolean;
};
const canary = (n = 40) => randomBytes(64).toString("base64").replace(/[^A-Za-z0-9]/g, "").slice(0, n);
const scratch: string[] = [];
const tempDir = (prefix: string) => { const dir = mkdtempSync(join(tmpdir(), prefix)); scratch.push(dir); return dir; };
afterAll(() => { for (const dir of scratch) rmSync(dir, { recursive: true, force: true }); });

describe("P9: the driver's evidence allowlist", () => {
  it("keeps a path-embedded link token out of evidence and keeps only the origin of a ...Url key", () => {
    const token = canary();
    const out = policy.safeFields({ kind: "PLACEMENT_COMPLETED", publicUrl: `https://fixture.example.test/verify/${token}`,
      verificationUrl: `https://fixture.example.test/v/${token}/confirm`, nextUrl: null, evilUrl: `https://u:${token}@fixture.example.test/` });
    expect(JSON.stringify(out)).not.toContain(token);
    expect(out).toEqual({ kind: "PLACEMENT_COMPLETED", publicUrlOrigin: "https://fixture.example.test",
      verificationUrlOrigin: "https://fixture.example.test", nextUrlOrigin: null });
  });

  it("drops an OTP under the key code, a ...Code key, an OTP-shaped value under any key and a URL under a neutral key", () => {
    const token = canary();
    const out = policy.safeFields({ code: "483920", verificationCode: "A7K9Q2", blockerCode: "x", otp: "123456", pin: "1234",
      routeReason: "483920", generation: 483920, artifactRef: `https://fixture.example.test/verify/${token}`,
      context: { code: "483920", note: "ok", digits: "00412345" }, diagnosticRef: "email-verification-mail:ambiguous" });
    expect(out).toEqual({ context: { note: "ok" }, diagnosticRef: "email-verification-mail:ambiguous" });
    expect(JSON.stringify(out)).not.toMatch(/483920|A7K9Q2|123456|1234|00412345/);
    expect(JSON.stringify(out)).not.toContain(token);
  });

  it("still keeps every field shape the recorded settlement facts carry", () => {
    const fact = { kind: "PLACEMENT_COMPLETED", accountRoute: "FRESH_REGISTRATION", authStateRef: "fulfillment_auth_6145f3ecf23acd1035d1c562c94b3940491c12ab",
      credentialRef: "cmw07qnm00016ul01t0fx6wwo", diagnosticRef: "email_verification:navigation_refused", disposition: "TRANSIENT", next: "RETRY_LATER",
      freshContextGeneration: 1, mailboxLeaseRef: null, registrationPrefillReady: true, verificationRequired: true, existingCredentialRef: null,
      publicUrl: "https://fixture.example.test/u/al91fd9d50087b71bc" };
    const out = policy.safeFields(fact)!;
    const { publicUrl: _dropped, ...rest } = fact;
    expect(out).toEqual({ ...rest, publicUrlOrigin: "https://fixture.example.test" });
  });

  it("is the allowlist the driver uses (no private copy left in run-email-link.cjs)", () => {
    const driver = readFileSync(join(HARNESS, "run-email-link.cjs"), "utf8");
    expect(driver).toContain("require('./evidence-policy.cjs')");
    expect(driver).not.toMatch(/function safeFields|Code\$\|\^code\$\|Url\$/);
  });
});

describe("C8b: the work-kind check is exact", () => {
  const summary = JSON.parse(readFileSync(join(HARNESS, "evidence/W1b-summary.json"), "utf8")) as { runs: Record<string, { scenario: string; workKinds?: string[] }> };
  const recorded = Object.entries(summary.runs).filter(([, run]) => Array.isArray(run.workKinds));

  it("accepts the work kinds of every recorded W1b service run, nomail and email-link", () => {
    expect(recorded.map(([, run]) => run.scenario).sort()).toEqual(["email-link", "email-link", "nomail", "nomail"]);
    for (const [name, run] of recorded) expect(policy.workKindsExact(run.scenario, run.workKinds), name).toBe(true);
    expect(policy.EXPECTED_WORK_KINDS.nomail).toEqual(["OBSERVE_CURRENT_STATE", "REGISTER", "CLEAN_LOGIN", "PLACE", "VERIFY_PUBLIC"]);
  });

  it("refuses an extra, missing, duplicated or reordered work in a nomail run", () => {
    const base = [...policy.EXPECTED_WORK_KINDS.nomail];
    const cases: Array<[string, string[]]> = [
      ["a second clean login", ["OBSERVE_CURRENT_STATE", "REGISTER", "CLEAN_LOGIN", "CLEAN_LOGIN", "PLACE", "VERIFY_PUBLIC"]],
      ["a reconciliation", [...base.slice(0, 3), "RECONCILE", ...base.slice(3)]],
      ["a VERIFY_EMAIL", ["OBSERVE_CURRENT_STATE", "REGISTER", "VERIFY_EMAIL", "CLEAN_LOGIN", "PLACE", "VERIFY_PUBLIC"]],
      ["no observation", base.slice(1)],
      ["no clean login", base.filter((k) => k !== "CLEAN_LOGIN")],
      ["a trailing extra work", [...base, "VERIFY_PUBLIC"]],
      ["placement before login", ["OBSERVE_CURRENT_STATE", "REGISTER", "PLACE", "CLEAN_LOGIN", "VERIFY_PUBLIC"]],
    ];
    for (const [label, kinds] of cases) expect(policy.workKindsExact("nomail", kinds), label).toBe(false);
    expect(policy.workKindsExact("unknown", base)).toBe(false);
    expect(policy.workKindsExact("nomail", null)).toBe(false);
  });

  it("is the check the driver applies to both scenarios (the lenient includes() form is gone)", () => {
    const driver = readFileSync(join(HARNESS, "run-email-link.cjs"), "utf8");
    expect(driver).toMatch(/need\(policy\.workKindsExact\(c\.scenario, kinds\), email \? 'ELK_WORK_KINDS_EMAIL' : 'ELK_WORK_KINDS_NOMAIL'\)/);
    expect(driver).not.toContain("expectedKinds.every(k => kinds.includes(k))");
  });
});

/** A synthetic run dir holding generated canary secrets the way run-scenario.sh lays them out. */
function fakeRun() {
  const root = tempDir("elk-scan-");
  const run = join(root, "run"), staged = join(run, "evidence-staged"), evidence = join(root, "evidence");
  for (const dir of ["private", "fixture-private", "env", "logs", "fixture-data", "mail-private", "evidence-staged"]) mkdirSync(join(run, dir), { recursive: true });
  mkdirSync(evidence);
  const s = { pg: canary(32), jwt: canary(48), callback: canary(40), operator: canary(40), session: canary(40), mailbox: canary(40),
    link: canary(43), fixtureSession: canary(32), key: canary(64) };
  writeFileSync(join(run, "private/operator-password"), s.operator);
  writeFileSync(join(run, "private/mailbox-password"), s.mailbox);
  writeFileSync(join(run, "fixture-private/fixture-session-secret"), s.session);
  writeFileSync(join(run, "env/postgres.env"), `POSTGRES_DB=elk_0a1b2c3d\nPOSTGRES_USER=elk_0a1b2c3d\nPOSTGRES_PASSWORD=${s.pg}\n`);
  writeFileSync(join(run, "env/api.env"), `DATABASE_URL=postgresql://elk_0a1b2c3d:${s.pg}@postgres:5432/elk_0a1b2c3d?schema=public\nJWT_SECRET=${s.jwt}\nWORKER_CALLBACK_TOKEN=${s.callback}\n`);
  writeFileSync(join(run, "env/worker.env"), `WORKER_CALLBACK_TOKEN=${s.callback}\n`);
  writeFileSync(join(run, "fixture-data/fixture.json"), JSON.stringify({ schemaVersion: 1, users: [], posts: [],
    sessions: [{ id: s.fixtureSession, userId: "u1" }], verifications: [{ kind: "link", token: s.link, userId: "u1", consumedAt: null }] }));
  writeFileSync(join(run, "fixture-data/oracle.json"), JSON.stringify({ posts: { register: 1 } }));
  const pemHeader = ["-----BEGIN ", "PRIVATE KEY-----"].join("");
  const pemFooter = ["-----END ", "PRIVATE KEY-----"].join("");
  writeFileSync(join(run, "mail-private/tls.key"), `${pemHeader}\n${s.key}\n${pemFooter}\n`);
  writeFileSync(join(run, "logs/api.log"), "api started\n");
  writeFileSync(join(run, "down.log"), "Container elk0a1b2c3d-api-1 Removed\n");
  return { run, staged, evidence, s };
}
const scan = (run: string, staged: string, evidence: string) =>
  spawnSync("python3", ["-I", join(HARNESS, "scan-evidence.py"), run, staged, evidence], { encoding: "utf8", timeout: 30_000 });

describe("P8: evidence and driver/observer output are scanned before anything is published", () => {
  it("withholds every staged file carrying a generated secret (bare PG password, URL, link token, debug stack) and publishes the rest", () => {
    const { run, staged, evidence, s } = fakeRun();
    writeFileSync(join(staged, "result.json"), JSON.stringify({ event: "elk-email-link-journey-verified", EMAIL_VERIFIED: "CONFIRMED_BY_LINK" }));
    writeFileSync(join(staged, "failure-codes.txt"), "");
    writeFileSync(join(staged, "durable-summary.json"), JSON.stringify({ httpFailure: { message: `password ${s.pg} rejected` } }));
    writeFileSync(join(staged, "task-output.log"), `ELK_FAILED_STOP_RETAIN_EVIDENCE ELK_UNEXPECTED:PrismaClientInitializationError\n` +
      `PrismaClientInitializationError: Can't reach database server at postgresql://elk_0a1b2c3d:${s.pg}@postgres:5432\n    at main (/harness/run-email-link.cjs:51:3)\n`);
    writeFileSync(join(staged, "observer.log"), `{"event":"x","seen":"/verify/${s.link}"}\n`);
    writeFileSync(join(staged, "mail-oracle.json"), JSON.stringify({ jwt: s.jwt }));
    writeFileSync(join(staged, "worker-proof.json"), JSON.stringify({ k: s.key }));
    writeFileSync(join(staged, "fixture-oracle.json"), JSON.stringify({ sid: s.fixtureSession, cb: s.callback, op: s.operator, mb: s.mailbox, ss: s.session }));
    writeFileSync(join(staged, "steps.tsv"), "driver\t1\t3\n?token=abcdefghijkl\n");
    const proc = scan(run, staged, evidence);
    expect(proc.status, proc.stderr).toBe(1);
    expect(readdirSync(evidence).sort()).toEqual(["failure-codes.txt", "log-scan.json", "result.json"]);
    const report = JSON.parse(readFileSync(join(evidence, "log-scan.json"), "utf8"));
    expect(report.withheld).toEqual(["durable-summary.json", "fixture-oracle.json", "mail-oracle.json", "observer.log", "steps.tsv", "task-output.log", "worker-proof.json"]);
    expect(report.published).toEqual(["failure-codes.txt", "result.json"]);
    expect(report.evidenceFiles["task-output.log"]).toEqual({ secretHits: 1, tokenPatternHits: 0, published: false });
    expect(report.evidenceFiles["durable-summary.json"].secretHits).toBe(1);
    expect(report.evidenceFiles["fixture-oracle.json"].secretHits).toBe(5);
    expect(report.evidenceFiles["steps.tsv"]).toEqual({ secretHits: 0, tokenPatternHits: 1, published: false });
    expect(report.secretKinds["env:POSTGRES_PASSWORD"]).toBe(1);
    expect(report.secretKinds["fixture:verification-token"]).toBe(1);
    expect(report.secretHitsPerLog).toEqual({ "api.log": 0 });
    expect(report.downLog).toEqual({ secretHits: 0, tokenPatternHits: 0 });
    const published = readdirSync(evidence).map((name) => readFileSync(join(evidence, name), "utf8")).join("\n");
    for (const value of Object.values(s)) expect(published).not.toContain(value);
  });

  it("publishes a clean run's staged files unchanged and exits 0; a service log hit is reported, not published", () => {
    const { run, staged, evidence, s } = fakeRun();
    writeFileSync(join(staged, "result.json"), "{\"ok\":true}\n");
    writeFileSync(join(staged, "observer.log"), "{\"event\":\"elk-worker-observed\"}\n");
    writeFileSync(join(run, "logs/worker.log"), `leaked ${s.callback}\n`);
    const proc = scan(run, staged, evidence);
    expect(proc.status, proc.stderr).toBe(0);
    expect(readdirSync(evidence).sort()).toEqual(["log-scan.json", "observer.log", "result.json"]);
    expect(readFileSync(join(evidence, "result.json"), "utf8")).toBe("{\"ok\":true}\n");
    const report = JSON.parse(readFileSync(join(evidence, "log-scan.json"), "utf8"));
    expect(report.secretHitsPerLog).toEqual({ "api.log": 0, "worker.log": 1 });
    expect(report.withheld).toEqual([]);
    expect(readFileSync(join(evidence, "log-scan.json"), "utf8")).not.toContain(s.callback);
  });

  it("refuses to publish anything on a usage error", () => {
    const { run, evidence } = fakeRun();
    expect(scan(run, join(run, "missing"), evidence).status).toBe(2);
    expect(readdirSync(evidence)).toEqual([]);
  });

  it("run-scenario.sh stages evidence privately, captures the driver-role task output, and publishes only through the scan", () => {
    const script = readFileSync(join(HARNESS, "run-scenario.sh"), "utf8");
    expect(script).toMatch(/task\(\) \{ "\$\{DC\[@\]\}" run --rm --no-deps -T "\$@" >> "\$RUN\/task-output\.log" 2>&1; \}/);
    expect(script).toContain('python3 -I "$RUN/export/infra/test/email-link-service/scan-evidence.py" "$RUN" "$STAGE" "$EVID"');
    // Nothing but the scanner, the cleanup records and the named namespace/census records writes into $EVID. The closed
    // list names each current record (namespace census before start, selected network, owned cleanup census, removal
    // receipt); any other $EVID write still fails.
    const writes = script.split("\n").filter((line) => /(>|cp .*|mkdir .*)"\$EVID\//.test(line) || /"\$EVID\/[a-z-]+\.(json|txt|log)"/.test(line));
    expect(writes.length).toBeGreaterThan(0);
    for (const line of writes) {
      const named = [...line.matchAll(/"\$EVID\/([a-z-]+\.(?:json|txt|log))"/g)].map((m) => m[1]);
      expect(named.length, line).toBeGreaterThan(0);
      for (const name of named) expect(["cleanup.json", "log-scan.json", "task-output.log", "private-logs-retained-at.txt", "namespace-before.json",
        "network-selected.json", "cleanup-census.json", "cleanup-before-removal.json"], line).toContain(name);
    }
  });
});

// ---------------------------------------------------------------- P1b: interruption

const FAKE_DOCKER = `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "$FAKE_DOCKER_LOG"
case "$1" in
  image) if [[ "$4" == '{{.Id}}' ]]; then printf '%s\\n' "$5"; else printf '%s\\n' "$FAKE_REVISION"; fi; exit 0 ;;
  network)
    if [[ "$2" == ls && -n "\${FAKE_SUBNETS_FULL:-}" && "$*" != *filter* ]]; then echo fakenet; exit 0; fi
    if [[ "$2" == inspect && -n "\${FAKE_SUBNETS_FULL:-}" ]]; then for o in $(seq 100 249); do printf '172.30.%s.0/24 ' "$o"; done; echo; fi
    exit 0 ;;
  compose)
    if [[ " $* " == *" up "* ]]; then echo $$ > "$FAKE_HANG_PID"; exec sleep 300; fi
    exit 0 ;;
esac
exit 0
`;

function fakeRepo() {
  const root = tempDir("elk-trap-");
  const repo = join(root, "repo"), bin = join(root, "bin");
  const harness = join(repo, "infra/test/email-link-service");
  mkdirSync(harness, { recursive: true });
  for (const name of readdirSync(HARNESS)) if (statSync(join(HARNESS, name)).isFile()) copyFileSync(join(HARNESS, name), join(harness, name));
  const stubs: Record<string, string> = { "infra/test/isolated-e2e/worker-entrypoint.sh": "#!/bin/sh\n", "infra/test/isolated-e2e/Caddyfile": "# stub\n",
    "infra/security/playwright-seccomp.json": "{}\n", "apps/api/prisma/migrations/0001_stub/migration.sql": "SELECT 1;\n", "apps/worker/stub": "w\n",
    "apps/fixture/stub": "f\n", "packages/shared/stub": "s\n", "pnpm-lock.yaml": "lockfileVersion: '9.0'\n" };
  for (const [path, text] of Object.entries(stubs)) { mkdirSync(join(repo, path, ".."), { recursive: true }); writeFileSync(join(repo, path), text); }
  const git = (...args: string[]) => {
    const proc = spawnSync("git", ["-C", repo, "-c", "user.name=elk-test", "-c", "user.email=elk-test@example.test", "-c", "commit.gpgsign=false", ...args], { encoding: "utf8" });
    expect(proc.status, proc.stderr).toBe(0);
    return proc.stdout.trim();
  };
  git("init", "-q"); git("add", "-A"); git("commit", "-q", "-m", "stub");
  const head = git("rev-parse", "HEAD");
  mkdirSync(bin);
  writeFileSync(join(bin, "docker"), FAKE_DOCKER); chmodSync(join(bin, "docker"), 0o755);
  const id = (tag: string) => `sha256:${createHash("sha256").update(tag).digest("hex")}`;
  // A valid synthetic image-build manifest (image-bindings.py images): the fake docker returns each requested immutable id
  // and the HEAD revision label, so the real production checks (IMAGE_MANIFEST/IMAGE_INSPECT_ID/IMAGE_REVISION) pass unchanged.
  const images = { schema: "elk-image-build/v1", synthetic: true, sourceCommit: head, browser: { headlessShellSha256: "0".repeat(64) },
    images: Object.fromEntries(["app", "worker", "fixture"].map((role) => [role, { tag: `elktest-${role}:stub`, id: id(`elktest-${role}:stub`) }])) };
  writeFileSync(join(root, "images.json"), JSON.stringify(images));
  for (const dir of ["runs", "evidence"]) mkdirSync(join(root, dir));
  return { root, repo, bin, head, log: join(root, "docker.log"), hangPid: join(root, "hang.pid") };
}

function startScenario(fx: ReturnType<typeof fakeRepo>, extraEnv: Record<string, string> = {}) {
  const child = spawn("bash", [join(fx.repo, "infra/test/email-link-service/run-scenario.sh"), "email-link", join(fx.root, "images.json"),
    join(fx.root, "runs"), join(fx.root, "evidence")], {
    env: { PATH: `${fx.bin}:${process.env.PATH}`, HOME: fx.root, LANG: "C.UTF-8", FAKE_DOCKER_LOG: fx.log, FAKE_REVISION: fx.head,
      FAKE_HANG_PID: fx.hangPid, ...extraEnv },
    stdio: ["ignore", "pipe", "pipe"] });
  let stderr = "";
  child.stdout.on("data", (d) => { stderr += d; });
  child.stderr.on("data", (d) => { stderr += d; });
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((done) => child.on("exit", (code, signal) => done({ code, signal })));
  return { child, exited, output: () => stderr };
}

async function until(predicate: () => boolean, ms: number) {
  for (const deadline = Date.now() + ms; Date.now() < deadline;) { if (predicate()) return true; await new Promise((r) => setTimeout(r, 100)); }
  return predicate();
}
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
/** The owned teardown's own receipts: an empty, complete census of exactly this namespace, and the pre-removal receipt
 * bound to those census bytes (run-scenario.sh record_cleanup_before_remove). */
function ownedCleanupProven(dir: string, ns: string) {
  const raw = readFileSync(join(dir, "cleanup-census.json"));
  expect(JSON.parse(raw.toString("utf8"))).toMatchObject({ namespace: ns, complete: true, confirmedEmpty: true, remaining: { containers: 0, networks: 0, volumes: 0 } });
  const receipt = JSON.parse(readFileSync(join(dir, "cleanup-before-removal.json"), "utf8"));
  expect(receipt).toMatchObject({ namespace: ns, censusSha256: createHash("sha256").update(raw).digest("hex"), remaining: { containers: 0, networks: 0, volumes: 0 } });
}

describe("P1b: an interrupted or early-exiting run tears down only its own namespace", () => {
  for (const [signal, status] of [["SIGTERM", 143], ["SIGINT", 130]] as const) {
    it(`${signal} during the first compose step: compose down of this namespace, children stopped, run dir deleted, cleanup recorded`, async () => {
      const fx = fakeRepo();
      const run = startScenario(fx);
      expect(await until(() => existsSync(fx.hangPid) && readFileSync(fx.hangPid, "utf8").trim() !== "", 30_000), run.output()).toBe(true);
      const hung = Number(readFileSync(fx.hangPid, "utf8").trim());
      const ns = readdirSync(join(fx.root, "runs")).filter((n) => /^elk[0-9a-f]{8}$/.test(n));
      expect(ns).toHaveLength(1);
      run.child.kill(signal);
      const exit = await Promise.race([run.exited, new Promise<null>((r) => setTimeout(() => r(null), 60_000))]);
      expect(exit, run.output()).toEqual({ code: status, signal: null });
      expect(await until(() => !alive(hung), 5_000)).toBe(true);
      const calls = readFileSync(fx.log, "utf8").split("\n").filter(Boolean);
      const compose = calls.filter((c) => c.startsWith("compose "));
      expect(compose.length).toBeGreaterThanOrEqual(2);
      for (const call of compose) expect(call.startsWith(`compose -p ${ns[0]} -f `), call).toBe(true);
      expect(compose.some((c) => / --profile task down -v --remove-orphans /.test(c))).toBe(true);
      for (const kind of ["ps -a", "network ls", "volume ls"]) {
        expect(calls).toContain(`${kind} --filter name=^/?${ns[0]}($|-) -q`);
        expect(calls).toContain(`${kind} --filter label=com.docker.compose.project=${ns[0]} -q`);
      }
      expect(readdirSync(join(fx.root, "runs"))).toEqual([]);
      const evid = readdirSync(join(fx.root, "evidence"));
      expect(evid).toEqual([`email-link-${ns[0]}`]);
      const published = readdirSync(join(fx.root, "evidence", evid[0])).sort();
      expect(published).toEqual(["cleanup-before-removal.json", "cleanup-census.json", "cleanup.json", "namespace-before.json", "network-selected.json"]);
      ownedCleanupProven(join(fx.root, "evidence", evid[0]), ns[0]);
      const cleanup = JSON.parse(readFileSync(join(fx.root, "evidence", evid[0], "cleanup.json"), "utf8"));
      expect(cleanup).toMatchObject({ namespace: ns[0], teardownPath: "trap", interrupted: signal, composeDownExit: 0,
        remaining: { containers: 0, networks: 0, volumes: 0 }, runDirRemoveExit: 0, runDirExistsAfterRemove: false, runDirSecretsDeleted: true });
    }, 120_000);
  }

  it("an early exit after the run dir exists (no free subnet) retains a secret-free run directory and records incomplete cleanup; nothing is started or torn down", async () => {
    // Current run-scenario.sh (unchanged here) removes the run dir only after a confirmed compose down and an empty owned
    // census. At the no-free-subnet exit no compose env exists yet, so it retains the run dir (no secret has been
    // generated before subnet selection) and records the cleanup as INCOMPLETE_OR_UNKNOWN. This case asserts
    // that refusal phase and its retained-directory record; removal requires a confirmed compose down.
    const fx = fakeRepo();
    const run = startScenario(fx, { FAKE_SUBNETS_FULL: "1" });
    const exit = await Promise.race([run.exited, new Promise<null>((r) => setTimeout(() => r(null), 60_000))]);
    expect(exit, run.output()).toEqual({ code: 1, signal: null });
    expect(run.output()).toContain("REFUSED: no free 172.30.x.0/24");
    const calls = readFileSync(fx.log, "utf8").split("\n").filter(Boolean);
    expect(calls.filter((c) => c.startsWith("compose "))).toEqual([]);
    const runs = readdirSync(join(fx.root, "runs"));
    expect(runs).toHaveLength(1);
    const ns = runs[0]!;
    expect(ns).toMatch(/^elk[0-9a-f]{8}$/);
    // Nothing secret exists in the retained dir: the private/env/key dirs are created only after subnet selection.
    for (const secretDir of ["private", "env", "fixture-private", "mail-private", "pki", "proof-authority"]) expect(existsSync(join(fx.root, "runs", ns, secretDir)), secretDir).toBe(false);
    const evid = readdirSync(join(fx.root, "evidence"));
    expect(evid).toEqual([`email-link-${ns}`]);
    // Reached the subnet phase: the namespace was censused before start and owned; no network selected, nothing composed.
    expect(readdirSync(join(fx.root, "evidence", evid[0]!)).sort()).toEqual(["cleanup-census.json", "cleanup.json", "namespace-before.json"]);
    const census = JSON.parse(readFileSync(join(fx.root, "evidence", evid[0]!, "cleanup-census.json"), "utf8"));
    expect(census).toMatchObject({ namespace: ns, complete: true, confirmedEmpty: true, remaining: { containers: 0, networks: 0, volumes: 0 } });
    const cleanup = JSON.parse(readFileSync(join(fx.root, "evidence", evid[0]!, "cleanup.json"), "utf8"));
    expect(cleanup).toMatchObject({ namespace: ns, teardownPath: "trap", interrupted: null, exitStatus: 1, namespaceOwned: true, composeDownExit: null,
      censusExit: 0, remaining: { containers: 0, networks: 0, volumes: 0 }, preRemovalReceiptExit: null, runDirRemoveExit: null,
      runDirExistsAfterRemove: true, runDirSecretsDeleted: false, cleanupStatus: "INCOMPLETE_OR_UNKNOWN" });
  }, 120_000);
});
