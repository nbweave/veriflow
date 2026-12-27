// Invoke production presentation functions with a JSX object-factory double.
// This checks text/props, not React rendering, hydration, CSS or browser events.
import assert from 'node:assert/strict';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import loader from '../../../../tests/offline-hardening/support/load-typescript.cjs';
const root = process.env.VERIFLOW_BASELINE_ROOT ?? resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');
const jsx = (type, props) => ({ type, props });
const components = loader.loadTypescript(root, 'apps/web/components/platform/SiteReadiness.tsx', { mocks: {
  'react/jsx-runtime': { jsx, jsxs: jsx, Fragment: 'fragment' },
  '../ui/badge': { Badge: 'badge' }, './site-laboratory-presenter': { blockerLabel: code => code ?? 'Нет' },
} });
function text(node) {
  if (node == null || typeof node === 'boolean') return '';
  if (Array.isArray(node)) return node.map(text).join('');
  if (typeof node === 'object') return text(node.props?.children);
  return String(node);
}
const details = readiness => text(components.SiteReadinessDetails({ readiness }));
const complete = { scope: 'SITE_FACTS_ONLY', siteStatus: 'candidate', automationAllowed: true, factoryStatus: null, needsAttention: false, concerns: [] };
test('empty additive object does not crash or claim the missing facts are known', () => {
  const output = details({}); assert.match(output, /Флаг автоматизации: не указан/);
  assert.match(output, /статус фабрики: не предоставлен/); assert.match(output, /Готовность неизвестна/);
  assert.doesNotMatch(output, /нет сигналов внимания/);
});
test('missing automation flag stays unknown, not disabled', () => {
  const facts = { ...complete }; delete facts.automationAllowed;
  const output = details(facts); assert.match(output, /Флаг автоматизации: не указан/); assert.doesNotMatch(output, /Флаг автоматизации: выключен/);
});
test('missing factory state differs from explicit null (known absence of a record)', () => {
  const facts = { ...complete }; delete facts.factoryStatus;
  assert.match(details(facts), /статус фабрики: не предоставлен/);
  assert.match(details(complete), /статус фабрики: нет записи/);
});
test('missing concerns and needsAttention do not imply an empty diagnostic result', () => {
  const facts = { ...complete }; delete facts.concerns; delete facts.needsAttention;
  const output = details(facts); assert.match(output, /Готовность неизвестна/); assert.doesNotMatch(output, /нет сигналов внимания/);
});
test('incomplete facts are marked in the table, not only inside the details', () => {
  const output = text(components.SiteReadinessSignals({ readiness: { automationAllowed: true }, hasHistory: true, historyAlreadyShown: false }));
  assert.match(output, /предоставлены не полностью/); assert.match(output, /Подтверждено ранее/);
});
test('complete explicit false/null/empty facts retain their meanings and do not grant execution', () => {
  const output = details(Object.freeze({ ...complete, automationAllowed: false }));
  assert.match(output, /Флаг автоматизации: выключен/); assert.match(output, /нет сигналов внимания/);
  assert.match(output, /Это не проверка допуска к запуску/); assert.match(output, /не разрешают новый запуск/);
});
test('missing entire metadata and missing versus null latest attempt remain distinct', () => {
  for (const readiness of [undefined, null]) assert.match(details(readiness), /Текущие сигналы не предоставлены API/);
  assert.match(details(undefined), /Последняя попытка не предоставлена API/);
  assert.match(text(components.SiteReadinessDetails({ latestAttempt: null })), /Записей попыток нет/);
});
test('selected-result evidence retains selected attempt/version/operator and exact UTC time', () => {
  const output = text(components.SiteEvidenceMetadata({ evidence: { verifiedAt: '2026-01-02T03:04:05Z', attemptId: 'historical-attempt', adapterVersionId: 'historical-version', operatorInterventions: 0 } }));
  assert.match(output, /2026-01-02T03:04:05.000Z/); assert.match(output, /Автономный результат выбранной попытки/);
  assert.match(output, /historical-attempt/); assert.match(output, /historical-version/); assert.match(output, /а не проверка площадки сейчас/);
});
