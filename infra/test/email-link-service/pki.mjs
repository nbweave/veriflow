// SYNTHETIC per-run PKI for the email-link harness: one throwaway CA and one server leaf, P-256, valid for one day.
// It shells out to the host's `openssl` (execFile, no shell) into a private (0700) directory. Private keys are written
// 0600 and never printed. It only issues names under the reserved .test TLD (or "localhost"), so it can never mint a
// certificate for a real domain.
import { execFile } from "node:child_process";
import { createHash, randomBytes, X509Certificate } from "node:crypto";
import { chmod, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const SYNTHETIC_NAME = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+test$|^localhost$/u;

// A minimal config so the host's openssl.cnf (default extensions, policies) cannot add or duplicate anything.
const MINIMAL_CONFIG = `[req]
distinguished_name = dn
prompt = no
[dn]
CN = placeholder
`;

function assertSyntheticNames(names) {
  if (!Array.isArray(names) || names.length === 0 || names.length > 8) throw new Error("PKI_NAMES_INVALID: 1..8 names required");
  for (const name of names) {
    if (typeof name !== "string" || !SYNTHETIC_NAME.test(name)) throw new Error("PKI_NAME_NOT_SYNTHETIC: only *.test names (or localhost) may be issued");
  }
}

async function openssl(args, cwd) {
  try {
    await run("openssl", args, { cwd, timeout: 30_000, maxBuffer: 1024 * 1024, env: { PATH: process.env.PATH ?? "/usr/bin:/bin", OPENSSL_CONF: join(cwd, "minimal.cnf") } });
  } catch (error) {
    // openssl's stderr can echo file names, never key material; still, keep only its first line.
    const detail = String(error?.stderr ?? error?.message ?? "").split("\n")[0].slice(0, 200);
    throw new Error(`PKI_OPENSSL_FAILED ${args[0]}: ${detail}`);
  }
}

function fingerprint(pem) {
  return new X509Certificate(pem).fingerprint256;
}

/**
 * Issues a fresh CA and one leaf for `hostnames` (DNS SANs; first one is the CN) into `dir`, which must not exist yet
 * or be an empty private directory. Returns file paths and SHA-256 fingerprints (public data).
 */
export async function createSyntheticPki({ dir, hostnames, caName = "VeriFlow synthetic mail CA", days = 1 }) {
  assertSyntheticNames(hostnames);
  if (!Number.isSafeInteger(days) || days < 1 || days > 7) throw new Error("PKI_DAYS_INVALID: 1..7");
  const root = resolve(dir);
  await mkdir(root, { recursive: true, mode: 0o700 });
  await chmod(root, 0o700);
  if (((await stat(root)).mode & 0o077) !== 0) throw new Error("PKI_DIR_NOT_PRIVATE");
  await writeFile(join(root, "minimal.cnf"), MINIMAL_CONFIG, { mode: 0o600 });
  const caKey = join(root, "ca.key");
  const caCert = join(root, "ca.crt");
  const leafKey = join(root, "leaf.key");
  const leafCsr = join(root, "leaf.csr");
  const leafCert = join(root, "leaf.crt");
  const leafExt = join(root, "leaf.ext");
  const safeCaName = caName.replace(/[^A-Za-z0-9 .-]/gu, "").slice(0, 60) || "synthetic CA";

  await openssl(["genpkey", "-algorithm", "EC", "-pkeyopt", "ec_paramgen_curve:P-256", "-out", caKey], root);
  await openssl(["req", "-x509", "-new", "-key", caKey, "-sha256", "-days", String(days), "-subj", `/CN=${safeCaName} ${randomBytes(4).toString("hex")}`,
    "-config", join(root, "minimal.cnf"),
    "-addext", "basicConstraints=critical,CA:TRUE,pathlen:0",
    "-addext", "keyUsage=critical,keyCertSign,cRLSign",
    "-addext", "subjectKeyIdentifier=hash",
    "-out", caCert], root);
  await openssl(["genpkey", "-algorithm", "EC", "-pkeyopt", "ec_paramgen_curve:P-256", "-out", leafKey], root);
  await openssl(["req", "-new", "-key", leafKey, "-sha256", "-subj", `/CN=${hostnames[0]}`, "-config", join(root, "minimal.cnf"), "-out", leafCsr], root);
  await writeFile(leafExt, [
    "[leaf]",
    "basicConstraints = critical,CA:FALSE",
    "keyUsage = critical,digitalSignature",
    "extendedKeyUsage = serverAuth",
    "subjectKeyIdentifier = hash",
    "authorityKeyIdentifier = keyid",
    `subjectAltName = ${hostnames.map((name) => `DNS:${name}`).join(",")}`,
    "",
  ].join("\n"), { mode: 0o600 });
  await openssl(["x509", "-req", "-in", leafCsr, "-CA", caCert, "-CAkey", caKey, "-set_serial", `0x${randomBytes(12).toString("hex")}`,
    "-days", String(days), "-sha256", "-extfile", leafExt, "-extensions", "leaf", "-out", leafCert], root);
  await rm(leafCsr, { force: true });
  for (const path of [caKey, leafKey]) await chmod(path, 0o600);
  for (const path of [caCert, leafCert]) await chmod(path, 0o644);

  const caPem = await readFile(caCert, "utf8");
  const leafPem = await readFile(leafCert, "utf8");
  const leaf = new X509Certificate(leafPem);
  if (!leaf.checkIssued(new X509Certificate(caPem))) throw new Error("PKI_CHAIN_INVALID");
  for (const name of hostnames) if (leaf.checkHost(name) !== name) throw new Error("PKI_SAN_MISSING");
  return Object.freeze({
    dir: root,
    caCertFile: caCert,
    caKeyFile: caKey,
    leafCertFile: leafCert,
    leafKeyFile: leafKey,
    hostnames: [...hostnames],
    caFingerprint256: fingerprint(caPem),
    leafFingerprint256: fingerprint(leafPem),
    leafSerialSha256: createHash("sha256").update(leaf.serialNumber).digest("hex"),
  });
}

// CLI: node pki.mjs <new-private-dir> <name.test> [<name.test> ...]  -> prints paths and fingerprints (no key material).
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const [dir, ...names] = process.argv.slice(2);
  createSyntheticPki({ dir, hostnames: names }).then((pki) => {
    const { caKeyFile: _caKey, ...publicFacts } = pki;
    process.stdout.write(`${JSON.stringify({ ...publicFacts, synthetic: true }, null, 2)}\n`);
  }, (error) => {
    process.stderr.write(`${error instanceof Error ? error.message : "PKI_FAILED"}\n`);
    process.exit(1);
  });
}
