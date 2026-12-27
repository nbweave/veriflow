// Production mock route + production read-model consumer. No React/browser/API server.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
const require = createRequire(import.meta.url);
const { loadTypescript } = require('../../../tests/offline-hardening/support/load-typescript.cjs');
const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const sourceRoot = process.env.VERIFLOW_BASELINE_ROOT || root;
const { mockApiFetch } = loadTypescript(sourceRoot, 'apps/web/lib/mock-api.ts');
const { parseLaboratoryResponse } = loadTypescript(root, 'apps/web/components/platform/site-laboratory-response.ts');
const get = (query = '') => mockApiFetch(`/site-laboratory${query}`);
const plain = value => JSON.parse(JSON.stringify(value));

test('actual mock route satisfies actual dashboard read contract', async () => {
  const result = await get();
  assert.equal(parseLaboratoryResponse(result), result);
  for (const row of result.sites) {
    assert.ok(Array.isArray(row.readiness.concerns));
    assert.equal(typeof row.readiness.siteStatus, 'string');
    assert.equal(row.readiness.factoryStatus, null);
    assert.equal(row.account.route, null);
    assert.equal(row.account.state, 'MISSING');
  }
});
test('automation-disabled fixture has the stored-fact warning, never eligibility', async () => {
  const result = await get();
  const site = result.sites.find(row => row.siteId === 'site-2');
  assert.equal(site.state, 'BLOCKED');
  assert.equal(site.readiness.needsAttention, true);
  assert.deepEqual(plain(site.readiness.concerns), ['AUTOMATION_DISABLED']);
  assert.equal(result.summary.attentionSiteCount, 1);
  assert.equal(result.summary.newCount, 2);
  assert.equal(result.summary.needsAttentionCount, 1);
  assert.equal(result.summary.historicallyVerifiedSiteCount, 0);
  assert.equal(result.summary.approvedAdapterSiteCount, 0);
  assert.equal('executionEligible' in site, false);
});
test('search is trimmed, case-insensitive, and count refers to filtered rows', async () => {
  const result = await get('?search=%20MANUAL-REVIEW%20');
  assert.deepEqual(plain(result.sites.map(row => row.siteId)), ['site-2']);
  assert.equal(result.pagination.total, 1);
  assert.equal(result.summary.totalSites, 3); // summary is catalog-wide
});
for (const [state, ids] of [['ATTENTION', ['site-2']], ['NEW', ['site-1', 'site-harness-1']], ['VERIFIED_PUBLIC', []]]) {
  test(`state filter ${state} uses the synthetic laboratory facts`, async () => {
    const result = await get(`?state=${state}`);
    assert.deepEqual(plain(result.sites.map(row => row.siteId)), ids);
    assert.equal(result.pagination.total, ids.length);
  });
}
test('paging uses filtered total and requested window, including an empty later page', async () => {
  const result = await get('?state=NEW&limit=1&offset=1');
  assert.deepEqual(plain(result.pagination), { total: 2, limit: 1, offset: 1 });
  assert.deepEqual(plain(result.sites.map(row => row.siteId)), ['site-harness-1']);
  const empty = await get('?limit=1&offset=3');
  assert.equal(empty.sites.length, 0);
  assert.equal(empty.pagination.total, 3);
});
test('missing search match is a real empty filtered page, not missing data', async () => {
  const result = await get('?search=absent-synthetic-label');
  assert.equal(result.sites.length, 0);
  assert.equal(result.pagination.total, 0);
  assert.equal(result.summary.totalSites, 3);
});
test('mutating one returned mock view cannot corrupt subsequent views', async () => {
  const first = await get();
  first.sites[0].domain = 'changed.invalid';
  first.sites[0].readiness.concerns = ['MUTATED'];
  const second = await get();
  assert.notEqual(second.sites[0].domain, 'changed.invalid');
  assert.deepEqual(plain(second.sites[0].readiness.concerns), []);
});
test('unrelated mock route and explicit GET behavior are unchanged', async () => {
  const a = await get();
  const b = await mockApiFetch('/site-laboratory', { method: 'get' });
  assert.deepEqual(plain(a), plain(b));
  assert.deepEqual(plain(await mockApiFetch('/not-implemented-visual-route')), []);
  assert.deepEqual(plain(await mockApiFetch('/not-implemented-visual-route', { method: 'POST' })), { ok: true });
});

test('omitted paging matches the real service default, not the UI request size', async () => {
  assert.deepEqual(plain((await get()).pagination), { total: 3, limit: 100, offset: 0 });
});
for (const [name, query, code] of [
  ['zero limit', 'limit=0', 'LIMIT'], ['oversized limit', 'limit=101', 'LIMIT'],
  ['fractional limit', 'limit=1.5', 'LIMIT'], ['non-numeric limit', 'limit=none', 'LIMIT'],
  ['negative offset', 'offset=-1', 'OFFSET'], ['unsafe offset', 'offset=9007199254740992', 'OFFSET'],
  ['fractional offset', 'offset=0.5', 'OFFSET'], ['non-numeric offset', 'offset=none', 'OFFSET'],
  ['empty search', 'search=', 'SEARCH'], ['blank search', 'search=%20', 'SEARCH'],
  ['oversized search', `search=${'a'.repeat(254)}`, 'SEARCH'],
  ['unknown state', 'state=UNKNOWN', 'STATE'], ['empty state', 'state=', 'STATE'],
  ['ALL is a client-only omission', 'state=ALL', 'STATE'],
]) {
  test(`invalid read query (${name}) reports the real service code`, async () => {
    await assert.rejects(get(`?${query}`), { message: `SITE_LABORATORY_${code}_INVALID` });
  });
}
test('inclusive query boundaries remain accepted', async () => {
  assert.equal((await get('?limit=100&offset=0')).pagination.limit, 100);
  assert.equal((await get('?limit=1&offset=9007199254740991')).pagination.offset, Number.MAX_SAFE_INTEGER);
  assert.equal((await get(`?search=${'a'.repeat(253)}`)).sites.length, 0);
});
