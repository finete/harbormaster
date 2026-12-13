#!/usr/bin/env bash
# Cuts a Harbormaster release (release plan R12, "Build and distribution").
#
#   release/release.sh <version> [--tap-dir DIR] [--dry-run]
#   release/release.sh cask <version> <sha256> <file>   # rewrite one cask file
#
# Steps:
#   0. npm run gate, then the real smoke (electron-vite build +
#      HARBORMASTER_REAL_SMOKE=1 playwright e2e/real-smoke.spec.ts against the
#      logged-in pi and claude on this machine); refuses to release on any
#      failure or a missing login (docs/harness-additions.md P4)
#   1. bump "version" (and the @harbormaster/* workspace dependency pins) in
#      every package.json, sync package-lock.json
#   2. npm run dist (core, app, electron-builder zip + latest-mac.yml)
#   3. sha256 of the zip; rewrite release/homebrew/Casks/harbormaster.rb
#   4. commit "release: v<version>", tag v<version>, push it to main + the tag
#   5. create the GitHub release with the zip, blockmap and latest-mac.yml
#      (as finete, the repository owner)
#   6. copy the cask into the finete/homebrew-tap checkout, commit, push
#
# Run it from `main` or from a separate worktree detached at origin/main
# (`git worktree add --detach <dir> origin/main`): either way HEAD must be
# exactly origin/main, and the release commit is pushed as HEAD:main. It
# refuses to build in a checkout whose dist/ app is running (the build would
# overwrite the running bundle): use a worktree then. The tap checkout
# defaults to a sibling of the repository's main checkout (../homebrew-tap,
# also from a worktree); override with --tap-dir or HARBORMASTER_TAP_DIR.
# --dry-run prints every command that would change files, git or GitHub,
# and runs none of them.
# One-time setup (tap repo creation) is in release/README.md.
set -euo pipefail

REPO_SLUG="finete/harbormaster"
GH_USER="finete"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CASK_TEMPLATE="$ROOT/release/homebrew/Casks/harbormaster.rb"
DIST_DIR="$ROOT/packages/app/dist"

die() {
  echo "release: $*" >&2
  exit 1
}

usage() {
  sed -n '2,30p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
  exit "${1:-0}"
}

is_semver() {
  [[ "$1" =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$ ]]
}

# Rewrites the `version` and `sha256` lines of a cask file in place.
render_cask() {
  local version="$1" sha="$2" file="$3"
  is_semver "$version" || die "not a semver version: $version"
  [[ "$sha" =~ ^[0-9a-f]{64}$ ]] || die "not a sha256: $sha"
  [[ -f "$file" ]] || die "no cask file at $file"
  local tmp
  tmp="$(mktemp)"
  sed -E \
    -e "s/^(  version )\"[^\"]*\"/\\1\"$version\"/" \
    -e "s/^(  sha256 )\"[^\"]*\"/\\1\"$sha\"/" \
    "$file" >"$tmp"
  grep -q "^  version \"$version\"$" "$tmp" || die "could not set version in $file"
  grep -q "^  sha256 \"$sha\"$" "$tmp" || die "could not set sha256 in $file"
  cat "$tmp" >"$file"
  rm -f "$tmp"
}

if [[ "${1:-}" == "cask" ]]; then
  [[ $# -eq 4 ]] || usage 1
  render_cask "$2" "$3" "$4"
  exit 0
fi

VERSION=""
DRY_RUN=0
# The main checkout is the first entry of `git worktree list`; the tap sits next to it.
MAIN_CHECKOUT="$(git -C "$ROOT" worktree list --porcelain | sed -n '1s/^worktree //p')"
TAP_DIR="${HARBORMASTER_TAP_DIR:-$(dirname "${MAIN_CHECKOUT:-$ROOT}")/homebrew-tap}"
while [[ $# -gt 0 ]]; do
  case "$1" in
    --dry-run) DRY_RUN=1 ;;
    --tap-dir)
      [[ $# -ge 2 ]] || usage 1
      TAP_DIR="$2"
      shift
      ;;
    -h | --help) usage 0 ;;
    -*) usage 1 ;;
    *)
      [[ -z "$VERSION" ]] || usage 1
      VERSION="${1#v}"
      ;;
  esac
  shift
done
[[ -n "$VERSION" ]] || usage 1
is_semver "$VERSION" || die "not a semver version: $VERSION"

TAG="v$VERSION"
ZIP="$DIST_DIR/Harbormaster-$VERSION-arm64-mac.zip"

# run CMD...: executes, or only prints under --dry-run.
run() {
  if [[ $DRY_RUN -eq 1 ]]; then
    printf '[dry-run]'
    printf ' %q' "$@"
    printf '\n'
  else
    "$@"
  fi
}

# gh as finete, never whatever account is active.
gh_finete() {
  if [[ $DRY_RUN -eq 1 ]]; then
    printf '[dry-run] GH_TOKEN="$(gh auth token --user %s)" gh' "$GH_USER"
    printf ' %q' "$@"
    printf '\n'
  else
    GH_TOKEN="$(gh auth token --user "$GH_USER")" gh "$@"
  fi
}

bump_versions() {
  node --input-type=module - "$ROOT" "$VERSION" <<'NODE'
import { readFileSync, readdirSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
const [root, version] = process.argv.slice(2);
const files = [join(root, "package.json")];
for (const name of readdirSync(join(root, "packages"))) {
  const file = join(root, "packages", name, "package.json");
  if (existsSync(file)) files.push(file);
}
for (const file of files) {
  const pkg = JSON.parse(readFileSync(file, "utf8"));
  pkg.version = version;
  for (const field of ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"]) {
    for (const dep of Object.keys(pkg[field] ?? {})) {
      if (dep.startsWith("@harbormaster/")) pkg[field][dep] = version;
    }
  }
  writeFileSync(file, `${JSON.stringify(pkg, null, 2)}\n`);
  console.log(`release: ${file} -> ${version}`);
}
NODE
}

# --- preflight (read-only) ---------------------------------------------------
cd "$ROOT"
command -v gh >/dev/null || die "gh is not installed"
command -v shasum >/dev/null || die "shasum is not available"
[[ -z "$(git status --porcelain)" ]] || die "working tree is not clean"
git fetch --quiet origin main || die "cannot fetch origin/main"
[[ "$(git rev-parse HEAD)" == "$(git rev-parse origin/main)" ]] ||
  die "releases are cut from origin/main: HEAD is $(git rev-parse --short HEAD), origin/main is $(git rev-parse --short origin/main)"
# A Harbormaster running from this checkout's own build would have its bundle
# replaced under it by `npm run dist`.
if pgrep -f "$DIST_DIR/mac-arm64/Harbormaster.app/Contents/MacOS/" >/dev/null 2>&1; then
  die "the running Harbormaster is this checkout's build ($DIST_DIR); release from a worktree: git worktree add --detach <dir> origin/main"
fi
# A fresh worktree needs its dependencies and Electron's binary (AGENTS.md
# "Fresh worktree: install Electron's binary").
[[ -d "$ROOT/node_modules" ]] || die "no node_modules: run npm ci first"
node -e 'require("fs").accessSync(require("electron"))' 2>/dev/null ||
  die "Electron's binary is missing: see AGENTS.md 'Fresh worktree: install Electron's binary'"
git rev-parse -q --verify "refs/tags/$TAG" >/dev/null && die "tag $TAG already exists"
[[ -d "$TAP_DIR/.git" ]] || die "no homebrew-tap checkout at $TAP_DIR (see release/README.md)"
if [[ $DRY_RUN -eq 0 ]]; then
  gh auth token --user "$GH_USER" >/dev/null || die "gh has no token for $GH_USER (gh auth login)"
fi
echo "release: $TAG  (tap: $TAP_DIR${DRY_RUN:+, dry-run=$DRY_RUN})"

# The gate holds its own wake assertion (scripts/gate.mjs holdWakeAssertion
# says why); this one also covers the real smoke and the dist build after
# it: an unattended release must not idle-sleep or power its display on/off.
# A dry run only prints those steps, so it holds nothing.
if [[ $DRY_RUN -eq 0 && "$(uname)" == Darwin ]]; then
  caffeinate -d -i -u -w $$ &
fi

# --- 0. gate + real smoke (refuse on failure) --------------------------------
# The real smoke drives the user's own logged-in agents; its login preflight
# fails with "missing login: ..." and that message stops the release.
# Codex and Cursor cases run against the pinned CLIs in the real-CLI prefix
# (HARBORMASTER_REAL_CLI_PREFIX, default /tmp/hm-real-cli-prefix; installed by
# the keyless real-CLI tier) when present; a machine without them skips those
# cases with the spec's own message. Explicit HARBORMASTER_REAL_SMOKE_CODEX /
# _CURSOR paths win.
smoke_binaries() {
  local prefix cursor_build
  prefix="${HARBORMASTER_REAL_CLI_PREFIX:-/tmp/hm-real-cli-prefix}"
  if [[ -z "${HARBORMASTER_REAL_SMOKE_CODEX:-}" && -x "$prefix/node_modules/.bin/codex" ]]; then
    export HARBORMASTER_REAL_SMOKE_CODEX="$prefix/node_modules/.bin/codex"
  fi
  if [[ -z "${HARBORMASTER_REAL_SMOKE_CURSOR:-}" ]]; then
    cursor_build="$(ls "$prefix/cursor-agent" 2>/dev/null | sort | tail -n 1 || true)"
    if [[ -n "$cursor_build" && -x "$prefix/cursor-agent/$cursor_build/dist-package/cursor-agent" ]]; then
      export HARBORMASTER_REAL_SMOKE_CURSOR="$prefix/cursor-agent/$cursor_build/dist-package/cursor-agent"
    fi
  fi
  echo "real smoke: codex=${HARBORMASTER_REAL_SMOKE_CODEX:-skipped} cursor=${HARBORMASTER_REAL_SMOKE_CURSOR:-skipped}"
}

real_smoke() {
  local log status login
  log="$(mktemp)"
  smoke_binaries
  # The review hook (harbormaster-open-url) reaches the app through the CLI:
  # without packages/cli/dist (a fresh worktree) Plannotator opens in the
  # system browser and the review cases fail.
  (cd "$ROOT" && npm run build -w @harbormaster/core && npm run build -w @harbormaster/cli) ||
    die "core/cli build failed"
  (cd "$ROOT/packages/app" && npx electron-vite build) || die "electron-vite build failed"
  set +e
  (cd "$ROOT/packages/app" && HARBORMASTER_REAL_SMOKE=1 npx playwright test e2e/real-smoke.spec.ts) 2>&1 | tee "$log"
  status=$?
  set -e
  login="$(grep -o 'missing login: .*' "$log" | head -n 1 || true)"
  rm -f "$log"
  [[ -z "$login" ]] || die "real smoke: $login"
  [[ $status -eq 0 ]] || die "real smoke failed; not releasing"
  node "$ROOT/scripts/check-smoke-marker.mjs" "$ROOT" || die "real smoke left no fresh .real-smoke-ok"
}

run npm run gate || die "npm run gate failed; not releasing"
if [[ $DRY_RUN -eq 1 ]]; then
  echo "[dry-run] cd packages/app && npx electron-vite build && HARBORMASTER_REAL_SMOKE=1 npx playwright test e2e/real-smoke.spec.ts"
else
  real_smoke
fi

# --- 1. bump -------------------------------------------------------------------
run bump_versions
run npm install --package-lock-only --ignore-scripts --no-audit --no-fund

# --- 2. build ------------------------------------------------------------------
run npm run dist
if [[ $DRY_RUN -eq 1 ]]; then
  SHA="<sha256 of $(basename "$ZIP")>"
else
  [[ -f "$ZIP" ]] || die "build did not produce $ZIP"
  [[ -f "$DIST_DIR/latest-mac.yml" ]] || die "build did not produce latest-mac.yml"
  SHA="$(shasum -a 256 "$ZIP" | awk '{print $1}')"
fi
echo "release: sha256 $SHA"

# --- 3. cask in this repo ------------------------------------------------------
run render_cask "$VERSION" "$SHA" "$CASK_TEMPLATE"

# --- 4. commit, tag, push ------------------------------------------------------
run git add -A package.json package-lock.json packages/*/package.json "$CASK_TEMPLATE"
run git commit -m "release: $TAG"
run git tag -a "$TAG" -m "Harbormaster $TAG"
run git push origin HEAD:main
run git push origin "$TAG"

# --- 5. GitHub release ---------------------------------------------------------
gh_finete release create "$TAG" \
  "$ZIP" "$ZIP.blockmap" "$DIST_DIR/latest-mac.yml" \
  --repo "$REPO_SLUG" \
  --title "Harbormaster $TAG" \
  --generate-notes

# --- 6. tap --------------------------------------------------------------------
run git -C "$TAP_DIR" pull --ff-only
run mkdir -p "$TAP_DIR/Casks"
run cp "$CASK_TEMPLATE" "$TAP_DIR/Casks/harbormaster.rb"
run git -C "$TAP_DIR" add Casks/harbormaster.rb
run git -C "$TAP_DIR" commit -m "harbormaster $VERSION"
run git -C "$TAP_DIR" push origin HEAD

echo "release: done. Users upgrade with: brew update && brew upgrade --cask harbormaster"
