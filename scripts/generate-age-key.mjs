import { generateKeyPairSync } from "node:crypto";
import { closeSync, openSync, writeFileSync } from "node:fs";
import { isAbsolute } from "node:path";

const ALPHABET = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";

const outputPath = process.argv[2]?.trim();
if (!outputPath || !isAbsolute(outputPath)) {
  console.error("Usage: node scripts/generate-age-key.mjs /absolute/path/to/new/private-key.txt");
  process.exit(1);
}

const { privateKey, publicKey } = generateKeyPairSync("x25519");
const privateJwk = privateKey.export({ format: "jwk" });
const publicJwk = publicKey.export({ format: "jwk" });
if (!privateJwk.d || !publicJwk.x) throw new Error("X25519 key export did not contain raw key material");

const identity = bech32("AGE-SECRET-KEY-", Buffer.from(privateJwk.d, "base64url")).toUpperCase();
const recipient = bech32("age", Buffer.from(publicJwk.x, "base64url"));
const fd = openSync(outputPath, "wx", 0o600);
try {
  writeFileSync(fd, `# VeriFlow encrypted-backup identity; keep off-host and mode 0600\n${identity}\n`, "utf8");
} finally {
  closeSync(fd);
}

// The recipient is public and is the only key material safe for logs/VPS env.
console.log(`BACKUP_AGE_RECIPIENT=${recipient}`);

function bech32(hrp, bytes) {
  const data = convertBits(bytes, 8, 5, true);
  const values = [...data, ...checksum(hrp.toLowerCase(), data)];
  return `${hrp.toLowerCase()}1${values.map((value) => ALPHABET[value]).join("")}`;
}

function checksum(hrp, data) {
  const values = [...expandHrp(hrp), ...data, 0, 0, 0, 0, 0, 0];
  const remainder = polymod(values) ^ 1;
  return Array.from({ length: 6 }, (_, index) => (remainder >>> (5 * (5 - index))) & 31);
}

function expandHrp(hrp) {
  return [
    ...Array.from(hrp, (character) => character.charCodeAt(0) >>> 5),
    0,
    ...Array.from(hrp, (character) => character.charCodeAt(0) & 31)
  ];
}

function polymod(values) {
  const generators = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
  let checksum = 1;
  for (const value of values) {
    const top = checksum >>> 25;
    checksum = ((checksum & 0x1ffffff) << 5) ^ value;
    for (let index = 0; index < 5; index += 1) {
      if ((top >>> index) & 1) checksum ^= generators[index];
    }
  }
  return checksum >>> 0;
}

function convertBits(bytes, fromBits, toBits, pad) {
  let accumulator = 0;
  let bits = 0;
  const output = [];
  const maxValue = (1 << toBits) - 1;
  for (const value of bytes) {
    accumulator = (accumulator << fromBits) | value;
    bits += fromBits;
    while (bits >= toBits) {
      bits -= toBits;
      output.push((accumulator >>> bits) & maxValue);
    }
  }
  if (pad && bits > 0) output.push((accumulator << (toBits - bits)) & maxValue);
  return output;
}
