import { ResourceLeaseKind } from "@prisma/client";
import { describe, expect, it } from "vitest";
import { buildJobLeaseResources } from "./resource-lease.service";

describe("buildJobLeaseResources", () => {
  it("always leases the site and adds optional proxy and email resources", () => {
    expect(
      buildJobLeaseResources({
        siteId: "site-1",
        proxyEndpointId: "proxy-1",
        emailAccountId: "email-1"
      })
    ).toEqual([
      { kind: ResourceLeaseKind.site, resourceId: "site-1", siteId: "site-1" },
      { kind: ResourceLeaseKind.proxy, resourceId: "proxy-1", proxyEndpointId: "proxy-1" },
      { kind: ResourceLeaseKind.email, resourceId: "email-1", emailAccountId: "email-1" }
    ]);
  });

  it("omits missing optional resources", () => {
    expect(buildJobLeaseResources({ siteId: "site-1" })).toEqual([
      { kind: ResourceLeaseKind.site, resourceId: "site-1", siteId: "site-1" }
    ]);
  });

  it("can reserve only scarce queued resources while leaving the site to runtime throttle", () => {
    expect(
      buildJobLeaseResources({
        siteId: "site-1",
        proxyEndpointId: "proxy-1",
        emailAccountId: "email-1",
        includeSite: false
      })
    ).toEqual([
      { kind: ResourceLeaseKind.proxy, resourceId: "proxy-1", proxyEndpointId: "proxy-1" },
      { kind: ResourceLeaseKind.email, resourceId: "email-1", emailAccountId: "email-1" }
    ]);
  });
});
