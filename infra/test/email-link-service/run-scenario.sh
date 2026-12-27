#!/usr/bin/env bash
# SYNTHETIC HARNESS (W1 email-link service): run ONE scenario in ONE fresh disposable namespace, then tear it down.
#
#   run-scenario.sh <email-link|nomail|existing-account> <images-json> <runs-root> <evidence-root>
#   env: ELK_VARIANT=normal (default) | red-no-mail-ca   (red-no-mail-ca: the API gets NO trust for the synthetic mail CA)
#        ELK_SUBNET=172.30.<100..249>.0/24 optionally freezes the one candidate for a separate Docker-IPAM/connected-route
#        preflight. Without it the historical sampler remains; neither choice itself proves host-route compatibility.
#        W1c negative controls (email-link only; see README "Negative controls"):
#          missing-mail     fixture sends no mail (FIXTURE_EMAIL_DELIVERY=false), login before verification refused
#          a2               fixture sends no mail and allows login before verification (A2 fallback; MAX_POLLS=1 so the
#                           VERIFY_EMAIL budget fits inside the reservation TTL and the A2 probe can run, lead decision)
#          wrong-recipient  the mail lands in the allocated mailbox addressed To: another synthetic address (MAX_POLLS=1)
#          stale            the mail's Date header predates the registration submit by 2 h (mail scenario backdate)
#          ambiguous        the mailbox gets a second, distinct same-site link (mail scenario duplicate-distinct, MAX_POLLS=1)
#          uncertain        the fixture bounces the valid link to another origin and verifies nothing (redirect origin)
#          replay           the positive journey, then a second start and a second use of the consumed artifact
#        existing-account (see README "Existing-account proof"): normal (default; positive proof, in-run replay controls,
#          then the separate placement project), wrong-subject (the login is authenticated, but the fixture's identity
#          resource names another existing fixture account), foreign-account (the fixture's original account is registered
#          under another e-mail, so the selected identity's login is refused), public-resource (the fixture's identity
#          resource ignores the session)
#
# Must be wrapped by the machine's single service-fixture lock (it starts PostgreSQL, Redis and the full stack).
# Uses only images that already exist locally (pull_policy never), never the inherited root compose/deploy/seed
# commands, no host ports. Everything it creates is named elk<8 hex> and is removed at the end; cleanup facts are
# recorded per resource. Secrets are synthetic, generated here into mode-0700 dirs, never printed, and deleted.
# An INT/TERM, or an exit before the normal teardown, runs the same teardown of THIS namespace only from a trap and
# records it (cleanup.json teardownPath "trap"). Evidence is staged privately and published to <evidence-root> only
# after scan-evidence.py found none of the run's generated secrets in it; the driver-role task output (which carries
# ELK_DEBUG_ERRORS stacks) is captured, scanned and only then shown.
set -uo pipefail
umask 077

[[ $# -eq 4 ]] || { echo "usage: $0 <email-link|nomail|existing-account> <images-json> <runs-root> <evidence-root>" >&2; exit 2; }
SCENARIO="$1"; IMAGES_JSON="$2"; RUNS_ROOT="$3"; EVIDENCE_ROOT="$4"
VARIANT="${ELK_VARIANT:-normal}"
[[ "$SCENARIO" == email-link || "$SCENARIO" == nomail || "$SCENARIO" == existing-account ]] || { echo "unknown scenario" >&2; exit 2; }
if [[ "$SCENARIO" == existing-account ]]; then
  case "$VARIANT" in normal|wrong-subject|foreign-account|public-resource) ;; *) echo "unknown existing-account variant" >&2; exit 2;; esac
else
  case "$VARIANT" in normal|red-no-mail-ca|missing-mail|a2|wrong-recipient|stale|ambiguous|uncertain|replay) ;; *) echo "unknown variant" >&2; exit 2;; esac
  [[ "$VARIANT" == normal || "$SCENARIO" == email-link ]] || { echo "variant $VARIANT applies to email-link only" >&2; exit 2; }
fi
# Per-variant knobs. Empty = the product's / fixture's default. MAX_POLLS=1 only where the lead decision allows it
# (wrong-recipient, ambiguous and, since the W1-fix lead revision, a2; missing-mail stays on the product default).
MAIL_SCENARIO=normal; FX_DELIVERY_OVERRIDE=""; FX_LBV=""; FX_PENDING_LOGIN=""; FX_REDIRECT=""; WORKER_MAX_POLLS=""; DRIVER_DEADLINE_MIN=15
case "$VARIANT" in
  missing-mail)    FX_DELIVERY_OVERRIDE=false; FX_PENDING_LOGIN=true; DRIVER_DEADLINE_MIN=55 ;;
  a2)              FX_DELIVERY_OVERRIDE=false; FX_PENDING_LOGIN=true; FX_LBV=true; WORKER_MAX_POLLS=1; DRIVER_DEADLINE_MIN=45 ;;
  wrong-recipient) MAIL_SCENARIO=wrong-recipient; WORKER_MAX_POLLS=1; DRIVER_DEADLINE_MIN=35 ;;
  stale)           MAIL_SCENARIO=backdate; DRIVER_DEADLINE_MIN=20 ;;
  ambiguous)       MAIL_SCENARIO=duplicate-distinct; WORKER_MAX_POLLS=1 ;;
  uncertain)       FX_REDIRECT=https://elsewhere.veriflow.test; DRIVER_DEADLINE_MIN=20 ;;
esac
# existing-account knobs: the fixture's synthetic identity resource mode and whether the fixture account is the selected
# subject. The fixture login ceiling is 2 there (the proof's login and the separate placement project's login).
FX_PROOF_RESOURCE=""; FX_LOGIN_LIMIT=""; FX_SUBJECT_MATCHES=true; FX_SETUP_ACCOUNTS=1; FX_MAX_USERS=""; FX_REGISTER_LIMIT=""
if [[ "$SCENARIO" == existing-account ]]; then
  FX_PROOF_RESOURCE=session; FX_LOGIN_LIMIT=2/3600; DRIVER_DEADLINE_MIN=20
  case "$VARIANT" in
    wrong-subject)   FX_PROOF_RESOURCE=other-subject; FX_SETUP_ACCOUNTS=2; FX_MAX_USERS=2; FX_REGISTER_LIMIT=2/3600 ;;
    foreign-account) FX_SUBJECT_MATCHES=false ;;
    public-resource) FX_PROOF_RESOURCE=public ;;
  esac
fi

HERE="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
REPO="$(git -C "$HERE" rev-parse --show-toplevel)"
[[ -z "$(git -C "$REPO" status --porcelain --untracked-files=all)" ]] || { echo "REFUSED: harness worktree is dirty; commit first" >&2; exit 1; }
HARNESS_COMMIT="$(git -C "$REPO" rev-parse HEAD)"

NS="elk$(openssl rand -hex 4)"
RUN="$RUNS_ROOT/$NS"
if [[ "$VARIANT" == normal ]]; then EVID="$EVIDENCE_ROOT/$SCENARIO-$NS"; else EVID="$EVIDENCE_ROOT/$SCENARIO-$VARIANT-$NS"; fi
mkdir -p "$RUNS_ROOT" "$EVIDENCE_ROOT"
mkdir -m 700 "$RUN" && mkdir -m 755 "$EVID" || exit 1
STEPS="$RUN/steps.tsv"; : > "$STEPS"
# Each step runs as a waited-for child, so an INT/TERM reaches the trap at once instead of after the step.
CHILD=""; OBS_PID=""
step() { local name="$1"; shift; local t0=$SECONDS rc; "$@" & CHILD=$!; wait "$CHILD"; rc=$?; CHILD=""
  printf '%s\t%s\t%s\n' "$name" "$rc" "$((SECONDS - t0))" >> "$STEPS"; return $rc; }
log() { printf '[run-scenario %s %s] %s\n' "$NS" "$(date -u +%H:%M:%S)" "$*" >&2; }

# ---------- interruption: before the normal teardown has started, INT/TERM or any exit tears down THIS namespace.
DC=(); TORN_DOWN=false; NAMESPACE_OWNED=false; INITIAL_CENSUS_RC=1
kill_tree() { local c; for c in $(pgrep -P "$1" 2>/dev/null); do kill_tree "$c"; done; kill -TERM "$1" 2>/dev/null; }
owned_census() {
  CENSUS_RC=0; LEFT_C=None; LEFT_N=None; LEFT_V=None
  python3 -I "$HERE/image-bindings.py" census "$NS" "$EVID/cleanup-census.json" || CENSUS_RC=$?
  if [[ -f "$EVID/cleanup-census.json" ]]; then
    LEFT_C="$(json "$EVID/cleanup-census.json" 'd["remaining"]["containers"]')" || LEFT_C=None
    LEFT_N="$(json "$EVID/cleanup-census.json" 'd["remaining"]["networks"]')" || LEFT_N=None
    LEFT_V="$(json "$EVID/cleanup-census.json" 'd["remaining"]["volumes"]')" || LEFT_V=None
  fi
}
record_cleanup_before_remove() {
  # This SAFE receipt must be outside RUN and closed successfully before any private material can be removed.
  python3 -I - "$EVID/cleanup-before-removal.json" "$EVID/cleanup-census.json" "$NS" "$1" <<'PY'
import hashlib, json, sys
try:
    raw = open(sys.argv[2], "rb").read()
    census = json.loads(raw)
    assert int(sys.argv[4]) == 0 and census["namespace"] == sys.argv[3]
    assert census["complete"] is True and census["confirmedEmpty"] is True
    assert set(census["remaining"]) == {"containers", "networks", "volumes"}
    assert all(type(n) is int and n == 0 for n in census["remaining"].values())
    with open(sys.argv[1], "x") as handle:
        json.dump({"namespace": sys.argv[3], "namespaceOwned": True, "composeDownExit": 0,
                   "censusSha256": hashlib.sha256(raw).hexdigest(), "remaining": census["remaining"],
                   "removalObservation": "NOT_YET_OBSERVED"}, handle, indent=2)
except (OSError, ValueError, KeyError, TypeError, AssertionError):
    print("SAFE_CLEANUP_RECEIPT_UNAVAILABLE", file=sys.stderr)
    sys.exit(1)
PY
}
trap_teardown() {
  local interrupted="$1" status="$2"
  [[ $TORN_DOWN == true ]] && return 0
  TORN_DOWN=true; trap '' INT TERM
  [[ -n "$OBS_PID" ]] && kill_tree "$OBS_PID"; [[ -n "$CHILD" ]] && kill_tree "$CHILD"
  local down_rc=None
  if [[ $NAMESPACE_OWNED == true && ${#DC[@]} -gt 0 && -f "$RUN/harness/compose.yml" && -f "$RUN/env/compose.env" ]]; then
    down_rc=0; "${DC[@]}" --profile task down -v --remove-orphans --timeout 60 > /dev/null 2>&1 || down_rc=$?
  fi
  if [[ $NAMESPACE_OWNED == true ]]; then
    owned_census
  else
    # Initial nonempty/unknown namespace is NOT ours: no lifecycle command or second cleanup query.
    CENSUS_RC=$INITIAL_CENSUS_RC; LEFT_C=None; LEFT_N=None; LEFT_V=None
    if [[ -f "$EVID/namespace-before.json" ]]; then
      LEFT_C="$(json "$EVID/namespace-before.json" 'd["remaining"]["containers"]')" || LEFT_C=None
      LEFT_N="$(json "$EVID/namespace-before.json" 'd["remaining"]["networks"]')" || LEFT_N=None
      LEFT_V="$(json "$EVID/namespace-before.json" 'd["remaining"]["volumes"]')" || LEFT_V=None
    fi
  fi
  local rm_rc=None left=false removal_receipt_rc=None
  if [[ $down_rc == 0 && $CENSUS_RC -eq 0 && $LEFT_C == 0 && $LEFT_N == 0 && $LEFT_V == 0 ]]; then
    removal_receipt_rc=0; record_cleanup_before_remove "$down_rc" || removal_receipt_rc=$?
    if [[ $removal_receipt_rc -eq 0 ]]; then rm_rc=0; rm -rf --one-file-system "$RUN" || rm_rc=$?; fi
  fi
  [[ -e "$RUN" ]] && left=true
  python3 -I - "$EVID/cleanup.json" <<PY
import json, sys
json.dump({"namespace": "$NS", "teardownPath": "trap", "interrupted": "$interrupted" or None,
  "namespaceOwned": "$NAMESPACE_OWNED" == "true",
  "exitStatus": int("$status") if "$status" else None, "composeDownExit": $down_rc,
  "censusExit": $CENSUS_RC, "remaining": {"containers": $LEFT_C, "networks": $LEFT_N, "volumes": $LEFT_V},
  "cleanupStatus": "COMPLETE" if $down_rc == 0 and $CENSUS_RC == 0 and $rm_rc == 0 and "$left" == "false" else "INCOMPLETE_OR_UNKNOWN",
  "preRemovalReceiptExit": $removal_receipt_rc,
  "runDirRemoveExit": $rm_rc, "runDirExistsAfterRemove": "$left" == "true", "runDirSecretsDeleted": "$left" == "false"},
  open(sys.argv[1], "w"), indent=2)
PY
  local final_receipt_rc=$?
  log "trap teardown (${interrupted:-exit $status}): down=$down_rc census=$CENSUS_RC left c=$LEFT_C n=$LEFT_N v=$LEFT_V run dir left=$left"
  [[ $down_rc == 0 && $CENSUS_RC -eq 0 && $rm_rc == 0 && $left == false && $final_receipt_rc -eq 0 ]]
}
on_signal() { log "interrupted by $1"; trap_teardown "$1" "$2"; exit "$2"; }
on_exit() { local rc=$?; if [[ $TORN_DOWN != true ]]; then trap_teardown "" "$rc" || { [[ $rc -ne 0 ]] || rc=1; }; fi; trap - EXIT; exit "$rc"; }
trap 'on_signal SIGINT 130' INT; trap 'on_signal SIGTERM 143' TERM; trap on_exit EXIT
json() { python3 -I -c "import json,sys; d=json.load(open(sys.argv[1])); print(eval(sys.argv[2], {'d': d}))" "$@"; }

# Never adopt a preexisting matching name OR Compose project, even if the private RUN directory was fresh.
INITIAL_CENSUS_RC=0
python3 -I "$HERE/image-bindings.py" census "$NS" "$EVID/namespace-before.json" || INITIAL_CENSUS_RC=$?
[[ $INITIAL_CENSUS_RC -eq 0 ]] || exit 1
NAMESPACE_OWNED=true

# ---------- images: validate and use the manifest's immutable IDs, never a mutable tag for startup.
python3 -I "$HERE/image-bindings.py" images "$IMAGES_JSON" "$RUN/images.json" || exit 1
SOURCE_COMMIT="$(json "$RUN/images.json" 'd["sourceCommit"]')"
for role in app worker fixture; do
  want="$(json "$RUN/images.json" "d['images']['$role']")"
  printf -v "ID_${role^^}" '%s' "$want"
done
for p in apps/api apps/worker apps/fixture packages/shared pnpm-lock.yaml; do
  [[ "$(git -C "$REPO" rev-parse "$SOURCE_COMMIT:$p")" == "$(git -C "$REPO" rev-parse "HEAD:$p")" ]] \
    || { echo "REFUSED: $p differs between image source $SOURCE_COMMIT and harness HEAD" >&2; exit 1; }
done
BROWSER_SHA="$(json "$RUN/images.json" 'd["browser"]["headlessShellSha256"]')"

# ---------- clean export of the harness from the harness commit (never the working tree).
mkdir -m 755 "$RUN/harness" "$RUN/export"
git -C "$REPO" archive "$HARNESS_COMMIT" infra/test/email-link-service infra/test/isolated-e2e/worker-entrypoint.sh \
  infra/test/isolated-e2e/Caddyfile infra/security/playwright-seccomp.json apps/api/prisma/migrations | tar -x -C "$RUN/export"
cp "$RUN"/export/infra/test/email-link-service/*.cjs "$RUN"/export/infra/test/email-link-service/*.mjs \
   "$RUN/export/infra/test/email-link-service/compose.yml" \
   "$RUN/export/infra/test/email-link-service/image-bindings.py" "$RUN/harness/"
cp "$RUN/export/infra/test/isolated-e2e/worker-entrypoint.sh" "$RUN/export/infra/test/isolated-e2e/Caddyfile" \
   "$RUN/export/infra/security/playwright-seccomp.json" "$RUN/harness/"
chmod 644 "$RUN"/harness/*; chmod 755 "$RUN/harness/worker-entrypoint.sh"

# ---------- network: a free RFC1918 /24 for this namespace only.
# Fail closed: if every try collides, nothing is started (never reuse a colliding /24).
network_ids="$(docker network ls -q)" || { echo "REFUSED: Docker network list failed" >&2; exit 1; }
used=""
if [[ -n "$network_ids" ]]; then
  read -r -a network_array <<<"${network_ids//$'\n'/ }"
  used="$(docker network inspect -f '{{range .IPAM.Config}}{{.Subnet}} {{end}}' "${network_array[@]}")" \
    || { echo "REFUSED: Docker IPAM inspect failed" >&2; exit 1; }
fi
SUBNET=""
if [[ -n ${ELK_SUBNET:-} ]]; then
  [[ $ELK_SUBNET =~ ^172\.30\.(1[0-9][0-9]|2[0-4][0-9])\.0/24$ ]] \
    || { echo "REFUSED: ELK_SUBNET must be one exact historical-range /24" >&2; exit 1; }
  SUBNET=$ELK_SUBNET; octet=${SUBNET#172.30.}; octet=${octet%%.*}
  grep -qF "172.30.$octet." <<<"$used" && { echo "REFUSED: selected /24 collides with Docker IPAM" >&2; exit 1; }
else
  for _ in $(seq 1 50); do
    octet=$((RANDOM % 150 + 100))
    grep -qF "172.30.$octet." <<<"$used" || { SUBNET="172.30.$octet.0/24"; break; }
  done
fi
[[ -n "$SUBNET" ]] || { echo "REFUSED: no free 172.30.x.0/24 after 50 tries; nothing was started" >&2; exit 1; }
FIXTURE_IPV4="172.30.$octet.10"
python3 -I - "$EVID/network-selected.json" "$NS" "$SUBNET" "$FIXTURE_IPV4" <<'PY'
import json, sys
with open(sys.argv[1], "x") as f:
    json.dump({"namespace": sys.argv[2], "subnet": sys.argv[3], "fixtureIpv4": sys.argv[4],
               "hostConnectedRouteCompatibility": "NOT_PROVEN_BY_RUNNER"}, f, indent=2)
PY

# ---------- synthetic secrets and run material (0700 dirs; never printed).
rand() { openssl rand -base64 96 | tr -dc 'A-Za-z0-9' | head -c "$1"; }
mkdir -m 700 "$RUN/env" "$RUN/private" "$RUN/fixture-private" "$RUN/mail-private" "$RUN/pki"
mkdir -m 755 "$RUN/input" "$RUN/mail-ca" "$RUN/evidence" "$RUN/reports" "$RUN/storage"
mkdir -m 700 "$RUN/proof-authority"
mkdir -m 755 "$RUN/evidence/public-browser"; chown 1001:1001 "$RUN/evidence/public-browser"
mkdir -m 755 "$RUN/fixture-data" "$RUN/mail-data"; chown 1000:1000 "$RUN/fixture-data" "$RUN/mail-data"
mkdir -m 770 "$RUN/artifacts"; chown 1001:1001 "$RUN/artifacts"
DB="elk_${NS#elk}"; PG_PW="$(rand 32)"; JWT="$(rand 48)"; CALLBACK="$(rand 40)"
rand 40 > "$RUN/private/operator-password"; rand 40 > "$RUN/fixture-private/fixture-session-secret"
chown 1000:1000 "$RUN/fixture-private" "$RUN/fixture-private/fixture-session-secret"
cat > "$RUN/env/postgres.env" <<EOF
POSTGRES_DB=$DB
POSTGRES_USER=$DB
POSTGRES_PASSWORD=$PG_PW
EOF
cat > "$RUN/env/api.env" <<EOF
DATABASE_URL=postgresql://$DB:$PG_PW@postgres:5432/$DB?schema=public
JWT_SECRET=$JWT
WORKER_CALLBACK_TOKEN=$CALLBACK
EOF
printf 'WORKER_CALLBACK_TOKEN=%s\n' "$CALLBACK" > "$RUN/env/worker.env"
printf 'DATABASE_URL=postgresql://%s:%s@postgres:5432/%s?schema=public\n' "$DB" "$PG_PW" "$DB" > "$RUN/env/driver.env"
# replay only: the driver acts once as a replaying worker (a second use of the consumed artifact through the real API).
[[ "$VARIANT" == replay ]] && printf '%s' "$CALLBACK" > "$RUN/private/worker-callback-token"
# existing-account only: the ORIGINAL account's synthetic password (fixture setup + operator custody); scanned for.
[[ "$SCENARIO" == existing-account ]] && printf '%s-Aa1' "$(rand 32)" > "$RUN/private/original-account-password"

PKI_JSON="$(node "$RUN/export/infra/test/email-link-service/pki.mjs" "$RUN/pki/mail" imap.mail.veriflow.test)" || { echo "pki failed; nothing was started" >&2; exit 1; }
cp "$(python3 -I -c 'import json,sys; print(json.loads(sys.argv[1])["leafKeyFile"])' "$PKI_JSON")" "$RUN/mail-private/tls.key"
cp "$(python3 -I -c 'import json,sys; print(json.loads(sys.argv[1])["leafCertFile"])' "$PKI_JSON")" "$RUN/mail-private/tls.crt"
cp "$(python3 -I -c 'import json,sys; print(json.loads(sys.argv[1])["caCertFile"])' "$PKI_JSON")" "$RUN/mail-ca/ca.crt"
chmod 644 "$RUN/mail-ca/ca.crt"
MAIL_CA_FP="$(python3 -I -c 'import json,sys; print(json.loads(sys.argv[1])["caFingerprint256"])' "$PKI_JSON")"
if [[ "$SCENARIO" == email-link || "$SCENARIO" == existing-account ]]; then
  MAILBOX="mbx-$(openssl rand -hex 5)@mail.veriflow.test"
else
  MAILBOX="nomail-control-$(openssl rand -hex 4)@mail.veriflow.test" # the server needs one mailbox; nothing may use it
fi
rand 40 > "$RUN/private/mailbox-password"
python3 -I - "$RUN/mail-private/users.json" "$MAILBOX" "$RUN/private/mailbox-password" <<'PY'
import json, os, sys
pw = open(sys.argv[3]).read().strip()
fd = os.open(sys.argv[1], os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
with os.fdopen(fd, "w") as f: json.dump({"mailboxes": [{"address": sys.argv[2], "password": pw}]}, f)
PY
chown 1000:1000 "$RUN/mail-private" "$RUN/mail-private"/*; chmod 600 "$RUN/mail-private"/*
[[ "$SCENARIO" == email-link || "$SCENARIO" == existing-account ]] || rm -f "$RUN/private/mailbox-password"

if [[ "$SCENARIO" == email-link ]]; then
  FX_VERIFY=true; FX_DELIVERY=${FX_DELIVERY_OVERRIDE:-true}; FX_SMTP=mail; PREPAID=true; LINKFORMAT=anchor_html; ANCHOR='"Synthetic Anchor"'
elif [[ "$SCENARIO" == existing-account ]]; then
  # No e-mail confirmation anywhere: fixture verification and delivery off, no mailbox inventory authority.
  FX_VERIFY=false; FX_DELIVERY=false; FX_SMTP=""; PREPAID=false; LINKFORMAT=anchor_html; ANCHOR='"Synthetic Anchor"'
else
  FX_VERIFY=false; FX_DELIVERY=false; FX_SMTP=""; PREPAID=false; LINKFORMAT=plain_url; ANCHOR=None
fi
API_EXTRA_CA=/run/elk-mail-ca/ca.crt; [[ "$VARIANT" == red-no-mail-ca ]] && API_EXTRA_CA=""
TARGET="https://target.veriflow.test/${SCENARIO}-${NS}"
python3 -I - "$RUN/input/run.json" <<PY
import json, hashlib, sys
email = "$SCENARIO" == "email-link"
existing = "$SCENARIO" == "existing-account"
c = {"schema": "elk-run/v1", "synthetic": True, "namespace": "$NS", "scenario": "$SCENARIO", "variant": "$VARIANT",
  "emailCase": "REQUIRED_LINK" if email else "NOT_REQUIRED",
  "sourceCommit": "$SOURCE_COMMIT", "harnessCommit": "$HARNESS_COMMIT",
  "images": {"app": "$ID_APP", "worker": "$ID_WORKER", "fixture": "$ID_FIXTURE"},
  "browserExecutableSha256": "$BROWSER_SHA",
  "fixtureHostname": "fixture.example.test", "fixtureIpv4": "$FIXTURE_IPV4", "subnet": "$SUBNET",
  "targetHref": "$TARGET", "linkFormat": "$LINKFORMAT", "anchorText": $ANCHOR,
  "apiOrigin": "http://api:4000", "redis": {"host": "redis", "port": 6379},
  "database": {"name": "$DB", "user": "$DB", "modelCount": 117},
  "fixtureDelivery": "$FX_DELIVERY" == "true", "mailScenario": "$MAIL_SCENARIO",
  "controlKnobs": {"fixtureLoginBeforeVerify": "$FX_LBV" == "true", "fixturePendingLoginLink": "$FX_PENDING_LOGIN" == "true",
                   "fixtureVerifyRedirectOrigin": "$FX_REDIRECT" or None,
                   "workerEmailVerificationMaxPolls": int("$WORKER_MAX_POLLS") if "$WORKER_MAX_POLLS" else None},
  "driverDeadlineMs": $DRIVER_DEADLINE_MIN * 60000,
  "mailbox": {"address": "$MAILBOX", "imapHost": "imap.mail.veriflow.test", "imapPort": 993,
              "oracleKey": hashlib.sha256("$MAILBOX".lower().encode()).hexdigest()} if email or existing else None,
  "existingAccount": {"fixtureProofResource": "$FX_PROOF_RESOURCE", "fixtureAccountIsSelectedSubject": "$FX_SUBJECT_MATCHES" == "true",
              "proofResourcePath": "/synthetic/authenticated-subject", "fixtureLoginRateLimit": "$FX_LOGIN_LIMIT",
              "fixtureSetupAccounts": $FX_SETUP_ACCOUNTS,
              "sourceNamespace": "$NS-source", "destinationNamespace": "$NS-destination"} if existing else None,
  "mailCaFingerprint256": "$MAIL_CA_FP", "apiTrustsMailCa": "$API_EXTRA_CA" != ""}
data = json.dumps(c, indent=2).encode() + b"\n"
open(sys.argv[1], "wb").write(data)
open(sys.argv[1].replace("run.json", "run.sha256"), "w").write(hashlib.sha256(data).hexdigest() + "\n")
PY
chmod 644 "$RUN/input/run.json" "$RUN/input/run.sha256" || { echo "run contract not written; nothing was started" >&2; exit 1; }

cat > "$RUN/env/compose.env" <<EOF
ELK_NS=$NS
ELK_RUN=$RUN
ELK_SUBNET=$SUBNET
ELK_FIXTURE_IPV4=$FIXTURE_IPV4
ELK_SCENARIO=$SCENARIO
ELK_MAIL_SCENARIO=$MAIL_SCENARIO
ELK_FIXTURE_LOGIN_BEFORE_VERIFY=$FX_LBV
ELK_FIXTURE_PENDING_LOGIN_LINK=$FX_PENDING_LOGIN
ELK_FIXTURE_REDIRECT_ORIGIN=$FX_REDIRECT
ELK_WORKER_MAX_POLLS=$WORKER_MAX_POLLS
ELK_FIXTURE_EMAIL_VERIFICATION=$FX_VERIFY
ELK_FIXTURE_EMAIL_DELIVERY=$FX_DELIVERY
ELK_FIXTURE_SMTP_HOST=$FX_SMTP
ELK_MAILBOX_PREPAID=$PREPAID
ELK_API_EXTRA_CA=$API_EXTRA_CA
ELK_FIXTURE_PROOF_RESOURCE=$FX_PROOF_RESOURCE
ELK_FIXTURE_LOGIN_LIMIT=$FX_LOGIN_LIMIT
ELK_FIXTURE_SETUP_ACCOUNTS=$FX_SETUP_ACCOUNTS
ELK_FIXTURE_MAX_USERS=$FX_MAX_USERS
ELK_FIXTURE_REGISTER_LIMIT=$FX_REGISTER_LIMIT
# Compose variable names are historical; their values are immutable IDs, including the one-shot app tasks.
ELK_APP_TAG=$ID_APP
ELK_WORKER_TAG=$ID_WORKER
ELK_FIXTURE_TAG=$ID_FIXTURE
ELK_SOURCE_COMMIT=$SOURCE_COMMIT
ELK_DEBUG_ERRORS=${ELK_DEBUG_ERRORS:-0}
EOF
DC=(docker compose -p "$NS" -f "$RUN/harness/compose.yml" --env-file "$RUN/env/compose.env")
log "namespace $NS scenario $SCENARIO variant $VARIANT subnet $SUBNET harness ${HARNESS_COMMIT:0:12} source ${SOURCE_COMMIT:0:12}"

wait_healthy() { local svc="$1" limit="$2" id; id="$("${DC[@]}" ps -q "$svc")"; for _ in $(seq 1 "$limit"); do
  [[ "$(docker inspect -f '{{.State.Health.Status}}' "$id" 2>/dev/null)" == healthy ]] && return 0
  [[ "$(docker inspect -f '{{.State.Running}}' "$id" 2>/dev/null)" == true ]] || return 1; sleep 1; done; return 1; }
wait_running_log() { local svc="$1" pattern="$2" limit="$3"; for _ in $(seq 1 "$limit"); do
  "${DC[@]}" logs --no-color "$svc" 2>/dev/null | grep -q "$pattern" && return 0; sleep 1; done; return 1; }
migrate() {
  local pg; pg="$("${DC[@]}" ps -q postgres)"; local n=0
  : > "$RUN/migrations.sha256"
  for f in $(find "$RUN/export/apps/api/prisma/migrations" -mindepth 2 -maxdepth 2 -name migration.sql | sort); do
    docker exec -i "$pg" psql -q -v ON_ERROR_STOP=1 -U "$DB" -d "$DB" -f - < "$f" > /dev/null || { echo "migration failed: ${f#"$RUN"/export/}" >&2; return 1; }
    printf '%s  %s\n' "$(sha256sum < "$f" | cut -d' ' -f1)" "${f#"$RUN"/export/}" >> "$RUN/migrations.sha256"; n=$((n + 1))
  done
  echo "$n" > "$RUN/migrations.count"
}
wait_worker_ready() { for _ in $(seq 1 120); do
  python3 -I -c 'import json,sys; d=json.load(open(sys.argv[1])); sys.exit(0 if d.get("ready") is True else 1)' "$RUN/artifacts/worker-heartbeat.json" 2>/dev/null && return 0
  [[ "$(docker inspect -f '{{.State.Running}}' "$("${DC[@]}" ps -q worker)" 2>/dev/null)" == true ]] || return 1; sleep 1; done; return 1; }
# Driver-role task output (receipts, failure codes, ELK_DEBUG_ERRORS stacks) is captured privately and scanned.
task() { "${DC[@]}" run --rm --no-deps -T "$@" >> "$RUN/task-output.log" 2>&1; }

RC=0
run_all() {
  [[ $NAMESPACE_OWNED == true ]] || return 9
  step up-infra "${DC[@]}" up -d --no-build --pull never postgres redis mail fixture fixture-tls || return 10
  step pg-healthy wait_healthy postgres 90 || return 11
  step redis-healthy wait_healthy redis 60 || return 12
  step mail-ready wait_running_log mail '"ready":true' 30 || return 13
  step fixture-ready wait_running_log fixture 'elk-fixture-start' 30 || return 14
  step migrate migrate || return 15
  step provision-base task driver /harness/provision-base.cjs || return 16
  step up-api "${DC[@]}" up -d --no-build --pull never api || return 17
  step api-healthy wait_healthy api 120 || return 18
  if [[ "$SCENARIO" == email-link ]]; then
    step provision-mailbox task driver /harness/provision-mailbox.cjs || return 19
    step augment-secret task secret-augment || return 20
  fi
  if [[ "$SCENARIO" == existing-account ]]; then
    # Product routes first (mailbox import, proof project) with NO proof authority configured; then the disclosed
    # setup seam writes the operator-delivered authority and the fixture's original account; then the API is recreated
    # with the authority file, its sha256 pin and the destination namespace (operator configuration, the trust root).
    step provision-existing-api task driver /harness/provision-existing-account.cjs || return 24
    step proof-setup task proof-setup || return 25
    local pin; pin="$(tr -d '\n' < "$RUN/proof-authority/authority.sha256")"
    [[ "$pin" =~ ^[a-f0-9]{64}$ && "$(sha256sum < "$RUN/proof-authority/authority.json" | cut -d' ' -f1)" == "$pin" ]] || return 26
    printf 'ELK_PROOF_AUTHORITY_FILE=/run/elk-proof-authority/authority.json\nELK_PROOF_AUTHORITY_SHA256=%s\nELK_PROOF_NAMESPACE=%s\n' \
      "$pin" "$NS-destination" >> "$RUN/env/compose.env"
    step api-recreate-with-authority "${DC[@]}" up -d --no-build --pull never --force-recreate api || return 27
    step api-healthy-with-authority wait_healthy api 120 || return 28
  fi
  step up-worker "${DC[@]}" up -d --no-build --pull never worker || return 21
  step worker-ready wait_worker_ready || return 22
  step binding-before-driver python3 -I "$RUN/harness/image-bindings.py" containers \
    "$RUN/images.json" "$NS" "$RUN/harness/compose.yml" "$RUN/env/compose.env" \
    "$RUN/containers-before-driver.json" || return 23
  local worker; worker="$(json "$RUN/containers-before-driver.json" 'd["worker"]["containerId"]')"
  docker exec --user 1001:1001 -e "ELK_DEBUG_ERRORS=${ELK_DEBUG_ERRORS:-0}" "$worker" node /harness/observe-worker.cjs 1080000 > "$RUN/observer.log" 2>&1 < /dev/null &
  OBS_PID=$!
  sleep 2
  if [[ "$SCENARIO" == existing-account ]]; then
    step driver task driver /harness/run-existing-account.cjs journey; DRIVER_RC=$?
  else
    step driver task driver /harness/run-email-link.cjs; DRIVER_RC=$?
  fi
  # The observer finishes on its own once it has proof; after a failed journey it may still be waiting: give it a short
  # grace, then stop it (it only reads /proc; the container is removed at teardown anyway).
  for _ in $(seq 1 30); do kill -0 "$OBS_PID" 2>/dev/null || break; sleep 1; done
  if kill -0 "$OBS_PID" 2>/dev/null; then kill "$OBS_PID" 2>/dev/null; echo "OBSERVER_STOPPED_AFTER_DRIVER" >> "$RUN/observer.log"; fi
  wait "$OBS_PID"; OBS_RC=$?; OBS_PID=""; printf 'observer\t%s\t-\n' "$OBS_RC" >> "$STEPS"
  [[ $DRIVER_RC -eq 0 && $OBS_RC -eq 0 ]] || return 30
  if [[ "$SCENARIO" == existing-account ]]; then
    # The independent anonymous browser reads the public page the product verified (normal variant only), then the
    # driver's finish phase judges it, replays the domain-batch start and checks the final totals (every variant).
    DRIVER_RC=-1
    if [[ "$VARIANT" == normal ]]; then
      local public_url; public_url="$(json "$RUN/evidence/placement-public-target.json" 'd["publicUrl"]')" || return 31
      step public-check task public-check "$public_url" || return 32
    fi
    step driver-finish task driver /harness/run-existing-account.cjs finish; DRIVER_RC=$?
    [[ $DRIVER_RC -eq 0 ]] || return 33
  fi
}
OBS_RC=-1; DRIVER_RC=-1
run_all; RC=$?
log "run_all rc=$RC driver=$DRIVER_RC observer=$OBS_RC"

# ---------- post-result binding: same exact CIDs, Compose project/services and recorded images, even when driver=0.
# On an earlier startup failure this records partial/missing bindings and remains nonzero; teardown still runs.
BIND_RC=0
step binding-after-results python3 -I "$RUN/harness/image-bindings.py" containers \
  "$RUN/images.json" "$NS" "$RUN/harness/compose.yml" "$RUN/env/compose.env" \
  "$RUN/containers.json" --before "$RUN/containers-before-driver.json" || BIND_RC=$?

# ---------- logs stay private (0700); scan-evidence.py counts the run's secrets in them (log-scan.json, below).
mkdir -m 700 "$RUN/logs"
for svc in postgres redis mail fixture fixture-tls api worker; do "${DC[@]}" logs --no-color "$svc" > "$RUN/logs/$svc.log" 2>&1; done
# ---------- evidence (no secrets) is STAGED privately: receipts, results, oracles, run contract, step table, container
# binding, observer and task output. Nothing reaches $EVID until scan-evidence.py has scanned it (below).
STAGE="$RUN/evidence-staged"; mkdir -m 700 "$STAGE"
grep -h -o 'ELK_[A-Z_]*FAILED[A-Z_]* [A-Z0-9_:.-]*' "$RUN/logs/fixture.log" "$RUN/observer.log" "$RUN/task-output.log" 2>/dev/null | sort | uniq -c > "$STAGE/failure-codes.txt" || true
cp "$RUN"/evidence/*.json "$STAGE/" 2>/dev/null
cp "$RUN"/evidence/public-browser/*.json "$STAGE/" 2>/dev/null
cp "$RUN/input/run.json" "$RUN/images.json" "$RUN/containers-before-driver.json" "$RUN/containers.json" "$STEPS" "$STAGE/" 2>/dev/null
cp "$RUN/observer.log" "$STAGE/observer.log" 2>/dev/null
cp "$RUN/task-output.log" "$STAGE/task-output.log" 2>/dev/null
cp "$RUN/fixture-data/oracle.json" "$STAGE/fixture-oracle.json" 2>/dev/null
cp "$RUN/mail-data/oracle.json" "$STAGE/mail-oracle.json" 2>/dev/null
[[ -f "$RUN/artifacts/elk-worker-proof.json" ]] && cp "$RUN/artifacts/elk-worker-proof.json" "$STAGE/worker-proof.json"
[[ -f "$RUN/migrations.sha256" ]] && cp "$RUN/migrations.sha256" "$STAGE/"

# ---------- teardown: only this namespace's containers, network and volumes; record per resource. From here on the
# normal path owns the teardown: INT/TERM are ignored so it cannot be cut short, and the trap does nothing.
TORN_DOWN=true; trap '' INT TERM
DOWN_RC=None
if [[ $NAMESPACE_OWNED == true ]]; then
  DOWN_RC=0; "${DC[@]}" --profile task down -v --remove-orphans --timeout 60 > "$RUN/down.log" 2>&1 || DOWN_RC=$?
fi
owned_census
DOWN_TAIL="$(tail -n 40 "$RUN/down.log" 2>/dev/null)"
python3 -I - "$STAGE/scenario.json" "$STEPS" <<PY
import json, sys
steps = [dict(zip(("step", "exit", "seconds"), l.rstrip("\n").split("\t"))) for l in open(sys.argv[2]) if l.strip()]
json.dump({"namespace": "$NS", "scenario": "$SCENARIO", "variant": "$VARIANT", "harnessCommit": "$HARNESS_COMMIT", "sourceCommit": "$SOURCE_COMMIT",
  "images": {"app": "$ID_APP", "worker": "$ID_WORKER", "fixture": "$ID_FIXTURE"}, "subnet": "$SUBNET", "fixtureIpv4": "$FIXTURE_IPV4",
  "migrationsApplied": int(open("$RUN/migrations.count").read()) if __import__("os").path.exists("$RUN/migrations.count") else None,
  "runAllExit": $RC, "driverExit": $DRIVER_RC, "observerExit": $OBS_RC, "imageBindingExit": $BIND_RC, "debugErrors": "${ELK_DEBUG_ERRORS:-0}" == "1",
  "steps": steps}, open(sys.argv[1], "w"), indent=2)
PY
# ---------- publish: the scan reads the run's own generated secrets (still on disk) and copies only clean staged files
# into $EVID; a file with any hit is withheld and fails the run. The service logs and the down log are counted only.
SCAN_RC=0; python3 -I "$RUN/export/infra/test/email-link-service/scan-evidence.py" "$RUN" "$STAGE" "$EVID" || SCAN_RC=$?
# Operator output: the driver-role task output is shown only once it scanned clean.
if [[ -f "$EVID/task-output.log" ]]; then cat "$EVID/task-output.log" >&2; else log "task output withheld or absent (scan rc=$SCAN_RC)"; fi
# Synthetic secrets, keys, the fixture store (holds the link token) and the secret registry are deleted with the run dir.
# A failed run keeps ONLY its service logs, privately (0700, outside evidence), for diagnosis; the operator deletes them.
if [[ ( $RC -ne 0 || $BIND_RC -ne 0 ) && -d "$RUN/logs" ]]; then
  mkdir -m 700 "$RUNS_ROOT/$NS-private-logs" && cp "$RUN"/logs/*.log "$RUNS_ROOT/$NS-private-logs/" && echo "$RUNS_ROOT/$NS-private-logs" > "$EVID/private-logs-retained-at.txt"
fi
RM_RC=None; REMOVAL_RECEIPT_RC=None
if [[ $DOWN_RC == 0 && $CENSUS_RC -eq 0 && $LEFT_C == 0 && $LEFT_N == 0 && $LEFT_V == 0 ]]; then
  REMOVAL_RECEIPT_RC=0; record_cleanup_before_remove "$DOWN_RC" || REMOVAL_RECEIPT_RC=$?
  if [[ $REMOVAL_RECEIPT_RC -eq 0 ]]; then RM_RC=0; rm -rf --one-file-system "$RUN" || RM_RC=$?; fi
fi
# Recorded after the deletion, from what is observed on disk (not an intention): the run dir must be gone.
RUN_LEFT=false; [[ -e "$RUN" ]] && RUN_LEFT=true
python3 -I - "$EVID/cleanup.json" "$DOWN_TAIL" "$EVID/log-scan.json" <<PY
import json, os, sys
scan = json.load(open(sys.argv[3])) if os.path.exists(sys.argv[3]) else {}
down_clean = scan.get("downLog") == {"secretHits": 0, "tokenPatternHits": 0}
json.dump({"namespace": "$NS", "teardownPath": "normal", "interrupted": None, "composeDownExit": $DOWN_RC,
  "namespaceOwned": "$NAMESPACE_OWNED" == "true",
  "composeDownLog": sys.argv[2].splitlines()[-40:] if down_clean else ["WITHHELD: down log not scanned clean"],
  "remaining": {"containers": $LEFT_C, "networks": $LEFT_N, "volumes": $LEFT_V},
  "censusExit": $CENSUS_RC,
  "cleanupStatus": "COMPLETE" if $DOWN_RC == 0 and $CENSUS_RC == 0 and $RM_RC == 0 and "$RUN_LEFT" == "false" else "INCOMPLETE_OR_UNKNOWN",
  "preRemovalReceiptExit": $REMOVAL_RECEIPT_RC,
  "runDirRemoveExit": $RM_RC, "runDirExistsAfterRemove": "$RUN_LEFT" == "true",
  "runDirSecretsDeleted": "$RUN_LEFT" == "false"}, open(sys.argv[1], "w"), indent=2)
PY
CLEANUP_RECEIPT_RC=$?
log "evidence $EVID (rc=$RC, binding=$BIND_RC, scan=$SCAN_RC, down=$DOWN_RC, left c=$LEFT_C n=$LEFT_N v=$LEFT_V, run dir left=$RUN_LEFT)"
[[ $RC -eq 0 && $BIND_RC -eq 0 && $SCAN_RC -eq 0 && $DOWN_RC == 0 && $CENSUS_RC -eq 0 && $LEFT_C == 0 && $LEFT_N == 0 && $LEFT_V == 0 && $RUN_LEFT == false && $CLEANUP_RECEIPT_RC -eq 0 ]]
