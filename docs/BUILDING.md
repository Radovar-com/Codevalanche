# Building Codevalanche from source

On Windows, use a short checkout path or enable long paths in Git for this checkout.

Requirements: Node.js **24.24.0** (pinned in `.node-version`), npm 11.21,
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
Supertonic bundle with [the bundle builder](../scripts/voice/make-natural-voice-bundle.py).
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

The [acquisition script](../scripts/fetch-whisper-server-binary.mjs) checks all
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

