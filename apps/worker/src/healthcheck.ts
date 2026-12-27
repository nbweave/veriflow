import { readWorkerHeartbeat, validateWorkerHeartbeat } from "./worker-health";

export async function runWorkerHealthcheck(env: NodeJS.ProcessEnv = process.env) {
  const file = env.WORKER_HEARTBEAT_FILE?.trim() || "/tmp/veriflow-worker-heartbeat.json";
  const maxAgeMs = parsePositiveInteger(env.WORKER_HEARTBEAT_MAX_AGE_MS, 45_000);
  const snapshot = validateWorkerHeartbeat(await readWorkerHeartbeat(file), {
    maxAgeMs,
    expectedBuildCommit: env.VERIFLOW_BUILD_SHA
  });
  return {
    status: "ok",
    service: snapshot.service,
    lastHeartbeatAt: snapshot.lastHeartbeatAt,
    build: snapshot.build
  };
}

function parsePositiveInteger(input: string | undefined, fallback: number) {
  const parsed = Number(input ?? fallback);
  if (!Number.isInteger(parsed) || parsed <= 0) throw new Error("WORKER_HEARTBEAT_MAX_AGE_MS must be a positive integer");
  return parsed;
}

if (require.main === module) {
  runWorkerHealthcheck()
    .then((result) => console.log(JSON.stringify(result)))
    .catch((error) => {
      console.error(error instanceof Error ? error.message : String(error));
      process.exit(1);
    });
}
