/**
 * Premise guard for scripts/local-profile/local_profile.py.
 *
 * The local profile validator refuses Redis URLs carrying a db path, rediss/TLS, a query, a fragment
 * or userinfo, and refuses two contexts on one host:port even with different db numbers. The reason
 * is that the product's runtime parsers drop those components and its BullMQ queues use fixed names
 * with no prefix. This file pins that premise: the exported worker parser by behaviour, and every
 * runtime REDIS_URL consumer by an exact inventory. When a parser starts honouring (or rejecting) a
 * component, or a new consumer or queue prefix appears, this fails and the validator rules and
 * scripts/local-profile/README.md must be revisited in the same change.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parseRedisUrl } from "../worker/src/config";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));

function sourceFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return entry.name === "node_modules" || entry.name === "dist" ? [] : sourceFiles(path);
    return /\.tsx?$/u.test(entry.name) && !/\.test\.tsx?$/u.test(entry.name) ? [path] : [];
  });
}

const runtimeFiles = ["apps/api/src", "apps/worker/src", "packages/shared/src"].flatMap((dir) => sourceFiles(join(ROOT, dir)));
const read = (path: string) => readFileSync(path, "utf8");
const rel = (path: string) => relative(ROOT, path);

// Files that turn a REDIS_URL string into ioredis/BullMQ connection options.
const PARSE_SITES = [
  "apps/api/src/common/queue.service.ts",
  "apps/api/src/discovery/discovery-queue.service.ts",
  "apps/api/src/platform/platform-canary.service.ts",
  "apps/worker/src/config.ts",
];
// Files that only pass the worker's parseRedisUrl(config.redisUrl) result to a BullMQ Worker.
const WORKER_CONSUMERS = [
  "apps/worker/src/adapter-factory-queue-worker.ts",
  "apps/worker/src/placement-conveyor-queue-worker.ts",
  "apps/worker/src/placement-fulfillment-queue-worker.ts",
  "apps/worker/src/scenarios/sprint500-batch-queue-worker.ts",
];
// Reads REDIS_URL for a readiness host check only; builds no connection.
const HOST_ONLY_READERS = ["apps/api/src/readiness/site-centric-e2e-readiness.ts"];

describe("[premise guard] product Redis URL handling assumed by the local profile validator", () => {
  it("the worker parser keeps only host, port and raw userinfo; it drops db, TLS scheme and query", () => {
    expect(parseRedisUrl("redis://redis-a:6390/3")).toEqual({ host: "redis-a", port: 6390, username: undefined, password: undefined });
    expect(parseRedisUrl("rediss://u%40x:p%3Aw@redis-a:6380/2?family=6")).toEqual({
      host: "redis-a",
      port: 6380,
      username: "u%40x",
      password: "p%3Aw",
    });
    expect(parseRedisUrl("redis://redis-a")).toEqual({ host: "redis-a", port: 6379, username: undefined, password: undefined });
  });

  it("every runtime REDIS_URL consumer is inventoried", () => {
    const consumers = runtimeFiles.filter((path) => /REDIS_URL|redisUrl/u.test(read(path))).map(rel).sort();
    expect(consumers).toEqual([...PARSE_SITES, ...WORKER_CONSUMERS, ...HOST_ONLY_READERS].sort());
    for (const path of WORKER_CONSUMERS) {
      expect(read(join(ROOT, path))).toMatch(/connection: parseRedisUrl\(config\.redisUrl\)/u);
    }
  });

  it("each parse site builds options from host, port and userinfo only (no db, tls or path)", () => {
    for (const path of PARSE_SITES) {
      const objects = read(join(ROOT, path)).match(/\{\s*host:\s*url\.hostname[^}]*\}/gu) ?? [];
      expect(objects.length, path).toBe(1);
      const keys = [...objects[0]!.matchAll(/(\w+):/gu)].map((match) => match[1]).sort();
      expect(keys.filter((key) => !["maxRetriesPerRequest"].includes(key)), path).toEqual(["host", "password", "port", "username"]);
    }
  });

  it("no BullMQ queue or worker sets a key prefix, so queue keys are fixed per instance", () => {
    const sites = runtimeFiles.filter((path) => /new (?:Queue|Worker|QueueEvents|FlowProducer)\s*[<(]/u.test(read(path)));
    expect(sites.length).toBeGreaterThan(0);
    for (const path of sites) expect(read(path), rel(path)).not.toMatch(/\bprefix\s*:/u);
  });
});
