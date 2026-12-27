import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { presentTrackedFiles, scanContent } from './secret-scan.mjs';

test('secret scan detects private keys without printing their value', () => {
  const privateKey = ['-----BEGIN ', 'PRIVATE KEY-----'].join('');
  assert.equal(scanContent('key.pem', privateKey)[0]?.kind, 'private-key');
});

test('secret scan detects provider tokens', () => {
  const token = ['ghp_', 'A'.repeat(36)].join('');
  assert.equal(scanContent('config.ts', token)[0]?.kind, 'github-token');
});

test('secret scan detects hardcoded sensitive assignments', () => {
  const assignment = ['API_', 'KEY=', '"production-value-123456"'].join('');
  assert.equal(scanContent('config.env', assignment)[0]?.kind, 'hardcoded-sensitive-value');
});

test('secret scan permits explicit placeholders', () => {
  assert.deepEqual(scanContent('.env.example', 'API_KEY=<replace-me>\nPASSWORD=${PASSWORD}\n'), []);
});

test('secret scan recognizes prefixed environment secret names and JSON keys', () => {
  assert.equal(
    scanContent('.env', 'CAPMONSTER_API_KEY=production-api-key-123\n')[0]?.kind,
    'hardcoded-sensitive-value',
  );
  assert.equal(
    scanContent('config.json', '{\n  "worker_callback_token": "Production-Token-123"\n}\n')[0]?.kind,
    'hardcoded-sensitive-value',
  );
});

test('secret scan permits nested config sections with sensitive names', () => {
  assert.deepEqual(
    scanContent('config.json', '{\n  "password": {\n    "selector": "input[type=password]"\n  }\n}\n'),
    [],
  );
});

test('secret scan supports a reviewed line-level allow marker', () => {
  const assignment = ['API_', 'KEY=', '"fixture-value"'].join('');
  assert.deepEqual(
    scanContent('fixture.ts', `${assignment} // secret-scan: allow=non-production fixture\n`),
    [],
  );
});

test('review markers cannot suppress a private-key signature', () => {
  const privateKey = ['-----BEGIN ', 'PRIVATE KEY-----'].join('');
  assert.equal(
    scanContent('key.pem', `${privateKey} // secret-scan: allow=test fixture\n`)[0]?.kind,
    'private-key',
  );
});

test('tracked source inventory skips paths deleted in the current diff', () => {
  const root = mkdtempSync(join(tmpdir(), 'veriflow-secret-scan-'));
  writeFileSync(join(root, 'present.ts'), 'export const value = 1;\n');
  assert.deepEqual(presentTrackedFiles(['present.ts', 'deleted.ts'], root), ['present.ts']);
});
