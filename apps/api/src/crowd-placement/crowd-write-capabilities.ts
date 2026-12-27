function readCsv(input: string | undefined) {
  return new Set((input ?? "").split(",").map((value) => value.trim()).filter(Boolean));
}

/** Independent policy gate for the operator-approved Crowd workflow. VNext
 * execution is still required after this gate; this function never grants a
 * conveyor, lease, budget reservation, or mutation by itself. */
export function crowdWriteCapabilities(siteId?: string, adapterKey?: string | null) {
  const enabled = process.env.PLACEMENT_MUTATION_ENABLED === "true";
  const allowedSiteIds = readCsv(process.env.CROWD_WRITE_ALLOWED_SITE_IDS);
  const siteAllowed = Boolean(siteId && allowedSiteIds.has(siteId));
  const adapterAllowed = !adapterKey || adapterKey === "discourse-posts-v1";
  const externalWriteEnabled = enabled && siteAllowed && adapterAllowed;
  return {
    shadowMode: !externalWriteEnabled,
    externalWriteEnabled,
    queueEnabled: externalWriteEnabled,
    dispatchEnabled: externalWriteEnabled,
    adapter: adapterKey ?? null,
    defaultDisabled: true,
    requiresExactSiteAllowlist: true,
  };
}
