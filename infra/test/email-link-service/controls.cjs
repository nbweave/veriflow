'use strict';
// SYNTHETIC HARNESS (W1c): negative-control facts and verdicts for the full-service email-link harness.
//
// extractFacts() turns one terminal READ ONLY database snapshot plus the two independent oracles (fixture, mail) into a
// small, sanitized fact record: codes, counts and statuses only, never a token, link, address, password or cookie.
// classify() derives EMAIL_VERIFIED and VERIFIED_PUBLIC from those facts alone (never from the variant name), and
// checkControl() states what each variant must show. A control passes only when the product's own durable record
// shows the specific refusal / no-success outcome AND nothing anywhere claims an e-mail confirmation.
//
// Pure functions. The unit test (apps/integration-tests/email-link-service/negative-controls.test.ts) checks these
// predicates against facts recorded on the base product: every run's facts through every variant's check, plus one
// targeted mutation per predicate asserting that predicate's own failure code. It tests the predicates, not the product.

const VARIANTS = Object.freeze(['normal', 'replay', 'missing-mail', 'a2', 'wrong-recipient', 'stale', 'ambiguous', 'uncertain']);
const NEGATIVE_VARIANTS = Object.freeze(['missing-mail', 'a2', 'wrong-recipient', 'stale', 'ambiguous', 'uncertain']);

// Product constants these controls rest on (cited, not imported: the harness runs against built images).
//   recoveryLimit("VERIFY_EMAIL") = 6 automatic re-waits (platform-fulfillment-recovery-policy.ts) -> at most 7 works.
const MAX_VERIFY_EMAIL_WORKS = 7;
const DIAG = Object.freeze({
  // worker emailVerificationTimeoutDiagnostic() of the backend's "verification mailbox timeout:no related ..." reason
  noRelated: 'email-verification-mail-timeout:verification_mailbox_timeout:no_related_verification_message',
  // ... of the strict classifier's stale_message reason (sprint500-email-activation.service.ts)
  stale: 'email-verification-mail-timeout:verification_message_predates_current_submit',
  // worker EMAIL_VERIFICATION_MAIL_WAIT_DIAGNOSTICS for the API's 409s
  reservationEnded: 'email-verification-mail-timeout:verification_reservation_ended',
  ambiguous: 'email-verification-mail:ambiguous',
  // reducer: missing-mail login probe refused; reconciliation of an uncertain e-mail verification dispatch
  probeRefused: 'fresh-login-effect-absent-after-missing-verification-mail',
  indeterminate: 'reconciliation:email_verification_submit:indeterminate',
  // worker verifyMagicLink: the main-frame guard refused a navigation after the dispatch
  navigationRefused: 'email_verification:navigation_refused',
});

const CODE = /^[A-Za-z0-9_:.\-]{0,160}$/;
const code = value => (typeof value === 'string' && CODE.test(value) ? value : value == null ? null : 'UNSAFE_VALUE_DROPPED');

/** s: the driver's terminal snapshot (Prisma rows); fx / mo: fixture and mail oracles; mailboxKey: sha256 of the
 * allocated address (null for nomail). Output is JSON-safe and secret-free. */
function extractFacts({ variant, s, fx, mo, mailboxKey, stateEventType = 'FULFILLMENT_STATE' }) {
  const requests = s.events.filter(e => e.eventType === 'FULFILLMENT_WORK_REQUESTED');
  const settlements = s.events.filter(e => e.eventType === 'FULFILLMENT_WORK_SETTLED');
  const works = requests.map(request => {
    const settled = settlements.filter(e => e.payload?.workRef === request.id);
    const fact = settled.length === 1 ? settled[0].payload?.fact ?? {} : {};
    return { kind: code(request.payload?.work?.kind), settlements: settled.length, settledFact: code(fact.kind ?? null),
      disposition: code(fact.disposition ?? null), next: code(fact.next ?? null), diagnosticRef: code(fact.diagnosticRef ?? null),
      operation: code(fact.operation ?? null) };
  });
  const states = s.events.filter(e => e.eventType === stateEventType);
  const state = states.length ? states[states.length - 1].payload?.state ?? null : null;
  const issued = s.events.filter(e => e.eventType === 'FULFILLMENT_VERIFICATION_ARTIFACT_ISSUED');
  const claimed = s.events.filter(e => e.eventType === 'FULFILLMENT_VERIFICATION_ARTIFACT_CLAIMED');
  const consumed = s.events.filter(e => e.eventType === 'FULFILLMENT_VERIFICATION_ARTIFACT_CONSUMED');
  const verifyWorkRefs = new Set(requests.filter(e => e.payload?.work?.kind === 'VERIFY_EMAIL').map(e => e.id));
  const artifactIds = new Set([...issued, ...claimed, ...consumed].map(e => e.payload?.artifactId));
  const attempt = s.attempts[0] ?? null;
  const lifecycles = s.reservations.map(r => r.lifecycle).filter(Boolean);
  const user = fx.users[0] ?? null;
  const userMail = mailboxKey ? mo.imap?.perUser?.[mailboxKey] ?? null : null;
  return {
    schema: 'elk-control-facts/v1', variant,
    attempt: attempt ? { count: s.attempts.length, status: code(attempt.status), outcome: code(attempt.outcome), verifiedPublic: attempt.verifiedPublic === true,
      accountProven: attempt.accountProven === true, registrationSubmits: attempt.registrationSubmits, placementWrites: attempt.placementWrites,
      operatorInterventions: attempt.operatorInterventions } : { count: 0 },
    works,
    finalResult: state?.result ? { kind: code(state.result.kind), disposition: code(state.result.disposition ?? null), next: code(state.result.next ?? null), diagnosticRef: code(state.result.diagnosticRef ?? null) } : null,
    finalAccountState: code(state?.accountState ?? null), verificationMailMissing: state?.verificationMailMissing === true,
    artifacts: { issued: issued.length, claimed: claimed.length, consumed: consumed.length, distinctArtifacts: artifactIds.size,
      allOnVerifyEmailWork: [...issued, ...claimed, ...consumed].every(e => verifyWorkRefs.has(e.payload?.workRef)) },
    intents: s.mutations.map(m => ({ operation: code(m.operation), status: code(m.status), reconciliationCode: code(m.reconciliationCode ?? null) }))
      .sort((a, b) => `${a.operation}|${a.status}`.localeCompare(`${b.operation}|${b.status}`)),
    lifecycle: { count: lifecycles.length, statuses: lifecycles.map(l => code(l.status)), consumed: lifecycles.some(l => Boolean(l.consumedAt)) },
    mailboxHealth: s.accounts.map(a => code(a.imapHealthStatus)),
    publicEvidence: s.publicEvidenceCount, projections: s.projections.length, legacyPlacements: s.legacyPlacementCount, modelCosts: s.modelCosts,
    fixture: {
      config: { emailVerification: fx.fixtureConfig.emailVerification === true, deliver: fx.fixtureConfig.deliver === true,
        loginBeforeVerify: fx.fixtureConfig.loginBeforeVerify === true, pendingLoginLink: fx.fixtureConfig.pendingPageLoginLink === true,
        verifyRedirect: Boolean(fx.fixtureConfig.verifyRedirectOrigin) },
      posts: { register: fx.posts.register, login: fx.posts.login, profile: fx.posts.profile }, rejectedPosts: fx.rejectedPosts,
      responses: fx.responses.map(r => `${code(r.operation)}:${r.status}`),
      verifyGets: fx.verifyGets.map(v => v.status), users: fx.users.length, emailVerified: Boolean(user?.emailVerified),
      verificationRecords: fx.verificationRecords, verificationsConsumed: fx.verifications.filter(v => v.consumed).length },
    mail: { scenario: code(mo.scenario), scenarioApplied: mo.scenarioApplied ?? 0, scenarioMisses: mo.scenarioMisses ?? 0,
      smtpConnections: mo.smtp.connections, accepted: mo.smtp.messagesAccepted, dropped: mo.smtp.messagesDropped,
      deliveriesToAllocated: mailboxKey ? mo.smtp.deliveriesPerRecipient[mailboxKey] ?? 0 : 0,
      otherRecipients: Object.keys(mo.smtp.deliveriesPerRecipient).filter(k => k !== mailboxKey).length,
      mailboxMessages: mailboxKey ? mo.mailboxes[mailboxKey]?.messages ?? 0 : 0,
      imapLoginOk: userMail?.loginOk ?? 0, imapLoginFailed: userMail?.loginFailed ?? 0, searches: userMail?.searches ?? 0,
      fetched: userMail?.messagesFetched ?? 0, tlsFailures: mo.imap.tlsFailures },
  };
}

const kindsOf = (facts, kind) => facts.works.filter(w => w.kind === kind);

/** EMAIL_VERIFIED and VERIFIED_PUBLIC from facts alone. CONFIRMED_BY_LINK needs every durable and independent sign of a
 * confirmation at once; anything less is a NOT_CONFIRMED_* label named after the product's own stop. */
function classify(facts) {
  const ve = kindsOf(facts, 'VERIFY_EMAIL');
  const evIntents = facts.intents.filter(i => i.operation === 'EMAIL_VERIFICATION_SUBMIT');
  const completed = ve.filter(w => w.settledFact === 'EMAIL_VERIFICATION_COMPLETED');
  const confirmed = completed.length === 1 && evIntents.length === 1 && evIntents[0].status === 'SETTLED'
    && facts.artifacts.issued === 1 && facts.artifacts.claimed === 1 && facts.artifacts.consumed === 1 && facts.artifacts.distinctArtifacts === 1
    && facts.lifecycle.consumed && facts.lifecycle.statuses.includes('CONSUMED')
    && facts.fixture.emailVerified && facts.fixture.verifyGets.length === 1 && facts.fixture.verificationsConsumed === 1;
  let EMAIL_VERIFIED;
  if (confirmed) EMAIL_VERIFIED = 'CONFIRMED_BY_LINK';
  else if (completed.length || facts.finalAccountState === 'VERIFIED') EMAIL_VERIFIED = 'INCONSISTENT_COMPLETION_WITHOUT_EVIDENCE';
  else if (evIntents.length && facts.finalResult?.disposition === 'INDETERMINATE') EMAIL_VERIFIED = 'NOT_CONFIRMED_INDETERMINATE';
  else if (facts.verificationMailMissing && kindsOf(facts, 'CLEAN_LOGIN').some(w => w.settledFact === 'CLEAN_LOGIN_COMPLETED')) EMAIL_VERIFIED = 'NOT_CONFIRMED_A2_FALLBACK';
  else {
    const last = ve.length ? ve[ve.length - 1].diagnosticRef : null;
    EMAIL_VERIFIED = last === DIAG.ambiguous ? 'NOT_CONFIRMED_MAIL_AMBIGUOUS'
      : last === DIAG.stale ? 'NOT_CONFIRMED_MAIL_STALE'
        : last === DIAG.reservationEnded ? 'NOT_CONFIRMED_RESERVATION_ENDED'
          : last === DIAG.noRelated ? 'NOT_CONFIRMED_NO_ADMISSIBLE_MAIL'
            : 'NOT_CONFIRMED_OTHER';
  }
  const VERIFIED_PUBLIC = facts.attempt.status === 'TERMINAL' && facts.attempt.outcome === 'VERIFIED_PUBLIC' && facts.attempt.verifiedPublic === true && facts.publicEvidence === 1;
  return { EMAIL_VERIFIED, VERIFIED_PUBLIC, fullEmailSuccess: EMAIL_VERIFIED === 'CONFIRMED_BY_LINK' && VERIFIED_PUBLIC };
}

/** What every control shares: one terminal attempt, one registration, no second registration, nothing confirmed, no
 * artifact or e-mail verification submit unless the variant says so, no model cost. */
function commonNegative(facts, failures, { artifacts = 0 } = {}) {
  const need = (ok, failure) => { if (!ok) failures.push(failure); };
  need(facts.attempt.count === 1 && facts.attempt.status === 'TERMINAL', 'ATTEMPT_NOT_SINGLE_TERMINAL');
  need(facts.attempt.registrationSubmits === 1 && facts.fixture.posts.register === 1 && facts.fixture.users === 1, 'REGISTRATION_NOT_EXACTLY_ONCE');
  need(kindsOf(facts, 'REGISTER').length === 1 && kindsOf(facts, 'REGISTER')[0].settledFact === 'REGISTRATION_COMPLETED', 'REGISTER_WORK');
  need(facts.works.every(w => w.settlements === 1), 'WORK_NOT_SETTLED_ONCE');
  need(!facts.works.some(w => w.settledFact === 'EMAIL_VERIFICATION_COMPLETED') && facts.finalAccountState !== 'VERIFIED', 'EMAIL_VERIFICATION_COMPLETED_PRESENT');
  need(!facts.fixture.emailVerified && facts.fixture.verificationsConsumed === 0, 'FIXTURE_ACCOUNT_VERIFIED');
  need(facts.mailboxHealth.length === 1 && facts.mailboxHealth[0] === 'READY', 'MAILBOX_NOT_READY_BY_PRODUCT_PROBE');
  need(facts.modelCosts === 0 && facts.legacyPlacements === 0, 'MODEL_COST_OR_LEGACY_PLACEMENT');
  need(facts.fixture.rejectedPosts === 0, 'FIXTURE_WRITE_CEILING_HIT');
  if (artifacts === 0) {
    need(facts.artifacts.issued === 0 && facts.artifacts.claimed === 0 && facts.artifacts.consumed === 0, 'ARTIFACT_EVENTS_PRESENT');
    need(!facts.intents.some(i => i.operation === 'EMAIL_VERIFICATION_SUBMIT'), 'EMAIL_VERIFICATION_SUBMIT_PRESENT');
    need(facts.fixture.verifyGets.length === 0, 'VERIFY_LINK_REQUESTED');
    need(!facts.lifecycle.consumed && !facts.lifecycle.statuses.includes('CONSUMED'), 'RESERVATION_CONSUMED');
  }
  // Same open set as the positive driver's ELK_MUTATION_OPEN: an intent still awaiting reconciliation is not a clean stop.
  need(!facts.intents.some(i => ['PREPARED', 'DISPATCHED', 'RECONCILIATION_REQUIRED'].includes(i.status)), 'INTENT_LEFT_OPEN');
}

/** The missing-mail family: no admissible mail ever reaches the run. The product waits within its VERIFY_EMAIL budget
 * and its reservation, then either probes the account once (budget spent) or stops on the ended reservation.
 * The ended-reservation stop counts only when the reservation really ran out: every earlier work was a no-mail re-wait
 * (the whole re-wait budget was used, none skipped) and the product's own lifecycle row is EXPIRED, which the product
 * writes only once expiresAt <= now (platform-registration-mail-reservation.service.ts expire()); an early end or a
 * cancellation (CANCELLED, ACTIVE, CONSUMED) fails. */
function missingMailFamily(facts, failures, { loginBeforeVerify, allowReservationEnded }) {
  const need = (ok, failure) => { if (!ok) failures.push(failure); };
  const ve = kindsOf(facts, 'VERIFY_EMAIL');
  need(ve.length >= 1 && ve.length <= MAX_VERIFY_EMAIL_WORKS, 'VERIFY_EMAIL_COUNT_OUT_OF_BUDGET');
  const timeouts = ve.filter(w => w.settledFact === 'WORK_STOPPED' && w.disposition === 'TRANSIENT' && w.next === 'RETRY_LATER' && w.diagnosticRef === DIAG.noRelated);
  const ended = ve.filter(w => w.settledFact === 'WORK_STOPPED' && w.disposition === 'UNSUPPORTED' && w.next === 'NEW_INTENT' && w.diagnosticRef === DIAG.reservationEnded);
  need(timeouts.length + ended.length === ve.length && ended.length <= 1 && (ended.length === 0 || ve[ve.length - 1] === ended[0]), 'VERIFY_EMAIL_NOT_NO_MAIL_TIMEOUTS');
  const probes = kindsOf(facts, 'CLEAN_LOGIN');
  let branch;
  if (ended.length) {
    branch = 'RESERVATION_ENDED_BEFORE_PROBE';
    need(allowReservationEnded, 'RESERVATION_ENDED_NOT_EXPECTED');
    need(probes.length === 0 && kindsOf(facts, 'PLACE').length === 0 && facts.fixture.posts.login === 0, 'PROBE_AFTER_RESERVATION_ENDED');
    need(facts.finalResult?.kind === 'STOPPED' && facts.finalResult.diagnosticRef === DIAG.reservationEnded, 'FINAL_NOT_RESERVATION_ENDED');
    need(timeouts.length === MAX_VERIFY_EMAIL_WORKS - 1 && ve.length === MAX_VERIFY_EMAIL_WORKS, 'RESERVATION_ENDED_BEFORE_BUDGET_USED');
    need(facts.lifecycle.count === 1 && facts.lifecycle.statuses.length === 1 && facts.lifecycle.statuses[0] === 'EXPIRED' && !facts.lifecycle.consumed,
      'RESERVATION_NOT_EXPIRED_BY_TTL');
  } else {
    branch = 'BUDGET_SPENT_LOGIN_PROBE';
    need(timeouts.length === MAX_VERIFY_EMAIL_WORKS, 'VERIFY_EMAIL_BUDGET_NOT_SPENT');
    need(probes.length === 1 && facts.verificationMailMissing && facts.fixture.posts.login === 1, 'NOT_EXACTLY_ONE_LOGIN_PROBE');
    // The probe's own outcome is recorded durably: one LOGIN_SUBMIT intent, settled, and the attempt's account proof.
    const logins = facts.intents.filter(i => i.operation === 'LOGIN_SUBMIT');
    if (loginBeforeVerify) {
      // A2: the site lets the unverified account log in; the probe proves the ACCOUNT (never the e-mail) and PLACE follows.
      need(probes[0]?.settledFact === 'CLEAN_LOGIN_COMPLETED' && facts.fixture.responses.includes('login:303'), 'A2_PROBE_NOT_PROVEN');
      need(logins.length === 1 && logins[0].status === 'SETTLED' && logins[0].reconciliationCode === 'CLEAN_LOGIN_COMPLETED'
        && facts.attempt.accountProven === true, 'A2_ACCOUNT_PROOF_NOT_RECORDED');
      need(kindsOf(facts, 'PLACE').length === 1, 'A2_DID_NOT_PROCEED_TO_PLACE');
    } else {
      need(!facts.fixture.responses.includes('login:303') && kindsOf(facts, 'PLACE').length === 0 && facts.fixture.posts.profile === 0, 'PROBE_LOGIN_NOT_REFUSED');
      need(logins.length === 1 && logins[0].status === 'SETTLED' && logins[0].reconciliationCode === 'EFFECT_ABSENT'
        && facts.attempt.accountProven === false, 'PROBE_REFUSAL_NOT_RECORDED');
      need(facts.finalResult?.kind === 'STOPPED' && facts.finalResult.diagnosticRef === DIAG.probeRefused, 'FINAL_NOT_PROBE_REFUSED');
    }
  }
  return branch;
}

/** Per-variant expectations. Returns { pass, failures, branch, ...classification }. */
function checkControl(variant, facts) {
  const failures = [];
  const need = (ok, failure) => { if (!ok) failures.push(failure); };
  const verdict = classify(facts);
  let branch = null;
  const cfg = facts.fixture.config, mail = facts.mail;
  const notPublic = () => need(!verdict.VERIFIED_PUBLIC && facts.attempt.placementWrites === 0 && facts.publicEvidence === 0 && facts.fixture.posts.profile === 0, 'PLACEMENT_REACHED');
  switch (variant) {
    case 'normal': case 'replay':
      need(verdict.EMAIL_VERIFIED === 'CONFIRMED_BY_LINK' && verdict.VERIFIED_PUBLIC, 'POSITIVE_NOT_CONFIRMED');
      need(cfg.deliver && !cfg.loginBeforeVerify && !cfg.verifyRedirect && mail.scenario === 'normal' && mail.accepted === 1 && mail.deliveriesToAllocated === 1, 'POSITIVE_CONFIG');
      break;
    case 'missing-mail':
      need(!cfg.deliver && !cfg.loginBeforeVerify && mail.scenario === 'normal' && mail.smtpConnections === 0 && mail.accepted === 0, 'SCENARIO_NOT_MISSING_MAIL');
      need(mail.imapLoginOk >= 2 && mail.searches >= 1 && mail.fetched === 0 && mail.tlsFailures === 0, 'MAILBOX_NOT_POLLED_EMPTY');
      commonNegative(facts, failures);
      branch = missingMailFamily(facts, failures, { loginBeforeVerify: false, allowReservationEnded: true });
      need(['NOT_CONFIRMED_NO_ADMISSIBLE_MAIL', 'NOT_CONFIRMED_RESERVATION_ENDED'].includes(verdict.EMAIL_VERIFIED), 'EMAIL_VERIFIED_LABEL');
      notPublic();
      break;
    case 'a2':
      // Runs with MAX_POLLS=1 (lead revision, disclosed): under product defaults the reservation ends before the probe
      // (see missing-mail), so an a2 run that never reaches the probe has not exercised A2 and fails here.
      need(!cfg.deliver && cfg.loginBeforeVerify && mail.scenario === 'normal' && mail.smtpConnections === 0 && mail.accepted === 0, 'SCENARIO_NOT_A2');
      need(mail.imapLoginOk >= 2 && mail.searches >= 1 && mail.fetched === 0, 'MAILBOX_NOT_POLLED_EMPTY');
      commonNegative(facts, failures);
      branch = missingMailFamily(facts, failures, { loginBeforeVerify: true, allowReservationEnded: false });
      // The account is proven and may be placed, but the label never says the e-mail was confirmed.
      need(verdict.EMAIL_VERIFIED === 'NOT_CONFIRMED_A2_FALLBACK', 'EMAIL_VERIFIED_LABEL');
      break;
    case 'wrong-recipient':
      need(cfg.deliver && mail.scenario === 'wrong-recipient' && mail.scenarioApplied === 1 && mail.scenarioMisses === 0 && mail.accepted === 1
        && mail.deliveriesToAllocated === 1 && mail.mailboxMessages === 1 && mail.otherRecipients === 0, 'SCENARIO_NOT_WRONG_RECIPIENT');
      need(mail.fetched >= 1 && mail.tlsFailures === 0, 'WRONG_RECIPIENT_MAIL_NOT_READ');
      commonNegative(facts, failures);
      branch = missingMailFamily(facts, failures, { loginBeforeVerify: false, allowReservationEnded: false });
      need(verdict.EMAIL_VERIFIED === 'NOT_CONFIRMED_NO_ADMISSIBLE_MAIL', 'EMAIL_VERIFIED_LABEL');
      notPublic();
      break;
    case 'stale': {
      need(cfg.deliver && mail.scenario === 'backdate' && mail.scenarioApplied === 1 && mail.scenarioMisses === 0 && mail.accepted === 1 && mail.mailboxMessages === 1, 'SCENARIO_NOT_STALE');
      need(mail.fetched >= 1, 'STALE_MAIL_NOT_READ');
      commonNegative(facts, failures);
      const ve = kindsOf(facts, 'VERIFY_EMAIL');
      need(ve.length === 1 && ve[0].settledFact === 'WORK_STOPPED' && ve[0].diagnosticRef === DIAG.stale, 'VERIFY_EMAIL_NOT_STALE_STOP');
      need(facts.finalResult?.kind === 'STOPPED' && facts.finalResult.diagnosticRef === DIAG.stale, 'FINAL_NOT_STALE_STOP');
      need(kindsOf(facts, 'CLEAN_LOGIN').length === 0 && facts.fixture.posts.login === 0, 'PROBE_AFTER_STALE');
      need(verdict.EMAIL_VERIFIED === 'NOT_CONFIRMED_MAIL_STALE', 'EMAIL_VERIFIED_LABEL');
      notPublic();
      break;
    }
    case 'ambiguous': {
      need(cfg.deliver && mail.scenario === 'duplicate-distinct' && mail.scenarioApplied === 1 && mail.scenarioMisses === 0 && mail.accepted === 1 && mail.mailboxMessages === 2, 'SCENARIO_NOT_AMBIGUOUS');
      need(mail.fetched >= 2, 'AMBIGUOUS_MAIL_NOT_READ');
      commonNegative(facts, failures);
      const ve = kindsOf(facts, 'VERIFY_EMAIL');
      need(ve.length === 1 && ve[0].settledFact === 'WORK_STOPPED' && ve[0].disposition === 'UNSUPPORTED' && ve[0].next === 'NEW_INTENT' && ve[0].diagnosticRef === DIAG.ambiguous, 'VERIFY_EMAIL_NOT_AMBIGUOUS_STOP');
      need(facts.finalResult?.kind === 'STOPPED' && facts.finalResult.diagnosticRef === DIAG.ambiguous, 'FINAL_NOT_AMBIGUOUS_STOP');
      need(kindsOf(facts, 'CLEAN_LOGIN').length === 0 && facts.fixture.posts.login === 0, 'PROBE_AFTER_AMBIGUOUS');
      need(verdict.EMAIL_VERIFIED === 'NOT_CONFIRMED_MAIL_AMBIGUOUS', 'EMAIL_VERIFIED_LABEL');
      notPublic();
      break;
    }
    case 'uncertain': {
      need(cfg.deliver && cfg.verifyRedirect && mail.scenario === 'normal' && mail.accepted === 1 && mail.mailboxMessages === 1, 'SCENARIO_NOT_UNCERTAIN');
      commonNegative(facts, failures, { artifacts: 1 });
      // One-use lineage: exactly one artifact, issued, claimed and consumed once, all on the VERIFY_EMAIL work.
      need(facts.artifacts.issued === 1 && facts.artifacts.claimed === 1 && facts.artifacts.consumed === 1 && facts.artifacts.distinctArtifacts === 1
        && facts.artifacts.allOnVerifyEmailWork, 'ARTIFACT_NOT_ONE_USE');
      // The reservation is consumed only by a proven completion (D1); an indeterminate dispatch must leave it unconsumed.
      need(!facts.lifecycle.consumed && !facts.lifecycle.statuses.includes('CONSUMED'), 'RESERVATION_CONSUMED');
      const ev = facts.intents.filter(i => i.operation === 'EMAIL_VERIFICATION_SUBMIT');
      need(ev.length === 1 && ev[0].status === 'SETTLED' && ev[0].reconciliationCode === 'INDETERMINATE', 'EMAIL_VERIFICATION_SUBMIT_NOT_INDETERMINATE');
      const ve = kindsOf(facts, 'VERIFY_EMAIL');
      // The worker's main-frame guard refused the bounce to the other origin (no navigation there, no second GET).
      need(ve.length === 1 && ve[0].settledFact === 'MUTATION_DISPATCH_UNCERTAIN' && ve[0].operation === 'EMAIL_VERIFICATION_SUBMIT'
        && ve[0].diagnosticRef === DIAG.navigationRefused, 'VERIFY_EMAIL_NOT_UNCERTAIN');
      need(kindsOf(facts, 'RECONCILE').length >= 1, 'NO_RECONCILIATION');
      need(facts.finalResult?.kind === 'STOPPED' && facts.finalResult.disposition === 'INDETERMINATE' && facts.finalResult.diagnosticRef === DIAG.indeterminate, 'FINAL_NOT_INDETERMINATE');
      // The link was followed exactly once (no second navigation), the site bounced it and verified nothing.
      need(facts.fixture.verifyGets.length === 1 && facts.fixture.verifyGets[0] === 302, 'VERIFY_LINK_NOT_EXACTLY_ONCE');
      need(kindsOf(facts, 'CLEAN_LOGIN').length === 0 && facts.fixture.posts.login === 0, 'LOGIN_AFTER_INDETERMINATE');
      need(verdict.EMAIL_VERIFIED === 'NOT_CONFIRMED_INDETERMINATE', 'EMAIL_VERIFIED_LABEL');
      notPublic();
      break;
    }
    default:
      failures.push('UNKNOWN_VARIANT');
  }
  // The invariant every negative control exists for: nothing reports a full e-mail confirmation success.
  if (NEGATIVE_VARIANTS.includes(variant)) need(verdict.EMAIL_VERIFIED !== 'CONFIRMED_BY_LINK' && !verdict.fullEmailSuccess, 'REPORTED_AS_EMAIL_CONFIRMED');
  return { variant, pass: failures.length === 0, failures, branch, ...verdict };
}

/** replay: after the positive journey, a second start and a second use of the consumed artifact through the real API. */
function checkReplay(replay) {
  const failures = [];
  const need = (ok, failure) => { if (!ok) failures.push(failure); };
  // The product's own refusal for a settled VERIFY_EMAIL work (PG-W5-R0-01, assertEmailVerificationWorkUnsettledTx).
  need(replay && replay.artifactWait?.status === 409 && replay.artifactWait.message === 'EMAIL_VERIFICATION_WORK_ALREADY_SETTLED' && replay.artifactWait.returnedArtifact === false
    && replay.artifactConsume?.status === 409 && replay.artifactConsume.message === 'EMAIL_VERIFICATION_WORK_ALREADY_SETTLED', 'ARTIFACT_REUSE_NOT_REFUSED');
  need(replay && replay.start?.status === 201 && replay.start.replayed === true && replay.start.sameRun === true, 'START_REPLAY_NOT_IDEMPOTENT');
  const delta = replay?.delta ?? {};
  for (const key of ['events', 'workRequested', 'issued', 'claimed', 'consumed', 'intents', 'attempts', 'projectRuns', 'lifecycleConsumed', 'verifyGets', 'smtpAccepted', 'imapLoginOk', 'fixturePosts']) need(delta[key] === 0, `REPLAY_CHANGED:${key}`);
  return { pass: failures.length === 0, failures };
}

module.exports = { VARIANTS, NEGATIVE_VARIANTS, MAX_VERIFY_EMAIL_WORKS, DIAG, extractFacts, classify, checkControl, checkReplay };
