import assert from 'node:assert/strict';
import test from 'node:test';

import { classifyAudit, inspectText } from './quality-gate.mjs';

test('file inspection rejects trailing whitespace and conflict markers', () => {
  const issues = inspectText('example.ts', 'const value = 1; \n<<<<<<< branch\n');
  assert.deepEqual(
    issues.map(({ kind }) => kind),
    ['trailing-whitespace', 'merge-conflict-marker'],
  );
});

test('file inspection permits the Markdown two-space hard break only', () => {
  assert.deepEqual(inspectText('example.md', 'line  \nnext'), []);
  assert.equal(inspectText('example.md', 'line   \n')[0]?.kind, 'trailing-whitespace');
});

test('file inspection validates JSON syntax', () => {
  assert.equal(inspectText('invalid.json', '{')[0]?.kind, 'invalid-json');
  assert.deepEqual(inspectText('valid.json', '{"ok":true}\n'), []);
});

test('audit classifier blocks reported high severity vulnerabilities', () => {
  const report = JSON.stringify({ metadata: { vulnerabilities: { high: 1, critical: 0 } } });
  assert.equal(classifyAudit(report, 1).blocking, true);
});

test('audit classifier warns but does not block only for a recognized registry outage', () => {
  const result = classifyAudit('ERR_PNPM_META_FETCH_FAIL: getaddrinfo ENOTFOUND registry.npmjs.org', 1);
  assert.equal(result.blocking, false);
  assert.equal(result.warning, true);
});

test('audit classifier blocks unknown command failures', () => {
  assert.equal(classifyAudit('unexpected audit failure', 1).blocking, true);
});
