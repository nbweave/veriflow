import { lookup } from "node:dns/promises";
import { request } from "node:https";
import { isIP } from "node:net";

export interface SafeWordPressHttpResponse {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

export async function safeWordPressRequest(input: {
  url: string;
  method: "GET" | "OPTIONS" | "POST";
  authorization: string;
  body?: string;
  timeoutMs?: number;
}): Promise<SafeWordPressHttpResponse> {
  const url = new URL(input.url);
  if (url.protocol !== "https:" || url.username || url.password || (url.port && url.port !== "443")) {
    throw new Error("wordpress_endpoint_must_use_https_443_without_userinfo");
  }
  if (isIP(url.hostname)) throw new Error("wordpress_endpoint_ip_literal_forbidden");
  const address = await resolvePublicAddress(url.hostname);
  const timeoutMs = Math.min(30_000, Math.max(1_000, input.timeoutMs ?? 10_000));

  return new Promise((resolve, reject) => {
    const req = request({
      protocol: "https:",
      hostname: url.hostname,
      servername: url.hostname,
      port: 443,
      path: `${url.pathname}${url.search}`,
      method: input.method,
      headers: {
        accept: "application/json",
        authorization: input.authorization,
        "user-agent": "VeriFlow-CMS/1.0",
        ...(input.body === undefined ? {} : {
          "content-type": "application/json",
          "content-length": Buffer.byteLength(input.body)
        })
      },
      rejectUnauthorized: true,
      lookup: (_hostname, options, callback) => {
        if (typeof options === "object" && options.all) {
          callback(null, [{ address: address.address, family: address.family }]);
        } else {
          callback(null, address.address, address.family);
        }
      }
    }, (response) => {
      const chunks: Buffer[] = [];
      let size = 0;
      response.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > 1_048_576) {
          req.destroy(new Error("wordpress_response_too_large"));
          return;
        }
        chunks.push(chunk);
      });
      response.on("end", () => resolve({
        status: response.statusCode ?? 0,
        headers: response.headers,
        body: Buffer.concat(chunks).toString("utf8")
      }));
    });
    req.setTimeout(timeoutMs, () => req.destroy(new Error("wordpress_request_timeout")));
    req.on("error", reject);
    if (input.body !== undefined) req.write(input.body);
    req.end();
  });
}

export async function resolvePublicAddress(hostname: string) {
  const addresses = await lookup(hostname, { all: true, verbatim: true });
  const publicAddresses = addresses.filter((address) => isPublicIpAddress(address.address));
  if (!addresses.length || publicAddresses.length !== addresses.length) {
    throw new Error("wordpress_endpoint_dns_not_public");
  }
  return publicAddresses[0];
}

export function isPublicIpAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) {
    const [a, b, c] = address.split(".").map(Number);
    if (a === 0 || a === 10 || a === 127 || a >= 224) return false;
    if (a === 100 && b >= 64 && b <= 127) return false;
    if (a === 169 && b === 254) return false;
    if (a === 172 && b >= 16 && b <= 31) return false;
    if (a === 192 && (b === 168 || (b === 0 && (c === 0 || c === 2)))) return false;
    if (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) return false;
    if (a === 203 && b === 0 && c === 113) return false;
    return true;
  }
  if (family === 6) {
    const normalized = address.toLowerCase();
    if (normalized === "::" || normalized === "::1" || normalized.startsWith("fc") || normalized.startsWith("fd")) return false;
    if (/^fe[89ab]/.test(normalized) || normalized.startsWith("2001:db8:")) return false;
    const mapped = normalized.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (mapped) return isPublicIpAddress(mapped[1]);
    const hexadecimalMapped = normalized.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
    if (hexadecimalMapped) {
      const high = Number.parseInt(hexadecimalMapped[1], 16);
      const low = Number.parseInt(hexadecimalMapped[2], 16);
      return isPublicIpAddress(`${high >>> 8}.${high & 255}.${low >>> 8}.${low & 255}`);
    }
    return true;
  }
  return false;
}
