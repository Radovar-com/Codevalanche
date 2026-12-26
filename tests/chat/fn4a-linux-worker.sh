#!/usr/bin/env bash
set -Eeuo pipefail
mkdir -p /opt/fn4a/logs /opt/fn4a/sources /opt/fn4a/target
exec > >(tee -a /opt/fn4a/logs/provision.log) 2>&1
export DEBIAN_FRONTEND=noninteractive
export CARGO_HOME=/opt/fn4a/cargo RUSTUP_HOME=/opt/fn4a/rustup
export CARGO_TARGET_DIR=/opt/fn4a/target CARGO_INCREMENTAL=0 CARGO_PROFILE_DEV_DEBUG=0 CARGO_PROFILE_TEST_DEBUG=0
export CARGO_BUILD_JOBS=2
export PATH="/opt/fn4a/cargo/bin:$PATH"
base=http://10.0.2.2:48161
upload() { curl --retry 2 --max-time 30 -fsS -X POST --data-binary "@$1" "$base/result/$2.log" || true; }
trap 'code=$?; echo "FN4A_PROVISION_EXIT=$code"; upload /opt/fn4a/logs/provision.log provision-failed' ERR
echo FN4A_LINUX_PROVISION_BEGIN
date -u --iso-8601=seconds
uname -a
cat /etc/os-release
if ! command -v cc >/dev/null || ! command -v pkg-config >/dev/null; then
  apt-get update
  apt-get install -y --no-install-recommends build-essential pkg-config ca-certificates curl python3
fi
if ! rustup run 1.100.1 rustc --version >/dev/null 2>&1; then
  curl --proto '=https' --tlsv1.2 -fsSL https://sh.rustup.rs -o /opt/fn4a/rustup-init.sh
  sha256sum /opt/fn4a/rustup-init.sh
  sh /opt/fn4a/rustup-init.sh -y --profile minimal --default-toolchain 1.100.1 --no-modify-path
fi
rustup show
rustc +1.100.1 -vV
cargo +1.100.1 --version
run_snapshot() {
  local descriptor=$1 label=$2
  curl --max-time 120 -fsS "$base/$descriptor" -o "/opt/fn4a/$label.json"
  local archive checksum commit
  archive=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["archive"])' "/opt/fn4a/$label.json")
  checksum=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["sha256"])' "/opt/fn4a/$label.json")
  commit=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["commit"])' "/opt/fn4a/$label.json")
  curl --retry 3 --max-time 120 -fsS "$base/$archive" -o "/opt/fn4a/$archive"
  echo "$checksum  /opt/fn4a/$archive" | sha256sum --check
  mkdir -p "/opt/fn4a/sources/$label"
  tar -xzf "/opt/fn4a/$archive" -C "/opt/fn4a/sources/$label"
  # git archive preserves commit times; a shared target can otherwise regard a
  # different snapshot as older than its cached artifacts. Refresh timestamps
  # in this disposable source copy so both selected libraries really compile.
  find "/opt/fn4a/sources/$label/desktop/native/rust/codevalanche-conversation-import" "/opt/fn4a/sources/$label/desktop/native/rust/codevalanche-voice" -type f -exec touch {} +
  local output="/opt/fn4a/logs/$label.log"
  {
    echo "FN4A_LINUX_BUILD_BEGIN label=$label commit=$commit source_sha256=$checksum"
    date -u --iso-8601=seconds
    uname -a
    cat /etc/os-release
    rustc +1.100.1 -vV
    cargo +1.100.1 --version
    echo "CARGO_TARGET_DIR=$CARGO_TARGET_DIR CARGO_BUILD_JOBS=$CARGO_BUILD_JOBS CARGO_INCREMENTAL=$CARGO_INCREMENTAL CARGO_PROFILE_DEV_DEBUG=$CARGO_PROFILE_DEV_DEBUG"
    sha256sum "/opt/fn4a/$archive"
    cd "/opt/fn4a/sources/$label"
    sha256sum desktop/native/rust/Cargo.toml desktop/native/rust/Cargo.lock desktop/native/rust/codevalanche-conversation-import/src/lib.rs desktop/native/rust/codevalanche-voice/src/lib.rs
    echo 'COMMAND: cargo +1.100.1 build --locked --manifest-path desktop/native/rust/Cargo.toml --lib -p codevalanche-conversation-import -p codevalanche-voice'
    set +e
    cargo +1.100.1 build --locked --manifest-path desktop/native/rust/Cargo.toml --lib -p codevalanche-conversation-import -p codevalanche-voice
    local status=$?
    set -e
    echo "FN4A_LINUX_BUILD_EXIT=$status label=$label commit=$commit"
    date -u --iso-8601=seconds
  } 2>&1 | tee "$output"
  upload "$output" "$label"
  grep -q "FN4A_LINUX_BUILD_EXIT=0 label=$label commit=$commit" "$output"
}
run_snapshot baseline.json baseline
echo FN4A_WAITING_FINAL_SOURCE
while ! curl --max-time 10 -fsS "$base/final.json" -o /opt/fn4a/final-ready.json 2>/dev/null; do sleep 5; done
run_snapshot final.json final
echo FN4A_LINUX_FINAL_COMPLETE
upload /opt/fn4a/logs/provision.log provision
sync
poweroff
