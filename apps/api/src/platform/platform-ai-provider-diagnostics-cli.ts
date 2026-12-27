import type { Type } from "@nestjs/common";
import { PlatformAiProviderDiagnosticsService } from "./platform-ai-provider-diagnostics.service";
import { formatCliError } from "./platform-anonymous-enrichment-cli";

type App = { get<T = unknown>(token: unknown): T; close(): Promise<void> };
type Dependencies = { createApplicationContext(): Promise<App>; service: Type<PlatformAiProviderDiagnosticsService>; io?: { stdout(value: string): void; stderr(value: string): void } };
const output = { stdout: (value: string) => process.stdout.write(`${value}\n`), stderr: (value: string) => process.stderr.write(`${value}\n`) };

export async function runProviderDiagnosticsCli(deps: Dependencies): Promise<number> {
  const io = deps.io ?? output; let app: App | undefined;
  try { app = await deps.createApplicationContext(); const service = app.get<PlatformAiProviderDiagnosticsService>(deps.service); io.stdout(JSON.stringify(await service.run(), null, 2)); return 0; }
  catch (error) { io.stderr(JSON.stringify({ command: "platform:ai-provider-diagnostics", error: formatCliError(error) }, null, 2)); return 1; }
  finally { if (app) await app.close(); }
}
