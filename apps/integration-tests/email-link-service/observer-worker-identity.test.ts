/**
 * W1c: the worker observer (infra/test/email-link-service/observe-worker.cjs) must tell a changed worker from the
 * worker's own children in the instant between fork and exec. Such a child carries the worker's exe, cmdline and cwd
 * (seen on a real kernel below), so the earlier rule "exactly one process has the worker's signature" failed a real
 * full-service run (elk90459808, ELK_OBSERVER_WORKER_CHANGED with an unchanged worker) whenever a sample landed in
 * Playwright's browser spawn. A restart, a missing worker or a second worker that is not such a child must still fail.
 * W1-fix: the pre-exec allowance is bounded in time (preExecWindow): a child that keeps the worker's signature for longer
 * than the window is a second worker (a persistent fork clone was accepted in every sample for 3.8 s before).
 * Host only: no Docker, no database, no network.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

type Row = { pid: number; ppid: number; birthTicks: string; argv: string[]; status: string; exe: string | null; cwd: string | null };
const observer = createRequire(__filename)(resolve(__dirname, "../../../infra/test/email-link-service/observe-worker.cjs")) as {
  processes(): Row[];
  isWorker(row: Row): boolean;
  workerUnchanged(all: Row[], ready: { pid: number; birthTicks: string }, matches?: (row: Row) => boolean): { ok: boolean; worker: Row | null; preExecChildren: number; children: Row[] };
  preExecWindow(windowMs?: number): (children: Row[], now?: number) => { ok: boolean; overdue: number };
  PRE_EXEC_WINDOW_MS: number;
};

const row = (pid: number, ppid: number, birthTicks = `${pid}00`, argv = ["node", "dist/main.js"], cwd = "/app/apps/worker"): Row =>
  ({ pid, ppid, birthTicks, argv, status: "Uid:\t1001\t1001\t1001\t1001\n", exe: "/usr/local/bin/node", cwd });
const ready = { pid: 40, birthTicks: "4000" };
const worker = row(40, 1);

describe("observer worker identity", () => {
  it("accepts the recorded worker alone, and with its own pre-exec children", () => {
    expect(observer.workerUnchanged([row(1, 0, "1", ["init"], "/"), worker], ready)).toMatchObject({ ok: true, preExecChildren: 0 });
    expect(observer.workerUnchanged([worker, row(77, 40), row(78, 40)], ready)).toMatchObject({ ok: true, preExecChildren: 2 });
  });

  it("fails on a restart, a missing worker, a pid reused with other birth ticks, or a second worker that is not its child", () => {
    expect(observer.workerUnchanged([row(41, 1)], ready).ok).toBe(false);
    expect(observer.workerUnchanged([], ready).ok).toBe(false);
    expect(observer.workerUnchanged([row(40, 1, "9999")], ready).ok).toBe(false);
    expect(observer.workerUnchanged([worker, row(41, 1)], ready).ok).toBe(false);
    expect(observer.workerUnchanged([worker, row(41, 77), row(77, 40)], ready).ok).toBe(false);
    expect(observer.workerUnchanged([worker, row(40, 1)], ready).ok).toBe(false);
  });

  it("bounds the pre-exec window: a child may keep the worker's signature for at most the window, per pid and birth ticks", () => {
    expect(observer.PRE_EXEC_WINDOW_MS).toBe(500);
    const sample = observer.preExecWindow();
    const child = row(77, 40);
    expect(sample([child], 1_000).ok).toBe(true);
    expect(sample([child], 1_400).ok).toBe(true);
    expect(sample([child], 1_500).ok).toBe(true);
    // Still carrying the signature after the window: a persistent clone, not a fork-exec moment.
    expect(sample([child], 1_501)).toEqual({ ok: false, overdue: 1 });
    // A child that exec'd (left the signature) is forgotten; a new child (other pid, or the pid reused with other birth
    // ticks) starts its own window.
    const fresh = observer.preExecWindow();
    expect(fresh([child], 0).ok).toBe(true);
    expect(fresh([], 100).ok).toBe(true);
    expect(fresh([child], 900).ok).toBe(true);
    expect(fresh([row(77, 40, "7701")], 1_000).ok).toBe(true);
    expect(fresh([row(77, 40, "7701"), row(78, 40)], 1_450).ok).toBe(true);
    expect(fresh([row(77, 40, "7701"), row(78, 40)], 1_600)).toEqual({ ok: false, overdue: 1 });
    // The single-sample rule hands its accepted children to the window.
    expect(observer.workerUnchanged([worker, child], ready).children.map((p) => p.pid)).toEqual([77]);
  });

  it("matches only the worker's signature (cwd /app/apps/worker and dist/main.js)", () => {
    expect(observer.isWorker(worker)).toBe(true);
    expect(observer.isWorker(row(5, 40, "5", ["node", "dist/main.js"], "/app/apps/api"))).toBe(false);
    expect(observer.isWorker(row(6, 40, "6", ["/opt/chrome-headless-shell", "--type=renderer"]))).toBe(false);
  });

  describe("on the real kernel", () => {
    let dir = "";
    let parent: ChildProcess | undefined;
    let clone: ChildProcess | undefined;
    afterAll(async () => {
      parent?.kill("SIGKILL");
      // The clone test's process group: the parent and its fork.
      if (clone?.pid) try { process.kill(-clone.pid, "SIGKILL"); } catch { /* already gone */ }
      if (dir) await rm(dir, { recursive: true, force: true });
    });

    it("a spawning process's pre-exec children carry its signature and are its children; the identity rule holds in every sample", async () => {
      dir = await mkdtemp(join(tmpdir(), "elk-observer-identity-"));
      const script = join(dir, "spawning-worker.cjs");
      await writeFile(script, [
        "const { spawn } = require('node:child_process');",
        "const loop = () => { const c = spawn('/bin/true', [], { stdio: 'ignore' }); c.on('exit', loop); };",
        "for (let i = 0; i < 4; i += 1) loop();",
        "setTimeout(() => process.exit(0), 60000);",
      ].join("\n"));
      parent = spawn(process.execPath, [script], { cwd: dir, stdio: "ignore" });
      const signature = (p: Row) => p.cwd === dir && p.argv.includes(script);
      let recorded: Row | undefined;
      const window = observer.preExecWindow();
      const deadline = Date.now() + 5000;
      let samples = 0;
      let wholeMatchRuleFailures = 0;
      let children = 0;
      while (Date.now() < deadline) {
        const all = observer.processes();
        recorded ??= all.find((p) => p.pid === parent?.pid);
        if (recorded) {
          samples += 1;
          const identity = observer.workerUnchanged(all, recorded, signature);
          expect(identity.ok).toBe(true);
          expect(window(identity.children).ok).toBe(true);
          const extra = all.filter(signature).filter((p) => p.pid !== recorded?.pid);
          for (const p of extra) expect([p.ppid, p.cwd, p.argv]).toEqual([recorded.pid, recorded.cwd, recorded.argv]);
          if (extra.length) wholeMatchRuleFailures += 1;
          children += identity.preExecChildren;
        }
        await new Promise((done) => setTimeout(done, 10));
      }
      expect(samples).toBeGreaterThan(50);
      // How often the earlier whole-match rule would have failed here (reported, not asserted: it is timing-dependent).
      console.info(JSON.stringify({ samples, wholeMatchRuleFailures, preExecChildrenSeen: children }));
    }, 20000);

    it("a persistent fork clone of the worker (same cwd and script) fails the window within about a second", async () => {
      const script = join(dir || (dir = await mkdtemp(join(tmpdir(), "elk-observer-identity-"))), "cloning-worker.cjs");
      await writeFile(script, [
        "const { fork } = require('node:child_process');",
        "if (!process.env.ELK_CLONE) fork(__filename, [], { env: { ...process.env, ELK_CLONE: '1' }, stdio: 'ignore' });",
        "setTimeout(() => process.exit(0), 8000);",
      ].join("\n"));
      clone = spawn(process.execPath, [script], { cwd: dir, stdio: "ignore", detached: true });
      const signature = (p: Row) => p.cwd === dir && p.argv.includes(script);
      const window = observer.preExecWindow();
      let recorded: Row | undefined;
      let singleSampleOk = 0;
      let failedAfterMs: number | null = null;
      const started = Date.now();
      while (Date.now() - started < 4000 && failedAfterMs === null) {
        const all = observer.processes();
        recorded ??= all.find((p) => p.pid === clone?.pid);
        if (recorded) {
          const identity = observer.workerUnchanged(all, recorded, signature);
          // Each single sample still accepts the clone as the worker's child (that is why the window exists) ...
          if (identity.ok && identity.preExecChildren === 1) singleSampleOk += 1;
          // ... the window does not, once the clone has kept the signature past it.
          if (!window(identity.children).ok) failedAfterMs = Date.now() - started;
        }
        await new Promise((done) => setTimeout(done, 25));
      }
      expect(singleSampleOk).toBeGreaterThan(0);
      expect(failedAfterMs).not.toBeNull();
      expect(failedAfterMs as number).toBeLessThan(2500);
    }, 20000);
  });
});
