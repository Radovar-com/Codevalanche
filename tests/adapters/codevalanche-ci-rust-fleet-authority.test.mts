import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"

const workflow = readFileSync(".github/workflows/codevalanche-ci.yml", "utf8")
const fleetRunner = readFileSync("scripts/rust-fleet-gate.mjs", "utf8")

function job(name: string, nextName: string): string {
  const start = workflow.indexOf(`\n  ${name}:`)
  const end = workflow.indexOf(`\n  ${nextName}:`, start + 1)
  assert.notEqual(start, -1, `${name} job is absent`)
  assert.notEqual(end, -1, `${name} job has no ${nextName} boundary`)
  return workflow.slice(start, end)
}

test("G1: required Codevalanche CI installs the pinned toolchain and runs the whole Rust fleet", () => {
  const rust = job("rust-fleet", "codevalanche-ci-required")
  assert.match(rust, /runs-on: windows-latest/)
  assert.match(rust, /rustup toolchain install 1\.97\.1 --profile minimal/)
  assert.match(rust, /rustup default 1\.97\.1/)
  assert.match(rust, /npm run verifica:schimbarea -- --suita rust:fleet/)
  assert.doesNotMatch(rust, /continue-on-error:\s*true/)

  const required = workflow.slice(workflow.indexOf("\n  codevalanche-ci-required:"))
  assert.match(required, /needs:\s*[\s\S]*- rust-fleet/)
  assert.match(required, /if: always\(\)/)
  assert.match(required, /NEEDS_RESULTS: \$\{\{ join\(needs\.\*\.result, ' '\) \}\}/)
  assert.match(fleetRunner, /cargo \$\{testPass\.args\.join\(" "\)\} FAILED[\s\S]*outputTail\(testResult\)/)
})

test("the fleet prefetches its own locked workspaces before the full offline build and test", () => {
  const rust = job("rust-fleet", "node-pin")
  const selection = rust.indexOf("discoverRustFleet().workspaces")
  const fetch = rust.indexOf("cargo fetch --locked --manifest-path $manifest")
  const verification = rust.indexOf("npm run verifica:schimbarea -- --suita rust:fleet")
  assert.ok(selection >= 0 && selection < fetch && fetch < verification, "fetch each fleet manifest before the existing selector")
  assert.match(rust, /if \(\$LASTEXITCODE -ne 0\) \{ exit \$LASTEXITCODE \}\s*\n\s*if \(\$manifests\.Count -eq 0\)/u)
  assert.match(rust, /foreach \(\$manifest in \$manifests\) \{\s*cargo fetch --locked --manifest-path \$manifest\s*if \(\$LASTEXITCODE -ne 0\) \{ exit \$LASTEXITCODE \}/u)
  const frameTests = readFileSync("desktop/native/rust/browser-cdp/src/frames.rs", "utf8")
  assert.doesNotMatch(frameTests, /feature\s*=\s*"fn5-frame-corpus"/u, "the current frame tests are still included")
  assert.match(frameTests, /#\[cfg\(test\)\]/u)
})
