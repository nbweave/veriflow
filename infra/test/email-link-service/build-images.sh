#!/usr/bin/env bash
# SYNTHETIC HARNESS (W1 email-link service): build the harness images from ONE explicit committed source.
#
#   build-images.sh <commit> <work-dir> <nss-deb> <evidence-json>
#
# 1. Clones the repository containing this script into <work-dir>/src-<sha12> (a fresh, separate checkout, detached at
#    <commit>; the source repository is only read) and refuses anything but a clean tree whose tree id equals the
#    commit's.
# 2. Runs, inside that checkout: pnpm install --frozen-lockfile --offline, prisma generate, and the shared, API,
#    worker and fixture builds. Set ELK_HEAVY (e.g. the machine's heavy-slot wrapper) and ELK_API_BUILD (the API-build
#    lock wrapper) to wrap them; both default to running directly.
# 3. Builds three images FROM the pinned bases by COPYing those outputs, with --pull=false and --network=none:
#    elk-app (API + driver), elk-worker (app + official noble libnss3-tools .deb, sha256-checked) and elk-fixture.
# 4. Writes <evidence-json>: source commit + tree, product subtree ids, build-output digests, base image ids, the deb
#    sha256 and the ACTUAL image ids docker assigned. Tags carry the commit's first 12 hex characters; an image is never
#    re-tagged from another commit (an existing tag for this commit is refused unless it already is this build).
#
# No credentials, no registry pulls, no network in the image builds. Product Dockerfiles are not used (they install
# packages inside the build).
set -euo pipefail

[[ $# -eq 4 ]] || { echo "usage: $0 <commit> <work-dir> <nss-deb> <evidence-json>" >&2; exit 2; }
COMMIT_IN="$1"; WORK="$2"; DEB="$3"; EVIDENCE="$4"
HERE="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
REPO="$(git -C "$HERE" rev-parse --show-toplevel)"
COMMIT="$(git -C "$REPO" rev-parse --verify "${COMMIT_IN}^{commit}")"
TREE="$(git -C "$REPO" rev-parse --verify "${COMMIT}^{tree}")"
SHA12="${COMMIT:0:12}"
HEAVY="${ELK_HEAVY:-}"
API_BUILD="${ELK_API_BUILD:-}"

PLAYWRIGHT_BASE='mcr.microsoft.com/playwright:v1.61.1-noble@sha256:5b8f294aff9041b7191c34a4bab3ac270157a28774d4b0660e9743297b697e48'
NODE_BASE='node:24-bookworm-slim@sha256:6f7b03f7c2c8e2e784dcf9295400527b9b1270fd37b7e9a7285cf83b6951452d'
NSS_DEB_SHA256='0bb7919188cb21d3bfba5d45b5aa45848aa61b92ced34ff3f8ecda7b92d788c0' # noble-updates libnss3-tools 2:3.98-1ubuntu0.3 (archive index SHA256)

APP_TAG="elk-app:${SHA12}"; WORKER_TAG="elk-worker:${SHA12}"; FIXTURE_TAG="elk-fixture:${SHA12}"

for image in "$APP_TAG" "$WORKER_TAG" "$FIXTURE_TAG"; do
  if docker image inspect "$image" >/dev/null 2>&1; then
    rev="$(docker image inspect -f '{{index .Config.Labels "org.opencontainers.image.revision"}}' "$image")"
    [[ "$rev" == "$COMMIT" ]] || { echo "REFUSED: $image exists with revision $rev (not $COMMIT); never relabel" >&2; exit 1; }
  fi
done
[[ "$(sha256sum "$DEB" | cut -d' ' -f1)" == "$NSS_DEB_SHA256" ]] || { echo "REFUSED: $DEB sha256 is not the pinned archive digest" >&2; exit 1; }
docker image inspect "$PLAYWRIGHT_BASE" >/dev/null && docker image inspect "$NODE_BASE" >/dev/null

mkdir -p "$WORK"
SRC="$WORK/src-${SHA12}"
[[ ! -e "$SRC" ]] || { echo "REFUSED: $SRC exists; use a fresh work dir" >&2; exit 1; }
git clone --quiet --no-checkout --no-hardlinks "$REPO" "$SRC"
git -C "$SRC" checkout --quiet --detach "$COMMIT"
[[ "$(git -C "$SRC" rev-parse HEAD)" == "$COMMIT" && "$(git -C "$SRC" rev-parse 'HEAD^{tree}')" == "$TREE" ]]
[[ -z "$(git -C "$SRC" status --porcelain --untracked-files=all)" ]] || { echo "REFUSED: fresh checkout is not clean" >&2; exit 1; }
# The Dockerfiles used are the commit's own copies, so the recorded commit also fixes the image recipe.
DF="$SRC/infra/test/email-link-service"
for f in Dockerfile.app Dockerfile.app.dockerignore Dockerfile.worker Dockerfile.fixture Dockerfile.fixture.dockerignore; do
  [[ -f "$DF/$f" ]] || { echo "REFUSED: $COMMIT has no infra/test/email-link-service/$f" >&2; exit 1; }
done

run() { (cd "$SRC" && "$@"); }
heavy() { if [[ -n "$HEAVY" ]]; then run "$HEAVY" "$@"; else run "$@"; fi; }
apibuild() { if [[ -n "$API_BUILD" ]]; then run "$API_BUILD" "$@"; else run "$@"; fi; }

heavy pnpm install --frozen-lockfile --offline
heavy pnpm prisma:generate
heavy pnpm --filter @veriflow/shared build
apibuild env NODE_OPTIONS=--max-old-space-size=7168 pnpm --filter @veriflow/api build
heavy pnpm --filter @veriflow/worker build
heavy pnpm --filter @veriflow/fixture build
# Builds write only ignored outputs: the tracked tree must still be exactly the commit.
[[ -z "$(git -C "$SRC" status --porcelain)" ]] || { echo "REFUSED: build modified tracked files" >&2; git -C "$SRC" status --porcelain >&2; exit 1; }

DEBCTX="$WORK/debctx-${SHA12}"; mkdir -p "$DEBCTX"; cp "$DEB" "$DEBCTX/libnss3-tools.deb"
BUILD=(docker build --pull=false --network=none --progress=plain)
heavy "${BUILD[@]}" -f "$DF/Dockerfile.app" --build-arg "ELK_SOURCE_COMMIT=$COMMIT" --build-arg "ELK_SOURCE_TREE=$TREE" -t "$APP_TAG" "$SRC"
APP_ID="$(docker image inspect -f '{{.Id}}' "$APP_TAG")"
heavy "${BUILD[@]}" -f "$DF/Dockerfile.worker" --build-arg "ELK_APP_IMAGE=$APP_TAG" --build-arg "ELK_NSS_DEB_SHA256=$NSS_DEB_SHA256" -t "$WORKER_TAG" "$DEBCTX"
heavy "${BUILD[@]}" -f "$DF/Dockerfile.fixture" --build-arg "ELK_SOURCE_COMMIT=$COMMIT" --build-arg "ELK_SOURCE_TREE=$TREE" -t "$FIXTURE_TAG" "$SRC"

sha() { sha256sum "$SRC/$1" | cut -d' ' -f1; }
id() { docker image inspect -f '{{.Id}}' "$1"; }
label() { docker image inspect -f "{{index .Config.Labels \"$2\"}}" "$1"; }
# The browser binary the worker will launch, hashed inside the built image (pwuser, no network).
BROWSER_EXE="$(docker run --rm --pull=never --network none --user pwuser --entrypoint sh "$WORKER_TAG" -c \
  'cd /app/apps/worker && node -e "process.stdout.write(require(\"playwright\").chromium.executablePath())"')"
BROWSER_SHA="$(docker run --rm --pull=never --network none --user pwuser --entrypoint sha256sum "$WORKER_TAG" "$BROWSER_EXE" | cut -d' ' -f1)"
WORKER_HEADLESS="$(docker run --rm --pull=never --network none --user pwuser --entrypoint sh "$WORKER_TAG" -c \
  'ls -d /ms-playwright/chromium_headless_shell-*/chrome-headless-shell-*/chrome-headless-shell 2>/dev/null | head -1')"
[[ -n "$BROWSER_EXE" && -n "$WORKER_HEADLESS" ]] || { echo "REFUSED: browser executables not found in $WORKER_TAG" >&2; exit 1; }
HEADLESS_SHA="$(docker run --rm --pull=never --network none --user pwuser --entrypoint sha256sum "$WORKER_TAG" "$WORKER_HEADLESS" | cut -d' ' -f1)"

python3 -I - "$EVIDENCE" <<PY
import json, sys
out = {
  "schema": "elk-image-build/v1",
  "synthetic": True,
  "sourceCommit": "$COMMIT", "sourceTree": "$TREE",
  "productSubtrees": {p: t for p, t in (
    ("apps/api", "$(git -C "$REPO" rev-parse "$COMMIT:apps/api")"),
    ("apps/worker", "$(git -C "$REPO" rev-parse "$COMMIT:apps/worker")"),
    ("apps/fixture", "$(git -C "$REPO" rev-parse "$COMMIT:apps/fixture")"),
    ("packages/shared", "$(git -C "$REPO" rev-parse "$COMMIT:packages/shared")"),
    ("pnpm-lock.yaml", "$(git -C "$REPO" rev-parse "$COMMIT:pnpm-lock.yaml")"),
  )},
  "checkout": "fresh clone detached at sourceCommit; clean before and after builds",
  "buildOutputs": {
    "apps/api/dist/src/main.js": "$(sha apps/api/dist/src/main.js)",
    "apps/api/dist/src/platform/platform-vnext-adapter-candidate-contract.js": "$(sha apps/api/dist/src/platform/platform-vnext-adapter-candidate-contract.js)",
    "apps/api/dist/src/platform/production-imap-activation-backend.js": "$(sha apps/api/dist/src/platform/production-imap-activation-backend.js)",
    "apps/api/prisma/schema.prisma": "$(sha apps/api/prisma/schema.prisma)",
    "apps/worker/dist/main.js": "$(sha apps/worker/dist/main.js)",
    "apps/fixture/dist/src/server.js": "$(sha apps/fixture/dist/src/server.js)",
    "apps/fixture/dist/src/mail.js": "$(sha apps/fixture/dist/src/mail.js)",
    "packages/shared/dist/index.js": "$(sha packages/shared/dist/index.js)",
  },
  "bases": {
    "playwright": {"ref": "$PLAYWRIGHT_BASE", "id": "$(id "$PLAYWRIGHT_BASE")"},
    "node": {"ref": "$NODE_BASE", "id": "$(id "$NODE_BASE")"},
  },
  "nssDeb": {"package": "libnss3-tools", "version": "2:3.98-1ubuntu0.3", "sha256": "$NSS_DEB_SHA256", "source": "host apt-get download (Ubuntu noble archive), sha256 checked against the signed index"},
  "images": {
    "app": {"tag": "$APP_TAG", "id": "$APP_ID", "revision": "$(label "$APP_TAG" org.opencontainers.image.revision)", "tree": "$(label "$APP_TAG" veriflow.elk.source-tree)"},
    "worker": {"tag": "$WORKER_TAG", "id": "$(id "$WORKER_TAG")", "revision": "$(label "$WORKER_TAG" org.opencontainers.image.revision)", "parent": "$APP_ID"},
    "fixture": {"tag": "$FIXTURE_TAG", "id": "$(id "$FIXTURE_TAG")", "revision": "$(label "$FIXTURE_TAG" org.opencontainers.image.revision)", "tree": "$(label "$FIXTURE_TAG" veriflow.elk.source-tree)"},
  },
  "browser": {"playwrightExecutablePath": "$BROWSER_EXE", "sha256": "$BROWSER_SHA", "headlessShell": "$WORKER_HEADLESS", "headlessShellSha256": "$HEADLESS_SHA"},
  "buildFlags": ["--pull=false", "--network=none"],
}
for role in ("app", "worker", "fixture"):
    assert out["images"][role]["revision"] == out["sourceCommit"], role
    assert out["images"][role]["id"].startswith("sha256:"), role
with open(sys.argv[1], "x") as f:
    json.dump(out, f, indent=2); f.write("\n")
print(json.dumps({"images": {k: v["id"] for k, v in out["images"].items()}, "sourceCommit": out["sourceCommit"]}))
PY
