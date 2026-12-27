import { describe, expect, it } from "vitest";
import {
  advanceFullPoolReadOnlyPreflightState,
  buildFullPoolReadOnlyPreflightRequest,
  decodeFullPoolReadOnlyPreflightCursor,
  encodeFullPoolReadOnlyPreflightCursor,
  mergeFullPoolPreflightSummaries,
  planFullPoolReadOnlyPreflight,
  readFullPoolReadOnlyPreflightOptions,
  summarizeFullPoolPreflightResponses,
  isExecutableAddedReadOnlyPreflightCandidate,
  isExecutableFullPoolReadOnlyPreflightCandidate,
  emptyFullPoolPreflightRunAccounting,
  failedFullPoolPreflightWaveOutcome,
  mergeFullPoolPreflightRunAccounting,
  summarizeFullPoolPreflightWaveOutcome,
  type FullPoolReadOnlyCandidate
} from "./full-pool-read-only-preflight";

function candidate(id: string, domain = `${id}.example`, overrides: Partial<FullPoolReadOnlyCandidate> = {}): FullPoolReadOnlyCandidate {
  return {
    id,
    domain,
    url: `https://${domain}/`,
    status: "added",
    analysis: {},
    draftSchema: {},
    updatedAt: new Date("2026-01-01T00:00:00.000Z"),
    site: { status: "candidate" },
    scenario: { status: "candidate", schema: {} },
    ...overrides
  };
}

describe("full-pool read-only preflight coordinator", () => {
  it("is dry-run by default and enforces bounded wave controls", () => {
    expect(readFullPoolReadOnlyPreflightOptions({}, "/tmp/state.json")).toMatchObject({
      execute: false,
      stage: 4,
      waveSize: 25,
      maxWaves: 20,
      waveConcurrency: 1,
      maxPoolSize: 5_000,
      addedOnly: false,
      resetCursor: false,
      statePath: "/tmp/state.json"
    });
    expect(readFullPoolReadOnlyPreflightOptions({ FULL_POOL_PREFLIGHT_EXECUTE: "1" }, "/tmp/state.json").execute).toBe(false);
    expect(readFullPoolReadOnlyPreflightOptions({ FULL_POOL_PREFLIGHT_EXECUTE: "true" }, "/tmp/state.json").execute).toBe(true);
    expect(readFullPoolReadOnlyPreflightOptions({ FULL_POOL_PREFLIGHT_ADDED_ONLY: "true" }, "/tmp/state.json").addedOnly).toBe(true);
    expect(readFullPoolReadOnlyPreflightOptions({ FULL_POOL_PREFLIGHT_ADDED_ONLY: "1" }, "/tmp/state.json").addedOnly).toBe(false);
    expect(() => readFullPoolReadOnlyPreflightOptions({ FULL_POOL_PREFLIGHT_WAVE_SIZE: "26" }, "/tmp/state.json")).toThrow("1 to 25");
    expect(() => readFullPoolReadOnlyPreflightOptions({ FULL_POOL_PREFLIGHT_MAX_WAVES: "101" }, "/tmp/state.json")).toThrow("1 to 100");
    expect(() => readFullPoolReadOnlyPreflightOptions({ FULL_POOL_PREFLIGHT_WAVE_CONCURRENCY: "5" }, "/tmp/state.json")).toThrow("1 to 4");
  });

  it("plans at most 500 unique inactive domains in deterministic 25-site waves", () => {
    const rows = Array.from({ length: 510 }, (_, index) => candidate(`candidate-${String(index).padStart(3, "0")}`));
    rows.push(candidate("duplicate", "www.candidate-000.example"));
    rows.push(candidate("active", "active.example", { site: { status: "active" }, scenario: { status: "active", schema: {} } }));
    rows.push(candidate("stage-two", "stage-two.example", {
      scenario: { status: "candidate", schema: { placementRecipe: { placementType: "profile" } } }
    }));

    const plan = planFullPoolReadOnlyPreflight(rows.reverse(), {
      stage: 4,
      waveSize: 25,
      maxWaves: 20
    });

    expect(plan.selectedForStage).toBe(510);
    expect(plan.plannedCandidates).toBe(500);
    expect(plan.remainingAfterPlan).toBe(10);
    expect(plan.waves).toHaveLength(20);
    expect(plan.waves.every((wave) => wave.candidateIds.length === 25)).toBe(true);
    expect(plan.completeAfterPlan).toBe(false);
    expect(plan.nextCursor).toBeTruthy();
  });

  it("resumes strictly after the last domain without offset skips", () => {
    const rows = [candidate("c"), candidate("a"), candidate("b")];
    const first = planFullPoolReadOnlyPreflight(rows, { stage: 4, waveSize: 2, maxWaves: 1 });
    const resumed = planFullPoolReadOnlyPreflight(rows, {
      stage: 4,
      waveSize: 2,
      maxWaves: 1,
      cursor: first.nextCursor ?? undefined
    });

    expect(first.waves[0].candidateIds).toEqual(["a", "b"]);
    expect(resumed.waves[0].candidateIds).toEqual(["c"]);
    expect(resumed.remainingAfterPlan).toBe(0);
    expect(resumed.completeAfterPlan).toBe(true);
  });

  it("plans added-only waves only for candidates the non-force endpoint will check", () => {
    const fresh = {
      version: 1,
      strategyVersion: 2,
      status: "viable",
      score: 80,
      checkedAt: new Date().toISOString(),
      reason: "fresh",
      signals: []
    };
    const rows = [
      candidate("stale", "stale.example"),
      candidate("fresh", "fresh.example", { analysis: { learningPreflight: fresh } }),
      candidate("forum", "forum.example", {
        analysis: {
          learningPreflight: fresh,
          registrationProbe: { registrationAdapter: "phpbb3_standard_v1" }
        }
      }),
      candidate("not-added", "not-added.example", { status: "manual_review" }),
      candidate("family-blocked", "family-blocked.example", {
        analysis: {
          familyPreflight: {
            status: "blocked",
            expiresAt: new Date(Date.now() + 60_000).toISOString()
          }
        }
      }),
      candidate("cooldown", "cooldown.example", {
        site: { status: "candidate", disabledUntil: new Date(Date.now() + 60_000) }
      })
    ];

    expect(isExecutableAddedReadOnlyPreflightCandidate(rows[0])).toBe(true);
    expect(isExecutableAddedReadOnlyPreflightCandidate(rows[1])).toBe(false);
    expect(isExecutableAddedReadOnlyPreflightCandidate(rows[2])).toBe(true);
    expect(isExecutableAddedReadOnlyPreflightCandidate(rows[3])).toBe(false);
    expect(isExecutableAddedReadOnlyPreflightCandidate(rows[4])).toBe(false);
    expect(isExecutableAddedReadOnlyPreflightCandidate(rows[5])).toBe(false);

    const plan = planFullPoolReadOnlyPreflight(rows, {
      stage: 4,
      waveSize: 25,
      maxWaves: 20,
      addedOnly: true
    });
    expect(plan.selectedForStage).toBe(2);
    expect(plan.waves).toEqual([expect.objectContaining({ candidateIds: ["forum", "stale"] })]);
  });

  it("uses the same non-force eligibility in broad mode, so explicit-id waves do not advance over endpoint no-ops", () => {
    const fresh = {
      version: 1,
      strategyVersion: 2,
      status: "viable",
      score: 80,
      checkedAt: new Date().toISOString(),
      reason: "fresh",
      signals: []
    };
    const rows = [
      candidate("manual", "manual.example", { status: "manual_review" }),
      candidate("fresh", "fresh.example", { status: "testing", analysis: { learningPreflight: fresh } }),
      candidate("family-blocked", "family-blocked.example", {
        status: "testing",
        analysis: { familyPreflight: { status: "blocked", expiresAt: new Date(Date.now() + 60_000).toISOString() } }
      }),
      candidate("cooldown", "cooldown.example", {
        status: "testing",
        site: { status: "candidate", disabledUntil: new Date(Date.now() + 60_000) }
      })
    ];

    expect(isExecutableFullPoolReadOnlyPreflightCandidate(rows[0])).toBe(true);
    expect(isExecutableFullPoolReadOnlyPreflightCandidate(rows[1])).toBe(false);
    expect(isExecutableFullPoolReadOnlyPreflightCandidate(rows[2])).toBe(false);
    expect(isExecutableFullPoolReadOnlyPreflightCandidate(rows[3])).toBe(false);

    const plan = planFullPoolReadOnlyPreflight(rows, { stage: 4, waveSize: 25, maxWaves: 1 });
    expect(plan.selectedForStage).toBe(1);
    expect(plan.waves[0]?.candidateIds).toEqual(["manual"]);
  });

  it("reports explicit-id wave checked, skipped, and error counts without retaining ids", () => {
    const wave = {
      index: 1,
      candidateIds: ["one", "two", "three"],
      firstDomain: "one.example",
      lastDomain: "three.example"
    };
    const fulfilled = summarizeFullPoolPreflightWaveOutcome(wave, { checked: 2, counts: {}, candidates: [] });
    const accounting = mergeFullPoolPreflightRunAccounting(
      mergeFullPoolPreflightRunAccounting(emptyFullPoolPreflightRunAccounting(), fulfilled),
      failedFullPoolPreflightWaveOutcome({ ...wave, candidateIds: ["four"] })
    );
    expect(fulfilled).toEqual({ requested: 3, checked: 2, skipped: 1, errors: 0 });
    expect(accounting).toEqual({ requested: 4, checked: 2, skipped: 1, errors: 1 });
    expect(JSON.stringify(accounting)).not.toMatch(/one|two|three|four/);
  });

  it("binds cursors to their stage and emits only a read-only preflight request", () => {
    const cursor = encodeFullPoolReadOnlyPreflightCursor(4, "www.example.com");
    expect(decodeFullPoolReadOnlyPreflightCursor(cursor, 4)).toEqual({ version: 1, stage: 4, afterDomain: "example.com" });
    expect(() => decodeFullPoolReadOnlyPreflightCursor(cursor, 3)).toThrow("different stage");
    const addedOnlyCursor = encodeFullPoolReadOnlyPreflightCursor(4, "added.example", true);
    expect(decodeFullPoolReadOnlyPreflightCursor(addedOnlyCursor, 4, true)).toMatchObject({
      stage: 4,
      afterDomain: "added.example",
      addedOnly: true
    });
    expect(() => decodeFullPoolReadOnlyPreflightCursor(addedOnlyCursor, 4)).toThrow("selection mode");

    const request = buildFullPoolReadOnlyPreflightRequest({
      index: 1,
      candidateIds: ["one", "two"],
      firstDomain: "one.example",
      lastDomain: "two.example"
    }, { stage: 4 });
    expect(request).toEqual({ stage: 4, limit: 2, candidateIds: ["one", "two"] });
    expect(JSON.stringify(request)).not.toMatch(/registration|captcha|mapping|placement|queue/i);
  });

  it("reduces verbose API responses to bounded aggregate counters", () => {
    const summary = summarizeFullPoolPreflightResponses([{
      checked: 2,
      counts: { viable: 1, cooldown: 1 },
      candidates: [
        { id: "secret-id", proxyFallbackAttempted: true, proxyFallbackImproved: true, password: "hidden" },
        { id: "second", proxyFallbackAttempted: false }
      ]
    }, {
      checked: 1,
      counts: { viable: 1 },
      candidates: [{ id: "third", proxyFallbackAttempted: true, proxyFallbackImproved: false }]
    }]);

    expect(summary).toEqual({
      checked: 3,
      counts: { viable: 2, cooldown: 1 },
      reasons: {},
      familyBlocks: {},
      proxyFallback: { attempted: 2, improved: 1 }
    });
    expect(JSON.stringify(summary)).not.toContain("hidden");
    expect(JSON.stringify(summary)).not.toContain("secret-id");
    expect(mergeFullPoolPreflightSummaries(
      summary,
      { checked: 2, counts: { cooldown: 2 }, reasons: {}, familyBlocks: {}, proxyFallback: { attempted: 1, improved: 0 } }
    )).toEqual({
      checked: 5,
      counts: { viable: 2, cooldown: 3 },
      reasons: {},
      familyBlocks: {},
      proxyFallback: { attempted: 3, improved: 1 }
    });
  });

  it("advances compact resumable state using aggregate counters only", () => {
    const cursor = encodeFullPoolReadOnlyPreflightCursor(4, "two.example");
    const state = advanceFullPoolReadOnlyPreflightState({
      previous: {
        version: 1,
        stage: 4,
        cursor: encodeFullPoolReadOnlyPreflightCursor(4, "one.example"),
        processedCandidates: 25,
        checkedCandidates: 20,
        completedWaves: 1,
        counts: { viable: 20 },
        reasons: { "Fresh form observed": 20 },
        familyBlocks: { repeated_network_failure: 1 },
        proxyFallback: { attempted: 2, improved: 1 },
        completed: false,
        updatedAt: "2026-07-16T00:00:00.000Z"
      },
      stage: 4,
      cursor,
      processedThisRun: 25,
      completedWavesThisRun: 1,
      summary: {
        checked: 22,
        counts: { viable: 21, cooldown: 1 },
        reasons: { "Fresh form observed": 21, "HTTP 404": 1 },
        familyBlocks: { repeated_network_failure: 1 },
        proxyFallback: { attempted: 3, improved: 2 }
      },
      completed: false,
      updatedAt: "2026-07-17T00:00:00.000Z"
    });

    expect(state).toMatchObject({
      cursor,
      processedCandidates: 50,
      checkedCandidates: 42,
      completedWaves: 2,
      counts: { viable: 41, cooldown: 1 },
      reasons: { "Fresh form observed": 41, "HTTP 404": 1 },
      familyBlocks: { repeated_network_failure: 2 },
      proxyFallback: { attempted: 5, improved: 3 }
    });
    expect(JSON.stringify(state)).not.toMatch(/candidateIds|password|secret/i);
  });

  it("aggregates bounded unsuitable reasons and family blocks without retaining domains", () => {
    const summary = summarizeFullPoolPreflightResponses([{
      checked: 2,
      counts: { terminal_blocked: 2 },
      candidates: [
        { reason: "HTTP 404 for https://dead.example/register" },
        { reason: "HTTP 404 for https://another.example/register" }
      ],
      familyBlocks: [{ reasonCode: "Repeated network failure" }]
    }]);

    expect(summary.reasons).toEqual({ "HTTP 404 for <url>": 2 });
    expect(summary.familyBlocks).toEqual({ repeated_network_failure: 1 });
    expect(JSON.stringify(summary)).not.toMatch(/dead\.example|another\.example/);
  });
});
