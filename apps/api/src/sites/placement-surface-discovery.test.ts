import { describe, expect, it } from "vitest";
import {
  discoverPlacementSurfaceCandidates,
  evaluatePersistedPlacementFallbackReadiness,
  operatorSelectedRunnablePlacementSurfaceCandidate,
  PRIVATE_OR_NON_RENDERED_ABOUT_CAPABILITY,
  PRIVATE_OR_NON_RENDERED_WEBSITE_CAPABILITY,
  selectedRunnablePlacementSurfaceCandidate,
  SURFACE_VALUE_SAVED_BUT_NOT_PUBLICLY_RENDERED_REASON,
  surfaceValueSavedButNotPubliclyRenderedMessage
} from "./placement-surface-discovery";
import {
  buildAuthenticatedSurfaceCandidateCanarySchema,
  resolveAuthenticatedPlacementCanary
} from "./authenticated-placement-canary";
import { validateScenarioSchema } from "./site-scenario-schema";

describe("placement surface discovery", () => {
  it("marks a saved Website field as private-only and ranks Bio as the next write-test surface", () => {
    const analysis = commentsaSurfaceAnalysis();
    const snapshot = discoverPlacementSurfaceCandidates({
      analysis,
      siteId: "site-1",
      candidateId: "candidate-1",
      sourceJobId: "job-mapping-1",
      placement: {
        status: "placement_failed",
        placementType: "profile",
        blockerCode: SURFACE_VALUE_SAVED_BUT_NOT_PUBLICLY_RENDERED_REASON,
        compatibilityReason: SURFACE_VALUE_SAVED_BUT_NOT_PUBLICLY_RENDERED_REASON,
        placementCapability: PRIVATE_OR_NON_RENDERED_WEBSITE_CAPABILITY,
        surfaceType: "website",
        fieldSelector: "#settings-website",
        publicUrl: "https://comments-fixture-a.example/by/commentsacsppaipax/about/",
        targetUrl: "https://example.com/",
        authenticatedPersisted: true,
        publicRendered: false
      }
    });

    expect(snapshot.candidates).toEqual(expect.arrayContaining([
      expect.objectContaining({
        surfaceType: "website",
        fieldSelector: "#settings-website",
        status: "privately_saved_only",
        blockerCode: SURFACE_VALUE_SAVED_BUT_NOT_PUBLICLY_RENDERED_REASON,
        blockerDetails: "Website сохранён, но содержимое не отображается публично",
        placementCapability: PRIVATE_OR_NON_RENDERED_WEBSITE_CAPABILITY,
        targetUrl: "https://example.com/",
        authenticatedPersisted: true,
        publicRendered: false
      }),
      expect.objectContaining({
        surfaceType: "about",
        fieldSelector: "#settings-bio",
        saveSelector: ".button-padding-wider",
        publicUrl: "https://comments-fixture-a.example/by/commentsacsppaipax/about/",
        status: "requires_write_test"
      })
    ]));
    expect(snapshot.candidates[0]).toMatchObject({
      surfaceType: "about",
      status: "requires_write_test"
    });
  });

  it("keeps persisted fallback blocked while another public-capable surface remains", () => {
    const analysis = commentsaSurfaceAnalysis();
    const readiness = evaluatePersistedPlacementFallbackReadiness({
      analysis,
      placement: {
        status: "placement_failed",
        placementType: "profile",
        blockerCode: SURFACE_VALUE_SAVED_BUT_NOT_PUBLICLY_RENDERED_REASON,
        compatibilityReason: SURFACE_VALUE_SAVED_BUT_NOT_PUBLICLY_RENDERED_REASON,
        placementCapability: PRIVATE_OR_NON_RENDERED_WEBSITE_CAPABILITY,
        surfaceType: "website",
        fieldSelector: "#settings-website",
        publicUrl: "https://comments-fixture-a.example/by/commentsacsppaipax/about/",
        targetUrl: "https://example.com/",
        authenticatedPersisted: true,
        publicRendered: false
      }
    });

    expect(readiness.canUsePersistedFallback).toBe(false);
    expect(readiness.publicCandidatesRemaining).toEqual(expect.arrayContaining([
      expect.objectContaining({ surfaceType: "about", fieldSelector: "#settings-bio" })
    ]));
    expect(readiness.persistedFallbackCandidate).toMatchObject({ surfaceType: "website" });
  });

  it("keeps About as a public candidate when Website is private but About has public HTML evidence", () => {
    const base = {
      ...commentsaSurfaceAnalysis(),
      placementSurfaceEvidence: {
        surfaces: [
          {
            surfaceType: "about",
            publicUrl: "https://comments-fixture-a.example/by/commentsacsppaipax/about/",
            htmlContainsTarget: true,
            cleanContext: true
          }
        ]
      }
    };
    const readiness = evaluatePersistedPlacementFallbackReadiness({
      analysis: base,
      placement: {
        status: "placement_failed",
        placementType: "profile",
        blockerCode: SURFACE_VALUE_SAVED_BUT_NOT_PUBLICLY_RENDERED_REASON,
        compatibilityReason: SURFACE_VALUE_SAVED_BUT_NOT_PUBLICLY_RENDERED_REASON,
        placementCapability: PRIVATE_OR_NON_RENDERED_WEBSITE_CAPABILITY,
        surfaceType: "website",
        fieldSelector: "#settings-website",
        publicUrl: "https://comments-fixture-a.example/by/commentsacsppaipax/about/",
        targetUrl: "https://example.com/",
        authenticatedPersisted: true,
        publicRendered: false
      }
    });

    expect(readiness.canUsePersistedFallback).toBe(false);
    expect(readiness.publicCandidatesRemaining[0]).toMatchObject({
      surfaceType: "about",
      status: "publicly_rendered"
    });
  });

  it("allows persisted fallback and prefers the selected saved About surface after public candidates are exhausted", () => {
    const base = commentsaSurfaceAnalysis();
    const websitePrivate = discoverPlacementSurfaceCandidates({
      analysis: base,
      placement: {
        status: "placement_failed",
        placementType: "profile",
        blockerCode: SURFACE_VALUE_SAVED_BUT_NOT_PUBLICLY_RENDERED_REASON,
        compatibilityReason: SURFACE_VALUE_SAVED_BUT_NOT_PUBLICLY_RENDERED_REASON,
        placementCapability: PRIVATE_OR_NON_RENDERED_WEBSITE_CAPABILITY,
        surfaceType: "website",
        fieldSelector: "#settings-website",
        publicUrl: "https://comments-fixture-a.example/by/commentsacsppaipax/about/",
        targetUrl: "https://example.com/",
        authenticatedPersisted: true,
        publicRendered: false
      }
    });
    const about = websitePrivate.candidates.find((candidate) => candidate.surfaceType === "about");
    const analysis = {
      ...base,
      placementSurfaceDiscovery: {
        ...websitePrivate,
        selectedCandidateId: about?.id
      }
    };
    const readiness = evaluatePersistedPlacementFallbackReadiness({
      analysis,
      placement: {
        status: "placement_failed",
        placementType: "profile",
        blockerCode: SURFACE_VALUE_SAVED_BUT_NOT_PUBLICLY_RENDERED_REASON,
        compatibilityReason: SURFACE_VALUE_SAVED_BUT_NOT_PUBLICLY_RENDERED_REASON,
        placementCapability: PRIVATE_OR_NON_RENDERED_ABOUT_CAPABILITY,
        selectedSurfaceCandidateId: about?.id,
        surfaceType: "about",
        fieldSelector: "#settings-bio",
        publicUrl: "https://comments-fixture-a.example/by/commentsacsppaipax/about/",
        targetUrl: "https://example.com/",
        authenticatedPersisted: true,
        publicRendered: false
      }
    });

    expect(readiness.publicCandidatesExhausted).toBe(true);
    expect(readiness.canUsePersistedFallback).toBe(true);
    expect(readiness.persistedFallbackCandidate).toMatchObject({
      surfaceType: "about",
      fieldSelector: "#settings-bio"
    });
  });

  it("marks a saved About field as private-only without reusing Website blocker semantics", () => {
    const base = commentsaSurfaceAnalysis();
    const websitePrivate = discoverPlacementSurfaceCandidates({
      analysis: base,
      placement: {
        status: "placement_failed",
        placementType: "profile",
        blockerCode: SURFACE_VALUE_SAVED_BUT_NOT_PUBLICLY_RENDERED_REASON,
        compatibilityReason: SURFACE_VALUE_SAVED_BUT_NOT_PUBLICLY_RENDERED_REASON,
        placementCapability: PRIVATE_OR_NON_RENDERED_WEBSITE_CAPABILITY,
        surfaceType: "website",
        fieldSelector: "#settings-website",
        publicUrl: "https://comments-fixture-a.example/by/commentsacsppaipax/about/",
        targetUrl: "https://example.com/",
        authenticatedPersisted: true,
        publicRendered: false
      }
    });
    const about = websitePrivate.candidates.find((candidate) => candidate.surfaceType === "about");
    const analysis = {
      ...base,
      placementSurfaceDiscovery: {
        ...websitePrivate,
        selectedCandidateId: about?.id
      }
    };

    const snapshot = discoverPlacementSurfaceCandidates({
      analysis,
      placement: {
        status: "placement_failed",
        placementType: "profile",
        blockerCode: SURFACE_VALUE_SAVED_BUT_NOT_PUBLICLY_RENDERED_REASON,
        compatibilityReason: SURFACE_VALUE_SAVED_BUT_NOT_PUBLICLY_RENDERED_REASON,
        placementCapability: PRIVATE_OR_NON_RENDERED_ABOUT_CAPABILITY,
        selectedSurfaceCandidateId: about?.id,
        surfaceType: "about",
        fieldSelector: "#settings-bio",
        publicUrl: "https://comments-fixture-a.example/by/commentsacsppaipax/about/",
        targetUrl: "https://example.com/",
        authenticatedPersisted: true,
        publicRendered: false
      }
    });

    expect(snapshot.selectedCandidateId).toBeNull();
    expect(snapshot.candidates).toEqual(expect.arrayContaining([
      expect.objectContaining({
        surfaceType: "website",
        fieldSelector: "#settings-website",
        status: "privately_saved_only",
        blockerCode: SURFACE_VALUE_SAVED_BUT_NOT_PUBLICLY_RENDERED_REASON,
        placementCapability: PRIVATE_OR_NON_RENDERED_WEBSITE_CAPABILITY
      }),
      expect.objectContaining({
        surfaceType: "about",
        fieldSelector: "#settings-bio",
        status: "privately_saved_only",
        blockerCode: SURFACE_VALUE_SAVED_BUT_NOT_PUBLICLY_RENDERED_REASON,
        blockerDetails: "About сохранён, но содержимое не отображается публично",
        placementCapability: PRIVATE_OR_NON_RENDERED_ABOUT_CAPABILITY,
        targetUrl: "https://example.com/",
        authenticatedPersisted: true,
        publicRendered: false
      })
    ]));
    expect(selectedRunnablePlacementSurfaceCandidate({ ...analysis, placementSurfaceDiscovery: snapshot })).toBeNull();
    expect(surfaceValueSavedButNotPubliclyRenderedMessage("about")).toBe("About сохранён, но содержимое не отображается публично");
  });

  it("builds a selected Bio surface canary without writing the private Website field again", () => {
    const base = commentsaSurfaceAnalysis();
    const snapshot = discoverPlacementSurfaceCandidates({
      analysis: base,
      placement: {
        status: "placement_failed",
        placementType: "profile",
        compatibilityReason: SURFACE_VALUE_SAVED_BUT_NOT_PUBLICLY_RENDERED_REASON,
        placementCapability: PRIVATE_OR_NON_RENDERED_WEBSITE_CAPABILITY,
        surfaceType: "website",
        fieldSelector: "#settings-website",
        publicUrl: "https://comments-fixture-a.example/by/commentsacsppaipax/about/",
        targetUrl: "https://example.com/"
      }
    });
    const about = snapshot.candidates.find((candidate) => candidate.surfaceType === "about");
    const analysis = {
      ...base,
      placementSurfaceDiscovery: {
        ...snapshot,
        selectedCandidateId: about?.id
      },
      sitePreparation: {
        placement: {
          status: "placement_failed",
          placementType: "profile",
          compatibilityReason: SURFACE_VALUE_SAVED_BUT_NOT_PUBLICLY_RENDERED_REASON,
          placementCapability: PRIVATE_OR_NON_RENDERED_WEBSITE_CAPABILITY,
          selectedSurfaceCandidateId: about?.id
        }
      }
    };
    const surface = operatorSelectedRunnablePlacementSurfaceCandidate(analysis);
    const schema = buildAuthenticatedSurfaceCandidateCanarySchema(analysis, "https://comments-fixture-a.example/");

    expect(surface).toMatchObject({
      surfaceType: "about",
      fieldSelector: "#settings-bio"
    });
    expect(schema?.steps).toEqual(expect.arrayContaining([
      { action: "goto", url: "https://comments-fixture-a.example/home/settings/profile/" },
      { action: "fill", selector: "#settings-bio", value: "{{description}}\n\n{{plainUrl}}" },
      { action: "click", selector: ".button-padding-wider" },
      { action: "goto", url: "https://comments-fixture-a.example/by/commentsacsppaipax/about/" },
      { action: "saveCurrentUrl", saveAs: "placedUrl" }
    ]));
    expect(schema).toMatchObject({ requiresCleanPublicVerification: true });
    expect(JSON.stringify(schema)).not.toContain("#settings-website");
    expect(JSON.stringify(schema)).not.toContain("assertPageContains");
    expect(validateScenarioSchema(schema!)).toEqual([]);
    expect(resolveAuthenticatedPlacementCanary({
      analysis,
      draftSchema: null,
      siteUrl: "https://comments-fixture-a.example/"
    })?.schema).toMatchObject({
      placementSurfaceCandidateId: surface?.id
    });
  });

  it("does not build a surface canary from ranking when the operator has not selected a surface", () => {
    const analysis = {
      ...commentsaSurfaceAnalysis(),
      sitePreparation: {
        placement: {
          status: "placement_failed",
          placementType: "profile",
          compatibilityReason: SURFACE_VALUE_SAVED_BUT_NOT_PUBLICLY_RENDERED_REASON,
          placementCapability: PRIVATE_OR_NON_RENDERED_WEBSITE_CAPABILITY,
          surfaceType: "website",
          fieldSelector: "#settings-website",
          publicUrl: "https://comments-fixture-a.example/by/commentsacsppaipax/about/"
        }
      }
    };

    expect(selectedRunnablePlacementSurfaceCandidate(analysis)?.surfaceType).toBe("about");
    expect(operatorSelectedRunnablePlacementSurfaceCandidate(analysis)).toBeNull();
    expect(buildAuthenticatedSurfaceCandidateCanarySchema(analysis, "https://comments-fixture-a.example/")).toBeNull();
  });

  it("does not rank a surface that is visible only in authenticated navigation", () => {
    const snapshot = discoverPlacementSurfaceCandidates({
      analysis: commentsaSurfaceAnalysis({
        authenticatedMapping: {
          status: "mapped",
          evidence: {
            url: "https://comments-fixture-a.example/home/settings/profile/",
            fields: [
              { tag: "input", type: "text", name: "about", label: "Biography", selector: "#settings-bio" },
              { tag: "input", type: "text", name: "url", label: "Website", selector: "#settings-website" }
            ],
            navigation: [
              { selector: ".nav__lnk", text: "Profile", href: "https://comments-fixture-a.example/home/settings/profile/" },
              { selector: ".button-padding-wider", text: "Save" }
            ]
          }
        },
        authenticatedPlacementMap: {
          navigation: [
            { selector: ".nav__lnk", text: "Profile", href: "https://comments-fixture-a.example/home/settings/profile/" },
            { selector: ".button-padding-wider", text: "Save" }
          ]
        }
      })
    });

    expect(snapshot.selectedCandidateId).toBeNull();
    expect(snapshot.candidates.every((candidate) => candidate.status !== "requires_write_test")).toBe(true);
  });

  it("keeps public API-only evidence out of runnable placement contracts", () => {
    const analysis = {
      ...commentsaSurfaceAnalysis(),
      placementSurfaceEvidence: {
        surfaces: [
          {
            surfaceType: "about",
            publicUrl: "https://comments-fixture-a.example/by/commentsacsppaipax/about/",
            apiContainsTarget: true,
            htmlContainsTarget: false
          }
        ]
      }
    };
    const snapshot = discoverPlacementSurfaceCandidates({ analysis });

    expect(snapshot.candidates).toEqual(expect.arrayContaining([
      expect.objectContaining({
        surfaceType: "about",
        status: "public_api_only"
      })
    ]));
    expect(selectedRunnablePlacementSurfaceCandidate(analysis)?.surfaceType).toBe("website");
  });

  it("treats public HTML evidence as publicly rendered while still requiring clean-context evidence", () => {
    const analysis = {
      ...commentsaSurfaceAnalysis(),
      placementSurfaceEvidence: {
        surfaces: [
          {
            surfaceType: "about",
            publicUrl: "https://comments-fixture-a.example/by/commentsacsppaipax/about/",
            htmlContainsTarget: true,
            cleanContext: true
          }
        ]
      }
    };
    const snapshot = discoverPlacementSurfaceCandidates({ analysis });

    expect(snapshot.candidates).toEqual(expect.arrayContaining([
      expect.objectContaining({
        surfaceType: "about",
        status: "publicly_rendered"
      })
    ]));
  });
});

function commentsaSurfaceAnalysis(override: Record<string, unknown> = {}) {
  const base = {
    registrationMap: {
      mode: "registration",
      registrationUrl: "https://comments-fixture-a.example/profile/signup/",
      fields: {
        username: { selector: "input[name='display_name']", source: "detected" },
        email: { selector: "input[name='email']", source: "detected" },
        password: { selector: "input[name='password']", source: "detected" }
      },
      submit: { selector: "#signup-button", evidence: ["form id=login-form"] }
    },
    registrationProbe: {
      status: "registered",
      assignedUsername: "commentsacsppaipax",
      profileUrl: "https://comments-fixture-a.example/home/notifications/",
      evidence: {
        url: "https://comments-fixture-a.example/home/notifications/"
      }
    },
    authenticatedMapping: {
      status: "mapped",
      completedAt: "2026-07-20T12:00:00.000Z",
      evidence: {
        url: "https://comments-fixture-a.example/home/settings/profile/",
        fields: [
          { tag: "input", type: "text", name: "about", label: "Biography", selector: "#settings-bio" },
          { tag: "input", type: "text", name: "url", label: "Website", selector: "#settings-website" }
        ],
        navigation: [
          { selector: ".nav__lnk", text: "", href: "https://comments-fixture-a.example/by/commentsacsppaipax/" },
          { selector: ".button-padding-wider", text: "Save" }
        ]
      }
    },
    authenticatedPlacementMap: {
      status: "selectors_observed",
      profileUrl: "https://comments-fixture-a.example/home/settings/profile/",
      fields: {
        description: { selector: "#settings-bio", name: "about", label: "Biography", source: "authenticated_evidence" },
        link: { selector: "#settings-website", name: "url", label: "Website", source: "authenticated_evidence" }
      },
      controls: {
        submit: { selector: ".button-padding-wider", text: "Save", source: "authenticated_evidence" }
      },
      navigation: [
        { selector: ".nav__lnk", href: "https://comments-fixture-a.example/by/commentsacsppaipax/" },
        { selector: ".button-padding-wider", text: "Save" }
      ]
    }
  };
  return {
    ...base,
    ...override,
    authenticatedMapping: {
      ...base.authenticatedMapping,
      ...(override.authenticatedMapping as Record<string, unknown> | undefined)
    },
    authenticatedPlacementMap: {
      ...base.authenticatedPlacementMap,
      ...(override.authenticatedPlacementMap as Record<string, unknown> | undefined)
    }
  };
}
