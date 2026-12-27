import { isAbsolute, relative, resolve } from "node:path";

export function defaultArtifactRoot(cwd = process.cwd()) {
  return resolve(cwd, "..", "..", "artifacts");
}

export function resolveArtifactPath(storedPath: string, artifactRoot: string) {
  if (isAbsolute(storedPath)) return resolve(storedPath);
  return resolve(artifactRoot, storedPath.replace(/^artifacts\//, ""));
}

export function resolveSafeArtifactPath(storedPath: string, artifactRoot: string) {
  const root = resolve(artifactRoot);
  const filePath = resolveArtifactPath(storedPath, root);
  const relativePath = relative(root, filePath);
  if (relativePath.startsWith("..") || isAbsolute(relativePath)) {
    return { safe: false as const, artifactRoot: root, filePath };
  }
  return { safe: true as const, artifactRoot: root, filePath };
}
