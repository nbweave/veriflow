import { createHash, timingSafeEqual } from "node:crypto";
import { resolveTxt, lookup } from "node:dns/promises";
import { request } from "node:https";
import { isIP } from "node:net";
import { isPublicIpAddress } from "./wordpress-http-client";

export const OWNERSHIP_DNS_LABEL = "_veriflow-verification";
export const OWNERSHIP_HTTP_DIRECTORY = "/.well-known/veriflow-site-verification";

export interface OwnershipProofChallenge {
  id: string;
  hostAscii: string;
  expectedValueHash: string;
}

export interface OwnershipProofDependencies {
  resolveTxtRecords?: (hostname: string) => Promise<string[][]>;
  fetchHttpsText?: (url: URL) => Promise<{ status: number; body: string; observationHash?: string }>;
}

export function ownershipProofPayload(input: { id: string; scope: string[]; publicNonce: string }) {
  return `veriflow-owner=v1;id=${input.id};scopes=${input.scope.slice().sort().join(",")};nonce=${input.publicNonce}`;
}

export function hashOwnershipValue(value: string) {
  return createHash("sha256").update(value).digest("hex");
}

export function ownershipHttpPath(challengeId: string) {
  return `${OWNERSHIP_HTTP_DIRECTORY}/${challengeId}.txt`;
}

export async function verifyOwnershipProof(
  challenge: OwnershipProofChallenge,
  dependencies: OwnershipProofDependencies = {}
): Promise<{ verified: boolean; method?: "dns_txt" | "http_well_known"; reason: string; observationHash?: string }> {
  let dnsFailure = "dns_txt_not_found";
  let dnsObservationHash: string | undefined;
  try {
    const records = await (dependencies.resolveTxtRecords ?? resolveTxt)(`${OWNERSHIP_DNS_LABEL}.${challenge.hostAscii}`);
    const values = records.map((chunks) => normalizePublishedValue(chunks.join("")));
    dnsObservationHash = hashOwnershipValue(JSON.stringify(values.slice().sort()));
    const proofValues = values.filter((value) => value.startsWith("veriflow-owner="));
    if (proofValues.length === 1 && hashesMatch(hashOwnershipValue(proofValues[0]), challenge.expectedValueHash)) {
      return { verified: true, method: "dns_txt", reason: "dns_txt_verified", observationHash: dnsObservationHash };
    }
    dnsFailure = proofValues.length > 1 ? "dns_txt_conflicting_values" : values.length ? "dns_txt_value_mismatch" : "dns_txt_not_found";
  } catch (error) {
    dnsFailure = safeVerificationError(error, "dns_txt_check_failed");
  }

  try {
    const url = new URL(`https://${challenge.hostAscii}${ownershipHttpPath(challenge.id)}`);
    const response = await (dependencies.fetchHttpsText ?? safeOwnershipHttpsGet)(url);
    const observationHash = response.observationHash ?? hashOwnershipValue(normalizePublishedValue(response.body));
    if (response.status !== 200) {
      return { verified: false, reason: `http_status_${response.status};${dnsFailure}`, observationHash };
    }
    if (hashesMatch(hashOwnershipValue(normalizePublishedValue(response.body)), challenge.expectedValueHash)) {
      return { verified: true, method: "http_well_known", reason: "http_well_known_verified", observationHash };
    }
    return { verified: false, reason: `http_value_mismatch;${dnsFailure}`, observationHash };
  } catch (error) {
    return {
      verified: false,
      reason: `${safeVerificationError(error, "http_check_failed")};${dnsFailure}`,
      ...(dnsObservationHash ? { observationHash: dnsObservationHash } : {})
    };
  }
}

export async function safeOwnershipHttpsGet(url: URL): Promise<{ status: number; body: string; observationHash: string }> {
  if (
    url.protocol !== "https:" || url.username || url.password || url.port || url.search || url.hash ||
    !/^\/\.well-known\/veriflow-site-verification\/[a-zA-Z0-9_-]{8,80}\.txt$/.test(url.pathname) ||
    isIP(url.hostname)
  ) throw new Error("ownership_http_url_not_allowed");

  const initial = await resolveAllPublic(url.hostname);
  const pinned = initial[0];
  return new Promise((resolve, reject) => {
    const req = request({
      protocol: "https:",
      hostname: url.hostname,
      servername: url.hostname,
      port: 443,
      path: url.pathname,
      method: "GET",
      headers: { accept: "text/plain", "user-agent": "VeriFlow-Ownership-Verifier/1.0" },
      rejectUnauthorized: true,
      lookup: (_hostname, options, callback) => {
        if (typeof options === "object" && options.all) callback(null, [{ address: pinned.address, family: pinned.family }]);
        else callback(null, pinned.address, pinned.family);
      }
    }, (response) => {
      const remoteAddress = response.socket.remoteAddress;
      if (!remoteAddress || !isPublicIpAddress(remoteAddress) || !sameAddress(remoteAddress, pinned.address)) {
        req.destroy(new Error("ownership_http_remote_address_mismatch"));
        return;
      }
      const chunks: Buffer[] = [];
      let size = 0;
      response.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > 4_096) req.destroy(new Error("ownership_http_response_too_large"));
        else chunks.push(chunk);
      });
      response.on("end", async () => {
        try {
          const after = await resolveAllPublic(url.hostname);
          if (!after.some((address) => sameAddress(address.address, pinned.address))) {
            throw new Error("ownership_http_dns_rebinding_detected");
          }
          const body = Buffer.concat(chunks).toString("utf8");
          resolve({ status: response.statusCode ?? 0, body, observationHash: hashOwnershipValue(body) });
        } catch (error) {
          reject(error);
        }
      });
    });
    req.setTimeout(7_500, () => req.destroy(new Error("ownership_http_timeout")));
    req.on("error", reject);
    req.end();
  });
}

async function resolveAllPublic(hostname: string) {
  const addresses = await lookup(hostname, { all: true, verbatim: true });
  if (!addresses.length || addresses.some(({ address }) => !isPublicIpAddress(address))) {
    throw new Error("ownership_http_dns_not_public");
  }
  return addresses;
}

function normalizePublishedValue(value: string) {
  return value.replace(/^\uFEFF/, "").replace(/\r?\n$/, "");
}

function hashesMatch(actual: string, expected: string) {
  if (!/^[a-f0-9]{64}$/i.test(expected)) return false;
  return timingSafeEqual(Buffer.from(actual, "hex"), Buffer.from(expected, "hex"));
}

function sameAddress(left: string, right: string) {
  const normalize = (value: string) => value.toLowerCase().replace(/^::ffff:/, "");
  return normalize(left) === normalize(right);
}

function safeVerificationError(error: unknown, fallback: string) {
  if (!error || typeof error !== "object") return fallback;
  const value = error as { code?: unknown; message?: unknown };
  if (typeof value.code === "string" && /^[A-Z0-9_]{1,40}$/.test(value.code)) return `${fallback}_${value.code.toLowerCase()}`;
  if (typeof value.message === "string" && /^ownership_[a-z0-9_]{1,100}$/.test(value.message)) return value.message;
  return fallback;
}
