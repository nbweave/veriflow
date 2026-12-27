import { describe, expect, it } from "vitest";
import { DEFAULT_AHREFS_SEO_FILTERS, buildAhrefsBatchRequest, evaluateAhrefsSeoFilters, normalizeAhrefsMetrics, readAhrefsSeoFilters } from "./ahrefs-provider";

describe("ahrefs provider helpers", () => {
  it("builds a batch-analysis request for exact URL targets", () => {
    expect(buildAhrefsBatchRequest({ urls: ["https://example.com/thread"], country: "US" })).toEqual(
      expect.objectContaining({
        country: "us",
        volume_mode: "monthly",
        output: "json",
        targets: [{ url: "https://example.com/thread", mode: "exact", protocol: "both" }]
      })
    );
  });

  it("normalizes Ahrefs batch metrics", () => {
    const metrics = normalizeAhrefsMetrics(
      {
        url: "https://example.com/",
        domain_rating: 42.5,
        url_rating: 17,
        org_traffic: 1200,
        org_cost: 300,
        org_keywords: 80,
        refdomains: 55,
        backlinks: 900,
        org_traffic_top_by_country: [["us", 1000]]
      },
      new Date("2026-07-05T00:00:00Z")
    );

    expect(metrics).toEqual(
      expect.objectContaining({
        provider: "ahrefs",
        domainRating: 42.5,
        urlRating: 17,
        organicTraffic: 1200,
        organicCost: 300,
        organicKeywords: 80,
        refDomains: 55,
        backlinks: 900,
        topCountry: "US",
        topCountryTraffic: 1000,
        fetchedAt: "2026-07-05T00:00:00.000Z"
      })
    );
  });

  it("rejects candidates below configured SEO thresholds", () => {
    const decision = evaluateAhrefsSeoFilters(
      normalizeAhrefsMetrics({
        url: "https://example.com/",
        domain_rating: 9,
        url_rating: 3,
        org_traffic: 20,
        refdomains: 1,
        backlinks: 4,
        org_traffic_top_by_country: [["br", 20]]
      }),
      {
        minDomainRating: 10,
        minOrganicTraffic: 100,
        minRefDomains: 5,
        allowedTopCountries: ["US", "GB"]
      }
    );

    expect(decision.status).toBe("rejected");
    expect(decision.reason).toBe("ahrefs_filter_failed");
    expect(decision.failed).toEqual(
      expect.arrayContaining(["domain_rating_below_threshold", "organic_traffic_below_threshold", "refdomains_below_threshold", "top_country_not_allowed"])
    );
  });

  it("uses approved Ahrefs business thresholds by default", () => {
    expect(readAhrefsSeoFilters(undefined)).toEqual({
      minDomainRating: 10,
      minUrlRating: undefined,
      minOrganicTraffic: 100,
      minRefDomains: undefined,
      minBacklinks: undefined,
      allowedTopCountries: undefined
    });

    const decision = evaluateAhrefsSeoFilters(
      normalizeAhrefsMetrics({
        url: "https://example.com/",
        domain_rating: 9,
        url_rating: 0,
        org_traffic: 99,
        refdomains: 0,
        backlinks: 0,
        org_traffic_top_by_country: [["br", 99]]
      }),
      DEFAULT_AHREFS_SEO_FILTERS
    );

    expect(decision.status).toBe("rejected");
    expect(decision.failed).toEqual(["domain_rating_below_threshold", "organic_traffic_below_threshold"]);
  });

  it("does not require UR, referring domains, backlinks, or country by default", () => {
    const decision = evaluateAhrefsSeoFilters(
      normalizeAhrefsMetrics({
        url: "https://example.com/",
        domain_rating: 10,
        org_traffic: 100,
        org_traffic_top_by_country: [["br", 100]]
      }),
      readAhrefsSeoFilters({})
    );

    expect(decision.status).toBe("accepted");
    expect(decision.failed).toEqual([]);
  });

  it("reads SEO filters from run filter JSON", () => {
    expect(
      readAhrefsSeoFilters({
        seo: {
          minDomainRating: "20",
          minUrlRating: 5,
          minOrganicTraffic: "1000",
          minRefDomains: "",
          minBacklinks: 10,
          allowedTopCountries: "US, GB DE"
        }
      })
    ).toEqual({
      minDomainRating: 20,
      minUrlRating: 5,
      minOrganicTraffic: 1000,
      minRefDomains: undefined,
      minBacklinks: 10,
      allowedTopCountries: ["US", "GB", "DE"]
    });
  });

  it("uses agreed business defaults when a run omits Ahrefs filters", () => {
    expect(readAhrefsSeoFilters({ seo: {} })).toEqual({
      minDomainRating: 10,
      minUrlRating: undefined,
      minOrganicTraffic: 100,
      minRefDomains: undefined,
      minBacklinks: undefined,
      allowedTopCountries: undefined
    });
  });

  it("allows an operator to explicitly relax a default threshold to zero", () => {
    expect(readAhrefsSeoFilters({ seo: { minDomainRating: 0, minOrganicTraffic: 0 } })).toEqual(
      expect.objectContaining({
        minDomainRating: 0,
        minOrganicTraffic: 0
      })
    );
  });
});
