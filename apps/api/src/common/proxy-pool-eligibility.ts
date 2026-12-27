import type { Prisma } from "@prisma/client";

export const PLACEMENT_PROXY_ALLOWED_USES = ["placement", "production_placement", "all"] as const;
export const SCAN_FALLBACK_PROXY_ALLOWED_USES = ["scan_fallback", "all"] as const;

const LEGACY_ALLOWED_USE_DELIMITERS = [",", ";", " ", "\t", "\n"] as const;

function proxyAllowedUseWhere(tokens: readonly string[]) {
  return {
  OR: [
      { allowedUse: { in: [...tokens] } },
      ...tokens.flatMap((token) => [
      ...LEGACY_ALLOWED_USE_DELIMITERS.map((right) => ({ allowedUse: { startsWith: `${token}${right}` } })),
      ...LEGACY_ALLOWED_USE_DELIMITERS.flatMap((left) =>
        LEGACY_ALLOWED_USE_DELIMITERS.map((right) => ({ allowedUse: { contains: `${left}${token}${right}` } }))
      ),
      ...LEGACY_ALLOWED_USE_DELIMITERS.map((left) => ({ allowedUse: { endsWith: `${left}${token}` } }))
    ])
  ]
  };
}

const PLACEMENT_PROXY_ALLOWED_USE_WHERE = proxyAllowedUseWhere(PLACEMENT_PROXY_ALLOWED_USES);
const SCAN_FALLBACK_PROXY_ALLOWED_USE_WHERE = proxyAllowedUseWhere(SCAN_FALLBACK_PROXY_ALLOWED_USES);

/**
 * A proxy can participate in placement only when both the endpoint and its
 * owning pool explicitly allow placement. Orphan endpoints are deliberately
 * excluded: pool state is part of the runtime availability contract.
 */
export const PLACEMENT_PROXY_AVAILABILITY_WHERE = {
  status: "active",
  ...PLACEMENT_PROXY_ALLOWED_USE_WHERE,
  pool: {
    is: {
      status: "active",
      ...PLACEMENT_PROXY_ALLOWED_USE_WHERE
    }
  }
} satisfies Prisma.ProxyEndpointWhereInput;

export const SCAN_FALLBACK_PROXY_AVAILABILITY_WHERE = {
  status: "active",
  ...SCAN_FALLBACK_PROXY_ALLOWED_USE_WHERE,
  pool: {
    is: {
      status: "active",
      ...SCAN_FALLBACK_PROXY_ALLOWED_USE_WHERE
    }
  }
} satisfies Prisma.ProxyEndpointWhereInput;

export function isPlacementProxyPoolEligible(pool: { status: string; allowedUse: string | null } | null | undefined) {
  return Boolean(
    pool &&
      pool.status === "active" &&
      isPlacementProxyAllowedUse(pool.allowedUse)
  );
}

export function isPlacementProxyAllowedUse(allowedUse: string | null | undefined) {
  return hasProxyAllowedUse(allowedUse, PLACEMENT_PROXY_ALLOWED_USES);
}

export function isScanFallbackProxyAllowedUse(allowedUse: string | null | undefined) {
  return hasProxyAllowedUse(allowedUse, SCAN_FALLBACK_PROXY_ALLOWED_USES);
}

function hasProxyAllowedUse(allowedUse: string | null | undefined, accepted: readonly string[]) {
  if (!allowedUse) return false;
  return allowedUse
    .split(/[,;\s]+/)
    .filter(Boolean)
    .some((token) => accepted.some((value) => value === token));
}
