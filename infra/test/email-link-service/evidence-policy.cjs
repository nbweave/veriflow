'use strict';
// SYNTHETIC HARNESS (W1): what the driver (run-email-link.cjs) lets into evidence, and the exact work-kind sequence it
// accepts per scenario. Pure functions, unit-tested in apps/integration-tests/email-link-service/harness-hygiene.test.ts.

// Values allowed into evidence: short codes and ids only (no URL query, no '@', no '=' which would carry tokens).
const SAFE = /^[A-Za-z0-9 _:.,/#()\-]{0,200}$/;
// Keys whose value may carry a secret, a link, a token or a one-time code are dropped whatever the value looks like.
// There is no exception for "...Code" or "code" keys: an OTP or a token under such a key never reaches evidence.
const SUSPECT_KEY = /password|secret|token|cookie|storage|code|link|url|email|recipient|value|otp|passcode|nonce|^pin$|Pin$/i;
// A string or integer shaped like a one-time code (4 to 10 digits) is dropped under any key.
const OTP_SHAPED = /^\d{4,10}$/;

/** "...Url" keys are reduced to their origin (scheme://host[:port]); the path, where a link token can be embedded, and
 * the query never reach evidence. Anything that is not a plain http(s) URL without userinfo is dropped. */
function urlOrigin(value) {
  if (value === null) return null;
  if (typeof value !== 'string') return undefined;
  try {
    const url = new URL(value);
    if (!/^https?:$/.test(url.protocol) || url.username || url.password) return undefined;
    return SAFE.test(url.origin) ? url.origin : undefined;
  } catch {
    return undefined;
  }
}

function safeFields(value, depth = 0) {
  if (!value || typeof value !== 'object' || depth > 2) return undefined;
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (/Url$/.test(k)) {
      const origin = urlOrigin(v);
      if (origin !== undefined) out[`${k}Origin`] = origin;
      continue;
    }
    if (SUSPECT_KEY.test(k)) continue;
    if (typeof v === 'string' && SAFE.test(v) && !v.includes('?') && !v.includes('://') && !OTP_SHAPED.test(v)) out[k] = v;
    else if (typeof v === 'number' && !OTP_SHAPED.test(String(v))) out[k] = v;
    else if (typeof v === 'boolean' || v === null) out[k] = v;
    else if (v && typeof v === 'object' && !Array.isArray(v) && depth < 1 && ['session', 'progress', 'context'].includes(k)) out[k] = safeFields(v, depth + 1);
  }
  return out;
}

// The product first observes the current state (OBSERVE_CURRENT_STATE), then the account/mail/placement works. The
// nomail sequence is the one every recorded NoMail service run showed (elk946a106d, elkef01be2f, elk7ac9a419): the
// account is proven by a clean login before placement. Exactly these works, once each, in this order: an extra work
// (a second login, a reconciliation, a VERIFY_EMAIL) fails the run.
const EXPECTED_WORK_KINDS = Object.freeze({
  'email-link': Object.freeze(['OBSERVE_CURRENT_STATE', 'REGISTER', 'VERIFY_EMAIL', 'CLEAN_LOGIN', 'PLACE', 'VERIFY_PUBLIC']),
  nomail: Object.freeze(['OBSERVE_CURRENT_STATE', 'REGISTER', 'CLEAN_LOGIN', 'PLACE', 'VERIFY_PUBLIC']),
});

function workKindsExact(scenario, kinds) {
  const expected = EXPECTED_WORK_KINDS[scenario];
  return Boolean(expected) && Array.isArray(kinds) && kinds.length === expected.length && kinds.every((kind, i) => kind === expected[i]);
}

module.exports = { SAFE, safeFields, urlOrigin, EXPECTED_WORK_KINDS, workKindsExact };
