import { createFixtureServer, loadFixtureConfig } from "./server";

async function main() {
  const config = loadFixtureConfig(process.env);
  const server = createFixtureServer(config);
  server.listen(config.port, "0.0.0.0", () => {
    console.log(`VeriFlow fixture listening on port ${config.port}`);
  });

  const shutdown = (signal: string) => {
    console.log(`VeriFlow fixture stopping after ${signal}`);
    server.close(() => process.exit(0));
  };
  process.once("SIGINT", () => shutdown("SIGINT"));
  process.once("SIGTERM", () => shutdown("SIGTERM"));
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
