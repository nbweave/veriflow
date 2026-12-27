import { open, unlink } from "node:fs/promises";
import { join } from "node:path";

/** Reserve an output name atomically; existing reports are never truncated. */
export async function reserveReportPath(directory: string, stem: string) {
  for (let collision = 0; ; collision += 1) {
    const path = join(directory, `${stem}${collision ? `-${collision}` : ""}.xlsx`);
    let handle;
    try {
      handle = await open(path, "wx");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") continue;
      throw error;
    }
    try {
      await handle.close();
    } catch (error) {
      // Only this successful exclusive open owns the path. The caller has not
      // received it yet, so reservation failures must clean up here.
      await unlink(path).catch(() => {});
      throw error;
    }
    return path;
  }
}
