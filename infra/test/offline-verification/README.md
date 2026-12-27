# Offline verification local stack

Mission `VERIFLOW-OFFLINE-VERIFICATION-20260909`. Isolated data plane only.

Do **not** run inherited `docker compose up --build`, `pnpm deploy:vps`, `pnpm seed:pilots`, readiness/live scripts, or anything that talks to `203.0.113.10`.

Test-only stamped identity: ZIP import SHA `50736e18e6f8eee793d44ff7010714c453bea587`. That is **not** the original deployment SHA.

## Inventory first

```bash
docker ps -a
docker volume ls
docker network ls
```

Never `docker system prune`. Never reuse existing volumes.

## Generate dummy env (writes /tmp, not the repo)

```bash
cd infra/test/offline-verification
bash generate-env.sh
```

## Pull images on the host (this is the only intended registry access)

```bash
docker pull postgres:17-alpine@sha256:979c4379dd698aba0b890599a6104e082035f98ef31d9b9291ec22f2b13059ca
docker pull redis:8-alpine@sha256:09160599abd229764c0fb44cb6be640294e1d360a54b19985ab4843dcf2d90f1
docker pull busybox:1.37.0
```

## Start postgres + redis

```bash
export OV_ENV_FILE=/tmp/veriflow-offline-verification-20260909/.env.local
docker compose --project-name veriflowov20260909 --env-file "$OV_ENV_FILE" -f compose.yml up -d postgres redis
```

## Prove isolation

```bash
bash isolation-proof.sh
```

Runtime containers sit on `veriflowov20260909_internal` (`internal: true`). Outbound to the public internet and the inherited VPS must fail. Postgres/redis on that network must succeed. Host publishes `127.0.0.1:15432` and `127.0.0.1:16379` only.

## Restart later (volumes are kept)

```bash
docker compose --project-name veriflowov20260909 --env-file /tmp/veriflow-offline-verification-20260909/.env.local -f compose.yml up -d postgres redis
```

If `.env.local` was deleted, re-run `generate-env.sh` (new dummy secrets; existing volume still has the previous DB password — either keep the old env file or recreate the volume **only after an explicit decision**).

## Stop this project only

```bash
docker compose --project-name veriflowov20260909 --env-file /tmp/veriflow-offline-verification-20260909/.env.local -f compose.yml --profile probe --profile fixture stop
```

Do not `down -v`. Preserve `veriflowov20260909_pgdata` / `_redisdata` / `_fixturedata` for rerun.

## Host tests

For **migrate** you may `source` `/tmp/veriflow-offline-verification-20260909/.env.local`.

For **vitest**, export only the Postgres/Redis URL variables. Sourcing the whole dummy file rewrites `RUCAPTCHA_API_BASE_URL` (and similar) to `http://127.0.0.1:9` and contaminates tests that expect product defaults.

Postgres suites skip unless `CANONICAL_CONSISTENCY_TEST_DATABASE_URL`, `RESEARCH_BATCH_TEST_DATABASE_URL`, and/or `PRODUCTION_BOOTSTRAP_TEST_DATABASE_URL` are set.
