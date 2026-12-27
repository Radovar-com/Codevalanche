import assert from "node:assert/strict"
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"

import { readCodevalancheCodexPackagePins, verifyCodevalancheRuntimePackSignatures } from "../../scripts/verify-codevalanche-runtime-pack-signatures.mjs"

// The on-demand pack sources (and their in-code descriptorSha256 pins) moved
// from lib/ai/runtimePackRegistry.ts to lib/ai/runtimePackSources.ts; the
// verifier must still find them, or every pinned descriptor reads as unbound.
//
// One descriptor waits for its signature: llama.cpp b12977 for ARM64. The app asks for
// that signature and refuses the pack without it, and no x64 installer carries the file.
// When it is signed, this list becomes empty.
const WAITING_FOR_SIGNATURE = ["llama-cpp-b12977-arm64.codevalanche-runtime-pack.json"]
const PACKS = new URL("../../desktop/runtime-packs/", import.meta.url)

test("every committed runtime-pack descriptor is bound, by its in-code pin or its signature", () => {
  const report = verifyCodevalancheRuntimePackSignatures()
  assert.deepEqual(report.errors, WAITING_FOR_SIGNATURE.flatMap((name) => [
    `runtime_pack_signature_missing:${name}`, `runtime_pack_descriptor_unbound:${name}`,
  ]))
  assert.ok(report.results.length >= 3)
  for (const entry of report.results) assert.equal(entry.bound, !WAITING_FOR_SIGNATURE.includes(entry.descriptor), entry.descriptor)
  const codex = report.results.filter((entry) => entry.descriptor.startsWith("codex-cli-"))
  assert.deepEqual(codex.map((entry) => [/win32-(?:arm64|x64)/u.exec(entry.descriptor)?.[0], entry.regime, entry.pinMatches]), [
    ["win32-arm64", "on-demand-source-pin", true], ["win32-x64", "on-demand-source-pin", true],
  ])
})

test("a changed descriptor is refused for each processor", () => {
  const directory = mkdtempSync(path.join(tmpdir(), "runtime-pack-pins-"))
  try {
    cpSync(PACKS, directory, { recursive: true })
    const names = verifyCodevalancheRuntimePackSignatures({ packsDir: directory }).results.map((entry) => entry.descriptor)
    for (const name of names.filter((name) => name.startsWith("codex-cli-"))) {
      const file = path.join(directory, name)
      writeFileSync(file, `${readFileSync(file, "utf8")} `)
      const errors = verifyCodevalancheRuntimePackSignatures({ packsDir: directory }).errors
      assert.ok(errors.includes(`runtime_pack_descriptor_pin_mismatch:${name}`), name)
      assert.ok(errors.includes(`runtime_pack_descriptor_unbound:${name}`), name)
    }
  } finally { rmSync(directory, { recursive: true, force: true }) }
})

test("a build script without both pins gives none, so its descriptors read as unbound", () => {
  assert.equal(readCodevalancheCodexPackagePins(`const CODEX_PACKAGE_VERSION = "1.0.0"`).size, 0)
})
