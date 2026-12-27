#!/usr/bin/env bash
# Demonstrate that runtime containers have no outbound route except the local
# test network. Must be run AFTER postgres/redis are up on veriflowov20260909.
set -euo pipefail

COMPOSE_FILE="$(cd "$(dirname "$0")" && pwd)/compose.yml"
ENV_FILE="${OV_ENV_FILE:-/tmp/veriflow-offline-verification-20260909/.env.local}"
PROJECT="veriflowov20260909"
NETWORK="${PROJECT}_internal"
EVIDENCE_DIR="${OV_RUNTIME_DIR:-/tmp/veriflow-offline-verification-20260909}/evidence"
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
  docker volume ls --format '{{.Name}}' | grep -E '^veriflowov20260909' || true
  echo
  echo "== networks =="
  docker network inspect "${NETWORK}" --format 'name={{.Name}} internal={{.Internal}} driver={{.Driver}} containers={{range $k,$v := .Containers}}{{$v.Name}} {{end}}'
  echo
  echo "== host listeners (must be 127.0.0.1, never 0.0.0.0 for OV ports) =="
  ss -lntp 2>/dev/null | grep -E ':(15432|16379|13310|14000|13000)\b' || netstat -lntp 2>/dev/null | grep -E ':(15432|16379|13310|14000|13000)\b' || true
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
# Use RFC 5737 TEST-NET-1 and a public resolver; both must be unreachable.
set +e
run_probe external_ipv4 http://1.1.1.1/
ext_rc=$?
run_probe test_net_1 http://192.0.2.1/
testnet_rc=$?
set -e
# DNS to public resolvers should also fail or time out.
echo "PROBE dns_public: nslookup example.com 1.1.1.1" | tee -a "${PROOF}"
set +e
docker exec "${PROBE_ID}" nslookup example.com 1.1.1.1 >>"${PROOF}" 2>&1
dns_rc=$?
set -e
echo "PROBE dns_public exit=${dns_rc}" | tee -a "${PROOF}"

# Local test network must work: postgres and redis answer on the compose DNS names.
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

if [[ "${fail}" -ne 0 ]]; then
  echo "isolation_proof_FAILED $(date -u +%Y-%m-%dT%H:%M:%SZ)" | tee -a "${PROOF}"
  exit 1
fi

echo "isolation_proof_PASSED $(date -u +%Y-%m-%dT%H:%M:%SZ)" | tee -a "${PROOF}"
echo "proof_file=${PROOF}"
