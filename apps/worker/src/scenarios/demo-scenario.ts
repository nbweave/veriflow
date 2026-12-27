import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { WorkerConfig } from "../config";
import type { WorkerJobPayload } from "../api-client";
import { ScenarioError, type ScenarioSuccess } from "./types";
import { withPooledBrowserContext, type BrowserScenarioRuntime } from "./browser-scenario-runtime";

export async function runDemoScenario(
  config: WorkerConfig,
  job: WorkerJobPayload,
  runtime: BrowserScenarioRuntime
): Promise<ScenarioSuccess> {
  const artifactDir = join(config.artifactsDir, job.id);
  await mkdir(artifactDir, { recursive: true });

  const resultPath = join(artifactDir, "demo-result.json");
  const logPath = join(artifactDir, "worker.log");
  const logLines = [
    `job_id=${job.id}`,
    `project=${job.project.number}`,
    `site=${job.site.domain}`,
    `fallback=${job.fallbackAction}`
  ];

  try {
    return await withPooledBrowserContext(runtime, {}, async (context, controls) => {
      const page = await context.newPage();
      controls.trackPage(page);
      controls.throwIfAborted();
      const anchor = job.fallbackAction === "plain_url" || job.targetLink?.linkFormat === "plain_url" ? undefined : job.targetLink?.anchor;
      const targetUrl = job.targetLink?.url ?? job.project.targetUrl;
      const profileUrl = `https://${job.site.domain}/demo-profile/${job.id}`;
      const placedUrl = profileUrl;

      const html = `
        <!doctype html>
        <html lang="en">
          <head><meta charset="utf-8"><title>VeriFlow Demo Placement</title></head>
          <body>
            <main>
              <h1>Demo placement complete</h1>
              <p id="project">${escapeHtml(job.project.number)}</p>
              <a id="placed-link" href="${escapeHtml(targetUrl)}">${escapeHtml(anchor || targetUrl)}</a>
              <p id="fallback">${escapeHtml(job.fallbackAction)}</p>
            </main>
          </body>
        </html>
      `;

      await page.goto(`data:text/html,${encodeURIComponent(html)}`, { timeout: controls.remainingMs(5_000) });
      await page.locator("#placed-link").waitFor({ timeout: controls.remainingMs(5_000) });
      await writeFile(resultPath, JSON.stringify({ profileUrl, placedUrl, targetUrl, anchor }, null, 2), "utf8");
      logLines.push("status=succeeded");
      await writeFile(logPath, `${logLines.join("\n")}\n`, "utf8");

      return {
        profileUrl,
        placedUrl,
        anchor,
        status: "succeeded",
        screenshotPath: resultPath,
        logPath
      };
    });
  } catch (error) {
    await writeFile(logPath, `${logLines.join("\n")}\nstatus=failed\nmessage=${String(error)}\n`, "utf8");
    throw new ScenarioError(error instanceof Error ? error.message : String(error), "demo_placement", { logPath });
  }
}

function escapeHtml(input: string): string {
  return input
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}
