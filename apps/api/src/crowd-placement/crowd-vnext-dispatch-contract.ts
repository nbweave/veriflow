import { CrowdOpportunityAction } from "@prisma/client";
import type { ExistingAccountPlacementInput, PlacementConveyorRouteFence } from "../platform/platform-conveyor.service";
import type { ConveyorExecutionRoute } from "../platform/platform-resolver";
import { APPROVED_PLACEMENT_SCHEMA_VERSION, normalizeApprovedPlacementMaterialization } from "../platform/platform-approved-placement";
import { contentHash } from "./crowd-placement-policy";

export type ApprovedCrowdDispatchInput = Readonly<{
  domain: string;
  contextUrl: string;
  action: CrowdOpportunityAction;
  title?: string | null;
  body: string;
  targetUrl: string;
  contentHash: string;
  approvalId: string;
  snapshotHash: string;
}>;

export function approvedCrowdPlacement(input: ApprovedCrowdDispatchInput) {
  if (input.action !== CrowdOpportunityAction.reply_existing && input.action !== CrowdOpportunityAction.create_topic) {
    throw new Error("CROWD_VNEXT_ACTION_UNSUPPORTED");
  }
  const expectedContentHash = contentHash({ action: input.action, title: input.title ?? undefined, body: input.body, targetUrl: input.targetUrl });
  if (expectedContentHash !== input.contentHash) throw new Error("CROWD_VNEXT_CONTENT_CHANGED");
  return normalizeApprovedPlacementMaterialization({
    schemaVersion: APPROVED_PLACEMENT_SCHEMA_VERSION,
    domain: input.domain,
    contextUrl: input.contextUrl,
    title: input.title ?? null,
    renderedContent: input.body,
    approvalRef: `forum-approval:${input.approvalId}`,
    snapshotHash: input.snapshotHash,
    contentHash: input.contentHash,
  }, { domain: input.domain, targetUrl: input.targetUrl })!;
}

export function crowdKnownRouteFence(route: ConveyorExecutionRoute): PlacementConveyorRouteFence {
  if (route.route !== "KNOWN" || route.reasonCode !== "VNEXT_SEMANTIC_ADAPTER_READY" || !route.adapterVersionId
    || route.accountRouteKind !== "EXISTING_CREDENTIAL" || route.executorKind !== "BOUNDED_ADAPTIVE_AGENT") {
    throw new Error("CROWD_VNEXT_EXACT_ADAPTER_REQUIRED");
  }
  if (route.semanticExecutorKind !== "SEMANTIC_BROWSER") throw new Error("CROWD_VNEXT_BROWSER_ADAPTER_REQUIRED");
  return Object.freeze({
    requiredRoute: "KNOWN" as const,
    requiredReasonCode: "VNEXT_SEMANTIC_ADAPTER_READY" as const,
    adapterVersionId: route.adapterVersionId,
    accountRouteKind: "EXISTING_CREDENTIAL" as const,
    executorKind: "BOUNDED_ADAPTIVE_AGENT" as const,
  });
}

export function crowdExistingAccount(input: {
  domain: string;
  credentialId: string;
  loginEntrypoint: string;
  contextUrl: string;
  snapshotHash: string;
  loginIdentifierRef?: "EMAIL" | "USERNAME";
}): ExistingAccountPlacementInput {
  return Object.freeze({
    domain: input.domain,
    credentialId: input.credentialId,
    credentialAccessKind: "SEMANTIC_BROWSER_LOGIN" as const,
    loginEntrypoint: sameDomainHttps(input.loginEntrypoint, input.domain, "CROWD_VNEXT_LOGIN_ENTRYPOINT_INVALID"),
    loginIdentifierRef: input.loginIdentifierRef ?? "EMAIL",
    placementHint: Object.freeze({
      preferredEditUrl: sameDomainHttps(input.contextUrl, input.domain, "CROWD_VNEXT_CONTEXT_INVALID"),
      historicalEvidenceRef: `crowd-approval:${input.snapshotHash}`,
      accountLineage: "ACCOUNT_LINEAGE_UNKNOWN" as const,
      allowCurrentDiscovery: true,
    }),
  });
}

function sameDomainHttps(value: string, domain: string, code: string) {
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password || url.hash
      || url.hostname.toLowerCase().replace(/\.$/u, "") !== domain.toLowerCase().replace(/\.$/u, "")) throw new Error(code);
    return url.toString();
  } catch { throw new Error(code); }
}
