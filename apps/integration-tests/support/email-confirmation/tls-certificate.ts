import { execFile } from "node:child_process";
import { createHash, createPublicKey } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);

export type EphemeralCertificate = Readonly<{
  key: string;
  cert: string;
  /** base64(sha256(SubjectPublicKeyInfo DER)): the value Chromium's --ignore-certificate-errors-spki-list takes. */
  spkiSha256: string;
}>;

/**
 * A throw-away self-signed P-256 certificate for the given synthetic `.test` hosts, made with the local openssl
 * binary in a private temp directory that is removed before this returns. Test support only: the key never leaves
 * this process, and nothing trusts it except a test browser told the exact SPKI hash.
 */
export async function ephemeralCertificate(hosts: ReadonlyArray<string>, reuseKey?: string): Promise<EphemeralCertificate> {
  if (!hosts.length || hosts.some((host) => !/^[a-z][a-z-]*(?:\.[a-z][a-z-]*)*\.test$/u.test(host))) throw new Error("TEST_CERTIFICATE_HOST_INVALID");
  const dir = await mkdtemp(join(tmpdir(), "ec-p7-tls-"));
  try {
    const keyPath = join(dir, "key.pem");
    const certPath = join(dir, "cert.pem");
    // A reused key keeps one SPKI pin valid for every journey certificate of a test file.
    if (reuseKey) await writeFile(keyPath, reuseKey, { mode: 0o600 });
    await run("openssl", [
      "req", "-x509", ...(reuseKey ? ["-key", keyPath] : ["-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-keyout", keyPath]), "-nodes",
      "-out", certPath, "-days", "1", "-subj", `/CN=${hosts[0]}`,
      "-addext", `subjectAltName=${hosts.map((host) => `DNS:${host}`).join(",")}`,
    ], { timeout: 15_000 });
    const [key, cert] = await Promise.all([readFile(keyPath, "utf8"), readFile(certPath, "utf8")]);
    const spki = createPublicKey(key).export({ type: "spki", format: "der" });
    const spkiSha256 = createHash("sha256").update(spki).digest("base64");
    return Object.freeze({ key, cert, spkiSha256 });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
