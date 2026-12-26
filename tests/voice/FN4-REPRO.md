# FN4 voice fixtures and reproduction

Run from the checkout root. Use Rust **1.100.1** and explicitly selected Node **24.24.0**. The preparer stores public, checksum-pinned assets inside this checkout's ignored `.fn4-tools`; it does not search user profiles, authentication stores, AppData, personal projects, or another worktree. It does not build Cargo targets or capture audio. No cleanup is performed for disk space.

## Windows x64

Set `FN4_NODE_EXECUTABLE` to the absolute path of your Node 24.24.0 executable, and `CARGO_TARGET_DIR` to an explicitly chosen absolute build directory. The script requires these values; it never discovers a Node installation or chooses a Cargo target. Allocate sufficient space first. Existing local preparation uses a separate Cargo volume when the system volume is low.

```powershell
$repo = (Resolve-Path .).Path
# FN4_NODE_EXECUTABLE and CARGO_TARGET_DIR must already be set explicitly.
$env:FN4_TEST_ROOT = Join-Path $repo '.fn4-tools/profiles'
. ./tests/voice/fn4-prepare-runtime-assets.ps1
# Later: no download, extraction, receipt writes, or capture.
. ./tests/voice/fn4-prepare-runtime-assets.ps1 -VerifyOnly
```

Dot-sourcing keeps the verified fixture environment in the current shell:

| Variable | Purpose |
|---|---|
| `FN4_VOICE_ASSETS` | Eleven pinned ONNX/preprocessing/style assets, via `fn4-download-assets.ps1` |
| `FN4_ORT_ARCHIVE`, `FN4_ORT_PACKAGE_ROOT`, `FN4_ORT_LIBRARY` | Official ORT 1.30.0, from `desktop/native/runtime/onnxruntime.package.json` |
| `FN4_WHISPER_TEST_RECEIPT` | Official Whisper 1.9.2 executable/package manifest and small-q5 model store |
| `FN4_CORPUS_KEEP_DIR`, `FN4_CORPUS_MANIFEST` | Generated corpus retained inside `FN4_TEST_ROOT` |
| `FN4_VOICE_PROOF_PATH` | A fresh ignored proof filename, preserving checked-in audit proofs |

ORT ZIP identity is `c6ba983baf5681af108599675d2a89c2d145512d02de28aed0bff177cd0ba949`. Only the two descriptor DLLs, LICENSE, and third-party notices are extracted; the 420 MB PDB is not extracted. Whisper ZIP identity is `49dcc16de826f20bd53d44f947a1ae49dfa81f86cad67a64d80820cb192d674a`. The catalog's 190,085,487-byte small-q5 model is downloaded directly to `models/whisper-small-q5/ggml-small-q5_1.bin`, SHA `ae85e4a935d7a567bd102fe55afc16bb595bdb618e11b2fc7591bc08120411bb`. It must have one directory entry: the native containment policy rejects hard links. No second model copy is made.

The native runtime always uses the official DLL. Set the separately named **test oracle only** reference path after installing this checkout's normal pinned JavaScript dependencies:

```powershell
$env:FN4_REFERENCE_ORT_LIBRARY = Join-Path $repo 'node_modules/onnxruntime-node/bin/napi-v6/win32/x64/onnxruntime.dll'
Remove-Item Env:\FN4_MICROPHONE_WAV -ErrorAction SilentlyContinue
Remove-Item Env:\FN4_PAIRED_PROOF_PATH -ErrorAction SilentlyContinue
cargo +1.100.1 test --manifest-path desktop/native/rust/Cargo.toml -p codevalanche-conversations --test fn4-voice-host --test fn4-voice-engine -- --test-threads=1
cargo +1.100.1 test --manifest-path desktop/native/rust/Cargo.toml -p codevalanche-conversations --release --test fn4-voice-inference -- --test-threads=1 --nocapture
```

The inference test generates the corpus through its existing TS oracle and keeps it at `FN4_CORPUS_KEEP_DIR`. Its Windows ten-clip experiment requires the same two enabled System.Speech voices (David and Zira): four ONNX clips, four Windows speech clips, silence, and noise. Other installed-voice inventories are different experiments. WAVs remain ignored; do not add them, models, archives, or runtime binaries to Git.

For synthesis latency, coordinate an otherwise idle CPU window and record contention. This explicit mode writes a separate paired proof; it does not replace the earlier negative release result:

```powershell
$env:FN4_PAIRED_PROOF_PATH = Join-Path $repo 'audit/FN-4/voice-paired-local-reproduction-proof.json'
cargo +1.100.1 test --manifest-path desktop/native/rust/Cargo.toml -p codevalanche-conversations --release --test fn4-voice-inference -- --test-threads=1 --nocapture
Remove-Item Env:\FN4_PAIRED_PROOF_PATH
```

The harness requires paired proof paths inside `audit/FN-4`. Choose a new name and review only hash/metric metadata for sharing. Retain every trial and the original negative evidence.

## Physical microphone: explicit opt-in only

Preparation and corpus generation never open the microphone. The following command **records the physical default microphone for four seconds while playing an explicitly selected generated fixture**. Run it only when you intend that capture. The existing probe closes its WinMM handles and records SHA, duration, RMS, and peak.

```powershell
$env:FN4_MIC_CAPTURE_ROOT = Join-Path $env:FN4_TEST_ROOT 'microphone-explicit'
$playback = Join-Path $env:FN4_CORPUS_KEEP_DIR 'windows-0-en.wav'
$captureJson = & powershell.exe -NoProfile -ExecutionPolicy Bypass -File tests/voice/fn4-microphone.ps1 -Seconds 4 -Playback $playback
$capture = $captureJson | ConvertFrom-Json
$captureReceipt = Join-Path $env:FN4_TEST_ROOT ('microphone-new-'+[Guid]::NewGuid().ToString()+'.json')
$captureJson | Set-Content -LiteralPath $captureReceipt -Encoding utf8
$env:FN4_MICROPHONE_WAV = $capture.wav
$env:FN4_VOICE_PROOF_PATH = Join-Path $env:FN4_TEST_ROOT ('voice-microphone-new-'+[Guid]::NewGuid().ToString()+'.json')
cargo +1.100.1 test --manifest-path desktop/native/rust/Cargo.toml -p codevalanche-conversations --release --test fn4-voice-inference -- --test-threads=1 --nocapture
```

Low signal or `hasDetectedSpeech=false` is retained as measured; it is not evidence of recognised physical speech. Never substitute a generated WAV and label it a microphone recording.

The archived real-Whisper audit used physical WAV SHA `573fe3ba546bb304a65713ae9def7b4723a0aa4136f74e96790c7b3dc6e2f120`. That private local WAV is not in Git. The current `fn4-voice-real-transcription` audit target checks that exact input hash and the complete ten-clip manifest, so a fresh capture is a new experiment and cannot reproduce the archived capture identity. With the original authorised fixture present, the explicit command is:

```powershell
# This target writes its fixed audit/FN-4/voice-real-transcription-rng-reset-proof.json.
# Use an intentional audit reproduction checkout and review the resulting diff.
cargo +1.100.1 test --manifest-path desktop/native/rust/Cargo.toml -p codevalanche-conversations --features voice-measurements --release --test fn4-voice-real-transcription -- --test-threads=1 --nocapture
```

The default advancing-RNG noise mismatch is preserved in `voice-real-transcription-proof.json`. The controlled test reloads the **identical** model before both requests on the same owned PID/socket; it leaves decoder defaults unchanged and records reload time separately. It does not claim default noise transcription is deterministic. Outputs are hash-only, and owned Whisper processes are stopped after the test.

## Measurements a hosted machine cannot make

Four tests are compiled only with the `voice-measurements` feature, so the hosted checks do not run them and they do not hold back a merge. Run them on a Windows computer with at least four physical cores, after the preparation above and `node tests/voice/fn4a-voice-download-whisper.mts`:

```powershell
npm run verifica:schimbarea -- --suita measure:voice
```

- `read_only_windows_physical_core_topology_and_future_candidate` and `fixed_four_physical_regime_applies_and_restores_only_the_owned_caller` need four physical cores.
- `retained_transcription_peers_measure_the_same_whisper_without_oracle_startup` needs them too, and `audit/FN-4a/voice-transcription-windows.json`, which is not in this repository.
- `controlled_real_whisper_http_matches_unchanged_ts_for_all_eleven_clips` needs the private microphone recording, its ten clips and the `audit/FN-4` results, which are not in this repository.

The last two fail without those files.

## Linux and macOS environment recipe

Linux library cross-build was exercised separately; the following runtime reproduction recipe has not been run here. **macOS: NERULAT.** The descriptor currently covers Linux x64 and macOS arm64. The Windows preparer intentionally does not run on these systems.

```sh
export FN4_NODE_EXECUTABLE="${FN4_NODE_EXECUTABLE:?set an absolute Node 24.24.0 executable}"
export CARGO_TARGET_DIR="${CARGO_TARGET_DIR:?set an explicit absolute Cargo directory}"
test "$("$FN4_NODE_EXECUTABLE" --version)" = v24.24.0
export FN4_TEST_ROOT="$(pwd)/.fn4-tools/profiles"
export FN4_VOICE_ASSETS="$(pwd)/.fn4-tools/voice-assets/aafc6e32416a594460b32413efc49d7fe4ce6d46"
export FN4_CORPUS_KEEP_DIR="$FN4_TEST_ROOT/voice-corpus"
export FN4_VOICE_PROOF_PATH="$FN4_TEST_ROOT/voice-inference-local.json"
mkdir -p "$FN4_TEST_ROOT"
# PowerShell 7 is needed only for the existing public-asset helper:
pwsh -NoProfile -File tests/voice/fn4-download-assets.ps1 -DestinationRoot "$FN4_VOICE_ASSETS"
```

Select the exact platform row in `desktop/native/runtime/onnxruntime.package.json`; download its URL with `curl -fL`, verify `archiveSha256` with `sha256sum` (Linux) or `shasum -a 256` (macOS), then extract the runtime library, its versioned symlink targets/dependencies, and licenses into this checkout's `.fn4-tools`. Do not use a Node-package DLL/library as the native runtime. Set:

```sh
export FN4_ORT_LIBRARY='/absolute/path/to/the/verified/official/platform/library'
if command -v sha256sum >/dev/null; then
  export FN4_ORT_LIBRARY_SHA256="$(sha256sum "$FN4_ORT_LIBRARY" | cut -d ' ' -f 1)"
else
  export FN4_ORT_LIBRARY_SHA256="$(shasum -a 256 "$FN4_ORT_LIBRARY" | cut -d ' ' -f 1)"
fi
export FN4_REFERENCE_ORT_LIBRARY='/absolute/path/to/this/checkout/reference/onnxruntime-node/library'
cargo +1.100.1 test --manifest-path desktop/native/rust/Cargo.toml -p codevalanche-conversations --lib
cargo +1.100.1 test --manifest-path desktop/native/rust/Cargo.toml -p codevalanche-conversations --release --test fn4-voice-inference -- --test-threads=1 --nocapture
```

The corpus oracle omits Windows System.Speech clips on non-Windows systems, so those counts are not the Windows ten/eleven-clip proof. The two real-transcription tests requiring the official Windows package/model manifest are explicitly gated to Windows; the actual multipart HTTP wire test remains portable with its explicit WAV fixtures. The WinMM capture test is Windows-only. Do not claim these as macOS/Linux runtime validation.
