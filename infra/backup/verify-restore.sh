#!/bin/sh
set -eu

umask 077

SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
BACKUP_DIR="${BACKUP_DIR:-$(pwd)/backups}"
ARCHIVE_PATH="${1:-}"
IDENTITY_FILE="${BACKUP_AGE_IDENTITY_FILE:-}"

fail() {
  echo "Restore verification failed: $1" >&2
  exit 1
}

file_mode() {
  if stat -c '%a' "$1" >/dev/null 2>&1; then stat -c '%a' "$1"; else stat -f '%Lp' "$1"; fi
}

require_private_file() {
  path="$1"
  label="$2"
  [ -f "${path}" ] && [ ! -L "${path}" ] || fail "${label} must be a regular non-symlink file"
  mode="$(file_mode "${path}")"
  case "${mode}" in
    *00) ;;
    *) fail "${label} must not allow group/other access (mode ${mode})" ;;
  esac
}

sha256_file() {
  # POSIX pipelines otherwise report awk's success, not a failed checksum tool.
  if command -v sha256sum >/dev/null 2>&1; then
    digest_line="$(sha256sum "$1")" || fail "archive checksum command failed"
  else
    digest_line="$(shasum -a 256 "$1")" || fail "archive checksum command failed"
  fi
  printf '%s\n' "${digest_line}" | awk '{print $1}'
}

verify_internal_checksums() {
  directory="$1"
  if command -v sha256sum >/dev/null 2>&1; then
    (cd "${directory}" && sha256sum -c SHA256SUMS >/dev/null)
  else
    (cd "${directory}" && shasum -a 256 -c SHA256SUMS >/dev/null)
  fi
}

if [ -z "${ARCHIVE_PATH}" ]; then
  ARCHIVE_PATH="$(ls -1t "${BACKUP_DIR}"/veriflow-*.tar.age 2>/dev/null | head -n 1 || true)"
fi
[ -n "${ARCHIVE_PATH}" ] || fail "encrypted backup archive was not found"
require_private_file "${ARCHIVE_PATH}" "encrypted backup archive"
CHECKSUM_PATH="${ARCHIVE_PATH}.sha256"
MANIFEST_PATH="${ARCHIVE_PATH}.manifest"
require_private_file "${CHECKSUM_PATH}" "backup checksum"
require_private_file "${MANIFEST_PATH}" "backup manifest receipt"

expected_sha="$(awk 'NF { print $1; exit }' "${CHECKSUM_PATH}")"
printf '%s' "${expected_sha}" | grep -Eq '^[0-9a-f]{64}$' || fail "backup checksum must be a full SHA-256 digest"
actual_sha="$(sha256_file "${ARCHIVE_PATH}")"
[ "${actual_sha}" = "${expected_sha}" ] || fail "encrypted archive checksum mismatch"
grep -qx 'format_version=2' "${MANIFEST_PATH}" || fail "unsupported backup receipt format"
grep -qx 'encrypted=true' "${MANIFEST_PATH}" || fail "backup receipt does not confirm encryption"
grep -qx 'includes=postgresql,secret-registry' "${MANIFEST_PATH}" || fail "backup receipt does not cover DB and secret registry"

[ -n "${IDENTITY_FILE}" ] || fail "BACKUP_AGE_IDENTITY_FILE is required"
require_private_file "${IDENTITY_FILE}" "age identity file"
command -v docker >/dev/null 2>&1 || fail "docker is required"
command -v node >/dev/null 2>&1 || fail "node is required for secret-registry consistency verification"

WORK_DIR="$(mktemp -d "${TMPDIR:-/tmp}/veriflow-restore-verify.XXXXXX")"
chmod 0700 "${WORK_DIR}"
PLAIN_ARCHIVE="${WORK_DIR}/snapshot.tar"
SNAPSHOT_DIR="${WORK_DIR}/snapshot"
CONTAINER="veriflow-restore-verify-$$"
cleanup() {
  docker rm -f "${CONTAINER}" >/dev/null 2>&1 || true
  rm -rf "${WORK_DIR}"
}
trap cleanup EXIT INT TERM

if command -v age >/dev/null 2>&1; then
  age --decrypt -i "${IDENTITY_FILE}" -o "${PLAIN_ARCHIVE}" "${ARCHIVE_PATH}"
else
  tool_image="${BACKUP_TOOL_IMAGE:-}"
  if [ -z "${tool_image}" ]; then
    tool_image="$(docker build -q -f "${SCRIPT_DIR}/Dockerfile" "${SCRIPT_DIR}")"
  fi
  archive_dir="$(CDPATH= cd -- "$(dirname -- "${ARCHIVE_PATH}")" && pwd)"
  archive_name="$(basename "${ARCHIVE_PATH}")"
  identity_dir="$(CDPATH= cd -- "$(dirname -- "${IDENTITY_FILE}")" && pwd)"
  identity_name="$(basename "${IDENTITY_FILE}")"
  docker run --rm --user 0:0 \
    -v "${archive_dir}:/input:ro" \
    -v "${identity_dir}:/identity:ro" \
    -v "${WORK_DIR}:/output" \
    "${tool_image}" age --decrypt -i "/identity/${identity_name}" -o /output/snapshot.tar "/input/${archive_name}"
fi
chmod 0600 "${PLAIN_ARCHIVE}"

tar -tf "${PLAIN_ARCHIVE}" >"${WORK_DIR}/archive.list"
if grep -Eq '(^/|(^|/)\.\.(/|$))' "${WORK_DIR}/archive.list"; then
  fail "backup archive contains an unsafe path"
fi
# Inspection must succeed before its output is trusted or extraction is allowed.
tar -tvf "${PLAIN_ARCHIVE}" >"${WORK_DIR}/archive.verbose.list" || fail "archive entry type inspection failed"
if awk 'substr($1,1,1) !~ /^[-d]$/ { bad=1 } END { exit bad }' "${WORK_DIR}/archive.verbose.list"; then :; else
  fail "backup archive contains links or unsupported entry types"
fi
mkdir -m 0700 "${SNAPSHOT_DIR}"
tar -xf "${PLAIN_ARCHIVE}" -C "${SNAPSHOT_DIR}"
require_private_file "${SNAPSHOT_DIR}/database.dump" "database dump"
require_private_file "${SNAPSHOT_DIR}/manifest" "encrypted snapshot manifest"
require_private_file "${SNAPSHOT_DIR}/SHA256SUMS" "encrypted snapshot checksums"
grep -qx 'format_version=2' "${SNAPSHOT_DIR}/manifest" || fail "unsupported encrypted snapshot format"
grep -qx 'encryption=age' "${SNAPSHOT_DIR}/manifest" || fail "encrypted snapshot manifest is invalid"
verify_internal_checksums "${SNAPSHOT_DIR}" || fail "encrypted snapshot component checksum mismatch"

docker run -d \
  --name "${CONTAINER}" \
  --read-only \
  --tmpfs /tmp:rw,noexec,nosuid,size=128m \
  --tmpfs /var/run/postgresql:rw,noexec,nosuid,size=16m \
  --tmpfs /var/lib/postgresql/data:rw,nosuid,size=2g \
  -v "${SNAPSHOT_DIR}/database.dump:/restore/database.dump:ro" \
  -e POSTGRES_USER=restore_verify \
  -e POSTGRES_PASSWORD=restore_verify_local_only \
  -e POSTGRES_DB=restore_verify \
  postgres:17-alpine >/dev/null

attempt=0
until docker exec "${CONTAINER}" sh -ec \
  '[ "$(cat /proc/1/comm)" = "postgres" ] && pg_isready -U restore_verify -d restore_verify >/dev/null 2>&1'; do
  attempt=$((attempt + 1))
  if [ "${attempt}" -ge 30 ]; then fail "isolated PostgreSQL did not become ready"; fi
  sleep 1
done

docker exec "${CONTAINER}" pg_restore --list /restore/database.dump >/dev/null
docker exec \
  -e PGPASSWORD=restore_verify_local_only \
  "${CONTAINER}" \
  pg_restore -U restore_verify -d restore_verify --no-owner --no-privileges /restore/database.dump

COUNTS="$(docker exec -e PGPASSWORD=restore_verify_local_only "${CONTAINER}" psql -U restore_verify -d restore_verify -Atc \
  'SELECT json_build_object('\''projects'\'', (SELECT count(*) FROM "Project"), '\''sites'\'', (SELECT count(*) FROM "Site"), '\''jobs'\'', (SELECT count(*) FROM "Job"), '\''placements'\'', (SELECT count(*) FROM "Placement"), '\''errors'\'', (SELECT count(*) FROM "ErrorRecord"), '\''reports'\'', (SELECT count(*) FROM "Report"));')"

docker exec -e PGPASSWORD=restore_verify_local_only "${CONTAINER}" psql -U restore_verify -d restore_verify -Atc \
  'SELECT "secretRef" FROM "ProxyEndpoint" WHERE "secretRef" IS NOT NULL ORDER BY "secretRef"' >"${WORK_DIR}/proxy.refs"
docker exec -e PGPASSWORD=restore_verify_local_only "${CONTAINER}" psql -U restore_verify -d restore_verify -Atc \
  'SELECT "secretRef" FROM "EmailAccount" WHERE "secretRef" IS NOT NULL ORDER BY "secretRef"' >"${WORK_DIR}/email.refs"
TOTP_REF_COLUMN_EXISTS="$(docker exec -e PGPASSWORD=restore_verify_local_only "${CONTAINER}" psql -U restore_verify -d restore_verify -Atc \
  'SELECT CASE WHEN EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = '\''public'\'' AND table_name = '\''User'\'' AND column_name = '\''totpSecretRef'\'') THEN 1 ELSE 0 END')"
if [ "${TOTP_REF_COLUMN_EXISTS}" = "1" ]; then
  docker exec -e PGPASSWORD=restore_verify_local_only "${CONTAINER}" psql -U restore_verify -d restore_verify -Atc \
    'SELECT "totpSecretRef" FROM "User" WHERE "totpSecretRef" IS NOT NULL ORDER BY "totpSecretRef"' >"${WORK_DIR}/totp.refs"
else
  : >"${WORK_DIR}/totp.refs"
fi
docker exec -e PGPASSWORD=restore_verify_local_only "${CONTAINER}" psql -U restore_verify -d restore_verify -Atc \
  'SELECT "vaultRef" FROM "SitePublishingCredential" WHERE "vaultRef" LIKE '\''secret://site-credentials/%'\'' ORDER BY "vaultRef"' >"${WORK_DIR}/cms.refs"
SITE_ACCOUNT_TABLE_EXISTS="$(docker exec -e PGPASSWORD=restore_verify_local_only "${CONTAINER}" psql -U restore_verify -d restore_verify -Atc \
  'SELECT CASE WHEN to_regclass('\''public."SiteAccountCredential"'\'') IS NOT NULL THEN 1 ELSE 0 END')"
if [ "${SITE_ACCOUNT_TABLE_EXISTS}" = "1" ]; then
  docker exec -e PGPASSWORD=restore_verify_local_only "${CONTAINER}" psql -U restore_verify -d restore_verify -Atc \
    'SELECT "secretRef" || '\''|'\'' || "siteId" || '\''|'\'' || "emailAccountId" FROM "SiteAccountCredential" WHERE "secretRef" LIKE '\''site_account_%'\'' ORDER BY "secretRef"' >"${WORK_DIR}/site-account.refs"
  # Read lineage through to_jsonb so retained backups from before those
  # columns existed remain verifiable. Such snapshots cannot contain a valid
  # registration_provisioning_ row, while current snapshots retain the exact
  # nullable sentinel contract used by backup.sh.
  docker exec -e PGPASSWORD=restore_verify_local_only "${CONTAINER}" psql -U restore_verify -d restore_verify -Atc \
    'SELECT c."secretRef" || '\''|'\'' || c."siteId" || '\''|'\'' || COALESCE(to_jsonb(c)->>'\''emailAccountId'\'', '\''__NULL__'\'') || '\''|'\'' || s.domain || '\''|'\'' || COALESCE(to_jsonb(c)->>'\''registrationPlanHash'\'', '\''__NULL__'\'') || '\''|'\'' || COALESCE(to_jsonb(c)->>'\''registrationBindingHash'\'', '\''__NULL__'\'') || '\''|'\'' || COALESCE(to_jsonb(c)->>'\''registrationOwnerIdentity'\'', '\''__NULL__'\'') || '\''|'\'' || COALESCE(to_jsonb(c)->>'\''registrationLeaseId'\'', '\''__NULL__'\'') || '\''|'\'' || COALESCE(to_jsonb(c)->>'\''registrationReceiptId'\'', '\''__NULL__'\'') FROM "SiteAccountCredential" c JOIN "Site" s ON s.id = c."siteId" WHERE c."secretRef" LIKE '\''registration_provisioning_%'\'' ORDER BY c."secretRef"' >"${WORK_DIR}/registration-provisioning.refs"
  docker exec -e PGPASSWORD=restore_verify_local_only "${CONTAINER}" psql -U restore_verify -d restore_verify -Atc \
    'SELECT c."secretRef" || '\''|'\'' || c."siteId" || '\''|'\'' || c.id || '\''|'\'' || COALESCE(to_jsonb(c)->>'\''intentId'\'', '\''__NULL__'\'') || '\''|'\'' || COALESCE(to_jsonb(c)->>'\''status'\'', '\''__NULL__'\'') || '\''|'\'' || COALESCE(to_jsonb(c)->>'\''firstSubmittedAt'\'', '\''__NULL__'\'') || '\''|'\'' || COALESCE(to_jsonb(c)->>'\''mutationIntentId'\'', '\''__NULL__'\'') FROM "SiteAccountCredential" c WHERE c."secretRef" LIKE '\''fulfillment_auth_%'\'' ORDER BY c."secretRef"' >"${WORK_DIR}/fulfillment-auth.refs"
  docker exec -e PGPASSWORD=restore_verify_local_only "${CONTAINER}" psql -U restore_verify -d restore_verify -Atc \
    'SELECT "secretRef" FROM "SiteAccountCredential" WHERE "secretRef" NOT LIKE '\''site_account_%'\'' AND "secretRef" NOT LIKE '\''registration_provisioning_%'\'' AND "secretRef" NOT LIKE '\''fulfillment_auth_%'\'' ORDER BY "secretRef"' >"${WORK_DIR}/unsupported-site-account.refs"
else
  : >"${WORK_DIR}/site-account.refs"
  : >"${WORK_DIR}/registration-provisioning.refs"
  : >"${WORK_DIR}/fulfillment-auth.refs"
  : >"${WORK_DIR}/unsupported-site-account.refs"
fi
chmod 0600 "${WORK_DIR}"/*.refs
[ ! -s "${WORK_DIR}/unsupported-site-account.refs" ] \
  || fail "site-account credentials contain unsupported secret reference types"
node "${SCRIPT_DIR}/verify-secret-registry.mjs" \
  "${SNAPSHOT_DIR}/secret-registry" \
  "${WORK_DIR}/proxy.refs" \
  "${WORK_DIR}/email.refs" \
  "${WORK_DIR}/totp.refs" \
  "${WORK_DIR}/site-account.refs" \
  "${WORK_DIR}/registration-provisioning.refs" \
  "${WORK_DIR}/fulfillment-auth.refs" \
  "${WORK_DIR}/cms.refs"

echo "Restore verification passed (encrypted archive, DB, component checksums and secret references)"
echo "Archive SHA-256: ${actual_sha}"
echo "Counts: ${COUNTS}"
