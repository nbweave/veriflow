import { describe, expect, it } from "vitest";
import { assertSafeCmsProbeManifest, MANAGED_CMS_ADAPTERS } from "./managed-cms-adapter-registry";

describe("managed CMS adapter registry", () => {
  it("defines one safe read-only probe contract for every supported CMS", () => {
    expect(Object.keys(MANAGED_CMS_ADAPTERS).sort()).toEqual(["discourse", "drupal", "ghost", "joomla", "wordpress"]);
    for (const manifest of Object.values(MANAGED_CMS_ADAPTERS)) {
      expect(assertSafeCmsProbeManifest(manifest)).toBe(manifest);
      expect(manifest.probeRequests.length).toBeGreaterThan(0);
      expect(manifest.probeRequests.every((request) => ["GET", "HEAD", "OPTIONS"].includes(request.method))).toBe(true);
      expect(manifest.publishRequest.method).toBe("POST");
    }
  });

  it("keeps CMS-specific capability rules explicit", () => {
    expect(MANAGED_CMS_ADAPTERS.wordpress.publishCapabilityRule).toBe("wordpress_capabilities");
    expect(MANAGED_CMS_ADAPTERS.ghost.publishCapabilityRule).toBe("ghost_integration_contract");
    expect(MANAGED_CMS_ADAPTERS.discourse.publishCapabilityRule).toBe("discourse_response_flag");
    expect(MANAGED_CMS_ADAPTERS.joomla.publishCapabilityRule).toBe("owner_acl_attestation");
    expect(MANAGED_CMS_ADAPTERS.drupal.publishCapabilityRule).toBe("owner_acl_attestation");
  });
});
