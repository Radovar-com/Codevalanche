#!/usr/bin/env bash
# Installs what a Linux cloud session needs, using nothing from the reference system.
#
#   nohup bash scripts/cloud/prepare.sh > /tmp/cv-prepare.log 2>&1 &
#
# Run it in the background: the native build takes minutes on 4 vCPUs. It can be
# run again, and every step skips what is already there. Each step ends with a
# "== OK" or "== FAILED" line; the last line says whether the session is ready.
#
# It builds no installer and asks for no account, key or token.
set -u -o pipefail

NODE_VERSION=24.24.0
NPM_VERSION=11.21.3
RUST_VERSION=1.100.1
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$ROOT"
mkdir -p "$HOME/.cv-tools"
. scripts/cloud/env.sh

failed=()
step() {
  local name="$1"
  shift
  echo "== START $name ($(date -u +%H:%M:%S) UTC)"
  if "$@"; then
    echo "== OK $name"
  else
    echo "== FAILED $name"
    failed+=("$name")
  fi
}

install_node() {
  [ "$(node -v 2>/dev/null)" = "v$NODE_VERSION" ] && return 0
  local arch
  case "$(uname -m)" in
    x86_64) arch=x64 ;;
    aarch64) arch=arm64 ;;
    *) echo "unsupported machine: $(uname -m)"; return 1 ;;
  esac
  local name="node-v$NODE_VERSION-linux-$arch"
  local tmp
  tmp="$(mktemp -d)"
  curl -fsSL "https://nodejs.org/dist/v$NODE_VERSION/$name.tar.xz" -o "$tmp/$name.tar.xz" || return 1
  curl -fsSL "https://nodejs.org/dist/v$NODE_VERSION/SHASUMS256.txt" -o "$tmp/SHASUMS256.txt" || return 1
  (cd "$tmp" && grep " $name.tar.xz\$" SHASUMS256.txt | sha256sum -c -) || return 1
  mkdir -p "$CV_NODE_ROOT"
  # --no-same-owner: as root, tar would keep the archive's uid, and the app
  # refuses to launch an executable owned by another user.
  tar -xJf "$tmp/$name.tar.xz" -C "$CV_NODE_ROOT" --strip-components=1 --no-same-owner || return 1
  rm -rf "$tmp"
  hash -r
  npm install -g "npm@$NPM_VERSION" || return 1
  node -v
}

install_packages() {
  # Same as CI: a locked install without lifecycle scripts.
  npm ci --ignore-scripts
}

install_rust() {
  if ! command -v rustup >/dev/null 2>&1; then
    curl -fsSL https://sh.rustup.rs | sh -s -- -y --profile minimal --default-toolchain "$RUST_VERSION" || return 1
    hash -r
  fi
  rustup toolchain install "$RUST_VERSION" --profile minimal --component rustfmt --component clippy || return 1
  rustup default "$RUST_VERSION" || return 1
  cargo --version
}

# The native test step builds with --offline, so every crate has to be in the
# local cargo cache before it starts.
fetch_crates() {
  local status=0
  while IFS= read -r lock; do
    echo "fetching $lock"
    (cd "$(dirname "$lock")" && cargo fetch --locked) || status=1
  # Only real lock files: audit snapshots such as before-Cargo.lock have no
  # Cargo.toml beside them and cannot be fetched.
  done < <(git ls-files '*Cargo.lock' | grep -E '(^|/)Cargo\.lock$')
  return "$status"
}

build_native() {
  npm run test:prepare-native
}

# The cloud image ships its own Chromium, usually of another revision than the
# pinned Playwright. Its download host may be off the network allowlist, so when
# the install fails the existing browser is offered under the pinned names.
prepare_browser() {
  if timeout 120 npx playwright install chromium; then
    return 0
  fi
  echo "playwright install failed; linking the Chromium already on this machine"
  local source=""
  for candidate in "${PLAYWRIGHT_BROWSERS_PATH:-}" /opt/pw-browsers "$HOME/.cache/ms-playwright"; do
    if [ -n "$candidate" ] && ls -d "$candidate"/chromium-* >/dev/null 2>&1; then
      source="$candidate"
      break
    fi
  done
  [ -n "$source" ] || { echo "no Chromium found"; return 1; }
  local shim="$HOME/.cv-tools/pw-browsers"
  mkdir -p "$shim"
  local revisions
  revisions="$(node -e "const b=require('./node_modules/playwright-core/browsers.json').browsers;for(const x of b)if(/^chromium/.test(x.name))console.log(x.name.replaceAll('-','_')+'-'+x.revision)")"
  local entry prefix existing
  for entry in $revisions; do
    prefix="${entry%-*}"
    existing="$(ls -d "$source/$prefix"-* 2>/dev/null | sort -V | tail -1)"
    [ -n "$existing" ] && ln -sfn "$existing" "$shim/$entry"
  done
  echo "$shim" > "$HOME/.cv-tools/playwright-browsers"
  ls -l "$shim"
}

# Every host of the workspace, for the running app: agents, engine, terminal.
# Windows-only ones may not build here; the others still do.
build_hosts() {
  (cd desktop/native/rust && cargo build --release --offline --locked --workspace --keep-going)
}

step node install_node
step packages install_packages
step rust install_rust
step crates fetch_crates
step browser prepare_browser
step native build_native
step hosts build_hosts

if [ "${#failed[@]}" -eq 0 ]; then
  echo "== READY: Node $(node -v), $(cargo --version), native hosts built"
  exit 0
fi
echo "== NOT READY, failed steps: ${failed[*]}"
exit 1
