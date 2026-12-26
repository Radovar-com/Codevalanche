# Real Vite browser checks (explicit opt-in)

`sol1122-vite-browser-real.test.mts` uses real Vite, React, Chromium and the native
preview service against a synthetic package. It checks server adoption, a fresh
named dependency cache, React `useLayoutEffect`, one Vite reload over the preview
WebSocket proxy, and the original server surviving preview Stop. It does not
exercise the installed app or a person's project/account.

Prerequisites: this checkout's JavaScript development dependencies, Node 24.18.0,
and Rust 1.100.1. Run the following PowerShell from the repository root. The pinned
fixture manifest and lockfile are committed beside this document. Preparation
uses a new scratch directory, empty npm configuration and a local npm cache;
it requires no global installs, profile credentials or cache deletion.

```powershell
$qaRepo = (Get-Location).Path
$qaNode = (Get-Command node).Source
$qaFixture = Join-Path ([IO.Path]::GetTempPath()) ('codevalanche-vite-proof-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $qaFixture | Out-Null
Copy-Item -LiteralPath (Join-Path $qaRepo 'tests/preview/fixtures/vite/package.json') -Destination $qaFixture
Copy-Item -LiteralPath (Join-Path $qaRepo 'tests/preview/fixtures/vite/package-lock.json') -Destination $qaFixture
$qaNpmConfig = Join-Path $qaFixture 'empty-npmrc'
[IO.File]::WriteAllText($qaNpmConfig, '')
Push-Location -LiteralPath $qaFixture
try {
  & npm.cmd ci --userconfig $qaNpmConfig --globalconfig $qaNpmConfig --cache (Join-Path $qaFixture 'npm-cache') --registry https://registry.npmjs.org --no-audit --no-fund
  if ($LASTEXITCODE -ne 0) { throw 'Synthetic fixture installation failed' }
} finally { Pop-Location }
```

Build the probe through the same named mutex used by the serialized Windows
Cargo gate. Do not run another Cargo compiler outside that gate concurrently.

```powershell
$qaCargoMutex = [Threading.Mutex]::new($false, 'Local\CodevalancheSol1122SerialCargo')
$qaCargoHeld = $false
try {
  try { $qaCargoHeld = $qaCargoMutex.WaitOne() } catch [Threading.AbandonedMutexException] { $qaCargoHeld = $true }
  Push-Location -LiteralPath (Join-Path $qaRepo 'desktop/native/rust')
  try {
    & cargo +1.100.1 build --locked -p codevalanche-workspace-preview --example preview_probe
    if ($LASTEXITCODE -ne 0) { throw 'Native preview probe build failed' }
  } finally { Pop-Location }
} finally {
  if ($qaCargoHeld) { $qaCargoMutex.ReleaseMutex() }
  $qaCargoMutex.Dispose()
}
```

Use an installed Playwright Chromium, or download it into this owned fixture
directory with the checkout's Playwright CLI:

```powershell
$env:PLAYWRIGHT_BROWSERS_PATH = Join-Path $qaFixture 'chromium'
& $qaNode (Join-Path $qaRepo 'node_modules/playwright/cli.js') install chromium
if ($LASTEXITCODE -ne 0) { throw 'Fixture Chromium installation failed' }
```

Run the two browser cases sequentially:

```powershell
$env:SOL1122_VITE_ROOT = $qaFixture
$env:SOL1122_PREVIEW_NODE = $qaNode
$env:SOL1122_PREVIEW_PROBE = Join-Path $qaRepo 'desktop/native/rust/target/debug/examples/preview_probe.exe'
$env:SOL1122_PREVIEW_SCREENSHOTS = Join-Path $qaFixture 'browser-evidence'
Set-Location -LiteralPath $qaRepo
& $qaNode --experimental-strip-types --test --test-concurrency=1 tests/preview/sol1122-vite-browser-real.test.mts
if ($LASTEXITCODE -ne 0) { throw 'Real Vite browser checks failed' }
```

The test writes only its marked fixture, starts and stops its own processes, and
fails when dependencies or the probe are missing. It leaves named caches and
screenshots in the scratch directory for inspection. Do not point the fixture
environment variable at an existing project. Rust contracts remain the ordinary
always-on coverage; this network-prepared browser check is intentionally opt-in.
