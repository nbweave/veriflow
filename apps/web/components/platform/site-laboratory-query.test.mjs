// Production read owner with deferred transport. No React/browser execution.
import assert from 'node:assert/strict';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import loader from '../../../../tests/offline-hardening/support/load-typescript.cjs';
import baseline from '../../../../tests/offline-hardening/support/baseline-laboratory-query.cjs';
import { laboratoryPage, deepFreeze } from '../../../../tests/offline-hardening/support/laboratory-fixture.mjs';
const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');
function harness() {
  const calls = [], states = [], errors = [];
  const fetchPage = path => new Promise((resolve, reject) => calls.push({ path, resolve, reject }));
  const create = process.env.VERIFLOW_BASELINE_ROOT
    ? (...args) => baseline.baselineLaboratoryQuery(process.env.VERIFLOW_BASELINE_ROOT, ...args)
    : loader.loadTypescript(root, 'apps/web/components/platform/site-laboratory-query.ts').createLaboratoryQuery;
  const owner = create(fetchPage, state => states.push(state), error => errors.push(error));
  return { owner, calls, states, errors, get state() { return states.at(-1); } };
}
const query = (search = '', offset = 0, stateFilter = 'ALL') => ({ search, offset, stateFilter });
const page = label => deepFreeze(laboratoryPage(label));
test('later response wins when two legitimate reads complete in reverse order', async () => {
  const h = harness(); h.owner.activate(query('old'));
  const old = h.owner.refresh(); h.owner.activate(query('new'));
  const next = h.owner.refresh(), newest = page('new');
  h.calls[1].resolve(newest); await next; h.calls[0].resolve(page('old')); await old;
  assert.equal(h.state.data, newest); assert.equal(h.state.loading, false); assert.equal(h.state.error, null);
});
test('changing filter revokes reads before the new debounce starts its request', async () => {
  const h = harness(); h.owner.activate(query('old')); const old = h.owner.refresh();
  h.owner.activate(query('new')); h.calls[0].resolve(page('old')); await old;
  assert.equal(h.state.data, null); assert.equal(h.state.loading, true);
  const next = h.owner.refresh(); h.calls[1].resolve(page('new')); await next;
  assert.equal(h.state.data.label, 'new');
});
test('old rejection cannot replace the latest successful response or show its error', async () => {
  const h = harness(); h.owner.activate(query()); const old = h.owner.refresh(), next = h.owner.refresh();
  const latest = page('latest'); h.calls[1].resolve(latest); await next;
  h.calls[0].reject(new Error('obsolete failure')); await old;
  assert.equal(h.state.data, latest); assert.equal(h.state.error, null); assert.equal(h.errors.at(-1), null);
});
test('old finally cannot clear loading for an outstanding newer request', async () => {
  const h = harness(); h.owner.activate(query()); const old = h.owner.refresh(), next = h.owner.refresh();
  h.calls[0].resolve(page('old')); await old; assert.equal(h.state.loading, true);
  h.calls[1].resolve(page('new')); await next; assert.equal(h.state.loading, false);
});
test('refresh captured before an awaited action uses the current committed filter/page', async () => {
  const h = harness(); h.owner.activate(query('old', 50)); const capturedRefresh = h.owner.refresh;
  h.owner.activate(query('new', 0, 'ATTENTION')); const pending = capturedRefresh();
  assert.equal(h.calls[0].path, '/site-laboratory?limit=50&offset=0&search=new&state=ATTENTION');
  h.calls[0].resolve(page('new')); await pending;
});
test('unmount revokes success, error and loading notifications from outstanding reads', async () => {
  for (const failure of [false, true]) {
    const h = harness(), deactivate = h.owner.activate(query()); const pending = h.owner.refresh();
    deactivate(); const publications = h.states.length, errors = h.errors.length;
    if (failure) h.calls[0].reject(new Error('unmounted')); else h.calls[0].resolve(page('late'));
    await pending; assert.equal(h.states.length, publications); assert.equal(h.errors.length, errors);
  }
});
test('stale cleanup cannot deactivate a later activation (including effect reactivation)', async () => {
  const h = harness(), firstCleanup = h.owner.activate(query('first'));
  firstCleanup(); h.owner.activate(query('second')); firstCleanup();
  const pending = h.owner.refresh(); assert.equal(h.calls[0].path, '/site-laboratory?limit=50&offset=0&search=second');
  h.calls[0].resolve(page('second')); await pending; assert.equal(h.state.data.label, 'second');
});
test('a current refresh keeps last good data and exposes failure without fabricating an empty page', async () => {
  const h = harness(); h.owner.activate(query()); const initial = h.owner.refresh(), good = page('good');
  h.calls[0].resolve(good); await initial; const refresh = h.owner.refresh();
  assert.equal(h.state.data, good); assert.equal(h.state.loading, true);
  h.calls[1].reject(new Error('current failure')); await refresh;
  assert.equal(h.state.data, good); assert.equal(h.state.loading, false); assert.equal(h.state.error, 'current failure');
  assert.equal(h.errors.at(-1), 'current failure');
});
test('successful empty/zero data is not treated as missing, and data identity is preserved', async () => {
  const h = harness(); h.owner.activate(query()); const pending = h.owner.refresh();
  const data = laboratoryPage('empty'); data.sites = []; data.summary.totalSites = 0; data.summary.newCount = 0; data.pagination.total = 0; deepFreeze(data);
  h.calls[0].resolve(data); await pending; assert.equal(h.state.data, data);
});
test('query encoding, trimming, state omission and offset remain compatible', async () => {
  for (const [input, path] of [[query('  a&b.example  ', 50), '/site-laboratory?limit=50&offset=50&search=a%26b.example'],
    [query('   ', 0, 'BLOCKED'), '/site-laboratory?limit=50&offset=0&state=BLOCKED']]) {
    const h = harness(); h.owner.activate(input); const pending = h.owner.refresh();
    assert.equal(h.calls[0].path, path); h.calls[0].resolve(page('valid')); await pending;
  }
});
test('non-Error rejection preserves the established user-facing fallback', async () => {
  const h = harness(); h.owner.activate(query()); const pending = h.owner.refresh();
  h.calls[0].reject('synthetic non-error'); await pending;
  assert.equal(h.state.error, 'Не удалось загрузить площадки');
});
