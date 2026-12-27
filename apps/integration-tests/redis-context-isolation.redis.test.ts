/**
 * Redis context isolation through the product's real BullMQ code paths.
 *
 * Runs only under scripts/local-profile/redis_isolation.py, which creates two disposable Redis
 * containers it owns (pinned redis:8-alpine image ID, --pull=never, published on 127.0.0.1 only)
 * and passes REDIS_ISOLATION_A_URL, REDIS_ISOLATION_B_URL, REDIS_ISOLATION_EVIDENCE_DIR and the sha256
 * of the runtime inputs each observation file is bound to (REDIS_ISOLATION_INPUTS_SHA256,
 * REDIS_ISOLATION_SHARED_INPUTS_SHA256). That runner refuses any skipped test, so an unset
 * environment cannot pass as green.
 *
 * Producer side: the API's QueueService (addAdapterFactoryWorkJob, addPlacementConveyorJob) built
 * from a ConfigService holding only REDIS_URL. Consumer side: the worker's real queue workers
 * (createAdapterFactoryQueueWorker, createPlacementConveyorQueueWorker) built from the worker's real
 * loadConfig(). Their processors call the worker callback API over HTTP; each context gets its own
 * loopback recorder standing in for that API, so a consumed job is observed as the HTTP call the
 * consuming worker made, carrying that worker's own callback token.
 *
 * The third block is a characterization of the current product: two contexts on ONE instance with
 * different /db numbers share queues, because every product parser drops the URL path and BullMQ
 * uses fixed queue names. The local profile validator refuses such a profile
 * (REDIS_DB_INDEX_NOT_ISOLATION); this block proves the refusal is necessary.
 */
import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Worker } from "bullmq";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ConfigService } from "../api/node_modules/@nestjs/config";
import { QueueService } from "../api/src/common/queue.service";
import { ScalingService } from "../api/src/common/scaling.service";
import { loadConfig, type WorkerConfig } from "../worker/src/config";
import { createAdapterFactoryQueueWorker } from "../worker/src/adapter-factory-queue-worker";
import { createPlacementConveyorQueueWorker } from "../worker/src/placement-conveyor-queue-worker";

const urlA = process.env.REDIS_ISOLATION_A_URL?.trim() || undefined;
const urlB = process.env.REDIS_ISOLATION_B_URL?.trim() || undefined;
const evidenceDir = process.env.REDIS_ISOLATION_EVIDENCE_DIR?.trim() || undefined;
const separateInputsSha256 = process.env.REDIS_ISOLATION_INPUTS_SHA256?.trim() || undefined;
const sharedInputsSha256 = process.env.REDIS_ISOLATION_SHARED_INPUTS_SHA256?.trim() || undefined;
const enabled = Boolean(urlA && urlB && evidenceDir && separateInputsSha256 && sharedInputsSha256);
const WAIT_MS = 20_000;

function loopbackEndpoint(url: string) {
  const parsed = new URL(url);
  if (parsed.protocol !== "redis:" || parsed.hostname !== "127.0.0.1" || !parsed.port || parsed.pathname !== ""
    || parsed.search || parsed.username || parsed.password) {
    throw new Error("REDIS_ISOLATION_URL_MUST_BE_PLAIN_LOOPBACK");
  }
  return parsed.port;
}

type Call = { path: string; tokenMatches: boolean };

class CallbackRecorder {
  readonly calls: Call[] = [];
  private server!: Server;
  baseUrl = "";
  constructor(private readonly token: string) {}

  async start() {
    this.server = createServer((request: IncomingMessage, response) => {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        const path = request.url ?? "";
        this.calls.push({ path, tokenMatches: request.headers["x-worker-token"] === this.token });
        const conveyor = /^\/api\/worker\/placement-conveyors\/([^/]+)\/process-next$/u.exec(path);
        const batch = /^\/api\/worker\/adapter-factory\/http-batches\/([^/]+)\/process$/u.exec(path);
        response.setHeader("content-type", "application/json");
        if (request.method === "POST" && conveyor) {
          const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { attemptId: string };
          response.end(JSON.stringify({ conveyorId: conveyor[1], attemptId: body.attemptId, state: "IDLE", outcome: null, blockerCode: null }));
        } else if (request.method === "POST" && batch) {
          response.end(JSON.stringify({ id: batch[1], status: "COMPLETED" }));
        } else {
          response.statusCode = 404;
          response.end("{}");
        }
      });
    });
    await new Promise<void>((resolve) => this.server.listen(0, "127.0.0.1", resolve));
    const address = this.server.address();
    if (!address || typeof address === "string") throw new Error("recorder address");
    this.baseUrl = `http://127.0.0.1:${address.port}/api`;
  }

  paths() {
    return this.calls.map((call) => call.path).sort();
  }

  async close() {
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }
}

function withEnv<T>(values: Record<string, string>, read: () => T): T {
  const previous = Object.fromEntries(Object.keys(values).map((key) => [key, process.env[key]]));
  Object.assign(process.env, values);
  try {
    return read();
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

class Context {
  readonly token = randomBytes(32).toString("base64url");
  readonly recorder = new CallbackRecorder(this.token);
  queues!: QueueService;
  workerConfig!: WorkerConfig;
  readonly workers: Worker[] = [];
  readonly workerErrors: string[] = [];

  constructor(readonly name: string, readonly redisUrl: string) {}

  async start() {
    await this.recorder.start();
    // The API reads REDIS_URL through ConfigService exactly as in production.
    this.queues = new QueueService(new ConfigService({ REDIS_URL: this.redisUrl }), new ScalingService(new ConfigService({})));
    this.workerConfig = withEnv({
      REDIS_URL: this.redisUrl,
      API_BASE_URL: this.recorder.baseUrl,
      WORKER_CALLBACK_TOKEN: this.token,
      WORKER_CONCURRENCY: "1",
    }, loadConfig);
    expect(this.workerConfig.redisUrl).toBe(this.redisUrl);
    expect(this.workerConfig.browserExecutionEnabled).toBe(false);
  }

  async startWorkers() {
    for (const worker of [createAdapterFactoryQueueWorker(this.workerConfig), createPlacementConveyorQueueWorker(this.workerConfig)]) {
      worker.on("error", (error) => this.workerErrors.push(error.message));
      worker.on("failed", (_job, error) => this.workerErrors.push(error.message));
      await worker.waitUntilReady();
      this.workers.push(worker);
    }
  }

  async enqueue(tag: string) {
    const id = `${this.name}-${tag}-${randomBytes(6).toString("hex")}`;
    await this.queues.addAdapterFactoryWorkJob(id);
    await this.queues.addPlacementConveyorJob(`conveyor-${id}`, `attempt-${id}`);
    return {
      id,
      paths: [
        `/api/worker/adapter-factory/http-batches/${id}/process`,
        `/api/worker/placement-conveyors/conveyor-${id}/process-next`,
      ].sort(),
    };
  }

  async jobStates(id: string) {
    const conveyor = await this.queues.placementConveyorQueue.getJob(`placement-conveyor-attempt-${id}`);
    return {
      adapter: await this.queues.adapterFactoryWorkJobState(id),
      conveyor: conveyor ? await conveyor.getState() : null,
    };
  }

  async identity() {
    // Independent of earlier tests: a context whose workers were never started (for example
    // because a previous assertion failed) starts them here, so the run_id comparison always runs.
    if (this.workers.length === 0) await this.startWorkers();
    const observe = async (client: Awaited<QueueService["adapterFactoryWorkQueue"]["client"]>) => {
      const server = await client.info("server");
      const runId = /^run_id:([0-9a-f]{40})\r?$/mu.exec(server)?.[1] ?? null;
      const info = String(await client.call("CLIENT", "INFO"));
      const db = /(?:^| )db=(\d+)(?: |$)/u.exec(info)?.[1];
      return { runId, clientDb: db === undefined ? null : Number(db) };
    };
    return {
      name: this.name,
      apiUrl: this.redisUrl,
      workerUrl: this.workerConfig.redisUrl,
      api: await observe(await this.queues.adapterFactoryWorkQueue.client),
      worker: await observe(await this.workers[0]!.client),
    };
  }

  async close() {
    await Promise.all(this.workers.map((worker) => worker.close()));
    await this.queues?.onModuleDestroy();
    await this.recorder.close();
  }
}

async function waitForCalls(context: Context, count: number) {
  const deadline = Date.now() + WAIT_MS;
  while (context.recorder.calls.length < count) {
    if (Date.now() > deadline) throw new Error(`TIMEOUT_WAITING_FOR_${count}_CALLS_IN_${context.name}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

function writeEvidence(name: string, inputsSha256: string, contexts: unknown[]) {
  expect(inputsSha256).toMatch(/^sha256:[0-9a-f]{64}$/u);
  mkdirSync(evidenceDir!, { recursive: true, mode: 0o700 });
  const document = { kind: "veriflow-redis-runtime-observation", version: 1, inputsSha256, contexts };
  writeFileSync(join(evidenceDir!, name), `${JSON.stringify(document, null, 2)}\n`, { mode: 0o600 });
}

describe.skipIf(!enabled)("two contexts on two Redis instances", () => {
  const contexts: Context[] = [];
  let a: Context;
  let b: Context;

  beforeAll(async () => {
    expect(process.env.REDIS_URL).toBeUndefined();
    expect(loopbackEndpoint(urlA!)).not.toBe(loopbackEndpoint(urlB!));
    a = new Context("a", urlA!);
    b = new Context("b", urlB!);
    contexts.push(a, b);
    await a.start();
    await b.start();
  });

  afterAll(async () => {
    await Promise.all(contexts.map((context) => context.close()));
  });

  it("an idle worker of context B never consumes context A's jobs; A's own worker does", async () => {
    await b.startWorkers();
    // A's jobs are enqueued first. Each queue is FIFO and B's workers run with concurrency 1, so on
    // a shared instance B would consume A's jobs before its own; seeing only B's own calls after
    // both of B's jobs completed is therefore a positive observation, not a timing guess.
    const jobA = await a.enqueue("first");
    const jobB = await b.enqueue("second");
    await waitForCalls(b, 2);
    expect(b.recorder.paths()).toEqual(jobB.paths);
    expect(b.recorder.calls.every((call) => call.tokenMatches)).toBe(true);
    expect(a.recorder.calls).toEqual([]);
    expect(await a.jobStates(jobA.id)).toEqual({ adapter: "waiting", conveyor: "waiting" });

    await a.startWorkers();
    await waitForCalls(a, 2);
    expect(a.recorder.paths()).toEqual(jobA.paths);
    expect(a.recorder.calls.every((call) => call.tokenMatches)).toBe(true);
    expect(b.recorder.paths()).toEqual(jobB.paths);
    expect(a.workerErrors).toEqual([]);
    expect(b.workerErrors).toEqual([]);
    for (const context of [a, b]) {
      for (const queue of [context.queues.adapterFactoryWorkQueue, context.queues.placementConveyorQueue]) {
        const { waiting, active, delayed, failed } = await queue.getJobCounts("waiting", "active", "delayed", "failed");
        expect({ waiting, active, delayed, failed }).toEqual({ waiting: 0, active: 0, delayed: 0, failed: 0 });
      }
    }
  });

  it("API and worker of one context read back one instance; the two contexts read back different ones", async () => {
    const observed = [await a.identity(), await b.identity()];
    writeEvidence("separate-instances.json", separateInputsSha256!, observed);
    const [ia, ib] = observed;
    for (const item of observed) {
      expect(item.api.runId).toMatch(/^[0-9a-f]{40}$/u);
      expect(item.worker.runId).toBe(item.api.runId);
    }
    expect(ia!.api.runId).not.toBe(ib!.api.runId);
  });
});

describe.skipIf(!enabled)("[characterization] two contexts on ONE instance with different /db numbers", () => {
  const contexts: Context[] = [];
  let x: Context;
  let y: Context;

  beforeAll(async () => {
    x = new Context("x", `${urlA!}/1`);
    y = new Context("y", `${urlA!}/2`);
    contexts.push(x, y);
    await x.start();
    await y.start();
  });

  afterAll(async () => {
    await Promise.all(contexts.map((context) => context.close()));
  });

  it("share queues: context Y's worker consumes context X's jobs and both connect to db 0", async () => {
    await y.startWorkers();
    const jobX = await x.enqueue("crossing");
    await waitForCalls(y, 2);
    // Y's worker made the callback for X's jobs, with Y's token, to Y's API.
    expect(y.recorder.paths()).toEqual(jobX.paths);
    expect(y.recorder.calls.every((call) => call.tokenMatches)).toBe(true);
    expect(x.recorder.calls).toEqual([]);

    // X's own workers connect only now, so that their identity can be read back as well.
    await x.startWorkers();
    const observed = [await x.identity(), await y.identity()];
    writeEvidence("same-instance-db-index.json", sharedInputsSha256!, observed);
    for (const item of observed) {
      expect(item.api.clientDb).toBe(0);
      expect(item.worker.clientDb).toBe(0);
    }
    expect(observed[0]!.api.runId).toBe(observed[1]!.worker.runId);

    // Nothing was ever written to the db numbers the URLs named.
    const client = await x.queues.adapterFactoryWorkQueue.client;
    for (const db of [1, 2]) {
      const probe = client.duplicate({ db });
      try {
        expect(await probe.keys("bull:*")).toEqual([]);
      } finally {
        probe.disconnect();
      }
    }
    expect((await client.keys("bull:adapter-factory-work:*")).length).toBeGreaterThan(0);
  });
});
