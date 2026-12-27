import { readFileSync, readdirSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const repositoryRoot = resolve(process.cwd());
const approvedRetiredCallers = new Set([
  "apps/api/src/common/queue.service.ts",
  "apps/api/src/crowd-placement/crowd-dispatch.service.ts",
  "apps/api/src/site-checks/site-checks.service.ts",
  "apps/api/src/sites/cms-canary-run.service.ts",
  "apps/api/src/sites/managed-cms-runtime.service.ts",
  "apps/api/src/sites/site-learning-runner.service.ts",
  "apps/api/src/sites/site-learning.service.ts",
  "apps/api/src/sites/sites.service.ts",
  "apps/api/scripts/recover-stale-jobs.ts",
]);

describe("retired placement queue ownership", () => {
  it("does not construct the retired placements queue in a production runtime", () => {
    const source = readFileSync(resolve(repositoryRoot, "apps/api/src/common/queue.service.ts"), "utf8");
    expect(source).not.toMatch(/new Queue(?:<[^>]+>)?\(["']placements["']/u);
    expect(source).not.toMatch(/readonly\s+placementQueue\b/u);
  });

  it("does not acquire new production callers while remaining legacy APIs are migrated", () => {
    const callers = [
      ...productionTypeScriptFiles(resolve(repositoryRoot, "apps/api/src")),
      ...productionTypeScriptFiles(resolve(repositoryRoot, "apps/api/scripts")),
    ]
      .filter(({ source }) => /\.(?:addPlacementJob|assertCanAcceptPlacementJobs|legacyPlacementQueueEnabled)\(|\.placementQueue\b|new Queue\(["']placements["']/u.test(source))
      .map(({ path }) => path);

    expect(callers.filter((path) => !approvedRetiredCallers.has(path))).toEqual([]);
  });
});

function productionTypeScriptFiles(root: string) {
  const files: Array<{ path: string; source: string }> = [];
  const visit = (directory: string) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const absolute = join(directory, entry.name);
      if (entry.isDirectory()) visit(absolute);
      else if (entry.isFile() && entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts") && !entry.name.endsWith(".spec.ts")) {
        files.push({
          path: relative(repositoryRoot, absolute).split("\\").join("/"),
          source: readFileSync(absolute, "utf8"),
        });
      }
    }
  };
  visit(root);
  return files;
}
