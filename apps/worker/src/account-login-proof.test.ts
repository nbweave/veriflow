import { createServer, get } from 'node:http';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { observeAccountProofResource, accountLoginProofReference } from './account-login-proof';

// Real synthetic loopback HTTP, with a browser HTTPResponse interface double.
// This exercises response custody/parsing, not Chromium or a real site. Page JS
// is never evaluated; echoed DOM/logout values cannot affect the producer.
describe('authenticated account proof resource custody', () => {
  let origin: string; let mode = 'denied'; let cacheControl = 'no-store';
  const server = createServer((_req, res) => {
    const value = mode === 'denied' ? { authenticated: false, subject: null }
      : mode === 'wrong' ? { authenticated: true, subject: 'other@synthetic.test' }
      : mode === 'ambiguous' ? { authenticated: true, subject: 'selected@synthetic.test', logout: true }
      : { authenticated: true, subject: 'selected@synthetic.test' };
    const ambiguous: Record<string,string> = {
      'duplicate-subject-last-selected': '{"authenticated":true,"subject":"wrong@synthetic.test","subject":"selected@synthetic.test"}',
      'duplicate-subject-last-wrong': '{"authenticated":true,"subject":"selected@synthetic.test","subject":"wrong@synthetic.test"}',
      'duplicate-boolean-last-true': '{"authenticated":false,"authenticated":true,"subject":"selected@synthetic.test"}',
      'duplicate-boolean-last-false': '{"authenticated":true,"authenticated":false,"subject":"selected@synthetic.test"}',
      'duplicate-escaped-subject': String.raw`{"authenticated":true,"subject":"wrong@synthetic.test","sub\u006aect":"selected@synthetic.test"}`,
      'duplicate-escaped-boolean': String.raw`{"authenticated":false,"auth\u0065nticated":true,"subject":"selected@synthetic.test"}`,
      'unique-escaped-keys': String.raw`{"auth\u0065nticated":true,"sub\u006aect":"selected@synthetic.test"}`,
    };
    const raw = Buffer.from(ambiguous[mode] ?? JSON.stringify(value));
    res.writeHead(mode === 'denied' ? 401 : 200, { 'Content-Type': 'application/json', 'Cache-Control': cacheControl, 'Content-Length': raw.length }); res.end(raw);
  });
  beforeAll(async () => { await new Promise<void>(r => server.listen(0, '127.0.0.1', r)); origin = `http://127.0.0.1:${(server.address() as any).port}`; });
  afterEach(() => { cacheControl = 'no-store'; });
  afterAll(async () => new Promise<void>((resolve, reject) => server.close(e => e ? reject(e) : resolve())));
  const proof = () => ({ origin, path: '/authenticated-subject', subject: 'selected@synthetic.test', binding: 'synthetic-fresh-bound-work' });
  const page = (override: any = {}) => ({
    evaluate() { throw new Error('page-owned JS is not proof'); }, url: () => `${origin}/authenticated-subject`,
    goto: async (url: string) => new Promise<any>((resolve, reject) => {
      get(url, r => { const parts: Buffer[] = []; r.on('data', b => parts.push(b)); r.on('end', () => resolve({
        url: () => url, status: () => r.statusCode, allHeaders: async () => r.headers,
        body: async () => Buffer.concat(parts), request: () => ({ redirectedFrom: () => null }), fromServiceWorker: () => false, ...override,
      })); }).on('error', reject);
    }),
  });
  it('accepts exact anonymous401 then authenticated selected-subject200 from real HTTP', async () => {
    mode='denied'; expect(await observeAccountProofResource(page(), proof(), false, Date.now()+3000)).toBe(true);
    mode='positive'; expect(await observeAccountProofResource(page(), proof(), true, Date.now()+3000)).toBe(true);
    expect(accountLoginProofReference(proof(), 'login-1')).not.toBe(accountLoginProofReference(proof(), 'login-2'));
  });
  it('refuses a public/echo200 baseline, wrong account and ambiguous schema', async () => {
    mode='positive'; expect(await observeAccountProofResource(page(), proof(), false, Date.now()+3000)).toBe(false);
    mode='wrong'; expect(await observeAccountProofResource(page(), proof(), true, Date.now()+3000)).toBe(false);
    mode='ambiguous'; expect(await observeAccountProofResource(page(), proof(), true, Date.now()+3000)).toBe(false);
  });
  it.each(['duplicate-subject-last-selected','duplicate-subject-last-wrong','duplicate-boolean-last-true','duplicate-boolean-last-false','duplicate-escaped-subject','duplicate-escaped-boolean'])('refuses ambiguous duplicate JSON keys: %s', async kind => {
    mode=kind; expect(await observeAccountProofResource(page(),proof(),true,Date.now()+3000)).toBe(false);
  });
  it('preserves unique escaped JSON keys with their real decoded semantics',async()=>{
    mode='unique-escaped-keys';expect(await observeAccountProofResource(page(),proof(),true,Date.now()+3000)).toBe(true);
  });
  it.each([
    'x-no-store', 'no-store=bogus', 'no-store="bogus"', 'private, no-store=bogus',
    'private="a,no-store,b"', String.raw`private="a,\"no-store,b"`, 'no-store, private="quoted"',
  ])('refuses a non-bare or quoted Cache-Control flag at both phases: %s', async header => {
    cacheControl=header;
    mode='denied';expect(await observeAccountProofResource(page(),proof(),false,Date.now()+3000)).toBe(false);
    mode='positive';expect(await observeAccountProofResource(page(),proof(),true,Date.now()+3000)).toBe(false);
  });
  it.each(['private, no-store', ' \tNO-StOrE\t '])('preserves bare Cache-Control flag and OWS at both phases: %s', async header => {
    cacheControl=header;
    mode='denied';expect(await observeAccountProofResource(page(),proof(),false,Date.now()+3000)).toBe(true);
    mode='positive';expect(await observeAccountProofResource(page(),proof(),true,Date.now()+3000)).toBe(true);
  });
  it.each(['redirect', 'serviceworker', 'crossorigin', 'oversize', 'compressed', 'expired'])('refuses %s', async kind => {
    mode='positive'; const p = page(kind === 'redirect' ? { request: () => ({ redirectedFrom: () => ({}) }) }
      : kind === 'serviceworker' ? { fromServiceWorker: () => true }
      : kind === 'crossorigin' ? { url: () => 'https://foreign.test/authenticated-subject' }
      : kind === 'oversize' ? { allHeaders: async () => ({'content-type':'application/json','cache-control':'no-store','content-length':'4097'}) }
      : kind === 'compressed' ? { allHeaders: async () => ({'content-type':'application/json','cache-control':'no-store','content-length':'32','content-encoding':'gzip'}) } : {});
    expect(await observeAccountProofResource(p, proof(), true, Date.now()+(kind==='expired' ? -1 : 3000))).toBe(false);
  });
});
