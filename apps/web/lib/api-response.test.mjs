// Real API client functions; fetch, cookies, storage and navigation are mocked.
// Run with Node and an already installed TypeScript compiler, not a browser.
import assert from 'node:assert/strict';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import loader from '../../../tests/offline-hardening/support/load-typescript.cjs';

const root = process.env.VERIFLOW_TEST_SOURCE_ROOT
  ?? resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
function client({ payload = { ok: true }, status = 200, pathname = '/sites', cookie = '',
  jsonError, mockFlag, mockModule } = {}) {
  const calls = [];
  const response = { ok: status >= 200 && status < 300, status,
    json: async () => { calls.push(['json']); if (jsonError) throw jsonError; return payload; } };
  const api = loader.loadTypescript(root, 'apps/web/lib/api.ts', {
    globals: {
      process: { env: { NODE_ENV: "test", NEXT_PUBLIC_VERIFLOW_MOCK_API: mockFlag } },
      document: { cookie },
      window: {
        localStorage: {
          getItem: key => { calls.push(['getItem', key]); return null; },
          removeItem: key => calls.push(['removeItem', key]),
          setItem: (key, value) => calls.push(['setItem', key, value]),
        },
        location: { pathname, assign: path => calls.push(['assign', path]) },
      },
      fetch: async (url, options) => { calls.push(['fetch', url, options]); return response; },
    },
    mocks: mockModule ? { './mock-api': mockModule } : {},
  });
  return { api, calls };
}
const operations = [
  ['apiFetch', api => api.apiFetch('/synthetic')],
  ['apiUpload', api => api.apiUpload('/synthetic', new FormData())],
];
for (const [name, request] of operations) {
  test(`${name}: null error body retains HTTP fallback and 401 cleanup`, async () => {
    const { api, calls } = client({ status: 401, payload: null });
    await assert.rejects(request(api), { name: 'Error', message: 'Запрос завершился ошибкой 401' });
    assert.deepEqual(calls.filter(c => c[0] !== 'fetch'), [
      ['json'], ['removeItem', 'veriflow_token'], ['assign', '/login'],
    ]);
  });
  test(`${name}: null non-auth error retains status without a redirect`, async () => {
    const { api, calls } = client({ status: 503, payload: null });
    await assert.rejects(request(api), { name: 'Error', message: 'Запрос завершился ошибкой 503' });
    assert.deepEqual(calls.filter(c => c[0] !== 'fetch'), [['json']]);
  });
  test(`${name}: existing structured error formatting and issue order are preserved`, async () => {
    const cases = [
      [{ message: 'denied' }, 'denied'],
      [{ message: ['first', 'second'] }, 'first, second'],
      [{ message: { message: 'nested', issues: ['a', 'b'] } }, 'nested: a: b'],
      [{ message: ['first', 'second'], issues: ['outer', 'last'] }, 'first, second: outer: last'],
      [{ message: { message: 'nested' } }, 'nested'],
      [{ issues: ['one', 'two'] }, 'one: two'],
      [{ message: '', issues: [] }, 'Запрос завершился ошибкой 400'],
      [{ message: { issues: [] } }, 'Запрос завершился ошибкой 400'],
      [{}, 'Запрос завершился ошибкой 400'],
    ];
    for (const [payload, message] of cases) {
      const { api, calls } = client({ status: 400, payload });
      await assert.rejects(request(api), { name: 'Error', message });
      assert.deepEqual(calls.filter(c => c[0] !== 'fetch'), [['json']]);
    }
  });
  test(`${name}: invalid JSON still uses the HTTP fallback`, async () => {
    const { api } = client({ status: 502, jsonError: new SyntaxError('synthetic invalid JSON') });
    await assert.rejects(request(api), { name: 'Error', message: 'Запрос завершился ошибкой 502' });
  });
  test(`${name}: login-page 401 clears storage without a redirect loop`, async () => {
    const { api, calls } = client({ status: 401, payload: { message: 'expired' }, pathname: '/login' });
    await assert.rejects(request(api), { name: 'Error', message: 'expired' });
    assert.deepEqual(calls.filter(c => c[0] !== 'fetch'), [['json'], ['removeItem', 'veriflow_token']]);
  });
  test(`${name}: successful JSON is returned unchanged`, async () => {
    const payload = Object.freeze({ exact: 1.23456789012345, count: 0, absent: null });
    const { api } = client({ payload });
    assert.equal(await request(api), payload);
  });
  test(`${name}: successful-response JSON errors are not swallowed`, async () => {
    const error = new SyntaxError('synthetic empty success body');
    const { api } = client({ status: 204, jsonError: error });
    await assert.rejects(request(api), e => e === error);
  });
}
test('fetch request construction preserves headers, CSRF precedence, signal and credentials', async () => {
  const { api, calls } = client({ cookie: 'veriflow_csrf=secondary; __Host-veriflow_csrf=primary%20token' });
  const controller = new AbortController();
  await api.apiFetch('/synthetic', { method: 'post', body: '{"synthetic":true}', signal: controller.signal,
    credentials: 'omit', headers: { 'content-type': 'application/custom', 'x-custom': 'preserved' } });
  const [, url, options] = calls[0];
  assert.equal(url, '/api/synthetic');
  assert.equal(options.credentials, 'include');
  assert.equal(options.method, 'post');
  assert.equal(options.body, '{"synthetic":true}');
  assert.equal(options.signal, controller.signal);
  assert.equal(options.headers.get('content-type'), 'application/custom');
  assert.equal(options.headers.get('x-custom'), 'preserved');
  assert.equal(options.headers.get('x-csrf-token'), 'primary token');
  assert.equal(options.headers.get('authorization'), null);
  await api.apiFetch('/synthetic', { method: 'POST', headers: { 'x-csrf-token': 'explicit' } });
  assert.equal(calls.findLast(c => c[0] === 'fetch')[2].headers.get('x-csrf-token'), 'explicit');
});
test('safe methods do not parse malformed CSRF cookies', async () => {
  const { api, calls } = client({ cookie: '__Host-veriflow_csrf=%' });
  for (const method of [undefined, 'GET', 'head', 'OPTIONS']) await api.apiFetch('/synthetic', { method });
  for (const [, , options] of calls.filter(c => c[0] === 'fetch')) {
    assert.equal(options.headers.get('x-csrf-token'), null);
  }
});
test('both FormData paths preserve the browser multipart boundary', async () => {
  const { api, calls } = client({ cookie: 'veriflow_csrf=synthetic' });
  const form = new FormData();
  form.set('synthetic', 'only');
  await api.apiFetch('/synthetic', { method: 'POST', body: form });
  await api.apiUpload('/synthetic', form);
  for (const [, , options] of calls.filter(c => c[0] === 'fetch')) {
    assert.equal(options.body, form);
    assert.equal(options.credentials, 'include');
    assert.equal(options.headers.get('content-type'), null);
    assert.equal(options.headers.get('x-csrf-token'), 'synthetic');
  }
});
test('mock dispatch remains explicit; missing/false/textual flags never import mock routes', async () => {
  for (const mockFlag of [undefined, '', '0', 'false', 'true']) {
    const { api, calls } = client({ mockFlag }); // Any mock import is rejected by the source loader.
    assert.deepEqual(await api.apiFetch('/synthetic'), { ok: true });
    assert.equal(calls.filter(c => c[0] === 'fetch').length, 1);
    assert.equal(api.getToken(), null);
  }
  const sentinel = Object.freeze({ synthetic: true });
  const { api, calls } = client({ mockFlag: '1', mockModule: {
    mockApiFetch: async () => sentinel, mockApiUpload: async () => sentinel,
  } });
  assert.equal(await api.apiFetch('/synthetic'), sentinel);
  assert.equal(await api.apiUpload('/synthetic', new FormData()), sentinel);
  assert.equal(calls.filter(c => c[0] === 'fetch').length, 0);
});
test('public runtime exports are unchanged', () => {
  const { api } = client();
  assert.deepEqual(Object.keys(api).sort(), ['apiFetch', 'apiUpload', 'clearToken', 'getToken', 'setToken']);
});
