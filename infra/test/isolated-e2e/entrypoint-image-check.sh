#!/bin/sh
# Manual check, not wired into any runner: run worker-entrypoint.sh (or the
# script given as $1) inside the pinned worker base image, exactly where
# compose mounts it, and report whether it admits the worker.
#
#   sh infra/test/isolated-e2e/entrypoint-image-check.sh [entrypoint.sh]
#
# Needs: a local Docker daemon, the image below ALREADY pulled (--pull=never),
# openssl, and a host certutil from Ubuntu noble (default /usr/bin/certutil;
# override with CERTUTIL). That certutil is bind-mounted read-only in place of
# Dockerfile.worker's `apt-get install libnss3-tools`: an offline
# approximation, not the built worker-e2e image. Containers: --network=none,
# --rm, narrow capabilities, no-new-privileges, synthetic CA made at runtime,
# dist/main.js replaced by a read-only stand-in that reports what it got.
# Exit 0 only if: a valid CA admits the stand-in as pwuser with the NSS row
# readable, and a corrupt or absent CA stops before the stand-in runs.
set -eu

IMAGE='mcr.microsoft.com/playwright:v1.61.1-noble@sha256:5b8f294aff9041b7191c34a4bab3ac270157a28774d4b0660e9743297b697e48'
HERE=$(cd "$(dirname "$0")" && pwd)
ENTRYPOINT=$(realpath "${1:-$HERE/worker-entrypoint.sh}")
CERTUTIL=$(realpath "${CERTUTIL:-/usr/bin/certutil}")
[ -x "$ENTRYPOINT" ] || { echo "entrypoint $ENTRYPOINT must exist and be executable" >&2; exit 2; }
docker image inspect "$IMAGE" >/dev/null 2>&1 || { echo "pull $IMAGE first" >&2; exit 2; }

WORK=$(mktemp -d "${TMPDIR:-/tmp}/veriflow-entrypoint-image.XXXXXX")
trap 'rm -rf "$WORK"' EXIT
mkdir -p "$WORK/dist" "$WORK/valid/caddy/pki/authorities/local" \
  "$WORK/corrupt/caddy/pki/authorities/local" "$WORK/absent/caddy"
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -keyout "$WORK/ca.key" \
  -out "$WORK/valid/caddy/pki/authorities/local/root.crt" -days 1 \
  -subj "/CN=VeriFlow Synthetic Caddy-Like Root" \
  -addext basicConstraints=critical,CA:TRUE -addext keyUsage=critical,keyCertSign,cRLSign 2>/dev/null
rm -f "$WORK/ca.key"
printf -- '-----BEGIN CERTIFICATE-----\nbm90IGEgY2VydGlmaWNhdGU=\n-----END CERTIFICATE-----\n' \
  >"$WORK/corrupt/caddy/pki/authorities/local/root.crt"
cat >"$WORK/dist/main.js" <<'JS'
const { execFileSync } = require('node:child_process');
const listing = execFileSync('certutil', ['-d', `sql:${process.env.HOME}/.pki/nssdb`, '-L'], { encoding: 'utf8' });
console.log('STAND_IN_WORKER_STARTED ' + JSON.stringify({
  uid: process.getuid(), gid: process.getgid(), HOME: process.env.HOME, USER: process.env.USER,
  nssRows: listing.split('\n').filter((line) => line.startsWith('veriflow-fixture-ca')).map((line) => line.trim().split(/\s+/)),
}));
JS
chmod -R a+rX "$WORK"

run_case() {
  case_dir=$1
  shift
  docker run --rm --pull=never --network=none --label "veriflow.entrypoint-image-check=$case_dir" \
    --user 0:0 --cap-drop=ALL --cap-add=CHOWN --cap-add=DAC_OVERRIDE --cap-add=FOWNER \
    --cap-add=SETUID --cap-add=SETGID --security-opt=no-new-privileges --memory=512m --pids-limit=256 \
    -v "$ENTRYPOINT:/entrypoint.sh:ro" -v "$CERTUTIL:/usr/local/bin/certutil:ro" \
    -v "$WORK/$case_dir:/caddy:ro" -v "$WORK/dist:/app/apps/worker/dist:ro" --workdir /app/apps/worker \
    -e CADDY_ROOT_CA=/caddy/caddy/pki/authorities/local/root.crt \
    -e NODE_EXTRA_CA_CERTS=/etc/ssl/certs/ca-certificates.crt \
    "$@" --entrypoint /entrypoint.sh "$IMAGE" 2>&1
}

verdict=0
valid=$(run_case valid) || true
printf '== valid CA\n%s\n' "$valid"
printf '%s\n' "$valid" | grep -q '^STAND_IN_WORKER_STARTED .*"uid":1001,"gid":1001,"HOME":"/home/pwuser".*"nssRows":\[\["veriflow-fixture-ca","C,,"\]\]' ||
  { echo 'FAIL: valid CA did not admit the worker with a readable C,, row' >&2; verdict=1; }
for stop_case in corrupt absent; do
  output=$(run_case "$stop_case" -e VERIFLOW_E2E_CA_WAIT_SECONDS=2) && status=0 || status=$?
  printf '== %s CA (exit %s)\n%s\n' "$stop_case" "$status" "$output"
  if [ "$status" -eq 0 ] || printf '%s\n' "$output" | grep -q STAND_IN_WORKER_STARTED ||
    ! printf '%s\n' "$output" | grep -q 'worker-entrypoint: FATAL: .*; worker not started'; then
    echo "FAIL: $stop_case CA did not stop before the worker" >&2
    verdict=1
  fi
done
[ "$verdict" -eq 0 ] && echo 'PASS: entrypoint admits only a proven trust store in the worker base image'
exit "$verdict"
