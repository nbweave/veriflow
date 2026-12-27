#!/bin/sh
set -eu

umask 077

RETENTION_DAYS="${BACKUP_RETENTION_DAYS:-90}"
SECRET_REGISTRY_DIR="${BACKUP_SECRET_REGISTRY_DIR:-/secrets}"
FULFILLMENT_AUTH_STATE_DIR="${BACKUP_FULFILLMENT_AUTH_STATE_DIR:-/fulfillment-auth}"
AGE_RECIPIENT="${BACKUP_AGE_RECIPIENT:-}"
OFFSITE_DIR="${BACKUP_OFFSITE_DIR:-}"
WORKER_SECRET_READER_GID="${WORKER_SECRET_READER_GID:-1001}"

fail() {
  echo "Backup failed: $1" >&2
  exit 1
}

validate_config() {
  case "${RETENTION_DAYS}" in
    ''|*[!0-9]*) fail "BACKUP_RETENTION_DAYS must be an integer" ;;
  esac
  [ "${RETENTION_DAYS}" -ge 90 ] || fail "BACKUP_RETENTION_DAYS must be at least 90"
  [ -n "${AGE_RECIPIENT}" ] || fail "BACKUP_AGE_RECIPIENT is required"
  printf '%s' "${AGE_RECIPIENT}" | grep -Eq '^age1[023456789acdefghjklmnpqrstuvwxyz]{20,}$' \
    || fail "BACKUP_AGE_RECIPIENT is not a valid age recipient"
  printf '' | age -r "${AGE_RECIPIENT}" -o /dev/null >/dev/null 2>&1 \
    || fail "BACKUP_AGE_RECIPIENT failed age validation"
  [ -d "${SECRET_REGISTRY_DIR}" ] || fail "secret registry directory is unavailable"
  [ ! -L "${SECRET_REGISTRY_DIR}" ] || fail "secret registry directory must not be a symlink"
  [ -d "${FULFILLMENT_AUTH_STATE_DIR}" ] || fail "fulfillment auth-state directory is unavailable"
  [ ! -L "${FULFILLMENT_AUTH_STATE_DIR}" ] || fail "fulfillment auth-state directory must not be a symlink"
  [ -d /backups ] && [ -w /backups ] || fail "/backups must be a writable directory"
  if [ -n "${OFFSITE_DIR}" ]; then
    [ -d "${OFFSITE_DIR}" ] && [ -w "${OFFSITE_DIR}" ] || fail "BACKUP_OFFSITE_DIR must be a mounted writable directory"
  fi
}

copy_fulfillment_auth_registry() {
  local destination="$1" found source name mode gid
  mkdir -m 0700 "${destination}"
  found=0
  for source in "${FULFILLMENT_AUTH_STATE_DIR}"/*.json; do
    [ -e "${source}" ] || continue
    [ -f "${source}" ] || fail "fulfillment auth-state entries must be regular files"
    [ ! -L "${source}" ] || fail "fulfillment auth-state entries must not be symlinks"
    name="$(basename "${source}")"
    printf '%s' "${name}" | grep -Eq '^fulfillment_auth_[0-9a-f]{40}\.json$' \
      || fail "fulfillment auth-state contains an unsafe file name"
    mode="$(stat -c '%a' "${source}")"
    gid="$(stat -c '%g' "${source}")"
    case "${mode}:${gid}" in
      640:"${WORKER_SECRET_READER_GID}") ;;
      *) fail "fulfillment auth-state entry permissions are invalid" ;;
    esac
    cp "${source}" "${destination}/${name}"
    chmod 0600 "${destination}/${name}"
    jq -e 'type == "object"' "${destination}/${name}" >/dev/null \
      || fail "fulfillment auth-state contains invalid JSON"
    found=$((found + 1))
  done
  printf '%s' "${found}"
}

copy_secret_registry() {
  local destination="$1" found source name mode gid
  mkdir -m 0700 "${destination}"
  found=0
  for source in "${SECRET_REGISTRY_DIR}"/*.json; do
    [ -e "${source}" ] || continue
    [ -f "${source}" ] || fail "secret registry entries must be regular files"
    [ ! -L "${source}" ] || fail "secret registry entries must not be symlinks"
    name="$(basename "${source}")"
    case "${name}" in
      *[!A-Za-z0-9._-]*) fail "secret registry contains an unsafe file name" ;;
    esac
    mode="$(stat -c '%a' "${source}")"
    gid="$(stat -c '%g' "${source}")"
    case "${name}" in
      emails.json|proxies.json|registration_provisioning.json|site_accounts.json)
        case "${mode}:${gid}" in
          *00:*|640:"${WORKER_SECRET_READER_GID}") ;;
          *) fail "worker-readable secret registry permissions are invalid" ;;
        esac
        ;;
      *)
        case "${mode}" in *00) ;; *) fail "secret registry entries must not allow group/other access" ;; esac
        ;;
    esac
    cp "${source}" "${destination}/${name}"
    chmod 0600 "${destination}/${name}"
    jq -e 'type == "object"' "${destination}/${name}" >/dev/null \
      || fail "secret registry contains invalid JSON"
    found=$((found + 1))
  done
  printf '%s' "${found}"
}

query_refs() {
  local sql="$1" output="$2"
  PGPASSWORD="${POSTGRES_PASSWORD}" psql \
    -v ON_ERROR_STOP=1 \
    -h postgres \
    -U "${POSTGRES_USER}" \
    -d "${POSTGRES_DB}" \
    -Atc "${sql}" >"${output}"
}

capture_user_totp_refs() {
  local output="$1" column_exists
  column_exists="$(PGPASSWORD="${POSTGRES_PASSWORD}" psql \
    -v ON_ERROR_STOP=1 \
    -h postgres \
    -U "${POSTGRES_USER}" \
    -d "${POSTGRES_DB}" \
    -Atc 'SELECT CASE WHEN EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = '\''public'\'' AND table_name = '\''User'\'' AND column_name = '\''totpSecretRef'\'') THEN 1 ELSE 0 END')"
  if [ "${column_exists}" = "1" ]; then
    query_refs 'SELECT "totpSecretRef" FROM "User" WHERE "totpSecretRef" IS NOT NULL ORDER BY "totpSecretRef"' "${output}"
  else
    : >"${output}"
  fi
}

site_account_table_exists() {
  PGPASSWORD="${POSTGRES_PASSWORD}" psql \
    -v ON_ERROR_STOP=1 \
    -h postgres \
    -U "${POSTGRES_USER}" \
    -d "${POSTGRES_DB}" \
    -Atc 'SELECT CASE WHEN to_regclass('\''public."SiteAccountCredential"'\'') IS NOT NULL THEN 1 ELSE 0 END'
}

capture_site_account_refs() {
  local output="$1" table_exists
  table_exists="$(site_account_table_exists)"
  if [ "${table_exists}" = "1" ]; then
    query_refs 'SELECT "secretRef" || '\''|'\'' || "siteId" || '\''|'\'' || "emailAccountId" FROM "SiteAccountCredential" WHERE "secretRef" LIKE '\''site_account_%'\'' ORDER BY "secretRef"' "${output}"
  else
    # The pre-deploy snapshot taken immediately before the expand migration
    # must remain valid on the first rollout of this table.
    : >"${output}"
  fi
}

capture_registration_provisioning_refs() {
  local output="$1"
  if [ "$(site_account_table_exists)" = "1" ]; then
    query_refs 'SELECT c."secretRef" || '\''|'\'' || c."siteId" || '\''|'\'' || COALESCE(c."emailAccountId", '\''__NULL__'\'') || '\''|'\'' || s.domain || '\''|'\'' || COALESCE(c."registrationPlanHash", '\''__NULL__'\'') || '\''|'\'' || COALESCE(c."registrationBindingHash", '\''__NULL__'\'') || '\''|'\'' || COALESCE(c."registrationOwnerIdentity", '\''__NULL__'\'') || '\''|'\'' || COALESCE(c."registrationLeaseId", '\''__NULL__'\'') || '\''|'\'' || COALESCE(c."registrationReceiptId", '\''__NULL__'\'') FROM "SiteAccountCredential" c JOIN "Site" s ON s.id = c."siteId" WHERE c."secretRef" LIKE '\''registration_provisioning_%'\'' ORDER BY c."secretRef"' "${output}"
  else
    : >"${output}"
  fi
}

capture_fulfillment_auth_refs() {
  local output="$1"
  if [ "$(site_account_table_exists)" = "1" ]; then
    query_refs 'SELECT "secretRef" || '\''|'\'' || "siteId" || '\''|'\'' || id || '\''|'\'' || COALESCE("intentId", '\''__NULL__'\'') || '\''|'\'' || status || '\''|'\'' || COALESCE("firstSubmittedAt"::text, '\''__NULL__'\'') || '\''|'\'' || COALESCE("mutationIntentId", '\''__NULL__'\'') FROM "SiteAccountCredential" WHERE "secretRef" LIKE '\''fulfillment_auth_%'\'' ORDER BY "secretRef"' "${output}"
  else
    : >"${output}"
  fi
}

capture_unsupported_site_account_refs() {
  local output="$1"
  if [ "$(site_account_table_exists)" = "1" ]; then
    query_refs 'SELECT "secretRef" FROM "SiteAccountCredential" WHERE "secretRef" NOT LIKE '\''site_account_%'\'' AND "secretRef" NOT LIKE '\''registration_provisioning_%'\'' AND "secretRef" NOT LIKE '\''fulfillment_auth_%'\'' ORDER BY "secretRef"' "${output}"
  else
    : >"${output}"
  fi
}

validate_flat_refs() {
  local label="$1" registry="$2" refs="$3" unresolved ref
  if [ ! -s "${refs}" ]; then return; fi
  [ -f "${registry}" ] || fail "${label} registry is missing while database references exist"
  unresolved=0
  while IFS= read -r ref; do
    [ -n "${ref}" ] || continue
    if ! jq -e --arg ref "${ref}" 'has($ref)' "${registry}" >/dev/null; then
      unresolved=$((unresolved + 1))
    fi
  done <"${refs}"
  [ "${unresolved}" -eq 0 ] || fail "${label} registry has ${unresolved} unresolved database reference(s)"
}

validate_totp_refs() {
  local registry="$1" refs="$2" unresolved ref
  if [ ! -s "${refs}" ]; then return; fi
  [ -f "${registry}" ] || fail "user TOTP registry is missing while database references exist"
  unresolved=0
  while IFS= read -r ref; do
    [ -n "${ref}" ] || continue
    if ! printf '%s' "${ref}" | grep -Eq '^totp_[0-9a-f]{24}$'; then
      unresolved=$((unresolved + 1))
      continue
    fi
    if ! jq -e --arg ref "${ref}" \
      'has($ref) and (.[$ref] | type == "object" and ((keys | sort) == ["base32", "kind"]) and .kind == "totp_base32" and (.base32 | type == "string" and test("^[A-Z2-7]{16,256}$")))' \
      "${registry}" >/dev/null; then
      unresolved=$((unresolved + 1))
    fi
  done <"${refs}"
  [ "${unresolved}" -eq 0 ] || fail "user TOTP registry has ${unresolved} invalid or unresolved database reference(s)"
}

validate_site_account_refs() {
  local registry="$1" refs="$2" unresolved ref site_id email_account_id extra
  if [ ! -s "${refs}" ]; then return; fi
  [ -f "${registry}" ] || fail "site-account registry is missing while database references exist"
  unresolved=0
  while IFS='|' read -r ref site_id email_account_id extra; do
    if [ -z "${ref}" ] || [ -z "${site_id}" ] || [ -z "${email_account_id}" ] || [ -n "${extra}" ]; then
      unresolved=$((unresolved + 1))
      continue
    fi
    if ! printf '%s' "${ref}" | grep -Eq '^site_account_[0-9a-f]{24}$'; then
      unresolved=$((unresolved + 1))
      continue
    fi
    if ! jq -e --arg ref "${ref}" --arg siteId "${site_id}" --arg emailAccountId "${email_account_id}" \
      'has($ref) and (.[$ref] | type == "object" and (((keys | sort) == ["emailAccountId", "kind", "password", "siteId"]) or ((keys | sort) == ["emailAccountId", "kind", "legacyMailboxPassword", "password", "siteId"])) and ((has("legacyMailboxPassword") | not) or (.legacyMailboxPassword | type == "boolean")) and .kind == "site_account_password" and .siteId == $siteId and .emailAccountId == $emailAccountId and (.password | type == "string") and (.legacyMailboxPassword == true or (.password | length >= 16 and length <= 128 and test("[A-Z]") and test("[a-z]") and test("[0-9]") and test("[^A-Za-z0-9]") and (test("[[:space:]]") | not))))' \
      "${registry}" >/dev/null; then
      unresolved=$((unresolved + 1))
    fi
  done <"${refs}"
  [ "${unresolved}" -eq 0 ] || fail "site-account registry has ${unresolved} invalid, mismatched or unresolved database reference(s)"
}

validate_registration_provisioning_refs() {
  local registry="$1" refs="$2" unresolved ref site_id email_account_id domain plan_hash binding_hash owner_identity lease_id receipt_id extra
  if [ ! -s "${refs}" ]; then return; fi
  [ -f "${registry}" ] || fail "registration provisioning registry is missing while database references exist"
  unresolved=0
  while IFS='|' read -r ref site_id email_account_id domain plan_hash binding_hash owner_identity lease_id receipt_id extra; do
    if [ -z "${ref}" ] || [ -z "${site_id}" ] || [ -z "${email_account_id}" ] || [ -z "${domain}" ] || [ -z "${plan_hash}" ] || [ -z "${binding_hash}" ] || [ -z "${owner_identity}" ] || [ -z "${lease_id}" ] || [ -z "${receipt_id}" ] || [ -n "${extra}" ]; then
      unresolved=$((unresolved + 1))
      continue
    fi
    if ! printf '%s' "${ref}" | grep -Eq '^registration_provisioning_[0-9a-f]{24}$' ||
      ! printf '%s' "${plan_hash}${binding_hash}" | grep -Eq '^[0-9a-f]{128}$'; then
      unresolved=$((unresolved + 1))
      continue
    fi
    if ! jq -e --arg ref "${ref}" --arg siteId "${site_id}" --arg emailAccountId "${email_account_id}" --arg domain "${domain}" \
      --arg planHash "${plan_hash}" --arg bindingHash "${binding_hash}" --arg ownerIdentity "${owner_identity}" --arg leaseId "${lease_id}" --arg receiptId "${receipt_id}" \
      'has($ref) and (.[$ref] | type == "object" and ((keys | sort) == ["bindingHash", "domain", "emailAccountId", "kind", "leaseId", "loginIdentifier", "ownerIdentity", "password", "receiptId", "registrationPlanHash", "siteId"]) and .kind == "registration_provisioning_password" and .siteId == $siteId and .domain == $domain and .registrationPlanHash == $planHash and .bindingHash == $bindingHash and .ownerIdentity == $ownerIdentity and (if $emailAccountId == "__NULL__" then .emailAccountId == null else .emailAccountId == $emailAccountId end) and (if $leaseId == "__NULL__" then .leaseId == null else .leaseId == $leaseId end) and (if $receiptId == "__NULL__" then .receiptId == null else .receiptId == $receiptId end) and (.loginIdentifier | type == "string" and test("^[a-z][a-z0-9]{5,31}$")) and (.password | type == "string" and length >= 16 and length <= 128 and test("[A-Z]") and test("[a-z]") and test("[0-9]") and test("[^A-Za-z0-9]") and (test("[[:space:]]") | not)))' \
      "${registry}" >/dev/null; then
      unresolved=$((unresolved + 1))
    fi
  done <"${refs}"
  [ "${unresolved}" -eq 0 ] || fail "registration provisioning registry has ${unresolved} invalid, mismatched or unresolved database reference(s)"
}

validate_fulfillment_auth_refs() {
  local registry="$1" refs="$2" unresolved ref site_id credential_id fulfillment_ref status first_submitted mutation_intent extra file contract_hash stored_fulfillment_ref expected_ref
  if [ ! -s "${refs}" ]; then return; fi
  [ -d "${registry}" ] || fail "fulfillment auth-state registry is missing while database references exist"
  unresolved=0
  while IFS='|' read -r ref site_id credential_id fulfillment_ref status first_submitted mutation_intent extra; do
    file="${registry}/${ref}.json"
    if [ -z "${ref}" ] || [ -z "${site_id}" ] || [ -z "${credential_id}" ] || [ -z "${fulfillment_ref}" ] || [ -z "${status}" ] || [ -z "${first_submitted}" ] || [ -z "${mutation_intent}" ] || [ -n "${extra}" ] \
      || [ "${fulfillment_ref}" = "__NULL__" ] || ! printf '%s' "${status}" | grep -Eq '^(allocated|submitted|confirmed|invalid)$' \
      || ! printf '%s' "${ref}" | grep -Eq '^fulfillment_auth_[0-9a-f]{40}$'; then
      unresolved=$((unresolved + 1))
      continue
    fi
    if [ ! -f "${file}" ]; then
      if { [ "${status}" = "allocated" ] && [ "${first_submitted}" = "__NULL__" ] && [ "${mutation_intent}" = "__NULL__" ]; } \
        || [ "${status}" = "invalid" ]; then continue; fi
      unresolved=$((unresolved + 1))
      continue
    fi
    if ! jq -e --arg ref "${ref}" --arg fulfillmentRef "${fulfillment_ref}" --arg siteId "${site_id}" --arg credentialRef "${credential_id}" --arg status "${status}" --arg firstSubmitted "${first_submitted}" \
      '.schemaVersion == "fulfillment-typed-api-secret/v1" and .ref == $ref and (.fulfillmentRef | type == "string" and test("^[A-Za-z0-9][A-Za-z0-9:._/-]{0,255}$")) and (.fulfillmentRef == $fulfillmentRef or ($status == "confirmed" and $firstSubmitted != "__NULL__")) and .siteId == $siteId and .credentialRef == $credentialRef and (.contractHash | type == "string" and test("^sha256:[a-f0-9]{64}$")) and (.token | type == "string" and length >= 1 and length <= 8192 and (test("[\\r\\n]") | not)) and ((keys | sort) == ["contractHash", "credentialRef", "fulfillmentRef", "ref", "schemaVersion", "siteId", "token"])' \
      "${file}" >/dev/null; then
      unresolved=$((unresolved + 1))
      continue
    fi
    contract_hash="$(jq -r '.contractHash' "${file}")"
    stored_fulfillment_ref="$(jq -r '.fulfillmentRef' "${file}")"
    expected_ref="fulfillment_auth_$(printf 'typed-api|%s|%s|%s' "${stored_fulfillment_ref}" "${site_id}" "${contract_hash}" | sha256sum | cut -c1-40)"
    [ "${expected_ref}" = "${ref}" ] || unresolved=$((unresolved + 1))
  done <"${refs}"
  [ "${unresolved}" -eq 0 ] || fail "fulfillment auth-state registry has ${unresolved} invalid, mismatched or unresolved database reference(s)"
}

validate_no_unsupported_site_account_refs() {
  [ ! -s "$1" ] || fail "site-account credentials contain unsupported secret reference types"
}

validate_cms_refs() {
  local registry="$1" refs="$2" unresolved ref remainder credential_id version
  if [ ! -s "${refs}" ]; then return; fi
  [ -f "${registry}" ] || fail "site credential registry is missing while local database references exist"
  unresolved=0
  while IFS= read -r ref; do
    case "${ref}" in
      secret://site-credentials/*/versions/*)
        remainder="${ref#secret://site-credentials/}"
        credential_id="${remainder%%/versions/*}"
        version="${remainder##*/versions/}"
        if ! printf '%s' "${credential_id}" | grep -Eq '^sc_[A-Za-z0-9_-]{16,80}$' ||
          ! printf '%s' "${version}" | grep -Eq '^[1-9][0-9]{0,8}$' ||
          ! jq -e --arg id "${credential_id}" --arg version "${version}" \
          '.schemaVersion == 1 and .credentials[$id].versions[$version] != null' "${registry}" >/dev/null; then
          unresolved=$((unresolved + 1))
        fi
        ;;
      *) unresolved=$((unresolved + 1)) ;;
    esac
  done <"${refs}"
  [ "${unresolved}" -eq 0 ] || fail "site credential registry has ${unresolved} unresolved database reference(s)"
}

capture_database_refs() {
  local prefix="$1"
  query_refs 'SELECT "secretRef" FROM "ProxyEndpoint" WHERE "secretRef" IS NOT NULL ORDER BY "secretRef"' "${prefix}.proxy"
  query_refs 'SELECT "secretRef" FROM "EmailAccount" WHERE "secretRef" IS NOT NULL ORDER BY "secretRef"' "${prefix}.email"
  capture_user_totp_refs "${prefix}.totp"
  capture_site_account_refs "${prefix}.site-account"
  capture_registration_provisioning_refs "${prefix}.registration-provisioning"
  capture_fulfillment_auth_refs "${prefix}.fulfillment-auth"
  capture_unsupported_site_account_refs "${prefix}.site-account-unsupported"
  query_refs 'SELECT "vaultRef" FROM "SitePublishingCredential" WHERE "vaultRef" LIKE '\''secret://site-credentials/%'\'' ORDER BY "vaultRef"' "${prefix}.cms"
}

validate_snapshot_refs() {
  local snapshot_dir="$1" prefix="$2"
  validate_flat_refs "proxy" "${snapshot_dir}/proxies.json" "${prefix}.proxy"
  validate_flat_refs "email" "${snapshot_dir}/emails.json" "${prefix}.email"
  validate_totp_refs "${snapshot_dir}/user_totp.json" "${prefix}.totp"
  validate_site_account_refs "${snapshot_dir}/site_accounts.json" "${prefix}.site-account"
  validate_registration_provisioning_refs "${snapshot_dir}/registration_provisioning.json" "${prefix}.registration-provisioning"
  validate_fulfillment_auth_refs "${snapshot_dir}/fulfillment_auth" "${prefix}.fulfillment-auth"
  validate_no_unsupported_site_account_refs "${prefix}.site-account-unsupported"
  validate_cms_refs "${snapshot_dir}/site_credentials.json" "${prefix}.cms"
}

validate_snapshot_stability() {
  local snapshot_dir="$1" expected_count="$2" live_count copied source name
  cmp "$3.proxy" "$4.proxy" >/dev/null || fail "proxy secret references changed during backup"
  cmp "$3.email" "$4.email" >/dev/null || fail "email secret references changed during backup"
  cmp "$3.totp" "$4.totp" >/dev/null || fail "user TOTP secret references changed during backup"
  cmp "$3.site-account" "$4.site-account" >/dev/null || fail "site-account secret references changed during backup"
  cmp "$3.registration-provisioning" "$4.registration-provisioning" >/dev/null || fail "registration provisioning secret references changed during backup"
  cmp "$3.fulfillment-auth" "$4.fulfillment-auth" >/dev/null || fail "fulfillment auth-state references changed during backup"
  cmp "$3.site-account-unsupported" "$4.site-account-unsupported" >/dev/null || fail "unsupported site-account secret references changed during backup"
  cmp "$3.cms" "$4.cms" >/dev/null || fail "site credential references changed during backup"
  for copied in "${snapshot_dir}"/*.json; do
    [ -e "${copied}" ] || continue
    name="$(basename "${copied}")"
    cmp "${SECRET_REGISTRY_DIR}/${name}" "${copied}" >/dev/null \
      || fail "secret registry changed during backup"
  done
  live_count=0
  for source in "${SECRET_REGISTRY_DIR}"/*.json; do
    [ -e "${source}" ] || continue
    live_count=$((live_count + 1))
  done
  [ "${live_count}" -eq "${expected_count}" ] || fail "secret registry file set changed during backup"
}

validate_fulfillment_auth_stability() {
  local snapshot_dir="$1" expected_count="$2" source copied name live_count
  live_count=0
  for source in "${FULFILLMENT_AUTH_STATE_DIR}"/*.json; do
    [ -e "${source}" ] || continue
    name="$(basename "${source}")"
    copied="${snapshot_dir}/${name}"
    [ -f "${copied}" ] && cmp "${source}" "${copied}" >/dev/null \
      || fail "fulfillment auth-state changed during backup"
    live_count=$((live_count + 1))
  done
  [ "${live_count}" -eq "${expected_count}" ] || fail "fulfillment auth-state file set changed during backup"
}

run_backup() {
  local timestamp backup_id archive_name archive archive_tmp checksum checksum_tmp receipt receipt_tmp
  local work_dir snapshot_dir plain_archive registry_count auth_state_count created_at archive_sha
  validate_config
  timestamp="$(date -u +%Y%m%dT%H%M%SZ)"
  backup_id="${timestamp}-$$"
  archive_name="veriflow-${backup_id}.tar.age"
  archive="/backups/${archive_name}"
  archive_tmp="/backups/.${archive_name}.tmp"
  checksum="${archive}.sha256"
  checksum_tmp="${checksum}.tmp"
  receipt="${archive}.manifest"
  receipt_tmp="${receipt}.tmp"
  work_dir="$(mktemp -d "/tmp/veriflow-backup-${backup_id}.XXXXXX")"
  snapshot_dir="${work_dir}/snapshot"
  plain_archive="${work_dir}/snapshot.tar"
  cleanup() {
    rm -rf "${work_dir}"
    rm -f "${archive_tmp}" "${checksum_tmp}" "${receipt_tmp}"
  }
  trap cleanup EXIT INT TERM

  mkdir -m 0700 "${snapshot_dir}"
  capture_database_refs "${work_dir}/refs-before"
  registry_count="$(copy_secret_registry "${snapshot_dir}/secret-registry")"
  auth_state_count="$(copy_fulfillment_auth_registry "${snapshot_dir}/secret-registry/fulfillment_auth")"
  echo "Starting encrypted PostgreSQL and secret-registry backup ${backup_id}"
  PGPASSWORD="${POSTGRES_PASSWORD}" pg_dump \
    -h postgres \
    -U "${POSTGRES_USER}" \
    -d "${POSTGRES_DB}" \
    -Fc \
    -f "${snapshot_dir}/database.dump"
  chmod 0600 "${snapshot_dir}/database.dump"

  capture_database_refs "${work_dir}/refs-after"
  validate_snapshot_stability "${snapshot_dir}/secret-registry" "${registry_count}" "${work_dir}/refs-before" "${work_dir}/refs-after"
  validate_fulfillment_auth_stability "${snapshot_dir}/secret-registry/fulfillment_auth" "${auth_state_count}"
  validate_snapshot_refs "${snapshot_dir}/secret-registry" "${work_dir}/refs-after"
  created_at="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  {
    echo "format_version=2"
    echo "backup_id=${backup_id}"
    echo "created_at=${created_at}"
    echo "database_format=postgres_custom"
    echo "secret_registry_files=${registry_count}"
    echo "fulfillment_auth_state_files=${auth_state_count}"
    echo "encryption=age"
  } >"${snapshot_dir}/manifest"
  chmod 0600 "${snapshot_dir}/manifest"
  (
    cd "${snapshot_dir}"
    find . -type f ! -name SHA256SUMS -print0 | sort -z | xargs -0 sha256sum >SHA256SUMS
    chmod 0600 SHA256SUMS
  )

  tar -C "${snapshot_dir}" -cf "${plain_archive}" .
  chmod 0600 "${plain_archive}"
  age -r "${AGE_RECIPIENT}" -o "${archive_tmp}" "${plain_archive}"
  chmod 0600 "${archive_tmp}"
  mv "${archive_tmp}" "${archive}"
  (
    cd /backups
    sha256sum "${archive_name}" >"$(basename "${checksum_tmp}")"
  )
  chmod 0600 "${checksum_tmp}"
  mv "${checksum_tmp}" "${checksum}"
  archive_sha="$(cut -d ' ' -f 1 "${checksum}")"
  {
    echo "format_version=2"
    echo "backup_id=${backup_id}"
    echo "created_at=${created_at}"
    echo "archive=${archive_name}"
    echo "archive_sha256=${archive_sha}"
    echo "encrypted=true"
    echo "includes=postgresql,secret-registry"
  } >"${receipt_tmp}"
  chmod 0600 "${receipt_tmp}"
  mv "${receipt_tmp}" "${receipt}"

  if [ -n "${OFFSITE_DIR}" ]; then
    cp "${archive}" "${checksum}" "${receipt}" "${OFFSITE_DIR}/"
    chmod 0600 "${OFFSITE_DIR}/${archive_name}" "${OFFSITE_DIR}/${archive_name}.sha256" "${OFFSITE_DIR}/${archive_name}.manifest"
    (
      cd "${OFFSITE_DIR}"
      sha256sum -c "${archive_name}.sha256" >/dev/null
    )
    printf 'backup_id=%s\narchive_sha256=%s\n' "${backup_id}" "${archive_sha}" >"${archive}.offsite-receipt"
    chmod 0600 "${archive}.offsite-receipt"
  fi

  find /backups -type f -name 'veriflow-*' -mtime "+${RETENTION_DAYS}" -delete
  trap - EXIT INT TERM
  cleanup
  echo "Backup complete ${archive_name} (encrypted DB + secret registry; checksum verified)"
}

if [ "${BACKUP_LIB_ONLY:-false}" != "true" ]; then
  if [ "${BACKUP_ONCE:-false}" = "true" ]; then
    run_backup
    exit 0
  fi

  while true; do
    run_backup
    sleep 86400
  done
fi
