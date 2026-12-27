# Isolated E2E local stack

Mission `VERIFLOW-REQUIRED-CHECKBOX-FIX-20260910`. Unique Docker project `veriflowchkbox20260910`.

Do **not** run inherited `docker compose up --build`, `pnpm deploy:vps`, `pnpm seed:pilots`, or anything that talks to `203.0.113.10`.

Test-only stamped identity: worktree SHA `$(git rev-parse HEAD)`. That is **not** the original deployment SHA.

## Isolation

Runtime sits on `veriflowchkbox20260910_internal` (`internal: true`). Outbound to the public internet must fail. Host publishes `127.0.0.1` only: Postgres `25432`, Redis `26379`, API `24000`, fixture HTTP `23310`. Fixture TLS (`https://fixture.example.test`) is internal-only.

`0.0.0.0` **inside** a container is not host exposure.

## Commands

```bash
export E2E_RUNTIME_DIR=/tmp/veriflow-required-checkbox-fix-20260910
export E2E_ENV_FILE=$E2E_RUNTIME_DIR/.env.local
cd infra/test/isolated-e2e
bash generate-env.sh
# Pull images on the host, then:
docker compose --project-name veriflowchkbox20260910 --env-file "$E2E_ENV_FILE" -f compose.yml up -d postgres redis
bash isolation-proof.sh
```

Never `docker system prune`. Never `down -v`. Stop this project only; keep volumes.

## Worker CA trust is fail-closed

`worker-entrypoint.sh` stops with `worker-entrypoint: FATAL: ...; worker not started` (exit 1), before `setpriv ... node dist/main.js`, when:

- the Caddy root CA is still absent after 30 s;
- `update-ca-certificates` fails;
- NSS init or import fails;
- the readback of `/home/pwuser/.pki/nssdb` does not show exactly one `veriflow-fixture-ca` row with trust `C,,` holding exactly the CA file's PEM certificate.

Known limits (independent review, 2026-11-02): the readback asserts only the `veriflow-fixture-ca` row; it does not reject an additional, unrelated trusted root already present in the same NSS DB (the DB lives in the container's writable layer and only this script writes it). The test-only seams `VERIFLOW_E2E_ENTRYPOINT_ROOT` / `VERIFLOW_E2E_CA_WAIT_SECONDS` ship in the script; the guard test checks that compose, `env.example`, `generate-env.sh` and `Dockerfile.worker` never set them, but cannot check an external `E2E_ENV_FILE`.

A stale NSS DB with a rotated Caddy CA therefore stops the worker. Recreate the worker container to start from an empty DB. `VERIFLOW_E2E_ENTRYPOINT_ROOT` and `VERIFLOW_E2E_CA_WAIT_SECONDS` are test-only settings for `worker-entrypoint.test.mjs`. Do not put them in compose or the env file. The test runs the real script with real `certutil` on temporary roots: `node --test infra/test/isolated-e2e/worker-entrypoint.test.mjs`, or the `tls` lane of `scripts/offline-verify/verify.py`. Neither the image nor the stack is built or run by that test.

`entrypoint-image-check.sh` is a manual check. It runs the script in the pinned worker base image (`mcr.microsoft.com/playwright:v1.61.1-noble@sha256:5b8f…`, which must already be pulled), mounted at `/entrypoint.sh` as compose does. Containers run with `--network=none`, narrow capabilities and a runtime synthetic CA. The host's noble `certutil` is bind-mounted read-only in place of the image's `apt-get install libnss3-tools`, so this approximates the worker image rather than proving it. On 2026-11-01 it gave `PASS` for this script: a valid CA admits a stand-in worker as pwuser (1001) and the `C,,` row is readable. With the pre-fix script given as `$1` it gave `FAIL`: a corrupt or absent CA still admitted the worker.

## Fixture adapter disclosure

`seed-fixture-catalogue.mjs` inserts a precompiled VNext semantic adapter and an approval row. That **bypasses** Discovery / Adapter Factory / observation / operator laboratory approve. It does **not** prove autonomous onboarding. Canonical project-create, frozen domain-batch, queue delivery and worker/browser still run.

The API container is internal-only. Host publish of `:24000` does not bind on this Docker (internal network). Drive the journey from a client on `veriflowchkbox20260910_internal`:

```bash
export NVM_DIR="$HOME/.nvm"; . "$NVM_DIR/nvm.sh"; nvm use 24.21.0
set -a; . "$E2E_ENV_FILE"; set +a
pnpm install --frozen-lockfile --ignore-scripts
pnpm --filter @veriflow/api prisma:generate
pnpm --filter @veriflow/api prisma:migrate
pnpm --filter @veriflow/api seed
chmod 700 "$E2E_RUNTIME_DIR/storage" "$E2E_RUNTIME_DIR/storage/secrets"
chmod 600 "$E2E_RUNTIME_DIR/storage/secrets/"*.json
node infra/test/isolated-e2e/seed-fixture-catalogue.mjs
docker compose --project-name veriflowchkbox20260910 --env-file "$E2E_ENV_FILE" -f compose.yml build fixture api worker
docker compose --project-name veriflowchkbox20260910 --env-file "$E2E_ENV_FILE" -f compose.yml up -d --no-build fixture fixture-tls api worker
docker run --rm --network veriflowchkbox20260910_internal \
  -v "$E2E_RUNTIME_DIR:$E2E_RUNTIME_DIR" \
  -v "$(pwd):/harness:ro" \
  -e E2E_RUNTIME_DIR -e E2E_ENV_FILE \
  -e API_BASE_URL=http://api:4000/api \
  -e E2E_FIXTURE_HTTP_ORIGIN=http://fixture:3310 \
  node:24-bookworm-slim@sha256:6f7b03f7c2c8e2e784dcf9295400527b9b1270fd37b7e9a7285cf83b6951452d \
  node /harness/infra/test/isolated-e2e/journey.mjs
```

## Stop

```bash
docker compose --project-name veriflowchkbox20260910 --env-file "$E2E_ENV_FILE" -f compose.yml --profile probe stop
```
