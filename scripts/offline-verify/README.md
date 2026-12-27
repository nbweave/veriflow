# Portable offline verification

These commands use the checked-in source and normal workspace dependencies. They do not use historical archives, execution grants, private collectors, cached machine paths, VPS runners, or the fixed a6 image adapters. No command targets an existing database.

Tests have not been run as part of preparing these scripts. Running a lane has the local effects described below and requires the workspace's explicit test authority.

## Setup

Use Node 22 (22.19.0 was previously exercised) and the repository's `pnpm@10.31.0`. From the repository root:

```sh
pnpm install --frozen-lockfile
pnpm prisma:generate
pnpm --filter @veriflow/shared build
pnpm --filter @veriflow/api build
pnpm --filter @veriflow/worker build
```

These are ordinary package/build commands; installation and Prisma generation may obtain normal declared dependencies/engines. They are separate from the runners, which never install or download anything. Preserve the checked-in Prisma schema and its binary targets. The normal generated client is sufficient; do not copy the old absolute-output schema, node_modules, compiled archive or member manifest.

Python 3, Node and the installed workspace Vitest are required. The runner refuses actual `.env`/`.env.local` files at the repository root and `.env` in API/worker; it starts children with a small environment and fresh private HOME. Existing database/provider credentials and Node preloads are not inherited.

Browser-bearing lanes require Chromium and its normal system dependencies. The standard installation is:

```sh
pnpm exec playwright install chromium
```

A matching supported Playwright image or a separately authorized `pnpm exec playwright install --with-deps chromium` supplies OS dependencies. An explicit `PLAYWRIGHT_BROWSERS_PATH` may select an already installed cache. The script creates no cache alias and changes no launch/TLS/sandbox flags.

The synthetic TLS helpers also require `openssl` on PATH. Their existing checked-in certificate generation and SPKI fixture choices remain unchanged; they do not require a copied NSS profile or claim normal public/default-CA trust. No tool or certificate package is installed implicitly by the runner.

Before native tests it launches **one ordinary original-SDK headless browser**, records installed Playwright version, actual `browser.version()`, SDK-declared Chromium path/resolved path/hash, package browser registry and cache selection, then awaits original close. The launched process executable path is **UNKNOWN/not observed**: a headless launch can select `chromium-headless-shell`, whereas `chromium.executablePath()` describes the SDK Chromium executable. This observes the prerequisite browser, not every later test launch. An alias of the SDK-declared path is disclosed; it is not stock locked-browser acceptance. Missing assets or launch/close failure are failures.

Sandbox disclosure: Playwright 1.61.1 appends `--no-sandbox` to every Chromium launch unless `chromiumSandbox: true` is passed (`_innerDefaultArgs` in `playwright-core/lib/coreBundle.js`). The browser prerequisite and the pre-existing native browser files retain that default, including the existing PG journeys. The dedicated rendered-identity browser regression and the `tls` lane explicitly enable the sandbox. Report launch choices per file; the new regression does not make the other browser or PG files sandboxed. The runner does not override these choices.

## Finite lanes

```sh
# Default: explicit unit/source files in suites.json; no PG server or browser preflight.
python3 scripts/offline-verify/verify.py unit

# Nineteen files, serial: eighteen named non-PG browser files plus the whole mixed fixture suite.
python3 scripts/offline-verify/verify.py browser

# Nine files, serial: eight PG suites (including the 2026-11-03 registration-ceiling and
# REGISTRATION_SUBMIT admission-ceiling files) plus the previously env-gated IMAP PG case.
python3 scripts/offline-verify/verify.py pg

# Four explicit synthetic loopback browser+PG suites, serial.
python3 scripts/offline-verify/verify.py browser-pg

# Two node:test files, serial: fail-closed worker-entrypoint NSS trust and the
# normal-TLS proxy proof. No PG, no browser prerequisite launch, sandbox on.
python3 scripts/offline-verify/verify.py tls
```

Additions of 2026-11-03 (see [the pilot-next handoff](../../docs/cloud/pilot-next-2026-11-03/CLOUD-HANDOFF.md)): the unit lane now has 54 files; several new unit files start loopback TLS stubs and need `openssl` on PATH and the API's pinned `tsx`. The browser lane's rendered-identity file enables the Chromium sandbox, which refuses to start as uid 0, so a root-run browser lane fails at that file; run the full lane as an unprivileged user instead (observed on the final commit: as uid 65534 via `setpriv --reuid=65534 --regid=65534 --clear-groups env -i` with a 0700 `HOME` and `PLAYWRIGHT_BROWSERS_PATH`, 8 files, 819 passed). Three `suites.json` keys are not `verify.py` lanes and have their own runners: `emailLinkService` ([infra/test/email-link-service](../../infra/test/email-link-service/README.md)), `localProfile` and `redisIsolation` ([scripts/local-profile](../local-profile/README.md)).

Additions of 2026-11-12 (parity port `parity-port-20261111`, decision Q17; see [the handover packet](../../docs/handover/parity-port-20261111/CLOUD-REPORT.md)): the browser lane gains the eleven PG-free browser oracle files the port added, inserted before `apps/fixture/src/server.test.ts`, which stays last: `apps/integration-tests/label-hash-equality.browser.test.ts`, `apps/integration-tests/route-check-proposal.browser.test.ts` and `apps/worker/src/registration-{ajax-submit,control-identity,control-identity-caps,control-identity-guarded,hidden-terms-gate,label-operated-checkbox,pending-enable-events,pending-submit,submit-shapes}.browser.test.ts`. Each serves its pages through `route.fulfill` (intercepted navigation, no network) and needs no database or Redis. The lane count above includes them; the 819-passed observation above is from the earlier 8-file lane and has not been repeated with the 19-file lane. Run the lane with the pinned Chromium and as a non-root user, as described above. The unit lane also gains the port's two PG-free falsifier files, `apps/api/src/common/worker-build-mismatch.falsifier.test.ts` (the worker build-SHA fence) and `apps/api/src/platform/account-activation-units.falsifier.test.ts` (Item 11 units), so it lists 57 files (`main`'s list had 55, although the 2026-11-03 note above says 54).

**PG-lane gap (not closed by Q17).** The `pg` lane contains none of the parity port's PostgreSQL suites, and adding them as they stand would not run them:

- Nine of them refuse every database except one exact name: `activationtest` (`account-activation-authorization`, `account-activation-expired-lifecycle`, `account-activation-postgres.falsifier`, `activation-dispatch-marker{,-readcommitted,-runrow}.falsifier`, `project-account-activation-start`), `reauthtest` (`account-recovery-reauthorization`) and `captest`/`attemptcaptest` (`platform-attempt-cap`). `verify.py` names each database `ec_<token>_<n>`, so their guards would refuse it.
- They read `ACTIVATION_TEST_DATABASE_URL`, `REAUTH_TEST_DATABASE_URL`, `ATTEMPT_CAP_TEST_DATABASE_URL` or `REOBSERVATION_TEST_DATABASE_URL`, none of which is in `verify.py`'s `DB_KEYS`, so their database cases would be skipped, and a skip is not a pass. (`site-laboratory-reobservation.falsifier.test.ts` accepts any name containing `test`, but still needs its key.)
- Two suites added by the decisions of 2026-11-12 are also outside the `pg` lane. `apps/api/src/platform/platform-ai-adapter-candidate-agent-proposal.postgres.test.ts` (X4) reads `CANONICAL_CONSISTENCY_TEST_DATABASE_URL`, which `verify.py` sets, but refuses a database whose name lacks `test`, which `ec_<token>_<n>` does. `apps/api/scripts/parity-port-precheck.test.ts` (X5) runs its database cases only with the dedicated `PARITY_PORT_PRECHECK_TEST_DATABASE_URL`, because its counts case rewrites `_prisma_migrations` and seeds rows without cleaning up: point that key only at a throwaway database, never at a shared one.
- Until `verify.py` supports per-file exact database names and these keys, run these suites with a runner that clones a freshly migrated template into the exact name each file requires, one file at a time, on a loopback disposable PostgreSQL 17. Count only executed cases.

`suites.json` is the frozen file selection, independent of local Git state. The default unit lane excludes the entire mixed `apps/fixture/src/server.test.ts`; the browser lane runs it unchanged. Two exact unit skips are reported by file/title: the retired over-budget assertion in mutation-admission, and the IMAP database opt-in. The budget case cannot be enabled by setting a database variable. The dated cloud log records its earlier four-skip result; the subsequent current-binding repair makes the two KNOWN adapter/binding cases execute and removes their skip exemptions. The IMAP case is mandatory when its full file runs in the PG lane. New or unexpected skips fail. All selected current-product native cases must execute. One exact historical base-only row in `email-confirmation-loopback.browser.test.ts` is explicitly classified as **not applicable to current product**, reported separately, and never counted as a pass. The runner sets `EMAIL_CONFIRMATION_E2E_BASELINE=0`; it does not execute the base variant on current product. Every other native skip fails. Expected-failure assertions remain Vitest's normal semantics.

For a subset of a nonunit lane, repeat `--only` with exact literal paths from `suites.json`:

```sh
python3 scripts/offline-verify/verify.py browser-pg \
  --only apps/integration-tests/email-confirmation-otp-action-binding.browser.test.ts \
  --only apps/integration-tests/email-confirmation-otp-loopback.browser.test.ts \
  --only apps/integration-tests/email-confirmation-producer-loopback.browser.test.ts
```

Selection must be a duplicate-free subset of that lane: no glob, basename shorthand, directory or held-file selection. Files always run in frozen manifest order, regardless of argument order. `--only` is refused for unit. The summary records selected/full/not-selected files and explicitly labels a full lane versus a partial subset; unselected files are not passed or resumed. This is a new selected invocation, not an automatic retry or generic resume mechanism.

The original `email-confirmation-otp-native-input.browser.test.ts` and private collector/native-positive retry controls are held and have no entrypoint here. These selected synthetic checks do not claim that held boundary, an allowed-site pilot, real mailbox/provider effects or full default-TLS/browser-egress proof. Existing tests' own SPKI fixture choices and doubles are unchanged and retain their stated narrower coverage; the runner introduces no mock backend or security waiver.

## Normal TLS and entrypoint trust lane (`tls`)

`suites.json` key `tls` freezes two `node:test` files (not Vitest; they sit outside the Vitest `include`, so `pnpm test` does not pick them up). `--only` works as for the other nonunit lanes. The files run in one `node --test --test-concurrency=1` child with the `spec` reporter in the command log and `node-test-jsonl-reporter.mjs` writing test rows and per-file child summaries. Every selected file must have actual passing tests and a matching child summary; a successful process wrapper alone cannot cover an empty file. Any failure, skip, todo or missing file is `FAIL`. There are no known skips in this lane. The small accounting regression runs separately with `python3 -B scripts/offline-verify/test_node_test_accounting.py -v`.

- `infra/test/isolated-e2e/worker-entrypoint.test.mjs` runs the real `worker-entrypoint.sh` with `/bin/sh` and the real `certutil` on temporary roots. It uses the script's two test-only settings, `VERIFLOW_E2E_ENTRYPOINT_ROOT` (path prefix) and `VERIFLOW_E2E_CA_WAIT_SECONDS`; compose never sets them. Only `update-ca-certificates`, `chown` and `setpriv` are stubbed. A recorded `setpriv` call means the worker was admitted. Cases: a valid CA (fresh and restart) is admitted after an independent readback; these are refused before the worker starts: a corrupt, empty or absent CA; a nickname bound to another CA subject; NSS init failure; an NSS directory that cannot be created; readback mismatches (stale nickname, rotated same-subject CA, PEM bundle, DER source); a fault-injected trust column; and a failed system store update.
- `infra/test/normal-tls/normal-tls-proxy.test.mjs` generates a synthetic CA, an unrelated CA and leaf certificates at runtime with `openssl`. It serves a loopback HTTPS origin behind a loopback CONNECT proxy that tunnels only `*.veriflow.test` names. Chromium is launched with `chromiumSandbox: true` and `proxy`, and with `HOME` pointed at a per-case directory whose `.pki/nssdb` is populated by `certutil`. Positive: CA trusted `C,,` gives 200, the issuer is the synthetic CA, and the request went through the proxy. Negatives: an empty DB, an unrelated CA, or the right CA with `,,` trust give `ERR_CERT_AUTHORITY_INVALID`; a trusted CA with the wrong name gives `ERR_CERT_COMMON_NAME_INVALID`. In each negative the tunnel is built and the origin receives 0 HTTP requests. Each case also reads `/proc` for:
  - the real browser argv: the proxy is present, and none of `--no-sandbox`, `--ignore-certificate-errors*`, `--ignore-ssl-errors`, `--allow-insecure-localhost`, `--disable-web-security`, `--disable-setuid-sandbox` or `--test-type` is;
  - every renderer: `Seccomp: 2` and `NoNewPrivs: 1`;
  - the browser's open fds on that case's `cert9.db`.
  
  It records the actual executable and `browser.version()` in `normal-tls-evidence.json`, which is copied into the evidence directory. No SPKI list, `ignoreHTTPSErrors`, system CA store or global NSS change is involved.

Prerequisites: `openssl`, `certutil` (libnss3-tools), `/bin/sh`, Linux `/proc`, the workspace Playwright and its matching Chromium (optionally selected through `PLAYWRIGHT_BROWSERS_PATH`), and kernel support for Chromium's namespace sandbox (unprivileged user namespaces). The shared build is not required. A missing tool fails as `PREREQUISITE_MISSING_<tool>` before any test.

Chromium refuses its sandbox as uid 0, and `--no-sandbox` is not acceptable here, so the TLS file refuses to run as root. When the runner itself is root, it runs the child through `setpriv --reuid=65534 --regid=65534 --clear-groups` with its own 0700 `HOME`/`TMPDIR` (`veriflow-tls-child-*` in the system temp directory, kept for review and named in `summary.json`). The repository, `node` and the browser cache must be readable by that uid. If the sandboxed browser cannot start in some environment, record a BLOCKED environment row with the log. Never re-run it unsandboxed or count it as a pass.

The TLS file also repeats the trusted and empty-DB cases in the worker pool's own launch shape (`apps/worker/src/browser-pool.ts`): the same args, and the proxy set per context with `bypass: ""`. A drift guard checks that file.

Observed on the cloud sandbox (2026-11-01), runner as root and again as uid 65534: `PASS_SELECTED_OFFLINE_SUITE`, 24 tests (16 entrypoint and 8 TLS), child uid 65534. Versions: Node v22.23.4, Playwright 1.61.1, `chrome-headless-shell` 149.0.7827.55 (`chromium_headless_shell-1228`, the registry's expected revision), OpenSSL 3.0.13, libnss3-tools 2:3.98-1ubuntu0.3. Headless-shell does honor the per-`HOME` NSS database.

Limits: this lane does not build or run the isolated Docker stack's worker image, its Caddy CA, `pwuser`, or the seccomp profile. It does not join the API, worker and PostgreSQL. It does not change the pre-existing browser/PG files, which keep their SPKI pins and Playwright's default `--no-sandbox`.

### Backlog and blocked rows (P1 portable integration)

| Row | Status | Exact reason and remaining steps |
|---|---|---|
| API, worker and PostgreSQL claim/settle join under normal TLS | BACKLOG. Not attempted in this increment; no environment blocker. | See the steps below the table. Owners: the integration-tests support and browser+PG file authors, not P1. |
| Full API service process join | BACKLOG | This means booting `apps/api` `dist/main.js` (full AppModule and `main.ts` pipeline) against disposable PG. That needs Redis (compose pins `redis:8-alpine@sha256:0916…`), the full API env and seeded fulfillment work. Only the controller-level join above has been exercised. |
| Isolated Docker stack (`infra/test/isolated-e2e/compose.yml`) end to end | NOT RUN | It needs product image builds plus the stack runbook's `prisma migrate` and `seed`, which are outside this task's authority. The entrypoint alone was checked in the worker base image (`infra/test/isolated-e2e/entrypoint-image-check.sh`). |
| `--use-system-ca` in the worker pool | QUESTION for the worker owner | `apps/worker/src/browser-pool.ts` passes `--use-system-ca` to Chromium for the canonical controlled fixture. That string is absent from both `chromium-1228` binaries, while `disable-quic` and `ignore-certificate-errors-spki-list` are present in both (the independent reviewer found `force-webrtc-ip-handling-policy` only in the headless shell; the full binary has `webrtc-ip-handling-policy`). Chromium 149 therefore ignores it, and the isolated stack's fixture trust rests on the NSS DB that the entrypoint fills. |
| Pre-existing browser/PG files run unsandboxed | DISCLOSED, unchanged | See the per-file sandbox disclosure above (Playwright's default `--no-sandbox`). |

The claim/settle join already exists and has run in the `browser-pg` lane (VERIFICATION.json: `email-confirmation-loopback.browser.test.ts` 47 passed, with its helper-accounting RED retained). There, `support/email-confirmation/journey.ts`:

- hosts the real `PlatformPlacementFulfillmentWorkerController` in Nest on 127.0.0.1 (`http-api.ts` `startWorkerApi`, with the real `WorkerTokenGuard`);
- uses `createApiChain` on a fresh PG17 database that this runner migrated;
- drives the worker's real `PlacementFulfillmentApiRepository` over HTTP through `claim`, then `executeFulfillmentClaim`, then `settle`.

The browser leg of that join, however, trusts the fixture only through `--ignore-certificate-errors-spki-list`, and runs with Playwright's default `--no-sandbox`. Remaining steps:

1. In `support/email-confirmation/tls-certificate.ts`, add a per-file synthetic CA and issue each journey leaf from it instead of the self-signed `ephemeralCertificate`.
2. In `journey.ts`, take that CA instead of the SPKI key.
3. In the five files that use the journey (four `browserPg` files plus the held native-input file), launch with `chromiumSandbox: true` and `env.HOME` set to a per-file directory whose `.pki/nssdb` holds the CA imported `C,,` by `certutil`. Drop the SPKI argument. `normal-tls-proxy.test.mjs` shows that this setup works, in both launch shapes.
4. Run those files as a non-root child, as the `tls` lane does. The root runner keeps creating the PG container and passes down only the loopback URL.
5. Keep the SPKI variant as a separately labelled lane until the NSS variant is green.

## Disposable PostgreSQL

The PG lane also requires the browser prerequisite: its producer and Site Laboratory files contain real Chromium observer cases, which must not be skipped.

PG lanes need a local Linux Docker daemon on `/var/run/docker.sock` and this exact image already cached:

```sh
docker pull postgres:17-alpine@sha256:979c4379dd698aba0b890599a6104e082035f98ef31d9b9291ec22f2b13059ca
```

The explicit image acquisition is a separate prerequisite; the runner uses `--pull=never` and an empty task Docker config. It ignores inherited Docker contexts/remote hosts. It creates one uniquely labelled `ec_pg_*` container, a private random synthetic password, tmpfs PGDATA, no host data volume, and one random host port bound only to `127.0.0.1`. It uses the image's named nonroot `postgres` account, cap-drop ALL, NNP, a read-only root and bounded resources/logs. The private password file is readable within the container but its host parent is mode0700; no secret is committed or printed.

The ordinary Docker bridge supports the loopback publish; this does not assert a host firewall or universal network jail. No application service starts. The official entrypoint clears `PGHOST`/`PGHOSTADDR` for its initialization SQL client and uses the standard `/var/run/postgresql` socket. A separate bounded16MiB tmpfs at that path is owned by the pinned Alpine image's `postgres` UID/GID70:70 (mode3775); the temporary server, final server, readiness and explicit psql clients all use this same path. This preserves the read-only root, nonroot account, cap-drop ALL and NNP. Final PID1 `postgres` must precede readiness, avoiding the entrypoint's temporary init server. Each readiness iteration first reads only its own container's state; an already-exited container fails immediately instead of repeatedly trying exec. The script verifies actual PG17, image/owner label and the single loopback binding.

Each file gets a fresh unique `ec_*` database in this new cluster. All repository migration SQL files run in sorted order using real `psql -X -q -v ON_ERROR_STOP=1`; their hashes are recorded. File-owned transactions remain intact, with no outer `--single-transaction`, seed or fabricated `_prisma_migrations` history. Only runner-produced loopback URLs are supplied to the selected tests; no existing database URL is accepted. New synthetic rows written by tests stay in this disposable cluster.

On the first failure, dependent files stop. Cleanup verifies the exact container's ownership, attempts its stop even if reading logs fails, and records actual stopped/PID/exit/OOM facts. It never deletes an old container or database. The stopped test container and private evidence remain for review; tmpfs database contents are intentionally lost on stop. No prune, production stack change or automatic retry occurs.

## Results and limits

The runner prints a private temporary evidence directory containing per-command capped logs, original Vitest JSON, browser prerequisite identity, migration hashes and `summary.json`. It requires real process0, selected file presence, nonempty executed tests and the lane's explicit skip/not-applicable policy. Command logs are limited to8MiB, a Vitest report to16MiB, each test invocation to600s; Docker readiness/operations have smaller fixed bounds. Native files use one Vitest worker with file parallelism disabled.

Timeout/force/unknown return is failure. Owned command-session termination does not prove every detached browser returned; forced cases are marked unknown and require the caller's local cleanup/accounting. Normal tests retain their original close/finally behavior. The PG fixture stop acts only on its newly created and label-verified ID. These scripts do not replace test assertions with exit-code-only or skip-as-pass checks.

No GitHub workflow is enabled or added. Runtime/fixture/tool execution remains separate from source publication and any production or VPS authority.

## Fixture source correction

The initial PG attempt failed before any repository SQL or test: its temporary server listened under `/tmp`, while the official entrypoint's own SQL client used `/var/run/postgresql`. That failed attempt and stopped container remain separate RED evidence, not a successful verification. The socket correction above was derived from that exact stopped image's `docker-entrypoint.sh` (SHA256 `aa35cfa675a64ac7687909c83a98798c9ff72ab3855722a0d9643e48408b6c12`) and named-user metadata. No environment-only PGHOST workaround is used, and no capabilities or writable root were added. A source correction does not establish a successful subsequent run.

The initial full browser+PG invocation completed47 current-product tests in its first file successfully, then the old helper rejected that file's one deliberately skipped base-only case. That helper classification failure and its raw48-case report remain RED evidence. The explicit classification/selection correction does not rewrite that result or replay those47 passes; remaining files may be selected separately after review and runtime admission.
