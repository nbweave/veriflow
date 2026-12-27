import { createHmac } from "node:crypto";
import { closeSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { isAbsolute } from "node:path";

const env = readEnv(".env");
const secret = env.ADMIN_TOTP_SECRET_BASE32;
if (!secret) {
  console.error("ADMIN_TOTP_SECRET_BASE32 is missing in .env");
  process.exit(1);
}
const outputPath = process.env.ADMIN_TOTP_OUTPUT_FILE?.trim();
if (!outputPath || !isAbsolute(outputPath)) {
  console.error("ADMIN_TOTP_OUTPUT_FILE must be an absolute path to a new protected file");
  process.exit(1);
}

const secondsLeft = 30 - (Math.floor(Date.now() / 1000) % 30);
const fd = openSync(outputPath, "wx", 0o600);
try {
  writeFileSync(fd, JSON.stringify({
    adminEmail: env.ADMIN_EMAIL ?? "",
    totpCode: totp(secret),
    secondsLeft,
    generatedAt: new Date().toISOString()
  }, null, 2), { encoding: "utf8" });
} finally {
  closeSync(fd);
}
console.log(`TOTP code written to protected file: ${outputPath}`);
console.log(`SECONDS_LEFT=${secondsLeft}`);

function totp(secret) {
  const counter = Math.floor(Date.now() / 30_000);
  const buffer = Buffer.alloc(8);
  buffer.writeUInt32BE(Math.floor(counter / 0x100000000), 0);
  buffer.writeUInt32BE(counter >>> 0, 4);
  const hmac = createHmac("sha1", base32Decode(secret)).update(buffer).digest();
  const offset = hmac[hmac.length - 1] & 15;
  const code = ((hmac[offset] & 127) << 24) | (hmac[offset + 1] << 16) | (hmac[offset + 2] << 8) | hmac[offset + 3];
  return String(code % 1_000_000).padStart(6, "0");
}

function base32Decode(input) {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = 0;
  let value = 0;
  const output = [];
  for (const raw of input.replace(/=+$/, "").toUpperCase()) {
    const index = alphabet.indexOf(raw);
    if (index < 0) continue;
    value = (value << 5) | index;
    bits += 5;
    if (bits >= 8) {
      output.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(output);
}

function readEnv(path) {
  const env = {};
  for (const line of readFileSync(path, "utf8").split(/\r?\n/)) {
    if (!line || line.trim().startsWith("#") || !line.includes("=")) continue;
    const [key, ...parts] = line.split("=");
    env[key] = parts.join("=").trim().replace(/^"(.*)"$/, "$1");
  }
  return env;
}
