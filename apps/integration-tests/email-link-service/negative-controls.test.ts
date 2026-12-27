/**
 * W1c / W1-fix: the full-service negative-control PREDICATES discriminate. Scope, stated honestly: this unit test checks
 * the harness predicates (infra/test/email-link-service/controls.cjs) against facts RECORDED on the base product
 * (synthetic baseline). It does not exercise the product and stays green whatever the product
 * does today; the lead's integrated run rebuilds the images and re-runs the controls full-service on the integrated
 * product, and only that run is evidence for it.
 *
 * Every recorded run's sanitized facts (written by the driver from the terminal READ ONLY durable snapshot and the
 * fixture/mail oracles, collected by infra/test/email-link-service/collect-control-facts.py into
 * infra/test/email-link-service/evidence/W1c-facts/) is run through EVERY variant's check:
 *   - it passes its own variant's check and derives its recorded EMAIL_VERIFIED label and branch;
 *   - it fails every other variant's check;
 *   - a single success leak (a completed e-mail verification, a verified fixture account, a consumed artifact, a second
 *     attempt or registration) turns a passing negative control into a failing one;
 *   - one targeted mutation per behaviour predicate, each asserting that predicate's own failure code, so removing or
 *     weakening that one predicate turns this test red (the scenario/knob checks alone do not carry it);
 *   - the positive label needs every independent sign of the confirmation at once;
 *   - any change caused by the replay, or any acceptance of the replayed calls, fails the replay check.
 * The facts are product outcomes recorded by real full-service runs; the mutations are applied to copies of them.
 * No Docker, no database, no network.
 */
import { readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const HARNESS = resolve(__dirname, "../../../infra/test/email-link-service");
const FACTS_DIR = join(HARNESS, "evidence/W1c-facts");
const SUPERSEDED_DIR = join(HARNESS, "evidence/W1c-facts-superseded");
const controls = createRequire(__filename)(join(HARNESS, "controls.cjs")) as {
  VARIANTS: readonly string[];
  NEGATIVE_VARIANTS: readonly string[];
  classify(facts: Facts): { EMAIL_VERIFIED: string; VERIFIED_PUBLIC: boolean; fullEmailSuccess: boolean };
  checkControl(variant: string, facts: Facts): { pass: boolean; failures: string[]; EMAIL_VERIFIED: string; branch: string | null };
  checkReplay(replay: unknown): { pass: boolean; failures: string[] };
};

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Facts = Record<string, any> & { variant: string };
type Recorded = {
  file: string;
  variant: string;
  source: {
    namespace: string;
    harnessCommit: string;
    sourceCommit: string;
    driverExit: number;
    observerExit: number;
    controlKnobs: { workerEmailVerificationMaxPolls: number | null } | null;
  };
  facts: Facts;
  expected: { EMAIL_VERIFIED: string; VERIFIED_PUBLIC: boolean; branch: string | null };
  replay?: unknown;
};

const load = (dir: string): Recorded[] =>
  readdirSync(dir)
    .filter((name) => name.endsWith(".json"))
    .sort()
    .map((file) => ({ file, ...(JSON.parse(readFileSync(join(dir, file), "utf8")) as Omit<Recorded, "file">) }));
const recorded = load(FACTS_DIR);
const superseded = load(SUPERSEDED_DIR);
const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
// normal and replay share the positive check (replay adds checkReplay on top).
const group = (variant: string) => (variant === "replay" ? "normal" : variant);
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const verifyEmailWork = (facts: Facts) => facts.works.find((work: any) => work.kind === "VERIFY_EMAIL");
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Work = Record<string, any>;
const worksOf = (facts: Facts, kind: string): Work[] => facts.works.filter((w: Work) => w.kind === kind);
const work = (kind: string, settledFact: string, extra: Partial<Work> = {}): Work => ({
  kind, settledFact, settlements: 1, disposition: null, next: null, diagnosticRef: null, operation: null, ...extra,
});
const ENDED = "email-verification-mail-timeout:verification_reservation_ended";
/** Turns the last VERIFY_EMAIL work into the product's ended-reservation stop. */
const endLastWait = (f: Facts) => {
  const ve = worksOf(f, "VERIFY_EMAIL");
  Object.assign(ve[ve.length - 1], { settledFact: "WORK_STOPPED", disposition: "UNSUPPORTED", next: "NEW_INTENT", diagnosticRef: ENDED });
};
const dropOneWait = (f: Facts) => { f.works.splice(f.works.indexOf(worksOf(f, "VERIFY_EMAIL")[0]), 1); };
const loginIntent = (f: Facts) => f.intents.find((i: Work) => i.operation === "LOGIN_SUBMIT");
// FULFILLMENT_EMAIL_VERIFICATION_MAX_POLLS per variant: the product default (null) except where the lead decision
// allows 1 (wrong-recipient, ambiguous, and a2 since the W1-fix revision). Disclosed in each run's control knobs.
const MAX_POLLS: Record<string, number | null> = {
  normal: null, replay: null, "missing-mail": null, stale: null, uncertain: null, "wrong-recipient": 1, ambiguous: 1, a2: 1,
};

describe("W1c negative controls over recorded full-service facts", () => {
  it("every variant has a recorded full-service run on the W1b images that exited 0", () => {
    expect([...new Set(recorded.map((row) => row.variant))].sort()).toEqual([...controls.VARIANTS].sort());
    for (const row of recorded) {
      expect(row.facts.schema).toBe("elk-control-facts/v1");
      expect(row.facts.variant).toBe(row.variant);
      expect(row.source.sourceCommit).toBe("0000000000000000000000000000000000000000");
      expect([row.source.driverExit, row.source.observerExit]).toEqual([0, 0]);
      expect(row.source.namespace).toMatch(/^elk[0-9a-f]{8}$/);
      // The positive driver's result does not echo the knobs (runtime.cjs refuses any non-default knob for normal/replay);
      // every negative control's result records them, and they must be exactly the disclosed ones.
      if (row.source.controlKnobs === null) expect(["normal", "replay"]).toContain(row.variant);
      else expect({ variant: row.variant, maxPolls: row.source.controlKnobs.workerEmailVerificationMaxPolls }).toEqual({ variant: row.variant, maxPolls: MAX_POLLS[row.variant] });
    }
  });

  for (const row of recorded) {
    it(`${row.file}: passes only its own variant (${row.variant}) and derives ${row.expected.EMAIL_VERIFIED}`, () => {
      const own = controls.checkControl(row.variant, row.facts);
      expect(own.failures).toEqual([]);
      expect([own.EMAIL_VERIFIED, controls.classify(row.facts).VERIFIED_PUBLIC, own.branch]).toEqual([
        row.expected.EMAIL_VERIFIED,
        row.expected.VERIFIED_PUBLIC,
        row.expected.branch,
      ]);
      const others = controls.VARIANTS.filter((variant) => group(variant) !== group(row.variant));
      for (const variant of others) {
        expect({ variant, pass: controls.checkControl(variant, row.facts).pass }).toEqual({ variant, pass: false });
      }
      if (controls.NEGATIVE_VARIANTS.includes(row.variant)) {
        expect(controls.classify(row.facts).EMAIL_VERIFIED).not.toBe("CONFIRMED_BY_LINK");
        expect(controls.classify(row.facts).fullEmailSuccess).toBe(false);
        expect(row.facts.finalAccountState).not.toBe("VERIFIED");
      }
    });
  }

  const leaks: Array<[string, (facts: Facts) => void]> = [
    ["the VERIFY_EMAIL work settles EMAIL_VERIFICATION_COMPLETED", (f) => { verifyEmailWork(f).settledFact = "EMAIL_VERIFICATION_COMPLETED"; }],
    ["the fulfillment state says VERIFIED", (f) => { f.finalAccountState = "VERIFIED"; }],
    ["the fixture account is verified", (f) => { f.fixture.emailVerified = true; }],
    ["a fixture verification record is consumed", (f) => { f.fixture.verificationsConsumed += 1; }],
    ["an extra artifact is consumed", (f) => { f.artifacts.consumed += 1; }],
    ["the reservation is CONSUMED", (f) => { f.lifecycle.consumed = true; f.lifecycle.statuses = ["CONSUMED"]; }],
    ["a second conveyor attempt exists", (f) => { f.attempt.count += 1; }],
    ["a second registration submit", (f) => { f.attempt.registrationSubmits += 1; }],
    ["the attempt reached VERIFIED_PUBLIC", (f) => { f.attempt.outcome = "VERIFIED_PUBLIC"; f.attempt.verifiedPublic = true; f.publicEvidence = 1; }],
  ];
  for (const row of recorded.filter((r) => controls.NEGATIVE_VARIANTS.includes(r.variant))) {
    // A2 may place: VERIFIED_PUBLIC is its recorded outcome, not a leak (its own test below proves the label stays
    // NOT_CONFIRMED_A2_FALLBACK and fullEmailSuccess false with or without a public placement).
    for (const [label, leak] of leaks.filter(([label]) => !(row.variant === "a2" && label === "the attempt reached VERIFIED_PUBLIC"))) {
      it(`${row.file}: fails when ${label}`, () => {
        const facts = clone(row.facts);
        leak(facts);
        expect(controls.checkControl(row.variant, facts).pass).toBe(false);
      });
    }
  }

  // A control whose knob did not take effect (the oracles show the positive configuration) must not pass as that control.
  const knobNotApplied: Record<string, (facts: Facts) => void> = {
    "missing-mail": (f) => { f.fixture.config.deliver = true; },
    a2: (f) => { f.fixture.config.loginBeforeVerify = false; },
    "wrong-recipient": (f) => { f.mail.scenario = "normal"; f.mail.scenarioApplied = 0; },
    stale: (f) => { f.mail.scenario = "normal"; f.mail.scenarioApplied = 0; },
    ambiguous: (f) => { f.mail.scenario = "normal"; f.mail.scenarioApplied = 0; },
    uncertain: (f) => { f.fixture.config.verifyRedirect = false; },
  };
  it("names a knob-not-applied mutation for every negative variant", () => {
    expect(Object.keys(knobNotApplied).sort()).toEqual([...controls.NEGATIVE_VARIANTS].sort());
  });
  for (const row of recorded.filter((r) => controls.NEGATIVE_VARIANTS.includes(r.variant))) {
    it(`${row.file}: fails when the oracles show the variant's knob did not take effect`, () => {
      const facts = clone(row.facts);
      knobNotApplied[row.variant](facts);
      expect(controls.checkControl(row.variant, facts).pass).toBe(false);
    });
  }

  // One targeted mutation per behaviour predicate: [variant whose recorded facts are mutated, label, mutation, the failure
  // code of the ONE predicate that must catch it]. The assertion names the code, so deleting or weakening that predicate
  // fails this test even where another predicate would also reject the mutated facts.
  const targeted: Array<[string, string, (f: Facts) => void, string]> = [
    // missing-mail family, budget and branch
    ["wrong-recipient", "the reservation ends on the last wait (not allowed for wrong-recipient)", endLastWait, "RESERVATION_ENDED_NOT_EXPECTED"],
    ["wrong-recipient", "6 no-mail waits instead of 7 before the probe", dropOneWait, "VERIFY_EMAIL_BUDGET_NOT_SPENT"],
    ["wrong-recipient", "an 8th VERIFY_EMAIL work", (f) => { f.works.splice(f.works.indexOf(worksOf(f, "VERIFY_EMAIL")[0]), 0, { ...worksOf(f, "VERIFY_EMAIL")[0] }); }, "VERIFY_EMAIL_COUNT_OUT_OF_BUDGET"],
    ["wrong-recipient", "a wait stops on another reason", (f) => { worksOf(f, "VERIFY_EMAIL")[2].diagnosticRef = "email-verification-mail:ambiguous"; }, "VERIFY_EMAIL_NOT_NO_MAIL_TIMEOUTS"],
    ["wrong-recipient", "the probe login is accepted by the site", (f) => { f.fixture.responses = f.fixture.responses.map((r: string) => (r === "login:401" ? "login:303" : r)); }, "PROBE_LOGIN_NOT_REFUSED"],
    ["wrong-recipient", "the refused probe proves the account", (f) => { f.attempt.accountProven = true; }, "PROBE_REFUSAL_NOT_RECORDED"],
    ["wrong-recipient", "the probe's LOGIN_SUBMIT reconciles as an existing effect", (f) => { loginIntent(f).reconciliationCode = "CLEAN_LOGIN_COMPLETED"; }, "PROBE_REFUSAL_NOT_RECORDED"],
    ["wrong-recipient", "no probe intent was recorded", (f) => { f.intents = f.intents.filter((i: Work) => i.operation !== "LOGIN_SUBMIT"); }, "PROBE_REFUSAL_NOT_RECORDED"],
    ["wrong-recipient", "two probes", (f) => { f.works.push(work("CLEAN_LOGIN", "CLEAN_LOGIN_COMPLETED")); }, "NOT_EXACTLY_ONE_LOGIN_PROBE"],
    ["wrong-recipient", "the final stop is not the refused probe", (f) => { f.finalResult.diagnosticRef = "reconciliation:login_submit:indeterminate"; }, "FINAL_NOT_PROBE_REFUSED"],
    ["missing-mail", "the mailbox returned mail", (f) => { f.mail.fetched = 1; }, "MAILBOX_NOT_POLLED_EMPTY"],
    ["missing-mail", "the reservation ends after a single wait (early end)", (f) => { f.works = f.works.filter((w: Work) => w.kind !== "VERIFY_EMAIL" || w.diagnosticRef === ENDED); }, "RESERVATION_ENDED_BEFORE_BUDGET_USED"],
    ["missing-mail", "the reservation ends after 5 waits", dropOneWait, "RESERVATION_ENDED_BEFORE_BUDGET_USED"],
    ["missing-mail", "the reservation was cancelled, not expired", (f) => { f.lifecycle.statuses = ["CANCELLED"]; }, "RESERVATION_NOT_EXPIRED_BY_TTL"],
    ["missing-mail", "the reservation is still ACTIVE", (f) => { f.lifecycle.statuses = ["ACTIVE"]; }, "RESERVATION_NOT_EXPIRED_BY_TTL"],
    ["missing-mail", "a second reservation", (f) => { f.lifecycle.count = 2; f.lifecycle.statuses = ["EXPIRED", "ACTIVE"]; }, "RESERVATION_NOT_EXPIRED_BY_TTL"],
    ["missing-mail", "the ended stop is followed by another wait", (f) => { const ve = worksOf(f, "VERIFY_EMAIL"); f.works.push({ ...ve[0] }); }, "VERIFY_EMAIL_NOT_NO_MAIL_TIMEOUTS"],
    ["missing-mail", "a login probe after the ended reservation", (f) => { f.works.push(work("CLEAN_LOGIN", "CLEAN_LOGIN_COMPLETED")); f.fixture.posts.login = 1; }, "PROBE_AFTER_RESERVATION_ENDED"],
    ["missing-mail", "the final stop is not the ended reservation", (f) => { f.finalResult.diagnosticRef = "email-verification-mail:ambiguous"; }, "FINAL_NOT_RESERVATION_ENDED"],
    // stale / ambiguous
    ["stale", "a login probe after the stale stop", (f) => { f.works.push(work("CLEAN_LOGIN", "CLEAN_LOGIN_COMPLETED")); }, "PROBE_AFTER_STALE"],
    ["stale", "a second wait", (f) => { f.works.push({ ...verifyEmailWork(f) }); }, "VERIFY_EMAIL_NOT_STALE_STOP"],
    ["stale", "the final stop is another reason", (f) => { f.finalResult.diagnosticRef = ENDED; }, "FINAL_NOT_STALE_STOP"],
    ["stale", "the stale mail was never read", (f) => { f.mail.fetched = 0; }, "STALE_MAIL_NOT_READ"],
    ["ambiguous", "a login probe after the ambiguous stop", (f) => { f.works.push(work("CLEAN_LOGIN", "CLEAN_LOGIN_COMPLETED")); }, "PROBE_AFTER_AMBIGUOUS"],
    ["ambiguous", "the ambiguous stop is retried as transient", (f) => { Object.assign(verifyEmailWork(f), { disposition: "TRANSIENT", next: "RETRY_LATER" }); }, "VERIFY_EMAIL_NOT_AMBIGUOUS_STOP"],
    ["ambiguous", "only one of the two mails was read", (f) => { f.mail.fetched = 1; }, "AMBIGUOUS_MAIL_NOT_READ"],
    ["ambiguous", "the final stop is another reason", (f) => { f.finalResult.diagnosticRef = ENDED; }, "FINAL_NOT_AMBIGUOUS_STOP"],
    // uncertain
    ["uncertain", "no reconciliation of the uncertain dispatch", (f) => { f.works = f.works.filter((w: Work) => w.kind !== "RECONCILE"); }, "NO_RECONCILIATION"],
    ["uncertain", "the link was followed twice", (f) => { f.fixture.verifyGets = [302, 302]; }, "VERIFY_LINK_NOT_EXACTLY_ONCE"],
    ["uncertain", "the dispatch reconciles as absent", (f) => { f.intents.find((i: Work) => i.operation === "EMAIL_VERIFICATION_SUBMIT").reconciliationCode = "EFFECT_ABSENT"; }, "EMAIL_VERIFICATION_SUBMIT_NOT_INDETERMINATE"],
    ["uncertain", "an artifact event on another work", (f) => { f.artifacts.allOnVerifyEmailWork = false; }, "ARTIFACT_NOT_ONE_USE"],
    ["uncertain", "the wait settles another fact", (f) => { verifyEmailWork(f).diagnosticRef = "email_verification:other"; }, "VERIFY_EMAIL_NOT_UNCERTAIN"],
    ["uncertain", "a login after the indeterminate stop", (f) => { f.works.push(work("CLEAN_LOGIN", "CLEAN_LOGIN_COMPLETED")); }, "LOGIN_AFTER_INDETERMINATE"],
    ["uncertain", "the final stop is not indeterminate", (f) => { f.finalResult.disposition = "UNSUPPORTED"; }, "FINAL_NOT_INDETERMINATE"],
    // a2 (MAX_POLLS=1): the A2 probe really ran and proved the account, never the e-mail
    ["a2", "the reservation ends before the probe", endLastWait, "RESERVATION_ENDED_NOT_EXPECTED"],
    ["a2", "6 no-mail waits instead of 7 before the probe", dropOneWait, "VERIFY_EMAIL_BUDGET_NOT_SPENT"],
    ["a2", "the probe login is refused", (f) => { worksOf(f, "CLEAN_LOGIN")[0].settledFact = "MUTATION_DISPATCH_UNCERTAIN"; f.fixture.responses = f.fixture.responses.map((r: string) => (r === "login:303" ? "login:401" : r)); }, "A2_PROBE_NOT_PROVEN"],
    ["a2", "the account proof is not recorded on the attempt", (f) => { f.attempt.accountProven = false; }, "A2_ACCOUNT_PROOF_NOT_RECORDED"],
    ["a2", "no probe intent was recorded", (f) => { f.intents = f.intents.filter((i: Work) => i.operation !== "LOGIN_SUBMIT"); }, "A2_ACCOUNT_PROOF_NOT_RECORDED"],
    ["a2", "the proven account is not placed", (f) => { f.works = f.works.filter((w: Work) => w.kind !== "PLACE"); }, "A2_DID_NOT_PROCEED_TO_PLACE"],
    ["a2", "the state does not record the missing mail", (f) => { f.verificationMailMissing = false; }, "EMAIL_VERIFIED_LABEL"],
    ["a2", "no login probe", (f) => { f.works = f.works.filter((w: Work) => w.kind !== "CLEAN_LOGIN"); f.fixture.posts.login = 0; }, "NOT_EXACTLY_ONE_LOGIN_PROBE"],
    ["a2", "the mailbox returned mail", (f) => { f.mail.fetched = 1; }, "MAILBOX_NOT_POLLED_EMPTY"],
    // wrong-recipient: the misaddressed mail must really have been read by the product
    ["wrong-recipient", "the misaddressed mail was never read", (f) => { f.mail.fetched = 0; }, "WRONG_RECIPIENT_MAIL_NOT_READ"],
    ["wrong-recipient", "the mailbox TLS failed", (f) => { f.mail.tlsFailures = 1; }, "WRONG_RECIPIENT_MAIL_NOT_READ"],
  ];
  // Predicates every negative control shares (commonNegative), mutated on every negative variant's recorded facts.
  const common: Array<[string, (f: Facts) => void, string]> = [
    ["an intent left PREPARED", (f) => { f.intents.push({ operation: "LOGIN_SUBMIT", status: "PREPARED", reconciliationCode: null }); }, "INTENT_LEFT_OPEN"],
    ["an intent left DISPATCHED", (f) => { f.intents.push({ operation: "LOGIN_SUBMIT", status: "DISPATCHED", reconciliationCode: null }); }, "INTENT_LEFT_OPEN"],
    ["an intent left RECONCILIATION_REQUIRED", (f) => { f.intents.push({ operation: "LOGIN_SUBMIT", status: "RECONCILIATION_REQUIRED", reconciliationCode: null }); }, "INTENT_LEFT_OPEN"],
    ["the mailbox is not READY by the product probe", (f) => { f.mailboxHealth = ["UNAVAILABLE"]; }, "MAILBOX_NOT_READY_BY_PRODUCT_PROBE"],
    ["a model cost", (f) => { f.modelCosts = 1; }, "MODEL_COST_OR_LEGACY_PLACEMENT"],
    ["a legacy placement", (f) => { f.legacyPlacements = 1; }, "MODEL_COST_OR_LEGACY_PLACEMENT"],
    ["the fixture refused a write over its ceiling", (f) => { f.fixture.rejectedPosts = 1; }, "FIXTURE_WRITE_CEILING_HIT"],
    ["a work settled twice", (f) => { f.works[0].settlements = 2; }, "WORK_NOT_SETTLED_ONCE"],
    ["a second REGISTER work", (f) => { f.works.push({ ...worksOf(f, "REGISTER")[0] }); }, "REGISTER_WORK"],
    ["the state says VERIFIED", (f) => { f.finalAccountState = "VERIFIED"; }, "EMAIL_VERIFICATION_COMPLETED_PRESENT"],
  ];
  // Controls that never dispatch the link (all but uncertain): no e-mail verification intent and no GET /verify at all,
  // and the EMAIL_VERIFIED label is checked on its own (an indeterminate e-mail submit would relabel the run).
  const noDispatch: Array<[string, (f: Facts) => void, string]> = [
    ["an e-mail verification submit intent", (f) => { f.intents.push({ operation: "EMAIL_VERIFICATION_SUBMIT", status: "SETTLED", reconciliationCode: "EFFECT_ABSENT" }); }, "EMAIL_VERIFICATION_SUBMIT_PRESENT"],
    ["the verify link was requested", (f) => { f.fixture.verifyGets = [302]; }, "VERIFY_LINK_REQUESTED"],
    ["an indeterminate e-mail submit relabels the run", (f) => {
      f.intents.push({ operation: "EMAIL_VERIFICATION_SUBMIT", status: "SETTLED", reconciliationCode: "INDETERMINATE" });
      if (f.finalResult) f.finalResult.disposition = "INDETERMINATE";
    }, "EMAIL_VERIFIED_LABEL"],
  ];
  it("names targeted predicate mutations for every negative variant", () => {
    expect([...new Set(targeted.map(([variant]) => variant))].sort()).toEqual([...controls.NEGATIVE_VARIANTS].sort());
  });
  for (const row of recorded.filter((r) => controls.NEGATIVE_VARIANTS.includes(r.variant))) {
    const cases = [
      ...targeted.filter(([variant]) => variant === row.variant).map(([, label, mutate, code]) => [label, mutate, code] as const),
      ...common,
      // a2 ends VERIFIED_PUBLIC (no stop to relabel); its label is pinned by its own targeted case above.
      ...(row.variant === "uncertain" ? [] : noDispatch.filter(([label]) => !(row.variant === "a2" && label.startsWith("an indeterminate")))),
    ];
    for (const [label, mutate, code] of cases) {
      it(`${row.file}: ${label} -> ${code}`, () => {
        const facts = clone(row.facts);
        mutate(facts);
        const result = controls.checkControl(row.variant, facts);
        expect(result.pass).toBe(false);
        expect(result.failures).toContain(code);
      });
    }
  }

  for (const row of recorded.filter((r) => r.variant === "normal" || r.variant === "replay")) {
    it(`${row.file}: the positive check refuses a run whose knobs were not the positive configuration`, () => {
      const knobs: Array<(f: Facts) => void> = [
        (f) => { f.fixture.config.loginBeforeVerify = true; },
        (f) => { f.fixture.config.verifyRedirect = true; },
        (f) => { f.mail.scenario = "backdate"; },
        (f) => { f.mail.deliveriesToAllocated = 0; },
      ];
      for (const knob of knobs) {
        const facts = clone(row.facts);
        knob(facts);
        expect(controls.checkControl(row.variant, facts).failures).toContain("POSITIVE_CONFIG");
      }
    });
  }

  it("a2: the probe proves the account only; placed or not, the e-mail is never reported confirmed", () => {
    const rows = recorded.filter((row) => row.variant === "a2");
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) {
      expect(row.expected.branch).toBe("BUDGET_SPENT_LOGIN_PROBE");
      expect(row.expected.EMAIL_VERIFIED).toBe("NOT_CONFIRMED_A2_FALLBACK");
      expect(row.facts.attempt.accountProven).toBe(true);
      expect(worksOf(row.facts, "CLEAN_LOGIN").map((w) => w.settledFact)).toEqual(["CLEAN_LOGIN_COMPLETED"]);
      expect(row.facts.fixture.emailVerified).toBe(false);
      for (const publicOutcome of [false, true]) {
        const facts = clone(row.facts);
        if (publicOutcome) Object.assign(facts, { publicEvidence: 1, attempt: { ...facts.attempt, status: "TERMINAL", outcome: "VERIFIED_PUBLIC", verifiedPublic: true } });
        const verdict = controls.checkControl("a2", facts);
        expect(verdict.EMAIL_VERIFIED).toBe("NOT_CONFIRMED_A2_FALLBACK");
        expect(verdict.fullEmailSuccess).toBe(false);
        if (publicOutcome) expect(verdict.VERIFIED_PUBLIC).toBe(true);
        expect(verdict.failures).toEqual([]);
      }
    }
  });

  it("a2 under product defaults (superseded run elkbc905d3a) never reached the probe and fails the a2 control", () => {
    const rows = superseded.filter((row) => row.variant === "a2");
    expect(rows.map((row) => row.source.namespace)).toEqual(["elkbc905d3a"]);
    for (const row of rows) {
      expect(row.source.controlKnobs.workerEmailVerificationMaxPolls).toBeNull();
      const verdict = controls.checkControl("a2", row.facts);
      expect(verdict.branch).toBe("RESERVATION_ENDED_BEFORE_PROBE");
      expect(verdict.pass).toBe(false);
      expect(verdict.failures).toContain("RESERVATION_ENDED_NOT_EXPECTED");
      expect(worksOf(row.facts, "CLEAN_LOGIN")).toEqual([]);
    }
  });

  for (const row of recorded.filter((r) => r.variant === "normal" || r.variant === "replay")) {
    it(`${row.file}: the positive label needs every independent sign of the confirmation at once`, () => {
      expect(controls.classify(row.facts).EMAIL_VERIFIED).toBe("CONFIRMED_BY_LINK");
      const drops: Array<(f: Facts) => void> = [
        (f) => { f.fixture.emailVerified = false; },
        (f) => { f.lifecycle.consumed = false; f.lifecycle.statuses = ["ACTIVE"]; },
        (f) => { f.artifacts.consumed = 0; },
        (f) => { f.artifacts.distinctArtifacts = 2; },
        (f) => { f.fixture.verifyGets = [303, 400]; },
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (f) => { f.intents = f.intents.filter((i: any) => i.operation !== "EMAIL_VERIFICATION_SUBMIT"); },
      ];
      for (const drop of drops) {
        const facts = clone(row.facts);
        drop(facts);
        expect(controls.classify(facts).EMAIL_VERIFIED).not.toBe("CONFIRMED_BY_LINK");
        expect(controls.checkControl(row.variant, facts).pass).toBe(false);
      }
    });
  }

  it("replay: the recorded second start and second artifact use changed nothing; any change or acceptance fails", () => {
    const replays = recorded.filter((row) => row.variant === "replay");
    expect(replays.length).toBeGreaterThan(0);
    for (const row of replays) {
      expect(controls.checkReplay(row.replay).failures).toEqual([]);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const mutations: Array<(r: any) => void> = [
        (r) => { r.artifactWait.status = 200; },
        (r) => { r.artifactWait.returnedArtifact = true; },
        (r) => { r.artifactConsume.status = 201; },
        (r) => { r.artifactConsume.message = "SOME_OTHER_CONFLICT"; },
        (r) => { r.delta.issued = 1; },
        (r) => { r.delta.consumed = 1; },
        (r) => { r.delta.workRequested = 1; },
        (r) => { r.delta.verifyGets = 1; },
        (r) => { r.delta.projectRuns = 1; },
        (r) => { r.start = { status: 201, replayed: false, sameRun: false, message: null }; },
      ];
      for (const mutate of mutations) {
        const replay = clone(row.replay);
        mutate(replay);
        expect(controls.checkReplay(replay).pass).toBe(false);
      }
    }
  });
});
