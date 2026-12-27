import { createServer, get } from 'node:http';
import { createHash } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  ACCOUNT_PROOF_AUTHENTICATED_RESERVE_MS,
  ACCOUNT_PROOF_HTML_DIAGNOSTIC_MAX_COUNT,
  ACCOUNT_PROOF_HTML_GET_MAX_MS,
  ACCOUNT_PROOF_HTML_GET_MIN_MS,
  ACCOUNT_PROOF_HTML_MAX_BYTES,
  accountProofHtmlFieldAccepts,
  diagnoseAccountProofHtmlField,
  observeAccountProofResource,
  accountLoginProofReference,
} from './account-login-proof';

// Root2258 (record 6ad97b1c): operator-trusted server-rendered HTML identity field, beside the unchanged JSON schema.
// Real synthetic loopback HTTP with a browser HTTPResponse interface double (as apps/worker/src/account-login-proof.test.ts).
// This exercises response custody and HTML parsing, not Chromium or a real site. Page JS is never evaluated.
const HTML = 'authenticated-subject-html-field/v1';
const SUBJECT = 'selected@synthetic.test';
const field = (value: string, extra = '') => `<input type="email" name="email" value="${value}"${extra}>`;
const page = (body: string) => `<!doctype html><html><head><title>settings</title></head><body><form>${body}</form></body></html>`;

describe('authenticated-subject-html-field/v1 account proof resource', () => {
  let origin: string; let foreignOrigin: string; let mode = 'anon-redirect';
  // A second, real loopback origin (different port): the foreign redirect yields a closed response that only the
  // same-origin chain check can refuse (no connection failure masks it).
  const foreign = createServer((_req, res) => { const raw = Buffer.from(page('<p>other origin, no identity</p>')); res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Length': raw.length }); res.end(raw); });
  const bodies: Record<string, { status: number; type?: string; body?: string; location?: string }> = {};
  const server = createServer((req, res) => {
    const spec = req.url === '/welcome' ? { status: 200, body: page('<input name="email" value=""><input type="password" name="password">') } : bodies[mode];
    if (spec.location) { res.writeHead(spec.status, { Location: spec.location }); res.end(); return; }
    const raw = Buffer.from(spec.body ?? '');
    res.writeHead(spec.status, { 'Content-Type': spec.type ?? 'text/html; charset=utf-8', 'Content-Length': raw.length }); res.end(raw);
  });
  beforeAll(async () => {
    await new Promise<void>(r => server.listen(0, '127.0.0.1', r)); origin = `http://127.0.0.1:${(server.address() as any).port}`;
    await new Promise<void>(r => foreign.listen(0, '127.0.0.1', r)); foreignOrigin = `http://127.0.0.1:${(foreign.address() as any).port}`;
    Object.assign(bodies, {
      'anon-redirect': { status: 302, location: '/welcome' },
      'anon-direct': { status: 200, body: page('<p>please log in</p><input name="email" value="">') },
      'anon-public-identity': { status: 200, body: page(`<p>${SUBJECT}</p>`) },
      'anon-entity-identity': { status: 200, body: page('<p>selected&#64;synthetic.test</p>') },
      'anon-foreign-redirect': { status: 302, location: `${foreignOrigin}/welcome` },
      'anon-percent-identity': { status: 200, body: page('<a href="/u?e=selected%40synthetic.test">x</a>') },
      'anon-js-escaped-identity': { status: 200, body: page('<script>var e="selected\\u0040synthetic.test"</script>') },
      'anon-5xx': { status: 503, body: page('down') },
      'auth-positive': { status: 200, body: page(field(SUBJECT) + '<input name="username" value="synthetic">') },
      'auth-entity-value': { status: 200, body: page(field('selected&#64;synthetic.test')) },
      'auth-wrong': { status: 200, body: page(field('other@synthetic.test')) },
      'auth-duplicate': { status: 200, body: page(field(SUBJECT) + field(SUBJECT)) },
      'auth-duplicate-other-tag': { status: 200, body: page(field(SUBJECT) + '<textarea name="email"></textarea>') },
      'auth-script-only': { status: 200, body: page(`<script>document.write('${field(SUBJECT)}')</script>`) },
      'auth-comment-only': { status: 200, body: page(`<!-- ${field(SUBJECT)} -->`) },
      'auth-template': { status: 200, body: page(`<template>${field(SUBJECT)}</template>`) },
      'auth-noscript': { status: 200, body: page(`<noscript>${field(SUBJECT)}</noscript>`) },
      'auth-hidden': { status: 200, body: page(field(SUBJECT).replace('type="email"', 'type="hidden"')) },
      'auth-duplicate-attr': { status: 200, body: page(`<input name="email" value="${SUBJECT}" value="other@synthetic.test">`) },
      'auth-no-value': { status: 200, body: page('<input name="email">') },
      'auth-json': { status: 200, type: 'application/json', body: JSON.stringify({ email: SUBJECT }) },
      'auth-latin1': { status: 200, type: 'text/html; charset=iso-8859-1', body: page(field(SUBJECT)) },
      'auth-300k': { status: 200, body: page(field(SUBJECT) + 'x'.repeat(300 * 1024)) },
      'auth-exact-budget': { status: 200, body: (() => { const base = page(field(SUBJECT)); return page(field(SUBJECT) + 'x'.repeat(ACCOUNT_PROOF_HTML_MAX_BYTES - Buffer.byteLength(base))); })() },
      'auth-over-budget': { status: 200, body: (() => { const base = page(field(SUBJECT)); return page(field(SUBJECT) + 'x'.repeat(ACCOUNT_PROOF_HTML_MAX_BYTES + 1 - Buffer.byteLength(base))); })() },
      'anon-exact-budget': { status: 200, body: (() => { const base = page('<p>please log in</p>'); return page('<p>please log in</p>' + 'x'.repeat(ACCOUNT_PROOF_HTML_MAX_BYTES - Buffer.byteLength(base))); })() },
      'anon-over-budget': { status: 200, body: (() => { const base = page('<p>please log in</p>'); return page('<p>please log in</p>' + 'x'.repeat(ACCOUNT_PROOF_HTML_MAX_BYTES + 1 - Buffer.byteLength(base))); })() },
      'auth-redirect': { status: 302, location: '/elsewhere' },
      'auth-401': { status: 401, body: page(field(SUBJECT)) },
      // Reviewer Part D probes (htmlparser2/browser divergences) plus owner-found and conservative cases: all must refuse.
      'div-script-double-escape': { status: 200, body: page(`<script><!--<script></script>${field(SUBJECT)}</script>`) },
      'div-plaintext': { status: 200, body: page(`<plaintext></plaintext>${field(SUBJECT)}`) },
      'div-bang-comment-end': { status: 200, body: page(`<!-- c --!>${field('other@synthetic.test')} --> ${field(SUBJECT)}`) },
      'div-noscript-comment': { status: 200, body: page(`<noscript><!--</noscript>${field('other@synthetic.test')}--></noscript>${field(SUBJECT)}`) },
      'div-iframe-comment': { status: 200, body: page(`<iframe><!--</iframe>${field('other@synthetic.test')}--></iframe>${field(SUBJECT)}`) },
      'div-noscript-closed-by-div': { status: 200, body: page(`<div><noscript></div>${field(SUBJECT)}</noscript></div>`) },
      'div-entity-name': { status: 200, body: page(`<input type="email" name="&#101;mail" value="${SUBJECT}">`) },
      // Reviewer Part E probes E1-E7 (false successes of the first repair): all must refuse.
      'e1-iframe-script': { status: 200, body: page(`<iframe><script></iframe><input name="email"value="other@synthetic.test"></script></iframe>${field(SUBJECT)}`) },
      'e2-noembed-script': { status: 200, body: page(`<noembed><script></noembed><input name="email"value="other@synthetic.test"></script></noembed>${field(SUBJECT)}`) },
      'e3-iframe-entity-name': { status: 200, body: page(`<iframe><script></iframe><input name="&#101;mail"value="other@synthetic.test"></script></iframe>${field(SUBJECT)}`) },
      'e4-cdata': { status: 200, body: page(`<![CDATA[ x > <input name="email"value="other@synthetic.test"> ]]>${field(SUBJECT)}`) },
      'e5-cdata-entity-name': { status: 200, body: page(`<![CDATA[ x > <input name="&#101;mail"value="other@synthetic.test"> ]]>${field(SUBJECT)}`) },
      'e6-noscript-div-comment': { status: 200, body: page(`<div><noscript></div><!--</noscript><input name="email"value="other@synthetic.test">--> ${field(SUBJECT)}`) },
      'adjacent-name-duplicate': { status: 200, body: page(`<input name="x"name="email" value="other@synthetic.test">${field(SUBJECT)}`) },
      'e7-frameset': { status: 200, body: `<!doctype html><html><head></head><frameset></frameset><body><form>${field(SUBJECT)}</form></body></html>` },
      // A real field with no whitespace before the next attribute is now counted correctly and must still pass.
      'auth-no-space-attrs': { status: 200, body: page(`<input type="email" name="email"value="${SUBJECT}">`) },
      // Realistic pages that must still pass: a tag-manager noscript iframe and a legacy commented inline script.
      'auth-gtm-noscript': { status: 200, body: page(`<noscript><iframe src="https://tm.example/ns.html?id=X" height="0" width="0" style="display:none"></iframe></noscript>${field(SUBJECT)}`) },
      'auth-legacy-script-comment': { status: 200, body: page(`<script><!-- var a = 1; //--></script>${field(SUBJECT)}`) },
    });
  });
  afterAll(async () => {
    await new Promise<void>((resolve, reject) => server.close(e => e ? reject(e) : resolve()));
    await new Promise<void>((resolve, reject) => foreign.close(e => e ? reject(e) : resolve()));
  });
  const proof = (over: any = {}) => ({ origin, path: '/setting/general', subject: SUBJECT, binding: 'synthetic-fresh-bound-work', schema: HTML, field: 'email', ...over });
  // Follows same-host redirects like a browser main-frame navigation and exposes the redirect chain.
  const browserPage = (override: any = {}) => {
    let current = '';
    const fetchOnce = (url: string) => new Promise<any>((resolve, reject) => {
      get(url, r => { const parts: Buffer[] = []; r.on('data', b => parts.push(b)); r.on('end', () => resolve({ r, body: Buffer.concat(parts) })); }).on('error', reject);
    });
    return {
      evaluate() { throw new Error('page-owned JS is not proof'); }, url: () => current,
      goto: async (url: string) => {
        let request: any = { redirectedFrom: () => null, url: () => url }; let target = url; let hop = await fetchOnce(target);
        for (let i = 0; i < 5 && hop.r.statusCode >= 300 && hop.r.statusCode < 400 && hop.r.headers.location; i++) {
          const prev = request; target = new URL(hop.r.headers.location, target).href;
          request = { redirectedFrom: () => prev, url: () => target }; hop = await fetchOnce(target);
        }
        current = target;
        return { url: () => target, status: () => hop.r.statusCode, allHeaders: async () => hop.r.headers, body: async () => hop.body,
          request: () => request, fromServiceWorker: () => false, ...override };
      },
    };
  };
  const observe = (m: string, authenticated: boolean, over: any = {}, pageOver: any = {}) => {
    mode = m; return observeAccountProofResource(browserPage(pageOver), proof(over), authenticated, Date.now() + 5000);
  };

  afterEach(() => { vi.restoreAllMocks(); });
  it('accepts an anonymous same-origin redirect or identity-free page, then exactly one matching server-rendered field', async () => {
    expect(ACCOUNT_PROOF_HTML_MAX_BYTES).toBe(1048576);
    expect(Buffer.byteLength(bodies['auth-exact-budget']!.body!)).toBe(1048576);
    expect(Buffer.byteLength(bodies['auth-over-budget']!.body!)).toBe(1048577);
    expect(await observe('anon-redirect', false)).toBe(true);
    expect(await observe('anon-direct', false)).toBe(true);
    expect(await observe('anon-exact-budget', false)).toBe(true);
    expect(await observe('anon-over-budget', false)).toBe(false);
    expect(await observe('auth-positive', true)).toBe(true);
    expect(await observe('auth-300k', true)).toBe(true);
    expect(await observe('auth-exact-budget', true)).toBe(true);
    expect(await observe('auth-entity-value', true)).toBe(true);       // entities are decoded as HTML
    expect(await observe('auth-gtm-noscript', true)).toBe(true);
    expect(await observe('auth-legacy-script-comment', true)).toBe(true);
    expect(await observe('auth-no-space-attrs', true)).toBe(true);
    // A single real field whose name is entity-encoded is ONE live field in a browser too: decoded like a browser, it passes.
    expect(await observe('div-entity-name', true)).toBe(true);
  });
  it.each(['anon-public-identity', 'anon-entity-identity', 'anon-foreign-redirect', 'anon-5xx', 'anon-percent-identity', 'anon-js-escaped-identity'])('refuses anonymous baseline: %s', async m => {
    expect(await observe(m, false)).toBe(false);
  });
  it.each(['auth-wrong', 'auth-duplicate', 'auth-duplicate-other-tag', 'auth-script-only', 'auth-comment-only', 'auth-template', 'auth-noscript',
    'auth-hidden', 'auth-duplicate-attr', 'auth-no-value', 'auth-json', 'auth-latin1', 'auth-over-budget', 'auth-redirect', 'auth-401', 'anon-redirect',
    'div-script-double-escape', 'div-plaintext', 'div-bang-comment-end', 'div-noscript-comment', 'div-iframe-comment', 'div-noscript-closed-by-div',
    'e1-iframe-script', 'e2-noembed-script', 'e3-iframe-entity-name', 'e4-cdata', 'e5-cdata-entity-name', 'e6-noscript-div-comment',
    'e7-frameset', 'adjacent-name-duplicate'])(
    'refuses authenticated observation: %s', async m => {
      expect(await observe(m, true)).toBe(false);
    });
  it('refuses service-worker responses, expired deadlines, missing/invalid field and unknown schemas', async () => {
    expect(await observe('auth-positive', true, {}, { fromServiceWorker: () => true })).toBe(false);
    expect(await observe('anon-direct', false, {}, { fromServiceWorker: () => true })).toBe(false);
    // Root2269 Q1: the authenticated REQUEST url must equal the fixed url too (response/page urls alone are not enough).
    expect(await observe('auth-positive', true, {}, { request: () => ({ redirectedFrom: () => null, url: () => `${origin}/setting/other` }) })).toBe(false);
    mode = 'auth-positive';
    expect(await observeAccountProofResource(browserPage(), proof(), true, Date.now() - 1)).toBe(false);
    for (const over of [{ field: undefined }, { field: '' }, { field: 'e mail' }, { field: 'a'.repeat(65) }, { field: '1email' }, { subject: '' },
      { schema: 'authenticated-subject-html-field/v2' }, { schema: 'authenticated-subject-json/v1' }]) {
      expect(await observe('auth-positive', true, over)).toBe(false);
    }
  });
  it('domain-separates the HTML reference and keeps the JSON reference derivation byte-identical', () => {
    const json = { origin, path: '/authenticated-subject', subject: SUBJECT, binding: 'b' };
    const legacy = `account-proof:${createHash('sha256').update(JSON.stringify(['authenticated-subject-json/v1', 'b', 'login-1'])).digest('hex')}`;
    expect(accountLoginProofReference(json, 'login-1')).toBe(legacy);
    const html = { ...json, schema: HTML, field: 'email' };
    expect(accountLoginProofReference(html, 'login-1')).toBe(`account-proof:${createHash('sha256').update(JSON.stringify([HTML, 'b', 'login-1'])).digest('hex')}`);
    expect(accountLoginProofReference(html, 'login-1')).not.toBe(legacy);
  });
  it('bounds HTML proof navigation timeout to 25 s max, refuses to start with < 3 s left, and leaves the JSON path at 3 s', async () => {
    expect(ACCOUNT_PROOF_HTML_GET_MAX_MS).toBe(25_000);
    expect(ACCOUNT_PROOF_HTML_GET_MIN_MS).toBe(3_000);
    expect(ACCOUNT_PROOF_AUTHENTICATED_RESERVE_MS).toBe(10_000);
    mode = 'auth-positive';
    const fixedNow = 1_700_000_000_000;
    let now = fixedNow;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    // 1. Slow HTML GET needing 16 s (within 25 s cap) succeeds when deadline has 40 s left.
    const baseSlow = browserPage();
    const slowGoto = vi.fn(async (url: string, options: { waitUntil: string; timeout: number }) => {
      if (options.timeout < 16_000) throw Object.assign(new Error(`Timeout ${options.timeout}ms exceeded`), { name: 'TimeoutError' });
      now += 16_000;
      return baseSlow.goto(url);
    });
    expect(await observeAccountProofResource({ ...baseSlow, goto: slowGoto }, proof(), true, fixedNow + 40_000)).toBe(true);
    expect(slowGoto).toHaveBeenCalledWith(`${origin}/setting/general`, { waitUntil: 'domcontentloaded', timeout: 25_000 });
    // 2. Cap never exceeds the remaining budget (e.g. 7_500.9 ms -> 7_500 ms; 3_000 ms -> 3_000 ms).
    now = fixedNow;
    const baseBounded = browserPage();
    const boundedGoto = vi.fn((url: string, _options: unknown) => baseBounded.goto(url));
    expect(await observeAccountProofResource({ ...baseBounded, goto: boundedGoto }, proof(), true, fixedNow + 7_500.9)).toBe(true);
    expect(boundedGoto).toHaveBeenLastCalledWith(`${origin}/setting/general`, { waitUntil: 'domcontentloaded', timeout: 7_500 });
    expect(await observeAccountProofResource({ ...baseBounded, goto: boundedGoto }, proof(), true, fixedNow + 3_000)).toBe(true);
    expect(boundedGoto).toHaveBeenLastCalledWith(`${origin}/setting/general`, { waitUntil: 'domcontentloaded', timeout: 3_000 });
    // 3. Not started with < 3 s left (< 3_000 ms returns false without calling page.goto).
    const unstartedGoto = vi.fn();
    expect(await observeAccountProofResource({ ...baseBounded, goto: unstartedGoto }, proof(), true, fixedNow + 2_999)).toBe(false);
    expect(await observeAccountProofResource({ ...baseBounded, goto: unstartedGoto }, proof(), false, fixedNow + 1_500)).toBe(false);
    expect(unstartedGoto).not.toHaveBeenCalled();
    // 4. JSON path keeps its 3_000 ms cap and still runs with < 3_000 ms remaining.
    const jsonProof = { origin, path: '/authenticated-subject', subject: SUBJECT, binding: 'b' };
    const jsonGoto = vi.fn(async () => null);
    await observeAccountProofResource({ url: () => '', goto: jsonGoto }, jsonProof, true, fixedNow + 40_000);
    expect(jsonGoto).toHaveBeenLastCalledWith(`${origin}/authenticated-subject`, { waitUntil: 'domcontentloaded', timeout: 3_000 });
    await observeAccountProofResource({ url: () => '', goto: jsonGoto }, jsonProof, true, fixedNow + 1_500);
    expect(jsonGoto).toHaveBeenLastCalledWith(`${origin}/authenticated-subject`, { waitUntil: 'domcontentloaded', timeout: 1_500 });
  });

  it('diagnoseAccountProofHtmlField covers every acceptance/rejection branch and agrees with accountProofHtmlFieldAccepts on every case', () => {
    expect(ACCOUNT_PROOF_HTML_DIAGNOSTIC_MAX_COUNT).toBe(64);
    for (const [name, spec] of Object.entries(bodies)) {
      if (typeof spec.body !== 'string') continue;
      const diag = diagnoseAccountProofHtmlField(spec.body, 'email', SUBJECT);
      expect(diag.accepted, name).toBe(accountProofHtmlFieldAccepts(spec.body, 'email', SUBJECT));
      expect(JSON.stringify(diag), name).not.toContain(SUBJECT);
    }

    // 1. Positive accepted field
    expect(diagnoseAccountProofHtmlField(bodies['auth-positive']!.body!, 'email', SUBJECT)).toEqual({
      accepted: true,
      elementCount: 1,
      matchingLiveInputCount: 1,
      inertElementCount: 0,
      nonInputCount: 0,
      unsupportedTypeCount: 0,
      attributeCountInvalidCount: 0,
      duplicateNameAttribute: false,
      commentInDivergentContainer: false,
      plaintextOrFrameset: false,
      bangCommentEnd: false,
      rawNameHitCount: 1,
      rawNameOutsideField: false,
      scriptDoubleEscape: false,
      fieldInBrowserRawText: false,
      otherNamedValueCount: 0,
      otherNamedSubjectValueCount: 0,
      rawNameHitsOutsideElements: 0,
      rawNameHitsInBrowserRawText: 0,
    });

    // 2. Duplicate <input name="email"> (second empty input, hidden input, or non-input tag)
    expect(diagnoseAccountProofHtmlField(page(field(SUBJECT) + '<input name="email" value="">'), 'email', SUBJECT)).toMatchObject({
      accepted: true,
      elementCount: 2,
      matchingLiveInputCount: 1,
      nonInputCount: 0,
      unsupportedTypeCount: 0,
      rawNameHitCount: 2,
      rawNameOutsideField: false,
      fieldInBrowserRawText: false,
    });
    expect(diagnoseAccountProofHtmlField(page(field(SUBJECT) + '<input type="hidden" name="email" value="x">'), 'email', SUBJECT)).toMatchObject({
      accepted: false,
      elementCount: 2,
      matchingLiveInputCount: 1,
      unsupportedTypeCount: 1,
      rawNameHitCount: 2,
      rawNameOutsideField: false,
      fieldInBrowserRawText: false,
    });
    expect(diagnoseAccountProofHtmlField(bodies['auth-duplicate-other-tag']!.body!, 'email', SUBJECT)).toMatchObject({
      accepted: false,
      elementCount: 2,
      matchingLiveInputCount: 1,
      nonInputCount: 1,
      rawNameHitCount: 2,
      rawNameOutsideField: false,
      fieldInBrowserRawText: false,
    });

    // 3. <input name="email"> inside <template> (inertElementCount: 1)
    expect(diagnoseAccountProofHtmlField(bodies['auth-template']!.body!, 'email', SUBJECT)).toMatchObject({
      accepted: false,
      elementCount: 1,
      matchingLiveInputCount: 0,
      inertElementCount: 1,
      rawNameHitCount: 1,
      rawNameOutsideField: false,
      fieldInBrowserRawText: false,
    });

    // 4. Missing or duplicate value or type attribute (attributeCountInvalidCount: 1)
    expect(diagnoseAccountProofHtmlField(bodies['auth-no-value']!.body!, 'email', SUBJECT)).toMatchObject({
      accepted: false,
      elementCount: 1,
      matchingLiveInputCount: 0,
      attributeCountInvalidCount: 1,
    });
    expect(diagnoseAccountProofHtmlField(bodies['auth-duplicate-attr']!.body!, 'email', SUBJECT)).toMatchObject({
      accepted: false,
      elementCount: 1,
      matchingLiveInputCount: 0,
      attributeCountInvalidCount: 1,
    });
    expect(diagnoseAccountProofHtmlField(page(`<input type="email" type="text" name="email" value="${SUBJECT}">`), 'email', SUBJECT)).toMatchObject({
      accepted: false,
      elementCount: 1,
      matchingLiveInputCount: 0,
      attributeCountInvalidCount: 1,
    });

    // 5. Duplicate name attribute on the same element (duplicateNameAttribute: true)
    expect(diagnoseAccountProofHtmlField(bodies['adjacent-name-duplicate']!.body!, 'email', SUBJECT)).toMatchObject({
      accepted: false,
      elementCount: 1,
      matchingLiveInputCount: 1,
      duplicateNameAttribute: true,
      rawNameHitCount: 2,
      rawNameOutsideField: true,
    });
    expect(diagnoseAccountProofHtmlField(page(`<input name="email" name="other" value="${SUBJECT}">`), 'email', SUBJECT)).toMatchObject({
      accepted: false,
      elementCount: 1,
      matchingLiveInputCount: 1,
      duplicateNameAttribute: true,
      rawNameHitCount: 1,
      rawNameOutsideField: false,
    });

    // 6. Comment inside <noscript> or <iframe> (commentInDivergentContainer: true)
    expect(diagnoseAccountProofHtmlField(bodies['div-noscript-comment']!.body!, 'email', SUBJECT)).toMatchObject({
      accepted: false,
      elementCount: 1,
      matchingLiveInputCount: 1,
      commentInDivergentContainer: true,
    });
    expect(diagnoseAccountProofHtmlField(bodies['div-iframe-comment']!.body!, 'email', SUBJECT)).toMatchObject({
      accepted: false,
      elementCount: 1,
      matchingLiveInputCount: 1,
      commentInDivergentContainer: true,
    });

    // 7. <plaintext> or <frameset> (plaintextOrFrameset: true) and --!> (bangCommentEnd: true)
    expect(diagnoseAccountProofHtmlField(bodies['div-plaintext']!.body!, 'email', SUBJECT)).toMatchObject({
      accepted: false,
      elementCount: 1,
      matchingLiveInputCount: 1,
      plaintextOrFrameset: true,
      bangCommentEnd: false,
    });
    expect(diagnoseAccountProofHtmlField(bodies['e7-frameset']!.body!, 'email', SUBJECT)).toMatchObject({
      accepted: false,
      elementCount: 1,
      matchingLiveInputCount: 1,
      plaintextOrFrameset: true,
      bangCommentEnd: false,
    });
    expect(diagnoseAccountProofHtmlField(bodies['div-bang-comment-end']!.body!, 'email', SUBJECT)).toMatchObject({
      accepted: false,
      elementCount: 1,
      matchingLiveInputCount: 1,
      plaintextOrFrameset: false,
      bangCommentEnd: true,
      rawNameHitCount: 2,
      rawNameOutsideField: true,
    });

    // 8. Extra name="email" in raw HTML outside the parsed input (comment / script / CDATA)
    for (const key of ['e1-iframe-script', 'e4-cdata', 'e5-cdata-entity-name']) {
      expect(diagnoseAccountProofHtmlField(bodies[key]!.body!, 'email', SUBJECT), key).toMatchObject({
        accepted: false,
        elementCount: 1,
        matchingLiveInputCount: 1,
        rawNameHitCount: 2,
        rawNameOutsideField: true,
      });
    }

    // 9. <script><!--<script> double-escape (scriptDoubleEscape: true)
    expect(diagnoseAccountProofHtmlField(bodies['div-script-double-escape']!.body!, 'email', SUBJECT)).toMatchObject({
      accepted: false,
      elementCount: 1,
      matchingLiveInputCount: 1,
      scriptDoubleEscape: true,
    });

    // 10. Field inside browser raw-text region (fieldInBrowserRawText: true)
    expect(diagnoseAccountProofHtmlField(bodies['div-noscript-closed-by-div']!.body!, 'email', SUBJECT)).toMatchObject({
      accepted: false,
      elementCount: 1,
      matchingLiveInputCount: 1,
      inertElementCount: 0,
      fieldInBrowserRawText: true,
    });

    // Capping at ACCOUNT_PROOF_HTML_DIAGNOSTIC_MAX_COUNT (64)
    const many = page(field(SUBJECT).repeat(70));
    expect(diagnoseAccountProofHtmlField(many, 'email', SUBJECT)).toMatchObject({
      accepted: false,
      elementCount: 64,
      matchingLiveInputCount: 64,
      rawNameHitCount: 64,
      rawNameOutsideField: false,
      fieldInBrowserRawText: false,
      otherNamedValueCount: 64,
      otherNamedSubjectValueCount: 64,
      rawNameHitsOutsideElements: 0,
      rawNameHitsInBrowserRawText: 0,
    });
  });

  it('diagnoseAccountProofHtmlField counts other named values and raw name hits without changing acceptance', () => {
    const expectRejected = (html: string) => {
      const diag = diagnoseAccountProofHtmlField(html, 'email', SUBJECT);
      expect(diag.accepted).toBe(accountProofHtmlFieldAccepts(html, 'email', SUBJECT));
      expect(diag.accepted).toBe(false);
      return diag;
    };
    const oneSubjectOneEmpty = diagnoseAccountProofHtmlField(page(`<input type="email" name="email" value="${SUBJECT}"><input type="email" name="email" value="">`), 'email', SUBJECT);
    expect(oneSubjectOneEmpty.accepted).toBe(accountProofHtmlFieldAccepts(page(`<input type="email" name="email" value="${SUBJECT}"><input type="email" name="email" value="">`), 'email', SUBJECT));
    expect(oneSubjectOneEmpty.accepted).toBe(true);
    expect(oneSubjectOneEmpty.otherNamedValueCount).toBe(0);
    expect(oneSubjectOneEmpty.otherNamedSubjectValueCount).toBe(0);
    const oneSubjectOneOther = expectRejected(page(`<input type="email" name="email" value="${SUBJECT}"><input type="email" name="email" value="other@synthetic.test">`));
    expect(oneSubjectOneOther.otherNamedValueCount).toBe(1);
    expect(oneSubjectOneOther.otherNamedSubjectValueCount).toBe(0);
    const scriptOnly = expectRejected(page(`<script>var n = 'name="email"';</script>`));
    expect(scriptOnly.rawNameHitsOutsideElements).toBeGreaterThanOrEqual(1);
    expect(scriptOnly.rawNameHitsInBrowserRawText).toBeGreaterThanOrEqual(1);
    const twoSubjectCopies = expectRejected(page(`<input type="email" name="email" value="${SUBJECT}"><input type="email" name="email" value="${SUBJECT}">`));
    expect(twoSubjectCopies.otherNamedValueCount).toBe(2);
    expect(twoSubjectCopies.otherNamedSubjectValueCount).toBe(2);
  });
});

describe('D11 shared field decision', () => {
  const agrees = (body: string) => {
    const diag = diagnoseAccountProofHtmlField(body, 'email', SUBJECT);
    expect(diag.accepted).toBe(accountProofHtmlFieldAccepts(body, 'email', SUBJECT));
    return diag;
  };
  const observed = (companion: string) => `<!doctype html><html><body><form><input type="email" name="email" value="${SUBJECT}"></form><form>${companion}</form></body></html>`;
  it('accepts the subject input plus one empty same-named live text or email input', () => {
    for (const companion of ['<input type="email" name="email">', '<input name="email">', '<input type="email" name="email" value="">', '<input name="email" value="">']) {
      const diag = agrees(observed(companion));
      expect(diag.accepted, companion).toBe(true);
      expect(diag.elementCount).toBe(2);
      expect(diag.matchingLiveInputCount).toBe(1);
      expect(diag.otherNamedValueCount).toBe(0);
    }
  });
  it.each([
    ['other value', observed('<input type="email" name="email" value="other@synthetic.test">')],
    ['subject twice', observed(`<input type="email" name="email" value="${SUBJECT}">`)],
    ['textarea', observed('<textarea name="email"></textarea>')],
    ['select', observed('<select name="email"></select>')],
    ['hidden', observed('<input type="hidden" name="email">')],
    ['search', observed('<input type="search" name="email">')],
    ['template', observed('<template><input type="email" name="email"></template>')],
    ['noscript', observed('<noscript><input type="email" name="email"></noscript>')],
    ['script raw hit', page(`<input type="email" name="email" value="${SUBJECT}"><script> name="email"</script>`)],
    ['raw hit outside', page(`<input type="email" name="email" value="${SUBJECT}">`) + ' name="email"'],
    ['five names', page(Array.from({ length: 5 }, (_, i) => i === 0 ? `<input type="email" name="email" value="${SUBJECT}">` : '<input name="email">').join(''))],
    ['duplicate name attribute', page(`<input type="email" name="email" name="other" value="${SUBJECT}">`)],
  ])('refuses %s', (_label, body) => {
    expect(agrees(body).accepted).toBe(false);
  });
});
