# Codevalanche

Codevalanche is a fast, faithful desktop front-end for the AI coding tools you
already use: Claude Code, Codex, Gemini CLI and local models (llama.cpp). It
shows what those tools do, in one place: conversations, projects, a browser
panel, a terminal, voice input, and a phone that works as a remote.

- Website and downloads: https://codevalanche.com
- Releases: [GitHub Releases](https://github.com/Radovar-com/codevalanche-desktop-releases/releases)
- Platforms: Windows 11 and Linux. A macOS port is staged but not shipped.

## What is in this repository

This source distribution includes the desktop client, test suites, local
development infrastructure and selected service components. The hosted
account service is maintained separately. The client includes public service
addresses and a publishable client key. For isolated development, use your own
test services and credentials. See [network behavior](PRIVACY.md).

| Folder | What it holds |
|---|---|
| `app/`, `components/`, `hooks/` | The Next.js interface (Studio, Settings, account pages) |
| `compat/motor-node/` | Compatibility modules imported by the application and its regression tests |
| `lib/` | Shared TypeScript logic: agent runtime, accounts, update channel, localization (17 languages) |
| `desktop/src-tauri/` | The Tauri shell |
| `desktop/native/rust/` | Native Rust hosts: engine host, process control, projects, phone bridge, Computer Use |
| `desktop/harnesses/`, `desktop/runtime-packs/` | Harness adapters and signed runtime packs |
| `web-remote/`, `cloudflare/` | The phone remote and its relay |
| `db/`, `infra/`, `supabase/error-reports/` | Database schemas, local identity setup and optional reporting service |
| `scripts/` | Build, release and verification scripts |
| `tests/`, `teste/` | Test suites (Node test runner, Chromium and Rust lanes) |
| `docs/` | Documentation; start at [`docs/README.md`](docs/README.md) |

The internal route study and its private Rust prototype are omitted. The standalone study scripts require separately supplied benchmark inputs. Phone bridge tests use the current Rust workspace.

## Build from source

On Windows, use a short checkout path or enable long paths in Git for this checkout.

Requirements: Node.js **24.18.1** (pinned in `.node-version`), npm 11.16,
Rust stable with the MSVC toolchain on Windows (or the GNU toolchain plus the
Tauri Linux packages on Linux).

```
npm ci
npm run dev                          # development server
npm run build                        # production Next.js build
npm run desktop:tauri:build:windows  # Windows installer (unsigned)
npm run desktop:tauri:build:linux    # Linux packages
npm run verifica:schimbarea          # tests affected by your change
```

Rust tests: `cargo test --locked` inside `desktop/src-tauri/` and
`desktop/native/rust/`.

### Windows voice inputs and local full build

Use a clean checkout in a short, neutral path. Some generated JavaScript can
embed the checkout location. To keep personal directories out of Rust diagnostics
in the Windows x64 binaries, set the following in a fresh PowerShell session.
Adjust the path map for custom Cargo homes. Check the resulting files before
sharing a build.

```powershell
$env:RUSTFLAGS = "-C target-feature=+crt-static --remap-path-prefix=$env:USERPROFILE=C:\build-user"
```

The large voice inputs are separate from this source snapshot. Prepare the
Supertonic bundle with [the bundle builder](scripts/voice/make-natural-voice-bundle.py).
Set `CODEVALANCHE_NATURAL_VOICE_BUNDLE_SOURCE` to the verified
`supertonic-3-fp16-2` directory. Observe the model license in the notices.

For offline dictation, use [whisper.cpp v1.9.2](https://github.com/ggml-org/whisper.cpp/tree/306c88f4d1286aec1bf96e544632897886af5501).
From an x64 MSVC developer shell with Ninja and Vulkan SDK 1.4.363.0, use a
new directory containing the pinned checkout named `source`. The reference
build used MSVC 19.44.35228.0 and the following PowerShell commands.

```powershell
$root = (Get-Location).Path
$env:CL = "/experimental:deterministic /pathmap:$($root.Replace('\','/'))=src /pathmap:$root=src /Brepro"
$env:LINK = "/Brepro"
cmake -S source -B clean -G Ninja -DCMAKE_BUILD_TYPE=Release -DBUILD_SHARED_LIBS=ON `
  -DGGML_NATIVE=OFF -DGGML_BACKEND_DL=ON -DGGML_CPU_ALL_VARIANTS=ON -DGGML_VULKAN=ON `
  -DWHISPER_SDL2=OFF -DWHISPER_CURL=OFF -DWHISPER_BUILD_TESTS=OFF -DWHISPER_BUILD_SERVER=ON `
  -DFETCHCONTENT_FULLY_DISCONNECTED=ON
cmake --build clean --parallel 2 --target whisper-server ggml-vulkan
Rename-Item -LiteralPath clean/bin/ggml-vulkan.dll -NewName whisper-gpu-vulkan.dll
$env:CODEVALANCHE_WHISPER_SERVER_VENDOR_DIR = (Resolve-Path clean/bin).Path
Remove-Item Env:CL, Env:LINK
```

The [acquisition script](scripts/fetch-whisper-server-binary.mjs) checks all
14 files. A local ZIP supplied through `CODEVALANCHE_WHISPER_SERVER_VENDOR_ZIP`
must also match the archive hash. Toolchain differences may change the hashes.
Investigate differences before using a new build. The full Windows profile
can then be built from the project root with
`node scripts/build-codevalanche-desktop-tauri-windows.mjs --payload full`.

### Optional local tooling

The standard build commands above do not require the following release-lab resources.
The playlist candidate script takes a PackageCacheRoot pointing to a separately verified native package cache.
The Windows foundation candidate requires an absolute CODEVALANCHE_CANDIDATE_ROOT on the checkout drive,
a CARGO_TARGET_DIR set to its _build or _build2 subdirectory, and local build-tools/BASTON.txt and build-tools/BASTON-2.txt slot files.
It also needs a locally supplied build-tools/guard/run_guarded_build.py process supervisor. These resources are outside the source distribution.
Interactive Windows probes share the codevalanche-ui-probe.lock file under Local AppData. Use a dedicated test environment.

## Contributing

Contributions are welcome. Read [CONTRIBUTING.md](CONTRIBUTING.md) first, and
[SECURITY.md](SECURITY.md) for security reports (never in public issues).
Everyone taking part follows the [Code of Conduct](CODE_OF_CONDUCT.md).

## Network access and releases

A configured desktop checks for updates automatically, even if automatic
downloads are off. See [privacy and optional reporting](PRIVACY.md).
Local builds are for development. The [code signing policy](CODE_SIGNING_POLICY.md)
describes the proposed process and [maintainer responsibilities](MAINTAINERS.md).
This repository's workflows do not sign or publish releases.

## License

Apache License 2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE). Third-party
components keep their own licenses: [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).
The Codevalanche name and logo are trademarks: [TRADEMARKS.md](TRADEMARKS.md).
