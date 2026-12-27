#!/usr/bin/env bash
# Generate dummy local secrets into /tmp. Never reads incoming/TOTP/real env.
set -euo pipefail

OUT_DIR="${OV_RUNTIME_DIR:-/tmp/veriflow-offline-verification-20260909}"
OUT_FILE="${OUT_DIR}/.env.local"
SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
SOURCE_SHA="$(bash "${SCRIPT_DIR}/../../deploy/release-revision.sh" assert-source "${SOURCE_SHA:-}")"
BUILD_TIME="$(date -u +%Y-%m-%dT%H:%M:%SZ)"

# Initialization is not a restart: rotating these values while volumes remain
# would disconnect the application from its retained database. Never overwrite.
if [[ -e "${OUT_DIR}" || -L "${OUT_DIR}" ]]; then
  echo "Refusing existing or retained runtime data; reuse its private environment for restart, or choose a fresh directory AND fresh isolated volumes." >&2
  exit 1
fi
for tool in openssl python3; do
  command -v "${tool}" >/dev/null 2>&1 || { echo "Required local generator tool is missing: ${tool}" >&2; exit 1; }
done
umask 077
set -o noclobber
# Atomically reserve a NEW runtime directory; its parent must already exist.
mkdir -m 700 -- "${OUT_DIR}"

rand_alnum() {
  local n="${1:-32}"
  openssl rand -base64 48 | tr -dc 'A-Za-z0-9' | head -c "${n}"
}

rand_base32() {
  python3 -c "import base64,os; print(base64.b32encode(os.urandom(20)).decode('ascii').rstrip('='))"
}

PG_PASSWORD="$(rand_alnum 32)"
JWT_SECRET="$(rand_alnum 48)"
ADMIN_PASSWORD="$(rand_alnum 24)"
ADMIN_TOTP="$(rand_base32)"
WORKER_TOKEN="$(rand_alnum 40)"
FIXTURE_ADMIN="$(rand_alnum 32)"
FIXTURE_SESSION="$(rand_alnum 40)"

umask 077
cat > "${OUT_FILE}" <<EOF
# Generated ${BUILD_TIME}. Dummy local secrets only.
# Test-only stamped identity = clean checkout SHA ${SOURCE_SHA} (NOT original deployment SHA).
COMPOSE_PROJECT_NAME=veriflowov20260909
VERIFLOW_BUILD_SHA=${SOURCE_SHA}
VERIFLOW_BUILD_TIME=${BUILD_TIME}

APP_DOMAIN=offline-verification.test
PUBLIC_APP_URL=http://127.0.0.1:13000
CADDY_EMAIL=offline@offline-verification.test
CORS_ALLOWED_ORIGINS=http://127.0.0.1:13000

POSTGRES_DB=veriflow_ov
POSTGRES_USER=veriflow_ov
POSTGRES_PASSWORD=${PG_PASSWORD}
OV_POSTGRES_HOST_PORT=15432
DATABASE_URL=postgresql://veriflow_ov:${PG_PASSWORD}@127.0.0.1:15432/veriflow_ov?schema=public
CANONICAL_CONSISTENCY_TEST_DATABASE_URL=postgresql://veriflow_ov:${PG_PASSWORD}@127.0.0.1:15432/veriflow_ov?schema=public
RESEARCH_BATCH_TEST_DATABASE_URL=postgresql://veriflow_ov:${PG_PASSWORD}@127.0.0.1:15432/veriflow_ov?schema=public
PRODUCTION_BOOTSTRAP_TEST_DATABASE_URL=postgresql://veriflow_ov:${PG_PASSWORD}@127.0.0.1:15432/veriflow_ov?schema=public
PRODUCTION_BOOTSTRAP_TEST_REDIS_URL=redis://127.0.0.1:16379

REDIS_URL=redis://127.0.0.1:16379
OV_REDIS_HOST_PORT=16379

NODE_ENV=test
API_PORT=4000
OV_API_HOST_PORT=14000
API_HOST_PORT=14000
WEB_PORT=3000
OV_FIXTURE_HOST_PORT=13310
NEXT_PUBLIC_API_URL=http://127.0.0.1:14000/api
INTERNAL_API_URL=http://127.0.0.1:14000
API_BASE_URL=http://127.0.0.1:14000/api

JWT_SECRET=${JWT_SECRET}
ADMIN_EMAIL=admin@offline-verification.test
ADMIN_PASSWORD=${ADMIN_PASSWORD}
ADMIN_TOTP_SECRET_BASE32=${ADMIN_TOTP}
AUTH_COOKIE_SECURE=false
AUTH_LOGIN_MAX_ATTEMPTS=5
AUTH_LOGIN_WINDOW_MS=900000
AUTH_LOGIN_BLOCK_MS=900000
AUTH_ACCESS_TOKEN_TTL_SECONDS=10800
WORKER_CALLBACK_TOKEN=${WORKER_TOKEN}

SECRETS_DIR=${OUT_DIR}/storage/secrets
REPORTS_DIR=${OUT_DIR}/reports
WORKER_ARTIFACTS_DIR=${OUT_DIR}/artifacts
PLATFORM_ARTIFACTS_DIR=${OUT_DIR}/artifacts
WORKER_HEARTBEAT_FILE=${OUT_DIR}/artifacts/worker-heartbeat.json
CAPTCHA_BUDGET_STATE_PATH=${OUT_DIR}/artifacts/captcha-budget.json

FIXTURE_HOSTNAME=fixture.example.test
FIXTURE_PUBLIC_ORIGIN=http://127.0.0.1:13310
FIXTURE_ADMIN_TOKEN=${FIXTURE_ADMIN}
FIXTURE_SESSION_SECRET=${FIXTURE_SESSION}
E2E_FIXTURE_ENABLED=true
E2E_FIXTURE_PUBLIC_ORIGIN=http://127.0.0.1:13310
WORKER_CONTROLLED_PRIVATE_HOSTS=fixture.example.test

AI_PROVIDER_ENABLED=false
BROWSER_EXECUTION_ENABLED=false
REGISTRATION_MUTATION_ENABLED=false
PLACEMENT_MUTATION_ENABLED=false
TYPED_API_EXECUTION_ENABLED=false
LEGACY_EXECUTOR_ENABLED=false
VNEXT_EXACT_AUTHORITY_EXECUTION_ENABLED=false
VNEXT_SHADOW_ENABLED=false
VNEXT_LIVE_COHORT_ENABLED=false
NEW_PLATFORM_PIPELINE=false
NEW_ADAPTER_RESOLVER=false
NEW_PLATFORM_UI=false
PLATFORM_CANARY_EXECUTION=false
PLATFORM_PRODUCTION_CANARY=false
AUTHENTICATED_READONLY_DISCOVERY=false
AI_EVIDENCE_ACQUISITION_ENABLED=false
AI_ADAPTER_AUTO_PROMOTION=false
LEARNING_WAVES_ENABLED=false
PUBLIC_REGISTRATION_AUTORUN_ENABLED=false
PUBLIC_REGISTRATION_DISCOVERY_ENABLED=false
PUBLIC_REGISTRATION_AUTORUN_ALLOW_CAPTCHA=false
PUBLIC_REGISTRATION_AUTORUN_ALLOW_PLACEMENT_WRITES=false
CMS_PROBE_SCHEDULER_ENABLED=false
CMS_PROBE_SCHEDULER_RUN_ON_START=false
SITE_CHECK_SCHEDULER_ENABLED=false
SITE_CHECK_SCHEDULER_RUN_ON_START=false
STALE_JOBS_RECOVERY_ENABLED=false
ARTIFACT_RETENTION_ENABLED=false
ARTIFACT_RETENTION_RUN_ON_START=false
URL_TO_ACTIVE_CAPTCHA_ENABLED=false
CMS_CANARY_RUN_SCHEDULER_ENABLED=false
CMS_CANARY_RUN_SCHEDULER_RUN_ON_START=false

OPENAI_API_KEY=
OPENAI_API_BASE_URL=http://127.0.0.1:9
CAPTCHA_PROVIDER=
CAPMONSTER_API_KEY=
CAPMONSTER_API_BASE_URL=http://127.0.0.1:9
CAPGURU_API_KEY=
CAPGURU_API_BASE_URL=http://127.0.0.1:9
RUCAPTCHA_API_KEY=
RUCAPTCHA_API_BASE_URL=http://127.0.0.1:9
SERPAPI_KEY=
SERPER_API_KEY=
AHREFS_API_KEY=
DISCOVERY_AHREFS_RETRY_ATTEMPTS=1
MONITOR_ALERT_WEBHOOK_URL=

QUEUE_MAX_ACTIVE_JOBS=1
SITE_MAX_CONCURRENT_PER_DOMAIN=1
SITE_MAX_CONCURRENT_PER_SITE=1
PROJECT_MAX_CONCURRENT_JOBS=1
PROXY_POOL_MAX_CONCURRENT_JOBS=1
WORKER_CONCURRENCY=1
PLACEMENT_SUCCESS_POLICY=prefer_public_fallback_persisted
EOF

mkdir -p "${OUT_DIR}/storage/secrets" "${OUT_DIR}/reports" "${OUT_DIR}/artifacts" "${OUT_DIR}/evidence"
chmod 700 "${OUT_DIR}/storage" "${OUT_DIR}/storage/secrets"
echo "Wrote ${OUT_FILE}"
echo "SOURCE_SHA=${SOURCE_SHA}"
echo "NOTE=clean checkout SHA is a test-only stamp, not original deployment SHA"
