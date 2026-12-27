'use strict';
// SYNTHETIC HARNESS driver, existing-account scenario (one namespace). Two invocations of one file:
//
//   journey  The product path, through the real HTTP API, the real Redis queue and the real worker-owned Chromium:
//            trusted submitted-account intake (POST /api/projects/:id/submitted-account-proof/intake), the fenced
//            EXISTING_ACCOUNT_LOGIN_PROOF canary for the selected opaque accountRef (POST /api/projects/:id/start), then
//            (normal variant) in-run replay controls and a SEPARATE normal placement project for the now confirmed
//            account (domain-batch preview + start). Every durable fact is read READ ONLY; nothing is written to the
//            database, the secret store or a queue except the one disclosed redelivery control (see below).
//   finish   After the independent anonymous browser (public-check task, worker image, its own fresh NSS trust of only
//            the fixture Caddy root) has read the public page: exact href/anchor, final counters, and a replayed
//            domain-batch start that must change nothing.
//
// Disclosed control seam (normal variant only): the driver re-enqueues the ALREADY SETTLED proof CLEAN_LOGIN work on the
// real BullMQ queue exactly as the API's QueueService.addFulfillmentWorkJob would (job name, data { workRef } and the
// product's own job id), i.e. a transport redelivery. The real worker then processes it; the product must refuse it.
// Nothing about the proof itself is injected: no HTTPResponse, browser proof, worker receipt, status or confirmation.
// Failure codes are fixed strings; values never printed. Evidence holds ids, counts, statuses and hashes only.
const https = require('node:https');
const r = require('./runtime.cjs');
const { projectAccountRef, adapterContractFor } = require('./existing-account.cjs');
const { safeFields } = require('./evidence-policy.cjs');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const need = r.requireFact;
const OPEN = ['PREPARED', 'DISPATCHED', 'RECONCILIATION_REQUIRED'];

async function main() {
  const phase = process.argv[2];
  need(phase === 'journey' || phase === 'finish', 'ELK_EXISTING_DRIVER_PHASE');
  const c = r.loadRun();
  need(c.scenario === 'existing-account', 'ELK_EXISTING_DRIVER_SCENARIO');
  const positive = c.variant === 'normal';
  const base = JSON.parse(r.readBounded('/evidence/provision-base.json', 64 * 1024));
  const apiReceipt = JSON.parse(r.readBounded('/evidence/existing-account-api.json', 64 * 1024));
  const authority = JSON.parse(r.readBounded('/evidence/proof-authority.json', 64 * 1024));
  const contract = adapterContractFor(c);
  need(base.event === 'elk-base-provisioned' && base.namespace === c.namespace && base.contractHash === contract.contractHash
    && apiReceipt.event === 'elk-existing-account-api-provisioned' && authority.event === 'elk-proof-authority-written'
    && authority.destination.projectId === apiReceipt.proofProjectId && authority.destination.mailboxId === apiReceipt.emailAccountId
    && authority.destination.siteId === base.siteId && authority.oracle.adapterVersionId === base.adapterVersionId, 'ELK_EXISTING_DRIVER_RECEIPTS');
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
  const deadlineMs = phase === 'journey' ? c.driverDeadlineMs : 5 * 60_000;
  const controller = new AbortController(), started = Date.now(), until = started + deadlineMs;
  const timer = setTimeout(() => controller.abort(), deadlineMs);
  const summaryFile = `/evidence/durable-summary-${phase}.json`;
  let token, summary = { event: 'elk-existing-durable-summary', namespace: c.namespace, variant: c.variant, phase, stage: 'init' };
  const writeSummary = () => { try { r.fs.writeFileSync(summaryFile, `${JSON.stringify(summary, null, 2)}\n`, { mode: 0o600 }); } catch {} };
  const sanitizeMessage = text => { try { const m = JSON.parse(text).message; return (Array.isArray(m) ? m.join('; ') : String(m)).replace(/[^A-Za-z0-9 _:.,()=\-]/g, '').slice(0, 300); } catch { return null; } };
  const raw = async (method, route, body, authenticated = true) => {
    need(route.startsWith('/') && !route.includes('//') && Date.now() < until, 'ELK_DRIVER_API_ROUTE_OR_DEADLINE');
    const response = await fetch(`${c.apiOrigin}/api${route}`, { method, redirect: 'error', signal: controller.signal,
      headers: { ...(authenticated ? { authorization: `Bearer ${token}` } : {}), ...(body ? { 'content-type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}) });
    const text = await response.text();
    need(text.length <= 4 * 1024 * 1024, 'ELK_DRIVER_HTTP_BODY_BOUND');
    return { status: response.status, text, message: sanitizeMessage(text) };
  };
  const api = async (method, route, body, authenticated = true, expected = 200) => {
    const res = await raw(method, route, body, authenticated);
    if (res.status !== expected) {
      summary.httpFailure = { method, route: route.replace(/[a-z0-9]{20,}/g, ':id'), status: res.status, message: res.message };
      writeSummary();
    }
    need(res.status === expected, `ELK_DRIVER_HTTP_${method}_${res.status}`);
    return res.text ? JSON.parse(res.text) : null;
  };
  const queueCounts = async () => {
    const rows = await Promise.all(queues.map(async q => ({ name: q.name, counts: await q.getJobCounts('waiting', 'delayed', 'prioritized', 'active', 'failed') })));
    need(queueErrors.length === 0, 'ELK_DRIVER_QUEUE_ERROR'); return rows;
  };
  const quiet = rows => rows.every(row => Object.values(row.counts).every(n => n === 0));
  const readOnly = fn => client.$transaction(async tx => { await tx.$executeRaw(Prisma.sql`SET TRANSACTION READ ONLY`); return fn(tx); }, { maxWait: 5000, timeout: 15000 });
  const fixtureOracle = () => JSON.parse(r.readBounded('/fixture-data/oracle.json', 1024 * 1024));
  const mailOracle = () => JSON.parse(r.readBounded('/mail-data/oracle.json', 1024 * 1024));
  const credentialId = authority.destination.credentialId;
  const accountRef = projectAccountRef(credentialId);
  // ---- Durable snapshot of one project (all its runs), READ ONLY.
  const snapProject = projectId => readOnly(async tx => {
    const projectRuns = await tx.projectRun.findMany({ where: { projectId }, orderBy: { sequence: 'asc' } });
    const attempts = await tx.placementConveyorAttempt.findMany({ where: { conveyor: { projectRun: { projectId } } }, include: { conveyor: true, placementEvidence: true } });
    const runs = attempts.flatMap(a => a.platformRunId ? [a.platformRunId] : []);
    return { project: await tx.project.findUnique({ where: { id: projectId } }), projectRuns, attempts,
      platformRuns: await tx.platformRun.findMany({ where: { id: { in: runs } } }),
      events: await tx.platformRunEvent.findMany({ where: { runId: { in: runs } }, orderBy: { sequence: 'asc' } }),
      mutations: await tx.placementMutationIntent.findMany({ where: { runId: { in: runs } } }),
      projections: await tx.placementAttempt.findMany({ where: { runId: { in: runs } } }),
      platformAccounts: await tx.platformAccount.findMany({ where: { runId: { in: runs } } }),
      conveyors: await tx.placementConveyor.count({ where: { projectRun: { projectId } } }) };
  });
  const snapGlobal = () => readOnly(async tx => ({
    counts: await r.rowCounts(tx, Prisma),
    credentials: await tx.siteAccountCredential.findMany({ orderBy: { createdAt: 'asc' } }),
    custody: await tx.auditEvent.findMany({ where: { action: 'account_proof.submitted_intake' } }),
    platformAccounts: await tx.platformAccount.findMany(),
    mutations: await tx.placementMutationIntent.findMany(),
    accounts: await tx.emailAccount.findMany(),
  }));
  const kindsOf = s => s.events.filter(e => e.eventType === 'FULFILLMENT_WORK_REQUESTED').map(e => e.payload?.work?.kind ?? null);
  const fixtureView = fx => ({ posts: fx.posts, rejectedPosts: fx.rejectedPosts, responses: fx.responses.map(x => ({ operation: x.operation, status: x.status })),
    proofResourceGets: fx.proofResourceGets.map(x => ({ status: x.status, sessionCookiePresented: x.sessionCookiePresented })),
    users: fx.users.map(u => ({ emailIsSelectedSubject: u.emailSha256 === c.mailbox.oracleKey, emailVerified: u.emailVerified, bioHasTarget: String(u.bio).includes(c.targetHref) })) });
  const summarize = (label, s) => {
    summary[label] = { projectStatus: s.project?.status ?? null, projectRuns: s.projectRuns.map(x => ({ status: x.status })),
      attempts: s.attempts.map(a => ({ status: a.status, outcome: a.outcome, blockerCode: a.blockerCode, route: a.route, accountProven: a.accountProven,
        verifiedPublic: a.verifiedPublic, registrationSubmits: a.registrationSubmits, placementWrites: a.placementWrites, blockerDetail: safeFields(a.blockerDetail) })),
      platformRuns: s.platformRuns.map(x => ({ status: x.status })),
      events: s.events.map(e => ({ sequence: e.sequence, type: e.eventType, workKind: e.payload?.work?.kind ?? null, factKind: e.payload?.fact?.kind ?? null,
        fact: e.eventType === 'FULFILLMENT_WORK_SETTLED' ? safeFields(e.payload?.fact) : undefined })),
      mutations: s.mutations.map(m => ({ operation: m.operation, status: m.status, reconciliationCode: m.reconciliationCode })),
      platformAccounts: s.platformAccounts.map(x => ({ cleanLoginPassed: x.cleanLoginPassed, cleanLoginFailureReason: x.cleanLoginFailureReason })) };
    try { summary.fixture = fixtureView(fixtureOracle()); } catch {}
    summary.queueEvents = observed.map(e => ({ queue: e.queue, event: e.event, t: Math.round((e.at - started) / 1000) }));
    summary.elapsedSeconds = Math.round((Date.now() - started) / 1000);
    writeSummary();
  };
  const waitTerminal = async (projectId, label) => {
    let s;
    for (;;) {
      need(queueErrors.length === 0, 'ELK_RUN_QUEUE_ERROR');
      s = await snapProject(projectId); summarize(label, s);
      need(s.attempts.length <= 1, `ELK_${label.toUpperCase()}_MORE_THAN_ONE_ATTEMPT`);
      if (s.attempts[0]?.status === 'TERMINAL') break;
      need(Date.now() + 3000 < until, `ELK_${label.toUpperCase()}_DEADLINE_NOT_TERMINAL`);
      await sleep(3000);
    }
    // Let the last work's queue job finish, then take the snapshot the verdict is computed on.
    const fence = Math.min(until, Date.now() + 15_000);
    while (!quiet(await queueCounts()) && Date.now() < fence) await sleep(250);
    s = await snapProject(projectId); summarize(label, s);
    return s;
  };
  const workChecks = (s, expectedKinds, label) => {
    const requests = s.events.filter(e => e.eventType === 'FULFILLMENT_WORK_REQUESTED');
    const claims = s.events.filter(e => e.eventType === 'FULFILLMENT_WORK_CLAIMED');
    const settlements = s.events.filter(e => e.eventType === 'FULFILLMENT_WORK_SETTLED');
    need(JSON.stringify(requests.map(e => e.payload.work.kind)) === JSON.stringify(expectedKinds), `ELK_${label}_WORK_KINDS`);
    const perKind = {};
    for (const work of requests) {
      const kind = work.payload.work.kind, jobId = `placement-fulfillment-${work.id}`;
      const claim = claims.filter(e => e.payload.workRef === work.id), settled = settlements.filter(e => e.payload.workRef === work.id);
      need(claim.length >= 1 && settled.length === 1 && /^fulfillment-worker-/.test(claim.at(-1).payload.workerId)
        && settled[0].payload.workerId === claim.at(-1).payload.workerId && settled[0].payload.generation === claim.at(-1).payload.generation, `ELK_${label}_CLAIM_SETTLE:${kind}`);
      need(observed.some(e => e.queue === 'placement-fulfillments' && e.event === 'active' && e.jobId === jobId)
        && observed.some(e => e.queue === 'placement-fulfillments' && e.event === 'completed' && e.jobId === jobId), `ELK_${label}_QUEUE_JOB:${kind}`);
      perKind[kind] = { workRef: work.id, claims: claim.length, settledFact: settled[0].payload.fact.kind, fact: safeFields(settled[0].payload.fact) };
    }
    return { requests, settlements, perKind };
  };
  try {
    await Promise.all(subscriptions.map(q => q.waitUntilReady()));
    const health = await api('GET', '/health', undefined, false);
    need(health.build?.commit === c.sourceCommit, 'ELK_API_BUILD_COMMIT');
    const ready = await api('GET', '/health/ready', undefined, false);
    need(ready.status === 'ok' && ready.worker?.livePlacementReady === true && ready.build?.commit === c.sourceCommit, 'ELK_API_READY');
    const login = await api('POST', '/auth/login', { email: base.operatorEmail, password: r.operatorPassword() }, false, 201);
    need(login.user?.sub === base.operatorId && login.user.role === 'operator' && typeof login.accessToken === 'string', 'ELK_API_LOGIN');
    token = login.accessToken;
    if (phase === 'journey') await journey(); else await finish();
    await api('POST', '/auth/logout', {}, true, 201);
    need((await raw('GET', '/auth/me')).status === 401, 'ELK_API_REVOKED_TOKEN_ACCEPTED');
  } catch (error) {
    summary.stage = `failed:${summary.stage}`; summary.failure = error instanceof r.HarnessCheckError ? error.message : 'UNEXPECTED'; writeSummary();
    throw error;
  } finally {
    clearTimeout(timer);
    await Promise.allSettled([...subscriptions, ...queues].map(q => q.close()));
    await client.$disconnect();
  }

  // =====================================================================================================================
  async function journey() {
    for (const f of ['journey-result.json', 'intake.json', 'proof-start.json']) need(!r.fs.existsSync(`/evidence/${f}`), 'ELK_DRIVER_EVIDENCE_NOT_FRESH');
    // ---- Before: only the provisioned inputs, the imported mailbox and the proof project exist; the fixture has exactly
    // the ONE original account (setup seam) and has never been read by the product.
    const pre = await snapGlobal();
    for (const name of ['PlacementConveyor', 'PlacementConveyorAttempt', 'PlatformRun', 'PlatformRunEvent', 'PlacementMutationIntent', 'PlacementEvidence',
      'PlacementAttempt', 'Placement', 'SiteAccountCredential', 'PlatformAccount', 'RegistrationMailboxLease', 'RegistrationMailboxAllocationReceipt',
      'RegistrationMailReservationReceipt', 'RegistrationMailReservationLifecycle', 'ProjectRun', 'AdapterFactoryCostEvent', 'DomainJourney', 'ResourceLease', 'CaptchaAttempt'])
      need(pre.counts[name] === 0, `ELK_PRE_ROWS_NOT_ZERO:${name}`);
    need(pre.counts.User === 1 && pre.counts.Site === 1 && pre.counts.Project === 1 && pre.counts.EmailAccount === 1 && pre.counts.VNextAdapterApproval === 1
      && pre.counts.LoginEntrypointEvidence === 1 && pre.custody.length === 0, 'ELK_PRE_BASE_ROWS');
    need(quiet(await queueCounts()), 'ELK_PRE_QUEUES_NOT_QUIET');
    const fx0 = fixtureOracle();
    const setupAccounts = c.existingAccount.fixtureSetupAccounts;
    need(fx0.namespace === c.namespace && fx0.scenario === 'existing-account' && fx0.users.length === setupAccounts && fx0.posts.register === setupAccounts && fx0.posts.login === 0
      && fx0.posts.profile === 0 && fx0.rejectedPosts === 0 && fx0.proofResourceGets.length === 0 && fx0.fixtureConfig.emailVerification === false
      && fx0.fixtureConfig.accountProofResource === c.existingAccount.fixtureProofResource && fx0.fixtureConfig.loginRateLimit === 2
      && fx0.fixtureConfig.setupAccounts === setupAccounts, 'ELK_PRE_FIXTURE_ORACLE');
    need((fx0.users[0].emailSha256 === c.mailbox.oracleKey) === c.existingAccount.fixtureAccountIsSelectedSubject, 'ELK_PRE_FIXTURE_SUBJECT_VARIANT');
    const setupDoneAt = Math.max(...fx0.responses.map(x => x.at));
    const mo0 = mailOracle();
    need(mo0.smtp.connections === 0 && mo0.imap.connections === 0, 'ELK_PRE_MAIL_ORACLE');

    // ---- 1. Trusted submitted-account intake into the fresh destination namespace (real API, operator).
    summary.stage = 'intake';
    const intake = await api('POST', `/projects/${apiReceipt.proofProjectId}/submitted-account-proof/intake`, {}, true, 201);
    need(intake?.credentialId === credentialId && intake.status === 'submitted' && intake.confirmed === false, 'ELK_INTAKE_RESULT');
    const afterIntake = await snapGlobal();
    need(afterIntake.credentials.length === 1 && afterIntake.custody.length === 1, 'ELK_INTAKE_ROWS');
    const intaken = afterIntake.credentials[0];
    need(intaken.id === credentialId && intaken.siteId === base.siteId && intaken.emailAccountId === apiReceipt.emailAccountId && intaken.status === 'submitted'
      && intaken.confirmedAt === null && intaken.firstSubmittedAt instanceof Date
      && intaken.firstSubmittedAt.toISOString() === new Date(authority.sourceEpisode.firstSubmittedAt).toISOString()
      && intaken.writerId === 'platform-account-proof-intake' && intaken.sourceLane === 'VNEXT' && intaken.runId === null && intaken.intentId === null
      && intaken.mutationIntentId === null && /^registration_provisioning_[a-f0-9]{24}$/.test(intaken.secretRef || ''), 'ELK_INTAKE_CREDENTIAL_SHAPE');
    const custody = afterIntake.custody[0];
    need(custody.entityId === credentialId && custody.userId === base.operatorId && custody.metadata?.sourcePin === authority.authoritySha256
      && custody.metadata.sourceNamespace === authority.sourceNamespace && custody.metadata.destination?.namespace === authority.destinationNamespace
      && custody.metadata.sourceEpisode?.mutationIntentId === authority.sourceEpisode.mutationIntentId && custody.metadata.sourceEpisode.outcome === 'INDETERMINATE'
      && custody.metadata.originalSourceRecordUnchanged === true && custody.metadata.confirmed === false
      && !JSON.stringify(custody.metadata).includes('/app/storage'), 'ELK_INTAKE_CUSTODY_AUDIT');
    // No original execution row was imported into the destination: the source episode's ids exist nowhere here.
    need(afterIntake.counts.PlatformRun === 0 && afterIntake.counts.PlacementMutationIntent === 0 && afterIntake.counts.PlacementConveyorAttempt === 0, 'ELK_INTAKE_IMPORTED_EXECUTION_ROWS');
    r.writeReceipt('/evidence/intake.json', { namespace: c.namespace, credentialId, accountRef, status: intake.status, confirmed: intake.confirmed,
      custodyAuditId: custody.id, sourcePinMatches: true, secretRefShape: 'registration_provisioning_<24 hex>' });
    // Control: a repeated intake (transport retry or a second mapping) is refused and changes nothing.
    const reIntake = await raw('POST', `/projects/${apiReceipt.proofProjectId}/submitted-account-proof/intake`, {});
    const afterReIntake = await snapGlobal();
    need(reIntake.status === 409 && reIntake.message === 'ACCOUNT_PROOF_TRUSTED_BINDING_UNAVAILABLE' && afterReIntake.credentials.length === 1
      && afterReIntake.custody.length === 1 && JSON.stringify(afterReIntake.credentials[0]) === JSON.stringify(intaken), 'ELK_CONTROL_SECOND_INTAKE');
    const controls = { secondIntake: { status: reIntake.status, code: reIntake.message } };
    // Control: the ordinary domain batch over the submitted (unconfirmed) account refuses a silent fresh registration.
    const proofProject = await api('GET', `/projects/${apiReceipt.proofProjectId}`);
    const proofTarget = proofProject.targetLinks.find(t => t.id === apiReceipt.proofTargetLinkId);
    need(proofTarget, 'ELK_PROOF_PROJECT_TARGET');
    const ordinaryInput = { entries: [{ domain: c.fixtureHostname, targetLinkId: proofTarget.id }], researchBudgetUsd: 0, executionBudgetUsd: 0.26, maxCaptchaSolves: 0 };
    const ordinary = await api('POST', `/projects/${apiReceipt.proofProjectId}/domain-batch/preview`, ordinaryInput, true, 201);
    const ordinaryRow = ordinary.plan?.rows?.[0];
    need(ordinary.admitted === false && ordinaryRow && ordinaryRow.account === 'fresh' && ordinaryRow.accountRef === undefined
      && ordinaryRow.blockers.includes('DOMAIN_BATCH_ACCOUNT_PREDECESSOR_UNRESOLVED:submitted=1'), 'ELK_CONTROL_ORDINARY_BATCH_OVER_SUBMITTED');
    controls.ordinaryBatchOverSubmitted = { admitted: ordinary.admitted, route: ordinaryRow.route, account: ordinaryRow.account, blockers: ordinaryRow.blockers };
    // Control: a proof canary bound to any other account reference acquires no proof authority and creates nothing.
    const canary = ref => ({ canary: { authorityKind: 'EXISTING_ACCOUNT_LOGIN_PROOF', accountRef: ref, domain: c.fixtureHostname,
      adapterVersionId: base.adapterVersionId, targetLinkId: proofTarget.id } });
    const wrongRef = await raw('POST', `/projects/${apiReceipt.proofProjectId}/start`, canary(projectAccountRef(`${credentialId}-not-selected`)));
    const afterWrongRef = await snapProject(apiReceipt.proofProjectId);
    need(wrongRef.status === 400 && wrongRef.message === 'CANARY_DOMAIN_NOT_ADMITTED:LOGIN_PROOF_ACCOUNT_NOT_BOUND'
      && afterWrongRef.projectRuns.length === 0 && afterWrongRef.conveyors === 0, 'ELK_CONTROL_UNBOUND_ACCOUNT_REF');
    controls.unboundAccountRef = { status: wrongRef.status, code: wrongRef.message };

    // ---- 2. The fenced login-only proof of exactly the selected account (real API -> queue -> worker -> Chromium).
    summary.stage = 'proof';
    const proofStartedAt = Date.now();
    const proofStart = await raw('POST', `/projects/${apiReceipt.proofProjectId}/start`, canary(accountRef));
    summary.proofStart = { status: proofStart.status, code: proofStart.message };
    need(proofStart.status === 201, `ELK_PROOF_START_HTTP_${proofStart.status}`);
    r.writeReceipt('/evidence/proof-start.json', { namespace: c.namespace, projectId: apiReceipt.proofProjectId, status: proofStart.status, accountRef });
    const proof = await waitTerminal(apiReceipt.proofProjectId, 'proof');
    need(proof.attempts.length === 1 && proof.projectRuns.length === 1 && proof.platformRuns.length === 1, 'ELK_PROOF_ROWS');
    const pa = proof.attempts[0], policy = pa.conveyor.policy || {};
    // The persisted proof authority: login only, registration 0, CAPTCHA 0, placement 0, exactly the selected account.
    need(policy.executionScope === 'ACCOUNT_PROOF' && policy.allowedEffects === 'LIVE' && policy.maxRegistrationSubmissions === 0 && policy.captchaSolves === 0
      && policy.maxPlacementMutations === 0 && policy.routeFence?.requiredRoute === 'KNOWN' && policy.routeFence.accountRouteKind === 'EXISTING_CREDENTIAL'
      && policy.routeFence.adapterVersionId === base.adapterVersionId && Object.keys(policy.existingAccountsByDomain || {}).join() === c.fixtureHostname
      && policy.existingAccountsByDomain[c.fixtureHostname].credentialId === credentialId, 'ELK_PROOF_POLICY');
    need(pa.route === 'KNOWN' && pa.adapterVersionId === base.adapterVersionId && pa.siteId === base.siteId && pa.conveyor.targetLinkId === proofTarget.id, 'ELK_PROOF_ATTEMPT_BINDING');
    const proofKinds = kindsOf(proof);
    const fxProof = fixtureOracle(), moProof = mailOracle();
    const duringProof = fxProof.responses.filter(x => x.at > setupDoneAt);
    const proofFacts = { attempt: { status: pa.status, outcome: pa.outcome, blockerCode: pa.blockerCode, accountProven: pa.accountProven,
      registrationSubmits: pa.registrationSubmits, placementWrites: pa.placementWrites, verifiedPublic: pa.verifiedPublic },
      platformRunStatus: proof.platformRuns[0].status, projectStatus: proof.project.status, workKinds: proofKinds,
      mutations: proof.mutations.map(m => ({ operation: m.operation, status: m.status, reconciliationCode: m.reconciliationCode })),
      fixture: { loginPosts: duringProof.filter(x => x.operation === 'login').map(x => x.status), registerPostsAfterSetup: duringProof.filter(x => x.operation === 'register').length,
        profilePosts: duringProof.filter(x => x.operation === 'profile').length, proofResourceGets: fxProof.proofResourceGets.map(x => ({ status: x.status, sessionCookiePresented: x.sessionCookiePresented })),
        rejectedPosts: fxProof.rejectedPosts },
      mail: { smtpConnections: moProof.smtp.connections, imapConnections: moProof.imap.connections } };
    summary.proofFacts = proofFacts; writeSummary();
    // Never anything but a login: no registration, placement, e-mail confirmation or CAPTCHA in the proof phase.
    need(pa.registrationSubmits === 0 && pa.placementWrites === 0 && pa.verifiedPublic === false && !proof.mutations.some(m => m.operation !== 'LOGIN_SUBMIT')
      && proof.projections.length === 0 && proofFacts.fixture.registerPostsAfterSetup === 0 && proofFacts.fixture.profilePosts === 0 && fxProof.rejectedPosts === 0
      && moProof.smtp.connections === 0 && moProof.imap.connections === 0 && !proof.events.some(e => /VERIFICATION_ARTIFACT/.test(e.eventType)), 'ELK_PROOF_NOT_LOGIN_ONLY');
    const afterProof = await snapGlobal();
    need(afterProof.counts.CaptchaAttempt === 0 && afterProof.counts.PlacementEvidence === 0 && afterProof.counts.Placement === 0
      && afterProof.counts.RegistrationMailReservationReceipt === 0 && afterProof.counts.RegistrationMailboxLease === 0 && afterProof.counts.AdapterFactoryCostEvent === 0, 'ELK_PROOF_SIDE_ROWS');
    need(JSON.stringify(afterProof.custody) === JSON.stringify(afterIntake.custody), 'ELK_PROOF_CUSTODY_CHANGED');
    const after = afterProof.credentials.find(x => x.id === credentialId);
    need(afterProof.credentials.length === 1 && after, 'ELK_PROOF_CREDENTIAL_COUNT');
    const strip = ({ status: _s, confirmedAt: _c, lastAttemptAt: _l, updatedAt: _u, ...rest }) => JSON.stringify(rest);
    need(strip(after) === strip(intaken), 'ELK_PROOF_CREDENTIAL_LINEAGE_CHANGED');
    let proofVerdict;
    if (positive) {
      // The selected credential became confirmed ONLY through the public execution path.
      need(pa.status === 'TERMINAL' && pa.outcome === 'ACCOUNT_PROVEN' && pa.accountProven === true && proof.platformRuns[0].status === 'ACCOUNT_PROVEN', 'ELK_PROOF_NOT_ACCOUNT_PROVEN');
      const works = workChecks(proof, ['OBSERVE_CURRENT_STATE', 'CLEAN_LOGIN'], 'PROOF');
      const loginIntents = proof.mutations.filter(m => m.operation === 'LOGIN_SUBMIT');
      need(loginIntents.length === 1 && loginIntents[0].status === 'SETTLED' && loginIntents[0].reconciliationCode === 'CLEAN_LOGIN_COMPLETED'
        && loginIntents[0].siteId === base.siteId && !proof.mutations.some(m => OPEN.includes(m.status)), 'ELK_PROOF_LOGIN_INTENT');
      const settled = works.settlements.find(e => e.payload.workRef === works.perKind.CLEAN_LOGIN.workRef).payload.fact;
      need(settled.kind === 'CLEAN_LOGIN_COMPLETED' && settled.credentialRef === credentialId && settled.mutationIntentRef === loginIntents[0].id
        && /^account-proof:[a-f0-9]{64}$/.test(settled.accountProofRef) && settled.freshContextGeneration >= 2, 'ELK_PROOF_CLEAN_LOGIN_FACT');
      need(after.status === 'confirmed' && after.confirmedAt instanceof Date && after.confirmedAt >= intaken.createdAt
        && after.lastAttemptAt?.getTime() === after.confirmedAt.getTime() && after.writerId === 'platform-account-proof-intake'
        && after.runId === null && after.intentId === null && after.mutationIntentId === null, 'ELK_PROOF_CREDENTIAL_NOT_CONFIRMED');
      need(proof.platformAccounts.length === 1 && afterProof.platformAccounts.length === 1 && proof.platformAccounts[0].siteAccountCredentialId === credentialId
        && proof.platformAccounts[0].cleanLoginPassed === true && proof.platformAccounts[0].mutationIntentId === loginIntents[0].id
        && proof.platformAccounts[0].sourceLane === 'VNEXT', 'ELK_PROOF_PLATFORM_ACCOUNT');
      // The site saw exactly one business login, and the identity resource answered anonymous 401 then signed-in 200.
      need(JSON.stringify(proofFacts.fixture.loginPosts) === JSON.stringify([303]), 'ELK_PROOF_FIXTURE_ONE_LOGIN');
      need(JSON.stringify(proofFacts.fixture.proofResourceGets) === JSON.stringify([{ status: 401, sessionCookiePresented: false }, { status: 200, sessionCookiePresented: true }]), 'ELK_PROOF_RESOURCE_SEQUENCE');
      need(fxProof.users.length === 1 && fxProof.users[0].emailVerified === false, 'ELK_PROOF_FIXTURE_USER');
      proofVerdict = { ACCOUNT_PROOF: 'CONFIRMED_BY_FRESH_LOGIN_RESOURCE', EMAIL_VERIFIED: 'NOT_PROVEN_BY_LOGIN', credentialStatus: after.status,
        loginIntentStatus: loginIntents[0].status, loginReconciliationCode: loginIntents[0].reconciliationCode, accountProofRefShape: 'account-proof:<64 hex>',
        perKind: Object.fromEntries(Object.entries(works.perKind).map(([k, v]) => [k, { claims: v.claims, settledFact: v.settledFact }])) };
    } else {
      // Negative controls: the selected credential is NOT confirmed and nothing proves it.
      need(pa.status === 'TERMINAL' && pa.outcome !== 'ACCOUNT_PROVEN' && pa.accountProven === false && proof.platformRuns[0].status !== 'ACCOUNT_PROVEN', 'ELK_CONTROL_PROOF_ACCEPTED');
      need(after.status === 'submitted' && after.confirmedAt === null && afterProof.platformAccounts.length === 0, 'ELK_CONTROL_CREDENTIAL_CONFIRMED');
      need(!proof.mutations.some(m => m.operation === 'LOGIN_SUBMIT' && m.reconciliationCode === 'CLEAN_LOGIN_COMPLETED'), 'ELK_CONTROL_LOGIN_COMPLETED');
      need(proofKinds[0] === 'OBSERVE_CURRENT_STATE' && !proofKinds.some(k => ['REGISTER', 'PLACE', 'VERIFY_PUBLIC', 'VERIFY_EMAIL'].includes(k)), 'ELK_CONTROL_WORK_KINDS');
      if (c.variant === 'wrong-subject') {
        // The ONE business login was accepted by the site (303) and the session-gated resource answered 200 for it, but it
        // named another existing account: never the selected subject. No second business login.
        need(JSON.stringify(proofFacts.fixture.loginPosts) === JSON.stringify([303]), 'ELK_CONTROL_WRONG_SUBJECT_LOGINS');
        need(proofFacts.fixture.proofResourceGets.length >= 2 && JSON.stringify(proofFacts.fixture.proofResourceGets[0]) === JSON.stringify({ status: 401, sessionCookiePresented: false })
          && proofFacts.fixture.proofResourceGets[1].status === 200 && proofFacts.fixture.proofResourceGets[1].sessionCookiePresented === true, 'ELK_CONTROL_WRONG_SUBJECT_RESOURCE');
        need(proof.mutations.filter(m => m.operation === 'LOGIN_SUBMIT').length === 1, 'ELK_CONTROL_WRONG_SUBJECT_LOGIN_INTENTS');
      } else if (c.variant === 'foreign-account') {
        // The original account answers to another e-mail: the selected identity's ONE login is refused by the site; nothing
        // is retried as a second business login.
        need(proofFacts.fixture.loginPosts.length === 1 && proof.mutations.filter(m => m.operation === 'LOGIN_SUBMIT').length === 1, 'ELK_CONTROL_FOREIGN_ACCOUNT_LOGINS');
        need(!proofFacts.fixture.proofResourceGets.some(x => x.status === 200), 'ELK_CONTROL_FOREIGN_ACCOUNT_RESOURCE');
      } else {
        // public-resource: the anonymous baseline itself was refused, so not even a login was attempted.
        need(proofFacts.fixture.loginPosts.length === 0 && !proof.mutations.some(m => m.operation === 'LOGIN_SUBMIT'), 'ELK_CONTROL_PUBLIC_RESOURCE_LOGGED_IN');
        need(proofFacts.fixture.proofResourceGets.length >= 1 && proofFacts.fixture.proofResourceGets.every(x => x.status === 200), 'ELK_CONTROL_PUBLIC_RESOURCE_SEQUENCE');
      }
      // The unconfirmed account stays unusable for an ordinary placement (preview only; nothing is started).
      const still = await api('POST', `/projects/${apiReceipt.proofProjectId}/domain-batch/preview`, ordinaryInput, true, 201);
      need(still.admitted === false && still.plan?.rows?.[0]?.blockers?.some(b => b.startsWith('DOMAIN_BATCH_')), 'ELK_CONTROL_UNCONFIRMED_ACCOUNT_USABLE');
      controls.unconfirmedAfterControl = { admitted: still.admitted, blockers: still.plan.rows[0].blockers };
      proofVerdict = { ACCOUNT_PROOF: 'NOT_CONFIRMED', EMAIL_VERIFIED: 'NOT_PROVEN', credentialStatus: after.status };
    }
    summary.proofVerdict = proofVerdict; writeSummary();

    let placement = null;
    if (positive) {
      // ---- 3. Replay / repeated completion controls: no second confirmation, login attempt or placement.
      summary.stage = 'replay-controls';
      const frozen = { credential: JSON.stringify(after), proof: JSON.stringify(await snapProject(apiReceipt.proofProjectId)), fixture: JSON.stringify(fixtureView(fixtureOracle())) };
      const unchanged = async code => {
        const s = await snapProject(apiReceipt.proofProjectId), g = await snapGlobal();
        need(JSON.stringify(s) === frozen.proof && JSON.stringify(g.credentials.find(x => x.id === credentialId)) === frozen.credential
          && g.platformAccounts.length === 1 && JSON.stringify(fixtureView(fixtureOracle())) === frozen.fixture && !g.mutations.some(m => m.operation !== 'LOGIN_SUBMIT'), code);
      };
      const restart = await raw('POST', `/projects/${apiReceipt.proofProjectId}/start`, canary(accountRef));
      await sleep(2000); await unchanged('ELK_CONTROL_RESTART_CHANGED_PROOF');
      controls.restartProofProject = { status: restart.status, code: restart.message };
      // Transport redelivery of the settled CLEAN_LOGIN work through the real queue and the real worker.
      const { FULFILLMENT_WORK_QUEUE_JOB_NAME } = r.packagedRequire('@veriflow/shared');
      const { fulfillmentWorkJobId } = require('/app/apps/api/dist/src/common/queue.service.js');
      const loginWorkRef = proofVerdict.perKind.CLEAN_LOGIN && proof.events.find(e => e.eventType === 'FULFILLMENT_WORK_REQUESTED' && e.payload.work.kind === 'CLEAN_LOGIN').id;
      const fq = queues.find(q => q.name === 'placement-fulfillments'), jobId = fulfillmentWorkJobId(loginWorkRef);
      const existingJob = await fq.getJob(jobId);
      if (existingJob && ['completed', 'failed'].includes(await existingJob.getState())) await existingJob.remove();
      const seen = observed.length;
      await fq.add(FULFILLMENT_WORK_QUEUE_JOB_NAME, { workRef: loginWorkRef }, { jobId, attempts: 1, removeOnComplete: true, removeOnFail: false });
      const redeliveryFence = Date.now() + 60_000;
      while (!observed.slice(seen).some(e => e.queue === 'placement-fulfillments' && e.jobId === jobId && ['completed', 'failed'].includes(e.event)) && Date.now() < redeliveryFence) await sleep(250);
      const outcome = observed.slice(seen).filter(e => e.queue === 'placement-fulfillments' && e.jobId === jobId).map(e => e.event);
      need(outcome.includes('active') && (outcome.includes('completed') || outcome.includes('failed')), 'ELK_CONTROL_REDELIVERY_NOT_PROCESSED');
      await sleep(1000); await unchanged('ELK_CONTROL_REDELIVERY_CHANGED_PROOF');
      controls.cleanLoginRedelivery = { queueEvents: outcome, durableDelta: 0, fixtureDelta: 0 };
      // A second proof of the now confirmed account (another project) acquires no proof authority.
      const again = await api('POST', '/projects', { number: `elk-${c.namespace}-proof-again`, targetUrl: `${c.targetHref}-again`, requiredLinks: 1, maxBudgetUsd: 0.26,
        placementPolicy: 'allow_placement_only', placementWorkflow: 'direct', targetLinks: [{ url: `${c.targetHref}-again`, anchor: c.anchorText, linkFormat: c.linkFormat }] }, true, 201);
      const secondProof = await raw('POST', `/projects/${again.id}/start`, { canary: { ...canary(accountRef).canary, targetLinkId: again.targetLinks[0].id } });
      const againSnap = await snapProject(again.id);
      need(secondProof.status === 400 && /^CANARY_DOMAIN_NOT_ADMITTED:LOGIN_PROOF_ACCOUNT_[A-Z_]+$/.test(secondProof.message || '') && againSnap.conveyors === 0 && againSnap.projectRuns.length === 0, 'ELK_CONTROL_SECOND_PROOF');
      await unchanged('ELK_CONTROL_SECOND_PROOF_CHANGED_PROOF');
      controls.secondProofOfConfirmedAccount = { status: secondProof.status, code: secondProof.message };
      summary.controls = controls; writeSummary();

      // ---- 4. A SEPARATE normal placement project consumes the confirmed account (existing-account route, no registration).
      summary.stage = 'placement';
      const project = await api('POST', '/projects', { number: `elk-${c.namespace}-placement`, targetUrl: c.targetHref, requiredLinks: 1, maxBudgetUsd: 0.26,
        placementPolicy: 'allow_placement_only', placementWorkflow: 'direct', targetLinks: [{ url: c.targetHref, anchor: c.anchorText, linkFormat: c.linkFormat }] }, true, 201);
      need(project.targetLinks?.length === 1 && project.targetLinks[0].url === c.targetHref && project.targetLinks[0].anchor === c.anchorText
        && project.targetLinks[0].linkFormat === c.linkFormat, 'ELK_PLACEMENT_PROJECT_TARGET');
      const target = project.targetLinks[0];
      const input = { entries: [{ domain: c.fixtureHostname, targetLinkId: target.id }], researchBudgetUsd: 0, executionBudgetUsd: 0.26, maxCaptchaSolves: 0 };
      const preview = await api('POST', `/projects/${project.id}/domain-batch/preview`, input, true, 201);
      const row = preview.plan?.rows?.[0];
      summary.placementPreview = { admitted: preview.admitted, runtimeReady: preview.runtimeReady, rows: preview.plan?.rows?.length,
        row: row ? { route: row.route, account: row.account, blockers: row.blockers, accountRefMatches: row.accountRef === accountRef } : null }; writeSummary();
      need(preview.admitted === true && preview.runtimeReady === true && preview.plan.rows.length === 1, 'ELK_PLACEMENT_PREVIEW_ADMITTED');
      need(row.route === 'PREPARED' && row.routeRef === base.adapterVersionId && row.account === 'existing' && row.accountRef === accountRef
        && row.siteId === base.siteId && row.targetLinkId === target.id && row.anchor === c.anchorText && row.blockers.length === 0, 'ELK_PLACEMENT_PREVIEW_ROW');
      const fxBeforePlacement = fixtureOracle();
      const placementStartedAt = Date.now();
      const start = await api('POST', `/projects/${project.id}/domain-batch/start`, { input, previewHash: preview.plan.previewHash }, true, 201);
      need(start.replayed !== true && typeof start.run?.id === 'string', 'ELK_PLACEMENT_START');
      const ps = await waitTerminal(project.id, 'placement');
      need(ps.attempts.length === 1 && ps.projectRuns.length === 1 && ps.projectRuns[0].id === start.run.id, 'ELK_PLACEMENT_ROWS');
      const at = ps.attempts[0], pp = at.conveyor.policy || {}, evidence = at.placementEvidence;
      need(at.status === 'TERMINAL' && at.outcome === 'VERIFIED_PUBLIC' && at.verifiedPublic === true && at.accountProven === true
        && at.registrationSubmits === 0 && at.placementWrites === 1 && at.route === 'KNOWN' && at.adapterVersionId === base.adapterVersionId
        && at.conveyor.targetLinkId === target.id, 'ELK_PLACEMENT_NOT_VERIFIED_PUBLIC');
      // Separate permissions: the placement conveyor is an ordinary FULL_FLOW authority, never ACCOUNT_PROOF; its account is the
      // confirmed one and it has no registration ceiling. The proof conveyor's policy above never carried placement.
      need(pp.executionScope !== 'ACCOUNT_PROOF' && pp.maxRegistrationSubmissions === 0 && pp.existingAccountsByDomain?.[c.fixtureHostname]?.credentialId === credentialId
        && Object.keys(pp.existingAccountsByDomain).length === 1, 'ELK_PLACEMENT_POLICY');
      const works = workChecks(ps, ['OBSERVE_CURRENT_STATE', 'CLEAN_LOGIN', 'PLACE', 'VERIFY_PUBLIC'], 'PLACEMENT');
      const ops = ps.mutations.map(m => m.operation).sort();
      need(JSON.stringify(ops) === JSON.stringify(['LOGIN_SUBMIT', 'PLACEMENT_WRITE']) && !ps.mutations.some(m => OPEN.includes(m.status)), 'ELK_PLACEMENT_MUTATIONS');
      need(evidence?.runId === at.platformRunId && evidence.verificationSource === 'vnext_anonymous_browser' && evidence.verificationStatus === 'verified'
        && evidence.matchedAssertions?.targetUrl === c.targetHref && evidence.matchedAssertions?.anchor === c.anchorText, 'ELK_PLACEMENT_PUBLIC_EVIDENCE');
      need(ps.projections.length === 1 && ps.projections[0].status === 'PERSISTED' && ps.projections[0].entityId === target.id
        && ps.projections[0].mutationIntentId === ps.mutations.find(m => m.operation === 'PLACEMENT_WRITE').id
        && ps.projections[0].candidatePublicUrl === evidence.publicUrl, 'ELK_PLACEMENT_PROJECTION');
      const verification = works.settlements.find(e => e.payload.fact.kind === 'PUBLIC_VERIFICATION_COMPLETED')?.payload.fact.verificationEvidence;
      need(verification?.targetUrl === c.targetHref && verification.publicUrl === evidence.publicUrl && verification.input.context.mode === 'ANONYMOUS'
        && verification.input.context.authStateLoaded === false && verification.input.context.initialCookieCount === 0, 'ELK_PLACEMENT_VERIFICATION_ANONYMOUS');
      const g = await snapGlobal();
      const credentialAfter = g.credentials.find(x => x.id === credentialId);
      // The ordinary login of the already confirmed account records only its attempt time: the confirmation, the intake
      // mapping and the lineage the proof kept stay exactly as they were (names of any changed fields are recorded).
      summary.placementCredentialChangedFields = Object.keys(credentialAfter || {}).filter(k => JSON.stringify(credentialAfter[k]) !== JSON.stringify(after[k])); writeSummary();
      need(g.credentials.length === 1 && JSON.stringify({ ...credentialAfter, lastAttemptAt: null, updatedAt: null }) === JSON.stringify({ ...after, lastAttemptAt: null, updatedAt: null }), 'ELK_PLACEMENT_CREDENTIAL_CHANGED');
      need(!g.mutations.some(m => m.operation === 'REGISTRATION_SUBMIT' || m.operation === 'EMAIL_VERIFICATION_SUBMIT') && g.counts.AdapterFactoryCostEvent === 0
        && g.counts.CaptchaAttempt === 0 && g.counts.Placement === 0, 'ELK_PLACEMENT_SIDE_ROWS');
      const fx = fixtureOracle();
      const during = fx.responses.filter(x => x.at > Math.max(...fxBeforePlacement.responses.map(y => y.at)));
      need(fx.users.length === 1 && fx.posts.register === 1 && fx.posts.login === 2 && fx.posts.profile === 1 && fx.rejectedPosts === 0
        && JSON.stringify(during.map(x => `${x.operation}:${x.status}`)) === JSON.stringify(['login:303', 'profile:303']), 'ELK_PLACEMENT_FIXTURE_WRITES');
      need(fx.users[0].bio.includes(c.targetHref) && fx.users[0].bio.includes(c.anchorText) && fx.users[0].website === '', 'ELK_PLACEMENT_FIXTURE_BIO');
      const listed = await api('GET', '/placements');
      summary.placementApiProjection = Array.isArray(listed) ? listed.length : Array.isArray(listed?.items) ? listed.items.length : null;
      const publicUrl = new URL(evidence.publicUrl);
      need(publicUrl.origin === `https://${c.fixtureHostname}` && publicUrl.pathname === `/u/${fx.users[0].username}` && !publicUrl.search && !publicUrl.hash, 'ELK_PLACEMENT_PUBLIC_URL_SHAPE');
      placement = { projectId: project.id, projectRunId: start.run.id, input, previewHash: preview.plan.previewHash, publicUrl: evidence.publicUrl,
        attempt: { status: at.status, outcome: at.outcome, accountProven: at.accountProven, registrationSubmits: at.registrationSubmits, placementWrites: at.placementWrites },
        workKinds: Object.keys(works.perKind), perKind: Object.fromEntries(Object.entries(works.perKind).map(([k, v]) => [k, { claims: v.claims, settledFact: v.settledFact }])),
        mutations: ps.mutations.map(m => ({ operation: m.operation, status: m.status, reconciliationCode: m.reconciliationCode })),
        evidence: { verificationSource: evidence.verificationSource, verificationStatus: evidence.verificationStatus, matchedTargetUrl: evidence.matchedAssertions.targetUrl,
          matchedAnchor: evidence.matchedAssertions.anchor, publicLinkClass: evidence.publicLinkClass },
        fixture: { register: fx.posts.register, login: fx.posts.login, profile: fx.posts.profile, duringPlacement: during.map(x => `${x.operation}:${x.status}`) },
        elapsedSeconds: Math.round((Date.now() - placementStartedAt) / 1000) };
      r.writeReceipt('/evidence/placement-public-target.json', { namespace: c.namespace, publicUrl: evidence.publicUrl, targetHref: c.targetHref, anchorText: c.anchorText });
      // The fixture's PUBLIC Caddy root certificate for the independent checker (uid 1001 cannot read the Caddy volume).
      r.fs.writeFileSync('/evidence/public-browser/fixture-caddy-root.crt', r.readBounded('/caddy/caddy/pki/authorities/local/root.crt', 16384), { flag: 'wx', mode: 0o644 });
    }
    need(quiet(await queueCounts()), 'ELK_POST_QUEUES_NOT_QUIET');
    const result = { event: 'elk-existing-account-journey', namespace: c.namespace, variant: c.variant, sourceCommit: c.sourceCommit, harnessCommit: c.harnessCommit,
      images: c.images, proofProjectId: apiReceipt.proofProjectId, credentialId, accountRef, proof: proofFacts, proofVerdict, controls, placement,
      proofElapsedSeconds: Math.round((Date.now() - proofStartedAt) / 1000), seams: base.seams.concat([
        'proof-authority.cjs: synthetic source episode + custody (operator-delivered authority file, pinned by sha256 in API config; API recreated to load it)',
        'proof-authority.cjs: the original account created on the fixture through its own HTTPS /register before any product run',
        'fixture /synthetic/authenticated-subject: SYNTHETIC FIXTURE ONLY identity resource (session-derived subject)',
        ...(positive ? ['driver re-enqueues the settled proof CLEAN_LOGIN work once on the real queue (redelivery control)'] : [])]),
      noRealProviderOrExternalSite: true };
    r.writeReceipt('/evidence/journey-result.json', result);
    summary.stage = 'journey-verified'; writeSummary();
    console.log(JSON.stringify({ event: result.event, variant: c.variant, proof: proofVerdict.ACCOUNT_PROOF, placement: placement?.attempt?.outcome ?? null }));
  }

  // =====================================================================================================================
  async function finish() {
    need(!r.fs.existsSync('/evidence/result.json'), 'ELK_DRIVER_EVIDENCE_NOT_FRESH');
    const journeyResult = JSON.parse(r.readBounded('/evidence/journey-result.json', 1024 * 1024));
    need(journeyResult.event === 'elk-existing-account-journey' && journeyResult.namespace === c.namespace, 'ELK_FINISH_JOURNEY_RECEIPT');
    let publicBrowser = null, placementReplay = null;
    if (positive) {
      const target = JSON.parse(r.readBounded('/evidence/placement-public-target.json', 64 * 1024));
      const browser = JSON.parse(r.readBounded('/evidence/public-browser/public-browser-check.json', 1024 * 1024));
      // The independent anonymous browser: its own fresh context and NSS trust; the exact target href exactly once, and
      // that one anchor's text is exactly the requested anchor (and no other anchor carries the text).
      need(browser.event === 'elk-public-browser-check' && browser.namespace === c.namespace && browser.url === target.publicUrl && browser.status === 200
        && browser.finalUrl === target.publicUrl && browser.initialCookies === 0 && browser.tlsTrust === 'nss:fixture-caddy-root-only'
        && browser.sandbox === true && browser.uid === 1001 && browser.capabilities?.CapEff === '0000000000000000'
        && browser.trustedCaSha256 === r.fileHash('/caddy/caddy/pki/authorities/local/root.crt'), 'ELK_PUBLIC_BROWSER_CONTEXT');
      const exact = browser.anchors.filter(a => a.href === c.targetHref);
      need(exact.length === 1 && exact[0].text === c.anchorText && browser.anchors.filter(a => a.text === c.anchorText).length === 1, 'ELK_PUBLIC_BROWSER_EXACT_HREF_AND_ANCHOR');
      publicBrowser = { status: browser.status, exactHrefCount: exact.length, anchorText: exact[0].text, anchors: browser.anchors.length, browserVersion: browser.browserVersion };
      // A replayed domain-batch start (same input and preview hash) is the same run and causes nothing new.
      const p = journeyResult.placement;
      const before = JSON.stringify(await snapProject(p.projectId)), fxBefore = JSON.stringify(fixtureView(fixtureOracle()));
      const replay = await api('POST', `/projects/${p.projectId}/domain-batch/start`, { input: p.input, previewHash: p.previewHash }, true, 201);
      await sleep(3000);
      const fence = Date.now() + 15_000; while (!quiet(await queueCounts()) && Date.now() < fence) await sleep(250);
      need(replay.replayed === true && replay.run?.id === p.projectRunId, 'ELK_CONTROL_PLACEMENT_REPLAY_RESPONSE');
      need(JSON.stringify(await snapProject(p.projectId)) === before && JSON.stringify(fixtureView(fixtureOracle())) === fxBefore, 'ELK_CONTROL_PLACEMENT_REPLAY_CHANGED');
      placementReplay = { replayed: replay.replayed, sameRun: true, durableDelta: 0, fixtureDelta: 0 };
    }
    // ---- Final totals across both projects: one original-account registration (setup only, before any product run),
    // product registrations 0, placements exactly 1 (normal) / 0 (controls).
    const g = await snapGlobal(), fx = fixtureOracle(), mo = mailOracle();
    const ops = g.mutations.map(m => m.operation);
    need(g.credentials.length === 1 && ops.filter(o => o === 'REGISTRATION_SUBMIT').length === 0 && ops.filter(o => o === 'EMAIL_VERIFICATION_SUBMIT').length === 0
      && ops.filter(o => o === 'PLACEMENT_WRITE').length === (positive ? 1 : 0) && g.counts.PlacementAttempt === (positive ? 1 : 0)
      && fx.posts.register === c.existingAccount.fixtureSetupAccounts && fx.posts.profile === (positive ? 1 : 0) && fx.rejectedPosts === 0
      && mo.smtp.connections === 0 && mo.imap.connections === 0, 'ELK_FINAL_TOTALS');
    need(quiet(await queueCounts()), 'ELK_FINAL_QUEUES_NOT_QUIET');
    const final = { productRegistrationSubmits: 0, placementWrites: ops.filter(o => o === 'PLACEMENT_WRITE').length, loginSubmits: ops.filter(o => o === 'LOGIN_SUBMIT').length,
      fixture: { register: fx.posts.register, login: fx.posts.login, profile: fx.posts.profile, users: fx.users.length }, mail: { smtp: mo.smtp.connections, imap: mo.imap.connections },
      credentialStatus: g.credentials[0].status, platformAccounts: g.platformAccounts.length };
    const result = { event: 'elk-existing-account-result', namespace: c.namespace, variant: c.variant, sourceCommit: c.sourceCommit, harnessCommit: c.harnessCommit, images: c.images,
      ACCOUNT_PROOF: journeyResult.proofVerdict.ACCOUNT_PROOF, EMAIL_VERIFIED: journeyResult.proofVerdict.EMAIL_VERIFIED,
      VERIFIED_PUBLIC: positive ? journeyResult.placement.attempt.outcome === 'VERIFIED_PUBLIC' && publicBrowser !== null : false,
      proof: journeyResult.proof, controls: journeyResult.controls, placement: journeyResult.placement, publicBrowser, placementReplay, final,
      workerProofSha256: r.fileHash('/app/artifacts/elk-worker-proof.json'), seams: journeyResult.seams, noRealProviderOrExternalSite: true };
    r.writeReceipt('/evidence/result.json', result);
    summary.stage = 'verified'; writeSummary();
    console.log(JSON.stringify({ event: result.event, variant: c.variant, ACCOUNT_PROOF: result.ACCOUNT_PROOF, VERIFIED_PUBLIC: result.VERIFIED_PUBLIC }));
  }
}
main().catch(r.fail);
