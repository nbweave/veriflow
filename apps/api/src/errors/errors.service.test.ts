import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import { afterEach, describe, expect, it } from "vitest";
import { ErrorsService } from "./errors.service";

describe("ErrorsService", () => {
  const tempRoots: string[] = [];

  afterEach(async () => {
    await Promise.all(tempRoots.map((root) => rm(root, { recursive: true, force: true })));
    tempRoots.length = 0;
  });

  it("returns artifact metadata and closes its consumed stream before cleanup", async () => {
    const artifactRoot = await createTempRoot();
    const filePath = join(artifactRoot, "job-1.log");
    await writeFile(filePath, "failure details");
    const service = createService(artifactRoot, { logPath: "job-1.log" });

    const artifact = await service.getArtifact("err-1", "log");
    const content = await text(artifact.stream);

    expect(artifact.fileName).toBe("job-1.log");
    expect(artifact.filePath).toBe(filePath);
    expect(content).toBe("failure details");
    expect(artifact.stream.closed).toBe(true);
  });

  it("rejects artifact paths outside the artifact root", async () => {
    const artifactRoot = await createTempRoot();
    const service = createService(artifactRoot, { logPath: "../secret.log" });

    await expect(service.getArtifact("err-1", "log")).rejects.toThrow("outside artifact root");
  });

  async function createTempRoot() {
    const root = await mkdtemp(join(tmpdir(), "veriflow-artifacts-"));
    tempRoots.push(root);
    return root;
  }
});

function createService(artifactRoot: string, paths: Partial<{ screenshotPath: string; tracePath: string; logPath: string }>) {
  const error = {
    id: "err-1",
    screenshotPath: paths.screenshotPath ?? null,
    tracePath: paths.tracePath ?? null,
    logPath: paths.logPath ?? null
  };
  return new ErrorsService(
    { errorRecord: { findUnique: async () => error } } as never,
    { get: () => artifactRoot } as never
  );
}
