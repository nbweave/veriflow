import { spawnSync } from "node:child_process";

const docker = process.env.DOCKER_BIN || "/Applications/Docker.app/Contents/Resources/bin/docker";
const result = spawnSync(docker, ["compose", "--env-file", ".env", "config"], {
  encoding: "utf8"
});

const output = `${result.stdout || ""}${result.stderr || ""}`;
process.stdout.write(redact(output));
process.exit(result.status ?? 1);

function redact(input) {
  return input
    .replace(/([A-Z0-9_]*(?:PASSWORD|SECRET|TOKEN|API_KEY)[A-Z0-9_]*)(: )([^\n]+)/gi, "$1$2[REDACTED]")
    .replace(/([A-Z0-9_]*(?:PASSWORD|SECRET|TOKEN|API_KEY)[A-Z0-9_]*)=([^\n]+)/gi, "$1=[REDACTED]")
    .replace(/postgresql:\/\/([^:\s]+):([^@\s]+)@/gi, "postgresql://$1:[REDACTED]@");
}
