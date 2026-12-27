#!/bin/sh
set -eu

BACKUP_DIR="${BACKUP_DIR:-$(pwd)/backups}"
BACKUP_MAX_AGE_SECONDS="${BACKUP_MAX_AGE_SECONDS:-90000}"

fail() {
  echo "Backup freshness verification failed: $1" >&2
  exit 1
}

file_mode() {
  if stat -c '%a' "$1" >/dev/null 2>&1; then stat -c '%a' "$1"; else stat -f '%Lp' "$1"; fi
}

file_epoch() {
  if stat -c '%Y' "$1" >/dev/null 2>&1; then stat -c '%Y' "$1"; else stat -f '%m' "$1"; fi
}

sha256_file() {
  # Do not let a successful awk hide a failed checksum tool in a POSIX pipeline.
  if command -v sha256sum >/dev/null 2>&1; then
    digest_line="$(sha256sum "$1" 2>/dev/null)" || fail "archive checksum command failed"
  else
    digest_line="$(shasum -a 256 "$1" 2>/dev/null)" || fail "archive checksum command failed"
  fi
  printf '%s\n' "${digest_line}" | awk '{print $1}'
}

latest="$(ls -1t "${BACKUP_DIR}"/veriflow-*.tar.age 2>/dev/null | head -n 1 || true)"
[ -n "${latest}" ] || fail "encrypted backup archive is missing"
for path in "${latest}" "${latest}.sha256" "${latest}.manifest"; do
  [ -f "${path}" ] && [ ! -L "${path}" ] || fail "required backup component is missing or is a symlink"
  [ -s "${path}" ] || fail "required backup component is empty"
  case "$(file_mode "${path}")" in *00) ;; *) fail "backup components must not allow group/other access" ;; esac
done
expected="$(awk 'NF { print $1; exit }' "${latest}.sha256")"
printf '%s' "${expected}" | grep -Eq '^[0-9a-f]{64}$' || fail "checksum sidecar is invalid"
actual="$(sha256_file "${latest}")"
[ "${actual}" = "${expected}" ] || fail "encrypted archive checksum mismatch"
grep -qx 'format_version=2' "${latest}.manifest" || fail "unsupported backup format"
grep -qx 'encrypted=true' "${latest}.manifest" || fail "backup is not marked encrypted"
grep -qx 'includes=postgresql,secret-registry' "${latest}.manifest" || fail "backup coverage is incomplete"
case "${BACKUP_MAX_AGE_SECONDS}" in ''|*[!0-9]*) fail "BACKUP_MAX_AGE_SECONDS must be an integer" ;; esac
age_seconds=$(( $(date +%s) - $(file_epoch "${latest}") ))
[ "${age_seconds}" -ge 0 ] && [ "${age_seconds}" -le "${BACKUP_MAX_AGE_SECONDS}" ] \
  || fail "latest encrypted backup is stale"
echo "Backup envelope passed nonempty, checksum, permissions and freshness checks; decryption and restore remain unverified"
