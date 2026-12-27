'use strict';
// SYNTHETIC HARNESS INPUT only: the approved adapter candidate for the controlled fixture. Never writes any account,
// verification, placement or result fact. Hashes use the product's own stableSerialize from the image under test, and
// provisioning additionally parses the result with the product's parseVNextAdapterCandidateDraft.
//
// email-link: a COMPLETE (not STAGED) candidate. entrypoints register/login/placement, routes REGISTRATION (fills
//   USERNAME, EMAIL, PASSWORD, PASSWORD_CONFIRMATION; terms; submit), LOGIN (USERNAME, PASSWORD; submit) and PLACEMENT
//   (PLACEMENT_CONTENT into the bio; submit), and the explicit consent emailVerification.shapes ['MAGIC_LINK'].
//   A complete candidate gives the fresh login after verification an approved LOGIN route (assessment G11/R1).
// nomail: the accepted NoMail control's candidate shape (docs/cloud/.../service-join/candidate.cjs), unchanged in
//   routes: USERNAME-only registration, WEBSITE placement, no emailVerification.
const { digest, packagedRequire } = require('./runtime.cjs');

function stableSerialize(value) {
  return require('/app/apps/api/dist/src/platform/platform-domain.js').stableSerialize(value);
}
const action = (tool, derivedIntent, valueRef, semanticFamily, evidenceReferenceId) => ({ tool, derivedIntent, valueRef, semanticFamily, evidenceReferenceId });

function candidateFor(c) {
  const origin = `https://${c.fixtureHostname}`, ref = c.sourceCommit.slice(0, 12);
  const email = c.scenario === 'email-link';
  const kind = email ? 'email-link' : 'service-join';
  const routes = email ? {
    REGISTRATION: [action('NAVIGATE', 'NAVIGATION', null, 'NAVIGATION:REGISTRATION', 'fixture-register'),
      action('FILL', 'NON_MUTATING_CONTROL', 'USERNAME', 'FIELD:USERNAME', 'fixture-username'),
      action('FILL', 'NON_MUTATING_CONTROL', 'EMAIL', 'FIELD:EMAIL', 'fixture-email'),
      action('FILL', 'NON_MUTATING_CONTROL', 'PASSWORD', 'FIELD:PASSWORD', 'fixture-password'),
      action('FILL', 'NON_MUTATING_CONTROL', 'PASSWORD_CONFIRMATION', 'FIELD:PASSWORD_CONFIRMATION', 'fixture-confirm'),
      action('CHECK', 'NON_MUTATING_CONTROL', null, 'CONSENT:TERMS', 'fixture-terms'),
      action('CLICK', 'REGISTRATION_SUBMIT', null, 'COMMIT:REGISTRATION', 'fixture-register-submit')],
    LOGIN: [action('NAVIGATE', 'NAVIGATION', null, 'NAVIGATION:LOGIN', 'fixture-login'),
      action('FILL', 'NON_MUTATING_CONTROL', 'USERNAME', 'FIELD:USERNAME', 'fixture-login-username'),
      action('FILL', 'NON_MUTATING_CONTROL', 'PASSWORD', 'FIELD:PASSWORD', 'fixture-login-password'),
      action('CLICK', 'LOGIN_SUBMIT', null, 'COMMIT:LOGIN', 'fixture-login-submit')],
    PLACEMENT: [action('NAVIGATE', 'NAVIGATION', null, 'NAVIGATION:PLACEMENT', 'fixture-profile'),
      action('FILL', 'NON_MUTATING_CONTROL', 'PLACEMENT_CONTENT', 'FIELD:PLACEMENT_CONTENT', 'fixture-bio'),
      action('CLICK', 'PLACEMENT_WRITE', null, 'COMMIT:PLACEMENT', 'fixture-profile-submit')],
  } : {
    REGISTRATION: [action('NAVIGATE', 'NAVIGATION', null, 'NAVIGATION:REGISTRATION', 'fixture-register'),
      action('FILL', 'NON_MUTATING_CONTROL', 'USERNAME', 'FIELD:USERNAME', 'fixture-username'),
      action('FILL', 'NON_MUTATING_CONTROL', 'PASSWORD', 'FIELD:PASSWORD', 'fixture-password'),
      action('FILL', 'NON_MUTATING_CONTROL', 'PASSWORD_CONFIRMATION', 'FIELD:PASSWORD_CONFIRMATION', 'fixture-confirm'),
      action('CHECK', 'NON_MUTATING_CONTROL', null, 'CONSENT:TERMS', 'fixture-terms'),
      action('CLICK', 'REGISTRATION_SUBMIT', null, 'COMMIT:REGISTRATION', 'fixture-register-submit')],
    LOGIN: [action('NAVIGATE', 'NAVIGATION', null, 'NAVIGATION:LOGIN', 'fixture-login'),
      action('FILL', 'NON_MUTATING_CONTROL', 'USERNAME', 'FIELD:USERNAME', 'fixture-login-username'),
      action('FILL', 'NON_MUTATING_CONTROL', 'PASSWORD', 'FIELD:PASSWORD', 'fixture-login-password'),
      action('CLICK', 'LOGIN_SUBMIT', null, 'COMMIT:LOGIN', 'fixture-login-submit')],
    PLACEMENT: [action('NAVIGATE', 'NAVIGATION', null, 'NAVIGATION:PLACEMENT', 'fixture-profile'),
      action('FILL', 'NON_MUTATING_CONTROL', 'WEBSITE', 'FIELD:WEBSITE', 'fixture-website'),
      action('CLICK', 'PLACEMENT_WRITE', null, 'COMMIT:PLACEMENT', 'fixture-profile-submit')],
  };
  const body = {
    schemaVersion: 'vnext-adapter-candidate-draft/v1', exactDomain: c.fixtureHostname,
    state: 'STATIC_VALIDATED', routability: 'UNKNOWN', certification: 'NOT_ELIGIBLE', accountRoute: 'ACCOUNT_REQUIRED',
    source: { acceptedEvidenceManifestId: `synthetic-${kind}-${ref}`,
      manifestHash: digest(Buffer.from(`fixture-manifest:${kind}:${ref}`)), snapshotHash: digest(Buffer.from(`fixture-snapshot:${kind}:${ref}`)),
      aggregatePackageHash: digest(Buffer.from(`fixture-package:${kind}:${ref}`)),
      packages: [{ id: `synthetic-fixture-${kind}-${ref}`, packageHash: digest(Buffer.from(`fixture-contract:${kind}:${ref}`)) }],
      promptVersion: 'accepted-evidence-vnext-candidate-v1', attemptOrdinal: 1 },
    entrypoints: { register: `${origin}/register`, login: `${origin}/login`, placement: `${origin}/settings/profile` },
    routes,
    ...(email ? { emailVerification: { shapes: ['MAGIC_LINK'] } } : {}),
    unresolvedStages: ['PUBLIC_VERIFICATION'],
    proof: { accountProven: false, placementPersisted: false, publicEvidenceId: null }, repair: { used: 0, max: 1 },
  };
  const candidateHash = `sha256:${digest(Buffer.from(stableSerialize(body)))}`;
  const candidateRef = `adapter-candidate-draft:${digest(Buffer.from(stableSerialize({ ...body, candidateHash })))}`;
  return { ...body, candidateRef, candidateHash };
}
module.exports = { candidateFor, stableSerialize, packagedRequire };
