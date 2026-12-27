export const SPRINT500_ROTATING_PROXY_TYPE = "rotating_gateway";
export const DEFAULT_SPRINT500_ROTATING_PROXY_MAX_LEASES = 10;
export const MAX_SPRINT500_ROTATING_PROXY_LEASES = 50;

export interface Sprint500ReservableProxyEndpoint {
  id: string;
  type?: string | null;
}

export function isSprint500RotatingProxyEndpoint(proxy: Sprint500ReservableProxyEndpoint) {
  return proxy.type === SPRINT500_ROTATING_PROXY_TYPE;
}

export function sprint500RotatingProxyMaxLeases(value = process.env.SPRINT500_ROTATING_PROXY_MAX_LEASES) {
  if (value === undefined || value.trim() === "") return DEFAULT_SPRINT500_ROTATING_PROXY_MAX_LEASES;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1) return DEFAULT_SPRINT500_ROTATING_PROXY_MAX_LEASES;
  return Math.min(parsed, MAX_SPRINT500_ROTATING_PROXY_LEASES);
}

export function buildSprint500ProxyLeaseTargets<TProxy extends Sprint500ReservableProxyEndpoint>(input: {
  proxies: TProxy[];
  activeLeaseCounts: Map<string, number>;
  limit: number;
  rotatingProxyMaxLeases?: number;
}) {
  const limit = Math.max(0, Math.floor(input.limit));
  if (limit === 0) return [];

  const rotatingProxyMaxLeases = normalizeRotatingProxyMaxLeases(input.rotatingProxyMaxLeases);
  const targets: TProxy[] = [];
  for (const proxy of input.proxies) {
    const capacity = isSprint500RotatingProxyEndpoint(proxy) ? rotatingProxyMaxLeases : 1;
    const activeLeases = input.activeLeaseCounts.get(proxy.id) ?? 0;
    const availableSlots = Math.max(0, capacity - activeLeases);
    for (let index = 0; index < availableSlots && targets.length < limit; index += 1) {
      targets.push(proxy);
    }
    if (targets.length >= limit) break;
  }

  return targets;
}

function normalizeRotatingProxyMaxLeases(value: number | undefined) {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) return DEFAULT_SPRINT500_ROTATING_PROXY_MAX_LEASES;
  return Math.min(value, MAX_SPRINT500_ROTATING_PROXY_LEASES);
}
