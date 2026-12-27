// Actual transport-to-read-owner boundary. Fetch and state delivery are mocked.
import assert from 'node:assert/strict';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import loader from '../../../../tests/offline-hardening/support/load-typescript.cjs';
import baseline from '../../../../tests/offline-hardening/support/baseline-laboratory-query.cjs';
import { laboratoryPage, deepFreeze } from '../../../../tests/offline-hardening/support/laboratory-fixture.mjs';
const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');
const { parseLaboratoryResponse } = loader.loadTypescript(root, 'apps/web/components/platform/site-laboratory-response.ts');
async function refreshPair(second) {
  let state, error, current = laboratoryPage();
  const first = deepFreeze(current);
  const publish = value => { state = value; }, reportError = value => { error = value; };
  const owner = process.env.VERIFLOW_BASELINE_ROOT
    ? baseline.baselineLaboratoryQuery(process.env.VERIFLOW_BASELINE_ROOT, async () => current, publish, reportError)
    : loader.loadTypescript(root, 'apps/web/components/platform/site-laboratory-query.ts')
      .createLaboratoryQuery(async () => parseLaboratoryResponse(current), publish, reportError);
  owner.activate({ offset: 0, search: '', stateFilter: 'ALL' }); await owner.refresh();
  current = second; await owner.refresh(); return { state, error, first };
}
const malformed = [
  ['null root', () => null], ['array root', () => []], ['missing summary', p => { delete p.summary; return p; }],
  ['missing required counter', p => { delete p.summary.newCount; return p; }],
  ['null required counter', p => { p.summary.totalSites = null; return p; }],
  ['missing currentWork', p => { delete p.currentWork; return p; }],
  ['missing sites', p => { delete p.sites; return p; }], ['null row', p => { p.sites = [null]; return p; }],
  ['missing nested evidence', p => { delete p.sites[0].evidence; return p; }],
  ['string authority flag', p => { p.sites[0].adapter.approved = 'false'; return p; }],
  ['non-array concerns', p => { p.sites[0].readiness = { concerns: 'invalid' }; return p; }],
  ['missing pagination', p => { delete p.pagination; return p; }],
  ['invalid page offset', p => { p.pagination.offset = -1; return p; }],
];
for (const [name, change] of malformed) {
  test(`invalid refresh (${name}) retains the previous snapshot and reports a load error`, async () => {
    const { state, error, first } = await refreshPair(change(laboratoryPage()));
    assert.equal(state.data, first); assert.equal(state.loading, false);
    assert.match(error, /API вернул неполные или некорректные данные/); assert.equal(state.error, error);
  });
}
test('older response without additive facts/counters/provenance remains valid, unchanged and precise', { skip: Boolean(process.env.VERIFLOW_BASELINE_ROOT) }, () => {
  const page = deepFreeze(laboratoryPage()); assert.equal(parseLaboratoryResponse(page), page);
  assert.equal(page.summary.actualCostUsd, 1.23456789012345);
  assert.equal(page.sites[0].cost.estimatedRemainingUsd, 0.123456789012345);
  assert.equal(Object.hasOwn(page.summary, 'attentionSiteCount'), false);
});
test('partial additive facts and null versus zero optional counters are not normalized', { skip: Boolean(process.env.VERIFLOW_BASELINE_ROOT) }, () => {
  const page = laboratoryPage(); page.sites[0].readiness = { automationAllowed: false };
  page.summary.attentionSiteCount = 0; page.summary.approvedAdapterSiteCount = null;
  const frozen = deepFreeze(page); assert.equal(parseLaboratoryResponse(frozen), frozen);
  assert.equal(page.sites[0].readiness.automationAllowed, false);
  assert.equal(Object.hasOwn(page.sites[0].readiness, 'concerns'), false);
  assert.equal(page.summary.approvedAdapterSiteCount, null); assert.equal(page.summary.attentionSiteCount, 0);
});
test('partial page is retained as a partial page, not filled, reordered or deduplicated', { skip: Boolean(process.env.VERIFLOW_BASELINE_ROOT) }, () => {
  const page = laboratoryPage(); page.pagination.total = 75; page.pagination.offset = 50;
  page.sites.push({ ...page.sites[0], siteId: 'synthetic-2', domain: 'other.example' });
  page.additionalField = { retained: true };
  assert.equal(parseLaboratoryResponse(deepFreeze(page)), page);
  assert.deepEqual(page.sites.map(s => s.siteId), ['synthetic-1', 'synthetic-2']);
  assert.equal(page.pagination.total, 75); assert.equal(page.sites.length, 2);
});
