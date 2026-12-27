import type { SelectedSite } from "@veriflow/shared";
import { describe, expect, it } from "vitest";
import { planProjectJobsForResources, selectTargetLinksForNextProjectJobs } from "./project-job-planning";

describe("project job resource planning", () => {
  it("continues past resource-blocked candidates until 500 jobs are planned", () => {
    const selectedSites = [
      ...Array.from({ length: 100 }, (_, index) => selectedSite(`email-${index}`, { requiresEmail: true })),
      ...Array.from({ length: 500 }, (_, index) => selectedSite(`free-${index}`))
    ];

    const result = planProjectJobsForResources({
      requiredCount: 500,
      selectedSites,
      targetLinks: [{ id: "target-1" }],
      activeProxies: [],
      availableEmails: []
    });

    expect(result.planned).toHaveLength(500);
    expect(new Set(result.planned.map((job) => job.selected.site.id)).size).toBe(500);
    expect(result.rejected).toHaveLength(100);
    expect(result.rejected.every((entry) => entry.reason === "site_account_credential_missing")).toBe(true);
  });

  it("uses the saved site-account credential email for active sites that require login", () => {
    const result = planProjectJobsForResources({
      requiredCount: 1,
      selectedSites: [
        selectedSite("active-login", {
          requiresEmail: true,
          siteAccountCredentialId: "credential-1",
          siteAccountCredentialEmailAccountId: "email-used-by-site-account"
        })
      ],
      targetLinks: [{ id: "target-1" }],
      activeProxies: [],
      availableEmails: [{ id: "fresh-email-that-must-not-be-used" }]
    });

    expect(result.planned).toEqual([
      expect.objectContaining({
        emailAccount: { id: "email-used-by-site-account" },
        reserveEmailAccount: false
      })
    ]);
    expect(result.rejected).toEqual([]);
  });

  it("rejects a login-required active site when its site-account email is already leased", () => {
    const result = planProjectJobsForResources({
      requiredCount: 1,
      selectedSites: [
        selectedSite("active-login", {
          requiresEmail: true,
          siteAccountCredentialId: "credential-1",
          siteAccountCredentialEmailAccountId: "email-used-by-site-account"
        })
      ],
      targetLinks: [{ id: "target-1" }],
      activeProxies: [],
      availableEmails: [],
      leasedEmailAccountIds: ["email-used-by-site-account"]
    });

    expect(result.planned).toEqual([]);
    expect(result.rejected).toEqual([
      expect.objectContaining({
        site: expect.objectContaining({ id: "active-login" }),
        reason: "site_account_email_unavailable"
      })
    ]);
  });

  it("does not assign the same exclusively leased proxy to multiple queued jobs", () => {
    const result = planProjectJobsForResources({
      requiredCount: 2,
      selectedSites: [
        selectedSite("proxy-1", { requiresProxy: true }),
        selectedSite("proxy-2", { requiresProxy: true }),
        selectedSite("direct-1")
      ],
      targetLinks: [{ id: "target-1" }],
      activeProxies: [{ id: "proxy-endpoint-1" }],
      availableEmails: []
    });

    expect(result.planned.map((job) => job.selected.site.id)).toEqual(["proxy-1", "direct-1"]);
    expect(result.rejected).toEqual([
      expect.objectContaining({ site: expect.objectContaining({ id: "proxy-2" }), reason: "proxy_required_unavailable" })
    ]);
  });

  it("does not consume a proxy when the same candidate is rejected for a missing email", () => {
    const result = planProjectJobsForResources({
      requiredCount: 1,
      selectedSites: [
        selectedSite("email-blocked", { requiresEmail: true, requiresProxy: true }),
        selectedSite("proxy-runnable", { requiresProxy: true })
      ],
      targetLinks: [{ id: "target-1" }],
      activeProxies: [{ id: "proxy-endpoint-1" }],
      availableEmails: []
    });

    expect(result.planned).toEqual([
      expect.objectContaining({
        selected: expect.objectContaining({ site: expect.objectContaining({ id: "proxy-runnable" }) }),
        proxyEndpoint: { id: "proxy-endpoint-1" }
      })
    ]);
    expect(result.rejected[0]).toMatchObject({
      site: { id: "email-blocked" },
      reason: "site_account_credential_missing"
    });
  });

  it("continues imported anchor quotas from unreserved target-link slots on repeat runs", () => {
    const targetLinks = [
      { id: "https-anchor-1", anchor: "https://portal-fixture-d.example/" },
      { id: "https-anchor-2", anchor: "https://portal-fixture-d.example/" },
      { id: "domain-anchor-1", anchor: "portal-fixture-d.example" },
      { id: "domain-anchor-2", anchor: "portal-fixture-d.example" }
    ];

    expect(selectTargetLinksForNextProjectJobs({
      requiredLinks: 4,
      targetLinks,
      reservationJobs: [
        { targetLinkId: "https-anchor-1" },
        { targetLinkId: "https-anchor-2" }
      ]
    })).toEqual([
      { id: "domain-anchor-1", anchor: "portal-fixture-d.example" },
      { id: "domain-anchor-2", anchor: "portal-fixture-d.example" }
    ]);
  });

  it("keeps cycling one manual target link when requiredLinks is greater than targetLinks length", () => {
    const targetLinks = [{ id: "manual-target-1", anchor: "Brand" }];

    expect(selectTargetLinksForNextProjectJobs({
      requiredLinks: 20,
      targetLinks,
      reservationJobs: [{ targetLinkId: "manual-target-1" }]
    })).toBe(targetLinks);
  });
});

function selectedSite(
  id: string,
  overrides: {
    requiresEmail?: boolean;
    requiresProxy?: boolean;
    siteAccountCredentialId?: string;
    siteAccountCredentialEmailAccountId?: string;
  } = {}
): SelectedSite {
  return {
    site: {
      id,
      domain: `${id}.example`,
      status: "active",
      supportsAnchor: true,
      supportsDescription: true,
      requiresEmail: overrides.requiresEmail,
      requiresProxy: overrides.requiresProxy,
      automationAllowed: true,
      publicLinkClass: "strict_dofollow",
      executorType: "playwright",
      siteAccountCredentialId: overrides.siteAccountCredentialId,
      siteAccountCredentialEmailAccountId: overrides.siteAccountCredentialEmailAccountId
    },
    fallbackAction: "none"
  };
}
