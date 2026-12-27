'use strict';
// SYNTHETIC HARNESS driver for ONE scenario of one namespace (email-link positive journey, or the nomail control).
// Adapted from docs/cloud/.../service-join/run-service-join.cjs (unchanged there; its NoMail oracle is ported here
// unchanged in meaning for the nomail scenario). Real HTTP API, real Redis QueueEvents, READ ONLY database snapshots;
// no direct worker/controller execution and no DB writes. EMAIL_VERIFIED is derived ONLY from durable product rows and
// the independent fixture oracle; VERIFIED_PUBLIC from the durable placement evidence and an independent anonymous GET.
// Every check failure throws a fixed code; a sanitized durable summary (no tokens, links, passwords, cookies, mail
// bodies) is written either way for diagnosis.
const https = require('node:https');
const r = require('./runtime.cjs');
const { candidateFor, stableSerialize } = require('./candidate.cjs');
const controls = require('./controls.cjs');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const need = r.requireFact;

// The evidence allowlist (safeFields) and the exact work-kind sequences live in evidence-policy.cjs (unit-tested).
const policy = require('./evidence-policy.cjs');
const { safeFields } = policy;

async function main() {
  const c = r.loadRun();
  const email = c.scenario === 'email-link';
  // W1c: the deadline is part of the pinned run contract (55 min for the product-default missing-mail waits).
  const deadlineMs = email ? c.driverDeadlineMs : 4 * 60_000;
  const negative = controls.NEGATIVE_VARIANTS.includes(c.variant);
  for (const f of ['result.json', 'project-created.json', 'project-started.json', 'durable-summary.json']) need(!r.fs.existsSync(`/evidence/${f}`), 'ELK_DRIVER_EVIDENCE_NOT_FRESH');
  const base = JSON.parse(r.readBounded('/evidence/provision-base.json', 64 * 1024));
  const candidate = candidateFor(c);
  need(base.event === 'elk-base-provisioned' && base.namespace === c.namespace && base.sourceCommit === c.sourceCommit
    && base.appImageId === c.images.app && base.candidateHash === candidate.candidateHash && base.candidateRef === candidate.candidateRef, 'ELK_DRIVER_BASE_RECEIPT');
  let mailbox = null;
  if (email) {
    const imported = JSON.parse(r.readBounded('/evidence/mailbox-import.json', 64 * 1024));
    const augmented = JSON.parse(r.readBounded('/evidence/mailbox-secret-augmented.json', 64 * 1024));
    need(imported.event === 'elk-mailbox-imported' && imported.namespace === c.namespace && imported.addressSha256 === c.mailbox.oracleKey
      && augmented.event === 'elk-mailbox-secret-augmented' && augmented.secretRef === imported.secretRef, 'ELK_DRIVER_MAILBOX_RECEIPTS');
    mailbox = imported;
  } else {
    need(!r.fs.existsSync('/evidence/mailbox-import.json'), 'ELK_DRIVER_NOMAIL_HAS_MAILBOX');
  }
  const { client, Prisma } = await r.openDatabase(c);
  const { QueueEvents, Queue } = r.packagedRequire('bullmq');
  const connection = { host: c.redis.host, port: c.redis.port };
  const queues = ['sprint500-batches', 'placement-conveyors', 'placement-fulfillments', 'adapter-factory-work'].map(name => new Queue(name, { connection }));
  const subscriptions = ['placement-conveyors', 'placement-fulfillments'].map(name => new QueueEvents(name, { connection, lastEventId: '0-0' }));
  const observed = [], queueErrors = [];
  for (const q of queues) q.on('error', () => queueErrors.push('QUEUE_ERROR'));
  for (const s of subscriptions) {
    for (const event of ['active', 'completed', 'failed']) s.on(event, data => observed.push({ queue: s.name, event, jobId: data.jobId, at: Date.now() }));
    s.on('error', () => queueErrors.push('QUEUE_EVENT_ERROR'));
  }
  const controller = new AbortController(), started = Date.now(), until = started + deadlineMs;
  const timer = setTimeout(() => controller.abort(), deadlineMs);
  let token, result, summary = { event: 'elk-durable-summary', namespace: c.namespace, scenario: c.scenario, stage: 'init' };
  const writeSummary = () => { try { r.fs.writeFileSync('/evidence/durable-summary.json', `${JSON.stringify(summary, null, 2)}\n`, { mode: 0o600 }); } catch {} };
  const api = async (method, route, body, authenticated = true, expected = 200) => {
    need(route.startsWith('/') && !route.includes('//') && Date.now() < until, 'ELK_DRIVER_API_ROUTE_OR_DEADLINE');
    const response = await fetch(`${c.apiOrigin}/api${route}`, { method, redirect: 'error', signal: controller.signal,
      headers: { ...(authenticated ? { authorization: `Bearer ${token}` } : {}), ...(body ? { 'content-type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}) });
    const text = await response.text();
    need(text.length <= 4 * 1024 * 1024, 'ELK_DRIVER_HTTP_BODY_BOUND');
    if (response.status !== expected) {
      summary.httpFailure = { method, route: route.replace(/[a-z0-9]{20,}/g, ':id'), status: response.status,
        message: (() => { try { const m = JSON.parse(text).message; return (Array.isArray(m) ? m.join('; ') : String(m)).replace(/[^A-Za-z0-9 _:.,()\-]/g, '').slice(0, 300); } catch { return null; } })() };
      writeSummary();
    }
    need(response.status === expected, `ELK_DRIVER_HTTP_${method}_${response.status}`);
    return text ? JSON.parse(text) : null;
  };
  const queueCounts = async () => {
    const rows = await Promise.all(queues.map(async q => ({ name: q.name, counts: await q.getJobCounts('waiting', 'delayed', 'prioritized', 'active', 'failed') })));
    need(queueErrors.length === 0, 'ELK_DRIVER_QUEUE_ERROR'); return rows;
  };
  const quiet = rows => rows.every(row => Object.values(row.counts).every(n => n === 0));
  const readOnly = fn => client.$transaction(async tx => { await tx.$executeRaw(Prisma.sql`SET TRANSACTION READ ONLY`); return fn(tx); }, { maxWait: 5000, timeout: 15000 });
  const fixtureOracle = () => JSON.parse(r.readBounded('/fixture-data/oracle.json', 1024 * 1024));
  const mailOracle = () => JSON.parse(r.readBounded('/mail-data/oracle.json', 1024 * 1024));
  try {
    await Promise.all(subscriptions.map(q => q.waitUntilReady()));
    // ---- Before the journey: only the provisioned inputs exist; nothing about accounts, mail or placement does.
    const pre = await readOnly(async tx => {
      await r.checkDatabase(tx, Prisma, c);
      const counts = await r.rowCounts(tx, Prisma);
      const draft = await tx.vNextAdapterCandidateDraft.findUnique({ where: { id: base.candidateId } });
      const accounts = await tx.emailAccount.findMany();
      return { counts, draft, accounts };
    });
    for (const name of ['PlacementConveyor', 'PlacementConveyorAttempt', 'PlatformRun', 'PlatformRunEvent', 'PlacementMutationIntent',
      'PlacementEvidence', 'PlacementAttempt', 'Placement', 'SiteAccountCredential', 'PlatformAccount', 'RegistrationMailboxLease',
      'RegistrationMailboxAllocationReceipt', 'RegistrationMailReservationReceipt', 'RegistrationMailReservationLifecycle', 'ProjectRun',
      'Project', 'TargetLink', 'AdapterFactoryCostEvent', 'DomainJourney', 'ResourceLease']) need(pre.counts[name] === 0, `ELK_PRE_ROWS_NOT_ZERO:${name}`);
    need(pre.counts.User === 1 && pre.counts.Site === 1 && pre.counts.SitePermissionEvidence === 1 && pre.counts.VNextAdapterCandidateDraft === 1, 'ELK_PRE_BASE_ROWS');
    need(pre.draft?.siteId === base.siteId && pre.draft.candidateRef === candidate.candidateRef && pre.draft.status === 'CANARY_ELIGIBLE'
      && stableSerialize(pre.draft.contract) === stableSerialize(candidate), 'ELK_PRE_CANDIDATE');
    if (email) need(pre.accounts.length === 1 && pre.accounts[0].id === mailbox.emailAccountId && pre.accounts[0].imapHealthStatus === null
      && pre.accounts[0].imapHealthCheckedAt === null && pre.accounts[0].status === 'available', 'ELK_PRE_MAILBOX_NOT_PRESEEDED');
    else need(pre.accounts.length === 0, 'ELK_PRE_NOMAIL_ACCOUNTS');
    need(quiet(await queueCounts()), 'ELK_PRE_QUEUES_NOT_QUIET');
    const beforeFixture = fixtureOracle();
    need(beforeFixture.namespace === c.namespace && beforeFixture.emailCase === c.emailCase && beforeFixture.users.length === 0
      && Object.values(beforeFixture.posts).every(n => n === 0) && beforeFixture.rejectedPosts === 0 && beforeFixture.verificationRecords === 0
      && beforeFixture.verifyGets.length === 0, 'ELK_PRE_FIXTURE_ORACLE');
    need(beforeFixture.fixtureConfig.emailVerification === email && beforeFixture.fixtureConfig.deliver === (c.fixtureDelivery === true)
      && beforeFixture.fixtureConfig.smtpHost === (email ? 'mail' : null), 'ELK_PRE_FIXTURE_CONFIG');
    // W1c: the fixture really runs the variant's options (a control that silently ran as the positive case fails here).
    need(beforeFixture.fixtureConfig.loginBeforeVerify === c.controlKnobs.fixtureLoginBeforeVerify
      && beforeFixture.fixtureConfig.pendingPageLoginLink === c.controlKnobs.fixturePendingLoginLink
      && beforeFixture.fixtureConfig.verifyRedirectOrigin === c.controlKnobs.fixtureVerifyRedirectOrigin, 'ELK_PRE_FIXTURE_VARIANT');
    const beforeMail = mailOracle();
    need(beforeMail.synthetic === true && beforeMail.scenario === c.mailScenario && beforeMail.smtp.connections === 0 && beforeMail.imap.connections === 0
      && (beforeMail.scenarioApplied ?? 0) === 0, 'ELK_PRE_MAIL_ORACLE');
    // ---- Real API: health, auth.
    const health = await api('GET', '/health', undefined, false);
    need(health.build?.commit === c.sourceCommit, 'ELK_API_BUILD_COMMIT');
    const ready = await api('GET', '/health/ready', undefined, false);
    need(ready.status === 'ok' && ready.worker?.livePlacementReady === true && ready.build?.commit === c.sourceCommit, 'ELK_API_READY');
    const login = await api('POST', '/auth/login', { email: base.operatorEmail, password: r.operatorPassword() }, false, 201);
    need(login.user?.sub === base.operatorId && login.user.role === 'operator' && typeof login.accessToken === 'string', 'ELK_API_LOGIN');
    token = login.accessToken;
    const me = await api('GET', '/auth/me'); need(me.sub === base.operatorId && me.role === 'operator', 'ELK_API_ME');
    const anchor = email ? c.anchorText : null;
    const project = await api('POST', '/projects', { number: `elk-${c.namespace}`, targetUrl: c.targetHref, requiredLinks: 1, maxBudgetUsd: 0.26,
      placementPolicy: 'allow_placement_only', placementWorkflow: 'direct',
      targetLinks: [email ? { url: c.targetHref, anchor, linkFormat: c.linkFormat }
        : { url: c.targetHref, anchor: null, description: 'Synthetic normal NSS service join', linkFormat: 'plain_url' }] }, true, 201);
    need(project.targetLinks?.length === 1 && project.targetLinks[0].url === c.targetHref && project.targetLinks[0].anchor === anchor
      && project.targetLinks[0].linkFormat === c.linkFormat, 'ELK_PROJECT_TARGET_LINK');
    r.writeReceipt('/evidence/project-created.json', { namespace: c.namespace, projectId: project.id, targetLinkId: project.targetLinks[0].id, linkFormat: c.linkFormat, anchor });
    const target = project.targetLinks[0];
    const input = { entries: [{ domain: c.fixtureHostname, targetLinkId: target.id }], researchBudgetUsd: 0, executionBudgetUsd: 0.26, maxCaptchaSolves: 0 };
    const preview = await api('POST', `/projects/${project.id}/domain-batch/preview`, input, true, 201);
    summary.preview = { admitted: preview.admitted, runtimeReady: preview.runtimeReady, rows: preview.plan?.rows?.length,
      row: preview.plan?.rows?.[0] ? { route: preview.plan.rows[0].route, blockers: preview.plan.rows[0].blockers, anchor: preview.plan.rows[0].anchor } : null };
    need(preview.admitted === true && preview.runtimeReady === true && preview.plan.rows.length === 1, 'ELK_PREVIEW_ADMITTED');
    const row = preview.plan.rows[0];
    need(row.route === 'CANDIDATE' && row.routeRef === candidate.candidateHash && row.siteId === base.siteId && row.targetLinkId === target.id
      && row.targetUrl === c.targetHref && row.anchor === anchor && row.blockers.length === 0, 'ELK_PREVIEW_ROW');
    r.writeReceipt('/evidence/preview-row.json', JSON.parse(JSON.stringify(row, (k, v) => (/password|secret|token/i.test(k) ? undefined : v))));
    const start = await api('POST', `/projects/${project.id}/domain-batch/start`, { input, previewHash: preview.plan.previewHash }, true, 201);
    need(start.replayed !== true && typeof start.run?.id === 'string', 'ELK_START');
    r.writeReceipt('/evidence/project-started.json', { namespace: c.namespace, projectId: project.id, projectRunId: start.run.id });
    summary.stage = 'running'; summary.projectRunId = start.run.id;
    // ---- Poll durable state (READ ONLY) until the attempt is TERMINAL.
    const snap = () => readOnly(async tx => {
      const attempts = await tx.placementConveyorAttempt.findMany({ where: { conveyor: { projectRunId: start.run.id } }, include: { conveyor: true, placementEvidence: true } });
      const runs = attempts.flatMap(a => a.platformRunId ? [a.platformRunId] : []);
      return { attempts, projectRun: await tx.projectRun.findUnique({ where: { id: start.run.id } }),
        events: await tx.platformRunEvent.findMany({ where: { runId: { in: runs } }, orderBy: { sequence: 'asc' } }),
        mutations: await tx.placementMutationIntent.findMany({ where: { runId: { in: runs } } }),
        projections: await tx.placementAttempt.findMany({ where: { runId: { in: runs } } }),
        publicEvidenceCount: await tx.placementEvidence.count({ where: { runId: { in: runs } } }),
        legacyPlacementCount: await tx.placement.count({ where: { projectId: project.id } }),
        accounts: await tx.emailAccount.findMany(),
        leases: await tx.registrationMailboxLease.findMany({ include: { receipt: true } }),
        reservations: await tx.registrationMailReservationReceipt.findMany({ include: { lifecycle: true } }),
        credentials: await tx.siteAccountCredential.findMany(),
        platformAccounts: await tx.platformAccount.findMany(),
        modelCosts: await tx.adapterFactoryCostEvent.count() };
    });
    const summarize = s => {
      const kindOf = e => e.payload?.work?.kind ?? null;
      summary.attempt = s.attempts[0] ? { status: s.attempts[0].status, outcome: s.attempts[0].outcome, blockerCode: s.attempts[0].blockerCode,
        verifiedPublic: s.attempts[0].verifiedPublic, accountProven: s.attempts[0].accountProven, registrationSubmits: s.attempts[0].registrationSubmits,
        placementWrites: s.attempts[0].placementWrites, operatorInterventions: s.attempts[0].operatorInterventions,
        blockerDetail: safeFields(s.attempts[0].blockerDetail) } : null;
      summary.events = s.events.map(e => ({ sequence: e.sequence, type: e.eventType, workKind: kindOf(e), workRef: e.payload?.workRef ?? null,
        factKind: e.payload?.fact?.kind ?? null, fact: e.eventType === 'FULFILLMENT_WORK_SETTLED' ? safeFields(e.payload?.fact) : undefined,
        artifactKind: e.payload?.kind ?? null, shape: e.payload?.shape ?? null }));
      summary.mutations = s.mutations.map(m => ({ operation: m.operation, status: m.status }));
      summary.mailbox = s.accounts.map(a => ({ status: a.status, imapHealthStatus: a.imapHealthStatus, healthBoundToSecret: a.imapHealthSecretRef === a.secretRef }));
      summary.leases = s.leases.map(l => ({ status: l.status, releaseReason: l.releaseReason, receipt: Boolean(l.receipt) }));
      summary.reservations = s.reservations.map(x => ({ domain: x.domain, allowedHosts: x.allowedHosts, lifecycle: x.lifecycle ? { status: x.lifecycle.status, consumed: Boolean(x.lifecycle.consumedAt) } : null }));
      summary.credentials = s.credentials.map(x => ({ status: x.status, withMailbox: Boolean(x.emailAccountId) }));
      summary.platformAccounts = s.platformAccounts.map(x => ({ cleanLoginPassed: x.cleanLoginPassed, cleanLoginFailureReason: x.cleanLoginFailureReason }));
      summary.projections = s.projections.map(p => ({ status: p.status }));
      summary.counts = { publicEvidence: s.publicEvidenceCount, legacyPlacement: s.legacyPlacementCount, modelCosts: s.modelCosts };
      summary.queueEvents = observed.map(e => ({ queue: e.queue, event: e.event, t: Math.round((e.at - started) / 1000) }));
      summary.elapsedSeconds = Math.round((Date.now() - started) / 1000);
      try { summary.fixture = (({ posts, rejectedPosts, responses, verifyGets, verificationRecords, verifications }) => ({ posts, rejectedPosts, responses, verifyGets, verificationRecords, verifications: verifications.map(v => ({ kind: v.kind, consumed: v.consumed })) }))(fixtureOracle()); } catch {}
      try { const m = mailOracle(); summary.mail = { smtp: m.smtp, imap: { connections: m.imap.connections, tlsFailures: m.imap.tlsFailures, protocolErrors: m.imap.protocolErrors, loginsFailedUnknownUser: m.imap.loginsFailedUnknownUser, perUser: m.imap.perUser }, mailboxes: m.mailboxes }; } catch {}
      writeSummary();
    };
    let s;
    for (;;) {
      need(queueErrors.length === 0, 'ELK_RUN_QUEUE_ERROR');
      s = await snap(); summarize(s);
      need(s.attempts.length <= 1, 'ELK_RUN_MORE_THAN_ONE_ATTEMPT');
      if (s.attempts[0]?.status === 'TERMINAL') break;
      need(Date.now() + 3000 < until, 'ELK_RUN_DEADLINE_NOT_TERMINAL');
      await sleep(3000);
    }
    summary.stage = 'terminal';
    if (negative) {
      // ---- W1c negative control: the product's own durable stop, both oracles, and no e-mail confirmation anywhere.
      need(s.attempts.length === 1 && s.projectRun.projectId === project.id && s.projectRun.startedById === base.operatorId
        && s.attempts[0].conveyor.targetLinkId === target.id && s.attempts[0].siteId === base.siteId, 'ELK_CONTROL_RUN_BINDING');
      need(s.accounts.length === 1 && s.accounts[0].id === mailbox.emailAccountId && s.reservations.length === 1
        && s.reservations[0].emailAccountId === mailbox.emailAccountId && s.reservations[0].domain === c.fixtureHostname, 'ELK_CONTROL_MAILBOX_BINDING');
      // Let the last work's queue job finish, then take the final snapshot the verdict is computed on.
      const settleFence = Math.min(until, Date.now() + 15_000);
      while (!quiet(await queueCounts()) && Date.now() < settleFence) await sleep(250);
      s = await snap(); summarize(s);
      const fx = fixtureOracle(), mo = mailOracle();
      const facts = controls.extractFacts({ variant: c.variant, s, fx, mo, mailboxKey: c.mailbox.oracleKey });
      r.writeReceipt('/evidence/control-facts.json', facts);
      const verdict = controls.checkControl(c.variant, facts);
      summary.control = verdict; writeSummary();
      need(verdict.pass, 'ELK_CONTROL_EXPECTATIONS_FAILED');
      // A2 may place: report it separately (VERIFIED_PUBLIC), with the same independent public-page proof.
      let publicPage = null;
      if (verdict.VERIFIED_PUBLIC) {
        const attempt = s.attempts[0], evidence = attempt.placementEvidence, user = fx.users[0];
        need(evidence?.verificationSource === 'vnext_anonymous_browser' && evidence.verificationStatus === 'verified' && evidence.matchedAssertions?.targetUrl === c.targetHref, 'ELK_CONTROL_PUBLIC_EVIDENCE');
        const publicUrl = new URL(evidence.publicUrl);
        need(publicUrl.origin === `https://${c.fixtureHostname}` && publicUrl.pathname === `/u/${user.username}`, 'ELK_CONTROL_PUBLIC_URL_SHAPE');
        const caPem = r.readBounded('/caddy/caddy/pki/authorities/local/root.crt', 16384);
        const html = await new Promise((resolve, reject) => {
          const request = https.get(publicUrl, { agent: false, ca: caPem, rejectUnauthorized: true, signal: controller.signal,
            lookup: (_h, o, cb) => o.all ? cb(null, [{ address: c.fixtureIpv4, family: 4 }]) : cb(null, c.fixtureIpv4, 4) }, response => {
            if (response.statusCode !== 200) { response.resume(); reject(new r.HarnessCheckError('ELK_CONTROL_PUBLIC_HTTP_STATUS')); return; }
            let body = ''; response.setEncoding('utf8');
            response.on('data', chunk => { body += chunk; if (body.length > 1024 * 1024) request.destroy(new r.HarnessCheckError('ELK_PUBLIC_BODY_BOUND')); });
            response.once('end', () => resolve(body)); response.once('error', reject);
          }); request.once('error', reject);
        });
        const anchors = [...html.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/g)].map(m => ({ href: /\bhref="([^"]*)"/.exec(m[1])?.[1] ?? null, text: m[2] }));
        const matching = anchors.filter(a => a.href === c.targetHref);
        need(matching.length === 1 && matching[0].text === c.anchorText, 'ELK_CONTROL_PUBLIC_EXACT_HREF_AND_ANCHOR');
        const apiPlacements = await api('GET', `/placements?projectId=${project.id}`);
        need(apiPlacements.length === 1 && apiPlacements[0].canonicalEvidenceId === evidence.id && apiPlacements[0].placedUrl === evidence.publicUrl, 'ELK_CONTROL_API_PLACEMENTS_PROJECTION');
        publicPage = { exactHrefCount: matching.length, anchorTextMatches: true, apiProjectionId: apiPlacements[0].id };
      } else {
        const apiPlacements = await api('GET', `/placements?projectId=${project.id}`);
        need(Array.isArray(apiPlacements) && apiPlacements.length === 0, 'ELK_CONTROL_API_PLACEMENTS_NOT_EMPTY');
      }
      let proof;
      const caBody = r.readBounded('/caddy/caddy/pki/authorities/local/root.crt', 16384);
      while (Date.now() < until) {
        if (r.fs.existsSync('/app/artifacts/elk-worker-proof.json')) { proof = JSON.parse(r.readBounded('/app/artifacts/elk-worker-proof.json', 128 * 1024)); break; }
        const observer = r.fs.existsSync('/app/artifacts/elk-observer-state.json') ? JSON.parse(r.readBounded('/app/artifacts/elk-observer-state.json', 65536)) : null;
        need(observer?.stage !== 'FAILED', 'ELK_WORKER_OBSERVER_FAILED');
        await sleep(100);
      }
      need(proof?.event === 'elk-worker-normal-nss-sandbox' && proof.namespace === c.namespace && proof.workerImageId === c.images.worker
        && proof.uid === 1001 && proof.worker.uid === 1001
        && proof.nssCaBodySha256 === r.digest(Buffer.from(caBody.toString('utf8').replace(/-----[^-]+-----|\s/g, '')))
        && proof.browser.executableSha256 === c.browserExecutableSha256 && proof.pinnedUpstreamSocket.remote.ip === c.fixtureIpv4, 'ELK_WORKER_PROOF');
      need(quiet(await queueCounts()) && !observed.some(e => e.event === 'failed'), 'ELK_QUEUES_AFTER');
      await api('POST', '/auth/logout', {}, true, 201);
      await api('GET', '/auth/me', undefined, true, 401);
      result = { event: 'elk-email-negative-control-verified', namespace: c.namespace, scenario: c.scenario, variant: c.variant,
        sourceCommit: c.sourceCommit, harnessCommit: c.harnessCommit, images: c.images, controlKnobs: c.controlKnobs, mailScenario: c.mailScenario,
        fixtureDelivery: c.fixtureDelivery, projectId: project.id, projectRunId: start.run.id, platformRunId: s.attempts[0].platformRunId, attemptId: s.attempts[0].id,
        EMAIL_VERIFIED: verdict.EMAIL_VERIFIED, VERIFIED_PUBLIC: verdict.VERIFIED_PUBLIC, fullEmailSuccess: verdict.fullEmailSuccess, branch: verdict.branch,
        reportedAsEmailConfirmed: false, placementCountedAsEmailConfirmation: false,
        emailVerifiedDerivedFrom: 'controls.classify over durable rows (work settlements, artifact events, intents, reservation lifecycle, final fulfillment state) plus the fixture and mail oracles',
        finalResult: facts.finalResult, attempt: facts.attempt, workKinds: facts.works.map(w => w.kind),
        verifyEmailStops: facts.works.filter(w => w.kind === 'VERIFY_EMAIL').map(w => ({ settledFact: w.settledFact, disposition: w.disposition, next: w.next, diagnosticRef: w.diagnosticRef, operation: w.operation })),
        artifacts: facts.artifacts, intents: facts.intents, lifecycle: facts.lifecycle, fixture: facts.fixture, mail: facts.mail, publicPage,
        workerProofSha256: r.fileHash('/app/artifacts/elk-worker-proof.json'), actualApiAuth: ['login', 'me', 'logout', 'revoked-me-401'],
        elapsedSeconds: Math.round((Date.now() - started) / 1000), noRealProviderOrExternalSite: true };
      summary.stage = 'control-verified';
    } else {
    // ---- Attempt and public placement (ported NoMail oracle; anchor added for the email case).
    need(s.attempts.length === 1, 'ELK_ATTEMPT_COUNT');
    const attempt = s.attempts[0], evidence = attempt.placementEvidence;
    need(s.projectRun.projectId === project.id && s.projectRun.startedById === base.operatorId, 'ELK_PROJECT_RUN');
    need(attempt.blockerDetail?.candidateId === base.candidateId && attempt.blockerDetail.candidateRef === candidate.candidateRef
      && attempt.blockerDetail.candidateHash === candidate.candidateHash, 'ELK_ATTEMPT_CANDIDATE_BINDING');
    need(attempt.status === 'TERMINAL' && attempt.outcome === 'VERIFIED_PUBLIC' && attempt.verifiedPublic === true, 'ELK_ATTEMPT_NOT_VERIFIED_PUBLIC');
    need(attempt.attemptNumber === 1 && attempt.accountProven === true && attempt.registrationSubmits === 1 && attempt.placementWrites === 1
      && attempt.operatorInterventions === 0 && attempt.siteId === base.siteId && attempt.platformRunId
      && attempt.conveyor.targetLinkId === target.id && attempt.conveyor.projectRunId === start.run.id, 'ELK_ATTEMPT_COUNTERS');
    need(evidence?.runId === attempt.platformRunId && evidence.verificationSource === 'vnext_anonymous_browser'
      && evidence.verificationStatus === 'verified' && evidence.matchedAssertions?.targetUrl === c.targetHref, 'ELK_PUBLIC_EVIDENCE');
    need(email ? evidence.matchedAssertions.anchor === c.anchorText : evidence.matchedAssertions.anchor === null, 'ELK_PUBLIC_EVIDENCE_ANCHOR');
    if (!email) need(evidence.publicLinkClass === 'public_nofollow', 'ELK_PUBLIC_EVIDENCE_LINK_CLASS');
    need(s.projections.length === 1 && s.publicEvidenceCount === 1 && s.legacyPlacementCount === 0, 'ELK_PROJECTION_COUNTS');
    const projection = s.projections[0];
    need(projection.runId === attempt.platformRunId && projection.entityId === target.id && projection.candidatePublicUrl === evidence.publicUrl
      && projection.status === 'PERSISTED' && projection.platformAccountId !== null, 'ELK_PROJECTION');
    // ---- Work, claims, settlements and queue jobs per work kind.
    const requests = s.events.filter(e => e.eventType === 'FULFILLMENT_WORK_REQUESTED');
    const claims = s.events.filter(e => e.eventType === 'FULFILLMENT_WORK_CLAIMED');
    const settlements = s.events.filter(e => e.eventType === 'FULFILLMENT_WORK_SETTLED');
    const kinds = requests.map(e => e.payload.work.kind);
    // Exactly the scenario's work sequence, once each, in order (evidence-policy.cjs EXPECTED_WORK_KINDS); the per-kind
    // queue/claim/settle checks below cover the works they always covered.
    need(policy.workKindsExact(c.scenario, kinds), email ? 'ELK_WORK_KINDS_EMAIL' : 'ELK_WORK_KINDS_NOMAIL');
    const expectedKinds = email ? [...policy.EXPECTED_WORK_KINDS['email-link']] : ['REGISTER', 'PLACE', 'VERIFY_PUBLIC'];
    const registration = settlements.filter(e => e.payload.fact.kind === 'REGISTRATION_COMPLETED');
    need(registration.length === 1, 'ELK_REGISTRATION_SETTLEMENT_COUNT');
    if (email) need(registration[0].payload.fact.verificationRequired === true && registration[0].payload.fact.pageState?.session?.emailVerification === 'PENDING', 'ELK_REGISTRATION_VERIFICATION_REQUIRED');
    else need(registration[0].payload.fact.verificationRequired === false && registration[0].payload.fact.pageState?.session?.emailVerification === 'NOT_REQUIRED', 'ELK_REGISTRATION_NOT_REQUIRED');
    const eventFence = Math.min(until, Date.now() + 5000);
    const jobDone = kind => { const w = requests.find(e => e.payload.work.kind === kind); return w && observed.some(e => e.queue === 'placement-fulfillments' && e.event === 'completed' && e.jobId === `placement-fulfillment-${w.id}`); };
    while (!expectedKinds.every(jobDone) && Date.now() < eventFence) await sleep(25);
    const perKind = {};
    for (const kind of expectedKinds) {
      const works = requests.filter(e => e.payload.work.kind === kind); need(works.length === 1, `ELK_WORK_ONCE:${kind}`);
      const work = works[0], jobId = `placement-fulfillment-${work.id}`;
      need(observed.some(e => e.queue === 'placement-fulfillments' && e.event === 'active' && e.jobId === jobId)
        && observed.some(e => e.queue === 'placement-fulfillments' && e.event === 'completed' && e.jobId === jobId), `ELK_QUEUE_JOB:${kind}`);
      const claim = claims.filter(e => e.payload.workRef === work.id), settled = settlements.filter(e => e.payload.workRef === work.id);
      need(claim.length >= 1 && settled.length === 1 && /^fulfillment-worker-/.test(claim.at(-1).payload.workerId)
        && settled[0].payload.workerId === claim.at(-1).payload.workerId && settled[0].payload.generation === claim.at(-1).payload.generation, `ELK_CLAIM_SETTLE:${kind}`);
      perKind[kind] = { workRef: work.id, claims: claim.length, settledFact: settled[0].payload.fact.kind };
    }
    const verification = settlements.find(e => e.payload.fact.kind === 'PUBLIC_VERIFICATION_COMPLETED')?.payload.fact.verificationEvidence;
    need(verification?.targetUrl === c.targetHref && verification.publicUrl === evidence.publicUrl && verification.input.context.mode === 'ANONYMOUS'
      && verification.input.context.authStateLoaded === false && verification.input.context.initialCookieCount === 0
      && verification.input.context.initialStorageEntryCount === 0, 'ELK_PUBLIC_VERIFICATION_ANONYMOUS');
    const ops = s.mutations.map(m => m.operation);
    for (const operation of ['REGISTRATION_SUBMIT', 'PLACEMENT_WRITE']) need(ops.filter(o => o === operation).length === 1, `ELK_MUTATION_ONCE:${operation}`);
    need(projection.mutationIntentId === s.mutations.find(m => m.operation === 'PLACEMENT_WRITE').id, 'ELK_PROJECTION_INTENT');
    need(!s.mutations.some(m => ['PREPARED', 'DISPATCHED', 'RECONCILIATION_REQUIRED'].includes(m.status)), 'ELK_MUTATION_OPEN');
    need(s.modelCosts === 0, 'ELK_MODEL_COST_RECORDED');
    // ---- The e-mail confirmation, from durable rows only.
    let emailFacts = null;
    if (email) {
      const verifyWork = requests.find(e => e.payload.work.kind === 'VERIFY_EMAIL');
      const verifySettled = settlements.find(e => e.payload.workRef === verifyWork.id);
      need(verifySettled.payload.fact.kind === 'EMAIL_VERIFICATION_COMPLETED', 'ELK_EMAIL_SETTLEMENT_NOT_COMPLETED');
      const issued = s.events.filter(e => e.eventType === 'FULFILLMENT_VERIFICATION_ARTIFACT_ISSUED');
      const claimed = s.events.filter(e => e.eventType === 'FULFILLMENT_VERIFICATION_ARTIFACT_CLAIMED');
      const consumed = s.events.filter(e => e.eventType === 'FULFILLMENT_VERIFICATION_ARTIFACT_CONSUMED');
      need(issued.length === 1 && claimed.length === 1 && consumed.length === 1, 'ELK_ARTIFACT_EVENT_COUNTS');
      need(JSON.stringify(ops.slice().sort()) === JSON.stringify(['EMAIL_VERIFICATION_SUBMIT', 'LOGIN_SUBMIT', 'PLACEMENT_WRITE', 'REGISTRATION_SUBMIT']), 'ELK_EMAIL_MUTATIONS_EXACT');
      const cleanLogin = settlements.find(e => e.payload.workRef === requests.find(w => w.payload.work.kind === 'CLEAN_LOGIN').id);
      need(cleanLogin.payload.fact.kind === 'CLEAN_LOGIN_COMPLETED' && cleanLogin.payload.fact.mutationIntentRef === s.mutations.find(m => m.operation === 'LOGIN_SUBMIT').id
        && s.platformAccounts.length === 1 && s.platformAccounts[0].cleanLoginPassed === true, 'ELK_FRESH_CLEAN_LOGIN');
      const emailIntent = s.mutations.filter(m => m.operation === 'EMAIL_VERIFICATION_SUBMIT');
      need(emailIntent.length === 1 && emailIntent[0].status === 'SETTLED', 'ELK_EMAIL_INTENT_ONCE_SETTLED');
      need(s.reservations.length === 1 && s.leases.length === 1 && s.leases[0].receipt && s.accounts.length === 1, 'ELK_MAILBOX_ROW_COUNTS');
      const reservation = s.reservations[0], lifecycle = reservation.lifecycle, account = s.accounts[0], lease = s.leases[0];
      need(account.id === mailbox.emailAccountId && account.imapHealthStatus === 'READY' && account.imapHealthSecretRef === account.secretRef
        && account.secretRef === mailbox.secretRef, 'ELK_MAILBOX_HEALTH_BY_PRODUCT_PROBE');
      need(lease.emailAccountId === account.id && lease.siteId === base.siteId && lease.domain === c.fixtureHostname
        && lease.receipt.emailAccountId === account.id && lease.receipt.leaseId === lease.id, 'ELK_MAILBOX_LEASE_BINDING');
      need(reservation.domain === c.fixtureHostname && reservation.siteId === base.siteId && reservation.emailAccountId === account.id
        && Array.isArray(reservation.allowedHosts) && reservation.allowedHosts.length === 1 && reservation.allowedHosts[0] === c.fixtureHostname, 'ELK_RESERVATION_BINDING');
      need(lifecycle && lifecycle.status === 'CONSUMED' && lifecycle.consumedAt && !lifecycle.cancelledAt && !lifecycle.expiredAt, 'ELK_RESERVATION_NOT_CONSUMED');
      const iss = issued[0].payload, clm = claimed[0].payload, con = consumed[0].payload;
      need(iss.schemaVersion === 'fulfillment-verification-artifact/v2' && iss.kind === 'URL' && iss.workRef === verifyWork.id
        && iss.reservationLifecycleId === lifecycle.id && iss.siteId === base.siteId, 'ELK_ARTIFACT_ISSUED_BINDING');
      need(clm.artifactId === iss.artifactId && clm.shape === 'MAGIC_LINK' && clm.workRef === verifyWork.id && clm.runId === attempt.platformRunId
        && clm.mutationIntentRef === emailIntent[0].id && clm.reservationLifecycleId === lifecycle.id, 'ELK_ARTIFACT_CLAIM_BINDING');
      need(con.artifactId === iss.artifactId && con.workRef === verifyWork.id, 'ELK_ARTIFACT_CONSUMED_BINDING');
      need(s.credentials.length === 1 && s.credentials[0].emailAccountId === account.id && s.credentials[0].siteId === base.siteId, 'ELK_SITE_CREDENTIAL_BINDING');
      emailFacts = { verifyWorkRef: verifyWork.id, settledFact: verifySettled.payload.fact.kind, artifactId: iss.artifactId,
        reservationLifecycleId: lifecycle.id, lifecycleStatus: lifecycle.status, emailIntentStatus: emailIntent[0].status,
        mailboxHealth: account.imapHealthStatus, credentialStatus: s.credentials[0].status };
    } else {
      need(!ops.includes('EMAIL_VERIFICATION_SUBMIT') && s.accounts.length === 0 && s.reservations.length === 0 && s.leases.length === 0
        && !s.events.some(e => /VERIFICATION_ARTIFACT/.test(e.eventType)), 'ELK_NOMAIL_HAS_EMAIL_ROWS');
    }
    // ---- Independent fixture oracle (task-owned wrapper around the unchanged fixture).
    const fx = fixtureOracle();
    need(fx.namespace === c.namespace && fx.users.length === 1 && fx.rejectedPosts === 0 && fx.posts.register === 1 && fx.posts.profile === 1
      && fx.responses.filter(x => x.operation === 'register' && x.status === 303).length === 1
      && fx.responses.filter(x => x.operation === 'profile' && x.status === 303).length === 1, 'ELK_FIXTURE_WRITES');
    const user = fx.users[0];
    if (email) {
      need(fx.posts.login === 1 && fx.responses.filter(x => x.operation === 'login' && x.status === 303).length === 1, 'ELK_FIXTURE_ONE_CLEAN_LOGIN');
      need(user.emailSha256 === c.mailbox.oracleKey, 'ELK_FIXTURE_USER_IS_ALLOCATED_MAILBOX');
      need(fx.verifyGets.length === 1 && fx.verificationRecords === 1 && fx.verifications.length === 1 && fx.verifications[0].kind === 'link'
        && fx.verifications[0].consumed === true && fx.verifications[0].userId === user.id && user.emailVerified === true, 'ELK_FIXTURE_LINK_CONSUMED_ONCE');
      need(user.website === '' && typeof user.bio === 'string' && user.bio.includes(c.targetHref) && user.bio.includes(c.anchorText), 'ELK_FIXTURE_BIO');
    } else {
      need(fx.posts.login <= 1 && user.website === c.targetHref && !user.emailVerified && fx.verificationRecords === 0 && fx.verifyGets.length === 0, 'ELK_FIXTURE_NOMAIL');
    }
    // ---- Independent mail oracle (task-owned synthetic server; counts only).
    const mo = mailOracle();
    if (email) {
      const key = c.mailbox.oracleKey, u = mo.imap.perUser[key];
      need(mo.smtp.messagesAccepted === 1 && mo.smtp.messagesDropped === 0 && mo.smtp.recipientsRejected === 0
        && Object.keys(mo.smtp.deliveriesPerRecipient).length === 1 && mo.smtp.deliveriesPerRecipient[key] === 1 && mo.mailboxes[key]?.messages === 1, 'ELK_MAIL_SMTP_ONE_TO_ALLOCATED');
      need(u && u.loginOk >= 2 && u.loginFailed === 0 && u.searches >= 1 && u.messagesFetched >= 1 && mo.imap.tlsFailures === 0
        && mo.imap.loginsFailedUnknownUser === 0 && Object.keys(mo.imap.perUser).length === 1, 'ELK_MAIL_IMAPS_FETCHED_BY_PRODUCT');
    } else {
      need(mo.smtp.connections === 0 && mo.smtp.messagesAccepted === 0 && mo.imap.connections === 0, 'ELK_NOMAIL_MAIL_TOUCHED');
    }
    // ---- Independent anonymous HTTPS GET, normal CA validation (the fixture's Caddy root), pinned to the fixture IPv4.
    const publicUrl = new URL(evidence.publicUrl);
    need(publicUrl.origin === `https://${c.fixtureHostname}` && publicUrl.pathname === `/u/${user.username}` && !publicUrl.search && !publicUrl.hash, 'ELK_PUBLIC_URL_SHAPE');
    const ca = r.readBounded('/caddy/caddy/pki/authorities/local/root.crt', 16384);
    const html = await new Promise((resolve, reject) => {
      const request = https.get(publicUrl, { agent: false, ca, rejectUnauthorized: true, signal: controller.signal,
        lookup: (_h, o, cb) => o.all ? cb(null, [{ address: c.fixtureIpv4, family: 4 }]) : cb(null, c.fixtureIpv4, 4) }, response => {
        if (response.statusCode !== 200) { response.resume(); reject(new r.HarnessCheckError('ELK_PUBLIC_HTTP_STATUS')); return; }
        let body = ''; response.setEncoding('utf8');
        response.on('data', chunk => { body += chunk; if (body.length > 1024 * 1024) request.destroy(new r.HarnessCheckError('ELK_PUBLIC_BODY_BOUND')); });
        response.once('end', () => resolve(body)); response.once('error', reject);
      }); request.once('error', reject);
    });
    const anchors = [...html.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/g)].map(m => ({ href: /\bhref="([^"]*)"/.exec(m[1])?.[1] ?? null, text: m[2] }));
    const matching = anchors.filter(a => a.href === c.targetHref);
    need(matching.length === 1, 'ELK_PUBLIC_EXACT_HREF_ONCE');
    if (email) need(matching[0].text === c.anchorText && anchors.filter(a => a.text === c.anchorText).length === 1, 'ELK_PUBLIC_ANCHOR_TEXT_ONCE');
    const fixtureHealth = await new Promise((resolve, reject) => {
      https.get(`https://${c.fixtureHostname}/health`, { agent: false, ca, rejectUnauthorized: true, signal: controller.signal,
        lookup: (_h, o, cb) => o.all ? cb(null, [{ address: c.fixtureIpv4, family: 4 }]) : cb(null, c.fixtureIpv4, 4) }, response => {
        let body = ''; response.setEncoding('utf8'); response.on('data', d => { body += d; }); response.once('end', () => { try { resolve(JSON.parse(body)); } catch (e) { reject(e); } });
      }).once('error', reject);
    });
    need(fixtureHealth.emailVerification === email && fixtureHealth.outboundEmailFailures === 0, 'ELK_FIXTURE_HEALTH_MAIL_FAILURES');
    // ---- Worker sandbox/NSS proof from the observer (exec'd by run-scenario.sh in the worker container as uid 1001).
    let proof;
    while (Date.now() < until) {
      if (r.fs.existsSync('/app/artifacts/elk-worker-proof.json')) { proof = JSON.parse(r.readBounded('/app/artifacts/elk-worker-proof.json', 128 * 1024)); break; }
      const observer = r.fs.existsSync('/app/artifacts/elk-observer-state.json') ? JSON.parse(r.readBounded('/app/artifacts/elk-observer-state.json', 65536)) : null;
      need(observer?.stage !== 'FAILED', 'ELK_WORKER_OBSERVER_FAILED');
      await sleep(100);
    }
    need(proof?.event === 'elk-worker-normal-nss-sandbox' && proof.namespace === c.namespace && proof.workerImageId === c.images.worker
      && proof.uid === 1001 && proof.worker.uid === 1001
      && proof.nssCaBodySha256 === r.digest(Buffer.from(ca.toString('utf8').replace(/-----[^-]+-----|\s/g, '')))
      && proof.browser.executableSha256 === c.browserExecutableSha256 && proof.pinnedUpstreamSocket.remote.ip === c.fixtureIpv4, 'ELK_WORKER_PROOF');
    need(quiet(await queueCounts()) && !observed.some(e => e.event === 'failed'), 'ELK_QUEUES_AFTER');
    // ---- W1c: the same facts/verdict the negative controls use, for the positive journey (cross-checked by the unit test).
    let positiveControl = null;
    if (email) {
      const facts = controls.extractFacts({ variant: c.variant, s, fx, mo, mailboxKey: c.mailbox.oracleKey });
      r.writeReceipt('/evidence/control-facts.json', facts);
      positiveControl = controls.checkControl(c.variant === 'replay' ? 'replay' : 'normal', facts);
      summary.control = positiveControl; writeSummary();
      need(positiveControl.pass, 'ELK_POSITIVE_CONTROL_FACTS');
    }
    // ---- W1c replay: a second start with the same input, then a second use of the consumed artifact through the real
    // worker API (the driver acts once as a replaying worker with the run's synthetic callback token). Nothing may change.
    let replay = null;
    if (c.variant === 'replay') {
      const globalCounts = () => readOnly(async tx => ({
        events: await tx.platformRunEvent.count(),
        workRequested: await tx.platformRunEvent.count({ where: { eventType: 'FULFILLMENT_WORK_REQUESTED' } }),
        issued: await tx.platformRunEvent.count({ where: { eventType: 'FULFILLMENT_VERIFICATION_ARTIFACT_ISSUED' } }),
        claimed: await tx.platformRunEvent.count({ where: { eventType: 'FULFILLMENT_VERIFICATION_ARTIFACT_CLAIMED' } }),
        consumed: await tx.platformRunEvent.count({ where: { eventType: 'FULFILLMENT_VERIFICATION_ARTIFACT_CONSUMED' } }),
        intents: await tx.placementMutationIntent.count(), attempts: await tx.placementConveyorAttempt.count(), projectRuns: await tx.projectRun.count(),
        lifecycleConsumed: await tx.registrationMailReservationLifecycle.count({ where: { status: 'CONSUMED' } }) }));
      const outside = () => { const f = fixtureOracle(), m = mailOracle(); return { verifyGets: f.verifyGets.length, fixturePosts: f.posts.register + f.posts.login + f.posts.profile + f.rejectedPosts,
        smtpAccepted: m.smtp.messagesAccepted, imapLoginOk: m.imap.perUser[c.mailbox.oracleKey]?.loginOk ?? 0 }; };
      const before = { ...(await globalCounts()), ...outside() };
      const raw = async (route, body, headers) => {
        const response = await fetch(`${c.apiOrigin}/api${route}`, { method: 'POST', redirect: 'error', signal: controller.signal,
          headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
        const text = await response.text();
        let parsed = null; try { parsed = JSON.parse(text); } catch {}
        const message = parsed && typeof parsed.message === 'string' ? parsed.message.replace(/[^A-Z0-9_]/g, '').slice(0, 80) : null;
        return { status: response.status, parsed, message };
      };
      const again = await raw(`/projects/${project.id}/domain-batch/start`, { input, previewHash: preview.plan.previewHash }, { authorization: `Bearer ${token}` });
      const verifyWork = requests.find(e => e.payload.work.kind === 'VERIFY_EMAIL');
      const lastClaim = claims.filter(e => e.payload.workRef === verifyWork.id).at(-1);
      const artifactId = s.events.find(e => e.eventType === 'FULFILLMENT_VERIFICATION_ARTIFACT_ISSUED').payload.artifactId;
      const workerHeaders = { 'x-worker-token': r.workerCallbackToken() };
      const wait = await raw(`/worker/placement-fulfillments/${verifyWork.id}/verification-artifact`, { workerId: lastClaim.payload.workerId, timeoutMs: 5000 }, workerHeaders);
      const consume = await raw(`/worker/placement-fulfillments/${verifyWork.id}/verification-consumed`, { workerId: lastClaim.payload.workerId, artifactId }, workerHeaders);
      await sleep(3000);
      const after = { ...(await globalCounts()), ...outside() };
      replay = {
        start: { status: again.status, replayed: again.parsed?.replayed === true, sameRun: again.parsed?.run?.id === start.run.id, message: again.message },
        artifactWait: { status: wait.status, message: wait.message, returnedArtifact: Boolean(wait.parsed && (wait.parsed.url || wait.parsed.otp || wait.parsed.artifactId)) },
        artifactConsume: { status: consume.status, message: consume.message },
        delta: Object.fromEntries(Object.keys(before).map(key => [key, after[key] - before[key]])),
      };
      need(!replay.artifactWait.returnedArtifact, 'ELK_REPLAY_ARTIFACT_RETURNED');
      const replayVerdict = controls.checkReplay(replay);
      replay.verdict = replayVerdict; summary.replay = replay; writeSummary();
      need(replayVerdict.pass, 'ELK_REPLAY_NOT_REFUSED');
    }
    // ---- Canonical API projection, then logout and revocation.
    const apiPlacements = await api('GET', `/placements?projectId=${project.id}`);
    need(apiPlacements.length === 1 && apiPlacements[0].canonicalEvidenceId === evidence.id && apiPlacements[0].targetLink.id === target.id
      && apiPlacements[0].targetLink.url === c.targetHref && apiPlacements[0].projectId === project.id && apiPlacements[0].siteId === base.siteId
      && apiPlacements[0].runId === attempt.platformRunId && apiPlacements[0].placedUrl === evidence.publicUrl, 'ELK_API_PLACEMENTS_PROJECTION');
    await api('POST', '/auth/logout', {}, true, 201);
    await api('GET', '/auth/me', undefined, true, 401);
    // ---- Classification. EMAIL_VERIFIED only from durable product rows + the independent fixture oracle.
    const EMAIL_VERIFIED = email
      ? (emailFacts.settledFact === 'EMAIL_VERIFICATION_COMPLETED' && emailFacts.lifecycleStatus === 'CONSUMED' && emailFacts.emailIntentStatus === 'SETTLED'
        && fx.verifications[0].consumed && user.emailVerified && fx.verifyGets.length === 1 ? 'CONFIRMED_BY_LINK' : 'NOT_CONFIRMED')
      : 'NOT_REQUIRED';
    need(EMAIL_VERIFIED === (email ? 'CONFIRMED_BY_LINK' : 'NOT_REQUIRED'), 'ELK_EMAIL_VERIFIED_CLASSIFICATION');
    result = { event: email ? 'elk-email-link-journey-verified' : 'elk-nomail-control-verified', namespace: c.namespace, scenario: c.scenario,
      sourceCommit: c.sourceCommit, harnessCommit: c.harnessCommit, images: c.images,
      projectId: project.id, projectRunId: start.run.id, targetLinkId: target.id, siteId: base.siteId, candidateId: base.candidateId,
      candidateHash: candidate.candidateHash, platformRunId: attempt.platformRunId, attemptId: attempt.id, evidenceId: evidence.id,
      durablePlacementAttemptId: projection.id, apiProjectionId: apiPlacements[0].id, targetHref: c.targetHref, linkFormat: c.linkFormat,
      anchorText: email ? c.anchorText : null, publicUrl: evidence.publicUrl,
      EMAIL_VERIFIED, VERIFIED_PUBLIC: true,
      emailVerifiedDerivedFrom: email ? ['FULFILLMENT_WORK_SETTLED EMAIL_VERIFICATION_COMPLETED (VERIFY_EMAIL work)', 'ARTIFACT ISSUED/CLAIMED/CONSUMED x1 bound to run, work, intent, lifecycle',
        'EMAIL_VERIFICATION_SUBMIT intent SETTLED', 'RegistrationMailReservationLifecycle CONSUMED', 'fixture oracle: link consumed once, user emailVerified, 1 GET /verify'] : ['no VERIFY_EMAIL work', 'no mailbox rows', 'no mail traffic'],
      workKinds: kinds, perKind, mutations: ops.slice().sort(), emailFacts,
      fixture: { posts: fx.posts, rejectedPosts: fx.rejectedPosts, verifyGets: fx.verifyGets.length, emailVerified: user.emailVerified },
      mail: email ? { smtpAccepted: mo.smtp.messagesAccepted, imapLoginOk: mo.imap.perUser[c.mailbox.oracleKey].loginOk,
        imapSearches: mo.imap.perUser[c.mailbox.oracleKey].searches, imapMessagesFetched: mo.imap.perUser[c.mailbox.oracleKey].messagesFetched, tlsFailures: mo.imap.tlsFailures }
        : { smtpConnections: mo.smtp.connections, imapConnections: mo.imap.connections },
      publicPage: { exactHrefCount: matching.length, anchorTextMatches: email ? matching[0].text === c.anchorText : null },
      realQueueEvents: observed.map(e => ({ queue: e.queue, event: e.event, jobId: e.jobId })), workerProofSha256: r.fileHash('/app/artifacts/elk-worker-proof.json'),
      actualApiAuth: ['login', 'me', 'logout', 'revoked-me-401'], elapsedSeconds: Math.round((Date.now() - started) / 1000),
      noRealProviderOrExternalSite: true, variant: c.variant, positiveControl, replay };
    summary.stage = 'verified';
    }
  } finally {
    clearTimeout(timer); controller.abort(); token = undefined;
    writeSummary();
    await Promise.all([...subscriptions, ...queues].map(q => q.close().catch(() => undefined)));
    await client.$disconnect();
  }
  r.writeReceipt('/evidence/result.json', result); console.log(JSON.stringify({ event: result.event, EMAIL_VERIFIED: result.EMAIL_VERIFIED, VERIFIED_PUBLIC: result.VERIFIED_PUBLIC }));
}
main().catch(r.fail);
