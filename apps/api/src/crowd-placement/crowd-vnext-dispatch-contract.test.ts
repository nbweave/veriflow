import { createHash } from "node:crypto";
import { CrowdOpportunityAction } from "@prisma/client";
import { describe, expect, it } from "vitest";
import { contentHash } from "./crowd-placement-policy";
import { approvedCrowdPlacement, crowdExistingAccount, crowdKnownRouteFence } from "./crowd-vnext-dispatch-contract";

const digest = (value: string) => createHash("sha256").update(value).digest("hex");

describe("crowd VNext dispatch contract", () => {
  it("maps one exact approved draft into immutable VNext placement content", () => {
    const body = "Approved forum text with https://target.test/path";
    const materialized = approvedCrowdPlacement({
      domain: "forum.test",
      contextUrl: "https://forum.test/t/topic/1",
      action: CrowdOpportunityAction.reply_existing,
      body,
      targetUrl: "https://target.test/path",
      contentHash: contentHash({ action: CrowdOpportunityAction.reply_existing, body, targetUrl: "https://target.test/path" }),
      approvalId: "approval-1",
      snapshotHash: digest("snapshot"),
    });

    expect(materialized).toMatchObject({ renderedContent: body, approvalRef: "forum-approval:approval-1", domain: "forum.test" });
  });

  it("binds only a browser KNOWN route and the exact existing account", () => {
    expect(crowdKnownRouteFence({
      route: "KNOWN", reasonCode: "VNEXT_SEMANTIC_ADAPTER_READY", adapterId: "adapter-1", adapterVersionId: "version-1",
      accountRouteKind: "EXISTING_CREDENTIAL", semanticExecutorKind: "SEMANTIC_BROWSER", executorKind: "BOUNDED_ADAPTIVE_AGENT",
    } as never)).toMatchObject({ adapterVersionId: "version-1", accountRouteKind: "EXISTING_CREDENTIAL" });
    expect(crowdExistingAccount({
      domain: "forum.test", credentialId: "credential-1", loginEntrypoint: "https://forum.test/login",
      contextUrl: "https://forum.test/t/topic/1", snapshotHash: digest("snapshot"),
    })).toMatchObject({ credentialId: "credential-1", placementHint: { preferredEditUrl: "https://forum.test/t/topic/1" } });
  });

  it("rejects changed content, cross-domain context, and non-browser routes", () => {
    expect(() => approvedCrowdPlacement({
      domain: "forum.test", contextUrl: "https://forum.test/t/1", action: CrowdOpportunityAction.reply_existing,
      body: "changed https://target.test", targetUrl: "https://target.test", contentHash: digest("other"),
      approvalId: "approval-1", snapshotHash: digest("snapshot"),
    })).toThrow("CROWD_VNEXT_CONTENT_CHANGED");
    expect(() => crowdExistingAccount({ domain: "forum.test", credentialId: "credential-1", loginEntrypoint: "https://other.test/login", contextUrl: "https://forum.test/t/1", snapshotHash: digest("snapshot") })).toThrow("CROWD_VNEXT_LOGIN_ENTRYPOINT_INVALID");
    expect(() => crowdKnownRouteFence({ route: "KNOWN", reasonCode: "VNEXT_SEMANTIC_ADAPTER_READY", adapterVersionId: "version-1", accountRouteKind: "EXISTING_CREDENTIAL", semanticExecutorKind: "TYPED_API", executorKind: "BOUNDED_ADAPTIVE_AGENT" } as never)).toThrow("CROWD_VNEXT_BROWSER_ADAPTER_REQUIRED");
  });
});
