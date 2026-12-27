import { describe, expect, it, vi } from "vitest";
import {
  mergeLearningPreflightAnalysis,
  mapWithConcurrency,
  assertDurableNodebbRegistrationObservation,
  mergeHistoricalPublicExampleWarnings,
  isRegistrationProbeEligible,
  shouldResetRegistrationCaptchaCooldown,
  shouldResetRegistrationPreSubmitCooldown,
  isFamilyPreflightBlocked,
  markFamilyPreflightBlocked,
  buildCurrentRegistrationProbeSchema,
  extractLearningExamples,
  publicExampleFailurePreflight,
  resolvePreflightEntryUrl,
  resolveAuthenticatedMappingTimeoutSeconds,
  resolveAuthenticatedMappingEmailAccountIdTx,
  freshAuthenticatedPlacementCampaignCounters,
  isKnownUsableAuthenticatedSurface,
  isLocalDeterministicRegistrationCaptcha,
  selectCurrentDomainRepresentatives,
  selectFamilyFirstPreflightCandidates,
  shouldRecoverViableCandidateCooldown,
  SiteLearningService
} from "./site-learning.service";
import { withSiteCandidateAdmissionMetadata } from "./site-candidate-admission-metadata";
import { deriveAuthenticatedLoginAutomationDisposition } from "./authenticated-login-audit-disposition";
import { exactNodebbRegistrationFamilyContract } from "./nodebb-family-contract";
import { exactForumPublicProfileGate } from "./forum-public-profile-preflight";
import { buildRegistrationProbeSchemaFromAnalysis } from "./registration-probe";

describe("extractLearningExamples", () => {
  it("keeps both workbook public-example formats for family placement classification", () => {
    expect(extractLearningExamples({
      workbookInstructionEvidence: {
        publicUrlExamples: ["https://dle.example/user/workbook-owner/"]
      },
      registrationMap: {
        discoveredEntryLinks: [
          { url: "https://social.example/read-blog/42", evidence: "linkbuilding_workbook_public_example" },
          { url: "https://ignored.example/register", evidence: "registration_link" }
        ]
      }
    }, null)).toEqual([
      "https://dle.example/user/workbook-owner/",
      "https://social.example/read-blog/42"
    ]);
  });
});

describe("authenticated placement campaign", () => {
  it("starts a fresh one-run strict campaign for every repaired scenario version", () => {
    expect(freshAuthenticatedPlacementCampaignCounters()).toEqual({
      requestedTests: 1,
      queuedTests: 1,
      passedTests: 0,
      failedTests: 0,
      manualReviewTests: 0
    });
  });
});

describe("authenticated usable public surface", () => {
  it("keeps an exact current read-blog nofollow result out of another learning wave", () => {
    expect(isKnownUsableAuthenticatedSurface({
      site: {
        publicLinkClass: "public_nofollow",
        publicLinkSourceJobId: "job-read-blog"
      },
      scenario: {
        schema: {
          authenticatedPlacementCanaryMode: "read_blog_content"
        },
        lastSmokeJobId: "job-read-blog",
        lastSmokeStatus: "succeeded"
      }
    })).toBe(true);
  });

  it("does not quarantine an unlinked historical job", () => {
    expect(isKnownUsableAuthenticatedSurface({
      site: {
        publicLinkClass: "public_nofollow",
        publicLinkSourceJobId: "newer-job"
      },
      scenario: {
        schema: {
          authenticatedPlacementCanaryMode: "read_blog_content"
        },
        lastSmokeJobId: "older-job",
        lastSmokeStatus: "succeeded"
      }
    })).toBe(false);
  });

  it("recognizes the legacy Chatter-style executed read-blog schema", () => {
    expect(isKnownUsableAuthenticatedSurface({
      site: {
        publicLinkClass: "public_nofollow",
        publicLinkSourceJobId: "job-legacy"
      },
      scenario: {
        schema: {
          placementRecipe: { fingerprint: "read_blog_family:content", placementType: "content" },
          steps: [{ action: "followPlacementInstructions" }]
        },
        lastSmokeJobId: "job-legacy",
        lastSmokeStatus: "succeeded"
      }
    })).toBe(true);
  });

  it("quarantines the current failed read-blog scenario when the site source still references an older profile job", () => {
    expect(isKnownUsableAuthenticatedSurface({
      site: {
        publicLinkClass: "public_nofollow",
        publicLinkSourceJobId: "older-profile-job"
      },
      scenario: {
        schema: {
          steps: [
            { action: "fillTinyMceEditor" },
            { action: "fillMappedReadBlogTags" },
            { action: "uploadNeutralReadBlogThumbnail" }
          ]
        },
        lastSmokeJobId: "current-read-blog-job",
        lastSmokeStatus: "failed",
        lastSmokeMessage: "Placed URL publicly renders the target link with nofollow/ugc/sponsored rel"
      }
    })).toBe(true);
  });

  it("uses structured delayed non-indexable evidence from a sibling scenario", () => {
    expect(isKnownUsableAuthenticatedSurface({
      site: {
        publicLinkClass: "public_nofollow",
        scenarios: [{
          schema: { authenticatedPlacementCanaryMode: "read_blog_content" },
          lastSmokeJobId: "delayed-job",
          lastSmokeStatus: "succeeded",
          lastSmokeMessage: "Delayed verification canonical is not self-referential"
        }],
        placements: [{ jobId: "delayed-job", publicLinkClass: "non_indexable" }]
      },
      scenario: {
        schema: { authenticatedPlacementCanaryMode: "read_blog_content" },
        lastSmokeJobId: null,
        lastSmokeStatus: null
      }
    })).toBe(true);
  });

  it("does not quarantine a different proposed surface", () => {
    expect(isKnownUsableAuthenticatedSurface({
      site: {
        publicLinkClass: "public_nofollow",
        scenarios: [{
          schema: { authenticatedPlacementCanaryMode: "read_blog_content" },
          lastSmokeJobId: "read-blog-job",
          lastSmokeStatus: "failed",
          lastSmokeMessage: "Placed URL publicly renders the target link with nofollow/ugc/sponsored rel"
        }]
      },
      scenario: {
        schema: { authenticatedPlacementCanaryMode: "ossn_content" },
        lastSmokeJobId: null,
        lastSmokeStatus: null
      }
    })).toBe(false);
  });
});

describe("authenticated mapping timeout", () => {
  it("allows the exact fresh-login recovery enough time to receive its e-mail code", () => {
    expect(resolveAuthenticatedMappingTimeoutSeconds({
      registrationProbe: { registrationAdapter: "captcha_registration_fresh_login_resume_v1" }
    })).toBe(300);
    expect(resolveAuthenticatedMappingTimeoutSeconds({ registrationProbe: {} })).toBe(120);
  });
});

function candidate(id: string, score?: number) {
  return {
    id,
    domain: `${id}.example.com`,
    url: `https://${id}.example.com/register`,
    analysis: score === undefined ? {} : {
      platform: "buddypress",
      email: true,
      password: true,
      learningPreflight: {
        version: 1,
        status: "viable",
        score,
        checkedAt: new Date().toISOString(),
        reason: "test",
        signals: ["registration_form"]
      }
    },
    draftSchema: null,
    status: "added",
    testStatus: "not_started",
    reason: null,
    failedTests: 0,
    manualReviewTests: 0,
    siteId: `site-${id}`,
    site: { status: "manual_review", disabledUntil: null, requiresCaptcha: false },
    scenario: { status: "draft", schema: { placementRecipe: { placementType: "profile" } } }
  };
}

describe("SiteLearningService staged coordinator", () => {
  it("derives the learning stage for a single UI candidate instead of assuming stage four", async () => {
    const value = {
      ...coordinatorCandidate(),
      scenario: { schema: { placementRecipe: { placementType: "profile" } } }
    };
    const prisma = {
      siteIntakeCandidate: { findUnique: vi.fn().mockResolvedValue(value) }
    };
    const service = new SiteLearningService(prisma as never);
    const coordinate = vi.spyOn(service, "coordinateStagedAdmission").mockResolvedValue({ stage: 2 } as never);

    await service.coordinateSingleCandidateAdmission(value.id);

    expect(coordinate).toHaveBeenCalledWith(expect.objectContaining({
      stage: 2,
      candidateIds: [value.id],
      dryRun: false,
      allowPlacementWrites: false
    }));
  });

  it("plans only candidates from the requested learning stage", async () => {
    const value = coordinatorCandidate();
    const stageTwo = {
      ...value,
      scenario: { schema: { placementRecipe: { placementType: "profile" } } }
    };
    const prisma = {
      siteIntakeCandidate: { findMany: vi.fn().mockResolvedValue([stageTwo]) },
      job: { findMany: vi.fn().mockResolvedValue([]) }
    };
    const service = new SiteLearningService(prisma as never);

    const result = await service.coordinateStagedAdmission({ stage: 4, candidateIds: [value.id], limit: 1 });

    expect(result).toMatchObject({ stage: 4, scanned: 0, selected: [], summary: {} });
  });

  it("excludes a non-ready authenticated-login audit disposition from automatic admission", async () => {
    const raw = coordinatorCandidate();
    const value = {
      ...raw,
      analysis: {
        ...raw.analysis,
        automationDisposition: deriveAuthenticatedLoginAutomationDisposition({
          exactContractProved: false,
          exactContractPersisted: false,
          reason: "captcha_or_bot",
          observedAt: "2026-07-18T12:00:00.000Z",
          analyzerVersion: "authenticated-login-contract-backfill-v1",
          observationHash: `sha256:${"a".repeat(64)}`,
          captchaDetected: true
        })
      }
    };
    const prisma = {
      siteIntakeCandidate: { findMany: vi.fn().mockResolvedValue([value]) },
      job: { findMany: vi.fn().mockResolvedValue([]) }
    };
    const service = new SiteLearningService(prisma as never);

    const result = await service.coordinateStagedAdmission({ candidateIds: [value.id], limit: 1 });

    expect(result).toMatchObject({ scanned: 0, selected: [], summary: {} });
  });

  it("is dry-run by default and performs no mutation", async () => {
    const value = coordinatorCandidate();
    const update = vi.fn();
    const prisma = {
      siteIntakeCandidate: { findMany: vi.fn().mockResolvedValue([value]), update },
      job: { findMany: vi.fn().mockResolvedValue([]) }
    };
    const service = new SiteLearningService(prisma as never);

    const result = await service.coordinateStagedAdmission({ candidateIds: [value.id], limit: 1 });

    expect(result).toMatchObject({
      dryRun: true,
      scanned: 1,
      selected: [{ candidateId: value.id, action: "refresh_metadata" }],
      safety: { oneStagePerCandidate: true, placementWritesAllowed: false }
    });
    expect(update).not.toHaveBeenCalled();
  });

  it("executes only the allocated metadata stage in one run", async () => {
    const value = coordinatorCandidate();
    const update = vi.fn().mockResolvedValue({});
    const prisma = {
      siteIntakeCandidate: { findMany: vi.fn().mockResolvedValue([value]), update },
      job: { findMany: vi.fn().mockResolvedValue([]) }
    };
    const service = new SiteLearningService(prisma as never);

    const result = await service.coordinateStagedAdmission({
      dryRun: false,
      candidateIds: [value.id],
      limit: 1,
      budget: { metadata: 1, preflight: 0, registrations: 0, captchaRegistrations: 0, mappings: 0, placementCanaries: 0, queuedJobs: 0 }
    });

    expect(update).toHaveBeenCalledOnce();
    expect(result).toMatchObject({
      executed: [{ action: "refresh_metadata", candidateIds: [value.id], result: { updated: true } }],
      errors: []
    });
  });

  it("does not plan a duplicate while a staged job is active", async () => {
    const raw = coordinatorCandidate();
    const value = {
      ...raw,
      analysis: withSiteCandidateAdmissionMetadata(raw.analysis, {
        siteUrl: raw.url,
        scenarioSchema: raw.scenario.schema
      })
    };
    const prisma = {
      siteIntakeCandidate: { findMany: vi.fn().mockResolvedValue([value]) },
      job: { findMany: vi.fn().mockResolvedValue([{ selectionReason: `scenario_smoke:x;registration_probe:${value.id}` }]) }
    };
    const service = new SiteLearningService(prisma as never);

    const result = await service.coordinateStagedAdmission({ candidateIds: [value.id], limit: 1 });

    expect(result).toMatchObject({ summary: { in_flight: 1 }, selected: [] });
  });

  it("requires complete explicit input before placement writes can be enabled", async () => {
    const service = new SiteLearningService({} as never);
    await expect(service.coordinateStagedAdmission({ allowPlacementWrites: true })).rejects.toThrow("targetUrl must be an absolute public HTTP(S) URL");
  });

  it("reports paid CAPTCHA opt-in and keeps its budget independent", async () => {
    const prisma = {
      siteIntakeCandidate: { findMany: vi.fn().mockResolvedValue([]) },
      job: { findMany: vi.fn().mockResolvedValue([]) }
    };
    const service = new SiteLearningService(prisma as never);

    const result = await service.coordinateStagedAdmission({
      allowCaptcha: true,
      captchaProvider: "capguru",
      budget: { captchaRegistrations: 0 }
    });

    expect(result).toMatchObject({
      dryRun: true,
      budgets: { captchaRegistrations: 0 },
      safety: {
        captchaDefaultOff: true,
        captchaAutomationEnabled: true,
        paidCaptchaOptIn: true,
        captchaProvider: "capguru",
        captchaRegistrationBudget: 0
      }
    });
  });

  it("rejects an unknown staged CAPTCHA provider before querying candidates", async () => {
    const service = new SiteLearningService({} as never);
    await expect(service.coordinateStagedAdmission({ allowCaptcha: true, captchaProvider: "other" as never }))
      .rejects.toThrow("captchaProvider must be capmonster, capguru or rucaptcha");
  });

  it("rejects sprint coordinator timeouts above the ten-minute domain cap", async () => {
    const service = new SiteLearningService({} as never);
    await expect(service.coordinateStagedAdmission({ timeoutSeconds: 601 }))
      .rejects.toThrow("timeoutSeconds must be an integer from 30 to 600");
  });

  it("passes explicit CAPTCHA opt-in and provider to the health-checked registration queue", async () => {
    const raw = coordinatorCaptchaCandidate();
    const value = {
      ...raw,
      analysis: withSiteCandidateAdmissionMetadata(raw.analysis, {
        siteUrl: raw.url,
        scenarioSchema: raw.scenario.schema,
        siteRequiresCaptcha: true
      })
    };
    const prisma = {
      siteIntakeCandidate: { findMany: vi.fn().mockResolvedValue([value]) },
      job: { findMany: vi.fn().mockResolvedValue([]) }
    };
    const service = new SiteLearningService(prisma as never);
    const queueRegistrationProbes = vi.spyOn(service, "queueRegistrationProbes").mockResolvedValue({ queued: [] } as never);

    await service.coordinateStagedAdmission({
      dryRun: false,
      allowCaptcha: true,
      captchaProvider: "capmonster",
      timeoutSeconds: 600,
      candidateIds: [value.id],
      limit: 1,
      budget: {
        metadata: 0,
        preflight: 0,
        registrations: 0,
        captchaRegistrations: 1,
        mappings: 0,
        placementCanaries: 0,
        queuedJobs: 1
      }
    });

    expect(queueRegistrationProbes).toHaveBeenCalledWith(expect.objectContaining({
      candidateIds: [value.id],
      allowCaptcha: true,
      captchaProvider: "capmonster",
      timeoutSeconds: 600,
      retryFailed: true
    }));
  });
});

describe("SiteLearningService authenticated mapping wave", () => {
  it("reuses the exact Sprint500 site credential when no legacy registration Job exists", async () => {
    const jobFindFirst = vi.fn().mockResolvedValue(null);
    const credentialFindFirst = vi.fn().mockResolvedValue({ emailAccountId: "email-sprint500" });

    await expect(resolveAuthenticatedMappingEmailAccountIdTx({
      job: { findFirst: jobFindFirst },
      siteAccountCredential: { findFirst: credentialFindFirst }
    } as never, {
      id: "candidate-sprint500",
      site: { id: "site-sprint500" },
      analysis: {
        registrationProbe: { status: "registered" },
        sprint500Registration: {
          status: "registered",
          emailAccountId: "email-sprint500"
        }
      }
    })).resolves.toBe("email-sprint500");

    expect(credentialFindFirst).toHaveBeenCalledWith({
      where: {
        siteId: "site-sprint500",
        emailAccountId: "email-sprint500"
      },
      select: { emailAccountId: true }
    });
  });

  it("is dry-run by default and selects only an untouched succeeded registration", async () => {
    const ready = registeredMappingCandidate("ready");
    const previouslyMapped = registeredMappingCandidate("mapped", {
      authenticatedMapping: { status: "failed", reason: "old selector" }
    });
    const prisma = {
      siteIntakeCandidate: { findMany: vi.fn().mockResolvedValue([ready, previouslyMapped]) },
      siteAccountCredential: { findMany: vi.fn().mockResolvedValue([]) },
      job: {
        findMany: vi.fn()
          .mockResolvedValueOnce([
            { selectionReason: `scenario_smoke:registration;registration_probe:${ready.id}` },
            { selectionReason: `scenario_smoke:registration;registration_probe:${previouslyMapped.id}` }
          ])
          .mockResolvedValueOnce([])
      }
    };
    const service = new SiteLearningService(prisma as never);
    const enqueue = vi.spyOn(service, "queueAuthenticatedMappings");

    const result = await service.runAuthenticatedMappingWave({ candidateIds: [ready.id, previouslyMapped.id] });

    expect(result).toMatchObject({
      dryRun: true,
      selected: [{ candidateId: ready.id, action: "ready" }],
      safety: {
        registrationMustHaveSucceeded: true,
        firstMappingAttemptOnly: true,
        neverRetriesRegistration: true,
        writesDisabled: expect.stringContaining("no target URL")
      }
    });
    expect(result.skipped).toEqual(expect.arrayContaining([
      expect.objectContaining({ candidateId: previouslyMapped.id, reason: expect.stringContaining("already has status failed") })
    ]));
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("executes a bounded wave only through the strict first-attempt queue", async () => {
    const ready = registeredMappingCandidate("ready");
    const prisma = {
      siteIntakeCandidate: { findMany: vi.fn().mockResolvedValue([ready]) },
      siteAccountCredential: { findMany: vi.fn().mockResolvedValue([]) },
      job: {
        findMany: vi.fn()
          .mockResolvedValueOnce([{ selectionReason: `registration_probe:${ready.id}` }])
          .mockResolvedValueOnce([])
      }
    };
    const service = new SiteLearningService(prisma as never);
    const enqueue = vi.spyOn(service, "queueAuthenticatedMappings").mockResolvedValue({ queued: [] } as never);

    const result = await service.runAuthenticatedMappingWave({ dryRun: false, candidateIds: [ready.id], limit: 1 });

    expect(enqueue).toHaveBeenCalledWith({
      candidateIds: [ready.id],
      limit: 1,
      firstAttemptOnly: true
    });
    expect(result).toMatchObject({ dryRun: false, execution: { queued: [] } });
  });

  it("accepts an untouched successful Sprint500 registration with its durable site credential", async () => {
    const ready = {
      ...registeredMappingCandidate("sprint500-ready", {
        sprint500Registration: {
          status: "registered",
          emailAccountId: "email-sprint500"
        }
      }),
      siteId: "site-sprint500"
    };
    const prisma = {
      siteIntakeCandidate: { findMany: vi.fn().mockResolvedValue([ready]) },
      siteAccountCredential: {
        findMany: vi.fn().mockResolvedValue([
          { siteId: ready.siteId, emailAccountId: "email-sprint500" }
        ])
      },
      job: {
        findMany: vi.fn()
          .mockResolvedValueOnce([])
          .mockResolvedValueOnce([])
      }
    };
    const service = new SiteLearningService(prisma as never);

    const result = await service.runAuthenticatedMappingWave({
      candidateIds: [ready.id],
      limit: 1
    });

    expect(result.selected).toEqual([
      expect.objectContaining({ candidateId: ready.id, action: "ready" })
    ]);
  });
});

function coordinatorCandidate() {
  const id = "coordinator-candidate";
  return {
    id,
    domain: "coordinator.example",
    url: "https://coordinator.example/",
    analysis: {
      registrationMap: {
        mode: "registration",
        registrationUrl: "https://coordinator.example/register",
        fields: {
          email: { selector: "#email", source: "detected" },
          password: { selector: "#password", source: "detected" }
        },
        submit: { evidence: ["form id=register"] },
        blockers: []
      },
      capabilities: { registrationFormDetected: true }
    },
    draftSchema: null,
    queuedTests: 0,
    updatedAt: new Date(),
    status: "added",
    siteId: "site-coordinator",
    scenarioId: "scenario-coordinator",
    site: {
      url: "https://coordinator.example/",
      status: "candidate",
      permissionSource: "site-owner-approved: coordinator test"
    },
    scenario: { schema: null }
  };
}

function registeredMappingCandidate(id: string, extraAnalysis: Record<string, unknown> = {}) {
  return {
    id,
    domain: `${id}.example`,
    analysis: {
      registrationProbe: {
        status: "registered",
        profileUrl: `https://${id}.example/home`,
        assignedUsername: "registered-owner",
        evidence: { url: `https://${id}.example/home`, fields: [], navigation: [] }
      },
      ...extraAnalysis
    }
  };
}

function coordinatorCaptchaCandidate() {
  const base = coordinatorCandidate();
  return {
    ...base,
    analysis: {
      ...base.analysis,
      learningPreflight: {
        version: 1,
        status: "terminal_blocked",
        score: 0,
        checkedAt: new Date().toISOString(),
        reason: "CAPTCHA deferred by deterministic non-CAPTCHA policy",
        signals: ["captcha"]
      },
      capabilities: { registrationFormDetected: true, captchaDetected: true },
      registrationMap: {
        mode: "registration",
        registrationUrl: "https://coordinator.example/phpBB2/profile.php?mode=register&agreed=true&sid=stale",
        fields: {
          email: { selector: "input[name='email']", source: "detected" },
          password: { selector: "input[name='new_password']", source: "detected" },
          passwordConfirmation: { selector: "input[name='password_confirm']", source: "detected" },
          username: { selector: "input[name='username']", source: "detected" },
          link: { selector: "input[name='website']", source: "detected" }
        },
        submit: {
          selector: "input[name='submit']",
          evidence: ["form action=profile.php?sid=dynamic"]
        },
        discoveredEntryLinks: [
          { url: "https://coordinator.example/phpBB2/profile.php?mode=viewprofile&u=42", evidence: "workbook" }
        ],
        blockers: [{ type: "captcha" }]
      }
    },
    site: { ...base.site, requiresCaptcha: true }
  };
}

describe("SiteLearningService preview", () => {
  it("keeps scenario-less workbook rows out of the legacy placement-wave creator", async () => {
    const scenarioLess = { ...candidate("scenario-less-wave", 95), scenarioId: null, scenario: null };
    const learningWaveCreate = vi.fn();
    const prisma = {
      siteIntakeCandidate: { findMany: vi.fn().mockResolvedValue([scenarioLess]) },
      learningAttempt: { groupBy: vi.fn().mockResolvedValue([]) },
      scenarioPattern: { findMany: vi.fn().mockResolvedValue([]) },
      learningWave: { create: learningWaveCreate }
    };
    const service = new SiteLearningService(prisma as never);

    const preview = await service.preview({ stage: 4, targetUrl: "https://target.example" });

    expect(preview.eligibleCount).toBe(0);
    expect(preview.selected).toEqual([]);
    await expect(service.create({ stage: 4, targetUrl: "https://target.example" }))
      .rejects.toThrow("No reusable scenario family was selected");
    expect(learningWaveCreate).not.toHaveBeenCalled();
  });

  it("selects only fresh viable candidates and ranks them by score", async () => {
    const prisma = {
      siteIntakeCandidate: { findMany: vi.fn().mockResolvedValue([candidate("low", 65), candidate("unchecked"), candidate("high", 95)]) },
      learningAttempt: { groupBy: vi.fn().mockResolvedValue([]) },
      scenarioPattern: { findMany: vi.fn().mockResolvedValue([]) }
    };
    const service = new SiteLearningService(prisma as never);

    const preview = await service.preview({ stage: 2, targetUrl: "https://target.example", batchSize: 10 });

    expect(preview.selected.map((item) => item.domain)).toEqual(["high.example.com", "low.example.com"]);
    expect(preview.needsPreflight).toBe(1);
    expect(preview.probeCounts).toEqual({ viable: 2, not_checked: 1 });
  });

  it("enforces the two-attempt daily limit after preflight", async () => {
    const prisma = {
      siteIntakeCandidate: { findMany: vi.fn().mockResolvedValue([candidate("limited", 90)]) },
      learningAttempt: { groupBy: vi.fn().mockResolvedValue([{ candidateId: "limited", _count: { _all: 2 } }]) },
      scenarioPattern: { findMany: vi.fn().mockResolvedValue([]) }
    };
    const service = new SiteLearningService(prisma as never);

    const preview = await service.preview({ stage: 2, targetUrl: "https://target.example" });

    expect(preview.selected).toEqual([]);
    expect(preview.blockedByDailyLimit).toBe(1);
  });

  it("does not select a fresh duplicate after the same domain already reached manual review", async () => {
    const failed = {
      ...candidate("failed", 90),
      siteId: "site-same",
      domain: "same.example.com",
      status: "manual_review",
      testStatus: "manual_review",
      manualReviewTests: 1,
      reason: "Could not discover profile placement fields after registration"
    };
    const fresh = {
      ...candidate("fresh", 95),
      siteId: "site-same",
      domain: "same.example.com"
    };
    const prisma = {
      siteIntakeCandidate: { findMany: vi.fn().mockResolvedValue([fresh, failed]) },
      learningAttempt: { groupBy: vi.fn().mockResolvedValue([]) },
      scenarioPattern: { findMany: vi.fn().mockResolvedValue([]) }
    };
    const service = new SiteLearningService(prisma as never);

    const preview = await service.preview({ stage: 2, targetUrl: "https://target.example" });

    expect(preview.selected).toEqual([]);
  });

  it("does not select a CAPTCHA candidate for deterministic learning", async () => {
    const captcha = {
      ...candidate("captcha", 95),
      site: { status: "candidate", disabledUntil: null, requiresCaptcha: true }
    };
    const prisma = {
      siteIntakeCandidate: { findMany: vi.fn().mockResolvedValue([captcha]) },
      learningAttempt: { groupBy: vi.fn().mockResolvedValue([]) },
      scenarioPattern: { findMany: vi.fn().mockResolvedValue([]) }
    };
    const service = new SiteLearningService(prisma as never);

    const preview = await service.preview({ stage: 2, targetUrl: "https://target.example" });

    expect(preview.selected).toEqual([]);
  });
});

describe("SiteLearningService individual scenario backlog", () => {
  it("returns a non-runnable deterministic plan instead of queueing a fallback scenario", async () => {
    const individual = {
      ...candidate("individual"),
      analysis: {
        platform: "aspnet",
        learningPreflight: {
          version: 1,
          status: "individual_scenario_required",
          score: 25,
          checkedAt: new Date().toISOString(),
          reason: "Individual scenario required",
          signals: []
        },
        registrationMap: {
          mode: "registration",
          registrationUrl: "https://individual.example.com/signup",
          fields: {
            email: { selector: "#email", source: "detected" },
            password: { selector: "#password", source: "detected" },
            description: { selector: "textarea", source: "fallback" },
            link: { selector: "input[type=url]", source: "fallback" }
          },
          blockers: []
        },
        capabilities: {}
      }
    };
    const prisma = {
      siteIntakeCandidate: { findMany: vi.fn().mockResolvedValue([individual]) }
    };
    const service = new SiteLearningService(prisma as never);

    const backlog = await service.listIndividualScenarios({ stage: 2 });

    expect(backlog).toMatchObject({
      total: 1,
      counts: { needs_authenticated_mapping: 1 },
      plans: [{ domain: "individual.example.com", status: "needs_authenticated_mapping", safety: "approval_required" }]
    });
  });
});

describe("explicit read-only preflight", () => {
  it("allows an operator to refresh a historical manual-review candidate without admitting it to a registration wave", async () => {
    const historical = {
      ...candidate("historical-preflight"),
      status: "manual_review",
      testStatus: "manual_review",
      reason: "Old combined register-and-publish flow failed",
      manualReviewTests: 1
    };
    const prisma = {
      siteIntakeCandidate: { findMany: vi.fn().mockResolvedValue([historical]) }
    };
    const service = new SiteLearningService(prisma as never);

    const candidates = await (service as unknown as {
      loadPreflightCandidates: (stage: number, ids: string[]) => Promise<typeof historical[]>;
    }).loadPreflightCandidates(2, [historical.id]);

    expect(candidates.map((candidate) => candidate.id)).toEqual([historical.id]);
  });

  it("loads an explicitly nominated workbook candidate before any scenario exists", async () => {
    const imported = {
      ...candidate("scenario-less-preflight"),
      scenarioId: null,
      scenario: null
    };
    const findMany = vi.fn().mockResolvedValue([imported]);
    const service = new SiteLearningService({ siteIntakeCandidate: { findMany } } as never);

    const candidates = await (service as unknown as {
      loadPreflightCandidates: (stage: number, ids: string[]) => Promise<typeof imported[]>;
    }).loadPreflightCandidates(4, [imported.id]);

    expect(candidates.map((value) => value.id)).toEqual([imported.id]);
    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: { in: [imported.id] }, siteId: { not: null } }
    }));
  });
});

describe("registration-probe admission", () => {
  it("admits the exact SortableBoard runtime-validated lane after GET-only terms preflight stopped before the form", () => {
    const analysis = {
      workbookInstructionEvidence: {
        registrationUrls: ["https://board-fixture-a.example/boardforum/ucp.php?mode=register"],
        publicUrlExamples: ["https://board-fixture-a.example/boardforum/memberlist.php?mode=viewprofile&u=15235"]
      },
      registrationMap: {
        mode: "registration",
        registrationUrl: "https://board-fixture-a.example/boardforum/",
        fields: {},
        blockers: [{ type: "missing_registration_form", severity: "manual_review" }]
      },
      learningPreflight: {
        version: 1,
        status: "terminal_blocked",
        reason: "Strict GET-only analyzer stopped at the exact terms interstitial",
        checkedAt: new Date().toISOString()
      },
      anonymousForumPublicProfilePreflight: {
        version: 1,
        family: "phpbb3",
        status: "public",
        checkedAt: new Date().toISOString(),
        reason: "Exact public phpBB profile marker observed"
      }
    };
    const candidate = {
      analysis,
      site: { requiresCaptcha: false },
      scenario: null
    };
    expect(isRegistrationProbeEligible(candidate)).toBe(true);
    expect(buildCurrentRegistrationProbeSchema(analysis, null)).toMatchObject({
      registrationAdapter: "phpbb3_sortable_board_sortable_captcha_v1"
    });
  });

  it("admits one SortableBoard activation-only retry without CAPTCHA or a second registration submit", () => {
    const analysis = {
      workbookInstructionEvidence: {
        registrationUrls: ["https://board-fixture-a.example/boardforum/ucp.php?mode=register"],
        publicUrlExamples: ["https://board-fixture-a.example/boardforum/memberlist.php?mode=viewprofile&u=15235"]
      },
      registrationMap: {
        mode: "registration",
        registrationUrl: "https://board-fixture-a.example/boardforum/ucp.php?mode=register",
        fields: {},
        blockers: [{ type: "missing_registration_form", severity: "manual_review" }]
      },
      registrationProbe: {
        status: "failed",
        registrationAdapter: "phpbb3_sortable_board_sortable_captcha_v1",
        reason: "Magic link not found",
        errorType: "timeout",
        stage: "playwright_steps:12:waitForEmailLink",
        screenshotPath: "/app/artifacts/job/screenshot.png",
        assignedUsername: "sortable_board_resume_user"
      },
      learningPreflight: {
        version: 1,
        status: "terminal_blocked",
        reason: "Strict GET-only analyzer stopped at the exact terms interstitial",
        checkedAt: new Date().toISOString()
      },
      anonymousForumPublicProfilePreflight: {
        version: 1,
        family: "phpbb3",
        status: "public",
        checkedAt: new Date().toISOString(),
        reason: "Exact public phpBB profile marker observed"
      }
    };
    const candidate = {
      analysis,
      site: { requiresCaptcha: true },
      scenario: null
    };

    expect(isRegistrationProbeEligible(candidate)).toBe(false);
    expect(isRegistrationProbeEligible(candidate, true, { allowCaptcha: false })).toBe(true);
    const schema = buildCurrentRegistrationProbeSchema(analysis, null);
    expect(schema).toMatchObject({ registrationAdapter: "phpbb3_sortable_board_activation_resume_v2" });
    expect(JSON.stringify(schema)).not.toMatch(/solveSortableBoardSortableCaptcha|\"action\":\"click\"|\"action\":\"fill\"/);

    const resendAnalysis = {
      ...analysis,
      registrationProbe: {
        ...analysis.registrationProbe,
        registrationAdapter: "phpbb3_sortable_board_activation_resume_v2",
        stage: "playwright_steps:1:waitForEmailLink"
      }
    };
    const resendCandidate = { ...candidate, analysis: resendAnalysis };
    expect(isRegistrationProbeEligible(resendCandidate)).toBe(false);
    expect(isRegistrationProbeEligible(resendCandidate, true, { allowCaptcha: false })).toBe(true);
    expect(buildCurrentRegistrationProbeSchema(resendAnalysis, null)).toMatchObject({
      registrationAdapter: "phpbb3_sortable_board_activation_resend_v3"
    });
  });

  it("creates and durably binds the first probe scenario for a scenario-less candidate", async () => {
    const ready = { ...nodebbQueueReadyCandidate(), scenarioId: null, scenario: null };
    const fullSite = {
      ...ready.site,
      url: ready.url,
      domain: ready.domain,
      notes: null,
      supportsAnchor: false,
      supportsDescription: false,
      requiresEmail: false,
      requiresProxy: false,
      automationAllowed: true,
      executorType: "playwright",
      priority: 0,
      errorStreak: 0,
      lastCheckedAt: null,
      createdAt: new Date("2026-07-22T12:00:00.000Z")
    };
    const candidateUpdate = vi.fn().mockResolvedValue({ count: 1 });
    const scenarioCreate = vi.fn(async ({ data }: { data: Record<string, unknown> }) => ({
      id: "scenario-first-probe",
      ...data,
      notes: data.notes ?? null,
      lastSmokeStatus: null,
      lastSmokeJobId: null,
      lastSmokeAt: null,
      lastSmokeMessage: null,
      createdAt: new Date("2026-07-22T12:01:00.000Z"),
      updatedAt: new Date("2026-07-22T12:01:00.000Z"),
      site: fullSite
    }));
    const tx = {
      siteIntakeCandidate: { findUnique: vi.fn().mockResolvedValue(ready), updateMany: candidateUpdate },
      job: {
        findFirst: vi.fn().mockResolvedValue(null),
        create: vi.fn().mockResolvedValue({ id: "job-first-probe", emailAccountId: null })
      },
      siteObservation: { findFirst: vi.fn().mockResolvedValue({ id: "observation-nodebb-learning-1" }) },
      site: { updateMany: vi.fn().mockResolvedValue({ count: 1 }) },
      siteScenario: {
        findMany: vi.fn().mockResolvedValue([]),
        findFirst: vi.fn().mockResolvedValue(null),
        create: scenarioCreate
      },
      sitePermissionEvidence: {
        findFirst: vi.fn().mockResolvedValue({
          id: "permission-first-probe",
          siteId: ready.site.id,
          scope: ["content:publish", "automation:execute"],
          revokedAt: null,
          validUntil: null
        })
      },
      resourceLease: {
        updateMany: vi.fn().mockResolvedValue({ count: 0 }),
        findFirst: vi.fn().mockResolvedValue(null),
        findMany: vi.fn().mockResolvedValue([]),
        createMany: vi.fn().mockResolvedValue({ count: 1 })
      },
      project: {
        create: vi.fn().mockResolvedValue({
          id: "project-first-probe",
          priority: 0,
          targetLinks: [{ id: "target-first-probe" }]
        })
      }
    };
    const prisma = {
      $transaction: vi.fn(async (callback: (value: unknown) => Promise<unknown>) => callback(tx))
    };
    const queue = {
      assertCanAcceptPlacementJobs: vi.fn().mockResolvedValue(undefined),
      addPlacementJob: vi.fn().mockResolvedValue(undefined)
    };
    const service = new SiteLearningService(prisma as never, queue as never);
    vi.spyOn(service as any, "loadRegistrationProbeCandidates").mockResolvedValue([ready]);

    const result = await service.queueRegistrationProbes({ stage: 4, candidateIds: [ready.id], limit: 1 });

    expect(result.queued).toEqual([{ candidateId: ready.id, domain: ready.domain, jobId: "job-first-probe" }]);
    expect(scenarioCreate).toHaveBeenCalledTimes(1);
    expect(candidateUpdate).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ scenarioId: "scenario-first-probe" })
    }));
    expect(queue.addPlacementJob).toHaveBeenCalledWith("job-first-probe", { priority: 50 });
  });

  it("requires the exact NodeBB observation tuple at the learning queue write boundary", async () => {
    const analysis = nodebbExactAnalysis();
    const schema = buildRegistrationProbeSchemaFromAnalysis(analysis)!;
    const findFirst = vi.fn().mockResolvedValue({ id: "observation-nodebb-learning-1" });

    await expect(assertDurableNodebbRegistrationObservation(
      { siteObservation: { findFirst } } as never,
      "candidate-nodebb",
      analysis,
      schema
    )).resolves.toBeUndefined();
    expect(findFirst).toHaveBeenCalledWith({
      where: {
        id: "observation-nodebb-learning-1",
        candidateId: "candidate-nodebb",
        observationHash: `sha256:${"a".repeat(64)}`,
        analyzerVersion: "historical-added-registration-contract-audit-v1",
        outcome: "exact_contract_proved"
      },
      select: { id: true }
    });
  });

  it("skips NodeBB queueing before any write when immutable observation evidence is absent", async () => {
    const ready = nodebbQueueReadyCandidate();
    expect(isRegistrationProbeEligible(ready)).toBe(true);
    const siteUpdate = vi.fn();
    const scenarioCreate = vi.fn();
    const tx = {
      siteIntakeCandidate: { findUnique: vi.fn().mockResolvedValue(ready), update: vi.fn() },
      job: { findFirst: vi.fn().mockResolvedValue(null) },
      siteObservation: { findFirst: vi.fn().mockResolvedValue(null) },
      site: { update: siteUpdate },
      siteScenario: { findFirst: vi.fn(), create: scenarioCreate }
    };
    const prisma = {
      $transaction: vi.fn(async (callback: (value: unknown) => Promise<unknown>) => callback(tx))
    };
    const queue = {
      assertCanAcceptPlacementJobs: vi.fn().mockResolvedValue(undefined),
      addPlacementJob: vi.fn()
    };
    const service = new SiteLearningService(prisma as never, queue as never);
    vi.spyOn(service as any, "loadRegistrationProbeCandidates").mockResolvedValue([ready]);

    const result = await service.queueRegistrationProbes({ stage: 4, candidateIds: [ready.id], limit: 1 });

    expect(result.queued).toEqual([]);
    expect(result.skipped).toEqual([expect.objectContaining({
      candidateId: ready.id,
      reason: "Exact NodeBB registration contract has no matching immutable observation"
    })]);
    expect(siteUpdate).not.toHaveBeenCalled();
    expect(scenarioCreate).not.toHaveBeenCalled();
    expect(queue.addPlacementJob).not.toHaveBeenCalled();
  });

  it("blocks a fresh learning candidate when the same Site already has a durable registration attempt", async () => {
    const ready = nodebbQueueReadyCandidate();
    const siteUpdate = vi.fn();
    const scenarioCreate = vi.fn();
    const jobFindFirst = vi.fn()
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({
        id: "prior-registration-job",
        status: "dead_letter",
        selectionReason: "scenario_smoke:prior-scenario;registration_probe:replaced-candidate"
      });
    const tx = {
      siteIntakeCandidate: { findUnique: vi.fn().mockResolvedValue(ready), updateMany: vi.fn() },
      job: { findFirst: jobFindFirst },
      site: { updateMany: siteUpdate },
      siteScenario: { create: scenarioCreate }
    };
    const prisma = {
      siteIntakeCandidate: { findMany: vi.fn().mockResolvedValue([ready]) },
      $transaction: vi.fn(async (callback: (value: unknown) => Promise<unknown>) => callback(tx))
    };
    const queue = {
      assertCanAcceptPlacementJobs: vi.fn().mockResolvedValue(undefined),
      addPlacementJob: vi.fn()
    };
    const service = new SiteLearningService(prisma as never, queue as never);

    const result = await service.queueRegistrationProbes({
      stage: 4,
      candidateIds: [ready.id],
      limit: 1
    });

    expect(result.queued).toEqual([]);
    expect(result.skipped).toEqual([expect.objectContaining({
      candidateId: ready.id,
      reason: expect.stringContaining("durable registration attempt")
    })]);
    expect(siteUpdate).not.toHaveBeenCalled();
    expect(scenarioCreate).not.toHaveBeenCalled();
    expect(queue.addPlacementJob).not.toHaveBeenCalled();
  });

  it("rolls back the registration queue before job creation when the site permission revision changed", async () => {
    const ready = nodebbQueueReadyCandidate();
    const scenarioCreate = vi.fn();
    const candidateUpdateMany = vi.fn();
    const tx = {
      siteIntakeCandidate: { findUnique: vi.fn().mockResolvedValue(ready), updateMany: candidateUpdateMany },
      job: { findFirst: vi.fn().mockResolvedValue(null) },
      siteObservation: { findFirst: vi.fn().mockResolvedValue({ id: "observation-nodebb-learning-1" }) },
      site: { updateMany: vi.fn().mockResolvedValue({ count: 0 }) },
      siteScenario: { findFirst: vi.fn().mockResolvedValue(null), create: scenarioCreate }
    };
    const prisma = {
      $transaction: vi.fn(async (callback: (value: unknown) => Promise<unknown>) => callback(tx))
    };
    const queue = {
      assertCanAcceptPlacementJobs: vi.fn().mockResolvedValue(undefined),
      addPlacementJob: vi.fn()
    };
    const service = new SiteLearningService(prisma as never, queue as never);
    vi.spyOn(service as any, "loadRegistrationProbeCandidates").mockResolvedValue([ready]);

    const result = await service.queueRegistrationProbes({ stage: 4, candidateIds: [ready.id], limit: 1 });

    expect(result.skipped).toEqual([expect.objectContaining({
      candidateId: ready.id,
      reason: "site_updated_during_registration_queue"
    })]);
    expect(tx.site.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: ready.site.id, updatedAt: ready.site.updatedAt }
    }));
    expect(scenarioCreate).not.toHaveBeenCalled();
    expect(candidateUpdateMany).not.toHaveBeenCalled();
    expect(queue.addPlacementJob).not.toHaveBeenCalled();
  });

  it("does not let the direct registration queue bypass exact forum public-profile proof", () => {
    const base = candidate("forum-profile-gate", 90);
    const exactAnalysis = {
      ...base.analysis,
      capabilities: {
        registrationFormDetected: true,
        captchaDetected: false,
        botChallengeDetected: false,
        unsupportedRequiredFieldDetected: false
      },
      registrationMap: {
        version: 1,
        mode: "registration",
        registrationUrl: "https://forum.example/community/ucp.php?mode=register&language=ru&sid=stale-session",
        fields: {
          email: { selector: "input[name='email']", source: "detected" },
          password: { selector: "input[name='new_password']", source: "detected" },
          passwordConfirmation: { selector: "input[name='password_confirm']", source: "detected" },
          username: { selector: "input[name='username']", source: "detected" }
        },
        submit: {
          selector: "input[name='submit']",
          evidence: [
            "form id=register",
            "form action=/community/ucp.php?language=ru&mode=register&sid=dynamic-session"
          ]
        },
        requiredCheckboxes: [],
        blockers: []
      }
    };
    const ready = { ...base, analysis: exactAnalysis, scenario: { status: "candidate", schema: null } };

    expect(isRegistrationProbeEligible(ready)).toBe(false);
    expect(isRegistrationProbeEligible({
      ...ready,
      analysis: {
        ...exactAnalysis,
        anonymousForumPublicProfilePreflight: {
          version: 1,
          family: "phpbb3",
          status: "login_wall",
          checkedAt: new Date().toISOString(),
          reason: "Profiles require login"
        }
      }
    })).toBe(false);
    expect(isRegistrationProbeEligible({
      ...ready,
      analysis: {
        ...exactAnalysis,
        anonymousForumPublicProfilePreflight: {
          version: 1,
          family: "phpbb3",
          status: "public",
          checkedAt: new Date().toISOString(),
          reason: "Anonymous profile is public"
        }
      }
    })).toBe(true);
  });

  it("admits the exact e-mail-only CatalogPortalA activation mapper without a fake password", () => {
    const base = candidate("catalogportala-email-only", 90);
    const ready = {
      ...base,
      analysis: {
        ...base.analysis,
        registrationMap: {
          registrationUrl: "https://catalog-fixture-a.example/SignUp.aspx",
          fields: {
            email: { selector: "input[name='ctl00$cphMain$txtEmail']", source: "detected" },
            password: { selector: "input[type='password']", source: "fallback" }
          },
          blockers: [{ type: "missing_password", severity: "blocking" }]
        }
      },
      scenario: { status: "candidate", schema: null }
    };

    expect(isRegistrationProbeEligible(ready)).toBe(true);
  });

  it("admits the exact e-mail-only PunbbForumA activation mapper without a fake password", () => {
    const base = candidate("punbbforuma-email-only", 90);
    const ready = {
      ...base,
      analysis: {
        ...base.analysis,
        registrationMap: {
          registrationUrl: "https://forum-fixture-a.example/forum/register.php",
          fields: {
            email: { selector: "input[name='req_email1']", source: "detected" },
            password: { selector: "input[type='password']", source: "fallback" },
            username: { selector: "input[name='req_username']", source: "detected" }
          },
          blockers: [{ type: "missing_password", severity: "manual_review" }]
        }
      },
      scenario: { status: "candidate", schema: null }
    };

    expect(isRegistrationProbeEligible(ready)).toBe(true);
  });

  it("resets only an explicitly approved CAPTCHA retry with a real solve step", () => {
    const analysis = { registrationProbe: { status: "failed", errorType: "captcha" } };
    const probeSchema = { kind: "playwright_steps", steps: [{ action: "solveCaptcha", provider: "capmonster" }] };

    expect(shouldResetRegistrationCaptchaCooldown({ analysis, probeSchema, retryFailed: true, captchaEnabled: true })).toBe(true);
    expect(shouldResetRegistrationCaptchaCooldown({ analysis, probeSchema, retryFailed: true, captchaEnabled: false })).toBe(false);
    expect(shouldResetRegistrationCaptchaCooldown({ analysis, probeSchema: { steps: [] }, retryFailed: true, captchaEnabled: true })).toBe(false);
    expect(shouldResetRegistrationCaptchaCooldown({ analysis: {}, probeSchema, retryFailed: true, captchaEnabled: true })).toBe(false);
  });

  it("resets an approved CAPTCHA retry when fresh login handles the challenge internally", () => {
    const analysis = { registrationProbe: { status: "failed", errorType: "captcha" } };
    const probeSchema = {
      kind: "playwright_steps",
      steps: [{
        action: "verifyFreshAuthenticatedSession",
        allowLoginCaptcha: true,
        captchaProvider: "capmonster"
      }]
    };

    expect(shouldResetRegistrationCaptchaCooldown({ analysis, probeSchema, retryFailed: true, captchaEnabled: true })).toBe(true);
  });

  it("resets cooldown only for the exact known SortableBoard pre-submit marker failure", () => {
    const exactProbe = {
      status: "failed",
      registrationAdapter: "phpbb3_sortable_board_activation_resend_v3",
      errorType: "timeout",
      stage: "playwright_steps:4:assertAttributeContains",
      automatedRetryCount: 3,
      reason: "waiting for locator('form#resend[method=\\'post\\'] input[name=\\'creation_time\\'][type=\\'hidden\\']') to be visible; locator resolved to hidden"
    };

    expect(shouldResetRegistrationPreSubmitCooldown({
      analysis: { registrationProbe: exactProbe },
      probeSchema: { registrationAdapter: "phpbb3_sortable_board_activation_resend_v3" },
      retryFailed: true
    })).toBe(true);
    expect(shouldResetRegistrationPreSubmitCooldown({
      analysis: { registrationProbe: { ...exactProbe, automatedRetryCount: 4 } },
      probeSchema: { registrationAdapter: "phpbb3_sortable_board_activation_resend_v3" },
      retryFailed: true
    })).toBe(false);
    expect(shouldResetRegistrationPreSubmitCooldown({
      analysis: { registrationProbe: exactProbe },
      probeSchema: { registrationAdapter: "phpbb3_sortable_board_activation_resend_v3" },
      retryFailed: false
    })).toBe(false);
    expect(shouldResetRegistrationPreSubmitCooldown({
      analysis: { registrationProbe: exactProbe },
      probeSchema: { registrationAdapter: "generic_v1" },
      retryFailed: true
    })).toBe(false);
  });

  it("admits an exact registration form behind CAPTCHA only when the batch explicitly enables a provider", () => {
    const base = candidate("captcha-registration", 90);
    const ready = {
      ...base,
      site: { ...base.site, requiresCaptcha: true },
      analysis: {
        ...base.analysis,
        learningPreflight: {
          version: 1,
          status: "terminal_blocked",
          score: 0,
          checkedAt: new Date().toISOString(),
          reason: "CAPTCHA deferred by deterministic non-CAPTCHA policy",
          signals: ["captcha"]
        },
        registrationMap: {
          registrationUrl: base.url,
          fields: {
            email: { selector: "#email", source: "detected" },
            password: { selector: "#password", source: "detected" }
          },
          submit: { evidence: ["form id=register"] },
          blockers: [{ type: "captcha", severity: "blocking" }]
        }
      },
      scenario: {
        status: "candidate",
        schema: {
          kind: "playwright_steps",
          steps: [{ action: "goto", url: base.url }, { action: "registrationCheckpoint" }]
        }
      }
    };

    expect(isRegistrationProbeEligible(ready)).toBe(false);
    expect(isRegistrationProbeEligible(ready, false, { allowCaptcha: true })).toBe(true);
  });

  it("does not enqueue a candidate that already has a probe result", () => {
    const base = candidate("already-probed", 90);
    const ready = {
      ...base,
      analysis: {
        ...base.analysis,
        registrationProbe: { status: "failed", reason: "CAPTCHA appeared after submit" },
        registrationMap: {
          fields: {
            email: { selector: "#email", source: "detected" },
            password: { selector: "#password", source: "detected" }
          },
          blockers: []
        }
      },
      scenario: {
        status: "candidate",
        schema: {
          kind: "playwright_steps",
          steps: [
            { action: "goto", url: base.url },
            { action: "registrationCheckpoint" },
            { action: "saveCurrentUrl", saveAs: "placedUrl" }
          ]
        },
      }
    };

    expect(isRegistrationProbeEligible(ready)).toBe(false);
    expect(isRegistrationProbeEligible(ready, true)).toBe(true);
  });

  it("requires an approved provider when a previous registration probe discovered CAPTCHA", () => {
    const base = candidate("runtime-captcha", 90);
    const ready = {
      ...base,
      site: { ...base.site, requiresCaptcha: false },
      analysis: {
        ...base.analysis,
        registrationProbe: { status: "failed", errorType: "captcha", reason: "Runtime challenge detected" },
        registrationMap: {
          fields: {
            email: { selector: "#email", source: "detected" },
            password: { selector: "#password", source: "detected" }
          },
          submit: { evidence: ["form id=register"] },
          blockers: []
        }
      },
      scenario: {
        status: "candidate",
        schema: {
          kind: "playwright_steps",
          steps: [{ action: "goto", url: base.url }, { action: "registrationCheckpoint" }]
        }
      }
    };

    expect(isRegistrationProbeEligible(ready, true, { allowCaptcha: false })).toBe(false);
    expect(isRegistrationProbeEligible(ready, true, { allowCaptcha: true })).toBe(true);
  });

  it("allows an e-mail-only activation resume without re-approving registration CAPTCHA", () => {
    const base = candidate("email-resume", 90);
    const ready = {
      ...base,
      site: { requiresCaptcha: true },
      analysis: {
        ...base.analysis,
        learningPreflight: {
          version: 1,
          status: "terminal_blocked",
          score: 90,
          checkedAt: new Date().toISOString(),
          reason: "CAPTCHA deferred by deterministic non-CAPTCHA policy",
          signals: ["captcha"]
        },
        registrationProbe: {
          status: "failed",
          reason: "Authenticated mapping credentials were rejected",
          errorType: "auth",
          stage: "playwright_steps:15:verifyFreshAuthenticatedSession",
          assignedUsername: "verified-user",
          screenshotPath: "/app/artifacts/job/screenshot.png"
        },
        registrationMap: {
          version: 1,
          registrationUrl: "https://email-resume.example/register",
          fields: {
            email: { selector: "input[name='email']", source: "detected" },
            password: { selector: "input[name='password']", source: "detected" }
          },
          blockers: [{ type: "captcha", severity: "blocking" }],
          discoveredEntryLinks: [
            { url: "https://email-resume.example/read-blog/123", evidence: "workbook_public_example" }
          ]
        }
      },
      scenario: { status: "candidate", schema: null }
    };

    expect(isRegistrationProbeEligible(ready, true, { allowCaptcha: false })).toBe(true);
  });

  it("allows a DLE fresh-login resume without solving its registration CAPTCHA again", () => {
    const base = candidate("dle-resume", 90);
    const ready = {
      ...base,
      site: { requiresCaptcha: true },
      analysis: {
        ...base.analysis,
        learningPreflight: {
          version: 1,
          status: "terminal_blocked",
          score: 90,
          checkedAt: new Date().toISOString(),
          reason: "CAPTCHA deferred by deterministic non-CAPTCHA policy",
          signals: ["captcha"]
        },
        registrationProbe: {
          status: "failed",
          registrationAdapter: "dle_image_captcha_v1",
          reason: "No usable login form for authenticated mapping",
          errorType: "auth",
          stage: "playwright_steps:12:verifyFreshAuthenticatedSession",
          assignedUsername: "verified-user",
          screenshotPath: "/app/artifacts/job/screenshot.png"
        },
        registrationMap: {
          version: 1,
          registrationUrl: "https://dle-resume.example/index.php?do=register",
          fields: {
            email: { selector: "input[name='email']", source: "detected" },
            password: { selector: "input[name='password1']", source: "detected" },
            passwordConfirmation: { selector: "input[name='password2']", source: "detected" },
            username: { selector: "input[name='name']", source: "detected" }
          },
          submit: {
            selector: "button[name='submit']",
            evidence: ["form id=registration", "form name=registration"]
          },
          blockers: [{ type: "captcha", severity: "blocking" }],
          discoveredEntryLinks: [
            { url: "https://dle-resume.example/user/example/", evidence: "linkbuilding_workbook_public_example" }
          ]
        }
      },
      scenario: { status: "candidate", schema: null }
    };

    expect(isRegistrationProbeEligible(ready, true, { allowCaptcha: false })).toBe(true);
  });

  it("allows an explicitly selected historical manual-review candidate only when current evidence is safe", async () => {
    const historical = {
      ...candidate("historical"),
      status: "manual_review",
      testStatus: "manual_review",
      reason: "Could not discover profile placement fields after registration",
      analysis: {
        learningPreflight: {
          version: 1,
          status: "viable",
          score: 90,
          checkedAt: new Date().toISOString(),
          reason: "Current registration form is reachable",
          signals: ["registration_form"]
        },
        registrationMap: {
          fields: {
            email: { selector: "#email", source: "detected" },
            password: { selector: "#password", source: "detected" },
            link: { selector: "input[type=url]", source: "fallback" }
          },
          blockers: [{ type: "missing_link", severity: "warning" }]
        }
      },
      scenario: {
        status: "candidate",
        schema: {
          kind: "playwright_steps",
          steps: [
            { action: "goto", url: "https://historical.example/register" },
            { action: "registrationCheckpoint" },
            { action: "saveCurrentUrl", saveAs: "placedUrl" }
          ]
        }
      }
    };
    const tx = {
      siteIntakeCandidate: { findUnique: vi.fn().mockResolvedValue(null) }
    };
    const prisma = {
      siteIntakeCandidate: { findMany: vi.fn().mockResolvedValue([historical]) },
      $transaction: vi.fn(async (fn: (value: unknown) => unknown) => fn(tx))
    };
    const queue = { assertCanAcceptPlacementJobs: vi.fn(), addPlacementJob: vi.fn() };
    const service = new SiteLearningService(prisma as never, queue as never);

    const result = await service.queueRegistrationProbes({ stage: 4, candidateIds: ["historical"], limit: 1 });

    expect(prisma.siteIntakeCandidate.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ id: { in: ["historical"] } }) }));
    expect(queue.assertCanAcceptPlacementJobs).toHaveBeenCalledWith(1);
    expect(result.selected).toBe(1);
  });

  it("rejects a registration probe before mutating a site when permissionSource is only workbook provenance", async () => {
    const base = candidate("permissionless", 90);
    const ready = {
      ...base,
      analysis: {
        ...base.analysis,
        registrationMap: {
          fields: {
            email: { selector: "#email", source: "detected" },
            password: { selector: "#password", source: "detected" }
          },
          blockers: []
        }
      },
      scenario: {
        status: "candidate",
        schema: {
          kind: "playwright_steps",
          steps: [
            { action: "goto", url: base.url },
            { action: "registrationCheckpoint" }
          ]
        }
      }
    };
    const siteUpdate = vi.fn();
    const tx = {
      siteIntakeCandidate: {
        findUnique: vi.fn().mockResolvedValue({
          ...ready,
          site: {
            id: base.siteId,
            requiresCaptcha: false,
            permissionSource: "Linkbuilding workbook: no-LegacyTemplate Playwright smoke candidate."
          }
        })
      },
      job: { findFirst: vi.fn().mockResolvedValue(null) },
      site: { update: siteUpdate }
    };
    const prisma = {
      siteIntakeCandidate: { findMany: vi.fn().mockResolvedValue([ready]) },
      $transaction: vi.fn(async (fn: (value: unknown) => unknown) => fn(tx))
    };
    const queue = { assertCanAcceptPlacementJobs: vi.fn(), addPlacementJob: vi.fn() };
    const service = new SiteLearningService(prisma as never, queue as never);

    const result = await service.queueRegistrationProbes({ stage: 2, candidateIds: [ready.id], limit: 1 });

    expect(result.queued).toEqual([]);
    expect(result.skipped).toEqual([expect.objectContaining({
      candidateId: ready.id,
      reason: expect.stringContaining("terms-permit-automation, or public-registration-reviewed")
    })]);
    expect(siteUpdate).not.toHaveBeenCalled();
    expect(queue.addPlacementJob).not.toHaveBeenCalled();
  });
});

describe("buildCurrentRegistrationProbeSchema", () => {
  it("recognizes only the exact SortableBoard local CAPTCHA lane as provider-free", () => {
    const schema = buildRegistrationProbeSchemaFromAnalysis({
      workbookInstructionEvidence: {
        registrationUrls: ["https://board-fixture-a.example/boardforum/ucp.php?mode=register"]
      },
      registrationMap: {
        mode: "registration",
        registrationUrl: "https://board-fixture-a.example/boardforum/",
        fields: {},
        blockers: [{ type: "missing_registration_form", severity: "manual_review" }]
      }
    })!;
    expect(isLocalDeterministicRegistrationCaptcha(schema)).toBe(true);
    expect(isLocalDeterministicRegistrationCaptcha({
      ...schema,
      steps: [...(schema.steps as unknown[]), { action: "solveCaptcha" }]
    })).toBe(false);
    expect(isLocalDeterministicRegistrationCaptcha({
      ...schema,
      registrationAdapter: "phpbb3_standard_v1"
    })).toBe(false);
    expect(isLocalDeterministicRegistrationCaptcha({
      ...schema,
      steps: (schema.steps as Array<Record<string, unknown>>).map((step) => step.action === "goto"
        ? { ...step, url: "https://attacker.example/boardforum/ucp.php?mode=register" }
        : step)
    })).toBe(false);
  });

  it("prefers current browser registration evidence over a stale historical scenario", () => {
    const schema = buildCurrentRegistrationProbeSchema(
      {
        registrationMap: {
          registrationUrl: "https://site.example/register",
          fields: {
            email: { selector: "#current-email", source: "detected" },
            password: { selector: "#current-password", source: "detected" }
          },
          submit: { evidence: ["form id=current-register"] }
        }
      },
      {
        kind: "playwright_steps",
        steps: [
          { action: "goto", url: "https://site.example/register" },
          { action: "fill", selector: "#stale-email", value: "{{email}}" },
          { action: "registrationCheckpoint" }
        ]
      }
    );

    expect(JSON.stringify(schema)).toContain("#current-email");
    expect(JSON.stringify(schema)).not.toContain("#stale-email");
  });

  it("uses the historical exact adapter when an explicit failed retry would be downgraded by weak current evidence", () => {
    const schema = buildCurrentRegistrationProbeSchema(
      {
        registrationMap: {
          registrationUrl: "https://catalogportala.example/SignUp.aspx",
          fields: {
            email: { selector: "input[name='ctl00$cphMain$txtEmail']", source: "detected" },
            password: { selector: "input[type='password']", source: "fallback" }
          },
          submit: { selector: "input[name='ctl00$btnSignUp']", evidence: ["form id=MainForm"] }
        },
        registrationProbe: {
          status: "failed",
          registrationAdapter: "catalogportala_email_activation_mapping_v1",
          stage: "playwright_steps:10:openEmailLinkIfAvailable",
          reason: "Scenario navigation target is outside the configured HTTPS site scope"
        }
      },
      {
        kind: "playwright_steps",
        probeOnly: true,
        registrationAdapter: "catalogportala_email_activation_mapping_v1",
        steps: [
          { action: "goto", url: "https://catalogportala.example/SignUp.aspx" },
          { action: "fill", selector: "#historical-email", value: "{{email}}" },
          { action: "openEmailLinkIfAvailable", urlContains: "catalogportala.example", open: true },
          { action: "registrationCheckpoint" }
        ]
      }
    );

    expect(schema).toMatchObject({ registrationAdapter: "catalogportala_email_activation_mapping_v1" });
    expect(JSON.stringify(schema)).toContain("#historical-email");
  });

  it("never falls back to a historical submitter after an exact one-shot adapter stops", () => {
    const schema = buildCurrentRegistrationProbeSchema(
      {
        registrationMap: {
          registrationUrl: "https://forum.example/ucp.php?mode=register",
          fields: {
            email: { selector: "input[name='email']", source: "detected" },
            password: { selector: "input[name='new_password']", source: "detected" },
            passwordConfirmation: { selector: "input[name='password_confirm']", source: "detected" },
            username: { selector: "input[name='username']", source: "detected" }
          },
          submit: {
            selector: "input[name='submit']",
            evidence: ["form id=register", "form action=/ucp.php?mode=register"]
          }
        },
        registrationProbe: {
          status: "failed",
          registrationAdapter: "phpbb3_standard_v1",
          automatedRetryCount: 1,
          stage: "controlled_one_shot_guard"
        }
      },
      {
        kind: "playwright_steps",
        steps: [
          { action: "goto", url: "https://forum.example/ucp.php?mode=register" },
          { action: "fill", selector: "#stale-email", value: "{{email}}" },
          { action: "registrationCheckpoint" }
        ]
      }
    );

    expect(schema).toBeNull();
  });

  it("never revives the SortableBoard one-shot account submitter from historical schema", () => {
    const historicalSchema = {
      kind: "playwright_steps",
      probeOnly: true,
      steps: [
        { action: "goto", url: "https://board-fixture-a.example/boardforum/ucp.php?mode=register" },
        { action: "acceptSortableBoardRegistrationTerms" },
        { action: "solveSortableBoardSortableCaptcha" },
        { action: "click", selector: "form#register input#submit" },
        { action: "registrationCheckpoint" }
      ]
    };
    expect(buildCurrentRegistrationProbeSchema({
      workbookInstructionEvidence: {
        registrationUrls: ["https://board-fixture-a.example/boardforum/ucp.php?mode=register"]
      },
      registrationMap: { mode: "registration", registrationUrl: "https://board-fixture-a.example/boardforum/" },
      registrationProbe: {
        status: "failed",
        registrationAdapter: "phpbb3_sortable_board_sortable_captcha_v1",
        stage: "playwright_steps:12:waitForEmailLink",
        errorType: "timeout"
      }
    }, historicalSchema)).toBeNull();
  });

  it.each([
    [
      "the pre-submit recovery was already consumed",
      {
        status: "failed",
        registrationAdapter: "nodebb_standard_registration_v1",
        errorType: "timeout",
        stage: "playwright_steps:3:waitForSelector",
        reason: "locator.waitFor timed out while waiting for locator(\"script[src*='/assets/src/client/register.js']\")",
        automatedRetryCount: 1
      }
    ],
    [
      "a submit-capable step was reached",
      {
        status: "failed",
        registrationAdapter: "nodebb_standard_registration_v1",
        errorType: "network",
        stage: "playwright_steps:13:click",
        reason: "page closed after submit",
        automatedRetryCount: 0
      }
    ]
  ])("never revives NodeBB from a historical scenario after %s", (_label, registrationProbe) => {
    const analysis = {
      ...nodebbExactAnalysis(),
      registrationProbe
    };
    const historicalSchema = buildRegistrationProbeSchemaFromAnalysis(nodebbExactAnalysis());

    expect(historicalSchema).not.toBeNull();
    expect(buildCurrentRegistrationProbeSchema(analysis, historicalSchema)).toBeNull();

    const candidate = nodebbQueueReadyCandidate();
    candidate.analysis.registrationProbe = registrationProbe;
    const candidateWithHistoricalSchema = {
      ...candidate,
      scenario: { ...candidate.scenario, schema: historicalSchema }
    };
    expect(isRegistrationProbeEligible(candidateWithHistoricalSchema, true)).toBe(false);
  });
});

describe("mergeLearningPreflightAnalysis", () => {
  it("does not let a terminal fallback replace an exact imported registration route with the homepage", () => {
    const registrationUrl = "https://www.example.com/forum/ucp.php?mode=register";
    const merged = mergeLearningPreflightAnalysis(
      {
        source: "url_fallback",
        workbookInstructionEvidence: { registrationUrls: [registrationUrl] },
        registrationMap: {
          mode: "registration",
          entryUrl: registrationUrl,
          registrationUrl,
          source: "url_fallback",
          fields: {}
        }
      },
      {
        source: "html_fetch",
        fetchedUrl: "https://example.com/",
        httpStatus: 403,
        capabilities: { registrationFormDetected: false, botChallengeDetected: true },
        registrationMap: {
          mode: "registration",
          registrationUrl: "https://example.com/",
          fields: {},
          blockers: [{ type: "bot_challenge", severity: "manual_review" }]
        }
      },
      {
        version: 1,
        status: "terminal_blocked",
        score: 0,
        checkedAt: "2026-07-22T10:00:00.000Z",
        fetchedUrl: "https://example.com/",
        httpStatus: 403,
        reason: "Bot challenge detected",
        signals: ["bot_challenge"]
      },
      registrationUrl
    );

    expect((merged.registrationMap as any).registrationUrl).toBe(registrationUrl);
    expect((merged.registrationMap as any).registrationRouteEvidence).toMatchObject({
      version: 1,
      url: registrationUrl,
      source: "workbook_import",
      actionOrigin: null
    });
    expect((merged.registrationMap as any).blockers).toContainEqual({ type: "bot_challenge", severity: "manual_review" });
  });

  it("retains proven route provenance across sequential terminal preflight merges", () => {
    const importedUrl = "https://www.example.com/forum/ucp.php?mode=register";
    const liveUrl = "https://www.example.com/forum/member.php?action=register";
    const imported = {
      source: "url_fallback",
      workbookInstructionEvidence: { registrationUrls: [importedUrl] },
      registrationMap: { mode: "registration", entryUrl: importedUrl, registrationUrl: importedUrl, fields: {} }
    };
    const live = mergeLearningPreflightAnalysis(
      imported,
      {
        source: "html_fetch",
        fetchedUrl: liveUrl,
        httpStatus: 200,
        capabilities: { registrationFormDetected: true },
        registrationMap: {
          mode: "registration",
          registrationUrl: liveUrl,
          fields: { email: { selector: "#email", source: "detected" } },
          blockers: [],
          submit: { selector: "#register", evidence: ["form method=post", "form action=/forum/member.php?action=register"] },
          requiredCheckboxes: [{ selector: "#terms", evidence: ["accepted terms contract"] }],
          instructions: [{ step: 1, action: "goto", target: liveUrl }],
          discoveredEntryLinks: [{ url: "https://www.example.com/member/old", evidence: "existing_profile" }]
        }
      },
      learningProbe(),
      importedUrl
    );
    const blockedFresh = {
      source: "html_fetch",
      fetchedUrl: "https://www.example.com/",
      httpStatus: 200,
      manualReviewRequired: true,
      capabilities: { registrationFormDetected: false, botChallengeDetected: true },
      registrationMap: {
        mode: "registration",
        registrationUrl: "https://www.example.com/",
        fields: { email: { selector: "#malicious-email", source: "detected" } },
        submit: { selector: "#malicious-submit", evidence: ["form method=post", "form action=https://evil.example/register?token=secret"] },
        requiredCheckboxes: [{ selector: "#malicious-terms", evidence: ["form action=/join?sid=secret"] }],
        instructions: [{ step: 1, action: "goto", target: "https://evil.example/register?csrf=secret" }],
        discoveredEntryLinks: [{ url: "https://evil.example/member/new?token=secret", evidence: "malicious_profile" }],
        blockers: [{ type: "bot_challenge", severity: "manual_review" }]
      }
    };
    const firstBlocked = mergeLearningPreflightAnalysis(
      live,
      blockedFresh,
      { ...learningProbe(), status: "terminal_blocked", score: 0 },
      liveUrl
    );
    const secondBlocked = mergeLearningPreflightAnalysis(
      firstBlocked,
      blockedFresh,
      { ...learningProbe(), status: "terminal_blocked", score: 0 },
      liveUrl
    );

    expect((live.registrationMap as any).registrationRouteEvidence).toMatchObject({
      url: liveUrl,
      source: "live_form",
      actionOrigin: "https://www.example.com"
    });
    expect((firstBlocked.registrationMap as any).registrationUrl).toBe(liveUrl);
    expect((firstBlocked.registrationMap as any)).toMatchObject({
      fields: { email: { selector: "#email" } },
      submit: { selector: "#register" },
      requiredCheckboxes: [{ selector: "#terms" }],
      instructions: [{ target: liveUrl }],
      discoveredEntryLinks: [{ url: "https://www.example.com/member/old", evidence: "existing_profile" }]
    });
    expect(JSON.stringify(firstBlocked.registrationMap)).not.toMatch(/malicious|evil\.example|secret/);
    expect((secondBlocked.registrationMap as any).registrationRouteEvidence)
      .toEqual((live.registrationMap as any).registrationRouteEvidence);
  });

  it("rejects and scrubs a fresh registration action containing session state", () => {
    const registrationUrl = "https://www.example.com/forum/ucp.php?mode=register";
    const merged = mergeLearningPreflightAnalysis(
      {
        source: "url_fallback",
        workbookInstructionEvidence: { registrationUrls: [registrationUrl] },
        registrationMap: { mode: "registration", entryUrl: registrationUrl, registrationUrl, fields: {} }
      },
      {
        source: "html_fetch",
        fetchedUrl: "https://www.example.com/join?sid=page-secret",
        httpStatus: 200,
        capabilities: { registrationFormDetected: true },
        registrationMap: {
          mode: "registration",
          registrationUrl: "https://www.example.com/join?sid=page-secret",
          fields: { email: { selector: "#email", source: "detected" } },
          blockers: [],
          submit: { selector: "#register", evidence: ["form method=post", "form action=/join?csrf_token=action-secret"] }
        }
      },
      learningProbe(),
      registrationUrl
    );

    expect((merged as any).fetchedUrl).toBe("https://www.example.com/join");
    expect((merged.registrationMap as any).registrationUrl).toBe(registrationUrl);
    expect(JSON.stringify(merged.registrationMap)).not.toMatch(/page-secret|action-secret|csrf_token|sid=/);
  });

  it("persists fresh runtime evidence while preserving workbook examples", () => {
    const probe = {
      version: 1 as const,
      status: "viable" as const,
      score: 95,
      checkedAt: "2026-07-12T16:00:00.000Z",
      fetchedUrl: "https://site.example/register",
      httpStatus: 200,
      reason: "Actionable public placement path detected",
      signals: ["registration_form", "link_field"]
    };
    const merged = mergeLearningPreflightAnalysis(
      {
        source: "linkbuilding_workbook",
        workbookMetadata: { sourceSheets: ["Instructions"] },
        registrationMap: {
          mode: "unknown",
          fields: {},
          discoveredEntryLinks: [
            {
              url: "https://site.example/members/example",
              evidence: "linkbuilding_workbook_example"
            }
          ]
        }
      },
      {
        source: "html_fetch",
        fetchedUrl: "https://site.example/register",
        httpStatus: 200,
        stages: [{ stage: "registration", status: "detected", url: "https://site.example/register" }],
        registrationMap: {
          mode: "registration",
          registrationUrl: "https://site.example/register",
          fields: { website: { selector: "input[name='website']", kind: "url" } },
          discoveredEntryLinks: [
            {
              url: "https://site.example/register",
              evidence: "registration_link"
            }
          ]
        }
      },
      probe
    );

    expect(merged).toMatchObject({
      source: "html_fetch",
      fetchedUrl: "https://site.example/register",
      workbookMetadata: { sourceSheets: ["Instructions"] },
      registrationMap: {
        mode: "registration",
        registrationUrl: "https://site.example/register",
        fields: { website: { selector: "input[name='website']", kind: "url" } }
      },
      learningPreflight: probe
    });
    expect((merged.registrationMap as { discoveredEntryLinks: unknown[] }).discoveredEntryLinks).toEqual([
      {
        url: "https://site.example/members/example",
        evidence: "linkbuilding_workbook_example"
      },
      {
        url: "https://site.example/register",
        evidence: "registration_link"
      }
    ]);
  });

  it("keeps a typed NodeBB execution bundle immutable while merging discovered links", () => {
    const exact = nodebbExactAnalysis();
    const merged = mergeLearningPreflightAnalysis(
      exact,
      {
        source: "html_fetch",
        fetchedUrl: "https://forum.example/register",
        httpStatus: 200,
        capabilities: {
          registrationFormDetected: true,
          captchaDetected: false,
          botChallengeDetected: false,
          unsupportedRequiredFieldDetected: false
        },
        registrationMap: {
          mode: "registration",
          registrationUrl: "https://forum.example/register",
          fields: {
            email: { selector: "#email", source: "detected" },
            username: { selector: "#username", source: "detected" },
            password: { selector: "#password", source: "detected" },
            passwordConfirmation: { selector: "#password-confirm", source: "detected" },
            description: { selector: "textarea[name='about']", source: "detected" }
          },
          submit: {
            selector: "#register",
            evidence: ["generic_registration_explorer_v2", "form method=post", "form action=/register"]
          },
          extendedRegistration: { kind: "conflicting_exact_contract" },
          discoveredEntryLinks: [{ url: "https://forum.example/user/public", evidence: "profile_link" }]
        }
      },
      learningProbe()
    );

    expect(exactNodebbRegistrationFamilyContract(merged.registrationMap)).not.toBeNull();
    expect(buildRegistrationProbeSchemaFromAnalysis(merged)).toMatchObject({
      registrationAdapter: "nodebb_standard_registration_v1"
    });
    expect(exactForumPublicProfileGate(merged)).toMatchObject({ required: true, family: "nodebb" });
    expect((merged.registrationMap as any).submit.evidence).toContain("nodebb standard registration form observed");
    expect((merged.registrationMap as any).extendedRegistration.kind).toBe("nodebb_standard_registration_v1");
    expect((merged.registrationMap as any).fields.description).toBeUndefined();
    expect((merged.registrationMap as any).discoveredEntryLinks).toEqual([
      { url: "https://forum.example/user/public", evidence: "profile_link" }
    ]);
  });

  it("does not let generic preflight repair a malformed typed NodeBB map", () => {
    const malformed = nodebbExactAnalysis() as any;
    malformed.registrationMap.submit.evidence = ["generic_registration_explorer_v2"];
    const merged = mergeLearningPreflightAnalysis(
      malformed,
      {
        registrationMap: {
          mode: "registration",
          registrationUrl: "https://forum.example/register",
          fields: malformed.registrationMap.fields,
          submit: nodebbExactAnalysis().registrationMap.submit
        }
      },
      learningProbe()
    );

    expect(exactNodebbRegistrationFamilyContract(merged.registrationMap)).toBeNull();
    expect(buildRegistrationProbeSchemaFromAnalysis(merged)).toBeNull();
    expect(exactForumPublicProfileGate(merged)).toMatchObject({
      required: true,
      ready: false,
      family: "nodebb"
    });
    expect((merged.registrationMap as any).submit.evidence).toEqual(["generic_registration_explorer_v2"]);
  });

  it("invalidates executable NodeBB readiness when a fresh exact-route GET contradicts the audited form", () => {
    const exact = nodebbExactAnalysis();
    const merged = mergeLearningPreflightAnalysis(
      exact,
      {
        source: "html_fetch",
        fetchedUrl: "https://forum.example/register",
        httpStatus: 200,
        capabilities: {
          registrationFormDetected: false,
          captchaDetected: false,
          botChallengeDetected: false,
          unsupportedRequiredFieldDetected: false
        },
        registrationMap: {
          mode: "direct_submission",
          registrationUrl: "https://forum.example/register",
          fields: {},
          discoveredEntryLinks: []
        }
      },
      learningProbe()
    );

    expect((merged.registrationMap as any).extendedRegistration.observationEvidence).toBeDefined();
    expect((merged.registrationMap as any).nodebbContractRevalidation).toMatchObject({
      status: "required",
      reason: "fresh_registration_structure_conflict"
    });
    expect(exactNodebbRegistrationFamilyContract(merged.registrationMap)).toBeNull();
    expect(buildRegistrationProbeSchemaFromAnalysis(merged)).toBeNull();
    expect(exactForumPublicProfileGate(merged, "generic_registration_v1")).toMatchObject({
      required: true,
      ready: false,
      family: "nodebb"
    });

    const laterCompatible = mergeLearningPreflightAnalysis(
      merged,
      compatibleNodebbFreshAnalysis("/register"),
      learningProbe(),
      "https://forum.example/register"
    );
    expect((laterCompatible.registrationMap as any).nodebbContractRevalidation.status).toBe("required");
    expect(exactNodebbRegistrationFamilyContract(laterCompatible.registrationMap)).toBeNull();
  });

  it.each([
    ["relative exact action", "/register", "post", true],
    ["absolute exact action", "https://forum.example/register", "post", true],
    ["cross-origin action", "https://evil.example/register", "post", false],
    ["credentialed action", "https://user:secret@forum.example/register", "post", false],
    ["wrong same-origin action", "/create-account", "post", false],
    ["wrong method", "/register", "get", false],
    ["missing action evidence", null, "post", false]
  ])("classifies fresh NodeBB form evidence: %s", (_label, action, method, compatible) => {
    const fresh = compatibleNodebbFreshAnalysis(action, method);
    const merged = mergeLearningPreflightAnalysis(
      nodebbExactAnalysis(),
      fresh,
      learningProbe(),
      "https://forum.example/register"
    );
    expect(Boolean(exactNodebbRegistrationFamilyContract(merged.registrationMap))).toBe(compatible);
    expect((merged.registrationMap as any).nodebbContractRevalidation?.status).toBe(compatible ? undefined : "required");
  });

  it("invalidates a NodeBB contract when the exact attempted route redirects elsewhere", () => {
    const fresh = compatibleNodebbFreshAnalysis("/register") as any;
    fresh.fetchedUrl = "https://forum.example/login";
    fresh.registrationMap.registrationUrl = "https://forum.example/login";
    const merged = mergeLearningPreflightAnalysis(
      nodebbExactAnalysis(),
      fresh,
      { ...learningProbe(), fetchedUrl: "https://forum.example/login" },
      "https://forum.example/register"
    );

    expect((merged.registrationMap as any).nodebbContractRevalidation.status).toBe("required");
    expect(buildRegistrationProbeSchemaFromAnalysis(merged)).toBeNull();
  });
});

function compatibleNodebbFreshAnalysis(action: string | null, method = "post") {
  const evidence = ["generic_registration_explorer_v2", `form method=${method}`];
  if (action) evidence.push(`form action=${action}`);
  return {
    source: "html_fetch",
    fetchedUrl: "https://forum.example/register",
    httpStatus: 200,
    capabilities: {
      registrationFormDetected: true,
      captchaDetected: false,
      botChallengeDetected: false,
      unsupportedRequiredFieldDetected: false
    },
    registrationMap: {
      mode: "registration",
      registrationUrl: "https://forum.example/register",
      fields: {
        email: { selector: "#email", source: "detected" },
        username: { selector: "#username", source: "detected" },
        password: { selector: "#password", source: "detected" },
        passwordConfirmation: { selector: "#password-confirm", source: "detected" }
      },
      submit: { selector: "#register", evidence },
      discoveredEntryLinks: []
    }
  };
}

describe("mapWithConcurrency", () => {
  it("drains in-flight siblings before rethrowing the first failure", async () => {
    let rejectFirst!: () => void;
    let finishSecond!: () => void;
    const firstGate = new Promise<void>((resolve) => { rejectFirst = resolve; });
    const secondGate = new Promise<void>((resolve) => { finishSecond = resolve; });
    let siblingFinished = false;
    let outerSettled = false;
    const startedValues: number[] = [];
    const run = mapWithConcurrency([1, 2, 3], 2, async (value) => {
      startedValues.push(value);
      if (value === 1) {
        await firstGate;
        throw new Error("optimistic_lock_miss");
      }
      await secondGate;
      siblingFinished = true;
      return value;
    });
    void run.catch(() => { outerSettled = true; });

    rejectFirst();
    await new Promise((resolve) => setImmediate(resolve));
    expect(outerSettled).toBe(false);
    expect(siblingFinished).toBe(false);

    finishSecond();
    await expect(run).rejects.toThrow("optimistic_lock_miss");
    expect(siblingFinished).toBe(true);
    expect(startedValues).toEqual([1, 2]);
  });

  it("rethrows an undefined rejection instead of returning a sparse success", async () => {
    await expect(mapWithConcurrency([1], 1, async () => Promise.reject(undefined))).rejects.toBeUndefined();
  });
});

function learningProbe() {
  return {
    version: 1 as const,
    status: "individual_scenario_required" as const,
    score: 55,
    checkedAt: "2026-07-22T12:00:00.000Z",
    fetchedUrl: "https://forum.example/register",
    httpStatus: 200,
    reason: "Registration is exact; placement fields require mapping",
    signals: ["registration_form"]
  };
}

function nodebbExactAnalysis() {
  const registrationUrl = "https://forum.example/register";
  return {
    discoveryEngine: "nodebb",
    registrationMap: {
      mode: "registration",
      registrationUrl,
      fields: {
        email: { selector: "#email", source: "detected" },
        username: { selector: "#username", source: "detected" },
        password: { selector: "#password", source: "detected" },
        passwordConfirmation: { selector: "#password-confirm", source: "detected" }
      },
      submit: {
        selector: "#register",
        evidence: [
          "form component=register/local",
          "form method=post",
          `form action=${registrationUrl}`,
          "nodebb marker=asset-register-client",
          "nodebb marker=legacy-runtime-config",
          "nodebb marker=asset-nodebb-min",
          "nodebb standard registration form observed"
        ]
      },
      extendedRegistration: {
        kind: "nodebb_standard_registration_v1",
        engineMarkerSet: "legacy_runtime",
        registrationUrl,
        registrationActionUrl: registrationUrl,
        formSelector: "form[component='register/local']",
        emailSelector: "#email",
        usernameSelector: "#username",
        passwordSelector: "#password",
        passwordConfirmationSelector: "#password-confirm",
        submitSelector: "#register",
        observationEvidence: {
          observationId: "observation-nodebb-learning-1",
          observationHash: `sha256:${"a".repeat(64)}`,
          analyzerVersion: "historical-added-registration-contract-audit-v1"
        }
      }
    }
  };
}

function nodebbQueueReadyCandidate() {
  const base = candidate("nodebb-durable", 90);
  const analysis = nodebbExactAnalysis() as any;
  analysis.capabilities = {
    registrationFormDetected: true,
    captchaDetected: false,
    botChallengeDetected: false,
    unsupportedRequiredFieldDetected: false
  };
  analysis.registrationMap.blockers = [];
  analysis.learningPreflight = {
    version: 1,
    status: "individual_scenario_required",
    score: 60,
    checkedAt: new Date().toISOString(),
    fetchedUrl: "https://forum.example/register",
    httpStatus: 200,
    reason: "Registration is exact; placement fields require mapping",
    signals: ["registration_form"]
  };
  analysis.anonymousForumPublicProfilePreflight = {
    version: 1,
    family: "nodebb",
    status: "public",
    checkedAt: new Date().toISOString(),
    reason: "Exact member profile is readable in an anonymous GET-only session"
  };
  return {
    ...base,
    domain: "forum.example",
    url: "https://forum.example/",
    analysis,
    site: {
      id: base.siteId,
      status: "candidate",
      updatedAt: new Date("2026-07-22T12:00:00.000Z"),
      disabledUntil: null,
      requiresCaptcha: false,
      permissionSource: "public-registration-reviewed: https://forum.example/register"
    },
    scenario: { id: "scenario-nodebb", status: "candidate", schema: null }
  };
}

describe("resolvePreflightEntryUrl", () => {
  it("uses a discovered registration URL instead of the imported homepage", () => {
    expect(resolvePreflightEntryUrl(
      { registrationMap: { registrationUrl: "https://site.example/signup" } },
      "https://site.example/"
    )).toBe("https://site.example/signup");
  });

  it("keeps the candidate URL when the stored registration URL is not a web URL", () => {
    expect(resolvePreflightEntryUrl(
      { registrationMap: { registrationUrl: "javascript:alert(1)" } },
      "https://site.example/"
    )).toBe("https://site.example/");
  });
});

describe("selectFamilyFirstPreflightCandidates", () => {
  it("prefers a real shared platform marker over unrelated generic sites", () => {
    const generic = candidate("generic", 90);
    const first = {
      ...candidate("wp-first", 80),
      analysis: { platform: "wordpress", registrationMap: { fields: { email: {}, password: {} } } }
    };
    const second = {
      ...candidate("wp-second", 80),
      analysis: { pageTitle: "WordPress", registrationMap: { fields: { email: {}, password: {} } } }
    };

    expect(selectFamilyFirstPreflightCandidates([generic, first, second], 2).map((item) => item.id)).toEqual(["wp-first", "wp-second"]);
  });

  it("does not manufacture a shared family from generic member paths", () => {
    const first = {
      ...candidate("first", 80),
      url: "https://first.example/members/register",
      analysis: { registrationMap: { fields: { email: {}, password: {} } } }
    };
    const second = {
      ...candidate("second", 80),
      url: "https://second.example/members/register",
      analysis: { registrationMap: { fields: { email: {}, password: {} } } }
    };

    expect(selectFamilyFirstPreflightCandidates([first, second], 2).map((item) => item.id)).toEqual(["first", "second"]);
  });
});

describe("selectCurrentDomainRepresentatives", () => {
  it("deduplicates www and bare domains", () => {
    const www = { ...candidate("www", 80), domain: "www.same.example.com" };
    const bareCandidate = candidate("bare", 90);
    const bare = {
      ...bareCandidate,
      domain: "same.example.com",
      analysis: {
        ...bareCandidate.analysis,
        learningPreflight: {
          ...bareCandidate.analysis.learningPreflight,
          checkedAt: new Date(Date.now() + 1_000).toISOString()
        }
      }
    };

    expect(selectCurrentDomainRepresentatives([www, bare]).map((item) => item.id)).toEqual(["bare"]);
  });

  it("keeps the browser-checked sibling instead of a newer stale import row", () => {
    const stale = { ...candidate("stale"), domain: "same.example.com", analysis: {} };
    const checked = { ...candidate("checked", 90), domain: "same.example.com" };

    expect(selectCurrentDomainRepresentatives([stale, checked]).map((item) => item.id)).toEqual(["checked"]);
  });

  it("uses the most recently checked sibling when both have current evidence", () => {
    const now = Date.now();
    const older = {
      ...candidate("older", 90),
      domain: "same.example.com",
      analysis: {
        ...candidate("older", 90).analysis,
        learningPreflight: {
          ...candidate("older", 90).analysis.learningPreflight,
          checkedAt: new Date(now - 60_000).toISOString()
        }
      }
    };
    const newer = {
      ...candidate("newer", 80),
      domain: "same.example.com",
      analysis: {
        ...candidate("newer", 80).analysis,
        learningPreflight: {
          ...candidate("newer", 80).analysis.learningPreflight,
          checkedAt: new Date(now).toISOString()
        }
      }
    };

    expect(selectCurrentDomainRepresentatives([older, newer]).map((item) => item.id)).toEqual(["newer"]);
  });

  it("keeps the newest observation after duplicate-domain preflights expire", () => {
    const older = {
      ...candidate("older", 90),
      domain: "same.example.com",
      analysis: {
        ...candidate("older", 90).analysis,
        learningPreflight: {
          ...candidate("older", 90).analysis.learningPreflight,
          checkedAt: "2025-01-01T09:00:00.000Z"
        }
      }
    };
    const newer = {
      ...candidate("newer", 80),
      domain: "same.example.com",
      analysis: {
        ...candidate("newer", 80).analysis,
        learningPreflight: {
          ...candidate("newer", 80).analysis.learningPreflight,
          checkedAt: "2025-01-01T10:00:00.000Z"
        }
      }
    };

    expect(selectCurrentDomainRepresentatives([older, newer]).map((item) => item.id)).toEqual(["newer"]);
  });
});

describe("public example admission", () => {
  it("quarantines a stale workbook example before any registration browser work", () => {
    expect(publicExampleFailurePreflight("https://stale.example/register", "network_preflight:public_example_http_404:stale.example")).toMatchObject({
      status: "terminal_blocked",
      score: 0,
      fetchedUrl: "https://stale.example/register",
      signals: ["public_example_unavailable"]
    });
  });

  it("retains stale-example evidence as a warning for read-only live-route qualification", () => {
    const warning = "network_preflight:public_example_http_404:stale.example";
    expect(mergeHistoricalPublicExampleWarnings({ learningPreflight: { status: "individual_scenario_required" } }, [warning])).toMatchObject({
      learningPreflight: { status: "individual_scenario_required" },
      workbookHistoricalExamplePreflight: { warnings: [warning] }
    });
  });
});

describe("family preflight quarantine", () => {
  it("keeps a repeated terminal family out of normal preflight until its expiry", () => {
    const analysis = markFamilyPreflightBlocked({}, {
      fingerprint: "read_blog_family:content:email_password",
      reasonCode: "no_actionable_path",
      domains: ["first.example", "second.example"],
      expiresAt: "2026-07-27T12:00:00.000Z"
    });

    expect(isFamilyPreflightBlocked(analysis, new Date("2026-07-13T12:00:00.000Z"))).toBe(true);
    expect(isFamilyPreflightBlocked(analysis, new Date("2026-07-28T12:00:00.000Z"))).toBe(false);
  });
});

describe("shouldRecoverViableCandidateCooldown", () => {
  const viableProbe = {
    version: 1 as const,
    status: "viable" as const,
    score: 90,
    checkedAt: new Date().toISOString(),
    reason: "Actionable public placement path detected",
    signals: ["registration_form", "link_field"]
  };

  it("recovers only an explicitly requested non-active site after a fresh viable probe", () => {
    expect(
      shouldRecoverViableCandidateCooldown(
        true,
        { status: "broken", disabledUntil: new Date(Date.now() + 60_000) },
        viableProbe
      )
    ).toBe(true);
    expect(
      shouldRecoverViableCandidateCooldown(
        false,
        { status: "broken", disabledUntil: new Date(Date.now() + 60_000) },
        viableProbe
      )
    ).toBe(false);
    expect(
      shouldRecoverViableCandidateCooldown(
        true,
        { status: "active", disabledUntil: new Date(Date.now() + 60_000) },
        viableProbe
      )
    ).toBe(false);
  });

  it("does not recover a site when the fresh probe is not viable", () => {
    expect(
      shouldRecoverViableCandidateCooldown(
        true,
        { status: "broken", disabledUntil: new Date(Date.now() + 60_000) },
        { ...viableProbe, status: "cooldown", reason: "Bot challenge detected" }
      )
    ).toBe(false);
  });

  it.each(["inactive", "blocked_for_project", "archived", "placement_only"])(
    "never recovers protected site status %s even when a cooldown is present",
    (status) => {
      expect(
        shouldRecoverViableCandidateCooldown(
          true,
          { status, disabledUntil: new Date(Date.now() + 60_000) },
          viableProbe
        )
      ).toBe(false);
    }
  );
});
