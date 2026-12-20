import assert from "node:assert/strict"
import test from "node:test"
import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import {
  CODEVALANCHE_WHISPER_SERVER_VENDOR as pinned,
  acquireCodevalancheWhisperServerVendorSource as acquire,
  verifyCodevalancheWhisperServerVendorSourceDirectory as verify,
  assertCodevalancheWhisperServerLicenceTextIntact as licence,
} from "../../scripts/fetch-whisper-server-binary.mjs"

test("the path-remapped Windows voice package retains its source, licence and per-file pins", () => {
  licence()
  assert.equal(pinned.commit, "306c88f4d1286aec1bf96e544632897886af5501")
  assert.equal(pinned.zipSha256, "ff714dea4e268f2137fddede88959db403845cbeca7e355fb2bf8b940d269061")
  const cpu = ["alderlake","cannonlake","cascadelake","haswell","icelake","sandybridge","skylakex","sse42","x64"]
  assert.deepEqual(Object.keys(pinned.files).sort(), [
    "ggml.dll", "ggml-base.dll", "whisper.dll", "whisper-gpu-vulkan.dll", "whisper-server.exe",
    ...cpu.map(arch => "ggml-cpu-" + arch + ".dll"),
  ].sort())
  for (const hash of Object.values(pinned.files)) assert.match(hash, /^[a-f0-9]{64}$/u)
})

test("neither a different zip nor an unverified extracted file may replace a pinned build", () => {
  const repositoryRoot = mkdtempSync(path.join(tmpdir(), "cv-voice-source-"))
  const zip = path.join(repositoryRoot, pinned.zipFile)
  writeFileSync(zip, "unexpected")
  assert.throws(() => acquire({ repositoryRoot, env: { CODEVALANCHE_WHISPER_SERVER_VENDOR_ZIP: zip } }), /zip_hash_mismatch/u)
  assert.throws(() => verify(repositoryRoot), /source_file_missing/u)
  writeFileSync(path.join(repositoryRoot, Object.keys(pinned.files)[0]), "unexpected")
  assert.throws(() => verify(repositoryRoot), /source_file_hash_mismatch/u)
})
