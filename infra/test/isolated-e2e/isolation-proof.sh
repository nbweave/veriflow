#!/usr/bin/env bash
# Demonstrate that runtime containers have no outbound route except the local
# test network. Must be run AFTER postgres/redis are up on veriflowchkbox20260910.
set -euo pipefail

COMPOSE_FILE="$(cd "$(dirname "$0")" && pwd)/compose.yml"
ENV_FILE="${E2E_ENV_FILE:-${E2E_RUNTIME_DIR:-/tmp/veriflow-required-checkbox-fix-20260910}/.env.local}"
PROJECT="${E2E_PROJECT:-veriflowchkbox20260910}"
RESOURCE_PREFIX="${E2E_RESOURCE_PREFIX:-veriflowchkbox20260910}"
NETWORK="${RESOURCE_PREFIX}_internal"

# The port checks below must test the ports this run actually published, not the defaults. They were reading the
# shell only, so running the proof from a fresh shell silently checked the wrong four ports -- the same class of
# mistake as leaving them out of the generated env. Take them from the env file when the shell does not say.
if [[ -f "${ENV_FILE}" ]]; then
  for v in E2E_POSTGRES_HOST_PORT E2E_REDIS_HOST_PORT E2E_API_HOST_PORT E2E_FIXTURE_HOST_PORT E2E_RESOURCE_PREFIX; do
    if [[ -z "${!v:-}" ]]; then
      val="$(sed -n "s/^${v}=//p" "${ENV_FILE}" | tail -1)"
      [[ -n "${val}" ]] && export "${v}=${val}"
    fi
  done
  RESOURCE_PREFIX="${E2E_RESOURCE_PREFIX:-${RESOURCE_PREFIX}}"
  NETWORK="${RESOURCE_PREFIX}_internal"
fi

# A proof that inventories the wrong project proves nothing and still prints PASSED. Refuse both ways it can
# happen: a project with no containers at all, and a project whose name disagrees with the env file being used.
if [[ -f "${ENV_FILE}" ]]; then
  env_project="$(sed -n 's/^COMPOSE_PROJECT_NAME=//p' "${ENV_FILE}" | tail -1)"
  if [[ -n "${env_project}" && "${env_project}" != "${PROJECT}" ]]; then
    echo "Refusing: E2E_PROJECT=${PROJECT} disagrees with COMPOSE_PROJECT_NAME=${env_project} in ${ENV_FILE}." >&2
    exit 1
  fi
fi
if [[ -z "$(docker ps -a --filter "label=com.docker.compose.project=${PROJECT}" --format '{{.Names}}')" ]]; then
  echo "Refusing: no containers belong to project ${PROJECT}; an empty inventory is not a passing proof." >&2
  exit 1
fi
EVIDENCE_DIR="${E2E_RUNTIME_DIR:-/tmp/veriflow-required-checkbox-fix-20260910}/evidence"
mkdir -p "${EVIDENCE_DIR}"
PROOF="${EVIDENCE_DIR}/isolation-proof.txt"

{
  echo "isolation_proof_started $(date -u +%Y-%m-%dT%H:%M:%SZ)"
  echo "project=${PROJECT}"
  echo "network=${NETWORK}"
  echo
  echo "== docker inventory (this project only) =="
  docker ps -a --filter "label=com.docker.compose.project=${PROJECT}" --format 'name={{.Names}} status={{.Status}} ports={{.Ports}}'
  echo
  echo "== volumes =="
  docker volume ls --format '{{.Name}}' | grep -E "^${RESOURCE_PREFIX}" || true
  echo
  echo "== foreign volumes (must not be used) =="
  docker volume ls --format '{{.Name}}' | grep -E '^(postgres_data|redis_data|veriflowov20260909)' || true
  echo
  echo "== networks =="
  docker network inspect "${NETWORK}" --format 'name={{.Name}} internal={{.Internal}} driver={{.Driver}} containers={{range $k,$v := .Containers}}{{$v.Name}} {{end}}'
  echo
  echo "== host listeners (must be 127.0.0.1, never 0.0.0.0 for E2E ports) =="
  ss -lntp 2>/dev/null | grep -E ":(${E2E_POSTGRES_HOST_PORT:-25432}|${E2E_REDIS_HOST_PORT:-26379}|${E2E_API_HOST_PORT:-24000}|${E2E_FIXTURE_HOST_PORT:-23310})\\b" || netstat -lntp 2>/dev/null | grep -E ":(${E2E_POSTGRES_HOST_PORT:-25432}|${E2E_REDIS_HOST_PORT:-26379}|${E2E_API_HOST_PORT:-24000}|${E2E_FIXTURE_HOST_PORT:-23310})\\b" || true
  echo
} | tee "${PROOF}"

compose=(docker compose --project-name "${PROJECT}" --env-file "${ENV_FILE}" -f "${COMPOSE_FILE}")

echo "== start probe on internal network ==" | tee -a "${PROOF}"
"${compose[@]}" --profile probe up -d --no-build probe
PROBE_ID="$("${compose[@]}" --profile probe ps -q probe)"
test -n "${PROBE_ID}"

run_probe() {
  local label="$1"; shift
  echo "PROBE ${label}: $*" | tee -a "${PROOF}"
  local rc=0
  docker exec "${PROBE_ID}" wget -T 3 -q -O- "$@" >>"${PROOF}" 2>&1 || rc=$?
  echo "PROBE ${label} exit=${rc}" | tee -a "${PROOF}"
  return "${rc}"
}

# Do not send packets to the inherited production VPS even as a negative probe.
set +e
run_probe external_ipv4 http://1.1.1.1/
ext_rc=$?
run_probe test_net_1 http://192.0.2.1/
testnet_rc=$?
set -e
echo "PROBE dns_public: nslookup example.com 1.1.1.1" | tee -a "${PROOF}"
set +e
docker exec "${PROBE_ID}" nslookup example.com 1.1.1.1 >>"${PROOF}" 2>&1
dns_rc=$?
set -e
echo "PROBE dns_public exit=${dns_rc}" | tee -a "${PROOF}"

echo "PROBE postgres_tcp: nc -z -w 3 postgres 5432" | tee -a "${PROOF}"
set +e
docker exec "${PROBE_ID}" nc -z -w 3 postgres 5432
pg_rc=$?
set -e
echo "PROBE postgres_tcp exit=${pg_rc}" | tee -a "${PROOF}"

echo "PROBE redis_tcp: nc -z -w 3 redis 6379" | tee -a "${PROOF}"
set +e
docker exec "${PROBE_ID}" nc -z -w 3 redis 6379
redis_rc=$?
set -e
echo "PROBE redis_tcp exit=${redis_rc}" | tee -a "${PROOF}"

fail=0
if [[ "${ext_rc}" -eq 0 || "${testnet_rc}" -eq 0 ]]; then
  echo "FAIL: outbound HTTP unexpectedly succeeded" | tee -a "${PROOF}"
  fail=1
fi
if [[ "${pg_rc}" -ne 0 || "${redis_rc}" -ne 0 ]]; then
  echo "FAIL: local test network did not reach postgres/redis" | tee -a "${PROOF}"
  fail=1
fi

internal="$(docker network inspect "${NETWORK}" --format '{{.Internal}}')"
if [[ "${internal}" != "true" ]]; then
  echo "FAIL: network ${NETWORK} internal=${internal}" | tee -a "${PROOF}"
  fail=1
fi

published="$(ss -lntp 2>/dev/null | grep -E ":(${E2E_POSTGRES_HOST_PORT:-25432}|${E2E_REDIS_HOST_PORT:-26379}|${E2E_API_HOST_PORT:-24000}|${E2E_FIXTURE_HOST_PORT:-23310})\\b" || true)"
if echo "${published}" | grep -qE "0\.0\.0\.0:(${E2E_POSTGRES_HOST_PORT:-25432}|${E2E_REDIS_HOST_PORT:-26379}|${E2E_API_HOST_PORT:-24000}|${E2E_FIXTURE_HOST_PORT:-23310})"; then
  echo "FAIL: E2E ports published on 0.0.0.0" | tee -a "${PROOF}"
  fail=1
fi

if docker volume ls --format '{{.Name}}' | grep -qx 'postgres_data'; then
  echo "NOTE: inherited postgres_data volume exists but is not attached to this project" | tee -a "${PROOF}"
fi

if [[ "${fail}" -ne 0 ]]; then
  echo "isolation_proof_FAILED $(date -u +%Y-%m-%dT%H:%M:%SZ)" | tee -a "${PROOF}"
  exit 1
fi

echo "isolation_proof_PASSED $(date -u +%Y-%m-%dT%H:%M:%SZ)" | tee -a "${PROOF}"
echo "proof_file=${PROOF}"
