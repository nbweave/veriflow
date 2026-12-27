'use strict';
// SYNTHETIC HARNESS INPUT only (existing-account scenario): the approved exact KNOWN adapter for the controlled fixture
// and the fixed names of the synthetic proof material. Never writes any account, credential, proof or placement fact.
//
// The adapter is the vnext-semantic-adapter/v1 shape the product's own parseVNextSemanticAdapter accepts (checked at
// provisioning): entrypoints register/login/placement on https://fixture.example.test, REGISTRATION (present so the run
// shows that a route ABLE to register still registers nothing under the proof or the existing-account placement), LOGIN
// (USERNAME + PASSWORD + submit, the fixture's "Username or email" form) and PLACEMENT (PLACEMENT_CONTENT into the bio +
// submit). Adapter, version, binding and VNextAdapterApproval are written directly by provision-base.cjs (disclosed
// seam: the product's registry approval needs a recorded research run with verified public evidence, which this
// harness does not fabricate).
const crypto = require('node:crypto');

const PROOF_RESOURCE_PATH = '/synthetic/authenticated-subject';
const action = (tool, derivedIntent, valueRef, semanticFamily) => ({ tool, derivedIntent, valueRef, semanticFamily });

function sortValue(value) {
  if (Array.isArray(value)) return value.map(sortValue);
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map(key => [key, sortValue(value[key])]));
  return value;
}
const canonicalDigest = value => crypto.createHash('sha256').update(JSON.stringify(sortValue(value))).digest('hex');

function adapterContractFor(c) {
  const origin = `https://${c.fixtureHostname}`, ref = c.sourceCommit.slice(0, 12);
  const body = {
    schemaVersion: 'vnext-semantic-adapter/v1', exactDomain: c.fixtureHostname,
    candidateRef: `adapter-candidate:elk-existing-account-${ref}`, publicEvidenceId: `public-evidence:elk-existing-account-${ref}`,
    entrypoints: { register: `${origin}/register`, login: `${origin}/login`, placement: `${origin}/settings/profile` },
    routes: {
      REGISTRATION: [action('FILL', 'NON_MUTATING_CONTROL', 'USERNAME', 'FIELD:USERNAME'), action('FILL', 'NON_MUTATING_CONTROL', 'EMAIL', 'FIELD:EMAIL'),
        action('FILL', 'NON_MUTATING_CONTROL', 'PASSWORD', 'FIELD:PASSWORD'), action('FILL', 'NON_MUTATING_CONTROL', 'PASSWORD_CONFIRMATION', 'FIELD:PASSWORD_CONFIRMATION'),
        action('CHECK', 'NON_MUTATING_CONTROL', null, 'CONSENT:TERMS'), action('CLICK', 'REGISTRATION_SUBMIT', null, 'COMMIT:REGISTRATION')],
      LOGIN: [action('FILL', 'NON_MUTATING_CONTROL', 'USERNAME', 'FIELD:USERNAME'), action('FILL', 'NON_MUTATING_CONTROL', 'PASSWORD', 'FIELD:PASSWORD'),
        action('CLICK', 'LOGIN_SUBMIT', null, 'COMMIT:LOGIN')],
      PLACEMENT: [action('FILL', 'NON_MUTATING_CONTROL', 'PLACEMENT_CONTENT', 'FIELD:PLACEMENT_CONTENT'), action('CLICK', 'PLACEMENT_WRITE', null, 'COMMIT:PLACEMENT')],
    },
  };
  return { ...body, contractHash: `sha256:${canonicalDigest(body)}` };
}

/** The product's own opaque project account reference (projects/project-account-capability.ts), from the image under
 * test: the operator derives it from the credential id the intake returned. */
function projectAccountRef(credentialId) {
  return require('/app/apps/api/dist/src/projects/project-account-capability.js').projectAccountRef(credentialId);
}

module.exports = { PROOF_RESOURCE_PATH, adapterContractFor, projectAccountRef, canonicalDigest };
