# Synthetic email-link service (W1 harness)

Test infrastructure for proving the product's EMAIL_REQUIRED magic-link path against a **real** mail hop instead of
in-process doubles. Nothing here is a product component, and nothing here talks to a real mail provider, inbox,
domain or network outside loopback / a test-owned internal network.

Stage W1a provides the synthetic mail server, its per-run PKI and a host conformance test against the product's real
IMAP readers. Stage W1b adds the full-service stack: harness images built from one committed source, one disposable
namespace per scenario, provisioning, the positive EMAIL_REQUIRED + LINK journey and the NoMail control (section
"Full-service harness (W1b)" below). Stage W1c adds the negative controls (section "Negative controls (W1c)").

## Files

| File | What it is |
| --- | --- |
| `mail-server.mjs` (+ `.d.mts`) | Synthetic SMTP + implicit-TLS IMAP server and metadata-only oracle. Node built-ins only (`node:net`, `node:tls`, `node:crypto`, `node:fs`); no npm dependency. Runs on host Node 22 and in the pinned `node:24-bookworm-slim` image. Library (`startSyntheticMailServer`) and CLI. |
| `pki.mjs` (+ `.d.mts`) | Per-run synthetic CA + server leaf via the host `openssl` (P-256, 1 day, `execFile`, no shell). Issues only `*.test` names (or `localhost`). Library and CLI. |
| `../../../apps/integration-tests/email-link-service/mail-server.conformance.test.ts` | Vitest host conformance test (no Docker, no PG). |
| `../../../apps/integration-tests/email-link-service/product-imap-reader.child.ts` | Child process that runs the product's real readers with the synthetic CA as its only extra trust anchor. |

## Declared synthetic seams

Every seam is listed here and nowhere else may anything be substituted.

1. **Synthetic mail server** (`mail-server.mjs`) stands in for an external mailbox provider. It is explicitly
   synthetic: it serves only mailboxes from a runtime-generated users file and only the commands below.
2. **Synthetic PKI** (`pki.mjs`): a throwaway CA per run. Trust is given to the product process only through
   `NODE_EXTRA_CA_CERTS=<synthetic ca.crt>`. Certificate verification is never disabled and no TLS option is
   overridden; imapflow verifies the chain and the host name (`servername` = the configured IMAP host).
3. **Synthetic resolver, host test only** (`product-imap-reader.child.ts`): `dns.lookup` in the child maps exactly the
   names in `CHILD_SYNTHETIC_HOSTS` (here `imap.mail.veriflow.test`) to a `127.x` address and refuses every other
   name with `ENOTFOUND`. It stands in for the compose network's DNS alias and also guarantees no real host can be
   resolved. IP literals are untouched (used by the host-name-mismatch negative).
4. **Row source, host test `backend` job only**: `ProductionImapActivationBackend` makes two Prisma reads
   (`emailAccount.findUnique`, `registrationMailReservationLifecycle.findUnique`); the child answers them from the
   job's synthetic rows. All backend logic (lineage checks, `readSecret`, `resolveImapSettings`, poll, auth
   confirmation) is the product's.
5. **Mailbox secret with `imapHost`/`imapPort`** (assessment G4): the product's mailbox import cannot set an IMAP
   host, so the test writes the `emails` secret with the product's own `upsertSecret` into a private `SECRETS_DIR`.
   In W1b the same augmentation is a disclosed harness write (lead decision): `augment-mailbox-secret.cjs`.
6. **W1b provisioning rows written directly** (no product route exists for them, same as the accepted NoMail
   baseline): the first operator `User` (bcryptjs hash of a run-generated password), the fixture `Site`, its
   `SitePermissionEvidence` and one approved `VNextAdapterCandidateDraft` (validated by the product's own
   `parseVNextAdapterCandidateDraft`). The mailbox itself goes in through the product's `POST /api/emails/import`.
7. **W1b fixture oracle wrapper** (`fixture-oracle.cjs`): the unchanged fixture server (`apps/fixture/dist`) behind a
   request listener that counts writes and `/verify` reads, caps each write at one (as the NoMail wrapper did), holds the
   first registration page read 500 ms for the observer, and writes a metadata-only oracle.
8. **W1c replay variant only: the driver acts once as a replaying worker.** `run-scenario.sh` writes the run's
   synthetic `WORKER_CALLBACK_TOKEN` into the private run dir (`private/worker-callback-token`, 0600) for `replay`
   only, and the driver (`run-email-link.cjs`, `r.workerCallbackToken()`) uses it to call the worker-only
   verification-artifact wait and consume endpoints a second time for the already consumed artifact, through the real
   API. It records only the HTTP status, a sanitized message code and the row/oracle deltas, never the token. In every
   other variant no harness process holds worker authority.

No synthetic model endpoint is used: the complete candidate's approved LOGIN route made the fresh login model-free
(assessment R1/G11 falsified in the full-service run; `AI_PROVIDER_ENABLED=false`, model cost rows 0).

Not stubbed, anywhere: product orchestration, `ProductionMailBroker`, the IMAP backend, `findVerificationOnce`,
`pollImapForSprint500Verification`, imapflow, mailparser, the fixture's registration handler and its SMTP client
(`deliverFixtureMail`).

## Protocol surface

SMTP (plaintext; for loopback or an `internal: true` network only): `EHLO`/`HELO`, `MAIL FROM`, `RCPT TO` (only
configured addresses and aliases, else `550 5.1.1`), `DATA` with dot-unstuffing, `RSET`, `NOOP`, `QUIT`; anything else
`502`. No AUTH, no relay.

IMAP (implicit TLS, min TLS 1.2), capability `IMAP4rev1 AUTH=PLAIN` (so imapflow skips ID, NAMESPACE, ENABLE and
COMPRESS and falls back to `LIST "" ""` for the namespace): `CAPABILITY`, `NOOP`/`CHECK`, `LOGOUT`, `LOGIN` (quoted or
literal strings), `AUTHENTICATE PLAIN` (with or without initial response), `LIST`/`LSUB` (INBOX only, `LIST "" ""`
answers the hierarchy delimiter), `SELECT`/`EXAMINE` (FLAGS, PERMANENTFLAGS, EXISTS, RECENT, UIDVALIDITY, UIDNEXT,
READ-WRITE/READ-ONLY), `SEARCH`/`UID SEARCH` (`ALL`, `SINCE`/`BEFORE`/`ON` on the UTC internal date, `UID <set>`,
sequence sets, optional `CHARSET`), `FETCH`/`UID FETCH` (`UID`, `FLAGS`, `INTERNALDATE`, `RFC822.SIZE`, `ENVELOPE`,
`BODY[]`, `BODY.PEEK[]`, `RFC822`, `BODY[HEADER]`, `BODY.PEEK[HEADER]`, `RFC822.HEADER`, macros `ALL`/`FAST`),
`CLOSE`/`UNSELECT`. Everything else is `BAD`. The message stored is exactly the DATA payload (dot-unstuffed);
INTERNALDATE is the receipt time.

Bounds (defaults in `DEFAULT_LIMITS`): 32 connections, SMTP line 4096 B, message 512 KiB, 8 recipients, 200
commands per SMTP session; IMAP line 8192 B, literal 64 KiB, 2000 commands per session, 3 auth failures per session
then `BYE`; 200 messages per mailbox; 60 s idle timeout; 10 min session lifetime; TLS handshake 10 s.

Scenarios (`MAIL_SCENARIO`): `normal` (default); `drop` (SMTP accepts with 250, nothing is stored; counted as
`messagesDropped`); and, for W1c, three scenarios that alter only the first accepted message and are counted in the
oracle (`scenarioApplied` / `scenarioMisses`): `wrong-recipient` (stored in the envelope recipient's mailbox with a
`To:` header naming another synthetic address), `backdate` (`Date:` header 2 h before receipt; INTERNALDATE stays the
receipt time) and `duplicate-distinct` (a second copy, with a new `Message-ID`, whose link carries a token that differs
from the original only in its digits; see below). The host conformance test runs the product's real strict reader
against each.

### `duplicate-distinct`: why the copy's token is derived, not drawn (W1-FLAKE)

The product counts a link as a candidate only from the token's content: its token-evidence rule
(`isCandidateRouteSecretValue`, `apps/api/src/worker/sprint500-email-activation.service.ts:969-1000`: length, entropy,
timestamp, a lower-case run of 8, word dominance, word pieces) and the route keywords it reads over the whole path and
query, token included (`verificationEvidencedUrl`, `:1180-1185`: a token holding `reset`, `forgot` or `recover` makes
the link a password-reset one); both are applied per link at `:856`. A refused link is no candidate, so a mail pair
with one refused link is not ambiguous: the strict classifier issues the other link (`:690-691`). The copy's token
used to be a fresh random draw over `[A-Za-z0-9_-]`, and the product refused about 2-3% of those draws (deterministic 100,000-seed harness: 3.3% with a
fixture-shaped original, 2.0% of copies with a base64url(32) original), so the conformance case got a `link` instead of
`ambiguous` at random. The conformance test's own original, base64url of 32 random bytes, was a second source (about
2% refused; then neither link is a candidate).

`forgeDuplicateToken` now moves each digit 1-9 to the next one (9 to 1) and keeps every letter, `0`, `_`, `-`, `.`, `~`
and percent escapes. That keeps the length, the character-count distribution (so the entropy), every letter (so the
lower-case runs, word readings and keywords), the digit positions and pure-hex status: the product answers the same for
both tokens, so a credible original always yields two distinct candidates. The numeric value of an all-alphanumeric run
changes, but no run that clears the rule's floors reads as a timestamp: a time within 50 years in s/ms/us/ns has at most
12 significant base-36, 16 hex or 19 decimal digits, so a run of 20+ characters (32+ hex digits) would be mostly
leading zeros and fall below the entropy floor (at most 3.12 bits against 3.5; under 3.0 against 3.0 for pure hex);
the ISO-8601 basic form depends only on digit positions, which stay. A token with no digit 1-9 outside an escape is a
counted miss (`scenarioMisses`). The test mails a fixture-minted token (`mintVerificationLinkToken`, which always
clears the bar and always holds digits). Unit checks in `mail-server.conformance.test.ts` run the scenario's copy step
and the real strict classifier over seeded tokens.

Product observation (not changed, outside the harness): because candidacy is read from token content, two genuine
verification mails of one site where one token is refused (a lower-case or word-like token, or one containing `reset`)
are not reported ambiguous; the strict route issues the other link. This follows from the documented coverage limits
of the token-evidence rule (`:945-954`), not from the harness.

## Users file and secrets

`MAIL_USERS_FILE` is JSON `{ "mailboxes": [ { "address", "username"?, "password", "aliases"? } ] }`, generated at run
time with synthetic values only, mode `0600` (a group/other-readable file is refused). Passwords are hashed at load
(sha256, compared with `timingSafeEqual`) and never logged. The TLS key file must also be `0600`. Mail to an alias
is stored in the owning mailbox with its original `To:` header (a realistic catch-all/alias copy: the product must
not admit it for the mailbox's own address).

## Oracle

`MAIL_ORACLE_FILE` (written atomically: temp file + rename) and `oracle()` hold counts only:
`smtp.{connections,messagesAccepted,messagesDropped,recipientsRejected,sizeRejected,mailboxFull,protocolErrors,lineTooLong,deliveriesPerRecipient}`,
`imap.{connections,tlsFailures,protocolErrors,lineTooLong,literalTooLarge,loginsFailedUnknownUser,perUser}` with
per-user `sessions, loginOk, loginFailed, list, selects, searches, fetchCommands, messagesFetched, logouts`, and
`mailboxes[*].messages`. Every address or user name appears only as `oracleKey()` = sha256 of the lower-cased value.
Never bodies, subjects, links, tokens or passwords. The conformance test asserts this on the written file.

## CLI (for W1b)

```sh
node infra/test/email-link-service/pki.mjs <new-0700-dir> imap.mail.veriflow.test   # prints paths + fingerprints
MAIL_TLS_KEY_FILE=... MAIL_TLS_CERT_FILE=... MAIL_USERS_FILE=... MAIL_ORACLE_FILE=... \
MAIL_BIND_HOST=0.0.0.0 MAIL_SMTP_PORT=2525 MAIL_IMAP_PORT=993 MAIL_SCENARIO=normal \
  node infra/test/email-link-service/mail-server.mjs                                  # prints one ready line (ports only)
```

`pki.mjs` needs `openssl`, so run it on the host (the slim node image has no `openssl` binary) and mount the outputs.
In a container the users file and key must be readable by the server's user and still `0600`.

## Host conformance test

Exact command (the unit-lane form; clean environment, serial):

```sh
env -i PATH="$PATH" HOME="$(mktemp -d)" TMPDIR="$(mktemp -d)" LANG=C.UTF-8 LC_ALL=C.UTF-8 TZ=UTC CI=1 NODE_ENV=test \
  node node_modules/vitest/vitest.mjs run --config vitest.config.ts --maxWorkers=1 --no-file-parallelism \
  apps/integration-tests/email-link-service/mail-server.conformance.test.ts
```

Prerequisites: workspace install, `pnpm prisma:generate`, `pnpm --filter @veriflow/shared build`, `openssl` on PATH.
No Docker, database, API/worker build or browser. About 30 s. The file is listed in the `unit` lane of
`scripts/offline-verify/suites.json`.

What it proves, through real product code only:

- the fixture's real registration (`POST /register` on the in-process fixture with email verification on) sends its
  real verification mail through `deliverFixtureMail` to the synthetic SMTP;
- `ProductionImapActivationBackend.waitForVerification` (strict candidate rules, reservation hosts
  `fixture.example.test`) and the plain `readSecret` + `resolveImapSettings` + `pollImapForSprint500Verification`
  sequence read it over verified TLS from `imap.mail.veriflow.test` and return `kind: "link"` whose sha256 equals
  the fixture's stored link; following that link verifies exactly that fixture account;
- `PlatformMailboxHealthService.probe` is `true` with the right password and `false` with a wrong one;
- negatives: wrong password -> LOGIN refused, nothing selected/searched/fetched, no link; untrusted CA (unrelated
  synthetic CA, or none) -> `imap_tls_failed`; right CA but the server dialled by IP -> `imap_tls_failed` (host name
  is verified); a freshness bound two days ahead -> server-side `SEARCH SINCE` returns nothing and nothing is
  fetched; mail delivered to an alias of the polled mailbox -> fetched but never admitted (strict: no message;
  legacy: `recipient_mismatch`; backend: timeout);
- protocol bounds, dot-transparency, the `drop` scenario, users-file mode refusal and oracle privacy.

Mutation evidence (each mutation of `mail-server.mjs` makes the test fail): SEARCH ignoring SINCE, accepting any
password, not delivering aliases, serving headers instead of the full message, skipping dot-unstuffing.

## Full-service harness (W1b)

### Files

| File | What it is |
| --- | --- |
| `build-images.sh` | Builds the harness images from ONE explicit commit: fresh clone detached at the commit (clean before and after), `pnpm install --frozen-lockfile --offline`, prisma generate, shared/API/worker/fixture builds, then `docker build --pull=false --network=none` with the commit's own Dockerfiles. Writes an evidence JSON with source commit + tree, product subtree ids, build-output digests, base ids, the deb sha256, the browser executable digests and the ACTUAL image ids. Refuses to re-tag an image from another commit. |
| `Dockerfile.app` (+ `.dockerignore`) | API + driver image: the pinned Playwright base plus the host-built `/app` tree (workspace `node_modules`, shared/API/worker `dist`, Prisma schema). No package manager, no network. |
| `Dockerfile.worker` | Worker derivative of the app image: Ubuntu noble's official `libnss3-tools` 2:3.98-1ubuntu0.3 `.deb` (downloaded on the host, sha256 `0bb79191...` = signed archive index), `dpkg -i`, `USER pwuser`. |
| `Dockerfile.fixture` (+ `.dockerignore`) | The fixture: pinned `node:24-bookworm-slim` plus host-built `apps/fixture/dist`. |
| `compose.yml` | One namespace (`elk` + 8 hex): postgres, redis, mail (W1a server, read-only rootfs, no caps), fixture (wrapped by `fixture-oracle.cjs`), fixture-tls (Caddy `tls internal`, pinned IPv4, alias `fixture.example.test`), api (`dist/src/main.js`), worker (`dist/main.js`, `infra/test/isolated-e2e/worker-entrypoint.sh` unchanged, seccomp `infra/security/playwright-seccomp.json`, caps as the NoMail baseline, drops to uid 1001), and profile-gated one-shots `driver` and `secret-augment`. One `internal: true` network, RFC1918 /24, no host ports, `pull_policy: never`. |
| `run-scenario.sh` | Runs ONE scenario in ONE fresh namespace and tears it down. Refuses a dirty tree; exports the harness from HEAD with `git archive`; checks that every image tag still names the recorded id and revision and that the product subtrees of the image commit equal HEAD's; generates synthetic secrets (0700 dirs), the per-run mail PKI and the run contract (`run.json` + sha256); applies all migrations with `psql -v ON_ERROR_STOP=1` (no inherited migrate/seed command); provisions; starts API, then worker; execs the observer as uid 1001; runs the driver; records host-side container/image binding, stages evidence privately and publishes it only through `scan-evidence.py`, and per-resource cleanup (also from an INT/TERM/EXIT trap before the normal teardown); deletes the run dir and records whether it is observed gone (non-zero exit if not); refuses to start without a free /24. |
| `runtime.cjs`, `candidate.cjs` | Shared helpers (run contract, bounded reads, DB identity) and the approved candidate (hashes via the product's `stableSerialize`). |
| `provision-base.cjs` | DB-only provisioning (seam 6) with API and worker stopped; refuses a non-empty DB. |
| `provision-mailbox.cjs` | `POST /api/auth/login` + `POST /api/emails/import` (operator); checks the product wrote exactly one `EmailAccount` with health NOT pre-seeded. |
| `augment-mailbox-secret.cjs` | Seam 5 (G4): adds `imapHost`/`imapPort`/`imapSecure` to that one record with the product's `upsertSecret`; checks mode 0640 / gid 1001. |
| `fixture-oracle.cjs` | Seam 7. |
| `observe-worker.cjs` | `/proc` + NSS observer (uid 1001): browser and worker uid 1001, no forbidden sandbox/TLS flags, renderers `Seccomp: 2` and `NoNewPrivs: 1`, `cert9.db` opened, the NSS row `veriflow-fixture-ca C,,`, the executable digest recorded at image build, and the browser -> worker loopback proxy -> pinned fixture IPv4:443 sockets. |
| `run-email-link.cjs` | The driver (both scenarios). |
| `evidence-policy.cjs` | The driver's evidence allowlist (`safeFields`: no secret/link/token/code key, no URL, no OTP-shaped value; `...Url` keys reduced to their origin) and the exact work-kind sequence per scenario. Unit-tested in `harness-hygiene.test.ts`. |
| `scan-evidence.py` | Publication scan (see "Running it"): counts the run's generated secrets in every staged evidence file, the service logs and the down log; publishes only clean staged files. Unit-tested with canaries in `harness-hygiene.test.ts`. |
| `controls.cjs` | W1c: sanitized control facts from the terminal durable snapshot plus both oracles (`extractFacts`), the fact-only `EMAIL_VERIFIED` / `VERIFIED_PUBLIC` derivation (`classify`) and the per-variant checks (`checkControl`, `checkReplay`). |
| `collect-control-facts.py` | W1c: copies the facts of passing runs (run, driver and observer exit 0) with provenance into `evidence/W1c-facts/`; refuses secret-shaped content. |

### Scenarios

- `email-link`: fixture `FIXTURE_EMAIL_VERIFICATION=true`, delivery to `mail:2525`; `VNEXT_MAILBOX_INVENTORY_PREPAID=true`;
  the API trusts the per-run mail CA through `NODE_EXTRA_CA_CERTS` only; COMPLETE candidate with
  `emailVerification.shapes = ['MAGIC_LINK']` (REGISTRATION fills USERNAME, EMAIL, PASSWORD, PASSWORD_CONFIRMATION;
  LOGIN USERNAME + PASSWORD; PLACEMENT fills PLACEMENT_CONTENT into the bio); project target link `linkFormat:
  anchor_html`, anchor `Synthetic Anchor` (the fixture renders the product's `<a href="...">text</a>` as one anchor
  element; no fixture change needed). `FULFILLMENT_EMAIL_VERIFICATION_MAX_POLLS` is the product default.
- `nomail`: the accepted NoMail control shape (USERNAME-only registration, WEBSITE placement, no `emailVerification`,
  fixture email off, `VNEXT_MAILBOX_INVENTORY_PREPAID=false`, no mailbox imported). The mail server still runs; its
  oracle must show zero SMTP and IMAP traffic.
- `ELK_VARIANT=red-no-mail-ca` (email-link only): identical, except the API is NOT given the mail CA. Used as the RED
  that shows the journey depends on the real verified TLS IMAP hop.

### What the driver asserts (fixed failure codes, no values printed)

Before: only the provisioned rows exist (20 run/account/mail/placement models are zero), the mailbox health is unset,
queues are quiet, fixture and mail oracles are empty and match the scenario. Then, through the real API: health and
build commit, ready (`livePlacementReady`), login/me, project, domain-batch preview (one `CANDIDATE` row whose routeRef
is the candidate hash, the requested anchor, no blockers) and start. Polls READ ONLY snapshots until the attempt is
TERMINAL, then:

- attempt `VERIFIED_PUBLIC`, `accountProven`, exactly 1 registration submit and 1 placement write, 0 operator
  interventions, bound to the candidate id/ref/hash; `PlacementEvidence` `vnext_anonymous_browser` `verified` with
  `matchedAssertions.targetUrl` and (email) `anchor === 'Synthetic Anchor'`; one `PERSISTED` `PlacementAttempt` whose
  `mutationIntentId` is the `PLACEMENT_WRITE` intent; legacy `Placement` 0; model cost rows 0;
- work kinds (email) exactly `OBSERVE_CURRENT_STATE, REGISTER, VERIFY_EMAIL, CLEAN_LOGIN, PLACE, VERIFY_PUBLIC`, each
  requested once, claimed and settled by the same worker id and generation, with real `active` and `completed` BullMQ
  events for its job; (nomail) exactly `OBSERVE_CURRENT_STATE, REGISTER, CLEAN_LOGIN, PLACE, VERIFY_PUBLIC` in that
  order (the sequence every recorded NoMail run showed; an extra, missing or reordered work fails
  `ELK_WORK_KINDS_NOMAIL`; `evidence-policy.cjs` `workKindsExact`), with the ported per-kind checks for
  REGISTER/PLACE/VERIFY_PUBLIC;
- registration settlement `verificationRequired` true and session `PENDING` (email) / false and `NOT_REQUIRED` (nomail);
- (email) mutation intents exactly `REGISTRATION_SUBMIT, EMAIL_VERIFICATION_SUBMIT, LOGIN_SUBMIT, PLACEMENT_WRITE`,
  none open; `CLEAN_LOGIN_COMPLETED` bound to the `LOGIN_SUBMIT` intent and `PlatformAccount.cleanLoginPassed`;
  `EMAIL_VERIFICATION_COMPLETED` for the VERIFY_EMAIL work; artifact ISSUED/CLAIMED/CONSUMED exactly once each, bound
  to the run, the VERIFY_EMAIL work, the `EMAIL_VERIFICATION_SUBMIT` intent (SETTLED) and the reservation lifecycle
  (`CONSUMED`, consumedAt set); one lease + allocation receipt and one reservation receipt (domain and sole allowed
  host `fixture.example.test`) on the imported mailbox, whose health is `READY` for its current secretRef (set by the
  product's own probe during the run); one site credential on that mailbox;
- fixture oracle: one user whose address hash is the allocated mailbox, 1 register, 1 login, 1 profile write (all 303),
  0 rejected writes, exactly 1 `GET /verify`, the one link record consumed and the user email-verified, the bio holding
  the href and anchor text; fixture `/health` `outboundEmailFailures` 0;
- mail oracle: exactly 1 SMTP message accepted, to the allocated recipient only; IMAPS logins >= 2 (allocation health
  probe + poll), 0 login failures, >= 1 SEARCH and >= 1 message fetched, 0 TLS failures, no other mailbox user;
  (nomail) zero SMTP and IMAP connections;
- independent anonymous HTTPS GET of the public profile with normal CA validation against the Caddy root, pinned to the
  fixture IPv4: exactly one anchor with the exact href, and its text is exactly `Synthetic Anchor` (and only one anchor
  carries that text);
- the observer proof (above) for this worker image and the same fixture CA; queues quiet; `GET /api/placements`
  projection; logout; revoked token -> 401.

`EMAIL_VERIFIED` is derived only from durable rows plus the fixture oracle: `CONFIRMED_BY_LINK` iff the VERIFY_EMAIL
settlement is `EMAIL_VERIFICATION_COMPLETED`, the lifecycle is `CONSUMED`, the e-mail intent is `SETTLED`, and the
fixture shows the link consumed once and the user verified. `VERIFIED_PUBLIC` is reported separately. There is no
product API read projection for EMAIL_VERIFIED (G5, open).

### Running it

```sh
# 1. images (heavy slot wrappers are the machine's; set them or leave unset to run directly)
ELK_HEAVY=<with-heavy-slot> ELK_API_BUILD=<with-api-build> \
  infra/test/email-link-service/build-images.sh <commit> <work-dir> <libnss3-tools .deb> <images.json>
# 2. one scenario per fresh namespace, under the single service-fixture lock
<with-service-fixture> infra/test/email-link-service/run-scenario.sh email-link <images.json> <runs-root> <evidence-root>
<with-service-fixture> infra/test/email-link-service/run-scenario.sh nomail     <images.json> <runs-root> <evidence-root>
ELK_VARIANT=red-no-mail-ca <with-service-fixture> infra/test/email-link-service/run-scenario.sh email-link ...
# W1c: missing-mail | a2 | wrong-recipient | stale | ambiguous | uncertain | replay (see "Negative controls (W1c)")
ELK_VARIANT=wrong-recipient <with-service-fixture> infra/test/email-link-service/run-scenario.sh email-link ...
# 3. sanitized facts of passing runs, for negative-controls.test.ts
python3 -I infra/test/email-link-service/collect-control-facts.py infra/test/email-link-service/evidence/W1c-facts <run-evidence-dir>...
```

The `.deb` is fetched on the host with `apt-get download libnss3-tools` (a private `Dir::State::Lists` works) and must
match the pinned sha256. `ELK_DEBUG_ERRORS=1` adds stack traces of unexpected (non-check) errors to the driver-role
task output and the observer output (recorded as `scenario.json` `debugErrors`); both are captured privately and are
published or shown only after the scan below found nothing in them. A failed run keeps its service logs privately
next to the run root (0700) for diagnosis; evidence never holds service logs.

**Publication scan.** Every evidence file is first staged in a private 0700 dir inside the run dir.
`scan-evidence.py` (exported from the harness commit, like everything else the run executes) builds the run's own
generated-secret list from the run dir (operator and mailbox passwords, fixture session secret, every value of the
service env files including the bare PostgreSQL password, the worker callback token, the fixture store's link tokens,
session ids and password hashes, the mail TLS key) and counts each value and the `token=` pattern in every staged
file, in the service logs and in the compose down log. Only staged files with zero hits are copied into the evidence
dir; any other file is withheld and the run fails. `log-scan.json` lists the counts per file and what was published
or withheld (names and counts only). The driver-role task output (`task-output.log`: provision, augment and driver
stdout/stderr) is printed to the operator only after it was published clean.

**Interruption.** Steps run as waited-for children, and a trap on INT, TERM and EXIT tears down this run's own
namespace (`docker compose -p <ns> down -v --remove-orphans`) when the normal teardown has not started: it stops the
step's and the observer's process trees, counts what remains under `<ns>-`, deletes the run dir (secrets included)
and writes `cleanup.json` with `teardownPath: "trap"`, `interrupted` (`SIGINT`/`SIGTERM` or null) and `exitStatus`.
Nothing staged is published on that path. Once the normal teardown starts, INT/TERM are ignored until it ends.
`harness-hygiene.test.ts` interrupts the real script (fake `docker` on PATH, no daemon) to hold this.

Exit 0 only if the driver and the observer passed, the publication scan withheld nothing, teardown left 0
containers, networks and volumes of the namespace, and the run dir is observed gone after its removal. Evidence per
run: `result.json`, `durable-summary.json`, receipts, `run.json`, `containers.json` (each container's actual image id
vs the recorded one), `fixture-oracle.json`, `mail-oracle.json`, `worker-proof.json`, `observer.log`,
`task-output.log`, `failure-codes.txt`, `migrations.sha256`, `log-scan.json` (secret and token-pattern counts per
service log and per staged file, published and withheld file names), `steps.tsv`, `scenario.json`, `cleanup.json`.

### Recorded W1b runs

`evidence/W1b-summary.json` (no secrets) records the image build (source commit, product subtree ids, actual image
ids, base ids, deb and browser digests) and five local runs on those images: the positive `email-link` journey and the
`nomail` control twice each (all exit 0: EMAIL_VERIFIED `CONFIRMED_BY_LINK` / `NOT_REQUIRED`, VERIFIED_PUBLIC true,
~31 s of journey each, every product container on its recorded image id, no host ports, 0 secret hits in logs,
teardown left 0 containers/networks/volumes) and the `red-no-mail-ca` RED (mailbox health `UNAVAILABLE`, the synthetic
server saw one TLS failure, REGISTER stopped `registration-resource-no-claimable-mailbox`, 0 submits, no artifact,
driver failed `ELK_ATTEMPT_NOT_VERIFIED_PUBLIC`). These are local runs, not the accepted cloud receipt.

## Negative controls (W1c)

Every control runs the same full-service stack as the positive journey: one fresh `elk<8hex>` namespace, the same
images (`elk-*:baseline`), the same COMPLETE candidate, the same pre-checks and the same observer.
Only the variant knobs below differ. They are pinned in `run.json`; `runtime.cjs` refuses a knob that does not belong
to the variant, and the driver re-checks them against both oracles, so a control that silently ran as the positive
case fails. No product code, mail broker, IMAP backend or worker code is stubbed; there is no model endpoint (the
journey is model-free, R1 falsified in W1b).

| `ELK_VARIANT` | Fixture (existing options; no fixture change) | Mail server scenario | Worker `MAX_POLLS` |
| --- | --- | --- | --- |
| `missing-mail` | `FIXTURE_EMAIL_DELIVERY=false`, `..._PENDING_LOGIN_LINK=true`, no login before verification | `normal` | product default (3) |
| `a2` | `FIXTURE_EMAIL_DELIVERY=false`, `..._PENDING_LOGIN_LINK=true`, `..._LOGIN_BEFORE_VERIFY=true` | `normal` | **1** (W1-fix lead revision, disclosed: under the default the reservation ends before the probe, see `missing-mail`) |
| `wrong-recipient` | default | `wrong-recipient` | **1** (lead decision, disclosed) |
| `stale` | default | `backdate` | product default (3) |
| `ambiguous` | default | `duplicate-distinct` | **1** (lead decision, disclosed) |
| `uncertain` | `FIXTURE_EMAIL_VERIFICATION_REDIRECT_ORIGIN=https://elsewhere.veriflow.test`: the valid link is bounced to another origin and nothing is verified | `normal` | product default (3) |
| `replay` | default (the positive journey), then a second start and a second use of the consumed artifact | `normal` | product default (3) |

`controls.cjs` turns the terminal READ ONLY snapshot and both oracles into sanitized facts (`control-facts.json`:
codes, counts and statuses only) and derives `EMAIL_VERIFIED` and `VERIFIED_PUBLIC` from those facts, never from the
variant name. `CONFIRMED_BY_LINK` needs every sign at once: an `EMAIL_VERIFICATION_COMPLETED` settlement, a `SETTLED`
e-mail intent, exactly one artifact issued, claimed and consumed, a `CONSUMED` reservation lifecycle, and the fixture's
link consumed once with the user verified. Anything less is a `NOT_CONFIRMED_*` label named after the product's own
stop. Every negative control also asserts from durable rows: one terminal attempt, one registration submit and one
fixture user (no second registration); every work settled exactly once; no `EMAIL_VERIFICATION_COMPLETED` and no
`VERIFIED` account state; the fixture user unverified and no fixture verification consumed; the mailbox `READY` by the
product's own probe; 0 model cost rows and 0 legacy placements; unless the variant dispatches the link, 0 artifact
events, no `EMAIL_VERIFICATION_SUBMIT` intent, 0 `GET /verify` and the reservation not `CONSUMED` (for `uncertain` the
reservation must stay unconsumed as well); no mutation intent left `PREPARED`, `DISPATCHED` or
`RECONCILIATION_REQUIRED` (the positive driver's open set); and never `CONFIRMED_BY_LINK` or a full e-mail success.

The missing-mail family (`missing-mail`, `a2`, `wrong-recipient`) has two branches. `BUDGET_SPENT_LOGIN_PROBE`: exactly 7
no-mail waits, then one CLEAN_LOGIN probe whose outcome is recorded durably: refused (`login:401`, the LOGIN_SUBMIT
intent settled `EFFECT_ABSENT`, attempt not account-proven, final stop
`fresh-login-effect-absent-after-missing-verification-mail`) or, for `a2`, proven (`login:303`, `CLEAN_LOGIN_COMPLETED`,
LOGIN_SUBMIT settled `CLEAN_LOGIN_COMPLETED`, attempt account-proven, PLACE follows; the label stays
`NOT_CONFIRMED_A2_FALLBACK` and never a full e-mail success even when the account is placed). `RESERVATION_ENDED_BEFORE_PROBE`
(allowed for `missing-mail` only): 6 no-mail waits, then the 7th stops `verification_reservation_ended`, and the
product's own reservation lifecycle is `EXPIRED` (written only once `expiresAt <= now`); an early end (fewer waits) or a
cancelled/active reservation fails.

`apps/integration-tests/email-link-service/negative-controls.test.ts` (unit lane) checks the harness PREDICATES
against facts recorded on the base product (synthetic baseline); it does not exercise the product and stays green whatever
the product does now. Only a full-service re-run on rebuilt images (the lead's integrated run) is evidence for an
integrated product. It runs every recorded run's facts (`evidence/W1c-facts/*.json`, collected only from runs that
exited 0) through every variant's check: each run passes only its own check and reproduces its recorded label; one
injected success leak (completed verification, `VERIFIED` state, verified fixture account, consumed fixture record,
extra consumed artifact, `CONSUMED` reservation, second attempt, second registration, `VERIFIED_PUBLIC` except for `a2`,
which may place) fails a negative control; one targeted mutation per behaviour predicate must fail with THAT
predicate's own code (so deleting or weakening the predicate turns the test red); the disclosed `MAX_POLLS` knob of
each run is checked; dropping any one sign of the confirmation fails the positive label; any replay delta or any
acceptance of the replayed calls fails the replay check. Mutation probe (W1-fix): one `need(true, ...)` mutant per
predicate in `controls.cjs` plus 9 partial mutants (open-intent set, fetched mail, `EXPIRED` lifecycle, re-wait budget,
a2 reservation-ended allowance, account-proof flags, positive intent): 74 of 76 killed. The 2 survivors are
equivalent: the `uncertain` label check (every fact change that relabels an indeterminate run is caught by another
predicate first) and the final `REPORTED_AS_EMAIL_CONFIRMED` guard (defence in depth behind the label checks).
The default-polls `a2` run (`elkbc905d3a`, `evidence/W1c-facts-superseded/`) is kept as the evidence that A2 is not
reached under product defaults, and the test pins that it FAILS the `a2` control.

The observer identifies the worker by pid + birth ticks and accepts other processes with the worker's signature only
when they are the worker's own pre-exec children, and only for 500 ms per child (pid + birth ticks) across samples: a
child still carrying the signature later is a second worker and fails `ELK_OBSERVER_WORKER_CHANGED`
(`observer-worker-identity.test.ts`: deterministic window cases, a real-kernel spawning process that passes in every
sample, and a real-kernel persistent fork clone that fails within about a second; mutants removing the overdue check,
the forget-on-exec step or the bound are killed). The earlier whole-match rule failed run `elk90459808`
(wrong-recipient) with an unchanged worker; see the matrix.

### Control matrix

Command for a full-service row (one fresh namespace, under the machine's single service lock):
`ELK_VARIANT=<variant> <with-service-fixture> infra/test/email-link-service/run-scenario.sh email-link <images.json> <runs-root> <evidence-root>`.
Exit 0 means: driver, control check and observer passed, teardown left 0 containers, networks and volumes, and (from
harness `15563ad`) the run dir was observed gone after its removal (`cleanup.json` `runDirExistsAfterRemove: false`;
the script exits non-zero otherwise, and refuses to start if no free /24 is found).

All full-service rows ran on the recorded baseline images (app `339e3bcf`, worker `4f031845`, fixture `b15b5fbe`),
every product container on its recorded image id, 0 secret values and 0 token patterns in every service log, teardown
left 0 containers, networks and volumes, run dir secrets deleted (observed from `15563ad` on; before, the field was
written as a constant). "Harness" is the commit the run exported. Runs at `3b100b8` and `f588c2b` were checked in-run
with the predicates of that commit; the stricter predicates added later (`bde4017`, `55ee12e`, `15563ad`) are applied
to their recorded facts by `negative-controls.test.ts`, and all pass. These rows are evidence for the recorded baseline
only.

| Control | Layer | Namespace (harness) | Exit | Result (durable product evidence) |
| --- | --- | --- | --- | --- |
| positive re-check (`normal`) | full service | `elkfef9e0d0` (`f588c2b`) | 0 | 31 s. OBSERVE, REGISTER, VERIFY_EMAIL `EMAIL_VERIFICATION_COMPLETED`, CLEAN_LOGIN, PLACE, VERIFY_PUBLIC; artifact 1/1/1, intent SETTLED, lifecycle CONSUMED, fixture verified by 1 GET; `anchor_html`: exactly one href to the target and the anchor text `Synthetic Anchor`. EMAIL_VERIFIED `CONFIRMED_BY_LINK`, VERIFIED_PUBLIC true. |
| missing mail (A2 policy, login refused) | full service | `elk58498006` (`f588c2b`) | 0 | 2198 s, product defaults (not re-run in W1-fix: the tightened predicate passes on its recorded facts, reservation lifecycle `EXPIRED`). 0 SMTP, 306 IMAP searches, 0 fetched. 7 VERIFY_EMAIL works: 6 `WORK_STOPPED TRANSIENT ...no_related_verification_message`, the 7th `UNSUPPORTED ...verification_reservation_ended`; final STOPPED `verification_reservation_ended`, attempt `UNSUPPORTED`; 0 artifacts, 0 GET /verify, 0 login, 0 placement, 1 registration. Branch `RESERVATION_ENDED_BEFORE_PROBE`. EMAIL_VERIFIED `NOT_CONFIRMED_RESERVATION_ENDED`, VERIFIED_PUBLIC false. |
| A2 (login before verification allowed) | full service | `elka5eedeae` (`15563ad`) | 0 | 1208 s, `MAX_POLLS=1` (W1-fix lead revision, disclosed). 0 SMTP, 119 IMAP searches, 0 fetched. 7 VERIFY_EMAIL `TRANSIENT ...no_related_verification_message`; then the A2 probe: CLEAN_LOGIN `CLEAN_LOGIN_COMPLETED` (fixture `login:303`, LOGIN_SUBMIT settled `CLEAN_LOGIN_COMPLETED`, attempt `accountProven` true, state `ACCOUNT_PROVEN` with `verificationMailMissing`); then PLACE and VERIFY_PUBLIC: attempt `VERIFIED_PUBLIC`, one exact href with the anchor text on the public page, API projection 1. 0 artifacts, no e-mail intent, 0 GET /verify, fixture user unverified, reservation `ACTIVE` (not consumed). Branch `BUDGET_SPENT_LOGIN_PROBE`, EMAIL_VERIFIED `NOT_CONFIRMED_A2_FALLBACK`, VERIFIED_PUBLIC true, fullEmailSuccess false: the placement is NOT counted as an e-mail confirmation. |
| A2 under product defaults (superseded) | full service | `elkbc905d3a` (`f588c2b`) | 0 | 2199 s, product defaults. Same path as missing mail: the reservation ended in the 7th wait and the probe was never reached. Passed the then-current a2 predicate, which allowed the reservation-ended branch; it does NOT exercise A2 and now FAILS the `a2` control (`RESERVATION_ENDED_NOT_EXPECTED`). Kept in `evidence/W1c-facts-superseded/` as the product-default evidence. |
| wrong recipient | full service | `elk62bdaeb5` (`f588c2b`) | 0 | 1226 s, `MAX_POLLS=1` (disclosed). The mail reached the allocated mailbox (scenario applied 1) and was fetched 119 times but never admitted: 7 VERIFY_EMAIL `TRANSIENT ...no_related_verification_message`; then the one CLEAN_LOGIN probe, refused by the site (`login:401`); final STOPPED `fresh-login-effect-absent-after-missing-verification-mail`, attempt `UNSUPPORTED`; 0 artifacts, 0 GET /verify, 0 placement. Branch `BUDGET_SPENT_LOGIN_PROBE`, EMAIL_VERIFIED `NOT_CONFIRMED_NO_ADMISSIBLE_MAIL`, VERIFIED_PUBLIC false. |
| wrong recipient (first attempt) | full service | `elk90459808` (`bde4017`) | 1 | Same product outcome (its facts pass the wrong-recipient check), but the harness observer failed `ELK_OBSERVER_WORKER_CHANGED` on an unchanged worker (its pre-exec browser child). Harness defect, fixed in `f588c2b`; not counted as a pass. |
| stale (backdated mail) | full service | `elkfb62e6d2` (`3b100b8`) | 0 | 295 s. 1 VERIFY_EMAIL `WORK_STOPPED TRANSIENT ...verification_message_predates_current_submit`; final STOPPED with the same ref, attempt `INTERNAL_ERROR`; 0 artifacts, 0 GET /verify, no login, no placement. EMAIL_VERIFIED `NOT_CONFIRMED_MAIL_STALE`. |
| ambiguous mail | full service | `elk4c9ff71c` (`3b100b8`) | 0 | 26 s, `MAX_POLLS=1` (disclosed). Two distinct same-site links in the mailbox, both fetched. VERIFY_EMAIL `WORK_STOPPED UNSUPPORTED NEW_INTENT email-verification-mail:ambiguous`; final STOPPED same, attempt `UNSUPPORTED`; 0 artifacts, 0 GET /verify. EMAIL_VERIFIED `NOT_CONFIRMED_MAIL_AMBIGUOUS`. |
| uncertain action | full service | `elkf22909ce` (`3b100b8`) | 0 | 28 s. Artifact issued/claimed/consumed 1/1/1, all on the VERIFY_EMAIL work; the link was followed once (`GET /verify` 302 to another origin) and the worker's main-frame guard refused it: VERIFY_EMAIL `MUTATION_DISPATCH_UNCERTAIN email_verification:navigation_refused`; RECONCILE settled the EMAIL_VERIFICATION_SUBMIT intent `INDETERMINATE`; final STOPPED `INDETERMINATE reconciliation:email_verification_submit:indeterminate`, attempt `INTERNAL_ERROR`; fixture user unverified, reservation not consumed, no login. EMAIL_VERIFIED `NOT_CONFIRMED_INDETERMINATE`. |
| consumed artifact / replay | full service | `elkeba2c964` (`3b100b8`) | 0 | 34 s. The positive journey (`CONFIRMED_BY_LINK`, one artifact 1/1/1), then: a second start answered 201 `replayed: true` on the same run; a second artifact wait and a second consume of the consumed artifact through the real worker API both 409 `EMAIL_VERIFICATION_WORK_ALREADY_SETTLED`, no artifact returned; all 13 deltas 0 (events, work requests, issued/claimed/consumed, intents, attempts, project runs, consumed lifecycles, GET /verify, fixture posts, SMTP, IMAP logins). |
| replay, stale evidence/worker, uncertain-after-consume, missing-mail branches | component (PostgreSQL) | `verify.py pg --only A --only V` | 0 | PARTIAL two-file subset of the pg lane, NOT the complete lane: `PASS_SELECTED_OFFLINE_SUITE`, A 83 passed, V 34 passed, 0 skips. The tests cited below are in these two files. |
| reader against each mail scenario | host (unit lane) | `verify.py unit` (complete unit lane) | 0 | W1c: 3361 passed, 2 known unit skips, with `negative-controls.test.ts` (73) and `observer-worker-identity.test.ts` (4). W1-fix (`e4a0a5a`): 3486 passed, 2 known unit skips; includes `mail-server.conformance.test.ts` (21 cases, 1 `it.fails` for the W3 auth-classification defect), `negative-controls.test.ts` (196) and `observer-worker-identity.test.ts` (6). |

### What the full-service controls do not cover, and where it is covered instead

Component rows run as a PARTIAL two-file subset of the `pg` lane (not the complete lane):
`<with-service-fixture> python3 -B scripts/offline-verify/verify.py pg --only apps/api/src/platform/platform-email-verification-admission.postgres.test.ts --only apps/api/src/platform/platform-vnext-candidate-email-verification.postgres.test.ts` (result in the matrix).
`A` = `apps/api/src/platform/platform-email-verification-admission.postgres.test.ts`, `V` = `apps/api/src/platform/platform-vnext-candidate-email-verification.postgres.test.ts`.

- **Stale / wrong submit.** Full service covers only a stale *message* (`backdate`). Not covered full service: a stale
  *evidence* or *worker* submit. Covered by V "[guard] a magic link bound to the registration-time observation is
  refused as stale evidence and creates no verification intent" and V "[guard] a stale worker resuming after its work
  was re-claimed as a reconciliation gets its late EMAIL_VERIFICATION_COMPLETED refused", and by A "declares no
  dispatch for an admission that committed before its work's fact was settled: consume after the settlement is
  refused and writes no marker (PG-W5-R0-01)". Driving these full service would need a worker crash/re-claim timing
  seam; none is added.
- **Uncertain action where the site DID consume the token.** The full-service `uncertain` control bounces the link
  before the site consumes anything (fixture `verificationsConsumed` 0), so it proves the indeterminate path but not a
  consumed-then-indeterminate site. The fixture has no such option and adding one would mean rebuilding all three
  images from a new source commit (not cheap). Covered by A "never lets a reconciliation report the verification as
  done", V "[guard] D1: a reservation that ended before settlement turns a completed verification into an uncertain
  dispatch and an INDETERMINATE stop, never a 500 or VERIFIED", V "[guard] D8: a consume refused after admission
  settles the intent as not dispatched; nothing is verified, nothing retried" and V "[guard] an admit response lost
  after commit turns the re-delivered work into a crash-recovery reconciliation without navigation; the intent never
  stays PREPARED". None of these drives a real browser or a real site.
- **Replay beyond the settled work.** Full service replays the same start and the same artifact on the settled
  VERIFY_EMAIL work. Not covered full service: concurrent admissions, the same artifact in another run sharing the
  reservation, or a second completion for one reservation. Covered by A "refuses a second admission for the same
  fulfillment without writing a second claim", A "refuses the same artifact in another run that shares the
  reservation, as existing-account recovery does", A "lets exactly one of many concurrent admissions through, for one
  fulfillment and across runs", A "consumes a reservation once: a second proven completion for it is downgraded" and V
  "[guard] PG-W5-R0-01: a replay of a downgraded completion answers its earlier settlement; any other fact for the
  settled work is a 409".
- **Missing mail / A2 branches.** Full service: `missing-mail` (product defaults) reaches the ended-reservation branch,
  `wrong-recipient` the refused probe and `a2` the proven A2 probe, both with `MAX_POLLS=1` (disclosed). Not covered
  full service: the kept missing-mail probe under product defaults (unreachable, see open rows). The other branches
  are covered by V "[guard] D14: a reservation that ends before any mail stops the run on the
  same attempt: lease released, reservation cancelled, credential kept, mailbox unchanged, no successor", V "[guard] A2:
  the kept missing-mail probe never verifies the e-mail; a successful probe login is ACCOUNT_PROVEN with the e-mail
  unverified, and PLACE is scheduled" and V "[guard] a confirmation mail that has not arrived never schedules a second
  registration in the same fulfillment".
- **Ambiguous across sites.** Full service puts two distinct same-site links in one mailbox. Two ACTIVE reservations of
  one mailbox for two sites are covered by A "binds each wait to its own reservation when one mailbox holds two ACTIVE
  reservations for two sites (D2)".
- **Wrong recipient at the reader.** The host conformance test (`mail-server.conformance.test.ts`, unit lane) runs the
  product's real strict reader over verified IMAPS against `wrong-recipient`, `backdate` and `duplicate-distinct`.
- **Not covered anywhere here:** a real provider mailbox, a real site, OTP codes full service (the candidate admits
  `MAGIC_LINK` only), and an API read projection for EMAIL_VERIFIED (G5).

## Existing-account proof (scenario `existing-account`, 2026-11-04)

The fenced `EXISTING_ACCOUNT_LOGIN_PROOF` path through the same full service stack (API, Redis queue, worker-owned
sandboxed Chromium as uid 1001 with normal TLS validation, PostgreSQL, Caddy-fronted fixture; one `elk<8 hex>`
namespace; the same images, observer, publication scan and teardown as above). Mission and handoff:
[`docs/cloud/existing-account-e2e-2026-11-04/`](../../../docs/cloud/existing-account-e2e-2026-11-04/). No e-mail confirmation
anywhere: fixture verification and delivery are off and the mail server must see 0 SMTP and 0 IMAP connections.

```sh
ELK_VARIANT=<normal|wrong-subject|foreign-account|public-resource> \
  infra/test/email-link-service/run-scenario.sh existing-account <images.json> <runs-root> <evidence-root>
```

| File | What it is |
| --- | --- |
| `existing-account.cjs` | The approved exact KNOWN `vnext-semantic-adapter/v1` contract for the fixture (REGISTRATION, LOGIN, PLACEMENT routes; legacy stored shape, validated by the product's `parseVNextSemanticAdapter`), the resource path, the product's `projectAccountRef`. |
| `provision-base.cjs` (existing-account branch) | Operator, Site, permission evidence, Adapter + AdapterVersion + AdapterPlatformBinding + VNextAdapterApproval, same-host LoginEntrypointEvidence. No candidate, mailbox, project or credential. |
| `provision-existing-account.cjs` | Product routes, API WITHOUT proof authority: `POST /api/emails/import` (destination mailbox) and `POST /api/projects` (the proof-only project). |
| `proof-authority.cjs` (`proof-setup` task) | Setup seam: the ORIGINAL account on the fixture through its own HTTPS `/register`, and the operator-delivered `submitted-account-proof-authority/v1` authority (synthetic source namespace + episode, custody password, destination mapping; 0600 root, read-only mount). `run-scenario.sh` pins its sha256 and recreates the API with `ACCOUNT_PROOF_AUTHORITY_FILE/_SHA256/_NAMESPACE`. |
| `run-existing-account.cjs journey` | Real API: trusted intake, in-run controls, the proof canary, terminal durable checks, replay controls, then a SEPARATE domain-batch placement project for the confirmed account. |
| `public-browser-check.cjs` (`public-check` task) | Independent anonymous browser: worker image, uid 1001, 0 effective capabilities (SYS_CHROOT only in the bounding set for Chromium's namespace sandbox), seccomp profile, sandbox on, its own fresh NSS trusting only the fixture Caddy root (handed over by the root driver; sha256 checked against the volume), fresh context, host pinned to the fixture IPv4. Records status, final URL, anchors and /proc sandbox evidence. |
| `run-existing-account.cjs finish` | Judges the independent browser result (exact href once, anchor text exact), replays the domain-batch start, final totals. |

Fixture (synthetic only, `apps/fixture/src/server.ts`): `FIXTURE_ACCOUNT_PROOF_RESOURCE` serves
`GET /synthetic/authenticated-subject`. `session` (positive): anonymous 401 `{"authenticated":false,"subject":null}`, signed in
200 with the SESSION user's e-mail; never a query, header or submitted value; strict two-member JSON, `Cache-Control:
no-store`, explicit `Content-Length`, no content encoding. `public` and `other-subject` are negative-control modes. This
resource exists only on the fixture; nothing here says any external site (outside the synthetic fixture target) offers one.

| Variant | Fixture | Required outcome |
| --- | --- | --- |
| `normal` | `session`, one original account = the selected subject | intake `submitted` -> proof `ACCOUNT_PROVEN` (works OBSERVE, CLEAN_LOGIN; one LOGIN_SUBMIT `CLEAN_LOGIN_COMPLETED`; fixture login 303 once; resource 401 anonymous then 200 with the session), credential `confirmed` by the guarded CAS with its intake lineage unchanged, proof project `insufficient_sites` (recorded, not rewritten); replay controls; placement project OBSERVE, CLEAN_LOGIN, PLACE, VERIFY_PUBLIC -> `VERIFIED_PUBLIC`, registration 0, one placement, credential lineage still unchanged; independent browser: exact href once with text `Synthetic Anchor` |
| `wrong-subject` | `other-subject`, two original accounts | the ONE login is accepted (303) and the session-gated resource answers 200 naming the other account: `account-proof-login-not-proven`, credential `submitted`, no PlatformAccount, no second login |
| `foreign-account` | `session`, the original account registered under another e-mail | the selected identity's ONE login is refused (401): not confirmed, no second login |
| `public-resource` | `public` | the anonymous baseline answers 200: `account_proof_anonymous_baseline_refused` before any login (0 login POSTs) |

In-run controls (every variant unless noted): a second intake is `409 ACCOUNT_PROOF_TRUSTED_BINDING_UNAVAILABLE` and
changes nothing; an ordinary domain batch over the submitted account is refused
(`DOMAIN_BATCH_ACCOUNT_PREDECESSOR_UNRESOLVED:submitted=1`); a proof canary for any other `accountRef` is
`400 ...LOGIN_PROOF_ACCOUNT_NOT_BOUND` and creates nothing. `normal` only, after the proof: re-POSTing the proof start and a
second proof of the now confirmed account (another project) are refused (`...LOGIN_PROOF_ACCOUNT_AMBIGUOUS`); a transport
redelivery of the settled CLEAN_LOGIN work on the real queue (the driver re-enqueues it exactly as the API's
`addFulfillmentWorkJob` would; disclosed) is processed by the real worker and changes no durable row and no fixture
counter; a replayed domain-batch start answers `replayed: true` for the same run and changes nothing.

Disclosed seams (in addition to seams 1-7 above where they apply): the approved adapter and login-entrypoint evidence are
DB rows; the original account is created on the fixture through its own `/register` before any product run (counted in the
fixture oracle as the setup's register POST; the product's registrations are asserted 0); the source episode and custody
are synthetic operator input; the API is recreated to load the pinned authority; the `normal` redelivery control above.
Not injected anywhere: HTTPResponse, browser proof, worker receipt, status or confirmation.

## Open rows and known product defects (not fixed here)

- **Auth-failure classification (W3).** Against a real server a refused LOGIN/AUTHENTICATE reaches the poll as
  `imap_poll_failed`, not `imap_auth_failed` (imapflow throws `Command failed` with `authenticationFailed=true`;
  `activationPollFailureReason` reads only the message). The test pins the intended value with `it.fails`; when W3's
  fix is integrated that case fails and must become a plain `it`.
- **R2 freshness truncation.** The fixture's `Date:` header has whole-second resolution while the reservation's
  freshness bound has milliseconds; a submit in the same wall second as the reservation would be classified stale.
  The host test uses a whole-second bound; the full-service journey (W1b) observes it without masking: it did not
  trigger in the W1b runs (form fill takes over a second), so it stays a latent hazard, not a reproduced failure.
- **Mailbox lease stays `active` after a completed journey** (observed in W1b; not asserted either way): the
  `RegistrationMailboxLease` is not released when the account is confirmed. Recorded for W2/W3/lead review.
- **EMAIL_VERIFIED has no API read projection (G5)** and **the mailbox import cannot set `imapHost` (G4)**: W1b
  derives EMAIL_VERIFIED from durable rows and augments the secret through `upsertSecret`, both disclosed.
- **Missing-mail probe / A2 fallback unreachable under product defaults (product finding; W1c, observed twice).** With
  the worker's default `FULFILLMENT_EMAIL_VERIFICATION_MAX_POLLS=3` (90 s per poll) and the 7-work VERIFY_EMAIL budget,
  the registration mail reservation (TTL = 30 min claim + 5 min) ended during the 7th wait in both `missing-mail`
  (`elk58498006`) and the superseded default-polls `a2` (`elkbc905d3a`), so the run stopped
  `verification_reservation_ended` and the kept missing-mail login probe never ran: the VERIFY_EMAIL recovery budget is
  longer than the reservation. With `MAX_POLLS=1` the budget is spent in ~20 min and the probe runs (`wrong-recipient`
  `elk62bdaeb5`, `a2` `elka5eedeae`). Not a success leak (nothing was confirmed). For lead/W2/W3; not changed here.
- **A2 places an account whose e-mail was never verified (product observation, W1-fix `elka5eedeae`).** On a site that
  allows login before verification, the kept probe proves the account and the run continues to PLACE and
  VERIFIED_PUBLIC with the fixture user unverified and no verification mail ever received (pre-existing R12 behaviour,
  as V "[guard] A2" pins at component level). The harness labels it `NOT_CONFIRMED_A2_FALLBACK` and never counts the
  placement as an e-mail confirmation. The reservation lifecycle stays `ACTIVE` after the terminal attempt (not
  cancelled or released), like the mailbox lease after a completed journey. Recorded, not asserted either way.
- **Terminal attempt outcome `INTERNAL_ERROR` for defined stops (W1c, observed).** The stale-mail stop and the
  indeterminate e-mail dispatch end the conveyor attempt with outcome `INTERNAL_ERROR`, while the ambiguous,
  missing-mail and wrong-recipient stops end `UNSUPPORTED`. Never reported as success; the label may mislead an
  operator. Recorded, not asserted either way.
- **Uncertain action after the site consumed the token** is not reproducible with the current fixture (it bounces before
  consuming); covered only by component tests (see above).
- **Two equivalent control mutants (W1-fix mutation probe, 74 of 76 killed).** Replacing the `uncertain` label check or
  the final `REPORTED_AS_EMAIL_CONFIRMED` guard with `true` leaves `negative-controls.test.ts` green, because every
  fact change that would trip them is rejected first by another predicate. The earlier W1c claim "6 of 7 mutants
  killed" covered a 7-mutant sample; the review's 15 mutants showed 14 survivors, all now killed.
