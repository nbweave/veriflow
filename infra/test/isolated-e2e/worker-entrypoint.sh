#!/bin/sh
# Isolated-E2E only: install the Caddy local CA into system store and NSS db,
# then drop to pwuser (uid 1001). Does not disable TLS verification.
#
# Fails closed: if the CA never appears, or any trust step fails, or the NSS
# readback does not show exactly one "$NSS_NICKNAME" entry with trust
# "$NSS_TRUST" holding exactly the CA source certificate, the script exits
# non-zero BEFORE the worker (and therefore any browser) is started.
# Proven by infra/test/isolated-e2e/worker-entrypoint.test.mjs.
set -eu

CA_SRC="${CADDY_ROOT_CA:-/caddy/caddy/pki/authorities/local/root.crt}"

# Test seams for worker-entrypoint.test.mjs. compose.yml sets neither, so every
# path below is exactly the container path and the wait is the original 30s.
ROOT="${VERIFLOW_E2E_ENTRYPOINT_ROOT:-}"
CA_WAIT_SECONDS="${VERIFLOW_E2E_CA_WAIT_SECONDS:-30}"

PWUSER_HOME="$ROOT/home/pwuser"
NSS_DIR="$PWUSER_HOME/.pki/nssdb"
NSS_NICKNAME="veriflow-fixture-ca"
NSS_TRUST="C,,"
SYSTEM_CA_FILE="$ROOT/usr/local/share/ca-certificates/veriflow-fixture-e2e.crt"
AUTH_STATE_DIR="$ROOT/app/storage/secrets/fulfillment_auth"

die() {
  printf 'worker-entrypoint: FATAL: %s; worker not started\n' "$1" >&2
  exit 1
}

case "$ROOT" in
  '' | /*) ;;
  *) die "VERIFLOW_E2E_ENTRYPOINT_ROOT must be an absolute path" ;;
esac
case "$CA_WAIT_SECONDS" in
  '' | *[!0-9]*) die "VERIFLOW_E2E_CA_WAIT_SECONDS must be a non-negative integer" ;;
esac

# Base64 body of every PEM certificate block on stdin, whitespace removed.
pem_certificate_body() {
  sed -n '/-----BEGIN CERTIFICATE-----/,/-----END CERTIFICATE-----/p' | grep -v -e '-----' | tr -d ' \t\r\n'
}

verify_nss_trust() {
  listing=$(certutil -d "sql:$NSS_DIR" -L) || die "NSS readback: listing $NSS_DIR failed"
  # Exactly one row for the nickname, and its trust column must be exact.
  trust=$(printf '%s\n' "$listing" | awk -v nick="$NSS_NICKNAME" '$1 == nick { print (NF == 2 ? $2 : "<malformed>") }')
  [ "$trust" = "$NSS_TRUST" ] ||
    die "NSS readback: expected exactly one '$NSS_NICKNAME' entry with trust '$NSS_TRUST'"
  stored_pem=$(certutil -d "sql:$NSS_DIR" -L -n "$NSS_NICKNAME" -a) ||
    die "NSS readback: reading '$NSS_NICKNAME' failed"
  stored=$(printf '%s\n' "$stored_pem" | pem_certificate_body)
  expected=$(pem_certificate_body <"$CA_SRC")
  [ -n "$expected" ] || die "NSS readback: $CA_SRC holds no PEM certificate to compare"
  [ "$stored" = "$expected" ] ||
    die "NSS readback: '$NSS_NICKNAME' does not hold exactly the certificate in $CA_SRC"
}

# Wait for Caddy root CA to appear if Caddy is still starting up
waited=0
while [ ! -f "$CA_SRC" ] && [ "$waited" -lt "$CA_WAIT_SECONDS" ]; do
  sleep 1
  waited=$((waited + 1))
done
[ -f "$CA_SRC" ] || die "fixture CA $CA_SRC not found after ${CA_WAIT_SECONDS}s"

# 1. System store (for Node.js)
cp "$CA_SRC" "$SYSTEM_CA_FILE" || die "copying fixture CA to $SYSTEM_CA_FILE failed"
if ! ca_update_log=$(update-ca-certificates 2>&1); then
  printf '%s\n' "$ca_update_log" >&2
  die "update-ca-certificates failed"
fi

# 2. NSS database for Chromium (pwuser profile)
mkdir -p "$NSS_DIR" || die "creating NSS database directory $NSS_DIR failed"
if [ ! -f "$NSS_DIR/cert9.db" ]; then
  certutil -d "sql:$NSS_DIR" -N --empty-password || die "NSS database init in $NSS_DIR failed"
fi
certutil -d "sql:$NSS_DIR" -A -t "$NSS_TRUST" -n "$NSS_NICKNAME" -i "$CA_SRC" ||
  die "NSS import of $CA_SRC as '$NSS_NICKNAME' failed"
verify_nss_trust
chown -R pwuser:pwuser "$PWUSER_HOME/.pki" || die "handing $PWUSER_HOME/.pki to pwuser failed"

# 3. Fulfillment auth state store permissions (owned by pwuser for chmod 0750)
mkdir -p "$AUTH_STATE_DIR"
chown -R pwuser:pwuser "$AUTH_STATE_DIR"

export HOME="$PWUSER_HOME"
export USER=pwuser
export NODE_EXTRA_CA_CERTS="${NODE_EXTRA_CA_CERTS:-/etc/ssl/certs/ca-certificates.crt}"

# Drop to Playwright's pwuser (uid 1001). Chromium refuses uid 0 without --no-sandbox.
# Do not disable TLS verification.
exec setpriv --reuid=1001 --regid=1001 --init-groups node dist/main.js
