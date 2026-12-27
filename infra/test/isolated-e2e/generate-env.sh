#!/usr/bin/env bash
# Generate dummy local secrets into /tmp. Never reads incoming/TOTP/real env.
set -euo pipefail

OUT_DIR="${E2E_RUNTIME_DIR:-/tmp/veriflow-required-checkbox-fix-20260910}"
OUT_FILE="${OUT_DIR}/.env.local"
SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
# PRODUCT identity and HARNESS identity are different things, and conflating them produces misleading metadata.
#
# assert-source derives the stamp from THIS worktree's HEAD and refuses a dirty tree or a relabel. That is correct
# when the harness and the product are the same commit. It stops being correct the moment the harness is edited:
# the product images are unchanged, but the stamp would follow the harness and claim a revision the product never
# had.
#
# So when E2E_PRODUCT_SHA is given, the product identity comes from it and is checked against the images that are
# present, and the harness's own commit and dirtiness are recorded separately rather than hidden.
#
# Be exact about the strength of that check, because an earlier version of this comment overstated it.
# verify-images compares org.opencontainers.image.revision, and apps/api/Dockerfile sets that label verbatim from
# the VERIFLOW_BUILD_SHA build argument after a format check only. The label therefore attests that SOMEONE built
# with that argument. It does NOT attest which source produced the image: any tree can build an image bearing any
# SHA. It is a drift check, not provenance.
#
# Two consequences worth knowing before trusting a stamp:
#   * the check runs HERE, and the documented flow may afterwards `compose build api worker`, which re-tags the
#     same names from whatever is in this worktree. Nothing re-verifies at `up`. To keep the stamp meaningful,
#     bring the product services up with --no-build against images you did not just rebuild.
#   * real provenance comes from the image DIGEST matching an image whose origin is known -- for example the ids
#     recorded when a deployment installed them -- not from this label.
# Host ports are resolved once here. They used to be written as literals while the knobs beside them were
# variables, so a second project produced an env file pointing at the FIRST project's database -- and the README
# runs prisma:migrate from the host with that file. That is the cross-project contamination this scoping exists to
# prevent, so the URLs below are built from these values rather than repeating them.
E2E_POSTGRES_HOST_PORT="${E2E_POSTGRES_HOST_PORT:-25432}"
E2E_REDIS_HOST_PORT="${E2E_REDIS_HOST_PORT:-26379}"
E2E_API_HOST_PORT="${E2E_API_HOST_PORT:-24000}"
E2E_FIXTURE_HOST_PORT="${E2E_FIXTURE_HOST_PORT:-23310}"
E2E_WEB_HOST_PORT="${E2E_WEB_HOST_PORT:-23000}"
E2E_INTERNAL_SUBNET="${E2E_INTERNAL_SUBNET:-172.30.210.0/24}"
E2E_FIXTURE_IPV4="${E2E_FIXTURE_IPV4:-172.30.210.10}"
# The product validates the fixture address, and Docker refuses an endpoint outside the network's subnet. Refuse
# here instead, where the message can say which two values disagree.
python3 -c 'import ipaddress,sys; sys.exit(0 if ipaddress.ip_address(sys.argv[2]) in ipaddress.ip_network(sys.argv[1]) else 1)' \
  "${E2E_INTERNAL_SUBNET}" "${E2E_FIXTURE_IPV4}" \
  || { echo "E2E_FIXTURE_IPV4=${E2E_FIXTURE_IPV4} is not inside E2E_INTERNAL_SUBNET=${E2E_INTERNAL_SUBNET}." >&2; exit 1; }

HARNESS_SHA="$(git -C "${SCRIPT_DIR}/../../.." rev-parse --verify 'HEAD^{commit}' 2>/dev/null || echo unknown)"
HARNESS_DIRTY=no
if [[ -n "$(git -C "${SCRIPT_DIR}/../../.." status --porcelain --untracked-files=all 2>/dev/null)" ]]; then
  HARNESS_DIRTY=yes
fi
if [[ -n "${E2E_PRODUCT_SHA:-}" ]]; then
  SOURCE_SHA="${E2E_PRODUCT_SHA}"
  bash "${SCRIPT_DIR}/../../deploy/release-revision.sh" verify-images "${SOURCE_SHA}" \
    "veriflow/api:${SOURCE_SHA}" "veriflow/worker:${SOURCE_SHA}" "veriflow/fixture:${SOURCE_SHA}" >&2 \
    || { echo "Product images do not carry ${SOURCE_SHA}; refusing to stamp an identity the images do not claim." >&2; exit 1; }
else
  SOURCE_SHA="$(bash "${SCRIPT_DIR}/../../deploy/release-revision.sh" assert-source "${SOURCE_SHA:-}")"
fi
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
COMPOSE_PROJECT_NAME=${COMPOSE_PROJECT_NAME_OVERRIDE:-veriflowchkbox20260910}
VERIFLOW_BUILD_SHA=${SOURCE_SHA}
E2E_HARNESS_SHA=${HARNESS_SHA}
E2E_HARNESS_DIRTY=${HARNESS_DIRTY}
E2E_RESOURCE_PREFIX=${E2E_RESOURCE_PREFIX:-veriflowchkbox20260910}
E2E_INTERNAL_SUBNET=${E2E_INTERNAL_SUBNET}
E2E_FIXTURE_IPV4=${E2E_FIXTURE_IPV4}
E2E_PROJECT=${E2E_PROJECT:-${COMPOSE_PROJECT_NAME_OVERRIDE:-veriflowchkbox20260910}}
VERIFLOW_BUILD_TIME=${BUILD_TIME}

APP_DOMAIN=isolated-e2e.test
PUBLIC_APP_URL=http://127.0.0.1:${E2E_WEB_HOST_PORT}
CADDY_EMAIL=isolated@isolated-e2e.test
CORS_ALLOWED_ORIGINS=http://127.0.0.1:${E2E_WEB_HOST_PORT},http://127.0.0.1:${E2E_API_HOST_PORT}

POSTGRES_DB=veriflow_e2e
POSTGRES_USER=veriflow_e2e
POSTGRES_PASSWORD=${PG_PASSWORD}
E2E_POSTGRES_HOST_PORT=${E2E_POSTGRES_HOST_PORT}
DATABASE_URL=postgresql://veriflow_e2e:${PG_PASSWORD}@127.0.0.1:${E2E_POSTGRES_HOST_PORT}/veriflow_e2e?schema=public
CANONICAL_CONSISTENCY_TEST_DATABASE_URL=postgresql://veriflow_e2e:${PG_PASSWORD}@127.0.0.1:${E2E_POSTGRES_HOST_PORT}/veriflow_e2e?schema=public
RESEARCH_BATCH_TEST_DATABASE_URL=postgresql://veriflow_e2e:${PG_PASSWORD}@127.0.0.1:${E2E_POSTGRES_HOST_PORT}/veriflow_e2e?schema=public
PRODUCTION_BOOTSTRAP_TEST_DATABASE_URL=postgresql://veriflow_e2e:${PG_PASSWORD}@127.0.0.1:${E2E_POSTGRES_HOST_PORT}/veriflow_e2e?schema=public
PRODUCTION_BOOTSTRAP_TEST_REDIS_URL=redis://127.0.0.1:${E2E_REDIS_HOST_PORT}

REDIS_URL=redis://127.0.0.1:${E2E_REDIS_HOST_PORT}
E2E_REDIS_HOST_PORT=${E2E_REDIS_HOST_PORT}

NODE_ENV=production
API_PORT=4000
E2E_API_HOST_PORT=${E2E_API_HOST_PORT}
API_HOST_PORT=${E2E_API_HOST_PORT}
WEB_PORT=3000
E2E_FIXTURE_HOST_PORT=${E2E_FIXTURE_HOST_PORT}
NEXT_PUBLIC_API_URL=http://127.0.0.1:${E2E_API_HOST_PORT}/api
INTERNAL_API_URL=http://127.0.0.1:${E2E_API_HOST_PORT}
API_BASE_URL=http://127.0.0.1:${E2E_API_HOST_PORT}/api

JWT_SECRET=${JWT_SECRET}
ADMIN_EMAIL=admin@isolated-e2e.test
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
FIXTURE_PUBLIC_ORIGIN=https://fixture.example.test
FIXTURE_ADMIN_TOKEN=${FIXTURE_ADMIN}
FIXTURE_SESSION_SECRET=${FIXTURE_SESSION}
E2E_FIXTURE_ENABLED=true
E2E_FIXTURE_PUBLIC_ORIGIN=https://fixture.example.test
E2E_FIXTURE_INTERNAL_ORIGIN=http://fixture:3310
WORKER_CONTROLLED_PRIVATE_HOSTS=fixture.example.test
CANONICAL_CONTROLLED_FIXTURE_ORIGIN=https://fixture.example.test
CANONICAL_CONTROLLED_FIXTURE_IPV4=${E2E_FIXTURE_IPV4}

# Isolated fixture E2E: browser/register/place against the local fixture only.
# Paid provider bases stay closed. Schedulers that would call providers stay off.
AI_PROVIDER_ENABLED=false
BROWSER_EXECUTION_ENABLED=true
REGISTRATION_MUTATION_ENABLED=true
PLACEMENT_MUTATION_ENABLED=true
TYPED_API_EXECUTION_ENABLED=false
LEGACY_EXECUTOR_ENABLED=false
VNEXT_EXACT_AUTHORITY_EXECUTION_ENABLED=true
VNEXT_BROWSER_EXECUTION_PREPAID=true
VNEXT_MAILBOX_INVENTORY_PREPAID=true
VNEXT_SHADOW_ENABLED=false
VNEXT_LIVE_COHORT_ENABLED=false
NEW_PLATFORM_PIPELINE=true
NEW_ADAPTER_RESOLVER=true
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
BROWSER_POOL_MAX_BROWSERS=1
BROWSER_POOL_MAX_CONTEXTS_PER_BROWSER=1
PLACEMENT_SUCCESS_POLICY=prefer_public_fallback_persisted
WORKER_HEARTBEAT_INTERVAL_MS=10000
WORKER_HEARTBEAT_MAX_AGE_MS=45000
EOF

mkdir -p "${OUT_DIR}/storage/secrets" "${OUT_DIR}/reports" "${OUT_DIR}/artifacts" "${OUT_DIR}/evidence" "${OUT_DIR}/caddy-data" "${OUT_DIR}/caddy-config" "${OUT_DIR}/fixture-data"
chmod 700 "${OUT_DIR}/storage" "${OUT_DIR}/storage/secrets"
chmod 777 "${OUT_DIR}/artifacts" "${OUT_DIR}/reports" "${OUT_DIR}/fixture-data" "${OUT_DIR}/evidence"
echo "Wrote ${OUT_FILE}"
echo "SOURCE_SHA=${SOURCE_SHA}
HARNESS_SHA=${HARNESS_SHA} HARNESS_DIRTY=${HARNESS_DIRTY}"
echo "NOTE=Clean checkout SHA is a test-only stamp, not original deployment SHA"
